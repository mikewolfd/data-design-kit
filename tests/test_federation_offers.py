"""Combined views and feeds a federation offers, on two small public catalogs and on made-up tables."""

from copy import deepcopy
import json
from pathlib import Path

import pytest

from ddk.combined_view import CombinedView, combined_view
from ddk.documents import CodedError
from ddk.federation import build_federation
from ddk.federation_offers import (
    resolve_browser_graph,
    resolve_catalog_index_offers,
    resolve_exact_key_index,
    resolve_feeds,
    resolve_graph_index,
    resolve_row_search,
    resolve_views,
)
from ddk.index_ports import INDEX_OFFERS_EXT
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
    (["origin"], "https://*.example"), (["origin"], "https://reader.example:0"),
    (["origin"], "https://reader.example:99999"), (["tables"], []),
    (["tables", 0, "location"], "files.example/a"),
    (["tables"], FEED["tables"] * 2), (["any"], 1),
])
def test_a_misshapen_feed_is_refused(path, value):
    with pytest.raises(ValueError):
        resolve_feeds([_changed(FEED, path, value)], TABLES)


@pytest.mark.parametrize("bad_url", [
    "https://files.example:0/a.parquet",
    "https://files.example:99999/a.parquet",
])
def test_external_http_url_rejects_invalid_ports(bad_url):
    from ddk.catalog_access import CatalogError
    from ddk.publication import _validate_external_http_url

    with pytest.raises(CatalogError, match="port|malformed"):
        _validate_external_http_url(bad_url, allow_insecure_http=False, allow_query=False)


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


