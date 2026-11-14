"""End-to-end outcome, delta refresh, resume, workload budget, and live DocSpec managed-job tests."""

from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

from ddk.acquisition import (
    MAX_IO_AMPLIFICATION,
    AcquisitionRunner,
    BoundedLimits,
    BulkSourceSpec,
    PagedApiSourceSpec,
    VersionedDocumentSpec,
)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _local_server import LocalFixtureServer


def _docspec_binary() -> str:
    binary = (
        os.environ.get("DDK_DOCSPEC_BINARY")
        or os.environ.get("DDK_DOCSPEC_BIN")
        or os.environ.get("DDK_STREAM_NATIVE_BINARY")
        or shutil.which("docspec")
    )
    assert binary, "Configure DDK_DOCSPEC_BINARY / DDK_DOCSPEC_BIN / DDK_STREAM_NATIVE_BINARY to run DocSpec integration tests"
    return binary


def test_unavailable_deleted_failed_and_recovery_preserves_root_identity(tmp_path) -> None:
    with LocalFixtureServer() as srv:
        srv.set_route("/doc/ok", body=b"<root>v1</root>", etag='"e1"', content_type="application/xml")
        srv.set_route("/doc/down", body=b"retry later", status=503)
        srv.set_route("/doc/throttled", body=b"slow down", status=429)
        srv.set_route("/doc/forbidden", body=b"denied", status=403)
        srv.set_route("/doc/gone", body=b"gone", status=410)

        runner = AcquisitionRunner(tmp_path / "ws")

        # 503 Unavailable -> later recovers -> original root_attempt_id preserved
        r_down = runner.run(BulkSourceSpec("src-rec", srv.url_for("/doc/down")), publish_to_docspec=False)
        assert r_down.outcome == "unavailable"
        assert r_down.records[0].error_code == "HTTP-503"
        orig_root = r_down.root_attempt_id

        srv.set_route("/doc/down", body=b"<rec>healed</rec>", etag='"heal-1"', content_type="application/xml")
        r_healed = runner.run(BulkSourceSpec("src-rec", srv.url_for("/doc/down")), publish_to_docspec=False)
        assert r_healed.outcome == "retained"
        assert r_healed.root_attempt_id == orig_root
        assert r_healed.records[0].root_attempt_id == orig_root

        # 429 Throttled -> unavailable
        r_429 = runner.run(BulkSourceSpec("src-429", srv.url_for("/doc/throttled")), publish_to_docspec=False)
        assert r_429.outcome == "unavailable" and r_429.records[0].error_code == "HTTP-429"

        # 403 -> failed
        r_403 = runner.run(BulkSourceSpec("src-403", srv.url_for("/doc/forbidden")), publish_to_docspec=False)
        assert r_403.outcome == "failed" and r_403.records[0].error_code == "HTTP-403"

        # 410 -> deleted tombstone
        r_410 = runner.run(BulkSourceSpec("src-410", srv.url_for("/doc/gone")), publish_to_docspec=False)
        assert r_410.outcome == "deleted" and r_410.records[0].tombstone_reason == "http_410"

        # Max-bytes enforcement -> failed
        srv.set_route("/doc/huge", body=b"X" * 4096, etag='"h1"')
        r_cap = runner.run(
            BulkSourceSpec("src-huge", srv.url_for("/doc/huge"), limits=BoundedLimits(max_bytes=512)),
            publish_to_docspec=False,
        )
        assert r_cap.outcome == "failed" and r_cap.records[0].error_code == "ACQ-MAX-BYTES"


def test_mid_crawl_paged_api_interruption_and_resume_skips_completed_pages(tmp_path) -> None:
    pages = {
        1: {"items": [{"id": "i1", "v": 1}, {"id": "i2", "v": 1}], "next_cursor": "c2"},
        2: {"items": [{"id": "i3", "v": 1}, {"id": "i4", "v": 1}], "next_cursor": "c3"},
        3: {"items": [{"id": "i5", "v": 1}, {"id": "i6", "v": 1}], "next_cursor": "c4"},
        4: {"items": [{"id": "i7", "v": 1}], "next_cursor": None},
    }
    fail_page_3 = True

    def api_handler(path_qs: str, _hdrs):
        p = 1
        if "cursor=c2" in path_qs:
            p = 2
        elif "cursor=c3" in path_qs:
            p = 3
        elif "cursor=c4" in path_qs:
            p = 4
        if p == 3 and fail_page_3:
            return 503, {"Retry-After": "1"}, b"upstream unavailable"
        body = json.dumps(pages[p], sort_keys=True).encode("utf-8")
        return 200, {"ETag": f'"api-p{p}-v1"', "Content-Type": "application/json"}, body

    with LocalFixtureServer() as srv:
        srv.set_route("/crawl", handler=api_handler)
        runner = AcquisitionRunner(tmp_path / "ws")
        spec = PagedApiSourceSpec("api-crawl", srv.url_for("/crawl"), cursor_kind="cursor", version_field="v")

        # Run 1 stops cleanly on Page 3 503 while retaining Pages 1 & 2 checkpoints
        r1 = runner.run(spec, publish_to_docspec=False)
        assert r1.outcome == "incomplete"
        assert {r.item_key for r in r1.snapshot_records} == {"i1", "i2", "i3", "i4"}
        assert r1.cursor.completed_pages == (1, 2)
        root_att = r1.root_attempt_id

        # Heal Page 3 & clear HTTP log; Run 2 MUST NOT re-request Page 1 or Page 2!
        fail_page_3 = False
        srv.clear_requests()
        r2 = runner.run(spec, publish_to_docspec=False)
        assert r2.outcome == "retained"
        assert r2.root_attempt_id == root_att
        assert r2.metrics.reused_from_custody == 2
        assert r2.metrics.http_requests == 2  # ONLY page 3 & page 4 fetched!
        assert all("cursor=c3" in req["target"] or "cursor=c4" in req["target"] for req in srv.requests)
        assert {r.item_key for r in r2.snapshot_records} == {"i1", "i2", "i3", "i4", "i5", "i6", "i7"}
        assert all(r.root_attempt_id == r1.attempt_id or r.attempt_id == r2.attempt_id for r in r2.snapshot_records)


