"""Knowledge-graph export (DDK-CATALOG-013) and RML mappings (DDK-CATALOG-014), checked against the catalog."""

import json
from pathlib import Path

import pytest

from ddk.catalog import assemble_catalog, CatalogError
from ddk.catalog_graph import VOCAB

rdflib = pytest.importorskip("rdflib")
isomorphic = pytest.importorskip("rdflib.compare").isomorphic
ROOT = Path(__file__).resolve().parents[2]
COMMERCE = ROOT / "examples" / "commerce"
LAYERED = ROOT / "examples" / "layered"
SCHEMAS = ROOT / "schemas" / "0.1"
SKOS = rdflib.Namespace("http://www.w3.org/2004/02/skos/core#")
DDKV = rdflib.Namespace(VOCAB)


def _commerce(*exports):
    return assemble_catalog(COMMERCE / "project.ddk.json", metadata=COMMERCE / "catalog" / "metadata.example.json",
                            metadata_adapter="example", exports=exports)


def _graph(result, name="discovery.graph.jsonld", fmt="json-ld"):
    return rdflib.Graph().parse(data=result.companions[name], format=fmt)


def _count(graph, pattern):
    return int(next(iter(graph.query(f"SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE {{ {pattern} }}", initNs={
        "dcat": "http://www.w3.org/ns/dcat#", "dct": "http://purl.org/dc/terms/", "void": "http://rdfs.org/ns/void#",
        "dqv": "http://www.w3.org/ns/dqv#", "prov": "http://www.w3.org/ns/prov#"})))[0])


@pytest.mark.parametrize("example", ["commerce", "layered"])
def test_graph_holds_every_catalog_fact_once(example):
    result = _commerce("dcat", "graph") if example == "commerce" else assemble_catalog(
        LAYERED / "project.ddk.json", exports=("dcat", "graph"))
    assert result.report["decision"] == "passed"
    catalog, graph = result.catalog, _graph(result)
    assert _count(graph, f"<{catalog['id']}> dcat:dataset ?s") == len({item["id"] for item in catalog["datasets"]})
    assert _count(graph, "?s dcat:isVersionOf ?d") == len(catalog["versions"])
    assert _count(graph, "?s a void:Linkset") == len(catalog["relationships"])
    assert _count(graph, "?s a dqv:QualityMeasurement") == len(catalog["checks"])
    assert _count(graph, "?s dct:conformsTo ?standard . ?s a dcat:Resource") == len({item["id"] for item in catalog["products"]})
    assert _count(graph, "?s a prov:Plan") == len(catalog["productions"])


def test_graph_keeps_dcat_unchanged_turtle_equal_and_bytes_stable():
    with_graph, dcat_only = _commerce("dcat", "graph", "graph.ttl"), _commerce("dcat")
    assert with_graph.companions["discovery.dcat.json"] == dcat_only.companions["discovery.dcat.json"]
    assert isomorphic(_graph(with_graph), _graph(with_graph, "discovery.graph.ttl", "turtle"))
    assert _commerce("dcat", "graph", "graph.ttl").companions == with_graph.companions
    assert {item["role"] for item in with_graph.catalog["files"] if item["path"].startswith("discovery.graph")} == {"graph"}


