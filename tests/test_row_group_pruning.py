"""Regression tests for Parquet row-group statistics pruning with nested/complex schemas."""

from __future__ import annotations

from hashlib import sha256

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog_access import CatalogError, _row_group_might_match, serve_catalog_read
from round_four_fixture import ASSEMBLY, public_catalog, write_catalog


def _write_two_rg_parquet(path, rg0_table: pa.Table, rg1_table: pa.Table) -> None:
    with pq.ParquetWriter(path, rg0_table.schema) as writer:
        writer.write_table(rg0_table)
        writer.write_table(rg1_table)


def _build_nested_catalog_bundle(tmp_path):
    schema = pa.schema([
        pa.field("meta", pa.struct([("a", pa.string()), ("b", pa.string())])),
        pa.field("attrs", pa.map_(pa.string(), pa.int64())),
        pa.field("tags", pa.list_(pa.string())),
        pa.field("id", pa.int64()),
        pa.field("label", pa.string()),
    ])
    rg0 = pa.table(
        {
            "meta": pa.array([{"a": "z0", "b": "zebra"}], type=schema.field("meta").type),
            "attrs": pa.array([[("k", 999)]], type=schema.field("attrs").type),
            "tags": pa.array([["ztag"]], type=schema.field("tags").type),
            "id": pa.array([1], type=pa.int64()),
            "label": pa.array(["alpha"], type=pa.string()),
        },
        schema=schema,
    )
    rg1 = pa.table(
        {
            "meta": pa.array([{"a": "a1", "b": "apple"}], type=schema.field("meta").type),
            "attrs": pa.array([[("k", 1)]], type=schema.field("attrs").type),
            "tags": pa.array([["atag"]], type=schema.field("tags").type),
            "id": pa.array([10], type=pa.int64()),
            "label": pa.array(["omega"], type=pa.string()),
        },
        schema=schema,
    )
    pq_path = tmp_path / "nested.parquet"
    _write_two_rg_parquet(pq_path, rg0, rg1)

    catalog = public_catalog(parquet=pq_path)
    assembly = catalog["extensions"][ASSEMBLY]
    assembly["datasetDefinitions"]["observations"]["properties"] = [
        {
            "name": "meta",
            "logicalType": "object",
            "properties": [
                {"name": "a", "logicalType": "string"},
                {"name": "b", "logicalType": "string"},
            ],
        },
        {"name": "attrs", "logicalType": "object"},
        {"name": "tags", "logicalType": "array", "items": {"name": "element", "logicalType": "string"}},
        {"name": "id", "logicalType": "integer"},
        {"name": "label", "logicalType": "string"},
    ]
    assembly["disclosedDefinitionPaths"]["observations"] = [
        [{"field": "meta"}],
        [{"field": "meta"}, {"field": "a"}],
        [{"field": "meta"}, {"field": "b"}],
        [{"field": "attrs"}],
        [{"field": "tags"}, {"each": True}],
        [{"field": "id"}],
        [{"field": "label"}],
    ]
    catalog["identities"] = []
    catalog["relationships"] = []
    bundle_dir = tmp_path / "bundle_nested"
    write_catalog(bundle_dir, catalog, permitted_roots=(tmp_path,))
    lock_sha256 = sha256((bundle_dir / "catalog.lock.json").read_bytes()).hexdigest()
    return bundle_dir, lock_sha256, catalog


def test_filtered_reads_with_preceding_struct_and_map_do_not_drop_matching_row_groups(tmp_path):
    """Preceding struct/map/list columns shift Parquet leaf indices; pruning must resolve by exact path."""
    bundle_dir, lock_sha256, catalog = _build_nested_catalog_bundle(tmp_path)

    def _read(filters):
        return serve_catalog_read(
            bundle_dir,
            expected_lock_sha256=lock_sha256,
            dataset_id=catalog["datasets"][0]["id"],
            version_id=catalog["versions"][0]["id"],
            representation_id=catalog["representations"][0]["id"],
            permitted_roots=(tmp_path,),
            columns=["id", "label"],
            filters=filters,
        )

    cases = [
        ([{"column": "id", "op": "eq", "value": 1}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "id", "op": "eq", "value": 10}], [{"id": 10, "label": "omega"}]),
        ([{"column": "id", "op": "in", "value": [1, 99]}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "id", "op": "lt", "value": 5}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "id", "op": "gte", "value": 10}], [{"id": 10, "label": "omega"}]),
        ([{"column": "label", "op": "eq", "value": "alpha"}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "label", "op": "eq", "value": "omega"}], [{"id": 10, "label": "omega"}]),
        ([{"column": "label", "op": "in", "value": ["alpha", "other"]}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "label", "op": "lte", "value": "cat"}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "label", "op": "gt", "value": "cat"}], [{"id": 10, "label": "omega"}]),
    ]
    for filters, expected_rows in cases:
        res = _read(filters)
        assert res["status"] == "ok", (filters, res)
        assert res["rows"] == expected_rows, filters
        assert res["telemetry"]["rowGroupsTotal"] == 2, filters
        assert res["telemetry"]["rowGroupsPruned"] == 1, filters
        assert res["telemetry"]["rowGroupsScanned"] == 1, filters


