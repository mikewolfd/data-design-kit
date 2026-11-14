"""Maintained spicy-docs adapters and bounded stdlib/PyArrow readers for bulk, PDF, XML, and streams."""

from __future__ import annotations

import gzip
import importlib
import tarfile
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, is_dataclass
from io import BytesIO
from typing import Any
from xml.parsers import expat

from .contracts import (
    BoundedLimits,
    CursorState,
    Finding,
    Locator,
    SourceVersion,
    VisualReviewAudit,
    canonical_json_bytes,
    sha256_hex,
)

_LOCATOR_KIND_MAP = {
    "raw_bytes": "byte_range",
    "decoded_text": "text_span",
    "xml_xpath": "xml_xpath",
    "pdf_page": "pdf_page",
    "archive_member": "archive_member",
    "api_item": "api_item",
    "url": "url",
}


def _optional_module(name: str) -> Any | None:
    try:
        return importlib.import_module(name)
    except ModuleNotFoundError as exc:
        if exc.name and exc.name.split(".")[0] == name.split(".")[0]:
            return None
        raise


def spicy_docs_capabilities() -> dict[str, bool]:
    """Report dynamically detected maintained spicy-docs acquisition/reading modules."""
    modules = {
        "sources_base": "spicy_docs.sources.base",
        "zip_archive": "spicy_docs.reading.zip_archive",
        "tar_archive": "spicy_docs.reading.tar_archive",
        "parquet_footer": "spicy_docs.reading.parquet_footer",
        "xml_observations": "spicy_docs.reading.xml_observations",
        "pdf_bytes": "spicy_docs.reading.pdf_bytes",
        "bounded_audit": "spicy_docs.reading.bounded_audit",
    }
    return {key: _optional_module(mod_name) is not None for key, mod_name in modules.items()}


def _strip_sha_prefix(value: str | None) -> str | None:
    if not value:
        return None
    return value.removeprefix("sha256:")


def _translate_spicy_locator(loc: Any, fallback_uri: str) -> Locator:
    if isinstance(loc, Locator):
        return loc
    if loc is None:
        return Locator(kind="url", uri=fallback_uri)
    raw_kind = getattr(loc, "locator_kind", None) or (
        loc.get("locator_kind") if isinstance(loc, Mapping) else "url"
    )
    kind = _LOCATOR_KIND_MAP.get(str(raw_kind), "url")
    uri = getattr(loc, "uri", None) or (loc.get("uri") if isinstance(loc, Mapping) else None) or fallback_uri
    byte_off = getattr(loc, "byte_offset", None) if not isinstance(loc, Mapping) else loc.get("byte_offset")
    byte_len = getattr(loc, "byte_length", None) if not isinstance(loc, Mapping) else loc.get("byte_length")
    char_off = getattr(loc, "char_offset", None) if not isinstance(loc, Mapping) else loc.get("char_offset")
    char_len = getattr(loc, "char_length", None) if not isinstance(loc, Mapping) else loc.get("char_length")
    if kind == "byte_range" and byte_off is None:
        byte_off = 0
    if kind == "text_span" and char_off is None:
        char_off = 0
    return Locator(
        kind=kind,
        uri=str(uri),
        byte_offset=byte_off,
        byte_length=byte_len,
        char_offset=char_off,
        char_length=char_len,
        encoding=getattr(loc, "encoding", None) if not isinstance(loc, Mapping) else loc.get("encoding"),
        source_xpath=getattr(loc, "source_xpath", None) if not isinstance(loc, Mapping) else loc.get("source_xpath"),
        page_number=getattr(loc, "page_number", None) if not isinstance(loc, Mapping) else loc.get("page_number"),
        bbox=getattr(loc, "bbox", None) if not isinstance(loc, Mapping) else loc.get("bbox"),
        member_name=getattr(loc, "member_name", None) if not isinstance(loc, Mapping) else loc.get("member_name"),
    )


def _translate_spicy_findings(raw_findings: Sequence[Any], fallback_uri: str) -> tuple[Finding, ...]:
    out: list[Finding] = []
    for item in raw_findings:
        if isinstance(item, Finding):
            out.append(item)
            continue
        loc_raw = getattr(item, "locator", None) if not isinstance(item, Mapping) else item.get("locator")
        loc = _translate_spicy_locator(loc_raw, fallback_uri) if loc_raw is not None else None
        out.append(
            Finding(
                code=str(getattr(item, "code", None) if not isinstance(item, Mapping) else item["code"]),
                severity=str(getattr(item, "severity", None) if not isinstance(item, Mapping) else item["severity"]),
                message=str(getattr(item, "message", None) if not isinstance(item, Mapping) else item["message"]),
                locator=loc,
                count=int(getattr(item, "count", 1) if not isinstance(item, Mapping) else item.get("count", 1)),
            )
        )
    return tuple(out)


