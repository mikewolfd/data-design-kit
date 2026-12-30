"""Tests for ddk-xvb7: skip unchanged links during federation refresh using prior checks."""

from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.cli import main
from ddk.documents import CodedError
import ddk.federation_probe as probe
from ddk.federation_publish import publish_federation
import ddk.federation_refresh as federation_refresh
from ddk.federation_refresh import (
    refresh_federation as _refresh_federation,
    refresh_published_federation as _refresh_published_federation,
)
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    ExpectedPointer,
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
)
from range_fixture import serve

pytest.importorskip("duckdb")

BASE = "https://data.example.org/"
URL = BASE + "federation/current.json"


def _parquet_bytes(rows):
    out = pa.BufferOutputStream()
    pq.write_table(pa.table(rows), out)
    return out.getvalue().to_pybytes()


def _footer_sha256(data):
    size = int.from_bytes(data[-8:-4], "little")
    return sha256(data[-8 - size:-8]).hexdigest()


def _publish_catalog(
    store,
    root: Path,
    name: str,
    tables: list[tuple[str, dict, dict]],
    *,
    concepts=(),
    identities=(),
    relationships=(),
    federation_url=None,
):
    """Publish a real public DDK catalog. Each table item is (table_name, rows_dict, options_dict)."""
    table_specs = []
    override_logical_types = {}
    override_rep_pins = {}
    for table_name, rows, opts in tables:
        live = bool(opts.get("live"))
        parquet_key = opts.get("remote_key", f"{name}/{table_name}.parquet")
        if "logical_types" in opts:
            override_logical_types[table_name] = opts["logical_types"]
        if "override_footer_sha256" in opts or "override_etag" in opts:
            override_rep_pins[table_name] = {
                **({"footerSha256": opts["override_footer_sha256"]} if "override_footer_sha256" in opts else {}),
                **({"etag": opts["override_etag"]} if "override_etag" in opts else {}),
            }
        member_specs = []
        if "members" in opts:
            for m_key, m_rows, m_parts, m_opts in opts["members"]:
                data = _parquet_bytes(m_rows)
                store.put_bytes(m_key, data)
                pins = {} if live else {
                    "sha256": sha256(data).hexdigest(),
                    "size": len(data),
                    "rows": len(next(iter(m_rows.values()))),
                    **({"footer_sha256": m_opts["footer_sha256"]} if "footer_sha256" in m_opts else {}),
                    **({"etag": m_opts["etag"]} if "etag" in m_opts else {}),
                }
                member_specs.append(
                    ExternalParquetObjectSpec(
                        table_name=table_name,
                        remote_key=m_key,
                        partition_values=m_parts,
                        **pins,
                    )
                )
        else:
            data = store.get_bytes(parquet_key) if opts.get("reuse_existing_bytes") else _parquet_bytes(rows)
            if not opts.get("reuse_existing_bytes"):
                store.put_bytes(parquet_key, data)
            pins = {} if live else {
                "sha256": sha256(data).hexdigest(),
                "size": len(data),
                "rows": len(next(iter(rows.values()))),
                **({"footer_sha256": opts["footer_sha256"]} if "footer_sha256" in opts else {}),
                **({"etag": opts["etag"]} if "etag" in opts else {}),
            }
            member_specs.append(ExternalParquetObjectSpec(table_name=table_name, remote_key=parquet_key, **pins))

        sample_rows = opts["members"][0][1] if "members" in opts else rows
        contract = {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "status": "active",
            "id": f"urn:test:{name}:{table_name}",
            "name": table_name,
            "version": "1.0.0",
            "schema": [{
                "name": table_name,
                "physicalName": table_name,
                "physicalType": "table",
                "properties": [
                    {
                        "name": col,
                        "logicalType": "integer" if isinstance(vals[0], int) and not isinstance(vals[0], bool) else "string",
                        "physicalType": "int64" if isinstance(vals[0], int) and not isinstance(vals[0], bool) else "string",
                        "required": True,
                    }
                    for col, vals in sample_rows.items()
                ],
            }],
        }
        table_specs.append(
            ExternalTableSpec(
                table_name=table_name,
                contract=contract,
                members=tuple(member_specs),
                source_mode="live_external" if live else "pinned",
            )
        )

    bundle = build_external_generation_bundle(
        tables=table_specs,
        destination=RemoteDestination(
            owned_prefix="s3://bucket/" + name,
            release_prefix=name + "/releases",
            pointer_key=name + "/current.json",
            properties={"public_base_url": BASE.rstrip("/")},
        ),
        catalog_id="urn:test:catalog:" + name,
        output_dir=root,
        storage=store,
        federation_url=federation_url,
    )

    if concepts or identities or relationships or override_logical_types or override_rep_pins:
        cat_path = root / "catalog.ddk.json"
        cat_doc = json.loads(cat_path.read_bytes())
        if concepts:
            cat_doc["concepts"] = list(concepts)
        if identities:
            cat_doc["identities"] = list(identities)
        if relationships:
            cat_doc["relationships"] = list(relationships)
        if override_logical_types:
            defs = cat_doc.get("extensions", {}).get("urn:ddk:catalog:assembly", {}).get("datasetDefinitions", {})
            for tbl_name, field_types in override_logical_types.items():
                for prop in defs.get(tbl_name, {}).get("properties", ()):
                    if prop.get("name") in field_types:
                        prop["logicalType"] = field_types[prop["name"]]
        if override_rep_pins:
            reps_by_id = {r["id"]: r for r in cat_doc.get("representations", ())}
            for ver in cat_doc.get("versions", ()):
                tbl = ver.get("dataset")
                if tbl in override_rep_pins:
                    pins = override_rep_pins[tbl]
                    ref_val = ver.get("reference", {}).get("value", {})
                    if "etag" in pins:
                        ref_val["etag"] = pins["etag"]
                    if "footerSha256" in pins:
                        for rep in reps_by_id.values():
                            if rep.get("version") == ver.get("id"):
                                rep["footerSha256"] = pins["footerSha256"]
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
    else:
        manifest = json.loads(bundle.plan.manifest_bytes)
        pointer_bytes = bundle.plan.pointer_bytes
        manifest_bytes = bundle.plan.manifest_bytes
        lock_sha = bundle.lock_sha256
        pointer = json.loads(pointer_bytes)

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
                "url": BASE + item["remote_key"],
                "lockSha256": lock_sha,
                "current": BASE + name + "/current.json",
            }
    assert member is not None
    return member


