"""Shared MCP server / tool dispatcher over admitted DDK catalogs (`ddk-citj`).

Exposes bounded catalog browse, compound-key lookup & filtered read, prepared
recipe execution, and read-only SQL over the same verified disclosure, audience,
and budget rules as Python and HTTP callers.
"""

from pathlib import Path

from .catalog_access import (
    CatalogError,
    serve_catalog_browse,
    serve_catalog_query,
    serve_catalog_read,
)
from .documents import DocumentError, ResourceLimit, json_dumps, parse_json


MCP_TOOLS = (
    {
        "name": "catalog_browse",
        "description": "List datasets, disclosed columns, versions, representations, and recipes in a pinned DDK catalog.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "audience": {"type": ["string", "null"], "enum": ["public", "local", None]},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "catalog_read",
        "description": "Read or point-lookup rows from a disclosed dataset version with typed filters, column projection, deterministic sort, and bound continuation cursor.",
        "inputSchema": {
            "type": "object",
            "required": ["datasetId"],
            "properties": {
                "datasetId": {"type": "string"},
                "versionId": {"type": "string"},
                "representationId": {"type": "string"},
                "columns": {"type": "array", "items": {"type": "string"}},
                "filters": {"type": "array", "items": {"type": "object"}},
                "sort": {"type": "array", "items": {"type": "object"}},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                "offset": {"type": "integer", "minimum": 0},
                "cursor": {"type": "string"},
                "pointLookup": {"type": "boolean"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "catalog_query",
        "description": "Run a pinned prepared catalog recipe or bounded read-only SELECT/WITH SQL query over explicitly bound versions.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "recipeId": {"type": "string"},
                "sql": {"type": "string"},
                "bindings": {"type": "object"},
                "parameters": {"type": "object"},
                "columnsByBinding": {"type": "object"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                "explain": {"type": "boolean"},
            },
            "additionalProperties": False,
        },
    },
)


class CatalogMcpServer:
    """In-process & stdio JSON-RPC 2.0 MCP adapter bound to one pinned catalog root."""

    def __init__(self, directory, *, expected_lock_sha256, permitted_roots=(), adapter=None,
                 scratch=None, audience=None, cursor_secret=None, allow_insecure_http=False):
        self.directory = Path(directory).resolve(strict=True)
        self.expected_lock_sha256 = expected_lock_sha256
        self.permitted_roots = tuple(permitted_roots) or (self.directory,)
        self.adapter = adapter
        self.scratch = scratch or (self.directory.parent / "scratch")
        self.audience = audience
        self.cursor_secret = cursor_secret
        self.allow_insecure_http = allow_insecure_http

    def list_tools(self):
        return list(MCP_TOOLS)

    def call_tool(self, name, arguments=None):
        args = dict(arguments or {})
        if name == "catalog_browse":
            aud = args.get("audience", self.audience)
            if self.audience is not None and aud != self.audience:
                raise CatalogError("CATALOG-AUDIENCE-REFUSED", "Requested audience exceeds server scope")
            return serve_catalog_browse(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                audience=aud,
            )

        if name == "catalog_read":
            return serve_catalog_read(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                dataset_id=args["datasetId"],
                version_id=args.get("versionId"),
                representation_id=args.get("representationId"),
                columns=args.get("columns"),
                filters=args.get("filters"),
                sort=args.get("sort"),
                limit=args.get("limit", 25),
                offset=args.get("offset", 0),
                cursor=args.get("cursor"),
                point_lookup=bool(args.get("pointLookup", False)),
                cursor_secret=self.cursor_secret,
                audience=self.audience,
                permitted_roots=self.permitted_roots,
                allow_insecure_http=self.allow_insecure_http,
            )

        if name == "catalog_query":
            if self.adapter is None:
                raise CatalogError("CATALOG-QUERY-UNAVAILABLE", "No query adapter configured for this catalog server")
            return serve_catalog_query(
                self.directory,
                expected_lock_sha256=self.expected_lock_sha256,
                adapter=self.adapter,
                scratch=self.scratch,
                permitted_roots=self.permitted_roots,
                sql=args.get("sql"),
                recipe_id=args.get("recipeId"),
                bindings=args.get("bindings"),
                parameters=args.get("parameters"),
                columns_by_binding=args.get("columnsByBinding"),
                limit=args.get("limit", 100),
                audience=self.audience,
                explain=bool(args.get("explain", False)),
            )

        raise CatalogError("CATALOG-MCP-UNKNOWN-TOOL", f"Unknown MCP tool {name!r}")

    def handle_rpc(self, request):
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
                    "serverInfo": {"name": "ddk-catalog-mcp", "version": "0.1.0"},
                    "capabilities": {"tools": {}},
                }
            elif method == "tools/list":
                result = {"tools": self.list_tools()}
            elif method == "tools/call":
                tool_name = params.get("name")
                tool_args = params.get("arguments") or {}
                payload = self.call_tool(tool_name, tool_args)
                # Strip Python-decoded rows when exactRows is available so JSON output preserves lossless ddk-exact-json-v1
                if isinstance(payload, dict) and "exactRows" in payload:
                    wire_payload = {k: v for k, v in payload.items() if k != "rows"}
                else:
                    wire_payload = payload
                result = {
                    "content": [{"type": "text", "text": json_dumps(wire_payload)}],
                    "structuredContent": parse_json(json_dumps(wire_payload).encode("utf-8")),
                }
            else:
                return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        except (CatalogError, DocumentError, ResourceLimit, KeyError, TypeError, ValueError) as exc:
            code = getattr(exc, "code", "CATALOG-MCP-ERROR")
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": str(exc), "data": {"ddkCode": code}},
            }
