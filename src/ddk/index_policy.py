"""Declarative search descriptor normalization, exact row-key codec, and 4-plane routing policy."""

from __future__ import annotations

from collections.abc import Container, Mapping, Sequence
from dataclasses import dataclass, field
import datetime
from typing import Any, Literal

from .catalog_descriptions import dataset_layer
from .documents import CodedError
from .index_ports import (
    CARDINALITIES,
    KEY_ENCODINGS,
    LookupIndexSpec,
    PLANES,
    canonical_encode_key,
)
from .serenedb_policy import (
    SEARCH_COLLECTION_EXT,
    SEARCH_SOURCE_MAP,
    is_valid_configured_collection_name,
    parse_search_source_target,
)

Plane = Literal["search_bundle", "exact_key", "csr_graph", "olap_only"]
ConduitMode = Literal["fsgx_conduit", "exclude_from_graph"]

DEFAULT_EDGE_CAP = 5_000_000
MAX_BLOCK_SHARDED_EDGE_CAP = 50_000_000
MIN_BLOCK_SHARD_BYTES = 128
DEFAULT_MAX_BLOCK_SHARD_BYTES = 200 << 20
DEFAULT_CONDUIT_IN_REL_THRESHOLD = 12
CONDUIT_MODES: tuple[str, ...] = ("fsgx_conduit", "exclude_from_graph")
DEFAULT_CONDUIT_MODE: ConduitMode = "fsgx_conduit"
DEFAULT_SENTINEL_CODES: frozenset[int] = frozenset({-55, -66, -77, -88, -99, -100})
DEFAULT_FAIL_CLOSED_UNKNOWN_TABLE = True
DEFAULT_SKIP_UNREPRESENTED_DATASETS = True
DEFAULT_INCLUDE_EXTERNAL_GRAPH_STUBS = True
MAX_PK_COLUMNS = 13
LOOKUP_KEYS_EXT = "urn:ddk:catalog:lookup-keys"


def _dataset_alias_map(catalog: Mapping[str, Any]) -> dict[str, str]:
    aliases: dict[str, str] = {}
    for ds in catalog.get("datasets", ()):
        if isinstance(ds, Mapping) and isinstance(ds.get("alias"), str) and ds["alias"]:
            alias = ds["alias"]
            aliases[alias] = alias
            ds_id = ds.get("id")
            if isinstance(ds_id, str) and ds_id:
                aliases[ds_id] = alias
    return aliases


def _normalize_lookup_keys(catalog: Mapping[str, Any], alias_map: Mapping[str, str]) -> dict[str, tuple[LookupIndexSpec, ...]]:
    raw = (catalog.get("extensions") or {}).get(LOOKUP_KEYS_EXT)
    if raw is None:
        return {}
    if not isinstance(raw, list):
        raise CodedError("CATALOG-INDEX-POLICY", f"{LOOKUP_KEYS_EXT} must be a list of lookup-key objects.")
    grouped: dict[str, list[LookupIndexSpec]] = {}
    seen_names: dict[str, set[str]] = {}
    for entry in raw:
        if not isinstance(entry, Mapping):
            raise CodedError("CATALOG-INDEX-POLICY", f"Each {LOOKUP_KEYS_EXT} entry must be an object.")
        ds_ref = entry.get("dataset")
        fields = entry.get("fields")
        if not isinstance(ds_ref, str) or not ds_ref.strip():
            raise CodedError("CATALOG-INDEX-POLICY", f"Each {LOOKUP_KEYS_EXT} entry needs a dataset name.")
        if not isinstance(fields, list) or not fields or not all(isinstance(f, str) and f.strip() for f in fields):
            raise CodedError("CATALOG-INDEX-POLICY", f"{LOOKUP_KEYS_EXT} entry for {ds_ref!r} needs non-empty fields.")
        alias = alias_map.get(ds_ref, ds_ref)
        clean_fields = tuple(f.strip() for f in fields)
        cardinality = entry.get("cardinality", "one-to-many")
        if cardinality not in CARDINALITIES:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Invalid cardinality {cardinality!r} in {LOOKUP_KEYS_EXT} for {alias!r}.",
            )
        default_enc = "raw" if len(clean_fields) == 1 else "colon"
        encoding = entry.get("keyEncoding", default_enc)
        if encoding not in KEY_ENCODINGS:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Invalid keyEncoding {encoding!r} in {LOOKUP_KEYS_EXT} for {alias!r}.",
            )
        if len(clean_fields) > 1 and encoding in {"raw", "hex"}:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Multi-column lookup key in {LOOKUP_KEYS_EXT} for {alias!r} cannot use keyEncoding {encoding!r}; use 'colon' or 'at'.",
            )
        raw_name = entry.get("name")
        if raw_name is None:
            idx_name = "by_" + "_and_".join(clean_fields)
        elif isinstance(raw_name, str) and raw_name.strip():
            idx_name = raw_name.strip()
        else:
            raise CodedError("CATALOG-INDEX-POLICY", f"Invalid lookup index name for {alias!r}.")
        used = seen_names.setdefault(alias, set())
        if idx_name in used:
            suffix = 2
            while f"{idx_name}_{suffix}" in used:
                suffix += 1
            idx_name = f"{idx_name}_{suffix}"
        used.add(idx_name)
        grouped.setdefault(alias, []).append(
            LookupIndexSpec(
                name=idx_name,
                fields=clean_fields,
                key_encoding=encoding,
                cardinality=cardinality,
            )
        )
    return {alias: tuple(specs) for alias, specs in grouped.items()}


