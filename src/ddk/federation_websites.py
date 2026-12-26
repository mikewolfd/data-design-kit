"""Check the public website a federation states for a catalog: its address, and how the site describes itself."""

from __future__ import annotations

import re
from collections.abc import Collection
from typing import Any

from .documents import CodedError
from .publication import _validate_external_http_url

_LONGEST = {"title": 100, "description": 300}
_ADDRESSES = ("url", "logo")
# A name in a description that leads to its own site: [name](https://…).
_LINKED = re.compile(r"\[([^\[\]]+)\]\(([^()\s]+)\)")


def _require(condition, message):
    if not condition:
        raise CodedError("CATALOG-FEDERATION", f"Invalid websites: {message}")


def _address(value, where):
    _require(isinstance(value, str) and value.startswith("https://"), f"{where} must be a public HTTPS address")
    _validate_external_http_url(value)


def check_websites(websites: Any, catalogs: Collection[str]) -> dict[str, dict[str, str]]:
    """Return the stated websites, or refuse the first that is misshapen. Nothing is fetched."""
    _require(isinstance(websites, dict), "expected one entry per catalog registration")
    owners: dict[str, str] = {}
    for name, site in websites.items():
        _require(name in catalogs, f"no catalog is registered as {name}")
        _require(isinstance(site, dict) and {"url", "title"} <= set(site) <= {*_ADDRESSES, *_LONGEST},
                 f"{name} needs a url and title, and may have a description and logo")
        for field in _ADDRESSES:
            if field in site:
                _address(site[field], f"{name}.{field}")
        for field, longest in _LONGEST.items():
            if field in site:
                text = site[field]
                _require(isinstance(text, str) and text.strip() and len(text) <= longest,
                         f"{name}.{field} must be text of at most {longest} characters")
        for linked, address in _LINKED.findall(site.get("description", "")):
            _address(address, f"{name}.description, at {linked},")
        # A foaf:homepage identifies one thing, so two catalogs can't share it.
        first = owners.setdefault(site["url"], name)
        _require(first == name, f"{first} and {name} state the same website")
    return websites


def homepage(site: dict[str, str]) -> dict[str, Any]:
    """The website in the terms DCAT 3 uses for a catalog's homepage."""
    page: dict[str, Any] = {"@id": site["url"], "@type": "foaf:Document", "dct:title": site["title"]}
    if "description" in site:
        page["dct:description"] = _LINKED.sub(r"\1", site["description"])
    if "logo" in site:
        page["foaf:logo"] = {"@id": site["logo"]}
    return page
