---
id: ddk-poeu
status: closed
deps: []
links: [ddk-27mc, ddk-62fv]
created: 2026-12-20T14:11:29Z
type: task
priority: 3
assignee: mikewolfd
tags: [ddk, publication, dry, identities]
---
# Preserve ODCS primaryKey alongside alternate catalog.identities and upstream multipart R2 external verifier

External catalog publishers (eavs_clc, spicy-regs, spicycongress) currently duplicate descriptor-side workarounds to keep ODCS primaryKey identities when alternate catalog.identities are declared and to verify multipart R2/S3 Parquet files (ETag hex-N, Accept-Encoding: identity, local preflight, streaming iter_raw overflow abort). Upstreaming both helpers into DDK lets every external catalog reuse one maintained path.

## Design

1. Update derive_identity() / external bundle assembly so declaring alternate unique-key identities in descriptor['identities'] preserves the ODCS schema primaryKey identity additively instead of shadowing it.
2. Provide a reusable external-file preflight and multipart-ETag-aware If-Match verifier in DDK publication utilities so downstream catalogs stop copying ddk_descriptor.py verification logic.

## Acceptance Criteria

Unit tests confirm primaryKey identities survive alongside explicit alternate identities in build_external_generation_bundle(); reusable external verifier validates single-part and multipart R2 ETags with local preflight and bounded streaming; full Python suite passes.


## Notes

**2026-12-20T14:23:08Z**

Superseded by split tickets ddk-o804 (additive derive_identity PK preservation) and ddk-nx4s (multipart R2 If-Match external verifier).
