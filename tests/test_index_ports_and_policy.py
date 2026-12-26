"""Unit and integration tests for DDK v2 search, exact-key, and graph DI ports, policy, builders, publishing, and offers."""

from __future__ import annotations

import datetime
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import sys
from types import ModuleType
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import cli, row_search
from ddk.documents import CodedError, json_dumps, parse_json
from ddk.federation import build_federation, is_federation_asset_key
from ddk.federation_offers import (
    resolve_browser_graph,
    resolve_exact_key_index,
    resolve_graph_index,
    resolve_row_search,
)
from ddk.graph_index import (
    build_graph_streams,
    extract_endpoint_values,
    publish_catalog_indexes,
    resolve_graph_specs,
    verify_packer_return,
    when_clause_matches,
)
from ddk.index_policy import (
    DEFAULT_EDGE_CAP,
    IndexRoutingPolicy,
    LOOKUP_KEYS_EXT,
    RowKeyCodec,
    SearchDescriptorResolver,
    resolve_catalog_planes,
)
from ddk.index_ports import (
    EXACT_KEY_PACKER_RETURN_KEYS,
    ExactKeyPackerPort,
    ExactKeyRecord,
    ExactKeyTableSpec,
    GRAPH_PACKER_RETURN_KEYS,
    GraphEdgeSpec,
    GraphEdgeStreamItem,
    GraphIndexPackerPort,
    GraphNodeRecord,
    GraphNodeTableSpec,
    LookupIndexSpec,
    SEARCH_PACKER_RETURN_KEYS,
    SearchIndexPackerPort,
    SearchRowRecord,
    SearchTableSpec,
    V2_MANIFEST_SCHEMA,
    canonical_encode_key,
    exact_key_shard_id,
    load_index_engine,
)
from ddk.platform import LocalFilesystemStorageAdapter, ObjectStoragePort
from test_federation import federation  # noqa: F401

HEX64 = re.compile(r"^[0-9a-f]{64}$")


def _parquet(**columns: Any) -> bytes:
    out = pa.BufferOutputStream()
    pq.write_table(pa.table(columns), out)
    return out.getvalue().to_pybytes()


class _MemoryFiles:
    def __init__(self, data: dict[str, bytes]) -> None:
        self.data = data

    def head(self, url: str) -> dict[str, Any]:
        return {"etag": '"v1"', "size": len(self.data[url])}

    def open(self, source: dict[str, Any]) -> Any:
        body = BytesIO(self.data[source["location"]])
        body.status = 200  # type: ignore[attr-defined]
        body.headers = {"ETag": '"v1"'}  # type: ignore[attr-defined]
        return body


class _FakeV2Engine:
    engine_id = "example.fake-engine.v2"
    capabilities = ("sparse", "facets", "exact_resolve", "graph_neighbors", "graph_paths")

    def __init__(self) -> None:
        self.search_calls: list[tuple[SearchTableSpec, list[SearchRowRecord]]] = []
        self.exact_calls: list[tuple[ExactKeyTableSpec, list[ExactKeyRecord]]] = []
        self.graph_calls: list[tuple[str, list[GraphNodeTableSpec], list[GraphNodeRecord], list[GraphEdgeSpec], list[GraphEdgeStreamItem]]] = []

    def pack_table(self, spec: SearchTableSpec, rows: Any, output_dir: Path) -> dict[str, Any]:
        captured = list(rows)
        self.search_calls.append((spec, captured))
        output_dir.mkdir(parents=True, exist_ok=True)
        payload = json_dumps(
            [{"key": list(r.key), "title": r.title, "facets": dict(r.facets), "metadata": dict(r.metadata)} for r in captured]
        ).encode("utf-8")
        (output_dir / "search.json").write_bytes(payload)
        return {
            "engine_id": self.engine_id,
            "manifest_file": "search.json",
            "files": ["search.json"],
            "rows": len(captured),
            "pinned_meta_bytes": 128,
            "total_bytes": len(payload),
        }

    def pack_exact_keys(self, spec: ExactKeyTableSpec, records: Any, output_dir: Path) -> dict[str, Any]:
        captured = list(records)
        self.exact_calls.append((spec, captured))
        output_dir.mkdir(parents=True, exist_ok=True)
        payload = json_dumps(
            [
                {
                    "primaryKey": list(r.primary_key) if r.primary_key is not None else None,
                    "lookupValues": {k: list(v) if isinstance(v, tuple) else v for k, v in r.lookup_values.items()},
                    "status": r.status,
                    "successorKey": list(r.successor_key) if r.successor_key is not None else None,
                    "payload": dict(r.payload),
                }
                for r in captured
            ]
        ).encode("utf-8")
        (output_dir / "exact.json").write_bytes(payload)
        return {
            "engine_id": self.engine_id,
            "manifest_file": "exact.json",
            "files": ["exact.json"],
            "rows": len(captured),
            "pinned_meta_bytes": 64,
            "total_bytes": len(payload),
        }

    def pack_graph(
        self,
        catalog_id: str,
        node_tables: Any,
        nodes: Any,
        edge_specs: Any,
        edges: Any,
        output_dir: Path,
    ) -> dict[str, Any]:
        nt_list = list(node_tables)
        n_list = list(nodes)
        es_list = list(edge_specs)
        e_list = list(edges)
        self.graph_calls.append((catalog_id, nt_list, n_list, es_list, e_list))
        output_dir.mkdir(parents=True, exist_ok=True)
        payload = json_dumps(
            {
                "nodes": [{"id": n.node_id, "table": n.node_index, "key": list(n.key), "external": n.external} for n in n_list],
                "edges": [{"type": e.edge_type_id, "src": e.src_node_id, "dst": e.dst_node_id} for e in e_list],
            }
        ).encode("utf-8")
        (output_dir / "graph.json").write_bytes(payload)
        return {
            "engine_id": self.engine_id,
            "manifest_file": "graph.json",
            "files": ["graph.json"],
            "nodes": len(n_list),
            "edges": len(e_list),
            "pinned_dir_bytes": 0,
            "pinned_node_key_meta_bytes": 96,
            "total_bytes": len(payload),
        }


