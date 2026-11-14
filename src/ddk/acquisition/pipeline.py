"""Declarative acquisition pipeline composing maintained readers, custody, and DocSpec managed jobs."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlparse, urlunparse

from ..adapters.docspec import DocSpecAdapter
from .contracts import (
    BoundedLimits,
    BulkSourceSpec,
    ContentObjectRef,
    CursorState,
    DocumentTarget,
    ExtractionSpec,
    Finding,
    Locator,
    PagedApiSourceSpec,
    RetainedAcquisitionRecord,
    SourceSpec,
    SourceVersion,
    SpicyReaderSpec,
    VersionedDocumentSpec,
    VisualReviewAudit,
    WorkloadMetrics,
    canonical_json_bytes,
    sha256_hex,
)
from .custody import DocSpecWorkspaceCustody
from .declared_inputs import (
    DEFAULT_MANAGED_JOB_LIMITS,
    materialize_declared_inputs,
    query_selected_outputs,
    submit_managed_acquisition_job,
)
from .http_client import BoundedHttpClient, classify_http_status
from .readers import (
    consume_spicy_reader,
    inspect_parquet_artifact,
    inspect_pdf_artifact,
    inspect_tar_artifact,
    inspect_xml_artifact,
    inspect_zip_artifact,
)

EventObserver = Callable[[str, Mapping[str, Any]], None]


def _utc_now_iso() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _record_id(*parts: str) -> str:
    return "acq-" + sha256_hex(canonical_json_bytes(list(parts)))[:24]


def _with_query_params(url: str, updates: Mapping[str, str | int]) -> str:
    parsed = urlparse(url)
    params = dict(parse_qsl(parsed.query, keep_blank_values=True))
    for key, value in updates.items():
        params[str(key)] = str(value)
    return urlunparse(parsed._replace(query=urlencode(sorted(params.items()))))


def _detect_bulk_format(url: str, declared: str, data: bytes) -> str:
    if declared and declared != "auto":
        return declared.lower()
    lower_path = urlparse(url).path.lower()
    if lower_path.endswith(".zip") or data.startswith(b"PK\x03\x04"):
        return "zip"
    if lower_path.endswith((".tar.gz", ".tgz")) or data[:2] == b"\x1f\x8b":
        return "tar.gz"
    if lower_path.endswith(".tar") or (len(data) >= 265 and data[257:262] == b"ustar"):
        return "tar"
    if lower_path.endswith(".parquet") or data.startswith(b"PAR1"):
        return "parquet"
    if lower_path.endswith(".xml") or data.lstrip().startswith(b"<"):
        return "xml"
    return "binary"


def _detect_doc_kind(target: DocumentTarget, data: bytes) -> str:
    if target.doc_kind != "auto":
        return target.doc_kind.lower()
    lower_path = urlparse(target.url).path.lower()
    if lower_path.endswith(".pdf") or data.startswith(b"%PDF-"):
        return "pdf"
    if lower_path.endswith(".xml") or data.lstrip().startswith(b"<"):
        return "xml"
    return "binary"


def _record_from_state_dict(
    raw: Mapping[str, Any],
    *,
    defaults: Mapping[str, Any] | None = None,
    custody: DocSpecWorkspaceCustody | None = None,
) -> RetainedAcquisitionRecord:
    d = defaults or {}
    source_id = str(raw.get("source_id") or d["source_id"])
    ver_raw = dict(raw.get("source_version") or {})
    ver_raw.setdefault("source_id", source_id)
    if "parser_version" not in ver_raw and d.get("parser_version"):
        ver_raw["parser_version"] = d["parser_version"]
    ver_raw.setdefault("content_sha256", raw.get("sha256"))
    ver = SourceVersion.from_dict(ver_raw)

    loc_raw = dict(raw.get("locator") or {})
    if "kind" not in loc_raw:
        loc_raw["kind"] = "api_item"
    loc = Locator.from_dict(loc_raw)

    cref_raw = raw.get("content_ref")
    if isinstance(cref_raw, Mapping):
        cref_d = dict(cref_raw)
        if "object_key" not in cref_d and custody is not None:
            cref_d["object_key"] = str(custody.blob_path(str(cref_d["sha256"])).relative_to(custody.workspace))
        cref = ContentObjectRef.from_dict(cref_d)
    else:
        cref = None

    wref = ContentObjectRef.from_dict(raw["witness_ref"]) if raw.get("witness_ref") else None
    findings = tuple(Finding.from_dict(f) for f in raw.get("findings") or ())
    limits = BoundedLimits.from_dict(raw.get("limits") or {})
    return RetainedAcquisitionRecord(
        record_id=str(raw["record_id"]),
        attempt_id=str(raw.get("attempt_id") or d.get("attempt_id") or ""),
        root_attempt_id=str(raw["root_attempt_id"]),
        dataset=str(raw.get("dataset") or d["dataset"]),
        source_id=source_id,
        acquisition_mode=str(raw.get("acquisition_mode") or d["acquisition_mode"]),
        request_scope=str(raw.get("request_scope") or d["request_scope"]),
        outcome=str(raw.get("outcome", "retained")),
        item_key=raw.get("item_key"),
        source_version=ver,
        locator=loc,
        observed_at=str(raw.get("observed_at") or d.get("observed_at") or ""),
        sha256=raw.get("sha256"),
        byte_size=raw.get("byte_size"),
        content_ref=cref,
        record_count=int(raw.get("record_count", 1)),
        inline_witness=raw.get("inline_witness"),
        witness_ref=wref,
        findings=findings,
        limits=limits,
        audit=None,
        tombstone_reason=raw.get("tombstone_reason"),
        error_code=raw.get("error_code"),
        error_message=raw.get("error_message"),
    )


def _prune_nulls(mapping: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in mapping.items():
        if v is None or v == [] or v == {}:
            continue
        if isinstance(v, Mapping):
            pruned = _prune_nulls(v)
            if pruned:
                out[k] = pruned
        else:
            out[k] = v
    return out


def _compact_state_record(
    rec: RetainedAcquisitionRecord,
    *,
    defaults: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Store lean record fields in JSON state without duplicating defaults or large payloads."""
    d = defaults or {}
    data = rec.to_dict()
    data["audit"] = None
    for key in ("dataset", "source_id", "acquisition_mode", "request_scope"):
        if data.get(key) == d.get(key):
            data.pop(key, None)
    if data.get("record_count") == 1:
        data.pop("record_count", None)
    sv = data.get("source_version")
    if isinstance(sv, dict):
        if sv.get("source_id") == rec.source_id:
            sv.pop("source_id", None)
        if sv.get("parser_version") == d.get("parser_version"):
            sv.pop("parser_version", None)
        if sv.get("content_sha256") == data.get("sha256"):
            sv.pop("content_sha256", None)
    cr = data.get("content_ref")
    if isinstance(cr, dict):
        cr.pop("object_key", None)
    if data.get("limits") and not any(v is not None and v is not False for v in data["limits"].values()):
        data["limits"] = None
    return _prune_nulls(data)


@dataclass(frozen=True)
class AcquisitionRunResult:
    """Structured outcome of an acquisition run across custody and optional DocSpec selection."""

    dataset: str
    source_id: str
    mode: str
    outcome: str
    attempt_id: str
    root_attempt_id: str
    records: tuple[RetainedAcquisitionRecord, ...]
    snapshot_records: tuple[RetainedAcquisitionRecord, ...]
    audits: tuple[VisualReviewAudit, ...]
    cursor: CursorState
    metrics: WorkloadMetrics
    docspec_result: dict[str, Any] | None = None


