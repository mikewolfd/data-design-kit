"""On-demand, versioned Parquet views over selected public federation members.

Indexing is explicit data access, separate from offline federation discovery.
Adapters own row semantics. This module owns snapshots, ordering, cache and paging.
"""

from __future__ import annotations
from collections import Counter
from collections.abc import Container
from copy import deepcopy
import fcntl
import hashlib
from itertools import islice
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from typing import Any
import urllib.request

from .catalog_access import _HttpRangeParquetFile
from .catalog_query import disclosed_dataset_columns, disclosed_dataset_field_paths
from .documents import json_dumps, parse_json
from .federation import _bytes, _catalog_index, _require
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


def source_files(node: dict[str, Any], catalog: dict[str, Any], fields: Container[str]) -> dict[str, Any]:
    """Keep catalog member order. A partition inventory digest never identifies a data file."""
    src = {k: node[k] for k in ("catalogSha256", "binding")}
    if "members" in node:
        rep = next(r for r in catalog["representations"] if r["id"] == node["binding"]["representationId"])
        members = []
        for entry, declared in zip(node["members"], rep["members"], strict=True):
            _require(entry["path"] == declared["path"], "Inconsistent partition order")
            values = {k: v for k, v in declared.get("partitionValues", {}).items() if k in fields}
            members.append(dict(location=entry["path"], partitionValues=values,
                                **{k: entry[k] for k in ("sha256", "byteSize") if k in entry}))
        src["members"] = members
    else:
        src.update({k: node[k] for k in ("location", "sha256", "byteSize") if k in node})
    for part in src.get("members", [src]):
        if node.get("sourceMode") != "live_external":
            _require(isinstance(part.get("sha256"), str) and re.fullmatch("[a-f0-9]{64}", part["sha256"]),
                     "Missing immutable file digest")
    return src


def _sources(profile, peers, adapter):
    """Check each field used by a custom view, including its nested paths."""
    _require(set(adapter.inputs) <= peers.keys(), "Missing peer catalog for indexed view")
    catalogs, _, tables = _catalog_index(profile["catalogs"], {k: peers[k] for k in adapter.inputs})
    result = {}
    for name, required in adapter.inputs.items():
        catalog = catalogs[name]
        datasets = {d["alias"]: d for d in catalog["datasets"]}
        for alias, fields in required.items():
            _require((name, alias) in tables, f"Missing public table {name}/{alias}")
            node, _ = tables[name, alias]
            dataset = datasets[alias]
            columns = disclosed_dataset_columns(catalog, dataset)
            paths = disclosed_dataset_field_paths(catalog, dataset)
            for field in fields:
                if isinstance(field, tuple):
                    root, child = field
                    allowed = [{"field": root}, {"each": True}, {"field": child}] in paths
                else:
                    allowed = field in columns
                _require(allowed, f"Undisclosed field {name}/{alias}/{field}")
            result[f"{name}/{alias}"] = source_files(node, catalog, fields)
    return result


class PublicFiles:
    """Only reads public URLs from the supplied locked catalogs. Refuse redirects."""

    def head(self, url: str) -> Any:
        return _no_redirect_http_head(url, user_agent=_AGENT)

    def open(self, source: dict[str, Any]) -> Any:
        headers = {"User-Agent": _AGENT, "Accept-Encoding": "identity"}
        if "etag" in source:
            headers["If-Match"] = source["etag"]
        request = urllib.request.Request(source["location"], headers=headers)
        return urllib.request.build_opener(_NoRedirectHttpHandler()).open(request, timeout=30)

    def ranges(self, source: dict[str, Any], **limits: Any) -> _HttpRangeParquetFile:
        """Read parts of one file. Every range must carry the same strong ETag, and the pinned one if there is one."""
        return _HttpRangeParquetFile(source["location"], expected_byte_size=source.get("byteSize"),
                                     expected_sha256=source.get("sha256"), expected_etag=source.get("etag"),
                                     user_agent=_AGENT, timeout=30, **limits)


def _pin(sources, files, max_bytes):
    def pin(src):
        if "members" in src:
            return dict(src, members=[pin(part) for part in src["members"]])
        if "sha256" in src:
            _require(src.get("byteSize", 0) <= max_bytes, "Index source exceeds the per-file limit")
            return src
        head = files.head(src["location"])
        tag, size = head.get("etag"), head.get("size")
        _require(isinstance(tag, str) and re.fullmatch(r'"[!#-\x7e]+"', tag)
                 and type(size) is int and 0 < size <= max_bytes, "Missing strong file version or invalid size")
        return dict(src, etag=tag, byteSize=size)

    return {key: pin(src) for key, src in sources.items()}