def test_ports_are_runtime_checkable_and_platform_reexports_them() -> None:
    from ddk import platform

    engine = _FakeV2Engine()
    assert isinstance(engine, SearchIndexPackerPort)
    assert isinstance(engine, ExactKeyPackerPort)
    assert isinstance(engine, GraphIndexPackerPort)
    assert platform.SearchIndexPackerPort is SearchIndexPackerPort
    assert platform.ExactKeyPackerPort is ExactKeyPackerPort
    assert platform.GraphIndexPackerPort is GraphIndexPackerPort
    assert platform.exact_key_shard_id is exact_key_shard_id


def test_canonical_key_encoding_and_sha256_be_u32_mod_sharding() -> None:
    big_int = 2**62 + 7
    assert canonical_encode_key([big_int], "raw") == str(big_int)
    assert canonical_encode_key([datetime.date(2026, 5, 14)], "raw") == "2026-05-14"
    assert canonical_encode_key([b"\xde\xad\xbe\xef"], "hex") == "deadbeef"
    assert canonical_encode_key(["IMO", "IMO-9876543"], "colon") == "IMO:IMO-9876543"
    assert canonical_encode_key(["OSL", 14], "at") == "OSL@14"
    assert canonical_encode_key(["abc"], "hex") == b"abc".hex()

    with pytest.raises(CodedError) as bad_bool:
        canonical_encode_key([True], "raw")
    assert bad_bool.value.code == "CATALOG-EXACT-KEY"

    with pytest.raises(CodedError) as bad_delim:
        canonical_encode_key(["A:B", "C"], "colon")
    assert bad_delim.value.code == "CATALOG-EXACT-KEY"

    with pytest.raises(CodedError) as bad_raw:
        canonical_encode_key(["A", "B"], "raw")
    assert bad_raw.value.code == "CATALOG-EXACT-KEY"

    key = "IMO:IMO-9876543"
    expected_shard = int.from_bytes(sha256(key.encode("utf-8")).digest()[:4], "big") % 16
    assert exact_key_shard_id(key, 16) == expected_shard
    assert exact_key_shard_id(key, 1) == 0


def test_load_index_engine_supports_v2_module_legacy_pack_and_entry_points(monkeypatch: pytest.MonkeyPatch) -> None:
    mod_v2 = ModuleType("fake_v2_mod")
    fake = _FakeV2Engine()
    mod_v2.engine = fake  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "fake_v2_mod", mod_v2)
    assert load_index_engine("fake_v2_mod") is fake

    mod_legacy = ModuleType("fake_legacy_mod")
    mod_legacy.pack = lambda documents, folder: None  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "fake_legacy_mod", mod_legacy)
    assert load_index_engine("fake_legacy_mod") is mod_legacy

    class _FakeEP:
        def load(self) -> Any:
            return fake

    monkeypatch.setattr(
        "ddk.index_ports.entry_points",
        lambda group, name: [_FakeEP()] if (group, name) == ("ddk.index_engines", "harbor-ep") else [],
    )
    assert load_index_engine("harbor-ep") is fake

    with pytest.raises(CodedError) as missing:
        load_index_engine("does_not_exist_engine_xyz")
    assert missing.value.code == "DDK-INDEX-ENGINE"


