"""Graph exclusions must apply to inferred relationships and explicit offers."""

import pytest

from ddk.graph_index import resolve_graph_specs
from ddk.index_policy import IndexRoutingPolicy, resolve_catalog_planes


@pytest.mark.parametrize("gate", ["csr_exclude", "olap_only"])
def test_graph_exclusions_apply_to_both_ends_and_explicit_offers(gate: str) -> None:
    catalog = {
        "id": "urn:catalog",
        "datasets": [{"id": "urn:wide", "alias": "wide"}, {"id": "urn:other", "alias": "other"}],
        "relationships": [
            {"id": f"urn:link:{source}", "source": {"dataset": source, "fields": ["id"]},
             "target": {"dataset": target, "fields": ["id"]}}
            for source, target in (("wide", "other"), ("other", "wide"))
        ],
    }
    tables = {alias: ({"alias": alias}, {"id": {}}) for alias in ("wide", "other")}
    policy = (IndexRoutingPolicy(csr_exclude=frozenset({"urn:wide"}), edge_cap_opt_in=frozenset({"wide"}),
                                 explicit_planes={"wide": ("csr_graph",)})
              if gate == "csr_exclude" else IndexRoutingPolicy(explicit_planes={"wide": ("olap_only",)}))
    plan = resolve_catalog_planes(catalog, tables, policy=policy)
    assert "csr_graph" not in next(r for r in plan.routes if r.dataset == "wide").planes
    offer = {
        "nodeTables": [{"nodeIndex": i, "external": False, "dataset": name, "key": ["id"]}
                       for i, name in enumerate(tables)],
        "edgeTypes": [{"id": f"urn:link:{name}", "sourceNode": i, "targetNode": 1 - i}
                      for i, name in enumerate(tables)],
    }
    for graph_offer in (None, offer):
        nodes, edges = resolve_graph_specs(catalog, tables, graph_offer=graph_offer,
                                          csr_exclude=policy.csr_exclude,
                                          excluded_datasets=plan.olap_only_tables)
        assert all(n.dataset != "wide" for n in nodes)
        assert edges == []


def test_named_conduits_per_table_thresholds_and_opt_out_override_global_detection() -> None:
    from ddk.graph_index import detect_conduit_node_indices
    from ddk.index_ports import GraphEdgeSpec, GraphNodeTableSpec

    nodes = [GraphNodeTableSpec(i, name == "stub", name, ("id",))
             for i, name in enumerate(("hub", "other", "spoke", "stub"))]
    edges = [GraphEdgeSpec(i, f"urn:edge:{i}", "catalog", 2, target, ("ref",), ("id",))
             for i, target in enumerate((0, 0, 1, 3))]
    assert detect_conduit_node_indices(nodes, edges, threshold=2) == {0}
    assert detect_conduit_node_indices(nodes, edges, threshold=2, thresholds={"hub": 3, "other": 1}) == {1}
    assert detect_conduit_node_indices(nodes, edges, threshold=1, conduit_node_tables={"spoke", "stub"}) == {2}
    assert not detect_conduit_node_indices(nodes, edges, threshold=1, conduit_node_tables={"hub"},
                                           thresholds={"hub": 1}, opt_out={"hub"})
