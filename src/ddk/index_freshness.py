"""Compare live catalog releases against search, exact-key, and graph index metadata."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from hashlib import sha256
import os
from pathlib import Path
import re
import tempfile
from typing import Any
import urllib.error
from urllib.parse import urlsplit
import urllib.request

from .catalog_access import CatalogError
from .catalog_query import column_use, defined_column_kind, disclosed_dataset_field_paths
from .documents import CodedError, DocumentError, ResourceLimit, json_dumps, parse_json
from .index_ports import LEGACY_ROW_SEARCH_SCHEMA, V2_MANIFEST_SCHEMA
from .publication import (
    POINTER_SCHEMA_VERSION,
    _NoRedirectHttpHandler,
    _safe_rel_path,
    _validate_external_http_url,
)

REPORT_SCHEMA = "ddk-index-freshness-v1"
USER_AGENT = "ddk-index-freshness/0.1"
_ASSEMBLY_EXT = "urn:ddk:catalog:assembly"
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_JOIN_PARTS = ("source", "target", "match", "nulls", "when", "rule")

MAX_POINTER_BYTES = 1 << 20
MAX_CAPABILITIES_BYTES = 4 << 20
MAX_MANIFEST_BYTES = 16 << 20
MAX_CATALOG_BYTES = 16 << 20
DEFAULT_TIMEOUT_SECONDS = 20.0

OFFER_PLANES = ("rowSearch", "exactKeyIndex", "graphIndex")
FRESHNESS_STATUSES = ("fresh", "older_index", "catalog_mismatch", "unknown", "unreachable")
STALE_STATUSES = frozenset({"older_index", "catalog_mismatch"})
DEGRADED_STATUSES = frozenset({"unknown", "unreachable"})
_ROW_SEARCH_UNKNOWN_REASONS = frozenset({"invalid_table_metadata", "invalid_column_metadata"})
_ROW_SEARCH_SHARD_VOLATILE_KEYS = frozenset({"index", "shardId", "rows", "long"})
DEFAULT_SUPER_INDEX_ALIAS = "all-titles"


@dataclass(frozen=True)
class HttpResult:
    """Bounded HTTP GET response returned by an injected transport."""

    status: int
    body: bytes
    error: str | None = None


HttpFetch = Callable[[str, int, float], HttpResult]


@dataclass(frozen=True)
class TableFreshness:
    """Freshness result for one indexed table or graph node table."""

    dataset: str
    status: str
    reason: str
    indexed_version_id: str | None = None
    current_version_id: str | None = None
    live: bool | None = None
    facets_would_refuse: bool | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"dataset": self.dataset, "status": self.status, "reason": self.reason}
        for key, value in (
            ("indexedVersionId", self.indexed_version_id),
            ("currentVersionId", self.current_version_id),
            ("live", self.live),
            ("facetsWouldRefuse", self.facets_would_refuse),
        ):
            if value is not None:
                out[key] = value
        return out


@dataclass(frozen=True)
class OfferFreshness:
    """Freshness result for one catalog index plane (rowSearch, exactKeyIndex, or graphIndex)."""

    catalog: str
    plane: str
    endpoint_url: str
    resolved_url: str | None
    status: str
    reason: str
    index_schema: str | None = None
    index_catalog_sha256: str | None = None
    current_catalog_sha256: str | None = None
    current_release_id: str | None = None
    release_digest: str | None = None
    facets_status: str | None = None
    tables: tuple[TableFreshness, ...] = ()
    issues: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "catalog": self.catalog,
            "plane": self.plane,
            "endpointUrl": self.endpoint_url,
            "resolvedUrl": self.resolved_url,
            "status": self.status,
            "reason": self.reason,
        }
        for key, value in (
            ("indexSchema", self.index_schema),
            ("indexCatalogSha256", self.index_catalog_sha256),
            ("currentCatalogSha256", self.current_catalog_sha256),
            ("currentReleaseId", self.current_release_id),
            ("releaseDigest", self.release_digest),
            ("facetsStatus", self.facets_status),
        ):
            if value is not None:
                out[key] = value
        if self.tables:
            out["tables"] = [table.to_dict() for table in self.tables]
        if self.issues:
            out["issues"] = list(self.issues)
        return out


@dataclass(frozen=True)
class CatalogPointerState:
    """Live release metadata resolved from a catalog's current pointer or pinned URL."""

    catalog: str
    status: str
    reason: str
    source: str
    pointer_url: str
    release_id: str | None = None
    catalog_sha256: str | None = None
    catalog_url: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "catalog": self.catalog,
            "status": self.status,
            "reason": self.reason,
            "source": self.source,
            "pointerUrl": self.pointer_url,
        }
        for key, value in (
            ("releaseId", self.release_id),
            ("catalogSha256", self.catalog_sha256),
            ("catalogUrl", self.catalog_url),
        ):
            if value is not None:
                out[key] = value
        return out


@dataclass(frozen=True)
class FreshnessReport:
    """Aggregate freshness report across all checked catalogs and index offers."""

    overall_status: str
    checked_at: str | None
    counts: Mapping[str, int]
    catalogs: tuple[CatalogPointerState, ...]
    offers: tuple[OfferFreshness, ...]

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "schema_version": REPORT_SCHEMA,
            "overallStatus": self.overall_status,
            "counts": dict(self.counts),
            "catalogs": [item.to_dict() for item in self.catalogs],
            "offers": [offer.to_dict() for offer in self.offers],
        }
        if self.checked_at is not None:
            out["checkedAt"] = self.checked_at
        return out


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and bool(_HEX64_RE.fullmatch(value))


def _is_internal_host(host: str | None) -> bool:
    return bool(host) and host.lower().rstrip(".").endswith(".internal")


def _default_http_fetch(url: str, max_bytes: int, timeout: float, *, allow_insecure_http: bool = False) -> HttpResult:
    try:
        clean_url = _validate_external_http_url(url, allow_insecure_http=allow_insecure_http, allow_query=True)
    except CatalogError as exc:
        return HttpResult(status=0, body=b"", error=str(exc))
    opener = urllib.request.build_opener(_NoRedirectHttpHandler())
    request = urllib.request.Request(
        clean_url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
        method="GET",
    )
    try:
        with opener.open(request, timeout=timeout) as response:
            status = int(getattr(response, "status", 200))
            data = response.read(max_bytes + 1)
            if len(data) > max_bytes:
                return HttpResult(status=status, body=b"", error=f"response exceeded {max_bytes} byte limit")
            return HttpResult(status=status, body=data)
    except urllib.error.HTTPError as exc:
        return HttpResult(status=int(exc.code), body=b"", error=f"HTTP {exc.code}: {exc.reason}")
    except (CatalogError, urllib.error.URLError, TimeoutError, OSError) as exc:
        return HttpResult(status=0, body=b"", error=str(exc))


def make_http_fetch(*, allow_insecure_http: bool = False) -> HttpFetch:
    """Create the default bounded, non-redirecting urllib HTTP fetch adapter."""

    def _fetch(url: str, max_bytes: int, timeout: float) -> HttpResult:
        return _default_http_fetch(url, max_bytes, timeout, allow_insecure_http=allow_insecure_http)

    return _fetch


