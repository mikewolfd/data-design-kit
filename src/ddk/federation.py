"""Build a public, static federation from independently locked DDK catalogs."""

from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urljoin, urlsplit

from .catalog_access import CatalogError
from .catalog_delivery import load_catalog_artifacts
from .catalog_graph import child_iri
from .catalog_query import defined_column_kind, disclosed_dataset_columns
from .documents import json_dumps
from .publication import _validate_external_http_url


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _https(url):
    _require(isinstance(url, str) and url.startswith("https://"), "Expected a public HTTPS URL")
    _require(not any(c in url for c in ("*", "[", "]", "\\", "\x00", "\r", "\n")),
             "Public URLs must identify one file without wildcards")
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
            "alias": alias, "datasetTitle": dataset.get("title", alias), "location": _https(rep["location"]),
            "binding": {"datasetId": dataset["id"], "versionId": version["id"],
                        "representationId": rep["id"], "releaseId": release["id"]},
        }
        if "byteSize" in rep:
            node["byteSize"] = rep["byteSize"]
        if "sha256" in value:
            node["sha256"] = value["sha256"]
        else:
            node["sourceMode"] = "live_external"
        fields = definitions.get(alias, {}).get("properties", ())
        yield node, {f["name"]: f["logicalType"] for f in fields
                     if f["name"] in columns and f.get("logicalType") and defined_column_kind(f) == "scalar"}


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
    if "when" in endpoint:
        when = endpoint["when"]
        clauses = _clauses(when)
        if not isinstance(clauses, list) or not clauses:
            return None
        for clause in clauses:
            if (not isinstance(clause, dict) or set(clause) != {"field", "equals"}
                    or not isinstance(clause["field"], str) or clause["field"] not in grants
                    or not isinstance(clause["equals"], (str, int, Decimal))):
                return None
        result["when"] = when
    return node, result, [grants[f] for f in fields]


def _flat(endpoint):
    paths = endpoint.get("paths", ())
    fields = [path[0].get("field") if len(path) == 1 else None for path in paths]
    return {**endpoint, "fields": fields}


def _graph(catalogs, members, index, links):
    nodes, edges, positions, seen = [], [], {}, set()
    registrations = {v["id"]: k for k, v in members.items()}

    def bind(endpoint):
        node, data, _ = endpoint
        key = node["catalogId"], node["alias"]
        if key not in positions:
            positions[key] = len(nodes)
            nodes.append(node)
        return {"node": positions[key], **data}

    def add(rel, left, right, origin, nulls):
        _require(isinstance(rel, str) and urlsplit(rel).scheme and rel not in seen,
                 f"Expected a unique relationship IRI: {rel}")
        seen.add(rel)
        edges.append({"id": rel, "origin": origin, "source": bind(left), "target": bind(right), "nulls": nulls})

    for name, catalog in catalogs.items():
        for rel in catalog.get("relationships", ()):
            target = rel["target"]
            if (rel["match"] != "equal" or rel["nulls"] not in ("skip", "match", "reject")
                    or target.get("external") or rel["scope"] not in ("version_pair", "same_release")):
                continue
            peer = name
            if "catalog" in target:
                pin = catalog.get("imports", {}).get(target["catalog"])
                if not pin or rel["scope"] != "version_pair":
                    continue
                peer = registrations.get(pin["id"])
                if not peer:
                    continue
                _require(peer != name and pin["audience"] == "public"
                         and pin["lockSha256"] == members[peer]["lockSha256"],
                         f"Import pin mismatch for {name} -> {peer}")
            left = _endpoint(index, name, _flat(rel["source"]))
            right = _endpoint(index, peer, _flat(target))
            if left and right and left[2] == right[2]:
                add(rel["id"], left, right, "catalog", rel["nulls"])

    for link in links:
        _require(set(link) == {"id", "source", "target"}, "Invalid federation relationship")
        left, right = link["source"], link["target"]
        for side in (left, right):
            _require(set(side) <= {"catalog", "dataset", "fields", "when"}, "Unexpected endpoint field")
        source = _endpoint(index, left["catalog"], left)
        target = _endpoint(index, right["catalog"], right)
        _require(source and target and left["catalog"] != right["catalog"]
                 and source[2] == target[2],
                 f"Unresolved or undisclosed federation keys for {link['id']}")
        add(link["id"], source, target, "federation", "skip")
    return {"schema_version": "ddk-record-graph-v1", "nodes": nodes, "edges": edges,
            "usage": "Each endpoint.node is a zero-based index into nodes. Read location as Parquet. "
                     "Join corresponding fields in order. Apply the when equality or every when.all equality on its own endpoint. "
                     "Reverse by swapping entire endpoints. Skip nulls for skip, reject null keys for reject, "
                     "use IS NOT DISTINCT FROM for match. A path describes possible joins, not guaranteed rows."}


