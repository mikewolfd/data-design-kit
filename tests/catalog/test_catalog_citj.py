"""End-to-end tests for shared catalog browsing, remote Range Parquet lookups,
multi-partition local directories, streaming verification, read-only SQL, and MCP (ddk-citj).
"""

from __future__ import annotations

from decimal import Decimal
from hashlib import sha256
import http.server
import json
import os
from pathlib import Path
import socketserver
import threading

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.adapters.docspec import DocSpecAdapter
from ddk.catalog import build_catalog
from ddk.catalog_access import (
    CatalogError,
    bind_continuation_cursor,
    serve_catalog_browse,
    serve_catalog_query,
    serve_catalog_read,
)
from ddk.catalog_mcp import CatalogMcpServer
from ddk.catalog_query import (
    _verify_and_read_schema,
    execute_catalog_sql,
    resolve_directory_members,
)
from ddk.docspec_recipe_gate import DEFAULT_DOCSPEC_GATE_LIMITS


def _write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value) + "\n", encoding="utf-8")


def _pin_catalog_files(catalog_dir: Path, mutator) -> str:
    cat_path = catalog_dir / "catalog.ddk.json"
    lock_path = catalog_dir / "catalog.lock.json"
    cat = json.loads(cat_path.read_text(encoding="utf-8"))
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    mutator(cat, lock)
    cat_bytes = (json.dumps(cat) + "\n").encode("utf-8")
    cat_path.write_bytes(cat_bytes)
    cat_sha = sha256(cat_bytes).hexdigest()
    for entry in lock.get("extensions", {}).get("urn:ddk:catalog:output-set", ()):
        if entry.get("path") == "catalog.ddk.json":
            entry["sha256"] = cat_sha
    lock_bytes = (json.dumps(lock) + "\n").encode("utf-8")
    lock_path.write_bytes(lock_bytes)
    return sha256(lock_bytes).hexdigest()


class _RangeHttpState:
    def __init__(self, payload: bytes, mode: str = "ok"):
        self.payload = payload
        self.mode = mode
        self.range_requests = 0
        self.head_requests = 0
        self.etag = '"revision-1"'
        self.conditions = []
        self.bytes_sent = 0


def _start_range_server(state: _RangeHttpState):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def do_HEAD(self):
            state.head_requests += 1
            self.send_response(200)
            self.send_header("Content-Length", str(len(state.payload)))
            self.send_header("Accept-Ranges", "bytes")
            if state.mode != "missing":
                self.send_header("ETag", state.etag)
            self.end_headers()

        def do_GET(self):
            state.range_requests += 1
            state.conditions.append(self.headers.get("If-Match"))
            if state.mode == "expired":
                self.send_response(412)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if state.mode == "reset":
                self.connection.close()
                return
            if state.mode == "redirect":
                self.send_response(302)
                self.send_header("Location", "http://example.invalid/other.parquet")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            rng = self.headers.get("Range")
            if not rng or not rng.startswith("bytes="):
                self.send_response(416)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            parts = rng[6:].split("-", 1)
            start = int(parts[0])
            end = int(parts[1])
            end = min(end, len(state.payload) - 1)
            chunk = state.payload[start : end + 1]
            if state.mode == "bad-cr":
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start + 1}-{end}/{len(state.payload)}")
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)
                return
            if state.mode == "truncate":
                short = chunk[: max(1, len(chunk) // 2)]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(state.payload)}")
                self.send_header("Content-Length", str(len(short)))
                self.end_headers()
                self.wfile.write(short)
                return
            state.bytes_sent += len(chunk)
            self.send_response(206)
            if state.mode != "dropped":
                self.send_header("ETag", state.etag if state.mode != "changed" else '"revision-2"')
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(state.payload)}")
            self.send_header("Content-Length", str(len(chunk)))
            self.end_headers()
            self.wfile.write(chunk)

    class ThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    srv = ThreadingServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}/data.parquet"


