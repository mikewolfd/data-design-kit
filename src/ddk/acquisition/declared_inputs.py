"""Materialization of retained acquisition records into Parquet declared inputs and DocSpec managed jobs."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Any

from ..adapters.docspec import DocSpecAdapter
from ..docspec_job_evidence import (
    COUNTER_EVALUATOR,
    COUNTER_PROFILE,
    COUNTER_SEMANTICS,
    verify_completed_job,
)
from ..docspec_recipe_gate import encode_ipc_schema_base64
from .contracts import (
    RetainedAcquisitionRecord,
    VisualReviewAudit,
    canonical_json_bytes,
    sha256_hex,
)
from .custody import DocSpecWorkspaceCustody

DEFAULT_MANAGED_JOB_LIMITS: dict[str, int] = {
    "compute_threads": 2,
    "memory_bytes": 256 << 20,
    "scratch_bytes": 64 << 20,
    "batch_rows": 8192,
    "max_batch_bytes": 8 << 20,
    "max_metadata_bytes": 4 << 20,
}

_RECORDS_SQL = """SELECT
    record_id,
    attempt_id,
    root_attempt_id,
    dataset,
    source_id,
    acquisition_mode,
    request_scope,
    outcome,
    item_key,
    source_version_id,
    source_etag,
    source_sha256,
    rendition,
    parser_version,
    locator_kind,
    locator_uri,
    byte_offset,
    byte_length,
    char_offset,
    char_length,
    source_xpath,
    page_number,
    observed_at,
    byte_size,
    record_count,
    content_object_key,
    witness_object_key,
    tombstone_reason,
    error_code,
    error_message,
    finding_count,
    truncated
FROM "acquisition_records\""""

_AUDITS_SQL = """SELECT
    audit_id,
    attempt_id,
    root_attempt_id,
    source_id,
    source_sha256,
    rendition,
    extraction_method,
    locator_kind,
    locator_uri,
    source_xpath,
    page_number,
    text_sha256,
    text_byte_size,
    finding_count,
    pages_reviewed_json,
    reviewed_at,
    truncated
FROM "acquisition_audits\""""

_INVARIANT_SQL = (
    "SELECT COUNT(*) FILTER (WHERE "
    "record_id IS NULL OR attempt_id IS NULL OR root_attempt_id IS NULL OR outcome IS NULL "
    "OR (outcome = 'deleted' AND tombstone_reason IS NULL)"
    ') AS invalid_acquisition_rows FROM "retained_records"'
)


def _records_arrow_schema(pa: Any) -> Any:
    return pa.schema(
        [
            pa.field("record_id", pa.string(), nullable=False),
            pa.field("attempt_id", pa.string(), nullable=False),
            pa.field("root_attempt_id", pa.string(), nullable=False),
            pa.field("dataset", pa.string(), nullable=False),
            pa.field("source_id", pa.string(), nullable=False),
            pa.field("acquisition_mode", pa.string(), nullable=False),
            pa.field("request_scope", pa.string(), nullable=False),
            pa.field("outcome", pa.string(), nullable=False),
            pa.field("item_key", pa.string(), nullable=True),
            pa.field("source_version_id", pa.string(), nullable=True),
            pa.field("source_etag", pa.string(), nullable=True),
            pa.field("source_sha256", pa.string(), nullable=True),
            pa.field("rendition", pa.string(), nullable=True),
            pa.field("parser_version", pa.string(), nullable=True),
            pa.field("locator_kind", pa.string(), nullable=False),
            pa.field("locator_uri", pa.string(), nullable=False),
            pa.field("byte_offset", pa.int64(), nullable=True),
            pa.field("byte_length", pa.int64(), nullable=True),
            pa.field("char_offset", pa.int64(), nullable=True),
            pa.field("char_length", pa.int64(), nullable=True),
            pa.field("source_xpath", pa.string(), nullable=True),
            pa.field("page_number", pa.int64(), nullable=True),
            pa.field("observed_at", pa.string(), nullable=False),
            pa.field("byte_size", pa.int64(), nullable=True),
            pa.field("record_count", pa.int64(), nullable=False),
            pa.field("content_object_key", pa.string(), nullable=True),
            pa.field("witness_object_key", pa.string(), nullable=True),
            pa.field("tombstone_reason", pa.string(), nullable=True),
            pa.field("error_code", pa.string(), nullable=True),
            pa.field("error_message", pa.string(), nullable=True),
            pa.field("finding_count", pa.int64(), nullable=False),
            pa.field("truncated", pa.bool_(), nullable=False),
        ]
    )


