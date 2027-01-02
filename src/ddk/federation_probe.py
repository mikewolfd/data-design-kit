"""Run the federation's joins against only approved public Parquet files."""

from collections import Counter
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from functools import cache
from hashlib import sha256
import os
from pathlib import Path, PurePosixPath
import re
import shutil
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Any
import time
from urllib.parse import unquote, urlsplit

from .catalog_access import TransientReadError, _strong_etags_match
from .catalog_query import compute_parquet_footer_sha256
from .documents import CodedError
from .federation import _bytes, _clauses, _https, _name, _parquet, _query, _require, _value
from .publication import _safe_rel_path

CHECK_VERSION = "ddk-federation-check-v1"
_HEX64_RE = re.compile(r"[0-9a-f]{64}")
_LINK_STAT_KEYS = frozenset({
    "sourceKeys",
    "targetKeys",
    "sharedKeys",
    "sourceOverlap",
    "targetOverlap",
    "maxSourceRowsPerKey",
    "maxTargetRowsPerKey",
})

INTEGRITY = (
    "Record checks read only the key and condition columns. Each pinned file had its pinned byte size, and every file "
    "kept one strong ETag for the whole read. This is not a digest check: the SHA-256 of a whole file cannot be "
    "computed from part of it, so different bytes of the same size at the same URL would go unnoticed. 'checked' lists "
    "the catalog pins compared for each file. It includes sha256 only where the file was small enough to read in full."
)
_MAX_KEY_BYTES = 1 << 30
_MAX_REQUESTS = 65536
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
            _require(live or ("sha256" in obj and type(obj.get("byteSize")) is int and obj["byteSize"] > 0),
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
            _require(
                reads["keyColumnBytes"] <= _MAX_KEY_BYTES and reads["plannedRequests"] <= _MAX_REQUESTS,
                f"Record probes exceeded their key column budget "
                f"(keyColumnBytes={reads['keyColumnBytes']}/{_MAX_KEY_BYTES}, "
                f"plannedRequests={reads['plannedRequests']}/{_MAX_REQUESTS})",
            )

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
    with ThreadPoolExecutor(max_workers=8) as pool:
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


def _is_hex64(value):
    return isinstance(value, str) and bool(_HEX64_RE.fullmatch(value))


def _is_strict_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float, Decimal)) and not isinstance(value, bool)


def _live_urls(graph):
    return {
        obj.get("path") or obj["location"]
        for node in graph.get("nodes", ())
        if isinstance(node, Mapping) and node.get("sourceMode") == "live_external"
        for obj in node.get("members", [node])
        if isinstance(obj, Mapping) and (obj.get("path") or obj.get("location"))
    }


def _file_pin_descriptor(entry, url_key, live_urls):
    url = entry.get(url_key)
    if (
        not isinstance(url, str)
        or url in live_urls
        or not _is_hex64(entry.get("sha256"))
        or not _is_strict_int(entry.get("byteSize"))
        or entry["byteSize"] <= 0
    ):
        return None
    item = {url_key: url, "sha256": entry["sha256"], "byteSize": entry["byteSize"]}
    for pin in ("footerSha256", "etag"):
        if pin in entry:
            item[pin] = entry[pin]
    return item


def _endpoint_files_descriptor(node, live_urls):
    if node.get("sourceMode") == "live_external":
        return None
    if "members" in node:
        members = node["members"]
        if not isinstance(members, list) or not members:
            return None
        files = []
        for member in members:
            item = _file_pin_descriptor(member, "path", live_urls)
            if item is None:
                return None
            files.append(item)
        kind = "members"
    else:
        item = _file_pin_descriptor(node, "location", live_urls)
        if item is None:
            return None
        files = [item]
        kind = "location"
    return {
        "catalogId": node["catalogId"],
        "alias": node["alias"],
        "sourceMode": node.get("sourceMode"),
        "kind": kind,
        "hiveTypes": dict(sorted(node.get("hiveTypes", {}).items())),
        "files": files,
    }


def _canonical_side(nodes, side):
    node = nodes[side["node"]]
    when_clauses = (
        [{"field": test["field"], "equals": test["equals"]} for test in _clauses(side["when"])]
        if "when" in side
        else []
    )
    desc = {
        "catalogId": node["catalogId"],
        "alias": node["alias"],
        "fields": list(side["fields"]),
        "when": when_clauses,
    }
    if "select" in side:
        desc["select"] = list(side["select"])
    return desc


