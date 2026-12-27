"""Deterministic ODCS 3.x -> DocSpec SQL zero-counter and join-metrics compiler (Decision 3A / S3a)."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator, Mapping
from datetime import date, datetime, time
from decimal import Decimal
from hashlib import sha256
import math
import re
from types import NoneType
from typing import Any, Literal, TYPE_CHECKING

from .catalog_access import CatalogError
from .column_meaning import column_meaning, declared_years, declares_meaning
from .documents import CodedError, json_dumps

if TYPE_CHECKING:
    import pyarrow as pa

    from .inventory import Artifact, ProjectInventory

_SUPPORTED_SQL_DIALECTS = frozenset({"datafusion", "duckdb"})
_TS_OFFSET_RE = re.compile(
    r"[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$"
)


def _validate_dialect(dialect: Any) -> Literal["datafusion", "duckdb"]:
    """Validate that *dialect* is an explicitly supported SQL compiler target."""
    if not isinstance(dialect, str) or dialect not in _SUPPORTED_SQL_DIALECTS:
        raise CodedError(
            "QUALITY-DIALECT-UNSUPPORTED",
            f"Unsupported SQL dialect {dialect!r} (expected 'datafusion' or 'duckdb')."
        )
    return dialect  # type: ignore[return-value]


def quote_sql_ident(name: str) -> str:
    """Quote a SQL identifier using standard double-quote escaping."""
    return '"' + str(name).replace('"', '""') + '"'


def _format_decimal_literal(value: Decimal) -> str:
    if not value.is_finite():
        raise CodedError("QUALITY-NUMBER-UNSUPPORTED", f"Non-finite numeric literal is not supported in SQL: {value!r}.")
    if value == 0:
        return "0"
    norm = value.normalize()
    _, _, exp = norm.as_tuple()
    if isinstance(exp, int) and -40 <= exp <= 40:
        return format(norm, "f")
    return str(norm)


def format_sql_literal(
    value: Any,
    logical_type: str | None = None,
    *,
    dialect: Literal["datafusion", "duckdb"] = "datafusion",
) -> str:
    """Format a scalar Python value as a deterministic SQL literal."""
    dialect = _validate_dialect(dialect)
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise CodedError("QUALITY-NUMBER-UNSUPPORTED", f"Non-finite numeric literal is not supported in SQL: {value!r}.")
        return repr(value)
    if isinstance(value, Decimal):
        return _format_decimal_literal(value)
    raw = str(value)
    text = raw.replace("'", "''")
    if logical_type == "date":
        return f"DATE '{text}'"
    if logical_type == "timestamp":
        if dialect == "duckdb" and _TS_OFFSET_RE.search(raw.strip()):
            return f"CAST('{text}' AS TIMESTAMPTZ)"
        return f"CAST('{text}' AS TIMESTAMP)"
    return f"'{text}'"


_NUMBER_TEXT = re.compile(r"[+-]?\d+(\.\d+)?")
_TIMESTAMP_TEXT = re.compile(r"\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d(:?\d\d)?)?)?")
_TEXT_TYPES = ("string", "large_string", "string_view")
_EXACT_TYPES = ("integer", "decimal")


def declared_type(prop: Mapping[str, Any]) -> pa.DataType | None:
    """The Arrow type that a property declares, or None when it declares none that DDK knows."""
    import pyarrow as pa

    from .docspec_recipe_gate import UnmappedSchemaError, odcs_property_to_pyarrow
    try:
        return odcs_property_to_pyarrow(dict(prop), pa)
    except UnmappedSchemaError:
        return None


def _is_type(dtype: pa.DataType | None, *names: str) -> bool:
    import pyarrow.types as types

    return dtype is not None and any(getattr(types, f"is_{name}")(dtype) for name in names)


def _is_iso(kind: type[date] | type[datetime] | type[time], value: str) -> bool:
    try:
        kind.fromisoformat(value)
    except ValueError:
        return False
    return True


def _number_literal(value: Any, dtype: pa.DataType) -> str | None:
    """A number of the column's own kind, because DataFusion rounds a decimal that it compares with a float."""
    if _is_type(dtype, "floating"):
        text = format_sql_literal(value)
        fits = value == 0 or 1.2e-38 < abs(value) < 3.4e38
        return f"CAST({text} AS REAL)" if _is_type(dtype, "float32") and fits else text
    number = Decimal(str(value))
    if _is_whole(number) and -(2**63) <= number < 2**63:
        return str(int(number))
    _, digits, exponent = number.as_tuple()
    scale = max(-exponent, 0)
    precision = max(len(digits) + max(exponent, 0), scale)
    return f"CAST('{number:f}' AS DECIMAL({precision},{scale}))" if precision <= 38 else None


def _typed_literal(value: Any, dtype: pa.DataType | None, logical_type: str | None, dialect: Any) -> str | None:
    """The value as SQL for a column of this type, or None when the column can't hold such a value."""
    if value is None or isinstance(value, (Mapping, list)):
        return None
    if dtype is None:
        return format_sql_literal(value, logical_type, dialect=dialect)
    if _is_type(dtype, "boolean"):
        return {"true": "TRUE", "false": "FALSE"}.get(str(value).lower())
    if isinstance(value, bool):
        return None
    if _is_type(dtype, *_EXACT_TYPES, "floating"):
        if isinstance(value, str):
            if not _NUMBER_TEXT.fullmatch(value):
                return None
            value = Decimal(value)
        return _number_literal(value, dtype)
    if _is_type(dtype, *_TEXT_TYPES):
        return format_sql_literal(value if isinstance(value, str) else format_sql_literal(value))
    if not isinstance(value, str) or _is_type(dtype, "nested"):
        return None
    if _is_type(dtype, "date"):
        return format_sql_literal(value, "date") if len(value) == 10 and _is_iso(date, value) else None
    if _is_type(dtype, "timestamp"):
        known = _TIMESTAMP_TEXT.fullmatch(value) and _is_iso(datetime, value)
        return format_sql_literal(value, "timestamp", dialect=dialect) if known else None
    if _is_type(dtype, "time") and not _is_iso(time, value):
        return None
    return format_sql_literal(value)


def _format_table_ref(table_name, table_schema=None):
    """Format an optional schema-qualified SQL table identifier."""
    quoted_name = quote_sql_ident(table_name)
    if table_schema:
        return (
            f"{table_schema}.{quoted_name}"
            if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", table_schema)
            else f"{quote_sql_ident(table_schema)}.{quoted_name}"
        )
    return quoted_name


def _table_ref_variants(table_name, table_schema=None):
    """Return acceptable canonical SQL table reference spellings."""
    name_forms = {quote_sql_ident(table_name)}
    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", table_name):
        name_forms.add(table_name)
    if not table_schema:
        return name_forms
    schema_forms = {quote_sql_ident(table_schema)}
    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", table_schema):
        schema_forms.add(table_schema)
    return {f"{sf}.{nf}" for sf in schema_forms for nf in name_forms}


