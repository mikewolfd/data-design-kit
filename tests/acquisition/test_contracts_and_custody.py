"""Unit tests for acquisition contracts, locator separation, witness caps, custody, and spicy-docs parity."""

from __future__ import annotations

import gzip
import tarfile
import zipfile
from io import BytesIO

import pytest

from ddk.acquisition import (
    INLINE_WITNESS_MAX_BYTES,
    BoundedLimits,
    DocSpecWorkspaceCustody,
    Locator,
    RetainedAcquisitionRecord,
    SourceVersion,
    canonical_json_bytes,
    inspect_pdf_artifact,
    inspect_tar_artifact,
    inspect_xml_artifact,
    inspect_zip_artifact,
    sha256_hex,
    spicy_docs_capabilities,
)


def _sample_zip() -> bytes:
    buf = BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("docs/hello.xml", b"<doc><title>Hi</title></doc>")
        zf.writestr("meta.txt", b"ok")
    return buf.getvalue()


def _sample_tar_gz() -> bytes:
    buf = BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        payload = b"<item>value</item>"
        info = tarfile.TarInfo("feed/item.xml")
        info.size = len(payload)
        tf.addfile(info, BytesIO(payload))
    return buf.getvalue()


def test_locator_separates_byte_range_text_span_xpath_and_pdf_page() -> None:
    byte_loc = Locator(kind="byte_range", uri="http://localhost/doc.xml", byte_offset=10, byte_length=64)
    text_loc = Locator(kind="text_span", uri="http://localhost/doc.xml", char_offset=4, char_length=12, encoding="utf-8")
    xpath_loc = Locator(kind="xml_xpath", uri="http://localhost/doc.xml", source_xpath="/bill/title[1]")
    pdf_loc = Locator(kind="pdf_page", uri="http://localhost/doc.pdf", page_number=3, bbox=(0.0, 0.0, 100.0, 200.0))

    assert byte_loc.to_dict()["byte_offset"] == 10
    assert text_loc.to_dict()["char_offset"] == 4
    assert xpath_loc.source_xpath == "/bill/title[1]"
    assert pdf_loc.page_number == 3

    with pytest.raises(ValueError):
        Locator(kind="byte_range", uri="http://localhost/a", byte_offset=0, char_offset=0)
    with pytest.raises(ValueError):
        Locator(kind="text_span", uri="http://localhost/a", char_offset=0, byte_offset=0)
    with pytest.raises(ValueError):
        Locator(kind="xml_xpath", uri="http://localhost/a")
    with pytest.raises(ValueError):
        Locator(kind="pdf_page", uri="http://localhost/a", page_number=0)


def test_inline_witness_64kib_cap_and_custody_externalization(tmp_path) -> None:
    custody = DocSpecWorkspaceCustody(tmp_path)
    ver = SourceVersion(source_id="src-1", version_id="v1")
    loc = Locator(kind="url", uri="http://localhost/item")

    oversized = {"blob": "x" * INLINE_WITNESS_MAX_BYTES}
    with pytest.raises(ValueError, match="exceeds"):
        RetainedAcquisitionRecord(
            record_id="r1",
            attempt_id="a1",
            root_attempt_id="a1",
            dataset="ds",
            source_id="src-1",
            acquisition_mode="bulk",
            request_scope="http://localhost/item",
            outcome="retained",
            source_version=ver,
            locator=loc,
            observed_at="2026-11-14T10:00:00Z",
            inline_witness=oversized,
        )

    inline_small, ref_small, w_small = custody.store_witness({"ok": True})
    assert inline_small == {"ok": True} and ref_small is None and w_small == 0

    inline_big, ref_big, w_big = custody.store_witness(oversized)
    assert inline_big is None
    assert ref_big is not None and ref_big.externalized is True
    assert w_big > INLINE_WITNESS_MAX_BYTES
    assert canonical_json_bytes(oversized) == custody.read_bytes(ref_big)

    # Identical content stores zero extra bytes
    ref_dup, w_dup = custody.store_bytes(canonical_json_bytes(oversized), externalized=True)
    assert ref_dup.sha256 == ref_big.sha256 and w_dup == 0

    # No sqlite DB created inside custody directory
    assert list(custody.root.rglob("*.sqlite*")) == []


