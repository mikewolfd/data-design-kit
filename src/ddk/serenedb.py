"""Bounded HTTP client for SereneDB search, facets, and records."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import os
import time
from typing import Any
import urllib.error
from urllib.parse import quote, urlencode, urlsplit
import urllib.request

from .catalog_access import DEFAULT_HTTP_USER_AGENT, CatalogError
from .documents import json_dumps, parse_json
from .serenedb_compile import (
    DICTIONARY_NAME as DICTIONARY_NAME,
    DICTIONARY_SQL as DICTIONARY_SQL,
    FRAGMENTS_NAME as FRAGMENTS_NAME,
    INDEX_NAME as INDEX_NAME,
    INDEX_ROW_GROUP_ROWS as INDEX_ROW_GROUP_ROWS,
    SEGMENT_MEMORY_BYTES as SEGMENT_MEMORY_BYTES,
    SERENEDB_ADAPTER as SERENEDB_ADAPTER,
    VIEW_NAME as VIEW_NAME,
    compile_serenedb_corpus_sql as compile_serenedb_corpus_sql,
    compile_serenedb_dataset_manifest as compile_serenedb_dataset_manifest,
    compile_serenedb_index_sql as compile_serenedb_index_sql,
    infer_serenedb_fields as infer_serenedb_fields,
    serenedb_catalog_document as serenedb_catalog_document,
)
from .serenedb_policy import (
    COLLECTION_NAME_RE as COLLECTION_NAME_RE,
    MAX_FACET_FIELDS as MAX_FACET_FIELDS,
    _build_batch_facet_wire,
    _build_catalog_maps,
    _build_facet_inner_request,
    _build_single_facet_wire,
    _normalize_search_request,
    _get_allowed,
    _release_disclosures,
    _resolve_scope_and_allowed,
    admitted_facet_fields,
    build_interpreted_wire_payload,
    decode_member_key as decode_member_key,
    fuse_branch_search_results,
    is_interpreted_response_disclosed,
    normalize_citation_roles,
    normalize_filters_all,
    normalize_search_sort as normalize_search_sort,
    normalize_serenedb_source_id as normalize_serenedb_source_id,
    project_search_record,
    public_search_field_scope,
    record_key_disclosure,
    resolve_collection,
    resolve_record_scope,
    resolve_target_collection,
    sanitize_search_results,
    search_field_scopes_match,
    should_attempt_interpreted_search,
    validate_catalog_metadata,
    validate_collection_name as validate_collection_name,
    validate_predicates_against_allowed,
)

MAX_RESPONSE_BYTES = 8 * 1024**2


HttpTransport = Callable[[str, str, dict[str, str], bytes | None, float], tuple[int, dict[str, str], bytes]]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects so service auth headers never leave the configured SereneDB origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "Redirects are refused on SereneDB transport", headers, fp)


def default_serenedb_http_transport(
    method: str,
    url: str,
    headers: dict[str, str],
    body: bytes | None,
    timeout: float,
) -> tuple[int, dict[str, str], bytes]:
    """Default stdlib HTTP/HTTPS transport refusing redirects so auth headers never leave the origin."""
    opener = urllib.request.build_opener(_NoRedirectHandler)
    req_headers = dict(headers)
    if not any(k.lower() == "user-agent" for k in req_headers):
        req_headers["User-Agent"] = DEFAULT_HTTP_USER_AGENT
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return status, resp_headers, resp.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as exc:
        resp_headers = {k.lower(): v for k, v in (exc.headers.items() if exc.headers else ())}
        payload = exc.read(MAX_RESPONSE_BYTES + 1) if exc.fp is not None else b""
        return exc.code, resp_headers, payload


@dataclass
class SereneDbConfig:
    """Connection configuration for a remote SereneDB / ``spicyengine`` instance (e.g. DigitalOcean Droplet)."""

    base_url: str
    bearer_token: str | None = None
    cf_access_client_id: str | None = None
    cf_access_client_secret: str | None = None
    timeout_seconds: float = 10.0

    @classmethod
    def from_env(cls, base_url: str | None = None) -> SereneDbConfig | None:
        resolved_url = (base_url or os.environ.get("DDK_SERENEDB_URL") or os.environ.get("SERENEDB_URL") or "").strip()
        if not resolved_url:
            return None
        return cls(
            base_url=resolved_url,
            bearer_token=(os.environ.get("DDK_SERENEDB_TOKEN") or "").strip() or None,
            cf_access_client_id=(os.environ.get("CF_ACCESS_CLIENT_ID") or "").strip() or None,
            cf_access_client_secret=(os.environ.get("CF_ACCESS_CLIENT_SECRET") or "").strip() or None,
            timeout_seconds=float(os.environ.get("DDK_SERENEDB_TIMEOUT_SECONDS") or "10.0"),
        )


class SereneDbSearchAdapter:
    """Authoritative ``SearchEnginePort`` client speaking ``spicyengine``'s ``/v1/*`` HTTP protocol."""

    _MAX_CACHED_COLLECTIONS = 32
    _DEFAULT_COLLECTION_KEY = "__default__"

    def __init__(
        self,
        config: SereneDbConfig | str,
        *,
        http_transport: HttpTransport | None = None,
    ) -> None:
        if isinstance(config, str):
            config = SereneDbConfig(base_url=config)
        parsed = urlsplit(config.base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise CatalogError("CATALOG-SERENEDB-URL", "SereneDB base_url must be an explicit http:// or https:// URL.")
        if parsed.username or parsed.password:
            raise CatalogError("CATALOG-SERENEDB-CREDENTIALS", "Pass SereneDB tokens via headers/env, never in base_url.")
        self._config = config
        self._base_url = config.base_url.rstrip("/")
        self._transport = http_transport or default_serenedb_http_transport
        self._cached_config_version: dict[str, str] = {}
        self._cached_catalog_meta: dict[str, dict[str, Any]] = {}

    @property
    def base_url(self) -> str:
        return self._base_url

    def _scrub_secrets(self, text: str) -> str:
        out = str(text)
        for secret in (
            self._config.bearer_token,
            self._config.cf_access_client_id,
            self._config.cf_access_client_secret,
        ):
            if secret:
                out = out.replace(secret, "[REDACTED]")
        return out

    def _auth_headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self._config.bearer_token:
            headers["Authorization"] = f"Bearer {self._config.bearer_token}"
        if self._config.cf_access_client_id and self._config.cf_access_client_secret:
            headers["CF-Access-Client-Id"] = self._config.cf_access_client_id
            headers["CF-Access-Client-Secret"] = self._config.cf_access_client_secret
        return headers

    def _request_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        allow_statuses: tuple[int, ...] = (),
    ) -> tuple[int, Any]:
        url = f"{self._base_url}{path}"
        headers = self._auth_headers()
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
            body = json_dumps(payload).encode("utf-8")
        try:
            budget = self._config.timeout_seconds if timeout is None else min(self._config.timeout_seconds, timeout)
            status, _, raw = self._transport(method, url, headers, body, budget)
        except Exception as exc:
            safe_msg = self._scrub_secrets(f"SereneDB endpoint unreachable ({type(exc).__name__}): {exc}")
            raise CatalogError("CATALOG-SEARCH-UNAVAILABLE", safe_msg, status="unknown") from None

        if status in {301, 302, 303, 307, 308}:
            raise CatalogError("CATALOG-SEARCH-REDIRECT-REFUSED", "SereneDB transport refused an unexpected HTTP redirect.", status="unknown")
        if (status in {502, 503, 504} or status >= 500) and status not in allow_statuses:
            raise CatalogError(
                "CATALOG-SEARCH-UNAVAILABLE",
                f"SereneDB origin returned HTTP {status}; search is temporarily unavailable while R2 catalog access remains online.",
                status="unknown",
            )
        if len(raw) > MAX_RESPONSE_BYTES:
            raise CatalogError("CATALOG-SEARCH-ERROR", "SereneDB response exceeded its byte budget.")
        parsed_body: Any = None
        if raw:
            try:
                parsed_body = parse_json(raw)
            except Exception:
                if status != 200:
                    parsed_body = {"error": self._scrub_secrets(raw.decode("utf-8", errors="replace")[:256])}
        return status, parsed_body

    def _collection_key(self, collection: str | None = None) -> str:
        if isinstance(collection, str) and collection.strip():
            return collection.strip()
        return self._DEFAULT_COLLECTION_KEY

    def _get_cached_meta(self, collection: str | None = None) -> dict[str, Any] | None:
        key = self._collection_key(collection)
        meta = self._cached_catalog_meta.get(key)
        if meta is not None:
            del self._cached_catalog_meta[key]
            self._cached_catalog_meta[key] = meta
        return meta

    def _set_cached_meta(self, collection: str | None, meta: dict[str, Any]) -> None:
        key = self._collection_key(collection)
        self._cached_catalog_meta.pop(key, None)
        self._cached_catalog_meta[key] = meta
        if isinstance(meta.get("configVersion"), str):
            self._cached_config_version[key] = meta["configVersion"]
        while len(self._cached_catalog_meta) > self._MAX_CACHED_COLLECTIONS:
            oldest = next(iter(self._cached_catalog_meta))
            self._cached_catalog_meta.pop(oldest, None)
            self._cached_config_version.pop(oldest, None)

    def _clear_catalog_meta(self, collection: str | None = None) -> None:
        key = self._collection_key(collection)
        self._cached_catalog_meta.pop(key, None)
        self._cached_config_version.pop(key, None)

    def catalogs(self, *, timeout: float | None = None, collection: str | None = None) -> dict[str, Any]:
        valid_collection = validate_collection_name(collection)
        self._clear_catalog_meta(valid_collection)
        path = (
            f"/v1/catalogs?{urlencode({'collection': valid_collection})}"
            if valid_collection
            else "/v1/catalogs"
        )
        status, data = self._request_json("GET", path, timeout=timeout)
        if valid_collection and status == 404:
            msg = data.get("error", f"Unknown collection: {valid_collection}") if isinstance(data, dict) else f"Unknown collection: {valid_collection}"
            raise CatalogError("CATALOG-SEARCH-UNKNOWN-COLLECTION", str(msg))
        validated = validate_catalog_metadata(status, data)
        self._set_cached_meta(valid_collection, validated)
        return data

    def search(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any] | None = None,
        audience: str | None = None,
        collection: str | None = None,
    ) -> dict[str, Any]:
        audience = audience or (catalog or {}).get("audience", "public")
        request = {**request, "sort": normalize_search_sort(request.get("sort"))}
        if "filters" in request and not isinstance(request.get("filters"), Mapping):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search filters must be an object when supplied.")
        if "filters_all" in request:
            normalize_filters_all(request.get("filters_all"))
        if "citation_roles" in request:
            normalize_citation_roles(request.get("citation_roles"))
        validate_collection_name(request.get("collection"))
        validate_collection_name(collection)
        resolve_target_collection(None, catalog)

        raw_filters = request.get("filters")
        has_source_id_filter = isinstance(raw_filters, Mapping) and "source_id" in raw_filters
        if (
            catalog is not None
            and not request.get("dataset")
            and not has_source_id_filter
            and not request.get("collection")
            and not collection
        ):
            probe_maps = _build_catalog_maps(catalog, audience)
            if len(probe_maps["mapped_source_ids"]) > 1:
                return self._search_multi_source_catalog(request, catalog=catalog, audience=audience, maps=probe_maps)

        maps, target_alias, ds_filter_sid, effective_allowed = _resolve_scope_and_allowed(
            catalog, audience, request, "search"
        )
        resolved_target = maps["source_targets"].get(ds_filter_sid) if ds_filter_sid else None
        eff_collection = resolve_collection(request, catalog, collection, target=resolved_target)
        col_key = self._collection_key(eff_collection)

        caller_pinned_cv = bool(request.get("configVersion"))
        if self._get_cached_meta(eff_collection) is None and (
            effective_allowed is not None or request["sort"] == "recency" or request.get("date_from") or request.get("date_to")
        ):
            self.catalogs(collection=eff_collection)

        def send() -> tuple[int, Any, dict[str, Any], Mapping[str, Any], dict[str, Any] | None, bool]:
            meta = self._get_cached_meta(eff_collection) or {}
            metadata_version = meta.get("configVersion")
            if effective_allowed is not None and not metadata_version:
                raise CatalogError("CATALOG-SEARCH-ERROR", "Restricted search requires versioned catalog metadata.")
            if effective_allowed is not None and metadata_version and caller_pinned_cv and request["configVersion"] != metadata_version:
                raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
            allowed = _get_allowed(maps, target_alias, meta) if catalog is not None else None
            target = maps["source_targets"].get(ds_filter_sid, {}) if ds_filter_sid else {}
            validate_predicates_against_allowed(request, allowed, meta, target)
            search_fields = public_search_field_scope(allowed, target, meta)
            wire = _normalize_search_request(
                request,
                dataset_filter_sid=ds_filter_sid,
                config_version=metadata_version or self._cached_config_version.get(col_key),
                search_fields=search_fields,
                collection=eff_collection,
            )
            used_interpreted = False
            if should_attempt_interpreted_search(request, meta):
                interp_wire = build_interpreted_wire_payload(wire, request)
                i_status, i_data = self._request_json(
                    "POST", "/v1/search/interpreted", interp_wire, allow_statuses=(501,),
                )
                if i_status in (400, 404, 405, 501):
                    status, data = self._request_json("POST", "/v1/search", wire)
                elif i_status == 200 and wire.get("configVersion") and (
                    (effective_allowed is not None or isinstance((i_data or {}).get("configVersion"), str))
                    and (i_data or {}).get("configVersion") != wire["configVersion"]
                ):
                    return 409, i_data, wire, meta, search_fields, False
                elif i_status == 200 and not is_interpreted_response_disclosed(
                    i_data.get("request") if isinstance(i_data, Mapping) else None,
                    allowed,
                    target,
                    meta,
                    search_fields,
                    wire.get("source_id") if isinstance(wire.get("source_id"), str) else None,
                ):
                    status, data = self._request_json("POST", "/v1/search", wire)
                else:
                    status, data = i_status, i_data
                    used_interpreted = status == 200
            else:
                status, data = self._request_json("POST", "/v1/search", wire)
            if status == 200 and wire.get("configVersion"):
                response_version = data.get("configVersion") if isinstance(data, dict) else None
                if (effective_allowed is not None or isinstance(response_version, str)) and response_version != wire["configVersion"]:
                    status = 409
            return status, data, wire, meta, search_fields, used_interpreted

        status, data, wire_req, meta, search_fields, used_interpreted = send()
        if status == 409 and not caller_pinned_cv:
            self.catalogs(collection=eff_collection)
            status, data, wire_req, meta, search_fields, used_interpreted = send()
        if status == 409:
            self._clear_catalog_meta(eff_collection)
            raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")

        if status == 404 and eff_collection:
            msg = data.get("error", f"Unknown collection: {eff_collection}") if isinstance(data, dict) else f"Unknown collection: {eff_collection}"
            raise CatalogError("CATALOG-SEARCH-UNKNOWN-COLLECTION", str(msg))
        if status == 400:
            msg = data.get("error", "Invalid search request") if isinstance(data, dict) else "Invalid search request"
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", str(msg))
        if status != 200 or not isinstance(data, dict):
            raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/search returned HTTP {status}")

        if isinstance(data.get("configVersion"), str):
            self._cached_config_version[col_key] = data["configVersion"]

        resp_req = data.get("request") if isinstance(data.get("request"), Mapping) else {}
        score_verified = bool(search_fields and search_field_scopes_match(search_fields, resp_req.get("search_fields")))
        return {
            "status": "succeeded",
            "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersion": data.get("configVersion")},
            "request": data.get("request", wire_req),
            **(
                {"interpretation": data["interpretation"]}
                if used_interpreted and isinstance(data.get("interpretation"), Mapping)
                else {}
            ),
            "results": sanitize_search_results(
                data.get("results"), wire_req.get("source_id"), target_alias, maps, catalog is not None, meta,
                score_verified=score_verified,
            ),
            "hasMore": bool(data.get("hasMore", False)),
            "pageLimitReached": bool(data.get("pageLimitReached", False)),
            "configVersion": data.get("configVersion"),
            **_release_disclosures(catalog),
        }

    def _search_multi_source_catalog(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any],
        audience: str,
        maps: Mapping[str, Any],
    ) -> dict[str, Any]:
        raw_limit = request.get("limit", 25)
        if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or not (1 <= raw_limit <= 50):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search limit must be an integer between 1 and 50.")
        raw_page = request.get("page", 1)
        if isinstance(raw_page, bool) or not isinstance(raw_page, int) or raw_page < 1:
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search page must be an integer >= 1.")
        if raw_page * raw_limit > 100:
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Multi-source search window page * limit cannot exceed 100.")
        branch_limit = min(50, max(raw_page * raw_limit + 1, raw_limit))
        branches: list[tuple[list[dict[str, Any]], float]] = []
        skipped: list[dict[str, Any]] = []
        config_versions: dict[str, str] = {}
        any_has_more = False
        any_page_limit = False
        first_interpretation: dict[str, Any] | None = None
        for sid in maps["mapped_source_ids"]:
            alias = maps["source_to_alias"].get(sid)
            if not alias:
                continue
            target = maps["source_targets"].get(sid) or {}
            col = resolve_target_collection(target, catalog)
            try:
                sub_req = {**request, "dataset": alias, "limit": branch_limit, "page": 1}
                res = self.search(sub_req, catalog=catalog, audience=audience)
            except CatalogError as exc:
                if exc.code in ("CATALOG-SEARCH-ARGUMENTS", "CATALOG-DATASET-UNKNOWN"):
                    skipped.append({"sourceId": sid, **({"collection": col} if col else {}), "reason": exc.code})
                    continue
                raise
            hits = list(res.get("results") or ())
            if col:
                for h in hits:
                    if isinstance(h, dict) and "collection" not in h:
                        h["collection"] = col
                if isinstance(res.get("configVersion"), str):
                    config_versions[col] = res["configVersion"]
            branches.append((hits, 1.0))
            if res.get("hasMore"):
                any_has_more = True
            if res.get("pageLimitReached"):
                any_page_limit = True
            if first_interpretation is None and isinstance(res.get("interpretation"), dict):
                first_interpretation = res["interpretation"]
        if not branches:
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "No disclosed dataset in this catalog supports the requested search predicates.")
        fused_hits, fused_more = fuse_branch_search_results(
            branches,
            limit=raw_limit,
            page=raw_page,
            sort=request["sort"],
            date_field=request.get("date_field"),
        )
        return {
            "status": "succeeded",
            "mode": "cross_catalog",
            "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersions": config_versions},
            "skippedSources": skipped,
            "fusion": {"method": "rrf", "k": 60, "branchLimit": 100},
            "request": {**request, "limit": raw_limit, "page": raw_page},
            **({"interpretation": first_interpretation} if first_interpretation is not None else {}),
            "results": fused_hits,
            "hasMore": fused_more or any_has_more,
            "pageLimitReached": any_page_limit,
            "configVersion": next(iter(config_versions.values()), None) if len(config_versions) == 1 else None,
            "configVersions": config_versions,
            **_release_disclosures(catalog),
        }

    def facets(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any] | None = None,
        audience: str | None = None,
        collection: str | None = None,
    ) -> dict[str, Any]:
        audience = audience or (catalog or {}).get("audience", "public")
        request = {**request, "sort": normalize_search_sort(request.get("sort"))}
        if "filters" in request and not isinstance(request.get("filters"), Mapping):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search filters must be an object when supplied.")
        if "filters_all" in request:
            normalize_filters_all(request.get("filters_all"))
        if "citation_roles" in request:
            normalize_citation_roles(request.get("citation_roles"))
        validate_collection_name(request.get("collection"))
        validate_collection_name(collection)
        resolve_target_collection(None, catalog)
        maps, target_alias, ds_filter_sid, effective_allowed = _resolve_scope_and_allowed(
            catalog, audience, request, "facets"
        )
        resolved_target = maps["source_targets"].get(ds_filter_sid) if ds_filter_sid else None
        eff_collection = resolve_collection(request, catalog, collection, target=resolved_target)
        col_key = self._collection_key(eff_collection)

        caller_pinned_cv = bool(request.get("configVersion"))
        raw_field = request.get("field")
        explicit_field = raw_field.strip() if isinstance(raw_field, str) and raw_field.strip() else None

        deadline = time.monotonic() + float(self._config.timeout_seconds)

        def remaining() -> float:
            budget = deadline - time.monotonic()
            if budget <= 0:
                raise CatalogError("CATALOG-SEARCH-UNAVAILABLE", "Facet aggregation exceeded timeout budget.")
            return budget

        if self._get_cached_meta(eff_collection) is None and (
            not explicit_field or effective_allowed is not None or request["sort"] == "recency"
            or request.get("date_from") or request.get("date_to")
        ):
            self.catalogs(timeout=remaining(), collection=eff_collection)

        inner_req = _build_facet_inner_request(request, ds_filter_sid)
        facets_map: dict[str, list[Any]] = {}
        missing_counts: dict[str, int | None] = {}
        counts_unavail_by_field: dict[str, bool] = {}
        after_by_field: dict[str, str | None] = {}
        has_more_by_field: dict[str, bool] = {}
        field_errors: dict[str, str] = {}
        resolved_cv: str | None = None
        batch_unsupported = False

        def record_field_facet(field_name: str, entry: Mapping[str, Any]) -> None:
            facets_map[field_name] = list(entry.get("values") or ()) if isinstance(entry.get("values"), list) else []
            unavail = bool(entry.get("countsUnavailable"))
            if unavail:
                counts_unavail_by_field[field_name] = True
                missing_counts[field_name] = None
            elif isinstance(entry.get("missingCount"), int) and not isinstance(entry.get("missingCount"), bool):
                missing_counts[field_name] = entry["missingCount"]
            else:
                missing_counts[field_name] = None
            has_more_by_field[field_name] = bool(entry.get("hasMore"))
            after_by_field[field_name] = entry.get("after") if isinstance(entry.get("after"), str) else None

        for attempt in range(2):
            meta = self._get_cached_meta(eff_collection) or {}
            allowed = _get_allowed(maps, target_alias, meta) if catalog is not None else None
            if allowed is not None and meta.get("configVersion") and caller_pinned_cv and request["configVersion"] != meta["configVersion"]:
                raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
            if allowed is not None and not meta.get("configVersion"):
                raise CatalogError("CATALOG-SEARCH-ERROR", "Restricted facets require versioned catalog metadata.")
            target = maps["source_targets"].get(ds_filter_sid, {}) if ds_filter_sid else {}
            validate_predicates_against_allowed(request, allowed, meta, target)
            inner_req = _build_facet_inner_request(
                request, ds_filter_sid, public_search_field_scope(allowed, target, meta),
            )
            requested_fields = admitted_facet_fields(request, explicit_field, allowed, meta, target)
            facets_map = {}
            missing_counts = {}
            counts_unavail_by_field = {}
            after_by_field = {}
            has_more_by_field = {}
            field_errors = {}
            current_cv = request.get("configVersion") or meta.get("configVersion") or self._cached_config_version.get(col_key)
            resolved_cv = current_cv
            restart_for_409 = False

            has_prefix_or_after = (
                (isinstance(request.get("prefix"), str) and bool(request["prefix"]))
                or (isinstance(request.get("after"), str) and bool(request["after"]))
                or request.get("include_values") is not None
            )

            batch_completed = False
            if not batch_unsupported and not explicit_field and len(requested_fields) > 1 and not has_prefix_or_after:
                batch_wire = _build_batch_facet_wire(
                    requested_fields, inner_req, request, current_cv, eff_collection,
                )
                status, data = self._request_json("POST", "/v1/facets", batch_wire, timeout=remaining())
                response_version = data.get("configVersion") if isinstance(data, dict) else None
                if status == 409 or (
                    status == 200 and current_cv and (allowed is not None or isinstance(response_version, str))
                    and response_version != current_cv
                ):
                    self._clear_catalog_meta(eff_collection)
                    if not caller_pinned_cv and attempt == 0:
                        self.catalogs(timeout=remaining(), collection=eff_collection)
                        restart_for_409 = True
                        continue
                    raise CatalogError("CATALOG-SEARCH-CONFLICT", "SereneDB search index configuration changed during facet computation.")
                if status == 404 and eff_collection:
                    msg = data.get("error", f"Unknown collection: {eff_collection}") if isinstance(data, dict) else f"Unknown collection: {eff_collection}"
                    raise CatalogError("CATALOG-SEARCH-UNKNOWN-COLLECTION", str(msg))
                if status == 200 and isinstance(data, dict) and isinstance(data.get("facets"), dict):
                    if isinstance(data.get("configVersion"), str):
                        self._cached_config_version[col_key] = data["configVersion"]
                        resolved_cv = data["configVersion"]
                        current_cv = data["configVersion"]
                    batch_facets = data["facets"]
                    for field in requested_fields:
                        entry = batch_facets.get(field)
                        if isinstance(entry, Mapping):
                            record_field_facet(field, entry)
                        else:
                            facets_map[field] = []
                            missing_counts[field] = None
                            has_more_by_field[field] = False
                            after_by_field[field] = None
                    batch_completed = True
                elif status == 400:
                    batch_unsupported = True
                else:
                    raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/facets returned HTTP {status}")

            if not batch_completed:
                for field in requested_fields:
                    wire = _build_single_facet_wire(field, inner_req, request, current_cv, eff_collection)
                    status, data = self._request_json("POST", "/v1/facets", wire, timeout=remaining())
                    response_version = data.get("configVersion") if isinstance(data, dict) else None
                    if status == 409 or (
                        status == 200 and current_cv and (allowed is not None or isinstance(response_version, str))
                        and response_version != current_cv
                    ):
                        self._clear_catalog_meta(eff_collection)
                        if not caller_pinned_cv and attempt == 0:
                            self.catalogs(timeout=remaining(), collection=eff_collection)
                            restart_for_409 = True
                            break
                        raise CatalogError("CATALOG-SEARCH-CONFLICT", "SereneDB search index configuration changed during facet computation.")
                    if status == 404 and eff_collection:
                        msg = data.get("error", f"Unknown collection: {eff_collection}") if isinstance(data, dict) else f"Unknown collection: {eff_collection}"
                        raise CatalogError("CATALOG-SEARCH-UNKNOWN-COLLECTION", str(msg))
                    if status == 400:
                        msg = data.get("error", f"Invalid facet request for {field}.") if isinstance(data, dict) else f"Invalid facet request for {field}."
                        if explicit_field:
                            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", str(msg))
                        field_errors[field] = str(msg)
                        continue
                    if status != 200 or not isinstance(data, dict):
                        raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/facets returned HTTP {status}")
                    if isinstance(data.get("configVersion"), str):
                        self._cached_config_version[col_key] = data["configVersion"]
                        resolved_cv = data["configVersion"]
                        current_cv = data["configVersion"]
                    record_field_facet(field, data)

            if not restart_for_409:
                break
        else:
            raise CatalogError("CATALOG-SEARCH-CONFLICT", "SereneDB search index configuration kept changing during facet computation.")

        raw_labels = meta.get("facetLabels") or {}
        filtered_labels: dict[str, dict[str, str]] = {}
        for field, buckets in facets_map.items():
            label_dict = raw_labels.get(field)
            if not isinstance(label_dict, dict):
                continue
            scoped: dict[str, str] = {}
            for bucket in buckets:
                val = bucket.get("value") if isinstance(bucket, dict) else None
                if isinstance(val, str) and isinstance(label_dict.get(val), str):
                    scoped[val] = label_dict[val]
            if scoped:
                filtered_labels[field] = scoped

        out: dict[str, Any] = {
            "status": "succeeded",
            "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersion": resolved_cv},
            "configVersion": resolved_cv,
            "facets": facets_map,
            "missingCounts": missing_counts,
            "countsUnavailableByField": counts_unavail_by_field,
            **({"fieldErrors": field_errors} if field_errors else {}),
            "facetLabels": filtered_labels,
            **(
                {
                    "field": explicit_field,
                    "values": facets_map.get(explicit_field, []),
                    "missingCount": missing_counts.get(explicit_field),
                    "countsUnavailable": bool(counts_unavail_by_field.get(explicit_field)),
                    "hasMore": has_more_by_field.get(explicit_field, False),
                    "after": after_by_field.get(explicit_field),
                }
                if explicit_field
                else {
                    "hasMore": has_more_by_field,
                    "after": after_by_field,
                }
            ),
            **_release_disclosures(catalog),
        }
        return out

    def record(
        self,
        record_id: str,
        *,
        catalog: dict[str, Any] | None = None,
        audience: str | None = None,
        collection: str | None = None,
    ) -> dict[str, Any]:
        validate_collection_name(collection)
        resolve_target_collection(None, catalog)
        scope = resolve_record_scope(record_id, catalog, audience or (catalog or {}).get("audience", "public"))
        allowed, _, _, maps, sid = scope
        resolved_target = maps["source_targets"].get(sid)
        eff_collection = resolve_collection(None, catalog, collection, target=resolved_target)
        if allowed is not None and self._get_cached_meta(eff_collection) is None:
            self.catalogs(collection=eff_collection)

        meta = self._get_cached_meta(eff_collection) or {}
        if catalog is not None:
            paths, alias, maps, sid = scope[1:]
            scope = (_get_allowed(maps, alias, meta), paths, alias, maps, sid)
        key = record_key_disclosure(scope, meta)
        config_version = meta.get("configVersion")
        if allowed is not None and not config_version:
            raise CatalogError("CATALOG-SEARCH-ERROR", "Restricted record access requires versioned catalog metadata.")
        query: dict[str, str] = {}
        if eff_collection:
            query["collection"] = eff_collection
        query["id"] = record_id
        if config_version:
            query["configVersion"] = config_version
        qs = urlencode(query)
        status, data = self._request_json("GET", f"/v1/record?{qs}")
        if status == 404:
            if eff_collection and isinstance(data, dict) and isinstance(data.get("error"), str) and "unknown collection" in data["error"].lower():
                raise CatalogError("CATALOG-SEARCH-UNKNOWN-COLLECTION", data["error"])
            return {"status": "missing", **({"id": record_id} if key[0] else {}), **_release_disclosures(catalog)}
        response_version = data.get("configVersion") if isinstance(data, dict) else None
        if status == 409 or (
            status == 200 and config_version and (allowed is not None or isinstance(response_version, str))
            and response_version != config_version
        ):
            self._clear_catalog_meta(eff_collection)
            raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
        if status != 200 or not isinstance(data, dict):
            raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/record returned HTTP {status}")

        return {
            **project_search_record(data, scope, key, meta),
            **_release_disclosures(catalog),
        }