def _substitute_template(sql_text, table_ref, column=None):
    """Substitute ODCS ${object}/${table} and ${property}/${column} placeholders."""
    rendered = sql_text
    for token in ("${object}", "{object}", "${table}", "{table}"):
        rendered = rendered.replace(token, table_ref)
    if column is not None:
        for token in ("${property}", "{property}", "${column}", "{column}"):
            rendered = rendered.replace(token, column)
    return _query_text(rendered)


_SQL_PARTS = re.compile(r"""'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|/\*.*?\*/|.""", re.DOTALL)


def _query_text(sql):
    """The query without the semicolons and comments after it, which would break the SQL around it."""
    parts = _SQL_PARTS.findall(sql)
    while parts and (parts[-1].isspace() or parts[-1] == ";" or parts[-1].startswith(("--", "/*"))):
        parts.pop()
    return "".join(parts).strip()


def _safe_query_suffix(text):
    slug = re.sub(r"[^A-Za-z0-9_]+", "_", text).strip("_")
    return slug or sha256(text.encode("utf-8")).hexdigest()[:12]


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float, Decimal)) and not isinstance(value, bool)


def _is_whole(value: int | float | Decimal) -> bool:
    # `%` stops at decimals of more than 28 digits.
    return value == value.to_integral_value() if isinstance(value, Decimal) else value % 1 == 0


_LISTED = re.compile(r"\s*SELECT\s+COUNT\(\*\)\s+FROM\s*\((.*)\)\s*AS\s+wrong_rows\s*", re.IGNORECASE | re.DOTALL)


def row_rule(quality: Any) -> dict[str, Any] | None:
    """The query inside a standard SQL check that counts wrong rows, and the other tables it reads.

    The check is ``SELECT COUNT(*) FROM (query) AS wrong_rows`` with ``mustBe: 0`` and a ``wrongRows`` custom property.
    None for any other rule, and an empty dictionary for a check that has the property but not this shape.
    """
    if not isinstance(quality, Mapping):
        return None
    found = [item.get("value") for item in quality.get("customProperties") or ()
             if isinstance(item, Mapping) and (item.get("vendor"), item.get("property")) == ("ddk", "wrongRows")]
    if not found:
        return None
    query = quality.get("query")
    listed = _LISTED.fullmatch(query) if isinstance(query, str) else None
    if len(found) != 1 or not isinstance(found[0], Mapping) or set(found[0]) - {"from"} or not listed or not _is_text(listed[1]):
        return {}
    if quality.get("type") != "sql" or quality.get("mustBe") != 0 or len(set(quality) & {*COMPARE, *BETWEEN}) != 1:
        return {}
    tables = found[0].get("from", [])
    if not isinstance(tables, list) or not all(_is_text(name) for name in tables):
        return {}
    return {"rows": listed[1], "from": tables}


COMPARE = {"mustBe": "=", "mustNotBe": "<>", "mustBeGreaterThan": ">", "mustBeGreaterOrEqualTo": ">=",
           "mustBeLessThan": "<", "mustBeLessOrEqualTo": "<="}
BETWEEN = {"mustBeBetween": "BETWEEN", "mustNotBeBetween": "NOT BETWEEN"}


def _expected(quality: Mapping[str, Any], value: str) -> str | None:
    """The rule's comparisons of `value`, as SQL. None when one of them is not a number or a pair of numbers."""
    parts = []
    for key, operator in COMPARE.items():
        if quality.get(key) is not None:
            if not _is_number(quality[key]):
                return None
            parts.append(f"{value} {operator} {format_sql_literal(quality[key])}")
    for key, operator in BETWEEN.items():
        if quality.get(key) is not None:
            pair = quality[key]
            if not isinstance(pair, list) or len(pair) != 2 or not all(_is_number(number) for number in pair):
                return None
            parts.append(f"{value} {operator} {format_sql_literal(pair[0])} AND {format_sql_literal(pair[1])}")
    return " AND ".join(parts) or f"{value} = 0"


def _expected_answer(quality: Mapping[str, Any], value: str, dialect: str) -> str | None:
    """The same for the answer of a SQL rule, which can be any kind of number, or true or false."""
    used = [quality[key] for key in (*COMPARE, *BETWEEN) if quality.get(key) is not None]
    if len(used) == 1 and isinstance(quality.get("mustBe"), bool):
        return f"CAST({value} AS VARCHAR) = '{str(quality['mustBe']).lower()}'"
    numbers = [number for given in used for number in (given if isinstance(given, list) else [given])]
    if dialect == "datafusion" and any(_is_number(number) and not _is_whole(number) for number in numbers):
        # DataFusion turns the decimal 8.62 into 8.620000000000001. Its text gives the nearest number.
        value = f"CAST(CAST({value} AS VARCHAR) AS DOUBLE)"
    # NaN counts as more than every number, so it could pass without being an answer.
    expected = _expected(quality, value)
    return expected and f"{expected} AND lower(CAST({value} AS VARCHAR)) <> 'nan'"


def _exact_count(quality: Mapping[str, Any]) -> bool:
    """Whether the rule only asks for a whole number of rows, which a plain counter can check."""
    used = [key for key in (*COMPARE, *BETWEEN) if quality.get(key) is not None]
    return quality.get("unit") in (None, "rows") and (not used or used == ["mustBe"] and _is_int(quality["mustBe"]))


def counted(value: Any) -> int | float | Decimal | None:
    """A query's answer as a number, whole when it can be. None when it is not a number."""
    if isinstance(value, Mapping) and set(value) == {"$number"}:
        value = Decimal(value["$number"])
    if not _is_number(value) or not math.isfinite(value):
        return None
    return int(value) if _is_whole(value) else value


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _metric(quality: Mapping[str, Any]) -> str | None:
    """The name of a library rule's metric, empty when it has none. None for every other type of rule."""
    if (quality.get("type") or "library").strip() != "library":
        return None
    return (quality.get("metric") or quality.get("rule") or "").strip()


def _means_none(quality: Mapping[str, Any]) -> bool:
    """Whether the rule allows no wrong row at all, so that a counter must give 0."""
    return _exact_count(quality) and not quality.get("mustBe")


