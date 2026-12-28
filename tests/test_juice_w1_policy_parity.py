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
    decode_member_key,
    fuse_branch_search_results,
    is_interpreted_response_disclosed,
    parse_search_source_target,
    sanitize_search_record,
    search_field_scopes_match,
    validate_catalog_metadata,
    validate_predicates_against_allowed,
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


def test_filter_expansion_null_is_absent_and_does_not_authorize_descendants():
    plain = {"name": "code", "column": "code", "compact": True, "requiresPrefix": False}
    expanded = {"name": "area", "column": "area", "expansionColumn": "parents"}
    wire = wire_metadata({"filterFields": [{**plain, "expansionColumn": None}, expanded], "extra": "kept"})
    meta = validate_catalog_metadata(200, wire)
    assert meta == validate_catalog_metadata(200, wire_metadata({"filterFields": [plain, expanded]}))
    assert wire["filterFields"][0]["expansionColumn"] is None
    client = SereneDbSearchAdapter("https://search.example", http_transport=lambda *_: (200, {}, json.dumps(wire).encode()))
    assert client.catalogs() == {**wire, "filterFields": [plain, expanded]}

    allowed = {"code", "area", "parents"}
    validate_predicates_against_allowed({"sort": "relevance", "include_descendants": ["area"]}, allowed, meta)
    with pytest.raises(CatalogError) as error:
        validate_predicates_against_allowed({"sort": "relevance", "include_descendants": ["code"]}, allowed, meta)
    assert (error.value.code, error.value.status) == ("CATALOG-SEARCH-ARGUMENTS", "failed")


@pytest.mark.parametrize("invalid", [123, 0, True, False, "", "  ", [], {}])
def test_filter_expansion_refuses_invalid_values(invalid):
    field = {"name": "code", "column": "code", "expansionColumn": invalid}
    with pytest.raises(CatalogError) as error:
        validate_catalog_metadata(200, wire_metadata({"filterFields": [field]}))
    assert (error.value.code, error.value.status) == ("CATALOG-SEARCH-UNAVAILABLE", "failed")


@pytest.mark.parametrize("show_key", [True, False])
def test_record_facets_preserve_disclosed_scalar_and_list_values(show_key):
    fields = ["code", "grade", "empty", "missing", "tags", "plain", "hidden"]
    catalog = make_public_catalog(
        cat_id="urn:test:records",
        datasets=[{
            "alias": "rows",
            "props": [
                *({"name": name} for name in fields),
                {"name": "id"},
                {"name": "restricted_tags", "logicalType": "array", "items": {"logicalType": "string"}},
            ],
            "key_fields": ["id"],
            "disclosed_paths": [
                *([{"field": name}] for name in fields if name != "hidden"),
                [{"field": "restricted_tags"}],
                *([[{"field": "id"}]] if show_key else []),
            ],
        }],
        source_map={"rows": {"dataset": "rows", "keyFields": ["id"]}},
    )
    meta = wire_metadata({"filterFields": [
        {"name": name, "column": name} for name in (*fields, "restricted_tags", "id") if name != "plain"
    ]})
    raw = {
        "configVersion": meta["configVersion"], "source_id": "rows", "id": "rows:1", "member_key": "1",
        "record": {
            "id": ["1"], "code": ["001", "002"], "grade": "A", "empty": [], "missing": None,
            "tags": ["open", {"private": "secret"}], "plain": ["secret"],
            "hidden": ["secret"], "restricted_tags": ["secret"],
        },
        "values": {"grade": ["B"], "hidden": "secret"},
    }

    def transport(_method, url, *_):
        data = {"/v1/catalogs": meta, "/v1/record": raw}[urlsplit(url).path]
        return 200, {}, json.dumps(data).encode()

    result = SereneDbSearchAdapter("https://search.example", http_transport=transport).record("rows:1", catalog=catalog)
    expected = {
        "code": ["001", "002"], "grade": "A", "empty": [], "missing": None,
        "tags": ["open"], "plain": [], "restricted_tags": [],
    }
    if show_key:
        assert result["record"] == {**expected, "id": ["1"]}
        assert result["values"] == {"grade": ["B"]}
    else:
        assert "record" not in result and "id" not in result and "member_key" not in result
        assert result["values"] == {**expected, "grade": ["B"]}


