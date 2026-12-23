"""Tests for Apache Iceberg v2 Avro OCF manifests, leaf-ID footer stats, name mapping, and DuckDB parity."""

from __future__ import annotations

from copy import deepcopy
from datetime import date
from hashlib import md5, sha256
import json
from pathlib import Path
import struct

from blake3 import blake3
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import ddk
from ddk import iceberg_avro as ia
from ddk import publication as dp
from ddk.catalog_access import CatalogError
from ddk.documents import json_dumps
from ddk.platform import LocalFilesystemStorageAdapter


def _odcs_contract(contract_id: str, table_name: str, properties: list[dict]) -> dict:
    return {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": contract_id,
        "name": table_name,
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "id": table_name,
                "name": table_name,
                "logicalType": "object",
                "dataGranularityDescription": f"One row per {table_name} record.",
                "properties": properties,
            }
        ],
    }


def _write_pq(path: Path, table: pa.Table) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path)
    raw = path.read_bytes()
    return {
        "path": path,
        "bytes": raw,
        "size": len(raw),
        "rows": table.num_rows,
        "sha256": sha256(raw).hexdigest(),
        "blake3": blake3(raw).hexdigest(),
        "md5": md5(raw).hexdigest(),
    }


class _CountingRangeStorage:
    """In-memory ObjectStoragePort stub recording exact byte ranges read."""

    def __init__(self, objects: dict[str, bytes]) -> None:
        self._objects = dict(objects)
        self.head_calls: list[str] = []
        self.range_calls: list[tuple[str, tuple[int, int] | None]] = []

    def head_object(self, key: str) -> dict[str, int | str]:
        self.head_calls.append(key)
        raw = self._objects[key]
        return {"size": len(raw), "etag": f'"{sha256(raw).hexdigest()[:16]}"'}

    def get_bytes(self, key: str, *, byte_range: tuple[int, int] | None = None) -> bytes:
        self.range_calls.append((key, byte_range))
        raw = self._objects[key]
        if byte_range is None:
            return raw
        start, end = byte_range
        return raw[start : end + 1]


def test_public_reexports_and_version() -> None:
    assert ddk.__version__ == "0.3.5"
    expected_symbols = (
        "AVRO_CONTENT_TYPE",
        "ParquetFooterStats",
        "IcebergAvroArtifact",
        "IcebergDataFileSpec",
        "iceberg_leaf_field_ids",
        "iceberg_schema_leaf_field_ids",
        "read_parquet_footer_stats",
        "build_iceberg_name_mapping",
        "validate_iceberg_name_mapping",
        "inspect_avro_ocf_header",
        "build_iceberg_v2_manifest_and_list",
        "decode_iceberg_manifest_list",
        "decode_iceberg_manifest_data_files",
        "validate_iceberg_manifest_avro_schema",
        "validate_iceberg_manifest_list_avro_schema",
    )
    for sym in expected_symbols:
        assert hasattr(ia, sym), f"Missing {sym} on ddk.iceberg_avro"
        assert hasattr(dp, sym), f"Missing {sym} re-export on ddk.publication"
        assert getattr(dp, sym) is getattr(ia, sym)
    assert dp.AVRO_CONTENT_TYPE == "application/avro"


def test_leaf_field_ids_match_synthesize_iceberg_schema_with_lists_and_structs() -> None:
    properties = [
        {"name": "person_id", "logicalType": "string", "required": True},
        {"name": "canonical_name", "logicalType": "string", "required": True},
        {
            "name": "fec_candidate_ids",
            "logicalType": "array",
            "items": {"logicalType": "string", "required": False},
            "required": False,
        },
        {
            "name": "icpsr_ids",
            "logicalType": "array",
            "items": {"logicalType": "string", "required": False},
            "required": False,
        },
        {
            "name": "meta",
            "logicalType": "object",
            "properties": [
                {"name": "source", "logicalType": "string", "required": False},
                {"name": "score", "logicalType": "integer", "required": False},
            ],
            "required": False,
        },
        {"name": "birth_year", "logicalType": "integer", "required": False},
    ]
    snap = dp.synthesize_iceberg_v2_snapshot(
        table_name="person_crosswalk",
        properties=properties,
        table_location="https://example.test/iceberg/person_crosswalk",
        metadata_location="https://example.test/iceberg/person_crosswalk/metadata/v1.metadata.json",
        table_uuid="11111111-1111-4111-8111-111111111111",
        snapshot_id=42,
        timestamp_ms=1730000000000,
        manifest_list="https://example.test/iceberg/person_crosswalk/metadata/snap-1.avro",
        default_integer="long",
    )
    assert snap.metadata_bytes is not None
    meta_doc = json.loads(snap.metadata_bytes)
    schema = meta_doc["schemas"][0]

    # Allocation order:
    # 1: person_id (leaf)
    # 2: canonical_name (leaf)
    # 3: fec_candidate_ids (list) -> 4: element (leaf)
    # 5: icpsr_ids (list) -> 6: element (leaf)
    # 7: meta (struct) -> 8: source (leaf), 9: score (leaf)
    # 10: birth_year (leaf)
    expected_leaves = (1, 2, 4, 6, 8, 9, 10)
    assert dp.iceberg_leaf_field_ids(properties) == expected_leaves
    assert dp.iceberg_schema_leaf_field_ids(schema) == expected_leaves
    assert meta_doc["last-column-id"] == 10
    assert dp.validate_iceberg_name_mapping(meta_doc, schema, table_name="person_crosswalk") == []

    # Map support in iceberg_schema_leaf_field_ids + bool rejection
    schema_with_map = {
        "type": "struct",
        "fields": [
            {"id": 1, "name": "k", "type": "string"},
            {"id": True, "name": "bool_id", "type": "string"},
            {"id": 2, "name": "attrs", "type": {"type": "map", "key-id": 3, "key": "string", "value-id": 4, "value": "long"}},
        ],
    }
    assert dp.iceberg_schema_leaf_field_ids(schema_with_map) == (1, 3, 4)


def test_read_parquet_footer_stats_zero_copy_leaf_ids_and_strict_checks(tmp_path: Path) -> None:
    tbl = pa.table(
        {
            "person_id": pa.array(["p1", "p2", "p3"], type=pa.string()),
            "fec_candidate_ids": pa.array([["H0TX01"], None, ["S2CA01", "H4CA02"]], type=pa.list_(pa.string())),
            "birth_year": pa.array([1970, None, 1982], type=pa.int64()),
        }
    )
    info = _write_pq(tmp_path / "person_crosswalk.parquet", tbl)
    props = [
        {"name": "person_id", "logicalType": "string", "required": True},
        {"name": "fec_candidate_ids", "logicalType": "array", "items": {"logicalType": "string", "required": False}},
        {"name": "birth_year", "logicalType": "integer", "required": False},
    ]
    leaf_ids = dp.iceberg_leaf_field_ids(props)
    assert leaf_ids == (1, 3, 4)

    # Local path
    local_stats = dp.read_parquet_footer_stats(
        local_path=info["path"],
        remote_key="releases/r1/person_crosswalk.parquet",
        expected_size=info["size"],
        leaf_field_ids=leaf_ids,
    )
    assert local_stats.num_rows == 3
    assert local_stats.num_row_groups == 1
    assert set(local_stats.column_sizes) == {1, 3, 4}
    assert set(local_stats.value_counts) == {1, 3, 4}
    assert local_stats.null_value_counts[1] == 0
    assert local_stats.null_value_counts[4] == 1
    assert len(local_stats.split_offsets) == 1

    # Remote storage reads ONLY header (4B), trailer (8B), and footer (flen B)
    storage = _CountingRangeStorage({"releases/r1/person_crosswalk.parquet": info["bytes"]})
    remote_stats = dp.read_parquet_footer_stats(
        storage=storage,
        remote_key="releases/r1/person_crosswalk.parquet",
        expected_size=info["size"],
        leaf_field_ids=leaf_ids,
    )
    assert remote_stats == local_stats
    assert len(storage.range_calls) == 3
    assert storage.range_calls[0][1] == (0, 3)
    assert storage.range_calls[1][1] == (info["size"] - 8, info["size"] - 1)
    assert all(rng is not None for _, rng in storage.range_calls)

    # Strict column count mismatch fails closed
    with pytest.raises(CatalogError, match="expected 2 matching Iceberg schema leaf field IDs"):
        dp.read_parquet_footer_stats(
            local_path=info["path"],
            remote_key="releases/r1/person_crosswalk.parquet",
            expected_size=info["size"],
            leaf_field_ids=(1, 3),
            strict_column_count=True,
        )
    # Non-strict tolerates mismatch and omits mismatched column maps
    relaxed = dp.read_parquet_footer_stats(
        local_path=info["path"],
        remote_key="releases/r1/person_crosswalk.parquet",
        expected_size=info["size"],
        leaf_field_ids=(1, 3),
        strict_column_count=False,
    )
    assert relaxed.num_rows == 3
    assert relaxed.column_sizes == {}

    # Rejects bool field IDs and size mismatches
    with pytest.raises(CatalogError, match="Invalid Iceberg leaf field ID"):
        dp.read_parquet_footer_stats(
            local_path=info["path"],
            expected_size=info["size"],
            leaf_field_ids=(True, 3, 4),
        )
    with pytest.raises(CatalogError, match="size .* != manifest"):
        dp.read_parquet_footer_stats(
            local_path=info["path"],
            expected_size=info["size"] + 1,
            leaf_field_ids=leaf_ids,
        )


