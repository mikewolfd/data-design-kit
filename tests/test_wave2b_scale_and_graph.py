"""Wave 2B tests: 24-table rowSearch cap, FSGD0003 block-shard gating/verification, and workflow YAML checks."""

from __future__ import annotations

from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import row_search
from ddk.documents import CodedError, json_dumps
from ddk.federation_offers import resolve_graph_index, resolve_row_search
from ddk.graph_index import (
    BLOCK_SHARDS_FORMAT,
    MAX_BLOCK_DIRECTORY_BYTES,
    _verify_block_shards_sidecar,
    iter_graph_streams,
    resolve_graph_specs,
)
from ddk.index_policy import (
    DEFAULT_EDGE_CAP,
    DEFAULT_MAX_BLOCK_SHARD_BYTES,
    MAX_BLOCK_SHARDED_EDGE_CAP,
    IndexRoutingPolicy,
    resolve_catalog_planes,
)
from ddk.index_ports import GraphEdgeSpec, GraphNodeTableSpec, MAX_ROW_SEARCH_TABLES_PER_QUERY

ROOT = Path(__file__).parents[1]


class _MemFiles:
    def __init__(self, blobs: dict[str, bytes]) -> None:
        self._blobs = blobs

    def read(self, url: str, limit: int | None = None) -> bytes:
        del limit
        return self._blobs[url]


def _parquet_bytes(columns: dict[str, list[Any]]) -> bytes:
    buf = BytesIO()
    pq.write_table(pa.table(columns), buf)
    return buf.getvalue()


def _write_block_bundle(root: Path, *, audience: str = "public") -> dict[str, Any]:
    subdir = root / "graph_blocks"
    subdir.mkdir(parents=True, exist_ok=True)
    block_bin = b"block-payload-bytes"
    (subdir / "b0000.bin").write_bytes(block_bin)
    block_sha = sha256(block_bin).hexdigest()

    nk_shard_bytes = json_dumps({"format": "node_key_range_shard_v1", "keys": ["A"], "nodeIds": [0]}).encode("utf-8")
    (subdir / "k0000.json").write_bytes(nk_shard_bytes)
    nk_shard_sha = sha256(nk_shard_bytes).hexdigest()

    nk_bytes = json_dumps({
        "format": "node_key_ranges_v1",
        "keyCount": 1,
        "shards": [{
            "url": "graph_blocks/k0000.json",
            "nbytes": len(nk_shard_bytes),
            "sha256": f"sha256:{nk_shard_sha}",
        }],
    }).encode("utf-8")
    (subdir / "node_key_ranges.json").write_bytes(nk_bytes)
    nk_sha = sha256(nk_bytes).hexdigest()

    dir_doc: dict[str, Any] = {
        "format": BLOCK_SHARDS_FORMAT,
        "catalog": "urn:example:fleet",
        "audienceScope": audience,
        "nodeKeyRanges": {
            "url": "graph_blocks/node_key_ranges.json",
            "nbytes": len(nk_bytes),
            "sha256": f"sha256:{nk_sha}",
        },
        "blocks": [{
            "startNode": 0,
            "endNode": 2,
            "graph": {
                "url": "graph_blocks/b0000.bin",
                "nbytes": len(block_bin),
                "sha256": f"sha256:{block_sha}",
            },
        }],
    }
    dir_bytes = json_dumps(dir_doc).encode("utf-8")
    (subdir / "graph_block_shards.json").write_bytes(dir_bytes)
    dir_sha = sha256(dir_bytes).hexdigest()

    return {
        "format": "csr-v2-u12",
        "audienceScope": audience,
        "blockShards": {
            "format": BLOCK_SHARDS_FORMAT,
            "url": "graph_blocks/graph_block_shards.json",
            "nbytes": len(dir_bytes),
            "sha256": f"sha256:{dir_sha}",
        },
        "blockShardsMetaCapAudit": [{"label": "nodeKeyRanges", "nbytes": len(nk_bytes), "withinCap": True}],
    }


