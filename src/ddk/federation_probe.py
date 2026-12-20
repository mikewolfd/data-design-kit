"""Run the federation's joins against only approved public Parquet files."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from functools import cache
import os
from pathlib import Path, PurePosixPath
import shutil
from tempfile import TemporaryDirectory
from threading import Lock
import time
from urllib.parse import unquote, urlsplit

from .catalog_access import TransientReadError, _strong_etags_match
from .catalog_query import compute_parquet_footer_sha256
from .federation import _clauses, _https, _name, _parquet, _query, _require, _value
from .publication import _safe_rel_path

INTEGRITY = (
    "Record checks read only the key and condition columns. Each pinned file had its pinned byte size, and every file "
    "kept one strong ETag for the whole read. This is not a digest check: the SHA-256 of a whole file cannot be "
    "computed from part of it, so different bytes of the same size at the same URL would go unnoticed. 'checked' lists "
    "the catalog pins compared for each file. It includes sha256 only where the file was small enough to read in full."
)
_MAX_KEY_BYTES = 1 << 30
_MAX_REQUESTS = 8192
_BATCH_ROWS = 1 << 18
_RETRY_SECONDS = 1
_PINS = {"byteSize", "sha256", "footerSha256", "etag"}


def _origin(url):
    return urlsplit(_https(url)).netloc


def _sources(graph, sides, profile):
    """List each file once, with every pin any catalog gives it and the columns to fetch."""
    allowed = {_origin(v["current"]) for v in profile["catalogs"].values()}
    allowed.update(_origin(url) for url in profile.get("parquetOrigins", []))
    sources, wanted, required, hive_keys = {}, {}, {}, {}
    for side in sides:
        node = graph["nodes"][side["node"]]
        fields = {*side["fields"], *(test["field"] for test in _clauses(side.get("when", {"all": []})))}
        node_hive = set(node.get("hiveTypes", ()))
        for obj in node.get("members", [node]):
            url = obj.get("path") or obj["location"]
            _require(_origin(url) in allowed, f"Unregistered Parquet origin for {url}")
            live = node.get("sourceMode") == "live_external"
            _require(live or ("sha256" in obj and type(obj.get("byteSize")) is int),
                     f"Missing file digest or size for {url}")
            pins = sources.setdefault(url, {"location": url, "live": False})
            pins["live"] |= live  # One catalog can pin a file that another declares live.
            for pin in _PINS & obj.keys():
                known = pins.setdefault(pin, obj[pin])
                _require(known == obj[pin] or (pin == "etag" and _strong_etags_match(known, obj[pin])),
                         f"Inconsistent {pin} for {url}")
            wanted.setdefault(url, set()).update(fields)
            required.setdefault(url, set()).update(fields - node_hive)
            hive_keys.setdefault(url, set()).update(node_hive)
    return sources, wanted, required, hive_keys


def _project(files, source, wanted, required, hive_keys, path, plan, limits):
    """Copy only these columns into a small local file, and report which pins the read compared."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    url = source["location"]
    with files.ranges(source, **limits) as reader:
        # The first read covers a small file completely, so the reader has already compared its digest.
        whole = reader.size <= reader.tail_preload_bytes
        if "footerSha256" in source:
            _require(compute_parquet_footer_sha256(reader, reader.size) == source["footerSha256"],
                     f"Parquet footer digest mismatch for {url}")
            reader.seek(0)
        parquet = pq.ParquetFile(reader, page_checksum_verification=True)
        meta = parquet.metadata
        physical = set(parquet.schema_arrow.names)
        missing = required - physical
        _require(not missing, f"Missing key columns {sorted(missing)} in {url}")
        # Physical Parquet columns take precedence over Hive path partition values.
        columns = wanted & physical
        schema = pa.schema([field for field in parquet.schema_arrow if field.name in columns])
        positions = [i for i in range(meta.num_columns) if meta.schema.column(i).path.split(".")[0] in columns]
        plan(url, [meta.row_group(g).column(i).total_compressed_size
                   for g in range(meta.num_row_groups) for i in positions])
        if columns:
            with pq.ParquetWriter(path, schema) as writer:
                for group in range(meta.num_row_groups):  # One iterator for all groups would hold every byte read.
                    for batch in parquet.iter_batches(_BATCH_ROWS, row_groups=[group], columns=schema.names):
                        writer.write_batch(batch)
                    reader.forget()
        else:  # Every column comes from the path. Keep the row count.
            pq.write_table(pa.table({"rows": pa.nulls(meta.num_rows, pa.int8())}), path)
        checked = sorted(pin for pin in _PINS & source.keys() if pin != "sha256" or whole)
        return {
            "etag": reader.head_etag,
            "byteSize": reader.size,
            "checked": checked,
            "physicalHive": sorted(columns & hive_keys),
        }


