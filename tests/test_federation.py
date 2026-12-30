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
from ddk.documents import CodedError
from ddk.federation import _graph, _release, build_federation, is_federation_asset_key
import ddk.federation_refresh as federation_refresh
from ddk import catalog_review
from ddk.federation_refresh import (
    load_published_profile,
    refresh_federation as _refresh_federation,
    refresh_published_federation as _refresh_published_federation,
)
from ddk.federation_publish import (
    is_federation_asset_key as publish_is_federation_asset_key,
    link_member,
    publish_federation,
)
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

    # Top-level size falls back to the sum of positive member sizes when omitted.
    no_top = {"location": BASE, "members": members}
    assert _files(no_top, {"sha256": "0" * 64}, grants)["byteSize"] == sum(m["byteSize"] for m in members)
    live_no_top = _files(no_top, {"sourceMode": "live_external"}, grants)
    assert live_no_top["observedByteSize"] == sum(m["byteSize"] for m in members) and "byteSize" not in live_no_top

    # Non-positive, boolean, or non-integer sizes fail closed.
    for bad in (0, -1, True, "9"):
        with pytest.raises(CodedError, match="positive integer"):
            _files({"location": BASE + "one.parquet", "byteSize": bad}, {"sha256": "0" * 64}, grants)
        with pytest.raises(CodedError, match="positive integer"):
            _files({"location": BASE, "members": [{**members[0], "byteSize": bad}]}, {"sha256": "0" * 64}, grants)

    # Record-graph validator distinguishes pinned byteSize from live_external observedByteSize.
    from ddk.federation import validate_record_graph_byte_sizes

    validate_record_graph_byte_sizes({"nodes": [
        {"catalogId": "a", "alias": "pinned", **pinned},
        {"catalogId": "b", "alias": "live", **live},
    ]}, require_present=True)
    with pytest.raises(CodedError, match="missing positive observedByteSize"):
        validate_record_graph_byte_sizes({"nodes": [
            {"catalogId": "b", "alias": "live", "sourceMode": "live_external", "location": BASE + "x.parquet"},
        ]}, require_present=True)
    with pytest.raises(CodedError, match="must not set byteSize"):
        validate_record_graph_byte_sizes({"nodes": [
            {"catalogId": "b", "alias": "live", "sourceMode": "live_external", "byteSize": 5, "observedByteSize": 5},
        ]})
    with pytest.raises(CodedError, match="positive integer"):
        validate_record_graph_byte_sizes({"nodes": [
            {"catalogId": "a", "alias": "pinned", "byteSize": 0},
        ]})
    with pytest.raises(CodedError, match="positive integer"):
        validate_record_graph_byte_sizes({"nodes": [
            {"catalogId": "b", "alias": "live", "sourceMode": "live_external", "observedByteSize": 0},
        ]})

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


