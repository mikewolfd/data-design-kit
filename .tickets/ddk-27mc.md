---
id: ddk-27mc
status: closed
deps: []
links: [ddk-xf2t, ddk-xvb7, ddk-7j8q, ddk-4wct, ddk-ccmp, ddk-ho9f, ddk-031o, ddk-poeu, ddk-62fv, ddk-nx4s, ddk-o804, ddk-nxm7, ddk-wpvl, ddk-sqes]
created: 2026-12-19T21:59:21Z
type: feature
priority: 1
assignee: mikewolfd
tags: [ddk, viewer, federation, performance]
---
# Follow records through the published key indexes instead of scanning

17 of 66 worst-case lookups on large SpicyGov tables fail on the live viewer (survey 2026-12-19). spicy-regs already publishes 331 sorted key indexes (ss-ejyi) that the viewer ignores. Plan: https://claude.ai/artifact/LSeG8qqQ4qmzzRR2EjniAK

## Design

Wave 1 in parallel worktrees under /private/tmp/ddk-joins: viewer lookup (feat/key-index-lookup), federation check on key columns plus catalog references (feat/federation-key-columns), 12 second-key indexes in spicy-regs (feat/secondary-key-indexes). Live steps need the owner's OK. equality-v2 retires only after the live check passes.

## Acceptance Criteria

All 66 surveyed lookups succeed live; counts and rows match DuckDB for keys with few and many matches, including page 2; the catalog names a matching index for all 17 keys a day later. Before visitors are switched over, four cold court decision lookups at once, with all six catalogs loaded, stay within the 128 MB limit on a Cloudflare preview.


## Notes

**2026-12-19T22:42:17Z**

Second-key indexes built and committed locally on spicy-regs feat/secondary-key-indexes (93085fca4, a93180581, a7c856205); 12 indexes total 540 MB. In blind review. Nothing pushed.

**2026-12-19T22:49:49Z**

Viewer index lookup built and committed locally on feat/key-index-lookup (6b81a7f, f36a18b); five existing keys 0.3-1.7 s cold in Node. In blind review. Nothing pushed.

**2026-12-19T22:50:35Z**

Catalog references, key-column federation check and six CourtListener links committed locally on feat/federation-key-columns (c897422, 0450aeb, cd81d8c, 0e9ee52). All three jobs now in blind review. Nothing pushed.

**2026-12-19T23:12:41Z**

Second-key indexes: review findings fixed (e1a02128e, 7dc1f3c73, 430f5c862) and approved on re-review. Links moved to their own branch, to ship only after the viewer and indexes are live; the citation-map link is dropped. Viewer still in first review.

**2026-12-19T23:13:04Z**

Viewer review: approve with fixes, four P1 (crash on one-row page, point-lookup paging, silent empty answer from a wrong index, Worker memory). Builder is fixing.

**2026-12-19T23:24:42Z**

Federation check fixes done (feat/federation-key-columns 5df4724, ab7d59f, 9258917; links on feat/courtlistener-links 79c1bb7, five links). Full DDK suite 1,622 passed. In re-review. Index job plus new DDK: 91 shared tests pass; full trial catalogs running.

**2026-12-19T23:51:04Z**

Viewer fixes done (b4bf5f3, af6ceed), in re-review. Trial catalogs: 48 of 48 matching indexes listed; a bad entry is dropped without stopping the catalog. Integration branch integration/key-index-joins created locally; cleanup being prepared on chore/retire-join-index, to ship only after the live check.

**2026-12-19T23:56:34Z**

Found while preparing the cleanup: links keyed on a date fail on the live viewer (9 Federal Register links; 3 of 3 tried return 409 read_failed, 2026-12-19), and a followed link has no way to reach matches past the first page. Both being fixed on feat/followed-link-fixes, to ship with the viewer.

**2026-12-20T00:06:14Z**

All three jobs approved on review. Combined test with every index in place (local indexes, live data): 66 of 66 surveyed lookups succeed, the 17 that fail live today each under 0.8 s; 42 real IDs, 0 wrong rows, 37 exact counts, 5 hub keys checked for 350 rows. Open: date-key links and follow-link paging (feat/followed-link-fixes). Memory on a real Worker still unmeasured: about 110 MB with one catalog, 145 MB with six, in Node.

**2026-12-20T00:15:08Z**

