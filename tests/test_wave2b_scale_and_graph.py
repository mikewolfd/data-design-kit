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
    _verify_block_shards_with_fsgx,
    iter_graph_streams,
    resolve_graph_specs,
)
from ddk.index_policy import (
    DEFAULT_EDGE_CAP,
    DEFAULT_MAX_BLOCK_SHARD_BYTES,
    MAX_BLOCK_SHARDED_EDGE_CAP,
    MIN_BLOCK_SHARD_BYTES,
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


def _make_fsgx_bytes(graph_sha: str, *, audience: str = "public") -> bytes:
    hdr_raw = json_dumps({"audienceScope": audience, "graphSha256": graph_sha}).encode("utf-8")
    crc = row_search._crc32c(hdr_raw)
    return row_search._FSGX_PREFIX.pack(row_search._FSGX_MAGIC, len(hdr_raw), crc) + hdr_raw


def _write_block_bundle(root: Path, *, audience: str = "public", omit_dir_scope: bool = False) -> dict[str, Any]:
    subdir = root / "graph_blocks"
    subdir.mkdir(parents=True, exist_ok=True)
    block_bin = b"block-payload-bytes"
    (subdir / "b0000.csr").write_bytes(block_bin)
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
        "nodes": 2,
        "edges": 1,
        "nodeKeyRanges": {
            "url": "graph_blocks/node_key_ranges.json",
            "nbytes": len(nk_bytes),
            "sha256": f"sha256:{nk_sha}",
        },
        "blocks": [{
            "startNode": 0,
            "endNode": 2,
            "csr": {
                "url": "graph_blocks/b0000.csr",
                "nbytes": len(block_bin),
                "sha256": f"sha256:{block_sha}",
            },
        }],
    }
    if not omit_dir_scope:
        dir_doc["audienceScope"] = audience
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

    # resolve_graph_index validates optional maxBlockShardBytes strictly ([128, 200 MiB]).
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
    assert resolve_graph_index([{**graph_offer, "maxBlockShardBytes": MIN_BLOCK_SHARD_BYTES}], offer_tables)
    for bad in (0, -1, 1, 127, True, "128", DEFAULT_MAX_BLOCK_SHARD_BYTES + 1):
        with pytest.raises(CodedError) as bad_err:
            resolve_graph_index([{**graph_offer, "maxBlockShardBytes": bad}], offer_tables)
        assert bad_err.value.code == "CATALOG-FEDERATION"
    with pytest.raises(CodedError) as policy_127:
        resolve_catalog_planes(
            cat,
            public_tables,
            policy=IndexRoutingPolicy(edge_cap=10_000_000, max_block_shard_bytes=127),
        )
    assert policy_127.value.code == "CATALOG-INDEX-POLICY"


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
    (bad_sha / "graph_blocks/b0000.csr").write_bytes(b"TAMPERED-payload-19")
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

    # 8. Omitted audienceScope on block directory fails closed (never defaults to public).
    no_scope = tmp_path / "no_scope"
    ns_manifest = _write_block_bundle(no_scope, omit_dir_scope=True)
    with pytest.raises(CodedError, match="audienceScope"):
        _verify_block_shards_sidecar(no_scope, ns_manifest)

    # 9. Non-public nested fsgxAudienceScope / macroAtlas / wcc / audit fails closed.
    for section, patch_fn in (
        ("fsgxAudienceScope", lambda d: d.update(fsgxAudienceScope="enclave_private")),
        ("macroAtlas", lambda d: d.update(macroAtlas={"audienceScope": "enclave_private"})),
        ("wcc", lambda d: d.update(wcc={"audienceScope": "enclave_private"})),
    ):
        bad_sec = tmp_path / f"bad_sec_{section}"
        m = _write_block_bundle(bad_sec)
        p = bad_sec / "graph_blocks/graph_block_shards.json"
        doc = json.loads(p.read_text(encoding="utf-8"))
        patch_fn(doc)
        raw = json_dumps(doc).encode("utf-8")
        p.write_bytes(raw)
        m["blockShards"]["nbytes"] = len(raw)
        m["blockShards"]["sha256"] = f"sha256:{sha256(raw).hexdigest()}"
        with pytest.raises(CodedError, match="public"):
            _verify_block_shards_sidecar(bad_sec, m)

    bad_audit = tmp_path / "bad_audit"
    ba_manifest = _write_block_bundle(bad_audit)
    ba_manifest["blockShardsMetaCapAudit"] = [{"label": "x", "audienceScope": "enclave_private"}]
    with pytest.raises(CodedError, match="public"):
        _verify_block_shards_sidecar(bad_audit, ba_manifest)

    # 10. Empty blocks[] with nodes > 0 and missing block.csr both fail closed.
    empty_blocks = tmp_path / "empty_blocks"
    eb_manifest = _write_block_bundle(empty_blocks)
    p = empty_blocks / "graph_blocks/graph_block_shards.json"
    doc = json.loads(p.read_text(encoding="utf-8"))
    doc["blocks"] = []
    raw = json_dumps(doc).encode("utf-8")
    p.write_bytes(raw)
    eb_manifest["blockShards"]["nbytes"] = len(raw)
    eb_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw).hexdigest()}"
    with pytest.raises(CodedError, match="non-empty"):
        _verify_block_shards_sidecar(empty_blocks, eb_manifest)

    no_csr = tmp_path / "no_csr"
    nc_manifest = _write_block_bundle(no_csr)
    p = no_csr / "graph_blocks/graph_block_shards.json"
    doc = json.loads(p.read_text(encoding="utf-8"))
    doc["blocks"][0].pop("csr")
    raw = json_dumps(doc).encode("utf-8")
    p.write_bytes(raw)
    nc_manifest["blockShards"]["nbytes"] = len(raw)
    nc_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw).hexdigest()}"
    with pytest.raises(CodedError, match="csr"):
        _verify_block_shards_sidecar(no_csr, nc_manifest)

    # 11. Symlinked intermediate directory (graph_blocks -> outside_dir) fails closed.
    outside_dir = tmp_path / "outside_blocks"
    outside_dir.mkdir()
    sym_parent = tmp_path / "sym_parent"
    sp_manifest = _write_block_bundle(sym_parent)
    src_dir = sym_parent / "graph_blocks"
    for f in src_dir.iterdir():
        (outside_dir / f.name).write_bytes(f.read_bytes())
        f.unlink()
    src_dir.rmdir()
    src_dir.symlink_to(outside_dir)
    with pytest.raises(CodedError, match="symlink"):
        _verify_block_shards_sidecar(sym_parent, sp_manifest)

    # 12. Corrupt node_key_ranges.json raises CodedError (not bare JSONDecodeError).
    bad_nk = tmp_path / "bad_nk"
    bn_manifest = _write_block_bundle(bad_nk)
    corrupt_nk = b"{not-json"
    (bad_nk / "graph_blocks/node_key_ranges.json").write_bytes(corrupt_nk)
    p = bad_nk / "graph_blocks/graph_block_shards.json"
    doc = json.loads(p.read_text(encoding="utf-8"))
    doc["nodeKeyRanges"]["nbytes"] = len(corrupt_nk)
    doc["nodeKeyRanges"]["sha256"] = f"sha256:{sha256(corrupt_nk).hexdigest()}"
    raw = json_dumps(doc).encode("utf-8")
    p.write_bytes(raw)
    bn_manifest["blockShards"]["nbytes"] = len(raw)
    bn_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw).hexdigest()}"
    with pytest.raises(CodedError, match="Corrupt nodeKeyRanges"):
        _verify_block_shards_sidecar(bad_nk, bn_manifest)

    # 13. Tampered wcc.buildLive fails closed.
    bad_wcc = tmp_path / "bad_wcc"
    bw_manifest = _write_block_bundle(bad_wcc)
    (bad_wcc / "graph_blocks/wcc_build_live.bin").write_bytes(b"livebits")
    p = bad_wcc / "graph_blocks/graph_block_shards.json"
    doc = json.loads(p.read_text(encoding="utf-8"))
    doc["wcc"] = {
        "audienceScope": "public",
        "buildLive": {
            "url": "graph_blocks/wcc_build_live.bin",
            "nbytes": 8,
            "sha256": "sha256:" + "0" * 64,
        },
    }
    raw = json_dumps(doc).encode("utf-8")
    p.write_bytes(raw)
    bw_manifest["blockShards"]["nbytes"] = len(raw)
    bw_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw).hexdigest()}"
    with pytest.raises(CodedError, match="SHA-256"):
        _verify_block_shards_sidecar(bad_wcc, bw_manifest)


