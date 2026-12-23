"""Unit tests for publish-time content-addressed ontology slices and Python MCP ontology."""

from hashlib import sha256
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.catalog_access import CatalogError
from ddk.catalog_mcp import CatalogMcpServer
from ddk.federation import build_federation
from ddk.federation_ontology import (
    INDEX_SCHEMA_VERSION,
    MAX_SLICE_BYTES,
    SLICE_SCHEMA_VERSION,
    build_cross_stack_ontology,
    build_ontology_slices,
)
from ddk.platform import LocalFilesystemStorageAdapter
from ddk.publication import (
    ExternalParquetObjectSpec,
    ExternalTableSpec,
    RemoteDestination,
    build_external_generation_bundle,
)

BASE = "https://data.example.org/"


def _sample_catalogs():
    lock_a = "a" * 64
    lock_b = "b" * 64
    cat_sha_a = "1" * 64
    cat_sha_b = "2" * 64
    catalogs = {
        "alpha": {
            "id": "urn:test:catalog:alpha",
            "audience": "public",
            "datasets": [
                {
                    "id": "urn:ds:alpha:source-docs",
                    "alias": "source/docs",
                    "title": "source_docs",
                    "role": "source_record",
                },
                {
                    "id": "urn:ds:alpha:long-title",
                    "alias": "member_summary",
                    "title": "Member Summary: " + ("x" * 90),
                    "tags": ["layer:linked"],
                },
            ],
            "recipes": [],
            "productions": [],
            "imports": {},
            "concepts": [
                {
                    "concept": "urn:test:concept:shared",
                    "definition": "Shared ID",
                    "conceptKind": "identifier",
                    "description": "Shared identifier across stacks.",
                    "iriTemplate": "https://example.org/id/{value}",
                    "exactMatch": ["https://www.wikidata.org/wiki/Property:P1"],
                    "closeMatch": ["https://example.org/close"],
                    "canonicalUrls": ["https://example.org/spec"],
                    "fields": [
                        {"dataset": "source/docs", "path": [{"field": "shared_id"}]},
                        {"dataset": "source/docs", "path": [{"field": "hidden_id"}]},
                    ],
                },
                {
                    "concept": "urn:test:concept:ghost",
                    "definition": "Ghost",
                    "conceptKind": "attribute",
                    "fields": [{"dataset": "source/docs", "path": [{"field": "hidden_id"}]}],
                },
            ],
            "extensions": {
                "urn:ddk:catalog:assembly": {
                    "disclosedDefinitionPaths": {
                        "source/docs": [[{"field": "shared_id"}]],
                        "member_summary": [[{"field": "member_id"}]],
                    }
                }
            },
        },
        "beta": {
            "id": "urn:test:catalog:beta",
            "audience": "public",
            "datasets": [
                {
                    "id": "urn:ds:beta:filings",
                    "alias": "filings",
                    "title": "Filings",
                    "role": "application",
                },
            ],
            "recipes": [],
            "productions": [],
            "imports": {
                "a": {"id": "urn:test:catalog:alpha", "audience": "public", "lockSha256": lock_a},
                "stale": {"id": "urn:test:catalog:missing", "audience": "public", "lockSha256": "f" * 64},
            },
            "concepts": [
                {
                    "concept": "urn:test:concept:shared",
                    "definition": "Shared ID",
                    "conceptKind": "identifier",
                    "exactMatch": ["https://www.wikidata.org/wiki/Property:P2"],
                    "fields": [
                        {"dataset": "filings", "path": [{"field": "ref_id"}]},
                        {"catalog": "a", "dataset": "source/docs", "path": [{"field": "shared_id"}]},
                        {"catalog": "stale", "dataset": "gone", "path": [{"field": "k"}]},
                    ],
                },
                {
                    "concept": "urn:test:concept:beta-only",
                    "definition": "Beta attribute",
                    "conceptKind": "attribute",
                    "fields": [{"dataset": "filings", "path": [{"field": "note"}]}],
                },
            ],
            "extensions": {
                "urn:ddk:catalog:assembly": {
                    "disclosedDefinitionPaths": {
                        "filings": [[{"field": "ref_id"}], [{"field": "note"}]],
                    }
                }
            },
        },
    }
    members = {
        "alpha": {"id": "urn:test:catalog:alpha", "title": "Alpha", "lockSha256": lock_a, "catalogSha256": cat_sha_a},
        "beta": {"id": "urn:test:catalog:beta", "title": "Beta", "lockSha256": lock_b, "catalogSha256": cat_sha_b},
    }
    graph = {
        "nodes": [
            {"catalogId": "alpha", "alias": "source/docs"},
            {"catalogId": "beta", "alias": "filings"},
        ],
        "edges": [
            {
                "id": "urn:link:shared",
                "origin": "derived",
                "concept": "urn:test:concept:shared",
                "nulls": "skip",
                "source": {"node": 0, "fields": ["shared_id"]},
                "target": {"node": 1, "fields": ["ref_id"]},
            }
        ],
    }
    return catalogs, members, graph


