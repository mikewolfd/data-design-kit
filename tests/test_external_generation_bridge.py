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

from decimal import Decimal
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.arrow_observation import MANAGED_SCHEMA_V3
from ddk.catalog_access import (
    DEFAULT_HTTP_USER_AGENT,
    CatalogError,
    _HttpRangeParquetFile,
    _resolve_representation_sources,
    serve_catalog_browse,
    serve_catalog_read,
)
from ddk.catalog_delivery import load_catalog_artifacts
from ddk.catalog_mcp import CatalogMcpServer
from ddk.documents import validate_document
from ddk.locks import verify_remote_release_lock_pin
from ddk.platform import CloudflareR2StorageAdapter, LocalFilesystemStorageAdapter
from ddk.publication import (
    ExpectedPointer,
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    LogicalTableMemberSpec,
    LogicalTableSpec,
    RemoteDestination,
    RemotePublisher,
    _build_anonymous_http_fetcher,
    _no_redirect_http_get,
    _validate_external_http_url,
    build_external_generation_bundle,
    build_remote_publication_plan,
    dry_run_remote_publication,
    normalize_external_generation_descriptor,
    odcs_to_iceberg_type,
    publish_and_verify_remote_publication,
    verify_http_consumer_readback,
    verify_parquet_schema_parity,
)
from ddk.serenedb import default_serenedb_http_transport


def _parquet_bytes_and_stats(table: pa.Table, **write_options: Any) -> dict[str, Any]:
    buf = io.BytesIO()
    pq.write_table(table, buf, **write_options)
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

    def __init__(self, *, write_bearer_token: str | None = None, require_user_agent: bool = False) -> None:
        self._lock = threading.RLock()
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.requests: list[dict[str, Any]] = []
        self.write_bearer_token = write_bearer_token
        self.require_user_agent = require_user_agent
        self.corrupt_anonymous_get_keys: set[str] = set()
        self.fail_anonymous_get_keys: dict[str, int] = {}
        self.fail_anonymous_head_keys: dict[str, int] = {}
        self.redirect_head_keys: dict[str, str] = {}
        self.override_head_content_length: dict[str, int] = {}
        self.override_head_etag: dict[str, str] = {}
        self.override_get_etag: dict[str, str] = {}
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
                        "user_agent": headers_lower.get("user-agent"),
                        "has_auth": "authorization" in headers_lower,
                        "if_match": headers_lower.get("if-match"),
                        "if_none_match": headers_lower.get("if-none-match"),
                        **(extra or {}),
                    })

            def _waf_allows_user_agent(self) -> bool:
                if not server_ref.require_user_agent:
                    return True
                ua = (self.headers.get("User-Agent") or "").strip()
                return bool(ua) and not ua.startswith("Python-urllib")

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
                has_auth = "authorization" in {k.lower() for k in self.headers.keys()}
                self._record("HEAD", key)
                if not self._waf_allows_user_agent():
                    self._send(403, b"error code: 1010")
                    return
                if not has_auth and key in server_ref.redirect_head_keys:
                    self._send(302, headers={"Location": server_ref.redirect_head_keys[key]})
                    return
                if not has_auth and key in server_ref.fail_anonymous_head_keys:
                    self._send(server_ref.fail_anonymous_head_keys[key])
                    return
                with server_ref._lock:
                    item = server_ref.objects.get(key)
                if item is None:
                    self._send(404)
                    return
                raw, ctype = item
                etag = server_ref.override_head_etag.get(key, f'"{hashlib.sha256(raw).hexdigest()}"')
                cl = server_ref.override_head_content_length.get(key, len(raw))
                self._send(200, headers={"ETag": etag, "Content-Type": ctype, "Content-Length": str(cl)})

            def do_GET(self) -> None:
                key = self._key()
                has_auth = "authorization" in {k.lower() for k in self.headers.keys()}
                self._record("GET", key)
                if not self._waf_allows_user_agent():
                    self._send(403, b"error code: 1010")
                    return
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
                etag = server_ref.override_get_etag.get(key, f'"{hashlib.sha256(raw).hexdigest()}"')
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
                if not self._waf_allows_user_agent():
                    self._send(403, b"error code: 1010")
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


def _parquet_keys(count: int) -> dict[str, Any]:
    # With no statistics or dictionary, changing a key leaves the exact footer intact.
    return _parquet_bytes_and_stats(
        pa.table({"key": [f"key{i:05d}" for i in range(count)]}), row_group_size=500,
        compression=None, use_dictionary=False, write_statistics=False,
    )


def _pin_test_bundle(tmp_path, srv, info, *tags, **kwargs):
    columns = [{"name": "key", "logicalType": "string", "physicalType": "string"}]
    if len(tags) > 1:
        columns.append({"name": "part", "logicalType": "string", "physicalType": "string"})
    contract = _odcs_contract(contract_id="urn:test:contract:keys", table_name="keys", columns=columns)
    return build_external_generation_bundle(
        tables=[ExternalTableSpec(
            table_name="keys", contract=contract, partition_keys=("part",) if len(tags) > 1 else (),
            members=tuple(
                ExternalParquetObjectSpec(
                    table_name="keys", remote_key=f"part-{i}.parquet", etag=tag,
                    partition_values={"part": str(i)} if len(tags) > 1 else {},
                    size=info["size"], rows=info["rows"], sha256=info["sha256"],
                    footer_sha256=info["footer_sha256"],
                )
                for i, tag in enumerate(tags)
            ),
        )],
        destination=RemoteDestination(
            owned_prefix="s3://pin-test/ddk", properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases", pointer_key="ddk/current.json",
        ),
        dataset="pin-test", output_dir=tmp_path / "catalog", allow_insecure_http=True, **kwargs,
    )


def test_pinned_range_rejects_consistent_replacement_under_original_lock(tmp_path):
    info = _parquet_keys(10000)
    key = "part-0.parquet"
    with _MockS3HttpServer() as srv:
        srv.seed(key, info["bytes"])
        srv.override_head_etag[key] = srv.override_get_etag[key] = '"revision-1"'
        bundle = _pin_test_bundle(tmp_path, srv, info, '"revision-1"')
        args = dict(expected_lock_sha256=bundle.lock_sha256, dataset="keys", limit=1)
        good = serve_catalog_read(bundle.catalog_dir, **args)
        assert good["rows"] == [{"key": "key00000"}]
        assert good["telemetry"]["bytesFetched"] < info["size"]

        srv.seed(key, info["bytes"].replace(b"key00000", b"OLD00000", 1))
        srv.override_head_etag[key] = srv.override_get_etag[key] = '"revision-2"'
        srv.clear_requests()
        refused = serve_catalog_read(bundle.catalog_dir, **args)
        assert refused["status"] == "incomplete" and refused["rows"] == [], refused
        assert "ETag" in refused["reason"]
        assert [r["method"] for r in srv.requests] == ["HEAD"]
        assert refused["telemetry"]["rangeRequests"] == 1
        assert refused["telemetry"]["bytesFetched"] == 0
        manifest = json.loads(bundle.plan.manifest_bytes)
        assert manifest["logical_tables"][0]["members"][0]["etag"] == '"revision-1"'
        with pytest.raises(CatalogError, match="ETag"):
            _pin_test_bundle(tmp_path / "changed", srv, info, '"revision-1"')


def test_pinned_member_readback_compares_the_published_version(tmp_path):
    info = _parquet_keys(50)
    key = "part-0.parquet"
    with _MockS3HttpServer() as srv:
        srv.seed(key, info["bytes"])
        srv.override_head_etag[key] = srv.override_get_etag[key] = '"original"'
        adapter = CloudflareR2StorageAdapter(bucket="pin-test", public_base_url=srv.base_url)
        bundle = _pin_test_bundle(tmp_path, srv, info, '"original"', storage=adapter)
        publish_and_verify_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        fetch = _build_anonymous_http_fetcher(srv.base_url, allow_insecure_http=True)
        srv.override_get_etag[key] = '"replaced"'
        with pytest.raises(CatalogError, match="ETag"):
            dry_run_remote_publication(
                bundle, storage=adapter, expected_prior_release_id=bundle.release_id, allow_insecure_http=True,
            )
        with pytest.raises(CatalogError, match="ETag"):
            verify_http_consumer_readback(fetch, bundle.destination, verify_member_bytes=True, allow_insecure_http=True)
        srv.override_head_etag[key] = '"replaced"'
        with pytest.raises(CatalogError, match="ETag"):
            verify_http_consumer_readback(
                fetch, bundle.destination, declared_schemas={"keys": bundle.tables[0].contract},
                schema_readback_mode="range", allow_insecure_http=True,
            )


def test_pinned_member_scratch_check_uses_verified_local_bytes(tmp_path):
    info = _parquet_keys(50)
    local = tmp_path / "part.parquet"
    local.write_bytes(info["bytes"])
    with _MockS3HttpServer() as srv:
        bundle = _pin_test_bundle(
            tmp_path, srv, info, '"published"', local_parquet_paths={"part-0.parquet": local},
        )
        result = dry_run_remote_publication(
            bundle, destination=bundle.destination, member_paths={"keys": local}, allow_insecure_http=True,
        )
        assert result["status"] == "dry_run_accepted"
        assert not srv.requests


def test_pinned_range_checks_footer_without_published_etag(tmp_path):
    info = _parquet_keys(10000)
    with _MockS3HttpServer() as srv:
        srv.seed("part-0.parquet", info["bytes"])
        bundle = _pin_test_bundle(
            tmp_path, srv, {**info, "footer_sha256": "0" * 64}, None, verify_schema_parity=False,
        )
        result = serve_catalog_read(
            bundle.catalog_dir, expected_lock_sha256=bundle.lock_sha256, dataset="keys", limit=1,
        )
        assert result["status"] == "incomplete" and result["rows"] == [], result
        assert "footer" in result["reason"]
        assert 0 < result["telemetry"]["bytesFetched"] < info["size"]


def test_pinned_range_checks_digest_when_cache_becomes_complete():
    info = _parquet_keys(10000)
    key = "part-0.parquet"
    with _MockS3HttpServer() as srv:
        srv.seed(key, info["bytes"].replace(b"key00000", b"OLD00000", 1))
        reader = _HttpRangeParquetFile(f"{srv.base_url}/{key}", expected_sha256=info["sha256"])
        with pytest.raises(CatalogError, match="SHA-256"):
            reader.read()
        assert reader.bytes_fetched == info["size"]
        assert reader.range_requests == 3
        with pytest.raises(CatalogError, match="SHA-256"):
            reader.read()


@pytest.mark.parametrize("via_storage", [False, True])
def test_pinned_bundle_rejects_changed_small_member_at_schema_check(tmp_path, via_storage):
    info = _parquet_keys(50)
    key = "part-0.parquet"
    with _MockS3HttpServer() as srv:
        srv.seed(key, info["bytes"].replace(b"key00000", b"OLD00000", 1))
        srv.override_head_etag[key] = srv.override_get_etag[key] = '"revision-1"'
        storage = CloudflareR2StorageAdapter(bucket="pin-test", public_base_url=srv.base_url) if via_storage else None
        with pytest.raises(CatalogError, match="SHA-256"):
            _pin_test_bundle(tmp_path, srv, info, '"revision-1"', storage=storage)


def test_pinned_member_versions_and_shared_request_budget(tmp_path):
    info = _parquet_keys(50)
    with _MockS3HttpServer() as srv:
        for i in range(2):
            key = f"part-{i}.parquet"
            srv.seed(key, info["bytes"])
            srv.override_head_etag[key] = srv.override_get_etag[key] = f'"tag-{i}"'
        bundle = _pin_test_bundle(tmp_path, srv, info, "tag-0", '"tag-1"')
        args = dict(expected_lock_sha256=bundle.lock_sha256, dataset="keys", limit=100)
        assert serve_catalog_read(bundle.catalog_dir, **args)["returned"] == 100
        for cap in (2, 0, 1, 3):
            srv.clear_requests()
            result = serve_catalog_read(bundle.catalog_dir, max_requests=cap, **args)
            assert result["status"] == "incomplete" and result["rows"] == []
            assert len(srv.requests) == result["telemetry"]["rangeRequests"] == cap
            assert result["telemetry"]["bytesFetched"] == (cap // 2) * info["size"]
            assert result["telemetry"]["shardsRead"] == cap // 2
        result = serve_catalog_read(bundle.catalog_dir, max_bytes_fetched=2 * info["size"] - 1, **args)
        assert result["status"] == "incomplete" and result["rows"] == []
        assert result["telemetry"]["bytesFetched"] == info["size"]
        # Identical bytes, only the second member's opaque version changed.
        srv.override_head_etag["part-1.parquet"] = srv.override_get_etag["part-1.parquet"] = '"tag-2"'
        result = serve_catalog_read(bundle.catalog_dir, **args)
        assert result["status"] == "incomplete" and result["rows"] == []
        assert "ETag" in result["reason"]
        assert result["telemetry"]["rangeRequests"] == 3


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

        # If viewer/node_modules + tsx exist, verify DDK Viewer CloudflareEdgeCatalogService mounts the bundle directly!
        repo_root = Path(__file__).resolve().parents[1]
        viewer_dir = repo_root / "viewer"
        node_modules = viewer_dir / "node_modules"
        tsx_bin = node_modules / ".bin" / "tsx"
        if tsx_bin.exists():
            import shutil

            viewer_mount = tmp_path / "viewer_mount"
            viewer_mount.mkdir()
            for directory in ("src", "style-guide", "search-server"):
                os.symlink(viewer_dir / directory, viewer_mount / directory, target_is_directory=True)
            profile = Path("deploy/spicygov/federation.json")
            (tmp_path / profile.parent).mkdir(parents=True, exist_ok=True)
            shutil.copy2(repo_root / profile, tmp_path / profile)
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


def test_p1_1_external_plan_and_remote_publisher_refuse_parquet_uploads(tmp_path: Path) -> None:
    tbl = pa.table({"id": ["A"]})
    pq_info = _parquet_bytes_and_stats(tbl)
    contract = _odcs_contract(
        contract_id="urn:p1:ext",
        table_name="ext",
        columns=[{"name": "id", "logicalType": "string", "physicalType": "string", "required": True}],
    )
    local_root = tmp_path / "p1_store"
    local_storage = LocalFilesystemStorageAdapter(local_root)
    local_storage.put_bytes("ext/part.parquet", pq_info["bytes"])
    dest = RemoteDestination(
        owned_prefix="s3://bkt/ddk",
        release_prefix="ddk/releases",
        pointer_key="ddk/current.json",
        properties={"public_base_url": "https://cdn.example.org"},
    )
    base_bundle = build_external_generation_bundle(
        tables=[ExternalTableSpec(table_name="ext", contract=contract, members=(
            ExternalParquetObjectSpec(table_name="ext", remote_key="ext/part.parquet", sha256=pq_info["sha256"], size=pq_info["size"], rows=pq_info["rows"]),
        ))],
        destination=dest,
        output_dir=tmp_path / "cat",
        storage=local_storage,
    )
    frozen = base_bundle.catalog_release

    dest = RemoteDestination(
        owned_prefix="s3://bkt/ddk",
        properties={"public_base_url": "https://cdn.example.org"},
    )
    # external_url WITHOUT preserve_remote_key=True must STILL register in external_member_keys & refuse RemotePublisher
    plan = build_remote_publication_plan(
        job_inputs={
            "dataset": "p1-ds",
            "operation": "op-1",
            "expected_epoch": 1,
            "expected_selection_revision": 1,
            "job_request_digest": "a" * 64,
            "policy_id": "urn:p1:policy",
            "candidate": {"manifest": {"digest": "a" * 64}},
            "accepted_qualification": {"status": "passed"},
            "completed_outputs": {"ext": {"sha256": "b" * 64, "size": 100, "rows": 2, "completion": {"digest": "c" * 64}}},
        },
        catalog_release=frozen,
        logical_tables=[
            LogicalTableSpec(
                table_name="ext",
                members=(
                    LogicalTableMemberSpec(
                        output_name="ext",
                        remote_rel_key="ext/part.parquet",
                        external_url="https://cdn.example.org/ext/part.parquet",
                        preserve_remote_key=False,
                    ),
                ),
            )
        ],
        destination=dest,
        operation="op-1",
        expected_pointer=ExpectedPointer.absent(),
    )
    assert plan.external_member_keys == (f"releases/{plan.release_id}/ext/part.parquet",)
    assert plan.publish_command["logical_tables"][0]["members"][0]["external"] is True
    assert "object" not in plan.publish_command["logical_tables"][0]["members"][0]

    class _NoCallAdapter:
        def remote_publication(self, *args: Any, **kwargs: Any) -> Any:
            raise AssertionError("RemotePublisher must refuse external plans before invoking native adapter")

    publisher = RemotePublisher(_NoCallAdapter(), tmp_path)
    with pytest.raises(CatalogError) as exc1:
        publisher.publish(plan)
    assert exc1.value.code == "CATALOG-EXTERNAL-PUBLISHER"

    with pytest.raises(CatalogError) as exc2:
        publish_and_verify_remote_publication(plan, publisher=publisher, anonymous_fetch=lambda _k: (b"", None))
    assert exc2.value.code == "CATALOG-EXTERNAL-PUBLISHER"


def test_p1_2_expected_pointer_and_prior_release_cas_both_enforced(tmp_path: Path) -> None:
    tbl1 = pa.table({"id": ["1"], "v": [10]})
    tbl2 = pa.table({"id": ["1", "2"], "v": [10, 20]})
    pq1 = _parquet_bytes_and_stats(tbl1)
    pq2 = _parquet_bytes_and_stats(tbl2)
    contract = _odcs_contract(
        contract_id="urn:p12:items",
        table_name="items",
        columns=[
            {"name": "id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "v", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )

    with _MockS3HttpServer() as srv:
        k1 = "generations/items/aaa/items.parquet"
        k2 = "generations/items/bbb/items.parquet"
        srv.seed(k1, pq1["bytes"])
        srv.seed(k2, pq2["bytes"])
        adapter = CloudflareR2StorageAdapter(bucket="cas-bkt", public_base_url=srv.base_url)
        dest = RemoteDestination(
            owned_prefix="s3://cas-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )

        b1 = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="items", contract=contract, members=(
                ExternalParquetObjectSpec(table_name="items", remote_key=k1, sha256=pq1["sha256"], size=pq1["size"], rows=pq1["rows"]),
            ))],
            destination=dest,
            output_dir=tmp_path / "b1",
            dataset="cas-ds",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        publish_and_verify_remote_publication(b1, storage=adapter, allow_insecure_http=True)

        # Building b2 with expected_prior_release_id=b1.release_id resolves and freezes ExpectedPointer.present(...)
        b2 = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="items", contract=contract, members=(
                ExternalParquetObjectSpec(table_name="items", remote_key=k2, sha256=pq2["sha256"], size=pq2["size"], rows=pq2["rows"]),
            ))],
            destination=dest,
            output_dir=tmp_path / "b2",
            dataset="cas-ds",
            expected_prior_release_id=b1.release_id,
            storage=adapter,
            allow_insecure_http=True,
        )
        assert b2.plan.publish_command["expected_pointer"]["kind"] == "present"

        # Passing an explicit ExpectedPointer with a WRONG ETag alongside matching expected_prior_release_id MUST NOT ignore ExpectedPointer!
        b2_wrong_etag = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="items", contract=contract, members=(
                ExternalParquetObjectSpec(table_name="items", remote_key=k2, sha256=pq2["sha256"], size=pq2["size"], rows=pq2["rows"]),
            ))],
            destination=dest,
            output_dir=tmp_path / "b2_bad_ptr",
            dataset="cas-ds",
            expected_pointer=ExpectedPointer.present('"wrong-etag"', b1.plan.pointer_sha256, b1.plan.pointer_size),
            expected_prior_release_id=b1.release_id,
            storage=adapter,
            allow_insecure_http=True,
        )
        with pytest.raises(CatalogError) as exc_dry:
            dry_run_remote_publication(b2_wrong_etag, storage=adapter, expected_prior_release_id=b1.release_id, allow_insecure_http=True)
        assert exc_dry.value.code == "CATALOG-REMOTE-CONFLICT"

        with pytest.raises(CatalogError) as exc_pub:
            publish_and_verify_remote_publication(b2_wrong_etag, storage=adapter, expected_prior_release_id=b1.release_id, allow_insecure_http=True)
        assert exc_pub.value.code == "CATALOG-REMOTE-CONFLICT"

        # Contradictory preconditions raise CATALOG-REMOTE-CONFLICT
        with pytest.raises(CatalogError) as exc_conflict:
            build_external_generation_bundle(
                tables=[ExternalTableSpec(table_name="items", contract=contract, members=(
                    ExternalParquetObjectSpec(table_name="items", remote_key=k2, sha256=pq2["sha256"], size=pq2["size"], rows=pq2["rows"]),
                ))],
                destination=dest,
                output_dir=tmp_path / "b2_conflict",
                expected_pointer=ExpectedPointer.absent(),
                expected_prior_release_id=b1.release_id,
                storage=adapter,
                allow_insecure_http=True,
            )
        assert exc_conflict.value.code == "CATALOG-REMOTE-CONFLICT"

        # Matching both ExpectedPointer and expected_prior_release_id succeeds cleanly
        pub2 = publish_and_verify_remote_publication(b2, storage=adapter, allow_insecure_http=True)
        assert pub2["status"] == "committed"


