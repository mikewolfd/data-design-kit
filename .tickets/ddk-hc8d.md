---
id: ddk-hc8d
status: closed
deps: []
links: [ddk-vovp]
created: 2026-12-20T21:49:12Z
type: bug
priority: 2
assignee: mikewolfd
tags: [viewer, mcp, products, parity]
---
# Expose top-level products summary in TypeScript MCP catalog_browse for Python/TS parity

User Outcome: AI/MCP clients calling catalog_browse on multi-product catalogs (such as eavs-clc's 9 ODPS domain products) receive the same top-level product names, descriptions, and grouped dataset lists on Cloudflare Workers (/api/mcp) as in Python DDK.

Seam: viewer/src/pages/api/mcp.ts (match src/ddk/catalog_access.py serve_catalog_browse returning filtered top-level products: [{alias, id, name, version, description, datasets}] when non-empty, skipping withheld/empty products).

Acceptance Criteria:
- POST /api/mcp tools/call catalog_browse returns top-level products matching Python serve_catalog_browse() (respecting disclosure != withheld and active dataset/query filters).
- Unit test added in viewer/tests/unit/browse-ux-mcp.test.ts and verified against eavs-clc multi-product fixture; zero inputSchema drift against src/ddk/schemas/mcp-tools.schema.json.


## Notes

**2026-12-20T22:19:40Z**

Shipped in PR #31 (mikewolfd/data-design-kit#31) and deployed live on ddk-viewer version 65fc0f8c-c620-4233-8469-cd2b1a937935 (100% traffic, exact 5-binding parity verified with --keep-vars). TypeScript MCP catalog_browse now emits filtered top-level products matching Python serve_catalog_browse(), guards withheld datasets against suffix hijacking, adds disclosed product/layer/role/series terms to query matching, and preserves MCP_TOOLS inputSchema. Live POST https://ddk.spicygov.ai/api/mcp catalog_browse(eavs-clc) verified HTTP 200 with 9 top-level products, 88 datasets, and 1 series.
