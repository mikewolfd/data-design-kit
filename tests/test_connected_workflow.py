"""Connected commerce job workflow: staged inputs, saved Substrait, quality, catalog, reader, and impact."""

import csv
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
from threading import Event

import pytest

from ddk.adapters.docspec import DocSpecAdapter
from ddk.adapters.native import NativeTools
from ddk.arrow_mapping import arrow_schema
from ddk.catalog import build_catalog
from ddk.catalog_access import run_checked_query
from ddk.conformance import verify_reference_workflow
from ddk.core import load_project
from ddk.documents import json_dumps, read_json, validate_document
from ddk.execution import _record
from ddk.impact import impact_projects
from ddk.quality import QualityEvaluator
from ddk.results import ReportBuilder

ROOT = Path(__file__).resolve().parents[1]
COMMERCE = ROOT / "examples/commerce"
COMMERCE_PROJECT = COMMERCE / "project.ddk.json"
LIMITS = {
    "compute_threads": 2,
    "memory_bytes": 256 << 20,
    "scratch_bytes": 64 << 20,
    "batch_rows": 8192,
    "max_batch_bytes": 8 << 20,
    "max_metadata_bytes": 2 << 20,
}
EXPECTED_ROWS = [
    {"order_day": "2026-01-05", "region": "north", "amount_cents": 1700},
    {"order_day": "2026-01-05", "region": "south", "amount_cents": 500},
    {"order_day": "2026-01-06", "region": "north", "amount_cents": 250},
]


def _native_tools():
    binary = os.environ.get("DDK_DOCSPEC_BINARY")
    tool_python = os.environ.get("DDK_NATIVE_PYTHON")
    if not binary or not tool_python:
        pytest.skip("Set DDK_DOCSPEC_BINARY and DDK_NATIVE_PYTHON")
    return binary, tool_python


def _nullable_arrow(table_schema):
    arrow, _ = arrow_schema(table_schema)
    return {**arrow, "fields": [{**field, "nullable": True} for field in arrow["fields"]]}


def _stage_rows(tool_python, stage_dir, schemas, orders_rows, customers_rows):
    tools = NativeTools(tool_python, output=stage_dir)
    staged = tools.invoke("fixture-files", {
        "inputs": {
            "orders": {"dataset": schemas["orders"], "rows": orders_rows},
            "customers": {"dataset": schemas["customers"], "rows": customers_rows},
        }
    })
    assert staged["status"] == "passed", staged
    by_name = {}
    for item in staged["files"]:
        name = "orders" if "orders" in Path(item["path"]).name else "customers"
        by_name[name] = item
    return by_name


def _csv_rows():
    with (COMMERCE / "data/orders.csv").open(newline="") as handle:
        orders = [{**row, "amount_cents": int(row["amount_cents"])} for row in csv.DictReader(handle)]
    with (COMMERCE / "data/customers.csv").open(newline="") as handle:
        customers = list(csv.DictReader(handle))
    return orders, customers


def _parquet_rows(path):
    pq = pytest.importorskip("pyarrow.parquet")
    rows = pq.read_table(path).to_pylist()
    return [
        {k: (v.isoformat() if hasattr(v, "isoformat") else v) for k, v in row.items()}
        for row in rows
    ]


