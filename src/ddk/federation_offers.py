"""Check what a federation offers beyond its links: views that combine two catalogs, tables other sites may read, and row search."""

from __future__ import annotations

from collections.abc import Mapping
import re
from typing import Any

from .combined_view import CombinedView
from .documents import CodedError

_MOST = 24
# Every search reads the index of each table, so more tables cost more.
_SEARCHED = 12

Tables = Mapping[tuple[str, str], tuple[Any, Any]]


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", message)


def resolve_views(views: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return the combined views whose tables are public, and a sentence about each of the others."""
    _require(isinstance(views, list) and len(views) <= _MOST, f"combinedViews must be a list of at most {_MOST}")
    kept, missing, seen = [], [], set()
    for definition in views:
        view = CombinedView(definition)
        _require(view.name not in seen, f"Repeated combined view {view.name}")
        seen.add(view.name)
        gone = sorted(f"{catalog}/{dataset}" for catalog, datasets in view.inputs.items() for dataset in datasets
                      if (catalog, dataset) not in tables)
        if gone:
            missing.append(f"combined view {view.name}: no public table {', '.join(gone)}")
        else:
            kept.append(definition)
    return kept, missing


def resolve_feeds(feeds: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return the feeds with only the tables still read from the reviewed file, and a sentence about each other one."""
    _require(isinstance(feeds, list) and len(feeds) <= _MOST, f"feeds must be a list of at most {_MOST}")
    kept, missing, seen = [], [], set()
    for feed in feeds:
        _require(isinstance(feed, Mapping) and set(feed) == {"catalog", "origin", "tables"}
                 and isinstance(feed["catalog"], str) and isinstance(feed["origin"], str)
                 and re.fullmatch(r"https://[a-z0-9.-]+(:[0-9]{1,5})?", feed["origin"]),
                 "A feed needs a catalog, the HTTPS origin that may read it, and tables")
        _require(feed["catalog"] not in seen, f"Repeated feed for {feed['catalog']}")
        seen.add(feed["catalog"])
        _require(isinstance(feed["tables"], list) and 0 < len(feed["tables"]) <= _MOST,
                 f"A feed needs from 1 to {_MOST} tables")
        shown, named = [], set()
        for table in feed["tables"]:
            _require(isinstance(table, Mapping) and set(table) == {"dataset", "location"}
                     and all(isinstance(v, str) for v in table.values()) and table["location"].startswith("https://"),
                     "A feed's table needs a dataset and its HTTPS location")
            _require(table["dataset"] not in named, f"Repeated table {table['dataset']} in a feed")
            named.add(table["dataset"])
            node, _ = tables.get((feed["catalog"], table["dataset"]), ({}, None))
            if node.get("sourceMode") == "live_external" and node.get("location") == table["location"]:
                shown.append(table)
            else:
                missing.append(f"feed: {feed['catalog']}/{table['dataset']} is not a public live file at {table['location']}")
        if shown:
            kept.append({**feed, "tables": shown})
    return kept, missing


def resolve_row_search(searches: Any, tables: Tables) -> tuple[list[Any], list[str]]:
    """Return the row searches with only the tables whose columns are all public, and a sentence about each other one."""
    _require(isinstance(searches, list) and len(searches) <= _MOST, f"rowSearch must be a list of at most {_MOST}")
    kept, missing, seen = [], [], set()
    for search in searches:
        _require(isinstance(search, Mapping) and set(search) == {"catalog", "url", "tables"}
                 and isinstance(search["catalog"], str) and isinstance(search["url"], str)
                 and re.fullmatch(r"https://[a-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~-]+)+", search["url"]),
                 "A row search needs a catalog, the HTTPS address that answers for it, with a path, and tables")
        _require(search["catalog"] not in seen, f"Repeated row search for {search['catalog']}")
        seen.add(search["catalog"])
        _require(isinstance(search["tables"], list) and 0 < len(search["tables"]) <= _SEARCHED,
                 f"A row search needs from 1 to {_SEARCHED} tables")
        shown, named = [], set()
        for table in search["tables"]:
            _require(isinstance(table, Mapping) and {"dataset", "title", "text"} <= set(table)
                     <= {"dataset", "title", "text", "date", "link"}
                     and all(isinstance(v, str) and v for k, v in table.items() if k != "text")
                     and isinstance(table["text"], list) and len(table["text"]) <= _MOST
                     and all(isinstance(v, str) and v for v in table["text"]),
                     f"A row search's table needs a dataset, its title column and a list of at most {_MOST} text columns, "
                     "and may have a date and a link column")
            _require(table["dataset"] not in named, f"Repeated table {table['dataset']} in a row search")
            named.add(table["dataset"])
            node, public = tables.get((search["catalog"], table["dataset"]), ({}, ()))
            gone = sorted(set(searched_columns(table)) - set(public))
            if node.get("alias") != table["dataset"]:
                missing.append(f"row search: no public table {search['catalog']}/{table['dataset']}")
            elif gone:
                missing.append(f"row search: {search['catalog']}/{table['dataset']} has no public column {', '.join(gone)}")
            else:
                shown.append(table)
        if shown:
            kept.append({**search, "tables": shown})
    return kept, missing


def searched_columns(table: Mapping[str, Any]) -> list[str]:
    """The columns a row search shows from one table, without its key."""
    return list(dict.fromkeys([table["title"], *table["text"], *(table[k] for k in ("date", "link") if k in table)]))
