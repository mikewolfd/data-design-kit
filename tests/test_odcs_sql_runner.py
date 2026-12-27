"""Tests for ``ddk.odcs_sql_runner`` and ``ddk quality-counters`` CLI."""

from __future__ import annotations

from datetime import date, datetime, timezone
from decimal import Decimal
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from ddk import odcs_sql_runner
from ddk.catalog import build_catalog
from ddk.documents import CodedError
from ddk.odcs_sql_runner import (
    DEFAULT_SQL_RUNNER_RESOURCES,
    _duckdb_cli_run_tagged_batch,
    _parse_duckdb_cli_json_stream,
    evaluate_catalog_quality,
    evaluate_parquet_quality,
    format_quality_report_human,
)
from ddk.quality import QualityOperationalError, QualityResources

ROOT = Path(__file__).resolve().parents[1]


def _require_duckdb_env() -> bool:
    return os.environ.get("DDK_REQUIRE_DUCKDB_QUALITY", "").strip() == "1"


def _available_duckdb_engines() -> list[str]:
    engines: list[str] = []
    if importlib.util.find_spec("duckdb") is not None:
        engines.append("duckdb-python")
    if shutil.which("duckdb"):
        engines.append("duckdb-cli")
    return engines


def _require_duckdb_python() -> str:
    if importlib.util.find_spec("duckdb") is None:
        msg = "duckdb Python package is not installed"
        if _require_duckdb_env():
            pytest.fail(f"DDK_REQUIRE_DUCKDB_QUALITY=1: {msg}")
        pytest.skip(msg)
    return "duckdb-python"


def _require_duckdb_engines() -> list[str]:
    engines = _available_duckdb_engines()
    if not engines:
        msg = "Neither duckdb Python package nor duckdb CLI is available"
        if _require_duckdb_env():
            pytest.fail(f"DDK_REQUIRE_DUCKDB_QUALITY=1: {msg}")
        pytest.skip(msg)
    if _require_duckdb_env() and "duckdb-python" not in engines:
        pytest.fail("DDK_REQUIRE_DUCKDB_QUALITY=1: duckdb Python package is required")
    return engines


def _full_contract_and_schema() -> tuple[pa.Schema, dict]:
    arrow_schema = pa.schema(
        [
            pa.field("pk_a", pa.int64(), nullable=True),
            pa.field("pk_b", pa.string(), nullable=True),
            pa.field("email_or_code", pa.string(), nullable=True),
            pa.field("region", pa.string(), nullable=True),
            pa.field("tier_code", pa.string(), nullable=True),
            pa.field("amount_cents", pa.int64(), nullable=True),
            pa.field("margin_ratio", pa.float64(), nullable=True),
            pa.field("event_date", pa.date32(), nullable=True),
            pa.field("event_ts", pa.timestamp("us", tz="UTC"), nullable=True),
            pa.field("tags", pa.list_(pa.string()), nullable=True),
        ]
    )
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:ddk:test:full-quality-contract",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "events",
                "logicalType": "object",
                "customProperties": [
                    {"vendor": "ddk", "property": "rowIdentity", "value": ["pk_a", "pk_b"]},
                ],
                "properties": [
                    {"name": "pk_a", "logicalType": "integer", "required": True},
                    {"name": "pk_b", "logicalType": "string", "required": True},
                    {
                        "name": "email_or_code",
                        "logicalType": "string",
                        "unique": True,
                        "logicalTypeOptions": {
                            "minLength": 4,
                            "maxLength": 10,
                            "pattern": "^C-[0-9]{2,}$",
                        },
                    },
                    {
                        "name": "region",
                        "logicalType": "string",
                        "required": True,
                        "enum": [{"value": "NA"}, {"value": "EU"}, {"value": "APAC"}],
                    },
                    {
                        "name": "tier_code",
                        "logicalType": "string",
                        "quality": [
                            {"id": "tier-enum", "validValues": ["gold", "silver"]},
                            {"id": "tier-pattern", "pattern": "^[a-z]+$"},
                        ],
                    },
                    {
                        "name": "amount_cents",
                        "logicalType": "integer",
                        "logicalTypeOptions": {"minimum": 0, "maximum": 10000},
                        "quality": [
                            {
                                "id": "even-cents",
                                "type": "sql",
                                "query": "SELECT COUNT(*) FROM ${object} WHERE (${property} % 2) <> 0",
                                "mustBe": 0,
                            }
                        ],
                    },
                    {
                        "name": "margin_ratio",
                        "logicalType": "number",
                        "logicalTypeOptions": {
                            "exclusiveMinimum": 0.0,
                            "exclusiveMaximum": 1.0,
                        },
                    },
                    {
                        "name": "event_date",
                        "logicalType": "date",
                        "quality": [
                            {
                                "id": "event-date-window",
                                "mustBeBetween": ["2025-01-01", "2026-12-31"],
                            }
                        ],
                    },
                    {
                        "name": "event_ts",
                        "logicalType": "timestamp",
                        "quality": [
                            {
                                "id": "event-ts-window",
                                "mustBeBetween": [
                                    "2025-01-01T00:00:00Z",
                                    "2026-12-31T23:59:59Z",
                                ],
                            }
                        ],
                    },
                    {
                        "name": "tags",
                        "logicalType": "array",
                        "items": {"logicalType": "string"},
                        "logicalTypeOptions": {
                            "minItems": 1,
                            "maxItems": 3,
                            "uniqueItems": True,
                        },
                    },
                ],
                "quality": [
                    {
                        "id": "no-huge-na",
                        "type": "sql",
                        "query": 'SELECT COUNT(*) FROM ${object} WHERE "region" = \'NA\' AND "amount_cents" > 5000',
                        "mustBe": 0,
                    },
                    {
                        "id": "bounded-rows",
                        "metric": "rowCount",
                        "mustBeLessOrEqualTo": 2,
                    },
                ],
            }
        ],
    }
    return arrow_schema, contract


def test_importing_odcs_sql_runner_does_not_import_duckdb():
    code = """
import importlib.abc, sys
class DenyDuckDB(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path, target=None):
        if fullname.split('.')[0] in {'duckdb', 'ddk.adapters'} or fullname.startswith('ddk.adapters'):
            raise RuntimeError('Disallowed eager import: ' + fullname)
sys.meta_path.insert(0, DenyDuckDB())
import ddk
import ddk.odcs_sql_runner
assert 'duckdb' not in sys.modules
"""
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr


def test_fail_closed_env_guard_raises_when_duckdb_missing(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DDK_REQUIRE_DUCKDB_QUALITY", "1")
    monkeypatch.setattr(importlib.util, "find_spec", lambda name: None)
    monkeypatch.setattr(shutil, "which", lambda name: None)
    with pytest.raises(pytest.fail.Exception, match="DDK_REQUIRE_DUCKDB_QUALITY=1"):
        _require_duckdb_python()
    with pytest.raises(pytest.fail.Exception, match="DDK_REQUIRE_DUCKDB_QUALITY=1"):
        _require_duckdb_engines()


def test_duckdb_python_and_cli_parity_across_all_rule_kinds(tmp_path: Path):
    engines = _require_duckdb_engines()
    _require_duckdb_python()
    schema, contract = _full_contract_and_schema()

    # 1. Empty 0-row file passes with integer zeros across all engines.
    empty_pq = tmp_path / "empty.parquet"
    pq.write_table(pa.Table.from_pylist([], schema=schema), empty_pq)
    empty_reports = [evaluate_parquet_quality(empty_pq, contract, engine=eng) for eng in engines]
    for rep in empty_reports:
        assert rep["decision"] == "passed", rep
        assert rep["dialect"] == "duckdb"
        assert rep["rules_failed"] == 0
        assert all(
            r["observed"] == 0 and isinstance(r["observed"], int) and not isinstance(r["observed"], bool)
            for r in rep["datasets"][0]["results"]
        )
    if len(empty_reports) > 1:
        assert empty_reports[0]["datasets"][0]["results"] == empty_reports[1]["datasets"][0]["results"]

    # 2. Clean 2-row file passes with zero violations.
    clean_pq = tmp_path / "clean.parquet"
    pq.write_table(
        pa.Table.from_pylist(
            [
                {
                    "pk_a": 1,
                    "pk_b": "A",
                    "email_or_code": "C-10",
                    "region": "NA",
                    "tier_code": "gold",
                    "amount_cents": 200,
                    "margin_ratio": 0.25,
                    "event_date": date(2026, 2, 1),
                    "event_ts": datetime(2026, 2, 1, 12, 0, tzinfo=timezone.utc),
                    "tags": ["alpha", "beta"],
                },
                {
                    "pk_a": 2,
                    "pk_b": "B",
                    "email_or_code": "C-2026",
                    "region": "EU",
                    "tier_code": "silver",
                    "amount_cents": 8000,
                    "margin_ratio": 0.75,
                    "event_date": date(2026, 3, 1),
                    "event_ts": datetime(2026, 3, 1, 8, 30, tzinfo=timezone.utc),
                    "tags": ["gamma"],
                },
            ],
            schema=schema,
        ),
        clean_pq,
    )
    clean_reports = [evaluate_parquet_quality(clean_pq, contract, engine=eng) for eng in engines]
    for rep in clean_reports:
        assert rep["decision"] == "passed", rep
        assert rep["rules_passed"] == rep["rules_checked"]
    if len(clean_reports) > 1:
        assert clean_reports[0]["datasets"][0]["results"] == clean_reports[1]["datasets"][0]["results"]

    # 3. Planted violations across EVERY rule kind: python and cli match 100%.
    bad_pq = tmp_path / "bad.parquet"
    pq.write_table(
        pa.Table.from_pylist(
            [
                {
                    "pk_a": 1,
                    "pk_b": "DUP",
                    "email_or_code": "C-1",  # minLength < 4 & pattern fails
                    "region": "NA",
                    "tier_code": "BRONZE",  # tier-enum & tier-pattern fail
                    "amount_cents": 6001,  # odd -> even-cents fails; NA & >5000 -> no-huge-na fails
                    "margin_ratio": 0.0,  # exclusiveMinimum fails
                    "event_date": date(2024, 1, 1),  # event-date-window fails
                    "event_ts": datetime(2024, 1, 1, tzinfo=timezone.utc),  # event-ts-window fails
                    "tags": [],  # minItems fails
                },
                {
                    "pk_a": 1,
                    "pk_b": "DUP",  # composite PK duplicate
                    "email_or_code": "C-99",
                    "region": "LATAM",  # enum fails
                    "tier_code": "gold",
                    "amount_cents": -2,  # minimum fails
                    "margin_ratio": 1.0,  # exclusiveMaximum fails
                    "event_date": date(2026, 5, 1),
                    "event_ts": datetime(2026, 5, 1, tzinfo=timezone.utc),
                    "tags": ["x", "x"],  # uniqueItems fails
                },
                {
                    "pk_a": None,  # required fails
                    "pk_b": "OK",
                    "email_or_code": "C-99",  # unique fails
                    "region": "EU",
                    "tier_code": "silver",
                    "amount_cents": 20000,  # maximum fails
                    "margin_ratio": 0.5,
                    "event_date": date(2026, 6, 1),
                    "event_ts": datetime(2026, 6, 1, tzinfo=timezone.utc),
                    "tags": ["a", "b", "c", "d"],  # maxItems fails
                },
                {
                    "pk_a": 4,
                    "pk_b": "OK2",
                    "email_or_code": "C-123456789",  # maxLength > 10 fails
                    "region": None,  # required fails
                    "tier_code": "gold",
                    "amount_cents": 100,
                    "margin_ratio": 0.5,
                    "event_date": date(2026, 6, 1),
                    "event_ts": datetime(2026, 6, 1, tzinfo=timezone.utc),
                    "tags": ["ok"],
                },
            ],
            schema=schema,
        ),
        bad_pq,
    )
    # 4 rows also violates bounded-rows (mustBeLessOrEqualTo: 2).
    bad_reports = [evaluate_parquet_quality(bad_pq, contract, engine=eng) for eng in engines]
    for rep in bad_reports:
        assert rep["decision"] == "failed"
        by_id = {r["id"]: r["observed"] for r in rep["datasets"][0]["results"]}
        assert by_id["pk_a:required"] == 1
        assert by_id["pk_b:required"] == 0
        assert by_id["primary_key:unique"] == 1
        assert by_id["email_or_code:unique"] == 1
        assert by_id["email_or_code:minLength"] == 1
        assert by_id["email_or_code:maxLength"] == 1
        assert by_id["email_or_code:pattern"] == 1
        assert by_id["region:required"] == 1
        assert by_id["region:enum"] == 1
        assert by_id["tier-enum"] == 1
        assert by_id["tier-pattern"] == 1
        assert by_id["amount_cents:minimum"] == 1
        assert by_id["amount_cents:maximum"] == 1
        assert by_id["even-cents"] == 1
        assert by_id["margin_ratio:exclusiveMinimum"] == 1
        assert by_id["margin_ratio:exclusiveMaximum"] == 1
        assert by_id["event-date-window"] == 1
        assert by_id["event-ts-window"] == 1
        assert by_id["tags:minItems"] == 1
        assert by_id["tags:maxItems"] == 1
        assert by_id["tags:uniqueItems"] == 1
        assert by_id["no-huge-na"] == 1
        assert by_id["bounded-rows"] == 1
        assert rep["rules_failed"] == len(by_id) - 1  # only pk_b:required passes
    if len(bad_reports) > 1:
        assert bad_reports[0]["datasets"][0]["results"] == bad_reports[1]["datasets"][0]["results"]
        assert bad_reports[0]["violations"] == bad_reports[1]["violations"]

    # Also verify primaryKey properties (single/composite without rowIdentity) and unmapped rule
    pk_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:ddk:test:pk-prop",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "events",
                "logicalType": "object",
                "properties": [
                    {
                        "name": "pk_a",
                        "logicalType": "integer",
                        "primaryKey": True,
                        "primaryKeyPosition": 1,
                    },
                    {
                        "name": "pk_b",
                        "logicalType": "string",
                        "primaryKey": True,
                        "primaryKeyPosition": 2,
                    },
                ],
                "quality": [{"id": "custom-ext", "type": "custom", "engine": "external"}],
            }
        ],
    }
    pk_rep = evaluate_parquet_quality(bad_pq, pk_contract, engine="duckdb-python")
    assert pk_rep["decision"] == "failed"
    assert pk_rep["unmapped_count"] == 1
    assert any(v["kind"] == "unmapped" and v["rule_id"] == "custom-ext" for v in pk_rep["violations"])
    assert any(v["rule_id"] == "primary_key:unique" and v["observed"] == 1 for v in pk_rep["violations"])


