"""Tests for endpoint `when` discriminated relationships across schema, catalog, access, SQL counters, and row actions."""

from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog import assemble_catalog, build_catalog
from ddk.catalog_access import (
    endpoint_matches_row,
    follow_catalog_relationship,
    match_relationship_rows,
    relationship_keys,
)
from ddk.documents import validate_document
from ddk.odcs_sql_counters import compile_relationship_join_metrics_queries
from ddk.row_actions import (
    DiscriminatorMismatchError,
    ParameterDeclaration,
    RowActionContext,
    RowActionDefinition,
    bind_row_action_parameters,
    evaluate_relationship_row_action,
    is_row_action_applicable,
)


def _write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def _codes(report: dict) -> set[str]:
    return {
        diag["code"]
        for check in report.get("checks", ())
        for diag in check.get("diagnostics", ())
    }


def _build_polymorphic_project(
    tmp_path: Path,
    relationships: list[dict],
    *,
    links_extra_props: list[dict] | None = None,
) -> Path:
    _write_json(tmp_path / "links.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:links",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "links",
            "logicalType": "object",
            "properties": [
                {"name": "link_id", "logicalType": "integer", "primaryKey": True, "primaryKeyPosition": 1},
                {"name": "entity_type", "logicalType": "string"},
                {"name": "entity_id", "logicalType": "string", "logicalTypeOptions": {"pattern": "^[A-Za-z0-9-]+$"}},
                {"name": "tier", "logicalType": "integer"},
                {"name": "is_active", "logicalType": "boolean"},
                *(links_extra_props or ()),
            ],
        }],
    })
    _write_json(tmp_path / "bills.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:bills",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "bills",
            "logicalType": "object",
            "properties": [
                {
                    "name": "bill_id",
                    "logicalType": "string",
                    "primaryKey": True,
                    "primaryKeyPosition": 1,
                    "logicalTypeOptions": {"pattern": "^[0-9]+-[a-z]+-[0-9]+$"},
                },
                {"name": "enacted", "logicalType": "boolean"},
            ],
        }],
    })
    _write_json(tmp_path / "dockets.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:dockets",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "dockets",
            "logicalType": "object",
            "properties": [
                {
                    "name": "docket_id",
                    "logicalType": "string",
                    "primaryKey": True,
                    "primaryKeyPosition": 1,
                    "logicalTypeOptions": {"pattern": "^[A-Z]+-[0-9]{4}-[0-9]+$"},
                },
                {"name": "priority_code", "logicalType": "integer"},
            ],
        }],
    })
    _write_json(tmp_path / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:poly",
        "version": "1.0.0",
        "name": "Polymorphic links",
        "status": "active",
        "outputPorts": [
            {"name": "links", "version": "1.0.0", "contractId": "urn:test:contract:links"},
            {"name": "bills", "version": "1.0.0", "contractId": "urn:test:contract:bills"},
            {"name": "dockets", "version": "1.0.0", "contractId": "urn:test:contract:dockets"},
        ],
    })
    proj = tmp_path / "project.ddk.json"
    _write_json(proj, {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:project:poly",
        "version": "1.0.0",
        "artifacts": {
            "links": {"kind": "dataset", "path": "links.odcs.json", "object": "links", "catalogId": "urn:test:dataset:links"},
            "bills": {"kind": "dataset", "path": "bills.odcs.json", "object": "bills", "catalogId": "urn:test:dataset:bills"},
            "dockets": {"kind": "dataset", "path": "dockets.odcs.json", "object": "dockets", "catalogId": "urn:test:dataset:dockets"},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {},
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:catalog:poly",
            "ports": [
                {"product": "product", "direction": "output", "port": "links", "version": "1.0.0", "dataset": "links"},
                {"product": "product", "direction": "output", "port": "bills", "version": "1.0.0", "dataset": "bills"},
                {"product": "product", "direction": "output", "port": "dockets", "version": "1.0.0", "dataset": "dockets"},
            ],
            "relationships": relationships,
        },
    })
    return proj


