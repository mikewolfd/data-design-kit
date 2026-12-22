"""Check the proposed rules in docs/standards/data.md: short titles and the optional policies.

The commerce example keeps its own smaller policy, because other tests add these rules to a
copy of it and check what happens without them.

To drop the title rule, delete its test. To drop the policies, delete the other test and the
``data-standard`` policy of each example. As in ``test_data_standard.py``, examples/hard-cases
is left out because it copies real publishers' metadata.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from ddk.core import check_project
from ddk.documents import parse_json

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
TITLE_LIMIT = 48
CONTRACTS = sorted(
    path for path in EXAMPLES.rglob("*.od[cp]s.json") if "hard-cases" not in path.relative_to(EXAMPLES).parts
)


def _read(path: Path) -> dict[str, Any]:
    return parse_json(path.read_bytes())


@pytest.mark.parametrize("path", CONTRACTS, ids=lambda path: path.relative_to(EXAMPLES).as_posix())
def test_d6_titles_are_short(path: Path) -> None:
    contract = _read(path)
    titles = [contract["name"], *(table.get("businessName", "") for table in contract.get("schema", []))]
    assert [title for title in titles if len(title) > TITLE_LIMIT] == []


@pytest.mark.parametrize(("example", "policy", "datasets", "contracts"), [
    ("layered", "data-standard",
     {"/capture/station-files", "/source/readings", "/resolved/stations", "/product/station-summary"}, 8),
    ("nested", "data-standard", {"register"}, 2),
])
def test_examples_turn_on_the_optional_policies(
    example: str, policy: str, datasets: set[str], contracts: int
) -> None:
    project = EXAMPLES / example / "project.ddk.json"
    rules = _read(project.parent / _read(project)["artifacts"][policy]["path"])["rules"]
    assert {rule["dataset"] for rule in rules if rule["check"] == "row-identity"} == datasets
    assert "prose-no-decaying-facts" in {rule["check"] for rule in rules}

    report = check_project(project)
    results = {item["subject"]: item["status"] for item in report["checks"] if item["group"] == "core.policies"}
    assert {results[f"{policy}/rule/{rule['id']}"] for rule in rules} == {"passed"}
    # A policy in the wrong project passes without looking at anything, so count what it read.
    assert report["metadata"]["statusVocabulary"][f"{policy}/rule/known-status"]["checkedArtifacts"] == contracts