@dataclass(frozen=True)
class SearchDescriptor:
    """Normalized view of a catalog's search descriptor, layers, and lookup keys."""

    shape: Literal["extension_source_map", "top_level_source_map", "top_level_collection", "absent"]
    collection: str | None
    sources: Mapping[str, Mapping[str, Any]]
    layers: Mapping[str, str | None]
    lookup_keys: Mapping[str, tuple[LookupIndexSpec, ...]]


class SearchDescriptorResolver:
    """Normalize all legacy catalog search descriptor shapes into one ``SearchDescriptor``."""

    @staticmethod
    def resolve(catalog: Mapping[str, Any]) -> SearchDescriptor:
        """Resolve extension source map, top-level source map, top-level collection, or absent."""
        if not isinstance(catalog, Mapping):
            raise CodedError("CATALOG-INDEX-POLICY", "Catalog document must be a JSON object.")
        extensions = catalog.get("extensions")
        if extensions is not None and not isinstance(extensions, Mapping):
            raise CodedError("CATALOG-INDEX-POLICY", "Catalog extensions must be a JSON object.")
        ext_map = (extensions or {}).get(SEARCH_SOURCE_MAP)
        top_map = catalog.get("searchSourceMap")
        if ext_map is not None and not isinstance(ext_map, Mapping):
            raise CodedError("CATALOG-INDEX-POLICY", f"{SEARCH_SOURCE_MAP} must be a JSON object.")
        if top_map is not None and not isinstance(top_map, Mapping):
            raise CodedError("CATALOG-INDEX-POLICY", "searchSourceMap must be a JSON object.")
        top_collection = catalog.get("searchCollection")
        ext_collection = (extensions or {}).get(SEARCH_COLLECTION_EXT)
        if top_collection is not None and not is_valid_configured_collection_name(top_collection):
            raise CodedError("CATALOG-INDEX-POLICY", f"Invalid searchCollection {top_collection!r}.")
        if ext_collection is not None and not is_valid_configured_collection_name(ext_collection):
            raise CodedError("CATALOG-INDEX-POLICY", f"Invalid {SEARCH_COLLECTION_EXT} {ext_collection!r}.")
        if top_collection is not None and ext_collection is not None and top_collection != ext_collection:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Conflicting searchCollection {top_collection!r} vs {SEARCH_COLLECTION_EXT} {ext_collection!r}.",
            )
        collection: str | None = top_collection if top_collection is not None else ext_collection

        shape: Literal["extension_source_map", "top_level_source_map", "top_level_collection", "absent"]
        if isinstance(ext_map, Mapping):
            shape = "extension_source_map"
        elif isinstance(top_map, Mapping):
            shape = "top_level_source_map"
        elif collection is not None:
            shape = "top_level_collection"
        else:
            shape = "absent"

        alias_map = _dataset_alias_map(catalog)
        sources: dict[str, dict[str, Any]] = {}
        for raw_map in (ext_map, top_map):
            if not isinstance(raw_map, Mapping):
                continue
            for sid, raw_entry in raw_map.items():
                if not isinstance(sid, str) or not sid.strip():
                    raise CodedError("CATALOG-INDEX-POLICY", f"Invalid search source id {sid!r}.")
                parsed = parse_search_source_target(raw_entry)
                if parsed is None:
                    raise CodedError(
                        "CATALOG-INDEX-POLICY",
                        f"Invalid search source descriptor entry for {sid!r}.",
                    )
                ds_ref = parsed["dataset"].strip()
                alias = alias_map.get(ds_ref, ds_ref)
                entry: dict[str, Any] = {**parsed, "dataset": alias}
                if sid in sources:
                    prev = sources[sid]
                    if prev["dataset"] != alias:
                        raise CodedError(
                            "CATALOG-INDEX-POLICY",
                            f"Conflicting search source mapping for {sid!r}: {prev['dataset']!r} vs {alias!r}.",
                        )
                    for conflict_key in ("searchCollection", "sourceUrlField", "keyEncoding", "keyFields"):
                        if conflict_key in prev and conflict_key in entry and prev[conflict_key] != entry[conflict_key]:
                            raise CodedError(
                                "CATALOG-INDEX-POLICY",
                                f"Conflicting {conflict_key} for search source {sid!r}: "
                                f"{prev[conflict_key]!r} vs {entry[conflict_key]!r}.",
                            )
                    sources[sid] = {**prev, **entry}
                else:
                    sources[sid] = entry

        layers: dict[str, str | None] = {}
        for ds in catalog.get("datasets", ()):
            if isinstance(ds, Mapping) and isinstance(ds.get("alias"), str) and ds["alias"]:
                layers[ds["alias"]] = dataset_layer(dict(ds))

        lookup_keys = _normalize_lookup_keys(catalog, alias_map)
        return SearchDescriptor(
            shape=shape,
            collection=collection,
            sources=sources,
            layers=layers,
            lookup_keys=lookup_keys,
        )


