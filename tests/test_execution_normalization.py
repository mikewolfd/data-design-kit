"""Tests for execution result normalization and diagnostic mapping."""

from ddk.execution import _record
from ddk.results import ReportBuilder


def test_resources_exhausted_normalization():
    """Verify 'Resources exhausted' in error message normalizes to EXEC-RESOURCE-LIMIT."""
    messages = [
        "Resources exhausted: failed to allocate memory",
        "Execution error: Resources exhausted: Memory limit exceeded",
        "DataFusion error: Resources exhausted: GroupedHashAggregateStream cap 109.6 MB reached",
        'step 1 "agg": DataFusion error: Resources exhausted: ExternalSorter memory cap',
        "Error during planning: DataFusion error: Resources exhausted: plan memory limit",
    ]

    for msg in messages:
        builder = ReportBuilder("urn:test:report")
        result = {
            "status": "error",
            "error": {
                "code": "query",
                "message": msg,
            },
        }
        _record(builder, "core.execution", "test_query", result)
        report = builder.build()
        check = report["checks"][0]
        assert check["status"] == "not_run", f"Expected not_run for msg: {msg}"
        assert check["diagnostics"][0]["code"] == "EXEC-RESOURCE-LIMIT", f"Expected EXEC-RESOURCE-LIMIT for msg: {msg}"
        assert any(d["code"] == "EXEC-RESOURCE-LIMIT" for d in report.get("operationalErrors", []))