def _setup_four_catalog_federation(tmp_path, *, live_works=False):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    peers = {}
    members = {
        "authors": _publish_catalog(
            store,
            tmp_path / "authors-v1",
            "authors",
            [
                ("authors", {"code": ["A", "B"], "kind": ["person", "firm"]}, {"remote_key": "authors/v1.parquet"}),
                ("authors_extra", {"code": ["A"], "note": ["v1"]}, {"remote_key": "authors/extra-v1.parquet"}),
            ],
        ),
        "works": _publish_catalog(
            store,
            tmp_path / "works-v1",
            "works",
            [("works", {"code": ["A", "A", "C"]}, {"remote_key": "works/v1.parquet", "live": live_works})],
        ),
        "citations": _publish_catalog(
            store,
            tmp_path / "citations-v1",
            "citations",
            [("citations", {"code": ["A", "D"]}, {"remote_key": "citations/v1.parquet"})],
        ),
        "venues": _publish_catalog(
            store,
            tmp_path / "venues-v1",
            "venues",
            [("venues", {"code": ["A", "E"]}, {"remote_key": "venues/v1.parquet"})],
        ),
    }
    for name in members:
        peers[name] = tmp_path / f"{name}-v1"
    profile = {
        "id": BASE + "federation/",
        "title": "Four Catalog Fed",
        "catalogs": members,
        "relationships": [
            {
                "id": "urn:test:aw",
                "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"], "when": {"field": "kind", "equals": "person"}},
                "target": {"catalog": "works", "dataset": "works", "fields": ["code"]},
            },
            {
                "id": "urn:test:wc",
                "source": {"catalog": "works", "dataset": "works", "fields": ["code"]},
                "target": {"catalog": "citations", "dataset": "citations", "fields": ["code"]},
            },
            {
                "id": "urn:test:cv",
                "source": {"catalog": "citations", "dataset": "citations", "fields": ["code"]},
                "target": {"catalog": "venues", "dataset": "venues", "fields": ["code"]},
            },
        ],
        "example": {
            "description": "Trace author to work",
            "start": "A",
            "end": "A",
            "path": [{"id": "urn:test:aw", "direction": "forward"}],
        },
    }
    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))
    publish_federation(
        {**profile, "title": "Four Catalog Fed Initial"},
        peers,
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    return profile, peers, store, fetch


def test_refresh_skips_unchanged_links_and_chains_checks_across_updates(tmp_path):
    profile, _peers, store, fetch = _setup_four_catalog_federation(tmp_path)

    # Initial refresh probes all 3 links and marks them probed (reused=False).
    out1 = tmp_path / "run1"
    with serve(fetch) as files1:
        r1 = _refresh_federation(profile, out1, fetch=fetch, storage=store, public_files=files1)
    assert r1["status"] == "published"
    assert r1["checkVersion"] == probe.CHECK_VERSION
    assert r1["reusedCount"] == 0 and r1["probedCount"] == 3
    assert r1["records"]["reusedLinks"] == []
    assert r1["records"]["probedLinks"] == ["urn:test:aw", "urn:test:cv", "urn:test:wc"]
    assert all(r1["records"]["linkChecks"][k]["reused"] is False for k in ("urn:test:aw", "urn:test:wc", "urn:test:cv"))
    assert r1["records"]["exampleReused"] is False
    assert r1["records"]["reads"]["files"] == 4

    # Update ONLY `venues`; `authors`, `works`, and `citations` stay unchanged.
    _publish_catalog(
        store,
        tmp_path / "venues-v2",
        "venues",
        [("venues", {"code": ["A", "D", "F"]}, {"remote_key": "venues/v2.parquet"})],
    )
    out2 = tmp_path / "run2"
    with serve(fetch) as files2:
        r2 = _refresh_published_federation(
            URL, out2, fetch=fetch, storage=store, public_files=files2, prior_checks=out1 / "checks.json"
        )
        reqs2 = list(files2.requests)

    assert r2["status"] == "published"
    assert r2["reusedCount"] == 2 and r2["probedCount"] == 1
    assert r2["records"]["reusedLinks"] == ["urn:test:aw", "urn:test:wc"]
    assert r2["records"]["probedLinks"] == ["urn:test:cv"]
    assert r2["records"]["linkChecks"]["urn:test:aw"]["reused"] is True
    assert r2["records"]["linkChecks"]["urn:test:wc"]["reused"] is True
    assert r2["records"]["linkChecks"]["urn:test:cv"]["reused"] is False
    assert r2["records"]["exampleReused"] is True
    assert r2["records"]["links"]["urn:test:aw"] == r1["records"]["links"]["urn:test:aw"]
    assert r2["records"]["links"]["urn:test:wc"] == r1["records"]["links"]["urn:test:wc"]
    assert isinstance(r2["records"]["links"]["urn:test:aw"]["sourceOverlap"], float)
    assert isinstance(r2["records"]["links"]["urn:test:aw"]["targetOverlap"], float)
    assert r2["records"]["links"]["urn:test:cv"] == {
        "sourceKeys": 2,
        "targetKeys": 3,
        "sharedKeys": 2,
        "sourceOverlap": 1.0,
        "targetOverlap": 0.666667,
        "maxSourceRowsPerKey": 1,
        "maxTargetRowsPerKey": 1,
    }
    # Zero HTTP requests (neither HEAD nor GET) for untouched authors or works Parquet files!
    assert [r for r in reqs2 if r["path"] in ("/authors/v1.parquet", "/works/v1.parquet")] == []
    assert any(r["path"] == "/citations/v1.parquet" and r["method"] == "GET" for r in reqs2)
    assert any(r["path"] == "/venues/v2.parquet" and r["method"] == "GET" for r in reqs2)
    assert r2["records"]["reads"]["files"] == 2
    assert set(r2["records"]["pinnedObservations"]) == {BASE + "citations/v1.parquet", BASE + "venues/v2.parquet"}
    disk_checks2 = json.loads((out2 / "checks.json").read_bytes())
    assert disk_checks2["reusedCount"] == 2 and disk_checks2["probedCount"] == 1
    assert disk_checks2["records"]["linkChecks"]["urn:test:aw"]["reused"] is True

    # Catalog release bump on `authors` where ONLY unrelated `authors_extra` changes (authors/v1.parquet unchanged!).
    _publish_catalog(
        store,
        tmp_path / "authors-v1b",
        "authors",
        [
            ("authors", {"code": ["A", "B"], "kind": ["person", "firm"]}, {"remote_key": "authors/v1.parquet"}),
            ("authors_extra", {"code": ["A", "B"], "note": ["v2", "new"]}, {"remote_key": "authors/extra-v2.parquet"}),
        ],
    )
    out2b = tmp_path / "run2b"
    with serve(fetch) as files2b:
        r2b = _refresh_published_federation(
            URL, out2b, fetch=fetch, storage=store, public_files=files2b, prior_checks=out2
        )
        reqs2b = list(files2b.requests)
    assert r2b["status"] == "published"
    assert r2b["reusedCount"] == 3 and r2b["probedCount"] == 0
    assert r2b["records"]["exampleReused"] is True
    assert r2b["records"]["reads"] == {"files": 0, "repeatedFiles": 0, "keyColumnBytes": 0, "requests": 0, "bytesFetched": 0}
    assert reqs2b == []

    # Now `authors` itself changes (v2); chain prior_checks from run2b/checks.json on disk -> `urn:test:wc` and `urn:test:cv` (0.666667) remain reused as float!
    _publish_catalog(
        store,
        tmp_path / "authors-v2",
        "authors",
        [
            ("authors", {"code": ["A", "B", "C"], "kind": ["person", "firm", "person"]}, {"remote_key": "authors/v2.parquet"}),
            ("authors_extra", {"code": ["A", "B"], "note": ["v2", "new"]}, {"remote_key": "authors/extra-v2.parquet"}),
        ],
    )
    out3 = tmp_path / "run3"
    with serve(fetch) as files3:
        r3 = _refresh_published_federation(
            URL, out3, fetch=fetch, storage=store, public_files=files3, prior_checks=out2b / "checks.json"
        )
        reqs3 = list(files3.requests)
    assert r3["status"] == "published"
    assert r3["reusedCount"] == 2 and r3["probedCount"] == 1
    assert r3["records"]["reusedLinks"] == ["urn:test:cv", "urn:test:wc"]
    assert r3["records"]["probedLinks"] == ["urn:test:aw"]
    assert r3["records"]["links"]["urn:test:cv"] == r2["records"]["links"]["urn:test:cv"]
    assert isinstance(r3["records"]["links"]["urn:test:cv"]["targetOverlap"], float)
    assert r3["records"]["exampleReused"] is False
    assert [r for r in reqs3 if r["path"] in ("/citations/v1.parquet", "/venues/v2.parquet")] == []
    assert any(r["path"] == "/authors/v2.parquet" and r["method"] == "GET" for r in reqs3)
    assert any(r["path"] == "/works/v1.parquet" and r["method"] == "GET" for r in reqs3)


def test_refresh_always_reprobes_live_external_links_even_with_prior_checks(tmp_path):
    profile, _peers, store, fetch = _setup_four_catalog_federation(tmp_path, live_works=True)

    out1 = tmp_path / "live-run1"
    with serve(fetch) as files1:
        r1 = _refresh_federation(profile, out1, fetch=fetch, storage=store, public_files=files1)
    assert r1["probedCount"] == 3 and r1["reusedCount"] == 0
    assert r1["records"]["linkChecks"]["urn:test:aw"]["live"] is True
    assert r1["records"]["linkChecks"]["urn:test:wc"]["live"] is True
    assert r1["records"]["linkChecks"]["urn:test:cv"]["live"] is False

    # Mutate live_external works/v1.parquet bytes in place AND update title so candidate is not unchanged.
    store.put_bytes("works/v1.parquet", _parquet_bytes({"code": ["A", "A", "A", "D"]}))
    out2 = tmp_path / "live-run2"
    with serve(fetch) as files2:
        r2 = _refresh_federation(
            {**profile, "title": "Live recheck"},
            out2,
            fetch=fetch,
            storage=store,
            public_files=files2,
            prior_checks=r1,
        )
        reqs2 = list(files2.requests)

    # `urn:test:cv` (pinned <-> pinned) is reused with 0 reads on venues/v1.parquet!
    # Both `urn:test:aw` and `urn:test:wc` touch live_external `works`, so BOTH are freshly probed!
    assert r2["reusedCount"] == 1 and r2["probedCount"] == 2
    assert r2["records"]["reusedLinks"] == ["urn:test:cv"]
    assert r2["records"]["probedLinks"] == ["urn:test:aw", "urn:test:wc"]
    assert r2["records"]["links"]["urn:test:aw"]["maxTargetRowsPerKey"] == 3
    assert r2["records"]["links"]["urn:test:wc"]["sharedKeys"] == 2
    assert r2["records"]["exampleReused"] is False
    assert [r for r in reqs2 if r["path"] == "/venues/v1.parquet"] == []
    assert any(r["path"] == "/works/v1.parquet" and r["method"] == "GET" for r in reqs2)
    assert list(r2["records"]["liveObservations"]) == [BASE + "works/v1.parquet"]

    # Switching a live_external dataset to pinned also triggers a fresh probe.
    _publish_catalog(
        store,
        tmp_path / "works-pinned",
        "works",
        [("works", {"code": ["A", "A", "A", "D"]}, {"remote_key": "works/v1.parquet", "live": False})],
    )
    out3 = tmp_path / "live-to-pinned"
    with serve(fetch) as files3:
        r3 = _refresh_published_federation(URL, out3, fetch=fetch, storage=store, public_files=files3, prior_checks=r2)
    assert r3["reusedCount"] == 1 and r3["probedCount"] == 2
    assert r3["records"]["probedLinks"] == ["urn:test:aw", "urn:test:wc"]
    assert r3["records"]["linkChecks"]["urn:test:aw"]["live"] is False


def test_invalidation_triggers_fresh_probe_and_security_guards_hold(tmp_path):
    profile, _peers, store, fetch = _setup_four_catalog_federation(tmp_path)

    out1 = tmp_path / "base-run1"
    with serve(fetch) as files1:
        r1 = _refresh_federation(profile, out1, fetch=fetch, storage=store, public_files=files1)
    assert r1["probedCount"] == 3

    # 1. Missing prior_checks -> probes all 3.
    with serve(fetch) as files:
        res = _refresh_federation({**profile, "title": "No prior"}, tmp_path / "no-prior", fetch=fetch, public_files=files)
    assert res["reusedCount"] == 0 and res["probedCount"] == 3

    # 2. Check version mismatch (outer or inner or per-link) -> probes all 3 or affected link.
    for mutated in (
        {**r1, "checkVersion": "ddk-federation-check-v0"},
        {**r1, "records": {**r1["records"], "checkVersion": "ddk-federation-check-v0"}},
    ):
        with serve(fetch) as files:
            res = _refresh_federation(
                {**profile, "title": "Bad ver"},
                tmp_path / f"bad-ver-{mutated['checkVersion']}-{mutated['records']['checkVersion']}",
                fetch=fetch,
                public_files=files,
                prior_checks=mutated,
            )
        assert res["reusedCount"] == 0 and res["probedCount"] == 3

    one_link_bad_ver = deepcopy(r1)
    one_link_bad_ver["records"]["linkChecks"]["urn:test:aw"]["checkVersion"] = "old"
    with serve(fetch) as files:
        res = _refresh_federation(
            {**profile, "title": "One link ver"},
            tmp_path / "one-link-ver",
            fetch=fetch,
            public_files=files,
            prior_checks=one_link_bad_ver,
        )
    assert res["records"]["reusedLinks"] == ["urn:test:cv", "urn:test:wc"]
    assert res["records"]["probedLinks"] == ["urn:test:aw"]

    # 3. Prior checks from an unchanged run (records=None) -> probes all 3 cleanly.
    with serve(fetch) as files:
        unchanged_receipt = _refresh_published_federation(URL, tmp_path / "unchanged", fetch=fetch, public_files=files)
    assert unchanged_receipt["status"] == "unchanged" and unchanged_receipt["records"] is None
    with serve(fetch) as files:
        after_unchanged = _refresh_federation(
            {**profile, "title": "After unchanged"},
            tmp_path / "after-unchanged",
            fetch=fetch,
            public_files=files,
            prior_checks=unchanged_receipt,
        )
    assert after_unchanged["reusedCount"] == 0 and after_unchanged["probedCount"] == 3

    # 4. Omitted, None, or different federationId, and malformed release/prior digests -> never reuse.
    omitted_fed = {k: v for k, v in r1.items() if k != "federationId"}
    for idx, bad_outer in enumerate((
        omitted_fed,
        {**r1, "federationId": None},
        {**r1, "federationId": "https://other.example.org/federation/"},
        {k: v for k, v in r1.items() if k != "release"},
        {**r1, "release": "not-a-sha256"},
        {**r1, "prior": "not-a-sha256"},
    )):
        with serve(fetch) as files:
            res = _refresh_federation(
                {**profile, "title": f"Bad outer {idx}"},
                tmp_path / f"bad-outer-{idx}",
                fetch=fetch,
                public_files=files,
                prior_checks=bad_outer,
            )
        assert res["reusedCount"] == 0 and res["probedCount"] == 3

    # 4b. Tampered metric fields or live=True on a pinned link fail closed and trigger fresh probe of that link.
    tamper_cases = [
        {"sharedKeys": 0},
        {"sharedKeys": 99},
        {"sharedKeys": 1.0},
        {"sharedKeys": True},
        {"sourceKeys": -1},
        {"sourceOverlap": 1.5},
        {"sourceOverlap": True},
        {"targetOverlap": float("nan")},
    ]
    for idx, patch in enumerate(tamper_cases):
        tampered = deepcopy(r1)
        tampered["records"]["links"]["urn:test:aw"].update(patch)
        with serve(fetch) as files:
            res = _refresh_federation(
                {**profile, "title": f"Tampered stats {idx}"},
                tmp_path / f"tamper-stat-{idx}",
                fetch=fetch,
                public_files=files,
                prior_checks=tampered,
            )
        assert res["records"]["reusedLinks"] == ["urn:test:cv", "urn:test:wc"]
        assert res["records"]["probedLinks"] == ["urn:test:aw"]

    missing_stat_key = deepcopy(r1)
    del missing_stat_key["records"]["links"]["urn:test:aw"]["targetOverlap"]
    with serve(fetch) as files:
        res = _refresh_federation(
            {**profile, "title": "Missing stat key"},
            tmp_path / "missing-stat-key",
            fetch=fetch,
            public_files=files,
            prior_checks=missing_stat_key,
        )
    assert res["records"]["reusedLinks"] == ["urn:test:cv", "urn:test:wc"]
    assert res["records"]["probedLinks"] == ["urn:test:aw"]

    tampered_live_flag = deepcopy(r1)
    tampered_live_flag["records"]["linkChecks"]["urn:test:aw"]["live"] = True
    with serve(fetch) as files:
        res = _refresh_federation(
            {**profile, "title": "Tampered live flag"},
            tmp_path / "tamper-live-flag",
            fetch=fetch,
            public_files=files,
            prior_checks=tampered_live_flag,
        )
    assert res["records"]["reusedLinks"] == ["urn:test:cv", "urn:test:wc"]
    assert res["records"]["probedLinks"] == ["urn:test:aw"]

    # 5. Missing prior check entry for a newly added link -> probes ONLY the new link.
    profile_plus = {
        **profile,
        "relationships": [
            *profile["relationships"],
            {
                "id": "urn:test:ac",
                "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
                "target": {"catalog": "citations", "dataset": "citations", "fields": ["code"]},
            },
        ],
    }
    with serve(fetch) as files:
        plus_res = _refresh_federation(
            profile_plus,
            tmp_path / "added-link",
            fetch=fetch,
            public_files=files,
            prior_checks=r1,
        )
        plus_reqs = list(files.requests)
    assert plus_res["records"]["reusedLinks"] == ["urn:test:aw", "urn:test:cv", "urn:test:wc"]
    assert plus_res["records"]["probedLinks"] == ["urn:test:ac"]
    assert [r for r in plus_reqs if r["path"] in ("/works/v1.parquet", "/venues/v1.parquet")] == []

    # 6. Changed example start/end -> re-runs example while still reusing all 3 link checks!
    changed_example = {**profile, "example": {**profile["example"], "end": "absent"}}
    with serve(fetch) as files:
        with pytest.raises(ValueError, match="No example records from end"):
            _refresh_federation(changed_example, tmp_path / "bad-example", fetch=fetch, public_files=files, prior_checks=r1)

    # 7. Adding an invalid footerSha256 or etag pin to a member (same parquet bytes!) triggers a fresh probe and fails closed!
    _publish_catalog(
        store,
        tmp_path / "venues-bad-footer",
        "venues",
        [("venues", {"code": ["A", "E"]}, {"remote_key": "venues/v1.parquet", "reuse_existing_bytes": True, "override_footer_sha256": "0" * 64})],
    )
    with serve(fetch) as files:
        with pytest.raises(ValueError, match="footer digest mismatch"):
            _refresh_published_federation(URL, tmp_path / "bad-footer-out", fetch=fetch, public_files=files, prior_checks=r1)

    # Valid footerSha256 + etag added (same parquet bytes!) -> probes fresh once because pins were added, then reuses!
    venues_bytes = store.get_bytes("venues/v1.parquet")
    with serve(fetch) as files_tmp:
        venues_tag = files_tmp.tag(venues_bytes)
    _publish_catalog(
        store,
        tmp_path / "venues-pinned-meta",
        "venues",
        [(
            "venues",
            {"code": ["A", "E"]},
            {
                "remote_key": "venues/v1.parquet",
                "reuse_existing_bytes": True,
                "override_footer_sha256": _footer_sha256(venues_bytes),
                "override_etag": venues_tag,
            },
        )],
    )
    out_meta1 = tmp_path / "venues-meta-1"
    with serve(fetch) as files:
        m1 = _refresh_published_federation(URL, out_meta1, fetch=fetch, storage=store, public_files=files, prior_checks=r1)
    assert m1["records"]["reusedLinks"] == ["urn:test:aw", "urn:test:wc"]
    assert m1["records"]["probedLinks"] == ["urn:test:cv"]
    assert m1["records"]["pinnedObservations"][BASE + "venues/v1.parquet"]["checked"] == [
        "byteSize", "etag", "footerSha256", "sha256"
    ]

    # Changing pinned etag to a stale tag (same parquet bytes!) triggers fresh probe and fails closed!
    _publish_catalog(
        store,
        tmp_path / "venues-bad-etag",
        "venues",
        [(
            "venues",
            {"code": ["A", "E"]},
            {
                "remote_key": "venues/v1.parquet",
                "reuse_existing_bytes": True,
                "override_footer_sha256": _footer_sha256(venues_bytes),
                "override_etag": '"stale"',
            },
        )],
    )
    with serve(fetch) as files:
        with pytest.raises(ValueError, match="ETag differs from pinned"):
            _refresh_published_federation(URL, tmp_path / "bad-etag-out", fetch=fetch, public_files=files, prior_checks=m1)

    # Restore valid pins -> reuses all 3 links (including footerSha256/etag pinned venues) when title changes!
    _publish_catalog(
        store,
        tmp_path / "venues-pinned-meta-2",
        "venues",
        [(
            "venues",
            {"code": ["A", "E"]},
            {
                "remote_key": "venues/v1.parquet",
                "reuse_existing_bytes": True,
                "override_footer_sha256": _footer_sha256(venues_bytes),
                "override_etag": venues_tag,
            },
        )],
    )
    with serve(fetch) as files:
        m2 = _refresh_federation(
            {**profile, "title": "Meta reuse"}, tmp_path / "venues-meta-2", fetch=fetch, public_files=files, prior_checks=m1
        )
        assert files.requests == []
    assert m2["reusedCount"] == 3 and m2["probedCount"] == 0

    # 8. Invalid prior_checks path fails closed before network reads.
    with pytest.raises(ValueError, match="Prior checks file not found"):
        _refresh_published_federation(URL, tmp_path / "missing-prior", fetch=fetch, prior_checks=tmp_path / "absent.json")


def test_probe_records_revalidates_link_config_members_order_hive_shared_live_and_origins(tmp_path):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    p2020 = _parquet_bytes({"name": ["A"], "fill": ["x"]})
    p2021 = _parquet_bytes({"name": ["A", "B"], "fill": ["y", "z"]})
    pb = _parquet_bytes({"year": [2020, 2021], "ref": ["A", "B"]})
    store.put_bytes("a/year=2020/p.parquet", p2020)
    store.put_bytes("a/year=2021/p.parquet", p2021)
    store.put_bytes("b/b.parquet", pb)
    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))

    def make_graph(
        *,
        reverse_members=False,
        hive_type="BIGINT",
        when_val="A",
        fields=None,
        external_url=False,
        extra_live_node=False,
    ):
        members = [
            {"path": BASE + "a/year=2020/p.parquet", "byteSize": len(p2020), "sha256": sha256(p2020).hexdigest()},
            {"path": BASE + "a/year=2021/p.parquet", "byteSize": len(p2021), "sha256": sha256(p2021).hexdigest()},
        ]
        if reverse_members:
            members.reverse()
        b_url = ("https://cdn.example.org/b/b.parquet" if external_url else BASE + "b/b.parquet")
        nodes = [
            {"catalogId": "a", "alias": "a", "members": members, "hiveTypes": {"year": hive_type}},
            {"catalogId": "b", "alias": "b", "location": b_url, "byteSize": len(pb), "sha256": sha256(pb).hexdigest()},
        ]
        if extra_live_node:
            nodes.append({"catalogId": "c", "alias": "c", "location": BASE + "b/b.parquet", "sourceMode": "live_external"})
        return {
            "nodes": nodes,
            "edges": [{
                "id": "urn:test:part",
                "origin": "federation",
                "nulls": "skip",
                "source": {"node": 0, "fields": fields or ["year", "name"], **({"when": {"field": "name", "equals": when_val}} if when_val else {})},
                "target": {"node": 1, "fields": ["year", "ref"] if not fields else ["ref"]},
            }],
        }

    profile = {"catalogs": {"a": {"current": BASE + "a/current.json"}, "b": {"current": BASE + "b/current.json"}}}
    base_graph = make_graph()

    with serve(fetch) as files:
        r0 = probe.probe_records(base_graph, profile, files)
    assert r0["probedCount"] == 1 and r0["reusedCount"] == 0

    # Identical graph -> reused with 0 HTTP requests.
    with serve(fetch) as files:
        r_reuse = probe.probe_records(base_graph, profile, files, prior_checks=r0)
        assert files.requests == []
    assert r_reuse["reusedCount"] == 1 and r_reuse["probedCount"] == 0
    assert r_reuse["links"] == r0["links"]

    # Reordered members -> fresh probe.
    with serve(fetch) as files:
        r_order = probe.probe_records(make_graph(reverse_members=True), profile, files, prior_checks=r0)
        assert len(files.requests) > 0
    assert r_order["probedCount"] == 1 and r_order["reusedCount"] == 0

    # Changed hiveTypes -> fresh probe (VARCHAR vs BIGINT type mismatch!).
    with serve(fetch) as files:
        with pytest.raises(ValueError, match="Text and numeric keys"):
            probe.probe_records(make_graph(hive_type="VARCHAR"), profile, files, prior_checks=r0)

    # Changed `when` filter -> fresh probe.
    with serve(fetch) as files:
        r_when = probe.probe_records(make_graph(when_val="B"), profile, files, prior_checks=r0)
        assert len(files.requests) > 0
    assert r_when["probedCount"] == 1 and r_when["links"]["urn:test:part"]["sharedKeys"] == 1

    # Changed key columns -> fresh probe.
    with serve(fetch) as files:
        r_fields = probe.probe_records(make_graph(fields=["name"]), profile, files, prior_checks=r0)
        assert len(files.requests) > 0
    assert r_fields["probedCount"] == 1

    # Another node declaring the same file URL as live_external forces fresh probe!
    with serve(fetch) as files:
        r_shared_live = probe.probe_records(make_graph(extra_live_node=True), profile, files, prior_checks=r0)
        assert len(files.requests) > 0
    assert r_shared_live["probedCount"] == 1 and r_shared_live["linkChecks"]["urn:test:part"]["live"] is True

    # Unregistered Parquet origin fails closed even when prior_checks matches!
    cdn_graph = make_graph(external_url=True)
    cdn_profile = {**profile, "parquetOrigins": ["https://cdn.example.org"]}
    with serve(lambda url: pb if url == "https://cdn.example.org/b/b.parquet" else fetch(url)) as files:
        r_cdn = probe.probe_records(
            {
                **base_graph,
                "nodes": [
                    base_graph["nodes"][0],
                    {**base_graph["nodes"][1], "location": BASE + "b/b.parquet"},
                ],
            },
            cdn_profile,
            files,
        )
    with pytest.raises(ValueError, match="Unregistered Parquet origin"):
        probe.probe_records(cdn_graph, profile, None, prior_checks=r_cdn)


