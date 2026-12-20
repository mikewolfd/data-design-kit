"""Tests for official Python `mcp` SDK integration, dataset alias auto-resolution, recipes, and row actions."""

from __future__ import annotations

import asyncio
from hashlib import sha256
import json
import os
from pathlib import Path

import mcp
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk.adapters.docspec import DocSpecAdapter
from ddk.catalog import build_catalog
from ddk.catalog_mcp import CatalogMcpServer, create_mcp_server
from ddk.docspec_recipe_gate import DEFAULT_DOCSPEC_GATE_LIMITS


def _write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


@pytest.fixture
def adapter(tmp_path):
    binary = os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN")
    assert binary, "DDK_DOCSPEC_BINARY is required for MCP tests"
    return DocSpecAdapter(binary, DEFAULT_DOCSPEC_GATE_LIMITS, evidence_dir=tmp_path / "native", timeout=30)


@pytest.fixture
def layered_mcp_catalog(tmp_path, adapter):
    # Build a layered catalog with dataset alias `source/bills` and `source/votes`,
    # TWO versions of `source/bills` (old v1 and active selected release v2),
    # a prepared recipe, and a discriminated `when` relationship.
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    bills_v1 = data_dir / "bills_v1.parquet"
    bills_v2 = data_dir / "bills_v2.parquet"
    votes_v2 = data_dir / "votes_v2.parquet"

    pq.write_table(pa.table({
        "congress": [118],
        "bill_number": [1],
        "title": ["Old Congress Bill"],
    }), bills_v1)
    pq.write_table(pa.table({
        "congress": [119, 119],
        "bill_number": [1, 2],
        "title": ["Tax Relief Act", "Clean Grid Act"],
    }), bills_v2)
    pq.write_table(pa.table({
        "vote_id": [101, 102, 103],
        "subject_kind": ["bill", "bill", "nomination"],
        "congress": [119, 119, 119],
        "target_number": [1, 2, 1],
    }), votes_v2)

    src_dir = tmp_path / "source"
    src_dir.mkdir()
    _write_json(src_dir / "bills.odcs.json", {
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract:bills",
        "version": "1.0.0", "status": "active",
        "schema": [{"name": "bills", "logicalType": "object", "properties": [
            {"name": "congress", "logicalType": "integer", "primaryKey": True, "primaryKeyPosition": 1},
            {"name": "bill_number", "logicalType": "integer", "primaryKey": True, "primaryKeyPosition": 2},
            {"name": "title", "logicalType": "string"},
        ]}],
    })
    _write_json(src_dir / "votes.odcs.json", {
        "apiVersion": "v3.2.0", "kind": "DataContract", "id": "urn:test:contract:votes",
        "version": "1.0.0", "status": "active",
        "schema": [{"name": "votes", "logicalType": "object", "properties": [
            {"name": "vote_id", "logicalType": "integer", "primaryKey": True, "primaryKeyPosition": 1},
            {"name": "subject_kind", "logicalType": "string"},
            {"name": "congress", "logicalType": "integer"},
            {"name": "target_number", "logicalType": "integer"},
        ]}],
    })
    _write_json(src_dir / "product.odps.json", {
        "apiVersion": "v1.1.0", "kind": "DataProduct", "id": "urn:test:product:source",
        "version": "1.0.0", "name": "Source Legislative", "status": "active",
        "outputPorts": [
            {"name": "bills", "version": "1.0.0", "contractId": "urn:test:contract:bills"},
            {"name": "votes", "version": "1.0.0", "contractId": "urn:test:contract:votes"},
        ],
    })
    (src_dir / "bill-votes.sql").write_text(
        "SELECT v.vote_id, b.title "
        "FROM votes v JOIN bills b ON v.congress = b.congress AND v.target_number = b.bill_number "
        "WHERE v.subject_kind = 'bill' ORDER BY v.vote_id\n",
        encoding="utf-8",
    )
    _write_json(src_dir / "project.ddk.json", {
        "specVersion": "0.1", "kind": "project", "id": "urn:test:project:source", "version": "1.0.0",
        "artifacts": {
            "bills": {"kind": "dataset", "path": "bills.odcs.json", "object": "bills", "catalogId": "urn:test:dataset:bills"},
            "votes": {"kind": "dataset", "path": "votes.odcs.json", "object": "votes", "catalogId": "urn:test:dataset:votes"},
            "product": {"kind": "product", "path": "product.odps.json"},
        },
        "imports": {},
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {
            "id": "urn:test:catalog:source",
            "ports": [
                {"product": "product", "direction": "output", "port": "bills", "version": "1.0.0", "dataset": "bills"},
                {"product": "product", "direction": "output", "port": "votes", "version": "1.0.0", "dataset": "votes"},
            ],
            "relationships": [{
                "id": "urn:test:rel:vote-to-bill",
                "source": {
                    "dataset": "votes",
                    "paths": [[{"field": "congress"}], [{"field": "target_number"}]],
                    "when": {"field": "subject_kind", "equals": "bill"},
                },
                "target": {
                    "dataset": "bills",
                    "paths": [[{"field": "congress"}], [{"field": "bill_number"}]],
                },
                "match": "equal",
                "cardinality": "many_to_one",
                "scope": "version_pair",
                "resolution": "unresolved_allowed",
                "nulls": "skip",
                "meaning": "Roll-call vote on a bill.",
            }],
            "recipes": [{
                "id": "urn:test:recipe:bill-votes",
                "sql": "bill-votes.sql",
                "dialect": "datafusion",
                "inputs": {"bills": "bills", "votes": "votes"},
                "relationships": ["urn:test:rel:vote-to-bill"],
                "resultGrain": "One row per bill roll-call vote.",
                "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
            }],
        },
    })
    _write_json(tmp_path / "project.ddk.json", {
        "specVersion": "0.1", "kind": "project", "id": "urn:test:project:root", "version": "1.0.0",
        "artifacts": {},
        "imports": {"source": {"path": "source/project.ddk.json"}},
        "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
        "catalog": {"id": "urn:test:catalog:root"},
    })

    rec = {"uri": (tmp_path / "metadata.json").as_uri()}
    _write_json(tmp_path / "metadata.json", {
        "versions": [
            {
                "id": "urn:test:version:bills-v1", "dataset": "source/bills",
                "reference": {"scheme": "urn:ddk:version:local-file-sha256", "authority": "urn:test:owner",
                              "value": {"location": bills_v1.as_uri(), "sha256": sha256(bills_v1.read_bytes()).hexdigest()}},
                "retention": "present", "scope": "v1", "record": rec, "sources": [],
            },
            {
                "id": "urn:test:version:bills-v2", "dataset": "source/bills",
                "reference": {"scheme": "urn:ddk:version:local-file-sha256", "authority": "urn:test:owner",
                              "value": {"location": bills_v2.as_uri(), "sha256": sha256(bills_v2.read_bytes()).hexdigest()}},
                "retention": "present", "scope": "v2", "record": rec, "sources": [],
            },
            {
                "id": "urn:test:version:votes-v2", "dataset": "source/votes",
                "reference": {"scheme": "urn:ddk:version:local-file-sha256", "authority": "urn:test:owner",
                              "value": {"location": votes_v2.as_uri(), "sha256": sha256(votes_v2.read_bytes()).hexdigest()}},
                "retention": "present", "scope": "v2", "record": rec, "sources": [],
            },
        ],
        "representations": [
            {
                "id": "urn:test:rep:bills-v1", "version": "urn:test:version:bills-v1",
                "kind": "file", "availability": "available", "location": bills_v1.as_uri(),
                "mediaType": "application/vnd.apache.parquet", "byteSize": bills_v1.stat().st_size, "rowCount": 1, "record": rec,
            },
            {
                "id": "urn:test:rep:bills-v2", "version": "urn:test:version:bills-v2",
                "kind": "file", "availability": "available", "location": bills_v2.as_uri(),
                "mediaType": "application/vnd.apache.parquet", "byteSize": bills_v2.stat().st_size, "rowCount": 2, "record": rec,
            },
            {
                "id": "urn:test:rep:votes-v2", "version": "urn:test:version:votes-v2",
                "kind": "file", "availability": "available", "location": votes_v2.as_uri(),
                "mediaType": "application/vnd.apache.parquet", "byteSize": votes_v2.stat().st_size, "rowCount": 3, "record": rec,
            },
        ],
        "releases": [
            {
                "id": "urn:test:release:r1",
                "reference": {"scheme": "urn:test:scheme:release", "authority": "urn:test:publisher", "value": "r1"},
                "members": ["urn:test:version:bills-v1"],
                "membership": "complete",
                "record": rec,
            },
            {
                "id": "urn:test:release:r2",
                "reference": {"scheme": "urn:test:scheme:release", "authority": "urn:test:publisher", "value": "r2"},
                "members": ["urn:test:version:bills-v2", "urn:test:version:votes-v2"],
                "membership": "complete",
                "record": rec,
            },
        ],
        "selections": [
            {
                "authority": "urn:test:publisher",
                "purpose": "production",
                "release": "urn:test:release:r2",
                "observedAt": "2026-11-22T12:00:00Z",
                "record": rec,
            },
        ],
    })
    cat_dir = tmp_path / "catalog"
    report = build_catalog(
        tmp_path / "project.ddk.json",
        metadata=tmp_path / "metadata.json",
        metadata_adapter="local",
        output=cat_dir,
    )
    assert report["decision"] == "passed", report
    return {
        "directory": cat_dir,
        "expected_lock_sha256": sha256((cat_dir / "catalog.lock.json").read_bytes()).hexdigest(),
        "permitted_roots": (tmp_path,),
        "scratch": tmp_path / "scratch",
        "adapter": adapter,
    }


