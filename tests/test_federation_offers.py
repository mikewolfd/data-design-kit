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
                    *tbl.get("identifiers", ()),
                    *([tbl["group_by"]] if "group_by" in tbl else []),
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
                    *(tbl.get("suggestFilters") or {}).keys(),
                }
                prev = tables.setdefault((entry["catalog"], tbl["dataset"]), ({"alias": tbl["dataset"]}, {}))
                prev[1].update(dict.fromkeys(cols))
        for entry in gi_entries:
            for node in entry["nodeTables"]:
                if not node["external"]:
                    prev = tables.setdefault((entry["catalog"], node["dataset"]), ({"alias": node["dataset"]}, {}))
                    prev[1].update(dict.fromkeys(node["key"]))
                    if "label" in node:
                        prev[1][node["label"]] = None
            for edge in entry["edgeTypes"]:
                for side in ("source", "target"):
                    when = edge[side + "When"]
                    node = entry["nodeTables"][edge[side + "Node"]]
                    if when and not node["external"]:
                        clauses = when["all"] if set(when) == {"all"} else [when]
                        for cl in clauses:
                            tables[entry["catalog"], node["dataset"]][1][cl["field"]] = None
        return tables

    live = json.loads((deploy_dir / "federation.json").read_bytes())
    se2 = json.loads((deploy_dir / "federation.se2.json").read_bytes())
    planes = {
        "rowSearch": resolve_row_search,
        "exactKeyIndex": resolve_exact_key_index,
        "graphIndex": resolve_graph_index,
    }
    for profile in (live, se2):
        assert sorted(profile["catalogs"]) == expected_catalogs
        tables = _collect_tables(profile["rowSearch"], profile["exactKeyIndex"], profile["graphIndex"])
        for key, resolve in planes.items():
            entries = profile[key]
            assert sorted(e["catalog"] for e in entries) == expected_catalogs
            assert resolve(entries, tables) == (entries, [])
            for offer in entries:
                assert offer["url"] == f"https://row-search.internal/{offer['catalog']}"
                if key == "graphIndex":
                    assert offer["edgeTypes"]
                    assert offer.get("conduitNodeTables")
                    assert all("datasetId" not in node for node in offer["nodeTables"])

    # Independent counts from the six published live indexes, in search, exact-key, edge-type order.
    expected_counts = {
        "congressional-tech": (8, 8, 27),
        "eavs-clc": (12, 26, 186),
        "refspec": (9, 16, 21),
        "spicyentities": (2, 2, 20),
        "spicygov": (23, 27, 64),
        "spicyregs": (5, 7, 11),
    }
    for name, counts in expected_counts.items():
        standalone = json.loads((deploy_dir / f"{name}-index-profile.json").read_bytes())
        assert standalone["catalogs"] == {name: live["catalogs"][name]}
        for key in planes:
            assert standalone[key] == [entry for entry in live[key] if entry["catalog"] == name]
        search, exact, graph = (standalone[key][0] for key in planes)
        assert (len(search["tables"]), len(exact["tables"]), len(graph["edgeTypes"])) == counts
        if name == "spicyentities":
            for offer in (search, exact):
                assert {table["dataset"] for table in offer["tables"]} == {"organizations", "people"}
            assert {"organizations", "people"} <= {node["dataset"] for node in graph["nodeTables"]}
        if name == "spicygov":
            # The source omits part of the composite key for most rows. A UEI can match several records.
            assert "sam-entities" not in {table["dataset"] for table in search["tables"]}
            sam = next(table for table in exact["tables"] if table["dataset"] == "sam-entities")
            assert sam["lookupIndexes"][0]["cardinality"] == "one-to-many"
            assert "entity_eft_indicator" in sam["payloadFields"]
        if name in ("spicygov", "spicyregs"):
            assert not {"rulemaking-lifecycles", "grants-opportunity-observations"} & {
                node["dataset"] for node in graph["nodeTables"]
            }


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