def write_text_atomic(path: Path | str, text: str) -> None:
    """Replace a UTF-8 text file atomically via temp file + fsync + os.replace."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix=f".{target.name}.", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _exact_json_equal(left: Any, right: Any) -> bool:
    """Compare decoded JSON values strictly so booleans never match integers."""
    if type(left) is not type(right):
        return False
    if isinstance(left, list):
        return len(left) == len(right) and all(_exact_json_equal(a, b) for a, b in zip(left, right))
    if isinstance(left, Mapping):
        return set(left) == set(right) and all(_exact_json_equal(left[k], right[k]) for k in left)
    return left == right


def _safe_remote_url(base_url: str, remote_key: Any) -> str | None:
    if not isinstance(remote_key, str) or any(ch in remote_key for ch in ("?", "#", "\\")):
        return None
    try:
        safe_key = _safe_rel_path(remote_key, allow_equals=True)
        parsed = urlsplit(base_url)
    except (CatalogError, ValueError):
        return None
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}/{safe_key}"


def _parse_json_object(body: bytes) -> tuple[dict[str, Any] | None, str | None]:
    try:
        value = parse_json(body)
    except (DocumentError, ResourceLimit, UnicodeDecodeError, ValueError) as exc:
        return None, f"invalid JSON: {exc}"
    if not isinstance(value, dict):
        return None, "expected JSON object"
    return value, None


def _resolve_endpoint_url(
    catalog: str,
    offer_url: str,
    *,
    index_base_url: str | None,
    index_url_overrides: Mapping[str, str],
) -> tuple[str | None, str | None]:
    if catalog in index_url_overrides:
        return index_url_overrides[catalog].rstrip("/"), None
    try:
        parsed = urlsplit(offer_url)
    except ValueError:
        return None, f"malformed offer URL {offer_url!r}"
    if _is_internal_host(parsed.hostname):
        if not index_base_url:
            return None, f"internal Service Binding host {parsed.hostname} is unreachable; pass --index-base-url or --index-url"
        path = parsed.path if parsed.path.startswith("/") else f"/{parsed.path}"
        return f"{index_base_url.rstrip('/')}{path}".rstrip("/"), None
    return offer_url.rstrip("/"), None


def _dataset_key_columns(catalog: Mapping[str, Any], dataset: Mapping[str, Any]) -> list[str]:
    identities = catalog.get("identities")
    if not isinstance(identities, list):
        return []
    targets = (dataset.get("alias"), dataset.get("id"))
    for entry in identities:
        if isinstance(entry, Mapping) and entry.get("kind") == "key" and entry.get("dataset") in targets:
            fields = entry.get("fields")
            if not isinstance(fields, list):
                return []
            return [
                col
                for item in fields
                if isinstance(item, Mapping)
                and isinstance(path := item.get("path"), list)
                and len(path) == 1
                and isinstance(path[0], Mapping)
                and isinstance(col := path[0].get("field"), str)
            ]
    return []


def _is_parquet_representation(rep: Mapping[str, Any]) -> bool:
    media = str(rep.get("mediaType") or "").lower()
    loc = str(rep.get("location") or "").lower()
    kind = str(rep.get("kind") or "").lower()
    return "parquet" in media or loc.endswith(".parquet") or kind == "parquet" or isinstance(rep.get("members"), list)


def _current_version_id(catalog: Mapping[str, Any], dataset: Mapping[str, Any]) -> str | None:
    """Resolve the dataset's active versionId matching viewer read-binding semantics."""
    targets = (dataset.get("alias"), dataset.get("id"))
    versions = catalog.get("versions")
    if not isinstance(versions, list):
        return None
    candidates = [v for v in versions if isinstance(v, Mapping) and v.get("dataset") in targets]
    if not candidates:
        return None
    ds_version_ids = {v["id"] for v in candidates if isinstance(v.get("id"), str)}
    releases = [r for r in (catalog.get("releases") or ()) if isinstance(r, Mapping)]
    selections = [s for s in (catalog.get("selections") or ()) if isinstance(s, Mapping)]

    def _release_members(release_id: Any) -> set[str] | None:
        rel = next((r for r in releases if r.get("id") == release_id), None)
        members = rel.get("members") if isinstance(rel, Mapping) else None
        if isinstance(members, list) and any(m in ds_version_ids for m in members):
            return {m for m in members if isinstance(m, str)}
        return None

    member_set: set[str] | None = None
    cur_sel = catalog.get("currentSelection")
    if isinstance(cur_sel, Mapping):
        for sel in selections:
            if sel.get("authority") == cur_sel.get("authority") and sel.get("purpose") == cur_sel.get("purpose"):
                if (found := _release_members(sel.get("release"))) is not None:
                    member_set = found
                    break
    if member_set is None and len(selections) == 1:
        member_set = _release_members(selections[0].get("release"))
    if member_set is None:
        complete = [
            r for r in releases
            if r.get("membership") == "complete"
            and isinstance(r.get("members"), list)
            and any(m in ds_version_ids for m in r["members"])
        ]
        if len(complete) == 1:
            member_set = {m for m in complete[0]["members"] if isinstance(m, str)}
    if member_set is not None:
        candidates = [v for v in candidates if v.get("id") in member_set] or candidates

    reps = [r for r in (catalog.get("representations") or ()) if isinstance(r, Mapping)]
    present = [v for v in candidates if v.get("retention") == "present" and v.get("referenceDisclosure") != "withheld"]
    version_id: str | None = None
    if present:
        with_parquet = [
            v for v in present
            if any(
                r.get("version") == v.get("id")
                and r.get("availability") == "available"
                and _is_parquet_representation(r)
                for r in reps
            )
        ]
        with_any = [
            v for v in present
            if any(r.get("version") == v.get("id") and r.get("availability") == "available" for r in reps)
        ]
        pool = with_parquet or with_any or present
        if len(pool) == 1 and isinstance(pool[0].get("id"), str):
            version_id = pool[0]["id"]
    elif len(candidates) == 1 and isinstance(candidates[0].get("id"), str):
        version_id = candidates[0]["id"]

    # Match viewer read-binding.ts: a version with zero representations refuses with binding_mismatch.
    if version_id is None or not any(r.get("version") == version_id for r in reps):
        return None
    return version_id


