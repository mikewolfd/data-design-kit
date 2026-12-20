"""Tests for Arrow schema parity guards and dry-run / public readback publication gates."""

import base64
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from blake3 import blake3
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.adapters.docspec import DocSpecAdapter
from ddk.adapters.native import run_bounded
from ddk.catalog import assemble_catalog
from ddk.catalog_access import CatalogError, _HttpRangeParquetFile, serve_catalog_read
from ddk.catalog_delivery import export_frozen_catalog_release, load_catalog_artifacts
from ddk.catalog_managed_jobs import managed_job_publication_inputs
from ddk.documents import json_dumps, validate_document
from ddk.publication import (
    DryRunObjectStore,
    ExpectedPointer,
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    LogicalTableMemberSpec,
    LogicalTableSpec,
    RemoteDestination,
    RemotePublisher,
    _build_anonymous_http_fetcher,
    bind_iceberg_snapshots_to_lock,
    build_external_generation_bundle,
    build_remote_publication_plan,
    dry_run_remote_publication,
    normalize_external_generation_descriptor,
    parquet_schema_diff,
    publish_and_verify_remote_publication,
    synthesize_iceberg_v2_snapshot,
    verify_http_consumer_readback,
    verify_parquet_schema_parity,
)


ROOT = Path(__file__).resolve().parents[2]
COMMERCE_PROJECT = ROOT / "examples" / "commerce" / "project.ddk.json"
LIMITS = {
    "compute_threads": 2,
    "memory_bytes": 256 << 20,
    "scratch_bytes": 64 << 20,
    "batch_rows": 8192,
    "max_batch_bytes": 8 << 20,
    "max_metadata_bytes": 2 << 20,
}


def _sha256_hex(data: bytes) -> str:
    return sha256(data).hexdigest()


def _md5_hex(data: bytes) -> str:
    from hashlib import md5

    return md5(data).hexdigest()


def _write_parquet(path: Path, table: pa.Table) -> bytes:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path)
    return path.read_bytes()


def _schema_ipc_bytes(schema: pa.Schema) -> bytes:
    sink = pa.BufferOutputStream()
    writer = pa.ipc.new_stream(sink, schema)
    writer.close()
    return sink.getvalue().to_pybytes()


def _docspec_binary() -> Path:
    binary = os.environ.get("DDK_DOCSPEC_BIN") or os.environ.get("DDK_DOCSPEC_BINARY")
    if not binary:
        raise AssertionError("DDK_DOCSPEC_BIN or DDK_DOCSPEC_BINARY must point to the local docspec binary")
    return Path(binary).resolve(strict=True)


def test_parquet_schema_diff_and_parity_odcs_and_arrow(tmp_path):
    odcs_nested = {
        "name": "dockets",
        "logicalType": "object",
        "properties": [
            {"name": "docket_id", "logicalType": "string", "required": True},
            {"name": "filed_on", "logicalType": "date", "required": True},
            {"name": "updated_at", "logicalType": "timestamp", "required": False},
            {
                "name": "amount",
                "logicalType": "number",
                "logicalTypeOptions": {"precision": 12, "scale": 2},
                "required": False,
            },
            {
                "name": "tags",
                "logicalType": "array",
                "items": {"logicalType": "string", "required": False},
                "required": False,
            },
            {
                "name": "meta",
                "logicalType": "object",
                "required": False,
                "properties": [
                    {"name": "source", "logicalType": "string", "required": True},
                    {"name": "page", "logicalType": "integer", "required": False},
                ],
            },
        ],
    }

    expected_pa = pa.schema([
        pa.field("docket_id", pa.string(), nullable=False),
        pa.field("filed_on", pa.date32(), nullable=False),
        pa.field("updated_at", pa.timestamp("us", tz="UTC"), nullable=True),
        pa.field("amount", pa.decimal128(12, 2), nullable=True),
        pa.field("tags", pa.list_(pa.field("item", pa.string(), nullable=True)), nullable=True),
        pa.field(
            "meta",
            pa.struct([
                pa.field("source", pa.string(), nullable=False),
                pa.field("page", pa.int64(), nullable=True),
            ]),
            nullable=True,
        ),
    ])

    from datetime import date, datetime, timezone
    from decimal import Decimal

    row = {
        "docket_id": "FAA-2026-0001",
        "filed_on": date(2026, 3, 1),
        "updated_at": datetime(2026, 3, 2, 12, 0, tzinfo=timezone.utc),
        "amount": Decimal("42.50"),
        "tags": ["aviation", "rule"],
        "meta": {"source": "fr", "page": 7},
    }

    part_dir = tmp_path / "dockets"
    _write_parquet(part_dir / "year=2026" / "part-0.parquet", pa.Table.from_pylist([row], schema=expected_pa))
    _write_parquet(part_dir / "year=2027" / "part-1.parquet", pa.Table.from_pylist([row], schema=expected_pa))

    assert parquet_schema_diff(odcs_nested, part_dir / "year=2026" / "part-0.parquet") == []
    assert parquet_schema_diff(expected_pa, _schema_ipc_bytes(expected_pa)) == []

    summary = verify_parquet_schema_parity(
        {"dockets.parquet": odcs_nested},
        {"dockets": part_dir},
    )
    assert summary["dockets"]["files_checked"] == 2
    assert summary["dockets"]["columns"] == ["docket_id", "filed_on", "updated_at", "amount", "tags", "meta"]

    # Missing, extra, type mismatch, order drift, nullability drift
    missing_col = pa.schema(expected_pa.remove(1))
    assert parquet_schema_diff(expected_pa, missing_col) == ["missing columns ['filed_on']"]

    extra_col = expected_pa.append(pa.field("extra", pa.string()))
    assert parquet_schema_diff(expected_pa, extra_col) == ["unexpected columns ['extra']"]

    wrong_type = pa.schema([
        pa.field("docket_id", pa.string(), nullable=False),
        pa.field("filed_on", pa.string(), nullable=False),
        pa.field("updated_at", pa.timestamp("us", tz="UTC"), nullable=True),
        pa.field("amount", pa.decimal128(12, 2), nullable=True),
        pa.field("tags", pa.list_(pa.field("item", pa.string(), nullable=True)), nullable=True),
        pa.field("meta", expected_pa.field("meta").type, nullable=True),
    ])
    assert parquet_schema_diff(expected_pa, wrong_type) == [
        "type mismatch on ['filed_on (expected date32[day], got string)']"
    ]

    reordered = pa.schema([expected_pa.field(1), expected_pa.field(0), *[expected_pa.field(i) for i in range(2, 6)]])
    assert parquet_schema_diff(expected_pa, reordered, check_order=True) == [
        "column order differs (expected ['docket_id', 'filed_on', 'updated_at', 'amount', 'tags', 'meta'], "
        "got ['filed_on', 'docket_id', 'updated_at', 'amount', 'tags', 'meta'])"
    ]
    assert parquet_schema_diff(expected_pa, reordered, check_order=False) == []

    nullable_drift = pa.schema([pa.field("docket_id", pa.string(), nullable=True), *[expected_pa.field(i) for i in range(1, 6)]])
    assert parquet_schema_diff(expected_pa, nullable_drift, check_nullability=False) == []
    assert parquet_schema_diff(expected_pa, nullable_drift, check_nullability=True) == [
        "nullability mismatch on ['docket_id (expected nullable=False, got True)']"
    ]

    # Partitioned directory with a single bad shard fails parity check
    _write_parquet(
        part_dir / "year=2028" / "part-2.parquet",
        pa.Table.from_pylist([{"docket_id": "x"}], schema=pa.schema([pa.field("docket_id", pa.string(), nullable=False)])),
    )
    with pytest.raises(CatalogError, match="CATALOG-PUBLICATION-SCHEMA|missing columns"):
        verify_parquet_schema_parity({"dockets": expected_pa}, {"dockets": part_dir})

    # Empty dir / unexpected table / missing table refusals
    empty_dir = tmp_path / "empty_tbl"
    empty_dir.mkdir()
    with pytest.raises(CatalogError, match="no Parquet member files"):
        verify_parquet_schema_parity({"dockets": expected_pa}, {"dockets": empty_dir})

    with pytest.raises(CatalogError, match="unexpected table"):
        verify_parquet_schema_parity({"dockets": expected_pa}, {"dockets": _schema_ipc_bytes(expected_pa), "extra": _schema_ipc_bytes(expected_pa)})

    with pytest.raises(CatalogError, match="missing declared table"):
        verify_parquet_schema_parity({"dockets": expected_pa, "other": expected_pa}, {"dockets": _schema_ipc_bytes(expected_pa)})


def _synthetic_catalog_and_plan(
    tmp_path: Path,
    *,
    tag: str,
    rows_data: list[dict],
    schema: pa.Schema,
    expected_pointer: ExpectedPointer,
    declared_schemas: dict | None = None,
    iceberg_odcs_props: list[dict] | None = None,
):
    parquet_path = tmp_path / f"{tag}-docs.parquet"
    pq_bytes = _write_parquet(parquet_path, pa.Table.from_pylist(rows_data, schema=schema))

    cat_dir = tmp_path / f"{tag}-catalog"
    assembled = assemble_catalog(COMMERCE_PROJECT, exports=("dcat",), output=cat_dir)
    assert assembled.report["decision"] == "passed"

    table_snaps = ()
    if iceberg_odcs_props is not None:
        meta_file = tmp_path / f"{tag}-iceberg.metadata.json"
        snap = synthesize_iceberg_v2_snapshot(
            table_name="documents",
            properties=iceberg_odcs_props,
            table_location=f"s3://pub-bucket/owned/iceberg/{tag}/documents",
            metadata_location=f"s3://pub-bucket/owned/iceberg/{tag}/documents/metadata/snap-1.metadata.json",
            table_uuid="11111111-2222-3333-4444-555555555555",
            snapshot_id=101,
            timestamp_ms=1763251200000,
            manifest_list=f"s3://pub-bucket/owned/iceberg/{tag}/documents/metadata/snap-1-m0.avro",
            partition_keys=("batch",),
            metadata_out_path=meta_file,
        )
        lock_path = cat_dir / "catalog.lock.json"
        lock_doc = json.loads(lock_path.read_text("utf-8"))
        updated_lock = bind_iceberg_snapshots_to_lock(lock_doc, [snap])
        assert not validate_document(updated_lock, "lock")
        lock_path.write_text(json_dumps(updated_lock) + "\n", encoding="utf-8")
        table_snaps = (snap,)

    captured = load_catalog_artifacts(cat_dir)
    frozen = export_frozen_catalog_release(captured, expected_lock_sha256=captured.lock_sha256)
    schema_ipc = _schema_ipc_bytes(schema)
    cand_digest = _sha256_hex(f"cand-{tag}".encode("utf-8"))
    job_req_digest = _sha256_hex(f"req-{tag}".encode("utf-8"))
    job_inputs = {
        "dataset": "synthetic-docs",
        "operation": f"op-{tag}",
        "candidate": {"manifest": {"digest": cand_digest}},
        "job_request_digest": job_req_digest,
        "policy_id": "policy-zero",
        "accepted_qualification": f"qual-{tag}",
        "expected_epoch": 0,
        "expected_selection_revision": 0,
        "completed_outputs": {
            "docs_out": {
                "name": "docs_out",
                "path": str(parquet_path.resolve()),
                "sha256": _sha256_hex(pq_bytes),
                "md5": _md5_hex(pq_bytes),
                "size": len(pq_bytes),
                "rows": len(rows_data),
                "schema_ipc_base64": base64.b64encode(schema_ipc).decode("ascii"),
                "completion": {
                    "kind": "local_file",
                    "path": str(parquet_path.resolve()),
                    "digest": blake3(pq_bytes).hexdigest(),
                },
            }
        },
    }
    dest = RemoteDestination(
        owned_prefix="s3://pub-bucket/owned",
        properties={"endpoint": "https://acct.r2.cloudflarestorage.com", "region": "auto"},
        secret_env={"access_key_id": "R2_ACCESS_KEY_ID", "secret_access_key": "R2_SECRET_ACCESS_KEY"},
        release_prefix="releases",
        pointer_key="current.json",
    )
    plan = build_remote_publication_plan(
        job_inputs=job_inputs,
        catalog_release=frozen,
        logical_tables=[
            LogicalTableSpec(
                table_name="documents",
                partition_keys=("batch",),
                members=(LogicalTableMemberSpec("docs_out", {"batch": "b1"}),),
                iceberg_snapshot=table_snaps[0] if table_snaps else None,
            )
        ],
        destination=dest,
        operation=f"op-{tag}",
        expected_pointer=expected_pointer,
        declared_schemas=declared_schemas,
        member_paths={"docs_out": parquet_path},
    )
    return plan, dest, parquet_path