def test_ontology_parity_disclosed_paths_layers_imports_and_viewer_links():
    catalogs, members, graph = _sample_catalogs()
    ont = build_cross_stack_ontology(catalogs, members, graph)

    assert ont["summary"] == {
        "catalogCount": 2,
        "totalConcepts": 2,
        "sharedConceptCount": 1,
        "occurrenceCount": 4,
        "importCount": 2,
    }
    assert [c["concept"] for c in ont["concepts"]] == [
        "urn:test:concept:shared",
        "urn:test:concept:beta-only",
    ]

    shared = ont["concepts"][0]
    assert shared["sharedAcrossCatalogs"] is True
    assert shared["exactMatch"] == [
        "https://www.wikidata.org/wiki/Property:P1",
        "https://www.wikidata.org/wiki/Property:P2",
    ]
    assert shared["closeMatch"] == ["https://example.org/close"]
    assert shared["canonicalUrls"] == ["https://example.org/spec"]
    assert shared["iriTemplate"] == "https://example.org/id/{value}"
    assert len(shared["occurrences"]) == 3
    by_cat = {o["catalogId"]: o for o in shared["occurrences"]}
    assert by_cat["alpha"]["layer"] == "source"
    assert by_cat["alpha"]["datasetTitle"] == "Source docs"
    assert by_cat["alpha"]["resolved"] is True
    assert "layer" not in by_cat["beta"]  # its role is `application`, but nobody stated a layer
    assert by_cat["urn:test:catalog:missing"]["resolved"] is False
    assert "datasetId" not in by_cat["urn:test:catalog:missing"]

    assert ont["viewerLinks"] == [{
        "id": "urn:link:shared",
        "origin": "derived",
        "concept": "urn:test:concept:shared",
        "source": {
            "catalogId": "alpha",
            "catalogSha256": "1" * 64,
            "dataset": "source/docs",
            "title": "Source docs",
            "fields": ["shared_id"],
        },
        "target": {
            "catalogId": "beta",
            "catalogSha256": "2" * 64,
            "dataset": "filings",
            "title": "Filings",
            "fields": ["ref_id"],
        },
    }]

    imports_by_alias = {i["peerAlias"]: i for i in ont["imports"]}
    assert imports_by_alias["a"]["resolved"] is True
    assert imports_by_alias["a"]["toCatalogId"] == "alpha"
    assert imports_by_alias["a"]["catalogSha256"] == "1" * 64
    assert imports_by_alias["stale"]["resolved"] is False
    assert "catalogSha256" not in imports_by_alias["stale"]


