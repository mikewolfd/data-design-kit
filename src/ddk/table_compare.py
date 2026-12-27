"""Compare two versions of one Parquet table and report what the newer one lost or changed (DDK-IMPACT-005).

A contract rule tests the rows that arrived. This comparison finds what a rule cannot see: a group of rows that
is gone, a column that went blank, blanks that were filled in, or numbers that moved further than expected.
Every finding fails the check unless a person accepted that difference, with a reason, for that exact base file.
"""

from collections import defaultdict
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from hashlib import file_digest
import math
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from .documents import CodedError, DocumentError, ResourceLimit
from .results import ReportBuilder, diagnostic

REQUIREMENT, GROUP = "DDK-IMPACT-005", "impact.data"
MAX_ROWS = 50_000_000
MAX_GROUPS = 100_000
MAX_FINDINGS = 1_000
SHOWN_GROUPS = 5
SAME_NUMBER = 1e-9  # a share of the number: adding the same values in another order moves less than this

Key = tuple[Any, ...]


@dataclass(frozen=True)
class Tolerance:
    """How far a group may move before it is a finding. Each is a share, so 0.05 is five in a hundred."""

    rows: float = 0.05
    filled: float = 0.05
    values: float = 0.20


@dataclass(frozen=True)
class Finding:
    rule: str
    message: str
    column: str | None = None
    group: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Accepted:
    """A difference that a person expects, and why."""

    rule: str
    reason: str
    column: str | None = None
    group: Mapping[str, Any] = field(default_factory=dict)

    def covers(self, finding: Finding) -> bool:
        return (
            self.rule == finding.rule
            and self.column in (None, finding.column)
            and all(name in finding.group and str(finding.group[name]) == str(value)
                    for name, value in self.group.items())
        )


@dataclass(frozen=True)
class Comparison:
    findings: tuple[Finding, ...]
    accepted: tuple[tuple[Finding, Accepted], ...]
    unused: tuple[Accepted, ...]
    added_columns: tuple[str, ...]
    added_groups: int
    compared_groups: int
    base_sha256: str
    candidate_sha256: str
    acceptances_expired: bool = False


@dataclass(frozen=True)
class _Stats:
    """One column in one group. ``total`` and ``size`` are per filled row; ``size`` ignores signs."""

    filled: int
    zeros: int
    total: float
    size: float


def table_sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def _open(path: Path, groups: Sequence[str]) -> pq.ParquetFile:
    try:
        file = pq.ParquetFile(path)
    except pa.ArrowInvalid as exc:
        raise DocumentError("IMPACT-DATA-UNREADABLE", f"{path} is not a readable Parquet file: {exc}") from exc
    if file.metadata.num_rows > MAX_ROWS:
        raise ResourceLimit(f"{path} has more than {MAX_ROWS:,} rows. Compare it in parts.")
    if missing := [name for name in groups if name not in file.schema_arrow.names]:
        raise DocumentError("IMPACT-DATA-GROUP", f"{path} has no column {', '.join(missing)} to group by.")
    return file


def _family(kind: pa.DataType) -> str:
    """Types that hold the same kind of value, so a wider integer is not a finding."""
    if pa.types.is_dictionary(kind):
        return _family(kind.value_type)
    if pa.types.is_integer(kind) or pa.types.is_floating(kind) or pa.types.is_decimal(kind):
        return "number"
    if pa.types.is_string(kind) or pa.types.is_large_string(kind) or pa.types.is_string_view(kind):
        return "text"
    return str(kind)


def _measures(values: pa.ChunkedArray) -> dict[str, pa.ChunkedArray]:
    """The numbers to add up for each group. Statistics only, so exact decimals may become floats."""
    if pa.types.is_dictionary(values.type):
        values = values.cast(values.type.value_type)
    family = _family(values.type)
    if family == "text":
        filled = pc.fill_null(pc.not_equal(values, ""), False)
        return {"filled": filled.cast(pa.int64())}
    if family not in ("number", "bool"):
        return {"filled": pc.is_valid(values).cast(pa.int64())}
    if family == "bool":
        values = values.cast(pa.int8())
    numbers = values.cast(pa.float64(), safe=False)
    filled = pc.fill_null(pc.invert(pc.is_nan(numbers)), False)
    numbers = pc.if_else(filled, numbers, 0.0)
    return {
        "filled": filled.cast(pa.int64()),
        "zeros": pc.and_(filled, pc.equal(numbers, 0.0)).cast(pa.int64()),
        "total": numbers,
        "size": pc.abs(numbers),
    }


