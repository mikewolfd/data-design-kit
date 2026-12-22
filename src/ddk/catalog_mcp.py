"""Shared MCP server / tool dispatcher over admitted DDK catalogs (`ddk-citj`).

Integrates with the official Python ``mcp`` SDK (``create_mcp_server`` returning
an ``mcp.server.Server`` instance) while preserving ``CatalogMcpServer`` for
synchronous in-process / JSON-RPC 2.0 callers. Supports human-friendly dataset
aliases (auto-resolving to the active selection or sole release's version and
Parquet representation) and recipe IDs alongside explicit version/representation IDs.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from hashlib import sha256
import inspect
import json
from pathlib import Path
from typing import Any, TYPE_CHECKING

from . import __version__
from .catalog_access import (
    CatalogError,
    _encode_exact_json_value,
    follow_catalog_relationship,
    is_binary_field,
    resolve_active_dataset_version,
    resolve_catalog_dataset,
    serve_catalog_browse,
    serve_catalog_query,
    serve_catalog_read,
)
from .catalog_delivery import load_catalog_artifacts
from .documents import DocumentError, ResourceLimit, json_dumps, parse_json
from .row_actions import (
    CompositeScopeRequirement,
    ParameterDeclaration,
    RowActionContext,
    RowActionDefinition,
    RowActionError,
    SUPPORTED_PARAMETER_TYPES,
    bind_row_action_parameters,
)

if TYPE_CHECKING:
    from .adapters.docspec import DocSpecAdapter


ONTOLOGY_RESULT_BYTES = 512 * 1024
ONTOLOGY_WORK_BYTES = 8 * ONTOLOGY_RESULT_BYTES


def _ontology_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=_encode_exact_json_value)


def _ontology_result_budget(size: int) -> None:
    if size > ONTOLOGY_RESULT_BYTES:
        raise CatalogError("CATALOG-MCP-RESULT-BUDGET", "The ontology result exceeds its response byte budget.")


def _mcp_tool_result(name, payload):
    wire = _wire_payload(payload)
    serialized = _ontology_json(wire) if name == "catalog_ontology" else json_dumps(wire)
    result = {"content": [{"type": "text", "text": serialized}], "structuredContent": wire}
    if name == "catalog_ontology":
        _ontology_result_budget(len(_ontology_json(result).encode("utf-8")))
    return result


def _load_mcp_tool_schemas() -> tuple[tuple[dict[str, Any], ...], tuple[dict[str, Any], ...]]:
    schema_path = Path(__file__).with_name("schemas") / "mcp-tools.schema.json"
    doc = parse_json(schema_path.read_bytes())
    return tuple(doc["core"]), tuple(doc["search"])


MCP_TOOLS, SEARCH_MCP_TOOLS = _load_mcp_tool_schemas()


def _wire_payload(payload: Any) -> Any:
    """Strip Python-decoded ``rows`` when ``exactRows`` is present so JSON output preserves lossless ddk-exact-json-v1."""
    if isinstance(payload, dict) and "exactRows" in payload:
        return {k: v for k, v in payload.items() if k != "rows"}
    return payload


def _logical_to_action_param_type(logical_type: str | None) -> str:
    return logical_type if logical_type in SUPPORTED_PARAMETER_TYPES else "string"


class CatalogMcpServer:
    """In-process & JSON-RPC 2.0 MCP dispatcher bound to one pinned catalog root."""

    def __init__(self, directory, *, expected_lock_sha256: str | None = None, permitted_roots=(), adapter=None,
                 scratch=None, audience=None, cursor_secret=None, allow_insecure_http=False, search_engine=None):
        self.directory = Path(directory).resolve(strict=True)
        if expected_lock_sha256 is None:
            lock_path = self.directory / "catalog.lock.json"
            if not lock_path.is_file():
                raise CatalogError("CATALOG-LOCK-MISSING", f"Missing catalog.lock.json in {self.directory}")
            expected_lock_sha256 = sha256(lock_path.read_bytes()).hexdigest()
        self.expected_lock_sha256 = expected_lock_sha256
        self.permitted_roots = tuple(permitted_roots) or (self.directory,)
        self.adapter = adapter
        self.scratch = scratch or (self.directory.parent / "scratch")
        self.audience = audience
        self.cursor_secret = cursor_secret
        self.allow_insecure_http = allow_insecure_http
        if search_engine is None:
            from .serenedb import SereneDbConfig, SereneDbSearchAdapter
            cfg = SereneDbConfig.from_env()
            if cfg is not None:
                search_engine = SereneDbSearchAdapter(cfg)
        self.search_engine = search_engine

    def list_tools(self) -> list[dict[str, Any]]:
        if self.search_engine is not None:
            return [*MCP_TOOLS, *SEARCH_MCP_TOOLS]
        return list(MCP_TOOLS)

    def _handle_row_action(self, args: dict[str, Any]) -> dict[str, Any]:
        row_values = dict(args.get("row") or args.get("parameters") or {})
        rel_id = args.get("relationshipId")
        rec_id = args.get("recipeId") or args.get("recipe")
        raw_action = args.get("action")
        when_spec = args.get("when")
        if isinstance(raw_action, dict):
            kind = raw_action.get("kind")
            rel_id = rel_id or raw_action.get("relationshipId")
            rec_id = rec_id or raw_action.get("recipeId") or raw_action.get("recipe")
            act_params = raw_action.get("parameters")
            if isinstance(act_params, dict):
                row_values = {**act_params, **row_values}
            if when_spec is None:
                when_spec = raw_action.get("when")
        else:
            kind = raw_action
        if kind is None:
            if rel_id:
                kind = "follow_relationship"
            elif rec_id:
                kind = "related_rows"
            else:
                kind = "inspect_row"

        if kind == "follow_relationship":
            if args.get("direction", "forward") != "forward" or any(
                key in args for key in ("targetCatalogId", "targetCatalogSha256")
            ):
                raise CatalogError(
                    "CATALOG-MCP-ARGUMENTS",
                    "Reverse and destination-pinned lookups require the multi-catalog viewer.",
                )
            if not rel_id:
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "follow_relationship requires relationshipId")
            res = follow_catalog_relationship(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                relationship_id=rel_id,
                source_row=row_values,
                target_version_id=args.get("versionId"),
                target_representation_id=args.get("representationId"),
                columns=args.get("columns"),
                limit=args.get("limit", 25),
                audience=self.audience,
                permitted_roots=self.permitted_roots,
                allow_insecure_http=self.allow_insecure_http,
                cursor=args.get("cursor"),
                cursor_secret=self.cursor_secret,
            )
            count = res.get("returned", 0)
            many = count > 1 or res.get("hasMore") or "cursor" in args
            action_status = "missing" if count == 0 else ("multiple" if many else "singular")
            return {
                **res,
                "action": "follow_relationship",
                "actionStatus": action_status,
            }

        if "cursor" in args:
            raise CatalogError("CATALOG-MCP-ARGUMENTS", "Only a followed relationship continues with a cursor.")

        if kind == "related_rows":
            if not rec_id:
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "related_rows requires recipeId or recipe")
            if self.adapter is None:
                raise CatalogError("CATALOG-QUERY-UNAVAILABLE", "No query adapter configured for this catalog server")
            q_res = serve_catalog_query(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                adapter=self.adapter,
                scratch=self.scratch,
                permitted_roots=self.permitted_roots,
                recipe_id=rec_id,
                parameters=row_values,
                limit=args.get("limit", 25),
                audience=self.audience,
            )
            if q_res.get("status") != "succeeded":
                return {**q_res, "action": "related_rows", "actionStatus": "refused"}
            exact_rows = q_res.get("exactRows", [])
            action_status = "missing" if not exact_rows else ("singular" if len(exact_rows) == 1 else "multiple")
            return {**q_res, "action": "related_rows", "actionStatus": action_status}

        if kind != "inspect_row":
            raise CatalogError("CATALOG-MCP-ARGUMENTS", f"Unsupported row action {kind!r}")

        ds_ref = args.get("dataset") or args.get("datasetId")
        if not ds_ref:
            raise CatalogError("CATALOG-MCP-ARGUMENTS", "inspect_row requires dataset or datasetId")

        captured = load_catalog_artifacts(self.directory, expected_lock_sha256=self.expected_lock_sha256, audience=self.audience)
        catalog = captured.catalog
        ds_rec = resolve_catalog_dataset(catalog, ds_ref)
        alias = ds_rec["alias"]
        ver_rec = resolve_active_dataset_version(catalog, alias, version_id=args.get("versionId"))

        reps = [r for r in catalog.get("representations", ()) if r.get("version") == ver_rec["id"]]
        rep_id = args.get("representationId") or (reps[0]["id"] if reps else "urn:ddk:representation:auto")

        # Determine key fields from catalog identities or row_values keys
        key_identities = [
            item for item in catalog.get("identities", ())
            if item.get("dataset") == alias and item.get("kind") == "key"
        ]
        defs = ((catalog.get("extensions") or {}).get("urn:ddk:catalog:assembly") or {}).get("datasetDefinitions") or {}
        ds_schema = defs.get(alias) if isinstance(defs, dict) else None
        prop_types = {
            p["name"]: "binary" if is_binary_field(p) else p.get("logicalType")
            for p in ((ds_schema or {}).get("properties") or ())
            if isinstance(p, dict) and isinstance(p.get("name"), str)
        }

        if key_identities:
            key_fields = [
                f["path"][0]["field"]
                for f in key_identities[0].get("fields", ())
                if len(f.get("path", ())) == 1 and "field" in f["path"][0]
            ]
        else:
            key_fields = list(row_values.keys())

        if not key_fields:
            raise CatalogError("CATALOG-MCP-ARGUMENTS", "inspect_row requires non-empty key values in 'row' or 'parameters'")

        context = RowActionContext(
            dataset_id=ds_rec["id"],
            version_id=ver_rec["id"],
            representation_id=rep_id,
        )
        param_decls = tuple(
            ParameterDeclaration(name=k, type=_logical_to_action_param_type(prop_types.get(k)))
            for k in key_fields
        )
        comp_scopes = (
            (CompositeScopeRequirement(name=f"{alias}_pk", required_keys=tuple(key_fields)),)
            if len(key_fields) >= 2
            else ()
        )
        action_def = RowActionDefinition(
            id=f"inspect-{alias}",
            label=f"Inspect {alias}",
            kind="inspect_row",
            context=context,
            parameters=param_decls,
            composite_scopes=comp_scopes,
            when=when_spec,
        )
        bound = bind_row_action_parameters(action_def, row_values)
        filters = [{"column": k, "op": "eq", "value": bound[k]} for k in key_fields]
        read_res = serve_catalog_read(
            self.directory,
            expected_lock_sha256=self.expected_lock_sha256,
            dataset_id=ds_rec["id"],
            version_id=ver_rec["id"],
            representation_id=args.get("representationId"),
            columns=args.get("columns"),
            filters=filters,
            limit=2,
            point_lookup=True,
            cursor_secret=self.cursor_secret,
            audience=self.audience,
            permitted_roots=self.permitted_roots,
            allow_insecure_http=self.allow_insecure_http,
        )
        if read_res.get("outcome") == "ambiguous" or read_res.get("status") == "ambiguous":
            action_status = "ambiguous"
        elif read_res.get("returned", 0) == 1:
            action_status = "singular"
        elif read_res.get("returned", 0) == 0:
            action_status = "missing"
        else:
            action_status = read_res.get("status", "unresolved")
        return {
            **read_res,
            "action": "inspect_row",
            "actionStatus": action_status,
            "boundKey": {k: _encode_exact_json_value(v) if not isinstance(v, dict) else v for k, v in bound.items()},
        }

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        args = dict(arguments or {})
        if name == "catalog_browse":
            aud = args.get("audience", self.audience)
            if self.audience is not None and aud != self.audience:
                raise CatalogError("CATALOG-AUDIENCE-REFUSED", "Requested audience exceeds server scope")
            return serve_catalog_browse(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                audience=aud,
                dataset=args.get("dataset"),
                query=args.get("query"),
            )

        if name == "catalog_read":
            ds_ref = args.get("datasetId") if args.get("datasetId") is not None else args.get("dataset")
            if ds_ref is None:
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "catalog_read requires 'dataset' or 'datasetId'")
            base_filters = list(args.get("filters") or ())
            raw_point = args.get("pointLookup", False)
            is_point_lookup = False
            if isinstance(raw_point, dict):
                if not 1 <= len(raw_point) <= 16:
                    raise CatalogError("CATALOG-MCP-ARGUMENTS", "pointLookup mapping must have 1 to 16 key fields")
                is_point_lookup = True
                for k, v in raw_point.items():
                    if not isinstance(k, str) or not k or len(k) > 128:
                        raise CatalogError("CATALOG-MCP-ARGUMENTS", "pointLookup key name must be a nonempty string <= 128 chars")
                    base_filters.append({"column": k, "op": "eq", "value": v})
            else:
                is_point_lookup = bool(raw_point)
            return serve_catalog_read(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                dataset_id=ds_ref,
                version_id=args.get("versionId"),
                representation_id=args.get("representationId"),
                columns=args.get("columns"),
                filters=base_filters or None,
                sort=args.get("sort"),
                limit=args.get("limit", 25),
                offset=args.get("offset", 0),
                cursor=args.get("cursor"),
                point_lookup=is_point_lookup,
                cursor_secret=self.cursor_secret,
                audience=self.audience,
                permitted_roots=self.permitted_roots,
                allow_insecure_http=self.allow_insecure_http,
            )

        if name == "catalog_query":
            if self.adapter is None:
                raise CatalogError("CATALOG-QUERY-UNAVAILABLE", "No query adapter configured for this catalog server")
            rec_id = args.get("recipeId") if args.get("recipeId") is not None else args.get("recipe")
            return serve_catalog_query(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                adapter=self.adapter,
                scratch=self.scratch,
                permitted_roots=self.permitted_roots,
                sql=args.get("sql"),
                recipe_id=rec_id,
                bindings=args.get("bindings"),
                parameters=args.get("parameters"),
                columns_by_binding=args.get("columnsByBinding"),
                limit=args.get("limit", 100),
                audience=self.audience,
                explain=bool(args.get("explain", False)),
            )

        if name == "catalog_row_action":
            return self._handle_row_action(args)

        if name == "catalog_ontology":
            raw_concept = args.get("concept")
            if "concept" in args and (not isinstance(raw_concept, str) or len(raw_concept) > 2048):
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "catalog_ontology 'concept' must be a string of at most 2048 characters.")
            raw_concepts = args.get("concepts")
            exact_concepts_filter: set[str] | None = None
            if "concepts" in args:
                if (
                    not isinstance(raw_concepts, list)
                    or not (1 <= len(raw_concepts) <= 64)
                    or not all(isinstance(u, str) and bool(u.strip()) and len(u.strip()) <= 2048 for u in raw_concepts)
                ):
                    raise CatalogError(
                        "CATALOG-MCP-ARGUMENTS",
                        "catalog_ontology 'concepts' must be a list of 1 to 64 non-empty concept URIs (<= 2048 chars each).",
                    )
                exact_concepts_filter = {u.strip() for u in raw_concepts}
            raw_cat_filter = args.get("catalogId")
            if "catalogId" in args and (not isinstance(raw_cat_filter, str) or len(raw_cat_filter) > 2048):
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "catalog_ontology 'catalogId' must be a string of at most 2048 characters.")
            raw_kind_filter = args.get("kind")
            if "kind" in args and raw_kind_filter not in ("identifier", "attribute"):
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "catalog_ontology 'kind' must be 'identifier' or 'attribute'.")
            raw_shared_only = args.get("sharedOnly")
            if "sharedOnly" in args and not isinstance(raw_shared_only, bool):
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "catalog_ontology 'sharedOnly' must be a boolean.")
            raw_view = args.get("view")
            if "view" in args and raw_view != "index":
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "catalog_ontology 'view' must be 'index'.")
            index_view = raw_view == "index"

            captured = load_catalog_artifacts(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                audience=self.audience,
            )
            cat = captured.catalog
            cat_id = str(cat.get("id") or "")

            raw_cat_filter_str = raw_cat_filter.strip() if isinstance(raw_cat_filter, str) and raw_cat_filter.strip() else None
            raw_concept_filter = str(raw_concept or "").strip().lower()
            shared_only = bool(raw_shared_only)

            # Use the same charged inputs and order as the Viewer.
            input_bytes = 0

            def charge_input(value):
                nonlocal input_bytes
                input_bytes += len(json_dumps(value, sort_keys=False, compact=True).encode("utf-8")) + 1
                if input_bytes > ONTOLOGY_WORK_BYTES:
                    raise CatalogError("CATALOG-MCP-RESULT-BUDGET", "Ontology inputs exceed their cumulative byte budget.")

            imports_map = cat.get("imports") or {}
            for entry in imports_map.items():
                charge_input(entry)
            for item in cat.get("concepts", ()):
                charge_input({key: value for key, value in item.items() if key != "fields"})
                for field in item.get("fields", ()):
                    charge_input(field)

            assembly = (cat.get("extensions") or {}).get("urn:ddk:catalog:assembly") or {}
            public = cat.get("audience") == "public"
            disclosed_paths = assembly.get("disclosedDefinitionPaths")
            grants = {}
            if public and isinstance(disclosed_paths, dict):
                for alias, paths in disclosed_paths.items():
                    charge_input(alias)
                    if not isinstance(paths, list):
                        continue
                    granted = set()
                    for path in paths:
                        charge_input(path)
                        if isinstance(path, list) and path:
                            granted.add(json_dumps(path))
                    grants[alias] = granted

            datasets_by_ref: dict[str, dict[str, Any]] = {}
            for ds in cat.get("datasets", ()):
                charge_input(ds)
                if ds.get("id"):
                    datasets_by_ref[ds["id"]] = ds
                if ds.get("alias"):
                    datasets_by_ref[ds["alias"]] = ds

            for item in (*cat.get("recipes", ()), *cat.get("productions", ())):
                charge_input(item)

            work_bytes = 0

            def charge(value):
                nonlocal work_bytes
                work_bytes += len(json_dumps(value, sort_keys=False, compact=True).encode("utf-8")) + 1
                if work_bytes > ONTOLOGY_WORK_BYTES:
                    raise CatalogError("CATALOG-MCP-RESULT-BUDGET", "Ontology aggregation exceeds its work byte budget.")

            imports_out = []
            for peer_alias, imp in imports_map.items():
                if not isinstance(imp, dict):
                    continue
                entry = {
                    "fromCatalogId": cat_id,
                    "peerAlias": peer_alias,
                    "toCatalogId": imp.get("id", peer_alias),
                    "audience": imp.get("audience"),
                    "lockSha256": imp.get("lockSha256"),
                    "resolved": False,
                }
                charge([cat_id, peer_alias, entry["toCatalogId"], entry["audience"], entry["lockSha256"], False])
                imports_out.append(entry)

            concepts_out = []
            local_concepts: set[str] = set()
            for item in cat.get("concepts", ()):
                if not isinstance(item, dict) or not item.get("concept"):
                    continue
                description = {key: value for key, value in item.items() if key != "fields"}
                uri = str(item["concept"]).strip()
                kind = item.get("conceptKind")
                occurrences = []
                occurrence_keys = set()
                occ_catalogs: set[str] = set()
                for field in item.get("fields", ()):
                    if not isinstance(field, dict):
                        continue
                    peer_alias = field.get("catalog")
                    peer = imports_map.get(peer_alias) or {}
                    occ_cat = (peer.get("id") or peer_alias) if peer_alias else cat_id
                    ds_ref = str(field.get("dataset") or "")
                    ds_obj = datasets_by_ref.get(ds_ref) if not peer_alias else None
                    path_steps = [
                        dict(step)
                        for step in (field.get("path") or ())
                        if isinstance(step, dict) and ("field" in step or "each" in step)
                    ]
                    ds_alias = ds_obj.get("alias", ds_ref) if ds_obj else ds_ref
                    if public and not peer_alias and (
                        ds_obj is None or json_dumps(path_steps) not in grants.get(ds_alias, ())
                    ):
                        continue
                    path_str = "".join(
                        f"[{json.dumps(str(step['field']), ensure_ascii=False)}]"
                        if "field" in step
                        else "[each]"
                        for step in path_steps
                    )
                    resolved = ds_obj is not None
                    lock_sha = None if resolved else peer.get("lockSha256")
                    charge([occ_cat, ds_alias, path_steps, resolved, lock_sha])
                    key = (occ_cat, ds_alias, path_str, lock_sha)
                    if key in occurrence_keys:
                        continue
                    occurrence_keys.add(key)
                    occ_catalogs.add(occ_cat)
                    occurrence = {
                        "catalogId": occ_cat,
                        "canonicalCatalogId": occ_cat,
                        **({"registrationId": cat_id} if not peer_alias else {}),
                        "dataset": ds_alias,
                        "resolved": ds_obj is not None,
                        **({"datasetId": ds_obj["id"]} if ds_obj and ds_obj.get("id") else {}),
                        "fieldPath": path_str,
                        "path": path_steps,
                        **({"lockSha256": peer["lockSha256"]} if peer.get("lockSha256") else {}),
                    }
                    occurrences.append(occurrence)
                if not occurrences:
                    continue
                charge(description)
                if any(occ["resolved"] for occ in occurrences):
                    local_concepts.add(uri)
                if raw_kind_filter and kind != raw_kind_filter:
                    continue
                shared_across = len(occ_catalogs) > 1
                if shared_only and not shared_across:
                    continue
                if raw_cat_filter_str and raw_cat_filter_str not in occ_catalogs:
                    continue
                if exact_concepts_filter is not None:
                    exact_matches = item.get("exactMatch") or ()
                    if uri not in exact_concepts_filter and not any(m in exact_concepts_filter for m in exact_matches):
                        continue
                if raw_concept_filter:
                    haystack = "\n".join([
                        uri,
                        str(item.get("definition") or ""),
                        str(item.get("description") or ""),
                        *(str(u) for u in item.get("exactMatch", ())),
                        *(str(u) for u in item.get("closeMatch", ())),
                    ]).lower()
                    if raw_concept_filter not in haystack:
                        continue
                concept = {
                    "concept": uri,
                    "definition": item.get("definition") or uri.split(":")[-1],
                    **({"conceptKind": kind} if kind else {}),
                    **({"description": item["description"]} if item.get("description") else {}),
                    **({"iriTemplate": item["iriTemplate"]} if item.get("iriTemplate") else {}),
                    "exactMatch": list(item.get("exactMatch") or ()),
                    "closeMatch": list(item.get("closeMatch") or ()),
                    "canonicalUrls": list(item.get("canonicalUrls") or ()),
                    "catalogIds": sorted(occ_catalogs),
                    "sharedAcrossCatalogs": shared_across,
                }
                if index_view:
                    concepts_out.append({
                        **concept,
                        "occurrenceCount": len(occurrences),
                        "registrationIds": sorted({o["registrationId"] for o in occurrences if o["resolved"] and o.get("registrationId")}),
                        "occurrences": [],
                    })
                else:
                    concepts_out.append({**concept, "occurrences": occurrences})

            result = {
                "status": "ok",
                "catalogs": [{
                    "id": cat_id,
                    "catalogId": cat_id,
                    "title": cat.get("project", {}).get("id") or cat_id,
                    "audience": cat.get("audience"),
                    "conceptCount": len(local_concepts),
                    "datasetCount": len(cat.get("datasets", ())),
                }],
                "imports": imports_out,
                "concepts": concepts_out,
                "summary": {
                    "catalogCount": 1,
                    "totalConcepts": len(concepts_out),
                    "sharedConceptCount": sum(1 for c in concepts_out if c["sharedAcrossCatalogs"]),
                    "occurrenceCount": sum(
                        c.get("occurrenceCount", len(c["occurrences"])) for c in concepts_out
                    ),
                    "importCount": len(imports_out),
                },
                **({"sliced": True} if index_view else {}),
            }

            _mcp_tool_result(name, result)
            return result

        if name in {"catalog_search", "catalog_facets"}:
            if self.search_engine is None:
                raise CatalogError("CATALOG-SEARCH-UNAVAILABLE", "No SereneDB search engine configured for this catalog server")
            captured = load_catalog_artifacts(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                audience=self.audience,
            )
            requested_cat = args.get("catalogId")
            has_cat_id = "catalogId" in args
            has_cat_ids = "catalogIds" in args
            if name == "catalog_search" and has_cat_id and has_cat_ids:
                raise CatalogError("CATALOG-MCP-ARGUMENTS", "Specify either catalogId or catalogIds, not both.")
            if has_cat_id:
                if not isinstance(requested_cat, str) or not requested_cat.strip():
                    raise CatalogError("CATALOG-MCP-ARGUMENTS", f"{name} 'catalogId' must be a nonblank string.")
                trimmed_cat = requested_cat.strip()
                if trimmed_cat != captured.catalog.get("id"):
                    raise CatalogError(
                        "CATALOG-NOT-FOUND",
                        f"Catalog {trimmed_cat!r} is not loaded on this MCP server ({captured.catalog.get('id')!r}).",
                    )
            if name == "catalog_search" and has_cat_ids:
                raw_ids = args["catalogIds"]
                if raw_ids != "all":
                    if (
                        not isinstance(raw_ids, list)
                        or not (1 <= len(raw_ids) <= 32)
                        or any(not isinstance(item, str) or not item.strip() for item in raw_ids)
                    ):
                        raise CatalogError(
                            "CATALOG-MCP-ARGUMENTS",
                            "catalog_search 'catalogIds' must be 'all' or a non-empty list of 1 to 32 nonblank strings.",
                        )
                    seen_ids: set[str] = set()
                    for item in raw_ids:
                        trimmed = item.strip()
                        if trimmed in seen_ids:
                            raise CatalogError(
                                "CATALOG-MCP-ARGUMENTS",
                                f"Duplicate catalogId {trimmed!r} in catalogIds.",
                            )
                        seen_ids.add(trimmed)
                        if trimmed != captured.catalog.get("id"):
                            raise CatalogError(
                                "CATALOG-NOT-FOUND",
                                f"Catalog {trimmed!r} is not loaded on this MCP server ({captured.catalog.get('id')!r}).",
                            )
                args = {k: v for k, v in args.items() if k != "catalogIds"}
            eff_audience = self.audience or captured.catalog.get("audience", "public")
            if name == "catalog_search":
                return self.search_engine.search(args, catalog=captured.catalog, audience=eff_audience)
            return self.search_engine.facets(args, catalog=captured.catalog, audience=eff_audience)

        raise CatalogError("CATALOG-MCP-UNKNOWN-TOOL", f"Unknown MCP tool {name!r}")

    def handle_rpc(self, request: Mapping[str, Any]) -> dict[str, Any] | None:
        if isinstance(request, (bytes, str)):
            raw = request.encode("utf-8") if isinstance(request, str) else request
            request = parse_json(raw)
        if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or "method" not in request:
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid JSON-RPC request"}}
        req_id = request.get("id")
        method = request["method"]
        params = request.get("params") or {}
        try:
            if method == "initialize":
                result = {
                    "protocolVersion": "2024-11-05",
                    "serverInfo": {"name": "ddk-catalog-mcp", "version": __version__},
                    "capabilities": {"tools": {}},
                }
            elif method == "tools/list":
                result = {"tools": self.list_tools()}
            elif method == "tools/call":
                tool_name = params.get("name")
                tool_args = params.get("arguments") or {}
                payload = self.call_tool(tool_name, tool_args)
                result = _mcp_tool_result(tool_name, payload)
                result["structuredContent"] = parse_json(result["content"][0]["text"].encode("utf-8"))
            else:
                return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        except (CatalogError, RowActionError, DocumentError, ResourceLimit, KeyError, TypeError, ValueError) as exc:
            code = getattr(exc, "code", "CATALOG-MCP-ERROR")
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": str(exc), "data": {"ddkCode": code}},
            }


def _require_mcp(purpose: str):
    try:
        import mcp
        from mcp import types
        from mcp.server import Server
    except ImportError as exc:
        raise ImportError(
            f"{purpose} requires the optional 'mcp' extra (`mcp`). "
            "Install it with: pip install 'data-design-kit[mcp]'"
        ) from exc
    return mcp, types, Server


def create_mcp_server(
    catalog_dir: Path | str,
    *,
    expected_lock_sha256: str | None = None,
    permitted_roots: Iterable[Path | str] = (),
    adapter: DocSpecAdapter | None = None,
    scratch: Path | str | None = None,
    audience: str | None = None,
    cursor_secret: bytes | None = None,
    allow_insecure_http: bool = False,
    search_engine: Any | None = None,
    server_name: str = "ddk-catalog-mcp",
) -> Any:
    """Create an official ``mcp.server.Server`` bound to an admitted DDK catalog directory."""
    mcp, types, Server = _require_mcp("Creating an official MCP SDK server")

    dispatcher = CatalogMcpServer(
        catalog_dir,
        expected_lock_sha256=expected_lock_sha256,
        permitted_roots=permitted_roots,
        adapter=adapter,
        scratch=scratch,
        audience=audience,
        cursor_secret=cursor_secret,
        allow_insecure_http=allow_insecure_http,
        search_engine=search_engine,
    )

    tool_schemas_by_name = {t["name"]: t["inputSchema"] for t in (*MCP_TOOLS, *SEARCH_MCP_TOOLS)}

    def _build_sdk_tools() -> list[types.Tool]:
        sdk_tools = []
        for spec in dispatcher.list_tools():
            # Support both mcp 2.x (input_schema) and mcp 1.x (inputSchema)
            if "input_schema" in types.Tool.model_fields:
                sdk_tools.append(types.Tool(
                    name=spec["name"],
                    description=spec["description"],
                    input_schema=spec["inputSchema"],
                ))
            else:
                sdk_tools.append(types.Tool(
                    name=spec["name"],
                    description=spec["description"],
                    inputSchema=spec["inputSchema"],
                ))
        return sdk_tools

    def _invoke_tool(name: str, arguments: dict[str, Any] | None):
        try:
            payload = dispatcher.call_tool(name, arguments or {})
            result = _mcp_tool_result(name, payload)
            serialized = result["content"][0]["text"]
            structured = parse_json(serialized.encode("utf-8"))
            text_block = types.TextContent(type="text", text=serialized)
            if "structured_content" in types.CallToolResult.model_fields:
                return types.CallToolResult(
                    content=[text_block],
                    structured_content=structured if isinstance(structured, dict) else {"result": structured},
                )
            return types.CallToolResult(
                content=[text_block],
                structuredContent=structured if isinstance(structured, dict) else {"result": structured},
            )
        except (CatalogError, RowActionError, DocumentError, ResourceLimit, KeyError, TypeError, ValueError) as exc:
            code = getattr(exc, "code", "CATALOG-MCP-ERROR")
            mcp_error_cls = getattr(mcp, "MCPError", None)
            if mcp_error_cls is not None:
                raise mcp_error_cls(code=-32000, message=str(exc), data={"ddkCode": code}) from exc
            raise

    init_params = inspect.signature(Server.__init__).parameters
    if "on_list_tools" in init_params:
        async def _on_list_tools(_ctx, _params):
            return types.ListToolsResult(tools=_build_sdk_tools())

        async def _on_call_tool(_ctx, params):
            return _invoke_tool(params.name, params.arguments)

        server = Server(
            server_name,
            version=__version__,
            on_list_tools=_on_list_tools,
            on_call_tool=_on_call_tool,
            get_tool_input_schema=lambda name: tool_schemas_by_name.get(name),
        )
    else:
        server = Server(server_name)

        @server.list_tools()
        async def _legacy_list_tools():
            return _build_sdk_tools()

        @server.call_tool()
        async def _legacy_call_tool(name: str, arguments: dict[str, Any] | None):
            return _invoke_tool(name, arguments)

    server.ddk_catalog_server = dispatcher  # type: ignore[attr-defined]
    return server