def test_official_mcp_sdk_server_aliases_recipes_and_row_actions(layered_mcp_catalog):
    sdk_server = create_mcp_server(
        layered_mcp_catalog["directory"],
        permitted_roots=layered_mcp_catalog["permitted_roots"],
        adapter=layered_mcp_catalog["adapter"],
        scratch=layered_mcp_catalog["scratch"],
    )

    async def _exercise():
        async with mcp.Client(sdk_server) as client:
            tools_res = await client.list_tools()
            names = [t.name for t in tools_res.tools]
            assert names == ["catalog_browse", "catalog_read", "catalog_query", "catalog_row_action", "catalog_ontology"]

            ont_res = await client.call_tool("catalog_ontology", {})
            assert ont_res.structured_content["status"] == "ok"
            assert ont_res.structured_content["summary"]["catalogCount"] == 1

            # 1. Human-friendly dataset alias `dataset="source/bills"` auto-resolves active release r2 (v2)!
            read_res = await client.call_tool("catalog_read", {
                "dataset": "source/bills",
                "sort": [{"column": "bill_number", "direction": "asc"}],
            })
            sc = read_res.structured_content
            assert sc["consumed"]["versionId"] == "urn:test:version:bills-v2"
            assert [r["title"] for r in sc["exactRows"]] == ["Tax Relief Act", "Clean Grid Act"]

            # 2. Prepared recipe execution without explicit version bindings auto-resolves active release!
            recipe_res = await client.call_tool("catalog_query", {
                "recipe": "bill-votes",
            })
            rsc = recipe_res.structured_content
            assert rsc["status"] == "succeeded"
            assert [r["title"] for r in rsc["exactRows"]] == ["Tax Relief Act", "Clean Grid Act"]

            # 3. Ad-hoc SQL using dataset alias in `bindings`
            sql_res = await client.call_tool("catalog_query", {
                "sql": "SELECT title FROM bills WHERE bill_number = 2",
                "bindings": {"bills": "source/bills"},
            })
            assert sql_res.structured_content["exactRows"] == [{"title": "Clean Grid Act"}]

            # 4. catalog_row_action: inspect_row by composite key + refusal when missing half of composite key
            inspect_ok = await client.call_tool("catalog_row_action", {
                "dataset": "source/bills",
                "row": {"congress": 119, "bill_number": 1},
            })
            assert inspect_ok.structured_content["actionStatus"] == "singular"
            assert inspect_ok.structured_content["exactRows"][0]["title"] == "Tax Relief Act"

            with pytest.raises(mcp.MCPError) as exc_info:
                await client.call_tool("catalog_row_action", {
                    "dataset": "source/bills",
                    "row": {"congress": 119},  # missing bill_number!
                })
            assert exc_info.value.error.data["ddkCode"] == "ACTION-COMPOSITE-SCOPE-MISSING"

            # 5. catalog_row_action: follow_relationship honors `when` discriminator!
            follow_hit = await client.call_tool("catalog_row_action", {
                "relationshipId": "urn:test:rel:vote-to-bill",
                "row": {"vote_id": 101, "subject_kind": "bill", "congress": 119, "target_number": 1},
            })
            assert follow_hit.structured_content["actionStatus"] == "singular"
            assert follow_hit.structured_content["exactRows"][0]["title"] == "Tax Relief Act"

            # Nomination vote (subject_kind="nomination") with target_number=1 does NOT match bill 1!
            follow_miss = await client.call_tool("catalog_row_action", {
                "relationshipId": "urn:test:rel:vote-to-bill",
                "row": {"vote_id": 103, "subject_kind": "nomination", "congress": 119, "target_number": 1},
            })
            assert follow_miss.structured_content["actionStatus"] == "missing"
            assert follow_miss.structured_content["exactRows"] == []

    asyncio.run(_exercise())