def _mini_catalog_fixture(tmp_path: Path) -> tuple[dict[str, Any], dict[str, bytes]]:
    src_bytes = _parquet_bytes({"a_id": ["A1"], "b_id": ["B1"]})
    dst_bytes = _parquet_bytes({"b_id": ["B1"]})
    blobs = {
        "https://fleet.example/alpha.parquet": src_bytes,
        "https://fleet.example/beta.parquet": dst_bytes,
    }
    cat = {
        "id": "urn:example:fleet",
        "specVersion": "0.1",
        "datasets": [
            {"id": "urn:example:ds:alpha", "alias": "alpha", "disclosure": "public"},
            {"id": "urn:example:ds:beta", "alias": "beta", "disclosure": "public"},
        ],
        "versions": [
            {"id": "urn:example:v:alpha", "dataset": "alpha"},
            {"id": "urn:example:v:beta", "dataset": "beta"},
        ],
        "representations": [
            {"id": "urn:example:r:alpha", "version": "urn:example:v:alpha", "location": "https://fleet.example/alpha.parquet", "byteSize": len(src_bytes), "rowCount": 1},
            {"id": "urn:example:r:beta", "version": "urn:example:v:beta", "location": "https://fleet.example/beta.parquet", "byteSize": len(dst_bytes), "rowCount": 1},
        ],
        "identities": [
            {"dataset": "alpha", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "a_id"}]}]},
            {"dataset": "beta", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "b_id"}]}]},
        ],
        "relationships": [{
            "id": "urn:example:rel:ab",
            "match": "equal",
            "nulls": "skip",
            "source": {"dataset": "alpha", "fields": ["b_id"]},
            "target": {"dataset": "beta", "fields": ["b_id"]},
        }],
        "extensions": {
            "urn:ddk:catalog:assembly": {
                "datasetDefinitions": {
                    "alpha": {
                        "properties": [
                            {"name": "a_id", "logicalType": "string"},
                            {"name": "b_id", "logicalType": "string"},
                        ]
                    },
                    "beta": {
                        "properties": [
                            {"name": "b_id", "logicalType": "string"},
                        ]
                    },
                }
            }
        },
    }
    raw_cat = json_dumps(cat).encode("utf-8")
    (tmp_path / "catalog.ddk.json").write_bytes(raw_cat)
    lock = {
        "extensions": {
            "urn:ddk:catalog:output-set": [{
                "path": "catalog.ddk.json",
                "sha256": sha256(raw_cat).hexdigest(),
            }]
        }
    }
    raw_lock = json_dumps(lock).encode("utf-8")
    (tmp_path / "catalog.lock.json").write_bytes(raw_lock)
    profile = {
        "catalogs": {
            "fleet": {
                "id": "urn:example:fleet",
                "title": "Fleet",
                "url": "https://fleet.example/catalog.ddk.json",
                "current": "https://fleet.example/current.json",
                "lockSha256": sha256(raw_lock).hexdigest(),
            }
        }
    }
    return cat, blobs, profile


def test_row_search_cap_is_24_and_rejects_25() -> None:
    assert MAX_ROW_SEARCH_TABLES_PER_QUERY == 24
    tables = {
        ("harbor", f"t{i}"): ({"alias": f"t{i}"}, {"code": None, "name": None})
        for i in range(25)
    }
    offer_24 = {
        "catalog": "harbor",
        "url": "https://index.example/harbor",
        "tables": [{"dataset": f"t{i}", "title": "name", "text": ["code"]} for i in range(24)],
    }
    kept, missing = resolve_row_search([offer_24], tables)
    assert len(kept[0]["tables"]) == 24 and not missing

    offer_25 = {
        **offer_24,
        "tables": [*offer_24["tables"], {"dataset": "t24", "title": "name", "text": ["code"]}],
    }
    with pytest.raises(CodedError) as exc:
        resolve_row_search([offer_25], tables)
    assert exc.value.code == "CATALOG-FEDERATION"
    assert "24" in str(exc.value)


