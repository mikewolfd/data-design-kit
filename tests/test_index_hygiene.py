"""Fail-closed index-hygiene lint, excludeFromSuperIndex, and cross-plane visibility_rank==0 tests."""

from __future__ import annotations

from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import cli, row_search
from ddk.core import check_project
from ddk.documents import CodedError
from ddk.federation_offers import resolve_exact_key_index, resolve_row_search, super_index_row_search
from ddk.graph_index import iter_graph_streams
from ddk.index_hygiene import (
    DEFAULT_BARE_INTEGER_COLUMNS,
    DEFAULT_INGEST_DATE_COLUMNS,
    DEFAULT_NOISE_FACET_COLUMNS,
    INDEX_HYGIENE_CODE,
    INDEX_HYGIENE_EXT,
    INDEX_OFFERS_EXT,
    IndexHygienePolicy,
    check_index_hygiene,
    check_oriented_acyclicity,
    classify_column_type,
    find_tarjan_cycles,
)
from ddk.index_ports import GraphEdgeSpec, GraphNodeTableSpec, V2_MANIFEST_SCHEMA


def _parquet(**columns: Any) -> bytes:
    buf = pa.BufferOutputStream()
    pq.write_table(pa.table(columns), buf)
    return buf.getvalue().to_pybytes()


class _MemoryFiles:
    def __init__(self, blobs: dict[str, bytes]) -> None:
        self.blobs = blobs

    def head(self, url: str) -> dict[str, Any]:
        return {"etag": '"v1"', "size": len(self.blobs[url])}

    def open(self, source: dict[str, Any]) -> BytesIO:
        stream = BytesIO(self.blobs[source["location"]])
        stream.status = 200  # type: ignore[attr-defined]
        stream.headers = {"ETag": '"v1"'}  # type: ignore[attr-defined]
        return stream


def _base_profile() -> dict[str, Any]:
    return {
        "catalogs": {"alpha": {}},
        "rowSearch": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "tables": [
                    {
                        "dataset": "docs",
                        "title": "title",
                        "text": ["summary", "tags"],
                        "identifiers": ["doc_code"],
                        "date": "published_date",
                        "link": "url",
                        "facets": ["kind"],
                        "metadataFields": ["doc_code"],
                    }
                ],
            }
        ],
        "exactKeyIndex": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "tables": [
                    {
                        "dataset": "docs",
                        "lookupIndexes": [
                            {"name": "by_code", "fields": ["doc_code"], "keyEncoding": "raw", "cardinality": "one-to-one"}
                        ],
                        "payloadFields": ["doc_code", "title"],
                    }
                ],
            }
        ],
        "graphIndex": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "nodeTables": [{"nodeIndex": 0, "external": False, "dataset": "docs", "key": ["doc_code"]}],
                "edgeTypes": [],
            }
        ],
    }


def _base_schemas() -> dict[str, dict[str, dict[str, Any]]]:
    return {
        "alpha": {
            "docs": {
                "doc_code": "VARCHAR",
                "title": "VARCHAR",
                "summary": "VARCHAR",
                "tags": "VARCHAR[]",
                "published_date": "DATE",
                "url": "VARCHAR",
                "kind": "VARCHAR",
            }
        }
    }


def _rules(report: Any) -> set[str]:
    return {item.rule for item in report.errors}


def test_clean_profile_passes_all_hygiene_checks() -> None:
    report = check_index_hygiene(_base_profile(), schemas=_base_schemas())
    assert report.ok
    assert report.findings == ()
    report.require_clean()


def test_classify_column_type_handles_flat_lists_and_rejects_nested_structs() -> None:
    assert classify_column_type("VARCHAR") == "scalar"
    assert classify_column_type("VARCHAR[]") == "scalar_list"
    assert classify_column_type("LIST<INT64>") == "scalar_list"
    assert classify_column_type("STRUCT(a INT, b VARCHAR)") == "nested"
    assert classify_column_type("STRUCT[]") == "nested"
    assert classify_column_type("LIST<STRUCT(a INT)>") == "nested"
    assert classify_column_type("MAP<VARCHAR, INT>") == "nested"
    assert classify_column_type({"logicalType": "array", "items": {"logicalType": "string"}}) == "scalar_list"
    assert classify_column_type({"logicalType": "array", "items": {"logicalType": "object"}}) == "nested"


