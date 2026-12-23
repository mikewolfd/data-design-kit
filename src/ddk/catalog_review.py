"""Warn about catalog entries that would mislead a reader, before they are published (DDK-PUBLICATION-002).

Every finding is a warning. A review reads the compiled catalog, and the single values that Parquet footers
report when the caller passes them. It never reads rows, and it never stops a publication.
"""

from collections import defaultdict
from collections.abc import Iterable, Iterator, Mapping, Sequence
import logging
import re
from typing import Any

from .catalog_query import column_use, defined_column_kind
from .results import diagnostic

ASSEMBLY = "urn:ddk:catalog:assembly"
DISCOVERY = "urn:ddk:publisher:discovery"
LOG = logging.getLogger("ddk.review")
LOGGED_FINDINGS = 50
TITLE_LIMIT = 70

# Words that describe how a table is stored or built. Ordinary uses of "table", "row" and "key" are left alone.
_JARGON = re.compile(
    r"\b(?:keyed|hash(?:es)?|sha-?\d+|parquet|json|schema|crosswalks?|provenance|(?:de)?normali[sz]ed|canonical|grain|"
    r"artifacts?|projection table|materiali[sz]ed|staging|ingest(?:ed|ion)?|one row per|retained source|"
    r"primary key|foreign key)\b|\b\w+_\w+\b|`",
    re.IGNORECASE,
)
_COUNT_NAME = re.compile(r"(?:^|_)(?:counts?|num|n)(?:_|$)")
# Marks a row that another row of the same table replaces, so counting every row counts one thing twice.
_REPLACED = re.compile(r"^(?:is_)?(?:superseded|replaced|duplicate|merged)(?:_(?:by|of|into)(?:_\w+)?)?$")
_SAYS_REPLACED = re.compile(r"supersed|replac|duplicat|merged|canonical", re.IGNORECASE)
_SAYS_UNREADABLE = re.compile(r"SQL can(?:['’]t|not)", re.IGNORECASE)
_AGGREGATE = re.compile(r"\b(?:count|sum)\s*\(", re.IGNORECASE)
_SQL_COMMENT = re.compile(r"--[^\n]*|/\*.*?\*/", re.DOTALL)
_FILLER = frozenset("a an and count counts for how in is it many number of on or per that the this to total".split())

_MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December"
_VALUES = {
    "law": r"\d{2,3}-\d{1,3}(?![\d-])",
    "date": rf"\d{{4}}-\d{{2}}-\d{{2}}|(?:{_MONTHS}) \d{{1,2}}, \d{{4}}",
    "Congress": r"\d{1,3}(?:st|nd|rd|th) Congress",
}
_LEADS = {
    "is current through": r"(?:current|complete|up to date) (?:through|as of|to)",
    "starts": r"(?:starts?|begins?) (?:on|in|with|from)",
}
_CLAIMS = {
    (lead, shape): re.compile(
        rf"\b{phrase} (?:the )?(?:Public Laws? )?((?:{value})(?:(?:,| and|, and) (?:{value}))*)", re.IGNORECASE)
    for lead, phrase in _LEADS.items() for shape, value in _VALUES.items()
}
# A column whose one value says how far the data goes, so a note can be compared with it.
RELEASE_COLUMN = re.compile(r"(?:^|_)(?:release(?:_point)?|through|as_of|edition)(?:_|$)")


def _definitions(catalog: Mapping[str, Any]) -> Mapping[str, Any]:
    return catalog.get("extensions", {}).get(ASSEMBLY, {}).get("datasetDefinitions", {})


def _title(dataset: Mapping[str, Any], definition: Mapping[str, Any]) -> str | None:
    return dataset.get("title") or definition.get("businessName")