class AcquisitionRunner:
    """Unified declarative runner connecting sources to custody and DocSpec managed jobs."""

    def __init__(
        self,
        workspace: str | Path,
        *,
        dataset: str = "acquisition",
        operation_prefix: str = "acq",
        http_client: BoundedHttpClient | None = None,
        docspec_adapter: DocSpecAdapter | None = None,
        docspec_binary: str | Path | None = None,
        docspec_limits: Mapping[str, int] | None = None,
        limits: BoundedLimits | None = None,
        now_fn: Callable[[], str] | None = None,
    ) -> None:
        self.workspace = Path(workspace).resolve()
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.dataset = dataset
        self.operation_prefix = operation_prefix
        self.custody = DocSpecWorkspaceCustody(self.workspace)
        self.http = http_client or BoundedHttpClient()
        self.default_limits = limits or BoundedLimits(max_bytes=64 << 20, max_pages=1000, max_records=100_000)
        self.now_fn = now_fn or _utc_now_iso
        if docspec_adapter is not None:
            self.docspec_adapter: DocSpecAdapter | None = docspec_adapter
        elif docspec_binary is not None:
            ev_dir = self.custody.root / "evidence"
            ev_dir.mkdir(parents=True, exist_ok=True)
            self.docspec_adapter = DocSpecAdapter(
                docspec_binary,
                dict(docspec_limits or DEFAULT_MANAGED_JOB_LIMITS),
                evidence_dir=ev_dir,
            )
        else:
            self.docspec_adapter = None

    def query(self, docspec_result: Mapping[str, Any], sql: str) -> list[dict[str, Any]]:
        """Execute a pinned DocSpec SQL query over the selected acquisition outputs."""
        if self.docspec_adapter is None:
            raise RuntimeError("Cannot run native query without a configured DocSpecAdapter")
        return query_selected_outputs(self.docspec_adapter, self.custody, docspec_result, sql=sql)

    def run(
        self,
        spec: SourceSpec,
        *,
        resume: bool = True,
        publish_to_docspec: bool = True,
        observer: EventObserver | None = None,
    ) -> AcquisitionRunResult:
        """Execute acquisition for *spec*, persist changes to custody, and update DocSpec if changed."""
        prior_state = self.custody.load_source_state(spec.source_id)
        seq = int(prior_state["run_sequence"]) + 1 if prior_state else 1
        attempt_id = f"att-{spec.source_id}-{seq:04d}"
        prior_outcome = prior_state.get("last_outcome") if prior_state else None
        can_reuse_root = (
            resume
            and prior_state is not None
            and prior_outcome in ("incomplete", "unavailable", "failed")
        )
        root_attempt_id = str(prior_state["root_attempt_id"]) if can_reuse_root else attempt_id
        if observer:
            observer("run_start", {"source_id": spec.source_id, "attempt_id": attempt_id, "root_attempt_id": root_attempt_id})

        if isinstance(spec, BulkSourceSpec):
            res = self._run_bulk(spec, attempt_id, root_attempt_id, prior_state, seq, resume=resume)
        elif isinstance(spec, PagedApiSourceSpec):
            res = self._run_paged_api(spec, attempt_id, root_attempt_id, prior_state, seq, resume=resume, observer=observer)
        elif isinstance(spec, VersionedDocumentSpec):
            res = self._run_versioned_docs(spec, attempt_id, root_attempt_id, prior_state, seq, resume=resume, observer=observer)
        elif isinstance(spec, ExtractionSpec):
            res = self._run_extraction(spec, attempt_id, root_attempt_id, prior_state, seq, observer=observer)
        elif isinstance(spec, SpicyReaderSpec):
            res = self._run_spicy_reader(spec, attempt_id, root_attempt_id, prior_state, seq)
        else:
            raise TypeError(f"Unsupported SourceSpec type: {type(spec).__name__}")

        if res.outcome == "unchanged":
            # Strictly 0 bytes written / 0 scratch on unchanged refresh
            existing_docspec = (prior_state or {}).get("docspec")
            return AcquisitionRunResult(
                dataset=res.dataset,
                source_id=res.source_id,
                mode=res.mode,
                outcome="unchanged",
                attempt_id=attempt_id,
                root_attempt_id=res.root_attempt_id,
                records=res.records,
                snapshot_records=res.snapshot_records,
                audits=res.audits,
                cursor=res.cursor,
                metrics=WorkloadMetrics(
                    bytes_fetched=res.bytes_fetched,
                    bytes_written=0,
                    source_logical_bytes=res.source_logical_bytes,
                    http_requests=res.http_requests,
                    range_requests=res.range_requests,
                    skipped_unchanged=res.skipped_unchanged,
                    reused_from_custody=res.reused_from_custody,
                    scratch_bytes=0,
                ),
                docspec_result=(
                    {"status": "skipped_unchanged", **existing_docspec}
                    if existing_docspec
                    else {"status": "skipped_unchanged"}
                ),
            )

        return self._finalize_and_publish(res, prior_state=prior_state, seq=seq, publish_to_docspec=publish_to_docspec)

    def _finalize_and_publish(
        self,
        res: _InternalResult,
        *,
        prior_state: dict[str, Any] | None,
        seq: int,
        publish_to_docspec: bool,
    ) -> AcquisitionRunResult:
        bytes_written = res.bytes_written
        docspec_res: dict[str, Any] | None = None
        docspec_state = dict((prior_state or {}).get("docspec") or {})

        if publish_to_docspec and self.docspec_adapter is not None:
            mat = materialize_declared_inputs(
                self.custody,
                dataset=self.dataset,
                records=res.snapshot_records,
                audits=res.audits,
            )
            bytes_written += mat.bytes_written
            operation = f"{self.operation_prefix}-{seq:04d}"
            docspec_res = submit_managed_acquisition_job(
                self.docspec_adapter,
                self.custody,
                dataset=self.dataset,
                operation=operation,
                materialized=mat,
                expected_epoch=int(docspec_state.get("epoch", 0)),
                expected_selection=docspec_state.get("candidate"),
            )
            if docspec_res.get("status") == "succeeded":
                docspec_state = {
                    "dataset": self.dataset,
                    "operation": operation,
                    "candidate": docspec_res["candidate"],
                    "epoch": int(docspec_state.get("epoch", 0)),
                    "completed_outputs": docspec_res["completed_outputs"],
                }

        state_defaults = {
            "dataset": res.dataset,
            "source_id": res.source_id,
            "acquisition_mode": res.mode,
            "request_scope": res.records[0].request_scope if res.records else f"source://{res.source_id}",
            "parser_version": res.source_version.parser_version,
        }
        state_payload = {
            "source_id": res.source_id,
            "mode": res.mode,
            "root_attempt_id": res.root_attempt_id,
            "last_attempt_id": res.attempt_id,
            "last_outcome": res.outcome,
            "run_sequence": seq,
            "defaults": state_defaults,
            "source_version": res.source_version.to_dict(),
            "cursor": res.cursor.to_dict(),
            "page_etags": res.page_etags,
            "page_next": res.page_next,
            "items": {k: _compact_state_record(v, defaults=state_defaults) for k, v in res.item_ledger.items()},
            "docspec": docspec_state,
            "run_record": _compact_state_record(res.records[0], defaults=state_defaults) if res.records else None,
        }
        bytes_written += self.custody.save_source_state(res.source_id, state_payload)
        if res.outcome in ("retained", "empty"):
            self.custody.clear_checkpoints(res.source_id)

        metrics = WorkloadMetrics(
            bytes_fetched=res.bytes_fetched,
            bytes_written=bytes_written,
            source_logical_bytes=res.source_logical_bytes,
            http_requests=res.http_requests,
            range_requests=res.range_requests,
            skipped_unchanged=res.skipped_unchanged,
            reused_from_custody=res.reused_from_custody,
            scratch_bytes=res.scratch_bytes,
        )
        return AcquisitionRunResult(
            dataset=res.dataset,
            source_id=res.source_id,
            mode=res.mode,
            outcome=res.outcome,
            attempt_id=res.attempt_id,
            root_attempt_id=res.root_attempt_id,
            records=tuple(res.records),
            snapshot_records=tuple(res.snapshot_records),
            audits=tuple(res.audits),
            cursor=res.cursor,
            metrics=metrics,
            docspec_result=docspec_res,
        )

    def _effective_limits(self, spec_limits: BoundedLimits) -> BoundedLimits:
        return BoundedLimits(
            max_bytes=spec_limits.max_bytes if spec_limits.max_bytes is not None else self.default_limits.max_bytes,
            max_requests=spec_limits.max_requests if spec_limits.max_requests is not None else self.default_limits.max_requests,
            max_pages=spec_limits.max_pages if spec_limits.max_pages is not None else self.default_limits.max_pages,
            max_records=spec_limits.max_records if spec_limits.max_records is not None else self.default_limits.max_records,
            max_members=spec_limits.max_members if spec_limits.max_members is not None else self.default_limits.max_members,
            max_depth=spec_limits.max_depth if spec_limits.max_depth is not None else self.default_limits.max_depth,
            timeout_seconds=spec_limits.timeout_seconds if spec_limits.timeout_seconds is not None else self.default_limits.timeout_seconds,
            truncated=spec_limits.truncated,
        )

    def _load_prior_items(self, prior_state: Mapping[str, Any] | None) -> dict[str, RetainedAcquisitionRecord]:
        if not prior_state:
            return {}
        defaults = prior_state.get("defaults") or {}
        return {
            k: _record_from_state_dict(v, defaults=defaults, custody=self.custody)
            for k, v in (prior_state.get("items") or {}).items()
        }

    def _unchanged_from_prior(
        self,
        *,
        source_id: str,
        mode: str,
        attempt_id: str,
        prior_state: dict[str, Any],
        http_requests: int,
        skipped_unchanged: int,
    ) -> _InternalResult:
        prior_ver = SourceVersion.from_dict(prior_state["source_version"])
        prior_items = self._load_prior_items(prior_state)
        defaults = prior_state.get("defaults") or {}
        run_rec_raw = prior_state.get("run_record")
        prior_loc = Locator.from_dict(run_rec_raw["locator"]) if run_rec_raw and run_rec_raw.get("locator") else Locator(kind="url", uri=f"source://{source_id}")
        prior_root = str(prior_state["root_attempt_id"])
        req_scope = (
            (run_rec_raw.get("request_scope") if run_rec_raw else None)
            or defaults.get("request_scope")
            or f"source://{source_id}"
        )
        rec = RetainedAcquisitionRecord(
            record_id=_record_id(source_id, attempt_id, "unchanged"),
            attempt_id=attempt_id,
            root_attempt_id=prior_root,
            dataset=self.dataset,
            source_id=source_id,
            acquisition_mode=mode,
            request_scope=req_scope,
            outcome="unchanged",
            source_version=prior_ver,
            locator=prior_loc,
            observed_at=self.now_fn(),
            sha256=prior_ver.content_sha256,
            byte_size=run_rec_raw.get("byte_size") if run_rec_raw else None,
            record_count=int(run_rec_raw.get("record_count", 0)) if run_rec_raw else 0,
        )
        return _InternalResult(
            dataset=self.dataset,
            source_id=source_id,
            mode=mode,
            outcome="unchanged",
            attempt_id=attempt_id,
            root_attempt_id=prior_root,
            records=[rec],
            snapshot_records=list(prior_items.values()) if prior_items else [rec],
            audits=[],
            source_version=prior_ver,
            cursor=CursorState.from_dict(prior_state.get("cursor") or {}),
            item_ledger=prior_items,
            page_etags=dict(prior_state.get("page_etags") or {}),
            http_requests=http_requests,
            skipped_unchanged=skipped_unchanged,
        )

    def _run_bulk(
        self,
        spec: BulkSourceSpec,
        attempt_id: str,
        root_attempt_id: str,
        prior_state: dict[str, Any] | None,
        seq: int,
        *,
        resume: bool,
    ) -> _InternalResult:
        limits = self._effective_limits(spec.limits)
        scope = spec.request_scope or spec.url
        observed_at = self.now_fn()
        partial_key = f"{spec.source_id}::{spec.url}"
        partial = self.custody.load_partial_bytes(partial_key) if resume else None

        prior_ver = (
            SourceVersion.from_dict(prior_state["source_version"])
            if prior_state and prior_state.get("source_version")
            else None
        )
        prior_outcome = prior_state.get("last_outcome") if prior_state else None

        range_start = len(partial[0]) if (partial is not None and spec.allow_range_resume and len(partial[0]) > 0) else None
        if_range = (partial[1].get("etag") or partial[1].get("last_modified")) if partial is not None else None
        use_etag = prior_ver.etag if (prior_ver and prior_outcome == "retained" and range_start is None) else None
        use_lm = prior_ver.last_modified if (prior_ver and prior_outcome == "retained" and range_start is None) else None

        resp = self.http.get(
            spec.url,
            headers=spec.headers,
            etag=use_etag,
            last_modified=use_lm,
            range_start=range_start,
            if_range=if_range,
            max_bytes=limits.max_bytes,
            timeout_seconds=limits.timeout_seconds,
        )
        http_reqs = 1
        range_reqs = 1 if range_start is not None else 0
        reused = 0
        bytes_written = 0

        if resp.status == 304 and prior_state is not None:
            return self._unchanged_from_prior(
                source_id=spec.source_id,
                mode=spec.mode,
                attempt_id=attempt_id,
                prior_state=prior_state,
                http_requests=http_reqs,
                skipped_unchanged=1,
            )

        http_outcome, err_code, err_msg, tombstone_reason = classify_http_status(
            resp.status, truncated=resp.truncated, exceeded_max_bytes=resp.exceeded_max_bytes
        )

        # Combine Range prefix if 206 matched our exact offset
        payload = resp.body
        still_incomplete = False
        if resp.status == 206 and partial is not None and resp.content_range is not None:
            c_start, _c_end, c_total = resp.content_range
            if c_start == len(partial[0]):
                payload = partial[0] + resp.body
                reused += 1
                if resp.truncated or (c_total is not None and len(payload) < c_total):
                    still_incomplete = True
            else:
                # Offset mismatch; treat safely as incomplete
                still_incomplete = True
        elif resp.status == 200 and partial is not None and not resp.truncated:
            payload = resp.body

        if http_outcome == "deleted":
            if prior_outcome == "deleted" and prior_state is not None:
                return self._unchanged_from_prior(
                    source_id=spec.source_id,
                    mode=spec.mode,
                    attempt_id=attempt_id,
                    prior_state=prior_state,
                    http_requests=http_reqs,
                    skipped_unchanged=1,
                )
            ver = prior_ver or SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version)
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, "deleted"),
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome="deleted",
                item_key=spec.source_id,
                source_version=ver,
                locator=Locator(kind="url", uri=spec.url),
                observed_at=observed_at,
                tombstone_reason=tombstone_reason or "http_deleted",
                error_code=err_code,
                error_message=err_msg,
            )
            return _InternalResult(
                dataset=self.dataset,
                source_id=spec.source_id,
                mode=spec.mode,
                outcome="deleted",
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                records=[rec],
                snapshot_records=[rec],
                audits=[],
                source_version=ver,
                cursor=CursorState(),
                item_ledger={spec.source_id: rec},
                http_requests=http_reqs,
            )

        if http_outcome == "unavailable":
            ver = prior_ver or SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version)
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, "unavailable"),
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome="unavailable",
                item_key=spec.source_id,
                source_version=ver,
                locator=Locator(kind="url", uri=spec.url),
                observed_at=observed_at,
                error_code=err_code,
                error_message=err_msg,
            )
            return _InternalResult(
                dataset=self.dataset,
                source_id=spec.source_id,
                mode=spec.mode,
                outcome="unavailable",
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                records=[rec],
                snapshot_records=[rec],
                audits=[],
                source_version=ver,
                cursor=CursorState(),
                item_ledger={spec.source_id: rec},
                http_requests=http_reqs,
                bytes_fetched=resp.bytes_received,
            )

        if http_outcome == "failed":
            ver = prior_ver or SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version)
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, "failed"),
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome="failed",
                item_key=spec.source_id,
                source_version=ver,
                locator=Locator(kind="byte_range", uri=spec.url, byte_offset=0, byte_length=len(payload)),
                observed_at=observed_at,
                error_code=err_code,
                error_message=err_msg,
                limits=limits.with_truncated(resp.exceeded_max_bytes),
            )
            return _InternalResult(
                dataset=self.dataset,
                source_id=spec.source_id,
                mode=spec.mode,
                outcome="failed",
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                records=[rec],
                snapshot_records=[rec],
                audits=[],
                source_version=ver,
                cursor=CursorState(),
                item_ledger={spec.source_id: rec},
                http_requests=http_reqs,
                bytes_fetched=resp.bytes_received,
            )

        if http_outcome == "incomplete" or still_incomplete:
            total_len = (
                resp.content_range[2]
                if (resp.content_range and resp.content_range[2] is not None)
                else resp.expected_length
            )
            bytes_written += self.custody.save_partial_bytes(
                partial_key,
                payload,
                etag=resp.etag or (partial[1].get("etag") if partial else None),
                last_modified=resp.last_modified or (partial[1].get("last_modified") if partial else None),
                total_bytes=total_len,
                root_attempt_id=root_attempt_id,
            )
            partial_sha = sha256_hex(payload)
            ver = SourceVersion(
                source_id=spec.source_id,
                content_sha256=partial_sha,
                etag=resp.etag or (partial[1].get("etag") if partial else None),
                last_modified=resp.last_modified or (partial[1].get("last_modified") if partial else None),
                parser_version=spec.parser_version,
            )
            cursor = CursorState(
                cursor_kind="offset",
                offset=len(payload),
                exhausted=False,
                etag=ver.etag,
                last_modified=ver.last_modified,
                partial_bytes=len(payload),
                partial_sha256=partial_sha,
            )
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, "incomplete"),
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome="incomplete",
                item_key=spec.source_id,
                source_version=ver,
                locator=Locator(kind="byte_range", uri=spec.url, byte_offset=0, byte_length=len(payload)),
                observed_at=observed_at,
                sha256=partial_sha,
                byte_size=len(payload),
                error_code=err_code or "ACQ-INCOMPLETE-TRANSFER",
                error_message=err_msg or "Bulk transfer incomplete; partial range preserved in custody",
            )
            return _InternalResult(
                dataset=self.dataset,
                source_id=spec.source_id,
                mode=spec.mode,
                outcome="incomplete",
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                records=[rec],
                snapshot_records=[rec],
                audits=[],
                source_version=ver,
                cursor=cursor,
                item_ledger={spec.source_id: rec},
                http_requests=http_reqs,
                range_requests=range_reqs,
                bytes_fetched=resp.bytes_received,
                bytes_written=bytes_written,
                source_logical_bytes=len(payload),
                reused_from_custody=reused,
            )

        # Complete payload transferred
        payload_sha = sha256_hex(payload)
        if prior_state is not None and prior_outcome == "retained" and prior_ver and prior_ver.content_sha256 == payload_sha:
            self.custody.clear_partial_bytes(partial_key)
            return self._unchanged_from_prior(
                source_id=spec.source_id,
                mode=spec.mode,
                attempt_id=attempt_id,
                prior_state=prior_state,
                http_requests=http_reqs,
                skipped_unchanged=1,
            )

        self.custody.clear_partial_bytes(partial_key)
        fmt = _detect_bulk_format(spec.url, spec.archive_format, payload)
        audits: list[VisualReviewAudit] = []
        findings: tuple[Finding, ...] = ()
        summary: dict[str, Any] = {}
        member_records: list[RetainedAcquisitionRecord] = []
        record_count = 1
        outcome = "retained"

        content_ref, wrote_blob = self.custody.store_bytes(payload, media_type=f"application/{fmt}")
        bytes_written += wrote_blob

        if fmt == "zip":
            outcome, summary, payloads, findings = inspect_zip_artifact(
                payload, uri=spec.url, limits=limits, keep=spec.keep_members
            )
            record_count = len(summary.get("members", []))
            member_records, w_m = self._store_kept_members(
                spec, attempt_id, root_attempt_id, scope, observed_at, payload_sha, payloads
            )
            bytes_written += w_m
        elif fmt in ("tar", "tar.gz", "tgz"):
            comp = "gzip" if fmt in ("tar.gz", "tgz") else "auto"
            outcome, summary, payloads, findings = inspect_tar_artifact(
                payload, uri=spec.url, limits=limits, compression=comp, keep=spec.keep_members
            )
            record_count = len(summary.get("members", []))
            member_records, w_m = self._store_kept_members(
                spec, attempt_id, root_attempt_id, scope, observed_at, payload_sha, payloads
            )
            bytes_written += w_m
        elif fmt == "parquet":
            outcome, summary, findings = inspect_parquet_artifact(payload, uri=spec.url, limits=limits)
            record_count = int(summary.get("row_count", 0))
        elif fmt == "xml":
            outcome, summary, audit, findings = inspect_xml_artifact(
                payload,
                uri=spec.url,
                source_id=spec.source_id,
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                limits=limits,
                reviewed_at=observed_at,
            )
            audits.append(audit)
            record_count = int(summary.get("element_count", 0))
        else:
            summary = {"format": fmt, "byte_size": len(payload)}

        inline_w, witness_ref, wrote_w = self.custody.store_witness(summary)
        bytes_written += wrote_w
        etag_final = resp.etag or (partial[1].get("etag") if partial else None)
        lm_final = resp.last_modified or (partial[1].get("last_modified") if partial else None)
        ver = SourceVersion(
            source_id=spec.source_id,
            version_id=etag_final or payload_sha[:16],
            content_sha256=payload_sha,
            etag=etag_final,
            last_modified=lm_final,
            rendition=fmt,
            parser_version=spec.parser_version,
        )
        top_rec = RetainedAcquisitionRecord(
            record_id=_record_id(spec.source_id, attempt_id, "bulk", payload_sha),
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            dataset=self.dataset,
            source_id=spec.source_id,
            acquisition_mode=spec.mode,
            request_scope=scope,
            outcome=outcome,
            item_key=spec.source_id,
            source_version=ver,
            locator=Locator(kind="byte_range", uri=spec.url, byte_offset=0, byte_length=len(payload)),
            observed_at=observed_at,
            sha256=payload_sha,
            byte_size=len(payload),
            content_ref=content_ref,
            record_count=record_count,
            inline_witness=inline_w,
            witness_ref=witness_ref,
            findings=findings,
            limits=limits,
            audit=audits[0] if audits else None,
        )
        all_recs = [top_rec, *member_records]
        ledger = {r.item_key or r.record_id: r for r in all_recs}
        return _InternalResult(
            dataset=self.dataset,
            source_id=spec.source_id,
            mode=spec.mode,
            outcome=outcome,
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            records=all_recs,
            snapshot_records=all_recs,
            audits=audits,
            source_version=ver,
            cursor=CursorState(cursor_kind="none", exhausted=True, etag=etag_final, last_modified=lm_final),
            item_ledger=ledger,
            http_requests=http_reqs,
            range_requests=range_reqs,
            bytes_fetched=resp.bytes_received,
            bytes_written=bytes_written,
            source_logical_bytes=len(payload),
            reused_from_custody=reused,
        )

    def _store_kept_members(
        self,
        spec: BulkSourceSpec,
        attempt_id: str,
        root_attempt_id: str,
        scope: str,
        observed_at: str,
        archive_sha: str,
        payloads: Mapping[str, bytes],
    ) -> tuple[list[RetainedAcquisitionRecord], int]:
        if not payloads or spec.keep_members is None:
            return [], 0
        out: list[RetainedAcquisitionRecord] = []
        written = 0
        for name in sorted(payloads):
            raw = payloads[name]
            ref, w = self.custody.store_bytes(raw)
            written += w
            m_sha = ref.sha256
            out.append(
                RetainedAcquisitionRecord(
                    record_id=_record_id(spec.source_id, attempt_id, "member", name, m_sha),
                    attempt_id=attempt_id,
                    root_attempt_id=root_attempt_id,
                    dataset=self.dataset,
                    source_id=spec.source_id,
                    acquisition_mode=spec.mode,
                    request_scope=scope,
                    outcome="retained",
                    item_key=f"{spec.source_id}::{name}",
                    source_version=SourceVersion(
                        source_id=spec.source_id,
                        version_id=f"{archive_sha[:12]}:{name}",
                        content_sha256=m_sha,
                        rendition="archive_member",
                        parser_version=spec.parser_version,
                    ),
                    locator=Locator(kind="archive_member", uri=spec.url, member_name=name),
                    observed_at=observed_at,
                    sha256=m_sha,
                    byte_size=len(raw),
                    content_ref=ref,
                    record_count=1,
                )
            )
        return out, written

    def _run_paged_api(
        self,
        spec: PagedApiSourceSpec,
        attempt_id: str,
        root_attempt_id: str,
        prior_state: dict[str, Any] | None,
        seq: int,
        *,
        resume: bool,
        observer: EventObserver | None,
    ) -> _InternalResult:
        limits = self._effective_limits(spec.limits)
        scope = spec.request_scope or spec.base_url
        observed_at = self.now_fn()

        prior_items = self._load_prior_items(prior_state)
        prior_page_etags: dict[str, str] = dict((prior_state or {}).get("page_etags") or {})

        # Inspect active incomplete checkpoint journal for resume
        completed_ckpts: dict[int, dict[str, Any]] = {}
        if resume and prior_state and prior_state.get("last_outcome") == "incomplete":
            for evt in self.custody.load_checkpoints(spec.source_id):
                if evt.get("event") == "page_captured" and evt.get("root_attempt_id") == root_attempt_id:
                    pno = int(evt["page_index"])
                    completed_ckpts[pno] = evt

        current_items_raw: dict[str, tuple[dict[str, Any] | None, str, int, str, str, int, str | None]] = {}
        new_page_etags: dict[str, str] = {}
        new_page_next: dict[str, dict[str, Any]] = {}
        prior_page_next: dict[str, Any] = dict((prior_state or {}).get("page_next") or {})
        bytes_fetched = 0
        bytes_written = 0
        logical_bytes = 0
        http_reqs = 0
        skipped_unchanged = 0
        reused = 0
        any_page_modified = False

        page_index = 1
        cursor_val: Any = None
        offset_val = 0
        page_num = spec.start_page
        next_url_override: str | None = None
        latest_watermark: str | None = None
        exhausted = False
        interrupted_reason: tuple[str, str, str] | None = None  # (outcome, code, msg)

        max_pages = limits.max_pages if limits.max_pages is not None else 1000
        while page_index <= max_pages:
            # Determine page URL
            if next_url_override is not None:
                page_url = urljoin(spec.base_url, next_url_override)
            elif spec.cursor_kind in ("cursor", "token", "date"):
                params: dict[str, str | int] = {spec.limit_param: spec.page_size}
                if cursor_val is not None:
                    params[spec.page_param] = cursor_val
                page_url = _with_query_params(spec.base_url, params)
            elif spec.cursor_kind == "offset":
                page_url = _with_query_params(
                    spec.base_url, {spec.page_param: offset_val, spec.limit_param: spec.page_size}
                )
            elif spec.cursor_kind == "page":
                page_url = _with_query_params(
                    spec.base_url, {spec.page_param: page_num, spec.limit_param: spec.page_size}
                )
            else:  # url
                page_url = (
                    spec.base_url
                    if page_index == 1 and next_url_override is None
                    else urljoin(spec.base_url, str(next_url_override))
                )

            if observer:
                observer("before_page", {"source_id": spec.source_id, "page_index": page_index, "url": page_url})

            # Reuse verified checkpointed page without HTTP re-fetch
            ckpt = completed_ckpts.get(page_index)
            if ckpt is not None and self.custody.has_blob(ckpt["blob_sha256"], ckpt.get("byte_size")):
                page_bytes = self.custody.read_bytes(ckpt["blob_sha256"]) or b""
                payload = json.loads(page_bytes.decode("utf-8"))
                reused += 1
                any_page_modified = True
                logical_bytes += len(page_bytes)
                if ckpt.get("etag"):
                    new_page_etags[page_url] = str(ckpt["etag"])
                page_records = payload.get(spec.records_field) or []
                for idx, item in enumerate(page_records):
                    ik = str(item.get(spec.id_field) or f"p{page_index}-{idx}")
                    ver_s = str(item.get(spec.version_field)) if (spec.version_field and item.get(spec.version_field) is not None) else None
                    raw_item_bytes = canonical_json_bytes(item)
                    current_items_raw[ik] = (
                        item,
                        sha256_hex(raw_item_bytes),
                        len(raw_item_bytes),
                        page_url,
                        ckpt["blob_sha256"],
                        int(ckpt.get("byte_size", len(page_bytes))),
                        ver_s,
                    )
                if spec.watermark_field and payload.get(spec.watermark_field) is not None:
                    latest_watermark = str(payload[spec.watermark_field])
                cursor_val, next_url_override, offset_val, page_num, has_more = _advance_api_cursor(
                    spec, payload, offset_val, page_num, len(page_records)
                )
                new_page_next[str(page_index)] = {
                    "has_more": has_more,
                    "next_cursor": cursor_val,
                    "next_url": next_url_override,
                    "next_offset": offset_val,
                    "next_page": page_num,
                }
                if not has_more:
                    exhausted = True
                    break
                page_index += 1
                continue

            if limits.max_requests is not None and http_reqs >= limits.max_requests:
                interrupted_reason = ("incomplete", "ACQ-MAX-REQUESTS", "Reached max_requests cap")
                break

            cached_etag = prior_page_etags.get(page_url)
            resp = self.http.get(
                page_url,
                headers=spec.headers,
                etag=cached_etag,
                max_bytes=limits.max_bytes,
                timeout_seconds=limits.timeout_seconds,
            )
            http_reqs += 1
            bytes_fetched += resp.bytes_received

            if resp.status == 304 and cached_etag is not None:
                # Page unchanged: pull previously retained items associated with this page URI
                skipped_unchanged += 1
                new_page_etags[page_url] = cached_etag
                reused_page_items = [
                    rec for rec in prior_items.values()
                    if rec.outcome == "retained" and rec.locator.uri == page_url
                ]
                for rec in reused_page_items:
                    ik = rec.item_key or rec.record_id
                    blob_sha = rec.content_ref.sha256 if rec.content_ref else (rec.sha256 or "")
                    blob_size = rec.content_ref.byte_size if rec.content_ref else (rec.byte_size or 0)
                    current_items_raw[ik] = (
                        rec.inline_witness if isinstance(rec.inline_witness, dict) else None,
                        rec.sha256 or "",
                        rec.byte_size or 0,
                        page_url,
                        blob_sha,
                        blob_size,
                        rec.source_version.version_id,
                    )
                    logical_bytes += rec.byte_size or 0
                meta_step = prior_page_next.get(str(page_index)) if isinstance(prior_page_next, Mapping) else None
                if meta_step is None:
                    exhausted = True
                    break
                new_page_next[str(page_index)] = dict(meta_step)
                cursor_val = meta_step.get("next_cursor")
                next_url_override = meta_step.get("next_url")
                offset_val = int(meta_step.get("next_offset", offset_val))
                page_num = int(meta_step.get("next_page", page_num + 1))
                if not meta_step.get("has_more", False):
                    exhausted = True
                    break
                page_index += 1
                continue

            http_out, err_code, err_msg, _tombstone_reason = classify_http_status(
                resp.status, truncated=resp.truncated, exceeded_max_bytes=resp.exceeded_max_bytes
            )
            if http_out == "deleted":
                interrupted_reason = ("deleted", err_code or "HTTP-404", err_msg or "API endpoint deleted")
                break
            if http_out in ("unavailable", "incomplete", "failed"):
                # Mid-crawl interruption preserves completed pages cleanly as incomplete
                eff_out = "incomplete" if (page_index > 1 or completed_ckpts) else http_out
                interrupted_reason = (eff_out, err_code or "ACQ-API-INTERRUPTED", err_msg or "API pagination interrupted")
                break

            try:
                payload = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                interrupted_reason = ("incomplete", "ACQ-JSON-TRUNCATED", f"Invalid or truncated JSON page {page_index}: {exc}")
                break

            any_page_modified = True
            logical_bytes += len(resp.body)
            page_ref, wrote_blob = self.custody.store_bytes(resp.body, media_type="application/json")
            bytes_written += wrote_blob
            if resp.etag:
                new_page_etags[page_url] = resp.etag

            page_records = payload.get(spec.records_field) or []
            if spec.watermark_field and payload.get(spec.watermark_field) is not None:
                latest_watermark = str(payload[spec.watermark_field])
            for idx, item in enumerate(page_records):
                ik = str(item.get(spec.id_field) or f"p{page_index}-{idx}")
                ver_s = str(item.get(spec.version_field)) if (spec.version_field and item.get(spec.version_field) is not None) else None
                raw_item_bytes = canonical_json_bytes(item)
                current_items_raw[ik] = (
                    item,
                    sha256_hex(raw_item_bytes),
                    len(raw_item_bytes),
                    page_url,
                    page_ref.sha256,
                    page_ref.byte_size,
                    ver_s,
                )

            cursor_val, next_url_override, offset_val, page_num, has_more = _advance_api_cursor(
                spec, payload, offset_val, page_num, len(page_records)
            )
            new_page_next[str(page_index)] = {
                "has_more": has_more,
                "next_cursor": cursor_val,
                "next_url": next_url_override,
                "next_offset": offset_val,
                "next_page": page_num,
            }
            bytes_written += self.custody.append_checkpoint(
                spec.source_id,
                {
                    "event": "page_captured",
                    "attempt_id": attempt_id,
                    "root_attempt_id": root_attempt_id,
                    "page_index": page_index,
                    "page_url": page_url,
                    "blob_sha256": page_ref.sha256,
                    "byte_size": page_ref.byte_size,
                    "etag": resp.etag,
                    "has_more": has_more,
                    "next_cursor": cursor_val,
                    "next_url": next_url_override,
                    "next_offset": offset_val,
                    "next_page": page_num,
                },
            )
            if not has_more:
                exhausted = True
                break
            page_index += 1

        if not exhausted and interrupted_reason is None:
            interrupted_reason = ("incomplete", "ACQ-MAX-PAGES", f"Stopped at max_pages={max_pages}")

        # Handle deleted endpoint cleanly
        if interrupted_reason and interrupted_reason[0] == "deleted":
            tomb_recs: list[RetainedAcquisitionRecord] = []
            for ik, prev_rec in prior_items.items():
                tomb_recs.append(
                    RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted", ik),
                        attempt_id=attempt_id,
                        root_attempt_id=prev_rec.root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode=spec.mode,
                        request_scope=scope,
                        outcome="deleted",
                        item_key=ik,
                        source_version=prev_rec.source_version,
                        locator=prev_rec.locator,
                        observed_at=observed_at,
                        tombstone_reason=f"endpoint_{interrupted_reason[1].lower()}",
                        error_code=interrupted_reason[1],
                        error_message=interrupted_reason[2],
                    )
                )
            if not tomb_recs:
                tomb_recs.append(
                    RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted"),
                        attempt_id=attempt_id,
                        root_attempt_id=root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode=spec.mode,
                        request_scope=scope,
                        outcome="deleted",
                        item_key=spec.source_id,
                        source_version=SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version),
                        locator=Locator(kind="url", uri=spec.base_url),
                        observed_at=observed_at,
                        tombstone_reason=f"endpoint_{interrupted_reason[1].lower()}",
                        error_code=interrupted_reason[1],
                        error_message=interrupted_reason[2],
                    )
                )
            return _InternalResult(
                dataset=self.dataset,
                source_id=spec.source_id,
                mode=spec.mode,
                outcome="deleted",
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                records=tomb_recs,
                snapshot_records=tomb_recs,
                audits=[],
                source_version=SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version),
                cursor=CursorState(cursor_kind=spec.cursor_kind, exhausted=True),
                item_ledger={r.item_key or r.record_id: r for r in tomb_recs},
                http_requests=http_reqs,
                bytes_fetched=bytes_fetched,
                bytes_written=bytes_written,
            )

        # If every page matched 304 and we didn't change anything
        if exhausted and not any_page_modified and prior_state is not None:
            return self._unchanged_from_prior(
                source_id=spec.source_id,
                mode=spec.mode,
                attempt_id=attempt_id,
                prior_state=prior_state,
                http_requests=http_reqs,
                skipped_unchanged=skipped_unchanged or 1,
            )

        # Build updated ledger keeping original root_attempt_id for unchanged/tombstoned items
        updated_ledger: dict[str, RetainedAcquisitionRecord] = dict(prior_items)
        emitted_delta: list[RetainedAcquisitionRecord] = []

        for ik, (item_dict, item_sha, item_size, page_url, page_blob_sha, page_blob_size, item_ver) in current_items_raw.items():
            prev = prior_items.get(ik)
            if (
                prev is not None
                and prev.outcome == "retained"
                and prev.sha256 == item_sha
                and (item_ver is None or prev.source_version.version_id == item_ver)
            ):
                skipped_unchanged += 1
                continue
            item_root = prev.root_attempt_id if prev is not None else attempt_id
            ver = SourceVersion(
                source_id=spec.source_id,
                version_id=item_ver or item_sha[:12],
                content_sha256=item_sha,
                etag=new_page_etags.get(page_url),
                published_at=latest_watermark,
                rendition="json",
                parser_version=spec.parser_version,
            )
            cref = (
                ContentObjectRef(
                    sha256=page_blob_sha,
                    byte_size=page_blob_size,
                    object_key=str(self.custody.blob_path(page_blob_sha).relative_to(self.workspace)),
                    media_type="application/json",
                )
                if page_blob_sha
                else None
            )
            if cref is not None and item_size > 128:
                inline_w, w_ref, wrote_w = None, None, 0
            else:
                inline_w, w_ref, wrote_w = self.custody.store_witness(item_dict)
            bytes_written += wrote_w
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, ik, item_sha),
                attempt_id=attempt_id,
                root_attempt_id=item_root,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome="retained",
                item_key=ik,
                source_version=ver,
                locator=Locator(kind="api_item", uri=page_url),
                observed_at=observed_at,
                sha256=item_sha,
                byte_size=item_size,
                content_ref=cref,
                record_count=1,
                inline_witness=inline_w,
                witness_ref=w_ref,
            )
            updated_ledger[ik] = rec
            emitted_delta.append(rec)

        # Explicit deletions only on COMPLETE non-interrupted sweep
        if exhausted and spec.tombstone_missing_on_complete:
            for ik, prev in prior_items.items():
                if ik not in current_items_raw and prev.outcome == "retained":
                    tomb = RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted", ik),
                        attempt_id=attempt_id,
                        root_attempt_id=prev.root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode=spec.mode,
                        request_scope=scope,
                        outcome="deleted",
                        item_key=ik,
                        source_version=prev.source_version,
                        locator=prev.locator,
                        observed_at=observed_at,
                        sha256=prev.sha256,
                        byte_size=prev.byte_size,
                        content_ref=prev.content_ref,
                        tombstone_reason="absent_from_complete_api_sweep",
                    )
                    updated_ledger[ik] = tomb
                    emitted_delta.append(tomb)

        if interrupted_reason is not None:
            run_outcome, err_code, err_msg = interrupted_reason
        elif not current_items_raw and not emitted_delta:
            run_outcome = "empty"
            err_code = err_msg = None
        elif not emitted_delta and prior_state is not None and not completed_ckpts:
            # Fetched pages with identical content hash and no deletions
            return self._unchanged_from_prior(
                source_id=spec.source_id,
                mode=spec.mode,
                attempt_id=attempt_id,
                prior_state=prior_state,
                http_requests=http_reqs,
                skipped_unchanged=skipped_unchanged or 1,
            )
        else:
            run_outcome = "retained"
            err_code = err_msg = None

        agg_sha = sha256_hex(canonical_json_bytes(sorted(current_items_raw.keys())))
        top_ver = SourceVersion(
            source_id=spec.source_id,
            version_id=latest_watermark or agg_sha[:16],
            content_sha256=agg_sha,
            published_at=latest_watermark,
            parser_version=spec.parser_version,
        )
        completed_pages = tuple(sorted(set(completed_ckpts.keys()) | set(range(1, page_index + (1 if exhausted else 0)))))
        cursor = CursorState(
            cursor_kind=spec.cursor_kind,
            token=str(cursor_val) if cursor_val is not None else None,
            offset=offset_val,
            page_number=page_num,
            next_url=next_url_override,
            watermark=latest_watermark,
            exhausted=exhausted,
            completed_pages=completed_pages,
        )
        summary_rec = RetainedAcquisitionRecord(
            record_id=_record_id(spec.source_id, attempt_id, run_outcome),
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            dataset=self.dataset,
            source_id=spec.source_id,
            acquisition_mode=spec.mode,
            request_scope=scope,
            outcome=run_outcome,
            item_key=f"__run__:{spec.source_id}",
            source_version=top_ver,
            locator=Locator(kind="url", uri=spec.base_url),
            observed_at=observed_at,
            sha256=agg_sha,
            byte_size=logical_bytes,
            record_count=len(current_items_raw),
            error_code=err_code,
            error_message=err_msg,
            limits=limits.with_truncated(run_outcome == "incomplete"),
        )
        snapshot = list(updated_ledger.values()) if updated_ledger else [summary_rec]
        if run_outcome == "empty" and not updated_ledger:
            snapshot = [summary_rec]
        records_out = [summary_rec, *emitted_delta] if not emitted_delta or run_outcome != "retained" else emitted_delta
        return _InternalResult(
            dataset=self.dataset,
            source_id=spec.source_id,
            mode=spec.mode,
            outcome=run_outcome,
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            records=records_out,
            snapshot_records=snapshot,
            audits=[],
            source_version=top_ver,
            cursor=cursor,
            item_ledger=updated_ledger,
            page_etags=new_page_etags,
            page_next=new_page_next,
            http_requests=http_reqs,
            bytes_fetched=bytes_fetched,
            bytes_written=bytes_written,
            source_logical_bytes=max(logical_bytes, 1 if bytes_written == 0 else logical_bytes),
            skipped_unchanged=skipped_unchanged,
            reused_from_custody=reused,
        )

    def _run_versioned_docs(
        self,
        spec: VersionedDocumentSpec,
        attempt_id: str,
        root_attempt_id: str,
        prior_state: dict[str, Any] | None,
        seq: int,
        *,
        resume: bool,
        observer: EventObserver | None,
    ) -> _InternalResult:
        limits = self._effective_limits(spec.limits)
        scope = spec.request_scope or spec.manifest_url or f"versioned://{spec.source_id}"
        observed_at = self.now_fn()
        prior_items = self._load_prior_items(prior_state)
        prior_ver = (
            SourceVersion.from_dict(prior_state["source_version"])
            if prior_state and prior_state.get("source_version")
            else None
        )

        http_reqs = 0
        bytes_fetched = 0
        bytes_written = 0
        logical_bytes = 0
        skipped_unchanged = 0
        reused = 0

        targets: list[tuple[DocumentTarget, str | None, str | None]] = []
        manifest_etag = prior_ver.etag if prior_ver else None
        manifest_complete = True

        if spec.manifest_url is not None:
            resp = self.http.get(
                spec.manifest_url,
                headers=spec.headers,
                etag=manifest_etag if prior_state and prior_state.get("last_outcome") == "retained" else None,
                last_modified=prior_ver.last_modified if prior_ver and prior_state and prior_state.get("last_outcome") == "retained" else None,
                max_bytes=limits.max_bytes,
                timeout_seconds=limits.timeout_seconds,
            )
            http_reqs += 1
            bytes_fetched += resp.bytes_received
            if resp.status == 304 and prior_state is not None:
                return self._unchanged_from_prior(
                    source_id=spec.source_id,
                    mode=spec.mode,
                    attempt_id=attempt_id,
                    prior_state=prior_state,
                    http_requests=http_reqs,
                    skipped_unchanged=len(prior_items) or 1,
                )
            m_out, m_code, m_msg, m_tomb = classify_http_status(
                resp.status, truncated=resp.truncated, exceeded_max_bytes=resp.exceeded_max_bytes
            )
            if m_out in ("unavailable", "incomplete", "failed"):
                ver = prior_ver or SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version)
                rec = RetainedAcquisitionRecord(
                    record_id=_record_id(spec.source_id, attempt_id, m_out),
                    attempt_id=attempt_id,
                    root_attempt_id=root_attempt_id,
                    dataset=self.dataset,
                    source_id=spec.source_id,
                    acquisition_mode=spec.mode,
                    request_scope=scope,
                    outcome=m_out,
                    source_version=ver,
                    locator=Locator(kind="url", uri=spec.manifest_url),
                    observed_at=observed_at,
                    error_code=m_code,
                    error_message=m_msg,
                )
                return _InternalResult(
                    dataset=self.dataset,
                    source_id=spec.source_id,
                    mode=spec.mode,
                    outcome=m_out,
                    attempt_id=attempt_id,
                    root_attempt_id=root_attempt_id,
                    records=[rec],
                    snapshot_records=list(prior_items.values()) or [rec],
                    audits=[],
                    source_version=ver,
                    cursor=CursorState(),
                    item_ledger=prior_items,
                    http_requests=http_reqs,
                    bytes_fetched=bytes_fetched,
                )
            if m_out == "deleted":
                tomb_ledger = {
                    ik: RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted", ik),
                        attempt_id=attempt_id,
                        root_attempt_id=prev.root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode=spec.mode,
                        request_scope=scope,
                        outcome="deleted",
                        item_key=ik,
                        source_version=prev.source_version,
                        locator=prev.locator,
                        observed_at=observed_at,
                        tombstone_reason=m_tomb or "manifest_deleted",
                    )
                    for ik, prev in prior_items.items()
                }
                ver = prior_ver or SourceVersion(source_id=spec.source_id, parser_version=spec.parser_version)
                recs = list(tomb_ledger.values()) or [
                    RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted"),
                        attempt_id=attempt_id,
                        root_attempt_id=root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode=spec.mode,
                        request_scope=scope,
                        outcome="deleted",
                        source_version=ver,
                        locator=Locator(kind="url", uri=spec.manifest_url),
                        observed_at=observed_at,
                        tombstone_reason=m_tomb or "manifest_deleted",
                    )
                ]
                return _InternalResult(
                    dataset=self.dataset,
                    source_id=spec.source_id,
                    mode=spec.mode,
                    outcome="deleted",
                    attempt_id=attempt_id,
                    root_attempt_id=root_attempt_id,
                    records=recs,
                    snapshot_records=recs,
                    audits=[],
                    source_version=ver,
                    cursor=CursorState(exhausted=True),
                    item_ledger=tomb_ledger,
                    http_requests=http_reqs,
                )
            manifest_etag = resp.etag
            parsed_manifest = json.loads(resp.body.decode("utf-8"))
            raw_entries = parsed_manifest if isinstance(parsed_manifest, list) else (parsed_manifest.get("items") or [])
            for entry in raw_entries:
                t = DocumentTarget(
                    target_id=str(entry[spec.id_field]),
                    url=urljoin(spec.manifest_url, str(entry[spec.url_field])),
                    rendition=str(entry.get(spec.rendition_field) or "raw"),
                    doc_kind=str(entry.get("doc_kind") or "auto"),
                )
                targets.append((t, entry.get(spec.version_field), entry.get(spec.published_at_field)))
        else:
            targets = [(t, None, None) for t in spec.targets]

        updated_ledger: dict[str, RetainedAcquisitionRecord] = dict(prior_items)
        emitted: list[RetainedAcquisitionRecord] = []
        audits: list[VisualReviewAudit] = []
        seen_ids: set[str] = set()
        had_change = False
        had_unavailable = False
        had_incomplete = False

        for target, decl_ver, decl_pub in targets:
            seen_ids.add(target.target_id)
            if observer:
                observer("before_target", {"source_id": spec.source_id, "target_id": target.target_id, "url": target.url})
            prev = prior_items.get(target.target_id)
            if (
                decl_ver is not None
                and prev is not None
                and prev.outcome == "retained"
                and prev.source_version.version_id == str(decl_ver)
                and prev.content_ref is not None
                and self.custody.has_blob(prev.content_ref.sha256, prev.content_ref.byte_size)
            ):
                reused += 1
                skipped_unchanged += 1
                continue

            use_etag = prev.source_version.etag if (prev and prev.outcome == "retained") else None
            use_lm = prev.source_version.last_modified if (prev and prev.outcome == "retained") else None
            resp = self.http.get(
                target.url,
                headers=spec.headers,
                etag=use_etag,
                last_modified=use_lm,
                max_bytes=limits.max_bytes,
                timeout_seconds=limits.timeout_seconds,
            )
            http_reqs += 1
            bytes_fetched += resp.bytes_received

            if resp.status == 304 and prev is not None:
                skipped_unchanged += 1
                continue

            out_cls, err_code, err_msg, tomb = classify_http_status(
                resp.status, truncated=resp.truncated, exceeded_max_bytes=resp.exceeded_max_bytes
            )
            item_root = prev.root_attempt_id if prev is not None else root_attempt_id
            if out_cls == "deleted":
                if prev is not None and prev.outcome == "deleted":
                    skipped_unchanged += 1
                    continue
                had_change = True
                t_ver = prev.source_version if prev else SourceVersion(
                    source_id=spec.source_id, version_id=decl_ver, rendition=target.rendition, parser_version=spec.parser_version
                )
                rec = RetainedAcquisitionRecord(
                    record_id=_record_id(spec.source_id, attempt_id, "deleted", target.target_id),
                    attempt_id=attempt_id,
                    root_attempt_id=item_root,
                    dataset=self.dataset,
                    source_id=spec.source_id,
                    acquisition_mode=spec.mode,
                    request_scope=scope,
                    outcome="deleted",
                    item_key=target.target_id,
                    source_version=t_ver,
                    locator=Locator(kind="url", uri=target.url),
                    observed_at=observed_at,
                    sha256=prev.sha256 if prev else None,
                    byte_size=prev.byte_size if prev else None,
                    tombstone_reason=tomb or "http_deleted",
                    error_code=err_code,
                    error_message=err_msg,
                )
                updated_ledger[target.target_id] = rec
                emitted.append(rec)
                continue

            if out_cls in ("unavailable", "incomplete", "failed"):
                had_change = True
                manifest_complete = False
                if out_cls == "unavailable":
                    had_unavailable = True
                else:
                    had_incomplete = True
                f_ver = prev.source_version if prev else SourceVersion(
                    source_id=spec.source_id, version_id=decl_ver, rendition=target.rendition, parser_version=spec.parser_version
                )
                rec = RetainedAcquisitionRecord(
                    record_id=_record_id(spec.source_id, attempt_id, out_cls, target.target_id),
                    attempt_id=attempt_id,
                    root_attempt_id=item_root,
                    dataset=self.dataset,
                    source_id=spec.source_id,
                    acquisition_mode=spec.mode,
                    request_scope=scope,
                    outcome=out_cls,
                    item_key=target.target_id,
                    source_version=f_ver,
                    locator=Locator(kind="url", uri=target.url),
                    observed_at=observed_at,
                    error_code=err_code,
                    error_message=err_msg,
                )
                updated_ledger[target.target_id] = rec
                emitted.append(rec)
                continue

            body_sha = sha256_hex(resp.body)
            if prev is not None and prev.outcome == "retained" and prev.sha256 == body_sha:
                skipped_unchanged += 1
                continue

            had_change = True
            logical_bytes += len(resp.body)
            doc_kind = _detect_doc_kind(target, resp.body)
            ref, wrote_blob = self.custody.store_bytes(resp.body, media_type=f"application/{doc_kind}")
            bytes_written += wrote_blob

            item_audit: VisualReviewAudit | None = None
            findings: tuple[Finding, ...] = ()
            doc_out = "retained"
            loc = Locator(kind="byte_range", uri=target.url, byte_offset=0, byte_length=len(resp.body))
            summary: dict[str, Any] = {"doc_kind": doc_kind, "byte_size": len(resp.body)}

            if doc_kind == "xml":
                doc_out, summary, item_audit, findings = inspect_xml_artifact(
                    resp.body,
                    uri=target.url,
                    source_id=spec.source_id,
                    attempt_id=attempt_id,
                    root_attempt_id=item_root,
                    limits=limits,
                    xpath_queries=target.xpath_queries,
                    rendition=target.rendition,
                    reviewed_at=observed_at,
                )
                audits.append(item_audit)
                loc = item_audit.locator
            elif doc_kind == "pdf":
                doc_out, summary, item_audit, findings = inspect_pdf_artifact(
                    resp.body,
                    uri=target.url,
                    source_id=spec.source_id,
                    attempt_id=attempt_id,
                    root_attempt_id=item_root,
                    limits=limits,
                    pages=target.pages,
                    extractor=target.extractor,
                    rendition=target.rendition,
                    reviewed_at=observed_at,
                )
                audits.append(item_audit)
                loc = item_audit.locator

            inline_w, w_ref, wrote_w = self.custody.store_witness(summary)
            bytes_written += wrote_w
            ver = SourceVersion(
                source_id=spec.source_id,
                version_id=str(decl_ver) if decl_ver is not None else (resp.etag or body_sha[:16]),
                content_sha256=body_sha,
                etag=resp.etag,
                last_modified=resp.last_modified,
                published_at=str(decl_pub) if decl_pub is not None else None,
                rendition=target.rendition,
                parser_version=spec.parser_version,
            )
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, target.target_id, body_sha),
                attempt_id=attempt_id,
                root_attempt_id=item_root,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome=doc_out,
                item_key=target.target_id,
                source_version=ver,
                locator=loc,
                observed_at=observed_at,
                sha256=body_sha,
                byte_size=len(resp.body),
                content_ref=ref,
                record_count=1,
                inline_witness=inline_w,
                witness_ref=w_ref,
                findings=findings,
                limits=item_audit.limits if item_audit else limits,
                audit=item_audit,
            )
            if doc_out in ("incomplete", "failed"):
                had_incomplete = True
                manifest_complete = False
            updated_ledger[target.target_id] = rec
            emitted.append(rec)

        if manifest_complete and spec.tombstone_missing_on_complete:
            for ik, prev in prior_items.items():
                if ik not in seen_ids and prev.outcome == "retained":
                    had_change = True
                    tomb = RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted", ik),
                        attempt_id=attempt_id,
                        root_attempt_id=prev.root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode=spec.mode,
                        request_scope=scope,
                        outcome="deleted",
                        item_key=ik,
                        source_version=prev.source_version,
                        locator=prev.locator,
                        observed_at=observed_at,
                        sha256=prev.sha256,
                        byte_size=prev.byte_size,
                        content_ref=prev.content_ref,
                        tombstone_reason="absent_from_manifest",
                    )
                    updated_ledger[ik] = tomb
                    emitted.append(tomb)

        if not had_change and prior_state is not None:
            return self._unchanged_from_prior(
                source_id=spec.source_id,
                mode=spec.mode,
                attempt_id=attempt_id,
                prior_state=prior_state,
                http_requests=http_reqs,
                skipped_unchanged=skipped_unchanged or 1,
            )

        if had_incomplete:
            run_outcome = "incomplete"
        elif had_unavailable and not any(r.outcome == "retained" for r in emitted):
            run_outcome = "unavailable"
        elif had_unavailable:
            run_outcome = "incomplete"
        elif not emitted and not targets:
            run_outcome = "empty"
            summary_rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, "empty"),
                attempt_id=attempt_id,
                root_attempt_id=root_attempt_id,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode=spec.mode,
                request_scope=scope,
                outcome="empty",
                item_key=spec.source_id,
                source_version=SourceVersion(source_id=spec.source_id, etag=manifest_etag, parser_version=spec.parser_version),
                locator=Locator(kind="url", uri=spec.manifest_url or scope),
                observed_at=observed_at,
                record_count=0,
            )
            emitted = [summary_rec]
        elif all(r.outcome == "deleted" for r in emitted):
            run_outcome = "deleted"
        else:
            run_outcome = "retained"

        top_sha = sha256_hex(canonical_json_bytes([r.record_id for r in updated_ledger.values()]))
        top_ver = SourceVersion(
            source_id=spec.source_id,
            version_id=manifest_etag or top_sha[:16],
            content_sha256=top_sha,
            etag=manifest_etag,
            parser_version=spec.parser_version,
        )
        snapshot = list(updated_ledger.values()) or emitted
        return _InternalResult(
            dataset=self.dataset,
            source_id=spec.source_id,
            mode=spec.mode,
            outcome=run_outcome,
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            records=emitted,
            snapshot_records=snapshot,
            audits=audits,
            source_version=top_ver,
            cursor=CursorState(exhausted=not had_incomplete and not had_unavailable, etag=manifest_etag),
            item_ledger=updated_ledger,
            http_requests=http_reqs,
            bytes_fetched=bytes_fetched,
            bytes_written=bytes_written,
            source_logical_bytes=logical_bytes,
            skipped_unchanged=skipped_unchanged,
            reused_from_custody=reused,
        )

    def _run_extraction(
        self,
        spec: ExtractionSpec,
        attempt_id: str,
        root_attempt_id: str,
        prior_state: dict[str, Any] | None,
        seq: int,
        *,
        observer: EventObserver | None,
    ) -> _InternalResult:
        delegated = VersionedDocumentSpec(
            source_id=spec.source_id,
            targets=spec.targets,
            tombstone_missing_on_complete=False,
            limits=spec.limits,
            request_scope=spec.request_scope,
            parser_version=spec.parser_version,
            headers=spec.headers,
        )
        res = self._run_versioned_docs(delegated, attempt_id, root_attempt_id, prior_state, seq, resume=True, observer=observer)
        if res.outcome == "unchanged":
            # Adjust mode string on unchanged record
            adj = [
                RetainedAcquisitionRecord(
                    record_id=r.record_id,
                    attempt_id=r.attempt_id,
                    root_attempt_id=r.root_attempt_id,
                    dataset=r.dataset,
                    source_id=r.source_id,
                    acquisition_mode="extraction",
                    request_scope=r.request_scope,
                    outcome=r.outcome,
                    source_version=r.source_version,
                    locator=r.locator,
                    observed_at=r.observed_at,
                    sha256=r.sha256,
                    byte_size=r.byte_size,
                    record_count=r.record_count,
                )
                for r in res.records
            ]
            return _InternalResult(
                dataset=res.dataset,
                source_id=res.source_id,
                mode="extraction",
                outcome=res.outcome,
                attempt_id=res.attempt_id,
                root_attempt_id=res.root_attempt_id,
                records=adj,
                snapshot_records=res.snapshot_records,
                audits=res.audits,
                source_version=res.source_version,
                cursor=res.cursor,
                item_ledger=res.item_ledger,
                http_requests=res.http_requests,
                skipped_unchanged=res.skipped_unchanged,
            )
        remapped_recs = [
            RetainedAcquisitionRecord(
                record_id=r.record_id,
                attempt_id=r.attempt_id,
                root_attempt_id=r.root_attempt_id,
                dataset=r.dataset,
                source_id=r.source_id,
                acquisition_mode="extraction",
                request_scope=r.request_scope,
                outcome=r.outcome,
                item_key=r.item_key,
                source_version=r.source_version,
                locator=r.locator,
                observed_at=r.observed_at,
                sha256=r.sha256,
                byte_size=r.byte_size,
                content_ref=r.content_ref,
                record_count=r.record_count,
                inline_witness=r.inline_witness,
                witness_ref=r.witness_ref,
                findings=r.findings,
                limits=r.limits,
                audit=r.audit,
                tombstone_reason=r.tombstone_reason,
                error_code=r.error_code,
                error_message=r.error_message,
            )
            for r in res.records
        ]
        remapped_ledger = {
            k: RetainedAcquisitionRecord(
                record_id=r.record_id,
                attempt_id=r.attempt_id,
                root_attempt_id=r.root_attempt_id,
                dataset=r.dataset,
                source_id=r.source_id,
                acquisition_mode="extraction",
                request_scope=r.request_scope,
                outcome=r.outcome,
                item_key=r.item_key,
                source_version=r.source_version,
                locator=r.locator,
                observed_at=r.observed_at,
                sha256=r.sha256,
                byte_size=r.byte_size,
                content_ref=r.content_ref,
                record_count=r.record_count,
                inline_witness=r.inline_witness,
                witness_ref=r.witness_ref,
                findings=r.findings,
                limits=r.limits,
                audit=r.audit,
                tombstone_reason=r.tombstone_reason,
                error_code=r.error_code,
                error_message=r.error_message,
            )
            for k, r in res.item_ledger.items()
        }
        return _InternalResult(
            dataset=res.dataset,
            source_id=res.source_id,
            mode="extraction",
            outcome=res.outcome,
            attempt_id=res.attempt_id,
            root_attempt_id=res.root_attempt_id,
            records=remapped_recs,
            snapshot_records=list(remapped_ledger.values()) or remapped_recs,
            audits=res.audits,
            source_version=res.source_version,
            cursor=res.cursor,
            item_ledger=remapped_ledger,
            http_requests=res.http_requests,
            bytes_fetched=res.bytes_fetched,
            bytes_written=res.bytes_written,
            source_logical_bytes=res.source_logical_bytes,
            skipped_unchanged=res.skipped_unchanged,
            reused_from_custody=res.reused_from_custody,
        )

    def _run_spicy_reader(
        self,
        spec: SpicyReaderSpec,
        attempt_id: str,
        root_attempt_id: str,
        prior_state: dict[str, Any] | None,
        seq: int,
    ) -> _InternalResult:
        limits = self._effective_limits(spec.limits)
        observed_at = self.now_fn()
        reader = spec.reader_factory()
        outcome, rows, meta, cursor, ver, findings = consume_spicy_reader(
            reader, source_id=spec.source_id, request_scope=spec.request_scope, limits=limits
        )
        stream_bytes = canonical_json_bytes(rows)
        stream_sha = sha256_hex(stream_bytes)

        prior_ver = (
            SourceVersion.from_dict(prior_state["source_version"])
            if prior_state and prior_state.get("source_version")
            else None
        )
        prior_items = self._load_prior_items(prior_state)
        if (
            prior_state is not None
            and prior_state.get("last_outcome") == outcome
            and outcome in ("retained", "empty")
            and prior_ver is not None
            and prior_ver.content_sha256 == stream_sha
            and (ver.version_id is None or prior_ver.version_id == ver.version_id)
        ):
            return self._unchanged_from_prior(
                source_id=spec.source_id,
                mode="stream",
                attempt_id=attempt_id,
                prior_state=prior_state,
                http_requests=0,
                skipped_unchanged=len(rows) or 1,
            )

        scope = meta["request_scope"]
        bytes_written = 0
        logical_bytes = len(stream_bytes)
        batch_ref, wrote_b = self.custody.store_bytes(stream_bytes, media_type="application/json") if rows else (None, 0)
        bytes_written += wrote_b

        updated_ledger: dict[str, RetainedAcquisitionRecord] = dict(prior_items)
        emitted: list[RetainedAcquisitionRecord] = []
        seen_keys: set[str] = set()
        skipped = 0

        for idx, row in enumerate(rows):
            ik = str(row.get(spec.id_field) or row.get("id") or f"row-{idx}")
            seen_keys.add(ik)
            row_bytes = canonical_json_bytes(row)
            row_sha = sha256_hex(row_bytes)
            prev = prior_items.get(ik)
            if prev is not None and prev.outcome == "retained" and prev.sha256 == row_sha:
                skipped += 1
                continue
            item_root = prev.root_attempt_id if prev is not None else root_attempt_id
            inline_w, w_ref, wrote_w = self.custody.store_witness(row)
            bytes_written += wrote_w
            rec = RetainedAcquisitionRecord(
                record_id=_record_id(spec.source_id, attempt_id, ik, row_sha),
                attempt_id=attempt_id,
                root_attempt_id=item_root,
                dataset=self.dataset,
                source_id=spec.source_id,
                acquisition_mode="stream",
                request_scope=scope,
                outcome="retained" if outcome != "failed" else "failed",
                item_key=ik,
                source_version=SourceVersion(
                    source_id=spec.source_id,
                    version_id=str(row.get(spec.version_field)) if row.get(spec.version_field) is not None else ver.version_id or row_sha[:12],
                    content_sha256=row_sha,
                    etag=ver.etag,
                    parser_version=ver.parser_version,
                ),
                locator=Locator(kind="api_item", uri=scope),
                observed_at=observed_at,
                sha256=row_sha,
                byte_size=len(row_bytes),
                content_ref=batch_ref,
                record_count=1,
                inline_witness=inline_w,
                witness_ref=w_ref,
                findings=findings if idx == 0 else (),
                limits=limits.with_truncated(meta["truncated"]),
            )
            updated_ledger[ik] = rec
            emitted.append(rec)

        if outcome == "retained" and spec.tombstone_missing_on_complete:
            for ik, prev in prior_items.items():
                if ik not in seen_keys and prev.outcome == "retained":
                    tomb = RetainedAcquisitionRecord(
                        record_id=_record_id(spec.source_id, attempt_id, "deleted", ik),
                        attempt_id=attempt_id,
                        root_attempt_id=prev.root_attempt_id,
                        dataset=self.dataset,
                        source_id=spec.source_id,
                        acquisition_mode="stream",
                        request_scope=scope,
                        outcome="deleted",
                        item_key=ik,
                        source_version=prev.source_version,
                        locator=prev.locator,
                        observed_at=observed_at,
                        sha256=prev.sha256,
                        byte_size=prev.byte_size,
                        content_ref=prev.content_ref,
                        tombstone_reason="absent_from_complete_reader_stream",
                    )
                    updated_ledger[ik] = tomb
                    emitted.append(tomb)

        stream_ver = SourceVersion(
            source_id=ver.source_id,
            version_id=ver.version_id or stream_sha[:16],
            content_sha256=stream_sha,
            etag=ver.etag,
            last_modified=ver.last_modified,
            published_at=ver.published_at,
            rendition=ver.rendition or "stream",
            parser_version=ver.parser_version,
        )
        summary_rec = RetainedAcquisitionRecord(
            record_id=_record_id(spec.source_id, attempt_id, outcome),
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            dataset=self.dataset,
            source_id=spec.source_id,
            acquisition_mode="stream",
            request_scope=scope,
            outcome=outcome,
            item_key=f"__run__:{spec.source_id}",
            source_version=stream_ver,
            locator=Locator(kind="url", uri=scope),
            observed_at=observed_at,
            sha256=stream_sha,
            byte_size=logical_bytes,
            content_ref=batch_ref,
            record_count=len(rows),
            findings=findings,
            limits=limits.with_truncated(meta["truncated"]),
            tombstone_reason="reader_deleted" if outcome == "deleted" else None,
            error_code="READER-INCOMPLETE" if outcome == "incomplete" else ("READER-FAILED" if outcome in ("failed", "unavailable") else None),
            error_message=findings[0].message if findings else None,
        )
        if not emitted or outcome != "retained":
            emitted = [summary_rec, *emitted]
        snapshot = list(updated_ledger.values()) or [summary_rec]
        return _InternalResult(
            dataset=self.dataset,
            source_id=spec.source_id,
            mode="stream",
            outcome=outcome,
            attempt_id=attempt_id,
            root_attempt_id=root_attempt_id,
            records=emitted,
            snapshot_records=snapshot,
            audits=[],
            source_version=stream_ver,
            cursor=cursor,
            item_ledger=updated_ledger,
            http_requests=0,
            bytes_fetched=logical_bytes,
            bytes_written=bytes_written,
            source_logical_bytes=logical_bytes,
            skipped_unchanged=skipped,
        )