def test_schema_type_parity_and_dataset_alias_drift_fail_closed() -> None:
    # Missing column in rowSearch.
    prof = _base_profile()
    prof["rowSearch"][0]["tables"][0]["text"].append("nonexistent_col")
    rep = check_index_hygiene(prof, schemas=_base_schemas())
    assert "schema_parity" in _rules(rep)
    with pytest.raises(CodedError) as exc:
        rep.require_clean()
    assert exc.value.code == INDEX_HYGIENE_CODE

    # STRUCT[] column in rowSearch.text and exactKeyIndex.payloadFields.
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["docs"]["nested_items"] = "STRUCT[]"
    prof["rowSearch"][0]["tables"][0]["text"].append("nested_items")
    prof["exactKeyIndex"][0]["tables"][0]["payloadFields"].append("nested_items")
    rep = check_index_hygiene(prof, schemas=schemas)
    assert "type_parity" in _rules(rep)
    assert sum(1 for item in rep.errors if item.rule == "type_parity") == 2

    # Flat list allowed in text/identifiers, disallowed in title/facets/date/exactKeyIndex lookup key.
    prof = _base_profile()
    prof["rowSearch"][0]["tables"][0]["title"] = "tags"
    prof["rowSearch"][0]["tables"][0]["facets"] = ["tags"]
    prof["exactKeyIndex"][0]["tables"][0]["lookupIndexes"][0]["fields"] = ["tags"]
    rep = check_index_hygiene(prof, schemas=_base_schemas())
    assert sum(1 for item in rep.errors if item.rule == "type_parity") == 3

    # Dataset-alias drift (e.g. 'entity-identifiers' vs live 'identifiers').
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["identifiers"] = {"entity_id": "VARCHAR"}
    prof["exactKeyIndex"][0]["tables"].append(
        {
            "dataset": "entity-identifiers",
            "lookupIndexes": [{"name": "by_id", "fields": ["entity_id"], "keyEncoding": "raw", "cardinality": "one-to-many"}],
        }
    )
    rep = check_index_hygiene(prof, schemas=schemas)
    assert "dataset_alias" in _rules(rep)


def test_all_catalog_graph_index_coverage_catches_silent_drop() -> None:
    prof = _base_profile()
    prof["catalogs"]["ref-cat"] = {}
    rep = check_index_hygiene(prof, schemas=_base_schemas())
    assert "graph_index_coverage" in _rules(rep)
    assert any(item.catalog == "ref-cat" for item in rep.errors)

    # Duplicate graphIndex entry also fails closed.
    prof = _base_profile()
    prof["graphIndex"].append(dict(prof["graphIndex"][0]))
    rep = check_index_hygiene(prof, schemas=_base_schemas())
    assert "graph_index_coverage" in _rules(rep)


@pytest.mark.parametrize("col", sorted(DEFAULT_BARE_INTEGER_COLUMNS))
def test_bare_integer_columns_rejected_in_text_and_identifiers(col: str) -> None:
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["docs"][col] = "BIGINT"
    prof["rowSearch"][0]["tables"][0]["text"] = ["summary", col]
    prof["rowSearch"][0]["tables"][0]["identifiers"] = [col]
    rep = check_index_hygiene(prof, schemas=schemas)
    assert sum(1 for item in rep.errors if item.rule == "bare_integer_column") == 2


@pytest.mark.parametrize("col", sorted(DEFAULT_INGEST_DATE_COLUMNS))
def test_ingest_timestamps_rejected_as_primary_date(col: str) -> None:
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["docs"][col] = "TIMESTAMP"
    prof["rowSearch"][0]["tables"][0]["date"] = col
    rep = check_index_hygiene(prof, schemas=schemas)
    assert "ingest_date_masquerade" in _rules(rep)


@pytest.mark.parametrize("col", sorted(DEFAULT_NOISE_FACET_COLUMNS))
def test_noise_facets_and_empty_text_and_raw_json_rejected(col: str) -> None:
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["docs"][col] = "VARCHAR"
    schemas["alpha"]["docs"]["payload_json"] = "VARCHAR"
    prof["rowSearch"][0]["tables"][0]["facets"] = [col]
    prof["rowSearch"][0]["tables"][0]["text"] = ["payload_json"]
    rep = check_index_hygiene(prof, schemas=schemas)
    assert {"noise_facet", "raw_json_text"} <= _rules(rep)

    prof2 = _base_profile()
    prof2["rowSearch"][0]["tables"][0]["text"] = []
    rep2 = check_index_hygiene(prof2, schemas=_base_schemas())
    assert "empty_text" in _rules(rep2)


