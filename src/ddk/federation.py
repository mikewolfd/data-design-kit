"""Build a public, static federation from independently locked DDK catalogs."""

from collections.abc import Iterable, Mapping
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import unquote, urljoin, urlsplit

from .catalog_access import CatalogError
from .catalog_delivery import load_catalog_artifacts
from .catalog_graph import child_iri
from .catalog_query import defined_column_kind, disclosed_dataset_columns
from .documents import CodedError, json_dumps
from .federation_derive import derive_cross_catalog_joins
from .federation_offers import (
    INDEX_OFFER_FIELDS,
    _public_list_columns,
    resolve_browser_graph,
    resolve_catalog_index_offers,
    resolve_exact_key_index,
    resolve_feeds,
    resolve_graph_index,
    resolve_row_search,
    resolve_views,
)
from .federation_ontology import build_ontology_slices
from .federation_picks import resolve_picks
from .federation_websites import check_websites, homepage
from .publication import _validate_external_http_url


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", message)


def _https(url):
    _require(isinstance(url, str) and url.startswith("https://"), "Expected a public HTTPS URL")
    _require(
        not any(c in url for c in ("*", "[", "]", "\\", "?", "#"))
        and not any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url),
        "Public URLs must identify one file without wildcards, query, fragment, or control characters",
    )
    return _validate_external_http_url(url)


def _bytes(value):
    return (json_dumps(value, compact=True) + "\n").encode()


def _release(catalog):
    choice = catalog.get("currentSelection")
    releases = [r for r in catalog["releases"] if r["membership"] == "complete"]
    selected = {s["release"] for s in catalog.get("selections", ())
                if not choice or all(s.get(k) == v for k, v in choice.items())}
    if selected:
        releases = [r for r in releases if r["id"] in selected]
    _require(len(selected) <= 1 and len(releases) == 1, f"Need one complete selected release for {catalog['id']}")
    return releases[0]


def _partial_pins(entry, value):
    """Pins that a consumer can check without reading the whole file."""
    pins = {"footerSha256": entry.get("footerSha256"), "etag": value.get("etag")}
    return {k: v for k, v in pins.items() if v}


def _positive_byte_size(value: Any, label: str) -> int:
    _require(type(value) is int and value > 0, f"{label} must be a positive integer")
    return value


def validate_record_graph_byte_sizes(graph: Mapping[str, Any], *, require_present: bool = False) -> None:
    """Validate pinned ``byteSize`` and live ``observedByteSize`` values in a record graph.

    Pinned nodes use ``byteSize`` and ``live_external`` nodes use ``observedByteSize`` (never ``byteSize``).
    Present values must always be positive integers; when ``require_present=True``, every node and member
    must report a positive integer size under its mode's field.
    """
    nodes = graph.get("nodes")
    _require(isinstance(nodes, list), "Record graph nodes must be a list")
    for idx, node in enumerate(nodes):
        _require(isinstance(node, Mapping), f"Record graph node {idx} must be an object")
        live = node.get("sourceMode") == "live_external"
        size_key = "observedByteSize" if live else "byteSize"
        other_key = "byteSize" if live else "observedByteSize"
        label = f"Record graph node {node.get('catalogId', '?')}/{node.get('alias', idx)}"
        _require(other_key not in node, f"{label} must not set {other_key} when sourceMode is {'live_external' if live else 'pinned'}")
        if size_key in node:
            _positive_byte_size(node[size_key], f"{label}.{size_key}")
        elif require_present:
            _require(False, f"{label} is missing positive {size_key}")
        members = node.get("members")
        if members is not None:
            _require(isinstance(members, list), f"{label}.members must be a list")
            for m_idx, member in enumerate(members):
                _require(isinstance(member, Mapping), f"{label}.members[{m_idx}] must be an object")
                _require(other_key not in member, f"{label}.members[{m_idx}] must not set {other_key}")
                if size_key in member:
                    _positive_byte_size(member[size_key], f"{label}.members[{m_idx}].{size_key}")
                elif require_present:
                    _require(False, f"{label}.members[{m_idx}] is missing positive {size_key}")


def _files(rep, value, grants):
    """A partition inventory digest is not a file hash. Preserve the ordered public members."""
    live = value.get("sourceMode") == "live_external"
    size = "observedByteSize" if live else "byteSize"
    result = {"sourceMode": "live_external"} if live else {}
    if "byteSize" in rep:
        result[size] = _positive_byte_size(rep["byteSize"], f"representation {rep.get('id', '?')}.byteSize")
    if not rep.get("members"):
        result["location"] = _https(rep["location"])
        _require(urlsplit(result["location"]).path not in ("", "/"), "Missing Parquet file path")
        if not live:
            result["sha256"] = value["sha256"]
            result.update(_partial_pins(rep, value))
        return result

    files, seen, hive, member_sizes = [], set(), {}, []
    for member in rep["members"]:
        path = _https(member["path"])
        parts = urlsplit(path).path.split("/")
        _require(parts[-1] and path not in seen, "Invalid or repeated Parquet member")
        seen.add(path)
        item = {"path": path}
        if "byteSize" in member:
            m_size = _positive_byte_size(member["byteSize"], f"member {path}.byteSize")
            item[size] = m_size
            member_sizes.append(m_size)
        if not live:
            item["sha256"] = member["sha256"]
            item.update(_partial_pins(member, {"etag": value.get("memberEtags", {}).get(path)}))
        files.append(item)
        # Hive partition keys may be virtual (absent from the Parquet columns).
        for field, label in member.get("partitionValues", {}).items():
            if field in grants and any(unquote(part) == f"{field}={label}" for part in parts[:-1]):
                hive[field] = "BIGINT" if grants[field] == "integer" else "VARCHAR"
    if size not in result and member_sizes and len(member_sizes) == len(files):
        result[size] = sum(member_sizes)
    result["members"] = files
    if hive:
        result["hiveTypes"] = hive
    return result


