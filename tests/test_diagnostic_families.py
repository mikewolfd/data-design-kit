"""Keep DDK-RESULT-005 in the specification in step with the codes that DDK can report."""

from __future__ import annotations

import ast
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
CODE = re.compile(r"[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+")
# Names of requirements and of conformance cases have the same form, but they are not errors.
NOT_ERRORS = {"DDK", "CASE"}


def _emitted() -> dict[str, str]:
    """Map each family to one code that uses it."""
    found = {}
    for path in sorted((ROOT / "src" / "ddk").rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and CODE.fullmatch(node.value):
                found.setdefault(node.value.split("-")[0], node.value)
    return {family: code for family, code in found.items() if family not in NOT_ERRORS}


def test_the_specification_lists_every_family() -> None:
    text = (ROOT / "docs" / "specification.md").read_text(encoding="utf-8")
    section = text.split('<a id="DDK-RESULT-005"></a>')[1].split("\n### 13.1")[0]
    listed = set(re.findall(r"`([A-Z]+)` for ", section))
    assert {"DOC", "CATALOG"} <= listed
    missing = {family: code for family, code in _emitted().items() if family not in listed}
    assert not missing, f"Add these families to DDK-RESULT-005, or reuse a listed one: {missing}"