def test_search_descriptor_resolver_normalizes_all_three_legacy_shapes_and_layers() -> None:
    base_datasets = [
        {"alias": "vessels", "id": "urn:ds:vessels", "layer": "linked"},
        {"alias": "berths", "id": "urn:ds:berths", "tags": ["layer:source"]},
        {"alias": "vessel-codes", "id": "urn:ds:vessel-codes", "contract": {"tags": ["layer:extracted"]}},
    ]
    lookup_ext = [
        {
            "dataset": "urn:ds:vessel-codes",
            "name": "by_external_code",
            "fields": ["external_code"],
            "cardinality": "one-to-many",
            "keyEncoding": "raw",
        },
        {
            "dataset": "vessel-codes",
            "fields": ["scheme", "external_code"],
            "cardinality": "many-to-many",
        },
    ]

    d1 = SearchDescriptorResolver.resolve({
        "datasets": base_datasets,
        "extensions": {
            "urn:ddk:search:source-map": {"vessels": "urn:ds:vessels"},
            LOOKUP_KEYS_EXT: lookup_ext,
        },
    })
    assert d1.shape == "extension_source_map"
    assert d1.sources["vessels"]["dataset"] == "vessels"
    assert d1.layers == {"vessels": "linked", "berths": "source", "vessel-codes": "extracted"}
    assert [lk.name for lk in d1.lookup_keys["vessel-codes"]] == ["by_external_code", "by_scheme_and_external_code"]
    assert d1.lookup_keys["vessel-codes"][1].key_encoding == "colon"
    assert d1.lookup_keys["vessel-codes"][1].cardinality == "many-to-many"

    d2 = SearchDescriptorResolver.resolve({
        "datasets": base_datasets,
        "searchSourceMap": {"berths": {"dataset": "berths", "keyEncoding": "colon"}},
    })
    assert d2.shape == "top_level_source_map"
    assert d2.sources["berths"]["keyEncoding"] == "colon"

    d3 = SearchDescriptorResolver.resolve({
        "datasets": base_datasets,
        "searchCollection": "harbor_public",
    })
    assert d3.shape == "top_level_collection"
    assert d3.collection == "harbor_public"

    d4 = SearchDescriptorResolver.resolve({"datasets": base_datasets})
    assert d4.shape == "absent"
    assert d4.sources == {} and d4.collection is None


def test_row_key_codec_handles_13_col_pk_keyless_table_and_exact_int64() -> None:
    cols13 = [f"k{i}" for i in range(13)]
    cols14 = [f"k{i}" for i in range(14)]
    public13 = dict.fromkeys(cols13)
    public14 = dict.fromkeys(cols14)

    cat13 = {
        "datasets": [{"alias": "wide"}, {"alias": "vessel-codes"}],
        "identities": [
            {
                "dataset": "wide",
                "kind": "key",
                "scope": "dataset_version",
                "fields": [{"path": [{"field": c}]} for c in cols13],
            }
        ],
    }
    assert RowKeyCodec.resolve_primary_key(cat13, "wide", public13) == tuple(cols13)
    assert RowKeyCodec.resolve_primary_key(cat13, "vessel-codes", {"external_code": {}}) == ()

    cat14 = {
        "datasets": [{"alias": "too-wide"}],
        "identities": [
            {
                "dataset": "too-wide",
                "kind": "key",
                "scope": "dataset_version",
                "fields": [{"path": [{"field": c}]} for c in cols14],
            }
        ],
    }
    with pytest.raises(CodedError) as refused:
        RowKeyCodec.resolve_primary_key(cat14, "too-wide", public14)
    assert refused.value.code == "CATALOG-INDEX-POLICY"

    big = 2**62 + 123456789
    extracted = RowKeyCodec.extract_key_tuple(
        {"id": big, "on_date": datetime.date(2026, 2, 3), "raw": b"\x01\x02"},
        ["id", "on_date", "raw"],
    )
    assert extracted == (big, "2026-02-03", "0102")
    assert type(extracted[0]) is int


def test_routing_policy_skips_unrepresented_fails_closed_on_unknown_and_caps_giant_tables() -> None:
    catalog = {
        "id": "urn:example:harbor:catalog:public",
        "datasets": [
            {"alias": "vessels"},
            {"alias": "withheld-notes"},
            {"alias": "giant-bipartite"},
            {"alias": "vessel-codes"},
        ],
        "identities": [
            {"dataset": "vessels", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "vessel_id"}]}]},
            {"dataset": "giant-bipartite", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "edge_id"}]}]},
        ],
        "relationships": [
            {"id": "urn:rel:1", "source": {"dataset": "giant-bipartite"}, "target": {"dataset": "vessels"}},
        ],
        "extensions": {
            LOOKUP_KEYS_EXT: [
                {"dataset": "vessel-codes", "fields": ["external_code"], "cardinality": "one-to-many"},
            ]
        },
    }
    public_tables = {
        "vessels": ({"alias": "vessels"}, {"vessel_id": {}}),
        "giant-bipartite": ({"alias": "giant-bipartite"}, {"edge_id": {}}),
        "vessel-codes": ({"alias": "vessel-codes"}, {"external_code": {}}),
    }

    plan = resolve_catalog_planes(
        catalog,
        public_tables,
        edge_counts={"giant-bipartite": DEFAULT_EDGE_CAP + 1},
    )
    by_ds = {r.dataset: r for r in plan.routes}
    assert plan.skipped_unrepresented == ("withheld-notes",)
    assert "csr_graph" not in by_ds["giant-bipartite"].planes
    assert "olap_only" in by_ds["giant-bipartite"].planes
    assert "exact_key" in by_ds["vessel-codes"].planes
    assert by_ds["vessel-codes"].key_columns == ()

    # Explicit opt-in allows giant bipartite table into csr_graph.
    opted = resolve_catalog_planes(
        catalog,
        public_tables,
        policy=IndexRoutingPolicy(edge_cap_opt_in=frozenset({"giant-bipartite"})),
        edge_counts={"giant-bipartite": DEFAULT_EDGE_CAP + 1},
    )
    assert "csr_graph" in {r.dataset: r for r in opted.routes}["giant-bipartite"].planes

    # Unknown table fails closed by default.
    with pytest.raises(CodedError) as unknown:
        resolve_catalog_planes(catalog, public_tables, requested_tables=["ghost-table"])
    assert unknown.value.code == "CATALOG-INDEX-POLICY"


