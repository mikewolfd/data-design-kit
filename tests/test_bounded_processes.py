"""Programs that DDK starts must stop at their time and output limits (DDK-SAFE-003)."""

from __future__ import annotations

from pathlib import Path
import sys
from time import monotonic

import pytest

from ddk import catalog_query
from ddk.adapters import docspec_overlay
from ddk.adapters.docspec_overlay import DocSpecOverlayAdapter, ExternalOverlayError
from ddk.catalog_access import CatalogError


def _program(tmp_path: Path, body: str) -> Path:
    path = tmp_path / "docspec"
    path.write_text(f"#!{sys.executable}\nimport json, sys, time\n{body}\n", encoding="utf-8")
    path.chmod(0o755)
    return path


ANSWER_INIT = """
line = json.loads(sys.stdin.readline())
print(json.dumps({"id": line["id"], "ok": True}), flush=True)
sys.stdin.readline()
"""


def test_worker_that_stops_answering_is_ended_at_its_deadline(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(catalog_query, "_WORKER_GRACE_SECONDS", 1)
    worker = catalog_query._PersistentOwnerWorker(
        "key", _program(tmp_path, ANSWER_INIT + "time.sleep(60)"), {}, 1)
    started = monotonic()
    try:
        with pytest.raises(CatalogError, match="did not answer within 2 seconds") as refused:
            worker.call("run_sql", {})
        assert refused.value.code == "CATALOG-LOCAL-QUERY"
        assert monotonic() - started < 20
        worker.proc.wait(timeout=5)
        assert not worker.is_alive()
    finally:
        worker.close()


def test_worker_answer_over_the_limit_is_refused(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(catalog_query, "_WORKER_RESPONSE_CHARS", 1000)
    worker = catalog_query._PersistentOwnerWorker(
        "key", _program(tmp_path, ANSWER_INIT + "print('x' * 5000, flush=True)"), {}, 30)
    try:
        with pytest.raises(CatalogError, match="exceeds the response limit") as refused:
            worker.call("run_sql", {})
        assert refused.value.code == "CATALOG-LOCAL-QUERY"
    finally:
        worker.close()


@pytest.mark.parametrize(("body", "code", "status"), [
    ("time.sleep(60)", "timeout", 504),
    ("print('x' * 5000)", "inspection_failed", 500),
    ("print('{\"name\": 1, \"name\": 2}')", "inspection_failed", 500),
    ("sys.exit('412 upstream_mutated')", "upstream_mutated", 412),
])
def test_inspection_reports_each_failure_with_its_own_code(
    tmp_path: Path, monkeypatch, body: str, code: str, status: int
) -> None:
    monkeypatch.setattr(docspec_overlay, "_INSPECT_CAPTURE_BYTES", 1000)
    adapter = DocSpecOverlayAdapter(_program(tmp_path, body))
    with pytest.raises(ExternalOverlayError) as failed:
        adapter.inspect_external("s3://example/part.parquet", timeout=3)
    assert (failed.value.code, failed.value.status_code) == (code, status)
