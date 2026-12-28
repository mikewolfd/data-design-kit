"""CLI decision, strict JSON and explicit execution-selection regressions."""

import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "examples/commerce/project.ddk.json"
LAYERED_PROJECT = ROOT / "examples/layered/project.ddk.json"


def invoke(*args, env=None):
    return subprocess.run([sys.executable, "-m", "ddk", *map(str, args), "--format", "json"],
                          capture_output=True, text=True,
                          env={**os.environ, **(env or {}), "PYTHONDONTWRITEBYTECODE": "1"})


def test_cli_has_one_json_report_and_distinct_exit_codes(tmp_path):
    good = invoke("check", PROJECT)
    assert good.returncode == 0 and json.loads(good.stdout)["decision"] == "passed"
    missing = invoke("check", PROJECT, "--require", "execute.docspec-job")
    assert missing.returncode == 2 and json.loads(missing.stdout)["decision"] == "incomplete"
    malformed = tmp_path / "project.json"
    malformed.write_text('{"id": "a", "id": "b"}')
    bad = invoke("check", malformed)
    assert bad.returncode == 1 and json.loads(bad.stdout)["decision"] == "failed"
    absent = invoke("check", tmp_path / "absent.json")
    assert absent.returncode == 3 and json.loads(absent.stdout)["decision"] == "error"
    usage = invoke("check", PROJECT, "--unknown-flag")
    assert usage.returncode == 64 and json.loads(usage.stdout)["decision"] == "error"


def test_cli_help_exposes_only_greenfield_subcommands():
    help_run = subprocess.run(
        [sys.executable, "-m", "ddk", "--help"],
        capture_output=True,
        text=True,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
    )
    assert help_run.returncode == 0
    assert "{check,impact,catalog,managed,mcp,review,ossie,compare,run,describe,publish-external,federation,indexed-read,row-search-index,index-build,index-publish,index-freshness,quality-counters}" in help_run.stdout


@pytest.mark.parametrize("command", ("build", "test", "lock", "files", "stage", "quality"))
def test_dropped_cli_commands_refuse_as_unrecognized(tmp_path, command):
    output = tmp_path / "out"
    refused = invoke(command, PROJECT, "--output", output)
    report = json.loads(refused.stdout)
    assert refused.returncode == 64 and report["decision"] == "error"
    assert report["operationalErrors"][0]["code"] == "CLI-USAGE"
    assert "invalid choice" in report["operationalErrors"][0]["message"]
    assert not output.exists()


@pytest.mark.parametrize("option", [("--locked",), ("--lock", "catalog.lock.json")])
def test_catalog_refuses_lock_verification_options(tmp_path, option):
    """DDK-CATALOG-007: every build writes catalog.lock.json but verifies no prior lock, so the options refuse."""
    refused = invoke("catalog", PROJECT, "--output", tmp_path / "out", *option)
    report = json.loads(refused.stdout)
    assert refused.returncode == 64 and report["decision"] == "error"
    assert [(item["code"], item["message"]) for item in report["operationalErrors"]] == [
        ("CLI-USAGE", f"unrecognized arguments: {' '.join(option)}")]
    assert not (tmp_path / "out").exists()


