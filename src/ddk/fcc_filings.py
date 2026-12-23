"""FCC proceeding → submissions. Keep source membership even when directories disagree."""
from collections import Counter, defaultdict
from collections.abc import Iterator
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any
import re
import sqlite3

import pyarrow as pa
import pyarrow.parquet as pq

from .documents import CodedError, json_dumps, parse_json
from .federation import _require

name = "fcc-filings"
recipe = "fcc-filings-v2"
_DIRECTORY = ("name", "id_proceeding")
_SUMMARY = ("id_submission", "date_received", "submission_type")
inputs = {
    "spicygov": {"fcc-proceedings": _DIRECTORY,
                 "fcc-filings": (*_SUMMARY, ("proceedings", "name"), ("proceedings", "id_proceeding"))},
    "spicyregs": {"fcc-proceedings": _DIRECTORY, "fcc-filings": (*_SUMMARY, "proceeding_names_json")},
}
schema = pa.schema([
    ("proceeding", pa.string()), ("id_submission", pa.string()),
    ("date_received", pa.string()), ("submission_type", pa.string()),
    ("spicygov_row", pa.int64()), ("spicyregs_row", pa.int64()),
    ("spicygov_member", pa.int32()), ("spicyregs_member", pa.int32()),
    ("spicygov_occurrences", pa.int32()), ("spicyregs_occurrences", pa.int32()),
    ("spicygov_proceeding_id", pa.string()), ("spicyregs_proceeding_id", pa.string()),
    ("inline_ids_json", pa.string()), ("note", pa.string()),
])


def _records(path, fields):
    columns = [f"{f[0]}.list.element.{f[1]}" if isinstance(f, tuple) else f for f in fields]
    with pq.ParquetFile(path) as reader:
        available = {reader.schema.column(i).path for i in range(len(reader.schema))}
        _require(set(columns) <= available, f"Missing FCC columns {sorted(set(columns) - available)}")
        for batch in reader.iter_batches(2048, columns=columns, use_threads=False):
            yield from batch.to_pylist()


def _table(parts, fields):
    for member, path, _ in parts:
        for pos, row in enumerate(_records(path, fields)):
            yield member, pos, row


def _key(value):
    _require(isinstance(value, str) and value.strip() and "\0" not in value, "Invalid FCC identifier")
    return value


def _references(src, row):
    by_name = defaultdict(list)
    if src == "spicygov":
        items = row["proceedings"]
        if items is not None:
            _require(isinstance(items, list), "Expected a list of proceedings")
            for item in items:
                _require(isinstance(item, dict), "Invalid proceeding entry")
                native = item["id_proceeding"]
                by_name[_key(item["name"])].append(None if native is None else _key(native))
    elif row["proceeding_names_json"] is not None:
        raw = row["proceeding_names_json"]
        _require(isinstance(raw, str), "Expected proceeding names as JSON")
        names = parse_json(raw.encode("utf-8"))
        _require(isinstance(names, list), "Expected a JSON array of proceeding names")
        for item in names:
            by_name[_key(item)].append(None)
    return by_name


def _stage(db, files, src, counts):
    directory = {}
    for _, _, row in _table(files[f"{src}/fcc-proceedings"], _DIRECTORY):
        docket = _key(row["name"])
        _require(docket not in directory, f"Duplicate proceeding name in {src}")
        directory[docket] = _key(row["id_proceeding"])

    filings = _table(files[f"{src}/fcc-filings"], inputs[src]["fcc-filings"])
    for member, pos, row in filings:
        ident = _key(row["id_submission"])
        date, kind = row["date_received"], row["submission_type"]
        _require(isinstance(date, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", date),
                 "Expected FCC UTC date_received with milliseconds")
        try:
            datetime.fromisoformat(date)
        except ValueError as exc:
            raise CodedError("CATALOG-FEDERATION", "Invalid FCC date_received") from exc
        _require(kind is None or isinstance(kind, str), "Invalid FCC submission_type")
        refs = _references(src, row)
        counts[f"{src}_filings"] += 1
        counts[f"{src}_unlinked"] += int(not refs)
        db.execute("INSERT INTO filings VALUES (?, ?, ?, ?, ?, ?, ?)",
                   (ident, src, member, pos, date, kind, json_dumps(sorted(refs))))
        for docket, ids in refs.items():
            counts[f"{src}_occurrences"] += len(ids)
            db.execute("INSERT INTO mentions VALUES (?, ?, ?, ?, ?)",
                       (docket, ident, src, len(ids), json_dumps(ids) if src == "spicygov" else None))
    return directory


# A submission can name several proceedings. Only attribute it to a source
# for the names it actually lists. Prefer Gov's summary on a shared pair.
_QUERY = """
WITH pairs AS (
  SELECT docket, id,
         sum(CASE WHEN src = 'spicygov' THEN n ELSE 0 END) AS gov,
         sum(CASE WHEN src = 'spicyregs' THEN n ELSE 0 END) AS regs,
         max(inline_ids) AS ids
  FROM mentions GROUP BY docket, id
)
SELECT p.docket, p.id,
       CASE WHEN gov THEN g.received ELSE r.received END AS received_at,
       CASE WHEN gov THEN g.kind ELSE r.kind END,
       CASE WHEN gov THEN g.pos END, CASE WHEN regs THEN r.pos END,
       CASE WHEN gov THEN g.member END, CASE WHEN regs THEN r.member END,
       gov, regs, ids, g.names <> r.names,
       g.received <> r.received OR g.kind IS NOT r.kind
FROM pairs p
LEFT JOIN filings g ON g.id = p.id AND g.src = 'spicygov'
LEFT JOIN filings r ON r.id = p.id AND r.src = 'spicyregs'
ORDER BY p.docket, received_at DESC, p.id
"""


def rows(files: dict[str, Any], scratch: Path, counts: Counter) -> Iterator[tuple[Any, ...]]:
    """Sort out of core. Source offsets are zero based within the exact captured files."""
    with closing(sqlite3.connect(scratch / "join.sqlite")) as db:
        db.executescript("""
            PRAGMA temp_store = FILE;
            CREATE TABLE filings(id TEXT, src TEXT, member INTEGER, pos INTEGER, received TEXT, kind TEXT, names TEXT,
                                 PRIMARY KEY(id, src)) WITHOUT ROWID;
            CREATE TABLE mentions(docket TEXT, id TEXT, src TEXT, n INTEGER, inline_ids TEXT,
                                  PRIMARY KEY(docket, id, src)) WITHOUT ROWID;
        """)
        try:
            gov, regs = (_stage(db, files, src, counts) for src in inputs)
        except sqlite3.IntegrityError as exc:
            raise CodedError("CATALOG-FEDERATION", "Duplicate FCC submission ID within one source") from exc
        for *summary, inline, membership, details in db.execute(_QUERY):
            docket = summary[0]
            left, right = gov.get(docket), regs.get(docket)
            notes = []
            if left is None or right is None:
                notes.append("Missing proceeding directory entry")
            elif left != right:
                notes.append("Directories disagree on proceeding ID")
            if inline and any(i is not None and i != left for i in parse_json(inline.encode("utf-8"))):
                notes.append("Filing and directory IDs differ")
            if membership:
                notes.append("Sources list different proceedings")
            if summary[-2] and summary[-1]:
                counts["shared_pairs"] += 1
                if details:
                    notes.append("Filing details differ")
            counts["pairs_with_notes"] += int(bool(notes))
            yield (*summary, left, right, inline, ". ".join(notes) or None)