def _datasets(name, member, catalog, release):
    """Only expose a unique public Parquet binding with top-level column grants."""
    definitions = catalog.get("extensions", {}).get("urn:ddk:catalog:assembly", {}).get("datasetDefinitions", {})
    versions = {}
    members = set(release["members"])
    for version in catalog["versions"]:
        if version["id"] in members:
            versions.setdefault(version["dataset"], []).append(version)
    files = {}
    for rep in catalog["representations"]:
        if (rep.get("availability") == "available" and rep.get("location")
                and rep.get("mediaType") == "application/vnd.apache.parquet"):
            files.setdefault(rep["version"], []).append(rep)
    for dataset in catalog["datasets"]:
        alias = dataset["alias"]
        if len(versions.get(alias, ())) != 1:
            continue
        version = versions[alias][0]
        if (version.get("retention") != "present" or version.get("referenceDisclosure") == "withheld"
                or len(files.get(version["id"], ())) != 1):
            continue
        rep = files[version["id"]][0]
        value = version.get("reference", {}).get("value", {})
        if not isinstance(value, dict) or value.get("location") != rep["location"]:
            continue
        try:
            columns = disclosed_dataset_columns(catalog, dataset)
        except CatalogError as exc:
            if exc.code != "CATALOG-DISCLOSURE-WITHHELD":
                raise
            continue
        node = {
            "catalogId": name, "catalogSha256": member["catalogSha256"], "catalogTitle": member["title"],
            "alias": alias, "datasetTitle": dataset.get("title", alias),
            "binding": {"datasetId": dataset["id"], "versionId": version["id"],
                        "representationId": rep["id"], "releaseId": release["id"]},
        }
        fields = definitions.get(alias, {}).get("properties", ())
        grants = {f["name"]: f["logicalType"] for f in fields
                  if f["name"] in columns and f.get("logicalType") and defined_column_kind(f) == "scalar"}
        node.update(_files(rep, value, grants))
        yield node, grants


def _compatible(value, kind):
    if kind == "boolean":
        return type(value) is bool
    if kind == "integer":
        return type(value) is int
    if kind == "number":
        return type(value) in (int, Decimal)
    return isinstance(value, str)


def _clauses(when):
    return when["all"] if isinstance(when, dict) and set(when) == {"all"} else [when]


def _endpoint(index, owner, endpoint):
    item = index.get((owner, endpoint.get("dataset")))
    if not item:
        return None
    node, grants = item
    fields = endpoint.get("fields")
    if not isinstance(fields, list) or not fields or not all(isinstance(f, str) and f in grants for f in fields):
        return None
    result = {"fields": fields}
    if "select" in endpoint:
        selected = endpoint["select"]
        if not isinstance(selected, list) or not all(isinstance(f, str) and f in grants for f in selected):
            return None
        result["select"] = selected
    if "when" in endpoint:
        when = endpoint["when"]
        clauses = _clauses(when)
        if not isinstance(clauses, list) or not clauses:
            return None
        for clause in clauses:
            if (not isinstance(clause, dict) or set(clause) != {"field", "equals"}
                    or not isinstance(clause["field"], str) or clause["field"] not in grants
                    or not _compatible(clause["equals"], grants[clause["field"]])):
                return None
        result["when"] = when
    return node, result, [grants[f] for f in fields]


def _flat(endpoint):
    paths = endpoint.get("paths", ())
    fields = [path[0].get("field") if len(path) == 1 else None for path in paths]
    return {**endpoint, "fields": fields}


