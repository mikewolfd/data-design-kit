"""Python parity regression & planted negative-control tests for W1 (Requirements 1-4)."""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
import shutil
from typing import Any
from urllib.parse import urlsplit

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog import assemble_catalog
from ddk.catalog_access import CatalogError
from ddk.publication import RemoteDestination, build_external_generation_bundle
from ddk.serenedb import SereneDbSearchAdapter
from ddk.serenedb_policy import (
    SEARCH_SOURCE_MAP,
    _build_catalog_maps,
    _get_allowed,
    parse_search_source_target,
    validate_search_source_map,
)


def wire_metadata(overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    ov = dict(overrides or {})
    pf = {
        "key": "member_key",
        "title": "title",
        "url": None,
        "identifiers": None,
        "text": ["body"],
        "date_default": None,
        **(ov.pop("preparedFields", {}) or {}),
    }
    return {
        "configVersion": "1" * 64,
        "filterFields": [],
        "dateFields": [],
        "facetLabels": {},
        **ov,
        "preparedFields": pf,
    }


def make_public_catalog(
    *,
    cat_id: str,
    datasets: list[dict[str, Any]],
    source_map: dict[str, Any],
    search_collection: str | None = None,
) -> dict[str, Any]:
    defs: dict[str, Any] = {}
    disclosed: dict[str, Any] = {}
    identities: list[dict[str, Any]] = []
    ds_entries: list[dict[str, Any]] = []
    for ds in datasets:
        alias = ds["alias"]
        ds_entries.append({"alias": alias, "id": ds.get("id", f"urn:test:ds:{alias}")})
        defs[alias] = {
            "name": alias,
            "properties": [{"logicalType": "string", **p} for p in ds["props"]],
        }
        disclosed[alias] = ds["disclosed_paths"]
        if ds.get("key_fields"):
            identities.append({
                "dataset": alias,
                "kind": "key",
                "scope": "all",
                "fields": [{"path": [{"field": f}], "virtual": False, "physicalType": "VARCHAR"} for f in ds["key_fields"]],
            })
    cat: dict[str, Any] = {
        "id": cat_id,
        "audience": "public",
        "datasets": ds_entries,
        "identities": identities,
        "extensions": {
            "urn:ddk:search:source-map": source_map,
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": defs,
                "disclosedDefinitionPaths": disclosed,
            },
        },
    }
    if search_collection:
        cat["searchCollection"] = search_collection
    return cat


# --- Requirement 1: _get_allowed scalar-vs-list bug + planted negative controls ---


def test_req1_scalar_filters_identifiers_citation_roles_survive_while_composites_stay_blocked():
    cv = "1" * 64
    cat = make_public_catalog(
        cat_id="urn:test:spicygov",
        search_collection="bill_sections",
        datasets=[{
            "alias": "bill-sections",
            "props": [
                {"name": "bill_id", "logicalType": "string"},
                {"name": "version_code", "logicalType": "string"},
                {"name": "congress", "logicalType": "integer"},
                {"name": "body", "logicalType": "string"},
                {"name": "identifiers", "logicalType": "string"},
                {"name": "citation_roles", "logicalType": "string"},
                # Planted negative controls
                {"name": "arr_no_each", "logicalType": "array", "items": {"name": "item", "logicalType": "string"}},
                {"name": "untyped_arr_no_each", "logicalType": "array"},
                {"name": "struct_col", "logicalType": "object", "properties": [{"name": "pub"}, {"name": "priv"}]},
                {"name": "json_col", "logicalType": "string", "physicalType": "JSONB"},
                {"name": "arr_of_obj", "logicalType": "array", "items": {"name": "item", "logicalType": "object", "properties": [{"name": "a"}]}},
                {"name": "withheld_col", "logicalType": "string"},
            ],
            "disclosed_paths": [
                [{"field": "bill_id"}],
                [{"field": "version_code"}],
                [{"field": "congress"}],
                [{"field": "body"}],
                [{"field": "identifiers"}],
                [{"field": "citation_roles"}],
                [{"field": "arr_no_each"}],
                [{"field": "untyped_arr_no_each"}],
                [{"field": "struct_col"}, {"field": "pub"}],
                [{"field": "json_col"}],
                [{"field": "arr_of_obj"}],
                [{"field": "arr_of_obj"}, {"each": True}],
            ],
            "key_fields": ["bill_id", "version_code"],
        }],
        source_map={
            "bill_sections": {
                "dataset": "bill-sections",
                "keyFields": ["bill_id", "version_code"],
                "keyEncoding": "at",
                "directTextFields": ["body"],
            },
        },
    )
    meta = wire_metadata({
        "collection": "bill_sections",
        "configVersion": cv,
        "filterFields": [
            {"name": "version_code", "column": "version_code"},
            {"name": "congress", "column": "congress"},
            {"name": "arr_no_each", "column": "arr_no_each"},
            {"name": "untyped_arr_no_each", "column": "untyped_arr_no_each"},
            {"name": "struct_col", "column": "struct_col"},
            {"name": "json_col", "column": "json_col"},
            {"name": "arr_of_obj", "column": "arr_of_obj"},
            {"name": "withheld_col", "column": "withheld_col"},
        ],
        "preparedFields": {
            "title": None,
            "url": None,
            "identifiers": "identifiers",
            "citation_roles": "citation_roles",
            "text": ["body"],
        },
    })
    maps = _build_catalog_maps(cat, "public")
    allowed = _get_allowed(maps, "bill-sections", meta)
    assert allowed is not None
    assert {"version_code", "congress", "identifiers", "citation_roles"} <= allowed
    for blocked in ("arr_no_each", "untyped_arr_no_each", "struct_col", "json_col", "arr_of_obj", "withheld_col"):
        assert blocked not in allowed


