"""Check the example catalogs against the rules in docs/standards/data.md that a tool can decide.

examples/hard-cases is left out. It copies real publishers' metadata, gaps included, to test
that screens cope with it.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
import re
from typing import Any

import pytest

from ddk.documents import parse_json

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "examples"
PROJECTS = sorted(
    path for path in EXAMPLES.rglob("project.ddk.json") if "hard-cases" not in path.relative_to(EXAMPLES).parts
)
ORIGINS = {"publisher", "third_party", "rule", "human", "model"}
ROLES = {"original", "source_record", "derived", "application", "evidence"}


def _read(path: Path) -> dict[str, Any]:
    return parse_json(path.read_bytes())


def _datasets() -> Iterator[tuple[str, str, dict[str, Any], dict[str, Any]]]:
    """Yield the label, project, registration and schema object of every registered dataset."""
    for project in PROJECTS:
        for alias, entry in _read(project)["artifacts"].items():
            if entry["kind"] != "dataset":
                continue
            contract = _read(project.parent / entry["path"])
            (table,) = [item for item in contract["schema"] if entry["object"] in (item.get("id"), item["name"])]
            name = project.parent.relative_to(EXAMPLES).as_posix()
            yield f"{name}/{alias}", name, entry, table


DATASETS = list(_datasets())
every_dataset = pytest.mark.parametrize(
    ("name", "entry", "table"), [(project, entry, table) for _, project, entry, table in DATASETS],
    ids=[label for label, *_ in DATASETS],
)


def _columns(properties: list[dict[str, Any]], parent: str = "") -> Iterator[tuple[str, dict[str, Any]]]:
    for column in properties:
        path = f"{parent}{column['name']}"
        yield path, column
        yield from _columns(column.get("properties", []), f"{path}.")
        yield from _columns(column.get("items", {}).get("properties", []), f"{path}[].")


def _described(column: dict[str, Any], folder: Path) -> bool:
    """A column can take its description from a definition file that it links to."""
    if column.get("description", "").strip():
        return True
    links = [item["url"] for item in column.get("authoritativeDefinitions", []) if item["type"] == "definition"]
    return any((folder / link).is_file() and _read(folder / link).get("description", "").strip() for link in links)


def test_the_examples_are_found() -> None:
    assert {label.split("/")[0] for label, *_ in DATASETS} == {"commerce", "layered", "nested"}


@every_dataset
def test_identity_is_an_absolute_name_that_can_stay_the_same(name: str, entry: dict, table: dict) -> None:
    """D3."""
    identity = entry["catalogId"]
    assert re.fullmatch(r"[a-z][a-z0-9+.-]*:[^\s]+", identity), "Use an absolute URI"
    assert not re.search(r"\.(?:json|csv|parquet)$|[:/@]v?\d+(?:\.\d+)+$", identity), "Leave out file names and versions"


@every_dataset
def test_one_row_is_described_and_identified(name: str, entry: dict, table: dict) -> None:
    """D8 and D9."""
    assert table.get("dataGranularityDescription", "").strip(), "Say what one row is"
    keys = [path for path, column in _columns(table["properties"]) if column.get("primaryKey")]
    declared = [item["value"] for item in table.get("customProperties", [])
                if (item.get("vendor"), item["property"]) == ("ddk", "rowIdentity")]
    assert bool(keys) != bool(declared), "Use primaryKey or rowIdentity, not both"
    names = {column["name"] for column in table["properties"]}
    assert all(set(value) <= names for value in declared), "rowIdentity names a column that does not exist"


@every_dataset
def test_columns_are_described_and_labels_are_short(name: str, entry: dict, table: dict) -> None:
    """D7 and D10."""
    columns = list(_columns(table["properties"]))
    missing = [path for path, column in columns if not _described(column, (EXAMPLES / name / entry["path"]).parent)]
    long = [path for path, column in columns if len(column.get("businessName", "")) > 60]
    assert not missing, f"Describe these columns: {missing}"
    assert not long, f"Shorten these labels to 60 characters: {long}"


@every_dataset
def test_role_and_origin_are_stated(name: str, entry: dict, table: dict) -> None:
    """D14, D15 and D16."""
    assert entry.get("role") in ROLES
    assert entry.get("origin") in ORIGINS
    if entry["role"] == "original":
        assert entry["origin"] in {"publisher", "third_party"}
    if entry["origin"] == "model":
        assert {"id", "version", "configurationSha256", "review"} <= set(entry.get("model", {}))


@pytest.mark.parametrize("project", PROJECTS, ids=lambda path: path.parent.relative_to(EXAMPLES).as_posix())
def test_connections_say_what_they_mean_and_why_rows_may_not_match(project: Path) -> None:
    """D22 and D25."""
    for link in _read(project).get("catalog", {}).get("relationships", []):
        assert len(link["meaning"].split()) >= 4 and link["meaning"].endswith("."), f"Write a sentence: {link['meaning']}"
        if link["resolution"] == "unresolved_allowed":
            assert link.get("unresolvedReason"), f"Say why rows may not match: {link['id']}"
