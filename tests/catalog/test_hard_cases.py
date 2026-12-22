"""Independent expectations for the hard-case example, stated from the publishers' own metadata."""

from collections import Counter
import json
from pathlib import Path

import pytest

from ddk.catalog import assemble_catalog

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE = ROOT / "examples" / "hard-cases"
FIXTURE = ROOT / "viewer" / "fixtures" / "applications" / "hard-cases"
DETAILS = "urn:ddk:catalog:assembly"


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    output = tmp_path_factory.mktemp("hard-cases") / "out"
    result = assemble_catalog(EXAMPLE / "project.ddk.json", output=output,
                              disclosure_policy=EXAMPLE / "disclosure.json")
    assert result.report["decision"] == "passed", result.report
    return result.catalog, output


def _dataset(catalog, alias):
    return next(row for row in catalog["datasets"] if row["alias"] == alias)


def _fields(catalog, alias):
    return catalog["extensions"][DETAILS]["datasetDefinitions"][alias].get("properties", [])


def _content(catalog):
    # `files` holds the report's digest, and the report names the Python and library versions used.
    return {key: value for key, value in catalog.items() if key != "files"}


def test_viewer_copy_matches_the_example(built):
    _, output = built
    rebuilt, copied = (json.loads((root / "catalog.ddk.json").read_bytes()) for root in (output, FIXTURE))
    assert _content(rebuilt) == _content(copied)


def test_wide_tables_keep_every_column(built):
    catalog, _ = built
    assert {alias: len(_fields(catalog, alias)) for alias in ("covid19", "out-censusdp1tract-counties", "budget")} == {
        "covid19": 700, "out-censusdp1tract-counties": 196, "budget": 72,
    }


def test_missing_metadata_stays_missing(built):
    catalog, _ = built
    assert [row["alias"] for row in catalog["datasets"] if not row.get("description")] == ["ncei-0086075"]
    for alias in ("covid19", "budget", "birdstrikes", "movies"):
        assert not any(field.get("description") for field in _fields(catalog, alias)), alias
    assert _fields(catalog, "earthquakes") == []
    assert all(field.get("description") for field in _fields(catalog, "penguins"))


def test_long_titles_are_not_shortened(built):
    catalog, _ = built
    lengths = {row["alias"]: len(row["title"]) for row in catalog["datasets"] if len(row["title"]) > 200}
    assert lengths == {"ncei-0086075": 238, "ncei-0309698": 373, "ncei-0317930": 373,
                       "ncei-0319062": 378, "ncei-0315508": 431}


def test_connections_cover_hub_composite_shared_source_series_and_isolated(built):
    catalog, _ = built
    links = catalog["relationships"]
    incoming = Counter(row["target"]["dataset"] for row in links)
    assert len(links) == 36
    assert incoming["core-eia-codes-energy-sources"] == 13
    composite = next(row for row in links if row["source"]["dataset"] == "core-eia860-assn-boiler-generator")
    assert composite["target"]["dataset"] == "core-eia860-scd-generators"
    assert [path[0]["field"] for path in composite["source"]["paths"]] == ["plant_id_eia", "generator_id", "report_date"]

    inputs = Counter(port["dataset"] for product in catalog["products"] for port in product["ports"]
                     if port["direction"] == "input")
    assert inputs["source-eia860"] >= 2 and inputs["source-eia923"] >= 2

    series, = catalog["series"]
    assert [row["edition"] for row in series["members"]] == ["PC2406", "PC2503", "PC2601"]

    linked = {end["dataset"] for row in links for end in (row["source"], row["target"])}
    assert "penguins" not in linked | set(inputs) | {row["dataset"] for row in series["members"]}


def test_example_has_no_row_or_run_evidence(built):
    catalog, _ = built
    assert all(catalog[key] == [] for key in ("versions", "representations", "releases", "runs", "checks", "sources"))