def _capture(files, source, target, max_bytes=_MAX_SOURCE):
    digest = hashlib.sha256()
    with files.open(source) as response, target.open("xb") as out:
        _require(response.status == 200, "Expected a complete Parquet response")
        if "etag" in source:
            _require(response.headers.get("ETag") == source["etag"], "Live Parquet version changed")
        while block := response.read(1 << 20):
            _require(out.tell() + len(block) <= max_bytes, "Index source exceeded the file size limit")
            out.write(block)
            digest.update(block)
        if "byteSize" in source:
            _require(out.tell() == source["byteSize"], "Incomplete Parquet response")
        if "sha256" in source:
            _require(digest.hexdigest() == source["sha256"], "Selected Parquet digest mismatch")
    return digest.hexdigest()


def _parts(files, src, scratch, digests, key, max_bytes):
    """Release each local input before fetching the next one."""
    hashes = []
    path = scratch / "member.parquet"
    for ordinal, part in enumerate(src.get("members", [src])):
        hashes.append(_capture(files, part, path, max_bytes))
        try:
            yield ordinal, path, part.get("partitionValues", {})
        finally:
            path.unlink(missing_ok=True)
    digests[key] = hashes if "members" in src else hashes[0]


def _write(path, adapter, files, scratch):
    import pyarrow as pa
    import pyarrow.parquet as pq

    ranges, counts = {}, Counter()
    sparse = getattr(adapter, "sparse", False)
    ends = []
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
                if not sparse:
                    ranges.setdefault(key, [total, 0])[1] += 1
                total += 1
                previous = key
            if sparse:
                ends.append(previous)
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
                rows=total, ranges=ranges, counts=dict(counts),
                **({"ends": ends, "group": _GROUP} if sparse else {}))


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


def prepare_index(
    profile: dict[str, Any],
    peers: dict[str, Any],
    adapter: Any,
    output: Path | str,
    *,
    files: PublicFiles | None = None,
    max_bytes: int = _MAX_SOURCE,
) -> tuple[dict[str, Any], bool]:
    """Return (manifest, rebuilt). Resolve a hit before opening any source body."""
    files = files or PublicFiles()
    sources = adapter.sources if hasattr(adapter, "sources") else _sources(profile, peers, adapter)
    _require(type(max_bytes) is int and max_bytes > 0, "Expected a positive per-file limit")
    join = getattr(adapter, "join", None)
    folder = Path(output)
    folder.mkdir(exist_ok=True, parents=True)
    fd = os.open(folder, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        previous = _manifest(folder)
        pinned = _pin(sources, files, max_bytes)
        if previous:
            index = previous["index"]
            _require(index["view"] == adapter.name, "Output belongs to another indexed view")
            target = folder / (index["sha256"] + ".parquet")
            if (index["recipe"] == adapter.recipe and index["sources"] == pinned
                    and index.get("join") == join and _has_blocks(index) and target.exists()):
                _footer_ok(target, index)
                return previous, False
        with TemporaryDirectory(dir=folder, prefix=".ddk-index-") as stage:
            work = Path(stage)
            digests = {}
            inputs = {k: _parts(files, src, work, digests, k, max_bytes) for k, src in pinned.items()}
            candidate = work / "index.parquet"
            index = _write(candidate, adapter, inputs, work)
            _require(digests.keys() == pinned.keys(), "Incomplete input scan")
            index.update(view=adapter.name, recipe=adapter.recipe, sources=pinned, digests=digests)
            if join:
                index["join"] = deepcopy(join)
            doc = dict(schema_version=_FORMAT, version=_sha(_bytes(index)), index=index)
            _require(len(json_dumps(doc).encode()) + 1 <= _MAX_DIRECTORY, "Index directory exceeds the manifest budget")
            _require(_pin(sources, files, max_bytes) == pinned, "Source changed while building the index")
            target = folder / (index["sha256"] + ".parquet")
            os.replace(candidate, target)
            write_json_atomic(folder / "current.json", doc)
            return doc, True
    finally:
        os.close(fd)


def read_index(
    output: Path | str,
    doc: dict[str, Any],
    key: str,
    *,
    offset: int = 0,
    limit: int = 10,
    version: str | None = None,
) -> dict[str, Any]:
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