def _edge_descriptor(graph, edge, live_urls):
    nodes = graph["nodes"]
    src_desc = _endpoint_files_descriptor(nodes[edge["source"]["node"]], live_urls)
    tgt_desc = _endpoint_files_descriptor(nodes[edge["target"]["node"]], live_urls)
    if src_desc is None or tgt_desc is None:
        return None
    return {
        "id": edge["id"],
        "origin": edge["origin"],
        "nulls": edge["nulls"],
        **({"concept": edge["concept"]} if "concept" in edge else {}),
        "source": {**_canonical_side(nodes, edge["source"]), "dataset": src_desc},
        "target": {**_canonical_side(nodes, edge["target"]), "dataset": tgt_desc},
    }


def _link_fingerprint(graph, edge, live_urls):
    if edge.get("nulls") != "skip":
        return None
    desc = _edge_descriptor(graph, edge, live_urls)
    if desc is None:
        return None
    return sha256(_bytes({"checkVersion": CHECK_VERSION, **desc})).hexdigest()


def _example_fingerprint(graph, example, steps, live_urls):
    if not steps or not example:
        return None
    edges_by_id = {e["id"]: e for e in graph["edges"]}
    hop_payloads = []
    for hop in example["path"]:
        edge = edges_by_id[hop["id"]]
        if edge.get("nulls") == "reject":
            return None
        desc = _edge_descriptor(graph, edge, live_urls)
        if desc is None:
            return None
        hop_payloads.append({"direction": hop["direction"], **desc})
    payload = {
        "checkVersion": CHECK_VERSION,
        "start": example["start"],
        "end": example["end"],
        "hops": hop_payloads,
    }
    return sha256(_bytes(payload)).hexdigest()


def _valid_metric_fields(mapping, *, allow_zero_shared: bool):
    for key in ("sourceKeys", "targetKeys", "sharedKeys", "maxSourceRowsPerKey", "maxTargetRowsPerKey"):
        if not _is_strict_int(mapping[key]) or mapping[key] < 0:
            return False
    shared = mapping["sharedKeys"]
    if shared != 0 if allow_zero_shared else shared < 1:
        return False
    if mapping["sourceKeys"] < shared or mapping["targetKeys"] < shared:
        return False
    for key in ("sourceOverlap", "targetOverlap"):
        val = mapping[key]
        if not _is_number(val) or not (0.0 <= float(val) <= 1.0):
            return False
    return True


def _valid_overlap_stats(stats):
    return isinstance(stats, Mapping) and set(stats) == _LINK_STAT_KEYS and _valid_metric_fields(stats, allow_zero_shared=False)


def _valid_dropped_entry(entry, status, concept):
    if not isinstance(entry, Mapping) or entry.get("reason") != status or entry.get("concept") != concept:
        return False
    if status == "type_mismatch":
        return set(entry) == {"reason", "concept"}
    if status == "zero_overlap":
        return set(entry) == (_LINK_STAT_KEYS | {"reason", "concept"}) and _valid_metric_fields(entry, allow_zero_shared=True)
    return False


def _normalize_reused_metrics(mapping):
    out = dict(mapping)
    out["sourceOverlap"] = float(out["sourceOverlap"])
    out["targetOverlap"] = float(out["targetOverlap"])
    return out


def _reusable_prior_state(prior_checks, old_graph, prior_release_id, federation_id):
    if not isinstance(prior_checks, Mapping):
        return None
    if "records" in prior_checks:
        if prior_checks.get("checkVersion") != CHECK_VERSION:
            return None
        if federation_id is not None and prior_checks.get("federationId") != federation_id:
            return None
        if not _is_hex64(prior_checks.get("release")):
            return None
        if prior_checks.get("prior") is not None and not _is_hex64(prior_checks.get("prior")):
            return None
        prior_records = prior_checks.get("records")
    elif federation_id is None and "linkChecks" in prior_checks and "links" in prior_checks:
        prior_records = prior_checks
    else:
        return None
    if not isinstance(prior_records, Mapping) or prior_records.get("checkVersion") != CHECK_VERSION:
        return None
    prior_links = prior_records.get("links")
    prior_link_checks = prior_records.get("linkChecks")
    prior_dropped = prior_records.get("droppedDerived", {})
    if (
        not isinstance(prior_links, Mapping)
        or not isinstance(prior_link_checks, Mapping)
        or not isinstance(prior_dropped, Mapping)
    ):
        return None
    old_edges = {}
    old_fingerprints = {}
    if (
        isinstance(old_graph, Mapping)
        and "records" in prior_checks
        and prior_release_id is not None
        and prior_checks.get("release") == prior_release_id
    ):
        old_live_urls = _live_urls(old_graph)
        for edge in old_graph.get("edges", ()):
            old_edges[edge["id"]] = edge
            old_fp = _link_fingerprint(old_graph, edge, old_live_urls)
            if old_fp is not None:
                old_fingerprints[edge["id"]] = old_fp
    return {
        "records": prior_records,
        "links": prior_links,
        "linkChecks": prior_link_checks,
        "droppedDerived": prior_dropped,
        "oldEdges": old_edges,
        "oldFingerprints": old_fingerprints,
    }


