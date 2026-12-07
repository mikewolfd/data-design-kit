---
id: ddk-lsga
status: closed
deps: []
links: []
created: 2026-12-04T20:20:30Z
type: bug
priority: 3
assignee: mikewolfd
---
# Serve a known grant through a narrow DDK filter with its identifying and descriptive fields

On the same disclosed grants artifact (11f94a441ddd04369bc6e4b890982770758abd03c8244ca58ea1968e7cc2d629), the owning SpicyGov MCP returned CMS-RHT-26-001. DDK returned the identifier at limit 1 with one column, but a three-column request at limit 1 hit the remote Parquet range limit and returned unknown/incomplete. Iowa provides a positive record for testing. There is no evidence of a lost row.

## Acceptance Criteria

Reproduce the narrow and wider projections against the same published pin. Return the grant’s identifying fields within budget or offer an explicit, successful route to the same evidence. Preserve unknown/incomplete if reads exhaust the budget.

Use CMS-RHT-26-001 as the Grants.gov opportunity control. Reopen that opportunity with its own amount definition. Use FAIN RHTCMS332065 when the question instead calls for an actual award or federal transaction. [Audit evidence](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/AWARD-SOURCE-DECISIONS.md)

## Notes

**2026-12-04T20:22:35Z**

December 4 audit: /Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/AUDIT.md. Reproduction and source comparisons in evidence/iowa.md.

**2026-12-07T02:55:00Z**

Closed after live verification on `https://ddk.spicygov.ai` (`ddk-viewer` version `469a7ded-8763-4c76-b0b3-33b685976bc3`, following commits `262c9dd` and `c0eab40` introducing row-group stats pruning, 2-stage late materialization, and coalesced `offset_index` prefetch in `viewer/src/server/hyparquet-shards.ts`):

- Live MCP `catalog_read` on `spicygov/grants-opportunity-observations` filtered by `opportunity_number = 'CMS-RHT-26-001'` (`limit: 1`) now succeeds within budget across narrow and wider projections:
  - 1-col (`["opportunity_number"]`): `CMS-RHT-26-001` (`10.45s`)
  - 3-col (`["opportunity_number", "title", "agency_name"]`): `CMS-RHT-26-001` / `Rural Health Transformation Program` / `Center for Medicare and Medicaid Services` (`4.65s`)
  - 5-col (`["opportunity_number", "title", "agency_code", "agency_name", "snapshot_date"]`): all 5 fields returned (`4.24s`)
- Opportunity vs. federal award distinction: `CMS-RHT-26-001` is the Grants.gov opportunity control in `grants-opportunity-observations`; actual obligated federal awards/transactions use FAIN `RHTCMS332065` (outside the FY2025 Denali Commission pilot currently in `usaspending-awards`, with coverage boundary surfaced in Phase 3B / `ddk-t1ow`).
- Unknown/incomplete error semantics remain preserved when a query genuinely exhausts remote Range/byte budgets.
