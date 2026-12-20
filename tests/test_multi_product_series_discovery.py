"""Comprehensive tests for ddk-o804, multi-product external bundles, DatasetSeries,
urn:ddk:publisher:discovery post-mutation sourceSha256 rebinding, federation_ontology lockstep,
and enriched MCP catalog_browse output.
"""

from __future__ import annotations

from copy import deepcopy
import hashlib
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import rdflib

from ddk.catalog import assemble_catalog
from ddk.catalog_access import CatalogError, serve_catalog_browse
from ddk.catalog_delivery import load_catalog_artifacts
from ddk.catalog_mcp import CatalogMcpServer
from ddk.cli import main as ddk_cli_main
from ddk.documents import json_dumps, validate_document
from ddk.federation import build_federation
from ddk.federation_ontology import (
    INDEX_SCHEMA_VERSION,
    SLICE_SCHEMA_VERSION,
    build_cross_stack_ontology,
    build_ontology_slices,
    dataset_layer,
)
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    PUBLISHER_DISCOVERY_EXT,
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
    normalize_external_generation_descriptor,
)

BASE_URL = "https://cdn.example.test"


def _write_parquet(r2_dir: Path, key: str, table: pa.Table) -> tuple[Path, dict]:
    pq_path = r2_dir / key
    pq_path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, pq_path)
    raw = pq_path.read_bytes()
    return pq_path, {
        "remote_key": key,
        "url": f"{BASE_URL}/{key}",
        "sha256": hashlib.sha256(raw).hexdigest(),
        "size": len(raw),
        "rows": table.num_rows,
    }


def _odcs_contract(
    contract_id: str,
    name: str,
    properties: list[dict],
    *,
    version: str = "1.0.0",
    custom_properties: list[dict] | None = None,
    description: dict | None = None,
) -> dict:
    schema_obj: dict = {
        "id": name,
        "name": name,
        "logicalType": "object",
        "properties": properties,
    }
    if custom_properties:
        schema_obj["customProperties"] = custom_properties
    doc: dict = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": contract_id,
        "version": version,
        "name": name,
        "status": "active",
        "schema": [schema_obj],
    }
    if description:
        doc["description"] = description
    return doc


def _dest(prefix: str = "main") -> RemoteDestination:
    return RemoteDestination(
        owned_prefix=f"s3://test-bucket/{prefix}",
        release_prefix=f"{prefix}/releases",
        pointer_key=f"{prefix}/current.json",
        properties={"public_base_url": BASE_URL},
    )


def _exact_definition_matches(dataset: dict, target: dict) -> bool:
    """Mirror viewer/src/features/publisher-metadata/index.ts::exactDefinition()."""
    assert target["kind"] == "dataset"
    assert target["datasetId"] == dataset["id"]
    assert set(target) == {"kind", "datasetId", "definition"}
    expected = dataset["definition"]
    provided = target["definition"]
    assert set(provided) == {"contractId", "version", "object", "sourceSha256"}
    return (
        provided["contractId"] == expected["contractId"]
        and provided["version"] == expected["version"]
        and provided["object"] == expected["object"]
        and provided["sourceSha256"] == expected["source"]["sha256"]
    )


# ---------------------------------------------------------------------------
# Task 1: ddk-o804 — Additive ODCS primaryKey + alternate catalog.identities
# ---------------------------------------------------------------------------