def test_tarjan_scc_oriented_equity_and_succession_acyclicity() -> None:
    # DAG passes cleanly.
    assert find_tarjan_cycles([("A", "B"), ("B", "C"), ("A", "C")]) == ()
    # Self-loop and multi-node SCCs detected deterministically.
    assert find_tarjan_cycles([("A", "A")]) == (("A",),)
    assert find_tarjan_cycles([("A", "B"), ("B", "C"), ("C", "A"), ("C", "D")]) == (("A", "B", "C"),)
    # Deep chain (> 1500 nodes) proves iterative Tarjan avoids RecursionError.
    deep = [(f"n{i}", f"n{i + 1}") for i in range(1600)]
    assert find_tarjan_cycles(deep) == ()

    # Oriented equity cycle fails closed; excluded management/CHOW predicates pass even when cyclic.
    eq_cycle = [
        {"source": "co1", "target": "co2", "predicate": "equity_owns"},
        {"source": "co2", "target": "co1", "predicate": "equity_owns"},
    ]
    assert {f.rule for f in check_oriented_acyclicity(eq_cycle)} == {"equity_cycle"}

    excluded_cycles = [
        {"source": "co1", "target": "co2", "predicate": "cms_managing_control_of"},
        {"source": "co2", "target": "co1", "predicate": "cms_managing_control_of"},
        {"source": "h1", "target": "h2", "predicate": "cms_chow_successor_of"},
        {"source": "h2", "target": "h1", "predicate": "cms_chow_successor_of"},
    ]
    assert check_oriented_acyclicity(excluded_cycles) == []

    # Succession cycle fails closed.
    succ_cycle = [
        {"source": "e1", "target": "e2", "dataset": "entity-successions", "predicate": "successor_of"},
        {"source": "e2", "target": "e1", "dataset": "entity-successions", "predicate": "successor_of"},
    ]
    assert {f.rule for f in check_oriented_acyclicity(succ_cycle)} == {"succession_cycle"}


def test_rule_xxiii_privacy_visibility_blocked_and_small_cell_gates() -> None:
    # Rule XXIII: fec-* and irs527-* require excludeFromSuperIndex: true.
    for ds in ("fec-committees", "irs527-filings"):
        prof = _base_profile()
        schemas = _base_schemas()
        schemas["alpha"][ds] = {"id": "VARCHAR", "name": "VARCHAR"}
        prof["rowSearch"][0]["tables"].append({"dataset": ds, "title": "name", "text": ["name"]})
        assert "rule_xxiii_super_index" in _rules(check_index_hygiene(prof, schemas=schemas))
        prof["rowSearch"][0]["tables"][-1]["excludeFromSuperIndex"] = False
        assert "rule_xxiii_super_index" in _rules(check_index_hygiene(prof, schemas=schemas))
        prof["rowSearch"][0]["tables"][-1]["excludeFromSuperIndex"] = True
        assert "rule_xxiii_super_index" not in _rules(check_index_hygiene(prof, schemas=schemas))

    # visibility_rank totality guard on rowSearch, exactKeyIndex, and graphIndex.
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["entities"] = {"entity_id": "VARCHAR", "canonical_name": "VARCHAR", "visibility_rank": "BIGINT"}
    prof["rowSearch"][0]["tables"].append(
        {"dataset": "entities", "title": "canonical_name", "text": ["canonical_name"], "metadataFields": ["visibility_rank"]}
    )
    prof["exactKeyIndex"][0]["tables"].append(
        {
            "dataset": "entities",
            "lookupIndexes": [{"name": "by_id", "fields": ["entity_id"], "keyEncoding": "raw", "cardinality": "one-to-one"}],
        }
    )
    prof["graphIndex"][0]["nodeTables"].append({"nodeIndex": 1, "external": False, "dataset": "entities", "key": ["entity_id"]})
    prof["graphIndex"][0]["edgeTypes"].append(
        {"edgeTypeId": 0, "id": "urn:rel:self", "origin": "catalog", "sourceNode": 1, "targetNode": 1, "sourceWhen": None, "targetWhen": None, "crossCatalogStub": False}
    )
    rep = check_index_hygiene(prof, schemas=schemas)
    assert {"visibility_rank_guard", "visibility_rank_cross_plane"} <= _rules(rep)

    # Guarding all 3 planes passes cleanly.
    prof["rowSearch"][0]["tables"][-1]["suggestFilters"] = {"visibility_rank": ["0"]}
    prof["exactKeyIndex"][0]["tables"][-1]["suggestFilters"] = {"visibility_rank": ["0"]}
    prof["graphIndex"][0]["edgeTypes"][0]["sourceWhen"] = {"field": "visibility_rank", "equals": 0}
    prof["graphIndex"][0]["edgeTypes"][0]["targetWhen"] = {"field": "visibility_rank", "equals": 0}
    assert check_index_hygiene(prof, schemas=schemas).ok

    # Non-zero suggestFilters value fails closed.
    prof["rowSearch"][0]["tables"][-1]["suggestFilters"] = {"visibility_rank": ["0", "1"]}
    assert "visibility_rank_guard" in _rules(check_index_hygiene(prof, schemas=schemas))

    # Quarantined / Ring-1 / raw AO-10 child tables fail closed.
    for bad_ds, meta in (
        ("courtlistener-bankruptcy-dockets", {}),
        ("ao10-gifts", {}),
        ("judicial-panel", {"privacyRing": 1}),
    ):
        prof = _base_profile()
        schemas = _base_schemas()
        schemas["alpha"][bad_ds] = {"id": "VARCHAR", "name": "VARCHAR"}
        prof["rowSearch"][0]["tables"].append({"dataset": bad_ds, "title": "name", "text": ["name"]})
        rep = check_index_hygiene(prof, schemas=schemas, dataset_metadata={"alpha": {bad_ds: meta}})
        assert "quarantined_table" in _rules(rep)

    # Unfiltered blocked tables fail closed; blocked=FALSE passes.
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["opinions"] = {"id": "VARCHAR", "title": "VARCHAR", "blocked": "BOOLEAN"}
    prof["rowSearch"][0]["tables"].append({"dataset": "opinions", "title": "title", "text": ["title"]})
    assert "unfiltered_blocked_table" in _rules(check_index_hygiene(prof, schemas=schemas))
    prof["rowSearch"][0]["tables"][-1]["suggestFilters"] = {"blocked": ["true"]}
    assert "unfiltered_blocked_table" in _rules(check_index_hygiene(prof, schemas=schemas))
    prof["rowSearch"][0]["tables"][-1]["suggestFilters"] = {"blocked": ["false"]}
    assert "unfiltered_blocked_table" not in _rules(check_index_hygiene(prof, schemas=schemas))

    # Raw k < 11 panel fails closed; suppressionApplied=true or k >= 11 passes.
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["panel"] = {"id": "VARCHAR", "name": "VARCHAR"}
    prof["rowSearch"][0]["tables"].append({"dataset": "panel", "title": "name", "text": ["name"]})
    assert "small_cell_panel" in _rules(
        check_index_hygiene(prof, schemas=schemas, dataset_metadata={"alpha": {"panel": {"minCellSize": 5}}})
    )
    assert "small_cell_panel" not in _rules(
        check_index_hygiene(
            prof, schemas=schemas, dataset_metadata={"alpha": {"panel": {"minCellSize": 5, "suppressionApplied": True}}}
        )
    )
    assert "small_cell_panel" not in _rules(
        check_index_hygiene(prof, schemas=schemas, dataset_metadata={"alpha": {"panel": {"minCellSize": 11}}})
    )

    # Custom policy from mapping validates types fail-closed.
    with pytest.raises(CodedError) as bad_pol:
        IndexHygienePolicy.from_mapping({"minCellSize": 0})
    assert bad_pol.value.code == INDEX_HYGIENE_CODE


