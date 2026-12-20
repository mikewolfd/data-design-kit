"""Build deterministic, content-addressed cross-stack ontology slices for a DDK federation."""

import json
import re

from .documents import json_dumps

INDEX_SCHEMA_VERSION = "ddk-federation-ontology-index-v1"
SLICE_SCHEMA_VERSION = "ddk-federation-ontology-slice-v1"
TARGET_SLICE_BYTES = 240 * 1024
MAX_SLICE_BYTES = 256 * 1024

LAYER_ORDER = ("original", "source", "extracted", "linked", "answers")
_LAYER_SET = frozenset(LAYER_ORDER)
_SNAKE_CASE_RE = re.compile(r"^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$")
_TITLE_CLAUSE_RE = re.compile(r"[:\u2014\u2013]")
_EXTRACTED_ALIAS_RE = re.compile(r"(section|reading|extract|chunk|heading|segment|body)", re.IGNORECASE)
_SAFE_REG_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def _bytes(value):
    return (json_dumps(value, compact=True) + "\n").encode("utf-8")


def _words(text: str) -> str:
    return text.replace("_", " ").replace("-", " ")


def _title_of(dataset: dict) -> str:
    alias = dataset["alias"]
    title = dataset.get("title") or ""
    supplied = title or alias
    if _SNAKE_CASE_RE.fullmatch(supplied):
        label = supplied.replace("_", " ")
        return label[0].upper() + label[1:]
    if title and len(title.strip()) > 80:
        trimmed = title.strip()
        clause = _TITLE_CLAUSE_RE.split(trimmed, maxsplit=1)[0].strip()
        if 3 <= len(clause) <= 64:
            return clause
        fallback = _words(alias).strip()
        if fallback:
            return fallback[0].upper() + fallback[1:]
        return f"{trimmed[:64].rstrip()}\u2026"
    return title or _words(alias)


def _normalize_dataset_ref(ref: str) -> str:
    return ref[1:] if ref.startswith("/") else ref


def _downstream_datasets(catalog: dict) -> set[str]:
    datasets = catalog.get("datasets", ())
    aliases = {ds["alias"]: ds for ds in datasets}
    ids = {ds["id"]: ds for ds in datasets}
    downstream = set()
    for recipe in catalog.get("recipes", ()):
        result_dataset = recipe.get("resultDataset")
        if not result_dataset:
            continue
        for inp in (recipe.get("inputs") or {}).values():
            if not isinstance(inp, str):
                continue
            for ds in (aliases.get(_normalize_dataset_ref(inp)), ids.get(inp)):
                if ds and result_dataset != ds["alias"] and result_dataset != ds["id"]:
                    downstream.add(ds["id"])
    for production in catalog.get("productions", ()):
        outputs = set(production.get("outputs", ()))
        for inp in production.get("inputs", ()):
            ds = aliases.get(inp)
            if ds and len(outputs) > (int(ds["alias"] in outputs) + int(ds["id"] in outputs)):
                downstream.add(ds["id"])
    return downstream


def _dataset_layer(dataset: dict, fed_downstream: bool) -> str:
    alias = dataset["alias"]
    prefix = alias.split("/", 1)[0] if "/" in alias else ""
    if prefix in _LAYER_SET:
        return prefix
    contract = dataset.get("contract") or {}
    explicit_tags = [*(dataset.get("tags") or ()), *(contract.get("tags") or ())]
    for tag in explicit_tags:
        if isinstance(tag, str) and tag.startswith("layer:"):
            candidate = tag[len("layer:"):]
            if candidate in _LAYER_SET:
                return candidate
    role = dataset.get("role")
    if role == "original":
        return "original"
    if role == "source_record":
        return "source"
    if role == "application":
        return "answers"
    if role == "evidence":
        return "original" if dataset.get("origin") == "publisher" else "linked"
    if not fed_downstream:
        return "answers"
    if _EXTRACTED_ALIAS_RE.search(alias):
        return "extracted"
    return "linked"


