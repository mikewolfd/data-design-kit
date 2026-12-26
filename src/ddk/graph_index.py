"""Plane 3 graph stream assembly, predicate evaluation, packer verification, and object-storage publishing."""

from __future__ import annotations

from collections.abc import Container, Iterable, Iterator, Mapping, Sequence
import inspect
from pathlib import Path
import re
from typing import Any

from .documents import CodedError, DocumentError, json_dumps, parse_json
from .index_policy import DEFAULT_EDGE_CAP, RowKeyCodec, _dataset_alias_map
from .index_ports import (
    GRAPH_PACKER_RETURN_KEYS,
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
_MAX_U32 = 0xFFFFFFFF
_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
_ORIGINS = frozenset({"catalog", "federation", "derived"})
_NULL_MODES = frozenset({"skip", "reject", "match"})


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
    each = bool(endpoint.get("each", False))
    if isinstance(endpoint.get("fields"), list):
        fields = tuple(str(f) for f in endpoint["fields"])
        _require(bool(fields) and all(fields), "Graph endpoint fields must be non-empty strings.")
        return fields, each
    paths = endpoint.get("paths")
    _require(isinstance(paths, list) and bool(paths), "Graph endpoint needs 'fields' or 'paths'.")
    extracted: list[str] = []
    for path in paths:
        _require(isinstance(path, list) and bool(path), "Invalid graph endpoint path.")
        first = path[0]
        _require(isinstance(first, Mapping) and isinstance(first.get("field"), str) and bool(first["field"]),
                 "Graph endpoint path must start with a field name.")
        if len(path) == 1:
            extracted.append(first["field"])
        elif len(path) == 2 and isinstance(path[1], Mapping) and path[1].get("each") is True:
            extracted.append(first["field"])
            each = True
        else:
            raise CodedError(
                "CATALOG-GRAPH-INDEX",
                "Graph endpoint paths must be flat fields or single-level array 'each: true' paths.",
            )
    return tuple(extracted), each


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


def resolve_graph_specs(
    catalog: Mapping[str, Any],
    public_tables: Mapping[str, tuple[Mapping[str, Any], Mapping[str, Any]]],
    *,
    federation_links: Sequence[Mapping[str, Any]] = (),
    include_external_stubs: bool = True,
    edge_cap: int = DEFAULT_EDGE_CAP,
    edge_cap_opt_in: Container[str] = (),
    edge_counts: Mapping[str, int] | None = None,
    graph_offer: Mapping[str, Any] | None = None,
) -> tuple[list[GraphNodeTableSpec], list[GraphEdgeSpec]]:
    """Resolve contiguous ``GraphNodeTableSpec`` and ``GraphEdgeSpec`` lists for one catalog."""
    alias_map = _dataset_alias_map(catalog)
    counts = edge_counts or {}
    rel_map = _edge_spec_lookup_map(catalog, federation_links)

    node_tables: list[GraphNodeTableSpec] = []
    node_pos: dict[tuple[bool, str | None, str], int] = {}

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
        _require(bool(ext_catalog) and bool(ext_dataset) and bool(key_cols),
                 "External graph stub node requires catalog, dataset, and key columns.")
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
        for item in raw_nodes:
            idx = item["nodeIndex"]
            _require(idx == len(node_tables), f"Non-contiguous graph nodeIndex {idx}.")
            if item["external"]:
                ensure_external(item["catalog"], item["dataset"], tuple(item["key"]))
            else:
                alias = alias_map.get(item["dataset"], item["dataset"])
                _require(alias in public_tables, f"Graph offer node {alias!r} is not public.")
                node_meta, public_cols = public_tables[alias]
                key_cols = tuple(item["key"])
                for col in key_cols:
                    _require(col in public_cols, f"Graph offer key column {col!r} is not public on {alias!r}.")
                binding = node_meta.get("binding") or {}
                node_pos[(False, None, alias)] = idx
                node_tables.append(
                    GraphNodeTableSpec(
                        node_index=idx,
                        external=False,
                        dataset=alias,
                        key_columns=key_cols,
                        dataset_id=item.get("datasetId") or binding.get("datasetId"),
                        version_id=item.get("versionId") or binding.get("versionId"),
                        live=node_meta.get("sourceMode") == "live_external",
                    )
                )
        for et in graph_offer.get("edgeTypes", ()):
            edge_id = et["id"]
            src_idx = et["sourceNode"]
            dst_idx = et["targetNode"]
            _require(0 <= src_idx < len(node_tables) and 0 <= dst_idx < len(node_tables),
                     f"Graph edge {edge_id!r} references an out-of-range node index.")
            src_nt = node_tables[src_idx]
            dst_nt = node_tables[dst_idx]
            if dst_nt.external and not include_external_stubs:
                continue
            est = counts.get(src_nt.dataset)
            if est is not None and est > edge_cap and src_nt.dataset not in edge_cap_opt_in:
                continue
            rel_entry = rel_map.get(edge_id)
            if rel_entry is not None:
                rel_doc, _ = rel_entry
                src_fields, src_each = _endpoint_fields_and_each(rel_doc["source"])
                dst_fields, dst_each = _endpoint_fields_and_each(rel_doc["target"])
                nulls = rel_doc.get("nulls", "skip")
            else:
                src_fields, src_each = src_nt.key_columns, False
                dst_fields, dst_each = dst_nt.key_columns, False
                nulls = "skip"
            _require(nulls in _NULL_MODES, f"Unsupported nulls mode {nulls!r} on edge {edge_id!r}.")
            _require(et["origin"] in _ORIGINS, f"Unsupported edge origin {et['origin']!r}.")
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
                    source_when=validate_when_clause(et.get("sourceWhen")),
                    target_when=validate_when_clause(et.get("targetWhen")),
                    cross_catalog_stub=dst_nt.external,
                    source_each=src_each,
                    target_each=dst_each,
                )
            )
        return node_tables, edge_specs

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
        nulls = rel.get("nulls", "skip")
        if nulls not in _NULL_MODES:
            continue
        src = rel.get("source")
        dst = rel.get("target")
        if not isinstance(src, Mapping) or not isinstance(dst, Mapping):
            continue
        src_ref = src.get("dataset")
        dst_ref = dst.get("dataset")
        if not isinstance(src_ref, str) or not isinstance(dst_ref, str):
            continue
        src_alias = alias_map.get(src_ref, src_ref)
        if src_alias not in public_tables:
            continue
        est = counts.get(src_alias)
        if est is not None and est > edge_cap and src_alias not in edge_cap_opt_in:
            continue

        src_fields, src_each = _endpoint_fields_and_each(src)
        dst_fields, dst_each = _endpoint_fields_and_each(dst)
        _, src_public = public_tables[src_alias]
        if not all(f in src_public for f in src_fields):
            continue
        src_when = validate_when_clause(src.get("when"), field_names=src_public)
        dst_is_external = bool(dst.get("external")) or (
            isinstance(dst.get("catalog"), str) and dst["catalog"] != catalog.get("id")
        )
        if dst_is_external:
            if not include_external_stubs:
                continue
            ext_catalog = str(dst.get("catalog") or "external")
            dst_idx = ensure_external(ext_catalog, dst_ref, dst_fields)
            dst_when = validate_when_clause(dst.get("when"))
            origin = rel.get("origin") if rel.get("origin") in _ORIGINS else "federation"
        else:
            dst_alias = alias_map.get(dst_ref, dst_ref)
            if dst_alias not in public_tables:
                continue
            _, dst_public = public_tables[dst_alias]
            if not all(f in dst_public for f in dst_fields):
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
    return node_tables, edge_specs