def _audits_arrow_schema(pa: Any) -> Any:
    return pa.schema(
        [
            pa.field("audit_id", pa.string(), nullable=False),
            pa.field("attempt_id", pa.string(), nullable=False),
            pa.field("root_attempt_id", pa.string(), nullable=False),
            pa.field("source_id", pa.string(), nullable=False),
            pa.field("source_sha256", pa.string(), nullable=False),
            pa.field("rendition", pa.string(), nullable=False),
            pa.field("extraction_method", pa.string(), nullable=False),
            pa.field("locator_kind", pa.string(), nullable=False),
            pa.field("locator_uri", pa.string(), nullable=False),
            pa.field("source_xpath", pa.string(), nullable=True),
            pa.field("page_number", pa.int64(), nullable=True),
            pa.field("text_sha256", pa.string(), nullable=True),
            pa.field("text_byte_size", pa.int64(), nullable=True),
            pa.field("finding_count", pa.int64(), nullable=False),
            pa.field("pages_reviewed_json", pa.string(), nullable=False),
            pa.field("reviewed_at", pa.string(), nullable=True),
            pa.field("truncated", pa.bool_(), nullable=False),
        ]
    )


def _record_to_row(record: RetainedAcquisitionRecord) -> dict[str, Any]:
    return {
        "record_id": record.record_id,
        "attempt_id": record.attempt_id,
        "root_attempt_id": record.root_attempt_id,
        "dataset": record.dataset,
        "source_id": record.source_id,
        "acquisition_mode": record.acquisition_mode,
        "request_scope": record.request_scope,
        "outcome": record.outcome,
        "item_key": record.item_key,
        "source_version_id": record.source_version.version_id,
        "source_etag": record.source_version.etag,
        "source_sha256": record.sha256 or record.source_version.content_sha256,
        "rendition": record.source_version.rendition,
        "parser_version": record.source_version.parser_version,
        "locator_kind": record.locator.kind,
        "locator_uri": record.locator.uri,
        "byte_offset": record.locator.byte_offset,
        "byte_length": record.locator.byte_length,
        "char_offset": record.locator.char_offset,
        "char_length": record.locator.char_length,
        "source_xpath": record.locator.source_xpath,
        "page_number": record.locator.page_number,
        "observed_at": record.observed_at,
        "byte_size": record.byte_size,
        "record_count": int(record.record_count),
        "content_object_key": record.content_ref.object_key if record.content_ref is not None else None,
        "witness_object_key": record.witness_ref.object_key if record.witness_ref is not None else None,
        "tombstone_reason": record.tombstone_reason,
        "error_code": record.error_code,
        "error_message": record.error_message,
        "finding_count": len(record.findings),
        "truncated": bool(record.limits.truncated or (record.audit.truncated if record.audit else False)),
    }


def _audit_to_row(audit: VisualReviewAudit) -> dict[str, Any]:
    return {
        "audit_id": audit.audit_id,
        "attempt_id": audit.attempt_id,
        "root_attempt_id": audit.root_attempt_id,
        "source_id": audit.source_id,
        "source_sha256": audit.source_sha256,
        "rendition": audit.rendition,
        "extraction_method": audit.extraction_method,
        "locator_kind": audit.locator.kind,
        "locator_uri": audit.locator.uri,
        "source_xpath": audit.locator.source_xpath,
        "page_number": audit.locator.page_number,
        "text_sha256": audit.text_sha256,
        "text_byte_size": audit.text_byte_size,
        "finding_count": len(audit.findings),
        "pages_reviewed_json": json.dumps(list(audit.pages_reviewed)),
        "reviewed_at": audit.reviewed_at,
        "truncated": bool(audit.truncated or audit.limits.truncated),
    }