def test_graph_helpers_handle_each_true_when_clauses_duplicate_iris_and_stubs() -> None:
    assert when_clause_matches({"status": "active", "kind": "commercial"}, {"all": [{"field": "status", "equals": "active"}, {"field": "kind", "equals": "commercial"}]})
    assert not when_clause_matches({"status": "active", "kind": "private"}, {"all": [{"field": "status", "equals": "active"}, {"field": "kind", "equals": "commercial"}]})
    assert not when_clause_matches({"flag": True}, {"field": "flag", "equals": 1})

    assert list(extract_endpoint_values({"berth_ids": ["B1", "B2"]}, ["berth_ids"], each=True)) == [("B1",), ("B2",)]
    with pytest.raises(CodedError) as mismatch:
        list(extract_endpoint_values({"a": [1, 2], "b": [1]}, ["a", "b"], each=True))
    assert mismatch.value.code == "CATALOG-GRAPH-INDEX"

    catalog = {
        "id": "urn:example:harbor:catalog:public",
        "datasets": [{"alias": "vessels"}, {"alias": "berths"}],
        "identities": [
            {"dataset": "vessels", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "vessel_id"}]}]},
            {"dataset": "berths", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "berth_id"}]}]},
        ],
        "relationships": [
            {
                "id": "urn:example:harbor:rel:primary-berth",
                "match": "equal",
                "nulls": "skip",
                "source": {"dataset": "vessels", "paths": [[{"field": "berth_ids"}, {"each": True}]], "when": {"field": "active", "equals": True}},
                "target": {"dataset": "berths", "paths": [[{"field": "berth_id"}]], "when": {"all": [{"field": "status", "equals": "active"}, {"field": "kind", "equals": "commercial"}]}},
            },
            {
                "id": "urn:example:harbor:rel:backup-berth",
                "match": "equal",
                "nulls": "skip",
                "source": {"dataset": "vessels", "fields": ["backup_berth_id"]},
                "target": {"dataset": "berths", "fields": ["berth_id"]},
            },
            {
                "id": "urn:example:federation:rel:vessels:insurers",
                "match": "equal",
                "nulls": "skip",
                "origin": "federation",
                "source": {"dataset": "vessels", "fields": ["insurer_id"]},
                "target": {"external": True, "catalog": "maritime-registry", "dataset": "insurers", "fields": ["insurer_id"]},
            },
        ],
    }
    public_tables = {
        "vessels": ({"alias": "vessels", "binding": {"datasetId": "urn:ds:v", "versionId": "v1"}}, dict.fromkeys(["vessel_id", "active", "berth_ids", "backup_berth_id", "insurer_id"])),
        "berths": ({"alias": "berths", "binding": {"datasetId": "urn:ds:b", "versionId": "b1"}}, dict.fromkeys(["berth_id", "status", "kind"])),
    }
    node_tables, edge_specs = resolve_graph_specs(catalog, public_tables)
    assert [nt.node_index for nt in node_tables] == [0, 1, 2]
    assert node_tables[2].external is True and node_tables[2].catalog == "maritime-registry"
    assert [es.edge_type_id for es in edge_specs] == [0, 1, 2]
    assert edge_specs[0].source_each is True
    assert edge_specs[2].cross_catalog_stub is True

    data = {
        "vessels": [
            {"vessel_id": "V-1", "active": True, "berth_ids": ["B-1", "B-2"], "backup_berth_id": "B-1", "insurer_id": "INS-77", "start_year": 2024, "end_year": None},
            {"vessel_id": "V-2", "active": False, "berth_ids": ["B-1"], "backup_berth_id": "B-1", "insurer_id": None, "start_year": 2022, "end_year": 2025},
        ],
        "berths": [
            {"berth_id": "B-1", "status": "active", "kind": "commercial"},
            {"berth_id": "B-2", "status": "closed", "kind": "commercial"},
        ],
    }
    nodes, edges = build_graph_streams(node_tables, edge_specs, lambda ds, cols: data[ds])
    assert [n.node_id for n in nodes] == list(range(len(nodes)))
    ext_nodes = [n for n in nodes if n.external]
    assert len(ext_nodes) == 1 and ext_nodes[0].key == ("INS-77",) and ext_nodes[0].external_catalog == "maritime-registry"
    # V-1 -> B-1 emitted twice under distinct edge_type_ids (0 primary + 1 backup); V-1 -> B-2 dropped by targetWhen; V-2 -> B-1 only on edge_type_id=1.
    pairs = [(e.edge_type_id, nodes[e.src_node_id].key, nodes[e.dst_node_id].key, e.end_year) for e in edges]
    assert (0, ("V-1",), ("B-1",), None) in pairs
    assert (1, ("V-1",), ("B-1",), None) in pairs
    assert (1, ("V-2",), ("B-1",), 2025) in pairs
    assert (2, ("V-1",), ("INS-77",), None) in pairs
    assert not any(dst == ("B-2",) for _, _, dst, _ in pairs)