def test_relationship_join_metrics_duckdb_python_and_cli_parity(tmp_path: Path):
    engines = _require_duckdb_engines()
    _require_duckdb_python()

    data_dir = tmp_path / "data"
    odcs_dir = tmp_path / "odcs"
    data_dir.mkdir()
    odcs_dir.mkdir()

    links_tbl = pa.table(
        {
            "link_id": pa.array([1, 2, 3, 4, 5], type=pa.int64()),
            "entity_type": pa.array(["bill", "bill", "bill", "docket", "docket"], type=pa.string()),
            "entity_id": pa.array(["B-1", "B-MISSING", None, "D-1", None], type=pa.string()),
        }
    )
    bills_tbl = pa.table(
        {
            "bill_id": pa.array(["B-1", "B-2"], type=pa.string()),
            "enacted": pa.array([True, False], type=pa.bool_()),
        }
    )
    dockets_tbl = pa.table(
        {
            "docket_id": pa.array(["D-1", None], type=pa.string()),
            "priority": pa.array([1, 1], type=pa.int64()),
        }
    )
    pq.write_table(links_tbl, data_dir / "links.parquet")
    pq.write_table(bills_tbl, data_dir / "bills.parquet")
    pq.write_table(dockets_tbl, data_dir / "dockets.parquet")

    contracts = {
        "links": {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "urn:test:c:links",
            "version": "1.0.0",
            "status": "active",
            "schema": [
                {
                    "name": "links",
                    "logicalType": "object",
                    "properties": [
                        {"name": "link_id", "logicalType": "integer", "required": True, "unique": True},
                        {"name": "entity_type", "logicalType": "string", "required": True},
                        {"name": "entity_id", "logicalType": "string"},
                    ],
                }
            ],
        },
        "bills": {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "urn:test:c:bills",
            "version": "1.0.0",
            "status": "active",
            "schema": [
                {
                    "name": "bills",
                    "logicalType": "object",
                    "properties": [
                        {"name": "bill_id", "logicalType": "string", "required": True, "unique": True},
                        {"name": "enacted", "logicalType": "boolean", "required": True},
                    ],
                }
            ],
        },
        "dockets": {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "urn:test:c:dockets",
            "version": "1.0.0",
            "status": "active",
            "schema": [
                {
                    "name": "dockets",
                    "logicalType": "object",
                    "properties": [
                        {"name": "docket_id", "logicalType": "string"},
                        {"name": "priority", "logicalType": "integer", "required": True},
                    ],
                }
            ],
        },
    }
    manifest_entries = []
    artifacts = {}
    for name, cdoc in contracts.items():
        c_rel = f"contracts/{name}.odcs.json"
        c_path = odcs_dir / c_rel
        c_path.parent.mkdir(parents=True, exist_ok=True)
        c_path.write_text(json.dumps(cdoc), encoding="utf-8")
        manifest_entries.append(
            {
                "table_name": name,
                "contract_rel_path": c_rel,
                "parquet_rel_path": f"{name}.parquet",
            }
        )
        artifacts[name] = {"kind": "dataset", "path": c_rel, "object": name}

    (odcs_dir / "manifest.json").write_text(json.dumps({"contracts": manifest_entries}), encoding="utf-8")
    (odcs_dir / "project.ddk.json").write_text(
        json.dumps(
            {
                "id": "urn:test:join-proj",
                "version": "1.0.0",
                "artifacts": artifacts,
                "catalog": {
                    "id": "urn:test:join-cat",
                    "relationships": [
                        {
                            "id": "rel-bills-skip",
                            "match": "equal",
                            "nulls": "skip",
                            "source": {
                                "dataset": "links",
                                "paths": [[{"field": "entity_id"}]],
                                "when": {"field": "entity_type", "equals": "bill"},
                            },
                            "target": {
                                "dataset": "bills",
                                "paths": [[{"field": "bill_id"}]],
                                "when": {"field": "enacted", "equals": True},
                            },
                        },
                        {
                            "id": "rel-dockets-match",
                            "match": "equal",
                            "nulls": "match",
                            "source": {
                                "dataset": "links",
                                "paths": [[{"field": "entity_id"}]],
                                "when": {"field": "entity_type", "equals": "docket"},
                            },
                            "target": {
                                "dataset": "dockets",
                                "paths": [[{"field": "docket_id"}]],
                                "when": {"field": "priority", "equals": 1},
                            },
                        },
                    ],
                },
            }
        ),
        encoding="utf-8",
    )

    reports = [
        evaluate_catalog_quality(
            odcs_dir,
            data_dir=data_dir,
            engine=eng,
            include_join_metrics=True,
        )
        for eng in engines
    ]
    for rep in reports:
        assert rep["decision"] == "failed"
        jm_by_id = {jm["relationship_id"]: jm for jm in rep["join_metrics"]}
        assert jm_by_id["rel-bills-skip"]["source_row_count"] == 3
        assert jm_by_id["rel-bills-skip"]["eligible_source_rows"] == 2
        assert jm_by_id["rel-bills-skip"]["matched_rows"] == 1
        assert jm_by_id["rel-bills-skip"]["unmatched_rows"] == 1
        assert jm_by_id["rel-bills-skip"]["status"] == "failed"

        # nulls=match: both D-1 and None match dockets!
        assert jm_by_id["rel-dockets-match"]["source_row_count"] == 2
        assert jm_by_id["rel-dockets-match"]["eligible_source_rows"] == 2
        assert jm_by_id["rel-dockets-match"]["matched_rows"] == 2
        assert jm_by_id["rel-dockets-match"]["unmatched_rows"] == 0
        assert jm_by_id["rel-dockets-match"]["status"] == "passed"
    if len(reports) > 1:
        assert reports[0]["join_metrics"] == reports[1]["join_metrics"]
        assert reports[0]["violations"] == reports[1]["violations"]


def test_hive_partitioning_false_isolates_directory_segments(tmp_path: Path):
    engines = _require_duckdb_engines()
    _require_duckdb_python()

    # Parquet in year=2024/state=CA/ without 'year' column, and 'state' column value is 'TX'
    part_dir = tmp_path / "year=2024" / "state=CA"
    part_dir.mkdir(parents=True)
    pq_file = part_dir / "part-0.parquet"
    pq.write_table(
        pa.table({"id": pa.array([1, 2], type=pa.int64()), "state": pa.array(["TX", "TX"], type=pa.string())}),
        pq_file,
    )
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:hive-off",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "rows",
                "logicalType": "object",
                "properties": [
                    {"name": "id", "logicalType": "integer", "required": True, "unique": True},
                    {"name": "state", "logicalType": "string", "enum": ["TX"]},
                ],
                "quality": [
                    {
                        "id": "only-two-cols",
                        "type": "sql",
                        "query": "SELECT COUNT(*) FROM ${object} WHERE \"state\" <> 'TX'",
                        "mustBe": 0,
                    }
                ],
            }
        ],
    }
    for eng in engines:
        rep = evaluate_parquet_quality(pq_file, contract, engine=eng)
        assert rep["decision"] == "passed", (eng, rep)