def test_backwards_compatible_catalog_mcp_server_json_rpc(layered_mcp_catalog):
    srv = CatalogMcpServer(
        layered_mcp_catalog["directory"],
        expected_lock_sha256=layered_mcp_catalog["expected_lock_sha256"],
        permitted_roots=layered_mcp_catalog["permitted_roots"],
        adapter=layered_mcp_catalog["adapter"],
        scratch=layered_mcp_catalog["scratch"],
    )
    resp = srv.handle_rpc({
        "jsonrpc": "2.0",
        "id": 10,
        "method": "tools/call",
        "params": {
            "name": "catalog_read",
            "arguments": {"dataset": "source/bills", "filters": [{"column": "bill_number", "op": "eq", "value": 1}]},
        },
    })
    assert resp["result"]["structuredContent"]["exactRows"][0]["title"] == "Tax Relief Act"

    # Dict-form pointLookup and object-form catalog_row_action work identically under shared schema
    pt_resp = srv.handle_rpc({
        "jsonrpc": "2.0",
        "id": 11,
        "method": "tools/call",
        "params": {
            "name": "catalog_read",
            "arguments": {"dataset": "source/bills", "pointLookup": {"congress": 119, "bill_number": 2}},
        },
    })
    assert pt_resp["result"]["structuredContent"]["exactRows"][0]["title"] == "Clean Grid Act"

    obj_act = srv.handle_rpc({
        "jsonrpc": "2.0",
        "id": 12,
        "method": "tools/call",
        "params": {
            "name": "catalog_row_action",
            "arguments": {
                "dataset": "source/bills",
                "action": {"kind": "inspect_row"},
                "row": {"congress": 119, "bill_number": 1},
            },
        },
    })
    assert obj_act["result"]["structuredContent"]["actionStatus"] == "singular"
    assert obj_act["result"]["structuredContent"]["exactRows"][0]["title"] == "Tax Relief Act"


