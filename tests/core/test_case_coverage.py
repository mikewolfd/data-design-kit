"""Additional executable scenarios drawn from the conformance case registry."""

from collections import Counter
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path

import pytest

from ddk.core import load_project
from ddk.documents import (
    ODCS_PINNED_GIT_BLOB,
    ODCS_RELEASE_DIGEST,
    ODCS_RELEASE_GIT_BLOB,
    ODCS_RELEASE_SCHEMA,
    ODCS_SCHEMA,
    PINNED_SCHEMA_DIGESTS,
    REPOSITORY,
    ResourceLimit,
    odcs_release_schema,
    read_json,
    reconstruct_odcs_pinned_bytes,
    reconstruct_odcs_release_bytes,
    schema_validator,
    validate_document,
    verify_upstream_artifacts,
)
from ddk.locks import lock_project
from ddk.results import CORE_GROUPS, ReportBuilder

from test_core import check, codes, commerce, edit

DATASET = "datasets/commerce.odcs.json"
JOB = "transforms/summarize.ddk.json"
JOBSPEC = "transforms/summarize.job.json"
POLICY = "policies/commerce.ddk.json"


def test_pinned_odcs_combined_operators_differ_from_release(commerce):
    edit(commerce / DATASET, lambda d: d["schema"][2]["quality"][0].update(mustBeLessOrEqualTo=0))
    doc = read_json(commerce / DATASET)
    release = read_json(REPOSITORY / "vendor/odcs/3.2.0-release/odcs-json-schema.json")
    assert not validate_document(doc.value, "dataset")
    assert not schema_validator(release.value).is_valid(doc.value)
    # Also verify the direct odcs_release_schema() helper produces the same validation outcome
    assert not schema_validator(odcs_release_schema().value).is_valid(doc.value)
    check(commerce, "passed")


def test_odcs_schema_reconstruction_and_provenance():
    # Exactly one full ODCS schema exists on disk
    json_schemas = sorted(p.relative_to(REPOSITORY).as_posix() for p in (REPOSITORY / "vendor/odcs").glob("**/*.json"))
    assert json_schemas == [ODCS_SCHEMA]
    assert not (REPOSITORY / ODCS_RELEASE_SCHEMA).exists()
    assert (REPOSITORY / "vendor/odcs/3.2.0-release/odcs-json-schema.patch").is_file()

    # Pinned schema verification
    pinned_bytes = (REPOSITORY / ODCS_SCHEMA).read_bytes()
    assert sha256(pinned_bytes).hexdigest() == PINNED_SCHEMA_DIGESTS[ODCS_SCHEMA]
    pinned_doc = read_json(REPOSITORY / ODCS_SCHEMA)
    assert pinned_doc.value["$defs"]["DataQualityOperators"]["anyOf"]
    assert "oneOf" not in pinned_doc.value["$defs"]["DataQualityOperators"]

    # Reconstructed release schema verification
    rel_doc = odcs_release_schema()
    assert rel_doc.sha256 == ODCS_RELEASE_DIGEST
    assert rel_doc.path == REPOSITORY / ODCS_RELEASE_SCHEMA
    assert rel_doc.value["$defs"]["DataQualityOperators"]["oneOf"]
    assert "anyOf" not in rel_doc.value["$defs"]["DataQualityOperators"]

    # Both schemas declare ODCS v3.2.0 compatibility
    for doc in (pinned_doc, rel_doc):
        assert doc.value["properties"]["apiVersion"]["default"] == "v3.2.0"

    # Transparent read_json reconstruction and max_bytes guard
    transparent_doc = read_json(REPOSITORY / ODCS_RELEASE_SCHEMA)
    assert transparent_doc.sha256 == ODCS_RELEASE_DIGEST
    assert transparent_doc.data == rel_doc.data
    with pytest.raises(ResourceLimit):
        read_json(REPOSITORY / ODCS_RELEASE_SCHEMA, max_bytes=1000)

    # Reverse reconstruction reproduces pinned bytes identically
    reversed_bytes = reconstruct_odcs_pinned_bytes(rel_doc.data)
    assert reversed_bytes == pinned_bytes

    # Upstream artifacts inventory passes for all entries
    repo_root = Path(__file__).resolve().parents[2]
    verified = verify_upstream_artifacts(repo_root if (repo_root / "docs/upstream-artifacts.json").is_file() else None)
    assert len(verified) == 12
    assert any(item["path"] == "vendor/odcs/3.2.0-release/odcs-json-schema.patch" and item["verified"] for item in verified)


