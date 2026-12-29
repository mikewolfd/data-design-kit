"""Independent planted release-gate failures and retained evidence checks."""

from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import shutil
import tempfile
from xml.etree import ElementTree

import pytest

from ddk.conformance import (
    FIRST_RELEASE_PROFILES,
    PROFILES,
    _catalog,
    _pytest_outcomes,
    _selector_status,
    expected_catalog_check_ids,
    missing_catalog_check_ids,
    qualify_release,
    verify_reference_workflow,
)
from ddk.documents import REPOSITORY, json_dumps, read_json, schema_registry, validate_document
from ddk.results import CORE_GROUPS, exit_code

from test_core import codes

REGISTERED = {
    "cases": [
        {"id": "CASE-TEST-CORE", "profile": "core", "tests": ["test_qualified.py::test_core"]},
        {"id": "CASE-TEST-SAVED", "profile": "execute.docspec-job", "tests": ["test_qualified.py::test_saved"]},
        {"id": "CASE-TEST-PLAN", "profile": "plan.docspec-sql", "tests": ["test_qualified.py::test_plan"]},
    ],
}


def _retain(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return {"path": name, "sha256": sha256(data).hexdigest()}


@pytest.fixture
def release_evidence(tmp_path):
    measurement = {"name": "case wall time", "value": 42, "unit": "ms", "environment": "local independent fixture"}
    measure_file = _retain(tmp_path, "measurement.json", json.dumps(measurement).encode())
    files = [
        _retain(tmp_path, "test_qualified.py", b"# Independent synthetic runner cases: core, saved, fixture\n"),
        _retain(tmp_path, "tests/test_connected_workflow.py", b"# Independently authored fixture and boundary expectations\n"),
        _retain(tmp_path, "examples/commerce/tests/revenue.fixture.ddk.json", b'{"expected":{"rows":[{"amount":1900}]}}'),
    ]
    source = _retain(tmp_path, "source-manifest.json", json.dumps({"files": files}).encode())
    tools = {"ddk": {"version": "0.1.0"}, "python": {"version": "3.12.13"}}
    xml = ElementTree.Element("testsuite", tests="7", failures="0", skipped="0", errors="0")
    properties = ElementTree.SubElement(xml, "properties")
    ElementTree.SubElement(properties, "property", name="ddk.source.sha256", value=source["sha256"])
    ElementTree.SubElement(properties, "property", name="ddk.tools.sha256",
                           value=sha256(json_dumps(tools).encode()).hexdigest())
    for name in ("test_core", "test_saved", "test_plan"):
        ElementTree.SubElement(xml, "testcase", classname="test_qualified", name=name)
    for name in ("test_connected_staged_saved_plan_quality_catalog_reader", *(
        f"test_job_boundary_expectations_are_independent[{scenario}]" for scenario in ("empty", "integer", "wrong-join")
    )):
        ElementTree.SubElement(xml, "testcase", classname="tests.test_connected_workflow", name=name)
    observed = _retain(tmp_path, "junit.xml", ElementTree.tostring(xml))
    declaration = {
        "specVersion": "0.1", "classes": ["core checker"], "profiles": ["core"],
        "summaryClaims": [{"profile": "core", "status": "passed"}],
    }
    evidence = {
        "tools": tools,
        "requestedProfiles": ["core"],
        "profileTools": {"core": ["ddk", "python"]},
        "caseResults": [{"caseId": "CASE-TEST-CORE", "profile": "core", "kind": "executed",
                         "status": "passed", "runs": ["core-run"]}],
        "unresolved": [], "fixtureExpectations": [],
        "resources": [{**measurement, "evidence": measure_file}],
        "source": source,
        "testRuns": [{"id": "core-run", "runner": "pytest", "result": observed, "tools": list(tools), "sourceRoot": "."}],
    }
    return declaration, evidence


def _junit_status(root, evidence, name, tag):
    path = root / evidence["testRuns"][0]["result"]["path"]
    xml = ElementTree.fromstring(path.read_bytes())
    case = next(item for item in xml.findall("testcase") if item.get("name") == name)
    if tag:
        ElementTree.SubElement(case, tag)
    evidence["testRuns"][0]["result"] = _retain(root, path.name, ElementTree.tostring(xml))


def _runtime_expectations(root, evidence):
    source = root / "examples/commerce/tests/revenue.fixture.ddk.json"
    boundary = root / "tests/test_connected_workflow.py"
    evidence["fixtureExpectations"] = [{
        "id": identity, "origin": "independently-authored",
        "source": {"path": str(path), "sha256": sha256(path.read_bytes()).hexdigest()},
        "expected": {"path": str(path), "sha256": sha256(path.read_bytes()).hexdigest()},
    } for identity, path in (("commerce-revenue", source), ("commerce-boundary-expectations", boundary))]
    job_report = {"metadata": {"job": {"source": evidence["fixtureExpectations"][0]["source"]}}}
    evidence["referenceWorkflow"] = {"jobReport": _retain(root, "job-report.json", json.dumps(job_report).encode())}


def _check(claim, evidence, path, decision, diagnostic=None, **kwargs):
    result = qualify_release(claim, evidence, cases=REGISTERED, evidence_root=path, **kwargs)
    assert not validate_document(result)
    assert result["decision"] == decision
    assert exit_code(result) == {"passed": 0, "failed": 1, "incomplete": 2}[decision]
    if diagnostic is not None:
        assert diagnostic in codes(result)
    return result


def test_exact_retained_case_evidence_qualifies_only_requested_profile(release_evidence, tmp_path):
    claim, evidence = release_evidence
    result = _check(claim, evidence, tmp_path, "passed")
    assert result["coverage"]["completedProfiles"] == ["core"]
    (tmp_path / "junit.xml").write_text("changed result")
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")


def test_definitions_only_profiles_are_known_profiles():
    assert "catalog.definitions" in PROFILES
    assert "catalog.definitions-only" in PROFILES



def test_core_only_claim_rejects_transformation_success_in_summary(release_evidence, tmp_path):
    claim, evidence = release_evidence
    claim["summary"] = "All transformation tests passed."
    claim["summaryClaims"].append({"profile": "execute.docspec-job", "status": "passed"})
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-CLAIM")


def test_schema_that_allows_missing_output_blocks_qualification(release_evidence, tmp_path):
    claim, evidence = release_evidence
    altered = deepcopy(schema_registry()[1]["job"])
    altered["required"].remove("outputs")
    _check(claim, evidence, tmp_path, "failed", "DOC-SPECIFICATION-CONFLICT", job_schema=altered)


def test_release_rejects_reassigning_a_diagnostic_code(release_evidence, tmp_path):
    claim, evidence = release_evidence
    baseline = {"DOC-DUPLICATE-KEY": "duplicate-json-object-member"}
    evidence["diagnostics"] = [{"code": "DOC-DUPLICATE-KEY", "meaning": "invalid-utf8-input"}]
    _check(claim, evidence, tmp_path, "failed", "DOC-DIAGNOSTIC-CONFLICT", previous_diagnostics=baseline)


def test_fixture_expectation_derived_from_transformation_fails_release_gate(release_evidence, tmp_path):
    claim, evidence = release_evidence
    result = _retain(tmp_path, "result.json", b"[9, 12, 15]")
    source = _retain(tmp_path, "calculation.sql", b"select count(*) from generated_rows")
    evidence["fixtureExpectations"] = [
        {"id": "fixture-generated-expected", "origin": "implementation-under-test", "expected": result, "source": source}
    ]
    _check(claim, evidence, tmp_path, "failed", "DOC-EXPECTATION-PROVENANCE")


def test_documentation_shape_check_does_not_count_as_executed_case(release_evidence, tmp_path):
    claim, evidence = release_evidence
    evidence["caseResults"][0]["kind"] = "documentation"
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")


def test_readme_substitution_and_invented_tool_tuple_cannot_qualify(release_evidence, tmp_path):
    claim, evidence = release_evidence
    evidence["tools"]["ddk"]["version"] = "99.0.0"
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")
    evidence["testRuns"][0]["result"] = _retain(tmp_path, "README.md", b"All core tests passed.")
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")


def test_unrelated_passing_junit_case_does_not_cover_maintained_case(release_evidence, tmp_path):
    claim, evidence = release_evidence
    path = tmp_path / "junit.xml"
    updated = path.read_bytes().replace(b'name="test_core"', b'name="test_unrelated"')
    evidence["testRuns"][0]["result"] = _retain(tmp_path, path.name, updated)
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")


def test_release_bundle_requires_versions_unresolved_inventory_and_fixture_provenance(release_evidence, tmp_path):
    claim, evidence = release_evidence
    for key in ("tools", "unresolved", "fixtureExpectations"):
        evidence.pop(key)
    result = _check(claim, evidence, tmp_path, "failed", "DOC-RELEASE-EVIDENCE-MISSING")
    reason, = (item["message"] for check in result["checks"] for item in check["diagnostics"])
    assert all(key in reason for key in ("tools", "unresolved", "fixtureExpectations"))


def test_first_release_requires_observed_saved_substrait_execution(release_evidence, tmp_path):
    claim, evidence = release_evidence
    claim["firstProductRelease"] = True
    claim["profiles"] = sorted(FIRST_RELEASE_PROFILES)
    evidence["requestedProfiles"] = claim["profiles"]
    evidence["profileTools"] = {profile: ["ddk", "python"] for profile in claim["profiles"]}
    _runtime_expectations(tmp_path, evidence)
    evidence["caseResults"].extend([
        {**evidence["caseResults"][0], "caseId": "CASE-TEST-SAVED", "profile": "execute.docspec-job"},
        {**evidence["caseResults"][0], "caseId": "CASE-TEST-PLAN", "profile": "plan.docspec-sql"},
    ])
    report = _check(claim, evidence, tmp_path, "incomplete", "ADAPTER-CAPABILITY-MISSING")
    check = next(check for check in report["checks"] if check["subject"] == "execute.docspec-job")
    assert check["status"] == "not_run"
    assert "saved Substrait bytes" in check["reason"]


def test_disconnected_catalog_and_job_reports_do_not_qualify_workflow(tmp_path):
    job_report = _retain(tmp_path, "job.json", json.dumps({"decision": "passed"}).encode())
    catalog_report = _retain(tmp_path, "catalog-report.json", json.dumps({"decision": "passed"}).encode())
    report = verify_reference_workflow({"jobReport": job_report, "catalogReport": catalog_report},
                                       evidence_root=tmp_path)
    assert report["decision"] == "incomplete" and exit_code(report) == 2
    assert "TEST-WORKFLOW-INCOMPLETE" in codes(report)


def test_expectations_bind_to_executed_fixture_and_inventoried_test_sources(release_evidence, tmp_path):
    claim, evidence = release_evidence
    _runtime_expectations(tmp_path, evidence)
    result = _check(claim, evidence, tmp_path, "passed")
    assert {item["id"] for item in result["metadata"]["expectationBindings"]} == {
        "commerce-revenue", "commerce-boundary-expectations",
    }


@pytest.mark.parametrize("replace", ["source", "expected"])
def test_unrelated_admitted_expectation_cannot_replace_executed_bytes(release_evidence, tmp_path, replace):
    claim, evidence = release_evidence
    _runtime_expectations(tmp_path, evidence)
    evidence["fixtureExpectations"][0][replace] = _retain(tmp_path, "unrelated.json", b"[1900]")
    _check(claim, evidence, tmp_path, "failed", "DOC-EXPECTATION-PROVENANCE")


def test_executed_fixture_source_must_match_expectation_reference(release_evidence, tmp_path):
    claim, evidence = release_evidence
    _runtime_expectations(tmp_path, evidence)
    job_report = {"metadata": {"job": {"source": evidence["fixtureExpectations"][1]["source"]}}}
    evidence["referenceWorkflow"]["jobReport"] = _retain(root := tmp_path, "job-report.json", json.dumps(job_report).encode())
    _check(claim, evidence, tmp_path, "failed", "DOC-EXPECTATION-PROVENANCE")


def test_changed_expectation_source_cannot_reuse_old_runner_identity(release_evidence, tmp_path):
    claim, evidence = release_evidence
    _runtime_expectations(tmp_path, evidence)
    changed = _retain(tmp_path, "tests/test_connected_workflow.py", b"# Changed expected business values\n")
    evidence["fixtureExpectations"][1].update(source=changed, expected=changed)
    _check(claim, evidence, tmp_path, "failed", "DOC-EXPECTATION-PROVENANCE")


def test_changed_test_source_cannot_reuse_retained_passing_nodes(release_evidence, tmp_path):
    claim, evidence = release_evidence
    (tmp_path / "test_qualified.py").write_text("# Assertions removed after the source capture\n")
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")


@pytest.mark.parametrize(("status", "tag", "decision"), [
    ("failed", "failure", "failed"), ("unknown", None, "incomplete"), ("not_run", "skipped", "incomplete"),
])
def test_release_retains_required_case_outcomes(release_evidence, tmp_path, status, tag, decision):
    claim, evidence = release_evidence
    evidence["caseResults"][0].update(status=status, reason="Recorded native or runner outcome")
    _junit_status(tmp_path, evidence, "test_core", tag)
    report = _check(claim, evidence, tmp_path, decision)
    case = next(item for item in report["checks"] if item["subject"] == "core/CASE-TEST-CORE")
    assert case["status"] == status and case["required"]
    if status in {"unknown", "not_run"}:
        assert case["reason"] == "Recorded native or runner outcome"


def test_optional_failed_case_stays_visible_without_gating_core(release_evidence, tmp_path):
    claim, evidence = release_evidence
    evidence["requestedProfiles"].append("execute.docspec-job")
    evidence["profileTools"]["execute.docspec-job"] = ["ddk", "python"]
    evidence["caseResults"].append({"caseId": "CASE-TEST-SAVED", "profile": "execute.docspec-job", "kind": "executed",
                                    "status": "failed", "runs": ["core-run"]})
    _junit_status(tmp_path, evidence, "test_saved", "failure")
    report = _check(claim, evidence, tmp_path, "passed")
    case = next(item for item in report["checks"] if item["subject"] == "execute.docspec-job/CASE-TEST-SAVED")
    assert case["status"] == "failed" and not case["required"]


def test_reported_uncertainty_cannot_hide_an_observed_runner_failure(release_evidence, tmp_path):
    claim, evidence = release_evidence
    evidence["caseResults"][0].update(status="unknown", reason="Caller did not classify its result")
    _junit_status(tmp_path, evidence, "test_core", "error")
    report = _check(claim, evidence, tmp_path, "failed")
    assert any(item["subject"] == "core/CASE-TEST-CORE" and item["status"] == "failed" for item in report["checks"])


def test_skipped_parameter_is_not_a_passing_expectation_test(release_evidence, tmp_path):
    claim, evidence = release_evidence
    _runtime_expectations(tmp_path, evidence)
    _junit_status(tmp_path, evidence, "test_job_boundary_expectations_are_independent[wrong-join]", "skipped")
    _check(claim, evidence, tmp_path, "failed", "DOC-EXPECTATION-PROVENANCE")


@pytest.mark.parametrize(("tag", "status"), [(None, "passed"), ("failure", "failed"), ("error", "failed"), ("skipped", "not_run")])
def test_retained_junit_keeps_observed_classification(release_evidence, tmp_path, tag, status):
    _, evidence = release_evidence
    _junit_status(tmp_path, evidence, "test_core", tag)
    digest = sha256(json_dumps(evidence["tools"]).encode()).hexdigest()
    outcomes = _pytest_outcomes(evidence["testRuns"][0]["result"], tmp_path, evidence["source"]["sha256"], digest)
    assert outcomes[("test_qualified", "test_core")] == status
    assert _selector_status("test_qualified.py::test_core", outcomes) == status


def test_missing_runner_source_root_cannot_qualify(release_evidence, tmp_path):
    claim, evidence = release_evidence
    evidence["testRuns"][0].pop("sourceRoot")
    _check(claim, evidence, tmp_path, "failed", "DOC-CONFORMANCE-EVIDENCE")


def test_not_run_case_needs_no_invented_execution(release_evidence, tmp_path):
    claim, evidence = release_evidence
    evidence["caseResults"][0].update(status="not_run", reason="No supported native request was submitted")
    evidence["caseResults"][0].pop("runs")
    report = _check(claim, evidence, tmp_path, "incomplete")
    check = next(item for item in report["checks"] if item["subject"] == "core/CASE-TEST-CORE")
    assert check["status"] == "not_run" and check["evidence"] == "declared"


def test_relocated_release_preserves_case_and_expectation_source_bindings(release_evidence, tmp_path):
    claim, evidence = release_evidence
    _runtime_expectations(tmp_path, evidence)
    evidence["testRuns"][0]["sourceRoot"] = str(tmp_path)
    with tempfile.TemporaryDirectory(prefix="relocated-release-", dir=tmp_path.parent) as directory:
        moved = Path(directory)
        shutil.copytree(tmp_path, moved, dirs_exist_ok=True)
        shutil.rmtree(tmp_path)
        result = _check(claim, evidence, moved, "passed", captured_root=tmp_path)
        assert len(result["metadata"]["expectationBindings"]) == 2


def test_graph_and_rml_profiles_qualify_independently_of_base_catalog(release_evidence, tmp_path):
    from ddk.conformance import PROFILES
    from ddk.documents import REPOSITORY, read_json

    assert {"catalog.graph", "catalog.rml"} <= PROFILES
    registry = read_json(REPOSITORY / "conformance" / "cases.json").value
    by_id = {case["id"]: case["profile"] for case in registry["cases"]}
    graph_cases = {cid for cid in by_id if cid.startswith("CASE-CATALOG-013-")}
    rml_cases = {cid for cid in by_id if cid.startswith("CASE-CATALOG-014-")}
    assert graph_cases and all(by_id[cid] == "catalog.graph" for cid in graph_cases)
    assert rml_cases and all(by_id[cid] == "catalog.rml" for cid in rml_cases)

    # Qualify catalog.graph and catalog.rml explicitly while verify base `catalog` does not require them.
    custom_cases = {
        "cases": [
            *REGISTERED["cases"],
            {"id": "CASE-TEST-CATALOG", "profile": "catalog", "tests": ["test_qualified.py::test_core"]},
            {"id": "CASE-TEST-GRAPH", "profile": "catalog.graph", "tests": ["test_qualified.py::test_saved"]},
            {"id": "CASE-TEST-RML", "profile": "catalog.rml", "tests": ["test_qualified.py::test_plan"]},
        ],
    }
    claim, evidence = release_evidence
    claim["profiles"] = ["core", "catalog"]
    claim["summaryClaims"] = [{"profile": "core", "status": "passed"}, {"profile": "catalog", "status": "passed"}]
    evidence["requestedProfiles"] = ["core", "catalog"]
    evidence["profileTools"].update({"catalog": ["ddk", "python"]})
    evidence["caseResults"].append({"caseId": "CASE-TEST-CATALOG", "profile": "catalog", "kind": "executed",
                                    "status": "passed", "runs": ["core-run"]})
    # Even without CASE-TEST-GRAPH or CASE-TEST-RML results, base `catalog` qualifies cleanly.
    base_result = qualify_release(claim, evidence, cases=custom_cases, evidence_root=tmp_path)
    assert base_result["decision"] == "passed"
    assert base_result["coverage"]["completedProfiles"] == ["catalog", "core"]

    # Claiming catalog.graph and catalog.rml succeeds when their cases pass.
    claim["profiles"] = ["core", "catalog", "catalog.graph", "catalog.rml"]
    claim["summaryClaims"].extend([
        {"profile": "catalog.graph", "status": "passed"},
        {"profile": "catalog.rml", "status": "passed"},
    ])
    evidence["requestedProfiles"] = list(claim["profiles"])
    evidence["profileTools"].update({"catalog.graph": ["ddk", "python"], "catalog.rml": ["ddk", "python"]})
    evidence["caseResults"].extend([
        {"caseId": "CASE-TEST-GRAPH", "profile": "catalog.graph", "kind": "executed",
         "status": "passed", "runs": ["core-run"]},
        {"caseId": "CASE-TEST-RML", "profile": "catalog.rml", "kind": "executed",
         "status": "passed", "runs": ["core-run"]},
    ])
    full_result = qualify_release(claim, evidence, cases=custom_cases, evidence_root=tmp_path)
    assert full_result["decision"] == "passed"
    assert set(full_result["coverage"]["completedProfiles"]) == {"core", "catalog", "catalog.graph", "catalog.rml"}


def test_federation_and_cross_product_requirements_and_cases_stay_traceable():
    from ddk.conformance import _catalog
    from ddk.documents import REPOSITORY, read_json

    reqs = {row["id"]: row for row in read_json(REPOSITORY / "conformance" / "requirements.json").value}
    assert reqs["DDK-POLICY-008"]["owner"] == "WP-05"
    assert reqs["DDK-CATALOG-015"]["owner"] == "WP-13"

    packages = {
        pkg["id"]: set(pkg["requirements"])
        for pkg in read_json(REPOSITORY / "implementation" / "work-packages.json").value["workPackages"]
    }
    assert "DDK-POLICY-008" in packages["WP-05"]
    assert "DDK-CATALOG-015" in packages["WP-13"]

    merged = _catalog(None)
    expected_cases = (
        "CASE-POLICY-008-DECAYING-PROSE",
        "CASE-POLICY-008-EXCEPTIONS",
        "CASE-CATALOG-004-KEY-FORMAT-CONFLICT",
        "CASE-CATALOG-004-CONCEPT-IRI-TEMPLATE",
        "CASE-CATALOG-004-JOIN-METRICS-RANGE",
        "CASE-CATALOG-005-REPRESENTATION-SHARDS",
        "CASE-CATALOG-007-PUBLIC-NO-LOCAL-LEAK",
        "CASE-CATALOG-008-TEMPORAL-AND-BYTESIZE",
        "CASE-CATALOG-010-PEER-IMPACT",
        "CASE-CATALOG-013-CROSS-STACK-LINKSETS",
        "CASE-CATALOG-014-CROSS-STACK-AND-OBJECT-ARRAY-RML",
        "CASE-CATALOG-015-FEDERATION",
        "CASE-CATALOG-015-IMPORT-UNBOUND",
        "CASE-CATALOG-015-IMPORT-MISMATCH",
        "CASE-CATALOG-015-CROSS-SCOPE",
        "CASE-CATALOG-015-PEER-FIELD-WITHHELD",
        "CASE-CATALOG-015-PEER-AUDIENCE",
        "CASE-CATALOG-015-PAIRED-REWRITE",
    )
    for case_id in expected_cases:
        assert case_id in merged, case_id
        assert merged[case_id].get("tests"), f"{case_id} must bind maintained test selectors"


def test_greenfield_conformance_surface_reduction_and_zero_unexercised(capsys):
    from ddk.cli import main

    retired_profiles = {
        "files.frictionless",
        "ingest.dlt",
        "plan.datafusion",
        "plan.substrait-validator",
        "test.fixtures",
        "test.portability",
    }
    expected_first_release = {
        "core",
        "impact",
        "catalog",
        "catalog.dcat",
        "catalog.graph",
        "catalog.rml",
        "lineage.openlineage",
        "odcs-cli",
        "plan.docspec-sql",
        "execute.docspec-job",
    }
    assert FIRST_RELEASE_PROFILES == expected_first_release
    assert PROFILES.isdisjoint(retired_profiles)
    assert len(PROFILES) == 15
    assert CORE_GROUPS == ("core.documents", "core.references", "core.datasets", "core.policies")

    active_schemas = sorted(p.name for p in (REPOSITORY / "schemas/0.1").glob("*.schema.json"))
    archived_schemas = sorted(p.name for p in (REPOSITORY / "conformance/archive/schemas/0.1").glob("*.schema.json"))
    assert len(active_schemas) == 8
    assert archived_schemas == ["bindings.schema.json", "bundle.schema.json", "component.schema.json", "design.schema.json", "fixture.schema.json"]
    assert set(active_schemas).isdisjoint(archived_schemas)

    active_reqs = read_json(REPOSITORY / "conformance/requirements.json").value
    archived_reqs = read_json(REPOSITORY / "conformance/archive/requirements.json").value
    active_req_ids = {r["id"] for r in active_reqs}
    archived_req_ids = {r["id"] for r in archived_reqs}
    assert len(active_reqs) == 85 and len(archived_reqs) == 22
    assert active_req_ids.isdisjoint(archived_req_ids)

    active_cases = read_json(REPOSITORY / "conformance/cases.json").value["cases"]
    archived_cases = read_json(REPOSITORY / "conformance/archive/cases.json").value["cases"]
    assert len(active_cases) == 339 and len(archived_cases) == 27
    merged = _catalog(None)
    assert {"CASE-CATALOG-004-INLINE-CONCEPT", "CASE-CATALOG-005-EXACT-ARROW"} <= merged.keys()
    for case in active_cases:
        assert case["profile"] in (PROFILES | {"integration", "product-release"})
        assert set(case["requirements"]) <= active_req_ids
        assert merged[case["id"]].get("tests"), case["id"]

    for ev_name in ("core-evidence.json", "runtime-evidence.json", "integration-evidence.json"):
        rows = read_json(REPOSITORY / "conformance" / ev_name).value["cases"]
        assert rows and all(row.get("coverage") == "exercised" for row in rows), ev_name

    caps = read_json(REPOSITORY / "conformance/adapter-capabilities.json").value["adapters"]
    archived_caps = read_json(REPOSITORY / "conformance/archive/adapter-capabilities.json").value["adapters"]
    assert len(caps) == 4
    assert all(set(a["profiles"]).isdisjoint(retired_profiles) for a in caps)
    assert any(a["id"] == "urn:ddk:adapter:local-intake" for a in archived_caps)

    wp = read_json(REPOSITORY / "implementation/work-packages.json").value
    assert set(wp["firstRelease"]["requiredProfiles"]) == expected_first_release
    assert wp["qualification"]["version"] == "0.1.0-dev.2"
    assert wp["historicalQualifications"][0]["version"] == "0.1.0-dev.1"

    for dropped in ("build", "test", "lock", "files", "stage", "quality"):
        assert main([dropped, "--format", "json"]) == 64
        out = json.loads(capsys.readouterr().out)
        assert out["operationalErrors"][0]["code"] == "CLI-USAGE"


def test_expected_catalog_check_ids_covers_artifacts_relationships_and_imports():
    project = {
        "artifacts": {"votes": {}, "counties": {}},
        "catalog": {
            "relationships": [{"id": "by-county"}],
            "imports": {"peer": {"id": "urn:example:peer:catalog"}},
        },
    }
    assert expected_catalog_check_ids(project) == {
        "core.documents/DDK-SYNTAX-002/votes",
        "core.documents/DDK-SYNTAX-002/counties",
        "catalog.relationships/DDK-CATALOG-004/by-county",
        "catalog.imports/DDK-CATALOG-015/import/peer",
    }

    assert expected_catalog_check_ids({"artifacts": {"votes": {}}}) == {
        "core.documents/DDK-SYNTAX-002/votes",
    }
    assert expected_catalog_check_ids({"artifacts": {"votes": {}}, "catalog": None}) == {
        "core.documents/DDK-SYNTAX-002/votes",
    }
    assert expected_catalog_check_ids({"artifacts": {"votes": {}}, "catalog": {}}) == {
        "core.documents/DDK-SYNTAX-002/votes",
    }
    assert expected_catalog_check_ids(
        {"artifacts": {"votes": {}}, "catalog": {"relationships": [], "imports": {}}}
    ) == {"core.documents/DDK-SYNTAX-002/votes"}
    assert expected_catalog_check_ids(
        {"artifacts": {"votes": {}}, "catalog": {"relationships": None, "imports": None}}
    ) == {"core.documents/DDK-SYNTAX-002/votes"}
    assert expected_catalog_check_ids({"artifacts": {}, "catalog": {"relationships": [{"id": "r1"}]}}) == {
        "catalog.relationships/DDK-CATALOG-004/r1",
    }
    assert expected_catalog_check_ids({"artifacts": {}}) == set()

    for bad_project, exc in (
        ([], TypeError),
        ({}, TypeError),
        ({"artifacts": []}, TypeError),
        ({"artifacts": {"": {}}}, ValueError),
        ({"artifacts": {}, "catalog": []}, TypeError),
        ({"artifacts": {}, "catalog": {"relationships": "by-county"}}, TypeError),
        ({"artifacts": {}, "catalog": {"relationships": bytearray()}}, TypeError),
        ({"artifacts": {}, "catalog": {"relationships": memoryview(b"")}}, TypeError),
        ({"artifacts": {}, "catalog": {"relationships": {}}}, TypeError),
        ({"artifacts": {}, "catalog": {"relationships": ["by-county"]}}, TypeError),
        ({"artifacts": {}, "catalog": {"relationships": [{}]}}, ValueError),
        ({"artifacts": {}, "catalog": {"relationships": [{"id": ""}]}}, ValueError),
        ({"artifacts": {}, "catalog": {"relationships": [{"id": 123}]}}, ValueError),
        ({"artifacts": {}, "catalog": {"imports": ["peer"]}}, TypeError),
        ({"artifacts": {}, "catalog": {"imports": {"": {}}}}, ValueError),
    ):
        with pytest.raises(exc):
            expected_catalog_check_ids(bad_project)


def test_missing_catalog_check_ids_catches_duplicates_and_non_passed_statuses():
    project = {
        "artifacts": {"votes": {}},
        "catalog": {
            "relationships": [{"id": "by-county"}],
            "imports": {"peer": {"id": "urn:example:peer:catalog"}},
        },
    }
    artifact = {"id": "core.documents/DDK-SYNTAX-002/votes", "status": "passed"}
    relationship = {"id": "catalog.relationships/DDK-CATALOG-004/by-county", "status": "passed"}
    peer_import = {"id": "catalog.imports/DDK-CATALOG-015/import/peer", "status": "passed"}
    extra = {"id": "catalog.assembly/DDK-CATALOG-007/scope", "status": "passed"}
    all_checks = [artifact, relationship, peer_import]

    assert missing_catalog_check_ids(project, all_checks) == set()
    assert missing_catalog_check_ids(project, (c for c in all_checks)) == set()
    assert missing_catalog_check_ids(project, {"checks": [*all_checks, extra]}) == set()

    for missing, substitute in (
        (artifact, relationship),
        (relationship, peer_import),
        (peer_import, artifact),
    ):
        others = [c for c in all_checks if c is not missing]
        duplicated = [*others, substitute]
        assert len(duplicated) == len(all_checks)
        assert missing_catalog_check_ids(project, duplicated) == {missing["id"]}
        assert missing_catalog_check_ids(project, {"checks": duplicated}) == {missing["id"]}

        for status in ("failed", "unknown", "not_run", "skipped", "error", None, True):
            non_passed = {**missing, "status": status}
            assert missing_catalog_check_ids(project, [*others, non_passed]) == {missing["id"]}

        # A conflicting non-passed entry must not be masked by a passed duplicate in either order.
        assert missing_catalog_check_ids(
            project, [*all_checks, {**missing, "status": "failed"}]
        ) == {missing["id"]}
        assert missing_catalog_check_ids(
            project, [{**missing, "status": "failed"}, *all_checks]
        ) == {missing["id"]}
        assert missing_catalog_check_ids(
            project, [*others, {"id": 123, "status": "passed"}, {"id": "", "status": "passed"}]
        ) == {missing["id"]}

    for bad_input in (
        {},
        {"checks": "not-a-list"},
        {"checks": bytearray()},
        {"checks": memoryview(b"")},
        {"checks": {}},
        {"checks": [None]},
        "not-checks",
        bytearray(),
        memoryview(b""),
        {"id": artifact["id"], "status": "passed"},
    ):
        with pytest.raises(TypeError):
            missing_catalog_check_ids(project, bad_input)


def test_missing_catalog_check_ids_against_real_cli_and_catalog_outputs(tmp_path, capsys):
    from ddk.catalog import assemble_catalog
    from ddk.catalog_output import public_report
    from ddk.cli import main

    # 1. Real `ddk check` output on a project without catalog relationships.
    check_dir = tmp_path / "check-proj"
    shutil.copytree(REPOSITORY / "examples/nested", check_dir)
    check_project_path = check_dir / "project.ddk.json"
    check_project = json.loads(check_project_path.read_text(encoding="utf-8"))
    check_project["requiredChecks"] = list(CORE_GROUPS)
    check_project.pop("catalog", None)
    check_project_path.write_text(json.dumps(check_project), encoding="utf-8")

    assert main(["check", str(check_project_path), "--format", "json"]) == 0
    check_report = json.loads(capsys.readouterr().out)
    assert check_report["decision"] == "passed"
    assert missing_catalog_check_ids(check_project, check_report) == set()
    art_id = "core.documents/DDK-SYNTAX-002/register"
    other_art = next(c for c in check_report["checks"] if c["id"] == "core.documents/DDK-SYNTAX-002/register-product")
    dup_checks = [other_art if c["id"] == art_id else c for c in check_report["checks"]]
    assert len(dup_checks) == len(check_report["checks"])
    assert missing_catalog_check_ids(check_project, dup_checks) == {art_id}
    failed_checks = [{**c, "status": "failed"} if c["id"] == art_id else c for c in check_report["checks"]]
    assert missing_catalog_check_ids(check_project, {"checks": failed_checks}) == {art_id}

    # 2. Real `ddk catalog` output on examples/nested (artifacts + relationships).
    nested_path = REPOSITORY / "examples/nested/project.ddk.json"
    nested_project = json.loads(nested_path.read_text(encoding="utf-8"))
    cat_out = tmp_path / "nested-cat"
    assert main(["catalog", str(nested_path), "--output", str(cat_out), "--format", "json"]) == 0
    cat_report = json.loads(capsys.readouterr().out)
    assert cat_report["decision"] == "passed"
    assert missing_catalog_check_ids(nested_project, cat_report) == set()
    assert missing_catalog_check_ids(nested_project, cat_report["checks"]) == set()

    rel_id = f"catalog.relationships/DDK-CATALOG-004/{nested_project['catalog']['relationships'][0]['id']}"
    art_check = next(c for c in cat_report["checks"] if c["id"] == art_id)
    rel_check = next(c for c in cat_report["checks"] if c["id"] == rel_id)
    dup_missing_rel = [art_check if c["id"] == rel_id else c for c in cat_report["checks"]]
    assert len(dup_missing_rel) == len(cat_report["checks"])
    assert missing_catalog_check_ids(nested_project, dup_missing_rel) == {rel_id}
    dup_missing_art = [rel_check if c["id"] == art_id else c for c in cat_report["checks"]]
    assert len(dup_missing_art) == len(cat_report["checks"])
    assert missing_catalog_check_ids(nested_project, dup_missing_art) == {art_id}
    failed_rel = [{**c, "status": "failed"} if c["id"] == rel_id else c for c in cat_report["checks"]]
    assert missing_catalog_check_ids(nested_project, {"checks": failed_rel}) == {rel_id}

    # Redacted public reports rewrite check IDs to catalog-check-N.
    redacted = public_report(cat_report)
    assert missing_catalog_check_ids(nested_project, redacted) == expected_catalog_check_ids(nested_project)

    # 3. Real `assemble_catalog` with catalog.imports expects DDK-CATALOG-015/import/<alias>.
    consumer_dir = tmp_path / "consumer"
    shutil.copytree(REPOSITORY / "examples/nested", consumer_dir)
    consumer_path = consumer_dir / "project.ddk.json"
    consumer_project = json.loads(consumer_path.read_text(encoding="utf-8"))
    peer_lock_sha = sha256((cat_out / "catalog.lock.json").read_bytes()).hexdigest()
    consumer_project["id"] = "urn:example:consumer:project"
    consumer_project["catalog"]["id"] = "urn:example:consumer:catalog"
    consumer_project["catalog"]["imports"] = {
        "register-peer": {
            "id": nested_project["catalog"]["id"],
            "audience": "local",
            "lockSha256": peer_lock_sha,
        }
    }
    consumer_path.write_text(json.dumps(consumer_project), encoding="utf-8")

    unbound_res = assemble_catalog(consumer_path)
    assert unbound_res.local_report["decision"] == "incomplete"
    assert missing_catalog_check_ids(consumer_project, unbound_res.local_report) == {
        "catalog.imports/DDK-CATALOG-015/import/register-peer"
    }

    bound_res = assemble_catalog(consumer_path, peer_catalogs={"register-peer": cat_out})
    assert bound_res.local_report["decision"] == "passed"
    assert missing_catalog_check_ids(consumer_project, bound_res.local_report) == set()
    imp_id = "catalog.imports/DDK-CATALOG-015/import/register-peer"
    bound_checks = bound_res.local_report["checks"]
    bound_art = next(c for c in bound_checks if c["id"] == art_id)
    dup_missing_imp = [bound_art if c["id"] == imp_id else c for c in bound_checks]
    assert len(dup_missing_imp) == len(bound_checks)
    assert missing_catalog_check_ids(consumer_project, dup_missing_imp) == {imp_id}
    failed_imp = [{**c, "status": "failed"} if c["id"] == imp_id else c for c in bound_checks]
    assert missing_catalog_check_ids(consumer_project, {"checks": failed_imp}) == {imp_id}


