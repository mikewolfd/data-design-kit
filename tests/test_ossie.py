"""Ossie's words in DDK contracts, and a catalog written as an Ossie file (DDK-CATALOG-004)."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
from typing import Any

from jsonschema import Draft202012Validator
import pytest

from ddk.catalog_output import _definition_view
from ddk.cli import main
from ddk.column_semantics import AGGREGATIONS, FIELDS, GRANULARITIES, column_semantics, semantics_problems, synonyms_of
from ddk.core import check_project
from ddk.ossie import ASSEMBLY, OSSIE_VERSION, ossie_model

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / f"vendor/ossie/{OSSIE_VERSION}/ossie-schema.json").read_text())


def _semantics(value: Any, **more: Any) -> dict[str, Any]:
    return {"name": "column", "logicalType": "integer", **more,
            "customProperties": [{"vendor": "ddk", "property": "semantics", "value": value}]}


def _path(name: str) -> list[dict[str, Any]]:
    return [{"field": name}]


def _link(name: str, begins: str, ends: str, **more: Any) -> dict[str, Any]:
    (one, mine), (other, theirs) = begins.split("."), ends.split(".")
    return {"id": name, "source": {"dataset": one, "paths": [_path(mine)]},
            "target": {"dataset": other, "paths": [_path(theirs)]}, "match": "equal", "cardinality": "many_to_one",
            "nulls": "skip", "meaning": "Each vote was cast by one senator.", **more}


def _key(dataset: str, *names: str) -> dict[str, Any]:
    return {"dataset": dataset, "kind": "key", "fields": [{"path": _path(name), "virtual": False} for name in names]}


def _catalog(relationships: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "id": "urn:example:catalog", "identities": [_key("votes", "vote_id"), _key("senators", "id")],
        "relationships": relationships,
        "datasets": [
            {"alias": "votes", "id": "urn:example:votes", "title": "Senate votes", "description": "How senators voted.",
             "rowMeaning": "One senator's vote.", "context": {
                 "instructions": "Count votes, not rows.", "constraints": [{"constraint": "Never rank senators."}],
                 "verifiedStatements": [{"question": "Who voted yes?"}]}},
            {"alias": "senators", "id": "urn:example:senators"}],
        "extensions": {ASSEMBLY: {"datasetDefinitions": {
            "votes": {"synonyms": [{"synonym": "roll calls"}], "properties": [
                {"name": "vote_id", "logicalType": "string", "businessName": "Vote"},
                {"name": "senator", "logicalType": "string"},
                {"name": "cast_at", "logicalType": "timestamp", "physicalType": "timestamp[us]"},
                {"name": "loaded", "logicalType": "date", **{"customProperties": _semantics({"is_time": False})["customProperties"]}},
                {**_semantics({"default_aggregation": "none"}), "name": "district"},
                {"name": "share", "logicalType": "number", "physicalType": "decimal(5, 2)"},
                {"name": "score", "logicalType": "number"},
                {"name": "Yes", "logicalType": "integer"}, {"name": "yes", "logicalType": "integer"},
                {"name": "total", "logicalType": "integer", "semanticType": "measure", "transformLogic": "count(*)"}]},
            "senators": {"properties": [{"name": "id", "logicalType": "string"}, {"name": "state", "logicalType": "string"}]},
        }}},
    }


def test_the_words_are_the_ones_that_ossie_allows() -> None:
    """When a newer Ossie schema replaces this one, this names what changed."""
    types = SCHEMA["$defs"]
    assert SCHEMA["properties"]["version"]["const"] == OSSIE_VERSION
    assert list(AGGREGATIONS) == types["DefaultAggregation"]["enum"]
    assert list(GRANULARITIES) == types["DefaultTimeGranularity"]["enum"]
    assert set(FIELDS) <= set(types["Dimension"]["properties"]) | set(types["FieldExtendedMetadata"]["properties"])


@pytest.mark.parametrize(("column", "said"), [
    ({"name": "column"}, []),
    (_semantics({"is_time": True, "default_time_granularity": "month"}), []),
    (_semantics({"default_aggregation": "sum"}), []),
    (_semantics({"default_aggregation": "count_distinct"}, logicalType="string"), []),
    (_semantics("time"), ["one `semantics`"]),
    (_semantics({"time": True}), ["unknown names"]),
    (_semantics({"is_time": "yes"}), ["true or false"]),
    (_semantics({"default_aggregation": "total"}), ["count_distinct"]),
    (_semantics({"default_aggregation": ["sum"]}), ["count_distinct"]),
    (_semantics({"default_aggregation": "sum"}, logicalType="string"), ["not a number"]),
    (_semantics({"is_time": False, "default_time_granularity": "day"}), ["not a time"]),
])
def test_what_is_wrong_with_a_column(column: dict[str, Any], said: list[str]) -> None:
    found = list(semantics_problems(column))
    assert len(found) == len(said) and all(part in text for part, text in zip(said, found))


def test_a_value_that_is_not_allowed_is_never_used() -> None:
    assert column_semantics(_semantics({"is_time": 1, "default_aggregation": "none", "other": 2})) == {"default_aggregation": "none"}
    assert synonyms_of({"synonyms": [{"synonym": " donors "}, {"synonym": "donors"}, {"synonym": "givers", "status": "deprecated"},
                                     {"synonym": " "}]}) == ["donors"]


def test_a_public_definition_shows_them_only_with_descriptions() -> None:
    column = {**_semantics({"is_time": True, "secret": "x"}), "description": "When.", "synonyms": [
        {"synonym": "day", "source": "internal-team"}]}
    column["customProperties"].append({"vendor": "ddk", "property": "other", "value": "private"})
    paths = [_path("column")]
    [shown] = _definition_view({"properties": [column]}, paths, True)["properties"]
    assert shown["synonyms"] == [{"synonym": "day"}]
    assert shown["customProperties"] == [{"vendor": "ddk", "property": "semantics", "value": {"is_time": True}}]
    [hidden] = _definition_view({"properties": [column]}, paths, False)["properties"]
    assert hidden == {"name": "column", "logicalType": "integer"}


def test_a_catalog_becomes_a_valid_ossie_file() -> None:
    model, left_out = ossie_model(_catalog([_link("votes-senators", "votes.senator", "senators.id")]))
    Draft202012Validator(SCHEMA).validate(model)
    votes, senators = model["datasets"]
    assert votes["description"] == "Senate votes\n\nHow senators voted.\n\nOne row: One senator's vote."
    assert votes["primary_key"] == ["vote_id"]
    assert votes["ai_context"] == {"instructions": "Count votes, not rows.\nDo not break this rule: Never rank senators.",
                                   "synonyms": ["roll calls"], "examples": ["Who voted yes?"]}
    fields = {field.pop("name"): field for field in votes["fields"]}
    assert fields["vote_id"] == {"expression": {"sql": '"vote_id"'}, "display_name": "Vote", "datatype": "String"}
    # The time zone isn't known, so the exact type isn't either. It is still a time.
    assert fields["cast_at"] == {"expression": {"sql": '"cast_at"'}, "dimension": {"is_time": True}}
    assert fields["loaded"]["dimension"] == {"is_time": False}
    assert fields["district"]["extended_metadata"] == {"default_aggregation": "none"}
    assert fields["share"]["datatype"] == "Decimal" and "datatype" not in fields["score"]
    assert senators == {"name": "senators", "source": "urn:example:senators", "primary_key": ["id"], "fields": [
        {"name": "id", "expression": {"sql": '"id"'}, "datatype": "String"},
        {"name": "state", "expression": {"sql": '"state"'}, "datatype": "String"}]}
    assert model["relationships"] == [{
        "name": "votes-senators", "from": "votes", "to": "senators", "from_columns": ["senator"], "to_columns": ["id"],
        "cardinality": "ManyToOne", "ai_context": {"instructions": "Each vote was cast by one senator."}}]
    assert {item["subject"] for item in left_out} == {"votes.Yes", "votes.yes", "votes.total"}


@pytest.mark.parametrize(("more", "reason"), [
    ({"cardinality": "many_to_many"}, "is many to many"),
    ({"match": "project_rule"}, "matches by a rule"),
    ({"nulls": "match"}, "matches blanks"),
    ({"target": {"external": "urn:example:elsewhere"}}, "outside the catalog"),
    ({"target": {"catalog": "peer", "dataset": "senators", "paths": [_path("id")]}}, "another catalog"),
    ({"source": {"dataset": "votes", "paths": [_path("senator")], "when": {"field": "kind", "equals": "senator"}}}, "under a condition"),
    ({"source": {"dataset": "votes", "paths": [[{"field": "senator"}, {"each": True}]]}}, "inside a list"),
    ({"source": {"dataset": "votes", "paths": [_path("withheld")]}}, "doesn't list"),
    ({"cardinality": "unknown", "target": {"dataset": "senators", "paths": [_path("state")]}}, "how many rows match"),
])
def test_a_link_that_ossie_cannot_state_is_left_out_and_named(more: dict[str, Any], reason: str) -> None:
    model, left_out = ossie_model(_catalog([_link("link", "votes.senator", "senators.id", **more)]))
    assert "relationships" not in model
    [found] = [item["reason"] for item in left_out if item["subject"] == "link"]
    assert reason in found


def test_a_link_to_a_whole_key_matches_at_most_one_row() -> None:
    model, _ = ossie_model(_catalog([_link("link", "votes.senator", "senators.id", cardinality="unknown")]))
    assert model["relationships"][0]["cardinality"] == "ManyToOne"


def test_the_command_writes_a_compiled_catalog(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    output = tmp_path / "hard-cases.ossie.json"
    # The viewer keeps its own capture notes beside the catalog, and they are not part of it.
    catalog = shutil.copytree(ROOT / "viewer/fixtures/applications/hard-cases", tmp_path / "catalog",
                              ignore=shutil.ignore_patterns("capture.json"))
    assert main(["ossie", str(catalog), "--output", str(output), "--format", "json"]) == 0
    model = json.loads(output.read_text())
    Draft202012Validator(SCHEMA).validate(model)
    assert json.loads(capsys.readouterr().out)["metadata"]["ossie"]["datasets"] == len(model["datasets"]) > 0


def test_a_project_check_refuses_semantics_that_nobody_reads(tmp_path: Path) -> None:
    shutil.copytree(ROOT / "examples/commerce", tmp_path / "commerce")
    contract = next(path for path in sorted((tmp_path / "commerce").rglob("*.json"))
                    if json.loads(path.read_text()).get("kind") == "DataContract")
    value = json.loads(contract.read_text())
    column = value["schema"][0]["properties"][0]

    def check(semantics: dict[str, Any]) -> tuple[str, list[str]]:
        column["customProperties"] = [{"vendor": "ddk", "property": "semantics", "value": semantics}]
        contract.write_text(json.dumps(value))
        report = check_project(tmp_path / "commerce/project.ddk.json")
        return report["decision"], [item["code"] for check in report["checks"] for item in check["diagnostics"]]

    assert "CATALOG-COLUMN-SEMANTICS" not in check({"default_aggregation": "none"})[1]
    decision, codes = check({"default_aggregation": "total"})
    assert decision == "failed" and "CATALOG-COLUMN-SEMANTICS" in codes