def test_live_and_staged_federation_offers_stay_safe_and_complete():
    deploy_dir = Path(__file__).parents[1] / "deploy/spicygov"
    live_ready_catalogs = ["congressional-tech", "eavs-clc", "refspec"]
    expected_catalogs = [
        "congressional-tech",
        "eavs-clc",
        "refspec",
        "spicyentities",
        "spicygov",
        "spicyregs",
    ]

    def _collect_tables(rs_entries, ek_entries, gi_entries=()):
        tables: dict[tuple[str, str], tuple[dict[str, str], dict[str, None]]] = {}
        for entry in rs_entries:
            assert entry["schemaVersion"] == "ddk-search-graph-v2"
            assert entry["url"] == f"https://row-search.internal/{entry['catalog']}"
            assert "facets" in entry["capabilities"]
            for tbl in entry["tables"]:
                cols = {
                    tbl["title"],
                    *tbl.get("text", ()),
                    *([tbl["date"]] if "date" in tbl else []),
                    *([tbl["link"]] if "link" in tbl else []),
                    *tbl.get("facets", ()),
                    *tbl.get("metadataFields", ()),
                    *(tbl.get("suggestFilters") or {}).keys(),
                }
                prev = tables.setdefault((entry["catalog"], tbl["dataset"]), ({"alias": tbl["dataset"]}, {}))
                prev[1].update(dict.fromkeys(cols))
        for entry in ek_entries:
            assert entry["url"] == f"https://row-search.internal/{entry['catalog']}"
            for tbl in entry["tables"]:
                cols = {
                    *tbl.get("payloadFields", ()),
                    *(f for lk in tbl["lookupIndexes"] for f in lk["fields"]),
                    *([tbl["statusField"]] if tbl.get("statusField") else []),
                    *([tbl["successorField"]] if tbl.get("successorField") else []),
                }
                prev = tables.setdefault((entry["catalog"], tbl["dataset"]), ({"alias": tbl["dataset"]}, {}))
                prev[1].update(dict.fromkeys(cols))
        for entry in gi_entries:
            for node in entry["nodeTables"]:
                if not node["external"]:
                    prev = tables.setdefault((entry["catalog"], node["dataset"]), ({"alias": node["dataset"]}, {}))
                    prev[1].update(dict.fromkeys(node["key"]))
        return tables

    # Live federation.json must ONLY declare live-verified R2 catalogs (no unbuilt overrides).
    live = json.loads((deploy_dir / "federation.json").read_text(encoding="utf-8"))
    assert sorted(live["catalogs"]) == expected_catalogs
    assert sorted(e["catalog"] for e in live["rowSearch"]) == live_ready_catalogs
    assert sorted(e["catalog"] for e in live["exactKeyIndex"]) == live_ready_catalogs
    assert "graphIndex" not in live
    live_tables = _collect_tables(live["rowSearch"], live["exactKeyIndex"])
    kept_live_rs, missing_live_rs = resolve_row_search(live["rowSearch"], live_tables)
    assert len(kept_live_rs) == 3 and not missing_live_rs
    kept_live_ek, missing_live_ek = resolve_exact_key_index(live["exactKeyIndex"], live_tables)
    assert len(kept_live_ek) == 3 and not missing_live_ek

    # Staged federation.se2.json holds full 6/6 rowSearch + 6/6 exactKeyIndex + SE2 graphIndex.
    se2 = json.loads((deploy_dir / "federation.se2.json").read_text(encoding="utf-8"))
    assert sorted(se2["catalogs"]) == expected_catalogs
    assert sorted(e["catalog"] for e in se2["rowSearch"]) == expected_catalogs
    assert sorted(e["catalog"] for e in se2["exactKeyIndex"]) == expected_catalogs
    se2_tables = _collect_tables(se2["rowSearch"], se2["exactKeyIndex"], se2["graphIndex"])
    kept_se2_rs, missing_se2_rs = resolve_row_search(se2["rowSearch"], se2_tables)
    assert len(kept_se2_rs) == 6 and not missing_se2_rs
    kept_se2_ek, missing_se2_ek = resolve_exact_key_index(se2["exactKeyIndex"], se2_tables)
    assert len(kept_se2_ek) == 6 and not missing_se2_ek
    kept_se2_gi, missing_se2_gi = resolve_graph_index(se2["graphIndex"], se2_tables)
    assert len(kept_se2_gi) == 1 and kept_se2_gi[0]["catalog"] == "spicyentities" and not missing_se2_gi
    assert all("datasetId" not in node for node in kept_se2_gi[0]["nodeTables"])

    # Standalone index profiles cover all 6/6 catalogs and resolve cleanly.
    standalone_rs, standalone_ek = [], []
    for catalog_name in expected_catalogs:
        prof = json.loads((deploy_dir / f"{catalog_name}-index-profile.json").read_text(encoding="utf-8"))
        assert list(prof["catalogs"]) == [catalog_name]
        assert prof["catalogs"][catalog_name] == live["catalogs"][catalog_name]
        standalone_rs.extend(prof["rowSearch"])
        standalone_ek.extend(prof["exactKeyIndex"])
    standalone_tables = _collect_tables(standalone_rs, standalone_ek)
    kept_s_rs, missing_s_rs = resolve_row_search(standalone_rs, standalone_tables)
    assert len(kept_s_rs) == 6 and not missing_s_rs
    kept_s_ek, missing_s_ek = resolve_exact_key_index(standalone_ek, standalone_tables)
    assert len(kept_s_ek) == 6 and not missing_s_ek
    se2_rs_by_cat = {e["catalog"]: e for e in se2["rowSearch"]}
    se2_ek_by_cat = {e["catalog"]: e for e in se2["exactKeyIndex"]}
    for entry in standalone_rs:
        if entry["catalog"] != "spicyentities":
            assert se2_rs_by_cat[entry["catalog"]] == entry
    for entry in standalone_ek:
        if entry["catalog"] != "spicyentities":
            assert se2_ek_by_cat[entry["catalog"]] == entry