def _translate_spicy_limits(raw_limits: Any, fallback: BoundedLimits) -> BoundedLimits:
    if raw_limits is None:
        return fallback
    if isinstance(raw_limits, BoundedLimits):
        return raw_limits
    getter = raw_limits.get if isinstance(raw_limits, Mapping) else lambda k, d=None: getattr(raw_limits, k, d)
    return BoundedLimits(
        max_bytes=getter("max_bytes"),
        max_requests=getter("max_requests"),
        max_pages=getter("max_pages"),
        max_records=getter("max_records"),
        max_members=getter("max_members"),
        max_depth=getter("max_depth"),
        timeout_seconds=getter("timeout_seconds"),
        truncated=bool(getter("truncated", False)),
    )


class ArchiveInspectionError(ValueError):
    """Raised on corrupt, truncated, or unsafe archive payloads."""


def _is_safe_member_name(name: str) -> bool:
    if not name or name.startswith("/") or "\\" in name or "\x00" in name:
        return False
    parts = [part for part in name.split("/") if part not in ("", ".")]
    return ".." not in parts and len(parts) > 0


def inspect_zip_artifact(
    data: bytes,
    *,
    uri: str,
    limits: BoundedLimits,
    keep: Sequence[str] | None = None,
) -> tuple[str, dict[str, Any], dict[str, bytes], tuple[Finding, ...]]:
    """Inspect a ZIP archive via spicy-docs zip_archive when available, or stdlib zipfile."""
    max_bytes = limits.max_bytes if limits.max_bytes is not None else (64 << 20)
    max_entries = limits.max_members if limits.max_members is not None else 4096
    max_entry_bytes = limits.max_bytes if limits.max_bytes is not None else (64 << 20)
    keep_set = set(keep) if keep is not None else None
    zip_mod = _optional_module("spicy_docs.reading.zip_archive")

    if len(data) > max_bytes:
        finding = Finding(
            code="ZIP-MAX-BYTES",
            severity="error",
            message=f"ZIP archive byte size {len(data)} exceeds limit {max_bytes}",
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return "failed", {"format": "zip", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)

    try:
        if data.startswith(b"PK\x05\x06"):
            with zipfile.ZipFile(BytesIO(data), mode="r") as empty_zf:
                if not empty_zf.infolist():
                    return (
                        "empty",
                        {
                            "format": "zip",
                            "archive_sha256": sha256_hex(data),
                            "members": [],
                            "reader": "spicy_docs.reading.zip_archive" if zip_mod is not None else "stdlib.zipfile",
                        },
                        {},
                        (),
                    )
        if zip_mod is not None:
            archive = zip_mod.open_archive(
                data,
                max_bytes=max_bytes,
                max_entries=max_entries,
                max_entry_bytes=max_entry_bytes,
                error_type=ArchiveInspectionError,
                label="zip archive",
            )
            infos = zip_mod.archive_members(
                archive, max_entries=max_entries, error_type=ArchiveInspectionError, label="zip archive"
            )
        else:
            archive = zipfile.ZipFile(BytesIO(data), mode="r")
            infos = archive.infolist()
            if len(infos) > max_entries:
                raise ArchiveInspectionError(f"ZIP archive exceeds max_members {max_entries}")
    except (zipfile.BadZipFile, ArchiveInspectionError, EOFError, OSError) as exc:
        msg = str(exc)
        outcome = "incomplete" if isinstance(exc, (EOFError, zipfile.BadZipFile)) and (
            "Bad magic number" not in msg or data.startswith(b"PK\x03\x04")
        ) else "failed"
        if isinstance(exc, zipfile.BadZipFile) and data.startswith(b"PK\x03\x04"):
            outcome = "incomplete"
        finding = Finding(
            code="ZIP-TRUNCATED" if outcome == "incomplete" else "ZIP-INVALID",
            severity="error",
            message=msg or "Corrupt or truncated ZIP archive",
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return outcome, {"format": "zip", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)

    members: list[dict[str, Any]] = []
    payloads: dict[str, bytes] = {}
    with archive:
        for info in infos:
            if info.is_dir():
                continue
            if not _is_safe_member_name(info.filename):
                finding = Finding(
                    code="ZIP-UNSAFE-PATH",
                    severity="error",
                    message=f"Unsafe ZIP member path: {info.filename!r}",
                    locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
                )
                return "failed", {"format": "zip", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)
            kept = keep_set is None or info.filename in keep_set
            try:
                if zip_mod is not None:
                    raw = zip_mod.read_member(
                        archive, info, max_bytes=max_entry_bytes, error_type=ArchiveInspectionError, label="zip archive"
                    )
                else:
                    if info.file_size > max_entry_bytes:
                        raise ArchiveInspectionError(f"ZIP member {info.filename} exceeds max_bytes")
                    raw = archive.read(info)
            except (zipfile.BadZipFile, EOFError, RuntimeError, ArchiveInspectionError) as exc:
                finding = Finding(
                    code="ZIP-MEMBER-INCOMPLETE",
                    severity="error",
                    message=str(exc),
                    locator=Locator(kind="archive_member", uri=uri, member_name=info.filename),
                )
                return "incomplete", {"format": "zip", "archive_sha256": sha256_hex(data), "members": members}, {}, (finding,)
            members.append({"name": info.filename, "byte_size": len(raw), "sha256": sha256_hex(raw), "kept": kept})
            if kept:
                payloads[info.filename] = raw

    if not members:
        return "empty", {"format": "zip", "archive_sha256": sha256_hex(data), "members": []}, {}, ()
    return (
        "retained",
        {
            "format": "zip",
            "archive_sha256": sha256_hex(data),
            "members": members,
            "reader": "spicy_docs.reading.zip_archive" if zip_mod is not None else "stdlib.zipfile",
        },
        payloads,
        (),
    )


def inspect_tar_artifact(
    data: bytes,
    *,
    uri: str,
    limits: BoundedLimits,
    compression: str = "auto",
    keep: Sequence[str] | None = None,
) -> tuple[str, dict[str, Any], dict[str, bytes], tuple[Finding, ...]]:
    """Inspect a TAR/TAR.GZ archive via spicy-docs tar_archive when available, or stdlib tarfile."""
    max_bytes = limits.max_bytes if limits.max_bytes is not None else (64 << 20)
    max_entries = limits.max_members if limits.max_members is not None else 4096
    keep_set = set(keep) if keep is not None else None
    keep_fn = (lambda name: name in keep_set) if keep_set is not None else None
    tar_mod = _optional_module("spicy_docs.reading.tar_archive")

    if tar_mod is not None:
        try:
            res = tar_mod.inspect_tar_archive(
                data,
                max_bytes=max_bytes,
                max_entries=max_entries,
                compression=compression,
                keep=keep_fn,
                collect_payloads=True,
            )
        except (tar_mod.TarArchiveError, tarfile.TarError, zlib.error, OSError, EOFError, ValueError) as exc:
            is_trunc = isinstance(exc, tar_mod.TarTruncatedError)
            code = "TAR-TRUNCATED" if is_trunc else "TAR-INVALID"
            outcome = "incomplete" if is_trunc else "failed"
            finding = Finding(
                code=code,
                severity="error",
                message=str(exc),
                locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
            )
            return outcome, {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)
        members = [
            {
                "name": m.name,
                "byte_size": m.byte_size,
                "sha256": _strip_sha_prefix(m.sha256),
                "kept": bool(m.kept),
            }
            for m in res["members"]
            if m.member_type == "file"
        ]
        payloads = dict(res.get("payloads") or {})
        outcome = "empty" if not members else "retained"
        return (
            outcome,
            {
                "format": f"tar:{res['compression']}",
                "archive_sha256": _strip_sha_prefix(str(res["archive_sha256"])),
                "members": members,
                "reader": "spicy_docs.reading.tar_archive",
            },
            payloads,
            (),
        )

    # Stdlib fallback when spicy-docs is absent
    is_gz = compression == "gzip" or (compression == "auto" and data[:2] == b"\x1f\x8b")
    try:
        raw_tar = gzip.decompress(data) if is_gz else data
    except (EOFError, gzip.BadGzipFile, OSError) as exc:
        finding = Finding(
            code="TAR-TRUNCATED",
            severity="error",
            message=str(exc),
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return "incomplete", {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)

    if len(raw_tar) < 1024 or len(raw_tar) % 512 != 0 or not raw_tar.endswith(b"\x00" * 1024):
        finding = Finding(
            code="TAR-TRUNCATED",
            severity="error",
            message="TAR stream truncated before terminal 1024-byte EOF marker",
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return "incomplete", {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)

    members_out: list[dict[str, Any]] = []
    payloads_out: dict[str, bytes] = {}
    try:
        with tarfile.open(fileobj=BytesIO(raw_tar), mode="r:") as tf:
            for member in tf.getmembers():
                if len(members_out) >= max_entries:
                    raise ArchiveInspectionError("TAR exceeds max_members limit")
                if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo():
                    finding = Finding(
                        code="TAR-UNSAFE-MEMBER",
                        severity="error",
                        message=f"Unsafe tar member type for {member.name!r}",
                        locator=Locator(kind="archive_member", uri=uri, member_name=member.name),
                    )
                    return "failed", {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)
                if not member.isfile():
                    continue
                if not _is_safe_member_name(member.name):
                    finding = Finding(
                        code="TAR-UNSAFE-PATH",
                        severity="error",
                        message=f"Unsafe tar member path {member.name!r}",
                        locator=Locator(kind="archive_member", uri=uri, member_name=member.name),
                    )
                    return "failed", {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)
                extracted = tf.extractfile(member)
                raw = extracted.read() if extracted is not None else b""
                kept = keep_set is None or member.name in keep_set
                members_out.append(
                    {"name": member.name, "byte_size": len(raw), "sha256": sha256_hex(raw), "kept": kept}
                )
                if kept:
                    payloads_out[member.name] = raw
    except (tarfile.TarError, EOFError, ArchiveInspectionError) as exc:
        outcome = "incomplete" if isinstance(exc, EOFError) else "failed"
        finding = Finding(
            code="TAR-TRUNCATED" if outcome == "incomplete" else "TAR-INVALID",
            severity="error",
            message=str(exc),
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return outcome, {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, (finding,)

    if not members_out:
        return "empty", {"format": "tar", "archive_sha256": sha256_hex(data), "members": []}, {}, ()
    return (
        "retained",
        {
            "format": "tar:gzip" if is_gz else "tar:none",
            "archive_sha256": sha256_hex(data),
            "members": members_out,
            "reader": "stdlib.tarfile",
        },
        payloads_out,
        (),
    )


def inspect_parquet_artifact(
    data: bytes,
    *,
    uri: str,
    limits: BoundedLimits,
) -> tuple[str, dict[str, Any], tuple[Finding, ...]]:
    """Inspect a Parquet file using header/footer magic and spicy-docs parquet_footer/PyArrow."""
    if len(data) < 12 or not data.startswith(b"PAR1") or not data.endswith(b"PAR1"):
        outcome = "incomplete" if data.startswith(b"PAR1") else "failed"
        finding = Finding(
            code="PARQUET-TRUNCATED" if outcome == "incomplete" else "PARQUET-INVALID",
            severity="error",
            message="Parquet payload missing leading or trailing PAR1 magic signature",
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return outcome, {"format": "parquet", "sha256": sha256_hex(data), "columns": [], "row_count": 0}, (finding,)

    if limits.max_bytes is not None and len(data) > limits.max_bytes:
        finding = Finding(
            code="PARQUET-MAX-BYTES",
            severity="error",
            message=f"Parquet size {len(data)} exceeds limit {limits.max_bytes}",
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return "failed", {"format": "parquet", "sha256": sha256_hex(data)}, (finding,)

    from pyarrow import ArrowException
    from pyarrow.parquet import ParquetFile

    footer_mod = _optional_module("spicy_docs.reading.parquet_footer")
    try:
        if footer_mod is not None:
            columns, row_count = footer_mod.parquet_footer(data)
            reader_name = "spicy_docs.reading.parquet_footer"
        else:
            meta = ParquetFile(BytesIO(data)).metadata
            columns = tuple(meta.schema.names)
            row_count = int(meta.num_rows)
            reader_name = "pyarrow.parquet"
    except (ArrowException, OSError, ValueError, EOFError) as exc:
        finding = Finding(
            code="PARQUET-CORRUPT",
            severity="error",
            message=str(exc),
            locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
        )
        return "incomplete", {"format": "parquet", "sha256": sha256_hex(data)}, (finding,)

    outcome = "empty" if row_count == 0 else "retained"
    return (
        outcome,
        {
            "format": "parquet",
            "sha256": sha256_hex(data),
            "columns": list(columns),
            "row_count": int(row_count),
            "reader": reader_name,
        },
        (),
    )


def inspect_xml_artifact(
    data: bytes,
    *,
    uri: str,
    source_id: str,
    attempt_id: str,
    root_attempt_id: str,
    limits: BoundedLimits,
    xpath_queries: Sequence[str] = (),
    rendition: str = "xml",
    reviewed_at: str | None = None,
) -> tuple[str, dict[str, Any], VisualReviewAudit, tuple[Finding, ...]]:
    """Inspect XML bytes with structure checks, XPath locator separation, and audit output."""
    max_bytes = limits.max_bytes if limits.max_bytes is not None else (64 << 20)
    max_depth = limits.max_depth if limits.max_depth is not None else 256
    max_elements = limits.max_records if limits.max_records is not None else 100_000
    audit_mod = _optional_module("spicy_docs.reading.bounded_audit")
    source_sha = sha256_hex(data)

    if audit_mod is not None:
        insp, sp_audit = audit_mod.inspect_xml_bytes(
            data,
            uri=uri,
            max_bytes=max_bytes,
            max_elements=max_elements,
            max_depth=max_depth,
            reviewed_at=reviewed_at,
        )
        outcome = str(insp.outcome)
        findings = _translate_spicy_findings(insp.findings, uri)
        out_limits = _translate_spicy_limits(insp.limits, limits)
        loc = _translate_spicy_locator(sp_audit.locator, uri)
        summary: dict[str, Any] = {
            "format": "xml",
            "root_tag": insp.root_tag,
            "element_count": insp.element_count,
            "max_depth_observed": insp.max_depth_observed,
            "decoded_char_count": insp.decoded_char_count,
            "sample_xpaths": list(insp.sample_xpaths),
            "reader": "spicy_docs.reading.bounded_audit",
        }
        text_sha = _strip_sha_prefix(sp_audit.text_sha256)
        extraction_method = sp_audit.extraction_method
        text_char_count = insp.decoded_char_count
        truncated = bool(sp_audit.truncated or out_limits.truncated)
    else:
        outcome, summary, findings, out_limits, loc, text_sha, text_char_count, truncated = _fallback_xml_inspect(
            data, uri=uri, max_bytes=max_bytes, max_depth=max_depth, max_elements=max_elements, base_limits=limits
        )
        extraction_method = "stdlib_expat"

    xpath_matches: list[dict[str, Any]] = []
    extra_findings = list(findings)
    if xpath_queries and outcome in ("retained", "empty"):
        try:
            root = ET.fromstring(data.decode("utf-8"))
            for xp in xpath_queries:
                elems = root.findall(xp)
                values = ["".join(e.itertext()).strip() for e in elems[:20]]
                xpath_matches.append(
                    {
                        "xpath": xp,
                        "count": len(elems),
                        "samples": values,
                        "locator": Locator(kind="xml_xpath", uri=uri, source_xpath=xp).to_dict(),
                    }
                )
        except (SyntaxError, KeyError, ValueError, UnicodeDecodeError, ET.ParseError, expat.ExpatError) as exc:
            extra_findings.append(
                Finding(
                    code="XML-XPATH-ERROR",
                    severity="warning",
                    message=f"XPath evaluation failed cleanly: {exc}",
                    locator=Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)),
                )
            )
    if xpath_matches:
        summary["xpath_matches"] = xpath_matches
    summary["text_locator"] = Locator(
        kind="text_span", uri=uri, char_offset=0, char_length=int(text_char_count), encoding="utf-8"
    ).to_dict()
    summary["byte_locator"] = Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)).to_dict()

    audit_id = sha256_hex(
        canonical_json_bytes({"attempt_id": attempt_id, "source_id": source_id, "sha256": source_sha, "uri": uri})
    )
    audit = VisualReviewAudit(
        audit_id=audit_id,
        attempt_id=attempt_id,
        root_attempt_id=root_attempt_id,
        source_id=source_id,
        source_sha256=source_sha,
        locator=loc,
        rendition=rendition,
        extraction_method=extraction_method,
        findings=tuple(extra_findings),
        limits=out_limits,
        pages_reviewed=(),
        text_sha256=text_sha,
        text_byte_size=int(text_char_count),
        reviewed_at=reviewed_at,
        truncated=truncated,
    )
    return outcome, summary, audit, tuple(extra_findings)


def _fallback_xml_inspect(
    data: bytes,
    *,
    uri: str,
    max_bytes: int,
    max_depth: int,
    max_elements: int,
    base_limits: BoundedLimits,
) -> tuple[str, dict[str, Any], tuple[Finding, ...], BoundedLimits, Locator, str | None, int, bool]:
    byte_loc = Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data))
    if not data.strip():
        return (
            "empty",
            {"format": "xml", "root_tag": None, "element_count": 0, "reader": "stdlib.expat"},
            (Finding(code="XML-EMPTY", severity="warning", message="XML payload is empty", locator=byte_loc),),
            base_limits,
            byte_loc,
            None,
            0,
            False,
        )
    if len(data) > max_bytes:
        return (
            "failed",
            {"format": "xml", "root_tag": None, "element_count": 0, "reader": "stdlib.expat"},
            (Finding(code="XML-MAX-BYTES", severity="error", message="XML exceeds max_bytes", locator=byte_loc),),
            base_limits.with_truncated(True),
            byte_loc,
            None,
            0,
            True,
        )
    depth = 0
    max_seen_depth = 0
    elem_count = 0
    root_tag: str | None = None
    chars: list[str] = []
    truncated = False

    def start(name: str, _attrs: dict[str, str]) -> None:
        nonlocal depth, max_seen_depth, elem_count, root_tag
        depth += 1
        elem_count += 1
        if root_tag is None:
            root_tag = name
        max_seen_depth = max(max_seen_depth, depth)
        if depth > max_depth or elem_count > max_elements:
            raise ArchiveInspectionError("XML exceeds configured element or depth limits")

    def end(_name: str) -> None:
        nonlocal depth
        depth = max(0, depth - 1)

    def char_data(chunk: str) -> None:
        chars.append(chunk)

    parser = expat.ParserCreate()
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = char_data
    try:
        parser.Parse(data, True)
    except (expat.ExpatError, ArchiveInspectionError) as exc:
        is_trunc = isinstance(exc, ArchiveInspectionError) or (
            isinstance(exc, expat.ExpatError) and ("no element found" in str(exc) or "unclosed token" in str(exc) or depth > 0)
        )
        outcome = "incomplete" if is_trunc else "failed"
        truncated = isinstance(exc, ArchiveInspectionError)
        return (
            outcome,
            {"format": "xml", "root_tag": root_tag, "element_count": elem_count, "reader": "stdlib.expat"},
            (Finding(code="XML-TRUNCATED" if outcome == "incomplete" else "XML-INVALID", severity="error", message=str(exc), locator=byte_loc),),
            base_limits.with_truncated(truncated),
            byte_loc,
            None,
            0,
            truncated,
        )
    joined_text = "".join(chars)
    root_xpath = f"/{root_tag}[1]" if root_tag else "/*[1]"
    return (
        "retained",
        {
            "format": "xml",
            "root_tag": root_tag,
            "element_count": elem_count,
            "max_depth_observed": max_seen_depth,
            "decoded_char_count": len(joined_text),
            "sample_xpaths": [root_xpath],
            "reader": "stdlib.expat",
        },
        (),
        base_limits,
        Locator(kind="xml_xpath", uri=uri, source_xpath=root_xpath),
        sha256_hex(joined_text.encode("utf-8")),
        len(joined_text),
        False,
    )


class _CallablePdfExtractorAdapter:
    """Adapt a plain `(bytes, pages) -> dict` extractor callable to spicy-docs' `.extract(...)` protocol."""

    def __init__(self, fn: Callable[[bytes, tuple[int, ...] | None], dict[str, Any]]) -> None:
        self._fn = fn
        self.__name__ = getattr(fn, "__name__", "callable_pdf_extractor")

    def extract(
        self,
        data: bytes,
        *,
        media_type: str = "application/pdf",
        pages: Sequence[int] | None = None,
    ) -> list[Any]:
        from types import SimpleNamespace

        selected = tuple(int(p) for p in pages) if pages is not None else None
        res = self._fn(data, selected)
        rev = [int(p) for p in (res.get("pages_reviewed") or (selected or (1,)))]
        text = str(res.get("text") or "")
        issues = [
            SimpleNamespace(
                code=str(f.get("code", "PDF-REVIEW-FINDING")),
                message=str(f.get("message", "")),
            )
            for f in (res.get("findings") or ())
        ]
        obs = [SimpleNamespace(issues=issues)] if issues else []
        out = []
        for idx, pno in enumerate(rev):
            out.append(
                SimpleNamespace(
                    metadata={"page": pno},
                    text=text if idx == 0 else "",
                    content=SimpleNamespace(observations=obs if idx == 0 else []),
                )
            )
        return out


def inspect_pdf_artifact(
    data: bytes,
    *,
    uri: str,
    source_id: str,
    attempt_id: str,
    root_attempt_id: str,
    limits: BoundedLimits,
    pages: Sequence[int] | None = None,
    extractor: Any | None = None,
    rendition: str = "pdf",
    reviewed_at: str | None = None,
) -> tuple[str, dict[str, Any], VisualReviewAudit, tuple[Finding, ...]]:
    """Inspect a PDF artifact via spicy-docs bounded_audit or stdlib PDF checks + review audit."""
    max_bytes = limits.max_bytes if limits.max_bytes is not None else (64 << 20)
    max_pages = limits.max_pages if limits.max_pages is not None else 64
    audit_mod = _optional_module("spicy_docs.reading.bounded_audit")
    source_sha = sha256_hex(data)
    adapted_extractor = (
        extractor
        if (extractor is None or hasattr(extractor, "extract"))
        else _CallablePdfExtractorAdapter(extractor)
    )

    if audit_mod is not None:
        insp, sp_audit = audit_mod.inspect_pdf_bytes(
            data,
            uri=uri,
            max_bytes=max_bytes,
            pages=pages,
            extractor=adapted_extractor,
            max_pages=max_pages,
            reviewed_at=reviewed_at,
        )
        outcome = str(insp.outcome)
        findings = _translate_spicy_findings(insp.findings, uri)
        out_limits = _translate_spicy_limits(insp.limits, limits)
        loc = _translate_spicy_locator(sp_audit.locator, uri)
        pages_reviewed = tuple(int(p) for p in sp_audit.pages_reviewed)
        extracted_text = insp.extracted_text
        text_sha = _strip_sha_prefix(sp_audit.text_sha256)
        text_bytes = len(extracted_text.encode("utf-8")) if extracted_text is not None else None
        method = sp_audit.extraction_method
        truncated = bool(sp_audit.truncated or out_limits.truncated)
        summary = {
            "format": "pdf",
            "page_count_estimate": insp.page_count_estimate,
            "pages_reviewed": list(pages_reviewed),
            "extracted_text": extracted_text,
            "text_sha256": text_sha,
            "byte_locator": Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data)).to_dict(),
            "text_locator": (
                Locator(kind="text_span", uri=uri, char_offset=0, char_length=len(extracted_text), encoding="utf-8").to_dict()
                if extracted_text is not None
                else None
            ),
            "reader": "spicy_docs.reading.bounded_audit",
        }
    else:
        outcome, summary, findings, out_limits, loc, pages_reviewed, text_sha, text_bytes, method, truncated = (
            _fallback_pdf_inspect(
                data,
                uri=uri,
                max_bytes=max_bytes,
                pages=pages,
                extractor=extractor,
                max_pages=max_pages,
                base_limits=limits,
            )
        )

    audit_id = sha256_hex(
        canonical_json_bytes({"attempt_id": attempt_id, "source_id": source_id, "sha256": source_sha, "uri": uri})
    )
    audit = VisualReviewAudit(
        audit_id=audit_id,
        attempt_id=attempt_id,
        root_attempt_id=root_attempt_id,
        source_id=source_id,
        source_sha256=source_sha,
        locator=loc,
        rendition=rendition,
        extraction_method=method,
        findings=findings,
        limits=out_limits,
        pages_reviewed=pages_reviewed,
        text_sha256=text_sha,
        text_byte_size=text_bytes,
        reviewed_at=reviewed_at,
        truncated=truncated,
    )
    return outcome, summary, audit, findings