def _literal(value):
    _require(isinstance(value, str) and "\0" not in value, "Expected a SQL string")
    return "'" + value.replace("'", "''") + "'"


def _query(graph, steps, seed, label):
    def column(i, name):
        return f't{i}."' + name.replace('"', '""') + '"'

    def table(i, endpoint):
        return f"read_parquet({_literal(graph['nodes'][endpoint['node']]['location'])}) AS t{i}"

    first = steps[0][0]
    joins, columns = [], [f"{_literal(label)} AS direction"]
    where = [f"{column(0, first['fields'][0])} = {_literal(seed)}"]
    previous = first
    for i, (left, right, nulls) in enumerate(steps):
        _require(previous["node"] == left["node"], "Disconnected example path")
        op = "IS NOT DISTINCT FROM" if nulls == "match" else "="
        on = []
        for j, (a, b) in enumerate(zip(left["fields"], right["fields"])):
            x, y = column(i, a), column(i + 1, b)
            on.append(f"{x} {op} {y}")
            columns.extend([f"{x} AS from_{i+1}_{j+1}", f"{y} AS to_{i+1}_{j+1}"])
        for n, side in ((i, left), (i + 1, right)):
            for test in _clauses(side.get("when", {"all": []})):
                value = test["equals"]
                literal = _literal(value) if isinstance(value, str) else json_dumps(value)
                on.append(f"{column(n, test['field'])} = {literal}")
        joins.append(f"JOIN {table(i+1, right)} ON " + " AND ".join(on))
        previous = right
    return "\n".join(["SELECT DISTINCT " + ",\n       ".join(columns), "FROM " + table(0, first),
                       *joins, "WHERE " + " AND ".join(where), "LIMIT 25;"])


