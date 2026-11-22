"""Tests for Apache Iceberg v2 table snapshots, fast footer/snapshot admission, and PyArrow pushdown."""

from __future__ import annotations

from hashlib import md5, sha256
import json
from pathlib import Path

from blake3 import blake3
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog import build_catalog
from ddk.catalog_access import CatalogError, serve_catalog_read
from ddk.catalog_delivery import export_frozen_catalog_release
from ddk.catalog_query import (
    DEFAULT_MAX_INPUT_BYTES,
    _verify_and_read_schema,
    compute_parquet_footer_sha256,
)
from ddk.documents import validate_document
from ddk.locks import verify_remote_release_lock_pin
from ddk.publication import (
    ExpectedPointer,
    IcebergTableSnapshotSpec,
    LogicalTableMemberSpec,
    LogicalTableSpec,
    POINTER_SCHEMA_VERSION,
    RemoteDestination,
    bind_iceberg_snapshots_to_lock,
    build_remote_publication_plan,
    inspect_iceberg_table_metadata,
    verify_http_consumer_readback,
)


SAMPLE_ICEBERG_V2_METADATA = {
    "format-version": 2,
    "table-uuid": "9c12d441-03fe-4693-9a96-a0705ddf69c1",
    "location": "s3://warehouse/congress/bills",
    "last-sequence-number": 4,
    "last-updated-ms": 1730000000000,
    "last-column-id": 3,
    "current-schema-id": 1,
    "schemas": [
        {
            "type": "struct",
            "schema-id": 0,
            "fields": [
                {"id": 1, "name": "bill_id", "required": True, "type": "string"},
            ],
        },
        {
            "type": "struct",
            "schema-id": 1,
            "fields": [
                {"id": 1, "name": "bill_id", "required": True, "type": "string", "doc": "Canonical bill identifier"},
                {"id": 2, "name": "congress", "required": True, "type": "int"},
                {"id": 3, "name": "title", "required": False, "type": "string"},
            ],
        },
    ],
    "default-spec-id": 0,
    "partition-specs": [{"spec-id": 0, "fields": []}],
    "last-partition-id": 999,
    "default-sort-order-id": 0,
    "sort-orders": [{"order-id": 0, "fields": []}],
    "current-snapshot-id": 7051579356916758811,
    "snapshots": [
        {
            "snapshot-id": 7051579356916758811,
            "sequence-number": 4,
            "timestamp-ms": 1730000000000,
            "manifest-list": "s3://warehouse/congress/bills/metadata/snap-7051579356916758811-1.avro",
            "summary": {"operation": "append", "added-records": "1250"},
            "schema-id": 1,
        }
    ],
}


def test_inspect_iceberg_v2_metadata_extracts_snapshot_and_schema_fields(tmp_path):
    raw = (json.dumps(SAMPLE_ICEBERG_V2_METADATA, sort_keys=True) + "\n").encode("utf-8")
    meta_file = tmp_path / "00004-uuid.metadata.json"
    meta_file.write_bytes(raw)

    for source in (raw, meta_file, str(meta_file)):
        info = inspect_iceberg_table_metadata(source)
        assert info["table-uuid"] == "9c12d441-03fe-4693-9a96-a0705ddf69c1"
        assert info["current-snapshot-id"] == 7051579356916758811
        assert info["current-schema-id"] == 1
        assert info["manifest-list"] == "s3://warehouse/congress/bills/metadata/snap-7051579356916758811-1.avro"
        assert info["metadata_sha256"] == sha256(raw).hexdigest()
        assert [f["name"] for f in info["fields"]] == ["bill_id", "congress", "title"]
        assert info["fields"][0]["doc"] == "Canonical bill identifier"

    spec = IcebergTableSnapshotSpec.from_metadata(
        meta_file,
        metadata_location="s3://warehouse/congress/bills/metadata/00004-uuid.metadata.json",
        table_name="bills",
        include_bytes=True,
    )
    assert spec.snapshot_id == 7051579356916758811
    assert spec.schema_id == 1
    assert spec.manifest_list.endswith(".avro")

    # Rejects format-version 1
    v1 = {**SAMPLE_ICEBERG_V2_METADATA, "format-version": 1}
    with pytest.raises(CatalogError, match="format-version >= 2"):
        inspect_iceberg_table_metadata(json.dumps(v1).encode("utf-8"))


