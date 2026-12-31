"""Engine-agnostic DI ports, records, and key-encoding helpers for v2 search, exact-key, and graph indexes."""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
import datetime
from hashlib import sha256
from importlib import import_module
from importlib.metadata import entry_points
from pathlib import Path
import re
import unicodedata
from typing import Any, Protocol, runtime_checkable

from .documents import CodedError

LEGACY_ROW_SEARCH_SCHEMA = "ddk-row-search-v1"
V2_MANIFEST_SCHEMA = "ddk-search-graph-v2"
V1_GRAPH_OFFER_SCHEMA = "ddk-graph-index-v1"
INDEX_OFFERS_EXT = "urn:ddk:catalog:index-offers"

PLANES = ("search_bundle", "exact_key", "csr_graph", "olap_only")
KEY_ENCODINGS = ("raw", "at", "hex", "colon")
CARDINALITIES = ("one-to-one", "one-to-many", "partial", "many-to-many")
GRAPH_WIRE_DIRECTIONS = ("out", "in", "both")
GRAPH_DIRECTION_TO_DDK: dict[str, str] = {"out": "forward", "in": "reverse", "both": "both"}
OPEN_ENDED_BINARY_SENTINEL = 65535
EXACT_KEY_SHARD_HASH = "sha256_be_u32_mod"
COMPACT_SHARD_HASH = "sha256_compact_be_u32_mod"
EXACT_KEY_SHARD_HASHES = (EXACT_KEY_SHARD_HASH, COMPACT_SHARD_HASH)
MANIFEST_REVALIDATION_TTL_MS = 30_000
MANIFEST_CACHE_CONTROL = "no-store"
MAX_ROW_SEARCH_TABLES_PER_QUERY = 24
WORKER_MAX_SINGLE_TABLE_SUBREQUESTS = 45
WORKER_MAX_SUBREQUESTS = WORKER_MAX_SINGLE_TABLE_SUBREQUESTS
WORKER_MAX_FANOUT_SUBREQUESTS = 180
ENTRY_POINT_GROUP = "ddk.index_engines"


def validate_subrequest_budgets(single_table: int, fanout: int) -> tuple[int, int]:
    """Validate single-table (Workers Free-safe, <= 45) and fanout (Workers Paid, <= 180) subrequest caps."""
    if type(single_table) is not int or not (1 <= single_table <= WORKER_MAX_SINGLE_TABLE_SUBREQUESTS):
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"Single-table subrequest budget must be an integer between 1 and "
            f"{WORKER_MAX_SINGLE_TABLE_SUBREQUESTS} (got {single_table!r}).",
        )
    if type(fanout) is not int or not (single_table <= fanout <= WORKER_MAX_FANOUT_SUBREQUESTS):
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"Fanout subrequest budget must be an integer between {single_table} and "
            f"{WORKER_MAX_FANOUT_SUBREQUESTS} (got {fanout!r}).",
        )
    return single_table, fanout

SEARCH_PACKER_RETURN_KEYS = (
    "engine_id",
    "manifest_file",
    "files",
    "rows",
    "pinned_meta_bytes",
    "total_bytes",
)
EXACT_KEY_PACKER_RETURN_KEYS = (
    "engine_id",
    "manifest_file",
    "files",
    "rows",
    "pinned_meta_bytes",
    "total_bytes",
)
GRAPH_PACKER_RETURN_KEYS = (
    "engine_id",
    "manifest_file",
    "files",
    "nodes",
    "edges",
    "pinned_dir_bytes",
    "pinned_node_key_meta_bytes",
    "total_bytes",
)


@dataclass(frozen=True)
class SearchTableSpec:
    """Declarative specification for one Plane 1 searchable table."""

    catalog_id: str
    dataset: str
    dataset_id: str
    version_id: str
    key: tuple[str, ...]
    title: str
    text: tuple[str, ...]
    date: str | None = None
    link: str | None = None
    facets: tuple[str, ...] = ()
    metadata_fields: tuple[str, ...] = ()
    suggest_filters: Mapping[str, tuple[str, ...]] = field(default_factory=dict)
    vector_space: Mapping[str, Any] | None = None
    live: bool = False
    group_by: str | None = None
    identifiers: tuple[str, ...] = ()


@dataclass(frozen=True)
class SearchRowRecord:
    """One normalized row streamed into a ``SearchIndexPackerPort``."""

    key: tuple[str | int, ...]
    title: str
    text: str
    date: str = ""
    link: str = ""
    spellings: str = ""
    long: bool = False
    facets: Mapping[str, str | int | bool | None] = field(default_factory=dict)
    metadata: Mapping[str, Any] = field(default_factory=dict)
    vector: bytes | None = None
    vector_space: Mapping[str, Any] | None = None
    suggest_filters: Mapping[str, tuple[str, ...]] = field(default_factory=dict)
    group_key: str | int | None = None
    identifiers: tuple[str, ...] = ()


@dataclass(frozen=True)
class LookupIndexSpec:
    """One secondary or alias exact-key lookup index definition."""

    name: str
    fields: tuple[str, ...]
    key_encoding: str = "raw"
    cardinality: str = "one-to-many"