def _strip_hive_segments(rel_path: str | PurePosixPath, allowed_hive_keys: set[str]) -> PurePosixPath:
    posix = PurePosixPath(rel_path)
    parts = [
        part for part in posix.parts[:-1]
        if "=" not in unquote(part) or unquote(part).split("=", 1)[0] in allowed_hive_keys
    ]
    return PurePosixPath(*parts, posix.parts[-1])


def _node_parquet_expr(node, paths, seen, clean_root: Path, node_idx: int):
    hive = node.get("hiveTypes", {})
    if not hive or "members" not in node:
        return _parquet(node, lambda url: str(paths[url]))
    members = node["members"]
    member_hive_keys: list[set[str]] = []
    needs_clean: list[bool] = []
    for member in members:
        url = member["path"]
        overridden = set(seen[url].get("physicalHive", ())) & hive.keys()
        allowed_hive = set(hive.keys()) - overridden
        member_hive_keys.append(allowed_hive)
        rel = _safe_rel_path(urlsplit(url).path[1:])
        has_extra_kv = bool(allowed_hive) and any(
            "=" in unquote(part) and unquote(part).split("=", 1)[0] not in allowed_hive
            for part in PurePosixPath(rel).parts[:-1]
        )
        needs_clean.append(has_extra_kv)
    if not any(needs_clean) and all(keys == set(hive.keys()) for keys in member_hive_keys):
        return _parquet(node, lambda url: str(paths[url]))

    groups: dict[tuple[tuple[str, str], ...], list[str]] = {}
    for m_idx, (member, allowed_hive, strip) in enumerate(zip(members, member_hive_keys, needs_clean)):
        url = member["path"]
        local = paths[url]
        if strip:
            rel = _safe_rel_path(urlsplit(url).path[1:])
            clean_path = clean_root / f"{node_idx}-{m_idx}" / _strip_hive_segments(rel, allowed_hive)
            clean_path.parent.mkdir(parents=True, exist_ok=True)
            if not clean_path.exists():
                try:
                    os.link(local, clean_path)
                except OSError:
                    shutil.copy2(local, clean_path)
            local = clean_path
        eff_hive = tuple(sorted((k, v) for k, v in hive.items() if k in allowed_hive))
        groups.setdefault(eff_hive, []).append(str(local))

    exprs = [
        _parquet({"members": [{"path": p} for p in grp_paths], **({"hiveTypes": dict(grp_hive)} if grp_hive else {})}, lambda p: p)
        for grp_hive, grp_paths in groups.items()
    ]
    return exprs[0] if len(exprs) == 1 else "(" + " UNION ALL BY NAME ".join(f"SELECT * FROM {e}" for e in exprs) + ")"


