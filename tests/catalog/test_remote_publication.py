"""Fault-injection and shared lifecycle tests for remote publication & externalized witnesses.

All tests run exclusively against an in-process conditional-write S3 HTTP mock
and local `docspec` CLI binary; no cloud or live R2/Basin credentials are used.
"""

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
import pytest

from ddk.adapters.docspec import DocSpecAdapter
from ddk.adapters.native import run_bounded
from ddk.catalog import assemble_catalog
from ddk.catalog_access import CatalogError
from ddk.catalog_delivery import export_frozen_catalog_release, load_catalog_artifacts
from ddk.catalog_managed_jobs import managed_job_publication_inputs
from ddk.docspec_job_evidence import JobEvidenceError, verify_completed_job
from ddk.documents import json_dumps, validate_document
from ddk.locks import verify_remote_release_lock_pin
from ddk.publication import (
    ExpectedPointer,
    LogicalTableMemberSpec,
    LogicalTableSpec,
    RemoteDestination,
    RemotePublisher,
    build_remote_publication_plan,
    verify_http_consumer_readback,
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


def _docspec_binary():
    binary = os.environ.get("DDK_DOCSPEC_BIN") or os.environ.get("DDK_DOCSPEC_BINARY")
    if not binary:
        raise AssertionError("DDK_DOCSPEC_BIN or DDK_DOCSPEC_BINARY must point to the local docspec binary")
    return Path(binary).resolve(strict=True)


def _sha256_hex(data: bytes) -> str:
    return sha256(data).hexdigest()


def _norm_etag(etag: str | None) -> str | None:
    if etag is None:
        return None
    return etag.strip().strip('"')


class _LocalS3State:
    def __init__(self):
        self.lock = threading.Lock()
        self.next_etag = 0
        self.objects = {}
        self.put_counts = {}
        self.delete_counts = {}
        self.requests = []
        self.fail_before_put_key = None
        self.lose_ack_after_put_key = None
        self.race_overwrite_on_next_put_key = None

    def next_quoted_etag(self) -> str:
        self.next_etag += 1
        return f'"py-etag-{self.next_etag}"'

    def seed_object(self, full_key: str, body: bytes, content_type="application/octet-stream"):
        with self.lock:
            self.objects[full_key] = {
                "body": body,
                "etag": self.next_quoted_etag(),
                "content_type": content_type,
                "cache_control": None,
            }

    def pointer_body(self, full_key: str):
        with self.lock:
            obj = self.objects.get(full_key)
            if obj is None:
                return None
            return obj["body"], obj["etag"]

    def object_headers(self, full_key: str):
        with self.lock:
            obj = self.objects.get(full_key)
            if obj is None:
                return None
            return obj["content_type"], obj["cache_control"]

    def object_exists(self, full_key: str) -> bool:
        with self.lock:
            return full_key in self.objects


def _parse_byte_range(spec: str, length: int):
    if not spec.startswith("bytes=") or length <= 0:
        return None
    body = spec[len("bytes="):]
    if "-" not in body:
        return None
    start_s, end_s = body.split("-", 1)
    try:
        start = int(start_s)
        end = length - 1 if not end_s else min(int(end_s), length - 1)
    except ValueError:
        return None
    if start < 0 or start >= length or start > end:
        return None
    return start, end


def _make_handler(state: _LocalS3State):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def _send_bytes(self, code: int, body: bytes, *, content_type="application/octet-stream",
                        etag=None, extra_headers=None):
            self.send_response(code)
            if not extra_headers or "Content-Length" not in extra_headers:
                self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Type", content_type)
            if etag is not None:
                self.send_header("ETag", etag)
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD" and body:
                self.wfile.write(body)

        def _send_xml_error(self, status: int, code: str, message: str):
            payload = f"<Error><Code>{code}</Code><Message>{message}</Message></Error>".encode("utf-8")
            self._send_bytes(status, payload, content_type="application/xml")

        def _read_request_body(self) -> bytes:
            te = (self.headers.get("Transfer-Encoding") or "").lower()
            if "chunked" in te:
                chunks = []
                while True:
                    line = self.rfile.readline()
                    size_s = line.split(b";", 1)[0].strip()
                    size = int(size_s, 16)
                    if size == 0:
                        while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                            pass
                        break
                    chunks.append(self.rfile.read(size))
                    self.rfile.read(2)
                return b"".join(chunks)
            length = int(self.headers.get("Content-Length") or "0")
            return self.rfile.read(length) if length > 0 else b""

        def _full_key(self) -> str:
            path = self.path.split("?", 1)[0]
            return urllib.parse.unquote(path.lstrip("/"))

        def do_HEAD(self):
            full_key = self._full_key()
            with state.lock:
                state.requests.append(("HEAD", full_key))
                obj = state.objects.get(full_key)
            if obj is None:
                self._send_xml_error(404, "NoSuchKey", "not found")
                return
            self._send_bytes(
                200,
                b"",
                content_type=obj["content_type"],
                etag=obj["etag"],
                extra_headers={
                    "Content-Length": str(len(obj["body"])),
                    "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT",
                },
            )

        def do_GET(self):
            path_only, _, query = self.path.partition("?")
            full_key = self._full_key()
            if "list-type=2" in query or "delimiter=" in query:
                xml = (
                    b"<ListBucketResult><Name>bucket</Name><Prefix></Prefix>"
                    b"<KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys>"
                    b"<IsTruncated>false</IsTruncated></ListBucketResult>"
                )
                self._send_bytes(200, xml, content_type="application/xml")
                return
            with state.lock:
                state.requests.append(("GET", full_key))
                obj = state.objects.get(full_key)
                copied = dict(obj) if obj is not None else None
            if copied is None:
                self._send_xml_error(404, "NoSuchKey", "not found")
                return
            body = copied["body"]
            range_hdr = self.headers.get("Range")
            if range_hdr:
                parsed = _parse_byte_range(range_hdr, len(body))
                if parsed is not None:
                    start, end = parsed
                    slice_bytes = body[start : end + 1]
                    self._send_bytes(
                        206,
                        slice_bytes,
                        content_type=copied["content_type"],
                        etag=copied["etag"],
                        extra_headers={"Content-Range": f"bytes {start}-{end}/{len(body)}"},
                    )
                    return
            self._send_bytes(200, body, content_type=copied["content_type"], etag=copied["etag"])

        def do_PUT(self):
            full_key = self._full_key()
            raw = self._read_request_body()
            if_none_match = self.headers.get("If-None-Match")
            if_match = self.headers.get("If-Match")
            content_type = self.headers.get("Content-Type") or "application/octet-stream"
            cache_control = self.headers.get("Cache-Control")
            with state.lock:
                state.requests.append(("PUT", full_key))
                if state.fail_before_put_key == full_key:
                    state.fail_before_put_key = None
                    self._send_xml_error(500, "InternalError", "injected failure before put")
                    return
                if state.race_overwrite_on_next_put_key is not None:
                    target_key, competing_bytes = state.race_overwrite_on_next_put_key
                    if target_key == full_key:
                        state.race_overwrite_on_next_put_key = None
                        state.objects[target_key] = {
                            "body": competing_bytes,
                            "etag": state.next_quoted_etag(),
                            "content_type": "application/json",
                            "cache_control": None,
                        }
                if if_none_match == "*" and full_key in state.objects:
                    self._send_xml_error(412, "PreconditionFailed", "object already exists")
                    return
                if if_match is not None:
                    existing = state.objects.get(full_key)
                    if existing is None or _norm_etag(if_match) != _norm_etag(existing["etag"]):
                        self._send_xml_error(412, "PreconditionFailed", "etag mismatch")
                        return
                etag = state.next_quoted_etag()
                state.objects[full_key] = {
                    "body": raw,
                    "etag": etag,
                    "content_type": content_type,
                    "cache_control": cache_control,
                }
                state.put_counts[full_key] = state.put_counts.get(full_key, 0) + 1
                if state.lose_ack_after_put_key == full_key:
                    state.lose_ack_after_put_key = None
                    self._send_xml_error(500, "InternalError", "injected lost ack after commit")
                    return
            self._send_bytes(200, b"", etag=etag)

        def do_DELETE(self):
            full_key = self._full_key()
            with state.lock:
                state.requests.append(("DELETE", full_key))
                state.objects.pop(full_key, None)
                state.delete_counts[full_key] = state.delete_counts.get(full_key, 0) + 1
            self._send_bytes(204, b"")

    return Handler


class _LocalS3FaultHarness:
    def __init__(self):
        self.state = _LocalS3State()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self.state))
        host, port = self.server.server_address
        self.endpoint = f"http://{host}:{port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def destination(self, bucket: str) -> RemoteDestination:
        return RemoteDestination(
            owned_prefix=f"s3://{bucket}/owned",
            properties={
                "s3.endpoint": self.endpoint,
                "s3.region": "us-east-1",
                "s3.path-style-access": "true",
            },
            secret_env={
                "s3.access-key-id": "DDK_REMOTE_PUB_TEST_ACCESS",
                "s3.secret-access-key": "DDK_REMOTE_PUB_TEST_SECRET",
            },
            release_prefix="releases",
            pointer_key="current.json",
        )

    def fetch_http_object(self, bucket: str, owned_rel_key: str):
        url = f"{self.endpoint}/{bucket}/owned/{owned_rel_key}"
        with urllib.request.urlopen(url, timeout=5) as resp:
            return resp.read(), resp.headers.get("ETag")