def test_dry_run_remote_publication_guards_and_receipt(tmp_path):
    schema = pa.schema([
        pa.field("id", pa.int64(), nullable=False),
        pa.field("batch", pa.string(), nullable=False),
    ])
    odcs_props = [
        {"name": "id", "logicalType": "integer", "physicalType": "BIGINT", "required": True},
        {"name": "batch", "logicalType": "string", "required": True},
    ]
    rows_v1 = [{"id": 1, "batch": "b1"}, {"id": 2, "batch": "b1"}]
    plan1, dest, pq1 = _synthetic_catalog_and_plan(
        tmp_path / "r1",
        tag="v1",
        rows_data=rows_v1,
        schema=schema,
        expected_pointer=ExpectedPointer.absent(),
        declared_schemas={"documents": schema},
        iceberg_odcs_props=odcs_props,
    )

    out_dir = tmp_path / "dry-run-out"
    receipt = dry_run_remote_publication(
        plan1,
        destination=dest,
        member_paths={"docs_out": pq1},
        declared_schemas={"documents": schema},
        receipt_out_dir=out_dir,
    )
    assert receipt["status"] == "dry_run_accepted"
    assert receipt["release_id"] == plan1.release_id
    assert receipt["schema_parity"]["documents"]["columns"] == ["id", "batch"]
    assert len(receipt["verified_iceberg_snapshots"]) == 1
    assert receipt["objects_written"] > 0
    assert (out_dir / "dry-run.json").is_file()

    # Refuses existing receipt_out_dir
    with pytest.raises(CatalogError, match="already exists"):
        dry_run_remote_publication(plan1, destination=dest, receipt_out_dir=out_dir)

    # Pre-plan schema mismatch refuses immediately
    bad_schema = pa.schema([pa.field("id", pa.string(), nullable=False), pa.field("batch", pa.string(), nullable=False)])
    with pytest.raises(CatalogError, match="type mismatch"):
        _synthetic_catalog_and_plan(
            tmp_path / "bad_plan",
            tag="bad",
            rows_data=rows_v1,
            schema=schema,
            expected_pointer=ExpectedPointer.absent(),
            declared_schemas={"documents": bad_schema},
        )

    # Drifted declared_schemas in dry_run_remote_publication fails BEFORE creating receipt dir
    drifted_dir = tmp_path / "drifted-dry-run-out"
    with pytest.raises(CatalogError, match="type mismatch"):
        dry_run_remote_publication(
            plan1,
            destination=dest,
            declared_schemas={"documents": bad_schema},
            receipt_out_dir=drifted_dir,
        )
    assert not drifted_dir.exists()

    # Stale expected_prior_release_id & CAS precondition mismatch fail cleanly
    wrong_prior = "f" * 64
    with pytest.raises(CatalogError, match="Expected absent live CAS pointer"):
        dry_run_remote_publication(
            plan1,
            destination=dest,
            live_pointer_bytes=plan1.pointer_bytes,
            live_pointer_etag='"etag-1"',
            expected_prior_release_id=plan1.release_id,
        )
    plan2, _, pq2 = _synthetic_catalog_and_plan(
        tmp_path / "r2",
        tag="v2",
        rows_data=[{"id": 3, "batch": "b1"}],
        schema=schema,
        expected_pointer=ExpectedPointer.present('"etag-1"', plan1.pointer_sha256, plan1.pointer_size),
        declared_schemas={"documents": schema},
    )
    with pytest.raises(CatalogError, match="not expected prior"):
        dry_run_remote_publication(
            plan2,
            destination=dest,
            live_pointer_bytes=plan1.pointer_bytes,
            live_pointer_etag='"etag-1"',
            expected_prior_release_id=wrong_prior[:12],
        )
    ok_r2 = dry_run_remote_publication(
        plan2,
        destination=dest,
        live_pointer_bytes=plan1.pointer_bytes,
        live_pointer_etag='"etag-1"',
        expected_prior_release_id=plan1.release_id[:12],
        declared_schemas={"documents": schema},
    )
    assert ok_r2["status"] == "dry_run_accepted"
    assert ok_r2["prior"]["release_id"] == plan1.release_id

    # Tampered member file fails digest verification during dry-run
    tampered = tmp_path / "tampered.parquet"
    tampered.write_bytes(b"corrupted")
    with pytest.raises(CatalogError, match="failed digest/size verification"):
        dry_run_remote_publication(plan1, destination=dest, member_paths={"docs_out": tampered})


def test_publish_and_verify_remote_publication_gates_and_idempotency(tmp_path):
    schema = pa.schema([
        pa.field("id", pa.int64(), nullable=False),
        pa.field("batch", pa.string(), nullable=False),
    ])
    plan1, dest, pq1 = _synthetic_catalog_and_plan(
        tmp_path / "pub1",
        tag="pub1",
        rows_data=[{"id": 10, "batch": "b1"}],
        schema=schema,
        expected_pointer=ExpectedPointer.absent(),
        declared_schemas={"documents": schema},
    )

    remote = DryRunObjectStore(tmp_path / "mock-public-bucket")
    publish_calls = []

    def fake_publish(plan):
        publish_calls.append(plan.release_id)
        for art in plan.publish_command["catalog_artifacts"]:
            raw = Path(art["path"]).read_bytes() if "path" in art else base64.b64decode(art["bytes_base64"])
            remote.put(art["remote_key"], raw, content_type=art["content_type"])
        for tbl in plan.publish_command["logical_tables"]:
            for m in tbl["members"]:
                raw = Path(m["object"]["path"]).read_bytes()
                remote.put(m["remote_key"], raw, content_type=m["content_type"])
        ptr = remote.put(dest.pointer_key, plan.pointer_bytes, if_none_match=True)
        return {"committed_etag": ptr["etag"]}

    pub1_out = tmp_path / "pub1-receipt"
    r1 = publish_and_verify_remote_publication(
        plan1,
        destination=dest,
        publish_fn=fake_publish,
        fetch_public_object=remote.fetch_object,
        declared_schemas={"documents": schema},
        verify_member_bytes=True,
        receipt_out_dir=pub1_out,
    )
    assert r1["status"] == "published_public_readback"
    assert r1["wrote"] is True
    assert r1["schema_parity"]["documents"]["files_checked"] == 1
    assert r1["public_bytes_read"] > 0
    assert (pub1_out / "receipt.json").is_file()
    assert len(publish_calls) == 1

    # Idempotent rerun when live already equals plan1 triggers zero publishes
    r1_rerun = publish_and_verify_remote_publication(
        plan1,
        destination=dest,
        publish_fn=fake_publish,
        fetch_public_object=remote.fetch_object,
        declared_schemas={"documents": schema},
        verify_member_bytes=True,
    )
    assert r1_rerun["status"] == "already_published_public_readback"
    assert r1_rerun["wrote"] is False
    assert len(publish_calls) == 1

    # Default verify_member_bytes=False rerun over DryRunObjectStore verifies via HEAD (0 Parquet body GETs)
    r1_head = publish_and_verify_remote_publication(
        plan1,
        destination=dest,
        publish_fn=fake_publish,
        fetch_public_object=remote.fetch_object,
    )
    assert r1_head["status"] == "already_published_public_readback"
    assert r1_head["wrote"] is False
    assert r1_head["verified_members"][0]["verification"] == "head"
    assert r1_head["public_bytes_read"] < r1["public_bytes_read"]

    # Attempting to publish plan2 without prior expectation when live exists must fail before write
    plan2_no_prior, _, _ = _synthetic_catalog_and_plan(
        tmp_path / "pub2a",
        tag="pub2",
        rows_data=[{"id": 20, "batch": "b1"}],
        schema=schema,
        expected_pointer=ExpectedPointer.absent(),
    )
    with pytest.raises(CatalogError, match="Live release already exists"):
        publish_and_verify_remote_publication(
            plan2_no_prior,
            destination=dest,
            publish_fn=fake_publish,
            fetch_public_object=remote.fetch_object,
        )

    # Corrupted public readback fails post-publish verification and writes NO receipt
    plan2_ok, _, _ = _synthetic_catalog_and_plan(
        tmp_path / "pub2b",
        tag="pub2ok",
        rows_data=[{"id": 20, "batch": "b1"}],
        schema=schema,
        expected_pointer=ExpectedPointer.present(r1["etag"], plan1.pointer_sha256, plan1.pointer_size),
    )

    def tampered_publish(plan):
        publish_calls.append(plan.release_id)
        for art in plan.publish_command["catalog_artifacts"]:
            raw = base64.b64decode(art["bytes_base64"])
            remote.put(art["remote_key"], raw, content_type=art["content_type"])
        for tbl in plan.publish_command["logical_tables"]:
            for m in tbl["members"]:
                # Serve a wrong-schema Parquet body from the public store (fails digest + schema)
                wrong_pq = tmp_path / "wrong-readback.parquet"
                wrong_bytes = _write_parquet(wrong_pq, pa.Table.from_pylist([{"wrong_col": "oops"}]))
                remote.put(m["remote_key"], wrong_bytes, content_type=m["content_type"])
        ptr = remote.put(dest.pointer_key, plan.pointer_bytes, if_match=r1["etag"])
        return {"committed_etag": ptr["etag"]}

    bad_receipt_dir = tmp_path / "should-not-exist"
    with pytest.raises(ValueError, match="failed digest verification"):
        publish_and_verify_remote_publication(
            plan2_ok,
            destination=dest,
            publish_fn=tampered_publish,
            fetch_public_object=remote.fetch_object,
            expected_prior_release_id=plan1.release_id,
            declared_schemas={"documents": schema},
            verify_member_bytes=True,
            receipt_out_dir=bad_receipt_dir,
        )
    assert not bad_receipt_dir.exists()


