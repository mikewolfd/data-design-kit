"""Offline conformance for DDK-CATALOG-015 static discovery and conditional publication."""

from hashlib import sha256
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from rdflib import Graph, URIRef

from ddk.catalog_access import CatalogError
from ddk.cli import main
from ddk.federation import _graph, _release, build_federation
from ddk.federation_refresh import refresh_federation as _refresh_federation
from ddk.federation_publish import link_member, publish_federation
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (ExpectedPointer, ExternalParquetObjectSpec, ExternalTableSpec, RemoteDestination,
                             build_external_generation_bundle)
from range_fixture import RangeFiles, serve


BASE = "https://data.example.org/"
URL = BASE + "federation/current.json"


@pytest.fixture
def federation(tmp_path, request):
    """Two real public catalogs, each with a tiny Parquet file and a distinct identity. A parameter names live ones."""
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    members, peers = {}, {}
    for name in ("authors", "works"):
        peers[name] = tmp_path / name
        raw = pa.BufferOutputStream()
        pq.write_table(pa.table({"code": ["A", "A"], "kind": ["person", "firm"]}), raw)
        data = raw.getvalue().to_pybytes()
        key = name + "/data.parquet"
        store.put_bytes(key, data)
        contract = {
            "apiVersion": "v3.2.0", "kind": "DataContract", "status": "active",
            "id": f"urn:test:{name}", "name": name, "version": "1.0.0",
            "schema": [{"name": name, "physicalName": name, "physicalType": "table",
                        "properties": [{"name": f, "logicalType": "string", "physicalType": "string",
                                        "required": True} for f in ("code", "kind")]}],
        }
        live = name in getattr(request, "param", ())
        pins = {} if live else {"sha256": sha256(data).hexdigest(), "size": len(data), "rows": 2}
        file = ExternalParquetObjectSpec(table_name=name, remote_key=key, **pins)
        bundle = build_external_generation_bundle(
            tables=[ExternalTableSpec(table_name=name, contract=contract, members=(file,),
                                      source_mode="live_external" if live else "pinned")],
            destination=RemoteDestination(owned_prefix="s3://bucket/" + name,
                                          release_prefix=name + "/releases", pointer_key=name + "/current.json",
                                          properties={"public_base_url": BASE.rstrip("/")}),
            catalog_id="urn:test:catalog:" + name, output_dir=peers[name], storage=store,
            federation_url=URL if name == "works" else None,
        )
        pointer = json.loads(bundle.plan.pointer_bytes)
        store.put_bytes(name + "/current.json", bundle.plan.pointer_bytes)
        store.put_bytes(pointer["release_manifest"]["remote_key"], bundle.plan.manifest_bytes)
        for item in json.loads(bundle.plan.manifest_bytes)["catalog_artifacts"]:
            if item["name"].startswith("iceberg/"):
                continue
            store.put_bytes(item["remote_key"], Path(peers[name], item["name"]).read_bytes())
            if item["name"] == "catalog.ddk.json":
                members[name] = {"id": "urn:test:catalog:" + name, "title": name, "url": BASE + item["remote_key"],
                                 "lockSha256": bundle.lock_sha256, "current": BASE + name + "/current.json"}
    profile = {
        "id": BASE + "federation/", "title": "Test federation", "catalogs": members,
        "relationships": [{"id": "urn:test:wrote",
                           "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"],
                                      "when": {"field": "kind", "equals": "person"}},
                           "target": {"catalog": "works", "dataset": "works", "fields": ["code"]}}],
        "example": {"description": "Check the author", "start": "A", "end": "A",
                    "path": [{"id": "urn:test:wrote", "direction": "forward"}]},
    }
    return profile, peers, store