def test_custody_blob_integrity_and_torn_checkpoint_recovery(tmp_path) -> None:
    custody = DocSpecWorkspaceCustody(tmp_path)
    ref, written = custody.store_bytes(b"clean payload")
    assert written == len(b"clean payload")
    assert custody.read_bytes(ref) == b"clean payload"

    # Corrupt blob on disk -> integrity error raised cleanly
    custody.blob_path(ref.sha256).write_bytes(b"corrupted!!!!")
    with pytest.raises(ValueError, match="corruption"):
        custody.read_bytes(ref)

    # Append checkpoint + simulate torn UTF-8/JSON tail line
    custody.append_checkpoint("s1", {"event": "page_captured", "page_index": 1})
    with custody.checkpoint_path("s1").open("ab") as fh:
        fh.write(b'{"event":"page_captured","page_index":2')  # incomplete line
    entries = custody.load_checkpoints("s1")
    assert entries == [{"event": "page_captured", "page_index": 1}]


def test_deleted_outcome_requires_explicit_tombstone_reason() -> None:
    with pytest.raises(ValueError, match="tombstone_reason"):
        RetainedAcquisitionRecord(
            record_id="r-del",
            attempt_id="a1",
            root_attempt_id="a1",
            dataset="ds",
            source_id="src-1",
            acquisition_mode="versioned_document",
            request_scope="http://localhost/doc",
            outcome="deleted",
            source_version=SourceVersion(source_id="src-1"),
            locator=Locator(kind="url", uri="http://localhost/doc"),
            observed_at="2026-11-14T10:00:00Z",
        )


def test_archive_xml_and_pdf_inspection_work_with_or_without_spicy_docs(monkeypatch) -> None:
    zip_bytes = _sample_zip()
    tar_bytes = _sample_tar_gz()
    xml_bytes = b"<bill><title>Modernize</title></bill>"
    pdf_bytes = b"%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\nstartxref\n10\n%%EOF\n"
    limits = BoundedLimits(max_bytes=1 << 20, max_pages=16, max_members=32)

    caps = spicy_docs_capabilities()
    # Test active environment (live spicy-docs when on PYTHONPATH, or fallback otherwise)
    z_out, z_sum, z_pay, _ = inspect_zip_artifact(zip_bytes, uri="http://x/a.zip", limits=limits, keep=("docs/hello.xml",))
    t_out, t_sum, t_pay, _ = inspect_tar_artifact(tar_bytes, uri="http://x/a.tgz", limits=limits)
    x_out, x_sum, x_aud, _ = inspect_xml_artifact(
        xml_bytes, uri="http://x/b.xml", source_id="s", attempt_id="a", root_attempt_id="a", limits=limits, xpath_queries=(".//title",)
    )
    p_out, p_sum, p_aud, _ = inspect_pdf_artifact(
        pdf_bytes, uri="http://x/b.pdf", source_id="s", attempt_id="a", root_attempt_id="a", limits=limits, pages=(1,),
        extractor=lambda _b, pages: {"text": "Page one text", "pages_reviewed": list(pages or ()), "findings": []},
    )
    assert z_out == "retained" and list(z_pay) == ["docs/hello.xml"]
    assert t_out == "retained" and list(t_pay) == ["feed/item.xml"]
    assert x_out == "retained" and x_sum["xpath_matches"][0]["samples"] == ["Modernize"]
    assert x_aud.source_sha256 == sha256_hex(xml_bytes) and x_aud.rendition == "xml" and not x_aud.truncated
    assert p_out == "retained" and p_aud.pages_reviewed == (1,) and p_sum["text_locator"]["kind"] == "text_span"
    if caps["tar_archive"]:
        assert z_sum["reader"] == "spicy_docs.reading.zip_archive"
        assert t_sum["reader"] == "spicy_docs.reading.tar_archive"
        assert x_sum["reader"] == "spicy_docs.reading.bounded_audit"
        assert p_sum["reader"] == "spicy_docs.reading.bounded_audit"

    # Force standalone fallback path explicitly so both codepaths run in every environment
    monkeypatch.setattr("ddk.acquisition.readers._optional_module", lambda _name: None)
    assert spicy_docs_capabilities() == {k: False for k in caps}
    fz_out, fz_sum, fz_pay, _ = inspect_zip_artifact(zip_bytes, uri="http://x/a.zip", limits=limits, keep=("docs/hello.xml",))
    ft_out, ft_sum, ft_pay, _ = inspect_tar_artifact(tar_bytes, uri="http://x/a.tgz", limits=limits)
    fx_out, fx_sum, _fx_aud, _ = inspect_xml_artifact(
        xml_bytes, uri="http://x/b.xml", source_id="s", attempt_id="a", root_attempt_id="a", limits=limits, xpath_queries=(".//title",)
    )
    fp_out, fp_sum, fp_aud, _ = inspect_pdf_artifact(
        pdf_bytes, uri="http://x/b.pdf", source_id="s", attempt_id="a", root_attempt_id="a", limits=limits, pages=(1,),
        extractor=lambda _b, pages: {"text": "Page one text", "pages_reviewed": list(pages or ()), "findings": []},
    )
    assert (fz_out, list(fz_pay)) == ("retained", ["docs/hello.xml"]) and fz_sum["reader"] == "stdlib.zipfile"
    assert (ft_out, list(ft_pay)) == ("retained", ["feed/item.xml"]) and ft_sum["reader"] == "stdlib.tarfile"
    assert fx_out == "retained" and fx_sum["xpath_matches"][0]["samples"] == ["Modernize"]
    assert fp_out == "retained" and fp_aud.pages_reviewed == (1,) and fp_sum["reader"] == "stdlib.pdf_fallback"
    assert sha256_hex(gzip.decompress(tar_bytes)) != ""


