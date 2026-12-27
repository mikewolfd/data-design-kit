"""Comparing two versions of a table (DDK-IMPACT-005). Every expected result here is worked out by hand."""

from __future__ import annotations

from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import table_compare
from ddk.cli import main
from ddk.documents import CodedError, DocumentError, ResourceLimit, validate_document
from ddk.table_compare import Finding, compare_tables, comparison_diagnostics

GROUPS = ("state", "year")


def _rows() -> list[dict[str, Any]]:
    """Two states and two years, with ten places in each. A place's ballots are 100, 110, ... 190."""
    return [
        {"state": state, "year": year, "place": f"{state}{place}", "ballots": 100 + 10 * place,
         "rate": 0.5, "drop_boxes": None if place < 5 else 2, "open": True, "note": "ok"}
        for state in ("ME", "PA") for year in (2020, 2024) for place in range(10)
    ]


def _write(path: Path, rows: list[dict[str, Any]], schema: pa.Schema | None = None) -> Path:
    pq.write_table(pa.Table.from_pylist(rows, schema=schema or pa.Table.from_pylist(_rows()).schema), path)
    return path


def _compare(tmp_path: Path, rows: list[dict[str, Any]], **options: Any) -> table_compare.Comparison:
    return compare_tables(_write(tmp_path / "old.parquet", _rows()), _write(tmp_path / "new.parquet", rows),
                          groups=GROUPS, **options)


def _in(row: dict[str, Any], state: str, year: int) -> bool:
    return (row["state"], row["year"]) == (state, year)


def _found(result: table_compare.Comparison) -> list[tuple[str, str | None, dict[str, Any]]]:
    return [(item.rule, item.column, dict(item.group)) for item in result.findings]


PA_2024 = {"state": "PA", "year": 2024}


def test_the_same_rows_in_another_order_are_no_difference(tmp_path: Path) -> None:
    result = _compare(tmp_path, _rows()[::-1])
    assert result.findings == () and result.compared_groups == 4


def test_a_lost_state_and_year_is_found_when_every_other_row_is_right(tmp_path: Path) -> None:
    result = _compare(tmp_path, [row for row in _rows() if not _in(row, "PA", 2024)])
    assert _found(result) == [("IMPACT-DATA-GROUP-LOST", None, PA_2024)]


@pytest.mark.parametrize(("change", "rules", "column"), [
    ({"ballots": None}, ["IMPACT-DATA-BLANK"], "ballots"),
    ({"note": ""}, ["IMPACT-DATA-BLANK"], "note"),
    ({"ballots": 0}, ["IMPACT-DATA-ZERO", "IMPACT-DATA-SHIFT"], "ballots"),
    ({"open": False}, ["IMPACT-DATA-ZERO", "IMPACT-DATA-SHIFT"], "open"),
    ({"rate": 50.0}, ["IMPACT-DATA-SHIFT"], "rate"),
    ({"rate": -0.5}, ["IMPACT-DATA-SHIFT"], "rate"),
])
def test_one_changed_column_in_one_group(tmp_path: Path, change: dict[str, Any], rules: list[str], column: str) -> None:
    result = _compare(tmp_path, [{**row, **change} if _in(row, "PA", 2024) else row for row in _rows()])
    assert _found(result) == [(rule, column, PA_2024) for rule in rules]


def test_blanks_stored_as_zero_are_found(tmp_path: Path) -> None:
    result = _compare(tmp_path, [{**row, "drop_boxes": row["drop_boxes"] or 0} for row in _rows()])
    assert {(item.rule, item.column) for item in result.findings} == {
        (f"IMPACT-DATA-{rule}", "drop_boxes") for rule in ("ZERO", "FILLED", "SHIFT")}
    assert len(result.findings) == 12


def test_blanks_that_were_filled_in_are_found(tmp_path: Path) -> None:
    result = _compare(tmp_path, [{**row, "drop_boxes": row["drop_boxes"] or 2} for row in _rows()])
    assert {(item.rule, item.column) for item in result.findings} == {("IMPACT-DATA-FILLED", "drop_boxes")}
    assert len(result.findings) == 4


def test_repeated_rows_are_found(tmp_path: Path) -> None:
    result = _compare(tmp_path, _rows() + [row for row in _rows() if _in(row, "ME", 2020)])
    assert _found(result) == [("IMPACT-DATA-ROWS", None, {"state": "ME", "year": 2020})]


