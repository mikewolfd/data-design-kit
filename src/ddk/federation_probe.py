"""Run the federation's joins against only approved public Parquet files."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from .federation import _https, _parquet, _query, _require
from .indexed_view import _capture, _pin
from .publication import _safe_rel_path


def _origin(url):
    return urlsplit(_https(url)).netloc


def _tables(graph, indices, profile, files, root):
    allowed = {_origin(v["current"]) for v in profile["catalogs"].values()}
    allowed.update(_origin(url) for url in profile.get("parquetOrigins", []))
    sources = {}
    for i in indices:
        node = graph["nodes"][i]
        for obj in node.get("members", [node]):
            url = obj.get("path") or obj["location"]
            _require(_origin(url) in allowed, f"Unregistered Parquet origin for {url}")
            source = {"location": url, **{k: obj[k] for k in ("byteSize", "sha256") if k in obj}}
            _require("sha256" in source or node.get("sourceMode") == "live_external", f"Missing file digest for {url}")
            _require(sources.setdefault(url, source) == source, f"Inconsistent file pins for {url}")
    _require(len(sources) <= 4096, "Too many record probe files")
    pinned = _pin(sources, files, 128 << 20)
    _require(sum(s.get("byteSize", 128 << 20) for s in pinned.values()) <= 2 << 30,
             "Record probes exceeded their byte budget")
    # Keep the Hive partition directories while isolating every file.
    paths = {url: root / str(i) / _safe_rel_path(urlsplit(url).path[1:]) for i, url in enumerate(pinned)}

    def capture(url):
        path = paths[url]
        path.parent.mkdir(parents=True, exist_ok=True)
        return _capture(files, pinned[url], path, 128 << 20)

    with ThreadPoolExecutor(max_workers=4) as pool:
        live = {url: {"etag": pinned[url]["etag"], "sha256": digest}
                for url, digest in zip(pinned, pool.map(capture, pinned)) if "etag" in pinned[url]}

    def local(url):
        return str(paths[url])
    return {i: _parquet(graph["nodes"][i], local) for i in indices}, live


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

    checks = {k: (e["source"], e["target"], e["nulls"]) for k, e in edges.items()
              if e["origin"] == "federation" or catalog(e["source"]) != catalog(e["target"])}
    example = profile.get("example")
    steps = []
    for hop in example["path"] if example else []:
        edge = edges[hop["id"]]
        a, b = edge["source"], edge["target"]
        steps.append((a, b, edge["nulls"]) if hop["direction"] == "forward" else (b, a, edge["nulls"]))
    indices = sorted({side["node"] for a, b, _ in [*checks.values(), *steps] for side in (a, b)})
    config = {"threads": 2, "memory_limit": "512MB", "autoload_known_extensions": False,
              "autoinstall_known_extensions": False}
    with TemporaryDirectory() as tmp, duckdb.connect(config=config) as db:
        tables, live = _tables(graph, indices, profile, files, Path(tmp))
        try:
            for iri, (a, b, nulls) in checks.items():
                _require(nulls == "skip", f"Unsupported cross-catalog null policy for {iri}")
                forward = _query(graph, [(a, b, nulls)], None, iri, tables=tables)
                row = db.execute(forward).fetchone()
                _require(row, f"No matching records for {iri}")
                # Each result starts with the label, then alternating source and target keys.
                back = _query(graph, [(b, a, nulls)], None, iri, tables=tables, bind_key=True)
                returned = db.execute(back, row[2::2]).fetchone()
                _require(returned and returned[2::2] == row[1::2], f"No return path for {iri}")
            if steps:
                reverse = [(b, a, nulls) for a, b, nulls in reversed(steps)]
                for path, seed in ((steps, "start"), (reverse, "end")):
                    sql = _query(graph, path, example[seed], seed, tables=tables)
                    _require(db.execute(sql).fetchone(), f"No example records from {seed}")
        except duckdb.Error as exc:
            raise ValueError(f"DuckDB record check failed: {exc}") from exc
    return {"duckdb": duckdb.__version__, "bidirectional": sorted(checks),
            "exampleHops": len(steps), "liveObservations": live}