def _parquet_bytes_for_rows(rows: Sequence[Mapping[str, Any]], schema: Any) -> bytes:
    import pyarrow as pa
    import pyarrow.parquet as pq

    table = pa.Table.from_pylist(list(rows), schema=schema)
    sink = pa.BufferOutputStream()
    pq.write_table(table, sink, compression="snappy")
    return sink.getvalue().to_pybytes()


@dataclass(frozen=True)
class DeclaredInputMaterialization:
    """Materialized Parquet declared inputs and byte counts written to custody."""

    records_path: Path
    records_sha256: str
    records_size: int
    records_schema_b64: str
    audits_path: Path
    audits_sha256: str
    audits_size: int
    audits_schema_b64: str
    bytes_written: int


def materialize_declared_inputs(
    custody: DocSpecWorkspaceCustody,
    *,
    dataset: str,
    records: Sequence[RetainedAcquisitionRecord],
    audits: Sequence[VisualReviewAudit],
) -> DeclaredInputMaterialization:
    """Materialize retained acquisition and visual-audit records as pinned Parquet declared inputs."""
    import pyarrow as pa

    rec_schema = _records_arrow_schema(pa)
    aud_schema = _audits_arrow_schema(pa)

    rec_rows = sorted((_record_to_row(r) for r in records), key=lambda row: row["record_id"])
    aud_rows = sorted((_audit_to_row(a) for a in audits), key=lambda row: row["audit_id"])

    rec_bytes = _parquet_bytes_for_rows(rec_rows, rec_schema)
    aud_bytes = _parquet_bytes_for_rows(aud_rows, aud_schema)

    rec_path, rec_written = custody.write_declared_parquet(f"{dataset}__records", rec_bytes)
    aud_path, aud_written = custody.write_declared_parquet(f"{dataset}__audits", aud_bytes)

    return DeclaredInputMaterialization(
        records_path=rec_path,
        records_sha256=sha256_hex(rec_bytes),
        records_size=len(rec_bytes),
        records_schema_b64=encode_ipc_schema_base64(rec_schema),
        audits_path=aud_path,
        audits_sha256=sha256_hex(aud_bytes),
        audits_size=len(aud_bytes),
        audits_schema_b64=encode_ipc_schema_base64(aud_schema),
        bytes_written=rec_written + aud_written,
    )


