"""An actual remote publication plan consumed by the viewer's TypeScript parser."""

import base64
from dataclasses import replace
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from ddk.catalog_access import CatalogError
from ddk.catalog_delivery import export_frozen_catalog_release
from ddk.documents import parse_json
from ddk.index_ports import INDEX_OFFERS_EXT
from ddk.locks import verify_remote_release_lock_pin
from ddk.publication import (
    ExpectedPointer, IcebergTableSnapshotSpec, RemoteDestination, build_remote_publication_plan,
)
from test_federation import federation  # noqa: F401


def _plan(release, url="https://search.example/works"):
    return build_remote_publication_plan(
        job_inputs={
            "dataset": "works", "policy_id": "test", "candidate": {"manifest": {"digest": "a" * 64}},
            "job_request_digest": "b" * 64, "accepted_qualification": {}, "completed_outputs": {},
            "expected_epoch": 0, "expected_selection_revision": 0,
        },
        catalog_release=release, row_search_url=url, logical_tables=[], operation="publish",
        destination=RemoteDestination(owned_prefix="s3://bucket/test", release_prefix="test/releases",
                                      pointer_key="test/current.json", properties={}),
        expected_pointer=ExpectedPointer.absent(),
        iceberg_snapshots=[
            IcebergTableSnapshotSpec(
                row["metadataLocation"], row["metadataSha256"], row["snapshotId"],
                row["schemaId"], row["manifestList"],
            ) for row in release.lock.get("icebergSnapshots", ())
        ],
    )


def test_routing_is_manifest_pinned_and_accepted_by_viewer(federation):
    _, peers, _ = federation
    release = export_frozen_catalog_release(peers["works"])
    plan = _plan(release)
    artifacts = {a["name"]: a for a in plan.publish_command["catalog_artifacts"]}
    raw = base64.b64decode(artifacts["search-routing.json"]["bytes_base64"])
    manifest = parse_json(plan.manifest_bytes)
    pin = next(a for a in manifest["catalog_artifacts"] if a["name"] == "search-routing.json")
    assert pin["sha256"] == sha256(raw).hexdigest() and pin["size"] == len(raw) < 8192
    lock = verify_remote_release_lock_pin(
        base64.b64decode(artifacts["catalog.lock.json"]["bytes_base64"]), manifest,
        expected_lock_sha256=release.lock_sha256,
    )
    assert lock["artifacts_by_name"]["search-routing.json"] == pin
    assert lock["lock"] == release.lock
    assert all(a.name != "search-routing.json" for a in release.artifacts)
    assert _plan(release, "https://search.example/new").release_id != plan.release_id
    row, = parse_json(raw)["datasets"]
    assert row["alias"] == "works" and set(row["disclosedColumns"]) == {"kind", "code"}
    assert row["versionId"] == release.catalog["versions"][0]["id"]
    viewer = Path(__file__).resolve().parents[1] / "viewer"
    if not shutil.which("node") or not (viewer / "node_modules/tsx").is_dir():
        pytest.skip("The Python to TypeScript check needs Node and the viewer's installed tsx.")
    check = """
import {parseSearchRouting} from './src/server/search-routing.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const doc = JSON.parse(readFileSync(0, 'utf8'));
const identity = {catalogSha256:process.argv[1],lockSha256:process.argv[2]};
const parse = value => parseSearchRouting(value, {id:'works',audience:'public',
    catalogId:'urn:test:catalog:works', rowSearchUrl:'https://search.example/works'}, identity,
    () => assert.fail('no full catalog read'));
assert.deepEqual(parse(doc).catalog.datasets[0].disclosedColumns.sort(), ['code','kind']);
assert.throws(() => parse({...doc, audience:'local'}), {code:'disclosure_refused',status:403});
assert.throws(() => parse({...doc,catalogSha256:'0'.repeat(64)}), {code:'catalog_mismatch',status:409});
"""
    subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", check,
                    release.catalog_sha256, release.lock_sha256], cwd=viewer, input=raw, check=True, timeout=20)


def test_routing_requires_public_catalog_and_public_endpoint(federation):
    _, peers, _ = federation
    release = export_frozen_catalog_release(peers["works"])
    local = replace(release, catalog={**release.catalog, "audience": "local"})
    for plan in (_plan(local), _plan(release, None)):
        assert "search-routing.json" not in {a["name"] for a in plan.publish_command["catalog_artifacts"]}
    with pytest.raises(CatalogError) as err:
        _plan(release, "https://rows.internal/works")
    assert err.value.code == "CATALOG-PUBLICATION"