def test_edge_cap_above_5m_requires_max_block_shard_bytes_and_caps_at_50m(tmp_path: Path) -> None:
    cat, _, _ = _mini_catalog_fixture(tmp_path)
    public_tables = {
        "alpha": ({"alias": "alpha"}, {"a_id": None, "b_id": None}),
        "beta": ({"alias": "beta"}, {"b_id": None}),
    }
    # Policy rejects > 5M without max_block_shard_bytes and > 50M even with it.
    with pytest.raises(CodedError) as no_bs:
        resolve_catalog_planes(cat, public_tables, policy=IndexRoutingPolicy(edge_cap=DEFAULT_EDGE_CAP + 1))
    assert no_bs.value.code == "CATALOG-INDEX-POLICY"

    with pytest.raises(CodedError) as too_high:
        resolve_catalog_planes(
            cat,
            public_tables,
            policy=IndexRoutingPolicy(
                edge_cap=MAX_BLOCK_SHARDED_EDGE_CAP + 1,
                max_block_shard_bytes=DEFAULT_MAX_BLOCK_SHARD_BYTES,
            ),
        )
    assert too_high.value.code == "CATALOG-INDEX-POLICY"

    ok_plan = resolve_catalog_planes(
        cat,
        public_tables,
        policy=IndexRoutingPolicy(edge_cap=10_000_000, max_block_shard_bytes=64 << 20),
    )
    assert ok_plan.routes

    with pytest.raises(CodedError):
        resolve_graph_specs(cat, public_tables, edge_cap=DEFAULT_EDGE_CAP + 1)

    with pytest.raises(CodedError):
        iter_graph_streams(
            [GraphNodeTableSpec(0, False, "alpha", ("a_id",))],
            [GraphEdgeSpec(0, "urn:r", "catalog", 0, 0, ("a_id",), ("a_id",))],
            lambda _ds, _cols: [],
            edge_cap=DEFAULT_EDGE_CAP + 1,
        )

    # resolve_graph_index validates optional maxBlockShardBytes strictly.
    graph_offer = {
        "catalog": "alpha_cat",
        "url": "https://index.example/alpha_cat",
        "schemaVersion": "ddk-graph-index-v1",
        "nodeTables": [{"nodeIndex": 0, "external": False, "dataset": "alpha", "key": ["a_id"]}],
        "edgeTypes": [],
        "maxBlockShardBytes": DEFAULT_MAX_BLOCK_SHARD_BYTES,
    }
    offer_tables = {("alpha_cat", "alpha"): ({"alias": "alpha"}, {"a_id": None})}
    assert resolve_graph_index([graph_offer], offer_tables) == ([graph_offer], [])
    for bad in (0, -1, True, "128", DEFAULT_MAX_BLOCK_SHARD_BYTES + 1):
        with pytest.raises(CodedError) as bad_err:
            resolve_graph_index([{**graph_offer, "maxBlockShardBytes": bad}], offer_tables)
        assert bad_err.value.code == "CATALOG-FEDERATION"


def test_verify_block_shards_sidecar_and_planted_negative_controls(tmp_path: Path) -> None:
    good = tmp_path / "good"
    manifest = _write_block_bundle(good)
    out = _verify_block_shards_sidecar(good, manifest)
    assert out["blockShards"]["format"] == BLOCK_SHARDS_FORMAT
    assert out["blockShardsMetaCapAudit"] == manifest["blockShardsMetaCapAudit"]

    # Absent sidecar returns empty dict.
    empty = tmp_path / "empty"
    empty.mkdir()
    assert _verify_block_shards_sidecar(empty, {"format": "csr-v2-u12"}) == {}

    # 1. enclave_private audienceScope rejected.
    priv = tmp_path / "priv"
    priv_manifest = _write_block_bundle(priv, audience="enclave_private")
    with pytest.raises(CodedError) as e_priv:
        _verify_block_shards_sidecar(priv, priv_manifest)
    assert e_priv.value.code == "CATALOG-GRAPH-INDEX"

    # 2. Bad format rejected.
    bad_fmt = tmp_path / "bad_fmt"
    bf_manifest = _write_block_bundle(bad_fmt)
    bf_manifest["blockShards"]["format"] = "wrong_v0"
    with pytest.raises(CodedError):
        _verify_block_shards_sidecar(bad_fmt, bf_manifest)

    # 3. Corrupted block bytes (sha256 mismatch) rejected.
    bad_sha = tmp_path / "bad_sha"
    bs_manifest = _write_block_bundle(bad_sha)
    (bad_sha / "graph_blocks/b0000.bin").write_bytes(b"TAMPERED-payload-19")
    with pytest.raises(CodedError, match="SHA-256"):
        _verify_block_shards_sidecar(bad_sha, bs_manifest)

    # 4. Encoded traversal URL rejected.
    bad_url = tmp_path / "bad_url"
    bu_manifest = _write_block_bundle(bad_url)
    bu_manifest["blockShards"]["url"] = "graph_blocks/%2e%2e/x.json"
    with pytest.raises(CodedError, match="Unsafe"):
        _verify_block_shards_sidecar(bad_url, bu_manifest)

    # 5. Symlink escape rejected.
    outside = tmp_path / "outside.json"
    outside.write_text("{}", encoding="utf-8")
    sym = tmp_path / "sym"
    sym_manifest = _write_block_bundle(sym)
    target = sym / "graph_blocks/graph_block_shards.json"
    target.unlink()
    target.symlink_to(outside)
    with pytest.raises(CodedError, match="symlink"):
        _verify_block_shards_sidecar(sym, sym_manifest)

    # 6. Oversized directory (>= 1 MiB) rejected.
    huge = tmp_path / "huge"
    huge_manifest = _write_block_bundle(huge)
    huge_bytes = b" " * MAX_BLOCK_DIRECTORY_BYTES
    (huge / "graph_blocks/graph_block_shards.json").write_bytes(huge_bytes)
    huge_manifest["blockShards"]["nbytes"] = len(huge_bytes)
    huge_manifest["blockShards"]["sha256"] = f"sha256:{sha256(huge_bytes).hexdigest()}"
    with pytest.raises(CodedError, match=">="):
        _verify_block_shards_sidecar(huge, huge_manifest)

    # 7. Undeclared extra graph_block_shards.json rejected.
    extra = tmp_path / "extra"
    ex_manifest = _write_block_bundle(extra)
    (extra / "rogue").mkdir()
    (extra / "rogue/graph_block_shards.json").write_text("{}", encoding="utf-8")
    with pytest.raises(CodedError, match="undeclared"):
        _verify_block_shards_sidecar(extra, ex_manifest)