def test_connected_staged_saved_plan_quality_catalog_reader(tmp_path):
    binary, tool_python = _native_tools()
    odcs = json.loads((COMMERCE / "datasets/commerce.odcs.json").read_text())
    schemas = {table["name"]: table for table in odcs["schema"]}
    orders_rows, customers_rows = _csv_rows()
    staged = _stage_rows(tool_python, tmp_path / "inputs", schemas, orders_rows, customers_rows)

    job_spec = json.loads((COMMERCE / "transforms/summarize.job.json").read_text())
    sql_text = job_spec["steps"][0]["sql"]
    adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "docspec")

    plan_dir = tmp_path / "plan"
    plan_dir.mkdir()
    saved_pb = plan_dir / "revenue.substrait"
    prep = adapter.prepare({
        "scratch": str(plan_dir / "scratch"),
        "inputs": [
            {"name": "orders", "schema": _nullable_arrow(schemas["orders"])},
            {"name": "customers", "schema": _nullable_arrow(schemas["customers"])},
        ],
        "calculation": {
            "format": "sql",
            "sql": sql_text,
            "save_substrait": {"path": str(saved_pb), "readable_path": str(plan_dir / "revenue.json")},
        },
    })
    assert prep["status"] == "succeeded", prep
    saved_ref = {"path": str(saved_pb), "sha256": prep["receipt"]["result"]["substrait"]["sha256"]}

    sql_out = tmp_path / "sql-out" / "daily_revenue.parquet"
    sql_out.parent.mkdir()
    sql_exec = adapter.execute({
        "id": job_spec["id"],
        "scratch": str(tmp_path / "sql-out/scratch"),
        "inputs": [
            {"name": "orders", "kind": "parquet", "path": staged["orders"]["path"]},
            {"name": "customers", "kind": "parquet", "path": staged["customers"]["path"]},
        ],
        "steps": [{"name": "revenue", "sql": sql_text}],
        "outputs": [{**job_spec["outputs"][0], "path": str(sql_out)}],
        "queries": job_spec["queries"],
    })
    assert sql_exec["status"] == "succeeded", sql_exec

    sub_out = tmp_path / "sub-out" / "daily_revenue.parquet"
    sub_out.parent.mkdir()
    sub_exec = adapter.execute({
        "id": job_spec["id"],
        "scratch": str(tmp_path / "sub-out/scratch"),
        "inputs": [
            {"name": "orders", "kind": "parquet", "path": staged["orders"]["path"]},
            {"name": "customers", "kind": "parquet", "path": staged["customers"]["path"]},
        ],
        "steps": [{"name": "revenue", "substrait": saved_ref}],
        "outputs": [{**job_spec["outputs"][0], "path": str(sub_out)}],
        "queries": job_spec["queries"],
    })
    assert sub_exec["status"] == "succeeded", sub_exec
    sub_out_sha = sha256(sub_out.read_bytes()).hexdigest()

    inventory = load_project(COMMERCE_PROJECT)
    evaluator = QualityEvaluator(NativeTools(tool_python, output=tmp_path / "quality"))
    quality_resp = evaluator.evaluate(
        inventory.artifacts["daily-revenue"],
        {"kind": "files", "files": [{"path": str(sub_out), "sha256": sub_out_sha}]},
        expected_rows=EXPECTED_ROWS,
        comparison={"rows": "unordered-multiset", "absoluteTolerance": 0, "relativeTolerance": 0},
    )
    assert quality_resp["status"] == "passed", quality_resp
    assert quality_resp["fixtureComparison"]["status"] == "passed", quality_resp

    builder = ReportBuilder("urn:test:commerce:connected-job", required_groups=("execute.docspec-job",))
    _record(builder, "execute.docspec-job", "sql", sql_exec, requirement="DDK-ADAPTER-011", evidence="executed")
    _record(builder, "execute.docspec-job", "substrait", sub_exec, requirement="DDK-ADAPTER-011",
            evidence="executed", saved_plan=True)
    job_report = builder.build()
    job_report["metadata"] = {
        "job": {
            "preparation": prep["receipt"],
            "inputs": [
                {"path": staged["orders"]["path"], "sha256": staged["orders"]["sha256"]},
                {"path": staged["customers"]["path"], "sha256": staged["customers"]["sha256"]},
            ],
            "executions": {
                "sql": {"status": "succeeded", "evidence": sql_exec["evidence"], "operation": sql_exec["operation"]},
                "substrait": {"status": "succeeded", "evidence": sub_exec["evidence"], "operation": sub_exec["operation"]},
            },
            "quality": {
                "substrait": {
                    "status": quality_resp["status"],
                    "comparison": quality_resp["fixtureComparison"],
                    "receipt": quality_resp["receipt"],
                    "target": {"kind": "files", "files": [{"path": str(sub_out), "sha256": sub_out_sha}]},
                }
            },
        }
    }
    assert not validate_document(job_report, "report")

    metadata_path = tmp_path / "catalog-metadata.json"
    metadata_path.write_text(json_dumps({
        "executions": [{
            "path": sub_exec["evidence"]["path"],
            "production": "summarize",
            "stepPlans": {"revenue": prep["evidence"]},
        }],
        "quality": [{
            "path": quality_resp["receipt"]["path"],
            "dataset": "daily-revenue",
            "scope": "The authored commerce daily-revenue calculation.",
        }],
        "publications": [{
            "id": "urn:example:commerce:release:substrait-01",
            "authority": "https://data.example.org/commerce",
            "purpose": "public-revenue",
            "observedAt": "2026-11-14T12:00:00Z",
            "members": {"daily-revenue": sub_out_sha},
        }],
        "productionObservations": [{
            "production": "summarize",
            "observedAt": "2026-11-14T12:00:00Z",
        }],
    }))
    catalog_dir = tmp_path / "catalog"
    catalog_report = build_catalog(
        COMMERCE_PROJECT,
        metadata=metadata_path,
        metadata_adapter="local",
        required_groups=("catalog.jobs", "catalog.dcat", "lineage.openlineage"),
        exports=("dcat", "openlineage"),
        output=catalog_dir,
        permitted_roots=(tmp_path,),
        docspec=binary,
        docspec_limits=LIMITS,
        docspec_evidence_dir=tmp_path / "catalog-docspec",
    )
    assert catalog_report["decision"] == "passed", [
        c for c in catalog_report["checks"] if c["status"] != "passed"
    ]
    catalog = read_json(catalog_dir / "catalog.ddk.json").value

    reader_recipe = next(
        recipe for recipe in catalog["recipes"]
        if set(recipe["inputs"].values()) == {"daily-revenue"}
    )

    def read_published_revenue(request):
        input_name, bound = next(iter(request["inputs"].items()))
        path = bound["reference"]["value"]["location"].removeprefix("file://")
        out = adapter.execute({
            "scratch": str(tmp_path / "reader/scratch"),
            "inputs": [{"name": input_name, "kind": "parquet", "path": path}],
            "steps": [],
            "outputs": [],
            "queries": [{"name": "read", "sql": request["sql"].decode("utf-8")}],
        })
        assert out["status"] == "succeeded", out
        rows = out["result"]["queries"][0]["data"]
        return {
            "result": rows,
            "receipt": out["evidence"],
            "comparison": {"status": "passed" if rows == EXPECTED_ROWS else "failed"},
        }

    consumer_result = run_checked_query(
        catalog_dir / "catalog.ddk.json",
        reader_recipe["id"],
        read_published_revenue,
        selection={"authority": "https://data.example.org/commerce", "purpose": "public-revenue"},
    )
    assert consumer_result["result"] == EXPECTED_ROWS

    changed = tmp_path / "changed"
    shutil.copytree(COMMERCE, changed)
    changed_job = changed / "transforms/summarize.job.json"
    job_doc = json.loads(changed_job.read_text())
    job_doc["steps"][0]["sql"] = sql_text + " AND 1 = 1"
    changed_job.write_text(json_dumps(job_doc))
    impact_report = impact_projects(COMMERCE_PROJECT, changed / "project.ddk.json")
    assert impact_report["decision"] == "passed", impact_report
    assert "summarize" in impact_report["metadata"]["affectedObligations"]

    def _ref(path, value=None):
        if value is not None:
            path.write_text(json_dumps(value))
        return {"path": str(path), "sha256": sha256(path.read_bytes()).hexdigest()}

    reference = {
        "jobReport": _ref(tmp_path / "job-report.json", job_report),
        "catalog": _ref(catalog_dir / "catalog.ddk.json"),
        "catalogReport": _ref(catalog_dir / "catalog.report.json"),
        "impactReport": _ref(tmp_path / "impact-report.json", impact_report),
        "consumerResult": _ref(tmp_path / "consumer-result.json", consumer_result),
    }
    verified = verify_reference_workflow(reference, evidence_root=tmp_path, claimed_profiles=("execute.docspec-job",))
    assert verified["decision"] == "passed", [
        c for c in verified["checks"] if c["status"] != "passed"
    ]

    without_consumer = {key: value for key, value in reference.items() if key != "consumerResult"}
    incomplete = verify_reference_workflow(
        without_consumer, evidence_root=tmp_path, claimed_profiles=("execute.docspec-job",),
    )
    assert incomplete["decision"] == "incomplete", incomplete