def _arrow_schema(fields):
    return {
        "fields": [
            {
                "name": name,
                "data_type": kind,
                "nullable": True,
                "dict_id": 0,
                "dict_is_ordered": False,
                "metadata": {},
            }
            for name, kind in fields
        ],
        "metadata": {},
    }


def _empty_int64_ipc_base64(field_name: str) -> str:
    import pyarrow as pa

    sink = pa.BufferOutputStream()
    writer = pa.ipc.new_stream(sink, pa.schema([pa.field(field_name, pa.int64(), nullable=False)]))
    writer.close()
    return base64.b64encode(sink.getvalue().to_pybytes()).decode("ascii")


def _write_json_artifact(path: Path, value: dict) -> dict:
    raw = json.dumps(value, indent=2).encode("utf-8")
    path.write_bytes(raw)
    return {"path": str(path.resolve()), "sha256": _sha256_hex(raw)}


def _out_settings(order_field: str) -> dict:
    return {
        "profile": "whole",
        "row_group_rows": 128,
        "order_by": [{"field": order_field}],
        "columns": [],
        "dictionary_columns": [],
        "delta_columns": [],
        "key_column": None,
        "created_by": "ddk-remote-pub-test",
        "footer_limit": 65536,
    }


def _inspect_dataset(adapter, workspace: Path, work_dir: Path, dataset: str):
    limits_path = work_dir / f"inspect-{dataset}-limits.json"
    limits_path.write_text(json.dumps(adapter.limits, sort_keys=True) + "\n", encoding="utf-8")
    transport = run_bounded(
        [str(adapter.executable), "--workspace", str(workspace), "--limits", str(limits_path),
         "inspect", "--dataset", dataset],
        timeout=adapter.timeout, limit=adapter.capture_bytes, stop_on_stdout_limit=True,
    )
    if transport["exitCode"] != 0 or not transport["stdout"]:
        return None
    return json.loads(transport["stdout"])


