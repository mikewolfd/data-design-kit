"""Plane 3 graph stream assembly, predicate evaluation, packer verification, and object-storage publishing."""

from __future__ import annotations

from collections.abc import Container, Iterable, Iterator, Mapping, Sequence
from dataclasses import replace
import inspect
import math
from pathlib import Path
import re
from typing import Any

from .documents import CodedError, DocumentError, ResourceLimit, json_dumps, parse_json
from .index_policy import (
    CONDUIT_MODES,
    DEFAULT_CONDUIT_MODE,
    DEFAULT_EDGE_CAP,
    DEFAULT_MAX_BLOCK_SHARD_BYTES,
    MAX_BLOCK_SHARDED_EDGE_CAP,
    MIN_BLOCK_SHARD_BYTES,
    RowKeyCodec,
    _dataset_alias_map,
    conduit_threshold_for,
)
from .index_ports import (
    GraphEdgeSpec,
    GraphEdgeStreamItem,
    GraphNodeRecord,
    GraphNodeTableSpec,
    LEGACY_ROW_SEARCH_SCHEMA,
    MANIFEST_CACHE_CONTROL,
    OPEN_ENDED_BINARY_SENTINEL,
    V2_MANIFEST_SCHEMA,
    canonical_encode_key,
)
from .platform import ObjectStoragePort

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_CATALOG_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_ENCODED_TRAVERSAL_RE = re.compile(r"%(?:2e|2f|5c|00)", re.IGNORECASE)
_MAX_U32 = 0xFFFFFFFF
BLOCK_SHARDS_FORMAT = "graph_block_shards_v1"
MAX_BLOCK_DIRECTORY_BYTES = 1 << 20
_AUDIENCE_SCOPE_KEYS = (
    "audienceScope",
    "audience_scope",
    "fsgxAudienceScope",
    "fsgx_audience_scope",
    "macroAtlasAudienceScope",
    "macro_atlas_audience_scope",
)
_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
_ORIGINS = frozenset({"catalog", "federation", "derived"})
_NULL_MODES = frozenset({"skip", "reject"})
_OPTIONAL_EDGE_STATE_FIELDS = ("current", "asserted", "conflict", "quarantined")
_OPTIONAL_EDGE_TEMPORAL_FIELDS = ("start_year", "end_year", "weight")
_NUMERIC_RETURN_KEYS = frozenset({
    "rows",
    "nodes",
    "edges",
    "pinned_meta_bytes",
    "pinned_dir_bytes",
    "pinned_node_key_meta_bytes",
    "total_bytes",
})


def _require(condition: object, message: str, code: str = "CATALOG-GRAPH-INDEX") -> None:
    if not condition:
        raise CodedError(code, message)


def _exact_equals(actual: Any, expected: Any) -> bool:
    if type(expected) is bool:
        return type(actual) is bool and actual is expected
    if type(actual) is bool:
        return False
    if type(expected) is int:
        return type(actual) is int and actual == expected
    return actual == expected


def validate_when_clause(
    clause: Any,
    *,
    field_names: Container[str] | None = None,
    code: str = "CATALOG-GRAPH-INDEX",
) -> Mapping[str, Any] | None:
    """Validate a graph predicate (``None``, ``{field, equals}``, or ``{"all": [...]}``)."""
    if clause is None:
        return None
    _require(isinstance(clause, Mapping), "Graph predicate must be null or an object.", code)
    if "all" in clause:
        _require(set(clause) == {"all"}, "Compound graph predicate may only contain 'all'.", code)
        items = clause["all"]
        _require(isinstance(items, list) and bool(items), "Graph predicate 'all' must be a non-empty list.", code)
        for item in items:
            validate_single_when(item, field_names=field_names, code=code)
        return clause
    validate_single_when(clause, field_names=field_names, code=code)
    return clause


def validate_single_when(
    clause: Any,
    *,
    field_names: Container[str] | None = None,
    code: str = "CATALOG-GRAPH-INDEX",
) -> None:
    """Validate one atomic ``{field, equals}`` predicate clause."""
    _require(
        isinstance(clause, Mapping) and set(clause) == {"field", "equals"},
        "Graph predicate clause must have exactly 'field' and 'equals'.",
        code,
    )
    field_name = clause["field"]
    _require(isinstance(field_name, str) and bool(field_name), "Graph predicate field must be a non-empty string.", code)
    if field_names is not None:
        _require(field_name in field_names, f"Graph predicate references non-public field {field_name!r}.", code)


def when_clause_fields(clause: Mapping[str, Any] | None) -> tuple[str, ...]:
    """Return all column names referenced by a validated predicate clause."""
    if clause is None:
        return ()
    if "all" in clause:
        return tuple(dict.fromkeys(item["field"] for item in clause["all"]))
    return (clause["field"],)


def when_clause_matches(row: Mapping[str, Any], clause: Mapping[str, Any] | None) -> bool:
    """Evaluate a validated predicate (``None``, single clause, or ``all``) against one row."""
    if clause is None:
        return True
    if "all" in clause:
        return all(_exact_equals(row.get(item["field"]), item["equals"]) for item in clause["all"])
    return _exact_equals(row.get(clause["field"]), clause["equals"])


def extract_endpoint_values(
    row: Mapping[str, Any],
    fields: Sequence[str],
    *,
    each: bool = False,
) -> Iterator[tuple[Any, ...]]:
    """Extract endpoint field tuple(s) from a row, expanding list columns when ``each=True``."""
    _require(bool(fields), "Graph edge endpoint must name at least one field.")
    if not each:
        yield tuple(row.get(name) for name in fields)
        return
    raw_values = [row.get(name) for name in fields]
    list_lengths = [len(v) for v in raw_values if isinstance(v, (list, tuple))]
    if not list_lengths:
        yield tuple(raw_values)
        return
    unique_lengths = set(list_lengths)
    _require(
        len(unique_lengths) == 1,
        f"Parallel array edge columns have mismatched lengths for fields {list(fields)!r}.",
    )
    count = list_lengths[0]
    for idx in range(count):
        yield tuple(v[idx] if isinstance(v, (list, tuple)) else v for v in raw_values)


def _endpoint_fields_and_each(endpoint: Mapping[str, Any]) -> tuple[tuple[str, ...], bool]:
    each = False
    if "each" in endpoint:
        raw_each = endpoint["each"]
        _require(type(raw_each) is bool, "Graph endpoint 'each' flag must be a boolean.")
        each = raw_each
    if "fields" in endpoint:
        raw_fields = endpoint["fields"]
        _require(
            isinstance(raw_fields, list) and bool(raw_fields) and all(isinstance(f, str) and bool(f) for f in raw_fields),
            "Graph endpoint 'fields' must be a non-empty list of non-empty strings.",
        )
        return tuple(raw_fields), each
    paths = endpoint.get("paths")
    _require(isinstance(paths, list) and bool(paths), "Graph endpoint needs 'fields' or 'paths'.")
    extracted: list[str] = []
    path_each = False
    for path in paths:
        _require(isinstance(path, list) and bool(path), "Invalid graph endpoint path.")
        first = path[0]
        _require(
            isinstance(first, Mapping) and isinstance(first.get("field"), str) and bool(first["field"]),
            "Graph endpoint path must start with a field name.",
        )
        if len(path) == 1:
            extracted.append(first["field"])
        elif len(path) == 2 and isinstance(path[1], Mapping) and path[1].get("each") is True:
            extracted.append(first["field"])
            path_each = True
        else:
            raise CodedError(
                "CATALOG-GRAPH-INDEX",
                "Graph endpoint paths must be flat fields or single-level array 'each: true' paths.",
            )
    if "each" in endpoint and endpoint["each"] is False and path_each:
        raise CodedError("CATALOG-GRAPH-INDEX", "Graph endpoint 'each: false' contradicts path-level 'each: true'.")
    return tuple(extracted), (each or path_each)


def _edge_spec_lookup_map(
    catalog: Mapping[str, Any],
    federation_links: Sequence[Mapping[str, Any]] = (),
) -> dict[str, tuple[Mapping[str, Any], str]]:
    """Index declared catalog and federation relationships by IRI."""
    out: dict[str, tuple[Mapping[str, Any], str]] = {}
    for rel in catalog.get("relationships", ()):
        if isinstance(rel, Mapping) and isinstance(rel.get("id"), str) and rel["id"]:
            out[rel["id"]] = (rel, "catalog")
    for link in federation_links:
        if isinstance(link, Mapping) and isinstance(link.get("id"), str) and link["id"]:
            out[link["id"]] = (link, "federation")
    return out