def test_block_local_fsgx_coexists_with_root_fsgx_and_rejects_rogue(tmp_path: Path) -> None:
    bundle = tmp_path / "bundle"
    manifest = _write_block_bundle(bundle)
    csr_bytes = (bundle / "graph_blocks/b0000.csr").read_bytes()
    csr_sha = sha256(csr_bytes).hexdigest()
    graph_bin = b"root-graph"
    (bundle / "graph.bin").write_bytes(graph_bin)
    graph_sha = sha256(graph_bin).hexdigest()
    root_fsgx = _make_fsgx_bytes(graph_sha)
    (bundle / "graph_ext_meta.fsgx").write_bytes(root_fsgx)
    block_fsgx = _make_fsgx_bytes(csr_sha)
    (bundle / "graph_blocks/b0000.fsgx").write_bytes(block_fsgx)

    p = bundle / "graph_blocks/graph_block_shards.json"
    dir_doc = json.loads(p.read_text(encoding="utf-8"))
    dir_doc["fsgxAudienceScope"] = "public"
    dir_doc["blocks"][0]["fsgx"] = {
        "url": "graph_blocks/b0000.fsgx",
        "nbytes": len(block_fsgx),
        "sha256": f"sha256:{sha256(block_fsgx).hexdigest()}",
    }
    raw_dir = json_dumps(dir_doc).encode("utf-8")
    p.write_bytes(raw_dir)
    manifest["blockShards"]["nbytes"] = len(raw_dir)
    manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw_dir).hexdigest()}"
    manifest["fsgxAudienceScope"] = "public"
    manifest["fsgxHeaderBytes"] = len(root_fsgx)
    manifest["assets"] = {
        "graph": {"url": "graph.bin", "sha256": f"sha256:{graph_sha}"},
        "graphExtMeta": {"url": "graph_ext_meta.fsgx", "sha256": f"sha256:{sha256(root_fsgx).hexdigest()}"},
    }

    bs_fields, block_fsgx_map = _verify_block_shards_with_fsgx(bundle, manifest)
    assert bs_fields["blockShards"]["format"] == BLOCK_SHARDS_FORMAT
    fsgx_fields = row_search._verify_fsgx_sidecar(bundle, manifest, allowed_block_fsgx=block_fsgx_map)
    assert fsgx_fields["fsgxAudienceScope"] == "public"

    # Block-only fsgx (no root graphExtMeta) also passes cleanly.
    block_only_manifest = {k: v for k, v in manifest.items() if k not in ("fsgxAudienceScope", "fsgxHeaderBytes", "assets")}
    (bundle / "graph_ext_meta.fsgx").unlink()
    assert row_search._verify_fsgx_sidecar(bundle, block_only_manifest, allowed_block_fsgx=block_fsgx_map) == {}

    # Rogue undeclared .fsgx fails closed.
    (bundle / "graph_blocks/rogue.fsgx").write_bytes(_make_fsgx_bytes(csr_sha))
    with pytest.raises(CodedError, match="undeclared"):
        row_search._verify_fsgx_sidecar(bundle, block_only_manifest, allowed_block_fsgx=block_fsgx_map)
    (bundle / "graph_blocks/rogue.fsgx").unlink()

    # Mismatched block .fsgx graphSha256 fails closed.
    bad_blk = _make_fsgx_bytes("f" * 64)
    (bundle / "graph_blocks/b0000.fsgx").write_bytes(bad_blk)
    dir_doc["blocks"][0]["fsgx"]["nbytes"] = len(bad_blk)
    dir_doc["blocks"][0]["fsgx"]["sha256"] = f"sha256:{sha256(bad_blk).hexdigest()}"
    raw_dir = json_dumps(dir_doc).encode("utf-8")
    p.write_bytes(raw_dir)
    block_only_manifest["blockShards"]["nbytes"] = len(raw_dir)
    block_only_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw_dir).hexdigest()}"
    _, bad_map = _verify_block_shards_with_fsgx(bundle, block_only_manifest)
    with pytest.raises(CodedError, match="graphSha256"):
        row_search._verify_fsgx_sidecar(bundle, block_only_manifest, allowed_block_fsgx=bad_map)

    # R2-2 negative control A: non-.fsgx suffix on blocks[0].fsgx.url fails closed.
    bad_suffix_bytes = _make_fsgx_bytes(csr_sha)
    (bundle / "graph_blocks/b0000.bin").write_bytes(bad_suffix_bytes)
    bad_suffix_doc = {
        **dir_doc,
        "fsgxAudienceScope": "public",
        "blocks": [{
            **dir_doc["blocks"][0],
            "fsgx": {
                "url": "graph_blocks/b0000.bin",
                "nbytes": len(bad_suffix_bytes),
                "sha256": f"sha256:{sha256(bad_suffix_bytes).hexdigest()}",
            },
        }],
    }
    raw_dir = json_dumps(bad_suffix_doc).encode("utf-8")
    p.write_bytes(raw_dir)
    block_only_manifest["blockShards"]["nbytes"] = len(raw_dir)
    block_only_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw_dir).hexdigest()}"
    with pytest.raises(CodedError, match=r"\.fsgx"):
        _verify_block_shards_with_fsgx(bundle, block_only_manifest)

    # R2-2 negative control B: omitted or null fsgxAudienceScope with blocks[0].fsgx fails closed.
    (bundle / "graph_blocks/b0000.fsgx").write_bytes(block_fsgx)
    for bad_fsgx_scope in ("__omit__", None):
        bad_scope_doc = {
            **dir_doc,
            "blocks": [{
                **dir_doc["blocks"][0],
                "fsgx": {
                    "url": "graph_blocks/b0000.fsgx",
                    "nbytes": len(block_fsgx),
                    "sha256": f"sha256:{sha256(block_fsgx).hexdigest()}",
                },
            }],
        }
        if bad_fsgx_scope == "__omit__":
            bad_scope_doc.pop("fsgxAudienceScope", None)
        else:
            bad_scope_doc["fsgxAudienceScope"] = None
        raw_dir = json_dumps(bad_scope_doc).encode("utf-8")
        p.write_bytes(raw_dir)
        block_only_manifest["blockShards"]["nbytes"] = len(raw_dir)
        block_only_manifest["blockShards"]["sha256"] = f"sha256:{sha256(raw_dir).hexdigest()}"
        with pytest.raises(CodedError, match="fsgxAudienceScope"):
            _verify_block_shards_with_fsgx(bundle, block_only_manifest)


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
    def open_part(files, source):
        body = BytesIO(files.read(source["url"]))
        body.status = 200
        return body

    monkeypatch.setattr(_MemFiles, "open", open_part, raising=False)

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

    # 4. P1-1: Profile graphIndex.maxBlockShardBytes satisfies edge_cap > 5M without policy override,
    #    edge_cap participates in source digest, and cache hits re-verify blockShards on disk.
    prof_with_bs = {
        **profile,
        "graphIndex": [{
            "catalog": "fleet",
            "url": "https://index.example/fleet",
            "schemaVersion": "ddk-graph-index-v1",
            "maxBlockShardBytes": 16 << 20,
            "nodeTables": [
                {"nodeIndex": 0, "external": False, "dataset": "alpha", "key": ["a_id"]},
                {"nodeIndex": 1, "external": False, "dataset": "beta", "key": ["b_id"]},
            ],
            "edgeTypes": [{
                "edgeTypeId": 0,
                "id": "urn:example:rel:ab",
                "origin": "catalog",
                "sourceNode": 0,
                "targetNode": 1,
                "sourceWhen": None,
                "targetWhen": None,
                "crossCatalogStub": False,
            }],
        }],
    }
    packer_prof = _BlockPacker(emit_blocks=True)
    built_prof = row_search.build_catalog_indexes(
        prof_with_bs,
        {"fleet": tmp_path},
        "fleet",
        tmp_path / "out-prof",
        graph_packer=packer_prof,
        files=_MemFiles(blobs),
        policy=IndexRoutingPolicy(edge_cap=10_000_000),
    )
    assert packer_prof.seen_max_shard_bytes == [16 << 20]
    g_idx_dir = tmp_path / "out-prof" / "fleet" / built_prof["planes"]["graph"]["index"]
    (g_idx_dir / "graph_blocks/b0000.csr").write_bytes(b"TAMPERED-cache-hit!")
    with pytest.raises(CodedError, match="SHA-256"):
        row_search.build_catalog_indexes(
            prof_with_bs,
            {"fleet": tmp_path},
            "fleet",
            tmp_path / "out-prof",
            graph_packer=packer_prof,
            files=_MemFiles(blobs),
            policy=IndexRoutingPolicy(edge_cap=10_000_000),
        )