def test_derive_joins_reuses_passed_and_dropped_derived_links_while_probing_changed_and_live(tmp_path):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    concept = "urn:test:concept:agency"

    mem_alpha = _publish_catalog(
        store,
        tmp_path / "alpha-v1",
        "alpha",
        [("agencies", {"code": ["EPA", "FDA"]}, {"remote_key": "alpha/agencies.parquet"})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}]}],
        identities=[{"dataset": "agencies", "kind": "key", "scope": "dataset_version", "meaning": "pk", "fields": [{"path": [{"field": "code"}], "virtual": False, "physicalType": "string"}]}],
    )
    mem_beta = _publish_catalog(
        store,
        tmp_path / "beta-v1",
        "beta",
        [
            ("filings", {"agency_code": ["EPA", "DOJ"]}, {"remote_key": "beta/filings.parquet"}),
            ("disjoint", {"agency_code": ["ZZZ", "YYY"]}, {"remote_key": "beta/disjoint.parquet"}),
            ("phys-int", {"agency_code": [1, 2]}, {"remote_key": "beta/phys-int.parquet", "logical_types": {"agency_code": "string"}}),
        ],
        concepts=[{
            "concept": concept,
            "definition": "code",
            "conceptKind": "identifier",
            "fields": [
                {"dataset": "filings", "path": [{"field": "agency_code"}]},
                {"dataset": "disjoint", "path": [{"field": "agency_code"}]},
                {"dataset": "phys-int", "path": [{"field": "agency_code"}]},
            ],
        }],
    )
    mem_gamma = _publish_catalog(
        store,
        tmp_path / "gamma-v1",
        "gamma",
        [("events", {"agency_code": ["EPA", "SEC"]}, {"remote_key": "gamma/events-v1.parquet"})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "events", "path": [{"field": "agency_code"}]}]}],
    )

    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))
    profile = {
        "id": BASE + "federation/",
        "title": "Derive Reuse Fed",
        "catalogs": {"alpha": mem_alpha, "beta": mem_beta, "gamma": mem_gamma},
        "deriveJoins": True,
    }
    publish_federation(
        {**profile, "deriveJoins": False},
        {"alpha": tmp_path / "alpha-v1", "beta": tmp_path / "beta-v1", "gamma": tmp_path / "gamma-v1"},
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )

    out1 = tmp_path / "derive-1"
    with serve(fetch) as files1:
        r1 = _refresh_federation(profile, out1, fetch=fetch, storage=store, public_files=files1)
    assert r1["status"] == "published" and r1["joins"] == 2
    assert r1["probedCount"] == 4 and r1["reusedCount"] == 0
    assert len(r1["records"]["droppedDerived"]) == 2

    # Update ONLY gamma; alpha<->beta (passed + zero_overlap + type_mismatch) must ALL be reused with 0 beta reads!
    _publish_catalog(
        store,
        tmp_path / "gamma-v2",
        "gamma",
        [("events", {"agency_code": ["EPA", "FDA", "SEC"]}, {"remote_key": "gamma/events-v2.parquet"})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "events", "path": [{"field": "agency_code"}]}]}],
    )
    out2 = tmp_path / "derive-2"
    with serve(fetch) as files2:
        r2 = _refresh_published_federation(URL, out2, fetch=fetch, storage=store, public_files=files2, prior_checks=out1 / "checks.json")
        reqs2 = list(files2.requests)
    assert r2["status"] == "published" and r2["joins"] == 2
    assert r2["reusedCount"] == 3 and r2["probedCount"] == 1
    assert len(r2["records"]["droppedDerived"]) == 2
    assert [r for r in reqs2 if r["path"].startswith("/beta/")] == []
    assert any(r["path"] == "/gamma/events-v2.parquet" and r["method"] == "GET" for r in reqs2)