@pytest.mark.parametrize("case", ("empty", "integer-date-boundary", "wrong-join"))
def test_job_boundary_expectations_are_independent(tmp_path, case):
    binary, tool_python = _native_tools()
    odcs = json.loads((COMMERCE / "datasets/commerce.odcs.json").read_text())
    schemas = {table["name"]: table for table in odcs["schema"]}
    sql_text = (COMMERCE / "transforms/revenue.sql").read_text()
    cases = {
        "empty": (
            [{"order_id": "o1", "customer_id": "c1", "order_day": "2026-01-05", "amount_cents": 100, "status": "cancelled"}],
            [{"customer_id": "c1", "region": "north"}],
            [],
        ),
        "integer-date-boundary": (
            [
                {"order_id": "o1", "customer_id": "c1", "order_day": "2025-12-31", "amount_cents": -50, "status": "completed"},
                {"order_id": "o2", "customer_id": "c1", "order_day": "2026-01-01", "amount_cents": 200, "status": "completed"},
            ],
            [{"customer_id": "c1", "region": "west"}],
            [
                {"order_day": "2025-12-31", "region": "west", "amount_cents": -50},
                {"order_day": "2026-01-01", "region": "west", "amount_cents": 200},
            ],
        ),
        "wrong-join": (
            [
                {"order_id": "o1", "customer_id": "missing", "order_day": "2026-01-05", "amount_cents": 999, "status": "completed"},
                {"order_id": "o2", "customer_id": "c1", "order_day": "2026-01-05", "amount_cents": 300, "status": "completed"},
            ],
            [{"customer_id": "c1", "region": "east"}],
            [{"order_day": "2026-01-05", "region": "east", "amount_cents": 300}],
        ),
    }
    orders_rows, customers_rows, expected_rows = cases[case]
    staged = _stage_rows(tool_python, tmp_path / "inputs", schemas, orders_rows, customers_rows)
    adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "docspec")
    plan_dir = tmp_path / "plan"
    plan_dir.mkdir()
    saved_pb = plan_dir / "plan.substrait"
    prep = adapter.prepare({
        "scratch": str(plan_dir / "scratch"),
        "inputs": [
            {"name": "orders", "schema": _nullable_arrow(schemas["orders"])},
            {"name": "customers", "schema": _nullable_arrow(schemas["customers"])},
        ],
        "calculation": {
            "format": "sql",
            "sql": sql_text,
            "save_substrait": {"path": str(saved_pb), "readable_path": str(plan_dir / "plan.json")},
        },
    })
    assert prep["status"] == "succeeded", prep
    saved_ref = {"path": str(saved_pb), "sha256": prep["receipt"]["result"]["substrait"]["sha256"]}

    job_spec = json.loads((COMMERCE / "transforms/summarize.job.json").read_text())
    for mode, step in (
        ("sql", {"name": "revenue", "sql": sql_text}),
        ("substrait", {"name": "revenue", "substrait": saved_ref}),
    ):
        out_path = tmp_path / f"{mode}.parquet"
        executed = adapter.execute({
            "scratch": str(tmp_path / f"scratch-{mode}"),
            "inputs": [
                {"name": "orders", "kind": "parquet", "path": staged["orders"]["path"]},
                {"name": "customers", "kind": "parquet", "path": staged["customers"]["path"]},
            ],
            "steps": [step],
            "outputs": [{**job_spec["outputs"][0], "path": str(out_path)}],
            "queries": [],
        })
        assert executed["status"] == "succeeded", executed
        assert sorted(_parquet_rows(out_path), key=lambda r: (r["order_day"], r["region"])) == expected_rows