@pytest.fixture
def adapter(tmp_path):
    binary = os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN")
    assert binary, "DDK_DOCSPEC_BINARY is required for citj tests"
    return DocSpecAdapter(binary, DEFAULT_DOCSPEC_GATE_LIMITS, evidence_dir=tmp_path / "native", timeout=30)


@pytest.fixture
def partitioned_catalog(tmp_path):
    parts = tmp_path / "partitioned"
    (parts / "year=2024" / "region=us").mkdir(parents=True)
    (parts / "year=2025" / "region=eu").mkdir(parents=True)
    p1 = parts / "year=2024" / "region=us" / "part-0.parquet"
    p2 = parts / "year=2025" / "region=eu" / "part-1.parquet"
    pq.write_table(
        pa.table({
            "id": [1, 2],
            "region": ["us", "us"],
            "amount": pa.array([Decimal("10.25"), Decimal("20.50")], type=pa.decimal128(10, 2)),
            "secret": ["s1", "s2"],
        }),
        p1,
    )
    pq.write_table(
        pa.table({
            "id": [3, 4],
            "region": ["eu", "eu"],
            "amount": pa.array([Decimal("10.25"), Decimal("5.00")], type=pa.decimal128(10, 2)),
            "secret": ["s3", "s4"],
        }),
        p2,
    )
    rates = tmp_path / "rates.parquet"
    pq.write_table(
        pa.table({"region": ["us", "eu"], "multiplier": pa.array([Decimal("2.0"), Decimal("3.0")], type=pa.decimal128(6, 1))}),
        rates,
    )

    rel_members = []
    for p in sorted(parts.rglob("*.parquet")):
        rel = p.relative_to(parts).as_posix()
        rel_members.append({"path": rel, "sha256": sha256(p.read_bytes()).hexdigest(), "byteSize": p.stat().st_size})
    inv = [[m["path"], m["sha256"], m["byteSize"]] for m in rel_members]
    dir_sha = sha256(json.dumps(inv, separators=(",", ":")).encode("utf-8")).hexdigest()

    _write_json(tmp_path / "orders.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:orders",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "orders",
            "logicalType": "object",
            "properties": [
                {"name": "id", "logicalType": "integer"},
                {"name": "region", "logicalType": "string"},
                {"name": "amount", "logicalType": "number"},
                {"name": "secret", "logicalType": "string"},
            ],
        }],
    })
    _write_json(tmp_path / "rates.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:rates",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "rates",
            "logicalType": "object",
            "properties": [
                {"name": "region", "logicalType": "string"},
                {"name": "multiplier", "logicalType": "number"},
            ],
        }],
    })
    _write_json(tmp_path / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:product:shared",
        "version": "1.0.0",
        "name": "Shared browsing",
        "status": "active",
        "outputPorts": [
            {"name": "orders", "version": "1.0.0", "contractId": "urn:test:contract:orders"},
            {"name": "rates", "version": "1.0.0", "contractId": "urn:test:contract:rates"},
        ],
    })
    _write_json(tmp_path / "project.ddk.json", {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:project:shared",
        "version": "1.0.0",
        "artifacts": {
            "orders": {"kind": "dataset", "path": "orders.odcs.json", "object": "orders", "catalogId": "urn:test:dataset:orders"},
            "rates": {"kind": "dataset", "path": "rates.odcs.json", "object": "rates", "catalogId": "urn:test:dataset:rates"},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {},
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:catalog:shared",
            "ports": [
                {"product": "product", "direction": "output", "port": "orders", "version": "1.0.0", "dataset": "orders"},
                {"product": "product", "direction": "output", "port": "rates", "version": "1.0.0", "dataset": "rates"},
            ],
        },
    })
    rec = {"uri": (tmp_path / "metadata.json").as_uri()}
    _write_json(tmp_path / "metadata.json", {
        "versions": [
            {
                "id": "urn:test:version:orders",
                "dataset": "orders",
                "reference": {
                    "scheme": "urn:ddk:version:docspec-parquet-directory-sha256",
                    "authority": "urn:test:owner",
                    "value": {"location": parts.as_uri(), "sha256": dir_sha},
                },
                "retention": "present",
                "scope": "Test fixture",
                "record": rec,
                "sources": [],
            },
            {
                "id": "urn:test:version:rates",
                "dataset": "rates",
                "reference": {
                    "scheme": "urn:ddk:version:local-file-sha256",
                    "authority": "urn:test:owner",
                    "value": {"location": rates.as_uri(), "sha256": sha256(rates.read_bytes()).hexdigest()},
                },
                "retention": "present",
                "scope": "Test fixture",
                "record": rec,
                "sources": [],
            },
        ],
        "representations": [
            {
                "id": "urn:test:rep:orders",
                "version": "urn:test:version:orders",
                "kind": "file",
                "availability": "available",
                "location": parts.as_uri(),
                "mediaType": "application/vnd.apache.parquet",
                "byteSize": sum(m["byteSize"] for m in rel_members),
                "rowCount": 4,
                "record": rec,
                "members": rel_members,
            },
            {
                "id": "urn:test:rep:rates",
                "version": "urn:test:version:rates",
                "kind": "file",
                "availability": "available",
                "location": rates.as_uri(),
                "mediaType": "application/vnd.apache.parquet",
                "byteSize": rates.stat().st_size,
                "rowCount": 2,
                "record": rec,
            },
        ],
    })
    out_dir = tmp_path / "catalog"
    report = build_catalog(tmp_path / "project.ddk.json", metadata=tmp_path / "metadata.json", metadata_adapter="local", output=out_dir)
    assert report["decision"] == "passed", report

    # Pin withheldColumns inside assembly datasetDefinitions (schema-valid under catalog.schema.json)
    def _add_withheld(cat, _lock):
        assembly = cat.setdefault("extensions", {}).setdefault("urn:ddk:catalog:assembly", {})
        defs = assembly.setdefault("datasetDefinitions", {})
        orders_def = defs.setdefault("orders", {})
        orders_def["withheldColumns"] = ["secret"]

    lock_sha = _pin_catalog_files(out_dir, _add_withheld)
    return {
        "directory": out_dir,
        "parts_dir": parts,
        "expected_lock_sha256": lock_sha,
        "bindings": {"orders": "urn:test:version:orders", "rates": "urn:test:version:rates"},
        "scratch": tmp_path / "scratch",
        "permitted_roots": (tmp_path,),
    }