def test_federation_cli_and_bidirectional_example(federation, tmp_path):
    profile, peers, _ = federation
    spec = tmp_path / "profile.json"
    spec.write_text(json.dumps(profile))
    out = tmp_path / "static"
    args = ["federation", str(spec), "--output", str(out), "--format", "json"]
    for name, root in peers.items():
        args.extend(["--peer-catalog", f"{name}={root}"])
    assert main(args) == 0
    assert main(args) != 0  # never overwrite a staged release

    def follow(ref):
        data = Path(out, ref["url"].removeprefix(profile["id"])).read_bytes()
        assert sha256(data).hexdigest() == ref["sha256"] and len(data) == ref["size"]
        return data

    manifest = follow(json.loads((out / "current.json").read_bytes())["federation"])
    doc = json.loads(manifest)
    rdf = Graph().parse(data=manifest, format="json-ld")
    assert set(rdf.objects(URIRef(profile["id"]), URIRef("http://www.w3.org/ns/dcat#catalog"))) == {
        URIRef("urn:test:catalog:authors"), URIRef("urn:test:catalog:works")}
    assert (URIRef("urn:test:wrote:linkset"), URIRef("http://rdfs.org/ns/void#linkPredicate"),
            URIRef("urn:test:wrote")) in rdf
    graph = json.loads(follow(doc["graph"]))
    assert [n["alias"] for n in graph["nodes"]] == ["authors", "works"]
    assert graph["edges"] == [{"id": "urn:test:wrote", "origin": "federation", "nulls": "skip",
                               "source": {"node": 0, "fields": ["code"], "when": {"field": "kind", "equals": "person"}},
                               "target": {"node": 1, "fields": ["code"]}}]
    sql = follow(doc["example"]["duckdb"]).decode()
    assert 't0."kind" = \'person\'' in sql and 't1."kind" = \'person\'' in sql
    assert sql.count("count(*) AS matching_rows") == 2
    assert "WITH RECURSIVE" in follow(doc["example"]["routes"]).decode()
    assert build_federation(profile, peers)["current.json"] == (out / "current.json").read_bytes()


def test_bad_pins_fields_and_disconnected_examples_fail_closed(federation):
    profile, peers, _ = federation
    profile["example"]["path"] *= 2
    with pytest.raises(ValueError, match="Disconnected"):
        build_federation(profile, peers)
    profile["example"]["path"].pop()
    source = profile["relationships"][0]["source"]
    source["when"]["equals"] = 1
    with pytest.raises(ValueError, match="undisclosed"):
        build_federation(profile, peers)
    source["when"]["equals"] = "person"
    source["when"]["field"] = "private"
    with pytest.raises(ValueError, match="undisclosed"):
        build_federation(profile, peers)
    del source["when"]
    source["fields"] = ["unknown"]
    with pytest.raises(ValueError, match="undisclosed"):
        build_federation(profile, peers)
    profile["catalogs"]["authors"]["lockSha256"] = "0" * 64
    with pytest.raises(CatalogError, match="external pin"):
        build_federation(profile, peers)


def test_publication_requires_readback_and_exact_predecessor(federation):
    profile, peers, store = federation

    def read(url):
        return store.get_bytes(url.removeprefix(BASE))

    def publish(fetch):
        return publish_federation(profile, peers, storage=store, read_public=fetch,
                                  expected_pointer=ExpectedPointer.absent())

    with pytest.raises(ValueError, match="readback"):
        publish(lambda url: b"bad" if url.endswith("/record-graph.json") else read(url))
    with pytest.raises(CatalogError):
        read(URL)
    selected = publish(read)
    assert selected == json.loads(read(URL))
    with pytest.raises(CatalogError, match="already exists"):
        publish(read)
    key = "authors/current.json"
    prior = store.get_bytes(key)
    expected = ExpectedPointer.present(store.head_object(key)["etag"], sha256(prior).hexdigest(), len(prior))
    replaced = json.dumps({**selected, "release_id": "0" * 64}).encode()
    with pytest.raises(ValueError, match="Inconsistent"):
        link_member(BASE + key, URL, storage=store, expected_pointer=expected,
                    read_public=lambda url: replaced if url == URL else read(url))
    assert store.get_bytes(key) == prior
    link = link_member(BASE + key, URL, storage=store, expected_pointer=expected, read_public=read)
    updated = json.loads(store.get_bytes(key))
    assert updated.pop("federation") == link == json.loads(read(BASE + "works/current.json"))["federation"]
    assert updated == json.loads(prior)
    with pytest.raises(CatalogError, match="precondition"):
        link_member(BASE + key, URL, storage=store, expected_pointer=expected, read_public=read)


def test_selected_partial_release_cannot_fall_back_to_historical_data():
    catalog = {"id": "urn:test", "releases": [{"id": "old", "membership": "complete"},
                                             {"id": "new", "membership": "partial"}]}
    assert _release(catalog)["id"] == "old"
    catalog["selections"] = [{"release": "new"}]
    with pytest.raises(ValueError, match="complete selected release"):
        _release(catalog)
    catalog["selections"].append({"release": "old"})
    with pytest.raises(ValueError, match="complete selected release"):
        _release(catalog)