def _row_is_visibility_rank_zero(row: Mapping[str, Any]) -> bool:
    if "visibility_rank" not in row:
        return False
    val = row["visibility_rank"]
    return (type(val) is int and val == 0) or val == "0"


def graph_row_columns(
    node_tables: Sequence[GraphNodeTableSpec],
    edge_specs: Sequence[GraphEdgeSpec],
    public_columns_by_dataset: Mapping[str, Mapping[str, Any]] | None = None,
    *,
    visibility_guard_datasets: Container[str] = (),
) -> dict[str, list[str]]:
    """Return the exact public columns needed per internal node table (for Parquet reads and ``source_files``)."""
    by_dataset: dict[str, list[str]] = {}
    for nt in node_tables:
        if nt.external:
            continue
        cols: list[str] = list(nt.key_columns)
        if nt.label:
            cols.append(nt.label)
        if nt.dataset in visibility_guard_datasets:
            cols.append("visibility_rank")
        for es in edge_specs:
            if es.source_node == nt.node_index:
                cols.extend(es.source_fields)
                cols.extend(when_clause_fields(es.source_when))
                cols.extend(_OPTIONAL_EDGE_TEMPORAL_FIELDS)
                cols.extend(_OPTIONAL_EDGE_STATE_FIELDS)
            if es.target_node == nt.node_index:
                cols.extend(es.target_fields)
                cols.extend(when_clause_fields(es.target_when))
        deduped = list(dict.fromkeys(cols))
        if public_columns_by_dataset is not None:
            public_cols = public_columns_by_dataset.get(nt.dataset, {})
            deduped = [col for col in deduped if col in public_cols]
        by_dataset[nt.dataset] = deduped
    return by_dataset


def link_definition(link: Mapping[str, Any]) -> dict[str, Any]:
    """Return the parts of a declared link that decide which rows it joins, as its catalog states them."""
    return {name: link[name] for name in ("source", "target", "match", "nulls", "when", "rule") if name in link}


def links_left_out(links: Mapping[str, Mapping[str, Any]], edge_specs: Sequence[GraphEdgeSpec]) -> list[dict[str, Any]]:
    """List the declared links that a graph does without, so a later reader can tell them from links that are new."""
    kept = {es.edge_id for es in edge_specs}
    return [{"id": edge_id, "link": link_definition(link)} for edge_id, link in links.items() if edge_id not in kept]


def edge_state_columns(
    node: GraphNodeTableSpec, edge_specs: Sequence[GraphEdgeSpec], public_columns: Container[str],
) -> list[str]:
    """Name the columns whose values are copied from this table's rows into the edges that start there."""
    if all(es.source_node != node.node_index for es in edge_specs):
        return []
    return [name for name in (*_OPTIONAL_EDGE_TEMPORAL_FIELDS, *_OPTIONAL_EDGE_STATE_FIELDS) if name in public_columns]


def _joinable(fields: Sequence[str], each: bool, scalars: Container[str], lists: Container[str]) -> bool:
    """A list column joins only item by item."""
    return all(name in scalars or (each and name in lists) for name in fields)


def _validate_null_mode(nulls: Any, edge_id: str) -> str:
    if nulls == "match":
        raise CodedError(
            "CATALOG-GRAPH-INDEX",
            f"Edge {edge_id!r} uses nulls='match', which CSR graph indexing does not support; use 'skip' or 'reject'.",
        )
    _require(nulls in _NULL_MODES, f"Unsupported nulls mode {nulls!r} on edge {edge_id!r}.")
    return str(nulls)


def detect_conduit_node_indices(
    node_tables: Sequence[GraphNodeTableSpec],
    edge_specs: Sequence[GraphEdgeSpec],
    *,
    threshold: int | None,
    opt_out: Container[str] = (),
    conduit_node_tables: Container[str] = (),
    thresholds: Mapping[str, int] | None = None,
) -> frozenset[int]:
    """Select internal hubs by explicit table name or distinct incoming edge types."""
    _require(threshold is None or type(threshold) is int and threshold >= 0, "Invalid conduit threshold.")
    thresholds = thresholds or {}
    _require(all(type(n) is int and n > 0 for n in thresholds.values()), "Invalid per-table conduit threshold.")
    incoming: dict[int, set[int]] = {}
    for es in edge_specs:
        incoming.setdefault(es.target_node, set()).add(es.edge_type_id)
    found: set[int] = set()
    for nt in node_tables:
        if nt.external:
            continue
        required = conduit_threshold_for(nt.dataset, threshold, conduit_node_tables, thresholds, opt_out)
        if required is not None and len(incoming.get(nt.node_index, ())) >= required:
            found.add(nt.node_index)
    return frozenset(found)


def _prune_excluded_conduits(
    node_tables: list[GraphNodeTableSpec],
    edge_specs: list[GraphEdgeSpec],
    conduit_idxs: frozenset[int],
) -> tuple[list[GraphNodeTableSpec], list[GraphEdgeSpec]]:
    """Drop edges targeting conduit nodes and compact surviving node/edge specs contiguously."""
    if not conduit_idxs:
        return node_tables, edge_specs
    kept_edges = [
        es for es in edge_specs
        if es.target_node not in conduit_idxs and es.source_node not in conduit_idxs
    ]
    used_nodes = {es.source_node for es in kept_edges} | {es.target_node for es in kept_edges}
    old_to_new: dict[int, int] = {}
    new_nodes: list[GraphNodeTableSpec] = []
    for nt in node_tables:
        if nt.node_index not in used_nodes:
            continue
        new_idx = len(new_nodes)
        old_to_new[nt.node_index] = new_idx
        new_nodes.append(replace(nt, node_index=new_idx))
    new_edges = [
        replace(es, edge_type_id=eid, source_node=old_to_new[es.source_node], target_node=old_to_new[es.target_node])
        for eid, es in enumerate(kept_edges)
    ]
    return new_nodes, new_edges


