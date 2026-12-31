"""Normative validation of the frozen v2 cross-repo search and graph wire contract."""

import importlib.util
from pathlib import Path
import re

from ddk.documents import CodedError, parse_json
from ddk.index_ports import (
    INDEX_OFFERS_EXT,
    WORKER_MAX_FANOUT_SUBREQUESTS,
    WORKER_MAX_SINGLE_TABLE_SUBREQUESTS,
    WORKER_MAX_SUBREQUESTS,
    validate_subrequest_budgets,
)
from ddk.row_search import FORMAT as LEGACY_ROW_SEARCH_FORMAT

ROOT = Path(__file__).parents[1]
CONTRACT_PATH = ROOT / "examples/search-graph-v2-wire.json"
HEX64 = re.compile(r"^[0-9a-f]{64}$")
# Matches viewer/tests/unit/code-standard.test.ts C23 strict snake_case error code rule.
STRICT_SNAKE = re.compile(r"^[a-z][a-z0-9]*(_[a-z0-9]+)*$")
VALID_CARDINALITIES = {"one-to-one", "one-to-many", "partial", "many-to-many"}
VALID_KEY_ENCODINGS = {"raw", "at", "hex", "colon"}
VALID_DIRECTIONS = {"out", "in", "both"}


def _load_contract() -> dict:
    return parse_json(CONTRACT_PATH.read_bytes())


def _assert_when_clause(clause: object) -> None:
    if clause is None:
        return
    assert isinstance(clause, dict)
    if "all" in clause:
        assert isinstance(clause["all"], list) and clause["all"]
        for item in clause["all"]:
            assert isinstance(item, dict) and set(item) == {"field", "equals"}
    else:
        assert set(clause) == {"field", "equals"}


def _assert_graph_invariants(node_tables: list[dict], edge_types: list[dict]) -> None:
    indices = [n["nodeIndex"] for n in node_tables]
    assert indices == list(range(len(node_tables))), f"Non-contiguous nodeIndex: {indices}"
    for node in node_tables:
        assert isinstance(node["external"], bool)
        if node["external"]:
            assert isinstance(node.get("catalog"), str) and node["catalog"]
    for edge in edge_types:
        assert 0 <= edge["sourceNode"] < len(node_tables)
        assert 0 <= edge["targetNode"] < len(node_tables)
        _assert_when_clause(edge.get("sourceWhen"))
        _assert_when_clause(edge.get("targetWhen"))
        target_node = node_tables[edge["targetNode"]]
        assert edge["crossCatalogStub"] is target_node["external"]


def test_frozen_v2_wire_contract_structure_routes_and_compatibility():
    contract = _load_contract()
    assert contract["schema_version"] == "ddk-search-graph-v2-contract"
    assert contract["compatibility"]["legacy_row_search_schema"] == LEGACY_ROW_SEARCH_FORMAT
    assert contract["planes"] == ["search_bundle", "exact_key", "csr_graph", "olap_only"]
    assert set(contract["key_encodings"]) == VALID_KEY_ENCODINGS
    assert set(contract["cardinalities"]) == VALID_CARDINALITIES
    assert set(contract["graph_directions"]["wire"]) == VALID_DIRECTIONS
    assert contract["graph_temporal_convention"]["open_ended_wire_value"] is None
    assert contract["graph_temporal_convention"]["open_ended_binary_sentinel"] == 65535
    assert set(contract["viewer_request_translation"]["searchMode_to_worker"]) == {
        "interpreted",
        "literal",
        "identifier",
    }

    defaults = contract["policy_defaults"]
    assert defaults["default_edge_cap"] == 5_000_000
    assert defaults["fail_closed_unknown_table"] is True
    assert defaults["skip_unrepresented_datasets"] is True
    assert defaults["binary_storage_boundary"] == "dedicated_index_bucket_only"
    assert defaults["max_row_search_tables_per_query"] == 24
    assert defaults["worker_max_subrequests"] == WORKER_MAX_SUBREQUESTS == 120
    assert defaults["worker_max_single_table_subrequests"] == WORKER_MAX_SINGLE_TABLE_SUBREQUESTS == 120
    assert defaults["worker_max_fanout_subrequests"] == WORKER_MAX_FANOUT_SUBREQUESTS == 250
    assert INDEX_OFFERS_EXT == "urn:ddk:catalog:index-offers"
    assert defaults["manifest_revalidation_ttl_ms"] <= 30_000
    assert defaults["manifest_cache_control"] == "no-store"
    assert defaults["exact_key_shard_hash"] == "sha256_be_u32_mod"

    routes = contract["routes"]
    expected_routes = {
        "capabilities": ("GET", "/{catalog}/capabilities"),
        "search_v1_compat": ("POST", "/{catalog}"),
        "search_v2": ("POST", "/{catalog}/search"),
        "facets": ("POST", "/{catalog}/facets"),
        "resolve": ("POST", "/{catalog}/resolve"),
        "graph_neighbors": ("POST", "/{catalog}/graph/neighbors"),
        "graph_paths": ("POST", "/{catalog}/graph/paths"),
    }
    for name, (method, path) in expected_routes.items():
        assert routes[name]["method"] == method
        assert routes[name]["path"] == path