def test_derive_joins_with_live_external_reuses_pinned_edge_and_always_reprobes_live_edge(tmp_path):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    concept = "urn:test:concept:agency"

    mem_alpha = _publish_catalog(
        store,
        tmp_path / "alpha-v1",
        "alpha",
        [("agencies", {"code": ["EPA", "FDA"]}, {"remote_key": "alpha/agencies.parquet"})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}]}],
        identities=[{"dataset": "agencies", "kind": "key", "scope": "dataset_version", "meaning": "pk", "fields": [{"path": [{"field": "code"}], "virtual": False, "physicalType": "string"}]}],
    )
    mem_beta = _publish_catalog(
        store,
        tmp_path / "beta-v1",
        "beta",
        [
            ("filings", {"agency_code": ["EPA", "DOJ"]}, {"remote_key": "beta/filings.parquet"}),
            ("disjoint", {"agency_code": ["ZZZ", "YYY"]}, {"remote_key": "beta/disjoint.parquet", "live": True}),
        ],
        concepts=[{
            "concept": concept,
            "definition": "code",
            "conceptKind": "identifier",
            "fields": [
                {"dataset": "filings", "path": [{"field": "agency_code"}]},
                {"dataset": "disjoint", "path": [{"field": "agency_code"}]},
            ],
        }],
    )
    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))
    profile = {
        "id": BASE + "federation/",
        "title": "Live Derive Reuse",
        "catalogs": {"alpha": mem_alpha, "beta": mem_beta},
        "deriveJoins": True,
    }
    publish_federation(
        {**profile, "deriveJoins": False},
        {"alpha": tmp_path / "alpha-v1", "beta": tmp_path / "beta-v1"},
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )

    out1 = tmp_path / "live-derive-1"
    with serve(fetch) as files1:
        r1 = _refresh_federation(profile, out1, fetch=fetch, storage=store, public_files=files1)
    assert r1["status"] == "published" and r1["joins"] == 1 and r1["probedCount"] == 2

    # Second run before live bytes change: pinned alpha<->filings is reused (0 reads of beta/filings.parquet!),
    # while live_external alpha<->disjoint is ALWAYS probed fresh!
    out2 = tmp_path / "live-derive-2"
    with serve(fetch) as files2:
        r2 = _refresh_published_federation(URL, out2, fetch=fetch, storage=store, public_files=files2, prior_checks=out1 / "checks.json")
        reqs2 = list(files2.requests)
    assert r2["status"] == "unchanged" and r2["joins"] == 1
    assert r2["reusedCount"] == 1 and r2["probedCount"] == 1
    assert [r for r in reqs2 if r["path"] == "/beta/filings.parquet"] == []
    assert any(r["path"] == "/beta/disjoint.parquet" and r["method"] == "GET" for r in reqs2)

    # Update live_external beta/disjoint.parquet in place -> disjoint is admitted immediately while filings stays reused!
    store.put_bytes("beta/disjoint.parquet", _parquet_bytes({"agency_code": ["EPA", "YYY"]}))
    out3 = tmp_path / "live-derive-3"
    with serve(fetch) as files3:
        r3 = _refresh_published_federation(URL, out3, fetch=fetch, storage=store, public_files=files3, prior_checks=out2 / "checks.json")
        reqs3 = list(files3.requests)
    assert r3["status"] == "published" and r3["joins"] == 2
    assert r3["reusedCount"] == 1 and r3["probedCount"] == 1
    assert [r for r in reqs3 if r["path"] == "/beta/filings.parquet"] == []