def test_build_catalog_indexes_forwards_block_shards_compat_and_fail_closed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cat, blobs, profile = _mini_catalog_fixture(tmp_path)

    def _fake_catalog_index(catalogs_cfg: Any, peers: Any) -> Any:
        del catalogs_cfg, peers
        index = {
            ("fleet", "alpha"): (
                {
                    "alias": "alpha",
                    "binding": {"datasetId": "urn:example:ds:alpha", "versionId": "urn:example:v:alpha"},
                    "sourceMode": "snapshot",
                    "location": "https://fleet.example/alpha.parquet",
                    "byteSize": len(blobs["https://fleet.example/alpha.parquet"]),
                    "sha256": sha256(blobs["https://fleet.example/alpha.parquet"]).hexdigest(),
                },
                {"a_id": None, "b_id": None},
            ),
            ("fleet", "beta"): (
                {
                    "alias": "beta",
                    "binding": {"datasetId": "urn:example:ds:beta", "versionId": "urn:example:v:beta"},
                    "sourceMode": "snapshot",
                    "location": "https://fleet.example/beta.parquet",
                    "byteSize": len(blobs["https://fleet.example/beta.parquet"]),
                    "sha256": sha256(blobs["https://fleet.example/beta.parquet"]).hexdigest(),
                },
                {"b_id": None},
            ),
        }
        return {"fleet": cat}, {"fleet": {"catalogSha256": "1" * 64}}, index

    monkeypatch.setattr(row_search, "_catalog_index", _fake_catalog_index)
    monkeypatch.setattr(
        row_search,
        "source_files",
        lambda node, _cat, _cols: {"url": node["location"], "sha256": node["sha256"], "byteSize": node["byteSize"]},
    )
    monkeypatch.setattr(row_search, "_pin", lambda sources, _files, _max: sources)
    monkeypatch.setattr(
        row_search,
        "_load_table_rows",
        lambda files, pinned_source, _scratch, columns, _alias, _max: (
            {c: r[c] for c in columns if c in r}
            for r in pq.read_table(BytesIO(files.read(pinned_source["url"]))).to_pylist()
        ),
    )

    class _BlockPacker:
        engine_id = "fake.block-graph.v1"
        capabilities = ("graph_neighbors",)

        def __init__(self, emit_blocks: bool) -> None:
            self.seen_max_shard_bytes: list[int | None] = []
            self.emit_blocks = emit_blocks

        def pack_graph(
            self,
            catalog_id: str,
            node_tables: Any,
            nodes: Any,
            edge_specs: Any,
            edges: Any,
            output_dir: Path,
            *,
            max_block_shard_bytes: int | None = None,
        ) -> dict[str, Any]:
            del catalog_id, node_tables
            self.seen_max_shard_bytes.append(max_block_shard_bytes)
            edge_list = list(edges)
            manifest = _write_block_bundle(output_dir) if self.emit_blocks else {"format": "csr-v2-u12"}
            (output_dir / "graph_manifest.json").write_bytes(json_dumps(manifest).encode("utf-8"))
            return {
                "engine_id": self.engine_id,
                "manifest_file": "graph_manifest.json",
                "files": ["graph_manifest.json"],
                "nodes": len(nodes),
                "edges": len(edge_list),
                "pinned_dir_bytes": 0,
                "pinned_node_key_meta_bytes": 0,
                "total_bytes": 1,
            }

    class _LegacyPacker:
        engine_id = "fake.legacy-graph.v1"
        capabilities = ("graph_neighbors",)

        def pack_graph(
            self,
            catalog_id: str,
            node_tables: Any,
            nodes: Any,
            edge_specs: Any,
            edges: Any,
            output_dir: Path,
        ) -> dict[str, Any]:
            del catalog_id, node_tables, edge_specs
            edge_list = list(edges)
            (output_dir / "graph_manifest.json").write_bytes(b'{"format":"csr-v2"}')
            return {
                "engine_id": self.engine_id,
                "manifest_file": "graph_manifest.json",
                "files": ["graph_manifest.json"],
                "nodes": len(nodes),
                "edges": len(edge_list),
                "pinned_dir_bytes": 0,
                "pinned_node_key_meta_bytes": 0,
                "total_bytes": 1,
            }

    # 1. New packer receives max_block_shard_bytes and blockShards/audit propagate to manifest.
    packer = _BlockPacker(emit_blocks=True)
    built = row_search.build_catalog_indexes(
        profile,
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "out-block",
        graph_packer=packer,
        files=_MemFiles(blobs),
        policy=IndexRoutingPolicy(edge_cap=10_000_000, max_block_shard_bytes=16 << 20),
    )
    assert packer.seen_max_shard_bytes == [16 << 20]
    g_manifest = built["planes"]["graph"]
    assert g_manifest["blockShards"]["format"] == BLOCK_SHARDS_FORMAT
    assert g_manifest["blockShardsMetaCapAudit"]

    # Toggling max_block_shard_bytes changes source digest and triggers rebuild instead of stale reuse.
    rebuilt_diff = row_search.build_catalog_indexes(
        profile,
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "out-block",
        graph_packer=packer,
        files=_MemFiles(blobs),
        policy=IndexRoutingPolicy(edge_cap=10_000_000, max_block_shard_bytes=32 << 20),
    )
    assert rebuilt_diff["rebuilt"]["graph"] is True
    assert rebuilt_diff["planes"]["graph"]["source"] != g_manifest["source"]
    assert packer.seen_max_shard_bytes == [16 << 20, 32 << 20]

    # 2. Legacy packer without max_block_shard_bytes keeps working when edge_cap <= 5M.
    legacy = _LegacyPacker()
    built_legacy = row_search.build_catalog_indexes(
        profile,
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "out-legacy",
        graph_packer=legacy,
        files=_MemFiles(blobs),
        policy=IndexRoutingPolicy(max_block_shard_bytes=16 << 20),
    )
    assert "blockShards" not in built_legacy["planes"]["graph"]

    # 3. edge_cap > 5M fails closed if packer did NOT emit blockShards.
    unsharded = _BlockPacker(emit_blocks=False)
    with pytest.raises(CodedError, match="blockShards"):
        row_search.build_catalog_indexes(
            profile,
            {"fleet": tmp_path},
            "fleet",
            tmp_path / "out-fail",
            graph_packer=unsharded,
            files=_MemFiles(blobs),
            policy=IndexRoutingPolicy(edge_cap=10_000_000, max_block_shard_bytes=16 << 20),
        )


def test_new_github_workflows_parse_cleanly() -> None:
    yaml = pytest.importorskip("yaml")
    for rel in (".github/workflows/deploy-row-search.yml", ".github/workflows/refresh-search-indexes.yml"):
        doc = yaml.safe_load((ROOT / rel).read_text(encoding="utf-8"))
        assert isinstance(doc, dict) and doc.get("name") and doc.get("jobs")
        assert doc.get("permissions", {}).get("contents") == "read"
