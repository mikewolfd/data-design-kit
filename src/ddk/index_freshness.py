"""Compare live catalog releases against search, exact-key, and graph index metadata."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from hashlib import sha256
from pathlib import PurePosixPath
import re
from typing import Any
import urllib.error
from urllib.parse import urlsplit
import urllib.request

from .catalog_query import column_use, defined_column_kind, disclosed_dataset_field_paths
from .documents import CodedError, DocumentError, json_dumps, parse_json
from .index_ports import LEGACY_ROW_SEARCH_SCHEMA, V2_MANIFEST_SCHEMA

REPORT_SCHEMA = "ddk-index-freshness-v1"
USER_AGENT = "ddk-index-freshness/0.1"
_POINTER_SCHEMA = "ddk-remote-pointer-v1"
_ASSEMBLY_EXT = "urn:ddk:catalog:assembly"
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_JOIN_PARTS = ("source", "target", "match", "nulls", "when", "rule")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

MAX_POINTER_BYTES = 1 << 20
MAX_CAPABILITIES_BYTES = 4 << 20
MAX_MANIFEST_BYTES = 16 << 20
MAX_CATALOG_BYTES = 16 << 20
DEFAULT_TIMEOUT_SECONDS = 20.0
MAX_REDIRECTS = 3

OFFER_PLANES = ("rowSearch", "exactKeyIndex", "graphIndex")
FRESHNESS_STATUSES = ("fresh", "older_index", "catalog_mismatch", "unknown", "unreachable")
STALE_STATUSES = frozenset({"older_index", "catalog_mismatch"})
DEGRADED_STATUSES = frozenset({"unknown", "unreachable"})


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
        out: dict[str, Any] = {
            "dataset": self.dataset,
            "status": self.status,
            "reason": self.reason,
        }
        if self.indexed_version_id is not None:
            out["indexedVersionId"] = self.indexed_version_id
        if self.current_version_id is not None:
            out["currentVersionId"] = self.current_version_id
        if self.live is not None:
            out["live"] = self.live
        if self.facets_would_refuse is not None:
            out["facetsWouldRefuse"] = self.facets_would_refuse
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
        if self.index_schema is not None:
            out["indexSchema"] = self.index_schema
        if self.index_catalog_sha256 is not None:
            out["indexCatalogSha256"] = self.index_catalog_sha256
        if self.current_catalog_sha256 is not None:
            out["currentCatalogSha256"] = self.current_catalog_sha256
        if self.current_release_id is not None:
            out["currentReleaseId"] = self.current_release_id
        if self.facets_status is not None:
            out["facetsStatus"] = self.facets_status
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
        if self.release_id is not None:
            out["releaseId"] = self.release_id
        if self.catalog_sha256 is not None:
            out["catalogSha256"] = self.catalog_sha256
        if self.catalog_url is not None:
            out["catalogUrl"] = self.catalog_url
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


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject downgrades away from HTTPS and cap redirect hops."""

    def __init__(self, *, allow_insecure_http: bool, max_redirects: int = MAX_REDIRECTS) -> None:
        self._allow_insecure_http = allow_insecure_http
        self._max_redirects = max_redirects
        self._redirects = 0

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._redirects += 1
        if self._redirects > self._max_redirects:
            raise urllib.error.URLError(f"Too many redirects ({self._max_redirects})")
        parsed = urlsplit(newurl)
        if not _is_allowed_url(newurl, allow_insecure_http=self._allow_insecure_http):
            raise urllib.error.URLError(f"Refused redirect to disallowed scheme/host: {parsed.scheme}://{parsed.netloc}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _is_loopback_host(host: str | None) -> bool:
    return bool(host) and host.lower().strip("[]") in _LOOPBACK_HOSTS


def _is_internal_host(host: str | None) -> bool:
    return bool(host) and host.lower().rstrip(".").endswith(".internal")


def _is_allowed_url(url: str, *, allow_insecure_http: bool) -> bool:
    parsed = urlsplit(url)
    if not parsed.hostname:
        return False
    if parsed.scheme == "https":
        return True
    if parsed.scheme == "http" and (allow_insecure_http or _is_loopback_host(parsed.hostname)):
        return True
    return False


def _default_http_fetch(url: str, max_bytes: int, timeout: float, *, allow_insecure_http: bool = False) -> HttpResult:
    if not _is_allowed_url(url, allow_insecure_http=allow_insecure_http):
        return HttpResult(status=0, body=b"", error=f"disallowed URL scheme or host for {url}")
    opener = urllib.request.build_opener(_SafeRedirectHandler(allow_insecure_http=allow_insecure_http))
    request = urllib.request.Request(
        url,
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
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return HttpResult(status=0, body=b"", error=str(exc))


def make_http_fetch(*, allow_insecure_http: bool = False) -> HttpFetch:
    """Create the default bounded urllib HTTP fetch adapter."""

    def _fetch(url: str, max_bytes: int, timeout: float) -> HttpResult:
        return _default_http_fetch(url, max_bytes, timeout, allow_insecure_http=allow_insecure_http)

    return _fetch


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and bool(_HEX64_RE.fullmatch(value))


def _exact_json_equal(left: Any, right: Any) -> bool:
    """Compare decoded JSON values strictly so booleans never match integers."""
    if type(left) is not type(right):
        return False
    if isinstance(left, list):
        return len(left) == len(right) and all(_exact_json_equal(a, b) for a, b in zip(left, right))
    if isinstance(left, Mapping):
        if set(left.keys()) != set(right.keys()):
            return False
        return all(_exact_json_equal(left[k], right[k]) for k in left)
    return left == right


def _safe_remote_url(base_url: str, remote_key: Any) -> str | None:
    if not isinstance(remote_key, str) or not remote_key or remote_key.startswith("/"):
        return None
    parts = PurePosixPath(remote_key).parts
    if not parts or any(part in ("", ".", "..") for part in parts):
        return None
    parsed = urlsplit(base_url)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}/{'/'.join(parts)}"


def _parse_json_object(body: bytes) -> tuple[dict[str, Any] | None, str | None]:
    try:
        value = parse_json(body)
    except (DocumentError, UnicodeDecodeError, ValueError) as exc:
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
    parsed = urlsplit(offer_url)
    if _is_internal_host(parsed.hostname):
        if not index_base_url:
            return None, f"internal Service Binding host {parsed.hostname} is unreachable; pass --index-base-url or --index-url"
        base = index_base_url.rstrip("/")
        path = parsed.path if parsed.path.startswith("/") else f"/{parsed.path}"
        return f"{base}{path}".rstrip("/"), None
    return offer_url.rstrip("/"), None


def _dataset_key_columns(catalog: Mapping[str, Any], dataset: Mapping[str, Any]) -> list[str]:
    identities = catalog.get("identities")
    if not isinstance(identities, list):
        return []
    alias = dataset.get("alias")
    dataset_id = dataset.get("id")
    for entry in identities:
        if (
            isinstance(entry, Mapping)
            and entry.get("kind") == "key"
            and entry.get("dataset") in (alias, dataset_id)
        ):
            fields = entry.get("fields")
            if not isinstance(fields, list):
                return []
            cols: list[str] = []
            for field_entry in fields:
                path = field_entry.get("path") if isinstance(field_entry, Mapping) else None
                if isinstance(path, list) and len(path) == 1 and isinstance(path[0], Mapping):
                    col = path[0].get("field")
                    if isinstance(col, str):
                        cols.append(col)
            return cols
    return []


def _is_parquet_representation(rep: Mapping[str, Any]) -> bool:
    media = str(rep.get("mediaType") or "").lower()
    loc = str(rep.get("location") or "").lower()
    kind = str(rep.get("kind") or "").lower()
    return "parquet" in media or loc.endswith(".parquet") or kind == "parquet" or isinstance(rep.get("members"), list)


def _current_version_id(catalog: Mapping[str, Any], dataset: Mapping[str, Any]) -> str | None:
    """Resolve the dataset's active versionId matching viewer read-binding semantics."""
    alias = dataset.get("alias")
    dataset_id = dataset.get("id")
    versions = catalog.get("versions")
    if not isinstance(versions, list):
        return None
    candidates = [v for v in versions if isinstance(v, Mapping) and v.get("dataset") in (alias, dataset_id)]
    if not candidates:
        return None
    ds_version_ids = {v.get("id") for v in candidates if isinstance(v.get("id"), str)}
    releases = [r for r in (catalog.get("releases") or ()) if isinstance(r, Mapping)]
    selections = [s for s in (catalog.get("selections") or ()) if isinstance(s, Mapping)]

    member_set: set[str] | None = None
    cur_sel = catalog.get("currentSelection")
    if isinstance(cur_sel, Mapping):
        authority = cur_sel.get("authority")
        purpose = cur_sel.get("purpose")
        for sel in selections:
            if sel.get("authority") == authority and sel.get("purpose") == purpose:
                rel = next((r for r in releases if r.get("id") == sel.get("release")), None)
                members = rel.get("members") if isinstance(rel, Mapping) else None
                if isinstance(members, list) and any(m in ds_version_ids for m in members):
                    member_set = {m for m in members if isinstance(m, str)}
                    break
    if member_set is None and len(selections) == 1:
        rel = next((r for r in releases if r.get("id") == selections[0].get("release")), None)
        members = rel.get("members") if isinstance(rel, Mapping) else None
        if isinstance(members, list) and any(m in ds_version_ids for m in members):
            member_set = {m for m in members if isinstance(m, str)}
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
        in_release = [v for v in candidates if v.get("id") in member_set]
        if in_release:
            candidates = in_release

    present = [
        v for v in candidates
        if v.get("retention") == "present" and v.get("referenceDisclosure") != "withheld"
    ]
    if present:
        reps = [r for r in (catalog.get("representations") or ()) if isinstance(r, Mapping)]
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
            return pool[0]["id"]
        return None
    if len(candidates) == 1 and isinstance(candidates[0].get("id"), str):
        return candidates[0]["id"]
    return None


def _disclosed_whole_columns(catalog: Mapping[str, Any], dataset: Mapping[str, Any]) -> set[str] | None:
    """Return whole-column names disclosed for a public dataset, or None if unrestricted."""
    if catalog.get("audience") != "public":
        return None
    if dataset.get("disclosure") == "withheld":
        return set()
    assembly = (catalog.get("extensions") or {}).get(_ASSEMBLY_EXT)
    assembly_map = assembly if isinstance(assembly, Mapping) else {}
    alias = dataset.get("alias")
    definitions = assembly_map.get("datasetDefinitions")
    definition = definitions.get(alias) if isinstance(definitions, Mapping) and isinstance(alias, str) else {}
    definition_map = definition if isinstance(definition, Mapping) else {}
    properties = definition_map.get("properties")
    prop_by_name = {
        prop["name"]: prop
        for prop in (properties if isinstance(properties, list) else ())
        if isinstance(prop, Mapping) and isinstance(prop.get("name"), str)
    }
    withheld = {
        col
        for col in (*(dataset.get("withheldColumns") or ()), *(definition_map.get("withheldColumns") or ()))
        if isinstance(col, str) and col
    }
    has_paths = isinstance(assembly_map.get("disclosedDefinitionPaths"), Mapping)
    if not has_paths and not withheld:
        return None
    if not has_paths:
        return set(prop_by_name) - withheld if prop_by_name else None
    paths = disclosed_dataset_field_paths(dict(catalog), dict(dataset))
    if paths is None:
        return None
    names = {path[0]["field"] for path in paths}
    return {
        name for name in names
        if column_use(paths, name, defined_column_kind(prop_by_name.get(name))) == "whole"
    }


def _join_of(link: Mapping[str, Any]) -> dict[str, Any]:
    parts = {name: link[name] for name in _JOIN_PARTS if name in link}
    target = parts.get("target")
    if isinstance(target, Mapping):
        parts["target"] = {key: val for key, val in target.items() if key != "limitations"}
    return parts


def _link_matches(catalog: Mapping[str, Any], edge: Any) -> bool:
    if not isinstance(edge, Mapping) or not isinstance(edge.get("link"), Mapping):
        return False
    edge_id = edge.get("id")
    relationships = catalog.get("relationships")
    if not isinstance(relationships, list):
        return False
    current = next((rel for rel in relationships if isinstance(rel, Mapping) and rel.get("id") == edge_id), None)
    return isinstance(current, Mapping) and _exact_json_equal(_join_of(current), _join_of(edge["link"]))


def _check_table_entry(
    catalog: Mapping[str, Any] | None,
    entry: Any,
    *,
    dataset_name: str,
    check_columns: bool = False,
    check_edge_columns: bool = False,
) -> tuple[str | None, str | None, str | None, bool | None]:
    """Return ``(reason, indexed_version_id, current_version_id, live)`` where ``reason=None`` means match."""
    if not isinstance(entry, Mapping):
        return "missing_table", None, None, None
    dataset_id = entry.get("datasetId")
    version_id = entry.get("versionId")
    indexed_key = entry.get("key")
    live = entry.get("live")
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
        shown = _disclosed_whole_columns(catalog, dataset)
        if shown is not None and (not columns or any(col not in shown for col in columns)):
            return "column_withheld", version_id, current_version, False
    if check_edge_columns:
        edge_columns = entry.get("edgeColumns")
        if not isinstance(edge_columns, list):
            return "invalid_edge_column_metadata", version_id, current_version, False
        shown = _disclosed_whole_columns(catalog, dataset)
        if shown is not None and any(col not in shown for col in edge_columns):
            return "edge_column_withheld", version_id, current_version, False
    return None, version_id, current_version, False


def _compare_row_search_offer(
    *,
    catalog_alias: str,
    offer_url: str,
    resolved_url: str,
    offer_tables: Sequence[str],
    offer_capabilities: Sequence[str],
    caps_doc: Mapping[str, Any],
    catalog_state: CatalogPointerState,
    catalog_doc: Mapping[str, Any] | None,
) -> OfferFreshness:
    tables_obj = caps_doc["tables"]
    search_list = tables_obj.get("search")
    if not isinstance(search_list, list):
        return OfferFreshness(
            catalog=catalog_alias,
            plane="rowSearch",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="unknown",
            reason="capabilities_missing_search_tables",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
        )
    by_dataset: dict[str, list[Mapping[str, Any]]] = {}
    for item in search_list:
        if isinstance(item, Mapping) and isinstance(item.get("dataset"), str):
            by_dataset.setdefault(item["dataset"], []).append(item)
    target_names = list(offer_tables) if offer_tables else sorted(by_dataset)
    if not target_names:
        return OfferFreshness(
            catalog=catalog_alias,
            plane="rowSearch",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="unknown",
            reason="no_search_tables_declared",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
        )
    worker_caps = caps_doc.get("capabilities")
    has_facets = "facets" in offer_capabilities or (isinstance(worker_caps, list) and "facets" in worker_caps)
    same_digest = caps_doc.get("catalogSha256") == catalog_state.catalog_sha256

    table_results: list[TableFreshness] = []
    issues: list[str] = []
    any_stale = False
    any_facets_refused = False
    any_unknown = False
    for name in target_names:
        matches = by_dataset.get(name, [])
        if len(matches) != 1:
            reason = "missing_table" if not matches else "duplicate_table"
            table_results.append(
                TableFreshness(
                    dataset=name,
                    status="older_index",
                    reason=reason,
                    facets_would_refuse=True if has_facets else None,
                )
            )
            any_stale = True
            any_facets_refused = any_facets_refused or has_facets
            issues.append(f"{name}: {reason}")
            continue
        reason, idx_ver, cur_ver, live = _check_table_entry(
            None if same_digest else catalog_doc,
            matches[0],
            dataset_name=name,
            check_columns=not same_digest,
        )
        if reason is None:
            table_results.append(
                TableFreshness(
                    dataset=name,
                    status="fresh",
                    reason="current",
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                    facets_would_refuse=False if has_facets else None,
                )
            )
        elif reason in ("current_version_unknown", "invalid_table_metadata", "invalid_column_metadata"):
            table_results.append(
                TableFreshness(
                    dataset=name,
                    status="unknown",
                    reason=reason,
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                    facets_would_refuse=True if has_facets else None,
                )
            )
            any_unknown = True
            any_facets_refused = any_facets_refused or has_facets
            issues.append(f"{name}: {reason}")
        else:
            table_results.append(
                TableFreshness(
                    dataset=name,
                    status="older_index",
                    reason=reason,
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                    facets_would_refuse=True if has_facets else None,
                )
            )
            any_stale = True
            any_facets_refused = any_facets_refused or has_facets
            issues.append(f"{name}: {reason}")

    if any_stale:
        status = "older_index"
        summary_reason = "search_tables_behind" if len(issues) > 1 else issues[0].split(": ", 1)[1]
    elif any_unknown:
        status = "unknown"
        summary_reason = "search_tables_unknown"
    else:
        status = "fresh"
        summary_reason = "catalog_sha256_match" if same_digest else "tables_match_current_release"

    facets_status: str | None = None
    if has_facets:
        facets_status = "catalog_mismatch" if any_facets_refused else "fresh"

    return OfferFreshness(
        catalog=catalog_alias,
        plane="rowSearch",
        endpoint_url=offer_url,
        resolved_url=resolved_url,
        status=status,
        reason=summary_reason,
        index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
        index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
        current_catalog_sha256=catalog_state.catalog_sha256,
        current_release_id=catalog_state.release_id,
        facets_status=facets_status,
        tables=tuple(table_results),
        issues=tuple(issues),
    )


def _compare_exact_key_offer(
    *,
    catalog_alias: str,
    offer_url: str,
    resolved_url: str,
    offer_tables: Sequence[str],
    caps_doc: Mapping[str, Any],
    catalog_state: CatalogPointerState,
    catalog_doc: Mapping[str, Any] | None,
) -> OfferFreshness:
    tables_obj = caps_doc["tables"]
    exact_list = tables_obj.get("exactKeys")
    if not isinstance(exact_list, list):
        return OfferFreshness(
            catalog=catalog_alias,
            plane="exactKeyIndex",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="unknown",
            reason="capabilities_missing_exact_key_tables",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
        )
    by_dataset: dict[str, list[Mapping[str, Any]]] = {}
    for item in exact_list:
        if isinstance(item, Mapping) and isinstance(item.get("dataset"), str):
            by_dataset.setdefault(item["dataset"], []).append(item)
    target_names = list(offer_tables) if offer_tables else sorted(by_dataset)
    if not target_names:
        return OfferFreshness(
            catalog=catalog_alias,
            plane="exactKeyIndex",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="unknown",
            reason="no_exact_key_tables_declared",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
        )
    same_digest = caps_doc.get("catalogSha256") == catalog_state.catalog_sha256

    table_results: list[TableFreshness] = []
    issues: list[str] = []
    for name in target_names:
        matches = by_dataset.get(name, [])
        if len(matches) != 1:
            reason = "missing_table" if not matches else "duplicate_table"
            table_results.append(TableFreshness(dataset=name, status="catalog_mismatch", reason=reason))
            issues.append(f"{name}: {reason}")
            continue
        reason, idx_ver, cur_ver, live = _check_table_entry(
            None if same_digest else catalog_doc,
            matches[0],
            dataset_name=name,
        )
        if reason is None:
            table_results.append(
                TableFreshness(
                    dataset=name,
                    status="fresh",
                    reason="current",
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                )
            )
        else:
            table_results.append(
                TableFreshness(
                    dataset=name,
                    status="catalog_mismatch",
                    reason=reason,
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                )
            )
            issues.append(f"{name}: {reason}")

    if issues:
        status = "catalog_mismatch"
        summary_reason = "exact_key_tables_mismatch" if len(issues) > 1 else issues[0].split(": ", 1)[1]
    else:
        status = "fresh"
        summary_reason = "catalog_sha256_match" if same_digest else "tables_match_current_release"

    return OfferFreshness(
        catalog=catalog_alias,
        plane="exactKeyIndex",
        endpoint_url=offer_url,
        resolved_url=resolved_url,
        status=status,
        reason=summary_reason,
        index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
        index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
        current_catalog_sha256=catalog_state.catalog_sha256,
        current_release_id=catalog_state.release_id,
        tables=tuple(table_results),
        issues=tuple(issues),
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
    tables_obj = caps_doc["tables"]
    graph = tables_obj.get("graph")
    if not isinstance(graph, Mapping):
        return OfferFreshness(
            catalog=catalog_alias,
            plane="graphIndex",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="catalog_mismatch",
            reason="missing_graph_tables",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
            issues=("graph: missing_graph_tables",),
        )
    nodes = graph.get("nodeTables")
    edges = graph.get("edgeTypes")
    left_out = graph.get("linksLeftOut")
    if not isinstance(left_out, list):
        return OfferFreshness(
            catalog=catalog_alias,
            plane="graphIndex",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="catalog_mismatch",
            reason="missing_links_left_out",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
            issues=("graph: index built without linksLeftOut",),
        )
    if not isinstance(nodes, list) or not nodes or not isinstance(edges, list) or not edges:
        return OfferFreshness(
            catalog=catalog_alias,
            plane="graphIndex",
            endpoint_url=offer_url,
            resolved_url=resolved_url,
            status="catalog_mismatch",
            reason="empty_graph_definition",
            index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
            index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
            current_catalog_sha256=catalog_state.catalog_sha256,
            current_release_id=catalog_state.release_id,
            issues=("graph: empty nodeTables or edgeTypes",),
        )
    same_digest = caps_doc.get("catalogSha256") == catalog_state.catalog_sha256

    table_results: list[TableFreshness] = []
    issues: list[str] = []
    for node in nodes:
        if not isinstance(node, Mapping):
            table_results.append(TableFreshness(dataset="<invalid>", status="catalog_mismatch", reason="invalid_node"))
            issues.append("graph node: invalid_node")
            continue
        if node.get("external") is True:
            continue
        ds_name = node.get("dataset") if isinstance(node.get("dataset"), str) else "<unknown>"
        reason, idx_ver, cur_ver, live = _check_table_entry(
            None if same_digest else catalog_doc,
            node,
            dataset_name=ds_name,
            check_edge_columns=not same_digest,
        )
        if reason is None:
            table_results.append(
                TableFreshness(
                    dataset=ds_name,
                    status="fresh",
                    reason="current",
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                )
            )
        else:
            table_results.append(
                TableFreshness(
                    dataset=ds_name,
                    status="catalog_mismatch",
                    reason=reason,
                    indexed_version_id=idx_ver,
                    current_version_id=cur_ver,
                    live=live,
                )
            )
            issues.append(f"{ds_name}: {reason}")

    if not same_digest and catalog_doc is not None:
        for edge in edges:
            if not _link_matches(catalog_doc, edge):
                edge_id = edge.get("id") if isinstance(edge, Mapping) else "<invalid>"
                issues.append(f"edge {edge_id}: edge_changed")
        relationships = catalog_doc.get("relationships")
        rel_list = relationships if isinstance(relationships, list) else []
        rel_ids = {rel.get("id") for rel in rel_list if isinstance(rel, Mapping) and isinstance(rel.get("id"), str)}
        known_ids = {
            item.get("id")
            for item in (*edges, *left_out)
            if isinstance(item, Mapping) and isinstance(item.get("id"), str)
        }
        for missing_id in sorted(rel_ids - known_ids):
            issues.append(f"edge {missing_id}: unseen_relationship")
        for skipped in left_out:
            if not isinstance(skipped, Mapping):
                issues.append("linksLeftOut: invalid_entry")
                continue
            skipped_id = skipped.get("id")
            if skipped_id in rel_ids and not _link_matches(catalog_doc, skipped):
                issues.append(f"edge {skipped_id}: left_out_relationship_changed")

    if issues:
        status = "catalog_mismatch"
        summary_reason = "graph_mismatch" if len(issues) > 1 else issues[0].split(": ", 1)[1]
    else:
        status = "fresh"
        summary_reason = "catalog_sha256_match" if same_digest else "graph_matches_current_release"

    return OfferFreshness(
        catalog=catalog_alias,
        plane="graphIndex",
        endpoint_url=offer_url,
        resolved_url=resolved_url,
        status=status,
        reason=summary_reason,
        index_schema=caps_doc.get("schema_version") if isinstance(caps_doc.get("schema_version"), str) else None,
        index_catalog_sha256=caps_doc.get("catalogSha256") if _is_hex64(caps_doc.get("catalogSha256")) else None,
        current_catalog_sha256=catalog_state.catalog_sha256,
        current_release_id=catalog_state.release_id,
        tables=tuple(table_results),
        issues=tuple(issues),
    )


def _fetch_catalog_state(
    alias: str,
    entry: Mapping[str, Any],
    fetch: HttpFetch,
    timeout: float,
) -> CatalogPointerState:
    current_url = entry.get("current")
    if isinstance(current_url, str) and current_url:
        ptr_res = fetch(current_url, MAX_POINTER_BYTES, timeout)
        if ptr_res.error is not None or ptr_res.status != 200:
            return CatalogPointerState(
                catalog=alias,
                status="unreachable",
                reason=ptr_res.error or f"HTTP {ptr_res.status}",
                source="current_pointer",
                pointer_url=current_url,
            )
        ptr_doc, parse_err = _parse_json_object(ptr_res.body)
        if parse_err or ptr_doc is None:
            return CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason=parse_err or "invalid pointer",
                source="current_pointer",
                pointer_url=current_url,
            )
        if ptr_doc.get("schema_version") != _POINTER_SCHEMA:
            return CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason=f"unsupported pointer schema_version {ptr_doc.get('schema_version')!r}",
                source="current_pointer",
                pointer_url=current_url,
            )
        rm_ref = ptr_doc.get("release_manifest")
        rm_url = _safe_remote_url(current_url, rm_ref.get("remote_key") if isinstance(rm_ref, Mapping) else None)
        if not rm_url:
            return CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason="pointer missing valid release_manifest.remote_key",
                source="current_pointer",
                pointer_url=current_url,
            )
        rm_res = fetch(rm_url, MAX_MANIFEST_BYTES, timeout)
        if rm_res.error is not None or rm_res.status != 200:
            return CatalogPointerState(
                catalog=alias,
                status="unreachable",
                reason=rm_res.error or f"HTTP {rm_res.status} fetching release manifest",
                source="current_pointer",
                pointer_url=current_url,
                release_id=ptr_doc.get("release_id") if isinstance(ptr_doc.get("release_id"), str) else None,
            )
        expected_rm_sha = rm_ref.get("sha256") if isinstance(rm_ref, Mapping) else None
        if _is_hex64(expected_rm_sha) and sha256(rm_res.body).hexdigest() != expected_rm_sha:
            return CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason="release_manifest_digest_mismatch",
                source="current_pointer",
                pointer_url=current_url,
                release_id=ptr_doc.get("release_id") if isinstance(ptr_doc.get("release_id"), str) else None,
            )
        rm_doc, rm_err = _parse_json_object(rm_res.body)
        if rm_err or rm_doc is None:
            return CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason=rm_err or "invalid release manifest",
                source="current_pointer",
                pointer_url=current_url,
            )
        artifacts = rm_doc.get("catalog_artifacts")
        cat_art = next(
            (a for a in (artifacts if isinstance(artifacts, list) else ()) if isinstance(a, Mapping) and a.get("name") == "catalog.ddk.json"),
            None,
        )
        cat_sha = cat_art.get("sha256") if isinstance(cat_art, Mapping) else None
        cat_url = _safe_remote_url(current_url, cat_art.get("remote_key") if isinstance(cat_art, Mapping) else None)
        if not _is_hex64(cat_sha):
            return CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason="release manifest missing valid catalog.ddk.json sha256",
                source="current_pointer",
                pointer_url=current_url,
                release_id=ptr_doc.get("release_id") if isinstance(ptr_doc.get("release_id"), str) else None,
            )
        release_id = rm_doc.get("release_id") if isinstance(rm_doc.get("release_id"), str) else ptr_doc.get("release_id")
        return CatalogPointerState(
            catalog=alias,
            status="ok",
            reason="resolved",
            source="current_pointer",
            pointer_url=current_url,
            release_id=release_id if isinstance(release_id, str) else None,
            catalog_sha256=cat_sha,
            catalog_url=cat_url,
        )

    pinned_url = entry.get("url")
    if isinstance(pinned_url, str) and pinned_url:
        cat_res = fetch(pinned_url, MAX_CATALOG_BYTES, timeout)
        if cat_res.error is not None or cat_res.status != 200:
            return CatalogPointerState(
                catalog=alias,
                status="unreachable",
                reason=cat_res.error or f"HTTP {cat_res.status}",
                source="pinned_url",
                pointer_url=pinned_url,
            )
        return CatalogPointerState(
            catalog=alias,
            status="ok",
            reason="resolved_from_pinned_url",
            source="pinned_url",
            pointer_url=pinned_url,
            catalog_sha256=sha256(cat_res.body).hexdigest(),
            catalog_url=pinned_url,
        )
    return CatalogPointerState(
        catalog=alias,
        status="unknown",
        reason="catalog entry has neither current nor url",
        source="missing",
        pointer_url="",
    )