def test_ontology_slicing_bounds_isolation_registration_ids_and_no_catalog_slices():
    catalogs, members, graph = _sample_catalogs()
    for i in range(20):
        col = f"col_{i:02d}"
        catalogs["alpha"]["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]["source/docs"].append(
            [{"field": col}]
        )
        catalogs["alpha"]["concepts"].append({
            "concept": f"urn:test:concept:item-{i:02d}",
            "definition": f"Item {i:02d}",
            "description": "D" * 300,
            "conceptKind": "attribute",
            "fields": [{"dataset": "source/docs", "path": [{"field": col}]}],
        })
    catalogs["alpha"]["extensions"]["urn:ddk:catalog:assembly"]["disclosedDefinitionPaths"]["source/docs"].append(
        [{"field": "huge_col"}]
    )
    catalogs["alpha"]["concepts"].append({
        "concept": "urn:test:concept:giant",
        "definition": "Giant concept",
        "description": "G" * 5000,
        "conceptKind": "attribute",
        "fields": [{"dataset": "source/docs", "path": [{"field": "huge_col"}]}],
    })

    def run_once():
        files = {}

        def asset(name, data):
            digest = sha256(data).hexdigest()
            path = f"objects/{digest}/{name}"
            files[path] = data
            return {"url": BASE + path, "sha256": digest, "size": len(data)}

        ref = build_ontology_slices(catalogs, members, graph, asset, target_bytes=2048)
        return ref, files

    ref1, files1 = run_once()
    ref2, files2 = run_once()
    assert ref1 == ref2
    assert files1 == files2

    # P1-4: No unused per-catalog slices are emitted!
    assert not any("ontology-catalog-" in k for k in files1)

    idx_path = ref1["url"].removeprefix(BASE)
    idx = json.loads(files1[idx_path])
    assert idx["schema_version"] == INDEX_SCHEMA_VERSION
    assert all("slices" not in cat for cat in idx["catalogs"])
    assert len(idx["shards"]) >= 4

    # P1-6: registrationIds carries resolved registration IDs only (excluding unresolved stale peer).
    shared_idx = next(c for c in idx["concepts"] if c["concept"] == "urn:test:concept:shared")
    assert shared_idx["registrationIds"] == ["alpha", "beta"]
    assert shared_idx["occurrenceCount"] == 3

    seen_concepts = []
    for shard_id, sref in idx["shards"].items():
        raw = files1[sref["url"].removeprefix(BASE)]
        assert sha256(raw).hexdigest() == sref["sha256"]
        assert len(raw) == sref["size"]
        shard = json.loads(raw)
        assert shard["schema_version"] == SLICE_SCHEMA_VERSION
        assert shard["kind"] == "concepts"
        if len(shard["concepts"]) > 1:
            assert len(raw) <= 2048 <= MAX_SLICE_BYTES
        else:
            assert shard["concepts"][0]["concept"] == "urn:test:concept:giant" or len(raw) <= 2048
        for c in shard["concepts"]:
            seen_concepts.append(c["concept"])
    assert seen_concepts == [c["concept"] for c in idx["concepts"]]
    assert len(seen_concepts) == len(set(seen_concepts))


