"""Bidirectional indexes for the scalar equality links in a DDK federation."""
from base64 import b64encode
from bisect import bisect_left
from collections import Counter
from collections.abc import Iterator, Sequence
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any
import re
import sqlite3

import pyarrow as pa
import pyarrow.parquet as pq

from .documents import CodedError, json_dumps, parse_json
from .federation import _catalog_index, _clauses, _compatible, _graph, _require
from .indexed_view import _footer_ok, _sha, _validate, source_files

_SIDES = ("source", "target")


def _json(value):
    return json_dumps(value, compact=True)


def _timestamp(value):
    """Compare instants, preserving even the sub-microsecond part of a timestamp."""
    match = re.fullmatch(r"(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d)(\.\d{1,9})?(Z|[+-]\d\d:\d\d)?", value)
    _require(match, "Expected an ISO timestamp")
    whole, fraction, zone = match.groups()
    instant = datetime.fromisoformat(whole + (zone or "+00:00")).astimezone(timezone.utc)
    return instant.replace(tzinfo=None).isoformat() + (fraction or "").rstrip("0").rstrip(".") + "Z"


def _column(array):
    # Python datetime/time can lose nanoseconds. Read Arrow ticks before conversion.
    dtype = array.type
    if not (pa.types.is_timestamp(dtype) or pa.types.is_time(dtype)):
        return array.to_pylist()

    def iso(ticks):
        if ticks is None:
            return None
        second, nanos = divmod(ticks * {"s": 10**9, "ms": 10**6, "us": 1000, "ns": 1}[dtype.unit], 10**9)
        instant = datetime(1970, 1, 1) + timedelta(seconds=second)
        fraction = f".{nanos:09d}".rstrip("0").rstrip(".")
        if pa.types.is_time(dtype):
            return instant.time().isoformat() + fraction
        return instant.isoformat() + fraction + "Z"

    return [iso(v) for v in array.cast(pa.int32() if dtype.bit_width == 32 else pa.int64()).to_pylist()]


def _value(raw, kind):
    """Retain type and precision. Never coerce a string identifier to a number."""
    if raw is None:
        return None
    if isinstance(raw, (date, time)):
        raw = raw.isoformat()
    if isinstance(raw, bytes) and kind == "binary":
        raw = b64encode(raw).decode("ascii")
    if isinstance(raw, float):
        raw = Decimal(str(raw))
    _require(_compatible(raw, kind), f"Expected a scalar {kind}, got {type(raw).__name__}")
    return _timestamp(raw) if kind == "timestamp" else raw


def _partition(label, kind):
    if kind == "integer":
        return int(label)
    if kind == "number":
        try:
            return Decimal(label)
        except InvalidOperation as exc:
            raise CodedError("CATALOG-FEDERATION", "Invalid numeric partition") from exc
    if kind == "boolean":
        _require(label in ("true", "false"), "Invalid boolean partition")
        return label == "true"
    return label


def _records(parts, columns):
    """One pass per file. Partition values may supply columns omitted from the file."""
    for member, path, labels in parts:
        virtual = {k: _value(_partition(v, columns[k]), columns[k]) for k, v in labels.items() if k in columns}
        with pq.ParquetFile(path) as reader:
            names = reader.schema_arrow.names
            _require(all(names.count(c) == 1 or (c not in names and c in virtual) for c in columns),
                     f"Missing or ambiguous join columns in member {member}")
            physical = [c for c in columns if c in names]
            position = 0
            for batch in reader.iter_batches(1024, columns=physical, use_threads=False):
                data = {k: _column(v) for k, v in zip(batch.schema.names, batch.columns)}
                _require(set(data) == set(physical), "Unexpected projected columns")
                for i in range(batch.num_rows):
                    row = {c: _value(data[c][i] if c in data else virtual[c], kind)
                           for c, kind in columns.items()}
                    _require(all(row[c] == v for c, v in virtual.items()), "Conflicting partition value")
                    yield member, position, row
                    position += 1
            _require(position == reader.metadata.num_rows, f"Incomplete scan of member {member}")


def _key(values, endpoint, nulls):
    fields = endpoint["fields"]
    _require(isinstance(values, list) and len(values) == len(fields), "Expected one value per join field")
    _require(nulls != "reject" or None not in values, "Null key is not allowed")
    typed = [_value(v, endpoint["columns"][f]) for f, v in zip(fields, values)]
    return _sha(_json(typed).encode())