def _dataset_disclosure_rules(catalog: Mapping[str, Any], dataset: Mapping[str, Any]) -> tuple[set[str] | None, set[str]]:
    """Return ``(allowed_whole_columns_or_none, withheld_columns)``, failing closed for non-local audiences."""
    if dataset.get("disclosure") == "withheld":
        return set(), set()
    assembly = (catalog.get("extensions") or {}).get(_ASSEMBLY_EXT)
    assembly_map = assembly if isinstance(assembly, Mapping) else {}
    alias = dataset.get("alias")
    definitions = assembly_map.get("datasetDefinitions")
    definition = definitions.get(alias) if isinstance(definitions, Mapping) and isinstance(alias, str) else {}
    definition_map = definition if isinstance(definition, Mapping) else {}
    prop_by_name = {
        prop["name"]: prop
        for prop in (definition_map.get("properties") if isinstance(definition_map.get("properties"), list) else ())
        if isinstance(prop, Mapping) and isinstance(prop.get("name"), str)
    }
    withheld = {
        col
        for col in (*(dataset.get("withheldColumns") or ()), *(definition_map.get("withheldColumns") or ()))
        if isinstance(col, str) and col
    }
    if catalog.get("audience") == "local":
        return (set(prop_by_name) - withheld if (withheld and prop_by_name) else None), withheld
    if not isinstance(assembly_map.get("disclosedDefinitionPaths"), Mapping):
        return set(), withheld
    paths = disclosed_dataset_field_paths({**catalog, "audience": "public"}, dict(dataset)) or []
    allowed = {
        name
        for name in {path[0]["field"] for path in paths}
        if column_use(paths, name, defined_column_kind(prop_by_name.get(name))) == "whole"
    }
    return allowed, withheld


def _columns_disclosed(
    catalog: Mapping[str, Any],
    dataset: Mapping[str, Any],
    columns: Sequence[Any],
    *,
    require_nonempty: bool,
) -> bool:
    if require_nonempty and not columns:
        return False
    allowed, withheld = _dataset_disclosure_rules(catalog, dataset)
    if any(not isinstance(col, str) or col in withheld for col in columns):
        return False
    return allowed is None or all(col in allowed for col in columns)


def _join_of(link: Mapping[str, Any]) -> dict[str, Any]:
    parts = {name: link[name] for name in _JOIN_PARTS if name in link}
    target = parts.get("target")
    if isinstance(target, Mapping):
        parts["target"] = {key: val for key, val in target.items() if key != "limitations"}
    return parts


def _link_matches(catalog: Mapping[str, Any], edge: Any) -> bool:
    if not isinstance(edge, Mapping) or not isinstance(edge.get("link"), Mapping):
        return False
    relationships = catalog.get("relationships")
    if not isinstance(relationships, list):
        return False
    current = next((rel for rel in relationships if isinstance(rel, Mapping) and rel.get("id") == edge.get("id")), None)
    return isinstance(current, Mapping) and _exact_json_equal(_join_of(current), _join_of(edge["link"]))


def _check_table_entry(
    catalog: Mapping[str, Any] | None,
    entry: Any,
    *,
    dataset_name: str,
    check_columns: bool = False,
    check_edge_columns: bool = False,
) -> tuple[str | None, str | None, str | None, bool | None]:
    if not isinstance(entry, Mapping):
        return "missing_table", None, None, None
    dataset_id, version_id, indexed_key, live = (
        entry.get("datasetId"), entry.get("versionId"), entry.get("key"), entry.get("live"),
    )
    live_flag = live if type(live) is bool else None
    if not isinstance(dataset_id, str) or not isinstance(version_id, str) or not isinstance(indexed_key, list):
        return "invalid_table_metadata", version_id if isinstance(version_id, str) else None, None, live_flag
    if live is not False:
        return "live_file_unverified", version_id, None, live_flag
    if catalog is None:
        return None, version_id, version_id, False

    datasets = catalog.get("datasets")
    dataset = next(
        (ds for ds in (datasets if isinstance(datasets, list) else ()) if isinstance(ds, Mapping) and ds.get("id") == dataset_id),
        None,
    )
    if not isinstance(dataset, Mapping) or dataset.get("alias") != dataset_name:
        return "dataset_missing_or_renamed", version_id, None, False
    declared_key = _dataset_key_columns(catalog, dataset)
    current_version = _current_version_id(catalog, dataset)
    if declared_key and not _exact_json_equal(declared_key, indexed_key):
        return "key_changed", version_id, current_version, False
    if current_version is None:
        return "current_version_unknown", version_id, None, False
    if current_version != version_id:
        return "version_changed", version_id, current_version, False
    if check_columns:
        columns = entry.get("columns")
        if not isinstance(columns, list):
            return "invalid_column_metadata", version_id, current_version, False
        if not _columns_disclosed(catalog, dataset, columns, require_nonempty=True):
            return "column_withheld", version_id, current_version, False
    if check_edge_columns:
        edge_columns = entry.get("edgeColumns")
        if not isinstance(edge_columns, list):
            return "invalid_edge_column_metadata", version_id, current_version, False
        if not _columns_disclosed(catalog, dataset, edge_columns, require_nonempty=False):
            return "edge_column_withheld", version_id, current_version, False
    return None, version_id, current_version, False


def _offer_result(
    *,
    catalog: str,
    plane: str,
    offer_url: str,
    resolved_url: str | None,
    status: str,
    reason: str,
    catalog_state: CatalogPointerState | None = None,
    caps_doc: Mapping[str, Any] | None = None,
    release_digest: str | None = None,
    facets_status: str | None = None,
    tables: Sequence[TableFreshness] = (),
    issues: Sequence[str] = (),
) -> OfferFreshness:
    caps = caps_doc if isinstance(caps_doc, Mapping) else {}
    return OfferFreshness(
        catalog=catalog,
        plane=plane,
        endpoint_url=offer_url,
        resolved_url=resolved_url,
        status=status,
        reason=reason,
        index_schema=caps.get("schema_version") if isinstance(caps.get("schema_version"), str) else None,
        index_catalog_sha256=caps.get("catalogSha256") if _is_hex64(caps.get("catalogSha256")) else None,
        current_catalog_sha256=catalog_state.catalog_sha256 if catalog_state else None,
        current_release_id=catalog_state.release_id if catalog_state else None,
        release_digest=release_digest if _is_hex64(release_digest) else None,
        facets_status=facets_status,
        tables=tuple(tables),
        issues=tuple(issues),
    )


def _collapse_sharded_search_entries(matches: Sequence[Mapping[str, Any]]) -> Mapping[str, Any] | None:
    """Return a representative entry when multiple rowSearch entries are identical horizontal shards."""
    if not matches:
        return None
    if len(matches) == 1:
        return matches[0]
    first = matches[0]
    first_identity = {k: v for k, v in first.items() if k not in _ROW_SEARCH_SHARD_VOLATILE_KEYS}
    for entry in matches[1:]:
        entry_identity = {k: v for k, v in entry.items() if k not in _ROW_SEARCH_SHARD_VOLATILE_KEYS}
        if not _exact_json_equal(first_identity, entry_identity):
            return None
    if any("shardId" in entry for entry in matches):
        shard_ids: set[int] = set()
        for entry in matches:
            sid = entry.get("shardId")
            if type(sid) is not int or sid < 0 or sid in shard_ids:
                return None
            shard_ids.add(sid)
    if any("index" in entry for entry in matches):
        digests: set[str] = set()
        for entry in matches:
            digest = entry.get("index")
            if not _is_hex64(digest) or digest in digests:
                return None
            digests.add(digest)
    return first


def _index_tables_by_dataset(entries: Sequence[Any]) -> dict[str, list[Mapping[str, Any]]]:
    by_dataset: dict[str, list[Mapping[str, Any]]] = {}
    for item in entries:
        if isinstance(item, Mapping) and isinstance(item.get("dataset"), str):
            by_dataset.setdefault(item["dataset"], []).append(item)
    return by_dataset