def test_graph_states_runs_checks_links_and_origins_with_standard_terms():
    graph = _graph(_commerce("dcat", "graph"))
    prov = rdflib.Namespace("http://www.w3.org/ns/prov#")
    run, output = (rdflib.URIRef(f"urn:example:commerce:{name}") for name in ("run:revenue-fixture-01",
                                                                              "version:daily-revenue:fixture-01"))
    assert (output, prov.wasGeneratedBy, run) in graph
    assert set(graph.objects(run, prov.used)) == {rdflib.URIRef("urn:example:commerce:version:orders:fixture-01"),
                                                  rdflib.URIRef("urn:example:commerce:version:customers:fixture-01")}
    association = graph.value(run, prov.qualifiedAssociation)
    assert graph.value(graph.value(association, prov.hadPlan), rdflib.RDFS.label) == rdflib.Literal("summarize")
    # The example check did not run; the graph must not turn that into unknown, passed or executed evidence.
    dqv = rdflib.Namespace("http://www.w3.org/ns/dqv#")
    measurement = next(graph.subjects(rdflib.RDF.type, dqv.QualityMeasurement))
    assert graph.value(measurement, dqv.value) == rdflib.Literal("not_run")
    assert graph.value(measurement, DDKV.outcome) == DDKV["outcome-not_run"]
    assert graph.value(measurement, rdflib.DCTERMS.type) == DDKV["evidence-declared"]
    linkset = rdflib.URIRef("urn:example:commerce:relationship:customer:linkset")
    assert {graph.value(linkset, rdflib.URIRef("http://rdfs.org/ns/void#" + term)) for term in
            ("subjectsTarget", "objectsTarget", "linkPredicate")} == {
        rdflib.URIRef("urn:example:commerce:dataset:orders"), rdflib.URIRef("urn:example:commerce:dataset:customers"),
        rdflib.URIRef("urn:example:commerce:relationship:customer")}
    assert {DDKV["cardinality-many_to_one"], DDKV["scope-version_pair"], DDKV["nulls-reject"],
            DDKV["match-equal"]} <= set(graph.objects(linkset, rdflib.DCTERMS.type))
    layered = _graph(assemble_catalog(LAYERED / "project.ddk.json", exports=("dcat", "graph")))
    station_files = rdflib.URIRef("urn:example:layered:dataset:station-files")
    agent = layered.value(station_files, prov.wasAttributedTo)
    assert layered.value(agent, rdflib.DCTERMS.type) == DDKV["origin-publisher"]
    attribution = layered.value(station_files, prov.qualifiedAttribution)  # an origin is a declaration DDK never verified
    assert (layered.value(attribution, prov.agent), layered.value(attribution, rdflib.DCTERMS.type)) == (
        agent, DDKV["evidence-declared"])
    layers = {str(layered.value(concept, SKOS.prefLabel)) for concept in layered.objects(None, rdflib.URIRef(
        "http://www.w3.org/ns/dcat#theme")) if str(concept).startswith("urn:example:layered:catalog:layer:")}
    assert layers == {"capture", "source", "resolved", "product"}


def test_vocabulary_restates_the_schema_enums_and_defines_every_term_the_graph_uses():
    vocabulary = rdflib.Graph().parse(ROOT / "vocab" / "ddk.ttl")
    catalog_schema = json.loads((SCHEMAS / "catalog.schema.json").read_text())["$defs"]
    common = json.loads((SCHEMAS / "common.schema.json").read_text())["$defs"]
    project = json.loads((SCHEMAS / "project.schema.json").read_text())
    role = project["properties"]["artifacts"]["additionalProperties"]["oneOf"][0]["properties"]["role"]["enum"]
    relationship = catalog_schema["relationship"]["properties"]
    expected = {"CheckOutcome": ("outcome", catalog_schema["check"]["properties"]["status"]["enum"]),
                "EvidenceStrength": ("evidence", ["declared", "inferred", "executed"]),
                "DatasetRole": ("role", role),
                "DatasetOrigin": ("origin", common["datasetOrigin"]["enum"]),
                "ReviewState": ("review", common["modelMethod"]["properties"]["review"]["enum"]),
                "ConceptKind": ("concept-kind", catalog_schema["concept"]["properties"]["conceptKind"]["enum"]),
                **{scheme: (key, relationship[key]["enum"]) for scheme, key in (
                    ("LinkCardinality", "cardinality"), ("LinkScope", "scope"), ("LinkNulls", "nulls"),
                    ("LinkMatch", "match"))}}
    for scheme, (prefix, values) in expected.items():
        assert set(vocabulary.subjects(SKOS.inScheme, DDKV[scheme])) == {DDKV[f"{prefix}-{value}"] for value in values}
    assert (rdflib.URIRef("urn:ddk:vocab"), rdflib.RDF.type, rdflib.OWL.Ontology) in vocabulary
    assert (DDKV.noMatch, rdflib.RDF.type, rdflib.OWL.SymmetricProperty) in vocabulary
    from ddk.catalog_descriptions import ORIGINS
    assert {str(item).rpartition("origin-")[2] for item in vocabulary.subjects(SKOS.inScheme, DDKV["DatasetOrigin"])} == (
        {*ORIGINS, "derived"})  # the code's origins and the scheme agree; `derived` is read from older projects
    defined = set(vocabulary.subjects())
    for result in (_commerce("dcat", "graph"), assemble_catalog(LAYERED / "project.ddk.json", exports=("dcat", "graph"))):
        used = {term for triple in _graph(result) for term in triple if str(term).startswith(VOCAB)}
        assert used and used <= defined