def test_catalog_index_offers_reuse_validators_and_fail_closed():
    tables = {
        ("north", "stations"): ({"alias": "stations"}, dict.fromkeys(["code", "name", "region"])),
    }
    catalog = {
        "id": "urn:example:north",
        "extensions": {
            INDEX_OFFERS_EXT: {
                "rowSearch": {
                    "url": "https://index.example/north",
                    "schemaVersion": "ddk-search-graph-v2",
                    "capabilities": ["sparse", "facets"],
                    "tables": [{"dataset": "stations", "title": "name", "text": ["code"], "facets": ["region"]}],
                },
                "exactKeyIndex": {
                    "catalog": "urn:example:north",
                    "url": "https://index.example/north",
                    "tables": [
                        {
                            "dataset": "stations",
                            "lookupIndexes": [
                                {"name": "by_code", "fields": ["code"], "keyEncoding": "raw", "cardinality": "one-to-one"}
                            ],
                        }
                    ],
                },
            }
        },
    }
    kept, missing = resolve_catalog_index_offers(catalog, tables, catalog_name="north")
    assert not missing
    assert kept["rowSearch"][0]["catalog"] == "north"
    assert kept["exactKeyIndex"][0]["catalog"] == "north"

    # Planted negative controls: mismatched catalog, unknown field, non-object extension, withheld facet column.
    wrong_cat = deepcopy(catalog)
    wrong_cat["extensions"][INDEX_OFFERS_EXT]["rowSearch"]["catalog"] = "other"
    with pytest.raises(CodedError, match="does not match"):
        resolve_catalog_index_offers(wrong_cat, tables, catalog_name="north")

    extra_key = deepcopy(catalog)
    extra_key["extensions"][INDEX_OFFERS_EXT]["unknownOffer"] = {}
    with pytest.raises(CodedError, match="unexpected field"):
        resolve_catalog_index_offers(extra_key, tables, catalog_name="north")

    with pytest.raises(CodedError, match="must be an object"):
        resolve_catalog_index_offers({"id": "urn:example:north", "extensions": {INDEX_OFFERS_EXT: []}}, tables, catalog_name="north")

    withheld = deepcopy(catalog)
    withheld["extensions"][INDEX_OFFERS_EXT]["rowSearch"]["tables"][0]["facets"] = ["secret"]
    kept_w, missing_w = resolve_catalog_index_offers(withheld, tables, catalog_name="north")
    assert "rowSearch" not in kept_w and any("secret" in msg for msg in missing_w)


@pytest.mark.parametrize("federation", [("works",)], indirect=True)
def test_build_federation_inherits_catalog_index_offers_and_honors_profile_override(federation):
    profile, peers, _ = federation
    works_dir = Path(peers["works"])
    cat_path = works_dir / "catalog.ddk.json"
    lock_path = works_dir / "catalog.lock.json"
    cat = json.loads(cat_path.read_bytes())
    lock = json.loads(lock_path.read_bytes())
    cols = [p["name"] for p in cat["extensions"]["urn:ddk:catalog:assembly"]["datasetDefinitions"]["works"]["properties"]]
    cat.setdefault("extensions", {})[INDEX_OFFERS_EXT] = {
        "rowSearch": {
            "url": "https://catalog-offer.example/works",
            "schemaVersion": "ddk-search-graph-v2",
            "capabilities": ["sparse", "facets"],
            "tables": [{"dataset": "works", "title": cols[0], "text": [], "facets": [cols[0]]}],
        }
    }
    raw_cat = (json.dumps(cat) + "\n").encode()
    cat_path.write_bytes(raw_cat)
    from hashlib import sha256
    for entry in lock["extensions"]["urn:ddk:catalog:output-set"]:
        if entry["path"] == "catalog.ddk.json":
            entry["sha256"] = sha256(raw_cat).hexdigest()
    raw_lock = (json.dumps(lock) + "\n").encode()
    lock_path.write_bytes(raw_lock)
    updated_profile = deepcopy(profile)
    updated_profile["catalogs"]["works"]["lockSha256"] = sha256(raw_lock).hexdigest()

    files = build_federation(updated_profile, peers)
    fed_doc = json.loads(next(v for k, v in files.items() if k.endswith("/federation.json")))
    assert fed_doc["rowSearch"][0]["url"] == "https://catalog-offer.example/works"

    # Explicit federation profile offer overrides catalog self-advertisement.
    override_profile = deepcopy(updated_profile)
    override_profile["rowSearch"] = [{
        "catalog": "works",
        "url": "https://override.example/works",
        "tables": [{"dataset": "works", "title": cols[0], "text": []}],
    }]
    files_ov = build_federation(override_profile, peers)
    fed_ov = json.loads(next(v for k, v in files_ov.items() if k.endswith("/federation.json")))
    assert [e["url"] for e in fed_ov["rowSearch"]] == ["https://override.example/works"]

    # When profile drops a catalog's rowSearch offer under drop_missing_offers, catalog offer must not sneak back in.
    dropped_profile = deepcopy(updated_profile)
    dropped_profile["rowSearch"] = [{
        "catalog": "works",
        "url": "https://override.example/works",
        "tables": [{"dataset": "works", "title": "nonexistent_col", "text": []}],
    }]
    files_drop = build_federation(dropped_profile, peers, drop_missing_offers=True)
    fed_drop = json.loads(next(v for k, v in files_drop.items() if k.endswith("/federation.json")))
    assert fed_drop["rowSearch"] == []