def test_ddk_o804_additive_odcs_pk_with_alternate_identity_and_pk_targeted_fk(tmp_path: Path) -> None:
    """Declaring an alternate key in catalog.identities must NOT drop the ODCS primaryKey."""
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()

    orgs_odcs = _odcs_contract(
        "urn:test:odcs:orgs",
        "orgs",
        [
            {"name": "org_pk", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
            {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    grants_odcs = _odcs_contract(
        "urn:test:odcs:grants",
        "grants",
        [
            {"name": "grant_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
            {"name": "org_pk", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "funder_ein", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    filings_odcs = _odcs_contract(
        "urn:test:odcs:filings",
        "filings",
        [
            {"name": "org_pk", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        ],
    )
    product_odps = {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:main",
        "version": "1.0.0",
        "name": "main",
        "status": "active",
        "outputPorts": [
            {"name": "orgs", "version": "1.0.0", "contractId": "urn:test:odcs:orgs"},
            {"name": "grants", "version": "1.0.0", "contractId": "urn:test:odcs:grants"},
            {"name": "filings", "version": "1.0.0", "contractId": "urn:test:odcs:filings"},
        ],
    }

    (proj_dir / "orgs.odcs.json").write_text(json_dumps(orgs_odcs), encoding="utf-8")
    (proj_dir / "grants.odcs.json").write_text(json_dumps(grants_odcs), encoding="utf-8")
    (proj_dir / "filings.odcs.json").write_text(json_dumps(filings_odcs), encoding="utf-8")
    (proj_dir / "product.odps.json").write_text(json_dumps(product_odps), encoding="utf-8")

    project_doc = {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:project:o804",
        "version": "1.0.0",
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies", "catalog.relationships"],
        "artifacts": {
            "orgs": {"kind": "dataset", "path": "orgs.odcs.json", "object": "orgs", "catalogId": "urn:test:ds:orgs", "role": "source_record"},
            "grants": {"kind": "dataset", "path": "grants.odcs.json", "object": "grants", "catalogId": "urn:test:ds:grants", "role": "source_record"},
            "filings": {"kind": "dataset", "path": "filings.odcs.json", "object": "filings", "catalogId": "urn:test:ds:filings", "role": "source_record"},
            "main-product": {"kind": "product", "path": "product.odps.json"},
        },
        "catalog": {
            "id": "urn:test:catalog:o804",
            "identities": [
                {
                    "dataset": "orgs",
                    "kind": "key",
                    "scope": "dataset_version",
                    "meaning": "Alternate EIN unique key.",
                    "fields": [{"path": [{"field": "ein"}], "virtual": False, "physicalType": "string"}],
                },
            ],
            "relationships": [
                {
                    "id": "urn:test:rel:grant-to-org-pk",
                    "source": {"dataset": "grants", "paths": [[{"field": "org_pk"}]]},
                    "target": {"dataset": "orgs", "paths": [[{"field": "org_pk"}]]},
                    "match": "equal",
                    "cardinality": "many_to_one",
                    "scope": "same_release",
                    "resolution": "required",
                    "meaning": "Grant references org primary key.",
                    "nulls": "skip",
                },
                {
                    "id": "urn:test:rel:grant-to-org-ein",
                    "source": {"dataset": "grants", "paths": [[{"field": "funder_ein"}]]},
                    "target": {"dataset": "orgs", "paths": [[{"field": "ein"}]]},
                    "match": "equal",
                    "cardinality": "many_to_one",
                    "scope": "same_release",
                    "resolution": "unresolved_allowed",
                    "meaning": "Grant references org alternate EIN key.",
                    "nulls": "skip",
                },
                {
                    "id": "urn:test:rel:filing-to-org-pk",
                    "source": {"dataset": "filings", "paths": [[{"field": "org_pk"}]]},
                    "target": {"dataset": "orgs", "paths": [[{"field": "org_pk"}]]},
                    "match": "equal",
                    "cardinality": "one_to_one",
                    "scope": "same_release",
                    "resolution": "required",
                    "meaning": "One-to-one filing to org primary key.",
                    "nulls": "skip",
                },
            ],
        },
    }
    proj_path = proj_dir / "project.ddk.json"
    proj_path.write_text(json_dumps(project_doc), encoding="utf-8")

    result = assemble_catalog(proj_path)
    assert result.report["decision"] == "passed", result.report
    org_keys = [i for i in result.catalog["identities"] if i["dataset"] == "orgs" and i["kind"] == "key"]
    key_paths = {tuple(f["path"][0]["field"] for f in i["fields"]) for i in org_keys}
    assert key_paths == {("org_pk",), ("ein",)}

    # Explicit co-emission of the ODCS PK in catalog.identities must deduplicate without duplicating org_pk.
    co_emitted = deepcopy(project_doc)
    co_emitted["catalog"]["identities"].append({
        "dataset": "orgs",
        "kind": "key",
        "scope": "dataset_version",
        "meaning": "Explicitly co-emitted primary key with custom meaning.",
        "fields": [{"path": [{"field": "org_pk"}], "virtual": False, "physicalType": "VARCHAR"}],
    })
    proj_path.write_text(json_dumps(co_emitted), encoding="utf-8")
    dedup_result = assemble_catalog(proj_path)
    assert dedup_result.report["decision"] == "passed", dedup_result.report
    dedup_org_keys = [i for i in dedup_result.catalog["identities"] if i["dataset"] == "orgs" and i["kind"] == "key"]
    assert len(dedup_org_keys) == 2
    pk_entry = next(i for i in dedup_org_keys if i["fields"][0]["path"] == [{"field": "org_pk"}])
    assert pk_entry["meaning"] == "Explicitly co-emitted primary key with custom meaning."


def test_ddk_o804_composite_pk_plus_alternate_key_rejects_partial_fk(tmp_path: Path) -> None:
    """Composite ODCS PK survives alternate key declaration, and partial PK FKs still fail CATALOG-KEY-INCOMPLETE."""
    r2_dir = tmp_path / "r2"
    docs_pq, docs_m = _write_parquet(
        r2_dir,
        "docs.parquet",
        pa.table({"jurisdiction": ["US"], "doc_num": ["100"], "external_id": ["EXT-1"]}),
    )
    notes_pq, notes_m = _write_parquet(
        r2_dir,
        "notes.parquet",
        pa.table({"note_id": ["N1"], "jurisdiction": ["US"], "doc_num": ["100"], "ext_ref": ["EXT-1"]}),
    )
    docs_contract = _odcs_contract(
        "urn:test:odcs:docs",
        "docs",
        [
            {"name": "jurisdiction", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
            {"name": "doc_num", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 2, "required": True},
            {"name": "external_id", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    notes_contract = _odcs_contract(
        "urn:test:odcs:notes",
        "notes",
        [
            {"name": "note_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
            {"name": "jurisdiction", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "doc_num", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "ext_ref", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    tables = [
        ExternalTableSpec("docs", docs_contract, (ExternalParquetObjectSpec("docs", **docs_m),)),
        ExternalTableSpec("notes", notes_contract, (ExternalParquetObjectSpec("notes", **notes_m),)),
    ]
    alt_ident = [{
        "dataset": "docs",
        "kind": "key",
        "scope": "dataset_version",
        "meaning": "Alternate external identifier.",
        "fields": [{"path": [{"field": "external_id"}], "virtual": False, "physicalType": "string"}],
    }]
    full_rels = [
        {
            "id": "urn:test:rel:notes-to-docs-pk",
            "source": {"dataset": "notes", "paths": [[{"field": "jurisdiction"}], [{"field": "doc_num"}]]},
            "target": {"dataset": "docs", "paths": [[{"field": "jurisdiction"}], [{"field": "doc_num"}]]},
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "same_release",
            "resolution": "required",
            "meaning": "Full composite PK reference.",
            "nulls": "skip",
        },
        {
            "id": "urn:test:rel:notes-to-docs-alt",
            "source": {"dataset": "notes", "paths": [[{"field": "ext_ref"}]]},
            "target": {"dataset": "docs", "paths": [[{"field": "external_id"}]]},
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "same_release",
            "resolution": "unresolved_allowed",
            "meaning": "Alternate unique key reference.",
            "nulls": "skip",
        },
    ]

    bundle = build_external_generation_bundle(
        tables=tables,
        dataset="composite-o804",
        destination=_dest(),
        output_dir=tmp_path / "ok",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        identities=alt_ident,
        relationships=full_rels,
        local_parquet_paths={"docs.parquet": docs_pq, "notes.parquet": notes_pq},
        synthesize_iceberg=False,
    )
    cat = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    doc_keys = [
        tuple(f["path"][0]["field"] for f in i["fields"])
        for i in cat["identities"]
        if i["dataset"] == "docs" and i["kind"] == "key"
    ]
    assert set(doc_keys) == {("jurisdiction", "doc_num"), ("external_id",)}

    # Partial composite PK reference must still be rejected with CATALOG-KEY-INCOMPLETE.
    partial_rel = [{
        "id": "urn:test:rel:notes-to-docs-partial",
        "source": {"dataset": "notes", "paths": [[{"field": "jurisdiction"}]]},
        "target": {"dataset": "docs", "paths": [[{"field": "jurisdiction"}]]},
        "match": "equal",
        "cardinality": "many_to_one",
        "scope": "same_release",
        "resolution": "required",
        "meaning": "Incomplete composite PK prefix.",
        "nulls": "skip",
    }]
    with pytest.raises(CatalogError, match="CATALOG-KEY-INCOMPLETE"):
        build_external_generation_bundle(
            tables=tables,
            dataset="composite-o804",
            destination=_dest(),
            output_dir=tmp_path / "partial",
            audience="public",
            observed_at="2026-12-20T00:00:00Z",
            identities=alt_ident,
            relationships=partial_rel,
            local_parquet_paths={"docs.parquet": docs_pq, "notes.parquet": notes_pq},
            synthesize_iceberg=False,
        )


def test_ddk_o804_edge_cases_no_pk_unpositioned_composite_pk_and_row_identity(tmp_path: Path) -> None:
    """Cover ODCS without PK, unpositioned composite PK, and ddk:rowIdentity alongside alternate keys."""
    def _assemble_case(name: str, items_props: list[dict], *, custom_props: list[dict] | None = None,
                       identities: list[dict], relationships: list[dict]):
        pdir = tmp_path / name
        pdir.mkdir()
        items_odcs = _odcs_contract("urn:test:odcs:items", "items", items_props, custom_properties=custom_props)
        refs_odcs = _odcs_contract("urn:test:odcs:refs", "refs", [
            {"name": "ref_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
            {"name": "alt_code", "logicalType": "string", "physicalType": "string"},
            {"name": "row_key", "logicalType": "string", "physicalType": "string"},
        ])
        prod_odps = {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": f"urn:test:product:{name}",
            "version": "1.0.0",
            "name": name,
            "status": "active",
            "outputPorts": [
                {"name": "items", "version": "1.0.0", "contractId": "urn:test:odcs:items"},
                {"name": "refs", "version": "1.0.0", "contractId": "urn:test:odcs:refs"},
            ],
        }
        (pdir / "items.odcs.json").write_text(json_dumps(items_odcs), encoding="utf-8")
        (pdir / "refs.odcs.json").write_text(json_dumps(refs_odcs), encoding="utf-8")
        (pdir / "product.odps.json").write_text(json_dumps(prod_odps), encoding="utf-8")
        proj = pdir / "project.ddk.json"
        proj.write_text(json_dumps({
            "specVersion": "0.1",
            "kind": "project",
            "id": f"urn:test:project:{name}",
            "version": "1.0.0",
            "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies", "catalog.relationships"],
            "artifacts": {
                "items": {"kind": "dataset", "path": "items.odcs.json", "object": "items", "catalogId": "urn:test:ds:items", "role": "source_record"},
                "refs": {"kind": "dataset", "path": "refs.odcs.json", "object": "refs", "catalogId": "urn:test:ds:refs", "role": "source_record"},
                "main-product": {"kind": "product", "path": "product.odps.json"},
            },
            "catalog": {
                "id": f"urn:test:catalog:{name}",
                "identities": identities,
                "relationships": relationships,
            },
        }), encoding="utf-8")
        return assemble_catalog(proj)

    alt_identity = {
        "dataset": "items",
        "kind": "key",
        "scope": "dataset_version",
        "meaning": "Alternate unique business code.",
        "fields": [{"path": [{"field": "alt_code"}], "virtual": False, "physicalType": "string"}],
    }
    alt_rel = {
        "id": "urn:test:rel:refs-to-alt",
        "source": {"dataset": "refs", "paths": [[{"field": "alt_code"}]]},
        "target": {"dataset": "items", "paths": [[{"field": "alt_code"}]]},
        "match": "equal",
        "cardinality": "many_to_one",
        "scope": "same_release",
        "resolution": "required",
        "meaning": "References alternate key.",
        "nulls": "skip",
    }

    # (a) ODCS with no primaryKey + declared alternate key
    res_no_pk = _assemble_case(
        "no_pk",
        [
            {"name": "alt_code", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "label", "logicalType": "string", "physicalType": "string"},
        ],
        identities=[alt_identity],
        relationships=[alt_rel],
    )
    assert res_no_pk.report["decision"] == "passed", res_no_pk.report
    no_pk_keys = [
        tuple(f["path"][0]["field"] for f in i["fields"])
        for i in res_no_pk.catalog["identities"]
        if i["dataset"] == "items" and i["kind"] == "key"
    ]
    assert no_pk_keys == [("alt_code",)]

    # (b) ODCS with unpositioned composite primaryKey + declared alternate key
    res_unpos = _assemble_case(
        "unpos_pk",
        [
            {"name": "part_a", "logicalType": "string", "physicalType": "string", "primaryKey": True},
            {"name": "part_b", "logicalType": "string", "physicalType": "string", "primaryKey": True},
            {"name": "alt_code", "logicalType": "string", "physicalType": "string", "required": True},
        ],
        identities=[alt_identity],
        relationships=[alt_rel],
    )
    assert res_unpos.report["decision"] == "passed", res_unpos.report
    unpos_keys = [
        tuple(f["path"][0]["field"] for f in i["fields"])
        for i in res_unpos.catalog["identities"]
        if i["dataset"] == "items" and i["kind"] == "key"
    ]
    assert unpos_keys == [("alt_code",)]

    # (c) ddk:rowIdentity customProperty + declared alternate key (additive + deduplicated on co-emission)
    row_id_rel = {
        "id": "urn:test:rel:refs-to-row-id",
        "source": {"dataset": "refs", "paths": [[{"field": "row_key"}]]},
        "target": {"dataset": "items", "paths": [[{"field": "row_key"}]]},
        "match": "equal",
        "cardinality": "many_to_one",
        "scope": "same_release",
        "resolution": "required",
        "meaning": "References ddk:rowIdentity key.",
        "nulls": "skip",
    }
    res_row_id = _assemble_case(
        "row_identity",
        [
            {"name": "row_key", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "alt_code", "logicalType": "string", "physicalType": "string", "required": True},
        ],
        custom_props=[{"vendor": "ddk", "property": "rowIdentity", "value": ["row_key"]}],
        identities=[alt_identity],
        relationships=[alt_rel, row_id_rel],
    )
    assert res_row_id.report["decision"] == "passed", res_row_id.report
    row_id_keys = {
        tuple(f["path"][0]["field"] for f in i["fields"])
        for i in res_row_id.catalog["identities"]
        if i["dataset"] == "items" and i["kind"] == "key"
    }
    assert row_id_keys == {("row_key",), ("alt_code",)}


# ---------------------------------------------------------------------------
# Task 2a & 2b: Multi-DataProduct, unredacted aliases, and DatasetSeries
# ---------------------------------------------------------------------------


def test_multi_product_unredacted_aliases_and_series_roundtrip(tmp_path: Path) -> None:
    """Multi-product (mapping & sequence) and DatasetSeries survive public_view() and DCAT/RDF export."""
    r2_dir = tmp_path / "r2"
    pq_2022, m_2022 = _write_parquet(r2_dir, "orders_2022.parquet", pa.table({"order_id": ["A1"], "amount": [10]}))
    pq_2023, m_2023 = _write_parquet(r2_dir, "orders_2023.parquet", pa.table({"order_id": ["B1"], "amount": [20]}))
    pq_sum, m_sum = _write_parquet(r2_dir, "order_summary.parquet", pa.table({"year": ["2023"], "total": [20]}))

    c_2022 = _odcs_contract("urn:test:odcs:orders-2022", "orders_2022", [
        {"name": "order_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "amount", "logicalType": "integer", "physicalType": "int64", "required": True},
    ])
    c_2023 = _odcs_contract("urn:test:odcs:orders-2023", "orders_2023", [
        {"name": "order_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "amount", "logicalType": "integer", "physicalType": "int64", "required": True},
    ])
    c_sum = _odcs_contract("urn:test:odcs:order-summary", "order_summary", [
        {"name": "year", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "total", "logicalType": "integer", "physicalType": "int64", "required": True},
    ])

    prod_core = {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:core-orders",
        "version": "1.0.0",
        "name": "Core Orders",
        "status": "active",
        "description": {"purpose": "Annual order ledger editions."},
        "outputPorts": [
            {"name": "orders_2022", "version": "1.0.0", "contractId": "urn:test:odcs:orders-2022"},
            {"name": "orders_2023", "version": "1.0.0", "contractId": "urn:test:odcs:orders-2023"},
        ],
    }
    prod_analytics = {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:orders-analytics",
        "version": "1.0.0",
        "name": "2023 Analytics",
        "status": "active",
        "description": {"purpose": "Aggregated order summaries."},
        "inputPorts": [
            {"name": "orders_2023", "version": "1.0.0", "contractId": "urn:test:odcs:orders-2023"},
        ],
        "outputPorts": [
            {"name": "order_summary", "version": "1.0.0", "contractId": "urn:test:odcs:order-summary"},
        ],
    }

    tables = [
        ExternalTableSpec("orders_2022", c_2022, (ExternalParquetObjectSpec("orders_2022", **m_2022),), role="source_record", layer="source"),
        ExternalTableSpec("orders_2023", c_2023, (ExternalParquetObjectSpec("orders_2023", **m_2023),), role="source_record", layer="source"),
        ExternalTableSpec("order_summary", c_sum, (ExternalParquetObjectSpec("order_summary", **m_sum),), role="application", layer="answers"),
    ]
    local_map = {
        "orders_2022.parquet": pq_2022,
        "orders_2023.parquet": pq_2023,
        "order_summary.parquet": pq_sum,
    }
    # Deliberately unsorted members using raw table_names to verify normalization + edition sorting.
    series_decl = [
        {
            "id": "urn:test:series:annual-orders",
            "title": "Annual Orders Series",
            "members": [
                {"dataset": "orders_2023", "edition": "2023"},
                {"dataset": "orders_2022", "edition": "2022"},
            ],
        }
    ]

    # 1. Single-product default mode unredacts alias "product"
    single_bundle = build_external_generation_bundle(
        tables=tables,
        dataset="single-orders",
        destination=_dest(),
        output_dir=tmp_path / "single",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        local_parquet_paths=local_map,
        synthesize_iceberg=False,
    )
    single_cat = json.loads((single_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert len(single_cat["products"]) == 1
    assert single_cat["products"][0]["alias"] == "product"
    assert all(p["product"] == "product" for p in single_cat["products"][0]["ports"])

    # 2. Multi-product mapping mode + DatasetSeries
    bundle_map = build_external_generation_bundle(
        tables=tables,
        dataset="multi-orders",
        catalog_id="urn:test:catalog:multi-orders",
        project_id="urn:test:project:multi-orders",
        destination=_dest(),
        output_dir=tmp_path / "multi_map",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        products={"core_orders": prod_core, "orders-analytics": prod_analytics},
        series=series_decl,
        local_parquet_paths=local_map,
        synthesize_iceberg=False,
    )
    loaded = load_catalog_artifacts(bundle_map.catalog_dir, expected_lock_sha256=bundle_map.lock_sha256, audience="public")
    assert loaded.report["decision"] == "passed"
    cat = loaded.catalog
    assert validate_document(cat, "catalog") == []

    # Both products preserved & unredacted
    prods_by_alias = {p["alias"]: p for p in cat["products"]}
    assert set(prods_by_alias) == {"core-orders", "orders-analytics"}
    assert prods_by_alias["core-orders"]["id"] == "urn:test:product:core-orders"
    assert prods_by_alias["orders-analytics"]["id"] == "urn:test:product:orders-analytics"
    assert {(p["direction"], p["dataset"]) for p in prods_by_alias["orders-analytics"]["ports"]} == {
        ("input", "orders-2023"),
        ("output", "order-summary"),
    }

    # DatasetSeries preserved on top-level catalog AND per-dataset records
    assert cat["series"] == [
        {
            "id": "urn:test:series:annual-orders",
            "title": "Annual Orders Series",
            "members": [
                {"dataset": "orders-2022", "edition": "2022"},
                {"dataset": "orders-2023", "edition": "2023"},
            ],
        }
    ]
    ds_by_alias = {d["alias"]: d for d in cat["datasets"]}
    assert ds_by_alias["orders-2022"]["series"] == {"id": "urn:test:series:annual-orders", "edition": "2022", "title": "Annual Orders Series"}
    assert ds_by_alias["orders-2023"]["series"] == {"id": "urn:test:series:annual-orders", "edition": "2023", "title": "Annual Orders Series"}
    assert "series" not in ds_by_alias["order-summary"]

    # RDF graph and DCAT exports contain DCAT 3 DatasetSeries triples
    dcat_ns = rdflib.Namespace("http://www.w3.org/ns/dcat#")
    graph = rdflib.Graph().parse(data=loaded.artifacts["discovery.graph.jsonld"].decode("utf-8"), format="json-ld")
    series_uri = rdflib.URIRef("urn:test:series:annual-orders")
    ds22_uri = rdflib.URIRef("urn:ddk:dataset:orders-2022")
    ds23_uri = rdflib.URIRef("urn:ddk:dataset:orders-2023")
    assert (series_uri, rdflib.RDF.type, dcat_ns.DatasetSeries) in graph
    assert graph.value(series_uri, dcat_ns.first) == ds22_uri
    assert graph.value(series_uri, dcat_ns.last) == ds23_uri
    assert graph.value(ds22_uri, dcat_ns.inSeries) == series_uri
    assert graph.value(ds23_uri, dcat_ns.inSeries) == series_uri
    assert graph.value(ds23_uri, dcat_ns.prev) == ds22_uri
    assert graph.value(ds23_uri, dcat_ns.previousVersion) == ds22_uri

    # 3. Multi-product sequence mode (auto-derived alias from name and id suffix fallback when name starts with digit)
    # Produces the exact same release_id, catalog_sha256, and lock_sha256 as the mapping form AND
    # is invariant to series member order and dataset ref spellings (table_name vs alias vs dataset_id)!
    reordered_series = [
        {
            "id": "urn:test:series:annual-orders",
            "title": "Annual Orders Series",
            "members": [
                {"dataset": "urn:ddk:dataset:orders-2022", "edition": "2022"},
                {"dataset": "orders-2023", "edition": "2023"},
            ],
        }
    ]
    bundle_seq = build_external_generation_bundle(
        tables=tables,
        dataset="multi-orders",
        catalog_id="urn:test:catalog:multi-orders",
        project_id="urn:test:project:multi-orders",
        destination=_dest(),
        output_dir=tmp_path / "multi_seq",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        products=[prod_analytics, {"alias": "core-orders", "product": prod_core}],
        series=reordered_series,
        local_parquet_paths=local_map,
        synthesize_iceberg=False,
    )
    assert bundle_seq.release_id == bundle_map.release_id
    assert bundle_seq.catalog_sha256 == bundle_map.catalog_sha256
    assert bundle_seq.lock_sha256 == bundle_map.lock_sha256
    seq_cat = json.loads((bundle_seq.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert {p["alias"] for p in seq_cat["products"]} == {"core-orders", "orders-analytics"}

    # 4. Per-table ExternalTableSpec.series AND ODCS customProperties series also survive public_view()
    odcs_annotated_c = _odcs_contract(
        "urn:test:odcs:orders-2023",
        "orders_2023",
        c_2023["schema"][0]["properties"],
        custom_properties=[{
            "vendor": "ddk",
            "property": "series",
            "value": {"id": "urn:test:series:odcs-orders", "edition": "2023", "title": "ODCS Orders"},
        }],
    )
    bundle_per_table_series = build_external_generation_bundle(
        tables=[
            ExternalTableSpec(
                "orders_2022",
                c_2022,
                (ExternalParquetObjectSpec("orders_2022", **m_2022),),
                series={"id": "urn:test:series:odcs-orders", "edition": "2022", "title": "ODCS Orders"},
            ),
            ExternalTableSpec("orders_2023", odcs_annotated_c, (ExternalParquetObjectSpec("orders_2023", **m_2023),)),
        ],
        dataset="table-series",
        destination=_dest(),
        output_dir=tmp_path / "table_series",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        local_parquet_paths={"orders_2022.parquet": pq_2022, "orders_2023.parquet": pq_2023},
        synthesize_iceberg=False,
    )
    ts_cat = json.loads((bundle_per_table_series.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert ts_cat["series"] == [{
        "id": "urn:test:series:odcs-orders",
        "title": "ODCS Orders",
        "members": [
            {"dataset": "orders-2022", "edition": "2022"},
            {"dataset": "orders-2023", "edition": "2023"},
        ],
    }]


def test_multi_product_and_series_refusals(tmp_path: Path) -> None:
    """Invalid multi-product and series inputs fail closed with clear CatalogError codes."""
    r2_dir = tmp_path / "r2"
    pq_a, m_a = _write_parquet(r2_dir, "alpha.parquet", pa.table({"id": ["1"]}))
    c_a = _odcs_contract("urn:test:odcs:alpha", "alpha", [
        {"name": "id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
    ])
    t_a = ExternalTableSpec("alpha", c_a, (ExternalParquetObjectSpec("alpha", **m_a),))
    prod_a = {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:a",
        "version": "1.0.0",
        "name": "a",
        "status": "active",
        "outputPorts": [{"name": "alpha", "version": "1.0.0", "contractId": "urn:test:odcs:alpha"}],
    }
    base_kwargs = {
        "tables": [t_a],
        "dataset": "refusals",
        "destination": _dest(),
        "audience": "public",
        "observed_at": "2026-12-20T00:00:00Z",
        "local_parquet_paths": {"alpha.parquet": pq_a},
        "synthesize_iceberg": False,
    }

    # Both product and products specified
    with pytest.raises(CatalogError, match="not both"):
        build_external_generation_bundle(**base_kwargs, output_dir=tmp_path / "b1", product=prod_a, products={"a": prod_a})

    # Empty products, non-mapping/non-seq, duplicate alias, alias collision with dataset
    for idx, bad_products in enumerate((
        {},
        [],
        "not-products",
        {"prod_a": prod_a, "prod-a": prod_a},
        {"alpha": prod_a},
        {"a": {"apiVersion": "v1.1.0", "kind": "DataProduct"}},
    )):
        with pytest.raises(CatalogError):
            build_external_generation_bundle(**base_kwargs, output_dir=tmp_path / f"bp_{idx}", products=bad_products)

    # Descriptor declaring both product and products
    with pytest.raises(CatalogError, match="both 'product' and 'products'"):
        normalize_external_generation_descriptor({
            "tables": [{"table_name": "alpha", "contract": c_a, "members": [m_a]}],
            "product": prod_a,
            "products": {"a": prod_a},
        })

    # Series referencing unknown dataset -> CATALOG-SERIES-CONFLICT
    with pytest.raises(CatalogError, match="CATALOG-SERIES-CONFLICT"):
        build_external_generation_bundle(
            **base_kwargs,
            output_dir=tmp_path / "bs_unknown",
            series=[{"id": "urn:test:series:bad", "members": [{"dataset": "ghost", "edition": "2024"}]}],
        )

    # Series with tied editions -> CATALOG-SERIES-ORDER-AMBIGUOUS, contradictory formats -> CATALOG-SERIES-CONFLICT
    pq_b, m_b = _write_parquet(r2_dir, "beta.parquet", pa.table({"id": ["2"]}))
    c_b = _odcs_contract("urn:test:odcs:beta", "beta", [
        {"name": "id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
    ])
    t_b = ExternalTableSpec("beta", c_b, (ExternalParquetObjectSpec("beta", **m_b),))
    two_table_kwargs = {
        **base_kwargs,
        "tables": [t_a, t_b],
        "local_parquet_paths": {"alpha.parquet": pq_a, "beta.parquet": pq_b},
    }
    with pytest.raises(CatalogError, match="CATALOG-SERIES-ORDER-AMBIGUOUS"):
        build_external_generation_bundle(
            **two_table_kwargs,
            output_dir=tmp_path / "bs_tied",
            series=[{
                "id": "urn:test:series:tied",
                "members": [
                    {"dataset": "alpha", "edition": "2024"},
                    {"dataset": "beta", "edition": "2024"},
                ],
            }],
        )
    with pytest.raises(CatalogError, match="CATALOG-SERIES-CONFLICT"):
        build_external_generation_bundle(
            **two_table_kwargs,
            output_dir=tmp_path / "bs_mixed_fmt",
            series=[{
                "id": "urn:test:series:mixed",
                "members": [
                    {"dataset": "alpha", "edition": "2024"},
                    {"dataset": "beta", "edition": "2024-2025"},
                ],
            }],
        )

    # Series with malformed structure -> CATALOG-PUBLICATION
    for idx, bad_series in enumerate((
        "not-a-list",
        [{"id": "", "members": [{"dataset": "alpha", "edition": "2024"}]}],
        [{"id": "urn:test:series:empty", "members": []}],
    )):
        with pytest.raises(CatalogError):
            build_external_generation_bundle(**base_kwargs, output_dir=tmp_path / f"bs_{idx}", series=bad_series)


# ---------------------------------------------------------------------------
# Task 3: urn:ddk:publisher:discovery post-mutation sourceSha256 rebinding
# ---------------------------------------------------------------------------


def test_publisher_discovery_rebinds_source_sha256_after_contract_mutations(tmp_path: Path) -> None:
    """Staged ODCS mutations (layer, row_meaning, concept links) must rebind all discovery DatasetTargets."""
    r2_dir = tmp_path / "r2"
    pq_bills, m_bills = _write_parquet(r2_dir, "bills.parquet", pa.table({"bill_id": ["HR-1"], "title": ["Act"]}))
    pq_votes, m_votes = _write_parquet(r2_dir, "votes.parquet", pa.table({"vote_id": ["V-1"], "bill_id": ["HR-1"]}))

    bills_contract = _odcs_contract("urn:test:odcs:bills", "bills_raw", [
        {
            "name": "bill_id",
            "logicalType": "string",
            "physicalType": "string",
            "primaryKey": True,
            "primaryKeyPosition": 1,
            "required": True,
            "customProperties": [
                {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:bill-id"},
                {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
            ],
        },
        {"name": "title", "logicalType": "string", "physicalType": "string"},
    ])
    votes_contract = _odcs_contract("urn:test:odcs:votes", "votes_raw", [
        {"name": "vote_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {
            "name": "bill_id",
            "logicalType": "string",
            "physicalType": "string",
            "customProperties": [
                {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:bill-id"},
                {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
            ],
        },
    ])

    # Compute pre-mutation disk SHA-256 (which WILL differ from the staged contract after layer + row_meaning + concept-link mutations!)
    pre_mutation_bills_sha = hashlib.sha256((json_dumps(bills_contract) + "\n").encode("utf-8")).hexdigest()
    pre_mutation_votes_sha = hashlib.sha256((json_dumps(votes_contract) + "\n").encode("utf-8")).hexdigest()

    disc = {
        "schemaVersion": 1,
        "records": [
            {
                "target": {
                    "kind": "dataset",
                    "datasetId": "urn:ddk:dataset:bills",
                    "definition": {
                        "contractId": "urn:test:odcs:bills",
                        "version": "1.0.0",
                        "object": "bills_raw",
                        "sourceSha256": pre_mutation_bills_sha,
                    },
                },
                "terms": [{"label": "Public domain", "scope": "data"}],
                "reuse": [
                    {
                        "label": "Related votes",
                        "purpose": "Follow roll call votes for bills.",
                        "target": {
                            "kind": "dataset",
                            "datasetId": "urn:ddk:dataset:votes",
                            "definition": {
                                "contractId": "urn:test:odcs:votes",
                                "version": "1.0.0",
                                "object": "votes_raw",
                                "sourceSha256": pre_mutation_votes_sha,
                            },
                        },
                    },
                ],
            },
            {
                # Alias-keyed shorthand target (no pre-computed definition)
                "target": {"kind": "dataset", "alias": "votes"},
                "terms": [{"label": "Public domain", "scope": "data"}],
            },
        ],
        "guides": [
            {
                "id": "bills-guide",
                "title": "Working with Bills and Votes",
                "question": "How do bills link to votes?",
                "summary": "Join bills and votes on bill_id.",
                "author": {"name": "Editorial Team"},
                "reviewedOn": "2026-12-20",
                "links": [
                    {
                        "label": "Bills table",
                        "purpose": "Primary legislative bills.",
                        "target": {
                            "kind": "dataset",
                            "datasetId": "urn:ddk:dataset:bills",
                            "definition": {
                                "contractId": "urn:test:odcs:bills",
                                "version": "1.0.0",
                                "object": "bills_raw",
                                "sourceSha256": pre_mutation_bills_sha,
                            },
                        },
                    },
                    {
                        "label": "Congress.gov",
                        "purpose": "Upstream official site.",
                        "target": {"kind": "external", "url": "https://www.congress.gov"},
                    },
                ],
                "evidence": [{"label": "Official source", "url": "https://www.congress.gov"}],
            }
        ],
    }

    bundle = build_external_generation_bundle(
        tables=[
            ExternalTableSpec("bills", bills_contract, (ExternalParquetObjectSpec("bills", **m_bills),), layer="extracted", row_meaning="One legislative bill."),
            ExternalTableSpec("votes", votes_contract, (ExternalParquetObjectSpec("votes", **m_votes),), layer="linked", row_meaning="One roll call vote."),
        ],
        dataset="congress-disc",
        destination=_dest(),
        output_dir=tmp_path / "disc_cat",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        extensions={PUBLISHER_DISCOVERY_EXT: disc},
        local_parquet_paths={"bills.parquet": pq_bills, "votes.parquet": pq_votes},
        synthesize_iceberg=False,
    )

    loaded = load_catalog_artifacts(bundle.catalog_dir, expected_lock_sha256=bundle.lock_sha256, audience="public")
    assert loaded.report["decision"] == "passed"
    ds_by_alias = {d["alias"]: d for d in loaded.catalog["datasets"]}

    # Prove staged contracts actually mutated relative to pre-mutation disk JSON!
    assert ds_by_alias["bills"]["definition"]["source"]["sha256"] != pre_mutation_bills_sha
    assert ds_by_alias["votes"]["definition"]["source"]["sha256"] != pre_mutation_votes_sha

    proj_exts = loaded.catalog["extensions"]["urn:ddk:catalog:assembly"]["projectExtensions"]
    emitted = [r["extensions"][PUBLISHER_DISCOVERY_EXT] for r in proj_exts if PUBLISHER_DISCOVERY_EXT in r["extensions"]]
    assert len(emitted) == 1
    out_disc = emitted[0]

    # Every dataset target (records, reuse links, guide links) passes exactDefinition()!
    assert _exact_definition_matches(ds_by_alias["bills"], out_disc["records"][0]["target"])
    assert _exact_definition_matches(ds_by_alias["votes"], out_disc["records"][0]["reuse"][0]["target"])
    assert _exact_definition_matches(ds_by_alias["votes"], out_disc["records"][1]["target"])
    assert _exact_definition_matches(ds_by_alias["bills"], out_disc["guides"][0]["links"][0]["target"])
    assert out_disc["guides"][0]["links"][1]["target"] == {"kind": "external", "url": "https://www.congress.gov"}


def test_publisher_discovery_rebinds_when_schema_id_differs_from_name(tmp_path: Path) -> None:
    """When ODCS schema object id != name, public_view unredacts schema.id and discovery rebinds object to schema.id."""
    r2_dir = tmp_path / "r2"
    pq_bills, m_bills = _write_parquet(r2_dir, "bills.parquet", pa.table({"bill_id": ["HR-9"]}))
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:odcs:bills-id-name",
        "version": "1.0.0",
        "name": "bills_contract",
        "status": "active",
        "schema": [
            {
                "id": "bills_schema_id",
                "name": "bills_raw_name",
                "logicalType": "object",
                "properties": [
                    {"name": "bill_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
                ],
            }
        ],
    }
    stale_sha = hashlib.sha256((json_dumps(contract) + "\n").encode("utf-8")).hexdigest()
    disc = {
        "schemaVersion": 1,
        "records": [
            {
                "target": {
                    "kind": "dataset",
                    "datasetId": "urn:ddk:dataset:bills",
                    "definition": {
                        "contractId": "urn:test:odcs:bills-id-name",
                        "version": "1.0.0",
                        "object": "bills_schema_id",
                        "sourceSha256": stale_sha,
                    },
                },
                "terms": [{"label": "Public domain", "scope": "data"}],
            }
        ],
    }
    bundle = build_external_generation_bundle(
        tables=[
            ExternalTableSpec(
                "bills",
                contract,
                (ExternalParquetObjectSpec("bills", **m_bills),),
                contract_object="bills_raw_name",
                layer="extracted",
                row_meaning="One bill row.",
            ),
        ],
        dataset="id-differs-name",
        destination=_dest(),
        output_dir=tmp_path / "out",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        extensions={PUBLISHER_DISCOVERY_EXT: disc},
        local_parquet_paths={"bills.parquet": pq_bills},
        synthesize_iceberg=False,
    )
    loaded = load_catalog_artifacts(bundle.catalog_dir, expected_lock_sha256=bundle.lock_sha256, audience="public")
    ds = loaded.catalog["datasets"][0]
    assert ds["definition"]["object"] == "bills_schema_id"
    assert ds["definition"]["source"]["sha256"] != stale_sha
    proj_exts = loaded.catalog["extensions"]["urn:ddk:catalog:assembly"]["projectExtensions"]
    out_disc = next(r["extensions"][PUBLISHER_DISCOVERY_EXT] for r in proj_exts if PUBLISHER_DISCOVERY_EXT in r["extensions"])
    assert _exact_definition_matches(ds, out_disc["records"][0]["target"])


def test_publisher_discovery_refuses_unknown_dataset_or_mismatched_definition(tmp_path: Path) -> None:
    """Discovery records or guide links targeting unknown datasets or wrong contract/object fail explicitly."""
    r2_dir = tmp_path / "r2"
    pq_a, m_a = _write_parquet(r2_dir, "a.parquet", pa.table({"id": ["1"]}))
    pq_b, m_b = _write_parquet(r2_dir, "b.parquet", pa.table({"id": ["2"]}))
    c_a = _odcs_contract("urn:test:odcs:a", "a_obj", [
        {"name": "id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
    ])
    c_b = _odcs_contract("urn:test:odcs:b", "b_obj", [
        {"name": "id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
    ])
    t_a = ExternalTableSpec("a", c_a, (ExternalParquetObjectSpec("a", **m_a),))
    t_b = ExternalTableSpec("b", c_b, (ExternalParquetObjectSpec("b", **m_b),))
    base_kwargs = {
        "tables": [t_a, t_b],
        "dataset": "disc-err",
        "destination": _dest(),
        "audience": "public",
        "observed_at": "2026-12-20T00:00:00Z",
        "local_parquet_paths": {"a.parquet": pq_a, "b.parquet": pq_b},
        "synthesize_iceberg": False,
    }

    bad_discs = [
        (
            "unknown dataset",
            {"schemaVersion": 1, "records": [{"target": {"kind": "dataset", "datasetId": "urn:ddk:dataset:missing"}}]},
        ),
        (
            "unknown dataset",
            {
                "schemaVersion": 1,
                "guides": [{
                    "id": "g1",
                    "title": "Guide",
                    "question": "Q?",
                    "summary": "S",
                    "author": {"name": "A"},
                    "reviewedOn": "2026-12-20",
                    "links": [{"label": "Missing", "purpose": "P", "target": {"kind": "dataset", "alias": "ghost"}}],
                    "evidence": [{"label": "E", "url": "https://example.org"}],
                }],
            },
        ),
        (
            "disagrees with staged dataset",
            {
                "schemaVersion": 1,
                "records": [{
                    "target": {
                        "kind": "dataset",
                        "datasetId": "urn:ddk:dataset:a",
                        "definition": {"contractId": "urn:test:odcs:WRONG", "version": "1.0.0", "object": "a_obj", "sourceSha256": "0" * 64},
                    },
                }],
            },
        ),
        (
            "requires a non-empty datasetId",
            {"schemaVersion": 1, "records": [{"target": {"kind": "version", "versionId": "urn:v1"}}]},
        ),
        (
            "requires a non-empty datasetId",
            {"schemaVersion": 1, "records": [{"target": {"kind": "representation", "versionId": "urn:v1", "representationId": "urn:r1"}}]},
        ),
        (
            "conflicting dataset references",
            {"schemaVersion": 1, "records": [{"target": {"kind": "dataset", "datasetId": "urn:ddk:dataset:a", "alias": "b"}}]},
        ),
        (
            "conflicting dataset references",
            {"schemaVersion": 1, "records": [{"target": {"kind": "version", "datasetId": "urn:ddk:dataset:a", "dataset": "b", "versionId": "urn:v1"}}]},
        ),
        (
            "must be an object",
            {"schemaVersion": 1, "records": ["not-a-record"]},
        ),
        (
            "must be an object",
            {"schemaVersion": 1, "records": [{"target": "not-a-target"}]},
        ),
        (
            "must be an object",
            {"schemaVersion": 1, "guides": ["not-a-guide"]},
        ),
        (
            "schemaVersion=1",
            {"schemaVersion": True, "records": []},
        ),
    ]
    for idx, (pattern, bad_disc) in enumerate(bad_discs):
        with pytest.raises(CatalogError, match=pattern):
            build_external_generation_bundle(
                **base_kwargs,
                output_dir=tmp_path / f"bad_{idx}",
                extensions={PUBLISHER_DISCOVERY_EXT: bad_disc},
            )


# ---------------------------------------------------------------------------
# Task 4 & Task 5 & Full CLI End-to-End Round-Trip
# ---------------------------------------------------------------------------


def test_full_round_trip_cli_multi_product_series_o804_discovery_ontology_and_mcp(tmp_path: Path) -> None:
    """Full end-to-end round-trip across CLI publish-external, public_view, RDF, federation_ontology, and MCP catalog_browse."""
    r2_dir = tmp_path / "r2"
    storage = LocalFilesystemStorageAdapter(r2_dir)

    pq_raw, m_raw = _write_parquet(r2_dir, "stack_a/raw_2023.parquet", pa.table({"org_pk": ["O1"], "ein": ["12-3456789"], "name": ["Acme"]}))
    pq_raw24, m_raw24 = _write_parquet(r2_dir, "stack_a/raw_2024.parquet", pa.table({"org_pk": ["O1"], "ein": ["12-3456789"], "name": ["Acme Inc"]}))
    pq_ext, m_ext = _write_parquet(r2_dir, "stack_a/extracted_filings.parquet", pa.table({"filing_id": ["F1"], "org_pk": ["O1"], "ein": ["12-3456789"]}))
    pq_peer, m_peer = _write_parquet(r2_dir, "stack_b/awards.parquet", pa.table({"award_id": ["AW1"], "ein": ["12-3456789"]}))

    ein_concept = [
        {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:ein"},
        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
    ]
    c_raw23 = _odcs_contract("urn:test:odcs:orgs-2023", "orgs_2023", [
        {"name": "org_pk", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True, "customProperties": ein_concept},
        {"name": "name", "logicalType": "string", "physicalType": "string"},
    ])
    c_raw24 = _odcs_contract("urn:test:odcs:orgs-2024", "orgs_2024", [
        {"name": "org_pk", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True, "customProperties": ein_concept},
        {"name": "name", "logicalType": "string", "physicalType": "string"},
    ])
    c_ext = _odcs_contract("urn:test:odcs:extracted-filings", "extracted_filings", [
        {"name": "filing_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "org_pk", "logicalType": "string", "physicalType": "string", "required": True},
        {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True, "customProperties": ein_concept},
    ])
    c_peer = _odcs_contract("urn:test:odcs:awards", "awards", [
        {"name": "award_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
        {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True, "customProperties": ein_concept},
    ])

    stale_sha = hashlib.sha256((json_dumps(c_raw24) + "\n").encode("utf-8")).hexdigest()
    descriptor = {
        "dataset": "civic-stack",
        "catalog_id": "urn:test:catalog:civic-stack",
        "project_id": "urn:test:project:civic-stack",
        "version": "1.0.0",
        "base_url": BASE_URL,
        "observed_at": "2026-12-20T00:00:00Z",
        "products": {
            "registry_core": {
                "apiVersion": "v1.1.0",
                "kind": "DataProduct",
                "id": "urn:test:product:registry-core",
                "version": "1.0.0",
                "name": "Registry Core",
                "status": "active",
                "description": {"purpose": "Official organization registry editions."},
                "outputPorts": [
                    {"name": "orgs_2023", "version": "1.0.0", "contractId": "urn:test:odcs:orgs-2023"},
                    {"name": "orgs_2024", "version": "1.0.0", "contractId": "urn:test:odcs:orgs-2024"},
                ],
            },
            "filings_analytics": {
                "apiVersion": "v1.1.0",
                "kind": "DataProduct",
                "id": "urn:test:product:filings-analytics",
                "version": "1.0.0",
                "name": "Filings Analytics",
                "status": "active",
                "description": {"purpose": "Extracted filings linked to organizations."},
                "inputPorts": [
                    {"name": "orgs_2024", "version": "1.0.0", "contractId": "urn:test:odcs:orgs-2024"},
                ],
                "outputPorts": [
                    {"name": "extracted_filings", "version": "1.0.0", "contractId": "urn:test:odcs:extracted-filings"},
                ],
            },
        },
        "series": [
            {
                "id": "urn:test:series:orgs-annual",
                "title": "Annual Organizations Registry",
                "members": [
                    {"dataset": "orgs_2024", "edition": "2024"},
                    {"dataset": "orgs_2023", "edition": "2023"},
                ],
            }
        ],
        "identities": [
            {
                "dataset": "orgs_2024",
                "kind": "key",
                "scope": "dataset_version",
                "meaning": "Alternate EIN key on 2024 organizations.",
                "fields": [{"path": [{"field": "ein"}], "virtual": False, "physicalType": "string"}],
            }
        ],
        "relationships": [
            {
                "id": "urn:test:rel:filings-to-orgs-pk",
                "source": {"dataset": "extracted-filings", "paths": [[{"field": "org_pk"}]]},
                "target": {"dataset": "orgs-2024", "paths": [[{"field": "org_pk"}]]},
                "match": "equal",
                "cardinality": "many_to_one",
                "scope": "same_release",
                "resolution": "required",
                "meaning": "Filing links to 2024 org ODCS PK.",
                "nulls": "skip",
            },
            {
                "id": "urn:test:rel:filings-to-orgs-ein",
                "source": {"dataset": "extracted-filings", "paths": [[{"field": "ein"}]]},
                "target": {"dataset": "orgs-2024", "paths": [[{"field": "ein"}]]},
                "match": "equal",
                "cardinality": "many_to_one",
                "scope": "same_release",
                "resolution": "unresolved_allowed",
                "meaning": "Filing links to 2024 org alternate EIN.",
                "nulls": "skip",
            },
        ],
        "extensions": {
            PUBLISHER_DISCOVERY_EXT: {
                "schemaVersion": 1,
                "records": [
                    {
                        "target": {
                            "kind": "dataset",
                            "datasetId": "urn:ddk:dataset:orgs-2024",
                            "definition": {
                                "contractId": "urn:test:odcs:orgs-2024",
                                "version": "1.0.0",
                                "object": "orgs_2024",
                                "sourceSha256": stale_sha,
                            },
                        },
                        "terms": [{"label": "Public domain", "scope": "data"}],
                    }
                ],
            }
        },
        "tables": [
            {"table_name": "orgs_2023", "contract": c_raw23, "members": [m_raw], "role": "source_record", "layer": "source", "row_meaning": "2023 org row."},
            {"table_name": "orgs_2024", "contract": c_raw24, "members": [m_raw24], "role": "source_record", "layer": "source", "row_meaning": "2024 org row."},
            {"table_name": "extracted_filings", "contract": c_ext, "members": [m_ext], "role": "derived", "layer": "extracted", "row_meaning": "Extracted filing row."},
        ],
    }

    desc_path = tmp_path / "civic_descriptor.json"
    desc_path.write_text(json_dumps(descriptor), encoding="utf-8")
    cat_a_dir = tmp_path / "cat_a"
    rc = ddk_cli_main([
        "publish-external",
        str(desc_path),
        "-o", str(cat_a_dir),
        "--owned-prefix", "s3://test-bucket/stack_a",
        "--public-base-url", BASE_URL,
        "--storage-root", str(r2_dir),
        "--format", "json",
    ])
    assert rc == 0

    lock_a = hashlib.sha256((cat_a_dir / "catalog.lock.json").read_bytes()).hexdigest()
    loaded_a = load_catalog_artifacts(cat_a_dir, expected_lock_sha256=lock_a, audience="public")
    cat_a = loaded_a.catalog

    # Verify Tasks 1, 2a, 2b, 3 together on CLI output
    assert {p["alias"] for p in cat_a["products"]} == {"registry-core", "filings-analytics"}
    assert cat_a["series"][0]["id"] == "urn:test:series:orgs-annual"
    assert [m["dataset"] for m in cat_a["series"][0]["members"]] == ["orgs-2023", "orgs-2024"]
    orgs24_keys = {
        tuple(f["path"][0]["field"] for f in i["fields"])
        for i in cat_a["identities"]
        if i["dataset"] == "orgs-2024" and i["kind"] == "key"
    }
    assert orgs24_keys == {("org_pk",), ("ein",)}
    ds_a_by_alias = {d["alias"]: d for d in cat_a["datasets"]}
    disc_a = cat_a["extensions"]["urn:ddk:catalog:assembly"]["projectExtensions"][0]["extensions"][PUBLISHER_DISCOVERY_EXT]
    assert ds_a_by_alias["orgs-2024"]["definition"]["source"]["sha256"] != stale_sha
    assert _exact_definition_matches(ds_a_by_alias["orgs-2024"], disc_a["records"][0]["target"])

    # Verify Task 4: federation_ontology.py lockstep with multi-product, layer:<id> tags, and DatasetSeries
    bundle_b = build_external_generation_bundle(
        tables=[ExternalTableSpec("awards", c_peer, (ExternalParquetObjectSpec("awards", **m_peer),), role="application", layer="answers")],
        dataset="awards-stack",
        catalog_id="urn:test:catalog:awards-stack",
        project_id="urn:test:project:awards-stack",
        destination=_dest("stack_b"),
        output_dir=tmp_path / "cat_b",
        audience="public",
        observed_at="2026-12-20T00:00:00Z",
        storage=storage,
        local_parquet_paths={"stack_b/awards.parquet": pq_peer},
        synthesize_iceberg=False,
    )
    fed_profile = {
        "id": "https://fed.example.test/v1/",
        "title": "Test Multi-Product Federation",
        "catalogs": {
            "civic": {
                "id": "urn:test:catalog:civic-stack",
                "title": "Civic Stack",
                "url": f"{BASE_URL}/civic/catalog.ddk.json",
                "current": f"{BASE_URL}/civic/current.json",
                "lockSha256": lock_a,
            },
            "awards": {
                "id": "urn:test:catalog:awards-stack",
                "title": "Awards Stack",
                "url": f"{BASE_URL}/awards/catalog.ddk.json",
                "current": f"{BASE_URL}/awards/current.json",
                "lockSha256": bundle_b.lock_sha256,
            },
        },
        "relationships": [],
    }
    fed_files_1 = build_federation(fed_profile, {"civic": cat_a_dir, "awards": bundle_b.catalog_dir})
    fed_files_2 = build_federation(fed_profile, {"civic": cat_a_dir, "awards": bundle_b.catalog_dir})
    assert fed_files_1 == fed_files_2

    fed_pointer = json.loads(fed_files_1["current.json"])
    fed_manifest = json.loads(fed_files_1[fed_pointer["federation"]["url"].removeprefix("https://fed.example.test/v1/")])
    ont_idx_path = fed_manifest["ontology"]["url"].removeprefix("https://fed.example.test/v1/")
    ont_idx = json.loads(fed_files_1[ont_idx_path])
    assert ont_idx["schema_version"] == INDEX_SCHEMA_VERSION
    assert ont_idx["summary"]["catalogCount"] == 2
    assert ont_idx["summary"]["sharedConceptCount"] == 1
    ein_idx = next(c for c in ont_idx["concepts"] if c["concept"] == "urn:test:concept:ein")
    assert ein_idx["registrationIds"] == ["awards", "civic"]
    shard_ref = ont_idx["shards"][ein_idx["shard"]]
    shard = json.loads(fed_files_1[shard_ref["url"].removeprefix("https://fed.example.test/v1/")])
    assert shard["schema_version"] == SLICE_SCHEMA_VERSION
    ein_occs = {(o["catalogId"], o["dataset"]): o for o in shard["concepts"][0]["occurrences"]}
    assert ein_occs[("civic", "orgs-2023")]["layer"] == "source"
    assert ein_occs[("civic", "orgs-2024")]["layer"] == "source"
    assert ein_occs[("civic", "extracted-filings")]["layer"] == "extracted"
    assert ein_occs[("awards", "awards")]["layer"] == "answers"
    assert dataset_layer(ds_a_by_alias["extracted-filings"]) == "extracted"

    # Direct build_cross_stack_ontology + build_ontology_slices parity check (sorted catalog key order matches build_federation)
    cat_b = json.loads((bundle_b.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    members = {
        "awards": {"id": cat_b["id"], "title": "Awards Stack", "lockSha256": bundle_b.lock_sha256, "catalogSha256": bundle_b.catalog_sha256},
        "civic": {"id": cat_a["id"], "title": "Civic Stack", "lockSha256": lock_a, "catalogSha256": hashlib.sha256((cat_a_dir / "catalog.ddk.json").read_bytes()).hexdigest()},
    }
    ordered_cats = {"awards": cat_b, "civic": cat_a}
    ont_direct = build_cross_stack_ontology(ordered_cats, members, {"nodes": [], "edges": []})
    assert ont_direct["summary"]["sharedConceptCount"] == 1
    slice_files: dict[str, bytes] = {}
    ref = build_ontology_slices(
        ordered_cats,
        members,
        {"nodes": [], "edges": []},
        lambda name, data: (slice_files.__setitem__(name, data) or {"url": f"https://fed.example.test/v1/objects/{hashlib.sha256(data).hexdigest()}/{name}", "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}),
    )
    assert ref["sha256"] == fed_manifest["ontology"]["sha256"]

    # Verify Task 5: Enriched MCP serve_catalog_browse + CatalogMcpServer (without changing mcp-tools.schema.json!)
    browse = serve_catalog_browse(cat_a_dir, expected_lock_sha256=lock_a, audience="public")
    browse_by_alias = {d["alias"]: d for d in browse["datasets"]}
    assert browse_by_alias["orgs-2023"]["layer"] == "source"
    assert browse_by_alias["orgs-2023"]["role"] == "source_record"
    assert browse_by_alias["orgs-2023"]["products"] == ["registry-core"]
    assert browse_by_alias["orgs-2023"]["series"] == {"id": "urn:test:series:orgs-annual", "edition": "2023", "title": "Annual Organizations Registry"}

    # orgs-2024 participates in BOTH registry-core (output) and filings-analytics (input)
    assert browse_by_alias["orgs-2024"]["products"] == ["filings-analytics", "registry-core"]
    assert browse_by_alias["orgs-2024"]["series"]["edition"] == "2024"

    # extracted-filings has layer="extracted", role="derived", products=["filings-analytics"], and NO series key
    assert browse_by_alias["extracted-filings"]["layer"] == "extracted"
    assert browse_by_alias["extracted-filings"]["role"] == "derived"
    assert browse_by_alias["extracted-filings"]["products"] == ["filings-analytics"]
    assert "series" not in browse_by_alias["extracted-filings"]

    # Top-level products and series summaries
    assert {p["alias"] for p in browse["products"]} == {"registry-core", "filings-analytics"}
    assert browse["series"] == [{
        "id": "urn:test:series:orgs-annual",
        "title": "Annual Organizations Registry",
        "members": [{"dataset": "orgs-2023", "edition": "2023"}, {"dataset": "orgs-2024", "edition": "2024"}],
    }]

    # Filtering by dataset narrows products & series cleanly
    browse_ext = serve_catalog_browse(cat_a_dir, expected_lock_sha256=lock_a, audience="public", dataset="extracted-filings")
    assert [d["alias"] for d in browse_ext["datasets"]] == ["extracted-filings"]
    assert [p["alias"] for p in browse_ext["products"]] == ["filings-analytics"]
    assert "series" not in browse_ext

    # Filtering by query matches layer/product/series
    browse_q = serve_catalog_browse(cat_a_dir, expected_lock_sha256=lock_a, audience="public", query="Annual Organizations")
    assert {d["alias"] for d in browse_q["datasets"]} == {"orgs-2023", "orgs-2024"}

    # Catalog without series omits top-level "series" cleanly
    browse_b = serve_catalog_browse(bundle_b.catalog_dir, expected_lock_sha256=bundle_b.lock_sha256, audience="public")
    assert "series" not in browse_b
    assert browse_b["datasets"][0]["layer"] == "answers"
    assert browse_b["datasets"][0]["role"] == "application"
    assert browse_b["datasets"][0]["products"] == ["product"]

    # CatalogMcpServer JSON-RPC parity + inputSchema unchanged
    mcp = CatalogMcpServer(cat_a_dir, expected_lock_sha256=lock_a, audience="public")
    browse_tool = next(t for t in mcp.list_tools() if t["name"] == "catalog_browse")
    assert set(browse_tool["inputSchema"]["properties"]) == {"catalogId", "dataset", "query", "audience"}
    rpc_res = mcp.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "catalog_browse", "arguments": {}}})
    assert rpc_res["result"]["structuredContent"]["datasets"] == browse["datasets"]


def test_serve_catalog_browse_skips_withheld_and_empty_products(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """serve_catalog_browse skips withheld products, drops products with no visible datasets, and strips aliases."""
    from types import SimpleNamespace
    import ddk.catalog_delivery as catalog_delivery_mod

    fake_catalog = {
        "id": "urn:test:catalog:browse-withhold",
        "audience": "public",
        "title": "Browse Withhold Test",
        "datasets": [
            {
                "id": "urn:test:ds:pub",
                "alias": "pub",
                "role": "source_record",
                "definition": {"object": "pub", "contractId": "urn:c:pub", "version": "1.0.0"},
            },
            {
                "id": "urn:test:ds:secret",
                "alias": "secret",
                "disclosure": "withheld",
                "role": "source_record",
                "definition": {"object": "secret", "contractId": "urn:c:secret", "version": "1.0.0"},
            },
        ],
        "products": [
            {
                "alias": " visible-prod ",
                "id": " urn:test:prod:visible ",
                "name": "Visible Product",
                "ports": [{"dataset": "pub", "direction": "output"}],
            },
            {
                "alias": "withheld-prod",
                "id": "urn:test:prod:withheld",
                "disclosure": "withheld",
                "name": "SecretName",
                "ports": [{"dataset": "pub", "direction": "output"}],
            },
            {
                "alias": "empty-prod",
                "id": "urn:test:prod:empty",
                "name": "Only Withheld Datasets",
                "ports": [{"dataset": "secret", "direction": "output"}],
            },
        ],
        "relationships": [],
        "derivations": [],
        "series": [],
        "extensions": {},
    }

    monkeypatch.setattr(
        catalog_delivery_mod,
        "load_catalog_artifacts",
        lambda *_args, **_kwargs: SimpleNamespace(
            catalog=fake_catalog,
            lock={},
            lock_sha256="0" * 64,
            artifacts={"catalog.ddk.json": b"{}"},
        ),
    )

    browse = serve_catalog_browse(tmp_path, expected_lock_sha256="0" * 64, audience="public")
    assert [d["alias"] for d in browse["datasets"]] == ["pub"]
    assert browse["datasets"][0]["products"] == ["visible-prod"]
    assert [p["alias"] for p in browse["products"]] == ["visible-prod"]
    assert browse["products"][0]["id"] == "urn:test:prod:visible"
    assert browse["products"][0]["datasets"] == ["pub"]

    # Withheld product terms must NOT leak through search query matching either
    browse_secret_q = serve_catalog_browse(tmp_path, expected_lock_sha256="0" * 64, audience="public", query="SecretName")
    assert browse_secret_q["datasets"] == []
    assert "products" not in browse_secret_q