def refresh_published_federation(
    federation_url,
    output,
    *,
    fetch,
    storage=None,
    allowed_origins=None,
    fallback_profile=None,
    allow_removed_joins=None,
):
    with serve(fetch) as files:
        return _refresh_published_federation(
            federation_url,
            output,
            fetch=fetch,
            storage=storage,
            public_files=files,
            allowed_origins=allowed_origins,
            fallback_profile=fallback_profile,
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


def test_refresh_finishes_when_the_title_check_fails(federation, tmp_path, monkeypatch, caplog):
    profile, store, fetch = _published(federation)
    profile["title"] = "Updated title"

    def broken(titles):
        raise RuntimeError("broken title check")
    monkeypatch.setattr(catalog_review, "shared_titles", broken)
    published = refresh_federation(profile, tmp_path / "new", fetch=fetch, storage=store)
    assert published["status"] == "published"
    assert json.loads(fetch(URL))["release_id"] == published["release"]
    assert "broken title check" in caplog.text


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
    original, calls = RangeFiles.head, 0

    def replaced(files, url):
        nonlocal calls
        calls += 1
        newer = pa.BufferOutputStream()
        pq.write_table(pa.table({"code": ["A"] * calls, "kind": ["person"] * calls}), newer)
        store.put_bytes(key, newer.getvalue().to_pybytes())
        return original(files, url)
    monkeypatch.setattr(RangeFiles, "head", replaced)
    with pytest.raises(CodedError, match="Live file changed for " + BASE + key) as exc_info:
        refresh_federation(profile, tmp_path / "raced", storage=store, fetch=fetch)
    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert calls == 2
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


def _publish_catalog_to_store(
    store,
    root: Path,
    name: str,
    *,
    rows: dict,
    base: str = BASE,
    parquet_filename: str = "data.parquet",
    concepts: list | None = None,
    identities: list | None = None,
    federation_url: str | None = None,
):
    raw = pa.BufferOutputStream()
    pq.write_table(pa.table(rows), raw)
    data = raw.getvalue().to_pybytes()
    key = f"{name}/{parquet_filename}"
    store.put_bytes(key, data)
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "status": "active",
        "id": f"urn:test:{name}",
        "name": name,
        "version": "1.0.0",
        "schema": [{
            "name": name,
            "physicalName": name,
            "physicalType": "table",
            "properties": [
                {"name": col, "logicalType": "string", "physicalType": "string", "required": True}
                for col in rows
            ],
        }],
    }
    file = ExternalParquetObjectSpec(
        table_name=name, remote_key=key, sha256=sha256(data).hexdigest(), size=len(data), rows=len(next(iter(rows.values())))
    )
    bundle = build_external_generation_bundle(
        tables=[ExternalTableSpec(table_name=name, contract=contract, members=(file,))],
        destination=RemoteDestination(
            owned_prefix="s3://bucket/" + name,
            release_prefix=name + "/releases",
            pointer_key=name + "/current.json",
            properties={"public_base_url": base.rstrip("/")},
        ),
        catalog_id="urn:test:catalog:" + name,
        output_dir=root,
        storage=store,
        federation_url=federation_url,
    )
    cat_path = root / "catalog.ddk.json"
    cat_doc = json.loads(cat_path.read_bytes())
    if concepts is not None:
        cat_doc["concepts"] = concepts
    if identities is not None:
        cat_doc["identities"] = identities
    cat_bytes = (json.dumps(cat_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
    cat_path.write_bytes(cat_bytes)
    cat_sha = sha256(cat_bytes).hexdigest()

    lock_path = root / "catalog.lock.json"
    lock_doc = json.loads(lock_path.read_bytes())
    for row in lock_doc["extensions"]["urn:ddk:catalog:output-set"]:
        if row["path"] == "catalog.ddk.json":
            row["sha256"] = cat_sha
    lock_bytes = (json.dumps(lock_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
    lock_path.write_bytes(lock_bytes)
    lock_sha = sha256(lock_bytes).hexdigest()

    manifest = json.loads(bundle.plan.manifest_bytes)
    for item in manifest["catalog_artifacts"]:
        if item["name"] == "catalog.ddk.json":
            item["sha256"] = cat_sha
            item["size"] = len(cat_bytes)
        elif item["name"] == "catalog.lock.json":
            item["sha256"] = lock_sha
            item["size"] = len(lock_bytes)
    manifest_bytes = (json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n").encode()
    manifest_sha = sha256(manifest_bytes).hexdigest()

    pointer = json.loads(bundle.plan.pointer_bytes)
    pointer["release_manifest"]["sha256"] = manifest_sha
    pointer["release_manifest"]["size"] = len(manifest_bytes)
    pointer_bytes = (json.dumps(pointer, sort_keys=True, separators=(",", ":")) + "\n").encode()

    store.put_bytes(name + "/current.json", pointer_bytes)
    store.put_bytes(pointer["release_manifest"]["remote_key"], manifest_bytes)
    member = None
    for item in manifest["catalog_artifacts"]:
        if item["name"].startswith("iceberg/"):
            continue
        store.put_bytes(item["remote_key"], Path(root, item["name"]).read_bytes())
        if item["name"] == "catalog.ddk.json":
            member = {
                "id": "urn:test:catalog:" + name,
                "title": name,
                "url": base + item["remote_key"],
                "lockSha256": lock_sha,
                "current": base + name + "/current.json",
            }
    assert member is not None
    return member


def _install_legacy_release_without_profile(store, base_prefix="federation"):
    """Rewrite the live federation manifest to mimic a pre-ddk-ccmp release lacking 'profile'."""
    cur_key = f"{base_prefix}/current.json"
    ptr = json.loads(store.get_bytes(cur_key))
    base = ptr["id"]
    fed_key = ptr["federation"]["url"].removeprefix(BASE)
    fed = json.loads(store.get_bytes(fed_key))
    assert "profile" in fed
    fed.pop("profile")
    fed_bytes = (json.dumps(fed, sort_keys=True, separators=(",", ":")) + "\n").encode()
    fed_sha = sha256(fed_bytes).hexdigest()
    new_fed_rel = f"releases/{fed_sha}/federation.json"
    store.put_bytes(f"{base_prefix}/{new_fed_rel}", fed_bytes)
    ptr["release_id"] = fed_sha
    ptr["federation"] = {"url": base + new_fed_rel, "sha256": fed_sha, "size": len(fed_bytes)}
    ptr_bytes = (json.dumps(ptr, sort_keys=True, separators=(",", ":")) + "\n").encode()
    store.put_bytes(cur_key, ptr_bytes)
    return ptr, fed


def test_published_profile_discovers_added_catalog_and_refreshes_without_local_profile(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))

    # 1. Initial reviewed publish emits pinned objects/<sha>/profile.json without volatile url/lockSha256.
    profile_with_policy = {
        **profile,
        "requiredDiscovery": ["works"],
        "parquetOrigins": ["https://data.example.org"],
    }
    publish_federation(
        profile_with_policy,
        peers,
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    ptr1 = json.loads(fetch(URL))
    fed1 = json.loads(fetch(ptr1["federation"]["url"]))
    prof_ref1 = fed1["profile"]
    assert prof_ref1["url"] == profile["id"] + f"objects/{prof_ref1['sha256']}/profile.json"
    pinned_prof1 = json.loads(fetch(prof_ref1["url"]))
    assert set(pinned_prof1["catalogs"]) == {"authors", "works"}
    for spec in pinned_prof1["catalogs"].values():
        assert set(spec) == {"id", "title", "current"}
    assert pinned_prof1["requiredDiscovery"] == ["works"]
    assert pinned_prof1["parquetOrigins"] == ["https://data.example.org"]

    # 2. Reviewed publish adds a 3rd catalog (`citations`) + relationship.
    cit_peer = tmp_path / "citations-v1"
    cit_member = _publish_catalog_to_store(
        store,
        cit_peer,
        "citations",
        rows={"code": ["A"], "kind": ["article"]},
        parquet_filename="v1.parquet",
    )
    profile_3 = {
        **profile_with_policy,
        "catalogs": {**profile_with_policy["catalogs"], "citations": cit_member},
        "relationships": [
            *profile_with_policy["relationships"],
            {
                "id": "urn:test:cited",
                "source": {"catalog": "works", "dataset": "works", "fields": ["code"]},
                "target": {"catalog": "citations", "dataset": "citations", "fields": ["code"]},
            },
        ],
    }
    prior_bytes = store.get_bytes("federation/current.json")
    expected = ExpectedPointer.present(
        store.head_object("federation/current.json")["etag"],
        sha256(prior_bytes).hexdigest(),
        len(prior_bytes),
    )
    publish_federation(
        profile_3,
        {**peers, "citations": cit_peer},
        storage=store,
        expected_pointer=expected,
        read_public=fetch,
    )
    ptr2 = json.loads(fetch(URL))
    fed2 = json.loads(fetch(ptr2["federation"]["url"]))
    prof_ref2 = fed2["profile"]
    assert prof_ref2["sha256"] != prof_ref1["sha256"]

    # 3. Unchanged rerun via refresh_published_federation(URL) skips probing with zero local profile.
    def no_parquet(url):
        assert not url.endswith(".parquet")
        return fetch(url)

    noop = refresh_published_federation(
        URL,
        tmp_path / "noop",
        fetch=no_parquet,
        storage=store,
        allowed_origins=["https://data.example.org"],
    )
    assert noop["status"] == "unchanged" and noop["records"] is None and noop["joins"] == 2

    # 4. `citations` publishes a new release (v2); refresh_published_federation discovers and refreshes it
    # with ZERO local/wheel profile update and reuses the exact same pinned profile.json!
    cit_member_v2 = _publish_catalog_to_store(
        store,
        tmp_path / "citations-v2",
        "citations",
        rows={"code": ["A", "B"], "kind": ["article", "book"]},
        parquet_filename="v2.parquet",
    )
    assert cit_member_v2["lockSha256"] != cit_member["lockSha256"]

    puts = []
    orig_put = store.put_bytes

    def track_put(key, data, **kwargs):
        puts.append(key)
        return orig_put(key, data, **kwargs)

    store.put_bytes = track_put
    refreshed = refresh_published_federation(
        URL,
        tmp_path / "refreshed",
        fetch=fetch,
        storage=store,
        allowed_origins=["https://DATA.Example.ORG:443"],
    )
    assert refreshed["status"] == "published"
    assert refreshed["joins"] == 2
    assert refreshed["members"]["citations"]["lockSha256"] == cit_member_v2["lockSha256"]
    ptr3 = json.loads(fetch(URL))
    fed3 = json.loads(fetch(ptr3["federation"]["url"]))
    assert fed3["profile"] == prof_ref2
    assert not any(k.endswith("/profile.json") for k in puts)

    # 5. Another rerun is immediately unchanged with zero Parquet reads.
    again = refresh_published_federation(
        URL,
        tmp_path / "again",
        fetch=no_parquet,
        storage=store,
        allowed_origins=["https://data.example.org"],
    )
    assert again["status"] == "unchanged" and again["records"] is None


def test_published_profile_refuses_tampering_removed_redirected_and_disallowed_origins(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    publish_federation(profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)

    ptr = json.loads(fetch(URL))
    fed = json.loads(fetch(ptr["federation"]["url"]))
    prof_url = fed["profile"]["url"]
    prof_bytes = fetch(prof_url)

    # 1. Tampered profile.json bytes (same size -> SHA-256 mismatch; different size -> size mismatch).
    same_size_tamper = prof_bytes.replace(b"Test federation", b"Evil federation")
    assert len(same_size_tamper) == len(prof_bytes)
    with pytest.raises(ValueError, match="digest mismatch"):
        load_published_profile(URL, fetch=lambda u: same_size_tamper if u == prof_url else fetch(u))
    with pytest.raises(ValueError, match="Size mismatch"):
        load_published_profile(URL, fetch=lambda u: prof_bytes + b" " if u == prof_url else fetch(u))

    # 2. Mismatched profile URL / invalid sha256 / bool size / profile=None in manifest.
    def _resign_manifest(mutated_fed):
        m_bytes = (json.dumps(mutated_fed, sort_keys=True, separators=(",", ":")) + "\n").encode()
        m_sha = sha256(m_bytes).hexdigest()
        m_url = profile["id"] + f"releases/{m_sha}/federation.json"
        p_bytes = (json.dumps({**ptr, "release_id": m_sha, "federation": {"url": m_url, "sha256": m_sha, "size": len(m_bytes)}}, sort_keys=True, separators=(",", ":")) + "\n").encode()
        return lambda u: p_bytes if u == URL else (m_bytes if u == m_url else fetch(u))

    for bad_prof_ref in (
        None,
        {**fed["profile"], "url": profile["id"] + f"objects/{fed['profile']['sha256']}/other.json"},
        {**fed["profile"], "url": "https://evil.example.org/objects/" + fed["profile"]["sha256"] + "/profile.json"},
        {**fed["profile"], "sha256": "Z" * 64},
        {**fed["profile"], "size": True},
        {**fed["profile"], "size": 0},
    ):
        with pytest.raises(ValueError, match="Invalid predecessor profile pin"):
            load_published_profile(URL, fetch=_resign_manifest({**fed, "profile": bad_prof_ref}))

    # 3. Validly pinned profile.json with removed, redirected, or undeclared extra catalog fails BEFORE any member fetch or storage write.
    def _with_signed_profile_doc(doc):
        p_raw = (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        p_sha = sha256(p_raw).hexdigest()
        p_url = profile["id"] + f"objects/{p_sha}/profile.json"
        base_fetch = _resign_manifest({**fed, "profile": {"url": p_url, "sha256": p_sha, "size": len(p_raw)}})
        return lambda u: p_raw if u == p_url else base_fetch(u)

    orig_doc = json.loads(prof_bytes)
    writes = []
    orig_put = store.put_bytes
    store.put_bytes = lambda *a, **kw: (writes.append(a[0]), orig_put(*a, **kw))[1]

    def _forbid_member_fetch(inner_fetch):
        def guarded(url):
            assert not url.endswith("/authors/current.json") and not url.endswith("/works/current.json"), f"Unexpected member fetch: {url}"
            return inner_fetch(url)
        return guarded

    # Removed catalog in profile.json
    removed_doc = {**orig_doc, "catalogs": {"authors": orig_doc["catalogs"]["authors"]}}
    with pytest.raises(ValueError, match="Removed or redirected registration works"):
        refresh_published_federation(URL, tmp_path / "rem-prof", fetch=_forbid_member_fetch(_with_signed_profile_doc(removed_doc)), storage=store)

    # Redirected current URL in profile.json
    redirected_doc = {
        **orig_doc,
        "catalogs": {
            **orig_doc["catalogs"],
            "authors": {**orig_doc["catalogs"]["authors"], "current": "https://evil.example.org/authors/current.json"},
        },
    }
    with pytest.raises(ValueError, match="Removed or redirected registration authors"):
        refresh_published_federation(URL, tmp_path / "redir-prof", fetch=_forbid_member_fetch(_with_signed_profile_doc(redirected_doc)), storage=store)

    # Extra undeclared catalog in profile.json
    extra_doc = {
        **orig_doc,
        "catalogs": {
            **orig_doc["catalogs"],
            "rogue": {"id": "urn:test:catalog:rogue", "title": "rogue", "current": BASE + "rogue/current.json"},
        },
    }
    with pytest.raises(ValueError, match="catalog set differs"):
        refresh_published_federation(URL, tmp_path / "extra-prof", fetch=_forbid_member_fetch(_with_signed_profile_doc(extra_doc)), storage=store)

    # Mismatched profile["id"]
    bad_id_doc = {**orig_doc, "id": "https://other.example.org/federation/"}
    with pytest.raises(ValueError, match="id mismatch"):
        load_published_profile(URL, fetch=_with_signed_profile_doc(bad_id_doc))

    # 4. Removed or redirected registration via explicit profile in refresh_federation also refuses BEFORE storage write.
    with pytest.raises(ValueError, match="Removed or redirected registration works"):
        refresh_federation({**profile, "catalogs": {"authors": profile["catalogs"]["authors"]}}, tmp_path / "rem-explicit", fetch=fetch, storage=store)
    with pytest.raises(ValueError, match="Removed or redirected registration authors"):
        refresh_federation(
            {
                **profile,
                "catalogs": {
                    **profile["catalogs"],
                    "authors": {**profile["catalogs"]["authors"], "current": "https://evil.example.org/authors/current.json"},
                },
            },
            tmp_path / "redir-explicit",
            fetch=fetch,
            storage=store,
        )

    # 5. Disallowed / malformed allowed_origins fail closed BEFORE any fetch or storage write.
    for bad_origins in (
        "https://data.example.org",
        b"https://data.example.org",
        [],
        {"https://data.example.org": True},
        ["http://data.example.org"],
        ["https://data.example.org/path"],
        ["https://data.example.org/"],
        ["https://data.example.org:"],
    ):
        with pytest.raises(ValueError):
            load_published_profile(URL, fetch=lambda u: (_ for _ in ()).throw(AssertionError(f"Unexpected fetch {u}")), allowed_origins=bad_origins)

    # Disallowed federation base origin fails BEFORE even fetching federation_url.
    with pytest.raises(ValueError, match="Federation origin not in allowed_origins"):
        load_published_profile(
            URL,
            fetch=lambda u: (_ for _ in ()).throw(AssertionError(f"Unexpected fetch {u}")),
            allowed_origins=["https://other.example.org"],
        )

    # Disallowed catalog origin fails BEFORE any member fetch or storage write.
    store.put_bytes = orig_put
    cross_origin_base = "https://peer.example.org/"
    peer_ext_dir = tmp_path / "ext-peer"
    ext_member = _publish_catalog_to_store(
        store,
        peer_ext_dir,
        "external",
        rows={"code": ["A"], "kind": ["person"]},
        base=cross_origin_base,
    )
    ext_profile = {**profile, "catalogs": {**profile["catalogs"], "external": ext_member}}
    prior_bytes = store.get_bytes("federation/current.json")
    expected = ExpectedPointer.present(
        store.head_object("federation/current.json")["etag"], sha256(prior_bytes).hexdigest(), len(prior_bytes)
    )
    ext_fetch = lambda u: store.get_bytes(u.removeprefix(BASE if u.startswith(BASE) else cross_origin_base))
    publish_federation(ext_profile, {**peers, "external": peer_ext_dir}, storage=store, expected_pointer=expected, read_public=ext_fetch)

    store.put_bytes = lambda *a, **kw: (writes.append(a[0]), orig_put(*a, **kw))[1]
    with pytest.raises(ValueError, match="Catalog external origin not in allowed_origins"):
        refresh_published_federation(
            URL,
            tmp_path / "blocked-origin",
            fetch=_forbid_member_fetch(ext_fetch),
            storage=store,
            allowed_origins=["https://data.example.org"],
        )
    assert writes == []


def test_published_profile_legacy_fallback_and_upgrade(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    publish_federation(profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)
    _install_legacy_release_without_profile(store)

    # Without fallback_profile, legacy release lacking 'profile' fails closed with the exact guidance.
    with pytest.raises(ValueError, match="lacks a pinned profile"):
        refresh_published_federation(URL, tmp_path / "no-fb", fetch=fetch, storage=store)

    # Fallback with removed or redirected catalog fails closed BEFORE any storage write.
    writes = []
    orig_put = store.put_bytes
    store.put_bytes = lambda *a, **kw: (writes.append(a[0]), orig_put(*a, **kw))[1]

    with pytest.raises(ValueError, match="Removed or redirected registration works"):
        refresh_published_federation(
            URL,
            tmp_path / "fb-removed",
            fetch=fetch,
            storage=store,
            fallback_profile={**profile, "catalogs": {"authors": profile["catalogs"]["authors"]}},
        )
    with pytest.raises(ValueError, match="Removed or redirected registration authors"):
        refresh_published_federation(
            URL,
            tmp_path / "fb-redirected",
            fetch=fetch,
            storage=store,
            fallback_profile={
                **profile,
                "catalogs": {
                    **profile["catalogs"],
                    "authors": {**profile["catalogs"]["authors"], "current": "https://evil.example.org/authors/current.json"},
                },
            },
        )
    assert writes == []

    # Valid fallback_profile upgrades the legacy release cleanly to include objects/<sha>/profile.json.
    store.put_bytes = orig_put
    upgraded = refresh_published_federation(
        URL,
        tmp_path / "upgraded",
        fetch=fetch,
        storage=store,
        fallback_profile=profile,
        allowed_origins=["https://data.example.org"],
    )
    assert upgraded["status"] == "published"
    ptr = json.loads(fetch(URL))
    fed = json.loads(fetch(ptr["federation"]["url"]))
    assert "profile" in fed and fed["profile"]["url"].endswith("/profile.json")

    # Subsequent refresh needs NO fallback_profile and skips Parquet scans as unchanged.
    def no_parquet(url):
        assert not url.endswith(".parquet")
        return fetch(url)

    steady = refresh_published_federation(
        URL,
        tmp_path / "steady",
        fetch=no_parquet,
        storage=store,
        allowed_origins=["https://data.example.org"],
    )
    assert steady["status"] == "unchanged" and steady["records"] is None


def test_federation_asset_key_contract_end_to_end_and_prefix_fenced_storage(tmp_path):
    assert is_federation_asset_key is publish_is_federation_asset_key

    prefix = "ddk-catalogs/federation"
    fed_base = BASE + prefix + "/"
    fed_url = fed_base + "current.json"
    store = LocalFilesystemStorageAdapter(tmp_path / "store")

    concept = "urn:test:concept:code"
    peer_a, peer_b = tmp_path / "alpha", tmp_path / "beta"
    mem_a = _publish_catalog_to_store(
        store,
        peer_a,
        "alpha",
        rows={"code": ["A", "B"], "kind": ["person", "firm"]},
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "alpha", "path": [{"field": "code"}]}]}],
        identities=[{"dataset": "alpha", "kind": "key", "scope": "dataset_version", "meaning": "pk", "fields": [{"path": [{"field": "code"}], "virtual": False, "physicalType": "string"}]}],
    )
    mem_b = _publish_catalog_to_store(
        store,
        peer_b,
        "beta",
        rows={"code": ["A", "C"], "other": ["A", "C"]},
        concepts=[{
            "concept": concept,
            "definition": "code",
            "conceptKind": "identifier",
            "fields": [
                {"dataset": "beta", "path": [{"field": "code"}]},
                {"dataset": "beta", "path": [{"field": "other"}]},
            ],
        }],
    )
    profile = {
        "id": fed_base,
        "title": "Contract federation",
        "catalogs": {"alpha": mem_a, "beta": mem_b},
        "relationships": [{
            "id": "urn:test:explicit",
            "source": {"catalog": "alpha", "dataset": "alpha", "fields": ["code"]},
            "target": {"catalog": "beta", "dataset": "beta", "fields": ["code"]},
        }],
        "deriveJoins": True,
        "example": {
            "description": "Trace A",
            "start": "A",
            "end": "A",
            "path": [{"id": "urn:test:explicit", "direction": "forward"}],
        },
    }

    # 1. Real build_federation() emits ALL expected artifact categories, and 100% pass is_federation_asset_key().
    files = build_federation(profile, {"alpha": peer_a, "beta": peer_b})
    assert "current.json" in files
    assert any(k.startswith("releases/") and k.endswith("/federation.json") for k in files)
    assert any(k.endswith("/record-graph.json") for k in files)
    assert any(k.endswith("/routes.sql") for k in files)
    assert any(k.endswith("/traverse.sql") for k in files)
    assert any(k.endswith("/ontology-index.json") for k in files)
    assert any("/ontology-concepts-000.json" in k for k in files)
    assert any(k.endswith("/profile.json") for k in files)

    for rel in files:
        assert is_federation_asset_key(prefix, f"{prefix}/{rel}"), f"Rejected real emitted key: {rel}"
        assert is_federation_asset_key(f"/{prefix}/", f"{prefix}/{rel}")
        assert is_federation_asset_key("", rel)

    # 2. Prefix-fenced storage adapter admits 100% of real publish_federation + refresh_published_federation writes.
    class PrefixFencedStorage:
        def __init__(self, inner, allowed_prefix):
            self._inner = inner
            self._prefix = allowed_prefix
            self.written_keys = []

        def head_object(self, key):
            return self._inner.head_object(key)

        def get_bytes(self, key):
            return self._inner.get_bytes(key)

        def put_bytes(self, key, data, **kwargs):
            if not is_federation_asset_key(self._prefix, key):
                raise PermissionError(f"Disallowed federation write key: {key}")
            self.written_keys.append(key)
            return self._inner.put_bytes(key, data, **kwargs)

    fenced = PrefixFencedStorage(store, prefix)
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    publish_federation(
        profile,
        {"alpha": peer_a, "beta": peer_b},
        storage=fenced,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    assert len(fenced.written_keys) == len(files)

    # Refresh after member update also writes exclusively admitted keys through the fenced adapter.
    _publish_catalog_to_store(
        store,
        tmp_path / "beta-v2",
        "beta",
        rows={"code": ["A", "B", "C"], "other": ["A", "B", "C"]},
        parquet_filename="v2.parquet",
        concepts=[{
            "concept": concept,
            "definition": "code",
            "conceptKind": "identifier",
            "fields": [
                {"dataset": "beta", "path": [{"field": "code"}]},
                {"dataset": "beta", "path": [{"field": "other"}]},
            ],
        }],
    )
    fenced.written_keys.clear()
    refreshed = refresh_published_federation(fed_url, tmp_path / "fenced-refresh", fetch=fetch, storage=fenced)
    assert refreshed["status"] == "published"
    assert fenced.written_keys and all(is_federation_asset_key(prefix, k) for k in fenced.written_keys)

    # 3. Escaping, malformed, and local-only keys are strictly rejected.
    good_sha = "a" * 64
    for bad_prefix, bad_key in (
        (prefix, f"{prefix}-evil/current.json"),
        (prefix, f"other/current.json"),
        (prefix, f"/{prefix}/current.json"),
        (prefix, f"{prefix}/../other/current.json"),
        (prefix, f"{prefix}/current.json\n"),
        (prefix, f"{prefix}/resolved.json"),
        (prefix, f"{prefix}/checks.json"),
        (prefix, f"{prefix}/releases/{'A' * 64}/federation.json"),
        (prefix, f"{prefix}/releases/{'a' * 63}/federation.json"),
        (prefix, f"{prefix}/objects/{good_sha}/other.json"),
        (prefix, f"{prefix}/objects/{good_sha}/ontology-catalog-alpha.json"),
        (prefix, f"{prefix}/objects/{good_sha}/ontology-concepts-00.json"),
        (prefix, f"{prefix}/objects/{good_sha}/profile.json?x=1"),
        (prefix, f"{prefix}/objects/{good_sha}/profile.json#frag"),
        (prefix, f"{prefix}/objects/{good_sha}/%70rofile.json"),
        (f"{prefix}/../escape", f"{prefix}/../escape/current.json"),
        ("a//b", "a//b/current.json"),
        ("   ", "current.json"),
        ("", "/current.json"),
        (None, f"{prefix}/current.json"),
    ):
        assert not is_federation_asset_key(bad_prefix, bad_key), f"Should reject ({bad_prefix!r}, {bad_key!r})"
    with pytest.raises(PermissionError):
        fenced.put_bytes(f"{prefix}-evil/current.json", b"{}")


def test_federation_cli_refresh_published_url_and_legacy_fallback(federation, tmp_path, monkeypatch, capsys):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    publish_federation(profile, peers, storage=store, expected_pointer=ExpectedPointer.absent(), read_public=fetch)

    orig_refresh_pub = federation_refresh.refresh_published_federation
    orig_refresh = federation_refresh.refresh_federation

    with serve(fetch) as public_files:
        def _refresh_pub_stub(url, out, **kw):
            kw.setdefault("fetch", fetch)
            kw.setdefault("public_files", public_files)
            return orig_refresh_pub(url, out, **kw)

        def _refresh_stub(prof, out, **kw):
            kw.setdefault("fetch", fetch)
            kw.setdefault("public_files", public_files)
            return orig_refresh(prof, out, **kw)

        monkeypatch.setattr(federation_refresh, "refresh_published_federation", _refresh_pub_stub)
        monkeypatch.setattr(federation_refresh, "refresh_federation", _refresh_stub)

        # 1. `ddk federation --refresh --federation-url ... --allow-origin ...` works with zero local profile.
        out1 = tmp_path / "cli-pub"
        rc = main([
            "federation",
            "--refresh",
            "--federation-url",
            URL,
            "--allow-origin",
            "https://data.example.org",
            "--output",
            str(out1),
            "--format",
            "json",
        ])
        assert rc == 0
        rep1 = json.loads(capsys.readouterr().out)
        assert rep1["decision"] == "passed"
        assert rep1["metadata"]["federation"]["status"] == "unchanged"

        # 2. Disallowed --allow-origin fails cleanly.
        rc_bad = main([
            "federation",
            "--refresh",
            "--federation-url",
            URL,
            "--allow-origin",
            "https://other.example.org",
            "--output",
            str(tmp_path / "cli-bad-origin"),
            "--format",
            "json",
        ])
        assert rc_bad != 0
        rep_bad = json.loads(capsys.readouterr().out)
        assert rep_bad["decision"] == "error"

        # 3. Legacy release lacking 'profile' succeeds when --fallback-profile is supplied.
        _install_legacy_release_without_profile(store)
        fb_path = tmp_path / "legacy-profile.json"
        fb_path.write_text(json.dumps(profile))
        out_fb = tmp_path / "cli-fallback"
        rc_fb = main([
            "federation",
            "--refresh",
            "--federation-url",
            URL,
            "--fallback-profile",
            str(fb_path),
            "--allow-origin",
            "https://data.example.org",
            "--output",
            str(out_fb),
            "--format",
            "json",
        ])
        assert rc_fb == 0
        rep_fb = json.loads(capsys.readouterr().out)
        assert rep_fb["decision"] == "passed"
        assert rep_fb["metadata"]["federation"]["status"] == "checked"

        # 4. Existing positional `ddk federation refresh PROFILE` and `--refresh --profile` remain backward compatible.
        out_pos = tmp_path / "cli-pos-refresh"
        rc_pos = main(["federation", "refresh", str(fb_path), "--output", str(out_pos), "--format", "json"])
        assert rc_pos == 0
        rep_pos = json.loads(capsys.readouterr().out)
        assert rep_pos["decision"] == "passed"
        assert rep_pos["metadata"]["federation"]["status"] == "checked"

        out_flag = tmp_path / "cli-flag-refresh"
        rc_flag = main(["federation", "--refresh", "--profile", str(fb_path), "--output", str(out_flag), "--format", "json"])
        assert rc_flag == 0
        rep_flag = json.loads(capsys.readouterr().out)
        assert rep_flag["decision"] == "passed"
        assert rep_flag["metadata"]["federation"]["status"] == "checked"

        # 5. Offline `--profile` build mode also works cleanly.
        out_build = tmp_path / "cli-flag-build"
        build_args = ["federation", "--profile", str(fb_path), "--output", str(out_build), "--format", "json"]
        for name, root in peers.items():
            build_args.extend(["--peer-catalog", f"{name}={root}"])
        assert main(build_args) == 0
        rep_build = json.loads(capsys.readouterr().out)
        assert rep_build["decision"] == "passed"
        assert any(f.endswith("/profile.json") for f in rep_build["metadata"]["federation"]["files"])


def test_refresh_published_federation_prevents_toctou_overwrite_and_catalog_resurrection(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))

    # 1. Start at R1 with 3 catalogs (authors, works, citations).
    cit_peer = tmp_path / "citations-v1"
    cit_member = _publish_catalog_to_store(
        store,
        cit_peer,
        "citations",
        rows={"code": ["A"], "kind": ["article"]},
        parquet_filename="v1.parquet",
    )
    profile_r1 = {
        **profile,
        "title": "R1 three catalogs",
        "catalogs": {**profile["catalogs"], "citations": cit_member},
        "relationships": [
            *profile["relationships"],
            {
                "id": "urn:test:cited",
                "source": {"catalog": "works", "dataset": "works", "fields": ["code"]},
                "target": {"catalog": "citations", "dataset": "citations", "fields": ["code"]},
            },
        ],
    }
    publish_federation(
        profile_r1,
        {**peers, "citations": cit_peer},
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    r1_pointer = store.get_bytes("federation/current.json")

    # Advance authors member release so a refresh from R1 attempts to publish a new federation release.
    _publish_catalog_to_store(
        store,
        tmp_path / "authors-v2",
        "authors",
        rows={"code": ["A", "A", "B"], "kind": ["person", "firm", "person"]},
        parquet_filename="v2.parquet",
    )

    def _publish_r2(r2_profile, r2_peers):
        cur = store.get_bytes("federation/current.json")
        exp = ExpectedPointer.present(
            store.head_object("federation/current.json")["etag"], sha256(cur).hexdigest(), len(cur)
        )
        publish_federation(r2_profile, r2_peers, storage=store, expected_pointer=exp, read_public=fetch)
        return store.get_bytes("federation/current.json")

    # 2a. Concurrent catalog-removal R2 lands right after discovery (before storage check) -> must NEVER resurrect `citations`!
    r2_removed_profile = {**profile, "title": "R2 removed citations"}
    switched = False
    r2_bytes = None

    def race_remove_after_discovery(url):
        nonlocal switched, r2_bytes
        data = fetch(url)
        if not switched and url.endswith("/profile.json"):
            switched = True
            r2_bytes = _publish_r2(r2_removed_profile, peers)
        return data

    with pytest.raises(ValueError, match="Storage and public selection differ"):
        refresh_published_federation(
            URL,
            tmp_path / "race-remove-storage",
            fetch=race_remove_after_discovery,
            storage=store,
        )
    assert switched and r2_bytes is not None
    assert store.get_bytes("federation/current.json") == r2_bytes
    r2_fed = json.loads(fetch(json.loads(r2_bytes)["federation"]["url"]))
    assert set(r2_fed["catalogs"]) == {"authors", "works"}

    # 2b. Dry-run (storage=None) with concurrent catalog-removal R2 also fails closed and writes nothing!
    store.put_bytes("federation/current.json", r1_pointer)
    switched = False
    r2_bytes = None
    dry_out = tmp_path / "race-remove-dry"
    with pytest.raises(ValueError, match="Federation changed during refresh"):
        refresh_published_federation(
            URL,
            dry_out,
            fetch=race_remove_after_discovery,
            storage=None,
        )
    assert switched and store.get_bytes("federation/current.json") == r2_bytes
    assert not dry_out.exists()

    # 2c. Late concurrent policy-change R2 landing DURING member fetching (after initial storage check) -> fails before CAS commit!
    store.put_bytes("federation/current.json", r1_pointer)
    r2_policy_profile = {**profile_r1, "title": "R2 reviewed policy change"}
    switched = False
    r2_policy_bytes = None

    def race_policy_during_member_fetch(url):
        nonlocal switched, r2_policy_bytes
        data = fetch(url)
        if not switched and url.endswith("/authors/current.json"):
            switched = True
            r2_policy_bytes = _publish_r2(r2_policy_profile, {**peers, "citations": cit_peer})
        return data

    with pytest.raises(ValueError, match="Federation changed during refresh"):
        refresh_published_federation(
            URL,
            tmp_path / "race-policy-late",
            fetch=race_policy_during_member_fetch,
            storage=store,
        )
    assert switched and r2_policy_bytes is not None
    assert store.get_bytes("federation/current.json") == r2_policy_bytes
    assert json.loads(r2_policy_bytes)["title"] == "R2 reviewed policy change"


def test_published_profile_enforces_parquet_origins_against_allowed_origins(federation, tmp_path):
    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))

    pq_origin = "https://pq.example.org"
    profile_with_pq = {**profile, "parquetOrigins": [pq_origin]}
    publish_federation(
        profile_with_pq,
        peers,
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )

    writes = []
    orig_put = store.put_bytes
    store.put_bytes = lambda *a, **kw: (writes.append(a[0]), orig_put(*a, **kw))[1]

    def _forbid_member_fetch(inner):
        def guarded(url):
            assert not url.endswith("/authors/current.json") and not url.endswith("/works/current.json"), f"Unexpected member fetch: {url}"
            return inner(url)
        return guarded

    # 1. Pinned profile.json with parquetOrigins outside allowed_origins fails closed BEFORE any member fetch or write.
    with pytest.raises(ValueError, match="Parquet origin not in allowed_origins: https://pq.example.org"):
        refresh_published_federation(
            URL,
            tmp_path / "bad-pq-origin",
            fetch=_forbid_member_fetch(fetch),
            storage=store,
            allowed_origins=["https://data.example.org"],
        )

    # 2. Pinned profile.json succeeds when parquetOrigins is included in allowed_origins (case/port normalized).
    loaded = load_published_profile(
        URL,
        fetch=_forbid_member_fetch(fetch),
        allowed_origins=["https://data.example.org", "https://PQ.EXAMPLE.ORG:443"],
    )
    assert loaded["parquetOrigins"] == [pq_origin]

    # 3. Malformed / non-HTTPS parquetOrigins in pinned profile.json fails closed even without allowed_origins.
    ptr = json.loads(fetch(URL))
    fed = json.loads(fetch(ptr["federation"]["url"]))
    orig_doc = json.loads(fetch(fed["profile"]["url"]))

    def _with_signed_profile_doc(doc):
        p_raw = (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        p_sha = sha256(p_raw).hexdigest()
        p_url = profile["id"] + f"objects/{p_sha}/profile.json"
        mut_fed = {**fed, "profile": {"url": p_url, "sha256": p_sha, "size": len(p_raw)}}
        m_raw = (json.dumps(mut_fed, sort_keys=True, separators=(",", ":")) + "\n").encode()
        m_sha = sha256(m_raw).hexdigest()
        m_url = profile["id"] + f"releases/{m_sha}/federation.json"
        ptr_raw = (json.dumps({**ptr, "release_id": m_sha, "federation": {"url": m_url, "sha256": m_sha, "size": len(m_raw)}}, sort_keys=True, separators=(",", ":")) + "\n").encode()
        return lambda u: ptr_raw if u == URL else (m_raw if u == m_url else (p_raw if u == p_url else fetch(u)))

    for bad_pq in ("https://pq.example.org", ["http://pq.example.org"], [123]):
        with pytest.raises(ValueError):
            load_published_profile(URL, fetch=_forbid_member_fetch(_with_signed_profile_doc({**orig_doc, "parquetOrigins": bad_pq})))

    # 4. Legacy release fallback_profile enforces parquetOrigins against allowed_origins and HTTPS validity too.
    store.put_bytes = orig_put
    _install_legacy_release_without_profile(store)
    store.put_bytes = lambda *a, **kw: (writes.append(a[0]), orig_put(*a, **kw))[1]

    with pytest.raises(ValueError, match="Parquet origin not in allowed_origins: https://pq.example.org"):
        refresh_published_federation(
            URL,
            tmp_path / "fb-bad-pq-origin",
            fetch=_forbid_member_fetch(fetch),
            storage=store,
            fallback_profile=profile_with_pq,
            allowed_origins=["https://data.example.org"],
        )
    for bad_pq in ("https://pq.example.org", ["http://pq.example.org"]):
        with pytest.raises(ValueError):
            load_published_profile(
                URL,
                fetch=_forbid_member_fetch(fetch),
                fallback_profile={**profile, "parquetOrigins": bad_pq},
            )
    assert writes == []
