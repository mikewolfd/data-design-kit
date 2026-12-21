---
id: ddk-wpvl
status: closed
deps: []
links: [ddk-27mc, ddk-62fv, ddk-ccmp]
created: 2026-12-20T18:33:43Z
type: chore
priority: 2
assignee: mikewolfd
tags: [ddk, cleanup, greenfield, federation, viewer]
---
# Retire legacy spicy_regs.key_index.v1 fallback, redundant manual federation links, and Worker full-catalog ontology fallback

Because the federation and viewer are greenfield with zero external legacy consumers, temporary migration shims can be removed once one nightly spicy-regs index rebuild and RefSpec URN tagging (ss-nsmn) land—simplifying the codebase and hardening the edge trust boundary.

## Design

1. After one nightly spicy-regs rebuild confirms all 75 live SpicyGov key indexes carry ddk.key_index.v1 + footerSha256, remove the deprecated spicy_regs.key_index.v1 metadata fallback and unsealed >64 KiB read path from viewer/src/server/key-index.ts.
2. Remove the Worker's 10.7 MB full-catalog ontology aggregation fallback on federated Cloudflare deployments once all active federations emit content-addressed ontology slices (SpicyGov federation e123c61c... already does; keep local-mode buildCrossStackOntology only for local dev/tests).
3. After spicy-stack ss-nsmn tags SpicyGov/SpicyRegs geography and ID columns with canonical RefSpec URNs and enables deriveJoins + derivedAnchors, delete redundant unconditional hand-written links from deploy/spicygov/federation.json (retaining only when-guarded and composite links).

## Acceptance Criteria

Legacy spicy_regs.key_index.v1 fallback removed with all live SpicyGov key-index lookups passing on sealed ddk.key_index.v1 + footerSha256; federated Worker serves /api/ontology strictly from verified slices; redundant manual federation links replaced by derived joins with zero lost bidirectional coverage; full Python + viewer suites and build:cloudflare pass.


## Notes

**2026-12-21T02:26:00Z**

4. Retire the legacy packaged-profile wheel fallback (deploy/spicygov/federation.json force-include in pyproject.toml:65) once spicy-regs/src/spicy_regs/ddk_federation.py:30-39 drops its unconditional pre-0.3.3 files('ddk').joinpath('resources/deploy/spicygov/federation.json') fallback_profile read. Live SpicyGov federation 9a06c49f already pins content-addressed objects/5452a432/profile.json and passed zero-fallback refresh_published_federation. Sequencing invariant: merge spicy-regs fallback removal before dropping pyproject.toml:65 in data-design-kit, and update docs/federation.md:60-74 to document refresh_published_federation and --federation-url.

**2026-12-21T04:04:21Z**

Live verification (2026-12-21): ddk.spicygov.ai/api/catalogs/spicygov (urn:ddk:release:external:2ccb88d1393be2466ed1ef6e) currently carries 73 key indexes with 13 carrying footerSha256 (52/331 tables and 2/12 secondKeys in data.spicygov.ai/key-indexes.v1.json). Unchanged tables carry forward O(1) without footerSha256 because .github/workflows/publish-key-indexes.yml omits --upgrade-metadata. Keep the legacy/unsealed fallback in viewer/src/server/key-index.ts until --upgrade-metadata + publish-ddk-bridge confirm 73/73 live indexes carry footerSha256.

**2026-12-21T10:20:10Z**

Design items 1, 2, and 4 shipped and verified live; keeping ddk-wpvl open solely for Design item 3 (gated on spicy-stack ss-nsmn).
- Item 2 & 4 prereq/completion: mikewolfd/spicy-regs#490 (84d57df91) dropped pre-0.3.3 wheel fallback_profile read; DDK PR #40 (f96c509) removed federated full-catalog buildCrossStackOntology fallback and packaged deploy/spicygov/federation.json wheel force-include.
- Item 1: spicy-regs 50766209569 + publish-ddk-bridge 50770232363 upgraded 331/331 tables + 12/12 secondKeys (75/75 live spicygov key indexes on release bddaec5c3b30501fd1db570f) to sealed ddk.key_index.v1 + footerSha256 (closing ss-f8x2); DDK PR #41 (8666a13) retired spicy_regs.key_index.v1 compatibility fallback, enforced >64 KiB footerSha256 pre-fetch before openIndexShard(), and bumped DDK to 0.3.4.
- Live: ddk-viewer 0.3.4 (dc21dcc6) promoted @100 on ddk.spicygov.ai with 5/5 bindings; sealed key-index reads pass on court-opinions, court-opinion-clusters, law-sections, and upgraded bill-publisher-summaries; wheel 0.3.4 vendored in spicy-regs#491 (84f264182).
- Remaining: Design item 3 once spicy-stack ss-nsmn lands.

**2026-12-21T19:18:48Z**

Item 3 shipped in [DDK #42](https://github.com/mikewolfd/data-design-kit/pull/42) after [RefSpec #19](https://github.com/Formspec-Labs/RefSpec/pull/19) and [SpicyRegs #494](https://github.com/mikewolfd/spicy-regs/pull/494). The producer tags 28 verified geography fields across 24 SpicyGov tables. None of the eight separate SpicyRegs candidates qualified.

- [First live release](https://data.spicygov.ai/ddk-catalogs/federation/releases/5f67e6fd3e00928dc60f510dd55112a5a8e3e7038c4b374e573ed2fa551f3f46/federation.json) enabled deriveJoins and derivedAnchors with every manual link in place. All 86 pairs returned matching live records in both directions and all 35 negative controls passed before any removals.
- [Final release](https://data.spicygov.ai/ddk-catalogs/federation/releases/0153351802c66b136aeaaccb29ca355d7cc898e7b755426e77dbd731835ecf20/federation.json) replaced 13 equivalent manual links. All 723 graph edges survived, including the 686 original edges. All 172 live directions and 35 negative controls passed again. Of 50 derived joins, 27 use geography. The 19 explicit links cover eight conditions, two composite keys and nine mappings without an equivalent derived join. The 119th Congress condition remains in force.
- [CI](https://github.com/mikewolfd/data-design-kit/actions/runs/50876641540) passed. Local Python rerun passed 1,819 tests with 32 skipped after one timing failure. Viewer passed 546 with four skipped and the Cloudflare build passed. [Survey](https://github.com/mikewolfd/spicy-regs/actions/runs/50878094289) passed 168 requests across 71 keys. The intermittent CMS provider lookup slowdown remains tracked under ss-xfhw.
