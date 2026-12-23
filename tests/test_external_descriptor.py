"""Offline unit and end-to-end tests for ``ddk.external_descriptor``."""

from __future__ import annotations

from copy import deepcopy
from datetime import date
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import ssl
import threading
import time
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog_access import DEFAULT_HTTP_USER_AGENT, CatalogError
from ddk.documents import validate_document
from ddk.external_descriptor import (
    LocalPreflightResult,
    RemoteHttpResponse,
    RemoteObjectCheck,
    RemoteTransportError,
    StdlibHttpTransport,
    assert_dag_tarjan,
    build_verified_external_descriptor,
    file_sha256,
    normalize_strong_etag,
    observe_parquet_coverage,
    parse_hive_partition_values,
    preflight_local_catalog,
    project_public_lineage,
    resolve_url_overrides,
    scrub_hidden_contract_relationships,
    stream_hash_file,
    verify_remote_objects,
    verify_remote_parquet_object,
)
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    RemoteDestination,
    build_external_generation_bundle,
    preflight_local_catalog as pub_preflight_local_catalog,
    verify_remote_objects as pub_verify_remote_objects,
)


# ---------------------------------------------------------------------------
# Fixture Builders
# ---------------------------------------------------------------------------


def _write_json(path: Path, doc: Any) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(doc, indent=2, sort_keys=True) + "\n"
    path.write_text(text, encoding="utf-8")
    return file_sha256(path)


def _write_parquet(path: Path, table: pa.Table, **kwargs: Any) -> tuple[int, str, str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path, **kwargs)
    return stream_hash_file(path)