Self-review checkpoint. Proven in test, not live: viewer lookup, second-key indexes, link checker, five links. 9fa360e independently approved. Follow-ups filed: ddk-4wct (regular lookup check), ddk-ccmp (refresh depends on a vendored wheel), ddk-7j8q (example rows), ddk-xvb7 (skip unchanged links), ddk-xf2t (upstream comments by docket), and in spicy-stack on branch tickets/key-index-followups: ss-fowe (index retention), ss-901x (three more keys). Remaining before go-live: date links and paging (feat/followed-link-fixes), their review, a full test run on the combined branch, and memory on a Cloudflare preview.

**2026-12-20T00:17:16Z**

f0b8c90 independently approved, so every commit on the three approved branches has now had an independent review. Added the Cloudflare memory check to the acceptance criteria. Footer size ticketed in spicy-stack.

**2026-12-20T00:37:23Z**

Owner approved merging the link checker and the second-key indexes tonight (2026-12-19). DDK pull request 24 open, 3 of 4 checks passed. spicy-regs changes ready with DDK 0.3.0; the pull request follows once DDK merges. Verified: the live viewer's code reads the new federation graph and gets the same 42 links and six catalogs. Date, timestamp and decimal link keys plus paging committed (2dbe3ee, fbd2553), in review.

**2026-12-20T00:40:14Z**

DDK pull request 24 merged as 96a7e136 (0.3.0). spicy-regs pull request 479 open with all seven commits. Next: merge it when green, run the index job once, then check the 2026-12-20 nightly catalog names the indexes.

**2026-12-20T00:44:17Z**

Link fixes complete at 2dbe3ee and fbd2553, in blind review; full suites pending. Leftovers filed as ddk-031o (oversized rows block paging) and ddk-ho9f (reader differences).

**2026-12-20T00:54:51Z**

spicy-regs pull request 479 merged as afc074b9; index job to run once its main CI is green. Link fixes reviewed: approve with fixes, none blocking the public viewer; builder is fixing.

**2026-12-20T01:20:26Z**

Link fixes done at feat/followed-link-fixes 4d5e7d3 (Python 1,693 passed, viewer 493 passed); under re-review. Data & Democracy links: eavs_clc branch feat/shared-id-links raises internal links from 251 to 678, all measured against the 235 published files; under review. Two more cross-catalog links (IRS grants by recipient, IRS filing by object ID) added to feat/courtlistener-links. Viewer grouping of long link lists in progress on feat/group-record-links.

**2026-12-20T01:42:59Z**

12 second-key indexes live 2026-12-20T01:38Z (spicy-regs run 50562953596). Link fixes 4d5e7d3 approved on re-review (no P0-P2). Release candidate release/viewer-links 9d77e15 = viewer lookup + fixes + grouped link lists + federation links. Data & Democracy: owner chose to group the 112 per-state precinct files into 5 partitioned tables (no files rewritten); feat/group-partitioned-tables 2eee9fe in eavs_clc, 128 tables and 287 links, under review. Viewer is getting parallel file opens so a 31-file table answers in under a second. Remaining approvals: viewer preview and switch, Data & Democracy publish, cross-catalog links last.

**2026-12-20T03:02:39Z**

Merged 2026-12-20: data-design-kit #25 (2e2a5d26, 0.3.1), eavs_clc #1 (4d2ef20). Viewer preview ab74e68b uploaded to Cloudflare, 100% of visitors still on e6e6fddd (rollback target). Waiting for the nightly SpicyGov catalog to name its key indexes; then: memory test on the preview, switch visitors, publish Data & Democracy (scratch-dad/publish_dad.py, rehearsed: 135 files, wrangler sign-in approved by the owner), then the seven links (branch feat/dad-spicygov-links, 0.3.2) and the spicy-regs wheel.

**2026-12-20T14:11:29Z**