@pytest.mark.parametrize(("rule", "passes"), [
    # Five rows: 1, 2, 2, 9 and an empty one.
    ({"metric": "nullValues", "mustBeLessThan": 2}, True),
    ({"metric": "nullValues", "mustBeLessThan": 1}, False),
    ({"metric": "nullValues", "mustBe": 1}, True),
    ({"metric": "nullValues", "mustBeLessOrEqualTo": 20, "unit": "percent"}, True),
    ({"metric": "nullValues", "mustBeLessThan": 20, "unit": "percent"}, False),
    ({"metric": "missingValues", "mustBe": 2, "arguments": {"missingValues": [None, 9]}}, True),
    ({"metric": "missingValues", "mustBe": 0, "arguments": {"missingValues": [None, 9]}}, False),
    ({"metric": "missingValues", "mustBe": 0, "arguments": {"missingValues": [-1]}}, True),
    ({"metric": "invalidValues", "mustBeBetween": [1, 3], "arguments": {"validValues": [1, 2]}}, True),
    ({"metric": "invalidValues", "mustNotBeBetween": [1, 3], "arguments": {"validValues": [1, 2]}}, False),
    ({"metric": "duplicateValues", "mustBeLessThan": 2}, True),
    ({"metric": "duplicateValues", "mustBe": 1, "unit": "percent"}, False),
    ({"metric": "duplicateValues", "mustBe": 20, "unit": "percent"}, True),
    ({"type": "sql", "query": "SELECT COUNT(*) FROM {object} WHERE {property} = 2; ", "mustBeGreaterThan": 1}, True),
    ({"type": "sql", "query": "SELECT COUNT(*) FROM {object} -- all", "mustBeGreaterThan": 5}, False),
    ({"type": "sql", "query": "SELECT AVG({property}) FROM {object}", "mustBe": 3.5}, True),
    ({"type": "sql", "query": "SELECT NULL FROM {object} LIMIT 1", "mustBeLessThan": 5}, False),
    ({"mustBeLessThan": 10}, True),
    ({"mustBeLessThan": 9}, False),
])
def test_a_standard_rule_follows_its_comparison_and_unit(tmp_path: Path, rule: dict, passes: bool):
    """CASE-CATALOG-012-QUALITY-COUNTERS: a comparison or unit is never read as "must be 0"."""
    _require_duckdb_python()
    pq.write_table(pa.table({"n": pa.array([1, 2, 2, 9, None], pa.int64())}), tmp_path / "t.parquet")
    contract = {"name": "t", "logicalType": "object", "properties": [
        {"name": "n", "logicalType": "integer", "quality": [{"id": "rule", **rule}]}]}
    report = evaluate_parquet_quality(tmp_path / "t.parquet", contract)
    assert (report["rules_checked"], report["unmapped_count"]) == (1, 0), report
    assert (report["decision"] == "passed") is passes, report


@pytest.mark.parametrize(("rule", "passes"), [
    ({"metric": "rowCount", "mustNotBeBetween": [1, 3]}, True),
    ({"metric": "rowCount", "mustNotBe": 5}, False),
    ({"metric": "duplicateValues", "mustBeLessThan": 2, "arguments": {"properties": ["n"]}}, True),
    ({"metric": "duplicateValues", "mustBeLessThan": 10, "unit": "percent", "arguments": {"properties": ["n"]}}, False),
    ({"metric": "rowCount"}, None),
    ({"metric": "rowCount", "mustBeLessThan": "5"}, None),
    ({"metric": "rowCount", "mustBe": 5, "unit": "percent"}, None),
    ({"metric": "duplicateValues", "mustBe": 0, "unit": "thousands", "arguments": {"properties": ["n"]}}, None),
])
def test_a_standard_table_rule_is_followed_or_reported(tmp_path: Path, rule: dict, passes: bool | None):
    """CASE-CATALOG-012-QUALITY-COUNTERS: a rule DDK can't follow is reported, and never counted as passed."""
    _require_duckdb_python()
    pq.write_table(pa.table({"n": pa.array([1, 2, 2, 9, None], pa.int64())}), tmp_path / "t.parquet")
    contract = {"name": "t", "logicalType": "object", "properties": [{"name": "n", "logicalType": "integer"}],
                "quality": [{"id": "rule", **rule}]}
    report = evaluate_parquet_quality(tmp_path / "t.parquet", contract)
    assert report["unmapped_count"] == (passes is None), report
    assert (report["decision"] == "passed") is bool(passes), report


