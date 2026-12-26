"""Tables a federation chooses to show first: their shape, and what happens when a publisher removes one."""

from copy import deepcopy
import json
from pathlib import Path

import pytest

from ddk.federation import build_federation
from ddk.federation_picks import resolve_picks
from ddk.publication import ExpectedPointer
from ddk.federation_publish import publish_federation
from test_federation import (BASE, URL, _publish_catalog_to_store, federation, refresh_federation,  # noqa: F401
                             refresh_published_federation)


CHART = {
    "catalog": "works", "dataset": "works", "columns": ["code", "kind"], "newest": "code",
    "only": {"column": "kind", "value": "firm"},
    "told": {"rows": "works", "title": ["code"], "also": [{"column": "kind", "label": "Kind", "numbered": True}],
             "explain": [{"column": "kind", "has": "firm", "says": "Made by a company"}]},
    "labels": {"code": "Work"},
}
THING = {
    "id": "work", "name": "Work", "head": "A work is written two ways", "says": "One list matches them.",
    "ways": [{"example": "A1", "kind": "Work code", "lists": [{"catalog": "works", "dataset": "works", "columns": ["code"]}]},
             {"example": "a-one", "kind": "Short name",
              "lists": [{"catalog": "authors", "dataset": "authors", "columns": ["code"]}]}],
    "between": [{"catalog": "works", "how": "Reviewed by a person."}],
    "care": "One work can have two codes.",
}
QUESTION = {
    "thing": "work", "asks": "Which works are by a company?", "care": "Some have no kind.",
    "uses": [{"catalog": "works", "dataset": "works", "columns": ["code", "kind"], "does": "says what kind each is."}],
    "sql": "SELECT code FROM works WHERE kind = 'firm'",
}
UNANSWERED = {key: value for key, value in QUESTION.items() if key != "sql"}
TRAIL = {**UNANSWERED, "trail": [{"catalog": "works", "dataset": "works", "row": {"code": "A1"}},
                                 {"catalog": "authors", "dataset": "authors", "row": {"code": "a-one"}}]}
PICKS = {
    "openingCharts": [CHART],
    "tablesToOpen": [{"catalog": "authors", "dataset": "authors", "holds": "Who wrote what"}],
    "everySubject": [{"catalog": "works", "dataset": "works", "column": "kind", "holds": "Works"}],
    "things": [THING],
    "questions": [QUESTION],
}
TABLES = {(n, n): ({"alias": n}, {"code": "string", "kind": "string"}) for n in ("authors", "works")}


def _manifest(files):
    return json.loads(next(v for k, v in files.items() if k.endswith("/federation.json")))


def test_picks_reach_the_manifest_and_the_pinned_profile(federation):
    profile, peers, _ = federation
    files = build_federation({**profile, "picks": PICKS}, peers)
    assert _manifest(files)["picks"] == PICKS
    pinned = json.loads(next(v for k, v in files.items() if k.endswith("/profile.json")))
    assert pinned["picks"] == PICKS
    assert "picks" not in _manifest(build_federation(profile, peers))


@pytest.mark.parametrize("kind, change, says", [
    ("tablesToOpen", {"dataset": "gone"}, "no public table authors/gone"),
    ("tablesToOpen", {"catalog": "gone"}, "no public table gone/authors"),
    ("everySubject", {"column": "gone"}, "works/works has no public column gone"),
    ("openingCharts", {"only": {"column": "gone", "value": "x"}}, "works/works has no public column gone"),
    ("things", {"ways": [{**THING["ways"][0], "lists": [{"catalog": "works", "dataset": "works", "columns": ["gone"]}]},
                         THING["ways"][1]]}, "works/works has no public column gone"),
    ("questions", {"uses": [{**QUESTION["uses"][0], "columns": ["gone"]}]}, "works/works has no public column gone"),
])
def test_a_pick_that_is_not_published_stops_a_reviewed_build(federation, kind, change, says):
    profile, peers, _ = federation
    picks = deepcopy(PICKS)
    picks[kind][0].update(change)
    with pytest.raises(ValueError, match=says):
        build_federation({**profile, "picks": picks}, peers)
    kept = _manifest(build_federation({**profile, "picks": picks}, peers, drop_missing_offers=True))["picks"]
    assert kept == {**PICKS, kind: []}