def test_file_list_preserves_hashes_and_virtual_keys(tmp_path):
    from ddk.federation import _files, _parquet

    members = []
    for code in ("001", "002"):
        relative = f"agency_code={code}/part.parquet"
        path = tmp_path / relative
        path.parent.mkdir()
        pq.write_table(pa.table({"id": [1]}), path)
        members.append({"path": BASE + relative, "partitionValues": {"agency_code": code},
                        "byteSize": path.stat().st_size, "sha256": sha256(path.read_bytes()).hexdigest()})
    rep = {"location": BASE, "members": members, "byteSize": sum(m["byteSize"] for m in members)}
    grants = {"agency_code": "string"}
    pinned = _files(rep, {"sha256": "0" * 64}, grants)
    assert "location" not in pinned and "sha256" not in pinned
    assert pinned["members"] == [{k: m[k] for k in ("path", "byteSize", "sha256")} for m in members]
    assert pinned["hiveTypes"] == {"agency_code": "VARCHAR"}
    live = _files(rep, {"sourceMode": "live_external"}, grants)
    assert live["observedByteSize"] == rep["byteSize"] and "byteSize" not in live
    assert live["members"] == [{"path": m["path"], "observedByteSize": m["byteSize"]} for m in members]
    # A reader of selected columns cannot hash the file, so keep the pins that it can compare.
    footed = {**rep, "members": [{**m, "footerSha256": "f" * 64} for m in members]}
    tags = {"sha256": "0" * 64, "memberEtags": {members[1]["path"]: "tag"}}
    first, second = _files(footed, tags, grants)["members"]
    assert first == {**pinned["members"][0], "footerSha256": "f" * 64}
    assert second == {**pinned["members"][1], "footerSha256": "f" * 64, "etag": "tag"}
    single = {"location": BASE + "one.parquet", "byteSize": 9, "footerSha256": "f" * 64}
    assert _files(single, {"sha256": "0" * 64, "etag": "tag"}, grants) == {**single, "sha256": "0" * 64, "etag": "tag"}
    assert _files(single, {"sourceMode": "live_external", "etag": "tag"}, grants) == {
        "sourceMode": "live_external", "observedByteSize": 9, "location": BASE + "one.parquet"}
    with pytest.raises(ValueError, match="repeated"):
        _files({"members": members * 2}, {}, grants)
    with pytest.raises(ValueError, match="file path"):
        _files({"location": BASE}, {}, grants)

    duckdb = pytest.importorskip("duckdb")
    query = _parquet(pinned).replace(BASE, tmp_path.as_posix() + "/")
    with duckdb.connect() as db:
        assert db.execute(f"SELECT agency_code FROM {query} ORDER BY 1").fetchall() == [("001",), ("002",)]


def test_routes_consider_both_conditions_before_ranking(tmp_path):
    from ddk.federation import _routes

    duckdb = pytest.importorskip("duckdb")
    graph = {"nodes": [{"catalogId": "demo", "alias": x} for x in ("a", "b", "c")], "edges": []}
    for name, kind, policy in [("bad", "person", "skip"), ("reject", "firm", "reject"), ("valid", "firm", "skip")]:
        graph["edges"].append({"id": name, "nulls": policy, "source": {"node": 0},
                               "target": {"node": 1, "when": {"field": "kind", "equals": kind}}})
    graph["edges"].append({"id": "end", "nulls": "skip", "source": {"node": 2},
                           "target": {"node": 1, "when": {"all": [{"field": "kind", "equals": "firm"}]}}})
    path = tmp_path / "graph.json"
    path.write_text(json.dumps(graph))
    example = {"path": [{"id": "valid", "direction": "forward"}, {"id": "end", "direction": "reverse"}]}
    query = _routes(graph, {"url": str(path)}, example).decode()
    with duckdb.connect() as db:
        assert db.execute(query).fetchall() == [(2, example["path"])]
        graph["edges"].pop(2)
        path.write_text(json.dumps(graph))
        assert db.execute(query).fetchall() == []


def test_index_sources_require_pins_and_exact_grants(federation):
    from types import SimpleNamespace
    from ddk.indexed_view import _sources

    profile, peers, _ = federation
    view = SimpleNamespace(inputs={"authors": {"authors": ("code",)}})
    source = _sources(profile, peers, view)["authors/authors"]
    assert source["location"] == BASE + "authors/data.parquet"
    assert source["binding"]["releaseId"] and source["sha256"]
    view.inputs["authors"]["authors"] = (("code", "name"),)
    with pytest.raises(ValueError, match="Undisclosed field"):
        _sources(profile, peers, view)
    profile["catalogs"]["authors"]["lockSha256"] = "0" * 64
    with pytest.raises(CatalogError):
        _sources(profile, peers, view)


