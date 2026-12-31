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
        self.search_is_list: list[bool] = []
        self.exact_is_list: list[bool] = []
        self.graph_edges_is_list: list[bool] = []

    def pack_table(self, spec: SearchTableSpec, rows: Any, output_dir: Path) -> dict[str, Any]:
        self.search_is_list.append(isinstance(rows, list))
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
        self.exact_is_list.append(isinstance(records, list))
        captured = list(records)
        self.exact_calls.append((spec, captured))
        output_dir.mkdir(parents=True, exist_ok=True)
        payload = json_dumps(
            [
                {
                    "primaryKey": list(r.primary_key) if r.primary_key is not None else None,
                    "lookupValues": {k: list(v) for k, v in r.lookup_values.items()},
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
        self.graph_edges_is_list.append(isinstance(edges, list))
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


def test_federation_only_graph_offer_routes_without_overriding_policy() -> None:
    names = ["offered", "excluded", "huge", "explicit", "unrelated"]
    catalog = {"datasets": [{"alias": name} for name in names]}
    tables = {name: ({"alias": name}, {"id": {}}) for name in names}
    plan = resolve_catalog_planes(
        catalog, tables, graph_tables=names[:-1], edge_counts={"huge": DEFAULT_EDGE_CAP + 1},
        policy=IndexRoutingPolicy(csr_exclude=frozenset({"excluded"}), explicit_planes={"explicit": ("olap_only",)}),
    )
    assert [r.dataset for r in plan.routes if "csr_graph" in r.planes] == ["offered"]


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

    # Mutate vessels and republish with replace_all=True -> the previous pointer remains readable until a later release.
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
    assert not any(old_search_digest in k for k in pub2["deleted"])
    assert any(old_search_digest in k for k in bucket.list_keys("v2/harbor/"))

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
        "maxBytes": 16_777_216,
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
        policy = kwargs["policy"]
        assert policy.conduit_node_tables == {"berths"}
        assert policy.conduit_opt_out == {"visits"}
        assert policy.conduit_thresholds == {"ports": 2}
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
        "--conduit-node-table", "berths",
        "--conduit-opt-out", "visits",
        "--conduit-threshold", "ports=2",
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


def test_multishard_exact_keys_streaming_no_double_shard_and_engine_swap_invalidation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import shutil

    files_map = {
        "vessels": _parquet(
            vessel_id=["V-1042", "V-2000"],
            name=["Aurora Borealis", "Polar Star"],
            summary=["Icebreaker hull", "Research vessel"],
            vessel_class=["icebreaker", "research"],
            visibility_rank=[0, 1],
            berth_ids=[["OSL:14"], ["OSL:14"]],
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
                    "id": "urn:example:harbor:rel:berth",
                    "match": "equal",
                    "nulls": "skip",
                    "source": {"dataset": "vessels", "paths": [[{"field": "berth_ids"}, {"each": True}]]},
                    "target": {"catalog": "harbor", "dataset": "berths", "fields": ["berth_key"]},
                }
            ],
        }
        members = {"harbor": {"catalogSha256": "c" * 64}}
        tables = {}
        for ds, raw in files_map.items():
            digest = sha256(raw).hexdigest()
            meta = {
                "alias": ds,
                "location": ds,
                "sha256": digest,
                "byteSize": len(raw),
                "catalogSha256": "c" * 64,
                "binding": {"datasetId": f"urn:example:harbor:dataset:{ds}", "versionId": digest[:8]},
            }
            cols = dict.fromkeys(pq.read_schema(BytesIO(raw)).names)
            tables[("harbor", ds)] = (meta, cols)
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
                "tables": [{"dataset": "vessels", "title": "name", "text": ["summary"]}],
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
        profile, {"harbor": tmp_path}, "harbor", out_dir,
        search_packer=engine, exact_key_packer=engine, graph_packer=engine, files=files,
    )

    # All three planes streamed generators rather than materialized lists.
    assert engine.search_is_list == [False]
    assert engine.exact_is_list and all(flag is False for flag in engine.exact_is_list)
    assert engine.graph_edges_is_list == [False]

    # Plane 2: no double-sharding, materialized directly at folder/shard_digest, filtered per-shard lookup tuples, exact row count.
    exact_entry = res["planes"]["exactKeys"][0]
    assert exact_entry["rows"] == 3
    for shard in exact_entry["shards"]:
        assert (out_dir / "harbor" / shard["index"]).is_dir()
    assert exact_entry["index"] == exact_entry["shards"][0]["index"]
    for spec_seen, recs in engine.exact_calls:
        assert spec_seen.hash_shard_count == 1
        for rec in recs:
            for lk_name, vals in rec.lookup_values.items():
                assert isinstance(vals, tuple)
                lk_spec = next(lk for lk in spec_seen.lookup_indexes if lk.name == lk_name)
                expected_sids = {
                    exact_key_shard_id(canonical_encode_key(v, lk.key_encoding), 4)
                    for lk in spec_seen.lookup_indexes
                    if (v := rec.lookup_values.get(lk.name)) is not None
                }
                assert len(expected_sids) == 1

    # Plane 3: same-catalog alias link is NOT misclassified as external.
    graph_entry = res["planes"]["graph"]
    assert all(nt["external"] is False for nt in graph_entry["nodeTables"])

    # Deleting one non-first shard dir invalidates cache reuse.
    if len(exact_entry["shards"]) > 1:
        victim = out_dir / "harbor" / exact_entry["shards"][-1]["index"]
        shutil.rmtree(victim)
        rebuilt = row_search.build_catalog_indexes(
            profile, {"harbor": tmp_path}, "harbor", out_dir,
            search_packer=engine, exact_key_packer=engine, graph_packer=engine, files=files,
        )
        assert rebuilt["rebuilt"]["exactKeys"] == ["vessel-codes"]
        assert victim.is_dir()

    # Swapping engine_id forces rebuild of all three planes even with identical Parquet files.
    engine2 = _FakeV2Engine()
    engine2.engine_id = "example.fake-engine.v3"
    swapped = row_search.build_catalog_indexes(
        profile, {"harbor": tmp_path}, "harbor", out_dir,
        search_packer=engine2, exact_key_packer=engine2, graph_packer=engine2, files=files,
    )
    assert swapped["rebuilt"] == {"search": ["vessels"], "exactKeys": ["vessel-codes"], "graph": True}

    # Publish uploads every shard digest directly and calls put_file on LocalFilesystemStorageAdapter.
    bucket_root = tmp_path / "bucket"
    put_file_calls: list[str] = []

    class _SpyLocal(LocalFilesystemStorageAdapter):
        def put_file(self, key: str, path: Path | str, **kwargs: Any) -> dict[str, Any]:
            put_file_calls.append(key)
            return super().put_file(key, path, **kwargs)

    spy = _SpyLocal(bucket_root)
    # Seed sibling catalog and browser-graph/current.json that replace_all MUST preserve.
    spy.put_bytes("v2/other-cat/current.json", b"{}")
    spy.put_bytes("v2/harbor/browser-graph/current.json", b'{"format":"compact-csr-v1"}')
    pub = publish_catalog_indexes(out_dir, "harbor", spy, prefix="v2", replace_all=True)
    assert put_file_calls
    for shard in exact_entry["shards"]:
        assert any(k.startswith(f"v2/harbor/{shard['index']}/") for k in pub["uploaded"])
    assert "v2/other-cat/current.json" in spy.list_keys("")
    assert "v2/harbor/browser-graph/current.json" in spy.list_keys("")


def test_publish_security_preflight_and_null_etag_swap(tmp_path: Path) -> None:
    cat_dir = tmp_path / "out" / "harbor"
    idx = "2" * 64
    (cat_dir / idx).mkdir(parents=True)
    (cat_dir / idx / "data.bin").write_bytes(b"payload")
    manifest = {
        "schema_version": V2_MANIFEST_SCHEMA,
        "catalog": "urn:example:harbor:catalog:public",
        "catalogSha256": "a" * 64,
        "engineId": "e",
        "capabilities": [],
        "planes": {"search": [{"index": idx}], "exactKeys": [], "graph": None},
    }
    (cat_dir / "current.json").write_bytes(json_dumps(manifest).encode("utf-8"))

    # Path traversal refused.
    bucket = LocalFilesystemStorageAdapter(tmp_path / "bucket")
    for bad_name in ("/", "../other", ".", "..", "a/b"):
        with pytest.raises(CodedError) as bad:
            publish_catalog_indexes(tmp_path / "out", bad_name, bucket, prefix="v2")
        assert bad.value.code == "DDK-INDEX-PUBLISH"
    with pytest.raises(CodedError) as bad_pfx:
        publish_catalog_indexes(tmp_path / "out", "harbor", bucket, prefix="v2/../evil")
    assert bad_pfx.value.code == "DDK-INDEX-PUBLISH"

    # Preflight refuses replace_all BEFORE uploading or swapping current.json.
    uploaded_before_fail: list[str] = []

    class _NoPurgeStorage:
        def get_bytes(self, key: str, **kwargs: Any) -> bytes:
            raise AssertionError("should not read")

        def head_object(self, key: str) -> dict[str, Any]:
            uploaded_before_fail.append(f"head:{key}")
            raise CodedError("CATALOG-OBJECT-MISSING", "missing")

        def put_bytes(self, key: str, data: bytes, **kwargs: Any) -> dict[str, Any]:
            uploaded_before_fail.append(f"put:{key}")
            return {"key": key, "etag": None}

    with pytest.raises(CodedError) as preflight:
        publish_catalog_indexes(tmp_path / "out", "harbor", _NoPurgeStorage(), prefix="v2", replace_all=True)
    assert preflight.value.code == "DDK-INDEX-PUBLISH"
    assert uploaded_before_fail == []

    # Out-of-prefix key from list_keys fails closed before any deletion.
    class _EscapingListStorage(LocalFilesystemStorageAdapter):
        def list_keys(self, prefix: str = "") -> list[str]:
            return ["v2/other-cat/" + "3" * 64 + "/x.bin"]

    with pytest.raises(CodedError) as escaped:
        publish_catalog_indexes(tmp_path / "out", "harbor", _EscapingListStorage(tmp_path / "esc"), prefix="v2", replace_all=True)
    assert escaped.value.code == "DDK-INDEX-PUBLISH"

    # Existing current.json with etag=None must NOT pass if_none_match=True.
    seen_swap_kwargs: list[dict[str, Any]] = []

    class _NullEtagStorage(LocalFilesystemStorageAdapter):
        def head_object(self, key: str) -> dict[str, Any]:
            info = super().head_object(key)
            if key.endswith("/current.json"):
                info["etag"] = None
            return info

        def put_bytes(self, key: str, data: bytes, **kwargs: Any) -> dict[str, Any]:
            if key.endswith("/current.json"):
                seen_swap_kwargs.append(dict(kwargs))
            return super().put_bytes(key, data, **kwargs)

    null_etag_bucket = _NullEtagStorage(tmp_path / "null-etag")
    null_etag_bucket.put_bytes("v2/harbor/current.json", b"{}")
    publish_catalog_indexes(tmp_path / "out", "harbor", null_etag_bucket, prefix="v2")
    assert seen_swap_kwargs and seen_swap_kwargs[0].get("if_none_match") is not True
    assert "if_match" not in seen_swap_kwargs[0]


def test_load_index_engine_instantiates_class_and_rejects_duplicate_entry_points(monkeypatch: pytest.MonkeyPatch) -> None:
    class _FakeEP:
        def __init__(self, target: Any) -> None:
            self._target = target

        def load(self) -> Any:
            return self._target

    monkeypatch.setattr(
        "ddk.index_ports.entry_points",
        lambda group, name: [_FakeEP(_FakeV2Engine)] if name == "cls-ep" else [_FakeEP(_FakeV2Engine()), _FakeEP(_FakeV2Engine())],
    )
    loaded = load_index_engine("cls-ep")
    assert isinstance(loaded, _FakeV2Engine)

    with pytest.raises(CodedError) as dup:
        load_index_engine("dup-ep")
    assert dup.value.code == "DDK-INDEX-ENGINE"


def test_descriptor_conflicts_graph_hardening_and_partitioned_parquet(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # SearchDescriptorResolver fails closed on malformed maps and conflicts.
    with pytest.raises(CodedError) as bad_map:
        SearchDescriptorResolver.resolve({"datasets": [], "searchSourceMap": ["not-a-map"]})
    assert bad_map.value.code == "CATALOG-INDEX-POLICY"

    with pytest.raises(CodedError) as bad_col:
        SearchDescriptorResolver.resolve({
            "datasets": [],
            "searchCollection": "harbor_a",
            "extensions": {"urn:ddk:search:collection": "harbor_b"},
        })
    assert bad_col.value.code == "CATALOG-INDEX-POLICY"

    with pytest.raises(CodedError) as bad_enc:
        SearchDescriptorResolver.resolve({
            "datasets": [{"alias": "vessels"}],
            "extensions": {"urn:ddk:search:source-map": {"v": {"dataset": "vessels", "keyEncoding": "raw"}}},
            "searchSourceMap": {"v": {"dataset": "vessels", "keyEncoding": "colon"}},
        })
    assert bad_enc.value.code == "CATALOG-INDEX-POLICY"

    # nulls='match' rejected fail-closed; strict temporal/weight/state validation.
    nt_v = GraphNodeTableSpec(0, False, "vessels", ("vessel_id",))
    nt_b = GraphNodeTableSpec(1, False, "berths", ("berth_id",))
    es = GraphEdgeSpec(0, "urn:rel:1", "catalog", 0, 1, ("berth_id",), ("berth_id",))
    with pytest.raises(CodedError) as bad_match:
        resolve_graph_specs(
            {"id": "urn:cat", "datasets": [{"alias": "vessels"}, {"alias": "berths"}],
             "relationships": [{"id": "urn:r", "nulls": "match", "source": {"dataset": "vessels", "fields": ["berth_id"]}, "target": {"dataset": "berths", "fields": ["berth_id"]}}]},
            {"vessels": ({"alias": "vessels"}, {"vessel_id": {}, "berth_id": {}}),
             "berths": ({"alias": "berths"}, {"berth_id": {}})},
        )
    assert bad_match.value.code == "CATALOG-GRAPH-INDEX"

    with pytest.raises(CodedError) as bad_bool:
        build_graph_streams([nt_v, nt_b], [es], lambda ds, cols: [{"vessel_id": "V1", "berth_id": "B1", "current": "false"}] if ds == "vessels" else [{"berth_id": "B1"}])
    assert bad_bool.value.code == "CATALOG-GRAPH-INDEX"

    with pytest.raises(CodedError) as bad_weight:
        build_graph_streams([nt_v, nt_b], [es], lambda ds, cols: [{"vessel_id": "V1", "berth_id": "B1", "weight": float("nan")}] if ds == "vessels" else [{"berth_id": "B1"}])
    assert bad_weight.value.code == "CATALOG-GRAPH-INDEX"

    with pytest.raises(CodedError) as bad_cap:
        build_graph_streams(
            [nt_v, nt_b],
            [es],
            lambda ds, cols: [{"vessel_id": "V1", "berth_id": "B1"}, {"vessel_id": "V2", "berth_id": "B1"}] if ds == "vessels" else [{"berth_id": "B1"}],
            edge_cap=1,
        )
    assert bad_cap.value.code == "CATALOG-GRAPH-INDEX"

    # Partitioned Parquet preserves partitionValues for Plane 3 edge/when fields (P0-3).
    part_url = "https://files.example/status=active/part-0.parquet"
    part_bytes = _parquet(berth_id=["B1"])
    vessel_bytes = _parquet(vessel_id=["V1"], berth_id=["B1"])
    part_files = _MemoryFiles({part_url: part_bytes, "vessels": vessel_bytes})

    def part_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        b_sha = sha256(part_bytes).hexdigest()
        v_sha = sha256(vessel_bytes).hexdigest()
        catalog = {
            "id": "urn:example:harbor:catalog:public",
            "datasets": [{"alias": "vessels"}, {"alias": "berths"}],
            "identities": [
                {"dataset": "vessels", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "vessel_id"}]}]},
                {"dataset": "berths", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "berth_id"}]}]},
            ],
            "representations": [
                {
                    "id": "urn:rep:berths",
                    "members": [{"path": part_url, "sha256": b_sha, "byteSize": len(part_bytes), "partitionValues": {"status": "active"}}],
                }
            ],
            "relationships": [
                {
                    "id": "urn:rel:part",
                    "match": "equal",
                    "nulls": "skip",
                    "source": {"dataset": "vessels", "fields": ["berth_id"]},
                    "target": {"dataset": "berths", "fields": ["berth_id"], "when": {"field": "status", "equals": "active"}},
                }
            ],
        }
        tables = {
            ("harbor", "vessels"): (
                {"alias": "vessels", "location": "vessels", "sha256": v_sha, "byteSize": len(vessel_bytes), "catalogSha256": "a" * 64, "binding": {"datasetId": "urn:v", "versionId": "v1"}},
                {"vessel_id": {}, "berth_id": {}},
            ),
            ("harbor", "berths"): (
                {"alias": "berths", "members": [{"path": part_url, "sha256": b_sha, "byteSize": len(part_bytes)}], "catalogSha256": "a" * 64, "binding": {"datasetId": "urn:b", "versionId": "b1", "representationId": "urn:rep:berths"}},
                {"berth_id": {}, "status": {}},
            ),
        }
        return {"harbor": catalog}, {"harbor": {"catalogSha256": "a" * 64}}, tables

    monkeypatch.setattr(row_search, "_catalog_index", part_index)
    engine = _FakeV2Engine()
    built = row_search.build_catalog_indexes(
        {"catalogs": {"harbor": {}}}, {"harbor": tmp_path}, "harbor", tmp_path / "pout",
        graph_packer=engine, files=part_files,
    )
    assert built["planes"]["graph"]["edges"] == 1

    # Non-public column in rowSearch fails closed even with skip_unrepresented_datasets=True.
    with pytest.raises(CodedError) as leaked_col:
        row_search.build_catalog_indexes(
            {
                "catalogs": {"harbor": {}},
                "rowSearch": [{"catalog": "harbor", "url": "https://index.example/harbor", "tables": [{"dataset": "vessels", "title": "secret_col", "text": []}]}],
            },
            {"harbor": tmp_path}, "harbor", tmp_path / "leak", search_packer=engine, files=part_files,
            policy=IndexRoutingPolicy(skip_unrepresented_datasets=True),
        )
    assert leaked_col.value.code == "CATALOG-ROW-SEARCH"

    # Explicit graphIndex offer failing validation MUST NOT fall back silently to raw catalog relationships.
    with pytest.raises(CodedError) as bad_graph_offer:
        row_search.build_catalog_indexes(
            {
                "catalogs": {"harbor": {}},
                "graphIndex": [
                    {
                        "catalog": "harbor",
                        "url": "https://index.example/harbor",
                        "nodeTables": [{"nodeIndex": 0, "external": False, "dataset": "vessels", "key": ["vessel_id"]}],
                        "edgeTypes": [{"edgeTypeId": 0, "id": "urn:r", "origin": "catalog", "sourceNode": 0, "targetNode": 0, "sourceWhen": {"field": "secret_col", "equals": "x"}, "targetWhen": None, "crossCatalogStub": False}],
                    }
                ],
            },
            {"harbor": tmp_path}, "harbor", tmp_path / "bgo", graph_packer=engine, files=part_files,
            policy=IndexRoutingPolicy(skip_unrepresented_datasets=True),
        )
    assert bad_graph_offer.value.code == "CATALOG-GRAPH-INDEX"