def test_iceberg_name_mapping_build_and_validate_edge_cases() -> None:
    complex_schema = {
        "type": "struct",
        "schema-id": 0,
        "fields": [
            {"id": 1, "name": "id", "required": True, "type": "string"},
            {
                "id": 2,
                "name": "meta",
                "required": False,
                "type": {"type": "struct", "fields": [{"id": 3, "name": "source", "required": False, "type": "string"}]},
            },
            {
                "id": 4,
                "name": "attrs",
                "required": False,
                "type": {"type": "map", "key-id": 5, "key": "string", "value-id": 6, "value": "long"},
            },
            {
                "id": 7,
                "name": "items",
                "required": False,
                "type": {
                    "type": "list",
                    "element-id": 8,
                    "element-required": False,
                    "element": {
                        "type": "struct",
                        "fields": [{"id": 9, "name": "code", "required": True, "type": "string"}],
                    },
                },
            },
        ],
    }
    nm = dp.build_iceberg_name_mapping(complex_schema)
    assert nm == [
        {"field-id": 1, "names": ["id"]},
        {"field-id": 2, "names": ["meta"], "fields": [{"field-id": 3, "names": ["source"]}]},
        {
            "field-id": 4,
            "names": ["attrs"],
            "fields": [{"field-id": 5, "names": ["key"]}, {"field-id": 6, "names": ["value"]}],
        },
        {
            "field-id": 7,
            "names": ["items"],
            "fields": [{"field-id": 8, "names": ["element"], "fields": [{"field-id": 9, "names": ["code"]}]}],
        },
    ]
    assert dp.validate_iceberg_name_mapping({"properties": {"schema.name-mapping.default": json_dumps(nm)}}, complex_schema, table_name="t") == []

    # Duplicate IDs, booleans, missing nested IDs, unknown types fail closed
    for bad_schema, pattern in (
        ({"type": "struct", "fields": [{"id": 1, "name": "a", "type": "string"}, {"id": 1, "name": "b", "type": "string"}]}, "Duplicate Iceberg field ID 1"),
        ({"type": "struct", "fields": [{"id": 1, "name": "a", "type": {"type": "list", "element-id": 1, "element": "string"}}]}, "Duplicate Iceberg field ID 1"),
        ({"type": "struct", "fields": [{"id": True, "name": "a", "type": "string"}]}, "Invalid Iceberg field ID"),
        ({"type": "struct", "fields": [{"id": 0, "name": "a", "type": "string"}]}, "Invalid Iceberg field ID"),
        ({"type": "struct", "fields": [{"id": 1, "name": "", "type": "string"}]}, "Invalid Iceberg field name"),
        ({"type": "struct", "fields": [{"id": 1, "name": "a", "type": {"type": "list", "element": "string"}}]}, "element-id"),
        ({"type": "struct", "fields": [{"id": 1, "name": "a", "type": {"type": "map", "key-id": 2, "key": "string", "value": "long"}}]}, "value-id"),
        ({"type": "struct", "fields": [{"id": 1, "name": "a", "type": {"type": "unknown_complex"}}]}, "Unsupported Iceberg complex type"),
    ):
        with pytest.raises(CatalogError, match=pattern):
            dp.build_iceberg_name_mapping(bad_schema)

    # JSON `true` or float `1.0` as field-id (Python True == 1 and 1.0 == 1) rejected by validate_iceberg_name_mapping
    simple_schema = {"type": "struct", "fields": [{"id": 1, "name": "id", "type": "string"}]}
    bool_meta = {"properties": {"schema.name-mapping.default": '[{"field-id": true, "names": ["id"]}]'}}
    assert any("boolean" in v for v in dp.validate_iceberg_name_mapping(bool_meta, simple_schema, table_name="t"))
    float_meta = {"properties": {"schema.name-mapping.default": '[{"field-id": 1.0, "names": ["id"]}]'}}
    assert any("float" in v for v in dp.validate_iceberg_name_mapping(float_meta, simple_schema, table_name="t"))
    assert any("missing" in v for v in dp.validate_iceberg_name_mapping({}, simple_schema, table_name="t"))


def test_avro_ocf_wire_decoder_and_schema_validator_edge_cases() -> None:
    schema = {"type": "struct", "schema-id": 0, "fields": [{"id": 1, "name": "a", "required": True, "type": "string"}]}
    man_bytes, ml_bytes = dp.build_iceberg_v2_manifest_and_list(
        iceberg_schema=schema,
        snapshot_id=77,
        data_file_url="https://example.test/releases/test/a.parquet",
        file_size_in_bytes=128,
        record_count=3,
        manifest_url="https://example.test/iceberg/a/metadata/manifest.avro",
    )
    man_ocf = dp.inspect_avro_ocf_header(man_bytes)
    ml_ocf = dp.inspect_avro_ocf_header(ml_bytes)
    assert dp.validate_iceberg_manifest_avro_schema(man_ocf["schema"], table_name="a") == []
    assert dp.validate_iceberg_manifest_list_avro_schema(ml_ocf["schema"], table_name="a") == []

    # Reversed unions / missing default null / missing element-id 133 / missing 507 fail closed
    rev_split = deepcopy(man_ocf["schema"])
    for f in rev_split["fields"][-1]["type"]["fields"]:
        if f.get("field-id") == 132:
            f["type"] = [f["type"][1], "null"]
    assert any("element-id 133" in v for v in dp.validate_iceberg_manifest_avro_schema(rev_split, table_name="a"))

    no_def_split = deepcopy(man_ocf["schema"])
    for f in no_def_split["fields"][-1]["type"]["fields"]:
        if f.get("field-id") == 132:
            del f["default"]
    assert any("default null" in v for v in dp.validate_iceberg_manifest_avro_schema(no_def_split, table_name="a"))

    ml_schema_no_507 = deepcopy(ml_ocf["schema"])
    ml_schema_no_507["fields"] = [f for f in ml_schema_no_507["fields"] if f.get("field-id") != 507]
    assert any("field-id 507" in v for v in dp.validate_iceberg_manifest_list_avro_schema(ml_schema_no_507, table_name="a"))

    for nullable_r508 in ("contains_nan", "lower_bound", "upper_bound"):
        bad_default = deepcopy(ml_ocf["schema"])
        pfield = next(f for f in bad_default["fields"] if f.get("field-id") == 507)
        for sf in pfield["type"][1]["items"]["fields"]:
            if sf["name"] == nullable_r508:
                del sf["default"]
        assert any(nullable_r508 in v and "default null" in v for v in dp.validate_iceberg_manifest_list_avro_schema(bad_default, table_name="a"))

    # Wire edge cases on decode_iceberg_manifest_list
    ml_schema = ml_ocf["schema"]
    base_prefix = b"".join(
        [
            ia._avro_encode_string("https://example.test/manifest.avro"),
            ia._avro_encode_long(256),
            ia._avro_encode_int(1),
            ia._avro_encode_int(0),
            ia._avro_encode_long(1),
            ia._avro_encode_long(1),
            ia._avro_encode_long(77),
            ia._avro_encode_int(1),
            ia._avro_encode_int(0),
            ia._avro_encode_int(0),
            ia._avro_encode_long(3),
            ia._avro_encode_long(0),
            ia._avro_encode_long(0),
        ]
    )
    ocf_null = ia._avro_encode_ocf(ml_schema, [base_prefix + ia._avro_encode_union(0)])
    assert dp.decode_iceberg_manifest_list(ocf_null)[0]["partitions"] is None

    item1 = b"\x01" + ia._avro_encode_union(1, b"\x00") + ia._avro_encode_union(1, ia._avro_encode_bytes(b"\x01\x02")) + ia._avro_encode_union(1, ia._avro_encode_bytes(b"\x09\x0a"))
    item2 = b"\x00" + ia._avro_encode_union(0) + ia._avro_encode_union(0) + ia._avro_encode_union(0)
    expected_parts = [
        {"contains_null": True, "contains_nan": False, "lower_bound": b"\x01\x02", "upper_bound": b"\x09\x0a"},
        {"contains_null": False, "contains_nan": None, "lower_bound": None, "upper_bound": None},
    ]
    items_blob = item1 + item2
    neg_ok = ia._avro_encode_long(-2) + ia._avro_encode_long(len(items_blob)) + items_blob + b"\x00"
    assert dp.decode_iceberg_manifest_list(ia._avro_encode_ocf(ml_schema, [base_prefix + ia._avro_encode_union(1, neg_ok)]))[0]["partitions"] == expected_parts

    # Mismatched negative block byte size, invalid union branch, invalid bool byte, varint overflow/truncation
    neg_bad = ia._avro_encode_long(-2) + ia._avro_encode_long(len(items_blob) - 1) + items_blob + b"\x00"
    with pytest.raises(CatalogError, match="Avro array block consumed"):
        dp.decode_iceberg_manifest_list(ia._avro_encode_ocf(ml_schema, [base_prefix + ia._avro_encode_union(1, neg_bad)]))

    bad_bool = b"\x02" + ia._avro_encode_union(0) + ia._avro_encode_union(0) + ia._avro_encode_union(0)
    with pytest.raises(CatalogError, match="Invalid Avro boolean byte 2"):
        dp.decode_iceberg_manifest_list(ia._avro_encode_ocf(ml_schema, [base_prefix + ia._avro_encode_union(1, ia._avro_encode_array([bad_bool]))]))

    bad_union = b"\x00" + ia._avro_encode_union(2)
    with pytest.raises(CatalogError, match="Invalid Avro union branch 2"):
        dp.decode_iceberg_manifest_list(ia._avro_encode_ocf(ml_schema, [base_prefix + ia._avro_encode_union(1, ia._avro_encode_array([bad_union]))]))

    with pytest.raises(CatalogError, match="Truncated Avro varint"):
        ia._avro_read_long(memoryview(b"\x80"), 0)
    with pytest.raises(CatalogError, match="Avro varint overflow"):
        ia._avro_read_long(memoryview(b"\x80" * 10 + b"\x00"), 0)
    with pytest.raises(CatalogError, match="Avro varint overflow"):
        ia._avro_read_long(memoryview(b"\x80" * 9 + b"\x02"), 0)

    # Sync marker tamper fails closed
    tampered = bytearray(ml_bytes)
    tampered[-1] ^= 0xFF
    with pytest.raises(CatalogError, match="sync marker mismatch"):
        dp.inspect_avro_ocf_header(bytes(tampered))

    # Non-'null' Avro codec fails closed
    schema_bytes = json_dumps(ml_schema, sort_keys=True).encode("utf-8")
    rec_one = base_prefix + ia._avro_encode_union(0)
    sync_c = sha256(schema_bytes + rec_one).digest()[:16]
    deflate_ocf = (
        b"Obj\x01"
        + ia._avro_encode_map({"avro.codec": b"deflate", "avro.schema": schema_bytes})
        + sync_c
        + ia._avro_encode_long(1)
        + ia._avro_encode_long(len(rec_one))
        + rec_one
        + sync_c
    )
    with pytest.raises(CatalogError, match="Unsupported Avro OCF codec 'deflate'"):
        dp.inspect_avro_ocf_header(deflate_ocf)

    # Per-block record count mismatch fails closed even when aggregate count across blocks matches!
    # Block 0 declares 2 records (contains 1), Block 1 declares 0 records (contains 1): total=2 == decoded=2
    two_block_bad_ml = (
        b"Obj\x01"
        + ia._avro_encode_map({"avro.codec": b"null", "avro.schema": schema_bytes})
        + sync_c
        + ia._avro_encode_long(2)
        + ia._avro_encode_long(len(rec_one))
        + rec_one
        + sync_c
        + ia._avro_encode_long(0)
        + ia._avro_encode_long(len(rec_one))
        + rec_one
        + sync_c
    )
    parsed_two = dp.inspect_avro_ocf_header(two_block_bad_ml)
    assert parsed_two["block_records"] == [(2, rec_one), (0, rec_one)]
    with pytest.raises(CatalogError, match="in block 0, OCF header declared 2"):
        dp.decode_iceberg_manifest_list(two_block_bad_ml)

    man_schema_bytes = json_dumps(man_ocf["schema"], sort_keys=True).encode("utf-8")
    man_rec = man_ocf["blocks"][0]
    sync_m = sha256(man_schema_bytes + man_rec).digest()[:16]
    two_block_bad_man = (
        b"Obj\x01"
        + ia._avro_encode_map({"avro.codec": b"null", "avro.schema": man_schema_bytes})
        + sync_m
        + ia._avro_encode_long(2)
        + ia._avro_encode_long(len(man_rec))
        + man_rec
        + sync_m
        + ia._avro_encode_long(0)
        + ia._avro_encode_long(len(man_rec))
        + man_rec
        + sync_m
    )
    with pytest.raises(CatalogError, match="in block 0, OCF header declared 2"):
        dp.decode_iceberg_manifest_data_files(two_block_bad_man)

    # Float32 overflow in partition value wraps OverflowError cleanly in CatalogError
    float_schema = {
        "type": "struct",
        "schema-id": 0,
        "fields": [{"id": 1, "name": "score", "required": False, "type": "float"}],
    }
    with pytest.raises(CatalogError, match="Invalid float partition value"):
        dp.build_iceberg_v2_manifest_and_list(
            iceberg_schema=float_schema,
            snapshot_id=1,
            manifest_url="https://example.test/m.avro",
            data_files=[
                dp.IcebergDataFileSpec(
                    file_path="https://example.test/p.parquet",
                    file_size_in_bytes=128,
                    record_count=1,
                    partition_values={"score": 1e100},  # type: ignore[dict-item]
                )
            ],
            partition_spec=[{"source-id": 1, "field-id": 1000, "name": "score", "transform": "identity"}],
        )


