---
id: ddk-t1ow
status: closed
deps: []
links: [ddk-kqw7]
created: 2026-12-04T20:50:31Z
type: task
priority: 2
assignee: mikewolfd
tags: [civic-evidence, mcp]
---
# Expose a working search or structured-query route for each hosted catalog

Provide release-aware capability discovery across DDK and the owning MCPs. Congressional Tech's complete migration to search_docs is owned by ct-dcu6. Coordinate with SpicyGov on structured recipes and use owner disclosures to identify supported operations. See proposal 7 in /Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/PROPOSALS.md.

## Acceptance Criteria

On the public Cloudflare endpoints, a caller can discover search_docs and open a Congressional Tech passage with read_section. When full-text search is unavailable on a DDK catalog, discovery identifies a working structured read/query or owner route and its release. Test both paths and ensure guidance follows the retirement of search_text.

For a funding question, distinguish recipient rankings from an individual award lookup. Return the owner, table, release and period with the route. Check an award outside the Denali pilot as a coverage control. [Audit evidence](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/SPICYREGS-USA-SPENDING.md)

## Notes

**2026-12-04T20:58:08Z**

Use nominations to test scope-aware discovery. The checked Congressional Tech release contains referenced records in the 118th–119th Congresses, while SpicyGov has the wider 108th–119th series. Surface the appropriate owner and working record route. [Follow-up source inventory](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/evidence/congress-followup-sources.md).

**2026-12-04T21:14:00Z**

Coordinate the public nomination example with Congressional Tech [ct-5aeh](/Users/mikewolfd/Work/congressional-tech/.tickets/ct-5aeh.md). Test both same-named datasets by owner, period and inclusion rule on the hosted DDK catalog. Follow each returned route to a public record or an explicit coverage boundary.

**2026-12-06T04:17:00Z**

DDK-side capability discovery and fallback routing shipped & live-verified on `origin/main` (`09019e6`, `262c9dd`, `c0eab40`; `ddk-viewer` version `469a7ded-8763-4c76-b0b3-33b685976bc3`):

- `/api/catalogs/:id` and MCP `catalog_browse` now expose release-aware `activeReleaseId` (requiring `membership === 'complete'`), `capabilities.structuredRead`, `capabilities.rowAction`, and `capabilities.rowActionKinds` (`["inspect_row", "follow_relationship"]`).
- Unindexed catalogs (`spicygov`) advertise `search: false` and return structured `search_not_indexed` fallback guidance (`tool: "catalog_read"`, `endpoint: "/api/read"`, `activeReleaseId`, `catalogSha256`, and scoped `readPresets`) on both `POST /api/search` and MCP `catalog_search`.
- Live-verified on `https://ddk.spicygov.ai` for both `congressional-tech` (`activeReleaseId: urn:ddk:release:external:a04c846f5a1791dd757d9289`) and `spicygov` (`activeReleaseId: urn:ddk:release:external:330ab2a94221e67421cf005e`, 3 live read presets returned on `search_not_indexed`).
- Remaining cross-repo work (keeps ticket open): Congressional Tech `search_docs`/`read_section` migration (`ct-dcu6`), public nominations owner/period coordination (`ct-5aeh`), and SpicyGov funding/award coverage controls.

**2026-12-07T06:00:00Z**

All cross-repo acceptance criteria shipped and live-verified end-to-end:

- **Congressional Tech (`305f8486`, `congress-explorer-mcp` version `9055b459`, DDK sidecar release `urn:ddk:release:external:c5ea65c532818791c610a50e`):** Retired `search_text` completely (`ct-dcu6`), documented local `CONGRESS_MCP_SEARCH_ORIGIN` (`ct-g05y`), shipped compact PN normalization + referenced-only scope disclosure & SpicyGov routing on `nominations` (`ct-5aeh`), and published native `urn:ddk:search:source-map` (`allowPageOffsetColumns: ["page_offsets"]`).
- **SpicyGov / `spicy-regs` (`95953d905`, bridge release `urn:ddk:release:external:13f3cd2e23e10d48c6c47b53`):** Published plain-English `purpose`/`usage`/`limitations` scope guidance, `urn:ddk:catalog:lookup-keys`, and 4 new starter read presets across `nominations`, `usaspending-awards` (FY2025 Denali Commission agency 513 pilot scope), `usaspending-transactions`, `usaspending-recipients` (trailing-12-month rankings), `grants-opportunity-observations` (Grants.gov funding notices), and `oira-reviews`.
- **DDK Viewer (`67c7c16`, `f509c40`, `ddk-viewer` version `d5d67078-b7ca-4c36-b68b-3db1d788a619`):** Enriched `catalog_browse` (with optional `dataset` / `query` narrowing, `description`, `limitations`, `lookupKeys`, and `readPresets`) and `search_not_indexed` fallbacks; removed manual `searchSourceMap` override from `DDK_CATALOG_REGISTRATIONS` and verified zero-config native discovery live across all 4 verification gates.
- Ticket closed.