def refresh_federation(profile, output, *, fetch, storage=None, allow_removed_joins=None):
    with serve(fetch) as files:
        return _refresh_federation(
            profile, output, fetch=fetch, storage=storage, public_files=files,
            allow_removed_joins=allow_removed_joins,
        )


def _published(federation):
    profile, peers, store = federation

    def fetch(url):
        assert url.startswith(BASE)
        return store.get_bytes(url.removeprefix(BASE))

    publish_federation(profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)
    return profile, store, fetch


def test_refresh_resolves_actual_pins_runs_both_directions_then_skips_unchanged(federation, tmp_path):
    profile, store, fetch = _published(federation)
    before = fetch(URL)
    lock = profile["catalogs"]["authors"].pop("lockSha256")
    del profile["catalogs"]["authors"]["url"]
    profile["title"] = "Updated title"
    checked = refresh_federation(profile, tmp_path / "dry", fetch=fetch)
    assert checked["status"] == "checked" and checked["records"]["bidirectional"] == ["urn:test:wrote"]
    assert checked["records"]["exampleHops"] == 1
    assert checked["records"]["links"] == {"urn:test:wrote": {
        "sourceKeys": 1, "targetKeys": 1, "sharedKeys": 1,
        "sourceOverlap": 1.0, "targetOverlap": 1.0,
        "maxSourceRowsPerKey": 1, "maxTargetRowsPerKey": 2}}
    assert "not a digest check" in checked["records"]["integrity"]
    assert json.loads((tmp_path / "dry/resolved.json").read_bytes())["catalogs"]["authors"]["lockSha256"] == lock
    assert fetch(URL) == before
    published = refresh_federation(profile, tmp_path / "new", fetch=fetch, storage=store)
    assert published["status"] == "published"
    assert json.loads(fetch(URL))["release_id"] == checked["release"] == published["release"]

    def no_data(url):
        assert not url.endswith(".parquet")
        return fetch(url)
    again = refresh_federation(profile, tmp_path / "again", fetch=no_data, storage=store)
    assert again["status"] == "unchanged" and again["records"] is None


def test_refresh_keeps_predecessor_if_member_moves_during_immutable_readback(federation, tmp_path):
    profile, store, fetch = _published(federation)
    prior = fetch(URL)
    profile["title"] = "Another release"
    old = json.loads(prior)["federation"]["url"]
    moved = False

    def changing(url):
        nonlocal moved
        if url.endswith("/federation.json") and url != old:
            moved = True
        if moved and url.endswith("/authors/current.json"):
            return fetch(url) + b"\n"
        return fetch(url)

    with pytest.raises(ValueError, match="Member selection changed"):
        refresh_federation(profile, tmp_path / "raced", fetch=changing, storage=store)
    assert moved and fetch(URL) == prior


def test_refresh_rejects_redirected_manifest_bad_file_and_changed_join(federation, tmp_path):
    profile, store, fetch = _published(federation)
    prior = fetch(URL)
    pointer = profile["catalogs"]["authors"]["current"]
    doc = json.loads(fetch(pointer))
    doc["release_manifest"]["remote_key"] = "other/release.manifest.json"
    with pytest.raises(ValueError, match="escaped"):
        refresh_federation(profile, tmp_path / "bad", storage=store,
                           fetch=lambda u: json.dumps(doc).encode() if u == pointer else fetch(u))
    profile["title"] = "Candidate"
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        refresh_federation(profile, tmp_path / "bad", storage=store,
                           fetch=lambda u: bytes(len(fetch(u))) if u.endswith(".parquet") else fetch(u))
    profile["relationships"][0]["source"]["when"]["equals"] = "firm"
    with pytest.raises(ValueError, match="changed joins"):
        refresh_federation(profile, tmp_path / "bad", storage=store, fetch=fetch)
    assert fetch(URL) == prior


@pytest.mark.parametrize("federation", [("works",)], indirect=True)
def test_refresh_rejects_a_live_file_replaced_after_its_columns_were_read(federation, tmp_path, monkeypatch):
    profile, store, fetch = _published(federation)
    prior, key = fetch(URL), "works/data.parquet"
    profile["title"] = "Candidate"
    checked = refresh_federation(profile, tmp_path / "steady", fetch=fetch)
    assert list(checked["records"]["liveObservations"]) == [BASE + key]
    original, newer = RangeFiles.head, pa.BufferOutputStream()
    pq.write_table(pa.table({"code": ["A"], "kind": ["person"]}), newer)

    def replaced(files, url):
        store.put_bytes(key, newer.getvalue().to_pybytes())
        return original(files, url)
    monkeypatch.setattr(RangeFiles, "head", replaced)
    with pytest.raises(ValueError, match="Live file changed for " + BASE + key):
        refresh_federation(profile, tmp_path / "raced", storage=store, fetch=fetch)
    assert fetch(URL) == prior


