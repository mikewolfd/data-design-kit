"""The review warns about what would mislead a reader, and never stops a publication (DDK-PUBLICATION-002)."""

from __future__ import annotations

from hashlib import sha256
import json
import logging
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import catalog_review
from ddk.catalog_review import (ASSEMBLY, DISCOVERY, release_values, review_before_publishing, review_catalog,
                                shared_titles, shared_values)
from ddk.cli import main

ROOT = Path(__file__).resolve().parents[1]


def _column(name: str, description: str = "What it holds.", kind: str = "string", **more: Any) -> dict[str, Any]:
    return {"name": name, "logicalType": kind, "description": description, **more}


def _catalog(tables: dict[str, dict[str, Any]], **more: Any) -> dict[str, Any]:
    """Each table is a definition, plus the title and description a reader sees."""
    return {
        "id": "urn:example:catalog",
        "datasets": [{"alias": alias, "id": f"urn:example:{alias}", "title": table.get("title", f"About {alias}"),
                      "description": table.get("says", "")} for alias, table in tables.items()],
        "extensions": {ASSEMBLY: {
            "datasetDefinitions": {alias: {"properties": table.get("properties", [])} for alias, table in tables.items()},
            "disclosedDefinitionPaths": {alias: [[{"field": prop["name"]}] for prop in table.get("properties", [])]
                                         for alias, table in tables.items()},
            **more.pop("assembly", {}),
        }},
        **more,
    }


def _codes(findings: Any) -> list[str]:
    return [item["code"].removeprefix("CATALOG-REVIEW-") for item in findings]


WITNESSES = {"properties": [
    _column("witness_key", primaryKey=True),
    _column("superseded_by", "witness_key of the same person from a better source"),
]}


def test_a_clear_catalog_has_no_findings_and_every_finding_is_a_warning() -> None:
    clear = _catalog({"votes": {"says": "Current through March 1, 2026.", "properties": [
        _column("vote_id"), _column("absent_count", "Members who did not vote, including the Speaker.", "integer")]}})
    assert review_catalog(clear) == []
    unclear = review_catalog(_catalog({"votes": {"title": "vote_table"}}))
    assert [item["severity"] for item in unclear] == ["warning"]


def test_a_listed_group_of_values_that_sql_cannot_read() -> None:
    totals = {"name": "party_totals", "logicalType": "array", "items": {
        "logicalType": "object", "properties": [_column("party")]}}
    catalog = _catalog({"votes": {"properties": [_column("vote_id"), totals]}})
    paths = catalog["extensions"][ASSEMBLY]["disclosedDefinitionPaths"]["votes"]
    paths += [[], [{"field": "party_totals"}, {"each": True}, {"field": "party"}]]
    findings = review_catalog(catalog)
    assert _codes(findings) == ["COLUMN-UNREADABLE"]
    assert "`party_totals`" in findings[0]["message"] and "vote_id" not in findings[0]["message"]
    assert findings[0]["location"]["pointer"] == "/datasets/0"

    totals["description"] = "Totals by party. SQL can't read this column."
    assert review_catalog(catalog) == []
    del totals["description"], catalog["extensions"][ASSEMBLY]["disclosedDefinitionPaths"]
    assert review_catalog(catalog) == []  # A local catalog hides nothing.


def test_a_column_without_a_type_is_not_called_unreadable() -> None:
    untyped = {"name": "chamber", "description": "House or Senate."}
    catalog = _catalog({"votes": {"properties": [_column("vote_id"), untyped]}})
    findings = review_catalog(catalog)
    assert _codes(findings) == ["COLUMN-UNTYPED"]
    assert "`chamber`" in findings[0]["message"] and "vote_id" not in findings[0]["message"]
    untyped["logicalType"] = "string"
    assert review_catalog(catalog) == []