def test_federation_offers_p2_hardening_and_refresh_left_out(
    federation: Any,  # noqa: F811
    tmp_path: Path,
) -> None:
    tables = {("harbor", "vessels"): ({"alias": "vessels"}, dict.fromkeys(["a", "b", "c"]))}
    with pytest.raises(CodedError):
        resolve_exact_key_index(
            [{"catalog": "harbor", "url": "https://index.example/harbor", "tables": [
                {"dataset": "vessels", "lookupIndexes": [{"name": "bad", "fields": ["a", "b"], "keyEncoding": "raw", "cardinality": "one-to-one"}]}
            ]}],
            tables,
        )
    with pytest.raises(CodedError):
        resolve_row_search(
            [{"catalog": "harbor", "url": "https://index.example/harbor", "schemaVersion": "unknown-v99", "tables": [{"dataset": "vessels", "title": "a", "text": []}]}],
            tables,
        )
    with pytest.raises(CodedError):
        resolve_graph_index(
            [{"catalog": "harbor", "url": "https://index.example/harbor", "nodeTables": [
                {"nodeIndex": 0, "external": True, "catalog": "ext", "dataset": "items", "key": ["a"]},
                {"nodeIndex": 1, "external": False, "dataset": "vessels", "key": ["a"]},
            ], "edgeTypes": [
                {"edgeTypeId": 0, "id": "urn:r", "origin": "federation", "sourceNode": 0, "targetNode": 1, "sourceWhen": None, "targetWhen": None, "crossCatalogStub": False}
            ]}],
            tables,
        )
    with pytest.raises(CodedError):
        resolve_graph_index(
            [{"catalog": "harbor", "url": "https://index.example/harbor", "nodeTables": [
                {"nodeIndex": 0, "external": False, "dataset": "vessels", "key": ["a"]},
            ], "edgeTypes": [
                {"edgeTypeId": 0, "id": "urn:dup", "origin": "catalog", "sourceNode": 0, "targetNode": 0, "sourceWhen": None, "targetWhen": None, "crossCatalogStub": False},
                {"edgeTypeId": 1, "id": "urn:dup", "origin": "catalog", "sourceNode": 0, "targetNode": 0, "sourceWhen": None, "targetWhen": None, "crossCatalogStub": False},
            ]}],
            tables,
        )

    # Real end-to-end refresh_published_federation leftOut test for exactKeyIndex and graphIndex.
    from ddk.federation_publish import publish_federation
    from ddk.publication import ExpectedPointer
    from test_federation import BASE, URL, _publish_catalog_to_store, refresh_published_federation

    profile, peers, store = federation
    fetch = lambda url: store.get_bytes(url.removeprefix(BASE))
    notes = _publish_catalog_to_store(
        store, tmp_path / "notes-1", "notes", rows={"code": ["A"], "text": ["x"]}, parquet_filename="1.parquet"
    )
    offer_exact = {
        "catalog": "notes",
        "url": "https://index.example/notes",
        "tables": [
            {
                "dataset": "notes",
                "hashShardCount": 2,
                "shardHashAlgorithm": "sha256_be_u32_mod",
                "lookupIndexes": [{"name": "by_text", "fields": ["text"], "keyEncoding": "raw", "cardinality": "one-to-many"}],
                "payloadFields": ["code", "text"],
            }
        ],
    }
    offer_graph = {
        "catalog": "notes",
        "url": "https://index.example/notes",
        "schemaVersion": "ddk-graph-index-v1",
        "nodeTables": [{"nodeIndex": 0, "external": False, "dataset": "notes", "key": ["code"]}],
        "edgeTypes": [
            {
                "edgeTypeId": 0,
                "id": "urn:example:notes:self",
                "origin": "catalog",
                "sourceNode": 0,
                "targetNode": 0,
                "sourceWhen": {"field": "text", "equals": "x"},
                "targetWhen": None,
                "crossCatalogStub": False,
            }
        ],
    }
    offer_bg = {
        "catalog": "notes",
        "url": "https://index.example/notes/browser-graph/current.json",
        "format": "compact-csr-v1",
        "maxBytes": 16_777_216,
    }
    fed_profile = {
        **profile,
        "catalogs": {**profile["catalogs"], "notes": notes},
        "exactKeyIndex": [offer_exact],
        "graphIndex": [offer_graph],
        "browserGraph": [offer_bg],
    }
    publish_federation(
        fed_profile, {**peers, "notes": tmp_path / "notes-1"}, storage=store,
        expected_pointer=ExpectedPointer.absent(), read_public=fetch,
    )
    _publish_catalog_to_store(
        store, tmp_path / "notes-2", "notes", rows={"code": ["A"]}, parquet_filename="2.parquet"
    )
    receipt = refresh_published_federation(
        URL, tmp_path / "refreshed", fetch=fetch, storage=store, allowed_origins=[BASE.rstrip("/")]
    )
    assert receipt["status"] == "published"
    assert "exactKeyIndex: notes" in receipt["leftOut"]
    assert "graphIndex: notes" in receipt["leftOut"]
    assert "browserGraph: notes" not in receipt["leftOut"]


