# DDK Multi-Origin Shadow Parity & Domain Cutover Runbook

**Status, December 22, 2026:** The strict parity gate passed across Layers 1–3 on December 4. **The data hosts have not been cut over.** On December 22, `/api/catalogs` returned 404 on `data.spicygov.ai` and `congressional-data.spicygov.ai`, and `mcp.spicygov.ai` redirected to `https://spicygov.ai/mcp/`. Re-run Section 3 and get owner approval before any route change.  
**Ticket:** [ddk-7kgq](../.tickets/ddk-7kgq.md) (`status: closed`, December 4, 2026)  
**Earlier blocker:** `ss-ixig` (`bill-family` Parquet footer budget exceeded in `spicy-regs`). The strict gate passed with all eight pilot families fresh. The upstream ticket status was not checked.

---

## 1. Architecture & Runtime Configuration

The shared DDK Viewer (`viewer/wrangler.jsonc`, Worker name `ddk-viewer`) mounts multiple remote R2/HTTP bridge origins simultaneously without copying data or mutating legacy static pointers:

- **Platform mode (`vars.DDK_PLATFORM`):** `cloudflare` (`DDK_VIEWER_AUDIENCE`: `public`)
- **Edge read deadline (`DDK_EDGE_READ_DEADLINE_MS`):** Defaults to `15000` ms (`edgeReadDeadlineMs()` in `viewer/src/server/cloudflare-platform.ts`, clamped to `[1000, 30000]`)
- **Explicit HTTP User-Agent:** `ddk-viewer/0.1` on R2 `HEAD`/`GET` Range requests (`CloudflareR2ObjectStore`, `HttpRangeSession`) and SereneDB `POST /v1/search` calls (`SereneDbSearchClient`)
- **Pointer-chain resolution (`pointerKey`):** `ddk-remote-pointer-v1` -> `release_manifest` (SHA-256 verified) -> `catalog.lock.json` (SHA-256 verified) -> `catalog.ddk.json` & `catalog.report.json`, reusing cached catalog state when `catalogSha256` matches
- **Search integration (`DDK_SERENEDB_URL`):** `https://spicyengine.45.55.61.191.sslip.io` (optional auth secrets via `wrangler secret put`: `DDK_SERENEDB_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`); `searchSourceMap` maps virtual engine source IDs back to catalog datasets and disclosed snippet fields while keeping undisclosed fields redacted and omitting empty `identifier` values

### Multi-Origin `DDK_CATALOG_REGISTRATIONS` Payload

This is the two-catalog payload used for the December 2 shadow run. The hosted viewer now serves six catalogs: `congressional-tech`, `spicygov`, `spicyregs`, `spicyentities`, `refspec` and `eavs-clc`. Use the deployed configuration for a cutover, not this example.

```json
[
  {
    "id": "congressional-tech",
    "prefix": "",
    "publicBaseUrl": "https://congressional-data.spicygov.ai",
    "pointerKey": "ddk-catalogs/congressional-tech/current.json",
    "navigationLabel": "Congressional Tech",
    "searchSourceMap": {
      "archive-documents": {
        "dataset": "detail",
        "keyFields": ["link_key"],
        "keyEncoding": "hex",
        "allowSnippetFields": ["body"],
        "snippetSourceFields": {
          "title": ["archive_title", "meeting_ref_title", "usable_link_text", "filename", "link_text", "package_id", "link_key"]
        }
      }
    }
  },
  {
    "id": "spicy-regs",
    "prefix": "",
    "publicBaseUrl": "https://data.spicygov.ai",
    "pointerKey": "ddk-catalogs/spicy-regs/current.json",
    "navigationLabel": "SpicyRegs"
  }
]
```

---

## 2. Shadow-Mode Parity Receipts (Verified 2026-12-02)

These are the first receipts, taken while `ss-ixig` still blocked the strict gate. The passing December 4 results, with their release identities, are in [ddk-7kgq](../.tickets/ddk-7kgq.md).