def _group_values(values: pa.ChunkedArray) -> pa.ChunkedArray:
    """Group values that compare as equal across two files: no dictionary codes, and NaN is blank."""
    if pa.types.is_dictionary(values.type):
        values = values.cast(values.type.value_type)
    if pa.types.is_floating(values.type):
        values = pc.if_else(pc.is_nan(values), None, values)
    return values


class _Side:
    """One version of the table, read one column at a time so that a wide table does not have to fit in memory."""

    def __init__(self, path: Path, groups: Sequence[str]) -> None:
        self.file = _open(path, groups)
        self.columns = {item.name: item.type for item in self.file.schema_arrow}
        if groups:
            read = self.file.read(columns=list(groups))
            keys = pa.table({name: _group_values(read.column(name)) for name in groups})
        else:
            keys = pa.table({"all": pa.repeat(0, self.file.metadata.num_rows)})
        names = [f"key{i}" for i in range(keys.num_columns)]
        keys = keys.rename_columns(names)
        grouped = keys.group_by(names).aggregate([([], "count_all")])
        if grouped.num_rows > MAX_GROUPS:
            raise ResourceLimit(f"{path} has more than {MAX_GROUPS:,} groups. Group by columns with fewer values.")
        self._keys, self._names = keys, names
        self.rows = {self._key(row): row["count_all"] for row in grouped.to_pylist()} if groups else {
            (): self.file.metadata.num_rows}
        self._grouped = bool(groups)

    def _key(self, row: Mapping[str, Any]) -> Key:
        return tuple(row[name] for name in self._names)

    def stats(self, column: str) -> dict[Key, _Stats]:
        measures = _measures(self.file.read(columns=[column]).column(column))
        table = self._keys
        for name, values in measures.items():
            table = table.append_column(name, values)
        found = table.group_by(self._names).aggregate([(name, "sum") for name in measures])
        result = {}
        for row in found.to_pylist():
            filled = row["filled_sum"]
            result[self._key(row) if self._grouped else ()] = _Stats(
                filled=filled,
                zeros=row.get("zeros_sum", 0),
                total=row.get("total_sum", 0.0) / filled if filled else 0.0,
                size=row.get("size_sum", 0.0) / filled if filled else 0.0,
            )
        return result


def _share(part: int, whole: int) -> float:
    return part / whole if whole else 0.0


def _shifted(before: _Stats, after: _Stats, limit: float) -> bool:
    if math.isfinite(before.total) and math.isfinite(after.total):
        return abs(after.total - before.total) > limit * before.size
    # An infinite value leaves no average to measure from, so any other average is a change.
    return str(before.total) != str(after.total)


def _column_changes(before: _Stats, rows_before: int, after: _Stats, rows_after: int,
                    limits: Tolerance) -> Iterator[tuple[str, str]]:
    """Every change to one column in one group, so that accepting one never hides another."""
    if before.filled and not after.filled:
        yield "IMPACT-DATA-BLANK", f"had {before.filled:,} values and now has none"
        return
    filled_before, filled_after = _share(before.filled, rows_before), _share(after.filled, rows_after)
    if filled_before - filled_after > limits.filled:
        yield "IMPACT-DATA-BLANK", f"was filled in {filled_before:.0%} of rows and now {filled_after:.0%}"
    zeros_before, zeros_after = _share(before.zeros, rows_before), _share(after.zeros, rows_after)
    if zeros_after - zeros_before > limits.filled:
        yield "IMPACT-DATA-ZERO", f"was zero in {zeros_before:.0%} of rows and now {zeros_after:.0%}"
    if filled_after - filled_before > limits.filled:
        yield "IMPACT-DATA-FILLED", f"was filled in {filled_before:.0%} of rows and now {filled_after:.0%}"
    if before.filled and _shifted(before, after, limits.values):
        yield "IMPACT-DATA-SHIFT", f"averaged {before.total:,.4g} and now averages {after.total:,.4g}"


def _findings(base: _Side, candidate: _Side, groups: Sequence[str], limits: Tolerance) -> Iterator[Finding]:
    def named(key: Key) -> dict[str, Any]:
        return dict(zip(groups, key, strict=True))

    if base.rows and any(base.rows.values()) and not any(candidate.rows.values()):
        yield Finding("IMPACT-DATA-ROWS", "The new table has no rows.")
        return
    shared = []
    for key, before in base.rows.items():
        after = candidate.rows.get(key)
        if after is None:
            yield Finding("IMPACT-DATA-GROUP-LOST", f"had {before:,} rows and is gone", group=named(key))
            continue
        shared.append(key)
        if abs(after - before) > limits.rows * before:
            yield Finding("IMPACT-DATA-ROWS", f"had {before:,} rows and now has {after:,}", group=named(key))
    for column, kind in base.columns.items():
        if column not in candidate.columns:
            yield Finding("IMPACT-DATA-COLUMN-LOST", "is gone", column=column)
            continue
        if _family(kind) != _family(candidate.columns[column]):
            yield Finding("IMPACT-DATA-TYPE", f"was {kind} and is now {candidate.columns[column]}", column=column)
            continue
        if column in groups:
            continue
        old, new = base.stats(column), candidate.stats(column)
        for key in shared:
            for rule, message in _column_changes(old[key], base.rows[key], new[key], candidate.rows[key], limits):
                yield Finding(rule, message, column=column, group=named(key))


