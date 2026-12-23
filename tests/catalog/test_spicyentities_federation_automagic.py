"""Tests for automagic cross-catalog entity federation in DDK.

Covers:
- ss-qojk: multi-predicate `when.all` discriminators counting toward composite-key
  completeness for `many_to_one` cross-catalog joins.
- Generation-store exact `lockSha256` auto-discovery when a `current` symlink advances.
- `DDK_PEER_CATALOG_ROOTS` peer catalog auto-binding.
- Cross-catalog `follow_catalog_relationship` and `serve_catalog_query` /
  `execute_catalog_sql` with `parameters` (ss-s0de) and `peer_catalogs`.
"""

from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.adapters.docspec import DocSpecAdapter
from ddk.catalog import build_catalog
from ddk.catalog_access import (
    endpoint_matches_row,
    follow_catalog_relationship,
    serve_catalog_query,
)
from ddk.catalog_delivery import load_catalog_artifacts
from ddk.catalog_query import execute_catalog_sql


def _write_json(path: Path, data: object) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def _write_parquet(path: Path, table: pa.Table) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path)
    raw = path.read_bytes()
    return {
        "path": path,
        "location": path.resolve().as_uri(),
        "sha256": sha256(raw).hexdigest(),
        "byteSize": len(raw),
    }


def _build_peer_entity_catalog(root: Path, *, seed_tag: str = "v1") -> tuple[Path, str, Path]:
    proj_dir = root / f"peer-src-{seed_tag}"
    data_dir = root / f"peer-data-{seed_tag}"
    id_file = _write_parquet(
        data_dir / "entity_identifiers.parquet",
        pa.table({
            "entity_kind": ["person", "person", "organization"],
            "source_system": ["bioguide", "bioguide", "sam"],
            "source_identifier": ["S000148", "P000197", "UEI000000001"],
            "entity_id": ["person:0000000000000001", "person:0000000000000002", "org:0000000000000001"],
            "seed_tag": [seed_tag, seed_tag, seed_tag],
        }),
    )
    _write_json(proj_dir / "datasets" / "identifiers.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:spicyentities:contract:entity-identifiers",
        "version": "1.0.0",
        "name": "Entity identifiers",
        "status": "active",
        "schema": [{
            "id": "entity_identifiers",
            "name": "entity_identifiers",
            "logicalType": "object",
            "physicalType": "table",
            "properties": [
                {"name": "entity_kind", "logicalType": "string", "required": True},
                {"name": "source_system", "logicalType": "string", "required": True},
                {"name": "source_identifier", "logicalType": "string", "required": True},
                {"name": "entity_id", "logicalType": "string", "required": True},
                {"name": "seed_tag", "logicalType": "string", "required": True},
            ],
            "customProperties": [{
                "vendor": "ddk",
                "property": "rowIdentity",
                "value": ["entity_kind", "source_system", "source_identifier"],
            }],
        }],
    })
    _write_json(proj_dir / "catalog" / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:spicyentities:product",
        "version": "1.0.0",
        "name": "Test SpicyEntities",
        "status": "active",
        "description": {"purpose": "Test entity identifier index."},
        "outputPorts": [{
            "name": "entity_identifiers",
            "version": "1.0.0",
            "contractId": "urn:test:spicyentities:contract:entity-identifiers",
        }],
    })
    meta_file = _write_json(proj_dir / "catalog" / "metadata.json", {
        "illustrative": True,
        "sources": [],
        "versions": [{
            "id": f"urn:test:se:ver:{seed_tag}",
            "dataset": "entity-identifiers",
            "reference": {
                "scheme": "urn:ddk:version:local-file-sha256",
                "authority": "https://entities.example.org",
                "value": {"location": id_file["location"], "sha256": id_file["sha256"]},
            },
            "retention": "present",
            "scope": f"Seed {seed_tag}.",
            "record": {"uri": id_file["location"], "sha256": id_file["sha256"]},
            "sources": [],
        }],
        "representations": [{
            "id": f"urn:test:se:rep:{seed_tag}",
            "version": f"urn:test:se:ver:{seed_tag}",
            "kind": "file",
            "mediaType": "application/vnd.apache.parquet",
            "availability": "available",
            "location": id_file["location"],
            "byteSize": id_file["byteSize"],
            "record": {"uri": id_file["location"], "sha256": id_file["sha256"]},
        }],
        "releases": [{
            "id": f"urn:test:se:rel:{seed_tag}",
            "reference": {
                "scheme": "urn:test:se:scheme:release",
                "authority": "https://entities.example.org",
                "value": seed_tag,
            },
            "members": [f"urn:test:se:ver:{seed_tag}"],
            "membership": "complete",
            "record": {"uri": id_file["location"], "sha256": id_file["sha256"]},
        }],
        "selections": [{
            "authority": "https://entities.example.org",
            "purpose": "published",
            "release": f"urn:test:se:rel:{seed_tag}",
            "observedAt": "2026-12-06T00:00:00Z",
            "record": {"uri": id_file["location"], "sha256": id_file["sha256"]},
        }],
    })
    _write_json(proj_dir / "project.ddk.json", {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:spicyentities:project",
        "version": "1.0.0",
        "artifacts": {
            "entity-identifiers": {
                "kind": "dataset",
                "path": "datasets/identifiers.odcs.json",
                "object": "entity_identifiers",
                "catalogId": "urn:test:spicyentities:dataset:entity-identifiers",
                "role": "source_record",
            },
            "entities-product": {"kind": "product", "path": "catalog/product.odps.json"},
        },
        "imports": {},
        "requiredChecks": ["core.documents", "core.references", "core.graph", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:spicyentities:catalog",
            "ports": [{
                "product": "entities-product",
                "direction": "output",
                "port": "entity_identifiers",
                "version": "1.0.0",
                "dataset": "entity-identifiers",
            }],
        },
    })
    out_dir = root / f"peer-cat-{seed_tag}"
    res = build_catalog(
        proj_dir / "project.ddk.json",
        output=out_dir,
        metadata=meta_file,
        metadata_adapter="example",
        permitted_roots=[root],
    )
    assert res["decision"] == "passed", res
    lock_sha = sha256((out_dir / "catalog.lock.json").read_bytes()).hexdigest()
    return out_dir, lock_sha, data_dir