def test_r2_s3_list_keys_bounds_put_file_and_cli_edge_cap(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from ddk.catalog_access import CatalogError
    from ddk.platform import R2S3StorageAdapter

    class _LoopClient:
        def __init__(self, responses: list[dict[str, Any]]) -> None:
            self._responses = responses
            self._idx = 0
            self.uploaded: list[tuple[str, str, str, dict[str, Any]]] = []

        def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
            resp = self._responses[min(self._idx, len(self._responses) - 1)]
            self._idx += 1
            return resp

        def upload_file(self, filename: str, bucket: str, key: str, ExtraArgs: dict[str, Any]) -> None:
            self.uploaded.append((filename, bucket, key, ExtraArgs))

    # Duplicate continuation token stops cleanly instead of looping forever.
    dup_client = _LoopClient([
        {"Contents": [{"Key": "v2/harbor/a"}], "IsTruncated": True, "NextContinuationToken": "tok-1"},
        {"Contents": [{"Key": "v2/harbor/b"}], "IsTruncated": True, "NextContinuationToken": "tok-1"},
    ])
    adapter = R2S3StorageAdapter(bucket="idx-bucket", endpoint_url="https://r2.example", client=dup_client)
    with pytest.raises(CatalogError) as dup_err:
        adapter.list_keys("v2/harbor/")
    assert dup_err.value.code == "CATALOG-STORAGE-IO"

    # max_pages bound stops runaway pagination.
    page_client = _LoopClient([
        {"Contents": [{"Key": "v2/harbor/a"}], "IsTruncated": True, "NextContinuationToken": "t1"},
        {"Contents": [{"Key": "v2/harbor/b"}], "IsTruncated": True, "NextContinuationToken": "t2"},
    ])
    adapter_pages = R2S3StorageAdapter(bucket="idx-bucket", endpoint_url="https://r2.example", client=page_client)
    with pytest.raises(CatalogError) as page_err:
        adapter_pages.list_keys("v2/harbor/", max_pages=1)
    assert page_err.value.code == "CATALOG-STORAGE-IO"

    # Multipart put_file forwards ContentType and CacheControl via ExtraArgs.
    blob = tmp_path / "shard.bin"
    blob.write_bytes(b"hello-world")
    res = adapter.put_file(
        "v2/harbor/shard.bin",
        blob,
        content_type="application/octet-stream",
        cache_control="public, max-age=31536000, immutable",
    )
    assert res["bytes"] == 11
    assert dup_client.uploaded == [
        (str(blob), "idx-bucket", "v2/harbor/shard.bin", {"ContentType": "application/octet-stream", "CacheControl": "public, max-age=31536000, immutable"})
    ]

    # Real CLI index-build --edge-cap enforces edge cap and returns error exit code 3.
    v_bytes = _parquet(vessel_id=["V1", "V2"], berth_id=["B1", "B1"])
    b_bytes = _parquet(berth_id=["B1"])
    raw_files = {"vessels": v_bytes, "berths": b_bytes}

    def cap_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        catalog = {
            "id": "urn:example:harbor:catalog:public",
            "datasets": [{"alias": "vessels"}, {"alias": "berths"}],
            "identities": [
                {"dataset": "vessels", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "vessel_id"}]}]},
                {"dataset": "berths", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "berth_id"}]}]},
            ],
            "relationships": [
                {"id": "urn:rel:cap", "match": "equal", "nulls": "skip", "source": {"dataset": "vessels", "fields": ["berth_id"]}, "target": {"dataset": "berths", "fields": ["berth_id"]}},
            ],
        }
        tables = {
            ("harbor", ds): (
                {"alias": ds, "location": ds, "sha256": sha256(data).hexdigest(), "byteSize": len(data), "catalogSha256": "a" * 64, "binding": {"datasetId": f"urn:{ds}", "versionId": "v1"}},
                dict.fromkeys(pq.read_schema(BytesIO(data)).names),
            )
            for ds, data in raw_files.items()
        }
        return {"harbor": catalog}, {"harbor": {"catalogSha256": "a" * 64}}, tables

    monkeypatch.setattr(row_search, "_catalog_index", cap_index)
    monkeypatch.setattr(row_search, "PublicFiles", lambda: _MemoryFiles(raw_files))
    mod = ModuleType("cli_cap_engine")
    mod.engine = _FakeV2Engine()  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "cli_cap_engine", mod)
    profile_path = tmp_path / "cap-profile.json"
    profile_path.write_text(json_dumps({"catalogs": {"harbor": {}}}))
    rc = cli.main([
        "index-build",
        str(profile_path),
        "--catalog", "harbor",
        "--peer-catalog", f"harbor={tmp_path}",
        "--engine", "cli_cap_engine",
        "--output", str(tmp_path / "cap-out"),
        "--edge-cap", "1",
    ])
    assert rc == 3
    report = parse_json(capsys.readouterr().out.encode("utf-8"))
    assert report["operationalErrors"][0]["code"] == "CATALOG-GRAPH-INDEX"

    # Explicit olap_only policy excludes a table from all three planes.
    olap_res = row_search.build_catalog_indexes(
        {"catalogs": {"harbor": {}}, "rowSearch": [{"catalog": "harbor", "url": "https://index.example/harbor", "tables": [{"dataset": "vessels", "title": "vessel_id", "text": []}]}]},
        {"harbor": tmp_path}, "harbor", tmp_path / "olap-out",
        search_packer=mod.engine, graph_packer=mod.engine, files=_MemoryFiles(raw_files),
        policy=IndexRoutingPolicy(explicit_planes={"vessels": ("olap_only",)}),
    )
    assert olap_res["planes"]["search"] == []
    assert olap_res["planes"]["graph"] is None
    assert "vessels" in olap_res["olapOnly"]


