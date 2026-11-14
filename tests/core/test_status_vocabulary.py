"""Independent tests for comparable dataset and product status vocabulary and enforcement (WP-15 item 5, DDK-POLICY-009)."""

import json
from pathlib import Path
import shutil

import pytest

from ddk.catalog import build_catalog, resolve_query
from ddk.core import check_project, load_project
from ddk.definitions import PINNED_STATUS_SET, PINNED_STATUSES, STATUS_DEFINITIONS
from ddk.documents import validate_document
from ddk.results import exit_code

from test_core import check, codes, edit

COMMERCE = Path(__file__).resolve().parents[2] / "examples" / "commerce"


@pytest.fixture
def commerce_env(tmp_path):
    target = tmp_path / "commerce"
    shutil.copytree(COMMERCE, target)
    # Remove existing dataset-status vocabulary rule so tests isolate status policy behavior
    edit(target / "policies/commerce.ddk.json",
         lambda p: p.update(rules=[r for r in p["rules"] if r["id"] != "dataset-status"]))
    return target


def test_pinned_statuses_vocabulary_definitions():
    """Each pinned status has defined meanings and is preserved consistently."""
    expected = ("proposed", "draft", "active", "deprecated", "retired")
    assert PINNED_STATUSES == expected
    assert set(PINNED_STATUSES) == set(expected)
    assert set(PINNED_STATUSES) == PINNED_STATUS_SET

    for status in PINNED_STATUSES:
        assert status in STATUS_DEFINITIONS
        definition = STATUS_DEFINITIONS[status]
        assert isinstance(definition, str)
        assert len(definition) > 10


def test_catalog_preserves_pinned_and_custom_and_absent_statuses_without_enforcement(commerce_env):
    """Without enforcement, custom and absent publisher statuses remain preserved and distinguishable."""
    # Test dataset with custom status
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.update(status="experimental-publisher-status"))
    # Test product with custom status
    edit(commerce_env / "catalog/product.odps.json", lambda p: p.update(status="beta-product-status"))

    cat_res = build_catalog(commerce_env / "project.ddk.json")
    cat = cat_res["metadata"]["catalog"]
    datasets = {d["alias"]: d for d in cat["datasets"]}
    products = {p["alias"]: p for p in cat["products"]}

    # Custom statuses are preserved exactly without rewriting or coercion
    assert datasets["orders"]["status"] == "experimental-publisher-status"
    assert products["commerce-product"]["status"] == "beta-product-status"

    # Test absent status remains absent (distinguishable from any declared status)
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.pop("status", None))
    edit(commerce_env / "catalog/product.odps.json", lambda p: p.pop("status", None))

    cat_absent_res = build_catalog(commerce_env / "project.ddk.json")
    cat_absent = cat_absent_res["metadata"]["catalog"]
    datasets_absent = {d["alias"]: d for d in cat_absent["datasets"]}
    products_absent = {p["alias"]: p for p in cat_absent["products"]}

    assert "status" not in datasets_absent["orders"]
    assert "status" not in products_absent["commerce-product"]

    # Test all pinned statuses are preserved
    for pinned in PINNED_STATUSES:
        edit(commerce_env / "datasets/commerce.odcs.json", lambda d, s=pinned: d.update(status=s))
        edit(commerce_env / "catalog/product.odps.json", lambda p, s=pinned: p.update(status=s))
        cat_pinned_res = build_catalog(commerce_env / "project.ddk.json")
        cat_pinned = cat_pinned_res["metadata"]["catalog"]
        d_rec = next(d for d in cat_pinned["datasets"] if d["alias"] == "orders")
        p_rec = next(p for p in cat_pinned["products"] if p["alias"] == "commerce-product")
        assert d_rec["status"] == pinned
        assert p_rec["status"] == pinned