def test_identity_partitioned_multi_type_roundtrip_and_bounds() -> None:
    schema = {
        "type": "struct",
        "schema-id": 0,
        "fields": [
            {"id": 1, "name": "relationship_type", "required": True, "type": "string"},
            {"id": 2, "name": "year", "required": False, "type": "int"},
            {"id": 3, "name": "as_of", "required": False, "type": "date"},
            {"id": 4, "name": "value", "required": True, "type": "long"},
        ],
    }
    part_spec = [
        {"source-id": 1, "field-id": 1000, "name": "relationship_type", "transform": "identity"},
        {"source-id": 2, "field-id": 1001, "name": "year", "transform": "identity"},
        {"source-id": 3, "field-id": 1002, "name": "as_of", "transform": "identity"},
    ]
    data_files = [
        dp.IcebergDataFileSpec(
            file_path="https://example.test/p0.parquet",
            file_size_in_bytes=1024,
            record_count=10,
            partition_values={"relationship_type": "lobbies_for", "year": "2024", "as_of": "2024-06-01", "shard_bucket": "00"},
        ),
        dp.IcebergDataFileSpec(
            file_path="https://example.test/p1.parquet",
            file_size_in_bytes=2048,
            record_count=20,
            partition_values={"relationship_type": "director_of", "year": None, "as_of": date(2025, 1, 15), "shard_bucket": "00"},  # type: ignore[dict-item]
        ),
    ]
    man_bytes, ml_bytes = dp.build_iceberg_v2_manifest_and_list(
        iceberg_schema=schema,
        snapshot_id=12345,
        manifest_url="https://example.test/iceberg/rels/metadata/manifest-1.avro",
        data_files=data_files,
        partition_spec=part_spec,
        partition_spec_id=0,
        sequence_number=1,
    )
    ml_entries = dp.decode_iceberg_manifest_list(ml_bytes)
    assert len(ml_entries) == 1
    assert ml_entries[0]["added_files_count"] == 2
    assert ml_entries[0]["added_rows_count"] == 30
    assert ml_entries[0]["manifest_length"] == len(man_bytes)
    parts = ml_entries[0]["partitions"]
    assert parts is not None and len(parts) == 3
    assert parts[0] == {
        "contains_null": False,
        "contains_nan": None,
        "lower_bound": b"director_of",
        "upper_bound": b"lobbies_for",
    }
    assert parts[1] == {
        "contains_null": True,
        "contains_nan": None,
        "lower_bound": struct.pack("<i", 2024),
        "upper_bound": struct.pack("<i", 2024),
    }
    d_lo = (date(2024, 6, 1) - date(1970, 1, 1)).days
    d_hi = (date(2025, 1, 15) - date(1970, 1, 1)).days
    assert parts[2] == {
        "contains_null": False,
        "contains_nan": None,
        "lower_bound": struct.pack("<i", d_lo),
        "upper_bound": struct.pack("<i", d_hi),
    }

    decoded_dfs = dp.decode_iceberg_manifest_data_files(man_bytes, partition_spec=part_spec)
    assert len(decoded_dfs) == 2
    assert decoded_dfs[0]["partition"] == {"relationship_type": "lobbies_for", "year": 2024, "as_of": d_lo}
    assert decoded_dfs[1]["partition"] == {"relationship_type": "director_of", "year": None, "as_of": d_hi}