def _fetch_catalog_document(
    state: CatalogPointerState,
    fetch: HttpFetch,
    timeout: float,
) -> tuple[dict[str, Any] | None, str | None]:
    if not state.catalog_url:
        return None, "catalog_url_missing"
    res = fetch(state.catalog_url, MAX_CATALOG_BYTES, timeout)
    if res.error is not None or res.status != 200:
        return None, res.error or f"HTTP {res.status} fetching catalog.ddk.json"
    if state.catalog_sha256 and sha256(res.body).hexdigest() != state.catalog_sha256:
        return None, "catalog_digest_mismatch"
    return _parse_json_object(res.body)


def _collect_offer_specs(
    profile: Mapping[str, Any],
    *,
    selected_catalogs: set[str] | None,
    index_url_overrides: Mapping[str, str],
) -> list[dict[str, Any]]:
    specs: list[dict[str, Any]] = []
    seen_catalog_planes: set[tuple[str, str]] = set()
    for plane in OFFER_PLANES:
        entries = profile.get(plane)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, Mapping):
                continue
            catalog = entry.get("catalog")
            url = entry.get("url")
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
            raw_caps = entry.get("capabilities")
            caps = [cap for cap in (raw_caps if isinstance(raw_caps, list) else ()) if isinstance(cap, str)]
            specs.append({
                "catalog": catalog,
                "plane": plane,
                "url": url,
                "tables": table_names,
                "capabilities": caps,
            })
            seen_catalog_planes.add((catalog, plane))

    # Allow explicit --index-url ALIAS=URL probes even when the profile lacks an offer entry.
    for catalog, url in sorted(index_url_overrides.items()):
        if selected_catalogs is not None and catalog not in selected_catalogs:
            continue
        if any(cat == catalog for cat, _ in seen_catalog_planes):
            continue
        specs.append({
            "catalog": catalog,
            "plane": "auto",
            "url": url,
            "tables": [],
            "capabilities": [],
        })
    return specs