def test_p1_3_ssrf_cross_origin_traversal_and_no_redirect_guards(tmp_path: Path) -> None:
    # _validate_external_http_url SSRF & scheme/query/fragment enforcement
    for bad_url in (
        "http://169.254.169.254/latest/meta-data",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/data.parquet",
        "https://172.16.0.1/data.parquet",
        "https://192.168.1.10/data.parquet",
        "https://224.0.0.1/data.parquet",
        "https://0.0.0.0/data.parquet",
        "https://user:pass@cdn.example.org/data.parquet",
        "https://cdn.example.org/data.parquet#frag",
        "https://cdn.example.org/base?token=leak",
        "http://cdn.example.org/data.parquet",
        "https://127.0.0.1/data.parquet",
    ):
        with pytest.raises(CatalogError) as exc:
            _validate_external_http_url(bad_url, allow_insecure_http=False)
        assert exc.value.code in {"CATALOG-REMOTE-URL", "CATALOG-PUBLICATION"}, bad_url

    # Private/link-local remain forbidden EVEN when allow_insecure_http=True
    for always_bad in ("http://169.254.169.254/meta", "http://10.0.0.1/x", "http://192.168.1.1/x"):
        with pytest.raises(CatalogError) as exc:
            _validate_external_http_url(always_bad, allow_insecure_http=True)
        assert exc.value.code == "CATALOG-REMOTE-URL", always_bad

    # Redirect refusal on _build_anonymous_http_fetcher
    class _RedirectHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            self.send_response(302)
            self.send_header("Location", "https://evil.example.org/pwned")
            self.send_header("Content-Length", "0")
            self.end_headers()

    class _RedirServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    redir_srv = _RedirServer(("127.0.0.1", 0), _RedirectHandler)
    t = threading.Thread(target=redir_srv.serve_forever, daemon=True)
    t.start()
    try:
        fetcher = _build_anonymous_http_fetcher(f"http://127.0.0.1:{redir_srv.server_address[1]}", allow_insecure_http=True)
        with pytest.raises(CatalogError) as redir_exc:
            fetcher("ddk/current.json")
        assert redir_exc.value.code == "CATALOG-REMOTE-REDIRECT"
    finally:
        redir_srv.shutdown()
        redir_srv.server_close()

    # Cross-origin & traversal rejection in catalog_access._resolve_representation_sources
    valid_pq = _parquet_bytes_and_stats(pa.table({"id": ["x"]}))
    base_contract = _odcs_contract(contract_id="urn:p13:items", table_name="items", columns=[{"name": "id", "logicalType": "string", "physicalType": "string", "required": True}])
    fake_store = LocalFilesystemStorageAdapter(tmp_path / "p13_store")
    fake_store.put_bytes("base/p.parquet", valid_pq["bytes"])
    fake_bundle = build_external_generation_bundle(
        tables=[ExternalTableSpec(table_name="items", contract=base_contract, members=(
            ExternalParquetObjectSpec(table_name="items", remote_key="base/p.parquet", url="https://cdn.example.org/base/p.parquet", sha256=valid_pq["sha256"], size=valid_pq["size"], rows=1),
        ))],
        destination=RemoteDestination(owned_prefix="s3://p13/ddk", release_prefix="ddk/releases", pointer_key="ddk/current.json", properties={"public_base_url": "https://cdn.example.org"}),
        output_dir=tmp_path / "p13_cat",
        storage=fake_store,
    )

    class _FakeCaptured:
        def __init__(self, location: str, member_paths: list[str]) -> None:
            from copy import deepcopy

            self.catalog = deepcopy(fake_bundle.catalog_release.catalog)
            rep = self.catalog["representations"][0]
            rep["location"] = location
            rep["members"] = [{"path": p, "sha256": "a" * 64, "byteSize": 100} for p in member_paths]

    for bad_member in (
        "https://other-origin.example.org/evil.parquet",
        "../secret.parquet",
        "sub/part.parquet?x=1",
        "sub/part.parquet#frag",
    ):
        with pytest.raises(CatalogError) as cat_exc:
            _resolve_representation_sources(tmp_path, _FakeCaptured("https://cdn.example.org/base", [bad_member]), "items", None, None)
        assert cat_exc.value.code == "CATALOG-REMOTE-URL", bad_member