def test_executed_evidence_needs_a_retained_report_and_missing_edges_fail_the_export(monkeypatch):
    from ddk import catalog_graph
    from ddk.documents import json_dumps

    catalog = json.loads(json_dumps(_commerce("dcat").catalog))
    check = catalog["checks"][0]
    check.update(status="passed", record={"uri": "https://data.example.org/report.json", "sha256": "0" * 64})
    catalog["checks"].append({**check, "rule": {**check["rule"], "id": "urn:example:commerce:rule:declared-only"},
                              "record": {"uri": "https://data.example.org/claim.json"}})
    _, graph = catalog_graph.graph_document(catalog)
    strengths = {str(graph.value(m, rdflib.URIRef("http://www.w3.org/ns/dqv#isMeasurementOf"))): graph.value(m, rdflib.DCTERMS.type)
                 for m in graph.subjects(rdflib.RDF.type, rdflib.URIRef("http://www.w3.org/ns/dqv#QualityMeasurement"))}
    assert strengths == {"urn:example:commerce:rule:fixture-expected-revenue": DDKV["evidence-executed"],
                         "urn:example:commerce:rule:declared-only": DDKV["evidence-declared"]}
    real = catalog_graph.graph_edges
    monkeypatch.setattr(catalog_graph, "graph_edges", lambda item: [*real(item), ("urn:ex:a", "prov:used", "urn:ex:b")])
    with pytest.raises(Exception) as error:
        catalog_graph.graph_document(catalog)
    assert getattr(error.value, "code", "") == "CATALOG-GRAPH-VALIDATION"


def test_external_targets_and_candidate_links_stay_apart_from_local_declared_links():
    from ddk import catalog_graph
    from ddk.documents import json_dumps

    catalog = json.loads(json_dumps(_commerce("dcat").catalog))
    declared = catalog["relationships"][0]
    external = {**declared, "id": "urn:example:commerce:relationship:registry", "target": {"external": "https://registry.example.org/customers"},
                "scope": "external", "resolution": "external"}
    catalog["relationships"].append(external)
    catalog["concepts"] = [{"concept": "urn:ex:concept:customer", "definition": "customer", "conceptKind": "identifier",
                            "fields": [{"dataset": alias, "path": [{"field": "customer_id"}]}
                                       for alias in ("orders", "customers", "daily-revenue")]}]
    definitions = catalog["extensions"]["urn:ddk:catalog:assembly"]["datasetDefinitions"]
    definitions["daily-revenue"]["properties"].append({"name": "customer_id", "logicalType": "string"})
    _, graph = catalog_graph.graph_document(catalog)
    void = rdflib.Namespace("http://rdfs.org/ns/void#")
    linkset = rdflib.URIRef(external["id"] + ":linkset")
    assert graph.value(linkset, void.objectsTarget) == rdflib.URIRef("https://registry.example.org/customers")
    candidates = set(graph.subjects(rdflib.RDF.type, DDKV["CandidateLinkset"]))
    assert len(candidates) == 1 and not candidates & set(graph.subjects(rdflib.RDF.type, void.Linkset))
    candidate, = candidates
    assert (graph.value(candidate, DDKV.subjectsTarget), graph.value(candidate, DDKV.objectsTarget)) == (
        rdflib.URIRef("urn:example:commerce:dataset:daily-revenue"), rdflib.URIRef("urn:example:commerce:dataset:customers"))
    assert graph.value(candidate, void.subjectsTarget) is None and graph.value(candidate, void.objectsTarget) is None
    assert graph.value(candidate, void.linkPredicate) is None
    assert {DDKV["evidence-inferred"], DDKV["concept-kind-identifier"]} <= set(graph.objects(candidate, rdflib.DCTERMS.type))