# --- Requirement 2: derivedFieldSources publication, sanitization, runtime disclosure, and Inspect record ---


def test_req2_derived_field_sources_validation_sanitization_and_inspect_record(tmp_path: Path):
    # 1) Parser & validation reject malformed maps fail-closed
    assert parse_search_source_target({"dataset": "d", "derivedFieldSources": {"": ["a"]}}) is None
    assert parse_search_source_target({"dataset": "d", "derivedFieldSources": {"document_date": []}}) is None
    assert parse_search_source_target({"dataset": "d", "derivedFieldSources": {"document_date": ["  "]}}) is None
    with pytest.raises(CatalogError) as bad_exc:
        validate_search_source_map({"src": {"dataset": "d", "derivedFieldSources": {"document_date": []}}})
    assert bad_exc.value.code == "CATALOG-PUBLICATION"

    # 2) Real external publication validates derivedFieldSources and rejects unknown or withheld constituents!
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    parquet_path = data_dir / "bills.parquet"
    pq.write_table(
        pa.table({
            "bill_id": ["118-hr-1"],
            "introduced_date": ["2024-03-01"],
            "body_text": ["clean energy act"],
            "secret_col": ["classified"],
        }),
        parquet_path,
    )
    pq_bytes = parquet_path.read_bytes()
    contract_path = tmp_path / "bills.odcs.json"
    contract_path.write_text(
        json.dumps({
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "urn:ddk:contract:bills",
            "version": "1.0.0",
            "status": "active",
            "schema": [{
                "name": "congress_bills",
                "properties": [
                    {"name": "bill_id", "logicalType": "string", "required": True, "primaryKey": True, "primaryKeyPosition": 1},
                    {"name": "introduced_date", "logicalType": "string", "required": False},
                    {"name": "body_text", "logicalType": "string", "required": False},
                    {"name": "secret_col", "logicalType": "string", "required": False},
                ],
            }],
        }),
        encoding="utf-8",
    )
    public_base = "https://data.example.org"
    pub_dest = RemoteDestination(owned_prefix="s3://test-bucket/bills", properties={"public_base_url": public_base})
    descriptor = {
        "dataset": "bills_demo",
        "catalog_id": "urn:ddk:catalog:bills_demo",
        "project_id": "urn:ddk:project:bills_demo",
        "version": "1.0.0",
        "base_url": public_base,
        "extensions": {
            SEARCH_SOURCE_MAP: {
                "congress_bills": {
                    "dataset": "congress_bills",
                    "keyFields": ["bill_id"],
                    "keyEncoding": "raw",
                    "derivedFieldSources": {
                        " document_date ": [" introduced_date "],
                        "cited_reference": ["body_text"],
                    },
                },
            },
        },
        "tables": [{
            "table_name": "congress_bills",
            "contract": str(contract_path),
            "members": [{
                "remote_key": "bills.parquet",
                "url": f"{public_base}/bills.parquet",
                "sha256": hashlib.sha256(pq_bytes).hexdigest(),
                "byte_size": len(pq_bytes),
                "row_count": 1,
            }],
        }],
    }
    bundle = build_external_generation_bundle(
        destination=pub_dest,
        descriptor=descriptor,
        output_dir=tmp_path / "bundle_ok",
        audience="public",
        verify_schema_parity=False,
    )
    cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert cat_doc["extensions"][SEARCH_SOURCE_MAP]["congress_bills"]["derivedFieldSources"] == {
        "document_date": ["introduced_date"],
        "cited_reference": ["body_text"],
    }

    # Unknown constituent -> CATALOG-PUBLICATION
    bad_desc = copy.deepcopy(descriptor)
    bad_desc["extensions"][SEARCH_SOURCE_MAP]["congress_bills"]["derivedFieldSources"]["document_date"] = ["no_such_col"]
    with pytest.raises(CatalogError, match="unknown field 'no_such_col'"):
        build_external_generation_bundle(
            destination=pub_dest,
            descriptor=bad_desc,
            output_dir=tmp_path / "bundle_bad",
            audience="public",
            verify_schema_parity=False,
        )

    # Withheld constituent -> CATALOG-PUBLICATION
    wh_desc = copy.deepcopy(descriptor)
    wh_desc["tables"][0]["withheld_columns"] = ["secret_col"]
    wh_desc["extensions"][SEARCH_SOURCE_MAP]["congress_bills"]["derivedFieldSources"]["leaky"] = ["introduced_date", "secret_col"]
    with pytest.raises(CatalogError, match="withheld"):
        build_external_generation_bundle(
            destination=pub_dest,
            descriptor=wh_desc,
            output_dir=tmp_path / "bundle_wh",
            audience="public",
            verify_schema_parity=False,
        )

    # 3) Public catalog projection via assemble_catalog keeps disclosed derivedFieldSources and drops partial-withheld entries fail-closed
    commerce_root = tmp_path / "commerce_src"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples" / "commerce", commerce_root)
    proj_path = commerce_root / "project.ddk.json"
    proj_doc = json.loads(proj_path.read_text(encoding="utf-8"))
    proj_doc.setdefault("extensions", {})[SEARCH_SOURCE_MAP] = {
        "orders_search": {
            "dataset": "orders",
            "keyFields": ["order_id", "customer_id"],
            "keyEncoding": "at",
            "derivedFieldSources": {
                "document_date": ["order_day"],
                "leaky_derived": ["order_day", "amount_cents"],
            },
        },
    }
    proj_path.write_text(json.dumps(proj_doc), encoding="utf-8")
    meta_path = commerce_root / "catalog" / "metadata.example.json"
    baseline = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example")
    local_cat = baseline.catalog
    identifiers = {local_cat["id"], local_cat["project"]["id"]}
    for section in ("datasets", "products", "relationships", "versions", "representations", "recipes"):
        identifiers.update(row["id"] for row in local_cat.get(section, ()))
    identifiers.update(row["definition"]["contractId"] for row in local_cat["datasets"])
    orders_id = next(row["id"] for row in local_cat["datasets"] if row["alias"] == "orders")
    policy_path = tmp_path / "policy.json"
    policy_path.write_text(json.dumps({
        "identifiers": sorted(identifiers),
        "descriptions": True,
        "aliases": ["orders"],
        "projectExtensions": [{"project": local_cat["project"], "extensions": [SEARCH_SOURCE_MAP]}],
        "definitionFields": {
            orders_id: [[{"field": "order_id"}], [{"field": "customer_id"}], [{"field": "order_day"}]],
        },
    }), encoding="utf-8")
    pub = assemble_catalog(proj_path, metadata=meta_path, metadata_adapter="example", disclosure_policy=policy_path)
    assert pub.catalog is not None, pub.report
    assert pub.catalog["extensions"][SEARCH_SOURCE_MAP]["orders_search"]["derivedFieldSources"] == {
        "document_date": ["order_day"],
    }

    # 4) Runtime search, recency, identifier, citation_roles, facets, and Inspect record
    cv = "2" * 64
    cat = make_public_catalog(
        cat_id="urn:test:spicygov",
        search_collection="legislation",
        datasets=[{
            "alias": "congress-bills",
            "props": [
                {"name": "bill_id"},
                {"name": "congress", "logicalType": "integer"},
                {"name": "title_text"},
                {"name": "body_text"},
                {"name": "introduced_date", "logicalType": "date"},
                {"name": "bill_type"},
                {"name": "secret_notes"},
            ],
            "disclosed_paths": [
                [{"field": "bill_id"}],
                [{"field": "congress"}],
                [{"field": "title_text"}],
                [{"field": "body_text"}],
                [{"field": "introduced_date"}],
                [{"field": "bill_type"}],
            ],
            "key_fields": ["bill_id"],
        }],
        source_map={
            "congress_bills": {
                "dataset": "congress-bills",
                "keyFields": ["bill_id"],
                "keyEncoding": "raw",
                "snippetSourceFields": {"title": ["title_text"], "body": ["body_text"]},
                "derivedFieldSources": {
                    "document_date": ["introduced_date"],
                    "document_type": ["bill_type"],
                    "identifiers": ["bill_id"],
                    "cited_reference": ["body_text"],
                    "citation_roles": ["body_text"],
                    "source_url": ["bill_id", "congress"],
                    "leaky_derived": ["bill_type", "secret_notes"],
                },
            },
        },
    )
    meta = wire_metadata({
        "collection": "legislation",
        "configVersion": cv,
        "filterFields": [
            {"name": "document_type", "column": "document_type"},
            {"name": "cited_reference", "column": "cited_reference"},
            {"name": "leaky_derived", "column": "leaky_derived"},
        ],
        "dateFields": [{"name": "document_date", "column": "document_date"}],
        "preparedFields": {
            "title": "title",
            "url": "source_url",
            "identifiers": "identifiers",
            "citation_roles": "citation_roles",
            "text": ["body"],
            "date_default": "document_date",
        },
    })
    seen_wires: list[dict[str, Any]] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        path = urlsplit(url).path
        if path == "/v1/catalogs":
            return 200, {}, json.dumps(meta).encode()
        if path == "/v1/search":
            wire = json.loads(body.decode())
            seen_wires.append(wire)
            return 200, {}, json.dumps({
                "collection": "legislation",
                "configVersion": cv,
                "request": wire,
                "results": [{
                    "collection": "legislation",
                    "id": "congress_bills:118-hr-1",
                    "source_id": "congress_bills",
                    "member_key": "118-hr-1",
                    "title": "Clean Energy Act",
                    "source_url": "https://www.congress.gov/bill/118th-congress/house-bill/1",
                    "publication_date": "2024-03-01",
                    "dates": {"document_date": "2024-03-01"},
                    "facets": {"document_type": ["hr"], "cited_reference": ["usc_section:42-7401"], "leaky_derived": ["LEAK"]},
                    "citation_rank": 0,
                    "citation_tier": "defining",
                    "snippet": {"field": "body", "text": "clean energy"},
                }],
                "hasMore": False,
            }).encode()
        if path == "/v1/record":
            return 200, {}, json.dumps({
                "configVersion": cv,
                "id": "congress_bills:118-hr-1",
                "source_id": "congress_bills",
                "member_key": "118-hr-1",
                "record": {
                    "bill_id": "118-hr-1",
                    "title": "Clean Energy Act",
                    "body": "Prepared body text.",
                    "document_date": "2024-03-01",
                    "document_type": "hr",
                    "identifiers": ["118-hr-1"],
                    "cited_reference": ["usc_section:42-7401"],
                    "source_url": "https://www.congress.gov/bill/118th-congress/house-bill/1",
                    "leaky_derived": "NO_LEAK",
                    "secret_notes": "NO_LEAK",
                    "unmapped_internal": "NO_LEAK",
                },
            }).encode()
        raise AssertionError(f"Unexpected {path}")

    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)
    res = adapter.search(
        {
            "dataset": "congress-bills",
            "query": "clean energy",
            "identifier": "118-hr-1",
            "sort": "recency",
            "date_from": "2024-01-01",
            "filters": {"document_type": ["hr"]},
            "filters_all": {"cited_reference": ["usc_section:42-7401"]},
            "citation_roles": ["defining", "guard"],
        },
        catalog=cat,
    )
    assert seen_wires[0]["search_fields"] == {"text": ["body"], "include_title": True, "include_identifiers": True}
    hit = res["results"][0]
    assert hit["source_url"] == "https://www.congress.gov/bill/118th-congress/house-bill/1"
    assert hit["publication_date"] == "2024-03-01"
    assert hit["facets"] == {"document_type": ["hr"], "cited_reference": ["usc_section:42-7401"]}
    assert hit["citation_rank"] == 0 and hit["citation_tier"] == "defining"

    # Planted negative control: leaky_derived fails closed!
    with pytest.raises(CatalogError):
        adapter.search({"dataset": "congress-bills", "filters": {"leaky_derived": ["x"]}}, catalog=cat)

    # Inspect record recovers prepared shard columns & nested display fields without leaking secret/unmapped keys
    rec = adapter.record("congress_bills:118-hr-1", catalog=cat)
    assert rec["title"] == "Clean Energy Act"
    assert rec["source_url"] == "https://www.congress.gov/bill/118th-congress/house-bill/1"
    assert rec["publication_date"] == "2024-03-01"
    assert rec["record"] == {
        "bill_id": "118-hr-1",
        "title": "Clean Energy Act",
        "body": "Prepared body text.",
        "document_date": "2024-03-01",
        "document_type": "hr",
        "identifiers": ["118-hr-1"],
        "cited_reference": ["usc_section:42-7401"],
        "source_url": "https://www.congress.gov/bill/118th-congress/house-bill/1",
    }
    assert not ({"leaky_derived", "secret_notes", "unmapped_internal"} & set(rec["record"].keys()))