def test_ddk_check_cli_runs_fail_closed_index_hygiene(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    def write_project(offers: dict[str, Any], hygiene: dict[str, Any] | None = None) -> Path:
        proj_dir = tmp_path / ("bad" if hygiene is None and offers["rowSearch"]["tables"][0]["text"] == [] else "ok")
        proj_dir.mkdir(exist_ok=True)
        contract = {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "urn:example:contract:docs",
            "version": "1.0.0",
            "schema": [
                {
                    "name": "docs",
                    "properties": [
                        {"name": "doc_code", "logicalType": "string", "required": True},
                        {"name": "title", "logicalType": "string"},
                        {"name": "summary", "logicalType": "string"},
                    ],
                }
            ],
        }
        (proj_dir / "docs.odcs.json").write_text(json.dumps(contract), encoding="utf-8")
        extensions: dict[str, Any] = {INDEX_OFFERS_EXT: offers}
        if hygiene is not None:
            extensions[INDEX_HYGIENE_EXT] = hygiene
        project = {
            "specVersion": "0.1",
            "kind": "project",
            "id": "urn:example:project:hygiene",
            "version": "1.0.0",
            "artifacts": {"docs": {"kind": "dataset", "path": "docs.odcs.json", "object": "docs"}},
            "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
            "extensions": extensions,
        }
        path = proj_dir / "ddk.project.json"
        path.write_text(json.dumps(project), encoding="utf-8")
        return path

    bad_path = write_project(
        {
            "rowSearch": {
                "url": "https://index.example/alpha",
                "tables": [{"dataset": "docs", "title": "title", "text": []}],
            }
        }
    )
    bad_code = cli.main(["check", str(bad_path), "--format", "json"])
    bad_report = json.loads(capsys.readouterr().out)
    assert bad_code == 1
    assert bad_report["decision"] == "failed"
    assert any(
        check["requirement"] == "DDK-CATALOG-005"
        and any(d["code"] == INDEX_HYGIENE_CODE for d in check["diagnostics"])
        for check in bad_report["checks"]
    )

    good_path = write_project(
        {
            "rowSearch": {
                "url": "https://index.example/alpha",
                "tables": [{"dataset": "docs", "title": "title", "text": ["summary"]}],
            }
        },
        hygiene={"policy": {"requireAllCatalogGraphIndex": False}},
    )
    good_report = check_project(good_path)
    assert good_report["decision"] == "passed"
    assert any(c["requirement"] == "DDK-CATALOG-005" and c["status"] == "passed" for c in good_report["checks"])


def test_exclude_from_super_index_end_to_end_and_title_release_guard(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    tables = {
        ("alpha", "core-docs"): ({"alias": "core-docs"}, {"id": {}, "name": {}, "body": {}}),
        ("alpha", "fec-filings"): ({"alias": "fec-filings"}, {"id": {}, "name": {}, "body": {}}),
    }
    entry = {
        "catalog": "alpha",
        "url": "https://index.example/alpha",
        "tables": [
            {"dataset": "core-docs", "title": "name", "text": ["body"]},
            {"dataset": "fec-filings", "title": "name", "text": ["body"], "excludeFromSuperIndex": True},
        ],
    }
    kept, missing = resolve_row_search([entry], tables)
    assert kept == [entry] and missing == []
    compiled = super_index_row_search(kept)
    assert [t["dataset"] for t in compiled[0]["tables"]] == ["core-docs"]
    assert [t["dataset"] for t in row_search.select_super_index_tables(entry["tables"])] == ["core-docs"]

    # Non-boolean excludeFromSuperIndex fails closed.
    bad_entry = {**entry, "tables": [{**entry["tables"][1], "excludeFromSuperIndex": "yes"}]}
    with pytest.raises(CodedError) as bad:
        resolve_row_search([bad_entry], tables)
    assert bad.value.code == "CATALOG-FEDERATION"

    # title_release refuses an all-titles manifest containing excludeFromSuperIndex: true.
    bundle = tmp_path / "all-titles"
    bundle.mkdir()
    (bundle / "pack.bin").write_bytes(b"ok")
    with pytest.raises(CodedError) as pub_err:
        row_search.title_release(
            bundle,
            {
                "schemaVersion": "fs-all-titles-superindex-v1",
                "audienceScope": "public",
                "planes": {"superIndex": {"audienceScope": "public", "tables": entry["tables"]}},
            },
        )
    assert pub_err.value.code == "DDK-INDEX-PUBLISH"

    # build_row_search retains excludeFromSuperIndex: true inside its own catalog current.json.
    blobs = {
        "core-docs": _parquet(id=["1"], name=["Core"], body=["Text"]),
        "fec-filings": _parquet(id=["2"], name=["Campaign"], body=["Text"]),
    }

    def fake_index(*_: Any) -> tuple[dict[str, Any], None, dict[tuple[str, str], Any]]:
        identities = [
            {"dataset": ds, "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "id"}]}]}
            for ds in blobs
        ]
        meta_tables = {
            ("alpha", ds): (
                {
                    "alias": ds,
                    "location": ds,
                    "sha256": sha256(data).hexdigest(),
                    "byteSize": len(data),
                    "catalogSha256": "a" * 64,
                    "binding": {"datasetId": f"urn:{ds}", "versionId": sha256(data).hexdigest()[:8]},
                },
                dict.fromkeys(pq.read_schema(BytesIO(data)).names),
            )
            for ds, data in blobs.items()
        }
        return {"alpha": {"id": "urn:alpha", "identities": identities}}, None, meta_tables

    monkeypatch.setattr(row_search, "_catalog_index", fake_index)
    built = row_search.build_row_search(
        {"catalogs": {}, "rowSearch": [entry]},
        {"alpha": tmp_path},
        "alpha",
        tmp_path / "out",
        files=_MemoryFiles(blobs),
        pack=lambda docs, out: (out.mkdir(), (out / "docs.json").write_text(json.dumps(docs))),
    )
    assert [t["dataset"] for t in built["tables"]] == ["core-docs", "fec-filings"]
    assert [t["dataset"] for t in row_search.select_super_index_tables(built["tables"])] == ["core-docs"]


def test_visibility_rank_zero_runtime_enforcement_across_all_planes(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    blobs = {
        "entities": _parquet(
            entity_id=["e0", "e1", "enull"],
            canonical_name=["Public Co", "Hidden Co", "Null Rank Co"],
            visibility_rank=[0, 1, None],
        ),
    }

    def fake_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        digest = sha256(blobs["entities"]).hexdigest()
        meta = {
            "alias": "entities",
            "location": "entities",
            "sha256": digest,
            "byteSize": len(blobs["entities"]),
            "catalogSha256": "a" * 64,
            "binding": {"datasetId": "urn:entities", "versionId": digest[:8]},
        }
        cols = dict.fromkeys(pq.read_schema(BytesIO(blobs["entities"])).names)
        catalog = {
            "id": "urn:alpha",
            "datasets": [{"alias": "entities"}],
            "identities": [{"dataset": "entities", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "entity_id"}]}]}],
            "relationships": [],
        }
        return {"alpha": catalog}, {"alpha": {"catalogSha256": "a" * 64}}, {("alpha", "entities"): (meta, cols)}

    monkeypatch.setattr(row_search, "_catalog_index", fake_index)

    class _CaptureEngine:
        engine_id = "capture"
        capabilities = ("sparse", "facets", "exact_resolve")

        def __init__(self) -> None:
            self.search_rows: list[Any] = []
            self.exact_rows: list[Any] = []

        def pack_table(self, spec: Any, rows: Any, output_dir: Path) -> dict[str, Any]:
            self.search_rows = list(rows)
            (output_dir / "manifest.json").write_text("{}")
            return {"engine_id": self.engine_id, "manifest_file": "manifest.json", "files": ["manifest.json"], "rows": len(self.search_rows), "pinned_meta_bytes": 0, "total_bytes": 2}

        def pack_exact_keys(self, spec: Any, records: Any, output_dir: Path) -> dict[str, Any]:
            batch = list(records)
            self.exact_rows.extend(batch)
            (output_dir / "manifest.json").write_text("{}")
            return {"engine_id": self.engine_id, "manifest_file": "manifest.json", "files": ["manifest.json"], "rows": len(batch), "pinned_meta_bytes": 0, "total_bytes": 2}

    profile = {
        "catalogs": {"alpha": {}},
        "rowSearch": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "schemaVersion": V2_MANIFEST_SCHEMA,
                "tables": [
                    {
                        "dataset": "entities",
                        "title": "canonical_name",
                        "text": ["canonical_name"],
                        "suggestFilters": {"visibility_rank": ["0"]},
                    }
                ],
            }
        ],
        "exactKeyIndex": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "tables": [
                    {
                        "dataset": "entities",
                        "hashShardCount": 2,
                        "shardHashAlgorithm": "sha256_be_u32_mod",
                        "lookupIndexes": [{"name": "by_id", "fields": ["entity_id"], "keyEncoding": "raw", "cardinality": "one-to-one"}],
                        "payloadFields": ["entity_id", "canonical_name"],
                    }
                ],
            }
        ],
    }
    engine = _CaptureEngine()
    res = row_search.build_catalog_indexes(
        profile,
        {"alpha": tmp_path},
        "alpha",
        tmp_path / "idx",
        search_packer=engine,
        exact_key_packer=engine,
        files=_MemoryFiles(blobs),
    )
    assert [r.key for r in engine.search_rows] == [("e0",)]
    assert [r.primary_key for r in engine.exact_rows] == [("e0",)]
    assert res["planes"]["exactKeys"][0]["suggestFilters"] == {"visibility_rank": ["0"]}

    # Graph plane visibility_guard_datasets drops non-zero and null rows.
    nodes_spec = [GraphNodeTableSpec(node_index=0, external=False, dataset="entities", key_columns=("entity_id",))]
    edges_spec = [
        GraphEdgeSpec(
            edge_type_id=0,
            edge_id="urn:rel:self",
            origin="catalog",
            source_node=0,
            target_node=0,
            source_fields=("peer_id",),
            target_fields=("entity_id",),
        )
    ]
    raw_rows = [
        {"entity_id": "e0", "peer_id": "e1", "visibility_rank": 0},
        {"entity_id": "e1", "peer_id": "e0", "visibility_rank": 1},
        {"entity_id": "e2", "peer_id": "e0", "visibility_rank": None},
    ]
    nodes, edges_iter = iter_graph_streams(
        nodes_spec,
        edges_spec,
        lambda _ds, _cols: iter(raw_rows),
        visibility_guard_datasets={"entities"},
    )
    assert [n.key for n in nodes] == [("e0",)]
    assert list(edges_iter) == []

    # exactKeyIndex resolve accepts suggestFilters and rejects non-zero guard at build time.
    ek_tables = {("alpha", "entities"): ({"alias": "entities"}, {"entity_id": {}, "visibility_rank": {}})}
    kept_ek, missing_ek = resolve_exact_key_index(
        [{"catalog": "alpha", "url": "https://index.example/alpha", "tables": [{"dataset": "entities", "lookupIndexes": [{"name": "by_id", "fields": ["entity_id"], "keyEncoding": "raw", "cardinality": "one-to-one"}], "suggestFilters": {"visibility_rank": ["0"]}}]}],
        ek_tables,
    )
    assert len(kept_ek) == 1 and missing_ek == []
    bad_profile = json.loads(json.dumps(profile))
    bad_profile["rowSearch"][0]["tables"][0]["suggestFilters"] = {"visibility_rank": ["0", "1"]}
    with pytest.raises(CodedError) as bad_vis:
        row_search.build_catalog_indexes(
            bad_profile,
            {"alpha": tmp_path},
            "alpha",
            tmp_path / "idx-bad",
            search_packer=engine,
            files=_MemoryFiles(blobs),
        )
    assert bad_vis.value.code == "CATALOG-ROW-SEARCH"