def _advance_api_cursor(
    spec: PagedApiSourceSpec,
    payload: Mapping[str, Any],
    offset_val: int,
    page_num: int,
    received_count: int,
) -> tuple[Any, str | None, int, int, bool]:
    next_url = payload.get(spec.next_url_field) if spec.next_url_field else None
    next_cur = payload.get(spec.next_cursor_field) if spec.next_cursor_field else None
    if spec.cursor_kind in ("cursor", "token", "date"):
        has_more = next_cur is not None or next_url is not None
        return next_cur, str(next_url) if next_url else None, offset_val, page_num + 1, has_more
    if spec.cursor_kind == "url":
        return None, str(next_url) if next_url else None, offset_val, page_num + 1, next_url is not None
    if spec.cursor_kind == "offset":
        new_offset = offset_val + received_count
        has_more = bool(payload.get("has_more")) if "has_more" in payload else (received_count >= spec.page_size and received_count > 0)
        return None, None, new_offset, page_num + 1, has_more
    # page
    has_more = bool(payload.get("has_more")) if "has_more" in payload else (received_count >= spec.page_size and received_count > 0)
    return None, None, offset_val, page_num + 1, has_more


@dataclass
class _InternalResult:
    dataset: str
    source_id: str
    mode: str
    outcome: str
    attempt_id: str
    root_attempt_id: str
    records: list[RetainedAcquisitionRecord]
    snapshot_records: list[RetainedAcquisitionRecord]
    audits: list[VisualReviewAudit]
    source_version: SourceVersion
    cursor: CursorState
    item_ledger: dict[str, RetainedAcquisitionRecord]
    page_etags: dict[str, str] | None = None
    page_next: dict[str, dict[str, Any]] | None = None
    http_requests: int = 0
    range_requests: int = 0
    bytes_fetched: int = 0
    bytes_written: int = 0
    source_logical_bytes: int = 0
    skipped_unchanged: int = 0
    reused_from_custody: int = 0
    scratch_bytes: int = 0


__all__ = [
    "AcquisitionRunResult",
    "AcquisitionRunner",
]