def _graph(catalogs, members, index, links, federated_imports=None, profile=None):
    # A reviewed federation join borrows the exact declaration, never the
    # publisher's authority to resolve its import against a different lock.
    reviewed = set()
    for owner, peers in (federated_imports or {}).items():
        for peer, ids in peers.items():
            _require(owner in members and peer in members and owner != peer
                     and isinstance(ids, list) and ids, "Invalid federated import pair")
            for iri in ids:
                key = owner, peer, iri
                _require(key not in reviewed, f"Duplicate federated import {iri}")
                reviewed.add(key)
    nodes, edges, positions, seen = [], [], {}, set()
    registrations = {v["id"]: k for k, v in members.items()}

    def bind(endpoint):
        node, data, _ = endpoint
        key = node["catalogId"], node["alias"]
        if key not in positions:
            positions[key] = len(nodes)
            nodes.append(node)
        return {"node": positions[key], **data}

    def add(rel, left, right, origin, nulls, concept=None):
        _require(isinstance(rel, str) and urlsplit(rel).scheme and rel not in seen,
                 f"Expected a unique relationship IRI: {rel}")
        seen.add(rel)
        edge = {"id": rel, "origin": origin, "source": bind(left), "target": bind(right), "nulls": nulls}
        if concept is not None:
            edge["concept"] = concept
        edges.append(edge)

    for name, catalog in catalogs.items():
        for rel in catalog.get("relationships", ()):
            target = rel["target"]
            if (rel["match"] != "equal" or rel["nulls"] not in ("skip", "match", "reject")
                    or target.get("external") or rel["scope"] not in ("version_pair", "same_release")):
                continue
            peer, origin = name, "catalog"
            if "catalog" in target:
                pin = catalog.get("imports", {}).get(target["catalog"])
                if not pin or rel["scope"] != "version_pair":
                    continue
                peer = registrations.get(pin["id"])
                if not peer:
                    continue
                key = name, peer, rel["id"]
                _require(peer != name and pin["audience"] == "public"
                         and (key in reviewed or pin["lockSha256"] == members[peer]["lockSha256"]),
                         f"Import pin mismatch for {name} -> {peer}")
                if key in reviewed:
                    _require(rel["nulls"] == "skip", f"Unexpected null handling for {rel['id']}")
                    origin = "federation"
            left = _endpoint(index, name, _flat(rel["source"]))
            right = _endpoint(index, peer, _flat(target))
            if left and right and left[2] == right[2]:
                add(rel["id"], left, right, origin, rel["nulls"])
                reviewed.discard((name, peer, rel["id"]))

    _require(not reviewed, f"Missing or unusable federated imports: {sorted(reviewed)}")

    for link in links:
        graph_only = link.get("graphIndexOnly") is True
        expected = {"id", "source", "target"} | ({"graphIndexOnly"} if graph_only else set())
        _require(set(link) == expected, "Invalid federation relationship")
        left, right = link["source"], link["target"]
        for side in (left, right):
            _require(set(side) <= {"catalog", "dataset", "fields", "when", "select"}, "Unexpected endpoint field")
        source = _endpoint(index, left["catalog"], left)
        target = _endpoint(index, right["catalog"], right)
        # CSR serializes each component as canonical text. Never expose that as
        # a typed SQL join (e.g. DuckDB would otherwise equate "007" and 7).
        if graph_only:
            _require(source and target and len(source[2]) == len(target[2]) and any(
                edge.get("id") == link["id"] and edge.get("origin") == "federation"
                for offer in (profile or {}).get("graphIndex", ()) if offer["catalog"] == left["catalog"]
                for edge in offer["edgeTypes"]
            ), f"Unresolved graph index relationship {link['id']}")
            continue
        _require(source and target and source[2] == target[2],
                 f"Unresolved or undisclosed federation keys for {link['id']}")
        add(link["id"], source, target, "federation", "skip")

    if profile is not None:
        for edge_id, concept, (c1, ds1, f1), (c2, ds2, f2) in derive_cross_catalog_joins(
            catalogs, index, nodes, edges, profile
        ):
            source = _endpoint(index, c1, {"dataset": ds1, "fields": [f1]})
            target = _endpoint(index, c2, {"dataset": ds2, "fields": [f2]})
            _require(source and target and source[2] == target[2],
                     f"Unresolved or undisclosed derived keys for {edge_id}")
            add(edge_id, source, target, "derived", "skip", concept=concept)

    return {"schema_version": "ddk-record-graph-v1", "nodes": nodes, "edges": edges,
            "usage": "Each endpoint.node is a zero-based index into nodes. Read location or the ordered members[].path list as Parquet. "
                     "Use hiveTypes for virtual partition keys. byteSize is pinned; observedByteSize is historical for live_external files (which omit byteSize). "
                     "Join corresponding fields in order. Apply the when equality or every when.all equality on its own endpoint. "
                     "Reverse by swapping entire endpoints. Skip nulls for skip, reject null keys for reject, "
                     "use IS NOT DISTINCT FROM for match. A path describes possible joins, not guaranteed rows."}


def _literal(value):
    _require(isinstance(value, str) and "\0" not in value, "Expected a SQL string")
    return "'" + value.replace("'", "''") + "'"


def _value(value):
    return _literal(value) if isinstance(value, str) else json_dumps(value)


def _name(name):
    return '"' + name.replace('"', '""') + '"'


def _parquet(node, location=_https):
    if "members" not in node:
        return "read_parquet(" + _literal(location(node["location"])) + ")"
    paths = ", ".join(_literal(location(item["path"])) for item in node["members"])
    hive = node.get("hiveTypes", {})
    _require(all(v in ("VARCHAR", "BIGINT") for v in hive.values()), "Unsupported Hive key type")
    types = ", ".join(_literal(k) + ": " + v for k, v in sorted(hive.items()))
    options = ", hive_partitioning=true, hive_types={" + types + "}" if types else ", hive_partitioning=false"
    return "read_parquet([" + paths + "]" + options + ")"