def submit_managed_acquisition_job(
    adapter: DocSpecAdapter,
    custody: DocSpecWorkspaceCustody,
    *,
    dataset: str,
    operation: str,
    materialized: DeclaredInputMaterialization,
    expected_epoch: int = 0,
    expected_selection: Any = None,
) -> dict[str, Any]:
    """Compile, validate, accept, and select materialized acquisition inputs via DocSpec."""
    job_dir = custody.root / "jobs" / operation
    job_dir.mkdir(parents=True, exist_ok=True)
    records_out = job_dir / "out_records.parquet"
    audits_out = job_dir / "out_audits.parquet"
    scratch_dir = job_dir / "scratch"

    def _export_settings(cols: Sequence[str], order_col: str) -> dict[str, Any]:
        return {
            "profile": "whole",
            "row_group_rows": 1024,
            "order_by": [{"field": order_col, "direction": "asc", "nulls": "nulls_last"}],
            "columns": list(cols),
            "dictionary_columns": [],
            "delta_columns": [],
            "key_column": None,
            "created_by": "ddk-acquisition",
            "footer_limit": 1 << 20,
        }

    rec_cols = [
        "record_id", "attempt_id", "root_attempt_id", "dataset", "source_id", "acquisition_mode",
        "request_scope", "outcome", "item_key", "source_version_id", "source_etag", "source_sha256",
        "rendition", "parser_version", "locator_kind", "locator_uri", "byte_offset", "byte_length",
        "char_offset", "char_length", "source_xpath", "page_number", "observed_at", "byte_size",
        "record_count", "content_object_key", "witness_object_key", "tombstone_reason",
        "error_code", "error_message", "finding_count", "truncated",
    ]
    aud_cols = [
        "audit_id", "attempt_id", "root_attempt_id", "source_id", "source_sha256", "rendition",
        "extraction_method", "locator_kind", "locator_uri", "source_xpath", "page_number",
        "text_sha256", "text_byte_size", "finding_count", "pages_reviewed_json", "reviewed_at",
        "truncated",
    ]

    job_spec = {
        "id": f"urn:ddk:acquisition:{dataset}:{operation}",
        "scratch": str(scratch_dir),
        "inputs": [
            {"kind": "parquet", "name": "acquisition_records", "path": str(materialized.records_path)},
            {"kind": "parquet", "name": "acquisition_audits", "path": str(materialized.audits_path)},
        ],
        "steps": [
            {"name": "retained_records", "sql": _RECORDS_SQL},
            {"name": "retained_audits", "sql": _AUDITS_SQL},
        ],
        "outputs": [
            {
                "name": "retained_acquisition_records",
                "path": str(records_out),
                "sql": 'SELECT * FROM "retained_records"',
                "settings": _export_settings(rec_cols, "record_id"),
            },
            {
                "name": "retained_visual_audits",
                "path": str(audits_out),
                "sql": 'SELECT * FROM "retained_audits"',
                "settings": _export_settings(aud_cols, "audit_id"),
            },
        ],
        "queries": [{"name": "invariants", "sql": _INVARIANT_SQL}],
    }
    job_path = job_dir / "job.json"
    job_bytes = canonical_json_bytes(job_spec) + b"\n"
    job_path.write_bytes(job_bytes)
    job_sha = sha256_hex(job_bytes)

    prep = adapter.prepare_job(
        {
            "job": {"path": str(job_path), "sha256": job_sha},
            "inputs": [
                {"name": "acquisition_records", "schema_ipc_base64": materialized.records_schema_b64},
                {"name": "acquisition_audits", "schema_ipc_base64": materialized.audits_schema_b64},
            ],
        }
    )
    if prep["status"] != "succeeded":
        return {"status": prep["status"], "stage": "prepare_job", "receipt": prep, "bytes_written": len(job_bytes)}

    pr = prep["result"]
    policy_id = f"ddk-acq-policy-{job_sha[:12]}"
    policy = {
        "id": policy_id,
        "profile": COUNTER_PROFILE,
        "evaluator": COUNTER_EVALUATOR,
        "semantics": COUNTER_SEMANTICS,
        "job_sha256": job_sha,
        "view_names": {
            "inputs": [x["name"] for x in pr["inputs"]],
            "steps": [x["name"] for x in pr["steps"]],
            "outputs": [x["name"] for x in pr["outputs"]],
            "reports": [x["name"] for x in pr["queries"]],
        },
        "required_reports": [
            {
                "name": "invariants",
                "sql_sha256": sha256(_INVARIANT_SQL.encode("utf-8")).hexdigest(),
                "schema_ipc_base64": pr["schemas"][pr["queries"][0]["schema_sha256"]],
            }
        ],
    }
    policy_path = job_dir / "policy.json"
    policy_bytes = canonical_json_bytes(policy) + b"\n"
    policy_path.write_bytes(policy_bytes)
    policy_sha = sha256_hex(policy_bytes)

    file_inputs = [
        {
            "name": "acquisition_records",
            "members": [
                {"key": None, "sha256": materialized.records_sha256, "size": materialized.records_size}
            ],
        },
        {
            "name": "acquisition_audits",
            "members": [
                {"key": None, "sha256": materialized.audits_sha256, "size": materialized.audits_size}
            ],
        },
    ]

    prepared = adapter.managed_job(
        custody.workspace,
        {
            "action": "prepare",
            "dataset": dataset,
            "operation": operation,
            "definition": f"urn:ddk:acquisition:{dataset}:1",
            "job": {"path": str(job_path), "sha256": job_sha},
            "file_inputs": file_inputs,
            "policy_id": policy_id,
            "policy": {"path": str(policy_path), "sha256": policy_sha},
            "expected_epoch": expected_epoch,
            "expected_selection": expected_selection,
        },
    )
    meta_written = len(job_bytes) + len(policy_bytes)
    if prepared["status"] != "succeeded":
        return {"status": prepared["status"], "stage": "managed_prepare", "receipt": prepared, "bytes_written": meta_written}

    accepted = adapter.managed_job(
        custody.workspace,
        {
            "action": "accept",
            "dataset": dataset,
            "operation": operation,
            "request_digest": prepared["result"]["request_digest"],
            "candidate": prepared["result"]["candidate"],
            "policy_id": policy_id,
        },
        prior=prepared,
    )
    if accepted["status"] != "succeeded":
        return {"status": accepted["status"], "stage": "managed_accept", "receipt": accepted, "bytes_written": meta_written}

    selected = adapter.managed_job(
        custody.workspace,
        {
            "action": "select",
            "dataset": dataset,
            "operation": operation,
            "request_digest": prepared["result"]["request_digest"],
            "candidate": prepared["result"]["candidate"],
            "policy_id": policy_id,
            "accepted_qualification": accepted["result"]["accepted_qualification"]["identity"],
        },
        prior=accepted,
    )
    if selected["status"] != "succeeded":
        return {"status": selected["status"], "stage": "managed_select", "receipt": selected, "bytes_written": meta_written}

    verified = verify_completed_job(selected["result"], require_accepted=True)
    completed_outputs = {item["name"]: item for item in selected["result"]["completed_outputs"]}
    out_bytes = sum(int(item["size"]) for item in selected["result"]["completed_outputs"])
    return {
        "status": "succeeded",
        "dataset": dataset,
        "operation": operation,
        "candidate": selected["result"]["candidate"],
        "selection": selected["result"]["selection"],
        "completed_outputs": completed_outputs,
        "manifest_profile": verified.manifest["profile"],
        "receipt": selected,
        "bytes_written": meta_written + out_bytes,
    }