def _compare_table_plane(
    *,
    plane: str,
    table_key: str,
    stale_status: str,
    missing_reason: str,
    empty_reason: str,
    multi_issue_reason: str,
    fresh_reason: str,
    catalog_alias: str,
    offer_url: str,
    resolved_url: str,
    offer_tables: Sequence[str],
    has_facets: bool,
    caps_doc: Mapping[str, Any],
    catalog_state: CatalogPointerState,
    catalog_doc: Mapping[str, Any] | None,
) -> OfferFreshness:
    raw_list = caps_doc["tables"].get(table_key)
    if not isinstance(raw_list, list):
        return _offer_result(
            catalog=catalog_alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url,
            status="unknown", reason=missing_reason, catalog_state=catalog_state, caps_doc=caps_doc,
        )
    by_dataset = _index_tables_by_dataset(raw_list)
    target_names = list(offer_tables) if offer_tables else sorted(by_dataset)
    if not target_names:
        return _offer_result(
            catalog=catalog_alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url,
            status="unknown", reason=empty_reason, catalog_state=catalog_state, caps_doc=caps_doc,
        )
    same_digest = caps_doc.get("catalogSha256") == catalog_state.catalog_sha256
    is_search = plane == "rowSearch"
    table_results: list[TableFreshness] = []
    issues: list[str] = []
    any_stale = any_unknown = any_facets_refused = False
    for name in target_names:
        matches = by_dataset.get(name, [])
        if not matches:
            table_results.append(TableFreshness(name, stale_status, "missing_table", facets_would_refuse=True if has_facets else None))
            any_stale, any_facets_refused = True, any_facets_refused or has_facets
            issues.append(f"{name}: missing_table")
            continue
        selected_entry: Mapping[str, Any] | None
        if len(matches) == 1:
            selected_entry = matches[0]
        elif is_search:
            selected_entry = _collapse_sharded_search_entries(matches)
        else:
            selected_entry = None
        if selected_entry is None:
            table_results.append(TableFreshness(name, stale_status, "duplicate_table", facets_would_refuse=True if has_facets else None))
            any_stale, any_facets_refused = True, any_facets_refused or has_facets
            issues.append(f"{name}: duplicate_table")
            continue
        reason, idx_ver, cur_ver, live = _check_table_entry(
            None if same_digest else catalog_doc,
            selected_entry,
            dataset_name=name,
            check_columns=is_search and not same_digest,
        )
        if reason is None:
            table_results.append(TableFreshness(name, "fresh", "current", idx_ver, cur_ver, live, False if has_facets else None))
        elif is_search and reason in _ROW_SEARCH_UNKNOWN_REASONS:
            table_results.append(TableFreshness(name, "unknown", reason, idx_ver, cur_ver, live, True if has_facets else None))
            any_unknown, any_facets_refused = True, any_facets_refused or has_facets
            issues.append(f"{name}: {reason}")
        else:
            table_results.append(TableFreshness(name, stale_status, reason, idx_ver, cur_ver, live, True if has_facets else None))
            any_stale, any_facets_refused = True, any_facets_refused or has_facets
            issues.append(f"{name}: {reason}")

    if any_stale:
        status = stale_status
        summary = multi_issue_reason if len(issues) > 1 else issues[0].split(": ", 1)[1]
    elif any_unknown:
        status, summary = "unknown", "search_tables_unknown"
    else:
        status = "fresh"
        summary = "catalog_sha256_match" if same_digest else fresh_reason
    facets_status = ("catalog_mismatch" if any_facets_refused else "fresh") if has_facets else None
    return _offer_result(
        catalog=catalog_alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url,
        status=status, reason=summary, catalog_state=catalog_state, caps_doc=caps_doc,
        facets_status=facets_status, tables=table_results, issues=issues,
    )


def _compare_graph_offer(
    *,
    catalog_alias: str,
    offer_url: str,
    resolved_url: str,
    caps_doc: Mapping[str, Any],
    catalog_state: CatalogPointerState,
    catalog_doc: Mapping[str, Any] | None,
) -> OfferFreshness:
    graph = caps_doc["tables"].get("graph")
    if not isinstance(graph, Mapping):
        return _offer_result(
            catalog=catalog_alias, plane="graphIndex", offer_url=offer_url, resolved_url=resolved_url,
            status="catalog_mismatch", reason="missing_graph_tables", catalog_state=catalog_state,
            caps_doc=caps_doc, issues=("graph: missing_graph_tables",),
        )
    nodes, edges, left_out = graph.get("nodeTables"), graph.get("edgeTypes"), graph.get("linksLeftOut")
    if not isinstance(left_out, list):
        return _offer_result(
            catalog=catalog_alias, plane="graphIndex", offer_url=offer_url, resolved_url=resolved_url,
            status="catalog_mismatch", reason="missing_links_left_out", catalog_state=catalog_state,
            caps_doc=caps_doc, issues=("graph: index built without linksLeftOut",),
        )
    if not isinstance(nodes, list) or not nodes or not isinstance(edges, list) or not edges:
        return _offer_result(
            catalog=catalog_alias, plane="graphIndex", offer_url=offer_url, resolved_url=resolved_url,
            status="catalog_mismatch", reason="empty_graph_definition", catalog_state=catalog_state,
            caps_doc=caps_doc, issues=("graph: empty nodeTables or edgeTypes",),
        )
    same_digest = caps_doc.get("catalogSha256") == catalog_state.catalog_sha256
    table_results: list[TableFreshness] = []
    issues: list[str] = []
    for node in nodes:
        if not isinstance(node, Mapping):
            table_results.append(TableFreshness("<invalid>", "catalog_mismatch", "invalid_node"))
            issues.append("graph node: invalid_node")
            continue
        if node.get("external") is True:
            continue
        ds_name = node.get("dataset") if isinstance(node.get("dataset"), str) else "<unknown>"
        reason, idx_ver, cur_ver, live = _check_table_entry(
            None if same_digest else catalog_doc, node, dataset_name=ds_name, check_edge_columns=not same_digest,
        )
        if reason is None:
            table_results.append(TableFreshness(ds_name, "fresh", "current", idx_ver, cur_ver, live))
        else:
            table_results.append(TableFreshness(ds_name, "catalog_mismatch", reason, idx_ver, cur_ver, live))
            issues.append(f"{ds_name}: {reason}")

    if not same_digest and catalog_doc is not None:
        for edge in edges:
            if not _link_matches(catalog_doc, edge):
                edge_id = edge.get("id") if isinstance(edge, Mapping) else "<invalid>"
                issues.append(f"edge {edge_id}: edge_changed")
        rel_list = catalog_doc.get("relationships") if isinstance(catalog_doc.get("relationships"), list) else []
        rel_ids = {rel["id"] for rel in rel_list if isinstance(rel, Mapping) and isinstance(rel.get("id"), str)}
        known_ids = {item["id"] for item in (*edges, *left_out) if isinstance(item, Mapping) and isinstance(item.get("id"), str)}
        for missing_id in sorted(rel_ids - known_ids):
            issues.append(f"edge {missing_id}: unseen_relationship")
        for skipped in left_out:
            if not isinstance(skipped, Mapping):
                issues.append("linksLeftOut: invalid_entry")
            elif skipped.get("id") in rel_ids and not _link_matches(catalog_doc, skipped):
                issues.append(f"edge {skipped.get('id')}: left_out_relationship_changed")

    status = "catalog_mismatch" if issues else "fresh"
    summary = (
        ("graph_mismatch" if len(issues) > 1 else issues[0].split(": ", 1)[1])
        if issues
        else ("catalog_sha256_match" if same_digest else "graph_matches_current_release")
    )
    return _offer_result(
        catalog=catalog_alias, plane="graphIndex", offer_url=offer_url, resolved_url=resolved_url,
        status=status, reason=summary, catalog_state=catalog_state, caps_doc=caps_doc,
        tables=table_results, issues=issues,
    )