def test_frozen_v2_bucket_manifest_offers_and_wire_envelopes():
    contract = _load_contract()
    offers = contract["federation_offers"]
    _assert_graph_invariants(
        offers["graphIndex"][0]["nodeTables"],
        offers["graphIndex"][0]["edgeTypes"],
    )
    assert offers["browserGraph"][0]["url"].startswith("https://")
    assert HEX64.match(offers["browserGraph"][0]["sha256"])
    assert offers["exactKeyIndex"][0]["tables"][0]["hashShardCount"] >= 1
    assert offers["rowSearch"][0]["tables"][0]["metadataFields"]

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
        assert table["hashShardCount"] >= 1
        assert table["shardHashAlgorithm"] == "sha256_be_u32_mod"
        assert table["shards"] and HEX64.match(table["shards"][0]["index"])
        assert isinstance(table["lookupIndexes"], list) and table["lookupIndexes"]
        for idx in table["lookupIndexes"]:
            assert idx["cardinality"] in VALID_CARDINALITIES
            assert idx["keyEncoding"] in VALID_KEY_ENCODINGS
            assert isinstance(idx["fields"], list) and idx["fields"]
        assert isinstance(table["payloadFields"], list) and table["payloadFields"]

    graph = planes["graph"]
    assert HEX64.match(graph["index"])
    assert HEX64.match(graph["source"])
    assert graph["pinnedDirBytes"] == 0
    _assert_graph_invariants(graph["nodeTables"], graph["edgeTypes"])

    wire = contract["wire_examples"]
    assert isinstance(wire["search_v2_response"]["nextCursor"], str)
    assert isinstance(wire["search_v2_response"]["rows"][0]["metadata"], dict)
    assert wire["facets_response"]["totalMatching"] >= 0
    assert isinstance(wire["resolve_single_request"]["key"], str)
    assert isinstance(wire["resolve_composite_request"]["key"], list)
    assert wire["resolve_composite_request"]["keyEncoding"] in VALID_KEY_ENCODINGS

    match0 = wire["resolve_response"]["matches"][0]
    assert match0["primaryKey"] is None  # keyless table must not fabricate PK length
    assert isinstance(match0["matchedKey"], list) and len(match0["matchedKey"]) == 2
    assert match0["keyKind"] in {"canonical", "alias"}
    assert match0["exactMatchKind"] in {"normalized", "compact"}
    assert match0["recordStatus"] in {"active", "redirect", "retired"}
    assert wire["resolve_response"]["rangeGets"]["exactPage"] <= 1
    assert wire["resolve_response"]["rangeGets"]["total"] <= 3

    nbr = wire["graph_neighbors_response"]
    assert wire["graph_neighbors_request"]["direction"] in VALID_DIRECTIONS
    assert nbr["rangeGets"]["csrPerHop"] <= 2
    for edge in nbr["neighbors"]:
        assert set(edge["edgeState"]) == {"current", "asserted", "conflict", "quarantined"}
        assert isinstance(edge["startYear"], int) and edge["startYear"] >= 0
        assert edge["endYear"] is None or (
            isinstance(edge["endYear"], int) and edge["startYear"] < edge["endYear"] <= 65535
        )

    paths = wire["graph_paths_response"]
    assert wire["graph_paths_request"]["maxHops"] == 2
    assert wire["graph_paths_request"]["direction"] in VALID_DIRECTIONS
    hops = paths["paths"][0]["hops"]
    assert len(hops) == 2
    # Verify hop-by-hop graph topology connectivity against manifest edgeTypes and nodeTables.
    edge_by_id = {e["id"]: e for e in graph["edgeTypes"]}
    node_idx_by_ds = {n["dataset"]: n["nodeIndex"] for n in graph["nodeTables"]}
    cur_node = node_idx_by_ds[paths["start"]["dataset"]]
    for hop in hops:
        etype = edge_by_id[hop["edgeId"]]
        assert hop["endYear"] is None or hop["startYear"] < hop["endYear"] <= 65535
        if hop["direction"] == "out":
            assert cur_node == etype["sourceNode"]
            next_node = etype["targetNode"]
        else:
            assert hop["direction"] == "in"
            assert cur_node == etype["targetNode"]
            next_node = etype["sourceNode"]
        assert hop["target"]["dataset"] == graph["nodeTables"][next_node]["dataset"]
        assert hop["target"]["external"] is graph["nodeTables"][next_node]["external"]
        cur_node = next_node
    assert paths["rangeGets"]["csrPerHop"] <= 2
    assert paths["rangeGets"]["total"] <= contract["policy_defaults"]["worker_max_subrequests"]

    errors = wire["error_envelopes"]
    assert {e["problem"] for e in errors} == {
        "question",
        "missing",
        "unsupported",
        "broken",
        "interrupted",
    }
    for err in errors:
        assert STRICT_SNAKE.match(err["code"]), err["code"]
        assert err["status"] in {400, 404, 501, 503, 504}

    ports = contract["python_di_ports"]
    assert ports["node_id_ownership"] == "ddk_assigns_dense_u32_node_ids_and_passes_nodes_stream"
    for port_name in ("SearchIndexPackerPort", "ExactKeyPackerPort", "GraphIndexPackerPort"):
        assert ports[port_name]["required_return_keys"]


