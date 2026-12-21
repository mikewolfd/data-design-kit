---
id: ddk-wpvl
status: open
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
