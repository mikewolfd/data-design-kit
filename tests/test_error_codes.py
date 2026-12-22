"""Bad input and failed tools reach callers with a code, and stay ValueErrors for callers that catch those."""

from __future__ import annotations

from collections.abc import Callable
import json
from pathlib import Path

import pytest

from ddk import cli
from ddk.adapters.docspec_schema import validate_physical_snapshot
from ddk.adapters.docspec_publication import validate_remote_publication_receipt
from ddk.arrow_mapping import typed_rows
from ddk.catalog import edition_sort_key
from ddk.docspec_file_inputs import parquet_directory_members
from ddk.documents import CodedError, DocumentError, apply_unified_patch, pointer_get
from ddk.evidence_locations import evidence_path
from ddk.federation_derive import parse_derivation_config
from ddk.fixtures import compare_rows
from ddk.locks import verify_remote_release_lock_pin
from ddk.quality import QualityResources

DATASET = {"properties": [{"name": "id", "logicalType": "integer", "required": True}]}


@pytest.mark.parametrize(("code", "call"), [
    ("DOC-POINTER-INVALID", lambda: pointer_get({}, "id")),
    ("DOC-PATCH-MISMATCH", lambda: apply_unified_patch(b"one\n", "--- a\n+++ b\n@@ -1 +1 @@\n-two\n+three\n")),
    ("REF-PATH-OUTSIDE-ROOT", lambda: evidence_path(Path("/evidence"), "../secret")),
    ("CATALOG-EDITION-INVALID", lambda: edition_sort_key("2022-2020")),
    ("CATALOG-FEDERATION", lambda: parse_derivation_config({"deriveJoins": "yes"})),
    ("DATA-FIXTURE-INVALID", lambda: compare_rows([], [], {"rows": "sorted"})),
    ("DATA-FIXTURE-INVALID", lambda: typed_rows([{"id": None}], DATASET)),
    ("QUALITY-REQUEST-INVALID", lambda: QualityResources.from_request({"maxBytes": 0})),
    ("DOCSPEC-BINDING", lambda: validate_physical_snapshot({})),
    ("DOCSPEC-BINDING", lambda: parquet_directory_members({"path": "relative", "files": []})),
    ("DOCSPEC-INVALID-RECEIPT", lambda: validate_remote_publication_receipt("publish", [])),
    ("LOCK-REMOTE-MISMATCH", lambda: verify_remote_release_lock_pin(b"{}", {}, expected_lock_sha256="0" * 64)),
])
def test_bad_input_has_a_code(code: str, call: Callable[[], object]) -> None:
    with pytest.raises(CodedError) as caught:
        call()
    assert caught.value.code == code
    assert isinstance(caught.value, ValueError)


@pytest.mark.parametrize(("error", "exit_code", "code"), [
    (DocumentError("CATALOG-FEDERATION", "The profile is invalid."), 1, "CATALOG-FEDERATION"),
    (CodedError("EXEC-NATIVE-UNAVAILABLE", "Install DuckDB."), 3, "EXEC-NATIVE-UNAVAILABLE"),
    (ValueError("A mistake in the code."), 3, "CLI-ERROR"),
])
def test_the_command_line_shows_the_code(
    error: ValueError, exit_code: int, code: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    def fail(_arguments: object) -> None:
        raise error

    monkeypatch.setattr(cli, "_execute", fail)
    assert cli.main(["check", "ddk.project.json", "--format", "json"]) == exit_code
    report = json.loads(capsys.readouterr().out)
    found = report["operationalErrors"] or report["checks"][0]["diagnostics"]
    assert [item["code"] for item in found] == [code]