def test_iceberg_snapshot_binds_into_lock_and_ddk_remote_pointer_release(tmp_path):
    raw_meta = (json.dumps(SAMPLE_ICEBERG_V2_METADATA, sort_keys=True) + "\n").encode("utf-8")
    snap_spec = IcebergTableSnapshotSpec.from_metadata(
        raw_meta,
        metadata_location="s3://warehouse/congress/bills/metadata/v4.metadata.json",
        table_name="bills",
        include_bytes=True,
    )

    # Create a real DDK catalog + lock, then bind the Iceberg snapshot into catalog.lock.json
    pq_file = tmp_path / "part-0.parquet"
    pq.write_table(pa.table({"bill_id": ["119-hr-1", "119-hr-2"], "congress": [119, 119]}), pq_file)
    pq_bytes = pq_file.read_bytes()
    pq_sha = sha256(pq_bytes).hexdigest()
    pq_b3 = blake3(pq_bytes).hexdigest()
    pq_md5 = md5(pq_bytes).hexdigest()

    (tmp_path / "bills.odcs.json").write_text(json.dumps({
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract:bills",
        "version": "1.0.0", "status": "active",
        "schema": [{"name": "bills", "logicalType": "object", "properties": [
            {"name": "bill_id", "logicalType": "string"}, {"name": "congress", "logicalType": "integer"},
        ]}],
    }))
    (tmp_path / "product.odps.json").write_text(json.dumps({
        "apiVersion": "v1.1.0", "kind": "DataProduct", "id": "urn:test:product:bills",
        "version": "1.0.0", "name": "Bills", "status": "active",
        "outputPorts": [{"name": "bills", "version": "1.0.0", "contractId": "urn:test:contract:bills"}],
    }))
    (tmp_path / "project.ddk.json").write_text(json.dumps({
        "specVersion": "0.1", "kind": "project", "id": "urn:test:project:bills", "version": "1.0.0",
        "artifacts": {
            "bills": {"kind": "dataset", "path": "bills.odcs.json", "object": "bills", "catalogId": "urn:test:dataset:bills"},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {}, "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {"id": "urn:test:catalog:bills", "ports": [
            {"product": "product", "direction": "output", "port": "bills", "version": "1.0.0", "dataset": "bills"}
        ]},
    }))
    rec = {"uri": (tmp_path / "metadata.json").as_uri()}
    (tmp_path / "metadata.json").write_text(json.dumps({
        "versions": [{
            "id": "urn:test:version:bills", "dataset": "bills",
            "reference": {"scheme": "urn:ddk:version:local-file-sha256", "authority": "urn:test:owner",
                          "value": {"location": pq_file.as_uri(), "sha256": pq_sha}},
            "retention": "present", "scope": "Iceberg test", "record": rec, "sources": [],
        }],
        "representations": [{
            "id": "urn:test:rep:bills", "version": "urn:test:version:bills",
            "kind": "table", "availability": "available", "location": pq_file.as_uri(),
            "mediaType": "application/vnd.apache.parquet", "byteSize": len(pq_bytes), "rowCount": 2,
            "icebergSnapshot": snap_spec.to_catalog_dict(),
            "record": rec,
        }],
    }))
    cat_dir = tmp_path / "catalog"
    rep = build_catalog(tmp_path / "project.ddk.json", metadata=tmp_path / "metadata.json", metadata_adapter="local", output=cat_dir)
    assert rep["decision"] == "passed", rep

    # Bind Iceberg snapshot into catalog.lock.json and verify schema validity
    orig_lock_bytes = (cat_dir / "catalog.lock.json").read_bytes()
    bound_lock_bytes = bind_iceberg_snapshots_to_lock(orig_lock_bytes, [snap_spec])
    bound_lock_doc = json.loads(bound_lock_bytes.decode("utf-8"))
    assert not validate_document(bound_lock_doc, "lock")
    assert bound_lock_doc["icebergSnapshots"][0]["snapshotId"] == 7051579356916758811
    (cat_dir / "catalog.lock.json").write_bytes(bound_lock_bytes)

    frozen = export_frozen_catalog_release(cat_dir)
    by_name = {a.name: a for a in frozen.artifacts}
    cat_art = by_name["catalog.ddk.json"]
    lock_art = by_name["catalog.lock.json"]
    rep_art = by_name["catalog.report.json"]

    job_inputs = {
        "dataset": "bills",
        "expected_epoch": 1,
        "expected_selection_revision": 1,
        "job_request_digest": "1" * 64,
        "policy_id": "urn:test:policy:1",
        "candidate": {"manifest": {"digest": "2" * 64}},
        "accepted_qualification": {"status": "passed"},
        "completed_outputs": {
            "bills_part": {
                "sha256": pq_sha,
                "md5": pq_md5,
                "rows": 2,
                "size": len(pq_bytes),
                "completion": {"digest": pq_b3, "path": str(pq_file)},
            }
        },
    }
    dest = RemoteDestination(
        owned_prefix="s3://test-bucket/congress",
        properties={"region": "auto"},
        secret_env={"access_key_id": "R2_KEY_ID", "secret_access_key": "R2_SECRET"},
    )
    plan = build_remote_publication_plan(
        job_inputs=job_inputs,
        catalog_release=frozen,
        logical_tables=[
            LogicalTableSpec(
                table_name="bills",
                partition_keys=("congress",),
                members=(LogicalTableMemberSpec(output_name="bills_part", partition_values={"congress": "119"}),),
                iceberg_snapshot=snap_spec,
            )
        ],
        destination=dest,
        operation="op-iceberg-1",
        expected_pointer=ExpectedPointer.absent(),
    )

    ptr_doc = json.loads(plan.pointer_bytes.decode("utf-8"))
    man_doc = json.loads(plan.manifest_bytes.decode("utf-8"))
    assert ptr_doc["schema_version"] == POINTER_SCHEMA_VERSION
    assert ptr_doc["iceberg_snapshots"][0]["snapshot_id"] == 7051579356916758811
    assert man_doc["logical_tables"][0]["iceberg_snapshot"]["metadata_sha256"] == snap_spec.metadata_sha256

    # Simulate remote object store and verify consumer readback + lock pin enforcement
    objects = {
        dest.pointer_key: (plan.pointer_bytes, '"etag-v1"'),
        ptr_doc["release_manifest"]["remote_key"]: (plan.manifest_bytes, '"etag-man"'),
        f"releases/{plan.release_id}/catalog/catalog.ddk.json": (cat_art.bytes, '"e1"'),
        f"releases/{plan.release_id}/catalog/catalog.lock.json": (lock_art.bytes, '"e2"'),
        f"releases/{plan.release_id}/catalog/catalog.report.json": (rep_art.bytes, '"e3"'),
        man_doc["iceberg_snapshots"][0]["remote_key"]: (raw_meta, '"e4"'),
        man_doc["logical_tables"][0]["members"][0]["remote_key"]: (pq_bytes, '"e5"'),
    }
    readback = verify_http_consumer_readback(
        lambda key: objects[key],
        dest,
        expected_etag="etag-v1",
        expected_release_id=plan.release_id,
        expected_lock_sha256=lock_art.sha256,
    )
    assert len(readback["verified_members"]) == 1
    assert len(readback["verified_iceberg_snapshots"]) == 1
    assert readback["verified_iceberg_snapshots"][0]["snapshot_id"] == 7051579356916758811

    # Tampered snapshot_id in manifest is rejected by verify_remote_release_lock_pin
    tampered_manifest = json.loads(plan.manifest_bytes.decode("utf-8"))
    tampered_manifest["iceberg_snapshots"][0]["snapshot_id"] = 999
    with pytest.raises(ValueError, match="disagrees with catalog.lock.json"):
        verify_remote_release_lock_pin(bound_lock_bytes, tampered_manifest)