def _fetch_catalog_state(
    alias: str,
    entry: Mapping[str, Any],
    fetch: HttpFetch,
    timeout: float,
) -> tuple[CatalogPointerState, bytes | None]:
    current_url = entry.get("current")
    if isinstance(current_url, str) and current_url:
        ptr_res = fetch(current_url, MAX_POINTER_BYTES, timeout)
        if ptr_res.error is not None or ptr_res.status != 200:
            return CatalogPointerState(alias, "unreachable", ptr_res.error or f"HTTP {ptr_res.status}", "current_pointer", current_url), None
        ptr_doc, parse_err = _parse_json_object(ptr_res.body)
        if parse_err or ptr_doc is None:
            return CatalogPointerState(alias, "unknown", parse_err or "invalid pointer", "current_pointer", current_url), None
        if ptr_doc.get("schema_version") != POINTER_SCHEMA_VERSION:
            return CatalogPointerState(
                alias, "unknown", f"unsupported pointer schema_version {ptr_doc.get('schema_version')!r}", "current_pointer", current_url,
            ), None
        rm_ref = ptr_doc.get("release_manifest")
        rm_sha = rm_ref.get("sha256") if isinstance(rm_ref, Mapping) else None
        rm_url = _safe_remote_url(current_url, rm_ref.get("remote_key") if isinstance(rm_ref, Mapping) else None)
        if not rm_url:
            return CatalogPointerState(alias, "unknown", "pointer missing valid release_manifest.remote_key", "current_pointer", current_url), None
        if not _is_hex64(rm_sha):
            return CatalogPointerState(alias, "unknown", "pointer missing valid release_manifest.sha256", "current_pointer", current_url), None
        rm_res = fetch(rm_url, MAX_MANIFEST_BYTES, timeout)
        rel_id = ptr_doc.get("release_id") if isinstance(ptr_doc.get("release_id"), str) else None
        if rm_res.error is not None or rm_res.status != 200:
            return CatalogPointerState(alias, "unreachable", rm_res.error or f"HTTP {rm_res.status} fetching release manifest", "current_pointer", current_url, rel_id), None
        if sha256(rm_res.body).hexdigest() != rm_sha:
            return CatalogPointerState(alias, "unknown", "release_manifest_digest_mismatch", "current_pointer", current_url, rel_id), None
        rm_doc, rm_err = _parse_json_object(rm_res.body)
        if rm_err or rm_doc is None:
            return CatalogPointerState(alias, "unknown", rm_err or "invalid release manifest", "current_pointer", current_url, rel_id), None
        artifacts = rm_doc.get("catalog_artifacts")
        cat_art = next(
            (a for a in (artifacts if isinstance(artifacts, list) else ()) if isinstance(a, Mapping) and a.get("name") == "catalog.ddk.json"),
            None,
        )
        cat_sha = cat_art.get("sha256") if isinstance(cat_art, Mapping) else None
        cat_url = _safe_remote_url(current_url, cat_art.get("remote_key") if isinstance(cat_art, Mapping) else None)
        if not _is_hex64(cat_sha):
            return CatalogPointerState(alias, "unknown", "release manifest missing valid catalog.ddk.json sha256", "current_pointer", current_url, rel_id), None
        manifest_rel = rm_doc.get("release_id") if isinstance(rm_doc.get("release_id"), str) else rel_id
        return CatalogPointerState(alias, "ok", "resolved", "current_pointer", current_url, manifest_rel, cat_sha, cat_url), None

    pinned_url = entry.get("url")
    if isinstance(pinned_url, str) and pinned_url:
        cat_res = fetch(pinned_url, MAX_CATALOG_BYTES, timeout)
        if cat_res.error is not None or cat_res.status != 200:
            return CatalogPointerState(alias, "unreachable", cat_res.error or f"HTTP {cat_res.status}", "pinned_url", pinned_url), None
        return CatalogPointerState(alias, "ok", "resolved_from_pinned_url", "pinned_url", pinned_url, catalog_sha256=sha256(cat_res.body).hexdigest(), catalog_url=pinned_url), cat_res.body
    return CatalogPointerState(alias, "unknown", "catalog entry has neither current nor url", "missing", ""), None


def _fetch_catalog_document(
    state: CatalogPointerState,
    prefetched: bytes | None,
    fetch: HttpFetch,
    timeout: float,
) -> tuple[dict[str, Any] | None, str, str]:
    if prefetched is not None:
        raw = prefetched
    else:
        if not state.catalog_url:
            return None, "unknown", "catalog_url_missing"
        res = fetch(state.catalog_url, MAX_CATALOG_BYTES, timeout)
        if res.error is not None or res.status != 200:
            return None, "unreachable", res.error or f"HTTP {res.status} fetching catalog.ddk.json"
        raw = res.body
    if state.catalog_sha256 and sha256(raw).hexdigest() != state.catalog_sha256:
        return None, "unknown", "catalog_digest_mismatch"
    doc, parse_err = _parse_json_object(raw)
    if parse_err or doc is None:
        return None, "unknown", parse_err or "invalid catalog document"
    return doc, "ok", "ok"


def _collect_offer_specs(
    profile: Mapping[str, Any],
    *,
    selected_catalogs: set[str] | None,
    index_url_overrides: Mapping[str, str],
) -> list[dict[str, Any]]:
    specs: list[dict[str, Any]] = []
    seen_catalogs: set[str] = set()
    for plane in OFFER_PLANES:
        entries = profile.get(plane)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, Mapping):
                continue
            catalog, url = entry.get("catalog"), entry.get("url")
            if not isinstance(catalog, str) or not isinstance(url, str):
                continue
            if selected_catalogs is not None and catalog not in selected_catalogs:
                continue
            raw_tables = entry.get("tables") if plane != "graphIndex" else entry.get("nodeTables")
            table_names = [
                item["dataset"]
                for item in (raw_tables if isinstance(raw_tables, list) else ())
                if isinstance(item, Mapping) and isinstance(item.get("dataset"), str)
            ]
            caps = [cap for cap in (entry.get("capabilities") if isinstance(entry.get("capabilities"), list) else ()) if isinstance(cap, str)]
            specs.append({"catalog": catalog, "plane": plane, "url": url, "tables": table_names, "capabilities": caps})
            seen_catalogs.add(catalog)
    for catalog, url in sorted(index_url_overrides.items()):
        if (selected_catalogs is None or catalog in selected_catalogs) and catalog not in seen_catalogs:
            if catalog == DEFAULT_SUPER_INDEX_ALIAS and catalog not in (profile.get("catalogs") or {}):
                continue
            specs.append({"catalog": catalog, "plane": "auto", "url": url, "tables": [], "capabilities": []})
    return specs