def test_temporary_staging_failure_preserves_unrelated_data(tmp_path):
    binary, _ = _native_tools()
    caller_dir = tmp_path / "caller-dir"
    caller_dir.mkdir()
    unrelated = caller_dir / "caller-notes.txt"
    unrelated.write_text("unrelated caller data")

    adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "evidence")
    failed = adapter.execute({
        "scratch": str(tmp_path / "scratch"),
        "inputs": [],
        "steps": [{"name": "bad", "sql": "SELECT * FROM nonexistent_table"}],
        "outputs": [],
        "queries": [],
    })
    assert failed["status"] == "failed", failed
    assert unrelated.read_text() == "unrelated caller data"
    assert [path.name for path in caller_dir.iterdir()] == ["caller-notes.txt"]


def test_job_caller_interruption_retains_original_uncertain_request(tmp_path):
    binary = os.environ.get("DDK_DOCSPEC_BINARY")
    if not binary:
        pytest.skip("Set DDK_DOCSPEC_BINARY")

    adapter = DocSpecAdapter(binary, LIMITS, timeout=0.05, evidence_dir=tmp_path / "timeout-ev")
    timed_out = adapter.execute({
        "scratch": str(tmp_path / "scratch"),
        "inputs": [],
        "steps": [],
        "outputs": [],
        "queries": [{"name": "slow", "sql": "SELECT SUM(sin(value)) AS total FROM generate_series(1, 100000000)"}],
    })
    assert timed_out["error"]["code"] == "DOCSPEC-TIMEOUT", timed_out
    assert timed_out["operation"]["requestIdentity"]["value"] == timed_out["receipt"]["request"]["sha256"]
    assert Path(timed_out["receipt"]["request"]["path"]).is_file()
    builder_to = ReportBuilder("urn:test:timeout", required_groups=("execute.docspec-job",))
    _record(builder_to, "execute.docspec-job", "slow", timed_out, requirement="DDK-ADAPTER-011", evidence="executed")
    rep_to = builder_to.build()
    assert rep_to["decision"] == "error"
    assert rep_to["operationalErrors"][0]["code"] == "EXEC-OUTCOME-UNKNOWN"

    cancel = Event()
    cancel.set()
    cancel_adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "cancel-ev")
    cancelled = cancel_adapter.execute({
        "scratch": str(tmp_path / "cancel-scratch"),
        "inputs": [],
        "steps": [{"name": "ok", "sql": "SELECT 1 AS a"}],
        "outputs": [],
        "queries": [],
    }, cancel_event=cancel)
    assert cancelled["error"]["code"] == "DOCSPEC-CANCELLED", cancelled
    assert Path(cancelled["receipt"]["request"]["path"]).is_file()
    builder_ca = ReportBuilder("urn:test:cancel", required_groups=("execute.docspec-job",))
    _record(builder_ca, "execute.docspec-job", "cancel", cancelled, requirement="DDK-ADAPTER-011", evidence="executed")
    rep_ca = builder_ca.build()
    assert rep_ca["decision"] == "error"
    assert rep_ca["operationalErrors"][0]["code"] == "EXEC-CANCELLED"


