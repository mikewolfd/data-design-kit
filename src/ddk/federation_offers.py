"""Check what a federation offers beyond its links: views that combine two catalogs, and tables other sites may read."""

from __future__ import annotations

from collections.abc import Mapping
import re
from typing import Any

from .combined_view import CombinedView
from .documents import CodedError

_MOST = 24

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