def _query(graph, steps, seed, label, *, tables=None, bind_key=False, non_blank_indices=()):
    def column(i, name):
        return f"t{i}.{_name(name)}"

    def table(i, endpoint):
        index = endpoint["node"]
        source = _parquet(graph["nodes"][index]) if tables is None else tables[index]
        return f"{source} AS t{i}"

    first = steps[0][0]
    joins, columns = [], [f"{_literal(label)} AS direction"]
    previous = first
    for i, (left, right, nulls) in enumerate(steps):
        _require(previous["node"] == left["node"], "Disconnected example path")
        op = "IS NOT DISTINCT FROM" if nulls == "match" else "="
        on = []
        for j, (a, b) in enumerate(zip(left["fields"], right["fields"])):
            x, y = column(i, a), column(i + 1, b)
            on.append(f"{x} {op} {y}")
            if j in non_blank_indices:
                on.append(f"trim({x}) <> ''")
                on.append(f"trim({y}) <> ''")
            columns.extend([f"{x} AS from_{i+1}_{j+1}", f"{y} AS to_{i+1}_{j+1}"])
        for n, side in ((i, left), (i + 1, right)):
            for test in _clauses(side.get("when", {"all": []})):
                on.append(f"{column(n, test['field'])} = {_value(test['equals'])}")
        joins.append(f"JOIN {table(i+1, right)} ON " + " AND ".join(on))
        previous = right
    if tables is not None and seed is None:
        where = " WHERE " + " AND ".join(f"{column(0, f)} = ?" for f in first["fields"]) if bind_key else ""
        return "SELECT " + ", ".join(columns) + " FROM " + table(0, first) + " " + " ".join(joins) + where + " LIMIT 1"
    where = [f"{column(0, first['fields'][0])} = {_literal(seed)}"]
    columns.append("count(*) AS matching_rows")
    return "\n".join(["SELECT " + ",\n       ".join(columns), "FROM " + table(0, first),
                       *joins, "WHERE " + " AND ".join(where), "GROUP BY ALL ORDER BY ALL LIMIT 25;"])


def traversal_sql(graph: dict[str, Any], path: Iterable[Mapping[str, Any]], *, start: str, end: str) -> str:
    """Render two DuckDB queries from a verified graph and ordered {id, direction} hops."""
    lookup = {e["id"]: e for e in graph["edges"]}
    steps = []
    for hop in path:
        edge = lookup.get(hop["id"])
        _require(edge and hop["direction"] in ("forward", "reverse") and edge["nulls"] != "reject",
                 f"Unsupported example hop {hop['id']}")
        a, b = edge["source"], edge["target"]
        if hop["direction"] == "reverse":
            a, b = b, a
        steps.append((a, b, edge["nulls"]))
    _require(steps, "Expected an example path")
    reverse = [(b, a, nulls) for a, b, nulls in reversed(steps)]
    return ("-- DuckDB with httpfs. Each query starts from its own record key.\n"
            + _query(graph, steps, start, "forward") + "\n\n"
            + _query(graph, reverse, end, "reverse") + "\n")


def _routes(graph, ref, example):
    """Find one shortest candidate path without scanning payloads or enumerating every walk."""
    by_id = {e["id"]: e for e in graph["edges"]}

    def endpoint(hop, start):
        side = "source" if (hop["direction"] == "forward") == start else "target"
        return graph["nodes"][by_id[hop["id"]][side]["node"]]

    first = endpoint(example["path"][0], True)
    last = endpoint(example["path"][-1], False)
    return f"""-- DuckDB with httpfs. Change the two dataset selectors or hop limit below.
-- These are possible routes. Only a join against the Parquet records proves a match.
WITH RECURSIVE
graph AS MATERIALIZED (
  SELECT * FROM read_json({_literal(ref['url'])}, format = 'unstructured',
    columns = {{nodes: 'STRUCT(catalogId VARCHAR, alias VARCHAR)[]',
               edges: 'STRUCT(id VARCHAR, nulls VARCHAR, source STRUCT(node INTEGER, "when" JSON),
                              target STRUCT(node INTEGER, "when" JSON))[]'}})
),
datasets AS (
  SELECT unnest(nodes) AS ds, generate_subscripts(nodes, 1) - 1 AS n FROM graph
),
links AS (SELECT unnest(edges) AS e FROM graph),
-- Only propose null policies that the example SQL generator can execute.
arcs AS (
  SELECT e.source.node AS src, e.target.node AS dst, e.id AS id, 'forward' AS direction,
         e.source."when" AS departure, e.target."when" AS arrival FROM links WHERE e.nulls <> 'reject'
  UNION ALL
  SELECT e.target.node, e.source.node, e.id, 'reverse', e.target."when", e.source."when"
  FROM links WHERE e.nulls <> 'reject'
),
-- An arrival and a departure must be possible on the same intermediate row.
conditions AS (
  SELECT src, arcs.id, direction, c.value->>'field' AS field_name, c.value->'equals' AS expected
  FROM arcs, json_each(coalesce(departure->'all', json_array(departure))) c
  WHERE departure IS NOT NULL
),
conflicts AS (
  SELECT l.id AS prior_id, l.direction AS opposite, r.id AS next_id, r.direction AS next_direction
  FROM conditions l JOIN conditions r USING (src, field_name)
  WHERE l.expected <> r.expected
),
walk(n, depth, route) AS (
  SELECT n, 0, []::STRUCT(id VARCHAR, direction VARCHAR)[] FROM datasets
  WHERE ds.catalogId = {_literal(first['catalogId'])} AND ds.alias = {_literal(first['alias'])}
  UNION ALL
  SELECT a.dst, w.depth + 1, list_append(w.route, struct_pack(id := a.id, direction := a.direction))
  FROM walk w JOIN arcs a ON a.src = w.n
  ANTI JOIN conflicts c ON w.route[-1].id = c.prior_id AND w.route[-1].direction <> c.opposite
      AND a.id = c.next_id AND a.direction = c.next_direction
  WHERE w.depth < {len(example['path'])}
  QUALIFY row_number() OVER (PARTITION BY a.dst, a.arrival ORDER BY w.n, a.id, w.route) = 1
)
SELECT depth, route FROM walk JOIN datasets USING (n)
WHERE ds.catalogId = {_literal(last['catalogId'])} AND ds.alias = {_literal(last['alias'])}
ORDER BY depth LIMIT 1;
""".encode()