def test_fields_keep_dataset_predicates_and_point_to_canonical_urls():
    from ddk import catalog_graph
    from ddk.documents import json_dumps

    catalog = json.loads(json_dumps(_commerce("dcat").catalog))
    definitions = catalog["extensions"]["urn:ddk:catalog:assembly"]["datasetDefinitions"]
    for alias in ("orders", "customers"):
        next(p for p in definitions[alias]["properties"] if p["name"] == "customer_id").setdefault(
            "authoritativeDefinitions", []).append({"type": "canonicalUrl", "url": "https://example.org/customer-id"})
    _, graph = catalog_graph.graph_document(catalog)
    canonical = rdflib.URIRef("https://example.org/customer-id")
    assert set(graph.subjects(rdflib.RDFS.seeAlso, canonical)) == {
        rdflib.URIRef(f"urn:example:commerce:dataset:{alias}:field:customer_id") for alias in ("orders", "customers")}
    assert not set(graph.predicate_objects(canonical))  # nothing is said about someone else's IRI


def test_public_graph_keeps_valid_model_attribution_clean_and_preserves_unknown_origin(tmp_path):
    import shutil

    prov = rdflib.Namespace("http://www.w3.org/ns/prov#")
    stations = rdflib.URIRef("urn:example:layered:dataset:stations")
    datasets = {f"urn:example:layered:dataset:{name}": f"urn:example:layered:contract:{contract}" for name, contract in (
        ("captures", "captures"), ("readings", "readings"), ("stations", "stations"), ("station-summary", "summary"))}
    products = [f"urn:example:layered:product:{name}" for name in ("captures", "readings", "stations", "summary")]
    policy = tmp_path / "public.json"
    policy.write_text(json.dumps({"identifiers": ["urn:example:layered:catalog", "urn:example:layered:map", *products,
                                                  *datasets, *datasets.values()]}), encoding="utf-8")

    clean = assemble_catalog(LAYERED / "project.ddk.json", disclosure_policy=policy, exports=("graph", "graph.ttl"))
    assert clean.report["decision"] == "passed"
    graph = _graph(clean)
    assert isomorphic(graph, _graph(clean, "discovery.graph.ttl", "turtle"))
    assert not set(graph.subjects(rdflib.RDF.type, prov.SoftwareAgent))
    assert not set(graph.subjects(rdflib.RDF.type, prov.Person))
    attribution = graph.value(stations, prov.qualifiedAttribution)
    assert set(graph.objects(attribution, rdflib.DCTERMS.type)) == {DDKV["evidence-declared"]}
    assert graph.value(attribution, rdflib.RDFS.comment) is None

    incomplete_dir = tmp_path / "layered-incomplete"
    shutil.copytree(LAYERED, incomplete_dir)
    resolved_project = incomplete_dir / "resolved" / "project.ddk.json"
    project_doc = json.loads(resolved_project.read_text(encoding="utf-8"))
    removed_sha = project_doc["artifacts"]["stations"]["model"].pop("configurationSha256")
    resolved_project.write_text(json.dumps(project_doc), encoding="utf-8")
    incomplete = assemble_catalog(incomplete_dir / "project.ddk.json", disclosure_policy=policy, exports=("graph",))
    assert incomplete.report["decision"] == "passed"
    inc_graph = _graph(incomplete)
    inc_attribution = inc_graph.value(stations, prov.qualifiedAttribution)
    assert set(inc_graph.objects(inc_attribution, rdflib.DCTERMS.type)) == {
        DDKV["evidence-declared"], DDKV["outcome-unknown"]}
    comment = str(inc_graph.value(inc_attribution, rdflib.RDFS.comment))
    assert comment and "configurationSha256" not in comment
    assert removed_sha.encode() not in b"".join(incomplete.artifacts.values())