def _collect_super_index_specs(
    profile: Mapping[str, Any],
    *,
    all_catalogs: Sequence[str],
    selected_catalogs: set[str] | None,
    index_url_overrides: Mapping[str, str],
) -> list[dict[str, Any]]:
    specs: list[dict[str, Any]] = []
    seen_aliases: set[str] = set()
    raw = profile.get("superIndex")
    entries = [raw] if isinstance(raw, Mapping) else (raw if isinstance(raw, list) else ())
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        url = entry.get("url")
        if not isinstance(url, str) or not url:
            continue
        alias_raw = entry.get("catalog")
        alias = alias_raw if isinstance(alias_raw, str) and alias_raw else DEFAULT_SUPER_INDEX_ALIAS
        raw_members = entry.get("catalogs")
        members = (
            tuple(m for m in raw_members if isinstance(m, str) and m)
            if isinstance(raw_members, list) and all(isinstance(m, str) for m in raw_members)
            else tuple(all_catalogs)
        )
        if selected_catalogs is not None and alias not in selected_catalogs and not (selected_catalogs & set(members)):
            continue
        specs.append({"catalog": alias, "url": url, "members": members})
        seen_aliases.add(alias)
    override_url = index_url_overrides.get(DEFAULT_SUPER_INDEX_ALIAS)
    if (
        override_url
        and DEFAULT_SUPER_INDEX_ALIAS not in seen_aliases
        and DEFAULT_SUPER_INDEX_ALIAS not in (profile.get("catalogs") or {})
        and (selected_catalogs is None or DEFAULT_SUPER_INDEX_ALIAS in selected_catalogs or bool(selected_catalogs & set(all_catalogs)))
    ):
        specs.append({"catalog": DEFAULT_SUPER_INDEX_ALIAS, "url": override_url, "members": tuple(all_catalogs)})
    return specs


def _extract_super_index_containers(caps_doc: Mapping[str, Any]) -> list[tuple[str, bool, Any, bool, Any]]:
    """Extract every present superIndex metadata container without mixing fields across containers."""
    containers: list[tuple[str, bool, Any, bool, Any]] = []
    if "releaseDigest" in caps_doc or "memberCatalogShas" in caps_doc:
        containers.append((
            "top_level",
            "releaseDigest" in caps_doc,
            caps_doc.get("releaseDigest"),
            "memberCatalogShas" in caps_doc,
            caps_doc.get("memberCatalogShas"),
        ))
    super_obj = caps_doc.get("superIndex")
    if isinstance(super_obj, Mapping):
        containers.append((
            "superIndex",
            "releaseDigest" in super_obj,
            super_obj.get("releaseDigest"),
            "memberCatalogShas" in super_obj,
            super_obj.get("memberCatalogShas"),
        ))
    planes = caps_doc.get("planes")
    planes_super = planes.get("superIndex") if isinstance(planes, Mapping) else None
    if isinstance(planes_super, Mapping) and ("releaseDigest" in planes_super or "memberCatalogShas" in planes_super):
        containers.append((
            "planes.superIndex",
            "releaseDigest" in planes_super,
            planes_super.get("releaseDigest"),
            "memberCatalogShas" in planes_super,
            planes_super.get("memberCatalogShas"),
        ))
    return containers


def _has_super_index_metadata(caps_doc: Mapping[str, Any]) -> bool:
    planes = caps_doc.get("planes")
    planes_super = planes.get("superIndex") if isinstance(planes, Mapping) else None
    return (
        isinstance(caps_doc.get("superIndex"), Mapping)
        or (isinstance(planes_super, Mapping) and ("releaseDigest" in planes_super or "memberCatalogShas" in planes_super))
        or ("releaseDigest" in caps_doc and "memberCatalogShas" in caps_doc)
    )


def _compare_super_index_offer(
    *,
    alias: str,
    offer_url: str,
    resolved_url: str,
    caps_doc: Mapping[str, Any],
    expected_members: Sequence[str],
    get_catalog_state: Callable[[str], CatalogPointerState | None],
) -> OfferFreshness:
    containers = _extract_super_index_containers(caps_doc)
    if not containers:
        return _offer_result(
            catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=resolved_url,
            status="unknown", reason="missing_release_digest", caps_doc=caps_doc,
            issues=(f"{alias}: missing_release_digest",),
        )
    if len(containers) > 1:
        _, ref_has_d, ref_d, ref_has_m, ref_m = containers[0]
        for _, has_d, d_val, has_m, m_val in containers[1:]:
            if (
                has_d != ref_has_d
                or has_m != ref_has_m
                or not _exact_json_equal(d_val, ref_d)
                or not _exact_json_equal(m_val, ref_m)
            ):
                return _offer_result(
                    catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=resolved_url,
                    status="unknown", reason="conflicting_super_index_metadata", caps_doc=caps_doc,
                    issues=(f"{alias}: conflicting_super_index_metadata",),
                )
    _, has_digest, release_digest, has_members, member_shas = containers[0]
    if not has_digest or not _is_hex64(release_digest):
        reason = "missing_release_digest" if (not has_digest or release_digest is None) else "invalid_release_digest"
        return _offer_result(
            catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=resolved_url,
            status="unknown", reason=reason, caps_doc=caps_doc, issues=(f"{alias}: {reason}",),
        )
    if not has_members or not isinstance(member_shas, Mapping) or not member_shas:
        return _offer_result(
            catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=resolved_url,
            status="unknown", reason="missing_member_catalog_shas", caps_doc=caps_doc,
            release_digest=release_digest, issues=(f"{alias}: missing_member_catalog_shas",),
        )

    members = sorted(set(expected_members) | {str(m) for m in member_shas})
    issues: list[str] = []
    any_stale = any_unknown = any_unreachable = False
    for member in members:
        state = get_catalog_state(member)
        if state is None:
            issues.append(f"{member}: unknown_member_catalog")
            any_unknown = True
            continue
        if state.status != "ok" or not state.catalog_sha256:
            issues.append(f"{member}: catalog_{state.reason}")
            if state.status == "unreachable":
                any_unreachable = True
            else:
                any_unknown = True
            continue
        if member not in member_shas:
            issues.append(f"{member}: missing_member_sha256")
            any_stale = True
            continue
        recorded_sha = member_shas[member]
        if not _is_hex64(recorded_sha):
            issues.append(f"{member}: invalid_member_sha256")
            any_unknown = True
            continue
        if recorded_sha != state.catalog_sha256:
            issues.append(f"{member}: catalog_sha256_mismatch")
            any_stale = True

    if any_stale:
        status = "older_index"
        reason = "super_index_stale" if len(issues) > 1 else issues[0].split(": ", 1)[1]
    elif any_unknown:
        status = "unknown"
        reason = "super_index_unknown" if len(issues) > 1 else issues[0].split(": ", 1)[1]
    elif any_unreachable:
        status = "unreachable"
        reason = "super_index_unreachable" if len(issues) > 1 else issues[0].split(": ", 1)[1]
    else:
        status, reason = "fresh", "super_index_matches_current_releases"
    return _offer_result(
        catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=resolved_url,
        status=status, reason=reason, caps_doc=caps_doc, release_digest=release_digest, issues=issues,
    )