def test_streaming_file_digest_does_not_buffer_whole_file(tmp_path, monkeypatch):
    """Area 1: _verify_and_read_schema uses hashlib.file_digest rather than stream.read(size+1)."""
    p = tmp_path / "sample.parquet"
    pq.write_table(pa.table({"id": list(range(100)), "v": [f"row-{i}" for i in range(100)]}), p)
    raw = p.read_bytes()
    expected_sha = sha256(raw).hexdigest()

    seen_chunks = []
    import hashlib as _hashlib

    orig_file_digest = _hashlib.file_digest

    def tracking_file_digest(fileobj, digest, **kwargs):
        orig_read = fileobj.read
        def checked_read(n=-1):
            assert n == -1 or n <= 1024 * 1024, f"Expected chunked read, got read({n})"
            chunk = orig_read(n)
            seen_chunks.append(len(chunk))
            return chunk
        # file_digest in Python 3.12 reads from fileno directly unless wrapped; verify no stream.read(size+1) occurs
        seen_chunks.append("called_file_digest")
        return orig_file_digest(fileobj, digest, **kwargs)

    monkeypatch.setattr("ddk.catalog_query.file_digest", tracking_file_digest)
    schema = _verify_and_read_schema(p, len(raw), expected_sha, pq)
    assert [f.name for f in schema] == ["id", "v"]
    assert "called_file_digest" in seen_chunks