def test_record_facets_require_disclosure_of_the_name_and_backing_columns():
    fields = {"code", "alias", "title", "derived", "body", "key_part", "key_alias", "collision", "mapped"}
    target = {
        "dataset": "rows",
        "derivedFieldSources": {
            "derived": ["code", "private"], "prepared": ["code"], "source": ["code"], "key_source": ["key_part"],
        },
        "snippetSourceFields": {"body": ["private"]},
    }
    meta = wire_metadata({"filterFields": [
        {"name": "alias", "column": "private"},
        {"name": "title", "column": "private"},
        {"name": "prepared", "column": "private"},
        {"name": "mapped", "column": "source"},
        {"name": "key_alias", "column": "key_source"},
        {"name": "unlisted", "column": "code"},
        *({"name": name, "column": name} for name in ("derived", "body", "key_part", "collision")),
    ]})
    raw = {"record": {
        "alias": "secret", "title": ["secret"], "prepared": ["secret"], "mapped": ["open"], "unlisted": ["secret"],
        "derived": ["secret"], "body": ["secret"], "key_part": ["secret"], "key_alias": ["secret"], "collision": ["secret"],
    }}
    safe = sanitize_search_record(
        raw, "rows", "1", fields, [[{"field": name}] for name in fields], target,
        False, ["key_part"], None, meta, withheld={"collision"},
    )
    assert safe == {"status": "succeeded", "values": {"mapped": ["open"]}}


def test_record_facets_cannot_substitute_a_hidden_title_for_the_disclosed_title():
    meta = wire_metadata({
        "preparedFields": {"title": "caption"},
        "filterFields": [{"name": "title", "column": "title"}],
    })
    safe = sanitize_search_record(
        {"record": {"title": ["secret"], "caption": "open"}},
        "rows", "1", {"caption"}, [[{"field": "caption"}]], {}, False, [], None, meta,
    )
    assert safe == {"status": "succeeded", "title": "open", "values": {"caption": "open"}}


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
    assert seen_wires[0]["search_fields"] == {
        "text": ["body"],
        "include_title": True,
        "include_identifiers": True,
        "include_cited_reference": True,
    }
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
        hits = [
            {"collection": "spicy_entities", "id": "organizations:org:boeing", "source_id": "organizations", "member_key": "org:boeing", "title": "THE BOEING COMPANY", "score": "15.0"},
            {"collection": "spicy_entities", "id": "entity_labels:org:boeing", "source_id": "entity_labels", "member_key": "org:boeing", "title": "BOEING CO", "score": "12.0"},
        ]
        return 200, {}, json.dumps({"collection": "spicy_entities", "configVersion": cv, "request": wire, "results": hits, "hasMore": False}).encode()

    adapter = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport)
    res = adapter.search({"query": "Boeing"}, catalog=se_cat)
    assert len(res["results"]) == 2
    assert len(wires) == 1, "heterogeneous spicy_entities must execute in ONE HTTP request via by_source"
    by_sid = wires[0]["search_fields"]["by_source"]
    assert "text" not in wires[0]["search_fields"], "wire must omit top-level keys when by_source is sent"
    assert by_sid["entity_labels"] == {"text": ["label"], "include_title": True, "include_identifiers": False}
    assert by_sid["organizations"] == {"text": ["canonical_name"], "include_title": True, "include_identifiers": False}
    assert by_sid["people"] == {"text": ["canonical_name"], "include_title": True, "include_identifiers": False}
    assert all("ein_private" not in sf["text"] for sf in by_sid.values())


# --- Phase 3 Blind Audit B Surgical Fixes (B1, B2, B5, W2, W3, W5) ---