def test_custody_stat_size_short_circuit_and_streaming_digest(tmp_path, monkeypatch) -> None:
    """Verify has_blob and store_bytes check stat().st_size before hashing, avoiding hashing when size differs."""
    from ddk.acquisition.custody import _file_sha256

    custody = DocSpecWorkspaceCustody(tmp_path)
    data = b"hello streaming world" * 1000
    digest = sha256_hex(data)

    ref, written = custody.store_bytes(data)
    assert written == len(data)

    # 1. Verify _file_sha256 streams in 64 KiB chunks and produces correct digest
    path = custody.blob_path(digest)
    assert _file_sha256(path, chunk_size=64) == digest

    # 2. When expected_size differs from st_size, has_blob short-circuits WITHOUT hashing
    def fail_if_hashed(_path, chunk_size=65536):
        raise AssertionError("File should NOT have been hashed when stat size disagrees!")

    monkeypatch.setattr("ddk.acquisition.custody._file_sha256", fail_if_hashed)
    # Expected size disagrees -> returns False without hashing
    assert custody.has_blob(digest, expected_size=len(data) + 1) is False
    assert custody.has_blob(digest, expected_size=999999) is False

    # 3. Size match calls _file_sha256
    monkeypatch.undo()
    assert custody.has_blob(digest, expected_size=len(data)) is True


def test_bounded_http_client_cross_origin_redirect_strips_auth() -> None:
    """Verify BoundedHttpClient strips Authorization, Cookie, Proxy-Authorization on cross-origin redirects."""
    from _local_server import LocalFixtureServer, RouteSpec
    from ddk.acquisition.http_client import BoundedHttpClient

    with LocalFixtureServer() as srv1, LocalFixtureServer() as srv2:
        # Cross-origin redirect from srv1 -> srv2 (different ports)
        srv1.routes["/redirect-cross"] = RouteSpec(
            status=302,
            handler=lambda _p, _h: (302, {"Location": f"{srv2.base_url}/target"}, b""),
        )
        srv2.routes["/target"] = RouteSpec(body=b"landed at srv2", status=200)

        # Same-origin redirect within srv1
        srv1.routes["/redirect-same"] = RouteSpec(
            status=302,
            handler=lambda _p, _h: (302, {"Location": f"{srv1.base_url}/same-target"}, b""),
        )
        srv1.routes["/same-target"] = RouteSpec(body=b"landed at srv1", status=200)

        client = BoundedHttpClient()
        auth_headers = {
            "Authorization": "Bearer secret-token",
            "Cookie": "session=abc123xyz",
            "Proxy-Authorization": "Basic dXNlcjpwYXNz",
            "X-Custom-Header": "preserved-value",
        }

        # 1. Cross-origin redirect should strip sensitive auth headers
        resp_cross = client.get(f"{srv1.base_url}/redirect-cross", headers=auth_headers)
        assert resp_cross.status == 200
        assert resp_cross.body == b"landed at srv2"

        srv2_req_headers = {k.lower(): v for k, v in srv2.requests[-1]["headers"].items()}
        assert "authorization" not in srv2_req_headers
        assert "cookie" not in srv2_req_headers
        assert "proxy-authorization" not in srv2_req_headers
        assert srv2_req_headers.get("x-custom-header") == "preserved-value"

        # 2. Same-origin redirect preserves auth headers
        resp_same = client.get(f"{srv1.base_url}/redirect-same", headers=auth_headers)
        assert resp_same.status == 200
        assert resp_same.body == b"landed at srv1"

        same_req_headers = {k.lower(): v for k, v in srv1.requests[-1]["headers"].items()}
        assert same_req_headers.get("authorization") == "Bearer secret-token"
        assert same_req_headers.get("cookie") == "session=abc123xyz"
        assert same_req_headers.get("proxy-authorization") == "Basic dXNlcjpwYXNz"
        assert same_req_headers.get("x-custom-header") == "preserved-value"