def _odcs_contract(
    *,
    contract_id: str,
    table_name: str,
    properties: list[dict[str, Any]],
    relationships: list[dict[str, Any]] | None = None,
    extra_schemas: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    schema_obj: dict[str, Any] = {
        "name": table_name,
        "logicalType": "object",
        "properties": properties,
    }
    if relationships:
        schema_obj["relationships"] = relationships
    schemas = [schema_obj, *(extra_schemas or ())]
    return {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": contract_id,
        "version": "1.0.0",
        "status": "active",
        "name": table_name,
        "schema": schemas,
    }


def _build_minimal_catalog(tmp_path: Path) -> dict[str, Any]:
    """Create a valid 2-table local catalog (1 unpartitioned + 1 Hive-partitioned)."""
    data_dir = tmp_path / "data"
    odcs_dir = tmp_path / "odcs"
    data_dir.mkdir(parents=True, exist_ok=True)
    odcs_dir.mkdir(parents=True, exist_ok=True)

    # Table 1: unpartitioned dim_state
    dim_tbl = pa.table(
        {
            "state_abbr": pa.array(["CA", "TX"], type=pa.string()),
            "state_fips": pa.array(["06", "48"], type=pa.string()),
        }
    )
    dim_rel = "dim_state.parquet"
    dim_size, dim_sha, dim_md5 = _write_parquet(data_dir / dim_rel, dim_tbl)
    dim_contract = _odcs_contract(
        contract_id="urn:test:contract:dim-state",
        table_name="dim_state",
        properties=[
            {
                "name": "state_abbr",
                "logicalType": "string",
                "physicalType": "string",
                "primaryKey": True,
                "primaryKeyPosition": 1,
                "required": True,
            },
            {
                "name": "state_fips",
                "logicalType": "string",
                "physicalType": "string",
                "required": True,
            },
        ],
    )
    dim_c_rel = "contracts/dim_state.odcs.json"
    dim_c_sha = _write_json(odcs_dir / dim_c_rel, dim_contract)

    # Table 2: partitioned turnout_panel (state=CA, state=TX)
    part_rows = []
    part_entries = []
    for st, yr in (("CA", 2020), ("TX", 2024)):
        t = pa.table(
            {
                "jurisdiction_id": pa.array([f"{st}-001", f"{st}-002"], type=pa.string()),
                "State_Abbr": pa.array([st, st], type=pa.string()),
                "Year": pa.array([yr, yr], type=pa.int64()),
            }
        )
        rel = f"turnout_panel/state={st}.parquet"
        sz, sha, md5 = _write_parquet(data_dir / rel, t)
        part_rows.append((rel, sz, sha, md5))
        part_entries.append(
            {
                "parquet_rel_path": rel,
                "parquet_sha256": sha,
                "row_count": t.num_rows,
                "partition_values": {"state": st},
            }
        )

    turnout_contract = _odcs_contract(
        contract_id="urn:test:contract:turnout-panel",
        table_name="turnout_panel",
        properties=[
            {
                "name": "jurisdiction_id",
                "logicalType": "string",
                "physicalType": "string",
                "primaryKey": True,
                "primaryKeyPosition": 1,
                "required": True,
            },
            {
                "name": "State_Abbr",
                "logicalType": "string",
                "physicalType": "string",
                "required": True,
            },
            {
                "name": "Year",
                "logicalType": "integer",
                "physicalType": "int64",
                "required": True,
            },
        ],
    )
    turnout_c_rel = "contracts/turnout_panel.odcs.json"
    turnout_c_sha = _write_json(odcs_dir / turnout_c_rel, turnout_contract)

    lineage_doc = {
        "edges": [
            {
                "from_kind": "local_dataset",
                "from_id": "urn:ds:dim-state",
                "to_dataset_id": "urn:ds:turnout-panel",
            },
            {
                "from_kind": "external_upstream",
                "from_id": "U.S. Census",
                "from_origin": "publisher",
                "to_dataset_id": "urn:ds:dim-state",
            },
        ]
    }
    lineage_sha = _write_json(odcs_dir / "lineage.json", lineage_doc)

    manifest = {
        "lineage_rel_path": "lineage.json",
        "lineage_sha256": lineage_sha,
        "contracts": [
            {
                "dataset_id": "urn:ds:dim-state",
                "table_name": "dim_state",
                "contract_rel_path": dim_c_rel,
                "contract_sha256": dim_c_sha,
                "parquet_rel_path": dim_rel,
                "parquet_sha256": dim_sha,
                "row_count": dim_tbl.num_rows,
                "visibility": "public",
            },
            {
                "dataset_id": "urn:ds:turnout-panel",
                "table_name": "turnout_panel",
                "contract_rel_path": turnout_c_rel,
                "contract_sha256": turnout_c_sha,
                "parquet_rel_path": "turnout_panel",
                "partitions": part_entries,
                "visibility": "public",
            },
        ],
    }
    manifest_sha = _write_json(odcs_dir / "manifest.json", manifest)

    project = {
        "id": "urn:test:project:minimal",
        "version": "1.0.0",
        "catalog": {
            "id": "urn:test:catalog:minimal",
            "relationships": [],
            "identities": [],
        },
        "artifacts": {
            "dim-state": {
                "kind": "dataset",
                "path": dim_c_rel,
                "catalogId": "urn:ddk:dataset:dim-state",
            },
            "turnout-panel": {
                "kind": "dataset",
                "path": turnout_c_rel,
                "catalogId": "urn:ddk:dataset:turnout-panel",
            },
        },
    }
    _write_json(odcs_dir / "project.ddk.json", project)

    return {
        "data_dir": data_dir,
        "odcs_dir": odcs_dir,
        "manifest": manifest,
        "manifest_sha": manifest_sha,
        "project": project,
        "dim_file": (dim_rel, dim_size, dim_sha, dim_md5),
        "part_files": part_rows,
    }


def _recording_fail_transport(calls: list[tuple[str, str]]) -> Any:
    def _request(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del headers
        calls.append((method, url))
        raise AssertionError(f"Unexpected HTTP call during preflight failure: {method} {url}")

    return _request


# ---------------------------------------------------------------------------
# 1. Local Preflight Blocking Before Any HTTP I/O
# ---------------------------------------------------------------------------


def test_preflight_happy_path_uses_metadata_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fx = _build_minimal_catalog(tmp_path)

    def _forbid_read_table(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("preflight_local_catalog must not call pq.read_table")

    monkeypatch.setattr(pq, "read_table", _forbid_read_table)

    result = preflight_local_catalog(
        fx["data_dir"],
        fx["odcs_dir"],
        expected_manifest_sha256=fx["manifest_sha"],
        partition_columns={"state": "State_Abbr"},
    )
    assert isinstance(result, LocalPreflightResult)
    assert result.manifest_sha256 == fx["manifest_sha"]
    assert result.selected_aliases == frozenset({"dim-state", "turnout-panel"})
    assert result.partition_keys_by_alias["dim-state"] == ()
    assert result.partition_keys_by_alias["turnout-panel"] == ("State_Abbr",)
    assert len(result.files) == 3
    assert result.derivations == ({"upstream": "dim-state", "downstream": "turnout-panel"},)
    assert pub_preflight_local_catalog is preflight_local_catalog
    assert pub_verify_remote_objects is verify_remote_objects


@pytest.mark.parametrize("tamper_case", [
    "manifest_sha_mismatch",
    "contract_sha_mismatch",
    "lineage_sha_mismatch",
    "row_count_mismatch",
    "partition_label_mismatch",
    "unpartitioned_with_partition_values",
    "inconsistent_partition_keys",
    "duplicate_parquet_rel_path",
    "duplicate_contract_rel_path",
    "missing_project_dataset",
    "extra_project_dataset",
    "traversal_dotdot",
    "traversal_dot",
    "traversal_absolute",
    "traversal_backslash",
])
def test_preflight_blocks_before_any_http_io(tmp_path: Path, tamper_case: str) -> None:
    fx = _build_minimal_catalog(tmp_path)
    odcs_dir: Path = fx["odcs_dir"]
    data_dir: Path = fx["data_dir"]
    manifest = deepcopy(fx["manifest"])
    project = deepcopy(fx["project"])
    expected_manifest_sha: str | None = None

    if tamper_case == "manifest_sha_mismatch":
        expected_manifest_sha = "0" * 64
    elif tamper_case == "contract_sha_mismatch":
        (odcs_dir / "contracts/dim_state.odcs.json").write_text(
            json.dumps({"tampered": True}) + "\n", encoding="utf-8"
        )
    elif tamper_case == "lineage_sha_mismatch":
        (odcs_dir / "lineage.json").write_text(
            json.dumps({"edges": [], "tampered": True}) + "\n", encoding="utf-8"
        )
    elif tamper_case == "row_count_mismatch":
        manifest["contracts"][0]["row_count"] = 999
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "partition_label_mismatch":
        manifest["contracts"][1]["partitions"][0]["partition_values"] = {"state": "NY"}
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "unpartitioned_with_partition_values":
        manifest["contracts"][0]["partition_values"] = {"state": "CA"}
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "inconsistent_partition_keys":
        # Create valid Parquet at year=2024.parquet so Hive check passes, but keys differ from member 0.
        alt_rel = "turnout_panel/year=2024.parquet"
        alt_tbl = pa.table({"jurisdiction_id": ["X"], "State_Abbr": ["TX"], "Year": [2024]})
        _, alt_sha, _ = _write_parquet(data_dir / alt_rel, alt_tbl)
        manifest["contracts"][1]["partitions"][1] = {
            "parquet_rel_path": alt_rel,
            "parquet_sha256": alt_sha,
            "row_count": 1,
            "partition_values": {"year": "2024"},
        }
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "duplicate_parquet_rel_path":
        dup_part = deepcopy(manifest["contracts"][1]["partitions"][0])
        manifest["contracts"][1]["partitions"].append(dup_part)
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "duplicate_contract_rel_path":
        dup_entry = deepcopy(manifest["contracts"][0])
        dup_entry["parquet_rel_path"] = "other.parquet"
        manifest["contracts"].append(dup_entry)
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "missing_project_dataset":
        del project["artifacts"]["turnout-panel"]
        _write_json(odcs_dir / "project.ddk.json", project)
    elif tamper_case == "extra_project_dataset":
        project["artifacts"]["ghost-table"] = {
            "kind": "dataset",
            "path": "contracts/ghost.odcs.json",
            "catalogId": "urn:ddk:dataset:ghost",
        }
        _write_json(odcs_dir / "project.ddk.json", project)
    elif tamper_case == "traversal_dotdot":
        manifest["contracts"][0]["parquet_rel_path"] = "../escape.parquet"
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "traversal_dot":
        manifest["contracts"][0]["contract_rel_path"] = "./contracts/dim_state.odcs.json"
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "traversal_absolute":
        manifest["contracts"][0]["parquet_rel_path"] = "/etc/passwd"
        _write_json(odcs_dir / "manifest.json", manifest)
    elif tamper_case == "traversal_backslash":
        manifest["contracts"][0]["parquet_rel_path"] = r"sub\dim_state.parquet"
        _write_json(odcs_dir / "manifest.json", manifest)

    http_calls: list[tuple[str, str]] = []
    with pytest.raises(CatalogError) as exc_info:
        build_verified_external_descriptor(
            data_dir,
            odcs_dir,
            base_url="https://cdn.example.com",
            expected_manifest_sha256=expected_manifest_sha,
            request_fn=_recording_fail_transport(http_calls),
            sleep_fn=lambda _: None,
        )
    assert exc_info.value.code == "CATALOG-PREFLIGHT"
    assert http_calls == []


def test_parse_hive_partition_values_formats_and_errors() -> None:
    assert parse_hive_partition_values("tables/foo/state=FL.parquet") == {"state": "FL"}
    assert parse_hive_partition_values("tables/foo/year=2024/state=CA/part-0.parquet") == {
        "year": "2024",
        "state": "CA",
    }
    assert parse_hive_partition_values("tables/foo/plain.parquet") == {}
    for bad in ("tables/state=.parquet", "tables/=FL.parquet", "state=CA/state=TX.parquet"):
        with pytest.raises(CatalogError) as exc_info:
            parse_hive_partition_values(bad)
        assert exc_info.value.code == "CATALOG-PREFLIGHT"


# ---------------------------------------------------------------------------
# 2. Hardened Remote Verifier
# ---------------------------------------------------------------------------


def test_normalize_strong_etag_rules() -> None:
    md5_upper = "A1B2C3D4E5F60718293A4B5C6D7E8F90"
    assert normalize_strong_etag(f'"{md5_upper}"') == md5_upper.lower()
    assert normalize_strong_etag(f"  {md5_upper}  ") == md5_upper.lower()
    assert normalize_strong_etag(f'"{md5_upper}-4"') == f"{md5_upper.lower()}-4"
    assert normalize_strong_etag(f'"{md5_upper}-12"') == f"{md5_upper.lower()}-12"

    # Weak, wildcard, missing, malformed, or double-quoted ETags rejected cleanly.
    for invalid in (
        None,
        "",
        "   ",
        "*",
        f'W/"{md5_upper}"',
        f'w/"{md5_upper}"',
        '""abc""',
        '"bad space"',
    ):
        assert normalize_strong_etag(invalid) is None


def test_remote_verifier_retries_429_503_and_transport_with_backoff() -> None:
    payload = b"parquet-test-bytes-for-retries"
    size = len(payload)
    sha = hashlib.sha256(payload).hexdigest()
    md5_hex = hashlib.md5(payload).hexdigest()

    seen_requests: list[tuple[str, str, dict[str, str]]] = []
    sleeps: list[float] = []
    outcomes = iter(
        [
            RemoteHttpResponse(status_code=429, headers={}),
            RemoteHttpResponse(status_code=503, headers={}),
            RemoteHttpResponse(
                status_code=200,
                headers={
                    "Content-Length": str(size),
                    "ETag": f'"{md5_hex.upper()}"',
                    "Content-Encoding": "identity",
                },
            ),
        ]
    )

    def _req(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        seen_requests.append((method, url, dict(headers)))
        return next(outcomes)

    res = verify_remote_parquet_object(
        "https://cdn.example.com/data/t.parquet",
        expected_size=size,
        expected_sha256=sha,
        expected_md5=md5_hex,
        rel_path="t.parquet",
        remote_key="data/t.parquet",
        request_fn=_req,
        sleep_fn=sleeps.append,
        retry_backoff_seconds=0.5,
    )
    assert res.etag == md5_hex
    assert res.verification_method == "head_md5"
    assert len(seen_requests) == 3
    assert sleeps == [0.5, 1.0]
    for method, _, hdrs in seen_requests:
        assert method == "HEAD"
        assert hdrs["User-Agent"] == DEFAULT_HTTP_USER_AGENT
        assert hdrs["Accept-Encoding"] == "identity"

    # Also verify transient transport error retries cleanly on attempt 2.
    t_attempts = 0
    t_sleeps: list[float] = []

    def _transport_flake(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal t_attempts
        del method, url, headers
        t_attempts += 1
        if t_attempts == 1:
            raise RemoteTransportError("connection reset by peer")
        return RemoteHttpResponse(
            status_code=200,
            headers={"Content-Length": str(size), "ETag": f'"{md5_hex}"'},
        )

    res2 = verify_remote_parquet_object(
        "https://cdn.example.com/data/t.parquet",
        expected_size=size,
        expected_sha256=sha,
        expected_md5=md5_hex,
        request_fn=_transport_flake,
        sleep_fn=t_sleeps.append,
    )
    assert res2.etag == md5_hex
    assert t_attempts == 2
    assert t_sleeps == [0.5]


@pytest.mark.parametrize("status_code,expected_err_code", [
    (400, "CATALOG-REMOTE-IO"),
    (403, "CATALOG-REMOTE-IO"),
    (404, "CATALOG-REMOTE-IO"),
    (412, "CATALOG-REMOTE-IO"),
    (302, "CATALOG-REMOTE-REDIRECT"),
])
def test_remote_verifier_fails_fast_without_retry_on_4xx_and_redirects(
    status_code: int,
    expected_err_code: str,
) -> None:
    payload = b"fast-fail-body"
    calls = 0
    sleeps: list[float] = []

    def _req(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal calls
        del method, url, headers
        calls += 1
        return RemoteHttpResponse(status_code=status_code, headers={})

    with pytest.raises(CatalogError) as exc_info:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/missing.parquet",
            expected_size=len(payload),
            expected_sha256=hashlib.sha256(payload).hexdigest(),
            expected_md5=hashlib.md5(payload).hexdigest(),
            request_fn=_req,
            sleep_fn=sleeps.append,
        )
    assert exc_info.value.code == expected_err_code
    assert calls == 1
    assert sleeps == []


def test_remote_verifier_multipart_uppercase_etag_if_match_and_412_fast_fail() -> None:
    chunks = [b"chunk-one-", b"chunk-two-", b"chunk-three"]
    payload = b"".join(chunks)
    sha = hashlib.sha256(payload).hexdigest()
    md5_hex = hashlib.md5(payload).hexdigest()
    multipart_etag_upper = f"{'ABCDEF0123456789' * 2}-4"
    multipart_etag_lower = multipart_etag_upper.lower()

    recorded: list[tuple[str, dict[str, str]]] = []
    get_attempt = 0
    sleeps: list[float] = []

    def _req(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal get_attempt
        del url
        recorded.append((method, dict(headers)))
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={
                    "Content-Length": str(len(payload)),
                    "ETag": f'"{multipart_etag_upper}"',
                },
            )
        assert method == "GET"
        get_attempt += 1
        if get_attempt == 1:
            return RemoteHttpResponse(status_code=503, headers={})
        return RemoteHttpResponse(
            status_code=200,
            headers={
                "Content-Length": str(len(payload)),
                "ETag": f'"{multipart_etag_upper}"',
                "Content-Encoding": "identity",
            },
            body_iter=iter(chunks),
        )

    res = verify_remote_parquet_object(
        "https://cdn.example.com/data/multi.parquet",
        expected_size=len(payload),
        expected_sha256=sha,
        expected_md5=md5_hex,
        rel_path="multi.parquet",
        remote_key="data/multi.parquet",
        request_fn=_req,
        sleep_fn=sleeps.append,
    )
    assert res.etag == multipart_etag_lower
    assert res.verification_method == "multipart_if_match_sha256"
    assert sleeps == [0.5]
    assert [m for m, _ in recorded] == ["HEAD", "GET", "GET"]
    assert recorded[1][1]["If-Match"] == f'"{multipart_etag_lower}"'
    assert recorded[2][1]["If-Match"] == f'"{multipart_etag_lower}"'
    assert recorded[2][1]["Accept-Encoding"] == "identity"

    # 412 Precondition Failed on multipart GET must fail fast without retrying.
    get_calls = 0
    fail_sleeps: list[float] = []

    def _req_412(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal get_calls
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{multipart_etag_upper}"'},
            )
        get_calls += 1
        return RemoteHttpResponse(status_code=412, headers={})

    with pytest.raises(CatalogError) as exc_info:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/multi.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_req_412,
            sleep_fn=fail_sleeps.append,
        )
    assert exc_info.value.code == "CATALOG-REMOTE-IO"
    assert get_calls == 1
    assert fail_sleeps == []


@pytest.mark.parametrize("encoding", ["gzip", "br", "deflate", "identity, gzip"])
def test_remote_verifier_rejects_non_identity_content_encoding_head_and_get(encoding: str) -> None:
    payload = b"raw-parquet-payload"
    sha = hashlib.sha256(payload).hexdigest()
    md5_hex = hashlib.md5(payload).hexdigest()
    mp_etag = f"{'0123456789abcdef' * 2}-2"

    # 1. Rejected on HEAD
    def _head_encoded(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del method, url, headers
        return RemoteHttpResponse(
            status_code=200,
            headers={
                "Content-Length": str(len(payload)),
                "ETag": f'"{md5_hex}"',
                "Content-Encoding": encoding,
            },
        )

    with pytest.raises(CatalogError) as head_exc:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/enc.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_head_encoded,
            sleep_fn=lambda _: None,
        )
    assert head_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "Content-Encoding" in str(head_exc.value)

    # 2. Rejected on multipart GET
    def _get_encoded(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
            )
        return RemoteHttpResponse(
            status_code=200,
            headers={
                "Content-Length": str(len(payload)),
                "ETag": f'"{mp_etag}"',
                "Content-Encoding": encoding,
            },
            body_iter=iter([payload]),
        )

    with pytest.raises(CatalogError) as get_exc:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/enc.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_get_encoded,
            sleep_fn=lambda _: None,
        )
    assert get_exc.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "Content-Encoding" in str(get_exc.value)


def test_multipart_overflow_aborts_immediately_without_pulling_trailing_chunks() -> None:
    expected_payload = b"0123456789"  # 10 bytes
    sha = hashlib.sha256(expected_payload).hexdigest()
    md5_hex = hashlib.md5(expected_payload).hexdigest()
    mp_etag = f"{'fedcba9876543210' * 2}-3"

    pulled_indices: list[int] = []
    closed_flag = False
    trailing_sentinel_pulled = False

    def _chunk_stream() -> Any:
        nonlocal trailing_sentinel_pulled
        raw_chunks = [b"01234", b"56789X", b"TRAILING-NEVER-PULLED", b"MORE-NEVER-PULLED"]
        for idx, chunk in enumerate(raw_chunks):
            if idx >= 2:
                trailing_sentinel_pulled = True
            pulled_indices.append(idx)
            yield chunk

    def _mark_closed() -> None:
        nonlocal closed_flag
        closed_flag = True

    def _req(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(expected_payload)), "ETag": f'"{mp_etag}"'},
            )
        return RemoteHttpResponse(
            status_code=200,
            headers={"ETag": f'"{mp_etag}"'},
            body_iter=_chunk_stream(),
            close_fn=_mark_closed,
        )

    with pytest.raises(CatalogError) as exc_info:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/overflow.parquet",
            expected_size=len(expected_payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_req,
            sleep_fn=lambda _: None,
        )
    assert exc_info.value.code == "CATALOG-REMOTE-INTEGRITY"
    assert "overflow" in str(exc_info.value).lower()
    assert pulled_indices == [0, 1]
    assert trailing_sentinel_pulled is False
    assert closed_flag is True


def test_verify_remote_objects_semaphore_limit_and_cancel_on_first_failure() -> None:
    payload = b"multipart-concurrency-check-bytes"
    sha = hashlib.sha256(payload).hexdigest()
    md5_hex = hashlib.md5(payload).hexdigest()
    mp_etag = f"{'1122334455667788' * 2}-5"

    # Part A: Semaphore(2) bounds concurrent multipart GET streams even with max_workers=6.
    lock = threading.Lock()
    active_gets = 0
    peak_gets = 0
    gate = threading.Barrier(2, timeout=5.0)

    def _concurrency_req(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal active_gets, peak_gets
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
            )

        def _body() -> Any:
            nonlocal active_gets, peak_gets
            with lock:
                active_gets += 1
                peak_gets = max(peak_gets, active_gets)
            try:
                try:
                    gate.wait()
                except threading.BrokenBarrierError:
                    pass
                yield payload
            finally:
                with lock:
                    active_gets -= 1

        return RemoteHttpResponse(
            status_code=200,
            headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
            body_iter=_body(),
        )

    checks = [
        RemoteObjectCheck(
            rel_path=f"part_{i}.parquet",
            url=f"https://cdn.example.com/data/part_{i}.parquet",
            remote_key=f"data/part_{i}.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
        )
        for i in range(6)
    ]
    verified = verify_remote_objects(
        checks,
        max_workers=6,
        multipart_concurrency=2,
        request_fn=_concurrency_req,
        sleep_fn=lambda _: None,
    )
    assert len(verified) == 6
    assert peak_gets == 2

    # Part B: Cancel-on-first-failure prevents queued futures from running.
    started_urls: list[str] = []
    started_lock = threading.Lock()
    blocker = threading.Event()
    fail_now = threading.Event()

    def _cancel_req(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del method, headers
        with started_lock:
            started_urls.append(url)
        if url.endswith("/item_0.parquet"):
            fail_now.wait(timeout=2.0)
            return RemoteHttpResponse(status_code=404, headers={})
        if url.endswith("/item_1.parquet"):
            fail_now.set()
            blocker.wait(timeout=2.0)
        return RemoteHttpResponse(
            status_code=200,
            headers={"Content-Length": str(len(payload)), "ETag": f'"{md5_hex}"'},
        )

    cancel_checks = [
        RemoteObjectCheck(
            rel_path=f"item_{i}.parquet",
            url=f"https://cdn.example.com/data/item_{i}.parquet",
            remote_key=f"data/item_{i}.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
        )
        for i in range(12)
    ]
    try:
        with pytest.raises(CatalogError) as exc_info:
            verify_remote_objects(
                cancel_checks,
                max_workers=2,
                request_fn=_cancel_req,
                sleep_fn=lambda _: None,
            )
        assert exc_info.value.code == "CATALOG-REMOTE-IO"
        # Only the 2 workers active when item_0 failed should have started; queued items 2..11 cancelled!
        with started_lock:
            assert len(started_urls) <= 3
    finally:
        blocker.set()


def test_stdlib_http_transport_loopback_head_and_multipart_get() -> None:
    payload = b"loopback-multipart-parquet-bytes-" * 16
    sha = hashlib.sha256(payload).hexdigest()
    md5_hex = hashlib.md5(payload).hexdigest()
    mp_etag = f"{'aabbccddeeff0011' * 2}-2"
    seen_headers: list[tuple[str, str | None, str | None, str | None]] = []
    head_hits = 0

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_HEAD(self) -> None:
            nonlocal head_hits
            seen_headers.append((
                "HEAD",
                self.headers.get("User-Agent"),
                self.headers.get("Accept-Encoding"),
                self.headers.get("If-Match"),
            ))
            head_hits += 1
            if self.path == "/data/retry-mp.parquet" and head_hits == 1:
                self.send_response(429)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("ETag", f'"{mp_etag.upper()}"')
            self.end_headers()

        def do_GET(self) -> None:
            seen_headers.append((
                "GET",
                self.headers.get("User-Agent"),
                self.headers.get("Accept-Encoding"),
                self.headers.get("If-Match"),
            ))
            if self.headers.get("If-Match") != f'"{mp_etag}"':
                self.send_response(412)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("ETag", f'"{mp_etag.upper()}"')
            self.end_headers()
            self.wfile.write(payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        transport = StdlibHttpTransport(
            connect_timeout=5.0,
            read_timeout=5.0,
            allow_insecure_http=True,
            chunk_size=64,
        )
        res = verify_remote_parquet_object(
            f"http://127.0.0.1:{port}/data/retry-mp.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=transport,
            sleep_fn=lambda _: None,
            allow_insecure_http=True,
        )
        assert res.etag == mp_etag
        assert res.verification_method == "multipart_if_match_sha256"
        assert len(seen_headers) == 3
        for method, ua, ae, if_match in seen_headers:
            assert ua == DEFAULT_HTTP_USER_AGENT
            assert ae == "identity"
            if method == "GET":
                assert if_match == f'"{mp_etag}"'
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


# ---------------------------------------------------------------------------
# 3. URL Overrides, Non-Mutating FK Scrubbing, Tarjan SCC, Coverage
# ---------------------------------------------------------------------------


def test_resolve_url_overrides_valid_and_fail_closed() -> None:
    known = {"a.parquet", "b.parquet", "c.parquet"}
    sha_dir = "a" * 64
    resolved = resolve_url_overrides(
        {
            "a.parquet": f"data/objects/{sha_dir}/a.parquet",
            "b.parquet": f"https://cdn.example.com/data/objects/{'b' * 64}/b.parquet",
            "c.parquet": "https://mirror.example.org/objects/c.parquet",
        },
        known,
        base_url="https://cdn.example.com",
    )
    assert resolved["a.parquet"].remote_key == f"data/objects/{sha_dir}/a.parquet"
    assert resolved["a.parquet"].url == f"https://cdn.example.com/data/objects/{sha_dir}/a.parquet"
    assert resolved["a.parquet"].explicit_url is None

    assert resolved["b.parquet"].remote_key == f"data/objects/{'b' * 64}/b.parquet"
    assert resolved["b.parquet"].explicit_url is None

    assert resolved["c.parquet"].remote_key == "objects/c.parquet"
    assert resolved["c.parquet"].explicit_url == "https://mirror.example.org/objects/c.parquet"

    # Fail-closed rejections:
    bad_cases = [
        {"unknown.parquet": "data/objects/x.parquet"},
        {"a.parquet": "../escape.parquet"},
        {"a.parquet": "/absolute/key.parquet"},
        {"a.parquet": "data/./a.parquet"},
        {"a.parquet": r"data\a.parquet"},
        {"a.parquet": "http://cdn.example.com/data/a.parquet"},
        {"a.parquet": "https://user:pass@cdn.example.com/data/a.parquet"},
        {"a.parquet": "https://cdn.example.com/data/a.parquet?sig=1"},
        {"a.parquet": "https://cdn.example.com/"},
        {"a.parquet": "s3://bucket/data/a.parquet"},
        {"a.parquet": "file:///etc/passwd"},
        {"a.parquet": "data/dup.parquet", "b.parquet": "data/dup.parquet"},
        {"a.parquet": "data/same.parquet", "b.parquet": "https://cdn.example.com/data/same.parquet"},
    ]
    for bad in bad_cases:
        with pytest.raises(CatalogError):
            resolve_url_overrides(bad, known, base_url="https://cdn.example.com")


def test_scrub_hidden_contract_relationships_non_mutating() -> None:
    project_doc = {
        "relationships": [
            {"id": "rel-top-pub", "source": {"dataset": "pub-a"}, "target": {"dataset": "pub-b"}},
            {"id": "rel-top-hid", "source": {"dataset": "pub-a"}, "target": {"dataset": "hid-c"}},
        ],
        "catalog": {
            "relationships": [
                {"id": "rel-cat-pub", "source": {"dataset": "pub-a"}, "target": {"dataset": "pub-b"}},
                {"id": "rel-cat-hid-src", "source": {"dataset": "hid-c"}, "target": {"dataset": "pub-b"}},
                {
                    "id": "rel-cat-ext",
                    "source": {"dataset": "pub-a"},
                    "target": {"catalog": "urn:peer:cat", "dataset": "peer-dim"},
                },
            ]
        },
        "artifacts": {
            "pub-a": {"kind": "dataset", "path": "a.json", "catalogId": "urn:ds:pub-a"},
            "pub-b": {"kind": "dataset", "path": "b.json", "catalogId": "urn:ds:pub-b"},
            "hid-c": {"kind": "dataset", "path": "c.json", "catalogId": "urn:ds:hid-c"},
        },
    }
    contracts = {
        "pub-a": _odcs_contract(
            contract_id="urn:c:a",
            table_name="pub_a",
            properties=[
                {"name": "id", "logicalType": "string"},
                {"name": "b_id", "logicalType": "string"},
                {"name": "c_id", "logicalType": "string"},
            ],
            relationships=[
                {"type": "foreignKey", "from": "pub_a.b_id", "to": "pub_b.id"},
                {"type": "foreignKey", "from": "pub_a.c_id", "to": "hid_c.id"},
                {"type": "foreignKey", "from": "pub_a.c_id", "to": "schema/hid_c/properties/id"},
                {"type": "foreignKey", "from": "pub_a.b_id", "to": "schema/pub_b/properties/id"},
            ],
            extra_schemas=[
                {
                    "name": "pub_a_aux",
                    "logicalType": "object",
                    "properties": [{"name": "c_ref", "logicalType": "string"}],
                    "relationships": [{"type": "foreignKey", "from": "c_ref", "to": ["hid_c.id"]}],
                }
            ],
        ),
        "pub-b": _odcs_contract(
            contract_id="urn:c:b",
            table_name="pub_b",
            properties=[{"name": "id", "logicalType": "string"}],
        ),
        "hid-c": _odcs_contract(
            contract_id="urn:c:c",
            table_name="hid_c",
            properties=[{"name": "id", "logicalType": "string"}],
        ),
    }

    orig_project = deepcopy(project_doc)
    orig_contracts = deepcopy(contracts)

    scrubbed_proj, scrubbed_contracts = scrub_hidden_contract_relationships(
        project_doc,
        contracts,
        {"pub-a", "pub-b"},
    )

    # Inputs strictly unmutated!
    assert project_doc == orig_project
    assert contracts == orig_contracts

    assert [r["id"] for r in scrubbed_proj["relationships"]] == ["rel-top-pub"]
    assert [r["id"] for r in scrubbed_proj["catalog"]["relationships"]] == ["rel-cat-pub", "rel-cat-ext"]
    assert set(scrubbed_contracts) == {"pub-a", "pub-b"}
    assert scrubbed_contracts["pub-a"]["schema"][0]["relationships"] == [
        {"type": "foreignKey", "from": "pub_a.b_id", "to": "pub_b.id"},
        {"type": "foreignKey", "from": "pub_a.b_id", "to": "schema/pub_b/properties/id"},
    ]
    assert "relationships" not in scrubbed_contracts["pub-a"]["schema"][1]


def test_tarjan_scc_and_project_public_lineage() -> None:
    # Direct assert_dag_tarjan tests:
    assert_dag_tarjan({"a", "b", "c"}, [("a", "b"), ("b", "c")])
    with pytest.raises(CatalogError):
        assert_dag_tarjan({"a", "b"}, [("a", "a")])  # self-loop
    with pytest.raises(CatalogError):
        assert_dag_tarjan({"a", "b", "c"}, [("a", "b"), ("b", "c"), ("c", "a")])  # cycle
    with pytest.raises(CatalogError):
        assert_dag_tarjan({"a", "b"}, [("a", "ghost")])  # dangling endpoint

    # Happy contraction: pub_a -> hid_1 -> hid_2 -> pub_b, pub_b -> pub_c, external -> hid_1
    lineage_doc = {
        "nodes": ["pub_a", "hid_1", "hid_2", "pub_b", "pub_c"],
        "edges": [
            {"from_kind": "local_dataset", "from_id": "pub_a", "to_dataset_id": "hid_1"},
            {"from_kind": "local_dataset", "from_id": "hid_1", "to_dataset_id": "hid_2"},
            {"from_kind": "local_dataset", "from_id": "hid_2", "to_dataset_id": "pub_b"},
            {"from_kind": "local_dataset", "from_id": "pub_b", "to_dataset_id": "pub_c"},
            {
                "from_kind": "external_upstream",
                "from_id": "EAC EAVS",
                "from_origin": "publisher",
                "to_dataset_id": "hid_1",
            },
            {
                "from_kind": "external_upstream",
                "from_id": "MIT MEDSL",
                "from_origin": "third_party",
                "to_dataset_id": "pub_b",
            },
        ],
    }
    proj = project_public_lineage(lineage_doc, {"pub_a", "pub_b", "pub_c"})
    assert proj.derivations == (
        {"upstream": "pub_a", "downstream": "pub_b"},
        {"upstream": "pub_b", "downstream": "pub_c"},
    )
    assert proj.propagated_external["pub_b"] == (("EAC EAVS", "publisher", "hid_1"),)
    assert "pub_c" not in proj.propagated_external  # stops at first public descendant!
    assert proj.direct_external["pub_b"] == (("MIT MEDSL", "third_party"),)

    # Pre-contraction pub -> hidden+ -> pub cycle caught!
    cycle_pub_hid = {
        "edges": [
            {"from_kind": "local_dataset", "from_id": "pub_a", "to_dataset_id": "hid_1"},
            {"from_kind": "local_dataset", "from_id": "hid_1", "to_dataset_id": "hid_2"},
            {"from_kind": "local_dataset", "from_id": "hid_2", "to_dataset_id": "pub_a"},
        ]
    }
    with pytest.raises(CatalogError) as exc_cyc:
        project_public_lineage(cycle_pub_hid, {"pub_a"})
    assert exc_cyc.value.code == "CATALOG-LINEAGE"

    # Hidden-only cycle caught even when disconnected from public nodes!
    hidden_cycle = {
        "edges": [
            {"from_kind": "local_dataset", "from_id": "hid_x", "to_dataset_id": "hid_y"},
            {"from_kind": "local_dataset", "from_id": "hid_y", "to_dataset_id": "hid_x"},
        ]
    }
    with pytest.raises(CatalogError) as exc_hid:
        project_public_lineage(hidden_cycle, {"pub_a"})
    assert exc_hid.value.code == "CATALOG-LINEAGE"

    # Unknown local_dataset from_id caught!
    unknown_from = {
        "edges": [
            {"from_kind": "local_dataset", "from_id": "ghost_ds", "to_dataset_id": "pub_a"},
        ]
    }
    with pytest.raises(CatalogError) as exc_unk:
        project_public_lineage(unknown_from, {"pub_a"})
    assert exc_unk.value.code == "CATALOG-LINEAGE"


def test_observe_parquet_coverage_metadata_stats_and_column_projection_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Pure row-group statistics path (numeric Year + constant single-state State_Abbr + huge unrelated col).
    p_stats = tmp_path / "stats_only.parquet"
    _write_parquet(
        p_stats,
        pa.table(
            {
                "Year": pa.array([2016, 2020, 2024], type=pa.int64()),
                "State_Abbr": pa.array(["CA", "CA", "CA"], type=pa.string()),
                "unrelated_blob": pa.array(["x" * 100, "y" * 100, "z" * 100], type=pa.string()),
            }
        ),
    )

    orig_iter_batches = pq.ParquetFile.iter_batches
    requested_columns: list[list[str]] = []

    def _spy_iter_batches(self: pq.ParquetFile, *args: Any, **kwargs: Any) -> Any:
        cols = list(kwargs.get("columns") or ())
        requested_columns.append(cols)
        return orig_iter_batches(self, *args, **kwargs)

    monkeypatch.setattr(pq.ParquetFile, "iter_batches", _spy_iter_batches)

    cov_stats = observe_parquet_coverage([p_stats])
    assert cov_stats.min_year == 2016
    assert cov_stats.max_year == 2024
    assert cov_stats.year_bounds == (2016, 2024)
    assert cov_stats.states == frozenset({"CA"})
    assert cov_stats.used_row_group_stats is True
    assert requested_columns == []  # ZERO column payloads decoded!

    # 2. Fallback path: no statistics written + multi-state FIPS + date column + unrelated column.
    p_nostats = tmp_path / "no_stats.parquet"
    _write_parquet(
        p_nostats,
        pa.table(
            {
                "election_date": pa.array([date(2018, 11, 6), date(2022, 11, 8)], type=pa.date32()),
                "state_fips": pa.array(["06", "11"], type=pa.string()),
                "unrelated_huge": pa.array(["payload1", "payload2"], type=pa.string()),
            }
        ),
        write_statistics=False,
    )
    cov_fallback = observe_parquet_coverage([p_nostats])
    assert cov_fallback.year_bounds == (2018, 2022)
    assert cov_fallback.states == frozenset({"CA", "DC"})
    assert requested_columns == [["election_date", "state_fips"]]
    assert all("unrelated_huge" not in cols for cols in requested_columns)

    # 3. Sentinel year (0) triggers exact fallback instead of skipping min year.
    p_sentinel = tmp_path / "sentinel.parquet"
    _write_parquet(
        p_sentinel,
        pa.table(
            {
                "Year": pa.array([0, 2020, 2024], type=pa.int64()),
                "state_name": pa.array(["Puerto Rico", "California", "Unknown"], type=pa.string()),
            }
        ),
    )
    cov_sent = observe_parquet_coverage([p_sentinel])
    assert cov_sent.year_bounds == (2020, 2024)
    assert cov_sent.states == frozenset({"CA", "PR"})


# ---------------------------------------------------------------------------
# 4. End-to-End eavs_clc-Shaped Multi-Table Descriptor -> External Bundle
# ---------------------------------------------------------------------------


def test_eavs_clc_shaped_end_to_end_public_projection_and_external_bundle(tmp_path: Path) -> None:
    data_dir = tmp_path / "local_data"
    odcs_dir = tmp_path / "local_odcs"
    r2_dir = tmp_path / "r2_bucket"
    data_dir.mkdir(parents=True, exist_ok=True)
    odcs_dir.mkdir(parents=True, exist_ok=True)
    r2_dir.mkdir()
    class _R2EtagStorage(LocalFilesystemStorageAdapter):
        def __init__(self, root: Path) -> None:
            super().__init__(root)
            self._etags: dict[Path, str] = {}

        def put_with_etag(self, key: str, data: bytes, etag: str) -> None:
            self.put_bytes(key, data)
            self._etags[self._resolve(key)] = f'"{etag}"'

        def _etag(self, path: Path) -> str:
            return self._etags.get(path, super()._etag(path))

    storage = _R2EtagStorage(r2_dir)

    # 1. Public unpartitioned table with alternate identity (orgs: org_pk + alternate ein)
    orgs_tbl = pa.table(
        {
            "org_pk": pa.array(["org-1", "org-2"], type=pa.string()),
            "ein": pa.array(["12-3456789", "98-7654321"], type=pa.string()),
            "state_abbr": pa.array(["CA", "TX"], type=pa.string()),
        }
    )
    orgs_rel = "dim_orgs.parquet"
    orgs_size, orgs_sha, orgs_md5 = _write_parquet(data_dir / orgs_rel, orgs_tbl)
    orgs_contract = _odcs_contract(
        contract_id="urn:eavs:contract:dim-orgs",
        table_name="dim_orgs",
        properties=[
            {
                "name": "org_pk",
                "logicalType": "string",
                "physicalType": "string",
                "primaryKey": True,
                "primaryKeyPosition": 1,
                "required": True,
            },
            {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "state_abbr", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    orgs_c_rel = "contracts/dim_orgs.odcs.json"
    orgs_c_sha = _write_json(odcs_dir / orgs_c_rel, orgs_contract)

    # 2. Hidden internal staging table (must be excluded from public projection & HTTP checks!)
    staging_tbl = pa.table(
        {
            "stg_id": pa.array(["s-1"], type=pa.string()),
            "ein": pa.array(["12-3456789"], type=pa.string()),
        }
    )
    staging_rel = "internal_staging.parquet"
    _, staging_sha, _ = _write_parquet(data_dir / staging_rel, staging_tbl)
    staging_contract = _odcs_contract(
        contract_id="urn:eavs:contract:internal-staging",
        table_name="internal_staging",
        properties=[
            {
                "name": "stg_id",
                "logicalType": "string",
                "physicalType": "string",
                "primaryKey": True,
                "primaryKeyPosition": 1,
                "required": True,
            },
            {"name": "ein", "logicalType": "string", "physicalType": "string", "required": True},
        ],
    )
    staging_c_rel = "contracts/internal_staging.odcs.json"
    staging_c_sha = _write_json(odcs_dir / staging_c_rel, staging_contract)

    # 3. Public Hive-partitioned mart table (state=CA, state=TX) with FK to BOTH public dim_orgs
    #    AND hidden internal_staging (the hidden FK must be scrubbed non-mutatingly!).
    mart_parts = []
    mart_bytes_by_rel: dict[str, tuple[bytes, str, str]] = {}
    for st, yr, ein in (("CA", 2020, "12-3456789"), ("TX", 2024, "98-7654321")):
        t = pa.table(
            {
                "grant_id": pa.array([f"g-{st}-1"], type=pa.string()),
                "State_Abbr": pa.array([st], type=pa.string()),
                "Year": pa.array([yr], type=pa.int64()),
                "funder_ein": pa.array([ein], type=pa.string()),
                "stg_ref": pa.array(["s-1"], type=pa.string()),
            }
        )
        rel = f"mart_grants/state={st}.parquet"
        _, sha, md5 = _write_parquet(data_dir / rel, t)
        raw_bytes = (data_dir / rel).read_bytes()
        mart_bytes_by_rel[rel] = (raw_bytes, sha, md5)
        mart_parts.append(
            {
                "parquet_rel_path": rel,
                "parquet_sha256": sha,
                "row_count": t.num_rows,
                "partition_values": {"state": st},
            }
        )

    mart_contract = _odcs_contract(
        contract_id="urn:eavs:contract:mart-grants",
        table_name="mart_grants",
        properties=[
            {
                "name": "grant_id",
                "logicalType": "string",
                "physicalType": "string",
                "primaryKey": True,
                "primaryKeyPosition": 1,
                "required": True,
            },
            {"name": "State_Abbr", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "Year", "logicalType": "integer", "physicalType": "int64", "required": True},
            {"name": "funder_ein", "logicalType": "string", "physicalType": "string", "required": True},
            {"name": "stg_ref", "logicalType": "string", "physicalType": "string", "required": True},
        ],
        relationships=[
            {"type": "foreignKey", "from": "mart_grants.funder_ein", "to": "dim_orgs.ein"},
            {"type": "foreignKey", "from": "mart_grants.stg_ref", "to": "internal_staging.stg_id"},
        ],
    )
    mart_c_rel = "contracts/mart_grants.odcs.json"
    mart_c_sha = _write_json(odcs_dir / mart_c_rel, mart_contract)

    # 4. Lineage: dim-orgs -> internal-staging -> mart-grants + external_upstream on hidden node.
    lineage_doc = {
        "edges": [
            {
                "from_kind": "local_dataset",
                "from_id": "urn:eavs:ds:dim-orgs",
                "to_dataset_id": "urn:eavs:ds:internal-staging",
            },
            {
                "from_kind": "local_dataset",
                "from_id": "urn:eavs:ds:internal-staging",
                "to_dataset_id": "urn:eavs:ds:mart-grants",
            },
            {
                "from_kind": "external_upstream",
                "from_id": "IRS Form 990 Schedule I",
                "from_origin": "publisher",
                "to_dataset_id": "urn:eavs:ds:internal-staging",
            },
        ]
    }
    lineage_sha = _write_json(odcs_dir / "lineage.json", lineage_doc)

    # 5. Multi-product ODPS with inputPorts (external feed + public + hidden) & outputPorts.
    finance_product = {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:eavs:product:finance-grants",
        "version": "1.0.0",
        "name": "finance-grants",
        "status": "active",
        "inputPorts": [
            {"name": "irs_990_upstream_feed"},
            {"name": "dim-orgs", "version": "1.0.0", "contractId": "urn:eavs:contract:dim-orgs"},
            {
                "name": "internal-staging",
                "version": "1.0.0",
                "contractId": "urn:eavs:contract:internal-staging",
            },
        ],
        "outputPorts": [
            {"name": "mart-grants", "version": "1.0.0", "contractId": "urn:eavs:contract:mart-grants"},
            {
                "name": "internal-staging",
                "version": "1.0.0",
                "contractId": "urn:eavs:contract:internal-staging",
            },
        ],
    }
    prod_rel = "products/finance-grants.odps.json"
    prod_sha = _write_json(odcs_dir / prod_rel, finance_product)

    manifest = {
        "lineage_rel_path": "lineage.json",
        "lineage_sha256": lineage_sha,
        "odps_products": [{"alias": "finance-grants", "sha256": prod_sha}],
        "contracts": [
            {
                "dataset_id": "urn:eavs:ds:dim-orgs",
                "table_name": "dim_orgs",
                "contract_rel_path": orgs_c_rel,
                "contract_sha256": orgs_c_sha,
                "parquet_rel_path": orgs_rel,
                "parquet_sha256": orgs_sha,
                "row_count": orgs_tbl.num_rows,
                "visibility": "public",
                "layer": "source",
            },
            {
                "dataset_id": "urn:eavs:ds:internal-staging",
                "table_name": "internal_staging",
                "contract_rel_path": staging_c_rel,
                "contract_sha256": staging_c_sha,
                "parquet_rel_path": staging_rel,
                "parquet_sha256": staging_sha,
                "row_count": staging_tbl.num_rows,
                "visibility": "internal",
                "layer": "extracted",
            },
            {
                "dataset_id": "urn:eavs:ds:mart-grants",
                "table_name": "mart_grants",
                "contract_rel_path": mart_c_rel,
                "contract_sha256": mart_c_sha,
                "parquet_rel_path": "mart_grants",
                "partitions": mart_parts,
                "visibility": "public",
                "layer": "answers",
            },
        ],
    }
    manifest_sha = _write_json(odcs_dir / "manifest.json", manifest)

    project = {
        "id": "urn:eavs:project:election-admin",
        "version": "2.0.0",
        "catalog": {
            "id": "urn:eavs:catalog:election-admin",
            "identities": [
                {
                    "dataset": "dim-orgs",
                    "kind": "key",
                    "scope": "dataset_version",
                    "meaning": "Alternate EIN unique key.",
                    "fields": [{"path": [{"field": "ein"}], "physicalType": "string", "virtual": False}],
                },
                {
                    "dataset": "internal-staging",
                    "kind": "key",
                    "scope": "dataset_version",
                    "meaning": "Hidden identity that must be filtered out.",
                    "fields": [{"path": [{"field": "ein"}], "physicalType": "string", "virtual": False}],
                },
            ],
            "relationships": [
                {
                    "id": "urn:eavs:rel:grant-to-org",
                    "match": "equal",
                    "cardinality": "many_to_one",
                    "scope": "same_release",
                    "resolution": "unresolved_allowed",
                    "nulls": "skip",
                    "meaning": "Links grants to funder org via alternate EIN key.",
                    "source": {"dataset": "mart-grants", "paths": [[{"field": "funder_ein"}]]},
                    "target": {"dataset": "dim-orgs", "paths": [[{"field": "ein"}]]},
                },
                {
                    "id": "urn:eavs:rel:grant-to-hidden-staging",
                    "match": "equal",
                    "cardinality": "many_to_one",
                    "scope": "same_release",
                    "resolution": "unresolved_allowed",
                    "nulls": "skip",
                    "meaning": "Internal relationship that must be scrubbed.",
                    "source": {"dataset": "mart-grants", "paths": [[{"field": "stg_ref"}]]},
                    "target": {"dataset": "internal-staging", "paths": [[{"field": "stg_id"}]]},
                },
            ],
        },
        "artifacts": {
            "dim-orgs": {
                "kind": "dataset",
                "path": orgs_c_rel,
                "catalogId": "urn:ddk:dataset:dim-orgs",
                "role": "source_record",
                "origin": "publisher",
            },
            "internal-staging": {
                "kind": "dataset",
                "path": staging_c_rel,
                "catalogId": "urn:ddk:dataset:internal-staging",
                "role": "derived",
                "origin": "rule",
            },
            "mart-grants": {
                "kind": "dataset",
                "path": mart_c_rel,
                "catalogId": "urn:ddk:dataset:mart-grants",
                "role": "application",
                "origin": "rule",
            },
            "finance-grants": {
                "kind": "product",
                "path": prod_rel,
            },
        },
    }
    _write_json(odcs_dir / "project.ddk.json", project)

    # Content-addressed R2 object override for dim_orgs; standard keys for mart partitions.
    orgs_override_key = f"data/objects/{orgs_sha}/dim_orgs.parquet"
    orgs_raw_bytes = (data_dir / orgs_rel).read_bytes()
    storage.put_with_etag(orgs_override_key, orgs_raw_bytes, orgs_md5)

    remote_objects: dict[str, tuple[bytes, str]] = {
        f"https://cdn.example.com/{orgs_override_key}": (orgs_raw_bytes, orgs_md5.upper()),
    }
    for rel, (raw_bytes, _sha, md5) in mart_bytes_by_rel.items():
        r2_key = f"data/{rel}"
        # Serve TX partition with a multipart ETag to exercise If-Match streamed SHA-256 readback!
        etag_lower = f"{md5}-3" if "state=TX" in rel else md5
        storage.put_with_etag(r2_key, raw_bytes, etag_lower)
        remote_objects[f"https://cdn.example.com/{r2_key}"] = (raw_bytes, etag_lower.upper())

    http_log: list[tuple[str, str]] = []

    def _mock_r2(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        http_log.append((method, url))
        assert "internal_staging" not in url  # Hidden table must NEVER be fetched!
        assert headers["User-Agent"] == DEFAULT_HTTP_USER_AGENT
        assert headers["Accept-Encoding"] == "identity"
        raw_bytes, etag = remote_objects[url]
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(raw_bytes)), "ETag": f'"{etag}"'},
            )
        assert method == "GET"
        assert headers["If-Match"] == f'"{etag.lower()}"'
        mid = len(raw_bytes) // 2
        return RemoteHttpResponse(
            status_code=200,
            headers={"Content-Length": str(len(raw_bytes)), "ETag": f'"{etag}"'},
            body_iter=iter([raw_bytes[:mid], raw_bytes[mid:]]),
        )

    descriptor = build_verified_external_descriptor(
        data_dir,
        odcs_dir,
        base_url="https://cdn.example.com",
        dataset="eavs-shaped-demo",
        authority="urn:eavs:authority",
        observed_at="2026-12-20T00:00:00Z",
        public_only=True,
        required_public_aliases={"dim-orgs"},
        partition_columns={"state": "State_Abbr"},
        url_overrides={orgs_rel: orgs_override_key},
        expected_manifest_sha256=manifest_sha,
        request_fn=_mock_r2,
        sleep_fn=lambda _: None,
    )

    # Zero host paths anywhere in serialized descriptor!
    desc_json = json.dumps(descriptor)
    assert str(tmp_path) not in desc_json
    assert str(data_dir) not in desc_json
    assert str(odcs_dir) not in desc_json
    assert str(Path.home()) not in desc_json
    assert "file://" not in desc_json
    assert all(isinstance(t["contract"], dict) for t in descriptor["tables"])
    assert [t["table_name"] for t in descriptor["tables"]] == ["dim-orgs", "mart-grants"]
    assert descriptor["derivations"] == [{"upstream": "dim-orgs", "downstream": "mart-grants"}]
    assert [r["id"] for r in descriptor["relationships"]] == ["urn:eavs:rel:grant-to-org"]
    assert [i["dataset"] for i in descriptor["identities"]] == ["dim-orgs"]

    # Observed coverage on mart-grants partitions via observe_parquet_coverage.
    mart_cov = observe_parquet_coverage(
        [data_dir / f"mart_grants/state={st}.parquet" for st in ("CA", "TX")]
    )
    assert mart_cov.year_bounds == (2020, 2024)
    assert mart_cov.states == frozenset({"CA", "TX"})

    # Verify full end-to-end acceptance through build_external_generation_bundle(...)!
    bundle = build_external_generation_bundle(
        descriptor=descriptor,
        destination=RemoteDestination(
            owned_prefix="s3://test-bucket/data",
            release_prefix="data/releases",
            pointer_key="data/current.json",
            properties={"public_base_url": "https://cdn.example.com"},
        ),
        output_dir=tmp_path / "bundle_out",
        storage=storage,
        audience="public",
        verify_schema_parity=True,
    )

    catalog_doc = json.loads((bundle.catalog_dir / "catalog.ddk.json").read_text(encoding="utf-8"))
    lock_doc = json.loads((bundle.catalog_dir / "catalog.lock.json").read_text(encoding="utf-8"))

    # Verify all public tables, products, ports, alternate identities, relationships, derivations, and overrides!
    assert {ds["alias"] for ds in catalog_doc["datasets"]} == {"dim-orgs", "mart-grants"}
    assert "internal-staging" not in json.dumps(catalog_doc)
    assert len(catalog_doc["products"]) == 1
    # Descriptor product preserves external inputPort + public ports, excludes hidden ports.
    assert [p["name"] for p in descriptor["products"]["finance-grants"]["inputPorts"]] == [
        "irs_990_upstream_feed",
        "dim-orgs",
    ]
    assert [p["name"] for p in descriptor["products"]["finance-grants"]["outputPorts"]] == [
        "mart-grants",
    ]

    # Assembled catalog preserves public inputPort & outputPort bindings and excludes hidden ports.
    prod_ports = [
        (p["direction"], p["port"], p.get("dataset"))
        for p in catalog_doc["products"][0]["ports"]
    ]
    assert prod_ports == [
        ("input", "dim-orgs", "dim-orgs"),
        ("output", "mart-grants", "mart-grants"),
    ]
    assert any(
        ident.get("dataset") == "dim-orgs" and ident.get("kind") == "key"
        for ident in catalog_doc.get("identities", ())
    )
    assert any(
        rel["source"]["dataset"] == "mart-grants" and rel["target"]["dataset"] == "dim-orgs"
        for rel in catalog_doc["relationships"]
    )
    assert validate_document(catalog_doc, "catalog") == []
    proj_exts = catalog_doc["extensions"]["urn:ddk:catalog:assembly"]["projectExtensions"]
    assert proj_exts[0]["extensions"]["urn:ddk:lineage:derivations"] == [
        {"upstream": "dim-orgs", "downstream": "mart-grants"}
    ]
    assert orgs_override_key in json.dumps(catalog_doc)
    assert orgs_override_key in bundle.plan.external_member_keys
    assert orgs_override_key in bundle.plan.manifest_bytes.decode("utf-8")
    assert validate_document(lock_doc, "lock") == []


# ---------------------------------------------------------------------------
# 5. Regression Tests (Blind Review Findings)
# ---------------------------------------------------------------------------


def test_observe_parquet_coverage_preceding_nested_columns_ranges_empty_and_all_null(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Nested struct (2 leaves) + list<string> (1 leaf) BEFORE Year and State_Abbr!
    #    Arrow field indices are 2 and 3, while Parquet leaf column indices are 3 and 4.
    p_nested = tmp_path / "preceding_nested.parquet"
    nested_tbl = pa.table(
        {
            "meta": pa.array(
                [{"a": 99999, "b": "ZZ"}, {"a": 1, "b": "YY"}],
                type=pa.struct([("a", pa.int64()), ("b", pa.string())]),
            ),
            "tags": pa.array([["t1", "t2"], ["t3"]], type=pa.list_(pa.string())),
            "Year": pa.array([2016, 2024], type=pa.int64()),
            "State_Abbr": pa.array(["CA", "CA"], type=pa.string()),
        }
    )
    _write_parquet(p_nested, nested_tbl)

    orig_iter_batches = pq.ParquetFile.iter_batches
    iter_calls: list[list[str]] = []

    def _spy_iter(self: pq.ParquetFile, *args: Any, **kwargs: Any) -> Any:
        iter_calls.append(list(kwargs.get("columns") or ()))
        return orig_iter_batches(self, *args, **kwargs)

    monkeypatch.setattr(pq.ParquetFile, "iter_batches", _spy_iter)

    cov_nested = observe_parquet_coverage([p_nested])
    assert cov_nested.year_bounds == (2016, 2024)
    assert cov_nested.states == frozenset({"CA"})
    assert cov_nested.used_row_group_stats is True
    assert iter_calls == []  # Exact Parquet leaf indices used directly from metadata!

    # 2. Nested column sharing a candidate name ("state" is struct) skipped cleanly for primitive "state_abbr".
    p_nested_named = tmp_path / "nested_state_col.parquet"
    _write_parquet(
        p_nested_named,
        pa.table(
            {
                "state": pa.array([{"code": "XX"}], type=pa.struct([("code", pa.string())])),
                "state_abbr": pa.array(["NY"], type=pa.string()),
                "year": pa.array([2022], type=pa.int64()),
            }
        ),
    )
    cov_named = observe_parquet_coverage([p_nested_named])
    assert cov_named.year_bounds == (2022, 2022)
    assert cov_named.states == frozenset({"NY"})

    # 3. Range strings ("2016-2020", "2020/2024", "2018,2022") extract BOTH endpoints.
    p_ranges = tmp_path / "year_ranges.parquet"
    _write_parquet(
        p_ranges,
        pa.table(
            {
                "cycle": pa.array(["2016-2020", "2020/2024", "2018,2022", "20202024"], type=pa.string()),
            }
        ),
    )
    cov_ranges = observe_parquet_coverage([p_ranges])
    assert cov_ranges.year_bounds == (2016, 2024)

    # 4. Empty Parquet file (0 rows) and all-null columns handled cleanly.
    p_empty = tmp_path / "empty.parquet"
    _write_parquet(
        p_empty,
        pa.table(
            {
                "Year": pa.array([], type=pa.int64()),
                "State_Abbr": pa.array([], type=pa.string()),
            }
        ),
    )
    cov_empty = observe_parquet_coverage([p_empty])
    assert cov_empty.year_bounds is None
    assert cov_empty.states == frozenset()
    assert cov_empty.files_scanned == 1

    p_nulls = tmp_path / "all_nulls.parquet"
    _write_parquet(
        p_nulls,
        pa.table(
            {
                "Year": pa.array([None, None], type=pa.int64()),
                "State_Abbr": pa.array([None, None], type=pa.string()),
            }
        ),
    )
    cov_nulls = observe_parquet_coverage([p_nulls])
    assert cov_nulls.year_bounds is None
    assert cov_nulls.states == frozenset()


def test_scrub_hidden_contract_relationships_fail_closed_edge_cases() -> None:
    project_doc = {
        "relationships": [
            {"id": "keep-pub", "source": {"dataset": "pub-a"}, "target": {"dataset": "pub-b"}},
            {
                "id": "drop-null-catalog",
                "source": {"dataset": "pub-a"},
                "target": {"catalog": None, "dataset": "hid-t"},
            },
            {
                "id": "drop-false-catalog",
                "source": {"dataset": "pub-a"},
                "target": {"catalog": False, "dataset": "hid-t"},
            },
            {
                "id": "drop-empty-external",
                "source": {"dataset": "pub-a"},
                "target": {"external": "", "dataset": "hid-t"},
            },
        ],
    }
    contracts = {
        "pub-a": _odcs_contract(
            contract_id="urn:c:pub-a",
            table_name="pub_a",
            properties=[
                {"name": "id", "logicalType": "string"},
                {"name": "b_id", "logicalType": "string"},
                {"name": "h_id", "logicalType": "string"},
            ],
            relationships=[
                {"type": "foreignKey", "from": "pub_a.b_id", "to": "pub_b.id"},
                {"type": "foreignKey", "from": "pub_a.h_id", "to": "contracts/hid_t.odcs.json#hid_t.id"},
                {"type": "foreignKey", "from": "pub_a.h_id", "to": "hid_t/id"},
                {"type": "foreignKey", "from": "pub_a.h_id", "to": {"table": "hid_t", "col": "id"}},
                {"type": "foreignKey", "from": "pub_a.h_id", "to": ["pub_b.id", 123]},
                {"type": "foreignKey", "from": "pub_a.h_id", "to": []},
            ],
        ),
        "pub-b": _odcs_contract(
            contract_id="urn:c:pub-b",
            table_name="pub_b",
            properties=[{"name": "id", "logicalType": "string"}],
        ),
        "hid-t": _odcs_contract(
            contract_id="urn:c:hid-t",
            table_name="hid_t",
            properties=[{"name": "id", "logicalType": "string"}],
        ),
    }

    scrubbed_proj, scrubbed_contracts = scrub_hidden_contract_relationships(
        project_doc,
        contracts,
        {"pub-a", "pub-b"},
    )
    assert [r["id"] for r in scrubbed_proj["relationships"]] == ["keep-pub"]
    assert scrubbed_contracts["pub-a"]["schema"][0]["relationships"] == [
        {"type": "foreignKey", "from": "pub_a.b_id", "to": "pub_b.id"},
    ]


def test_url_override_collisions_triple_slash_and_key_prefix_validation(tmp_path: Path) -> None:
    known = {"a.parquet", "b.parquet"}
    # 1. Cross-host identical-path URL collision rejected pre-HTTP.
    with pytest.raises(CatalogError) as exc1:
        resolve_url_overrides(
            {
                "a.parquet": "https://host1.example.com/objects/x.parquet",
                "b.parquet": "https://host2.example.com/objects/x.parquet",
            },
            known,
            base_url="https://cdn.example.com",
        )
    assert exc1.value.code == "CATALOG-PREFLIGHT"

    # 2. Mixed relative key + cross-host URL colliding on remote_key rejected pre-HTTP.
    with pytest.raises(CatalogError) as exc2:
        resolve_url_overrides(
            {
                "a.parquet": "objects/x.parquet",
                "b.parquet": "https://mirror.example.org/objects/x.parquet",
            },
            known,
            base_url="https://cdn.example.com",
        )
    assert exc2.value.code == "CATALOG-PREFLIGHT"

    # 3. Triple-slash URL paths rejected (removeprefix, not lstrip).
    for triple in (
        "https://mirror.example.org///objects/x.parquet",
        "https://cdn.example.com///data/a.parquet",
    ):
        with pytest.raises(CatalogError) as exc3:
            resolve_url_overrides({"a.parquet": triple}, known, base_url="https://cdn.example.com")
        assert exc3.value.code == "CATALOG-PREFLIGHT"

    # 4. Global override-vs-default collision & bad key_prefix rejected with 0 HTTP calls.
    fx = _build_minimal_catalog(tmp_path)
    http_calls: list[tuple[str, str]] = []
    with pytest.raises(CatalogError) as exc_coll:
        build_verified_external_descriptor(
            fx["data_dir"],
            fx["odcs_dir"],
            base_url="https://cdn.example.com",
            key_prefix="data/",
            url_overrides={"turnout_panel/state=CA.parquet": "data/dim_state.parquet"},
            request_fn=_recording_fail_transport(http_calls),
            sleep_fn=lambda _: None,
        )
    assert exc_coll.value.code == "CATALOG-PREFLIGHT"
    assert http_calls == []

    for bad_prefix in ("../escape/", "/leading/", "data//sub/", "data/./sub/", "data/?q=1", r"data\sub", "/"):
        with pytest.raises(CatalogError) as exc_pfx:
            build_verified_external_descriptor(
                fx["data_dir"],
                fx["odcs_dir"],
                base_url="https://cdn.example.com",
                key_prefix=bad_prefix,
                request_fn=_recording_fail_transport(http_calls),
                sleep_fn=lambda _: None,
            )
        assert exc_pfx.value.code == "CATALOG-PREFLIGHT"
    assert http_calls == []


def test_preflight_refuses_a_duplicate_key(tmp_path: Path) -> None:
    fx = _build_minimal_catalog(tmp_path)
    project = fx["odcs_dir"] / "project.ddk.json"
    project.write_text(project.read_text(encoding="utf-8").replace("{", '{"id": "first", "id": "second", ', 1), encoding="utf-8")
    with pytest.raises(CatalogError, match="Duplicate JSON object member") as refused:
        preflight_local_catalog(fx["data_dir"], fx["odcs_dir"])
    assert refused.value.code == "CATALOG-PREFLIGHT"


def test_preflight_symlink_escape_corrupt_parquet_and_bad_odps_products(tmp_path: Path) -> None:
    # 1. Symlink escape out of data_dir rejected pre-HTTP.
    fx1 = _build_minimal_catalog(tmp_path / "sym")
    outside_pq = tmp_path / "outside.parquet"
    outside_pq.write_bytes((fx1["data_dir"] / "dim_state.parquet").read_bytes())
    (fx1["data_dir"] / "dim_state.parquet").unlink()
    (fx1["data_dir"] / "dim_state.parquet").symlink_to(outside_pq)
    http_calls: list[tuple[str, str]] = []
    with pytest.raises(CatalogError) as exc_sym:
        build_verified_external_descriptor(
            fx1["data_dir"],
            fx1["odcs_dir"],
            base_url="https://cdn.example.com",
            request_fn=_recording_fail_transport(http_calls),
            sleep_fn=lambda _: None,
        )
    assert exc_sym.value.code == "CATALOG-PREFLIGHT"
    assert http_calls == []

    # 2. Corrupt Parquet bytes (even with matching SHA-256) rejected pre-HTTP.
    fx2 = _build_minimal_catalog(tmp_path / "corrupt")
    corrupt_path = fx2["data_dir"] / "dim_state.parquet"
    corrupt_bytes = b"NOT-A-VALID-PARQUET-FILE"
    corrupt_path.write_bytes(corrupt_bytes)
    manifest2 = deepcopy(fx2["manifest"])
    manifest2["contracts"][0]["parquet_sha256"] = hashlib.sha256(corrupt_bytes).hexdigest()
    _write_json(fx2["odcs_dir"] / "manifest.json", manifest2)
    with pytest.raises(CatalogError) as exc_corrupt:
        build_verified_external_descriptor(
            fx2["data_dir"],
            fx2["odcs_dir"],
            base_url="https://cdn.example.com",
            request_fn=_recording_fail_transport(http_calls),
            sleep_fn=lambda _: None,
        )
    assert exc_corrupt.value.code == "CATALOG-PREFLIGHT"
    assert http_calls == []

    # 3. Falsy / malformed manifest["odps_products"] fails closed pre-HTTP.
    for bad_odps in (
        [{"alias": "p1", "sha256": ""}],
        [{"alias": "p1", "sha256": None}],
        [{"alias": "p1"}],
        [{"alias": "", "sha256": "a" * 64}],
        "not-a-list",
    ):
        fx3 = _build_minimal_catalog(tmp_path / f"odps_{hash(str(bad_odps)) & 0xFFFF}")
        manifest3 = deepcopy(fx3["manifest"])
        manifest3["odps_products"] = bad_odps
        _write_json(fx3["odcs_dir"] / "manifest.json", manifest3)
        with pytest.raises(CatalogError) as exc_odps:
            preflight_local_catalog(fx3["data_dir"], fx3["odcs_dir"])
        assert exc_odps.value.code == "CATALOG-PREFLIGHT"


def test_remote_verifier_encoding_case_multipart_mismatches_ssl_and_prevalidation() -> None:
    payload = b"multipart-edge-cases-payload"
    sha = hashlib.sha256(payload).hexdigest()
    md5_hex = hashlib.md5(payload).hexdigest()
    mp_etag = f"{'0123456789abcdef' * 2}-2"
    other_mp_etag = f"{'fedcba9876543210' * 2}-2"

    # 1. Case-insensitive "GZIP" & multi-value Content-Encoding rejected on HEAD and GET.
    for hdr_val in ("GZIP", ["identity", "BR"]):
        with pytest.raises(CatalogError) as exc_h:
            verify_remote_parquet_object(
                "https://cdn.example.com/data/x.parquet",
                expected_size=len(payload),
                expected_sha256=sha,
                expected_md5=md5_hex,
                request_fn=lambda m, u, h, hv=hdr_val: RemoteHttpResponse(
                    status_code=200,
                    headers={"Content-Length": str(len(payload)), "ETag": f'"{md5_hex}"', "Content-Encoding": hv},
                ),
                sleep_fn=lambda _: None,
            )
        assert exc_h.value.code == "CATALOG-REMOTE-INTEGRITY"

        def _mp_get_enc(method: str, url: str, headers: dict[str, str], hv: Any = hdr_val) -> RemoteHttpResponse:
            del url, headers
            if method == "HEAD":
                return RemoteHttpResponse(
                    status_code=200,
                    headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
                )
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"', "Content-Encoding": hv},
                body_iter=iter([payload]),
            )

        with pytest.raises(CatalogError) as exc_g:
            verify_remote_parquet_object(
                "https://cdn.example.com/data/x-mp.parquet",
                expected_size=len(payload),
                expected_sha256=sha,
                expected_md5=md5_hex,
                request_fn=_mp_get_enc,
                sleep_fn=lambda _: None,
            )
        assert exc_g.value.code == "CATALOG-REMOTE-INTEGRITY"

    # 2. Multipart GET ETag mismatch rejected cleanly.
    def _etag_drift(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
            )
        return RemoteHttpResponse(
            status_code=200,
            headers={"Content-Length": str(len(payload)), "ETag": f'"{other_mp_etag}"'},
            body_iter=iter([payload]),
        )

    with pytest.raises(CatalogError) as exc_etag:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/drift.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_etag_drift,
            sleep_fn=lambda _: None,
        )
    assert exc_etag.value.code == "CATALOG-REMOTE-INTEGRITY"

    # 3. Multipart GET Content-Length mismatch rejected cleanly.
    def _cl_mismatch(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
            )
        return RemoteHttpResponse(
            status_code=200,
            headers={"Content-Length": str(len(payload) + 5), "ETag": f'"{mp_etag}"'},
            body_iter=iter([payload]),
        )

    with pytest.raises(CatalogError) as exc_cl:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/cl.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_cl_mismatch,
            sleep_fn=lambda _: None,
        )
    assert exc_cl.value.code == "CATALOG-REMOTE-INTEGRITY"

    # 4. SSLCertVerificationError fails fast with 0 retries on both HEAD and multipart GET.
    ssl_head_calls = 0
    ssl_sleeps: list[float] = []

    def _ssl_head(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal ssl_head_calls
        del method, url, headers
        ssl_head_calls += 1
        raise ssl.SSLCertVerificationError("certificate verify failed")

    with pytest.raises(CatalogError) as exc_ssl_h:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/tls.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_ssl_head,
            sleep_fn=ssl_sleeps.append,
        )
    assert exc_ssl_h.value.code == "CATALOG-REMOTE-IO"
    assert ssl_head_calls == 1
    assert ssl_sleeps == []

    ssl_get_calls = 0

    def _ssl_get(method: str, url: str, headers: dict[str, str]) -> RemoteHttpResponse:
        nonlocal ssl_get_calls
        del url, headers
        if method == "HEAD":
            return RemoteHttpResponse(
                status_code=200,
                headers={"Content-Length": str(len(payload)), "ETag": f'"{mp_etag}"'},
            )
        ssl_get_calls += 1
        raise ssl.SSLCertVerificationError("certificate verify failed")

    with pytest.raises(CatalogError) as exc_ssl_g:
        verify_remote_parquet_object(
            "https://cdn.example.com/data/tls-mp.parquet",
            expected_size=len(payload),
            expected_sha256=sha,
            expected_md5=md5_hex,
            request_fn=_ssl_get,
            sleep_fn=ssl_sleeps.append,
        )
    assert exc_ssl_g.value.code == "CATALOG-REMOTE-IO"
    assert ssl_get_calls == 1
    assert ssl_sleeps == []

    # 5. verify_remote_objects pre-validates ALL objects before issuing ANY HTTP calls.
    http_calls: list[tuple[str, str]] = []
    valid_obj = RemoteObjectCheck(
        rel_path="good.parquet",
        url="https://cdn.example.com/data/good.parquet",
        remote_key="data/good.parquet",
        expected_size=len(payload),
        expected_sha256=sha,
        expected_md5=md5_hex,
    )
    bad_objects = [
        RemoteObjectCheck("bad_sz.parquet", "https://cdn.example.com/data/b.parquet", "data/b.parquet", -1, sha, md5_hex),
        RemoteObjectCheck("bad_sha.parquet", "https://cdn.example.com/data/b.parquet", "data/b.parquet", len(payload), "not-hex", md5_hex),
        RemoteObjectCheck("bad_md5.parquet", "https://cdn.example.com/data/b.parquet", "data/b.parquet", len(payload), sha, "bad-md5"),
    ]
    for bad_obj in bad_objects:
        with pytest.raises(CatalogError) as exc_pre:
            verify_remote_objects(
                [valid_obj, bad_obj],
                request_fn=_recording_fail_transport(http_calls),
                sleep_fn=lambda _: None,
            )
        assert exc_pre.value.code == "CATALOG-PREFLIGHT"
    assert http_calls == []

    # 6. project_public_lineage unknown to_dataset_id fails closed.
    with pytest.raises(CatalogError) as exc_to:
        project_public_lineage(
            {
                "nodes": ["pub_a"],
                "edges": [
                    {"from_kind": "local_dataset", "from_id": "pub_a", "to_dataset_id": "unknown_target"},
                ],
            },
            {"pub_a"},
        )
    assert exc_to.value.code == "CATALOG-LINEAGE"


def test_stdlib_http_transport_timeouts_redirects_nonfinite_and_ipv6(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Reject nan / inf on connect_timeout, read_timeout, and retry_backoff_seconds.
    for bad_val in (math.nan, math.inf, -math.inf, 0.0, -1.0):
        with pytest.raises(CatalogError):
            StdlibHttpTransport(connect_timeout=bad_val)
        with pytest.raises(CatalogError):
            StdlibHttpTransport(read_timeout=bad_val)
    for bad_backoff in (math.nan, math.inf, -math.inf, -0.1):
        with pytest.raises(CatalogError):
            verify_remote_parquet_object(
                "https://cdn.example.com/data/a.parquet",
                expected_size=1,
                expected_sha256="a" * 64,
                retry_backoff_seconds=bad_backoff,
                request_fn=lambda m, u, h: RemoteHttpResponse(200, {}),
            )

    # 2. Loopback server tests: read_timeout, 3xx redirect refusal, and default User-Agent header.
    slow_release = threading.Event()
    observed_ua: list[str | None] = []

    class _EdgeHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_HEAD(self) -> None:
            observed_ua.append(self.headers.get("User-Agent"))
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "https://other.example.com/x.parquet")
                self.end_headers()
                return
            if self.path == "/slow":
                slow_release.wait(timeout=2.0)
                self.send_response(200)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), _EdgeHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        transport = StdlibHttpTransport(
            connect_timeout=2.0,
            read_timeout=0.15,
            allow_insecure_http=True,
        )
        # Default User-Agent injected when caller passes empty headers {}.
        with transport("HEAD", f"http://127.0.0.1:{port}/ua-check", {}) as resp_ua:
            assert resp_ua.status_code == 200
        assert observed_ua[-1] == DEFAULT_HTTP_USER_AGENT

        # 302 redirect refused fail-closed without following.
        with pytest.raises(CatalogError) as exc_redir:
            verify_remote_parquet_object(
                f"http://127.0.0.1:{port}/redirect",
                expected_size=1,
                expected_sha256="a" * 64,
                request_fn=transport,
                sleep_fn=lambda _: None,
                allow_insecure_http=True,
            )
        assert exc_redir.value.code == "CATALOG-REMOTE-REDIRECT"

        # Slow server triggers read_timeout cleanly.
        with pytest.raises(CatalogError) as exc_to:
            verify_remote_parquet_object(
                f"http://127.0.0.1:{port}/slow",
                expected_size=1,
                expected_sha256="a" * 64,
                request_fn=transport,
                max_attempts=1,
                sleep_fn=lambda _: None,
                allow_insecure_http=True,
            )
        assert exc_to.value.code == "CATALOG-REMOTE-IO"
    finally:
        slow_release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)

    # 3. IPv6 host handling: explicit default port (80 / 443) passed so "::1" is never split!
    captured_conns: list[tuple[str, str, int | None]] = []

    class _FakeResp:
        status = 200
        headers = {"Content-Length": "0"}

        def close(self) -> None:
            pass

    class _FakeHTTPConn:
        sock = None

        def __init__(self, host: str, port: int | None = None, timeout: float | None = None, **kw: Any) -> None:
            del timeout, kw
            captured_conns.append(("http", host, port))

        def connect(self) -> None:
            pass

        def request(self, method: str, target: str, headers: dict[str, str]) -> None:
            del method, target, headers

        def getresponse(self) -> _FakeResp:
            return _FakeResp()

        def close(self) -> None:
            pass

    class _FakeHTTPSConn(_FakeHTTPConn):
        def __init__(self, host: str, port: int | None = None, timeout: float | None = None, **kw: Any) -> None:
            del timeout, kw
            captured_conns.append(("https", host, port))

    monkeypatch.setattr(http.client, "HTTPConnection", _FakeHTTPConn)
    monkeypatch.setattr(http.client, "HTTPSConnection", _FakeHTTPSConn)

    ipv6_transport = StdlibHttpTransport(allow_insecure_http=True)
    ipv6_transport("HEAD", "http://[::1]/a.parquet", {})
    ipv6_transport("HEAD", "https://[::1]/b.parquet", {})
    assert captured_conns == [("http", "::1", 80), ("https", "::1", 443)]