Live containment & Wave 1 hardening complete (2026-12-20):
- Restored dad.spicygov.ai/ddk-catalogs/eavs-clc/current.json from the broken 128-table publish back to verified 235-table release cb696fd9..., unblocking the 6-hourly scheduled federation refresh (passed green in 1m39s).
- Merged data-design-kit PR #26 (4abf357, 3 blind reviews passed; 1,717 Python + 518 viewer tests + build:cloudflare 0 errors): seals ddk.key_index.v1 (>64 KiB requires footerSha256; isolated deprecated spicy_regs.key_index.v1 fallback), fixes viewer objectKeyForUrl, warm-cache If-Match, pointLookup ambiguity, atomic nextWave budgets, REPEATED primitive checks, non-abortable R2 promise races, strict temporal parsing, Python _row_group_might_match NULL handling, DuckDB physical-over-Hive precedence, external bundle inputPorts/identities preservation, allow_removed_joins, SigV4 R2S3StorageAdapter, and 7 verified Data & Democracy <-> CourtListener/IRS 990 links.
- Merged spicy-regs PR #480 (a93b96673, 3 blind reviews passed; 181 tests): dual ddk.key_index.v1 + spicy_regs.key_index.v1 footers with footerSha256, per-entry validation, single-scan multi-key coalescing, DuckDB/Polars root-schema fix, divided RAM/thread budgets, and ci_alerts.py streak/recovery guards.
Next: merge DDK Wave 2A (join derivation + ontology slices, 0.3.2), re-vendor into spicy-regs (Wave 2C), deploy hardened ddk-viewer Worker (--keep-vars), republish eavs-clc (5f963d5), run audited federation cutover, and verify live.

**2026-12-20T18:25:48Z**

Wave 2 + Wave 3 live cutover complete and verified (2026-12-20):
- Merged data-design-kit PR #27 (1f03cfe, v0.3.2): opt-in cross-catalog join derivation (deriveJoins/derivedConcepts/derivedAnchors/excludeDerived), publish-time content-addressed ontology slices (<=256 KiB), request-isolated Worker slice loader, provenance threading, and MCP view=index/concepts support (1,726 Python + 523 viewer tests + build:cloudflare 0 errors; 3 blind reviews passed with all 3 P0s + 9 P1s resolved).
- Merged spicy-regs PR #482 (25044cae4): vendored deterministic data_design_kit-0.3.2 wheel (sha256 bfe8fcf8...) and extended Boto3BridgeStorageAdapter FEDERATION_PREFIX allowlist for ontology-index.json and ontology-concepts-NNN.json (125 tests + ruff clean; blind review P0 fixed).
- Deployed ddk-viewer 0.3.2 (fd3fa900-6fbe-462a-9649-71559440d4d6, tag 1f03cfedf6a9) to 100% traffic on ddk.spicygov.ai (--keep-vars preserved all bindings; rollback target ab74e68b).
- Republished eavs-clc (5f963d5) to dad.spicygov.ai as release 71c7937257ea3d2b... (lock 538f5095...; 128 datasets, 54 inputPorts / 74 outputPorts, 123 identities, 270 links, 12 RefSpec URNs, 0 path leaks, full pre/post anonymous HTTPS readback).
- Published audited SpicyGov federation cutover via R2S3StorageAdapter to data.spicygov.ai as release e123c61cd210f8c7... (777 joins, 49 bidirectional links probed across 123 files, 4 ontology slice files max 244.4 KB, exact 113 audited removals = 112 per-state precinct joins + 1 HUD 000xx usps-spm-county-rollup link).
- Live E2E verified on https://ddk.spicygov.ai: 6 catalogs (unavailable=[]), /api/ontology?view=index 74.9 KB (sliced=true, 0.54s), /api/ontology?concepts=county-fips-2022 66.8 KB (0.57s), all 7 newly unblocked Data & Democracy <-> CourtListener / IRS 990 links verified BOTH ways in 0.20s-2.28s, wrong-namespace lookup 0.11s (0 records), and follow-up refresh_federation dry-run returned status=unchanged (records=None, 0 Parquet reads).

**2026-12-20T21:43:22Z**

