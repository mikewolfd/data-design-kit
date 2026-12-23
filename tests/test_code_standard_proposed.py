"""Check the proposed Python rules C18 and C19 in docs/standards/code.md.

Both rules are for new code. The files in tests/baselines/ list the older code
that does not meet them yet, and nothing may be added there. Code that is fixed
or removed must leave its list, so a list only gets shorter.

To drop a rule, delete its test and its baseline file.
"""

from __future__ import annotations

import ast
from collections import Counter
from collections.abc import Iterator
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "ddk"
BASELINES = ROOT / "tests" / "baselines"

# C19 keeps ValueError for a programming mistake. Name the function here with how
# often it raises ValueError and what the caller did wrong.
PROGRAMMING_MISTAKES: dict[str, tuple[int, str]] = {
    "adapters/docspec.py:DocSpecAdapter.__init__": (4, "A limit, mapping profile or process option is invalid."),
    "adapters/docspec.py:DocSpecAdapter.export_nquads": (1, "The column argument is empty."),
    "adapters/docspec.py:DocSpecAdapter.managed": (1, "The adapter was built with redaction."),
    "adapters/docspec.py:DocSpecAdapter.managed_job": (1, "The adapter was built with redaction."),
    "adapters/docspec.py:DocSpecAdapter.publication_intent": (1, "The adapter was built with redaction."),
    "adapters/docspec.py:DocSpecAdapter.read_job_witness": (1, "The byte limit argument is invalid."),
    "adapters/docspec.py:DocSpecAdapter.read_version": (1, "The byte limit argument is invalid."),
    "adapters/docspec_stream.py:ExactVersionStream.__enter__": (2, "The stream was entered twice, or uses redaction."),
    "adapters/docspec_stream.py:ExactVersionStream.__next__": (1, "The stream was read before it was entered."),
    "adapters/docspec_stream.py:StreamLimits.__post_init__": (3, "A limit is invalid."),
    "adapters/native.py:SecretRedaction.__init__": (1, "A secret is empty or is not text."),
    "adapters/native.py:run_bounded": (1, "A limit is invalid."),
    "adapters/native_worker.py:main": (2, "DDK started its own worker with the wrong arguments."),
    "catalog.py:assemble_catalog": (1, "Private artifacts were requested without a public audience."),
    "evidence_locations.py:EvidenceDirectory.__post_init__": (1, "The captured root is not an absolute path."),
    "federation_ontology.py:build_ontology_slices": (1, "The size argument is out of range."),
    "impact.py:impact_projects": (2, "Only one of two catalogs was passed."),
    "inventory.py:ProjectInventory.__init__": (1, "A limit is invalid."),
    "managed_observe.py:managed_observe": (1, "No target was passed."),
    "odcs_sql_counters.py:compile_odcs_quality_counters": (2, "The schema is not a dictionary, or the table name is empty."),
    "odcs_sql_counters.py:compile_relationship_join_metrics_queries": (1, "The catalog is not a dictionary."),
    "publication.py:_validate_max_workers": (1, "The worker count is invalid."),
    "publication.py:dry_run_remote_publication": (2, "The check options contradict each other."),
    "publication.py:publish_and_verify_remote_publication": (4, "The check options contradict each other."),
    "publication.py:verify_http_consumer_readback": (3, "The check options contradict each other."),
    "quality.py:QualityEvaluator.evaluate": (1, "Two ways to set the limits were used together."),
    "results.py:ReportBuilder.add": (5, "DDK code recorded a check that contradicts itself."),
}

Function = ast.FunctionDef | ast.AsyncFunctionDef


def _functions(node: ast.AST, prefix: str = "") -> Iterator[tuple[str, Function]]:
    """Yield each function with its full name, such as ``Reader.open`` or ``load.inner``."""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            yield prefix + child.name, child
            yield from _functions(child, f"{prefix}{child.name}.<locals>.")
        elif isinstance(child, ast.ClassDef):
            yield from _functions(child, f"{prefix}{child.name}.")
        else:
            yield from _functions(child, prefix)


def _is_static(function: Function) -> bool:
    return any(isinstance(item, ast.Name) and item.id == "staticmethod" for item in function.decorator_list)