class RowKeyCodec:
    """Resolve and encode exact public primary keys (1-13 cols) separately from keyless lookup keys."""

    @staticmethod
    def resolve_primary_key(
        catalog: Mapping[str, Any],
        dataset: str,
        public_columns: Mapping[str, Any],
    ) -> tuple[str, ...]:
        """Return 1-13 public PK column names, or ``()`` when the table is keyless."""
        alias_map = _dataset_alias_map(catalog)
        target_alias = alias_map.get(dataset, dataset)
        for identity in catalog.get("identities", ()):
            if not isinstance(identity, Mapping):
                continue
            id_ds = identity.get("dataset")
            id_alias = alias_map.get(id_ds, id_ds) if isinstance(id_ds, str) else None
            if (id_alias, identity.get("kind"), identity.get("scope")) != (target_alias, "key", "dataset_version"):
                continue
            fields = identity.get("fields")
            if not isinstance(fields, list) or not fields:
                return ()
            if len(fields) > MAX_PK_COLUMNS:
                raise CodedError(
                    "CATALOG-INDEX-POLICY",
                    f"{target_alias} declares {len(fields)} primary-key columns, exceeding the limit of {MAX_PK_COLUMNS}.",
                )
            columns: list[str] = []
            for item in fields:
                path = item.get("path") if isinstance(item, Mapping) else None
                if (
                    not isinstance(path, list)
                    or len(path) != 1
                    or item.get("virtual")
                    or not isinstance(path[0], Mapping)
                    or not isinstance(path[0].get("field"), str)
                ):
                    raise CodedError(
                        "CATALOG-INDEX-POLICY",
                        f"{target_alias} primary key uses a nested or virtual path that cannot be indexed flat.",
                    )
                col = path[0]["field"]
                if col not in public_columns:
                    raise CodedError(
                        "CATALOG-INDEX-POLICY",
                        f"{target_alias} primary key column {col!r} is not public.",
                    )
                columns.append(col)
            return tuple(columns)
        return ()

    @staticmethod
    def resolve_lookup_keys(
        catalog: Mapping[str, Any],
        dataset: str,
        public_columns: Mapping[str, Any],
        *,
        descriptor: SearchDescriptor | None = None,
        strict: bool = True,
    ) -> tuple[LookupIndexSpec, ...]:
        """Return secondary lookup-key specs for ``dataset`` checked against ``public_columns``."""
        resolved = descriptor or SearchDescriptorResolver.resolve(catalog)
        alias_map = _dataset_alias_map(catalog)
        target_alias = alias_map.get(dataset, dataset)
        kept: list[LookupIndexSpec] = []
        for spec in resolved.lookup_keys.get(target_alias, ()):
            missing = [col for col in spec.fields if col not in public_columns]
            if missing:
                if strict:
                    raise CodedError(
                        "CATALOG-EXACT-KEY",
                        f"{target_alias} lookup index {spec.name!r} uses non-public column(s): {', '.join(missing)}.",
                    )
                continue
            kept.append(spec)
        return tuple(kept)

    @staticmethod
    def extract_key_tuple(row: Mapping[str, Any], columns: Sequence[str]) -> tuple[str | int, ...] | None:
        """Extract an exact key tuple without float precision loss, returning ``None`` if any column is null."""
        if not columns:
            return None
        values: list[str | int] = []
        for col in columns:
            val = row.get(col)
            if val is None:
                return None
            if isinstance(val, (bytes, bytearray, memoryview)):
                values.append(bytes(val).hex())
            elif isinstance(val, datetime.datetime):
                values.append(val.isoformat())
            elif isinstance(val, datetime.date):
                values.append(val.isoformat())
            elif type(val) is bool:
                raise CodedError("CATALOG-EXACT-KEY", f"Key column {col!r} cannot hold boolean values.")
            elif type(val) is int:
                values.append(val)
            elif isinstance(val, str):
                values.append(val)
            else:
                raise CodedError(
                    "CATALOG-EXACT-KEY",
                    f"Key column {col!r} must hold text, whole numbers, dates, or bytes (got {type(val).__name__}).",
                )
        return tuple(values)

    @staticmethod
    def encode_key(values: Sequence[Any], encoding: str = "raw") -> str:
        """Encode exact key components via ``canonical_encode_key``."""
        return canonical_encode_key(values, encoding)