def resolve_graph_specs(
    catalog: Mapping[str, Any],
    public_tables: Mapping[str, tuple[Mapping[str, Any], Mapping[str, Any]]],
    *,
    catalog_alias: str | None = None,
    federation_links: Sequence[Mapping[str, Any]] = (),
    include_external_stubs: bool = True,
    edge_cap: int = DEFAULT_EDGE_CAP,
    max_block_shard_bytes: int | None = None,
    edge_cap_opt_in: Container[str] = (),
    edge_counts: Mapping[str, int] | None = None,
    graph_offer: Mapping[str, Any] | None = None,
    excluded_datasets: Container[str] = (),
    csr_exclude: Container[str] = (),
    list_columns: Mapping[str, Container[str]] | None = None,
    conduit_in_rel_threshold: int | None = None,
    conduit_mode: str = DEFAULT_CONDUIT_MODE,
    conduit_opt_out: Container[str] = (),
    conduit_node_tables: Container[str] = (),
    conduit_thresholds: Mapping[str, int] | None = None,
) -> tuple[list[GraphNodeTableSpec], list[GraphEdgeSpec]]:
    """Resolve contiguous ``GraphNodeTableSpec`` and ``GraphEdgeSpec`` lists for one catalog.

    ``public_tables`` holds single-value columns, which can be keys and conditions. ``list_columns`` names each table's
    public lists of single values, which only an ``each`` endpoint may use.
    """
    lists = list_columns or {}
    _validate_edge_cap_and_block_shard(edge_cap, max_block_shard_bytes)
    _require(
        conduit_mode in CONDUIT_MODES,
        f"Unknown conduit_mode {conduit_mode!r}; expected one of {', '.join(CONDUIT_MODES)}.",
    )
    if conduit_in_rel_threshold is not None:
        _require(
            type(conduit_in_rel_threshold) is int and conduit_in_rel_threshold >= 0,
            "conduit_in_rel_threshold must be None or a non-negative integer.",
        )
    alias_map = _dataset_alias_map(catalog)
    counts: dict[str, int] = {}
    for raw_name, raw_count in (edge_counts or {}).items():
        norm = alias_map.get(raw_name, raw_name)
        _require(
            type(raw_count) is int and raw_count >= 0,
            f"Edge count for {raw_name!r} must be a non-negative integer.",
            "CATALOG-INDEX-POLICY",
        )
        if norm in counts and counts[norm] != raw_count:
            raise CodedError("CATALOG-INDEX-POLICY", f"Conflicting edge_counts entries for {norm!r}.")
        counts[norm] = raw_count
    opt_in = {alias_map.get(name, name) for name in edge_cap_opt_in}
    normalized_conduit_opt_out = {alias_map.get(name, name) for name in conduit_opt_out}
    # Apply both gates before allocating nodes, including the explicit offer path.
    excluded = {alias_map.get(name, name) for names in (excluded_datasets, csr_exclude) for name in names}
    same_catalog_names = {n for n in (catalog.get("id"), catalog_alias) if isinstance(n, str) and n}
    rel_map = _edge_spec_lookup_map(catalog, federation_links)

    node_tables: list[GraphNodeTableSpec] = []
    node_pos: dict[tuple[bool, str | None, str], int] = {}

    def resolved() -> tuple[list[GraphNodeTableSpec], list[GraphEdgeSpec]]:
        if conduit_mode != "exclude_from_graph":
            return node_tables, edge_specs
        excluded_hubs = detect_conduit_node_indices(
            node_tables, edge_specs, threshold=conduit_in_rel_threshold, opt_out=normalized_conduit_opt_out,
            conduit_node_tables=conduit_node_tables, thresholds=conduit_thresholds,
        )
        return _prune_excluded_conduits(node_tables, edge_specs, excluded_hubs)

    def ensure_internal(alias: str) -> int:
        key = (False, None, alias)
        if key in node_pos:
            return node_pos[key]
        _require(alias in public_tables, f"Graph node table {alias!r} is not a represented public table.")
        node_meta, public_cols = public_tables[alias]
        pk = RowKeyCodec.resolve_primary_key(catalog, alias, public_cols)
        _require(bool(pk), f"Graph node table {alias!r} has no public primary key.")
        idx = len(node_tables)
        node_pos[key] = idx
        binding = node_meta.get("binding") or {}
        node_tables.append(
            GraphNodeTableSpec(
                node_index=idx,
                external=False,
                dataset=alias,
                key_columns=pk,
                dataset_id=binding.get("datasetId"),
                version_id=binding.get("versionId"),
                live=node_meta.get("sourceMode") == "live_external",
            )
        )
        return idx

    def ensure_external(ext_catalog: str, ext_dataset: str, key_cols: tuple[str, ...]) -> int:
        key = (True, ext_catalog, ext_dataset)
        if key in node_pos:
            return node_pos[key]
        _require(
            bool(ext_catalog) and bool(ext_dataset) and bool(key_cols),
            "External graph stub node requires catalog, dataset, and key columns.",
        )
        idx = len(node_tables)
        node_pos[key] = idx
        node_tables.append(
            GraphNodeTableSpec(
                node_index=idx,
                external=True,
                dataset=ext_dataset,
                key_columns=key_cols,
                catalog=ext_catalog,
            )
        )
        return idx

    edge_specs: list[GraphEdgeSpec] = []

    if graph_offer is not None:
        raw_nodes = graph_offer.get("nodeTables", ())
        old_to_new: dict[int, int] = {}
        seen_offer_edges: set[str] = set()
        for expected_idx, item in enumerate(raw_nodes):
            idx = item["nodeIndex"]
            _require(idx == expected_idx, f"Non-contiguous graph nodeIndex {idx}.")
            if item["external"]:
                if not include_external_stubs:
                    continue
                new_idx = ensure_external(item["catalog"], item["dataset"], tuple(item["key"]))
                old_to_new[idx] = new_idx
            else:
                alias = alias_map.get(item["dataset"], item["dataset"])
                if alias in excluded:
                    continue
                _require(alias in public_tables, f"Graph offer node {alias!r} is not public.")
                node_meta, public_cols = public_tables[alias]
                label = item.get("label")
                _require(label is None or isinstance(label, str) and label in public_cols,
                         f"Graph label must name a public column on {alias!r}.")
                key_cols = tuple(item["key"])
                for col in key_cols:
                    _require(col in public_cols, f"Graph offer key column {col!r} is not public on {alias!r}.")
                binding = node_meta.get("binding") or {}
                new_idx = len(node_tables)
                node_pos[(False, None, alias)] = new_idx
                old_to_new[idx] = new_idx
                node_tables.append(
                    GraphNodeTableSpec(
                        node_index=new_idx,
                        external=False,
                        dataset=alias,
                        key_columns=key_cols,
                        label=label,
                        dataset_id=item.get("datasetId") or binding.get("datasetId"),
                        version_id=item.get("versionId") or binding.get("versionId"),
                        live=node_meta.get("sourceMode") == "live_external",
                    )
                )
        for et in graph_offer.get("edgeTypes", ()):
            edge_id = et["id"]
            _require(edge_id not in seen_offer_edges, f"Duplicate relationship IRI {edge_id!r}.")
            seen_offer_edges.add(edge_id)
            raw_src_idx = et["sourceNode"]
            raw_dst_idx = et["targetNode"]
            _require(0 <= raw_src_idx < len(raw_nodes) and 0 <= raw_dst_idx < len(raw_nodes),
                     f"Graph edge {edge_id!r} references an out-of-range node index.")
            if raw_src_idx not in old_to_new or raw_dst_idx not in old_to_new:
                continue
            src_idx = old_to_new[raw_src_idx]
            dst_idx = old_to_new[raw_dst_idx]
            src_nt = node_tables[src_idx]
            dst_nt = node_tables[dst_idx]
            _require(not src_nt.external, f"Graph edge {edge_id!r} sourceNode cannot be an external stub node.")
            est = counts.get(src_nt.dataset)
            if est is not None and est > edge_cap and src_nt.dataset not in opt_in:
                continue
            _, src_public = public_tables[src_nt.dataset]
            dst_public = None if dst_nt.external else public_tables[dst_nt.dataset][1]
            rel_entry = rel_map.get(edge_id)
            _require(rel_entry is not None,
                     f"Graph edge {edge_id!r} is not a declared link of this catalog, so the columns it joins are unknown.")
            rel_doc, _ = rel_entry
            declared_src, declared_dst = rel_doc["source"], rel_doc["target"]
            # An offer can walk a link from its other end.
            if alias_map.get(declared_src["dataset"], declared_src["dataset"]) != src_nt.dataset:
                declared_src, declared_dst = declared_dst, declared_src
            _require(alias_map.get(declared_src["dataset"], declared_src["dataset"]) == src_nt.dataset,
                     f"Graph edge {edge_id!r} starts at {src_nt.dataset!r}, which is no end of the declared link.")
            src_fields, src_each = _endpoint_fields_and_each(declared_src)
            dst_fields, dst_each = _endpoint_fields_and_each(declared_dst)
            for col in src_fields:
                _require(_joinable([col], src_each, src_public, lists.get(src_nt.dataset, ())),
                         f"Graph edge {edge_id!r} references non-public source field {col!r}.")
            if dst_public is not None:
                for col in dst_fields:
                    _require(_joinable([col], dst_each, dst_public, lists.get(dst_nt.dataset, ())),
                             f"Graph edge {edge_id!r} references non-public target field {col!r}.")
            nulls = _validate_null_mode(rel_doc.get("nulls", "skip"), edge_id)
            _require(et["origin"] in _ORIGINS, f"Unsupported edge origin {et['origin']!r}.")
            src_when = validate_when_clause(et.get("sourceWhen"), field_names=src_public)
            dst_when = validate_when_clause(et.get("targetWhen"), field_names=dst_public)
            edge_specs.append(
                GraphEdgeSpec(
                    edge_type_id=len(edge_specs),
                    edge_id=edge_id,
                    origin=et["origin"],
                    source_node=src_idx,
                    target_node=dst_idx,
                    source_fields=src_fields,
                    target_fields=dst_fields,
                    nulls=nulls,
                    source_when=src_when,
                    target_when=dst_when,
                    cross_catalog_stub=dst_nt.external,
                    source_each=src_each,
                    target_each=dst_each,
                )
            )
        return resolved()

    candidates: list[tuple[Mapping[str, Any], str]] = [
        *((rel, "catalog") for rel in catalog.get("relationships", ()) if isinstance(rel, Mapping)),
        *((link, "federation") for link in federation_links if isinstance(link, Mapping)),
    ]
    seen_ids: set[str] = set()
    for rel, default_origin in candidates:
        edge_id = rel.get("id")
        if not isinstance(edge_id, str) or not edge_id:
            continue
        _require(edge_id not in seen_ids, f"Duplicate relationship IRI {edge_id!r}.")
        match_mode = rel.get("match", "equal")
        if match_mode != "equal":
            continue
        nulls = _validate_null_mode(rel.get("nulls", "skip"), edge_id)
        src = rel.get("source")
        dst = rel.get("target")
        if not isinstance(src, Mapping) or not isinstance(dst, Mapping):
            continue
        src_ref = src.get("dataset")
        dst_ref = dst.get("dataset")
        if not isinstance(src_ref, str) or not isinstance(dst_ref, str):
            continue
        src_alias = alias_map.get(src_ref, src_ref)
        if src_alias in excluded or src_alias not in public_tables:
            continue
        est = counts.get(src_alias)
        if est is not None and est > edge_cap and src_alias not in opt_in:
            continue

        src_fields, src_each = _endpoint_fields_and_each(src)
        dst_fields, dst_each = _endpoint_fields_and_each(dst)
        _, src_public = public_tables[src_alias]
        if not _joinable(src_fields, src_each, src_public, lists.get(src_alias, ())):
            continue
        src_when = validate_when_clause(src.get("when"), field_names=src_public)
        dst_catalog = dst.get("catalog")
        dst_is_external = bool(dst.get("external")) or (
            isinstance(dst_catalog, str) and dst_catalog not in same_catalog_names
        )
        if dst_is_external:
            if not include_external_stubs:
                continue
            ext_catalog = str(dst_catalog or "external")
            dst_idx = ensure_external(ext_catalog, dst_ref, dst_fields)
            dst_when = validate_when_clause(dst.get("when"))
            origin = rel.get("origin") if rel.get("origin") in _ORIGINS else "federation"
        else:
            dst_alias = alias_map.get(dst_ref, dst_ref)
            if dst_alias in excluded or dst_alias not in public_tables:
                continue
            _, dst_public = public_tables[dst_alias]
            if not _joinable(dst_fields, dst_each, dst_public, lists.get(dst_alias, ())):
                continue
            dst_when = validate_when_clause(dst.get("when"), field_names=dst_public)
            dst_idx = ensure_internal(dst_alias)
            origin = rel.get("origin") if rel.get("origin") in _ORIGINS else default_origin

        src_idx = ensure_internal(src_alias)
        seen_ids.add(edge_id)
        edge_specs.append(
            GraphEdgeSpec(
                edge_type_id=len(edge_specs),
                edge_id=edge_id,
                origin=origin,
                source_node=src_idx,
                target_node=dst_idx,
                source_fields=src_fields,
                target_fields=dst_fields,
                nulls=nulls,
                source_when=src_when,
                target_when=dst_when,
                cross_catalog_stub=node_tables[dst_idx].external,
                source_each=src_each,
                target_each=dst_each,
            )
        )
    return resolved()