def _overall_status(offers: Sequence[OfferFreshness]) -> str:
    if not offers:
        return "unknown"
    statuses = {offer.status for offer in offers}
    if statuses & STALE_STATUSES:
        return "stale"
    return "unknown" if (statuses & DEGRADED_STATUSES) else "fresh"


def check_index_freshness(
    profile: Mapping[str, Any],
    *,
    catalogs: Sequence[str] | None = None,
    index_base_url: str | None = None,
    index_url_overrides: Mapping[str, str] | None = None,
    fetch: HttpFetch | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    checked_at: str | None = None,
    allow_insecure_http: bool = False,
) -> FreshnessReport:
    """Check every configured index offer in ``profile`` against each catalog's current release."""
    catalogs_map = profile.get("catalogs")
    if not isinstance(catalogs_map, Mapping):
        raise CodedError("CATALOG-INDEX-FRESHNESS", "Profile must contain a 'catalogs' object.")
    http_fetch = fetch if fetch is not None else make_http_fetch(allow_insecure_http=allow_insecure_http)
    overrides = dict(index_url_overrides or {})
    selected = set(catalogs) if catalogs else None
    for name in sorted(selected or ()):
        if name not in catalogs_map:
            raise CodedError("CATALOG-INDEX-FRESHNESS", f"Unknown catalog filter {name!r}.")

    catalog_states: dict[str, CatalogPointerState] = {}
    prefetched_bytes: dict[str, bytes | None] = {}
    catalog_docs: dict[str, tuple[dict[str, Any] | None, str, str]] = {}
    caps_cache: dict[str, tuple[dict[str, Any] | None, str, str]] = {}

    for alias in sorted(catalogs_map):
        if selected is not None and alias not in selected:
            continue
        entry = catalogs_map[alias]
        if isinstance(entry, Mapping):
            state, raw = _fetch_catalog_state(alias, entry, http_fetch, timeout)
            catalog_states[alias], prefetched_bytes[alias] = state, raw
        else:
            catalog_states[alias] = CatalogPointerState(alias, "unknown", "invalid catalog entry", "missing", "")
            prefetched_bytes[alias] = None

    def _get_caps(resolved_url: str) -> tuple[dict[str, Any] | None, str, str]:
        if resolved_url not in caps_cache:
            res = http_fetch(f"{resolved_url}/capabilities?tables=1", MAX_CAPABILITIES_BYTES, timeout)
            if res.error is not None or res.status != 200:
                caps_cache[resolved_url] = (None, "unreachable", res.error or f"HTTP {res.status}")
            else:
                doc, err = _parse_json_object(res.body)
                caps_cache[resolved_url] = (doc, "ok", "ok") if (doc is not None and not err) else (None, "unknown", err or "invalid capabilities response")
        return caps_cache[resolved_url]

    def _get_catalog_state(alias: str) -> CatalogPointerState | None:
        if alias not in catalog_states:
            if alias not in catalogs_map:
                return None
            entry = catalogs_map[alias]
            if isinstance(entry, Mapping):
                state, raw = _fetch_catalog_state(alias, entry, http_fetch, timeout)
                catalog_states[alias], prefetched_bytes[alias] = state, raw
            else:
                catalog_states[alias] = CatalogPointerState(alias, "unknown", "invalid catalog entry", "missing", "")
                prefetched_bytes[alias] = None
        return catalog_states[alias]

    def _get_catalog_doc(alias: str) -> tuple[dict[str, Any] | None, str, str]:
        if alias not in catalog_docs:
            catalog_docs[alias] = _fetch_catalog_document(catalog_states[alias], prefetched_bytes.get(alias), http_fetch, timeout)
        return catalog_docs[alias]

    results: list[OfferFreshness] = []
    checked_super_urls: set[str] = set()
    all_catalogs = sorted(catalogs_map)

    for super_spec in _collect_super_index_specs(
        profile, all_catalogs=all_catalogs, selected_catalogs=selected, index_url_overrides=overrides,
    ):
        alias, offer_url = super_spec["catalog"], super_spec["url"]
        resolved_url, resolve_err = _resolve_endpoint_url(
            alias, offer_url, index_base_url=index_base_url, index_url_overrides=overrides,
        )
        if resolve_err is not None or resolved_url is None:
            results.append(_offer_result(
                catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=None,
                status="unreachable", reason=resolve_err or "unresolved_endpoint",
            ))
            continue
        checked_super_urls.add(resolved_url)
        caps_doc, caps_status, caps_reason = _get_caps(resolved_url)
        if caps_doc is None:
            results.append(_offer_result(
                catalog=alias, plane="superIndex", offer_url=offer_url, resolved_url=resolved_url,
                status=caps_status, reason=caps_reason,
            ))
            continue
        results.append(_compare_super_index_offer(
            alias=alias, offer_url=offer_url, resolved_url=resolved_url,
            caps_doc=caps_doc, expected_members=super_spec["members"],
            get_catalog_state=_get_catalog_state,
        ))

    for spec in _collect_offer_specs(profile, selected_catalogs=selected, index_url_overrides=overrides):
        alias, plane, offer_url = spec["catalog"], spec["plane"], spec["url"]
        cat_state = catalog_states.get(alias)
        resolved_url, resolve_err = _resolve_endpoint_url(
            alias, offer_url, index_base_url=index_base_url, index_url_overrides=overrides,
        )
        if cat_state is None:
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status="unknown", reason="catalog_not_in_profile"))
            continue
        if resolve_err is not None or resolved_url is None:
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=None, status="unreachable", reason=resolve_err or "unresolved_endpoint", catalog_state=cat_state))
            continue
        if cat_state.status != "ok" or not cat_state.catalog_sha256:
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status=cat_state.status, reason=f"catalog_{cat_state.reason}", catalog_state=cat_state))
            continue

        caps_doc, caps_status, caps_reason = _get_caps(resolved_url)
        if caps_doc is None:
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status=caps_status, reason=caps_reason, catalog_state=cat_state))
            continue
        schema_version, tables_obj, idx_sha = caps_doc.get("schema_version"), caps_doc.get("tables"), caps_doc.get("catalogSha256")
        if schema_version == LEGACY_ROW_SEARCH_SCHEMA or not isinstance(tables_obj, Mapping):
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status="unknown", reason="capabilities_missing_tables", catalog_state=cat_state, caps_doc=caps_doc))
            continue
        if schema_version != V2_MANIFEST_SCHEMA or not _is_hex64(idx_sha):
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status="unknown", reason="invalid_capabilities_metadata", catalog_state=cat_state, caps_doc=caps_doc))
            continue

        cat_doc: dict[str, Any] | None = None
        if idx_sha != cat_state.catalog_sha256:
            cat_doc, cat_status, cat_reason = _get_catalog_doc(alias)
            if cat_doc is None:
                results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status=cat_status, reason=cat_reason, catalog_state=cat_state, caps_doc=caps_doc))
                continue

        planes_to_check = (
            [p for p, key in (("rowSearch", "search"), ("exactKeyIndex", "exactKeys"), ("graphIndex", "graph")) if key in tables_obj]
            if plane == "auto" else [plane]
        )
        if not planes_to_check:
            results.append(_offer_result(catalog=alias, plane=plane, offer_url=offer_url, resolved_url=resolved_url, status="unknown", reason="capabilities_missing_planes", catalog_state=cat_state, caps_doc=caps_doc))
            continue
        worker_caps = caps_doc.get("capabilities")
        has_facets = "facets" in spec["capabilities"] or (isinstance(worker_caps, list) and "facets" in worker_caps)
        for active_plane in planes_to_check:
            if active_plane == "rowSearch":
                results.append(_compare_table_plane(
                    plane="rowSearch", table_key="search", stale_status="older_index",
                    missing_reason="capabilities_missing_search_tables", empty_reason="no_search_tables_declared",
                    multi_issue_reason="search_tables_behind", fresh_reason="tables_match_current_release",
                    catalog_alias=alias, offer_url=offer_url, resolved_url=resolved_url,
                    offer_tables=spec["tables"], has_facets=has_facets, caps_doc=caps_doc,
                    catalog_state=cat_state, catalog_doc=cat_doc,
                ))
            elif active_plane == "exactKeyIndex":
                results.append(_compare_table_plane(
                    plane="exactKeyIndex", table_key="exactKeys", stale_status="catalog_mismatch",
                    missing_reason="capabilities_missing_exact_key_tables", empty_reason="no_exact_key_tables_declared",
                    multi_issue_reason="exact_key_tables_mismatch", fresh_reason="tables_match_current_release",
                    catalog_alias=alias, offer_url=offer_url, resolved_url=resolved_url,
                    offer_tables=spec["tables"], has_facets=False, caps_doc=caps_doc,
                    catalog_state=cat_state, catalog_doc=cat_doc,
                ))
            elif active_plane == "graphIndex":
                results.append(_compare_graph_offer(
                    catalog_alias=alias, offer_url=offer_url, resolved_url=resolved_url,
                    caps_doc=caps_doc, catalog_state=cat_state, catalog_doc=cat_doc,
                ))
        if resolved_url not in checked_super_urls and _has_super_index_metadata(caps_doc):
            checked_super_urls.add(resolved_url)
            results.append(_compare_super_index_offer(
                alias=alias, offer_url=offer_url, resolved_url=resolved_url,
                caps_doc=caps_doc, expected_members=(), get_catalog_state=_get_catalog_state,
            ))

    counts = {status: sum(1 for offer in results if offer.status == status) for status in FRESHNESS_STATUSES}
    return FreshnessReport(_overall_status(results), checked_at, counts, tuple(catalog_states.values()), tuple(results))