def test_unknown_property_and_legacy_runtime_configuration_are_rejected(commerce):
    edit(commerce / JOB, lambda job: job.update(retryMagic=True))
    report = check(commerce, "failed")
    assert "DOC-UNKNOWN-PROPERTY" in codes(report)
    def legacy(job):
        job.pop("retryMagic")
        job["jobSpec"] = {"adapter": "runtime", "endpoint": "https://example.invalid"}
    edit(commerce / JOB, legacy)
    assert "DOC-SCHEMA" in codes(check(commerce, "failed"))


def test_unknown_policy_rule_sets_reason_required_applicable_and_declared_evidence(commerce):
    edit(commerce / POLICY, lambda p: p["rules"].append(
        {"id": "external", "check": "urn:test:unavailable-policy", "configuration": {}}
    ))
    report = check(commerce, "incomplete")
    target = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/external")
    assert target["status"] == "unknown" and target["reason"] and target["required"] and target["applicable"]
    assert target["evidence"] == "declared"
    assert "POLICY-RULE-UNKNOWN" in codes(report)


def test_unknown_rule_and_explicit_vocabulary_policy(commerce):
    edit(commerce / POLICY, lambda p: p["rules"].append(
        {"id": "external", "check": "urn:test:unavailable-policy", "configuration": {}}
    ))
    report = check(commerce, "incomplete")
    assert "POLICY-RULE-UNKNOWN" in codes(report)
    edit(commerce / POLICY, lambda p: p["rules"][-2].update(allowed=["active"]))
    report = check(commerce, "failed")
    assert "POLICY-VOCABULARY" in codes(report)


def test_explicit_quality_dependency_must_reference_a_real_field(commerce):
    check(commerce, "passed")
    edit(commerce / DATASET, lambda d: d["schema"][2]["quality"][0]["customProperties"][0].update(
        value=["nonexistent"]
    ))
    assert "POLICY-QUALITY-FIELD-MISSING" in codes(check(commerce, "failed"))


def test_invalid_prerequisite_blocks_dependents_and_keeps_independent_checks(commerce):
    (commerce / "datasets" / "customers.odcs.json").write_text('{"invalid":')
    edit(commerce / "project.ddk.json", lambda p: p["artifacts"]["customers"].update(path="datasets/customers.odcs.json"))
    report = check(commerce, "failed")
    assert "DOC-PREREQUISITE-INVALID" in codes(report)
    assert any(record["status"] == "not_run" and record["subject"] == "summarize/inputs/customers"
               for record in report["checks"])
    assert any(record["status"] == "passed" and record["subject"] == "commerce-policy/rule/revenue-grain"
               for record in report["checks"])


def test_real_path_documents_parsed_once_per_run(commerce, monkeypatch):
    from ddk import inventory

    read = inventory.read_json
    counts = Counter()
    def measure(path, **kwargs):
        counts[Path(path).resolve()] += 1
        return read(path, **kwargs)
    monkeypatch.setattr(inventory, "read_json", measure)
    check(commerce, "passed")
    assert counts[commerce / DATASET] == counts[commerce / "definitions/amount-cents.json"] == 1
    assert all(count == 1 for count in counts.values())


def test_development_tool_identity_distinguishes_equal_version_strings(commerce, monkeypatch):
    from ddk import locks

    identity = {"version": "0.1.0.dev1", "commit": "1" * 40, "distributionSha256": "a" * 64}
    monkeypatch.setattr(locks, "distribution_identity", lambda: dict(identity))
    _, first = lock_project(commerce / "project.ddk.json")
    identity.update(commit="2" * 40, distributionSha256="b" * 64)
    _, second = lock_project(commerce / "project.ddk.json")
    assert first["tools"]["ddk"]["version"] == second["tools"]["ddk"]["version"]
    assert first["tools"]["ddk"]["commit"] != second["tools"]["ddk"]["commit"]
    assert first["tools"]["ddk"]["distributionSha256"] != second["tools"]["ddk"]["distributionSha256"]
    report = check(commerce, "failed", locked=True, lock=first)
    assert "LOCK-INPUT-MISMATCH" in codes(report)


