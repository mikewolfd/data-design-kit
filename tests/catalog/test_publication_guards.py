"""Tests for Arrow schema parity guards and dry-run / public readback publication gates."""

import base64
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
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
from ddk.catalog_access import CatalogError
from ddk.catalog_delivery import export_frozen_catalog_release, load_catalog_artifacts
from ddk.catalog_managed_jobs import managed_job_publication_inputs
from ddk.documents import json_dumps, validate_document
from ddk.publication import (
    DryRunObjectStore,
    ExpectedPointer,
    LogicalTableMemberSpec,
    LogicalTableSpec,
    RemoteDestination,
    RemotePublisher,
    bind_iceberg_snapshots_to_lock,
    build_remote_publication_plan,
    dry_run_remote_publication,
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
