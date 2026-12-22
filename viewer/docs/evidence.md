# Viewer evidence and early milestones

Records kept from the viewer's first weeks, in November 2026. Current instructions are in the [viewer guide](../README.md), and current test results are in [verification](../../docs/verification.md).

## Where the archive is

This viewer was built in a standalone repository and moved into the Data Design Kit without its `outputs/` folder, because the kit keeps generated research and run evidence outside the repository. The original repository at `~/Documents/Codex/2026-11-06/ddk-viewer` is the evidence archive. `outputs/` paths in these docs refer to it, and historical commit IDs in the `dv-*` tickets now under root `.tickets/` resolve there; the import commit maps them to their new IDs. Retained captures under `fixtures/applications/` record absolute paths into it as provenance. Ticket IDs, closed status and historical notes survived the November 13 consolidation.

## Test milestones

**November 13, 2026 generic viewer validation:** 124 unit tests and 74 browser tests passed with zero skips; type checking and build passed. [SpicyGov slice scope and evidence](../../docs/archive/verification-2026-11.md#november-13-2026-spicygov-generic-viewer-slice) distinguish fresh native/HTTP checks from historical Commerce replay. The [earlier installed and viewer milestone](../../docs/archive/verification-2026-11.md#november-13-2026-zero-skip-installed-and-viewer-checks) retains its original source and native identities. Work is tracked in the repository-root [.tickets](../../.tickets/) store and [prioritized backlog](../../docs/work-backlog.md); `tk` finds that store from this directory. The later `0.1.0.dev7` qualification passed 166 viewer unit tests and 95 browser tests in each of two modes; the [portable handoff](../../.tickets/ddk-c7v1.md) is complete.

In the evidence archive, `outputs/handoff.md` links exact source/catalog identities and separate reviews, and the Congress integration report (`outputs/viewer-congress-integration-20261106/report.md`) records 60 unit passes, one intentional native-execution skip, clean type checking/building, nine focused browser passes, 33 default-viewer browser passes and five preserved-application browser passes. Its independent comparison matches all 52 retained Congress rows across 17 files. The earlier SpicyRegs closeout, `outputs/verification.json` and the source ZIPs there remain evidence for their recorded milestones; use the current Git checkout for current state. Local commits and preview do not imply publication or deployment.

## Replay the Commerce checks

The Commerce checks replay the retained, previously verified Commerce responses without issuing another native read or query. That journey is evidence, kept in the evidence archive; point the suites at it explicitly, otherwise they skip those checks:

```sh
DDK_VIEWER_REPLAY_COMMERCE=<archive>/outputs/publisher-commerce-journey.json npm test
DDK_VIEWER_REPLAY_COMMERCE=<archive>/outputs/publisher-commerce-journey.json npm run test:browser
```

Replay checks the interface and exported identities; it does not requalify native execution. The unit check also reads the original owner Parquet and the receipt files under `work/native-consumer/`, which the runtime matches by absolute path, so it passes only from the archive checkout. The default synthetic and metadata views do not need those files.

Set `DDK_VIEWER_RUN_NATIVE_ACCEPTANCE=1` only when deliberately testing fresh native execution with available request capacity; it enables fresh native reads and queries in both suites, consuming the finite request budget. Browser screenshots go to `work/browser-captures/` by default; set `DDK_VIEWER_CAPTURE_DIR` for a different output directory.

## Content and field research

The [content guide](content-guide.md) defines visitor-facing terms and publisher responsibilities. The original content review (`outputs/content-review.md`) and the record of its completed publisher changes (`outputs/publisher-copy-update.md`) are in the evidence archive. The portal loads catalogs regenerated from the maintained publisher definitions. Earlier proposal files remain as review history.

The SpicyRegs field-meaning research is in the evidence archive. Its latest ledger, `outputs/spicy-layer1-open-fields-20261108/field-decisions.json`, covers the 384 traced fields: 362 meanings are supported at the cited source versions, 17 remain partial and five remain unknown. Of the 260 Layer 1 fields, 251 are supported, four partial and five unknown. Supported meanings can still have historical or validation limits. `outputs/spicy-official-docs-20261106/remaining-unknowns.md` identifies the earlier unresolved facts; unknown descriptions stay visibly absent in the viewer. The regenerated SpicyRegs catalog contains 389 dataset definitions and no data versions.

## Captured application catalogs

The allowlist in `src/server/registry.ts` pins each local directory and lock digest. Missing or changed sources refuse safely; no “latest” discovery or fallback data is used. These optional registrations use retained public metadata under `fixtures/applications/`. SpicyRegs is a public definition-only catalog regenerated from its maintained publisher definitions. Congress is a public application metadata fixture with 24 datasets and 16 recipes; its tiny physical reader fixtures do not establish full native candidate quality. The viewer opens neither application's row files. Their live data/query capabilities remain unavailable until an explicit owner adapter is registered.

This routes `commerce-native` through `DocSpecCatalogOwner` to call the maintained DDK checked-query and DocSpec interfaces against the existing three-row Parquet result. The publisher copy refresh assigned a new definition-bound version, `667e1cdb…`, while preserving the original Parquet bytes and earlier `737bacee…` evidence. Current Commerce metadata uses DDK catalog dev5 and local metadata adapter 0.1.1; the bounded reader still uses the qualified dev4 package and dev2 native executable verified once at adapter startup. Select the explicit `daily-revenue` version, then use View data, the `checked-revenue` query under Related data, and Checks & sources. See [the connected commerce guide](owner-commerce.md) for exact identities and limits.

The separate `congress-authored` local registration exposes a saved Congress example with 23 dataset definitions and 17 exact file versions. An optional, operator-pinned configuration connects its 52 retained authored records through `DocSpecCatalogOwner` (with `congress-registration.ts` verifying the publisher's `data-files.json`, inventory, and manifest); queries remain unavailable because the catalog declares `same_release` relationships with `releases: []`. Default builds and metadata browsing do not require external checkouts. See [the Congress reader guide](owner-congress.md) for configuration, exact-value handling and qualification limits.