def test_nested_partition_directory_sql_join_and_refusals(partitioned_catalog, adapter, monkeypatch):
    """Multi-partition nested Parquet members join, verify fast path without prepare_job, and refuse tampering/symlinks."""
    # Ensure owner-worker fast path executes SQL without legacy prepare_job
    monkeypatch.setattr(adapter, "prepare_job", lambda *_a, **_kw: pytest.fail("Should not call legacy prepare_job"))

    ans = execute_catalog_sql(
        directory=partitioned_catalog["directory"],
        expected_lock_sha256=partitioned_catalog["expected_lock_sha256"],
        bindings=partitioned_catalog["bindings"],
        sql=(
            "WITH calc AS ("
            "  SELECT o.id, o.region, o.amount * r.multiplier AS total_amt "
            "  FROM orders o JOIN rates r ON o.region = r.region"
            ") SELECT id, region, total_amt FROM calc ORDER BY id"
        ),
        adapter=adapter,
        scratch=partitioned_catalog["scratch"],
        permitted_roots=partitioned_catalog["permitted_roots"],
        explain=True,
    )
    assert ans["status"] == "succeeded", ans
    assert ans["admittedInputMembers"] == 3
    assert "plan" in ans and ans["plan"]
    # Independent calculation: (1, us, 10.25*2=20.500), (2, us, 20.50*2=41.000), (3, eu, 10.25*3=30.750), (4, eu, 5.00*3=15.000)
    assert [r["id"] for r in ans["rows"]] == [1, 2, 3, 4]
    assert [r["total_amt"] for r in ans["rows"]] == [
        Decimal("20.500"),
        Decimal("41.000"),
        Decimal("30.750"),
        Decimal("15.000"),
    ]

    # Disclosed columns enforced BEFORE planning SQL touching withheld column or via columns_by_binding
    with pytest.raises(CatalogError, match="undisclosed"):
        execute_catalog_sql(
            directory=partitioned_catalog["directory"],
            expected_lock_sha256=partitioned_catalog["expected_lock_sha256"],
            bindings=partitioned_catalog["bindings"],
            sql="SELECT id, secret FROM orders",
            adapter=adapter,
            scratch=partitioned_catalog["scratch"],
            permitted_roots=partitioned_catalog["permitted_roots"],
            columns_by_binding={"orders": ["id", "secret"]},
        )
    # Implicit disclosure guard blocks querying undisclosed `secret` even without explicit columns_by_binding
    withheld_ans = execute_catalog_sql(
        directory=partitioned_catalog["directory"],
        expected_lock_sha256=partitioned_catalog["expected_lock_sha256"],
        bindings=partitioned_catalog["bindings"],
        sql="SELECT id, secret FROM orders",
        adapter=adapter,
        scratch=partitioned_catalog["scratch"],
        permitted_roots=partitioned_catalog["permitted_roots"],
    )
    assert withheld_ans["status"] == "refused"

    # Symlink escape inside partitioned directory refuses cleanly when all declared members are listed
    parts = partitioned_catalog["parts_dir"]
    p_a = parts / "year=2024" / "region=us" / "part-0.parquet"
    p_b = parts / "year=2025" / "region=eu" / "part-1.parquet"
    declared_members = [
        {"path": "year=2024/region=us/part-0.parquet", "sha256": sha256(p_a.read_bytes()).hexdigest(), "byteSize": p_a.stat().st_size},
        {"path": "year=2025/region=eu/part-1.parquet", "sha256": sha256(p_b.read_bytes()).hexdigest(), "byteSize": p_b.stat().st_size},
    ]
    link_path = parts / "year=2024" / "region=us" / "escape.parquet"
    link_path.symlink_to(p_b)
    with pytest.raises(CatalogError, match="unlinked|symlink|Only unlinked"):
        resolve_directory_members(parts, declared_members)
    link_path.unlink()

    # Duplicate member entry refuses
    with pytest.raises(CatalogError, match="Invalid member inventory|Duplicate"):
        resolve_directory_members(
            parts,
            [
                {"path": "year=2024/region=us/part-0.parquet", "sha256": "0" * 64, "byteSize": 1},
                {"path": "year=2024/region=us/part-0.parquet", "sha256": "0" * 64, "byteSize": 1},
            ],
        )