def test_publication_plan_stages_avro_and_readback_verifies_and_fails_closed(tmp_path: Path) -> None:
    props = [
        {"name": "subject_id", "logicalType": "string", "required": True},
        {"name": "object_id", "logicalType": "string", "required": True},
        {"name": "relationship_type", "logicalType": "string", "required": True},
    ]
    contract = _odcs_contract("urn:test:contract:rels", "projected_relationships", props)

    s0 = _write_pq(
        tmp_path / "data" / "lobbies_00.parquet",
        pa.table({"subject_id": ["p1", "p2"], "object_id": ["o1", "o2"], "relationship_type": ["lobbies_for", "lobbies_for"]}),
    )
    s1 = _write_pq(
        tmp_path / "data" / "lobbies_01.parquet",
        pa.table({"subject_id": ["p3"], "object_id": ["o3"], "relationship_type": ["lobbies_for"]}),
    )
    s2 = _write_pq(
        tmp_path / "data" / "director_00.parquet",
        pa.table({"subject_id": ["p4", "p5"], "object_id": ["o4", "o5"], "relationship_type": ["director_of", "director_of"]}),
    )

    pub_base = "https://data.example.test"
    dest = dp.RemoteDestination(
        owned_prefix="s3://test-bucket/ddk-catalogs/demo",
        release_prefix="ddk-catalogs/demo/releases",
        pointer_key="ddk-catalogs/demo/current.json",
        properties={"public_base_url": pub_base, "bucket": "test-bucket"},
    )

    members = (
        dp.ExternalParquetObjectSpec(
            table_name="projected_relationships",
            remote_key="demo/releases/v1/projected_relationships/relationship_type=lobbies_for/shard_bucket=00/part-00.parquet",
            sha256=s0["sha256"],
            size=s0["size"],
            rows=s0["rows"],
            partition_values={"relationship_type": "lobbies_for", "shard_bucket": "00"},
            output_name="rel_lobbies_00",
        ),
        dp.ExternalParquetObjectSpec(
            table_name="projected_relationships",
            remote_key="demo/releases/v1/projected_relationships/relationship_type=lobbies_for/shard_bucket=01/part-01.parquet",
            sha256=s1["sha256"],
            size=s1["size"],
            rows=s1["rows"],
            partition_values={"relationship_type": "lobbies_for", "shard_bucket": "01"},
            output_name="rel_lobbies_01",
        ),
        dp.ExternalParquetObjectSpec(
            table_name="projected_relationships",
            remote_key="demo/releases/v1/projected_relationships/relationship_type=director_of/shard_bucket=00/part-02.parquet",
            sha256=s2["sha256"],
            size=s2["size"],
            rows=s2["rows"],
            partition_values={"relationship_type": "director_of", "shard_bucket": "00"},
            output_name="rel_director_00",
        ),
    )
    local_map = {
        members[0].remote_key: s0["path"],
        members[1].remote_key: s1["path"],
        members[2].remote_key: s2["path"],
    }
    ext_table = dp.ExternalTableSpec(
        table_name="projected_relationships",
        contract=contract,
        members=members,
        partition_keys=("relationship_type", "shard_bucket"),
    )

    # 1. Default emit_iceberg_avro=False keeps avro_artifacts empty (backward-compatible)
    bundle_no_avro = dp.build_external_generation_bundle(
        dataset="demo",
        tables=[ext_table],
        destination=dest,
        output_dir=tmp_path / "cat-no-avro",
        bundle_dir=tmp_path / "bundle-no-avro",
        observed_at="2026-12-23T00:00:00Z",
        local_parquet_paths=local_map,
    )
    assert len(bundle_no_avro.iceberg_snapshots) == 1
    assert bundle_no_avro.iceberg_snapshots[0].avro_artifacts == ()

    # 2. emit_iceberg_avro=True writes .avro to bundle_dir & stages into plan + release.manifest.json
    bdir = tmp_path / "bundle-with-avro"
    bundle = dp.build_external_generation_bundle(
        dataset="demo",
        tables=[ext_table],
        destination=dest,
        output_dir=tmp_path / "cat-with-avro",
        bundle_dir=bdir,
        observed_at="2026-12-23T00:00:00Z",
        local_parquet_paths=local_map,
        emit_iceberg_avro=True,
    )
    assert bundle.release_id != bundle_no_avro.release_id
    snap = bundle.iceberg_snapshots[0]
    assert len(snap.avro_artifacts) == 2
    by_kind = {a.kind: a for a in snap.avro_artifacts}
    assert (bdir / by_kind["manifest"].rel_key).read_bytes() == by_kind["manifest"].data
    assert (bdir / by_kind["manifest_list"].rel_key).read_bytes() == by_kind["manifest_list"].data

    # Virtual shard_bucket stays in DDK partition_values, NOT in Iceberg partition-specs[0]!
    ice_doc = json.loads(snap.metadata_bytes.decode("utf-8"))  # type: ignore[union-attr]
    assert ice_doc["partition-specs"] == [
        {
            "spec-id": 0,
            "fields": [
                {"source-id": 3, "field-id": 1000, "name": "relationship_type", "transform": "identity"}
            ],
        }
    ]
    assert dp.validate_iceberg_name_mapping(ice_doc, ice_doc["schemas"][0], table_name="projected_relationships") == []

    # Plan stages both .avro with AVRO_CONTENT_TYPE, sha256, blake3
    cmd_arts = {a["name"]: a for a in bundle.plan.publish_command["catalog_artifacts"]}
    man_doc = json.loads(bundle.plan.manifest_bytes.decode("utf-8"))
    man_arts = {a["name"]: a for a in man_doc["catalog_artifacts"]}
    for art in snap.avro_artifacts:
        assert cmd_arts[art.rel_key]["content_type"] == dp.AVRO_CONTENT_TYPE
        assert cmd_arts[art.rel_key]["sha256"] == art.sha256
        assert cmd_arts[art.rel_key]["blake3"] == blake3(art.data).hexdigest()
        assert man_arts[art.rel_key]["sha256"] == art.sha256
        assert man_arts[art.rel_key]["remote_key"] == f"{dest.release_prefix}/{bundle.release_id}/{art.rel_key}"

    # Unique composite (relationship_type, shard_bucket) partition_values preserved on DDK logical table
    ddk_pvals = [tuple(sorted(m["partition_values"].items())) for m in man_doc["logical_tables"][0]["members"]]
    assert len(set(ddk_pvals)) == 3

    # End-to-end dry_run_remote_publication + verify_http_consumer_readback passes!
    receipt = dp.dry_run_remote_publication(
        bundle,
        destination=dest,
        verify_member_bytes=False,
    )
    assert receipt["status"] == "dry_run_accepted"
    assert len(receipt["verified_iceberg_snapshots"]) == 1

    # Also verify publish_and_verify_remote_publication uploads .avro artifacts via storage adapter
    storage_root = tmp_path / "pub_store"
    base_storage = LocalFilesystemStorageAdapter(storage_root)
    put_log: list[tuple[str, str | None, bool]] = []

    class _RecordingStorage:
        def head_object(self, key: str):
            return base_storage.head_object(key)

        def get_bytes(self, key: str, *, byte_range: tuple[int, int] | None = None) -> bytes:
            return base_storage.get_bytes(key, byte_range=byte_range)

        def put_bytes(
            self,
            key: str,
            data: bytes,
            *,
            content_type: str | None = None,
            if_none_match: bool = False,
            if_match: str | None = None,
        ):
            put_log.append((key, content_type, if_none_match))
            return base_storage.put_bytes(
                key,
                data,
                content_type=content_type,
                if_none_match=if_none_match,
                if_match=if_match,
            )

    class _LocalAnonymousFetch:
        def __call__(self, key: str) -> tuple[bytes, str | None]:
            return base_storage.get_bytes(key), base_storage.head_object(key).get("etag")

        def head_object(self, key: str) -> dict[str, object]:
            return base_storage.head_object(key)

    pub_storage = _RecordingStorage()
    for m, pinfo in zip(members, (s0, s1, s2)):
        base_storage.put_bytes(m.remote_key, pinfo["bytes"])
    pub_receipt = dp.publish_and_verify_remote_publication(
        bundle,
        storage=pub_storage,
        destination=dest,
        expected_prior_release_id=None,
        verify_member_bytes=False,
        anonymous_fetch=_LocalAnonymousFetch(),
    )
    assert pub_receipt["status"] == "committed"
    ptr_put_idx = next(i for i, (k, _, _) in enumerate(put_log) if k == dest.pointer_key)
    for art in snap.avro_artifacts:
        rkey = f"{dest.release_prefix}/{bundle.release_id}/{art.rel_key}"
        assert base_storage.get_bytes(rkey) == art.data
        art_puts = [(i, ct, inm) for i, (k, ct, inm) in enumerate(put_log) if k == rkey]
        assert len(art_puts) == 1
        art_idx, art_ct, art_inm = art_puts[0]
        assert art_ct == dp.AVRO_CONTENT_TYPE
        assert art_inm is True
        assert art_idx < ptr_put_idx

    # Simulate remote store for verify_http_consumer_readback negative tests
    objects: dict[str, tuple[bytes, str]] = {
        dest.pointer_key: (bundle.plan.pointer_bytes, '"etag-ptr"'),
    }
    for art_cmd in bundle.plan.publish_command["catalog_artifacts"]:
        raw = dp._decode_staged_artifact_bytes(art_cmd)
        objects[art_cmd["remote_key"]] = (raw, f'"{art_cmd["sha256"][:12]}"')

    ok_readback = dp.verify_http_consumer_readback(
        lambda k: objects[k],
        dest,
        expected_etag="etag-ptr",
        expected_release_id=bundle.release_id,
        verify_member_bytes=False,
        verify_member_head=False,
    )
    assert len(ok_readback["verified_iceberg_snapshots"]) == 1
    assert by_kind["manifest"].rel_key in ok_readback["catalog_artifacts"]
    assert by_kind["manifest_list"].rel_key in ok_readback["catalog_artifacts"]

    # Tampered .avro bytes fail SHA-256 verification
    bad_objects = dict(objects)
    ml_rkey = f"{dest.release_prefix}/{bundle.release_id}/{by_kind['manifest_list'].rel_key}"
    bad_objects[ml_rkey] = (by_kind["manifest_list"].data[:-1] + b"\x00", '"etag-bad"')
    with pytest.raises(ValueError, match="failed integrity verification"):
        dp.verify_http_consumer_readback(
            lambda k: bad_objects[k],
            dest,
            expected_etag="etag-ptr",
            expected_release_id=bundle.release_id,
            verify_member_bytes=False,
            verify_member_head=False,
        )

    # Corrupted manifest_length in manifest_list (even with re-pinned release.manifest.json SHA-256!) fails closed
    bad_ml_ocf = dp.inspect_avro_ocf_header(by_kind["manifest_list"].data)
    ml_decoded = dp.decode_iceberg_manifest_list(by_kind["manifest_list"].data)[0]
    wrong_len_rec = b"".join(
        [
            ia._avro_encode_string(ml_decoded["manifest_path"]),
            ia._avro_encode_long(ml_decoded["manifest_length"] + 99),
            ia._avro_encode_int(0),
            ia._avro_encode_int(0),
            ia._avro_encode_long(1),
            ia._avro_encode_long(1),
            ia._avro_encode_long(ml_decoded["added_snapshot_id"]),
            ia._avro_encode_int(3),
            ia._avro_encode_int(0),
            ia._avro_encode_int(0),
            ia._avro_encode_long(5),
            ia._avro_encode_long(0),
            ia._avro_encode_long(0),
            ia._avro_encode_union(1, ia._avro_encode_array(())),
        ]
    )
    wrong_len_ml = ia._avro_encode_ocf(
        bad_ml_ocf["schema"],
        [wrong_len_rec],
        extra_meta={k: v for k, v in bad_ml_ocf["metadata"].items() if not k.startswith("avro.")},
    )
    tampered_man = deepcopy(man_doc)
    for ca in tampered_man["catalog_artifacts"]:
        if ca["name"] == by_kind["manifest_list"].rel_key:
            ca["size"] = len(wrong_len_ml)
            ca["sha256"] = sha256(wrong_len_ml).hexdigest()
            ca["blake3"] = blake3(wrong_len_ml).hexdigest()
    tampered_man_bytes = dp._canonical_json_bytes(tampered_man)
    tampered_ptr = json.loads(bundle.plan.pointer_bytes.decode("utf-8"))
    tampered_ptr["release_manifest"]["size"] = len(tampered_man_bytes)
    tampered_ptr["release_manifest"]["sha256"] = sha256(tampered_man_bytes).hexdigest()
    tampered_ptr["release_manifest"]["blake3"] = blake3(tampered_man_bytes).hexdigest()
    tampered_ptr_bytes = dp._canonical_json_bytes(tampered_ptr)

    len_bad_objects = dict(objects)
    len_bad_objects[dest.pointer_key] = (tampered_ptr_bytes, '"etag-len"')
    len_bad_objects[tampered_ptr["release_manifest"]["remote_key"]] = (tampered_man_bytes, '"etag-man"')
    len_bad_objects[ml_rkey] = (wrong_len_ml, '"etag-ml"')
    with pytest.raises(ValueError, match="manifest_length"):
        dp.verify_http_consumer_readback(
            lambda k: len_bad_objects[k],
            dest,
            expected_etag="etag-len",
            expected_release_id=bundle.release_id,
            verify_member_bytes=False,
            verify_member_head=False,
        )

    # Corrupted OCF header in manifest_list (even with re-pinned release.manifest.json SHA-256) fails closed
    corrupt_ml = b"BAD!" + by_kind["manifest_list"].data[4:]
    corrupt_man = deepcopy(man_doc)
    for ca in corrupt_man["catalog_artifacts"]:
        if ca["name"] == by_kind["manifest_list"].rel_key:
            ca["size"] = len(corrupt_ml)
            ca["sha256"] = sha256(corrupt_ml).hexdigest()
            ca["blake3"] = blake3(corrupt_ml).hexdigest()
    corrupt_man_bytes = dp._canonical_json_bytes(corrupt_man)
    corrupt_ptr = json.loads(bundle.plan.pointer_bytes.decode("utf-8"))
    corrupt_ptr["release_manifest"]["size"] = len(corrupt_man_bytes)
    corrupt_ptr["release_manifest"]["sha256"] = sha256(corrupt_man_bytes).hexdigest()
    corrupt_ptr["release_manifest"]["blake3"] = blake3(corrupt_man_bytes).hexdigest()
    corrupt_ptr_bytes = dp._canonical_json_bytes(corrupt_ptr)

    corrupt_objects = dict(objects)
    corrupt_objects[dest.pointer_key] = (corrupt_ptr_bytes, '"etag-corrupt"')
    corrupt_objects[corrupt_ptr["release_manifest"]["remote_key"]] = (corrupt_man_bytes, '"etag-man-c"')
    corrupt_objects[ml_rkey] = (corrupt_ml, '"etag-ml-c"')
    with pytest.raises(CatalogError, match="Invalid Avro OCF magic header"):
        dp.verify_http_consumer_readback(
            lambda k: corrupt_objects[k],
            dest,
            expected_etag="etag-corrupt",
            expected_release_id=bundle.release_id,
            verify_member_bytes=False,
            verify_member_head=False,
        )

    # Foreign-origin manifest_path (https://attacker.example/{man_rkey}) rejected fail-closed!
    man_rkey = f"{dest.release_prefix}/{bundle.release_id}/{by_kind['manifest'].rel_key}"
    attacker_man_url = f"https://attacker.example/{man_rkey}"
    attacker_rec = b"".join(
        [
            ia._avro_encode_string(attacker_man_url),
            ia._avro_encode_long(len(by_kind["manifest"].data)),
            ia._avro_encode_int(0),
            ia._avro_encode_int(0),
            ia._avro_encode_long(1),
            ia._avro_encode_long(1),
            ia._avro_encode_long(ml_decoded["added_snapshot_id"]),
            ia._avro_encode_int(3),
            ia._avro_encode_int(0),
            ia._avro_encode_int(0),
            ia._avro_encode_long(5),
            ia._avro_encode_long(0),
            ia._avro_encode_long(0),
            ia._avro_encode_union(1, ia._avro_encode_array(())),
        ]
    )
    attacker_ml = ia._avro_encode_ocf(
        bad_ml_ocf["schema"],
        [attacker_rec],
        extra_meta={k: v for k, v in bad_ml_ocf["metadata"].items() if not k.startswith("avro.")},
    )
    attacker_man_doc = deepcopy(man_doc)
    for ca in attacker_man_doc["catalog_artifacts"]:
        if ca["name"] == by_kind["manifest_list"].rel_key:
            ca["size"] = len(attacker_ml)
            ca["sha256"] = sha256(attacker_ml).hexdigest()
            ca["blake3"] = blake3(attacker_ml).hexdigest()
    attacker_man_bytes = dp._canonical_json_bytes(attacker_man_doc)
    attacker_ptr = json.loads(bundle.plan.pointer_bytes.decode("utf-8"))
    attacker_ptr["release_manifest"]["size"] = len(attacker_man_bytes)
    attacker_ptr["release_manifest"]["sha256"] = sha256(attacker_man_bytes).hexdigest()
    attacker_ptr["release_manifest"]["blake3"] = blake3(attacker_man_bytes).hexdigest()
    attacker_ptr_bytes = dp._canonical_json_bytes(attacker_ptr)
    attacker_objects = dict(objects)
    attacker_objects[dest.pointer_key] = (attacker_ptr_bytes, '"etag-att"')
    attacker_objects[attacker_ptr["release_manifest"]["remote_key"]] = (attacker_man_bytes, '"etag-man-a"')
    attacker_objects[ml_rkey] = (attacker_ml, '"etag-ml-a"')
    with pytest.raises(ValueError, match="not staged in catalog_artifacts"):
        dp.verify_http_consumer_readback(
            lambda k: attacker_objects[k],
            dest,
            expected_etag="etag-att",
            expected_release_id=bundle.release_id,
            verify_member_bytes=False,
            verify_member_head=False,
        )

    # Foreign-origin manifest_list URL (https://attacker.example/{ml_rkey}) rejected fail-closed!
    foreign_ml_url = f"https://attacker.example/{ml_rkey}"
    foreign_meta_doc = json.loads(snap.metadata_bytes.decode("utf-8"))  # type: ignore[union-attr]
    foreign_meta_doc["snapshots"][0]["manifest-list"] = foreign_ml_url
    foreign_meta_bytes = (json_dumps(foreign_meta_doc, sort_keys=True) + "\n").encode("utf-8")
    foreign_meta_sha = sha256(foreign_meta_bytes).hexdigest()
    foreign_man_doc = deepcopy(man_doc)
    foreign_man_doc["iceberg_snapshots"][0]["manifest_list"] = foreign_ml_url
    foreign_man_doc["iceberg_snapshots"][0]["metadata_sha256"] = foreign_meta_sha
    foreign_man_doc["logical_tables"][0]["iceberg_snapshot"]["manifest_list"] = foreign_ml_url
    foreign_man_doc["logical_tables"][0]["iceberg_snapshot"]["metadata_sha256"] = foreign_meta_sha
    meta_rkey = man_doc["iceberg_snapshots"][0]["remote_key"]
    cat_doc_mut = json.loads(objects[f"{dest.release_prefix}/{bundle.release_id}/catalog/catalog.ddk.json"][0])
    cat_doc_mut["representations"][0]["icebergSnapshot"]["manifestList"] = foreign_ml_url
    cat_doc_mut["representations"][0]["icebergSnapshot"]["metadataSha256"] = foreign_meta_sha
    cat_bytes_mut = (json_dumps(cat_doc_mut, sort_keys=True) + "\n").encode("utf-8")
    lock_doc_mut = json.loads(objects[f"{dest.release_prefix}/{bundle.release_id}/catalog/catalog.lock.json"][0])
    lock_doc_mut["icebergSnapshots"][0]["manifestList"] = foreign_ml_url
    lock_doc_mut["icebergSnapshots"][0]["metadataSha256"] = foreign_meta_sha
    for row in lock_doc_mut.get("extensions", {}).get("urn:ddk:catalog:output-set", ()):
        if isinstance(row, dict) and row.get("path") == "catalog.ddk.json":
            row["sha256"] = sha256(cat_bytes_mut).hexdigest()
    lock_bytes_mut = (json_dumps(lock_doc_mut, sort_keys=True) + "\n").encode("utf-8")
    for ca in foreign_man_doc["catalog_artifacts"]:
        if ca["remote_key"] == meta_rkey:
            ca["size"] = len(foreign_meta_bytes)
            ca["sha256"] = foreign_meta_sha
            ca["blake3"] = blake3(foreign_meta_bytes).hexdigest()
        elif ca["name"] == "catalog.ddk.json":
            ca["size"] = len(cat_bytes_mut)
            ca["sha256"] = sha256(cat_bytes_mut).hexdigest()
            ca["blake3"] = blake3(cat_bytes_mut).hexdigest()
        elif ca["name"] == "catalog.lock.json":
            ca["size"] = len(lock_bytes_mut)
            ca["sha256"] = sha256(lock_bytes_mut).hexdigest()
            ca["blake3"] = blake3(lock_bytes_mut).hexdigest()
    foreign_man_bytes = dp._canonical_json_bytes(foreign_man_doc)
    foreign_ptr = json.loads(bundle.plan.pointer_bytes.decode("utf-8"))
    foreign_ptr["iceberg_snapshots"][0]["manifest_list"] = foreign_ml_url
    foreign_ptr["iceberg_snapshots"][0]["metadata_sha256"] = foreign_meta_sha
    foreign_ptr["release_manifest"]["size"] = len(foreign_man_bytes)
    foreign_ptr["release_manifest"]["sha256"] = sha256(foreign_man_bytes).hexdigest()
    foreign_ptr["release_manifest"]["blake3"] = blake3(foreign_man_bytes).hexdigest()
    foreign_ptr_bytes = dp._canonical_json_bytes(foreign_ptr)
    foreign_objects = dict(objects)
    foreign_objects[dest.pointer_key] = (foreign_ptr_bytes, '"etag-for"')
    foreign_objects[foreign_ptr["release_manifest"]["remote_key"]] = (foreign_man_bytes, '"etag-man-f"')
    foreign_objects[meta_rkey] = (foreign_meta_bytes, '"etag-meta-f"')
    foreign_objects[f"{dest.release_prefix}/{bundle.release_id}/catalog/catalog.ddk.json"] = (cat_bytes_mut, '"etag-cat-f"')
    foreign_objects[f"{dest.release_prefix}/{bundle.release_id}/catalog/catalog.lock.json"] = (lock_bytes_mut, '"etag-lock-f"')
    with pytest.raises(ValueError, match="foreign HTTP origin"):
        dp.verify_http_consumer_readback(
            lambda k: foreign_objects[k],
            dest,
            expected_etag="etag-for",
            expected_release_id=bundle.release_id,
            verify_member_bytes=False,
            verify_member_head=False,
        )

    # Invalid IcebergTableSnapshotSpec avro_artifacts rejected in __post_init__ (P1-2 invariants)
    with pytest.raises(CatalogError, match="Unsafe remote publication relative path"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            avro_artifacts=(
                dp.IcebergAvroArtifact(
                    table_name="projected_relationships",
                    kind="manifest",
                    rel_key="../escape.avro",
                    url="https://data.example.test/escape.avro",
                    data=by_kind["manifest"].data,
                    sha256=by_kind["manifest"].sha256,
                ),
            ),
        )

    # Duplicate rel_key within same snapshot fails in __post_init__
    with pytest.raises(CatalogError, match="Duplicate Iceberg Avro artifact rel_key"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            avro_artifacts=(by_kind["manifest"], by_kind["manifest"]),
        )

    # rel_key not ending in .avro fails in __post_init__
    with pytest.raises(CatalogError, match="must end with '\\.avro'"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            avro_artifacts=(
                dp.IcebergAvroArtifact(
                    table_name="projected_relationships",
                    kind="manifest",
                    rel_key="iceberg/projected_relationships/metadata/manifest.json",
                    url="https://data.example.test/iceberg/projected_relationships/metadata/manifest.json",
                    data=by_kind["manifest"].data,
                    sha256=by_kind["manifest"].sha256,
                ),
            ),
        )

    # rel_key colliding with snapshot remote_rel_key fails in __post_init__
    with pytest.raises(CatalogError, match="collides with snapshot remote_rel_key"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            remote_rel_key=by_kind["manifest"].rel_key,
            avro_artifacts=(by_kind["manifest"],),
        )

    # url not ending with rel_key fails in __post_init__
    with pytest.raises(CatalogError, match="does not end with rel_key"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            avro_artifacts=(
                dp.IcebergAvroArtifact(
                    table_name="projected_relationships",
                    kind="manifest",
                    rel_key="iceberg/projected_relationships/metadata/m1.avro",
                    url="https://data.example.test/iceberg/projected_relationships/metadata/other.avro",
                    data=by_kind["manifest"].data,
                    sha256=by_kind["manifest"].sha256,
                ),
            ),
        )

    # table_name mismatch fails in __post_init__
    with pytest.raises(CatalogError, match="disagrees with snapshot table_name"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name="projected_relationships",
            avro_artifacts=(
                dp.IcebergAvroArtifact(
                    table_name="other_table",
                    kind="manifest",
                    rel_key=by_kind["manifest"].rel_key,
                    url=by_kind["manifest"].url,
                    data=by_kind["manifest"].data,
                    sha256=by_kind["manifest"].sha256,
                ),
            ),
        )

    # More than one manifest_list artifact fails in __post_init__
    ml2_rel = "iceberg/projected_relationships/metadata/snap-dup2.avro"
    with pytest.raises(CatalogError, match="more than one manifest_list artifact"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            avro_artifacts=(
                by_kind["manifest_list"],
                dp.IcebergAvroArtifact(
                    table_name="projected_relationships",
                    kind="manifest_list",
                    rel_key=ml2_rel,
                    url=f"https://data.example.test/{ml2_rel}",
                    data=by_kind["manifest_list"].data,
                    sha256=by_kind["manifest_list"].sha256,
                ),
            ),
        )

    # manifest_list artifact URL mismatching snap.manifest_list fails in __post_init__
    with pytest.raises(CatalogError, match="disagrees with snapshot manifest_list"):
        dp.IcebergTableSnapshotSpec(
            metadata_location=snap.metadata_location,
            metadata_sha256=snap.metadata_sha256,
            snapshot_id=snap.snapshot_id,
            schema_id=snap.schema_id,
            manifest_list=snap.manifest_list,
            table_name=snap.table_name,
            avro_artifacts=(
                dp.IcebergAvroArtifact(
                    table_name="projected_relationships",
                    kind="manifest_list",
                    rel_key=ml2_rel,
                    url=f"https://data.example.test/{ml2_rel}",
                    data=by_kind["manifest_list"].data,
                    sha256=by_kind["manifest_list"].sha256,
                ),
            ),
        )

    # P1-1: build_remote_publication_plan preserves avro_artifacts when snap.table_name is None!
    unlabeled_snap = dp.IcebergTableSnapshotSpec(
        metadata_location=snap.metadata_location,
        metadata_sha256=snap.metadata_sha256,
        snapshot_id=snap.snapshot_id,
        schema_id=snap.schema_id,
        manifest_list=snap.manifest_list,
        table_name=None,
        table_uuid=snap.table_uuid,
        metadata_bytes=snap.metadata_bytes,
        remote_rel_key=snap.remote_rel_key,
        avro_artifacts=snap.avro_artifacts,
    )
    unlabeled_plan = dp.build_remote_publication_plan(
        job_inputs={
            "dataset": "demo",
            "expected_epoch": 1,
            "expected_selection_revision": 1,
            "job_request_digest": "a" * 64,
            "policy_id": "urn:test:policy:1",
            "candidate": {"manifest": {"digest": "b" * 64}},
            "accepted_qualification": {"status": "passed"},
            "completed_outputs": {
                "rel_lobbies_00": {"sha256": s0["sha256"], "size": s0["size"], "rows": s0["rows"]},
            },
        },
        catalog_release=bundle.catalog_release,
        logical_tables=[
            dp.LogicalTableSpec(
                table_name="projected_relationships",
                partition_keys=("relationship_type", "shard_bucket"),
                members=(
                    dp.LogicalTableMemberSpec(
                        output_name="rel_lobbies_00",
                        partition_values={"relationship_type": "lobbies_for", "shard_bucket": "00"},
                        remote_rel_key=members[0].remote_key,
                        preserve_remote_key=True,
                    ),
                ),
                iceberg_snapshot=unlabeled_snap,
            )
        ],
        destination=dest,
        operation="op-unlabeled-snap",
        expected_pointer=dp.ExpectedPointer.absent(),
        release_id=bundle.release_id,
    )
    unlabeled_art_names = {a["name"] for a in unlabeled_plan.publish_command["catalog_artifacts"]}
    assert by_kind["manifest"].rel_key in unlabeled_art_names
    assert by_kind["manifest_list"].rel_key in unlabeled_art_names

    # Duplicate avro rel_key across two different tables fails closed in build_remote_publication_plan
    second_meta_doc = json.loads(snap.metadata_bytes.decode("utf-8"))  # type: ignore[union-attr]
    second_meta_doc["location"] = second_meta_doc["location"] + "_copy"
    second_meta_bytes = (json_dumps(second_meta_doc, sort_keys=True) + "\n").encode("utf-8")
    second_snap = dp.IcebergTableSnapshotSpec(
        metadata_location=snap.metadata_location + ".second",
        metadata_sha256=sha256(second_meta_bytes).hexdigest(),
        snapshot_id=snap.snapshot_id,
        schema_id=snap.schema_id,
        manifest_list=snap.manifest_list,
        table_name="projected_relationships_copy",
        table_uuid=snap.table_uuid,
        metadata_bytes=second_meta_bytes,
        remote_rel_key="iceberg/projected_relationships_copy/metadata/v2.metadata.json",
        avro_artifacts=(
            dp.IcebergAvroArtifact(
                table_name="projected_relationships_copy",
                kind="manifest",
                rel_key=by_kind["manifest"].rel_key,
                url=by_kind["manifest"].url,
                data=by_kind["manifest"].data,
                sha256=by_kind["manifest"].sha256,
            ),
        ),
    )
    with pytest.raises(CatalogError, match="Duplicate remote key"):
        dp.build_remote_publication_plan(
            job_inputs={
                "dataset": "demo",
                "expected_epoch": 1,
                "expected_selection_revision": 1,
                "job_request_digest": "a" * 64,
                "policy_id": "urn:test:policy:1",
                "candidate": {"manifest": {"digest": "b" * 64}},
                "accepted_qualification": {"status": "passed"},
                "completed_outputs": {
                    "rel_lobbies_00": {"sha256": s0["sha256"], "size": s0["size"], "rows": s0["rows"]},
                    "rel_lobbies_01": {"sha256": s1["sha256"], "size": s1["size"], "rows": s1["rows"]},
                },
            },
            catalog_release=bundle.catalog_release,
            logical_tables=[
                dp.LogicalTableSpec(
                    table_name="projected_relationships",
                    partition_keys=("relationship_type", "shard_bucket"),
                    members=(
                        dp.LogicalTableMemberSpec(
                            output_name="rel_lobbies_00",
                            partition_values={"relationship_type": "lobbies_for", "shard_bucket": "00"},
                            remote_rel_key=members[0].remote_key,
                            preserve_remote_key=True,
                        ),
                    ),
                    iceberg_snapshot=snap,
                ),
                dp.LogicalTableSpec(
                    table_name="projected_relationships_copy",
                    partition_keys=("relationship_type", "shard_bucket"),
                    members=(
                        dp.LogicalTableMemberSpec(
                            output_name="rel_lobbies_01",
                            partition_values={"relationship_type": "lobbies_for", "shard_bucket": "01"},
                            remote_rel_key=members[1].remote_key,
                            preserve_remote_key=True,
                        ),
                    ),
                    iceberg_snapshot=second_snap,
                ),
            ],
            destination=dest,
            operation="op-dup-avro-cross-table",
            expected_pointer=dp.ExpectedPointer.absent(),
            release_id=bundle.release_id,
        )

    # P2-5: _read_member_footer_stats_for_bundle fails cleanly with CatalogError when local_path missing and storage=None
    with pytest.raises(CatalogError, match="Neither an existing local_path .* nor storage"):
        dp._read_member_footer_stats_for_bundle(
            ext_table,
            members[0],
            props,
            local_path=tmp_path / "does-not-exist.parquet",
            storage=None,
            strict_column_count=True,
        )