def test_fast_footer_and_snapshot_admission_skips_full_file_digest_and_catches_tampering(tmp_path, monkeypatch):
    assert DEFAULT_MAX_INPUT_BYTES == 4 << 30
    pq_path = tmp_path / "large_sim.parquet"
    pq.write_table(pa.table({"id": list(range(500)), "label": [f"item-{i}" for i in range(500)]}), pq_path)
    size = pq_path.stat().st_size
    full_sha = sha256(pq_path.read_bytes()).hexdigest()
    footer_sha = compute_parquet_footer_sha256(pq_path)

    # When footer_sha256 or iceberg_snapshot or admitted_version is supplied, file_digest must NOT run
    monkeypatch.setattr(
        "ddk.catalog_query.file_digest",
        lambda *_a, **_kw: pytest.fail("Should not stream full-file SHA-256 when footerSha256/snapshot verifies file"),
    )
    schema1 = _verify_and_read_schema(pq_path, size, full_sha, pq, footer_sha256=footer_sha)
    assert [f.name for f in schema1] == ["id", "label"]

    schema2 = _verify_and_read_schema(pq_path, size, full_sha, pq, admitted_version=True)
    assert schema2.equals(schema1)

    schema3 = _verify_and_read_schema(pq_path, size, full_sha, pq, iceberg_snapshot={"snapshotId": 1})
    assert schema3.equals(schema1)

    # Wrong footer_sha256 still fails immediately
    with pytest.raises(CatalogError, match="footer changed"):
        _verify_and_read_schema(pq_path, size, full_sha, pq, footer_sha256="0" * 64)