def _properties(definition: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    return [prop for prop in definition.get("properties", ()) if isinstance(prop.get("name"), str)]


def _notes(dataset: Mapping[str, Any], definition: Mapping[str, Any]) -> list[str]:
    """The texts that describe the whole table. Column notes are left out: each may cover a different source."""
    described = dataset.get("contract", {}).get("description", {})
    found = [dataset.get("description"), dataset.get("rowMeaning"), definition.get("description"),
             definition.get("dataGranularityDescription"), *described.values(),
             *(entry.get("value") for entry in definition.get("customProperties", ()))]
    return list(dict.fromkeys(text for text in found if isinstance(text, str)))


def _claims(notes: Iterable[str]) -> dict[tuple[str, str], list[frozenset[str]]]:
    """What the notes say about where the data starts and ends, by kind of claim and kind of value."""
    found: dict[tuple[str, str], list[frozenset[str]]] = defaultdict(list)
    for note in notes:
        for kind, pattern in _CLAIMS.items():
            for match in pattern.finditer(note):
                values = frozenset(re.findall(_VALUES[kind[1]], match[1], re.IGNORECASE))
                if values not in found[kind]:
                    found[kind].append(values)
    return found


def _listed(names: Iterable[str]) -> str:
    return ", ".join(f"`{name}`" for name in names)


def _unreadable_columns(alias: str, definition: Mapping[str, Any], paths: list[list[Any]] | None) -> Iterator[tuple[str, str]]:
    if paths is None:  # A local catalog hides nothing, so its readers can use every column.
        return
    paths = [path for path in paths if path]  # An empty path stands for the whole row.
    found: dict[str, list[str]] = defaultdict(list)
    for prop in _properties(definition):
        kind = defined_column_kind(prop)
        if (column_use(paths, prop["name"], kind) == "partial"
                and not _SAYS_UNREADABLE.search(prop.get("description") or "")):
            found[kind].append(prop["name"])
    if names := found["composite"]:
        yield "CATALOG-REVIEW-COLUMN-UNREADABLE", (
            f"{alias} lists {_listed(names)}, but SQL can't read {'it' if len(names) == 1 else 'them'}. Columns "
            "that hold groups of values are shown only with a row. Publish the values as plain columns or as a "
            "table of their own, or say in the column's note that SQL can't read it.")
    if names := found["unknown"]:
        yield "CATALOG-REVIEW-COLUMN-UNTYPED", (
            f"{alias} doesn't state a type that DDK knows for {_listed(names)}, so the site can't tell whether SQL "
            f"can read {'it' if len(names) == 1 else 'them'} and may leave {'it' if len(names) == 1 else 'them'} out. "
            "Give each column a `logicalType`.")


def _conflicting_notes(
    alias: str, notes: list[str], definition: Mapping[str, Any], constants: Mapping[str, str],
) -> Iterator[tuple[str, str]]:
    claims = _claims(notes)
    for (lead, _), said in claims.items():
        if len(said) > 1 and not frozenset.intersection(*said):
            yield "CATALOG-REVIEW-NOTES-CONFLICT", (
                f"The notes on {alias} disagree. They say it {lead} "
                + " and also ".join(" and ".join(sorted(values)) for values in said) + ". Keep the right one.")
    listed = {prop["name"] for prop in _properties(definition)}
    for column, value in sorted(constants.items()):
        if column not in listed or not RELEASE_COLUMN.search(column):
            continue
        for (lead, shape), said in claims.items():
            if (lead == "is current through" and re.fullmatch(_VALUES[shape], value)
                    and not any(value in values for values in said)):
                yield "CATALOG-REVIEW-NOTES-OUTDATED", (
                    f"The note on {alias} says it {lead} {' and '.join(sorted(said[0]))}, but `{column}` is "
                    f"{value} on every row. Correct the note, or leave the value out so it can't go out of date.")


def _title_findings(alias: str, title: str | None) -> Iterator[tuple[str, str]]:
    if not title or title == alias:
        yield "CATALOG-REVIEW-TITLE-MISSING", f"{alias} has no title. Give it one that names the subject in plain words."
        return
    if words := list(dict.fromkeys(_JARGON.findall(title))):
        yield "CATALOG-REVIEW-TITLE-JARGON", (
            f"The title of {alias}, “{title}”, describes how the table is stored ({', '.join(words)}). "
            "Name what it is about.")
    elif len(title) > TITLE_LIMIT:
        yield "CATALOG-REVIEW-TITLE-JARGON", (
            f"The title of {alias} has {len(title)} characters. Name the subject in 48 or fewer, and move the rest "
            "to the description.")


def _unexplained_counts(alias: str, definition: Mapping[str, Any]) -> Iterator[tuple[str, str]]:
    names = []
    for prop in _properties(definition):
        if not _COUNT_NAME.search(prop["name"]) or prop.get("logicalType") not in {"integer", "number"}:
            continue
        own = set(re.findall(r"[a-z]+", prop["name"].lower())) | _FILLER
        said = set(re.findall(r"[a-z]+", (prop.get("description") or "").lower()))
        # "Comment count." and "Number of comments" only repeat the name.
        if not {word for word in said if word not in own and word.rstrip("s") not in own}:
            names.append(prop["name"])
    if names:
        yield "CATALOG-REVIEW-COUNT-UNEXPLAINED", (
            f"{alias} doesn't say what {_listed(names)} counts. Say in the column's note what is counted, "
            "and what is left out.")


def _replaced_rows(definition: Mapping[str, Any]) -> tuple[str, set[str]] | None:
    """The column that marks replaced rows, and the columns that identify a row. None when no column does."""
    properties = _properties(definition)
    marker = next((prop for prop in properties if _REPLACED.match(prop["name"])), None)
    if marker is None:
        return None
    says = set(re.findall(r"\w+", marker.get("description") or ""))
    # A short name such as "id" is too common to prove that a note is about this table.
    return marker["name"], {prop["name"] for prop in properties if prop is not marker and "_" in prop["name"]
                            and (prop.get("primaryKey") or prop["name"] in says)}


def _saved_count(question: str, source: str, marker: str) -> str:
    return (f"The saved question “{question}” counts rows of {source} without looking at `{marker}`, which marks rows "
            "that another row replaces. Leave those out, or say that they are included.")


def _double_counts(
    catalog: Mapping[str, Any], definitions: Mapping[str, Any], recipes: Mapping[str, str],
) -> Iterator[tuple[str, str, str]]:
    marked = {alias: found for alias, definition in definitions.items() if (found := _replaced_rows(definition))}
    for alias, definition in definitions.items():
        for prop in _properties(definition):
            said = prop.get("description") or ""
            if not _COUNT_NAME.search(prop["name"]) or _SAYS_REPLACED.search(said):
                continue
            words = set(re.findall(r"\w+", said))
            for source, (marker, keys) in marked.items():
                if source != alias and words & keys:
                    yield alias, "CATALOG-REVIEW-COUNT-REPLACED", (
                        f"`{prop['name']}` in {alias} counts rows of {source}, where `{marker}` marks rows that "
                        "another row replaces. Its note doesn't say whether those are counted. Leave them out, or "
                        "say that they are included.")
    aliases = {dataset["id"]: dataset["alias"] for dataset in catalog.get("datasets", ())}
    for dataset_id, question in _prepared_counts(catalog):
        source = aliases.get(dataset_id)
        if source in marked:
            yield source, "CATALOG-REVIEW-COUNT-REPLACED", _saved_count(question, source, marked[source][0])
    for recipe in catalog.get("recipes", ()):
        sql = _SQL_COMMENT.sub(" ", recipes.get(recipe["id"], ""))
        if not _AGGREGATE.search(sql):
            continue
        inputs = {value for value in recipe.get("inputs", {}).values() if isinstance(value, str)}
        for source in sorted(inputs & marked.keys()):
            marker = marked[source][0]
            if not re.search(rf"\b{re.escape(marker)}\b", sql):
                yield source, "CATALOG-REVIEW-COUNT-REPLACED", _saved_count(
                    recipe.get("title") or recipe["id"], source, marker)


def _prepared_counts(catalog: Mapping[str, Any]) -> Iterator[tuple[str, str]]:
    """The dataset ID and question of each count that a publisher saved with its catalog."""
    for project in catalog.get("extensions", {}).get(ASSEMBLY, {}).get("projectExtensions", ()):
        for record in project.get("extensions", {}).get(DISCOVERY, {}).get("records", ()):
            for view in record.get("preparedViews", ()):
                if view.get("kind") == "valueCounts":
                    yield record["target"].get("datasetId"), view["question"]


def shared_titles(titles: Iterable[tuple[str, str]]) -> list[dict[str, Any]]:
    """Warn once for each title that several tables have. Each pair is a table's name and its title."""
    tables: dict[str, list[str]] = defaultdict(list)
    shown: dict[str, str] = {}
    for name, title in titles:
        same = " ".join(title.casefold().split())
        shown.setdefault(same, title)
        if name not in tables[same]:
            tables[same].append(name)
    return [diagnostic("CATALOG-REVIEW-TITLE-SHARED",
                       f"{len(names)} tables are called “{shown[same]}”: {', '.join(sorted(names))}. Say in each title "
                       "how it differs, such as the source or the years.", severity="warning")
            for same, names in sorted(tables.items()) if len(names) > 1]


def table_titles(catalog: Mapping[str, Any], name: str | None = None) -> list[tuple[str, str]]:
    """Each table's name and title. `name` is the catalog's, for comparing several catalogs."""
    definitions = _definitions(catalog)
    return [(f"{name}/{dataset['alias']}" if name else dataset["alias"], title) for dataset in catalog.get("datasets", ())
            if (title := _title(dataset, definitions.get(dataset["alias"], {})))]


def review_catalog(
    catalog: Mapping[str, Any],
    *,
    recipes: Mapping[str, str] | None = None,
    constants: Mapping[str, Mapping[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Return one warning for each thing in a compiled catalog that would mislead a reader.

    `recipes` holds the SQL of each saved question by its ID. `constants` holds, by dataset alias, the columns
    whose value is the same on every row.
    """
    definitions = _definitions(catalog)
    disclosed = catalog.get("extensions", {}).get(ASSEMBLY, {}).get("disclosedDefinitionPaths")
    pointers = {dataset["alias"]: f"/datasets/{index}" for index, dataset in enumerate(catalog.get("datasets", ()))}
    found: list[tuple[str, str, str]] = []
    for dataset in catalog.get("datasets", ()):
        alias = dataset["alias"]
        definition = definitions.get(alias, {})
        found.extend((alias, *finding) for finding in (
            *_unreadable_columns(alias, definition, None if disclosed is None else disclosed.get(alias, [])),
            *_conflicting_notes(alias, _notes(dataset, definition), definition, (constants or {}).get(alias, {})),
            *_title_findings(alias, _title(dataset, definition)),
            *_unexplained_counts(alias, definition),
        ))
    found.extend(_double_counts(catalog, definitions, recipes or {}))
    return [
        *(diagnostic(code, message, path="catalog.ddk.json", pointer=pointers.get(alias, ""), severity="warning")
          for alias, code, message in found),
        *shared_titles(table_titles(catalog)),
    ]


def saved_sql(catalog: Mapping[str, Any], artifacts: Mapping[str, bytes]) -> dict[str, str]:
    """The SQL of each saved question whose file is in the catalog's output, by the question's ID."""
    return {recipe["id"]: artifacts[recipe["sql"]].decode("utf-8", "replace")
            for recipe in catalog.get("recipes", ()) if recipe.get("sql") in artifacts}


def release_values(metadata: Any) -> dict[str, str]:
    """Columns that name a release and hold one text value on every row, from a Parquet file's footer."""
    try:
        return _release_values(metadata)
    except Exception as exc:  # noqa: BLE001 - an odd footer must not stop a publication
        LOG.warning("Couldn't compare the notes with a file's own values: %s: %s", type(exc).__name__, exc)
        return {}


def _release_values(metadata: Any) -> dict[str, str]:
    found: dict[str, set[str] | None] = {}
    for group in range(metadata.num_row_groups):
        for index in range(metadata.num_columns):
            name = metadata.schema.column(index).path
            if not RELEASE_COLUMN.search(name) or "." in name or found.get(name, ()) is None:
                continue
            stats = metadata.row_group(group).column(index).statistics
            if (stats is None or not stats.has_min_max or not stats.has_null_count or stats.null_count
                    or not isinstance(stats.min, str) or stats.min != stats.max):
                found[name] = None
            else:
                found.setdefault(name, set()).add(stats.min)
    return {name: next(iter(values)) for name, values in found.items() if values and len(values) == 1}


def shared_values(files: Sequence[Mapping[str, str]]) -> dict[str, str]:
    """The release values that every file of one table agrees on."""
    return {name: value for name, value in (files[0] if files else {}).items()
            if all(file.get(name) == value for file in files)}


def review_before_publishing(
    catalog: Mapping[str, Any], artifacts: Mapping[str, bytes], constants: Mapping[str, Mapping[str, str]] | None = None,
) -> tuple[dict[str, Any], ...]:
    """Review a release and log what it finds. A mistake in the review itself is reported, never raised."""
    try:
        findings = review_catalog(catalog, recipes=saved_sql(catalog, artifacts), constants=constants)
    except Exception as exc:  # noqa: BLE001 - daily data updates depend on this not stopping them
        findings = [diagnostic("CATALOG-REVIEW-INCOMPLETE", f"The review stopped early, so nothing was checked: "
                               f"{type(exc).__name__}: {exc}", path="catalog.ddk.json", severity="warning")]
    log_findings(findings, str(catalog.get("id", "Catalog")))
    return tuple(findings)


def review_shared_titles(titles: Iterable[tuple[str, str]], subject: str) -> None:
    """Log each title that several tables have. A mistake in the check itself is logged, never raised."""
    try:
        log_findings(shared_titles(titles), subject)
    except Exception as exc:  # noqa: BLE001 - a refresh must not stop because of this check
        LOG.warning("%s: couldn't compare the titles of its tables: %s: %s", subject, type(exc).__name__, exc)


def log_findings(findings: Sequence[Mapping[str, Any]], subject: str) -> None:
    """Write findings to the `ddk.review` log, which goes to standard error unless the caller sets it up."""
    if not findings:
        return
    LOG.warning("%s: %d warnings about what could mislead a reader. Publishing goes on.", subject, len(findings))
    for finding in findings[:LOGGED_FINDINGS]:
        LOG.warning("  %s: %s", finding["code"], finding["message"])
    if len(findings) > LOGGED_FINDINGS:
        LOG.warning("  %d more are not shown here. `ddk review` lists them all.", len(findings) - LOGGED_FINDINGS)