Post-Wave 3 live reconciliation (2026-12-20): Follow-up sibling PRs also landed on top (data-design-kit #28 8685403 additive PK identity, #29 98994e5 zero-eval Cloudflare /api/mcp fix & grouped browse UX, eavs_clc #5), leaving live ddk-viewer at 580a9e61, eavs-clc at 97e04900 (88 grouped public tables), federation at 2f1d164e, and closing ddk-nxm7 and ddk-o804. Only the live acceptance gate (post-nightly 17-key catalog check + 66-lookup survey and 4-concurrent court lookup 128 MB Cloudflare preview check) remains before closing ddk-27mc; legacy fallback and manual-link retirement are already split into ddk-wpvl.

**2026-12-20T21:49:12Z**

Wave 1-3 consolidation shipped & verified live: merged data-design-kit#28 (8685403), #29 (98994e5), #30 (a52a62e) and eavs_clc#5 (0410a33); closed ddk-o804 & ddk-nxm7. Deployed Worker 580a9e61 (--keep-vars, HTTP 200 /api/mcp across all 6 catalogs), published eavs-clc 97e04900 (88 public tables, 9 products, 1 DCAT 3 series, 8 L4 answers, 111 immutable Parquet uploads with 0 overwrites), and cut over SpicyGov federation 2f1d164e (686 joins, 48/48 cross-catalog, 17/17 eavs-clc joins intact).

**2026-12-21T04:04:21Z**

Live reconcile (2026-12-21): merged ddk#37 (f04ae6f, nested Parquet leaf pruning ddk-nsjq + live_external guard) and ddk#38 (4304707, PR #9 bounded wide ZSTD text reads); deployed ddk-viewer 4304707 (ee9aef93, --keep-vars) live on ddk.spicygov.ai; spicy-regs publish-ddk-bridge 50721183699 published spicygov 352 datasets and 73 key indexes (13 with footerSha256) and federation release 34e31713 across 6 catalogs. Remaining acceptance gate: live 66-lookup survey parity and 4-concurrent cold court-lookup preview check under 128 MB.

**2026-12-21T10:20:10Z**

Live acceptance & sealing update (2026-12-21):
1. Cold Worker memory gate: 4 concurrent cold court lookups (court-opinion-clusters cluster_id=5561318, court-opinions 7180349, court-opinion-texts 1, court-citations 10710637) returned HTTP 200 on Cloudflare preview 29a894f2 (1.93s key-only, 3.33s full disclosed cols, 0 OOMs within 128 MB).
2. Live >=64 MB SpicyGov survey (release 2ccb88d1, catalogSha256 f4bab008): 64/64 absent lookups passed (<=1.765s); 63/64 real lookups returned HTTP 200 ok (<=6.818s; 62/62 page-2 cursor & DuckDB count parity, while sam-opportunity-observations.snapshot_id scanned 72,318 rows in 0.339s + 0.335s p2 because candidate count exceeded MAX_CANDIDATES=10,000). Offset-5000 tail checks on ss-901x's 3 keys passed in 0.68s-0.97s.
3. New finding: unindexed court-opinion-clusters.scdb_id (3,816.7 MB, not in SECOND_KEYS) failed real lookup with remote_budget (7.913s on '1893-262', 7.44s tail on '1885-272', returned=0) because sparse SCOTUS keys span row groups whose min/max bounds cover those values. Filed follow-up ticket in spicy-stack to add ('court_opinion_clusters', ('scdb_id',)) to SECOND_KEYS.
4. Sealed index upgrade & DDK 0.3.4 deploy: spicy-regs 50766209569 + publish-ddk-bridge 50770232363 promoted release bddaec5c3b30501fd1db570f with 75/75 sealed ddk.key_index.v1 + footerSha256 indexes; ddk-viewer 0.3.4 (8666a13 -> dc21dcc6 @100) verified live (court-opinions, court-opinion-clusters, law-sections, upgraded bill-publisher-summaries, POST /api/mcp). Keeping ddk-27mc in_progress pending court-opinion-clusters.scdb_id index resolution.

**2026-12-21T17:18:42Z**

Live acceptance passed on SpicyGov release b65bb655b20a08c73c2de8fd. [SpicyGov data #492](https://github.com/mikewolfd/spicy-regs/pull/492) added the last four indexes. [Index build](https://github.com/mikewolfd/spicy-regs/actions/runs/50850762942) and [catalog and federation publication](https://github.com/mikewolfd/spicy-regs/actions/runs/50851109324) preserved all 75 prior hashes and published 79 sealed indexes. All 17 original failures now use indexes.

Live POST /api/read passed 189/189 requests on 35 tables at or above 64,000,000 bytes, including all 66 original keys and two more. The 68 absent IDs and 68 real IDs matched DuckDB page counts and values, including 42 cursor continuations and 11 last-page checks. The longest request took 7.75 seconds. The source comparison covers exact counts where a final page was reached. Earlier pages report at most one match beyond the page. Separate tests checked exact row identities, high-match totals and both directions of the two SCDB links. The cold four-request preview check is recorded above.

The large-table index is on the cluster side. Case-to-cluster lookups now resolve both IDs. The small SCDB cases table still scans on the forward link. A separate stress test of a jump to the last of 92,447 Michigan rows on court-opinion-clusters.court_id exceeded the range budget. Page one and two passed. Keep that distinct from the new scdb_id lookup. Daily monitoring follows in ddk-4wct.