def _listed_rules(owner: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    return [rule for rule in owner.get("quality") or () if isinstance(rule, Mapping)]


def tables_read(schema_obj: Mapping[str, Any]) -> Iterator[str]:
    """The other tables that the rules of a table and its columns read."""
    owners = [schema_obj]
    while owners:
        owner = owners.pop()
        for rule in _listed_rules(owner):
            yield from (row_rule(rule) or {}).get("from", ())
        owners += owner.get("properties") or ()


def _duplicates(columns: list[str], table: str, blanks: bool = False) -> str:
    """Counts the values, or combinations of values, that more than one row has. A row with a blank counts only on request."""
    listed = ", ".join(columns)
    present = " AND ".join(f"{column} IS NOT NULL" for column in columns)
    where = "" if blanks else f"WHERE {present} "
    return f"SELECT COUNT(*) FROM (SELECT {listed} FROM {table} {where}GROUP BY {listed} HAVING COUNT(*) > 1) AS _dup"


# The limits of `logicalTypeOptions` and what a wrong value looks like.
_SIZES = {
    "minLength": ("length", "character_length", "<", "have character length >= {}"),
    "maxLength": ("length", "character_length", ">", "have character length <= {}"),
    "minItems": ("array_length", "array_length", "<", "contain at least {} item(s)"),
    "maxItems": ("array_length", "array_length", ">", "contain at most {} item(s)"),
}
_BOUNDS = {"minimum": ("<", ">="), "exclusiveMinimum": ("<=", ">"), "maximum": (">", "<="), "exclusiveMaximum": (">=", "<")}
# A rule without a metric compares each value of the column.
_VALUE_RULES = {"minimum": "<", "mustBeGreaterOrEqualTo": "<", "exclusiveMinimum": "<=", "mustBeGreaterThan": "<=",
                "maximum": ">", "mustBeLessOrEqualTo": ">", "exclusiveMaximum": ">=", "mustBeLessThan": ">=", "mustNotBe": "="}
# Options that describe a type. They are not limits that DDK checks.
_DESCRIPTIVE = {"format", "timezone", "defaultTimezone", "precision", "scale", "byteLength", "elementType",
                "distanceMetric", "embeddingModel", "embeddingModelVersion"}


def _outside(quality: Mapping[str, Any], column: str, literal: Callable[[Any], str | None]) -> str | None:
    """What a value that breaks the comparisons looks like. None when there are none, or when DDK can't check one."""
    if quality.get("mustBe") is not None or quality.get("unit") not in (None, "rows"):
        return None
    tests = [(f"{column} {operator} {{}}", [quality[key]])
             for key, operator in _VALUE_RULES.items() if quality.get(key) is not None]
    tests += [(form, quality[key]) for key, form in (("mustBeBetween", f"({column} < {{}} OR {column} > {{}})"),
                                                     ("mustNotBeBetween", f"{column} BETWEEN {{}} AND {{}}"))
              if quality.get(key) is not None]
    parts = []
    for form, values in tests:
        known = [literal(value) for value in values] if isinstance(values, list) else []
        if len(known) != form.count("{}") or None in known:
            return None
        parts.append(form.format(*known))
    return " OR ".join(parts) or None


def _options(prop: Mapping[str, Any]) -> dict[str, Any]:
    """The type options that are set. An exclusive bound written as `true` takes its number from the plain one."""
    found = prop.get("logicalTypeOptions")
    options = {key: value for key, value in found.items() if value is not None} if isinstance(found, Mapping) else {}
    for plain, exclusive in (("minimum", "exclusiveMinimum"), ("maximum", "exclusiveMaximum")):
        if isinstance(options.get(exclusive), bool) and options.pop(exclusive) and plain in options:
            options[exclusive] = options.pop(plain)
    return options


def _has_rules(prop: Any) -> bool:
    """Whether a list's items, or anything inside them, have rules of their own."""
    return isinstance(prop, Mapping) and (
        any(prop.get(key) for key in ("required", "unique", "primaryKey", "enum", "quality"))
        or bool(set(_options(prop)) - _DESCRIPTIVE)
        or any(_has_rules(child) for child in (prop.get("items"), *(prop.get("properties") or ()))))


def compile_odcs_quality_counters(
    schema_obj: dict[str, Any],
    table_name: str,
    *,
    query_name: str | None = None,
    table_schema: str | None = "outputs",
    dialect: Literal["datafusion", "duckdb"] = "datafusion",
    column_types: Mapping[str, pa.DataType] | None = None,
) -> dict[str, Any]:
    """Lower standard ODCS 3.x quality rules on an object/properties into SQL zero-counters.

    Every uniqueness check lowers to a spill-capable ``GROUP BY ... HAVING COUNT(*) > 1`` subquery
    rather than ``COUNT(DISTINCT ...)`` so datasets with multiple unique columns never trigger
    multi-distinct planner failures or unbounded in-memory hash sets.

    Supported dialects:
      - ``"datafusion"`` (default): emits DocSpec DataFusion SQL (``regexp_like``, ``array_distinct``).
      - ``"duckdb"``: emits native DuckDB SQL (``regexp_matches``, ``list_distinct``).

    By default ``table_schema="outputs"`` targets the exported ``outputs.<table_name>`` relation
    registered by ``docspec`` after Parquet materialization. Pass ``table_schema=None`` only when
    compiling counters against an unqualified standalone or input relation.

    A value in a rule is written in its column's type. ``column_types`` gives the types of a known file.
    Without it, they are the types that the contract declares.

    Returns a dictionary containing:
      - ``table``: target table/view name in the JobSpec
      - ``tableSchema``: target SQL schema (``"outputs"`` or ``None``)
      - ``dialect``: target SQL dialect (``"datafusion"`` or ``"duckdb"``)
      - ``rules``: ordered list of compiled rule descriptors
      - ``queries``: ordered list of ``{"name": ..., "sql": ...}`` query objects
      - ``unmapped``: list of ODCS rules outside the zero-counter SQL profile
    """
    dialect = _validate_dialect(dialect)
    if not isinstance(schema_obj, dict):
        raise ValueError("Expected an ODCS schema object dictionary.")
    if not isinstance(table_name, str) or not table_name.strip():
        raise ValueError("Expected a non-empty SQL table/view name.")

    regex_fn = "regexp_matches" if dialect == "duckdb" else "regexp_like"

    quoted_table = _format_table_ref(table_name, table_schema)
    table_slug = _safe_query_suffix(table_name)
    aggregate_query_name = query_name or f"odcs_counters_{table_slug}"
    all_rows = f"SELECT COUNT(*) FROM {quoted_table}"

    rules = []
    scalar_projections = []
    explicit_queries = []
    unmapped = []
    rule_ids, query_names, column_names, unique_columns = set(), {aggregate_query_name}, set(), set()

    def unused(candidate, taken, separator, fold=str):
        name, suffix = candidate, 2
        while fold(name) in taken:
            name, suffix = f"{candidate}{separator}{suffix}", suffix + 1
        taken.add(fold(name))
        return name

    def refuse(rule_id, reason):
        unmapped.append({"id": str(rule_id), "reason": reason})

    def add_aggregate(rule_id, kind, sql, description):
        rid = unused(str(rule_id), rule_ids, ":")
        # DuckDB takes two column names that differ only in case for one.
        column = unused(rid, column_names, ":", str.lower)
        scalar_projections.append(f"{sql} AS {quote_sql_ident(column)}")
        rules.append({"id": rid, "kind": kind, "query": aggregate_query_name, "column": column, "sql": sql,
                      "mustBe": 0, "description": description})

    def add_counter(rule_id, kind, wrong, description):
        add_aggregate(rule_id, kind, f"COUNT(CASE WHEN {wrong} THEN 1 END)", description)

    def add_query(rule_id, kind, preferred, sql, description, must_be=0, **more):
        rid = unused(str(rule_id), rule_ids, ":")
        name = unused(preferred, query_names, "_")
        explicit_queries.append({"name": name, "sql": sql})
        rules.append({"id": rid, "kind": kind, "query": name, "column": None, "sql": sql, "mustBe": must_be,
                      "description": description, **more})

    def add_measured(rule_id, kind, preferred, measure_sql, expected, description):
        """Compare a number that SQL measures. The query gives 1 when the comparison fails, and 0 when it holds."""
        if expected is None:
            refuse(rule_id, "The rule's comparison is not one that DDK can check.")
            return
        # The line break keeps a comment on the last line from hiding the bracket.
        add_query(rule_id, kind, preferred, f"SELECT CASE WHEN {expected} THEN 0 ELSE 1 END AS {quote_sql_ident(rule_id)} "
                  f"FROM (SELECT ({measure_sql}\n) AS n) AS _measured", description)

    def add_count(quality, rule_id, kind, preferred, count_sql, description):
        """Compare a number of rows, or the share they are of all rows."""
        unit = quality.get("unit")
        if unit not in (None, "rows", "percent") or unit == "percent" and kind == "row_count":
            refuse(rule_id, f"The rule's unit is not one that DDK can check: {unit}.")
            return
        if unit == "percent":
            count_sql = f"SELECT COALESCE(100.0 * ({count_sql}) / NULLIF(({all_rows}), 0), 0)"
        add_measured(rule_id, kind, preferred, count_sql, _expected(quality, "_measured.n"), description)

    def add_duplicates(quality, rule_id, preferred, columns, description, blanks=False):
        sql = _duplicates(columns, quoted_table, blanks)
        if _exact_count(quality):
            add_query(rule_id, "uniqueness", preferred, sql, description, quality.get("mustBe") or 0)
        else:
            add_count(quality, rule_id, "uniqueness", preferred, sql, description)

    def add_sql(quality, rule_id, description, column=None):
        listed = row_rule(quality)
        if listed == {}:
            refuse(rule_id, "A rule that lists the wrong rows needs the query SELECT COUNT(*) FROM (...) AS "
                   "wrong_rows and mustBe 0, and may name the other tables it reads in `from`.")
        elif listed:
            rows_sql = _substitute_template(listed["rows"], quoted_table, column)
            add_query(rule_id, "rows", f"odcs_rows_{table_slug}_{_safe_query_suffix(rule_id)}",
                      f"SELECT COUNT(*) FROM ({rows_sql}\n) AS _rows", description, rowsSql=rows_sql, **{"from": listed["from"]})
        elif not _is_text(quality.get("query")):
            refuse(rule_id, "A sql rule needs a query.")
        else:
            sql = _substitute_template(quality["query"], quoted_table, column)
            preferred = quality.get("id") or quality.get("name") or f"odcs_sql_{_safe_query_suffix(rule_id)}"
            # The query returns the number itself, so its unit is only a label.
            if _exact_count({**quality, "unit": None}):
                add_query(rule_id, "sql", preferred, sql, description, quality.get("mustBe") or 0)
            else:
                add_measured(rule_id, "sql", preferred, sql,
                             _expected_answer(quality, "_measured.n", dialect), description)

    def add_years(name, col, year, listed):
        known = ", ".join(map(str, listed))
        add_counter(f"{name}:years", "years", f"{col} IS NOT NULL AND ({year} IS NULL OR {year} NOT IN ({known}))",
                    f"Property {name!r} must be blank outside {known}.")
        # One term for each year, because several COUNT(DISTINCT ...) in one query can fail to plan.
        absent = " + ".join(
            f"CASE WHEN COUNT(CASE WHEN {year} = {value} THEN {col} END) = 0 THEN 1 ELSE 0 END" for value in listed)
        add_aggregate(f"{name}:years-present", "years", absent, f"Property {name!r} must have a value in each of {known}.")

    def add_property(prop, name, col, dtype, present=""):
        """Add the rules of a column, or of a field inside an object column. `present` tests that the object is there."""
        if _is_type(dtype, "dictionary"):
            dtype = dtype.value_type
        lt = prop.get("logicalType")
        options = _options(prop)
        prop_quality = _listed_rules(prop)
        is_null = f"{present}{col} IS NULL"

        def literal(value):
            return _typed_literal(value, dtype, lt, dialect)

        def bound(value):
            # Text sorts by its letters, so a number says nothing about it.
            return None if _is_type(dtype, *_TEXT_TYPES) and not isinstance(value, str) else literal(value)

        def listed(values):
            """The values that the column can hold. No row has any of the others."""
            return ", ".join(known for value in values if (known := literal(value)) is not None)

        def not_in(values):
            return f"{col} NOT IN ({known})" if (known := listed(values)) else "TRUE"

        def not_matching(pattern):
            return f"NOT {regex_fn}({col}, {format_sql_literal(pattern)})"

        def is_nan():
            """NaN counts as more than every number, so it would pass a lower limit."""
            can_be = _is_type(dtype, "floating") if dtype is not None else lt in (None, "number")
            return "" if not can_be else f" OR lower(CAST({col} AS VARCHAR)) = 'nan'"

        def add_wrong(quality, rule_id, kind, wrong, description):
            if _means_none(quality):
                add_counter(rule_id, kind, wrong, description)
            else:
                preferred = quality.get("id") or quality.get("name") or f"odcs_measured_{table_slug}_{_safe_query_suffix(rule_id)}"
                add_count(quality, rule_id, kind, preferred, f"{all_rows} WHERE {wrong}", description)

        def add_limit(key, kind, wrong, words):
            add_counter(f"{name}:{key}", kind, f"{col} IS NOT NULL AND {wrong}", f"Property {name!r} must {words}.")

        if prop.get("required") is True and not any(
                _metric(q) in {"nullValues", "notNull"} and _means_none(q) for q in prop_quality):
            add_counter(f"{name}:required", "not_null", is_null, f"Property {name!r} must not be NULL.")

        if prop.get("unique") is True:
            unique_columns.add(name)
            add_duplicates({}, f"{name}:unique", f"odcs_uniq_{table_slug}_{_safe_query_suffix(name)}", [col],
                           f"Property {name!r} must have no duplicate non-null values.")

        enum = prop["enum"] if isinstance(prop.get("enum"), list) else options.get("enum")
        if isinstance(enum, list):
            values = [item["value"] if isinstance(item, Mapping) and "value" in item else item for item in enum]
            add_limit("enum", "enum", not_in(values), "belong to its declared enum")

        def add_size(key):
            kind, measure, operator, words = _SIZES[key]
            size = counted(options[key])
            if not _is_int(size) or size < 0:
                refuse(f"{name}:{key}", "Write the limit as a whole number.")
                return
            if (operator, size) == ("<", 0):
                return
            if kind == "length" and _is_type(dtype, "binary", "large_binary", "fixed_size_binary", "binary_view"):
                measure = "octet_length"
            measured = f"COALESCE({measure}({col}), 0)" if kind == "array_length" else f"{measure}({col})"
            add_limit(key, kind, f"{measured} {operator} {size}", words.format(size))

        for key in ("minLength", "maxLength"):
            if key in options:
                add_size(key)
        if isinstance(options.get("pattern"), str) and options["pattern"]:
            add_limit("pattern", "pattern", not_matching(options["pattern"]), f"match regex {options['pattern']!r}")
        for key in ("minItems", "maxItems"):
            if key in options:
                add_size(key)
        if options.get("uniqueItems") is True:
            if dialect == "duckdb":
                distinct_items_sql = (
                    f"(COALESCE(array_length(list_distinct({col})), 0) + "
                    f"CASE WHEN list_position({col}, NULL) IS NOT NULL THEN 1 ELSE 0 END)"
                )
            else:
                distinct_items_sql = f"COALESCE(array_length(array_distinct({col})), 0)"
            add_limit("uniqueItems", "unique_items", f"COALESCE(array_length({col}), 0) <> {distinct_items_sql}",
                      "contain no duplicate array items")
        for key, (operator, words) in _BOUNDS.items():
            if key in options:
                if (limit := bound(options[key])) is None:
                    refuse(f"{name}:{key}", f"The column can't be compared with {options[key]!r}.")
                else:
                    wrong = f"{col} {operator} {limit}"
                    if operator.startswith("<") and (nan := is_nan()):
                        wrong = f"({wrong}{nan})"
                    add_limit(key, "range", wrong, f"be {words} {options[key]}")
        if "multipleOf" in options:
            step = options["multipleOf"]
            # Binary fractions such as 0.1 have no exact multiples.
            exact = _is_type(dtype, *_EXACT_TYPES) or _is_number(step) and _is_whole(step) and _is_type(dtype, "floating")
            if exact and _is_number(step) and step > 0 and (divisor := literal(step)):
                add_limit("multipleOf", "multiple", f"{col} % {divisor} <> 0", f"be a multiple of {step}")
            else:
                refuse(f"{name}:multipleOf", "Only a whole number, or a column of decimals, can be checked exactly.")
        for key, kind in (("enum", list), ("pattern", str), ("uniqueItems", bool)):
            if key in options and not isinstance(options[key], kind):
                refuse(f"{name}:{key}", f"DDK can't read {options[key]!r}.")
        checked = {*_SIZES, *_BOUNDS, "enum", "pattern", "uniqueItems", "multipleOf"}
        for key in sorted(set(options) - checked - _DESCRIPTIVE):
            refuse(f"{name}:{key}", "DDK does not check this option.")

        # Zero and years from the column's declared meaning (DDK-POLICY-010)
        meaning = column_meaning(prop) or {}
        if declares_meaning(prop) and not meaning:
            refuse(f"{name}:meaning", "Write one meaning, as an object.")
        if meaning.get("zero") == "never":
            add_counter(f"{name}:zero", "zero", f"{col} = 0", f"Property {name!r} must never be 0.")
        if "years" in meaning:
            years = declared_years(meaning)
            if years is None:
                refuse(f"{name}:years", "Give years as a column and a list of whole numbers.")
            else:
                add_years(name, col, quote_sql_ident(years[0]), sorted(years[1]))

        for index, q in enumerate(prop_quality):
            raw_id = str(q.get("id") or q.get("name") or f"{name}:quality:{index}")
            desc = q.get("description") or f"Property {name!r} quality rule {raw_id!r}."
            metric = _metric(q)
            args = q.get("arguments") if isinstance(q.get("arguments"), Mapping) else {}
            valid, pattern = (args.get(key, q.get(key)) for key in ("validValues", "pattern"))
            missing = args.get("missingValues")
            if (q.get("type") or "").strip() == "sql":
                add_sql(q, raw_id, desc, col)
            elif metric in {"nullValues", "notNull"}:
                add_wrong(q, raw_id, "not_null", is_null, desc)
            elif metric in {"duplicateValues", "unique"}:
                preferred = q.get("id") or q.get("name") or f"odcs_dup_{table_slug}_{_safe_query_suffix(raw_id)}"
                add_duplicates(q, raw_id, preferred, [col], desc)
            elif metric == "missingValues" and isinstance(missing, list) and missing:
                tests = [is_null] * (None in missing) + [f"{col} IN ({known})" for known in [listed(missing)] if known]
                add_wrong(q, raw_id, "missing", " OR ".join(tests) or "FALSE", desc)
            elif metric in {"", "invalidValues", "validValues", "pattern"} and (
                    isinstance(valid, list) and isinstance(pattern, (str, NoneType)) or valid is None and isinstance(pattern, str)):
                tests = ([] if valid is None else [not_in(valid)]) + ([] if pattern is None else [not_matching(pattern)])
                wrong = tests[0] if len(tests) == 1 else f"({' OR '.join(tests)})"
                add_wrong(q, raw_id, "pattern" if valid is None else "enum", f"{col} IS NOT NULL AND {wrong}", desc)
            elif metric == "" and (wrong := _outside(q, col, bound)):
                lower = any(q.get(key) is not None and operator.startswith("<") for key, operator in _VALUE_RULES.items())
                add_counter(raw_id, "range", f"{col} IS NOT NULL AND ({wrong}{is_nan() if lower else ''})", desc)
            else:
                refuse(raw_id, f"Unsupported property quality rule {q.get('type') or 'library'}:{metric or 'unknown'}.")

        if _has_rules(prop.get("items")):
            refuse(f"{name}:items", "DDK does not check the rules of a list's items.")
        fields = {field.name: field.type for field in dtype} if _is_type(dtype, "struct") else {}
        for child in prop.get("properties") or ():
            child_name = f"{name}.{child['name']}"
            if child.get("primaryKey") is True:
                refuse(f"{child_name}:primaryKey", "DDK checks a primary key of whole columns only.")
            add_property(child, child_name, f"{col}['{child['name'].replace(chr(39), chr(39) * 2)}']",
                         fields.get(child["name"], declared_type(child)), f"{col} IS NOT NULL AND ")

    types = dict(column_types or {})
    for prop in schema_obj.get("properties") or ():
        if isinstance(prop, Mapping) and _is_text(prop.get("name")):
            add_property(prop, prop["name"], quote_sql_ident(prop["name"]), types.get(prop["name"], declared_type(prop)))

    for index, q in enumerate(_listed_rules(schema_obj)):
        raw_id = str(q.get("id") or q.get("name") or f"object:quality:{index}")
        desc = q.get("description") or f"Dataset quality rule {raw_id!r}."
        metric = _metric(q)
        columns = q["arguments"].get("properties") if isinstance(q.get("arguments"), Mapping) else None
        preferred = q.get("id") or q.get("name")
        if (q.get("type") or "").strip() == "sql":
            add_sql(q, raw_id, desc)
        elif metric == "duplicateValues" and isinstance(columns, list) and columns:
            add_duplicates(q, raw_id, preferred or f"odcs_dup_{_safe_query_suffix(raw_id)}",
                           [quote_sql_ident(str(column)) for column in columns], desc)
        elif metric == "rowCount" and any(q.get(key) is not None for key in (*COMPARE, *BETWEEN)):
            add_count(q, raw_id, "row_count", preferred or f"odcs_rowcount_{_safe_query_suffix(raw_id)}", all_rows, desc)
        else:
            refuse(raw_id, f"Unsupported object quality rule {q.get('type') or 'library'}:{metric or 'unknown'}.")

    # Composite or single-column primaryKey / DDK rowIdentity
    pk_cols = [
        prop["name"]
        for prop in sorted(
            [p for p in (schema_obj.get("properties") or ()) if isinstance(p, dict) and p.get("primaryKey") is True],
            key=lambda p: (p.get("primaryKeyPosition") if isinstance(p.get("primaryKeyPosition"), int) else 10**9, p.get("name", "")),
        )
        if isinstance(prop.get("name"), str) and prop["name"]
    ]
    # A primary key has no blanks. A row identity can have some, so two rows with the same ones are repeated there.
    declared = {p["name"]: p for p in schema_obj.get("properties") or () if isinstance(p, dict) and _is_text(p.get("name"))}
    optional = [column for column in pk_cols if declared[column].get("required") is not True]
    warnings = []
    if optional:
        # The contract doesn't state this rule, and live tables have such blanks, so it warns and never fails a table.
        blank = " OR ".join(f"{quote_sql_ident(column)} IS NULL" for column in optional)
        warnings.append({"id": unused("primary_key:not_null", rule_ids, ":"), "query": unused(f"odcs_pk_blank_{table_slug}", query_names, "_"),
                         "sql": f"SELECT COUNT(*) AS n FROM {quoted_table} WHERE {blank}",
                         "description": f"Rows with a blank in the primary key ({', '.join(optional)}), which should have none."})
    is_identity = not pk_cols
    if not pk_cols:
        for cp in schema_obj.get("customProperties", ()) or ():
            if isinstance(cp, dict) and cp.get("vendor") == "ddk" and cp.get("property") == "rowIdentity":
                if isinstance(cp.get("value"), list) and all(isinstance(x, str) and x for x in cp["value"]):
                    pk_cols = list(cp["value"])
                    break
    if pk_cols and not (len(pk_cols) == 1 and pk_cols[0] in unique_columns):
        add_duplicates({}, "primary_key:unique", f"odcs_pk_{table_slug}", [quote_sql_ident(column) for column in pk_cols],
                       f"Primary key ({', '.join(pk_cols)}) must have no duplicate values.", blanks=is_identity)

    queries = []
    if scalar_projections:
        projection_sql = ", ".join(scalar_projections)
        agg_sql = f"SELECT {projection_sql} FROM {quoted_table}"
        queries.append({"name": aggregate_query_name, "sql": agg_sql})
    queries.extend(explicit_queries)

    return {
        "table": table_name,
        "tableSchema": table_schema,
        "dialect": dialect,
        "rules": rules,
        "queries": queries,
        "unmapped": unmapped,
        "warnings": warnings,
    }


def compile_relationship_join_metrics_queries(
    catalog: dict[str, Any],
    *,
    table_schema: str = "outputs",
    dataset_tables: Mapping[str, str] | None = None,
    dialect: Literal["datafusion", "duckdb"] = "datafusion",
) -> dict[str, Any]:
    """Compile SQL join-metrics queries for declared dataset-to-dataset relationships.

    In ``"datafusion"`` dialect (default), places deduplicated target keys on the LEFT side of a
    ``RIGHT ANTI JOIN`` so DataFusion builds the hash table on the small target key domain. In
    ``"duckdb"`` dialect, emits native DuckDB ``_src ANTI JOIN _tgt``.

    Returns a dictionary containing:
      - ``dialect``: target SQL dialect (``"datafusion"`` or ``"duckdb"``)
      - ``relationships``: list of ``{"relationshipId", "query", "source", "target", "sql"}``
      - ``queries``: list of ``{"name": ..., "sql": ...}`` query objects
      - ``skipped``: list of ``{"relationshipId", "reason"}`` for non-local/non-equality links
    """
    dialect = _validate_dialect(dialect)
    if not isinstance(catalog, dict):
        raise ValueError("Expected an assembled DDK catalog dictionary.")

    table_map = dict(dataset_tables or {})
    known_aliases = set()
    for ds in catalog.get("datasets", ()) or ():
        if isinstance(ds, dict) and isinstance(ds.get("alias"), str):
            alias = ds["alias"]
            known_aliases.add(alias)
            table_map.setdefault(alias, alias.rpartition("/")[2] or alias)

    compiled_rels = []
    queries = []
    skipped = []
    seen_q_names = set()

    for rel in catalog.get("relationships", ()) or ():
        if not isinstance(rel, dict) or not isinstance(rel.get("id"), str):
            continue
        rel_id = rel["id"]
        if rel.get("match") == "project_rule":
            skipped.append({"relationshipId": rel_id, "reason": "Relationship uses a project_rule match."})
            continue
        nulls = rel.get("nulls", "skip")
        if nulls == "unknown":
            skipped.append({"relationshipId": rel_id, "reason": "Relationship null handling is unknown."})
            continue
        source = rel.get("source") or {}
        target = rel.get("target") or {}
        if "catalog" in target or "dataset" not in target or "dataset" not in source:
            skipped.append({"relationshipId": rel_id, "reason": "Relationship target is external or in a peer catalog."})
            continue
        src_alias = source["dataset"]
        tgt_alias = target["dataset"]
        if src_alias not in known_aliases or tgt_alias not in known_aliases:
            skipped.append({"relationshipId": rel_id, "reason": "Source or target dataset is absent from catalog."})
            continue
        src_paths = source.get("paths") or ()
        tgt_paths = target.get("paths") or ()
        if (
            not src_paths
            or len(src_paths) != len(tgt_paths)
            or not all(len(p) == 1 and "field" in p[0] for p in src_paths)
            or not all(len(p) == 1 and "field" in p[0] for p in tgt_paths)
        ):
            skipped.append({"relationshipId": rel_id, "reason": "Relationship paths are nested or array-valued."})
            continue

        src_fields = [p[0]["field"] for p in src_paths]
        tgt_fields = [p[0]["field"] for p in tgt_paths]
        src_ref = _format_table_ref(table_map[src_alias], table_schema)
        tgt_ref = _format_table_ref(table_map[tgt_alias], table_schema)

        src_cols_sql = ", ".join(quote_sql_ident(f) for f in src_fields)
        tgt_cols_sql = ", ".join(quote_sql_ident(f) for f in tgt_fields)
        from .catalog_access import endpoint_when_predicates
        src_when_clauses = endpoint_when_predicates(source.get("when"))
        tgt_when_clauses = endpoint_when_predicates(target.get("when"))
        src_when_pred = (
            " AND ".join(
                f"{quote_sql_ident(c['field'])} = {format_sql_literal(c['equals'], dialect=dialect)}"
                for c in src_when_clauses
            )
            if src_when_clauses
            else None
        )
        tgt_when_pred = (
            " AND ".join(
                f"{quote_sql_ident(c['field'])} = {format_sql_literal(c['equals'], dialect=dialect)}"
                for c in tgt_when_clauses
            )
            if tgt_when_clauses
            else None
        )
        s_where = f" WHERE {src_when_pred}" if src_when_pred else ""
        if nulls == "match":
            eligible_pred = "TRUE"
            tgt_where = f" WHERE {tgt_when_pred}" if tgt_when_pred else ""
            src_where = f" WHERE {src_when_pred}" if src_when_pred else ""
            join_cond = " AND ".join(
                f"_tgt.{quote_sql_ident(tf)} IS NOT DISTINCT FROM _src.{quote_sql_ident(sf)}"
                for sf, tf in zip(src_fields, tgt_fields)
            )
        else:
            eligible_pred = " AND ".join(f"{quote_sql_ident(sf)} IS NOT NULL" for sf in src_fields)
            tgt_clauses = [*([tgt_when_pred] if tgt_when_pred else ()), *(f"{quote_sql_ident(tf)} IS NOT NULL" for tf in tgt_fields)]
            src_clauses = [*([src_when_pred] if src_when_pred else ()), *(f"{quote_sql_ident(sf)} IS NOT NULL" for sf in src_fields)]
            tgt_where = f" WHERE {' AND '.join(tgt_clauses)}"
            src_where = f" WHERE {' AND '.join(src_clauses)}"
            if nulls == "reject":
                # A blank key is an invalid one here, so its row is counted and matches nothing.
                eligible_pred, src_where = "TRUE", s_where
            join_cond = " AND ".join(
                f"_tgt.{quote_sql_ident(tf)} = _src.{quote_sql_ident(sf)}"
                for sf, tf in zip(src_fields, tgt_fields)
            )

        base_q_name = f"ddk_join_metrics_{_safe_query_suffix(rel_id)}"
        q_name = base_q_name
        suffix = 2
        while q_name in seen_q_names:
            q_name = f"{base_q_name}_{suffix}"
            suffix += 1
        seen_q_names.add(q_name)

        if dialect == "duckdb":
            anti_join_sql = (
                f"(SELECT {src_cols_sql} FROM {src_ref}{src_where}) AS _src "
                f"ANTI JOIN (SELECT {tgt_cols_sql} FROM {tgt_ref}{tgt_where} GROUP BY {tgt_cols_sql}) AS _tgt "
                f"ON {join_cond}"
            )
        else:
            anti_join_sql = (
                f"(SELECT {tgt_cols_sql} FROM {tgt_ref}{tgt_where} GROUP BY {tgt_cols_sql}) AS _tgt "
                f"RIGHT ANTI JOIN (SELECT {src_cols_sql} FROM {src_ref}{src_where}) AS _src "
                f"ON {join_cond}"
            )

        sql = (
            "SELECT "
            "s.source_row_count, "
            "s.eligible_source_rows, "
            "s.eligible_source_rows - u.unmatched_rows AS matched_rows, "
            "u.unmatched_rows "
            f"FROM (SELECT COUNT(*) AS source_row_count, "
            f"COUNT(CASE WHEN {eligible_pred} THEN 1 END) AS eligible_source_rows "
            f"FROM {src_ref}{s_where}) AS s "
            "CROSS JOIN ("
            "SELECT COUNT(*) AS unmatched_rows "
            f"FROM {anti_join_sql}"
            ") AS u"
        )
        queries.append({"name": q_name, "sql": sql})
        compiled_rels.append({
            "relationshipId": rel_id,
            "query": q_name,
            "source": src_alias,
            "target": tgt_alias,
            "sql": sql,
        })

    return {
        "dialect": dialect,
        "relationships": compiled_rels,
        "queries": queries,
        "skipped": skipped,
    }


def _normalize_sql(sql):
    """Collapse unquoted whitespace runs for canonical zero-counter SQL comparison."""
    out = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch in {"'", '"'}:
            quote = ch
            start = i
            i += 1
            while i < n:
                if sql[i] == quote:
                    if i + 1 < n and sql[i + 1] == quote:
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            out.append(sql[start:i])
            continue
        if ch.isspace():
            if out and out[-1] != " ":
                out.append(" ")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out).strip().rstrip(";").strip()