def test_policy_status_pinned_set_passes(commerce_env):
    """A policy status rule verifies pinned lifecycle statuses across datasets and products."""
    # Set orders to 'active', and product to 'active'
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.update(status="active"))
    edit(commerce_env / "catalog/product.odps.json", lambda p: p.update(status="active"))

    # Add status policy rule enforcing pinned status set project-wide
    def add_status_rule(policy):
        policy["rules"].append({
            "id": "status-enforcement",
            "check": "status",
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "passed")
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/status-enforcement")
    assert rule_check["status"] == "passed"
    assert rule_check["requirement"] == "DDK-POLICY-009"
    assert report["metadata"]["statusVocabulary"]["commerce-policy/rule/status-enforcement"]["allowed"] == sorted(PINNED_STATUSES)


def test_policy_status_unsupported_value_fails(commerce_env):
    """Under enforcement, an unsupported status value yields POLICY-STATUS-UNSUPPORTED."""
    # Set orders dataset to custom/unsupported status
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.update(status="unsupported-status"))

    def add_status_rule(policy):
        policy["rules"].append({
            "id": "status-enforcement",
            "check": "status",
            "dataset": "orders",
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "failed")
    assert "POLICY-STATUS-UNSUPPORTED" in codes(report)
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/status-enforcement")
    assert rule_check["status"] == "failed"
    assert any("unsupported-status" in d["message"] for d in rule_check["diagnostics"])


def test_policy_status_product_unsupported_value_fails(commerce_env):
    """Under enforcement, an unsupported product status yields POLICY-STATUS-UNSUPPORTED."""
    edit(commerce_env / "catalog/product.odps.json", lambda p: p.update(status="provisional"))

    def add_status_rule(policy):
        policy["rules"].append({
            "id": "product-status-rule",
            "check": "status-vocabulary",
            "artifact": "commerce-product",
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "failed")
    assert "POLICY-STATUS-UNSUPPORTED" in codes(report)
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/product-status-rule")
    assert rule_check["status"] == "failed"
    assert any("provisional" in d["message"] for d in rule_check["diagnostics"])


def test_policy_status_absent_disallowed_fails(commerce_env):
    """When allowAbsent is false, an absent status fails with POLICY-STATUS-ABSENT."""
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.pop("status", None))

    def add_status_rule(policy):
        policy["rules"].append({
            "id": "strict-status",
            "check": "status",
            "dataset": "orders",
            "allowAbsent": False,
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "failed")
    assert "POLICY-STATUS-ABSENT" in codes(report)
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/strict-status")
    assert rule_check["status"] == "failed"
    assert any("no declared status" in d["message"] for d in rule_check["diagnostics"])


def test_policy_status_absent_allowed_by_default(commerce_env):
    """When allowAbsent is omitted (default True), absent status passes without failure."""
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.pop("status", None))

    def add_status_rule(policy):
        policy["rules"].append({
            "id": "lenient-status",
            "check": "status",
            "dataset": "orders",
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "passed")
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/lenient-status")
    assert rule_check["status"] == "passed"


def test_policy_status_explicit_allowed_subset(commerce_env):
    """An explicit allowed subset only admits values in that subset."""
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.update(status="retired"))

    def add_status_rule(policy):
        policy["rules"].append({
            "id": "active-only-status",
            "check": "status",
            "dataset": "orders",
            "allowed": ["draft", "active"],
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "failed")
    assert "POLICY-STATUS-UNSUPPORTED" in codes(report)
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/active-only-status")
    assert rule_check["status"] == "failed"
    assert any("retired" in d["message"] for d in rule_check["diagnostics"])


def test_policy_status_unresolved_target_yields_not_run(commerce_env):
    """A status rule referencing an unknown artifact yields not_run with REF-ARTIFACT-MISSING."""
    def add_status_rule(policy):
        policy["rules"].append({
            "id": "missing-target-status",
            "check": "status",
            "artifact": "non-existent-artifact",
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "failed")
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/missing-target-status")
    assert rule_check["status"] == "not_run"
    assert any(d["code"] == "REF-ARTIFACT-MISSING" for d in rule_check["diagnostics"])


def test_policy_status_warning_severity(commerce_env):
    """With warning severity, unsupported status is reported as warning without failing required check."""
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.update(status="beta-test"))

    def add_status_rule(policy):
        policy["rules"].append({
            "id": "warning-status-rule",
            "check": "status",
            "dataset": "orders",
            "severity": "warning",
        })
    edit(commerce_env / "policies/commerce.ddk.json", add_status_rule)

    report = check(commerce_env, "passed")
    rule_check = next(c for c in report["checks"] if c["subject"] == "commerce-policy/rule/warning-status-rule")
    assert rule_check["required"] is False
    assert any(d["severity"] == "warning" for d in rule_check["diagnostics"])


def test_active_status_grants_zero_read_query_selection_or_qualification_authority(commerce_env):
    """Independent demonstration that active status alone grants zero read, query, selection, or qualification authority.

    Status is descriptive lifecycle metadata; it does not substitute for verified representations,
    explicit port/version selection, native execution evidence, or quality rule passing.
    """
    # Set status to 'active' on both dataset and product
    edit(commerce_env / "datasets/commerce.odcs.json", lambda d: d.update(status="active"))
    edit(commerce_env / "catalog/product.odps.json", lambda p: p.update(status="active"))

    # 1. Zero read/query authority:
    # Attempting to resolve/run a query on a dataset without representations/runtime bindings fails/refuses.
    # 'active' status alone does not make data readable.
    artifacts = load_project(commerce_env / "project.ddk.json")
    catalog_result = build_catalog(commerce_env / "project.ddk.json")

    # The catalog without metadata has unverified availability; resolve_query refuses.
    with pytest.raises(Exception):
        resolve_query(catalog_result["metadata"]["catalog"], "orders", "1.0.0")

    # 2. Zero selection authority:
    # A dataset being 'active' does not automatically select it as the participating port version
    # if project port bindings do not match or are absent.
    # Deselect or mismatch the port binding:
    edit(commerce_env / "project.ddk.json", lambda p: p["catalog"]["ports"][0].update(version="9.9.9"))
    mismatch_report = build_catalog(commerce_env / "project.ddk.json")
    assert mismatch_report["decision"] == "failed"
    assert any("CATALOG-PORT-BINDING" in d["code"] or "CATALOG-PORT" in d["code"]
               for c in mismatch_report["checks"] for d in c["diagnostics"])

    # Restore port binding
    edit(commerce_env / "project.ddk.json", lambda p: p["catalog"]["ports"][0].update(version="1.0.0"))

    # 3. Zero quality/qualification authority:
    # A dataset with status 'active' does not automatically pass qualification.
    # Without valid native quality execution evidence, catalog.qualification remains not_run/incomplete.
    qual_res = build_catalog(commerce_env / "project.ddk.json", required_groups=("catalog.qualification",))
    assert qual_res["decision"] == "incomplete"
    qual_checks = [c for c in qual_res["checks"] if c["group"] == "catalog.qualification"]
    assert qual_checks
    assert all(c["status"] in {"not_run", "unknown", "failed"} for c in qual_checks)
