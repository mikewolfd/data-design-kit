"""Reusable local-preflight, remote object verification, and public-projection helpers
for external catalog descriptors consumed by ``ddk publish-external``.

All remote HTTP verification uses Python stdlib (``http.client`` + ``threading`` +
``hashlib``) with zero external HTTP client dependencies, explicit ``User-Agent`` and
``Accept-Encoding: identity`` headers, bounded connect/read timeouts, exponential-backoff
retries on transient ``429``/``5xx``/transport failures, strong ETag normalization, and
semaphore-gated ``If-Match`` streamed SHA-256 readback with immediate overflow abort for
multipart R2/S3 ETags.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from copy import deepcopy
from dataclasses import dataclass, field
import hashlib
import http.client
import json
import math
from pathlib import Path, PurePosixPath
import re
import ssl
import threading
import time
from types import MappingProxyType
from typing import Any
from urllib.parse import urlsplit

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from .catalog_access import DEFAULT_HTTP_USER_AGENT, CatalogError


DEFAULT_HASH_CHUNK_BYTES = 1024 * 1024
DEFAULT_CONNECT_TIMEOUT = 10.0
DEFAULT_READ_TIMEOUT = 60.0
DEFAULT_MAX_ATTEMPTS = 3
DEFAULT_RETRY_BACKOFF_SECONDS = 0.5
DEFAULT_MULTIPART_CONCURRENCY = 2
DEFAULT_COVERAGE_BATCH_ROWS = 65536

RETRYABLE_HTTP_STATUS_CODES: frozenset[int] = frozenset({429, 500, 502, 503, 504})
_REDIRECT_STATUS_CODES: frozenset[int] = frozenset({301, 302, 303, 307, 308})
_VALID_VISIBILITIES: frozenset[str] = frozenset({"public", "internal"})

_SINGLE_PART_ETAG_RE = re.compile(r"^[0-9a-f]{32}$")
_MULTIPART_ETAG_RE = re.compile(r"^[0-9a-f]{32}-[1-9]\d*$")
_ETAG_TOKEN_RE = re.compile(r"^[\x21\x23-\x7e\x80-\xff]+$")
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_MD5_HEX_RE = re.compile(r"^[0-9a-f]{32}$")
_URL_UNSAFE_RE = re.compile(r"[\s\\\x00-\x1f\x7f]")
_YEAR4_RE = re.compile(r"(?<![0-9])(1[789]\d{2}|20\d{2}|2100)(?![0-9])")

DEFAULT_YEAR_COLUMNS: tuple[str, ...] = (
    "Year",
    "election_year",
    "year",
    "tax_year",
    "determination_year",
    "cycle",
    "term",
    "bef_release_year",
    "fiscal_year",
    "cvap_vintage",
    "cvap_5yr_vintage",
)
DEFAULT_DATE_COLUMNS: tuple[str, ...] = (
    "declaration_date",
    "election_date",
    "effective_date",
    "snapshot_t0_date",
    "snapshot_t1_date",
    "observation_date",
)
DEFAULT_STATE_COLUMNS: tuple[str, ...] = (
    "State_Abbr",
    "state_abbr",
    "state_po",
    "state",
    "recipient_state",
    "processing_facility_state",
    "primary_processing_facility_state",
    "ST",
    "state_fips",
    "state_name",
)

_STATE_NAMES: Mapping[str, str] = MappingProxyType(
    {
        "AL": "Alabama",
        "AK": "Alaska",
        "AZ": "Arizona",
        "AR": "Arkansas",
        "CA": "California",
        "CO": "Colorado",
        "CT": "Connecticut",
        "DE": "Delaware",
        "DC": "District of Columbia",
        "FL": "Florida",
        "GA": "Georgia",
        "HI": "Hawaii",
        "ID": "Idaho",
        "IL": "Illinois",
        "IN": "Indiana",
        "IA": "Iowa",
        "KS": "Kansas",
        "KY": "Kentucky",
        "LA": "Louisiana",
        "ME": "Maine",
        "MD": "Maryland",
        "MA": "Massachusetts",
        "MI": "Michigan",
        "MN": "Minnesota",
        "MS": "Mississippi",
        "MO": "Missouri",
        "MT": "Montana",
        "NE": "Nebraska",
        "NV": "Nevada",
        "NH": "New Hampshire",
        "NJ": "New Jersey",
        "NM": "New Mexico",
        "NY": "New York",
        "NC": "North Carolina",
        "ND": "North Dakota",
        "OH": "Ohio",
        "OK": "Oklahoma",
        "OR": "Oregon",
        "PA": "Pennsylvania",
        "RI": "Rhode Island",
        "SC": "South Carolina",
        "SD": "South Dakota",
        "TN": "Tennessee",
        "TX": "Texas",
        "UT": "Utah",
        "VT": "Vermont",
        "VA": "Virginia",
        "WA": "Washington",
        "WV": "West Virginia",
        "WI": "Wisconsin",
        "WY": "Wyoming",
        "AS": "American Samoa",
        "GU": "Guam",
        "MP": "Northern Mariana Islands",
        "PR": "Puerto Rico",
        "VI": "U.S. Virgin Islands",
    }
)
_FIPS2_TO_STATE: Mapping[str, str] = MappingProxyType(
    {
        "01": "AL",
        "02": "AK",
        "04": "AZ",
        "05": "AR",
        "06": "CA",
        "08": "CO",
        "09": "CT",
        "10": "DE",
        "11": "DC",
        "12": "FL",
        "13": "GA",
        "15": "HI",
        "16": "ID",
        "17": "IL",
        "18": "IN",
        "19": "IA",
        "20": "KS",
        "21": "KY",
        "22": "LA",
        "23": "ME",
        "24": "MD",
        "25": "MA",
        "26": "MI",
        "27": "MN",
        "28": "MS",
        "29": "MO",
        "30": "MT",
        "31": "NE",
        "32": "NV",
        "33": "NH",
        "34": "NJ",
        "35": "NM",
        "36": "NY",
        "37": "NC",
        "38": "ND",
        "39": "OH",
        "40": "OK",
        "41": "OR",
        "42": "PA",
        "44": "RI",
        "45": "SC",
        "46": "SD",
        "47": "TN",
        "48": "TX",
        "49": "UT",
        "50": "VT",
        "51": "VA",
        "53": "WA",
        "54": "WV",
        "55": "WI",
        "56": "WY",
        "60": "AS",
        "66": "GU",
        "69": "MP",
        "72": "PR",
        "78": "VI",
    }
)
_STATE_NAME_TO_ABBR: Mapping[str, str] = MappingProxyType(
    {name.lower(): abbr for abbr, name in _STATE_NAMES.items()}
)
_FIPS_STATE_COLUMNS: frozenset[str] = frozenset({"st", "state_fips", "statefp"})
_NAME_STATE_COLUMNS: frozenset[str] = frozenset({"state_name", "statename"})


class RemoteTransportError(OSError):
    """Transport-layer error raised by a remote HTTP client/request callback."""


class _VerificationCancelled(Exception):
    """Internal signal used to wind down sibling workers after first failure."""


@dataclass
class RemoteHttpResponse:
    """Minimal streaming HTTP response used by stdlib transport and offline test doubles."""

    status_code: int
    headers: Mapping[str, Any]
    body_iter: Iterator[bytes] | None = None
    close_fn: Callable[[], None] | None = None
    _closed: bool = field(default=False, init=False, repr=False)

    def iter_raw(self, chunk_size: int = DEFAULT_HASH_CHUNK_BYTES) -> Iterator[bytes]:
        del chunk_size
        if self.body_iter is None:
            return iter(())
        return self.body_iter

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        close_gen = getattr(self.body_iter, "close", None)
        if callable(close_gen):
            try:
                close_gen()
            except Exception:
                pass
        if self.close_fn is not None:
            self.close_fn()

    def __enter__(self) -> RemoteHttpResponse:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()


RequestFn = Callable[[str, str, Mapping[str, str]], RemoteHttpResponse]


@dataclass(frozen=True)
class PreflightFileSpec:
    """Verified local Parquet member produced by :func:`preflight_local_catalog`."""

    table_alias: str
    table_name: str
    parquet_rel_path: str
    local_path: Path
    size: int
    sha256: str
    md5: str
    row_count: int
    partition_values: Mapping[str, str]
    mapped_partition_values: Mapping[str, str]
    manifest_entry: Mapping[str, Any]


@dataclass(frozen=True)
class PublicLineageProjection:
    """Contracted public derivations and propagated external upstreams."""

    derivations: tuple[dict[str, str], ...]
    propagated_external: Mapping[str, tuple[tuple[str, str, str], ...]]
    direct_external: Mapping[str, tuple[tuple[str, str], ...]]


@dataclass(frozen=True)
class LocalPreflightResult:
    """Complete pre-HTTP local verification summary for an external catalog."""

    manifest: Mapping[str, Any]
    manifest_sha256: str
    project: Mapping[str, Any]
    lineage: Mapping[str, Any] | None
    products: Mapping[str, dict[str, Any]] | None
    legacy_product: dict[str, Any] | None
    entries_by_contract_path: Mapping[str, Mapping[str, Any]]
    contracts_by_path: Mapping[str, dict[str, Any]]
    datasets: Mapping[str, Mapping[str, Any]]
    selected_aliases: frozenset[str]
    hidden_aliases: frozenset[str]
    files: tuple[PreflightFileSpec, ...]
    partition_keys_by_alias: Mapping[str, tuple[str, ...]]
    derivations: tuple[dict[str, str], ...]
    propagated_external: Mapping[str, tuple[tuple[str, str, str], ...]]


@dataclass(frozen=True)
class ResolvedUrlOverride:
    """Validated remote address override for one ``parquet_rel_path``."""

    rel_path: str
    remote_key: str
    url: str | None
    explicit_url: str | None


@dataclass(frozen=True)
class RemoteObjectCheck:
    """Expected local invariants to verify against a public remote Parquet object."""

    rel_path: str
    url: str
    remote_key: str
    expected_size: int
    expected_sha256: str
    expected_md5: str | None = None
    explicit_url: str | None = None


@dataclass(frozen=True)
class RemoteVerificationResult:
    """Verified public identity of one remote Parquet object."""

    rel_path: str
    url: str
    remote_key: str
    size: int
    sha256: str
    etag: str
    verification_method: str
    explicit_url: str | None = None


@dataclass(frozen=True)
class ParquetCoverage:
    """Observed temporal and state coverage extracted from Parquet metadata/columns."""

    min_year: int | None
    max_year: int | None
    states: frozenset[str]
    columns: frozenset[str]
    files_scanned: int
    used_row_group_stats: bool

    @property
    def year_bounds(self) -> tuple[int, int] | None:
        if self.min_year is None or self.max_year is None:
            return None
        return (self.min_year, self.max_year)


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _preflight_error(message: str) -> CatalogError:
    return CatalogError("CATALOG-PREFLIGHT", message)


def _validate_http_url(
    url: str,
    *,
    allow_insecure_http: bool = False,
    allow_query: bool = False,
) -> str:
    from .publication import _validate_external_http_url

    return _validate_external_http_url(
        url,
        allow_insecure_http=allow_insecure_http,
        allow_query=allow_query,
    )


def _validate_rel_path(
    raw_path: Any,
    *,
    root_dir: Path | None = None,
    label: str = "relative path",
) -> str:
    """Validate a clean POSIX relative path, rejecting traversals, absolutes, and escapes."""
    if not isinstance(raw_path, str) or not raw_path:
        raise _preflight_error(f"{label} must be a non-empty string, got {raw_path!r}.")
    if _URL_UNSAFE_RE.search(raw_path):
        raise _preflight_error(
            f"{label} contains unsafe whitespace, control, or backslash characters: {raw_path!r}."
        )
    if raw_path.startswith("/") or raw_path.endswith("/"):
        raise _preflight_error(f"{label} must be a clean relative path without leading/trailing '/': {raw_path!r}.")
    if "://" in raw_path or "?" in raw_path or "#" in raw_path:
        raise _preflight_error(f"{label} must not contain URL scheme, query, or fragment: {raw_path!r}.")
    parts = raw_path.split("/")
    if not parts or any(part in {"", ".", ".."} for part in parts):
        raise _preflight_error(f"{label} contains disallowed path traversal or empty segment: {raw_path!r}.")
    if ":" in parts[0]:
        raise _preflight_error(f"{label} must not contain drive or scheme prefix: {raw_path!r}.")
    if PurePosixPath(raw_path).is_absolute():
        raise _preflight_error(f"{label} must not be absolute: {raw_path!r}.")
    if root_dir is not None:
        resolved_root = root_dir.resolve()
        candidate = (resolved_root / raw_path).resolve()
        if not candidate.is_relative_to(resolved_root):
            raise _preflight_error(f"{label} escapes root directory: {raw_path!r}.")
    return raw_path


def _read_json_object(path: Path, *, label: str) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise _preflight_error(f"Failed to read JSON {label}: {exc}") from exc
    if not isinstance(raw, dict):
        raise _preflight_error(f"{label} must be a JSON object.")
    return raw


def canonical_json_sha256(doc: Mapping[str, Any]) -> str:
    """Return canonical formatted JSON SHA-256 hex digest for a contract or metadata dict."""
    payload = json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def file_sha256(path: Path, *, chunk_size: int = DEFAULT_HASH_CHUNK_BYTES) -> str:
    """Return lowercase SHA-256 hex digest of a local file via chunked streaming reads."""
    sha = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(chunk_size):
            sha.update(chunk)
    return sha.hexdigest()


def stream_hash_file(
    path: Path,
    *,
    chunk_size: int = DEFAULT_HASH_CHUNK_BYTES,
) -> tuple[int, str, str]:
    """Return ``(size_bytes, sha256_hex, md5_hex)`` via chunked reads."""
    sha = hashlib.sha256()
    md5 = hashlib.md5(usedforsecurity=False)
    size = 0
    with path.open("rb") as fh:
        while chunk := fh.read(chunk_size):
            size += len(chunk)
            sha.update(chunk)
            md5.update(chunk)
    return size, sha.hexdigest(), md5.hexdigest()


def parse_hive_partition_values(rel_path: str | Path) -> dict[str, str]:
    """Parse Hive ``key=value`` partition labels from directory segments and/or file stem.

    Supports both directory-style partitions (``tables/t/year=2024/state=CA/part.parquet``)
    and file-stem partitions (``tables/t/state=CA.parquet``). Rejects malformed ``key=`` or
    ``=value`` labels and duplicate partition keys within the same path.
    """
    posix = rel_path.as_posix() if isinstance(rel_path, Path) else str(rel_path)
    _validate_rel_path(posix, label="parquet_rel_path")
    parts = posix.split("/")
    labels: dict[str, str] = {}

    def _record(token: str) -> None:
        key, sep, value = token.partition("=")
        if not sep:
            return
        if not key or not value or "=" in value:
            raise _preflight_error(
                f"Malformed Hive partition segment {token!r} in parquet_rel_path {posix!r}."
            )
        if key in labels:
            raise _preflight_error(
                f"Duplicate Hive partition key {key!r} in parquet_rel_path {posix!r}."
            )
        labels[key] = value

    for segment in parts[:-1]:
        if "=" in segment:
            _record(segment)
    stem = PurePosixPath(parts[-1]).stem
    if "=" in stem:
        _record(stem)
    return labels


def _header_get_all(headers: Any, name: str) -> list[str]:
    """Return all values for ``name`` from an HTTPMessage or case-insensitive Mapping."""
    if headers is None:
        return []
    get_all = getattr(headers, "get_all", None)
    if callable(get_all):
        vals = get_all(name)
        return [str(v) for v in vals] if vals else []
    target = name.lower()
    if isinstance(headers, Mapping):
        found: list[str] = []
        for k, v in headers.items():
            if isinstance(k, str) and k.lower() == target:
                if isinstance(v, (list, tuple)):
                    found.extend(str(item) for item in v)
                elif v is not None:
                    found.append(str(v))
        return found
    val = headers.get(name) if hasattr(headers, "get") else None
    return [str(val)] if val is not None else []


def _check_identity_content_encoding(headers: Any, *, label: str) -> None:
    """Fail closed if any ``Content-Encoding`` header specifies a non-identity encoding."""
    raw_values = _header_get_all(headers, "Content-Encoding")
    for raw in raw_values:
        for token in raw.split(","):
            clean = token.strip()
            if clean and clean.lower() != "identity":
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"{label} returned non-identity Content-Encoding {raw!r}; expected 'identity'.",
                )


def _parse_single_content_length(
    headers: Any,
    *,
    label: str,
    required: bool,
) -> int | None:
    values = _header_get_all(headers, "Content-Length")
    if not values:
        if required:
            raise CatalogError(
                "CATALOG-REMOTE-INTEGRITY",
                f"{label} missing Content-Length header.",
            )
        return None
    if len(values) > 1:
        raise CatalogError(
            "CATALOG-REMOTE-INTEGRITY",
            f"{label} returned duplicate Content-Length headers: {values!r}.",
        )
    cl_str = values[0].strip()
    if not cl_str or not cl_str.isascii() or not cl_str.isdigit():
        raise CatalogError(
            "CATALOG-REMOTE-INTEGRITY",
            f"{label} returned invalid Content-Length {values[0]!r}.",
        )
    return int(cl_str)


def _parse_single_etag(headers: Any, *, label: str) -> str | None:
    values = _header_get_all(headers, "ETag")
    if not values:
        return None
    if len(values) > 1:
        raise CatalogError(
            "CATALOG-REMOTE-INTEGRITY",
            f"{label} returned duplicate ETag headers: {values!r}.",
        )
    return values[0]


# ---------------------------------------------------------------------------
# 1. Tarjan SCC & Public Lineage Projection
# ---------------------------------------------------------------------------


def assert_dag_tarjan(
    nodes: Collection[str],
    edges: Iterable[tuple[str, str]],
) -> None:
    """Fail closed if any edge has a dangling endpoint, self-loop, or Tarjan SCC cycle."""
    valid_nodes = frozenset(nodes)
    adj: dict[str, list[str]] = {}
    unique_edges = sorted({(u, v) for u, v in edges})
    for u, v in unique_edges:
        if u not in valid_nodes or v not in valid_nodes:
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"Lineage edge {u!r} -> {v!r} references node outside catalog surface.",
            )
        if u == v:
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"Lineage self-loop detected on dataset {u!r}.",
            )
        adj.setdefault(u, []).append(v)

    index_counter = 0
    indices: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()

    for root in sorted(adj):
        if root in indices:
            continue
        call_stack: list[tuple[str, int]] = [(root, 0)]
        indices[root] = lowlink[root] = index_counter
        index_counter += 1
        stack.append(root)
        on_stack.add(root)

        while call_stack:
            node, nxt_idx = call_stack[-1]
            neighbors = adj.get(node, ())
            if nxt_idx < len(neighbors):
                call_stack[-1] = (node, nxt_idx + 1)
                w = neighbors[nxt_idx]
                if w not in indices:
                    indices[w] = lowlink[w] = index_counter
                    index_counter += 1
                    stack.append(w)
                    on_stack.add(w)
                    call_stack.append((w, 0))
                elif w in on_stack:
                    if indices[w] < lowlink[node]:
                        lowlink[node] = indices[w]
            else:
                call_stack.pop()
                if call_stack:
                    parent = call_stack[-1][0]
                    if lowlink[node] < lowlink[parent]:
                        lowlink[parent] = lowlink[node]
                if lowlink[node] == indices[node]:
                    scc: list[str] = []
                    while True:
                        member = stack.pop()
                        on_stack.remove(member)
                        scc.append(member)
                        if member == node:
                            break
                    if len(scc) > 1:
                        raise CatalogError(
                            "CATALOG-LINEAGE",
                            f"Lineage cycle detected (Tarjan SCC): {sorted(scc)}",
                        )


def _build_lineage_node_map(
    lineage_doc: Mapping[str, Any],
    public_set: frozenset[str],
    *,
    alias_by_id: Mapping[str, str] | None,
    all_aliases: Collection[str] | None,
) -> tuple[dict[str, str], frozenset[str]]:
    """Resolve ``dataset_id -> alias`` mapping and complete local node set for lineage validation."""
    if alias_by_id is not None:
        resolved_map = {str(k): str(v) for k, v in alias_by_id.items()}
        all_nodes = frozenset(resolved_map.values())
        if all_aliases is not None:
            extra = frozenset(str(a) for a in all_aliases)
            for a in extra:
                resolved_map.setdefault(a, a)
            all_nodes |= extra
        if not public_set <= all_nodes:
            missing = sorted(public_set - all_nodes)
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"public_aliases contains unknown dataset(s) not in lineage universe: {missing}.",
            )
        return resolved_map, all_nodes

    if all_aliases is not None:
        all_nodes = frozenset(str(a) for a in all_aliases)
        if not public_set <= all_nodes:
            missing = sorted(public_set - all_nodes)
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"public_aliases contains unknown dataset(s) not in all_aliases: {missing}.",
            )
        return {a: a for a in all_nodes}, all_nodes

    raw_nodes = lineage_doc.get("nodes")
    if raw_nodes is None:
        raw_nodes = lineage_doc.get("datasets")

    if raw_nodes is not None:
        resolved_map = {}
        if isinstance(raw_nodes, Mapping):
            for k, v in raw_nodes.items():
                if isinstance(v, str):
                    resolved_map[str(k)] = v
                elif isinstance(v, Mapping):
                    alias = str(v.get("alias") or v.get("table_name") or k)
                    ds_id = str(v.get("dataset_id") or v.get("id") or k)
                    resolved_map[ds_id] = alias
                    resolved_map.setdefault(str(k), alias)
        elif isinstance(raw_nodes, Sequence) and not isinstance(raw_nodes, (str, bytes)):
            for item in raw_nodes:
                if isinstance(item, str):
                    resolved_map[item] = item
                elif isinstance(item, Mapping):
                    ds_id = item.get("dataset_id") or item.get("id") or item.get("alias")
                    alias = item.get("alias") or item.get("table_name") or ds_id
                    if isinstance(ds_id, str) and isinstance(alias, str):
                        resolved_map[ds_id] = alias
        else:
            raise CatalogError("CATALOG-LINEAGE", "lineage_doc 'nodes'/'datasets' must be a sequence or mapping.")
        all_nodes = frozenset(resolved_map.values())
        if not public_set <= all_nodes:
            missing = sorted(public_set - all_nodes)
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"public_aliases contains dataset(s) missing from lineage nodes: {missing}.",
            )
        return resolved_map, all_nodes

    # Minimal fallback when only edges + public_aliases are supplied:
    # every declared edge target and every public alias is a known local node;
    # any local_dataset from_id outside that set is rejected as unknown.
    edges = lineage_doc.get("edges") or ()
    inferred_nodes: set[str] = set(public_set)
    for edge in edges:
        if isinstance(edge, Mapping):
            to_id = edge.get("to_dataset_id")
            if isinstance(to_id, str) and to_id:
                inferred_nodes.add(to_id)
    all_nodes = frozenset(inferred_nodes)
    return {a: a for a in all_nodes}, all_nodes


def project_public_lineage(
    lineage_doc: Mapping[str, Any],
    public_aliases: Collection[str],
    *,
    alias_by_id: Mapping[str, str] | None = None,
    all_aliases: Collection[str] | None = None,
) -> PublicLineageProjection:
    """Validate full pre-contraction lineage DAG via Tarjan SCC, then contract ``hidden+`` chains.

    - Runs :func:`assert_dag_tarjan` on the FULL pre-contraction local lineage graph,
      catching ``pub -> hidden+ -> pub`` cycles, hidden-only cycles, self-loops, unknown
      ``to_dataset_id``, and unknown ``local_dataset`` ``from_id``.
    - Transitively contracts ``u in public -> hidden+ -> v in public`` chains into direct
      public derivations (without duplicating already-direct ``u -> v`` edges or skipping
      across intermediate public datasets).
    - Propagates ``external_upstream`` references from hidden intermediates onto their
      immediately reachable public descendants, deduplicating against direct external
      references already declared on those public datasets.
    """
    if not isinstance(lineage_doc, Mapping):
        raise CatalogError("CATALOG-LINEAGE", "lineage_doc must be a mapping.")
    raw_edges = lineage_doc.get("edges")
    if raw_edges is None:
        raw_edges = ()
    if not isinstance(raw_edges, Sequence) or isinstance(raw_edges, (str, bytes)):
        raise CatalogError("CATALOG-LINEAGE", "lineage_doc['edges'] must be a sequence.")

    public_set = frozenset(str(a) for a in public_aliases)
    node_map, all_nodes = _build_lineage_node_map(
        lineage_doc,
        public_set,
        alias_by_id=alias_by_id,
        all_aliases=all_aliases,
    )
    hidden_set = all_nodes - public_set

    adj: dict[str, set[str]] = {}
    all_local_pairs: set[tuple[str, str]] = set()
    ext_by_alias: dict[str, set[tuple[str, str]]] = {}

    for idx, edge in enumerate(raw_edges):
        if not isinstance(edge, Mapping):
            raise CatalogError("CATALOG-LINEAGE", f"lineage.json edge #{idx} must be an object.")
        to_id = edge.get("to_dataset_id")
        if not isinstance(to_id, str) or to_id not in node_map:
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"lineage.json edge targets unknown dataset_id {to_id!r}.",
            )
        to_alias = node_map[to_id]
        kind = edge.get("from_kind")
        if kind == "local_dataset":
            from_id = edge.get("from_id")
            if not isinstance(from_id, str) or from_id not in node_map:
                raise CatalogError(
                    "CATALOG-LINEAGE",
                    f"lineage.json local_dataset edge has unknown from_id {from_id!r}.",
                )
            from_alias = node_map[from_id]
            adj.setdefault(from_alias, set()).add(to_alias)
            all_local_pairs.add((from_alias, to_alias))
        elif kind == "external_upstream":
            src = str(edge.get("from_id") or "").strip()
            orig = str(edge.get("from_origin") or "third_party").strip()
            if src:
                ext_by_alias.setdefault(to_alias, set()).add((src, orig))
        else:
            raise CatalogError(
                "CATALOG-LINEAGE",
                f"lineage.json edge #{idx} has unsupported from_kind {kind!r}.",
            )

    # 0. Pre-contraction Tarjan SCC on the FULL graph (public + hidden).
    assert_dag_tarjan(all_nodes, all_local_pairs)

    # 1. Direct public -> public edges.
    direct_pairs: set[tuple[str, str]] = {
        (u, v) for u in public_set for v in adj.get(u, ()) if v in public_set
    }

    # 2. Hidden-only reachability to immediately reachable public descendants.
    def _reachable_public_from_hidden(start_h: str) -> set[str]:
        visited_h: set[str] = {start_h}
        work: list[str] = [start_h]
        pub_targets: set[str] = set()
        while work:
            curr = work.pop()
            for nxt in adj.get(curr, ()):
                if nxt in public_set:
                    pub_targets.add(nxt)
                elif nxt in hidden_set and nxt not in visited_h:
                    visited_h.add(nxt)
                    work.append(nxt)
        return pub_targets

    r_pub_by_hidden = {h: _reachable_public_from_hidden(h) for h in hidden_set}

    # 3. Contract u in public -> h in hidden ->* h' -> v in public.
    contracted_pairs: set[tuple[str, str]] = set()
    for u in public_set:
        for h in adj.get(u, ()):
            if h in hidden_set:
                for v in r_pub_by_hidden[h]:
                    if (u, v) not in direct_pairs:
                        contracted_pairs.add((u, v))

    # 4. Propagate external_upstream from hidden intermediates to reachable public descendants.
    propagated_ext: dict[str, set[tuple[str, str, str]]] = {}
    for h in sorted(hidden_set):
        h_exts = ext_by_alias.get(h)
        if not h_exts:
            continue
        for v in r_pub_by_hidden[h]:
            existing = ext_by_alias.get(v, set())
            for src, orig in h_exts:
                if (src, orig) not in existing:
                    propagated_ext.setdefault(v, set()).add((src, orig, h))

    # 5. Post-contraction DAG verification on final public graph.
    final_pairs = direct_pairs | contracted_pairs
    assert_dag_tarjan(public_set, final_pairs)

    derivations = tuple({"upstream": u, "downstream": d} for u, d in sorted(final_pairs))
    propagated_sorted = MappingProxyType(
        {k: tuple(sorted(v)) for k, v in sorted(propagated_ext.items())}
    )
    direct_ext_sorted = MappingProxyType(
        {k: tuple(sorted(v)) for k, v in sorted(ext_by_alias.items()) if k in public_set}
    )
    return PublicLineageProjection(
        derivations=derivations,
        propagated_external=propagated_sorted,
        direct_external=direct_ext_sorted,
    )


# ---------------------------------------------------------------------------
# 2. Local Preflight (Before Any HTTP I/O)
# ---------------------------------------------------------------------------


def _filter_odps_product_ports(
    product_doc: Mapping[str, Any],
    selected_aliases: frozenset[str],
    *,
    hidden_aliases: frozenset[str],
    product_label: str,
) -> dict[str, Any]:
    """Filter ODPS inputPorts/outputPorts to the public surface; fail closed if empty."""
    out = deepcopy(dict(product_doc))

    def _keep_input_port(port: Any) -> bool:
        if not isinstance(port, Mapping):
            return False
        name = port.get("name")
        if name in selected_aliases:
            return True
        if name in hidden_aliases:
            return False
        # Pure external input port with no local contractId and not a hidden dataset.
        if "contractId" not in port and isinstance(name, str) and bool(name.strip()):
            return True
        return False

    def _keep_output_port(port: Any) -> bool:
        return isinstance(port, Mapping) and port.get("name") in selected_aliases

    in_ports = [p for p in (out.get("inputPorts") or ()) if _keep_input_port(p)]
    out_ports = [p for p in (out.get("outputPorts") or ()) if _keep_output_port(p)]
    if in_ports:
        out["inputPorts"] = in_ports
    else:
        out.pop("inputPorts", None)
    if out_ports:
        out["outputPorts"] = out_ports
    else:
        out.pop("outputPorts", None)
    if not in_ports and not out_ports:
        raise _preflight_error(
            f"ODPS product {product_label!r} has zero surviving ports after public projection."
        )
    return out


def _load_odps_products(
    odcs_root: Path,
    manifest: Mapping[str, Any],
    project: Mapping[str, Any],
) -> tuple[dict[str, dict[str, Any]] | None, dict[str, Any] | None]:
    """Load and verify multi-product or legacy single ODPS documents when present."""
    artifacts = project.get("artifacts") or {}
    product_artifacts = {
        alias: art
        for alias, art in sorted(artifacts.items())
        if isinstance(art, Mapping) and art.get("kind") == "product"
    }
    manifest_product_sha: dict[str, str] = {}
    raw_odps_products = manifest.get("odps_products")
    if raw_odps_products is not None:
        if not isinstance(raw_odps_products, list):
            raise _preflight_error("manifest.json 'odps_products' must be a list of objects.")
        for idx, item in enumerate(raw_odps_products):
            if not isinstance(item, Mapping):
                raise _preflight_error(f"manifest.json odps_products[{idx}] must be an object.")
            raw_alias = item.get("alias")
            if not isinstance(raw_alias, str) or not raw_alias.strip():
                raise _preflight_error(
                    f"manifest.json odps_products[{idx}] missing non-empty string 'alias'."
                )
            p_alias_s = raw_alias.strip()
            if p_alias_s in manifest_product_sha:
                raise _preflight_error(
                    f"manifest.json odps_products contains duplicate alias {p_alias_s!r}."
                )
            expected_sha = item.get("sha256")
            if not isinstance(expected_sha, str) or not _SHA256_HEX_RE.fullmatch(expected_sha):
                raise _preflight_error(
                    f"manifest.json odps_products[{p_alias_s!r}] missing valid 64-hex lowercase sha256."
                )
            manifest_product_sha[p_alias_s] = expected_sha

    if product_artifacts:
        loaded: dict[str, dict[str, Any]] = {}
        for p_alias, art in product_artifacts.items():
            p_rel = _validate_rel_path(
                art.get("path"),
                root_dir=odcs_root,
                label=f"ODPS product {p_alias!r} path",
            )
            p_path = odcs_root / p_rel
            if not p_path.is_file():
                raise _preflight_error(f"ODPS product {p_alias!r} missing at {p_rel!r}.")
            expected_sha = manifest_product_sha.get(p_alias)
            if expected_sha is not None and file_sha256(p_path) != expected_sha:
                raise _preflight_error(
                    f"ODPS product {p_rel!r} SHA-256 mismatch relative to manifest.json."
                )
            loaded[p_alias] = _read_json_object(p_path, label=f"ODPS product {p_rel!r}")
        return loaded, None

    legacy_rel = manifest.get("product_rel_path") or "product.odps.json"
    _validate_rel_path(legacy_rel, root_dir=odcs_root, label="product_rel_path")
    legacy_path = odcs_root / legacy_rel
    expected_legacy_sha = manifest.get("product_sha256")
    if expected_legacy_sha is not None:
        if not isinstance(expected_legacy_sha, str) or not _SHA256_HEX_RE.fullmatch(expected_legacy_sha):
            raise _preflight_error("manifest.json has invalid product_sha256.")
        if not legacy_path.is_file() or file_sha256(legacy_path) != expected_legacy_sha:
            raise _preflight_error(
                f"{legacy_rel!r} changed or missing relative to manifest.json product_sha256."
            )
    if legacy_path.is_file():
        return None, _read_json_object(legacy_path, label=str(legacy_rel))
    return None, None


def preflight_local_catalog(
    data_dir: Path | str,
    odcs_dir: Path | str,
    *,
    manifest_filename: str = "manifest.json",
    project_filename: str = "project.ddk.json",
    expected_manifest_sha256: str | None = None,
    require_lineage: bool = True,
    public_only: bool = False,
    partition_columns: Mapping[str, str] | None = None,
    required_public_aliases: Collection[str] = (),
    valid_layers: Collection[str] | None = None,
) -> LocalPreflightResult:
    """Verify local manifest, lineage, ODCS contracts, and Parquet metadata BEFORE any HTTP I/O.

    Checks enforced fail-closed with ``CatalogError("CATALOG-PREFLIGHT", ...)`` (a ``ValueError``
    subclass):
    - Clean relative paths without path traversals (``..``, ``.``, absolute, ``\\``) or symlink escapes.
    - ``manifest.json`` SHA-256 (when ``expected_manifest_sha256`` or ``project["manifest_sha256"]`` is set).
    - ``lineage.json`` SHA-256 against ``manifest["lineage_sha256"]`` + pre-contraction Tarjan SCC DAG check.
    - Every referenced ODCS contract file's SHA-256 against ``entry["contract_sha256"]``.
    - Exact 1-to-1 correspondence between ``manifest["contracts"]`` and dataset artifacts in ``project.ddk.json``.
    - No duplicate ``contract_rel_path`` or ``parquet_rel_path`` entries across the catalog.
    - Every selected Parquet file's SHA-256, footer ``num_rows == row_count`` (via
      ``pyarrow.parquet.read_metadata`` without reading row payloads), Hive partition labels
      matching ``partition_values``, and identical ``partition_keys`` across all members of each table.
    """
    data_root = Path(data_dir).resolve()
    odcs_root = Path(odcs_dir).resolve()
    if not data_root.is_dir():
        raise _preflight_error(f"data_dir does not exist or is not a directory: {data_dir!r}.")
    if not odcs_root.is_dir():
        raise _preflight_error(f"odcs_dir does not exist or is not a directory: {odcs_dir!r}.")

    clean_manifest_name = _validate_rel_path(manifest_filename, root_dir=odcs_root, label="manifest_filename")
    clean_project_name = _validate_rel_path(project_filename, root_dir=odcs_root, label="project_filename")
    manifest_path = odcs_root / clean_manifest_name
    project_path = odcs_root / clean_project_name
    if not manifest_path.is_file():
        raise _preflight_error(f"Manifest file missing: {clean_manifest_name!r}.")
    if not project_path.is_file():
        raise _preflight_error(f"Project file missing: {clean_project_name!r}.")

    actual_manifest_sha = file_sha256(manifest_path)
    if expected_manifest_sha256 is not None:
        if not isinstance(expected_manifest_sha256, str) or not _SHA256_HEX_RE.fullmatch(expected_manifest_sha256):
            raise _preflight_error("expected_manifest_sha256 must be a 64-hex lowercase SHA-256 string.")
        if actual_manifest_sha != expected_manifest_sha256:
            raise _preflight_error(
                f"{clean_manifest_name!r} SHA-256 mismatch: expected {expected_manifest_sha256}, "
                f"got {actual_manifest_sha}."
            )

    manifest = _read_json_object(manifest_path, label=clean_manifest_name)
    project = _read_json_object(project_path, label=clean_project_name)

    project_manifest_sha = project.get("manifest_sha256")
    if project_manifest_sha is not None:
        if not isinstance(project_manifest_sha, str) or not _SHA256_HEX_RE.fullmatch(project_manifest_sha):
            raise _preflight_error("project.ddk.json has invalid manifest_sha256.")
        if actual_manifest_sha != project_manifest_sha:
            raise _preflight_error(
                f"{clean_manifest_name!r} SHA-256 mismatch relative to project.ddk.json: "
                f"expected {project_manifest_sha}, got {actual_manifest_sha}."
            )

    artifacts = project.get("artifacts")
    if not isinstance(artifacts, Mapping):
        raise _preflight_error("project.ddk.json missing 'artifacts' object.")

    products_map, legacy_product = _load_odps_products(odcs_root, manifest, project)

    # Lineage SHA-256 verification.
    lineage_rel = _validate_rel_path(
        manifest.get("lineage_rel_path") or "lineage.json",
        root_dir=odcs_root,
        label="lineage_rel_path",
    )
    lineage_path = odcs_root / lineage_rel
    expected_lineage_sha = manifest.get("lineage_sha256")
    lineage_doc: dict[str, Any] | None = None
    if require_lineage or expected_lineage_sha is not None:
        if not isinstance(expected_lineage_sha, str) or not _SHA256_HEX_RE.fullmatch(expected_lineage_sha):
            raise _preflight_error("manifest.json missing valid 64-hex lowercase lineage_sha256.")
        if not lineage_path.is_file():
            raise _preflight_error(f"Lineage file {lineage_rel!r} missing relative to manifest.json.")
        if file_sha256(lineage_path) != expected_lineage_sha:
            raise _preflight_error(f"Lineage file {lineage_rel!r} SHA-256 mismatch relative to manifest.json.")
        lineage_doc = _read_json_object(lineage_path, label=lineage_rel)
    elif lineage_path.is_file():
        lineage_doc = _read_json_object(lineage_path, label=lineage_rel)

    # Contracts & manifest path/SHA validation.
    raw_contracts = manifest.get("contracts")
    if not isinstance(raw_contracts, list) or not raw_contracts:
        raise _preflight_error("manifest.json must contain a non-empty 'contracts' list.")

    valid_layer_set = frozenset(valid_layers) if valid_layers is not None else None
    entries: dict[str, Mapping[str, Any]] = {}
    contracts_by_path: dict[str, dict[str, Any]] = {}
    seen_top_pq_rels: set[str] = set()
    seen_all_member_pq_rels: set[str] = set()

    for idx, entry in enumerate(raw_contracts):
        if not isinstance(entry, Mapping):
            raise _preflight_error(f"manifest.json contracts[{idx}] must be an object.")
        c_rel = _validate_rel_path(
            entry.get("contract_rel_path"),
            root_dir=odcs_root,
            label=f"manifest.contracts[{idx}].contract_rel_path",
        )
        if c_rel in entries:
            raise _preflight_error(f"Duplicate contract_rel_path in manifest.json: {c_rel!r}.")

        is_partitioned = "partitions" in entry
        if is_partitioned:
            parts = entry.get("partitions")
            if not isinstance(parts, list) or not parts:
                raise _preflight_error(
                    f"Manifest entry {entry.get('table_name')!r} has empty or invalid 'partitions'."
                )
            if "parquet_rel_path" in entry and entry.get("parquet_rel_path") is not None:
                top_pq_rel = _validate_rel_path(
                    entry.get("parquet_rel_path"),
                    root_dir=data_root,
                    label=f"manifest.contracts[{idx}].parquet_rel_path",
                )
                if top_pq_rel in seen_top_pq_rels:
                    raise _preflight_error(f"Duplicate parquet_rel_path in manifest.json: {top_pq_rel!r}.")
                seen_top_pq_rels.add(top_pq_rel)
            for p_idx, part in enumerate(parts):
                if not isinstance(part, Mapping):
                    raise _preflight_error(
                        f"Manifest entry {entry.get('table_name')!r} partitions[{p_idx}] must be an object."
                    )
                m_rel = _validate_rel_path(
                    part.get("parquet_rel_path"),
                    root_dir=data_root,
                    label=f"manifest.contracts[{idx}].partitions[{p_idx}].parquet_rel_path",
                )
                if m_rel in seen_all_member_pq_rels:
                    raise _preflight_error(f"Duplicate parquet_rel_path in manifest.json: {m_rel!r}.")
                seen_all_member_pq_rels.add(m_rel)
        else:
            p_rel = _validate_rel_path(
                entry.get("parquet_rel_path"),
                root_dir=data_root,
                label=f"manifest.contracts[{idx}].parquet_rel_path",
            )
            if p_rel in seen_top_pq_rels or p_rel in seen_all_member_pq_rels:
                raise _preflight_error(f"Duplicate parquet_rel_path in manifest.json: {p_rel!r}.")
            seen_top_pq_rels.add(p_rel)
            seen_all_member_pq_rels.add(p_rel)

        vis = entry.get("visibility", "public")
        if vis not in _VALID_VISIBILITIES:
            raise _preflight_error(
                f"Manifest entry {entry.get('table_name')!r} has invalid visibility {vis!r}."
            )
        layer = entry.get("layer")
        if layer is not None and valid_layer_set is not None and layer not in valid_layer_set:
            raise _preflight_error(
                f"Manifest entry {entry.get('table_name')!r} has invalid layer {layer!r} "
                f"(valid: {sorted(valid_layer_set)})."
            )

        expected_c_sha = entry.get("contract_sha256")
        if not isinstance(expected_c_sha, str) or not _SHA256_HEX_RE.fullmatch(expected_c_sha):
            raise _preflight_error(f"Contract {c_rel!r} missing valid 64-hex lowercase contract_sha256.")
        c_path = odcs_root / c_rel
        if not c_path.is_file():
            raise _preflight_error(f"Contract {c_rel!r} missing relative to manifest.json.")
        if file_sha256(c_path) != expected_c_sha:
            raise _preflight_error(f"Contract {c_rel!r} SHA-256 mismatch relative to manifest.json.")

        entries[c_rel] = entry
        contracts_by_path[c_rel] = _read_json_object(c_path, label=c_rel)

    # Verify 1-to-1 correspondence with project.ddk.json dataset artifacts.
    datasets: dict[str, Mapping[str, Any]] = {}
    dataset_contract_paths: set[str] = set()
    for alias, art in artifacts.items():
        if not isinstance(art, Mapping) or art.get("kind") != "dataset":
            continue
        ds_path = _validate_rel_path(
            art.get("path"),
            root_dir=odcs_root,
            label=f"project.artifacts[{alias!r}].path",
        )
        if ds_path in dataset_contract_paths:
            raise _preflight_error(
                f"project.ddk.json maps multiple dataset aliases to contract_rel_path {ds_path!r}."
            )
        dataset_contract_paths.add(ds_path)
        datasets[str(alias)] = art

    if dataset_contract_paths != set(entries):
        missing_in_proj = sorted(set(entries) - dataset_contract_paths)
        extra_in_proj = sorted(dataset_contract_paths - set(entries))
        raise _preflight_error(
            "manifest.json contracts and project.ddk.json dataset artifacts are not 1-to-1 "
            f"(missing_in_project={missing_in_proj[:5]}, extra_in_project={extra_in_proj[:5]})."
        )

    public_aliases = frozenset(
        alias
        for alias, ds in datasets.items()
        if entries[str(ds["path"])].get("visibility", "public") == "public"
    )
    hidden_aliases = frozenset(datasets) - public_aliases

    if public_only:
        if not public_aliases:
            raise _preflight_error("Public projection resulted in 0 public tables.")
        req_set = frozenset(required_public_aliases)
        missing_anchors = sorted(req_set - public_aliases)
        if missing_anchors:
            raise _preflight_error(
                f"Public projection would drop required public alias(es): {missing_anchors}."
            )
        selected_aliases = public_aliases
    else:
        selected_aliases = frozenset(datasets)

    # Lineage verification (always runs full-graph Tarjan SCC when lineage is present).
    derivations: tuple[dict[str, str], ...] = ()
    propagated_external: Mapping[str, tuple[tuple[str, str, str], ...]] = MappingProxyType({})
    if lineage_doc is not None:
        alias_by_id: dict[str, str] = {}
        seen_dataset_ids: dict[str, str] = {}
        for alias, ds in datasets.items():
            entry = entries[str(ds["path"])]
            raw_ds_id = entry.get("dataset_id")
            if raw_ds_id is not None:
                ds_id_s = str(raw_ds_id)
                if ds_id_s in seen_dataset_ids and seen_dataset_ids[ds_id_s] != alias:
                    raise _preflight_error(
                        f"Duplicate dataset_id {ds_id_s!r} across {seen_dataset_ids[ds_id_s]!r} and {alias!r}."
                    )
                seen_dataset_ids[ds_id_s] = alias
                alias_by_id[ds_id_s] = alias
            if ds.get("catalogId"):
                alias_by_id.setdefault(str(ds["catalogId"]), alias)
            alias_by_id.setdefault(alias, alias)
        projection = project_public_lineage(
            lineage_doc,
            selected_aliases,
            alias_by_id=alias_by_id,
            all_aliases=frozenset(datasets),
        )
        derivations = projection.derivations
        propagated_external = projection.propagated_external

    # Filter ODPS products when public_only=True.
    filtered_products: dict[str, dict[str, Any]] | None = None
    filtered_legacy_product: dict[str, Any] | None = None
    if products_map is not None:
        filtered_products = {
            p_alias: (
                _filter_odps_product_ports(
                    p_doc,
                    selected_aliases,
                    hidden_aliases=hidden_aliases,
                    product_label=p_alias,
                )
                if public_only
                else deepcopy(p_doc)
            )
            for p_alias, p_doc in sorted(products_map.items())
        }
    elif legacy_product is not None:
        filtered_legacy_product = (
            _filter_odps_product_ports(
                legacy_product,
                selected_aliases,
                hidden_aliases=hidden_aliases,
                product_label="product.odps.json",
            )
            if public_only
            else deepcopy(legacy_product)
        )

    # Verify Parquet SHA-256, footer row_count, Hive partition labels, and consistent partition_keys.
    preflight_files: list[PreflightFileSpec] = []
    partition_keys_by_alias: dict[str, tuple[str, ...]] = {}

    for alias in sorted(selected_aliases):
        entry = entries[str(datasets[alias]["path"])]
        table_name = str(entry.get("table_name") or alias)
        is_partitioned = "partitions" in entry
        table_files: Sequence[Mapping[str, Any]] = entry["partitions"] if is_partitioned else (entry,)

        expected_raw_keys: tuple[str, ...] | None = None
        expected_mapped_keys: tuple[str, ...] | None = None

        for file_entry in table_files:
            rel_path = str(file_entry["parquet_rel_path"])
            local_path = data_root / rel_path
            if not local_path.is_file():
                raise _preflight_error(f"Local Parquet file missing for {rel_path!r}.")

            expected_pq_sha = file_entry.get("parquet_sha256")
            if not isinstance(expected_pq_sha, str) or not _SHA256_HEX_RE.fullmatch(expected_pq_sha):
                raise _preflight_error(f"{rel_path!r} missing valid 64-hex lowercase parquet_sha256.")

            size, local_sha256, local_md5 = stream_hash_file(local_path)
            if local_sha256 != expected_pq_sha:
                raise _preflight_error(
                    f"{rel_path!r} SHA-256 mismatch: manifest={expected_pq_sha} vs local={local_sha256}."
                )

            expected_rows = file_entry.get("row_count")
            if not isinstance(expected_rows, int) or isinstance(expected_rows, bool) or expected_rows < 0:
                raise _preflight_error(f"{rel_path!r} has invalid manifest row_count {expected_rows!r}.")
            try:
                actual_rows = int(pq.read_metadata(local_path).num_rows)
            except (pa.ArrowException, OSError) as exc:
                raise _preflight_error(f"{rel_path!r} has unreadable Parquet metadata: {exc}") from exc
            if actual_rows != expected_rows:
                raise _preflight_error(
                    f"{rel_path!r} row_count mismatch: manifest={expected_rows} vs parquet_metadata={actual_rows}."
                )

            raw_pvals_obj = file_entry.get("partition_values")
            if raw_pvals_obj is None:
                raw_pvals: dict[str, str] = {}
            elif isinstance(raw_pvals_obj, Mapping):
                raw_pvals = {}
                for pk, pv in raw_pvals_obj.items():
                    if not isinstance(pk, str) or not isinstance(pv, str) or not pk or not pv:
                        raise _preflight_error(
                            f"{rel_path!r} has non-string or empty partition_values entry {pk!r}={pv!r}."
                        )
                    raw_pvals[pk] = pv
            else:
                raise _preflight_error(f"{rel_path!r} partition_values must be a mapping.")

            if is_partitioned:
                derived_pvals = parse_hive_partition_values(rel_path)
                if not raw_pvals:
                    raise _preflight_error(
                        f"Partitioned member {rel_path!r} must declare non-empty partition_values."
                    )
                if raw_pvals != derived_pvals:
                    raise _preflight_error(
                        f"{rel_path!r} partition_values {raw_pvals!r} != Hive path labels {derived_pvals!r}."
                    )
                if partition_columns is not None:
                    mapped_pvals: dict[str, str] = {}
                    for pk, pv in raw_pvals.items():
                        if pk not in partition_columns:
                            raise _preflight_error(
                                f"{rel_path!r} declares unknown partition key {pk!r} "
                                f"(known: {sorted(partition_columns)})."
                            )
                        mapped_pvals[partition_columns[pk]] = pv
                else:
                    mapped_pvals = dict(raw_pvals)
            else:
                if raw_pvals:
                    raise _preflight_error(
                        f"Unpartitioned entry {rel_path!r} must not declare partition_values: {raw_pvals!r}."
                    )
                mapped_pvals = {}

            raw_keys_tuple = tuple(sorted(raw_pvals))
            mapped_keys_tuple = tuple(sorted(mapped_pvals))
            if expected_raw_keys is None:
                expected_raw_keys = raw_keys_tuple
                expected_mapped_keys = mapped_keys_tuple
            elif raw_keys_tuple != expected_raw_keys or mapped_keys_tuple != expected_mapped_keys:
                raise _preflight_error(
                    f"Table {table_name!r} has inconsistent partition_keys across members: "
                    f"{list(mapped_keys_tuple)} != {list(expected_mapped_keys)}."
                )

            preflight_files.append(
                PreflightFileSpec(
                    table_alias=alias,
                    table_name=table_name,
                    parquet_rel_path=rel_path,
                    local_path=local_path,
                    size=size,
                    sha256=local_sha256,
                    md5=local_md5,
                    row_count=actual_rows,
                    partition_values=MappingProxyType(raw_pvals),
                    mapped_partition_values=MappingProxyType(mapped_pvals),
                    manifest_entry=file_entry,
                )
            )

        assert expected_mapped_keys is not None
        declared_pkeys = entry.get("partition_keys")
        if declared_pkeys is not None:
            if not isinstance(declared_pkeys, Sequence) or isinstance(declared_pkeys, (str, bytes)):
                raise _preflight_error(f"Table {table_name!r} has invalid partition_keys {declared_pkeys!r}.")
            declared_sorted = tuple(sorted(str(k) for k in declared_pkeys))
            if declared_sorted != expected_mapped_keys and declared_sorted != expected_raw_keys:
                raise _preflight_error(
                    f"Table {table_name!r} declared partition_keys {list(declared_sorted)} "
                    f"disagree with member partition_values keys {list(expected_mapped_keys)}."
                )
        partition_keys_by_alias[alias] = expected_mapped_keys

    return LocalPreflightResult(
        manifest=manifest,
        manifest_sha256=actual_manifest_sha,
        project=project,
        lineage=lineage_doc,
        products=filtered_products,
        legacy_product=filtered_legacy_product,
        entries_by_contract_path=entries,
        contracts_by_path=contracts_by_path,
        datasets=datasets,
        selected_aliases=selected_aliases,
        hidden_aliases=hidden_aliases,
        files=tuple(preflight_files),
        partition_keys_by_alias=MappingProxyType(partition_keys_by_alias),
        derivations=derivations,
        propagated_external=propagated_external,
    )


# ---------------------------------------------------------------------------
# 3. Hardened Remote Verifier (Stdlib HTTP + ETag + Multipart If-Match Stream)
# ---------------------------------------------------------------------------


def normalize_strong_etag(raw_etag: str | None) -> str | None:
    """Return normalized strong ETag token (lowercase for 32-hex / ``32-hex-N``), or ``None`` if invalid."""
    if not isinstance(raw_etag, str):
        return None
    token = raw_etag.strip(" \t")
    if not token or token == "*" or token.startswith(("W/", "w/")):
        return None
    if len(token) >= 2 and token.startswith('"') and token.endswith('"'):
        token = token[1:-1]
    if not token or not _ETAG_TOKEN_RE.fullmatch(token):
        return None
    low = token.lower()
    if _SINGLE_PART_ETAG_RE.fullmatch(low) or _MULTIPART_ETAG_RE.fullmatch(low):
        return low
    return token


def _validate_positive_timeout(value: Any, *, name: str) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(value)
        or value <= 0
    ):
        raise CatalogError("CATALOG-REMOTE-IO", f"{name} must be a finite number > 0, got {value!r}.")
    return float(value)


def _validate_non_negative_backoff(value: Any) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(value)
        or value < 0
    ):
        raise CatalogError(
            "CATALOG-PREFLIGHT",
            f"retry_backoff_seconds must be a finite number >= 0, got {value!r}.",
        )
    return float(value)


def _validate_object_invariants(
    *,
    expected_size: Any,
    expected_sha256: Any,
    expected_md5: Any,
    label: str = "",
) -> None:
    prefix = f"{label}: " if label else ""
    if not isinstance(expected_size, int) or isinstance(expected_size, bool) or expected_size < 0:
        raise CatalogError(
            "CATALOG-PREFLIGHT",
            f"{prefix}expected_size must be a non-negative int, got {expected_size!r}.",
        )
    if not isinstance(expected_sha256, str) or not _SHA256_HEX_RE.fullmatch(expected_sha256):
        raise CatalogError(
            "CATALOG-PREFLIGHT",
            f"{prefix}expected_sha256 must be 64-hex lowercase, got {expected_sha256!r}.",
        )
    if expected_md5 is not None and (
        not isinstance(expected_md5, str) or not _MD5_HEX_RE.fullmatch(expected_md5)
    ):
        raise CatalogError(
            "CATALOG-PREFLIGHT",
            f"{prefix}expected_md5 must be 32-hex lowercase, got {expected_md5!r}.",
        )


def _canonical_url_dedup_key(url: str) -> str:
    parsed = urlsplit(url)
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = parsed.port
    default_port = 443 if scheme == "https" else 80
    netloc = host if (port is None or port == default_port) else f"{host}:{port}"
    return f"{scheme}://{netloc}{parsed.path}" + (f"?{parsed.query}" if parsed.query else "")


class StdlibHttpTransport:
    """Zero-dependency stdlib ``http.client`` streaming transport with bounded connect/read timeouts."""

    def __init__(
        self,
        *,
        connect_timeout: float = DEFAULT_CONNECT_TIMEOUT,
        read_timeout: float = DEFAULT_READ_TIMEOUT,
        allow_insecure_http: bool = False,
        ssl_context: ssl.SSLContext | None = None,
        chunk_size: int = DEFAULT_HASH_CHUNK_BYTES,
    ) -> None:
        self.connect_timeout = _validate_positive_timeout(connect_timeout, name="connect_timeout")
        self.read_timeout = _validate_positive_timeout(read_timeout, name="read_timeout")
        if not isinstance(chunk_size, int) or isinstance(chunk_size, bool) or chunk_size <= 0:
            raise CatalogError("CATALOG-REMOTE-IO", f"chunk_size must be a positive int, got {chunk_size!r}.")
        self.allow_insecure_http = bool(allow_insecure_http)
        self.ssl_context = ssl_context or ssl.create_default_context()
        self.chunk_size = chunk_size

    def __call__(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
    ) -> RemoteHttpResponse:
        clean_url = _validate_http_url(
            url,
            allow_insecure_http=self.allow_insecure_http,
            allow_query=True,
        )
        parsed = urlsplit(clean_url)
        host = parsed.hostname
        assert host is not None
        scheme = parsed.scheme.lower()
        port = parsed.port if parsed.port is not None else (443 if scheme == "https" else 80)
        target = parsed.path or "/"
        if parsed.query:
            target = f"{target}?{parsed.query}"

        conn: http.client.HTTPConnection
        if scheme == "https":
            conn = http.client.HTTPSConnection(
                host,
                port=port,
                timeout=self.connect_timeout,
                context=self.ssl_context,
            )
        else:
            conn = http.client.HTTPConnection(
                host,
                port=port,
                timeout=self.connect_timeout,
            )

        closed = False

        def _close_conn() -> None:
            nonlocal closed
            if not closed:
                closed = True
                try:
                    conn.close()
                except Exception:
                    pass

        try:
            conn.connect()
            if conn.sock is not None:
                conn.sock.settimeout(self.read_timeout)
            req_headers = dict(headers)
            lower_keys = {k.lower() for k in req_headers}
            if "user-agent" not in lower_keys:
                req_headers["User-Agent"] = DEFAULT_HTTP_USER_AGENT
            if "accept-encoding" not in lower_keys:
                req_headers["Accept-Encoding"] = "identity"
            if "connection" not in lower_keys:
                req_headers["Connection"] = "close"
            conn.request(method.upper(), target, headers=req_headers)
            resp = conn.getresponse()
        except Exception:
            _close_conn()
            raise

        if method.upper() == "HEAD":
            status = int(resp.status)
            resp_headers = resp.headers
            try:
                resp.close()
            finally:
                _close_conn()
            return RemoteHttpResponse(status_code=status, headers=resp_headers)

        def _close_all() -> None:
            try:
                resp.close()
            finally:
                _close_conn()

        def _iter_raw() -> Iterator[bytes]:
            try:
                while True:
                    chunk = resp.read(self.chunk_size)
                    if not chunk:
                        break
                    yield chunk
            finally:
                _close_all()

        return RemoteHttpResponse(
            status_code=int(resp.status),
            headers=resp.headers,
            body_iter=_iter_raw(),
            close_fn=_close_all,
        )


def _sleep_if_not_cancelled(
    delay: float,
    *,
    sleep_fn: Callable[[float], None],
    cancel_event: threading.Event | None,
) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise _VerificationCancelled()
    if delay > 0:
        sleep_fn(delay)
    if cancel_event is not None and cancel_event.is_set():
        raise _VerificationCancelled()


def _verify_multipart_if_match_stream(
    *,
    transport: RequestFn,
    url: str,
    label: str,
    expected_size: int,
    expected_sha256: str,
    expected_etag: str,
    user_agent: str,
    multipart_semaphore: threading.Semaphore,
    max_attempts: int,
    retry_backoff_seconds: float,
    chunk_size: int,
    sleep_fn: Callable[[float], None],
    cancel_event: threading.Event | None,
) -> None:
    """Stream-verify raw public bytes with ``If-Match`` when R2/S3 returns a multipart ETag."""
    get_headers = {
        "User-Agent": user_agent,
        "Accept-Encoding": "identity",
        "If-Match": f'"{expected_etag}"',
    }
    with multipart_semaphore:
        for attempt in range(1, max_attempts + 1):
            if cancel_event is not None and cancel_event.is_set():
                raise _VerificationCancelled()
            retry_delay: float | None = None
            sha = hashlib.sha256()
            seen_bytes = 0
            try:
                resp = transport("GET", url, get_headers)
                with resp:
                    status = int(resp.status_code)
                    if status in RETRYABLE_HTTP_STATUS_CODES:
                        if attempt < max_attempts:
                            retry_delay = retry_backoff_seconds * (2 ** (attempt - 1))
                        else:
                            raise CatalogError(
                                "CATALOG-REMOTE-IO",
                                f"{label} multipart GET failed with HTTP {status} after {max_attempts} attempt(s).",
                            )
                    elif status in _REDIRECT_STATUS_CODES:
                        raise CatalogError(
                            "CATALOG-REMOTE-REDIRECT",
                            f"{label} multipart GET refused HTTP redirect ({status}).",
                        )
                    elif status != 200:
                        raise CatalogError(
                            "CATALOG-REMOTE-IO",
                            f"{label} multipart GET failed with HTTP {status}.",
                        )
                    else:
                        _check_identity_content_encoding(resp.headers, label=f"{label} multipart GET")
                        get_len = _parse_single_content_length(
                            resp.headers,
                            label=f"{label} multipart GET",
                            required=False,
                        )
                        if get_len is not None and get_len != expected_size:
                            raise CatalogError(
                                "CATALOG-REMOTE-INTEGRITY",
                                f"{label} multipart GET Content-Length {get_len} != expected {expected_size}.",
                            )
                        get_etag = normalize_strong_etag(
                            _parse_single_etag(resp.headers, label=f"{label} multipart GET")
                        )
                        if get_etag != expected_etag:
                            raise CatalogError(
                                "CATALOG-REMOTE-INTEGRITY",
                                f"{label} changed ETag between HEAD ({expected_etag!r}) and GET ({get_etag!r}).",
                            )
                        for chunk in resp.iter_raw(chunk_size):
                            if cancel_event is not None and cancel_event.is_set():
                                resp.close()
                                raise _VerificationCancelled()
                            if not chunk:
                                continue
                            seen_bytes += len(chunk)
                            if seen_bytes > expected_size:
                                resp.close()
                                raise CatalogError(
                                    "CATALOG-REMOTE-INTEGRITY",
                                    f"{label} multipart GET content overflow: streamed >={seen_bytes} bytes "
                                    f"(expected {expected_size}); stream aborted.",
                                )
                            sha.update(chunk)
            except ssl.SSLCertVerificationError as exc:
                raise CatalogError(
                    "CATALOG-REMOTE-IO",
                    f"{label} multipart GET TLS certificate verification failed: {exc}",
                ) from exc
            except (OSError, http.client.HTTPException) as exc:
                if attempt < max_attempts:
                    retry_delay = retry_backoff_seconds * (2 ** (attempt - 1))
                else:
                    raise CatalogError(
                        "CATALOG-REMOTE-IO",
                        f"{label} multipart GET transport error after {max_attempts} attempt(s): {exc}",
                    ) from exc

            if retry_delay is not None:
                _sleep_if_not_cancelled(retry_delay, sleep_fn=sleep_fn, cancel_event=cancel_event)
                continue

            actual_sha = sha.hexdigest()
            if seen_bytes != expected_size or actual_sha != expected_sha256:
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"{label} multipart GET content mismatch: got size={seen_bytes}, "
                    f"sha256={actual_sha}; expected size={expected_size}, sha256={expected_sha256}.",
                )
            return


def verify_remote_parquet_object(
    url: str,
    *,
    expected_size: int,
    expected_sha256: str,
    expected_md5: str | None = None,
    rel_path: str = "",
    remote_key: str = "",
    explicit_url: str | None = None,
    request_fn: RequestFn | None = None,
    multipart_semaphore: threading.Semaphore | None = None,
    user_agent: str | None = None,
    connect_timeout: float = DEFAULT_CONNECT_TIMEOUT,
    read_timeout: float = DEFAULT_READ_TIMEOUT,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
    chunk_size: int = DEFAULT_HASH_CHUNK_BYTES,
    sleep_fn: Callable[[float], None] = time.sleep,
    allow_insecure_http: bool = False,
    _cancel_event: threading.Event | None = None,
) -> RemoteVerificationResult:
    """Prove a remote Parquet object matches expected local size, ETag/MD5, and SHA-256."""
    clean_url = _validate_http_url(url, allow_insecure_http=allow_insecure_http, allow_query=True)
    _validate_object_invariants(
        expected_size=expected_size,
        expected_sha256=expected_sha256,
        expected_md5=expected_md5,
        label=remote_key or rel_path or clean_url,
    )
    if not isinstance(max_attempts, int) or isinstance(max_attempts, bool) or max_attempts < 1:
        raise CatalogError("CATALOG-PREFLIGHT", f"max_attempts must be >= 1, got {max_attempts!r}.")
    retry_backoff_seconds = _validate_non_negative_backoff(retry_backoff_seconds)
    _validate_positive_timeout(connect_timeout, name="connect_timeout")
    _validate_positive_timeout(read_timeout, name="read_timeout")
    if not isinstance(chunk_size, int) or isinstance(chunk_size, bool) or chunk_size < 1:
        raise CatalogError("CATALOG-PREFLIGHT", f"chunk_size must be >= 1, got {chunk_size!r}.")

    eff_user_agent = (user_agent or "").strip() or DEFAULT_HTTP_USER_AGENT
    transport: RequestFn = request_fn or StdlibHttpTransport(
        connect_timeout=connect_timeout,
        read_timeout=read_timeout,
        allow_insecure_http=allow_insecure_http,
        chunk_size=chunk_size,
    )
    eff_semaphore = multipart_semaphore or threading.Semaphore(DEFAULT_MULTIPART_CONCURRENCY)
    label = remote_key or rel_path or clean_url
    head_headers = {
        "User-Agent": eff_user_agent,
        "Accept-Encoding": "identity",
    }

    head_size: int | None = None
    raw_etag: str | None = None
    for attempt in range(1, max_attempts + 1):
        if _cancel_event is not None and _cancel_event.is_set():
            raise _VerificationCancelled()
        retry_delay: float | None = None
        try:
            resp = transport("HEAD", clean_url, head_headers)
            with resp:
                status = int(resp.status_code)
                if status in RETRYABLE_HTTP_STATUS_CODES:
                    if attempt < max_attempts:
                        retry_delay = retry_backoff_seconds * (2 ** (attempt - 1))
                    else:
                        raise CatalogError(
                            "CATALOG-REMOTE-IO",
                            f"{label} HEAD failed with HTTP {status} after {max_attempts} attempt(s).",
                        )
                elif status in _REDIRECT_STATUS_CODES:
                    raise CatalogError(
                        "CATALOG-REMOTE-REDIRECT",
                        f"{label} HEAD refused HTTP redirect ({status}).",
                    )
                elif status != 200:
                    raise CatalogError(
                        "CATALOG-REMOTE-IO",
                        f"{label} HEAD failed with HTTP {status}.",
                    )
                else:
                    _check_identity_content_encoding(resp.headers, label=f"{label} HEAD")
                    head_size = _parse_single_content_length(
                        resp.headers,
                        label=f"{label} HEAD",
                        required=True,
                    )
                    raw_etag = _parse_single_etag(resp.headers, label=f"{label} HEAD")
        except ssl.SSLCertVerificationError as exc:
            raise CatalogError(
                "CATALOG-REMOTE-IO",
                f"{label} HEAD TLS certificate verification failed: {exc}",
            ) from exc
        except (OSError, http.client.HTTPException) as exc:
            if attempt < max_attempts:
                retry_delay = retry_backoff_seconds * (2 ** (attempt - 1))
            else:
                raise CatalogError(
                    "CATALOG-REMOTE-IO",
                    f"{label} HEAD transport error after {max_attempts} attempt(s): {exc}",
                ) from exc

        if retry_delay is not None:
            _sleep_if_not_cancelled(retry_delay, sleep_fn=sleep_fn, cancel_event=_cancel_event)
            continue
        break

    norm_etag = normalize_strong_etag(raw_etag)
    if head_size != expected_size or norm_etag is None:
        raise CatalogError(
            "CATALOG-REMOTE-INTEGRITY",
            f"{label} HEAD mismatch: public size={head_size!r}, etag={raw_etag!r} "
            f"vs expected size={expected_size}, md5={expected_md5!r}.",
        )

    if _SINGLE_PART_ETAG_RE.fullmatch(norm_etag):
        if expected_md5 is not None:
            if norm_etag != expected_md5:
                raise CatalogError(
                    "CATALOG-REMOTE-INTEGRITY",
                    f"{label} single-part ETag mismatch: public={norm_etag!r} vs expected md5={expected_md5!r}.",
                )
            method_used = "head_md5"
        else:
            _verify_multipart_if_match_stream(
                transport=transport,
                url=clean_url,
                label=label,
                expected_size=expected_size,
                expected_sha256=expected_sha256,
                expected_etag=norm_etag,
                user_agent=eff_user_agent,
                multipart_semaphore=eff_semaphore,
                max_attempts=max_attempts,
                retry_backoff_seconds=retry_backoff_seconds,
                chunk_size=chunk_size,
                sleep_fn=sleep_fn,
                cancel_event=_cancel_event,
            )
            method_used = "if_match_sha256"
    elif _MULTIPART_ETAG_RE.fullmatch(norm_etag):
        _verify_multipart_if_match_stream(
            transport=transport,
            url=clean_url,
            label=label,
            expected_size=expected_size,
            expected_sha256=expected_sha256,
            expected_etag=norm_etag,
            user_agent=eff_user_agent,
            multipart_semaphore=eff_semaphore,
            max_attempts=max_attempts,
            retry_backoff_seconds=retry_backoff_seconds,
            chunk_size=chunk_size,
            sleep_fn=sleep_fn,
            cancel_event=_cancel_event,
        )
        method_used = "multipart_if_match_sha256"
    else:
        raise CatalogError(
            "CATALOG-REMOTE-INTEGRITY",
            f"{label} returned unsupported strong ETag format {raw_etag!r}; expected 32-hex MD5 or multipart hex-N.",
        )

    return RemoteVerificationResult(
        rel_path=rel_path,
        url=clean_url,
        remote_key=remote_key,
        size=expected_size,
        sha256=expected_sha256,
        etag=norm_etag,
        verification_method=method_used,
        explicit_url=explicit_url,
    )


def verify_remote_objects(
    objects: Sequence[RemoteObjectCheck],
    *,
    max_workers: int = 8,
    multipart_concurrency: int = DEFAULT_MULTIPART_CONCURRENCY,
    request_fn: RequestFn | None = None,
    user_agent: str | None = None,
    connect_timeout: float = DEFAULT_CONNECT_TIMEOUT,
    read_timeout: float = DEFAULT_READ_TIMEOUT,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
    chunk_size: int = DEFAULT_HASH_CHUNK_BYTES,
    sleep_fn: Callable[[float], None] = time.sleep,
    allow_insecure_http: bool = False,
) -> dict[str, RemoteVerificationResult]:
    """Concurrently verify remote Parquet objects with cancel-on-first-failure pool shutdown."""
    if not isinstance(max_workers, int) or isinstance(max_workers, bool) or max_workers < 1:
        raise CatalogError("CATALOG-PREFLIGHT", f"max_workers must be >= 1, got {max_workers!r}.")
    if (
        not isinstance(multipart_concurrency, int)
        or isinstance(multipart_concurrency, bool)
        or multipart_concurrency < 1
    ):
        raise CatalogError(
            "CATALOG-PREFLIGHT",
            f"multipart_concurrency must be >= 1, got {multipart_concurrency!r}.",
        )

    # Pre-validate parameters and EVERY object BEFORE launching any threads or HTTP calls.
    _validate_positive_timeout(connect_timeout, name="connect_timeout")
    _validate_positive_timeout(read_timeout, name="read_timeout")
    retry_backoff_seconds = _validate_non_negative_backoff(retry_backoff_seconds)
    if not isinstance(max_attempts, int) or isinstance(max_attempts, bool) or max_attempts < 1:
        raise CatalogError("CATALOG-PREFLIGHT", f"max_attempts must be >= 1, got {max_attempts!r}.")
    if not isinstance(chunk_size, int) or isinstance(chunk_size, bool) or chunk_size < 1:
        raise CatalogError("CATALOG-PREFLIGHT", f"chunk_size must be >= 1, got {chunk_size!r}.")

    seen_rel_paths: set[str] = set()
    for obj in objects:
        if obj.rel_path in seen_rel_paths:
            raise CatalogError("CATALOG-PREFLIGHT", f"Duplicate remote check rel_path: {obj.rel_path!r}.")
        seen_rel_paths.add(obj.rel_path)
        _validate_http_url(obj.url, allow_insecure_http=allow_insecure_http, allow_query=True)
        _validate_object_invariants(
            expected_size=obj.expected_size,
            expected_sha256=obj.expected_sha256,
            expected_md5=obj.expected_md5,
            label=obj.remote_key or obj.rel_path or obj.url,
        )

    if not objects:
        return {}

    transport: RequestFn = request_fn or StdlibHttpTransport(
        connect_timeout=connect_timeout,
        read_timeout=read_timeout,
        allow_insecure_http=allow_insecure_http,
        chunk_size=chunk_size,
    )
    multipart_semaphore = threading.Semaphore(multipart_concurrency)
    cancel_event = threading.Event()
    first_error_lock = threading.Lock()
    first_error: BaseException | None = None
    results: dict[str, RemoteVerificationResult] = {}

    def _run_one(obj: RemoteObjectCheck) -> RemoteVerificationResult:
        nonlocal first_error
        if cancel_event.is_set():
            raise _VerificationCancelled()
        try:
            return verify_remote_parquet_object(
                obj.url,
                expected_size=obj.expected_size,
                expected_sha256=obj.expected_sha256,
                expected_md5=obj.expected_md5,
                rel_path=obj.rel_path,
                remote_key=obj.remote_key,
                explicit_url=obj.explicit_url,
                request_fn=transport,
                multipart_semaphore=multipart_semaphore,
                user_agent=user_agent,
                connect_timeout=connect_timeout,
                read_timeout=read_timeout,
                max_attempts=max_attempts,
                retry_backoff_seconds=retry_backoff_seconds,
                chunk_size=chunk_size,
                sleep_fn=sleep_fn,
                allow_insecure_http=allow_insecure_http,
                _cancel_event=cancel_event,
            )
        except _VerificationCancelled:
            raise
        except BaseException as exc:
            with first_error_lock:
                if first_error is None:
                    first_error = exc
            cancel_event.set()
            raise

    pool = ThreadPoolExecutor(max_workers=max_workers)
    try:
        future_map: dict[Future[RemoteVerificationResult], str] = {
            pool.submit(_run_one, obj): obj.rel_path
            for obj in objects
        }
        for fut in as_completed(future_map):
            rel_path = future_map[fut]
            try:
                results[rel_path] = fut.result()
            except _VerificationCancelled:
                with first_error_lock:
                    err = first_error
                if err is not None:
                    raise err
                raise
    except BaseException:
        cancel_event.set()
        pool.shutdown(wait=False, cancel_futures=True)
        raise
    else:
        pool.shutdown(wait=True)

    return results


# ---------------------------------------------------------------------------
# 4. URL Overrides & Non-Mutating Public Relationship Scrubbing
# ---------------------------------------------------------------------------


def resolve_url_overrides(
    overrides: Mapping[str, str] | None,
    known_rel_paths: Collection[str],
    *,
    base_url: str | None = None,
    allow_insecure_http: bool = False,
) -> dict[str, ResolvedUrlOverride]:
    """Fail-closed pre-HTTP validation of ``rel_path -> url_or_key`` overrides.

    Supports both content-addressed relative keys (e.g. ``data/objects/<sha256>/<basename>``)
    and full ``https://`` URLs validated via ``_validate_external_http_url``. Rejects unknown
    ``rel_path``s, path traversals, malformed/credentialed URLs, unsupported schemes, and
    duplicate resolved remote targets.
    """
    if overrides is None:
        return {}
    if not isinstance(overrides, Mapping):
        raise _preflight_error("url_overrides must be a mapping of parquet_rel_path -> key or URL.")

    valid_rel_paths: set[str] = set()
    for p in known_rel_paths:
        if not isinstance(p, str) or not p:
            raise _preflight_error(f"known_rel_paths contains invalid entry: {p!r}.")
        valid_rel_paths.add(p)

    clean_base: str | None = None
    canonical_base: str | None = None
    if base_url is not None:
        clean_base = _validate_http_url(
            base_url,
            allow_insecure_http=allow_insecure_http,
            allow_query=False,
        ).rstrip("/")
        canonical_base = _canonical_url_dedup_key(clean_base).rstrip("/")

    resolved: dict[str, ResolvedUrlOverride] = {}
    seen_remote_keys: dict[str, str] = {}
    seen_urls: dict[str, str] = {}
    unknown_keys: list[str] = []

    for raw_k, raw_v in overrides.items():
        clean_k = _validate_rel_path(raw_k, label="url_overrides key")
        if clean_k not in valid_rel_paths:
            unknown_keys.append(clean_k)
            continue
        if not isinstance(raw_v, str) or not raw_v:
            raise _preflight_error(f"url_overrides[{clean_k!r}] must be a non-empty string.")
        if _URL_UNSAFE_RE.search(raw_v):
            raise _preflight_error(
                f"url_overrides[{clean_k!r}] contains unsafe whitespace, control, or backslash characters: {raw_v!r}."
            )

        if raw_v.startswith(("https://", "http://")):
            clean_url = _validate_http_url(
                raw_v,
                allow_insecure_http=allow_insecure_http,
                allow_query=False,
            )
            parsed = urlsplit(clean_url)
            if not parsed.path or parsed.path == "/":
                raise _preflight_error(
                    f"url_overrides[{clean_k!r}] URL must include a non-empty object path: {raw_v!r}."
                )
            norm_clean_url = _canonical_url_dedup_key(clean_url)
            if canonical_base is not None and norm_clean_url.startswith(canonical_base + "/"):
                remote_key = _validate_rel_path(
                    norm_clean_url[len(canonical_base) + 1 :],
                    label=f"url_overrides[{clean_k!r}]",
                )
                target_url: str | None = clean_url
                explicit_url: str | None = None
            else:
                remote_key = _validate_rel_path(
                    parsed.path.removeprefix("/"),
                    label=f"url_overrides[{clean_k!r}]",
                )
                target_url = clean_url
                explicit_url = clean_url
        else:
            if "://" in raw_v:
                raise _preflight_error(
                    f"url_overrides[{clean_k!r}] uses unsupported scheme: {raw_v!r}."
                )
            remote_key = _validate_rel_path(raw_v, label=f"url_overrides[{clean_k!r}]")
            target_url = f"{clean_base}/{remote_key}" if clean_base is not None else None
            explicit_url = None

        if remote_key in seen_remote_keys:
            raise _preflight_error(
                f"Duplicate url_overrides remote_key {remote_key!r} mapped by both "
                f"{seen_remote_keys[remote_key]!r} and {clean_k!r}."
            )
        if target_url is not None:
            norm_url = _canonical_url_dedup_key(target_url)
            if norm_url in seen_urls:
                raise _preflight_error(
                    f"Duplicate url_overrides target URL {target_url!r} mapped by both "
                    f"{seen_urls[norm_url]!r} and {clean_k!r}."
                )
            seen_urls[norm_url] = clean_k
        seen_remote_keys[remote_key] = clean_k
        resolved[clean_k] = ResolvedUrlOverride(
            rel_path=clean_k,
            remote_key=remote_key,
            url=target_url,
            explicit_url=explicit_url,
        )

    if unknown_keys:
        raise _preflight_error(
            f"url_overrides contains unknown or non-selected parquet_rel_path(s): {sorted(unknown_keys)[:10]}."
        )
    return resolved


def _collect_contract_table_names(contract_doc: Mapping[str, Any]) -> set[str]:
    names: set[str] = set()
    doc_name = contract_doc.get("name")
    if isinstance(doc_name, str) and doc_name.strip():
        names.add(doc_name.strip())
    schema_list = contract_doc.get("schema")
    if isinstance(schema_list, list):
        for schema_obj in schema_list:
            if not isinstance(schema_obj, Mapping):
                continue
            for key in ("name", "physicalName", "id"):
                val = schema_obj.get(key)
                if isinstance(val, str) and val.strip():
                    names.add(val.strip())
    return names


def scrub_hidden_contract_relationships(
    project_doc: Mapping[str, Any],
    contracts_by_alias: Mapping[str, Mapping[str, Any]],
    public_aliases: Collection[str],
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """Non-mutating scrub removing non-public relationships from project & inline ODCS contracts.

    Removes relationships referencing any non-public dataset from BOTH:
    - ``project_doc["relationships"]`` and ``project_doc["catalog"]["relationships"]`` (if present),
    - inline ODCS ``schema[*]["relationships"]`` on every public contract,
    while preserving all valid public-to-public (and cross-catalog from public) links and
    leaving all input mappings completely unmutated.

    Returns ``(scrubbed_project_doc, scrubbed_public_contracts_by_alias)``.
    """
    public_set = frozenset(str(a) for a in public_aliases)
    public_identifiers: set[str] = set(public_set)
    public_table_names: set[str] = set(public_set)
    hidden_table_names: set[str] = set()

    artifacts = project_doc.get("artifacts")
    if isinstance(artifacts, Mapping):
        for alias, art in artifacts.items():
            if not isinstance(art, Mapping) or art.get("kind") != "dataset":
                continue
            alias_s = str(alias)
            cat_id = art.get("catalogId")
            if alias_s in public_set:
                public_identifiers.add(alias_s)
                if isinstance(cat_id, str) and cat_id.strip():
                    public_identifiers.add(cat_id.strip())
            else:
                hidden_table_names.add(alias_s)
                if isinstance(cat_id, str) and cat_id.strip():
                    hidden_table_names.add(cat_id.strip())

    for alias, c_doc in contracts_by_alias.items():
        alias_s = str(alias)
        names = _collect_contract_table_names(c_doc)
        if alias_s in public_set:
            public_table_names.add(alias_s)
            public_table_names.update(names)
            public_identifiers.update(names)
        else:
            hidden_table_names.add(alias_s)
            hidden_table_names.update(names)

    def _keep_project_rel(rel: Any) -> bool:
        if not isinstance(rel, Mapping):
            return False
        src = rel.get("source")
        tgt = rel.get("target")
        if not isinstance(src, Mapping) or not isinstance(tgt, Mapping):
            return False
        src_ds = src.get("dataset")
        if not isinstance(src_ds, str) or src_ds not in public_identifiers:
            return False
        # Cross-catalog / external targets are kept ONLY when catalog or external is truthy.
        if bool(tgt.get("catalog")) or bool(tgt.get("external")):
            return True
        tgt_ds = tgt.get("dataset")
        return isinstance(tgt_ds, str) and tgt_ds in public_identifiers

    scrubbed_project = deepcopy(dict(project_doc))
    if isinstance(scrubbed_project.get("relationships"), list):
        scrubbed_project["relationships"] = [
            r for r in scrubbed_project["relationships"] if _keep_project_rel(r)
        ]
    catalog_section = scrubbed_project.get("catalog")
    if isinstance(catalog_section, dict) and isinstance(catalog_section.get("relationships"), list):
        catalog_section["relationships"] = [
            r for r in catalog_section["relationships"] if _keep_project_rel(r)
        ]

    def _endpoint_refs_public(raw_ref: Any, *, own_properties: frozenset[str]) -> bool:
        if raw_ref is None:
            return True
        if isinstance(raw_ref, str):
            refs: list[Any] = [raw_ref]
        elif isinstance(raw_ref, list):
            if not raw_ref:
                return False
            refs = raw_ref
        else:
            # Fail closed on unrecognized endpoint types (e.g. dicts, ints, booleans).
            return False

        for ref in refs:
            if not isinstance(ref, str):
                return False
            cleaned = ref.strip()
            if not cleaned:
                return False

            if "#" in cleaned:
                prefix, frag = cleaned.split("#", 1)
                target_ref = frag.strip()
                has_file_prefix = bool(prefix.strip())
                if not target_ref:
                    return False
            else:
                target_ref = cleaned
                has_file_prefix = False

            if "/" in target_ref:
                segs = [seg.strip() for seg in target_ref.lstrip("/").split("/")]
                if len(segs) < 2 or any(not seg for seg in segs):
                    return False
                if segs[0] == "schema":
                    target_id = segs[1]
                    if target_id in hidden_table_names and target_id not in public_table_names:
                        return False
                    if target_id not in public_table_names:
                        return False
                    continue
                # Fail closed on unrecognized slash-formatted references (e.g. "hid_t/id").
                return False

            if "." in target_ref:
                head = target_ref.split(".", 1)[0].strip()
                if not head:
                    return False
                if head in hidden_table_names and head not in public_table_names:
                    return False
                if head in public_table_names:
                    continue
                if not has_file_prefix and head in own_properties:
                    continue
                # Unknown table qualifier not in the public surface -> scrub fail-closed.
                return False

            if has_file_prefix:
                return False
            if target_ref in hidden_table_names and target_ref not in public_table_names:
                return False
            if own_properties and target_ref not in own_properties and target_ref not in public_table_names:
                return False
        return True

    scrubbed_contracts: dict[str, dict[str, Any]] = {}
    for alias, c_doc in contracts_by_alias.items():
        alias_s = str(alias)
        if alias_s not in public_set:
            continue
        cloned = deepcopy(dict(c_doc))
        schema_list = cloned.get("schema")
        if isinstance(schema_list, list):
            for schema_obj in schema_list:
                if not isinstance(schema_obj, dict):
                    continue
                rels = schema_obj.get("relationships")
                if not isinstance(rels, list):
                    continue
                own_props = frozenset(
                    str(prop["name"])
                    for prop in (schema_obj.get("properties") or ())
                    if isinstance(prop, Mapping) and isinstance(prop.get("name"), str)
                )
                kept = [
                    rel
                    for rel in rels
                    if isinstance(rel, Mapping)
                    and _endpoint_refs_public(rel.get("from"), own_properties=own_props)
                    and _endpoint_refs_public(rel.get("to"), own_properties=own_props)
                ]
                if kept:
                    schema_obj["relationships"] = kept
                else:
                    schema_obj.pop("relationships", None)
        scrubbed_contracts[alias_s] = cloned

    return scrubbed_project, scrubbed_contracts


# ---------------------------------------------------------------------------
# 5. Observed Parquet Temporal & State Coverage (Metadata-First)
# ---------------------------------------------------------------------------


def _extract_years_from_value(
    val: Any,
    *,
    min_valid_year: int = 1776,
    max_valid_year: int = 2100,
) -> list[int]:
    """Extract valid calendar years from an int, integral float, date/datetime, bytes, or str."""
    if val is None or isinstance(val, bool):
        return []
    if isinstance(val, int):
        return [val] if min_valid_year <= val <= max_valid_year else []
    if isinstance(val, float):
        if not math.isfinite(val) or not val.is_integer():
            return []
        iv = int(val)
        return [iv] if min_valid_year <= iv <= max_valid_year else []
    if hasattr(val, "year") and isinstance(val.year, int):
        return [val.year] if min_valid_year <= val.year <= max_valid_year else []
    if isinstance(val, bytes):
        val = val.decode("utf-8", errors="ignore")
    if isinstance(val, str):
        found = [int(m) for m in _YEAR4_RE.findall(val)]
        return [y for y in found if min_valid_year <= y <= max_valid_year]
    return []


def _normalize_state_code(val: Any, *, col_name: str) -> str | None:
    """Normalize a 2-letter US postal code, 2-digit FIPS code, or state name to 2-letter abbr."""
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, bytes):
        raw = val.decode("utf-8", errors="ignore").strip()
    elif isinstance(val, float):
        if not math.isfinite(val) or not val.is_integer():
            return None
        raw = str(int(val))
    else:
        raw = str(val).strip()
    if not raw:
        return None
    up = raw.upper()
    if up in _STATE_NAMES:
        return up
    col_low = col_name.lower()
    if col_low in _FIPS_STATE_COLUMNS:
        digits = raw.zfill(2) if raw.isdigit() and len(raw) <= 2 else raw
        return _FIPS2_TO_STATE.get(digits)
    if col_low in _NAME_STATE_COLUMNS:
        return _STATE_NAME_TO_ABBR.get(raw.lower())
    return None


def _is_nested_arrow_type(dtype: pa.DataType) -> bool:
    return bool(
        pa.types.is_nested(dtype)
        or pa.types.is_struct(dtype)
        or pa.types.is_list(dtype)
        or pa.types.is_large_list(dtype)
        or pa.types.is_fixed_size_list(dtype)
        or pa.types.is_map(dtype)
        or pa.types.is_union(dtype)
    )


def _resolve_primitive_leaf_column(
    pf: pq.ParquetFile,
    col_name: str,
) -> tuple[int, pa.DataType] | None:
    """Resolve ``(parquet_leaf_index, arrow_type)`` iff ``col_name`` is a single primitive top-level column."""
    arrow_idx = pf.schema_arrow.get_field_index(col_name)
    if arrow_idx < 0:
        return None
    field_type = pf.schema_arrow.field(arrow_idx).type
    if _is_nested_arrow_type(field_type):
        return None
    md = pf.metadata
    if md is None or md.num_columns <= 0:
        return None
    pq_schema = md.schema
    matches = [
        i for i in range(md.num_columns)
        if pq_schema.column(i).path == col_name
    ]
    if len(matches) != 1:
        return None
    leaf_idx = matches[0]
    if md.num_row_groups > 0:
        rg0 = md.row_group(0)
        if leaf_idx >= rg0.num_columns or rg0.column(leaf_idx).path_in_schema != col_name:
            return None
    return leaf_idx, field_type


def _scan_row_group_years(
    pf: pq.ParquetFile,
    col_name: str,
    *,
    min_valid_year: int,
    max_valid_year: int,
) -> tuple[bool, int | None, int | None]:
    """Read Parquet row-group min/max stats without decoding column buffers when typed."""
    md = pf.metadata
    if md is None or md.num_row_groups == 0:
        return False, None, None
    resolved = _resolve_primitive_leaf_column(pf, col_name)
    if resolved is None:
        return False, None, None
    leaf_idx, field_type = resolved
    if not (
        pa.types.is_integer(field_type)
        or pa.types.is_floating(field_type)
        or pa.types.is_date(field_type)
        or pa.types.is_timestamp(field_type)
    ):
        return False, None, None

    lo_yr: int | None = None
    hi_yr: int | None = None
    for rg_i in range(md.num_row_groups):
        rg = md.row_group(rg_i)
        if rg.num_rows == 0:
            continue
        if leaf_idx >= rg.num_columns:
            return False, None, None
        col_chunk = rg.column(leaf_idx)
        if col_chunk.path_in_schema != col_name:
            return False, None, None
        stats = col_chunk.statistics
        if stats is None:
            return False, None, None
        if stats.has_null_count and stats.null_count == rg.num_rows:
            continue
        if not stats.has_min_max:
            return False, None, None
        lo_ys = _extract_years_from_value(
            stats.min, min_valid_year=min_valid_year, max_valid_year=max_valid_year
        )
        hi_ys = _extract_years_from_value(
            stats.max, min_valid_year=min_valid_year, max_valid_year=max_valid_year
        )
        if not lo_ys or not hi_ys:
            # Either endpoint fell outside valid year bounds (e.g. sentinel 0 or 9999);
            # fall back to scanning column values so in-range bounds are exact.
            return False, None, None
        for y in (*lo_ys, *hi_ys):
            lo_yr = y if lo_yr is None else min(lo_yr, y)
            hi_yr = y if hi_yr is None else max(hi_yr, y)
    return True, lo_yr, hi_yr


def _scan_row_group_constant_states(
    pf: pq.ParquetFile,
    col_name: str,
) -> tuple[bool, set[str]]:
    """Derive exact state codes from row-group stats when every row group has ``min == max``."""
    md = pf.metadata
    if md is None or md.num_row_groups == 0:
        return False, set()
    resolved = _resolve_primitive_leaf_column(pf, col_name)
    if resolved is None:
        return False, set()
    leaf_idx, _field_type = resolved
    states: set[str] = set()
    for rg_i in range(md.num_row_groups):
        rg = md.row_group(rg_i)
        if rg.num_rows == 0:
            continue
        if leaf_idx >= rg.num_columns:
            return False, set()
        col_chunk = rg.column(leaf_idx)
        if col_chunk.path_in_schema != col_name:
            return False, set()
        stats = col_chunk.statistics
        if stats is None:
            return False, set()
        if stats.has_null_count and stats.null_count == rg.num_rows:
            continue
        if not stats.has_min_max or stats.min != stats.max:
            return False, set()
        norm = _normalize_state_code(stats.min, col_name=col_name)
        if norm is not None:
            states.add(norm)
    return True, states


def observe_parquet_coverage(
    parquet_paths: Sequence[Path | str],
    *,
    year_columns: Sequence[str] = DEFAULT_YEAR_COLUMNS,
    date_columns: Sequence[str] = DEFAULT_DATE_COLUMNS,
    state_columns: Sequence[str] = DEFAULT_STATE_COLUMNS,
    partition_values: Sequence[Mapping[str, str]] | None = None,
    min_valid_year: int = 1776,
    max_valid_year: int = 2100,
    batch_rows: int = DEFAULT_COVERAGE_BATCH_ROWS,
) -> ParquetCoverage:
    """Derive observed min/max years and 2-letter state codes using Parquet metadata first.

    Uses Parquet row-group ``min``/``max`` statistics whenever available and exact, falling
    back cleanly to bounded column-projected batch reads (``iter_batches(columns=...)``)
    without ever loading unrelated columns.
    """
    if not parquet_paths:
        return ParquetCoverage(
            min_year=None,
            max_year=None,
            states=frozenset(),
            columns=frozenset(),
            files_scanned=0,
            used_row_group_stats=False,
        )
    if not isinstance(batch_rows, int) or isinstance(batch_rows, bool) or batch_rows < 1:
        raise CatalogError("CATALOG-PREFLIGHT", f"batch_rows must be >= 1, got {batch_rows!r}.")

    yr_min: int | None = None
    yr_max: int | None = None
    states: set[str] = set()
    all_columns: set[str] = set()
    files_scanned = 0
    used_stats = False

    def _update_year(y: int) -> None:
        nonlocal yr_min, yr_max
        yr_min = y if yr_min is None else min(yr_min, y)
        yr_max = y if yr_max is None else max(yr_max, y)

    part_states: set[str] = set()
    if partition_values is not None:
        for pv in partition_values:
            if not isinstance(pv, Mapping):
                continue
            for key, val in pv.items():
                if str(key).lower() in {"state", "state_abbr", "state_po", "st", "state_fips", "state_name"}:
                    norm = _normalize_state_code(val, col_name=str(key))
                    if norm:
                        part_states.add(norm)
        states.update(part_states)

    for raw_path in parquet_paths:
        p = Path(raw_path)
        if not p.is_file():
            continue
        try:
            pf = pq.ParquetFile(p)
        except (pa.ArrowException, OSError):
            continue
        files_scanned += 1
        arrow_schema = pf.schema_arrow
        col_names = tuple(arrow_schema.names)
        all_columns.update(col_names)
        primitive_cols = frozenset(
            field.name for field in arrow_schema if not _is_nested_arrow_type(field.type)
        )

        year_col = next((c for c in year_columns if c in primitive_cols), None)
        active_date_cols = [c for c in date_columns if c in primitive_cols][:2] if year_col is None else []
        state_col = next((c for c in state_columns if c in primitive_cols), None)

        cols_to_read: list[str] = []

        if year_col is not None:
            ok, lo, hi = _scan_row_group_years(
                pf,
                year_col,
                min_valid_year=min_valid_year,
                max_valid_year=max_valid_year,
            )
            if ok:
                used_stats = True
                if lo is not None:
                    _update_year(lo)
                if hi is not None:
                    _update_year(hi)
            else:
                cols_to_read.append(year_col)

        for dc in active_date_cols:
            ok, lo, hi = _scan_row_group_years(
                pf,
                dc,
                min_valid_year=min_valid_year,
                max_valid_year=max_valid_year,
            )
            if ok:
                used_stats = True
                if lo is not None:
                    _update_year(lo)
                if hi is not None:
                    _update_year(hi)
            else:
                cols_to_read.append(dc)

        if state_col is not None and not part_states:
            ok, st_set = _scan_row_group_constant_states(pf, state_col)
            if ok:
                used_stats = True
                states.update(st_set)
            else:
                cols_to_read.append(state_col)

        if not cols_to_read:
            continue

        year_targets = {year_col, *active_date_cols} - {None}
        try:
            for batch in pf.iter_batches(batch_size=batch_rows, columns=cols_to_read):
                for c in cols_to_read:
                    col_arr = batch.column(c).drop_null()
                    if len(col_arr) == 0:
                        continue
                    uniq_vals = pc.unique(col_arr).to_pylist()
                    if c in year_targets:
                        for v in uniq_vals:
                            for y in _extract_years_from_value(
                                v,
                                min_valid_year=min_valid_year,
                                max_valid_year=max_valid_year,
                            ):
                                _update_year(y)
                    elif c == state_col:
                        for v in uniq_vals:
                            norm = _normalize_state_code(v, col_name=c)
                            if norm:
                                states.add(norm)
        except (pa.ArrowException, OSError):
            continue

    return ParquetCoverage(
        min_year=yr_min,
        max_year=yr_max,
        states=frozenset(states),
        columns=frozenset(all_columns),
        files_scanned=files_scanned,
        used_row_group_stats=used_stats,
    )


# ---------------------------------------------------------------------------
# 6. End-to-End Verified External Descriptor Builder
# ---------------------------------------------------------------------------


def build_verified_external_descriptor(
    data_dir: Path | str,
    odcs_dir: Path | str,
    *,
    base_url: str,
    key_prefix: str = "data/",
    dataset: str | None = None,
    authority: str | None = None,
    audience: str = "public",
    purpose: str = "public-release",
    observed_at: str | None = None,
    public_only: bool = False,
    required_public_aliases: Collection[str] = (),
    partition_columns: Mapping[str, str] | None = None,
    valid_layers: Collection[str] | None = None,
    url_overrides: Mapping[str, str] | None = None,
    expected_manifest_sha256: str | None = None,
    require_lineage: bool = True,
    request_fn: RequestFn | None = None,
    user_agent: str | None = None,
    connect_timeout: float = DEFAULT_CONNECT_TIMEOUT,
    read_timeout: float = DEFAULT_READ_TIMEOUT,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
    chunk_size: int = DEFAULT_HASH_CHUNK_BYTES,
    max_workers: int = 8,
    multipart_concurrency: int = DEFAULT_MULTIPART_CONCURRENCY,
    sleep_fn: Callable[[float], None] = time.sleep,
    allow_insecure_http: bool = False,
    extensions: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Run local preflight, override validation, remote verification, and emit an inline descriptor.

    Guarantees:
    - Zero HTTP calls are issued if local preflight or URL override validation fails.
    - Every ODCS contract is embedded inline as a dict (zero host filesystem paths).
    - When ``public_only=True``, internal tables are omitted, project + inline ODCS relationships
      to non-public tables are non-mutatingly scrubbed, ODPS product ports and alternate identities
      are filtered to the public surface, and ``hidden+`` lineage chains are transitively contracted.
    """
    clean_base = _validate_http_url(
        base_url,
        allow_insecure_http=allow_insecure_http,
        allow_query=False,
    ).rstrip("/")
    if not isinstance(key_prefix, str):
        raise _preflight_error(f"key_prefix must be a string, got {key_prefix!r}.")
    if key_prefix != "":
        if _URL_UNSAFE_RE.search(key_prefix):
            raise _preflight_error(
                f"key_prefix contains unsafe whitespace, control, or backslash characters: {key_prefix!r}."
            )
        if "//" in key_prefix or key_prefix.startswith("/"):
            raise _preflight_error(
                f"key_prefix must be a clean relative prefix without leading '/' or '//': {key_prefix!r}."
            )
        stripped_prefix = key_prefix.rstrip("/")
        if not stripped_prefix:
            raise _preflight_error(f"key_prefix must not be slash-only: {key_prefix!r}.")
        _validate_rel_path(stripped_prefix, label="key_prefix")
        clean_prefix = f"{stripped_prefix}/"
    else:
        clean_prefix = ""

    # 1. Local preflight BEFORE any HTTP I/O.
    pf = preflight_local_catalog(
        data_dir,
        odcs_dir,
        expected_manifest_sha256=expected_manifest_sha256,
        require_lineage=require_lineage,
        public_only=public_only,
        partition_columns=partition_columns,
        required_public_aliases=required_public_aliases,
        valid_layers=valid_layers,
    )

    # 2. Fail-closed URL override validation BEFORE any HTTP I/O.
    known_rel_paths = frozenset(f.parquet_rel_path for f in pf.files)
    resolved_overrides = resolve_url_overrides(
        url_overrides,
        known_rel_paths,
        base_url=clean_base,
        allow_insecure_http=allow_insecure_http,
    )

    # 3. Remote object verification.
    checks: list[RemoteObjectCheck] = []
    for f in pf.files:
        ov = resolved_overrides.get(f.parquet_rel_path)
        if ov is not None:
            remote_key = ov.remote_key
            check_url = ov.url or f"{clean_base}/{remote_key}"
            explicit_url = ov.explicit_url
        else:
            remote_key = f"{clean_prefix}{f.parquet_rel_path}"
            check_url = f"{clean_base}/{remote_key}"
            explicit_url = None
        checks.append(
            RemoteObjectCheck(
                rel_path=f.parquet_rel_path,
                url=check_url,
                remote_key=remote_key,
                expected_size=f.size,
                expected_sha256=f.sha256,
                expected_md5=f.md5,
                explicit_url=explicit_url,
            )
        )

    # Verify global uniqueness of BOTH remote_key and canonical URL across ALL files pre-HTTP.
    seen_check_keys: dict[str, str] = {}
    seen_check_urls: dict[str, str] = {}
    for chk in checks:
        if chk.remote_key in seen_check_keys:
            raise _preflight_error(
                f"Duplicate resolved remote_key {chk.remote_key!r} across "
                f"{seen_check_keys[chk.remote_key]!r} and {chk.rel_path!r}."
            )
        seen_check_keys[chk.remote_key] = chk.rel_path
        norm_chk_url = _canonical_url_dedup_key(chk.url)
        if norm_chk_url in seen_check_urls:
            raise _preflight_error(
                f"Duplicate resolved remote URL {chk.url!r} across "
                f"{seen_check_urls[norm_chk_url]!r} and {chk.rel_path!r}."
            )
        seen_check_urls[norm_chk_url] = chk.rel_path

    verified_by_rel = verify_remote_objects(
        checks,
        max_workers=max_workers,
        multipart_concurrency=multipart_concurrency,
        request_fn=request_fn,
        user_agent=user_agent,
        connect_timeout=connect_timeout,
        read_timeout=read_timeout,
        max_attempts=max_attempts,
        retry_backoff_seconds=retry_backoff_seconds,
        chunk_size=chunk_size,
        sleep_fn=sleep_fn,
        allow_insecure_http=allow_insecure_http,
    )

    # 4. Non-mutating contract & project relationship scrubbing + uniform inline contract dicts.
    contracts_by_alias: dict[str, Mapping[str, Any]] = {
        alias: pf.contracts_by_path[str(ds["path"])]
        for alias, ds in pf.datasets.items()
    }
    if public_only:
        scrubbed_project, inline_contracts = scrub_hidden_contract_relationships(
            pf.project,
            contracts_by_alias,
            pf.selected_aliases,
        )
    else:
        scrubbed_project = deepcopy(dict(pf.project))
        inline_contracts = {
            alias: deepcopy(dict(contracts_by_alias[alias]))
            for alias in pf.selected_aliases
        }

    files_by_alias: dict[str, list[PreflightFileSpec]] = {}
    for f in pf.files:
        files_by_alias.setdefault(f.table_alias, []).append(f)

    tables: list[dict[str, Any]] = []
    for alias in sorted(pf.selected_aliases):
        ds = pf.datasets[alias]
        entry = pf.entries_by_contract_path[str(ds["path"])]
        alias_files = files_by_alias[alias]
        members: list[dict[str, Any]] = []
        for f in alias_files:
            vr = verified_by_rel[f.parquet_rel_path]
            member: dict[str, Any] = {
                "remote_key": vr.remote_key,
                "sha256": vr.sha256,
                "size": vr.size,
                "etag": vr.etag,
                "rows": f.row_count,
            }
            if f.mapped_partition_values:
                member["partition_values"] = dict(f.mapped_partition_values)
            if vr.explicit_url is not None:
                member["url"] = vr.explicit_url
            members.append(member)

        table_spec: dict[str, Any] = {
            "table_name": alias,
            "contract": inline_contracts[alias],
            "contract_object": str(entry.get("table_name") or alias),
            "members": members,
            "partition_keys": list(pf.partition_keys_by_alias[alias]),
        }
        if "catalogId" in ds:
            table_spec["catalog_id"] = ds["catalogId"]
        for opt_key in ("role", "origin", "model"):
            if opt_key in ds:
                table_spec[opt_key] = ds[opt_key]
        if entry.get("layer") is not None:
            table_spec["layer"] = entry["layer"]
        if "series" in ds:
            table_spec["series"] = deepcopy(ds["series"])
        tables.append(table_spec)

    catalog_section = scrubbed_project.get("catalog")
    if not isinstance(catalog_section, Mapping):
        catalog_section = {}

    raw_identities = catalog_section.get("identities") or scrubbed_project.get("identities") or ()
    identities = [
        deepcopy(dict(item))
        for item in raw_identities
        if isinstance(item, Mapping) and item.get("dataset") in pf.selected_aliases
    ]

    if isinstance(catalog_section.get("relationships"), list):
        relationships = deepcopy(catalog_section["relationships"])
    elif isinstance(scrubbed_project.get("relationships"), list):
        relationships = deepcopy(scrubbed_project["relationships"])
    else:
        relationships = []

    descriptor: dict[str, Any] = {
        "base_url": clean_base,
        "version": str(scrubbed_project.get("version") or "1.0.0"),
        "audience": audience,
        "purpose": purpose,
        "tables": tables,
        "relationships": relationships,
        "derivations": [dict(d) for d in pf.derivations],
    }
    if catalog_section.get("id"):
        descriptor["catalog_id"] = str(catalog_section["id"])
    if scrubbed_project.get("id"):
        descriptor["project_id"] = str(scrubbed_project["id"])
    if dataset is not None:
        descriptor["dataset"] = dataset
    elif scrubbed_project.get("dataset"):
        descriptor["dataset"] = str(scrubbed_project["dataset"])
    if authority is not None:
        descriptor["authority"] = authority
    elif scrubbed_project.get("authority"):
        descriptor["authority"] = str(scrubbed_project["authority"])
    if observed_at is not None:
        descriptor["observed_at"] = observed_at
    if identities:
        descriptor["identities"] = identities
    if pf.products is not None:
        descriptor["products"] = deepcopy(dict(pf.products))
    elif pf.legacy_product is not None:
        descriptor["product"] = deepcopy(pf.legacy_product)
    if extensions is not None:
        descriptor["extensions"] = deepcopy(dict(extensions))
    return descriptor