def _discovery(base, title, members, graph, ref, websites):
    """DCAT 3 membership and download, with VoID source and target dataset IRIs."""
    foaf = {"foaf": "http://xmlns.com/foaf/0.1/"} if websites else {}

    def dataset(endpoint):
        return {"@id": graph["nodes"][endpoint["node"]]["binding"]["datasetId"]}

    return {
        "@context": {"dcat": "http://www.w3.org/ns/dcat#", "dct": "http://purl.org/dc/terms/",
                     "void": "http://rdfs.org/ns/void#", **foaf},
        "@id": base, "@type": "dcat:Catalog", "dct:title": title,
        "dcat:catalog": [{"@id": m["id"], "@type": "dcat:Catalog", "dct:title": m["title"],
                          "dcat:landingPage": {"@id": m["url"]},
                          **({"foaf:homepage": homepage(websites[name])} if name in websites else {})}
                         for name, m in members.items()],
        "dcat:dataset": [{"@id": base + "#record-graph", "@type": "dcat:Dataset",
                          "dct:title": "Record relationships", "dcat:distribution": [{
                              "@type": "dcat:Distribution", "dcat:downloadURL": {"@id": ref["url"]},
                              "dcat:mediaType": {"@id": "https://www.iana.org/assignments/media-types/application/json"}
                          }]}],
        "@included": [{"@id": child_iri(e["id"], "linkset"), "@type": "void:Linkset",
                       "void:subjectsTarget": dataset(e["source"]), "void:objectsTarget": dataset(e["target"]),
                       "void:linkPredicate": {"@id": e["id"]}}
                      for e in graph["edges"]
                      if graph["nodes"][e["source"]["node"]]["catalogId"]
                      != graph["nodes"][e["target"]["node"]]["catalogId"]],
    }


_POLICY_FIELDS = (
    "relationships",
    "federatedImports",
    "requiredDiscovery",
    "parquetOrigins",
    "deriveJoins",
    "derivedConcepts",
    "derivedAnchors",
    "excludeDerived",
    "example",
    "picks",
    "combinedViews",
    "feeds",
    "rowSearch",
    "websites",
    "exactKeyIndex",
    "graphIndex",
    "browserGraph",
)

_FEDERATION_ASSET_REL_RE = re.compile(
    r"current\.json"
    r"|releases/[0-9a-f]{64}/federation\.json"
    r"|objects/[0-9a-f]{64}/(?:"
    r"record-graph\.json|routes\.sql|traverse\.sql|ontology-index\.json"
    r"|ontology-concepts-[0-9]{3,}\.json|profile\.json)"
)


def is_federation_asset_key(prefix: str, key: str) -> bool:
    """Return True iff key is an authorized federation asset path under prefix."""
    if not isinstance(prefix, str) or not isinstance(key, str):
        return False
    if "//" in prefix or any(c in prefix for c in ("\\", "?", "#", "%")) or any(
        ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in prefix
    ):
        return False
    if any(c in key for c in ("\\", "?", "#", "%")) or any(
        ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in key
    ):
        return False
    clean_prefix = prefix.strip("/")
    if clean_prefix:
        if any(part in ("", ".", "..") for part in clean_prefix.split("/")):
            return False
        head = clean_prefix + "/"
        if not key.startswith(head):
            return False
        rel = key[len(head):]
    else:
        if prefix not in ("", "/"):
            return False
        rel = key
    return bool(_FEDERATION_ASSET_REL_RE.fullmatch(rel))