def test_wave1a_nits_opted_in_edge_cap_and_multicolumn_lookup_key_encoding(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # NIT-1: opted-in giant dataset preceding a small dataset must not trip edge_cap on the small dataset,
    # and build_catalog_indexes must normalize URN/alias entries in policy.edge_cap_opt_in.
    nt_giant = GraphNodeTableSpec(0, False, "giant", ("gid",))
    nt_small = GraphNodeTableSpec(1, False, "small", ("sid",))
    nt_target = GraphNodeTableSpec(2, False, "targets", ("tid",))
    es_giant = GraphEdgeSpec(0, "urn:rel:giant", "catalog", 0, 2, ("tid",), ("tid",))
    es_small = GraphEdgeSpec(1, "urn:rel:small", "catalog", 1, 2, ("tid",), ("tid",))
    rows_by_ds = {
        "giant": [{"gid": "G1", "tid": "T1"}, {"gid": "G2", "tid": "T1"}],
        "small": [{"sid": "S1", "tid": "T1"}],
        "targets": [{"tid": "T1"}],
    }
    nodes, edges = build_graph_streams(
        [nt_giant, nt_small, nt_target],
        [es_giant, es_small],
        lambda ds, cols: rows_by_ds[ds],
        edge_cap=1,
        edge_cap_opt_in={"giant"},
    )
    assert len(nodes) == 4
    assert len(edges) == 3

    parquet_files = {
        "giant": _parquet(gid=["G1", "G2"], tid=["T1", "T1"]),
        "small": _parquet(sid=["S1"], tid=["T1"]),
        "targets": _parquet(tid=["T1"]),
    }

    def urn_opt_in_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        catalog = {
            "id": "urn:example:harbor:catalog:public",
            "datasets": [
                {"alias": "giant", "id": "urn:example:harbor:dataset:giant"},
                {"alias": "small", "id": "urn:example:harbor:dataset:small"},
                {"alias": "targets", "id": "urn:example:harbor:dataset:targets"},
            ],
            "identities": [
                {"dataset": "giant", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "gid"}]}]},
                {"dataset": "small", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "sid"}]}]},
                {"dataset": "targets", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "tid"}]}]},
            ],
            "relationships": [
                {"id": "urn:rel:giant", "match": "equal", "nulls": "skip", "source": {"dataset": "giant", "fields": ["tid"]}, "target": {"dataset": "targets", "fields": ["tid"]}},
                {"id": "urn:rel:small", "match": "equal", "nulls": "skip", "source": {"dataset": "small", "fields": ["tid"]}, "target": {"dataset": "targets", "fields": ["tid"]}},
            ],
        }
        tables = {
            ("harbor", ds): (
                {"alias": ds, "location": ds, "sha256": sha256(data).hexdigest(), "byteSize": len(data), "catalogSha256": "a" * 64, "binding": {"datasetId": f"urn:example:harbor:dataset:{ds}", "versionId": "v1"}},
                dict.fromkeys(pq.read_schema(BytesIO(data)).names),
            )
            for ds, data in parquet_files.items()
        }
        return {"harbor": catalog}, {"harbor": {"catalogSha256": "a" * 64}}, tables

    monkeypatch.setattr(row_search, "_catalog_index", urn_opt_in_index)
    engine = _FakeV2Engine()
    built = row_search.build_catalog_indexes(
        {"catalogs": {"harbor": {}}},
        {"harbor": tmp_path},
        "harbor",
        tmp_path / "opt-in-out",
        graph_packer=engine,
        files=_MemoryFiles(parquet_files),
        policy=IndexRoutingPolicy(
            edge_cap=1,
            edge_cap_opt_in=frozenset({"urn:example:harbor:dataset:giant"}),
        ),
    )
    assert built["planes"]["graph"]["edges"] == 3

    # NIT-2: multi-column lookup keys reject 'raw' and 'hex' in _normalize_lookup_keys.
    for bad_encoding in ("raw", "hex"):
        with pytest.raises(CodedError) as bad_enc:
            SearchDescriptorResolver.resolve({
                "datasets": [{"alias": "vessel-codes"}],
                "extensions": {
                    LOOKUP_KEYS_EXT: [
                        {
                            "dataset": "vessel-codes",
                            "fields": ["scheme", "external_code"],
                            "keyEncoding": bad_encoding,
                        }
                    ]
                },
            })
        assert bad_enc.value.code == "CATALOG-INDEX-POLICY"

    # NIT-3: put_file unlinks its temp file when os.replace raises.
    src_file = tmp_path / "src.bin"
    src_file.write_bytes(b"payload")
    adapter = LocalFilesystemStorageAdapter(tmp_path / "put-fail-bucket")

    def _boom(_src: Path, _dst: Path) -> None:
        raise OSError("replace failed")

    monkeypatch.setattr("ddk.platform.os.replace", _boom)
    with pytest.raises(OSError, match="replace failed"):
        adapter.put_file("idx/item.bin", src_file)
    assert list((tmp_path / "put-fail-bucket").rglob(".put-*")) == []


def test_reusing_primary_keys_keeps_filtered_and_secondary_targets_separate() -> None:
    nodes = [GraphNodeTableSpec(i, False, name, ("id",)) for i, name in enumerate(("sources", "targets"))]
    specs = [
        GraphEdgeSpec(0, "urn:primary", "catalog", 0, 1, ("ref",), ("id",)),
        GraphEdgeSpec(1, "urn:filtered", "catalog", 0, 1, ("ref",), ("id",),
                      target_when={"field": "visible", "equals": True}),
        GraphEdgeSpec(2, "urn:secondary", "catalog", 0, 1, ("ref",), ("group",)),
    ]
    rows = {
        "sources": [{"id": "s", "ref": "a"}],
        "targets": [{"id": value, "group": "a", "visible": False} for value in ("a", "b", "a", "b")],
    }
    registered, edges = build_graph_streams(nodes, specs, lambda name, cols: rows[name])
    assert [(e.edge_type_id, registered[e.dst_node_id].key) for e in edges] == [
        (0, ("a",)), (2, ("a",)), (2, ("b",)),
    ]