def _reuse_link(iri, edge, fp, prior_state):
    if prior_state is None or fp is None:
        return None
    if iri in prior_state["oldEdges"] and prior_state["oldFingerprints"].get(iri) != fp:
        return None
    entry = prior_state["linkChecks"].get(iri)
    if not isinstance(entry, Mapping):
        return None
    if (
        entry.get("checkVersion") != CHECK_VERSION
        or entry.get("live") is not False
        or entry.get("origin") != edge["origin"]
        or entry.get("fingerprint") != fp
    ):
        return None
    status = entry.get("status")
    if status == "passed":
        stats = prior_state["links"].get(iri)
        if _valid_overlap_stats(stats):
            return "passed", _normalize_reused_metrics(stats)
        return None
    if edge["origin"] == "derived" and status in ("zero_overlap", "type_mismatch"):
        dropped = prior_state["droppedDerived"].get(iri)
        if _valid_dropped_entry(dropped, status, edge.get("concept")):
            return status, (_normalize_reused_metrics(dropped) if status == "zero_overlap" else dict(dropped))
    return None


def _node_urls(node):
    return {
        obj.get("path") or obj["location"]
        for obj in node.get("members", [node])
        if isinstance(obj, Mapping) and (obj.get("path") or obj.get("location"))
    }


def _side_touches(nodes, side, urls):
    return bool(_node_urls(nodes[side["node"]]) & urls)


def _check_edges_and_steps(graph, profile):
    nodes = graph["nodes"]
    edges = {e["id"]: e for e in graph["edges"]}

    def catalog(side):
        return nodes[side["node"]]["catalogId"]

    checks = {
        k: e
        for k, e in edges.items()
        if e["origin"] in ("federation", "derived") or catalog(e["source"]) != catalog(e["target"])
    }
    for iri, edge in checks.items():
        _require(edge["nulls"] == "skip", f"Unsupported cross-catalog null policy for {iri}")

    example = profile.get("example")
    steps = []
    for hop in example["path"] if example else []:
        edge = edges[hop["id"]]
        a, b = edge["source"], edge["target"]
        steps.append((a, b, edge["nulls"]) if hop["direction"] == "forward" else (b, a, edge["nulls"]))

    all_sides = [
        side
        for item in [*(e for e in checks.values()), *steps]
        for side in ((item["source"], item["target"]) if isinstance(item, Mapping) else item[:2])
    ]
    # Enforce parquetOrigins, missing digest/size, and cross-catalog pin consistency even when links are reused.
    _sources(graph, all_sides, profile)
    return checks, example, steps


def _run_probe_pass(
    graph,
    profile,
    files,
    *,
    to_probe,
    example,
    steps,
    need_example,
    links,
    dropped_derived,
    record_link,
    prior_duckdb=None,
):
    probe_sides = [
        side
        for side in (
            *(s for edge, _, _ in to_probe.values() for s in (edge["source"], edge["target"])),
            *(s for a, b, _ in (steps if need_example else ()) for s in (a, b)),
        )
    ]

    duckdb_mod = None
    try:
        import duckdb as duckdb_mod
    except ImportError as exc:
        if probe_sides or not isinstance(prior_duckdb, str):
            raise CodedError("EXEC-NATIVE-UNAVAILABLE", "Install DuckDB to check federation records") from exc

    duckdb_version = duckdb_mod.__version__ if duckdb_mod is not None else prior_duckdb

    if probe_sides:
        with TemporaryDirectory() as tmp:
            config = {"threads": 2, "memory_limit": "512MB", "autoload_known_extensions": False,
                      "autoinstall_known_extensions": False, "temp_directory": str(Path(tmp, "spill"))}
            tables, evidence = _tables(graph, probe_sides, profile, files, Path(tmp))
            try:
                with duckdb_mod.connect(config=config) as db:
                    counts = cache(lambda rows: _key_counts(db, rows))  # Many links share a table and key.
                    for iri, (edge, fp, is_live) in to_probe.items():
                        a, b, nulls, origin, concept = (
                            edge["source"],
                            edge["target"],
                            edge["nulls"],
                            edge["origin"],
                            edge.get("concept"),
                        )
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
                                record_link(iri, reused=False, origin=origin, status="type_mismatch", live=is_live, fp=fp)
                                continue
                            raise
                        if is_derived and overlap["sharedKeys"] == 0:
                            dropped_derived[iri] = {"reason": "zero_overlap", "concept": concept, **overlap}
                            record_link(iri, reused=False, origin=origin, status="zero_overlap", live=is_live, fp=fp)
                            continue
                        non_blank = varchar_indices if is_derived else ()
                        forward = _query(graph, [(a, b, nulls)], None, iri, tables=tables, non_blank_indices=non_blank)
                        row = db.execute(forward).fetchone()
                        if is_derived and not row:
                            dropped_derived[iri] = {"reason": "zero_overlap", "concept": concept, **overlap}
                            record_link(iri, reused=False, origin=origin, status="zero_overlap", live=is_live, fp=fp)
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
                        record_link(iri, reused=False, origin=origin, status="passed", live=is_live, fp=fp)
                    if steps and need_example:
                        reverse = [(b, a, nulls) for a, b, nulls in reversed(steps)]
                        for path, seed in ((steps, "start"), (reverse, "end")):
                            sql = _query(graph, path, example[seed], seed, tables=tables)
                            _require(db.execute(sql).fetchone(), f"No example records from {seed}")
            except duckdb_mod.Error as exc:
                raise CodedError("EXEC-NATIVE-UNAVAILABLE", f"DuckDB record check failed: {exc}") from exc
    else:
        evidence = {
            "integrity": INTEGRITY,
            "reads": {"files": 0, "repeatedFiles": 0, "keyColumnBytes": 0, "requests": 0, "bytesFetched": 0},
            "liveObservations": {},
            "pinnedObservations": {},
        }
    return duckdb_version, evidence