def test_frozen_v2_contract_has_zero_published_catalog_or_engine_names():
    spec = importlib.util.spec_from_file_location(
        "ddk_test_no_catalog_names", ROOT / "tests/test_no_catalog_names.py"
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    raw = CONTRACT_PATH.read_text(encoding="utf-8")
    assert not mod.named(raw), f"Published catalog/table names leaked into wire contract: {mod.named(raw)}"
    lower = raw.lower()
    for forbidden in ("fast-search", "fast_search", "fast-graph", "fast_graph", "vpack", "fsek", "fshi", "roaring"):
        assert forbidden not in lower, f"Engine-specific identifier leaked: {forbidden}"


def test_composite_lookup_uses_at_in_offer_manifest_request_and_response() -> None:
    contract = _load_contract()
    wire = contract["wire_examples"]
    request = wire["resolve_composite_request"]
    assert request["keyEncoding"] == "at"
    for tables in (
        contract["federation_offers"]["exactKeyIndex"][0]["tables"],
        contract["bucket_manifest"]["planes"]["exactKeys"],
        wire["resolve_response"]["tables"],
    ):
        table, = (table for table in tables if table["dataset"] == request["dataset"])
        index, = (idx for idx in table["lookupIndexes"] if idx["name"] == request["indexName"])
        assert index["fields"] == request["fields"] == ["scheme", "external_code"]
        assert index["keyEncoding"] == "at"


def test_subrequest_budget_contract_and_negative_controls():
    assert validate_subrequest_budgets(120, 250) == (120, 250)
    assert validate_subrequest_budgets(1, 120) == (1, 120)
    assert validate_subrequest_budgets(45, 180) == (45, 180)
    assert validate_subrequest_budgets(30, 90) == (30, 90)
    for bad_single, bad_fanout in (
        (0, 120),
        (-1, 120),
        (121, 250),
        (120, 119),
        (120, 251),
        (True, 250),
        (120, False),
    ):
        try:
            validate_subrequest_budgets(bad_single, bad_fanout)  # type: ignore[arg-type]
        except CodedError as exc:
            assert exc.code == "CATALOG-INDEX-POLICY"
        else:
            raise AssertionError(f"Expected CodedError for ({bad_single!r}, {bad_fanout!r})")