def test_delta_refresh_unchanged_zero_write_and_deletion_tombstones(tmp_path) -> None:
    docs = {
        "doc-1": (b"<doc>unchanged-content</doc>", '"d1-v1"', "v1"),
        "doc-2": (b"<doc>before-correction</doc>", '"d2-v1"', "v1"),
        "doc-3": (b"<doc>will-be-deleted</doc>", '"d3-v1"', "v1"),
    }

    with LocalFixtureServer() as srv:
        def update_routes(manifest_etag: str, keys: tuple[str, ...]):
            manifest = [
                {
                    "id": k,
                    "version_id": docs[k][2],
                    "url": f"/items/{k}.xml",
                    "rendition": "xml",
                    "published_at": "2026-11-14",
                }
                for k in keys
            ]
            srv.set_json("/manifest.json", {"items": manifest}, etag=manifest_etag)
            for k in keys:
                body, etag, _v = docs[k]
                srv.set_route(f"/items/{k}.xml", body=body, etag=etag, content_type="application/xml")

        update_routes('"m-v1"', ("doc-1", "doc-2", "doc-3"))

        runner = AcquisitionRunner(tmp_path / "ws")
        spec = VersionedDocumentSpec("ver-feed", manifest_url=srv.url_for("/manifest.json"))

        # Run 1: Initial acquisition of 3 items
        r1 = runner.run(spec, publish_to_docspec=False)
        assert r1.outcome == "retained"
        assert {r.item_key for r in r1.snapshot_records} == {"doc-1", "doc-2", "doc-3"}
        doc1_root = next(r.root_attempt_id for r in r1.snapshot_records if r.item_key == "doc-1")
        doc3_root = next(r.root_attempt_id for r in r1.snapshot_records if r.item_key == "doc-3")

        # Run 2: Completely unchanged manifest -> 0 bytes written, 0 scratch, zero item GETs
        srv.clear_requests()
        r2 = runner.run(spec, publish_to_docspec=False)
        assert r2.outcome == "unchanged"
        assert r2.metrics.check_budget(require_zero_write_on_unchanged=True) == []
        assert r2.metrics.bytes_written == 0 and r2.metrics.scratch_bytes == 0
        assert len(srv.requests) == 1 and srv.requests[0]["path"] == "/manifest.json"

        # Run 3: Small delta — doc-1 unchanged, doc-2 corrected, doc-3 deleted from manifest + 404
        docs["doc-2"] = (b"<doc>after-correction</doc>", '"d2-v2"', "v2")
        update_routes('"m-v2"', ("doc-1", "doc-2"))
        srv.set_route("/items/doc-3.xml", body=b"deleted", status=404)
        srv.clear_requests()

        r3 = runner.run(spec, publish_to_docspec=False)
        assert r3.outcome == "retained"
        # Minimal delta: fetched ONLY manifest + doc-2 (NEVER re-fetched doc-1!)
        requested_paths = [req["path"] for req in srv.requests]
        assert requested_paths == ["/manifest.json", "/items/doc-2.xml"]
        assert r3.metrics.reused_from_custody == 1

        by_key = {r.item_key: r for r in r3.snapshot_records}
        assert by_key["doc-1"].outcome == "retained" and by_key["doc-1"].root_attempt_id == doc1_root
        assert by_key["doc-2"].outcome == "retained" and by_key["doc-2"].source_version.version_id == "v2"
        assert by_key["doc-3"].outcome == "deleted"
        assert by_key["doc-3"].tombstone_reason == "absent_from_manifest"
        assert by_key["doc-3"].root_attempt_id == doc3_root
        assert by_key["doc-3"].source_version.version_id == "v1"