def test_substrait_execution_requires_matching_step_plan(tmp_path):
    binary, tool_python = _native_tools()
    odcs = json.loads((COMMERCE / "datasets/commerce.odcs.json").read_text())
    schemas = {table["name"]: table for table in odcs["schema"]}
    sql_text = (COMMERCE / "transforms/revenue.sql").read_text()
    staged = _stage_rows(
        tool_python,
        tmp_path / "inputs",
        schemas,
        [{"order_id": "o1", "customer_id": "c1", "order_day": "2026-01-05", "amount_cents": 100, "status": "completed"}],
        [{"customer_id": "c1", "region": "north"}],
    )
    adapter = DocSpecAdapter(binary, LIMITS, evidence_dir=tmp_path / "docspec")
    plan_dir = tmp_path / "plan"
    plan_dir.mkdir()
    saved_pb = plan_dir / "tampered.substrait"
    altered_sql = sql_text.rstrip("\n") + " -- tampered\n"
    prep = adapter.prepare({
        "scratch": str(plan_dir / "scratch"),
        "inputs": [
            {"name": "orders", "schema": _nullable_arrow(schemas["orders"])},
            {"name": "customers", "schema": _nullable_arrow(schemas["customers"])},
        ],
        "calculation": {
            "format": "sql",
            "sql": altered_sql,
            "save_substrait": {"path": str(saved_pb), "readable_path": str(plan_dir / "tampered.json")},
        },
    })
    assert prep["status"] == "succeeded", prep
    job_spec = json.loads((COMMERCE / "transforms/summarize.job.json").read_text())
    out_path = tmp_path / "daily-revenue.parquet"
    sub_exec = adapter.execute({
        "scratch": str(tmp_path / "exec-scratch"),
        "inputs": [
            {"name": "orders", "kind": "parquet", "path": staged["orders"]["path"]},
            {"name": "customers", "kind": "parquet", "path": staged["customers"]["path"]},
        ],
        "steps": [{
            "name": "revenue",
            "substrait": {"path": str(saved_pb), "sha256": prep["receipt"]["result"]["substrait"]["sha256"]},
        }],
        "outputs": [{**job_spec["outputs"][0], "path": str(out_path)}],
        "queries": [],
    })
    assert sub_exec["status"] == "succeeded", sub_exec

    for suffix, extra in (("missing", {}), ("tampered", {"stepPlans": {"revenue": prep["evidence"]}})):
        metadata_path = tmp_path / f"metadata-{suffix}.json"
        metadata_path.write_text(json_dumps({
            "executions": [{
                "path": sub_exec["evidence"]["path"],
                "production": "summarize",
                **extra,
            }],
        }))
        report = build_catalog(
            COMMERCE_PROJECT,
            metadata=metadata_path,
            metadata_adapter="local",
            permitted_roots=(tmp_path,),
            docspec=binary,
            docspec_limits=LIMITS,
            docspec_evidence_dir=tmp_path / f"cat-docspec-{suffix}",
        )
        assert report["decision"] == "failed", report
        diag_codes = {d["code"] for check in report["checks"] for d in check["diagnostics"]}
        assert "CATALOG-NATIVE-RECEIPT" in diag_codes, diag_codes
