"""The indexes behind a site's row search: a catalog's chosen tables, each packed by the search engine you supply.

Each row becomes one short document. Every table has its own index, so a large table can't crowd out the rows of a
small one, and a new release rebuilds only the tables that changed.
`viewer/search-server/rows.ts` reads these documents and must split words the same way.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import replace
from decimal import Decimal
import datetime
import html
from html.parser import HTMLParser
from importlib import import_module
from pathlib import Path
import re
import struct
from tempfile import TemporaryDirectory
from typing import Any
import unicodedata

from .documents import CodedError, DocumentError, ResourceLimit, json_dumps, parse_json
from .federation import _bytes, _catalog_index
from .federation_offers import (
    _public_list_columns,
    resolve_exact_key_index,
    resolve_graph_index,
    resolve_row_search,
    searched_columns,
)
from .graph_index import (
    _accepts_kwarg,
    _edge_spec_lookup_map,
    _verify_block_shards_with_fsgx,
    detect_conduit_node_indices,
    edge_state_columns,
    graph_row_columns,
    iter_graph_streams,
    link_definition,
    links_left_out,
    resolve_graph_specs,
    verify_packer_return,
)
from .index_policy import (
    DEFAULT_EDGE_CAP,
    DEFAULT_MAX_BLOCK_SHARD_BYTES,
    IndexRoutingPolicy,
    MAX_BLOCK_SHARDED_EDGE_CAP,
    MIN_BLOCK_SHARD_BYTES,
    RowKeyCodec,
    SearchDescriptorResolver,
    _dataset_alias_map,
    representation_row_counts,
    resolve_catalog_planes,
)
from .index_ports import (
    EXACT_KEY_PACKER_RETURN_KEYS,
    EXACT_KEY_SHARD_HASH,
    EXACT_KEY_SHARD_HASHES,
    ExactKeyPackerPort,
    ExactKeyRecord,
    ExactKeyTableSpec,
    GRAPH_PACKER_RETURN_KEYS,
    GraphIndexPackerPort,
    LookupIndexSpec,
    MAX_ROW_SEARCH_TABLES_PER_QUERY,
    SEARCH_PACKER_RETURN_KEYS,
    SearchIndexPackerPort,
    SearchRowRecord,
    SearchTableSpec,
    V2_MANIFEST_SCHEMA,
    canonical_encode_key,
    exact_key_shard_id,
)
from .indexed_view import PublicFiles, _capture, _parts, _pin, _sha, source_files
from .locks import write_json_atomic

FORMAT = "ddk-row-search-v1"
_LONGEST = 8_000
_SAFE_INTEGER = 2**53 - 1
_WORD = re.compile(r"[^\W_]+")
_RFC4122_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_HTML_KNOWN_TAGS = frozenset({
    "p", "br", "div", "span", "a", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
    "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "em", "strong", "b", "i", "u",
    "s", "sup", "sub", "small", "blockquote", "pre", "code", "hr", "section", "article",
    "header", "footer", "nav", "aside", "main", "figure", "figcaption", "dl", "dt", "dd",
    "img", "font", "center", "label", "button", "script", "style",
})
_HTML_SKIP_TAGS = frozenset({"script", "style"})

Pack = Callable[[list[str], Path], None]


def _require(condition: object, message: str, code: str = "CATALOG-ROW-SEARCH") -> None:
    if not condition:
        raise CodedError(code, message)


def _fold(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", text) if not unicodedata.combining(c)).lower()


def other_spellings(text: str) -> str:
    """Spellings a reader may type that differ from the text: no accents, and codes such as 106-hr-3244 in one piece."""
    found = {}
    for token in text.split():
        if _RFC4122_UUID_RE.fullmatch(token.strip(".,;:()[]{}\"'")):
            continue
        plain = _WORD.findall(_fold(token))
        if not token.isascii():
            found.update(dict.fromkeys(plain))
        if len(plain) < 2:
            continue
        prefix = plain[0]
        for part in plain[1:]:
            prefix += part
            if len(prefix) > 64:
                break
            if any(c.isdigit() for c in prefix):
                found[prefix] = None
    return " ".join(found)


def _scalar_text(value: Any) -> str:
    _require(value is None or type(value) in (str, int, float, Decimal) or isinstance(value, datetime.date),
             "Row search reads text, numbers and dates. Choose other columns")
    return "" if value is None else " ".join(str(value).split())


def _values(value: Any) -> Iterator[str]:
    is_list = isinstance(value, list)
    for item in value if is_list else (value,):
        if item is None:
            continue
        if is_list:
            _require(type(item) in (str, int, float), "Row search needs flat lists of text or numbers")
        if text := _scalar_text(item):
            yield text


def _text(value: Any) -> str:
    return " ".join(_values(value)) if isinstance(value, list) else _scalar_text(value)


class _HtmlStripper(HTMLParser):
    """Single-pass linear HTML stripper that ignores unknown tags and drops script/style/comment bodies."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip_tag: str | None = None
        self.stripped = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        low = tag.lower()
        if self.skip_tag is not None:
            return
        if low in _HTML_KNOWN_TAGS:
            self.stripped = True
            self.parts.append(" ")
            if low in _HTML_SKIP_TAGS:
                self.skip_tag = low
        else:
            self.parts.append(self.get_starttag_text() or "")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        low = tag.lower()
        if self.skip_tag is not None:
            return
        if low in _HTML_KNOWN_TAGS:
            self.stripped = True
            self.parts.append(" ")
        else:
            self.parts.append(self.get_starttag_text() or "")

    def handle_endtag(self, tag: str) -> None:
        low = tag.lower()
        if self.skip_tag is not None:
            if low == self.skip_tag:
                self.skip_tag = None
            return
        if low in _HTML_KNOWN_TAGS:
            self.stripped = True
            self.parts.append(" ")
        else:
            self.parts.append(f"</{tag}>")

    def handle_data(self, data: str) -> None:
        if self.skip_tag is None:
            self.parts.append(data)

    def handle_comment(self, data: str) -> None:
        self.stripped = True
        if self.skip_tag is None:
            self.parts.append(" ")

    def handle_decl(self, decl: str) -> None:
        if self.skip_tag is None:
            self.parts.append(f"<!{decl}>")

    def unknown_decl(self, data: str) -> None:
        if self.skip_tag is None:
            self.parts.append(f"<![{data}]>")

    def handle_pi(self, data: str) -> None:
        if self.skip_tag is None:
            self.parts.append(f"<?{data}>")


def _strip_html(text: str) -> str:
    """Strip HTML tags/comments via a single-pass parser when markup is present, leaving math/text intact."""
    if not text or ("<" not in text and "&lt;" not in text.lower()):
        return text
    candidate = html.unescape(text) if "&" in text else text
    parser = _HtmlStripper()
    parser.feed(candidate)
    tail = parser.rawdata
    if tail:
        if tail.startswith("<!--"):
            parser.stripped = True
        elif parser.skip_tag is None:
            parser.parts.append(tail)
    return " ".join("".join(parser.parts).split()) if parser.stripped else text


def _fallback_title(keys: Sequence[str | int], identifiers: Sequence[str]) -> str:
    """Choose the first non-empty, non-sentinel identifier or key when a row's title column is empty/NULL."""
    for candidate in (*identifiers, *(_scalar_text(k) for k in keys)):
        if candidate and candidate != "NULL":
            return candidate
    parts = [text for k in keys if (text := _scalar_text(k)) and text != "NULL"]
    return ":".join(parts)


def _search_content(
    row: Mapping[str, Any], keys: Iterable[str | int], title_column: str, text_columns: Iterable[str],
    identifier_columns: Iterable[str],
) -> tuple[str, str, str, tuple[str, ...], bool]:
    keys_tuple = tuple(keys)
    identifiers = tuple(dict.fromkeys(item for col in identifier_columns for item in _values(row[col])))
    title = _strip_html(_scalar_text(row[title_column]))
    if not title or title == "NULL":
        title = _fallback_title(keys_tuple, identifiers)
    body = " · ".join(filter(None, (_strip_html(_text(row[name])) for name in text_columns)))
    long = len(title) + len(body) > _LONGEST
    title = title[:_LONGEST]
    body = body[:_LONGEST - len(title)]
    variants = other_spellings(" ".join([*map(str, keys_tuple), title, body, *identifiers]))
    spellings = " ".join(filter(None, [variants, *identifiers]))
    return title, body, spellings, identifiers, long


def _key(value: Any) -> str | int:
    if isinstance(value, datetime.date) and not isinstance(value, datetime.datetime):
        return value.isoformat()
    _require(isinstance(value, str) or type(value) is int and abs(value) <= _SAFE_INTEGER,
             "Row search needs keys that are text, dates or whole numbers. Leave out this table")
    return value


def _document(row: Mapping[str, Any], table: Mapping[str, Any], key: list[str]) -> tuple[str, bool]:
    keys = [_key(row[name]) for name in key]
    title, body, spellings, identifiers, long = _search_content(
        row, keys, table["title"], table["text"], table.get("identifiers", ()),
    )
    more = [_scalar_text(row[table[name]]) if name in table else "" for name in ("date", "link")]
    doc = [keys, title, body, *more, spellings]
    if identifiers:
        doc.append(list(identifiers))
    return json_dumps(doc), long


def _key_columns(catalog: Mapping[str, Any], dataset: str, public: Mapping[str, Any]) -> list[str]:
    for identity in catalog["identities"]:
        if (identity["dataset"], identity.get("kind"), identity.get("scope")) == (dataset, "key", "dataset_version"):
            fields = identity["fields"]
            if all(len(f["path"]) == 1 and not f.get("virtual") and f["path"][0].get("field") in public for f in fields):
                return [f["path"][0]["field"] for f in fields]
    raise CodedError("CATALOG-ROW-SEARCH", f"{dataset} has no public key, so a found row could not be opened. "
                     "Declare its key in the catalog or leave the table out")