@pytest.mark.parametrize("selection", [
    {"direction": "reverse"}, {"targetCatalogId": "peer"}, {"targetCatalogSha256": "a" * 64},
])
def test_single_catalog_reader_never_ignores_viewer_link_selection(tmp_path, selection):
    from ddk.catalog_access import CatalogError

    server = CatalogMcpServer(tmp_path, expected_lock_sha256="b" * 64)
    with pytest.raises(CatalogError, match="multi-catalog viewer"):
        server.call_tool("catalog_row_action", {
            "action": "follow_relationship", "relationshipId": "item", **selection,
        })


def test_mcp_tools_schema_file_and_ddk_mcp_cli_parser(tmp_path):
    from ddk.catalog_mcp import MCP_TOOLS, SEARCH_MCP_TOOLS
    from ddk.cli import _parser

    schema_file = Path(__file__).resolve().parents[2] / "src" / "ddk" / "schemas" / "mcp-tools.schema.json"
    assert schema_file.is_file()
    raw = json.loads(schema_file.read_text(encoding="utf-8"))
    assert tuple(raw["core"]) == MCP_TOOLS
    assert tuple(raw["search"]) == SEARCH_MCP_TOOLS

    args = _parser().parse_args(["mcp", str(tmp_path), "--audience", "public", "--jsonl"])
    assert args.command == "mcp"
    assert args.catalog_dir == str(tmp_path)
    assert args.audience == "public"
    assert args.jsonl is True