def _normalize_temporal(row: Mapping[str, Any]) -> tuple[int, int | None]:
    raw_start = row.get("start_year")
    start_year = 0 if raw_start is None else raw_start
    _require(type(start_year) is int and 0 <= start_year <= OPEN_ENDED_BINARY_SENTINEL,
             f"Invalid start_year {start_year!r}; expected integer in 0..{OPEN_ENDED_BINARY_SENTINEL}.")
    raw_end = row.get("end_year")
    if raw_end is None:
        return start_year, None
    _require(
        type(raw_end) is int and start_year < raw_end <= OPEN_ENDED_BINARY_SENTINEL,
        f"Invalid end_year {raw_end!r}; expected integer with start_year < end_year <= {OPEN_ENDED_BINARY_SENTINEL}.",
    )
    return start_year, raw_end


def _tuple_hash_key(values: tuple[Any, ...]) -> str:
    encoding = "raw" if len(values) == 1 else "colon"
    try:
        return canonical_encode_key(values, encoding)
    except CodedError:
        return json_dumps(list(values), compact=True)


def build_graph_streams(
    node_tables: Sequence[GraphNodeTableSpec],
    edge_specs: Sequence[GraphEdgeSpec],
    row_loader: Any,
    *,
    include_external_stubs: bool = True,
) -> tuple[list[GraphNodeRecord], list[GraphEdgeStreamItem]]:
    """Assign dense ``u32`` node IDs and assemble validated node and edge streams.

    ``row_loader(dataset_alias: str, columns: list[str]) -> Iterable[Mapping[str, Any]]``
    supplies rows for each internal public node table.
    """
    node_by_key: dict[int, dict[str, int]] = {nt.node_index: {} for nt in node_tables}
    nodes: list[GraphNodeRecord] = []
    next_id = 0

    def register_node(nt: GraphNodeTableSpec, key_tuple: tuple[str | int, ...]) -> int:
        nonlocal next_id
        encoded = _tuple_hash_key(key_tuple)
        bucket = node_by_key[nt.node_index]
        existing = bucket.get(encoded)
        if existing is not None:
            return existing
        _require(next_id <= _MAX_U32, "Graph node count exceeded dense u32 capacity.")
        assigned = next_id
        next_id += 1
        bucket[encoded] = assigned
        nodes.append(
            GraphNodeRecord(
                node_id=assigned,
                node_index=nt.node_index,
                key=key_tuple,
                external=nt.external,
                external_catalog=nt.catalog if nt.external else None,
            )
        )
        return assigned

    # Determine required columns per internal node table once so Parquet reads stay narrow.
    needed_cols: dict[int, list[str]] = {}
    for nt in node_tables:
        if nt.external:
            continue
        cols: list[str] = list(nt.key_columns)
        for es in edge_specs:
            if es.source_node == nt.node_index:
                cols.extend(es.source_fields)
                cols.extend(when_clause_fields(es.source_when))
                cols.extend(("start_year", "end_year", "weight", "current", "asserted", "conflict", "quarantined"))
            if es.target_node == nt.node_index:
                cols.extend(es.target_fields)
                cols.extend(when_clause_fields(es.target_when))
        needed_cols[nt.node_index] = list(dict.fromkeys(cols))

    target_lookup: dict[int, dict[str, list[int]]] = {es.edge_type_id: {} for es in edge_specs}
    target_eligible: dict[int, set[int]] = {es.edge_type_id: set() for es in edge_specs}
    target_edges_by_node: dict[int, list[GraphEdgeSpec]] = {}
    source_edges_by_node: dict[int, list[GraphEdgeSpec]] = {}
    for es in edge_specs:
        target_edges_by_node.setdefault(es.target_node, []).append(es)
        source_edges_by_node.setdefault(es.source_node, []).append(es)

    # Pass 1: register all internal nodes and build target lookup maps.
    for nt in node_tables:
        if nt.external:
            continue
        t_edges = target_edges_by_node.get(nt.node_index, ())
        for row in row_loader(nt.dataset, needed_cols[nt.node_index]):
            pk_tuple = RowKeyCodec.extract_key_tuple(row, nt.key_columns)
            if pk_tuple is None:
                continue
            nid = register_node(nt, pk_tuple)
            for es in t_edges:
                if not when_clause_matches(row, es.target_when):
                    continue
                target_eligible[es.edge_type_id].add(nid)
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
                    target_lookup[es.edge_type_id].setdefault(t_key, []).append(nid)

    # Pass 2: stream source tables, mint external stub nodes, and assemble typed directed edges.
    edges: list[GraphEdgeStreamItem] = []
    for nt in node_tables:
        if nt.external:
            continue
        s_edges = source_edges_by_node.get(nt.node_index, ())
        if not s_edges:
            continue
        for row in row_loader(nt.dataset, needed_cols[nt.node_index]):
            pk_tuple = RowKeyCodec.extract_key_tuple(row, nt.key_columns)
            if pk_tuple is None:
                continue
            src_nid = node_by_key[nt.node_index][_tuple_hash_key(pk_tuple)]
            start_year, end_year = _normalize_temporal(row)
            weight = float(row.get("weight", 1.0)) if row.get("weight") is not None else 1.0
            current = bool(row.get("current", True)) if row.get("current") is not None else True
            asserted = bool(row.get("asserted", True)) if row.get("asserted") is not None else True
            conflict = bool(row.get("conflict", False)) if row.get("conflict") is not None else False
            quarantined = bool(row.get("quarantined", False)) if row.get("quarantined") is not None else False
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
                    if target_nt.external:
                        if not include_external_stubs:
                            continue
                        dst_nid = register_node(target_nt, normalized_vals)
                        edges.append(
                            GraphEdgeStreamItem(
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
                            )
                        )
                        continue
                    lookup_key = _tuple_hash_key(normalized_vals)
                    matched_targets = target_lookup[es.edge_type_id].get(lookup_key, ())
                    for dst_nid in dict.fromkeys(matched_targets):
                        if dst_nid not in target_eligible[es.edge_type_id]:
                            continue
                        edges.append(
                            GraphEdgeStreamItem(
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
                            )
                        )
    return nodes, edges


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
    files = result["files"]
    _require(
        isinstance(files, (list, tuple, Mapping)) and bool(files),
        f"{port_name} must report at least one written artifact file.",
        "DDK-INDEX-ENGINE",
    )
    file_names = list(files.keys()) if isinstance(files, Mapping) else list(files)
    resolved_root = output_dir.resolve()
    for entry in file_names:
        _require(isinstance(entry, str) and bool(entry), f"{port_name} reported an invalid file path.", "DDK-INDEX-ENGINE")
        candidate = (resolved_root / entry).resolve()
        _require(
            candidate.is_relative_to(resolved_root) and candidate.is_file(),
            f"{port_name} file {entry!r} is missing or escapes output_dir.",
            "DDK-INDEX-ENGINE",
        )
    if required_keys == GRAPH_PACKER_RETURN_KEYS:
        _require(
            type(result["pinned_dir_bytes"]) is int and result["pinned_dir_bytes"] == 0,
            f"{port_name} must keep pinned_dir_bytes == 0 (got {result['pinned_dir_bytes']!r}).",
        )