def _degraded_offer(
    *,
    catalog: str,
    plane: str,
    offer_url: str,
    resolved_url: str | None,
    status: str,
    reason: str,
    catalog_state: CatalogPointerState | None = None,
    caps_doc: Mapping[str, Any] | None = None,
) -> OfferFreshness:
    return OfferFreshness(
        catalog=catalog,
        plane=plane,
        endpoint_url=offer_url,
        resolved_url=resolved_url,
        status=status,
        reason=reason,
        index_schema=(
            caps_doc.get("schema_version")
            if isinstance(caps_doc, Mapping) and isinstance(caps_doc.get("schema_version"), str)
            else None
        ),
        index_catalog_sha256=(
            caps_doc.get("catalogSha256")
            if isinstance(caps_doc, Mapping) and _is_hex64(caps_doc.get("catalogSha256"))
            else None
        ),
        current_catalog_sha256=catalog_state.catalog_sha256 if catalog_state else None,
        current_release_id=catalog_state.release_id if catalog_state else None,
    )


def _overall_status(offers: Sequence[OfferFreshness]) -> str:
    if not offers:
        return "unknown"
    statuses = {offer.status for offer in offers}
    if statuses & STALE_STATUSES:
        return "stale"
    if statuses & DEGRADED_STATUSES:
        return "unknown"
    return "fresh"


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
        raise CodedError("INDEX-FRESHNESS-PROFILE", "Profile must contain a 'catalogs' object.")
    http_fetch = fetch if fetch is not None else make_http_fetch(allow_insecure_http=allow_insecure_http)
    overrides = dict(index_url_overrides or {})
    selected = set(catalogs) if catalogs else None

    for name in sorted(selected or ()):
        if name not in catalogs_map:
            raise CodedError("INDEX-FRESHNESS-PROFILE", f"Unknown catalog filter {name!r}.")

    catalog_states: dict[str, CatalogPointerState] = {}
    catalog_docs: dict[str, tuple[dict[str, Any] | None, str | None]] = {}
    caps_cache: dict[str, tuple[dict[str, Any] | None, str, str]] = {}

    for alias in sorted(catalogs_map):
        if selected is not None and alias not in selected:
            continue
        entry = catalogs_map[alias]
        if isinstance(entry, Mapping):
            catalog_states[alias] = _fetch_catalog_state(alias, entry, http_fetch, timeout)
        else:
            catalog_states[alias] = CatalogPointerState(
                catalog=alias,
                status="unknown",
                reason="invalid catalog entry",
                source="missing",
                pointer_url="",
            )

    def _get_caps(resolved_url: str) -> tuple[dict[str, Any] | None, str, str]:
        if resolved_url in caps_cache:
            return caps_cache[resolved_url]
        caps_url = f"{resolved_url}/capabilities?tables=1"
        res = http_fetch(caps_url, MAX_CAPABILITIES_BYTES, timeout)
        if res.error is not None or res.status != 200:
            result = (None, "unreachable", res.error or f"HTTP {res.status}")
        else:
            doc, err = _parse_json_object(res.body)
            if err or doc is None:
                result = (None, "unknown", err or "invalid capabilities response")
            else:
                result = (doc, "ok", "ok")
        caps_cache[resolved_url] = result
        return result

    def _get_catalog_doc(alias: str) -> tuple[dict[str, Any] | None, str | None]:
        if alias not in catalog_docs:
            catalog_docs[alias] = _fetch_catalog_document(catalog_states[alias], http_fetch, timeout)
        return catalog_docs[alias]

    offer_specs = _collect_offer_specs(profile, selected_catalogs=selected, index_url_overrides=overrides)
    results: list[OfferFreshness] = []

    for spec in offer_specs:
        alias = spec["catalog"]
        plane = spec["plane"]
        offer_url = spec["url"]
        cat_state = catalog_states.get(alias)
        resolved_url, resolve_err = _resolve_endpoint_url(
            alias,
            offer_url,
            index_base_url=index_base_url,
            index_url_overrides=overrides,
        )
        if cat_state is None:
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=resolved_url,
                    status="unknown",
                    reason="catalog_not_in_profile",
                )
            )
            continue
        if resolve_err is not None or resolved_url is None:
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=None,
                    status="unreachable",
                    reason=resolve_err or "unresolved_endpoint",
                    catalog_state=cat_state,
                )
            )
            continue
        if cat_state.status != "ok" or not cat_state.catalog_sha256:
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=resolved_url,
                    status=cat_state.status,
                    reason=f"catalog_{cat_state.reason}",
                    catalog_state=cat_state,
                )
            )
            continue

        caps_doc, caps_status, caps_reason = _get_caps(resolved_url)
        if caps_doc is None:
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=resolved_url,
                    status=caps_status,
                    reason=caps_reason,
                    catalog_state=cat_state,
                )
            )
            continue
        schema_version = caps_doc.get("schema_version")
        tables_obj = caps_doc.get("tables")
        idx_sha = caps_doc.get("catalogSha256")
        if schema_version == LEGACY_ROW_SEARCH_SCHEMA or not isinstance(tables_obj, Mapping):
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=resolved_url,
                    status="unknown",
                    reason="capabilities_missing_tables",
                    catalog_state=cat_state,
                    caps_doc=caps_doc,
                )
            )
            continue
        if schema_version != V2_MANIFEST_SCHEMA or not _is_hex64(idx_sha):
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=resolved_url,
                    status="unknown",
                    reason="invalid_capabilities_metadata",
                    catalog_state=cat_state,
                    caps_doc=caps_doc,
                )
            )
            continue

        same_digest = idx_sha == cat_state.catalog_sha256
        cat_doc: dict[str, Any] | None = None
        if not same_digest:
            cat_doc, cat_err = _get_catalog_doc(alias)
            if cat_doc is None:
                results.append(
                    _degraded_offer(
                        catalog=alias,
                        plane=plane,
                        offer_url=offer_url,
                        resolved_url=resolved_url,
                        status="unknown" if cat_err == "catalog_digest_mismatch" else "unreachable",
                        reason=cat_err or "catalog_fetch_failed",
                        catalog_state=cat_state,
                        caps_doc=caps_doc,
                    )
                )
                continue

        planes_to_check = (
            [
                p
                for p, key in (("rowSearch", "search"), ("exactKeyIndex", "exactKeys"), ("graphIndex", "graph"))
                if key in tables_obj
            ]
            if plane == "auto"
            else [plane]
        )
        if not planes_to_check:
            results.append(
                _degraded_offer(
                    catalog=alias,
                    plane=plane,
                    offer_url=offer_url,
                    resolved_url=resolved_url,
                    status="unknown",
                    reason="capabilities_missing_planes",
                    catalog_state=cat_state,
                    caps_doc=caps_doc,
                )
            )
            continue
        for active_plane in planes_to_check:
            if active_plane == "rowSearch":
                results.append(
                    _compare_row_search_offer(
                        catalog_alias=alias,
                        offer_url=offer_url,
                        resolved_url=resolved_url,
                        offer_tables=spec["tables"],
                        offer_capabilities=spec["capabilities"],
                        caps_doc=caps_doc,
                        catalog_state=cat_state,
                        catalog_doc=cat_doc,
                    )
                )
            elif active_plane == "exactKeyIndex":
                results.append(
                    _compare_exact_key_offer(
                        catalog_alias=alias,
                        offer_url=offer_url,
                        resolved_url=resolved_url,
                        offer_tables=spec["tables"],
                        caps_doc=caps_doc,
                        catalog_state=cat_state,
                        catalog_doc=cat_doc,
                    )
                )
            elif active_plane == "graphIndex":
                results.append(
                    _compare_graph_offer(
                        catalog_alias=alias,
                        offer_url=offer_url,
                        resolved_url=resolved_url,
                        caps_doc=caps_doc,
                        catalog_state=cat_state,
                        catalog_doc=cat_doc,
                    )
                )

    counts = {status: sum(1 for offer in results if offer.status == status) for status in FRESHNESS_STATUSES}
    return FreshnessReport(
        overall_status=_overall_status(results),
        checked_at=checked_at,
        counts=counts,
        catalogs=tuple(catalog_states.values()),
        offers=tuple(results),
    )