def _normalize_temporal(row: Mapping[str, Any]) -> tuple[int, int | None]:
    raw_start = row.get("start_year")
    if raw_start is None:
        start_year = 0
    else:
        _require(
            type(raw_start) is int and 0 <= raw_start <= OPEN_ENDED_BINARY_SENTINEL,
            f"Invalid start_year {raw_start!r}; expected integer in 0..{OPEN_ENDED_BINARY_SENTINEL}.",
        )
        start_year = raw_start
    raw_end = row.get("end_year")
    if raw_end is None:
        return start_year, None
    _require(
        type(raw_end) is int and start_year < raw_end <= OPEN_ENDED_BINARY_SENTINEL,
        f"Invalid end_year {raw_end!r}; expected integer with start_year < end_year <= {OPEN_ENDED_BINARY_SENTINEL}.",
    )
    return start_year, raw_end


def _normalize_weight(
    row: Mapping[str, Any],
    sentinel_codes: Container[int] = (),
) -> tuple[float, float | None, int | None]:
    raw = row.get("weight")
    if raw is None:
        return 1.0, None, None
    if type(raw) is bool:
        raise CodedError(
            "CATALOG-GRAPH-INDEX",
            f"Invalid edge weight {raw!r}; expected a non-negative finite number or declared sentinel code.",
        )
    if isinstance(raw, int):
        if raw in sentinel_codes and -128 <= raw < 0:
            return 0.0, float("nan"), raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        code = int(raw)
        if code in sentinel_codes and -128 <= code < 0:
            return 0.0, float("nan"), code
    _require(
        isinstance(raw, (int, float))
        and math.isfinite(float(raw))
        and float(raw) >= 0.0,
        f"Invalid edge weight {raw!r}; expected a non-negative finite number or declared sentinel code.",
    )
    return float(raw), None, None


def _normalize_bool_flag(row: Mapping[str, Any], field_name: str, default: bool) -> bool:
    raw = row.get(field_name)
    if raw is None:
        return default
    _require(type(raw) is bool, f"Edge state field {field_name!r} must be a boolean (got {raw!r}).")
    return raw


def _tuple_hash_key(values: tuple[Any, ...]) -> str:
    encoding = "raw" if len(values) == 1 else "colon"
    try:
        return canonical_encode_key(values, encoding)
    except CodedError:
        return json_dumps(list(values), compact=True)


def _validate_edge_cap_and_block_shard(edge_cap: int, max_block_shard_bytes: int | None) -> None:
    """Enforce block-sharded CSR requirement whenever ``edge_cap`` exceeds ``DEFAULT_EDGE_CAP``."""
    _require(type(edge_cap) is int and edge_cap >= 0, "edge_cap must be a non-negative integer.")
    if max_block_shard_bytes is not None:
        _require(
            type(max_block_shard_bytes) is int
            and MIN_BLOCK_SHARD_BYTES <= max_block_shard_bytes <= DEFAULT_MAX_BLOCK_SHARD_BYTES,
            f"max_block_shard_bytes must be an integer in [{MIN_BLOCK_SHARD_BYTES}, {DEFAULT_MAX_BLOCK_SHARD_BYTES}] "
            f"(got {max_block_shard_bytes!r}).",
            "CATALOG-INDEX-POLICY",
        )
    _require(
        edge_cap <= MAX_BLOCK_SHARDED_EDGE_CAP,
        f"edge_cap ({edge_cap}) exceeds block-sharded ceiling ({MAX_BLOCK_SHARDED_EDGE_CAP}).",
        "CATALOG-INDEX-POLICY",
    )
    if edge_cap > DEFAULT_EDGE_CAP and max_block_shard_bytes is None:
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"edge_cap ({edge_cap}) > {DEFAULT_EDGE_CAP} requires max_block_shard_bytes "
            "for block-sharded CSR output.",
        )