# --- Requirement 3: /v1/search/interpreted + adversarial disclosure fallback ---


def test_req3_interpreted_routing_fallback_and_adversarial_planner_refusal():
    cv = "3" * 64
    cat = make_public_catalog(
        cat_id="urn:test:ct",
        search_collection="ct",
        datasets=[{
            "alias": "detail",
            "props": [
                {"name": "id"},
                {"name": "title"},
                {"name": "body"},
                {"name": "secret_filter"},
                {"name": "secret_body"},
            ],
            "disclosed_paths": [[{"field": "id"}], [{"field": "title"}], [{"field": "body"}]],
            "key_fields": ["id"],
        }],
        source_map={"archive": {"dataset": "detail", "keyFields": ["id"], "keyEncoding": "raw", "directTextFields": ["body"]}},
    )
    state = {"mode": "ok"}
    calls: list[tuple[str, dict[str, Any]]] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        path = urlsplit(url).path
        if path == "/v1/catalogs":
            return 200, {}, json.dumps(wire_metadata({
                "collection": "ct",
                "configVersion": cv,
                "queryPlanner": "spicysearch",
                "filterFields": [{"name": "secret_filter", "column": "secret_filter"}],
                "preparedFields": {"title": "title", "url": None, "text": ["body", "secret_body"]},
            })).encode()
        wire = json.loads(body.decode())
        calls.append((path, wire))
        if path == "/v1/search/interpreted":
            if state["mode"] == "status_501":
                return 501, {}, json.dumps({"error": "unimplemented"}).encode()
            if state["mode"] == "inject_filter":
                planned = {**wire, "matching": "any", "filters": {"secret_filter": ["classified"]}}
            elif state["mode"] == "widen_fields":
                planned = {**wire, "matching": "any", "search_fields": {"text": ["body", "secret_body"], "include_title": True, "include_identifiers": False}}
            else:
                planned = {**wire, "matching": "any"}
            return 200, {}, json.dumps({
                "collection": "ct",
                "configVersion": cv,
                "request": planned,
                "interpretation": {"planner": "spicysearch"},
                "results": [{"collection": "ct", "id": "archive:1", "source_id": "archive", "member_key": "1", "title": "Planner Hit"}],
                "hasMore": False,
            }).encode()
        return 200, {}, json.dumps({
            "collection": "ct",
            "configVersion": cv,
            "request": wire,
            "results": [{"collection": "ct", "id": "archive:2", "source_id": "archive", "member_key": "2", "title": "Literal Hit"}],
            "hasMore": False,
        }).encode()

    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)
    ok = adapter.search({"dataset": "detail", "query": "How does Section 230 work?"}, catalog=cat)
    assert calls[0][0] == "/v1/search/interpreted"
    assert "matching" not in calls[0][1]
    assert ok["interpretation"] == {"planner": "spicysearch"}
    assert ok["results"][0]["title"] == "Planner Hit"

    for fallback_mode in ("status_501", "inject_filter", "widen_fields"):
        state["mode"] = fallback_mode
        calls.clear()
        fb = adapter.search({"dataset": "detail", "query": "Section 230"}, catalog=cat)
        assert [p for p, _ in calls] == ["/v1/search/interpreted", "/v1/search"]
        assert fb["results"][0]["title"] == "Literal Hit"
        assert "interpretation" not in fb