def _fallback_pdf_inspect(
    data: bytes,
    *,
    uri: str,
    max_bytes: int,
    pages: Sequence[int] | None,
    extractor: Callable[[bytes, tuple[int, ...] | None], dict[str, Any]] | None,
    max_pages: int,
    base_limits: BoundedLimits,
) -> tuple[
    str, dict[str, Any], tuple[Finding, ...], BoundedLimits, Locator, tuple[int, ...], str | None, int | None, str, bool
]:
    byte_loc = Locator(kind="byte_range", uri=uri, byte_offset=0, byte_length=len(data))
    if len(data) > max_bytes:
        f = Finding(code="PDF-MAX-BYTES", severity="error", message="PDF exceeds max_bytes", locator=byte_loc)
        return "failed", {"format": "pdf"}, (f,), base_limits.with_truncated(True), byte_loc, (), None, None, "stdlib-pdf-check", True
    if not data.startswith(b"%PDF-"):
        f = Finding(code="PDF-INVALID-HEADER", severity="error", message="Missing %PDF- header", locator=byte_loc)
        return "failed", {"format": "pdf"}, (f,), base_limits, byte_loc, (), None, None, "stdlib-pdf-check", False
    if b"%%EOF" not in data[-2048:]:
        f = Finding(code="PDF-TRUNCATED-EOF", severity="error", message="PDF stream missing %%EOF trailer", locator=byte_loc)
        return "incomplete", {"format": "pdf"}, (f,), base_limits, byte_loc, (), None, None, "stdlib-pdf-check", False

    requested_pages = tuple(int(p) for p in pages) if pages is not None else None
    truncated = False
    findings: list[Finding] = []
    if requested_pages is not None and len(requested_pages) > max_pages:
        requested_pages = requested_pages[:max_pages]
        truncated = True
        findings.append(
            Finding(
                code="PDF-PAGE-LIMIT",
                severity="warning",
                message=f"Selected pages truncated to max_pages={max_pages}",
                locator=byte_loc,
            )
        )
    extracted_text: str | None = None
    reviewed: tuple[int, ...] = requested_pages or ()
    method = "stdlib-pdf-check"
    if extractor is not None:
        method = getattr(extractor, "__name__", type(extractor).__name__)
        if hasattr(extractor, "extract"):
            raw_results = list(extractor.extract(data, media_type="application/pdf", pages=requested_pages))
            reviewed = tuple(int((getattr(pr, "metadata", None) or {}).get("page", idx)) for idx, pr in enumerate(raw_results, 1))
            if len(reviewed) > max_pages:
                reviewed = reviewed[:max_pages]
                truncated = True
            extracted_text = "\n".join(getattr(pr, "text", "") or "" for pr in raw_results[:max_pages])
            for pr in raw_results[:max_pages]:
                content = getattr(pr, "content", None)
                if content is not None:
                    for obs in getattr(content, "observations", ()):
                        for issue in getattr(obs, "issues", ()):
                            findings.append(
                                Finding(
                                    code=str(getattr(issue, "code", "PDF-REVIEW-FINDING")),
                                    severity="warning",
                                    message=str(getattr(issue, "message", str(issue))),
                                    locator=byte_loc,
                                )
                            )
        else:
            ext_res = extractor(data, requested_pages)
            extracted_text = ext_res.get("text")
            if "pages_reviewed" in ext_res:
                raw_rev = tuple(int(p) for p in ext_res["pages_reviewed"])
                if len(raw_rev) > max_pages:
                    truncated = True
                reviewed = raw_rev[:max_pages]
            for raw_f in ext_res.get("findings") or ():
                findings.append(
                    Finding(
                        code=str(raw_f.get("code", "PDF-REVIEW-FINDING")),
                        severity=str(raw_f.get("severity", "warning")),
                        message=str(raw_f.get("message", "")),
                        locator=byte_loc,
                    )
                )
    page_est = data.count(b"/Type /Page") - data.count(b"/Type /Pages")
    outcome = "retained" if (page_est > 0 or reviewed or extracted_text) else "empty"
    if outcome == "empty":
        findings.append(Finding(code="PDF-NO-PAGES", severity="warning", message="PDF declares zero pages", locator=byte_loc))
    loc = Locator(kind="pdf_page", uri=uri, page_number=reviewed[0]) if reviewed else byte_loc
    text_sha = sha256_hex(extracted_text.encode("utf-8")) if extracted_text is not None else None
    text_bytes = len(extracted_text.encode("utf-8")) if extracted_text is not None else None
    summary = {
        "format": "pdf",
        "page_count_estimate": max(0, page_est),
        "pages_reviewed": list(reviewed),
        "extracted_text": extracted_text,
        "text_sha256": text_sha,
        "byte_locator": byte_loc.to_dict(),
        "text_locator": (
            Locator(kind="text_span", uri=uri, char_offset=0, char_length=len(extracted_text), encoding="utf-8").to_dict()
            if extracted_text is not None
            else None
        ),
        "reader": "stdlib.pdf_fallback",
    }
    return outcome, summary, tuple(findings), base_limits.with_truncated(truncated), loc, reviewed, text_sha, text_bytes, method, truncated