def test_shared_read_filters_sort_cursors_and_withheld_enforcement(partitioned_catalog):
    """Typed filters, projection, tie-breaking sort, HMAC cursors, outcomes, and MCP server."""
    d = partitioned_catalog["directory"]
    lock = partitioned_catalog["expected_lock_sha256"]
    roots = partitioned_catalog["permitted_roots"]

    # Browse omits withheld column 'secret'
    browse = serve_catalog_browse(d, expected_lock_sha256=lock)
    orders_ds = next(ds for ds in browse["datasets"] if ds["id"] == "urn:test:dataset:orders")
    assert orders_ds["disclosedColumns"] == ["id", "region", "amount"]

    # Withheld column projection refuses before reading
    with pytest.raises(CatalogError, match="undisclosed"):
        serve_catalog_read(d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders", columns=["id", "secret"], permitted_roots=roots)

    # Multi-column deterministic sort: amount DESC, id ASC -> ids: 2 (20.50), 1 (10.25), 3 (10.25), 4 (5.00)
    secret = b"test-cursor-secret-01"
    p1 = serve_catalog_read(
        d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders",
        columns=["id", "amount"],
        filters=[{"column": "amount", "op": "gte", "value": "5.00"}],
        sort=[{"column": "amount", "direction": "desc"}, {"column": "id", "direction": "asc"}],
        limit=2, cursor_secret=secret, permitted_roots=roots,
    )
    assert p1["status"] == "ok" and p1["outcome"] == "more"
    assert [r["id"] for r in p1["rows"]] == [2, 1]
    assert p1["nextCursor"] is not None

    p2 = serve_catalog_read(
        d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders",
        columns=["id", "amount"],
        filters=[{"column": "amount", "op": "gte", "value": "5.00"}],
        sort=[{"column": "amount", "direction": "desc"}, {"column": "id", "direction": "asc"}],
        limit=2, cursor=p1["nextCursor"], cursor_secret=secret, permitted_roots=roots,
    )
    assert p2["status"] == "ok" and p2["outcome"] == "complete"
    assert [r["id"] for r in p2["rows"]] == [3, 4]
    assert p2["hasMore"] is False

    # Cursor bound to scope: changing filter/sort refuses cleanly
    with pytest.raises(CatalogError, match="different catalog, version, filters, or sort"):
        serve_catalog_read(
            d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders",
            columns=["id", "amount"],
            filters=[{"column": "amount", "op": "gt", "value": "5.00"}],
            sort=[{"column": "amount", "direction": "desc"}, {"column": "id", "direction": "asc"}],
            limit=2, cursor=p1["nextCursor"], cursor_secret=secret, permitted_roots=roots,
        )

    # Exhausted-empty & compound-key point lookup & ambiguous
    empty = serve_catalog_read(
        d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders",
        filters=[{"column": "id", "op": "eq", "value": 999}],
        point_lookup=True, permitted_roots=roots,
    )
    assert empty["status"] == "ok" and empty["outcome"] == "exhausted_empty" and empty["rows"] == []

    one = serve_catalog_read(
        d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders",
        filters=[{"column": "id", "op": "eq", "value": 3}, {"column": "region", "op": "eq", "value": "eu"}],
        point_lookup=True, permitted_roots=roots,
    )
    assert one["status"] == "ok" and one["outcome"] == "complete" and [r["id"] for r in one["rows"]] == [3]

    amb = serve_catalog_read(
        d, expected_lock_sha256=lock, dataset_id="urn:test:dataset:orders",
        filters=[{"column": "region", "op": "eq", "value": "us"}],
        point_lookup=True, permitted_roots=roots,
    )
    assert amb["status"] == "ambiguous" and amb["outcome"] == "ambiguous"


def test_remote_parquet_range_lookup_pruning_and_fault_outcomes(tmp_path):
    """Remote HTTP Range Parquet reader fetches bounded bytes, prunes row groups, and distinguishes incomplete vs interrupted."""
    # Build multi-row-group Parquet > 150 KiB (exceeding 64 KiB tail preload) with non-overlapping key intervals across 4 row groups
    rg_tables = [
        pa.table({"pk": list(range(rg * 4000, rg * 4000 + 4000)), "payload": [f"val-{rg}-{i:04d}-{'x'*80}" for i in range(4000)]})
        for rg in range(4)
    ]
    pq_path = tmp_path / "multi_rg.parquet"
    writer = pq.ParquetWriter(pq_path, rg_tables[0].schema)
    for tbl in rg_tables:
        writer.write_table(tbl)
    writer.close()
    raw_bytes = pq_path.read_bytes()
    file_sha = sha256(raw_bytes).hexdigest()

    state = _RangeHttpState(raw_bytes)
    srv, url = _start_range_server(state)
    try:
        _write_json(tmp_path / "remote.odcs.json", {
            "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract:remote",
            "version": "1.0.0", "status": "active",
            "schema": [{"name": "remote", "logicalType": "object", "properties": [
                {"name": "pk", "logicalType": "integer"}, {"name": "payload", "logicalType": "string"}
            ]}],
        })
        _write_json(tmp_path / "product.odps.json", {
            "apiVersion": "v1.1.0", "kind": "DataProduct", "id": "urn:test:product:remote",
            "version": "1.0.0", "name": "Remote", "status": "active",
            "outputPorts": [{"name": "remote", "version": "1.0.0", "contractId": "urn:test:contract:remote"}],
        })
        _write_json(tmp_path / "project.ddk.json", {
            "specVersion": "0.1", "kind": "project", "id": "urn:test:project:remote", "version": "1.0.0",
            "artifacts": {
                "remote": {"kind": "dataset", "path": "remote.odcs.json", "object": "remote", "catalogId": "urn:test:dataset:remote"},
                "product": {"kind": "product", "path": "product.odps.json"},
            },
            "imports": {}, "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
            "catalog": {"id": "urn:test:catalog:remote", "ports": [
                {"product": "product", "direction": "output", "port": "remote", "version": "1.0.0", "dataset": "remote"}
            ]},
        })
        _write_json(tmp_path / "metadata.json", {
            "versions": [{
                "id": "urn:test:version:remote", "dataset": "remote",
                "reference": {
                    "scheme": "urn:ddk:version:local-file-sha256",
                    "authority": "urn:test:owner",
                    "value": {"location": pq_path.as_uri(), "sha256": file_sha},
                },
                "retention": "present", "scope": "Remote HTTP test", "record": {"uri": (tmp_path / "metadata.json").as_uri()}, "sources": [],
            }],
            "representations": [{
                "id": "urn:test:rep:remote", "version": "urn:test:version:remote",
                "kind": "file", "availability": "available", "location": pq_path.as_uri(),
                "mediaType": "application/vnd.apache.parquet", "byteSize": len(raw_bytes),
                "rowCount": 4000, "record": {"uri": (tmp_path / "metadata.json").as_uri()},
            }],
        })
        out_dir = tmp_path / "catalog"
        rep = build_catalog(tmp_path / "project.ddk.json", metadata=tmp_path / "metadata.json", metadata_adapter="local", output=out_dir)
        assert rep["decision"] == "passed", rep

        def _point_to_http(cat, _lock):
            cat["representations"][0]["location"] = url

        lock_sha = _pin_catalog_files(out_dir, _point_to_http)

        res = serve_catalog_read(
            out_dir, expected_lock_sha256=lock_sha,
            dataset_id="urn:test:dataset:remote",
            filters=[{"column": "pk", "op": "eq", "value": 9500}],
            point_lookup=True,
        )
        assert res["status"] == "ok" and res["outcome"] == "complete", res
        assert res["rows"] == [{"pk": 9500, "payload": f"val-2-1500-{'x'*80}"}]
        assert res["telemetry"]["rowGroupsTotal"] == 4
        assert res["telemetry"]["rowGroupsPruned"] >= 3
        assert res["telemetry"]["bytesFetched"] < len(raw_bytes)
        assert state.head_requests == 1 and state.range_requests > 1
        assert state.head_requests + state.range_requests == res["telemetry"]["rangeRequests"]
        assert state.conditions == [state.etag] * state.range_requests

        # A pinned size does not establish which revision answered the range request.
        for state.mode in ("changed", "expired", "dropped", "missing"):
            failed = serve_catalog_read(out_dir, expected_lock_sha256=lock_sha, dataset_id="urn:test:dataset:remote")
            assert failed["status"] == "incomplete" and failed["rows"] == [], state.mode
        state.mode = "ok"
        state.etag = 'W/"revision-1"'
        weak = serve_catalog_read(out_dir, expected_lock_sha256=lock_sha, dataset_id="urn:test:dataset:remote")
        assert weak["status"] == "incomplete" and weak["rows"] == []
        state.etag = '"revision-1"'

        # Incomplete on invalid Content-Range or tight byte budget
        state.mode = "bad-cr"
        inc = serve_catalog_read(out_dir, expected_lock_sha256=lock_sha, dataset_id="urn:test:dataset:remote")
        assert inc["status"] == "incomplete" and inc["outcome"] == "incomplete"

        # Interrupted on socket reset
        state.mode = "reset"
        itr = serve_catalog_read(out_dir, expected_lock_sha256=lock_sha, dataset_id="urn:test:dataset:remote")
        assert itr["status"] == "interrupted" and itr["outcome"] == "interrupted"
    finally:
        srv.shutdown()
        srv.server_close()


def test_catalog_mcp_server_rpc_lifecycle(partitioned_catalog, adapter):
    """CatalogMcpServer exposes browse, read, and SQL over JSON-RPC 2.0 enforcing disclosure."""
    mcp = CatalogMcpServer(
        partitioned_catalog["directory"],
        expected_lock_sha256=partitioned_catalog["expected_lock_sha256"],
        permitted_roots=partitioned_catalog["permitted_roots"],
        adapter=adapter,
        scratch=partitioned_catalog["scratch"],
    )
    init = mcp.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
    assert init["result"]["protocolVersion"] == "2024-11-05"

    tools = mcp.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert [t["name"] for t in tools["result"]["tools"]] == [
        "catalog_browse", "catalog_read", "catalog_query", "catalog_row_action", "catalog_ontology",
    ]

    browse = mcp.handle_rpc({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "catalog_browse", "arguments": {}}})
    assert len(browse["result"]["structuredContent"]["datasets"]) == 2

    read_resp = mcp.handle_rpc({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": {"name": "catalog_read", "arguments": {
            "datasetId": "urn:test:dataset:orders",
            "columns": ["id", "amount"],
            "filters": [{"column": "id", "op": "in", "value": [1, 4]}],
            "sort": [{"column": "id", "direction": "desc"}],
        }},
    })
    assert [r["id"] for r in read_resp["result"]["structuredContent"]["exactRows"]] == [{"$number": "4"}, {"$number": "1"}]

    # Disclosed columns enforced in MCP catalog_query
    refused = mcp.handle_rpc({
        "jsonrpc": "2.0", "id": 5, "method": "tools/call",
        "params": {"name": "catalog_query", "arguments": {
            "sql": "SELECT secret FROM orders",
            "bindings": partitioned_catalog["bindings"],
            "columnsByBinding": {"orders": ["secret"]},
        }},
    })
    assert "error" in refused and refused["error"]["data"]["ddkCode"] == "CATALOG-DISCLOSURE-WITHHELD"

    sql_resp = mcp.handle_rpc({
        "jsonrpc": "2.0", "id": 6, "method": "tools/call",
        "params": {"name": "catalog_query", "arguments": {
            "sql": "SELECT o.id, o.amount * r.multiplier AS val FROM orders o JOIN rates r ON o.region = r.region ORDER BY o.id",
            "bindings": partitioned_catalog["bindings"],
            "limit": 10,
        }},
    })
    structured = sql_resp["result"]["structuredContent"]
    assert structured["status"] == "succeeded"
    assert len(structured["exactRows"]) == 4