# --- Requirement 4: Single-catalog multi-source fan-out without dataset + spicyentities `label` preservation ---


def test_req4_python_single_catalog_multi_source_fanout_preserves_label_and_isolates_pruned_schemas():
    cv = "4" * 64
    se_cat = make_public_catalog(
        cat_id="urn:test:spicyentities",
        search_collection="spicy_entities",
        datasets=[
            {
                "alias": "organizations",
                "props": [{"name": "org_id"}, {"name": "canonical_name"}, {"name": "ein_private"}],
                "disclosed_paths": [[{"field": "org_id"}], [{"field": "canonical_name"}]],
                "key_fields": ["org_id"],
            },
            {
                "alias": "entity-labels",
                "props": [{"name": "entity_id"}, {"name": "label"}],
                "disclosed_paths": [[{"field": "entity_id"}], [{"field": "label"}]],
                "key_fields": ["entity_id"],
            },
            {
                "alias": "people",
                "props": [{"name": "person_id"}, {"name": "canonical_name"}],
                "disclosed_paths": [[{"field": "person_id"}], [{"field": "canonical_name"}]],
                "key_fields": ["person_id"],
            },
        ],
        source_map={
            "organizations": {
                "dataset": "organizations",
                "keyFields": ["org_id"],
                "keyEncoding": "raw",
                "directTextFields": ["canonical_name"],
                "snippetSourceFields": {"title": ["canonical_name"]},
            },
            "entity_labels": {
                "dataset": "entity-labels",
                "keyFields": ["entity_id"],
                "keyEncoding": "raw",
                "directTextFields": ["label"],
                "snippetSourceFields": {"title": ["label"]},
            },
            "people": {
                "dataset": "people",
                "keyFields": ["person_id"],
                "keyEncoding": "raw",
                "directTextFields": ["canonical_name"],
                "snippetSourceFields": {"title": ["canonical_name"]},
            },
        },
    )
    wires: list[dict[str, Any]] = []

    def transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        path = urlsplit(url).path
        if path == "/v1/catalogs":
            return 200, {}, json.dumps(wire_metadata({
                "collection": "spicy_entities",
                "configVersion": cv,
                "preparedFields": {"title": "title", "url": None, "text": ["canonical_name", "label", "ein_private"]},
            })).encode()
        wire = json.loads(body.decode())
        wires.append(wire)
        hits = []
        if wire.get("source_id") == "entity_labels":
            hits = [{"collection": "spicy_entities", "id": "entity_labels:org:boeing", "source_id": "entity_labels", "member_key": "org:boeing", "title": "BOEING CO"}]
        elif wire.get("source_id") == "organizations":
            hits = [{"collection": "spicy_entities", "id": "organizations:org:boeing", "source_id": "organizations", "member_key": "org:boeing", "title": "THE BOEING COMPANY"}]
        return 200, {}, json.dumps({"collection": "spicy_entities", "configVersion": cv, "request": wire, "results": hits, "hasMore": False}).encode()

    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)
    res = adapter.search({"query": "Boeing"}, catalog=se_cat)
    assert len(res["results"]) == 2
    by_sid = {w["source_id"]: w["search_fields"] for w in wires}
    assert by_sid["entity_labels"] == {"text": ["label"], "include_title": True, "include_identifiers": False}
    assert by_sid["organizations"] == {"text": ["canonical_name"], "include_title": True, "include_identifiers": False}
    assert by_sid["people"] == {"text": ["canonical_name"], "include_title": True, "include_identifiers": False}
    assert all("ein_private" not in sf["text"] for sf in by_sid.values())
