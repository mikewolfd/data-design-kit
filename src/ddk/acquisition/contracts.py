"""Declarative source contracts, retained acquisition records, locators, and workload budgets."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Any

INLINE_WITNESS_MAX_BYTES = 65536
MAX_IO_AMPLIFICATION = 2.5

ACQUISITION_MODES: tuple[str, ...] = (
    "bulk",
    "paged_api",
    "versioned_document",
    "extraction",
    "stream",
)

ACQUISITION_OUTCOMES: tuple[str, ...] = (
    "retained",
    "unchanged",
    "empty",
    "incomplete",
    "unavailable",
    "deleted",
    "failed",
)

VALID_LOCATOR_KINDS: tuple[str, ...] = (
    "url",
    "byte_range",
    "text_span",
    "xml_xpath",
    "pdf_page",
    "archive_member",
    "api_item",
)

VALID_CURSOR_KINDS: tuple[str, ...] = (
    "none",
    "cursor",
    "token",
    "offset",
    "page",
    "url",
    "date",
)


def canonical_json_bytes(value: Any) -> bytes:
    """Serialize *value* into deterministic UTF-8 canonical JSON bytes."""
    return (
        json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    ).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    """Return lowercase hexadecimal SHA-256 digest of *data*."""
    return sha256(data).hexdigest()


@dataclass(frozen=True)
class SourceVersion:
    """Identity describing a specific upstream version or rendition of a source resource."""

    source_id: str
    version_id: str | None = None
    content_sha256: str | None = None
    etag: str | None = None
    last_modified: str | None = None
    published_at: str | None = None
    rendition: str | None = None
    parser_version: str | None = None

    def matches_remote(
        self,
        *,
        etag: str | None = None,
        last_modified: str | None = None,
        version_id: str | None = None,
        content_sha256: str | None = None,
    ) -> bool:
        """Return True if remote validators match this version cleanly."""
        if content_sha256 is not None and self.content_sha256 is not None:
            return content_sha256 == self.content_sha256
        if version_id is not None and self.version_id is not None:
            if etag is not None and self.etag is not None:
                return version_id == self.version_id and etag == self.etag
            return version_id == self.version_id
        if etag is not None and self.etag is not None:
            return etag == self.etag
        if last_modified is not None and self.last_modified is not None:
            return last_modified == self.last_modified
        return False

    def to_dict(self) -> dict[str, Any]:
        """Serialize version identity into a plain JSON-ready dictionary."""
        return {
            "source_id": self.source_id,
            "version_id": self.version_id,
            "content_sha256": self.content_sha256,
            "etag": self.etag,
            "last_modified": self.last_modified,
            "published_at": self.published_at,
            "rendition": self.rendition,
            "parser_version": self.parser_version,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> SourceVersion:
        """Deserialize a SourceVersion dictionary."""
        return cls(
            source_id=str(data["source_id"]),
            version_id=data.get("version_id"),
            content_sha256=data.get("content_sha256"),
            etag=data.get("etag"),
            last_modified=data.get("last_modified"),
            published_at=data.get("published_at"),
            rendition=data.get("rendition"),
            parser_version=data.get("parser_version"),
        )


@dataclass(frozen=True)
class Locator:
    """Explicit source locator distinguishing raw byte ranges from text/structural spans."""

    kind: str
    uri: str
    byte_offset: int | None = None
    byte_length: int | None = None
    char_offset: int | None = None
    char_length: int | None = None
    encoding: str | None = None
    source_xpath: str | None = None
    page_number: int | None = None
    bbox: tuple[float, float, float, float] | None = None
    member_name: str | None = None

    def __post_init__(self) -> None:
        if self.kind not in VALID_LOCATOR_KINDS:
            raise ValueError(f"Unsupported locator kind: {self.kind!r}")
        if not self.uri:
            raise ValueError("Locator.uri must be non-empty")
        if self.kind == "byte_range":
            if self.char_offset is not None or self.char_length is not None:
                raise ValueError("byte_range locator cannot hold decoded char offsets")
            if self.byte_offset is None or self.byte_offset < 0:
                raise ValueError("byte_range locator requires non-negative byte_offset")
            if self.byte_length is not None and self.byte_length < 0:
                raise ValueError("byte_range locator requires non-negative byte_length")
        elif self.kind == "text_span":
            if self.byte_offset is not None or self.byte_length is not None:
                raise ValueError("text_span locator cannot mix raw byte offsets with char offsets")
            if self.char_offset is None or self.char_offset < 0:
                raise ValueError("text_span locator requires non-negative char_offset")
            if self.char_length is not None and self.char_length < 0:
                raise ValueError("text_span locator requires non-negative char_length")
        elif self.kind == "xml_xpath" and not self.source_xpath:
            raise ValueError("xml_xpath locator requires source_xpath")
        elif self.kind == "pdf_page":
            if self.page_number is None or self.page_number < 1:
                raise ValueError("pdf_page locator requires 1-based page_number")
        elif self.kind == "archive_member" and not self.member_name:
            raise ValueError("archive_member locator requires member_name")

    def to_dict(self) -> dict[str, Any]:
        """Serialize locator to a JSON-compatible dictionary."""
        return {
            "kind": self.kind,
            "uri": self.uri,
            "byte_offset": self.byte_offset,
            "byte_length": self.byte_length,
            "char_offset": self.char_offset,
            "char_length": self.char_length,
            "encoding": self.encoding,
            "source_xpath": self.source_xpath,
            "page_number": self.page_number,
            "bbox": list(self.bbox) if self.bbox is not None else None,
            "member_name": self.member_name,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Locator:
        """Deserialize a Locator dictionary."""
        bbox = data.get("bbox")
        return cls(
            kind=str(data["kind"]),
            uri=str(data["uri"]),
            byte_offset=data.get("byte_offset"),
            byte_length=data.get("byte_length"),
            char_offset=data.get("char_offset"),
            char_length=data.get("char_length"),
            encoding=data.get("encoding"),
            source_xpath=data.get("source_xpath"),
            page_number=data.get("page_number"),
            bbox=tuple(float(v) for v in bbox) if bbox is not None else None,
            member_name=data.get("member_name"),
        )


@dataclass(frozen=True)
class Finding:
    """Bounded validation, quality, or inspection finding emitted during acquisition."""

    code: str
    severity: str
    message: str
    locator: Locator | None = None
    count: int = 1

    def to_dict(self) -> dict[str, Any]:
        """Serialize finding into a plain dictionary."""
        return {
            "code": self.code,
            "severity": self.severity,
            "message": self.message,
            "locator": self.locator.to_dict() if self.locator is not None else None,
            "count": self.count,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Finding:
        """Deserialize a Finding dictionary."""
        loc = data.get("locator")
        return cls(
            code=str(data["code"]),
            severity=str(data["severity"]),
            message=str(data["message"]),
            locator=Locator.from_dict(loc) if isinstance(loc, Mapping) else None,
            count=int(data.get("count", 1)),
        )


@dataclass(frozen=True)
class BoundedLimits:
    """Explicit acquisition resource limits and observed truncation flag."""

    max_bytes: int | None = None
    max_requests: int | None = None
    max_pages: int | None = None
    max_records: int | None = None
    max_members: int | None = None
    max_depth: int | None = None
    timeout_seconds: float | None = None
    truncated: bool = False

    def with_truncated(self, truncated: bool = True) -> BoundedLimits:
        """Return a copy of limits with updated *truncated* indicator."""
        return BoundedLimits(
            max_bytes=self.max_bytes,
            max_requests=self.max_requests,
            max_pages=self.max_pages,
            max_records=self.max_records,
            max_members=self.max_members,
            max_depth=self.max_depth,
            timeout_seconds=self.timeout_seconds,
            truncated=truncated,
        )

    def to_dict(self) -> dict[str, Any]:
        """Serialize bounded limits into a JSON dictionary."""
        return {
            "max_bytes": self.max_bytes,
            "max_requests": self.max_requests,
            "max_pages": self.max_pages,
            "max_records": self.max_records,
            "max_members": self.max_members,
            "max_depth": self.max_depth,
            "timeout_seconds": self.timeout_seconds,
            "truncated": self.truncated,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> BoundedLimits:
        """Deserialize a BoundedLimits dictionary."""
        return cls(
            max_bytes=data.get("max_bytes"),
            max_requests=data.get("max_requests"),
            max_pages=data.get("max_pages"),
            max_records=data.get("max_records"),
            max_members=data.get("max_members"),
            max_depth=data.get("max_depth"),
            timeout_seconds=data.get("timeout_seconds"),
            truncated=bool(data.get("truncated", False)),
        )


@dataclass(frozen=True)
class VisualReviewAudit:
    """Bounded audit record for PDF/XML/document inspection preserving source identity and limits."""

    audit_id: str
    attempt_id: str
    root_attempt_id: str
    source_id: str
    source_sha256: str
    locator: Locator
    rendition: str
    extraction_method: str
    findings: tuple[Finding, ...] = ()
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    pages_reviewed: tuple[int, ...] = ()
    text_sha256: str | None = None
    text_byte_size: int | None = None
    reviewed_at: str | None = None
    truncated: bool = False

    def to_dict(self) -> dict[str, Any]:
        """Serialize audit record into a plain JSON-ready dictionary."""
        return {
            "audit_id": self.audit_id,
            "attempt_id": self.attempt_id,
            "root_attempt_id": self.root_attempt_id,
            "source_id": self.source_id,
            "source_sha256": self.source_sha256,
            "locator": self.locator.to_dict(),
            "rendition": self.rendition,
            "extraction_method": self.extraction_method,
            "findings": [f.to_dict() for f in self.findings],
            "limits": self.limits.to_dict(),
            "pages_reviewed": list(self.pages_reviewed),
            "text_sha256": self.text_sha256,
            "text_byte_size": self.text_byte_size,
            "reviewed_at": self.reviewed_at,
            "truncated": self.truncated,
        }


@dataclass(frozen=True)
class ContentObjectRef:
    """Reference to an immutable content-addressed object stored in custody."""

    sha256: str
    byte_size: int
    object_key: str
    media_type: str | None = None
    externalized: bool = False

    def to_dict(self) -> dict[str, Any]:
        """Serialize content object reference."""
        return {
            "sha256": self.sha256,
            "byte_size": self.byte_size,
            "object_key": self.object_key,
            "media_type": self.media_type,
            "externalized": self.externalized,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> ContentObjectRef:
        """Deserialize a ContentObjectRef dictionary."""
        return cls(
            sha256=str(data["sha256"]),
            byte_size=int(data["byte_size"]),
            object_key=str(data["object_key"]),
            media_type=data.get("media_type"),
            externalized=bool(data.get("externalized", False)),
        )


@dataclass(frozen=True)
class CursorState:
    """Resumable pagination or byte-stream checkpoint cursor."""

    cursor_kind: str = "none"
    token: str | None = None
    offset: int | None = None
    page_number: int | None = None
    next_url: str | None = None
    watermark: str | None = None
    etag: str | None = None
    last_modified: str | None = None
    exhausted: bool = False
    completed_pages: tuple[int, ...] = ()
    partial_bytes: int = 0
    partial_sha256: str | None = None

    def __post_init__(self) -> None:
        if self.cursor_kind not in VALID_CURSOR_KINDS:
            raise ValueError(f"Unsupported cursor kind: {self.cursor_kind!r}")

    def to_dict(self) -> dict[str, Any]:
        """Serialize cursor state."""
        return {
            "cursor_kind": self.cursor_kind,
            "token": self.token,
            "offset": self.offset,
            "page_number": self.page_number,
            "next_url": self.next_url,
            "watermark": self.watermark,
            "etag": self.etag,
            "last_modified": self.last_modified,
            "exhausted": self.exhausted,
            "completed_pages": list(self.completed_pages),
            "partial_bytes": self.partial_bytes,
            "partial_sha256": self.partial_sha256,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> CursorState:
        """Deserialize cursor state dictionary."""
        return cls(
            cursor_kind=str(data.get("cursor_kind", "none")),
            token=data.get("token"),
            offset=data.get("offset"),
            page_number=data.get("page_number"),
            next_url=data.get("next_url"),
            watermark=data.get("watermark"),
            etag=data.get("etag"),
            last_modified=data.get("last_modified"),
            exhausted=bool(data.get("exhausted", False)),
            completed_pages=tuple(int(p) for p in data.get("completed_pages", ())),
            partial_bytes=int(data.get("partial_bytes", 0)),
            partial_sha256=data.get("partial_sha256"),
        )


@dataclass(frozen=True)
class WorkloadMetrics:
    """Measured I/O, request, and custody-reuse telemetry for a single run."""

    bytes_fetched: int = 0
    bytes_written: int = 0
    source_logical_bytes: int = 0
    http_requests: int = 0
    range_requests: int = 0
    skipped_unchanged: int = 0
    reused_from_custody: int = 0
    scratch_bytes: int = 0

    @property
    def io_amplification(self) -> float:
        """Compute written-bytes to logical-source-bytes ratio."""
        if self.bytes_written == 0:
            return 0.0
        if self.source_logical_bytes <= 0:
            return float("inf")
        return self.bytes_written / float(self.source_logical_bytes)

    def check_budget(
        self,
        *,
        max_amplification: float = MAX_IO_AMPLIFICATION,
        require_zero_write_on_unchanged: bool = False,
    ) -> list[str]:
        """Return budget violation descriptions if measured I/O exceeds limits."""
        violations: list[str] = []
        if require_zero_write_on_unchanged and (self.bytes_written > 0 or self.scratch_bytes > 0):
            violations.append(
                f"Unchanged refresh wrote {self.bytes_written} bytes and "
                f"{self.scratch_bytes} scratch bytes; expected 0"
            )
        if self.bytes_written > 0 and self.io_amplification > max_amplification:
            violations.append(
                f"I/O amplification {self.io_amplification:.3f} exceeds limit {max_amplification:.3f}"
            )
        return violations

    def to_dict(self) -> dict[str, Any]:
        """Serialize workload metrics dictionary."""
        return {
            "bytes_fetched": self.bytes_fetched,
            "bytes_written": self.bytes_written,
            "source_logical_bytes": self.source_logical_bytes,
            "http_requests": self.http_requests,
            "range_requests": self.range_requests,
            "skipped_unchanged": self.skipped_unchanged,
            "reused_from_custody": self.reused_from_custody,
            "scratch_bytes": self.scratch_bytes,
            "io_amplification": round(self.io_amplification, 6)
            if self.io_amplification != float("inf")
            else "inf",
        }


@dataclass(frozen=True)
class RetainedAcquisitionRecord:
    """Canonical retained acquisition record emitted to custody and DocSpec declared inputs."""

    record_id: str
    attempt_id: str
    root_attempt_id: str
    dataset: str
    source_id: str
    acquisition_mode: str
    request_scope: str
    outcome: str
    source_version: SourceVersion
    locator: Locator
    observed_at: str
    item_key: str | None = None
    sha256: str | None = None
    byte_size: int | None = None
    content_ref: ContentObjectRef | None = None
    record_count: int = 0
    inline_witness: Any = None
    witness_ref: ContentObjectRef | None = None
    findings: tuple[Finding, ...] = ()
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    audit: VisualReviewAudit | None = None
    tombstone_reason: str | None = None
    error_code: str | None = None
    error_message: str | None = None

    def __post_init__(self) -> None:
        if self.acquisition_mode not in ACQUISITION_MODES:
            raise ValueError(f"Unsupported acquisition mode: {self.acquisition_mode!r}")
        if self.outcome not in ACQUISITION_OUTCOMES:
            raise ValueError(f"Unsupported acquisition outcome: {self.outcome!r}")
        if self.outcome == "deleted" and not self.tombstone_reason:
            raise ValueError("deleted acquisition outcome requires explicit tombstone_reason")
        if self.inline_witness is not None:
            witness_bytes = len(canonical_json_bytes(self.inline_witness))
            if witness_bytes > INLINE_WITNESS_MAX_BYTES:
                raise ValueError(
                    f"inline_witness ({witness_bytes} bytes) exceeds {INLINE_WITNESS_MAX_BYTES} byte cap; "
                    "externalize via witness_ref"
                )

    def to_dict(self) -> dict[str, Any]:
        """Serialize retained record to a plain JSON-serializable dict."""
        return {
            "record_id": self.record_id,
            "attempt_id": self.attempt_id,
            "root_attempt_id": self.root_attempt_id,
            "dataset": self.dataset,
            "source_id": self.source_id,
            "acquisition_mode": self.acquisition_mode,
            "request_scope": self.request_scope,
            "outcome": self.outcome,
            "item_key": self.item_key,
            "source_version": self.source_version.to_dict(),
            "locator": self.locator.to_dict(),
            "observed_at": self.observed_at,
            "sha256": self.sha256,
            "byte_size": self.byte_size,
            "content_ref": self.content_ref.to_dict() if self.content_ref is not None else None,
            "record_count": self.record_count,
            "inline_witness": self.inline_witness,
            "witness_ref": self.witness_ref.to_dict() if self.witness_ref is not None else None,
            "findings": [f.to_dict() for f in self.findings],
            "limits": self.limits.to_dict(),
            "audit": self.audit.to_dict() if self.audit is not None else None,
            "tombstone_reason": self.tombstone_reason,
            "error_code": self.error_code,
            "error_message": self.error_message,
        }


@dataclass(frozen=True)
class BulkSourceSpec:
    """Declarative specification for immutable bulk drops (ZIP, TAR, Parquet, XML)."""

    source_id: str
    url: str
    archive_format: str = "auto"
    keep_members: tuple[str, ...] | None = None
    allow_range_resume: bool = True
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    request_scope: str | None = None
    parser_version: str = "ddk.acq.bulk/1"
    headers: Mapping[str, str] = field(default_factory=dict)

    @property
    def mode(self) -> str:
        """Return canonical acquisition mode name."""
        return "bulk"


@dataclass(frozen=True)
class PagedApiSourceSpec:
    """Declarative specification for mutable paged APIs supporting watermarks and resumption."""

    source_id: str
    base_url: str
    cursor_kind: str = "cursor"
    page_param: str = "cursor"
    limit_param: str = "limit"
    page_size: int = 100
    start_page: int = 1
    records_field: str = "items"
    next_cursor_field: str = "next_cursor"
    next_url_field: str = "next_url"
    watermark_field: str | None = None
    id_field: str = "id"
    version_field: str | None = None
    tombstone_missing_on_complete: bool = True
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    request_scope: str | None = None
    parser_version: str = "ddk.acq.paged/1"
    headers: Mapping[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.cursor_kind not in ("cursor", "token", "offset", "page", "url", "date"):
            raise ValueError(f"Unsupported API pagination cursor_kind: {self.cursor_kind!r}")

    @property
    def mode(self) -> str:
        """Return canonical acquisition mode name."""
        return "paged_api"


@dataclass(frozen=True)
class DocumentTarget:
    """Declarative target document or rendition to acquire and optionally inspect."""

    target_id: str
    url: str
    rendition: str = "raw"
    doc_kind: str = "auto"
    xpath_queries: tuple[str, ...] = ()
    pages: tuple[int, ...] | None = None
    extractor: Callable[[bytes, tuple[int, ...] | None], dict[str, Any]] | None = None


@dataclass(frozen=True)
class VersionedDocumentSpec:
    """Declarative specification for dated/versioned document collections or manifests."""

    source_id: str
    targets: tuple[DocumentTarget, ...] = ()
    manifest_url: str | None = None
    id_field: str = "id"
    version_field: str = "version_id"
    url_field: str = "url"
    rendition_field: str = "rendition"
    published_at_field: str = "published_at"
    tombstone_missing_on_complete: bool = True
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    request_scope: str | None = None
    parser_version: str = "ddk.acq.versioned/1"
    headers: Mapping[str, str] = field(default_factory=dict)

    @property
    def mode(self) -> str:
        """Return canonical acquisition mode name."""
        return "versioned_document"


@dataclass(frozen=True)
class ExtractionSpec:
    """Declarative specification for selected PDF/XML acquisition + visual-review audits."""

    source_id: str
    targets: tuple[DocumentTarget, ...]
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    request_scope: str | None = None
    parser_version: str = "ddk.acq.extract/1"
    headers: Mapping[str, str] = field(default_factory=dict)

    @property
    def mode(self) -> str:
        """Return canonical acquisition mode name."""
        return "extraction"


@dataclass(frozen=True)
class SpicyReaderSpec:
    """Declarative specification adapting any maintained spicy-docs Reader stream."""

    source_id: str
    reader_factory: Callable[[], Any]
    id_field: str = "key"
    version_field: str = "version_id"
    limits: BoundedLimits = field(default_factory=BoundedLimits)
    request_scope: str | None = None
    tombstone_missing_on_complete: bool = True

    @property
    def mode(self) -> str:
        """Return canonical acquisition mode name."""
        return "stream"


SourceSpec = (
    BulkSourceSpec
    | PagedApiSourceSpec
    | VersionedDocumentSpec
    | ExtractionSpec
    | SpicyReaderSpec
)


__all__ = [
    "ACQUISITION_MODES",
    "ACQUISITION_OUTCOMES",
    "INLINE_WITNESS_MAX_BYTES",
    "MAX_IO_AMPLIFICATION",
    "VALID_CURSOR_KINDS",
    "VALID_LOCATOR_KINDS",
    "BoundedLimits",
    "BulkSourceSpec",
    "ContentObjectRef",
    "CursorState",
    "DocumentTarget",
    "ExtractionSpec",
    "Finding",
    "Locator",
    "PagedApiSourceSpec",
    "RetainedAcquisitionRecord",
    "SourceSpec",
    "SourceVersion",
    "SpicyReaderSpec",
    "VersionedDocumentSpec",
    "VisualReviewAudit",
    "WorkloadMetrics",
    "canonical_json_bytes",
    "sha256_hex",
]
