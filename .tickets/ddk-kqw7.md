---
id: ddk-kqw7
status: closed
deps: []
links: [ddk-s0qv, ddk-t1ow]
created: 2026-12-04T20:20:30Z
type: bug
priority: 2
assignee: mikewolfd
---
# Make hosted Congressional Tech catalog search results reopen the matching record and passage

DDK catalog_search on East Palestine returned eight different hits with the same locator {catalogId:congressional-tech,dataset:detail,datasetId:urn:ddk:dataset:detail,versionId:null}, no row key or openable passage. The Pennsylvania conservation query reproduced the same locator shape. Congressional Tech search_docs/read_section opened the matching Senate testimony. In DDK even a valid row obtained through catalog_read returned action_unavailable (501) from catalog_row_action inspect_row.

## Acceptance Criteria

On the public bridge, obtain a stable keyed locator and a usable passage or document action for two distinct hits, including Alan Shaw’s East Palestine testimony. Verify the real returned locator can be reopened; if inspect_row is unsupported, disclose that before offering it and give a working read route. Check the deployed congressional mapping alongside ddk-s0qv.

Test the returned passage against the Congressional Tech original for that exact rail result. Reuse the owner’s reading and pass through its record and page identifiers. [Audit evidence](/Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/evidence/rail-and-bridge.md)

## Notes

**2026-12-04T20:22:34Z**

December 4 audit: /Users/mikewolfd/Work/artifacts/civic-evidence-audit-20261204/AUDIT.md. Reproduction and source comparisons in evidence/rail-and-bridge.md.

**2026-12-06T04:17:00Z**

Closed on `origin/main` (commits `09019e6`, `262c9dd`, `c0eab40`; deployed `ddk-viewer` Worker version `469a7ded-8763-4c76-b0b3-33b685976bc3` on `https://ddk.spicygov.ai`).

- Emitted keyed hex binary search locators (`primaryKey: { link_key }`) via live `DDK_CATALOG_REGISTRATIONS` (`keyFields: ["link_key"], keyEncoding: "hex", allowSnippetFields: ["body"]`) and canonicalized hex binary keys in `src/ddk/row_actions.py`, `viewer/src/domain/row-actions.ts`, and `viewer/src/server/hyparquet-shards.ts`.
- Implemented `CloudflareEdgeCatalogService.rowAction()` supporting `inspect_row` and `follow_relationship` with `rowActionKinds` advertised in discovery, plus row-group binary/int stats pruning, 2-stage late materialization, and coalesced `offset_index` prefetch for wide Parquet tables (`detail.parquet`, 45 columns).
- Live-verified on `https://ddk.spicygov.ai`:
  - `POST /api/search` `"East Palestine"` returns distinct keyed locators (`6aec1123829dd0d4`, `1b708f13b9145e7f`, `7fe63299f39d544d`).
  - `POST /api/read` and MCP `catalog_read` reopen `6aec1123829dd0d4` (`CHRG-118hhrg53961.pdf`, 1 exact row).
  - MCP `catalog_row_action` (`inspect_row`) reopens two distinct hits (`6aec1123829dd0d4` -> `CHRG-118hhrg53961.pdf`, and `1b708f13b9145e7f` -> `Final East Palestine Commerce Committee Testimony.pdf`), both returning `status: "singular"` with all 45 disclosed fields.