def test_graph_offer_metadata_is_checked_for_federation_and_catalog_offers() -> None:
    tables = {("north", "stations"): ({"alias": "stations"}, {"code": None})}
    graph = {
        "url": "https://index.example/north",
        "schemaVersion": "ddk-graph-index-v1",
        "nodeTables": [{"nodeIndex": 0, "external": False, "dataset": "stations", "key": ["code"]}],
        "edgeTypes": [],
    }
    for metadata in (
        {}, {"hasExtMeta": False}, {"hasExtMeta": True}, {"fsgxHeaderBytes": 256},
        {"hasExtMeta": True, "fsgxHeaderBytes": 256},
    ):
        offer = {**graph, **metadata}
        expected = {"catalog": "north", **offer}
        catalog = {"extensions": {INDEX_OFFERS_EXT: {"graphIndex": offer}}}
        assert resolve_graph_index([{"catalog": "north", **offer}], tables) == ([expected], [])
        assert resolve_catalog_index_offers(catalog, tables, catalog_name="north") == ({"graphIndex": [expected]}, [])

    for invalid in (
        {"hasExtMeta": "true"}, {"hasExtMeta": 1}, {"hasExtMeta": None},
        {"hasExtMeta": False, "fsgxHeaderBytes": 256},
        {"hasExtMeta": True, "fsgxHeaderBytes": 0},
        *({"fsgxHeaderBytes": value} for value in (None, True, "256", 0, -5, 1.5, 2**53)),
    ):
        offer = {**graph, **invalid}
        catalog = {"extensions": {INDEX_OFFERS_EXT: {"graphIndex": offer}}}
        with pytest.raises(CodedError) as federation_error:
            resolve_graph_index([{"catalog": "north", **offer}], tables)
        with pytest.raises(CodedError) as catalog_error:
            resolve_catalog_index_offers(catalog, tables, catalog_name="north")
        assert federation_error.value.code == catalog_error.value.code == "CATALOG-FEDERATION"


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
                    *tbl.get("identifiers", ()),
                    *([tbl["group_by"]] if "group_by" in tbl else []),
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
                    *(tbl.get("suggestFilters") or {}).keys(),
                }
                prev = tables.setdefault((catalog_name, tbl["dataset"]), ({"alias": tbl["dataset"]}, {}))
                prev[1].update(dict.fromkeys(cols))
        kept_rs, missing_rs = resolve_row_search(prof["rowSearch"], tables)
        assert kept_rs and not missing_rs, f"{filename}: {missing_rs}"
        kept_ek, missing_ek = resolve_exact_key_index(prof["exactKeyIndex"], tables)
        assert kept_ek and not missing_ek, f"{filename}: {missing_ek}"

    ct = json.loads((deploy_dir / "congressional-tech-index-profile.json").read_text(encoding="utf-8"))
    facets = {t["dataset"]: t["facets"] for t in ct["rowSearch"][0]["tables"] if t.get("facets")}
    assert facets == {
        "meetings": ["chamber", "meeting_type", "status"],
        "witnesses": ["source", "witness_type", "match_basis"],
        "people": ["grouping_basis"],
        "organizations": ["kind", "taxonomy_category"],
        "bills": ["policy_area", "stage"],
        "committees": ["chamber", "committee_type"],
        "videos": ["handle"],
    }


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


@pytest.mark.parametrize("field", ["rowSearch", "exactKeyIndex", "graphIndex", "browserGraph"])
def test_public_federation_excludes_internal_binding(federation, field):
    from ddk.federation import _public_offers, require_public_endpoints

    profile, peers, _ = federation
    private = {"catalog": "works", "url": "https://row-search.INTERNAL.:444/works"}
    public = {"catalog": "books", "url": "https://example.org/books"}
    mixed = {field: [private, public]}
    assert _public_offers(mixed) == {field: [public]}
    with pytest.raises(CodedError, match="Private endpoint"):
        require_public_endpoints(mixed)
    if field == "rowSearch":
        private.update(tables=[{"dataset": "works", "title": "code", "text": []}])
        private["url"] = "https://row-search.internal/works"
        files = build_federation({**profile, field: [private]}, peers, drop_missing_offers=True)
        assert all(b"row-search.internal" not in value for value in files.values())