def test_build_federation_and_python_mcp_catalog_ontology_view_and_concepts(tmp_path):
    store = LocalFilesystemStorageAdapter(tmp_path / "store")
    peers = {}
    members = {}
    for name in ("a", "b"):
        peers[name] = tmp_path / name
        raw = pa.BufferOutputStream()
        pq.write_table(pa.table({"code": ["X"], "note": ["Y"]}), raw)
        data = raw.getvalue().to_pybytes()
        key = f"{name}/data.parquet"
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
                    {"name": "code", "logicalType": "string", "physicalType": "string", "required": True},
                    {"name": "note", "logicalType": "string", "physicalType": "string", "required": True},
                ],
            }],
        }
        bundle = build_external_generation_bundle(
            tables=[ExternalTableSpec(
                table_name=name,
                contract=contract,
                members=(ExternalParquetObjectSpec(table_name=name, remote_key=key, sha256=sha256(data).hexdigest(), size=len(data), rows=1),),
            )],
            destination=RemoteDestination(
                owned_prefix="s3://bucket/" + name,
                release_prefix=name + "/releases",
                pointer_key=name + "/current.json",
                properties={"public_base_url": BASE.rstrip("/")},
            ),
            catalog_id="urn:test:catalog:" + name,
            output_dir=peers[name],
            storage=store,
        )
        cat_path = peers[name] / "catalog.ddk.json"
        cat_doc = json.loads(cat_path.read_bytes())
        cat_doc["concepts"] = [
            {
                "concept": "urn:test:concept:code",
                "definition": "code",
                "conceptKind": "identifier",
                "exactMatch": ["https://example.org/ext/code"],
                "fields": [{"dataset": name, "path": [{"field": "code"}]}],
            },
            {
                "concept": "urn:test:concept:note",
                "definition": "note",
                "conceptKind": "attribute",
                "fields": [{"dataset": name, "path": [{"field": "note"}]}],
            },
        ]
        cat_bytes = (json.dumps(cat_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        cat_path.write_bytes(cat_bytes)
        cat_sha = sha256(cat_bytes).hexdigest()
        lock_path = peers[name] / "catalog.lock.json"
        lock_doc = json.loads(lock_path.read_bytes())
        for row in lock_doc["extensions"]["urn:ddk:catalog:output-set"]:
            if row["path"] == "catalog.ddk.json":
                row["sha256"] = cat_sha
        lock_bytes = (json.dumps(lock_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        lock_path.write_bytes(lock_bytes)
        lock_sha = sha256(lock_bytes).hexdigest()
        manifest = json.loads(bundle.plan.manifest_bytes)
        cat_item = next(i for i in manifest["catalog_artifacts"] if i["name"] == "catalog.ddk.json")
        members[name] = {
            "id": "urn:test:catalog:" + name,
            "title": name.upper(),
            "url": BASE + cat_item["remote_key"],
            "lockSha256": lock_sha,
            "current": BASE + name + "/current.json",
        }

    profile = {"id": BASE + "federation/", "title": "Ont Fed", "catalogs": members}
    files = build_federation(profile, peers)
    ptr = json.loads(files["current.json"])
    fed = json.loads(files[ptr["federation"]["url"].removeprefix(profile["id"])])
    ont_ref = fed["ontology"]
    ont_path = ont_ref["url"].removeprefix(profile["id"])
    assert ont_path == f"objects/{ont_ref['sha256']}/ontology-index.json"
    assert sha256(files[ont_path]).hexdigest() == ont_ref["sha256"]
    assert len(files[ont_path]) == ont_ref["size"]
    assert not any("ontology-catalog-" in k for k in files)
    ont_idx = json.loads(files[ont_path])
    assert ont_idx["summary"] == {
        "catalogCount": 2,
        "totalConcepts": 2,
        "sharedConceptCount": 2,
        "occurrenceCount": 4,
        "importCount": 0,
    }

    # P1-9: Python MCP catalog_ontology supports view='index' and concepts=[...] (including exactMatch).
    mcp_server = CatalogMcpServer(
        peers["a"],
        expected_lock_sha256=members["a"]["lockSha256"],
        audience="public",
    )
    idx_out = mcp_server.call_tool("catalog_ontology", {"view": "index"})
    assert idx_out["sliced"] is True
    assert idx_out["summary"]["occurrenceCount"] == 2
    assert all(c["occurrences"] == [] and c["occurrenceCount"] == 1 for c in idx_out["concepts"])

    exact_out = mcp_server.call_tool("catalog_ontology", {"concepts": ["https://example.org/ext/code"]})
    assert [c["concept"] for c in exact_out["concepts"]] == ["urn:test:concept:code"]
    assert len(exact_out["concepts"][0]["occurrences"]) == 1

    with pytest.raises(CatalogError, match="view"):
        mcp_server.call_tool("catalog_ontology", {"view": "full"})
    with pytest.raises(CatalogError, match="concepts"):
        mcp_server.call_tool("catalog_ontology", {"concepts": []})
    with pytest.raises(CatalogError, match="2048"):
        mcp_server.call_tool("catalog_ontology", {"concept": "x" * 2049})


def test_ontology_rejects_invalid_target_bytes_bool_and_unsafe_reg():
    catalogs, members, graph = _sample_catalogs()
    for bad in (0, True, False, MAX_SLICE_BYTES + 1):
        with pytest.raises(ValueError, match="target_bytes"):
            build_ontology_slices(catalogs, members, graph, lambda n, d: {}, target_bytes=bad)

    bad_catalogs = {"../escape": catalogs["alpha"]}
    bad_members = {"../escape": members["alpha"]}
    with pytest.raises(ValueError, match="Unsafe catalog registration"):
        build_ontology_slices(bad_catalogs, bad_members, {"nodes": [], "edges": []}, lambda n, d: {})