def format_freshness_markdown(report: FreshnessReport) -> str:
    """Render a concise Markdown summary suitable for terminal output or GitHub step summaries."""
    lines = ["## Index Freshness Report", ""]
    if report.checked_at:
        lines.append(f"- Checked at: `{report.checked_at}`")
    lines.append(f"- Overall status: `{report.overall_status}`")
    lines.append(f"- Offers: {', '.join(f'{report.counts.get(s, 0)} {s}' for s in FRESHNESS_STATUSES)}")
    lines.append("")
    if report.offers:
        lines.extend(["| Catalog | Release | Plane | Status | Details |", "| --- | --- | --- | --- | --- |"])
        for offer in report.offers:
            release = f"`{offer.current_release_id[:12]}`" if offer.current_release_id else "n/a"
            lines.append(f"| `{offer.catalog}` | {release} | `{offer.plane}` | `{offer.status}` | {_format_offer_detail(offer)} |")
        lines.append("")
    else:
        lines.extend(["No index offers configured.", ""])

    cat_by_alias = {item.catalog: item for item in report.catalogs}
    offered = {offer.catalog for offer in report.offers}
    unoffered = [cat_by_alias[alias] for alias in sorted(cat_by_alias) if alias not in offered]
    if unoffered:
        lines.extend(["### Catalogs without configured index offers", ""])
        for item in unoffered:
            rel = item.release_id[:12] if item.release_id else "n/a"
            sha = item.catalog_sha256[:12] if item.catalog_sha256 else "n/a"
            lines.append(f"- `{item.catalog}`: pointer `{item.status}` (`{rel}`, sha256 `{sha}`)")
        lines.append("")

    flagged = [offer for offer in report.offers if offer.status != "fresh" or offer.issues]
    if flagged:
        lines.extend(["### Details", ""])
        for offer in flagged:
            extra = f" ({'; '.join(offer.issues)})" if offer.issues else ""
            facets_note = f" [facets: `{offer.facets_status}`]" if offer.facets_status and offer.facets_status != "fresh" else ""
            lines.append(f"- `{offer.catalog}` / `{offer.plane}`: `{offer.status}` — {offer.reason}{facets_note}{extra}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _format_offer_detail(offer: OfferFreshness) -> str:
    if offer.status == "fresh":
        if offer.plane == "superIndex":
            return "super-index current"
        return f"{len(offer.tables)} internal node tables current" if offer.plane == "graphIndex" else f"{len(offer.tables)}/{len(offer.tables)} tables current"
    if offer.issues:
        shown = ", ".join(offer.issues[:3]) + (f", +{len(offer.issues) - 3} more" if len(offer.issues) > 3 else "")
        return f"{shown}{' (facets 409)' if offer.facets_status == 'catalog_mismatch' else ''}"
    return offer.reason


def format_freshness_json(report: FreshnessReport) -> str:
    """Serialize ``report`` using DDK's canonical JSON encoder."""
    return json_dumps(report.to_dict())


def exit_code_for_report(report: FreshnessReport, *, fail_on_stale: bool, strict: bool) -> int:
    """Compute CLI exit code without silently treating unknown/unreachable as fresh under --strict."""
    if not fail_on_stale and not strict:
        return 0
    statuses = {offer.status for offer in report.offers}
    if fail_on_stale and (statuses & STALE_STATUSES):
        return 1
    if strict and (report.overall_status != "fresh" or bool(statuses & (STALE_STATUSES | DEGRADED_STATUSES))):
        return 1
    return 0


def parse_index_url_overrides(entries: Sequence[str]) -> dict[str, str]:
    """Parse repeatable ``ALIAS=URL`` CLI overrides."""
    overrides: dict[str, str] = {}
    for raw in entries:
        alias, sep, url = raw.partition("=")
        alias, url = alias.strip(), url.strip()
        if not sep or not alias or not url:
            raise CodedError("CLI-USAGE", f"Expected ALIAS=URL for --index-url, got {raw!r}.")
        if alias in overrides:
            raise CodedError("CLI-USAGE", f"Repeated --index-url override for {alias!r}.")
        overrides[alias] = url
    return overrides