def test_publisher_rejects_internal_profile_before_public_reads_or_writes(federation, monkeypatch):
    from ddk.federation_publish import _publish_files
    from ddk.publication import ExpectedPointer

    profile, peers, storage = federation
    files = build_federation(profile, peers)
    path = next(name for name in files if name.endswith("/profile.json"))
    document = json.loads(files[path])
    document["graphIndex"] = [{"catalog": "works", "url": "https://graph.internal/works"}]
    files[path] = json.dumps(document).encode()

    def unexpected_io(*args, **kwargs):
        pytest.fail("A private profile reached publication")

    monkeypatch.setattr(storage, "put_bytes", unexpected_io)
    with pytest.raises(CodedError, match="Private endpoint"):
        _publish_files(profile["id"], files, storage=storage, expected_pointer=ExpectedPointer.absent(),
                       read_public=unexpected_io)


def test_rulemaking_and_lobbying_offers_agree_and_exclude_private_or_deferred_sources():
    folder = Path(__file__).parents[1] / "deploy/spicygov"
    profile, federation = (json.loads((folder / name).read_bytes())
                           for name in ("spicygov-index-profile.json", "federation.json"))
    for kind in ("rowSearch", "graphIndex"):
        assert profile[kind] == [offer for offer in federation[kind] if offer["catalog"] == "spicygov"]
    search = {t["dataset"]: t for t in profile["rowSearch"][0]["tables"]}
    assert len(search) == 23
    assert "oira-meetings" not in search
    assert "oira-meetings" in {t["dataset"] for t in profile["exactKeyIndex"][0]["tables"]}
    assert {"abstract", "agency_slugs", "docket_ids", "topics", "action"} <= set(search["federal-register"]["text"])
    assert search["federal-register"]["identifiers"] == ["document_number", "docket_ids", "regulation_id_numbers", "rin"]
    assert "abstract" in search["dockets"]["text"]
    assert "date" not in search["dockets"]
    assert search["dockets"]["identifiers"] == ["docket_id", "rin"]
    assert search["unified-agenda"]["group_by"] == "rin"
    assert search["crs-reports"]["group_by"] == "report_id"
    assert "address" not in json.dumps(search["lobbying-filings"]).lower()
    assert search["lobbying-filings"]["excludeFromSuperIndex"] is True
    assert "filing_uuid" not in search["lobbying-filings"]["text"]
    assert "filing_uuid" not in search["lobbying-filings"].get("identifiers", ())
    assert "filing_uuid" in search["lobbying-filings"]["metadataFields"]
    assert "lobbying-filings" in {t["dataset"] for t in profile["exactKeyIndex"][0]["tables"]}
    exact_lobbying = next(t for t in profile["exactKeyIndex"][0]["tables"] if t["dataset"] == "lobbying-filings")
    assert exact_lobbying["hashShardCount"] == 4
    se2 = json.loads((folder / "federation.se2.json").read_bytes())
    se2_sg_rs = {t["dataset"]: t for t in next(r for r in se2["rowSearch"] if r["catalog"] == "spicygov")["tables"]}
    se2_sg_ek = {t["dataset"]: t for t in next(r for r in se2["exactKeyIndex"] if r["catalog"] == "spicygov")["tables"]}
    assert se2_sg_rs["lobbying-filings"] == search["lobbying-filings"]
    assert se2_sg_ek["lobbying-filings"] == exact_lobbying
    assert not (search.keys() & {"fec-committees", "agency-stats", "regulatory-agenda-items", "rule-targets", "lobbying-activities", "documents", "comments", "lobbying-activity-lobbyists"})
    graph = profile["graphIndex"][0]
    nodes = [n["dataset"] for n in graph["nodeTables"]]
    assert "comments" not in nodes
    assert "lobbying-activity-lobbyists" not in nodes
    pairs = {(nodes[e["sourceNode"]], nodes[e["targetNode"]]) for e in graph["edgeTypes"]}
    assert {("documents", "dockets"), ("documents", "federal-register"), ("dockets", "regulatory-agenda-items"),
            ("lobbying-activities", "lobbying-filings"), ("lobbying-filings", "lobbying-registrants"),
            ("lobbying-filings", "lobbying-clients")} <= pairs