def probe_records(
    graph: dict[str, Any],
    profile: dict[str, Any],
    files: Any,
    *,
    prior_checks: dict[str, Any] | None = None,
    old_graph: dict[str, Any] | None = None,
    prior_release_id: str | None = None,
    federation_id: str | None = None,
) -> dict[str, Any]:
    """Check federation and cross-catalog edges, plus both independently seeded example directions."""
    checks, example, steps = _check_edges_and_steps(graph, profile)
    live_urls = _live_urls(graph)
    prior_state = _reusable_prior_state(prior_checks, old_graph, prior_release_id, federation_id)

    links, dropped_derived, link_checks = {}, {}, {}
    reused_links, probed_links = [], []

    def record_link(iri, *, reused, origin, status, live, fp):
        (reused_links if reused else probed_links).append(iri)
        link_checks[iri] = {
            "reused": reused,
            "origin": origin,
            "status": status,
            "checkVersion": CHECK_VERSION,
            "live": live,
            **({"fingerprint": fp} if fp is not None else {}),
        }

    to_probe = {}
    for iri, edge in checks.items():
        fp = _link_fingerprint(graph, edge, live_urls)
        is_live = fp is None
        reused = _reuse_link(iri, edge, fp, prior_state)
        if reused is not None:
            status, payload = reused
            if status == "passed":
                links[iri] = payload
            else:
                dropped_derived[iri] = payload
            record_link(iri, reused=True, origin=edge["origin"], status=status, live=False, fp=fp)
        else:
            to_probe[iri] = (edge, fp, is_live)

    example_fp = _example_fingerprint(graph, example, steps, live_urls) if steps else None
    need_example = bool(steps)
    example_reused = False
    if steps and example_fp is not None and prior_state is not None:
        prior_records = prior_state["records"]
        if (
            prior_records.get("exampleVerified") is True
            and prior_records.get("exampleHops") == len(steps)
            and prior_records.get("exampleFingerprint") == example_fp
        ):
            need_example = False
            example_reused = True

    prior_duckdb = prior_state["records"].get("duckdb") if prior_state else None
    duckdb_version, evidence = _run_probe_pass(
        graph,
        profile,
        files,
        to_probe=to_probe,
        example=example,
        steps=steps,
        need_example=need_example,
        links=links,
        dropped_derived=dropped_derived,
        record_link=record_link,
        prior_duckdb=prior_duckdb,
    )

    result = {
        "checkVersion": CHECK_VERSION,
        "duckdb": duckdb_version,
        "bidirectional": sorted(links),
        "links": links,
        "reusedLinks": sorted(reused_links),
        "probedLinks": sorted(probed_links),
        "reusedCount": len(reused_links),
        "probedCount": len(probed_links),
        "linkChecks": link_checks,
        "exampleHops": len(steps),
        **evidence,
    }
    if steps:
        result["exampleVerified"] = True
        result["exampleReused"] = example_reused
        if example_fp is not None:
            result["exampleFingerprint"] = example_fp
    if dropped_derived:
        result["droppedDerived"] = dropped_derived
    return result


