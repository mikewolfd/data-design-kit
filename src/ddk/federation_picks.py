"""Check the tables a federation chooses to show first. They name catalogs and columns, so they live in its profile."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .documents import CodedError

_MOST = 24
_LONGEST = 200
_LONGEST_SQL = 2000
_PLACE = {"catalog", "dataset"}


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", f"Invalid picks: {message}")


def _shape(value, required, optional, where):
    _require(isinstance(value, Mapping) and required <= set(value) <= required | optional,
             f"{where} needs {sorted(required)}" + (f" and may have {sorted(optional)}" if optional else ""))


def _text(value, where, longest=_LONGEST):
    _require(isinstance(value, str) and value.strip() and len(value) <= longest,
             f"{where} must be text of at most {longest} characters")
    return value


def _list(value, where):
    _require(isinstance(value, list) and len(value) <= _MOST, f"{where} must be a list of at most {_MOST}")
    return value


def _place(pick, where):
    return _text(pick["catalog"], where), _text(pick["dataset"], where)


def _table(pick, where):
    _shape(pick, _PLACE | {"holds"}, set(), where)
    _text(pick["holds"], f"{where}.holds")
    return [(_place(pick, where), set())]


def _subject(pick, where):
    _shape(pick, _PLACE | {"holds", "column"}, set(), where)
    _text(pick["holds"], f"{where}.holds")
    return [(_place(pick, where), {_text(pick["column"], f"{where}.column")})]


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
        columns = columns | {_text(pick["only"]["column"], f"{where}.only")}
    return [(_place(pick, where), columns)]


def _thing(pick, where):
    """Return the columns where each way of writing the thing is listed. The catalogs' own links say who uses them."""
    _shape(pick, {"id", "name", "head", "says", "ways", "care"}, {"between"}, where)
    for name in ("id", "name", "head", "says", "care"):
        _text(pick[name], f"{where}.{name}")
    ways, between = _list(pick["ways"], f"{where}.ways"), _list(pick.get("between", []), f"{where}.between")
    _require(ways and len(between) == len(ways) - 1, f"{where}.between must say what joins each way to the next")
    for step in between:
        _shape(step, {"catalog", "how"}, set(), f"{where}.between")
        _text(step["catalog"], f"{where}.between")
        _text(step["how"], f"{where}.between")
    used = []
    for way in ways:
        _shape(way, {"example", "kind", "lists"}, set(), f"{where}.ways")
        _text(way["example"], f"{where}.ways")
        _text(way["kind"], f"{where}.ways")
        _require(_list(way["lists"], f"{where}.ways.lists"), f"{where}.ways needs a list")
        for item in way["lists"]:
            _shape(item, _PLACE | {"columns"}, set(), f"{where}.ways.lists")
            columns = {_text(c, f"{where}.ways.lists") for c in _list(item["columns"], f"{where}.ways.lists")}
            _require(columns, f"{where}.ways.lists needs a column")
            used.append((_place(item, where), columns))
    return used


def _question(pick, where):
    """Return every table and column a question reads. One with neither SQL nor a trail has to say what it waits for."""
    _shape(pick, {"thing", "asks", "uses", "care"}, {"sql", "trail", "waits"}, where)
    for name in ("thing", "asks", "care"):
        _text(pick[name], f"{where}.{name}")
    _require(len({"sql", "trail", "waits"} & set(pick)) == 1, f"{where} needs one of sql, trail or waits")
    used = []
    for item in _list(pick["uses"], f"{where}.uses"):
        _shape(item, _PLACE | {"columns", "does"}, set(), f"{where}.uses")
        _text(item["does"], f"{where}.uses")
        used.append((_place(item, where), {_text(c, f"{where}.uses") for c in _list(item["columns"], f"{where}.uses")}))
    _require(used, f"{where}.uses must name a table")
    if "sql" in pick:
        _text(pick["sql"], f"{where}.sql", _LONGEST_SQL)
        _require(len({catalog for (catalog, _), _ in used}) == 1, f"{where}.sql can read only one catalog")
    elif "trail" in pick:
        _require(_list(pick["trail"], f"{where}.trail"), f"{where}.trail needs a row")
        for stop in pick["trail"]:
            _shape(stop, _PLACE | {"row"}, set(), f"{where}.trail")
            _require(isinstance(stop["row"], Mapping) and stop["row"], f"{where}.trail.row must name a row")
            for value in stop["row"].values():
                _text(value, f"{where}.trail.row")
            used.append((_place(stop, where), set(stop["row"])))
    else:
        _text(pick["waits"], f"{where}.waits")
    return used


# Each kind has a check that returns the tables and columns a pick needs, and the part that tells two picks apart.
_KINDS = {
    "openingCharts": (_chart, _place),
    "tablesToOpen": (_table, _place),
    "everySubject": (_subject, _place),
    "things": (_thing, lambda pick, _: (pick["id"],)),
    "questions": (_question, lambda pick, _: (pick["asks"],)),
}


def pick_name(pick: Mapping[str, Any]) -> str:
    """Name a pick in a report: the thing or question it is, or else its table."""
    return pick.get("asks") or pick.get("id") or f"{pick['catalog']}/{pick['dataset']}"


def resolve_picks(
    picks: Any, tables: Mapping[tuple[str, str], tuple[Any, Any]],
) -> tuple[dict[str, list[Any]], list[str]]:
    """Return the picks whose table and columns are public, and a sentence about each of the others."""
    _shape(picks, set(), set(_KINDS), "picks")
    kept: dict[str, list[Any]] = {}
    missing = []
    for kind, chosen in picks.items():
        kept[kind] = []
        seen = set()
        check, name = _KINDS[kind]
        for at, pick in enumerate(_list(chosen, kind)):
            where = f"{kind}[{at}]"
            needs = check(pick, where)
            own = name(pick, where)
            _require(own not in seen, f"{where} repeats {'/'.join(own)}")
            seen.add(own)
            gone = [says for place, columns in needs if (says := _missing(place, columns, tables))]
            missing += [f"{where}: {says}" for says in gone]
            if not gone:
                kept[kind].append(pick)
    known = {pick["id"] for pick in picks.get("things", [])}
    for at, pick in enumerate(picks.get("questions", [])):
        _require(pick["thing"] in known, f"questions[{at}] is about {pick['thing']}, which things doesn't list")
    return kept, missing


def _missing(place, columns, tables):
    node, public = tables.get(place, (None, ()))
    if node is None or node["alias"] != place[1]:
        return f"no public table {'/'.join(place)}"
    if not columns <= set(public):
        return f"{'/'.join(place)} has no public column {', '.join(sorted(columns - set(public)))}"
    return ""