def _granted_paths(catalog: dict) -> dict[str, set[str]]:
    if catalog.get("audience") != "public":
        return {}
    ext = (catalog.get("extensions") or {}).get("urn:ddk:catalog:assembly")
    if not isinstance(ext, dict):
        return {}
    raw_paths = ext.get("disclosedDefinitionPaths")
    if not isinstance(raw_paths, dict):
        return {}
    entries: dict[str, set[str]] = {}
    for alias, paths in raw_paths.items():
        if not isinstance(paths, list):
            continue
        granted = set()
        for path in paths:
            if not isinstance(path, list) or not path:
                continue
            if not all(
                isinstance(step, dict)
                and (isinstance(step.get("field"), str) or step.get("each") is True)
                for step in path
            ):
                continue
            granted.add(json_dumps(path, compact=True))
        entries[alias] = granted
    return entries


def _path_label(path: list[dict]) -> str:
    return "".join(
        f"[{json.dumps(step['field'], ensure_ascii=False)}]" if "field" in step else "[each]"
        for step in path
    )


def _when_clauses(when) -> list[dict]:
    if not when:
        return []
    if isinstance(when, dict) and set(when) == {"all"}:
        return list(when["all"])
    return [when]


def _occurrence_key(occ: dict) -> tuple:
    return (
        occ["catalogId"],
        occ["dataset"],
        occ["fieldPath"],
        None if occ["resolved"] else occ.get("lockSha256"),
    )