def test_spicygov_index_profiles_declare_facets_and_no_dead_workers_dev_urls():
    deploy_dir = Path(__file__).parents[1] / "deploy/spicygov"
    for filename, catalog_name in (
        ("eavs-clc-index-profile.json", "eavs-clc"),
        ("congressional-tech-index-profile.json", "congressional-tech"),
        ("refspec-index-profile.json", "refspec"),
        ("spicyentities-index-profile.json", "spicyentities"),
        ("spicygov-index-profile.json", "spicygov"),
        ("spicyregs-index-profile.json", "spicyregs"),
    ):
        raw = (deploy_dir / filename).read_text(encoding="utf-8")
        assert "civictechdc.workers.dev" not in raw, f"Dead workers.dev URL left in {filename}"
        prof = json.loads(raw)
        tables = {}
        for entry in prof.get("rowSearch", ()):
            assert "facets" in entry.get("capabilities", ()), f"{filename} missing facets capability"
            assert entry["catalog"] == catalog_name
            for tbl in entry["tables"]:
                cols = {
                    tbl["title"],
                    *tbl.get("text", ()),
                    *([tbl["date"]] if "date" in tbl else []),
                    *([tbl["link"]] if "link" in tbl else []),
                    *tbl.get("facets", ()),
                    *tbl.get("metadataFields", ()),
                }
                prev = tables.setdefault((catalog_name, tbl["dataset"]), ({"alias": tbl["dataset"]}, {}))
                prev[1].update(dict.fromkeys(cols))
        for entry in prof.get("exactKeyIndex", ()):
            for tbl in entry["tables"]:
                cols = {
                    *tbl.get("payloadFields", ()),
                    *(f for lk in tbl["lookupIndexes"] for f in lk["fields"]),
                    *([tbl["statusField"]] if tbl.get("statusField") else []),
                    *([tbl["successorField"]] if tbl.get("successorField") else []),
                }
                prev = tables.setdefault((catalog_name, tbl["dataset"]), ({"alias": tbl["dataset"]}, {}))
                prev[1].update(dict.fromkeys(cols))
        kept_rs, missing_rs = resolve_row_search(prof["rowSearch"], tables)
        assert kept_rs and not missing_rs, f"{filename}: {missing_rs}"
        kept_ek, missing_ek = resolve_exact_key_index(prof["exactKeyIndex"], tables)
        assert kept_ek and not missing_ek, f"{filename}: {missing_ek}"

    ct = json.loads((deploy_dir / "congressional-tech-index-profile.json").read_text(encoding="utf-8"))
    witnesses = next(t for t in ct["rowSearch"][0]["tables"] if t["dataset"] == "witnesses")
    assert witnesses["facets"]