@pytest.mark.parametrize(("says", "expected"), [
    ("Current through Public Law 119-73. Later: current through Public Law 119-102.", ["NOTES-CONFLICT"]),
    ("Starts with the 108th Congress. Starts in the 119th Congress.", ["NOTES-CONFLICT"]),
    ("Current through Public Laws 119-102 and 119-138. Current through Public Law 119-102.", []),
    ("Current through March 1, 2026. Starts on July 13, 2025.", []),
])
def test_notes_that_disagree(says: str, expected: list[str]) -> None:
    assert _codes(review_catalog(_catalog({"laws": {"says": says}}))) == expected


@pytest.mark.parametrize(("column", "value", "expected"), [
    ("release_point", "119-102", ["NOTES-OUTDATED"]),
    ("release_point", "119-73", []),
    ("release_point", "third edition", []),  # Not the same kind of value, so nothing to compare.
    ("law", "119-102", []),  # Not a column that says how far the data goes.
])
def test_a_note_that_the_data_has_moved_past(column: str, value: str, expected: list[str]) -> None:
    catalog = _catalog({"laws": {"says": "Current through Public Law 119-73.", "properties": [_column(column)]}})
    assert _codes(review_catalog(catalog, constants={"laws": {column: value}})) == expected


def test_a_hidden_columns_value_is_never_repeated() -> None:
    catalog = _catalog({"laws": {"says": "Current through Public Law 119-73."}})
    assert review_catalog(catalog, constants={"laws": {"release_point": "119-102"}}) == []


@pytest.mark.parametrize(("title", "expected"), [
    ("The keyed document table: one row per document with its stable link_key", ["TITLE-JARGON"]),
    ("Organization cross-registry identifier crosswalk", ["TITLE-JARGON"]),
    ("x" * 71, ["TITLE-JARGON"]),
    ("", ["TITLE-MISSING"]),
    ("Senate spending tables, as printed", []),
    ("Key figures from hospital cost reports", []),
])
def test_titles(title: str, expected: list[str]) -> None:
    assert _codes(review_catalog(_catalog({"documents": {"title": title}}))) == expected


def test_a_shared_title_is_named_once_with_every_table() -> None:
    findings = shared_titles([("a/gao", "GAO reports"), ("b/gao", "GAO  Reports"), ("b/votes", "Votes")])
    assert _codes(findings) == ["TITLE-SHARED"]
    assert "a/gao, b/gao" in findings[0]["message"]


@pytest.mark.parametrize(("description", "expected"), [
    ("Comment count.", ["COUNT-UNEXPLAINED"]),
    ("Number of comments", ["COUNT-UNEXPLAINED"]),
    ("Comments posted to the docket. Withdrawn ones are left out.", []),
])
def test_a_count_says_what_it_counts(description: str, expected: list[str]) -> None:
    catalog = _catalog({"dockets": {"properties": [_column("comment_count", description, "integer")]}})
    assert _codes(review_catalog(catalog)) == expected


@pytest.mark.parametrize(("description", "expected"), [
    ("Distinct witness_key values linked to this organization.", ["COUNT-REPLACED"]),
    ("Distinct witness_key values. Superseded ones are left out.", []),
    ("Hearings this organization was named in.", []),
])
def test_a_count_column_over_replaced_rows(description: str, expected: list[str]) -> None:
    organizations = {"properties": [_column("appearance_count", description, "integer")]}
    findings = review_catalog(_catalog({"witnesses": WITNESSES, "organizations": organizations}))
    assert _codes(findings) == expected


@pytest.mark.parametrize(("sql", "expected"), [
    ("SELECT org, count(*) FROM w GROUP BY org", ["COUNT-REPLACED"]),
    ("SELECT org, count(*) FROM w -- superseded_by is ignored\nGROUP BY org", ["COUNT-REPLACED"]),
    ("SELECT org, count(*) FROM w WHERE superseded_by IS NULL GROUP BY org", []),
    ("SELECT org FROM w", []),
])
def test_a_saved_question_over_replaced_rows(sql: str, expected: list[str]) -> None:
    catalog = _catalog({"witnesses": WITNESSES}, recipes=[
        {"id": "top", "title": "Who sends the most?", "inputs": {"w": "witnesses"}, "sql": "queries/top.sql"}])
    assert _codes(review_before_publishing(catalog, {"queries/top.sql": sql.encode()})) == expected


