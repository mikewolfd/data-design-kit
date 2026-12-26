"""Normative validation of the frozen v2 cross-repo search and graph wire contract."""

from pathlib import Path
import re

from ddk.documents import parse_json
from ddk.row_search import FORMAT as LEGACY_ROW_SEARCH_FORMAT

ROOT = Path(__file__).parents[1]
CONTRACT_PATH = ROOT / "examples/search-graph-v2-wire.json"
HEX64 = re.compile(r"^[0-9a-f]{64}$")
SNAKE = re.compile(r"^[a-z][a-z0-9_]*$")


def _load_contract() -> dict:
    return parse_json(CONTRACT_PATH.read_bytes())


def test_frozen_v2_wire_contract_structure_and_compatibility():
    contract = _load_contract()
    assert contract["schema_version"] == "ddk-search-graph-v2-contract"
    assert contract["compatibility"]["legacy_row_search_schema"] == LEGACY_ROW_SEARCH_FORMAT
    assert contract["planes"] == ["search_bundle", "exact_key", "csr_graph", "olap_only"]
    assert contract["key_encodings"] == ["raw", "at", "hex", "colon"]

    defaults = contract["policy_defaults"]
    assert defaults["default_edge_cap"] == 5_000_000
    assert defaults["fail_closed_unknown_table"] is True
    assert defaults["skip_unrepresented_datasets"] is True
    assert defaults["binary_storage_boundary"] == "dedicated_index_bucket_only"
    assert defaults["max_meta_entries_hint"] >= 1


def test_frozen_v2_bucket_manifest_and_wire_envelopes():
    contract = _load_contract()
    manifest = contract["bucket_manifest"]
    assert manifest["schema_version"] == "ddk-search-graph-v2"
    assert HEX64.match(manifest["catalogSha256"])

    planes = manifest["planes"]
    assert planes["search"] and planes["exactKeys"] and planes["graph"]
    for table in planes["search"]:
        assert HEX64.match(table["index"])
        assert HEX64.match(table["source"])
        assert isinstance(table["key"], list) and table["key"]
    for table in planes["exactKeys"]:
        assert HEX64.match(table["index"])
        assert HEX64.match(table["source"])
        assert table["cardinality"] in {"one-to-one", "one-to-many"}
        assert isinstance(table["lookupFields"], list) and table["lookupFields"]
        assert isinstance(table["payloadFields"], list) and table["payloadFields"]

    graph = planes["graph"]
    assert HEX64.match(graph["index"])
    assert HEX64.match(graph["source"])
    assert graph["pinnedDirBytes"] == 0
    assert any(edge["crossCatalogStub"] is True for edge in graph["edgeTypes"])

    wire = contract["wire_examples"]
    assert wire["resolve_response"]["rangeGets"] <= 2
    assert wire["graph_neighbors_response"]["rangeGets"] <= 2
    assert wire["graph_paths_response"]["rangeGets"] <= 2
    assert wire["resolve_response"]["matches"][0]["matchKind"] in {
        "canonical",
        "alias",
        "redirect",
        "retired",
    }

    errors = wire["error_envelopes"]
    assert {e["problem"] for e in errors} == {
        "question",
        "missing",
        "unsupported",
        "broken",
        "interrupted",
    }
    for err in errors:
        assert SNAKE.match(err["code"]), err["code"]
        assert err["status"] in {400, 404, 501, 503, 504}


def test_frozen_v2_contract_has_zero_published_catalog_or_engine_names():
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "ddk_test_no_catalog_names", ROOT / "tests/test_no_catalog_names.py"
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    named = mod.named

    raw = CONTRACT_PATH.read_text(encoding="utf-8")
    assert not named(raw), f"Published catalog/table names leaked into wire contract: {named(raw)}"
    assert "fast-search" not in raw.lower()
    assert "fast_search" not in raw.lower()
    assert "vpack" not in raw.lower()