def query_selected_outputs(
    adapter: DocSpecAdapter,
    custody: DocSpecWorkspaceCustody,
    docspec_result: Mapping[str, Any],
    *,
    sql: str,
    scratch_dir: str | Path | None = None,
) -> list[dict[str, Any]]:
    """Run a pinned native DocSpec SQL query over selected acquisition output tables."""
    outputs = docspec_result["completed_outputs"]
    rec_out = outputs["retained_acquisition_records"]
    aud_out = outputs["retained_visual_audits"]
    scratch = Path(scratch_dir) if scratch_dir else (custody.root / "query_scratch")
    scratch.mkdir(parents=True, exist_ok=True)
    response = adapter.execute(
        {
            "id": f"urn:ddk:acquisition:query:{sha256_hex(sql.encode('utf-8'))[:16]}",
            "scratch": str(scratch),
            "inputs": [
                {"kind": "parquet", "name": "retained_acquisition_records", "path": rec_out["path"]},
                {"kind": "parquet", "name": "retained_visual_audits", "path": aud_out["path"]},
            ],
            "steps": [],
            "outputs": [],
            "queries": [{"name": "answer", "sql": sql}],
        },
        input_digests={
            rec_out["path"]: rec_out["sha256"],
            aud_out["path"]: aud_out["sha256"],
        },
    )
    if response["status"] != "succeeded":
        raise RuntimeError(f"DocSpec query failed ({response['status']}): {response.get('error')}")
    return list(response["result"]["queries"][0]["data"])


__all__ = [
    "DEFAULT_MANAGED_JOB_LIMITS",
    "DeclaredInputMaterialization",
    "materialize_declared_inputs",
    "query_selected_outputs",
    "submit_managed_acquisition_job",
]