def iter_graph_streams(
    node_tables: Sequence[GraphNodeTableSpec],
    edge_specs: Sequence[GraphEdgeSpec],
    row_loader: Any,
    *,
    include_external_stubs: bool = True,
    edge_cap: int = DEFAULT_EDGE_CAP,
    max_block_shard_bytes: int | None = None,
    max_rows: int = 5_000_000,
    edge_cap_opt_in: Container[str] = (),
    conduit_node_indices: Container[int] = (),
    sentinel_codes: Container[int] = (),
    visibility_guard_datasets: Container[str] = (),
) -> tuple[list[GraphNodeRecord], Iterator[GraphEdgeStreamItem]]:
    """Assign dense ``u32`` node IDs and return ``(nodes, lazy_edges_iterator)``."""
    _validate_edge_cap_and_block_shard(edge_cap, max_block_shard_bytes)
    _require(type(max_rows) is int and max_rows > 0, "max_rows must be a positive integer.")
    opt_in = set(edge_cap_opt_in)
    conduit_set = frozenset(conduit_node_indices)
    vis_guards = frozenset(visibility_guard_datasets)
    mark_hubs = bool(conduit_set)

    node_by_key: dict[int, dict[str, int]] = {nt.node_index: {} for nt in node_tables}
    nodes: list[GraphNodeRecord] = []
    next_id = 0

    def register_node(nt: GraphNodeTableSpec, key_tuple: tuple[str | int, ...], label: str | None = None) -> int:
        nonlocal next_id
        encoded = _tuple_hash_key(key_tuple)
        bucket = node_by_key[nt.node_index]
        existing = bucket.get(encoded)
        if existing is not None:
            return existing
        _require(next_id <= _MAX_U32, "Graph node count exceeded dense u32 capacity.")
        _require(len(nodes) < max_rows, f"Graph node count exceeded max_rows={max_rows}.")
        assigned = next_id
        next_id += 1
        bucket[encoded] = assigned
        nodes.append(
            GraphNodeRecord(
                node_id=assigned,
                label=label,
                node_index=nt.node_index,
                key=key_tuple,
                external=nt.external,
                external_catalog=nt.catalog if nt.external else None,
                hub_class=(1 if nt.node_index in conduit_set else 0) if mark_hubs else None,
            )
        )
        return assigned

    needed_cols_by_ds = graph_row_columns(
        node_tables, edge_specs, visibility_guard_datasets=vis_guards,
    )
    # A direct primary-key join can reuse the node registry. Filtered and secondary
    # keys need a separate lookup, with an ordered set only for genuine fan-out.
    target_lookup: dict[int, dict[str, int] | dict[str, int | dict[int, None]]] = {}
    target_edges_by_node: dict[int, list[GraphEdgeSpec]] = {}
    source_edges_by_node: dict[int, list[GraphEdgeSpec]] = {}
    for es in edge_specs:
        target = node_tables[es.target_node]
        if es.target_fields == target.key_columns and not es.target_each and es.target_when is None:
            target_lookup[es.edge_type_id] = node_by_key[es.target_node]
        else:
            target_lookup[es.edge_type_id] = {}
            target_edges_by_node.setdefault(es.target_node, []).append(es)
        source_edges_by_node.setdefault(es.source_node, []).append(es)

    # Pass 1: register all internal nodes and build target lookup maps.
    for nt in node_tables:
        if nt.external:
            continue
        t_edges = target_edges_by_node.get(nt.node_index, ())
        guard_vis = nt.dataset in vis_guards
        for row in row_loader(nt.dataset, needed_cols_by_ds[nt.dataset]):
            if guard_vis and not _row_is_visibility_rank_zero(row):
                continue
            pk_tuple = RowKeyCodec.extract_key_tuple(row, nt.key_columns)
            if pk_tuple is None:
                continue
            value = row.get(nt.label) if nt.label else None
            label = value.strip()[:120].rstrip() if isinstance(value, str) else None
            nid = register_node(nt, pk_tuple, label or None)
            for es in t_edges:
                if not when_clause_matches(row, es.target_when):
                    continue
                for target_vals in extract_endpoint_values(row, es.target_fields, each=es.target_each):
                    if any(v is None for v in target_vals):
                        if es.nulls == "reject":
                            raise CodedError(
                                "CATALOG-GRAPH-INDEX",
                                f"Null target key on edge {es.edge_id!r} for dataset {nt.dataset!r}.",
                            )
                        continue
                    normalized_target = RowKeyCodec.extract_key_tuple(
                        {f"_{i}": val for i, val in enumerate(target_vals)},
                        [f"_{i}" for i in range(len(target_vals))],
                    )
                    if normalized_target is None:
                        continue
                    t_key = _tuple_hash_key(normalized_target)
                    lookup = target_lookup[es.edge_type_id]
                    prior = lookup.setdefault(t_key, nid)
                    if isinstance(prior, dict):
                        prior[nid] = None
                    elif prior != nid:
                        lookup[t_key] = {prior: None, nid: None}

    # Pre-register external stub nodes if needed so callers consuming ``nodes`` first receive all dense u32 IDs.
    has_external_edges = include_external_stubs and any(
        node_tables[es.target_node].external for es in edge_specs
    )
    if has_external_edges:
        for nt in node_tables:
            if nt.external:
                continue
            ext_edges = [
                es for es in source_edges_by_node.get(nt.node_index, ())
                if node_tables[es.target_node].external
            ]
            if not ext_edges:
                continue
            stub_cols = list(dict.fromkeys([
                *nt.key_columns,
                *(["visibility_rank"] if nt.dataset in vis_guards else []),
                *(col for es in ext_edges for col in (*es.source_fields, *when_clause_fields(es.source_when))),
            ]))
            guard_vis = nt.dataset in vis_guards
            for row in row_loader(nt.dataset, stub_cols):
                if guard_vis and not _row_is_visibility_rank_zero(row):
                    continue
                if RowKeyCodec.extract_key_tuple(row, nt.key_columns) is None:
                    continue
                for es in ext_edges:
                    if not when_clause_matches(row, es.source_when):
                        continue
                    target_nt = node_tables[es.target_node]
                    for src_vals in extract_endpoint_values(row, es.source_fields, each=es.source_each):
                        if any(v is None for v in src_vals):
                            if es.nulls == "reject":
                                raise CodedError(
                                    "CATALOG-GRAPH-INDEX",
                                    f"Null source key on edge {es.edge_id!r} for dataset {nt.dataset!r}.",
                                )
                            continue
                        normalized_vals = RowKeyCodec.extract_key_tuple(
                            {f"_{i}": val for i, val in enumerate(src_vals)},
                            [f"_{i}" for i in range(len(src_vals))],
                        )
                        if normalized_vals is not None:
                            register_node(target_nt, normalized_vals)

    def _edge_generator() -> Iterator[GraphEdgeStreamItem]:
        emitted_total = 0
        for nt in node_tables:
            if nt.external:
                continue
            s_edges = source_edges_by_node.get(nt.node_index, ())
            if not s_edges:
                continue
            enforce_cap = nt.dataset not in opt_in
            guard_vis = nt.dataset in vis_guards
            for row in row_loader(nt.dataset, needed_cols_by_ds[nt.dataset]):
                if guard_vis and not _row_is_visibility_rank_zero(row):
                    continue
                pk_tuple = RowKeyCodec.extract_key_tuple(row, nt.key_columns)
                if pk_tuple is None:
                    continue
                src_nid = node_by_key[nt.node_index][_tuple_hash_key(pk_tuple)]
                start_year, end_year = _normalize_temporal(row)
                weight, fsgx_weight, sentinel_code = _normalize_weight(row, sentinel_codes)
                current = _normalize_bool_flag(row, "current", True)
                asserted = _normalize_bool_flag(row, "asserted", True)
                conflict = _normalize_bool_flag(row, "conflict", False)
                quarantined = _normalize_bool_flag(row, "quarantined", False)
                for es in s_edges:
                    if not when_clause_matches(row, es.source_when):
                        continue
                    target_nt = node_tables[es.target_node]
                    for src_vals in extract_endpoint_values(row, es.source_fields, each=es.source_each):
                        if any(v is None for v in src_vals):
                            if es.nulls == "reject":
                                raise CodedError(
                                    "CATALOG-GRAPH-INDEX",
                                    f"Null source key on edge {es.edge_id!r} for dataset {nt.dataset!r}.",
                                )
                            continue
                        normalized_vals = RowKeyCodec.extract_key_tuple(
                            {f"_{i}": val for i, val in enumerate(src_vals)},
                            [f"_{i}" for i in range(len(src_vals))],
                        )
                        if normalized_vals is None:
                            continue
                        lookup_key = _tuple_hash_key(normalized_vals)
                        if target_nt.external:
                            if not include_external_stubs:
                                continue
                            dst_nid = node_by_key[target_nt.node_index][lookup_key]
                            if enforce_cap:
                                emitted_total += 1
                                _require(
                                    emitted_total <= edge_cap,
                                    f"Graph edge count exceeded edge_cap={edge_cap}.",
                                )
                            yield GraphEdgeStreamItem(
                                edge_type_id=es.edge_type_id,
                                src_node_id=src_nid,
                                dst_node_id=dst_nid,
                                current=current,
                                asserted=asserted,
                                conflict=conflict,
                                quarantined=quarantined,
                                start_year=start_year,
                                end_year=end_year,
                                weight=weight,
                                sentinel_code=sentinel_code,
                                fsgx_weight=fsgx_weight,
                            )
                            continue
                        matched_targets = target_lookup[es.edge_type_id].get(lookup_key, ())
                        for dst_nid in (matched_targets,) if isinstance(matched_targets, int) else matched_targets:
                            if enforce_cap:
                                emitted_total += 1
                                _require(
                                    emitted_total <= edge_cap,
                                    f"Graph edge count exceeded edge_cap={edge_cap}.",
                                )
                            yield GraphEdgeStreamItem(
                                edge_type_id=es.edge_type_id,
                                src_node_id=src_nid,
                                dst_node_id=dst_nid,
                                current=current,
                                asserted=asserted,
                                conflict=conflict,
                                quarantined=quarantined,
                                start_year=start_year,
                                end_year=end_year,
                                weight=weight,
                                sentinel_code=sentinel_code,
                                fsgx_weight=fsgx_weight,
                            )

    return nodes, _edge_generator()