### Layer 1: Python Bridge, Iceberg v2, Legacy Manifest & Byte-Range Gate

Script: `scripts/shadow_parity_gate.py`

1. **Strict fail-closed freshness check** (`PYTHONDONTWRITEBYTECODE=1 .venv/bin/python scripts/shadow_parity_gate.py`):
   - **Exit code:** `1` (`status: "failed"`, expected fail-closed behavior while `ss-ixig` blocks `spicy-regs` bridge publication)
   - **Stale pilot families flagged (`8/8`):** `amendments`, `bill-family`, `committee-rosters`, `federal-register`, `members`, `nominations`, `roll-call-votes`, `rulemaking`
2. **Read-only consumer parity check** (`PYTHONDONTWRITEBYTECODE=1 .venv/bin/python scripts/shadow_parity_gate.py --allow-stale-spicy-regs`):
   - **Exit code:** `0` (`status: "ok_with_stale_upstream_warning"`, `legacy_pointers_unchanged: true`, `consumer_readback_parity: "passed"`)
   - **`congressional-tech`:** Bridge release `148c64522df112b59a31ea89f9c51ce65faf7d2ace6c1e727e4abc6c014da376` matched legacy release `679a31123e4dee717043efe5090834c111364b6fd81655c89ee2f1bb916f06bf`, `body_text` SHA-256 `ad7ed1cca0ea6dfca87c9f706599c10fe6651afefeaa2b5af8b6713ffde8585c`, `35` datasets, `35/35` legacy Parquet files matched, `35/35` Iceberg v2 `metadata.json` snapshots verified, Range tails all `< 16 MiB` (`meetings` `8,750,137` B / footer `24,836` B; `witnesses` `10,072,695` B / `13,321` B; `committees` `33,059` B / `2,325` B; `detail` `41,632,228` B / `49,868` B)
   - **`spicy-regs`:** Bridge release `553b4a8cc689eb8fc333b6e282d26c1d09315f4422aac7266b834445b6a50ceb`, `40` datasets, `40/40` Iceberg v2 `metadata.json` snapshots verified, Range tails verified across representative families (`congress-bills` `49,845,057` B / `2,385,096` B; `members` `419,005` B / `7,281` B; `roll-call-votes` `1,900,764` B / `12,850` B; `amendments` `3,039,562` B / `24,736` B; `nominations` `928,993` B / `29,789` B; `committee-assignments` `386,296` B / `32,507` B; `federal-register` `283,241,328` B / `4,811,488` B; `agency-lifecycle-stats` `10,455` B / `3,486` B; `proceedings` `21,691,741` B / `218,482` B)

### Layer 2: Viewer Service, Hyparquet HTTP Range, MCP & SereneDB Check

Script: `viewer/scripts/shadow-parity-check.ts`

The search check expects a lowercase hexadecimal `link_key` and a locator with
`versionId: null`. Restricted Viewer and MCP hits omit the native `passage`
object. A `body` label can also come from a fallback to the title. The check
expects native excerpt text when all title source fields are granted and
expects a redacted excerpt when any title source field is withheld.

- **Result:** `status: "ok"`, `ct_datasets: 35`, `sr_datasets: 40`, `tables_verified: 13`, `0` errors
- **MCP & Hyparquet Range telemetry:**
  - `congressional-tech/meetings` (`18,778` rows): `6` Range requests, `10,804,054` bytes fetched
  - `congressional-tech/witnesses` (`176,492` rows): `2` Range requests, `3,711,263` bytes fetched
  - `congressional-tech/committees` (`819` rows): `2` Range requests, `47,106` bytes fetched
  - `congressional-tech/detail` (`320,927` rows): `5` Range requests, `5,145,173` bytes fetched
  - `spicy-regs/congress-bills` (`422,462` rows): `3` Range requests, `2,681,915` bytes fetched
  - `spicy-regs/members` (`12,770` rows): `2` Range requests, `428,096` bytes fetched
  - `spicy-regs/roll-call-votes` (`30,738` rows): `2` Range requests, `1,904,286` bytes fetched
  - `spicy-regs/amendments` (`68,323` rows): `3` Range requests, `248,773` bytes fetched
  - `spicy-regs/nominations` (`27,682` rows): `3` Range requests, `140,103` bytes fetched
  - `spicy-regs/committee-assignments` (`25,190` rows): `3` Range requests, `71,973` bytes fetched
  - `spicy-regs/federal-register` (`1,013,629` rows): `3` Range requests, `5,426,382` bytes fetched
  - `spicy-regs/agency-lifecycle-stats` (`344` rows): `1` Range request, `10,455` bytes fetched
  - `spicy-regs/proceedings` (`173,116` rows): `3` Range requests, `477,877` bytes fetched