@dataclass(frozen=True)
class ExactKeyTableSpec:
    """Declarative specification for one Plane 2 exact-key resolution table."""

    catalog_id: str
    dataset: str
    dataset_id: str
    version_id: str
    lookup_indexes: tuple[LookupIndexSpec, ...]
    key: tuple[str, ...] = ()
    hash_shard_count: int = 1
    shard_hash_algorithm: str = EXACT_KEY_SHARD_HASH
    status_field: str | None = None
    successor_field: str | None = None
    payload_fields: tuple[str, ...] = ()
    live: bool = False


@dataclass(frozen=True)
class ExactKeyRecord:
    """One normalized record streamed into an ``ExactKeyPackerPort``."""

    primary_key: tuple[str | int, ...] | None
    lookup_values: Mapping[str, tuple[str | int, ...]]
    payload: Mapping[str, Any]
    status: str | None = None
    successor_key: tuple[str | int, ...] | None = None


@dataclass(frozen=True)
class GraphNodeTableSpec:
    """Node table descriptor for Plane 3 graph indexing."""

    node_index: int
    external: bool
    dataset: str
    key_columns: tuple[str, ...]
    catalog: str | None = None
    dataset_id: str | None = None
    version_id: str | None = None
    live: bool = False
    label: str | None = None


@dataclass(frozen=True, slots=True)
class GraphNodeRecord:
    """One DDK-assigned dense ``u32`` node streamed into a ``GraphIndexPackerPort``."""

    node_id: int
    node_index: int
    key: tuple[str | int, ...]
    external: bool = False
    external_catalog: str | None = None
    hub_class: int | None = None
    label: str | None = None


@dataclass(frozen=True)
class GraphEdgeSpec:
    """Edge-type descriptor for Plane 3 graph indexing."""

    edge_type_id: int
    edge_id: str
    origin: str
    source_node: int
    target_node: int
    source_fields: tuple[str, ...]
    target_fields: tuple[str, ...]
    nulls: str = "skip"
    source_when: Mapping[str, Any] | None = None
    target_when: Mapping[str, Any] | None = None
    cross_catalog_stub: bool = False
    source_each: bool = False
    target_each: bool = False


@dataclass(frozen=True)
class GraphEdgeStreamItem:
    """One directed typed edge streamed into a ``GraphIndexPackerPort``."""

    edge_type_id: int
    src_node_id: int
    dst_node_id: int
    current: bool = True
    asserted: bool = True
    conflict: bool = False
    quarantined: bool = False
    start_year: int = 0
    end_year: int | None = None
    weight: float = 1.0
    conduit_flags: int | None = None
    sentinel_code: int | None = None
    fsgx_weight: float | None = None


@runtime_checkable
class SearchIndexPackerPort(Protocol):
    """Port for packing one searchable table into immutable range-readable files."""

    engine_id: str
    capabilities: tuple[str, ...]

    def pack_table(
        self,
        spec: SearchTableSpec,
        rows: Iterable[SearchRowRecord],
        output_dir: Path,
    ) -> Mapping[str, Any]: ...


@runtime_checkable
class ExactKeyPackerPort(Protocol):
    """Port for packing one exact-key table (or hash shard) into immutable range-readable files."""

    engine_id: str
    capabilities: tuple[str, ...]

    def pack_exact_keys(
        self,
        spec: ExactKeyTableSpec,
        records: Iterable[ExactKeyRecord],
        output_dir: Path,
    ) -> Mapping[str, Any]: ...


@runtime_checkable
class GraphIndexPackerPort(Protocol):
    """Port for packing a catalog graph with DDK-assigned dense ``u32`` node IDs."""

    engine_id: str
    capabilities: tuple[str, ...]

    def pack_graph(
        self,
        catalog_id: str,
        node_tables: Sequence[GraphNodeTableSpec],
        nodes: Iterable[GraphNodeRecord],
        edge_specs: Sequence[GraphEdgeSpec],
        edges: Iterable[GraphEdgeStreamItem],
        output_dir: Path,
    ) -> Mapping[str, Any]: ...


def _exact_component_text(value: Any) -> str:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    if isinstance(value, datetime.datetime):
        return value.isoformat()
    if isinstance(value, datetime.date):
        return value.isoformat()
    if type(value) is bool:
        raise CodedError("CATALOG-EXACT-KEY", "Boolean values cannot be used as exact keys. Choose another column.")
    if type(value) is int:
        return str(value)
    if isinstance(value, str):
        return value
    raise CodedError(
        "CATALOG-EXACT-KEY",
        f"Exact keys must be text, whole numbers, dates, or bytes (got {type(value).__name__}).",
    )