def test_polymorphic_discriminated_relationships_pass_without_key_format_conflict(tmp_path):
    """A generic string column with `source.when` can join multiple differently-patterned targets cleanly."""
    rels = [
        {
            "id": "urn:test:rel:link-to-bill",
            "source": {
                "dataset": "links",
                "paths": [[{"field": "entity_id"}]],
                "when": {"field": "entity_type", "equals": "bill"},
            },
            "target": {
                "dataset": "bills",
                "paths": [[{"field": "bill_id"}]],
                "when": {"field": "enacted", "equals": True},
            },
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "version_pair",
            "resolution": "unresolved_allowed",
            "nulls": "skip",
            "meaning": "Links referencing enacted bills.",
        },
        {
            "id": "urn:test:rel:link-to-docket",
            "source": {
                "dataset": "links",
                "paths": [[{"field": "entity_id"}]],
                "when": {"field": "entity_type", "equals": "docket"},
            },
            "target": {
                "dataset": "dockets",
                "paths": [[{"field": "docket_id"}]],
                "when": {"field": "priority_code", "equals": 1},
            },
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "version_pair",
            "resolution": "unresolved_allowed",
            "nulls": "skip",
            "meaning": "Links referencing priority-1 dockets.",
        },
    ]
    proj = _build_polymorphic_project(tmp_path, rels)
    res = assemble_catalog(proj)
    assert res.report["decision"] == "passed", res.report
    assert "CATALOG-KEY-FORMAT-CONFLICT" not in _codes(res.report)
    assert not validate_document(res.catalog, "catalog")
    assert res.catalog["relationships"][0]["source"]["when"] == {"field": "entity_type", "equals": "bill"}
    assert res.catalog["relationships"][0]["target"]["when"] == {"field": "enacted", "equals": True}
    assert res.catalog["relationships"][1]["target"]["when"] == {"field": "priority_code", "equals": 1}

    # Without `source.when`, mismatched string patterns still fail with CATALOG-KEY-FORMAT-CONFLICT
    undiscriminated = [{
        **rels[0],
        "id": "urn:test:rel:undiscriminated",
        "source": {"dataset": "links", "paths": [[{"field": "entity_id"}]]},
    }]
    bad_proj = _build_polymorphic_project(tmp_path / "undisc", undiscriminated)
    bad_res = assemble_catalog(bad_proj)
    assert bad_res.report["decision"] == "failed"
    assert "CATALOG-KEY-FORMAT-CONFLICT" in _codes(bad_res.report)


@pytest.mark.parametrize(
    ("when_spec", "expected_code"),
    [
        ({"field": "nonexistent_col", "equals": "bill"}, "CATALOG-KEY-PATH"),
        ({"field": "tier", "equals": True}, "CATALOG-KEY-TYPE"),      # bool rejected on integer field
        ({"field": "is_active", "equals": 1}, "CATALOG-KEY-TYPE"),    # int rejected on boolean field
        ({"field": "entity_type", "equals": 42}, "CATALOG-KEY-TYPE"), # int rejected on string field
        ({"field": "tier", "equals": "one"}, "CATALOG-KEY-TYPE"),     # str rejected on integer field
    ],
)
def test_invalid_when_field_or_type_mismatch_fails_offline(tmp_path, when_spec, expected_code):
    rel = [{
        "id": "urn:test:rel:bad-when",
        "source": {
            "dataset": "links",
            "paths": [[{"field": "entity_id"}]],
            "when": when_spec,
        },
        "target": {
            "dataset": "bills",
            "paths": [[{"field": "bill_id"}]],
        },
        "match": "equal",
        "cardinality": "many_to_one",
        "scope": "version_pair",
        "resolution": "unresolved_allowed",
        "nulls": "skip",
        "meaning": "Invalid discriminator check.",
    }]
    proj = _build_polymorphic_project(tmp_path, rel)
    res = assemble_catalog(proj)
    assert res.report["decision"] == "failed"
    assert expected_code in _codes(res.report)


