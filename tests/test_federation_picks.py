"""Tables a federation chooses to show first: their shape, and what happens when a publisher removes one."""

from copy import deepcopy
import json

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
PICKS = {
    "lead": "Works and who wrote them, in one place.",
    "openingCharts": [CHART],
    "tablesToOpen": [{"catalog": "authors", "dataset": "authors", "holds": "Who wrote what"}],
    "everySubject": [{"catalog": "works", "dataset": "works", "column": "kind", "holds": "Works"}],
    "questions": [{"asks": "Who wrote A?", "own": "Who wrote this? Its code:", "read": "May 2026",
                   "tryLabel": "Ask your AI about your own work", "note": "Some works have two authors.", "steps": [
        {"catalog": n, "dataset": n, "column": "code", "value": "A", "link": "The code", "finds": "A", "source": "A list",
         "row": {"code": "A", "kind": "firm"}, "mark": "firm"}
        for n in ("works", "authors")]}],
    "rowsToFollow": [{"catalog": "works", "dataset": "works", "row": {"code": "A"}, "says": "Follow a work"}],
}
QUESTION = PICKS["questions"][0]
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
    ("rowsToFollow", {"row": {"gone": 1}}, "works/works has no public column gone"),
    ("openingCharts", {"only": {"column": "gone", "value": "x"}}, "works/works has no public column gone"),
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
    {"questions": [{**QUESTION, "steps": QUESTION["steps"][:1]}]},
    {"questions": [{**QUESTION, "steps": [QUESTION["steps"][0], QUESTION["steps"][0]]}]},
    {"questions": [{**QUESTION, "steps": [QUESTION["steps"][0], {**QUESTION["steps"][1], "finds": ""}]}]},
    {"questions": [{**QUESTION, "tryLabel": ""}]},
    {"questions": [{**QUESTION, "tryLabel": 1}]},
    {"questions": [{**QUESTION, "tryLabel": "x" * 201}]},
    {"questions": [{**QUESTION, "note": ""}]},
    *({"questions": [{**QUESTION, "steps": [QUESTION["steps"][0], {**QUESTION["steps"][1], **step}]}]} for step in (
        {"row": {}}, {"row": "A"}, {"row": {"code": True}}, {"row": {"code": 1.5}}, {"row": {"code": ""}},
        {"row": {f"c{i}": 1 for i in range(13)}}, {"mark": 1})),
    {"questions": [{**QUESTION, "steps": [QUESTION["steps"][0],
        {k: v for k, v in QUESTION["steps"][1].items() if k != "row"}]}]},
    {"rowsToFollow": [{**PICKS["rowsToFollow"][0], "row": {}}]},
    {"rowsToFollow": [{**PICKS["rowsToFollow"][0], "says": ""}]},
    {"questions": [QUESTION, QUESTION]},
    {"lead": ""},
    {"lead": "   "},
    {"lead": 1},
    {"lead": "x" * 201},
    {"openingCharts": [{**CHART, "newest": "day"}]},
    {"openingCharts": [{**CHART, "labels": {"day": "Day"}}]},
    {"openingCharts": [{**CHART, "columns": []}]},
    {"openingCharts": [{**CHART, "told": {**CHART["told"], "title": ["day"]}}]},
    {"openingCharts": [{**CHART, "told": {**CHART["told"], "also": [{"column": "kind", "numbered": 1}]}}]},
])
def test_a_misshapen_pick_is_always_refused(picks):
    with pytest.raises(ValueError, match="Invalid picks"):
        resolve_picks(picks, TABLES)


@pytest.mark.parametrize("change, says", [
    ({"dataset": "gone"}, "no public table authors/gone"),
    ({"column": "gone"}, "authors/authors has no public column gone"),
    ({"row": {"code": "A", "gone": 1}}, "authors/authors has no public column gone"),
])
def test_a_question_goes_whole_when_one_of_its_steps_does(change, says):
    asked = {**QUESTION, "steps": [QUESTION["steps"][0], {**QUESTION["steps"][1], **change}]}
    kept, missing = resolve_picks({"questions": [asked]}, TABLES)
    assert kept == {"questions": []} and missing == [f"questions[0]: {says}"]


def test_a_table_its_publisher_removes_leaves_the_front_page_and_nothing_else(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    notes = _publish_catalog_to_store(store, tmp_path / "notes-1", "notes", rows={"code": ["A"], "text": ["x"]},
                                      parquet_filename="1.parquet")
    chosen = {"lead": "Notes and authors, together.",
              "tablesToOpen": [*PICKS["tablesToOpen"], {"catalog": "notes", "dataset": "notes", "holds": "Notes"}],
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