def _run_selected_multi_output_job(adapter, workspace: Path, work_dir: Path, dataset: str,
                                   operation: str, outputs_spec: list[dict],
                                   input_docs: list[dict], sql_padding: str = "",
                                   definition_padding: str = "", extra_queries: list[dict] | None = None):
    work_dir.mkdir(parents=True, exist_ok=True)
    in_path = work_dir / f"{operation}-input.jsonl"
    in_bytes = ("\n".join(json.dumps(row) for row in input_docs) + "\n").encode("utf-8")
    in_path.write_bytes(in_bytes)

    report_sql = f"SELECT COUNT(*) - {len(input_docs)} AS invalid_rows FROM raw_rows"
    steps = [
        {
            "name": f"step_{out['name']}",
            "sql": f"{sql_padding}SELECT * FROM raw_rows WHERE {out['filter_sql']}",
            "materialize": True,
        }
        for out in outputs_spec
    ]
    job_outputs = [
        {
            "name": out["name"],
            "path": str((work_dir / f"{operation}-{out['name']}.parquet").resolve()),
            "sql": f"SELECT * FROM step_{out['name']}",
            "settings": _out_settings(out["order_by"]),
        }
        for out in outputs_spec
    ]
    all_queries = [{"name": "invariants", "sql": report_sql}, *(extra_queries or ())]
    job_spec = {
        "id": f"urn:ddk:test:{dataset}:{operation}",
        "scratch": str((work_dir / f"{operation}-scratch").resolve()),
        "inputs": [
            {
                "kind": "json_lines",
                "name": "raw_rows",
                "files": [{"key": "rows", "path": str(in_path.resolve())}],
                "schema": _arrow_schema(out_fields := outputs_spec[0]["schema_fields"]),
            }
        ],
        "steps": steps,
        "outputs": job_outputs,
        "queries": all_queries,
    }
    del out_fields
    job_art = _write_json_artifact(work_dir / f"{operation}-job.json", job_spec)

    policy_spec = {
        "id": "policy-zero",
        "profile": "urn:docspec:quality:native-sql-zero-counters:1",
        "evaluator": {"id": "urn:docspec:evaluator:native-job-reports", "version": "1"},
        "semantics": {"id": "urn:docspec:semantics:complete-integer-zero-row", "revision": "1"},
        "job_sha256": job_art["sha256"],
        "view_names": {
            "inputs": ["raw_rows"],
            "steps": [step["name"] for step in steps],
            "outputs": [out["name"] for out in outputs_spec],
            "reports": [q["name"] for q in all_queries],
        },
        "required_reports": [
            {
                "name": "invariants",
                "sql_sha256": _sha256_hex(report_sql.encode("utf-8")),
                "schema_ipc_base64": _empty_int64_ipc_base64("invalid_rows"),
            }
        ],
    }
    policy_art = _write_json_artifact(work_dir / f"{operation}-policy.json", policy_spec)

    insp_before = _inspect_dataset(adapter, workspace, work_dir, dataset) if workspace.exists() else None
    if isinstance(insp_before, dict):
        auth_before = insp_before.get("authority") or {}
        expected_epoch = auth_before.get("epoch", 0)
        expected_selection = auth_before.get("job_selected")
    else:
        expected_epoch = 0
        expected_selection = None
    prep = adapter.managed_job(workspace, {
        "action": "prepare",
        "dataset": dataset,
        "operation": operation,
        "definition": f"{dataset}-definition-v1{definition_padding}",
        "job": job_art,
        "file_inputs": [
            {
                "name": "raw_rows",
                "members": [{"key": "rows", "sha256": _sha256_hex(in_bytes), "size": len(in_bytes)}],
            }
        ],
        "policy_id": "policy-zero",
        "policy": policy_art,
        "expected_epoch": expected_epoch,
        "expected_selection": expected_selection,
    })
    assert prep["status"] == "succeeded", prep
    completed = prep["result"]
    acc = adapter.managed_job(workspace, {
        "action": "accept",
        "dataset": dataset,
        "operation": operation,
        "request_digest": completed["request_digest"],
        "candidate": completed["candidate"],
        "policy_id": "policy-zero",
    })
    assert acc["status"] == "succeeded", acc
    sel = adapter.managed_job(workspace, {
        "action": "select",
        "dataset": dataset,
        "operation": operation,
        "request_digest": acc["result"]["request_digest"],
        "candidate": acc["result"]["candidate"],
        "policy_id": "policy-zero",
        "accepted_qualification": acc["result"]["accepted_qualification"]["identity"],
    })
    assert sel["status"] == "succeeded", sel
    insp = _inspect_dataset(adapter, workspace, work_dir, dataset)
    assert isinstance(insp, dict) and "authority" in insp, insp
    return sel, insp["authority"]


