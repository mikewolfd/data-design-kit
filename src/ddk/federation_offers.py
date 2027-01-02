"""Check what a federation offers beyond its links: views that combine two catalogs, tables other sites may read, and row search."""

from __future__ import annotations

from collections.abc import Collection, Mapping
import re
from typing import Any
from urllib.parse import urlsplit

from .catalog_access import CatalogError
from .catalog_query import column_use, defined_column_kind, disclosed_dataset_field_paths
from .combined_view import CombinedView
from .documents import CodedError
from .graph_index import validate_when_clause, when_clause_fields
from .index_ports import (
    CARDINALITIES,
    EXACT_KEY_SHARD_HASH,
    EXACT_KEY_SHARD_HASHES,
    INDEX_OFFERS_EXT,
    KEY_ENCODINGS,
    LEGACY_ROW_SEARCH_SCHEMA,
    MAX_ROW_SEARCH_TABLES_PER_QUERY,
    V1_GRAPH_OFFER_SCHEMA,
    V2_MANIFEST_SCHEMA,
)
from .publication import _validate_external_http_url

INDEX_OFFER_FIELDS = ("rowSearch", "exactKeyIndex", "graphIndex", "browserGraph")

_MOST = 24
_MOST_NON_SEARCH_TABLES = 256
_MAX_HASH_SHARDS = 4096
# Every search reads the index of each table, so more tables cost more.
_SEARCHED = MAX_ROW_SEARCH_TABLES_PER_QUERY
_HTTPS_ENDPOINT_RE = re.compile(r"https://[a-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~-]+)+")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_VALID_ORIGINS = frozenset({"catalog", "federation", "derived"})
_VALID_ROW_SEARCH_SCHEMAS = frozenset({LEGACY_ROW_SEARCH_SCHEMA, V2_MANIFEST_SCHEMA})

Tables = Mapping[tuple[str, str], tuple[Any, Any]]


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", message)


def _require_https_endpoint(url: Any, message: str) -> str:
    """Validate an HTTPS endpoint with a non-traversal path, valid port, and public/multi-label DNS host."""
    _require(isinstance(url, str) and bool(_HTTPS_ENDPOINT_RE.fullmatch(url)), message)
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise CodedError("CATALOG-FEDERATION", message) from exc
    _require(port is None or port >= 1, message)
    segments = parsed.path.split("/")[1:]
    _require(bool(segments) and all(seg not in ("", ".", "..") for seg in segments), message)
    host = (parsed.hostname or "").lower()
    _require("." in host and all(host.split(".")) and not host.endswith(".localhost"), message)
    try:
        return _validate_external_http_url(url, allow_insecure_http=False, allow_query=False)
    except CatalogError as exc:
        raise CodedError("CATALOG-FEDERATION", message) from exc