def _keyed(side: _Side, keys: Sequence[str], path: Path, place: str) -> pa.Table:
    """The key of every row, and where the row is."""
    if missing := [name for name in keys if name not in side.columns]:
        raise DocumentError("IMPACT-DATA-KEY", f"{path} has no column {', '.join(missing)} to find a row by.")
    read = side.file.read(columns=list(keys))
    table = pa.table({f"key{i}": _group_values(read.column(name)) for i, name in enumerate(keys)})
    if any(column.null_count for column in table.columns):
        raise DocumentError("IMPACT-DATA-KEY", f"{path} has rows with a blank in {', '.join(keys)}.")
    if table.group_by(table.column_names).aggregate([]).num_rows != table.num_rows:
        raise DocumentError("IMPACT-DATA-KEY", f"{path} has several rows with the same {', '.join(keys)}.")
    return table.append_column(place, pa.array(range(table.num_rows), pa.int64()))


def _as_decimal(values: pa.ChunkedArray, scale: int) -> pa.ChunkedArray:
    if pa.types.is_integer(values.type):
        values = values.cast(pa.decimal128(20, 0))
    return values.cast(pa.decimal256(76, scale))


def _different(old: pa.ChunkedArray, new: pa.ChunkedArray) -> pa.ChunkedArray:
    """Which rows hold another value. Empty text and NaN count as blank."""
    old, new = _group_values(old), _group_values(new)
    if _family(old.type) == "number":
        if pa.types.is_integer(old.type) and pa.types.is_integer(new.type):
            changed = pc.not_equal(old, new)
        elif not any(pa.types.is_floating(values.type) for values in (old, new)):
            # A decimal is exact, so a cent is a change in any amount.
            scale = max(getattr(values.type, "scale", 0) for values in (old, new))
            old, new = (_as_decimal(values, scale) for values in (old, new))
            changed = pc.not_equal(old, new)
        else:
            old, new = (values.cast(pa.float64(), safe=False) for values in (old, new))
            size = pc.max_element_wise(pc.abs(old), pc.abs(new))
            near = pc.less_equal(pc.abs(pc.subtract(old, new)), pc.multiply(size, SAME_NUMBER))
            changed = pc.and_(pc.not_equal(old, new), pc.invert(pc.and_(near, pc.is_finite(size))))
    else:
        if _family(old.type) == "text":
            old, new = (pc.if_else(pc.equal(values, ""), None, values.cast(pa.large_string())) for values in (old, new))
        changed = pc.not_equal(old, new)
    return pc.if_else(pc.xor(pc.is_null(old), pc.is_null(new)), True, pc.fill_null(changed, False))


def _same_type(old: pa.ChunkedArray, new: pa.ChunkedArray) -> tuple[pa.ChunkedArray, pa.ChunkedArray] | None:
    """Both columns in one type that holds every value, or None when there isn't one."""
    for kind in (old.type, new.type):
        try:
            return old.cast(kind), new.cast(kind)
        except pa.ArrowException:
            continue
    if _family(old.type) == "number" and not any(pa.types.is_floating(values.type) for values in (old, new)):
        scale = max(getattr(values.type, "scale", 0) for values in (old, new))
        return _as_decimal(old, scale), _as_decimal(new, scale)
    return None