def _manifest_digests(manifest: Mapping[str, Any]) -> list[str]:
    schema = manifest.get("schema_version")
    found: list[str] = []
    if schema == V2_MANIFEST_SCHEMA:
        planes = manifest.get("planes") or {}
        for entry in planes.get("search") or ():
            if isinstance(entry, Mapping) and isinstance(entry.get("index"), str):
                found.append(entry["index"])
        for entry in planes.get("exactKeys") or ():
            if isinstance(entry, Mapping) and isinstance(entry.get("index"), str):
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


def publish_catalog_indexes(
    output_dir: Path | str,
    catalog_name: str,
    storage: ObjectStoragePort,
    *,
    prefix: str = "",
    replace_all: bool = False,
) -> dict[str, Any]:
    """Upload immutable index files before atomically swapping ``current.json`` with ``no-store``."""
    _require(isinstance(catalog_name, str) and bool(catalog_name.strip()), "catalog_name must be non-empty.", "DDK-INDEX-PUBLISH")
    catalog_dir = Path(output_dir) / catalog_name
    current_path = catalog_dir / "current.json"
    _require(current_path.is_file(), f"Missing index manifest at {current_path}.", "DDK-INDEX-PUBLISH")
    manifest_bytes = current_path.read_bytes()
    manifest = parse_json(manifest_bytes)
    digests = _manifest_digests(manifest)

    parts = [part.strip("/") for part in (prefix, catalog_name) if part and part.strip("/")]
    clean_prefix = "/".join(parts)
    current_key = f"{clean_prefix}/current.json"

    prior_etag: str | None = None
    prior_keys: set[str] = set()
    prior_digests: set[str] = set()
    try:
        head = storage.head_object(current_key)
        prior_etag = head.get("etag") if isinstance(head, Mapping) else None
        if replace_all:
            prior_raw = storage.get_bytes(current_key)
            prior_doc = parse_json(prior_raw)
            prior_digests.update(_manifest_digests(prior_doc))
    except (CodedError, DocumentError) as exc:
        if exc.code != "CATALOG-OBJECT-MISSING":
            raise

    list_keys = getattr(storage, "list_keys", None)
    if replace_all and callable(list_keys):
        for existing_key in list_keys(f"{clean_prefix}/"):
            if existing_key != current_key:
                prior_keys.add(existing_key)

    uploaded: list[str] = []
    skipped: list[str] = []
    new_keys: set[str] = set()
    for digest in digests:
        folder = catalog_dir / digest
        _require(folder.is_dir(), f"Missing index artifact directory {folder}.", "DDK-INDEX-PUBLISH")
        for file_path in sorted(p for p in folder.rglob("*") if p.is_file()):
            rel = file_path.relative_to(folder).as_posix()
            key = f"{clean_prefix}/{digest}/{rel}"
            new_keys.add(key)
            size = file_path.stat().st_size
            try:
                existing = storage.head_object(key)
                if existing.get("size") == size:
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
                if_none_match=False,
            )
            uploaded.append(key)

    swap_kwargs: dict[str, Any] = {"content_type": "application/json"}
    if prior_etag is not None:
        swap_kwargs["if_match"] = prior_etag
    else:
        swap_kwargs["if_none_match"] = True
    if _accepts_kwarg(storage.put_bytes, "cache_control"):
        swap_kwargs["cache_control"] = MANIFEST_CACHE_CONTROL
    storage.put_bytes(current_key, manifest_bytes, **swap_kwargs)

    deleted: list[str] = []
    if replace_all:
        stale_keys = sorted(k for k in prior_keys if k not in new_keys and k != current_key)
        if not callable(list_keys) and prior_digests:
            raise CodedError(
                "DDK-INDEX-PUBLISH",
                "replace_all=True requires storage.list_keys() and storage.delete_object() to purge prior shard objects.",
            )
        if stale_keys:
            delete_object = getattr(storage, "delete_object", None)
            _require(
                callable(delete_object),
                "replace_all=True requires storage.delete_object() to purge prior release objects.",
                "DDK-INDEX-PUBLISH",
            )
            for key in stale_keys:
                delete_object(key)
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
    }