def _build_consumer_catalog(
    root: Path,
    peer_dir: Path | None,
    peer_lock: str,
    *,
    cardinality: str = "many_to_one",
    target_when: dict | None = None,
) -> tuple[Path, str, Path, dict]:
    proj_dir = root / "consumer-src"
    data_dir = root / "consumer-data"
    members_file = _write_parquet(
        data_dir / "members.parquet",
        pa.table({
            "member_row_id": pa.array([1, 2], type=pa.int32()),
            "bioguide_id": ["S000148", "P000197"],
            "full_name": ["Chuck Schumer", "Nancy Pelosi"],
        }),
    )
    _write_json(proj_dir / "datasets" / "members.odcs.json", {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:consumer:contract:members",
        "version": "1.0.0",
        "name": "Members",
        "status": "active",
        "schema": [{
            "id": "members",
            "name": "members",
            "logicalType": "object",
            "physicalType": "table",
            "properties": [
                {"name": "member_row_id", "logicalType": "integer", "physicalType": "int32", "required": True},
                {"name": "bioguide_id", "logicalType": "string", "required": True},
                {"name": "full_name", "logicalType": "string", "required": True},
            ],
            "customProperties": [{"vendor": "ddk", "property": "rowIdentity", "value": ["member_row_id"]}],
        }],
    })
    _write_json(proj_dir / "catalog" / "product.odps.json", {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": "urn:test:consumer:product",
        "version": "1.0.0",
        "name": "Test Consumer",
        "status": "active",
        "description": {"purpose": "Test consumer catalog."},
        "outputPorts": [{
            "name": "members",
            "version": "1.0.0",
            "contractId": "urn:test:consumer:contract:members",
        }],
    })
    sql_path = proj_dir / "sql" / "resolve_member.sql"
    sql_path.parent.mkdir(parents=True, exist_ok=True)
    sql_path.write_text(
        "SELECT m.bioguide_id, m.full_name, e.entity_id "
        "FROM members m JOIN identifiers e "
        "ON m.bioguide_id = e.source_identifier "
        "WHERE e.entity_kind = 'person' AND e.source_system = 'bioguide' "
        "AND m.bioguide_id = $bioguide_id\n",
        encoding="utf-8",
    )
    when_spec = target_when if target_when is not None else {
        "all": [
            {"field": "entity_kind", "equals": "person"},
            {"field": "source_system", "equals": "bioguide"},
        ]
    }
    meta_file = _write_json(proj_dir / "catalog" / "metadata.json", {
        "illustrative": True,
        "sources": [],
        "versions": [{
            "id": "urn:test:c:ver:1",
            "dataset": "members",
            "reference": {
                "scheme": "urn:ddk:version:local-file-sha256",
                "authority": "https://consumer.example.org",
                "value": {"location": members_file["location"], "sha256": members_file["sha256"]},
            },
            "retention": "present",
            "scope": "Members v1.",
            "record": {"uri": members_file["location"], "sha256": members_file["sha256"]},
            "sources": [],
        }],
        "representations": [{
            "id": "urn:test:c:rep:1",
            "version": "urn:test:c:ver:1",
            "kind": "file",
            "mediaType": "application/vnd.apache.parquet",
            "availability": "available",
            "location": members_file["location"],
            "byteSize": members_file["byteSize"],
            "record": {"uri": members_file["location"], "sha256": members_file["sha256"]},
        }],
        "releases": [{
            "id": "urn:test:c:rel:1",
            "reference": {
                "scheme": "urn:test:c:scheme:release",
                "authority": "https://consumer.example.org",
                "value": "r1",
            },
            "members": ["urn:test:c:ver:1"],
            "membership": "complete",
            "record": {"uri": members_file["location"], "sha256": members_file["sha256"]},
        }],
        "selections": [{
            "authority": "https://consumer.example.org",
            "purpose": "published",
            "release": "urn:test:c:rel:1",
            "observedAt": "2026-12-06T00:00:00Z",
            "record": {"uri": members_file["location"], "sha256": members_file["sha256"]},
        }],
    })
    _write_json(proj_dir / "project.ddk.json", {
        "specVersion": "0.1",
        "kind": "project",
        "id": "urn:test:consumer:project",
        "version": "1.0.0",
        "artifacts": {
            "members": {
                "kind": "dataset",
                "path": "datasets/members.odcs.json",
                "object": "members",
                "catalogId": "urn:test:consumer:dataset:members",
                "role": "source_record",
            },
            "consumer-product": {"kind": "product", "path": "catalog/product.odps.json"},
        },
        "imports": {},
        "requiredChecks": ["core.documents", "core.references", "core.graph", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:consumer:catalog",
            "imports": {
                "spicyentities": {
                    "id": "urn:test:spicyentities:catalog",
                    "audience": "local",
                    "lockSha256": peer_lock,
                }
            },
            "ports": [{
                "product": "consumer-product",
                "direction": "output",
                "port": "members",
                "version": "1.0.0",
                "dataset": "members",
            }],
            "relationships": [{
                "id": "urn:test:consumer:rel:members-to-spicyentities",
                "source": {"dataset": "members", "paths": [[{"field": "bioguide_id"}]]},
                "target": {
                    "catalog": "spicyentities",
                    "dataset": "entity-identifiers",
                    "paths": [[{"field": "source_identifier"}]],
                    "when": when_spec,
                },
                "cardinality": cardinality,
                "match": "equal",
                "nulls": "skip",
                "scope": "version_pair",
                "meaning": "Resolve a member row's Bioguide ID to its SpicyEntities person identifier.",
                "resolution": "unresolved_allowed",
            }],
            "recipes": [{
                "id": "urn:test:consumer:recipe:resolve-member",
                "title": "Resolve member entity",
                "dialect": "datafusion",
                "sql": "sql/resolve_member.sql",
                "inputs": {
                    "members": "members",
                    "identifiers": {"catalog": "spicyentities", "dataset": "entity-identifiers"},
                },
                "relationships": ["urn:test:consumer:rel:members-to-spicyentities"],
                "parameters": {
                    "type": "object",
                    "properties": {"bioguide_id": {"type": "string"}},
                    "required": ["bioguide_id"],
                    "additionalProperties": False,
                },
                "resultDataset": "members",
            }],
        },
    })
    out_dir = root / "consumer-cat"
    res = build_catalog(
        proj_dir / "project.ddk.json",
        output=out_dir,
        metadata=meta_file,
        metadata_adapter="example",
        permitted_roots=[root],
        peer_catalogs=({"spicyentities": peer_dir} if peer_dir is not None else None),
    )
    lock_sha = (
        sha256((out_dir / "catalog.lock.json").read_bytes()).hexdigest()
        if (out_dir / "catalog.lock.json").is_file()
        else ""
    )
    return out_dir, lock_sha, data_dir, res