def test_python_mcp_ontology_paths_validation_and_catalog_id_mismatch(layered_mcp_catalog):
    """Python MCP catalog_ontology returns structured paths, validates args, and rejects mismatched catalogId."""
    from ddk.catalog_access import CatalogError

    srv = CatalogMcpServer(
        layered_mcp_catalog["directory"],
        expected_lock_sha256=layered_mcp_catalog["expected_lock_sha256"],
        permitted_roots=layered_mcp_catalog["permitted_roots"],
        adapter=layered_mcp_catalog["adapter"],
        scratch=layered_mcp_catalog["scratch"],
    )
    # Inject a concept with a dotted field name to verify unambiguous pathLabel formatting vs nested steps
    cat_path = Path(layered_mcp_catalog["directory"]) / "catalog.ddk.json"
    cat_doc = json.loads(cat_path.read_text(encoding="utf-8"))
    orig_bytes = cat_path.read_bytes()
    cat_doc["concepts"] = [
        {
            "concept": "urn:test:concept:dotted",
            "definition": "dotted-def",
            "conceptKind": "attribute",
            "fields": [
                {"dataset": "source/bills", "path": [{"field": "a.b"}]},
                {"dataset": "source/bills", "path": [{"field": "a"}, {"field": "b"}]},
            ],
        }
    ]
    cat_path.write_text(json.dumps(cat_doc), encoding="utf-8")
    lock_path = Path(layered_mcp_catalog["directory"]) / "catalog.lock.json"
    orig_lock = lock_path.read_bytes()
    lock_doc = json.loads(orig_lock.decode("utf-8"))
    import hashlib
    new_cat_sha = hashlib.sha256(cat_path.read_bytes()).hexdigest()
    for row in lock_doc["extensions"]["urn:ddk:catalog:output-set"]:
        if row["path"] == "catalog.ddk.json":
            row["sha256"] = new_cat_sha
    lock_path.write_text(json.dumps(lock_doc), encoding="utf-8")
    new_lock_sha = hashlib.sha256(lock_path.read_bytes()).hexdigest()
    srv.expected_lock_sha256 = new_lock_sha

    try:
        ont = srv.call_tool("catalog_ontology", {"kind": "attribute", "sharedOnly": False})
        occs = ont["concepts"][0]["occurrences"]
        assert occs[0]["fieldPath"] == '["a.b"]'
        assert occs[0]["path"] == [{"field": "a.b"}]
        assert occs[1]["fieldPath"] == '["a"]["b"]'
        assert occs[1]["path"] == [{"field": "a"}, {"field": "b"}]

        with pytest.raises(CatalogError, match="identifier"):
            srv.call_tool("catalog_ontology", {"kind": "bogus"})
        with pytest.raises(CatalogError, match="boolean"):
            srv.call_tool("catalog_ontology", {"sharedOnly": "yes"})

        class DummyEngine:
            def search(self, req, **_kw):
                return {"status": "succeeded"}

            def facets(self, req, **_kw):
                return {"status": "succeeded"}

        srv.search_engine = DummyEngine()
        assert srv.call_tool("catalog_search", {"catalogId": cat_doc["id"], "query": "tax"})["status"] == "succeeded"
        with pytest.raises(CatalogError) as exc_info:
            srv.call_tool("catalog_search", {"catalogId": "urn:wrong:catalog", "query": "tax"})
        assert exc_info.value.code == "CATALOG-NOT-FOUND"
    finally:
        cat_path.write_bytes(orig_bytes)
        lock_path.write_bytes(orig_lock)