def build_graph_streams(
    node_tables: Sequence[GraphNodeTableSpec],
    edge_specs: Sequence[GraphEdgeSpec],
    row_loader: Any,
    *,
    include_external_stubs: bool = True,
    edge_cap: int = DEFAULT_EDGE_CAP,
    max_block_shard_bytes: int | None = None,
    max_rows: int = 5_000_000,
    edge_cap_opt_in: Container[str] = (),
    conduit_node_indices: Container[int] = (),
    sentinel_codes: Container[int] = (),
    visibility_guard_datasets: Container[str] = (),
) -> tuple[list[GraphNodeRecord], list[GraphEdgeStreamItem]]:
    """Assign dense ``u32`` node IDs and return materialized ``(nodes, edges)`` lists."""
    nodes, edges_iter = iter_graph_streams(
        node_tables,
        edge_specs,
        row_loader,
        include_external_stubs=include_external_stubs,
        edge_cap=edge_cap,
        max_block_shard_bytes=max_block_shard_bytes,
        max_rows=max_rows,
        edge_cap_opt_in=edge_cap_opt_in,
        conduit_node_indices=conduit_node_indices,
        sentinel_codes=sentinel_codes,
        visibility_guard_datasets=visibility_guard_datasets,
    )
    return nodes, list(edges_iter)


def _check_relative_output_file(entry: Any, resolved_root: Path, port_name: str, label: str) -> None:
    _require(isinstance(entry, str) and bool(entry), f"{port_name} reported an invalid {label} path.", "DDK-INDEX-ENGINE")
    _require(not Path(entry).is_absolute(), f"{port_name} {label} {entry!r} must be a relative path.", "DDK-INDEX-ENGINE")
    candidate = (resolved_root / entry).resolve()
    _require(
        candidate.is_relative_to(resolved_root) and candidate.is_file(),
        f"{port_name} {label} {entry!r} is missing or escapes output_dir.",
        "DDK-INDEX-ENGINE",
    )


def verify_packer_return(
    result: Mapping[str, Any],
    required_keys: Sequence[str],
    output_dir: Path,
    port_name: str,
) -> None:
    """Validate that an injected packer returned all contract keys and stayed inside ``output_dir``."""
    _require(isinstance(result, Mapping), f"{port_name} must return a mapping.", "DDK-INDEX-ENGINE")
    missing = [key for key in required_keys if key not in result]
    _require(not missing, f"{port_name} return value missing required key(s): {', '.join(missing)}.", "DDK-INDEX-ENGINE")
    _require(
        isinstance(result["engine_id"], str) and bool(result["engine_id"].strip()),
        f"{port_name} must report a non-empty engine_id string.",
        "DDK-INDEX-ENGINE",
    )
    for num_key in _NUMERIC_RETURN_KEYS:
        if num_key in required_keys or num_key in result:
            val = result[num_key]
            _require(
                type(val) is int and val >= 0,
                f"{port_name} field {num_key!r} must be a non-negative integer (got {val!r}).",
                "DDK-INDEX-ENGINE",
            )
    resolved_root = output_dir.resolve()
    _check_relative_output_file(result["manifest_file"], resolved_root, port_name, "manifest_file")
    files = result["files"]
    _require(
        isinstance(files, (list, tuple, Mapping)) and bool(files),
        f"{port_name} must report at least one written artifact file.",
        "DDK-INDEX-ENGINE",
    )
    file_names = list(files.keys()) if isinstance(files, Mapping) else list(files)
    for entry in file_names:
        _check_relative_output_file(entry, resolved_root, port_name, "file")
    if "pinned_dir_bytes" in required_keys:
        _require(
            result["pinned_dir_bytes"] == 0,
            f"{port_name} must keep pinned_dir_bytes == 0 (got {result['pinned_dir_bytes']!r}).",
        )


def _manifest_digests(manifest: Mapping[str, Any]) -> list[str]:
    schema = manifest.get("schema_version")
    found: list[str] = []
    if manifest.get("schemaVersion") == "fs-all-titles-superindex-v1":
        digest = manifest.get("releaseDigest")
        return [digest] if isinstance(digest, str) and _HEX64.fullmatch(digest) else []
    if schema == V2_MANIFEST_SCHEMA:
        planes = manifest.get("planes") or {}
        for entry in planes.get("search") or ():
            if isinstance(entry, Mapping) and isinstance(entry.get("index"), str):
                found.append(entry["index"])
        for entry in planes.get("exactKeys") or ():
            if not isinstance(entry, Mapping):
                continue
            shards = entry.get("shards") or ()
            for shard in shards:
                if isinstance(shard, Mapping) and isinstance(shard.get("index"), str):
                    found.append(shard["index"])
            if isinstance(entry.get("index"), str):
                found.append(entry["index"])
        graph = planes.get("graph")
        if isinstance(graph, Mapping) and isinstance(graph.get("index"), str):
            found.append(graph["index"])
    elif schema == LEGACY_ROW_SEARCH_SCHEMA:
        for entry in manifest.get("tables") or ():
            if isinstance(entry, Mapping) and isinstance(entry.get("index"), str):
                found.append(entry["index"])
    else:
        raise CodedError("DDK-INDEX-PUBLISH", f"Unsupported index manifest schema_version {schema!r}.")
    return list(dict.fromkeys(d for d in found if _HEX64.fullmatch(d)))


def _strip_sha256_prefix(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    val = raw.removeprefix("sha256:")
    return val if _HEX64.fullmatch(val) else None


def _file_sha256_hex(path: Path) -> str:
    from hashlib import file_digest

    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def _assert_public_audience(obj: Mapping[str, Any], label: str) -> None:
    for key in _AUDIENCE_SCOPE_KEYS:
        if key in obj and obj[key] is not None:
            _require(
                obj[key] == "public",
                f"Block shard {label}.{key} must be 'public' (got {obj[key]!r}).",
                "CATALOG-GRAPH-INDEX",
            )


def _safe_block_asset_path(packed_dir: Path, resolved_root: Path, rel_url: Any, label: str) -> Path:
    _require(isinstance(rel_url, str) and bool(rel_url), f"Invalid {label} url {rel_url!r}.")
    _require(
        not rel_url.startswith("/")
        and not rel_url.endswith("/")
        and "\\" not in rel_url
        and "?" not in rel_url
        and "#" not in rel_url
        and not _ENCODED_TRAVERSAL_RE.search(rel_url)
        and not any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in rel_url)
        and all(seg not in {"", ".", ".."} for seg in rel_url.split("/")),
        f"Unsafe {label} url {rel_url!r}.",
    )
    # Walk every intermediate segment so symlinked directories (e.g. graph_blocks -> /elsewhere) fail closed.
    cur = packed_dir
    for seg in rel_url.split("/"):
        cur = cur / seg
        _require(not cur.is_symlink(), f"Block shard {label} {rel_url!r} must not traverse a symlink.")
    candidate = cur.resolve()
    _require(
        candidate.is_relative_to(resolved_root) and candidate.is_file(),
        f"Block shard {label} {rel_url!r} is missing or escapes output_dir.",
    )
    return candidate