- **SereneDB parity (`https://spicyengine.45.55.61.191.sslip.io`):** release `679a31123e4dee717043efe5090834c111364b6fd81655c89ee2f1bb916f06bf`, `320,663` indexed docs, query `"appropriations"` matched `5/5` hits against direct `/v1/search` with unredacted `body` snippets and valid `detail` locators (`urn:ddk:version:external:detail:c89c9513fc7cdf50`).

### Layer 3: Headless Chromium Playwright Browser Parity & WCAG 2.2 AA

Spec: `viewer/tests/browser/shadow-parity.spec.ts`

- **Command (opt-in `DDK_SHADOW_PARITY=1`):**
  ```bash
  NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
  DDK_SHADOW_PARITY=1 PLAYWRIGHT_AUTO_SERVER=1 DDK_PLATFORM=cloudflare \
  DDK_SERENEDB_URL=https://spicyengine.45.55.61.191.sslip.io \
  DDK_CATALOG_REGISTRATIONS='[{"id":"congressional-tech","prefix":"","publicBaseUrl":"https://congressional-data.spicygov.ai","pointerKey":"ddk-catalogs/congressional-tech/current.json","navigationLabel":"Congressional Tech","searchSourceMap":{"archive-documents":{"dataset":"detail","keyFields":["link_key"],"keyEncoding":"hex","allowSnippetFields":["body"],"snippetSourceFields":{"title":["archive_title","meeting_ref_title","usable_link_text","filename","link_text","package_id","link_key"]}}}},{"id":"spicy-regs","prefix":"","publicBaseUrl":"https://data.spicygov.ai","pointerKey":"ddk-catalogs/spicy-regs/current.json","navigationLabel":"SpicyRegs"}]' \
  ./viewer/node_modules/.bin/playwright test --config=viewer/playwright.config.ts tests/browser/shadow-parity.spec.ts
  ```
- **Result:** `1 passed (45.2s)` (test case `29.6s`): verified `/api/catalogs` discovery (`congressional-tech`, `spicy-regs`), `/api/search` via SereneDB (`3` hits, unredacted snippets, `detail` locators), CT (`35` datasets, `meetings` table `/api/read`, `Download this page (JSON) ↓` row-count match, `0` Axe WCAG 2.2 AA violations), catalog switcher to `spicy-regs` (`40` datasets, `federal-register` table `/api/read`, `0` Axe WCAG 2.2 AA violations), and `0` uncaught `pageerror` events.

---

## 3. Repeatable Shadow Gate Commands

Re-run all 3 layers (read-only) before approving production DNS/Worker route cutover:

```bash
# Layer 1 — Strict gate (MUST exit 0 before cutover)
PYTHONDONTWRITEBYTECODE=1 .venv/bin/python scripts/shadow_parity_gate.py

# Layer 2 — Viewer + Hyparquet Range + MCP + SereneDB readback check
NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
  npx --prefix viewer tsx viewer/scripts/shadow-parity-check.ts

# Layer 3 — Playwright SSR + client + WCAG 2.2 AA check (after `npm --prefix viewer run build:node`)
NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
  DDK_SHADOW_PARITY=1 PLAYWRIGHT_AUTO_SERVER=1 DDK_PLATFORM=cloudflare \
  DDK_SERENEDB_URL=https://spicyengine.45.55.61.191.sslip.io \
  DDK_CATALOG_REGISTRATIONS='[{"id":"congressional-tech","prefix":"","publicBaseUrl":"https://congressional-data.spicygov.ai","pointerKey":"ddk-catalogs/congressional-tech/current.json","navigationLabel":"Congressional Tech","searchSourceMap":{"archive-documents":{"dataset":"detail","keyFields":["link_key"],"keyEncoding":"hex","allowSnippetFields":["body"],"snippetSourceFields":{"title":["archive_title","meeting_ref_title","usable_link_text","filename","link_text","package_id","link_key"]}}}},{"id":"spicy-regs","prefix":"","publicBaseUrl":"https://data.spicygov.ai","pointerKey":"ddk-catalogs/spicy-regs/current.json","navigationLabel":"SpicyRegs"}]' \
  ./viewer/node_modules/.bin/playwright test --config=viewer/playwright.config.ts tests/browser/shadow-parity.spec.ts
```

---

## 4. Mandatory Pre-Cutover Freshness Gate (`ss-ixig`)

`ddk-7kgq` closed on December 4 after the strict gate passed with all eight families fresh, followed by Layers 2 and 3. That result covers the releases it names. Before cutting over `data.spicygov.ai`, confirm that all of the following hold for the current releases:

1. **Fix `ss-ixig` in `spicy-stack/spicy-regs`:** Strip or externalize internal `source_columns.v2` checkpoints (`21.9–73.2 MiB`) from public `bill-family` Parquet footers while keeping DDK's 16 MiB (`src/ddk/catalog_access.py`) / 32 MiB (`viewer/src/server/hyparquet-shards.ts`) footer budgets intact.
2. **Re-run `publish-ddk-bridge.yml` (`mode=publish`) in `mikewolfd/spicy-regs`:** Confirm clean publish across all 8 pilot families (`amendments`, `bill-family`, `committee-rosters`, `federal-register`, `members`, `nominations`, `roll-call-votes`, `rulemaking`).
3. **Re-verify strict Layer 1 gate:** `PYTHONDONTWRITEBYTECODE=1 .venv/bin/python scripts/shadow_parity_gate.py` exits **`0`** (zero stale families), followed by fresh Layer 2 and Layer 3 passes.

---

## 5. Production Cutover Procedure & Legacy Pointer Preservation

During shadow burn-in and initial cutover, **legacy static pointers remain untouched in R2**:

| Surface | Preserved Legacy Pointer | Baseline SHA-256 (Observed 2026-12-02) |
|---|---|---|
| Congressional Tech Archive | `https://congressional-data.spicygov.ai/viewer-publications/manifest.json` | `90f356304ffee036bc392ec5cd735e88a0069a41f22a117a297f552c1e19f57f` |
| Congressional Tech Body Text | `https://congressional-data.spicygov.ai/derived/body_text/current.json` | `798ba9f2218f1b1f24e8792346b6710a94834b9896dc5c198f8ca60716b09173` |
| SpicyRegs Generation Registry | `https://data.spicygov.ai/publication.v2.json` | `6187ecb2bbb189ac5794d6d5d50169f77ec6a29c13f29939fc460c8d118a5dd6` |
| SpicyRegs Rulemaking Latest | `https://data.spicygov.ai/materialized/rulemaking/latest.json` | `552bed0608435c1616cfa118b8ac35524cb3aeb1a8fb328432dded938a7d9633` |

### Worker & Domain Route Cutover Order

1. **Deploy `ddk-viewer` Cloudflare Worker (`viewer/`):**
   - Build & verify `npm --prefix viewer run build` against `viewer/wrangler.jsonc` (`compatibility_date: 2026-03-01`, `nodejs_compat`).
   - Configure Worker environment vars/secrets (`DDK_PLATFORM=cloudflare`, `DDK_VIEWER_AUDIENCE=public`, `DDK_SERENEDB_URL=https://spicyengine.45.55.61.191.sslip.io`, `DDK_CATALOG_REGISTRATIONS`, plus any required `wrangler secret put` tokens).
   - Verify `https://ddk-viewer.<account>.workers.dev/api/catalogs` returns both `congressional-tech` and `spicy-regs`, `/api/read` succeeds via HTTP Range, `/api/search` returns SereneDB hits, and `/api/mcp` responds to `catalog_browse` and `catalog_read`.