def test_multi_predicate_when_allows_many_to_one_on_composite_key(tmp_path: Path):
    """ss-qojk: pinning (entity_kind, source_system) via when.all covers the 3-part PK for many_to_one."""
    peer_dir, peer_lock, _ = _build_peer_entity_catalog(tmp_path, seed_tag="v1")
    _, _, _, res = _build_consumer_catalog(tmp_path, peer_dir, peer_lock, cardinality="many_to_one")
    assert res["decision"] == "passed", res

    # Partial coverage (missing entity_kind) must still fail CATALOG-KEY-INCOMPLETE
    bad_root = tmp_path / "partial"
    bad_root.mkdir()
    _, _, _, bad_res = _build_consumer_catalog(
        bad_root,
        peer_dir,
        peer_lock,
        cardinality="many_to_one",
        target_when={"field": "source_system", "equals": "bioguide"},
    )
    assert bad_res["decision"] == "failed"
    codes = {
        d["code"]
        for c in bad_res["checks"]
        for d in c.get("diagnostics", ())
    }
    assert "CATALOG-KEY-INCOMPLETE" in codes


def test_endpoint_matches_row_multi_predicate_when():
    ep = {
        "when": {
            "all": [
                {"field": "entity_kind", "equals": "person"},
                {"field": "source_system", "equals": "bioguide"},
            ]
        }
    }
    assert endpoint_matches_row(ep, {"entity_kind": "person", "source_system": "bioguide"})
    assert not endpoint_matches_row(ep, {"entity_kind": "organization", "source_system": "bioguide"})
    assert not endpoint_matches_row(ep, {"entity_kind": "person", "source_system": "sam"})


