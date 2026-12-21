---
id: ddk-nxm7
status: closed
deps: []
links: [ddk-27mc]
created: 2026-12-20T18:25:48Z
type: bug
priority: 1
assignee: mikewolfd
tags: [viewer, mcp, cloudflare]
---
# Investigate HTTP 500 on Cloudflare Workers /api/mcp endpoint (pre-existing on ab74e68b and fd3fa900)

Live smoke testing on ddk.spicygov.ai showed both GET and POST /api/mcp return an empty HTTP 500 on Cloudflare Workers (confirmed pre-existing on both previous deployment ab74e68b and new deployment fd3fa900, while Node unit tests pass). Likely caused by runtime incompatibility in @modelcontextprotocol/sdk or Ajv dynamic code evaluation under workerd.

## Design

Capture exact runtime exception via wrangler tail or local workerd/miniflare preview against /api/mcp, replace any workerd-incompatible dynamic eval or Node-only assumption in viewer/src/pages/api/mcp.ts, and add a Cloudflare Worker runtime test covering initialize, tools/list, and tools/call catalog_ontology(view='index').

## Acceptance Criteria

POST https://ddk.spicygov.ai/api/mcp handles initialize, tools/list, and tools/call catalog_ontology({view:'index'}) with HTTP 200 and valid JSON-RPC responses on Cloudflare Workers.


## Notes

**2026-12-20T18:33:43Z**

Promoted to P1 (greenfield #1 immediate fix): unblocks live AI/MCP clients on https://ddk.spicygov.ai/api/mcp and activates the new view='index' + concepts ontology tool.

**2026-12-20T21:07:20Z**

Resolved in mikewolfd/data-design-kit#29 and deployed live to ddk.spicygov.ai (Worker version 580a9e61-4a24-483b-9d44-66d4acdce5ce). Replaced top-level ajv.compile/new Function with zero-eval validator (MCP chunk 451 KiB -> 207 KiB); verified HTTP 200 live on GET/POST /api/mcp (initialize, tools/list, catalog_ontology view='index', catalog_browse across all 6 catalogs).
