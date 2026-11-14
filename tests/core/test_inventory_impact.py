"""Independent shared-definition, lock and impact scenarios."""

import shutil
from hashlib import sha256

import pytest

from ddk.core import load_project
from ddk.documents import validate_document
from ddk.impact import impact_projects
from ddk.locks import lock_project

from test_core import check, codes, commerce, edit, selected_development_identity

PROJECT = "project.ddk.json"
DATASET = "datasets/commerce.odcs.json"
JOB = "transforms/summarize.ddk.json"
DEFINITION = "definitions/amount-cents.json"


def _inherit_definition(path, reference, field=None):
    def change(document):
        prop = document["schema"][0]["properties"][0]
        for inline in ("businessName", "description"):  # inline values would win over the inherited ones under test
            prop.pop(inline, None)
        prop["authoritativeDefinitions"] = [{"type": "definition", "url": reference}]
        if field:
            prop.update(field)
    edit(path / DATASET, change)


def test_inheritance_merges_keys_and_respects_explicit_legacy_enum(commerce):
    definition = commerce / "definitions" / "base-code.json"
    definition.write_text('{"logicalType":"string","logicalTypeOptions":{"pattern":"^A","maxLength":20},"enum":[{"value":"A01"}]}')
    _inherit_definition(commerce, "../definitions/base-code.json", {
        "logicalTypeOptions": {"maxLength": 8},
        "customProperties": [{"property": "enum", "value": ["A02"]}],
    })
    inventory = load_project(commerce / PROJECT)
    orders = inventory.artifacts["orders"]
    original = orders.selected["properties"][0]
    resolved = orders.effective["properties"][0]
    assert original["logicalTypeOptions"] == {"maxLength": 8}
    assert resolved["logicalTypeOptions"] == {"pattern": "^A", "maxLength": 8}
    assert resolved["customProperties"] == [{"property": "enum", "value": ["A02"]}]
    assert "enum" not in resolved
    pattern = orders.provenance[("properties", 0, "logicalTypeOptions", "pattern")]
    maximum = orders.provenance[("properties", 0, "logicalTypeOptions", "maxLength")]
    assert pattern["source"]["path"].endswith("definitions/base-code.json")
    assert maximum["source"]["pointer"] == "/schema/0/properties/0/logicalTypeOptions/maxLength"
    assert maximum["overrides"]["path"].endswith("definitions/base-code.json")
    with pytest.raises(TypeError):
        orders.effective["properties"][0]["logicalTypeOptions"]["maxLength"] = 99


def test_named_fragment_matches_stable_id_before_name(commerce):
    target = commerce / "datasets" / "dictionary.json"
    target.write_text('''{
      "apiVersion":"v3.2.0", "kind":"DataContract", "id":"urn:test:dictionary",
      "version":"1.0.0", "status":"active", "schema":[
        {"id":"expected-object","name":"codes","properties":[
          {"id":"expected-field","name":"code","logicalType":"string","description":"From stable IDs"}]},
        {"id":"other","name":"expected-object","properties":[
          {"name":"expected-field","logicalType":"string","description":"Wrong fallback"}]}
      ]
    }''')
    _inherit_definition(commerce, "dictionary.json#schema/expected-object/properties/expected-field")
    inventory = load_project(commerce / PROJECT)
    field = inventory.artifacts["orders"].effective["properties"][0]
    assert field["description"] == "From stable IDs"
    assert any(entry.path == "datasets/dictionary.json" and
               entry.selection == "schema/expected-object/properties/expected-field" for entry in inventory.files)
    admitted, = [source for source in inventory.artifacts["orders"].definition_sources if source.path == target]
    assert admitted.pointer == "/schema/0/properties/0"
    assert admitted.sha256 == sha256(target.read_bytes()).hexdigest()
    target.write_text("changed after admission")
    assert admitted.sha256 != sha256(target.read_bytes()).hexdigest()
    assert field["description"] == "From stable IDs"