def traversal_sql(graph, path, *, start, end):
    """Render two DuckDB queries from a verified graph and ordered {id, direction} hops."""
    for node in graph["nodes"]:
        _https(node["location"])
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
               edges: 'STRUCT(id VARCHAR, source STRUCT(node INTEGER), target STRUCT(node INTEGER))[]'}})
),
datasets AS (
  SELECT unnest(nodes) AS ds, generate_subscripts(nodes, 1) - 1 AS n FROM graph
),
links AS (SELECT unnest(edges) AS e FROM graph),
arcs AS (
  SELECT e.source.node AS src, e.target.node AS dst, e.id AS id, 'forward' AS direction FROM links
  UNION ALL
  SELECT e.target.node, e.source.node, e.id, 'reverse' FROM links
),
walk(n, depth, route) AS (
  SELECT n, 0, []::STRUCT(id VARCHAR, direction VARCHAR)[] FROM datasets
  WHERE ds.catalogId = {_literal(first['catalogId'])} AND ds.alias = {_literal(first['alias'])}
  UNION ALL
  SELECT a.dst, w.depth + 1, list_append(w.route, struct_pack(id := a.id, direction := a.direction))
  FROM walk w JOIN arcs a ON a.src = w.n
  WHERE w.depth < {len(example['path'])}
  QUALIFY row_number() OVER (PARTITION BY a.dst ORDER BY w.n, a.id) = 1
)
SELECT depth, route FROM walk JOIN datasets USING (n)
WHERE ds.catalogId = {_literal(last['catalogId'])} AND ds.alias = {_literal(last['alias'])}
ORDER BY depth LIMIT 1;
""".encode()


def _discovery(base, title, members, graph, ref):
    """DCAT 3 membership and download, with VoID source and target dataset IRIs."""
    def dataset(endpoint):
        return {"@id": graph["nodes"][endpoint["node"]]["binding"]["datasetId"]}

    return {
        "@context": {"dcat": "http://www.w3.org/ns/dcat#", "dct": "http://purl.org/dc/terms/",
                     "void": "http://rdfs.org/ns/void#"},
        "@id": base, "@type": "dcat:Catalog", "dct:title": title,
        "dcat:catalog": [{"@id": m["id"], "@type": "dcat:Catalog", "dct:title": m["title"],
                          "dcat:landingPage": {"@id": m["url"]}} for m in members.values()],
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


def build_federation(profile, peers):
    """Return the exact relative keys and bytes to stage. No data reads or network access."""
    try:
        return _build(profile, peers)
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError(f"Invalid federation profile or catalog: {exc}") from exc


def _build(profile, peers):
    base = _https(profile["id"])
    _require(base.endswith("/") and isinstance(profile["title"], str) and profile["title"], "Need title and base URL ending in /")
    specs = profile["catalogs"]
    _require(peers and set(specs) == set(peers), "Supply exactly the federation's catalog registrations")
    catalogs, members, index = {}, {}, {}
    for name in sorted(peers):
        spec = specs[name]
        _require(set(spec) == {"id", "title", "url", "lockSha256", "current"}
                 and _https(spec["url"]).endswith("/catalog.ddk.json") and _https(spec["current"])
                 and spec["current"].endswith("/current.json") and isinstance(spec["title"], str)
                 and spec["lockSha256"], f"Invalid public catalog registration {name}")
        artifacts = load_catalog_artifacts(peers[name], expected_lock_sha256=spec["lockSha256"], audience="public")
        catalog = catalogs[name] = artifacts.catalog
        _require(catalog["id"] == spec["id"] and catalog["audience"] == "public"
                 and catalog["id"] not in {m["id"] for m in members.values()}, f"Catalog identity mismatch for {name}")
        release = _release(catalog)
        member = members[name] = {**spec, "releaseId": release["id"], "lockUrl": urljoin(spec["url"], "catalog.lock.json"),
                                  "catalogSha256": sha256(artifacts.artifacts["catalog.ddk.json"]).hexdigest()}
        for node, columns in _datasets(name, member, catalog, release):
            for key in {node["alias"], node["binding"]["datasetId"]}:
                _require((name, key) not in index, f"Ambiguous dataset {key}")
                index[name, key] = node, columns
    graph = _graph(catalogs, members, index, profile.get("relationships", ()))
    files = {}

    def asset(name, data, directory="objects"):
        digest = sha256(data).hexdigest()
        path = f"{directory}/{digest}/{name}"
        files[path] = data
        return {"url": base + path, "sha256": digest, "size": len(data)}

    ref = asset("record-graph.json", _bytes(graph))
    federation = {
        **_discovery(base, profile["title"], members, graph, ref),
        "schema_version": "ddk-federation-v1", "catalogs": members, "graph": ref,
        "usage": "Verify SHA-256 before use. Each member url pins a catalog release. current is for discovery only. "
                 "The graph indexes disclosed top-level equality joins over public Parquet in those releases. "
                 "Nodes marked live_external have mutable bytes. Run DuckDB locally with httpfs. "
                 "Where provided, example.routes finds candidate paths with a recursive CTE and example.duckdb "
                 "queries records along the stated example.path. Review SQL before running it.",
    }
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
    manifest = asset("federation.json", _bytes(federation), "releases")
    files["current.json"] = _bytes({
        "schema_version": "ddk-federation-pointer-v1", "id": base, "title": profile["title"],
        "release_id": manifest["sha256"], "federation": manifest,
        "usage": "Fetch federation.url and check sha256. Follow catalogs for pinned members, graph.url for "
                 "bidirectional record joins, example.routes.url for route discovery and example.duckdb.url "
                 "for records when present.",
    })
    return files


def write_federation(files, output):
    root = Path(output)
    _require(not root.exists(), "Choose a new federation output directory")
    root.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=root.parent) as tmp:
        for key, data in files.items():
            path = Path(tmp, key)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        Path(tmp).rename(root)