def test_a_prepared_count_over_replaced_rows() -> None:
    records = [{"target": {"datasetId": "urn:example:witnesses"}, "preparedViews": [
        {"id": "by-org", "question": "Who sends the most?", "kind": "valueCounts", "field": [{"field": "org"}]}]}]
    catalog = _catalog({"witnesses": WITNESSES},
                       assembly={"projectExtensions": [{"extensions": {DISCOVERY: {"records": records}}}]})
    assert _codes(review_catalog(catalog)) == ["COUNT-REPLACED"]


def test_release_values_come_from_the_footer_only_when_every_row_agrees(tmp_path: Path) -> None:
    path = tmp_path / "laws.parquet"
    pq.write_table(pa.table({
        "release_point": ["119-102"] * 4, "as_of": ["a", "a", "a", "b"], "edition": ["1", "1", None, "1"],
        "name": ["same"] * 4,
    }), path, row_group_size=2)
    assert release_values(pq.read_metadata(path)) == {"release_point": "119-102"}
    assert shared_values([{"release_point": "1", "edition": "2"}, {"release_point": "1"}]) == {"release_point": "1"}
    assert shared_values([]) == release_values(object()) == {}


def test_a_mistake_in_the_review_is_reported_and_does_not_stop_the_release(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    def broken(*_args: Any, **_kwargs: Any) -> Any:
        raise KeyError("alias")

    monkeypatch.setattr(catalog_review, "review_catalog", broken)
    assert _codes(review_before_publishing({"id": "urn:example:catalog"}, {})) == ["INCOMPLETE"]
    assert "nothing was checked" in caplog.text


def test_the_log_says_how_many_findings_it_leaves_out(caplog: pytest.LogCaptureFixture) -> None:
    catalog = _catalog({f"t{index}": {"title": ""} for index in range(catalog_review.LOGGED_FINDINGS + 3)})
    with caplog.at_level(logging.WARNING, "ddk.review"):
        assert len(review_before_publishing(catalog, {})) == catalog_review.LOGGED_FINDINGS + 3
    assert "3 more are not shown here" in caplog.text


def test_publishing_warns_and_still_passes(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    store = tmp_path / "store"
    store.mkdir()
    pq.write_table(pa.table({"name": ["A", "B"], "release_point": ["119-102", "119-102"]}), store / "laws.parquet")
    data = (store / "laws.parquet").read_bytes()
    text = {"logicalType": "string", "physicalType": "Utf8", "description": "What it holds."}
    descriptor = {
        "dataset": "laws", "version": "1.0.0", "tables": [{
            "table_name": "laws", "role": "original", "origin": "publisher",
            "contract": {
                "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:example:laws", "version": "1.0.0",
                "name": "Laws", "status": "active",
                "schema": [{"name": "laws", "logicalType": "object", "businessName": "Popular names of laws",
                            "description": "Current through Public Law 119-73.",
                            "properties": [{"name": "name", **text}, {"name": "release_point", **text}]}]},
            "members": [{"remote_key": "laws.parquet", "sha256": sha256(data).hexdigest(),
                         "size": len(data), "rows": 2}],
        }],
    }
    (tmp_path / "laws.json").write_text(json.dumps(descriptor))
    code = main(["publish-external", str(tmp_path / "laws.json"), "-o", str(tmp_path / "out"),
                 "--owned-prefix", "s3://example", "--storage-root", str(store),
                 "--public-base-url", "https://example.org", "--format", "json"])
    printed = capsys.readouterr()
    report = json.loads(printed.out)
    assert (code, report["decision"]) == (0, "passed"), report
    review = next(item for item in report["checks"] if item["group"] == "catalog.review")
    assert (review["status"], review["required"]) == ("failed", False)
    assert _codes(review["diagnostics"]) == ["NOTES-OUTDATED"]
    assert printed.err == ""

    assert main(["review", f"one={tmp_path / 'out'}", f"two={tmp_path / 'out'}"]) == 0
    assert "one/laws, two/laws" in capsys.readouterr().out