2. **Swap public data & UI hostnames sequentially (keeping raw object paths working):**
   - **Data + UI routes:** Bind Cloudflare Worker custom domains/routes so UI, `/api/read`, `/api/search`, and `/api/catalogs` paths on `congressional-data.spicygov.ai` and `data.spicygov.ai` route through `ddk-viewer` (while keeping `generations/*`, `materialized/*`, `viewer-publications/*`, `derived/*`, and `ddk-catalogs/*` raw object keys served cleanly for direct R2 / Hyparquet / legacy downloads).
   - **MCP endpoint (`mcp.spicygov.ai`):** Point `mcp.spicygov.ai` MCP JSON-RPC traffic to DDK Viewer's `/api/mcp` handler (`createCatalogMcpServer`), after confirming parity for `congressional-tech` and `spicy-regs` tools (`catalog_browse`, `catalog_read`, `catalog_search`).
3. **Post-cutover smoke checks:** Immediately run Layer 1 (`shadow_parity_gate.py`), Layer 2 (`shadow-parity-check.ts`), and Layer 3 (`playwright test ... shadow-parity.spec.ts`) pointing at the cut-over public domains.

---

## 6. Instant Rollback Procedure

Because bridge writes go strictly under `ddk-catalogs/...` and legacy pointers remain untouched during burn-in:

1. Revert the Cloudflare Worker route / DNS bindings on `mcp.spicygov.ai`, `data.spicygov.ai`, and `congressional-data.spicygov.ai` back to the legacy Worker/static-R2 origins.
2. No R2 backfill, pointer re-upload, or data mutation is required—legacy consumers immediately resolve the unchanged `viewer-publications/manifest.json`, `derived/body_text/current.json`, `publication.v2.json`, and `materialized/rulemaking/latest.json` objects.
3. For a bad DDK bridge pointer without reverting Worker routes, rotate `ddk-catalogs/<catalog>/current.json` back to the prior verified `release_manifest` object (pointer swaps fail closed on SHA-256 mismatch).

---

## 7. Post-Cutover Family-by-Family Pipeline Retirement Order

Retire legacy custom publication and consumer scaffolding only after 7+ days of clean production burn-in per surface:

1. **Stage 1 — Consumer UI & MCP shims (`spicycongress`, `spicygov`, `mcp.spicygov.ai`):** Retire legacy custom Viewer/MCP glue once DDK Viewer `/`, `/api/read`, `/api/search`, and `/api/mcp` serve 100% of production traffic with zero P0/P1 regressions.
2. **Stage 2 — `congressional-tech` archive static manifests:** Switch `ct-zg0z` publication strictly to native DDK catalogs; keep `viewer-publications/` and `derived/body_text/current.json` read-only until all downstream external scripts migrate, then archive.
3. **Stage 3 — `spicy-regs` 8 pilot families (`ss-16ch` -> native DDK):** Retire legacy `publication.v2.json` and `materialized/rulemaking/latest.json` dual-write pointers family-by-family in dependency-safe order:
   1. Reference / low-churn dimensions first: `members`, `committee-rosters` (`committee-assignments`), `nominations`
   2. Medium legislative tables: `roll-call-votes`, `amendments`, `rulemaking` (`agency-lifecycle-stats`, `proceedings`)
   3. Heavy core tables last: `federal-register` (`283 MB`, `1.01M` rows), `bill-family` (`congress-bills`, post-`ss-ixig`)
4. **Stage 4 — Remaining non-pilot `spicy-regs` families (32 other R2 datasets):** Only retire legacy `publication.v2.json` pointers completely once every consumer dataset has parity coverage and bridge retirement sign-off.