@pytest.mark.parametrize(("mode", "expected", "code"), [
    ("missing", "failed", "REF-DEFINITION-MISSING"),
    ("cycle", "failed", "REF-DEFINITION-CYCLE"),
    ("fragment", "failed", "REF-DEFINITION-FRAGMENT-MISSING"),
    ("remote", "incomplete", "REF-DEFINITION-REMOTE"),
])
def test_definition_failures_keep_dependent_comparison_not_run(commerce, mode, expected, code):
    if mode == "missing":
        reference = "../definitions/absent.json"
    elif mode == "cycle":
        reference = "../definitions/one.json"
        (commerce / "definitions" / "one.json").write_text(
            '{"authoritativeDefinitions":[{"type":"definition","url":"two.json"}]}'
        )
        (commerce / "definitions" / "two.json").write_text(
            '{"authoritativeDefinitions":[{"type":"definition","url":"one.json"}]}'
        )
    elif mode == "fragment":
        reference = "commerce.odcs.json#schema/absent/properties/nonexistent"
    else:
        reference = "https://example.invalid/definition.json"
        # The contract explicitly asks for remote links to be inlined, as with Data Contract CLI --inline-references.
        edit(commerce / DATASET, lambda d: d.setdefault("customProperties", []).append(
            {"vendor": "ddk", "property": "inlineReferences", "value": True}))
    _inherit_definition(commerce, reference)
    report = check(commerce, expected)
    assert code in codes(report)
    assert any(item["subject"] == "orders" and item["status"] == ("unknown" if expected == "incomplete" else "failed")
               for item in report["checks"])
    from ddk.datasets import compare_datasets
    inventory = load_project(commerce / PROJECT)
    assert compare_datasets(inventory.artifacts["orders"], inventory.artifacts["daily-revenue"], True,
                            path=DATASET, pointer="/schema/0").status == "not_run"


@pytest.mark.parametrize("reference", [
    "https://example.invalid/glossary/order-code", "https://example.invalid/definition.json", "glossary/order-code",
])
def test_remote_definition_link_is_a_reference_unless_the_contract_opts_in(commerce, reference):
    local = load_project(commerce / PROJECT).artifacts["orders"].definitions
    _inherit_definition(commerce, reference, {"description": "Inline meaning wins."})
    inventory = load_project(commerce / PROJECT)
    orders = inventory.artifacts["orders"]
    assert orders.definition_status == "passed" and orders.definitions == local
    assert orders.effective["properties"][0]["authoritativeDefinitions"] == [{"type": "definition", "url": reference}]
    report = check(commerce, "passed")
    assert "REF-DEFINITION-REMOTE" not in codes(report)
    # Another vendor's annotation does not opt in; only the ddk one does.
    edit(commerce / DATASET, lambda d: d.setdefault("customProperties", []).append(
        {"vendor": "other", "property": "inlineReferences", "value": True}))
    check(commerce, "passed")
    edit(commerce / DATASET, lambda d: d["customProperties"].append(
        {"vendor": "ddk", "property": "inlineReferences", "value": True}))
    assert "REF-DEFINITION-REMOTE" in codes(check(commerce, "incomplete"))


def test_unused_quality_definition_warns_without_fake_execution(commerce):
    target = commerce / "definitions" / "unused.json"
    target.write_bytes((commerce / DEFINITION).read_bytes())
    edit(commerce / PROJECT, lambda p: p["artifacts"].update(
        unused={"kind": "definition", "path": "definitions/unused.json"}
    ))
    report = check(commerce, "passed")
    record = next(item for item in report["checks"] if item["subject"] == "unused" and item["group"] == "core.policies")
    assert record["status"] == "not_run" and not record["applicable"]
    assert "POLICY-DEFINITION-UNUSED" in codes(report)


def test_lock_pins_selected_objects_and_followed_bytes(commerce, tmp_path, selected_development_identity):
    lock_path = tmp_path / "locked.json"
    result, lock = lock_project(commerce / PROJECT, lock_path)
    assert result["decision"] == "passed"
    assert not validate_document(lock)
    selected = [item for item in lock["files"] if item["path"] == DATASET]
    assert {item["selection"] for item in selected} == {"orders", "customers", "daily_revenue"}
    assert len({item["sha256"] for item in selected}) == 1
    assert lock["standards"]["odcs"].startswith("3.2.0@448f7b9")
    assert lock["tools"]["ddk-local-definition-resolver"]["distributionSha256"]
    initial = lock_path.read_bytes()
    first = check(commerce, "passed", locked=True, lock=lock_path)
    second = check(commerce, "passed", locked=True, lock=lock_path)
    assert first["lock"]["verified"] and first == second
    file = commerce / DEFINITION
    file.write_bytes(file.read_bytes() + b" ")
    invalid = check(commerce, "failed", locked=True, lock=lock_path)
    assert "LOCK-DIGEST-MISMATCH" in codes(invalid)
    assert lock_path.read_bytes() == initial


def test_failed_lock_build_does_not_replace_prior_file(commerce, tmp_path):
    lock_path = tmp_path / "locked.json"
    lock_path.write_text("previous successful artifact")
    (commerce / JOB).write_text("malformed")
    report, lock = lock_project(commerce / PROJECT, lock_path)
    assert report["decision"] == "failed" and lock is None
    assert lock_path.read_text() == "previous successful artifact"


