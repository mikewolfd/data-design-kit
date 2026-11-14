"""Tests covering every acquisition mode: bulk, byte-range, paged APIs, versioned docs, PDF/XML extraction, and streams."""

from __future__ import annotations

import sys
import tarfile
import zipfile
from io import BytesIO
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.acquisition import (
    AcquisitionRunner,
    BoundedLimits,
    BulkSourceSpec,
    DocumentTarget,
    ExtractionSpec,
    PagedApiSourceSpec,
    SpicyReaderSpec,
    sha256_hex,
    spicy_docs_capabilities,
)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _local_server import LocalFixtureServer


def _make_zip(entries: dict[str, bytes]) -> bytes:
    buf = BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


def _make_tar_gz(entries: dict[str, bytes]) -> bytes:
    buf = BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in entries.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tf.addfile(info, BytesIO(data))
    return buf.getvalue()


def _make_parquet_bytes(rows: list[dict[str, object]]) -> bytes:
    tbl = pa.Table.from_pylist(rows, schema=pa.schema([pa.field("id", pa.string()), pa.field("n", pa.int64())]))
    sink = pa.BufferOutputStream()
    pq.write_table(tbl, sink)
    return sink.getvalue().to_pybytes()


def test_bulk_zip_tar_parquet_and_failure_modes(tmp_path) -> None:
    zip_bytes = _make_zip({"a.xml": b"<doc>A</doc>", "b.xml": b"<doc>B</doc>"})
    tar_bytes = _make_tar_gz({"drop/data.txt": b"tar-member"})
    pq_bytes = _make_parquet_bytes([{"id": "k1", "n": 10}, {"id": "k2", "n": 20}])
    empty_zip = _make_zip({})
    evil_zip = _make_zip({"../escape.txt": b"nope"})

    with LocalFixtureServer() as srv:
        srv.set_route("/bulk/drop.zip", body=zip_bytes, etag='"z1"')
        srv.set_route("/bulk/drop.tgz", body=tar_bytes, etag='"t1"')
        srv.set_route("/bulk/drop.parquet", body=pq_bytes, etag='"p1"')
        srv.set_route("/bulk/empty.zip", body=empty_zip, etag='"e1"')
        srv.set_route("/bulk/trunc.tgz", body=tar_bytes[:-10], etag='"trunc1"')
        srv.set_route("/bulk/evil.zip", body=evil_zip, etag='"bad1"')

        runner = AcquisitionRunner(tmp_path / "ws")

        rz = runner.run(BulkSourceSpec("b-zip", srv.url_for("/bulk/drop.zip"), keep_members=("a.xml",)), publish_to_docspec=False)
        assert rz.outcome == "retained"
        assert rz.records[0].record_count == 2
        assert len(rz.records) == 2  # top archive + kept member a.xml
        assert rz.records[1].locator.kind == "archive_member" and rz.records[1].locator.member_name == "a.xml"
        assert runner.custody.read_bytes(rz.records[1].content_ref) == b"<doc>A</doc>"

        rt = runner.run(BulkSourceSpec("b-tar", srv.url_for("/bulk/drop.tgz"), keep_members=("drop/data.txt",)), publish_to_docspec=False)
        assert rt.outcome == "retained" and rt.records[1].byte_size == len(b"tar-member")

        rp = runner.run(BulkSourceSpec("b-pq", srv.url_for("/bulk/drop.parquet")), publish_to_docspec=False)
        assert rp.outcome == "retained" and rp.records[0].inline_witness["row_count"] == 2
        assert rp.records[0].inline_witness["columns"] == ["id", "n"]

        re_empty = runner.run(BulkSourceSpec("b-empty", srv.url_for("/bulk/empty.zip")), publish_to_docspec=False)
        assert re_empty.outcome == "empty"

        r_trunc = runner.run(BulkSourceSpec("b-trunc", srv.url_for("/bulk/trunc.tgz")), publish_to_docspec=False)
        assert r_trunc.outcome == "incomplete"

        r_evil = runner.run(BulkSourceSpec("b-evil", srv.url_for("/bulk/evil.zip")), publish_to_docspec=False)
        assert r_evil.outcome == "failed" and any("UNSAFE-PATH" in f.code for f in r_evil.records[0].findings)


