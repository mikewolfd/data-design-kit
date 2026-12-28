"""Bounded HTTP client for SereneDB search, facets, and records."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import os
import re
import time
from typing import Any
import urllib.error
from urllib.parse import urlencode, urlsplit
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
    MAX_LEGACY_PER_SOURCE_FALLBACK,
    MAX_SEARCH_FIELD_SOURCES,
    _build_batch_facet_wire,
    _build_catalog_maps,
    _build_facet_inner_request,
    _build_single_facet_wire,
    _normalize_search_request,
    _get_allowed,
    _release_disclosures,
    _resolve_scope_and_allowed,
    admitted_facet_fields,
    build_by_source_search_field_scope,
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
    resolve_key_disclosure,
    resolve_record_scope,
    resolve_target_collection,
    sanitize_search_hit,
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


@dataclass(frozen=True)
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
        return {**data, "filterFields": validated["filterFields"], "dateFields": validated["dateFields"]}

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
        mode = request.get("resultMode", "ranked")
        if mode not in ("ranked", "by_collection"):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Unknown search resultMode.")
        if "collection" in request and "collections" in request:
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Specify collection or collections once.")
        if "collections" in request or mode == "by_collection" or (
            catalog and request.get("collection") and not request.get("dataset") and not has_source_id_filter
        ):
            if catalog is None or request.get("dataset") or has_source_id_filter or collection:
                raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Collection lists require catalog scope.")
            names = request.get("collections", [request["collection"]] if request.get("collection") else "all")
            if names != "all" and (
                not isinstance(names, list) or not 1 <= len(names) <= 32
                or not all(isinstance(name, str) and validate_collection_name(name) for name in names)
                or len(set(names)) != len(names)
            ):
                raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Expected a nonempty list of unique collection IDs.")
            maps = _build_catalog_maps(catalog, audience)
            by_collection: dict[str, list[str]] = {}
            default_name = None
            for sid in maps["mapped_source_ids"]:
                col = resolve_target_collection(maps["source_targets"][sid], catalog)
                if not col:
                    default_name = default_name or self.catalogs().get("collection")
                    col = default_name
                by_collection.setdefault(col, []).append(sid)
            selected = list(by_collection) if names == "all" else names
            if not selected or any(col not in by_collection for col in selected):
                raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Unknown search collection in selected catalog.")
            base = {k: v for k, v in request.items() if k not in ("collection", "collections", "resultMode")}

            def ranked(scope):
                source_ids = [sid for col in scope for sid in by_collection[col]]
                return self._search_multi_source_catalog(
                    base, catalog=catalog, audience=audience, maps={**maps, "mapped_source_ids": source_ids}
                )

            if mode == "by_collection":
                return {"status": "succeeded", "mode": mode, "groups": [
                    {"collection": col, "result": ranked([col])} for col in selected
                ]}
            return ranked(selected)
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
            evidence = maps["key_evidence"].get(target_alias) if target_alias else None
            withheld = evidence[3] if evidence and len(evidence) >= 4 else None
            validate_predicates_against_allowed(request, allowed, meta, target)
            search_fields = public_search_field_scope(allowed, target, meta, withheld=withheld)
            pk_disclosed = (
                resolve_key_disclosure(evidence, target, allowed, (meta.get("preparedFields") or {}).get("key"))[0]
                if catalog is not None and target_alias
                else True
            )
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
                i_req = (
                    (i_data.get("request") if isinstance(i_data.get("request"), Mapping) else None)
                    or (i_data.get("effective_request") if isinstance(i_data.get("effective_request"), Mapping) else None)
                    if isinstance(i_data, Mapping)
                    else None
                )
                if i_status in (400, 404, 405, 501):
                    status, data = self._request_json("POST", "/v1/search", wire)
                elif i_status == 200 and wire.get("configVersion") and (
                    (effective_allowed is not None or isinstance((i_data or {}).get("configVersion"), str))
                    and (i_data or {}).get("configVersion") != wire["configVersion"]
                ):
                    return 409, i_data, wire, meta, search_fields, False
                elif i_status == 200 and not is_interpreted_response_disclosed(
                    i_req,
                    allowed,
                    target,
                    meta,
                    search_fields,
                    wire.get("source_id") if isinstance(wire.get("source_id"), str) else None,
                    pk_disclosed=pk_disclosed,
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

        resp_req = (
            (data.get("request") if isinstance(data.get("request"), Mapping) else None)
            or (data.get("effective_request") if isinstance(data.get("effective_request"), Mapping) else None)
            or {}
        )
        score_verified = bool(search_fields and search_field_scopes_match(search_fields, resp_req.get("search_fields")))
        return {
            "status": "succeeded",
            "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersion": data.get("configVersion")},
            "request": resp_req or wire_req,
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
        raw_limit = request.get("limit", 5)
        if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or not (1 <= raw_limit <= 50):
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search limit must be an integer between 1 and 50.")
        raw_page = request.get("page", 1)
        if isinstance(raw_page, bool) or not isinstance(raw_page, int) or raw_page < 1:
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Search page must be an integer >= 1.")
        if raw_page * raw_limit > 100:
            raise CatalogError("CATALOG-SEARCH-ARGUMENTS", "Multi-source search window page * limit cannot exceed 100.")
        needed_rows = min(100, raw_page * raw_limit + 1)
        branch_page_size = min(50, needed_rows)
        branch_pages = (1, 2) if needed_rows > 50 else (1,)
        has_text_query = bool(
            (isinstance(request.get("query"), str) and request["query"].strip())
            or any(isinstance(m, str) and m.strip() for m in (request.get("must") or ()))
        )

        # Group mapped sources by their resolved collection to avoid N-request fan-out storms.
        groups: list[tuple[str | None, list[tuple[str, str, Mapping[str, Any]]]]] = []
        group_idx: dict[str | None, int] = {}
        for sid in maps["mapped_source_ids"]:
            alias = maps["source_to_alias"].get(sid)
            if not alias:
                continue
            target = maps["source_targets"].get(sid) or {}
            col = resolve_target_collection(target, catalog)
            if col not in group_idx:
                group_idx[col] = len(groups)
                groups.append((col, []))
            groups[group_idx[col]][1].append((sid, alias, target))

        branches: list[tuple[list[dict[str, Any]], float]] = []
        skipped: list[dict[str, Any]] = []
        config_versions: dict[str, str] = {}
        any_has_more = False
        any_page_limit = False
        first_interpretation: dict[str, Any] | None = None
        single_collection_direct = len(groups) == 1

        def run_per_source_entries(col: str | None, entries: list[dict[str, Any]]) -> None:
            nonlocal any_has_more, any_page_limit, first_interpretation
            for entry in entries:
                alias = entry["alias"]
                sid = entry["sid"]
                all_hits: list[dict[str, Any]] = []
                for p in branch_pages:
                    try:
                        sub_req = {**request, "dataset": alias, "limit": branch_page_size, "page": p}
                        res = self.search(sub_req, catalog=catalog, audience=audience)
                    except CatalogError as exc:
                        if exc.code in ("CATALOG-SEARCH-ARGUMENTS", "CATALOG-DATASET-UNKNOWN"):
                            skipped.append({"sourceId": sid, **({"collection": col} if col else {}), "reason": exc.code})
                            all_hits = []
                            break
                        raise
                    page_hits = list(res.get("results") or ())
                    if col:
                        for h in page_hits:
                            if isinstance(h, dict) and "collection" not in h:
                                h["collection"] = col
                        if isinstance(res.get("configVersion"), str):
                            config_versions[col] = res["configVersion"]
                    all_hits.extend(page_hits)
                    if res.get("pageLimitReached"):
                        any_page_limit = True
                    if first_interpretation is None and isinstance(res.get("interpretation"), dict):
                        first_interpretation = res["interpretation"]
                    if not res.get("hasMore"):
                        break
                    if p == branch_pages[-1]:
                        any_has_more = True
                branches.append((all_hits, 1.0))

        for col, col_sources in groups:
            if self._get_cached_meta(col) is None:
                self.catalogs(collection=col)

            def evaluate_group(meta: Mapping[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
                eligible_entries: list[dict[str, Any]] = []
                group_skipped: list[dict[str, Any]] = []
                for sid, alias, target in col_sources:
                    allowed = _get_allowed(maps, alias, meta)
                    evidence = maps["key_evidence"].get(alias)
                    withheld = evidence[3] if evidence and len(evidence) >= 4 else None
                    try:
                        validate_predicates_against_allowed(request, allowed, meta, target)
                    except CatalogError as exc:
                        group_skipped.append({"sourceId": sid, **({"collection": col} if col else {}), "reason": exc.code})
                        continue
                    sf = public_search_field_scope(allowed, target, meta, withheld=withheld)
                    if has_text_query and sf is not None and not sf["text"] and not sf["include_title"]:
                        group_skipped.append({"sourceId": sid, **({"collection": col} if col else {}), "reason": "no_searchable_text"})
                        continue
                    eligible_entries.append({
                        "sid": sid,
                        "alias": alias,
                        "target": target,
                        "allowed": allowed,
                        "evidence": evidence,
                        "withheld": withheld,
                        "sf": sf,
                    })
                return eligible_entries, group_skipped

            meta = self._get_cached_meta(col) or {}
            eligible, group_skipped = evaluate_group(meta)
            skipped.extend(group_skipped)
            if not eligible:
                continue

            if len(eligible) == 1:
                only = eligible[0]
                if single_collection_direct:
                    res = self.search(
                        {**request, "dataset": only["alias"], "limit": raw_limit, "page": raw_page},
                        catalog=catalog,
                        audience=audience,
                    )
                    res_hits = list(res.get("results") or ())
                    if col:
                        for h in res_hits:
                            if isinstance(h, dict) and "collection" not in h:
                                h["collection"] = col
                        if isinstance(res.get("configVersion"), str):
                            config_versions[col] = res["configVersion"]
                    return {
                        "status": "succeeded",
                        "mode": "cross_catalog",
                        "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersions": config_versions},
                        "skippedSources": skipped,
                        "fusion": {"method": "rrf", "k": 60, "branchLimit": 100},
                        "request": res.get("request", {**request, "limit": raw_limit, "page": raw_page}),
                        **({"interpretation": res["interpretation"]} if isinstance(res.get("interpretation"), dict) else {}),
                        "results": res_hits,
                        "hasMore": bool(res.get("hasMore")),
                        "pageLimitReached": bool(res.get("pageLimitReached")),
                        "configVersion": res.get("configVersion"),
                        "configVersions": config_versions,
                        **_release_disclosures(catalog),
                    }
                run_per_source_entries(col, eligible)
                continue

            if len(eligible) > MAX_SEARCH_FIELD_SOURCES:
                single_collection_direct = False
                run_per_source_entries(col, eligible)
                continue

            # Collapse 2..128 sources in this collection into ONE HTTP request (flat if homogeneous, by_source otherwise).
            col_done = False
            for refresh_attempt in range(2):
                meta = self._get_cached_meta(col) or {}
                if refresh_attempt > 0:
                    eligible, _ = evaluate_group(meta)
                    if not eligible:
                        col_done = True
                        break
                first_sf = eligible[0]["sf"]
                all_unrestricted = all(e["allowed"] is None for e in eligible)
                all_same_sf = (
                    not group_skipped
                    and (
                        all_unrestricted
                        or all(
                            (e["sf"] is None if first_sf is None else search_field_scopes_match(first_sf, e["sf"]))
                            for e in eligible
                        )
                    )
                )
                use_by_source = not all_same_sf
                col_sf = (
                    build_by_source_search_field_scope([(e["sid"], e["sf"]) for e in eligible], meta)
                    if use_by_source
                    else first_sf
                )
                pages_to_run = ((raw_page, raw_limit),) if single_collection_direct else tuple((p, branch_page_size) for p in branch_pages)
                col_hits: list[dict[str, Any]] = []
                col_has_more = False
                col_page_limit = False
                col_cv: str | None = meta.get("configVersion")
                col_req_echo: Any = None
                col_interp: dict[str, Any] | None = None
                hit_409 = False
                fallback_legacy_400 = False
                by_sid = {e["sid"]: e for e in eligible}

                for page_num, page_lim in pages_to_run:
                    wire = _normalize_search_request(
                        {**request, "limit": page_lim, "page": page_num},
                        dataset_filter_sid=None,
                        config_version=meta.get("configVersion"),
                        search_fields=col_sf,
                        collection=col,
                    )
                    used_interp = False
                    if should_attempt_interpreted_search(request, meta):
                        interp_wire = build_interpreted_wire_payload(wire, request)
                        i_status, i_data = self._request_json(
                            "POST", "/v1/search/interpreted", interp_wire, allow_statuses=(501,),
                        )
                        i_req = (
                            (i_data.get("request") if isinstance(i_data.get("request"), Mapping) else None)
                            or (i_data.get("effective_request") if isinstance(i_data.get("effective_request"), Mapping) else None)
                            if isinstance(i_data, Mapping)
                            else None
                        )
                        if i_status in (400, 404, 405, 501):
                            status, data = self._request_json("POST", "/v1/search", wire)
                        elif i_status == 200 and wire.get("configVersion") and (
                            (not all_unrestricted or isinstance((i_data or {}).get("configVersion"), str))
                            and (i_data or {}).get("configVersion") != wire["configVersion"]
                        ):
                            status, data = 409, i_data
                        elif i_status == 200 and not all(
                            is_interpreted_response_disclosed(
                                i_req,
                                e["allowed"],
                                e["target"],
                                meta,
                                col_sf,
                                None,
                                pk_disclosed=resolve_key_disclosure(
                                    e["evidence"], e["target"], e["allowed"], (meta.get("preparedFields") or {}).get("key"),
                                )[0],
                            )
                            for e in eligible
                            if e["allowed"] is not None
                        ):
                            status, data = self._request_json("POST", "/v1/search", wire)
                        else:
                            status, data = i_status, i_data
                            used_interp = status == 200
                    else:
                        status, data = self._request_json("POST", "/v1/search", wire)

                    if status == 200 and wire.get("configVersion"):
                        rv = data.get("configVersion") if isinstance(data, dict) else None
                        if (not all_unrestricted or isinstance(rv, str)) and rv != wire["configVersion"]:
                            status = 409

                    if status == 409:
                        hit_409 = True
                        break
                    if (
                        status == 400
                        and use_by_source
                        and len(eligible) <= MAX_LEGACY_PER_SOURCE_FALLBACK
                        and isinstance(data, dict)
                        and re.search(r"\b(?:by_source|search_fields)\b", str(data.get("error", "")), re.IGNORECASE)
                    ):
                        fallback_legacy_400 = True
                        break
                    if status == 404 and col:
                        msg = data.get("error", f"Unknown collection: {col}") if isinstance(data, dict) else f"Unknown collection: {col}"
                        raise CatalogError("CATALOG-SEARCH-UNKNOWN-COLLECTION", str(msg))
                    if status == 400:
                        msg = data.get("error", "Invalid search request") if isinstance(data, dict) else "Invalid search request"
                        raise CatalogError("CATALOG-SEARCH-ARGUMENTS", str(msg))
                    if status != 200 or not isinstance(data, dict):
                        raise CatalogError("CATALOG-SEARCH-ERROR", f"SereneDB /v1/search returned HTTP {status}")

                    if isinstance(data.get("configVersion"), str):
                        col_cv = data["configVersion"]
                        self._cached_config_version[self._collection_key(col)] = col_cv
                    resp_req = (
                        (data.get("request") if isinstance(data.get("request"), Mapping) else None)
                        or (data.get("effective_request") if isinstance(data.get("effective_request"), Mapping) else None)
                        or {}
                    )
                    col_req_echo = resp_req or wire
                    score_ok = bool(col_sf is None or search_field_scopes_match(col_sf, resp_req.get("search_fields")))
                    for raw_hit in data.get("results") or ():
                        if not isinstance(raw_hit, dict):
                            continue
                        sid = raw_hit.get("source_id")
                        entry = by_sid.get(sid) if isinstance(sid, str) else None
                        if entry is None:
                            continue
                        mk = str(raw_hit.get("member_key") or "")
                        pk_ok, key_fields, _ = resolve_key_disclosure(
                            entry["evidence"], entry["target"], entry["allowed"], (meta.get("preparedFields") or {}).get("key"),
                        )
                        nullable_fields = (maps.get("nullable_fields_by_alias") or {}).get(entry["alias"])
                        locator = {
                            "dataset": entry["alias"],
                            **(
                                {"primaryKey": decode_member_key(mk, key_fields, entry["target"].get("keyEncoding"), nullable_fields=nullable_fields)}
                                if pk_ok
                                else {}
                            ),
                            "versionId": None,
                        }
                        safe_hit = sanitize_search_hit(
                            raw_hit, entry["allowed"], entry["target"], pk_ok, locator, meta, score_verified=score_ok,
                        )
                        if col and "collection" not in safe_hit:
                            safe_hit["collection"] = col
                        col_hits.append(safe_hit)
                    if data.get("pageLimitReached"):
                        col_page_limit = True
                    col_has_more = bool(data.get("hasMore", False))
                    if used_interp and isinstance(data.get("interpretation"), dict):
                        col_interp = data["interpretation"]
                    if not col_has_more:
                        break

                if hit_409:
                    self._clear_catalog_meta(col)
                    if refresh_attempt == 0 and not request.get("configVersion"):
                        self.catalogs(collection=col)
                        continue
                    raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")
                if fallback_legacy_400:
                    single_collection_direct = False
                    run_per_source_entries(col, eligible)
                    col_done = True
                    break

                if col and isinstance(col_cv, str):
                    config_versions[col] = col_cv
                if single_collection_direct:
                    return {
                        "status": "succeeded",
                        "mode": "cross_catalog",
                        "engine": {"id": "serenedb", "endpoint": self._base_url, "configVersions": config_versions},
                        "skippedSources": skipped,
                        "fusion": {"method": "rrf", "k": 60, "branchLimit": 100},
                        "request": col_req_echo or {**request, "limit": raw_limit, "page": raw_page},
                        **({"interpretation": col_interp} if col_interp is not None else {}),
                        "results": col_hits,
                        "hasMore": col_has_more,
                        "pageLimitReached": col_page_limit,
                        "configVersion": col_cv,
                        "configVersions": config_versions,
                        **_release_disclosures(catalog),
                    }
                branches.append((col_hits, 1.0))
                if col_has_more:
                    any_has_more = True
                if col_page_limit:
                    any_page_limit = True
                if first_interpretation is None and col_interp is not None:
                    first_interpretation = col_interp
                col_done = True
                break
            if not col_done:
                raise CatalogError("CATALOG-SEARCH-CONFLICT", "Search configuration changed. Refresh the catalog metadata.")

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
            evidence = maps["key_evidence"].get(target_alias) if target_alias else None
            withheld = evidence[3] if evidence and len(evidence) >= 4 else None
            validate_predicates_against_allowed(request, allowed, meta, target)
            inner_req = _build_facet_inner_request(
                request, ds_filter_sid, public_search_field_scope(allowed, target, meta, withheld=withheld),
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