def consume_spicy_reader(
    reader: Any,
    *,
    source_id: str,
    request_scope: str | None = None,
    limits: BoundedLimits | None = None,
) -> tuple[str, list[dict[str, Any]], dict[str, Any], CursorState, SourceVersion, tuple[Finding, ...]]:
    """Consume records and metadata cleanly from a spicy-docs Reader / AcquisitionReader."""
    eff_limits = limits or BoundedLimits()
    meta_raw = reader.reader_metadata() if hasattr(reader, "reader_metadata") else None
    records: list[dict[str, Any]] = []
    truncated = False

    for rec in reader.iter_records():
        if is_dataclass(rec):
            records.append(asdict(rec))
        elif isinstance(rec, Mapping):
            records.append(dict(rec))
        else:
            records.append({"value": rec})
        if eff_limits.max_records is not None and len(records) >= eff_limits.max_records:
            truncated = True
            break

    # Refresh metadata/cursor after iteration so exhausted/failed_keys reflect final run state
    if hasattr(reader, "reader_metadata"):
        meta_raw = reader.reader_metadata()
    failed_keys = tuple(getattr(reader, "failed_keys", ()) or ())
    last_keys = tuple(getattr(reader, "last_keys", ()) or ())
    cursor_raw = reader.cursor_state() if hasattr(reader, "cursor_state") else None
    ver_raw = reader.version_identity() if hasattr(reader, "version_identity") else None

    cursor = CursorState(
        cursor_kind=str(getattr(cursor_raw, "cursor_kind", "none") or "none"),
        token=getattr(cursor_raw, "token", None),
        offset=getattr(cursor_raw, "offset", None),
        page_number=getattr(cursor_raw, "page_number", None),
        next_url=getattr(cursor_raw, "next_url", None),
        watermark=getattr(cursor_raw, "watermark", None),
        etag=getattr(cursor_raw, "etag", None),
        last_modified=getattr(cursor_raw, "last_modified", None),
        exhausted=bool(getattr(cursor_raw, "exhausted", True)) if cursor_raw is not None else True,
    )
    ver_id = SourceVersion(
        source_id=str(getattr(ver_raw, "source_id", source_id) or source_id),
        version_id=getattr(ver_raw, "version_id", None),
        content_sha256=_strip_sha_prefix(getattr(ver_raw, "content_sha256", None)),
        etag=getattr(ver_raw, "etag", None),
        last_modified=getattr(ver_raw, "last_modified", None),
        published_at=getattr(ver_raw, "published_at", None),
        rendition=getattr(ver_raw, "rendition", None),
        parser_version=(
            getattr(ver_raw, "parser_version", None)
            or (getattr(meta_raw, "parser_version", None) if meta_raw is not None else None)
            or f"spicy_docs.{type(reader).__name__}/1"
        ),
    )
    findings = list(
        _translate_spicy_findings(getattr(meta_raw, "findings", ()) or (), f"reader://{source_id}")
    )
    if failed_keys:
        findings.append(
            Finding(
                code="READER-FAILED-KEYS",
                severity="error",
                message=f"Reader reported {len(failed_keys)} failed key(s): {', '.join(str(k) for k in failed_keys[:5])}",
                count=len(failed_keys),
            )
        )

    declared_outcome = str(getattr(meta_raw, "outcome", "retained") if meta_raw is not None else "retained")
    if declared_outcome in ("unavailable", "deleted", "failed") and not records:
        outcome = declared_outcome
    elif failed_keys or truncated or (
        cursor_raw is not None and not cursor.exhausted and any(
            v is not None for v in (cursor.token, cursor.offset, cursor.page_number, cursor.next_url)
        )
    ):
        outcome = "incomplete"
    elif not records:
        outcome = "empty"
    else:
        outcome = "retained"

    metadata_dict = {
        "reader_class": f"{type(reader).__module__}.{type(reader).__qualname__}",
        "request_scope": request_scope or (getattr(meta_raw, "request_scope", None) if meta_raw else None) or f"reader://{source_id}",
        "last_keys_count": len(last_keys),
        "failed_keys": [str(k) for k in failed_keys],
        "parser_version": ver_id.parser_version,
        "truncated": truncated,
    }
    return outcome, records, metadata_dict, cursor, ver_id, tuple(findings)


__all__ = [
    "ArchiveInspectionError",
    "consume_spicy_reader",
    "inspect_parquet_artifact",
    "inspect_pdf_artifact",
    "inspect_tar_artifact",
    "inspect_xml_artifact",
    "inspect_zip_artifact",
    "spicy_docs_capabilities",
]