def test_generation_store_discovers_pinned_lock_after_current_moves(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Moving `current` symlink to v2 still loads v1 cleanly when v1 lockSha256 is pinned."""
    v1_dir, v1_lock, _ = _build_peer_entity_catalog(tmp_path, seed_tag="v1")
    v2_dir, v2_lock, _ = _build_peer_entity_catalog(tmp_path, seed_tag="v2")
    assert v1_lock != v2_lock

    store = tmp_path / "store"
    gens = store / ".spicyentities-cat.generations"
    (gens / "gen1").mkdir(parents=True)
    (gens / "gen2").mkdir(parents=True)
    v1_dir.rename(gens / "gen1" / "catalog")
    v2_dir.rename(gens / "gen2" / "catalog")
    (gens / "current").symlink_to("gen2")
    (store / "spicyentities-cat").symlink_to(".spicyentities-cat.generations/current/catalog")

    # Symlink points at v2, but requesting v1's exact lockSha256 resolves gen1 cleanly
    loaded = load_catalog_artifacts(store / "spicyentities-cat", expected_lock_sha256=v1_lock, audience="local")
    assert loaded.lock_sha256 == v1_lock
    assert loaded.directory == (gens / "gen1" / "catalog").resolve()

    # And DDK_PEER_CATALOG_ROOTS auto-binds without passing --peer-catalog explicitly
    monkeypatch.setenv("DDK_PEER_CATALOG_ROOTS", str(store))
    consumer_root = tmp_path / "auto-bind"
    consumer_root.mkdir()
    _, _, _, res = _build_consumer_catalog(consumer_root, None, v1_lock, cardinality="many_to_one")
    assert res["decision"] == "passed", res


def test_cross_catalog_follow_relationship_and_parameterized_query(tmp_path: Path):
    """End-to-end follow_catalog_relationship + serve_catalog_query + execute_catalog_sql across peer catalogs."""
    binary = os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN")
    if not binary:
        pytest.skip("DDK_DOCSPEC_BINARY not set")

    peer_dir, peer_lock, _ = _build_peer_entity_catalog(tmp_path, seed_tag="v1")
    consumer_dir, consumer_lock, _, res = _build_consumer_catalog(tmp_path, peer_dir, peer_lock)
    assert res["decision"] == "passed", res

    # 1. Cross-catalog follow_catalog_relationship with multi-predicate when
    followed = follow_catalog_relationship(
        consumer_dir,
        expected_lock_sha256=consumer_lock,
        relationship_id="urn:test:consumer:rel:members-to-spicyentities",
        source_row={"member_row_id": 1, "bioguide_id": "S000148", "full_name": "Chuck Schumer"},
        permitted_roots=[tmp_path],
        peer_catalogs={"spicyentities": peer_dir},
    )
    assert followed["status"] == "ok", followed
    assert len(followed["rows"]) == 1
    assert followed["rows"][0]["entity_id"] == "person:0000000000000001"

    # 2. Cross-catalog parameterized recipe via serve_catalog_query + DocSpec
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    adapter = DocSpecAdapter(
        executable=Path(binary),
        limits={"memory_bytes": 512 << 20, "scratch_bytes": 512 << 20, "compute_threads": 2, "batch_rows": 8192},
        evidence_dir=scratch / "ev",
    )
    queried = serve_catalog_query(
        consumer_dir,
        expected_lock_sha256=consumer_lock,
        adapter=adapter,
        scratch=scratch,
        permitted_roots=[tmp_path],
        recipe_id="urn:test:consumer:recipe:resolve-member",
        parameters={"bioguide_id": "P000197"},
        peer_catalogs={"spicyentities": peer_dir},
    )
    assert queried["status"] == "succeeded", queried
    assert queried["rows"] == [{
        "bioguide_id": "P000197",
        "full_name": "Nancy Pelosi",
        "entity_id": "person:0000000000000002",
    }]

    # 3. Direct execute_catalog_sql with parameters (ss-s0de) + peer_catalogs
    direct = execute_catalog_sql(
        consumer_dir,
        expected_lock_sha256=consumer_lock,
        bindings={"members": "urn:test:c:ver:1", "identifiers": "urn:test:se:ver:v1"},
        sql="SELECT m.full_name, e.entity_id FROM members m JOIN identifiers e ON m.bioguide_id = e.source_identifier WHERE e.source_system = $sys AND m.bioguide_id = $bio",
        parameters={"sys": "bioguide", "bio": "S000148"},
        adapter=adapter,
        scratch=scratch,
        permitted_roots=[tmp_path],
        peer_catalogs={"spicyentities": peer_dir},
    )
    assert direct["status"] == "succeeded", direct
    assert direct["rows"] == [{"full_name": "Chuck Schumer", "entity_id": "person:0000000000000001"}]