def build_cross_stack_ontology(catalogs: dict[str, dict], members: dict[str, dict], graph: dict) -> dict:
    """Assemble cross-stack ontology matching viewer/src/lib/ontology.ts::buildCrossStackOntology()."""
    reg_order = list(catalogs.keys())
    datasets_by_reg: dict[str, dict[str, dict]] = {}
    grants_by_reg: dict[str, dict[str, set[str]]] = {}
    for reg in reg_order:
        catalog = catalogs[reg]
        downstream = _downstream_datasets(catalog)
        ds_map: dict[str, dict] = {}
        for ds in catalog.get("datasets", ()):
            projected = {
                "id": ds["id"],
                "alias": ds["alias"],
                "title": _title_of(ds),
                "layer": _dataset_layer(ds, ds["id"] in downstream),
            }
            ds_map[ds["id"]] = projected
            ds_map[ds["alias"]] = projected
        datasets_by_reg[reg] = ds_map
        grants_by_reg[reg] = _granted_paths(catalog)

    def resolve_import(imp):
        if not isinstance(imp, dict):
            return None
        for reg in reg_order:
            cat = catalogs[reg]
            mem = members[reg]
            if (
                cat["id"] == imp.get("id")
                and cat.get("audience") == imp.get("audience")
                and mem["lockSha256"] == imp.get("lockSha256")
            ):
                return reg
        return None

    def viewer_link_endpoint(side):
        node = graph["nodes"][side["node"]]
        reg = node["catalogId"]
        if reg not in catalogs:
            return None
        ds_alias = node["alias"]
        ds = datasets_by_reg[reg].get(ds_alias)
        allowed = grants_by_reg[reg].get(ds_alias, set())
        keys = [
            [{"field": field_name}]
            for field_name in [
                *side["fields"],
                *(clause["field"] for clause in _when_clauses(side.get("when"))),
            ]
        ]
        if not ds or not all(json_dumps(k, compact=True) in allowed for k in keys):
            return None
        return {
            "catalogId": reg,
            "catalogSha256": members[reg]["catalogSha256"],
            "dataset": ds_alias,
            "title": ds["title"],
        }

    viewer_links = []
    for edge in graph.get("edges", ()):
        if edge.get("origin") == "catalog":
            continue
        source = viewer_link_endpoint(edge["source"])
        target = viewer_link_endpoint(edge["target"])
        if source and target:
            viewer_links.append({"id": edge["id"], "source": source, "target": target})

    concept_map: dict[str, dict] = {}
    imports = []
    import_keys = set()
    catalog_concept_count: dict[str, set[str]] = {reg: set() for reg in reg_order}

    for reg in reg_order:
        catalog = catalogs[reg]
        for peer_alias, imp in (catalog.get("imports") or {}).items():
            target_reg = resolve_import(imp)
            to_catalog_id = target_reg if target_reg is not None else imp["id"]
            imp_key = f"{reg}->{peer_alias}->{to_catalog_id}"
            if imp_key not in import_keys:
                import_keys.add(imp_key)
                entry = {
                    "fromCatalogId": reg,
                    "peerAlias": peer_alias,
                    "toCatalogId": to_catalog_id,
                    "audience": imp["audience"],
                    "lockSha256": imp["lockSha256"],
                    "resolved": target_reg is not None,
                }
                if target_reg is not None and members[target_reg].get("catalogSha256"):
                    entry["catalogSha256"] = members[target_reg]["catalogSha256"]
                imports.append(entry)

        for item in catalog.get("concepts") or ():
            uri = (item.get("concept") or "").strip() if isinstance(item.get("concept"), str) else ""
            if not uri:
                continue

            admitted_occurrences = []
            for field in item.get("fields") or ():
                resolved_reg = reg
                imp = None
                peer_name = field.get("catalog")
                if peer_name:
                    imp = (catalog.get("imports") or {}).get(peer_name)
                    resolved_reg = resolve_import(imp)
                resolved_ds = datasets_by_reg[resolved_reg].get(field["dataset"]) if resolved_reg else None
                raw_path = field.get("path")
                structured_path = (
                    [{"field": step["field"]} if "field" in step else {"each": True} for step in raw_path]
                    if isinstance(raw_path, list)
                    else []
                )
                path_key = json_dumps(structured_path, compact=True)
                field_path = _path_label(structured_path)

                if resolved_reg and catalogs[resolved_reg].get("audience") == "public":
                    granted = grants_by_reg[resolved_reg].get(resolved_ds["alias"], set()) if resolved_ds else set()
                    if not resolved_ds or path_key not in granted:
                        if not peer_name:
                            continue
                        resolved_ds = None
                if peer_name and not resolved_ds:
                    resolved_reg = None

                dataset_alias = resolved_ds["alias"] if resolved_ds else field["dataset"]
                canonical_catalog_id = (
                    catalogs[resolved_reg]["id"]
                    if resolved_reg
                    else (imp["id"] if imp else (peer_name if peer_name else catalog["id"]))
                )
                occ_catalog_id = resolved_reg if resolved_reg else canonical_catalog_id
                occ_resolved = bool(resolved_reg and resolved_ds)
                lock_sha = (
                    members[resolved_reg]["lockSha256"]
                    if resolved_reg
                    else (imp.get("lockSha256") if imp else None)
                )
                cat_sha = members[resolved_reg]["catalogSha256"] if resolved_reg else None
                occ = {
                    "catalogId": occ_catalog_id,
                    "canonicalCatalogId": canonical_catalog_id,
                    "catalogTitle": (
                        members[resolved_reg]["title"]
                        if resolved_reg
                        else (peer_name if peer_name else canonical_catalog_id)
                    ),
                    "dataset": dataset_alias,
                    "fieldPath": field_path,
                    "path": structured_path,
                    "resolved": occ_resolved,
                }
                if resolved_reg:
                    occ["registrationId"] = resolved_reg
                if resolved_ds and resolved_ds.get("id"):
                    occ["datasetId"] = resolved_ds["id"]
                if resolved_ds:
                    occ["datasetTitle"] = resolved_ds["title"]
                    occ["layer"] = resolved_ds["layer"]
                if lock_sha:
                    occ["lockSha256"] = lock_sha
                if cat_sha:
                    occ["catalogSha256"] = cat_sha
                admitted_occurrences.append(occ)

            if not admitted_occurrences:
                continue

            builder = concept_map.get(uri)
            if builder is None:
                builder = {
                    "concept": uri,
                    "definition": item.get("definition") or uri.split(":")[-1] or uri,
                    "conceptKind": item.get("conceptKind"),
                    "description": item.get("description"),
                    "iriTemplate": item.get("iriTemplate"),
                    "exactMatch": set(),
                    "closeMatch": set(),
                    "canonicalUrls": set(),
                    "catalogIds": set(),
                    "occurrences": [],
                    "occurrenceKeys": set(),
                }
                concept_map[uri] = builder
            else:
                if not builder["conceptKind"] and item.get("conceptKind"):
                    builder["conceptKind"] = item["conceptKind"]
                if not builder["description"] and item.get("description"):
                    builder["description"] = item["description"]
                if not builder["iriTemplate"] and item.get("iriTemplate"):
                    builder["iriTemplate"] = item["iriTemplate"]

            for m in item.get("exactMatch") or ():
                if m:
                    builder["exactMatch"].add(m)
            for m in item.get("closeMatch") or ():
                if m:
                    builder["closeMatch"].add(m)
            for u in item.get("canonicalUrls") or ():
                if u:
                    builder["canonicalUrls"].add(u)

            for occ in admitted_occurrences:
                occ_key = _occurrence_key(occ)
                builder["catalogIds"].add(occ["canonicalCatalogId"])
                if occ["resolved"] and occ.get("registrationId") in catalog_concept_count:
                    catalog_concept_count[occ["registrationId"]].add(uri)
                if occ_key not in builder["occurrenceKeys"]:
                    builder["occurrenceKeys"].add(occ_key)
                    builder["occurrences"].append(occ)

    concepts = []
    for builder in concept_map.values():
        catalog_ids = sorted(builder["catalogIds"])
        occurrences = sorted(
            builder["occurrences"],
            key=lambda o: (o["catalogId"], o["dataset"], o["fieldPath"]),
        )
        concept = {
            "concept": builder["concept"],
            "definition": builder["definition"],
            "exactMatch": sorted(builder["exactMatch"]),
            "closeMatch": sorted(builder["closeMatch"]),
            "canonicalUrls": sorted(builder["canonicalUrls"]),
            "catalogIds": catalog_ids,
            "sharedAcrossCatalogs": len(catalog_ids) > 1,
            "occurrences": occurrences,
        }
        if builder["conceptKind"]:
            concept["conceptKind"] = builder["conceptKind"]
        if builder["description"]:
            concept["description"] = builder["description"]
        if builder["iriTemplate"]:
            concept["iriTemplate"] = builder["iriTemplate"]
        concepts.append(concept)

    concepts.sort(
        key=lambda c: (
            not c["sharedAcrossCatalogs"],
            -len(c["catalogIds"]),
            -len(c["occurrences"]),
            c["concept"],
        )
    )

    catalogs_out = [
        {
            "id": reg,
            "catalogId": catalogs[reg]["id"],
            "title": members[reg]["title"],
            "audience": catalogs[reg]["audience"],
            "conceptCount": len(catalog_concept_count[reg]),
            "datasetCount": len(catalogs[reg].get("datasets", ())),
        }
        for reg in reg_order
    ]

    imports.sort(key=lambda imp: (imp["fromCatalogId"], imp["peerAlias"]))

    out = {
        "catalogs": catalogs_out,
        "imports": imports,
        "concepts": concepts,
        "summary": {
            "catalogCount": len(catalogs_out),
            "totalConcepts": len(concepts),
            "sharedConceptCount": sum(1 for c in concepts if c["sharedAcrossCatalogs"]),
            "occurrenceCount": sum(len(c["occurrences"]) for c in concepts),
            "importCount": len(imports),
        },
    }
    if viewer_links:
        out["viewerLinks"] = viewer_links
    return out


