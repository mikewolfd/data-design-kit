"""The public website a federation states for a catalog: what is accepted, and where the manifest puts it."""

import json

import pytest

from ddk.federation import build_federation
from ddk.federation_websites import check_websites
from test_federation import federation  # noqa: F401
from test_federation_picks import _manifest

SITE = {"url": "https://works.example/", "title": "Works", "description": "Find a work.",
        "logo": "https://works.example/logo.svg"}


def test_a_website_reaches_the_manifest_its_dcat_entry_and_the_pinned_profile(federation):  # noqa: F811
    profile, peers, _ = federation
    files = build_federation({**profile, "websites": {"works": SITE}}, peers)
    manifest = _manifest(files)
    assert manifest["websites"] == {"works": SITE}
    pages = {entry["@id"]: entry.get("foaf:homepage") for entry in manifest["dcat:catalog"]}
    assert pages == {
        profile["catalogs"]["authors"]["id"]: None,
        profile["catalogs"]["works"]["id"]: {
            "@id": SITE["url"], "@type": "foaf:Document", "dct:title": "Works",
            "dct:description": "Find a work.", "foaf:logo": {"@id": SITE["logo"]},
        },
    }
    assert manifest["@context"]["foaf"] == "http://xmlns.com/foaf/0.1/"
    pinned = json.loads(next(v for k, v in files.items() if k.endswith("/profile.json")))
    assert pinned["websites"] == {"works": SITE}


def test_a_name_in_a_description_can_link_and_dcat_gets_the_words_alone(federation):  # noqa: F811
    profile, peers, _ = federation
    site = {**SITE, "description": "By [Printers](https://printers.example/) and friends."}
    manifest = _manifest(build_federation({**profile, "websites": {"works": site}}, peers))
    assert manifest["websites"]["works"] == site
    said = [entry["foaf:homepage"]["dct:description"] for entry in manifest["dcat:catalog"] if "foaf:homepage" in entry]
    assert said == ["By Printers and friends."]


def test_a_federation_without_websites_is_published_as_before(federation):  # noqa: F811
    profile, peers, _ = federation
    manifest = _manifest(build_federation(profile, peers))
    assert "websites" not in manifest and "foaf" not in manifest["@context"]


@pytest.mark.parametrize("websites", [
    [], {"gone": SITE}, {"works": "https://works.example/"}, {"works": {"url": SITE["url"]}},
    {"works": {**SITE, "note": "x"}}, {"works": {**SITE, "title": " "}}, {"works": {**SITE, "description": "x" * 301}},
    {"works": {**SITE, "url": "http://works.example/"}}, {"works": {**SITE, "logo": "data:image/svg+xml,x"}},
    {"works": {**SITE, "url": "https://user@works.example/"}},
    {"works": {**SITE, "description": "By [Printers](http://printers.example/)."}},
    {"works": SITE, "authors": SITE},
])
def test_a_misshapen_website_is_refused(websites):
    with pytest.raises(ValueError):
        check_websites(websites, {"works", "authors"})