def test_verify_packer_return_rejects_missing_keys_and_nonzero_pinned_dir_bytes(tmp_path: Path) -> None:
    (tmp_path / "g.bin").write_bytes(b"ok")
    with pytest.raises(CodedError) as missing:
        verify_packer_return({"engine_id": "e", "files": ["g.bin"]}, SEARCH_PACKER_RETURN_KEYS, tmp_path, "SearchIndexPackerPort")
    assert missing.value.code == "DDK-INDEX-ENGINE"

    with pytest.raises(CodedError) as pinned:
        verify_packer_return(
            {
                "engine_id": "e",
                "manifest_file": "g.bin",
                "files": ["g.bin"],
                "nodes": 1,
                "edges": 0,
                "pinned_dir_bytes": 16,
                "pinned_node_key_meta_bytes": 0,
                "total_bytes": 2,
            },
            GRAPH_PACKER_RETURN_KEYS,
            tmp_path,
            "GraphIndexPackerPort",
        )
    assert pinned.value.code == "CATALOG-GRAPH-INDEX"


def test_build_catalog_indexes_v2_end_to_end_caching_and_publish_replace_all(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    files_map = {
        "vessels": _parquet(
            vessel_id=["V-1042", "V-2000"],
            name=["Aurora Borealis", "Polar Star"],
            summary=["Icebreaker hull", "Research vessel"],
            vessel_class=["icebreaker", "research"],
            visibility_rank=[0, 1],
            berth_ids=[["OSL:14"], ["OSL:14"]],
            insurer_id=["INS-77", None],
            start_year=[2024, 2023],
        ),
        "berths": _parquet(
            berth_key=["OSL:14"],
            status=["active"],
            berth_kind=["commercial"],
        ),
        "vessel-codes": _parquet(
            external_code=["IMO-9876543", "IMO-1111111", "MMSI-555"],
            scheme=["IMO", "IMO", "MMSI"],
            vessel_id=["V-1042", "V-2000", "V-1042"],
            status=["retired", "active", "active"],
            successor_id=["V-1042", None, None],
        ),
    }
    files = _MemoryFiles(files_map)
    cat_release = {"sha": "a" * 64}

    def fake_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        catalog = {
            "id": "urn:example:harbor:catalog:public",
            "datasets": [{"alias": "vessels"}, {"alias": "berths"}, {"alias": "vessel-codes"}],
            "identities": [
                {"dataset": "vessels", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "vessel_id"}]}]},
                {"dataset": "berths", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "berth_key"}]}]},
            ],
            "relationships": [
                {
                    "id": "urn:example:harbor:rel:voyages:vessels",
                    "match": "equal",
                    "nulls": "skip",
                    "source": {"dataset": "vessels", "paths": [[{"field": "berth_ids"}, {"each": True}]]},
                    "target": {"dataset": "berths", "fields": ["berth_key"], "when": {"all": [{"field": "status", "equals": "active"}, {"field": "berth_kind", "equals": "commercial"}]}},
                },
                {
                    "id": "urn:example:federation:rel:vessels:insurers",
                    "match": "equal",
                    "nulls": "skip",
                    "origin": "federation",
                    "source": {"dataset": "vessels", "fields": ["insurer_id"]},
                    "target": {"external": True, "catalog": "maritime-registry", "dataset": "insurers", "fields": ["insurer_id"]},
                },
            ],
        }
        members = {"harbor": {"catalogSha256": cat_release["sha"]}}
        tables = {}
        for ds, raw in files_map.items():
            digest = sha256(raw).hexdigest()
            meta = {
                "alias": ds,
                "location": ds,
                "sha256": digest,
                "byteSize": len(raw),
                "catalogSha256": cat_release["sha"],
                "binding": {"datasetId": f"urn:example:harbor:dataset:{ds}", "versionId": digest[:8]},
            }
            cols = dict.fromkeys(pq.read_schema(BytesIO(raw)).names)
            tables[("harbor", ds)] = (meta, cols)
            tables[("harbor", meta["binding"]["datasetId"])] = (meta, cols)
        return {"harbor": catalog}, members, tables

    monkeypatch.setattr(row_search, "_catalog_index", fake_index)
    engine = _FakeV2Engine()
    profile = {
        "catalogs": {"harbor": {}},
        "rowSearch": [
            {
                "catalog": "harbor",
                "url": "https://index.example/harbor",
                "schemaVersion": V2_MANIFEST_SCHEMA,
                "capabilities": ["sparse", "facets"],
                "tables": [
                    {
                        "dataset": "vessels",
                        "title": "name",
                        "text": ["summary"],
                        "facets": ["vessel_class"],
                        "metadataFields": ["visibility_rank"],
                        "suggestFilters": {"visibility_rank": ["0"]},
                    }
                ],
            }
        ],
        "exactKeyIndex": [
            {
                "catalog": "harbor",
                "url": "https://index.example/harbor",
                "tables": [
                    {
                        "dataset": "vessel-codes",
                        "hashShardCount": 4,
                        "shardHashAlgorithm": "sha256_be_u32_mod",
                        "lookupIndexes": [
                            {"name": "by_external_code", "fields": ["external_code"], "keyEncoding": "raw", "cardinality": "one-to-many"},
                            {"name": "by_scheme_and_code", "fields": ["scheme", "external_code"], "keyEncoding": "colon", "cardinality": "one-to-many"},
                        ],
                        "statusField": "status",
                        "successorField": "successor_id",
                        "payloadFields": ["vessel_id", "scheme", "external_code", "status", "successor_id"],
                    }
                ],
            }
        ],
    }
    out_dir = tmp_path / "indexes"
    res = row_search.build_catalog_indexes(
        profile,
        {"harbor": tmp_path},
        "harbor",
        out_dir,
        search_packer=engine,
        exact_key_packer=engine,
        graph_packer=engine,
        files=files,
    )
    assert res["schema_version"] == V2_MANIFEST_SCHEMA
    assert res["catalogSha256"] == "a" * 64
    assert res["rebuilt"] == {"search": ["vessels"], "exactKeys": ["vessel-codes"], "graph": True}
    assert engine.search_calls[0][1][0].metadata == {"visibility_rank": 0}
    exact_entry = res["planes"]["exactKeys"][0]
    assert exact_entry["key"] == []
    assert exact_entry["hashShardCount"] == 4
    assert exact_entry["shardHashAlgorithm"] == "sha256_be_u32_mod"
    assert exact_entry["shards"] and all(HEX64.match(s["index"]) for s in exact_entry["shards"])
    graph_entry = res["planes"]["graph"]
    assert graph_entry["pinnedDirBytes"] == 0
    assert graph_entry["includeExternalStubs"] is True
    assert any(nt["external"] for nt in graph_entry["nodeTables"])

    # Bumping catalogSha256 alone reuses all cached plane outputs.
    cat_release["sha"] = "b" * 64
    cached = row_search.build_catalog_indexes(
        profile,
        {"harbor": tmp_path},
        "harbor",
        out_dir,
        search_packer=engine,
        exact_key_packer=engine,
        graph_packer=engine,
        files=files,
    )
    assert cached["rebuilt"] == {"search": [], "exactKeys": [], "graph": False}

    # Publish via ObjectStoragePort into a dedicated bucket prefix.
    bucket = LocalFilesystemStorageAdapter(tmp_path / "bucket")
    assert isinstance(bucket, ObjectStoragePort)
    pub1 = publish_catalog_indexes(out_dir, "harbor", bucket, prefix="v2")
    assert pub1["currentKey"] == "v2/harbor/current.json"
    assert bucket.cache_controls["v2/harbor/current.json"] == "no-store"
    for uploaded_key in pub1["uploaded"]:
        assert bucket.cache_controls[uploaded_key] == "public, max-age=31536000, immutable"

    # Mutate vessels and republish with replace_all=True -> old search digest purged.
    old_search_digest = res["planes"]["search"][0]["index"]
    files_map["vessels"] = _parquet(
        vessel_id=["V-1042"],
        name=["Aurora Borealis"],
        summary=["Updated hull"],
        vessel_class=["icebreaker"],
        visibility_rank=[0],
        berth_ids=[["OSL:14"]],
        insurer_id=["INS-77"],
        start_year=[2024],
    )
    res2 = row_search.build_catalog_indexes(
        profile,
        {"harbor": tmp_path},
        "harbor",
        out_dir,
        search_packer=engine,
        exact_key_packer=engine,
        graph_packer=engine,
        files=files,
    )
    assert "vessels" in res2["rebuilt"]["search"]
    pub2 = publish_catalog_indexes(out_dir, "harbor", bucket, prefix="v2", replace_all=True)
    assert any(old_search_digest in k for k in pub2["deleted"])
    assert not any(old_search_digest in k for k in bucket.list_keys("v2/harbor/"))

    # Storage without list_keys/delete_object refuses replace_all when stale prior shards exist.
    class _MinimalStorage:
        def __init__(self, inner: LocalFilesystemStorageAdapter) -> None:
            self._inner = inner

        def get_bytes(self, key: str, **kwargs: Any) -> bytes:
            return self._inner.get_bytes(key, **kwargs)

        def head_object(self, key: str) -> dict[str, Any]:
            return self._inner.head_object(key)

        def put_bytes(self, key: str, data: bytes, **kwargs: Any) -> dict[str, Any]:
            return self._inner.put_bytes(key, data, **kwargs)

    # Restore an old digest pointer inside minimal storage test to verify refusal.
    stale_bucket = LocalFilesystemStorageAdapter(tmp_path / "stale-bucket")
    publish_catalog_indexes(out_dir, "harbor", stale_bucket, prefix="v2")
    stale_manifest = parse_json(stale_bucket.get_bytes("v2/harbor/current.json"))
    stale_manifest["planes"]["search"][0]["index"] = "f" * 64
    stale_bucket.put_bytes("v2/harbor/current.json", json_dumps(stale_manifest).encode("utf-8"))
    with pytest.raises(CodedError) as no_purge:
        publish_catalog_indexes(out_dir, "harbor", _MinimalStorage(stale_bucket), prefix="v2", replace_all=True)
    assert no_purge.value.code == "DDK-INDEX-PUBLISH"

    # Binary index blobs must NOT be authorized under federation_publish asset keys (P0-4).
    assert not is_federation_asset_key("fed", f"objects/{'1' * 64}/search.bin")
    assert not is_federation_asset_key("fed", f"harbor/{'1' * 64}/exact.bin")