def test_routing_inherits_the_frozen_search_offer_and_preserves_withheld_columns(federation):
    _, peers, _ = federation
    catalog_path = Path(peers["works"]) / "catalog.ddk.json"
    lock_path = catalog_path.with_name("catalog.lock.json")
    catalog = parse_json(catalog_path.read_bytes())
    catalog["extensions"][INDEX_OFFERS_EXT] = {"rowSearch": {
        "url": "https://catalog-offer.example/works",
        "tables": [{"dataset": "works", "title": "code", "text": []}],
    }}
    assembly = catalog["extensions"]["urn:ddk:catalog:assembly"]
    assembly["datasetDefinitions"]["works"]["withheldColumns"] = ["kind"]
    raw = json.dumps(catalog).encode()
    catalog_path.write_bytes(raw)
    lock = parse_json(lock_path.read_bytes())
    for entry in lock["extensions"]["urn:ddk:catalog:output-set"]:
        if entry["path"] == catalog_path.name:
            entry["sha256"] = sha256(raw).hexdigest()
    lock_path.write_text(json.dumps(lock))
    release = export_frozen_catalog_release(peers["works"])
    artifacts = _plan(release, None).publish_command["catalog_artifacts"]
    routing = next(a for a in artifacts if a["name"] == "search-routing.json")
    doc = parse_json(base64.b64decode(routing["bytes_base64"]))
    assert doc["rowSearchUrl"] == "https://catalog-offer.example/works"
    row, = doc["datasets"]
    assert row["disclosure"] == "partial"
    assert row["disclosedColumns"] == ["code"] and row["withheldColumns"] == ["kind"]
    with pytest.raises(CatalogError, match="exact frozen catalog digest"):
        _plan(replace(release, catalog_sha256="0" * 64), None)


@pytest.mark.parametrize("url", ["http://search.example/works", "https://search.example:65536/works"])
def test_malformed_routing_url_is_a_publication_error(federation, url):
    _, peers, _ = federation
    release = export_frozen_catalog_release(peers["works"])
    with pytest.raises(CatalogError, match="Search routing requires an HTTPS endpoint") as err:
        _plan(release, url)
    assert err.value.code == "CATALOG-PUBLICATION"


@pytest.mark.parametrize(
    "url",
    [
        "https://rows.internal/works",
        "https://rows.INTERNAL/works",
        "https://rows.internal./works",
        "https://rows.INTERNAL./works",
    ],
)
def test_internal_explicit_routing_url_is_rejected_and_internal_offer_is_skipped(federation, url):
    _, peers, _ = federation
    catalog_path = Path(peers["works"]) / "catalog.ddk.json"
    lock_path = catalog_path.with_name("catalog.lock.json")
    catalog = parse_json(catalog_path.read_bytes())
    catalog["extensions"][INDEX_OFFERS_EXT] = {"rowSearch": {
        "url": url,
        "tables": [{"dataset": "works", "title": "code", "text": []}],
    }}
    raw = json.dumps(catalog).encode()
    catalog_path.write_bytes(raw)
    lock = parse_json(lock_path.read_bytes())
    for entry in lock["extensions"]["urn:ddk:catalog:output-set"]:
        if entry["path"] == catalog_path.name:
            entry["sha256"] = sha256(raw).hexdigest()
    lock_path.write_text(json.dumps(lock))
    release = export_frozen_catalog_release(peers["works"])

    # When row_search_url is omitted and the catalog offer is private `.internal`, omit search-routing.json cleanly.
    plan = _plan(release, None)
    assert "search-routing.json" not in {a["name"] for a in plan.publish_command["catalog_artifacts"]}

    # When row_search_url is supplied explicitly with `.internal` (any case / trailing dot), fail closed.
    with pytest.raises(CatalogError, match="Search routing requires a public hostname") as err:
        _plan(release, url)
    assert err.value.code == "CATALOG-PUBLICATION"