class EqualityJoin:
    recipe = "equality-v2"
    sparse = True
    schema = pa.schema([
        ("key", pa.string()), ("source_count", pa.int64()), ("target_count", pa.int64()),
        ("side", pa.string()), ("member", pa.int32()), ("row", pa.int64()), ("record", pa.string()),
    ])

    def __init__(self, edge, nodes, tables, catalogs):
        self.name = "join-" + _sha(edge["id"].encode())
        self.join = {"id": edge["id"], "nulls": edge["nulls"]}
        self.sources = {}
        for side in _SIDES:
            ref = edge[side]
            node = nodes[ref["node"]]
            catalog, alias = node["catalogId"], node["alias"]
            _, grants = tables[catalog, alias]
            when = []
            for clause in _clauses(ref.get("when", {"all": []})):
                field = clause["field"]
                when.append([field, _json(_value(clause["equals"], grants[field]))])
            selected = ref.get("select", sorted(grants))
            fields = [*ref["fields"], *(k for k, _ in when), *selected]
            columns = {k: grants[k] for k in fields}
            self.join[side] = dict(catalog=catalog, dataset=alias, fields=ref["fields"], when=when,
                                   columns=columns, select=ref.get("select"))
            self.sources[side] = source_files(node, catalogs[catalog], columns)

    def validate(self, values: Sequence[Any]) -> None:
        _key(values, self.join["source"], self.join["nulls"])

    def rows(self, files: dict[str, Any], scratch: Path, counts: Counter) -> Iterator[tuple[Any, ...]]:
        # Keep the linear set of occurrences on disk. Only the requested page
        # ever expands a many-to-many key into individual pairs.
        with closing(sqlite3.connect(scratch / "join.sqlite")) as db:
            db.executescript("""
                PRAGMA temp_store = FILE;
                CREATE TABLE hits(k TEXT, side TEXT, member INTEGER, pos INTEGER, payload TEXT,
                                  PRIMARY KEY(k,side,member,pos)) WITHOUT ROWID;
            """)
            for side in _SIDES:
                endpoint = self.join[side]
                for member, pos, row in _records(files[side], endpoint["columns"]):
                    counts[side + "_rows"] += 1
                    if any(_json(row[k]) != expected for k, expected in endpoint["when"]):
                        counts[side + "_filtered"] += 1
                        continue
                    values = [row[k] for k in endpoint["fields"]]
                    if None in values:
                        _require(self.join["nulls"] != "reject", f"Null key at {side} member {member} row {pos}")
                        if self.join["nulls"] == "skip":
                            counts[side + "_skipped_null"] += 1
                            continue
                    db.execute("INSERT INTO hits VALUES (?, ?, ?, ?, ?)",
                               (_key(values, endpoint, self.join["nulls"]), side, member, pos, _json(row)))
            previous = None
            for hit in db.execute("""
                WITH matched AS (
                  SELECT k, sum(side='source') AS a, sum(side='target') AS b
                  FROM hits GROUP BY k HAVING min(side) <> max(side)
                )
                SELECT k,a,b,side,member,pos,payload FROM matched JOIN hits USING(k)
                ORDER BY k,side,member,pos
            """):
                key, a, b = hit[:3]
                if key != previous:
                    counts["keys"] += 1
                    counts["pairs"] += a * b
                    previous = key
                yield hit


def resolve_joins(profile: dict[str, Any], peers: dict[str, Any], relationship: str | None = None) -> list[Any]:
    """Resolve an existing relationship by ID or prepare all supplemental declarations."""
    _require(isinstance(profile, dict) and isinstance(profile.get("catalogs"), dict), "Expected a federation profile")
    try:
        links = [
            link
            for link in profile.get("relationships", ())
            if (
                not relationship
                or link["id"] == relationship
                or (
                    profile.get("deriveJoins") is True
                    and link["source"]["catalog"] in peers
                    and link["target"]["catalog"] in peers
                )
            )
        ]
        catalogs, members, tables = _catalog_index(profile["catalogs"], peers)
        reviews = {owner: {peer: ids for peer, ids in targets.items() if peer in peers}
                   for owner, targets in profile.get("federatedImports", {}).items() if owner in peers}
        graph = _graph(catalogs, members, tables, links, reviews, profile=profile if relationship else None)
    except (KeyError, TypeError, AttributeError) as exc:
        raise CodedError("CATALOG-FEDERATION", "Invalid federation profile or catalog") from exc
    if relationship:
        edges = [e for e in graph["edges"] if e["id"] == relationship]
    else:
        edges = [e for e in graph["edges"] if e["origin"] == "federation"]
    _require(edges, "No matching public scalar equality relationship")
    return [EqualityJoin(e, graph["nodes"], tables, catalogs) for e in edges]


def _locate(reader, index, key):
    # The manifest has one upper bound per group, even for millions of unique keys.
    group = bisect_left(index["ends"], key)
    if group == len(index["ends"]):
        return 0, 0, 0
    page = reader.read_row_group(group, columns=["key", "source_count", "target_count"])
    keys = page.column(0).to_pylist()
    i = bisect_left(keys, key)
    if i == len(keys) or keys[i] != key:
        return 0, 0, 0
    return group * index["group"] + i, page.column(1)[i].as_py(), page.column(2)[i].as_py()


def read_pairs(
    output: Path | str,
    doc: dict[str, Any],
    values: Sequence[Any],
    *,
    offset: int = 0,
    limit: int = 10,
    version: str | None = None,
) -> dict[str, Any]:
    """Return an inner join page ordered by source position then target position."""
    _validate(doc)
    _require(_compatible(offset, "integer") and offset >= 0
             and _compatible(limit, "integer") and 1 <= limit <= 100, "Invalid join page")
    _require((not offset and version is None) or doc["version"] == version, "Index changed. Restart at page one.")
    index = doc["index"]
    key = _key(values, index["join"]["source"], index["join"]["nulls"])
    path = Path(output) / (index["sha256"] + ".parquet")
    _footer_ok(path, index)
    with pq.ParquetFile(path, page_checksum_verification=True) as reader:
        start, left, right = _locate(reader, index, key)
        total = left * right
        _require(not offset or offset < total, "Offset is outside this key")
        stop = min(offset + limit, total)
        groups = {}

        def record(pos, side):
            group, i = divmod(pos, index["group"])
            if group not in groups:
                groups[group] = reader.read_row_group(group)
            row = groups[group].slice(i, 1).to_pylist()[0]
            _require(row["key"] == key and row["side"] == side, "Invalid indexed join range")
            return dict(member=row["member"], row=row["row"], record=parse_json(row["record"].encode()))

        pairs = [dict(source=record(start + i // right, "source"),
                      target=record(start + left + i % right, "target")) for i in range(offset, stop)]
    return dict(version=doc["version"], values=values, total=total, rows=pairs,
                nextOffset=stop if stop < total else None)