class _LoopbackS3State:
    def __init__(self):
        self.lock = threading.Lock()
        self.seq = 0
        self.objects: dict[str, dict] = {}

    def next_etag(self) -> str:
        self.seq += 1
        return f'"s3-etag-{self.seq}"'


class _LoopbackS3Harness:
    def __init__(self):
        state = _LoopbackS3State()
        self.state = state

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):
                return

            def _send(self, code: int, body: bytes, ctype="application/octet-stream", etag=None, extra=None):
                self.send_response(code)
                if not extra or "Content-Length" not in extra:
                    self.send_header("Content-Length", str(len(body)))
                self.send_header("Content-Type", ctype)
                if etag is not None:
                    self.send_header("ETag", etag)
                if extra:
                    for k, v in extra.items():
                        self.send_header(k, v)
                self.end_headers()
                if self.command != "HEAD" and body:
                    self.wfile.write(body)

            def _read_body(self) -> bytes:
                te = (self.headers.get("Transfer-Encoding") or "").lower()
                if "chunked" in te:
                    chunks = []
                    while True:
                        line = self.rfile.readline()
                        sz = int(line.split(b";", 1)[0].strip(), 16)
                        if sz == 0:
                            while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                                pass
                            break
                        chunks.append(self.rfile.read(sz))
                        self.rfile.read(2)
                    return b"".join(chunks)
                n = int(self.headers.get("Content-Length") or "0")
                return self.rfile.read(n) if n > 0 else b""

            def _key(self) -> str:
                return urllib.parse.unquote(self.path.split("?", 1)[0].lstrip("/"))

            def do_HEAD(self):
                k = self._key()
                with state.lock:
                    obj = state.objects.get(k)
                if obj is None:
                    self._send(404, b"<Error><Code>NoSuchKey</Code></Error>", ctype="application/xml")
                    return
                self._send(
                    200,
                    b"",
                    ctype=obj["ctype"],
                    etag=obj["etag"],
                    extra={"Content-Length": str(len(obj["body"])), "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT"},
                )

            def do_GET(self):
                if "list-type=2" in self.path or "delimiter=" in self.path:
                    xml = b"<ListBucketResult><Name>b</Name><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>"
                    self._send(200, xml, ctype="application/xml")
                    return
                k = self._key()
                with state.lock:
                    obj = state.objects.get(k)
                if obj is None:
                    self._send(404, b"<Error><Code>NoSuchKey</Code></Error>", ctype="application/xml")
                    return
                body = obj["body"]
                rh = self.headers.get("Range")
                if rh and rh.startswith("bytes="):
                    s_str, _, e_str = rh[6:].partition("-")
                    s = int(s_str)
                    e = len(body) - 1 if not e_str else min(int(e_str), len(body) - 1)
                    self._send(206, body[s : e + 1], ctype=obj["ctype"], etag=obj["etag"], extra={"Content-Range": f"bytes {s}-{e}/{len(body)}"})
                    return
                self._send(200, body, ctype=obj["ctype"], etag=obj["etag"])

            def do_PUT(self):
                k = self._key()
                raw = self._read_body()
                inm = self.headers.get("If-None-Match")
                im = self.headers.get("If-Match")
                ctype = self.headers.get("Content-Type") or "application/octet-stream"
                with state.lock:
                    if inm == "*" and k in state.objects:
                        self._send(412, b"<Error><Code>PreconditionFailed</Code></Error>", ctype="application/xml")
                        return
                    if im is not None:
                        cur = state.objects.get(k)
                        if cur is None or im.strip('"') != cur["etag"].strip('"'):
                            self._send(412, b"<Error><Code>PreconditionFailed</Code></Error>", ctype="application/xml")
                            return
                    etag = state.next_etag()
                    state.objects[k] = {"body": raw, "etag": etag, "ctype": ctype}
                self._send(200, b"", etag=etag)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        host, port = self.server.server_address
        self.endpoint = f"http://{host}:{port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def destination(self, bucket: str) -> RemoteDestination:
        return RemoteDestination(
            owned_prefix=f"s3://{bucket}/owned",
            properties={"s3.endpoint": self.endpoint, "s3.region": "us-east-1", "s3.path-style-access": "true"},
            secret_env={"s3.access-key-id": "DDK_PUB_GUARD_ACCESS", "s3.secret-access-key": "DDK_PUB_GUARD_SECRET"},
            release_prefix="releases",
            pointer_key="current.json",
        )

    def fetch_http_object(self, bucket: str, rel_key: str) -> tuple[bytes, str | None]:
        url = f"{self.endpoint}/{bucket}/owned/{rel_key}"
        with urllib.request.urlopen(url, timeout=5) as resp:
            return resp.read(), resp.headers.get("ETag")

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _empty_int64_ipc_b64(col: str) -> str:
    sink = pa.BufferOutputStream()
    writer = pa.ipc.new_stream(sink, pa.schema([pa.field(col, pa.int64(), nullable=False)]))
    writer.close()
    return base64.b64encode(sink.getvalue().to_pybytes()).decode("ascii")


def test_end_to_end_docspec_dry_run_publish_and_schema_readback(tmp_path):
    harness = _LoopbackS3Harness()
    try:
        binary = _docspec_binary()
        workspace = tmp_path / "ws"
        workspace.mkdir()
        adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "evidence")
        publisher = RemotePublisher(adapter, workspace)
        work = tmp_path / "job"
        work.mkdir()

        in_path = work / "rows.jsonl"
        rows = [{"id": 1, "bucket_day": "2026-11-25"}, {"id": 2, "bucket_day": "2026-11-25"}]
        in_bytes = ("\n".join(json.dumps(r) for r in rows) + "\n").encode("utf-8")
        in_path.write_bytes(in_bytes)

        out_parquet = (work / "docs_day.parquet").resolve()
        report_sql = f"SELECT COUNT(*) - {len(rows)} AS invalid_rows FROM raw_rows"
        job_spec = {
            "id": "urn:ddk:test:guard-e2e:op1",
            "scratch": str((work / "scratch").resolve()),
            "inputs": [
                {
                    "kind": "json_lines",
                    "name": "raw_rows",
                    "files": [{"key": "rows", "path": str(in_path.resolve())}],
                    "schema": {
                        "fields": [
                            {"name": "id", "data_type": "Int64", "nullable": True, "dict_id": 0, "dict_is_ordered": False, "metadata": {}},
                            {"name": "bucket_day", "data_type": "Utf8", "nullable": True, "dict_id": 0, "dict_is_ordered": False, "metadata": {}},
                        ],
                        "metadata": {},
                    },
                }
            ],
            "steps": [{"name": "s1", "sql": "SELECT id, bucket_day FROM raw_rows", "materialize": True}],
            "outputs": [
                {
                    "name": "docs_day",
                    "path": str(out_parquet),
                    "sql": "SELECT id, bucket_day FROM s1",
                    "settings": {
                        "profile": "whole",
                        "row_group_rows": 128,
                        "order_by": [{"field": "id"}],
                        "columns": [],
                        "dictionary_columns": [],
                        "delta_columns": [],
                        "key_column": None,
                        "created_by": "ddk-guard-test",
                        "footer_limit": 65536,
                    },
                }
            ],
            "queries": [{"name": "invariants", "sql": report_sql}],
        }
        job_bytes = json.dumps(job_spec, indent=2).encode("utf-8")
        job_path = work / "job.json"
        job_path.write_bytes(job_bytes)
        policy_spec = {
            "id": "policy-zero",
            "profile": "urn:docspec:quality:native-sql-zero-counters:1",
            "evaluator": {"id": "urn:docspec:evaluator:native-job-reports", "version": "1"},
            "semantics": {"id": "urn:docspec:semantics:complete-integer-zero-row", "revision": "1"},
            "job_sha256": _sha256_hex(job_bytes),
            "view_names": {"inputs": ["raw_rows"], "steps": ["s1"], "outputs": ["docs_day"], "reports": ["invariants"]},
            "required_reports": [
                {"name": "invariants", "sql_sha256": _sha256_hex(report_sql.encode("utf-8")), "schema_ipc_base64": _empty_int64_ipc_b64("invalid_rows")}
            ],
        }
        policy_bytes = json.dumps(policy_spec, indent=2).encode("utf-8")
        policy_path = work / "policy.json"
        policy_path.write_bytes(policy_bytes)

        prep = adapter.managed_job(workspace, {
            "action": "prepare",
            "dataset": "guard-docs",
            "operation": "op-1",
            "definition": "guard-docs-v1",
            "job": {"path": str(job_path.resolve()), "sha256": _sha256_hex(job_bytes)},
            "file_inputs": [{"name": "raw_rows", "members": [{"key": "rows", "sha256": _sha256_hex(in_bytes), "size": len(in_bytes)}]}],
            "policy_id": "policy-zero",
            "policy": {"path": str(policy_path.resolve()), "sha256": _sha256_hex(policy_bytes)},
            "expected_epoch": 0,
            "expected_selection": None,
        })
        assert prep["status"] == "succeeded", prep
        acc = adapter.managed_job(workspace, {
            "action": "accept",
            "dataset": "guard-docs",
            "operation": "op-1",
            "request_digest": prep["result"]["request_digest"],
            "candidate": prep["result"]["candidate"],
            "policy_id": "policy-zero",
        })
        assert acc["status"] == "succeeded", acc
        sel = adapter.managed_job(workspace, {
            "action": "select",
            "dataset": "guard-docs",
            "operation": "op-1",
            "request_digest": acc["result"]["request_digest"],
            "candidate": acc["result"]["candidate"],
            "policy_id": "policy-zero",
            "accepted_qualification": acc["result"]["accepted_qualification"]["identity"],
        })
        assert sel["status"] == "succeeded", sel

        limits_path = work / "limits.json"
        limits_path.write_text(json.dumps(adapter.limits) + "\n", encoding="utf-8")
        insp = run_bounded(
            [str(adapter.executable), "--workspace", str(workspace), "--limits", str(limits_path), "inspect", "--dataset", "guard-docs"],
            timeout=adapter.timeout,
            limit=adapter.capture_bytes,
            stop_on_stdout_limit=True,
        )
        assert insp["exitCode"] == 0
        auth = json.loads(insp["stdout"])["authority"]

        cat_dir = tmp_path / "frozen-cat"
        assert assemble_catalog(COMMERCE_PROJECT, exports=("dcat",), output=cat_dir).report["decision"] == "passed"
        captured = load_catalog_artifacts(cat_dir)
        frozen = export_frozen_catalog_release(captured, expected_lock_sha256=captured.lock_sha256)

        declared = {"docs": pa.schema([pa.field("id", pa.int64()), pa.field("bucket_day", pa.string())])}
        dest = harness.destination("guard-bucket")
        inputs = managed_job_publication_inputs(sel, authority=auth)
        sealed_parquet = Path(inputs["completed_outputs"]["docs_day"]["completion"]["path"])
        assert sealed_parquet.is_file()

        # Build plan with declared_schemas verified directly against sealed job output
        plan = build_remote_publication_plan(
            job_inputs=inputs,
            catalog_release=frozen,
            logical_tables=[
                LogicalTableSpec(
                    table_name="docs",
                    partition_keys=("bucket_day",),
                    members=(LogicalTableMemberSpec("docs_day", {"bucket_day": "2026-11-25"}),),
                )
            ],
            destination=dest,
            operation="op-1",
            expected_pointer=ExpectedPointer.absent(),
            declared_schemas=declared,
        )

        # Dry run + full publish with native readback + anonymous HTTP consumer readback
        dry = dry_run_remote_publication(
            plan,
            destination=dest,
            declared_schemas=declared,
        )
        assert dry["status"] == "dry_run_accepted"
        assert dry["schema_parity"]["docs"]["columns"] == ["id", "bucket_day"]

        secret_values = {"DDK_PUB_GUARD_ACCESS": "acc", "DDK_PUB_GUARD_SECRET": "sec"}
        pub = publish_and_verify_remote_publication(
            plan,
            destination=dest,
            publisher=publisher,
            fetch_public_object=lambda rel: harness.fetch_http_object("guard-bucket", rel),
            declared_schemas=declared,
            verify_member_bytes=True,
            secret_env=secret_values,
        )
        assert pub["status"] == "published_public_readback"
        assert pub["wrote"] is True
        assert pub["schema_parity"]["docs"]["files_checked"] == 1

        # Also check standalone verify_http_consumer_readback with declared_schemas
        direct = verify_http_consumer_readback(
            lambda rel: harness.fetch_http_object("guard-bucket", rel),
            dest,
            expected_etag=pub["etag"],
            expected_release_id=plan.release_id,
            declared_schemas=declared,
            verify_member_bytes=True,
        )
        assert direct["verified_schemas"]["docs"]["files_checked"] == 1
        assert direct["public_bytes_read"] == pub["public_bytes_read"]
    finally:
        harness.close()