def _row_findings(base: _Side, candidate: _Side, keys: Sequence[str], groups: Sequence[str],
                  paths: tuple[Path, Path]) -> Iterator[Finding]:
    """Rows that came or went, and every value that is not the same, for each group."""
    before, after = _keyed(base, keys, paths[0], "old"), _keyed(candidate, keys, paths[1], "new")
    names = before.column_names[:-1]
    for index, name in enumerate(keys):
        old, new = before.column(index), after.column(index)
        if _family(base.columns[name]) != _family(candidate.columns[name]):
            return  # The key's type changed, which is a finding of its own.
        if (same := _same_type(old, new)) is None:
            yield Finding("IMPACT-DATA-TYPE", f"was {old.type} and is now {new.type}, so rows can't be matched by it",
                          column=name)
            return
        before, after = before.set_column(index, names[index], same[0]), after.set_column(index, names[index], same[1])
    joined = before.join(after, names, join_type="full outer").combine_chunks()
    shown = [*groups, *(name for name in keys if name not in groups)]

    def grouped(side: _Side, rows: pa.ChunkedArray) -> Iterator[tuple[dict[str, Any], int, dict[str, Any], int]]:
        """Each group with how many of ``rows`` it has, and the key and position in ``rows`` of the first one."""
        if not len(rows):
            return
        read = side.file.read(columns=shown).take(rows)
        places = pa.table({f"g{i}": _group_values(read.column(name)) for i, name in enumerate(groups)} | {
            "all": pa.array([0] * len(rows)), "at": pa.array(range(len(rows)))})
        found = places.group_by([*places.column_names[:-1]], use_threads=False).aggregate([("at", "count"), ("at", "min")])
        for row in found.to_pylist():
            first = {name: read.column(name)[row["at_min"]].as_py() for name in keys if name not in groups}
            yield {name: row[f"g{i}"] for i, name in enumerate(groups)}, row["at_count"], first, row["at_min"]

    def such_as(first: Mapping[str, Any]) -> str:
        return f", such as {_place(first)}" if first else ""

    for side, here, other, rule, what in (
        (base, "old", "new", "IMPACT-DATA-KEY-LOST", "gone"), (candidate, "new", "old", "IMPACT-DATA-KEY-NEW", "new")):
        rows = joined.filter(pc.is_null(joined.column(other))).column(here).sort()
        for group, count, first, _ in grouped(side, rows):
            yield Finding(rule, f"has {count:,} rows that are {what}{such_as(first)}", group=group)
    both = joined.filter(pc.and_(pc.is_valid(joined.column("old")), pc.is_valid(joined.column("new")))).sort_by("old")
    for column, kind in base.columns.items():
        if column in keys or column not in candidate.columns or _family(kind) != _family(candidate.columns[column]):
            continue
        old = base.file.read(columns=[column]).column(column).take(both.column("old"))
        new = candidate.file.read(columns=[column]).column(column).take(both.column("new"))
        changed = pc.indices_nonzero(_different(old, new))
        for group, count, first, at in grouped(base, both.column("old").take(changed)):
            was, now = (values[changed[at].as_py()].as_py() for values in (old, new))
            yield Finding("IMPACT-DATA-CHANGED", f"has {count:,} changed values{such_as(first)}: {was!r} is now {now!r}",
                          column=column, group=group)


def read_acceptances(document: Any) -> tuple[str, tuple[Accepted, ...]]:
    """Read ``{"base": SHA-256, "accept": [{"rule", "reason", "column"?, "group"?}]}``."""
    def refuse(message: str, pointer: str) -> DocumentError:
        return DocumentError("IMPACT-DATA-ACCEPT", message, pointer)

    if not isinstance(document, Mapping) or set(document) != {"base", "accept"}:
        raise refuse("Accepted differences need exactly two fields: base and accept.", "")
    if not isinstance(document["base"], str) or not isinstance(document["accept"], Sequence):
        raise refuse("base is the SHA-256 of the older file, and accept is a list.", "")
    found = []
    for index, item in enumerate(document["accept"]):
        pointer = f"/accept/{index}"
        if not isinstance(item, Mapping) or not {"rule", "reason"} <= set(item) <= {"rule", "reason", "column", "group"}:
            raise refuse("Each accepted difference needs rule and reason, and may name a column and a group.", pointer)
        if any(not isinstance(item[name], str) or not item[name].strip() for name in ("rule", "reason")):
            raise refuse("rule and reason must be text that is not empty.", pointer)
        if not isinstance(item.get("column", ""), str) or not isinstance(item.get("group", {}), Mapping):
            raise refuse("column must be text, and group must name its columns and values.", pointer)
        found.append(Accepted(item["rule"], item["reason"], item.get("column"), dict(item.get("group", {}))))
    return document["base"], tuple(found)