def test_federation_emits_verified_search_routing_pin_and_rejects_bad_pins(federation):
    from ddk.federation import build_federation

    profile, peers, _ = federation
    release = export_frozen_catalog_release(peers["works"])
    plan = _plan(release, "https://search.example/works")
    manifest = parse_json(plan.manifest_bytes)
    cat_url = profile["catalogs"]["works"]["url"]
    rel_prefix = cat_url.split("/releases/", 1)[0]
    rel_id = cat_url.split("/releases/", 1)[1].split("/", 1)[0]
    # Align manifest remote_key with federation fixture release prefix.
    routing_pin = next(a for a in manifest["catalog_artifacts"] if a["name"] == "search-routing.json")
    fixed_artifacts = []
    for entry in manifest["catalog_artifacts"]:
        if entry["name"] == "search-routing.json":
            fixed_artifacts.append({
                **entry,
                "remote_key": f"works/releases/{rel_id}/catalog/search-routing.json",
            })
        else:
            fixed_artifacts.append(entry)
    manifest_fixed = {**manifest, "catalog_artifacts": fixed_artifacts}

    files = build_federation(profile, peers, release_manifests={"works": manifest_fixed})
    pointer = parse_json(files["current.json"])
    fed_path = pointer["federation"]["url"].removeprefix(profile["id"])
    fed_doc = parse_json(files[fed_path])
    expected_url = f"{rel_prefix}/releases/{rel_id}/catalog/search-routing.json"
    assert fed_doc["catalogs"]["works"]["searchRouting"] == {
        "url": expected_url,
        "sha256": routing_pin["sha256"],
        "size": routing_pin["size"],
    }
    assert "searchRouting" not in fed_doc["catalogs"]["authors"]

    # Direct spec searchRouting pin also validates and emits cleanly.
    spec_profile = {
        **profile,
        "catalogs": {
            **profile["catalogs"],
            "works": {
                **profile["catalogs"]["works"],
                "searchRouting": {
                    "url": expected_url,
                    "sha256": routing_pin["sha256"],
                    "size": routing_pin["size"],
                },
            },
        },
    }
    files_spec = build_federation(spec_profile, peers)
    fed_spec = parse_json(files_spec[parse_json(files_spec["current.json"])["federation"]["url"].removeprefix(profile["id"])])
    assert fed_spec["catalogs"]["works"]["searchRouting"]["sha256"] == routing_pin["sha256"]

    # Accept search-routing.json above old 256 KiB cap (e.g. 270 KiB mirroring spicygov), reject >= 512 KiB or cross-release pins.
    above_old_cap = {
        **manifest_fixed,
        "catalog_artifacts": [
            {**e, "size": 270 * 1024} if e["name"] == "search-routing.json" else e
            for e in manifest_fixed["catalog_artifacts"]
        ],
    }
    files_270k = build_federation(profile, peers, release_manifests={"works": above_old_cap})
    fed_270k = parse_json(files_270k[parse_json(files_270k["current.json"])["federation"]["url"].removeprefix(profile["id"])])
    assert fed_270k["catalogs"]["works"]["searchRouting"]["size"] == 270 * 1024

    bad_size = {
        **manifest_fixed,
        "catalog_artifacts": [
            {**e, "size": 524288} if e["name"] == "search-routing.json" else e
            for e in manifest_fixed["catalog_artifacts"]
        ],
    }
    with pytest.raises(Exception, match="Invalid searchRouting size"):
        build_federation(profile, peers, release_manifests={"works": bad_size})

    bad_key = {
        **manifest_fixed,
        "catalog_artifacts": [
            {**e, "remote_key": "other/releases/" + ("0" * 64) + "/catalog/search-routing.json"}
            if e["name"] == "search-routing.json"
            else e
            for e in manifest_fixed["catalog_artifacts"]
        ],
    }
    with pytest.raises(Exception, match="remote_key escaped"):
        build_federation(profile, peers, release_manifests={"works": bad_key})


@pytest.mark.parametrize("bad_url", [123, ["https://search.example/works"], {"url": "https://search.example/works"}])
def test_non_string_routing_url_raises_catalog_error(federation, bad_url):
    _, peers, _ = federation
    catalog_path = Path(peers["works"]) / "catalog.ddk.json"
    lock_path = catalog_path.with_name("catalog.lock.json")
    catalog = parse_json(catalog_path.read_bytes())
    catalog["extensions"][INDEX_OFFERS_EXT] = {"rowSearch": {
        "url": bad_url,
        "tables": [{"dataset": "works", "title": "code", "text": []}],
    }}
    raw = json.dumps(catalog).encode()
    catalog_path.write_bytes(raw)
    lock = parse_json(lock_path.read_bytes())
    for entry in lock["extensions"]["urn:ddk:catalog:output-set"]:
        if entry["path"] == catalog_path.name:
            entry["sha256"] = sha256(raw).hexdigest()
    lock_path.write_text(json.dumps(lock))
    release = export_frozen_catalog_release(peers["works"])

    with pytest.raises(CatalogError, match="Search routing requires an HTTPS endpoint") as err:
        _plan(release, None)
    assert err.value.code == "CATALOG-PUBLICATION"

    with pytest.raises(CatalogError, match="Search routing requires an HTTPS endpoint") as err2:
        _plan(release, bad_url)
    assert err2.value.code == "CATALOG-PUBLICATION"