def test_p2_1_public_readback_fail_closed_cross_base_url_and_cli_value_error(tmp_path: Path) -> None:
    tbl = pa.table({"id": ["X1"], "n": [7]})
    pq_info = _parquet_bytes_and_stats(tbl)
    contract = _odcs_contract(
        contract_id="urn:p21:t",
        table_name="t",
        columns=[
            {"name": "id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "n", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )

    # 1. Public audience without public_base_url or anonymous_fetch MUST fail closed
    local_root = tmp_path / "pub_fail_closed"
    local_storage = LocalFilesystemStorageAdapter(local_root)
    local_storage.put_bytes("generations/t/abc/t.parquet", pq_info["bytes"])
    no_pub_dest = RemoteDestination(owned_prefix="s3://bkt/ddk", release_prefix="ddk/releases", pointer_key="ddk/current.json")
    b_no_pub = build_external_generation_bundle(
        tables=[ExternalTableSpec(table_name="t", contract=contract, members=(
            ExternalParquetObjectSpec(
                table_name="t",
                remote_key="generations/t/abc/t.parquet",
                url="https://cdn.example.org/generations/t/abc/t.parquet",
                sha256=pq_info["sha256"],
                size=pq_info["size"],
                rows=pq_info["rows"],
            ),
        ))],
        destination=no_pub_dest,
        output_dir=tmp_path / "out_no_pub",
        audience="public",
        synthesize_iceberg=False,
        storage=local_storage,
    )
    with pytest.raises(CatalogError) as no_pub_exc:
        publish_and_verify_remote_publication(b_no_pub, storage=local_storage)
    assert no_pub_exc.value.code == "CATALOG-PUBLICATION"
    assert not (local_root / "ddk/current.json").exists()

    # 2. Cross-base member URL on a DIFFERENT server from public_base_url verifies via member['url'] cleanly
    with _MockS3HttpServer() as cat_srv, _MockS3HttpServer() as pq_srv:
        parquet_key = "external-bucket/generations/t/t.parquet"
        pq_srv.seed(parquet_key, pq_info["bytes"])
        member_url = f"{pq_srv.base_url}/{parquet_key}"

        cat_adapter = CloudflareR2StorageAdapter(bucket="cat-bkt", public_base_url=cat_srv.base_url)
        pq_adapter = CloudflareR2StorageAdapter(bucket="pq-bkt", public_base_url=pq_srv.base_url)
        # Seed head visibility on cat_adapter only via custom wrapper or same key? Notice member['remote_key'] is checked via storage.head_object;
        # use dual-routed storage or seed Parquet in both HEAD & GET? Even cleaner: test verifies anonymous HTTP readback hits pq_srv ONLY!
        cat_srv.seed(parquet_key, pq_info["bytes"])
        dest_cross = RemoteDestination(
            owned_prefix="s3://cat-bkt/ddk",
            properties={"public_base_url": cat_srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        b_cross = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="t", contract=contract, members=(
                ExternalParquetObjectSpec(
                    table_name="t",
                    remote_key=parquet_key,
                    url=member_url,
                    sha256=pq_info["sha256"],
                    size=pq_info["size"],
                    rows=pq_info["rows"],
                    allow_insecure_http=True,
                ),
            ))],
            destination=dest_cross,
            output_dir=tmp_path / "out_cross",
            storage=pq_adapter,
            allow_insecure_http=True,
        )
        cat_srv.clear_requests()
        pq_srv.clear_requests()
        pub_cross = publish_and_verify_remote_publication(b_cross, storage=cat_adapter, allow_insecure_http=True)
        assert pub_cross["status"] == "committed"
        assert all(
            r["range"] is not None
            for r in cat_srv.requests
            if r["method"] == "GET" and r["key"] == parquet_key
        )
        cat_srv.clear_requests()
        pq_srv.clear_requests()
        direct_rb = verify_http_consumer_readback(
            _build_anonymous_http_fetcher(cat_srv.base_url, allow_insecure_http=True),
            b_cross.plan.publish_command["destination"],
            expected_release_id=b_cross.release_id,
            expected_lock_sha256=b_cross.lock_sha256,
            allow_insecure_http=True,
        )
        assert direct_rb["verified_members"][0]["sha256"] == pq_info["sha256"]
        assert direct_rb["verified_members"][0]["verification"] == "head"
        # Default verify_member_bytes=False sends anonymous HEAD directly to pq_srv (member['url']), 0 full GETs, 0 requests to cat_srv!
        assert any(r["method"] == "HEAD" and not r["has_auth"] and r["key"] == parquet_key for r in pq_srv.requests)
        assert not any(r["method"] == "GET" and r["range"] is None and r["key"] == parquet_key for r in pq_srv.requests)
        assert not any(r["key"] == parquet_key for r in cat_srv.requests)

        # Explicit verify_member_bytes=True still issues full anonymous GET directly to pq_srv (member['url']), NOT cat_srv!
        cat_srv.clear_requests()
        pq_srv.clear_requests()
        direct_rb_full = verify_http_consumer_readback(
            _build_anonymous_http_fetcher(cat_srv.base_url, allow_insecure_http=True),
            b_cross.plan.publish_command["destination"],
            expected_release_id=b_cross.release_id,
            expected_lock_sha256=b_cross.lock_sha256,
            verify_member_bytes=True,
            allow_insecure_http=True,
        )
        assert direct_rb_full["verified_members"][0]["sha256"] == pq_info["sha256"]
        assert any(r["method"] == "GET" and r["range"] is None and not r["has_auth"] and r["key"] == parquet_key for r in pq_srv.requests)
        assert not any(r["key"] == parquet_key for r in cat_srv.requests)

        # 3. CLI surfaces ValueError readback integrity failure cleanly as failed JSON report with DDK-PUBLICATION-001
        cat_srv.objects.pop("ddk/current.json", None)
        pq_srv.corrupt_anonymous_get_keys = {parquet_key}
        c_file = tmp_path / "c.odcs.json"
        c_file.write_text(json.dumps(contract), encoding="utf-8")
        d_file = tmp_path / "d.json"
        d_file.write_text(
            json.dumps({
                "dataset": "external-catalog",
                "tables": [{
                    "table_name": "t",
                    "contract": str(c_file),
                    "remote_key": parquet_key,
                    "url": member_url,
                    "sha256": pq_info["sha256"],
                    "size": pq_info["size"],
                    "rows": pq_info["rows"],
                }],
            }),
            encoding="utf-8",
        )
        cli_fail = subprocess.run(
            [
                sys.executable, "-m", "ddk", "publish-external", str(d_file),
                "--output", str(tmp_path / "cli_corrupt_out"),
                "--owned-prefix", "s3://cat-bkt/ddk",
                "--public-base-url", cat_srv.base_url,
                "--release-prefix", "ddk/releases",
                "--pointer-key", "ddk/current.json",
                "--expected-prior-release-id", "absent",
                "--publish",
                "--verify-member-bytes",
                "--allow-insecure-http",
                "--format", "json",
            ],
            capture_output=True,
            text=True,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )
        assert cli_fail.returncode != 0
        assert not cli_fail.stderr
        fail_rep = json.loads(cli_fail.stdout)
        assert fail_rep["decision"] == "failed"
        assert fail_rep["checks"][0]["diagnostics"][0]["code"] == "DDK-PUBLICATION-001"


def test_p2_2_managed_schema_v3_iceberg_types_and_missing_sha256(tmp_path: Path) -> None:
    # Direct odcs_to_iceberg_type checks
    assert odcs_to_iceberg_type({"logicalType": "integer", "physicalType": "int32"}, default_integer="long") == "int"
    assert odcs_to_iceberg_type({"logicalType": "integer", "logicalTypeOptions": {"format": "i32"}}, default_integer="long") == "int"
    assert odcs_to_iceberg_type({"logicalType": "integer", "physicalType": "int64"}, default_integer="int") == "long"
    assert odcs_to_iceberg_type({"logicalType": "integer"}, default_integer="long") == "long"
    assert odcs_to_iceberg_type({"logicalType": "string", "physicalType": "binary", "logicalTypeOptions": {"format": "binary"}}) == "binary"
    assert odcs_to_iceberg_type({"logicalType": "binary"}) == "binary"
    assert odcs_to_iceberg_type({"logicalType": "number", "physicalType": "decimal128(12,4)"}) == "decimal(12, 4)"
    assert odcs_to_iceberg_type({"logicalType": "array", "items": {"logicalType": "integer", "physicalType": "int32", "required": True}}) == {
        "type": "list",
        "element-id": 101,
        "element-required": True,
        "element": "int",
    }
    struct_t = odcs_to_iceberg_type({
        "logicalType": "object",
        "properties": [{"name": "k", "logicalType": "string", "required": True}],
    })
    assert isinstance(struct_t, dict) and struct_t["type"] == "struct" and struct_t["fields"][0]["name"] == "k"

    # Missing sha256 in descriptor raises CatalogError, not raw KeyError
    with pytest.raises(CatalogError) as missing_sha_exc:
        normalize_external_generation_descriptor({
            "tables": [{
                "table_name": "t",
                "contract": _odcs_contract(contract_id="urn:m:t", table_name="t", columns=[{"name": "a", "logicalType": "string"}]),
                "remote_key": "releases/r1/t.parquet",
                "size": 100,
                "rows": 1,
            }]
        })
    assert missing_sha_exc.value.code == "CATALOG-PUBLICATION"

    # End-to-end MANAGED_SCHEMA_V3 parity + Iceberg v2 decimal/binary/i32/list/struct synthesis
    rich_tbl = pa.table({
        "id": pa.array([1, 2], type=pa.int32()),
        "amount": pa.array([Decimal("12.34"), Decimal("56.78")], type=pa.decimal128(10, 2)),
        "ratio": pa.array([0.25, 0.75], type=pa.float64()),
        "payload": pa.array([b"ab", b"cd"], type=pa.binary()),
        "tags": pa.array([["x"], ["y"]], type=pa.list_(pa.string())),
    })
    rich_pq = _parquet_bytes_and_stats(rich_tbl)
    rich_contract = _odcs_contract(
        contract_id="urn:p22:rich",
        table_name="rich",
        columns=[
            {"name": "id", "logicalType": "integer", "logicalTypeOptions": {"format": "i32"}, "required": True},
            {"name": "amount", "logicalType": "number", "physicalType": "decimal128(10,2)", "required": True},
            {"name": "ratio", "logicalType": "number", "logicalTypeOptions": {"format": "f64"}, "required": True},
            {"name": "payload", "logicalType": "string", "physicalType": "binary", "logicalTypeOptions": {"format": "binary"}, "required": True},
            {"name": "tags", "logicalType": "array", "items": {"logicalType": "string", "required": False}, "required": True},
        ],
    )
    pq_path = tmp_path / "rich.parquet"
    pq_path.write_bytes(rich_pq["bytes"])

    parity = verify_parquet_schema_parity(pq_path, rich_contract, table_name="rich", profile=MANAGED_SCHEMA_V3)
    assert parity["status"] == "passed"
    assert parity["profile"] == MANAGED_SCHEMA_V3

    # Also auto-selects MANAGED_SCHEMA_V3 when profile=None on v3 contract
    parity_auto = verify_parquet_schema_parity(pq_path, rich_contract, table_name="rich")
    assert parity_auto["status"] == "passed"
    assert parity_auto["profile"] == MANAGED_SCHEMA_V3

    local_root = tmp_path / "v3_store"
    local_storage = LocalFilesystemStorageAdapter(local_root)
    local_storage.put_bytes("releases/r1/rich.parquet", rich_pq["bytes"])
    dest = RemoteDestination(owned_prefix="s3://v3-bkt/ddk", release_prefix="ddk/releases", pointer_key="ddk/current.json")
    bundle = build_external_generation_bundle(
        tables=[ExternalTableSpec(
            table_name="rich",
            contract=rich_contract,
            schema_profile=MANAGED_SCHEMA_V3,
            members=(ExternalParquetObjectSpec(table_name="rich", remote_key="releases/r1/rich.parquet", sha256=rich_pq["sha256"], size=rich_pq["size"], rows=rich_pq["rows"]),),
        )],
        destination=dest,
        output_dir=tmp_path / "v3_cat",
        audience="local",
        storage=local_storage,
    )
    ice_doc = json.loads(bundle.iceberg_snapshots[0].metadata_bytes.decode("utf-8"))
    by_name = {f["name"]: f["type"] for f in ice_doc["schemas"][0]["fields"]}
    assert by_name["id"] == "int"
    assert by_name["amount"] == "decimal(10, 2)"
    assert by_name["ratio"] == "double"
    assert by_name["payload"] == "binary"
    assert isinstance(by_name["tags"], dict) and by_name["tags"]["type"] == "list" and by_name["tags"]["element"] == "string"
    assert ice_doc["last-column-id"] == 6


def test_parity_v3_temporal_detection_and_opt_in_arrow_normalization(tmp_path: Path) -> None:
    from datetime import date, datetime, timezone

    # 1. Temporal-only v3 contract (date yyyy-MM-dd + timestamp timezone=True, no numeric/binary v3 hints)
    temporal_contract = _odcs_contract(
        contract_id="urn:p3:temporal",
        table_name="events",
        columns=[
            {"name": "id", "logicalType": "string", "required": True},
            {"name": "active", "logicalType": "boolean", "required": True},
            {"name": "event_date", "logicalType": "date", "logicalTypeOptions": {"format": "yyyy-MM-dd"}, "required": True},
            {
                "name": "created_at",
                "logicalType": "timestamp",
                "logicalTypeOptions": {
                    "format": "yyyy-MM-dd'T'HH:mm:ss.SSSSSSXXX",
                    "timezone": True,
                    "defaultTimezone": "UTC",
                },
                "required": True,
            },
            {"name": "tags", "logicalType": "array", "items": {"logicalType": "string", "required": False}, "required": True},
        ],
    )

    # Real external PyArrow/DataFusion Parquet: reordered root cols, dictionary<int8, string>, tz="+00:00", list child "item"
    ext_tbl = pa.table({
        "tags": pa.array([["a", "b"], ["c"]], type=pa.list_(pa.string())),
        "created_at": pa.array([datetime(2026, 11, 27, 12, 0, tzinfo=timezone.utc), datetime(2026, 11, 27, 13, 0, tzinfo=timezone.utc)], type=pa.timestamp("us", tz="+00:00")),
        "id": pa.array(["E1", "E2"], type=pa.dictionary(pa.int8(), pa.string())),
        "event_date": pa.array([date(2026, 11, 27), date(2026, 11, 28)], type=pa.date32()),
        "active": pa.array([True, False], type=pa.bool_()),
    })
    ext_pq = _parquet_bytes_and_stats(ext_tbl)
    ext_path = tmp_path / "events.parquet"
    ext_path.write_bytes(ext_pq["bytes"])

    # Strict defaults MUST reject dictionary, '+00:00', 'item', and column order
    with pytest.raises(CatalogError) as strict_exc:
        verify_parquet_schema_parity(ext_path, temporal_contract, table_name="events")
    assert strict_exc.value.code == "CATALOG-SCHEMA-PARITY"

    # Reject if only column order is relaxed (encodings still strict)
    with pytest.raises(CatalogError):
        verify_parquet_schema_parity(ext_path, temporal_contract, table_name="events", check_column_order=False)

    # Reject if only encodings are normalized (column order still strict)
    with pytest.raises(CatalogError):
        verify_parquet_schema_parity(ext_path, temporal_contract, table_name="events", normalize_arrow_encodings=True)

    # Both opt-ins enabled PASS cleanly and auto-select MANAGED_SCHEMA_V3
    ok = verify_parquet_schema_parity(
        ext_path,
        temporal_contract,
        table_name="events",
        expected_size=ext_pq["size"],
        expected_footer_sha256=ext_pq["footer_sha256"],
        normalize_arrow_encodings=True,
        check_column_order=False,
    )
    assert ok["status"] == "passed"
    assert ok["profile"] == MANAGED_SCHEMA_V3

    # Also verifies nested struct containing dictionary + '+00:00' + 'item' list recursively
    nested_contract = _odcs_contract(
        contract_id="urn:p3:nested",
        table_name="nested",
        columns=[
            {
                "name": "meta",
                "logicalType": "object",
                "properties": [
                    {"name": "source", "logicalType": "string", "required": False},
                    {
                        "name": "ts",
                        "logicalType": "timestamp",
                        "logicalTypeOptions": {
                            "format": "yyyy-MM-dd'T'HH:mm:ss.SSSSSSXXX",
                            "timezone": True,
                            "defaultTimezone": "UTC",
                        },
                        "required": False,
                    },
                    {"name": "labels", "logicalType": "array", "items": {"logicalType": "string", "required": False}, "required": False},
                ],
                "required": False,
            }
        ],
    )
    nested_schema = pa.schema([
        pa.field(
            "meta",
            pa.struct([
                pa.field("source", pa.dictionary(pa.int8(), pa.string())),
                pa.field("ts", pa.timestamp("us", tz="+00:00")),
                pa.field("labels", pa.list_(pa.string())),
            ]),
        )
    ])
    nested_ok = verify_parquet_schema_parity(
        nested_schema,
        nested_contract,
        table_name="nested",
        normalize_arrow_encodings=True,
    )
    assert nested_ok["status"] == "passed"

    # Negative checks with opt-ins enabled: real semantic mismatches MUST STILL FAIL
    # a) Wrong footer SHA-256 fails BEFORE normalization
    with pytest.raises(CatalogError) as bad_footer:
        verify_parquet_schema_parity(
            ext_path,
            temporal_contract,
            table_name="events",
            expected_footer_sha256="f" * 64,
            normalize_arrow_encodings=True,
            check_column_order=False,
        )
    assert bad_footer.value.code == "CATALOG-SCHEMA-PARITY"

    # b) Wrong list element type (list<int64> with child 'item' vs ODCS list<string>)
    bad_list_schema = pa.schema([
        pa.field("tags", pa.list_(pa.int64())),
        pa.field("created_at", pa.timestamp("us", tz="+00:00")),
        pa.field("id", pa.string()),
        pa.field("event_date", pa.date32()),
        pa.field("active", pa.bool_()),
    ])
    with pytest.raises(CatalogError):
        verify_parquet_schema_parity(
            bad_list_schema,
            temporal_contract,
            table_name="events",
            normalize_arrow_encodings=True,
            check_column_order=False,
        )

    # c) Non-UTC timezone ('America/New_York') MUST NOT be converted to UTC
    bad_tz_schema = pa.schema([
        pa.field("tags", pa.list_(pa.string())),
        pa.field("created_at", pa.timestamp("us", tz="America/New_York")),
        pa.field("id", pa.string()),
        pa.field("event_date", pa.date32()),
        pa.field("active", pa.bool_()),
    ])
    with pytest.raises(CatalogError):
        verify_parquet_schema_parity(
            bad_tz_schema,
            temporal_contract,
            table_name="events",
            normalize_arrow_encodings=True,
            check_column_order=False,
        )

    # d) Missing / extra / duplicate columns still fail even with check_column_order=False
    extra_col_schema = pa.schema([
        pa.field("tags", pa.list_(pa.string())),
        pa.field("created_at", pa.timestamp("us", tz="+00:00")),
        pa.field("id", pa.string()),
        pa.field("event_date", pa.date32()),
        pa.field("active", pa.bool_()),
        pa.field("unexpected", pa.string()),
    ])
    with pytest.raises(CatalogError):
        verify_parquet_schema_parity(
            extra_col_schema,
            temporal_contract,
            table_name="events",
            normalize_arrow_encodings=True,
            check_column_order=False,
        )

    dup_col_schema = pa.schema([
        pa.field("tags", pa.list_(pa.string())),
        pa.field("created_at", pa.timestamp("us", tz="+00:00")),
        pa.field("id", pa.string()),
        pa.field("id", pa.string()),
        pa.field("event_date", pa.date32()),
        pa.field("active", pa.bool_()),
    ])
    with pytest.raises(CatalogError):
        verify_parquet_schema_parity(
            dup_col_schema,
            temporal_contract,
            table_name="events",
            normalize_arrow_encodings=True,
            check_column_order=False,
        )

    # 2. End-to-end bundle + dry_run + publish via ExternalTableSpec & descriptor opt-ins
    with _MockS3HttpServer() as srv:
        rkey = "generations/events/9999/events.parquet"
        srv.seed(rkey, ext_pq["bytes"])
        adapter = CloudflareR2StorageAdapter(bucket="norm-bkt", public_base_url=srv.base_url)
        dest = RemoteDestination(
            owned_prefix="s3://norm-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="events",
                    contract=temporal_contract,
                    normalize_arrow_encodings=True,
                    check_column_order=False,
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="events",
                            remote_key=rkey,
                            sha256=ext_pq["sha256"],
                            footer_sha256=ext_pq["footer_sha256"],
                            size=ext_pq["size"],
                            rows=ext_pq["rows"],
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "norm_cat",
            dataset="events-archive",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        dry = dry_run_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert dry["status"] == "ok"
        assert dry["parquet_upload_count"] == 0
        pub = publish_and_verify_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert pub["status"] == "committed"
        assert pub["parquet_upload_count"] == 0

        # Descriptor-level normalization flags work identically
        norm = normalize_external_generation_descriptor({
            "dataset": "events-archive",
            "normalize_arrow_encodings": True,
            "check_column_order": False,
            "tables": [{
                "table_name": "events",
                "contract": temporal_contract,
                "remote_key": rkey,
                "sha256": ext_pq["sha256"],
                "size": ext_pq["size"],
                "rows": ext_pq["rows"],
            }],
        })
        assert norm["tables"][0].normalize_arrow_encodings is True
        assert norm["tables"][0].check_column_order is False


def test_pr0_iceberg_metadata_location_resolves_http_200_and_detects_drift(tmp_path: Path) -> None:
    from blake3 import blake3

    tbl = pa.table({"bill_id": ["HR-1", "HR-2"], "congress": [119, 119]})
    pq_info = _parquet_bytes_and_stats(tbl)
    contract = _odcs_contract(
        contract_id="urn:pr0:contract:bills",
        table_name="bills",
        columns=[
            {"name": "bill_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )
    fixed_ts = "2026-11-28T06:00:00Z"

    with _MockS3HttpServer() as srv:
        pq_key = "generations/bills/aaaa1111/bills.parquet"
        srv.seed(pq_key, pq_info["bytes"])
        adapter = CloudflareR2StorageAdapter(bucket="pr0-bkt", public_base_url=srv.base_url)
        dest = RemoteDestination(
            owned_prefix="s3://pr0-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        member = ExternalParquetObjectSpec(
            table_name="bills",
            remote_key=pq_key,
            sha256=pq_info["sha256"],
            footer_sha256=pq_info["footer_sha256"],
            size=pq_info["size"],
            rows=pq_info["rows"],
        )

        bundle = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="bills", contract=contract, members=(member,))],
            destination=dest,
            output_dir=tmp_path / "cat1",
            dataset="pr0-bills",
            version="1.0.0",
            observed_at=fixed_ts,
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        # Expanded seed_basis: changing catalog/version/contract/product/exports MUST produce a distinct release_id
        bundle_v2 = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="bills", contract=contract, members=(member,))],
            destination=dest,
            output_dir=tmp_path / "cat2",
            dataset="pr0-bills",
            version="2.0.0",
            observed_at=fixed_ts,
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        assert bundle_v2.release_id != bundle.release_id

        contract_desc = json.loads(json.dumps(contract))
        contract_desc["schema"][0]["properties"][0]["description"] = "Updated description"
        bundle_desc = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name="bills", contract=contract_desc, members=(member,))],
            destination=dest,
            output_dir=tmp_path / "cat3",
            dataset="pr0-bills",
            version="1.0.0",
            observed_at=fixed_ts,
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        assert bundle_desc.release_id != bundle.release_id

        # Publish and assert every Iceberg metadataLocation equals f"{public_base}/{remote_key}" and resolves HTTP 200
        pub = publish_and_verify_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert pub["status"] == "committed"
        manifest = pub["readback"]["manifest"]
        assert len(manifest["iceberg_snapshots"]) == 1
        snap = manifest["iceberg_snapshots"][0]
        expected_meta_url = f"{srv.base_url}/{snap['remote_key']}"
        assert snap["metadata_location"] == expected_meta_url
        assert f"/{bundle.release_id}/" in snap["metadata_location"]

        # Verify catalog.ddk.json and catalog.lock.json embed the exact same HTTP-200 URL
        cat_ice = pub["readback"]["catalog"]["representations"][0]["icebergSnapshot"]
        lock_ice = pub["readback"]["lock"]["icebergSnapshots"][0]
        assert cat_ice["metadataLocation"] == expected_meta_url
        assert lock_ice["metadataLocation"] == expected_meta_url

        # Independently GET metadata_location over loopback HTTP -> HTTP 200 with exact SHA-256
        fetched_meta, _ = _no_redirect_http_get(snap["metadata_location"], allow_insecure_http=True)
        assert hashlib.sha256(fetched_meta).hexdigest() == snap["metadata_sha256"]

        # Negative test 1: drifted metadata_location vs remote_key under public_base_url MUST fail closed
        drifted_url = f"{srv.base_url}/ddk/releases/{'0' * 64}/iceberg/bills/metadata/deadbeef.metadata.json"

        def _seed_drifted_release(drift_url: str, *, mutate_catalog_only: bool = False) -> tuple[bytes, str]:
            man_copy = json.loads(json.dumps(manifest))
            lock_copy = json.loads(json.dumps(pub["readback"]["lock"]))
            cat_copy = json.loads(json.dumps(pub["readback"]["catalog"]))
            cat_copy["representations"][0]["icebergSnapshot"]["metadataLocation"] = drift_url
            if not mutate_catalog_only:
                man_copy["iceberg_snapshots"][0]["metadata_location"] = drift_url
                man_copy["logical_tables"][0]["iceberg_snapshot"]["metadata_location"] = drift_url
                lock_copy["icebergSnapshots"][0]["metadataLocation"] = drift_url

            new_cat_bytes = (json.dumps(cat_copy, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
            # Update catalog.ddk.json pin in lock output-set and manifest catalog_artifacts
            for row in lock_copy.get("extensions", {}).get("urn:ddk:catalog:output-set", ()):
                if row.get("path") == "catalog.ddk.json":
                    row["sha256"] = hashlib.sha256(new_cat_bytes).hexdigest()
            new_lock_bytes = (json.dumps(lock_copy, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")

            for art in man_copy["catalog_artifacts"]:
                if art["name"] == "catalog.ddk.json":
                    srv.seed(art["remote_key"], new_cat_bytes, content_type="application/json")
                    art["size"] = len(new_cat_bytes)
                    art["sha256"] = hashlib.sha256(new_cat_bytes).hexdigest()
                    art["blake3"] = blake3(new_cat_bytes).hexdigest()
                elif art["name"] == "catalog.lock.json":
                    srv.seed(art["remote_key"], new_lock_bytes, content_type="application/json")
                    art["size"] = len(new_lock_bytes)
                    art["sha256"] = hashlib.sha256(new_lock_bytes).hexdigest()
                    art["blake3"] = blake3(new_lock_bytes).hexdigest()

            new_man_bytes = json.dumps(man_copy, sort_keys=True, separators=(",", ":")).encode("utf-8")
            ptr_copy = json.loads(srv.objects["ddk/current.json"][0].decode("utf-8"))
            srv.seed(ptr_copy["release_manifest"]["remote_key"], new_man_bytes, content_type="application/json")
            ptr_copy["release_manifest"]["size"] = len(new_man_bytes)
            ptr_copy["release_manifest"]["sha256"] = hashlib.sha256(new_man_bytes).hexdigest()
            ptr_copy["release_manifest"]["blake3"] = blake3(new_man_bytes).hexdigest()
            if not mutate_catalog_only:
                ptr_copy["iceberg_snapshots"][0]["metadata_location"] = drift_url
            new_ptr_bytes = json.dumps(ptr_copy, sort_keys=True, separators=(",", ":")).encode("utf-8")
            etag = srv.seed("ddk/current.json", new_ptr_bytes, content_type="application/json")
            return new_ptr_bytes, etag

        # 1a: Drifted catalog.ddk.json metadataLocation alone fails cross-check
        _seed_drifted_release(drifted_url, mutate_catalog_only=True)
        fetcher = _build_anonymous_http_fetcher(srv.base_url, allow_insecure_http=True)
        with pytest.raises(ValueError, match="icebergSnapshot metadataLocation"):
            verify_http_consumer_readback(
                fetcher,
                dest,
                verify_member_bytes=False,
                allow_insecure_http=True,
            )

        # 1b: Drifted manifest + lock + catalog metadata_location fails remote_key URL match under public_base_url
        _seed_drifted_release(drifted_url, mutate_catalog_only=False)
        with pytest.raises(ValueError, match="disagrees with remote_key URL"):
            verify_http_consumer_readback(
                fetcher,
                dest,
                verify_member_bytes=False,
                allow_insecure_http=True,
            )

        # 1c: Even without public_base_url on destination, drifted HTTP metadata_location is fetched and 404s
        dest_no_pub = RemoteDestination(
            owned_prefix="s3://pr0-bkt/ddk",
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        with pytest.raises(CatalogError) as exc_404:
            verify_http_consumer_readback(
                fetcher,
                dest_no_pub,
                verify_member_bytes=False,
                allow_insecure_http=True,
            )
        assert exc_404.value.code == "CATALOG-REMOTE-IO"
        assert "404" in str(exc_404.value)


def test_pr0_user_agent_header_sent_across_all_http_helpers(tmp_path: Path) -> None:
    tbl = pa.table({"id": ["A1", "A2"], "score": [10, 20]})
    pq_info = _parquet_bytes_and_stats(tbl)
    contract = _odcs_contract(
        contract_id="urn:pr0:ua:items",
        table_name="items",
        columns=[
            {"name": "id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "score", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )

    # Server simulates Cloudflare WAF Error 1010: HTTP 403 on missing or Python-urllib User-Agent
    with _MockS3HttpServer(require_user_agent=True) as srv:
        pq_key = "generations/items/ua01/items.parquet"
        srv.seed(pq_key, pq_info["bytes"])
        pq_url = f"{srv.base_url}/{pq_key}"
        srv.clear_requests()

        # 1. _no_redirect_http_get default & custom UA
        body, _ = _no_redirect_http_get(pq_url, allow_insecure_http=True)
        assert body == pq_info["bytes"]
        assert srv.requests[-1]["user_agent"] == DEFAULT_HTTP_USER_AGENT

        body2, _ = _no_redirect_http_get(pq_url, allow_insecure_http=True, user_agent="custom-get/1.2")
        assert body2 == pq_info["bytes"]
        assert srv.requests[-1]["user_agent"] == "custom-get/1.2"

        # 2. _HttpRangeParquetFile sends default & custom UA on BOTH HEAD and Range GET
        srv.clear_requests()
        rf = _HttpRangeParquetFile(pq_url, expected_byte_size=None, allow_insecure_http=True)
        assert rf.size == pq_info["size"]
        methods = [r["method"] for r in srv.requests]
        assert "HEAD" in methods and "GET" in methods
        assert all(r["user_agent"] == DEFAULT_HTTP_USER_AGENT for r in srv.requests)

        srv.clear_requests()
        rf_custom = _HttpRangeParquetFile(
            pq_url,
            expected_byte_size=pq_info["size"],
            allow_insecure_http=True,
            user_agent="custom-range/3.4",
        )
        assert rf_custom.size == pq_info["size"]
        assert [r["method"] for r in srv.requests] == ["HEAD", "GET"]
        assert all(r["user_agent"] == "custom-range/3.4" for r in srv.requests)

        # 3. default_serenedb_http_transport sends default UA and preserves caller-supplied UA without mutating dict
        srv.clear_requests()
        orig_headers: dict[str, str] = {}
        status, _, raw = default_serenedb_http_transport("GET", pq_url, orig_headers, None, 10.0)
        assert status == 200 and raw == pq_info["bytes"]
        assert orig_headers == {}
        assert srv.requests[-1]["user_agent"] == DEFAULT_HTTP_USER_AGENT

        custom_headers = {"User-Agent": "custom-serene/9.9"}
        status2, _, _ = default_serenedb_http_transport("HEAD", pq_url, custom_headers, None, 10.0)
        assert status2 == 200
        assert srv.requests[-1]["user_agent"] == "custom-serene/9.9"

        # 4. End-to-end external bridge publish + anonymous readback passes WAF with explicit User-Agent everywhere
        srv.clear_requests()
        srv.write_bearer_token = "WAF_WRITE_TOK"
        adapter = CloudflareR2StorageAdapter(
            bucket="ua-bkt",
            public_base_url=srv.base_url,
            bearer_token="WAF_WRITE_TOK",
        )
        dest = RemoteDestination(
            owned_prefix="s3://ua-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="items",
                    contract=contract,
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="items",
                            remote_key=pq_key,
                            sha256=pq_info["sha256"],
                            footer_sha256=pq_info["footer_sha256"],
                            size=pq_info["size"],
                            rows=pq_info["rows"],
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "ua_cat",
            dataset="ua-items",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        pub = publish_and_verify_remote_publication(
            bundle,
            storage=adapter,
            allow_insecure_http=True,
            user_agent="spicy-regs-test-ua/1.0",
        )
        assert pub["status"] == "committed"
        assert srv.requests
        assert all(
            isinstance(r["user_agent"], str)
            and r["user_agent"]
            and not r["user_agent"].startswith("Python-urllib")
            for r in srv.requests
        )
        auth_reqs = [r for r in srv.requests if r["has_auth"]]
        assert auth_reqs and all(r["user_agent"] == DEFAULT_HTTP_USER_AGENT for r in auth_reqs)
        anon_gets = [r for r in srv.requests if r["method"] == "GET" and not r["has_auth"]]
        assert anon_gets and all(r["user_agent"] == "spicy-regs-test-ua/1.0" for r in anon_gets)


def test_pr0_range_mode_declared_schemas_readback_and_fail_closed_checks(tmp_path: Path) -> None:
    # Build a multi-row-group Parquet payload > 200 KiB so tail Range read is strictly smaller than full file
    big_tbl = pa.table(
        {
            "doc_id": pa.array([f"DOC-{i:06d}" for i in range(4000)], type=pa.string()),
            "body": pa.array(
                [hashlib.sha256(f"row-{i}".encode("utf-8")).hexdigest() * 2 for i in range(4000)],
                type=pa.string(),
            ),
            "congress": pa.array([119] * 4000, type=pa.int64()),
        }
    )
    big_pq = _parquet_bytes_and_stats(big_tbl, row_group_size=250)
    assert big_pq["size"] > 200_000, f"Expected >200 KiB Parquet fixture, got {big_pq['size']}"

    expected_pa_schema = pa.schema(
        [
            pa.field("doc_id", pa.string()),
            pa.field("body", pa.string()),
            pa.field("congress", pa.int64()),
        ]
    )
    contract = _odcs_contract(
        contract_id="urn:pr0:range:docs",
        table_name="docs",
        columns=[
            {"name": "doc_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "body", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )

    with _MockS3HttpServer(require_user_agent=True) as srv:
        pq_key = "generations/docs/range01/docs.parquet"
        srv.seed(pq_key, big_pq["bytes"])
        adapter = CloudflareR2StorageAdapter(bucket="range-bkt", public_base_url=srv.base_url)
        dest = RemoteDestination(
            owned_prefix="s3://range-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="docs",
                    contract=contract,
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="docs",
                            remote_key=pq_key,
                            sha256=big_pq["sha256"],
                            footer_sha256=big_pq["footer_sha256"],
                            size=big_pq["size"],
                            rows=big_pq["rows"],
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "range_cat",
            dataset="range-docs",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        # 1. publish_and_verify_remote_publication with verify_member_bytes=False + declared_schemas
        srv.clear_requests()
        pub = publish_and_verify_remote_publication(
            bundle,
            storage=adapter,
            verify_member_bytes=False,
            declared_schemas={"docs": expected_pa_schema},
            allow_insecure_http=True,
        )
        assert pub["status"] == "committed"
        assert pub["readback"]["verified_schemas"]["docs"]["columns"] == ["doc_id", "body", "congress"]
        assert pub["readback"]["verified_schemas"]["docs"]["files_checked"] == 1
        assert pub["readback"]["verified_members"][0]["verification"] == "range"
        assert pub["readback"]["verified_members"][0]["footer_sha256"] == big_pq["footer_sha256"]
        # Zero full-body GETs on the Parquet file anywhere during publish + pre/post readback!
        pq_gets = [r for r in srv.requests if r["method"] == "GET" and r["key"] == pq_key]
        assert pq_gets and all(r["range"] is not None for r in pq_gets)

        # 2. Standalone verify_http_consumer_readback in Range mode (accepting ODCS DataContract too)
        srv.clear_requests()
        fetcher = _build_anonymous_http_fetcher(srv.base_url, allow_insecure_http=True, user_agent="range-verifier/1.0")
        rb = verify_http_consumer_readback(
            fetcher,
            dest,
            expected_release_id=bundle.release_id,
            expected_lock_sha256=bundle.lock_sha256,
            verify_member_bytes=False,
            declared_schemas={"docs": contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
        )
        assert rb["verified_schemas"]["docs"]["columns"] == ["doc_id", "body", "congress"]
        assert rb["verified_members"][0]["verification"] == "range"
        assert rb["public_bytes_read"] < big_pq["size"]
        pq_reqs = [r for r in srv.requests if r["key"] == pq_key]
        assert any(r["method"] == "HEAD" for r in pq_reqs)
        assert any(r["method"] == "GET" and r["range"] is not None for r in pq_reqs)
        assert not any(r["method"] == "GET" and r["range"] is None for r in pq_reqs)
        assert all(r["user_agent"] == "range-verifier/1.0" for r in pq_reqs)

        # 3. Existing full-body mode (verify_member_bytes=True) stays completely intact
        srv.clear_requests()
        rb_full = verify_http_consumer_readback(
            fetcher,
            dest,
            expected_release_id=bundle.release_id,
            expected_lock_sha256=bundle.lock_sha256,
            verify_member_bytes=True,
            declared_schemas={"docs": expected_pa_schema},
            allow_insecure_http=True,
        )
        assert rb_full["verified_schemas"]["docs"]["files_checked"] == 1
        assert any(r["method"] == "GET" and r["range"] is None and r["key"] == pq_key for r in srv.requests)

        # 4. Explicit schema_readback_mode="full" with verify_member_bytes=False still raises ValueError
        with pytest.raises(ValueError, match="verify_member_bytes=True"):
            verify_http_consumer_readback(
                fetcher,
                dest,
                verify_member_bytes=False,
                declared_schemas={"docs": expected_pa_schema},
                schema_readback_mode="full",
                allow_insecure_http=True,
            )

        # 5. Negative Range check: schema mismatch fails closed with CATALOG-PUBLICATION-SCHEMA
        wrong_schema = pa.schema(
            [
                pa.field("doc_id", pa.int64()),
                pa.field("body", pa.string()),
                pa.field("congress", pa.int64()),
            ]
        )
        with pytest.raises(CatalogError) as exc_schema:
            verify_http_consumer_readback(
                fetcher,
                dest,
                verify_member_bytes=False,
                declared_schemas={"docs": wrong_schema},
                allow_insecure_http=True,
            )
        assert exc_schema.value.code == "CATALOG-PUBLICATION-SCHEMA"

        # 6. Negative Range check: HEAD Content-Length mismatch fails closed with CATALOG-REMOTE-INTEGRITY
        srv.clear_requests()
        srv.override_head_content_length[pq_key] = big_pq["size"] + 4096
        try:
            with pytest.raises(CatalogError) as exc_len:
                verify_http_consumer_readback(
                    fetcher,
                    dest,
                    verify_member_bytes=False,
                    declared_schemas={"docs": expected_pa_schema},
                    allow_insecure_http=True,
                )
            assert exc_len.value.code == "CATALOG-REMOTE-INTEGRITY"
            assert "Content-Length" in str(exc_len.value)
            # Failed immediately on HEAD without issuing any Parquet GET!
            assert not any(r["method"] == "GET" and r["key"] == pq_key for r in srv.requests)
        finally:
            srv.override_head_content_length.clear()

        # 7. Negative Range check: tampered footer (same size) fails closed on footer_sha256 mismatch
        tampered_bytes = bytearray(big_pq["bytes"])
        # Flip one byte inside the footer metadata (before trailing 8-byte footer_len + PAR1)
        tampered_bytes[-12] ^= 0x01
        srv.seed(pq_key, bytes(tampered_bytes))
        with pytest.raises(CatalogError) as exc_footer:
            verify_http_consumer_readback(
                fetcher,
                dest,
                verify_member_bytes=False,
                declared_schemas={"docs": expected_pa_schema},
                allow_insecure_http=True,
            )
        assert exc_footer.value.code == "CATALOG-REMOTE-INTEGRITY"
        assert "footer SHA-256" in str(exc_footer.value)


def test_pr0_external_bundle_byte_identical_across_distinct_tempdirs_and_idempotent_republish(tmp_path):
    """Repeated builds from distinct temp roots yield identical catalog/lock/manifest bytes and idempotent reuse."""
    tbl_pq = _parquet_bytes_and_stats(
        pa.table({"doc_id": ["d1", "d2"], "congress": pa.array([119, 119], type=pa.int64())})
    )
    contract = _odcs_contract(
        contract_id="urn:ext:contract:determinism-docs",
        table_name="docs",
        columns=[
            {"name": "doc_id", "logicalType": "string", "primaryKey": True, "required": True},
            {"name": "congress", "logicalType": "integer", "required": True},
        ],
    )

    with _MockS3HttpServer() as srv:
        pq_key = "generations/docs/rel-det/docs.parquet"
        srv.seed(pq_key, tbl_pq["bytes"], content_type="application/vnd.apache.parquet")
        adapter = CloudflareR2StorageAdapter(
            bucket="archive-bucket",
            public_base_url=srv.base_url,
            bearer_token="WRITE_SECRET",
        )
        dest = RemoteDestination(
            owned_prefix="s3://archive-bucket/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        table_spec = ExternalTableSpec(
            table_name="docs",
            contract=contract,
            members=(
                ExternalParquetObjectSpec(
                    table_name="docs",
                    remote_key=pq_key,
                    url=f"{srv.base_url}/{pq_key}",
                    sha256=tbl_pq["sha256"],
                    footer_sha256=tbl_pq["footer_sha256"],
                    size=tbl_pq["size"],
                    rows=tbl_pq["rows"],
                    allow_insecure_http=True,
                ),
            ),
        )

        # Build twice from completely distinct output & bundle temp roots (with distinct internal TemporaryDirectories).
        b1 = build_external_generation_bundle(
            tables=(table_spec,),
            destination=dest,
            output_dir=tmp_path / "root_alpha" / "catalog",
            bundle_dir=tmp_path / "root_alpha" / "bundle",
            dataset="determinism-test",
            observed_at="2026-11-28T06:00:00Z",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        b2 = build_external_generation_bundle(
            tables=(table_spec,),
            destination=dest,
            output_dir=tmp_path / "root_beta" / "catalog",
            bundle_dir=tmp_path / "root_beta" / "bundle",
            dataset="determinism-test",
            observed_at="2026-11-28T06:00:00Z",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        assert b1.release_id == b2.release_id
        assert b1.catalog_sha256 == b2.catalog_sha256
        assert b1.lock_sha256 == b2.lock_sha256
        assert b1.plan.manifest_bytes == b2.plan.manifest_bytes
        assert b1.plan.pointer_bytes == b2.plan.pointer_bytes
        for name in ("catalog.ddk.json", "catalog.lock.json", "catalog.report.json", "discovery.dcat.json", "discovery.graph.jsonld"):
            raw1 = (b1.catalog_dir / name).read_bytes()
            raw2 = (b2.catalog_dir / name).read_bytes()
            assert raw1 == raw2
            assert b"ddk-ext-bridge-" not in raw1
        # Verify the staged metadata.json digest recorded in catalog.lock.json is identical across distinct tempdirs.
        lock1 = json.loads((b1.catalog_dir / "catalog.lock.json").read_text(encoding="utf-8"))
        lock2 = json.loads((b2.catalog_dir / "catalog.lock.json").read_text(encoding="utf-8"))
        assert lock1["files"] == lock2["files"]
        meta_entries = [entry for entry in lock1["files"] if entry.get("role") == "metadata"]
        assert len(meta_entries) == 1 and len(meta_entries[0]["sha256"]) == 64

        # Invalid full-mode readback with verify_member_bytes=False fails fast BEFORE any catalog upload!
        srv.clear_requests()
        with pytest.raises(ValueError, match="verify_member_bytes=True"):
            publish_and_verify_remote_publication(
                b1,
                storage=adapter,
                expected_prior_release_id=None,
                declared_schemas={"docs": pa.schema([pa.field("doc_id", pa.string()), pa.field("congress", pa.int64())])},
                verify_member_bytes=False,
                schema_readback_mode="full",
                allow_insecure_http=True,
            )
        assert srv.put_keys() == []

        # Publish once, then re-publish b2 over unchanged inputs -> every immutable catalog artifact is reused cleanly!
        p1 = publish_and_verify_remote_publication(
            b1,
            storage=adapter,
            expected_prior_release_id=None,
            verify_member_bytes=False,
            allow_insecure_http=True,
        )
        assert p1["status"] == "committed"
        assert p1["uploaded_keys"]
        assert p1["reused_keys"] == []

        b2_retry = build_external_generation_bundle(
            tables=(table_spec,),
            destination=dest,
            output_dir=tmp_path / "root_gamma" / "catalog",
            dataset="determinism-test",
            observed_at="2026-11-28T06:00:00Z",
            expected_prior_release_id=p1["release_id"],
            storage=adapter,
            allow_insecure_http=True,
        )
        p2 = publish_and_verify_remote_publication(
            b2_retry,
            storage=adapter,
            expected_prior_release_id=p1["release_id"],
            verify_member_bytes=False,
            allow_insecure_http=True,
        )
        assert p2["status"] == "committed"
        assert p2["uploaded_keys"] == []
        assert len(p2["reused_keys"]) == len(p1["uploaded_keys"])
        assert p2["lock_sha256"] == p1["lock_sha256"]


def test_ct_s1iv_default_verify_member_bytes_false_single_post_commit_head_and_deep_audit(tmp_path: Path) -> None:
    """Default verify_member_bytes=False uses HEAD once post-commit (0 full Parquet GETs); True keeps deep audit."""
    from blake3 import blake3

    tbl_a = pa.table({
        "doc_id": pa.array([f"A-{i:05d}" for i in range(2500)], type=pa.string()),
        "body": pa.array([hashlib.sha256(f"a-{i}".encode("utf-8")).hexdigest() for i in range(2500)], type=pa.string()),
    })
    tbl_b = pa.table({
        "doc_id": pa.array([f"B-{i:05d}" for i in range(2500)], type=pa.string()),
        "body": pa.array([hashlib.sha256(f"b-{i}".encode("utf-8")).hexdigest() for i in range(2500)], type=pa.string()),
    })
    pq_a = _parquet_bytes_and_stats(tbl_a, row_group_size=250)
    pq_b = _parquet_bytes_and_stats(tbl_b, row_group_size=250)
    total_parquet_bytes = pq_a["size"] + pq_b["size"]
    assert total_parquet_bytes > 200_000

    contract_a = _odcs_contract(
        contract_id="urn:s1iv:contract:alpha",
        table_name="alpha",
        columns=[
            {"name": "doc_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "body", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    contract_b = _odcs_contract(
        contract_id="urn:s1iv:contract:beta",
        table_name="beta",
        columns=[
            {"name": "doc_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "body", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )

    with _MockS3HttpServer(require_user_agent=True) as srv:
        key_a = "generations/alpha/s1iv01/alpha.parquet"
        key_b = "generations/beta/s1iv01/beta.parquet"
        etag_a = srv.seed(key_a, pq_a["bytes"], content_type="application/vnd.apache.parquet")
        etag_b = srv.seed(key_b, pq_b["bytes"], content_type="application/vnd.apache.parquet")
        srv.write_bearer_token = "S1IV_TOK"
        adapter = CloudflareR2StorageAdapter(
            bucket="s1iv-bkt",
            public_base_url=srv.base_url,
            bearer_token="S1IV_TOK",
        )
        dest = RemoteDestination(
            owned_prefix="s3://s1iv-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="alpha",
                    contract=contract_a,
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="alpha",
                            remote_key=key_a,
                            sha256=pq_a["sha256"],
                            footer_sha256=pq_a["footer_sha256"],
                            size=pq_a["size"],
                            rows=pq_a["rows"],
                        ),
                    ),
                ),
                ExternalTableSpec(
                    table_name="beta",
                    contract=contract_b,
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="beta",
                            remote_key=key_b,
                            sha256=pq_b["sha256"],
                            footer_sha256=pq_b["footer_sha256"],
                            size=pq_b["size"],
                            rows=pq_b["rows"],
                        ),
                    ),
                ),
            ],
            destination=dest,
            output_dir=tmp_path / "cat_out",
            dataset="s1iv-ds",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        # 1. Default publish_and_verify_remote_publication (verify_member_bytes omitted -> False):
        #    0 full Parquet GETs, 0 pre-commit anonymous Parquet HEADs, EXACTLY 1 post-commit anonymous HEAD per member!
        srv.clear_requests()
        pub = publish_and_verify_remote_publication(
            bundle,
            storage=adapter,
            allow_insecure_http=True,
            user_agent="s1iv-head-check/1.0",
        )
        assert pub["status"] == "committed"
        assert pub["parquet_upload_count"] == 0
        rb = pub["readback"]
        assert rb["public_bytes_read"] < total_parquet_bytes
        assert len(rb["verified_members"]) == 2
        by_key = {m["remote_key"]: m for m in rb["verified_members"]}
        assert by_key[key_a]["verification"] == "head"
        assert by_key[key_a]["size"] == pq_a["size"]
        assert by_key[key_a]["etag"] == etag_a
        assert by_key[key_b]["verification"] == "head"
        assert by_key[key_b]["size"] == pq_b["size"]
        assert by_key[key_b]["etag"] == etag_b

        put_ptr_idx = next(
            i for i, r in enumerate(srv.requests) if r["method"] == "PUT" and r["key"] == "ddk/current.json"
        )
        parquet_keys = {key_a, key_b}
        full_pq_gets = [
            r for r in srv.requests if r["method"] == "GET" and r["range"] is None and r["key"] in parquet_keys
        ]
        assert full_pq_gets == [], f"Expected zero full Parquet GETs under default verify_member_bytes=False, got {full_pq_gets}"

        pre_commit_anon_pq_heads = [
            r for r in srv.requests[:put_ptr_idx]
            if r["method"] == "HEAD" and not r["has_auth"] and r["key"] in parquet_keys
        ]
        post_commit_anon_pq_heads = [
            r for r in srv.requests[put_ptr_idx + 1 :]
            if r["method"] == "HEAD" and not r["has_auth"] and r["key"] in parquet_keys
        ]
        assert pre_commit_anon_pq_heads == []
        assert sorted(r["key"] for r in post_commit_anon_pq_heads) == sorted([key_a, key_b])
        assert [m["remote_key"] for m in rb["verified_members"]] == [key_a, key_b]
        assert all(r["user_agent"] == "s1iv-head-check/1.0" for r in post_commit_anon_pq_heads)

        # 2. Standalone verify_http_consumer_readback default (verify_member_bytes=False) issues HEAD only
        fetcher = _build_anonymous_http_fetcher(srv.base_url, allow_insecure_http=True, user_agent="s1iv-reader/1.0")
        srv.clear_requests()
        rb_default = verify_http_consumer_readback(
            fetcher,
            dest,
            expected_release_id=bundle.release_id,
            expected_lock_sha256=bundle.lock_sha256,
            allow_insecure_http=True,
        )
        assert rb_default["public_bytes_read"] < total_parquet_bytes
        assert all(m["verification"] == "head" for m in rb_default["verified_members"])
        assert sorted(r["key"] for r in srv.requests if r["method"] == "HEAD" and r["key"] in parquet_keys) == sorted([key_a, key_b])
        assert [m["remote_key"] for m in rb_default["verified_members"]] == [key_a, key_b]
        assert not any(r["method"] == "GET" and r["key"] in parquet_keys for r in srv.requests)

        # 3. Fail-closed HEAD checks (all with ZERO Parquet GETs):
        # 3a. Content-Length mismatch -> CATALOG-REMOTE-INTEGRITY
        srv.clear_requests()
        srv.override_head_content_length[key_a] = pq_a["size"] + 512
        try:
            with pytest.raises(CatalogError) as cl_exc:
                verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
            assert cl_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
            assert "Content-Length" in str(cl_exc.value)
            assert not any(r["method"] == "GET" and r["key"] in parquet_keys for r in srv.requests)
        finally:
            srv.override_head_content_length.clear()

        # 3b. HTTP 403 on HEAD -> CATALOG-REMOTE-IO
        srv.clear_requests()
        srv.fail_anonymous_head_keys[key_b] = 403
        try:
            with pytest.raises(CatalogError) as forbidden_exc:
                verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
            assert forbidden_exc.value.code == "CATALOG-REMOTE-IO"
            assert "403" in str(forbidden_exc.value)
            assert not any(r["method"] == "GET" and r["key"] in parquet_keys for r in srv.requests)
        finally:
            srv.fail_anonymous_head_keys.clear()

        # 3c. HTTP 302 redirect on HEAD -> CATALOG-REMOTE-REDIRECT
        srv.clear_requests()
        srv.redirect_head_keys[key_a] = f"{srv.base_url}/evil.parquet"
        try:
            with pytest.raises(CatalogError) as redir_exc:
                verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
            assert redir_exc.value.code == "CATALOG-REMOTE-REDIRECT"
            assert not any(r["method"] == "GET" and r["key"] in parquet_keys for r in srv.requests)
        finally:
            srv.redirect_head_keys.clear()

        # 3d. Pinned member["etag"] mismatch on HEAD -> CATALOG-REMOTE-INTEGRITY
        ptr_orig = srv.objects["ddk/current.json"][0]
        ptr_doc = json.loads(ptr_orig.decode("utf-8"))
        man_key = ptr_doc["release_manifest"]["remote_key"]
        man_orig = srv.objects[man_key][0]
        man_pinned = json.loads(man_orig.decode("utf-8"))
        man_pinned["logical_tables"][0]["members"][0]["etag"] = '"wrong-pinned-etag"'
        man_pinned_bytes = json.dumps(man_pinned, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ptr_pinned = dict(ptr_doc)
        ptr_pinned["release_manifest"] = {
            **ptr_doc["release_manifest"],
            "size": len(man_pinned_bytes),
            "sha256": hashlib.sha256(man_pinned_bytes).hexdigest(),
            "blake3": blake3(man_pinned_bytes).hexdigest(),
        }
        ptr_pinned_bytes = json.dumps(ptr_pinned, sort_keys=True, separators=(",", ":")).encode("utf-8")
        srv.seed(man_key, man_pinned_bytes, content_type="application/json")
        srv.seed("ddk/current.json", ptr_pinned_bytes, content_type="application/json")
        srv.clear_requests()
        try:
            with pytest.raises(CatalogError) as etag_exc:
                verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
            assert etag_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
            assert "ETag" in str(etag_exc.value)
            assert not any(r["method"] == "GET" and r["key"] in parquet_keys for r in srv.requests)
        finally:
            srv.seed(man_key, man_orig, content_type="application/json")
            srv.seed("ddk/current.json", ptr_orig, content_type="application/json")

        # 4. Explicit deep audit (verify_member_bytes=True) still performs full GET + digest verification
        srv.clear_requests()
        rb_deep = verify_http_consumer_readback(
            fetcher,
            dest,
            expected_release_id=bundle.release_id,
            expected_lock_sha256=bundle.lock_sha256,
            verify_member_bytes=True,
            allow_insecure_http=True,
        )
        assert rb_deep["public_bytes_read"] > total_parquet_bytes
        assert sorted(
            r["key"] for r in srv.requests
            if r["method"] == "GET" and r["range"] is None and r["key"] in parquet_keys
        ) == sorted([key_a, key_b])
        assert [m["remote_key"] for m in rb_deep["verified_members"]] == [key_a, key_b]

        srv.corrupt_anonymous_get_keys.add(key_a)
        try:
            with pytest.raises(ValueError, match="failed digest verification"):
                verify_http_consumer_readback(
                    fetcher,
                    dest,
                    verify_member_bytes=True,
                    allow_insecure_http=True,
                )
        finally:
            srv.corrupt_anonymous_get_keys.clear()

        # 5. CLI publish-external --publish defaults to HEAD-only (0 full GETs) and keeps --skip-member-bytes compat
        c_a_file = tmp_path / "alpha.odcs.json"
        c_a_file.write_text(json.dumps(contract_a), encoding="utf-8")
        desc_file = tmp_path / "desc_s1iv.json"
        desc_file.write_text(
            json.dumps({
                "dataset": "s1iv-cli",
                "tables": [{
                    "table_name": "alpha",
                    "contract": str(c_a_file),
                    "remote_key": key_a,
                    "sha256": pq_a["sha256"],
                    "footer_sha256": pq_a["footer_sha256"],
                    "size": pq_a["size"],
                    "rows": pq_a["rows"],
                }],
            }),
            encoding="utf-8",
        )
        srv.objects.pop("ddk/current.json", None)
        srv.clear_requests()
        cli_env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "S1IV_WRITE_TOKEN": "S1IV_TOK"}
        cli_default = subprocess.run(
            [
                sys.executable, "-m", "ddk", "publish-external", str(desc_file),
                "--output", str(tmp_path / "cli_default_out"),
                "--owned-prefix", "s3://s1iv-bkt/ddk",
                "--public-base-url", srv.base_url,
                "--r2-bearer-token-env", "S1IV_WRITE_TOKEN",
                "--release-prefix", "ddk/releases",
                "--pointer-key", "ddk/current.json",
                "--expected-prior-release-id", "absent",
                "--publish",
                "--allow-insecure-http",
                "--format", "json",
            ],
            capture_output=True,
            text=True,
            env=cli_env,
        )
        assert cli_default.returncode == 0, cli_default.stdout + cli_default.stderr
        rep_default = json.loads(cli_default.stdout)
        assert rep_default["decision"] == "passed"
        assert rep_default["metadata"]["publish_external"]["readback"]["verified_members"][0]["verification"] == "head"
        assert not any(
            r["method"] == "GET" and r["range"] is None and r["key"] == key_a for r in srv.requests
        )

        # --skip-member-bytes remains accepted as backward-compatible flag
        srv.objects.pop("ddk/current.json", None)
        cli_compat = subprocess.run(
            [
                sys.executable, "-m", "ddk", "publish-external", str(desc_file),
                "--output", str(tmp_path / "cli_compat_out"),
                "--owned-prefix", "s3://s1iv-bkt/ddk",
                "--public-base-url", srv.base_url,
                "--r2-bearer-token-env", "S1IV_WRITE_TOKEN",
                "--release-prefix", "ddk/releases",
                "--pointer-key", "ddk/current.json",
                "--expected-prior-release-id", "absent",
                "--publish",
                "--skip-member-bytes",
                "--allow-insecure-http",
                "--format", "json",
            ],
            capture_output=True,
            text=True,
            env=cli_env,
        )
        assert cli_compat.returncode == 0, cli_compat.stdout + cli_compat.stderr

        # Contradictory --verify-member-bytes + --skip-member-bytes is rejected cleanly by argparse
        cli_conflict = subprocess.run(
            [
                sys.executable, "-m", "ddk", "publish-external", str(desc_file),
                "--output", str(tmp_path / "cli_conflict_out"),
                "--owned-prefix", "s3://s1iv-bkt/ddk",
                "--publish",
                "--verify-member-bytes",
                "--skip-member-bytes",
            ],
            capture_output=True,
            text=True,
            env=cli_env,
        )
        assert cli_conflict.returncode != 0


def test_ct_s1iv_streaming_file_digest_and_local_storage_range_reads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Streaming file_digest and bounded range reads never call Path.read_bytes() on local Parquet/policy files."""
    from ddk.publication import DryRunObjectStore, _file_sha256, _verify_local_file_digests

    tbl = pa.table({"id": list(range(1000)), "label": [f"row-{i}" for i in range(1000)]})
    pq_info = _parquet_bytes_and_stats(tbl, row_group_size=200)
    local_root = tmp_path / "local_store"
    storage = LocalFilesystemStorageAdapter(local_root)
    pq_key = "tables/items/part.parquet"
    storage.put_bytes(pq_key, pq_info["bytes"])
    pq_file = (local_root / pq_key).resolve()

    policy_file = tmp_path / "policy.json"
    policy_bytes = b'{"policy":"public"}\n'
    policy_file.write_bytes(policy_bytes)

    orig_read_bytes = Path.read_bytes
    forbidden_paths = {pq_file, policy_file.resolve()}

    def _guarded_read_bytes(self: Path) -> bytes:
        if self.resolve() in forbidden_paths:
            raise AssertionError(f"Path.read_bytes() must not buffer {self} into RAM; use streaming file_digest/seek")
        return orig_read_bytes(self)

    monkeypatch.setattr(Path, "read_bytes", _guarded_read_bytes)

    # 1. LocalFilesystemStorageAdapter.head_object + bounded get_bytes(byte_range=...) stream without read_bytes()
    head = storage.head_object(pq_key)
    assert head["size"] == pq_info["size"]
    assert head["etag"] == f'"{pq_info["sha256"]}"'

    tail_start = pq_info["size"] - 64
    tail_slice = storage.get_bytes(pq_key, byte_range=(tail_start, pq_info["size"] - 1))
    assert tail_slice == pq_info["bytes"][tail_start:]
    assert tail_slice.endswith(b"PAR1")

    # 2. _file_sha256 and _verify_local_file_digests stream without read_bytes()
    assert _file_sha256(policy_file) == hashlib.sha256(policy_bytes).hexdigest()
    _verify_local_file_digests(
        pq_file,
        expected_size=pq_info["size"],
        expected_sha256=pq_info["sha256"],
        label="test parquet",
    )
    with pytest.raises(CatalogError, match="failed digest/size verification"):
        _verify_local_file_digests(
            pq_file,
            expected_size=pq_info["size"],
            expected_sha256="0" * 64,
            label="test parquet",
        )

    # 3. DryRunObjectStore.put_file copies and hashes without read_bytes()
    dry_store = DryRunObjectStore(tmp_path / "dry_store")
    meta = dry_store.put_file(pq_key, pq_file, content_type="application/vnd.apache.parquet")
    assert meta["size"] == pq_info["size"]
    assert meta["sha256"] == pq_info["sha256"]
    assert dry_store.head_object(pq_key)["size"] == pq_info["size"]


def test_ct_s1iv_strict_head_headers_and_strong_etag_normalization(tmp_path: Path) -> None:
    """Reject missing/duplicate/non-ASCII Content-Length, duplicate ETag, HTTPException, and weak/malformed ETags."""
    import socket
    from blake3 import blake3

    from ddk.publication import _no_redirect_http_head, _norm_etag, _strong_etags_match

    # 1. _norm_etag and _strong_etags_match unit matrix
    assert _norm_etag('"abc123"') == "abc123"
    assert _norm_etag("abc123") == "abc123"
    assert _norm_etag('  "abc-12"  ') == "abc-12"
    assert _norm_etag("W-not-weak") == "W-not-weak"
    # Weak ETags (RFC 9110) and malformed/double-quoted ETags must return None and never match
    for bad in (None, "", "   ", '""', 'W/"abc"', 'w/"abc"', "W/abc", '""abc""', '"abc', 'abc"', 'a"b'):
        assert _norm_etag(bad) is None, f"Expected None for {bad!r}"
    assert _strong_etags_match('"abc123"', "abc123") is True
    assert _strong_etags_match("abc123", '"abc123"') is True
    assert _strong_etags_match('W/"abc123"', '"abc123"') is False
    assert _strong_etags_match('W/"abc123"', 'W/"abc123"') is False
    assert _strong_etags_match('w/"abc123"', "abc123") is False
    assert _strong_etags_match('""abc123""', "abc123") is False
    assert _strong_etags_match(None, 'W/"abc123"') is False
    assert _strong_etags_match(None, None) is False

    # 2. Wire-level _no_redirect_http_head checks over a raw loopback TCP socket
    def _serve_once(raw_response: bytes) -> str:
        srv_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv_sock.bind(("127.0.0.1", 0))
        srv_sock.listen(1)
        port = srv_sock.getsockname()[1]

        def _worker() -> None:
            try:
                conn, _ = srv_sock.accept()
                try:
                    conn.settimeout(2.0)
                    conn.recv(4096)
                    if raw_response:
                        conn.sendall(raw_response)
                finally:
                    conn.close()
            finally:
                srv_sock.close()

        t = threading.Thread(target=_worker, daemon=True)
        t.start()
        return f"http://127.0.0.1:{port}/tables/items.parquet"

    # 2a. Valid single ASCII Content-Length + single strong ETag succeeds
    ok_url = _serve_once(b'HTTP/1.1 200 OK\r\nContent-Length: 42\r\nETag: "strong-42"\r\nConnection: close\r\n\r\n')
    ok_head = _no_redirect_http_head(ok_url, allow_insecure_http=True)
    assert ok_head["status"] == 200
    assert ok_head["size"] == 42
    assert ok_head["etag"] == '"strong-42"'

    # 2b. Missing Content-Length -> CATALOG-REMOTE-INTEGRITY
    missing_cl_url = _serve_once(b'HTTP/1.1 200 OK\r\nETag: "strong-42"\r\nConnection: close\r\n\r\n')
    with pytest.raises(CatalogError) as missing_cl_exc:
        _no_redirect_http_head(missing_cl_url, allow_insecure_http=True)
    assert missing_cl_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "missing Content-Length" in str(missing_cl_exc.value)

    # 2c. Duplicate identical Content-Length -> CATALOG-REMOTE-INTEGRITY
    dup_same_cl_url = _serve_once(
        b'HTTP/1.1 200 OK\r\nContent-Length: 42\r\nContent-Length: 42\r\nETag: "a"\r\nConnection: close\r\n\r\n'
    )
    with pytest.raises(CatalogError) as dup_same_exc:
        _no_redirect_http_head(dup_same_cl_url, allow_insecure_http=True)
    assert dup_same_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "duplicate Content-Length" in str(dup_same_exc.value)

    # 2d. Duplicate conflicting Content-Length -> CATALOG-REMOTE-INTEGRITY
    dup_diff_cl_url = _serve_once(
        b'HTTP/1.1 200 OK\r\nContent-Length: 42\r\nContent-Length: 99\r\nETag: "a"\r\nConnection: close\r\n\r\n'
    )
    with pytest.raises(CatalogError) as dup_diff_exc:
        _no_redirect_http_head(dup_diff_cl_url, allow_insecure_http=True)
    assert dup_diff_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "duplicate Content-Length" in str(dup_diff_exc.value)

    # 2e. Non-ASCII digit Content-Length (ISO-8859-1 "²" = 0xb2) -> CATALOG-REMOTE-INTEGRITY (not ValueError)
    non_ascii_cl_url = _serve_once(
        b'HTTP/1.1 200 OK\r\nContent-Length: \xb2\r\nETag: "a"\r\nConnection: close\r\n\r\n'
    )
    with pytest.raises(CatalogError) as non_ascii_exc:
        _no_redirect_http_head(non_ascii_cl_url, allow_insecure_http=True)
    assert non_ascii_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "invalid Content-Length" in str(non_ascii_exc.value)

    # 2f. Duplicate ETag headers -> CATALOG-REMOTE-INTEGRITY
    dup_etag_url = _serve_once(
        b'HTTP/1.1 200 OK\r\nContent-Length: 42\r\nETag: "a"\r\nETag: "a"\r\nConnection: close\r\n\r\n'
    )
    with pytest.raises(CatalogError) as dup_etag_exc:
        _no_redirect_http_head(dup_etag_url, allow_insecure_http=True)
    assert dup_etag_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "duplicate ETag" in str(dup_etag_exc.value)

    # 2g. Premature disconnect (http.client.RemoteDisconnected / HTTPException) -> CATALOG-REMOTE-IO
    disconnect_url = _serve_once(b"")
    with pytest.raises(CatalogError) as disc_exc:
        _no_redirect_http_head(disconnect_url, allow_insecure_http=True)
    assert disc_exc.value.code == "CATALOG-REMOTE-IO"

    # 3. End-to-end verify_http_consumer_readback with pinned member["etag"]:
    #    quoted vs unquoted strong ETag passes; weak W/"..." and double-quoted ""..."" fail closed (0 Parquet GETs)
    tbl = pa.table({"id": ["E1", "E2"], "v": [1, 2]})
    pq_info = _parquet_bytes_and_stats(tbl)
    contract = _odcs_contract(
        contract_id="urn:s1iv:contract:etag_test",
        table_name="items",
        columns=[
            {"name": "id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "v", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )
    with _MockS3HttpServer() as srv:
        pq_key = "generations/items/etag01/items.parquet"
        srv.seed(pq_key, pq_info["bytes"], content_type="application/vnd.apache.parquet")
        adapter = CloudflareR2StorageAdapter(bucket="etag-bkt", public_base_url=srv.base_url)
        dest = RemoteDestination(
            owned_prefix="s3://etag-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="items",
                    contract=contract,
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="items",
                            remote_key=pq_key,
                            sha256=pq_info["sha256"],
                            footer_sha256=pq_info["footer_sha256"],
                            size=pq_info["size"],
                            rows=pq_info["rows"],
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "etag_cat",
            dataset="etag-ds",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        publish_and_verify_remote_publication(bundle, storage=adapter, allow_insecure_http=True)

        ptr_doc = json.loads(srv.objects["ddk/current.json"][0].decode("utf-8"))
        man_key = ptr_doc["release_manifest"]["remote_key"]
        man_orig = json.loads(srv.objects[man_key][0].decode("utf-8"))
        fetcher = _build_anonymous_http_fetcher(srv.base_url, allow_insecure_http=True)

        def _pin_member_etag(pinned: str) -> None:
            man_copy = json.loads(json.dumps(man_orig))
            man_copy["logical_tables"][0]["members"][0]["etag"] = pinned
            man_bytes = json.dumps(man_copy, sort_keys=True, separators=(",", ":")).encode("utf-8")
            ptr_copy = dict(ptr_doc)
            ptr_copy["release_manifest"] = {
                **ptr_doc["release_manifest"],
                "size": len(man_bytes),
                "sha256": hashlib.sha256(man_bytes).hexdigest(),
                "blake3": blake3(man_bytes).hexdigest(),
            }
            ptr_bytes = json.dumps(ptr_copy, sort_keys=True, separators=(",", ":")).encode("utf-8")
            srv.seed(man_key, man_bytes, content_type="application/json")
            srv.seed("ddk/current.json", ptr_bytes, content_type="application/json")

        # 3a. Unquoted pinned strong ETag matches quoted server ETag (and vice versa)
        _pin_member_etag(pq_info["sha256"])
        srv.clear_requests()
        rb_ok = verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert rb_ok["verified_members"][0]["verification"] == "head"
        assert not any(r["method"] == "GET" and r["key"] == pq_key for r in srv.requests)

        # 3b. Weak server ETag W/"<sha256>" fails closed against strong pinned ETag
        srv.override_head_etag[pq_key] = f'W/"{pq_info["sha256"]}"'
        srv.clear_requests()
        with pytest.raises(CatalogError) as weak_exc:
            verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert weak_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
        assert not any(r["method"] == "GET" and r["key"] == pq_key for r in srv.requests)

        # 3c. Weak server ETag ALSO fails closed even if manifest pinned W/"<sha256>"
        _pin_member_etag(f'W/"{pq_info["sha256"]}"')
        with pytest.raises(CatalogError) as both_weak_exc:
            verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert both_weak_exc.value.code == "CATALOG-REMOTE-INTEGRITY"

        # 3d. Double-quoted server ETag ""..."" fails closed (no greedy quote stripping)
        _pin_member_etag(pq_info["sha256"])
        srv.override_head_etag[pq_key] = f'""{pq_info["sha256"]}""'
        with pytest.raises(CatalogError) as dbl_quote_exc:
            verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert dbl_quote_exc.value.code == "CATALOG-REMOTE-INTEGRITY"


def test_partitioned_external_table_preserves_partition_values_and_validates_schema(tmp_path: Path) -> None:
    agencies = ("EPA", "DOD", "USDA")
    pq_by_agency = {
        ag: _parquet_bytes_and_stats(
            pa.table({"doc_id": [f"{ag}-1", f"{ag}-2"], "agency_code": [ag, ag], "amount": [100, 200]})
        )
        for ag in agencies
    }
    contract = _odcs_contract(
        contract_id="urn:ddk5k8b:contract:agency_awards",
        table_name="agency_awards",
        columns=[
            {"name": "doc_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "amount", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )

    with _MockS3HttpServer() as srv:
        member_specs = []
        for ag in agencies:
            pq_info = pq_by_agency[ag]
            rkey = f"generations/awards/r1/agency_code={ag}/part.parquet"
            srv.seed(rkey, pq_info["bytes"], content_type="application/vnd.apache.parquet")
            member_specs.append(
                ExternalParquetObjectSpec(
                    table_name="agency_awards",
                    remote_key=rkey,
                    sha256=pq_info["sha256"],
                    footer_sha256=pq_info["footer_sha256"],
                    size=pq_info["size"],
                    rows=pq_info["rows"],
                    partition_values={"agency_code": ag},
                    output_name=f"agency_awards__{ag}",
                )
            )
        srv.clear_requests()

        adapter = CloudflareR2StorageAdapter(bucket="part-bkt", public_base_url=srv.base_url)
        dest = RemoteDestination(
            owned_prefix="s3://part-bkt/ddk",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="agency_awards",
                    contract=contract,
                    partition_keys=("agency_code",),
                    members=tuple(member_specs),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "part_multi_cat",
            dataset="agency-awards-multi",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )

        cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert validate_document(cat_doc, "catalog") == []
        rep_members = cat_doc["representations"][0]["members"]
        assert len(rep_members) == 3
        assert [m["partitionValues"] for m in rep_members] == [{"agency_code": ag} for ag in agencies]
        assert [m["path"] for m in rep_members] == [
            f"{srv.base_url}/generations/awards/r1/agency_code={ag}/part.parquet" for ag in agencies
        ]

        # Schema rejects non-string partitionValues values via catalog.schema.json
        bad_cat = json.loads(json.dumps(cat_doc))
        bad_cat["representations"][0]["members"][0]["partitionValues"] = {"agency_code": 42}
        assert validate_document(bad_cat, "catalog")

        dry = dry_run_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert dry["status"] == "ok"
        assert dry["parquet_upload_count"] == 0
        assert len(dry["parquet_referenced"]) == 3

        pub = publish_and_verify_remote_publication(bundle, storage=adapter, allow_insecure_http=True)
        assert pub["status"] == "committed"

        fetcher = _build_anonymous_http_fetcher(srv.base_url, allow_insecure_http=True)
        rb_head = verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert [m["partition_values"] for m in rb_head["verified_members"]] == [
            {"agency_code": ag} for ag in agencies
        ]
        assert [m["partitionValues"] for m in rb_head["catalog"]["representations"][0]["members"]] == [
            {"agency_code": ag} for ag in agencies
        ]

        rb_range = verify_http_consumer_readback(
            fetcher,
            dest,
            declared_schemas={"agency_awards": contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
        )
        assert [m["partition_values"] for m in rb_range["verified_members"]] == [
            {"agency_code": ag} for ag in agencies
        ]

        # Single-member partitioned subset also preserves members[] + partitionValues
        dest_single = RemoteDestination(
            owned_prefix="s3://part-bkt/ddk-single",
            properties={"public_base_url": srv.base_url},
            release_prefix="ddk-single/releases",
            pointer_key="ddk-single/current.json",
        )
        single_bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="agency_awards",
                    contract=contract,
                    partition_keys=("agency_code",),
                    members=(member_specs[0],),
                )
            ],
            destination=dest_single,
            output_dir=tmp_path / "part_single_cat",
            dataset="agency-awards-single",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        single_cat_doc = json.loads((single_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert validate_document(single_cat_doc, "catalog") == []
        single_rep = single_cat_doc["representations"][0]
        assert len(single_rep["members"]) == 1
        assert single_rep["members"][0]["partitionValues"] == {"agency_code": "EPA"}

        single_dry = dry_run_remote_publication(single_bundle, storage=adapter, allow_insecure_http=True)
        assert single_dry["status"] == "ok"
        single_pub = publish_and_verify_remote_publication(single_bundle, storage=adapter, allow_insecure_http=True)
        assert single_pub["status"] == "committed"
        single_rb = verify_http_consumer_readback(
            fetcher,
            dest_single,
            declared_schemas={"agency_awards": contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
        )
        assert [m["partition_values"] for m in single_rb["verified_members"]] == [{"agency_code": "EPA"}]
        _, _, _, _, resolved_sources = _resolve_representation_sources(
            single_bundle.catalog_dir,
            load_catalog_artifacts(single_bundle.catalog_dir),
            "agency-awards",
            None,
            None,
            allow_insecure_http=True,
        )
        assert len(resolved_sources) == 1
        assert resolved_sources[0]["url"] == single_rep["members"][0]["path"]


def test_catalog_schema_source_mode_conditional_member_sha256() -> None:
    src_ref = {"uri": "https://example.org/c.json", "sha256": "a" * 64}
    base_doc = {
        "kind": "catalog",
        "specVersion": "0.1",
        "version": "0.1.0",
        "id": "urn:test:cat:sourcemode",
        "project": {"id": "urn:test:proj:sourcemode", "version": "1.0.0"},
        "audience": "local",
        "sourceInventory": [{"uri": "https://example.org/proj.json", "sha256": "a" * 64, "role": "project"}],
        "adapters": [],
        "products": [
            {
                "id": "urn:test:prod:sourcemode",
                "alias": "prod1",
                "version": "1.0.0",
                "definition": src_ref,
                "ports": [
                    {"product": "prod1", "direction": "output", "port": "out1", "version": "1.0.0", "dataset": "ds1"}
                ],
            }
        ],
        "datasets": [
            {
                "id": "urn:test:ds:sourcemode",
                "alias": "ds1",
                "role": "source_record",
                "origin": "publisher",
                "definition": {
                    "contractId": "urn:test:c:1",
                    "version": "1.0.0",
                    "object": "ds1",
                    "source": src_ref,
                },
            }
        ],
        "identities": [],
        "relationships": [],
        "recipes": [],
        "productions": [],
        "files": [],
        "concepts": [],
        "sources": [],
        "versions": [],
        "representations": [
            {
                "id": "urn:test:rep:sourcemode",
                "version": "urn:test:ver:sourcemode",
                "kind": "file",
                "availability": "available",
                "location": "https://example.org/live",
                "mediaType": "application/vnd.apache.parquet",
                "record": {"uri": "https://example.org/meta.json"},
                "members": [{"path": "https://example.org/live/part.parquet"}],
            }
        ],
        "releases": [],
        "selections": [],
        "runs": [],
        "checks": [],
    }

    # 1. Omitted sourceMode + missing member.sha256 FAILS validation
    issues_omitted = validate_document(base_doc, "catalog")
    assert issues_omitted and any("sha256" in issue.message for issue in issues_omitted)

    # 2. Explicit sourceMode="pinned" + missing member.sha256 FAILS validation
    pinned_missing = json.loads(json.dumps(base_doc))
    pinned_missing["representations"][0]["sourceMode"] = "pinned"
    issues_pinned = validate_document(pinned_missing, "catalog")
    assert issues_pinned and any("sha256" in issue.message for issue in issues_pinned)

    # 3. Explicit sourceMode="pinned" + valid member.sha256 PASSES
    pinned_ok = json.loads(json.dumps(pinned_missing))
    pinned_ok["representations"][0]["members"][0]["sha256"] = "b" * 64
    assert validate_document(pinned_ok, "catalog") == []

    # 4. sourceMode="live_external" + missing member.sha256 PASSES
    live_ok = json.loads(json.dumps(base_doc))
    live_ok["representations"][0]["sourceMode"] = "live_external"
    assert validate_document(live_ok, "catalog") == []

    # 5. sourceMode="live_external" + bad member.sha256 FAILS
    live_bad_sha = json.loads(json.dumps(live_ok))
    live_bad_sha["representations"][0]["members"][0]["sha256"] = "not-a-sha256"
    assert validate_document(live_bad_sha, "catalog")

    # 6. sourceMode="live_external" + valid member.sha256 PASSES
    live_with_sha = json.loads(json.dumps(live_ok))
    live_with_sha["representations"][0]["members"][0]["sha256"] = "c" * 64
    assert validate_document(live_with_sha, "catalog") == []

    # 7. Invalid sourceMode enum value FAILS
    bad_mode = json.loads(json.dumps(live_ok))
    bad_mode["representations"][0]["sourceMode"] = "mutable_magic"
    assert validate_document(bad_mode, "catalog")


def test_e2e_live_external_in_place_mutation_and_zero_copy(tmp_path: Path) -> None:
    v1_tbl = pa.table(
        {
            "hearing_id": pa.array(["H-1", "H-2"], type=pa.string()),
            "title": pa.array(["Initial Hearing A", "Initial Hearing B"], type=pa.string()),
            "congress": pa.array([119, 119], type=pa.int64()),
        }
    )
    v2_tbl = pa.table(
        {
            "hearing_id": pa.array(["H-1", "H-2", "H-3", "H-4"], type=pa.string()),
            "title": pa.array(
                ["Updated Hearing A", "Initial Hearing B", "New Hearing C", "New Hearing D"],
                type=pa.string(),
            ),
            "congress": pa.array([119, 119, 120, 120], type=pa.int64()),
        }
    )
    v1_pq = _parquet_bytes_and_stats(v1_tbl)
    v2_pq = _parquet_bytes_and_stats(v2_tbl)
    assert v1_pq["size"] != v2_pq["size"]

    part_a_v1 = _parquet_bytes_and_stats(
        pa.table(
            {
                "hearing_id": pa.array(["P-1"], type=pa.string()),
                "title": pa.array(["Shard A v1"], type=pa.string()),
                "congress": pa.array([119], type=pa.int64()),
            }
        )
    )
    part_b_v1 = _parquet_bytes_and_stats(
        pa.table(
            {
                "hearing_id": pa.array(["P-2"], type=pa.string()),
                "title": pa.array(["Shard B v1"], type=pa.string()),
                "congress": pa.array([119], type=pa.int64()),
            }
        )
    )
    part_b_v2 = _parquet_bytes_and_stats(
        pa.table(
            {
                "hearing_id": pa.array(["P-2", "P-3"], type=pa.string()),
                "title": pa.array(["Shard B v2", "Shard B v2 extra"], type=pa.string()),
                "congress": pa.array([120, 120], type=pa.int64()),
            }
        )
    )

    contract = _odcs_contract(
        contract_id="urn:live:contract:hearings",
        table_name="hearings",
        columns=[
            {"name": "hearing_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )
    shard_contract = _odcs_contract(
        contract_id="urn:live:contract:shard_hearings",
        table_name="shard_hearings",
        columns=[
            {"name": "hearing_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "congress", "logicalType": "integer", "physicalType": "int64", "required": True},
        ],
    )

    lock = threading.RLock()
    objects: dict[str, tuple[bytes, str, str]] = {}
    put_log: list[str] = []

    class _LiveHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _key(self) -> str:
            return unquote(self.path.split("?", 1)[0]).lstrip("/")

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
            with lock:
                item = objects.get(key)
            if item is None:
                self._send(404)
                return
            raw, ctype, etag = item
            self._send(200, headers={"ETag": etag, "Content-Type": ctype, "Content-Length": str(len(raw))})

        def do_GET(self) -> None:
            key = self._key()
            with lock:
                item = objects.get(key)
            if item is None:
                self._send(404, b"not found")
                return
            raw, ctype, etag = item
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

        def do_PUT(self) -> None:
            key = self._key()
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length) if length > 0 else b""
            if_none_match = self.headers.get("If-None-Match")
            if_match = self.headers.get("If-Match")
            ctype = self.headers.get("Content-Type") or "application/octet-stream"
            with lock:
                put_log.append(key)
                existing = objects.get(key)
                if if_none_match == "*" and existing is not None:
                    self._send(412, b"exists")
                    return
                if if_match is not None and (existing is None or existing[2] != if_match):
                    self._send(412, b"mismatch")
                    return
                etag = f'"{hashlib.sha256(body).hexdigest()}"'
                objects[key] = (body, ctype, etag)
            self._send(200, b"", headers={"ETag": etag})

    class _ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    httpd = _ThreadedServer(("127.0.0.1", 0), _LiveHandler)
    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    srv_thread.start()
    base_url = f"http://{httpd.server_address[0]}:{httpd.server_address[1]}"

    try:
        live_key = "live/hearings.parquet"
        shard_a_key = "live/shards/year=2025/part.parquet"
        shard_b_key = "live/shards/year=2026/part.parquet"
        with lock:
            objects[live_key] = (v1_pq["bytes"], "application/vnd.apache.parquet", '"etag-v1"')
            objects[shard_a_key] = (part_a_v1["bytes"], "application/vnd.apache.parquet", '"etag-a-v1"')
            objects[shard_b_key] = (part_b_v1["bytes"], "application/vnd.apache.parquet", '"etag-b-v1"')

        adapter = CloudflareR2StorageAdapter(bucket="live-bkt", public_base_url=base_url)
        dest = RemoteDestination(
            owned_prefix="s3://live-bkt/ddk",
            properties={"public_base_url": base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )

        # Build via descriptor without member sha256/size/rows in live_external mode; verify determinism
        descriptor = {
            "dataset": "live-hearings",
            "source_mode": "live_external",
            "tables": [
                {
                    "table_name": "hearings",
                    "contract": contract,
                    "remote_key": live_key,
                },
                {
                    "table_name": "shard_hearings",
                    "contract": shard_contract,
                    "partition_keys": ["year"],
                    "members": [
                        {
                            "remote_key": shard_a_key,
                            "partition_values": {"year": "2025"},
                            "output_name": "shard_hearings__2025",
                        },
                        {
                            "remote_key": shard_b_key,
                            "partition_values": {"year": "2026"},
                            "output_name": "shard_hearings__2026",
                        },
                    ],
                },
            ],
        }
        bundle1 = build_external_generation_bundle(
            descriptor=descriptor,
            destination=dest,
            output_dir=tmp_path / "live_cat_1",
            observed_at="2026-12-03T00:00:00Z",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        bundle2 = build_external_generation_bundle(
            descriptor=descriptor,
            destination=dest,
            output_dir=tmp_path / "live_cat_2",
            observed_at="2026-12-03T00:00:00Z",
            expected_prior_release_id=None,
            storage=adapter,
            allow_insecure_http=True,
        )
        assert bundle1.release_id == bundle2.release_id
        assert bundle1.catalog_sha256 == bundle2.catalog_sha256
        assert bundle1.lock_sha256 == bundle2.lock_sha256

        cat_doc = json.loads((bundle1.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert validate_document(cat_doc, "catalog") == []
        reps_by_loc = {r["location"]: r for r in cat_doc["representations"]}
        single_rep = reps_by_loc[f"{base_url}/{live_key}"]
        assert single_rep["sourceMode"] == "live_external"
        assert "byteSize" not in single_rep
        assert "rowCount" not in single_rep

        multi_rep = reps_by_loc[base_url]
        assert multi_rep["sourceMode"] == "live_external"
        assert all("sha256" not in m for m in multi_rep["members"])

        dry = dry_run_remote_publication(bundle1, storage=adapter, allow_insecure_http=True)
        assert dry["status"] == "ok"
        assert dry["parquet_upload_count"] == 0

        pub = publish_and_verify_remote_publication(bundle1, storage=adapter, allow_insecure_http=True)
        assert pub["status"] == "committed"
        assert pub["parquet_upload_count"] == 0
        assert not any(k.endswith(".parquet") for k in put_log)

        fetcher = _build_anonymous_http_fetcher(base_url, allow_insecure_http=True)
        rb_v1 = verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert len(rb_v1["verified_members"]) == 3
        assert rb_v1["verified_members"][0]["size"] == v1_pq["size"]
        assert rb_v1["verified_members"][0]["etag"] == '"etag-v1"'
        assert rb_v1["verified_members"][0]["source_mode"] == "live_external"

        # verify_member_bytes=True MUST fail closed on live_external
        with pytest.raises(ValueError, match="live_external"):
            verify_http_consumer_readback(fetcher, dest, verify_member_bytes=True, allow_insecure_http=True)

        # Mount catalog artifacts and read v1 rows via serve_catalog_browse + serve_catalog_read
        browse = serve_catalog_browse(bundle1.catalog_dir, expected_lock_sha256=bundle1.lock_sha256)
        assert all(r["sourceMode"] == "live_external" for r in browse["representations"])

        read_v1 = serve_catalog_read(
            bundle1.catalog_dir,
            expected_lock_sha256=bundle1.lock_sha256,
            dataset="hearings",
            allow_insecure_http=True,
        )
        assert read_v1["status"] == "ok"
        assert read_v1["consumed"]["sourceMode"] == "live_external"
        assert read_v1["total"] == 2
        assert read_v1["rows"] == [
            {"hearing_id": "H-1", "title": "Initial Hearing A", "congress": 119},
            {"hearing_id": "H-2", "title": "Initial Hearing B", "congress": 119},
        ]

        shard_read_v1 = serve_catalog_read(
            bundle1.catalog_dir,
            expected_lock_sha256=bundle1.lock_sha256,
            dataset="shard-hearings",
            allow_insecure_http=True,
        )
        assert shard_read_v1["status"] == "ok"
        assert shard_read_v1["total"] == 2

        # Mutate upstream Parquet files IN PLACE (new byte sizes, new row counts, new ETags) WITHOUT republishing!
        with lock:
            objects[live_key] = (v2_pq["bytes"], "application/vnd.apache.parquet", '"etag-v2"')
            objects[shard_b_key] = (part_b_v2["bytes"], "application/vnd.apache.parquet", '"etag-b-v2"')

        # Without republishing catalog, serve_catalog_read returns v2 rows!
        read_v2 = serve_catalog_read(
            bundle1.catalog_dir,
            expected_lock_sha256=bundle1.lock_sha256,
            dataset="hearings",
            allow_insecure_http=True,
        )
        assert read_v2["status"] == "ok"
        assert read_v2["consumed"]["sourceMode"] == "live_external"
        assert read_v2["total"] == 4
        assert read_v2["telemetry"]["fileBytes"] == v2_pq["size"]
        assert read_v2["rows"] == [
            {"hearing_id": "H-1", "title": "Updated Hearing A", "congress": 119},
            {"hearing_id": "H-2", "title": "Initial Hearing B", "congress": 119},
            {"hearing_id": "H-3", "title": "New Hearing C", "congress": 120},
            {"hearing_id": "H-4", "title": "New Hearing D", "congress": 120},
        ]

        shard_read_v2 = serve_catalog_read(
            bundle1.catalog_dir,
            expected_lock_sha256=bundle1.lock_sha256,
            dataset="shard-hearings",
            allow_insecure_http=True,
        )
        assert shard_read_v2["status"] == "ok"
        assert [r["hearing_id"] for r in shard_read_v2["rows"]] == ["P-1", "P-2", "P-3"]

        # Without republishing catalog, verify_http_consumer_readback succeeds (both default & declared_schemas range)
        rb_v2 = verify_http_consumer_readback(fetcher, dest, allow_insecure_http=True)
        assert rb_v2["verified_members"][0]["size"] == v2_pq["size"]
        assert rb_v2["verified_members"][0]["etag"] == '"etag-v2"'
        assert rb_v2["verified_members"][2]["size"] == part_b_v2["size"]
        assert rb_v2["verified_members"][2]["etag"] == '"etag-b-v2"'

        rb_v2_schema = verify_http_consumer_readback(
            fetcher,
            dest,
            declared_schemas={"hearings": contract, "shard_hearings": shard_contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
        )
        assert rb_v2_schema["verified_schemas"]["hearings"]["files_checked"] == 1
        assert rb_v2_schema["verified_schemas"]["shard_hearings"]["files_checked"] == 2
        assert rb_v2_schema["verified_members"][0]["size"] == v2_pq["size"]
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_e2e_live_external_cross_origin_catalog_bucket(tmp_path: Path) -> None:
    docket_v1 = _parquet_bytes_and_stats(
        pa.table({"docket_id": pa.array(["EPA-1", "FDA-1"], type=pa.string()), "agency_code": pa.array(["EPA", "FDA"], type=pa.string())})
    )
    docket_v2 = _parquet_bytes_and_stats(
        pa.table({"docket_id": pa.array(["EPA-1", "FDA-1", "DOE-1"], type=pa.string()), "agency_code": pa.array(["EPA", "FDA", "DOE"], type=pa.string())})
    )
    c_epa_v1 = _parquet_bytes_and_stats(
        pa.table({"comment_id": pa.array(["C-1"], type=pa.string()), "body": pa.array(["EPA v1"], type=pa.string())})
    )
    c_fda_v1 = _parquet_bytes_and_stats(
        pa.table({"comment_id": pa.array(["C-2"], type=pa.string()), "body": pa.array(["FDA v1"], type=pa.string())})
    )
    c_fda_v2 = _parquet_bytes_and_stats(
        pa.table({"comment_id": pa.array(["C-2", "C-3"], type=pa.string()), "body": pa.array(["FDA v2", "FDA v2 extra"], type=pa.string())})
    )

    docket_contract = _odcs_contract(
        contract_id="urn:live:contract:dockets",
        table_name="dockets",
        columns=[
            {"name": "docket_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    comment_contract = _odcs_contract(
        contract_id="urn:live:contract:comments",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "body", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )

    with _MockS3HttpServer(require_user_agent=True) as up_srv, _MockS3HttpServer(write_bearer_token="CAT_TOK") as cat_srv:
        up_srv.seed("dockets.parquet", docket_v1["bytes"], content_type="application/vnd.apache.parquet")
        up_srv.seed("comments/agency=EPA/part-0.parquet", c_epa_v1["bytes"], content_type="application/vnd.apache.parquet")
        up_srv.seed("comments/agency=FDA/part-0.parquet", c_fda_v1["bytes"], content_type="application/vnd.apache.parquet")

        cat_adapter = CloudflareR2StorageAdapter(
            bucket="cat-bkt",
            public_base_url=cat_srv.base_url,
            bearer_token="CAT_TOK",
        )
        dest = RemoteDestination(
            owned_prefix="s3://cat-bkt/ddk",
            properties={"public_base_url": cat_srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        tables = [
            ExternalTableSpec(
                table_name="dockets",
                contract=docket_contract,
                source_mode="live_external",
                members=(
                    ExternalParquetObjectSpec(
                        table_name="dockets",
                        remote_key="dockets.parquet",
                        url=f"{up_srv.base_url}/dockets.parquet",
                        allow_insecure_http=True,
                    ),
                ),
            ),
            ExternalTableSpec(
                table_name="comments",
                contract=comment_contract,
                source_mode="live_external",
                partition_keys=("agency",),
                members=(
                    ExternalParquetObjectSpec(
                        table_name="comments",
                        remote_key="comments/agency=EPA/part-0.parquet",
                        url=f"{up_srv.base_url}/comments/agency=EPA/part-0.parquet",
                        partition_values={"agency": "EPA"},
                        output_name="comments__0",
                        allow_insecure_http=True,
                    ),
                    ExternalParquetObjectSpec(
                        table_name="comments",
                        remote_key="comments/agency=FDA/part-0.parquet",
                        url=f"{up_srv.base_url}/comments/agency=FDA/part-0.parquet",
                        partition_values={"agency": "FDA"},
                        output_name="comments__1",
                        allow_insecure_http=True,
                    ),
                ),
            ),
        ]

        bundle = build_external_generation_bundle(
            tables=tables,
            destination=dest,
            output_dir=tmp_path / "cat",
            observed_at="2026-12-03T00:00:00Z",
            expected_prior_release_id=None,
            storage=cat_adapter,
            allow_insecure_http=True,
            user_agent="ddk-bridge-test/1.0",
        )
        assert not any(k.endswith(".parquet") for k in cat_srv.objects)
        cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert validate_document(cat_doc, "catalog") == []
        comments_rep = next(r for r in cat_doc["representations"] if r.get("members"))
        assert comments_rep["location"] == up_srv.base_url
        assert comments_rep["sourceMode"] == "live_external"

        dry = dry_run_remote_publication(
            bundle,
            storage=cat_adapter,
            allow_insecure_http=True,
            user_agent="ddk-bridge-test/1.0",
        )
        assert dry["status"] == "ok"
        assert dry["parquet_upload_count"] == 0

        pub = publish_and_verify_remote_publication(
            bundle,
            storage=cat_adapter,
            allow_insecure_http=True,
            declared_schemas={"dockets": docket_contract, "comments": comment_contract},
            schema_readback_mode="range",
            user_agent="ddk-bridge-test/1.0",
        )
        assert pub["status"] == "committed"
        assert pub["parquet_upload_count"] == 0
        assert not any(k.endswith(".parquet") for k in cat_srv.objects)

        # Mutate upstream files on up_srv WITHOUT republishing catalog
        up_srv.seed("dockets.parquet", docket_v2["bytes"], content_type="application/vnd.apache.parquet")
        up_srv.seed("comments/agency=FDA/part-0.parquet", c_fda_v2["bytes"], content_type="application/vnd.apache.parquet")

        read_dockets = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="dockets",
            allow_insecure_http=True,
        )
        assert [r["docket_id"] for r in read_dockets["rows"]] == ["EPA-1", "FDA-1", "DOE-1"]

        read_comments = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="comments",
            allow_insecure_http=True,
        )
        assert [r["comment_id"] for r in read_comments["rows"]] == ["C-1", "C-2", "C-3"]

        fetcher = _build_anonymous_http_fetcher(
            cat_srv.base_url,
            allow_insecure_http=True,
            user_agent="ddk-bridge-test/1.0",
        )
        rb = verify_http_consumer_readback(
            fetcher,
            dest,
            declared_schemas={"dockets": docket_contract, "comments": comment_contract},
            schema_readback_mode="range",
            allow_insecure_http=True,
            user_agent="ddk-bridge-test/1.0",
        )
        assert len(rb["verified_members"]) == 3
        assert rb["verified_members"][0]["size"] == docket_v2["size"]
        assert rb["verified_members"][2]["size"] == c_fda_v2["size"]


def test_hive_partition_key_schema_parity_and_iceberg_spec(tmp_path: Path) -> None:
    # Physical Parquet intentionally omits Hive partition column `agency_code`.
    raw_tbl = pa.table({
        "comment_id": pa.array(["C-1"], type=pa.string()),
        "title": pa.array(["Clean Air Rule"], type=pa.string()),
    })
    raw_info = _parquet_bytes_and_stats(raw_tbl)
    pq_path = tmp_path / "comments_part.parquet"
    pq_path.write_bytes(raw_info["bytes"])

    # Non-trailing position (`agency_code` declared in the middle of ODCS properties) + trailing v2 contract.
    mid_contract = _odcs_contract(
        contract_id="urn:hive:contract:comments_mid",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    assert verify_parquet_schema_parity(
        pq_path, mid_contract, table_name="comments", partition_keys=("agency_code",)
    )["status"] == "passed"

    # MANAGED_SCHEMA_V3 profile (`Utf8` + `decimal128`) with omitted Hive partition key also passes.
    v3_tbl = pa.table({
        "comment_id": pa.array(["C-1"], type=pa.string()),
        "score": pa.array([Decimal("1.25")], type=pa.decimal128(10, 2)),
    })
    v3_path = tmp_path / "comments_v3.parquet"
    v3_path.write_bytes(_parquet_bytes_and_stats(v3_tbl)["bytes"])
    v3_contract = _odcs_contract(
        contract_id="urn:hive:contract:comments_v3",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "Utf8", "required": True},
            {"name": "score", "logicalType": "number", "physicalType": "decimal128(10,2)", "required": True},
            {"name": "agency_code", "logicalType": "string", "physicalType": "Utf8", "required": True},
        ],
    )
    v3_res = verify_parquet_schema_parity(
        v3_path, v3_contract, table_name="comments", profile=MANAGED_SCHEMA_V3, partition_keys=("agency_code",)
    )
    assert v3_res["status"] == "passed"
    assert v3_res["profile"] == MANAGED_SCHEMA_V3

    # Fail closed: omitting a non-partition column still fails even when partition_keys is supplied.
    missing_non_part = _odcs_contract(
        contract_id="urn:hive:contract:missing_col",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "body", "logicalType": "string", "physicalType": "string", "required": False},
            {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    with pytest.raises(CatalogError, match="missing") as missing_exc:
        verify_parquet_schema_parity(
            pq_path, missing_non_part, table_name="comments", partition_keys=("agency_code",)
        )
    assert missing_exc.value.code == "CATALOG-SCHEMA-PARITY"

    # Fail closed: physical columns out of declared order still fail strict order checks (v3 + batch).
    swapped_v3_tbl = pa.table({
        "score": pa.array([Decimal("1.25")], type=pa.decimal128(10, 2)),
        "comment_id": pa.array(["C-1"], type=pa.string()),
    })
    swapped_v3_path = tmp_path / "comments_v3_swapped.parquet"
    swapped_v3_path.write_bytes(_parquet_bytes_and_stats(swapped_v3_tbl)["bytes"])
    with pytest.raises(CatalogError) as order_exc:
        verify_parquet_schema_parity(
            swapped_v3_path,
            v3_contract,
            table_name="comments",
            profile=MANAGED_SCHEMA_V3,
            check_column_order=True,
            partition_keys=("agency_code",),
        )
    assert order_exc.value.code == "CATALOG-SCHEMA-PARITY"
    assert verify_parquet_schema_parity(
        swapped_v3_path,
        v3_contract,
        table_name="comments",
        profile=MANAGED_SCHEMA_V3,
        check_column_order=False,
        partition_keys=("agency_code",),
    )["status"] == "passed"

    # Fail closed: declaring Hive partition column as integer instead of string fails parity.
    int_part_contract = _odcs_contract(
        contract_id="urn:hive:contract:int_part",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "agency_code", "logicalType": "integer", "physicalType": "int64", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    with pytest.raises(CatalogError) as int_exc:
        verify_parquet_schema_parity(
            pq_path, int_part_contract, table_name="comments", partition_keys=("agency_code",)
        )
    assert int_exc.value.code == "CATALOG-SCHEMA-PARITY"

    # Batch parity: passes with partition_keys_by_table, fails without it or when physical order differs.
    batch_res = verify_parquet_schema_parity(
        {"comments": mid_contract},
        {"comments": raw_info["bytes"]},
        partition_keys_by_table={"comments": ("agency_code",)},
    )
    assert batch_res["comments"]["columns"] == ["comment_id", "agency_code", "title"]
    swapped_batch_info = _parquet_bytes_and_stats(
        pa.table({
            "title": pa.array(["Clean Air Rule"], type=pa.string()),
            "comment_id": pa.array(["C-1"], type=pa.string()),
        })
    )
    with pytest.raises(CatalogError, match="column order differs") as batch_order_exc:
        verify_parquet_schema_parity(
            {"comments": mid_contract},
            {"comments": swapped_batch_info["bytes"]},
            partition_keys_by_table={"comments": ("agency_code",)},
        )
    assert batch_order_exc.value.code == "CATALOG-PUBLICATION-SCHEMA"
    with pytest.raises(CatalogError) as no_pkeys_exc:
        verify_parquet_schema_parity({"comments": mid_contract}, {"comments": raw_info["bytes"]})
    assert no_pkeys_exc.value.code == "CATALOG-PUBLICATION-SCHEMA"

    # End-to-end live_external bundle + public disclosure + Iceberg partition spec.
    trailing_contract = _odcs_contract(
        contract_id="urn:hive:contract:comments_trailing",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    with _MockS3HttpServer(require_user_agent=True) as up_srv, _MockS3HttpServer(write_bearer_token="CAT_TOK") as cat_srv:
        up_srv.seed("comments/agency=EPA/part-0.parquet", raw_info["bytes"], content_type="application/vnd.apache.parquet")
        cat_adapter = CloudflareR2StorageAdapter(
            bucket="cat-bkt",
            public_base_url=cat_srv.base_url,
            bearer_token="CAT_TOK",
        )
        dest = RemoteDestination(
            owned_prefix="s3://cat-bkt/ddk",
            properties={"public_base_url": cat_srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="comments",
                    contract=trailing_contract,
                    source_mode="live_external",
                    partition_keys=("agency_code",),
                    members=(
                        ExternalParquetObjectSpec(
                            table_name="comments",
                            remote_key="comments/agency=EPA/part-0.parquet",
                            url=f"{up_srv.base_url}/comments/agency=EPA/part-0.parquet",
                            partition_values={"agency_code": "EPA"},
                            output_name="comments__0",
                            allow_insecure_http=True,
                        ),
                    ),
                )
            ],
            destination=dest,
            output_dir=tmp_path / "cat",
            audience="public",
            observed_at="2026-12-03T00:00:00Z",
            expected_prior_release_id=None,
            storage=cat_adapter,
            allow_insecure_http=True,
            user_agent="ddk-bridge-test/1.0",
        )
        cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
        assert validate_document(cat_doc, "catalog") == []
        disclosed_paths = cat_doc["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]["comments"]
        assert [{"field": "agency_code"}] in disclosed_paths

        ice_doc = json.loads(bundle.iceberg_snapshots[0].metadata_bytes.decode("utf-8"))
        assert ice_doc["partition-specs"] == [
            {
                "spec-id": 0,
                "fields": [
                    {
                        "source-id": 3,
                        "field-id": 1000,
                        "name": "agency_code",
                        "transform": "identity",
                    }
                ],
            }
        ]


def test_no_redirect_http_head_retries_transient_5xx_only() -> None:
    from ddk.publication import _no_redirect_http_head

    class _SeqHeadHandler(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self) -> None:
            seq: list[tuple[int, dict[str, str]]] = self.server.responses  # type: ignore[attr-defined]
            self.server.calls += 1  # type: ignore[attr-defined]
            idx = min(self.server.calls - 1, len(seq) - 1)  # type: ignore[attr-defined]
            code, hdrs = seq[idx]
            self.send_response(code)
            for k, v in hdrs.items():
                self.send_header(k, v)
            self.end_headers()

        def log_message(self, format: str, *args: Any) -> None:
            return

    def _run_seq(responses: list[tuple[int, dict[str, str]]], **head_kwargs: Any) -> tuple[int, Any]:
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _SeqHeadHandler)
        srv.responses = responses  # type: ignore[attr-defined]
        srv.calls = 0  # type: ignore[attr-defined]
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{srv.server_address[1]}/part-0.parquet"
            res = _no_redirect_http_head(url, allow_insecure_http=True, **head_kwargs)
            return srv.calls, res  # type: ignore[attr-defined]
        except Exception as exc:
            return srv.calls, exc  # type: ignore[attr-defined]
        finally:
            srv.shutdown()
            srv.server_close()

    # 500 followed by 200 succeeds on retry
    calls, ok_res = _run_seq(
        [(500, {}), (200, {"Content-Length": "42", "ETag": '"ok-42"'})]
    )
    assert calls == 2
    assert isinstance(ok_res, dict) and ok_res["status"] == 200 and ok_res["size"] == 42

    # Persistent 503 fails after max_attempts with CATALOG-REMOTE-IO
    calls, err_503 = _run_seq([(503, {})], max_attempts=3)
    assert calls == 3
    assert isinstance(err_503, CatalogError) and err_503.code == "CATALOG-REMOTE-IO"
    assert "HTTP 503" in str(err_503)

    # 302 redirect and 404 do not retry
    calls, err_302 = _run_seq([(302, {"Location": "http://127.0.0.1/other"})], max_attempts=3)
    assert calls == 1
    assert isinstance(err_302, CatalogError) and err_302.code == "CATALOG-REMOTE-REDIRECT"

    calls, err_404 = _run_seq([(404, {})], max_attempts=3)
    assert calls == 1
    assert isinstance(err_404, CatalogError) and err_404.code == "CATALOG-REMOTE-IO"
    assert "HTTP 404" in str(err_404)


def test_python_serve_catalog_read_hive_partition_pruning_and_synthesis(tmp_path: Path) -> None:
    epa_pq = _parquet_bytes_and_stats(
        pa.table({"comment_id": pa.array(["E-1", "E-2"], type=pa.string()), "title": pa.array(["Air", "Water"], type=pa.string())})
    )
    fda_pq = _parquet_bytes_and_stats(
        pa.table({"comment_id": pa.array(["F-1"], type=pa.string()), "title": pa.array(["Food"], type=pa.string())})
    )
    contract = _odcs_contract(
        contract_id="urn:hive:contract:py_read_comments",
        table_name="comments",
        columns=[
            {"name": "comment_id", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "title", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "agency_code", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )

    with _MockS3HttpServer() as up_srv, _MockS3HttpServer(write_bearer_token="CAT_TOK") as cat_srv:
        up_srv.seed("comments/agency_code=EPA/part-0.parquet", epa_pq["bytes"], content_type="application/vnd.apache.parquet")
        up_srv.seed("comments/agency_code=FDA/part-0.parquet", fda_pq["bytes"], content_type="application/vnd.apache.parquet")
        cat_adapter = CloudflareR2StorageAdapter(
            bucket="cat-bkt",
            public_base_url=cat_srv.base_url,
            bearer_token="CAT_TOK",
        )
        dest = RemoteDestination(
            owned_prefix="s3://cat-bkt/ddk",
            properties={"public_base_url": cat_srv.base_url},
            release_prefix="ddk/releases",
            pointer_key="ddk/current.json",
        )
        members = (
            ExternalParquetObjectSpec(
                table_name="comments",
                remote_key="comments/agency_code=EPA/part-0.parquet",
                url=f"{up_srv.base_url}/comments/agency_code=EPA/part-0.parquet",
                partition_values={"agency_code": "EPA"},
                output_name="comments__0",
                allow_insecure_http=True,
            ),
            ExternalParquetObjectSpec(
                table_name="comments",
                remote_key="comments/agency_code=FDA/part-0.parquet",
                url=f"{up_srv.base_url}/comments/agency_code=FDA/part-0.parquet",
                partition_values={"agency_code": "FDA"},
                output_name="comments__1",
                allow_insecure_http=True,
            ),
        )
        bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="comments",
                    contract=contract,
                    source_mode="live_external",
                    partition_keys=("agency_code",),
                    members=members,
                )
            ],
            destination=dest,
            output_dir=tmp_path / "cat",
            audience="public",
            observed_at="2026-12-03T00:00:00Z",
            expected_prior_release_id=None,
            storage=cat_adapter,
            allow_insecure_http=True,
        )

        # 1. Unfiltered read synthesizes `agency_code` onto every row.
        unfiltered = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="comments",
            allow_insecure_http=True,
        )
        assert unfiltered["status"] == "ok"
        assert unfiltered["rows"] == [
            {"comment_id": "E-1", "title": "Air", "agency_code": "EPA"},
            {"comment_id": "E-2", "title": "Water", "agency_code": "EPA"},
            {"comment_id": "F-1", "title": "Food", "agency_code": "FDA"},
        ]

        # 2. Read both footers, then scan only EPA's row group.
        up_srv.requests.clear()
        epa_only = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="comments",
            filters=[{"column": "agency_code", "op": "eq", "value": "EPA"}],
            allow_insecure_http=True,
        )
        assert epa_only["status"] == "ok"
        assert epa_only["telemetry"]["shardsRead"] == 2
        assert epa_only["telemetry"]["rowGroupsScanned"] == 1
        assert [r["comment_id"] for r in epa_only["rows"]] == ["E-1", "E-2"]
        assert all(r["agency_code"] == "EPA" for r in epa_only["rows"])
        assert all(any(code in req["key"] for req in up_srv.requests) for code in ("EPA", "FDA"))

        # 3. Partition-only column projection returns synthesized partition values.
        part_proj = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="comments",
            columns=["agency_code"],
            filters=[{"column": "agency_code", "op": "eq", "value": "EPA"}],
            allow_insecure_http=True,
        )
        assert part_proj["rows"] == [{"agency_code": "EPA"}, {"agency_code": "EPA"}]

        # 4. Sort on partition column desc puts FDA first.
        sorted_desc = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="comments",
            sort=[{"column": "agency_code", "direction": "desc"}],
            allow_insecure_http=True,
        )
        assert [r["agency_code"] for r in sorted_desc["rows"]] == ["FDA", "EPA", "EPA"]

        # 5. Non-matching partition value skips all row groups after both footers.
        up_srv.requests.clear()
        empty_res = serve_catalog_read(
            bundle.catalog_dir,
            expected_lock_sha256=bundle.lock_sha256,
            dataset="comments",
            filters=[{"column": "agency_code", "op": "eq", "value": "MISSING"}],
            allow_insecure_http=True,
        )
        assert empty_res["outcome"] == "exhausted_empty"
        assert empty_res["telemetry"]["shardsRead"] == 2
        assert empty_res["telemetry"]["rowGroupsScanned"] == 0

        # 6. Explicit withheld_columns=(agency_code,) refuses disclosure with 0 HTTP requests.
        withheld_bundle = build_external_generation_bundle(
            tables=[
                ExternalTableSpec(
                    table_name="comments",
                    contract=contract,
                    source_mode="live_external",
                    partition_keys=("agency_code",),
                    withheld_columns=("agency_code",),
                    members=members,
                )
            ],
            destination=dest,
            output_dir=tmp_path / "cat_withheld",
            audience="public",
            observed_at="2026-12-03T00:00:00Z",
            expected_prior_release_id=None,
            storage=cat_adapter,
            allow_insecure_http=True,
        )
        up_srv.requests.clear()
        with pytest.raises(CatalogError) as withheld_exc:
            serve_catalog_read(
                withheld_bundle.catalog_dir,
                expected_lock_sha256=withheld_bundle.lock_sha256,
                dataset="comments",
                filters=[{"column": "agency_code", "op": "eq", "value": "EPA"}],
                allow_insecure_http=True,
            )
        assert withheld_exc.value.code == "CATALOG-DISCLOSURE-WITHHELD"
        assert up_srv.requests == []


def test_external_table_spec_role_origin_layer_and_validation(tmp_path: Path) -> None:
    """ExternalTableSpec propagates role, origin and layer, and the layer field replaces any older layer:<id> tag."""
    pq_a = _parquet_bytes_and_stats(pa.table({"id": pa.array(["1"], type=pa.string())}))
    pq_b = _parquet_bytes_and_stats(pa.table({"id": pa.array(["2"], type=pa.string())}))
    shared_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:shared-family",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "file_outcomes",
                "physicalName": "file_outcomes",
                "physicalType": "table",
                "tags": ["subject:congress"],
                "properties": [{"name": "id", "logicalType": "string", "physicalType": "string"}],
            },
            {
                "name": "section_classifications",
                "physicalName": "section_classifications",
                "physicalType": "table",
                "tags": ["subject:congress", "layer:stale"],
                "properties": [{"name": "id", "logicalType": "string", "physicalType": "string"}],
            },
        ],
    }

    m_a = ExternalParquetObjectSpec(
        table_name="file_outcomes",
        remote_key="shared/file_outcomes.parquet",
        sha256=pq_a["sha256"],
        size=pq_a["size"],
        rows=pq_a["rows"],
        footer_sha256=pq_a["footer_sha256"],
    )
    m_b = ExternalParquetObjectSpec(
        table_name="section_classifications",
        remote_key="shared/section_classifications.parquet",
        sha256=pq_b["sha256"],
        size=pq_b["size"],
        rows=pq_b["rows"],
        footer_sha256=pq_b["footer_sha256"],
    )

    # Validation checks for role/origin/layer/model invariants
    with pytest.raises(CatalogError, match="role must be one of"):
        ExternalTableSpec(table_name="file_outcomes", contract=shared_contract, members=(m_a,), role="bogus")
    with pytest.raises(CatalogError, match="origin must be one of"):
        ExternalTableSpec(table_name="file_outcomes", contract=shared_contract, members=(m_a,), origin="bogus")
    with pytest.raises(CatalogError, match="layer must be None or one of"):
        ExternalTableSpec(table_name="file_outcomes", contract=shared_contract, members=(m_a,), layer="gold")
    with pytest.raises(CatalogError, match="role='original' requires origin"):
        ExternalTableSpec(
            table_name="file_outcomes", contract=shared_contract, members=(m_a,), role="original", origin="rule"
        )
    with pytest.raises(CatalogError, match="declaring model requires origin='model'"):
        ExternalTableSpec(
            table_name="section_classifications",
            contract=shared_contract,
            members=(m_b,),
            origin="rule",
            model={"id": "clf", "version": "1.0", "configurationSha256": "a" * 64, "review": "reviewed"},
        )

    # Descriptor normalization forwards role/origin/layer/model
    norm = normalize_external_generation_descriptor(
        {
            "dataset": "layer-test",
            "base_url": "https://cdn.example.com",
            "tables": [
                {
                    "table_name": "file_outcomes",
                    "contract": shared_contract,
                    "remote_key": "shared/file_outcomes.parquet",
                    "sha256": pq_a["sha256"],
                    "size": pq_a["size"],
                    "rows": pq_a["rows"],
                    "role": "evidence",
                    "origin": "rule",
                    "layer": "original",
                },
                {
                    "table_name": "section_classifications",
                    "contract": shared_contract,
                    "remote_key": "shared/section_classifications.parquet",
                    "sha256": pq_b["sha256"],
                    "size": pq_b["size"],
                    "rows": pq_b["rows"],
                    "role": "derived",
                    "origin": "model",
                    "layer": "extracted",
                },
            ],
        }
    )
    assert norm["tables"][0].role == "evidence"
    assert norm["tables"][0].origin == "rule"
    assert norm["tables"][0].layer == "original"
    assert norm["tables"][1].role == "derived"
    assert norm["tables"][1].origin == "model"
    assert norm["tables"][1].layer == "extracted"

    dest_dir = tmp_path / "r2"
    storage = LocalFilesystemStorageAdapter(dest_dir)
    dest_dir.joinpath("shared").mkdir(parents=True, exist_ok=True)
    p_a = dest_dir / "shared/file_outcomes.parquet"
    p_b = dest_dir / "shared/section_classifications.parquet"
    p_a.write_bytes(pq_a["bytes"])
    p_b.write_bytes(pq_b["bytes"])
    dest = RemoteDestination(
        owned_prefix="s3://test-bucket/ddk-catalogs/test",
        release_prefix="ddk-catalogs/test/releases",
        pointer_key="ddk-catalogs/test/current.json",
        properties={"public_base_url": "https://cdn.example.com"},
    )

    bundle = build_external_generation_bundle(
        tables=norm["tables"],
        destination=dest,
        output_dir=tmp_path / "out",
        audience="public",
        observed_at="2026-12-03T00:00:00Z",
        expected_prior_release_id=None,
        storage=storage,
        local_parquet_paths={
            "shared/file_outcomes.parquet": p_a,
            "shared/section_classifications.parquet": p_b,
        },
        normalize_arrow_encodings=True,  # exercises re-wrapping ExternalTableSpec inside build_external_generation_bundle
    )
    catalog_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    by_alias = {ds["alias"]: ds for ds in catalog_doc["datasets"]}
    assert by_alias["file-outcomes"]["role"] == "evidence"
    assert by_alias["file-outcomes"]["origin"] == "rule"
    assert by_alias["file-outcomes"]["layer"] == "original"
    assert by_alias["file-outcomes"]["tags"] == ["subject:congress"]
    assert by_alias["section-classifications"]["role"] == "derived"
    assert by_alias["section-classifications"]["origin"] == "model"
    assert by_alias["section-classifications"]["layer"] == "extracted"
    assert by_alias["section-classifications"]["tags"] == ["subject:congress"]

    # Default ExternalTableSpec leaves role='source_record', origin='publisher', no layer tag added
    default_tbl = ExternalTableSpec(table_name="file_outcomes", contract=shared_contract, members=(m_a,))
    assert default_tbl.role == "source_record"
    assert default_tbl.origin == "publisher"
    assert default_tbl.layer is None
    default_bundle = build_external_generation_bundle(
        tables=[default_tbl],
        destination=dest,
        output_dir=tmp_path / "out_default",
        audience="public",
        observed_at="2026-12-03T00:00:00Z",
        expected_prior_release_id=None,
        storage=storage,
        local_parquet_paths={"shared/file_outcomes.parquet": p_a},
    )
    default_cat = json.loads((default_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert default_cat["datasets"][0]["role"] == "source_record"
    assert default_cat["datasets"][0]["origin"] == "publisher"
    assert default_cat["datasets"][0]["tags"] == ["subject:congress"]


def test_external_bridge_odcs_fk_autopromotion_nested_disclosure_and_concepts(tmp_path: Path) -> None:
    """ODCS foreignKey promotion, nested array/struct relationship disclosure, and ddk.concept synthesis."""
    parents_tbl = pa.table({
        "parent_id": pa.array(["P1", "P2"], type=pa.string()),
        "code": pa.array(["A", "B"], type=pa.string()),
        "secret_code": pa.array(["S1", "S2"], type=pa.string()),
        "event_num": pa.array([101, 102], type=pa.int64()),
    })
    children_tbl = pa.table({
        "child_id": pa.array(["C1", "C2"], type=pa.string()),
        "parent_code": pa.array(["A", "B"], type=pa.string()),
        "parent_code_explicit": pa.array(["A", "B"], type=pa.string()),
        "committees": pa.array(
            [[{"system_code": "A"}], [{"system_code": "B"}]],
            type=pa.list_(pa.struct([pa.field("system_code", pa.string())])),
        ),
        "event_refs": pa.array([["101"], ["102"]], type=pa.list_(pa.string())),
        "ext_url": pa.array(["https://example.org/1", "https://example.org/2"], type=pa.string()),
        "secret_fk": pa.array(["S1", "S2"], type=pa.string()),
    })
    pq_p = _parquet_bytes_and_stats(parents_tbl)
    pq_c = _parquet_bytes_and_stats(children_tbl)

    p_contract: dict[str, Any] = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:parents",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "parents",
                "physicalName": "parents",
                "physicalType": "table",
                "properties": [
                    {
                        "name": "parent_id",
                        "logicalType": "string",
                        "physicalType": "string",
                        "primaryKey": True,
                        "primaryKeyPosition": 1,
                    },
                    {
                        "name": "code",
                        "logicalType": "string",
                        "physicalType": "string",
                        "customProperties": [
                            {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:code"},
                            {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
                            {"vendor": "ddk", "property": "conceptDescription", "value": "Shared code identifier."},
                        ],
                    },
                    {
                        "name": "secret_code",
                        "logicalType": "string",
                        "physicalType": "string",
                        "customProperties": [
                            {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:secret-only"},
                            {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
                        ],
                    },
                    {
                        "name": "event_num",
                        "logicalType": "integer",
                        "physicalType": "int64",
                        "customProperties": [
                            {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:event-id"},
                            {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
                            {"vendor": "ddk", "property": "conceptDescription", "value": "Cross-type event identifier."},
                        ],
                        "authoritativeDefinitions": [
                            {"type": "definition", "url": "urn:test:concept:event-id"},
                        ],
                    },
                ],
            }
        ],
    }

    c_contract: dict[str, Any] = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:children",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "children",
                "physicalName": "children",
                "physicalType": "table",
                "properties": [
                    {
                        "name": "child_id",
                        "logicalType": "string",
                        "physicalType": "string",
                        "primaryKey": True,
                        "primaryKeyPosition": 1,
                    },
                    {
                        "name": "parent_code",
                        "logicalType": "string",
                        "physicalType": "string",
                    },
                    {
                        "name": "parent_code_explicit",
                        "logicalType": "string",
                        "physicalType": "string",
                    },
                    {
                        "name": "committees",
                        "logicalType": "array",
                        "items": {
                            "logicalType": "object",
                            "properties": [
                                {
                                    "name": "system_code",
                                    "logicalType": "string",
                                    "physicalType": "string",
                                    "customProperties": [
                                        {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:code"},
                                        {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
                                    ],
                                }
                            ],
                        },
                    },
                    {
                        "name": "event_refs",
                        "logicalType": "array",
                        "items": {
                            "logicalType": "string",
                            "physicalType": "string",
                            "customProperties": [
                                {"vendor": "ddk", "property": "concept", "value": "urn:test:concept:event-id"},
                                {"vendor": "ddk", "property": "conceptKind", "value": "identifier"},
                            ],
                        },
                    },
                    {
                        "name": "ext_url",
                        "logicalType": "string",
                        "physicalType": "string",
                    },
                    {
                        "name": "secret_fk",
                        "logicalType": "string",
                        "physicalType": "string",
                    },
                ],
                "relationships": [
                    {
                        # Declares one_to_one even though code != PK (parent_id): must downgrade safely!
                        "id": "children-parent-code",
                        "type": "foreignKey",
                        "from": "children.parent_code",
                        "to": "parents.code",
                        "customProperties": [
                            {"property": "cardinality", "value": "one_to_one"},
                        ],
                    },
                    {
                        # Duplicates explicit parent_code_explicit -> must deduplicate!
                        "id": "dup-explicit-fk",
                        "type": "foreignKey",
                        "from": "children.parent_code_explicit",
                        "to": "parents.code",
                    },
                    {
                        # References withheld column -> must NOT be promoted!
                        "id": "withheld-fk",
                        "type": "foreignKey",
                        "from": "children.secret_fk",
                        "to": "parents.secret_code",
                    },
                    {
                        # References unselected table -> must be skipped!
                        "id": "missing-table-fk",
                        "type": "foreignKey",
                        "from": "children.child_id",
                        "to": "unselected.id",
                    },
                ],
            }
        ],
    }

    explicit_relationships = [
        {
            "id": "urn:test:rel:explicit-parent-code",
            "source": {
                "dataset": "children",
                "paths": [[{"field": "parent_code_explicit"}]],
            },
            "target": {"dataset": "parents", "paths": [[{"field": "code"}]]},
            "match": "equal",
            "cardinality": "many_to_many",
            "scope": "same_release",
            "resolution": "unresolved_allowed",
            "meaning": "Explicit relationship that deduplicates matching ODCS FK.",
            "nulls": "skip",
        },
        {
            "id": "urn:test:rel:nested-committees",
            "source": {
                "dataset": "children",
                "paths": [[{"field": "committees"}, {"each": True}, {"field": "system_code"}]],
            },
            "target": {"dataset": "parents", "paths": [[{"field": "code"}]]},
            "match": "equal",
            "cardinality": "many_to_many",
            "scope": "same_release",
            "resolution": "unresolved_allowed",
            "meaning": "Explicit nested struct-array relationship.",
            "nulls": "skip",
        },
        {
            "id": "urn:test:rel:mixed-type-event-rule",
            "source": {
                "dataset": "children",
                "paths": [[{"field": "event_refs"}, {"each": True}]],
            },
            "target": {"dataset": "parents", "paths": [[{"field": "event_num"}]]},
            "match": "project_rule",
            "rule": {"id": "urn:test:rule:decimal-string-to-int", "version": "1.0.0"},
            "cardinality": "many_to_many",
            "scope": "same_release",
            "resolution": "unresolved_allowed",
            "meaning": "Project rule cast join across array string and int64.",
            "nulls": "skip",
        },
        {
            "id": "urn:test:rel:external-web-url",
            "source": {"dataset": "children", "paths": [[{"field": "ext_url"}]]},
            "target": {"external": "urn:test:external:web-url", "externalDataset": "Web URL"},
            "match": "equal",
            "cardinality": "many_to_one",
            "scope": "external",
            "resolution": "external",
            "meaning": "External URL target.",
            "nulls": "skip",
        },
    ]

    r2_dir = tmp_path / "r2"
    (r2_dir / "rel").mkdir(parents=True, exist_ok=True)
    p_path = r2_dir / "rel/parents.parquet"
    c_path = r2_dir / "rel/children.parquet"
    p_path.write_bytes(pq_p["bytes"])
    c_path.write_bytes(pq_c["bytes"])
    storage = LocalFilesystemStorageAdapter(r2_dir)
    dest = RemoteDestination(
        owned_prefix="s3://test-bkt/ddk",
        release_prefix="ddk/releases",
        pointer_key="ddk/current.json",
        properties={"public_base_url": "https://cdn.example.com"},
    )

    bundle = build_external_generation_bundle(
        tables=[
            ExternalTableSpec(
                table_name="parents",
                contract=p_contract,
                withheld_columns=("secret_code",),
                members=(
                    ExternalParquetObjectSpec(
                        table_name="parents",
                        remote_key="rel/parents.parquet",
                        sha256=pq_p["sha256"],
                        size=pq_p["size"],
                        rows=pq_p["rows"],
                        footer_sha256=pq_p["footer_sha256"],
                    ),
                ),
            ),
            ExternalTableSpec(
                table_name="children",
                contract=c_contract,
                withheld_columns=("secret_fk",),
                members=(
                    ExternalParquetObjectSpec(
                        table_name="children",
                        remote_key="rel/children.parquet",
                        sha256=pq_c["sha256"],
                        size=pq_c["size"],
                        rows=pq_c["rows"],
                        footer_sha256=pq_c["footer_sha256"],
                    ),
                ),
            ),
        ],
        destination=dest,
        output_dir=tmp_path / "out",
        audience="public",
        observed_at="2026-12-03T00:00:00Z",
        relationships=explicit_relationships,
        expected_prior_release_id=None,
        storage=storage,
        local_parquet_paths={"rel/parents.parquet": p_path, "rel/children.parquet": c_path},
    )

    cat_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert validate_document(cat_doc, "catalog") == []

    # 4 explicit + 1 promoted (children.parent_code -> parents.code), deduplicated & withheld/missing skipped
    rels_by_id = {r["id"]: r for r in cat_doc["relationships"]}
    assert len(rels_by_id) == 5
    assert "urn:test:rel:explicit-parent-code" in rels_by_id
    assert "urn:test:rel:nested-committees" in rels_by_id
    assert "urn:test:rel:mixed-type-event-rule" in rels_by_id
    assert "urn:test:rel:external-web-url" in rels_by_id
    promoted = rels_by_id["urn:ddk:catalog:external-catalog:relationship:children-parent-code"]
    # Downgraded from one_to_one because neither side matches full PK (parent_id / child_id)
    assert promoted["cardinality"] == "many_to_many"

    # Concepts auto-synthesized for non-withheld columns, mixed logicalTypes included, withheld excluded
    concepts_by_iri = {c["concept"]: c for c in cat_doc["concepts"]}
    assert set(concepts_by_iri) == {"urn:test:concept:code", "urn:test:concept:event-id"}
    assert concepts_by_iri["urn:test:concept:code"]["description"] == "Shared code identifier."
    assert concepts_by_iri["urn:test:concept:code"]["conceptKind"] == "identifier"
    code_fields = {(f["dataset"], json.dumps(f["path"])) for f in concepts_by_iri["urn:test:concept:code"]["fields"]}
    assert code_fields == {
        ("parents", json.dumps([{"field": "code"}])),
        ("children", json.dumps([{"field": "committees"}, {"each": True}, {"field": "system_code"}])),
    }
    event_fields = {(f["dataset"], json.dumps(f["path"])) for f in concepts_by_iri["urn:test:concept:event-id"]["fields"]}
    assert event_fields == {
        ("parents", json.dumps([{"field": "event_num"}])),
        ("children", json.dumps([{"field": "event_refs"}, {"each": True}])),
    }

    # Nested paths included in disclosedDefinitionPaths while withheld fields remain absent
    disclosed = cat_doc["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]
    assert [{"field": "committees"}, {"each": True}, {"field": "system_code"}] in disclosed["children"]
    assert [{"field": "secret_code"}] not in disclosed["parents"]
    assert [{"field": "secret_fk"}] not in disclosed["children"]


def test_external_bridge_row_meaning_derivations_read_presets_and_peer_imports(tmp_path: Path) -> None:
    """Verify ExternalTableSpec.row_meaning, derivations, read_presets, and peer imports under audience='public'."""
    peer_tbl = pa.table({"doc_id": pa.array(["D1", "D2"], type=pa.string()), "title": pa.array(["Alpha", "Beta"], type=pa.string())})
    raw_tbl = pa.table({"row_id": pa.array([1, 2], type=pa.int64()), "doc_id": pa.array(["D1", "D2"], type=pa.string())})
    derived_tbl = pa.table({"doc_id": pa.array(["D1", "D2"], type=pa.string()), "summary": pa.array(["S1", "S2"], type=pa.string())})
    pq_peer = _parquet_bytes_and_stats(peer_tbl)
    pq_raw = _parquet_bytes_and_stats(raw_tbl)
    pq_derived = _parquet_bytes_and_stats(derived_tbl)

    r2_dir = tmp_path / "r2"
    (r2_dir / "peer").mkdir(parents=True, exist_ok=True)
    (r2_dir / "main").mkdir(parents=True, exist_ok=True)
    peer_pq = r2_dir / "peer/docs.parquet"
    raw_pq = r2_dir / "main/raw.parquet"
    derived_pq = r2_dir / "main/derived.parquet"
    peer_pq.write_bytes(pq_peer["bytes"])
    raw_pq.write_bytes(pq_raw["bytes"])
    derived_pq.write_bytes(pq_derived["bytes"])
    storage = LocalFilesystemStorageAdapter(r2_dir)

    peer_dest = RemoteDestination(
        owned_prefix="s3://test-bkt/peer",
        release_prefix="peer/releases",
        pointer_key="peer/current.json",
        properties={"public_base_url": "https://cdn.example.com"},
    )
    peer_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:peer-docs",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "peer_docs",
            "physicalName": "peer_docs",
            "physicalType": "table",
            "properties": [
                {"name": "doc_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
                {"name": "title", "logicalType": "string", "physicalType": "string"},
            ],
        }],
    }
    peer_bundle = build_external_generation_bundle(
        tables=[
            ExternalTableSpec(
                table_name="peer_docs",
                contract=peer_contract,
                members=(ExternalParquetObjectSpec(table_name="peer_docs", remote_key="peer/docs.parquet", sha256=pq_peer["sha256"], size=pq_peer["size"], rows=pq_peer["rows"], footer_sha256=pq_peer["footer_sha256"]),),
                row_meaning="One peer document record.",
            ),
        ],
        dataset="peer-stack",
        catalog_id="urn:ddk:catalog:peer-stack",
        project_id="urn:ddk:project:peer-stack",
        destination=peer_dest,
        output_dir=tmp_path / "peer_cat",
        audience="public",
        observed_at="2026-12-03T00:00:00Z",
        expected_prior_release_id=None,
        storage=storage,
        local_parquet_paths={"peer/docs.parquet": peer_pq},
    )
    peer_lock_sha = hashlib.sha256((peer_bundle.catalog_dir / "catalog.lock.json").read_bytes()).hexdigest()

    main_dest = RemoteDestination(
        owned_prefix="s3://test-bkt/main",
        release_prefix="main/releases",
        pointer_key="main/current.json",
        properties={"public_base_url": "https://cdn.example.com"},
    )
    raw_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:raw-events",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "raw_events",
            "physicalName": "raw_events",
            "physicalType": "table",
            "properties": [
                {"name": "row_id", "logicalType": "integer", "physicalType": "int64", "primaryKey": True, "primaryKeyPosition": 1},
                {"name": "doc_id", "logicalType": "string", "physicalType": "string"},
            ],
        }],
    }
    derived_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:derived-docs",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "derived_docs",
            "physicalName": "derived_docs",
            "physicalType": "table",
            "properties": [
                {"name": "doc_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1},
                {"name": "summary", "logicalType": "string", "physicalType": "string"},
            ],
        }],
    }
    derivations = [
        {"upstream": "raw-events", "downstream": "derived-docs", "label": "doc_summary", "meaning": "Rollup per document ID."},
    ]
    read_presets = [
        {
            "id": "derived-latest",
            "dataset": "derived-docs",
            "title": "Latest document summaries",
            "description": "Preview summaries ordered by doc_id.",
            "columns": ["doc_id", "summary"],
            "sort": [{"column": "doc_id", "direction": "asc"}],
            "limit": 10,
        },
    ]
    imports = {
        "peer": {
            "id": "urn:ddk:catalog:peer-stack",
            "audience": "public",
            "lockSha256": peer_lock_sha,
        },
    }
    main_bundle = build_external_generation_bundle(
        tables=[
            ExternalTableSpec(
                table_name="raw_events",
                contract=raw_contract,
                members=(ExternalParquetObjectSpec(table_name="raw_events", remote_key="main/raw.parquet", sha256=pq_raw["sha256"], size=pq_raw["size"], rows=pq_raw["rows"], footer_sha256=pq_raw["footer_sha256"]),),
                row_meaning="One raw ingestion row.",
                layer="source",
            ),
            ExternalTableSpec(
                table_name="derived_docs",
                contract=derived_contract,
                members=(ExternalParquetObjectSpec(table_name="derived_docs", remote_key="main/derived.parquet", sha256=pq_derived["sha256"], size=pq_derived["size"], rows=pq_derived["rows"], footer_sha256=pq_derived["footer_sha256"]),),
                row_meaning="One derived document summary row.",
                layer="answers",
            ),
        ],
        dataset="main-stack",
        catalog_id="urn:ddk:catalog:main-stack",
        project_id="urn:ddk:project:main-stack",
        destination=main_dest,
        output_dir=tmp_path / "main_cat",
        audience="public",
        observed_at="2026-12-03T00:00:00Z",
        imports=imports,
        peer_catalogs={"peer": peer_bundle.catalog_dir},
        derivations=[{**derivations[0], "upstream": "raw_events", "downstream": "derived_docs"}],
        read_presets=[{**read_presets[0], "dataset": "urn:ddk:dataset:derived-docs"}],
        expected_prior_release_id=None,
        storage=storage,
        local_parquet_paths={"main/raw.parquet": raw_pq, "main/derived.parquet": derived_pq},
    )

    cat_doc = json.loads((main_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert validate_document(cat_doc, "catalog") == []
    ds_by_alias = {d["alias"]: d for d in cat_doc["datasets"]}
    assert ds_by_alias["raw-events"]["rowMeaning"] == "One raw ingestion row."
    assert ds_by_alias["derived-docs"]["rowMeaning"] == "One derived document summary row."
    assert cat_doc["imports"]["peer"]["id"] == "urn:ddk:catalog:peer-stack"
    proj_exts = cat_doc["extensions"]["urn:ddk:catalog:assembly"]["projectExtensions"]
    assert len(proj_exts) == 1
    assert proj_exts[0]["extensions"]["urn:ddk:lineage:derivations"] == derivations
    assert proj_exts[0]["extensions"]["urn:ddk:read-presets"] == read_presets

    # Withheld columns in public read_presets (columns / filters / sort) are refused BEFORE assembly
    from copy import deepcopy
    withheld_contract = deepcopy(derived_contract)
    withheld_contract["schema"][0]["properties"].append(
        {"name": "internal_notes", "logicalType": "string", "physicalType": "string"}
    )
    withheld_contract["schema"][0]["properties"].extend([
        {"name": "metadata", "logicalType": "object", "properties": [{"name": "language", "logicalType": "string"}]},
        {"name": "topics", "logicalType": "array", "items": {"name": "topic", "logicalType": "string"}},
    ])
    withheld_tbl = pa.table({
        "doc_id": pa.array(["D1"], type=pa.string()),
        "summary": pa.array(["S1"], type=pa.string()),
        "internal_notes": pa.array(["secret"], type=pa.string()),
        "metadata": [{"language": "en"}],
        "topics": [["law"]],
    })
    pq_withheld = _parquet_bytes_and_stats(withheld_tbl)
    withheld_pq = r2_dir / "main/withheld.parquet"
    withheld_pq.write_bytes(pq_withheld["bytes"])
    withheld_spec = ExternalTableSpec(
        table_name="derived_docs",
        contract=withheld_contract,
        members=(ExternalParquetObjectSpec(table_name="derived_docs", remote_key="main/withheld.parquet", sha256=pq_withheld["sha256"], size=pq_withheld["size"], rows=pq_withheld["rows"], footer_sha256=pq_withheld["footer_sha256"]),),
        withheld_columns=("internal_notes",),
    )
    for bad_preset in (
        [{"id": "leak-col", "dataset": "derived-docs", "title": "Leak", "columns": ["doc_id", "internal_notes"]}],
        [{"id": "leak-flt", "dataset": "derived-docs", "title": "Leak", "filters": [{"column": "internal_notes", "op": "eq", "value": "secret"}]}],
        [{"id": "leak-srt", "dataset": "derived-docs", "title": "Leak", "sort": [{"column": "internal_notes", "direction": "asc"}]}],
    ):
        with pytest.raises(CatalogError) as exc_info:
            build_external_generation_bundle(
                tables=[withheld_spec],
                dataset="leak-stack",
                destination=main_dest,
                output_dir=tmp_path / f"leak_{bad_preset[0]['id']}",
                audience="public",
                read_presets=bad_preset,
                local_parquet_paths={"main/withheld.parquet": withheld_pq},
            )
        assert exc_info.value.code == "CATALOG-DISCLOSURE"

    publication_args = {
        "tables": [withheld_spec],
        "dataset": "preset-validation",
        "destination": main_dest,
        "output_dir": tmp_path / "preset-validation",
        "audience": "public",
        "local_parquet_paths": {"main/withheld.parquet": withheld_pq},
    }
    preset = {"id": "preset", "dataset": "derived_docs", "title": "Preset"}
    eq = {"column": "doc_id", "op": "eq", "value": "D1"}
    order = {"column": "doc_id", "direction": "asc"}
    for invalid in (
        {"columns": []}, {"columns": ["doc_id", " doc_id "]},
        {"columns": ["doc_id"] * 257}, {"columns": ["x" * 129]},
        {"filters": [eq] * 33}, {"filters": [{**eq, "column": "x" * 129}]},
        {"filters": [{**eq, "op": "in", "value": []}]},
        {"filters": [{**eq, "value": "é" * 2048}]},
        {"filters": [{**eq, "value": "A" * 3900}] * 9},
        {"filters": [{**eq, "op": "in", "value": ["D1"] * 257}]},
        {"sort": []}, {"sort": [order] * 9}, {"sort": [{**order, "column": "x" * 129}]},
    ):
        with pytest.raises(CatalogError) as exc_info:
            build_external_generation_bundle(**publication_args, read_presets=[{**preset, **invalid}])
        assert exc_info.value.code == "CATALOG-PRESET-INVALID"

    for column in ("metadata", "topics"):
        for options in ({"filters": [{**eq, "column": column}]}, {"sort": [{**order, "column": column}]}):
            with pytest.raises(CatalogError, match="requires scalar") as exc_info:
                build_external_generation_bundle(**publication_args, read_presets=[{**preset, **options}])
            assert exc_info.value.code == "CATALOG-PRESET-INVALID"

    from ddk.publication import _preset_wire_bytes

    def raw_size(value):
        return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    literal = {"$object": "x", "$number": ""}
    literal["$number"] = "é" * ((4096 - raw_size(literal)) // 2)
    literal["$number"] += "x" * (4096 - raw_size(literal))
    assert _preset_wire_bytes(literal) == raw_size(literal) == 4096
    value_filter = {**eq, "value": literal}
    tail_value = {"$object": "", "$number": "x"}
    opts = {"filters": [value_filter] * 7 + [{**eq, "value": tail_value}]}
    tail_value["$object"] = "x" * (32768 - raw_size(opts))
    assert _preset_wire_bytes(opts) == raw_size(opts) == 32768
    build_external_generation_bundle(
        **publication_args, read_presets=[{**preset, **opts}],
    )
    tail_value["$object"] += "x"
    with pytest.raises(CatalogError, match="options byte budget"):
        build_external_generation_bundle(**publication_args, read_presets=[{**preset, **opts}])

    narrow_policy = {"definitionFields": {"urn:ddk:dataset:derived-docs": [[{"field": "doc_id"}]]}}
    policy_file = tmp_path / "policy.json"
    policy_file.write_text(json.dumps(narrow_policy), encoding="utf-8")
    for policy in (narrow_policy, policy_file, {}):
        with pytest.raises(CatalogError, match="undisclosed column 'summary'") as exc_info:
            build_external_generation_bundle(
                **publication_args,
                disclosure_policy=policy,
                read_presets=[{**preset, "filters": [{**eq, "column": "summary", "value": "sensitive"}]}],
            )
        assert exc_info.value.code == "CATALOG-DISCLOSURE"

    # Empty snake_case row_meaning in descriptor must raise instead of falling back to None
    bad_desc = tmp_path / "empty_row_meaning.json"
    bad_desc.write_text(
        json.dumps({
            "tables": [{
                "table_name": "derived_docs",
                "contract": derived_contract,
                "row_meaning": "",
                "members": [{"remote_key": "main/derived.parquet", "sha256": pq_derived["sha256"], "size": pq_derived["size"], "rows": pq_derived["rows"], "footer_sha256": pq_derived["footer_sha256"]}],
            }],
        }),
        encoding="utf-8",
    )
    with pytest.raises(CatalogError) as row_exc:
        normalize_external_generation_descriptor(bad_desc, base_url="https://cdn.example.com")
    assert row_exc.value.code == "CATALOG-PUBLICATION"

    # CLI publish-external --peer-catalog binds imported peer catalog end-to-end
    cli_desc = tmp_path / "cli_desc.json"
    cli_desc.write_text(
        json.dumps({
            "dataset": "cli-main",
            "catalog_id": "urn:ddk:catalog:cli-main",
            "project_id": "urn:ddk:project:cli-main",
            "imports": imports,
            "tables": [{
                "table_name": "derived_docs",
                "contract": derived_contract,
                "row_meaning": "CLI table row.",
                "members": [{"remote_key": "main/derived.parquet", "sha256": pq_derived["sha256"], "size": pq_derived["size"], "rows": pq_derived["rows"], "footer_sha256": pq_derived["footer_sha256"]}],
            }],
        }),
        encoding="utf-8",
    )
    from ddk.cli import main as ddk_cli_main
    cli_out = tmp_path / "cli_cat"
    rc = ddk_cli_main([
        "publish-external",
        str(cli_desc),
        "-o", str(cli_out),
        "--owned-prefix", "s3://test-bkt/main",
        "--public-base-url", "https://cdn.example.com",
        "--storage-root", str(r2_dir),
        "--peer-catalog", f"peer={peer_bundle.catalog_dir}",
        "--skip-schema-parity",
        "--format", "json",
    ])
    assert rc == 0
    cli_cat = json.loads((cli_out / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert cli_cat["imports"]["peer"]["lockSha256"] == peer_lock_sha


def test_external_generation_honors_input_ports_and_forwards_identities(tmp_path: Path) -> None:
    src_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:raw-in",
        "version": "1.0.0",
        "status": "active",
        "name": "raw_in",
        "schema": [{
            "name": "raw_in",
            "logicalType": "object",
            "properties": [
                {"name": "id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
            ],
        }],
    }
    orgs_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:orgs-out",
        "version": "1.0.0",
        "status": "active",
        "name": "orgs_out",
        "schema": [{
            "name": "orgs_out",
            "logicalType": "object",
            "properties": [
                {"name": "org_pk", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
                {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True},
            ],
        }],
    }
    grants_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:grants-out",
        "version": "1.0.0",
        "status": "active",
        "name": "grants_out",
        "schema": [{
            "name": "grants_out",
            "logicalType": "object",
            "properties": [
                {"name": "grant_id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
                {"name": "funder_ein", "logicalType": "string", "physicalType": "string", "required": True},
            ],
        }],
    }

    r2_dir = tmp_path / "r2"
    r2_dir.mkdir()
    table_specs = []
    for name, contract, tbl in (
        ("raw_in", src_contract, pa.table({"id": ["r1"]})),
        ("orgs_out", orgs_contract, pa.table({"org_pk": ["o1"], "ein": ["12-3456789"]})),
        ("grants_out", grants_contract, pa.table({"grant_id": ["g1"], "funder_ein": ["12-3456789"]})),
    ):
        pq_path = tmp_path / f"{name}.parquet"
        pq.write_table(tbl, pq_path)
        raw_bytes = pq_path.read_bytes()
        r2_key = f"main/{name}.parquet"
        LocalFilesystemStorageAdapter(r2_dir).put_bytes(r2_key, raw_bytes)
        table_specs.append({
            "table_name": name,
            "contract": contract,
            "members": [{
                "remote_key": r2_key,
                "url": f"https://cdn.example.com/{r2_key}",
                "sha256": hashlib.sha256(raw_bytes).hexdigest(),
                "size": len(raw_bytes),
                "rows": tbl.num_rows,
            }],
        })

    descriptor = {
        "dataset": "mixed-ports-identities",
        "catalog_id": "urn:ddk:catalog:mixed-ports",
        "project_id": "urn:ddk:project:mixed-ports",
        "version": "1.0.0",
        "base_url": "https://cdn.example.com",
        "observed_at": "2026-12-20T00:00:00Z",
        "product": {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": "urn:ddk:product:mixed-ports",
            "version": "1.0.0",
            "name": "mixed-ports",
            "status": "active",
            "inputPorts": [
                {"name": "upstream_feed"},
                {"name": "raw_in", "version": "1.0.0", "contractId": "urn:test:contract:raw-in"},
            ],
            "outputPorts": [
                {"name": "orgs_out", "version": "1.0.0", "contractId": "urn:test:contract:orgs-out"},
                {"name": "grants_out", "version": "1.0.0", "contractId": "urn:test:contract:grants-out"},
            ],
        },
        "identities": [
            {
                "dataset": "orgs_out",
                "kind": "key",
                "scope": "dataset_version",
                "meaning": "Employer identification number alternate unique key.",
                "fields": [{"path": [{"field": "ein"}], "physicalType": "string", "virtual": False}],
            },
        ],
        "relationships": [
            {
                "id": "urn:ddk:rel:grant-to-org-ein",
                "match": "equal",
                "cardinality": "many_to_one",
                "scope": "same_release",
                "resolution": "unresolved_allowed",
                "nulls": "skip",
                "meaning": "Links each grant to its funder organization via EIN.",
                "source": {"dataset": "grants-out", "paths": [[{"field": "funder_ein"}]]},
                "target": {"dataset": "orgs-out", "paths": [[{"field": "ein"}]]},
            },
        ],
        "tables": table_specs,
    }

    bundle = build_external_generation_bundle(
        destination=RemoteDestination(owned_prefix="s3://test-bkt/main", release_prefix="main/releases", pointer_key="main/current.json", properties={"public_base_url": "https://cdn.example.com"}),
        descriptor=descriptor,
        output_dir=tmp_path / "out",
        storage=LocalFilesystemStorageAdapter(r2_dir),
        audience="public",
    )
    catalog_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    prod_alias = catalog_doc["products"][0]["alias"]
    assert [(p["product"], p["direction"], p["port"], p["version"], p["dataset"]) for p in catalog_doc["products"][0]["ports"]] == [
        (prod_alias, "input", "raw_in", "1.0.0", "raw-in"),
        (prod_alias, "output", "orgs_out", "1.0.0", "orgs-out"),
        (prod_alias, "output", "grants_out", "1.0.0", "grants-out"),
    ]
    assert any(
        ident["dataset"] == "orgs-out"
        and ident["fields"] == [{"path": [{"field": "ein"}], "physicalType": "string", "virtual": False}]
        for ident in catalog_doc["identities"]
    )
    assert len(catalog_doc["relationships"]) == 1

    # Custom port["port"] names (distinct from dataset alias) and multi-object contracts with non-alias port names work cleanly.
    multi_obj_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:shared-multi",
        "version": "1.0.0",
        "status": "active",
        "name": "shared_multi",
        "schema": [
            {
                "name": "orgs_out",
                "logicalType": "object",
                "properties": orgs_contract["schema"][0]["properties"],
            },
            {
                "name": "grants_out",
                "logicalType": "object",
                "properties": grants_contract["schema"][0]["properties"],
            },
        ],
    }
    custom_port_desc = {
        **descriptor,
        "product": {
            **descriptor["product"],
            "inputPorts": [{"name": "custom-input-port!", "version": "1.0.0", "contractId": "urn:test:contract:raw-in"}],
            "outputPorts": [
                {"name": "orgs_custom_port", "version": "1.0.0", "contractId": "urn:test:contract:orgs-out"},
                {"name": "grants_custom_port", "version": "1.0.0", "contractId": "urn:test:contract:grants-out"},
            ],
        },
    }
    custom_bundle = build_external_generation_bundle(
        destination=RemoteDestination(owned_prefix="s3://test-bkt/main", release_prefix="main/releases", pointer_key="main/current.json", properties={"public_base_url": "https://cdn.example.com"}),
        descriptor=custom_port_desc,
        output_dir=tmp_path / "out_custom_port",
        storage=LocalFilesystemStorageAdapter(r2_dir),
        audience="public",
    )
    custom_cat = json.loads((custom_bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert {(p["direction"], p["port"], p["dataset"]) for p in custom_cat["products"][0]["ports"]} == {
        ("input", "custom-input-port!", "raw-in"),
        ("output", "orgs_custom_port", "orgs-out"),
        ("output", "grants_custom_port", "grants-out"),
    }

    # Multi-object contract with non-alias port name must not crash _normalize_dataset_alias(port_name).
    ambig_port_desc = {
        **descriptor,
        "product": {
            **descriptor["product"],
            "outputPorts": [
                {"name": "---", "version": "1.0.0", "contractId": "urn:test:contract:shared-multi"},
            ],
        },
        "tables": [
            table_specs[0],
            {**table_specs[1], "contract": multi_obj_contract, "contract_object": "orgs_out"},
            {**table_specs[2], "contract": multi_obj_contract, "contract_object": "grants_out"},
        ],
    }
    with pytest.raises(CatalogError, match="CATALOG-PORT-AMBIGUOUS"):
        build_external_generation_bundle(
            destination=RemoteDestination(owned_prefix="s3://test-bkt/main", release_prefix="main/releases", pointer_key="main/current.json", properties={"public_base_url": "https://cdn.example.com"}),
            descriptor=ambig_port_desc,
            output_dir=tmp_path / "out_ambig_port",
            storage=LocalFilesystemStorageAdapter(r2_dir),
            audience="public",
        )

    # Invalid identities or product arguments fail closed with CatalogError.
    for bad_kwargs in (
        {"identities": "not-a-seq"},
        {"identities": ["not-a-mapping"]},
        {"product": "not-a-mapping"},
    ):
        with pytest.raises(CatalogError):
            build_external_generation_bundle(
                destination=RemoteDestination(owned_prefix="s3://test-bkt/main", release_prefix="main/releases", pointer_key="main/current.json", properties={"public_base_url": "https://cdn.example.com"}),
                descriptor=descriptor,
                output_dir=tmp_path / "bad_kw",
                storage=LocalFilesystemStorageAdapter(r2_dir),
                audience="public",
                **bad_kwargs,
            )









def _published_with_dates(tmp_path: Path, name: str, dates: dict[str, Any] | None) -> Any:
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:contract:boats",
        "version": "1.0.0",
        "status": "active",
        "schema": [{
            "name": "boats",
            "logicalType": "object",
            "properties": [
                {"name": "id", "logicalType": "string", "physicalType": "string", "primaryKey": True, "primaryKeyPosition": 1, "required": True},
            ],
        }],
    }
    path = tmp_path / "boats.parquet"
    pq.write_table(pa.table({"id": ["b1"]}), path)
    raw = path.read_bytes()
    table = {
        "table_name": "boats",
        "contract": contract,
        "members": [{
            "remote_key": "main/boats.parquet",
            "url": "https://cdn.example.com/main/boats.parquet",
            "sha256": hashlib.sha256(raw).hexdigest(),
            "size": len(raw),
            "rows": 1,
        }],
    }
    if dates is not None:
        table["dates"] = dates
    return build_external_generation_bundle(
        descriptor={
            "dataset": "harbor",
            "catalog_id": "urn:ddk:catalog:harbor",
            "project_id": "urn:ddk:project:harbor",
            "base_url": "https://cdn.example.com",
            "observed_at": "2026-12-20T00:00:00Z",
            "tables": [table],
        },
        destination=RemoteDestination(
            owned_prefix="s3://test-bkt/main",
            release_prefix="main/releases",
            pointer_key="main/current.json",
            properties={"public_base_url": "https://cdn.example.com", "bucket": "test-bkt"},
        ),
        output_dir=tmp_path / name,
        verify_schema_parity=False,
    )


def test_external_table_dates_reach_the_public_catalog(tmp_path: Path) -> None:
    """Each table states its own dates, and a new date is a new release."""
    dates = {"publishedAt": "2026-12-19T03:00:00Z"}
    dated = _published_with_dates(tmp_path, "dated", dates)
    catalog = json.loads((dated.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert [version["dates"] for version in catalog["versions"]] == [dates]

    undated = _published_with_dates(tmp_path, "undated", None)
    catalog = json.loads((undated.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    assert all("dates" not in version for version in catalog["versions"])
    assert undated.release_id != dated.release_id


@pytest.mark.parametrize("dates", [
    {},
    {"updated": "2026-12-19T03:00:00Z"},
    {"publishedAt": "2026-12-19"},
    {"publishedAt": "2026-13-40T03:00:00Z"},
    {"publishedAt": None},
])
def test_external_table_refuses_dates_it_cannot_name(tmp_path: Path, dates: dict[str, Any]) -> None:
    with pytest.raises(CatalogError) as error:
        _published_with_dates(tmp_path, "refused", dates)
    assert error.value.code == "CATALOG-PUBLICATION"