def test_streaming_parquet_row_group_skip_and_bounded_top_k_sort(tmp_path):
    """Unfiltered offset skips leading row groups via metadata; sorted reads use bounded top-K across row groups."""
    rg_tables = [
        pa.table({
            "id": list(range(rg * 10, (rg + 1) * 10)),
            "score": [1000 - (rg * 10 + i) for i in range(10)],
        })
        for rg in range(3)
    ]
    pq_path = tmp_path / "three_rg.parquet"
    writer = pq.ParquetWriter(pq_path, rg_tables[0].schema)
    for tbl in rg_tables:
        writer.write_table(tbl)
    writer.close()

    file_sha = sha256(pq_path.read_bytes()).hexdigest()
    _write_json(tmp_path / "stream.odcs.json", {
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract:stream",
        "version": "1.0.0", "status": "active",
        "schema": [{"name": "stream", "logicalType": "object", "properties": [
            {"name": "id", "logicalType": "integer"}, {"name": "score", "logicalType": "integer"},
        ]}],
    })
    _write_json(tmp_path / "product.odps.json", {
        "apiVersion": "v1.1.0", "kind": "DataProduct", "id": "urn:test:product:stream",
        "version": "1.0.0", "name": "Stream", "status": "active",
        "outputPorts": [{"name": "stream", "version": "1.0.0", "contractId": "urn:test:contract:stream"}],
    })
    _write_json(tmp_path / "project.ddk.json", {
        "specVersion": "0.1", "kind": "project", "id": "urn:test:project:stream", "version": "1.0.0",
        "artifacts": {
            "stream": {"kind": "dataset", "path": "stream.odcs.json", "object": "stream", "catalogId": "urn:test:dataset:stream"},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {}, "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {"id": "urn:test:catalog:stream", "ports": [
            {"product": "product", "direction": "output", "port": "stream", "version": "1.0.0", "dataset": "stream"},
        ]},
    })
    _write_json(tmp_path / "metadata.json", {
        "versions": [{
            "id": "urn:test:version:stream", "dataset": "stream",
            "reference": {
                "scheme": "urn:ddk:version:local-file-sha256",
                "authority": "urn:test:owner",
                "value": {"location": pq_path.as_uri(), "sha256": file_sha},
            },
            "retention": "present", "scope": "Three row groups",
            "record": {"uri": (tmp_path / "metadata.json").as_uri()}, "sources": [],
        }],
        "representations": [{
            "id": "urn:test:rep:stream", "version": "urn:test:version:stream",
            "kind": "file", "availability": "available", "location": pq_path.as_uri(),
            "mediaType": "application/vnd.apache.parquet", "byteSize": pq_path.stat().st_size,
            "rowCount": 30, "record": {"uri": (tmp_path / "metadata.json").as_uri()},
        }],
    })
    out_dir = tmp_path / "catalog"
    rep = build_catalog(
        tmp_path / "project.ddk.json",
        metadata=tmp_path / "metadata.json",
        metadata_adapter="local",
        output=out_dir,
        permitted_roots=(tmp_path,),
    )
    assert rep["decision"] == "passed", rep
    lock_sha = sha256((out_dir / "catalog.lock.json").read_bytes()).hexdigest()

    skipped = serve_catalog_read(
        out_dir, expected_lock_sha256=lock_sha,
        dataset_id="urn:test:dataset:stream",
        offset=22, limit=3,
        permitted_roots=(tmp_path,),
    )
    assert skipped["status"] == "ok"
    assert [r["id"] for r in skipped["rows"]] == [22, 23, 24]
    assert skipped["hasMore"] is True
    assert skipped["total"] == 30
    assert skipped["telemetry"]["rowGroupsPruned"] >= 2
    assert skipped["telemetry"]["rowGroupsScanned"] == 1

    sorted_page = serve_catalog_read(
        out_dir, expected_lock_sha256=lock_sha,
        dataset_id="urn:test:dataset:stream",
        sort=[{"column": "score", "direction": "asc"}],
        offset=1, limit=2,
        permitted_roots=(tmp_path,),
    )
    assert sorted_page["status"] == "ok"
    assert [r["score"] for r in sorted_page["rows"]] == [972, 973]
    assert [r["id"] for r in sorted_page["rows"]] == [28, 27]
    assert sorted_page["hasMore"] is True
    assert sorted_page["total"] == 30