def test_an_average_at_the_tolerance_passes_and_above_it_fails(tmp_path: Path) -> None:
    def scaled(factor: float) -> list[dict[str, Any]]:
        return [{**row, "rate": row["rate"] * factor} for row in _rows()]

    assert _compare(tmp_path, scaled(1.125), limits=table_compare.Tolerance(values=0.125)).findings == ()
    assert len(_compare(tmp_path, scaled(1.25), limits=table_compare.Tolerance(values=0.125)).findings) == 4


def test_new_groups_and_columns_are_reported_but_do_not_fail(tmp_path: Path) -> None:
    rows = [{**row, "extra": 1} for row in _rows() + [{**_rows()[0], "year": 2026}]]
    old = _write(tmp_path / "old.parquet", _rows())
    pq.write_table(pa.Table.from_pylist(rows), tmp_path / "new.parquet")
    result = compare_tables(old, tmp_path / "new.parquet", groups=GROUPS)
    assert (result.findings, result.added_columns, result.added_groups) == ((), ("extra",), 1)


def test_a_lost_column_and_a_new_type_are_found_but_a_wider_number_is_not(tmp_path: Path) -> None:
    rows = [{**{k: v for k, v in row.items() if k != "note"}, "ballots": float(row["ballots"]), "rate": "0.5"}
            for row in _rows()]
    pq.write_table(pa.Table.from_pylist(rows), tmp_path / "new.parquet")
    result = compare_tables(_write(tmp_path / "old.parquet", _rows()), tmp_path / "new.parquet", groups=GROUPS)
    assert {(item.rule, item.column) for item in result.findings} == {
        ("IMPACT-DATA-COLUMN-LOST", "note"), ("IMPACT-DATA-TYPE", "rate")}


def test_an_empty_table_is_one_finding(tmp_path: Path) -> None:
    assert _found(_compare(tmp_path, [])) == [("IMPACT-DATA-ROWS", None, {})]


def test_nan_is_blank_in_values_and_in_groups(tmp_path: Path) -> None:
    schema = pa.schema([("year", pa.float64()), ("rate", pa.float64())])
    nan = float("nan")
    old = _write(tmp_path / "old.parquet", [{"year": nan, "rate": 0.5}, {"year": 2024.0, "rate": 0.5}], schema)
    same = _write(tmp_path / "same.parquet", [{"year": None, "rate": 0.5}, {"year": 2024.0, "rate": 0.5}], schema)
    blank = _write(tmp_path / "blank.parquet", [{"year": nan, "rate": 0.5}, {"year": 2024.0, "rate": nan}], schema)
    assert compare_tables(old, same, groups=["year"]).findings == ()
    assert [item.rule for item in compare_tables(old, blank, groups=["year"]).findings] == ["IMPACT-DATA-BLANK"]


KEYS = ("place", "year")
LOOSE = table_compare.Tolerance(rows=0.5, filled=0.5, values=0.5)
A_ROW = {"place": "PA3", "year": 2024}


def _with(change: dict[str, Any]) -> list[dict[str, Any]]:
    """The rows with one of them changed."""
    return [{**row, **change} if A_ROW.items() <= row.items() else row for row in _rows()]


@pytest.mark.parametrize(("change", "message"), [
    ({"ballots": 131}, "130 is now 131"),
    ({"ballots": None}, "130 is now None"),
    ({"drop_boxes": 0}, "None is now 0"),
    ({"rate": 0.500001}, "0.5 is now 0.500001"),
    ({"open": False}, "True is now False"),
    ({"note": "OK"}, "'ok' is now 'OK'"),
])
def test_with_a_key_one_changed_value_is_found(tmp_path: Path, change: dict[str, Any], message: str) -> None:
    assert _compare(tmp_path, _with(change), limits=LOOSE).findings == ()
    [found] = _compare(tmp_path, _with(change)[::-1], keys=KEYS, limits=LOOSE).findings
    assert (found.rule, found.column, found.group) == ("IMPACT-DATA-CHANGED", *change, PA_2024)
    assert found.message == f"has 1 changed values, such as place PA3: {message}"