def _rows(path: Path, columns: list[str], fixed: Mapping[str, Any]) -> Iterator[dict[str, Any]]:
    import pyarrow.parquet as pq

    with pq.ParquetFile(path) as file:
        present = [c for c in columns if c in file.schema_arrow.names]
        _require(set(columns) <= {*present, *fixed}, "A file lacks a column the catalog declares")
        for batch in file.iter_batches(batch_size=8192, columns=present):
            for row in batch.to_pylist():
                yield {**fixed, **row}


def load_engine(name: str) -> Pack:
    """The `pack(documents, folder)` of a module you supply. It writes an index that your search server can read."""
    try:
        pack = getattr(import_module(name), "pack", None)
    except ImportError as exc:
        raise CodedError("DDK-ROW-SEARCH-ENGINE", f"The search engine {name} could not be loaded: {exc}. "
                         "Put its folder on PYTHONPATH and install what it needs") from exc
    _require(callable(pack), f"{name} has no pack(documents, folder)", "DDK-ROW-SEARCH-ENGINE")
    return pack


def _visibility_rank_guard_required(suggest_filters: Mapping[str, Any] | None, *, label: str, code: str = "CATALOG-ROW-SEARCH") -> bool:
    if not isinstance(suggest_filters, Mapping) or "visibility_rank" not in suggest_filters:
        return False
    vals = suggest_filters["visibility_rank"]
    _require(
        isinstance(vals, (list, tuple)) and list(vals) == ["0"],
        f"{label} suggestFilters['visibility_rank'] must be exactly ['0'] (fail-closed).",
        code,
    )
    return True


def _row_is_visibility_rank_zero(row: Mapping[str, Any]) -> bool:
    if "visibility_rank" not in row:
        return False
    val = row["visibility_rank"]
    return (type(val) is int and val == 0) or val == "0"