def test_standalone_spicygov_profile_resolves_graph_specs_with_target_when() -> None:
    prof_path = ROOT / "deploy/spicygov/spicygov-index-profile.json"
    prof = json.loads(prof_path.read_text(encoding="utf-8"))
    assert len(prof["relationships"]) == 16
    graph_offer = prof["graphIndex"][0]
    assert graph_offer["maxBlockShardBytes"] == 209715200

    # Build a synthetic catalog matching the internal datasets, PKs, and catalog-origin edges.
    pub_tables: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}
    identities: list[dict[str, Any]] = []
    datasets: list[dict[str, Any]] = []
    for nt in graph_offer["nodeTables"]:
        if nt["external"]:
            continue
        ds = nt["dataset"]
        cols = dict.fromkeys(nt["key"])
        if "label" in nt:
            cols[nt["label"]] = None
        pub_tables[ds] = ({"alias": ds}, cols)
        datasets.append({"alias": ds, "id": f"urn:test:{ds}"})
        identities.append({
            "dataset": ds,
            "kind": "key",
            "scope": "dataset_version",
            "fields": [{"path": [{"field": c}]} for c in nt["key"]],
        })
    fed_rel_ids = {r["id"] for r in prof["relationships"]}
    synthetic_cat_rels: list[dict[str, Any]] = []
    source_fields = {
        37: "sponsor_bioguide_id", 39: "agency_code", 42: "uei", 44: "docket_id", 45: "fr_doc_num",
        47: "filing_uuid", 48: "registrant_id", 49: "client_id",
    }
    for et in graph_offer["edgeTypes"]:
        if et["id"] in fed_rel_ids:
            continue
        src = graph_offer["nodeTables"][et["sourceNode"]]
        dst = graph_offer["nodeTables"][et["targetNode"]]
        if not src["external"]:
            pub_tables[src["dataset"]][1].setdefault(src["key"][0], None)
        if not dst["external"]:
            pub_tables[dst["dataset"]][1].setdefault(dst["key"][0], None)
        src_field = source_fields.get(et["edgeTypeId"], src["key"][0])
        target_fields = {45: ["document_number"]}.get(et["edgeTypeId"], list(dst["key"]))
        pub_tables[src["dataset"]][1].setdefault(src_field, None)
        if et.get("sourceWhen"):
            pub_tables[src["dataset"]][1].setdefault(et["sourceWhen"]["field"], None)
        synthetic_cat_rels.append({
            "id": et["id"],
            "match": "equal",
            "nulls": "skip",
            "source": {"dataset": src["dataset"], "fields": [src_field]},
            "target": {
                "dataset": dst["dataset"],
                "fields": target_fields,
                **({"catalog": dst["catalog"], "external": True} if dst["external"] else {}),
                **({"when": et["targetWhen"]} if et.get("targetWhen") is not None else {}),
            },
        })
    # Ensure federation rel source columns exist on synthetic public tables too.
    for rel in prof["relationships"]:
        src = rel["source"]
        for f in src["fields"]:
            pub_tables[src["dataset"]][1].setdefault(f, None)
    cat = {"id": prof["catalogs"]["spicygov"]["id"], "datasets": datasets, "identities": identities, "relationships": synthetic_cat_rels}
    node_tables, edge_specs = resolve_graph_specs(
        cat,
        pub_tables,
        catalog_alias="spicygov",
        federation_links=prof["relationships"],
        graph_offer=graph_offer,
    )
    assert len(node_tables) == 60 and len(edge_specs) == 64
    assert sum(n.label is not None for n in node_tables) == 33
    for eid in range(37, 44):
        es = edge_specs[eid]
        assert es.cross_catalog_stub is True
        assert es.target_when is not None and "all" in es.target_when
        assert {item["field"] for item in es.target_when["all"]} == {"entity_kind", "source_system"}