def test_public_mcp_ontology_rechecks_path_grants_and_preserves_unresolved_peers(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from ddk.catalog_access import CatalogError

    srv = CatalogMcpServer(tmp_path, audience="public", expected_lock_sha256="b" * 64)
    cat = {
        "id": "urn:test:catalog",
        "audience": "public",
        "datasets": [{"id": "urn:test:docs", "alias": "docs"}],
        "imports": {"peer": {"id": "urn:test:peer", "audience": "public", "lockSha256": "a" * 64}},
        "extensions": {"urn:ddk:catalog:assembly": {
            "disclosedDefinitionPaths": {"docs": [[{"field": "open"}]]},
        }},
        "concepts": [
            {"concept": "urn:test:hidden", "fields": [
                {"dataset": "docs", "path": [{"field": "closed"}]},
            ]},
            {"concept": "urn:test:mixed", "fields": [
                {"dataset": "urn:test:docs", "path": [{"field": "open"}]},
                {"dataset": "docs", "path": [{"field": "closed"}]},
                {"catalog": "peer", "dataset": "docs", "path": [{"field": "peer-declared"}]},
            ]},
        ],
    }
    monkeypatch.setattr("ddk.catalog_mcp.load_catalog_artifacts", lambda *_args, **_kwargs: SimpleNamespace(catalog=cat))
    for field in ("concept", "catalogId", "kind", "sharedOnly"):
        with pytest.raises(CatalogError) as exc_info:
            srv.call_tool("catalog_ontology", {field: None})
        assert exc_info.value.code == "CATALOG-MCP-ARGUMENTS"

    result = srv.call_tool("catalog_ontology", {})
    assert [item["concept"] for item in result["concepts"]] == ["urn:test:mixed"]
    occurrences = result["concepts"][0]["occurrences"]
    assert [(entry["fieldPath"], entry["resolved"]) for entry in occurrences] == [
        ('["open"]', True), ('["peer-declared"]', False),
    ]
    assert occurrences[1]["lockSha256"] == "a" * 64
    assert result["catalogs"][0]["conceptCount"] == 1
    assert result["summary"]["occurrenceCount"] == 2


def test_mcp_ontology_budgets_both_serialized_result_forms(tmp_path):
    from round_four_fixture import ontology_catalog, write_catalog

    catalog = ontology_catalog(grant=True)
    catalog["concepts"][0]["description"] = "x" * (300 * 1024)
    catalog["concepts"].append({**catalog["concepts"][0], "concept": "urn:test:concept:other-heavy"})
    server = write_catalog(tmp_path, catalog)
    result = server.handle_rpc({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "catalog_ontology", "arguments": {}},
    })
    assert result["error"]["data"]["ddkCode"] == "CATALOG-MCP-RESULT-BUDGET"
    filtered = server.handle_rpc({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": "catalog_ontology", "arguments": {"concept": "no-matching-concept"}},
    })
    assert filtered["result"]["structuredContent"]["concepts"] == []



@pytest.mark.parametrize("definitions_only", [False, True])
def test_catalog_read_refuses_zero_grant_public_writer_output_before_parquet(tmp_path, monkeypatch, definitions_only):
    import pyarrow as pa
    import pyarrow.parquet as pq

    from ddk.catalog_access import CatalogError
    from round_four_fixture import ASSEMBLY, public_catalog, write_catalog

    parquet = tmp_path / "observations.parquet"
    pq.write_table(pa.table({"id": [1], "note": ["readable"]}), parquet)
    assert pq.read_table(parquet).num_rows == 1
    catalog = public_catalog(grant=False, parquet=parquet)
    assert "datasetDefinitions" not in catalog["extensions"][ASSEMBLY]
    assert "disclosedDefinitionPaths" not in catalog["extensions"][ASSEMBLY]
    if definitions_only:
        catalog["extensions"][ASSEMBLY]["datasetDefinitions"] = (
            public_catalog()["extensions"][ASSEMBLY]["datasetDefinitions"]
        )
    server = write_catalog(tmp_path / "bundle", catalog, permitted_roots=(tmp_path,))

    def unexpected_read(*args, **kwargs):
        pytest.fail("Zero-grant reads must stop before the Parquet reader.")

    monkeypatch.setattr("ddk.catalog_access._read_parquet_representation", unexpected_read)
    with pytest.raises(CatalogError) as error:
        server.call_tool("catalog_read", {"dataset": "observations"})
    assert error.value.code == "CATALOG-DISCLOSURE-WITHHELD"


