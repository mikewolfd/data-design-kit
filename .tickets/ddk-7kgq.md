---
id: ddk-7kgq
status: closed
deps: [ddk-m8rm]
links: [ddk-8ror, ddk-x3uy, ddk-4lpj]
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

## Shadow Parity Execution & Cutover Readiness (2026-12-02)

Status stays **`open`** pending upstream `spicy-regs` fix **`/Users/mikewolfd/Work/spicy-stack/.tickets/ss-ixig.md`** (`bill-family` embeds 21.9–73.2 MiB `source_columns.v2` checkpoints in public Parquet footers, blocking strict `mode=publish` freshness in `mikewolfd/spicy-regs` Run `46934322117`).

Verified read-only 3-layer shadow parity harness & hardened Viewer runtime (`viewer/src/server/cloudflare-platform.ts`, `hyparquet-shards.ts`, `serenedb-search.ts`):

- **Layer 1 (`scripts/shadow_parity_gate.py`):** Strict mode exits `1` (fail-closed across `8/8` stale `spicy-regs` pilot families blocked by `ss-ixig`). `--allow-stale-spicy-regs` exits `0` (`ok_with_stale_upstream_warning`, `legacy_pointers_unchanged: true`), verifying `congressional-tech` (`148c6452...`, `35/35` legacy Parquet + `body_text` `ad7ed1cc...` + `35/35` Iceberg v2 snapshots) and `spicy-regs` (`553b4a8c...`, `40/40` Iceberg v2 snapshots + Range tails `< 16 MiB`).
- **Layer 2 (`viewer/scripts/shadow-parity-check.ts`):** Exits `0` against both live R2 bridges (`35` CT + `40` SR datasets), MCP `catalog_browse`/`catalog_read` across `13` representative tables via coalesced Hyparquet HTTP Range (`detail` `320,927` rows in `5` requests / `5.15 MB`; `federal-register` `1,013,629` rows in `3` requests / `5.43 MB`), and live SereneDB (`https://spicyengine.45.55.61.191.sslip.io`, release `679a3112...`, `320,663` docs, `5/5` hits matching direct `/v1/search` with unredacted `body` snippets and `detail` locators).
- **Layer 3 (`viewer/tests/browser/shadow-parity.spec.ts`):** Opt-in Playwright live run (`DDK_SHADOW_PARITY=1`) passed `1/1` (`45.2s` total, `29.6s` test), verifying `/api/catalogs`, `/api/search` via SereneDB, CT (`35` datasets, `meetings` `/api/read`, page JSON export, `0` Axe WCAG 2.2 AA violations), and SpicyRegs (`40` datasets, `federal-register` `/api/read`, `0` Axe WCAG 2.2 AA violations).
- **Runbook & Closing Gate:** Signed-off shadow parity & instant-rollback cutover runbook documented in [docs/shadow-cutover-runbook.md](../docs/shadow-cutover-runbook.md). Close `ddk-7kgq` only after `ss-ixig` ships, `publish-ddk-bridge.yml` (`mode=publish`) completes cleanly across all 8 pilot families, and strict `scripts/shadow_parity_gate.py` exits `0`.

## Closed 2026-12-04

Strict live shadow parity passed against the SpicyGov Wave 4A bridge (`spicy-regs` release `5a52723e937cd2950d96333c595d223d6859781de76d0744c5568f8f193aab60`, publisher commit `d8e5da92`) and the `congressional-tech` bridge (release `52afed88034dca7c45e18ce49b601643c41c6e51eda1f5e5867b6e3b5bd31b47`).

- Layer 1 exited 0 in 20.92 s. All eight pilot families were fresh under the strict gate.
- Layer 2 exited 0 in 47.22 s. Viewer and MCP verified 13 tables and matched five direct SereneDB hits. Both omitted the undisclosed `source_url` on public `detail` hits.
- Layer 3 exited 0 in 31.06 s. The opt-in Playwright test read live rows from both catalogs, checked search and JSON export, and reported zero accessibility violations on the two tested screens.