@dataclass(frozen=True)
class IndexRoutingPolicy:
    """Declarative 4-plane routing policy defaults matching the frozen v2 contract."""

    edge_cap: int = DEFAULT_EDGE_CAP
    max_block_shard_bytes: int | None = None
    conduit_in_rel_threshold: int | None = DEFAULT_CONDUIT_IN_REL_THRESHOLD
    conduit_mode: ConduitMode = DEFAULT_CONDUIT_MODE
    conduit_opt_out: frozenset[str] = field(default_factory=frozenset)
    conduit_node_tables: frozenset[str] = field(default_factory=frozenset)
    conduit_thresholds: Mapping[str, int] = field(default_factory=dict)
    sentinel_codes: frozenset[int] = field(default_factory=lambda: DEFAULT_SENTINEL_CODES)
    fail_closed_unknown_table: bool = DEFAULT_FAIL_CLOSED_UNKNOWN_TABLE
    skip_unrepresented_datasets: bool = DEFAULT_SKIP_UNREPRESENTED_DATASETS
    include_external_graph_stubs: bool = DEFAULT_INCLUDE_EXTERNAL_GRAPH_STUBS
    explicit_planes: Mapping[str, tuple[Plane, ...]] = field(default_factory=dict)
    edge_cap_opt_in: frozenset[str] = field(default_factory=frozenset)
    csr_exclude: frozenset[str] = field(default_factory=frozenset)
    include_alias_tables: frozenset[str] = field(default_factory=frozenset)


def conduit_threshold_for(
    dataset: str, default: int | None, named: Container[str], thresholds: Mapping[str, int], opt_out: Container[str],
) -> int | None:
    """Opt-out wins. Explicit names replace automatic detection, with per-table thresholds taking precedence."""
    if dataset in opt_out:
        return None
    if dataset in thresholds:
        return thresholds[dataset]
    if named:
        return 0 if dataset in named else None
    return default or None


@dataclass(frozen=True)
class TableRoute:
    """Resolved plane assignment for one represented public dataset."""

    dataset: str
    planes: tuple[Plane, ...]
    reason: str
    estimated_edges: int | None = None
    key_columns: tuple[str, ...] = ()
    lookup_indexes: tuple[LookupIndexSpec, ...] = ()
    layer: str | None = None
    is_conduit: bool = False


@dataclass(frozen=True)
class RoutingPlan:
    """Complete catalog-level routing plan across the 4 index planes."""

    catalog_id: str
    descriptor: SearchDescriptor
    routes: tuple[TableRoute, ...]
    skipped_unrepresented: tuple[str, ...]
    olap_only_tables: tuple[str, ...]
    conduit_datasets: tuple[str, ...] = ()


