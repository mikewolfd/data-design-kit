---
id: ddk-o314
status: closed
deps: []
links: []
created: 2026-12-29T23:27:55Z
type: bug
priority: 2
assignee: mikewolfd
tags: [ddk, federation, resilience]
---
# Add bounded 1-retry targeted re-probe on mid-run liveObservations rotation in federation_refresh.py

User Outcome: Prevent 9-minute public DDK federation refreshes from aborting whenever an unpinned upstream external Parquet file rotates mid-check, while keeping fail-closed catalog verification intact.

## Design

Target Seam: src/ddk/federation_refresh.py:375-380,570-576 (recheck()). In run 52570112862, recheck() aborted after 9m solely because unpinned data.spicy-regs.dev/crs_reports.parquet rotated ETag mid-run (rerun 52576384830 succeeded cleanly). When recheck() detects a liveObservations ETag change while all catalog pointers and federation current pointer are unchanged, allow <= 1 bounded targeted re-probe of ONLY the changed URL(s) and incident join edges, followed by a full fail-closed recheck() before publish. Never weaken recheck(): abort immediately on a second rotation or any catalog/federation pointer shift.

## Acceptance Criteria

Offline unit tests cover (1) single mid-run liveObservations ETag rotation recovers cleanly via 1 targeted re-probe and passes full recheck(), (2) double rotation still fails closed with CodedError, and (3) any catalog-pointer or federation-pointer change still fails closed immediately with zero retry.


## Notes

**2026-12-30T00:39:35Z**

SHIPPED & MERGED (2026-12-29): mikewolfd/data-design-kit#263 squash-merged to origin/main at 23d6c9caaeb5a71a2f87e6211373fde17b4c4173 (6/6 CI green, blind Neon XHigh MERGE). Bounded 1-retry targeted re-probe on mid-run liveObservations ETag rotation in federation_refresh.py + federation_probe.py, strict fail-closed on double rotation / pointer change / publish-time rotation / weak or missing ETags, plus 2 ddk-vvnu viewer polish fixes (case-insensitive mailto: and MCP catalog_browse termsNote).