def test_backfill_cli_dry_run_execute_atomic_and_security_controls(federation, tmp_path):
    import importlib.util
    import os

    script_path = Path(__file__).resolve().parents[1] / "scripts" / "backfill_search_routing.py"
    spec = importlib.util.spec_from_file_location("backfill_search_routing", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    profile, peers, _ = federation
    release = export_frozen_catalog_release(peers["works"])
    plan = _plan(release, None)
    manifest = parse_json(plan.manifest_bytes)
    cat_url = profile["catalogs"]["works"]["url"]
    rel_id = cat_url.split("/releases/", 1)[1].split("/", 1)[0]
    cat_key = f"works/releases/{rel_id}/catalog/catalog.ddk.json"
    lock_key = f"works/releases/{rel_id}/catalog/catalog.lock.json"
    man_key = f"works/releases/{rel_id}/catalog/release.manifest.json"
    base_url = "https://data.example.org/federation/"

    fixed_artifacts = []
    for entry in manifest["catalog_artifacts"]:
        if entry["name"] in ("catalog.ddk.json", "catalog.lock.json", "catalog.report.json"):
            fixed_artifacts.append({
                **entry,
                "remote_key": f"works/releases/{rel_id}/catalog/{entry['name']}",
            })
        else:
            fixed_artifacts.append(entry)
    manifest_doc = {**manifest, "catalog_artifacts": fixed_artifacts}

    mirror = tmp_path / "mirror"
    objects: dict[str, bytes] = {}
    for name in ("catalog.ddk.json", "catalog.lock.json", "catalog.report.json"):
        raw = (Path(peers["works"]) / name).read_bytes()
        key = f"works/releases/{rel_id}/catalog/{name}"
        objects[key] = raw
        dest = mirror / key
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)
    man_bytes = json.dumps(manifest_doc).encode()
    objects[man_key] = man_bytes
    (mirror / man_key).write_bytes(man_bytes)

    fed_doc = {
        "schema_version": "ddk-federation-v1",
        "@id": base_url,
        "catalogs": {
            "works": {
                "id": profile["catalogs"]["works"]["id"],
                "title": "works",
                "current": profile["catalogs"]["works"]["current"],
                "url": cat_url,
                "lockUrl": f"https://data.example.org/{lock_key}",
                "releaseId": rel_id,
                "lockSha256": release.lock_sha256,
                "catalogSha256": release.catalog_sha256,
            },
        },
        "rowSearch": [{"catalog": "works", "url": "https://search.example.org/works"}],
    }
    fed_bytes = json.dumps(fed_doc).encode()
    fed_sha = sha256(fed_bytes).hexdigest()
    fed_key = f"federation/releases/{fed_sha}/federation.json"
    objects[fed_key] = fed_bytes
    (mirror / fed_key).parent.mkdir(parents=True, exist_ok=True)
    (mirror / fed_key).write_bytes(fed_bytes)
    ptr_bytes = json.dumps({
        "schema_version": "ddk-federation-pointer-v1",
        "id": base_url,
        "release_id": fed_sha,
        "federation": {"url": f"{base_url}releases/{fed_sha}/federation.json", "sha256": fed_sha, "size": len(fed_bytes)},
    }).encode()
    objects["federation/current.json"] = ptr_bytes
    (mirror / "federation" / "current.json").write_bytes(ptr_bytes)

    # 1. Dry-run writes zero files and passes immutability checks.
    assert mod.main([
        "--federation-url", f"{base_url}current.json",
        "--local-mirror", str(mirror),
    ]) == 0

    # 2. Execute atomic write stages search-routing.json + updated release.manifest.json cleanly.
    out_dir = tmp_path / "staged"
    fetch = mod._make_local_mirror_fetch(mirror)
    summary = mod._process_catalog(
        "works", fed_doc["catalogs"]["works"], fed_doc, {}, fetch,
        execute=True, output_dir=out_dir, verify_viewer=False,
    )
    assert summary["lock_unchanged"] is True and summary["tables_unchanged"] is True
    routing_out = out_dir / f"works/releases/{rel_id}/catalog/search-routing.json"
    manifest_out = out_dir / man_key
    assert routing_out.is_file() and manifest_out.is_file()
    updated_man = parse_json(manifest_out.read_bytes())
    assert updated_man["logical_tables"] == manifest_doc["logical_tables"]
    assert sha256(routing_out.read_bytes()).hexdigest() == summary["routing_sha256"]

    # Idempotent re-run succeeds when existing pin matches sha256/blake3/size/remote_key; rejects blake3 or size drift.
    summary_idem = mod._process_catalog(
        "works", fed_doc["catalogs"]["works"], {**fed_doc}, {},
        lambda u, m: manifest_out.read_bytes() if u.endswith("release.manifest.json") else fetch(u, m),
        execute=False, output_dir=None, verify_viewer=False,
    )
    assert summary_idem["already_present"] is True
    for bad_field, bad_val in (("size", 1), ("blake3", "0" * 64)):
        bad_man = {
            **updated_man,
            "catalog_artifacts": [
                {**e, bad_field: bad_val} if e["name"] == "search-routing.json" else e
                for e in updated_man["catalog_artifacts"]
            ],
        }
        bad_man_bytes = json.dumps(bad_man).encode()
        with pytest.raises(ValueError, match="conflicts with computed artifact"):
            mod._process_catalog(
                "works", fed_doc["catalogs"]["works"], fed_doc, {},
                lambda u, m, b=bad_man_bytes: b if u.endswith("release.manifest.json") else fetch(u, m),
                execute=False, output_dir=None, verify_viewer=False,
            )

    # 3. Negative controls: .internal / SSRF / traversal / symlink escape.
    for bad_url in (
        "http://data.example.org/federation/current.json",
        "https://user@data.example.org/federation/current.json",
        "https://data.example.org/federation/current.json?x=1",
        "https://fed.internal/federation/current.json",
        "https://fed.INTERNAL/federation/current.json",
        "https://fed.internal./federation/current.json",
    ):
        with pytest.raises(ValueError):
            mod._http_fetch(bad_url, 1024)
        with pytest.raises(ValueError):
            mod.main(["--federation-url", bad_url, "--local-mirror", str(mirror)])

    # Bad fed_ref URL / size / sha256 fail closed.
    for bad_ref in (
        {"url": "https://evil.example.org/federation.json", "sha256": fed_sha, "size": len(fed_bytes)},
        {"url": f"{base_url}releases/{fed_sha}/federation.json", "sha256": "bad", "size": len(fed_bytes)},
        {"url": f"{base_url}releases/{fed_sha}/federation.json", "sha256": fed_sha, "size": mod.MAX_META_BYTES + 1},
        {"url": f"{base_url}releases/{fed_sha}/federation.json", "sha256": fed_sha, "size": True},
    ):
        bad_ptr = json.dumps({
            "schema_version": "ddk-federation-pointer-v1",
            "id": base_url,
            "release_id": bad_ref["sha256"],
            "federation": bad_ref,
        }).encode()
        (mirror / "federation" / "current.json").write_bytes(bad_ptr)
        with pytest.raises(ValueError):
            mod.main(["--federation-url", f"{base_url}current.json", "--local-mirror", str(mirror)])
    (mirror / "federation" / "current.json").write_bytes(ptr_bytes)

    # Cross-origin lockUrl and traversal/mismatched cat_art remote_key fail closed.
    with pytest.raises(ValueError, match="lockUrl must equal"):
        mod._process_catalog(
            "works", {**fed_doc["catalogs"]["works"], "lockUrl": "https://evil.example.org/catalog.lock.json"},
            fed_doc, {}, fetch, execute=False, output_dir=None, verify_viewer=False,
        )
    for bad_cat_key in ("../escape/catalog.ddk.json", f"/{cat_key}", "other/catalog.ddk.json"):
        bad_man = {
            **manifest_doc,
            "catalog_artifacts": [
                {**e, "remote_key": bad_cat_key} if e["name"] == "catalog.ddk.json" else e
                for e in manifest_doc["catalog_artifacts"]
            ],
        }
        bad_man_bytes = json.dumps(bad_man).encode()
        with pytest.raises(ValueError, match="remote_key mismatch"):
            mod._process_catalog(
                "works", fed_doc["catalogs"]["works"], fed_doc, {},
                lambda u, m, b=bad_man_bytes: b if u.endswith("release.manifest.json") else fetch(u, m),
                execute=False, output_dir=None, verify_viewer=False,
            )

    # Symlink escape inside output_dir is refused without writing outside.
    outside = tmp_path / "outside"
    outside.mkdir()
    sym_out = tmp_path / "sym_out"
    (sym_out / "works").mkdir(parents=True)
    os.symlink(outside, sym_out / "works" / "releases")
    with pytest.raises(ValueError, match="symlink"):
        mod._safe_atomic_write(sym_out, f"works/releases/{rel_id}/catalog/search-routing.json", b"{}")
    assert list(outside.iterdir()) == []