def _make_series_project(tmp_path, name, series_configs, odcs_series=None):
    import shutil
    base = tmp_path / name
    shutil.copytree(COMMERCE, base)
    project_file = base / "project.ddk.json"
    doc = json.loads(project_file.read_text(encoding="utf-8"))

    if odcs_series:
        odcs_file = base / "datasets" / "commerce.odcs.json"
        odcs_doc = json.loads(odcs_file.read_text(encoding="utf-8"))
        for alias, series_info in odcs_series.items():
            odcs_doc["schema"].append({
                "id": alias,
                "name": alias,
                "logicalType": "object",
                "physicalType": "table",
                "properties": [],
                "customProperties": [{
                    "vendor": "ddk",
                    "property": "series",
                    "value": series_info,
                }],
            })
        odcs_file.write_text(json.dumps(odcs_doc), encoding="utf-8")

    for alias, cfg in series_configs.items():
        artifact = {
            "kind": "dataset",
            "path": "datasets/commerce.odcs.json",
            "object": cfg.get("object", alias if (odcs_series and alias in odcs_series) else "orders"),
            "catalogId": cfg.get("catalogId", f"urn:example:commerce:dataset:{alias}"),
            "role": "source_record",
        }
        if "series" in cfg:
            artifact["series"] = cfg["series"]
        doc["artifacts"][alias] = artifact

    project_file.write_text(json.dumps(doc), encoding="utf-8")
    return project_file


def test_annual_dataset_series_sparql_reader_and_ordering(tmp_path):
    configs = {
        "orders-2022": {
            "catalogId": "urn:example:commerce:dataset:orders-2022",
            "series": {"id": "urn:example:commerce:series:orders", "edition": "2022", "title": "Annual Orders Series"},
        },
        "orders-2023": {
            "catalogId": "urn:example:commerce:dataset:orders-2023",
            "series": {"id": "urn:example:commerce:series:orders", "edition": "2023", "title": "Annual Orders Series"},
        },
        "orders-2024": {
            "catalogId": "urn:example:commerce:dataset:orders-2024",
            "series": {"id": "urn:example:commerce:series:orders", "edition": "2024", "title": "Annual Orders Series"},
        },
    }
    project = _make_series_project(tmp_path, "annual", configs)
    result = assemble_catalog(project, metadata=COMMERCE / "catalog" / "metadata.example.json",
                              metadata_adapter="example", exports=("dcat", "graph"))
    assert result.report["decision"] == "passed"
    graph = _graph(result)

    dcat = rdflib.Namespace("http://www.w3.org/ns/dcat#")
    series_uri = rdflib.URIRef("urn:example:commerce:series:orders")
    ds22 = rdflib.URIRef("urn:example:commerce:dataset:orders-2022")
    ds23 = rdflib.URIRef("urn:example:commerce:dataset:orders-2023")
    ds24 = rdflib.URIRef("urn:example:commerce:dataset:orders-2024")

    # DCAT 3 DatasetSeries assertion
    assert (series_uri, rdflib.RDF.type, dcat.DatasetSeries) in graph
    assert graph.value(series_uri, dcat.first) == ds22
    assert graph.value(series_uri, dcat.last) == ds24

    # Member inSeries assertions
    assert graph.value(ds22, dcat.inSeries) == series_uri
    assert graph.value(ds23, dcat.inSeries) == series_uri
    assert graph.value(ds24, dcat.inSeries) == series_uri

    # Predecessor assertions
    assert graph.value(ds24, dcat.prev) == ds23
    assert graph.value(ds24, dcat.previousVersion) == ds23
    assert graph.value(ds23, dcat.prev) == ds22
    assert graph.value(ds23, dcat.previousVersion) == ds22
    assert graph.value(ds22, dcat.prev) is None
    assert graph.value(ds22, dcat.previousVersion) is None

    # SPARQL reader verification
    sparql = """
    PREFIX dcat: <http://www.w3.org/ns/dcat#>
    SELECT ?ds ?prev WHERE {
        ?ds dcat:inSeries <urn:example:commerce:series:orders> .
        OPTIONAL { ?ds dcat:prev ?prev }
    }
    """
    rows = {str(r[0]): str(r[1]) if r[1] else None for r in graph.query(sparql)}
    assert rows == {
        str(ds22): None,
        str(ds23): str(ds22),
        str(ds24): str(ds23),
    }


