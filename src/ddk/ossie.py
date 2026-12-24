"""One compiled catalog as an Apache Ossie semantic model, so tools that read Ossie can use it (DDK-CATALOG-004).

Ossie 0.3.0 is a draft that may still change, so this module is the only place that knows its shape. Whatever Ossie
can't say truthfully is left out and listed, never bent to fit.
"""

from collections import Counter
from collections.abc import Iterator, Mapping
import re
from typing import Any

from .column_semantics import column_semantics, synonyms_of

OSSIE_VERSION = "0.3.0.dev0"
ASSEMBLY = "urn:ddk:catalog:assembly"
_CARDINALITY = {"many_to_one": "ManyToOne", "one_to_many": "OneToMany", "one_to_one": "OneToOne"}
_TYPES = {"string": "String", "integer": "Integer", "boolean": "Boolean", "date": "Date", "time": "Time",
          "object": "Opaque", "array": "Opaque"}
_EXACT = re.compile(r"^(?:decimal|numeric)", re.IGNORECASE)
_APPROXIMATE = re.compile(r"^(?:double|float|real|half)", re.IGNORECASE)
_WITH_ZONE = re.compile(r"with time zone|timestamptz|timestamp.*(?:utc|tz=|\[[^\]]+, ?[^\]]+\])", re.IGNORECASE)


def _datatype(prop: Mapping[str, Any]) -> str | None:
    """Ossie's name for the column's type, or None where the catalog doesn't settle it."""
    logical, physical = prop.get("logicalType"), str(prop.get("physicalType") or "").strip()
    if logical == "number":
        return "Decimal" if _EXACT.match(physical) else "Float" if _APPROXIMATE.match(physical) else None
    if logical == "timestamp":
        zoned = (prop.get("logicalTypeOptions") or {}).get("timezone")
        if zoned is True or (zoned is None and _WITH_ZONE.search(physical)):
            return "DateTimeTz"
        return "DateTime" if zoned is False else None
    return _TYPES.get(str(logical))


def _field(prop: Mapping[str, Any]) -> dict[str, Any]:
    said = column_semantics(prop)
    datatype = _datatype(prop)
    field: dict[str, Any] = {"name": prop["name"], "expression": {"sql": '"' + prop["name"].replace('"', '""') + '"'}}
    if label := prop.get("businessName"):
        field["display_name"] = label
    if text := prop.get("description"):
        field["description"] = text
    if datatype:
        field["datatype"] = datatype
    if "is_time" in said:
        field["dimension"] = {"is_time": said["is_time"]}
    elif datatype is None and prop.get("logicalType") == "timestamp":
        # Ossie treats every date and time as a time. This one's exact type isn't known, so that has to be said.
        field["dimension"] = {"is_time": True}
    if extended := {key: said[key] for key in ("default_aggregation", "default_time_granularity") if key in said}:
        field["extended_metadata"] = extended
    if names := synonyms_of(prop):
        field["ai_context"] = {"synonyms": names}
    return field


def _ai_context(context: Mapping[str, Any], names: list[str]) -> dict[str, Any]:
    """ODCS keeps what an assistant must not do apart from its instructions. Ossie has one text for both."""
    rules = [item["constraint"] for item in context.get("constraints", ())]
    lines = [text for text in (context.get("instructions"), *(f"Do not break this rule: {rule}" for rule in rules)) if text]
    examples = [item["question"] for item in context.get("verifiedStatements", ())]
    return {
        **({"instructions": "\n".join(lines)} if lines else {}),
        **({"synonyms": names} if names else {}),
        **({"examples": examples} if examples else {}),
    }


def _names(paths: list[list[dict[str, Any]]]) -> list[str] | None:
    """The top-level columns that the paths name, or None when one leads inside a column."""
    if any(len(path) != 1 or "field" not in path[0] for path in paths):
        return None
    return [path[0]["field"] for path in paths]


