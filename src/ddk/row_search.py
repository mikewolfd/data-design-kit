"""The indexes behind a site's row search: a catalog's chosen tables, each packed by the search engine you supply.

Each row becomes one short document. Every table has its own index, so a large table can't crowd out the rows of a
small one, and a new release rebuilds only the tables that changed.
`viewer/search-server/rows.ts` reads these documents and must split words the same way.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
import datetime
from importlib import import_module
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from typing import Any
import unicodedata

from .documents import CodedError, json_dumps, parse_json
from .federation import _bytes, _catalog_index
from .federation_offers import resolve_row_search, searched_columns
from .indexed_view import PublicFiles, _parts, _pin, _sha, source_files
from .locks import write_json_atomic

FORMAT = "ddk-row-search-v1"
_LONGEST = 8_000
_SAFE_INTEGER = 2**53 - 1
_WORD = re.compile(r"[^\W_]+")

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
        plain = _WORD.findall(_fold(token))
        if not token.isascii():
            found.update(dict.fromkeys(plain))
        if len(plain) > 1 and any(c.isdigit() for c in token) and len(token) <= 64:
            found["".join(plain)] = None
    return " ".join(found)


def _text(value: Any) -> str:
    _require(not isinstance(value, bytes | list | dict), "Row search reads text, numbers and dates. Choose other columns")
    return "" if value is None else " ".join(str(value).split())


def _key(value: Any) -> str | int:
    if isinstance(value, datetime.date) and not isinstance(value, datetime.datetime):
        return value.isoformat()
    _require(isinstance(value, str) or type(value) is int and abs(value) <= _SAFE_INTEGER,
             "Row search needs keys that are text, dates or whole numbers. Leave out this table")
    return value


def _document(row: Mapping[str, Any], table: Mapping[str, Any], key: list[str]) -> tuple[str, bool]:
    keys = [_key(row[name]) for name in key]
    title = _text(row[table["title"]])
    body = " · ".join(filter(None, (_text(row[name]) for name in table["text"])))
    long = len(title) + len(body) > _LONGEST
    title = title[:_LONGEST]
    body = body[:_LONGEST - len(title)]
    more = [_text(row[table[name]]) if name in table else "" for name in ("date", "link")]
    spellings = other_spellings(" ".join([*map(str, keys), title, body]))
    return json_dumps([keys, title, body, *more, spellings]), long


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
    resolved, missing = resolve_row_search(entries, index)
    _require(not missing, "; ".join(missing))

    files = files or PublicFiles()
    tables, sources, wanted = [], {}, {}
    for table in resolved[0]["tables"]:
        alias = table["dataset"]
        node, public = index[name, alias]
        key = _key_columns(catalogs[name], alias, public)
        wanted[alias] = list(dict.fromkeys([*key, *searched_columns(table)]))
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
        # The catalog's own digest changes with every release, so a table that stayed the same must not depend on it.
        files_read = {k: v for k, v in sources[alias].items() if k != "catalogSha256"}
        source = _sha(_bytes({"format": FORMAT, "table": table, "files": files_read}))
        old = kept.get(source)
        if old and (folder / old["index"]).is_dir():
            table.update(old)
            continue
        with TemporaryDirectory(dir=folder, prefix=".building-") as scratch:
            documents: list[str] = []
            cut = 0
            for _, path, fixed in _parts(files, sources[alias], Path(scratch), {}, alias, max_bytes):
                for row in _rows(path, wanted[alias], fixed):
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


def _file_sha(path: Path) -> str:
    from hashlib import file_digest

    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()