def test_biennial_dataset_series_sparql_reader_and_odcs_annotations(tmp_path):
    odcs_biennial = {
        "orders-cycle-1": {"id": "urn:example:series:orders-cycle", "edition": "2020-2021", "title": "Biennial Orders"},
        "orders-cycle-2": {"id": "urn:example:series:orders-cycle", "edition": "2022-2023", "title": "Biennial Orders"},
        "orders-cycle-3": {"id": "urn:example:series:orders-cycle", "edition": "2024-2025", "title": "Biennial Orders"},
    }
    configs = {
        "orders-cycle-1": {"catalogId": "urn:example:series:dataset:c1"},
        "orders-cycle-2": {"catalogId": "urn:example:series:dataset:c2"},
        "orders-cycle-3": {"catalogId": "urn:example:series:dataset:c3"},
    }
    project = _make_series_project(tmp_path, "biennial", configs, odcs_series=odcs_biennial)
    result = assemble_catalog(project, metadata=COMMERCE / "catalog" / "metadata.example.json",
                              metadata_adapter="example", exports=("dcat", "graph"))
    assert result.report["decision"] == "passed"
    graph = _graph(result)

    dcat = rdflib.Namespace("http://www.w3.org/ns/dcat#")
    series_uri = rdflib.URIRef("urn:example:series:orders-cycle")
    c1 = rdflib.URIRef("urn:example:series:dataset:c1")
    c2 = rdflib.URIRef("urn:example:series:dataset:c2")
    c3 = rdflib.URIRef("urn:example:series:dataset:c3")

    assert (series_uri, rdflib.RDF.type, dcat.DatasetSeries) in graph
    assert graph.value(series_uri, dcat.first) == c1
    assert graph.value(series_uri, dcat.last) == c3
    assert graph.value(c3, dcat.prev) == c2
    assert graph.value(c3, dcat.previousVersion) == c2
    assert graph.value(c2, dcat.prev) == c1
    assert graph.value(c2, dcat.previousVersion) == c1
    assert graph.value(c1, dcat.prev) is None

    # SPARQL reader verification for sequence
    sparql = """
    PREFIX dcat: <http://www.w3.org/ns/dcat#>
    SELECT ?ds ?prev WHERE {
        ?ds dcat:inSeries <urn:example:series:orders-cycle> .
        OPTIONAL { ?ds dcat:previousVersion ?prev }
    }
    """
    rows = {str(r[0]): str(r[1]) if r[1] else None for r in graph.query(sparql)}
    assert rows == {
        str(c1): None,
        str(c2): str(c1),
        str(c3): str(c2),
    }


def test_series_order_and_timestamp_neutrality(tmp_path):
    configs_forward = {
        "ds-2022": {"catalogId": "urn:example:series:ds-2022", "series": {"id": "urn:example:series:neutral", "edition": "2022"}},
        "ds-2023": {"catalogId": "urn:example:series:ds-2023", "series": {"id": "urn:example:series:neutral", "edition": "2023"}},
        "ds-2024": {"catalogId": "urn:example:series:ds-2024", "series": {"id": "urn:example:series:neutral", "edition": "2024"}},
    }
    configs_reversed = {
        "ds-2024": {"catalogId": "urn:example:series:ds-2024", "series": {"id": "urn:example:series:neutral", "edition": "2024"}},
        "ds-2022": {"catalogId": "urn:example:series:ds-2022", "series": {"id": "urn:example:series:neutral", "edition": "2022"}},
        "ds-2023": {"catalogId": "urn:example:series:ds-2023", "series": {"id": "urn:example:series:neutral", "edition": "2023"}},
    }
    proj_a = _make_series_project(tmp_path, "proj_a", configs_forward)
    proj_b = _make_series_project(tmp_path, "proj_b", configs_reversed)

    # Modify file mtimes/timestamps on proj_b to simulate different observation/file times
    import os
    now = 1700000000.0
    os.utime(proj_b, (now, now))
    os.utime(proj_b.parent / "datasets" / "commerce.odcs.json", (now - 10000, now - 10000))

    res_a = assemble_catalog(proj_a, metadata=COMMERCE / "catalog" / "metadata.example.json",
                             metadata_adapter="example", exports=("dcat", "graph"))
    res_b = assemble_catalog(proj_b, metadata=COMMERCE / "catalog" / "metadata.example.json",
                             metadata_adapter="example", exports=("dcat", "graph"))
    assert res_a.report["decision"] == "passed"
    assert res_b.report["decision"] == "passed"

    assert res_a.catalog["series"] == res_b.catalog["series"]
    assert [m["dataset"] for m in res_a.catalog["series"][0]["members"]] == ["ds-2022", "ds-2023", "ds-2024"]
    assert [m["dataset"] for m in res_b.catalog["series"][0]["members"]] == ["ds-2022", "ds-2023", "ds-2024"]

    dcat = rdflib.Namespace("http://www.w3.org/ns/dcat#")
    ga = _graph(res_a)
    gb = _graph(res_b)
    series_triples_a = {(s, p, o) for s, p, o in ga if p in (dcat.first, dcat.last, dcat.prev, dcat.previousVersion, dcat.inSeries) or (s, rdflib.RDF.type, dcat.DatasetSeries) in ga}
    series_triples_b = {(s, p, o) for s, p, o in gb if p in (dcat.first, dcat.last, dcat.prev, dcat.previousVersion, dcat.inSeries) or (s, rdflib.RDF.type, dcat.DatasetSeries) in gb}
    assert series_triples_a == series_triples_b
    assert len(series_triples_a) > 0