def test_a_graph_offer_joins_by_the_declared_columns_or_not_at_all() -> None:
    catalog = {
        "id": "urn:cat",
        "datasets": [{"alias": "vessels"}, {"alias": "berths"}],
        "relationships": [{"id": "urn:rel:home", "nulls": "skip", "source": {"dataset": "vessels", "fields": ["home"]},
                           "target": {"dataset": "berths", "fields": ["id"]}}],
    }
    tables = {"vessels": ({"alias": "vessels"}, {"id": {}, "home": {}}), "berths": ({"alias": "berths"}, {"id": {}})}

    def edge(edge_id: str, origin: str, first: str, second: str) -> Any:
        offer = {
            "nodeTables": [{"nodeIndex": at, "external": False, "dataset": name, "key": ["id"]}
                           for at, name in enumerate((first, second))],
            "edgeTypes": [{"edgeTypeId": 0, "id": edge_id, "origin": origin, "sourceNode": 0, "targetNode": 1,
                           "sourceWhen": None, "targetWhen": None, "crossCatalogStub": False}],
        }
        [found] = resolve_graph_specs(catalog, tables, graph_offer=offer)[1]
        return found.source_fields, found.target_fields

    assert edge("urn:rel:home", "catalog", "vessels", "berths") == (("home",), ("id",))
    assert edge("urn:rel:home", "catalog", "berths", "vessels") == (("id",), ("home",))
    # Both tables have an `id`, and joining on it would link rows that have nothing to do with each other.
    for edge_id, origin, first in (("urn:rel:worked-out", "derived", "vessels"), ("urn:rel:home", "catalog", "other")):
        with pytest.raises(CodedError) as refused:
            edge(edge_id, origin, first, "berths")
        assert refused.value.code == "CATALOG-GRAPH-INDEX"


def test_a_list_column_joins_only_item_by_item() -> None:
    catalog = {
        "id": "urn:cat",
        "datasets": [{"alias": "bills"}, {"alias": "committees"}],
        "identities": [{"dataset": name, "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "id"}]}]}
                       for name in ("bills", "committees")],
        "relationships": [{"id": "urn:rel:referred", "nulls": "skip",
                           "source": {"dataset": "bills", "paths": [[{"field": "referred"}, {"each": True}]]},
                           "target": {"dataset": "committees", "paths": [[{"field": "id"}]]}}],
    }
    tables = {name: ({"alias": name}, {"id": "string"}) for name in ("bills", "committees")}
    offer = {
        "nodeTables": [{"nodeIndex": at, "external": False, "dataset": name, "key": ["id"]}
                       for at, name in enumerate(("bills", "committees"))],
        "edgeTypes": [{"edgeTypeId": 0, "id": "urn:rel:referred", "origin": "catalog", "sourceNode": 0, "targetNode": 1,
                       "sourceWhen": None, "targetWhen": None, "crossCatalogStub": False}],
    }
    lists = {"bills": {"referred"}}
    for chosen in (offer, None):
        [found] = resolve_graph_specs(catalog, tables, graph_offer=chosen, list_columns=lists)[1]
        assert (found.source_fields, found.source_each) == (("referred",), True)

    def refused(**changed: Any) -> None:
        with pytest.raises(CodedError) as error:
            resolve_graph_specs(catalog, tables, **{"graph_offer": offer, "list_columns": lists, **changed})
        assert error.value.code == "CATALOG-GRAPH-INDEX"

    # A list that is not public stays out, and a list is never a key or a condition.
    refused(list_columns=None)
    refused(graph_offer={**offer, "nodeTables": [{**offer["nodeTables"][0], "key": ["referred"]}, offer["nodeTables"][1]]})
    refused(graph_offer={**offer, "edgeTypes": [{**offer["edgeTypes"][0], "sourceWhen": {"field": "referred", "equals": "x"}}]})
    catalog["relationships"][0]["source"] = {"dataset": "bills", "paths": [[{"field": "referred"}]]}
    refused()


def test_only_whole_public_lists_of_single_values_can_be_joined() -> None:
    text = {"logicalType": "string"}
    properties = [
        {"name": "open", "logicalType": "array", "items": text},
        {"name": "withheld", "logicalType": "array", "items": text},
        {"name": "ungranted", "logicalType": "array", "items": text},
        {"name": "records", "logicalType": "array", "items": {"logicalType": "object", "properties": [{"name": "id", **text}]}},
        {"name": "single", **text},
    ]
    paths = [[{"field": "single"}]]
    for name in ("open", "withheld", "records"):
        paths += [[{"field": name}], [{"field": name}, {"each": True}]]
    catalog = {
        "audience": "public",
        "datasets": [{"alias": "bills", "withheldColumns": ["withheld"]}, {"alias": "secret", "disclosure": "withheld"}],
        "extensions": {"urn:ddk:catalog:assembly": {
            "datasetDefinitions": {"bills": {"properties": properties}, "secret": {"properties": properties}},
            "disclosedDefinitionPaths": {"bills": paths, "secret": paths},
        }},
    }
    assert row_search._public_list_columns(catalog) == {"bills": {"open"}}


def test_an_index_records_how_each_link_joins_and_a_changed_link_is_built_again(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    raw = _parquet(id=["A", "B"], home=["B", "A"], other=["A", "A"], tags=[["A", "B"], []], end_year=[1990, None])
    link = {"id": "urn:rel:home", "match": "equal", "nulls": "skip", "meaning": "Where it lives.",
            "source": {"dataset": "ships", "paths": [[{"field": "home"}]]},
            "target": {"dataset": "ships", "paths": [[{"field": "id"}]]}}
    text = {"logicalType": "string"}
    definition = {"properties": [{"name": "tags", "logicalType": "array", "items": text},
                                 *({"name": name, **text} for name in ("id", "home", "other"))]}
    catalog = {
        "id": "urn:cat", "audience": "public", "datasets": [{"alias": "ships"}],
        "identities": [{"dataset": "ships", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "id"}]}]}],
        "relationships": [link],
        "extensions": {"urn:ddk:catalog:assembly": {
            "datasetDefinitions": {"ships": definition},
            "disclosedDefinitionPaths": {"ships": [[{"field": "tags"}], [{"field": "tags"}, {"each": True}],
                                                   *([{"field": name}] for name in ("id", "home", "other"))]},
        }},
    }
    node = {"alias": "ships", "location": "ships", "sha256": sha256(raw).hexdigest(), "byteSize": len(raw),
            "catalogSha256": "a" * 64, "binding": {"datasetId": "urn:ships", "versionId": "v1"}}
    monkeypatch.setattr(row_search, "_catalog_index", lambda *_: (
        {"harbor": catalog}, {"harbor": {"catalogSha256": "a" * 64}},
        {("harbor", "ships"): (node, {**dict.fromkeys(("id", "home", "other"), "string"), "end_year": "integer"})},
    ))

    def build() -> tuple[Any, bool]:
        made = row_search.build_catalog_indexes(
            {"catalogs": {"harbor": {}}}, {"harbor": tmp_path}, "harbor", tmp_path / "out",
            graph_packer=_FakeV2Engine(), files=_MemoryFiles({"ships": raw}))
        return made["planes"]["graph"], made["rebuilt"]["graph"]

    graph, rebuilt = build()
    assert rebuilt
    assert [node["live"] for node in graph["nodeTables"]] == [False]
    [edge] = graph["edgeTypes"]
    assert edge["link"] == {name: link[name] for name in ("source", "target", "match", "nulls")}

    assert graph["nodeTables"][0]["edgeColumns"] == ["end_year"]
    assert graph["linksLeftOut"] == []

    link["meaning"] = "Said better."
    assert build() == (graph, False)

    # A link the graph can't use is named, and needs no new graph.
    named = {**link, "id": "urn:rel:named", "match": "casefold"}
    catalog["relationships"].append(named)
    assert build() == ({**graph, "linksLeftOut": [{"id": "urn:rel:named", "link": {**edge["link"], "match": "casefold"}}]}, False)
    catalog["relationships"].remove(named)

    # The link keeps its id and the file is the same, but other rows are joined.
    link["source"] = {"dataset": "ships", "paths": [[{"field": "other"}]]}
    changed, rebuilt = build()
    assert rebuilt and changed["edgeTypes"][0]["link"]["source"] == link["source"]

    link["source"] = {"dataset": "ships", "paths": [[{"field": "tags"}, {"each": True}]]}
    listed, rebuilt = build()
    assert rebuilt and listed["edges"] == 2