def test_pyarrow_vectorized_pushdown_filters_nulls_and_tie_breaking_sort(tmp_path):
    p1 = tmp_path / "s1.parquet"
    p2 = tmp_path / "s2.parquet"
    parts = tmp_path / "shards"
    parts.mkdir()
    pq.write_table(
        pa.table({
            "id": [1, 2, 3],
            "score": [10, None, 20],
            "tag": ["alpha", "beta", "alpha"],
        }),
        parts / "a.parquet",
    )
    pq.write_table(
        pa.table({
            "id": [4, 5],
            "score": [20, 5],
            "tag": ["alpha", "gamma"],
        }),
        parts / "b.parquet",
    )
    members = [
        {
            "path": p.name,
            "sha256": sha256(p.read_bytes()).hexdigest(),
            "footerSha256": compute_parquet_footer_sha256(p),
            "byteSize": p.stat().st_size,
        }
        for p in sorted(parts.iterdir())
    ]
    inv = [[m["path"], m["sha256"], m["byteSize"]] for m in members]
    dir_sha = sha256(json.dumps(inv, separators=(",", ":")).encode("utf-8")).hexdigest()

    (tmp_path / "items.odcs.json").write_text(json.dumps({
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract:items",
        "version": "1.0.0", "status": "active",
        "schema": [{"name": "items", "logicalType": "object", "properties": [
            {"name": "id", "logicalType": "integer"},
            {"name": "score", "logicalType": "integer"},
            {"name": "tag", "logicalType": "string"},
        ]}],
    }))
    (tmp_path / "product.odps.json").write_text(json.dumps({
        "apiVersion": "v1.1.0", "kind": "DataProduct", "id": "urn:test:product:items",
        "version": "1.0.0", "name": "Items", "status": "active",
        "outputPorts": [{"name": "items", "version": "1.0.0", "contractId": "urn:test:contract:items"}],
    }))
    (tmp_path / "project.ddk.json").write_text(json.dumps({
        "specVersion": "0.1", "kind": "project", "id": "urn:test:project:items", "version": "1.0.0",
        "artifacts": {
            "items": {"kind": "dataset", "path": "items.odcs.json", "object": "items", "catalogId": "urn:test:dataset:items"},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {}, "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {"id": "urn:test:catalog:items", "ports": [
            {"product": "product", "direction": "output", "port": "items", "version": "1.0.0", "dataset": "items"}
        ]},
    }))
    rec = {"uri": (tmp_path / "metadata.json").as_uri()}
    (tmp_path / "metadata.json").write_text(json.dumps({
        "versions": [{
            "id": "urn:test:version:items", "dataset": "items",
            "reference": {"scheme": "urn:ddk:version:docspec-parquet-directory-sha256", "authority": "urn:test:owner",
                          "value": {"location": parts.as_uri(), "sha256": dir_sha}},
            "retention": "present", "scope": "Pushdown test", "record": rec, "sources": [],
        }],
        "representations": [{
            "id": "urn:test:rep:items", "version": "urn:test:version:items",
            "kind": "file", "availability": "available", "location": parts.as_uri(),
            "mediaType": "application/vnd.apache.parquet", "byteSize": sum(m["byteSize"] for m in members),
            "rowCount": 5, "members": members, "record": rec,
        }],
    }))
    cat_dir = tmp_path / "catalog"
    rep = build_catalog(tmp_path / "project.ddk.json", metadata=tmp_path / "metadata.json", metadata_adapter="local", output=cat_dir)
    assert rep["decision"] == "passed", rep
    lock_sha = sha256((cat_dir / "catalog.lock.json").read_bytes()).hexdigest()

    # `ne` preserves null rows (score != 5 keeps id=1 (10), id=2 (None), id=3 (20), id=4 (20)), sorted score DESC with nulls at_end and shard tie-breaking (id=3 before id=4)
    res = serve_catalog_read(
        cat_dir,
        expected_lock_sha256=lock_sha,
        dataset="items",
        filters=[{"column": "score", "op": "ne", "value": 5}],
        sort=[{"column": "score", "direction": "desc"}],
        limit=10,
        permitted_roots=(tmp_path,),
    )
    assert [r["id"] for r in res["rows"]] == [3, 4, 1, 2]