@pytest.mark.parametrize("change", [{"rate": 0.5 + 1e-16}, {"rate": 0.5 + 4e-10}, {}])
def test_with_a_key_the_order_of_a_sum_is_not_a_change(tmp_path: Path, change: dict[str, Any]) -> None:
    assert _compare(tmp_path, _with(change)[::-1], keys=KEYS).findings == ()


def test_with_a_key_a_replaced_row_is_found(tmp_path: Path) -> None:
    result = _compare(tmp_path, _with({"place": "PA99"}), keys=KEYS)
    assert _found(result) == [("IMPACT-DATA-KEY-LOST", None, PA_2024), ("IMPACT-DATA-KEY-NEW", None, PA_2024)]
    assert [item.message for item in result.findings] == [
        "has 1 rows that are gone, such as place PA3", "has 1 rows that are new, such as place PA99"]


def _pair(tmp_path: Path, old: pa.Table, new: pa.Table) -> list[tuple[str, str | None]]:
    for name, table in (("old", old), ("new", new)):
        pq.write_table(table, tmp_path / f"{name}.parquet")
    result = compare_tables(tmp_path / "old.parquet", tmp_path / "new.parquet", keys=["id"], limits=LOOSE)
    return [(item.rule, item.column) for item in result.findings]


@pytest.mark.parametrize(("old", "new", "far"), [
    (pa.int32(), pa.int64(), 3_000_000_000), (pa.int64(), pa.int32(), 7), (pa.int64(), pa.float64(), 2.5),
    (pa.int64(), pa.decimal128(12, 2), Decimal("2.50")), (pa.string(), pa.large_string(), "z"),
])
def test_rows_are_still_matched_when_the_key_gets_another_type(
        tmp_path: Path, old: pa.DataType, new: pa.DataType, far: Any) -> None:
    first = "a" if pa.types.is_string(old) else 1
    before = pa.table({"id": pa.array([first], old), "n": ["was"]})
    after = pa.table({"id": pa.array([first, far], new), "n": ["is", "is"]})
    found = _pair(tmp_path, before, after)
    assert {("IMPACT-DATA-KEY-NEW", None), ("IMPACT-DATA-CHANGED", "n")} <= set(found)


def test_a_key_that_fits_neither_type_is_a_finding(tmp_path: Path) -> None:
    before = pa.table({"id": pa.array([2**53 + 1], pa.int64()), "n": ["was"]})
    after = pa.table({"id": pa.array([0.5], pa.float64()), "n": ["is"]})
    assert ("IMPACT-DATA-TYPE", "id") in _pair(tmp_path, before, after)


@pytest.mark.parametrize(("kind", "was", "now", "changed"), [
    (pa.decimal128(18, 2), Decimal("1000000000.00"), Decimal("1000000000.50"), True),
    (pa.decimal128(18, 2), Decimal("5.00"), Decimal("5.00"), False),
    (pa.float64(), float("inf"), float("-inf"), True),
    (pa.float64(), float("inf"), float("inf"), False),
])
def test_an_exact_amount_and_an_infinite_one_are_compared_exactly(
        tmp_path: Path, kind: pa.DataType, was: Any, now: Any, changed: bool) -> None:
    before, after = (pa.table({"id": [1], "n": pa.array([value], kind)}) for value in (was, now))
    assert (("IMPACT-DATA-CHANGED", "n") in _pair(tmp_path, before, after)) is changed
    assert bool(_pair(tmp_path, before, after)) is changed


@pytest.mark.parametrize("keys", [["county"], ["place"], ["drop_boxes"]])
def test_a_key_must_exist_and_be_filled_and_unique(tmp_path: Path, keys: list[str]) -> None:
    with pytest.raises(DocumentError) as refused:
        _compare(tmp_path, _rows(), keys=keys)
    assert refused.value.code == "IMPACT-DATA-KEY"


def _accept(tmp_path: Path, *items: dict[str, Any]) -> dict[str, Any]:
    old = _write(tmp_path / "old.parquet", _rows())
    return {"base": sha256(old.read_bytes()).hexdigest(), "accept": list(items)}