def _duckdb_iceberg_conn():
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect(":memory:")
    try:
        con.execute("LOAD iceberg;")
    except Exception:
        try:
            con.execute("INSTALL iceberg; LOAD iceberg;")
        except Exception as exc:
            pytest.skip(f"DuckDB iceberg extension unavailable: {exc}")
    return con


def test_duckdb_iceberg_scan_unpartitioned_list_columns_parity(tmp_path: Path) -> None:
    """Live DuckDB iceberg_scan() & iceberg_metadata() parity on unpartitioned zero-copy Parquet with list<string>."""
    con = _duckdb_iceberg_conn()

    # Zero-copy Parquet WITHOUT Parquet field_id metadata (relying on schema.name-mapping.default)
    pq_path = tmp_path / "data" / "person_crosswalk.parquet"
    tbl = pa.table(
        {
            "person_id": pa.array(["person:001", "person:002", "person:003", "person:004"], type=pa.string()),
            "canonical_name": pa.array(["Alice Adams", "Bob Brown", "Carol Chen", "Dan Diaz"], type=pa.string()),
            "fec_candidate_ids": pa.array(
                [["H0CA01001", "S2CA00099"], [], None, ["P80001234"]],
                type=pa.list_(pa.string()),
            ),
            "icpsr_ids": pa.array(
                [["14001"], ["21502", "21503"], [], None],
                type=pa.list_(pa.string()),
            ),
            "birth_year": pa.array([1965, 1972, None, 1980], type=pa.int64()),
        }
    )
    info = _write_pq(pq_path, tbl)
    props = [
        {"name": "person_id", "logicalType": "string", "required": True},
        {"name": "canonical_name", "logicalType": "string", "required": True},
        {"name": "fec_candidate_ids", "logicalType": "array", "items": {"logicalType": "string", "required": False}, "required": False},
        {"name": "icpsr_ids", "logicalType": "array", "items": {"logicalType": "string", "required": False}, "required": False},
        {"name": "birth_year", "logicalType": "integer", "required": False},
    ]

    leaf_ids = dp.iceberg_leaf_field_ids(props)
    assert leaf_ids == (1, 2, 4, 6, 7)
    fstats = dp.read_parquet_footer_stats(
        local_path=pq_path,
        remote_key="person_crosswalk.parquet",
        expected_size=info["size"],
        leaf_field_ids=leaf_ids,
    )

    table_dir = tmp_path / "iceberg" / "person_crosswalk"
    meta_dir = table_dir / "metadata"
    meta_path = meta_dir / "v1.metadata.json"
    man_path = meta_dir / "manifest-v1.avro"
    ml_path = meta_dir / "snap-v1.avro"

    snap = dp.synthesize_iceberg_v2_snapshot(
        table_name="person_crosswalk",
        properties=props,
        table_location=str(table_dir),
        metadata_location=str(meta_path),
        table_uuid="22222222-2222-4222-8222-222222222222",
        snapshot_id=1001,
        timestamp_ms=1730000000000,
        manifest_list=str(ml_path),
        metadata_out_path=meta_path,
        default_integer="long",
        include_name_mapping=True,
        data_files=[
            dp.IcebergDataFileSpec(
                file_path=str(pq_path),
                file_size_in_bytes=info["size"],
                record_count=info["rows"],
                footer_stats=fstats,
            )
        ],
        manifest_url=str(man_path),
        manifest_rel_key="iceberg/person_crosswalk/metadata/manifest-v1.avro",
        manifest_list_rel_key="iceberg/person_crosswalk/metadata/snap-v1.avro",
    )
    by_kind = {a.kind: a for a in snap.avro_artifacts}
    man_path.write_bytes(by_kind["manifest"].data)
    ml_path.write_bytes(by_kind["manifest_list"].data)

    # Exact row/column parity including non-NULL list<string> readback!
    ice_rows = con.execute(
        f"SELECT person_id, canonical_name, fec_candidate_ids, icpsr_ids, birth_year "
        f"FROM iceberg_scan('{meta_path}') ORDER BY person_id"
    ).fetchall()
    pq_rows = con.execute(
        f"SELECT person_id, canonical_name, fec_candidate_ids, icpsr_ids, birth_year "
        f"FROM read_parquet('{pq_path}') ORDER BY person_id"
    ).fetchall()
    assert ice_rows == pq_rows
    assert ice_rows[0][2] == ["H0CA01001", "S2CA00099"]
    assert ice_rows[1][3] == ["21502", "21503"]
    assert ice_rows[2][2] is None
    assert ice_rows[3][2] == ["P80001234"]

    # iceberg_metadata() parity
    meta_rows = con.execute(
        f"SELECT status, file_path, record_count FROM iceberg_metadata('{meta_path}')"
    ).fetchall()
    assert len(meta_rows) == 1
    assert meta_rows[0][0] == "ADDED"
    assert meta_rows[0][1] == str(pq_path)
    assert meta_rows[0][2] == 4