def test_bulk_http_truncation_and_byte_range_resume_preserves_identity(tmp_path) -> None:
    payload = _make_zip({f"part-{i}.txt": (f"line-{i}-" * 200).encode("utf-8") for i in range(6)})
    split_at = len(payload) // 2

    with LocalFixtureServer() as srv:
        srv.set_route("/bulk/resumable.zip", body=payload, etag='"zip-v1"', truncate_at=split_at)
        runner = AcquisitionRunner(tmp_path / "ws")

        r1 = runner.run(BulkSourceSpec("b-resume", srv.url_for("/bulk/resumable.zip")), publish_to_docspec=False)
        assert r1.outcome == "incomplete"
        assert r1.metrics.bytes_fetched == split_at
        original_root = r1.root_attempt_id

        # Heal server truncation; runner resumes automatically via Range: bytes=<split_at>-
        srv.set_route("/bulk/resumable.zip", body=payload, etag='"zip-v1"', truncate_at=None)
        r2 = runner.run(BulkSourceSpec("b-resume", srv.url_for("/bulk/resumable.zip")), publish_to_docspec=False)
        assert r2.outcome == "retained"
        assert r2.root_attempt_id == original_root
        assert r2.records[0].root_attempt_id == original_root
        assert r2.records[0].sha256 == sha256_hex(payload)
        assert r2.metrics.range_requests == 1
        assert r2.metrics.reused_from_custody == 1
        assert r2.metrics.bytes_fetched == len(payload) - split_at
        assert "range" in srv.requests[-1]["headers"]


@pytest.mark.parametrize("cursor_kind", ["cursor", "offset", "page", "url"])
def test_paged_api_all_pagination_modes_and_empty(tmp_path, cursor_kind: str) -> None:
    def make_handler(mode: str):
        def handler(path_qs: str, _hdrs):
            if "cursor=c2" in path_qs or "offset=2" in path_qs or "p=2" in path_qs or "/page2" in path_qs:
                body = {"items": [{"id": "d3", "v": 1}], "watermark": "2026-11-14T10:02:00Z"}
                return 200, {"ETag": f'"{mode}-p2"', "Content-Type": "application/json"}, str_json(body)
            body: dict[str, object] = {"items": [{"id": "d1", "v": 1}, {"id": "d2", "v": 1}], "watermark": "2026-11-14T10:01:00Z"}
            if mode == "cursor":
                body["next_cursor"] = "c2"
            elif mode == "offset" or mode == "page":
                body["has_more"] = True
            elif mode == "url":
                body["next_url"] = "/api/url/page2"
            return 200, {"ETag": f'"{mode}-p1"', "Content-Type": "application/json"}, str_json(body)
        return handler

    def str_json(obj) -> bytes:
        import json
        return json.dumps(obj, sort_keys=True).encode("utf-8")

    with LocalFixtureServer() as srv:
        srv.set_route(f"/api/{cursor_kind}", handler=make_handler(cursor_kind))
        srv.set_route(f"/api/{cursor_kind}/page2", handler=make_handler(cursor_kind))
        srv.set_json("/api/empty", {"items": [], "next_cursor": None}, etag='"emp-1"')

        runner = AcquisitionRunner(tmp_path / "ws")
        param = "p" if cursor_kind == "page" else ("offset" if cursor_kind == "offset" else "cursor")
        res = runner.run(
            PagedApiSourceSpec(
                source_id=f"api-{cursor_kind}",
                base_url=srv.url_for(f"/api/{cursor_kind}"),
                cursor_kind=cursor_kind,
                page_param=param,
                page_size=2,
                watermark_field="watermark",
                version_field="v",
            ),
            publish_to_docspec=False,
        )
        assert res.outcome == "retained"
        assert {r.item_key for r in res.snapshot_records} == {"d1", "d2", "d3"}
        assert res.cursor.exhausted is True
        assert res.cursor.watermark == "2026-11-14T10:02:00Z"

        res_empty = runner.run(
            PagedApiSourceSpec(source_id="api-empty", base_url=srv.url_for("/api/empty")),
            publish_to_docspec=False,
        )
        assert res_empty.outcome == "empty"
        assert res_empty.records[0].outcome == "empty" and res_empty.records[0].record_count == 0


