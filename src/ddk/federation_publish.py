"""Publish verified federation metadata through the same conditional storage port as catalogs."""

from collections.abc import Callable
from hashlib import sha256
from typing import Any
from urllib.parse import urlsplit

from .catalog_access import CatalogError
from .documents import parse_json
from .federation import (
    _https,
    _require,
    build_federation,
    require_public_endpoints,
    is_federation_asset_key as is_federation_asset_key,
)
from .platform import ObjectStoragePort
from .publication import (POINTER_SCHEMA_VERSION, ExpectedPointer, _canonical_json_bytes,
                          _check_live_pointer_cas, federation_link)


def _key(url):
    _require(
        isinstance(url, str)
        and not any(c in url for c in ("\\", "?", "#"))
        and not any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url),
        "Expected an unambiguous public object key",
    )
    path = urlsplit(_https(url)).path
    _require(path.startswith("/") and all(p not in ("", ".", "..") for p in path[1:].split("/"))
             and "%" not in path and "\\" not in path, "Expected an unambiguous public object key")
    return path[1:]


def _verify(data, digest):
    _require(sha256(data).hexdigest() == digest, "Federation readback digest mismatch")
    return data


def _select(storage, key, data, etag):
    storage.put_bytes(key, data, content_type="application/json", if_match=etag, if_none_match=etag is None)
    _require(storage.get_bytes(key) == data, "Selected pointer readback failed")


def publish_federation(
    profile: dict[str, Any],
    peers: dict[str, Any],
    *,
    storage: ObjectStoragePort,
    expected_pointer: ExpectedPointer,
    read_public: Callable[[str], bytes],
) -> dict[str, Any]:
    """Publish immutable objects first. read_public(url) returns anonymous HTTPS response bytes."""
    return _publish_files(profile["id"], build_federation(profile, peers), storage=storage,
                          expected_pointer=expected_pointer, read_public=read_public)


def _publish_files(base, files, *, storage, expected_pointer, read_public, before_select=None):
    """Use the same candidate bytes that passed the record checks."""
    _require(isinstance(expected_pointer, ExpectedPointer) and expected_pointer.kind in ("absent", "present"),
             "An explicit pointer precondition is required")
    key = _key(base + "current.json")
    prior, etag = _check_live_pointer_cas(storage, key, expected_pointer=expected_pointer)
    if prior:
        old = parse_json(prior)
        _require(old.get("schema_version") == "ddk-federation-pointer-v1" and old.get("id") == base,
                 "Refusing to replace another publisher's pointer")
    pointer = files["current.json"]
    selected = parse_json(pointer)
    federation = parse_json(files[selected["federation"]["url"].removeprefix(base)])
    require_public_endpoints(federation)
    for path, data in files.items():
        if path.rsplit("/", 1)[-1] == "profile.json":
            require_public_endpoints(parse_json(data))
    for member in federation["catalogs"].values():
        _verify(read_public(member["lockUrl"]), member["lockSha256"])
        _verify(read_public(member["url"]), member["catalogSha256"])
    for path, data in files.items():
        if path == "current.json":
            continue
        url = base + path
        obj_key = _key(url)
        content_type = "application/json" if path.endswith(".json") else "text/plain; charset=utf-8"
        already_present = False
        if path.startswith("objects/"):
            try:
                head = storage.head_object(obj_key)
                already_present = head.get("size") == len(data)
            except CatalogError as exc:
                if exc.code != "CATALOG-OBJECT-MISSING":
                    raise
        if not already_present:
            try:
                storage.put_bytes(obj_key, data, content_type=content_type, if_none_match=True)
            except CatalogError as exc:
                if exc.code != "CATALOG-REMOTE-CONFLICT":
                    raise
        _require(storage.get_bytes(obj_key) == data and read_public(url) == data,
                 f"Immutable object readback failed for {path}")
    if before_select:
        before_select()
    if prior != pointer:
        _select(storage, key, pointer, etag)
    _require(read_public(base + "current.json") == pointer, "Public federation pointer readback failed")
    return selected


def link_member(current_url: str, federation_url: str, *, storage: ObjectStoragePort,
                expected_pointer: ExpectedPointer, read_public: Callable[[str], bytes]) -> dict[str, Any]:
    """Add discovery to a selected member only when the public federation pins its exact catalog."""
    _require(isinstance(expected_pointer, ExpectedPointer) and expected_pointer.kind == "present",
             "Expected the exact existing catalog pointer")
    key = _key(current_url)
    original, etag = _check_live_pointer_cas(storage, key, expected_pointer=expected_pointer)
    doc = parse_json(original)
    _require(doc.get("schema_version") == POINTER_SCHEMA_VERSION and current_url.endswith("/current.json")
             and read_public(current_url) == original, "Expected active public catalog pointer")
    link = federation_link(federation_url)
    _require(doc.get("federation", link) == link, "Catalog already advertises a different federation")
    selected = parse_json(read_public(federation_url))
    _require(selected.get("schema_version") == link["type"] and selected["id"] + "current.json" == federation_url,
             "Invalid federation selection")
    ref = selected["federation"]
    _require(selected["release_id"] == ref["sha256"]
             and ref["url"] == selected["id"] + "releases/" + ref["sha256"] + "/federation.json",
             "Inconsistent federation release URL or digest")
    raw = _verify(read_public(_https(ref["url"])), ref["sha256"])
    manifest = parse_json(raw)
    _require(len(raw) == ref["size"] and manifest["@id"] == selected["id"], "Wrong federation manifest")
    names = [m for m in manifest["catalogs"].values() if m["current"] == current_url]
    _require(len(names) == 1 and manifest.get("schema_version") == "ddk-federation-v1",
             "Catalog is not a unique member of this federation")
    pin = doc["release_manifest"]
    release = parse_json(_verify(storage.get_bytes(pin["remote_key"]), pin["sha256"]))
    _require(doc["release_id"] == release["release_id"], "Selected release changed")
    artifacts = {a["name"]: a for a in release["catalog_artifacts"]}
    for filename, field in (("catalog.ddk.json", "catalogSha256"), ("catalog.lock.json", "lockSha256")):
        _require(artifacts[filename]["sha256"] == names[0][field], "Federation pins a different catalog release")
    updated = _canonical_json_bytes({**doc, "federation": link})
    if "federation" not in doc:
        _select(storage, key, updated, etag)
        _require(read_public(current_url) == updated, "Public discovery link readback failed")
    return link