def _build_frozen_catalog_dir(out_dir: Path, marker: str, sql_companions: dict[str, bytes] | None = None):
    assembled = assemble_catalog(COMMERCE_PROJECT, exports=("dcat",), output=out_dir)
    assert assembled.report["decision"] == "passed"
    if sql_companions:
        # Amend assembled directory consistently through real lock/catalog output-set pins
        lock = json.loads((out_dir / "catalog.lock.json").read_text("utf-8"))
        cat = json.loads((out_dir / "catalog.ddk.json").read_text("utf-8"))
        for rel_name, body in sql_companions.items():
            dest = out_dir / rel_name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(body)
            digest = _sha256_hex(body)
            cat["files"].append({"path": rel_name, "sha256": digest, "role": "recipe"})
            lock["extensions"]["urn:ddk:catalog:output-set"].append({
                "path": rel_name, "sha256": digest, "role": "recipe",
            })
        cat["version"] = f"1.0.{marker}"
        assert not validate_document(cat, "catalog")
        cat_bytes = (json_dumps(cat) + "\n").encode("utf-8")
        (out_dir / "catalog.ddk.json").write_bytes(cat_bytes)
        cat_sha = _sha256_hex(cat_bytes)
        for row in lock["extensions"]["urn:ddk:catalog:output-set"]:
            if row["path"] == "catalog.ddk.json":
                row["sha256"] = cat_sha
        assert not validate_document(lock, "lock")
        (out_dir / "catalog.lock.json").write_bytes((json_dumps(lock) + "\n").encode("utf-8"))
    captured = load_catalog_artifacts(out_dir)
    return export_frozen_catalog_release(captured, expected_lock_sha256=captured.lock_sha256)