def test_rulemaking_graph_uses_part_grain_and_excludes_e840():
    root = Path(__file__).parents[1] / "deploy/spicygov"
    for filename in ("spicygov-index-profile.json", "federation.json", "federation.se2.json"):
        profile = json.loads((root / filename).read_bytes())
        graph = next(g for g in profile["graphIndex"] if g["catalog"] == "spicygov")
        assert graph["hasExtMeta"] is True
        assert graph["conduitOptOut"] == ["fec-committees"]
        assert graph["conduitNodeTables"] == ["agency-stats", "regulatory-agenda-items"]
        nodes = graph["nodeTables"]
        assert next(n for n in nodes if n["dataset"] == "regulatory-agenda-items")["key"] == ["rin"]
        links = {r["id"]: r for r in profile["relationships"]}
        bridges = {}
        pairs = set()
        for edge in graph["edgeTypes"]:
            src, dst = (nodes[edge[k]] for k in ("sourceNode", "targetNode"))
            pair = src["dataset"], dst["dataset"]
            pairs.add(pair)
            assert set(pair) != {"rule-targets", "cfr-sections"}
            assert "rule_targets:cfr_title.cfr_part:to:cfr_sections:title.part" not in edge["id"]
            if dst["dataset"] != "cfr-parts":
                continue
            assert edge["crossCatalogStub"] and dst["external"] and dst["catalog"] == "refspec"
            link = links[edge["id"]]
            assert link["target"] == {"catalog": "refspec", "dataset": "cfr-parts",
                                      "fields": ["cfr_title", "cfr_part"]}
            assert dst["key"] == link["target"]["fields"]
            assert link["source"]["dataset"] == src["dataset"]
            bridges[src["dataset"]] = link["source"]["fields"]
        assert bridges == {"rule-targets": ["cfr_title", "cfr_part"],
                           "federal-register-cfr-references": ["title", "part"]}
        assert "lobbying-activity-lobbyists" not in {n["dataset"] for n in nodes}
        assert {("rule-targets", "dockets"), ("regulatory-agenda-items", "unified-agenda"),
                ("bill-cosponsors", "members"), ("bill-committees", "committees"),
                ("lobbying-activities", "lobbying-filings"), ("lobbying-filings", "lobbying-clients"),
                ("lobbying-filings", "lobbying-registrants")} <= pairs
        for source in ("dockets", "federal-register", "house-communications", "oira-meetings", "rule-targets"):
            assert (source, "unified-agenda") not in pairs
            [edge] = [e for e in graph["edgeTypes"] if nodes[e["sourceNode"]]["dataset"] == source
                      and nodes[e["targetNode"]]["dataset"] == "regulatory-agenda-items"]
            link = links[edge["id"]]
            assert link["source"] == {"catalog": "spicygov", "dataset": source, "fields": ["rin"]}
            assert link["target"] == {"catalog": "spicygov", "dataset": "regulatory-agenda-items", "fields": ["rin"]}
    ref = json.loads((root / "refspec-index-profile.json").read_bytes())["graphIndex"][0]
    nodes = ref["nodeTables"]
    assert {("cfr-part-authorities", "cfr-parts"), ("cfr-part-authorities", "usc-section-names")} <= {
        (nodes[e["sourceNode"]]["dataset"], nodes[e["targetNode"]]["dataset"]) for e in ref["edgeTypes"]
    }


def test_graph_only_bridge_requires_disclosed_endpoints_and_never_coerces_sql_keys():
    from ddk.federation import _graph

    profile = json.loads((Path(__file__).parents[1] / "deploy/spicygov/federation.json").read_bytes())
    link = next(r for r in profile["relationships"] if r["id"].endswith("rule-targets-cfr-parts"))
    assert link["graphIndexOnly"] is True
    index = {
        ("spicygov", "rule-targets"): ({}, {"cfr_title": "string", "cfr_part": "string"}),
        ("refspec", "cfr-parts"): ({}, {"cfr_title": "integer", "cfr_part": "string"}),
    }
    assert not _graph({}, {}, index, [link], profile=profile)["edges"]
    with pytest.raises(CodedError, match="Unresolved graph index relationship"):
        _graph({}, {}, {}, [link], profile=profile)
    with pytest.raises(CodedError, match="Unresolved graph index relationship"):
        _graph({}, {}, index, [link], profile={})
    with pytest.raises(CodedError, match="Unresolved or undisclosed"):
        _graph({}, {}, index, [{k: v for k, v in link.items() if k != "graphIndexOnly"}], profile=profile)