def _validate_planes(planes: Sequence[str], dataset: str) -> tuple[Plane, ...]:
    cleaned: list[Plane] = []
    for plane in planes:
        if plane not in PLANES:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Unknown index plane {plane!r} for {dataset!r}; expected one of {', '.join(PLANES)}.",
            )
        if plane not in cleaned:
            cleaned.append(plane)  # type: ignore[arg-type]
    if not cleaned:
        raise CodedError("CATALOG-INDEX-POLICY", f"Table {dataset!r} must declare at least one plane.")
    return tuple(cleaned)


def representation_row_counts(catalog: Mapping[str, Any]) -> dict[str, int]:
    """Return declared non-negative ``representation.rowCount`` values keyed by dataset alias."""
    alias_map = _dataset_alias_map(catalog)
    version_to_alias: dict[str, str] = {}
    for version in catalog.get("versions", ()):
        if not isinstance(version, Mapping):
            continue
        vid = version.get("id")
        ds_ref = version.get("dataset")
        if isinstance(vid, str) and vid and isinstance(ds_ref, str) and ds_ref:
            version_to_alias[vid] = alias_map.get(ds_ref, ds_ref)
    counts: dict[str, int] = {}
    for rep in catalog.get("representations", ()):
        if not isinstance(rep, Mapping):
            continue
        row_count = rep.get("rowCount")
        if type(row_count) is not int or row_count < 0:
            continue
        alias: str | None = None
        vid = rep.get("version")
        if isinstance(vid, str) and vid in version_to_alias:
            alias = version_to_alias[vid]
        elif isinstance(rep.get("dataset"), str) and rep["dataset"]:
            alias = alias_map.get(rep["dataset"], rep["dataset"])
        if alias is not None:
            prev = counts.get(alias)
            counts[alias] = row_count if prev is None else max(prev, row_count)
    return counts


def relationship_in_degrees(catalog: Mapping[str, Any], alias_map: Mapping[str, str]) -> dict[str, int]:
    """Count distinct incoming equal-match relationship types targeting each internal dataset."""
    seen_by_target: dict[str, set[Any]] = {}
    for idx, rel in enumerate(catalog.get("relationships", ())):
        if not isinstance(rel, Mapping):
            continue
        if rel.get("match", "equal") != "equal":
            continue
        target = rel.get("target")
        if not isinstance(target, Mapping) or target.get("external"):
            continue
        t_ref = target.get("dataset")
        if not isinstance(t_ref, str) or not t_ref:
            continue
        t_alias = alias_map.get(t_ref, t_ref)
        rel_key = rel.get("id") if isinstance(rel.get("id"), str) and rel.get("id") else idx
        seen_by_target.setdefault(t_alias, set()).add(rel_key)
    return {alias: len(ids) for alias, ids in seen_by_target.items()}


def _relationship_datasets(catalog: Mapping[str, Any], alias_map: Mapping[str, str]) -> set[str]:
    found: set[str] = set()
    for rel in catalog.get("relationships", ()):
        if not isinstance(rel, Mapping):
            continue
        for side_name in ("source", "target"):
            side = rel.get(side_name)
            if isinstance(side, Mapping) and not side.get("external") and isinstance(side.get("dataset"), str):
                ref = side["dataset"]
                found.add(alias_map.get(ref, ref))
    return found