def _tables(graph, sides, profile, files, root):
    sources, wanted, required, hive_keys = _sources(graph, sides, profile)
    # Keep the Hive partition directories while isolating every file.
    paths = {url: root / str(i) / _safe_rel_path(urlsplit(url).path[1:]) for i, url in enumerate(sources)}
    plans, reads, lock = {}, Counter(files=len(sources), repeatedFiles=0), Lock()

    def plan(url, sizes):
        """Charge each file once for its HEAD, its footer and its column ranges, even if its read is repeated."""
        charge = Counter(keyColumnBytes=sum(sizes), plannedRequests=2 + len(sizes))
        with lock:
            reads.subtract(plans.get(url, {}))
            reads.update(charge)
            plans[url] = charge
            _require(reads["keyColumnBytes"] <= _MAX_KEY_BYTES and reads["plannedRequests"] <= _MAX_REQUESTS,
                     "Record probes exceeded their key column budget")

    def project(url):
        usage = {"rangeRequests": 0, "bytesFetched": 0}
        limits = dict(max_requests=_MAX_REQUESTS, max_bytes_fetched=_MAX_KEY_BYTES, telemetry=usage)
        paths[url].parent.mkdir(parents=True, exist_ok=True)
        source, repeated = sources[url], 0
        try:
            result = _project(files, source, wanted[url], required[url], hive_keys[url], paths[url], plan, limits)
        except TransientReadError as exc:
            # Start again once. The version already seen still holds, so a replaced file cannot pass.
            repeated = 1
            time.sleep(_RETRY_SECONDS)
            held = {**source, "etag": exc.etag} if exc.etag else source
            result = _project(files, held, wanted[url], required[url], hive_keys[url], paths[url], plan, limits)
            result["checked"] = [pin for pin in result["checked"] if pin in source]
        with lock:
            reads.update(repeatedFiles=repeated, requests=usage["rangeRequests"], bytesFetched=usage["bytesFetched"])
        return result

    for url in sources:
        plan(url, [])
    with ThreadPoolExecutor(max_workers=4) as pool:
        seen = dict(zip(sources, pool.map(project, sources)))
    del reads["plannedRequests"]
    tables = {
        side["node"]: _node_parquet_expr(graph["nodes"][side["node"]], paths, seen, root / "physical", i)
        for i, side in enumerate({side["node"]: side for side in sides}.values())
    }
    public_seen = {
        url: {"etag": item["etag"], "byteSize": item["byteSize"], "checked": item["checked"]}
        for url, item in seen.items()
    }
    return tables, {
        "integrity": INTEGRITY, "reads": dict(reads),
        "liveObservations": {url: item for url, item in public_seen.items() if sources[url]["live"]},
        "pinnedObservations": {url: item for url, item in public_seen.items() if not sources[url]["live"]},
    }


def _key_rows(tables, side):
    """Select the keys k0, k1... from the rows that can join: no null key, and every condition met."""
    fields = [_name(field) for field in side["fields"]]
    tests = [f"{field} IS NOT NULL" for field in fields]
    tests += [f"{_name(t['field'])} = {_value(t['equals'])}" for t in _clauses(side.get("when", {"all": []}))]
    keys = ", ".join(f"{field} AS k{i}" for i, field in enumerate(fields))
    return f"SELECT {keys} FROM {tables[side['node']]} WHERE {' AND '.join(tests)}"


def _key_counts(db, rows):
    """Count distinct keys and the most rows that hold one."""
    keys = ", ".join(db.sql(rows).columns)
    return db.execute(f"SELECT count(*), coalesce(max(n), 0) FROM "
                      f"(SELECT count(*) AS n FROM ({rows}) GROUP BY {keys})").fetchone()


def _overlap(db, counts, source, target, iri, *, exclude_blank_varchar=False):
    """Compare the two sides of one link by distinct key."""
    sides = [db.sql(rows) for rows in (source, target)]
    # DuckDB would silently cast '007' to 7 and report a match that the text does not support.
    text = [[kind.id == "varchar" for kind in side.types] for side in sides]
    if text[0] != text[1]:
        raise _KeyTypeMismatchError(f"Text and numeric keys cannot be joined for {iri}")
    varchar_indices = tuple(i for i, is_txt in enumerate(text[0]) if is_txt)
    if exclude_blank_varchar and varchar_indices:
        blank_clause = " AND ".join(f"trim(k{i}) <> ''" for i in varchar_indices)
        source = f"SELECT * FROM ({source}) WHERE {blank_clause}"
        target = f"SELECT * FROM ({target}) WHERE {blank_clause}"
    (source_keys, source_rows), (target_keys, target_rows) = counts(source), counts(target)
    fewer, more = (source, target) if source_keys <= target_keys else (target, source)
    shared, = db.execute(f"SELECT count(*) FROM (SELECT DISTINCT * FROM ({fewer})) a "
                         f"SEMI JOIN ({more}) b USING ({', '.join(sides[0].columns)})").fetchone()
    return {
        "sourceKeys": source_keys,
        "targetKeys": target_keys,
        "sharedKeys": shared,
        "sourceOverlap": round(shared / source_keys, 6) if source_keys else 0.0,
        "targetOverlap": round(shared / target_keys, 6) if target_keys else 0.0,
        "maxSourceRowsPerKey": source_rows,
        "maxTargetRowsPerKey": target_rows,
    }, varchar_indices