def test_shared_remote_publication_spicygov_and_congress_shapes(tmp_path):
    harness = _LocalS3FaultHarness()
    try:
        binary = _docspec_binary()
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "evidence")
        secret_values = {
            "DDK_REMOTE_PUB_TEST_ACCESS": "py-test-access-secret",
            "DDK_REMOTE_PUB_TEST_SECRET": "py-test-secret-key-secret",
        }
        publisher = RemotePublisher(adapter, workspace)

        # 1. SpicyGov-shaped partitioned documents release with an omitted private output
        sg_receipt, sg_auth = _run_selected_multi_output_job(
            adapter,
            workspace,
            tmp_path / "sg-job",
            "spicygov-docs",
            "op-sg-1",
            [
                {"name": "docs_2025_01", "filter_sql": "issue_date = '2025-01'", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("issue_date", "Utf8")]},
                {"name": "docs_2025_02", "filter_sql": "issue_date = '2025-02'", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("issue_date", "Utf8")]},
                {"name": "internal_audit", "filter_sql": "id > 0", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("issue_date", "Utf8")]},
            ],
            [{"id": 1, "issue_date": "2025-01"}, {"id": 2, "issue_date": "2025-02"}],
        )
        sg_catalog = _build_frozen_catalog_dir(
            tmp_path / "sg-catalog", "1", {"sql/documents_view.sql": b"SELECT * FROM documents;\n"},
        )
        sg_dest = harness.destination("spicygov-bucket")
        sg_inputs = managed_job_publication_inputs(sg_receipt, authority=sg_auth)
        sg_plan = build_remote_publication_plan(
            job_inputs=sg_inputs,
            catalog_release=sg_catalog,
            logical_tables=[
                LogicalTableSpec(
                    table_name="documents",
                    partition_keys=("issue_date",),
                    members=(
                        LogicalTableMemberSpec("docs_2025_01", {"issue_date": "2025-01"}),
                        LogicalTableMemberSpec("docs_2025_02", {"issue_date": "2025-02"}),
                    ),
                ),
            ],
            private_outputs=("internal_audit",),
            destination=sg_dest,
            operation="op-sg-1",
            expected_pointer=ExpectedPointer.absent(),
            artifact_staging_dir=tmp_path / "sg-stage",
        )
        sg_pub = publisher.publish(sg_plan, secret_env=secret_values)
        assert sg_pub["status"] == "succeeded", sg_pub
        assert sg_pub["result"]["status"] == "committed"
        sg_etag = sg_pub["result"]["committed_etag"]

        # Verify Cache-Control headers & secret non-leakage across adapter artifacts + inspect
        assert harness.state.object_headers("spicygov-bucket/owned/current.json") == ("application/json", "no-store")
        assert harness.state.object_headers(
            f"spicygov-bucket/owned/releases/{sg_plan.release_id}/catalog/catalog.ddk.json"
        ) == ("application/json", "public, max-age=31536000, immutable")
        evidence_blob = Path(sg_pub["receipt"]["request"]["path"]).read_text("utf-8") + json.dumps(sg_pub)
        assert "py-test-access-secret" not in evidence_blob
        assert "py-test-secret-key-secret" not in evidence_blob
        insp_sg = publisher.inspect("spicygov-docs", "op-sg-1")
        assert "py-test-secret-key-secret" not in json.dumps(insp_sg)

        sg_native_rb = publisher.verify_readback(
            sg_dest, expected_etag=sg_etag, expected_release_id=sg_plan.release_id, secret_env=secret_values,
        )
        assert sg_native_rb["result"]["readback"]["verified_object_count"] == len(sg_plan.remote_keys)
        sg_http_rb = verify_http_consumer_readback(
            lambda rel: harness.fetch_http_object("spicygov-bucket", rel),
            sg_dest,
            expected_etag=sg_etag,
            expected_release_id=sg_plan.release_id,
            expected_lock_sha256=sg_catalog.lock_sha256,
        )
        assert len(sg_http_rb["verified_members"]) == 2
        assert {m["output_name"] for m in sg_http_rb["verified_members"]} == {"docs_2025_01", "docs_2025_02"}
        assert "internal_audit" not in json.dumps(sg_http_rb["manifest"])

        # 2. Congress-shaped multi-table partitioned release through the EXACT SAME shared publisher
        cg_receipt, cg_auth = _run_selected_multi_output_job(
            adapter,
            workspace,
            tmp_path / "cg-job",
            "congress-hearings",
            "op-cg-1",
            [
                {"name": "hearings_119", "filter_sql": "congress = '119'", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("congress", "Utf8"), ("chamber", "Utf8")]},
                {"name": "witnesses_senate", "filter_sql": "chamber = 'senate'", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("congress", "Utf8"), ("chamber", "Utf8")]},
                {"name": "witnesses_house", "filter_sql": "chamber = 'house'", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("congress", "Utf8"), ("chamber", "Utf8")]},
                {"name": "bills", "filter_sql": "id > 0", "order_by": "id",
                 "schema_fields": [("id", "Int64"), ("congress", "Utf8"), ("chamber", "Utf8")]},
            ],
            [
                {"id": 10, "congress": "119", "chamber": "senate"},
                {"id": 11, "congress": "119", "chamber": "house"},
            ],
        )
        cg_catalog = _build_frozen_catalog_dir(
            tmp_path / "cg-catalog",
            "2",
            {"sql/hearings_schema.sql": b"SELECT id, congress FROM hearings;\n"},
        )
        cg_dest = harness.destination("congress-bucket")
        cg_plan = build_remote_publication_plan(
            job_inputs=managed_job_publication_inputs(cg_receipt, authority=cg_auth),
            catalog_release=cg_catalog,
            logical_tables=[
                LogicalTableSpec("hearings", ("congress",), (LogicalTableMemberSpec("hearings_119", {"congress": "119"}),)),
                LogicalTableSpec(
                    "witnesses",
                    ("chamber",),
                    (
                        LogicalTableMemberSpec("witnesses_senate", {"chamber": "senate"}),
                        LogicalTableMemberSpec("witnesses_house", {"chamber": "house"}),
                    ),
                ),
                LogicalTableSpec("bills", (), (LogicalTableMemberSpec("bills", {}),)),
            ],
            destination=cg_dest,
            operation="op-cg-1",
            expected_pointer=ExpectedPointer.absent(),
        )
        cg_pub = publisher.publish(cg_plan, secret_env=secret_values)
        assert cg_pub["status"] == "succeeded", cg_pub
        cg_etag = cg_pub["result"]["committed_etag"]
        cg_http_rb = verify_http_consumer_readback(
            lambda rel: harness.fetch_http_object("congress-bucket", rel),
            cg_dest,
            expected_etag=cg_etag,
            expected_release_id=cg_plan.release_id,
            expected_lock_sha256=cg_catalog.lock_sha256,
        )
        assert len(cg_http_rb["verified_members"]) == 4
        assert {m["table_name"] for m in cg_http_rb["verified_members"]} == {"hearings", "witnesses", "bills"}
    finally:
        harness.close()


def test_remote_publication_lost_ack_cold_reconcile_and_idempotency(tmp_path):
    harness = _LocalS3FaultHarness()
    try:
        binary = _docspec_binary()
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev1")
        secrets = {"DDK_REMOTE_PUB_TEST_ACCESS": "a", "DDK_REMOTE_PUB_TEST_SECRET": "b"}

        receipt, auth = _run_selected_multi_output_job(
            adapter,
            workspace,
            tmp_path / "job",
            "ack-ds",
            "op-ack-1",
            [{"name": "docs_2025", "filter_sql": "year = '2025'", "order_by": "id",
              "schema_fields": [("id", "Int64"), ("year", "Utf8")]}],
            [{"id": 1, "year": "2025"}],
        )
        cat = _build_frozen_catalog_dir(tmp_path / "cat", "1")
        dest = harness.destination("ack-bucket")
        plan = build_remote_publication_plan(
            job_inputs=managed_job_publication_inputs(receipt, authority=auth),
            catalog_release=cat,
            logical_tables=[LogicalTableSpec("docs", ("year",), (LogicalTableMemberSpec("docs_2025", {"year": "2025"}),))],
            destination=dest,
            operation="op-ack-1",
            expected_pointer=ExpectedPointer.absent(),
        )

        harness.state.lose_ack_after_put_key = "ack-bucket/owned/current.json"
        publisher = RemotePublisher(adapter, workspace)
        first = publisher.publish(plan, secret_env=secrets)
        assert first["status"] == "failed"
        assert first["error"]["code"] == "remote_unconfirmed"
        live_ptr, live_etag = harness.state.pointer_body("ack-bucket/owned/current.json")
        assert json.loads(live_ptr)["release_id"] == plan.release_id

        counts_before = dict(harness.state.put_counts)
        cold_adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev2")
        cold_publisher = RemotePublisher(cold_adapter, workspace)
        inspected = cold_publisher.inspect("ack-ds", "op-ack-1")
        assert inspected["result"]["status"] == "unconfirmed"

        reconciled = cold_publisher.reconcile("ack-ds", "op-ack-1", dest, secret_env=secrets)
        assert reconciled["status"] == "succeeded"
        assert reconciled["result"]["status"] == "committed"
        assert reconciled["result"]["reconciled"] is True
        assert reconciled["result"]["committed_etag"] == live_etag
        assert harness.state.put_counts == counts_before

        replayed = cold_publisher.publish(plan, secret_env=secrets)
        assert replayed["result"]["status"] == "committed"
        assert harness.state.put_counts == counts_before
    finally:
        harness.close()


