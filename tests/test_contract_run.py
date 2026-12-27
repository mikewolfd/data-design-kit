"""`ddk run` builds tables from contracts and binds the run to them (DDK-CATALOG-016)."""

from __future__ import annotations

from collections.abc import Callable
from hashlib import sha256
import json
import os
from pathlib import Path
import sys

import pyarrow.parquet as pq
import pytest

from ddk.cli import main
from ddk.contract_run import plan_tables, read_files, run_project, table_sql, write_job
from ddk.core import load_project
from ddk.docspec_recipe_gate import DEFAULT_DOCSPEC_GATE_LIMITS
from ddk.documents import CodedError, read_json, validate_document

# The project's own reader: every address stands for a CSV next to it.
READER = """
import json, sys
import pyarrow as pa, pyarrow.csv as pc, pyarrow.parquet as pq
asked = json.load(sys.stdin)
files = []
for index, file in enumerate(asked["files"]):
    rows = pc.read_csv(file["server"]["location"].rsplit("/", 1)[1], convert_options=pc.ConvertOptions(
        column_types={name: pa.string() for name in ("place", "name", "votes", "code")}))
    for name, value in file["read"].get("add", {}).items():
        rows = rows.append_column(name, pa.array([str(value)] * rows.num_rows))
    path = f"{asked['downloads']}/{index}.parquet"
    pq.write_table(rows, path)
    files.append({"path": path, "record": {"address": file["server"]["location"]}})
print(json.dumps({"files": files}))
"""


def _text(name: str, **more: object) -> dict:
    return {"name": name, "logicalType": "string", **more}


def _contract(name: str, properties: list[dict], build: dict, servers: list[dict]) -> dict:
    return {
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": f"urn:example:contract:{name}", "version": "1.0.0",
        "status": "active", "servers": servers,
        "schema": [{"name": name, "logicalType": "object", "properties": properties,
                    "customProperties": [{"vendor": "ddk", "property": "build", "value": build}]}],
    }


def _server(name: str, location: str, **read: object) -> dict:
    return {"server": name, "type": "api", "location": f"https://data.example.org/{location}",
            "customProperties": [{"vendor": "ddk", "property": "read", "value": read}]}