def _verify_block_asset_entry(
    packed_dir: Path,
    resolved_root: Path,
    asset: Any,
    label: str,
    *,
    max_bytes: int | None = None,
) -> dict[str, Any]:
    _require(isinstance(asset, Mapping), f"Block shard {label} descriptor must be an object.")
    _assert_public_audience(asset, label)
    path = _safe_block_asset_path(packed_dir, resolved_root, asset.get("url"), label)
    size = path.stat().st_size
    nbytes = asset.get("nbytes")
    _require(type(nbytes) is int and nbytes >= 1, f"Block shard {label}.nbytes must be a positive integer.")
    _require(nbytes == size, f"Block shard {label}.nbytes mismatch: declared {nbytes}, actual {size}.")
    if max_bytes is not None:
        _require(size < max_bytes, f"Block shard {label} is {size} B >= cap {max_bytes} B.")
    expected_sha = _strip_sha256_prefix(asset.get("sha256"))
    _require(expected_sha is not None, f"Block shard {label}.sha256 is missing or invalid.")
    actual_sha = _file_sha256_hex(path)
    _require(
        actual_sha == expected_sha,
        f"Block shard {label} SHA-256 mismatch: expected {expected_sha}, got {actual_sha}.",
    )
    return {
        "url": asset["url"],
        "nbytes": nbytes,
        "sha256": asset["sha256"],
    }