def select_super_index_tables(tables: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Return copies of row-search table entries eligible for ``all-titles`` (omitting ``excludeFromSuperIndex: true``)."""
    kept: list[dict[str, Any]] = []
    for table in tables:
        _require(isinstance(table, Mapping), "Expected a table descriptor mapping.")
        excl = table.get("excludeFromSuperIndex", False)
        _require(type(excl) is bool, "excludeFromSuperIndex must be a boolean.")
        if not excl:
            kept.append(dict(table))
    return kept


def build_row_search(
    profile: dict[str, Any], peers: dict[str, Any], name: str, output: Path | str, *,
    pack: Pack, files: Any = None,
    max_bytes: int = 256 << 20, max_rows: int = 5_000_000,
) -> dict[str, Any]:
    """Index one catalog's rows under `output/<name>`. A table that did not change is kept. `current.json` goes last."""
    _require(name in peers, f"Supply --peer-catalog {name}=DIR")
    catalogs, _, index = _catalog_index(profile["catalogs"], {name: peers[name]})
    entries = [e for e in profile.get("rowSearch", ()) if isinstance(e, Mapping) and e.get("catalog") == name]
    _require(entries, f"The profile has no rowSearch entry for {name}")
    resolved, missing = resolve_row_search(entries, index, {name: _public_list_columns(catalogs[name])})
    _require(not missing, "; ".join(missing))

    files = files or PublicFiles()
    tables, sources, wanted, guarded = [], {}, {}, set()
    for table in resolved[0]["tables"]:
        alias = table["dataset"]
        node, public = index[name, alias]
        key = _key_columns(catalogs[name], alias, public)
        guard_vis = _visibility_rank_guard_required(table.get("suggestFilters"), label=alias)
        if guard_vis:
            _require("visibility_rank" in public, f"{alias} requires public visibility_rank column for guard.")
            guarded.add(alias)
        wanted[alias] = list(dict.fromkeys([*key, *searched_columns(table), *(["visibility_rank"] if guard_vis else [])]))
        sources[alias] = source_files(node, catalogs[name], wanted[alias])
        tables.append({**table, "datasetId": node["binding"]["datasetId"], "versionId": node["binding"]["versionId"],
                       "key": key, **({"live": True} if node.get("sourceMode") == "live_external" else {})})
    sources = _pin(sources, files, max_bytes)

    folder = Path(output) / name
    folder.mkdir(parents=True, exist_ok=True)
    current = folder / "current.json"
    kept = {t["source"]: t for t in parse_json(current.read_bytes())["tables"]} if current.exists() else {}
    built = []
    for table in tables:
        alias = table["dataset"]
        guard_vis = alias in guarded
        # The catalog's own digest changes with every release, so a table that stayed the same must not depend on it.
        files_read = {k: v for k, v in sources[alias].items() if k != "catalogSha256"}
        source = _sha(_bytes({"format": FORMAT, "spellings": 2, "table": table, "files": files_read}))
        old = kept.get(source)
        if old and (folder / old["index"]).is_dir():
            table.update(old)
            continue
        with TemporaryDirectory(dir=folder, prefix=".building-") as scratch:
            documents: list[str] = []
            cut = 0
            for _, path, fixed in _parts(files, sources[alias], Path(scratch), {}, alias, max_bytes):
                for row in _rows(path, wanted[alias], fixed):
                    if guard_vis and not _row_is_visibility_rank_zero(row):
                        continue
                    _require(len(documents) < max_rows, f"{alias} has more than {max_rows} rows. "
                             "Leave it out, or raise --max-rows if this computer has the memory")
                    document, long = _document(row, table, table["key"])
                    documents.append(document)
                    cut += long
            _require(documents, f"{alias} has no rows to search. Leave it out")
            packed = Path(scratch) / "index"
            pack(documents, packed)
            digest = _sha(_bytes({"table": table, "files": {
                p.relative_to(packed).as_posix(): _file_sha(p) for p in sorted(packed.rglob("*")) if p.is_file()}}))
            if not (folder / digest).exists():
                packed.rename(folder / digest)
        table.update(index=digest, source=source, rows=len(documents), long=cut)
        built.append(alias)
    doc = {"schema_version": FORMAT, "catalog": catalogs[name]["id"], "tables": tables}
    write_json_atomic(current, doc)
    return {**doc, "rebuilt": built}


_FSGX_MAGIC = b"FSGX0001"
_FSGX_PREFIX = struct.Struct("<8sII")
_FSGX_MAX_HEADER_BYTES = 16 << 20
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


def _crc32c(data: bytes) -> int:
    crc = 0xFFFFFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0x82F63B78 if (crc & 1) else (crc >> 1)
    return crc ^ 0xFFFFFFFF


def _strip_sha256_prefix(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    val = raw.removeprefix("sha256:")
    return val if _HEX64_RE.fullmatch(val) else None


def _validate_fsgx_header(fsgx_path: Path, *, expected_graph_sha: str | None, expected_hdr_bytes: int | None = None) -> int:
    """Validate one ``FSGX0001`` sidecar binary header (magic, length, CRC32C, public scope, graphSha256)."""
    file_size = fsgx_path.stat().st_size
    with fsgx_path.open("rb") as fp:
        prefix = fp.read(_FSGX_PREFIX.size)
        _require(len(prefix) == _FSGX_PREFIX.size, "Truncated FSGX0001 prefix.", "CATALOG-GRAPH-INDEX")
        magic, header_len, header_crc = _FSGX_PREFIX.unpack(prefix)
        _require(magic == _FSGX_MAGIC, f"Invalid FSGX0001 magic {magic!r}.", "CATALOG-GRAPH-INDEX")
        hdr_bytes = _FSGX_PREFIX.size + header_len
        _require(
            0 < header_len <= _FSGX_MAX_HEADER_BYTES and hdr_bytes <= file_size,
            f"FSGX0001 header length out of bounds: {hdr_bytes} > {file_size}.",
            "CATALOG-GRAPH-INDEX",
        )
        if expected_hdr_bytes is not None:
            _require(
                hdr_bytes == expected_hdr_bytes,
                f"FSGX0001 header length mismatch: prefix={header_len}, manifest={expected_hdr_bytes}.",
                "CATALOG-GRAPH-INDEX",
            )
        hdr_raw = fp.read(header_len)
    _require(_crc32c(hdr_raw) == header_crc, "FSGX0001 header CRC32C mismatch.", "CATALOG-GRAPH-INDEX")
    try:
        hdr = parse_json(hdr_raw)
    except (DocumentError, ResourceLimit, UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise CodedError("CATALOG-GRAPH-INDEX", f"Corrupt FSGX0001 header JSON: {exc}") from exc
    _require(
        isinstance(hdr, Mapping) and hdr.get("audienceScope") == "public",
        f"Binary FSGX0001 header audienceScope must be 'public' (got {hdr.get('audienceScope') if isinstance(hdr, Mapping) else None!r}).",
        "CATALOG-GRAPH-INDEX",
    )
    if expected_graph_sha is not None:
        hdr_graph_sha = hdr.get("graphSha256")
        _require(
            isinstance(hdr_graph_sha, str) and bool(hdr_graph_sha) and hdr_graph_sha == expected_graph_sha,
            "FSGX0001 header graphSha256 does not match expected graph/block SHA-256.",
            "CATALOG-GRAPH-INDEX",
        )
    return hdr_bytes


def _verify_fsgx_sidecar(
    packed_dir: Path,
    packed_manifest: Mapping[str, Any],
    *,
    allowed_block_fsgx: Mapping[Path, str] | None = None,
) -> dict[str, Any]:
    """Fail-closed validation for root and block-local ``FSGX0001`` graph metadata sidecars."""
    block_map = allowed_block_fsgx or {}
    assets = packed_manifest.get("assets")
    asset_meta = assets.get("graphExtMeta") if isinstance(assets, Mapping) else None
    disk_fsgx = sorted(p for p in packed_dir.rglob("*.fsgx") if p.is_file() or p.is_symlink())
    has_scope = "fsgxAudienceScope" in packed_manifest
    has_hdr_bytes = "fsgxHeaderBytes" in packed_manifest

    if asset_meta is None and not has_scope and not has_hdr_bytes:
        validated: set[Path] = set()
        for extra_path in disk_fsgx:
            _require(
                not extra_path.is_symlink() and extra_path.resolve() in block_map,
                f"Unexpected undeclared or symlinked .fsgx sidecar: {extra_path.name}.",
                "CATALOG-GRAPH-INDEX",
            )
            resolved_extra = extra_path.resolve()
            _validate_fsgx_header(
                resolved_extra,
                expected_graph_sha=block_map[resolved_extra] or None,
            )
            validated.add(resolved_extra)
        # Defense in depth: verify every declared block_fsgx_map entry even if missed by glob.
        for declared_path, expected_csr_sha in block_map.items():
            if declared_path not in validated:
                _require(
                    declared_path.is_file() and not declared_path.is_symlink(),
                    f"Declared block .fsgx sidecar is missing or a symlink: {declared_path.name}.",
                    "CATALOG-GRAPH-INDEX",
                )
                _validate_fsgx_header(declared_path, expected_graph_sha=expected_csr_sha or None)
        return {}

    scope = packed_manifest.get("fsgxAudienceScope")
    _require(
        scope == "public",
        f"Graph sidecar audienceScope must be 'public' (got {scope!r}).",
        "CATALOG-GRAPH-INDEX",
    )
    hdr_bytes = packed_manifest.get("fsgxHeaderBytes")
    _require(
        type(hdr_bytes) is int and hdr_bytes > _FSGX_PREFIX.size,
        f"Graph sidecar fsgxHeaderBytes must be a positive integer > {_FSGX_PREFIX.size} (got {hdr_bytes!r}).",
        "CATALOG-GRAPH-INDEX",
    )
    _require(
        isinstance(asset_meta, Mapping) and isinstance(asset_meta.get("url"), str) and bool(asset_meta["url"]),
        "Graph sidecar requires assets.graphExtMeta descriptor with url and sha256.",
        "CATALOG-GRAPH-INDEX",
    )
    rel_url = asset_meta["url"]
    _require(not Path(rel_url).is_absolute(), f"Invalid graphExtMeta url {rel_url!r}.", "CATALOG-GRAPH-INDEX")
    resolved_root = packed_dir.resolve()
    fsgx_path = (resolved_root / rel_url).resolve()
    _require(
        fsgx_path.is_relative_to(resolved_root) and fsgx_path.is_file() and not (packed_dir / rel_url).is_symlink(),
        f"Graph sidecar {rel_url!r} is missing, a symlink, or escapes output_dir.",
        "CATALOG-GRAPH-INDEX",
    )
    expected_sha = _strip_sha256_prefix(asset_meta.get("sha256"))
    _require(expected_sha is not None, "Graph sidecar assets.graphExtMeta.sha256 is missing or invalid.", "CATALOG-GRAPH-INDEX")
    validated_blocks: set[Path] = set()
    for extra_path in disk_fsgx:
        _require(not extra_path.is_symlink(), f"Unexpected undeclared or symlinked .fsgx sidecar: {extra_path.name}.", "CATALOG-GRAPH-INDEX")
        resolved_extra = extra_path.resolve()
        if resolved_extra == fsgx_path:
            continue
        _require(
            resolved_extra in block_map,
            f"Unexpected undeclared or symlinked .fsgx sidecar: {extra_path.name}.",
            "CATALOG-GRAPH-INDEX",
        )
        _validate_fsgx_header(resolved_extra, expected_graph_sha=block_map[resolved_extra] or None)
        validated_blocks.add(resolved_extra)
    for declared_path, expected_csr_sha in block_map.items():
        if declared_path not in validated_blocks:
            _require(
                declared_path.is_file() and not declared_path.is_symlink(),
                f"Declared block .fsgx sidecar is missing or a symlink: {declared_path.name}.",
                "CATALOG-GRAPH-INDEX",
            )
            _validate_fsgx_header(declared_path, expected_graph_sha=expected_csr_sha or None)
    actual_sha = _file_sha(fsgx_path)
    _require(
        actual_sha == expected_sha,
        f"Graph sidecar SHA-256 mismatch: expected {expected_sha}, got {actual_sha}.",
        "CATALOG-GRAPH-INDEX",
    )
    graph_asset = assets.get("graph") if isinstance(assets, Mapping) else None
    expected_graph_sha: str | None = None
    if isinstance(graph_asset, Mapping):
        expected_graph_sha = _strip_sha256_prefix(graph_asset.get("sha256"))
        graph_rel = graph_asset.get("url")
        if isinstance(graph_rel, str) and graph_rel and not Path(graph_rel).is_absolute():
            g_path = (resolved_root / graph_rel).resolve()
            if g_path.is_relative_to(resolved_root) and g_path.is_file():
                _require(
                    _file_sha(g_path) == expected_graph_sha,
                    "Packed graph.bin SHA-256 does not match assets.graph.sha256.",
                    "CATALOG-GRAPH-INDEX",
                )
    _validate_fsgx_header(fsgx_path, expected_graph_sha=expected_graph_sha, expected_hdr_bytes=hdr_bytes)
    return {"fsgxAudienceScope": "public", "fsgxHeaderBytes": hdr_bytes}


def _file_sha(path: Path) -> str:
    from hashlib import file_digest

    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def _tree_sha(folder: Path, metadata: Mapping[str, Any]) -> str:
    return _sha(_bytes({
        "meta": metadata,
        "files": {
            p.relative_to(folder).as_posix(): _file_sha(p)
            for p in sorted(folder.rglob("*"))
            if p.is_file()
        },
    }))


def title_release(
    folder: Path, manifest: Mapping[str, Any], *, clean_prefix: str = "",
) -> tuple[dict[str, Any], list[Path]]:
    """Address a flat, public title pack by its metadata and every relative file digest."""
    planes = manifest.get("planes")
    plane = planes.get("superIndex") if isinstance(planes, Mapping) else None
    _require(manifest.get("schemaVersion") == "fs-all-titles-superindex-v1"
             and manifest.get("audienceScope") == "public" and isinstance(plane, Mapping)
             and plane.get("audienceScope") == "public",
             "Expected a public all-titles bundle.", "DDK-INDEX-PUBLISH")
    for table_list in (manifest.get("tables"), plane.get("tables")):
        if isinstance(table_list, list):
            for entry in table_list:
                if isinstance(entry, Mapping) and "excludeFromSuperIndex" in entry:
                    _require(
                        type(entry["excludeFromSuperIndex"]) is bool and entry["excludeFromSuperIndex"] is False,
                        f"all-titles bundle must omit excludeFromSuperIndex table {entry.get('dataset')!r}.",
                        "DDK-INDEX-PUBLISH",
                    )
    paths = sorted(folder.rglob("*"))
    _require(not any(p.is_symlink() for p in paths), "A title bundle cannot contain links.", "DDK-INDEX-PUBLISH")
    assets = [p for p in paths if p.is_file() and p != folder / "current.json"]
    _require(assets, "The title bundle has no assets.", "DDK-INDEX-PUBLISH")
    files = {p.relative_to(folder).as_posix(): _file_sha(p) for p in assets}
    digest = _sha(_bytes({"meta": manifest, "files": files}))
    root = f"{clean_prefix}/all-titles" if clean_prefix else "all-titles"
    return {**manifest, "releaseDigest": digest, "planes": {
        **planes, "superIndex": {**plane, "prefix": f"{root}/{digest}"},
    }}, assets


def _facet_scalar(value: Any) -> str | int | bool | None:
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, datetime.datetime):
        return value.isoformat()
    if isinstance(value, datetime.date):
        return value.isoformat()
    if type(value) is int:
        return value
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    return str(value)


def _metadata_scalar(value: Any) -> Any:
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, datetime.datetime):
        return value.isoformat()
    if isinstance(value, datetime.date):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    if isinstance(value, (list, tuple)):
        return [_metadata_scalar(v) for v in value]
    if isinstance(value, Mapping):
        return {str(k): _metadata_scalar(v) for k, v in value.items()}
    return str(value)


def _successor_tuple(value: Any) -> tuple[str | int, ...] | None:
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        return RowKeyCodec.extract_key_tuple(
            {f"_{i}": item for i, item in enumerate(value)},
            [f"_{i}" for i in range(len(value))],
        )
    return RowKeyCodec.extract_key_tuple({"_0": value}, ["_0"])


def _search_row_record(row: Mapping[str, Any], spec: SearchTableSpec) -> SearchRowRecord:
    keys = RowKeyCodec.extract_key_tuple(row, spec.key)
    _require(keys is not None, f"{spec.dataset} has a null primary key value; leave out this table or fix the key.")
    title, body, spellings, identifiers, long = _search_content(row, keys, spec.title, spec.text, spec.identifiers)
    date_val = _scalar_text(row[spec.date]) if spec.date is not None else ""
    link_val = _scalar_text(row[spec.link]) if spec.link is not None else ""
    facets = {col: _facet_scalar(row.get(col)) for col in spec.facets}
    metadata = {col: _metadata_scalar(row.get(col)) for col in spec.metadata_fields}
    return SearchRowRecord(
        key=keys,  # type: ignore[arg-type]
        title=title,
        text=body,
        date=date_val,
        link=link_val,
        spellings=spellings,
        identifiers=identifiers,
        long=long,
        facets=facets,
        metadata=metadata,
        vector_space=spec.vector_space,
        suggest_filters=spec.suggest_filters,
        group_key=group[0] if spec.group_by and (group := RowKeyCodec.extract_key_tuple(row, (spec.group_by,))) else None,
    )


class _ParquetCache:
    """A bounded, build-local set of verified files. Never reuse an unpinned location."""

    def __init__(self, directory: Path, files: Any, max_bytes: int) -> None:
        self.directory = directory
        self.files = files
        self.max_bytes = max_bytes
        self.paths: OrderedDict[str, int] = OrderedDict()
        self.size = 0

    def rows(self, source: Mapping[str, Any], columns: list[str]) -> Iterator[dict[str, Any]]:
        for part in source.get("members", [source]):
            pin = {k: part[k] for k in ("location", "etag", "sha256", "byteSize") if k in part}
            _require("sha256" in pin or "etag" in pin, "Missing Parquet version")
            key = _sha(_bytes(pin))
            path = self.directory / key
            if key not in self.paths:
                try:
                    _capture(self.files, part, path, self.max_bytes)
                except BaseException:
                    path.unlink(missing_ok=True)
                    raise
                self.paths[key] = path.stat().st_size
                self.size += self.paths[key]
                while self.size > 2 << 30 and len(self.paths) > 1:
                    oldest, size = self.paths.popitem(last=False)
                    (self.directory / oldest).unlink()
                    self.size -= size
            self.paths.move_to_end(key)
            yield from _rows(path, columns, part.get("partitionValues", {}))


_MAX_SPILL_HANDLES = 64


def _check_offer_missing(
    missing: list[str],
    *,
    catalog_name: str,
    known_aliases: set[str],
    public_aliases: set[str],
    alias_map: Mapping[str, str],
    policy: IndexRoutingPolicy,
    code: str,
) -> None:
    """Fail closed on disclosure violations and unknown tables; skip only unrepresented declared datasets."""
    prefix_pat = re.compile(rf"no public table {re.escape(catalog_name)}/([^\s,;]+)")
    for message in missing:
        if "has no public " in message:
            raise CodedError(code, message)
        match = prefix_pat.search(message)
        if match is not None:
            ref = match.group(1)
            alias = alias_map.get(ref, ref)
            if alias not in known_aliases and alias not in public_aliases:
                if policy.fail_closed_unknown_table:
                    raise CodedError("CATALOG-INDEX-POLICY", message)
                continue
            if alias not in public_aliases:
                if policy.skip_unrepresented_datasets:
                    continue
                raise CodedError(code, message)
        raise CodedError(code, message)


def _iter_spilled_shard(path: Path) -> Iterator[ExactKeyRecord]:
    with path.open("rb") as stream:
        for raw_line in stream:
            if not raw_line:
                continue
            obj = parse_json(raw_line)
            yield ExactKeyRecord(
                primary_key=tuple(obj["pk"]) if obj["pk"] is not None else None,
                lookup_values={k: tuple(v) for k, v in obj["lookups"].items()},
                payload=obj["payload"],
                status=obj["status"],
                successor_key=tuple(obj["successor"]) if obj["successor"] is not None else None,
            )


def _write_spill_line(
    handles: OrderedDict[int, Any],
    spill_paths: dict[int, Path],
    scratch_path: Path,
    shard_id: int,
    line: str,
) -> None:
    fh = handles.get(shard_id)
    if fh is None:
        if len(handles) >= _MAX_SPILL_HANDLES:
            _, evicted = handles.popitem(last=False)
            evicted.close()
        shard_path = spill_paths.get(shard_id)
        if shard_path is None:
            shard_path = scratch_path / f"shard-{shard_id:04d}.jsonl"
            spill_paths[shard_id] = shard_path
        fh = shard_path.open("a", encoding="utf-8")
        handles[shard_id] = fh
    else:
        handles.move_to_end(shard_id)
    fh.write(line)


def build_catalog_indexes(
    profile: Mapping[str, Any],
    peers: Mapping[str, Any],
    name: str,
    output: Path | str,
    *,
    search_packer: SearchIndexPackerPort | None = None,
    exact_key_packer: ExactKeyPackerPort | None = None,
    graph_packer: GraphIndexPackerPort | None = None,
    files: Any = None,
    policy: IndexRoutingPolicy | None = None,
    edge_counts: Mapping[str, int] | None = None,
    vector_spaces: Mapping[str, Mapping[str, Any]] | None = None,
    include_alias_tables: Iterable[str] = (),
    max_bytes: int = 256 << 20,
    max_rows: int = 5_000_000,
    max_block_shard_bytes: int | None = None,
) -> dict[str, Any]:
    """Build v2 search, exact-key, and CSR graph indexes under ``output/<name>`` using injected packer ports."""
    _require(name in peers, f"Supply --peer-catalog {name}=DIR", "CATALOG-INDEX-POLICY")
    _require(name and name != ".." and Path(name).name == name, "Invalid catalog name.", "CATALOG-INDEX-POLICY")
    folder = Path(output) / name
    folder.mkdir(parents=True, exist_ok=True)
    files = files or PublicFiles()
    with TemporaryDirectory(dir=folder, prefix=".parquet-") as directory:
        return _build_catalog_indexes(
            _ParquetCache(Path(directory), files, max_bytes), profile, peers, name, output,
            search_packer=search_packer, exact_key_packer=exact_key_packer, graph_packer=graph_packer,
            files=files, policy=policy, edge_counts=edge_counts, vector_spaces=vector_spaces,
            include_alias_tables=include_alias_tables, max_bytes=max_bytes, max_rows=max_rows,
            max_block_shard_bytes=max_block_shard_bytes,
        )


def _build_catalog_indexes(
    cache: _ParquetCache,
    profile: Mapping[str, Any],
    peers: Mapping[str, Any],
    name: str,
    output: Path | str,
    *,
    search_packer: SearchIndexPackerPort | None = None,
    exact_key_packer: ExactKeyPackerPort | None = None,
    graph_packer: GraphIndexPackerPort | None = None,
    files: Any = None,
    policy: IndexRoutingPolicy | None = None,
    edge_counts: Mapping[str, int] | None = None,
    vector_spaces: Mapping[str, Mapping[str, Any]] | None = None,
    include_alias_tables: Iterable[str] = (),
    max_bytes: int = 256 << 20,
    max_rows: int = 5_000_000,
    max_block_shard_bytes: int | None = None,
) -> dict[str, Any]:
    active_packers = [p for p in (search_packer, exact_key_packer, graph_packer) if p is not None]
    _require(bool(active_packers), "Supply at least one v2 index packer port.", "DDK-INDEX-ENGINE")
    base_policy = policy or IndexRoutingPolicy()
    _require(not isinstance(include_alias_tables, str), "Pass a collection of dataset names.", "CATALOG-INDEX-POLICY")
    base_policy = replace(base_policy, include_alias_tables=base_policy.include_alias_tables.union(include_alias_tables))
    eff_policy_shard_bytes = base_policy.max_block_shard_bytes if max_block_shard_bytes is None else max_block_shard_bytes
    if eff_policy_shard_bytes is not None and (
        type(eff_policy_shard_bytes) is not int
        or not (MIN_BLOCK_SHARD_BYTES <= eff_policy_shard_bytes <= DEFAULT_MAX_BLOCK_SHARD_BYTES)
    ):
        raise CodedError(
            "CATALOG-INDEX-POLICY",
            f"max_block_shard_bytes must be an integer in [{MIN_BLOCK_SHARD_BYTES}, {DEFAULT_MAX_BLOCK_SHARD_BYTES}] "
            f"(got {eff_policy_shard_bytes!r}).",
        )
    active_policy = (
        base_policy
        if max_block_shard_bytes is None
        else replace(base_policy, max_block_shard_bytes=max_block_shard_bytes)
    )
    catalogs, members, index = _catalog_index(profile["catalogs"], {name: peers[name]})
    catalog = catalogs[name]
    catalog_id = catalog["id"]
    catalog_sha = members[name]["catalogSha256"]
    alias_map = _dataset_alias_map(catalog)
    known_aliases = {
        ds["alias"]
        for ds in catalog.get("datasets", ())
        if isinstance(ds, Mapping) and isinstance(ds.get("alias"), str) and ds["alias"]
    }
    public_by_alias: dict[str, tuple[Mapping[str, Any], Mapping[str, Any]]] = {
        alias: pair
        for (cat, alias), pair in index.items()
        if cat == name and alias == pair[0].get("alias")
    }
    public_aliases = set(public_by_alias)

    raw_search_entries = [e for e in profile.get("rowSearch", ()) if isinstance(e, Mapping) and e.get("catalog") == name]
    raw_exact_entries = [e for e in profile.get("exactKeyIndex", ()) if isinstance(e, Mapping) and e.get("catalog") == name]
    raw_graph_entries = [e for e in profile.get("graphIndex", ()) if isinstance(e, Mapping) and e.get("catalog") == name]
    graph_offer = None
    should_build_graph = not raw_graph_entries
    if graph_packer is not None and raw_graph_entries:
        resolved_graph, missing = resolve_graph_index(raw_graph_entries, index)
        _check_offer_missing(
            missing, catalog_name=name, known_aliases=known_aliases, public_aliases=public_aliases,
            alias_map=alias_map, policy=active_policy, code="CATALOG-GRAPH-INDEX",
        )
        # A missing explicit offer must never fall back to all catalog relationships.
        if resolved_graph:
            graph_offer = resolved_graph[0]
            should_build_graph = True
            active_policy = replace(
                active_policy,
                conduit_node_tables=active_policy.conduit_node_tables.union(graph_offer.get("conduitNodeTables", ())),
                conduit_opt_out=active_policy.conduit_opt_out.union(graph_offer.get("conduitOptOut", ())),
                conduit_thresholds={**graph_offer.get("conduitThresholds", {}), **active_policy.conduit_thresholds},
            )
    # Adopt profile maxBlockShardBytes before resolve_catalog_planes when caller omitted policy override.
    if active_policy.max_block_shard_bytes is None and raw_graph_entries:
        offer_shard_bytes = raw_graph_entries[0].get("maxBlockShardBytes")
        if offer_shard_bytes is not None:
            _require(
                type(offer_shard_bytes) is int
                and MIN_BLOCK_SHARD_BYTES <= offer_shard_bytes <= DEFAULT_MAX_BLOCK_SHARD_BYTES,
                f"maxBlockShardBytes must be an integer in [{MIN_BLOCK_SHARD_BYTES}, {DEFAULT_MAX_BLOCK_SHARD_BYTES}] "
                f"(got {offer_shard_bytes!r}).",
                "CATALOG-INDEX-POLICY",
            )
            active_policy = replace(active_policy, max_block_shard_bytes=offer_shard_bytes)
    requested_tables: list[str] = []
    for entry in raw_search_entries:
        requested_tables.extend(
            t["dataset"] for t in entry.get("tables", ()) if isinstance(t, Mapping) and isinstance(t.get("dataset"), str)
        )
    for entry in raw_exact_entries:
        requested_tables.extend(
            t["dataset"] for t in entry.get("tables", ()) if isinstance(t, Mapping) and isinstance(t.get("dataset"), str)
        )
    for entry in raw_graph_entries:
        requested_tables.extend(
            n["dataset"]
            for n in entry.get("nodeTables", ())
            if isinstance(n, Mapping) and not n.get("external") and isinstance(n.get("dataset"), str)
        )

    declared_row_counts = {
        alias: count
        for alias, count in representation_row_counts(catalog).items()
        if alias in public_by_alias
    }
    caller_edge_counts: dict[str, int] = {}
    for raw_name, raw_count in (edge_counts or {}).items():
        norm = alias_map.get(raw_name, raw_name)
        _require(
            type(raw_count) is int and raw_count >= 0,
            f"Edge count for {raw_name!r} must be a non-negative integer.",
            "CATALOG-INDEX-POLICY",
        )
        if norm in caller_edge_counts and caller_edge_counts[norm] != raw_count:
            raise CodedError("CATALOG-INDEX-POLICY", f"Conflicting edge_counts entries for {norm!r}.")
        caller_edge_counts[norm] = raw_count
    effective_edge_counts: dict[str, int] = {**declared_row_counts, **caller_edge_counts}
    descriptor = SearchDescriptorResolver.resolve(catalog)
    routing_plan = resolve_catalog_planes(
        catalog,
        public_by_alias,
        policy=active_policy,
        edge_counts=effective_edge_counts or None,
        requested_tables=requested_tables,
        graph_tables=[
            node["dataset"] for node in (graph_offer or {}).get("nodeTables", ()) if not node["external"]
        ],
        descriptor=descriptor,
    )
    route_by_dataset = {route.dataset: route for route in routing_plan.routes}
    explicit_aliases = {alias_map.get(k, k) for k in active_policy.explicit_planes}

    folder = Path(output) / name
    current = folder / "current.json"
    prior_doc: dict[str, Any] = {}
    if current.exists():
        loaded = parse_json(current.read_bytes())
        if isinstance(loaded, Mapping) and loaded.get("schema_version") == V2_MANIFEST_SCHEMA:
            prior_doc = dict(loaded)
    prior_planes = prior_doc.get("planes") or {}
    kept_search = {t["source"]: t for t in prior_planes.get("search", ()) if isinstance(t, Mapping) and "source" in t}
    kept_exact = {t["source"]: t for t in prior_planes.get("exactKeys", ()) if isinstance(t, Mapping) and "source" in t}
    kept_graph = prior_planes.get("graph") if isinstance(prior_planes.get("graph"), Mapping) else None

    engine_ids = list(dict.fromkeys(p.engine_id for p in active_packers))
    engine_id = engine_ids[0] if len(engine_ids) == 1 else "+".join(engine_ids)
    capabilities = list(dict.fromkeys(cap for p in active_packers for cap in p.capabilities))

    search_manifest: list[dict[str, Any]] = []
    exact_manifest: list[dict[str, Any]] = []
    graph_manifest: dict[str, Any] | None = None
    graph_conduit_datasets: list[str] | None = None
    rebuilt_search: list[str] = []
    rebuilt_exact: list[str] = []
    rebuilt_graph = False

    list_columns = _public_list_columns(catalog) if search_packer or graph_packer else {}

    # Cross-plane visibility_rank == 0 guard registry collected across declared offers (all 3 planes).
    visibility_guard_datasets: set[str] = set()
    for raw_entry in (*raw_search_entries, *raw_exact_entries):
        for tcfg in raw_entry.get("tables") or ():
            if not isinstance(tcfg, Mapping) or not isinstance(tcfg.get("dataset"), str):
                continue
            ds_alias = alias_map.get(tcfg["dataset"], tcfg["dataset"])
            if _visibility_rank_guard_required(tcfg.get("suggestFilters"), label=ds_alias):
                visibility_guard_datasets.add(ds_alias)
    for raw_graph in raw_graph_entries:
        nodes_by_idx = {
            n["nodeIndex"]: alias_map.get(n["dataset"], n["dataset"])
            for n in (raw_graph.get("nodeTables") or ())
            if isinstance(n, Mapping) and not n.get("external") and isinstance(n.get("nodeIndex"), int) and isinstance(n.get("dataset"), str)
        }
        for edge in raw_graph.get("edgeTypes") or ():
            if not isinstance(edge, Mapping):
                continue
            for side_when, idx_key in (("sourceWhen", "sourceNode"), ("targetWhen", "targetNode")):
                clause = edge.get(side_when)
                clauses = clause.get("all", ()) if isinstance(clause, Mapping) and isinstance(clause.get("all"), list) else (clause,)
                if any(isinstance(item, Mapping) and item.get("field") == "visibility_rank" for item in clauses):
                    ds_alias = nodes_by_idx.get(edge.get(idx_key))
                    if ds_alias:
                        visibility_guard_datasets.add(ds_alias)

    # Plane 1: Search bundle tables (streaming row generator).
    if search_packer is not None:
        if raw_search_entries:
            resolved_search, missing = resolve_row_search(raw_search_entries, index, {name: list_columns})
            _check_offer_missing(
                missing,
                catalog_name=name,
                known_aliases=known_aliases,
                public_aliases=public_aliases,
                alias_map=alias_map,
                policy=active_policy,
                code="CATALOG-ROW-SEARCH",
            )
            search_tables_cfg = resolved_search[0]["tables"] if resolved_search else []
        else:
            search_tables_cfg = []

        # A named opt-in admits a sibling even when another table has an explicit offer.
        # Only represented, fully disclosed scalar columns enter these additional indexes.
        offered = {table["dataset"] for table in search_tables_cfg}
        opted_in = explicit_aliases | {alias_map.get(k, k) for k in active_policy.include_alias_tables}
        for alias in sorted(opted_in - offered):
            route = route_by_dataset.get(alias)
            if not route or "search_bundle" not in route.planes:
                continue
            _require(bool(route.key_columns), f"{alias} has no public key for search.")
            columns = sorted(set(public_by_alias[alias][1]) - set(route.key_columns))
            title = columns[0] if columns else route.key_columns[0]
            search_tables_cfg.append({"dataset": alias, "title": title, "text": columns[1:]})

        _require(len(search_tables_cfg) <= MAX_ROW_SEARCH_TABLES_PER_QUERY,
                 f"A row search allows at most {MAX_ROW_SEARCH_TABLES_PER_QUERY} tables including opt-ins.")
        wanted_search: dict[str, list[str]] = {}
        sources_search: dict[str, dict[str, Any]] = {}
        specs_search: list[tuple[dict[str, Any], SearchTableSpec]] = []
        for table_cfg in search_tables_cfg:
            alias = alias_map.get(table_cfg["dataset"], table_cfg["dataset"])
            if alias in explicit_aliases and "search_bundle" not in route_by_dataset[alias].planes:
                continue
            node, public = public_by_alias[alias]
            key = RowKeyCodec.resolve_primary_key(catalog, alias, public)
            _require(bool(key), f"{alias} has no public key, so a found row could not be opened.", "CATALOG-ROW-SEARCH")
            facets = tuple(table_cfg.get("facets") or ())
            metadata_fields = tuple(table_cfg.get("metadataFields") or ())
            suggest_filters = {
                col: tuple(vals)
                for col, vals in (table_cfg.get("suggestFilters") or {}).items()
            }
            guard_vis = alias in visibility_guard_datasets or _visibility_rank_guard_required(
                suggest_filters, label=alias,
            )
            if guard_vis:
                _require("visibility_rank" in public, f"{alias} requires public visibility_rank column for guard.")
                visibility_guard_datasets.add(alias)
                suggest_filters = {**suggest_filters, "visibility_rank": ("0",)}
            if "excludeFromSuperIndex" in table_cfg:
                _require(type(table_cfg["excludeFromSuperIndex"]) is bool,
                         f"{alias} excludeFromSuperIndex must be a boolean.")
            vec_space = (vector_spaces or {}).get(alias)
            cols = list(dict.fromkeys([*key, *searched_columns(table_cfg), *(["visibility_rank"] if guard_vis else [])]))
            wanted_search[alias] = cols
            sources_search[alias] = source_files(dict(node), catalog, cols)
            spec = SearchTableSpec(
                catalog_id=catalog_id,
                dataset=alias,
                dataset_id=node["binding"]["datasetId"],
                version_id=node["binding"]["versionId"],
                key=key,
                title=table_cfg["title"],
                group_by=table_cfg.get("group_by"),
                text=tuple(table_cfg["text"]),
                identifiers=tuple(table_cfg.get("identifiers", ())),
                date=table_cfg.get("date"),
                link=table_cfg.get("link"),
                facets=facets,
                metadata_fields=metadata_fields,
                suggest_filters=suggest_filters,
                vector_space=vec_space,
                live=node.get("sourceMode") == "live_external",
            )
            entry_doc: dict[str, Any] = {
                **table_cfg,
                "dataset": alias,
                "datasetId": spec.dataset_id,
                "versionId": spec.version_id,
                "key": list(spec.key),
                **({"suggestFilters": {col: list(vals) for col, vals in spec.suggest_filters.items()}} if guard_vis else {}),
                **({"vectorSpace": dict(vec_space)} if vec_space is not None else {}),
                "live": spec.live,
            }
            specs_search.append((entry_doc, spec))
        if sources_search:
            sources_search = _pin(sources_search, files, max_bytes)
        for entry_doc, spec in specs_search:
            alias = spec.dataset
            files_read = {k: v for k, v in sources_search[alias].items() if k != "catalogSha256"}
            source_digest = _sha(_bytes({
                "format": V2_MANIFEST_SCHEMA,
                "plane": "search",
                "spellings": 2,
                "engineId": search_packer.engine_id,
                "capabilities": sorted(search_packer.capabilities),
                "table": entry_doc,
                "files": files_read,
            }))
            old = kept_search.get(source_digest)
            if old and (folder / old["index"]).is_dir():
                search_manifest.append({**old})
                continue
            with TemporaryDirectory(dir=folder, prefix=".building-search-") as scratch:
                scratch_path = Path(scratch)
                counters = {"rows": 0, "long": 0}

                def _search_stream(
                    _src: Mapping[str, Any] = sources_search[alias],
                    _cols: list[str] = wanted_search[alias],
                    _alias: str = alias,
                    _spec: SearchTableSpec = spec,
                    _counters: dict[str, int] = counters,
                    _guard_vis: bool = (alias in visibility_guard_datasets or "visibility_rank" in spec.suggest_filters),
                ) -> Iterator[SearchRowRecord]:
                    for row in cache.rows(_src, _cols):
                        if _guard_vis and not _row_is_visibility_rank_zero(row):
                            continue
                        _require(_counters["rows"] < max_rows, f"{_alias} has more than {max_rows} rows.", "CATALOG-ROW-SEARCH")
                        rec = _search_row_record(row, _spec)
                        _counters["rows"] += 1
                        _counters["long"] += int(rec.long)
                        yield rec

                packed = scratch_path / "index"
                packed.mkdir(parents=True, exist_ok=True)
                result = search_packer.pack_table(spec, _search_stream(), packed)
                _require(counters["rows"] > 0, f"{alias} has no rows to search.", "CATALOG-ROW-SEARCH")
                verify_packer_return(result, SEARCH_PACKER_RETURN_KEYS, packed, "SearchIndexPackerPort")
                digest = _tree_sha(packed, entry_doc)
                if not (folder / digest).exists():
                    packed.rename(folder / digest)
            entry_doc.update(index=digest, source=source_digest, rows=int(result["rows"]), long=counters["long"])
            search_manifest.append(entry_doc)
            rebuilt_search.append(alias)

    # Plane 2: Exact-key resolution tables (hash-sharded with sha256_be_u32_mod, streamed/spilled).
    if exact_key_packer is not None:
        if raw_exact_entries:
            resolved_exact, missing = resolve_exact_key_index(raw_exact_entries, index)
            _check_offer_missing(
                missing,
                catalog_name=name,
                known_aliases=known_aliases,
                public_aliases=public_aliases,
                alias_map=alias_map,
                policy=active_policy,
                code="CATALOG-EXACT-KEY",
            )
            exact_tables_cfg = resolved_exact[0]["tables"] if resolved_exact else []
        else:
            exact_tables_cfg = [
                {
                    "dataset": route.dataset,
                    "hashShardCount": 1,
                    "shardHashAlgorithm": EXACT_KEY_SHARD_HASH,
                    "lookupIndexes": [
                        {
                            "name": lk.name,
                            "fields": list(lk.fields),
                            "keyEncoding": lk.key_encoding,
                            "cardinality": lk.cardinality,
                        }
                        for lk in route.lookup_indexes
                    ],
                    "payloadFields": sorted(public_by_alias[route.dataset][1]),
                }
                for route in routing_plan.routes
                if "exact_key" in route.planes and route.lookup_indexes
            ]

        wanted_exact: dict[str, list[str]] = {}
        sources_exact: dict[str, dict[str, Any]] = {}
        specs_exact: list[tuple[dict[str, Any], ExactKeyTableSpec]] = []
        for table_cfg in exact_tables_cfg:
            alias = alias_map.get(table_cfg["dataset"], table_cfg["dataset"])
            if alias in explicit_aliases and "exact_key" not in route_by_dataset[alias].planes:
                continue
            node, public = public_by_alias[alias]
            pk = RowKeyCodec.resolve_primary_key(catalog, alias, public)
            lookups = tuple(
                LookupIndexSpec(
                    name=idx["name"],
                    fields=tuple(idx["fields"]),
                    key_encoding=idx["keyEncoding"],
                    cardinality=idx["cardinality"],
                )
                for idx in table_cfg["lookupIndexes"]
            )
            shard_count = int(table_cfg.get("hashShardCount", 1))
            shard_algo = table_cfg.get("shardHashAlgorithm", EXACT_KEY_SHARD_HASH)
            _require(shard_algo in EXACT_KEY_SHARD_HASHES, f"Unsupported shardHashAlgorithm {shard_algo!r}.", "CATALOG-EXACT-KEY")
            status_field = table_cfg.get("statusField")
            successor_field = table_cfg.get("successorField")
            payload_fields = tuple(table_cfg.get("payloadFields") or ())
            guard_vis = alias in visibility_guard_datasets or _visibility_rank_guard_required(
                table_cfg.get("suggestFilters"), label=alias, code="CATALOG-EXACT-KEY",
            )
            if guard_vis:
                _require(
                    "visibility_rank" in public,
                    f"{alias} requires public visibility_rank column for exact-key guard.",
                    "CATALOG-EXACT-KEY",
                )
            cols = list(dict.fromkeys([
                *pk,
                *(col for lk in lookups for col in lk.fields),
                *payload_fields,
                *([status_field] if status_field else []),
                *([successor_field] if successor_field else []),
                *(["visibility_rank"] if guard_vis else []),
            ]))
            wanted_exact[alias] = cols
            sources_exact[alias] = source_files(dict(node), catalog, cols)
            spec = ExactKeyTableSpec(
                catalog_id=catalog_id,
                dataset=alias,
                dataset_id=node["binding"]["datasetId"],
                version_id=node["binding"]["versionId"],
                lookup_indexes=lookups,
                key=pk,
                hash_shard_count=shard_count,
                shard_hash_algorithm=shard_algo,
                status_field=status_field,
                successor_field=successor_field,
                payload_fields=payload_fields,
                live=node.get("sourceMode") == "live_external",
            )
            entry_doc = {
                "dataset": alias,
                "datasetId": spec.dataset_id,
                "versionId": spec.version_id,
                "key": list(spec.key),
                "hashShardCount": spec.hash_shard_count,
                "shardHashAlgorithm": spec.shard_hash_algorithm,
                "lookupIndexes": [
                    {
                        "name": lk.name,
                        "fields": list(lk.fields),
                        "keyEncoding": lk.key_encoding,
                        "cardinality": lk.cardinality,
                    }
                    for lk in spec.lookup_indexes
                ],
                "statusField": spec.status_field,
                "successorField": spec.successor_field,
                "payloadFields": list(spec.payload_fields),
                **({"suggestFilters": {"visibility_rank": ["0"]}} if guard_vis else {}),
                "live": spec.live,
            }
            specs_exact.append((entry_doc, spec))
        if sources_exact:
            sources_exact = _pin(sources_exact, files, max_bytes)
        for entry_doc, spec in specs_exact:
            alias = spec.dataset
            files_read = {k: v for k, v in sources_exact[alias].items() if k != "catalogSha256"}
            source_digest = _sha(_bytes({
                "format": V2_MANIFEST_SCHEMA,
                "plane": "exactKeys",
                "engineId": exact_key_packer.engine_id,
                "capabilities": sorted(exact_key_packer.capabilities),
                "table": entry_doc,
                "files": files_read,
            }))
            old = kept_exact.get(source_digest)
            old_shards = old.get("shards") if isinstance(old, Mapping) else None
            if (
                old
                and isinstance(old_shards, list)
                and bool(old_shards)
                and (folder / old["index"]).is_dir()
                and all(isinstance(s, Mapping) and isinstance(s.get("index"), str) and (folder / s["index"]).is_dir() for s in old_shards)
            ):
                exact_manifest.append({**old})
                continue
            with TemporaryDirectory(dir=folder, prefix=".building-exact-") as scratch:
                scratch_path = Path(scratch)
                if spec.hash_shard_count == 1:
                    counters = {"rows": 0, "indexed": 0}

                    def _single_exact_stream(
                        _src: Mapping[str, Any] = sources_exact[alias],
                        _cols: list[str] = wanted_exact[alias],
                        _alias: str = alias,
                        _spec: ExactKeyTableSpec = spec,
                        _counters: dict[str, int] = counters,
                        _guard_vis: bool = (alias in visibility_guard_datasets),
                    ) -> Iterator[ExactKeyRecord]:
                        for row in cache.rows(_src, _cols):
                            if _guard_vis and not _row_is_visibility_rank_zero(row):
                                continue
                            _require(_counters["rows"] < max_rows, f"{_alias} has more than {max_rows} rows.", "CATALOG-EXACT-KEY")
                            _counters["rows"] += 1
                            pk_tuple = RowKeyCodec.extract_key_tuple(row, _spec.key) if _spec.key else None
                            lookup_values: dict[str, tuple[str | int, ...]] = {}
                            for lk in _spec.lookup_indexes:
                                vals = RowKeyCodec.extract_key_tuple(row, lk.fields)
                                if vals is None:
                                    continue
                                canonical_encode_key(vals, lk.key_encoding)
                                lookup_values[lk.name] = vals
                            if not lookup_values and pk_tuple is None:
                                continue
                            payload = {col: _metadata_scalar(row.get(col)) for col in _spec.payload_fields}
                            status_val = None
                            if _spec.status_field and row.get(_spec.status_field) is not None:
                                status_val = str(row[_spec.status_field])
                            successor_val = _successor_tuple(row.get(_spec.successor_field)) if _spec.successor_field else None
                            _counters["indexed"] += 1
                            yield ExactKeyRecord(
                                primary_key=pk_tuple,
                                lookup_values=lookup_values,
                                payload=payload,
                                status=status_val,
                                successor_key=successor_val,
                            )

                    packed = scratch_path / "index"
                    packed.mkdir(parents=True, exist_ok=True)
                    result = exact_key_packer.pack_exact_keys(spec, _single_exact_stream(), packed)
                    _require(counters["indexed"] > 0, f"{alias} has no exact-key records to index.", "CATALOG-EXACT-KEY")
                    verify_packer_return(result, EXACT_KEY_PACKER_RETURN_KEYS, packed, "ExactKeyPackerPort")
                    digest = _tree_sha(packed, entry_doc)
                    if not (folder / digest).exists():
                        packed.rename(folder / digest)
                    shards_out = [{
                        "shardId": 0,
                        "index": digest,
                        "rows": int(result["rows"]),
                        "pinnedMetaBytes": int(result["pinned_meta_bytes"]),
                    }]
                    seen_rows = counters["rows"]
                    total_meta_bytes = int(result["pinned_meta_bytes"])
                else:
                    spill_handles: OrderedDict[int, Any] = OrderedDict()
                    spill_paths: dict[int, Path] = {}
                    seen_rows = 0
                    guard_vis = alias in visibility_guard_datasets
                    try:
                        for row in cache.rows(sources_exact[alias], wanted_exact[alias]):
                            if guard_vis and not _row_is_visibility_rank_zero(row):
                                continue
                            _require(seen_rows < max_rows, f"{alias} has more than {max_rows} rows.", "CATALOG-EXACT-KEY")
                            seen_rows += 1
                            pk_tuple = RowKeyCodec.extract_key_tuple(row, spec.key) if spec.key else None
                            shard_to_lookups: dict[int, dict[str, list[str | int]]] = {}
                            for lk in spec.lookup_indexes:
                                vals = RowKeyCodec.extract_key_tuple(row, lk.fields)
                                if vals is None:
                                    continue
                                encoded = canonical_encode_key(vals, lk.key_encoding)
                                sid = exact_key_shard_id(encoded, spec.hash_shard_count, spec.shard_hash_algorithm)
                                shard_to_lookups.setdefault(sid, {})[lk.name] = list(vals)
                            if not shard_to_lookups:
                                if pk_tuple is None:
                                    continue
                                encoded_pk = canonical_encode_key(pk_tuple, "raw" if len(pk_tuple) == 1 else "colon")
                                shard_to_lookups[exact_key_shard_id(encoded_pk, spec.hash_shard_count, spec.shard_hash_algorithm)] = {}
                            payload = {col: _metadata_scalar(row.get(col)) for col in spec.payload_fields}
                            status_val = None
                            if spec.status_field and row.get(spec.status_field) is not None:
                                status_val = str(row[spec.status_field])
                            successor_val = _successor_tuple(row.get(spec.successor_field)) if spec.successor_field else None
                            pk_json = list(pk_tuple) if pk_tuple is not None else None
                            succ_json = list(successor_val) if successor_val is not None else None
                            for sid, filtered_lookups in sorted(shard_to_lookups.items()):
                                line = json_dumps(
                                    {
                                        "pk": pk_json,
                                        "lookups": filtered_lookups,
                                        "payload": payload,
                                        "status": status_val,
                                        "successor": succ_json,
                                    },
                                    compact=True,
                                ) + "\n"
                                _write_spill_line(spill_handles, spill_paths, scratch_path, sid, line)
                    finally:
                        while spill_handles:
                            _, fh = spill_handles.popitem()
                            fh.close()
                    _require(bool(spill_paths), f"{alias} has no exact-key records to index.", "CATALOG-EXACT-KEY")
                    shards_out = []
                    total_meta_bytes = 0
                    shard_spec = replace(spec, hash_shard_count=1)
                    for sid in sorted(spill_paths):
                        shard_dir = scratch_path / f"packed-shard-{sid:04d}"
                        shard_dir.mkdir(parents=True, exist_ok=True)
                        shard_res = exact_key_packer.pack_exact_keys(
                            shard_spec,
                            _iter_spilled_shard(spill_paths[sid]),
                            shard_dir,
                        )
                        verify_packer_return(shard_res, EXACT_KEY_PACKER_RETURN_KEYS, shard_dir, "ExactKeyPackerPort")
                        shard_digest = _tree_sha(shard_dir, {"dataset": alias, "shardId": sid, "table": entry_doc})
                        if not (folder / shard_digest).exists():
                            shard_dir.rename(folder / shard_digest)
                        shards_out.append({
                            "shardId": sid,
                            "index": shard_digest,
                            "rows": int(shard_res["rows"]),
                            "pinnedMetaBytes": int(shard_res["pinned_meta_bytes"]),
                        })
                        total_meta_bytes += int(shard_res["pinned_meta_bytes"])
                    digest = shards_out[0]["index"]
            entry_doc.update(
                shards=shards_out,
                index=digest,
                source=source_digest,
                rows=seen_rows,
                pinnedMetaBytes=total_meta_bytes,
            )
            exact_manifest.append(entry_doc)
            rebuilt_exact.append(alias)

    # Plane 3: CSR graph index with DDK-assigned dense u32 node IDs.
    if graph_packer is not None:
        excluded_from_graph = {
            route.dataset for route in routing_plan.routes
            if "olap_only" in route.planes
            or (route.dataset in explicit_aliases and "csr_graph" not in route.planes)
        }
        fed_links = [
            link
            for link in profile.get("relationships", ())
            if isinstance(link, Mapping)
            and isinstance(link.get("source"), Mapping)
            and link["source"].get("catalog") == name
        ]
        normalized_conduit_opt_out = {alias_map.get(ds, ds) for ds in active_policy.conduit_opt_out}
        named_conduits = {alias_map.get(ds, ds) for ds in active_policy.conduit_node_tables}
        thresholds = {alias_map.get(ds, ds): n for ds, n in active_policy.conduit_thresholds.items()}
        eff_block_shard_bytes = active_policy.max_block_shard_bytes
        if eff_block_shard_bytes is None and isinstance(graph_offer, Mapping):
            offer_shard_bytes = graph_offer.get("maxBlockShardBytes")
            if offer_shard_bytes is not None:
                _require(
                    type(offer_shard_bytes) is int
                    and MIN_BLOCK_SHARD_BYTES <= offer_shard_bytes <= DEFAULT_MAX_BLOCK_SHARD_BYTES,
                    f"maxBlockShardBytes must be an integer in [{MIN_BLOCK_SHARD_BYTES}, {DEFAULT_MAX_BLOCK_SHARD_BYTES}] "
                    f"(got {offer_shard_bytes!r}).",
                    "CATALOG-INDEX-POLICY",
                )
                eff_block_shard_bytes = offer_shard_bytes
        if active_policy.edge_cap > MAX_BLOCK_SHARDED_EDGE_CAP:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"edge_cap ({active_policy.edge_cap}) exceeds block-sharded ceiling ({MAX_BLOCK_SHARDED_EDGE_CAP}).",
            )
        if active_policy.edge_cap > DEFAULT_EDGE_CAP and eff_block_shard_bytes is None:
            raise CodedError(
                "CATALOG-INDEX-POLICY",
                f"edge_cap ({active_policy.edge_cap}) > {DEFAULT_EDGE_CAP} requires max_block_shard_bytes "
                "for block-sharded CSR output.",
            )
        node_tables, edge_specs = (
            resolve_graph_specs(
                catalog,
                public_by_alias,
                catalog_alias=name,
                federation_links=fed_links,
                include_external_stubs=active_policy.include_external_graph_stubs,
                edge_cap=active_policy.edge_cap,
                max_block_shard_bytes=eff_block_shard_bytes,
                edge_cap_opt_in=active_policy.edge_cap_opt_in,
                edge_counts=effective_edge_counts or None,
                graph_offer=graph_offer,
                excluded_datasets=excluded_from_graph,
                csr_exclude=active_policy.csr_exclude,
                list_columns=list_columns,
                conduit_in_rel_threshold=active_policy.conduit_in_rel_threshold,
                conduit_mode=active_policy.conduit_mode,
                conduit_opt_out=normalized_conduit_opt_out,
                conduit_node_tables=named_conduits,
                conduit_thresholds=thresholds,
            )
            if should_build_graph
            else ([], [])
        )
        if node_tables and edge_specs:
            public_cols_by_ds = {
                ds: {*cols, *list_columns.get(ds, ())} for ds, (_, cols) in public_by_alias.items()
            }
            declared_links = _edge_spec_lookup_map(catalog, fed_links)
            conduit_indices = (
                detect_conduit_node_indices(
                    node_tables,
                    edge_specs,
                    threshold=active_policy.conduit_in_rel_threshold,
                    opt_out=normalized_conduit_opt_out,
                    conduit_node_tables=named_conduits,
                    thresholds=thresholds,
                )
                if active_policy.conduit_mode == "fsgx_conduit"
                else frozenset()
            )
            conduit_node_datasets = sorted(
                nt.dataset for nt in node_tables if not nt.external and nt.node_index in conduit_indices
            )
            graph_conduit_datasets = conduit_node_datasets
            graph_edge_vis_guards = {
                node_tables[es.source_node].dataset
                for es in edge_specs
                if "visibility_rank" in (
                    *(item["field"] for item in (es.source_when["all"] if isinstance(es.source_when, Mapping) and "all" in es.source_when else (() if es.source_when is None else (es.source_when,)))),
                )
            } | {
                node_tables[es.target_node].dataset
                for es in edge_specs
                if not node_tables[es.target_node].external and "visibility_rank" in (
                    *(item["field"] for item in (es.target_when["all"] if isinstance(es.target_when, Mapping) and "all" in es.target_when else (() if es.target_when is None else (es.target_when,)))),
                )
            }
            graph_vis_guards = sorted(
                nt.dataset
                for nt in node_tables
                if not nt.external and (nt.dataset in visibility_guard_datasets or nt.dataset in graph_edge_vis_guards)
            )
            for ds in graph_vis_guards:
                _require(
                    "visibility_rank" in public_cols_by_ds[ds],
                    f"{ds} requires public visibility_rank column for graph guard.",
                    "CATALOG-GRAPH-INDEX",
                )
            required_graph_cols = graph_row_columns(
                node_tables, edge_specs, public_cols_by_ds, visibility_guard_datasets=graph_vis_guards,
            )
            graph_sources: dict[str, dict[str, Any]] = {}
            for nt in node_tables:
                if not nt.external:
                    node_meta, _ = public_by_alias[nt.dataset]
                    graph_sources[nt.dataset] = source_files(dict(node_meta), catalog, required_graph_cols[nt.dataset])
            graph_sources = _pin(graph_sources, files, max_bytes)
            node_tables_doc = [
                (
                    {
                        "nodeIndex": nt.node_index,
                        "external": True,
                        "catalog": nt.catalog,
                        "dataset": nt.dataset,
                        "key": list(nt.key_columns),
                    }
                    if nt.external
                    else {
                        "nodeIndex": nt.node_index,
                        "external": False,
                        "dataset": nt.dataset,
                        "datasetId": nt.dataset_id,
                        "versionId": nt.version_id,
                        "key": list(nt.key_columns),
                        "live": nt.live,
                        **({"label": nt.label} if nt.label else {}),
                        "edgeColumns": edge_state_columns(nt, edge_specs, public_cols_by_ds[nt.dataset]),
                    }
                )
                for nt in node_tables
            ]
            edge_types_doc = [
                {
                    "edgeTypeId": es.edge_type_id,
                    "id": es.edge_id,
                    "origin": es.origin,
                    "sourceNode": es.source_node,
                    "targetNode": es.target_node,
                    "sourceWhen": dict(es.source_when) if es.source_when is not None else None,
                    "targetWhen": dict(es.target_when) if es.target_when is not None else None,
                    "crossCatalogStub": es.cross_catalog_stub,
                    # A reader of a later release compares this with its own catalog.
                    "link": link_definition(declared_links[es.edge_id][0]),
                }
                for es in edge_specs
            ]
            files_read = {
                ds: {k: v for k, v in src.items() if k != "catalogSha256"}
                for ds, src in sorted(graph_sources.items())
            }
            graph_meta: dict[str, Any] = {
                "includeExternalStubs": active_policy.include_external_graph_stubs,
                "nodeTables": node_tables_doc,
                "edgeTypes": edge_types_doc,
                **({"conduitNodeTables": conduit_node_datasets} if conduit_node_datasets else {}),
                **({"visibilityGuardDatasets": graph_vis_guards} if graph_vis_guards else {}),
                **({"maxBlockShardBytes": eff_block_shard_bytes} if eff_block_shard_bytes is not None else {}),
            }
            graph_source_digest = _sha(_bytes({
                "format": V2_MANIFEST_SCHEMA,
                "plane": "graph",
                "engineId": graph_packer.engine_id,
                "capabilities": sorted(graph_packer.capabilities),
                "sentinelCodes": sorted(active_policy.sentinel_codes),
                "edgeCap": active_policy.edge_cap,
                "meta": graph_meta,
                "files": files_read,
            }))
            if kept_graph and kept_graph.get("source") == graph_source_digest and (folder / kept_graph["index"]).is_dir():
                if (
                    active_policy.edge_cap > DEFAULT_EDGE_CAP
                    or int(kept_graph.get("edges", 0)) > DEFAULT_EDGE_CAP
                ):
                    reverified_bs, reverified_fsgx_map = _verify_block_shards_with_fsgx(
                        folder / kept_graph["index"], kept_graph
                    )
                    _require(
                        "blockShards" in reverified_bs,
                        f"Cached graph output exceeding {DEFAULT_EDGE_CAP} edges must carry verified blockShards.",
                        "CATALOG-GRAPH-INDEX",
                    )
                    for fsgx_path, expected_csr_sha in reverified_fsgx_map.items():
                        _validate_fsgx_header(fsgx_path, expected_graph_sha=expected_csr_sha or None)
                graph_manifest = dict(kept_graph)
            else:
                with TemporaryDirectory(dir=folder, prefix=".building-graph-") as scratch:
                    scratch_path = Path(scratch)

                    def row_loader(alias: str, columns: list[str]) -> Iterator[dict[str, Any]]:
                        selected = [col for col in columns if col in public_cols_by_ds[alias]]
                        return cache.rows(graph_sources[alias], selected)

                    normalized_opt_in = {alias_map.get(ds, ds) for ds in active_policy.edge_cap_opt_in}
                    nodes, edges_iter = iter_graph_streams(
                        node_tables,
                        edge_specs,
                        row_loader,
                        include_external_stubs=active_policy.include_external_graph_stubs,
                        edge_cap=active_policy.edge_cap,
                        max_block_shard_bytes=eff_block_shard_bytes,
                        max_rows=max_rows,
                        edge_cap_opt_in=normalized_opt_in,
                        conduit_node_indices=conduit_indices,
                        sentinel_codes=active_policy.sentinel_codes,
                        visibility_guard_datasets=graph_vis_guards,
                    )
                    packed = scratch_path / "index"
                    packed.mkdir(parents=True, exist_ok=True)
                    pack_kwargs: dict[str, Any] = {}
                    if eff_block_shard_bytes is not None and _accepts_kwarg(
                        graph_packer.pack_graph, "max_block_shard_bytes"
                    ):
                        pack_kwargs["max_block_shard_bytes"] = eff_block_shard_bytes
                    graph_res = graph_packer.pack_graph(
                        catalog_id, node_tables, nodes, edge_specs, edges_iter, packed, **pack_kwargs
                    )
                    verify_packer_return(graph_res, GRAPH_PACKER_RETURN_KEYS, packed, "GraphIndexPackerPort")
                    fsgx_fields: dict[str, Any] = {}
                    block_shard_fields: dict[str, Any] = {}
                    packed_manifest_path = packed / str(graph_res["manifest_file"])
                    if packed_manifest_path.is_file():
                        packed_manifest = parse_json(packed_manifest_path.read_bytes())
                        if isinstance(packed_manifest, Mapping):
                            block_shard_fields, block_fsgx_map = _verify_block_shards_with_fsgx(
                                packed, packed_manifest
                            )
                            fsgx_fields = _verify_fsgx_sidecar(
                                packed, packed_manifest, allowed_block_fsgx=block_fsgx_map
                            )
                        else:
                            block_shard_fields, block_fsgx_map = _verify_block_shards_with_fsgx(packed, {})
                            fsgx_fields = _verify_fsgx_sidecar(packed, {}, allowed_block_fsgx=block_fsgx_map)
                    else:
                        block_shard_fields, block_fsgx_map = _verify_block_shards_with_fsgx(packed, {})
                        fsgx_fields = _verify_fsgx_sidecar(packed, {}, allowed_block_fsgx=block_fsgx_map)
                    if (
                        active_policy.edge_cap > DEFAULT_EDGE_CAP
                        or int(graph_res["edges"]) > DEFAULT_EDGE_CAP
                    ) and "blockShards" not in block_shard_fields:
                        raise CodedError(
                            "CATALOG-GRAPH-INDEX",
                            f"Graph output exceeding {DEFAULT_EDGE_CAP} edges must emit verified "
                            "graph_block_shards_v1 blockShards sidecar.",
                        )
                    digest = _tree_sha(packed, graph_meta)
                    if not (folder / digest).exists():
                        packed.rename(folder / digest)
                graph_manifest = {
                    "index": digest,
                    "source": graph_source_digest,
                    "nodes": int(graph_res["nodes"]),
                    "edges": int(graph_res["edges"]),
                    "pinnedDirBytes": int(graph_res["pinned_dir_bytes"]),
                    "pinnedNodeKeyMetaBytes": int(graph_res["pinned_node_key_meta_bytes"]),
                    "includeExternalStubs": active_policy.include_external_graph_stubs,
                    "nodeTables": node_tables_doc,
                    "edgeTypes": edge_types_doc,
                    **({"conduitNodeTables": conduit_node_datasets} if conduit_node_datasets else {}),
                    **({"visibilityGuardDatasets": graph_vis_guards} if graph_vis_guards else {}),
                    **fsgx_fields,
                    **block_shard_fields,
                }
                rebuilt_graph = True
            # Kept out of the source digest: a link the graph does without changes nothing in its files.
            graph_manifest["linksLeftOut"] = links_left_out(
                {edge_id: link for edge_id, (link, _) in declared_links.items()}, edge_specs)

    doc: dict[str, Any] = {
        "schema_version": V2_MANIFEST_SCHEMA,
        "catalog": catalog_id,
        "catalogSha256": catalog_sha,
        "engineId": engine_id,
        "capabilities": capabilities,
        "planes": {
            "search": search_manifest,
            "exactKeys": exact_manifest,
            "graph": graph_manifest,
        },
    }
    write_json_atomic(current, doc)
    return {
        **doc,
        "rebuilt": {
            "search": rebuilt_search,
            "exactKeys": rebuilt_exact,
            "graph": rebuilt_graph,
        },
        "skippedUnrepresented": list(routing_plan.skipped_unrepresented),
        "olapOnly": list(routing_plan.olap_only_tables),
        "conduitDatasets": (
            graph_conduit_datasets
            if graph_conduit_datasets is not None
            else list(routing_plan.conduit_datasets)
        ),
    }

