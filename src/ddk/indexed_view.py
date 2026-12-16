"""On-demand, versioned Parquet views over selected public federation members.

Indexing is explicit data access, separate from offline federation discovery.
Adapters own row semantics. This module owns snapshots, ordering, cache and paging.
"""
from collections import Counter
import fcntl
import hashlib
from itertools import islice
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import urllib.request

from .catalog_delivery import load_catalog_artifacts
from .catalog_query import disclosed_dataset_columns, disclosed_dataset_field_paths
from .documents import json_dumps, parse_json
from .federation import _bytes, _datasets, _release, _require
from .locks import write_json_atomic
from .publication import _NoRedirectHttpHandler, _no_redirect_http_head

_FORMAT = "ddk-range-index-v1"
_GROUP = 4096
_BLOCK = 65536
_MAX_DIRECTORY = 4 << 20
_MAX_SOURCE = 256 << 20
_AGENT = "data-design-kit/indexed-view"


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _sources(profile, peers, adapter):
    """Select one file per table using the public federation locks and grants."""
    result = {}
    _require(isinstance(profile, dict) and isinstance(profile.get("catalogs"), dict), "Expected a federation profile")
    for name, required in adapter.inputs.items():
        _require(name in peers and isinstance(profile["catalogs"].get(name), dict),
                 f"Missing peer catalog or profile member for {name}")
        spec = profile["catalogs"][name]
        _require(set(spec) >= {"lockSha256", "id", "title"} and isinstance(spec["lockSha256"], str)
                 and re.fullmatch("[a-f0-9]{64}", spec["lockSha256"]), "Expected a pinned public catalog")
        parts = load_catalog_artifacts(peers[name], expected_lock_sha256=spec["lockSha256"], audience="public")
        catalog = parts.catalog
        _require(catalog["id"] == spec["id"], f"Catalog identity mismatch for {name}")
        member = {"catalogSha256": _sha(parts.artifacts["catalog.ddk.json"]), "title": spec["title"]}
        datasets = {d["alias"]: d for d in catalog["datasets"]}
        for node, _ in _datasets(name, member, catalog, _release(catalog)):
            alias = node["alias"]
            if alias not in required:
                continue
            _require("location" in node and not node.get("members"),
                     f"Indexed reads require a single Parquet file for {name}/{alias}")
            dataset = datasets[alias]
            columns = disclosed_dataset_columns(catalog, dataset)
            paths = disclosed_dataset_field_paths(catalog, dataset)
            for field in required[alias]:
                if isinstance(field, tuple):
                    root, child = field
                    allowed = [{"field": root}, {"each": True}, {"field": child}] in paths
                else:
                    allowed = field in columns
                _require(allowed, f"Undisclosed field {name}/{alias}/{field}")
            key = f"{name}/{alias}"
            _require(key not in result, f"Ambiguous source {key}")
            result[key] = {k: node[k] for k in ("catalogSha256", "binding", "location")}
            if "sha256" in node:
                _require(re.fullmatch("[a-f0-9]{64}", node["sha256"]), "Invalid immutable digest")
                result[key]["sha256"] = node["sha256"]
            else:
                _require(node.get("sourceMode") == "live_external", "Unversioned index source")
    _require(set(result) == {f"{n}/{a}" for n, tables in adapter.inputs.items() for a in tables},
             "Missing, withheld or ambiguous table in selected federation releases")
    return result


class PublicFiles:
    """Only reads public URLs from the supplied locked catalogs. Refuse redirects."""

    def head(self, url):
        return _no_redirect_http_head(url, user_agent=_AGENT)

    def open(self, source):
        headers = {"User-Agent": _AGENT, "Accept-Encoding": "identity"}
        if "etag" in source:
            headers["If-Match"] = source["etag"]
        request = urllib.request.Request(source["location"], headers=headers)
        return urllib.request.build_opener(_NoRedirectHttpHandler()).open(request, timeout=30)


def _pin(sources, files):
    pinned = {}
    for key, src in sources.items():
        if "sha256" in src:
            pinned[key] = src
            continue
        head = files.head(src["location"])
        tag, size = head["etag"], head["size"]
        _require(isinstance(tag, str) and re.fullmatch(r'"[!#-\x7e]+"', tag)
                 and 0 < size <= _MAX_SOURCE, f"Missing strong file version or invalid size for {key}")
        pinned[key] = dict(src, etag=tag, byteSize=size)
    return pinned


def _capture(files, source, target):
    digest = hashlib.sha256()
    with files.open(source) as response, target.open("xb") as out:
        _require(response.status == 200, "Expected a complete Parquet response")
        if "etag" in source:
            _require(response.headers.get("ETag") == source["etag"], "Live Parquet version changed")
        while block := response.read(1 << 20):
            _require(out.tell() + len(block) <= _MAX_SOURCE, "Index source exceeded the file size limit")
            out.write(block)
            digest.update(block)
        if "etag" in source:
            _require(out.tell() == source["byteSize"], "Incomplete live Parquet response")
        else:
            _require(digest.hexdigest() == source["sha256"], "Selected Parquet digest mismatch")
    return digest.hexdigest()