def test_flat_schema_row_group_pruning_still_skips_non_matching_row_groups(tmp_path):
    rg0 = pa.table({"id": pa.array([1, 2], type=pa.int64()), "label": pa.array(["alpha", "beta"], type=pa.string())})
    rg1 = pa.table({"id": pa.array([10, 20], type=pa.int64()), "label": pa.array(["omega", "zeta"], type=pa.string())})
    pq_path = tmp_path / "flat.parquet"
    _write_two_rg_parquet(pq_path, rg0, rg1)

    catalog = public_catalog(parquet=pq_path)
    assembly = catalog["extensions"][ASSEMBLY]
    assembly["datasetDefinitions"]["observations"]["properties"] = [
        {"name": "id", "logicalType": "integer"},
        {"name": "label", "logicalType": "string"},
    ]
    assembly["disclosedDefinitionPaths"]["observations"] = [[{"field": "id"}], [{"field": "label"}]]
    catalog["identities"] = []
    catalog["relationships"] = []
    bundle_dir = tmp_path / "bundle_flat"
    write_catalog(bundle_dir, catalog, permitted_roots=(tmp_path,))
    lock_sha256 = sha256((bundle_dir / "catalog.lock.json").read_bytes()).hexdigest()

    for filters, expected in (
        ([{"column": "id", "op": "eq", "value": 20}], [{"id": 20, "label": "zeta"}]),
        ([{"column": "id", "op": "in", "value": [1, 99]}], [{"id": 1, "label": "alpha"}]),
        ([{"column": "label", "op": "gte", "value": "omega"}], [{"id": 10, "label": "omega"}, {"id": 20, "label": "zeta"}]),
    ):
        res = serve_catalog_read(
            bundle_dir,
            expected_lock_sha256=lock_sha256,
            dataset_id=catalog["datasets"][0]["id"],
            version_id=catalog["versions"][0]["id"],
            representation_id=catalog["representations"][0]["id"],
            permitted_roots=(tmp_path,),
            columns=["id", "label"],
            filters=filters,
        )
        assert res["rows"] == expected
        assert res["telemetry"]["rowGroupsPruned"] == 1
        assert res["telemetry"]["rowGroupsScanned"] == 1


def test_row_group_might_match_fails_safe_on_nested_and_ambiguous_columns(tmp_path):
    # Ambiguous dotted top-level column "a.b" alongside struct "a" with field "b"
    amb_path = tmp_path / "ambiguous.parquet"
    amb_tbl = pa.table({
        "a.b": pa.array([1], type=pa.int64()),
        "a": pa.array([{"b": 999}], type=pa.struct([("b", pa.int64())])),
        "attrs": pa.array([[("k", 500)]], type=pa.map_(pa.string(), pa.int64())),
        "tags": pa.array([["t1"]], type=pa.list_(pa.string())),
        "tail": pa.array([42], type=pa.int64()),
    })
    pq.write_table(amb_tbl, amb_path)
    pf = pq.ParquetFile(amb_path)
    rg0 = pf.metadata.row_group(0)
    schema = pf.schema_arrow

    # Non-primitive and ambiguous columns fail safe to True instead of dropping matching row groups.
    assert _row_group_might_match(rg0, schema, [{"column": "a", "op": "eq", "value": "missing"}]) is True
    assert _row_group_might_match(rg0, schema, [{"column": "attrs", "op": "eq", "value": "missing"}]) is True
    assert _row_group_might_match(rg0, schema, [{"column": "tags", "op": "eq", "value": "missing"}]) is True
    assert _row_group_might_match(rg0, schema, [{"column": "a.b", "op": "eq", "value": 1}]) is True
    assert _row_group_might_match(rg0, schema, [{"column": "a.b", "op": "eq", "value": 999}]) is True

    # Primitive tail column still resolves its exact leaf index and prunes when out of range.
    assert _row_group_might_match(rg0, schema, [{"column": "tail", "op": "eq", "value": 42}]) is True
    assert _row_group_might_match(rg0, schema, [{"column": "tail", "op": "eq", "value": 99}]) is False

    # Duplicate top-level Arrow schema names fail safe to True.
    dup_schema = pa.schema([("tail", pa.int64()), ("tail", pa.int64())])
    assert _row_group_might_match(rg0, dup_schema, [{"column": "tail", "op": "eq", "value": 99}]) is True

    # Unknown column still raises CATALOG-UNKNOWN-COLUMN.
    with pytest.raises(CatalogError) as exc:
        _row_group_might_match(rg0, schema, [{"column": "nonexistent", "op": "eq", "value": 1}])
    assert exc.value.code == "CATALOG-UNKNOWN-COLUMN"
