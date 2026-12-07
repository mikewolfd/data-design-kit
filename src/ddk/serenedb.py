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
    MAX_FACET_FIELDS as MAX_FACET_FIELDS,
    _build_facet_inner_request,
    _build_single_facet_wire,
    _normalize_search_request,
    _get_allowed,
    _release_disclosures,
    _resolve_scope_and_allowed,
    admitted_facet_fields,
    decode_member_key as decode_member_key,
    normalize_search_sort as normalize_search_sort,
    normalize_serenedb_source_id as normalize_serenedb_source_id,
    project_search_record,
    public_search_field_scope,
    record_key_disclosure,
    resolve_record_scope,
    sanitize_search_results,
    search_field_scopes_match,
    validate_catalog_metadata,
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
        self._cached_config_version: str | None = None
        self._cached_catalog_meta: dict[str, Any] | None = None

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
        self, method: str, path: str, payload: dict[str, Any] | None = None, *, timeout: float | None = None,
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
        if status in {502, 503, 504} or status >= 500:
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

    def _clear_catalog_meta(self) -> None:
        self._cached_catalog_meta = None
        self._cached_config_version = None

    def catalogs(self, *, timeout: float | None = None) -> dict[str, Any]:
        self._clear_catalog_meta()
        status, data = self._request_json("GET", "/v1/catalogs", timeout=timeout)

        self._cached_catalog_meta = validate_catalog_metadata(status, data)
        self._cached_config_version = data["configVersion"]
        return data

    def search(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any] | None = None,
        audience: str | None = None,
    ) -> dict[str, Any]:
        audience = audience or (catalog or {}).get("audience", "public")
        request = {**request, "sort": normalize_search_sort(request.get("sort"))}
        maps, target_alias, ds_filter_sid, effective_allowed = _resolve_scope_and_allowed(
            catalog, audience, request, "search"
        )

        caller_pinned_cv = bool(request.get("configVersion"))
        if self._cached_catalog_meta is None and (
            effective_allowed is not None or request["sort"] == "recency" or request.get("date_from") or request.get("date_to")
        ):
            self.catalogs()
        def send() -> tuple[int, Any, dict[str, Any], Mapping[str, Any], dict[str, Any] | None]:
            meta = self._cached_catalog_meta or {}
            metadata_version = meta.get("configVersion")
            if effective_allowed is not None and not metadata_version:
                raise CatalogError("CATALOG-SEARCH-ERROR", "Restricted search requires versioned catalog metadata.")
            if effective_allowed is not None and metadata_version and caller_pinned_cv and request["configVersion"] != metadata_version:
                raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
            allowed = _get_allowed(maps, target_alias, meta) if catalog is not None else None
            validate_predicates_against_allowed(request, allowed, meta)
            target = maps["source_targets"].get(ds_filter_sid, {}) if ds_filter_sid else {}
            search_fields = public_search_field_scope(allowed, target, meta)
            wire = _normalize_search_request(
                request,
                dataset_filter_sid=ds_filter_sid,
                config_version=metadata_version or self._cached_config_version,
                search_fields=search_fields,
            )
            status, data = self._request_json("POST", "/v1/search", wire)
            if status == 200 and wire.get("configVersion"):
                response_version = data.get("configVersion") if isinstance(data, dict) else None
                if (effective_allowed is not None or isinstance(response_version, str)) and response_version != wire["configVersion"]:
                    status = 409
            return status, data, wire, meta, search_fields

        status, data, wire_req, meta, search_fields = send()
        if status == 409 and not caller_pinned_cv:
            self.catalogs()
            status, data, wire_req, meta, search_fields = send()
        if status == 409:
            self._clear_catalog_meta()
            raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")

        if status == 400:
            msg = data.get("error", "Invalid search request") if isinstance(data, dict) else "Invalid search request"
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", str(msg))
        if status != 200 or not isinstance(data, dict):
            raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/search returned HTTP {status}")

        if isinstance(data.get("configVersion"), str):
            self._cached_config_version = data["configVersion"]

        resp_req = data.get("request") if isinstance(data.get("request"), Mapping) else {}
        score_verified = bool(search_fields and search_field_scopes_match(search_fields, resp_req.get("search_fields")))
        return {
            "status": "succeeded",
            "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersion": data.get("configVersion")},
            "request": data.get("request", wire_req),
            "results": sanitize_search_results(
                data.get("results"), wire_req.get("source_id"), target_alias, maps, catalog is not None, meta,
                score_verified=score_verified,
            ),
            "hasMore": bool(data.get("hasMore", False)),
            "pageLimitReached": bool(data.get("pageLimitReached", False)),
            "configVersion": data.get("configVersion"),
            **_release_disclosures(catalog),
        }

    def facets(
        self,
        request: dict[str, Any],
        *,
        catalog: dict[str, Any] | None = None,
        audience: str | None = None,
    ) -> dict[str, Any]:
        audience = audience or (catalog or {}).get("audience", "public")
        request = {**request, "sort": normalize_search_sort(request.get("sort"))}
        maps, target_alias, ds_filter_sid, effective_allowed = _resolve_scope_and_allowed(
            catalog, audience, request, "facets"
        )

        caller_pinned_cv = bool(request.get("configVersion"))
        raw_field = request.get("field")
        explicit_field = raw_field.strip() if isinstance(raw_field, str) and raw_field.strip() else None

        deadline = time.monotonic() + float(self._config.timeout_seconds)

        def remaining() -> float:
            budget = deadline - time.monotonic()
            if budget <= 0:
                raise CatalogError("CATALOG-SEARCH-UNAVAILABLE", "Facet aggregation exceeded timeout budget.")
            return budget

        if self._cached_catalog_meta is None and (
            not explicit_field or effective_allowed is not None or request["sort"] == "recency"
            or request.get("date_from") or request.get("date_to")
        ):
            self.catalogs(timeout=remaining())

        inner_req = _build_facet_inner_request(request, ds_filter_sid)
        facets_map: dict[str, list[Any]] = {}
        missing_counts: dict[str, int | None] = {}
        counts_unavail_by_field: dict[str, bool] = {}
        after_by_field: dict[str, str | None] = {}
        has_more_by_field: dict[str, bool] = {}
        field_errors: dict[str, str] = {}
        resolved_cv: str | None = None

        for attempt in range(2):
            meta = self._cached_catalog_meta or {}
            allowed = _get_allowed(maps, target_alias, meta) if catalog is not None else None
            if allowed is not None and meta.get("configVersion") and caller_pinned_cv and request["configVersion"] != meta["configVersion"]:
                raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
            if allowed is not None and not meta.get("configVersion"):
                raise CatalogError("CATALOG-SEARCH-ERROR", "Restricted facets require versioned catalog metadata.")
            validate_predicates_against_allowed(request, allowed, meta)
            target = maps["source_targets"].get(ds_filter_sid, {}) if ds_filter_sid else {}
            inner_req = _build_facet_inner_request(
                request, ds_filter_sid, public_search_field_scope(allowed, target, meta),
            )
            requested_fields = admitted_facet_fields(request, explicit_field, allowed, meta)
            facets_map = {}
            missing_counts = {}
            counts_unavail_by_field = {}
            after_by_field = {}
            has_more_by_field = {}
            field_errors = {}
            current_cv = request.get("configVersion") or meta.get("configVersion") or self._cached_config_version
            resolved_cv = current_cv
            restart_for_409 = False

            for field in requested_fields:
                wire = _build_single_facet_wire(field, inner_req, request, current_cv)
                status, data = self._request_json("POST", "/v1/facets", wire, timeout=remaining())
                response_version = data.get("configVersion") if isinstance(data, dict) else None
                if status == 409 or (
                    status == 200 and current_cv and (allowed is not None or isinstance(response_version, str))
                    and response_version != current_cv
                ):
                    self._clear_catalog_meta()
                    if not caller_pinned_cv and attempt == 0:
                        self.catalogs(timeout=remaining())
                        restart_for_409 = True
                        break
                    raise CatalogError("CATALOG-SEARCH-CONFLICT", "SereneDB search index configuration changed during facet computation.")
                if status == 400:
                    msg = data.get("error", f"Invalid facet request for {field}.") if isinstance(data, dict) else f"Invalid facet request for {field}."
                    if explicit_field:
                        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", str(msg))
                    field_errors[field] = str(msg)
                    continue
                if status != 200 or not isinstance(data, dict):
                    raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/facets returned HTTP {status}")
                if isinstance(data.get("configVersion"), str):
                    self._cached_config_version = data["configVersion"]
                    resolved_cv = data["configVersion"]
                    current_cv = data["configVersion"]
                facets_map[field] = list(data.get("values") or ()) if isinstance(data.get("values"), list) else []
                unavail = bool(data.get("countsUnavailable"))
                if unavail:
                    counts_unavail_by_field[field] = True
                    missing_counts[field] = None
                elif isinstance(data.get("missingCount"), int) and not isinstance(data.get("missingCount"), bool):
                    missing_counts[field] = data["missingCount"]
                else:
                    missing_counts[field] = None
                has_more_by_field[field] = bool(data.get("hasMore"))
                after_by_field[field] = data.get("after") if isinstance(data.get("after"), str) else None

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
    ) -> dict[str, Any]:
        scope = resolve_record_scope(record_id, catalog, audience or (catalog or {}).get("audience", "public"))
        allowed, *_ = scope
        if allowed is not None and self._cached_catalog_meta is None:
            self.catalogs()

        meta = self._cached_catalog_meta or {}
        if catalog is not None:
            paths, alias, maps, sid = scope[1:]
            scope = (_get_allowed(maps, alias, meta), paths, alias, maps, sid)
        key = record_key_disclosure(scope, meta)
        config_version = meta.get("configVersion")
        if allowed is not None and not config_version:
            raise CatalogError("CATALOG-SEARCH-ERROR", "Restricted record access requires versioned catalog metadata.")
        query = {"id": record_id}
        if config_version:
            query["configVersion"] = config_version
        qs = urlencode(query)
        status, data = self._request_json("GET", f"/v1/record?{qs}")
        if status == 404:
            return {"status": "missing", **({"id": record_id} if key[0] else {}), **_release_disclosures(catalog)}
        response_version = data.get("configVersion") if isinstance(data, dict) else None
        if status == 409 or (
            status == 200 and config_version and (allowed is not None or isinstance(response_version, str))
            and response_version != config_version
        ):
            self._clear_catalog_meta()
            raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
        if status != 200 or not isinstance(data, dict):
            raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/record returned HTTP {status}")

        return {
            **project_search_record(data, scope, key, meta),
            **_release_disclosures(catalog),
        }
