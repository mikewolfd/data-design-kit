---
id: ddk-ont4
status: closed
deps: []
links: []
created: 2026-12-04T19:11:44Z
type: bug
priority: 2
assignee: mikewolfd
tags: [catalog, viewer]
---
# Return the full catalog ontology when one copy fits the MCP result limit

MCP clients asking which concepts appear across all catalogs receive an error and no field mappings. The Viewer’s GET endpoint serves the complete ontology, and narrower MCP requests succeed.

## Evidence

Live probes on 2026-12-04 at 19:10 UTC used `User-Agent: ddk-verify/1.0` and JSON-RPC ID 1. The 270,747-byte GET body from `https://ddk.spicygov.ai/api/ontology` had SHA-256 `0a8545b00f6a149e20d0465d3da1fc0cc0e96dd841dbf1b27db5ad7cc10a77d4`. All three registrations loaded. The reported expansion was from 40 to 348 SpicyGov tables. This capture verifies the 348-table state only.

| MCP arguments | Concepts / field occurrences | Ontology payload bytes | Tool result bytes checked | HTTP 200 body bytes |
|---|---:|---:|---:|---:|
| None | 65 / 457 | 270,747 | 569,390 | 186 (error) |
| `kind=identifier` | 42 / 423 | 244,581 | 514,464 | 514,498 |
| `kind=attribute` | 23 / 34 | 26,797 | 56,332 | 56,366 |
| `sharedOnly=true` | 13 / 304 | 169,433 | 356,586 | 356,620 |

The GET body divides exactly into 453 bytes of catalogs, 99 of summary, 23,138 of concepts with their occurrence members removed, and 246,977 added by those members (246,002 for the arrays themselves). Status, imports and unavailable values use 4, 2 and 2 bytes. Top-level keys and punctuation use 72.

| Registration | Catalog record bytes | Exclusive concept metadata bytes | Occurrences / datasets represented | Occurrence object bytes |
|---|---:|---:|---:|---:|
| spicygov | 137 | 14,490 | 327 / 193 | 173,222 |
| spicyregs | 147 | 725 | 42 / 25 | 21,304 |
| congressional-tech | 165 | 2,889 | 88 / 29 | 50,954 |

These object counts exclude array punctuation. The 13 shared concepts contribute another 4,968 metadata bytes, counted once. Each occurrence carries catalog and dataset identity, titles, field path and version digests. Counting JSON string values including quotes, repeats beyond the first distinct value cost 59,928 bytes for the two digests combined, 15,226 for canonical catalog IDs and 7,347 for dataset titles. All 65 concept descriptions are distinct and together use 5,304 bytes.

## Cause and fix

At Viewer revision `6df7da1`, `viewer/src/lib/ontology.ts` builds one record per admitted distinct field occurrence. Kind and shared filters select whole concepts. `viewer/src/server/shared.ts` checks the filtered ontology, and GET checks its single response object. Both fit. In `viewer/src/pages/api/mcp.ts`, the tool handler then puts the same object in `structuredContent` and its JSON string in `content[0].text`. The serialized result is **270,747 + 298,585 + 58 = 569,390 bytes** (object, escaped text value, wrapper). That is **45,102 bytes over** the Viewer’s 524,288-byte single-result cap. `resultBudget` counts UTF-8 bytes of `JSON.stringify(result)` before the SDK adds the 34-byte JSON-RPC wrapper for ID 1. The handler maps the refusal to `-32000` with `viewerCode=result_budget` and embedded status 413. The unfiltered size is reconstructed from GET. Applying the same construction and filters reproduced all three successful live results exactly.

**Recommended fix:** In the ontology MCP handler, keep both full representations when they fit. When duplication alone exceeds the limit, return the full structured object and a short text pointer to the equivalent GET with the same filters. For this snapshot the text “Full ontology in structuredContent. Text clients can use https://ddk.spicygov.ai/api/ontology.” gives a **270,901-byte** result, saving **298,489 bytes**. Text-only clients can follow the link or request a narrower slice. Apply the existing cap to the actual fallback result too.

Alternative encodings measured locally on the same payload, keeping both copies unless specified:

| Option | Checked bytes | Tradeoff |
|---|---:|---|
| Empty text content array, full structured object | 270,782 (−298,608) | Text-only clients get no guidance |
| Omit occurrences | 49,534 (−519,856) | Summary only, requires a detail request |
| Store catalog and dataset metadata once per distinct combination and reference it by index | 384,726 (−184,664) | Preserves detail but changes the shape clients read |
| Page 10 concepts at a time with `nextOffset` | 321,256 largest (−248,134 peak) | Seven calls, 578,092 result bytes total. One large concept can still exceed the cap |
| Raise the cap to 569,390 | 569,390 (zero saved) | Fits this snapshot with no headroom |

## Acceptance Criteria

- Exercise `tools/call` with a fixture where one full ontology fits and the duplicated result exceeds 524,288 bytes. Require success, full structured equality with GET including every path, digest and unavailable entry, a usable matching GET link, and a serialized result within the cap. Adapt the existing 300 KiB definition case in `viewer/tests/unit/ontology.test.ts`.
- Verify identifier, attribute and shared-only calls that fit still return equivalent complete text and structured JSON. Exercise the fallback on a filtered call and verify the link preserves its filters.
- Confirm an ontology that exceeds the limit even in the fallback still returns the budget error, with no partial success. Keep input, aggregation and response limits in force.

## Closed 2026-12-04

MCP returns the complete ontology in `structuredContent` with a short GET link when a second copy would exceed 524,288 bytes. The focused tests verified full equality with GET for a 300 KiB fixture, including filter preservation, and confirmed the budget error when the fallback itself exceeds the cap.