def _public_offers(document: Mapping[str, Any]) -> dict[str, Any]:
    """Keep private service bindings in the local profile, outside both public artifacts."""
    public = dict(document)
    for field in INDEX_OFFER_FIELDS:
        if field not in document:
            continue
        visible = []
        for offer in document[field]:
            if isinstance(offer, Mapping) and isinstance(offer.get("url"), str):
                try:
                    host = (urlsplit(offer["url"]).hostname or "").rstrip(".").lower()
                except ValueError:
                    _require(False, f"Invalid endpoint in public {field}")
                if host.endswith(".internal"):
                    continue
            visible.append(offer)
        public[field] = visible
    if "relationships" in document and isinstance(document["relationships"], list):
        graph_index = public.get("graphIndex", ())
        visible_graph_edges: set[tuple[str, str]] = set()
        if isinstance(graph_index, list):
            for offer in graph_index:
                if not isinstance(offer, Mapping):
                    continue
                offer_cat = offer.get("catalog")
                edge_types = offer.get("edgeTypes", ())
                if not isinstance(offer_cat, str) or not isinstance(edge_types, list):
                    continue
                for edge in edge_types:
                    if isinstance(edge, Mapping) and edge.get("origin") == "federation" and isinstance(edge.get("id"), str):
                        visible_graph_edges.add((offer_cat, edge["id"]))
        kept_relationships = []
        for link in document["relationships"]:
            if isinstance(link, Mapping) and link.get("graphIndexOnly") is True:
                src = link.get("source")
                src_cat = src.get("catalog") if isinstance(src, Mapping) else None
                link_id = link.get("id")
                if not (isinstance(src_cat, str) and isinstance(link_id, str) and (src_cat, link_id) in visible_graph_edges):
                    continue
            kept_relationships.append(link)
        public["relationships"] = kept_relationships
    return public


def require_public_endpoints(document: Mapping[str, Any]) -> None:
    _require(_public_offers(document) == document, "Private endpoint in public federation")


def _canonical_profile(base, profile, specs):
    """Build the canonical declarative policy profile without volatile member release pins."""
    canonical = {
        "id": base,
        "title": profile["title"],
        "catalogs": {
            name: {
                "id": spec["id"],
                "title": spec["title"],
                "current": spec["current"],
            }
            for name, spec in sorted(specs.items())
        },
    }
    if "requiredDiscovery" in profile:
        req = profile["requiredDiscovery"]
        _require(
            isinstance(req, list) and all(isinstance(k, str) and k in specs for k in req),
            "Invalid requiredDiscovery registration list",
        )
    if "parquetOrigins" in profile:
        origins = profile["parquetOrigins"]
        _require(isinstance(origins, list), "parquetOrigins must be a list of HTTPS URLs")
        for url in origins:
            _https(url)
    for field in _POLICY_FIELDS:
        if field in profile:
            canonical[field] = profile[field]
    return canonical


