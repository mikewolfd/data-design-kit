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
            assert names == ["catalog_browse", "catalog_read", "catalog_query", "catalog_row_action"]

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