def test_conduit_guard_representation_row_counts_and_sentinel_weights(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Catalog-agnostic star-schema conduit guard, rowCount cap routing, and sentinel weight handling."""
    from ddk.graph_index import detect_conduit_node_indices
    from ddk.index_policy import representation_row_counts

    star_catalog: dict[str, Any] = {
        "id": "urn:example:fleet:catalog:public",
        "datasets": [
            {"alias": "hub", "id": "urn:example:fleet:dataset:hub"},
            {"alias": "huge", "id": "urn:example:fleet:dataset:huge"},
            {"alias": "spoke-a", "id": "urn:example:fleet:dataset:spoke-a"},
            {"alias": "spoke-b", "id": "urn:example:fleet:dataset:spoke-b"},
            {"alias": "spoke-c", "id": "urn:example:fleet:dataset:spoke-c"},
            {"alias": "detail", "id": "urn:example:fleet:dataset:detail"},
        ],
        "versions": [
            {"id": f"urn:v:{name}", "dataset": f"urn:example:fleet:dataset:{name}"}
            for name in ("hub", "huge", "spoke-a", "spoke-b", "spoke-c", "detail")
        ],
        "representations": [
            {"id": "urn:r:hub", "version": "urn:v:hub", "rowCount": 2},
            {"id": "urn:r:huge", "version": "urn:v:huge", "rowCount": 6_000_000},
            {"id": "urn:r:spoke-a", "version": "urn:v:spoke-a", "rowCount": 2},
            {"id": "urn:r:spoke-b", "version": "urn:v:spoke-b", "rowCount": 2},
            {"id": "urn:r:spoke-c", "version": "urn:v:spoke-c", "rowCount": 2},
            {"id": "urn:r:detail", "version": "urn:v:detail", "rowCount": 2},
        ],
        "identities": [
            {"dataset": "hub", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "hub_id"}]}]},
            {"dataset": "huge", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "huge_id"}]}]},
            {"dataset": "spoke-a", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "a_id"}]}]},
            {"dataset": "spoke-b", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "b_id"}]}]},
            {"dataset": "spoke-c", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "c_id"}]}]},
            {"dataset": "detail", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "d_id"}]}]},
        ],
        "relationships": [
            {"id": "urn:rel:a-hub", "match": "equal", "nulls": "skip", "source": {"dataset": "spoke-a", "fields": ["hub_id"]}, "target": {"dataset": "hub", "fields": ["hub_id"]}},
            {"id": "urn:rel:b-hub", "match": "equal", "nulls": "skip", "source": {"dataset": "spoke-b", "fields": ["hub_id"]}, "target": {"dataset": "hub", "fields": ["hub_id"]}},
            {"id": "urn:rel:c-hub", "match": "equal", "nulls": "skip", "source": {"dataset": "spoke-c", "fields": ["hub_id"]}, "target": {"dataset": "hub", "fields": ["hub_id"]}},
            {"id": "urn:rel:huge-hub", "match": "equal", "nulls": "skip", "source": {"dataset": "huge", "fields": ["hub_id"]}, "target": {"dataset": "hub", "fields": ["hub_id"]}},
            {"id": "urn:rel:detail-a", "match": "equal", "nulls": "skip", "source": {"dataset": "detail", "fields": ["a_id"]}, "target": {"dataset": "spoke-a", "fields": ["a_id"]}},
        ],
        "extensions": {
            "urn:ddk:search:source-map": {
                "spoke-a": {"dataset": "spoke-a"},
            }
        },
    }

    assert representation_row_counts(star_catalog)["huge"] == 6_000_000

    parquet_files = {
        "hub": _parquet(hub_id=["H1", "H2"]),
        "huge": _parquet(huge_id=["X1"], hub_id=["H1"]),
        "spoke-a": _parquet(a_id=["A1", "A2"], hub_id=["H1", "H2"]),
        "spoke-b": _parquet(b_id=["B1"], hub_id=["H1"]),
        "spoke-c": _parquet(c_id=["C1"], hub_id=["H1"]),
        "detail": _parquet(d_id=["D1", "D2"], a_id=["A1", "A2"], weight=[-88, 1]),
    }

    def star_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        tables = {
            ("fleet", ds): (
                {
                    "alias": ds,
                    "location": ds,
                    "sha256": sha256(data).hexdigest(),
                    "byteSize": len(data),
                    "catalogSha256": "b" * 64,
                    "binding": {"datasetId": f"urn:example:fleet:dataset:{ds}", "versionId": "v1"},
                },
                dict.fromkeys(pq.read_schema(BytesIO(data)).names),
            )
            for ds, data in parquet_files.items()
        }
        return {"fleet": star_catalog}, {"fleet": {"catalogSha256": "b" * 64}}, tables

    monkeypatch.setattr(row_search, "_catalog_index", star_index)

    # 1. Default fsgx_conduit mode: auto-routes `huge` (> 5M declared rowCount) to olap_only,
    #    marks `hub` nodes with hub_class=1 (non-hub=0), and encodes sentinel weight -88 as NaN.
    import struct
    from ddk.row_search import _crc32c

    def _write_test_fsgx(
        output_dir: Path,
        *,
        scope: str = "public",
        graph_bytes: bytes = b"graph-bytes",
        manifest_scope: Any = "__MATCH__",
        hdr_bytes_override: Any = None,
        corrupt_crc: bool = False,
        bad_graph_sha: bool = False,
        include_asset: bool = True,
    ) -> dict[str, Any]:
        g_sha = sha256(graph_bytes).hexdigest()
        (output_dir / "graph.bin").write_bytes(graph_bytes)
        hdr_obj = {
            "audienceScope": scope,
            "format": "graph_ext_meta_v1",
            "graphSha256": ("0" * 64 if bad_graph_sha else g_sha),
            "halfEdges": 0,
            "nodes": 0,
            "schemaVersion": 1,
            "sections": {},
        }
        hdr_raw = json.dumps(hdr_obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
        crc = (_crc32c(hdr_raw) ^ 1) if corrupt_crc else _crc32c(hdr_raw)
        fsgx_bytes = struct.pack("<8sII", b"FSGX0001", len(hdr_raw), crc) + hdr_raw
        fsgx_path = output_dir / "graph_ext_meta.fsgx"
        fsgx_path.write_bytes(fsgx_bytes)
        f_sha = sha256(fsgx_bytes).hexdigest()
        payload: dict[str, Any] = {
            "fsgxAudienceScope": scope if manifest_scope == "__MATCH__" else manifest_scope,
            "fsgxHeaderBytes": (16 + len(hdr_raw)) if hdr_bytes_override is None else hdr_bytes_override,
            "assets": {
                "graph": {"url": "graph.bin", "sha256": f"sha256:{g_sha}"},
                **({"graphExtMeta": {"url": "graph_ext_meta.fsgx", "sha256": f"sha256:{f_sha}"}} if include_asset else {}),
            },
        }
        return payload

    class _FsgxCapturingEngine(_FakeV2Engine):
        def __init__(self, **fsgx_opts: Any) -> None:
            super().__init__()
            self._fsgx_opts = fsgx_opts

        def pack_graph(
            self,
            catalog_id: str,
            node_tables: Any,
            nodes: Any,
            edge_specs: Any,
            edges: Any,
            output_dir: Path,
        ) -> dict[str, Any]:
            res = super().pack_graph(catalog_id, node_tables, nodes, edge_specs, edges, output_dir)
            (output_dir / "graph.json").write_text(
                json_dumps(_write_test_fsgx(output_dir, **self._fsgx_opts)),
                encoding="utf-8",
            )
            return res

    # Also include a standalone non-graph table (P1-1: rowCount <= edge_cap must NOT enter csr_graph).
    star_catalog["datasets"].append({"alias": "orphan", "id": "urn:example:fleet:dataset:orphan"})
    star_catalog["versions"].append({"id": "urn:v:orphan", "dataset": "urn:example:fleet:dataset:orphan"})
    star_catalog["representations"].append({"id": "urn:r:orphan", "version": "urn:v:orphan", "rowCount": 100})
    parquet_files["orphan"] = _parquet(note=["x"])
    parquet_files["detail"] = _parquet(d_id=["D1", "D2", "D3"], a_id=["A1", "A2", "A1"], weight=[-88.0, -55.0, 1.0])

    eng = _FsgxCapturingEngine()
    built = row_search.build_catalog_indexes(
        {"catalogs": {"fleet": {}}},
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "fsgx-out",
        graph_packer=eng,
        files=_MemoryFiles(parquet_files),
        policy=IndexRoutingPolicy(conduit_in_rel_threshold=3),
    )
    assert "huge" in built["olapOnly"]
    assert "orphan" in built["olapOnly"]  # P1-1 regression
    assert built["conduitDatasets"] == ["hub"]
    g_manifest = built["planes"]["graph"]
    assert g_manifest["conduitNodeTables"] == ["hub"]
    assert g_manifest["fsgxAudienceScope"] == "public"
    assert type(g_manifest["fsgxHeaderBytes"]) is int and g_manifest["fsgxHeaderBytes"] > 16
    assert "huge" not in {nt["dataset"] for nt in g_manifest["nodeTables"]}
    assert "orphan" not in {nt["dataset"] for nt in g_manifest["nodeTables"]}

    _, nt_list, n_list, es_list, e_list = eng.graph_calls[0]
    hub_idx = next(nt.node_index for nt in nt_list if nt.dataset == "hub")
    assert all(n.hub_class == 1 for n in n_list if n.node_index == hub_idx)
    assert all(n.hub_class == 0 for n in n_list if n.node_index != hub_idx)
    sent_edges = [e for e in e_list if e.sentinel_code is not None]
    assert sorted(e.sentinel_code for e in sent_edges) == [-88, -55]  # P1-4 + P2-3
    assert all(e.fsgx_weight is not None and e.fsgx_weight != e.fsgx_weight for e in sent_edges)
    assert all(e.weight == 0.0 for e in sent_edges)

    # Leaving a hub out renumbers the tables. What the index says about them follows, and every dropped link is named.
    without_hub = row_search.build_catalog_indexes(
        {"catalogs": {"fleet": {}}},
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "no-hub-out",
        graph_packer=_FakeV2Engine(),
        files=_MemoryFiles(parquet_files),
        policy=IndexRoutingPolicy(conduit_in_rel_threshold=3, conduit_mode="exclude_from_graph"),
    )["planes"]["graph"]
    assert {nt["dataset"]: nt["edgeColumns"] for nt in without_hub["nodeTables"]} == {"spoke-a": [], "detail": ["weight"]}
    assert [edge["id"] for edge in without_hub["edgeTypes"]] == ["urn:rel:detail-a"]
    assert {link["id"] for link in without_hub["linksLeftOut"]} == {
        "urn:rel:a-hub", "urn:rel:b-hub", "urn:rel:c-hub", "urn:rel:huge-hub"}

    # P1-3: caller edge_counts keyed by dataset ID overrides representation.rowCount without conflict.
    override_eng = _FakeV2Engine()
    override_built = row_search.build_catalog_indexes(
        {"catalogs": {"fleet": {}}},
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "override-out",
        graph_packer=override_eng,
        files=_MemoryFiles(parquet_files),
        edge_counts={"urn:example:fleet:dataset:huge": 1},
        policy=IndexRoutingPolicy(conduit_in_rel_threshold=3),
    )
    assert "huge" in {nt["dataset"] for nt in override_built["planes"]["graph"]["nodeTables"]}

    # P2-1: changing sentinel_codes invalidates graph_source_digest and triggers rebuild.
    rebuilt_sent = row_search.build_catalog_indexes(
        {"catalogs": {"fleet": {}}},
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "fsgx-out",
        graph_packer=_FsgxCapturingEngine(),
        files=_MemoryFiles(parquet_files),
        policy=IndexRoutingPolicy(
            conduit_in_rel_threshold=3,
            sentinel_codes=frozenset({-44, -55, -66, -77, -88, -99, -100}),
        ),
    )
    assert rebuilt_sent["rebuilt"]["graph"] is True

    # P1-5: Fail-closed on non-public scope, bool hdr_bytes, missing asset, corrupt CRC, bad graphSha256.
    for bad_label, bad_opts in (
        ("enclave_scope", {"scope": "enclave_private"}),
        ("manifest_mismatch", {"scope": "enclave_private", "manifest_scope": "public"}),
        ("bool_hdr_bytes", {"hdr_bytes_override": True}),
        ("missing_asset", {"include_asset": False}),
        ("corrupt_crc", {"corrupt_crc": True}),
        ("bad_graph_sha", {"bad_graph_sha": True}),
    ):
        with pytest.raises(CodedError) as exc_info:
            row_search.build_catalog_indexes(
                {"catalogs": {"fleet": {}}},
                {"fleet": tmp_path},
                "fleet",
                tmp_path / f"priv-{bad_label}",
                graph_packer=_FsgxCapturingEngine(**bad_opts),
                files=_MemoryFiles(parquet_files),
                policy=IndexRoutingPolicy(conduit_in_rel_threshold=3),
            )
        assert exc_info.value.code == "CATALOG-GRAPH-INDEX", bad_label

    # 3. P1-2: exclude_from_graph drops conduit nodes even when they have outgoing edges to non-conduits.
    star_out = json.loads(json.dumps(star_catalog))
    star_out["relationships"].append(
        {"id": "urn:rel:hub-a", "match": "equal", "nulls": "skip", "source": {"dataset": "hub", "fields": ["hub_id"]}, "target": {"dataset": "spoke-a", "fields": ["a_id"]}}
    )
    ex_nodes_list, ex_edges_list = resolve_graph_specs(
        star_out,
        {ds: ({"alias": ds}, dict.fromkeys(pq.read_schema(BytesIO(data)).names)) for ds, data in parquet_files.items()},
        edge_counts={"urn:example:fleet:dataset:huge": 6_000_000},
        conduit_in_rel_threshold=3,
        conduit_mode="exclude_from_graph",
    )
    assert [n.node_index for n in ex_nodes_list] == list(range(len(ex_nodes_list)))
    assert {n.dataset for n in ex_nodes_list} == {"detail", "spoke-a"}
    assert len(ex_edges_list) == 1

    # 4. Negative controls: threshold=None disables; opt_out exempts; below-threshold stays normal;
    #    -88.5, bool, and non-sentinel negative weights still fail closed.
    dis_eng = _FakeV2Engine()
    row_search.build_catalog_indexes(
        {"catalogs": {"fleet": {}}},
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "dis-out",
        graph_packer=dis_eng,
        files=_MemoryFiles(parquet_files),
        policy=IndexRoutingPolicy(conduit_in_rel_threshold=None),
    )
    assert all(n.hub_class is None for n in dis_eng.graph_calls[0][2])

    opt_eng = _FakeV2Engine()
    opt_built = row_search.build_catalog_indexes(
        {"catalogs": {"fleet": {}}},
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "opt-out",
        graph_packer=opt_eng,
        files=_MemoryFiles(parquet_files),
        policy=IndexRoutingPolicy(conduit_in_rel_threshold=3, conduit_opt_out=frozenset({"hub"})),
    )
    assert opt_built["conduitDatasets"] == []
    assert all(n.hub_class is None for n in opt_eng.graph_calls[0][2])

    assert detect_conduit_node_indices(nt_list, es_list, threshold=4) == frozenset()
    assert detect_conduit_node_indices(nt_list, es_list, threshold=3) == frozenset({hub_idx})

    nt_d = GraphNodeTableSpec(0, False, "detail", ("d_id",))
    nt_a = GraphNodeTableSpec(1, False, "spoke-a", ("a_id",))
    es_da = GraphEdgeSpec(0, "urn:rel:da", "catalog", 0, 1, ("a_id",), ("a_id",))
    for bad_w in (-5, -88.5, True):
        with pytest.raises(CodedError) as bad_neg:
            build_graph_streams(
                [nt_d, nt_a],
                [es_da],
                lambda ds, cols, _bw=bad_w: [{"d_id": "D1", "a_id": "A1", "weight": _bw}] if ds == "detail" else [{"a_id": "A1"}],
                sentinel_codes=frozenset({-55, -66, -77, -88, -99, -100}),
            )
        assert bad_neg.value.code == "CATALOG-GRAPH-INDEX", bad_w

    # 5. CLI flags wire through cleanly.
    mod = ModuleType("fake_conduit_cli_engine")
    mod.engine = _FakeV2Engine()  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "fake_conduit_cli_engine", mod)
    prof_path = tmp_path / "fleet-prof.json"
    prof_path.write_text(json_dumps({"catalogs": {"fleet": {}}}), encoding="utf-8")
    rc = cli.main([
        "index-build",
        str(prof_path),
        "--catalog", "fleet",
        "--peer-catalog", f"fleet={tmp_path}",
        "--engine", "fake_conduit_cli_engine",
        "--output", str(tmp_path / "cli-out"),
        "--conduit-in-rel-threshold", "3",
        "--conduit-mode", "exclude_from_graph",
        "--olap-only", "detail",
    ])
    assert rc == 0
    cli_manifest = parse_json((tmp_path / "cli-out/fleet/current.json").read_bytes())
    assert cli_manifest["planes"]["graph"] is None


@pytest.mark.parametrize("explicit", [False, True])
def test_opted_in_search_tables_count_toward_the_per_query_cap(
    explicit: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    names = [f"ships{i}" for i in range(25)]
    catalog = {
        "id": "urn:sea", "datasets": [{"alias": name} for name in names],
        "identities": [{"dataset": name, "kind": "key", "scope": "dataset_version",
                        "fields": [{"path": [{"field": "id"}]}]} for name in names],
    }
    monkeypatch.setattr(row_search, "_catalog_index", lambda *_: (
        {"sea": catalog}, {"sea": {"catalogSha256": "a" * 64}},
        {("sea", name): ({"alias": name}, {"id": "string", "title": "string"}) for name in names},
    ))
    offer = {"catalog": "sea", "url": "https://index.example/sea",
             "tables": [{"dataset": name, "title": "title", "text": []} for name in names[:24]]}
    policy = (IndexRoutingPolicy(explicit_planes={names[-1]: ("search_bundle",)}) if explicit
              else IndexRoutingPolicy(include_alias_tables=frozenset({names[-1]})))
    with pytest.raises(CodedError, match="at most 24 tables including opt-ins"):
        row_search.build_catalog_indexes({"catalogs": {"sea": {}}, "rowSearch": [offer]},
                                         {"sea": tmp_path}, "sea", tmp_path, search_packer=_FakeV2Engine(),
                                         policy=policy)


def test_list_ids_and_node_labels_are_disclosed_and_streamed_from_parquet(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    raw = _parquet(id=["A", "B"], name=["  " + "x" * 121, "  "], tags=[["CMS-2442-F"], []], home=["B", "A"])
    link = {"id": "urn:rel:home", "match": "equal", "nulls": "skip",
            "source": {"dataset": "ships", "fields": ["home"]}, "target": {"dataset": "ships", "fields": ["id"]}}
    catalog = {
        "id": "urn:sea", "audience": "public", "datasets": [{"alias": "ships"}],
        "identities": [{"dataset": "ships", "kind": "key", "scope": "dataset_version",
                        "fields": [{"path": [{"field": "id"}]}]}],
        "relationships": [link],
        "extensions": {"urn:ddk:catalog:assembly": {
            "datasetDefinitions": {"ships": {"properties": [
                {"name": "tags", "logicalType": "array", "items": {"logicalType": "string"}}]}},
            "disclosedDefinitionPaths": {"ships": [[{"field": "tags"}], [{"field": "tags"}, {"each": True}]]},
        }},
    }
    node = {"alias": "ships", "location": "ships", "sha256": sha256(raw).hexdigest(), "byteSize": len(raw),
            "catalogSha256": "a" * 64, "binding": {"datasetId": "urn:ships", "versionId": "v1"}}
    tables = {("sea", "ships"): (node, dict.fromkeys(("id", "home", "name"), "string"))}
    monkeypatch.setattr(row_search, "_catalog_index", lambda *_: (
        {"sea": catalog}, {"sea": {"catalogSha256": "a" * 64}}, tables,
    ))
    shared = {"catalog": "sea", "url": "https://index.example/sea"}
    graph_node = {"nodeIndex": 0, "external": False, "dataset": "ships", "key": ["id"], "label": "name"}
    graph_offer = {**shared, "nodeTables": [graph_node], "conduitThresholds": {"ships": 1},
                   "edgeTypes": [{"edgeTypeId": 0, "sourceNode": 0, "targetNode": 0, "origin": "catalog",
                                  "id": link["id"], "crossCatalogStub": False, "sourceWhen": None, "targetWhen": None}]}
    search = {**shared, "tables": [{"dataset": "ships", "title": "name", "text": ["tags"], "identifiers": ["tags"]}]}
    engine = _FakeV2Engine()
    profile = {"catalogs": {"sea": {}}, "rowSearch": [search], "graphIndex": [graph_offer]}

    def build() -> dict[str, Any]:
        return row_search.build_catalog_indexes(profile, {"sea": tmp_path}, "sea", tmp_path, graph_packer=engine,
                                                search_packer=engine, files=_MemoryFiles({"ships": raw}))

    made = build()
    assert made["planes"]["search"][0]["identifiers"] == ["tags"]
    assert engine.search_calls[0][1][0].identifiers == ("CMS-2442-F",)
    assert made["planes"]["graph"]["nodeTables"][0]["label"] == "name"
    nodes = engine.graph_calls[0][2]
    assert [n.label for n in nodes] == ["x" * 120, None]
    assert all(n.hub_class for n in nodes)
    graph_offer["conduitOptOut"] = ["ships"]
    assert build()["rebuilt"]["graph"]
    assert not any(n.hub_class for n in engine.graph_calls[-1][2])
    graph_node["label"] = "private"
    kept, missing = resolve_graph_index([graph_offer], tables)
    assert not kept and missing
    for override in ({"conduitThresholds": {"ships": True}}, {"conduitNodeTables": ["absent"]},
                     {"conduitOptOut": ["absent"]}):
        with pytest.raises(CodedError):
            resolve_graph_index([{**graph_offer, **override}], tables)


@pytest.mark.parametrize("keep", [2, 3])
def test_replace_all_keeps_distinct_complete_releases_across_retries(tmp_path: Path, keep: int) -> None:
    folder = tmp_path / "out" / "harbor"
    bucket = LocalFilesystemStorageAdapter(tmp_path / "bucket")
    shared = "a" * 64
    pending = "harbor/" + "b" * 64 + "/uploading"
    bucket.put_bytes(pending, b"in progress")
    order = ["e", "2", "f", "1"]
    for i, letter in enumerate(order):
        digest = letter * 64
        for index in (digest, shared):
            (folder / index).mkdir(parents=True, exist_ok=True)
            (folder / index / "part").write_text(index)
        doc = {"schema_version": V2_MANIFEST_SCHEMA, "planes": {
            "graph": {"index": digest}, "search": [{"index": shared}],
        }}
        (folder / "current.json").write_text(json_dumps(doc))
        for _ in range(2):
            publish_catalog_indexes(folder.parent, "harbor", bucket, replace_all=True,
                                    **({"keep_releases": keep} if keep != 2 else {}))
            expected = {shared, *(x * 64 for x in order[max(0, i + 1 - keep):i + 1])}
            assert {k.split("/")[1] for k in bucket.list_keys("harbor/") if k.endswith("/part")} == expected
            assert parse_json(bucket.get_bytes("harbor/current.json"))["planes"] == doc["planes"]
            assert bucket.get_bytes(pending) == b"in progress"


@pytest.mark.parametrize("root", ["", "staging/v2/"])
def test_title_bundle_address_and_conditional_pointer_failure(tmp_path: Path, root: str) -> None:
    folder = tmp_path / "out" / "all-titles"
    (folder / "blocks").mkdir(parents=True)
    doc = {"schemaVersion": "fs-all-titles-superindex-v1", "audienceScope": "public",
           "planes": {"superIndex": {"audienceScope": "public"}}}
    (folder / "current.json").write_text(json_dumps(doc))
    data = folder / "blocks" / "part.bin"
    data.write_bytes(b"one")

    class Bucket(LocalFilesystemStorageAdapter):
        conflict = False

        def put_bytes(self, key, body, **kwargs):
            if key == root + "all-titles/current.json":
                prefix = parse_json(body)["planes"]["superIndex"]["prefix"]
                assert self.get_bytes(prefix + "/blocks/part.bin") == data.read_bytes()
                if self.conflict:
                    assert kwargs["if_match"]
                    raise CodedError("CATALOG-REMOTE-CONFLICT", "Another publisher won.")
            return super().put_bytes(key, body, **kwargs)

    bucket = Bucket(tmp_path / "bucket")
    def publish():
        return publish_catalog_indexes(folder.parent, "all-titles", bucket, prefix=root, replace_all=True)

    publish()
    key = root + "all-titles/current.json"
    initial = bucket.get_bytes(key)
    prefix = parse_json(initial)["planes"]["superIndex"]["prefix"]
    assert re.fullmatch(root + "all-titles/[a-f0-9]{64}", prefix)
    assert bucket.cache_controls[key] == "no-store"
    data.write_bytes(b"two")
    bucket.conflict = True
    with pytest.raises(CodedError) as conflict:
        publish()
    assert conflict.value.code == "CATALOG-REMOTE-CONFLICT"
    assert bucket.get_bytes(key) == initial
    bucket.conflict = False
    publish()
    assert parse_json(bucket.get_bytes(key))["planes"]["superIndex"]["prefix"] != prefix
    assert bucket.get_bytes(prefix + "/blocks/part.bin") == b"one"
    doc["planes"]["superIndex"]["audienceScope"] = "private"
    (folder / "current.json").write_text(json_dumps(doc))
    with pytest.raises(CodedError) as private:
        publish()
    assert private.value.code == "DDK-INDEX-PUBLISH"


def test_compact_shard_routing_preserves_the_legacy_algorithm() -> None:
    compact = "sha256_compact_be_u32_mod"
    expected = int.from_bytes(sha256(b"cms2442f").digest()[:4], "big") % 97
    assert exact_key_shard_id("CMS-2442-F", 97, compact) == expected
    assert exact_key_shard_id("CMS 2442 f", 97, compact) == expected
    assert exact_key_shard_id("CMS-2442-F", 97) != expected
    with pytest.raises(CodedError) as bad:
        exact_key_shard_id("CMS", 97, "unknown")
    assert bad.value.code == "CATALOG-EXACT-KEY"


@pytest.mark.parametrize(("key", "folded"), [
    ("café-1", "café1"), ("Straße", "strasse"), ("µ-1", "μ1"), ("１２３", "123"),
])
def test_compact_shard_routing_matches_fsek2_unicode(key: str, folded: str) -> None:
    expected = int.from_bytes(sha256(folded.encode()).digest()[:4], "big") % 97
    assert exact_key_shard_id(key, 97, "sha256_compact_be_u32_mod") == expected


def test_parquet_cache_retries_failed_capture(tmp_path: Path) -> None:
    raw = _parquet(id=[42])
    files = _MemoryFiles({"rows": raw[:10]})
    source = {"location": "rows", "sha256": sha256(raw).hexdigest()}
    cache = row_search._ParquetCache(tmp_path, files, 4096)
    with pytest.raises(CodedError, match="digest mismatch"):
        list(cache.rows(source, ["id"]))
    assert not list(tmp_path.iterdir()) and not cache.paths and cache.size == 0
    files.data["rows"] = raw
    assert list(cache.rows(source, ["id"])) == [{"id": 42}]


def test_parquet_cache_reuses_only_verified_pins_across_planes(tmp_path: Path) -> None:
    files = _MemoryFiles({"rows": _parquet(id=[1], title=["Boat"])})
    cache = row_search._ParquetCache(tmp_path, files, 4096)
    source = {"location": "rows", "sha256": sha256(files.data["rows"]).hexdigest()}
    assert list(cache.rows(source, ["title"])) == [{"title": "Boat"}]
    files.data.clear()
    assert list(cache.rows(source, ["id"])) == [{"id": 1}]
    files.data["rows"] = _parquet(id=[2])
    changed = {**source, "sha256": sha256(files.data["rows"]).hexdigest()}
    assert list(cache.rows(changed, ["id"])) == [{"id": 2}]


def test_local_pointer_compare_and_swap_has_one_winner(tmp_path: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from ddk.catalog_access import CatalogError

    bucket = LocalFilesystemStorageAdapter(tmp_path)
    key = "all-titles/current.json"
    etag = bucket.put_bytes(key, b"prior")["etag"]
    ready = Barrier(2)

    def swap(body: bytes):
        writer = LocalFilesystemStorageAdapter(tmp_path)
        ready.wait(timeout=10)
        try:
            writer.put_bytes(key, body, if_match=etag)
        except CatalogError as error:
            assert error.code == "CATALOG-REMOTE-CONFLICT"
            return None
        return body

    with ThreadPoolExecutor(max_workers=2) as pool:
        winners = [body for body in pool.map(swap, (b"first", b"second")) if body is not None]
    assert winners == [bucket.get_bytes(key)]
    assert bucket.list_keys() == [key]