def _verify_block_shards_with_fsgx(
    packed_dir: Path,
    packed_manifest: Mapping[str, Any],
) -> tuple[dict[str, Any], dict[Path, str]]:
    """Validate ``graph_block_shards_v1`` and return ``(manifest_fields, verified_block_fsgx_map)``."""
    bs = packed_manifest.get("blockShards")
    audit = packed_manifest.get("blockShardsMetaCapAudit")
    disk_dirs = sorted(p for p in packed_dir.rglob("graph_block_shards.json") if p.is_file() or p.is_symlink())
    if bs is None and audit is None and not disk_dirs:
        return {}, {}

    _assert_public_audience(packed_manifest, "graph_manifest")
    _require(isinstance(bs, Mapping), "blockShards descriptor must be an object.")
    _require(
        bs.get("format") == BLOCK_SHARDS_FORMAT,
        f"blockShards.format must be {BLOCK_SHARDS_FORMAT!r} (got {bs.get('format')!r}).",
    )
    resolved_root = packed_dir.resolve()
    dir_meta = _verify_block_asset_entry(
        packed_dir,
        resolved_root,
        bs,
        "blockShards",
        max_bytes=MAX_BLOCK_DIRECTORY_BYTES,
    )
    dir_path = (resolved_root / dir_meta["url"]).resolve()
    for extra in disk_dirs:
        _require(
            not extra.is_symlink() and extra.resolve() == dir_path,
            f"Unexpected undeclared or symlinked block shard directory: {extra.name}.",
        )
    try:
        directory = parse_json(dir_path.read_bytes())
    except (DocumentError, ResourceLimit, UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise CodedError("CATALOG-GRAPH-INDEX", f"Corrupt block shard directory JSON: {exc}") from exc
    _require(isinstance(directory, Mapping), "Block shard directory must be a JSON object.")
    # Require explicit audienceScope == "public" on block directory (never omitted or null).
    _require(
        directory.get("audienceScope") == "public",
        f"Block shard directory audienceScope must be 'public' (got {directory.get('audienceScope')!r}).",
        "CATALOG-GRAPH-INDEX",
    )
    _assert_public_audience(directory, "graph_block_shards.json")
    _require(
        directory.get("format") == BLOCK_SHARDS_FORMAT,
        f"Block shard directory format must be {BLOCK_SHARDS_FORMAT!r}.",
    )
    macro_atlas = directory.get("macroAtlas")
    if isinstance(macro_atlas, Mapping):
        _assert_public_audience(macro_atlas, "macroAtlas")
    wcc = directory.get("wcc")
    if isinstance(wcc, Mapping):
        _assert_public_audience(wcc, "wcc")
        if wcc.get("buildLive") is not None:
            _verify_block_asset_entry(packed_dir, resolved_root, wcc["buildLive"], "wcc.buildLive")
    node_key_ranges = directory.get("nodeKeyRanges")
    if node_key_ranges is not None:
        nk_meta = _verify_block_asset_entry(packed_dir, resolved_root, node_key_ranges, "nodeKeyRanges")
        try:
            nk_doc = parse_json((resolved_root / nk_meta["url"]).resolve().read_bytes())
        except (DocumentError, ResourceLimit, UnicodeDecodeError, ValueError, RecursionError) as exc:
            raise CodedError("CATALOG-GRAPH-INDEX", f"Corrupt nodeKeyRanges JSON: {exc}") from exc
        _require(isinstance(nk_doc, Mapping), "nodeKeyRanges file must be a JSON object.")
        _assert_public_audience(nk_doc, "nodeKeyRanges")
        nk_shards = nk_doc.get("shards")
        if nk_shards is not None:
            _require(isinstance(nk_shards, list), "nodeKeyRanges.shards must be a list.")
            for s_idx, shard in enumerate(nk_shards):
                _verify_block_asset_entry(packed_dir, resolved_root, shard, f"nodeKeyRanges.shards[{s_idx}]")
    blocks = directory.get("blocks")
    _require(isinstance(blocks, list), "Block shard directory 'blocks' must be a list.")
    if (type(directory.get("nodes")) is int and directory["nodes"] > 0) or (
        type(directory.get("edges")) is int and directory["edges"] > 0
    ):
        _require(bool(blocks), "Block shard directory 'blocks' must be non-empty when nodes or edges > 0.")
    block_fsgx_map: dict[Path, str] = {}
    for idx, block in enumerate(blocks):
        _require(isinstance(block, Mapping), f"Block shard directory blocks[{idx}] must be an object.")
        _assert_public_audience(block, f"blocks[{idx}]")
        _require(
            isinstance(block.get("csr"), Mapping),
            f"Block shard directory blocks[{idx}].csr asset is required.",
        )
        csr_meta = _verify_block_asset_entry(packed_dir, resolved_root, block["csr"], f"blocks[{idx}].csr")
        csr_sha = _strip_sha256_prefix(csr_meta["sha256"]) or ""
        for asset_key, asset_val in block.items():
            if asset_key == "csr":
                continue
            if isinstance(asset_val, Mapping) and "url" in asset_val:
                verified = _verify_block_asset_entry(
                    packed_dir,
                    resolved_root,
                    asset_val,
                    f"blocks[{idx}].{asset_key}",
                )
                if asset_key == "fsgx":
                    _require(
                        verified["url"].endswith(".fsgx"),
                        f"Block shard directory blocks[{idx}].fsgx url must end with '.fsgx' (got {verified['url']!r}).",
                        "CATALOG-GRAPH-INDEX",
                    )
                    block_fsgx_map[(resolved_root / verified["url"]).resolve()] = csr_sha
    if block_fsgx_map:
        _require(
            directory.get("fsgxAudienceScope") == "public",
            f"Block shard directory fsgxAudienceScope must be 'public' when block FSGX sidecars are declared "
            f"(got {directory.get('fsgxAudienceScope')!r}).",
            "CATALOG-GRAPH-INDEX",
        )
    out: dict[str, Any] = {
        "blockShards": {**dir_meta, "format": BLOCK_SHARDS_FORMAT},
    }
    if audit is not None:
        _require(
            isinstance(audit, list) and all(isinstance(entry, Mapping) for entry in audit),
            "blockShardsMetaCapAudit must be a list of objects.",
        )
        clean_audit: list[dict[str, Any]] = []
        for a_idx, entry in enumerate(audit):
            _assert_public_audience(entry, f"blockShardsMetaCapAudit[{a_idx}]")
            clean_audit.append(dict(entry))
        out["blockShardsMetaCapAudit"] = clean_audit
    return out, block_fsgx_map


def _verify_block_shards_sidecar(packed_dir: Path, packed_manifest: Mapping[str, Any]) -> dict[str, Any]:
    """Fail-closed validation for any emitted ``graph_block_shards_v1`` directory and shard assets."""
    fields, _ = _verify_block_shards_with_fsgx(packed_dir, packed_manifest)
    return fields


def _accepts_kwarg(fn: Any, kwarg: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    return kwarg in sig.parameters or any(
        p.kind is inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
    )


def _put_file_or_bytes(
    storage: ObjectStoragePort,
    key: str,
    path: Path,
    *,
    content_type: str,
    cache_control: str,
    if_none_match: bool = False,
) -> dict[str, Any]:
    put_file = getattr(storage, "put_file", None)
    if callable(put_file):
        kwargs: dict[str, Any] = {"content_type": content_type, "if_none_match": if_none_match}
        if _accepts_kwarg(put_file, "cache_control"):
            kwargs["cache_control"] = cache_control
        return put_file(key, path, **kwargs)
    kwargs = {"content_type": content_type, "if_none_match": if_none_match}
    if _accepts_kwarg(storage.put_bytes, "cache_control"):
        kwargs["cache_control"] = cache_control
    return storage.put_bytes(key, path.read_bytes(), **kwargs)


def _content_type_for(path: Path) -> str:
    if path.suffix == ".json":
        return "application/json"
    return "application/octet-stream"


def _validate_publish_prefix(prefix: str, catalog_name: str) -> str:
    _require(
        isinstance(catalog_name, str)
        and catalog_name not in {"", ".", ".."}
        and bool(_CATALOG_NAME_RE.fullmatch(catalog_name)),
        f"Invalid catalog_name {catalog_name!r}; expected one safe path segment matching [A-Za-z0-9._-]+.",
        "DDK-INDEX-PUBLISH",
    )
    _require(isinstance(prefix, str), "prefix must be a string.", "DDK-INDEX-PUBLISH")
    if prefix:
        _require(
            "\\" not in prefix
            and "?" not in prefix
            and "#" not in prefix
            and "//" not in prefix
            and not any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in prefix),
            f"Invalid publish prefix {prefix!r}.",
            "DDK-INDEX-PUBLISH",
        )
        parts = prefix.strip("/").split("/") if prefix.strip("/") else []
        for part in parts:
            _require(
                part not in {"", ".", ".."} and bool(_CATALOG_NAME_RE.fullmatch(part)),
                f"Invalid publish prefix segment {part!r}.",
                "DDK-INDEX-PUBLISH",
            )
    else:
        parts = []
    clean_prefix = "/".join([*parts, catalog_name])
    _require(bool(clean_prefix), "Resolved publish prefix cannot be empty.", "DDK-INDEX-PUBLISH")
    return clean_prefix


def publish_catalog_indexes(
    output_dir: Path | str,
    catalog_name: str,
    storage: ObjectStoragePort,
    *,
    prefix: str = "",
    replace_all: bool = False,
    keep_releases: int = 2,
) -> dict[str, Any]:
    """Upload immutable index files before atomically swapping ``current.json`` with ``no-store``."""
    clean_prefix = _validate_publish_prefix(prefix, catalog_name)
    _require(type(keep_releases) is int and keep_releases >= 1,
             "keep_releases must be a positive integer.", "DDK-INDEX-PUBLISH")
    list_keys = getattr(storage, "list_keys", None)
    delete_object = getattr(storage, "delete_object", None)
    if replace_all:
        _require(
            callable(list_keys) and callable(delete_object),
            "replace_all=True requires storage.list_keys() and storage.delete_object() before uploading.",
            "DDK-INDEX-PUBLISH",
        )

    catalog_dir = Path(output_dir) / catalog_name
    current_path = catalog_dir / "current.json"
    _require(current_path.is_file(), f"Missing index manifest at {current_path}.", "DDK-INDEX-PUBLISH")
    manifest_bytes = current_path.read_bytes()
    manifest = parse_json(manifest_bytes)
    title_assets = None
    if manifest.get("schemaVersion") == "fs-all-titles-superindex-v1":
        from .row_search import title_release

        _require(catalog_name == "all-titles", "Use --catalog all-titles for a title bundle.", "DDK-INDEX-PUBLISH")
        manifest, title_assets = title_release(
            catalog_dir, manifest, clean_prefix=clean_prefix.rpartition("/")[0],
        )
        manifest_bytes = json_dumps(manifest, compact=True).encode()
    digests = _manifest_digests(manifest)

    prefix_slash = f"{clean_prefix}/"
    current_key = f"{prefix_slash}current.json"
    shard_key_re = re.compile(rf"^{re.escape(prefix_slash)}[0-9a-f]{{64}}/.+$")

    prior_exists = False
    prior_etag: str | None = None
    try:
        head = storage.head_object(current_key)
        prior_exists = True
        prior_etag = head.get("etag") if isinstance(head, Mapping) else None
    except (CodedError, DocumentError) as exc:
        if exc.code != "CATALOG-OBJECT-MISSING":
            raise

    # A release may span many digests. Keep complete sets, in pointer order, never list order.
    protected = set(digests)
    retired: set[str] = set()
    if prior_exists and (replace_all or title_assets is not None):
        _require(bool(prior_etag), "A conditional pointer swap requires an ETag.", "DDK-INDEX-PUBLISH")
    if replace_all and prior_exists:
        previous = parse_json(storage.get_bytes(current_key, if_match=prior_etag))
        history: list[list[str]] = []
        retained = previous.get("retainedReleases", [])
        _require(isinstance(retained, list), "Invalid release history.", "DDK-INDEX-PUBLISH")
        seen = {frozenset(digests)}
        for release in [_manifest_digests(previous), *retained]:
            _require(isinstance(release, list) and all(isinstance(d, str) and _HEX64.fullmatch(d) for d in release),
                     "Invalid retained release.", "DDK-INDEX-PUBLISH")
            identity = frozenset(release)
            if not identity or identity in seen:
                continue
            seen.add(identity)
            if len(history) < keep_releases - 1:
                history.append(release)
                protected.update(identity)
            else:
                retired.update(identity)
        retired.difference_update(protected)
        manifest_bytes = json_dumps({**manifest, "retainedReleases": history}, compact=True).encode()

    prior_keys: set[str] = set()
    if replace_all:
        for existing_key in list_keys(prefix_slash):  # type: ignore[misc]
            _require(
                isinstance(existing_key, str) and existing_key.startswith(prefix_slash),
                f"storage.list_keys({prefix_slash!r}) returned out-of-prefix key {existing_key!r}.",
                "DDK-INDEX-PUBLISH",
            )
            # Unreferenced digests may be in flight from another publisher.
            if shard_key_re.fullmatch(existing_key) and existing_key[len(prefix_slash):].split("/", 1)[0] in retired:
                prior_keys.add(existing_key)

    uploaded: list[str] = []
    skipped: list[str] = []
    for digest in digests:
        folder = catalog_dir if title_assets is not None else catalog_dir / digest
        _require(folder.is_dir(), f"Missing index artifact directory {folder}.", "DDK-INDEX-PUBLISH")
        for file_path in title_assets or sorted(p for p in folder.rglob("*") if p.is_file()):
            rel = file_path.relative_to(folder).as_posix()
            key = f"{prefix_slash}{digest}/{rel}"
            size = file_path.stat().st_size
            try:
                existing = storage.head_object(key)
                _require(existing.get("size") == size, "Conflicting immutable index object.", "DDK-INDEX-PUBLISH")
                skipped.append(key)
                continue
            except (CodedError, DocumentError) as exc:
                if exc.code != "CATALOG-OBJECT-MISSING":
                    raise
            _put_file_or_bytes(
                storage,
                key,
                file_path,
                content_type=_content_type_for(file_path),
                cache_control=_IMMUTABLE_CACHE_CONTROL,
                if_none_match=True,
            )
            uploaded.append(key)

    swap_kwargs: dict[str, Any] = {"content_type": "application/json"}
    if prior_etag is not None:
        swap_kwargs["if_match"] = prior_etag
    elif not prior_exists:
        swap_kwargs["if_none_match"] = True
    if _accepts_kwarg(storage.put_bytes, "cache_control"):
        swap_kwargs["cache_control"] = MANIFEST_CACHE_CONTROL
    swapped = storage.put_bytes(current_key, manifest_bytes, **swap_kwargs)

    deleted: list[str] = []
    if replace_all:
        stale_keys = sorted(prior_keys)
        # A superseding writer owns collection. Do not prune against an obsolete view.
        if stale_keys and (not swapped.get("etag") or storage.head_object(current_key).get("etag") != swapped["etag"]):
            stale_keys = []
        for key in stale_keys:
            delete_object(key)  # type: ignore[misc]
            deleted.append(key)

    return {
        "catalog": catalog_name,
        "prefix": clean_prefix,
        "currentKey": current_key,
        "uploaded": uploaded,
        "skipped": skipped,
        "deleted": deleted,
        "cacheControl": MANIFEST_CACHE_CONTROL,
        "replaceAll": replace_all,
        "keepReleases": keep_releases,
    }