def test_concurrent_external_bundle_and_readback_deterministic_and_fail_closed(tmp_path):
    shard_count = 104
    per_shard_delay = 0.015
    schema = pa.schema([
        pa.field("shard_id", pa.int64(), nullable=False),
        pa.field("agency_code", pa.string(), nullable=False),
    ])
    odcs_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:fwn4:contract:shards",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "shards",
                "physicalType": "table",
                "properties": [
                    {"name": "shard_id", "logicalType": "integer", "physicalType": "int64", "required": True},
                    {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
                ],
            }
        ],
    }

    objects_lock = threading.RLock()
    objects: dict[str, tuple[bytes, str]] = {}
    corrupt_body_keys: set[str] = set()
    corrupt_footer_keys: set[str] = set()
    fail_head_keys: dict[str, int] = {}
    fail_get_keys: dict[str, int] = {}
    extra_delay_keys: dict[str, float] = {}

    class _ConcurrentRangeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def _key(self) -> str:
            return urllib.parse.unquote(self.path.split("?", 1)[0]).lstrip("/")

        def _delay_if_shard(self, key: str) -> None:
            if key.endswith(".parquet"):
                time.sleep(per_shard_delay + extra_delay_keys.get(key, 0.0))

        def _send(self, code: int, body: bytes = b"", headers: dict[str, str] | None = None) -> None:
            self.send_response(code)
            hdrs = dict(headers or {})
            if not any(k.lower() == "content-length" for k in hdrs):
                self.send_header("Content-Length", str(len(body)))
            for k, v in hdrs.items():
                self.send_header(k, v)
            self.end_headers()
            if body and self.command != "HEAD":
                self.wfile.write(body)

        def do_HEAD(self):
            key = self._key()
            self._delay_if_shard(key)
            if key in fail_head_keys:
                self._send(fail_head_keys[key])
                return
            with objects_lock:
                item = objects.get(key)
            if item is None:
                self._send(404)
                return
            raw, ctype = item
            etag = f'"{_sha256_hex(raw)}"'
            self._send(200, headers={"ETag": etag, "Content-Type": ctype, "Content-Length": str(len(raw))})

        def do_GET(self):
            key = self._key()
            self._delay_if_shard(key)
            if key in fail_get_keys:
                self._send(fail_get_keys[key], b"injected error")
                return
            with objects_lock:
                item = objects.get(key)
            if item is None:
                self._send(404, b"not found")
                return
            raw, ctype = item
            if key in corrupt_body_keys:
                raw = b"CORRUPTED" + raw[9:]
            elif key in corrupt_footer_keys:
                # Flip bytes in the Parquet footer metadata while keeping total length intact
                raw = raw[:-12] + b"XXXX" + raw[-8:]
            etag = f'"{_sha256_hex(raw)}"'
            rng = self.headers.get("Range")
            if rng:
                m = re.fullmatch(r"bytes=(\d+)-(\d*)", rng.strip())
                if not m:
                    self._send(416, b"invalid range")
                    return
                start = int(m.group(1))
                end = min(int(m.group(2)) if m.group(2) else len(raw) - 1, len(raw) - 1)
                if start >= len(raw) or end < start:
                    self._send(416, b"range not satisfiable")
                    return
                slice_bytes = raw[start : end + 1]
                self._send(
                    206,
                    slice_bytes,
                    headers={
                        "ETag": etag,
                        "Content-Type": ctype,
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes {start}-{end}/{len(raw)}",
                    },
                )
                return
            self._send(200, raw, headers={"ETag": etag, "Content-Type": ctype, "Accept-Ranges": "bytes"})

    class _Server(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = True

    srv = _Server(("127.0.0.1", 0), _ConcurrentRangeHandler)
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    base_url = f"http://127.0.0.1:{srv.server_address[1]}"

    try:
        member_specs = []
        expected_remote_keys = []
        total_member_bytes = 0
        for idx in range(shard_count):
            ag = f"AG{idx:03d}"
            rkey = f"shards/agency_code={ag}/shard_{idx:03d}.parquet"
            p_path = tmp_path / "src_shards" / f"shard_{idx:03d}.parquet"
            raw = _write_parquet(
                p_path,
                pa.Table.from_pylist([{"shard_id": idx, "agency_code": ag}], schema=schema),
            )
            footer_len = int.from_bytes(raw[-8:-4], "little")
            footer_sha = _sha256_hex(raw[len(raw) - 8 - footer_len : -8])
            with objects_lock:
                objects[rkey] = (raw, "application/vnd.apache.parquet")
            expected_remote_keys.append(rkey)
            total_member_bytes += len(raw)
            member_specs.append(
                ExternalParquetObjectSpec(
                    table_name="shards",
                    remote_key=rkey,
                    url=f"{base_url}/{rkey}",
                    sha256=_sha256_hex(raw),
                    footer_sha256=footer_sha,
                    size=len(raw),
                    rows=1,
                    partition_values={"agency_code": ag},
                    output_name=f"shards__{idx:03d}",
                    allow_insecure_http=True,
                )
            )

        dest = RemoteDestination(
            owned_prefix="s3://fwn4-bkt/ddk",
            properties={"public_base_url": base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        table_spec = ExternalTableSpec(
            table_name="shards",
            contract=odcs_contract,
            partition_keys=("agency_code",),
            members=tuple(member_specs),
        )

        t0 = time.perf_counter()
        bundle_seq = build_external_generation_bundle(
            tables=[table_spec],
            destination=dest,
            output_dir=tmp_path / "cat_seq",
            dataset="fwn4-shards",
            observed_at="2026-12-01T00:00:00Z",
            expected_prior_release_id=None,
            allow_insecure_http=True,
            max_workers=1,
        )
        t_bundle_seq = time.perf_counter() - t0

        t0 = time.perf_counter()
        bundle_par = build_external_generation_bundle(
            tables=[table_spec],
            destination=dest,
            output_dir=tmp_path / "cat_par",
            dataset="fwn4-shards",
            observed_at="2026-12-01T00:00:00Z",
            expected_prior_release_id=None,
            allow_insecure_http=True,
            max_workers=8,
        )
        t_bundle_par = time.perf_counter() - t0

        assert bundle_par.release_id == bundle_seq.release_id
        assert bundle_par.schema_parity == bundle_seq.schema_parity
        assert [p["remote_key"] for p in bundle_par.schema_parity] == expected_remote_keys
        assert t_bundle_par < t_bundle_seq * 0.5, f"Expected bundle speedup: par={t_bundle_par:.3f}s vs seq={t_bundle_seq:.3f}s"

        # Seed pointer, release manifest, and catalog artifacts on HTTP server for readback tests
        with objects_lock:
            objects[dest.pointer_key] = (bundle_par.plan.pointer_bytes, "application/json")
            ptr_doc = json.loads(bundle_par.plan.pointer_bytes.decode("utf-8"))
            objects[ptr_doc["release_manifest"]["remote_key"]] = (bundle_par.plan.manifest_bytes, "application/json")
            for art in bundle_par.plan.publish_command["catalog_artifacts"]:
                art_bytes = (
                    base64.b64decode(art["bytes_base64"])
                    if "bytes_base64" in art
                    else Path(art["path"]).read_bytes()
                )
                objects[art["remote_key"]] = (art_bytes, art["content_type"])

        fetcher = _build_anonymous_http_fetcher(base_url, allow_insecure_http=True)

        # Range mode readback: deterministic order & schema parity + significant speedup
        t0 = time.perf_counter()
        rb_range_seq = verify_http_consumer_readback(
            fetcher,
            dest,
            declared_schemas={"shards": odcs_contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
            max_workers=1,
        )
        t_rb_seq = time.perf_counter() - t0

        t0 = time.perf_counter()
        rb_range_par = verify_http_consumer_readback(
            fetcher,
            dest,
            declared_schemas={"shards": odcs_contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
            max_workers=8,
        )
        t_rb_par = time.perf_counter() - t0

        assert rb_range_par["verified_members"] == rb_range_seq["verified_members"]
        assert [m["remote_key"] for m in rb_range_par["verified_members"]] == expected_remote_keys
        assert rb_range_par["verified_schemas"] == rb_range_seq["verified_schemas"]
        assert rb_range_par["public_bytes_read"] == rb_range_seq["public_bytes_read"]
        assert rb_range_par["verified_schemas"]["shards"]["files_checked"] == shard_count
        assert t_rb_par < t_rb_seq * 0.5, f"Expected readback speedup: par={t_rb_par:.3f}s vs seq={t_rb_seq:.3f}s"

        # HEAD mode and full-bytes mode readback preserve identical order & counts
        rb_head_seq = verify_http_consumer_readback(
            fetcher, dest, verify_member_bytes=False, allow_insecure_http=True, max_workers=1
        )
        rb_head_par = verify_http_consumer_readback(
            fetcher, dest, verify_member_bytes=False, allow_insecure_http=True, max_workers=8
        )
        assert rb_head_par["verified_members"] == rb_head_seq["verified_members"]
        assert [m["remote_key"] for m in rb_head_par["verified_members"]] == expected_remote_keys

        rb_full_par = verify_http_consumer_readback(
            fetcher,
            dest,
            verify_member_bytes=True,
            declared_schemas={"shards": odcs_contract},
            schema_readback_mode="full",
            allow_insecure_http=True,
            max_workers=8,
        )
        assert [m["remote_key"] for m in rb_full_par["verified_members"]] == expected_remote_keys
        assert rb_full_par["verified_schemas"] == rb_range_seq["verified_schemas"]
        assert rb_full_par["public_bytes_read"] > total_member_bytes

        # Fail closed deterministically on earliest failing shard even when a later shard fails sooner in wall time
        early_key = expected_remote_keys[5]
        late_key = expected_remote_keys[42]
        extra_delay_keys[early_key] = 0.06

        # 1) Range mode: corrupt footer on #5 (delayed) and HTTP 404 on #42 (fast) -> #5 wins deterministically
        corrupt_footer_keys.add(early_key)
        fail_get_keys[late_key] = 404
        with pytest.raises(CatalogError) as range_err:
            verify_http_consumer_readback(
                fetcher,
                dest,
                declared_schemas={"shards": odcs_contract},
                schema_readback_mode="range",
                allow_insecure_http=True,
                max_workers=8,
            )
        assert early_key in str(range_err.value)
        assert range_err.value.code == "CATALOG-REMOTE-INTEGRITY"

        # 2) build_external_generation_bundle: #5 has corrupted footer (delayed), #42 returns 404 (fast) -> #5 wins
        with pytest.raises(CatalogError) as bundle_err:
            build_external_generation_bundle(
                tables=[table_spec],
                destination=dest,
                output_dir=tmp_path / "cat_fail",
                dataset="fwn4-shards",
                expected_prior_release_id=None,
                allow_insecure_http=True,
                max_workers=8,
            )
        # The corrupted response has a different ETag. Reject it before the
        # schema comparison, even when a later shard fails sooner.
        assert bundle_err.value.code == "CATALOG-REMOTE-INTEGRITY"
        assert early_key in str(bundle_err.value)
        assert "ETag changed mid-read" in str(bundle_err.value)
        corrupt_footer_keys.clear()
        fail_get_keys.clear()

        # 3) Full-byte mode: corrupt body on #5 (delayed) and #42 (fast) -> #5 wins
        corrupt_body_keys.update({early_key, late_key})
        with pytest.raises(ValueError, match=re.escape(early_key)):
            verify_http_consumer_readback(
                fetcher,
                dest,
                verify_member_bytes=True,
                allow_insecure_http=True,
                max_workers=8,
            )
        corrupt_body_keys.clear()

        # 4) HEAD mode: HTTP 500 on #5 (delayed) and #42 (fast) -> #5 wins
        fail_head_keys[early_key] = 500
        fail_head_keys[late_key] = 500
        with pytest.raises(CatalogError) as head_err:
            verify_http_consumer_readback(
                fetcher, dest, verify_member_bytes=False, allow_insecure_http=True, max_workers=8
            )
        assert early_key in str(head_err.value)
    finally:
        srv.shutdown()
        srv.server_close()

def test_max_workers_validation_and_custom_callable_thread_safety(tmp_path):
    from ddk.catalog_access import _HttpRangeParquetFile

    # Existing 16 MiB Parquet footer budget remains untouched
    assert (_HttpRangeParquetFile.__init__.__kwdefaults__ or {})["max_bytes_fetched"] == (16 << 20)

    schema = pa.schema([pa.field("id", pa.string(), nullable=False)])
    odcs_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:fwn4:contract:tiny",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "tiny",
                "physicalType": "table",
                "properties": [{"name": "id", "logicalType": "string", "physicalType": "string", "required": True}],
            }
        ],
    }
    shards = {}
    member_specs = []
    for idx in range(6):
        rkey = f"tiny/part_{idx}.parquet"
        p = tmp_path / f"part_{idx}.parquet"
        raw = _write_parquet(p, pa.Table.from_pylist([{"id": f"x{idx}"}], schema=schema))
        shards[rkey] = raw
        member_specs.append(
            ExternalParquetObjectSpec(
                table_name="tiny",
                remote_key=rkey,
                sha256=_sha256_hex(raw),
                size=len(raw),
                rows=1,
                partition_values={"shard": f"{idx}"},
                output_name=f"tiny__{idx}",
            )
        )
    dest = RemoteDestination(
        owned_prefix="s3://tiny-bkt/ddk",
        release_prefix="ddk/releases",
        pointer_key="ddk/current.json",
    )
    table_spec = ExternalTableSpec(
        table_name="tiny",
        contract=odcs_contract,
        partition_keys=("shard",),
        members=tuple(member_specs),
    )

    # Build a valid bundle once using local_parquet_paths
    local_map = {f"tiny/part_{idx}.parquet": tmp_path / f"part_{idx}.parquet" for idx in range(6)}
    bundle = build_external_generation_bundle(
        tables=[table_spec],
        destination=dest,
        output_dir=tmp_path / "cat_ok",
        dataset="tiny-ds",
        local_parquet_paths=local_map,
        expected_prior_release_id=None,
        max_workers=4,
    )

    # Validation rejects non-int, bool, 0, and negative values on all public entrypoints
    for bad in (0, -1, True, False, "8", 1.5):
        with pytest.raises(ValueError, match="max_workers"):
            verify_http_consumer_readback(lambda _k: (b"", None), dest, max_workers=bad)  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="max_workers"):
            build_external_generation_bundle(
                tables=[table_spec],
                destination=dest,
                output_dir=tmp_path / "cat_bad",
                local_parquet_paths=local_map,
                max_workers=bad,  # type: ignore[arg-type]
            )
        with pytest.raises(ValueError, match="max_workers"):
            dry_run_remote_publication(bundle, destination=dest, max_workers=bad)  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="max_workers"):
            publish_and_verify_remote_publication(
                bundle, destination=dest, fetch_public_object=lambda _k: (b"", None), publish_fn=lambda _p: {}, max_workers=bad  # type: ignore[arg-type]
            )

    # Custom storage / fetch_object WITHOUT thread_safe=True defaults safely to 1 worker
    def _make_tracking_storage(*, thread_safe: bool):
        state_lock = threading.Lock()
        active = 0
        max_active = 0
        meta_objs: dict[str, tuple[bytes, str]] = {k: (v, f'"{_sha256_hex(v)}"') for k, v in shards.items()}
        ptr_doc = json.loads(bundle.plan.pointer_bytes.decode("utf-8"))
        meta_objs[dest.pointer_key] = (bundle.plan.pointer_bytes, f'"{_sha256_hex(bundle.plan.pointer_bytes)}"')
        meta_objs[ptr_doc["release_manifest"]["remote_key"]] = (
            bundle.plan.manifest_bytes,
            f'"{_sha256_hex(bundle.plan.manifest_bytes)}"',
        )
        for art in bundle.plan.publish_command["catalog_artifacts"]:
            art_bytes = base64.b64decode(art["bytes_base64"]) if "bytes_base64" in art else Path(art["path"]).read_bytes()
            meta_objs[art["remote_key"]] = (art_bytes, f'"{_sha256_hex(art_bytes)}"')

        class _TrackingStorage:
            def _enter(self):
                nonlocal active, max_active
                with state_lock:
                    active += 1
                    if active > max_active:
                        max_active = active

            def _exit(self):
                nonlocal active
                with state_lock:
                    active -= 1

            def head_object(self, key: str):
                self._enter()
                try:
                    if key.endswith(".parquet"):
                        time.sleep(0.02)
                    raw, etag = meta_objs[key]
                    return {"key": key, "size": len(raw), "etag": etag}
                finally:
                    self._exit()

            def get_bytes(self, key: str, *, byte_range=None):
                self._enter()
                try:
                    if key.endswith(".parquet"):
                        time.sleep(0.02)
                    raw, _ = meta_objs[key]
                    if byte_range is not None:
                        s, e = byte_range
                        return raw[s : e + 1]
                    return raw
                finally:
                    self._exit()

        inst = _TrackingStorage()
        if thread_safe:
            inst.thread_safe = True  # type: ignore[attr-defined]

        def _fetch(key: str):
            return inst.get_bytes(key), inst.head_object(key)["etag"]

        _fetch.head_object = inst.head_object  # type: ignore[attr-defined]
        if thread_safe:
            _fetch.thread_safe = True  # type: ignore[attr-defined]
        return inst, _fetch, lambda: max_active

    seq_storage, seq_fetch, seq_peak = _make_tracking_storage(thread_safe=False)
    build_external_generation_bundle(
        tables=[table_spec],
        destination=dest,
        output_dir=tmp_path / "cat_track_seq",
        dataset="tiny-ds",
        storage=seq_storage,
        max_workers=8,
    )
    assert seq_peak() == 1
    verify_http_consumer_readback(seq_fetch, dest, verify_member_bytes=True, max_workers=8)
    assert seq_peak() == 1
    verify_http_consumer_readback(seq_fetch, dest, verify_member_bytes=False, max_workers=8)
    assert seq_peak() == 1

    par_storage, par_fetch, par_peak = _make_tracking_storage(thread_safe=True)
    build_external_generation_bundle(
        tables=[table_spec],
        destination=dest,
        output_dir=tmp_path / "cat_track_par",
        dataset="tiny-ds",
        storage=par_storage,
        max_workers=8,
    )
    assert par_peak() > 1
    verify_http_consumer_readback(par_fetch, dest, verify_member_bytes=True, max_workers=8)
    assert par_peak() > 1
    verify_http_consumer_readback(par_fetch, dest, verify_member_bytes=False, max_workers=8)
    assert par_peak() > 1