def test_remote_publication_cold_recovery_mid_upload_reuses_immutable_objects(tmp_path):
    harness = _LocalS3FaultHarness()
    try:
        binary = _docspec_binary()
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev1")
        secrets = {"DDK_REMOTE_PUB_TEST_ACCESS": "a", "DDK_REMOTE_PUB_TEST_SECRET": "b"}

        receipt, auth = _run_selected_multi_output_job(
            adapter,
            workspace,
            tmp_path / "job",
            "mid-ds",
            "op-mid-1",
            [
                {"name": "p1", "filter_sql": "id = 1", "order_by": "id", "schema_fields": [("id", "Int64")]},
                {"name": "p2", "filter_sql": "id = 2", "order_by": "id", "schema_fields": [("id", "Int64")]},
            ],
            [{"id": 1}, {"id": 2}],
        )
        cat = _build_frozen_catalog_dir(tmp_path / "cat", "1")
        dest = harness.destination("mid-bucket")
        plan = build_remote_publication_plan(
            job_inputs=managed_job_publication_inputs(receipt, authority=auth),
            catalog_release=cat,
            logical_tables=[
                LogicalTableSpec("part_a", (), (LogicalTableMemberSpec("p1", {}, remote_rel_key="tables/part_a/part.parquet"),)),
                LogicalTableSpec("part_b", (), (LogicalTableMemberSpec("p2", {}, remote_rel_key="tables/part_b/part.parquet"),)),
            ],
            destination=dest,
            operation="op-mid-1",
            expected_pointer=ExpectedPointer.absent(),
        )

        fail_key = f"mid-bucket/owned/releases/{plan.release_id}/tables/part_b/part.parquet"
        harness.state.fail_before_put_key = fail_key
        failed = RemotePublisher(adapter, workspace).publish(plan, secret_env=secrets)
        assert failed["status"] == "failed"
        assert failed["error"]["code"] == "remote_unconfirmed"
        assert harness.state.pointer_body("mid-bucket/owned/current.json") is None
        assert harness.state.put_counts.get(fail_key, 0) == 0

        cold_publisher = RemotePublisher(DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev2"), workspace)
        resumed = cold_publisher.publish(plan, secret_env=secrets)
        assert resumed["status"] == "succeeded"
        assert resumed["result"]["status"] == "committed"
        assert len(resumed["result"]["reused_keys"]) >= 1
        for rel_key in plan.remote_keys:
            assert harness.state.put_counts[f"mid-bucket/owned/{rel_key}"] == 1
    finally:
        harness.close()


def test_remote_publication_refuses_intervening_successor_and_supports_restore(tmp_path):
    harness = _LocalS3FaultHarness()
    try:
        binary = _docspec_binary()
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev")
        secrets = {"DDK_REMOTE_PUB_TEST_ACCESS": "a", "DDK_REMOTE_PUB_TEST_SECRET": "b"}
        publisher = RemotePublisher(adapter, workspace)
        dest = harness.destination("cas-bucket")

        r1_rec, r1_auth = _run_selected_multi_output_job(
            adapter, workspace, tmp_path / "j1", "cas-ds", "op-1",
            [{"name": "t", "filter_sql": "id = 1", "order_by": "id", "schema_fields": [("id", "Int64")]}],
            [{"id": 1}],
        )
        cat1 = _build_frozen_catalog_dir(tmp_path / "c1", "1")
        plan1 = build_remote_publication_plan(
            job_inputs=managed_job_publication_inputs(r1_rec, authority=r1_auth),
            catalog_release=cat1,
            logical_tables=[LogicalTableSpec("items", (), (LogicalTableMemberSpec("t", {}),))],
            destination=dest,
            operation="op-1",
            expected_pointer=ExpectedPointer.absent(),
        )
        c1 = publisher.publish(plan1, secret_env=secrets)
        etag1 = c1["result"]["committed_etag"]

        r2_rec, r2_auth = _run_selected_multi_output_job(
            adapter, workspace, tmp_path / "j2", "cas-ds", "op-2",
            [{"name": "t", "filter_sql": "id = 2", "order_by": "id", "schema_fields": [("id", "Int64")]}],
            [{"id": 2}],
        )
        cat2 = _build_frozen_catalog_dir(tmp_path / "c2", "2")
        plan2 = build_remote_publication_plan(
            job_inputs=managed_job_publication_inputs(r2_rec, authority=r2_auth),
            catalog_release=cat2,
            logical_tables=[LogicalTableSpec("items", (), (LogicalTableMemberSpec("t", {}),))],
            destination=dest,
            operation="op-2",
            expected_pointer=ExpectedPointer.present(etag1, plan1.pointer_sha256, plan1.pointer_size),
        )

        competing = b'{"release_id":"intervening-winner"}'
        harness.state.race_overwrite_on_next_put_key = ("cas-bucket/owned/current.json", competing)
        race_res = publisher.publish(plan2, secret_env=secrets)
        assert race_res["status"] == "failed"
        assert race_res["error"]["code"] == "remote_conflict"
        live_body, competing_etag = harness.state.pointer_body("cas-bucket/owned/current.json")
        assert live_body == competing

        stale_retry = publisher.publish(plan2, secret_env=secrets)
        assert stale_retry["status"] == "failed"
        assert stale_retry["error"]["code"] == "remote_conflict"
        assert harness.state.pointer_body("cas-bucket/owned/current.json")[0] == competing

        # Publish valid op-3 advancing from competing pointer, then restore back to op-1 as a new guarded op
        r3_rec, r3_auth = _run_selected_multi_output_job(
            adapter, workspace, tmp_path / "j3", "cas-ds", "op-3",
            [{"name": "t", "filter_sql": "id = 3", "order_by": "id", "schema_fields": [("id", "Int64")]}],
            [{"id": 3}],
        )
        plan3 = build_remote_publication_plan(
            job_inputs=managed_job_publication_inputs(r3_rec, authority=r3_auth),
            catalog_release=cat2,
            logical_tables=[LogicalTableSpec("items", (), (LogicalTableMemberSpec("t", {}),))],
            destination=dest,
            operation="op-3",
            expected_pointer=ExpectedPointer.present(
                competing_etag, _sha256_hex(competing), len(competing),
            ),
        )
        c3 = publisher.publish(plan3, secret_env=secrets)
        etag3 = c3["result"]["committed_etag"]

        counts_before_restore = dict(harness.state.put_counts)
        restored = publisher.restore(
            dataset="cas-ds",
            operation="op-restore-1",
            source_operation="op-1",
            destination=dest,
            release_id=plan1.release_id,
            expected_epoch=r3_auth["epoch"],
            expected_pointer=ExpectedPointer.present(etag3, plan3.pointer_sha256, plan3.pointer_size),
            pointer_bytes=plan1.pointer_bytes,
            secret_env=secrets,
        )
        assert restored["status"] == "succeeded"
        assert restored["result"]["status"] == "committed"
        assert restored["result"]["kind"] == "restore"
        etag_restored = restored["result"]["committed_etag"]
        assert etag_restored not in {etag1, etag3}

        expected_counts = dict(counts_before_restore)
        expected_counts["cas-bucket/owned/current.json"] += 1
        assert harness.state.put_counts == expected_counts

        rb = verify_http_consumer_readback(
            lambda rel: harness.fetch_http_object("cas-bucket", rel),
            dest,
            expected_etag=etag_restored,
            expected_release_id=plan1.release_id,
            expected_lock_sha256=cat1.lock_sha256,
        )
        assert rb["release_id"] == plan1.release_id

        # Orphan cleanup protection: protected release objects refuse & never delete; unreferenced orphan deletes
        orphan_rel = "releases/orphan-unused/stale.parquet"
        harness.state.seed_object(f"cas-bucket/owned/{orphan_rel}", b"stale")
        refused_prune = publisher.prune_orphans(
            "cas-ds", dest, [plan3.remote_keys[0], orphan_rel], apply=True, refuse_protected=True, secret_env=secrets,
        )
        assert refused_prune["status"] == "failed"
        assert refused_prune["error"]["code"] == "protected_object"
        assert harness.state.object_exists(f"cas-bucket/owned/{orphan_rel}")

        pruned = publisher.prune_orphans(
            "cas-ds", dest, [plan1.remote_keys[0], plan3.remote_keys[0], orphan_rel],
            apply=True, refuse_protected=False, secret_env=secrets,
        )
        assert pruned["status"] == "succeeded"
        assert pruned["result"]["deleted_keys"] == [orphan_rel]
        assert not harness.state.object_exists(f"cas-bucket/owned/{orphan_rel}")
        assert harness.state.object_exists(f"cas-bucket/owned/{plan3.remote_keys[0]}")
    finally:
        harness.close()


def test_remote_publication_rejects_incomplete_outputs_and_missing_lock_before_put(tmp_path):
    harness = _LocalS3FaultHarness()
    try:
        binary = _docspec_binary()
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev")
        secrets = {"DDK_REMOTE_PUB_TEST_ACCESS": "a", "DDK_REMOTE_PUB_TEST_SECRET": "b"}
        publisher = RemotePublisher(adapter, workspace)
        dest = harness.destination("bad-bucket")

        rec, auth = _run_selected_multi_output_job(
            adapter, workspace, tmp_path / "job", "bad-ds", "op-bad-1",
            [
                {"name": "out_a", "filter_sql": "id = 1", "order_by": "id", "schema_fields": [("id", "Int64")]},
                {"name": "out_b", "filter_sql": "id = 2", "order_by": "id", "schema_fields": [("id", "Int64")]},
            ],
            [{"id": 1}, {"id": 2}],
        )
        cat = _build_frozen_catalog_dir(tmp_path / "cat", "1")
        inputs = managed_job_publication_inputs(rec, authority=auth)

        # DDK planner refuses unmapped non-private whole-job output locally
        with pytest.raises(CatalogError, match="missing from logical_tables"):
            build_remote_publication_plan(
                job_inputs=inputs,
                catalog_release=cat,
                logical_tables=[LogicalTableSpec("only_a", (), (LogicalTableMemberSpec("out_a", {}),))],
                destination=dest,
                operation="op-bad-1",
                expected_pointer=ExpectedPointer.absent(),
            )

        # Native owner also enforces complete inventory and required catalog.lock.json BEFORE any PUT
        valid_plan = build_remote_publication_plan(
            job_inputs=inputs,
            catalog_release=cat,
            logical_tables=[
                LogicalTableSpec("a", (), (LogicalTableMemberSpec("out_a", {}),)),
                LogicalTableSpec("b", (), (LogicalTableMemberSpec("out_b", {}),)),
            ],
            destination=dest,
            operation="op-bad-1",
            expected_pointer=ExpectedPointer.absent(),
            compact_pointer=False,
        )
        missing_lock_cmd = json.loads(json.dumps(valid_plan.publish_command))
        missing_lock_cmd["catalog_artifacts"] = [
            art for art in missing_lock_cmd["catalog_artifacts"] if art["name"] != "catalog.lock.json"
        ]
        native_refusal = publisher.publish(missing_lock_cmd, secret_env=secrets)
        assert native_refusal["status"] == "failed"
        assert native_refusal["error"]["code"] == "publication_intent_mismatch"
        assert harness.state.put_counts == {}

        # Verify verify_remote_release_lock_pin catches digest mismatch on consumer readback
        bad_manifest = json.loads(valid_plan.manifest_bytes.decode("utf-8"))
        bad_manifest["catalog_artifacts"][0]["sha256"] = "0" * 64
        lock_bytes = (Path(tmp_path / "cat") / "catalog.lock.json").read_bytes()
        with pytest.raises(ValueError):
            verify_remote_release_lock_pin(lock_bytes, bad_manifest)
    finally:
        harness.close()


def test_large_externalized_witness_cli_roundtrip_under_stdout_cap(tmp_path):
    binary = _docspec_binary()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "ev")
    tight_limits = {**LIMITS, "max_metadata_bytes": 128 << 10}
    tight_adapter = DocSpecAdapter(binary, tight_limits, evidence_dir=tmp_path / "ev-tight")

    # Emit a >160 KiB completion_manifest witness (exceeding INLINE_WITNESS_CAP=64 KiB and
    # tight_limits.max_metadata_bytes=128 KiB) while keeping Iceberg lifecycle history small.
    rows = [{"id": i, "pad": "x" * 400} for i in range(1, 401)]
    receipt, auth = _run_selected_multi_output_job(
        adapter,
        workspace,
        tmp_path / "big-job",
        "big-witness-ds",
        "op-big-1",
        [{"name": "rows", "filter_sql": "id > 0", "order_by": "id",
          "schema_fields": [("id", "Int64"), ("pad", "Utf8")]}],
        rows,
        extra_queries=[{"name": "metadata", "sql": "SELECT id, pad FROM raw_rows ORDER BY id"}],
    )
    stdout_path = Path(receipt["evidence"]["path"]).parent / "stdout.json"
    assert stdout_path.stat().st_size < (512 << 10)
    native = receipt["result"]
    assert "completion_manifest" in native.get("omitted_bodies", [])
    assert "reports" in native.get("omitted_bodies", [])
    manifest_witness = native["completion_manifest"]
    assert manifest_witness["reference"]["bytes"] > tight_limits["max_metadata_bytes"]
    assert not manifest_witness.get("bytes_base64")
    assert Path(manifest_witness["reference"]["path"]).is_file()

    # Externalized witnesses cannot silently pass without an explicit native witness_reader
    with pytest.raises(JobEvidenceError):
        verify_completed_job(native, require_accepted=True)

    # Reading/verifying through the native owner streams even when witness size > tight max_metadata_bytes
    temp_dirs_before = list(tight_adapter.evidence_dir.glob("read-job-witness-*"))
    assert temp_dirs_before == []

    verified_receipt = tight_adapter.read_job_witness(workspace, manifest_witness, verify_only=True)
    assert verified_receipt["verified"] is True
    assert verified_receipt["sha256"] == manifest_witness["sha256"]
    assert list(tight_adapter.evidence_dir.glob("read-job-witness-*")) == []

    streamed = tight_adapter.read_job_witness(workspace, manifest_witness)
    assert _sha256_hex(streamed) == manifest_witness["sha256"]
    assert blake3(streamed).hexdigest() == manifest_witness["reference"]["digest"]
    # Regression check: temp directory cleaned up on success
    assert list(tight_adapter.evidence_dir.glob("read-job-witness-*")) == []

    # Regression check: temp directory cleaned up on failure (tampered digest)
    bad_witness = dict(manifest_witness, sha256="0" * 64)
    with pytest.raises(JobEvidenceError):
        tight_adapter.read_job_witness(workspace, bad_witness)
    assert list(tight_adapter.evidence_dir.glob("read-job-witness-*")) == []

    verified_inputs = managed_job_publication_inputs(
        receipt,
        authority=auth,
        witness_reader=lambda w: tight_adapter.read_job_witness(workspace, w),
    )
    assert "rows" in verified_inputs["completed_outputs"]