def resolve_catalog_planes(
    catalog: Mapping[str, Any],
    public_tables: Mapping[str, tuple[Mapping[str, Any], Mapping[str, Any]]],
    *,
    policy: IndexRoutingPolicy | None = None,
    edge_counts: Mapping[str, int] | None = None,
    requested_tables: Sequence[str] | None = None,
    graph_tables: Sequence[str] = (),
    descriptor: SearchDescriptor | None = None,
) -> RoutingPlan:
    """Route every represented public dataset across ``search_bundle``, ``exact_key``, ``csr_graph``, and ``olap_only``."""
    active_policy = policy or IndexRoutingPolicy()
    if type(active_policy.edge_cap) is not int or active_policy.edge_cap < 0:
        raise CodedError("CATALOG-INDEX-POLICY", "edge_cap must be a non-negative integer.")
    if active_policy.max_block_shard_bytes is not None and (
        type(active_policy.max_block_shard_bytes) is not int
        or not (MIN_BLOCK_SHARD_BYTES <= active_policy.max_block_shard_bytes <= DEFAULT_MAX_BLOCK_SHARD_BYTES)
    ):
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"max_block_shard_bytes must be an integer in [{MIN_BLOCK_SHARD_BYTES}, {DEFAULT_MAX_BLOCK_SHARD_BYTES}] "
            f"(got {active_policy.max_block_shard_bytes!r}).",
        )
    if active_policy.edge_cap > MAX_BLOCK_SHARDED_EDGE_CAP:
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"edge_cap ({active_policy.edge_cap}) exceeds block-sharded ceiling ({MAX_BLOCK_SHARDED_EDGE_CAP}).",
        )
    if active_policy.edge_cap > DEFAULT_EDGE_CAP and active_policy.max_block_shard_bytes is None:
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"edge_cap ({active_policy.edge_cap}) > {DEFAULT_EDGE_CAP} requires max_block_shard_bytes "
            "for block-sharded CSR output.",
        )
    if active_policy.conduit_in_rel_threshold is not None and (
        type(active_policy.conduit_in_rel_threshold) is not int or active_policy.conduit_in_rel_threshold < 0
    ):
        raise CodedError("CATALOG-INDEX-POLICY", "conduit_in_rel_threshold must be None or a non-negative integer.")
    if active_policy.conduit_mode not in CONDUIT_MODES:
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"Unknown conduit_mode {active_policy.conduit_mode!r}; expected one of {', '.join(CONDUIT_MODES)}.",
        )
    for code in active_policy.sentinel_codes:
        if type(code) is not int or not (-128 <= code < 0):
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"sentinel_codes entries must be integers in [-128, -1] (got {code!r}).",
            )
    resolved = descriptor or SearchDescriptorResolver.resolve(catalog)
    alias_map = _dataset_alias_map(catalog)
    known_datasets = {
        ds["alias"]
        for ds in catalog.get("datasets", ())
        if isinstance(ds, Mapping) and isinstance(ds.get("alias"), str) and ds["alias"]
    }
    graph_participants = _relationship_datasets(catalog, alias_map)
    # Federation-only relationships need not appear in the publisher's catalog.
    graph_participants.update(alias_map.get(name, name) for name in graph_tables)
    in_degrees = relationship_in_degrees(catalog, alias_map)
    named = {alias_map.get(ds, ds) for ds in active_policy.conduit_node_tables}
    thresholds = {alias_map.get(ds, ds): n for ds, n in active_policy.conduit_thresholds.items()}
    if any(type(n) is not int or n <= 0 for n in thresholds.values()):
        raise CodedError("CATALOG-INDEX-POLICY", "Conduit thresholds must be positive integers.")
    excluded = {alias_map.get(name, name) for name in active_policy.csr_exclude}
    aliases = {alias_map.get(name, name) for name in active_policy.include_alias_tables}
    normalized_explicit: dict[str, tuple[Plane, ...]] = {}
    for raw_name, raw_planes in active_policy.explicit_planes.items():
        norm = alias_map.get(raw_name, raw_name)
        validated = _validate_planes(raw_planes, norm)
        if norm in normalized_explicit and normalized_explicit[norm] != validated:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Conflicting explicit_planes entries for {norm!r}.",
            )
        normalized_explicit[norm] = validated
    counts: dict[str, int] = {}
    for raw_name, raw_count in (edge_counts or {}).items():
        norm = alias_map.get(raw_name, raw_name)
        if type(raw_count) is not int or raw_count < 0:
            raise CodedError("CATALOG-INDEX-POLICY", f"Edge count for {raw_name!r} must be a non-negative integer.")
        if norm in counts and counts[norm] != raw_count:
            raise CodedError("CATALOG-INDEX-POLICY", f"Conflicting edge_counts entries for {norm!r}.")
        counts[norm] = raw_count
    opt_in = {alias_map.get(raw_name, raw_name) for raw_name in active_policy.edge_cap_opt_in}
    conduit_opt_out = {alias_map.get(raw_name, raw_name) for raw_name in active_policy.conduit_opt_out}

    checked_tables = list(dict.fromkeys([
        *(requested_tables or ()),
        *graph_tables,
        *active_policy.explicit_planes.keys(),
        *sorted(active_policy.csr_exclude),
        *sorted(active_policy.include_alias_tables),
        *(edge_counts or {}).keys(),
        *active_policy.edge_cap_opt_in,
        *active_policy.conduit_opt_out,
        *named,
        *thresholds,
    ]))
    skipped: list[str] = []
    for name in checked_tables:
        alias = alias_map.get(name, name)
        if alias not in known_datasets and alias not in public_tables:
            if active_policy.fail_closed_unknown_table:
                raise CodedError(
                    "CATALOG-INDEX-POLICY",
                    f"Unknown table {name!r} is not declared in catalog {catalog.get('id', '')!r}.",
                )
            continue
        if alias not in public_tables:
            if active_policy.skip_unrepresented_datasets:
                if alias not in skipped:
                    skipped.append(alias)
                continue
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Dataset {alias!r} has no represented public Parquet table.",
            )

    search_datasets = {entry["dataset"] for entry in resolved.sources.values() if isinstance(entry.get("dataset"), str)}
    routes: list[TableRoute] = []
    olap_only: list[str] = []
    conduit_datasets: list[str] = []
    for ds in catalog.get("datasets", ()):
        if not isinstance(ds, Mapping) or not isinstance(ds.get("alias"), str):
            continue
        alias = ds["alias"]
        if alias not in public_tables:
            if active_policy.skip_unrepresented_datasets:
                if alias not in skipped:
                    skipped.append(alias)
                continue
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"Dataset {alias!r} has no represented public Parquet table.",
            )
        _, public_cols = public_tables[alias]
        explicit_for_alias = normalized_explicit.get(alias)
        if explicit_for_alias == ("olap_only",):
            pk: tuple[str, ...] = ()
        else:
            pk = RowKeyCodec.resolve_primary_key(catalog, alias, public_cols)
        lookups = RowKeyCodec.resolve_lookup_keys(
            catalog,
            alias,
            public_cols,
            descriptor=resolved,
            strict=False,
        )
        est = counts.get(alias)
        over_cap = est is not None and est > active_policy.edge_cap and alias not in opt_in
        in_deg = in_degrees.get(alias, 0)
        conduit_threshold = conduit_threshold_for(
            alias, active_policy.conduit_in_rel_threshold, named, thresholds, conduit_opt_out,
        )
        is_conduit = conduit_threshold is not None and in_deg >= conduit_threshold

        reasons: list[str] = []
        if explicit_for_alias is not None:
            planes = list(explicit_for_alias)
            reasons.append("explicit policy")
            if over_cap and "csr_graph" in planes:
                planes = [p for p in planes if p != "csr_graph"]
                if "olap_only" not in planes:
                    planes.append("olap_only")
                reasons.append(f"edge count {est} exceeds edge_cap {active_policy.edge_cap}")
        else:
            planes = []
            if pk and (not search_datasets or alias in search_datasets or alias in aliases):
                planes.append("search_bundle")
                reasons.append("keyed search table")
            if lookups:
                planes.append("exact_key")
                reasons.append("lookup-keys declared")
            if alias in graph_participants:
                if over_cap:
                    planes.append("olap_only")
                    reasons.append(f"edge count {est} exceeds edge_cap {active_policy.edge_cap}")
                elif is_conduit and active_policy.conduit_mode == "exclude_from_graph":
                    planes.append("olap_only")
                    reasons.append(f"conduit target in-degree {in_deg} >= threshold {conduit_threshold}")
                else:
                    planes.append("csr_graph")
                    reasons.append("graph relationship participant")
            if not planes:
                planes.append("olap_only")
                reasons.append("no index plane declared")

        if "csr_graph" in planes and (alias in excluded or "olap_only" in planes):
            planes.remove("csr_graph")
            if not planes:
                planes.append("olap_only")
            reasons.append("excluded from graph by policy")

        if is_conduit:
            if active_policy.conduit_mode == "fsgx_conduit" and "csr_graph" in planes:
                reasons.append(f"conduit hub (in-degree {in_deg} >= threshold {conduit_threshold})")
            conduit_datasets.append(alias)

        final_planes = _validate_planes(planes, alias)
        if final_planes == ("olap_only",):
            olap_only.append(alias)
        routes.append(
            TableRoute(
                dataset=alias,
                planes=final_planes,
                reason="; ".join(reasons),
                estimated_edges=est,
                key_columns=pk,
                lookup_indexes=lookups,
                layer=resolved.layers.get(alias),
                is_conduit=is_conduit,
            )
        )

    return RoutingPlan(
        catalog_id=str(catalog.get("id", "")),
        descriptor=resolved,
        routes=tuple(routes),
        skipped_unrepresented=tuple(skipped),
        olap_only_tables=tuple(olap_only),
        conduit_datasets=tuple(conduit_datasets),
    )