def test_cli_prior_checks_flag_and_validation(tmp_path, monkeypatch, capsys):
    profile, _peers, store, fetch = _setup_four_catalog_federation(tmp_path)
    prof_path = tmp_path / "profile.json"
    prof_path.write_text(json.dumps(profile))
    out1 = tmp_path / "cli-run1"
    with serve(fetch) as public_files:
        orig_pub = federation_refresh.refresh_published_federation
        orig_ref = federation_refresh.refresh_federation
        monkeypatch.setattr(
            federation_refresh,
            "refresh_published_federation",
            lambda url, out, **kw: orig_pub(url, out, **{**kw, "fetch": fetch, "storage": store, "public_files": public_files}),
        )
        monkeypatch.setattr(
            federation_refresh,
            "refresh_federation",
            lambda prof, out, **kw: orig_ref(prof, out, **{**kw, "fetch": fetch, "storage": store, "public_files": public_files}),
        )
        assert main(["federation", "refresh", str(prof_path), "--output", str(out1), "--format", "json"]) == 0
        rep1 = json.loads(capsys.readouterr().out)
        assert rep1["metadata"]["federation"]["probedCount"] == 3

        _publish_catalog(
            store,
            tmp_path / "venues-cli-v2",
            "venues",
            [("venues", {"code": ["A", "D"]}, {"remote_key": "venues/v2.parquet"})],
        )
        out2 = tmp_path / "cli-run2"
        assert main([
            "federation", "--refresh", "--federation-url", URL,
            "--prior-checks", str(out1),
            "--output", str(out2), "--format", "json",
        ]) == 0
        rep2 = json.loads(capsys.readouterr().out)
        assert rep2["decision"] == "passed"
        assert rep2["metadata"]["federation"]["reusedCount"] == 2
        assert rep2["metadata"]["federation"]["probedCount"] == 1

    # Invalid CLI combinations fail cleanly.
    assert main(["federation", str(prof_path), "--prior-checks", str(out1 / "checks.json"), "--output", str(tmp_path / "bad"), "--format", "json"]) != 0
    err = json.loads(capsys.readouterr().out)
    assert err["decision"] == "error"
    assert "--prior-checks" in err["operationalErrors"][0]["message"]
    assert "require --refresh" in err["operationalErrors"][0]["message"]

    assert main(["federation", "--refresh", "--federation-url", URL, "--prior-checks", str(tmp_path / "missing.json"), "--output", str(tmp_path / "bad2"), "--format", "json"]) != 0
    err2 = json.loads(capsys.readouterr().out)
    assert err2["decision"] == "error"

    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not valid json")
    assert main(["federation", "--refresh", "--federation-url", URL, "--prior-checks", str(bad_json), "--output", str(tmp_path / "bad3"), "--format", "json"]) != 0
    err3 = json.loads(capsys.readouterr().out)
    assert err3["decision"] == "error"
    assert "Invalid prior checks file" in err3["operationalErrors"][0]["message"]