@pytest.fixture
def snapshots(commerce, tmp_path):
    candidate = tmp_path / "candidate"
    shutil.copytree(commerce, candidate)
    return commerce, candidate


def test_impact_definition_change_lists_downstream_consumers_and_obligations(snapshots):
    base, candidate = snapshots
    edit(candidate / DEFINITION, lambda d: d.update(description="Revised revenue unit rule."))
    report = impact_projects(base / PROJECT, candidate / PROJECT)
    assert not validate_document(report)
    assert report["decision"] == "passed"
    affected = {entry["consumer"]: entry["paths"] for entry in report["impact"]["affected"]}
    assert {"orders", "summarize", "commerce-product", "commerce-policy"} <= set(affected)
    obligations = report["metadata"]["affectedObligations"]
    assert obligations["summarize"] == "review-computation-and-requalification"
    assert obligations["commerce-policy"] == "requalification"
    assert obligations["commerce-product"] == "review-metadata-and-requalification"


def test_impact_keeps_same_version_bytes_and_formatting(snapshots):
    base, candidate = snapshots
    edit(candidate / DEFINITION, lambda value: value.update(description="Changed shared definition bytes."))
    clean = impact_projects(base / PROJECT, candidate / PROJECT)
    assert clean["decision"] == "passed"
    assert "IMPACT-VERSION-REUSE" not in codes(clean)

    source = candidate / JOB
    source.write_bytes(source.read_bytes() + b" ")
    report = impact_projects(base / PROJECT, candidate / PROJECT)
    assert report["decision"] == "failed"
    assert "IMPACT-VERSION-REUSE" in codes(report)
    assert any(item["identity"] == "urn:example:summarize" and item["kinds"] == ["formatting"]
               for item in report["impact"]["changed"])

    edit(candidate / JOB, lambda value: value.update(extensions={"urn:test:note": "same-version-change"}))
    reuse = impact_projects(base / PROJECT, candidate / PROJECT)
    assert reuse["decision"] == "failed"
    assert "IMPACT-VERSION-REUSE" in codes(reuse)
    assert any(item["identity"] == "urn:example:summarize" and "content" in item["kinds"]
               for item in reuse["impact"]["changed"])


def test_effective_override_weakening_and_external_scope(snapshots):
    base, candidate = snapshots
    for folder, minimum in ((base, 5), (candidate, 2)):
        _inherit_definition(folder, "../definitions/code.json")
        (folder / "definitions" / "code.json").write_text(
            f'{{"logicalType":"string","logicalTypeOptions":{{"minLength":{minimum}}}}}'
        )
    report = impact_projects(base / PROJECT, candidate / PROJECT, non_weakening=True,
                             excluded_consumers=["outside-repository"])
    assert report["decision"] == "failed"
    assert "IMPACT-REQUIREMENT-WEAKENED" in codes(report)
    assert "outside-repository" in report["scope"]["excludedConsumers"]
    assert "changedDefinitionProvenance" in report["metadata"]


def test_impact_retains_native_definition_versions_verbatim(snapshots):
    base, candidate = snapshots
    edit(base / DATASET, lambda value: value.update(version="FY2025-Q4"))
    edit(candidate / DATASET, lambda value: value.update(version="FY2026-Q1"))
    report = impact_projects(base / PROJECT, candidate / PROJECT)
    assert not validate_document(report)
    assert report["decision"] == "passed"
    changes = report["impact"]["changed"]
    assert len(changes) == 3
    assert {(item["baseVersion"], item["candidateVersion"]) for item in changes} == {("FY2025-Q4", "FY2026-Q1")}


def test_native_impact_versions_do_not_relax_ddk_document_version(commerce):
    edit(commerce / JOB, lambda value: value.update(version="FY2026-Q1"))
    assert "DOC-SCHEMA" in codes(check(commerce, "failed"))


def test_unsupported_definition_nonweakening_remains_unknown(snapshots):
    base, candidate = snapshots
    for folder, pattern in ((base, "^A"), (candidate, "^B")):
        _inherit_definition(folder, "../definitions/code.json")
        (folder / "definitions" / "code.json").write_text(
            f'{{"logicalType":"string","logicalTypeOptions":{{"pattern":"{pattern}"}}}}'
        )
    report = impact_projects(base / PROJECT, candidate / PROJECT, non_weakening=True)
    assert report["decision"] == "incomplete"
    assert any(check["group"] == "impact.non-weakening" and check["status"] == "unknown" and check["reason"]
               for check in report["checks"])