def test_public_disclosure_withholds_relationship_when_discriminator_column_is_undisclosed(tmp_path):
    rel = [{
        "id": "urn:test:rel:link-to-bill",
        "source": {
            "dataset": "links",
            "paths": [[{"field": "entity_id"}]],
            "when": {"field": "entity_type", "equals": "bill"},
        },
        "target": {"dataset": "bills", "paths": [[{"field": "bill_id"}]]},
        "match": "equal",
        "cardinality": "many_to_one",
        "scope": "version_pair",
        "resolution": "unresolved_allowed",
        "nulls": "skip",
        "meaning": "Discriminated link.",
    }]
    proj = _build_polymorphic_project(tmp_path, rel)
    policy_withholding_when = {
        "identifiers": [
            "urn:test:catalog:poly", "urn:test:project:poly", "urn:test:product:poly",
            "urn:test:dataset:links", "urn:test:dataset:bills", "urn:test:dataset:dockets",
            "urn:test:contract:links", "urn:test:contract:bills", "urn:test:contract:dockets",
            "urn:test:rel:link-to-bill",
        ],
        "aliases": ["links", "bills", "dockets"],
        "descriptions": True,
        "definitionFields": {
            "urn:test:dataset:links": [[{"field": "link_id"}], [{"field": "entity_id"}]],  # entity_type omitted!
            "urn:test:dataset:bills": [[{"field": "bill_id"}]],
            "urn:test:dataset:dockets": [[{"field": "docket_id"}]],
        },
    }
    _write_json(tmp_path / "policy-hide.json", policy_withholding_when)
    res_hidden = assemble_catalog(proj, audience="public", disclosure_policy=tmp_path / "policy-hide.json")
    assert res_hidden.report["decision"] == "passed", res_hidden.report
    assert res_hidden.catalog["relationships"] == []

    policy_disclosing_when = {
        **policy_withholding_when,
        "definitionFields": {
            "urn:test:dataset:links": [[{"field": "link_id"}], [{"field": "entity_id"}], [{"field": "entity_type"}]],
            "urn:test:dataset:bills": [[{"field": "bill_id"}]],
            "urn:test:dataset:dockets": [[{"field": "docket_id"}]],
        },
    }
    _write_json(tmp_path / "policy-show.json", policy_disclosing_when)
    res_shown = assemble_catalog(proj, audience="public", disclosure_policy=tmp_path / "policy-show.json")
    assert res_shown.report["decision"] == "passed"
    assert len(res_shown.catalog["relationships"]) == 1