def test_old_graph_fingerprint_mismatch_and_multihop_example_intermediate_invalidation(tmp_path):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    pa_bytes = _parquet_bytes({"code": ["A", "B"]})
    pw_bytes = _parquet_bytes({"code": ["A", "C"]})
    pd_bytes = _parquet_bytes({"detail_id": ["A"], "label": ["D1"]})
    store.put_bytes("a.parquet", pa_bytes)
    store.put_bytes("w.parquet", pw_bytes)
    store.put_bytes("d.parquet", pd_bytes)

    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))

    graph = {
        "nodes": [
            {"catalogId": "authors", "alias": "authors", "location": BASE + "a.parquet", "byteSize": len(pa_bytes), "sha256": sha256(pa_bytes).hexdigest()},
            {"catalogId": "works", "alias": "works", "location": BASE + "w.parquet", "byteSize": len(pw_bytes), "sha256": sha256(pw_bytes).hexdigest()},
        ],
        "edges": [{
            "id": "urn:test:aw",
            "origin": "federation",
            "nulls": "skip",
            "source": {"node": 0, "fields": ["code"]},
            "target": {"node": 1, "fields": ["code"]},
        }],
    }
    fed_id = BASE + "federation/"
    profile_min = {"id": fed_id, "catalogs": {"authors": {"current": BASE + "a/current.json"}, "works": {"current": BASE + "w/current.json"}}}
    with serve(fetch) as files:
        r_probe = probe.probe_records(graph, profile_min, files)
    outer_receipt = {
        "checkVersion": probe.CHECK_VERSION,
        "federationId": fed_id,
        "prior": "a" * 64,
        "release": "b" * 64,
        "records": r_probe,
    }
    # When prior_checks["release"] == prior_release_id and old_graph disagrees on endpoint pins, reuse is refused!
    mismatched_old_graph = deepcopy(graph)
    mismatched_old_graph["nodes"][0]["sha256"] = "0" * 64
    with serve(fetch) as files:
        r_mismatch = probe.probe_records(
            graph,
            profile_min,
            files,
            prior_checks=outer_receipt,
            old_graph=mismatched_old_graph,
            prior_release_id="b" * 64,
            federation_id=fed_id,
        )
        assert len(files.requests) > 0
    assert r_mismatch["reusedCount"] == 0 and r_mismatch["probedCount"] == 1

    # Multi-hop example with an intermediate intra-catalog (`origin == "catalog"`) edge:
    # authors -(urn:test:aw, federation)-> works -(urn:test:wdetail, catalog)-> works-detail.
    mem_authors = _publish_catalog(
        store,
        tmp_path / "mh-authors-v1",
        "authors",
        [("authors", {"code": ["A", "B"]}, {"remote_key": "mh/authors-v1.parquet"})],
    )
    works_rel = [{
        "id": "urn:test:wdetail",
        "match": "equal",
        "cardinality": "one_to_one",
        "scope": "same_release",
        "resolution": "required",
        "meaning": "Work detail",
        "nulls": "skip",
        "source": {"dataset": "works", "paths": [[{"field": "code"}]]},
        "target": {"dataset": "works-detail", "paths": [[{"field": "detail_id"}]]},
    }]
    mem_works = _publish_catalog(
        store,
        tmp_path / "mh-works-v1",
        "works",
        [
            ("works", {"code": ["A", "C"]}, {"remote_key": "mh/works-v1.parquet"}),
            ("works-detail", {"detail_id": ["A"], "label": ["D1"]}, {"remote_key": "mh/detail-v1.parquet"}),
        ],
        relationships=works_rel,
    )
    mh_profile = {
        "id": fed_id,
        "title": "Multi-hop Example Fed",
        "catalogs": {"authors": mem_authors, "works": mem_works},
        "relationships": [{
            "id": "urn:test:aw",
            "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
            "target": {"catalog": "works", "dataset": "works", "fields": ["code"]},
        }],
        "example": {
            "description": "Author to works-detail via intra-catalog join",
            "start": "A",
            "end": "A",
            "path": [
                {"id": "urn:test:aw", "direction": "forward"},
                {"id": "urn:test:wdetail", "direction": "forward"},
            ],
        },
    }
    publish_federation(
        {**mh_profile, "title": "Multi-hop Example Init"},
        {"authors": tmp_path / "mh-authors-v1", "works": tmp_path / "mh-works-v1"},
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    mh_out1 = tmp_path / "mh-run1"
    with serve(fetch) as files:
        mh_r1 = _refresh_federation(mh_profile, mh_out1, fetch=fetch, storage=store, public_files=files)
    assert mh_r1["reusedCount"] == 0 and mh_r1["probedCount"] == 1
    assert mh_r1["records"]["exampleHops"] == 2 and mh_r1["records"]["exampleReused"] is False

    # Update ONLY works-detail (keeping works-v1.parquet and authors-v1.parquet identical!) so ONLY the intra-catalog hop changes:
    # urn:test:aw is STILL reused, while example re-runs and fails on missing seed in updated works-detail!
    _publish_catalog(
        store,
        tmp_path / "mh-works-v2",
        "works",
        [
            ("works", {"code": ["A", "C"]}, {"remote_key": "mh/works-v1.parquet", "reuse_existing_bytes": True}),
            ("works-detail", {"detail_id": ["Z"], "label": ["D2"]}, {"remote_key": "mh/detail-v2.parquet"}),
        ],
        relationships=works_rel,
    )
    with serve(fetch) as files:
        with pytest.raises(ValueError, match="No example records from start"):
            _refresh_published_federation(URL, tmp_path / "mh-fail", fetch=fetch, public_files=files, prior_checks=mh_out1)

    # Restore matching works-detail as live_external: urn:test:aw (pinned <-> pinned) STILL reuses, while example ALWAYS re-runs!
    _publish_catalog(
        store,
        tmp_path / "mh-works-v3-live",
        "works",
        [
            ("works", {"code": ["A", "C"]}, {"remote_key": "mh/works-v1.parquet", "reuse_existing_bytes": True}),
            ("works-detail", {"detail_id": ["A"], "label": ["D3"]}, {"remote_key": "mh/detail-live.parquet", "live": True}),
        ],
        relationships=works_rel,
    )
    mh_out2 = tmp_path / "mh-run2"
    with serve(fetch) as files:
        mh_r2 = _refresh_published_federation(URL, mh_out2, fetch=fetch, storage=store, public_files=files, prior_checks=mh_out1)
    assert mh_r2["reusedCount"] == 1 and mh_r2["probedCount"] == 0
    assert mh_r2["records"]["reusedLinks"] == ["urn:test:aw"]
    assert mh_r2["records"]["exampleReused"] is False
    assert list(mh_r2["records"]["liveObservations"]) == [BASE + "mh/detail-live.parquet"]

    # Mutate live_external works-detail in place and trigger a non-identical candidate -> urn:test:aw stays reused, example re-runs and fails!
    store.put_bytes("mh/detail-live.parquet", _parquet_bytes({"detail_id": ["Z"], "label": ["gone"]}))
    with serve(fetch) as files:
        with pytest.raises(ValueError, match="No example records from start"):
            _refresh_federation(
                {**mh_profile, "title": "Live example updated"},
                tmp_path / "mh-live-fail",
                fetch=fetch,
                public_files=files,
                prior_checks=mh_out2,
            )


def _setup_two_live_federation(tmp_path):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    members = {
        "authors": _publish_catalog(
            store,
            tmp_path / "authors-v1",
            "authors",
            [("authors", {"code": ["A", "B"]}, {"remote_key": "authors/v1.parquet"})],
        ),
        "works": _publish_catalog(
            store,
            tmp_path / "works-v1",
            "works",
            [("works", {"code": ["A", "C"]}, {"remote_key": "works/v1.parquet", "live": True})],
        ),
        "extra": _publish_catalog(
            store,
            tmp_path / "extra-v1",
            "extra",
            [("extra", {"code": ["A", "D"]}, {"remote_key": "extra/v1.parquet", "live": True})],
        ),
    }
    peers = {name: tmp_path / f"{name}-v1" for name in members}
    profile = {
        "id": BASE + "federation/",
        "title": "Two Live Fed",
        "catalogs": members,
        "relationships": [
            {
                "id": "urn:test:aw",
                "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
                "target": {"catalog": "works", "dataset": "works", "fields": ["code"]},
            },
            {
                "id": "urn:test:ae",
                "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
                "target": {"catalog": "extra", "dataset": "extra", "fields": ["code"]},
            },
        ],
    }

    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))

    publish_federation(
        {**profile, "title": "Two Live Fed Initial"},
        peers,
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    return profile, store, fetch


def test_refresh_recovers_from_single_live_etag_rotation_with_targeted_reprobe(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    works_url = BASE + "works/v1.parquet"
    rotated_bytes = _parquet_bytes({"code": ["A", "B", "Z"]})
    original_head = RangeFiles.head
    rotated = False

    def rotate_once(files, url):
        nonlocal rotated
        if url == works_url and not rotated:
            rotated = True
            store.put_bytes("works/v1.parquet", rotated_bytes)
        return original_head(files, url)

    monkeypatch.setattr(RangeFiles, "head", rotate_once)
    out = tmp_path / "recovered"
    with serve(fetch) as files:
        receipt = _refresh_federation(profile, out, fetch=fetch, storage=store, public_files=files)
        reqs = list(files.requests)

    assert rotated
    assert receipt["status"] == "published"
    assert receipt["records"]["liveRetries"] == 1
    assert receipt["records"]["retriedLiveUrls"] == [works_url]
    assert receipt["records"]["liveObservations"][works_url]["etag"] == RangeFiles.tag(rotated_bytes)
    assert receipt["records"]["liveObservations"][works_url]["byteSize"] == len(rotated_bytes)
    assert receipt["records"]["links"]["urn:test:aw"]["targetKeys"] == 3
    assert receipt["records"]["links"]["urn:test:aw"]["sharedKeys"] == 2
    assert receipt["records"]["links"]["urn:test:ae"]["targetKeys"] == 2
    # Unaffected live file was NOT re-downloaded during the targeted retry.
    assert len([r for r in reqs if r["path"] == "/extra/v1.parquet" and r["method"] == "GET"]) == 1
    assert len([r for r in reqs if r["path"] == "/works/v1.parquet" and r["method"] == "GET"]) == 2
    assert json.loads((out / "checks.json").read_bytes())["records"] == receipt["records"]


def test_refresh_fails_closed_on_double_live_etag_rotation(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    prior = fetch(URL)
    works_url = BASE + "works/v1.parquet"
    original_head = RangeFiles.head
    head_calls = 0

    def rotate_twice(files, url):
        nonlocal head_calls
        if url == works_url:
            head_calls += 1
            store.put_bytes("works/v1.parquet", _parquet_bytes({"code": ["A"] + [f"R{head_calls}_{i}" for i in range(head_calls)]}))
        return original_head(files, url)

    monkeypatch.setattr(RangeFiles, "head", rotate_twice)
    out = tmp_path / "double-rotated"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match=f"Live file changed for {works_url}") as exc_info:
            _refresh_federation(profile, out, fetch=fetch, storage=store, public_files=files)

    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert head_calls == 2
    assert fetch(URL) == prior
    assert not out.exists()


def test_refresh_fails_closed_without_retry_when_member_pointer_changes(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    prior = fetch(URL)
    authors_current = profile["catalogs"]["authors"]["current"]
    works_url = BASE + "works/v1.parquet"
    original_head = RangeFiles.head
    member_moved = False
    reprobe_calls = 0

    original_reprobe = probe.reprobe_live_urls

    def spy_reprobe(*args, **kwargs):
        nonlocal reprobe_calls
        reprobe_calls += 1
        return original_reprobe(*args, **kwargs)

    def fetch_with_member_move(url):
        data = fetch(url)
        if member_moved and url == authors_current:
            return data + b"\n"
        return data

    def head_and_move(files, url):
        if url == works_url:
            store.put_bytes("works/v1.parquet", _parquet_bytes({"code": ["A", "Z"]}))
        return original_head(files, url)

    monkeypatch.setattr(probe, "reprobe_live_urls", spy_reprobe)
    monkeypatch.setattr(RangeFiles, "head", head_and_move)

    real_authors_fetches = 0

    def counting_fetch(url):
        nonlocal real_authors_fetches, member_moved
        if url == authors_current:
            real_authors_fetches += 1
            if real_authors_fetches >= 2:
                member_moved = True
        return fetch_with_member_move(url)

    out = tmp_path / "member-moved"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match="Member selection changed for authors") as exc_info:
            _refresh_federation(profile, out, fetch=counting_fetch, storage=store, public_files=files)

    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert reprobe_calls == 0
    assert fetch(URL) == prior
    assert not out.exists()


def test_refresh_fails_closed_without_retry_when_federation_pointer_changes(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    prior = fetch(URL)
    works_url = BASE + "works/v1.parquet"
    original_head = RangeFiles.head
    fed_fetches = 0
    reprobe_calls = 0

    original_reprobe = probe.reprobe_live_urls

    def spy_reprobe(*args, **kwargs):
        nonlocal reprobe_calls
        reprobe_calls += 1
        return original_reprobe(*args, **kwargs)

    def counting_fetch(url):
        nonlocal fed_fetches
        data = fetch(url)
        if url == URL:
            fed_fetches += 1
            if fed_fetches >= 2:
                return data + b"\n"
        return data

    def head_and_rotate(files, url):
        if url == works_url:
            store.put_bytes("works/v1.parquet", _parquet_bytes({"code": ["A", "Z"]}))
        return original_head(files, url)

    monkeypatch.setattr(probe, "reprobe_live_urls", spy_reprobe)
    monkeypatch.setattr(RangeFiles, "head", head_and_rotate)

    out = tmp_path / "fed-moved"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match="Federation changed during refresh") as exc_info:
            _refresh_federation(profile, out, fetch=counting_fetch, storage=store, public_files=files)

    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert reprobe_calls == 0
    assert fetch(URL) == prior
    assert not out.exists()


def test_refresh_fails_closed_without_retry_on_publish_before_select_rotation(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    prior = fetch(URL)
    works_url = BASE + "works/v1.parquet"
    original_head = RangeFiles.head
    works_head_calls = 0
    reprobe_calls = 0
    original_reprobe = probe.reprobe_live_urls

    def spy_reprobe(*args, **kwargs):
        nonlocal reprobe_calls
        reprobe_calls += 1
        return original_reprobe(*args, **kwargs)

    def rotate_at_publish_recheck(files, url):
        nonlocal works_head_calls
        if url == works_url:
            works_head_calls += 1
            if works_head_calls == 2:
                store.put_bytes("works/v1.parquet", _parquet_bytes({"code": ["A", "LATE"]}))
        return original_head(files, url)

    monkeypatch.setattr(probe, "reprobe_live_urls", spy_reprobe)
    monkeypatch.setattr(RangeFiles, "head", rotate_at_publish_recheck)

    out = tmp_path / "publish-raced"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match=f"Live file changed for {works_url}") as exc_info:
            _refresh_federation(profile, out, fetch=fetch, storage=store, public_files=files)

    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert works_head_calls == 2
    assert reprobe_calls == 0
    assert fetch(URL) == prior


def test_refresh_reexecutes_multihop_example_on_rotated_live_hop(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    mem_authors = _publish_catalog(
        store,
        tmp_path / "mh-rot-authors",
        "authors",
        [("authors", {"code": ["A", "B"]}, {"remote_key": "mhr/authors.parquet"})],
    )
    works_rel = [{
        "id": "urn:test:wdetail",
        "match": "equal",
        "cardinality": "one_to_one",
        "scope": "same_release",
        "resolution": "required",
        "meaning": "Work detail",
        "nulls": "skip",
        "source": {"dataset": "works", "paths": [[{"field": "code"}]]},
        "target": {"dataset": "works-detail", "paths": [[{"field": "detail_id"}]]},
    }]
    mem_works = _publish_catalog(
        store,
        tmp_path / "mh-rot-works",
        "works",
        [
            ("works", {"code": ["A", "C"]}, {"remote_key": "mhr/works.parquet"}),
            ("works-detail", {"detail_id": ["A"], "label": ["D1"]}, {"remote_key": "mhr/detail-live.parquet", "live": True}),
        ],
        relationships=works_rel,
    )
    fed_id = BASE + "federation/"
    profile = {
        "id": fed_id,
        "title": "Multi-hop Live Retry",
        "catalogs": {"authors": mem_authors, "works": mem_works},
        "relationships": [{
            "id": "urn:test:aw",
            "source": {"catalog": "authors", "dataset": "authors", "fields": ["code"]},
            "target": {"catalog": "works", "dataset": "works", "fields": ["code"]},
        }],
        "example": {
            "description": "Author to works-detail via live intra-catalog hop",
            "start": "A",
            "end": "A",
            "path": [
                {"id": "urn:test:aw", "direction": "forward"},
                {"id": "urn:test:wdetail", "direction": "forward"},
            ],
        },
    }

    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))

    publish_federation(
        {**profile, "title": "Multi-hop Live Init"},
        {"authors": tmp_path / "mh-rot-authors", "works": tmp_path / "mh-rot-works"},
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )
    prior = fetch(URL)
    detail_url = BASE + "mhr/detail-live.parquet"
    rotated_ok = _parquet_bytes({"detail_id": ["A", "Z"], "label": ["D2", "D3"]})
    original_head = RangeFiles.head
    swapped = False

    def rotate_detail_once(files, url):
        nonlocal swapped
        if url == detail_url and not swapped:
            swapped = True
            store.put_bytes("mhr/detail-live.parquet", rotated_ok)
        return original_head(files, url)

    monkeypatch.setattr(RangeFiles, "head", rotate_detail_once)
    out_ok = tmp_path / "mh-rot-ok"
    with serve(fetch) as files:
        receipt = _refresh_federation(profile, out_ok, fetch=fetch, storage=store, public_files=files)
    assert swapped
    assert receipt["status"] == "published"
    assert receipt["records"]["liveRetries"] == 1
    assert receipt["records"]["retriedLiveUrls"] == [detail_url]
    assert receipt["records"]["exampleVerified"] is True
    assert receipt["records"]["exampleReused"] is False
    assert receipt["records"]["liveObservations"][detail_url]["etag"] == RangeFiles.tag(rotated_ok)

    # Rotate to bytes missing seed "A": retry re-executes example and fails closed.
    prior_after_ok = fetch(URL)
    swapped = False

    def rotate_detail_broken(files, url):
        nonlocal swapped
        if url == detail_url and not swapped:
            swapped = True
            store.put_bytes("mhr/detail-live.parquet", _parquet_bytes({"detail_id": ["Z"], "label": ["gone"]}))
        return original_head(files, url)

    monkeypatch.setattr(RangeFiles, "head", rotate_detail_broken)
    out_bad = tmp_path / "mh-rot-bad"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match="No example records from start") as exc_info:
            _refresh_federation({**profile, "title": "Multi-hop Live Retry 2"}, out_bad, fetch=fetch, storage=store, public_files=files)
    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert fetch(URL) == prior_after_ok
    assert prior_after_ok != prior
    assert not out_bad.exists()


