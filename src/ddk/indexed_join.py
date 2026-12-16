"""Bidirectional indexes for the scalar equality links in a DDK federation."""
from base64 import b64encode
from bisect import bisect_left
from contextlib import closing
from datetime import date, time
from decimal import Decimal
from pathlib import Path
import sqlite3

import pyarrow as pa
import pyarrow.parquet as pq

from .documents import json_dumps, parse_json
from .federation import _catalog_index, _clauses, _graph, _require
from .indexed_view import _footer_ok, _sha, _validate, source_files

_SIDES = ("source", "target")


def _json(value):
    return json_dumps(value, compact=True)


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
    valid = {"integer": type(raw) is int, "boolean": type(raw) is bool,
             "number": type(raw) in (int, Decimal)}.get(kind, isinstance(raw, str))
    _require(valid, f"Expected a scalar {kind}, got {type(raw).__name__}")
    return raw


def _partition(label, kind):
    if kind == "integer":
        return int(label)
    if kind == "number":
        return Decimal(label)
    if kind == "boolean":
        _require(label in ("true", "false"), "Invalid boolean partition")
        return label == "true"
    return label


def _records(parts, columns):
    """One pass per file. Partition values may supply columns omitted from the file."""
    for member, path, labels in parts:
        virtual = {k: _partition(v, columns[k]) for k, v in labels.items() if k in columns}
        with pq.ParquetFile(path) as reader:
            names = reader.schema_arrow.names
            _require(all(names.count(c) == 1 or (c not in names and c in virtual) for c in columns),
                     f"Missing or ambiguous join columns in member {member}")
            physical = [c for c in columns if c in names]
            position = 0
            for batch in reader.iter_batches(1024, columns=physical, use_threads=False):
                data = batch.to_pydict()
                _require(set(data) == set(physical), "Unexpected projected columns")
                for i in range(batch.num_rows):
                    row = {c: _value(data[c][i] if c in data else virtual[c], kind)
                           for c, kind in columns.items()}
                    _require(all(row[c] == v for c, v in virtual.items()), "Conflicting partition value")
                    yield member, position, row
                    position += 1
            _require(position == reader.metadata.num_rows, f"Incomplete scan of member {member}")


def _key(values, endpoint):
    fields = endpoint["fields"]
    _require(isinstance(values, list) and len(values) == len(fields), "Expected one value per join field")
    typed = [_value(v, endpoint["columns"][f]) for f, v in zip(fields, values)]
    return _sha(_json(typed).encode())


class EqualityJoin:
    recipe = "equality-v1"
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
            when = [[c["field"], _json(c["equals"])] for c in _clauses(ref["when"])] if "when" in ref else []
            selected = ref.get("select", sorted(grants))
            fields = [*ref["fields"], *(k for k, _ in when), *selected]
            columns = {k: grants[k] for k in fields}
            self.join[side] = dict(catalog=catalog, dataset=alias, fields=ref["fields"], when=when,
                                   columns=columns, select=ref.get("select"))
            self.sources[side] = source_files(node, catalogs[catalog], columns)

    def validate(self, values):
        _key(values, self.join["source"])

    def rows(self, files, scratch, counts):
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
                               (_key(values, endpoint), side, member, pos, _json(row)))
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


def resolve_joins(profile, peers, relationship=None):
    """Resolve an existing relationship by ID or prepare all supplemental declarations."""
    _require(isinstance(profile, dict) and isinstance(profile.get("catalogs"), dict), "Expected a federation profile")
    links = [link for link in profile.get("relationships", ()) if not relationship or link["id"] == relationship]
    catalogs, members, tables = _catalog_index(profile["catalogs"], peers)
    graph = _graph(catalogs, members, tables, links)
    edges = [e for e in graph["edges"] if (e["id"] == relationship if relationship else e["origin"] == "federation")]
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


def read_pairs(output, doc, values, *, offset=0, limit=10, version=None):
    """Return an inner join page ordered by source position then target position."""
    _validate(doc)
    _require(type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= 100, "Invalid join page")
    _require((not offset and version is None) or doc["version"] == version, "Index changed. Restart at page one.")
    index = doc["index"]
    key = _key(values, index["join"]["source"])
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
