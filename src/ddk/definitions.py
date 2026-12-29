"""Bounded local ODCS definition resolution with source-level provenance."""

from __future__ import annotations

from collections.abc import Iterable
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TYPE_CHECKING
from urllib.parse import unquote, urlsplit

from .documents import DocumentError, ResourceLimit, json_pointer, parse_json, resolve_path, validate_document
from .results import location

if TYPE_CHECKING:
    from .documents import Document

# Local interpretation of the Data Contract CLI 34b12923 behavior. DDK owns
# path admission, strict JSON, exact values, resolution bounds and provenance.
REFERENCE_PRECEDENCE = ("semantics", "semantic", "definition", "businessDefinition")
LOCAL_SUFFIXES = {".json", ".yaml", ".yml"}
LOCAL_FIELDS = {"id", "name", "authoritativeDefinitions", "properties", "items"}

# Comparable dataset and product status vocabulary (WP-15 item 5, DDK-POLICY-009).
PINNED_STATUSES = ("proposed", "draft", "active", "deprecated", "retired")
PINNED_STATUS_SET = frozenset(PINNED_STATUSES)

STATUS_DEFINITIONS = {
    "proposed": "Envisioned or submitted for design review; no contract commitment or stable interface.",
    "draft": "In active development or trial; interface may change and is not intended for operational production use.",
    "active": "Available and supported for production use under its declared contract or data product interface.",
    "deprecated": "Planned for retirement; supported only for transition and consumers should migrate to alternatives.",
    "retired": "No longer maintained or supported; must not be used for new dependencies.",
}


def remote_reference(reference: str) -> bool:
    """True when Data Contract CLI would fetch the link rather than read a local file."""
    try:
        url = urlsplit(reference)
    except ValueError:
        return False
    return bool(url.netloc) or (url.scheme not in {"", "file"}) or (
        not url.fragment and Path(url.path).suffix.lower() not in LOCAL_SUFFIXES)


def inline_references(document: Document) -> bool:
    """A document opts its remote links into resolution, like Data Contract CLI's --inline-references."""
    return any(entry.get("vendor") == "ddk" and entry.get("property") == "inlineReferences" and entry.get("value") is True
               for entry in document.value.get("customProperties", ()))


def field_label(path: Iterable[dict[str, Any]]) -> str:
    """Quote literal names so a field named 'a.b' differs from two nested fields."""
    return "".join(f"[{part['field']!r}]" if "field" in part else "[]" for part in path)


def select_named(
    values: Iterable[dict[str, Any]],
    wanted: str,
    code: str = "REF-DATASET",
) -> tuple[int, dict[str, Any]]:
    matches = [(index, value) for index, value in enumerate(values) if value.get("id") == wanted]
    if not matches:
        matches = [(index, value) for index, value in enumerate(values) if value.get("name") == wanted]
    if not matches:
        raise DocumentError(f"{code}-MISSING", f"No object matches {wanted!r}.")
    if len(matches) != 1:
        raise DocumentError(f"{code}-AMBIGUOUS", f"Multiple objects match {wanted!r}.")
    return matches[0]


def fragment_property(document: dict[str, Any], fragment: str) -> tuple[dict[str, Any], tuple[str | int, ...]]:
    """Resolve the upstream named fragment to its original JSON Pointer."""
    parts = [unquote(part) for part in fragment.split("/") if part]
    if len(parts) < 4 or parts[0] != "schema":
        raise DocumentError("REF-DEFINITION-FRAGMENT", "The fragment must start with schema and end at a property.")
    index, node = select_named(document.get("schema", []), parts[1], "REF-DEFINITION-FRAGMENT")
    pointer = ("schema", index)
    offset = 2
    while offset < len(parts):
        kind = parts[offset]
        if kind == "items" and "items" in node:
            node = node["items"]
            pointer += ("items",)
            offset += 1
        elif kind == "properties" and offset + 1 < len(parts):
            index, node = select_named(node.get("properties", []), parts[offset + 1], "REF-DEFINITION-FRAGMENT")
            pointer += ("properties", index)
            offset += 2
        else:
            raise DocumentError("REF-DEFINITION-FRAGMENT", "The named property or array item does not exist.")
    return node, pointer