def test_federation_offers_v2_row_search_exact_keys_graph_and_browser_graph(federation: Any) -> None:  # noqa: F811
    profile, peers, _ = federation
    many_tables = {
        ("harbor", f"t{i}"): ({"alias": f"t{i}"}, dict.fromkeys(["code", "name", "status"]))
        for i in range(13)
    }

    # 12-table limit applies strictly to rowSearch, NOT exactKeyIndex.
    exact_13 = {
        "catalog": "harbor",
        "url": "https://index.example/harbor",
        "tables": [
            {
                "dataset": f"t{i}",
                "hashShardCount": 2,
                "shardHashAlgorithm": "sha256_be_u32_mod",
                "lookupIndexes": [{"name": "by_code", "fields": ["code"], "keyEncoding": "raw", "cardinality": "one-to-one"}],
                "payloadFields": ["code", "name"],
            }
            for i in range(13)
        ],
    }
    kept_exact, missing_exact = resolve_exact_key_index([exact_13], many_tables)
    assert len(kept_exact[0]["tables"]) == 13 and not missing_exact

    # 13 node tables/edges allowed on graphIndex.
    graph_13 = {
        "catalog": "harbor",
        "url": "https://index.example/harbor",
        "schemaVersion": "ddk-graph-index-v1",
        "nodeTables": [{"nodeIndex": i, "external": False, "dataset": f"t{i}", "key": ["code"]} for i in range(13)],
        "edgeTypes": [
            {
                "edgeTypeId": i,
                "id": f"urn:example:rel:{i}",
                "origin": "catalog",
                "sourceNode": i,
                "targetNode": (i + 1) % 13,
                "sourceWhen": None,
                "targetWhen": {"field": "status", "equals": "active"},
                "crossCatalogStub": False,
            }
            for i in range(13)
        ],
    }
    kept_graph, missing_graph = resolve_graph_index([graph_13], many_tables)
    assert len(kept_graph) == 1 and not missing_graph

    # rowSearch v2 validates metadataFields / facets / suggestFilters against public columns.
    rs_v2 = {
        "catalog": "harbor",
        "url": "https://index.example/harbor",
        "schemaVersion": "ddk-search-graph-v2",
        "capabilities": ["sparse", "facets"],
        "tables": [
            {
                "dataset": "t0",
                "title": "name",
                "text": [],
                "facets": ["status"],
                "metadataFields": ["secret_col"],
                "suggestFilters": {"status": ["active"]},
            }
        ],
    }
    kept_rs, missing_rs = resolve_row_search([rs_v2], many_tables)
    assert kept_rs == [] and "secret_col" in missing_rs[0]

    # browserGraph validation.
    bg = {
        "catalog": "harbor",
        "url": "https://index.example/harbor/browser-graph/current.json",
        "format": "compact-csr-v1",
        "maxBytes": 50_331_648,
        "sha256": "7" * 64,
    }
    assert resolve_browser_graph([bg], many_tables) == ([bg], [])
    with pytest.raises(CodedError):
        resolve_browser_graph([{**bg, "sha256": "not-hex"}], many_tables)
    with pytest.raises(CodedError):
        resolve_browser_graph([{**bg, "url": "http://index.example/bg.json"}], many_tables)

    # Full build_federation preserves all new offer sections and honors drop_missing_offers.
    offer_exact = {
        "catalog": "works",
        "url": "https://index.example/works",
        "tables": [
            {
                "dataset": "works",
                "hashShardCount": 4,
                "shardHashAlgorithm": "sha256_be_u32_mod",
                "lookupIndexes": [{"name": "by_code", "fields": ["code"], "keyEncoding": "raw", "cardinality": "one-to-one"}],
                "payloadFields": ["code", "kind"],
            }
        ],
    }
    offer_graph = {
        "catalog": "works",
        "url": "https://index.example/works",
        "schemaVersion": "ddk-graph-index-v1",
        "nodeTables": [
            {"nodeIndex": 0, "external": False, "dataset": "works", "key": ["code"]},
            {"nodeIndex": 1, "external": True, "catalog": "external-cat", "dataset": "items", "key": ["item_id"]},
        ],
        "edgeTypes": [
            {
                "edgeTypeId": 0,
                "id": "urn:example:works:items",
                "origin": "federation",
                "sourceNode": 0,
                "targetNode": 1,
                "sourceWhen": None,
                "targetWhen": None,
                "crossCatalogStub": True,
            }
        ],
    }
    offer_bg = {
        "catalog": "works",
        "url": "https://index.example/works/browser-graph/current.json",
        "format": "compact-csr-v1",
    }
    files = build_federation(
        {
            **profile,
            "exactKeyIndex": [offer_exact],
            "graphIndex": [offer_graph],
            "browserGraph": [offer_bg],
        },
        peers,
    )
    manifest = parse_json(next(v for k, v in files.items() if k.endswith("/federation.json")))
    assert manifest["exactKeyIndex"] == [offer_exact]
    assert manifest["graphIndex"] == [offer_graph]
    assert manifest["browserGraph"] == [offer_bg]

    # drop_missing_offers removes offers referencing absent catalogs/tables cleanly.
    dropped_files = build_federation(
        {**profile, "browserGraph": [{**offer_bg, "catalog": "missing-cat"}]},
        peers,
        drop_missing_offers=True,
    )
    dropped_manifest = parse_json(next(v for k, v in dropped_files.items() if k.endswith("/federation.json")))
    assert dropped_manifest["browserGraph"] == []


