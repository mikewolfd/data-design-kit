---
id: ddk-q16g
status: closed
deps: []
links: []
created: 2026-12-06T00:37:03Z
type: bug
priority: 2
assignee: mikewolfd
---
# Make Federal Register body point lookups fit the viewer read budget

A lookup for document_number 2026-24227 and publication_date 2026-11-30 on public catalog 9781236d3e04 returned unknown. Reading body_text and body_url exceeded the Parquet ZSTD page budget. Reading only body_url exceeded the remote Range request limit. Frozen member 4f4ac0917a82 contains the row. Both responses are retained in the 2026-12-05 Federal Register search pilot as point-read.json and point-url.json.

## Acceptance Criteria

Serve the pinned row and exact publisher URL within the documented bounded read path, with a regression check. Preserve explicit incomplete results when an unsupported read exceeds its budget.

## Notes

**2026-12-06T23:30:00Z**

Closed after live verification on `https://ddk.spicygov.ai/api/read` (following late-materialization and coalesced offset-index prefetch fixes in `262c9dd` and `c0eab40` in `viewer/src/server/hyparquet-shards.ts`) and regression coverage in `viewer/tests/unit/p2-remediations.test.ts`:

- Bounded point lookup on `federal-register-document-bodies` for `document_number = '2026-24227'` and `publication_date = '2026-11-30'` projecting `["document_number", "publication_date", "body_url"]` returned `HTTP 200`, `status: "ok"`, `outcome: "complete"` with the exact publisher URL within the remote Range budget.
- Point lookup on the same pinned row including `body_text` (whose uncompressed ZSTD page exceeds the bounded read budget) preserved explicit `status: "unknown"`, `outcome: "incomplete"`.