def build_federation(
    profile: dict[str, Any],
    peers: dict[str, Any],
    *,
    derivation_candidate_sha256: str | None = None,
    extra_exclude_derived: list[dict[str, Any]] | None = None,
    drop_missing_offers: bool = False,
    strict_byte_sizes: bool = False,
    release_manifests: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Return the exact relative keys and bytes to stage. No data reads or network access.

    A pick, combined view, feed or row search whose table is gone stops the build, unless `drop_missing_offers` leaves it out.
    """
    try:
        _require(isinstance(drop_missing_offers, bool), "drop_missing_offers must be a boolean")
        return _build(
            profile,
            peers,
            derivation_candidate_sha256=derivation_candidate_sha256,
            extra_exclude_derived=extra_exclude_derived,
            drop_missing_offers=drop_missing_offers,
            strict_byte_sizes=strict_byte_sizes,
            release_manifests=release_manifests,
        )
    except (KeyError, TypeError, AttributeError) as exc:
        raise CodedError("CATALOG-FEDERATION", f"Invalid federation profile or catalog: {exc}") from exc


_REQUIRED_SPEC_KEYS = frozenset({"id", "title", "url", "lockSha256", "current"})
_ALLOWED_SPEC_KEYS = _REQUIRED_SPEC_KEYS | {"searchRouting"}
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_MAX_SEARCH_ROUTING_BYTES = 512 * 1024
_ROUTING_REL_RE = re.compile(r"^releases/[0-9a-f]{64}/catalog/search-routing\.json$")


def _validated_search_routing_pin(entry: Any, spec: Mapping[str, Any], label: str) -> dict[str, Any]:
    """Validate a member's pinned public `search-routing.json` descriptor."""
    _require(isinstance(entry, Mapping) and set(entry) == {"url", "sha256", "size"},
             f"Invalid searchRouting pin for {label}")
    expected_url = urljoin(spec["url"], "search-routing.json")
    url = entry["url"]
    _require(url == expected_url and _https(url).endswith("/search-routing.json"),
             f"searchRouting URL must sit alongside catalog.ddk.json for {label}")
    current_dir = urljoin(spec["current"], ".")
    rel_path = url.removeprefix(current_dir) if url.startswith(current_dir) else ""
    _require(bool(_ROUTING_REL_RE.fullmatch(rel_path)),
             f"searchRouting URL escaped catalog release directory for {label}")
    host = (urlsplit(url).hostname or "").rstrip(".").lower()
    _require(not host.endswith(".internal"), f"Private searchRouting endpoint for {label}")
    digest = entry["sha256"]
    _require(isinstance(digest, str) and bool(_HEX64_RE.fullmatch(digest)),
             f"Invalid searchRouting sha256 for {label}")
    size = entry["size"]
    _require(type(size) is int and 0 < size < _MAX_SEARCH_ROUTING_BYTES,
             f"Invalid searchRouting size for {label}")
    return {"url": url, "sha256": digest, "size": size}


def _search_routing_from_manifest(
    manifest: Mapping[str, Any],
    spec: Mapping[str, Any],
    catalog_sha256: str,
    label: str,
) -> dict[str, Any] | None:
    """Extract and verify an optional `search-routing.json` pin from a catalog's `release.manifest.json`."""
    _require(isinstance(manifest, Mapping), f"Invalid release manifest for {label}")
    entries = manifest.get("catalog_artifacts")
    _require(isinstance(entries, list), f"Release manifest missing catalog_artifacts for {label}")
    by_name: dict[str, Mapping[str, Any]] = {}
    for item in entries:
        _require(isinstance(item, Mapping) and isinstance(item.get("name"), str),
                 f"Invalid catalog_artifacts entry for {label}")
        _require(item["name"] not in by_name, f"Duplicate catalog artifact {item['name']!r} for {label}")
        by_name[item["name"]] = item
    lock_item = by_name.get("catalog.lock.json")
    cat_item = by_name.get("catalog.ddk.json")
    _require(lock_item is not None and lock_item.get("sha256") == spec["lockSha256"],
             f"Release manifest lock pin mismatch for {label}")
    _require(cat_item is not None and cat_item.get("sha256") == catalog_sha256,
             f"Release manifest catalog pin mismatch for {label}")
    routing = by_name.get("search-routing.json")
    if routing is None:
        return None
    expected_url = urljoin(spec["url"], "search-routing.json")
    expected_key = urlsplit(expected_url).path.lstrip("/")
    _require(routing.get("remote_key") == expected_key,
             f"search-routing.json remote_key escaped release directory for {label}")
    return _validated_search_routing_pin(
        {"url": expected_url, "sha256": routing.get("sha256"), "size": routing.get("size")},
        spec,
        label,
    )


def _catalog_index(specs, peers, release_manifests=None):
    """Resolve the selected public bindings once for discovery or an explicit indexed read."""
    _require(peers and set(peers) <= set(specs), "Unknown or missing federation registration")
    if release_manifests is not None:
        _require(isinstance(release_manifests, Mapping) and set(release_manifests) <= set(specs),
                 "Unknown catalog in release_manifests")
    catalogs, members, index = {}, {}, {}
    for name in sorted(peers):
        spec = specs[name]
        _require(_REQUIRED_SPEC_KEYS <= set(spec) <= _ALLOWED_SPEC_KEYS
                 and _https(spec["url"]).endswith("/catalog.ddk.json") and _https(spec["current"])
                 and spec["current"].endswith("/current.json") and isinstance(spec["title"], str)
                 and spec["lockSha256"], f"Invalid public catalog registration {name}")
        artifacts = load_catalog_artifacts(peers[name], expected_lock_sha256=spec["lockSha256"], audience="public")
        catalog = catalogs[name] = artifacts.catalog
        _require(catalog["id"] == spec["id"] and catalog["audience"] == "public"
                 and catalog["id"] not in {m["id"] for m in members.values()}, f"Catalog identity mismatch for {name}")
        release = _release(catalog)
        catalog_sha256 = sha256(artifacts.artifacts["catalog.ddk.json"]).hexdigest()
        routing_pin = (
            _validated_search_routing_pin(spec["searchRouting"], spec, name)
            if "searchRouting" in spec else None
        )
        if release_manifests is not None and name in release_manifests:
            manifest_pin = _search_routing_from_manifest(release_manifests[name], spec, catalog_sha256, name)
            if routing_pin is not None:
                _require(manifest_pin == routing_pin,
                         f"searchRouting pin disagrees with release manifest for {name}")
            else:
                routing_pin = manifest_pin
        base_spec = {k: v for k, v in spec.items() if k != "searchRouting"}
        member = members[name] = {
            **base_spec,
            "releaseId": release["id"],
            "lockUrl": urljoin(spec["url"], "catalog.lock.json"),
            "catalogSha256": catalog_sha256,
            **({"searchRouting": routing_pin} if routing_pin is not None else {}),
        }
        for node, columns in _datasets(name, member, catalog, release):
            for key in {node["alias"], node["binding"]["datasetId"]}:
                _require((name, key) not in index, f"Ambiguous dataset {key}")
                index[name, key] = node, columns
    return catalogs, members, index


def _build(
    profile,
    peers,
    *,
    derivation_candidate_sha256=None,
    extra_exclude_derived=None,
    drop_missing_offers=False,
    strict_byte_sizes=False,
    release_manifests=None,
):
    base = _https(profile["id"])
    _require(base.endswith("/") and isinstance(profile["title"], str) and profile["title"], "Need title and base URL ending in /")
    specs = profile["catalogs"]
    _require(peers and set(specs) == set(peers), "Supply exactly the federation's catalog registrations")
    catalogs, members, index = _catalog_index(specs, peers, release_manifests=release_manifests)
    if extra_exclude_derived is not None:
        _require(profile.get("deriveJoins") is True, "extra_exclude_derived requires deriveJoins=True")
        _require(isinstance(extra_exclude_derived, list), "extra_exclude_derived must be a list")
        base_excludes = profile.get("excludeDerived", [])
        _require(isinstance(base_excludes, list), "excludeDerived must be a list")
        graph_profile = {**profile, "excludeDerived": [*base_excludes, *extra_exclude_derived]}
    else:
        graph_profile = profile
    graph = _graph(
        catalogs, members, index, profile.get("relationships", ()), profile.get("federatedImports"), profile=graph_profile
    )
    validate_record_graph_byte_sizes(graph, require_present=strict_byte_sizes)
    files = {}

    def asset(name, data, directory="objects"):
        digest = sha256(data).hexdigest()
        path = f"{directory}/{digest}/{name}"
        files[path] = data
        return {"url": base + path, "sha256": digest, "size": len(data)}

    websites = check_websites(profile.get("websites", {}), specs)
    ref = asset("record-graph.json", _bytes(graph))
    ontology_ref = build_ontology_slices(catalogs, members, graph, asset)
    profile_ref = asset("profile.json", _bytes(_public_offers(_canonical_profile(base, profile, specs))))
    federation = {
        **_discovery(base, profile["title"], members, graph, ref, websites),
        "schema_version": "ddk-federation-v1", "catalogs": members, "graph": ref,
        "ontology": ontology_ref, "profile": profile_ref,
        "usage": "Verify SHA-256 before use. Each member url pins a catalog release. current is for discovery only. "
                 "The graph indexes disclosed top-level equality joins over public Parquet in those releases. "
                 "Nodes marked live_external have mutable bytes. Run DuckDB locally with httpfs. "
                 "Where provided, example.routes finds candidate paths with a recursive CTE and example.duckdb "
                 "queries records along example.path. matching_rows counts joined combinations per key tuple. "
                 "Review SQL before running it.",
    }
    if profile.get("deriveJoins") is True:
        if derivation_candidate_sha256 is not None:
            _require(
                isinstance(derivation_candidate_sha256, str)
                and bool(re.fullmatch("[0-9a-f]{64}", derivation_candidate_sha256)),
                "Invalid derivation_candidate_sha256",
            )
            cand_sha = derivation_candidate_sha256
        else:
            derived_ids = sorted(e["id"] for e in graph["edges"] if e.get("origin") == "derived")
            cand_sha = sha256(_bytes(derived_ids)).hexdigest()
        federation["derivation"] = {"candidateSha256": cand_sha}
    else:
        _require(derivation_candidate_sha256 is None, "derivation_candidate_sha256 requires deriveJoins=True")
    if websites:
        federation["websites"] = websites
    offers = (
        ("picks", resolve_picks),
        ("combinedViews", resolve_views),
        ("feeds", resolve_feeds),
        ("rowSearch", resolve_row_search),
        ("exactKeyIndex", resolve_exact_key_index),
        ("graphIndex", resolve_graph_index),
        ("browserGraph", resolve_browser_graph),
    )
    for field, resolve in offers:
        if field in profile:
            if field == "rowSearch":
                lists = {name: _public_list_columns(catalog) for name, catalog in catalogs.items()}
                federation[field], missing = resolve_row_search(profile[field], index, lists)
            else:
                federation[field], missing = resolve(profile[field], index)
            _require(drop_missing_offers or not missing, f"Unpublished {field}: " + "; ".join(missing))
    # Inherit self-declared catalog index offers when the federation profile does not specify that catalog.
    profile_covered = {
        field: {
            entry["catalog"]
            for entry in profile.get(field, ())
            if isinstance(entry, Mapping) and isinstance(entry.get("catalog"), str)
        }
        for field in INDEX_OFFER_FIELDS
    }
    for name in sorted(catalogs):
        skip_fields = {field for field in INDEX_OFFER_FIELDS if name in profile_covered[field]}
        cat_offers, cat_missing = resolve_catalog_index_offers(
            catalogs[name],
            index,
            catalog_name=name,
            skip_fields=skip_fields,
        )
        _require(drop_missing_offers or not cat_missing, f"Unpublished catalog index offers for {name}: " + "; ".join(cat_missing))
        for field, entries in cat_offers.items():
            federation.setdefault(field, []).extend(entries)
    if "example" in profile:
        example = profile["example"]
        _require(set(example) == {"description", "path", "start", "end"}
                 and isinstance(example["description"], str) and isinstance(example["path"], list)
                 and all(set(h) == {"id", "direction"} for h in example["path"]), "Invalid example")
        sql = traversal_sql(graph, example["path"], start=example["start"], end=example["end"])
        federation["example"] = {
            **example, "duckdb": asset("traverse.sql", sql.encode()),
            "routes": asset("routes.sql", _routes(graph, ref, example)),
        }
    federation = _public_offers(federation)
    manifest = asset("federation.json", _bytes(federation), "releases")
    files["current.json"] = _bytes({
        "schema_version": "ddk-federation-pointer-v1", "id": base, "title": profile["title"],
        "release_id": manifest["sha256"], "federation": manifest,
        "usage": "Fetch federation.url and check sha256. Follow catalogs for pinned members, graph.url for "
                 "bidirectional record joins, example.routes.url for route discovery and example.duckdb.url "
                 "for records when present.",
    })
    return files


def write_federation(files: dict[str, Any], output: Path | str) -> None:
    root = Path(output)
    _require(not root.exists(), "Choose a new federation output directory")
    root.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=root.parent) as tmp:
        for key, data in files.items():
            path = Path(tmp, key)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        Path(tmp).rename(root)
