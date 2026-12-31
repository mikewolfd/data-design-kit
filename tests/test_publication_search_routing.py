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