def test_cli_index_build_and_index_publish(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    mod = ModuleType("cli_fake_v2_engine")
    mod.engine = _FakeV2Engine()  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "cli_fake_v2_engine", mod)

    profile_path = tmp_path / "profile.json"
    profile_path.write_text(json_dumps({"catalogs": {"harbor": {}}}))
    out_dir = tmp_path / "out"
    bucket_dir = tmp_path / "bucket"

    captured_args: dict[str, Any] = {}

    def fake_build(profile: Any, peers: Any, name: str, output: Any, **kwargs: Any) -> dict[str, Any]:
        captured_args.update(name=name, has_search=kwargs["search_packer"] is not None, has_exact=kwargs["exact_key_packer"] is not None, has_graph=kwargs["graph_packer"] is not None)
        cat_dir = Path(output) / name
        idx = "1" * 64
        (cat_dir / idx).mkdir(parents=True, exist_ok=True)
        (cat_dir / idx / "part.bin").write_bytes(b"abc")
        doc = {
            "schema_version": V2_MANIFEST_SCHEMA,
            "catalog": "urn:example:harbor:catalog:public",
            "catalogSha256": "a" * 64,
            "engineId": mod.engine.engine_id,
            "capabilities": list(mod.engine.capabilities),
            "planes": {"search": [{"index": idx}], "exactKeys": [], "graph": None},
        }
        (cat_dir / "current.json").write_bytes(json_dumps(doc).encode("utf-8"))
        return doc

    monkeypatch.setattr(row_search, "build_catalog_indexes", fake_build)
    rc_build = cli.main([
        "index-build",
        str(profile_path),
        "--catalog", "harbor",
        "--peer-catalog", f"harbor={tmp_path}",
        "--engine", "cli_fake_v2_engine",
        "--output", str(out_dir),
    ])
    assert rc_build == 0
    assert captured_args == {"name": "harbor", "has_search": True, "has_exact": True, "has_graph": True}
    assert parse_json(capsys.readouterr().out.encode("utf-8"))["schema_version"] == V2_MANIFEST_SCHEMA

    rc_pub = cli.main([
        "index-publish",
        str(out_dir),
        "--catalog", "harbor",
        "--prefix", "idx",
        "--storage-root", str(bucket_dir),
        "--replace-all",
    ])
    assert rc_pub == 0
    pub_out = parse_json(capsys.readouterr().out.encode("utf-8"))
    assert pub_out["currentKey"] == "idx/harbor/current.json"
    assert (bucket_dir / "idx/harbor/current.json").is_file()