class _KeyTypeMismatchError(ValueError):
    """Physical VARCHAR vs numeric mismatch between join endpoints."""


def probe_records(graph, profile, files):
    """Check federation and cross-catalog edges, plus both independently seeded example directions."""
    try:
        import duckdb
    except ImportError as exc:
        raise ValueError("Install DuckDB to check federation records") from exc

    nodes = graph["nodes"]
    edges = {e["id"]: e for e in graph["edges"]}

    def catalog(side):
        return nodes[side["node"]]["catalogId"]

    checks = {
        k: (e["source"], e["target"], e["nulls"], e["origin"], e.get("concept"))
        for k, e in edges.items()
        if e["origin"] in ("federation", "derived") or catalog(e["source"]) != catalog(e["target"])
    }
    example = profile.get("example")
    steps = []
    for hop in example["path"] if example else []:
        edge = edges[hop["id"]]
        a, b = edge["source"], edge["target"]
        steps.append((a, b, edge["nulls"]) if hop["direction"] == "forward" else (b, a, edge["nulls"]))
    sides = [side for a, b, *_ in [*checks.values(), *steps] for side in (a, b)]
    links, dropped_derived = {}, {}
    with TemporaryDirectory() as tmp:
        config = {"threads": 2, "memory_limit": "512MB", "autoload_known_extensions": False,
                  "autoinstall_known_extensions": False, "temp_directory": str(Path(tmp, "spill"))}
        tables, evidence = _tables(graph, sides, profile, files, Path(tmp))
        try:
            with duckdb.connect(config=config) as db:
                counts = cache(lambda rows: _key_counts(db, rows))  # Many links share a table and key.
                for iri, (a, b, nulls, origin, concept) in checks.items():
                    _require(nulls == "skip", f"Unsupported cross-catalog null policy for {iri}")
                    is_derived = origin == "derived"
                    try:
                        overlap, varchar_indices = _overlap(
                            db,
                            counts,
                            _key_rows(tables, a),
                            _key_rows(tables, b),
                            iri,
                            exclude_blank_varchar=is_derived,
                        )
                    except _KeyTypeMismatchError:
                        if is_derived:
                            dropped_derived[iri] = {"reason": "type_mismatch", "concept": concept}
                            continue
                        raise
                    if is_derived and overlap["sharedKeys"] == 0:
                        dropped_derived[iri] = {"reason": "zero_overlap", "concept": concept, **overlap}
                        continue
                    non_blank = varchar_indices if is_derived else ()
                    forward = _query(graph, [(a, b, nulls)], None, iri, tables=tables, non_blank_indices=non_blank)
                    row = db.execute(forward).fetchone()
                    if is_derived and not row:
                        dropped_derived[iri] = {"reason": "zero_overlap", "concept": concept, **overlap}
                        continue
                    _require(row, f"No matching records for {iri}")
                    # Each result starts with the label, then alternating source and target keys.
                    back = _query(
                        graph,
                        [(b, a, nulls)],
                        None,
                        iri,
                        tables=tables,
                        bind_key=True,
                        non_blank_indices=non_blank,
                    )
                    returned = db.execute(back, row[2::2]).fetchone()
                    _require(returned and returned[2::2] == row[1::2], f"No return path for {iri}")
                    links[iri] = overlap
                if steps:
                    reverse = [(b, a, nulls) for a, b, nulls in reversed(steps)]
                    for path, seed in ((steps, "start"), (reverse, "end")):
                        sql = _query(graph, path, example[seed], seed, tables=tables)
                        _require(db.execute(sql).fetchone(), f"No example records from {seed}")
        except duckdb.Error as exc:
            raise ValueError(f"DuckDB record check failed: {exc}") from exc
    result = {"duckdb": duckdb.__version__, "bidirectional": sorted(links), "links": links,
              "exampleHops": len(steps), **evidence}
    if dropped_derived:
        result["droppedDerived"] = dropped_derived
    return result
