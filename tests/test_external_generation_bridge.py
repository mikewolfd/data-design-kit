from __future__ import annotations

import hashlib
import http.server
import io
import json
import os
import re
import socketserver
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog_access import CatalogError
from ddk.catalog_delivery import load_catalog_artifacts
from ddk.catalog_mcp import CatalogMcpServer
from ddk.locks import verify_remote_release_lock_pin
from ddk.platform import CloudflareR2StorageAdapter, LocalFilesystemStorageAdapter
from ddk.publication import (
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
    dry_run_remote_publication,
    normalize_external_generation_descriptor,
    publish_and_verify_remote_publication,
    verify_parquet_schema_parity,
)


def _parquet_bytes_and_stats(table: pa.Table, *, row_group_size: int | None = None) -> dict[str, Any]:
    buf = io.BytesIO()
    pq.write_table(table, buf, row_group_size=row_group_size)
    raw = buf.getvalue()
    footer_len = int.from_bytes(raw[-8:-4], "little")
    footer_start = len(raw) - 8 - footer_len
    return {
        "bytes": raw,
        "size": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "footer_sha256": hashlib.sha256(raw[footer_start:-8]).hexdigest(),
        "rows": table.num_rows,
    }


def _odcs_contract(
    *,
    contract_id: str,
    table_name: str,
    columns: list[dict[str, Any]],
    version: str = "1.0.0",
) -> dict[str, Any]:
    return {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": contract_id,
        "version": version,
        "status": "active",
        "name": f"{table_name} contract",
        "schema": [
            {
                "name": table_name,
                "physicalName": table_name,
                "physicalType": "table",
                "properties": columns,
            }
        ],
    }