def format_freshness_markdown(report: FreshnessReport) -> str:
    """Render a concise Markdown summary suitable for terminal output or GitHub step summaries."""
    lines = ["## Index Freshness Report", ""]
    if report.checked_at:
        lines.append(f"- Checked at: `{report.checked_at}`")
    lines.append(f"- Overall status: `{report.overall_status}`")
    summary_parts = [f"{report.counts.get(status, 0)} {status}" for status in FRESHNESS_STATUSES]
    lines.append(f"- Offers: {', '.join(summary_parts)}")
    lines.append("")

    if report.offers:
        lines.extend([
            "| Catalog | Release | Plane | Status | Details |",
            "| --- | --- | --- | --- | --- |",
        ])
        for offer in report.offers:
            release = f"`{offer.current_release_id[:12]}`" if offer.current_release_id else "n/a"
            detail = _format_offer_detail(offer)
            lines.append(f"| `{offer.catalog}` | {release} | `{offer.plane}` | `{offer.status}` | {detail} |")
        lines.append("")
    else:
        lines.append("No index offers configured.")
        lines.append("")

    cat_by_alias = {item.catalog: item for item in report.catalogs}
    offered = {offer.catalog for offer in report.offers}
    unoffered = [cat_by_alias[alias] for alias in sorted(cat_by_alias) if alias not in offered]
    if unoffered:
        lines.append("### Catalogs without configured index offers")
        lines.append("")
        for item in unoffered:
            rel = item.release_id[:12] if item.release_id else "n/a"
            sha = item.catalog_sha256[:12] if item.catalog_sha256 else "n/a"
            lines.append(f"- `{item.catalog}`: pointer `{item.status}` (`{rel}`, sha256 `{sha}`)")
        lines.append("")

    flagged = [offer for offer in report.offers if offer.status != "fresh" or offer.issues]
    if flagged:
        lines.append("### Details")
        lines.append("")
        for offer in flagged:
            extra = f" ({'; '.join(offer.issues)})" if offer.issues else ""
            facets_note = (
                f" [facets: `{offer.facets_status}`]" if offer.facets_status and offer.facets_status != "fresh" else ""
            )
            lines.append(f"- `{offer.catalog}` / `{offer.plane}`: `{offer.status}` — {offer.reason}{facets_note}{extra}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _format_offer_detail(offer: OfferFreshness) -> str:
    if offer.status == "fresh":
        if offer.plane == "graphIndex":
            return f"{len(offer.tables)} internal node tables current"
        return f"{len(offer.tables)}/{len(offer.tables)} tables current"
    if offer.issues:
        shown = ", ".join(offer.issues[:3])
        if len(offer.issues) > 3:
            shown += f", +{len(offer.issues) - 3} more"
        suffix = " (facets 409)" if offer.facets_status == "catalog_mismatch" else ""
        return f"{shown}{suffix}"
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
        alias = alias.strip()
        url = url.strip()
        if not sep or not alias or not url:
            raise CodedError("INDEX-FRESHNESS-ARGS", f"Expected ALIAS=URL for --index-url, got {raw!r}.")
        if alias in overrides:
            raise CodedError("INDEX-FRESHNESS-ARGS", f"Repeated --index-url override for {alias!r}.")
        overrides[alias] = url
    return overrides
