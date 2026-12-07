"""Python parity tests for Wave 2C multi-collection SereneDB client, policy, batch facets, and MCP."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from ddk.catalog_access import CatalogError
from ddk.serenedb import SereneDbConfig, SereneDbSearchAdapter
from ddk.serenedb_policy import (
    COLLECTION_NAME_RE,
    sanitize_search_hit,
    sanitize_search_record,
    validate_catalog_metadata,
    validate_collection_name,
)
from round_four_fixture import wire_metadata


def _make_public_catalog(
    *,
    cat_id: str,
    collection: str | None,
    source_id: str,
    alias: str,
    props: list[dict[str, Any]],
    disclosed: list[list[dict[str, Any]]],
    source_target: dict[str, Any],
) -> dict[str, Any]:
    norm_props = [
        {"logicalType": "string", "physicalType": "VARCHAR", **p}
        for p in props
    ]
    cat: dict[str, Any] = {
        "id": cat_id,
        "audience": "public",
        "datasets": [{"alias": alias, "id": f"urn:test:ds:{alias}"}],
        "identities": [],
        "extensions": {
            "urn:ddk:search:source-map": {source_id: {"dataset": alias, **source_target}},
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {alias: {"name": alias, "properties": norm_props}},
                "disclosedDefinitionPaths": {alias: disclosed},
            },
        },
    }
    if collection is not None:
        cat["searchCollection"] = collection
    return cat


def test_collection_name_validation_parity():
    assert COLLECTION_NAME_RE.fullmatch("ct")
    assert COLLECTION_NAME_RE.fullmatch("federal_register")
    assert COLLECTION_NAME_RE.fullmatch("spicy-entities_01")
    assert COLLECTION_NAME_RE.fullmatch("a" * 44)
    assert COLLECTION_NAME_RE.fullmatch("a" * 45) is None
    assert COLLECTION_NAME_RE.fullmatch("CT") is None
    assert COLLECTION_NAME_RE.fullmatch("ct\n") is None
    assert validate_collection_name(None) is None
    assert validate_collection_name("spicy_entities") == "spicy_entities"
    for bad in ("", "all", "CT", "1bad", "ct; DROP TABLE x", "a" * 45, "ct\n", 123):
        with pytest.raises(CatalogError) as exc_info:
            validate_collection_name(bad)
        assert exc_info.value.code == "CATALOG-SEARCH-ARGUMENTS"

    with pytest.raises(CatalogError) as meta_exc:
        validate_catalog_metadata(200, wire_metadata({"collection": "all", "configVersion": "a" * 64}))
    assert meta_exc.value.code == "CATALOG-SEARCH-UNAVAILABLE"


def test_per_collection_config_version_caching_and_single_collection_409_eviction():
    cv_ct = "1" * 64
    cv_fr_v1 = "2" * 64
    cv_fr_v2 = "3" * 64
    state = {"fr_rev": cv_fr_v1, "trigger_409": True}
    catalog_calls: list[str] = []
    search_wires: list[dict[str, Any]] = []
    record_queries: list[dict[str, list[str]]] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        parts = urlsplit(url)
        qs = parse_qs(parts.query)
        if parts.path == "/v1/catalogs":
            col = (qs.get("collection") or ["__default__"])[0]
            catalog_calls.append(col)
            if col == "ct":
                return 200, {}, json.dumps(wire_metadata({
                    "collection": "ct",
                    "configVersion": cv_ct,
                    "preparedFields": {"title": "title", "text": ["body"]},
                })).encode("utf-8")
            if col == "federal_register":
                return 200, {}, json.dumps(wire_metadata({
                    "collection": "federal_register",
                    "configVersion": state["fr_rev"],
                    "preparedFields": {"title": "title", "url": "source_url", "text": ["body_text"]},
                })).encode("utf-8")
            return 404, {}, json.dumps({"error": f"Unknown collection: {col}"}).encode("utf-8")
        if parts.path == "/v1/search":
            wire = json.loads(body.decode("utf-8"))
            search_wires.append(wire)
            if wire.get("collection") == "federal_register" and state["trigger_409"]:
                state["trigger_409"] = False
                state["fr_rev"] = cv_fr_v2
                return 409, {}, json.dumps({"error": "config changed", "code": "configuration_changed"}).encode("utf-8")
            return 200, {}, json.dumps({
                "collection": wire.get("collection"),
                "configVersion": wire.get("configVersion"),
                "request": wire,
                "results": [],
                "hasMore": False,
            }).encode("utf-8")
        if parts.path == "/v1/record":
            record_queries.append(qs)
            return 200, {}, json.dumps({
                "configVersion": state["fr_rev"],
                "id": "fr_bodies:2026-00100@2026-04-01",
                "source_id": "fr_bodies",
                "member_key": "2026-00100@2026-04-01",
                "source_url": "https://www.federalregister.gov/d/2026-00100",
                "record": {
                    "document_number": "2026-00100",
                    "publication_date": "2026-04-01",
                    "body_url": "https://www.federalregister.gov/d/2026-00100",
                    "secret_col": "HIDDEN",
                },
            }).encode("utf-8")
        raise AssertionError(f"Unexpected {url}")

    ct_cat = _make_public_catalog(
        cat_id="urn:test:ct",
        collection="ct",
        source_id="archive-documents",
        alias="detail",
        props=[{"name": "link_key"}, {"name": "title"}, {"name": "body"}],
        disclosed=[[{"field": "link_key"}], [{"field": "title"}], [{"field": "body"}]],
        source_target={"keyFields": ["link_key"], "directTextFields": ["body"]},
    )
    fr_cat = _make_public_catalog(
        cat_id="urn:test:fr",
        collection="federal_register",
        source_id="fr_bodies",
        alias="fr",
        props=[
            {"name": "document_number"},
            {"name": "publication_date"},
            {"name": "title"},
            {"name": "body_text"},
            {"name": "body_url"},
            {"name": "secret_col"},
        ],
        disclosed=[
            [{"field": "document_number"}],
            [{"field": "publication_date"}],
            [{"field": "title"}],
            [{"field": "body_text"}],
            [{"field": "body_url"}],
        ],
        source_target={
            "keyFields": ["document_number", "publication_date"],
            "keyEncoding": "at",
            "sourceUrlField": "body_url",
            "directTextFields": ["body_text"],
        },
    )

    adapter = SereneDbSearchAdapter(SereneDbConfig(base_url="https://spicyengine.example.org"), http_transport=transport)
    adapter.search({"query": "hearing"}, catalog=ct_cat)
    adapter.search({"query": "rule"}, catalog=fr_cat)

    # 409 on federal_register refreshed ONLY federal_register, leaving ct cached
    assert catalog_calls == ["ct", "federal_register", "federal_register"]
    assert search_wires[0]["collection"] == "ct"
    assert search_wires[0]["configVersion"] == cv_ct
    assert search_wires[1]["collection"] == "federal_register"
    assert search_wires[1]["configVersion"] == cv_fr_v1
    assert search_wires[2]["collection"] == "federal_register"
    assert search_wires[2]["configVersion"] == cv_fr_v2

    # Subsequent ct search does NOT refetch /v1/catalogs?collection=ct
    adapter.search({"query": "testimony"}, catalog=ct_cat)
    assert catalog_calls == ["ct", "federal_register", "federal_register"]

    # Record lookup routes to ?collection=federal_register&id=...&configVersion=...
    rec = adapter.record("fr_bodies:2026-00100@2026-04-01", catalog=fr_cat)
    assert record_queries[0]["collection"] == ["federal_register"]
    assert rec["record"]["body_url"] == "https://www.federalregister.gov/d/2026-00100"
    assert "secret_col" not in rec["record"]
    assert rec["locator"]["primaryKey"] == {"document_number": "2026-00100", "publication_date": "2026-04-01"}

    # Conflicting explicit collection vs catalog.searchCollection fails closed
    with pytest.raises(CatalogError) as exc_info:
        adapter.search({"collection": "federal_register", "query": "x"}, catalog=ct_cat)
    assert exc_info.value.code == "CATALOG-SEARCH-ARGUMENTS"


def test_per_collection_cache_lru_eviction_at_32_collections():
    seen: list[str] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        col = parse_qs(urlsplit(url).query)["collection"][0]
        seen.append(col)
        return 200, {}, json.dumps(wire_metadata({"collection": col, "configVersion": "a" * 64})).encode("utf-8")

    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)
    for i in range(33):
        adapter.catalogs(collection=f"col_{i}")
    assert len(adapter._cached_catalog_meta) == 32
    assert "col_0" not in adapter._cached_catalog_meta
    assert "col_32" in adapter._cached_catalog_meta


def test_python_batch_facets_and_400_fallback_with_collection():
    cv = "4" * 64
    state = {"reject_batch": False}
    wires: list[dict[str, Any]] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        parts = urlsplit(url)
        if parts.path == "/v1/catalogs":
            return 200, {}, json.dumps(wire_metadata({
                "collection": "federal_register",
                "configVersion": cv,
                "filterFields": [
                    {"name": "agency_code", "column": "agency_code"},
                    {"name": "cited_reference", "column": "cited_reference"},
                ],
                "facetLabels": {"agency_code": {"EPA": "EPA Label"}},
            })).encode("utf-8")
        if parts.path == "/v1/facets":
            wire = json.loads(body.decode("utf-8"))
            wires.append(wire)
            if "fields" in wire:
                if state.get("malformed_200"):
                    return 200, {}, json.dumps({"collection": wire["collection"], "configVersion": cv, "unexpected": True}).encode("utf-8")
                if state["reject_batch"]:
                    return 400, {}, json.dumps({"error": "field is required"}).encode("utf-8")
                return 200, {}, json.dumps({
                    "collection": wire["collection"],
                    "configVersion": cv,
                    "facets": {
                        "agency_code": {"values": [{"value": "EPA", "count": 7}], "missingCount": 2, "hasMore": False},
                        "cited_reference": {"values": [{"value": "usc_section:42:1395", "count": 3}], "missingCount": 0, "hasMore": False},
                        "extra_unadmitted": {"values": [{"value": "LEAK", "count": 1}]},
                    },
                }).encode("utf-8")
            return 200, {}, json.dumps({
                "collection": wire["collection"],
                "field": wire["field"],
                "configVersion": cv,
                "values": [{"value": "EPA", "count": 7}] if wire["field"] == "agency_code" else [{"value": "usc_section:42:1395", "count": 3}],
                "missingCount": 2 if wire["field"] == "agency_code" else 0,
                "hasMore": False,
            }).encode("utf-8")
        raise AssertionError(f"Unexpected {url}")

    cat = _make_public_catalog(
        cat_id="urn:test:fr",
        collection="federal_register",
        source_id="fr_bodies",
        alias="fr",
        props=[
            {"name": "id"},
            {"name": "agency_code", "logicalType": "array"},
            {"name": "cited_reference", "logicalType": "array"},
        ],
        disclosed=[
            [{"field": "id"}],
            [{"field": "agency_code"}],
            [{"field": "agency_code"}, {"each": True}],
            [{"field": "cited_reference"}],
            [{"field": "cited_reference"}, {"each": True}],
        ],
        source_target={"keyFields": ["id"]},
    )
    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)

    # Batch happy path -> 1 POST /v1/facets
    res = adapter.facets({"query": "emissions"}, catalog=cat)
    assert len(wires) == 1
    assert wires[0]["collection"] == "federal_register"
    assert wires[0]["fields"] == ["agency_code", "cited_reference"]
    assert res["facets"]["agency_code"] == [{"value": "EPA", "count": 7}]
    assert "extra_unadmitted" not in res["facets"]
    assert res["facetLabels"] == {"agency_code": {"EPA": "EPA Label"}}

    # Malformed 200 without facets object raises CATALOG-SEARCH-ERROR without amplifying to single-field loop
    wires.clear()
    state["malformed_200"] = True
    with pytest.raises(CatalogError) as exc_malformed:
        adapter.facets({"query": "emissions"}, catalog=cat)
    assert exc_malformed.value.code == "CATALOG-SEARCH-ERROR"
    assert len(wires) == 1
    state["malformed_200"] = False

    # 400 fallback -> retries single-field loop with collection preserved
    wires.clear()
    state["reject_batch"] = True
    fallback = adapter.facets({"query": "emissions"}, catalog=cat)
    assert len(wires) == 3
    assert wires[1]["collection"] == "federal_register"
    assert wires[1]["field"] == "agency_code"
    assert wires[2]["field"] == "cited_reference"
    assert fallback["facets"]["agency_code"] == [{"value": "EPA", "count": 7}]


def test_python_filters_all_citation_roles_disclosure_and_hit_sanitization_parity():
    cv = "5" * 64
    seen_wires: list[dict[str, Any]] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        parts = urlsplit(url)
        if parts.path == "/v1/catalogs":
            return 200, {}, json.dumps(wire_metadata({
                "collection": "ct",
                "configVersion": cv,
                "filterFields": [
                    {"name": "cited_reference", "column": "cited_reference"},
                    {"name": "secret_filter", "column": "secret_col"},
                ],
                "preparedFields": {"title": "title", "url": "source_url", "text": ["body"]},
            })).encode("utf-8")
        wire = json.loads(body.decode("utf-8"))
        seen_wires.append(wire)
        return 200, {}, json.dumps({
            "collection": "ct",
            "configVersion": cv,
            "request": wire,
            "results": [{
                "collection": "ct",
                "id": "archive:1",
                "source_id": "archive",
                "member_key": "1",
                "title": "Clean Air Act",
                "score": "10.0",
                "rrf_score": "0.0163",
                "branch_rank": 1,
                "citation_rank": 0,
                "citation_tier": "defining",
            }],
            "hasMore": False,
        }).encode("utf-8")

    cat_disclosed = _make_public_catalog(
        cat_id="urn:test:ct",
        collection="ct",
        source_id="archive",
        alias="detail",
        props=[
            {"name": "id"},
            {"name": "title"},
            {"name": "body"},
            {"name": "cited_reference", "logicalType": "array"},
            {"name": "secret_col", "logicalType": "array"},
        ],
        disclosed=[
            [{"field": "id"}],
            [{"field": "title"}],
            [{"field": "body"}],
            [{"field": "cited_reference"}],
            [{"field": "cited_reference"}, {"each": True}],
        ],
        source_target={"keyFields": ["id"], "directTextFields": ["body"]},
    )
    cat_withheld_cit = _make_public_catalog(
        cat_id="urn:test:ct-nocit",
        collection="ct",
        source_id="archive",
        alias="detail",
        props=[{"name": "id"}, {"name": "title"}, {"name": "body"}, {"name": "cited_reference", "logicalType": "array"}],
        disclosed=[[{"field": "id"}], [{"field": "title"}], [{"field": "body"}]],
        source_target={"keyFields": ["id"], "directTextFields": ["body"]},
    )

    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)

    # Disclosed cited_reference allows filters_all + citation_roles and returns citation_rank/tier
    ok = adapter.search(
        {
            "query": "clean air",
            "filters_all": {"cited_reference": ["usc_section:42:1395"]},
            "citation_roles": ["defining", "guard"],
        },
        catalog=cat_disclosed,
    )
    assert seen_wires[0]["filters_all"] == {"cited_reference": ["usc_section:42:1395"]}
    assert seen_wires[0]["citation_roles"] == ["defining", "guard"]
    hit = ok["results"][0]
    assert hit["collection"] == "ct"
    assert hit["rrf_score"] == "0.0163"
    assert hit["branch_rank"] == 1
    assert hit["citation_rank"] == 0
    assert hit["citation_tier"] == "defining"

    # Withheld filters_all field fails closed BEFORE upstream request
    before = len(seen_wires)
    with pytest.raises(CatalogError, match="filters_all"):
        adapter.search({"filters_all": {"secret_filter": ["x"]}}, catalog=cat_disclosed)
    with pytest.raises(CatalogError, match="source_id"):
        adapter.search({"filters_all": {"source_id": ["archive"]}}, catalog=cat_disclosed)
    with pytest.raises(CatalogError, match="cited_reference"):
        adapter.search({"citation_roles": ["defining"]}, catalog=cat_withheld_cit)
    with pytest.raises(CatalogError, match="citation_role"):
        adapter.search({"citation_roles": ["invalid_tier"]}, catalog=cat_disclosed)
    # Explicit None for filters_all / citation_roles rejected (strict TS/Python parity)
    with pytest.raises(CatalogError) as exc_fa_none:
        adapter.search({"filters_all": None}, catalog=cat_disclosed)
    assert exc_fa_none.value.code == "CATALOG-SEARCH-ARGUMENTS"
    with pytest.raises(CatalogError) as exc_cr_none:
        adapter.search({"citation_roles": None}, catalog=cat_disclosed)
    assert exc_cr_none.value.code == "CATALOG-SEARCH-ARGUMENTS"
    assert len(seen_wires) == before

    # Direct sanitize_search_hit & sanitize_search_record parity (preserving Wave 1C sourceUrlField!)
    meta = validate_catalog_metadata(200, wire_metadata({
        "collection": "federal_register",
        "configVersion": cv,
        "filterFields": [{"name": "cited_reference", "column": "cited_reference"}],
        "preparedFields": {"title": "title", "url": "source_url", "text": ["body_text"]},
    }))
    raw_hit = {
        "collection": "federal_register",
        "source_id": "fr",
        "score": "8.0",
        "rrf_score": "0.0155",
        "branch_rank": 3,
        "citation_rank": 1,
        "citation_tier": "value",
    }
    unverified = sanitize_search_hit(raw_hit, {"cited_reference"}, {}, True, None, meta, score_verified=False)
    assert unverified["collection"] == "federal_register"
    assert "rrf_score" not in unverified
    assert "citation_rank" not in unverified

    no_cit = sanitize_search_hit(raw_hit, {"title"}, {}, True, None, meta, score_verified=True)
    assert no_cit["rrf_score"] == "0.0155"
    assert no_cit["branch_rank"] == 3
    assert "citation_rank" not in no_cit

    rec = sanitize_search_record(
        {"id": "fr:1", "source_id": "fr", "source_url": "https://example.org", "record": {"source_url": "https://example.org", "title": "T"}},
        "fr",
        "1",
        {"source_url", "title"},
        [[{"field": "source_url"}], [{"field": "title"}]],
        {"dataset": "fr", "sourceUrlField": "body_url"},
        True,
        [],
        None,
        meta,
    )
    assert "source_url" not in rec
    assert "source_url" not in rec["record"]
    assert rec["record"]["title"] == "T"


def test_python_mcp_catalog_search_accepts_filters_all_citation_roles_and_catalog_ids(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from ddk.catalog_mcp import CatalogMcpServer

    bound_id = "urn:test:mcp:ct"
    cat_doc = {"id": bound_id, "audience": "public", "datasets": []}
    monkeypatch.setattr(
        "ddk.catalog_mcp.load_catalog_artifacts",
        lambda *_a, **_kw: SimpleNamespace(catalog=cat_doc),
    )

    captured_args: list[dict[str, Any]] = []

    class CaptureEngine:
        def search(self, req, **_kw):
            captured_args.append(dict(req))
            return {"status": "succeeded", "results": []}

        def facets(self, req, **_kw):
            return {"status": "succeeded", "facets": {}}

    srv = CatalogMcpServer(tmp_path, expected_lock_sha256="a" * 64, search_engine=CaptureEngine())
    res = srv.call_tool(
        "catalog_search",
        {
            "catalogIds": "all",
            "query": "clean air",
            "filters_all": {"cited_reference": ["usc_section:42:1395"]},
            "citation_roles": ["defining", "guard"],
        },
    )
    assert res["status"] == "succeeded"
    assert "catalogIds" not in captured_args[0]
    assert captured_args[0]["filters_all"] == {"cited_reference": ["usc_section:42:1395"]}
    assert captured_args[0]["citation_roles"] == ["defining", "guard"]

    # Explicit matching catalogIds succeeds
    assert srv.call_tool("catalog_search", {"catalogIds": [bound_id], "query": "ok"})["status"] == "succeeded"

    # Both catalogId and catalogIds refused
    with pytest.raises(CatalogError) as exc_both:
        srv.call_tool("catalog_search", {"catalogId": bound_id, "catalogIds": "all"})
    assert exc_both.value.code == "CATALOG-MCP-ARGUMENTS"

    # Unknown catalog in catalogIds refused
    with pytest.raises(CatalogError) as exc_unknown:
        srv.call_tool("catalog_search", {"catalogIds": ["urn:test:other"]})
    assert exc_unknown.value.code == "CATALOG-NOT-FOUND"

    # Duplicate catalogId entries refused (matching Edge MCP)
    with pytest.raises(CatalogError) as exc_dup:
        srv.call_tool("catalog_search", {"catalogIds": [bound_id, bound_id]})
    assert exc_dup.value.code == "CATALOG-MCP-ARGUMENTS"