def duplicate_properties(
    properties: Iterable[dict[str, Any]],
    pointer: tuple[str | int, ...],
) -> list[tuple[str, str, tuple[str | int, ...]]]:
    """Find ambiguous names and IDs within each interpreted property list."""
    diagnostics = []
    ids = set()
    names = set()
    for index, prop in enumerate(properties):
        for key, seen in (("name", names), ("id", ids)):
            name = prop.get(key)
            if name is not None and name in seen:
                diagnostics.append((key, name, (*pointer, index, key)))
            if name is not None:
                seen.add(name)
        diagnostics.extend(duplicate_properties(prop.get("properties", []), (*pointer, index, "properties")))
        items = prop.get("items")
        item_pointer = (*pointer, index, "items")
        while isinstance(items, dict):
            diagnostics.extend(duplicate_properties(items.get("properties", []), (*item_pointer, "properties")))
            items = items.get("items")
            item_pointer += ("items",)
    return diagnostics


def enum_values(prop: dict[str, Any]) -> list[Any] | None:
    if prop.get("enum"):
        return [entry["value"] for entry in prop["enum"] if entry["value"] is not None]
    legacy = (prop.get("logicalTypeOptions") or {}).get("enum")
    if not isinstance(legacy, list) or not legacy:
        legacy = None
        for item in prop.get("customProperties", []):
            if item.get("property") != "enum":
                continue
            candidate = item.get("value")
            if isinstance(candidate, str):
                try:
                    candidate = parse_json(candidate.encode())
                except (DocumentError, ResourceLimit):
                    continue
            if isinstance(candidate, list) and candidate:
                legacy = candidate
                break
    if legacy is None:
        for quality in prop.get("quality", []):
            values = quality.get("arguments", {}).get("validValues")
            if quality.get("metric") == "invalidValues" and isinstance(values, list) and values:
                legacy = values
                break
    return None if legacy is None else [value for value in legacy if value is not None]


@dataclass(frozen=True)
class DefinitionSource:
    path: Path
    sha256: str
    pointer: str
    fragment: str = ""

    def record(self) -> dict[str, Any]:
        return {"path": str(self.path), "sha256": self.sha256, "pointer": self.pointer,
                **({"fragment": self.fragment} if self.fragment else {})}


@dataclass(frozen=True)
class EffectiveProperty:
    value: dict
    provenance: dict
    references: tuple


class RemoteDefinition(DocumentError):
    pass


def definition_target(
    source: Path, reference: str, permitted_roots: Iterable[Path], pointer: str = "",
) -> tuple[Path, str]:
    """Apply the same local path rules to inheritance and registered concept links."""
    try:
        url = urlsplit(reference)
    except ValueError as exc:
        raise DocumentError("REF-DEFINITION-FRAGMENT", "Invalid shared definition reference.", pointer) from exc
    if remote_reference(reference):
        raise RemoteDefinition("REF-DEFINITION-REMOTE", "Remote shared definition resolution is unavailable offline.", pointer)
    if url.scheme or url.query:
        raise DocumentError("REF-PATH-SCHEME", "Shared definitions must use a local path without a file scheme or query.", pointer)
    if not url.path or ("#" in reference and not url.fragment):
        raise DocumentError("REF-DEFINITION-FRAGMENT", "A named fragment must include both its file and property.", pointer)
    return resolve_path(source, unquote(url.path), permitted_roots), url.fragment