def test_refresh_handles_derived_join_flip_on_single_live_rotation(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    concept = "urn:test:concept:agency"
    mem_alpha = _publish_catalog(
        store,
        tmp_path / "df-alpha",
        "alpha",
        [("agencies", {"code": ["EPA", "FDA"]}, {"remote_key": "df/agencies.parquet"})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}]}],
        identities=[{"dataset": "agencies", "kind": "key", "scope": "dataset_version", "meaning": "pk", "fields": [{"path": [{"field": "code"}], "virtual": False, "physicalType": "string"}]}],
    )
    mem_beta = _publish_catalog(
        store,
        tmp_path / "df-beta",
        "beta",
        [("disjoint", {"agency_code": ["EPA"]}, {"remote_key": "df/disjoint.parquet", "live": True})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "disjoint", "path": [{"field": "agency_code"}]}]}],
    )

    def fetch(url):
        return store.get_bytes(url.removeprefix(BASE))

    profile = {
        "id": BASE + "federation/",
        "title": "Derived Flip Fed",
        "catalogs": {"alpha": mem_alpha, "beta": mem_beta},
        "deriveJoins": True,
    }
    publish_federation(
        {**profile, "title": "Derived Flip Init"},
        {"alpha": tmp_path / "df-alpha", "beta": tmp_path / "df-beta"},
        storage=store,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch,
    )

    # Case 1 (droppedDerived -> passed): stale live bytes drop the previously published derived join on pass 1,
    # then rotation restores overlap before finalize_candidate() runs (no premature monotonicity failure).
    live_url = BASE + "df/disjoint.parquet"
    restored_bytes = _parquet_bytes({"agency_code": ["EPA", "FDA"]})
    store.put_bytes("df/disjoint.parquet", _parquet_bytes({"agency_code": ["ZZZ"]}))
    original_head = RangeFiles.head
    swapped = False

    def restore_on_recheck(files, url):
        nonlocal swapped
        if url == live_url and not swapped:
            swapped = True
            store.put_bytes("df/disjoint.parquet", restored_bytes)
        return original_head(files, url)

    monkeypatch.setattr(RangeFiles, "head", restore_on_recheck)
    out1 = tmp_path / "df-restored"
    with serve(fetch) as files:
        r1 = _refresh_federation(profile, out1, fetch=fetch, storage=store, public_files=files)
    assert swapped
    assert r1["status"] == "published"
    assert r1["joins"] == 1
    assert r1["records"]["liveRetries"] == 1
    assert "droppedDerived" not in r1["records"]
    (derived_id,) = r1["records"]["links"]
    assert r1["records"]["links"][derived_id]["sharedKeys"] == 2
    assert r1["records"]["liveObservations"][live_url]["etag"] == RangeFiles.tag(restored_bytes)
    graph_rel = json.loads((out1 / "current.json").read_bytes())["federation"]["url"].removeprefix(profile["id"])
    fed_doc = json.loads((out1 / graph_rel).read_bytes())
    graph_doc = json.loads((out1 / fed_doc["graph"]["url"].removeprefix(profile["id"])).read_bytes())
    assert [e["id"] for e in graph_doc["edges"]] == [derived_id]

    # Case 2 (passed -> droppedDerived): pass 1 keeps the new derived join, then rotation drops overlap on retry.
    store2 = LocalFilesystemStorageAdapter(tmp_path / "store2")
    mem_alpha2 = _publish_catalog(
        store2,
        tmp_path / "df2-alpha",
        "alpha",
        [("agencies", {"code": ["EPA", "FDA"]}, {"remote_key": "df2/agencies.parquet"})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "agencies", "path": [{"field": "code"}]}]}],
        identities=[{"dataset": "agencies", "kind": "key", "scope": "dataset_version", "meaning": "pk", "fields": [{"path": [{"field": "code"}], "virtual": False, "physicalType": "string"}]}],
    )
    mem_beta2 = _publish_catalog(
        store2,
        tmp_path / "df2-beta",
        "beta",
        [("disjoint", {"agency_code": ["EPA"]}, {"remote_key": "df2/disjoint.parquet", "live": True})],
        concepts=[{"concept": concept, "definition": "code", "conceptKind": "identifier", "fields": [{"dataset": "disjoint", "path": [{"field": "agency_code"}]}]}],
    )

    def fetch2(url):
        return store2.get_bytes(url.removeprefix(BASE))

    profile2 = {
        "id": BASE + "federation/",
        "title": "Derived Drop Fed",
        "catalogs": {"alpha": mem_alpha2, "beta": mem_beta2},
        "deriveJoins": True,
    }
    publish_federation(
        {**profile2, "deriveJoins": False},
        {"alpha": tmp_path / "df2-alpha", "beta": tmp_path / "df2-beta"},
        storage=store2,
        expected_pointer=ExpectedPointer.absent(),
        read_public=fetch2,
    )
    live_url2 = BASE + "df2/disjoint.parquet"
    disjoint_bytes = _parquet_bytes({"agency_code": ["ZZZ"]})
    swapped2 = False

    def drop_on_recheck(files, url):
        nonlocal swapped2
        if url == live_url2 and not swapped2:
            swapped2 = True
            store2.put_bytes("df2/disjoint.parquet", disjoint_bytes)
        return original_head(files, url)

    monkeypatch.setattr(RangeFiles, "head", drop_on_recheck)
    out2 = tmp_path / "df-dropped"
    with serve(fetch2) as files:
        r2 = _refresh_federation(profile2, out2, fetch=fetch2, storage=store2, public_files=files)
    assert swapped2
    assert r2["status"] == "published"
    assert r2["joins"] == 0
    assert r2["records"]["liveRetries"] == 1
    assert r2["records"]["links"] == {}
    assert len(r2["records"]["droppedDerived"]) == 1
    assert next(iter(r2["records"]["droppedDerived"].values()))["reason"] == "zero_overlap"
    graph_rel2 = json.loads((out2 / "current.json").read_bytes())["federation"]["url"].removeprefix(profile2["id"])
    fed_doc2 = json.loads((out2 / graph_rel2).read_bytes())
    graph_doc2 = json.loads((out2 / fed_doc2["graph"]["url"].removeprefix(profile2["id"])).read_bytes())
    assert graph_doc2["edges"] == []