def test_review_regressions_p0_3_p1_4_p1_5_p2(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # P1-4: quarantined_table, unfiltered_blocked_table, and small_cell_panel apply to exactKeyIndex and graphIndex too.
    prof = _base_profile()
    schemas = _base_schemas()
    schemas["alpha"]["ao10-gifts"] = {"id": "VARCHAR"}
    schemas["alpha"]["opinion-tbl"] = {"id": "VARCHAR", "blocked": "BOOLEAN"}
    schemas["alpha"]["panel-tbl"] = {"id": "VARCHAR"}
    prof["exactKeyIndex"][0]["tables"].extend([
        {"dataset": "ao10-gifts", "lookupIndexes": [{"name": "by_id", "fields": ["id"], "keyEncoding": "raw", "cardinality": "one-to-one"}]},
        {"dataset": "opinion-tbl", "lookupIndexes": [{"name": "by_id", "fields": ["id"], "keyEncoding": "raw", "cardinality": "one-to-one"}]},
        {"dataset": "panel-tbl", "lookupIndexes": [{"name": "by_id", "fields": ["id"], "keyEncoding": "raw", "cardinality": "one-to-one"}]},
    ])
    prof["graphIndex"][0]["nodeTables"].extend([
        {"nodeIndex": 1, "external": False, "dataset": "ao10-gifts", "key": ["id"]},
        {"nodeIndex": 2, "external": False, "dataset": "opinion-tbl", "key": ["id"]},
        {"nodeIndex": 3, "external": False, "dataset": "panel-tbl", "key": ["id"]},
    ])
    rep = check_index_hygiene(
        prof,
        schemas=schemas,
        dataset_metadata={"alpha": {"panel-tbl": {"minCellSize": 5}}},
    )
    ek_rules = {f.rule for f in rep.errors if f.pointer.startswith("/exactKeyIndex/")}
    gr_rules = {f.rule for f in rep.errors if f.pointer.startswith("/graphIndex/")}
    assert {"quarantined_table", "unfiltered_blocked_table", "small_cell_panel"} <= ek_rules
    assert {"quarantined_table", "unfiltered_blocked_table", "small_cell_panel"} <= gr_rules

    # P1-5a: exactKeyIndex-only visibility_rank guard catches missing rowSearch guard even with schemas omitted.
    prof_ek_only = _base_profile()
    prof_ek_only["exactKeyIndex"][0]["tables"][0]["suggestFilters"] = {"visibility_rank": ["0"]}
    rep_ek_only = check_index_hygiene(prof_ek_only)
    assert "visibility_rank_guard" in _rules(rep_ek_only)
    # P1-5b: isolated guarded graphIndex nodeTable with no incident edgeTypes fails closed.
    assert any(
        f.rule == "visibility_rank_cross_plane" and f.pointer.startswith("/graphIndex/")
        for f in rep_ek_only.errors
    )

    # P1-5c: non-mapping urn:ddk:catalog:index-hygiene fails closed (never passes silently).
    proj_dir = tmp_path / "bad-ext"
    proj_dir.mkdir()
    (proj_dir / "docs.odcs.json").write_text(
        json.dumps(
            {
                "apiVersion": "v3.2.0",
                "kind": "DataContract",
                "id": "urn:example:contract:docs",
                "version": "1.0.0",
                "schema": [{"name": "docs", "properties": [{"name": "doc_code", "logicalType": "string", "required": True}]}],
            }
        ),
        encoding="utf-8",
    )
    bad_proj = proj_dir / "ddk.project.json"
    bad_proj.write_text(
        json.dumps(
            {
                "specVersion": "0.1",
                "kind": "project",
                "id": "urn:example:project:bad-hygiene-ext",
                "version": "1.0.0",
                "artifacts": {"docs": {"kind": "dataset", "path": "docs.odcs.json", "object": "docs"}},
                "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
                "extensions": {INDEX_HYGIENE_EXT: ["not-an-object"]},
            }
        ),
        encoding="utf-8",
    )
    bad_report = check_project(bad_proj)
    assert bad_report["decision"] == "failed"
    assert any(c["requirement"] == "DDK-CATALOG-005" and c["status"] == "failed" for c in bad_report["checks"])

    # P2: JSONB classified as nested, unknown rejected, metadataFields scalar-only, extra when keys rejected, malformed graphIndex flagged.
    assert classify_column_type("JSONB") == "nested"
    assert classify_column_type({"logicalType": "string", "physicalType": "VARCHAR[]"}) == "scalar_list"
    prof_p2 = _base_profile()
    schemas_p2 = _base_schemas()
    schemas_p2["alpha"]["docs"]["weird"] = "TOTALLY_CUSTOM_TYPE"
    prof_p2["rowSearch"][0]["tables"][0]["metadataFields"] = ["tags", "weird"]
    prof_p2["graphIndex"].append("not-a-mapping")  # type: ignore[arg-type]
    rep_p2 = check_index_hygiene(prof_p2, schemas=schemas_p2)
    assert sum(1 for f in rep_p2.errors if f.rule == "type_parity") == 2
    assert any(f.rule == "graph_index_coverage" and f.pointer == "/graphIndex/1" for f in rep_p2.errors)
    # Extra key in when clause must not satisfy visibility_rank==0 guard.
    prof_when = _base_profile()
    prof_when["rowSearch"][0]["tables"][0]["suggestFilters"] = {"visibility_rank": ["0"]}
    prof_when["exactKeyIndex"][0]["tables"][0]["suggestFilters"] = {"visibility_rank": ["0"]}
    prof_when["graphIndex"][0]["edgeTypes"] = [
        {
            "edgeTypeId": 0,
            "id": "urn:rel:self",
            "origin": "catalog",
            "sourceNode": 0,
            "targetNode": 0,
            "sourceWhen": {"field": "visibility_rank", "equals": 0, "extra": True},
            "targetWhen": {"field": "visibility_rank", "equals": 0},
            "crossCatalogStub": False,
        }
    ]
    assert "visibility_rank_cross_plane" in _rules(check_index_hygiene(prof_when, schemas=_base_schemas()))

    # P0-3: guard originating ONLY from exactKeyIndex still enforces visibility_rank==0 on Plane 1 search AND stamps suggestFilters.
    blobs = {
        "entities": _parquet(
            entity_id=["e0", "e1"],
            canonical_name=["Public Co", "Hidden Co"],
            visibility_rank=[0, 1],
        ),
    }

    def fake_index(*_: Any) -> tuple[dict[str, Any], dict[str, Any], dict[tuple[str, str], Any]]:
        digest = sha256(blobs["entities"]).hexdigest()
        meta = {
            "alias": "entities",
            "location": "entities",
            "sha256": digest,
            "byteSize": len(blobs["entities"]),
            "catalogSha256": "a" * 64,
            "binding": {"datasetId": "urn:entities", "versionId": digest[:8]},
        }
        cols = dict.fromkeys(pq.read_schema(BytesIO(blobs["entities"])).names)
        catalog = {
            "id": "urn:alpha",
            "datasets": [{"alias": "entities"}],
            "identities": [{"dataset": "entities", "kind": "key", "scope": "dataset_version", "fields": [{"path": [{"field": "entity_id"}]}]}],
            "relationships": [],
        }
        return {"alpha": catalog}, {"alpha": {"catalogSha256": "a" * 64}}, {("alpha", "entities"): (meta, cols)}

    monkeypatch.setattr(row_search, "_catalog_index", fake_index)

    class _CaptureSearch:
        engine_id = "cap"
        capabilities = ("sparse", "facets", "exact_resolve")

        def __init__(self) -> None:
            self.search_rows: list[Any] = []

        def pack_table(self, spec: Any, rows: Any, output_dir: Path) -> dict[str, Any]:
            self.search_rows = list(rows)
            (output_dir / "manifest.json").write_text("{}")
            return {"engine_id": self.engine_id, "manifest_file": "manifest.json", "files": ["manifest.json"], "rows": len(self.search_rows), "pinned_meta_bytes": 0, "total_bytes": 2}

    cap = _CaptureSearch()
    cross_profile = {
        "catalogs": {"alpha": {}},
        "rowSearch": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "schemaVersion": V2_MANIFEST_SCHEMA,
                "tables": [{"dataset": "entities", "title": "canonical_name", "text": ["canonical_name"]}],
            }
        ],
        "exactKeyIndex": [
            {
                "catalog": "alpha",
                "url": "https://index.example/alpha",
                "tables": [
                    {
                        "dataset": "entities",
                        "lookupIndexes": [{"name": "by_id", "fields": ["entity_id"], "keyEncoding": "raw", "cardinality": "one-to-one"}],
                        "suggestFilters": {"visibility_rank": ["0"]},
                    }
                ],
            }
        ],
    }
    res_cross = row_search.build_catalog_indexes(
        cross_profile,
        {"alpha": tmp_path},
        "alpha",
        tmp_path / "idx-cross",
        search_packer=cap,
        files=_MemoryFiles(blobs),
    )
    assert [r.key for r in cap.search_rows] == [("e0",)]
    assert res_cross["planes"]["search"][0]["suggestFilters"] == {"visibility_rank": ["0"]}