def _pack_slices(concepts: list[dict], make_doc, target_bytes: int) -> list[list[dict]]:
    """Pack ordered concepts into deterministic size-bounded chunks."""
    if not concepts:
        return []
    base_bytes = len(_bytes(make_doc([])))
    chunks: list[list[dict]] = []
    current: list[dict] = []
    current_bytes = base_bytes
    for concept in concepts:
        item_bytes = len(json_dumps(concept, compact=True).encode("utf-8"))
        added = item_bytes + (1 if current else 0)
        if current and current_bytes + added > target_bytes:
            chunks.append(current)
            current = [concept]
            current_bytes = base_bytes + item_bytes
        else:
            current.append(concept)
            current_bytes += added
    if current:
        chunks.append(current)
    return chunks


def build_ontology_slices(
    catalogs: dict[str, dict],
    members: dict[str, dict],
    graph: dict,
    asset,
    *,
    target_bytes: int = TARGET_SLICE_BYTES,
) -> dict:
    """Emit content-addressed concept shards, per-catalog slices, and ontology-index.json."""
    if not (isinstance(target_bytes, int) and 0 < target_bytes <= MAX_SLICE_BYTES):
        raise ValueError(f"target_bytes must be an integer in (0, {MAX_SLICE_BYTES}]")

    ontology = build_cross_stack_ontology(catalogs, members, graph)
    concepts = ontology["concepts"]

    # 1. Concept shards (each concept in exactly 1 shard with all occurrences).
    def make_concept_shard(items):
        return {
            "schema_version": SLICE_SCHEMA_VERSION,
            "kind": "concepts",
            "concepts": items,
        }

    shards: dict[str, dict] = {}
    concept_to_shard: dict[str, str] = {}
    for idx, chunk in enumerate(_pack_slices(concepts, make_concept_shard, target_bytes)):
        shard_id = f"concepts-{idx:03d}"
        data = _bytes(make_concept_shard(chunk))
        if len(chunk) > 1 and len(data) > MAX_SLICE_BYTES:
            raise ValueError(f"Multi-item ontology shard {shard_id} exceeded {MAX_SLICE_BYTES} bytes")
        shards[shard_id] = asset(f"ontology-{shard_id}.json", data)
        for item in chunk:
            concept_to_shard[item["concept"]] = shard_id

    # 2. Per-catalog slices (each catalog's concepts with its own occurrences).
    catalogs_with_slices = []
    for cat in ontology["catalogs"]:
        reg = cat["id"]
        canonical_id = cat["catalogId"]
        if not _SAFE_REG_RE.fullmatch(reg) or reg in (".", ".."):
            raise ValueError(f"Unsafe catalog registration name for ontology slice: {reg}")
        cat_concepts = []
        for item in concepts:
            own_occs = [
                occ
                for occ in item["occurrences"]
                if occ["catalogId"] == reg
                or (occ.get("registrationId") is None and occ["canonicalCatalogId"] == canonical_id)
            ]
            if own_occs:
                cat_concepts.append({**item, "occurrences": own_occs})

        def make_catalog_slice(items, reg_name=reg):
            return {
                "schema_version": SLICE_SCHEMA_VERSION,
                "kind": "catalog",
                "catalogId": reg_name,
                "concepts": items,
            }

        slices = []
        for idx, chunk in enumerate(_pack_slices(cat_concepts, make_catalog_slice, target_bytes)):
            data = _bytes(make_catalog_slice(chunk))
            if len(chunk) > 1 and len(data) > MAX_SLICE_BYTES:
                raise ValueError(
                    f"Multi-item ontology catalog slice {reg}-{idx:03d} exceeded {MAX_SLICE_BYTES} bytes"
                )
            slices.append(asset(f"ontology-catalog-{reg}-{idx:03d}.json", data))
        catalogs_with_slices.append({**cat, "slices": slices})

    # 3. Lightweight ontology index.
    index_concepts = []
    for item in concepts:
        entry = {k: v for k, v in item.items() if k != "occurrences"}
        entry["occurrenceCount"] = len(item["occurrences"])
        entry["shard"] = concept_to_shard[item["concept"]]
        index_concepts.append(entry)

    index_doc = {
        "schema_version": INDEX_SCHEMA_VERSION,
        "catalogs": catalogs_with_slices,
        "imports": ontology["imports"],
        **({"viewerLinks": ontology["viewerLinks"]} if ontology.get("viewerLinks") else {}),
        "summary": ontology["summary"],
        "shards": shards,
        "concepts": index_concepts,
    }
    return asset("ontology-index.json", _bytes(index_doc))
