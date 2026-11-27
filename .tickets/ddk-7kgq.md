---
id: ddk-7kgq
status: open
deps: [ddk-m8rm]
links: [ddk-8ror, ddk-x3uy]
created: 2026-11-25T20:29:43Z
type: task
priority: 1
assignee: mikewolfd
tags: [ddk-migration, parity, cutover, viewer, mcp, serenedb]
---
# Run shadow-mode consumer parity gate across DDK Viewer, MCP and SereneDB before domain cutover

Stand up a repeatable shadow-mode parity gate pointing the shared DDK Viewer, DDK MCP server, and Cloudflare/SereneDB runtime at the live `congressional-tech` (`ct-zg0z`) and `spicy-regs` (`ss-16ch`) DDK bridge catalogs and verify record pages, filter/sort/join traversals, MCP responses, downloads, and SereneDB full-text search hits against the live legacy apps before cold-swapping public domains. Proves users see equal or better results with zero broken links, missing datasets, or silent schema drift on cutover day.

## Design

Run read-only shadow checks against real bridge-published catalogs for both `spicycongress` (hearings archive via `ct-zg0z` + 6 legislative families via `ss-16ch` + release-bound SereneDB body text / `ct-0a35`) and `spicygov` (`federal-register` + `rulemaking` pilot via `ss-16ch`, expanding family-by-family). Verify anonymous HTTP readback + Arrow schema parity (`ddk.publication`), Playwright UI journeys in DDK Viewer, DDK MCP vs legacy `explorer_mcp`/`mcp.spicygov.ai`, and SereneDB passage/citation recall. Keep legacy static pointers untouched during burn-in so rollback is an instant DNS/Worker route flip.

## Acceptance Criteria

(1) Automated shadow parity suite passes against live or staging bridge catalogs for `spicycongress` (archive + 6 legislative families) and `spicygov` (`federal-register` + `rulemaking` pilot). (2) Browser, MCP, and SereneDB checks confirm matching record counts, field values, cross-table joins, citations, and original-file links with zero P0/P1 regressions vs legacy `apps/site`, `spicy-stack/spicygov`, and legacy MCP endpoints. (3) Produces a signed-off cutover and instant-rollback runbook documenting the exact route swap (`congressional-data.spicygov.ai`, `data.spicygov.ai`, `mcp.spicygov.ai`) and post-cutover family-by-family pipeline retirement order.