def _expected_query_sql(selected_rules, table_name, *, table_schema="outputs"):
    """Return acceptable canonical SQL strings for ``selected_rules`` against ``table_name``."""
    ref_variants = _table_ref_variants(table_name, table_schema)
    if all(rule["column"] is not None for rule in selected_rules):
        projections = ", ".join(f"{rule['sql']} AS {quote_sql_ident(rule['column'])}" for rule in selected_rules)
        return {_normalize_sql(f"SELECT {projections} FROM {ref}") for ref in ref_variants}
    if len(selected_rules) == 1 and selected_rules[0]["column"] is None:
        canonical_ref = _format_table_ref(table_name, table_schema)
        base_sql = selected_rules[0]["sql"]
        variants = {base_sql.replace(canonical_ref, ref) for ref in ref_variants}
        return {_normalize_sql(v) for v in variants}
    return None


def evaluate_job_quality_queries(
    *,
    job_artifact: Artifact,
    job_spec: dict[str, Any],
    native_queries: Iterable[dict[str, Any]],
    output_versions_by_alias: dict[str, Any],
    datasets: dict[str, Any],
    inventory: ProjectInventory,
    evaluator: dict[str, Any],
    record: dict[str, Any],
    stable_id_fn: Callable[..., str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Bind DocSpec JobResult ``queries`` to ODCS S3a zero-counter checks and qualification obligations."""
    declared_bindings = job_artifact.value.get("qualityQueries") or {}
    if not declared_bindings:
        return [], []

    spec_queries = {item["name"]: item for item in job_spec.get("queries", ()) if isinstance(item, dict) and "name" in item}
    observed_queries = {item["name"]: item for item in (native_queries or ()) if isinstance(item, dict) and "name" in item}

    # Map dataset alias -> output name(s) in jobSpec for table-name resolution
    alias_to_output_names = {}
    for out_name, ds_ref in job_artifact.value.get("outputs", {}).items():
        ds_art = inventory.resolve(ds_ref, job_artifact.namespace, "dataset")
        alias_to_output_names.setdefault(ds_art.alias, []).append(out_name)

    checks = []
    obligations = []
    scope = "DocSpec zero-counter SQL query on exact job output."

    for q_name, binding in sorted(declared_bindings.items()):
        ds_art = inventory.resolve(binding["dataset"], job_artifact.namespace, "dataset")
        ds_alias = ds_art.alias
        if ds_alias not in output_versions_by_alias:
            raise CatalogError(
                "CATALOG-EVIDENCE-SCOPE",
                f"Quality query {q_name!r} targets dataset {ds_alias!r}, which has no materialized version in this job run.",
                status="unknown",
            )
        version = output_versions_by_alias[ds_alias]
        definition = datasets[ds_alias]["definition"]
        rule_version = sha256(json_dumps(ds_art.effective, sort_keys=True).encode("utf-8")).hexdigest()

        if q_name not in spec_queries:
            raise CatalogError(
                "CATALOG-JOB-SPEC-MISMATCH",
                f"Declared quality query {q_name!r} is absent from the pinned DocSpec JobSpec.",
                step="jobs",
            )
        observed = observed_queries.get(q_name)
        out_names = alias_to_output_names.get(ds_alias, [ds_art.effective["name"]])
        default_compiled = compile_odcs_quality_counters(ds_art.effective, out_names[0])
        explicit_matches = [
            rule for rule in default_compiled["rules"]
            if rule["column"] is None and (rule["query"] == q_name or rule["id"] == q_name)
        ]
        compiled = (
            default_compiled
            if explicit_matches
            else compile_odcs_quality_counters(ds_art.effective, out_names[0], query_name=q_name)
        )
        rules_by_id = {rule["id"]: rule for rule in compiled["rules"]}

        requested_rule_ids = binding.get("rules")
        if requested_rule_ids:
            missing = [rid for rid in requested_rule_ids if rid not in rules_by_id]
            if missing:
                raise CatalogError(
                    "CATALOG-QUALITY-COVERAGE",
                    f"Quality query {q_name!r} references unknown ODCS counter rule(s): {missing}.",
                )
            selected_rules = [rules_by_id[rid] for rid in requested_rule_ids]
        elif explicit_matches:
            selected_rules = explicit_matches
        else:
            selected_rules = [
                rule for rule in compiled["rules"]
                if rule["query"] == q_name or rule["id"] == q_name
            ]
            if not selected_rules:
                raise CatalogError(
                    "CATALOG-QUALITY-COVERAGE",
                    f"Quality query {q_name!r} matched no compiled ODCS zero-counter rules on {ds_alias!r}.",
                )

        if len(selected_rules) > 1 and any(rule["column"] is None for rule in selected_rules):
            raise CatalogError(
                "CATALOG-QUALITY-COVERAGE",
                f"Quality query {q_name!r} mixes standalone table/SQL counter rule(s) with multi-rule projections; bind each standalone rule to its own query.",
            )

        expected_sqls = set()
        for out_candidate in out_names:
            candidate_compiled = compile_odcs_quality_counters(
                ds_art.effective,
                out_candidate,
                query_name=None if explicit_matches else q_name,
                table_schema="outputs",
            )
            cand_by_id = {rule["id"]: rule for rule in candidate_compiled["rules"]}
            cand_rules = [cand_by_id[rule["id"]] for rule in selected_rules if rule["id"] in cand_by_id]
            acceptable = _expected_query_sql(cand_rules, out_candidate, table_schema="outputs")
            if acceptable:
                expected_sqls.update(acceptable)
        actual_sql = spec_queries[q_name].get("sql")
        if not isinstance(actual_sql, str) or not expected_sqls or _normalize_sql(actual_sql) not in expected_sqls:
            raise CatalogError(
                "CATALOG-JOB-SPEC-MISMATCH",
                f"DocSpec JobSpec query {q_name!r} SQL does not match compiled ODCS zero-counter SQL for {ds_alias!r}.",
                step="jobs",
            )

        if observed is None or not isinstance(observed.get("data"), list) or len(observed["data"]) != 1:
            for rule in selected_rules:
                identity = {
                    "subject": version,
                    "evaluator": evaluator,
                    "scope": scope,
                    "rule": {
                        "id": stable_id_fn("quality-rule", definition["contractId"], definition["object"], rule["id"]),
                        "version": rule_version,
                    },
                }
                checks.append({
                    **identity,
                    "status": "not_run" if observed is None else "unknown",
                    "reason": f"DocSpec query {q_name!r} did not return a single counter row.",
                })
                obligations.append(identity)
            continue

        row = observed["data"][0]
        if not isinstance(row, dict) or not row:
            raise CatalogError(
                "CATALOG-NATIVE-RECEIPT",
                f"DocSpec quality query {q_name!r} returned an invalid counter row.",
            )

        for rule in selected_rules:
            col_name = rule["column"]
            if col_name is not None:
                if col_name not in row:
                    raise CatalogError(
                        "CATALOG-QUALITY-COVERAGE",
                        f"DocSpec quality query {q_name!r} omitted expected counter column {col_name!r}.",
                    )
                value = row[col_name]
            else:
                if rule["id"] in row:
                    value = row[rule["id"]]
                elif len(row) == 1:
                    value = next(iter(row.values()))
                else:
                    raise CatalogError(
                        "CATALOG-QUALITY-COVERAGE",
                        f"Single-rule SQL query {q_name!r} must return one counter column or column {rule['id']!r}.",
                    )

            identity = {
                "subject": version,
                "evaluator": evaluator,
                "scope": scope,
                "rule": {
                    "id": stable_id_fn("quality-rule", definition["contractId"], definition["object"], rule["id"]),
                    "version": rule_version,
                },
            }
            must_be = rule.get("mustBe", 0)
            count = counted(value)
            if count is None:
                checks.append({
                    **identity,
                    "status": "unknown",
                    "reason": f"Counter {rule['id']!r} returned {value!r}, which is not a number.",
                })
            elif count == must_be:
                checks.append({
                    **identity,
                    "status": "passed",
                    "record": record,
                    "reason": f"Zero-counter SQL rule {rule['id']!r} matched expected count {must_be}.",
                })
            else:
                checks.append({
                    **identity,
                    "status": "failed",
                    "record": record,
                    "reason": f"{ds_alias}: Zero-counter SQL rule {rule['id']!r} observed {count} violation(s) (expected {must_be}).",
                })
            obligations.append(identity)

    return checks, obligations