def compare_tables(
    base: Path | str,
    candidate: Path | str,
    *,
    groups: Sequence[str] = (),
    keys: Sequence[str] = (),
    limits: Tolerance = Tolerance(),
    acceptances: Any = None,
) -> Comparison:
    """Compare ``candidate`` with ``base``, the version that readers have now.

    ``groups`` names the columns whose every value must survive, such as a state and a year. Without them the
    table is compared as a whole, which hides the loss of one group in a large table. ``keys`` names the columns
    that identify a row. With them, every row that came or went and every changed value is a finding too.
    """
    for name in ("rows", "filled", "values"):
        if not 0 <= getattr(limits, name) < 1:
            raise CodedError("IMPACT-DATA-TOLERANCE", f"The {name} tolerance must be at least 0 and below 1.")
    base, candidate = Path(base), Path(candidate)
    base_sha, candidate_sha = table_sha256(base), table_sha256(candidate)
    expected_base, rules = read_acceptances(acceptances) if acceptances is not None else (base_sha, ())
    expired = expected_base != base_sha
    old, new = _Side(base, groups), _Side(candidate, groups)
    kept, accepted, used = [], [], set()
    found = list(_findings(old, new, groups, limits))
    if keys and any(new.rows.values()):
        found.extend(_row_findings(old, new, keys, groups, (base, candidate)))
    for finding in found:
        rule = None if expired else next((item for item in rules if item.covers(finding)), None)
        if rule is None:
            kept.append(finding)
        else:
            accepted.append((finding, rule))
            used.add(id(rule))
    return Comparison(
        findings=tuple(kept),
        accepted=tuple(accepted),
        unused=tuple(item for item in rules if id(item) not in used),
        added_columns=tuple(name for name in new.columns if name not in old.columns),
        added_groups=sum(key not in old.rows for key in new.rows),
        compared_groups=sum(key in new.rows for key in old.rows),
        base_sha256=base_sha,
        candidate_sha256=candidate_sha,
        acceptances_expired=expired,
    )


def _place(group: Mapping[str, Any]) -> str:
    return ", ".join(f"{name} {value}" for name, value in group.items())


def comparison_diagnostics(found: Comparison, path: Path | str) -> list[dict[str, Any]]:
    """One line for each rule and column. A line names the first few groups and counts the rest."""
    together: dict[tuple[str, str | None], list[Finding]] = defaultdict(list)
    for finding in found.findings:
        together[finding.rule, finding.column].append(finding)
    lines = []
    for (rule, column), items in together.items():
        parts = [f"{_place(item.group)} {item.message}".strip() for item in items[:SHOWN_GROUPS]]
        more = f"; and {len(items) - SHOWN_GROUPS:,} more" if len(items) > SHOWN_GROUPS else ""
        lines.append(diagnostic(rule, (f"{column}: " if column else "") + "; ".join(parts) + more, path=path))
    if found.acceptances_expired:
        lines.append(diagnostic(
            "IMPACT-DATA-ACCEPT-EXPIRED",
            "The accepted differences were written for another base file, so none was used. Review them again.",
            path=path, severity="warning"))
    else:
        lines.extend(diagnostic(
            "IMPACT-DATA-ACCEPT-UNUSED", f"No difference matches this accepted one, so remove it: {item.reason}",
            path=path, severity="warning") for item in found.unused)
    return lines


def add_comparison(builder: ReportBuilder, subject: str, found: Comparison, base: Path | str, candidate: Path | str) -> None:
    """Record a comparison as a check that fails on any finding, with both files as its evidence."""
    builder.add(
        REQUIREMENT, GROUP, subject, "failed" if found.findings else "passed", required=True, evidence="executed",
        diagnostics=comparison_diagnostics(found, candidate),
        evidence_records=[{"kind": "dataset-snapshot", "path": str(path), "sha256": digest}
                          for path, digest in ((base, found.base_sha256), (candidate, found.candidate_sha256))],
    )


def comparison_record(found: Comparison) -> dict[str, Any]:
    """The comparison as report metadata. It says so when it leaves findings out."""
    def rows(items: Iterable[Finding]) -> list[dict[str, Any]]:
        return [{"rule": item.rule, "column": item.column, "message": item.message,
                 "group": {name: str(value) for name, value in item.group.items()}} for item in items]

    return {
        "base": {"sha256": found.base_sha256},
        "candidate": {"sha256": found.candidate_sha256},
        "comparedGroups": found.compared_groups,
        "addedGroups": found.added_groups,
        "addedColumns": list(found.added_columns),
        "findings": rows(found.findings[:MAX_FINDINGS]),
        "findingsLeftOut": max(0, len(found.findings) - MAX_FINDINGS),
        "accepted": [
            {**row, "reason": rule.reason}
            for row, (_, rule) in zip(rows(item for item, _ in found.accepted[:MAX_FINDINGS]),
                                      found.accepted[:MAX_FINDINGS], strict=True)
        ],
        "acceptedLeftOut": max(0, len(found.accepted) - MAX_FINDINGS),
    }