def untyped_public_functions(tree: ast.AST) -> Counter[str]:
    """C18. Public functions that miss an argument type or a result type."""
    found: Counter[str] = Counter()
    for name, function in _functions(tree):
        if "<locals>" in name or any(part.startswith("_") for part in name.split(".")):
            continue
        arguments = [*function.args.posonlyargs, *function.args.args]
        if "." in name and not _is_static(function):
            arguments = arguments[1:]
        arguments += function.args.kwonlyargs
        arguments += [item for item in (function.args.vararg, function.args.kwarg) if item]
        if function.returns is None or any(item.annotation is None for item in arguments):
            found[name] += 1
    return found


def plain_value_errors(tree: ast.AST) -> Counter[str]:
    """C19. How often each function raises ValueError itself, which has no code."""
    found: Counter[str] = Counter()

    def visit(node: ast.AST, scope: str) -> None:
        for child in ast.iter_child_nodes(node):
            inside = scope
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                inside = child.name if scope == "<module>" else f"{scope}.{child.name}"
            elif isinstance(child, ast.Raise):
                error = child.exc.func if isinstance(child.exc, ast.Call) else child.exc
                if isinstance(error, ast.Name) and error.id == "ValueError":
                    found[scope] += 1
            visit(child, inside)

    visit(tree, "<module>")
    return found


CHECKS = {"C18-untyped-public-functions": untyped_public_functions, "C19-plain-value-errors": plain_value_errors}


def _current(rule: str) -> dict[str, int]:
    return {
        f"{path.relative_to(SOURCE).as_posix()}:{name}": count
        for path in sorted(SOURCE.rglob("*.py"))
        for name, count in sorted(CHECKS[rule](ast.parse(path.read_text(encoding="utf-8"))).items())
    }


def _compare(current: dict[str, int], known: dict[str, int]) -> tuple[list[str], list[str]]:
    """Return what is new, and what the baseline still lists although it is fixed."""
    names = sorted(current.keys() | known.keys())
    return ([name for name in names if current.get(name, 0) > known.get(name, 0)],
            [name for name in names if current.get(name, 0) < known.get(name, 0)])


@pytest.mark.parametrize("rule", CHECKS)
def test_new_code_meets_the_rule(rule: str) -> None:
    current = _current(rule)
    if rule.startswith("C19"):
        wrong = sorted(name for name, (count, _) in PROGRAMMING_MISTAKES.items() if current.get(name, 0) != count)
        assert not wrong, f"These no longer match PROGRAMMING_MISTAKES. Use a coded error, or correct the entry: {wrong}"
        current = {name: count for name, count in current.items() if name not in PROGRAMMING_MISTAKES}
    known = json.loads((BASELINES / f"{rule}.json").read_text(encoding="utf-8"))
    new, fixed = _compare(current, known)
    assert not new, f"New code breaks {rule}. Fix it; do not add it to the baseline: {new}"
    assert not fixed, f"These improved. Lower or remove them in tests/baselines/{rule}.json: {fixed}"


@pytest.mark.parametrize(("source", "expected"), [
    ("def a(x: int) -> int: ...", {}),
    ("def a(x) -> int: ...", {"a": 1}),
    ("def a(x: int): ...", {"a": 1}),
    ("def a(*rest, **more) -> None: ...", {"a": 1}),
    ("def _a(x): ...", {}),
    ("class A:\n def b(self) -> None: ...", {}),
    ("class A:\n @staticmethod\n def b(x) -> None: ...", {"A.b": 1}),
    ("class _A:\n def b(self, x): ...", {}),
    ("def a() -> None:\n def b(x): ...", {}),
    ("async def a(): ...", {"a": 1}),
])
def test_finds_missing_types(source: str, expected: dict[str, int]) -> None:
    assert untyped_public_functions(ast.parse(source)) == expected


@pytest.mark.parametrize(("source", "expected"), [
    ("def a():\n raise ValueError('x')", {"a": 1}),
    ("def a():\n raise ValueError", {"a": 1}),
    ("def a():\n if 1:\n  raise ValueError('x')\n raise ValueError('y')", {"a": 2}),
    ("class A:\n def b(self):\n  raise ValueError('x')", {"A.b": 1}),
    ("def a():\n raise DocumentError('DOC-X', 'x', 'y')", {}),
    ("def a():\n try: ...\n except ValueError: raise", {}),
])
def test_finds_plain_value_errors(source: str, expected: dict[str, int]) -> None:
    assert plain_value_errors(ast.parse(source)) == expected


def test_a_baseline_only_gets_shorter() -> None:
    assert _compare({"a": 2, "b": 1}, {"a": 1, "c": 1}) == (["a", "b"], ["c"])