def test_phase3_b1_b5_w5_python_cited_ref_56_source_by_source_legacy_fallback_and_tie_breaking():
    cv = "5" * 64
    # 1) B1: search_field_scopes_match refuses planner widening include_cited_reference
    assert not search_field_scopes_match(
        {"text": ["body"], "include_title": True, "include_identifiers": False},
        {"text": ["body"], "include_title": True, "include_identifiers": False, "include_cited_reference": True},
    )
    assert search_field_scopes_match(
        {"text": ["body"], "include_title": True, "include_identifiers": False, "include_cited_reference": True},
        {"text": ["body"], "include_title": True, "include_identifiers": False, "include_cited_reference": True},
    )
    # B2/W2: planner injecting member_key when pk_disclosed=False or cited_reference when unauthorized MUST fail closed
    meta_c = wire_metadata({
        "collection": "c",
        "configVersion": cv,
        "filterFields": [{"name": "cited_reference", "column": "cited_reference"}],
        "preparedFields": {"title": "title", "url": None, "text": ["body"]},
    })
    assert not is_interpreted_response_disclosed(
        {"query": "q", "member_key": "secret-pk", "search_fields": {"text": ["body"], "include_title": True, "include_identifiers": False}},
        {"title", "body"},
        {"dataset": "d"},
        meta_c,
        {"text": ["body"], "include_title": True, "include_identifiers": False},
        "s",
        pk_disclosed=False,
    )
    assert not is_interpreted_response_disclosed(
        {"query": "q", "filters": {"cited_reference": ["usc_section:42:7401"]}, "search_fields": {"text": ["body"], "include_title": True, "include_identifiers": False}},
        {"title", "body", "cited_reference"},
        {"dataset": "d"},
        meta_c,
        {"text": ["body"], "include_title": True, "include_identifiers": False},
        "s",
        pk_disclosed=True,
    )

    # 2) B5: 56-source heterogeneous collection executes in ONE single HTTP request via by_source
    datasets56 = [
        {
            "alias": f"tbl-{i}",
            "props": [{"name": "id"}, {"name": "title"}, {"name": "body" if i % 2 == 0 else "summary"}],
            "disclosed_paths": [[{"field": "id"}], [{"field": "title"}], [{"field": "body" if i % 2 == 0 else "summary"}]],
            "key_fields": ["id"],
        }
        for i in range(56)
    ]
    source_map56 = {
        f"src_{i:02d}": {
            "dataset": f"tbl-{i}",
            "keyFields": ["id"],
            "keyEncoding": "raw",
            "directTextFields": ["body" if i % 2 == 0 else "summary"],
        }
        for i in range(56)
    }
    cat56 = make_public_catalog(
        cat_id="urn:test:accountability",
        search_collection="accountability_disclosures",
        datasets=datasets56,
        source_map=source_map56,
    )
    state = {"reject_by_source": False}
    wires56: list[dict[str, Any]] = []

    def transport56(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        path = urlsplit(url).path
        if path == "/v1/catalogs":
            return 200, {}, json.dumps(wire_metadata({
                "collection": "accountability_disclosures",
                "configVersion": cv,
                "preparedFields": {"title": "title", "url": None, "text": ["body", "summary"]},
            })).encode()
        w = json.loads(body.decode())
        wires56.append(w)
        if state["reject_by_source"] and isinstance(w.get("search_fields"), dict) and "by_source" in w["search_fields"]:
            return 400, {}, json.dumps({"error": "Unknown search_fields key: by_source"}).encode()
        return 200, {}, json.dumps({
            "collection": "accountability_disclosures",
            "configVersion": cv,
            "request": w,
            "results": [
                {"collection": "accountability_disclosures", "id": "src_00:1", "source_id": "src_00", "member_key": "1", "title": "Row 0", "score": "10.0"},
                {"collection": "accountability_disclosures", "id": "src_01:2", "source_id": "src_01", "member_key": "2", "title": "Row 1", "score": "9.0"},
            ],
            "hasMore": False,
        }).encode()

    adapter56 = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport56)
    res56 = adapter56.search({"query": "disclosure"}, catalog=cat56)
    assert len(wires56) == 1
    assert len(wires56[0]["search_fields"]["by_source"]) == 56
    assert len(res56["results"]) == 2

    # Legacy 400 on > 8 sources MUST NOT fan out to 56 requests
    state["reject_by_source"] = True
    wires56.clear()
    with pytest.raises(CatalogError) as exc56:
        adapter56.search({"query": "disclosure"}, catalog=cat56)
    assert exc56.value.code == "CATALOG-SEARCH-ARGUMENTS"
    assert len(wires56) == 1

    # Legacy 400 on <= 8 sources falls back cleanly to per-source requests
    cat2 = make_public_catalog(
        cat_id="urn:test:small",
        search_collection="small_col",
        datasets=datasets56[:2],
        source_map={"src_00": source_map56["src_00"], "src_01": source_map56["src_01"]},
    )
    wires2: list[dict[str, Any]] = []

    def transport2(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        path = urlsplit(url).path
        if path == "/v1/catalogs":
            return 200, {}, json.dumps(wire_metadata({
                "collection": "small_col",
                "configVersion": cv,
                "preparedFields": {"title": "title", "url": None, "text": ["body", "summary"]},
            })).encode()
        w = json.loads(body.decode())
        wires2.append(w)
        if isinstance(w.get("search_fields"), dict) and "by_source" in w["search_fields"]:
            return 400, {}, json.dumps({"error": "Unknown search_fields key: by_source"}).encode()
        sid = w.get("source_id", "src_00")
        return 200, {}, json.dumps({
            "collection": "small_col",
            "configVersion": cv,
            "request": w,
            "results": [{"collection": "small_col", "id": f"{sid}:1", "source_id": sid, "member_key": "1", "title": f"Hit {sid}", "score": "8.0"}],
            "hasMore": False,
        }).encode()

    adapter2 = SereneDbSearchAdapter("https://spicyengine.example.org", http_transport=transport2)
    res2 = adapter2.search({"query": "disclosure"}, catalog=cat2)
    assert len(wires2) == 3  # 1 rejected by_source + 2 per-source legacy fallbacks
    assert len(res2["results"]) == 2

    # 3) W5: fuse_branch_search_results prefers has_title then branch-normalized score_dom
    fused, _ = fuse_branch_search_results(
        [
            ([{"collection": "a", "source_id": "s1", "member_key": "a1", "score": "100.0"}], 1.0),
            ([
                {"collection": "b", "source_id": "s2", "member_key": "b1", "title": "Dominant Titled", "score": "20.0"},
                {"collection": "b", "source_id": "s2", "member_key": "b2", "title": "Tail", "score": "2.0"},
            ], 1.0),
            ([
                {"collection": "c", "source_id": "s3", "member_key": "c1", "title": "Flat High Raw", "score": "50.0"},
                {"collection": "c", "source_id": "s3", "member_key": "c2", "title": "Flat High Raw 2", "score": "50.0"},
            ], 1.0),
        ],
        limit=5,
        page=1,
        sort="relevance",
    )
    assert [r["member_key"] for r in fused[:3]] == ["b1", "c1", "a1"]


def test_phase3_w2_w3_publication_composite_atomic_snippet_and_nullable_pk(tmp_path: Path):
    # W2a: publication.py rejects composite ODCS columns in snippetSourceFields & derivedFieldSources
    # AND rejects output keys colliding with withheld_columns!
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    parquet_path = data_dir / "docs.parquet"
    pq.write_table(
        pa.table({"doc_id": ["d1"], "title_col": ["Hello"], "secret_col": ["classified"]}),
        parquet_path,
    )
    pq_bytes = parquet_path.read_bytes()
    contract_path = tmp_path / "docs.odcs.json"
    contract_path.write_text(
        json.dumps({
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "urn:ddk:contract:docs",
            "version": "1.0.0",
            "status": "active",
            "schema": [{
                "name": "docs",
                "properties": [
                    {"name": "doc_id", "logicalType": "string", "required": True, "primaryKey": True, "primaryKeyPosition": 1},
                    {"name": "title_col", "logicalType": "string", "required": False},
                    {"name": "secret_col", "logicalType": "string", "required": False},
                    {"name": "meta_struct", "logicalType": "object", "properties": [{"name": "a", "logicalType": "string"}]},
                    {"name": "json_blob", "logicalType": "string", "physicalType": "JSONB"},
                ],
            }],
        }),
        encoding="utf-8",
    )
    pub_dest = RemoteDestination(owned_prefix="s3://test-bucket/docs", properties={"public_base_url": "https://data.example.org"})
    base_desc = {
        "dataset": "docs_demo",
        "catalog_id": "urn:ddk:catalog:docs_demo",
        "project_id": "urn:ddk:project:docs_demo",
        "version": "1.0.0",
        "base_url": "https://data.example.org",
        "tables": [{
            "table_name": "docs",
            "contract": str(contract_path),
            "withheld_columns": ["secret_col"],
            "members": [{
                "remote_key": "docs.parquet",
                "url": "https://data.example.org/docs.parquet",
                "sha256": hashlib.sha256(pq_bytes).hexdigest(),
                "byte_size": len(pq_bytes),
                "row_count": 1,
            }],
        }],
    }
    # Composite constituent in derivedFieldSources -> CATALOG-PUBLICATION
    comp_derived = copy.deepcopy(base_desc)
    comp_derived["extensions"] = {
        SEARCH_SOURCE_MAP: {"docs": {"dataset": "docs", "keyFields": ["doc_id"], "derivedFieldSources": {"x": ["meta_struct"]}}}
    }
    with pytest.raises(CatalogError, match="composite"):
        build_external_generation_bundle(
            destination=pub_dest, descriptor=comp_derived, output_dir=tmp_path / "b_comp_d", audience="public", verify_schema_parity=False,
        )
    # Composite constituent in snippetSourceFields -> CATALOG-PUBLICATION
    comp_snip = copy.deepcopy(base_desc)
    comp_snip["extensions"] = {
        SEARCH_SOURCE_MAP: {"docs": {"dataset": "docs", "keyFields": ["doc_id"], "snippetSourceFields": {"body": ["json_blob"]}}}
    }
    with pytest.raises(CatalogError, match="composite"):
        build_external_generation_bundle(
            destination=pub_dest, descriptor=comp_snip, output_dir=tmp_path / "b_comp_s", audience="public", verify_schema_parity=False,
        )
    # Output key colliding with withheld_columns -> CATALOG-PUBLICATION
    collide_desc = copy.deepcopy(base_desc)
    collide_desc["extensions"] = {
        SEARCH_SOURCE_MAP: {"docs": {"dataset": "docs", "keyFields": ["doc_id"], "derivedFieldSources": {"secret_col": ["title_col"]}}}
    }
    with pytest.raises(CatalogError, match="collides with withheld"):
        build_external_generation_bundle(
            destination=pub_dest, descriptor=collide_desc, output_dir=tmp_path / "b_collide", audience="public", verify_schema_parity=False,
        )

    # W2b: assemble_catalog drops snippetSourceFields[k] ATOMICALLY when ANY constituent is withheld!
    commerce_root = tmp_path / "commerce_atomic"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples" / "commerce", commerce_root)
    proj_path = commerce_root / "project.ddk.json"
    proj_doc = json.loads(proj_path.read_text(encoding="utf-8"))
    proj_doc.setdefault("extensions", {})[SEARCH_SOURCE_MAP] = {
        "orders_search": {
            "dataset": "orders",
            "keyFields": ["order_id", "customer_id"],
            "keyEncoding": "at",
            "snippetSourceFields": {
                "title": ["order_day"],
                "body": ["order_day", "amount_cents"],  # amount_cents withheld -> entire `body` MUST drop!
                "amount_cents": ["order_day"],  # output key collides with withheld column -> MUST drop!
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
    policy_path = tmp_path / "policy_atomic.json"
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
    assert pub.catalog["extensions"][SEARCH_SOURCE_MAP]["orders_search"]["snippetSourceFields"] == {
        "title": ["order_day"],
    }

    # W2c: runtime sanitize_search_record blocks withheld output-key collision
    meta = wire_metadata({"collection": "docs", "preparedFields": {"title": "title", "url": None, "text": ["body"]}})
    safe = sanitize_search_record(
        {"source_id": "docs", "id": "docs:1", "member_key": "1", "record": {"doc_id": "1", "secret_col": "LEAK", "ok": "SAFE"}},
        "docs",
        "1",
        {"doc_id"},
        [[{"field": "doc_id"}]],
        {"dataset": "docs", "derivedFieldSources": {"secret_col": ["doc_id"], "ok": ["doc_id"]}},
        True,
        [],
        None,
        meta,
        withheld={"secret_col"},
    )
    assert safe["record"] == {"doc_id": "1", "ok": "SAFE"}

    # W3: sam_entities trailing `@` decodes nullable key part to None ONLY when required is False
    assert decode_member_key(
        "ABC123456789@",
        [("uei", "string"), ("entity_eft_indicator", "string")],
        "at",
        nullable_fields={"entity_eft_indicator"},
    ) == {"uei": "ABC123456789", "entity_eft_indicator": None}
    assert decode_member_key(
        "ABC123456789@0001",
        [("uei", "string"), ("entity_eft_indicator", "string")],
        "at",
        nullable_fields={"entity_eft_indicator"},
    ) == {"uei": "ABC123456789", "entity_eft_indicator": "0001"}
    assert decode_member_key(
        "ABC123456789@",
        [("uei", "string"), ("part", "string")],
        "at",
        nullable_fields=set(),
    ) == {"uei": "ABC123456789", "part": ""}