class DefinitionResolver:
    def __init__(self, read, permitted_roots, max_depth):
        self.read = read
        self.permitted_roots = permitted_roots
        self.max_depth = max_depth
        self.cache = {}

    def resolve(
        self,
        prop: dict[str, Any],
        document: Document,
        parts: tuple[str | int, ...],
        active: tuple[tuple[Path, str], ...] = (),
    ) -> EffectiveProperty:
        """Resolve one property. Relative sources retain their declaring file."""
        source = (document.path, json_pointer(parts))
        if source in active:
            raise DocumentError("REF-DEFINITION-CYCLE", "Shared definition references form a cycle.", source[1])
        if len(active) > self.max_depth:
            raise ResourceLimit(f"Shared definition reference depth exceeds {self.max_depth}.")
        if source in self.cache:
            return self.cache[source]

        effective = deepcopy(prop)
        provenance = {}
        references = []
        for key in prop:
            provenance[(key,)] = {"source": location(document.path, json_pointer((*parts, key)))}
        for key in prop.get("logicalTypeOptions") or {}:
            provenance[("logicalTypeOptions", key)] = {
                "source": location(document.path, json_pointer((*parts, "logicalTypeOptions", key)))
            }

        for index, member in enumerate(prop.get("properties", [])):
            resolved = self.resolve(member, document, (*parts, "properties", index), active)
            effective["properties"][index] = resolved.value
            references.extend(resolved.references)
            provenance.update({("properties", index, *key): value for key, value in resolved.provenance.items()})
        if "items" in prop and isinstance(prop["items"], dict):
            resolved = self.resolve(prop["items"], document, (*parts, "items"), active)
            effective["items"] = resolved.value
            references.extend(resolved.references)
            provenance.update({("items", *key): value for key, value in resolved.provenance.items()})

        # Remote links are documentation unless the declaring document opts in;
        # an opted-in remote definition stays unresolved offline.
        links = prop.get("authoritativeDefinitions", [])
        follow_remote = inline_references(document)
        reference = next((link["url"] for kind in REFERENCE_PRECEDENCE for link in links
                          if link.get("type") == kind and link.get("url")
                          and (follow_remote or not remote_reference(link["url"]))), None)
        if reference:
            target_doc, target_prop, target_parts, fragment = self._follow(document, reference, parts)
            resolved = self.resolve(target_prop, target_doc, target_parts, (*active, source))
            references.append(DefinitionSource(target_doc.path, target_doc.sha256, json_pointer(target_parts), fragment))
            references.extend(resolved.references)
            inline_enum = enum_values(prop) is not None
            for key, value in resolved.value.items():
                if key in LOCAL_FIELDS:
                    continue
                if key == "enum" and inline_enum and key not in prop:
                    for enum_key in ("logicalTypeOptions", "customProperties", "quality"):
                        if enum_key in prop and enum_values({enum_key: prop[enum_key]}) is not None:
                            provenance[(enum_key,)]["overrides"] = resolved.provenance[(key,)]["source"]
                            break
                    continue
                if key == "logicalTypeOptions" and value:
                    effective[key] = {**value, **(prop.get(key) or {})}
                    for option in value:
                        subkey = (key, option)
                        inherited = resolved.provenance[subkey]
                        if subkey not in provenance:
                            provenance[subkey] = inherited
                        else:
                            provenance[subkey]["overrides"] = inherited["source"]
                    provenance.setdefault((key,), resolved.provenance[(key,)])
                    continue
                if key not in prop:
                    effective[key] = value
                    provenance[(key,)] = resolved.provenance[(key,)]
                else:
                    provenance[(key,)]["overrides"] = resolved.provenance[(key,)]["source"]

        result = EffectiveProperty(effective, provenance, tuple(dict.fromkeys(references)))
        self.cache[source] = result
        return result

    def _follow(self, document, reference, parts):
        pointer = json_pointer((*parts, "authoritativeDefinitions"))
        target, fragment = definition_target(document.path, reference, self.permitted_roots, pointer)
        try:
            target_doc = self.read(target)
        except FileNotFoundError as exc:
            raise DocumentError("REF-DEFINITION-MISSING", "The local shared definition file does not exist.", pointer) from exc
        issues = validate_document(target_doc.value, "dataset" if fragment else "definition")
        if issues:
            raise DocumentError("REF-DEFINITION-INVALID", f"The referenced definition is invalid at {issues[0].pointer or '/'}.", pointer)
        if fragment:
            target_prop, target_parts = fragment_property(target_doc.value, fragment)
        else:
            target_prop, target_parts = target_doc.value, ()
        return target_doc, target_prop, target_parts, fragment