def canonical_encode_key(values: Sequence[Any], encoding: str = "raw") -> str:
    """Encode a single or composite key deterministically without float precision loss."""
    if encoding not in KEY_ENCODINGS:
        raise CodedError(
            "CATALOG-EXACT-KEY",
            f"Unsupported key encoding {encoding!r}; expected one of {', '.join(KEY_ENCODINGS)}.",
        )
    if isinstance(values, (str, bytes, bytearray, memoryview)) or not isinstance(values, Sequence):
        raise CodedError("CATALOG-EXACT-KEY", "Expected a sequence of key component values.")
    if not values:
        raise CodedError("CATALOG-EXACT-KEY", "Exact key encoding requires at least one component value.")
    parts = [_exact_component_text(value) for value in values]
    if encoding == "raw":
        if len(parts) != 1:
            raise CodedError("CATALOG-EXACT-KEY", "Encoding 'raw' supports single-column keys only; use 'colon' or 'at'.")
        return parts[0]
    if encoding == "hex":
        if len(parts) != 1:
            raise CodedError("CATALOG-EXACT-KEY", "Encoding 'hex' supports single-column keys only; use 'colon' or 'at'.")
        first = values[0]
        if isinstance(first, (bytes, bytearray, memoryview)):
            return bytes(first).hex()
        return parts[0].encode("utf-8").hex()
    delimiter = "@" if encoding == "at" else ":"
    if len(parts) > 1 and any(delimiter in part for part in parts):
        raise CodedError(
            "CATALOG-EXACT-KEY",
            f"Composite key component contains delimiter {delimiter!r} under encoding {encoding!r}; choose another encoding.",
        )
    return delimiter.join(parts)


def exact_key_shard_id(canonical_key: str, shard_count: int, algorithm: str = EXACT_KEY_SHARD_HASH) -> int:
    """Route on the original key or its folded Unicode alphanumerics. Keep the stored key intact."""
    if not isinstance(canonical_key, str):
        raise CodedError("CATALOG-EXACT-KEY", "canonical_key must be a string.")
    if type(shard_count) is not int or shard_count < 1:
        raise CodedError("CATALOG-EXACT-KEY", "hash_shard_count must be a positive integer.")
    if algorithm not in EXACT_KEY_SHARD_HASHES:
        raise CodedError("CATALOG-EXACT-KEY", f"Unsupported shardHashAlgorithm {algorithm!r}.")
    if algorithm == COMPACT_SHARD_HASH:
        folded = unicodedata.normalize("NFKC", canonical_key).casefold()
        canonical_key = re.sub(r"[\W_]+", "", folded, flags=re.UNICODE)
    digest = sha256(canonical_key.encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % shard_count


def _is_engine_object(candidate: Any) -> bool:
    if isinstance(candidate, type):
        return False
    if isinstance(candidate, (SearchIndexPackerPort, ExactKeyPackerPort, GraphIndexPackerPort)):
        return True
    if callable(getattr(candidate, "pack", None)):
        return True
    return False


def load_index_engine(name: str) -> Any:
    """Load an index engine from ``ddk.index_engines`` entry points or a Python module path.

    Supports v2 packer objects (implementing any combination of ``SearchIndexPackerPort``,
    ``ExactKeyPackerPort``, and ``GraphIndexPackerPort``) as well as legacy modules exposing
    ``pack(documents, folder)``.
    """
    if not isinstance(name, str) or not name.strip():
        raise CodedError("DDK-INDEX-ENGINE", "Supply a non-empty index engine entry-point or module name.")
    target = name.strip()
    matches = list(entry_points(group=ENTRY_POINT_GROUP, name=target))
    if len(matches) > 1:
        raise CodedError(
            "DDK-INDEX-ENGINE",
            f"Multiple {ENTRY_POINT_GROUP} entry points match {target!r}. Specify a unique module path.",
        )
    loaded: Any
    if matches:
        try:
            loaded = matches[0].load()
        except Exception as exc:
            raise CodedError(
                "DDK-INDEX-ENGINE",
                f"Index engine entry point {target!r} failed to load: {exc}.",
            ) from exc
    else:
        try:
            loaded = import_module(target)
        except ImportError as exc:
            raise CodedError(
                "DDK-INDEX-ENGINE",
                f"The index engine {target} could not be loaded: {exc}. "
                "Put its folder on PYTHONPATH or register a ddk.index_engines entry point.",
            ) from exc

    if _is_engine_object(loaded):
        return loaded
    for factory_name in ("create_engine", "get_engine", "engine"):
        attr = getattr(loaded, factory_name, None)
        if attr is None:
            continue
        try:
            candidate = attr() if (callable(attr) and not _is_engine_object(attr)) else attr
        except Exception as exc:
            raise CodedError(
                "DDK-INDEX-ENGINE",
                f"Index engine {target!r} factory {factory_name!r} failed: {exc}.",
            ) from exc
        if _is_engine_object(candidate):
            return candidate
    if callable(loaded):
        try:
            candidate = loaded()
        except Exception as exc:
            raise CodedError(
                "DDK-INDEX-ENGINE",
                f"Index engine {target!r} failed to instantiate: {exc}.",
            ) from exc
        if _is_engine_object(candidate):
            return candidate
    raise CodedError(
        "DDK-INDEX-ENGINE",
        f"{target} does not implement a DDK index packer port or legacy pack(documents, folder).",
    )