def test_an_accepted_difference_covers_only_what_it_names(tmp_path: Path) -> None:
    rows = [row for row in _rows() if row["year"] != 2024]
    accepted = _accept(tmp_path, {"rule": "IMPACT-DATA-GROUP-LOST", "group": {"state": "PA"}, "reason": "Withdrawn"})
    result = _compare(tmp_path, rows, acceptances=accepted)
    assert _found(result) == [("IMPACT-DATA-GROUP-LOST", None, {"state": "ME", "year": 2024})]
    assert [rule.reason for _, rule in result.accepted] == ["Withdrawn"]


def test_an_accepted_difference_expires_with_its_base_file(tmp_path: Path) -> None:
    accepted = _accept(tmp_path, {"rule": "IMPACT-DATA-GROUP-LOST", "reason": "Withdrawn"}) | {"base": "0" * 64}
    result = _compare(tmp_path, [row for row in _rows() if row["year"] != 2024], acceptances=accepted)
    assert len(result.findings) == 2 and result.accepted == ()
    assert "IMPACT-DATA-ACCEPT-EXPIRED" in {item["code"] for item in comparison_diagnostics(result, "new")}


def test_an_accepted_difference_that_never_happens_is_a_warning(tmp_path: Path) -> None:
    accepted = _accept(tmp_path, {"rule": "IMPACT-DATA-ROWS", "reason": "Old note"})
    [line] = comparison_diagnostics(_compare(tmp_path, _rows(), acceptances=accepted), "new")
    assert (line["code"], line["severity"]) == ("IMPACT-DATA-ACCEPT-UNUSED", "warning")


@pytest.mark.parametrize("document", [
    [], {"accept": []}, {"base": "x", "accept": [{"rule": "IMPACT-DATA-ROWS"}]},
    {"base": "x", "accept": [{"rule": "IMPACT-DATA-ROWS", "reason": " "}]},
    {"base": "x", "accept": [{"rule": "IMPACT-DATA-ROWS", "reason": "Why", "groups": {}}]},
])
def test_an_accepted_difference_needs_a_reason(document: Any) -> None:
    with pytest.raises(DocumentError) as refused:
        table_compare.read_acceptances(document)
    assert refused.value.code == "IMPACT-DATA-ACCEPT"


def test_bad_input_is_refused_with_a_code(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    old = _write(tmp_path / "old.parquet", _rows())
    (tmp_path / "text.parquet").write_text("not parquet")
    with pytest.raises(DocumentError) as group:
        compare_tables(old, old, groups=["county"])
    with pytest.raises(DocumentError) as unreadable:
        compare_tables(old, tmp_path / "text.parquet")
    with pytest.raises(CodedError) as tolerance:
        compare_tables(old, old, limits=table_compare.Tolerance(values=1.0))
    assert [error.value.code for error in (group, unreadable, tolerance)] == [
        "IMPACT-DATA-GROUP", "IMPACT-DATA-UNREADABLE", "IMPACT-DATA-TOLERANCE"]
    monkeypatch.setattr(table_compare, "MAX_ROWS", 39)
    with pytest.raises(ResourceLimit):
        compare_tables(old, old)


def test_a_long_list_is_shortened_and_says_so() -> None:
    findings = tuple(Finding("IMPACT-DATA-BLANK", "is blank", "rate", {"year": year}) for year in range(8))
    result = table_compare.Comparison(findings, (), (), (), 0, 8, "a", "b")
    [line] = comparison_diagnostics(result, "new")
    assert line["message"].count("is blank") == 5 and line["message"].endswith("; and 3 more")


def test_the_command_fails_on_a_loss_and_passes_once_it_is_accepted(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    accept = tmp_path / "accept.json"
    accept.write_text(json.dumps(_accept(
        tmp_path, {"rule": "IMPACT-DATA-GROUP-LOST", "group": PA_2024, "reason": "Withdrawn by the state"})))
    new = _write(tmp_path / "new.parquet", [row for row in _rows() if not _in(row, "PA", 2024)])
    command = ["compare", str(tmp_path / "old.parquet"), str(new), "--group", "state", "--group", "year"]
    assert main([*command, "--format", "json"]) == 1
    report = json.loads(capsys.readouterr().out)
    assert not validate_document(report)
    [check] = report["checks"]
    assert [item["code"] for item in check["diagnostics"]] == ["IMPACT-DATA-GROUP-LOST"]
    assert main([*command, "--accept", str(accept)]) == 0
    assert "DDK passed" in capsys.readouterr().out
