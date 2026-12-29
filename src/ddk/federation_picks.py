"""Check the tables a federation chooses to show first. They name catalogs and columns, so they live in its profile."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .documents import CodedError

_MOST = 24
_LONGEST = 200
_MOST_VALUES = 12
_PLACE = {"catalog", "dataset"}


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", f"Invalid picks: {message}")


def _shape(value, required, optional, where):
    _require(isinstance(value, Mapping) and required <= set(value) <= required | optional,
             f"{where} needs {sorted(required)}" + (f" and may have {sorted(optional)}" if optional else ""))


def _text(value, where):
    _require(isinstance(value, str) and value.strip() and len(value) <= _LONGEST,
             f"{where} must be text of at most {_LONGEST} characters")
    return value


def _list(value, where):
    _require(isinstance(value, list) and len(value) <= _MOST, f"{where} must be a list of at most {_MOST}")
    return value


def _place(pick, where):
    return _text(pick["catalog"], where), _text(pick["dataset"], where)


def _row(value, where):
    """The columns of the values that name one row. The viewer's address for a row takes at most twelve."""
    _require(isinstance(value, Mapping) and 0 < len(value) <= _MOST_VALUES,
             f"{where} must name a row by at most {_MOST_VALUES} columns")
    for held in value.values():
        if type(held) is not int:
            _text(held, where)
    return {_text(column, where) for column in value}


def _question(pick, where):
    """A question answered from several tables. It stands or falls as a whole, because part of an answer misleads."""
    _shape(pick, {"asks", "own", "read", "steps"}, {"tryLabel", "note"}, where)
    for name in ("asks", "own", "read"):
        _text(pick[name], f"{where}.{name}")
    for name in ("tryLabel", "note"):
        if name in pick:
            _text(pick[name], f"{where}.{name}")
    uses = []
    for at, step in enumerate(_list(pick["steps"], f"{where}.steps")):
        here = f"{where}.steps[{at}]"
        _shape(step, _PLACE | {"column", "value", "link", "finds", "source"}, {"row", "mark"}, here)
        for name in ("value", "link", "finds", "source"):
            _text(step[name], f"{here}.{name}")
        columns = {_text(step["column"], f"{here}.column")}
        if "row" in step:
            columns |= _row(step["row"], f"{here}.row")
        if "mark" in step:
            _require("row" in step, f"{here}.mark needs a row to point into")
            _text(step["mark"], f"{here}.mark")
        uses.append((_place(step, here), columns))
    _require(len({place for place, _ in uses}) > 1, f"{where} needs steps in at least two tables")
    return uses


def _table(pick, where):
    _shape(pick, _PLACE | {"holds"}, set(), where)
    _text(pick["holds"], f"{where}.holds")
    return set()


def _followed(pick, where):
    _shape(pick, _PLACE | {"row", "says"}, set(), where)
    _text(pick["says"], f"{where}.says")
    return _row(pick["row"], f"{where}.row")


def _subject(pick, where):
    _shape(pick, _PLACE | {"holds", "column"}, set(), where)
    _text(pick["holds"], f"{where}.holds")
    return {_text(pick["column"], f"{where}.column")}


def _chart(pick, where):
    """Return every column the chart reads. The sentence beside it may only use columns that are read."""
    _shape(pick, _PLACE | {"columns", "newest", "told"}, {"only", "labels"}, where)
    columns = {_text(c, f"{where}.columns") for c in _list(pick["columns"], f"{where}.columns")}
    told = pick["told"]
    _shape(told, {"rows", "title"}, {"also", "explain"}, f"{where}.told")
    _text(told["rows"], f"{where}.told.rows")
    used = {_text(pick["newest"], f"{where}.newest")}
    used.update(_text(c, f"{where}.told.title") for c in _list(told["title"], f"{where}.told.title"))
    for item in _list(told.get("also", []), f"{where}.told.also"):
        _shape(item, {"column"}, {"label", "numbered"}, f"{where}.told.also")
        used.add(_text(item["column"], f"{where}.told.also"))
        _require(type(item.get("numbered", False)) is bool, f"{where}.told.also numbered must be true or false")
        if "label" in item:
            _text(item["label"], f"{where}.told.also")
    for item in _list(told.get("explain", []), f"{where}.told.explain"):
        _shape(item, {"column", "has", "says"}, set(), f"{where}.told.explain")
        used.add(_text(item["column"], f"{where}.told.explain"))
        _text(item["has"], f"{where}.told.explain")
        _text(item["says"], f"{where}.told.explain")
    labels = pick.get("labels", {})
    _require(isinstance(labels, Mapping), f"{where}.labels must name columns")
    for column, label in labels.items():
        used.add(column)
        _text(label, f"{where}.labels")
    _require(columns and used <= columns, f"{where} uses columns it doesn't list: {sorted(used - columns)}")
    if "only" in pick:
        _shape(pick["only"], {"column", "value"}, set(), f"{where}.only")
        _text(pick["only"]["value"], f"{where}.only")
        return columns | {_text(pick["only"]["column"], f"{where}.only")}
    return columns


_KINDS = {"openingCharts": _chart, "tablesToOpen": _table, "everySubject": _subject, "rowsToFollow": _followed}


def pick_name(pick: Mapping[str, Any]) -> str:
    """What to call a pick in a message: its question, or its table."""
    return pick["asks"] if "asks" in pick else f"{pick['catalog']}/{pick['dataset']}"


def _absent(place, columns, tables):
    node, public = tables.get(place, (None, ()))
    if node is None or node["alias"] != place[1]:
        return f"no public table {'/'.join(place)}"
    if not columns <= set(public):
        return f"{'/'.join(place)} has no public column {', '.join(sorted(columns - set(public)))}"
    return None


def resolve_picks(
    picks: Any, tables: Mapping[tuple[str, str], tuple[Any, Any]],
) -> tuple[dict[str, Any], list[str]]:
    """Return the picks whose table and columns are public, and a sentence about each of the others."""
    _shape(picks, set(), {*_KINDS, "questions", "lead"}, "picks")
    kept: dict[str, Any] = {}
    missing = []
    for kind, chosen in picks.items():
        if kind == "lead":
            kept["lead"] = _text(chosen, "picks.lead")
            continue
        kept[kind] = []
        seen = set()
        for at, pick in enumerate(_list(chosen, kind)):
            where = f"{kind}[{at}]"
            if kind == "questions":
                uses = _question(pick, where)
            else:
                columns = _KINDS[kind](pick, where)
                uses = [(_place(pick, where), columns)]
            name = pick_name(pick)
            _require(name not in seen, f"{where} repeats {name}")
            seen.add(name)
            absent = [problem for use in uses if (problem := _absent(*use, tables))]
            if absent:
                missing.append(f"{where}: {'; '.join(absent)}")
            else:
                kept[kind].append(pick)
    return kept, missing