def test_extraction_xml_and_pdf_audits_locators_and_truncation(tmp_path) -> None:
    xml_ok = b"<hearing><committee>House Science</committee><witness>Dr. Ada</witness></hearing>"
    xml_trunc = b"<hearing><committee>Open"
    pdf_ok = b"%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\nstartxref\n10\n%%EOF\n"
    pdf_trunc = b"%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n"

    def fake_pdf_extractor(_data: bytes, pages: tuple[int, ...] | None) -> dict[str, object]:
        reviewed = list(pages or (1, 2))
        return {
            "text": f"Reviewed pages {reviewed}",
            "pages_reviewed": reviewed,
            "findings": [{"code": "LOW-OCR-CONTRAST", "severity": "warning", "message": "Faint stamp on margin"}],
        }

    with LocalFixtureServer() as srv:
        srv.set_route("/docs/h.xml", body=xml_ok, etag='"x1"', content_type="application/xml")
        srv.set_route("/docs/h-trunc.xml", body=xml_trunc, etag='"xt1"', content_type="application/xml")
        srv.set_route("/docs/h.pdf", body=pdf_ok, etag='"p1"', content_type="application/pdf")
        srv.set_route("/docs/h-trunc.pdf", body=pdf_trunc, etag='"pt1"', content_type="application/pdf")

        runner = AcquisitionRunner(tmp_path / "ws")

        res = runner.run(
            ExtractionSpec(
                source_id="extract-ok",
                targets=(
                    DocumentTarget("xml-doc", srv.url_for("/docs/h.xml"), rendition="xml", xpath_queries=(".//witness",)),
                    DocumentTarget(
                        "pdf-doc",
                        srv.url_for("/docs/h.pdf"),
                        rendition="pdf",
                        pages=(1, 2, 3),
                        extractor=fake_pdf_extractor,
                    ),
                ),
                limits=BoundedLimits(max_bytes=1 << 20, max_pages=2),
            ),
            publish_to_docspec=False,
        )
        assert res.outcome == "retained"
        assert len(res.audits) == 2
        xml_rec, pdf_rec = res.records
        assert xml_rec.locator.kind == "xml_xpath"
        assert xml_rec.inline_witness["xpath_matches"][0]["samples"] == ["Dr. Ada"]
        assert xml_rec.inline_witness["byte_locator"]["kind"] == "byte_range"
        assert xml_rec.inline_witness["text_locator"]["kind"] == "text_span"

        assert pdf_rec.locator.kind == "pdf_page" and pdf_rec.locator.page_number == 1
        assert pdf_rec.audit is not None
        assert pdf_rec.audit.pages_reviewed == (1, 2)  # bounded by max_pages=2
        assert pdf_rec.audit.truncated is True
        finding_codes = {f.code for f in pdf_rec.findings}
        assert "PDF-PAGE-LIMIT" in finding_codes and "LOW-OCR-CONTRAST" in finding_codes

        res_inc = runner.run(
            ExtractionSpec(
                source_id="extract-trunc",
                targets=(
                    DocumentTarget("xt", srv.url_for("/docs/h-trunc.xml"), rendition="xml"),
                    DocumentTarget("pt", srv.url_for("/docs/h-trunc.pdf"), rendition="pdf"),
                ),
            ),
            publish_to_docspec=False,
        )
        assert res_inc.outcome == "incomplete"
        assert all(r.outcome == "incomplete" for r in res_inc.records)