def test_refresh_requires_records_from_both_example_seeds(federation, tmp_path):
    profile, store, fetch = _published(federation)
    prior = fetch(URL)
    profile["example"]["end"] = "absent"
    with pytest.raises(ValueError, match="No example records from end"):
        refresh_federation(profile, tmp_path / "empty", storage=store, fetch=fetch)
    assert fetch(URL) == prior


def test_only_reviewed_joins_link_independent_releases():
    pin = {"id": "urn:peer", "lockSha256": "old", "audience": "public"}
    members = {"a": {"id": "urn:owner"}, "b": {**pin, "lockSha256": "new"}}
    side = {"dataset": "data", "paths": [[{"field": "key"}]]}
    rel = {"id": "urn:link", "match": "equal", "scope": "version_pair", "nulls": "skip",
           "source": side, "target": {**side, "catalog": "other", "when": {"field": "kind", "equals": "firm"}}}
    catalogs = {"a": {"relationships": [rel], "imports": {"other": pin}}}
    index = {(k, "data"): ({"catalogId": k, "alias": "data"}, {"key": "string", "kind": "string"})
             for k in members}
    with pytest.raises(ValueError, match="pin mismatch"):
        _graph(catalogs, members, index, [])
    review = {"a": {"b": ["urn:link"]}}
    edge, = _graph(catalogs, members, index, [], review)["edges"]
    assert edge["origin"] == "federation" and edge["target"]["when"] == {"field": "kind", "equals": "firm"}
    assert pin["lockSha256"] == "old"
    del index["b", "data"][1]["kind"]
    with pytest.raises(ValueError, match="unusable"):
        _graph(catalogs, members, index, [], review)


def test_refresh_allows_reviewed_join_removals_and_keeps_strict_default(federation, tmp_path):
    profile, store, fetch = _published(federation)
    second_link = {
        "id": "urn:link:extra",
        "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
        "target": {"catalog": "works", "dataset": "works", "fields": ["code"]},
    }
    profile_two = {**profile, "relationships": [*profile["relationships"], second_link]}
    base = tmp_path / "with-two"
    refresh_federation(profile_two, base, fetch=fetch, storage=store)
    _publish_two = json.loads((base / "checks.json").read_bytes())
    assert _publish_two["joins"] == 2

    # Default allow_removed_joins=None still refuses removal.
    with pytest.raises(ValueError, match="Removed or changed joins need review"):
        refresh_federation(profile, tmp_path / "blocked", fetch=fetch, storage=store)

    # Mismatched allow_removed_joins still refuses unlisted removals or stale IDs.
    with pytest.raises(ValueError, match="Removed or changed joins need review"):
        refresh_federation(profile, tmp_path / "wrong-id", fetch=fetch, storage=store, allow_removed_joins={"urn:other"})

    # Removing one reviewed join succeeds cleanly and records removedJoins in receipt.
    reviewed_dir = tmp_path / "reviewed"
    receipt = refresh_federation(profile, reviewed_dir, fetch=fetch, storage=store, allow_removed_joins={"urn:link:extra"})
    assert receipt["removedJoins"] == ["urn:link:extra"]
    assert receipt["joins"] == 1
    assert receipt["status"] == "published"

    # Reject stale allow_removed_joins when the join was NOT removed.
    with pytest.raises(ValueError, match="allow_removed_joins includes joins that were not removed"):
        refresh_federation(profile, tmp_path / "stale-optin", fetch=fetch, storage=store, allow_removed_joins={"urn:link:extra"})

    # Modified remaining join still fails even when allow_removed_joins is passed.
    modified_profile = {
        **profile,
        "relationships": [{**profile["relationships"][0], "source": {**profile["relationships"][0]["source"], "when": {"field": "kind", "equals": "firm"}}}],
    }
    with pytest.raises(ValueError, match="Removed or changed joins need review"):
        refresh_federation(modified_profile, tmp_path / "modified", fetch=fetch, storage=store, allow_removed_joins=set())

    # Passing bare str or bytes for allow_removed_joins is rejected cleanly rather than iterating characters.
    for bad_opt in ("urn:link:extra", b"urn:link:extra"):
        with pytest.raises(ValueError, match="collection of join IDs"):
            refresh_federation(profile, tmp_path / "bad-str-optin", fetch=fetch, storage=store, allow_removed_joins=bad_opt)