class _MockS3HttpServer:
    """In-process S3/R2-compatible HTTP server with Range, conditional PUT CAS, and request auditing."""

    def __init__(self, *, write_bearer_token: str | None = None) -> None:
        self._lock = threading.RLock()
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.requests: list[dict[str, Any]] = []
        self.write_bearer_token = write_bearer_token
        self.corrupt_anonymous_get_keys: set[str] = set()
        self.fail_anonymous_get_keys: dict[str, int] = {}
        self.before_put_hook = None
        server_ref = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _key(self) -> str:
                return unquote(self.path.split("?", 1)[0]).lstrip("/")

            def _record(self, method: str, key: str, extra: dict[str, Any] | None = None) -> None:
                headers_lower = {k.lower(): v for k, v in self.headers.items()}
                with server_ref._lock:
                    server_ref.requests.append({
                        "method": method,
                        "key": key,
                        "range": headers_lower.get("range"),
                        "has_auth": "authorization" in headers_lower,
                        "if_match": headers_lower.get("if-match"),
                        "if_none_match": headers_lower.get("if-none-match"),
                        **(extra or {}),
                    })

            def _send(self, code: int, body: bytes = b"", *, headers: dict[str, str] | None = None) -> None:
                self.send_response(code)
                hdrs = dict(headers or {})
                if not any(k.lower() == "content-length" for k in hdrs):
                    self.send_header("Content-Length", str(len(body)))
                for k, v in hdrs.items():
                    self.send_header(k, v)
                self.end_headers()
                if body and self.command != "HEAD":
                    self.wfile.write(body)

            def do_HEAD(self) -> None:
                key = self._key()
                self._record("HEAD", key)
                with server_ref._lock:
                    item = server_ref.objects.get(key)
                if item is None:
                    self._send(404)
                    return
                raw, ctype = item
                etag = f'"{hashlib.sha256(raw).hexdigest()}"'
                self._send(200, headers={"ETag": etag, "Content-Type": ctype, "Content-Length": str(len(raw))})

            def do_GET(self) -> None:
                key = self._key()
                has_auth = "authorization" in {k.lower() for k in self.headers.keys()}
                self._record("GET", key)
                if not has_auth:
                    if key in server_ref.fail_anonymous_get_keys:
                        self._send(server_ref.fail_anonymous_get_keys[key], b"injected readback failure")
                        return
                with server_ref._lock:
                    item = server_ref.objects.get(key)
                if item is None:
                    self._send(404, b"not found")
                    return
                raw, ctype = item
                if not has_auth and key in server_ref.corrupt_anonymous_get_keys:
                    raw = b'{"corrupted":true}'
                etag = f'"{hashlib.sha256(raw).hexdigest()}"'
                rng = self.headers.get("Range")
                if rng:
                    m = re.fullmatch(r"bytes=(\d+)-(\d*)", rng.strip())
                    if not m:
                        self._send(416, b"invalid range")
                        return
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else len(raw) - 1
                    if start >= len(raw) or end < start:
                        self._send(416, b"range not satisfiable")
                        return
                    end = min(end, len(raw) - 1)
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

            def do_PUT(self) -> None:
                key = self._key()
                length = int(self.headers.get("Content-Length") or "0")
                body = self.rfile.read(length) if length > 0 else b""
                self._record("PUT", key, {"bytes": len(body)})

                if server_ref.write_bearer_token is not None:
                    auth = self.headers.get("Authorization") or ""
                    if auth != f"Bearer {server_ref.write_bearer_token}":
                        self._send(403, b"forbidden")
                        return

                if server_ref.before_put_hook is not None:
                    server_ref.before_put_hook(server_ref, key, body)

                if_none_match = self.headers.get("If-None-Match")
                if_match = self.headers.get("If-Match")
                ctype = self.headers.get("Content-Type") or "application/octet-stream"
                with server_ref._lock:
                    existing = server_ref.objects.get(key)
                    existing_etag = f'"{hashlib.sha256(existing[0]).hexdigest()}"' if existing is not None else None
                    if if_none_match == "*" and existing is not None:
                        self._send(412, b"precondition failed: object already exists")
                        return
                    if if_match is not None and (existing is None or existing_etag != if_match):
                        self._send(412, b"precondition failed: etag mismatch")
                        return
                    server_ref.objects[key] = (body, ctype)
                new_etag = f'"{hashlib.sha256(body).hexdigest()}"'
                self._send(200, b"", headers={"ETag": new_etag})

        class _ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self._httpd = _ThreadedServer(("127.0.0.1", 0), _Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        host, port = self._httpd.server_address
        return f"http://{host}:{port}"

    def seed(self, key: str, data: bytes, *, content_type: str = "application/octet-stream") -> str:
        clean = key.lstrip("/")
        with self._lock:
            self.objects[clean] = (data, content_type)
        return f'"{hashlib.sha256(data).hexdigest()}"'

    def clear_requests(self) -> None:
        with self._lock:
            self.requests.clear()

    def put_keys(self) -> list[str]:
        with self._lock:
            return [r["key"] for r in self.requests if r["method"] == "PUT"]

    def __enter__(self) -> _MockS3HttpServer:
        self._thread.start()
        return self

    def __exit__(self, *args: Any) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


def test_verify_parquet_schema_parity_unit_and_range_reads() -> None:
    tbl = pa.table(
        {
            "hearing_id": pa.array(["H-1", "H-2"] * 400, type=pa.string()),
            "congress": pa.array([119, 119] * 400, type=pa.int64()),
            "is_public": pa.array([True, False] * 400, type=pa.bool_()),
            "score": pa.array([1.5, 2.25] * 400, type=pa.float64()),
        }
    )
    pq_info = _parquet_bytes_and_stats(tbl, row_group_size=100)
    contract = _odcs_contract(
        contract_id="urn:test:contract:hearings",
        table_name="hearings",
        columns=[
            {"name": "hearing_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
            {"name": "is_public", "logicalType": "boolean", "physicalType": "boolean", "required": True},
            {"name": "score", "logicalType": "number", "physicalType": "double", "required": True},
        ],
    )

    with _MockS3HttpServer() as srv:
        key = "releases/r001/hearings.parquet"
        srv.seed(key, pq_info["bytes"])
        adapter = CloudflareR2StorageAdapter(bucket="test-bkt", public_base_url=srv.base_url)

        res = verify_parquet_schema_parity(
            key,
            contract,
            table_name="hearings",
            storage=adapter,
            remote_key=key,
            expected_size=pq_info["size"],
            expected_footer_sha256=pq_info["footer_sha256"],
            allow_insecure_http=True,
        )
        assert res["status"] == "passed"
        assert res["byte_size"] == pq_info["size"]
        assert res["footer_sha256"] == pq_info["footer_sha256"]
        assert len(res["fields"]) == 4

        # Confirm only HEAD + suffix Range GETs ran (far smaller than full file)
        get_reqs = [r for r in srv.requests if r["method"] == "GET"]
        assert get_reqs and all(r["range"] is not None for r in get_reqs)

        # Direct HTTP Range URL parity check also avoids downloading full body
        srv.clear_requests()
        url_res = verify_parquet_schema_parity(
            f"{srv.base_url}/{key}",
            contract,
            table_name="hearings",
            expected_size=pq_info["size"],
            expected_footer_sha256=pq_info["footer_sha256"],
            allow_insecure_http=True,
        )
        assert url_res["status"] == "passed"
        assert all(r["range"] is not None for r in srv.requests if r["method"] == "GET")

        # Negative parity checks
        bad_type_contract = _odcs_contract(
            contract_id="urn:test:contract:bad",
            table_name="hearings",
            columns=[
                {"name": "hearing_id", "logicalType": "integer", "physicalType": "int64", "required": True},
                {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
                {"name": "is_public", "logicalType": "boolean", "physicalType": "boolean", "required": True},
                {"name": "score", "logicalType": "number", "physicalType": "double", "required": True},
            ],
        )
        with pytest.raises(CatalogError) as exc_info:
            verify_parquet_schema_parity(key, bad_type_contract, storage=adapter, remote_key=key)
        assert exc_info.value.code == "CATALOG-SCHEMA-PARITY"

        missing_col_contract = _odcs_contract(
            contract_id="urn:test:contract:missing",
            table_name="hearings",
            columns=[
                {"name": "hearing_id", "logicalType": "string", "physicalType": "string", "required": True},
                {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
                {"name": "is_public", "logicalType": "boolean", "physicalType": "boolean", "required": True},
                {"name": "score", "logicalType": "number", "physicalType": "double", "required": True},
                {"name": "nonexistent_col", "logicalType": "string", "physicalType": "string", "required": False},
            ],
        )
        with pytest.raises(CatalogError) as exc_missing:
            verify_parquet_schema_parity(key, missing_col_contract, storage=adapter, remote_key=key)
        assert exc_missing.value.code == "CATALOG-SCHEMA-PARITY"

        with pytest.raises(CatalogError) as exc_size:
            verify_parquet_schema_parity(key, contract, storage=adapter, remote_key=key, expected_size=pq_info["size"] + 1)
        assert exc_size.value.code == "CATALOG-SCHEMA-PARITY"

        with pytest.raises(CatalogError) as exc_footer:
            verify_parquet_schema_parity(key, contract, storage=adapter, remote_key=key, expected_footer_sha256="0" * 64)
        assert exc_footer.value.code == "CATALOG-SCHEMA-PARITY"


def test_normalize_external_generation_descriptor_layouts(tmp_path: Path) -> None:
    c_dir = tmp_path / "contracts"
    c_dir.mkdir()
    c1 = c_dir / "hearings.odcs.json"
    c1.write_text(
        json.dumps(
            _odcs_contract(
                contract_id="urn:test:c1",
                table_name="hearings",
                columns=[{"name": "id", "logicalType": "string", "physicalType": "string"}],
            )
        ),
        encoding="utf-8",
    )
    c2 = c_dir / "documents.odcs.json"
    c2.write_text(
        json.dumps(
            _odcs_contract(
                contract_id="urn:test:c2",
                table_name="documents",
                columns=[{"name": "doc_id", "logicalType": "string", "physicalType": "string"}],
            )
        ),
        encoding="utf-8",
    )

    # 1. Release-manifest layout (files + contracts + release_id)
    rel_manifest_path = tmp_path / "release_manifest.json"
    rel_manifest_path.write_text(
        json.dumps(
            {
                "dataset": "archive-release",
                "release_id": "20261127T120000Z-abc123",
                "key_template": "releases/{release_id}/{filename}",
                "base_url": "https://cdn.example.org/archive",
                "contracts": {"hearings": "contracts/hearings.odcs.json"},
                "files": {
                    "hearings.parquet": {
                        "sha256": "a" * 64,
                        "size": 1234,
                        "rows": 42,
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    norm1 = normalize_external_generation_descriptor(rel_manifest_path)
    assert norm1["dataset"] == "archive-release"
    assert len(norm1["tables"]) == 1
    assert norm1["tables"][0].table_name == "hearings"
    assert norm1["tables"][0].members[0].remote_key == "releases/20261127T120000Z-abc123/hearings.parquet"
    assert norm1["tables"][0].members[0].url == "https://cdn.example.org/archive/releases/20261127T120000Z-abc123/hearings.parquet"

    # 2. Generation-family layout (generations/<family>/<sha256>/<table>.parquet) with multi-shard table
    gen_desc = {
        "dataset": "regulatory-lake",
        "key_template": "generations/{family}/{generation_hex}/{filename}",
        "base_url": "https://cdn.example.org/lake",
        "tables": [
            {
                "table_name": "documents",
                "family": "corpus",
                "generation": f"sha256:{'b' * 64}",
                "contract": str(c2),
                "partition_keys": ["year"],
                "shards": [
                    {
                        "filename": "documents-2025.parquet",
                        "sha256": "c" * 64,
                        "size": 500,
                        "rows": 10,
                        "partition_values": {"year": "2025"},
                    },
                    {
                        "filename": "documents-2026.parquet",
                        "sha256": "d" * 64,
                        "size": 600,
                        "rows": 12,
                        "partition_values": {"year": "2026"},
                    },
                ],
            }
        ],
    }
    norm2 = normalize_external_generation_descriptor(gen_desc)
    assert norm2["tables"][0].partition_keys == ("year",)
    assert [m.remote_key for m in norm2["tables"][0].members] == [
        f"generations/corpus/{'b' * 64}/documents-2025.parquet",
        f"generations/corpus/{'b' * 64}/documents-2026.parquet",
    ]

    # Reject path traversal
    with pytest.raises(CatalogError):
        normalize_external_generation_descriptor(
            {
                "tables": [
                    {
                        "table_name": "documents",
                        "contract": c2.read_text(encoding="utf-8") if False else json.loads(c2.read_text("utf-8")),
                        "remote_key": "../escape.parquet",
                        "sha256": "e" * 64,
                        "size": 10,
                        "rows": 1,
                    }
                ]
            }
        )


def test_e2e_release_manifest_layout_zero_copy_and_consumers(tmp_path: Path) -> None:
    hearings_tbl = pa.table(
        {
            "hearing_id": pa.array(["H-101", "H-102"], type=pa.string()),
            "title": pa.array(["Oversight Hearing", "Budget Review"], type=pa.string()),
            "congress": pa.array([119, 119], type=pa.int64()),
        }
    )
    witness_tbl = pa.table(
        {
            "witness_id": pa.array(["W-1", "W-2", "W-3"], type=pa.string()),
            "hearing_id": pa.array(["H-101", "H-101", "H-102"], type=pa.string()),
            "witness_name": pa.array(["Dr. Ada", "Mr. Bob", "Ms. Carol"], type=pa.string()),
        }
    )
    h_pq = _parquet_bytes_and_stats(hearings_tbl)
    w_pq = _parquet_bytes_and_stats(witness_tbl)

    h_contract = _odcs_contract(
        contract_id="urn:ext:contract:hearings",
        table_name="hearings",
        columns=[
            {"name": "hearing_id", "logicalType": "string", "physicalType": "string", "required": True, "primaryKey": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )
    w_contract = _odcs_contract(
        contract_id="urn:ext:contract:witness_rows",
        table_name="witness_rows",
        columns=[
            {"name": "witness_id", "logicalType": "string", "physicalType": "string", "required": True, "primaryKey": True},
            {"name": "hearing_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "witness_name", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )

    with _MockS3HttpServer(write_bearer_token="WRITE_SECRET") as srv:
        h_key = "releases/rel-2026-11-27/hearings.parquet"
        w_key = "releases/rel-2026-11-27/witness_rows.parquet"
        srv.seed(h_key, h_pq["bytes"])
        srv.seed(w_key, w_pq["bytes"])
        srv.clear_requests()

        adapter = CloudflareR2StorageAdapter(
            bucket="archive-bucket",
            public_base_url=srv.base_url,
            bearer_token="WRITE_SECRET",
        )
        destination = RemoteDestination(
            owned_prefix="s3://archive-bucket/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )

        descriptor = {
            "dataset": "public-hearings-archive",
            "release_id": "rel-2026-11-27",
            "key_template": "releases/{release_id}/{filename}",
            "relationships": [
                {
                    "id": "urn:ext:rel:hearing-witnesses",
                    "source": {"dataset": "witness-rows", "paths": [[{"field": "hearing_id"}]]},
                    "target": {"dataset": "hearings", "paths": [[{"field": "hearing_id"}]]},
                    "match": "equal",
                    "cardinality": "many_to_one",
                    "scope": "same_release",
                    "resolution": "required",
                    "meaning": "Each witness row references a hearing in the same release",
                    "nulls": "reject",
                }
            ],
            "contracts": {
                "hearings": h_contract,
                "witness_rows": w_contract,
            },
            "files": {
                "hearings.parquet": {
                    "table_name": "hearings",
                    "sha256": h_pq["sha256"],
                    "footer_sha256": h_pq["footer_sha256"],
                    "size": h_pq["size"],
                    "rows": h_pq["rows"],
                },
                "witness_rows.parquet": {
                    "table_name": "witness_rows",
                    "sha256": w_pq["sha256"],
                    "footer_sha256": w_pq["footer_sha256"],
                    "size": w_pq["size"],
                    "rows": w_pq["rows"],
                },
            },
        }

        cat_out = tmp_path / "catalog_out"
        bundle_out = tmp_path / "bundle_out"
        bundle = build_external_generation_bundle(
            descriptor=descriptor,
            destination=destination,
            output_dir=cat_out,
            bundle_dir=bundle_out,
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        # Dry run writes ZERO objects remotely
        dry = dry_run_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert dry["status"] == "ok"
        assert dry["parquet_upload_count"] == 0
        assert dry["parquet_referenced"] == [h_key, w_key]
        assert srv.put_keys() == []

        # Publish & verify CAS + pre-commit anonymous readback + post-commit anonymous readback
        pub = publish_and_verify_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert pub["status"] == "committed"
        assert pub["parquet_upload_count"] == 0
        assert pub["parquet_referenced"] == [h_key, w_key]

        # Zero Parquet PUTs anywhere in server request log!
        puts = srv.put_keys()
        assert puts, "Expected DDK metadata PUT uploads"
        assert not any(k.endswith(".parquet") for k in puts), f"Unexpected Parquet upload: {puts}"
        assert "ddk/current.json" in puts
        assert f"ddk/releases/{bundle.release_id}/catalog/release.manifest.json" in puts

        # Verify pointer write happened AFTER pre-commit anonymous GET on release.manifest.json
        put_ptr_idx = next(
            i for i, r in enumerate(srv.requests) if r["method"] == "PUT" and r["key"] == "ddk/current.json"
        )
        anon_manifest_gets = [
            i for i, r in enumerate(srv.requests)
            if r["method"] == "GET" and not r["has_auth"] and r["key"].endswith("/release.manifest.json")
        ]
        assert any(idx < put_ptr_idx for idx in anon_manifest_gets), "Pre-commit anonymous readback must precede current.json PUT"
        assert any(idx > put_ptr_idx for idx in anon_manifest_gets), "Post-commit anonymous readback must follow current.json PUT"

        # Verify lock pin & local catalog bundle completeness (with zero local Parquet payloads)
        loaded_cat = load_catalog_artifacts(cat_out)
        assert set(loaded_cat.artifacts) >= {
            "catalog.ddk.json",
            "catalog.lock.json",
            "catalog.report.json",
            "discovery.graph.jsonld",
            "discovery.dcat.json",
        }
        assert list(cat_out.rglob("*.parquet")) == []

        ptr_doc = json.loads(srv.objects["ddk/current.json"][0].decode("utf-8"))
        manifest_key = ptr_doc["release_manifest"]["remote_key"]
        manifest_doc = json.loads(srv.objects[manifest_key][0].decode("utf-8"))
        verify_remote_release_lock_pin(
            (cat_out / "catalog.lock.json").read_bytes(),
            manifest_doc,
        )

        # Verify Iceberg v2 snapshots were published & bound in lock without duplicating Parquet
        iceberg_keys = [k for k in puts if "/iceberg/" in k and k.endswith(".metadata.json")]
        assert len(iceberg_keys) == 2
        ice_meta_h = json.loads(srv.objects[iceberg_keys[0]][0].decode("utf-8"))
        assert ice_meta_h["format-version"] == 2
        assert ice_meta_h["snapshots"]

        # Verify DDK MCP mounts the remote catalog directory (downloaded JSON artifacts only, no local Parquet!)
        mcp_dir = tmp_path / "mcp_mounted"
        mcp_dir.mkdir()
        for fname in ("catalog.ddk.json", "catalog.lock.json", "catalog.report.json", "discovery.graph.jsonld", "discovery.dcat.json"):
            art_key = f"ddk/releases/{bundle.release_id}/catalog/{fname}"
            (mcp_dir / fname).write_bytes(srv.objects[art_key][0])

        mcp = CatalogMcpServer(mcp_dir, audience="public", allow_insecure_http=True)
        browse_res = mcp.call_tool("catalog_browse", {})
        assert len(browse_res["datasets"]) == 2
        read_res = mcp.call_tool(
            "catalog_read",
            {"dataset": "hearings", "columns": ["hearing_id", "title"], "filters": [{"column": "hearing_id", "op": "eq", "value": "H-102"}]},
        )
        assert read_res["returned"] == 1
        assert read_res["rows"] == [{"hearing_id": "H-102", "title": "Budget Review"}]

        rel_res = mcp.call_tool(
            "catalog_read",
            {"dataset": "witness-rows", "columns": ["witness_id", "witness_name"], "limit": 2},
        )
        assert rel_res["returned"] == 2


def test_e2e_generation_family_layout_cas_guardrails_and_viewer(tmp_path: Path) -> None:
    part0 = pa.table({"doc_id": ["D1", "D2"], "year": ["2025", "2025"], "title": ["Rule A", "Rule B"]})
    part1 = pa.table({"doc_id": ["D3"], "year": ["2026"], "title": ["Rule C"]})
    part1_v2 = pa.table({"doc_id": ["D3", "D4"], "year": ["2026", "2026"], "title": ["Rule C", "Rule D"]})
    pq0 = _parquet_bytes_and_stats(part0)
    pq1 = _parquet_bytes_and_stats(part1)
    pq1_v2 = _parquet_bytes_and_stats(part1_v2)

    contract = _odcs_contract(
        contract_id="urn:ext:contract:rules",
        table_name="rules",
        columns=[
            {"name": "doc_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "year", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    gen_hex_1 = "1" * 64
    gen_hex_2 = "2" * 64

    with _MockS3HttpServer(write_bearer_token="R2_TOK") as srv:
        k0 = f"generations/rules-core/{gen_hex_1}/rules-2025.parquet"
        k1 = f"generations/rules-core/{gen_hex_1}/rules-2026.parquet"
        k1_v2 = f"generations/rules-core/{gen_hex_2}/rules-2026.parquet"
        srv.seed(k0, pq0["bytes"])
        srv.seed(k1, pq1["bytes"])
        srv.seed(k1_v2, pq1_v2["bytes"])
        srv.clear_requests()

        adapter = CloudflareR2StorageAdapter(bucket="lake-bkt", public_base_url=srv.base_url, bearer_token="R2_TOK")
        dest = RemoteDestination(
            owned_prefix="s3://lake-bkt/catalog",
            properties={"public_base_url": srv.base_url},
            release_prefix="catalog/releases",
            pointer_key="catalog/current.json",
        )

        # Fail closed BEFORE advancing current.json when pre-commit anonymous GET fails
        bundle1 = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="rules",
                    contract=contract,
                    partition_keys=("year",),
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="rules",
                            remote_key=k0,
                            sha256=pq0["sha256"],
                            size=pq0["size"],
                            rows=pq0["rows"],
                            footer_sha256=pq0["footer_sha256"],
                            partition_values={"year": "2025"},
                            output_name="rules__2025",
                        ),
                        ExternalParquetObjectSpec(
                            table_name="rules",
                            remote_key=k1,
                            sha256=pq1["sha256"],
                            size=pq1["size"],
                            rows=pq1["rows"],
                            footer_sha256=pq1["footer_sha256"],
                            partition_values={"year": "2026"},
                            output_name="rules__2026",
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "gen1_cat",
            dataset="rules-lake",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        bad_contract = _odcs_contract(
            contract_id="urn:ext:contract:rules-bad",
            table_name="rules",
            columns=[
                {"name": "doc_id", "logicalType": "integer", "physicalType": "int64", "required": True},
                {"name": "year", "logicalType": "string", "physicalType": "string", "required": True},
                {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            ],
        )
        with pytest.raises(CatalogError) as parity_abort:
            build_external_generation_bundle(
                tables=[
                    ExternalTableSpec(
                        table_name="rules",
                        contract=bad_contract,
                        members=(
                            ExternalParquetObjectSpec(
                                table_name="rules",
                                remote_key=k0,
                                sha256=pq0["sha256"],
                                size=pq0["size"],
                                rows=pq0["rows"],
                            ),
                        ),
                    )
                ],
                destination=dest,
                output_dir=tmp_path / "bad_parity_cat",
                storage=adapter,
                allow_insecure_http=True,
            )
        assert parity_abort.value.code == "CATALOG-SCHEMA-PARITY"
        assert srv.put_keys() == []

        cat_key = f"catalog/releases/{bundle1.release_id}/catalog/catalog.ddk.json"
        srv.fail_anonymous_get_keys[cat_key] = 403
        with pytest.raises(CatalogError) as readback_exc:
            publish_and_verify_remote_publication(bundle1, storage=adapter, allow_insecure_http=True)
        assert readback_exc.value.code == "CATALOG-REMOTE-IO"
        assert "catalog/current.json" not in srv.objects

        # Clear injected failure and publish gen1 cleanly (catalog artifacts reuse identical content cleanly)
        srv.fail_anonymous_get_keys.clear()
        pub1 = publish_and_verify_remote_publication(bundle1, storage=adapter, allow_insecure_http=True)
        assert pub1["status"] == "committed"
        assert pub1["parquet_upload_count"] == 0
        assert not any(k.endswith(".parquet") for k in srv.put_keys())

        # CAS guardrails: expecting absent now MUST fail; wrong prior release_id MUST fail
        bundle2 = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="rules",
                    contract=contract,
                    partition_keys=("year",),
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="rules",
                            remote_key=k0,
                            sha256=pq0["sha256"],
                            size=pq0["size"],
                            rows=pq0["rows"],
                            partition_values={"year": "2025"},
                            output_name="rules__2025",
                        ),
                        ExternalParquetObjectSpec(
                            table_name="rules",
                            remote_key=k1_v2,
                            sha256=pq1_v2["sha256"],
                            size=pq1_v2["size"],
                            rows=pq1_v2["rows"],
                            partition_values={"year": "2026"},
                            output_name="rules__2026",
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "gen2_cat",
            dataset="rules-lake",
            storage=adapter,
            allow_insecure_http=True,
        )

        with pytest.raises(CatalogError) as cas_absent:
            publish_and_verify_remote_publication(bundle2, storage=adapter, expected_prior_release_id=None, allow_insecure_http=True)
        assert cas_absent.value.code == "CATALOG-REMOTE-CONFLICT"

        with pytest.raises(CatalogError) as cas_wrong:
            publish_and_verify_remote_publication(bundle2, storage=adapter, expected_prior_release_id="wrong-rel", allow_insecure_http=True)
        assert cas_wrong.value.code == "CATALOG-REMOTE-CONFLICT"

        # Simulate concurrent race right before pointer PUT
        raced = {"done": False}
        def _race_hook(server: _MockS3HttpServer, key: str, _body: bytes) -> None:
            if key == "catalog/current.json" and not raced["done"]:
                raced["done"] = True
                server.seed("catalog/current.json", json.dumps({"release_id": "concurrent-winner"}).encode("utf-8"), content_type="application/json")

        srv.before_put_hook = _race_hook
        with pytest.raises(CatalogError) as cas_race:
            publish_and_verify_remote_publication(bundle2, storage=adapter, expected_prior_release_id=bundle1.release_id, allow_insecure_http=True)
        assert cas_race.value.code == "CATALOG-REMOTE-CONFLICT"
        assert json.loads(srv.objects["catalog/current.json"][0].decode("utf-8"))["release_id"] == "concurrent-winner"

        # Reset pointer back to bundle1 and perform valid CAS upgrade to bundle2
        srv.before_put_hook = None
        srv.seed("catalog/current.json", bundle1.plan.pointer_bytes, content_type="application/json")
        pub2 = publish_and_verify_remote_publication(
            bundle2,
            storage=adapter,
            expected_prior_release_id=bundle1.release_id,
            allow_insecure_http=True,
        )
        assert pub2["status"] == "committed"
        assert json.loads(srv.objects["catalog/current.json"][0].decode("utf-8"))["release_id"] == bundle2.release_id

        # If viewer/node_modules + tsx exist in main checkout or worktree, verify DDK Viewer CloudflareEdgeCatalogService mounts the bundle directly!
        repo_root = Path(__file__).resolve().parents[1]
        viewer_dir = repo_root / "viewer"
        node_modules = viewer_dir / "node_modules"
        if not node_modules.exists():
            alt_nm = Path("/Users/mikewolfd/Work/data-design-kit/viewer/node_modules")
            if alt_nm.exists():
                node_modules = alt_nm
        tsx_bin = node_modules / ".bin" / "tsx"
        if tsx_bin.exists():
            import shutil

            viewer_mount = tmp_path / "viewer_mount"
            shutil.copytree(viewer_dir / "src", viewer_mount / "src")
            if (viewer_dir / "tsconfig.json").exists():
                shutil.copy2(viewer_dir / "tsconfig.json", viewer_mount / "tsconfig.json")
            os.symlink(node_modules, viewer_mount / "node_modules")
            check_script = viewer_mount / "verify_viewer_mount.mts"
            check_script.write_text(
                f"""
import assert from "node:assert/strict";
import {{ CloudflareEdgeCatalogService, CloudflareR2ObjectStore }} from "./src/server/cloudflare-platform.ts";
import {{ queryRemoteParquetShards }} from "./src/server/hyparquet-shards.ts";

const store = new CloudflareR2ObjectStore({{ publicBaseUrl: {json.dumps(srv.base_url)} }});
const service = new CloudflareEdgeCatalogService(store, [
  {{
    id: "rules-lake",
    prefix: {json.dumps(f"catalog/releases/{bundle2.release_id}/catalog")},
    lockSha256: {json.dumps(bundle2.lock_sha256)},
    audience: "public",
  }},
]);

const listed = await service.list();
assert.equal(listed.catalogs.length, 1);

const snap = await service.snapshot("rules-lake");
assert.equal(snap.identity.lockSha256, {json.dumps(bundle2.lock_sha256)});
assert.equal(snap.catalog.datasets.length, 1);
assert.equal(snap.catalog.datasets[0].alias, "rules");

const ds = snap.catalog.datasets[0];
const ver = snap.catalog.versions.find((v: any) => v.dataset === ds.alias || v.dataset === ds.id);
assert.ok(ver);
const rep = snap.catalog.representations.find((r: any) => r.version === ver.id);
assert.ok(rep);
const rel = snap.catalog.releases.find((r: any) => Array.isArray(r.members) && r.members.includes(ver.id));
assert.ok(rel);

const iceSnaps = (snap.lock as any)?.icebergSnapshots ?? [];
assert.equal(iceSnaps.length, 1);
assert.equal(iceSnaps[0].tableName, "rules");

const ptrBytes = await store.getBytes("catalog/current.json");
const ptrDoc = JSON.parse(new TextDecoder("utf-8").decode(ptrBytes));
const manBytes = await store.getBytes(ptrDoc.release_manifest.remote_key);
const manDoc = JSON.parse(new TextDecoder("utf-8").decode(manBytes));
const iceMetaKey = manDoc.iceberg_snapshots[0].remote_key;
assert.ok(typeof iceMetaKey === "string" && iceMetaKey.endsWith(".metadata.json"));
const iceMetaBytes = await store.getBytes(iceMetaKey);
const iceMeta = JSON.parse(new TextDecoder("utf-8").decode(iceMetaBytes));
assert.equal(iceMeta["format-version"], 2);
assert.ok(Array.isArray(iceMeta.snapshots) && iceMeta.snapshots.length >= 1);

const readRes = await queryRemoteParquetShards({{
  shards: (rep.members ?? []).map((m: any) => ({{
    url: m.path,
    byteSize: m.byteSize,
    sha256: m.sha256,
  }})),
  objectStore: store,
  allowInsecureHttp: true,
  columns: ["doc_id", "year", "title"],
  disclosedColumns: ["doc_id", "year", "title"],
  limit: 10,
  deadline: Date.now() + 15000,
}}) as any;
assert.equal(readRes.outcome, "complete", readRes.reason);
assert.equal(readRes.rows.length, 4);
assert.deepEqual(
  readRes.rows.map((r: any) => r.doc_id).sort(),
  ["D1", "D2", "D3", "D4"],
);
console.log("VIEWER_MOUNT_OK:" + snap.identity.lockSha256);
""",
                encoding="utf-8",
            )
            env = {**os.environ, "NODE_PATH": str(node_modules)}
            proc = subprocess.run([str(tsx_bin), str(check_script)], capture_output=True, text=True, env=env, timeout=30)
            assert proc.returncode == 0, f"Viewer mount failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
            assert f"VIEWER_MOUNT_OK:{bundle2.lock_sha256}" in proc.stdout


def test_cli_publish_external_e2e_and_local_storage(tmp_path: Path) -> None:
    tbl = pa.table({"id": ["A1", "A2"], "val": [10, 20]})
    pq_info = _parquet_bytes_and_stats(tbl)
    contract_path = tmp_path / "items.odcs.json"
    contract_path.write_text(
        json.dumps(
            _odcs_contract(
                contract_id="urn:cli:items",
                table_name="items",
                columns=[
                    {"name": "id", "logicalType": "string", "physicalType": "string", "required": True},
                    {"name": "val", "logicalType": "integer", "physicalType": "int64", "required": True},
                ],
            )
        ),
        encoding="utf-8",
    )

    with _MockS3HttpServer() as srv:
        key = "generations/items/deadbeef/items.parquet"
        srv.seed(key, pq_info["bytes"])
        srv.clear_requests()

        desc_path = tmp_path / "descriptor.json"
        desc_path.write_text(
            json.dumps(
                {
                    "dataset": "cli-items",
                    "tables": [
                        {
                            "table_name": "items",
                            "contract": str(contract_path),
                            "remote_key": key,
                            "sha256": pq_info["sha256"],
                            "footer_sha256": pq_info["footer_sha256"],
                            "size": pq_info["size"],
                            "rows": pq_info["rows"],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

        # Dry run via CLI
        dry_cmd = [
            sys.executable, "-m", "ddk", "publish-external", str(desc_path),
            "--output", str(tmp_path / "cli_out_dry"),
            "--owned-prefix", "s3://cli-bkt/ddk",
            "--public-base-url", srv.base_url,
            "--release-prefix", "ddk/releases",
            "--pointer-key", "ddk/current.json",
            "--expected-prior-release-id", "absent",
            "--dry-run",
            "--allow-insecure-http",
            "--format", "json",
        ]
        dry_proc = subprocess.run(dry_cmd, capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        assert dry_proc.returncode == 0, f"STDERR:{dry_proc.stderr}\nSTDOUT:{dry_proc.stdout}"
        dry_rep = json.loads(dry_proc.stdout)
        assert dry_rep["decision"] == "passed"
        assert dry_rep["metadata"]["publish_external"]["parquet_upload_count"] == 0
        assert srv.put_keys() == []

        # Publish via CLI
        pub_cmd = [
            sys.executable, "-m", "ddk", "publish-external", str(desc_path),
            "--output", str(tmp_path / "cli_out_pub"),
            "--bundle-dir", str(tmp_path / "cli_bundle"),
            "--owned-prefix", "s3://cli-bkt/ddk",
            "--public-base-url", srv.base_url,
            "--release-prefix", "ddk/releases",
            "--pointer-key", "ddk/current.json",
            "--expected-prior-release-id", "absent",
            "--publish",
            "--allow-insecure-http",
            "--format", "json",
        ]
        pub_proc = subprocess.run(pub_cmd, capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        assert pub_proc.returncode == 0, f"STDERR:{pub_proc.stderr}\nSTDOUT:{pub_proc.stdout}"
        pub_rep = json.loads(pub_proc.stdout)
        assert pub_rep["decision"] == "passed"
        assert pub_rep["metadata"]["publish_external"]["status"] == "committed"
        assert pub_rep["metadata"]["publish_external"]["parquet_upload_count"] == 0
        assert not any(k.endswith(".parquet") for k in srv.put_keys())

        # Re-running with --expected-prior-release-id absent MUST fail non-zero CAS conflict
        cas_fail = subprocess.run(pub_cmd, capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        assert cas_fail.returncode != 0
        cas_rep = json.loads(cas_fail.stdout)
        assert cas_rep["decision"] == "failed"

        # Offline LocalFilesystemStorageAdapter smoke test via --storage-root
        local_root = tmp_path / "local_s3"
        local_adapter = LocalFilesystemStorageAdapter(local_root)
        local_adapter.put_bytes(key, pq_info["bytes"])
        local_pub_cmd = [
            sys.executable, "-m", "ddk", "publish-external", str(desc_path),
            "--output", str(tmp_path / "local_cat"),
            "--owned-prefix", "s3://local-bkt/ddk",
            "--release-prefix", "ddk/releases",
            "--pointer-key", "ddk/current.json",
            "--storage-root", str(local_root),
            "--audience", "local",
            "--expected-prior-release-id", "absent",
            "--publish",
            "--format", "json",
        ]
        local_proc = subprocess.run(local_pub_cmd, capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        assert local_proc.returncode == 0, f"STDERR:{local_proc.stderr}\nSTDOUT:{local_proc.stdout}"
        assert (local_root / "ddk/current.json").is_file()