def test_live_external_guardrails_etag_flip_verify_bytes_and_pinned_size_drift(tmp_path: Path) -> None:
    """Verify live_external fail-closed guardrails while keeping pinned size drift strict."""
    schema = pa.schema([pa.field("id", pa.string(), nullable=False), pa.field("val", pa.int64(), nullable=False)])
    odcs_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:guard:contract:items",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "items",
                "physicalType": "table",
                "properties": [
                    {"name": "id", "logicalType": "string", "physicalType": "string", "required": True},
                    {"name": "val", "logicalType": "integer", "physicalType": "int64", "required": True},
                ],
            }
        ],
    }

    # 1. Spec & descriptor source_mode invariants
    with pytest.raises(CatalogError, match="source_mode"):
        ExternalTableSpec(
            table_name="items",
            contract=odcs_contract,
            source_mode="bogus",
            members=(ExternalParquetObjectSpec(table_name="items", remote_key="items/p.parquet"),),
        )
    with pytest.raises(CatalogError, match="sha256"):
        ExternalTableSpec(
            table_name="items",
            contract=odcs_contract,
            source_mode="pinned",
            members=(ExternalParquetObjectSpec(table_name="items", remote_key="items/p.parquet", size=100, rows=1),),
        )
    with pytest.raises(CatalogError, match="sha256"):
        ExternalParquetObjectSpec(table_name="items", remote_key="items/p.parquet", sha256="bad-hex")
    with pytest.raises(CatalogError, match="sha256"):
        normalize_external_generation_descriptor(
            {
                "tables": [
                    {
                        "table_name": "items",
                        "contract": odcs_contract,
                        "source_mode": "live_external",
                        "remote_key": "items/p.parquet",
                        "sha256": "xyz",
                    }
                ]
            }
        )

    v1_bytes = _write_parquet(
        tmp_path / "v1.parquet",
        pa.Table.from_pylist([{"id": "k1", "val": 10}, {"id": "k2", "val": 20}], schema=schema),
    )
    v2_bytes = _write_parquet(
        tmp_path / "v2.parquet",
        pa.Table.from_pylist(
            [{"id": "k1", "val": 10}, {"id": "k2", "val": 20}, {"id": "k3", "val": 30}],
            schema=schema,
        ),
    )
    assert len(v1_bytes) != len(v2_bytes)

    state_lock = threading.RLock()
    objects: dict[str, tuple[bytes, str, str]] = {}
    flip_range_etag_for: set[str] = set()
    range_conditions: list[tuple[str, str | None]] = []

    class _GuardHttpHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def _key(self) -> str:
            return urllib.parse.unquote(self.path.split("?", 1)[0]).lstrip("/")

        def _send(self, code: int, body: bytes = b"", headers: dict[str, str] | None = None) -> None:
            self.send_response(code)
            hdrs = dict(headers or {})
            if not any(k.lower() == "content-length" for k in hdrs):
                self.send_header("Content-Length", str(len(body)))
            for k, v in hdrs.items():
                self.send_header(k, v)
            self.end_headers()
            if body and self.command != "HEAD":
                self.wfile.write(body)

        def do_HEAD(self):
            key = self._key()
            with state_lock:
                item = objects.get(key)
            if item is None:
                self._send(404)
                return
            raw, ctype, etag = item
            self._send(200, headers={"ETag": etag, "Content-Type": ctype, "Content-Length": str(len(raw))})

        def do_GET(self):
            key = self._key()
            with state_lock:
                item = objects.get(key)
                should_flip = key in flip_range_etag_for
                if self.headers.get("Range"):
                    range_conditions.append((key, self.headers.get("If-Match")))
            if item is None:
                self._send(404, b"not found")
                return
            raw, ctype, etag = item
            if should_flip:
                etag = '"etag-flipped-mid-read"'
            rng = self.headers.get("Range")
            if rng:
                m = re.fullmatch(r"bytes=(\d+)-(\d*)", rng.strip())
                if not m:
                    self._send(416, b"invalid range")
                    return
                start = int(m.group(1))
                end = min(int(m.group(2)) if m.group(2) else len(raw) - 1, len(raw) - 1)
                if start >= len(raw) or end < start:
                    self._send(416, b"range not satisfiable")
                    return
                self._send(
                    206,
                    raw[start : end + 1],
                    headers={
                        "ETag": etag,
                        "Content-Type": ctype,
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes {start}-{end}/{len(raw)}",
                    },
                )
                return
            self._send(200, raw, headers={"ETag": etag, "Content-Type": ctype, "Accept-Ranges": "bytes"})

    class _Server(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = True

    srv = _Server(("127.0.0.1", 0), _GuardHttpHandler)
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    base_url = f"http://127.0.0.1:{srv.server_address[1]}"

    def _publish_bundle_to_http(bundle, dest: RemoteDestination) -> None:
        with state_lock:
            objects[dest.pointer_key] = (bundle.plan.pointer_bytes, "application/json", '"ptr-etag"')
            ptr_doc = json.loads(bundle.plan.pointer_bytes.decode("utf-8"))
            objects[ptr_doc["release_manifest"]["remote_key"]] = (
                bundle.plan.manifest_bytes,
                "application/json",
                '"man-etag"',
            )
            for art in bundle.plan.publish_command["catalog_artifacts"]:
                raw_art = (
                    base64.b64decode(art["bytes_base64"])
                    if "bytes_base64" in art
                    else Path(art["path"]).read_bytes()
                )
                objects[art["remote_key"]] = (raw_art, art["content_type"], f'"{_sha256_hex(raw_art)}"')

    try:
        live_key = "live/items.parquet"
        pinned_key = "pinned/items.parquet"
        with state_lock:
            objects[live_key] = (v1_bytes, "application/vnd.apache.parquet", '"live-v1"')
            objects[pinned_key] = (v1_bytes, "application/vnd.apache.parquet", '"pinned-v1"')

        live_dest = RemoteDestination(
            owned_prefix="s3://guard-bkt/live-ddk",
            properties={"public_base_url": base_url},
            release_prefix="live-ddk/releases",
            pointer_key="live-ddk/current.json",
        )
        live_bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="items",
                    contract=odcs_contract,
                    source_mode="live_external",
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="items",
                            remote_key=live_key,
                            url=f"{base_url}/{live_key}",
                            allow_insecure_http=True,
                        ),
                    ),
                )
            ],
            destination=live_dest,
            output_dir=tmp_path / "live_guard_cat",
            dataset="guard-live",
            expected_prior_release_id=None,
            allow_insecure_http=True,
        )
        _publish_bundle_to_http(live_bundle, live_dest)
        live_cat_doc = json.loads((live_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert live_cat_doc["representations"][0]["sourceMode"] == "live_external"

        pinned_dest = RemoteDestination(
            owned_prefix="s3://guard-bkt/pinned-ddk",
            properties={"public_base_url": base_url},
            release_prefix="pinned-ddk/releases",
            pointer_key="pinned-ddk/current.json",
        )
        pinned_bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="items",
                    contract=odcs_contract,
                    source_mode="pinned",
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="items",
                            remote_key=pinned_key,
                            url=f"{base_url}/{pinned_key}",
                            sha256=_sha256_hex(v1_bytes),
                            size=len(v1_bytes),
                            rows=2,
                            allow_insecure_http=True,
                        ),
                    ),
                )
            ],
            destination=pinned_dest,
            output_dir=tmp_path / "pinned_guard_cat",
            dataset="guard-pinned",
            expected_prior_release_id=None,
            allow_insecure_http=True,
        )
        _publish_bundle_to_http(pinned_bundle, pinned_dest)
        pinned_cat_doc = json.loads((pinned_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert "sourceMode" not in pinned_cat_doc["representations"][0]

        fetcher = _build_anonymous_http_fetcher(base_url, allow_insecure_http=True)

        # 2. verify_member_bytes=True on live_external FAILS closed
        with pytest.raises(ValueError, match="live_external"):
            verify_http_consumer_readback(fetcher, live_dest, verify_member_bytes=True, allow_insecure_http=True)
        with pytest.raises(ValueError, match="live_external"):
            publish_and_verify_remote_publication(
                live_bundle,
                destination=live_dest,
                fetch_public_object=fetcher,
                publish_fn=lambda _p: {},
                verify_member_bytes=True,
                allow_insecure_http=True,
            )

        # 3. Mid-read ETag flip between HEAD and Range FAILS closed everywhere
        with state_lock:
            flip_range_etag_for.add(live_key)
        try:
            with pytest.raises(CatalogError) as direct_flip:
                _HttpRangeParquetFile(
                    f"{base_url}/{live_key}",
                    expected_byte_size=None,
                    allow_insecure_http=True,
                )
            assert direct_flip.value.code == "CATALOG-REMOTE-INTEGRITY"
            assert "ETag" in str(direct_flip.value)

            with pytest.raises(CatalogError) as rb_flip:
                verify_http_consumer_readback(fetcher, live_dest, allow_insecure_http=True)
            assert rb_flip.value.code == "CATALOG-REMOTE-INTEGRITY"

            read_flip = serve_catalog_read(
                live_bundle.catalog_dir,
                expected_lock_sha256=live_bundle.lock_sha256,
                dataset="items",
                allow_insecure_http=True,
            )
            assert read_flip["status"] == "incomplete"
            assert read_flip["outcome"] == "incomplete"
            assert read_flip["rows"] == []
            assert "ETag" in read_flip["reason"]
        finally:
            with state_lock:
                flip_range_etag_for.clear()

        # 3b. Multi-Range session: ETag matches on HEAD + tail Range, then flips before subsequent Range read
        rf_multi = _HttpRangeParquetFile(
            f"{base_url}/{live_key}",
            expected_byte_size=None,
            tail_preload_bytes=32,
            allow_insecure_http=True,
        )
        with state_lock:
            flip_range_etag_for.add(live_key)
        try:
            with pytest.raises(CatalogError) as multi_flip:
                pq.ParquetFile(rf_multi).read()
            assert multi_flip.value.code == "CATALOG-REMOTE-INTEGRITY"
            assert "ETag" in str(multi_flip.value)
        finally:
            with state_lock:
                flip_range_etag_for.clear()

        # A cached GET can disagree with HEAD even when size and schema are unchanged.
        with state_lock:
            range_conditions.clear()
            flip_range_etag_for.add(pinned_key)
        with pytest.raises(CatalogError, match="ETag"):
            verify_http_consumer_readback(
                fetcher, pinned_dest, declared_schemas={"items": odcs_contract},
                schema_readback_mode="range", allow_insecure_http=True,
            )
        result = serve_catalog_read(
            pinned_bundle.catalog_dir, expected_lock_sha256=pinned_bundle.lock_sha256,
            dataset="items", allow_insecure_http=True,
        )
        assert result["status"] == "incomplete" and result["rows"] == []
        with state_lock:
            assert range_conditions == [(pinned_key, '"pinned-v1"')] * 2
            flip_range_etag_for.clear()

        # A small file fits in a single range. Even a reused tag cannot hide
        # a changed byte in a data page when the catalog pins the full digest.
        corrupted = v1_bytes[:8] + bytes([v1_bytes[8] ^ 1]) + v1_bytes[9:]
        with state_lock:
            objects[pinned_key] = (corrupted, "application/vnd.apache.parquet", '"pinned-v1"')
        result = serve_catalog_read(
            pinned_bundle.catalog_dir, expected_lock_sha256=pinned_bundle.lock_sha256,
            dataset="items", allow_insecure_http=True,
        )
        assert result["status"] == "incomplete" and result["rows"] == []
        assert "SHA-256" in result["reason"]

        # 4. "pinned" STILL fails closed on upstream size drift
        with state_lock:
            objects[pinned_key] = (v2_bytes, "application/vnd.apache.parquet", '"pinned-v2"')

        with pytest.raises(CatalogError) as pinned_rb_drift:
            verify_http_consumer_readback(fetcher, pinned_dest, allow_insecure_http=True)
        assert pinned_rb_drift.value.code == "CATALOG-REMOTE-INTEGRITY"
        assert "Content-Length" in str(pinned_rb_drift.value)

        pinned_read_drift = serve_catalog_read(
            pinned_bundle.catalog_dir,
            expected_lock_sha256=pinned_bundle.lock_sha256,
            dataset="items",
            allow_insecure_http=True,
        )
        assert pinned_read_drift["status"] == "incomplete"
        assert pinned_read_drift["outcome"] == "incomplete"
        assert pinned_read_drift["rows"] == []
    finally:
        srv.shutdown()
        srv.server_close()


def test_ddk_sqes_remote_destination_prefix_containment_guards(tmp_path):
    """ddk-sqes: guard cloudflare_r2_destination, storage= publishers, and CLI against prefix escapes."""
    from ddk.cli import main as ddk_cli_main
    from ddk.platform import LocalFilesystemStorageAdapter
    from ddk.publication import cloudflare_r2_destination

    # 1. cloudflare_r2_destination derives in-prefix defaults and accepts valid in-prefix overrides
    r2_default = cloudflare_r2_destination("acct1", "dad-spicygov", "ddk-catalogs/eavs-clc")
    assert r2_default.owned_prefix == "s3://dad-spicygov/ddk-catalogs/eavs-clc"
    assert r2_default.release_prefix == "ddk-catalogs/eavs-clc/releases"
    assert r2_default.pointer_key == "ddk-catalogs/eavs-clc/current.json"

    r2_custom = cloudflare_r2_destination(
        "acct1",
        "dad-spicygov",
        "/ddk-catalogs/eavs-clc/",
        release_prefix="ddk-catalogs/eavs-clc/v2/releases",
        pointer_key="ddk-catalogs/eavs-clc/v2/current.json",
    )
    assert r2_custom.release_prefix == "ddk-catalogs/eavs-clc/v2/releases"
    assert r2_custom.pointer_key == "ddk-catalogs/eavs-clc/v2/current.json"

    # 2. cloudflare_r2_destination & provider='cloudflare-r2' reject unprefixed, sibling, dot, and traversal escapes
    for bad_rel, bad_ptr in (
        ("releases", "ddk-catalogs/eavs-clc/current.json"),
        ("ddk-catalogs/eavs-clc/releases", "current.json"),
        ("ddk-catalogs/eavs-clc2/releases", "ddk-catalogs/eavs-clc/current.json"),
        ("ddk-catalogs/eavs-clc/releases", "ddk-catalogs/eavs-clc2/current.json"),
        ("ddk-catalogs/eavs-clc/../releases", "ddk-catalogs/eavs-clc/current.json"),
        ("ddk-catalogs/eavs-clc/releases", "ddk-catalogs/eavs-clc"),
        (".", "ddk-catalogs/eavs-clc/current.json"),
        ("ddk-catalogs/eavs-clc/releases", "."),
        ("", "ddk-catalogs/eavs-clc/current.json"),
    ):
        with pytest.raises(ValueError):
            cloudflare_r2_destination(
                "acct1",
                "dad-spicygov",
                "ddk-catalogs/eavs-clc",
                release_prefix=bad_rel,
                pointer_key=bad_ptr,
            )

    with pytest.raises(ValueError, match="escapes owned_prefix"):
        RemoteDestination(
            owned_prefix="s3://bkt/sub",
            properties={"provider": "cloudflare-r2"},
            release_prefix="releases",
            pointer_key="current.json",
        )
    for bad_dot_kw in ({"release_prefix": "."}, {"pointer_key": "."}):
        with pytest.raises(ValueError):
            RemoteDestination(owned_prefix="s3://bkt", properties={"provider": "cloudflare-r2"}, **bad_dot_kw)

    # 3. Malformed owned_prefix values (dots, empty ?/#, control/whitespace, bad bucket) fail closed
    for bad_owned in (
        "s3://",
        "s3:///sub",
        "s3://bkt/.",
        "s3://bkt/./",
        "s3://bkt//sub",
        "s3://bkt/sub/../evil",
        "s3://bkt?",
        "s3://bkt#",
        "s3://bkt/sub?",
        "s3://bkt/sub#",
        "s3://bkt/sub?x=1",
        "s3://bkt/sub#frag",
        "s3://bkt/sub\n",
        "s3://bkt/sub\r",
        "s3://bkt/sub\t",
        "s3://bkt name/sub",
        "s3://bkt/sub\\evil",
        "s3://user@bkt/sub",
    ):
        with pytest.raises(ValueError):
            RemoteDestination(owned_prefix=bad_owned)

    # Root-owned buckets still validate artifact_keys against path traversal
    from ddk.publication import _validate_bucket_scoped_keys

    for bad_art in ("../evil", "/abs/path", "", "."):
        with pytest.raises(ValueError):
            _validate_bucket_scoped_keys("s3://bkt", "releases", "current.json", artifact_keys=(bad_art,))

    # 4. Root-owned buckets allow root keys and nested keys cleanly
    for root_owned in ("s3://dad-spicygov", "s3://dad-spicygov/"):
        d_root = RemoteDestination(owned_prefix=root_owned, properties={"provider": "cloudflare-r2"})
        assert d_root.release_prefix == "releases"
        assert d_root.pointer_key == "current.json"
        d_nested = RemoteDestination(
            owned_prefix=root_owned,
            properties={"provider": "cloudflare-r2"},
            release_prefix="ddk-catalogs/spicy-regs/releases",
            pointer_key="ddk-catalogs/spicy-regs/current.json",
        )
        assert d_nested.release_prefix == "ddk-catalogs/spicy-regs/releases"

    # 5. Storage-backed dry_run / publish / expected-prior CAS refuse escaping keys BEFORE any storage I/O
    local_pq = tmp_path / "items.parquet"
    pq.write_table(pa.table({"id": pa.array([1, 2], type=pa.int64())}), local_pq)
    pq_bytes = local_pq.read_bytes()
    pq_sha = _sha256_hex(pq_bytes)
    odcs_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:sqes:items",
        "version": "1.0.0",
        "status": "active",
        "name": "items",
        "schema": [
            {
                "name": "items",
                "logicalType": "object",
                "properties": [
                    {"name": "id", "logicalType": "integer", "physicalType": "int64", "required": True, "primaryKey": True}
                ],
            }
        ],
    }

    class _RecordingStorage:
        def __init__(self):
            self.calls: list[tuple[str, str]] = []

        def head_object(self, key: str):
            self.calls.append(("head", key))
            raise AssertionError(f"storage.head_object({key!r}) must not be called on escaping prefix")

        def get_bytes(self, key: str, **_kwargs):
            self.calls.append(("get", key))
            raise AssertionError(f"storage.get_bytes({key!r}) must not be called on escaping prefix")

        def put_bytes(self, key: str, _data: bytes, **_kwargs):
            self.calls.append(("put", key))
            raise AssertionError(f"storage.put_bytes({key!r}) must not be called on escaping prefix")

    for idx, bad_dest in enumerate(
        (
            RemoteDestination(owned_prefix="s3://dad-spicygov/ddk-catalogs/eavs-clc"),
            RemoteDestination(
                owned_prefix="s3://dad-spicygov/ddk-catalogs/eavs-clc",
                release_prefix="ddk-catalogs/eavs-clc2/releases",
                pointer_key="ddk-catalogs/eavs-clc/current.json",
            ),
            RemoteDestination(
                owned_prefix="s3://dad-spicygov/ddk-catalogs/eavs-clc",
                release_prefix="ddk-catalogs/eavs-clc/releases",
                pointer_key="ddk-catalogs/eavs-clc2/current.json",
            ),
        )
    ):
        spy = _RecordingStorage()
        table_spec = ExternalTableSpec(
            table_name="items",
            contract=odcs_contract,
            members=(
                ExternalParquetObjectSpec(
                    table_name="items",
                    remote_key="data/items.parquet",
                    sha256=pq_sha,
                    size=len(pq_bytes),
                    rows=2,
                ),
            ),
        )
        with pytest.raises(ValueError, match="escapes owned_prefix"):
            build_external_generation_bundle(
                tables=[table_spec],
                destination=bad_dest,
                output_dir=tmp_path / f"cat_cas_{idx}",
                dataset="sqes-ds",
                local_parquet_paths={"data/items.parquet": local_pq},
                storage=spy,
                expected_prior_release_id="0" * 64,
            )
        with pytest.raises(ValueError, match="escapes owned_prefix"):
            build_external_generation_bundle(
                tables=[table_spec],
                destination=bad_dest,
                output_dir=tmp_path / f"cat_init_{idx}",
                dataset="sqes-ds",
                local_parquet_paths={"data/items.parquet": local_pq},
                storage=spy,
                expected_prior_release_id=None,
            )
        assert spy.calls == []

        bundle = build_external_generation_bundle(
            tables=[table_spec],
            destination=bad_dest,
            output_dir=tmp_path / f"cat_{idx}",
            dataset="sqes-ds",
            local_parquet_paths={"data/items.parquet": local_pq},
            expected_prior_release_id=None,
            audience="local",
        )
        with pytest.raises(ValueError, match="escapes owned_prefix"):
            dry_run_remote_publication(bundle, storage=spy)
        with pytest.raises(ValueError, match="escapes owned_prefix"):
            publish_and_verify_remote_publication(bundle, storage=spy)
        assert spy.calls == []

    # 6. CLI publish-external derives in-prefix defaults from --owned-prefix and rejects escaping flags
    local_root = tmp_path / "cli_storage"
    local_storage = LocalFilesystemStorageAdapter(local_root)
    local_storage.put_bytes("data/items.parquet", pq_bytes)
    desc_path = tmp_path / "desc.json"
    desc_path.write_text(
        json.dumps(
            {
                "dataset": "sqes-cli",
                "tables": [
                    {
                        "table_name": "items",
                        "contract": odcs_contract,
                        "members": [
                            {
                                "remote_key": "data/items.parquet",
                                "sha256": pq_sha,
                                "size": len(pq_bytes),
                                "rows": 2,
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    rc_bad = ddk_cli_main(
        [
            "publish-external",
            str(desc_path),
            "-o",
            str(tmp_path / "cli_bad"),
            "--owned-prefix",
            "s3://dad-spicygov/ddk-catalogs/eavs-clc",
            "--release-prefix",
            "releases",
            "--pointer-key",
            "current.json",
            "--storage-root",
            str(local_root),
            "--audience",
            "local",
            "--expected-prior-release-id",
            "absent",
            "--publish",
            "--format",
            "json",
        ]
    )
    assert rc_bad != 0
    assert not (local_root / "current.json").exists()
    assert not (local_root / "releases").exists()

    # Explicit empty --release-prefix / --pointer-key flags must fail closed instead of falling back
    for empty_flag in (["--release-prefix", ""], ["--pointer-key", ""]):
        rc_empty = ddk_cli_main(
            [
                "publish-external",
                str(desc_path),
                "-o",
                str(tmp_path / f"cli_empty_{empty_flag[0].lstrip('-')}"),
                "--owned-prefix",
                "s3://dad-spicygov/ddk-catalogs/eavs-clc",
                *empty_flag,
                "--storage-root",
                str(local_root),
                "--audience",
                "local",
                "--expected-prior-release-id",
                "absent",
                "--publish",
                "--format",
                "json",
            ]
        )
        assert rc_empty != 0
    assert not (local_root / "ddk-catalogs/eavs-clc/current.json").exists()

    rc_ok = ddk_cli_main(
        [
            "publish-external",
            str(desc_path),
            "-o",
            str(tmp_path / "cli_ok"),
            "--owned-prefix",
            "s3://dad-spicygov/ddk-catalogs/eavs-clc",
            "--storage-root",
            str(local_root),
            "--audience",
            "local",
            "--expected-prior-release-id",
            "absent",
            "--publish",
            "--format",
            "json",
        ]
    )
    assert rc_ok == 0
    assert (local_root / "ddk-catalogs/eavs-clc/current.json").is_file()
    assert not (local_root / "current.json").exists()
    assert not (local_root / "releases").exists()


def test_ddk_er7g_sibling_http_url_pureposixpath_and_raw_destination_guards(tmp_path):
    """ddk-er7g Part B: reject empty ?/#, control/whitespace/backslash, single-dot paths, and unsafe raw destinations."""
    from ddk.adapters.docspec_publication import validate_remote_destination_config
    from ddk.catalog_access import _resolve_representation_sources, _validate_remote_parquet_url
    from ddk.catalog_delivery import _read as delivery_read
    from ddk.federation import _https as federation_https
    from ddk.federation_publish import _key as federation_key
    from ddk.publication import _validate_external_http_url

    # 1. HTTP URL validators reject empty ?/#, control/whitespace, backslash, and userinfo before urlsplit
    bad_https_urls = (
        "https://data.example.org/a.parquet?",
        "https://data.example.org/a.parquet?sig=1",
        "https://data.example.org/a.parquet#",
        "https://data.example.org/a.parquet#frag",
        "https://data.example.org/a.parquet\r",
        "https://data.example.org/a.parquet\n",
        "https://data.example.org/a.parquet\t",
        "https://data.example.org/a\r\n.parquet",
        "https://data.example.org/a\x00.parquet",
        "https://data.example.org/a\x7f.parquet",
        " https://data.example.org/a.parquet",
        "https://data.example.org/a.parquet ",
        "https://data.example.org/a b.parquet",
        "https://data.example.org/a\\b.parquet",
        "https://@data.example.org/a.parquet",
        "https://[::1/a.parquet",
    )
    for bad_url in bad_https_urls:
        with pytest.raises(CatalogError) as ext_err:
            _validate_external_http_url(bad_url)
        assert ext_err.value.code in {"CATALOG-REMOTE-URL", "CATALOG-PUBLICATION"}, bad_url

        with pytest.raises(CatalogError) as pq_err:
            _validate_remote_parquet_url(bad_url)
        assert pq_err.value.code == "CATALOG-REMOTE-URL", bad_url

        with pytest.raises(ValueError):
            federation_https(bad_url)

        with pytest.raises(ValueError):
            federation_key(bad_url)

    # _validate_external_http_url(allow_query=True) preserves query strings while still rejecting #, \, and control chars
    assert (
        _validate_external_http_url("https://data.example.org/a.parquet?sig=1", allow_query=True)
        == "https://data.example.org/a.parquet?sig=1"
    )
    for bad_query_url in (
        "https://data.example.org/a.parquet?sig=1#",
        "https://data.example.org/a.parquet#",
        "https://data.example.org/a.parquet?sig=1\\x",
        "https://data.example.org/a.parquet?sig=1\n",
        "https://data.example.org/a.parquet?sig=1\r",
        "https://data.example.org/a.parquet?sig=1\t",
        "https://data.example.org/a.parquet?sig=1 ",
    ):
        with pytest.raises(CatalogError) as q_err:
            _validate_external_http_url(bad_query_url, allow_query=True)
        assert q_err.value.code == "CATALOG-REMOTE-URL", bad_query_url

    # Valid URLs remain accepted
    assert _validate_external_http_url("https://data.example.org/a.parquet") == "https://data.example.org/a.parquet"
    assert _validate_remote_parquet_url("https://data.example.org/a.parquet").hostname == "data.example.org"
    assert _validate_remote_parquet_url("http://127.0.0.1:8080/a.parquet").hostname == "127.0.0.1"
    assert federation_https("https://data.example.org/federation/current.json") == "https://data.example.org/federation/current.json"
    assert federation_key("https://data.example.org/federation/current.json") == "federation/current.json"
    for bad_fed_key in (
        "https://data.example.org/",
        "https://data.example.org/.",
        "https://data.example.org/a/../b",
        "https://data.example.org/a//b",
    ):
        with pytest.raises(ValueError):
            federation_key(bad_fed_key)

    # 2. PurePosixPath guards in catalog_access._resolve_representation_sources and catalog_delivery._read reject '.' and './'
    class _FakeCaptured:
        def __init__(self, member_path: str):
            self.catalog = {
                "datasets": [{"id": "urn:ds:items", "alias": "items"}],
                "versions": [
                    {
                        "id": "urn:ver:items:1",
                        "dataset": "items",
                        "retention": "present",
                        "reference": {"value": {"sha256": "a" * 64}},
                    }
                ],
                "representations": [
                    {
                        "id": "urn:rep:items:1",
                        "version": "urn:ver:items:1",
                        "availability": "available",
                        "mediaType": "application/vnd.apache.parquet",
                        "location": "https://data.example.org/base",
                        "members": [{"path": member_path, "sha256": "a" * 64, "byteSize": 100}],
                    }
                ],
                "extensions": {
                    "urn:ddk:catalog:assembly": {
                        "datasetDefinitions": {
                            "items": {
                                "properties": [
                                    {"name": "id", "logicalType": "string", "physicalType": "string"}
                                ]
                            }
                        }
                    }
                },
            }

    for bad_member in (
        ".",
        "./",
        "./part.parquet",
        "..",
        "../part.parquet",
        "sub/../part.parquet",
        "sub//part.parquet",
        "/abs/part.parquet",
        "sub\\part.parquet",
        "sub/part.parquet?",
        "sub/part.parquet#",
        "sub/part.parquet\n",
        "sub/part.parquet\r",
        "sub/part.parquet\t",
        "sub/part 0.parquet",
    ):
        with pytest.raises(CatalogError) as mem_err:
            _resolve_representation_sources(tmp_path, _FakeCaptured(bad_member), "items", None, None)
        assert mem_err.value.code == "CATALOG-REMOTE-URL", bad_member

    _, _, _, _, ok_sources = _resolve_representation_sources(
        tmp_path, _FakeCaptured("year=2026/part-0.parquet"), "items", None, None
    )
    assert ok_sources[0]["url"] == "https://data.example.org/base/year=2026/part-0.parquet"

    delivery_root = (tmp_path / "delivery").resolve()
    delivery_root.mkdir()
    (delivery_root / "catalog.lock.json").write_bytes(b"{}")
    assert delivery_read(delivery_root, "catalog.lock.json", 1024) == b"{}"
    for bad_artifact in (
        "",
        ".",
        "./",
        "./catalog.lock.json",
        "..",
        "../catalog.lock.json",
        "sub/../catalog.lock.json",
        "sub//catalog.lock.json",
        "/catalog.lock.json",
        "sub\\catalog.lock.json",
        "catalog.lock.json\n",
        "catalog.lock.json\r",
        "catalog.lock.json\t",
        "catalog.lock.json\x00",
        "catalog.lock.json\x7f",
    ):
        with pytest.raises(CatalogError) as del_err:
            delivery_read(delivery_root, bad_artifact, 1024)
        assert del_err.value.code == "CATALOG-DELIVERY", bad_artifact

    # 3. validate_remote_destination_config tightens raw dicts while preserving DocSpec relative owned_prefix semantics
    for valid_dest in (
        {
            "owned_prefix": "s3://bkt/owned",
            "release_prefix": "releases",
            "pointer_key": "current.json",
            "properties": {},
            "secret_env": {},
        },
        {
            "owned_prefix": "s3://bkt/owned/",
            "release_prefix": "releases/v1",
            "pointer_key": "ptr/current.json",
            "properties": {},
            "secret_env": {},
        },
        {
            "owned_prefix": "s3://bkt",
            "release_prefix": "releases",
            "pointer_key": "current.json",
            "properties": {},
            "secret_env": {},
        },
        {
            "owned_prefix": "s3://bkt/",
            "release_prefix": "releases",
            "pointer_key": "current.json",
            "properties": {},
            "secret_env": {},
        },
    ):
        assert validate_remote_destination_config(valid_dest) == valid_dest

    for bad_owned in (
        "http://bkt/owned",
        "s3://",
        "s3:///owned",
        "s3://./owned",
        "s3://../owned",
        "s3://user@bkt/owned",
        "s3://bkt:9000/owned",
        "s3://bkt/.",
        "s3://bkt/./",
        "s3://bkt/..",
        "s3://bkt/owned/../evil",
        "s3://bkt//owned",
        "s3://bkt/owned//sub",
        "s3://bkt?",
        "s3://bkt#",
        "s3://bkt/owned?",
        "s3://bkt/owned#",
        "s3://bkt/owned?x=1",
        "s3://bkt/owned#frag",
        "s3://bkt/owned\\evil",
        "s3://bkt/owned\n",
        "s3://bkt/owned\r",
        "s3://bkt/owned\t",
        "s3://bkt name/owned",
        "s3://[::1/owned",
    ):
        with pytest.raises(ValueError):
            validate_remote_destination_config(
                {
                    "owned_prefix": bad_owned,
                    "release_prefix": "releases",
                    "pointer_key": "current.json",
                    "properties": {},
                    "secret_env": {},
                }
            )

    bad_rel_paths = (
        "",
        ".",
        "./",
        "./releases",
        "..",
        "../releases",
        "a/../b",
        "/releases",
        "a//b",
        "a/",
        "a\\b",
        "a?",
        "a?x=1",
        "a#",
        "a#frag",
        "a\nb",
        "a\rb",
        "a\tb",
        "a b",
        "a\x00b",
        "a\x7fb",
    )
    for bad_rel in bad_rel_paths:
        with pytest.raises(ValueError):
            validate_remote_destination_config(
                {
                    "owned_prefix": "s3://bkt/owned",
                    "release_prefix": bad_rel,
                    "pointer_key": "current.json",
                    "properties": {},
                    "secret_env": {},
                }
            )
        with pytest.raises(ValueError):
            validate_remote_destination_config(
                {
                    "owned_prefix": "s3://bkt/owned",
                    "release_prefix": "releases",
                    "pointer_key": bad_rel,
                    "properties": {},
                    "secret_env": {},
                }
            )