def reprobe_live_urls(
    graph: dict[str, Any],
    profile: dict[str, Any],
    files: Any,
    previous_records: dict[str, Any],
    expected_new_etags: Mapping[str, str],
) -> dict[str, Any]:
    """Re-probe only the checks and example hops referencing rotated live URLs within one refresh."""
    _require(bool(expected_new_etags), "No changed live URLs supplied for retry")
    checks, example, steps = _check_edges_and_steps(graph, profile)
    nodes = graph["nodes"]
    changed_urls = set(expected_new_etags)
    live_urls = _live_urls(graph)

    affected_iris = {
        iri
        for iri, edge in checks.items()
        if _side_touches(nodes, edge["source"], changed_urls) or _side_touches(nodes, edge["target"], changed_urls)
    }
    example_affected = bool(steps) and any(
        _side_touches(nodes, a, changed_urls) or _side_touches(nodes, b, changed_urls)
        for a, b, _ in steps
    )
    _require(
        bool(affected_iris or example_affected),
        f"Changed live URLs are not referenced by any checked edge or example hop: {sorted(changed_urls)}",
    )

    links = {k: v for k, v in previous_records["links"].items() if k not in affected_iris}
    dropped_derived = {
        k: v for k, v in previous_records.get("droppedDerived", {}).items() if k not in affected_iris
    }
    link_checks = {k: v for k, v in previous_records["linkChecks"].items() if k not in affected_iris}
    reused_links = [k for k in previous_records["reusedLinks"] if k not in affected_iris]
    probed_links = [k for k in previous_records["probedLinks"] if k not in affected_iris]

    def record_link(iri, *, reused, origin, status, live, fp):
        (reused_links if reused else probed_links).append(iri)
        link_checks[iri] = {
            "reused": reused,
            "origin": origin,
            "status": status,
            "checkVersion": CHECK_VERSION,
            "live": live,
            **({"fingerprint": fp} if fp is not None else {}),
        }

    to_probe = {
        iri: (checks[iri], _link_fingerprint(graph, checks[iri], live_urls), _link_fingerprint(graph, checks[iri], live_urls) is None)
        for iri in sorted(affected_iris)
    }
    duckdb_version, evidence = _run_probe_pass(
        graph,
        profile,
        files,
        to_probe=to_probe,
        example=example,
        steps=steps,
        need_example=example_affected,
        links=links,
        dropped_derived=dropped_derived,
        record_link=record_link,
        prior_duckdb=previous_records.get("duckdb"),
    )

    prev_live = previous_records["liveObservations"]
    new_live = evidence["liveObservations"]
    for url, expected_etag in expected_new_etags.items():
        _require(url in new_live, f"Changed live URL was not re-probed: {url}")
        _require(new_live[url]["etag"] == expected_etag, f"Live file changed for {url}")
    for url, obs in new_live.items():
        if url not in changed_urls and url in prev_live:
            _require(obs["etag"] == prev_live[url]["etag"], f"Live file changed for {url}")

    prev_pinned = previous_records["pinnedObservations"]
    for url, obs in evidence["pinnedObservations"].items():
        if url in prev_pinned:
            _require(obs["etag"] == prev_pinned[url]["etag"], f"Pinned file changed for {url}")

    merged_reads = {
        key: previous_records["reads"].get(key, 0) + evidence["reads"].get(key, 0)
        for key in ("files", "repeatedFiles", "keyColumnBytes", "requests", "bytesFetched")
    }
    result = {
        "checkVersion": CHECK_VERSION,
        "duckdb": duckdb_version,
        "bidirectional": sorted(links),
        "links": links,
        "reusedLinks": sorted(reused_links),
        "probedLinks": sorted(probed_links),
        "reusedCount": len(reused_links),
        "probedCount": len(probed_links),
        "linkChecks": link_checks,
        "exampleHops": len(steps),
        "integrity": INTEGRITY,
        "reads": merged_reads,
        "liveObservations": {**prev_live, **new_live},
        "pinnedObservations": {**prev_pinned, **evidence["pinnedObservations"]},
        "liveRetries": previous_records.get("liveRetries", 0) + 1,
        "retriedLiveUrls": sorted(changed_urls),
    }
    if steps:
        result["exampleVerified"] = True
        result["exampleReused"] = False if example_affected else previous_records.get("exampleReused", False)
        if not example_affected and "exampleFingerprint" in previous_records:
            result["exampleFingerprint"] = previous_records["exampleFingerprint"]
    if dropped_derived:
        result["droppedDerived"] = dropped_derived
    return result