def test_duckdb_iceberg_scan_multi_file_identity_partitioned_with_virtual_shard_bucket(tmp_path: Path) -> None:
    """Live DuckDB iceberg_scan() & iceberg_metadata() parity on multi-shard identity-partitioned table."""
    con = _duckdb_iceberg_conn()

    props = [
        {"name": "edge_id", "logicalType": "string", "required": True},
        {"name": "subject_entity_id", "logicalType": "string", "required": True},
        {"name": "object_entity_id", "logicalType": "string", "required": True},
        {"name": "relationship_type", "logicalType": "string", "required": True},
        {"name": "tags", "logicalType": "array", "items": {"logicalType": "string", "required": False}, "required": False},
        {"name": "weight", "logicalType": "integer", "required": True},
    ]
    contract = _odcs_contract("urn:test:contract:projected_relationships", "projected_relationships", props)

    # 3 Parquet shards: 2 sharing relationship_type='lobbies_for' (shard_bucket 00 & 01), 1 with 'director_of' (00)
    # Domain column `relationship_type` stays physically inside every Parquet part (hive_partitioning=false).
    p_lob_00 = _write_pq(
        tmp_path / "parts" / "relationship_type=lobbies_for" / "shard_bucket=00" / "part-00.parquet",
        pa.table(
            {
                "edge_id": pa.array(["e1", "e2"], type=pa.string()),
                "subject_entity_id": pa.array(["person:1", "person:2"], type=pa.string()),
                "object_entity_id": pa.array(["org:10", "org:11"], type=pa.string()),
                "relationship_type": pa.array(["lobbies_for", "lobbies_for"], type=pa.string()),
                "tags": pa.array([["lda", "q1"], ["lda"]], type=pa.list_(pa.string())),
                "weight": pa.array([10, 20], type=pa.int64()),
            }
        ),
    )
    p_lob_01 = _write_pq(
        tmp_path / "parts" / "relationship_type=lobbies_for" / "shard_bucket=01" / "part-01.parquet",
        pa.table(
            {
                "edge_id": pa.array(["e3", "e4"], type=pa.string()),
                "subject_entity_id": pa.array(["person:3", "person:4"], type=pa.string()),
                "object_entity_id": pa.array(["org:12", "org:13"], type=pa.string()),
                "relationship_type": pa.array(["lobbies_for", "lobbies_for"], type=pa.string()),
                "tags": pa.array([None, ["lda", "q2"]], type=pa.list_(pa.string())),
                "weight": pa.array([30, 40], type=pa.int64()),
            }
        ),
    )
    p_dir_00 = _write_pq(
        tmp_path / "parts" / "relationship_type=director_of" / "shard_bucket=00" / "part-02.parquet",
        pa.table(
            {
                "edge_id": pa.array(["e5"], type=pa.string()),
                "subject_entity_id": pa.array(["person:5"], type=pa.string()),
                "object_entity_id": pa.array(["org:99"], type=pa.string()),
                "relationship_type": pa.array(["director_of"], type=pa.string()),
                "tags": pa.array([["sec", "form4"]], type=pa.list_(pa.string())),
                "weight": pa.array([99], type=pa.int64()),
            }
        ),
    )

    leaf_ids = dp.iceberg_leaf_field_ids(props)
    assert leaf_ids == (1, 2, 3, 4, 6, 7)

    # First verify DDK external generation bundle emits unique (relationship_type, shard_bucket) DDK members
    # AND single identity(relationship_type) Iceberg partition spec!
    bdir = tmp_path / "bundle"
    dest = dp.RemoteDestination(
        owned_prefix="s3://test-bucket/ddk-catalogs/spicyentities",
        release_prefix="ddk-catalogs/spicyentities/releases",
        pointer_key="ddk-catalogs/spicyentities/current.json",
        properties={"public_base_url": "https://data.example.test", "bucket": "test-bucket"},
    )
    rel_keys = (
        "parts/relationship_type=lobbies_for/shard_bucket=00/part-00.parquet",
        "parts/relationship_type=lobbies_for/shard_bucket=01/part-01.parquet",
        "parts/relationship_type=director_of/shard_bucket=00/part-02.parquet",
    )
    ext_table = dp.ExternalTableSpec(
        table_name="projected_relationships",
        contract=contract,
        partition_keys=("relationship_type", "shard_bucket"),
        default_integer="long",
        members=(
            dp.ExternalParquetObjectSpec(
                table_name="projected_relationships",
                remote_key=rel_keys[0],
                sha256=p_lob_00["sha256"],
                size=p_lob_00["size"],
                rows=p_lob_00["rows"],
                partition_values={"relationship_type": "lobbies_for", "shard_bucket": "00"},
            ),
            dp.ExternalParquetObjectSpec(
                table_name="projected_relationships",
                remote_key=rel_keys[1],
                sha256=p_lob_01["sha256"],
                size=p_lob_01["size"],
                rows=p_lob_01["rows"],
                partition_values={"relationship_type": "lobbies_for", "shard_bucket": "01"},
            ),
            dp.ExternalParquetObjectSpec(
                table_name="projected_relationships",
                remote_key=rel_keys[2],
                sha256=p_dir_00["sha256"],
                size=p_dir_00["size"],
                rows=p_dir_00["rows"],
                partition_values={"relationship_type": "director_of", "shard_bucket": "00"},
            ),
        ),
    )
    bundle = dp.build_external_generation_bundle(
        dataset="spicyentities",
        tables=[ext_table],
        destination=dest,
        output_dir=tmp_path / "catalog",
        bundle_dir=bdir,
        observed_at="2026-12-23T00:00:00Z",
        local_parquet_paths={
            rel_keys[0]: p_lob_00["path"],
            rel_keys[1]: p_lob_01["path"],
            rel_keys[2]: p_dir_00["path"],
        },
        emit_iceberg_avro=True,
    )
    man_doc = json.loads(bundle.plan.manifest_bytes.decode("utf-8"))
    ddk_pvals = [m["partition_values"] for m in man_doc["logical_tables"][0]["members"]]
    assert ddk_pvals == [
        {"relationship_type": "lobbies_for", "shard_bucket": "00"},
        {"relationship_type": "lobbies_for", "shard_bucket": "01"},
        {"relationship_type": "director_of", "shard_bucket": "00"},
    ]
    bundle_snap = bundle.iceberg_snapshots[0]
    bundle_ml = dp.decode_iceberg_manifest_list(next(a.data for a in bundle_snap.avro_artifacts if a.kind == "manifest_list"))[0]
    assert bundle_ml["added_files_count"] == 3
    assert bundle_ml["added_rows_count"] == 5
    assert bundle_ml["partitions"] == [
        {"contains_null": False, "contains_nan": None, "lower_bound": b"director_of", "upper_bound": b"lobbies_for"}
    ]
    bundle_dfs = dp.decode_iceberg_manifest_data_files(next(a.data for a in bundle_snap.avro_artifacts if a.kind == "manifest"))
    assert [d["partition"] for d in bundle_dfs] == [
        {"relationship_type": "lobbies_for"},
        {"relationship_type": "lobbies_for"},
        {"relationship_type": "director_of"},
    ]

    # Now synthesize local-path Iceberg snapshot with the exact same partition_keys=("relationship_type", "shard_bucket")
    # and run live DuckDB 1.5.6 iceberg_scan() + partition pruning + iceberg_metadata()!
    table_dir = tmp_path / "local_iceberg" / "iceberg" / "projected_relationships"
    meta_dir = table_dir / "metadata"
    meta_path = meta_dir / "v1.metadata.json"
    man_path = meta_dir / "manifest-v1.avro"
    ml_path = meta_dir / "snap-v1.avro"

    data_files = [
        dp.IcebergDataFileSpec(
            file_path=str(pinfo["path"]),
            file_size_in_bytes=pinfo["size"],
            record_count=pinfo["rows"],
            partition_values=pvals,
            footer_stats=dp.read_parquet_footer_stats(
                local_path=pinfo["path"],
                remote_key=str(pinfo["path"].name),
                expected_size=pinfo["size"],
                leaf_field_ids=leaf_ids,
            ),
        )
        for pinfo, pvals in (
            (p_lob_00, {"relationship_type": "lobbies_for", "shard_bucket": "00"}),
            (p_lob_01, {"relationship_type": "lobbies_for", "shard_bucket": "01"}),
            (p_dir_00, {"relationship_type": "director_of", "shard_bucket": "00"}),
        )
    ]

    local_snap = dp.synthesize_iceberg_v2_snapshot(
        table_name="projected_relationships",
        properties=props,
        table_location=str(table_dir),
        metadata_location=str(meta_path),
        table_uuid="33333333-3333-4333-8333-333333333333",
        snapshot_id=2002,
        timestamp_ms=1730000000000,
        manifest_list=str(ml_path),
        partition_keys=("relationship_type", "shard_bucket"),
        metadata_out_path=meta_path,
        default_integer="long",
        include_name_mapping=True,
        data_files=data_files,
        manifest_url=str(man_path),
        manifest_rel_key="iceberg/projected_relationships/metadata/manifest-v1.avro",
        manifest_list_rel_key="iceberg/projected_relationships/metadata/snap-v1.avro",
    )
    by_kind = {a.kind: a for a in local_snap.avro_artifacts}
    man_path.write_bytes(by_kind["manifest"].data)
    ml_path.write_bytes(by_kind["manifest_list"].data)

    # 1. Full scan parity across all 3 shards (including list<string> column!)
    ice_all = con.execute(
        f"SELECT edge_id, subject_entity_id, object_entity_id, relationship_type, tags, weight "
        f"FROM iceberg_scan('{meta_path}') ORDER BY edge_id"
    ).fetchall()
    pq_all = con.execute(
        f"SELECT edge_id, subject_entity_id, object_entity_id, relationship_type, tags, weight "
        f"FROM read_parquet(['{p_lob_00['path']}', '{p_lob_01['path']}', '{p_dir_00['path']}'], hive_partitioning=false) "
        f"ORDER BY edge_id"
    ).fetchall()
    assert ice_all == pq_all
    assert len(ice_all) == 5

    # 2. Identity partition filter for 'lobbies_for' reads BOTH shard_bucket=00 & shard_bucket=01 (4 rows)
    lobbies_rows = con.execute(
        f"SELECT edge_id, relationship_type, tags, weight "
        f"FROM iceberg_scan('{meta_path}') WHERE relationship_type = 'lobbies_for' ORDER BY edge_id"
    ).fetchall()
    assert [r[0] for r in lobbies_rows] == ["e1", "e2", "e3", "e4"]
    assert lobbies_rows[0][2] == ["lda", "q1"]
    assert lobbies_rows[2][2] is None
    assert lobbies_rows[3][2] == ["lda", "q2"]

    # 3. Identity partition filter for 'director_of' prunes to the 1 shard (1 row)
    director_rows = con.execute(
        f"SELECT edge_id, relationship_type, tags, weight "
        f"FROM iceberg_scan('{meta_path}') WHERE relationship_type = 'director_of' ORDER BY edge_id"
    ).fetchall()
    assert director_rows == [("e5", "director_of", ["sec", "form4"], 99)]

    # 4. Out-of-bounds partition filter prunes cleanly to 0 rows
    empty_rows = con.execute(
        f"SELECT edge_id FROM iceberg_scan('{meta_path}') WHERE relationship_type = 'zzz_missing'"
    ).fetchall()
    assert empty_rows == []

    # 5. iceberg_metadata() reports all 3 data files with exact record counts
    meta_rows = con.execute(
        f"SELECT status, file_path, record_count FROM iceberg_metadata('{meta_path}') ORDER BY file_path"
    ).fetchall()
    assert len(meta_rows) == 3
    assert all(r[0] == "ADDED" for r in meta_rows)
    assert sum(r[2] for r in meta_rows) == 5

    # 6. Physical partition pruning proof: removing unqueried lobbies_for Parquet files still succeeds
    # when querying WHERE relationship_type = 'director_of' because DuckDB prunes via r102 partition values!
    p_lob_00["path"].unlink()
    p_lob_01["path"].unlink()
    pruned_rows = con.execute(
        f"SELECT edge_id, relationship_type, tags, weight "
        f"FROM iceberg_scan('{meta_path}') WHERE relationship_type = 'director_of' ORDER BY edge_id"
    ).fetchall()
    assert pruned_rows == [("e5", "director_of", ["sec", "form4"], 99)]