def test_optional_uri_extension_and_unsupported_ddk_version(commerce):
    edit(commerce / JOB, lambda j: j.update(extensions={"urn:test:annotation": {"mode": "optional"}}))
    check(commerce, "passed")
    inventory = load_project(commerce / "project.ddk.json")
    assert inventory.artifacts["summarize"].value["extensions"] == {"urn:test:annotation": {"mode": "optional"}}
    edit(commerce / JOB, lambda j: j.update(specVersion="7.0"))
    assert "DOC-VERSION-UNSUPPORTED" in codes(check(commerce, "failed"))


def test_catalog_recipe_with_explicit_result_grain_loads(commerce):
    def change(project):
        recipe = project["catalog"]["recipes"][0]
        recipe.pop("resultDataset")
        recipe["resultGrain"] = "One result row per day and region."
    edit(commerce / "project.ddk.json", change)
    assert check(commerce, "passed")["coverage"]["completedProfiles"] == ["core"]


def test_selected_import_leaves_other_consumer_namespace_uncovered(commerce):
    for name in ("included", "excluded"):
        project = {
            "specVersion": "0.1", "kind": "project", "version": "1.0.0", "id": f"urn:test:{name}",
            "requiredChecks": list(CORE_GROUPS), "artifacts": {
                "orders": {"kind": "dataset", "path": DATASET, "object": "orders"},
            },
        }
        (commerce / f"{name}.json").write_text(json.dumps(project))
    edit(commerce / "project.ddk.json", lambda p: p["imports"].update(
        included={"path": "included.json"}, excluded={"path": "excluded.json"},
    ))
    report = check(commerce, "passed", selection="included")
    assert set(report["scope"]["artifacts"]) == {"included/orders", "amount-cents"}
    assert "excluded/orders" in report["scope"]["excludedConsumers"]


def test_result_keeps_evidence_levels_and_missing_optional_capability(commerce):
    builder = ReportBuilder("urn:test:report", ["core.documents", "catalog.jobs", "execute.docspec-job"])
    builder.add("DDK-SYNTAX-001", "core.documents", "document", "passed")
    builder.add("DDK-CATALOG-012", "catalog.jobs", "declared job output", "passed", evidence="inferred")
    snapshot = commerce / "data" / "orders.csv"
    builder.add("DDK-ADAPTER-005", "execute.docspec-job", "saved plan evidence", "passed", evidence="executed",
                evidence_records=[{"kind": "dataset-snapshot", "path": str(snapshot),
                                   "sha256": sha256(snapshot.read_bytes()).hexdigest()}])
    builder.missing_capabilities.add("plan.docspec-sql")
    builder.add("DDK-ADAPTER-001", "plan.docspec-sql", "other engine", "not_run", required=False,
                reason="No second engine was selected.")
    report = builder.build()
    assert not validate_document(report)
    assert report["decision"] == "passed"
    assert {item["evidence"] for item in report["checks"]} == {"declared", "inferred", "executed"}
    assert report["coverage"]["missingCapabilities"] == ["plan.docspec-sql"]
    assert any(item.get("evidenceRecords", [{}])[0].get("path") == str(snapshot) for item in report["checks"])


def test_cli_uses_decision_exit_codes_and_one_json_object(commerce, capsys):
    from ddk.cli import main

    project = str(commerce / "project.ddk.json")
    def invoke(arguments, expected_exit, decision):
        assert main([*arguments, "--format", "json"]) == expected_exit
        captured = capsys.readouterr()
        report = json.loads(captured.out)
        assert not validate_document(report)
        assert report["decision"] == decision
        assert captured.err == ""
        return report
    invoke(["check", project], 0, "passed")
    invoke(["check", project, "--require", "execute.docspec-job"], 2, "incomplete")
    edit(commerce / JOB, lambda j: j["inputs"].update(orders="missing-orders"))
    assert "REF-ARTIFACT-MISSING" in codes(invoke(["check", project], 1, "failed"))
    (commerce / JOB).unlink()
    invoke(["check", project], 3, "error")
    invoke(["check"], 64, "error")


def test_cli_does_not_import_a_reader_entrypoint(commerce, monkeypatch, capsys):
    from ddk.cli import main

    marker = commerce / "imported"
    module = commerce / "ddk_reader_trap.py"
    module.write_text(f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
    monkeypatch.syspath_prepend(str(commerce))
    edit(commerce / JOB, lambda j: j.update(extensions={"urn:test:python-hook": {"entrypoint": "ddk_reader_trap:read"}}))
    assert main(["check", str(commerce / "project.ddk.json"), "--format", "json"]) == 0
    assert json.loads(capsys.readouterr().out)["decision"] == "passed"
    assert not marker.exists()