def test_refresh_fails_closed_on_cross_url_second_rotation(tmp_path, monkeypatch):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    prior = fetch(URL)
    works_url = BASE + "works/v1.parquet"
    extra_url = BASE + "extra/v1.parquet"
    original_head = RangeFiles.head
    original_reprobe = probe.reprobe_live_urls
    reprobe_calls = 0
    works_head_calls = 0
    extra_head_calls = 0

    def spy_reprobe(*args, **kwargs):
        nonlocal reprobe_calls
        reprobe_calls += 1
        return original_reprobe(*args, **kwargs)

    def cross_url_rotate(files, url):
        nonlocal works_head_calls, extra_head_calls
        if url == works_url:
            works_head_calls += 1
            if works_head_calls == 1:
                store.put_bytes("works/v1.parquet", _parquet_bytes({"code": ["A", "W2"]}))
        elif url == extra_url:
            extra_head_calls += 1
            if extra_head_calls == 2:
                store.put_bytes("extra/v1.parquet", _parquet_bytes({"code": ["A", "E2"]}))
        return original_head(files, url)

    monkeypatch.setattr(probe, "reprobe_live_urls", spy_reprobe)
    monkeypatch.setattr(RangeFiles, "head", cross_url_rotate)

    out = tmp_path / "cross-url-rotated"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match=f"Live file changed for {extra_url}") as exc_info:
            _refresh_federation(profile, out, fetch=fetch, storage=store, public_files=files)

    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert reprobe_calls == 1
    assert extra_head_calls == 2
    assert fetch(URL) == prior
    assert not out.exists()


@pytest.mark.parametrize("bad_etag", ['W/"weak-1"', "   ", "", None])
def test_refresh_fails_closed_without_retry_on_weak_or_missing_etag(tmp_path, monkeypatch, bad_etag):
    from range_fixture import RangeFiles

    profile, store, fetch = _setup_two_live_federation(tmp_path)
    prior = fetch(URL)
    works_url = BASE + "works/v1.parquet"
    original_head = RangeFiles.head
    original_reprobe = probe.reprobe_live_urls
    reprobe_calls = 0

    def spy_reprobe(*args, **kwargs):
        nonlocal reprobe_calls
        reprobe_calls += 1
        return original_reprobe(*args, **kwargs)

    def weak_head(files, url):
        if url == works_url:
            return {"etag": bad_etag, "size": 10}
        return original_head(files, url)

    monkeypatch.setattr(probe, "reprobe_live_urls", spy_reprobe)
    monkeypatch.setattr(RangeFiles, "head", weak_head)

    out = tmp_path / "weak-etag"
    with serve(fetch) as files:
        with pytest.raises(CodedError, match=f"Live file changed for {works_url}") as exc_info:
            _refresh_federation(profile, out, fetch=fetch, storage=store, public_files=files)

    assert exc_info.value.code == "CATALOG-FEDERATION"
    assert reprobe_calls == 0
    assert fetch(URL) == prior
    assert not out.exists()