def test_public_profile_omits_graph_only_links_for_stripped_internal_graph_index(federation):
    from ddk.federation import _public_offers, require_public_endpoints

    profile, peers, _ = federation
    link_id = "urn:test:graph-only-internal-bridge"
    internal_graph_offer = {
        "catalog": "works",
        "url": "https://graph.internal/works",
        "nodeTables": [
            {"nodeIndex": 0, "dataset": "works", "key": ["code"], "external": False},
            {"nodeIndex": 1, "dataset": "authors", "key": ["code"], "external": True, "catalog": "authors"},
        ],
        "edgeTypes": [
            {
                "edgeTypeId": 0,
                "id": link_id,
                "origin": "federation",
                "sourceNode": 0,
                "targetNode": 1,
                "crossCatalogStub": True,
                "sourceWhen": None,
                "targetWhen": None,
            }
        ],
    }
    graph_only_link = {
        "id": link_id,
        "graphIndexOnly": True,
        "source": {"catalog": "works", "dataset": "works", "fields": ["code"]},
        "target": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
    }
    mixed = {
        **profile,
        "graphIndex": [internal_graph_offer],
        "relationships": [*profile.get("relationships", []), graph_only_link],
    }
    sanitized = _public_offers(mixed)
    assert sanitized["graphIndex"] == []
    assert all(r["id"] != link_id for r in sanitized["relationships"])
    with pytest.raises(CodedError, match="Private endpoint"):
        require_public_endpoints({"graphIndex": [], "relationships": [graph_only_link]})

    # Positive control: a public (non-.internal) graphIndex offer retains its graphIndexOnly bridge.
    public_graph_offer = {**internal_graph_offer, "url": "https://graph.example.org/works"}
    public_doc = {
        **profile,
        "graphIndex": [public_graph_offer],
        "relationships": [*profile.get("relationships", []), graph_only_link],
    }
    assert any(r["id"] == link_id for r in _public_offers(public_doc)["relationships"])
    require_public_endpoints(public_doc)

    # Malformed non-list graphIndex / edgeTypes fails closed cleanly without raising raw TypeError.
    with pytest.raises(CodedError, match="Private endpoint"):
        require_public_endpoints({"graphIndex": "not-a-list", "relationships": [graph_only_link]})

    files = build_federation(mixed, peers, drop_missing_offers=True)
    pub_profile_path = next(name for name in files if name.endswith("/profile.json"))
    pub_profile = json.loads(files[pub_profile_path])
    assert all(r["id"] != link_id for r in pub_profile.get("relationships", []))
    # Published profile.json must round-trip cleanly through build_federation (refresh_published_federation path).
    rebuilt = build_federation({**pub_profile, "catalogs": profile["catalogs"]}, peers, drop_missing_offers=True)
    assert rebuilt[pub_profile_path] == files[pub_profile_path]


def test_refresh_federation_drop_missing_offers_validation_and_behavior(federation, tmp_path):
    from ddk.federation_publish import publish_federation
    from ddk.federation_refresh import refresh_federation as _refresh_federation
    from ddk.publication import ExpectedPointer
    from range_fixture import serve

    profile, peers, store = federation

    def fetch(url):
        assert url.startswith(BASE)
        return store.get_bytes(url.removeprefix(BASE))

    publish_federation(profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)
    with_missing_offer = {
        **profile,
        "title": "With optional offer",
        "feeds": [{"catalog": "works", "origin": "https://reader.example",
                   "tables": [{"dataset": "nonexistent", "location": "https://files.example/missing.parquet"}]}],
    }
    with serve(fetch) as files:
        with pytest.raises(CodedError, match="Unpublished feeds"):
            _refresh_federation(with_missing_offer, tmp_path / "strict", fetch=fetch, public_files=files,
                                drop_missing_offers=False)
        with pytest.raises(CodedError, match="drop_missing_offers must be a boolean"):
            _refresh_federation(with_missing_offer, tmp_path / "bad-type", fetch=fetch, public_files=files,
                                drop_missing_offers="false")  # type: ignore[arg-type]
        checked = _refresh_federation(with_missing_offer, tmp_path / "dropped", fetch=fetch, public_files=files,
                                      drop_missing_offers=True)
    assert checked["status"] == "checked"
    assert any(item.startswith("feeds:") for item in checked.get("leftOut", []))