def test_public_disclosed_series_graph_reader(tmp_path):
    configs = {
        "ds-2022": {"catalogId": "urn:example:series:ds-2022", "series": {"id": "urn:example:series:public-test", "edition": "2022", "title": "Disclosed Series"}},
        "ds-2023": {"catalogId": "urn:example:series:ds-2023", "series": {"id": "urn:example:series:public-test", "edition": "2023", "title": "Disclosed Series"}},
        "ds-2024": {"catalogId": "urn:example:series:ds-2024", "series": {"id": "urn:example:series:public-test", "edition": "2024", "title": "Disclosed Series"}},
    }
    project = _make_series_project(tmp_path, "disclosed", configs)

    # Case A: Disclose series and only 2023 and 2024 (withhold 2022)
    policy_a = tmp_path / "policy_a.json"
    policy_a.write_text(json.dumps({
        "identifiers": [
            "urn:example:commerce:catalog",
            "urn:example:commerce-project",
            "urn:example:commerce:product",
            "urn:example:commerce-datasets",
            "urn:example:commerce:dataset:daily-revenue",
            "urn:example:series:public-test",
            "urn:example:series:ds-2023",
            "urn:example:series:ds-2024",
        ]
    }), encoding="utf-8")

    res_a = assemble_catalog(project, metadata=COMMERCE / "catalog" / "metadata.example.json",
                             metadata_adapter="example", disclosure_policy=policy_a, exports=("dcat", "graph"))
    assert res_a.report["decision"] == "passed"
    graph_a = _graph(res_a)

    dcat = rdflib.Namespace("http://www.w3.org/ns/dcat#")
    series_uri = rdflib.URIRef("urn:example:series:public-test")
    ds22 = rdflib.URIRef("urn:example:series:ds-2022")
    ds23 = rdflib.URIRef("urn:example:series:ds-2023")
    ds24 = rdflib.URIRef("urn:example:series:ds-2024")

    assert graph_a.value(series_uri, dcat.first) == ds23
    assert graph_a.value(series_uri, dcat.last) == ds24
    assert (ds22, rdflib.RDF.type, dcat.Dataset) not in graph_a
    assert graph_a.value(ds24, dcat.prev) == ds23
    assert graph_a.value(ds24, dcat.previousVersion) == ds23
    assert graph_a.value(ds23, dcat.prev) is None

    # Case B: Series withheld entirely from policy
    policy_b = tmp_path / "policy_b.json"
    policy_b.write_text(json.dumps({
        "identifiers": [
            "urn:example:commerce:catalog",
            "urn:example:commerce-project",
            "urn:example:commerce:product",
            "urn:example:commerce-datasets",
            "urn:example:commerce:dataset:daily-revenue",
            "urn:example:series:ds-2023",
            "urn:example:series:ds-2024",
        ]
    }), encoding="utf-8")
    res_b = assemble_catalog(project, metadata=COMMERCE / "catalog" / "metadata.example.json",
                             metadata_adapter="example", disclosure_policy=policy_b, exports=("dcat", "graph"))
    assert res_b.report["decision"] == "passed"
    graph_b = _graph(res_b)
    assert (series_uri, rdflib.RDF.type, dcat.DatasetSeries) not in graph_b
    assert graph_b.value(ds23, dcat.inSeries) is None