@pytest.mark.parametrize("picks", [
    [], {"other": []}, {"tablesToOpen": {}}, {"tablesToOpen": PICKS["tablesToOpen"] * 2},
    {"tablesToOpen": [{**PICKS["tablesToOpen"][0], "holds": ""}]},
    {"tablesToOpen": [{**PICKS["tablesToOpen"][0], "holds": "x" * 201}]},
    {"tablesToOpen": [{**PICKS["tablesToOpen"][0], "note": "x"}]},
    {"tablesToOpen": [{"catalog": "works", "dataset": f"t{i}", "holds": "x"} for i in range(25)]},
    {"everySubject": [{**PICKS["everySubject"][0], "column": 1}]},
    {"openingCharts": [{**CHART, "newest": "day"}]},
    {"openingCharts": [{**CHART, "labels": {"day": "Day"}}]},
    {"openingCharts": [{**CHART, "columns": []}]},
    {"openingCharts": [{**CHART, "told": {**CHART["told"], "title": ["day"]}}]},
    {"openingCharts": [{**CHART, "told": {**CHART["told"], "also": [{"column": "kind", "numbered": 1}]}}]},
    {"things": [THING, THING]},
    {"things": [{**THING, "between": []}]},
    {"things": [{**THING, "ways": []}]},
    {"things": [{**THING, "ways": [{**THING["ways"][0], "lists": []}, THING["ways"][1]]}]},
    {"questions": [QUESTION]},
    {"things": [THING], "questions": [{**QUESTION, "thing": "other"}]},
    {"things": [THING], "questions": [QUESTION, QUESTION]},
    {"things": [THING], "questions": [UNANSWERED]},
    {"things": [THING], "questions": [{**QUESTION, "waits": "Not public yet."}]},
    {"things": [THING], "questions": [{**QUESTION, "uses": []}]},
    {"things": [THING], "questions": [{**QUESTION, "sql": "x" * 2001}]},
    {"things": [THING], "questions": [{**QUESTION, "uses": [
        *QUESTION["uses"], {**QUESTION["uses"][0], "catalog": "authors", "dataset": "authors"}]}]},
    {"things": [THING], "questions": [{**TRAIL, "trail": [{**TRAIL["trail"][0], "row": {}}]}]},
])
def test_a_misshapen_pick_is_always_refused(picks):
    with pytest.raises(ValueError, match="Invalid picks"):
        resolve_picks(picks, TABLES)


def test_a_table_its_publisher_removes_leaves_the_front_page_and_nothing_else(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    notes = _publish_catalog_to_store(store, tmp_path / "notes-1", "notes", rows={"code": ["A"], "text": ["x"]},
                                      parquet_filename="1.parquet")
    chosen = {"tablesToOpen": [*PICKS["tablesToOpen"], {"catalog": "notes", "dataset": "notes", "holds": "Notes"}],
              "everySubject": [{"catalog": "notes", "dataset": "notes", "column": "text", "holds": "Notes"}]}
    profile = {**profile, "catalogs": {**profile["catalogs"], "notes": notes}, "picks": chosen}
    publish_federation(profile, {**peers, "notes": tmp_path / "notes-1"}, storage=store,
                       expected_pointer=ExpectedPointer.absent(), read_public=fetch)

    def shown():
        return json.loads(fetch(json.loads(fetch(URL))["federation"]["url"]))["picks"]

    def refresh(name):
        return refresh_published_federation(URL, tmp_path / name, fetch=fetch, storage=store,
                                            allowed_origins=[BASE.rstrip("/")])

    assert shown() == chosen
    _publish_catalog_to_store(store, tmp_path / "notes-2", "notes", rows={"code": ["A"]}, parquet_filename="2.parquet")
    receipt = refresh("dropped")
    assert receipt["status"] == "published" and receipt["leftOut"] == ["everySubject: notes/notes"]
    assert shown() == {**chosen, "everySubject": []}
    # A person publishing a changed profile is told instead.
    with pytest.raises(ValueError, match="no public column text"):
        refresh_federation(profile, tmp_path / "reviewed", fetch=fetch)
    # The choice itself was kept, so it returns with the column.
    _publish_catalog_to_store(store, tmp_path / "notes-3", "notes", rows={"code": ["A"], "text": ["y"]},
                              parquet_filename="3.parquet")
    assert "leftOut" not in refresh("back")
    assert shown() == chosen


def test_a_followed_row_needs_its_table_and_columns():
    picks = {"things": [THING], "questions": [TRAIL]}
    assert resolve_picks(picks, TABLES) == (picks, [])
    gone = {**TRAIL, "trail": [TRAIL["trail"][0], {**TRAIL["trail"][1], "row": {"slug": "a-one"}}]}
    kept, missing = resolve_picks({"things": [THING], "questions": [gone]}, TABLES)
    assert kept["questions"] == [] and missing == ["questions[0]: authors/authors has no public column slug"]


REVIEWED = json.loads((Path(__file__).parents[1] / "deploy/spicygov/federation.json").read_bytes())["picks"]


@pytest.mark.parametrize("question", [item for item in REVIEWED["questions"] if "sql" in item],
                         ids=lambda item: item["asks"])
def test_reviewed_sql_reads_only_the_columns_it_names(question):
    """The build checks that the named columns are public, so SQL that needs no others can run on the public tables."""
    duckdb = pytest.importorskip("duckdb")
    with duckdb.connect() as database:
        for use in question["uses"]:
            columns = ", ".join(f'"{name}" VARCHAR' for name in use["columns"])
            database.execute(f'CREATE TABLE "{use["dataset"]}" ({columns})')
        assert database.execute(question["sql"]).fetchall() == []


def test_every_reviewed_thing_has_a_question():
    assert {item["id"] for item in REVIEWED["things"]} == {item["thing"] for item in REVIEWED["questions"]}