def test_versioned_manifest_and_spicy_reader_streams(tmp_path) -> None:
    caps = spicy_docs_capabilities()
    if caps["sources_base"]:
        from spicy_docs.sources.base import BoundedLimits as SpLimits
        from spicy_docs.sources.base import (
            Reader,
            ReaderCursor,
            ReaderMetadata,
            SourceVersionIdentity,
        )

        class LiveSpicyReader(Reader):
            def __init__(self, rows, failed=(), version="sv1", exhausted=True):
                self._rows = rows
                self._failed = tuple(failed)
                self._ver = version
                self._exhausted = exhausted

            def iter_records(self):
                yield from self._rows

            @property
            def last_keys(self):
                return tuple(r["key"] for r in self._rows)

            @property
            def failed_keys(self):
                return self._failed

            def cursor_state(self):
                return ReaderCursor(cursor_kind="cursor", token=None if self._exhausted else "tok-2", exhausted=self._exhausted)

            def version_identity(self):
                return SourceVersionIdentity(source_id="sp-stream", version_id=self._ver, parser_version="sp/1.0")

            def reader_metadata(self):
                return ReaderMetadata(
                    source_id="sp-stream",
                    reader_class="LiveSpicyReader",
                    acquisition_mode="stream",
                    parser_version="sp/1.0",
                    request_scope="stream://sp",
                    version_identity=self.version_identity(),
                    cursor=self.cursor_state(),
                    limits=SpLimits(max_records=100),
                )

        reader_cls = LiveSpicyReader
    else:
        class DuckReader:
            def __init__(self, rows, failed=(), version="sv1", exhausted=True):
                self._rows = rows
                self._failed = tuple(failed)
                self._ver = version
                self._exhausted = exhausted

            def iter_records(self):
                yield from self._rows

            @property
            def last_keys(self):
                return tuple(r["key"] for r in self._rows)

            @property
            def failed_keys(self):
                return self._failed

            def cursor_state(self):
                return type("Cur", (), {"cursor_kind": "token", "token": None if self._exhausted else "tok-2", "exhausted": self._exhausted})()

            def version_identity(self):
                return type("Ver", (), {"source_id": "sp-stream", "version_id": self._ver, "parser_version": "sp/1.0"})()

        reader_cls = DuckReader

    runner = AcquisitionRunner(tmp_path / "ws")

    # Partial reader failure preserves root_attempt_id across recovery, then unchanged writes 0 bytes
    r_inc = runner.run(
        SpicyReaderSpec("sp-stream", lambda: reader_cls([{"key": "r1", "v": 1}], failed=["r2"], exhausted=False)),
        publish_to_docspec=False,
    )
    assert r_inc.outcome == "incomplete"
    r_ok = runner.run(
        SpicyReaderSpec("sp-stream", lambda: reader_cls([{"key": "r1", "v": 1}, {"key": "r2", "v": 1}], failed=[], exhausted=True)),
        publish_to_docspec=False,
    )
    assert r_ok.outcome == "retained" and r_ok.root_attempt_id == r_inc.root_attempt_id

    r_unch = runner.run(
        SpicyReaderSpec("sp-stream", lambda: reader_cls([{"key": "r1", "v": 1}, {"key": "r2", "v": 1}], failed=[], exhausted=True)),
        publish_to_docspec=False,
    )
    assert r_unch.outcome == "unchanged" and r_unch.metrics.bytes_written == 0 and r_unch.metrics.scratch_bytes == 0

    r_empty = runner.run(SpicyReaderSpec("sp-empty", lambda: reader_cls([])), publish_to_docspec=False)
    assert r_empty.outcome == "empty"
