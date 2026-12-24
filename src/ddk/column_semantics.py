"""How a column is used, in Apache Ossie's own words, and the other names a table or column goes by (DDK-CATALOG-004).

ODCS already has `synonyms` and `context`, so those are read as they are. What ODCS has no place for goes in one
custom property, `vendor: ddk`, `property: semantics`, with the names and values that Ossie's draft gives them.
Nothing here is inferred: a column that says nothing has no semantics.
"""

from collections.abc import Iterator, Mapping
from typing import Any

# The values that Apache Ossie 0.3.0.dev0 allows. A test compares them with its schema.
AGGREGATIONS = ("sum", "avg", "min", "max", "count", "count_distinct", "median", "stddev", "variance", "none")
GRANULARITIES = ("day", "week", "month", "quarter", "year", "auto")
CHOICES = {"default_aggregation": AGGREGATIONS, "default_time_granularity": GRANULARITIES}
FIELDS = ("is_time", *CHOICES)
_NEEDS_NUMBERS = {"sum", "avg", "median", "stddev", "variance"}
_NUMBERS = {"integer", "number"}


def _declared(prop: Mapping[str, Any]) -> list[Any]:
    return [entry.get("value") for entry in prop.get("customProperties") or ()
            if isinstance(entry, Mapping) and entry.get("vendor") == "ddk" and entry.get("property") == "semantics"]


def declares_semantics(prop: Mapping[str, Any]) -> bool:
    return bool(_declared(prop))


def _allowed(key: str, value: Any) -> bool:
    return isinstance(value, bool) if key == "is_time" else isinstance(value, str) and value in CHOICES.get(key, ())


def column_semantics(prop: Mapping[str, Any]) -> dict[str, Any]:
    """The usable part of what the column declares. Unknown names and values are left out, never guessed at."""
    values = _declared(prop)
    if len(values) != 1 or not isinstance(values[0], Mapping):
        return {}
    return {key: values[0][key] for key in FIELDS if key in values[0] and _allowed(key, values[0][key])}


def synonyms_of(element: Mapping[str, Any]) -> list[str]:
    """The other names of a table or column that are still in use, once each."""
    names = [entry.get("synonym") for entry in element.get("synonyms") or ()
             if isinstance(entry, Mapping) and entry.get("status") not in {"deprecated", "retired"}]
    return list(dict.fromkeys(name.strip() for name in names if isinstance(name, str) and name.strip()))


def semantics_problems(prop: Mapping[str, Any]) -> Iterator[str]:
    """What is wrong with a column's declared semantics, as the end of a sentence about the column."""
    values = _declared(prop)
    if not values:
        return
    if len(values) > 1 or not isinstance(values[0], Mapping):
        yield "must have one `semantics`, written as an object"
        return
    said = values[0]
    if unknown := sorted(set(map(str, said)) - set(FIELDS)):
        yield f"has unknown names {unknown} in its semantics. Use {sorted(FIELDS)}"
    for key in FIELDS:
        if key in said and not _allowed(key, said[key]):
            yield f"has `{key}` {said[key]!r}. Use {'true or false' if key == 'is_time' else ', '.join(CHOICES[key])}"
    usable = column_semantics(prop)
    if usable.get("default_aggregation") in _NEEDS_NUMBERS and prop.get("logicalType") not in _NUMBERS:
        yield f"suggests `{usable['default_aggregation']}`, but its type is not a number"
    if "default_time_granularity" in usable and usable.get("is_time") is False:
        yield "suggests a time bucket, but says that it is not a time"


def public_semantics(prop: Mapping[str, Any]) -> dict[str, Any]:
    """What a public definition keeps: plain other names, and semantics limited to the listed values."""
    names, semantics = synonyms_of(prop), column_semantics(prop)
    return {
        **({"synonyms": [{"synonym": name} for name in names]} if names else {}),
        **({"customProperties": [{"vendor": "ddk", "property": "semantics", "value": semantics}]} if semantics else {}),
    }