def _write(path, adapter, files, scratch):
    import pyarrow as pa
    import pyarrow.parquet as pq

    ranges, counts = {}, Counter()
    rows = iter(adapter.rows(files, scratch, counts))
    total = 0
    previous = None
    with pq.ParquetWriter(path, adapter.schema, compression="zstd", write_page_index=True,
                          write_page_checksum=True, data_page_size=16384, write_batch_size=512) as writer:
        while batch := list(islice(rows, _GROUP)):
            for row in batch:
                key = row[0]
                _require(isinstance(key, str) and key and (previous is None or previous <= key),
                         "Index keys must be ordered, nonempty strings")
                ranges.setdefault(key, [total, 0])[1] += 1
                total += 1
                previous = key
            table = pa.Table.from_arrays(list(zip(*batch)), schema=adapter.schema)
            writer.write_table(table, row_group_size=_GROUP)
    _require(pq.read_metadata(path).num_rows == total, "Incomplete index write")
    with path.open("rb") as stream:
        digest = hashlib.sha256()
        blocks = []
        while chunk := stream.read(_BLOCK):
            digest.update(chunk)
            blocks.append(_sha(chunk))
        stream.seek(-8, 2)
        size = int.from_bytes(stream.read(4), "little")
        stream.seek(-8-size, 2)
        footer = _sha(stream.read(size))
    return dict(sha256=digest.hexdigest(), blocks=blocks, byteSize=path.stat().st_size, footerSha256=footer,
                rows=total, ranges=ranges, counts=dict(counts))


def _manifest(folder):
    path = folder / "current.json"
    if not path.exists():
        return None
    _require(path.stat().st_size <= _MAX_DIRECTORY, "Oversize index manifest")
    doc = parse_json(path.read_bytes())
    _validate(doc)
    return doc


def _validate(doc):
    _require(isinstance(doc, dict) and doc.get("schema_version") == _FORMAT
             and doc.get("version") == _sha(_bytes(doc.get("index")))
             and isinstance(doc.get("index"), dict)
             and isinstance(doc["index"].get("sha256"), str)
             and re.fullmatch("[a-f0-9]{64}", doc["index"]["sha256"]), "Invalid index manifest")


def _has_blocks(index):
    blocks = index.get("blocks")
    return (isinstance(blocks, list) and len(blocks) == (index["byteSize"] + _BLOCK - 1) // _BLOCK
            and all(isinstance(b, str) and re.fullmatch("[a-f0-9]{64}", b) for b in blocks))


def _footer_ok(path, index):
    _require(path.stat().st_size == index["byteSize"], "Index size changed")
    with path.open("rb") as stream:
        stream.seek(-8, 2)
        size = int.from_bytes(stream.read(4), "little")
        _require(stream.read(4) == b"PAR1", "Invalid Parquet trailer")
        _require(0 < size <= min(index["byteSize"] - 8, _MAX_DIRECTORY), "Invalid index footer size")
        stream.seek(-8-size, 2)
        _require(_sha(stream.read(size)) == index["footerSha256"], "Index footer mismatch")


def prepare_index(profile, peers, adapter, output, *, files=None):
    """Return (manifest, rebuilt). Resolve a hit before opening any source body."""
    files = files or PublicFiles()
    sources = _sources(profile, peers, adapter)
    folder = Path(output)
    folder.mkdir(exist_ok=True, parents=True)
    fd = os.open(folder, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        previous = _manifest(folder)
        pinned = _pin(sources, files)
        if previous:
            index = previous["index"]
            _require(index["view"] == adapter.name, "Output belongs to another indexed view")
            target = folder / (index["sha256"] + ".parquet")
            if (index["recipe"] == adapter.recipe and index["sources"] == pinned
                    and _has_blocks(index) and target.exists()):
                _footer_ok(target, index)
                return previous, False
        with TemporaryDirectory(dir=folder, prefix=".ddk-index-") as stage:
            work = Path(stage)
            inputs = {key: work / f"{i}.parquet" for i, key in enumerate(pinned)}
            digests = {k: _capture(files, src, inputs[k]) for k, src in pinned.items()}
            candidate = work / "index.parquet"
            index = _write(candidate, adapter, inputs, work)
            index.update(view=adapter.name, recipe=adapter.recipe, sources=pinned, digests=digests)
            doc = dict(schema_version=_FORMAT, version=_sha(_bytes(index)), index=index)
            _require(len(json_dumps(doc)) + 1 <= _MAX_DIRECTORY, "Index directory exceeds the manifest budget")
            _require(_pin(sources, files) == pinned, "Source changed while building the index")
            target = folder / (index["sha256"] + ".parquet")
            os.replace(candidate, target)
            write_json_atomic(folder / "current.json", doc)
            return doc, True
    finally:
        os.close(fd)


def read_index(output, doc, key, *, offset=0, limit=10, version=None):
    """Read the intersecting row groups only. A page cannot enter the next key."""
    import pyarrow.parquet as pq

    _validate(doc)
    _require(isinstance(key, str) and key and type(limit) is int and 1 <= limit <= 100
             and type(offset) is int and offset >= 0, "Invalid index page")
    _require((offset == 0 and version is None) or version == doc["version"], "Index changed. Restart at page one.")
    index = doc["index"]
    start, count = index["ranges"].get(key, (0, 0))
    _require(offset < count or offset == 0, "Offset is outside this key")
    begin, stop = start + offset, start + min(offset + limit, count)
    rows = []
    if begin < stop:
        path = Path(output) / (index["sha256"] + ".parquet")
        _footer_ok(path, index)
        with pq.ParquetFile(path, page_checksum_verification=True) as reader:
            first, last = begin // _GROUP, (stop - 1) // _GROUP
            table = reader.read_row_groups(list(range(first, last + 1))).slice(begin % _GROUP, stop - begin)
            _require(table.num_rows == stop - begin and all(k == key for k in table.column(0).to_pylist()),
                     "Invalid index range")
            rows = table.to_pylist()
    return dict(version=doc["version"], key=key, total=count, rows=rows,
                nextOffset=stop-start if stop < start + count else None)