def test_catalog_read_projects_only_disclosed_parquet_struct_children(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq

    from ddk.catalog_access import CatalogError
    from round_four_fixture import public_catalog, write_catalog

    parquet = tmp_path / "observations.parquet"
    pq.write_table(pa.Table.from_pylist([{"meta": {"public_note": "open", "secret_ssn": "secret"}}]), parquet)
    server = write_catalog(tmp_path / "bundle", public_catalog(grant_meta=True, parquet=parquet), permitted_roots=(tmp_path,))
    result = server.call_tool("catalog_read", {"dataset": "observations"})
    assert result["rows"] == result["exactRows"] == [{"meta": {"public_note": "open"}}]
    with pytest.raises(CatalogError) as error:
        server.call_tool("catalog_read", {"dataset": "observations", "sort": [{"column": "meta"}]})
    assert error.value.code == "CATALOG-DISCLOSURE-WITHHELD"


def test_catalog_read_discloses_exact_temporal_values_and_requires_each_for_array_elements(tmp_path):
    from datetime import date, datetime

    import pyarrow as pa
    import pyarrow.parquet as pq

    from ddk.catalog_access import CatalogError
    from round_four_fixture import ASSEMBLY, public_catalog, write_catalog

    day = date(1970, 1, 3)
    instant = datetime(1970, 1, 1, 0, 0, 1, 234)
    row = {
        "date": day, "ts": instant, "dates": [day], "timestamps": [instant],
        "scalars": ["secret"], "objects": [{"private": "secret"}], "arrays": [["secret"]],
        "annotation": '{"private":"secret"}',
    }
    parquet = tmp_path / "observations.parquet"
    table = pa.Table.from_pylist([row])
    table = table.set_column(table.schema.get_field_index("annotation"), "annotation",
                             pa.array([row["annotation"]], type=pa.json_()))
    pq.write_table(table, parquet)
    catalog = public_catalog(grant_meta=True, parquet=parquet)
    assembly = catalog["extensions"][ASSEMBLY]
    assembly["datasetDefinitions"]["observations"]["properties"] = [{"name": field} for field in row]
    assembly["disclosedDefinitionPaths"]["observations"] = (
        [[{"field": field}] for field in row]
        + [[{"field": field}, {"each": True}] for field in ("dates", "timestamps")]
    )
    server = write_catalog(tmp_path / "bundle", catalog, permitted_roots=(tmp_path,))
    result = server.call_tool("catalog_read", {"dataset": "observations"})
    exact_day = {"type": "date", "days": {"$number": "2"}}
    exact_ts = {"type": "timestamp", "unit": "us", "value": {"$number": "1000234"}}
    assert result["exactRows"] == [{
        "date": exact_day, "ts": exact_ts, "dates": [exact_day], "timestamps": [exact_ts],
        "scalars": [], "objects": [], "arrays": [],
    }]
    for predicate in (
        {"filters": [{"column": "scalars", "op": "eq", "value": "secret"}]},
        {"sort": [{"column": "scalars"}]},
        {"filters": [{"column": "annotation", "op": "eq", "value": row["annotation"]}]},
    ):
        with pytest.raises(CatalogError) as error:
            server.call_tool("catalog_read", {"dataset": "observations", **predicate})
        assert error.value.code == "CATALOG-DISCLOSURE-WITHHELD"
    with pytest.raises(CatalogError) as error:
        server.call_tool("catalog_read", {
            "dataset": "observations", "filters": [{"column": "dates", "op": "eq", "value": ["1970-01-03"]}],
        })
    assert error.value.code == "CATALOG-INVALID-FILTER"


def test_a_followed_link_pages_to_its_last_match_and_its_cursor_fits_no_other(tmp_path):
    from ddk.catalog_access import CatalogError
    from round_four_fixture import ASSEMBLY, public_catalog, write_catalog

    parquet = tmp_path / "observations.parquet"
    keys = ["k" if i % 2 else "other" for i in range(202)]
    pq.write_table(pa.table({"key": keys, "row": [str(i) for i in range(202)]}), parquet, row_group_size=40)
    catalog = public_catalog(parquet=parquet)
    assembly = catalog["extensions"][ASSEMBLY]
    assembly["datasetDefinitions"]["observations"]["properties"] = [
        {"name": name, "logicalType": "string"} for name in ("key", "row")
    ]
    assembly["disclosedDefinitionPaths"]["observations"] = [[{"field": "key"}], [{"field": "row"}]]
    end = {"dataset": "observations", "paths": [[{"field": "key"}]]}
    catalog["relationships"] = [{
        "id": iri, "source": end, "target": end, "match": "equal", "cardinality": "unknown", "scope": "same_release",
        "resolution": "unresolved_allowed", "nulls": "skip", "meaning": "Same key",
    } for iri in ("urn:test:rel:one", "urn:test:rel:two")]
    server = write_catalog(tmp_path / "bundle", catalog, permitted_roots=(tmp_path,))

    def follow(iri="urn:test:rel:one", key="k", **more):
        return server.call_tool("catalog_row_action", {
            "action": "follow_relationship", "relationshipId": iri, "row": {"key": key}, **more,
        })

    pages = [follow()]
    while pages[-1]["nextCursor"]:
        pages.append(follow(cursor=pages[-1]["nextCursor"]))
    assert [page["returned"] for page in pages] == [25, 25, 25, 25, 1]
    assert {page["actionStatus"] for page in pages} == {"multiple"}
    # A count of the rows read so far is not a total.
    assert [page.get("total") for page in pages] == [None, None, None, None, 101]
    assert [row["row"] for page in pages for row in page["rows"]] == [str(i) for i in range(202) if i % 2]
    for other in ({"iri": "urn:test:rel:two"}, {"key": "other"}):
        with pytest.raises(CatalogError) as error:
            follow(**other, cursor=pages[0]["nextCursor"])
        assert error.value.code == "CATALOG-CURSOR-MISMATCH"
    with pytest.raises(CatalogError) as error:
        server.call_tool("catalog_row_action", {
            "dataset": "observations", "action": "inspect_row", "row": {"key": "k"}, "cursor": pages[0]["nextCursor"],
        })
    assert error.value.code == "CATALOG-MCP-ARGUMENTS"


def test_a_cursor_ends_when_the_catalog_it_started_from_is_republished(tmp_path):
    from ddk.catalog_access import CatalogError, follow_catalog_relationship
    from round_four_fixture import ASSEMBLY, public_catalog, write_catalog

    parquet = tmp_path / "observations.parquet"
    pq.write_table(pa.table({"key": ["k"] * 60}), parquet)
    catalog = public_catalog(parquet=parquet)
    assembly = catalog["extensions"][ASSEMBLY]
    assembly["datasetDefinitions"]["observations"]["properties"] = [{"name": "key", "logicalType": "string"}]
    assembly["disclosedDefinitionPaths"]["observations"] = [[{"field": "key"}]]
    peer = write_catalog(tmp_path / "peer", catalog, permitted_roots=(tmp_path,))
    end = {"dataset": "observations", "paths": [[{"field": "key"}]]}

    def follow(title, **more):
        near = {**catalog, "id": "urn:test:near", "datasets": [{**catalog["datasets"][0], "title": title}]}
        near["imports"] = {"peer": {"id": catalog["id"], "audience": "public", "lockSha256": peer.expected_lock_sha256}}
        near["relationships"] = [{
            "id": "urn:test:rel:peer", "source": end, "target": {**end, "catalog": "peer"}, "match": "equal",
            "cardinality": "unknown", "scope": "version_pair", "resolution": "unresolved_allowed", "nulls": "skip",
            "meaning": "Same key",
        }]
        server = write_catalog(tmp_path / title, near, permitted_roots=(tmp_path,))
        return follow_catalog_relationship(
            server.directory, expected_lock_sha256=server.expected_lock_sha256, relationship_id="urn:test:rel:peer",
            source_row={"key": "k"}, permitted_roots=(tmp_path,), peer_catalogs={"peer": peer.directory}, **more,
        )

    cursor = follow("first")["nextCursor"]
    assert follow("first", cursor=cursor)["returned"] == 25
    with pytest.raises(CatalogError) as error:
        follow("second", cursor=cursor)
    assert error.value.code == "CATALOG-CURSOR-MISMATCH"


@pytest.mark.parametrize(("delta", "expected"), [(-1, "ok"), (1, "CATALOG-MCP-RESULT-BUDGET")])
def test_ontology_utf8_work_budget_boundary(tmp_path, delta, expected):
    from round_four_fixture import ontology_budget_fixture, ontology_budget_outcome

    catalog, padding = ontology_budget_fixture(delta)
    catalog["concepts"][0]["description"] = "é" * (padding // 2) + "x" * (padding % 2)
    assert ontology_budget_outcome(catalog, tmp_path) == expected


@pytest.mark.parametrize(("delta", "expected"), [(-1, "ok"), (1, "CATALOG-MCP-RESULT-BUDGET")])
def test_ontology_numeric_input_budget_boundary(tmp_path, delta, expected):
    from round_four_fixture import ontology_budget_outcome, ontology_numeric_input_fixture

    catalog, padding = ontology_numeric_input_fixture(delta)
    catalog["concepts"][0]["description"] = "é" * (padding // 2) + "x" * (padding % 2)
    assert ontology_budget_outcome(catalog, tmp_path, stage="inputs") == expected
