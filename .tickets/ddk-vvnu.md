---
id: ddk-vvnu
status: open
deps: []
links: []
created: 2026-12-29T08:22:17Z
type: feature
priority: 1
assignee: mikewolfd
tags: [ddk, d36, license, publisher-metadata, open-data]
---
# Populate D36 publisher license terms across all 6 DDK catalogs and evaluate catalog-default terms

User Outcome: Give every visitor and civic developer explicit open-data license and citation terms on ddk.spicygov.ai instead of the missing-terms warning banner currently shown on 0/6 live catalogs, enabling credible public reuse and open-data claims.

## Design

Target Seams: data-design-kit (docs/standards/data.md D36, viewer/docs/publisher-extension.md, viewer/src/features/publisher-metadata/schema.ts, viewer/src/lib/screens/facts.ts, viewer/src/components/screens/Facts.astro) plus all 6 catalog publishers (spicygov, eavs-clc, refspec, congressional-tech, spicyregs, spicyentities). Architectural constraint: urn:ddk:publisher:discovery currently has no catalog-wide default terms and requires per-dataset records (<=1,024 records / <=512 KiB) bound to exact {contractId, version, object, sourceSha256} plus projectExtensions[] grants, failing closed on any digest mismatch; clearing the full banner also requires updated/covers/leavesOut metadata where unset. Independent sub-gates: Part A (evaluate and ship either a catalog-level default terms fallback in urn:ddk:publisher:discovery or a deterministic build-time generator emitting exact digest-bound records across publishers); Part B (populate accurate tiered terms across all 6 catalogs: U.S. public domain 17 U.S.C. 105, CC BY 4.0 compiled tables, CC0-1.0, ODbL, and explicit statutory-use notices for 52 U.S.C. 30111(a)(4) FEC donor lists and 5 U.S.C. 13107 financial disclosures).

## Acceptance Criteria

Part A: Design decision settled with passing viewer unit tests (publisher-metadata.test.ts and facts banner tests) and zero schema refusals. Part B: All 6 live DDK catalogs disclose validated urn:ddk:publisher:discovery terms, dataset pages display explicit license/reuse terms instead of 'doesn't say ... the terms of use', and statutory-restricted datasets carry explicit statutory caveats.


## Notes

**2026-12-29T10:05:00Z**

Wave 1 Big-Bang (codex gpt-6.3-astra max + async agy gemini-4-neon-xhigh PASS_WITH_NOTES): Part A committed on feat/bigbang-ddk-d36-schema (18df6b1, 15fae81; 1,031 viewer + 159 Python + 17 negative-control tests passing; Cloudflare/Node builds green; 623/623 datasets matched). Part B audited all 623 live datasets across 6 catalogs (153 US public domain, 22 CC0-1.0, 18 CC BY 4.0, 52 FEC 30111, 20 disclosure 13107, 11 Anderl [41 w/ overlaps], 1 ODbL, 346/430 held for upstream license verification) with 24 discovery/policy fragments ready. No live publish yet.

**2026-12-29T11:00:00Z**

Wave 2 Big-Bang (D3_CLEAR_430_D36_REVIEWS + Neon XHigh blind audit fixes): Audited all 430 holds from Wave 1 D2; resolved 63 evidence-backed source-term questions, identified 1 restricted dataset (cc_by_nc_4), corrected 27 RefSpec derived-view classifications, and retained 367 holds (including fec-reference-source-pages and court-parentheticals restored to held after Neon XHigh P0/parity review, and epa-tri-releases public term fixed from SpicyRegs to SpicyGov). Rebuilt and verified all 6 D1-compatible (18df6b1) discovery.json + policy_grant.json pairs: 623/623 datasets resolved with 0 refusals, 440 exceptions + 183 defaults, 492 negative controls passed, 0 leaks. No live publish yet.

**2026-12-29T13:04:14Z**

Wave 3 D36 milestone: PR #245 squash-merged to origin/main (4be476a0) and deployed live on ddk.spicygov.ai (50d9a0e0). DAG 7 (bigbang-w3-stage-d36-six-catalogs) converged 3/3 PROCEED with 3/3 blind Neon XHigh PASS_WITH_NOTES, staging verified D36 discovery terms & projectExtensions policy grants locally (zero push, zero live deploy, zero row export, 623/623 datasets resolved, 0 viewer refusals, 367/367 holds intact, 284 scoped tests passed, 0 leaks): eavs-clc (dad_data feat/bigbang-d36-terms-eavs-clc @ ff716bb, 94 ds), refspec (RefSpec feat/bigbang-d36-terms-refspec @ 92f9ed170, 40 ds), spicygov (mikewolfd/spicy-regs feat/bigbang-d36-terms-spicygov @ cf7560936, 394 ds), spicyregs (spicy-regs-ddk-bridge feat/bigbang-d36-terms-spicyregs @ 36c9d44, 31 ds), congressional-tech (feat/bigbang-d36-terms-congressional-tech @ c25ed1df, 35 ds), spicyentities (spicyentities-v2 feat/bigbang-d36-terms-spicyentities @ b51d160, 29 ds).

