"""Check the Python rules in docs/standards/code.md that a tool can decide.

Each allowance names one function and says why the rule does not apply there.
An allowance that nothing uses any more fails too, so the lists stay honest.
"""

from __future__ import annotations

import ast
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
import re
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "ddk"

OPTIONAL_PACKAGES = {"mcp", "rdflib", "duckdb", "boto3"}
CLOCKS = {"datetime.now", "datetime.utcnow", "datetime.today", "date.today", "time.time", "time.time_ns"}
PROCESSES = {"subprocess.run", "subprocess.Popen", "subprocess.call", "subprocess.check_call",
             "subprocess.check_output", "os.system", "os.popen"}

JSON_ALLOWED = {
    "documents.py:parse_json": "This is the exact reader.",
    "documents.py:json_dumps": "This is the exact writer.",
    "documents.py:_json_dumps_decimal": "This is the exact writer.",
    "adapters/native.py:__init__": "Escapes a secret so its JSON form can be redacted too.",
    "catalog.py:scan": "Escapes a string so its JSON form can be searched for.",
    "catalog_graph.py:_yaml": "Quotes one YAML string.",
    "catalog_graph.py:_yaml_key": "Quotes one YAML string.",
    "catalog_mcp.py:_ontology_json": "Writes the ddk-exact-json-v1 transport, which has its own number form.",
    "catalog_mcp.py:call_tool": "Quotes one field name for display.",
    "docspec_file_inputs.py:parquet_directory_identity": "Must reproduce DocSpec's own inventory digest byte for byte.",
    "external_descriptor.py:canonical_json_sha256": "The indentation is part of the published digest.",
    "federation_ontology.py:_path_label": "Quotes one field name for display.",
    "publication.py:_preset_wire_bytes": "Measures the viewer's exact number form.",
}
CLOCK_ALLOWED = {
    "adapters/docspec.py:_now": "Records when a native program really ran.",
    "publication.py:build_external_generation_bundle": "Default when the caller gives no observed_at.",
    "publication.py:dry_run_remote_publication": "Default when the caller gives no observed_at.",
    "publication.py:publish_and_verify_remote_publication": "Default when the caller gives no observed_at.",
    "source_gaps.py:compute_source_gaps": "Default when the caller gives no observation_time.",
}
PROCESS_ALLOWED = {
    "adapters/native.py:run_bounded": "This is the shared bounded runner.",
    "adapters/docspec_stream.py:__enter__": "Streams under its own deadline and byte limit.",
    "catalog_query.py:__init__": "A reused worker; every call has a deadline and a response limit.",
}
MUTABLE_ALLOWED = {
    "external_descriptor.py:RemoteHttpResponse": "An open connection that records when it is closed, not a data record.",
}


def _name(node: ast.AST) -> str:
    """Return a dotted name such as ``json.loads``, or an empty string."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if not isinstance(node, ast.Name):
        return ""
    return ".".join([node.id, *reversed(parts)])


def _short(name: str) -> str:
    return ".".join(name.split(".")[-2:])


def _imported_names(tree: ast.AST) -> dict[str, str]:
    """Map local names back to what they were imported from, so an alias cannot hide a call."""
    names = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for item in node.names:
                if item.asname:
                    names[item.asname] = item.name
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            for item in node.names:
                names[item.asname or item.name] = f"{node.module}.{item.name}"
    return names


def _walk(node: ast.AST, scope: str = "<module>") -> Iterator[tuple[str, ast.AST]]:
    """Yield every node with the name of the function that holds it."""
    for child in ast.iter_child_nodes(node):
        yield scope, child
        inside = child.name if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) else scope
        yield from _walk(child, inside)


def _calls(tree: ast.AST) -> Iterator[tuple[str, str, ast.Call]]:
    imported = _imported_names(tree)
    for scope, node in _walk(tree):
        if isinstance(node, ast.Call) and (name := _name(node.func)):
            first, _, rest = name.partition(".")
            full = imported.get(first, first)
            yield scope, f"{full}.{rest}" if rest else full, node


def _module_imports(tree: ast.Module) -> Iterator[tuple[int, int, str]]:
    """Yield (line, relative level, module) for imports that run when the module loads."""
    pending = list(tree.body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue
        if isinstance(node, ast.If) and _name(node.test) in {"TYPE_CHECKING", "typing.TYPE_CHECKING"}:
            pending.extend(node.orelse)
            continue
        if isinstance(node, ast.Import):
            yield from ((node.lineno, 0, item.name) for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            yield node.lineno, node.level, node.module or ""
            yield from ((node.lineno, node.level, f"{node.module or ''}.{item.name}".strip(".")) for item in node.names)
        pending.extend(ast.iter_child_nodes(node))


def optional_imports(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C11."""
    for line, level, module in _module_imports(tree):
        if not level and module.split(".")[0] in OPTIONAL_PACKAGES:
            yield "<module>", line