def _extract_yaml_run_blocks(text: str) -> list[str]:
    """Pure-stdlib extractor for every YAML `run:` block (single-line or indented block scalar)."""
    blocks: list[str] = []
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        stripped = lines[i].lstrip()
        if stripped.startswith("run:"):
            indent = len(lines[i]) - len(stripped)
            rest = stripped[4:].strip()
            if rest in ("|", "|-", "|+", ">", ">-", ">+"):
                buf: list[str] = []
                i += 1
                while i < len(lines):
                    ln = lines[i]
                    if ln.strip() == "" or (len(ln) - len(ln.lstrip())) > indent:
                        buf.append(ln)
                        i += 1
                    else:
                        break
                blocks.append("\n".join(buf))
                continue
            blocks.append(rest)
        i += 1
    return blocks


def test_refresh_workflow_uses_safe_env_and_entry_point() -> None:
    for rel in (".github/workflows/refresh-search-indexes.yml", ".github/workflows/deploy-row-search.yml"):
        text = (ROOT / rel).read_text(encoding="utf-8")
        try:
            import yaml  # type: ignore[import-untyped]
        except ImportError:
            run_blocks = _extract_yaml_run_blocks(text)
        else:
            doc = yaml.safe_load(text)
            run_blocks = [
                step["run"]
                for job in doc["jobs"].values()
                for step in job.get("steps", ())
                if isinstance(step.get("run"), str)
            ]
        assert run_blocks, f"Expected run blocks in {rel}"
        for body in run_blocks:
            assert "${{" not in body, f"Inline GitHub expression found in run: block of {rel}: {body!r}"

    refresh = (ROOT / ".github/workflows/refresh-search-indexes.yml").read_text(encoding="utf-8")
    assert "fast_search.ddk_adapter:FastSearchIndexEngine" not in refresh
    assert "'fast-search'" in refresh
    assert "--extra s3" in refresh
    assert "--no-deps" not in refresh
    assert "urn:ddk:catalog:output-set" in refresh
    deploy = (ROOT / ".github/workflows/deploy-row-search.yml").read_text(encoding="utf-8")
    assert "paths:" not in deploy
    assert "tests/unit/juice-w2b-ddk-scale.test.ts" in deploy
    assert "working-directory: viewer/query-encoder" in deploy and "--keep-vars" in deploy
    assert deploy.index("initSync({ module })") < deploy.index("Deploy private ddk-query-encoder") < deploy.index("Deploy ddk-row-search")
    assert "--max-file-bytes 536870912" in refresh and "--csr-exclude cfr-sections" in refresh
    assert "--replace-all --keep-releases 2" in refresh
    for workflow in (refresh, deploy):
        assert "inputs.fast_silicon_sha" in workflow and "vars.FAST_SILICON_SHA" in workflow