def _quality_engines() -> list[str]:
    """Every engine here, because each has its own way to compare numbers and names."""
    engines = [_require_duckdb_python()]
    return engines + ["docspec"] * bool(os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN"))


def _statuses(path: Path, column: dict, engine: str, rows: pa.Array) -> dict[str, str]:
    """What became of each rule of one column. A rule that DDK can't check is `unmapped`."""
    pq.write_table(pa.table({column["name"]: rows}), path / "t.parquet")
    [found] = evaluate_parquet_quality(path / "t.parquet", {"name": "t", "properties": [column]}, engine=engine)["datasets"]
    return {**{item["id"]: item["status"] for item in found["results"]}, **{item["id"]: "unmapped" for item in found["unmapped"]}}


INTEGERS = pa.array([1, 2, 2, 50, None], pa.int64())
TEXTS = pa.array(["a", "b", "None", None, "1"])
NOT_A_NUMBER = pa.array([5.0, float("nan"), None], pa.float64())
CENTS = pa.array([Decimal("8.62"), Decimal("17.19")], pa.decimal128(12, 2))
DAYS = pa.array([date(1999, 1, 1), date(2020, 1, 1)])
ORDERS = pa.array([{"id": 4, "code": "a"}, {"id": None, "code": "b"}, None])


@pytest.mark.parametrize(("rows", "logical", "rule", "status"), [
    # validValues and a pattern must both hold: only "a" is in the list and matches.
    (TEXTS, "string", {"metric": "invalidValues", "mustBe": 3, "arguments": {"validValues": ["a", "None"], "pattern": "^[ab]$"}}, "passed"),
    (TEXTS, "string", {"metric": "invalidValues", "mustBe": 0, "arguments": {"validValues": ["a", "b", "None", "1"], "pattern": "^[ab]$"}}, "failed"),
    # null in a list is not the text "None", and a value of another type matches nothing.
    (TEXTS, "string", {"metric": "invalidValues", "mustBe": 1, "arguments": {"validValues": ["a", "b", "1", None]}}, "passed"),
    (TEXTS, "string", {"metric": "missingValues", "mustBe": 2, "arguments": {"missingValues": [None, 1]}}, "passed"),
    (INTEGERS, "integer", {"metric": "invalidValues", "mustBe": 0, "arguments": {"validValues": [1, 2, 50, None]}}, "passed"),
    (INTEGERS, "integer", {"metric": "missingValues", "mustBe": 1, "arguments": {"missingValues": [None, "", "N/A", 1.5]}}, "passed"),
    (INTEGERS, None, {"metric": "missingValues", "mustBe": 0, "arguments": {"missingValues": ["N/A"]}}, "passed"),
    (INTEGERS, "integer", {"metric": "invalidValues", "mustBe": 0, "arguments": {"validValues": ["N/A"]}}, "failed"),
    (DAYS, "date", {"metric": "missingValues", "mustBe": 0, "arguments": {"missingValues": [None, "N/A"]}}, "passed"),
    # Decimals, large whole numbers and 32-bit floats are compared as what they are.
    (CENTS, "number", {"metric": "invalidValues", "mustBe": 0, "arguments": {"validValues": [8.62, 17.19]}}, "passed"),
    (CENTS, "number", {"metric": "missingValues", "mustBe": 1, "arguments": {"missingValues": [8.62]}}, "passed"),
    (pa.array([2**53 + 1]), "integer", {"metric": "invalidValues", "mustBe": 1, "arguments": {"validValues": [2**53, 1.5]}}, "passed"),
    (pa.array([0.1], pa.float32()), "number", {"metric": "invalidValues", "mustBe": 0, "arguments": {"validValues": [0.1]}}, "passed"),
    # Without a metric, every comparison is about each value.
    (INTEGERS, "integer", {"mustBeGreaterThan": 0, "mustNotBe": 50}, "failed"),
    (INTEGERS, "integer", {"mustBeGreaterThan": 0, "mustNotBeBetween": [3, 60]}, "failed"),
    (INTEGERS, "integer", {"mustBeGreaterThan": 0, "mustNotBeBetween": [51, 60]}, "passed"),
    (INTEGERS, "integer", {"mustBeLessThan": 100, "mustBe": 2}, "unmapped"),
    (INTEGERS, "integer", {"mustBeLessThan": 100, "unit": "percent"}, "unmapped"),
    (TEXTS, "string", {"mustBeLessThan": 100}, "unmapped"),
    (TEXTS, "string", {"rule": "validValues", "validValues": ["a"], "mustBeLessThan": 4}, "passed"),
    (TEXTS, "string", {"rule": "validValues", "validValues": ["a"], "mustBeLessThan": 3}, "failed"),
    (INTEGERS, "integer", {"type": "custom", "engine": "soda", "implementation": "x", "mustBeLessThan": 100}, "unmapped"),
    # The answer of a query is a number of any kind, or true or false.
    (INTEGERS, "integer", {"type": "sql", "query": "SELECT COUNT(*) FROM {object}; -- all; of them", "mustBe": 5}, "passed"),
    (INTEGERS, "integer", {"type": "sql", "query": "SELECT COUNT(*) FROM {object}; /* all */ ;", "mustBeLessThan": 5}, "failed"),
    (TEXTS, "string", {"type": "sql", "query": "SELECT COUNT(*) FROM {object} WHERE {property} <> '; -- a'", "mustBe": 4}, "passed"),
    (INTEGERS, "integer", {"type": "sql", "query": "SELECT COUNT(*) = 5 FROM {object}", "mustBe": True}, "passed"),
    (INTEGERS, "integer", {"type": "sql", "query": "SELECT COUNT(*) = 5 FROM {object}", "mustBe": False}, "failed"),
    (INTEGERS, "integer", {"type": "sql", "query": "SELECT COUNT(*) FROM {object}", "mustBe": True}, "failed"),
    (INTEGERS, "integer", {"type": "sql", "query": "SELECT 2.0e0 FROM {object} LIMIT 1", "mustBe": 2}, "passed"),
    (CENTS, "number", {"type": "sql", "query": "SELECT CAST(COUNT(*) AS DECIMAL(12,2)) FROM {object}", "mustBe": 2}, "passed"),
    (CENTS, "number", {"type": "sql", "query": "SELECT MIN({property}) FROM {object}", "mustBe": 8.62}, "passed"),
    (CENTS, "number", {"type": "sql", "query": "SELECT MIN({property}) FROM {object}", "mustBe": 8}, "failed"),
    (CENTS, "number", {"type": "sql", "query": "SELECT CAST('NaN' AS DOUBLE)", "mustBeGreaterThan": 8}, "failed"),
    (CENTS, "number", {"type": "sql", "mustBe": 0}, "unmapped"),
    # Python's own decimals stop at 28 digits, and a column's do not.
    (CENTS, "number", {"mustBeLessThan": 1e30}, "passed"),
    (pa.array([Decimal("9" * 30)], pa.decimal128(38, 0)), "number",
     {"type": "sql", "query": "SELECT MAX({property}) FROM {object}", "mustBe": 0}, "failed"),
])
def test_a_rule_compares_what_it_says(tmp_path: Path, rows: pa.Array, logical: str | None, rule: dict, status: str):
    column = {"name": "n", **({"logicalType": logical} if logical else {}), "quality": [{"id": "rule", **rule}]}
    for engine in _quality_engines():
        assert _statuses(tmp_path, column, engine, rows) == {"rule": status}, engine


@pytest.mark.parametrize(("rows", "column", "expected"), [
    (INTEGERS, {"logicalType": "integer", "logicalTypeOptions": {"minimum": 2, "exclusiveMinimum": 0}},
     {"n:minimum": "failed", "n:exclusiveMinimum": "passed"}),
    (INTEGERS, {"logicalType": "integer", "logicalTypeOptions": {"maximum": 10, "exclusiveMaximum": 100}},
     {"n:maximum": "failed", "n:exclusiveMaximum": "passed"}),
    (INTEGERS, {"logicalType": "integer", "logicalTypeOptions": {"minimum": 1, "exclusiveMinimum": True}}, {"n:exclusiveMinimum": "failed"}),
    (INTEGERS, {"logicalType": "integer", "logicalTypeOptions": {"multipleOf": 2}}, {"n:multipleOf": "failed"}),
    (CENTS, {"logicalType": "number", "logicalTypeOptions": {"multipleOf": 0.01, "maximum": 17.19}},
     {"n:maximum": "passed", "n:multipleOf": "passed"}),
    (pa.array([0.3]), {"logicalType": "number", "logicalTypeOptions": {"multipleOf": 0.1}}, {"n:multipleOf": "unmapped"}),
    (DAYS, {"logicalType": "date", "logicalTypeOptions": {"minimum": "2010-01-01", "exclusiveMaximum": "2020-01-02"}},
     {"n:minimum": "failed", "n:exclusiveMaximum": "passed"}),
    (DAYS, {"logicalType": "date", "logicalTypeOptions": {"minimum": "soon"}}, {"n:minimum": "unmapped"}),
    (pa.array([datetime(2020, 1, 1)], pa.timestamp("us", "UTC")),
     {"logicalType": "timestamp", "logicalTypeOptions": {"minimum": "2020-01-01T02:00:00+02:00", "maximum": "2019-12-31T00:00:00Z"}},
     {"n:minimum": "passed", "n:maximum": "failed"}),
    (TEXTS, {"logicalType": "string", "logicalTypeOptions": {"format": "email", "maxLength": Decimal("1.0")}}, {"n:maxLength": "failed"}),
    (INTEGERS, {"logicalType": "integer", "enum": [{"value": 1}, {"value": 2}, {"value": 50}, {"value": None}]}, {"n:enum": "passed"}),
    # A column is required even when a rule of its own allows some blanks.
    (INTEGERS, {"required": True, "quality": [{"id": "few", "metric": "nullValues", "mustBeLessThan": 3}]},
     {"n:required": "failed", "few": "passed"}),
    (INTEGERS, {"required": True, "quality": [{"id": "none", "metric": "nullValues", "mustBe": 0}]}, {"none": "failed"}),
    # A rule can't take the place of the key by its name.
    (INTEGERS, {"primaryKey": True, "quality": [{"id": "n:unique", "metric": "nullValues", "mustBe": 1}]},
     {"n:unique": "passed", "primary_key:unique": "failed"}),
    # DuckDB takes column names that differ only in case for one.
    (INTEGERS, {"quality": [{"id": "Rule", "metric": "nullValues"},
                            {"id": "rule", "metric": "invalidValues", "arguments": {"validValues": [1, 2, 50]}}]},
     {"Rule": "failed", "rule": "passed"}),
    # A field is missing only where its object is there.
    (ORDERS, {"logicalType": "object", "logicalTypeOptions": {"minProperties": 1}, "properties": [
        {"name": "id", "logicalType": "integer", "required": True, "logicalTypeOptions": {"minimum": 5}},
        {"name": "code", "logicalType": "string", "required": True, "unique": True}]},
     {"n:minProperties": "unmapped", "n.id:required": "failed", "n.id:minimum": "failed", "n.code:required": "passed", "n.code:unique": "passed"}),
    (pa.array([["a"]]), {"logicalType": "array", "items": {"logicalType": "string", "enum": ["b"]}}, {"n:items": "unmapped"}),
    (TEXTS, {"logicalType": "string", "logicalTypeOptions": {"pattern": 5, "uniqueItems": "yes"}},
     {"n:pattern": "unmapped", "n:uniqueItems": "unmapped"}),
])
def test_a_declared_limit_is_checked_or_reported(tmp_path: Path, rows: pa.Array, column: dict, expected: dict):
    for engine in _quality_engines():
        assert _statuses(tmp_path, {"name": "n", **column}, engine, rows) == expected, engine


def test_nan_is_never_read_as_the_number_beside_it(tmp_path: Path):
    """A Parquet file's highest value leaves NaN out. DuckDB must still see it, and DocSpec can't, so DDK refuses."""
    column = {"name": "n", "logicalType": "number", "logicalTypeOptions": {"maximum": 1},
              "quality": [{"id": "above", "type": "sql", "query": "SELECT COUNT(*) FROM {object} WHERE {property} > 1", "mustBe": 0}]}
    rows = pa.array([float("nan"), 0.3])
    assert _statuses(tmp_path, column, _require_duckdb_python(), rows) == {"n:maximum": "failed", "above": "failed"}
    if "docspec" in _quality_engines():
        with pytest.raises(CodedError, match="NaN") as caught:
            _statuses(tmp_path, column, "docspec", rows)
        assert caught.value.code == "QUALITY-FILES-INVALID"


def test_nan_is_not_at_least_anything(tmp_path: Path):
    """DuckDB sorts NaN above every number, so a lower limit has to refuse it by name. DocSpec refuses the file."""
    column = {"name": "n", "logicalType": "number", "logicalTypeOptions": {"minimum": 0},
              "quality": [{"id": "more", "mustBeGreaterThan": 0}, {"id": "other", "mustNotBe": 7}]}
    for engine in _require_duckdb_engines():
        assert _statuses(tmp_path, column, engine, NOT_A_NUMBER) == {
            "n:minimum": "failed", "more": "failed", "other": "passed"}, engine
    if "docspec" in _quality_engines():
        with pytest.raises(CodedError, match="NaN") as caught:
            _statuses(tmp_path, column, "docspec", NOT_A_NUMBER)
        assert caught.value.code == "QUALITY-FILES-INVALID"


def test_column_names_that_differ_only_in_case_need_docspec(tmp_path: Path):
    pq.write_table(pa.table({"Name": [1], "name": pa.array([None], pa.int64())}), tmp_path / "t.parquet")
    contract = {"name": "t", "properties": [{"name": "name", "required": True}]}
    with pytest.raises(CodedError, match="differ only in case") as caught:
        evaluate_parquet_quality(tmp_path / "t.parquet", contract, engine=_require_duckdb_python())
    assert caught.value.code == "QUALITY-FILES-INVALID"
    if "docspec" in _quality_engines():
        assert evaluate_parquet_quality(tmp_path / "t.parquet", contract, engine="docspec")["decision"] == "failed"


def test_a_rule_that_lists_rows_reads_the_other_tables_of_the_catalog(tmp_path: Path):
    """CASE-CATALOG-016-ROWS: the counter runs beside the table it names, and is never passed without it."""
    _require_duckdb_python()
    pq.write_table(pa.table({"code": ["01", "02", "03"]}), tmp_path / "votes.parquet")
    pq.write_table(pa.table({"code": ["01"]}), tmp_path / "answers.parquet")
    code = [{"name": "code", "logicalType": "string"}]
    votes = {"name": "votes", "logicalType": "object", "properties": code, "quality": [{
        "id": "answered", "type": "sql", "mustBe": 0,
        "query": "SELECT COUNT(*) FROM (SELECT code FROM {object} WHERE code NOT IN (SELECT code FROM answers)) AS wrong_rows",
        "customProperties": [{"vendor": "ddk", "property": "wrongRows", "value": {"from": ["answers"]}}]}]}
    catalog = {"datasets": [
        {**votes, "alias": "votes"}, {"name": "answers", "alias": "answers", "logicalType": "object", "properties": code}]}
    report = evaluate_catalog_quality(catalog, parquet_map={name: tmp_path / f"{name}.parquet" for name in ("votes", "answers")})
    assert [(item["rule_id"], item["observed"]) for item in report["violations"]] == [("answered", 2)]

    alone = evaluate_parquet_quality(tmp_path / "votes.parquet", votes)
    assert (alone["decision"], alone["rules_checked"], alone["unmapped_count"]) == ("failed", 0, 1)
    assert "['answers']" in alone["violations"][0]["reason"]


def test_assembled_catalog_and_partitioned_manifest_and_view_cleanup(tmp_path: Path):
    _require_duckdb_python()

    # 1. Assembled catalog built via build_catalog + parquet_map
    cat_out = tmp_path / "built_catalog"
    build_res = build_catalog(ROOT / "examples/commerce/project.ddk.json", output=cat_out)
    assert build_res["decision"] == "passed"

    orders_pq = tmp_path / "orders.parquet"
    customers_pq = tmp_path / "customers.parquet"
    rev_pq = tmp_path / "daily_revenue.parquet"
    pq.write_table(
        pa.table(
            {
                "order_id": pa.array(["o1", "o2"], type=pa.string()),
                "customer_id": pa.array(["c1", "c2"], type=pa.string()),
                "order_day": pa.array([date(2026, 1, 5), date(2026, 1, 5)], type=pa.date32()),
                "amount_cents": pa.array([100, 200], type=pa.int64()),
                "status": pa.array(["completed", "completed"], type=pa.string()),
            }
        ),
        orders_pq,
    )
    pq.write_table(
        pa.table(
            {
                "customer_id": pa.array(["c1", "c2"], type=pa.string()),
                "region": pa.array(["north", "south"], type=pa.string()),
            }
        ),
        customers_pq,
    )
    pq.write_table(
        pa.table(
            {
                "order_day": pa.array([date(2026, 1, 5), date(2026, 1, 5)], type=pa.date32()),
                "region": pa.array(["north", "south"], type=pa.string()),
                "amount_cents": pa.array([100, 200], type=pa.int64()),
            }
        ),
        rev_pq,
    )

    cat_rep = evaluate_catalog_quality(
        cat_out,
        parquet_map={
            "orders": orders_pq,
            "customers": customers_pq,
            "daily-revenue": rev_pq,
        },
        engine="duckdb-python",
        include_join_metrics=True,
    )
    assert cat_rep["decision"] == "passed", cat_rep
    assert cat_rep["tables_checked"] == 3
    assert len(cat_rep["join_metrics"]) == 1
    assert cat_rep["join_metrics"][0]["status"] == "passed"

    # Also test assembled catalog.json with versions + representations (file:// URI)
    cat_doc = json.loads((cat_out / "catalog.ddk.json").read_text(encoding="utf-8"))
    cat_doc["versions"] = [
        {
            "id": "urn:v:orders",
            "dataset": "orders",
            "retention": "present",
            "reference": {"scheme": "urn:ddk:version:local-file-sha256", "value": {"location": orders_pq.as_uri()}},
        },
        {
            "id": "urn:v:customers",
            "dataset": "customers",
            "retention": "present",
            "reference": {"scheme": "urn:ddk:version:local-file-sha256", "value": {"location": customers_pq.as_uri()}},
        },
        {
            "id": "urn:v:rev",
            "dataset": "daily-revenue",
            "retention": "present",
            "reference": {"scheme": "urn:ddk:version:local-file-sha256", "value": {"location": rev_pq.as_uri()}},
        },
    ]
    cat_doc["representations"] = [
        {
            "id": "urn:r:orders",
            "version": "urn:v:orders",
            "kind": "file",
            "availability": "available",
            "mediaType": "application/vnd.apache.parquet",
            "location": orders_pq.as_uri(),
        },
        {
            "id": "urn:r:customers",
            "version": "urn:v:customers",
            "kind": "file",
            "availability": "available",
            "mediaType": "application/vnd.apache.parquet",
            "location": customers_pq.as_uri(),
        },
        {
            "id": "urn:r:rev",
            "version": "urn:v:rev",
            "kind": "file",
            "availability": "available",
            "mediaType": "application/vnd.apache.parquet",
            "location": rev_pq.as_uri(),
        },
    ]
    alt_dir = tmp_path / "alt_cat"
    alt_dir.mkdir()
    (alt_dir / "catalog.json").write_text(json.dumps(cat_doc), encoding="utf-8")
    cat_json_rep = evaluate_catalog_quality(alt_dir, engine="duckdb-python", include_join_metrics=True)
    assert cat_json_rep["decision"] == "passed", cat_json_rep

    # 2. Partitioned manifest.json array support + selected_aliases
    part_data = tmp_path / "part_data"
    part_odcs = tmp_path / "part_odcs"
    (part_data / "panel").mkdir(parents=True)
    part_odcs.mkdir()
    pq.write_table(pa.table({"id": pa.array([1, 2], type=pa.int64())}), part_data / "panel" / "p1.parquet")
    pq.write_table(pa.table({"id": pa.array([3, 4], type=pa.int64())}), part_data / "panel" / "p2.parquet")
    part_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:part",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "panel",
                "logicalType": "object",
                "properties": [{"name": "id", "logicalType": "integer", "required": True, "unique": True}],
                "quality": [{"id": "exact-4-rows", "metric": "rowCount", "mustBe": 4}],
            }
        ],
    }
    (part_odcs / "panel.odcs.json").write_text(json.dumps(part_contract), encoding="utf-8")
    (part_odcs / "manifest.json").write_text(
        json.dumps(
            {
                "contracts": [
                    {
                        "table_name": "panel",
                        "contract_rel_path": "panel.odcs.json",
                        "partitions": [
                            {"parquet_rel_path": "panel/p1.parquet"},
                            {"parquet_rel_path": "panel/p2.parquet"},
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (part_odcs / "project.ddk.json").write_text(
        json.dumps(
            {
                "id": "urn:test:part-proj",
                "version": "1.0.0",
                "artifacts": {"panel": {"kind": "dataset", "path": "panel.odcs.json", "object": "panel"}},
                "catalog": {"id": "urn:test:part-cat", "relationships": []},
            }
        ),
        encoding="utf-8",
    )
    part_rep = evaluate_catalog_quality(
        part_odcs,
        data_dir=part_data,
        engine="duckdb-python",
        selected_aliases=["panel"],
    )
    assert part_rep["decision"] == "passed", part_rep
    assert part_rep["datasets"][0]["parquet_files"] == ["panel/p1.parquet", "panel/p2.parquet"]


def test_duckdb_sequential_drain_and_drop_view_and_resources_validation(tmp_path: Path):
    _require_duckdb_python()
    import duckdb

    with pytest.raises(ValueError, match="QualityResources"):
        evaluate_parquet_quality(tmp_path / "x.parquet", {"name": "t"}, resources="bad")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="positive integer"):
        evaluate_parquet_quality(tmp_path / "x.parquet", {"name": "t"}, threads=0)
    with pytest.raises(ValueError, match="positive integer"):
        evaluate_parquet_quality(tmp_path / "x.parquet", {"name": "t"}, threads=True)  # type: ignore[arg-type]

    pq_file = tmp_path / "drain.parquet"
    pq.write_table(
        pa.table(
            {
                "a": pa.array([1, 2, 3], type=pa.int64()),
                "b": pa.array(["x", "y", "z"], type=pa.string()),
                "c": pa.array([10, 20, 30], type=pa.int64()),
            }
        ),
        pq_file,
    )
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:drain",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "drain_tbl",
                "logicalType": "object",
                "customProperties": [{"vendor": "ddk", "property": "rowIdentity", "value": ["a", "b"]}],
                "properties": [
                    {"name": "a", "logicalType": "integer", "required": True, "unique": True},
                    {"name": "b", "logicalType": "string", "required": True, "unique": True},
                    {
                        "name": "c",
                        "logicalType": "integer",
                        "required": True,
                        "quality": [
                            {"id": "c-pos", "type": "sql", "query": "SELECT COUNT(*) FROM ${object} WHERE ${property} <= 0", "mustBe": 0},
                        ],
                    },
                ],
                "quality": [
                    {"id": "exact-3", "metric": "rowCount", "mustBe": 3},
                ],
            }
        ],
    }
    con = duckdb.connect(":memory:")
    try:
        compiled = odcs_sql_runner.compile_contract_quality_counters(contract, table_schema=None, dialect="duckdb")
        rows = odcs_sql_runner._execute_queries_on_views(
            {"drain_tbl": [pq_file]},
            compiled["queries"],
            engine_name="duckdb-python",
            duckdb_conn=con,
            duckdb_temp_dir=tmp_path,
            resources=DEFAULT_SQL_RUNNER_RESOURCES,
            threads=2,
        )
        assert len(rows) == 6
        assert len(rows) == len(compiled["queries"])
        # Verify DROP VIEW IF EXISTS actually cleaned up views and left connection clean
        remaining = con.execute("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall()
        assert remaining == []
    finally:
        con.close()

    # Tiny memory budget triggers QualityOperationalError (not silent pass or data violation)
    big_pq = tmp_path / "tiny_oom.parquet"
    pq.write_table(pa.table({"k": pa.array(list(range(20_000)), type=pa.int64())}), big_pq)
    oom_contract = {
        "name": "oom_tbl",
        "properties": [{"name": "k", "logicalType": "integer", "unique": True}],
    }
    with pytest.raises(QualityOperationalError) as exc:
        evaluate_parquet_quality(
            big_pq,
            oom_contract,
            engine="duckdb-python",
            resources=QualityResources(engineMemoryBytes=1, scratchBytes=0),
            threads=1,
        )
    assert exc.value.code == "QUALITY-ENGINE-ERROR"


def test_duckdb_cli_malformed_stdout_and_missing_nonce_fail_closed(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    # Direct JSON stream parser failures
    for bad_stream in ('{not json', '{"a": 1}', '[{"a": 1}]\n123', '[[1, 2]]'):
        with pytest.raises(QualityOperationalError) as exc:
            _parse_duckdb_cli_json_stream(bad_stream)
        assert exc.value.code == "QUALITY-PROTOCOL-ERROR"

    # Missing nonce / block count mismatch / tag tampering fail closed
    for fake_stdout in (
        '[{"__ddk_tag": "wrong_tag"}]\n[{"c": 0}]\n',
        '[{"c": 0}]\n',
        '[{"__ddk_tag": "__ddk_q_0000_0__"}]\n',
        'not json at all',
    ):
        monkeypatch.setattr(
            odcs_sql_runner,
            "_run_duckdb_cli_bounded",
            lambda argv, script, *, resources: (0, fake_stdout, ""),
        )
        with pytest.raises(QualityOperationalError) as exc:
            _duckdb_cli_run_tagged_batch(
                [],
                [("q1", (), "SELECT 0 AS c", ())],
                "duckdb",
                resources=DEFAULT_SQL_RUNNER_RESOURCES,
            )
        assert exc.value.code == "QUALITY-PROTOCOL-ERROR"

    # Non-zero exit code fails closed with QUALITY-CLI-FAILED
    monkeypatch.setattr(
        odcs_sql_runner,
        "_run_duckdb_cli_bounded",
        lambda argv, script, *, resources: (1, "", "Conversion Error: bad cast"),
    )
    with pytest.raises(QualityOperationalError) as exc:
        _duckdb_cli_run_tagged_batch(
            [],
            [("q1", (), "SELECT 1", ())],
            "duckdb",
            resources=DEFAULT_SQL_RUNNER_RESOURCES,
        )
    assert exc.value.code == "QUALITY-CLI-FAILED"


def test_cli_quality_counters_modes_formats_and_exit_codes(tmp_path: Path):
    _require_duckdb_python()

    pq_part1 = tmp_path / "p1.parquet"
    pq_part2 = tmp_path / "p2.parquet"
    pq.write_table(pa.table({"id": pa.array([1, 2], type=pa.int64()), "v": pa.array([10, 20], type=pa.int64())}), pq_part1)
    pq.write_table(pa.table({"id": pa.array([3, 4], type=pa.int64()), "v": pa.array([30, 40], type=pa.int64())}), pq_part2)
    contract_path = tmp_path / "contract.json"
    contract_path.write_text(
        json.dumps(
            {
                "apiVersion": "v3.2.0",
                "kind": "DataContract",
                "id": "urn:test:cli-qc",
                "version": "1.0.0",
                "status": "active",
                "schema": [
                    {
                        "name": "items",
                        "logicalType": "object",
                        "properties": [
                            {"name": "id", "logicalType": "integer", "required": True, "unique": True},
                            {"name": "v", "logicalType": "integer", "logicalTypeOptions": {"minimum": 0}},
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    out_json = tmp_path / "report.json"
    res_pass = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--parquet",
            str(pq_part1),
            "--parquet",
            str(pq_part2),
            "--contract",
            str(contract_path),
            "--table-name",
            "items",
            "--engine",
            "duckdb-python",
            "--memory-limit-bytes",
            str(128 << 20),
            "--scratch-bytes",
            str(256 << 20),
            "--threads",
            "2",
            "--timeout",
            "30",
            "--format",
            "json",
            "--output",
            str(out_json),
        ],
        capture_output=True,
        text=True,
    )
    assert res_pass.returncode == 0, res_pass.stderr + res_pass.stdout
    parsed = json.loads(res_pass.stdout)
    assert parsed["decision"] == "passed"
    assert parsed["rules_passed"] == parsed["rules_checked"] == 3
    assert json.loads(out_json.read_text(encoding="utf-8")) == parsed

    # Human format output + exit 1 on violation
    pq_bad = tmp_path / "bad.parquet"
    pq.write_table(pa.table({"id": pa.array([1, 1], type=pa.int64()), "v": pa.array([-5, 10], type=pa.int64())}), pq_bad)
    res_fail = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--parquet",
            str(pq_bad),
            "--contract",
            str(contract_path),
            "--engine",
            "duckdb-python",
            "--format",
            "human",
        ],
        capture_output=True,
        text=True,
    )
    assert res_fail.returncode == 1
    assert "DDK quality-counters failed" in res_fail.stdout
    assert "VIOLATION" in res_fail.stdout

    # Catalog mode via built catalog + --no-include-join-metrics + --select-alias
    cat_out = tmp_path / "cat"
    assert build_catalog(ROOT / "examples/commerce/project.ddk.json", output=cat_out)["decision"] == "passed"
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()
    (proj_dir / "orders.odcs.json").write_text(contract_path.read_text(encoding="utf-8"), encoding="utf-8")
    (proj_dir / "manifest.json").write_text(
        json.dumps({"contracts": [{"table_name": "items", "contract_rel_path": "orders.odcs.json", "parquet_rel_path": "p1.parquet"}]}),
        encoding="utf-8",
    )
    (proj_dir / "project.ddk.json").write_text(
        json.dumps(
            {
                "id": "urn:test:cli-proj",
                "version": "1.0.0",
                "artifacts": {"items": {"kind": "dataset", "path": "orders.odcs.json", "object": "items"}},
                "catalog": {"id": "urn:test:cli-cat", "relationships": []},
            }
        ),
        encoding="utf-8",
    )
    res_proj = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--project",
            str(proj_dir),
            "--data-dir",
            str(tmp_path),
            "--no-include-join-metrics",
            "--select-alias",
            "items",
            "--engine",
            "duckdb-python",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
    )
    assert res_proj.returncode == 0, res_proj.stderr + res_proj.stdout
    assert json.loads(res_proj.stdout)["join_metrics"] == []

    # Exit 2 on invalid arguments and operational errors
    for bad_args in (
        ["--parquet", str(pq_part1), "--format", "json"],
        ["--parquet", str(pq_part1), "--contract", str(contract_path), "--project", str(proj_dir), "--format", "json"],
        ["--parquet", str(pq_part1), "--contract", str(contract_path), "--threads", "0", "--format", "json"],
        ["--parquet", str(pq_part1), "--contract", str(contract_path), "--memory-limit-bytes", "0", "--format", "json"],
        ["--parquet", str(tmp_path / "missing.parquet"), "--contract", str(contract_path), "--format", "json"],
        ["--unknown-flag", "--format", "json"],
    ):
        bad_run = subprocess.run(
            [sys.executable, "-m", "ddk", "quality-counters", *bad_args],
            capture_output=True,
            text=True,
        )
        assert bad_run.returncode == 2, (bad_args, bad_run.returncode, bad_run.stdout, bad_run.stderr)
        err_doc = json.loads(bad_run.stdout)
        assert err_doc["decision"] == "error"

    # Operational error (missing docspec binary) returns exit 2
    op_run = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--parquet",
            str(pq_part1),
            "--contract",
            str(contract_path),
            "--engine",
            "docspec",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
        env={k: v for k, v in os.environ.items() if k not in {"DDK_DOCSPEC_BINARY", "DDK_DOCSPEC_BIN"}},
    )
    assert op_run.returncode == 2
    assert json.loads(op_run.stdout)["error"]["code"] == "QUALITY-ENGINE-UNAVAILABLE"


def test_duckdb_cli_scoped_join_views_and_bounded_subprocess_limits(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _require_duckdb_engines()
    captured_scripts: list[str] = []
    orig_runner = odcs_sql_runner._run_duckdb_cli_bounded

    def _spy(argv, script: str, *, resources: QualityResources):
        captured_scripts.append(script)
        return orig_runner(argv, script, resources=resources)

    if shutil.which("duckdb"):
        data_dir = tmp_path / "data"
        odcs_dir = tmp_path / "odcs"
        data_dir.mkdir()
        odcs_dir.mkdir()
        pq.write_table(pa.table({"id": pa.array([1], type=pa.int64()), "ref_id": pa.array([10], type=pa.int64())}), data_dir / "src.parquet")
        pq.write_table(pa.table({"ref_id": pa.array([10], type=pa.int64())}), data_dir / "tgt.parquet")
        pq.write_table(pa.table({"x": pa.array([1], type=pa.int64())}), data_dir / "extra.parquet")

        for tbl, cols in (
            ("src", [{"name": "id", "logicalType": "integer", "required": True}, {"name": "ref_id", "logicalType": "integer"}]),
            ("tgt", [{"name": "ref_id", "logicalType": "integer", "required": True, "unique": True}]),
            ("extra", [{"name": "x", "logicalType": "integer", "required": True}]),
        ):
            (odcs_dir / f"{tbl}.odcs.json").write_text(
                json.dumps(
                    {
                        "apiVersion": "v3.2.0",
                        "kind": "DataContract",
                        "id": f"urn:test:{tbl}",
                        "version": "1.0.0",
                        "status": "active",
                        "schema": [{"name": tbl, "logicalType": "object", "properties": cols}],
                    }
                ),
                encoding="utf-8",
            )
        (odcs_dir / "manifest.json").write_text(
            json.dumps(
                {
                    "contracts": [
                        {"table_name": tbl, "contract_rel_path": f"{tbl}.odcs.json", "parquet_rel_path": f"{tbl}.parquet"}
                        for tbl in ("src", "tgt", "extra")
                    ]
                }
            ),
            encoding="utf-8",
        )
        (odcs_dir / "project.ddk.json").write_text(
            json.dumps(
                {
                    "id": "urn:test:scoped-proj",
                    "version": "1.0.0",
                    "artifacts": {
                        tbl: {"kind": "dataset", "path": f"{tbl}.odcs.json", "object": tbl}
                        for tbl in ("src", "tgt", "extra")
                    },
                    "catalog": {
                        "id": "urn:test:scoped-cat",
                        "relationships": [
                            {
                                "id": "rel-src-tgt",
                                "match": "equal",
                                "nulls": "skip",
                                "source": {"dataset": "src", "paths": [[{"field": "ref_id"}]]},
                                "target": {"dataset": "tgt", "paths": [[{"field": "ref_id"}]]},
                            },
                            {
                                "id": "rel-external-skip",
                                "match": "equal",
                                "source": {"dataset": "src", "paths": [[{"field": "ref_id"}]]},
                                "target": {"external": "urn:external:ds", "paths": [[{"field": "ref_id"}]]},
                            },
                        ],
                    },
                }
            ),
            encoding="utf-8",
        )
        with monkeypatch.context() as mp:
            mp.setattr(odcs_sql_runner, "_run_duckdb_cli_bounded", _spy)
            rep = evaluate_catalog_quality(odcs_dir, data_dir=data_dir, engine="duckdb-cli", include_join_metrics=True)
            assert rep["decision"] == "passed", rep
            assert any(jm["relationship_id"] == "rel-external-skip" and jm["status"] == "skipped" for jm in rep["join_metrics"])
            # 3 datasets + 1 join batch = 4 subprocesses; join script creates only 2 views per rel and drops them.
            assert len(captured_scripts) == 4
            join_script = captured_scripts[-1]
            assert "DROP VIEW IF EXISTS" in join_script
            for snippet in (
                "SET memory_limit = ",
                "SET preserve_insertion_order = false;",
                "SET autoload_known_extensions = false;",
                "SET autoinstall_known_extensions = false;",
                "hive_partitioning=false",
            ):
                assert snippet in join_script
            for block in join_script.split("DROP VIEW IF EXISTS")[:-1]:
                assert block.count("CREATE OR REPLACE TEMP VIEW ") <= 2

    # The script reaches the program's standard input in full.
    script = "SELECT 'é';\n" * 20_000
    echo = [sys.executable, "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())"]
    assert odcs_sql_runner._run_duckdb_cli_bounded(echo, script, resources=QualityResources()) == (0, script, "")

    # Verify bounded subprocess runner enforces timeout, maxEncodedMessageBytes, and maxStderrBytes
    slow_script = tmp_path / "slow.py"
    slow_script.write_text("import time; time.sleep(5)\n", encoding="utf-8")
    with pytest.raises(QualityOperationalError) as exc:
        odcs_sql_runner._run_duckdb_cli_bounded(
            [sys.executable, str(slow_script)],
            "",
            resources=QualityResources(readTimeoutSeconds=0.1, cleanupTimeoutSeconds=0.5),
        )
    assert exc.value.code == "QUALITY-TIMEOUT"

    noisy_out = tmp_path / "noisy_out.py"
    noisy_out.write_text("import sys; sys.stdout.write('x' * 4096)\n", encoding="utf-8")
    with pytest.raises(QualityOperationalError) as exc:
        odcs_sql_runner._run_duckdb_cli_bounded(
            [sys.executable, str(noisy_out)],
            "",
            resources=QualityResources(maxEncodedMessageBytes=128, readTimeoutSeconds=5),
        )
    assert exc.value.code == "QUALITY-OUTPUT-LIMIT"

    noisy_err = tmp_path / "noisy_err.py"
    noisy_err.write_text("import sys; sys.stderr.write('e' * 4096)\n", encoding="utf-8")
    with pytest.raises(QualityOperationalError) as exc:
        odcs_sql_runner._run_duckdb_cli_bounded(
            [sys.executable, str(noisy_err)],
            "",
            resources=QualityResources(maxStderrBytes=128, readTimeoutSeconds=5),
        )
    assert exc.value.code == "QUALITY-STDERR-LIMIT"


def test_cli_quality_counters_catalog_mode_with_assembled_catalog(tmp_path: Path):
    _require_duckdb_python()
    cat_out = tmp_path / "cat"
    assert build_catalog(ROOT / "examples/commerce/project.ddk.json", output=cat_out)["decision"] == "passed"
    orders_pq = tmp_path / "orders.parquet"
    customers_pq = tmp_path / "customers.parquet"
    rev_pq = tmp_path / "daily_revenue.parquet"
    pq.write_table(
        pa.table(
            {
                "order_id": pa.array(["o1"], type=pa.string()),
                "customer_id": pa.array(["c1"], type=pa.string()),
                "order_day": pa.array([date(2026, 1, 5)], type=pa.date32()),
                "amount_cents": pa.array([100], type=pa.int64()),
                "status": pa.array(["completed"], type=pa.string()),
            }
        ),
        orders_pq,
    )
    pq.write_table(
        pa.table({"customer_id": pa.array(["c1"], type=pa.string()), "region": pa.array(["north"], type=pa.string())}),
        customers_pq,
    )
    pq.write_table(
        pa.table(
            {
                "order_day": pa.array([date(2026, 1, 5)], type=pa.date32()),
                "region": pa.array(["north"], type=pa.string()),
                "amount_cents": pa.array([100], type=pa.int64()),
            }
        ),
        rev_pq,
    )
    cat_doc = json.loads((cat_out / "catalog.ddk.json").read_text(encoding="utf-8"))
    cat_doc["versions"] = [
        {"id": "v:o", "dataset": "orders", "retention": "present", "reference": {"value": {"location": orders_pq.as_uri()}}},
        {"id": "v:c", "dataset": "customers", "retention": "present", "reference": {"value": {"location": customers_pq.as_uri()}}},
        {"id": "v:r", "dataset": "daily-revenue", "retention": "present", "reference": {"value": {"location": rev_pq.as_uri()}}},
    ]
    cat_doc["representations"] = [
        {"id": "r:o", "version": "v:o", "kind": "file", "availability": "available", "mediaType": "application/vnd.apache.parquet", "location": orders_pq.as_uri()},
        {"id": "r:c", "version": "v:c", "kind": "file", "availability": "available", "mediaType": "application/vnd.apache.parquet", "location": customers_pq.as_uri()},
        {"id": "r:r", "version": "v:r", "kind": "file", "availability": "available", "mediaType": "application/vnd.apache.parquet", "location": rev_pq.as_uri()},
    ]
    cat_file = tmp_path / "catalog.json"
    cat_file.write_text(json.dumps(cat_doc), encoding="utf-8")

    res = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--catalog",
            str(cat_file),
            "--engine",
            "auto",
            "--include-join-metrics",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
    )
    assert res.returncode == 0, res.stderr + res.stdout
    doc = json.loads(res.stdout)
    assert doc["decision"] == "passed"
    assert doc["tables_checked"] == 3
    assert len(doc["join_metrics"]) == 1
    assert doc["join_metrics"][0]["status"] == "passed"


def test_docspec_engine_executes_parquet_and_catalog_quality_when_configured(tmp_path: Path):
    binary = os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN")
    if not binary:
        pytest.skip("Set DDK_DOCSPEC_BINARY or DDK_DOCSPEC_BIN to verify DocSpec runner execution")
    _require_duckdb_python()

    orders_pq = tmp_path / "orders.parquet"
    customers_pq = tmp_path / "customers.parquet"
    pq.write_table(
        pa.table(
            {
                "order_id": pa.array(["o1", "o2"], type=pa.string()),
                "customer_id": pa.array(["c1", "c_missing"], type=pa.string()),
            }
        ),
        orders_pq,
    )
    pq.write_table(
        pa.table({"customer_id": pa.array(["c1"], type=pa.string())}),
        customers_pq,
    )

    orders_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:docspec:orders",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "orders",
                "logicalType": "object",
                "properties": [
                    {"name": "order_id", "logicalType": "string", "required": True, "unique": True},
                    {"name": "customer_id", "logicalType": "string", "required": True},
                ],
            }
        ],
    }
    pq_duck = evaluate_parquet_quality(orders_pq, orders_contract, engine="duckdb-python")
    pq_doc = evaluate_parquet_quality(orders_pq, orders_contract, engine="docspec", docspec_bin=binary)
    assert pq_doc["decision"] == pq_duck["decision"] == "passed"
    assert pq_doc["dialect"] == "datafusion"
    assert pq_doc["datasets"][0]["results"] == pq_duck["datasets"][0]["results"]

    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()
    (proj_dir / "orders.odcs.json").write_text(json.dumps(orders_contract), encoding="utf-8")
    (proj_dir / "customers.odcs.json").write_text(
        json.dumps(
            {
                "apiVersion": "v3.2.0",
                "kind": "DataContract",
                "id": "urn:test:docspec:customers",
                "version": "1.0.0",
                "status": "active",
                "schema": [
                    {
                        "name": "customers",
                        "logicalType": "object",
                        "properties": [{"name": "customer_id", "logicalType": "string", "required": True, "unique": True}],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (proj_dir / "manifest.json").write_text(
        json.dumps(
            {
                "contracts": [
                    {"table_name": "orders", "contract_rel_path": "orders.odcs.json", "parquet_rel_path": "orders.parquet"},
                    {"table_name": "customers", "contract_rel_path": "customers.odcs.json", "parquet_rel_path": "customers.parquet"},
                ]
            }
        ),
        encoding="utf-8",
    )
    (proj_dir / "project.ddk.json").write_text(
        json.dumps(
            {
                "id": "urn:test:docspec:proj",
                "version": "1.0.0",
                "artifacts": {
                    "orders": {"kind": "dataset", "path": "orders.odcs.json", "object": "orders"},
                    "customers": {"kind": "dataset", "path": "customers.odcs.json", "object": "customers"},
                },
                "catalog": {
                    "id": "urn:test:docspec:cat",
                    "relationships": [
                        {
                            "id": "rel-oc",
                            "match": "equal",
                            "nulls": "skip",
                            "source": {"dataset": "orders", "paths": [[{"field": "customer_id"}]]},
                            "target": {"dataset": "customers", "paths": [[{"field": "customer_id"}]]},
                        }
                    ],
                },
            }
        ),
        encoding="utf-8",
    )
    cat_duck = evaluate_catalog_quality(proj_dir, data_dir=tmp_path, engine="duckdb-python", include_join_metrics=True)
    cat_doc = evaluate_catalog_quality(proj_dir, data_dir=tmp_path, engine="docspec", include_join_metrics=True, docspec_bin=binary)
    assert cat_doc["decision"] == cat_duck["decision"] == "failed"
    assert cat_doc["join_metrics"] == cat_duck["join_metrics"]


def test_utc_timezone_and_offset_timestamptz_under_local_tz(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    engines = _require_duckdb_engines()
    _require_duckdb_python()
    monkeypatch.setenv("TZ", "America/New_York")

    # Both UTC-aware and naive timestamp columns at exact boundary 2025-01-01T00:00:00Z
    pq_path = tmp_path / "tz_bounds.parquet"
    pq.write_table(
        pa.table(
            {
                "ts_utc": pa.array(
                    [
                        datetime(2025, 1, 1, 0, 0, 0, tzinfo=timezone.utc),
                        datetime(2025, 1, 1, 12, 0, 0, tzinfo=timezone.utc),
                    ],
                    type=pa.timestamp("us", tz="UTC"),
                ),
                "ts_naive": pa.array(
                    [
                        datetime(2025, 1, 1, 0, 0, 0),
                        datetime(2025, 1, 1, 12, 0, 0),
                    ],
                    type=pa.timestamp("us"),
                ),
            }
        ),
        pq_path,
    )
    contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:tz-bounds",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "tz_events",
                "logicalType": "object",
                "properties": [
                    {
                        "name": "ts_utc",
                        "logicalType": "timestamp",
                        "quality": [
                            {
                                "id": "utc-z-boundary",
                                "mustBeBetween": ["2025-01-01T00:00:00Z", "2025-01-02T00:00:00Z"],
                            },
                            {
                                "id": "utc-plus5-offset",
                                # 2025-01-01T05:00:00+05:00 == 2025-01-01T00:00:00Z
                                "mustBeBetween": ["2025-01-01T05:00:00+05:00", "2025-01-02T00:00:00Z"],
                            },
                        ],
                    },
                    {
                        "name": "ts_naive",
                        "logicalType": "timestamp",
                        "quality": [
                            {
                                "id": "naive-z-boundary",
                                "mustBeBetween": ["2025-01-01T00:00:00Z", "2025-01-02T00:00:00Z"],
                            },
                            {
                                "id": "naive-literal-boundary",
                                "mustBeBetween": ["2025-01-01T00:00:00", "2025-01-02T00:00:00"],
                            },
                        ],
                    },
                ],
            }
        ],
    }

    reports = [evaluate_parquet_quality(pq_path, contract, engine=eng) for eng in engines]
    for rep in reports:
        assert rep["decision"] == "passed", (rep["engine"], rep)
        assert rep["rules_checked"] == rep["rules_passed"] == 4
    if len(reports) > 1:
        assert reports[0]["datasets"][0]["results"] == reports[1]["datasets"][0]["results"]


def test_decimal_json_contract_and_cli_fractional_bounds(tmp_path: Path):
    _require_duckdb_python()
    from ddk.documents import read_json

    pq_good = tmp_path / "good_dec.parquet"
    pq_bad = tmp_path / "bad_dec.parquet"
    pq.write_table(pa.table({"ratio": pa.array([0.5, 0.75], type=pa.float64())}), pq_good)
    pq.write_table(pa.table({"ratio": pa.array([0.2, 1.8], type=pa.float64())}), pq_bad)

    contract_path = tmp_path / "dec_contract.json"
    contract_path.write_text(
        json.dumps(
            {
                "apiVersion": "v3.2.0",
                "kind": "DataContract",
                "id": "urn:test:dec-json",
                "version": "1.0.0",
                "status": "active",
                "schema": [
                    {
                        "name": "metrics",
                        "logicalType": "object",
                        "properties": [
                            {
                                "name": "ratio",
                                "logicalType": "number",
                                "enum": [0.5, 0.75],
                                "logicalTypeOptions": {"minimum": 0.5, "maximum": 1.5},
                                "quality": [{"id": "win", "mustBeBetween": [0.25, 0.75]}],
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    loaded = read_json(contract_path).value
    good_rep = evaluate_parquet_quality(pq_good, loaded, engine="duckdb-python")
    assert good_rep["decision"] == "passed", good_rep
    assert good_rep["rules_checked"] == 4

    bad_cli = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--parquet",
            str(pq_bad),
            "--contract",
            str(contract_path),
            "--engine",
            "duckdb-python",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
    )
    assert bad_cli.returncode == 1, bad_cli.stderr
    bad_doc = json.loads(bad_cli.stdout)
    by_id = {r["id"]: r["observed"] for r in bad_doc["datasets"][0]["results"]}
    assert by_id == {
        "ratio:enum": 2,
        "ratio:minimum": 1,
        "ratio:maximum": 1,
        "win": 2,
    }


def test_multi_object_contract_in_manifest_json_binds_distinct_parquets(tmp_path: Path):
    _require_duckdb_python()
    data_dir = tmp_path / "data"
    odcs_dir = tmp_path / "odcs"
    data_dir.mkdir()
    odcs_dir.mkdir()

    pq.write_table(pa.table({"oid": pa.array(["o1", "o2"], type=pa.string())}), data_dir / "orders.parquet")
    pq.write_table(pa.table({"cid": pa.array(["c1"], type=pa.string())}), data_dir / "customers.parquet")

    shared_contract = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": "urn:test:shared-multi-object",
        "version": "1.0.0",
        "status": "active",
        "schema": [
            {
                "name": "orders",
                "logicalType": "object",
                "properties": [{"name": "oid", "logicalType": "string", "required": True, "unique": True}],
                "quality": [{"id": "orders-2", "metric": "rowCount", "mustBe": 2}],
            },
            {
                "name": "customers",
                "logicalType": "object",
                "properties": [{"name": "cid", "logicalType": "string", "required": True, "unique": True}],
                "quality": [{"id": "customers-1", "metric": "rowCount", "mustBe": 1}],
            },
        ],
    }
    (odcs_dir / "shared.odcs.json").write_text(json.dumps(shared_contract), encoding="utf-8")
    (odcs_dir / "manifest.json").write_text(
        json.dumps(
            {
                "contracts": [
                    {"table_name": "orders", "contract_rel_path": "shared.odcs.json", "parquet_rel_path": "orders.parquet"},
                    {"table_name": "customers", "contract_rel_path": "shared.odcs.json", "parquet_rel_path": "customers.parquet"},
                ]
            }
        ),
        encoding="utf-8",
    )
    (odcs_dir / "project.ddk.json").write_text(
        json.dumps(
            {
                "id": "urn:test:multi-obj-proj",
                "version": "1.0.0",
                "artifacts": {
                    "orders": {"kind": "dataset", "path": "shared.odcs.json", "object": "orders"},
                    "customers": {"kind": "dataset", "path": "shared.odcs.json", "object": "customers"},
                },
                "catalog": {"id": "urn:test:multi-obj-cat", "relationships": []},
            }
        ),
        encoding="utf-8",
    )

    rep = evaluate_catalog_quality(odcs_dir, data_dir=data_dir, engine="duckdb-python", include_join_metrics=False)
    assert rep["decision"] == "passed", rep
    files_by_alias = {ds["alias"]: ds["parquet_files"] for ds in rep["datasets"]}
    assert files_by_alias == {"customers": ["customers.parquet"], "orders": ["orders.parquet"]}

    # Ambiguous manifest entries with unmatched object name must raise ValueError (exit 2 on CLI).
    (odcs_dir / "manifest.json").write_text(
        json.dumps(
            {
                "contracts": [
                    {"table_name": "other_a", "contract_rel_path": "shared.odcs.json", "parquet_rel_path": "orders.parquet"},
                    {"table_name": "other_b", "contract_rel_path": "shared.odcs.json", "parquet_rel_path": "customers.parquet"},
                ]
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Ambiguous manifest.json entries"):
        evaluate_catalog_quality(odcs_dir, data_dir=data_dir, engine="duckdb-python", include_join_metrics=False)


def test_unique_items_null_element_parity_across_duckdb_and_docspec(tmp_path: Path):
    engines = _require_duckdb_engines()
    _require_duckdb_python()
    binary = os.environ.get("DDK_DOCSPEC_BINARY") or os.environ.get("DDK_DOCSPEC_BIN")
    if binary:
        engines = [*engines, "docspec"]

    arr_pq = tmp_path / "arr_nulls.parquet"
    pq.write_table(
        pa.table(
            {
                "tags": pa.array(
                    [
                        ["a", "b"],       # valid
                        ["a", "a"],       # violation (dup string)
                        [None, "a"],      # valid (single NULL + distinct string)
                        [None, None],     # violation (dup NULL)
                        ["a", None, "a"], # violation (dup string with NULL)
                        [],               # valid
                        None,             # valid
                    ],
                    type=pa.list_(pa.string()),
                )
            }
        ),
        arr_pq,
    )
    contract = {
        "name": "arr_nulls",
        "properties": [
            {
                "name": "tags",
                "logicalType": "array",
                "items": {"logicalType": "string"},
                "logicalTypeOptions": {"uniqueItems": True},
            }
        ],
    }
    reports = [evaluate_parquet_quality(arr_pq, contract, engine=eng, docspec_bin=binary) for eng in engines]
    for rep in reports:
        assert rep["decision"] == "failed", (rep["engine"], rep)
        assert rep["datasets"][0]["results"][0]["observed"] == 3, (rep["engine"], rep)


def test_engine_auto_fallback_and_cli_flag_stripping_and_runaway_sql_cap(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    engines = _require_duckdb_engines()
    _require_duckdb_python()

    # 1. engine='auto' falls back from blocked Python duckdb to duckdb-cli
    if "duckdb-cli" in engines:
        orig_import = importlib.import_module

        def _block_duckdb(name: str, package: str | None = None):
            if name == "duckdb":
                raise ImportError("blocked duckdb python")
            return orig_import(name, package)

        monkeypatch.setattr(importlib, "import_module", _block_duckdb)
        assert odcs_sql_runner._resolve_engine("auto") == "duckdb-cli"
        monkeypatch.undo()

    # 2. Targeted CLI flag stripping: fake 1.x CLI rejects -no-agent and -dark-mode,
    #    retaining -no-init, -batch, -bail, -json and caching accepted flags per binary.
    seen_argv: list[list[str]] = []
    odcs_sql_runner._DUCKDB_CLI_FLAGS_CACHE.clear()
    fake_bin = tmp_path / "fake-duckdb"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")

    def _fake_cli_runner(argv, script: str, *, resources: QualityResources):
        seen_argv.append(list(argv))
        if "-no-agent" in argv:
            return 1, "", "Error: unrecognized option '-no-agent'"
        if "-dark-mode" in argv:
            return 1, "", "Error: unrecognized option '-dark-mode'"
        assert "-no-init" in argv
        assert "-batch" in argv
        assert "-bail" in argv
        assert "-json" in argv
        return 0, '[{"ok":1}]\n', ""

    with monkeypatch.context() as mp:
        mp.setattr(odcs_sql_runner, "_run_duckdb_cli_bounded", _fake_cli_runner)
        out1 = odcs_sql_runner._duckdb_cli_run_raw("SELECT 1 AS ok;", str(fake_bin))
        out2 = odcs_sql_runner._duckdb_cli_run_raw("SELECT 1 AS ok;", str(fake_bin))
        assert out1 == '[{"ok":1}]' and out2 == '[{"ok":1}]'
        # First call strips -no-agent, second strips -dark-mode, third succeeds;
        # fourth reuses cache in 1 call (total 4 calls).
        assert len(seen_argv) == 4
        assert seen_argv[-1][1:] == ["-no-init", "-batch", "-bail", "-json"]

    # 3. Runaway multi-row custom SQL query is bounded to LIMIT 2 and fails closed
    pq_many = tmp_path / "many.parquet"
    pq.write_table(pa.table({"x": pa.array(list(range(100)), type=pa.int64())}), pq_many)
    runaway_contract = {
        "name": "many",
        "properties": [{"name": "x", "logicalType": "integer"}],
        "quality": [{"id": "runaway", "type": "sql", "query": "SELECT * FROM ${object}", "mustBe": 0}],
    }
    for eng in engines:
        rep = evaluate_parquet_quality(pq_many, runaway_contract, engine=eng)
        assert rep["decision"] == "failed"
        assert "did not return a single counter row" in rep["violations"][0]["reason"]

    # Multi-statement SQL injection fails closed with QualityOperationalError
    inject_contract = {
        "name": "many",
        "properties": [{"name": "x", "logicalType": "integer"}],
        "quality": [{"id": "inject", "type": "sql", "query": "SELECT 0; DELETE FROM ${object}", "mustBe": 0}],
    }
    with pytest.raises(QualityOperationalError):
        evaluate_parquet_quality(pq_many, inject_contract, engine="duckdb-python")


def test_cli_quality_counters_malformed_manifest_and_blank_data_dir_return_exit_2(tmp_path: Path):
    _require_duckdb_python()
    proj = tmp_path / "bad_proj"
    proj.mkdir()
    (proj / "c.odcs.json").write_text(
        json.dumps({"name": "t", "properties": [{"name": "id", "logicalType": "integer"}]}),
        encoding="utf-8",
    )
    (proj / "project.ddk.json").write_text(
        json.dumps(
            {
                "id": "urn:test:bad-manifest",
                "version": "1.0.0",
                "artifacts": {"t": {"kind": "dataset", "path": "c.odcs.json", "object": "t"}},
                "catalog": {"id": "urn:test:bad-cat", "relationships": []},
            }
        ),
        encoding="utf-8",
    )
    # Blank --data-dir returns exit 2
    blank_dd = subprocess.run(
        [
            sys.executable,
            "-m",
            "ddk",
            "quality-counters",
            "--project",
            str(proj),
            "--data-dir",
            "",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
    )
    assert blank_dd.returncode == 2
    assert json.loads(blank_dd.stdout)["error"]["code"] == "CLI-USAGE"

    # Malformed manifest.json structures return exit 2 cleanly (never unhandled traceback)
    for bad_manifest in (
        {"contracts": []},
        {"contracts": [{"contract_rel_path": "c.odcs.json"}]},
        {"contracts": [{"contract_rel_path": "c.odcs.json", "partitions": []}]},
    ):
        (proj / "manifest.json").write_text(json.dumps(bad_manifest), encoding="utf-8")
        run = subprocess.run(
            [
                sys.executable,
                "-m",
                "ddk",
                "quality-counters",
                "--project",
                str(proj),
                "--data-dir",
                str(tmp_path),
                "--format",
                "json",
            ],
            capture_output=True,
            text=True,
        )
        assert run.returncode == 2, (bad_manifest, run.stdout, run.stderr)
        assert json.loads(run.stdout)["decision"] == "error"


def _key_report(path: Path, contract: dict, rows: list[dict], engine: str) -> dict:
    pq.write_table(pa.Table.from_pylist(rows, schema=pa.schema([("a", pa.int64()), ("b", pa.int64())])), path / "t.parquet")
    names = [{"name": name, "logicalType": "integer", **contract.get(name, {})} for name in ("a", "b")]
    schema = {"name": "t", "properties": names, "customProperties": contract.get("customProperties", [])}
    return evaluate_parquet_quality(path / "t.parquet", schema, engine=engine)


def test_a_blank_key_is_reported_and_fails_no_table(tmp_path: Path):
    key = {name: {"primaryKey": True, "primaryKeyPosition": place} for place, name in enumerate("ab", 1)}
    for engine in _quality_engines():
        for rows, blanks in (([{"a": 1, "b": None}, {"a": 2, "b": None}], 2), ([{"a": 1, "b": 1}, {"a": 1, "b": 2}], 0)):
            report = _key_report(tmp_path, key, rows, engine)
            [found] = report["datasets"]
            assert (report["decision"], report["violations"], report["rules_checked"]) == ("passed", [], 1), engine
            assert [(item["id"], item["observed"]) for item in found["warnings"]] == ([("primary_key:not_null", blanks)] if blanks else [])
            assert ("WARNING" in format_quality_report_human(report)) is bool(blanks)
        # A blank in a required column breaks the contract's own rule, so it still fails.
        required = {**key, "b": {**key["b"], "required": True}}
        report = _key_report(tmp_path, required, [{"a": 1, "b": None}], engine)
        assert (report["decision"], report["datasets"][0]["warnings"]) == ("failed", []), engine


def test_a_row_identity_may_leave_a_part_blank_once(tmp_path: Path):
    identity = {"customProperties": [{"vendor": "ddk", "property": "rowIdentity", "value": ["a", "b"]}]}
    for engine in _quality_engines():
        for rows, decision in (([{"a": 1, "b": None}] * 2, "failed"), ([{"a": 1, "b": None}, {"a": 2, "b": None}], "passed")):
            assert _key_report(tmp_path, identity, rows, engine)["decision"] == decision, engine
