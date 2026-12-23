"""What a number means: its unit, what zero and blank say, and the years that have values (DDK-POLICY-010).

A column declares it in one ODCS custom property, `vendor: ddk`, `property: meaning`. Words are for readers.
`zero: "never"` and `years` are also rules that a build can count.
"""

from collections.abc import Iterator, Mapping
from decimal import Decimal
from typing import Any

FIELDS = {"unit", "zero", "blank", "years"}
SHARE = "share"


def column_meaning(prop: Mapping[str, Any]) -> dict[str, Any] | None:
    """The column's one meaning, or None when it has none, several, or one that is not an object."""
    values = [entry.get("value") for entry in prop.get("customProperties", ()) or ()
              if isinstance(entry, Mapping) and entry.get("vendor") == "ddk" and entry.get("property") == "meaning"]
    return values[0] if len(values) == 1 and isinstance(values[0], dict) else None


def declares_meaning(prop: Mapping[str, Any]) -> bool:
    return any(isinstance(entry, Mapping) and entry.get("vendor") == "ddk" and entry.get("property") == "meaning"
               for entry in prop.get("customProperties", ()) or ())


def declared_years(meaning: Mapping[str, Any]) -> tuple[str, list[int]] | None:
    """The year column and the years in which this column has values, or None when either is not usable."""
    years = meaning.get("years")
    if not isinstance(years, Mapping) or set(years) != {"column", "values"} or not isinstance(years["column"], str):
        return None
    values = years["values"]
    if not isinstance(values, list) or not values or not all(type(value) is int for value in values):
        return None
    return (years["column"], values) if len(set(values)) == len(values) else None


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _starts_above_zero(options: Mapping[str, Any]) -> bool:
    lowest, above = options.get("minimum"), options.get("exclusiveMinimum")
    return (isinstance(lowest, (int, float, Decimal)) and lowest > 0) or (
        isinstance(above, (int, float, Decimal)) and not isinstance(above, bool) and above >= 0) or (above is True and lowest == 0)


def meaning_problems(prop: Mapping[str, Any], columns: Mapping[str, Mapping[str, Any]]) -> Iterator[str]:
    """What a reader or a build still can't tell about a number column. ``columns`` is the whole table, by name."""
    if not declares_meaning(prop):
        yield "does not say what its numbers mean"
        return
    meaning = column_meaning(prop)
    if meaning is None:
        yield "must have one meaning, written as an object"
        return
    options = prop.get("logicalTypeOptions") or {}
    if unknown := sorted(set(meaning) - FIELDS):
        yield f"has unknown fields {unknown} in its meaning. Use {sorted(FIELDS)}"
    if not _text(meaning.get("unit")):
        yield "does not say its unit, such as ballots, dollars or share"
    elif meaning["unit"] == SHARE and (options.get("minimum"), options.get("maximum")) != (0, 1):
        yield "is a share, so give it a minimum of 0 and a maximum of 1. For 0 to 100, use percent"
    if not _text(meaning.get("zero")) and not _starts_above_zero(options):
        yield 'does not say what zero means. Write "never" if zero would be a mistake'
    if not _text(meaning.get("blank")) and prop.get("required") is not True:
        yield "does not say what a blank means"
    if "years" in meaning:
        years = declared_years(meaning)
        if years is None:
            yield "must give years as a column and a list of different whole numbers"
        elif columns.get(years[0], {}).get("logicalType") != "integer":
            yield f"takes its years from {years[0]}, which is not a whole-number column of this table"