__all__ = [
    "DEFAULT_CONNECT_TIMEOUT",
    "DEFAULT_COVERAGE_BATCH_ROWS",
    "DEFAULT_DATE_COLUMNS",
    "DEFAULT_HASH_CHUNK_BYTES",
    "DEFAULT_HTTP_USER_AGENT",
    "DEFAULT_MAX_ATTEMPTS",
    "DEFAULT_MULTIPART_CONCURRENCY",
    "DEFAULT_READ_TIMEOUT",
    "DEFAULT_RETRY_BACKOFF_SECONDS",
    "DEFAULT_STATE_COLUMNS",
    "DEFAULT_YEAR_COLUMNS",
    "RETRYABLE_HTTP_STATUS_CODES",
    "LocalPreflightResult",
    "ParquetCoverage",
    "PreflightFileSpec",
    "PublicLineageProjection",
    "RemoteHttpResponse",
    "RemoteObjectCheck",
    "RemoteTransportError",
    "RemoteVerificationResult",
    "RequestFn",
    "ResolvedUrlOverride",
    "StdlibHttpTransport",
    "assert_dag_tarjan",
    "build_verified_external_descriptor",
    "canonical_json_sha256",
    "file_sha256",
    "normalize_strong_etag",
    "observe_parquet_coverage",
    "parse_hive_partition_values",
    "preflight_local_catalog",
    "project_public_lineage",
    "resolve_url_overrides",
    "scrub_hidden_contract_relationships",
    "stream_hash_file",
    "verify_remote_objects",
    "verify_remote_parquet_object",
]