**2026-12-29T15:54:03Z**

Pushed all 6 rebased & verified Wave 3 D36 publisher staging branches (0 leaks, zero push to upstream civictechdc/spicy-regs) and opened PRs: mikewolfd/spicy-regs#615 (89c955831, 63/63 ddk-bridge tests), civictechdc/dad_data#168 (b8933e4, 140 tests + audit_context_briefs PASS), Formspec-Labs/RefSpec#71 (6710e2b81, 37 deploy/ddk tests), civictechdc/spicy-regs-ddk-bridge#18 (36c9d44), civictechdc/congressional-tech#437 (c25ed1df), mikewolfd/spicyentities-v2#2 (b51d160).

**2026-12-29T16:02:46Z**

5/6 Wave 3 D36 publisher PRs blind-verified (MERGE) and squash-merged to main (branches deleted, staging worktrees pruned): mikewolfd/spicy-regs#615 (fork/main), civictechdc/dad_data#168, Formspec-Labs/RefSpec#71, civictechdc/spicy-regs-ddk-bridge#18, mikewolfd/spicyentities-v2#2. Remaining PR civictechdc/congressional-tech#437 is blind-approved MERGE awaiting required merge-gate CI check.

**2026-12-29T17:46:02Z**

LIVE READBACK VERIFIED (2026-12-29): 6/6 catalog D36 reuse-term PRs merged (#245 live on ddk.spicygov.ai; spicy-regs#615, spicy-regs-ddk-bridge#18, dad_data#168, RefSpec#71, spicyentities-v2#2, congressional-tech#437). spicyregs (release_id=e0b8017fbb689c7ace29ceae21975f99d7d08696db74f8e4cbac4fd1f4711c1e, 31 tables) and spicygov (release_id=ff9165190032139925d171323053e27c6c1d9551c3e117fc2215287dec7b345e, 395 tables: 262 explicit + 133 inherited review-required holds) published live and promoted into public federation release_id=21a223cd0bc30027d359dc7e7e65bbc1d1433f1136db1544d14f777922529144 (ETag f4de726bc827db0c4633ffa93db3696d, GH run 52576384830). Remaining 4 catalog pointers (eavs-clc, refspec, congressional-tech, spicyentities) await sibling cutover batching.

**2026-12-29T23:27:55Z**

SELF-REVIEW RECONCILIATION (2026-12-29): Verified live on ddk.spicygov.ai: dataset pages (spicygov/usaspending-awards, spicygov/opm-plum-positions, spicygov/federal-register, spicyregs/crs-reports) now display 'Terms of use: 17 U.S.C. § 105.' with zero missing-terms banner. Live catalog count is now 3/6 (spicygov 395 tables & spicyregs 31 tables live in federation 21a223cd; eavs-clc 1ec2addd 94 tables live on dad.spicygov.ai awaiting next federation refresh), with 3/6 merged PRs awaiting sibling cutovers (RefSpec#71, congressional-tech#437, spicyentities-v2#2). Three minor follow-ups before closing ddk-vvnu: (1) explicit D36 review for 395th SpicyGov table usaspending-subawards (currently safely inheriting review-required default); (2) viewer/src/pages/api/mcp.ts:1576-1586,1638 non-default-version scoped-exception notice; (3) viewer/src/lib/screens/dataset-view.ts:678 case-insensitive mailto: check matching schema.ts:149. Hold homepage 'broadest open collection' claim until all 6/6 catalogs are live.

**2026-12-30T00:39:35Z**

Merged the 2 viewer polish fixes via mikewolfd/data-design-kit#263 (23d6c9caaeb5a71a2f87e6211373fde17b4c4173): case-insensitive mailto: support links (dataset-view.ts:678) and MCP catalog_browse termsNote for scoped version/representation exceptions (mcp.ts:1788-1798). Remaining before close: explicit D36 entry for usaspending-subawards + Cutover #1 batching for remaining 3/6 catalogs.
