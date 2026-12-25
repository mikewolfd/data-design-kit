"""Combined views and feeds a federation offers, on two small public catalogs and on made-up tables."""

from copy import deepcopy
import json
from pathlib import Path

import pytest

from ddk.combined_view import CombinedView, combined_view
from ddk.federation import build_federation
from ddk.federation_offers import resolve_feeds, resolve_views
from test_federation import BASE, federation  # noqa: F401


VIEW = {
    "id": "visits", "recipe": "visits-v1",
    "words": {"group": "station", "groups": "stations", "record": "visit", "records": "visits"},
    "columns": {"id": "visit_id", "date": "seen_at", "kind": "reason"},
    "link": "https://visits.example/{id}/page",
    "sources": [
        {"catalog": "north", "dataset": "visits", "directory": {"dataset": "stations", "name": "title", "id": "code"},
         "groupsIn": {"json": "stations_json"}},
        {"catalog": "south", "dataset": "trips", "directory": {"dataset": "places", "name": "title", "id": "code"},
         "groupsIn": {"list": "places", "name": "title", "id": "code"}},
    ],
}
FEED = {"catalog": "north", "origin": "https://reader.example",
        "tables": [{"dataset": "stations", "location": "https://files.example/stations.parquet"}]}
NODES = {("north", "stations"), ("north", "visits"), ("south", "places"), ("south", "trips")}
TABLES = {(c, d): ({"alias": d, "sourceMode": "live_external", "location": f"https://files.example/{d}.parquet"}, {})
          for c, d in NODES}


def _changed(value, path, new):
    value = deepcopy(value)
    target = value
    for step in path[:-1]:
        target = target[step]
    target[path[-1]] = new
    return value


def test_a_view_takes_its_tables_columns_and_words_from_its_definition():
    view = combined_view({"combinedViews": [VIEW]}, "visits")
    assert view.inputs["south"]["trips"] == ("visit_id", "seen_at", "reason", ("places", "title"), ("places", "code"))
    assert view.schema.names == [
        "station", "visit_id", "seen_at", "reason", "north_row", "south_row", "north_member", "south_member",
        "north_occurrences", "south_occurrences", "north_station_id", "south_station_id", "inline_ids_json", "note"]
    with pytest.raises(ValueError, match="no combined view trips"):
        combined_view({"combinedViews": [VIEW]}, "trips")


@pytest.mark.parametrize("path, value", [
    (["id"], "../visits"), (["recipe"], ""), (["words", "group"], "Station name"), (["words", "at"], 5),
    (["link"], "http://visits.example/{id}"), (["link"], "https://visits.example/"),
    (["link"], "https://{id}.example/"), (["sources"], VIEW["sources"][:1]),
    (["sources", 1, "catalog"], "north"), (["sources", 0, "groupsIn"], {"json": "a", "list": "b"}),
    (["sources", 0, "directory"], "stations"), (["columns", "id"], 3), (["note"], "x"),
])
def test_a_misshapen_view_is_refused(path, value):
    with pytest.raises(ValueError):
        CombinedView(_changed(VIEW, path, value))


def test_a_view_or_feed_that_lost_its_table_is_named():
    assert resolve_views([VIEW], TABLES) == ([VIEW], [])
    assert resolve_feeds([FEED], TABLES) == ([FEED], [])
    fewer = {k: v for k, v in TABLES.items() if k != ("south", "places")}
    assert resolve_views([VIEW], fewer) == ([], ["combined view visits: no public table south/places"])
    moved = _changed(FEED, ["tables", 0, "location"], "https://files.example/other.parquet")
    kept, missing = resolve_feeds([moved], TABLES)
    assert kept == [] and "north/stations is not a public live file" in missing[0]
    with pytest.raises(ValueError, match="Repeated"):
        resolve_views([VIEW, VIEW], TABLES)


@pytest.mark.parametrize("path, value", [
    (["origin"], "*"), (["origin"], "http://reader.example"), (["origin"], "https://reader.example/page"),
    (["origin"], "https://*.example"), (["tables"], []), (["tables", 0, "location"], "files.example/a"),
    (["tables"], FEED["tables"] * 2), (["any"], 1),
])
def test_a_misshapen_feed_is_refused(path, value):
    with pytest.raises(ValueError):
        resolve_feeds([_changed(FEED, path, value)], TABLES)


@pytest.mark.parametrize("federation", [("works",)], indirect=True)
def test_a_feed_reaches_the_manifest_only_for_a_live_file_at_the_reviewed_place(federation):
    profile, peers, _ = federation
    feed = {"catalog": "works", "origin": "https://reader.example",
            "tables": [{"dataset": "works", "location": BASE + "works/data.parquet"}]}
    files = build_federation({**profile, "feeds": [feed]}, peers)
    for name in ("/federation.json", "/profile.json"):
        assert json.loads(next(v for k, v in files.items() if k.endswith(name)))["feeds"] == [feed]
    pinned = {**feed, "catalog": "authors", "tables": [{"dataset": "authors", "location": BASE + "authors/data.parquet"}]}
    with pytest.raises(ValueError, match="Unpublished feeds"):
        build_federation({**profile, "feeds": [pinned]}, peers)


def test_the_reviewed_file_reads():
    profile = json.loads((Path(__file__).parents[1] / "deploy/spicygov/federation.json").read_bytes())
    assert [CombinedView(v).name for v in profile["combinedViews"]] == ["fcc-filings"]