def _relationship(
    item: Mapping[str, Any], fields: Mapping[str, set[str]], keys: Mapping[str, list[str]],
) -> tuple[dict[str, Any] | None, str]:
    """The link in Ossie's shape, or None and why Ossie can't hold it."""
    source, target = item["source"], item["target"]
    if "external" in target:
        return None, "leads outside the catalog"
    if target.get("catalog") or source.get("catalog"):
        return None, "leads to another catalog"
    if source.get("when") or target.get("when"):
        return None, "holds only under a condition"
    if item["match"] != "equal":
        return None, "matches by a rule, not by equal values"
    if item["nulls"] not in {"skip", "reject"}:
        return None, "matches blanks, or doesn't say what blanks do"
    mine, theirs = _names(source["paths"]), _names(target["paths"])
    if mine is None or theirs is None:
        return None, "uses values inside a list or group"
    if not (set(mine) <= fields.get(source["dataset"], set()) and set(theirs) <= fields.get(target["dataset"], set())):
        return None, "uses a column that the catalog doesn't list"
    cardinality = _CARDINALITY.get(item["cardinality"])
    if cardinality is None and item["cardinality"] == "unknown" and set(keys.get(target["dataset"], ())) == set(theirs):
        cardinality = "ManyToOne"  # The target columns are its whole key, so at most one row there can match.
    if cardinality is None:
        return None, f"is {item['cardinality'].replace('_', ' ')}" if item["cardinality"] != "unknown" else \
            "doesn't say how many rows match"
    return {"name": item["id"], "from": source["dataset"], "to": target["dataset"], "from_columns": mine,
            "to_columns": theirs, "cardinality": cardinality, "ai_context": {"instructions": item["meaning"]}}, ""


def _repeated(names: list[str]) -> Iterator[str]:
    """Names that differ only in capital letters, which Ossie reads as one name."""
    seen = Counter(name.casefold() for name in names)
    yield from (name for name in names if seen[name.casefold()] > 1)


def ossie_model(catalog: Mapping[str, Any]) -> tuple[dict[str, Any], list[dict[str, str]]]:
    """Return the model, and each thing left out of it as `{"subject", "reason"}`."""
    definitions = catalog.get("extensions", {}).get(ASSEMBLY, {}).get("datasetDefinitions", {})
    left_out: list[dict[str, str]] = []
    keys = {item["dataset"]: names for item in catalog["identities"]
            if item["kind"] == "key" and not any(field["virtual"] for field in item["fields"])
            and (names := _names([field["path"] for field in item["fields"]])) is not None}
    fields: dict[str, set[str]] = {}
    datasets = []
    for dataset in catalog["datasets"]:
        alias = dataset["alias"]
        definition = definitions.get(alias, {})
        columns = [prop for prop in definition.get("properties", ()) if prop.get("semanticType") != "measure"]
        left_out += [{"subject": f"{alias}.{prop['name']}", "reason": "is a measure, and ODCS doesn't say which SQL it is in"}
                     for prop in definition.get("properties", ()) if prop.get("semanticType") == "measure"]
        repeated = set(_repeated([prop["name"] for prop in columns]))
        left_out += [{"subject": f"{alias}.{name}", "reason": "differs from another column only in capital letters"}
                     for name in sorted(repeated)]
        kept = [prop for prop in columns if prop["name"] not in repeated]
        fields[alias] = {prop["name"] for prop in kept}
        says = [dataset.get("title"), dataset.get("description"),
                f"One row: {dataset['rowMeaning']}" if dataset.get("rowMeaning") else None]
        entry: dict[str, Any] = {"name": alias, "source": dataset["id"]}
        if description := "\n\n".join(text for text in says if text):
            entry["description"] = description
        key = keys.get(alias)
        if key and set(key) <= fields[alias]:
            entry["primary_key"] = key
        if context := _ai_context(dataset.get("context", {}), synonyms_of(definition)):
            entry["ai_context"] = context
        if kept:
            entry["fields"] = [_field(prop) for prop in kept]
        datasets.append(entry)
    relationships = []
    for item in catalog["relationships"]:
        found, reason = _relationship(item, fields, keys)
        if found:
            relationships.append(found)
        else:
            left_out.append({"subject": item["id"], "reason": reason})
    return {
        "version": OSSIE_VERSION, "name": catalog["id"], "datasets": datasets,
        **({"relationships": relationships} if relationships else {}),
    }, left_out
