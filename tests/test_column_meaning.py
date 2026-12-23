"""What numbers mean, and the rules that follow from it (DDK-POLICY-010). Counts are worked out by hand."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
from typing import Any

import pyarrow as pa
import pytest

from ddk.column_meaning import meaning_problems
from ddk.core import check_project
from ddk.odcs_sql_counters import compile_odcs_quality_counters

ROOT = Path(__file__).resolve().parents[1]
YEAR = {"name": "year", "logicalType": "integer", "primaryKey": True}
COMPLETE = {"unit": "ballots", "zero": "None were rejected.", "blank": "The county did not answer."}


def _column(meaning: Any = None, **more: Any) -> dict[str, Any]:
    said = {} if meaning is None else {"customProperties": [{"vendor": "ddk", "property": "meaning", "value": meaning}]}
    return {"name": "rejected", "logicalType": "integer", **said, **more}


def _problems(column: dict[str, Any]) -> list[str]:
    return list(meaning_problems(column, {"year": YEAR, "place": {"name": "place", "logicalType": "string"}}))


@pytest.mark.parametrize("column", [
    _column(COMPLETE),
    _column({"unit": "ballots", "zero": "never"}, required=True),
    _column({"unit": "dollars"}, required=True, logicalTypeOptions={"minimum": 1}),
    _column({"unit": "dollars"}, required=True, logicalTypeOptions={"exclusiveMinimum": 0}),
    _column({**COMPLETE, "unit": "share"}, logicalTypeOptions={"minimum": 0, "maximum": 1}),
    _column({**COMPLETE, "years": {"column": "year", "values": [2020, 2024]}}),
])
def test_a_column_that_says_enough(column: dict[str, Any]) -> None:
    assert _problems(column) == []


@pytest.mark.parametrize(("column", "said"), [
    (_column(), ["does not say what its numbers mean"]),
    (_column("ballots"), ["one meaning"]),
    (_column({}), ["unit", "zero", "blank"]),
    (_column({**COMPLETE, "unit": "share"}), ["maximum of 1"]),
    (_column({**COMPLETE, "unit": "share"}, logicalTypeOptions={"minimum": 0, "maximum": 100}), ["maximum of 1"]),
    (_column({**COMPLETE, "units": "x"}), ["unknown fields"]),
    (_column({**COMPLETE, "years": [2020]}), ["list of different whole numbers"]),
    (_column({**COMPLETE, "years": {"column": "year", "values": [2020, 2020]}}), ["list of different whole numbers"]),
    (_column({**COMPLETE, "years": {"column": "place", "values": [2020]}}), ["takes its years from place"]),
])
def test_what_a_column_leaves_unsaid(column: dict[str, Any], said: list[str]) -> None:
    found = _problems(column)
    assert len(found) == len(said) and all(part in text for part, text in zip(said, found))


def test_years_and_zero_are_counted_over_the_rows() -> None:
    """CASE-POLICY-010-YEARS: 2022 has no value, 2018 has one it should not, and one row is zero."""
    duckdb = pytest.importorskip("duckdb")
    column = _column({"unit": "ballots", "zero": "never", "blank": "x", "years": {"column": "year", "values": [2020, 2022, 2024]}})
    rules = compile_odcs_quality_counters({"properties": [YEAR | {"primaryKey": False}, column]}, "t", table_schema=None)
    assert rules["unmapped"] == []
    rows = pa.table({"year": [2018, 2020, 2020, 2022, 2024], "rejected": [5, 7, None, None, 0]})
    with duckdb.connect() as connection:
        connection.register("t", rows)
        [query] = rules["queries"]
        found = connection.execute(query["sql"])
        counts = dict(zip([item[0] for item in found.description], found.fetchone()))
    assert counts == {"rejected:zero": 1, "rejected:years": 1, "rejected:years-present": 1}


def test_a_meaning_that_cannot_be_counted_is_reported() -> None:
    column = _column({**COMPLETE, "years": {"column": "year", "values": ["2020"]}})
    rules = compile_odcs_quality_counters({"properties": [column]}, "t")
    assert [item["id"] for item in rules["unmapped"]] == ["rejected:years"]


def test_the_rule_names_each_thing_a_number_leaves_unsaid(tmp_path: Path) -> None:
    """CASE-POLICY-010-UNSTATED."""
    shutil.copytree(ROOT / "examples/commerce", tmp_path / "commerce")
    project, policy = tmp_path / "commerce/project.ddk.json", tmp_path / "commerce/policies/commerce.ddk.json"

    def check(**rule: Any) -> tuple[str, dict[str, Any]]:
        value = json.loads(policy.read_text())
        value["rules"] = [item for item in value["rules"] if item["id"] != "numbers"] + [
            {"id": "numbers", "check": "number-meaning", **rule}]
        policy.write_text(json.dumps(value))
        report = check_project(project)
        [found] = [item for item in report["checks"] if item["requirement"] == "DDK-POLICY-010"]
        return report["decision"], found

    decision, found = check(datasets=["orders"])
    assert (decision, found["status"]) == ("failed", "failed")
    assert {item["code"] for item in found["diagnostics"]} == {"POLICY-NUMBER-MEANING"}
    assert any("does not say what its numbers mean" in item["message"] for item in found["diagnostics"])
    decision, found = check(datasets=["orders"], severity="warning")
    assert (decision, found["status"], found["required"]) == ("passed", "failed", False)
    decision, found = check(datasets=["nothing"])  # The missing reference also fails its own check.
    assert (decision, found["status"]) == ("failed", "not_run")