def test_measured_workload_io_amplification_within_budget(tmp_path) -> None:
    # Realistic ~48 KiB JSON page sweep + ~32 KiB XML bulk file verifying <= 2.5x amplification
    large_items = [{"id": f"rec-{i:04d}", "payload": f"data-block-{i}-" + ("A" * 420), "v": 1} for i in range(100)]
    bulk_xml = (b"<corpus>" + (b"<entry>payload-content-item-0123456789abcdef</entry>" * 700) + b"</corpus>")

    with LocalFixtureServer() as srv:
        srv.set_json("/big/api", {"items": large_items, "next_cursor": None}, etag='"big-api-1"')
        srv.set_route("/big/corpus.xml", body=bulk_xml, etag='"big-xml-1"', content_type="application/xml")

        runner = AcquisitionRunner(tmp_path / "ws")

        r_api = runner.run(PagedApiSourceSpec("big-api", srv.url_for("/big/api"), version_field="v"), publish_to_docspec=False)
        assert r_api.outcome == "retained"
        assert r_api.metrics.source_logical_bytes > 40_000
        assert r_api.metrics.io_amplification <= MAX_IO_AMPLIFICATION
        assert r_api.metrics.check_budget(max_amplification=MAX_IO_AMPLIFICATION) == []

        r_xml = runner.run(BulkSourceSpec("big-xml", srv.url_for("/big/corpus.xml")), publish_to_docspec=False)
        assert r_xml.outcome == "retained"
        assert r_xml.metrics.source_logical_bytes == len(bulk_xml)
        assert r_xml.metrics.io_amplification <= MAX_IO_AMPLIFICATION
        assert r_xml.metrics.check_budget(max_amplification=MAX_IO_AMPLIFICATION) == []


def test_end_to_end_docspec_managed_jobs_unchanged_delta_and_tombstone_queries(tmp_path) -> None:
    binary = _docspec_binary()
    docs = {
        "a": (b"<bill id='a'><title>Original Bill A</title></bill>", '"va1"', "v1"),
        "b": (b"<bill id='b'><title>Original Bill B</title></bill>", '"vb1"', "v1"),
    }

    with LocalFixtureServer() as srv:
        def sync_manifest(m_etag: str, keys: tuple[str, ...]) -> None:
            entries = [
                {"id": k, "version_id": docs[k][2], "url": f"/bills/{k}.xml", "rendition": "xml"}
                for k in keys
            ]
            srv.set_json("/bills/manifest.json", {"items": entries}, etag=m_etag)
            for k in keys:
                body, et, _ = docs[k]
                srv.set_route(f"/bills/{k}.xml", body=body, etag=et, content_type="application/xml")

        sync_manifest('"m1"', ("a", "b"))
        runner = AcquisitionRunner(tmp_path / "ws", dataset="acq_bills", operation_prefix="bills", docspec_binary=binary)
        spec = VersionedDocumentSpec("bills-src", manifest_url=srv.url_for("/bills/manifest.json"))

        # Run 1: Real DocSpec prepare_job -> prepare -> accept -> select
        r1 = runner.run(spec, publish_to_docspec=True)
        assert r1.outcome == "retained"
        assert r1.docspec_result is not None and r1.docspec_result["status"] == "succeeded"
        assert r1.docspec_result["manifest_profile"] == "urn:docspec:whole-job-completion:1"
        cand_1 = r1.docspec_result["candidate"]

        rows_1 = runner.query(
            r1.docspec_result,
            'SELECT item_key, outcome, source_version_id, locator_kind FROM "retained_acquisition_records" ORDER BY item_key',
        )
        assert rows_1 == [
            {"item_key": "a", "outcome": "retained", "source_version_id": "v1", "locator_kind": "xml_xpath"},
            {"item_key": "b", "outcome": "retained", "source_version_id": "v1", "locator_kind": "xml_xpath"},
        ]

        audits_1 = runner.query(
            r1.docspec_result,
            'SELECT count(*) AS n FROM "retained_visual_audits"',
        )
        assert audits_1[0]["n"] == 2

        # Run 2: Unchanged refresh -> 0 writes, skips DocSpec re-run, candidate stays identical
        r2 = runner.run(spec, publish_to_docspec=True)
        assert r2.outcome == "unchanged"
        assert r2.metrics.bytes_written == 0 and r2.metrics.scratch_bytes == 0
        assert r2.docspec_result["status"] == "skipped_unchanged"
        assert r2.docspec_result["candidate"] == cand_1

        # Run 3: Correct 'a' to v2 and explicitly delete 'b' -> successor DocSpec selection keeps tombstone row
        docs["a"] = (b"<bill id='a'><title>Amended Bill A</title></bill>", '"va2"', "v2")
        sync_manifest('"m2"', ("a",))
        srv.set_route("/bills/b.xml", body=b"gone", status=410)

        r3 = runner.run(spec, publish_to_docspec=True)
        assert r3.outcome == "retained"
        assert r3.docspec_result is not None and r3.docspec_result["status"] == "succeeded"
        assert r3.docspec_result["candidate"] != cand_1

        rows_3 = runner.query(
            r3.docspec_result,
            'SELECT item_key, outcome, source_version_id, tombstone_reason FROM "retained_acquisition_records" ORDER BY item_key',
        )
        assert rows_3 == [
            {"item_key": "a", "outcome": "retained", "source_version_id": "v2", "tombstone_reason": None},
            {"item_key": "b", "outcome": "deleted", "source_version_id": "v1", "tombstone_reason": "absent_from_manifest"},
        ]
