"""C1: the code of DDK and its viewer names no published catalog or table. Those names belong in the federation profile."""

from collections.abc import Iterator
import json
from pathlib import Path
import re
from typing import Any
from urllib.parse import urlsplit

ROOT = Path(__file__).parents[1]
PROFILE = json.loads((ROOT / "deploy/spicygov/federation.json").read_bytes())
CODE = {".py", ".ts", ".tsx", ".astro", ".css"}
IMPORT = re.compile(r"""["'](\.{1,2}/[^"'\n]+)["']""")
WORD = re.compile(r"[a-z0-9]+(?:[-_][a-z0-9]+)*")
SITE = re.compile(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+")

# Code about catalogs that ship with the viewer as examples. The public site loads none of them.
EXAMPLES = {
    "viewer/src/server/registry.ts": "registers the bundled examples",
    "viewer/src/features/publisher-metadata/legacy-extensions.ts": "reads the notes of two bundled examples",
}


def _tables(value: Any) -> Iterator[str]:
    if isinstance(value, dict):
        if isinstance(value.get("dataset"), str):
            yield value["dataset"]
        value = list(value.values())
    for item in value if isinstance(value, list) else ():
        yield from _tables(item)


def _names() -> tuple[set[str], set[str]]:
    """Names that stand alone as one word, and names of several words. A table called `members` is an ordinary word."""
    catalogs = PROFILE["catalogs"]
    sites = {urlsplit(text).hostname or "" for text in re.findall(r"https://[^\"\s]+", json.dumps(PROFILE))}
    tables = {name for name in _tables(PROFILE) if re.search(r"[-_]", name)}
    titles = {entry["title"].lower() for entry in catalogs.values()}
    words = {*catalogs, *tables, *(name.replace("-", "_") for name in tables), *sites}
    return {name.lower() for name in words} - {""}, titles


def _code() -> dict[str, str]:
    """All of the package and the viewer, with the parts of the style guide that the viewer uses."""
    waiting = [path for folder in ("src/ddk", "viewer/src") for path in (ROOT / folder).rglob("*")]
    read: dict[str, str] = {}
    while waiting:
        path = waiting.pop().resolve()
        name = path.relative_to(ROOT.resolve()).as_posix()
        if name in read or path.suffix not in CODE or not path.is_file():
            continue
        read[name] = path.read_text(encoding="utf8")
        for found in IMPORT.findall(read[name]):
            there = path.parent / found
            waiting += [side for side in (there, *(there.with_name(there.name + end) for end in (".ts", ".tsx")))
                        if "style-guide" in side.parts and side.resolve().is_relative_to(ROOT.resolve())]
    return read


def named(text: str) -> set[str]:
    words, titles = _names()
    text = text.lower()
    return words & {*WORD.findall(text), *SITE.findall(text)} | {title for title in titles if title in text}


def test_code_names_no_catalog_or_table():
    found = {name: sorted(hits) for name, text in _code().items() if (hits := named(text))}
    assert not {name: hits for name, hits in found.items() if name not in EXAMPLES}, (
        "Put these in the federation profile or the publisher's catalog. A comment can use a made-up name")
    assert set(EXAMPLES) <= set(found), "An exception that nothing uses must go"


def test_the_check_sees_names_the_way_code_writes_them():
    assert named("if (id === 'spicygov') open('fcc-proceedings')") == {"spicygov", "fcc-proceedings"}
    assert named("fetch('https://data.spicy-regs.dev/a')") == {"data.spicy-regs.dev"}
    assert named("profile.catalogs.spicygov.title") == {"spicygov"}
    assert named("SELECT * FROM fcc_filings") == {"fcc_filings"}
    assert named("// Congressional Tech keeps this") == {"congressional tech"}
    assert named("members of Congress vote on bills") == set()
    assert "viewer/style-guide/src/data/search.ts" in _code()