def adapter_imports(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C12."""
    for line, level, module in _module_imports(tree):
        if module.split(".")[:1 if level else 2] == (["adapters"] if level else ["ddk", "adapters"]):
            yield "<module>", line


def plain_json(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C13."""
    for scope, name, node in _calls(tree):
        if name in {"json.load", "json.loads", "json.dump", "json.dumps"}:
            yield scope, node.lineno


def unbounded_processes(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C15."""
    for scope, name, node in _calls(tree):
        if name in PROCESSES:
            yield scope, node.lineno


def shell_commands(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C15, with no allowances."""
    for scope, name, node in _calls(tree):
        shell = any(item.arg == "shell" and not (isinstance(item.value, ast.Constant) and item.value.value is False)
                    for item in node.keywords)
        text = name in PROCESSES and node.args and isinstance(node.args[0], (ast.Constant, ast.JoinedStr))
        if shell or text or name in {"os.system", "os.popen"}:
            yield scope, node.lineno


def mutable_records(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C16."""
    imported = _imported_names(tree)
    for node in ast.walk(tree):
        if not isinstance(node, ast.ClassDef):
            continue
        for mark in node.decorator_list:
            call = mark if isinstance(mark, ast.Call) else None
            name = _name(call.func if call else mark)
            if imported.get(name, name).split(".")[-1] != "dataclass":
                continue
            if not any(item.arg == "frozen" and isinstance(item.value, ast.Constant) and item.value.value is True
                       for item in (call.keywords if call else ())):
                yield node.name, node.lineno


def clock_reads(tree: ast.Module) -> Iterator[tuple[str, int]]:
    """C17."""
    for scope, name, node in _calls(tree):
        if _short(name) in CLOCKS:
            yield scope, node.lineno


Rule = Callable[[ast.Module], Iterator[tuple[str, int]]]
RULES: dict[str, tuple[Rule, Mapping[str, str], str]] = {
    "C11": (optional_imports, {}, "Import optional packages inside the function that needs them."),
    "C12": (adapter_imports, {}, "Import adapters inside the function that assembles the service."),
    "C13": (plain_json, JSON_ALLOWED, "Use parse_json and json_dumps from ddk.documents."),
    "C15": (unbounded_processes, PROCESS_ALLOWED, "Use run_bounded from ddk.adapters.native."),
    "C15 shell": (shell_commands, {}, "Pass a list of arguments, never a shell command."),
    "C16": (mutable_records, MUTABLE_ALLOWED, "Use @dataclass(frozen=True)."),
    "C17": (clock_reads, CLOCK_ALLOWED, "Take the observed time as an argument."),
}


@pytest.mark.parametrize("rule", RULES)
def test_source_follows_the_code_standard(rule: str) -> None:
    check, allowed, advice = RULES[rule]
    broken, used = [], set()
    for path in sorted(SOURCE.rglob("*.py")):
        relative = path.relative_to(SOURCE).as_posix()
        if rule == "C12" and relative.startswith("adapters/"):
            continue
        for scope, line in check(ast.parse(path.read_text(encoding="utf-8"), str(path))):
            key = f"{relative}:{scope}"
            if key in allowed:
                used.add(key)
            else:
                broken.append(f"src/ddk/{relative}:{line} in {scope}")
    assert not broken, f"{rule}: {advice} See docs/standards/code.md.\n" + "\n".join(broken)
    assert not set(allowed) - used, f"{rule}: remove allowances that nothing uses: {sorted(set(allowed) - used)}"


@pytest.mark.parametrize(("check", "source", "expected"), [
    (optional_imports, "import duckdb", 1),
    (optional_imports, "try:\n    from rdflib import Graph\nexcept ImportError:\n    pass", 2),
    (optional_imports, "def f():\n    import duckdb", 0),
    (optional_imports, "if TYPE_CHECKING:\n    import duckdb", 0),
    (adapter_imports, "from .adapters.docspec import DocSpecAdapter", 2),
    (adapter_imports, "from . import adapters", 1),
    (adapter_imports, "from ddk.adapters import native", 2),
    (adapter_imports, "def f():\n    from .adapters import native", 0),
    (plain_json, "import json\njson.loads('1')", 1),
    (plain_json, "from json import loads as read\nread('1')", 1),
    (plain_json, "json_dumps({})", 0),
    (unbounded_processes, "import subprocess as sp\nsp.run(['ls'])", 1),
    (shell_commands, "import subprocess\nsubprocess.run(['ls'], shell=True)", 1),
    (shell_commands, "import subprocess\nsubprocess.run('ls')", 1),
    (shell_commands, "import subprocess\nsubprocess.run(['ls'], shell=False)", 0),
    (mutable_records, "@dataclass\nclass A: pass", 1),
    (mutable_records, "@dataclass(slots=True)\nclass A: pass", 1),
    (mutable_records, "@dataclasses.dataclass(frozen=True)\nclass A: pass", 0),
    (clock_reads, "from datetime import datetime\ndatetime.now()", 1),
    (clock_reads, "import datetime as dt\ndt.datetime.now()", 1),
    (clock_reads, "from time import time\ntime()", 1),
    (clock_reads, "from time import monotonic\nmonotonic()", 0),
])
def test_each_check_finds_what_it_forbids(check: Rule, source: str, expected: int) -> None:
    assert len(list(check(ast.parse(source)))) == expected


# C7. `alice` and `runner` are the made-up users that the leak tests look for.
PRIVATE = re.compile(
    r"(?:/Users|/home)/(?!alice\b|runner\b)[a-z][\w.-]*/|X-Amz-Signature=[0-9a-f]{16}|\bAKIA[0-9A-Z]{16}\b"
    r"|\bgh[pousr]_[A-Za-z0-9]{30}|-----BEGIN [A-Z ]*PRIVATE KEY-----"
)


def test_code_and_fixtures_hold_no_private_paths_or_secrets() -> None:
    """C7.

    conformance/ and viewer/fixtures/applications/ are left out. They are captured records pinned by
    digest, and they keep the paths of the runs they describe.
    """
    listed = subprocess.run(
        ["git", "ls-files", "-z", "src", "tests", "examples", "deploy", "scripts", "benchmarks", "viewer",
         ":!viewer/fixtures/applications"],
        cwd=ROOT, capture_output=True, timeout=30, check=True,
    ).stdout.decode().split("\0")
    found = []
    for name in filter(None, listed):
        path = ROOT / name
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        found += [f"{name}:{number}" for number, line in enumerate(text.splitlines(), 1) if PRIVATE.search(line)]
    assert not found, "C7: remove private paths and secrets:\n" + "\n".join(found)


def test_skipped_tests_give_a_reason() -> None:
    """C34."""
    silent = []
    for path in sorted((ROOT / "tests").rglob("*.py")):
        for _, name, node in _calls(ast.parse(path.read_text(encoding="utf-8"), str(path))):
            reason = [item.value for item in node.keywords if item.arg == "reason"]
            if name == "pytest.skip":
                reason += node.args[:1]
            elif name not in {"pytest.mark.skip", "pytest.mark.skipif", "pytest.mark.xfail"}:
                continue
            if not reason or (isinstance(reason[0], ast.Constant) and not str(reason[0].value).strip()):
                silent.append(f"{path.relative_to(ROOT)}:{node.lineno}")
        silent += [f"{path.relative_to(ROOT)}:{node.lineno}" for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
                   if isinstance(node, (ast.FunctionDef, ast.ClassDef))
                   for mark in node.decorator_list if _name(mark) in {"pytest.mark.skip", "pytest.mark.xfail"}]
    assert not silent, "C34: say why these tests are skipped:\n" + "\n".join(silent)
