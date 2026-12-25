"""Records of two catalogs, listed once per group. A record may name several groups. The federation's profile says which tables.

Source membership is kept even when the catalogs disagree.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Iterator, Mapping
from contextlib import closing
from datetime import datetime
from pathlib import Path
import re
import sqlite3
from typing import Any

from .documents import CodedError, json_dumps, parse_json


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", message)


_WORDS = {"group", "groups", "record", "records"}
_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")


def _shape(value, required, optional=frozenset()):
    _require(isinstance(value, Mapping) and required <= set(value) <= required | optional
             and all(isinstance(value[k], str) and 0 < len(value[k]) <= 200 for k in required if k not in _NESTED),
             f"Invalid combined view: expected {sorted(required)}")


_NESTED = {"words", "columns", "sources", "directory", "groupsIn"}


def _key(value):
    _require(isinstance(value, str) and value.strip() and "\0" not in value, "Invalid identifier")
    return value


def _records(path, fields):
    import pyarrow.parquet as pq

    columns = [f"{f[0]}.list.element.{f[1]}" if isinstance(f, tuple) else f for f in fields]
    with pq.ParquetFile(path) as reader:
        available = {reader.schema.column(i).path for i in range(len(reader.schema))}
        _require(set(columns) <= available, f"Missing columns {sorted(set(columns) - available)}")
        for batch in reader.iter_batches(2048, columns=columns, use_threads=False):
            yield from batch.to_pylist()


def _table(parts, fields):
    for member, path, _ in parts:
        for pos, row in enumerate(_records(path, fields)):
            yield member, pos, row


class CombinedView:
    """An indexed view built from one entry of a profile's `combinedViews`. The first source wins where both list a pair."""

    def __init__(self, definition: Mapping[str, Any]):
        _shape(definition, {"id", "recipe", "words", "columns", "sources"}, {"link"})
        self.name, self.recipe = definition["id"], definition["recipe"]
        _require(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", self.name), "Invalid combined view id")
        self.words, self.columns = definition["words"], definition["columns"]
        _shape(self.words, _WORDS, {"at"})
        _require(isinstance(self.words.get("at", ""), str) and len(self.words.get("at", "")) <= 200
                 and _NAME.fullmatch(self.words["group"]) and _NAME.fullmatch(self.words["records"]),
                 "Invalid combined view words")
        _shape(self.columns, {"id", "date", "kind"})
        link = definition.get("link")
        _require(link is None or (isinstance(link, str) and len(link) <= 500 and link.count("{id}") == 1
                                  and re.fullmatch(r"https://[a-z0-9.-]+/[^\s{}]*\{id\}[^\s{}]*", link)),
                 "A combined view's link must be an HTTPS address with {id} in its path")
        sources = definition["sources"]
        _require(isinstance(sources, list) and len(sources) == 2, "A combined view needs two sources")
        self._sources = {}
        self.inputs: dict[str, dict[str, tuple[Any, ...]]] = {}
        for source in sources:
            _shape(source, {"catalog", "dataset", "directory", "groupsIn"})
            _shape(source["directory"], {"dataset", "name", "id"})
            groups = source["groupsIn"]
            _shape(groups, {"json"} if isinstance(groups, Mapping) and "json" in groups else {"list", "name", "id"})
            _require(source["catalog"] not in self._sources and source["dataset"] != source["directory"]["dataset"],
                     "A combined view needs two catalogs, each with a table of groups and one of records")
            self._sources[source["catalog"]] = source
            grouped = (groups["json"],) if "json" in groups else (
                (groups["list"], groups["name"]), (groups["list"], groups["id"]))
            self.inputs[source["catalog"]] = {
                source["directory"]["dataset"]: (source["directory"]["name"], source["directory"]["id"]),
                source["dataset"]: (*(self.columns[k] for k in ("id", "date", "kind")), *grouped),
            }

    @property
    def schema(self) -> Any:
        import pyarrow as pa

        first, second = self._sources
        group = self.words["group"]
        return pa.schema([
            (group, pa.string()), *((self.columns[k], pa.string()) for k in ("id", "date", "kind")),
            *((f"{src}_row", pa.int64()) for src in (first, second)),
            *((f"{src}_member", pa.int32()) for src in (first, second)),
            *((f"{src}_occurrences", pa.int32()) for src in (first, second)),
            *((f"{src}_{group}_id", pa.string()) for src in (first, second)),
            ("inline_ids_json", pa.string()), ("note", pa.string()),
        ])

    def _references(self, src, row):
        by_name = defaultdict(list)
        groups = self._sources[src]["groupsIn"]
        if "list" in groups:
            items = row[groups["list"]]
            if items is not None:
                _require(isinstance(items, list), f"Expected a list of {self.words['groups']}")
                for item in items:
                    _require(isinstance(item, dict), f"Invalid {self.words['group']} entry")
                    native = item[groups["id"]]
                    by_name[_key(item[groups["name"]])].append(None if native is None else _key(native))
        elif row[groups["json"]] is not None:
            raw = row[groups["json"]]
            _require(isinstance(raw, str), f"Expected {self.words['group']} names as JSON")
            names = parse_json(raw.encode("utf-8"))
            _require(isinstance(names, list), f"Expected a JSON array of {self.words['group']} names")
            for item in names:
                by_name[_key(item)].append(None)
        return by_name

    def _stage(self, db, files, src, counts):
        source = self._sources[src]
        records = self.words["records"]
        ident_column, date_column, kind_column = (self.columns[k] for k in ("id", "date", "kind"))
        directory = {}
        where = source["directory"]
        for _, _, row in _table(files[f"{src}/{where['dataset']}"], self.inputs[src][where["dataset"]]):
            group = _key(row[where["name"]])
            _require(group not in directory, f"Duplicate {self.words['group']} name in {src}")
            directory[group] = _key(row[where["id"]])

        for member, pos, row in _table(files[f"{src}/{source['dataset']}"], self.inputs[src][source["dataset"]]):
            ident = _key(row[ident_column])
            date, kind = row[date_column], row[kind_column]
            _require(isinstance(date, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", date),
                     f"Expected UTC {date_column} with milliseconds")
            try:
                datetime.fromisoformat(date)
            except ValueError as exc:
                raise CodedError("CATALOG-FEDERATION", f"Invalid {date_column}") from exc
            _require(kind is None or isinstance(kind, str), f"Invalid {kind_column}")
            refs = self._references(src, row)
            counts[f"{src}_{records}"] += 1
            counts[f"{src}_unlinked"] += int(not refs)
            db.execute("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (ident, src, member, pos, date, kind, json_dumps(sorted(refs))))
            for group, ids in refs.items():
                counts[f"{src}_occurrences"] += len(ids)
                db.execute("INSERT INTO mentions VALUES (?, ?, ?, ?, ?)",
                           (group, ident, src, len(ids), json_dumps(ids) if "list" in source["groupsIn"] else None))
        return directory

    def rows(self, files: dict[str, Any], scratch: Path, counts: Counter) -> Iterator[tuple[Any, ...]]:
        """Sort out of core. Source offsets are zero based within the exact captured files."""
        first, second = self._sources
        group, groups = self.words["group"], self.words["groups"]
        record = self.words["record"].capitalize()
        with closing(sqlite3.connect(scratch / "join.sqlite")) as db:
            db.executescript("""
                PRAGMA temp_store = FILE;
                CREATE TABLE records(id TEXT, src TEXT, member INTEGER, pos INTEGER, received TEXT, kind TEXT, names TEXT,
                                     PRIMARY KEY(id, src)) WITHOUT ROWID;
                CREATE TABLE mentions(grp TEXT, id TEXT, src TEXT, n INTEGER, inline_ids TEXT,
                                      PRIMARY KEY(grp, id, src)) WITHOUT ROWID;
            """)
            try:
                left_ids, right_ids = (self._stage(db, files, src, counts) for src in self._sources)
            except sqlite3.IntegrityError as exc:
                raise CodedError("CATALOG-FEDERATION",
                                 f"Duplicate {self.columns['id']} within one source") from exc
            for *summary, inline_a, inline_b, membership, details in db.execute(
                    _QUERY, {"first": first, "second": second}):
                left, right = left_ids.get(summary[0]), right_ids.get(summary[0])
                notes = []
                if left is None or right is None:
                    notes.append(f"Missing {group} directory entry")
                elif left != right:
                    notes.append(f"Directories disagree on {group} ID")
                if any(inline and any(i is not None and i != listed for i in parse_json(inline.encode("utf-8")))
                       for inline, listed in ((inline_a, left), (inline_b, right))):
                    notes.append(f"{record} and directory IDs differ")
                if membership:
                    notes.append(f"Sources list different {groups}")
                if summary[-2] and summary[-1]:
                    counts["shared_pairs"] += 1
                    if details:
                        notes.append(f"{record} details differ")
                counts["pairs_with_notes"] += int(bool(notes))
                yield (*summary, left, right, inline_a or inline_b, ". ".join(notes) or None)


# A record can name several groups. Only attribute it to a source
# for the names it actually lists. Prefer the first source's summary on a shared pair.
_QUERY = """
WITH pairs AS (
  SELECT grp, id,
         sum(CASE WHEN src = :first THEN n ELSE 0 END) AS a,
         sum(CASE WHEN src = :second THEN n ELSE 0 END) AS b,
         max(CASE WHEN src = :first THEN inline_ids END) AS ids_a,
         max(CASE WHEN src = :second THEN inline_ids END) AS ids_b
  FROM mentions GROUP BY grp, id
)
SELECT p.grp, p.id,
       CASE WHEN a THEN x.received ELSE y.received END AS received_at,
       CASE WHEN a THEN x.kind ELSE y.kind END,
       CASE WHEN a THEN x.pos END, CASE WHEN b THEN y.pos END,
       CASE WHEN a THEN x.member END, CASE WHEN b THEN y.member END,
       a, b, ids_a, ids_b, x.names <> y.names,
       x.received <> y.received OR x.kind IS NOT y.kind
FROM pairs p
LEFT JOIN records x ON x.id = p.id AND x.src = :first
LEFT JOIN records y ON y.id = p.id AND y.src = :second
ORDER BY p.grp, received_at DESC, p.id
"""


def combined_view(profile: Mapping[str, Any], name: str) -> CombinedView:
    """The one entry of the profile's `combinedViews` with this id."""
    found = [v for v in profile.get("combinedViews", ()) if isinstance(v, Mapping) and v.get("id") == name]
    _require(len(found) == 1, f"The profile has no combined view {name}")
    return CombinedView(found[0])
