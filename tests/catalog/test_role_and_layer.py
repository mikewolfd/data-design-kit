"""Role, layer and who made the values (DDK-CATALOG-003). Expectations come from the edited declarations."""

from hashlib import sha256
import json
from pathlib import Path
import re
import shutil

import pytest

from ddk.catalog import assemble_catalog
from ddk.catalog_access import serve_catalog_browse
from ddk.catalog_descriptions import (
    EVIDENCE_PURPOSE, LAYERS, NOT_STATED, WHO_MADE, WHO_MADE_UNSTATED, dataset_layer, who_made,
)
from ddk.core import check_project

ROOT = Path(__file__).resolve().parents[2]
LAYERED = ROOT / "examples" / "layered"


def _layered(tmp_path):
    target = tmp_path / "layered"
    shutil.copytree(LAYERED, target)
    return target


def _edit(path, change):
    value = json.loads(path.read_bytes())
    change(value)
    path.write_text(json.dumps(value), encoding="utf-8")


def _found(report, code):
    return [(check["status"], check["required"], item["message"]) for check in report["checks"]
            for item in check["diagnostics"] if item["code"] == code]


def test_a_layer_is_stated_once_and_a_conflict_names_every_place(tmp_path):
    layered = _layered(tmp_path)
    dataset = layered / "product/summary.odcs.json"
    root = layered / "answers.ddk.json"  # the import alias is the folder that readers see
    root.write_text(json.dumps({
        "specVersion": "0.1", "kind": "project", "id": "urn:example:answers", "version": "1.0.0", "artifacts": {},
        "imports": {"answers": {"path": "product/project.ddk.json"}}, "requiredChecks": ["core.documents", "core.references", "core.datasets", "core.policies"],
    }), encoding="utf-8")
    _edit(layered / "product/project.ddk.json", lambda value: value["artifacts"]["station-summary"].update(layer="answers"))
    _edit(dataset, lambda value: value["schema"][0].update(tags=["layer:answers"]))
    agreed = check_project(root)
    assert (agreed["decision"], _found(agreed, "CATALOG-LAYER-CONFLICT")) == ("passed", [])

    _edit(layered / "product/project.ddk.json", lambda value: value["artifacts"]["station-summary"].update(layer="linked"))
    _edit(dataset, lambda value: value["schema"][0].update(tags=["layer:source"]))
    report = check_project(root)
    (status, required, message), = _found(report, "CATALOG-LAYER-CONFLICT")
    assert (status, required, report["decision"]) == ("failed", True, "failed")
    for place in ("field `layer` says `linked`", "folder `answers/` says `answers`", "tag `layer:source` says `source`"):
        assert place in message

    _edit(layered / "product/project.ddk.json", lambda value: value["artifacts"]["station-summary"].update(layer="gold"))
    assert _found(check_project(root), "DOC-SCHEMA")


def test_a_missing_role_is_reported_and_the_graph_says_not_stated(tmp_path):
    rdflib = pytest.importorskip("rdflib")
    layered = _layered(tmp_path)
    _edit(layered / "product/project.ddk.json", lambda value: value["artifacts"]["station-summary"].pop("role"))
    result = assemble_catalog(layered / "project.ddk.json", exports=("dcat", "graph"))
    assert result.report["decision"] == "passed"
    (status, required, message), = _found(result.report, "CATALOG-ROLE-MISSING")
    assert (status, required) == ("unknown", False) and "product/station-summary" in message
    graph = rdflib.Graph().parse(data=result.companions["discovery.graph.jsonld"], format="json-ld")
    themes = {str(graph.value(theme, rdflib.SKOS.prefLabel)) for theme in graph.objects(
        rdflib.URIRef("urn:example:layered:dataset:station-summary"), rdflib.DCAT.theme)}
    assert "not stated" in themes


@pytest.mark.parametrize("dataset", [
    {"alias": "bill-sections", "role": "derived"}, {"alias": "text-body", "role": "source_record"},
    {"alias": "log", "role": "evidence", "origin": "publisher"}, {"alias": "app", "role": "application"},
    {"alias": "source"}, {"alias": "a", "tags": ["layer:gold"]}, {"alias": "a", "contract": None},
])
def test_a_layer_is_never_guessed(dataset):
    assert dataset_layer(dataset) is None


def test_a_stated_layer_is_read_from_the_field_then_the_folder_then_a_tag():
    assert dataset_layer({"alias": "source/a", "layer": "linked", "tags": ["layer:answers"]}) == "linked"
    assert dataset_layer({"alias": "source/a", "tags": ["layer:answers"]}) == "source"
    assert dataset_layer({"alias": "a", "contract": {"tags": ["layer:answers"]}}) == "answers"


def test_assistants_get_the_sentence_people_see_and_nothing_is_guessed(tmp_path):
    layered = _layered(tmp_path)
    _edit(layered / "product/project.ddk.json", lambda value: [
        value["artifacts"]["station-summary"].pop(key) for key in ("role", "origin")])
    result = assemble_catalog(layered / "project.ddk.json")
    output = tmp_path / "catalog"
    for name, data in result.artifacts.items():
        path = output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    browse = serve_catalog_browse(output, expected_lock_sha256=sha256(result.artifacts["catalog.lock.json"]).hexdigest())
    rows = {row["alias"]: row for row in browse["datasets"]}
    summary, stations = rows["product/station-summary"], rows["resolved/stations"]
    assert (summary["role"], summary["layer"], summary["origin"]) == (NOT_STATED,) * 3
    assert summary["whoMadeTheValues"] == WHO_MADE_UNSTATED
    assert stations["origin"] == "model"
    assert stations["whoMadeTheValues"].startswith("Some or all values come from a computer model")


def test_the_viewer_and_ddk_say_the_same_thing():
    source = (ROOT / "viewer/style-guide/src/data/made.ts").read_text(encoding="utf-8")
    block = source[source.index("sentences"):source.index("};")]
    assert dict(re.findall(r"^  (\w+): '(.*)',$", block, re.MULTILINE)) == WHO_MADE
    assert f"unstated = '{WHO_MADE_UNSTATED}'" in source and f"evidence = '{EVIDENCE_PURPOSE}'" in source
    assert who_made({"origin": "rule", "role": "evidence"}) == f"{WHO_MADE['rule']}. {EVIDENCE_PURPOSE}"
    assert "“magic”" in who_made({"origin": "magic"})
    layers = (ROOT / "viewer/src/lib/dataset-layer.ts").read_text(encoding="utf-8")
    assert re.findall(r"'(\w+)'", layers[layers.index("LAYER_ORDER"):layers.index("] as const")]) == list(LAYERS)