def test_scheduled_cap_covers_every_measured_spicygov_edge_type() -> None:
    import re

    folder = ROOT / "deploy/spicygov"
    profile = json.loads((folder / "spicygov-index-profile.json").read_text())
    graph = profile["graphIndex"][0]
    counts = re.findall(r"^\| (\d+) \| `([^`]+)` \| `([^`]+)` \| ([0-9,]+) \|$", (folder / "README.md").read_text(), re.M)
    assert len(counts) == len(graph["edgeTypes"]) == 64
    for (eid, source, target, _), edge in zip(counts, graph["edgeTypes"], strict=True):
        src, dst = (graph["nodeTables"][edge[k]] for k in ("sourceNode", "targetNode"))
        assert int(eid) == edge["edgeTypeId"] and source == src["dataset"]
        assert target == ((dst["catalog"] + ":") if dst["external"] else "") + dst["dataset"]
    total = sum(int(count.replace(",", "")) for *_, count in counts)
    assert total == 19_591_269
    workflow = (ROOT / ".github/workflows/refresh-search-indexes.yml").read_text()
    cap = int(re.findall(r"EDGE_CAP:=(\d+)", workflow)[0])
    assert max(15_000_000, (total * 3 + 1) // 2) <= cap <= MAX_BLOCK_SHARDED_EDGE_CAP


def test_encoder_staging_skips_source_only_engine_and_rejects_ambiguous_packages(tmp_path: Path) -> None:
    import os
    import subprocess

    yaml = pytest.importorskip("yaml")
    workflow = yaml.safe_load((ROOT / ".github/workflows/deploy-row-search.yml").read_text())
    steps = workflow["jobs"]["verify-and-deploy"]["steps"]
    stage = next(step for step in steps if step.get("id") == "encoder")
    deploy = next(step for step in steps if step.get("working-directory") == "viewer/query-encoder")
    assert "inputs.deploy_query_encoder" in stage["if"]
    assert "steps.encoder.outputs.ready == 'true'" in deploy["if"]
    assert "should_deploy" in deploy["if"]
    output, summary = tmp_path / "output", tmp_path / "summary"

    def run_stage(tree: str):
        return subprocess.run(
            ["bash", "-c", 'git() { echo "$TREE"; }\n' + stage["run"]],
            env={**os.environ, "TREE": tree, "GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(summary)},
            cwd=tmp_path, text=True, capture_output=True,
        )

    skipped = run_stage("packages/fast-search/crates/vpack-enc-wasm/Cargo.toml")
    assert skipped.returncode == 0 and "::warning::" in skipped.stdout
    assert output.read_text().strip() == "ready=false"
    assert "vpack_enc_bg.wasm" in summary.read_text()
    output.unlink()
    ambiguous = run_stage("first/vpack_enc_bg.wasm\nsecond/vpack_enc_bg.wasm")
    assert ambiguous.returncode != 0 and not output.exists()


def test_new_github_workflows_parse_cleanly() -> None:
    yaml = pytest.importorskip("yaml")
    for rel in (".github/workflows/deploy-row-search.yml", ".github/workflows/refresh-search-indexes.yml"):
        doc = yaml.safe_load((ROOT / rel).read_text(encoding="utf-8"))
        assert isinstance(doc, dict) and doc.get("name") and doc.get("jobs")
        assert doc.get("permissions", {}).get("contents") == "read"