def resolve_views(views: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return the combined views whose tables are public, and a sentence about each of the others."""
    _require(isinstance(views, list) and len(views) <= _MOST, f"combinedViews must be a list of at most {_MOST}")
    kept, missing, seen = [], [], set()
    for definition in views:
        view = CombinedView(definition)
        _require(view.name not in seen, f"Repeated combined view {view.name}")
        seen.add(view.name)
        gone = sorted(f"{catalog}/{dataset}" for catalog, datasets in view.inputs.items() for dataset in datasets
                      if (catalog, dataset) not in tables)
        if gone:
            missing.append(f"combined view {view.name}: no public table {', '.join(gone)}")
        else:
            kept.append(definition)
    return kept, missing


def resolve_feeds(feeds: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return the feeds with only the tables still read from the reviewed file, and a sentence about each other one."""
    _require(isinstance(feeds, list) and len(feeds) <= _MOST, f"feeds must be a list of at most {_MOST}")
    kept, missing, seen = [], [], set()
    for feed in feeds:
        _require(isinstance(feed, Mapping) and set(feed) == {"catalog", "origin", "tables"}
                 and isinstance(feed["catalog"], str) and isinstance(feed["origin"], str)
                 and re.fullmatch(r"https://[a-z0-9.-]+(:[0-9]{1,5})?", feed["origin"]),
                 "A feed needs a catalog, the HTTPS origin that may read it, and tables")
        try:
            origin_port = urlsplit(feed["origin"]).port
        except ValueError as exc:
            raise CodedError("CATALOG-FEDERATION", "A feed needs a catalog, the HTTPS origin that may read it, and tables") from exc
        _require(origin_port is None or origin_port >= 1,
                 "A feed needs a catalog, the HTTPS origin that may read it, and tables")
        _require(feed["catalog"] not in seen, f"Repeated feed for {feed['catalog']}")
        seen.add(feed["catalog"])
        _require(isinstance(feed["tables"], list) and 0 < len(feed["tables"]) <= _MOST,
                 f"A feed needs from 1 to {_MOST} tables")
        shown, named = [], set()
        for table in feed["tables"]:
            _require(isinstance(table, Mapping) and set(table) == {"dataset", "location"}
                     and all(isinstance(v, str) for v in table.values()) and table["location"].startswith("https://"),
                     "A feed's table needs a dataset and its HTTPS location")
            _require(table["dataset"] not in named, f"Repeated table {table['dataset']} in a feed")
            named.add(table["dataset"])
            node, _ = tables.get((feed["catalog"], table["dataset"]), ({}, None))
            if node.get("sourceMode") == "live_external" and node.get("location") == table["location"]:
                shown.append(table)
            else:
                missing.append(f"feed: {feed['catalog']}/{table['dataset']} is not a public live file at {table['location']}")
        if shown:
            kept.append({**feed, "tables": shown})
    return kept, missing


def _validate_string_list(value: Any, label: str, *, allow_empty: bool = True, max_len: int = _MOST) -> None:
    _require(
        isinstance(value, list)
        and (allow_empty or bool(value))
        and len(value) <= max_len
        and all(isinstance(v, str) and v for v in value),
        label,
    )


def _public_list_columns(catalog: Mapping[str, Any]) -> dict[str, set[str]]:
    """Return each table's fully public columns that hold a list of single values."""
    definitions = ((catalog.get("extensions") or {}).get("urn:ddk:catalog:assembly") or {}).get("datasetDefinitions") or {}
    found: dict[str, set[str]] = {}
    for dataset in catalog.get("datasets", ()):
        properties = (definitions.get(dataset["alias"]) or {}).get("properties") or ()
        lists = {prop["name"] for prop in properties if defined_column_kind(prop) == "scalar-list"}
        if lists and dataset.get("disclosure") != "withheld":
            paths = disclosed_dataset_field_paths(dict(catalog), dataset) or []
            found[dataset["alias"]] = {name for name in lists if column_use(paths, name, "scalar-list") == "whole"}
    return found


def resolve_row_search(
    searches: Any, tables: Tables, list_columns: Mapping[str, Mapping[str, Collection[str]]] | None = None,
) -> tuple[list[Any], list[str]]:
    """Return the row searches with only the tables whose columns are all public, and a sentence about each other one."""
    _require(isinstance(searches, list) and len(searches) <= _MOST, f"rowSearch must be a list of at most {_MOST}")
    kept, missing, seen = [], [], set()
    allowed_search_keys = {"catalog", "url", "tables", "schemaVersion", "capabilities"}
    allowed_table_keys = {
        "dataset", "title", "text", "date", "link", "facets", "metadataFields",
        "suggestFilters", "group_by", "identifiers", "recencyPolicy", "excludeFromSuperIndex",
    }
    for search in searches:
        _require(
            isinstance(search, Mapping)
            and {"catalog", "url", "tables"} <= set(search) <= allowed_search_keys
            and isinstance(search["catalog"], str),
            "A row search needs a catalog, the HTTPS address that answers for it, with a path, and tables",
        )
        _require_https_endpoint(
            search["url"],
            "A row search needs a catalog, the HTTPS address that answers for it, with a path, and tables",
        )
        if "schemaVersion" in search:
            _require(
                isinstance(search["schemaVersion"], str) and search["schemaVersion"] in _VALID_ROW_SEARCH_SCHEMAS,
                f"A row search schemaVersion must be one of {', '.join(sorted(_VALID_ROW_SEARCH_SCHEMAS))}",
            )
        if "capabilities" in search:
            _validate_string_list(search["capabilities"], "A row search capabilities field must be a list of strings")
        _require(search["catalog"] not in seen, f"Repeated row search for {search['catalog']}")
        seen.add(search["catalog"])
        _require(isinstance(search["tables"], list) and 0 < len(search["tables"]) <= _SEARCHED,
                 f"A row search needs from 1 to {_SEARCHED} tables")
        shown, named = [], set()
        for table in search["tables"]:
            _require(
                isinstance(table, Mapping)
                and {"dataset", "title", "text"} <= set(table) <= allowed_table_keys
                and all(
                    isinstance(v, str) and v
                    for k, v in table.items()
                    if k not in {"text", "facets", "metadataFields", "suggestFilters", "identifiers", "excludeFromSuperIndex"}
                )
                and isinstance(table["text"], list)
                and len(table["text"]) <= _MOST
                and all(isinstance(v, str) and v for v in table["text"]),
                f"A row search's table needs a dataset, its title column and a list of at most {_MOST} text columns, "
                "and may have date, link, facets, metadataFields and suggestFilters",
            )
            if "identifiers" in table:
                _validate_string_list(table["identifiers"], "Row search identifiers must be a list of column names")
            if "excludeFromSuperIndex" in table:
                _require(
                    type(table["excludeFromSuperIndex"]) is bool,
                    "A row search table's excludeFromSuperIndex must be a boolean",
                )
            if "recencyPolicy" in table:
                _require(table["recencyPolicy"] in ("none", "hyperbolic"), "Invalid row search recencyPolicy")
            if "facets" in table:
                _validate_string_list(table["facets"], "A row search table's facets must be a list of column names")
            if "metadataFields" in table:
                _validate_string_list(
                    table["metadataFields"],
                    "A row search table's metadataFields must be a list of column names",
                )
            if "suggestFilters" in table:
                sfilters = table["suggestFilters"]
                _require(isinstance(sfilters, Mapping) and len(sfilters) <= _MOST,
                         "A row search table's suggestFilters must be an object mapping column names to value lists")
                for col, vals in sfilters.items():
                    _require(isinstance(col, str) and bool(col), "suggestFilters keys must be column names")
                    _validate_string_list(vals, f"suggestFilters values for {col} must be non-empty strings", allow_empty=False)
            _require(table["dataset"] not in named, f"Repeated table {table['dataset']} in a row search")
            named.add(table["dataset"])
            node, public = tables.get((search["catalog"], table["dataset"]), ({}, ()))
            lists = (list_columns or {}).get(search["catalog"], {}).get(table["dataset"], ())
            # A list allowed in the body must still fail when also named as a facet, key or title.
            scalar_only = set(searched_columns({**table, "text": [], "identifiers": []}))
            gone = sorted((scalar_only - set(public)) | (set(searched_columns(table)) - set(public) - set(lists)))
            if node.get("alias") != table["dataset"]:
                missing.append(f"row search: no public table {search['catalog']}/{table['dataset']}")
            elif gone:
                missing.append(f"row search: {search['catalog']}/{table['dataset']} has no public column {', '.join(gone)}")
            else:
                shown.append(table)
        if shown:
            kept.append({**search, "tables": shown})
    return kept, missing


def super_index_row_search(entries: Any) -> list[dict[str, Any]]:
    """Filter resolved ``rowSearch`` offers for ``all-titles`` compilation, omitting ``excludeFromSuperIndex: true`` tables."""
    _require(isinstance(entries, list), "rowSearch must be a list")
    compiled: list[dict[str, Any]] = []
    for entry in entries:
        _require(isinstance(entry, Mapping) and isinstance(entry.get("tables"), list), "Invalid rowSearch entry")
        kept_tables: list[dict[str, Any]] = []
        for table in entry["tables"]:
            _require(isinstance(table, Mapping), "Invalid rowSearch table entry")
            excl = table.get("excludeFromSuperIndex", False)
            _require(type(excl) is bool, "A row search table's excludeFromSuperIndex must be a boolean")
            if not excl:
                kept_tables.append(dict(table))
        if kept_tables:
            compiled.append({**entry, "tables": kept_tables})
    return compiled


def searched_columns(table: Mapping[str, Any]) -> list[str]:
    """The columns a row search discloses from one table, without its key."""
    suggest_cols = list((table.get("suggestFilters") or {}).keys())
    return list(dict.fromkeys([
        table["title"],
        *table["text"],
        *table.get("identifiers", ()),
        *(table[k] for k in ("date", "link", "group_by") if k in table),
        *(table.get("facets") or ()),
        *(table.get("metadataFields") or ()),
        *suggest_cols,
    ]))


def resolve_exact_key_index(entries: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return exact-key index offers whose tables and disclosed columns are all public."""
    _require(isinstance(entries, list) and len(entries) <= _MOST, f"exactKeyIndex must be a list of at most {_MOST}")
    kept: list[Any] = []
    missing: list[str] = []
    seen: set[str] = set()
    allowed_table_keys = {
        "dataset",
        "datasetId",
        "versionId",
        "hashShardCount",
        "shardHashAlgorithm",
        "lookupIndexes",
        "statusField",
        "successorField",
        "payloadFields",
        "suggestFilters",
    }
    for entry in entries:
        _require(
            isinstance(entry, Mapping)
            and set(entry) == {"catalog", "url", "tables"}
            and isinstance(entry["catalog"], str)
            and bool(entry["catalog"]),
            "An exactKeyIndex needs a catalog, an HTTPS endpoint URL with a path, and tables",
        )
        _require_https_endpoint(
            entry["url"],
            "An exactKeyIndex needs a catalog, an HTTPS endpoint URL with a path, and tables",
        )
        _require(entry["catalog"] not in seen, f"Repeated exactKeyIndex for {entry['catalog']}")
        seen.add(entry["catalog"])
        _require(
            isinstance(entry["tables"], list) and 0 < len(entry["tables"]) <= _MOST_NON_SEARCH_TABLES,
            f"An exactKeyIndex needs from 1 to {_MOST_NON_SEARCH_TABLES} tables",
        )
        shown: list[Any] = []
        named: set[str] = set()
        for table in entry["tables"]:
            _require(
                isinstance(table, Mapping) and {"dataset", "lookupIndexes"} <= set(table) <= allowed_table_keys,
                "Invalid exactKeyIndex table specification",
            )
            ds = table["dataset"]
            _require(isinstance(ds, str) and bool(ds), "An exactKeyIndex table needs a dataset name")
            _require(ds not in named, f"Repeated table {ds} in exactKeyIndex")
            named.add(ds)
            for opt_id in ("datasetId", "versionId", "statusField", "successorField"):
                if opt_id in table and table[opt_id] is not None:
                    _require(isinstance(table[opt_id], str) and bool(table[opt_id]),
                             f"exactKeyIndex {opt_id} must be a non-empty string or null")
            shard_count = table.get("hashShardCount", 1)
            _require(
                type(shard_count) is int and 1 <= shard_count <= _MAX_HASH_SHARDS,
                f"hashShardCount must be an integer between 1 and {_MAX_HASH_SHARDS}",
            )
            shard_algo = table.get("shardHashAlgorithm", EXACT_KEY_SHARD_HASH)
            _require(shard_algo in EXACT_KEY_SHARD_HASHES,
                     f"shardHashAlgorithm must be one of {EXACT_KEY_SHARD_HASHES!r}")
            lookups = table["lookupIndexes"]
            _require(
                isinstance(lookups, list) and 0 < len(lookups) <= _MOST_NON_SEARCH_TABLES,
                f"lookupIndexes must be a list of 1 to {_MOST_NON_SEARCH_TABLES} entries",
            )
            used_cols: list[str] = []
            seen_idx_names: set[str] = set()
            for idx in lookups:
                _require(
                    isinstance(idx, Mapping) and set(idx) == {"name", "fields", "keyEncoding", "cardinality"},
                    "Each lookupIndex needs name, fields, keyEncoding, and cardinality",
                )
                _require(isinstance(idx["name"], str) and bool(idx["name"]) and idx["name"] not in seen_idx_names,
                         "lookupIndex name must be unique and non-empty")
                seen_idx_names.add(idx["name"])
                _validate_string_list(idx["fields"], "lookupIndex fields must be non-empty strings", allow_empty=False)
                _require(idx["keyEncoding"] in KEY_ENCODINGS, "Invalid lookupIndex keyEncoding")
                if len(idx["fields"]) > 1:
                    _require(
                        idx["keyEncoding"] not in {"raw", "hex"},
                        f"Multi-column lookupIndex {idx['name']!r} cannot use keyEncoding {idx['keyEncoding']!r}; use 'colon' or 'at'",
                    )
                _require(idx["cardinality"] in CARDINALITIES, "Invalid lookupIndex cardinality")
                used_cols.extend(idx["fields"])
            if "payloadFields" in table:
                _validate_string_list(table["payloadFields"], "payloadFields must be strings", max_len=_MOST_NON_SEARCH_TABLES)
                used_cols.extend(table["payloadFields"])
            if "suggestFilters" in table:
                sfilters = table["suggestFilters"]
                _require(isinstance(sfilters, Mapping) and len(sfilters) <= _MOST,
                         "An exactKeyIndex table's suggestFilters must be an object mapping column names to value lists")
                for col, vals in sfilters.items():
                    _require(isinstance(col, str) and bool(col), "suggestFilters keys must be column names")
                    _validate_string_list(vals, f"suggestFilters values for {col} must be non-empty strings", allow_empty=False)
                    used_cols.append(col)
            for opt_col in ("statusField", "successorField"):
                if isinstance(table.get(opt_col), str):
                    used_cols.append(table[opt_col])
            node, public = tables.get((entry["catalog"], ds), ({}, ()))
            if node.get("alias") != ds:
                missing.append(f"exactKeyIndex: no public table {entry['catalog']}/{ds}")
                continue
            gone = sorted(set(used_cols) - set(public))
            if gone:
                missing.append(f"exactKeyIndex: {entry['catalog']}/{ds} has no public column {', '.join(gone)}")
                continue
            shown.append(table)
        if shown:
            kept.append({**entry, "tables": shown})
    return kept, missing


def resolve_graph_index(entries: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return graph index offers whose internal node tables, keys, and predicates are public."""
    _require(isinstance(entries, list) and len(entries) <= _MOST, f"graphIndex must be a list of at most {_MOST}")
    kept: list[Any] = []
    missing: list[str] = []
    seen: set[str] = set()
    allowed_keys = {
        "catalog",
        "url",
        "schemaVersion",
        "nodeTables",
        "edgeTypes",
        "hasExtMeta",
        "fsgxHeaderBytes",
        "maxBlockShardBytes",
        "conduitNodeTables",
        "conduitOptOut",
        "conduitThresholds",
    }
    allowed_node_keys = {"nodeIndex", "external", "dataset", "datasetId", "versionId", "catalog", "key", "label"}
    allowed_edge_keys = {
        "edgeTypeId",
        "id",
        "origin",
        "sourceNode",
        "targetNode",
        "sourceWhen",
        "targetWhen",
        "crossCatalogStub",
    }
    for entry in entries:
        _require(
            isinstance(entry, Mapping)
            and {"catalog", "url", "nodeTables", "edgeTypes"} <= set(entry) <= allowed_keys
            and isinstance(entry["catalog"], str)
            and bool(entry["catalog"]),
            "A graphIndex needs catalog, HTTPS url with path, nodeTables, and edgeTypes",
        )
        _require_https_endpoint(
            entry["url"],
            "A graphIndex needs catalog, HTTPS url with path, nodeTables, and edgeTypes",
        )
        schema_ver = entry.get("schemaVersion", V1_GRAPH_OFFER_SCHEMA)
        _require(schema_ver == V1_GRAPH_OFFER_SCHEMA, f"graphIndex schemaVersion must be {V1_GRAPH_OFFER_SCHEMA!r}")
        if "hasExtMeta" in entry:
            _require(isinstance(entry["hasExtMeta"], bool), "graphIndex hasExtMeta must be a boolean")
        if "fsgxHeaderBytes" in entry:
            size = entry["fsgxHeaderBytes"]
            _require(
                isinstance(size, int) and not isinstance(size, bool) and 0 < size < 2**53,
                "graphIndex fsgxHeaderBytes must be a positive integer the viewer can represent exactly",
            )
            _require(entry.get("hasExtMeta") is not False, "Omit fsgxHeaderBytes when hasExtMeta is false")
        if "maxBlockShardBytes" in entry:
            shard_bytes = entry["maxBlockShardBytes"]
            _require(
                type(shard_bytes) is int and 128 <= shard_bytes <= (200 << 20),
                f"graphIndex maxBlockShardBytes must be an integer in [128, {200 << 20}]",
            )
        _require(entry["catalog"] not in seen, f"Repeated graphIndex for {entry['catalog']}")
        seen.add(entry["catalog"])

        node_tables = entry["nodeTables"]
        edge_types = entry["edgeTypes"]
        _require(isinstance(node_tables, list) and len(node_tables) <= _MOST_NON_SEARCH_TABLES,
                 "graphIndex nodeTables must be a bounded list")
        _require(isinstance(edge_types, list) and len(edge_types) <= _MOST_NON_SEARCH_TABLES,
                 "graphIndex edgeTypes must be a bounded list")

        offer_missing: list[str] = []
        public_by_idx: dict[int, Mapping[str, Any]] = {}
        for expected_idx, node in enumerate(node_tables):
            _require(isinstance(node, Mapping) and set(node) <= allowed_node_keys, "Invalid graphIndex nodeTable entry")
            _require(type(node.get("nodeIndex")) is int and node["nodeIndex"] == expected_idx,
                     "graphIndex nodeIndex values must be contiguous starting at 0")
            _require(type(node.get("external")) is bool, "graphIndex node external flag must be a boolean")
            _require(isinstance(node.get("dataset"), str) and bool(node["dataset"]),
                     "graphIndex node needs a dataset name")
            _validate_string_list(node.get("key"), "graphIndex node key must be non-empty column names", allow_empty=False)
            for opt_key in ("datasetId", "versionId"):
                if opt_key in node:
                    _require(isinstance(node[opt_key], str) and bool(node[opt_key]),
                             f"graphIndex node {opt_key} must be a non-empty string")
            if "label" in node:
                _require(not node["external"] and isinstance(node["label"], str) and node["label"].strip(),
                         "Only an internal graphIndex node can name a label column")
            if node["external"]:
                _require(isinstance(node.get("catalog"), str) and bool(node["catalog"]),
                         "External graphIndex node needs a catalog name")
            else:
                if "catalog" in node:
                    _require(
                        isinstance(node["catalog"], str) and node["catalog"] == entry["catalog"],
                        "Internal graphIndex node catalog must match offer catalog",
                    )
                tbl_node, public_cols = tables.get((entry["catalog"], node["dataset"]), ({}, ()))
                if tbl_node.get("alias") != node["dataset"]:
                    offer_missing.append(f"graphIndex: no public table {entry['catalog']}/{node['dataset']}")
                else:
                    if "label" in node and node["label"] not in public_cols:
                        offer_missing.append(f"graphIndex: {entry['catalog']}/{node['dataset']} has no public label column {node['label']}")
                    gone = sorted(set(node["key"]) - set(public_cols))
                    if gone:
                        offer_missing.append(
                            f"graphIndex: {entry['catalog']}/{node['dataset']} has no public key column {', '.join(gone)}"
                        )
                    else:
                        public_by_idx[expected_idx] = public_cols

        internal = {node["dataset"] for node in node_tables if not node["external"]}
        for field in ("conduitNodeTables", "conduitOptOut"):
            names = entry.get(field, [])
            _validate_string_list(names, f"Invalid {field}", max_len=_MOST_NON_SEARCH_TABLES)
            _require(set(names) <= internal and len(set(names)) == len(names),
                     f"{field} must name distinct internal graph tables")
        thresholds = entry.get("conduitThresholds", {})
        _require(isinstance(thresholds, Mapping) and set(thresholds) <= internal
                 and all(type(n) is int and n > 0 for n in thresholds.values()),
                 "conduitThresholds must map internal graph tables to positive integers")
        seen_edge_ids: set[str] = set()
        for expected_eid, edge in enumerate(edge_types):
            _require(isinstance(edge, Mapping) and set(edge) == allowed_edge_keys, "Invalid graphIndex edgeType entry")
            _require(type(edge["edgeTypeId"]) is int and edge["edgeTypeId"] == expected_eid,
                     "graphIndex edgeTypeId values must be contiguous starting at 0")
            _require(isinstance(edge["id"], str) and bool(edge["id"]), "graphIndex edge id must be a non-empty string")
            _require(edge["id"] not in seen_edge_ids, f"Repeated graphIndex edge id {edge['id']!r}")
            seen_edge_ids.add(edge["id"])
            _require(edge["origin"] in _VALID_ORIGINS, "graphIndex edge origin must be catalog, federation, or derived")
            src_idx = edge["sourceNode"]
            dst_idx = edge["targetNode"]
            _require(
                type(src_idx) is int and 0 <= src_idx < len(node_tables)
                and type(dst_idx) is int and 0 <= dst_idx < len(node_tables),
                "graphIndex edge node indices must reference nodeTables",
            )
            _require(not node_tables[src_idx]["external"],
                     "graphIndex edge sourceNode cannot reference an external stub node")
            _require(type(edge["crossCatalogStub"]) is bool, "crossCatalogStub must be a boolean")
            _require(edge["crossCatalogStub"] is node_tables[dst_idx]["external"],
                     "crossCatalogStub must match target node external flag")
            src_when = validate_when_clause(edge["sourceWhen"], code="CATALOG-FEDERATION")
            dst_when = validate_when_clause(edge["targetWhen"], code="CATALOG-FEDERATION")
            if src_idx in public_by_idx and src_when is not None:
                gone = sorted(set(when_clause_fields(src_when)) - set(public_by_idx[src_idx]))
                if gone:
                    offer_missing.append(
                        f"graphIndex: {entry['catalog']}/{node_tables[src_idx]['dataset']} "
                        f"has no public sourceWhen column {', '.join(gone)}"
                    )
            if dst_idx in public_by_idx and dst_when is not None:
                gone = sorted(set(when_clause_fields(dst_when)) - set(public_by_idx[dst_idx]))
                if gone:
                    offer_missing.append(
                        f"graphIndex: {entry['catalog']}/{node_tables[dst_idx]['dataset']} "
                        f"has no public targetWhen column {', '.join(gone)}"
                    )

        if offer_missing:
            missing.extend(offer_missing)
        else:
            kept.append(entry)
    return kept, missing


def resolve_browser_graph(entries: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Validate optional ``browserGraph`` offers (HTTPS URL, format, positive maxBytes, optional 64-hex sha256)."""
    _require(isinstance(entries, list) and len(entries) <= _MOST, f"browserGraph must be a list of at most {_MOST}")
    kept: list[Any] = []
    missing: list[str] = []
    seen: set[str] = set()
    known_catalogs = {cat for cat, _ in tables}
    allowed_keys = {"catalog", "url", "format", "maxBytes", "sha256"}
    for entry in entries:
        _require(
            isinstance(entry, Mapping)
            and {"catalog", "url", "format", "maxBytes"} <= set(entry) <= allowed_keys
            and isinstance(entry["catalog"], str)
            and bool(entry["catalog"])
            and isinstance(entry["format"], str)
            and bool(entry["format"]),
            "A browserGraph needs a catalog, an HTTPS url with path, a format, and maxBytes",
        )
        _require_https_endpoint(
            entry["url"],
            "A browserGraph needs a catalog, an HTTPS url with path, a format, and maxBytes",
        )
        _require(type(entry["maxBytes"]) is int and entry["maxBytes"] > 0,
                 "browserGraph maxBytes must be a positive integer")
        if "sha256" in entry:
            _require(isinstance(entry["sha256"], str) and bool(_HEX64_RE.fullmatch(entry["sha256"])),
                     "browserGraph sha256 must be 64 lowercase hexadecimal characters")
        _require(entry["catalog"] not in seen, f"Repeated browserGraph for {entry['catalog']}")
        seen.add(entry["catalog"])
        if entry["catalog"] not in known_catalogs:
            missing.append(f"browserGraph: no public catalog {entry['catalog']}")
        else:
            kept.append(entry)
    return kept, missing


def resolve_catalog_index_offers(
    catalog: Mapping[str, Any],
    tables: Tables,
    *,
    catalog_name: str,
    skip_fields: Collection[str] = (),
) -> tuple[dict[str, list[Any]], list[str]]:
    """Validate optional catalog-level ``urn:ddk:catalog:index-offers`` using the federation offer resolvers."""
    extensions = catalog.get("extensions")
    if not isinstance(extensions, Mapping) or INDEX_OFFERS_EXT not in extensions:
        return {}, []
    raw = extensions[INDEX_OFFERS_EXT]
    _require(isinstance(raw, Mapping), f"{INDEX_OFFERS_EXT} for {catalog_name} must be an object")
    unexpected = sorted(set(raw) - set(INDEX_OFFER_FIELDS))
    _require(
        not unexpected,
        f"{INDEX_OFFERS_EXT} for {catalog_name} has unexpected field(s): {', '.join(unexpected)}",
    )
    resolvers = {
        "rowSearch": resolve_row_search,
        "exactKeyIndex": resolve_exact_key_index,
        "graphIndex": resolve_graph_index,
        "browserGraph": resolve_browser_graph,
    }
    catalog_id = catalog.get("id")
    skipped = set(skip_fields)
    kept_by_field: dict[str, list[Any]] = {}
    missing_all: list[str] = []
    for field in INDEX_OFFER_FIELDS:
        if field not in raw or field in skipped:
            continue
        entry = raw[field]
        _require(
            isinstance(entry, Mapping),
            f"{INDEX_OFFERS_EXT}.{field} for {catalog_name} must be an object",
        )
        declared_catalog = entry.get("catalog")
        if declared_catalog is not None:
            _require(
                isinstance(declared_catalog, str)
                and declared_catalog in {catalog_name, catalog_id},
                f"{INDEX_OFFERS_EXT}.{field} catalog {declared_catalog!r} does not match {catalog_name!r}",
            )
        normalized = {**entry, "catalog": catalog_name}
        if field == "rowSearch":
            kept, missing = resolve_row_search([normalized], tables, {catalog_name: _public_list_columns(catalog)})
        else:
            kept, missing = resolvers[field]([normalized], tables)
        if kept:
            kept_by_field[field] = kept
        missing_all.extend(missing)
    return kept_by_field, missing_all