@pytest.fixture
def project(tmp_path: Path) -> Path:
    folder = tmp_path / "project"
    folder.mkdir()
    (folder / "read.py").write_text(READER)
    (folder / "places.csv").write_text("code,name\n01,Adams\n02,Berks\n")
    (folder / "votes-2020.csv").write_text("place,votes\nADAMS,10\nBERKS,20\nTOTAL,30\n")
    # The second year has its columns in the other order.
    (folder / "votes-2022.csv").write_text("votes,place\n7,ADAMS\n")
    (folder / "totals.sql").write_text("SELECT year, SUM(votes) AS votes FROM votes GROUP BY year")
    key = {"required": True, "primaryKey": True}
    contracts = {
        "places": _contract("places", [_text("Code", **key), _text("name", required=True)], {},
                            [_server("places", "places.csv")]),
        "votes": _contract(
            "votes",
            [{"name": "year", "logicalType": "integer", **key, "primaryKeyPosition": 1},
             _text("Code", **key, primaryKeyPosition=2, transformLogic='place."Code"'),
             {"name": "votes", "logicalType": "integer", "logicalTypeOptions": {"minimum": 1}}],
            {"join": {"place": {"name": "raw.place"}}, "where": "raw.place <> 'TOTAL'"},
            [_server("y2020", "votes-2020.csv", add={"year": 2020}), _server("y2022", "votes-2022.csv", add={"year": 2022})]),
        "totals": _contract("totals", [{"name": "year", "logicalType": "integer", **key},
                                       {"name": "votes", "logicalType": "integer"}],
                            {"sql": "totals.sql", "from": ["votes"]}, []),
    }
    for name, contract in contracts.items():
        if not contract["servers"]:
            del contract["servers"]
        (folder / f"{name}.odcs.json").write_text(json.dumps(contract))
    (folder / "product.odps.json").write_text(json.dumps({
        "apiVersion": "v1.1.0", "kind": "DataProduct", "id": "urn:example:product:votes", "version": "1.0.0",
        "name": "Votes", "status": "draft",
        "outputPorts": [{"name": name, "contractId": f"urn:example:contract:{name}", "version": "1.0.0"} for name in contracts],
    }))
    (folder / "project.ddk.json").write_text(json.dumps({
        "specVersion": "0.1", "kind": "project", "id": "urn:example:project:votes", "version": "1.0.0",
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {"id": "urn:example:catalog:votes"},
        "run": {
            "reader": [sys.executable, "read.py"], "columns": {"integer": "CAST({column} AS BIGINT)"},
            "joins": {"place": {"table": "places", "on": "upper(place.name) = {name}"}},
        },
        "artifacts": {
            **{name: {"kind": "dataset", "path": f"{name}.odcs.json", "object": name,
                      "catalogId": f"urn:example:dataset:{name}", "role": "derived"} for name in contracts},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
    }))
    return folder / "project.ddk.json"


def _edit(path: Path, change: Callable[[dict], object]) -> None:
    value = json.loads(path.read_text())
    change(value)
    path.write_text(json.dumps(value))



def _run(project: Path, output: Path, *tables: str) -> dict:
    binary = os.environ.get("DDK_DOCSPEC_BIN") or os.environ.get("DDK_DOCSPEC_BINARY")
    if not binary:
        pytest.skip("Select the DocSpec runtime binary via DDK_DOCSPEC_BIN or DDK_DOCSPEC_BINARY")
    return run_project(project, output, docspec=binary, limits=DEFAULT_DOCSPEC_GATE_LIMITS, tables=tables, timeout=120)


def test_a_table_is_built_after_the_tables_it_reads(project: Path) -> None:
    inventory = load_project(project)
    assert [table.name for table in plan_tables(inventory)] == ["places", "votes", "totals"]
    assert [table.name for table in plan_tables(inventory, ["votes"])] == ["places", "votes"]


def test_the_sql_comes_from_the_contract(project: Path) -> None:
    inventory = load_project(project)
    votes = plan_tables(inventory, ["votes"])[-1]
    assert table_sql(votes, inventory.projects[""].value["run"], ["a", "b"], inventory.permitted_roots) == (
        "SELECT arrow_cast(CAST(raw.year AS BIGINT), 'Int64') AS \"year\",\n"
        "  arrow_cast(place.\"Code\", 'Utf8') AS \"Code\",\n"
        "  arrow_cast(CAST(raw.votes AS BIGINT), 'Int64') AS \"votes\"\n"
        "FROM (SELECT * FROM a\nUNION ALL BY NAME SELECT * FROM b) raw\n"
        "LEFT JOIN places place ON upper(place.name) = raw.place\n"
        "WHERE (raw.place <> 'TOTAL')")


@pytest.mark.parametrize(("name", "build", "code"), [
    ("votes", {"join": {"plaice": {}}}, "CATALOG-RUN-SETTING"),
    ("votes", {"filter": "x"}, "CATALOG-RUN-SETTING"),
    ("totals", {"sql": "totals.sql", "where": "x"}, "CATALOG-RUN-SETTING"),
    ("totals", {"sql": "totals.sql", "from": ["nothing"]}, "CATALOG-RUN-TABLE-UNKNOWN"),
    ("totals", {"sql": "totals.sql", "from": ["totals"]}, "CATALOG-RUN-CYCLE"),
])
def test_a_plan_that_cannot_work_is_refused(project: Path, name: str, build: dict, code: str) -> None:
    """CASE-CATALOG-016-CYCLE and the other refusals that need no engine."""
    _edit(project.with_name(f"{name}.odcs.json"),
          lambda value: value["schema"][0]["customProperties"][0].update(value=build))
    with pytest.raises(CodedError) as caught:
        plan_tables(load_project(project))
    assert caught.value.code == code


def test_values_and_a_join_alias_reach_the_sql(project: Path) -> None:
    build = {"values": {"double": "2 * votes"}, "join": {"by_code": {"code": "raw.place"}}}
    _edit(project.with_name("votes.odcs.json"), lambda value: value["schema"][0]["customProperties"][0].update(value=build))
    _edit(project, lambda value: value["run"]["joins"].update(
        by_code={"table": "places", "as": "place", "on": 'place."Code" = {code}'}))
    inventory = load_project(project)
    sql = table_sql(plan_tables(inventory, ["votes"])[-1], inventory.projects[""].value["run"], ["a"], ())
    assert sql.endswith("FROM (SELECT *, 2 * votes AS double FROM (SELECT * FROM a) raw) raw\n"
                        'LEFT JOIN places place ON place."Code" = raw.place')
    _edit(project.with_name("votes.odcs.json"), lambda value: _set_join(value, {"name": "raw.place"}))
    with pytest.raises(CodedError, match="same name") as caught:
        plan_tables(load_project(project))
    assert caught.value.code == "CATALOG-RUN-SETTING"


def test_a_join_must_be_filled_in_exactly(project: Path) -> None:
    _edit(project.with_name("votes.odcs.json"),
          lambda value: _set_join(value, {"nom": "raw.place"}))
    inventory = load_project(project)
    with pytest.raises(CodedError, match="must set") as caught:
        table_sql(plan_tables(inventory, ["votes"])[-1], inventory.projects[""].value["run"], ["a"], ())
    assert caught.value.code == "CATALOG-RUN-SETTING"


def _set_join(contract: dict, values: dict) -> None:
    contract["schema"][0]["customProperties"][0]["value"]["join"]["place"] = values


@pytest.mark.parametrize(("program", "said"), [
    ("raise SystemExit('no such address')", "no such address"),
    ("print('{\"files\": []}')", "must answer"),
    ("print('{\"files\": [{\"path\": \"gone.parquet\", \"record\": {}}]}')", "does not exist"),
])
def test_a_reader_that_fails_or_answers_short_stops_the_run(project: Path, tmp_path: Path, program: str, said: str) -> None:
    """CASE-CATALOG-016-READER: a failed or incomplete download never becomes a smaller table."""
    project.with_name("read.py").write_text(program)
    inventory, output = load_project(project), tmp_path / "out"
    (output / "data").mkdir(parents=True)
    with pytest.raises(CodedError, match=said) as caught:
        read_files(inventory, plan_tables(inventory, ["places"]), output, refresh=False, timeout=60)
    assert caught.value.code == "CATALOG-RUN-READER"


def test_a_run_builds_the_tables_and_binds_them_to_their_contracts(project: Path, tmp_path: Path) -> None:
    """CASE-CATALOG-016-RUN: contracts become tables, and the catalog names the run and its checks."""
    output = tmp_path / "out"
    report = _run(project, output)
    assert report["decision"] == "passed", report
    tables = report["metadata"]["run"]["tables"]
    assert {name: table["rows"] for name, table in tables.items()} == {"places": 2, "votes": 3, "totals": 2}
    assert (tables["votes"]["read"], tables["votes"]["unmatched"]) == ({"y2020": 3, "y2022": 1}, {"place": 0})
    assert pq.read_table(output / "data/votes.parquet").to_pylist() == [
        {"year": 2020, "Code": "01", "votes": 10}, {"year": 2020, "Code": "02", "votes": 20},
        {"year": 2022, "Code": "01", "votes": 7}]
    assert pq.read_table(output / "data/totals.parquet").to_pylist() == [{"year": 2020, "votes": 30}, {"year": 2022, "votes": 7}]
    assert [row["address"] for row in json.loads((output / "data/votes.downloads.json").read_text())] == [
        "https://data.example.org/votes-2020.csv", "https://data.example.org/votes-2022.csv"]
    catalog = read_json(output / "catalog/catalog.ddk.json").value
    [run] = catalog["runs"]
    assert (run["production"], run["outcome"], len(run["outputs"])) == ("contract-run", "succeeded", 3)
    assert catalog["checks"] and {check["status"] for check in catalog["checks"]} == {"passed"}


def test_a_broken_rule_leaves_no_catalog_and_names_the_table(project: Path, tmp_path: Path) -> None:
    """CASE-CATALOG-016-BROKEN-RULE: tables that break a rule are set aside, with the count."""
    output = tmp_path / "out"
    assert _run(project, output)["decision"] == "passed"
    project.with_name("votes-2022.csv").write_text("votes,place\n0,ADAMS\n")
    report = _run(project, output)
    assert report["decision"] == "failed"
    found = [item for check in report["checks"] for item in check["diagnostics"]]
    assert [item["code"] for item in found] == ["CATALOG-QUALITY-FAILED"]
    assert "votes: " in found[0]["message"] and "observed 1 violation" in found[0]["message"]
    assert not (output / "catalog").exists() and not list((output / "data").glob("*.parquet"))
    assert (output / "failed/votes.parquet").exists()


@pytest.mark.parametrize("change", [{}, {"mustBeLessThan": 20}])
def test_a_run_follows_a_standard_comparison(project: Path, tmp_path: Path, change: dict) -> None:
    """CASE-CATALOG-012-QUALITY-COUNTERS: DocSpec works out the same comparisons and shares. One vote in three is 20."""
    rules = [{"id": "few_big", "type": "library", "metric": "invalidValues", "arguments": {"validValues": [7, 10]},
              "unit": "percent", "mustBeLessThan": 40, **change},
             {"id": "mean", "type": "sql", "query": "SELECT AVG(votes) FROM {object} -- all", "mustBeBetween": [12, 13]}]
    _edit(project.with_name("votes.odcs.json"), lambda value: next(
        item for item in value["schema"][0]["properties"] if item["name"] == "votes").setdefault("quality", []).extend(rules))
    assert _run(project, tmp_path / "out")["decision"] == ("failed" if change else "passed")


def _lists_rows(query: str, *tables: str) -> dict:
    return {"type": "sql", "query": f"SELECT COUNT(*) FROM ({query}) AS wrong_rows", "mustBe": 0,
            "customProperties": [{"vendor": "ddk", "property": "wrongRows", "value": {"from": list(tables)}}]}


def _expect_steady_votes(project: Path) -> None:
    """A rule in the votes contract: a place may not lose more than a tenth of its votes, unless someone answered."""
    folder = project.parent
    (folder / "answers.csv").write_text("code,name\n99,A town that merged\n")
    answers = _contract("answers", [_text("Code", required=True, primaryKey=True), _text("name", required=True)], {},
                        [_server("answers", "answers.csv")])
    (folder / "answers.odcs.json").write_text(json.dumps(answers))
    _edit(folder / "product.odps.json", lambda value: value["outputPorts"].append(
        {"name": "answers", "contractId": answers["id"], "version": "1.0.0"}))
    _edit(project, lambda value: value["artifacts"].update(answers={
        "kind": "dataset", "path": "answers.odcs.json", "object": "answers",
        "catalogId": "urn:example:dataset:answers", "role": "derived"}))
    # Another table may use the same name for a rule of its own.
    _edit(folder / "places.odcs.json", lambda value: value["schema"][0].update(quality=[{
        "id": "steady_votes", **_lists_rows("SELECT 1 AS n WHERE false")}]))
    _edit(folder / "votes.odcs.json", lambda value: value["schema"][0].update(quality=[{
        "id": "steady_votes", **_lists_rows("""
            SELECT later."Code", later.year, later.votes, earlier.votes AS votes_before
            FROM ${object} later JOIN ${object} earlier ON earlier."Code" = later."Code" AND earlier.year = later.year - 2
            WHERE later.votes < earlier.votes * 0.9 AND later."Code" NOT IN (SELECT "Code" FROM answers) -- answered
            """, "answers")}]))


def test_a_rule_can_list_the_wrong_rows_until_each_has_an_answer(project: Path, tmp_path: Path) -> None:
    """CASE-CATALOG-016-ROWS: the report names each row, and an answer in a table of its own settles it."""
    _expect_steady_votes(project)
    assert [table.name for table in plan_tables(load_project(project), ["votes"])] == ["places", "answers", "votes"]
    output = tmp_path / "out"
    report = _run(project, output)
    assert report["decision"] == "failed"
    found = {item["code"]: item["message"] for check in report["checks"] for item in check["diagnostics"]}
    assert "votes/steady_votes" in {check["subject"] for check in report["checks"]}
    assert found["CATALOG-RUN-ROWS"] == "Code 01, votes 7, votes_before 10, year 2022"
    assert "'steady_votes' observed 1 violation" in found["CATALOG-QUALITY-FAILED"]
    assert not (output / "catalog").exists()
    project.with_name("answers.csv").write_text("code,name\n01,Adams lost a town\n")
    assert _run(project, output)["decision"] == "passed"


@pytest.mark.parametrize("change", [
    {"query": "SELECT COUNT(*) FROM places"}, {"query": "SELECT COUNT(*) FROM () AS wrong_rows"}, {"mustBe": 5},
    {"mustBeLessThan": 5},
    {"customProperties": [{"vendor": "ddk", "property": "wrongRows", "value": {"from": "places"}}]},
    {"customProperties": [{"vendor": "ddk", "property": "wrongRows", "value": {"limit": 5}}]},
])
def test_a_rule_that_lists_rows_must_be_whole(project: Path, tmp_path: Path, change: dict) -> None:
    _edit(project.with_name("votes.odcs.json"),
          lambda value: value["schema"][0].update(quality=[{**_lists_rows("SELECT 1"), **change}]))
    inventory = load_project(project)
    with pytest.raises(CodedError, match="lists the wrong rows") as refused:
        write_job(inventory, plan_tables(inventory), dict.fromkeys(("places", "votes"), [tmp_path / "raw.parquet"]), tmp_path)
    assert refused.value.code == "CATALOG-RUN-RULE"


def _property(contract: dict, name: str) -> dict:
    return next(item for item in contract["schema"][0]["properties"] if item["name"] == name)


def test_a_column_rule_that_lists_rows_is_read_like_a_table_rule(project: Path, tmp_path: Path) -> None:
    """The table it names is built first, its rows are shown, and another shape is refused."""
    rule = {"id": "known", **_lists_rows('SELECT {property} FROM {object} WHERE {property} NOT IN (SELECT 10 FROM places)', "places")}
    _edit(project.with_name("totals.odcs.json"), lambda value: _property(value, "votes").update(quality=[rule]))
    report = _run(project, tmp_path / "out", "totals")
    found = [item["message"] for check in report["checks"] for item in check["diagnostics"] if item["code"] == "CATALOG-RUN-ROWS"]
    assert found == ["votes 30", "votes 7"]
    _edit(project.with_name("totals.odcs.json"), lambda value: _property(value, "votes")["quality"][0].update(query="SELECT 0"))
    with pytest.raises(CodedError, match="lists the wrong rows") as refused:
        _run(project, tmp_path / "out", "totals")
    assert refused.value.code == "CATALOG-RUN-RULE"


@pytest.mark.parametrize("ids", [("same", "same"), (None, None), ("read_all", "read_places_raw_0"), ("unmatched_votes_place", "rows_same")])
@pytest.mark.parametrize("votes", [4, 3])
def test_a_rule_may_have_any_name_in_any_table(project: Path, tmp_path: Path, ids: tuple, votes: int) -> None:
    """Each table's own rule is the one that counts: two places, and three votes."""
    for table, name, rows in zip(("places", "votes"), ids, (2, votes)):
        rule = {"metric": "rowCount", "mustBe": rows, **({"id": name} if name else {})}
        _edit(project.with_name(f"{table}.odcs.json"), lambda value: value["schema"][0].update(quality=[rule]))
    report = _run(project, tmp_path / "out")
    failed = [item["message"].split(":")[0] for check in report["checks"] for item in check["diagnostics"]]
    assert (report["decision"], failed) == (("passed", []) if votes == 3 else ("failed", ["votes"]))
    assert report["metadata"]["run"]["tables"]["votes"]["read"] == {"y2020": 3, "y2022": 1}


@pytest.mark.parametrize("where", ["reader", "sql"])
def test_nan_stops_the_run(project: Path, tmp_path: Path, where: str) -> None:
    """CASE-CATALOG-016-NAN: beside a single other number, NaN is read as that number and would pass every rule."""
    if where == "reader":
        script = project.with_name("read.py")
        script.write_text(script.read_text().replace(
            "    path = f", '    rows = rows.append_column("share", pa.array([float("nan")] + [0.5] * (rows.num_rows - 1)))\n    path = f'))
    column = {"name": "share", "logicalType": "number", "logicalTypeOptions": {"maximum": 1}}
    if where == "sql":
        column["transformLogic"] = "CASE WHEN raw.votes = '7' THEN CAST('NaN' AS DOUBLE) ELSE 0.5 END"
    _edit(project.with_name("votes.odcs.json"), lambda value: value["schema"][0]["properties"].append(column))
    with pytest.raises(CodedError, match="share") as caught:
        _run(project, tmp_path / "out")
    assert caught.value.code == "CATALOG-RUN-NAN"
    assert not (tmp_path / "out/catalog").exists() and not list((tmp_path / "out/data").glob("*.parquet"))


@pytest.mark.parametrize(("physical", "code"), [("DECIMAL(12,2)", None), ("DOUBLE", "CATALOG-RUN-TYPE")])
def test_a_sql_file_must_write_the_decimals_that_the_contract_declares(
        project: Path, tmp_path: Path, physical: str, code: str | None) -> None:
    """As a float, 8.62 is not the decimal 8.62, so the wrong declaration would break a rule that holds."""
    project.with_name("totals.sql").write_text(
        "SELECT year, SUM(votes) AS votes, CAST('8.62' AS DECIMAL(12,2)) AS cost FROM votes GROUP BY year")
    _edit(project.with_name("totals.odcs.json"), lambda value: value["schema"][0]["properties"].append(
        {"name": "cost", "logicalType": "number", "physicalType": physical, "logicalTypeOptions": {"maximum": 8.62},
         "quality": [{"id": "known", "metric": "invalidValues", "mustBe": 0, "arguments": {"validValues": [8.62]}}]}))
    if code is None:
        assert _run(project, tmp_path / "out")["decision"] == "passed"
        return
    with pytest.raises(CodedError, match="totals.cost") as caught:
        _run(project, tmp_path / "out")
    assert caught.value.code == code


@pytest.mark.parametrize(("physical", "code"), [("DECIMAL(12,2)", None), ("DOUBLE", "CATALOG-RUN-TYPE")])
def test_a_field_of_an_object_must_have_its_declared_decimals(
        project: Path, tmp_path: Path, physical: str, code: str | None) -> None:
    """A field's rules are written in its declared type too, so 8.62 would break a limit of 8.62."""
    project.with_name("totals.sql").write_text(
        "SELECT year, SUM(votes) AS votes, named_struct('paid', CAST('8.62' AS DECIMAL(12,2))) AS cost FROM votes GROUP BY year")
    _edit(project.with_name("totals.odcs.json"), lambda value: value["schema"][0]["properties"].append(
        {"name": "cost", "logicalType": "object", "properties": [
            {"name": "paid", "logicalType": "number", "physicalType": physical, "logicalTypeOptions": {"maximum": 8.62}}]}))
    if code is None:
        assert _run(project, tmp_path / "out")["decision"] == "passed"
        return
    with pytest.raises(CodedError, match="totals.cost.paid") as caught:
        _run(project, tmp_path / "out")
    assert caught.value.code == code


def test_a_row_that_a_join_misses_is_counted(project: Path, tmp_path: Path) -> None:
    project.with_name("votes-2022.csv").write_text("votes,place\n7,ADAMZ\n")
    report = _run(project, tmp_path / "out")
    assert report["decision"] == "failed"
    assert report["metadata"]["run"]["tables"]["votes"]["unmatched"] == {"place": 1}


def test_a_blank_key_warns_and_keeps_the_run(project: Path, tmp_path: Path) -> None:
    """CASE-CATALOG-016-BLANK-KEY: a key column that isn't required may hold blanks, and the report says how many."""
    contract = project.with_name("votes.odcs.json")
    _edit(contract, lambda value: _property(value, "Code").pop("required", None))
    project.with_name("votes-2022.csv").write_text("votes,place\n7,ADAMZ\n")
    report = _run(project, tmp_path / "out")
    assert report["decision"] == "passed", report
    found = [item for check in report["checks"] for item in check["diagnostics"] if item["code"] == "CATALOG-RUN-BLANK-KEY"]
    assert [(item["severity"], "required: 1." in item["message"]) for item in found] == [("warning", True)]
    assert (tmp_path / "out/data/votes.parquet").exists()


def test_one_empty_file_stops_the_run(project: Path, tmp_path: Path) -> None:
    """The other year still has rows, so only the count for each file can show the loss."""
    project.with_name("votes-2022.csv").write_text("votes,place\n")
    with pytest.raises(CodedError, match=r"votes \(file y2022\)") as caught:
        _run(project, tmp_path / "out")
    assert caught.value.code == "CATALOG-RUN-EMPTY"


def test_an_empty_table_stops_the_run(project: Path, tmp_path: Path) -> None:
    """CASE-CATALOG-016-EMPTY: no rows means no broken rows, so an empty table must fail by itself."""
    project.with_name("places.csv").write_text("code,name\n")
    with pytest.raises(CodedError) as caught:
        _run(project, tmp_path / "out", "places")
    assert caught.value.code == "CATALOG-RUN-EMPTY"
    assert not (tmp_path / "out/catalog").exists()


def test_the_command_reports_the_code(project: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    limits = tmp_path / "limits.json"
    limits.write_text(json.dumps(DEFAULT_DOCSPEC_GATE_LIMITS))
    code = main(["run", str(project), "nothing", "--output", str(tmp_path / "out"), "--docspec", sys.executable,
                 "--limits", str(limits)])
    assert code != 0
    assert "CATALOG-RUN-TABLE-UNKNOWN" in capsys.readouterr().out


def _compared(project: Path, tmp_path: Path, votes: str) -> tuple[Path, Path]:
    """A finished first release, and a project whose 2022 file has since changed."""
    for name, groups in {"places": [], "votes": ["year"], "totals": ["year"]}.items():
        _edit(project.with_name(f"{name}.odcs.json"),
              lambda value: value["schema"][0]["customProperties"][0]["value"].update(compare=groups))
    released = tmp_path / "released"
    assert _run(project, tmp_path / "first")["decision"] == "passed"
    (tmp_path / "first/data").rename(released)
    project.with_name("votes-2022.csv").write_text(votes)
    return project, released


def _again(project: Path, tmp_path: Path, released: Path, *accept: dict) -> dict:
    binary = os.environ.get("DDK_DOCSPEC_BIN") or os.environ.get("DDK_DOCSPEC_BINARY")
    return run_project(project, tmp_path / "out", docspec=binary, limits=DEFAULT_DOCSPEC_GATE_LIMITS, timeout=120,
                       previous=released, acceptances=accept)


def test_a_run_fails_when_a_table_moved_away_from_the_one_readers_have(project: Path, tmp_path: Path) -> None:
    """CASE-CATALOG-016-PREVIOUS: 70 votes break no rule, and only the released table shows they were 7."""
    project, released = _compared(project, tmp_path, "votes,place\n70,ADAMS\n")
    report = _again(project, tmp_path, released)
    assert report["decision"] == "failed" and not validate_document(report)
    found = {check["subject"]: [item["code"] for item in check["diagnostics"]]
             for check in report["checks"] if check["group"] == "impact.data"}
    assert found == {"places": [], "votes": ["IMPACT-DATA-SHIFT"], "totals": ["IMPACT-DATA-SHIFT"]}
    assert (tmp_path / "out/failed/votes.parquet").exists() and not (tmp_path / "out/catalog").exists()

    def accept(name: str) -> dict:
        return {"base": sha256((released / f"{name}.parquet").read_bytes()).hexdigest(),
                "accept": [{"rule": "IMPACT-DATA-SHIFT", "column": "votes", "group": {"year": 2022}, "reason": "Recount"}]}

    report = _again(project, tmp_path, released, accept("votes"), accept("totals"))
    assert report["decision"] == "passed"
    assert report["metadata"]["run"]["compared"]["votes"]["accepted"][0]["reason"] == "Recount"
    assert (tmp_path / "out/data/votes.parquet").exists()


def test_a_table_that_readers_do_not_have_yet_is_not_called_compared(project: Path, tmp_path: Path) -> None:
    project, released = _compared(project, tmp_path, "votes,place\n7,ADAMS\n")
    (released / "totals.parquet").unlink()
    report = _again(project, tmp_path, released)
    status = {check["subject"]: check["status"] for check in report["checks"] if check["group"] == "impact.data"}
    assert (report["decision"], status) == ("passed", {"places": "passed", "votes": "passed", "totals": "not_run"})


def test_a_comparison_that_cannot_work_stops_before_anything_is_built(project: Path, tmp_path: Path) -> None:
    released = tmp_path / "released"
    released.mkdir()

    def refused(previous: Path, *accept: dict) -> str:
        with pytest.raises(CodedError) as caught:
            run_project(project, tmp_path / "out", docspec=sys.executable, limits=DEFAULT_DOCSPEC_GATE_LIMITS,
                        tables=["places"], previous=previous, acceptances=accept)
        return caught.value.code

    assert refused(released) == "CATALOG-RUN-SETTING"
    _edit(project.with_name("places.odcs.json"),
          lambda value: value["schema"][0]["customProperties"][0]["value"].update(compare=[]))
    assert refused(released) == "CATALOG-RUN-PREVIOUS"
    assert refused(tmp_path / "out/data") == "CATALOG-RUN-PREVIOUS"
    (released / "places.parquet").write_bytes(b"anything")
    assert refused(released, {"base": "0" * 64, "accept": []}) == "CATALOG-RUN-ACCEPT"