def test_odcs_sql_counters_and_datafusion_execution_with_source_and_target_when(tmp_path):
    import os
    from ddk.adapters.docspec import DocSpecAdapter
    from ddk.catalog_query import execute_catalog_sql
    from ddk.docspec_recipe_gate import DEFAULT_DOCSPEC_GATE_LIMITS

    rels = [
        {
            "id": "urn:test:rel:bills",
            "source": {
                "dataset": "links",
                "paths": [[{"field": "entity_id"}]],
                "when": {"field": "entity_type", "equals": "bill"},
            },
            "target": {
                "dataset": "bills",
                "paths": [[{"field": "bill_id"}]],
                "when": {"field": "enacted", "equals": True},
            },
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "version_pair",
            "resolution": "unresolved_allowed",
            "nulls": "skip",
            "meaning": "Links to enacted bills.",
        },
        {
            "id": "urn:test:rel:dockets",
            "source": {
                "dataset": "links",
                "paths": [[{"field": "entity_id"}]],
                "when": {"field": "entity_type", "equals": "docket"},
            },
            "target": {
                "dataset": "dockets",
                "paths": [[{"field": "docket_id"}]],
                "when": {"field": "priority_code", "equals": 1},
            },
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "version_pair",
            "resolution": "unresolved_allowed",
            "nulls": "skip",
            "meaning": "Links to priority-1 dockets.",
        },
    ]
    proj = _build_polymorphic_project(tmp_path, rels)
    links_pq = tmp_path / "links.parquet"
    bills_pq = tmp_path / "bills.parquet"
    dockets_pq = tmp_path / "dockets.parquet"
    pq.write_table(pa.table({
        "link_id": [1, 2, 3, 4, 5],
        "entity_type": ["bill", "bill", "bill", "docket", "docket"],
        "entity_id": ["119-hr-1", "119-hr-2", None, "EPA-2026-0001", "EPA-2026-0002"],
        "tier": [1, 1, 1, 1, 1],
        "is_active": [True, True, True, True, True],
    }), links_pq)
    pq.write_table(pa.table({
        "bill_id": ["119-hr-1", "119-hr-2"],
        "enacted": [True, False],
    }), bills_pq)
    pq.write_table(pa.table({
        "docket_id": ["EPA-2026-0001", "EPA-2026-0002"],
        "priority_code": [1, 2],
    }), dockets_pq)

    rec = {"uri": (tmp_path / "metadata.json").as_uri()}
    versions, reps = [], []
    for alias, p in (("links", links_pq), ("bills", bills_pq), ("dockets", dockets_pq)):
        versions.append({
            "id": f"urn:test:version:{alias}", "dataset": alias,
            "reference": {"scheme": "urn:ddk:version:local-file-sha256", "authority": "urn:test:owner",
                          "value": {"location": p.as_uri(), "sha256": sha256(p.read_bytes()).hexdigest()}},
            "retention": "present", "scope": "Test", "record": rec, "sources": [],
        })
        reps.append({
            "id": f"urn:test:rep:{alias}", "version": f"urn:test:version:{alias}",
            "kind": "file", "availability": "available", "location": p.as_uri(),
            "mediaType": "application/vnd.apache.parquet", "byteSize": p.stat().st_size, "rowCount": 2, "record": rec,
        })
    _write_json(tmp_path / "metadata.json", {"versions": versions, "representations": reps})
    cat_dir = tmp_path / "catalog"
    assert build_catalog(proj, metadata=tmp_path / "metadata.json", metadata_adapter="local", output=cat_dir)["decision"] == "passed"
    cat = json.loads((cat_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    lock_sha = sha256((cat_dir / "catalog.lock.json").read_bytes()).hexdigest()

    compiled = compile_relationship_join_metrics_queries(cat, table_schema=None)
    assert len(compiled["relationships"]) == 2
    bills_sql = compiled["relationships"][0]["sql"]
    dockets_sql = compiled["relationships"][1]["sql"]
    assert '"entity_type" = \'bill\'' in bills_sql
    assert '"enacted" = TRUE' in bills_sql
    assert '"entity_type" = \'docket\'' in dockets_sql
    assert '"priority_code" = 1' in dockets_sql

    binary = os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN")
    assert binary, "DDK_DOCSPEC_BINARY is required for DataFusion SQL counter verification"
    adapter = DocSpecAdapter(binary, DEFAULT_DOCSPEC_GATE_LIMITS, evidence_dir=tmp_path / "native", timeout=30)

    # For bills: 3 source rows with entity_type='bill', 2 eligible (non-null), only '119-hr-1' matches enacted=TRUE -> 1 matched, 1 unmatched
    ans_bills = execute_catalog_sql(
        cat_dir, expected_lock_sha256=lock_sha,
        bindings={"links": "urn:test:version:links", "bills": "urn:test:version:bills"},
        sql=bills_sql, adapter=adapter, scratch=tmp_path / "scratch", permitted_roots=(tmp_path,),
    )
    assert ans_bills["status"] == "succeeded", ans_bills
    assert ans_bills["rows"] == [{"source_row_count": 3, "eligible_source_rows": 2, "matched_rows": 1, "unmatched_rows": 1}]

    # For dockets: 2 source rows with entity_type='docket', 2 eligible, only 'EPA-2026-0001' matches priority_code=1 -> 1 matched, 1 unmatched
    ans_dockets = execute_catalog_sql(
        cat_dir, expected_lock_sha256=lock_sha,
        bindings={"links": "urn:test:version:links", "dockets": "urn:test:version:dockets"},
        sql=dockets_sql, adapter=adapter, scratch=tmp_path / "scratch", permitted_roots=(tmp_path,),
    )
    assert ans_dockets["status"] == "succeeded", ans_dockets
    assert ans_dockets["rows"] == [{"source_row_count": 2, "eligible_source_rows": 2, "matched_rows": 1, "unmatched_rows": 1}]


def test_catalog_access_and_row_actions_honor_when_discriminators(tmp_path):
    rel = {
        "id": "urn:test:rel:bills",
        "source": {
            "dataset": "links",
            "paths": [[{"field": "entity_id"}]],
            "when": {"field": "entity_type", "equals": "bill"},
        },
        "target": {
            "dataset": "bills",
            "paths": [[{"field": "bill_id"}]],
            "when": {"field": "enacted", "equals": True},
        },
        "match": "equal",
        "cardinality": "many_to_one",
        "scope": "version_pair",
        "resolution": "unresolved_allowed",
        "nulls": "skip",
        "meaning": "Links to enacted bills.",
    }
    source_rows = [
        {"link_id": 1, "entity_type": "bill", "entity_id": "119-hr-1"},
        {"link_id": 2, "entity_type": "bill", "entity_id": "119-hr-2"},
        {"link_id": 3, "entity_type": "docket", "entity_id": "119-hr-1"},  # Same entity_id, wrong entity_type!
    ]
    target_rows = [
        {"bill_id": "119-hr-1", "enacted": True},
        {"bill_id": "119-hr-2", "enacted": False},
        {"bill_id": "119-hr-3", "enacted": 1},  # int 1 must NOT match bool True!
    ]

    assert endpoint_matches_row({"when": {"field": "enacted", "equals": True}}, {"enacted": True}) is True
    assert endpoint_matches_row({"when": {"field": "enacted", "equals": True}}, {"enacted": 1}) is False
    assert relationship_keys(source_rows[2], rel["source"]) == []
    assert relationship_keys(source_rows[0], rel["source"]) == [(("119-hr-1",), {})]

    matches = match_relationship_rows(rel, source_rows, target_rows, types=("string",))
    assert len(matches) == 1
    assert matches[0]["sourceRow"]["link_id"] == 1
    assert matches[0]["targetRow"]["bill_id"] == "119-hr-1"

    # row_actions evaluation
    out_hit = evaluate_relationship_row_action(rel, source_rows[0], target_rows)
    assert out_hit.status == "singular" and out_hit.records == [{"bill_id": "119-hr-1", "enacted": True}]
    out_target_filtered = evaluate_relationship_row_action(rel, source_rows[1], target_rows)
    assert out_target_filtered.status == "missing"
    out_source_filtered = evaluate_relationship_row_action(rel, source_rows[2], target_rows)
    assert out_source_filtered.status == "missing"

    ctx = RowActionContext(dataset_id="urn:test:dataset:links", version_id="urn:v:1", representation_id="urn:r:1")
    act = RowActionDefinition(
        id="open-bill",
        label="Open Bill",
        kind="inspect_row",
        context=ctx,
        parameters=(ParameterDeclaration(name="entity_id", type="string"),),
        when={"field": "entity_type", "equals": "bill"},
    )
    assert is_row_action_applicable(act, source_rows[0]) is True
    assert is_row_action_applicable(act, source_rows[2]) is False
    assert bind_row_action_parameters(act, source_rows[0]) == {"entity_id": "119-hr-1"}
    with pytest.raises(DiscriminatorMismatchError):
        bind_row_action_parameters(act, source_rows[2])

    # End-to-end follow_catalog_relationship over materialized Parquet catalog
    proj = _build_polymorphic_project(tmp_path, [rel])
    links_pq = tmp_path / "links.parquet"
    bills_pq = tmp_path / "bills.parquet"
    dockets_pq = tmp_path / "dockets.parquet"
    pq.write_table(pa.table({
        "link_id": [1, 2, 3],
        "entity_type": ["bill", "bill", "docket"],
        "entity_id": ["119-hr-1", "119-hr-2", "119-hr-1"],
        "tier": [1, 1, 1],
        "is_active": [True, True, True],
    }), links_pq)
    pq.write_table(pa.table({
        "bill_id": ["119-hr-1", "119-hr-2"],
        "enacted": [True, False],
    }), bills_pq)
    pq.write_table(pa.table({
        "docket_id": ["EPA-2026-0001"],
        "priority_code": [1],
    }), dockets_pq)

    rec = {"uri": (tmp_path / "metadata.json").as_uri()}
    versions, reps = [], []
    for alias, p in (("links", links_pq), ("bills", bills_pq), ("dockets", dockets_pq)):
        sha = sha256(p.read_bytes()).hexdigest()
        versions.append({
            "id": f"urn:test:version:{alias}",
            "dataset": alias,
            "reference": {"scheme": "urn:ddk:version:local-file-sha256", "authority": "urn:test:owner",
                          "value": {"location": p.as_uri(), "sha256": sha}},
            "retention": "present",
            "scope": "Test",
            "record": rec,
            "sources": [],
        })
        reps.append({
            "id": f"urn:test:rep:{alias}",
            "version": f"urn:test:version:{alias}",
            "kind": "file",
            "availability": "available",
            "location": p.as_uri(),
            "mediaType": "application/vnd.apache.parquet",
            "byteSize": p.stat().st_size,
            "rowCount": 2,
            "record": rec,
        })
    _write_json(tmp_path / "metadata.json", {"versions": versions, "representations": reps})
    cat_dir = tmp_path / "catalog"
    rep_out = build_catalog(proj, metadata=tmp_path / "metadata.json", metadata_adapter="local", output=cat_dir)
    assert rep_out["decision"] == "passed", rep_out
    lock_sha = sha256((cat_dir / "catalog.lock.json").read_bytes()).hexdigest()

    followed_ok = follow_catalog_relationship(
        cat_dir, expected_lock_sha256=lock_sha,
        relationship_id="urn:test:rel:bills",
        source_row=source_rows[0],
        permitted_roots=(tmp_path,),
    )
    assert followed_ok["rows"] == [{"bill_id": "119-hr-1", "enacted": True}]

    followed_target_miss = follow_catalog_relationship(
        cat_dir, expected_lock_sha256=lock_sha,
        relationship_id="urn:test:rel:bills",
        source_row=source_rows[1],
        permitted_roots=(tmp_path,),
    )
    assert followed_target_miss["rows"] == []

    followed_source_miss = follow_catalog_relationship(
        cat_dir, expected_lock_sha256=lock_sha,
        relationship_id="urn:test:rel:bills",
        source_row=source_rows[2],
        permitted_roots=(tmp_path,),
    )
    assert followed_source_miss["rows"] == []