def test_series_negative_cases_missing_tied_contradictory(tmp_path):
    def get_codes(res):
        return [d["code"] for check in res.report.get("checks", []) for d in check.get("diagnostics", [])]

    # 1. Missing edition metadata -> CATALOG-SERIES-ORDER-AMBIGUOUS
    missing_configs = {
        "ds-a": {"catalogId": "urn:example:series:ds-a", "series": {"id": "urn:example:series:neg1"}},
        "ds-b": {"catalogId": "urn:example:series:ds-b", "series": {"id": "urn:example:series:neg1", "edition": "2024"}},
    }
    proj_missing = _make_series_project(tmp_path, "missing", missing_configs)
    res = assemble_catalog(proj_missing, metadata=COMMERCE / "catalog" / "metadata.example.json", metadata_adapter="example")
    assert res.report["decision"] == "failed"
    assert "CATALOG-SERIES-ORDER-AMBIGUOUS" in get_codes(res)

    # 2. Tied edition metadata -> CATALOG-SERIES-ORDER-AMBIGUOUS
    tied_configs = {
        "ds-a": {"catalogId": "urn:example:series:ds-a", "series": {"id": "urn:example:series:neg2", "edition": "2024"}},
        "ds-b": {"catalogId": "urn:example:series:ds-b", "series": {"id": "urn:example:series:neg2", "edition": "2024"}},
    }
    proj_tied = _make_series_project(tmp_path, "tied", tied_configs)
    res = assemble_catalog(proj_tied, metadata=COMMERCE / "catalog" / "metadata.example.json", metadata_adapter="example")
    assert res.report["decision"] == "failed"
    assert "CATALOG-SERIES-ORDER-AMBIGUOUS" in get_codes(res)

    # 3. Contradictory edition formats -> CATALOG-SERIES-CONFLICT
    contra_configs = {
        "ds-a": {"catalogId": "urn:example:series:ds-a", "series": {"id": "urn:example:series:neg3", "edition": "2024"}},
        "ds-b": {"catalogId": "urn:example:series:ds-b", "series": {"id": "urn:example:series:neg3", "edition": "118th Congress"}},
    }
    proj_contra = _make_series_project(tmp_path, "contradictory", contra_configs)
    res = assemble_catalog(proj_contra, metadata=COMMERCE / "catalog" / "metadata.example.json", metadata_adapter="example")
    assert res.report["decision"] == "failed"
    assert "CATALOG-SERIES-CONFLICT" in get_codes(res)

    # 4. Conflicting series titles -> CATALOG-SERIES-CONFLICT
    title_configs = {
        "ds-a": {"catalogId": "urn:example:series:ds-a", "series": {"id": "urn:example:series:neg4", "edition": "2023", "title": "Title Alpha"}},
        "ds-b": {"catalogId": "urn:example:series:ds-b", "series": {"id": "urn:example:series:neg4", "edition": "2024", "title": "Title Beta"}},
    }
    proj_titles = _make_series_project(tmp_path, "titles", title_configs)
    res = assemble_catalog(proj_titles, metadata=COMMERCE / "catalog" / "metadata.example.json", metadata_adapter="example")
    assert res.report["decision"] == "failed"
    assert "CATALOG-SERIES-CONFLICT" in get_codes(res)

    # 5. Conflicting project registration and ODCS declaration -> CATALOG-SERIES-CONFLICT
    odcs_conflict = {
        "orders-conflict": {"id": "urn:example:series:odcs-id", "edition": "2024"}
    }
    proj_reg_conflict = {
        "orders-conflict": {
            "object": "orders-conflict",
            "catalogId": "urn:example:series:orders-conflict",
            "series": {"id": "urn:example:series:reg-id", "edition": "2024"},
        }
    }
    proj_conf = _make_series_project(tmp_path, "conflict", proj_reg_conflict, odcs_series=odcs_conflict)
    res = assemble_catalog(proj_conf, metadata=COMMERCE / "catalog" / "metadata.example.json", metadata_adapter="example")
    assert res.report["decision"] == "failed"
    assert "CATALOG-SERIES-CONFLICT" in get_codes(res)