@pytest.mark.parametrize("bad_url", [
    "http://rows.example/a",
    "https://127.0.0.1/a",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/a",
    "https://localhost/a",
    "https://foo.localhost/a",
    "https://user@rows.example/a",
    "https://rows.example/../secret",
    "https://rows.example/./x",
    "https://rows.example:99999/a",
    "https://rows.example:0/a",
    "https://rows.example:00/a",
    "https://intranet/a",
])
def test_index_offer_endpoints_reject_unsafe_urls_and_allow_internal_service_host(bad_url):
    tables = {("north", "stations"): ({"alias": "stations"}, dict.fromkeys(["code", "name"]))}
    with pytest.raises(CodedError) as err_rs:
        resolve_row_search([{"catalog": "north", "url": bad_url, "tables": [{"dataset": "stations", "title": "name", "text": []}]}], tables)
    assert err_rs.value.code == "CATALOG-FEDERATION"
    with pytest.raises(CodedError):
        resolve_exact_key_index([{
            "catalog": "north",
            "url": bad_url,
            "tables": [{"dataset": "stations", "lookupIndexes": [{"name": "by_code", "fields": ["code"], "keyEncoding": "raw", "cardinality": "one-to-one"}]}],
        }], tables)
    with pytest.raises(CodedError):
        resolve_graph_index([{
            "catalog": "north",
            "url": bad_url,
            "nodeTables": [{"nodeIndex": 0, "external": False, "dataset": "stations", "key": ["code"]}],
            "edgeTypes": [],
        }], tables)
    with pytest.raises(CodedError):
        resolve_browser_graph([{"catalog": "north", "url": bad_url, "format": "compact-csr-v1", "maxBytes": 1024}], tables)

    # Multi-label service-binding hostname remains accepted; browserGraph requires positive maxBytes.
    kept, missing = resolve_row_search(
        [{"catalog": "north", "url": "https://row-search.internal/north", "tables": [{"dataset": "stations", "title": "name", "text": []}]}],
        tables,
    )
    assert kept and not missing
    with pytest.raises(CodedError):
        resolve_browser_graph([{"catalog": "north", "url": "https://index.example/g.bin", "format": "compact-csr-v1"}], tables)


@pytest.mark.parametrize("federation", [("works",)], indirect=True)
def test_build_federation_skips_stale_overridden_catalog_offer_with_strict_default(federation):
    from hashlib import sha256

    profile, peers, _ = federation
    works_dir = Path(peers["works"])
    cat_path = works_dir / "catalog.ddk.json"
    lock_path = works_dir / "catalog.lock.json"
    cat = json.loads(cat_path.read_bytes())
    lock = json.loads(lock_path.read_bytes())
    cols = [p["name"] for p in cat["extensions"]["urn:ddk:catalog:assembly"]["datasetDefinitions"]["works"]["properties"]]
    cat.setdefault("extensions", {})[INDEX_OFFERS_EXT] = {
        "rowSearch": {
            "url": "https://stale.example/works",
            "tables": [{"dataset": "deleted_table", "title": "gone", "text": []}],
        }
    }
    raw_cat = (json.dumps(cat) + "\n").encode()
    cat_path.write_bytes(raw_cat)
    for entry in lock["extensions"]["urn:ddk:catalog:output-set"]:
        if entry["path"] == "catalog.ddk.json":
            entry["sha256"] = sha256(raw_cat).hexdigest()
    raw_lock = (json.dumps(lock) + "\n").encode()
    lock_path.write_bytes(raw_lock)

    override_profile = deepcopy(profile)
    override_profile["catalogs"]["works"]["lockSha256"] = sha256(raw_lock).hexdigest()
    override_profile["rowSearch"] = [{
        "catalog": "works",
        "url": "https://override.example/works",
        "tables": [{"dataset": "works", "title": cols[0], "text": []}],
    }]
    files = build_federation(override_profile, peers, drop_missing_offers=False)
    fed_doc = json.loads(next(v for k, v in files.items() if k.endswith("/federation.json")))
    assert [e["url"] for e in fed_doc["rowSearch"]] == ["https://override.example/works"]