def test_offline_core_does_not_import_native_adapters():
    code = '''
import importlib.abc, sys
class Deny(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path, target=None):
        if fullname.split('.')[0] in {'duckdb','pyarrow','datacontract','dlt','frictionless','mcp','rdflib'} or fullname.startswith('ddk.adapters'):
            raise RuntimeError('Optional native import: '+fullname)
sys.meta_path.insert(0,Deny())
from ddk.cli import main
raise SystemExit(main(['check',sys.argv[1],'--format','json']))
'''
    result = subprocess.run([sys.executable, "-c", code, str(PROJECT)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["decision"] == "passed"


def test_explicit_missing_execution_adapter_is_incomplete(tmp_path):
    cat = invoke("catalog", PROJECT, "--require", "catalog.recipes", "--output", tmp_path / "cat")
    cat_report = json.loads(cat.stdout)
    assert cat.returncode == 2
    assert cat_report["decision"] == "incomplete"
    assert any(c["status"] == "not_run" and c["group"] == "catalog.recipes" for c in cat_report["checks"])
    workspace = tmp_path / "ws"
    workspace.mkdir()
    request = tmp_path / "req.json"
    request.write_text(json.dumps({"action": "inspect", "dataset": "orders", "operation": "op-1"}))
    man = invoke("managed", PROJECT, "--workspace", workspace, "--request", request)
    man_report = json.loads(man.stdout)
    assert man.returncode == 2
    assert man_report["decision"] == "incomplete"
    assert any(c["status"] == "not_run" and c["group"] == "runtime.managed" for c in man_report["checks"])


def test_locked_core_and_failed_output_preservation(tmp_path, monkeypatch):
    from ddk import cli, locks
    from ddk.results import VERSION

    monkeypatch.setattr(locks, "distribution_identity",
                        lambda: {"version": VERSION, "commit": "1" * 40, "distributionSha256": "a" * 64})
    lock = tmp_path / "lock.json"
    result, _ = locks.lock_project(PROJECT, output=lock)
    assert result["decision"] == "passed"
    assert cli.main(["check", str(PROJECT), "--lock", str(lock), "--locked", "--format", "json"]) == 0
    output = tmp_path / "report.json"
    assert invoke("check", PROJECT, "--output", output).returncode == 0
    preserved = output.read_bytes()
    assert invoke("check", PROJECT, "--require", "plan.docspec-sql", "--output", output).returncode == 2
    assert output.read_bytes() == preserved


def _invalid_job(tmp_path):
    import shutil

    commerce = tmp_path / "commerce"
    shutil.copytree(PROJECT.parent, commerce)
    path = commerce / "transforms" / "summarize.ddk.json"
    job = json.loads(path.read_text())
    job["inputs"]["orders"] = "missing-orders"
    path.write_text(json.dumps(job))
    return commerce / PROJECT.name


def test_cli_003_progress_is_stderr_and_invalid_job_is_one_json_report(tmp_path):
    from ddk.documents import validate_document

    result = invoke("check", _invalid_job(tmp_path), "--progress")
    report = json.loads(result.stdout)
    assert result.returncode == 1 and report["decision"] == "failed"
    assert not validate_document(report)
    assert "REF-ARTIFACT-MISSING" in result.stdout
    assert result.stderr == "DDK check started\n"


def test_result_003_human_severity_filter_keeps_failed_decision(tmp_path):
    project = _invalid_job(tmp_path)
    visible = subprocess.run([sys.executable, "-m", "ddk", "check", str(project)],
                             text=True, capture_output=True)
    hidden = subprocess.run([sys.executable, "-m", "ddk", "check", str(project), "--severity", "info"],
                            text=True, capture_output=True)
    machine = invoke("check", project, "--severity", "info")
    assert visible.returncode == hidden.returncode == machine.returncode == 1
    assert "REF-ARTIFACT-MISSING" in visible.stdout
    assert hidden.stdout == "DDK failed\n"
    report = json.loads(machine.stdout)
    assert report["decision"] == "failed"
    assert any(check["status"] == "failed" for check in report["checks"])


def _native_limits(tmp_path):
    path = tmp_path / "limits.json"
    path.write_text(json.dumps({
        "compute_threads": 2, "memory_bytes": 256 << 20, "scratch_bytes": 64 << 20,
        "batch_rows": 8192, "max_batch_bytes": 8 << 20, "max_metadata_bytes": 2 << 20,
    }))
    return path


def test_cli_004_unavailable_export_and_incomplete_catalog_preserve_prior_output(tmp_path):
    from ddk.adapters.docspec import DocSpecAdapter
    from ddk.execution import _record
    from ddk.results import ReportBuilder

    binary = os.environ.get("DDK_DOCSPEC_SQL_ONLY_BINARY")
    if not binary:
        pytest.skip("Set DDK_DOCSPEC_SQL_ONLY_BINARY to the pinned build without Substrait")
    output = tmp_path / "catalog"
    args = ("catalog", PROJECT, "--metadata", PROJECT.parent / "catalog/metadata.example.json",
            "--metadata-adapter", "example", "--export", "dcat", "--output", output)
    first = invoke(*args)
    assert first.returncode == 0, first.stdout
    prior = {path.relative_to(output).as_posix(): path.read_bytes() for path in output.rglob("*") if path.is_file()}
    incomplete = invoke(*args, "--require", "catalog.recipes")
    report = json.loads(incomplete.stdout)
    assert incomplete.returncode == 2, incomplete.stdout
    assert report["decision"] == "incomplete"
    assert {path.relative_to(output).as_posix(): path.read_bytes() for path in output.rglob("*") if path.is_file()} == prior
    adapter = DocSpecAdapter(binary, _native_limits(tmp_path), evidence_dir=tmp_path / "evidence")
    prep = adapter.prepare({
        "scratch": str(tmp_path / "scratch"),
        "inputs": [],
        "calculation": {
            "format": "sql",
            "sql": "SELECT 1 AS value",
            "save_substrait": {"path": str(tmp_path / "plan.pb"), "readable_path": str(tmp_path / "plan.json")},
        },
    })
    builder = ReportBuilder("urn:test:cli-004", required_groups=("plan.docspec-sql",))
    _record(builder, "plan.docspec-sql", "summarize", prep, requirement="DDK-ADAPTER-011", evidence="executed")
    prep_report = builder.build()
    assert prep_report["decision"] == "incomplete"
    assert any(check["status"] == "not_run" and any(
        diagnostic["code"] == "ADAPTER-EXPORT-UNAVAILABLE" for diagnostic in check["diagnostics"]
    ) for check in prep_report["checks"])


def test_managed_cli_prior_receipt_refuses_cross_dataset_before_submission(tmp_path):
    binary = os.environ.get("DDK_DOCSPEC_BINARY")
    if not binary:
        pytest.skip("Set DDK_DOCSPEC_BINARY to the pinned native build")
    workspace = tmp_path / "host"
    workspace.mkdir()
    request = tmp_path / "request.json"
    request.write_text(json.dumps({"action": "inspect", "dataset": "different", "operation": "build-1"}))
    prior = tmp_path / "prior.json"
    prior.write_text(json.dumps({
        "operationContext": {"runtime": "docspec", "workspace": str(workspace),
                             "dataset": "original", "operationId": "build-1"},
        "operation": {"runtime": "docspec", "mode": "managed_operation", "operationId": "build-1"},
    }))
    output = tmp_path / "report.json"
    command = invoke("managed", PROJECT, "--request", request, "--workspace", workspace, "--prior", prior,
                     "--docspec", binary, "--limits", _native_limits(tmp_path), "--output", output)
    assert command.returncode == 1, command.stdout
    assert "EXEC-RECONCILIATION-SCOPE" in command.stdout
    assert not list(workspace.iterdir())
    assert prior.exists()


def _stage_commerce_inputs(tool_python, commerce_dir, stage_dir):
    import csv
    from ddk.adapters.native import NativeTools

    odcs = json.loads((commerce_dir / "datasets/commerce.odcs.json").read_text())
    schemas = {table["name"]: table for table in odcs["schema"]}
    with (commerce_dir / "data/orders.csv").open(newline="") as handle:
        orders = [{**row, "amount_cents": int(row["amount_cents"])} for row in csv.DictReader(handle)]
    with (commerce_dir / "data/customers.csv").open(newline="") as handle:
        customers = list(csv.DictReader(handle))
    expected_rows = [
        {"order_day": "2026-01-05", "region": "north", "amount_cents": 1700},
        {"order_day": "2026-01-05", "region": "south", "amount_cents": 500},
        {"order_day": "2026-01-06", "region": "north", "amount_cents": 250},
    ]
    tools = NativeTools(tool_python, output=stage_dir)
    staged = tools.invoke("fixture-files", {
        "inputs": {
            "orders": {"dataset": schemas["orders"], "rows": orders},
            "customers": {"dataset": schemas["customers"], "rows": customers},
        }
    })
    assert staged["status"] == "passed", staged
    by_name = {}
    for item in staged["files"]:
        path = Path(item["path"])
        name = "orders" if "orders" in path.name else "customers"
        by_name[name] = item
    return schemas, expected_rows, by_name


def _commerce_job_request(commerce_dir, staged_inputs, out_path, *, sql_text, parameters=None):
    job_spec = json.loads((commerce_dir / "transforms/summarize.job.json").read_text())
    step = {"name": job_spec["steps"][0]["name"], "sql": sql_text}
    if parameters is not None:
        step["parameters"] = parameters
    return {
        "scratch": str(out_path.parent / "scratch"),
        "inputs": [
            {"name": "orders", "kind": "parquet", "path": staged_inputs["orders"]["path"]},
            {"name": "customers", "kind": "parquet", "path": staged_inputs["customers"]["path"]},
        ],
        "steps": [step],
        "outputs": [{**job_spec["outputs"][0], "path": str(out_path)}],
        "queries": [],
    }


def test_safe_002_structured_parameters_and_secret_evidence(tmp_path):
    from ddk.adapters.docspec import DocSpecAdapter

    binary = os.environ.get("DDK_DOCSPEC_BINARY")
    tool_python = os.environ.get("DDK_NATIVE_PYTHON")
    if not binary or not tool_python:
        pytest.skip("Set DDK_DOCSPEC_BINARY and DDK_NATIVE_PYTHON to run bounded SQL")
    _, _, staged = _stage_commerce_inputs(tool_python, PROJECT.parent, tmp_path / "inputs")
    marker = tmp_path / "unexpected-command-effect"
    literal = f"$(touch {marker})"
    secret = "case-safe-private-'quoted'-string-0375"
    sql = (PROJECT.parent / "transforms/revenue.sql").read_text()
    guard = (f"AND CAST($literal AS VARCHAR) = '{literal}'\n"
             f"AND character_length(CAST($credential AS VARCHAR)) = {len(secret)}\n")
    out_parquet = tmp_path / "out" / "daily_revenue.parquet"
    out_parquet.parent.mkdir(parents=True)
    evidence_dir = tmp_path / "evidence"
    adapter = DocSpecAdapter(binary, _native_limits(tmp_path), evidence_dir=evidence_dir, secret_values=[secret])
    request = _commerce_job_request(
        PROJECT.parent, staged, out_parquet,
        sql_text=sql.replace("GROUP BY", guard + "GROUP BY"),
        parameters={"literal": literal, "credential": secret},
    )
    executed = adapter.execute(request)
    assert executed["status"] == "succeeded", executed
    assert not marker.exists()
    assert executed["receipt"]["redaction"]["nativeEvidence"] == "redacted-view"
    assert executed["receipt"]["operation"]["requestIdentity"]["scheme"] == "urn:ddk:docspec-sensitive-request:opaque"
    assert any(literal in path.read_text() for path in evidence_dir.rglob("request.json"))
    assert all(secret not in path.read_text() for path in evidence_dir.rglob("*")
               if path.is_file() and path.suffix in {".json", ".log"})
    assert not list(evidence_dir.rglob(".private-request-*"))


def test_sql_only_runtime_executes_job_without_substrait(tmp_path):
    from hashlib import sha256
    from ddk.adapters.docspec import DocSpecAdapter
    from ddk.adapters.native import NativeTools

    binary = os.environ.get("DDK_DOCSPEC_SQL_ONLY_BINARY")
    tool_python = os.environ.get("DDK_NATIVE_PYTHON")
    if not binary or not tool_python:
        pytest.skip("Set DDK_DOCSPEC_SQL_ONLY_BINARY and DDK_NATIVE_PYTHON")
    schemas, expected_rows, staged = _stage_commerce_inputs(tool_python, PROJECT.parent, tmp_path / "inputs")
    out_parquet = tmp_path / "run" / "daily_revenue.parquet"
    out_parquet.parent.mkdir(parents=True)
    adapter = DocSpecAdapter(binary, _native_limits(tmp_path), evidence_dir=tmp_path / "evidence")
    executed = adapter.execute(_commerce_job_request(
        PROJECT.parent, staged, out_parquet,
        sql_text=(PROJECT.parent / "transforms/revenue.sql").read_text(),
    ))
    assert executed["status"] == "succeeded", executed
    odcs = json.loads((PROJECT.parent / "datasets/commerce.odcs.json").read_text())
    quality = NativeTools(tool_python, output=tmp_path / "quality").invoke("quality", {
        "document": {**odcs, "schema": [schemas["daily_revenue"]]},
        "target": {"kind": "files", "files": [{"path": str(out_parquet), "sha256": sha256(out_parquet.read_bytes()).hexdigest()}]},
        "expectedRows": expected_rows,
        "comparison": {"rows": "unordered-multiset", "absoluteTolerance": 0, "relativeTolerance": 0},
    })
    assert quality["status"] == "passed", quality
    assert quality["fixtureComparison"]["status"] == "passed", quality


def test_declared_custom_function_without_runtime_implementation_is_not_run(tmp_path):
    from ddk.adapters.docspec import DocSpecAdapter
    from ddk.execution import _record
    from ddk.results import ReportBuilder

    binary = os.environ.get("DDK_DOCSPEC_SQL_ONLY_BINARY")
    tool_python = os.environ.get("DDK_NATIVE_PYTHON")
    if not binary or not tool_python:
        pytest.skip("Set DDK_DOCSPEC_SQL_ONLY_BINARY and DDK_NATIVE_PYTHON")
    _, _, staged = _stage_commerce_inputs(tool_python, PROJECT.parent, tmp_path / "inputs")
    out_parquet = tmp_path / "out" / "daily_revenue.parquet"
    out_parquet.parent.mkdir(parents=True)
    sql = (PROJECT.parent / "transforms/revenue.sql").read_text().replace("SUM(o.amount_cents)", "project_amount(o.amount_cents)")
    adapter = DocSpecAdapter(binary, _native_limits(tmp_path), evidence_dir=tmp_path / "evidence")
    executed = adapter.execute(_commerce_job_request(PROJECT.parent, staged, out_parquet, sql_text=sql))
    builder = ReportBuilder("urn:test:missing-fn", required_groups=("execute.docspec-job",))
    _record(builder, "execute.docspec-job", "summarize", executed, requirement="DDK-ADAPTER-008", evidence="executed")
    report = builder.build()
    assert report["decision"] == "incomplete"
    assert any(item["status"] == "not_run" and any(
        diagnostic["code"] == "ADAPTER-FUNCTION-IMPLEMENTATION-MISSING"
        for diagnostic in item["diagnostics"]
    ) for item in report["checks"])
    assert not out_parquet.exists()


def test_cli_definitions_only_qualification_qualifies_unbuilt_layered_map(tmp_path):
    out = tmp_path / "out"
    res = invoke("catalog", LAYERED_PROJECT, "--output", out, "--require", "catalog.definitions")
    assert res.returncode == 0, res.stdout
    report = json.loads(res.stdout)
    assert report["decision"] == "passed"
    assert "catalog.definitions" in report["coverage"]["completedProfiles"]
    cat = json.loads((out / "catalog.ddk.json").read_text())
    assert not cat.get("versions") and not cat.get("runs") and not cat.get("selections")
    assert any("Definition-only catalog" in limit for limit in report["coverage"]["mappingLimits"])


def test_cli_definitions_only_alias_catalog_definitions_only(tmp_path):
    out = tmp_path / "out"
    res = invoke("catalog", LAYERED_PROJECT, "--output", out, "--require", "catalog.definitions-only")
    assert res.returncode == 0, res.stdout
    report = json.loads(res.stdout)
    assert report["decision"] == "passed"
    assert "catalog.definitions" in report["coverage"]["completedProfiles"]


def test_cli_definitions_only_fails_on_malformed_relationship(tmp_path):
    import shutil
    layered = tmp_path / "layered"
    shutil.copytree(LAYERED_PROJECT.parent, layered)
    # Inject incompatible types into capture contract so reading-file pairs string to date
    cap_odcs = layered / "capture" / "captures.odcs.json"
    doc = json.loads(cap_odcs.read_text())
    doc["schema"][0]["properties"][0]["logicalType"] = "date"
    doc["schema"][0]["properties"][0]["physicalType"] = "DATE"
    cap_odcs.write_text(json.dumps(doc))
    out = tmp_path / "out"
    res = invoke("catalog", layered / "project.ddk.json", "--output", out, "--require", "catalog.definitions")
    assert res.returncode == 1, res.stdout
    report = json.loads(res.stdout)
    assert report["decision"] == "failed"
    assert any(c["group"] == "catalog.relationships" and c["status"] == "failed" for c in report["checks"])
    assert any("CATALOG-KEY-TYPE" in str(c.get("diagnostics")) for c in report["checks"])


def test_cli_full_qualification_on_unbuilt_map_yields_incomplete(tmp_path):
    out = tmp_path / "out"
    res = invoke("catalog", LAYERED_PROJECT, "--output", out, "--require", "catalog.qualification")
    assert res.returncode == 2, res.stdout
    report = json.loads(res.stdout)
    assert report["decision"] == "incomplete"
    assert any(c.get("group") == "catalog.qualification" and c.get("status") == "not_run" for c in report["checks"])


@pytest.mark.parametrize(
    "extra_args",
    [
        ("--refresh",),
        ("--federation-url", "https://data.example.org/federation/current.json"),
        ("--federation-url", ""),
        ("--refresh", "--federation-url", ""),
        ("--refresh", "--federation-url", "https://data.example.org/federation/current.json", "--fallback-profile", ""),
        ("--refresh", "--federation-url", "https://data.example.org/federation/current.json", "--allow-origin", ""),
        ("--refresh", "--federation-url", "https://data.example.org/federation/current.json", "--profile", "p.json"),
        ("--refresh", "--federation-url", "https://data.example.org/federation/current.json", "--profile", ""),
        ("--refresh", "--federation-url", "https://data.example.org/federation/current.json", "--peer-catalog", "a=d"),
        ("--refresh", "--profile", ""),
        ("--profile", "", "--peer-catalog", "a=d"),
        ("refresh", ""),
        ("", "--peer-catalog", "a=d"),
        ("refresh", "p.json", "--fallback-profile", "f.json"),
        ("refresh", "p.json", "--fallback-profile", ""),
        ("refresh", "p.json", "--allow-origin", "https://data.example.org"),
        ("p.json", "--profile", "p2.json", "--peer-catalog", "a=d"),
    ],
)
def test_federation_cli_usage_errors_return_64(tmp_path, extra_args):
    out = tmp_path / "out"
    res = invoke("federation", *extra_args, "--output", out)
    assert res.returncode == 64, res.stdout
    report = json.loads(res.stdout)
    assert report["decision"] == "error"
    assert report["operationalErrors"][0]["code"] == "CLI-USAGE"
    assert not out.exists()

