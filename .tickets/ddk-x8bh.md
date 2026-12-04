---
id: ddk-x8bh
status: closed
deps: []
links: []
created: 2026-12-04T19:14:40Z
type: bug
priority: 2
assignee: mikewolfd
tags: [viewer, parquet, cloudflare]
---
# Keep three-row Viewer reads within Worker memory

Opening three meeting records with their disclosed fields can fail before the Viewer returns any rows. The caller currently has to request a narrow set of fields to get a reliable response. A cold docket-links read also reportedly failed and serves as a regression case.

## Measured evidence

**Meetings, confirmed memory failure.** Live Worker version `5ec941fe-be64-4de3-b8b1-b7258001000e` returned HTTP 503 / 1102 and logged `exceededMemory` (Ray `a64d1e79dbc9bb78-CDG`, 4,687 ms CPU, 6,966 ms wall). The `event_id` projection returned three rows with HTTP 200 (Ray `a64d1ea6af563fe3-IAD`, 122 ms CPU). Cloudflare enforces a 128 MiB isolate limit and uses 1102 for both memory and CPU terminations. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/)

**Docket links, historical outcome unverified.** Both current live reads returned HTTP 200. The preceding Viewer parser at `e3564f2` reached 137.2 MiB of sampled JS heap on the catalog alone and a median 159.5 MiB on the cold read (775 ms CPU, 488 ms wall). Cold catalog loading consumes 6,132,995 bytes, including a 4,004,272-byte catalog. The same-request Parquet footer and first-group decode add work after admission. The catalog-only control shows how the older parser could exhaust memory before the row read. The current parser at `6df7da1` reduced the measured cold peak to 58.6 MiB. The historical docket-links Ray and outcome were unavailable, and the historical log query returned 403.

| Exact Viewer route replay in Node 22.22.2 | Parquet bytes fetched | Zstd output bytes | CPU / wall ms | Peak JS heap MiB |
| --- | ---: | ---: | ---: | ---: |
| Meetings cold, all disclosed fields | 10,804,054 | 25,126,924 | 3,394 / 2,461 | 984.6 |
| Meetings cold, `event_id` | 44,068 | 7,067 | 119 / 77 | 18.9 |
| Docket links cold, all disclosed fields | 2,111,224 | 1,175,674 | 443 / 274 | 58.6 |
| Docket links warm, all disclosed fields | 314,429 | 1,175,674 | 32 / 18 | 59.4 |
| Docket links cold, `document_number` + `docket_id` | 1,817,961 | 48,234 | 326 / 234 | 58.6 |
| Docket links warm, same two fields | 21,166 | 48,234 | 9 / 5 | 59.4 |

Medians from three sequential trials per case using a pinned catalog digest, ETag-matched ranges, and digest-verified metadata. Heap is the sampled V8 heap, and warm values include retained state. Parquet transfer excludes catalog bytes. CPU is process CPU and can include parallel garbage collection. Both wide replays returned three rows in 12,131 and 4,131 response bytes respectively. PyArrow independently matched the projected rows, including meeting IDs 100031, 100032 and 100033.

## Where the work comes from

- [The read route](../viewer/src/pages/api/read.ts#L5) [loads the exact catalog](../viewer/src/server/cloudflare-platform.ts#L385) and [checks field disclosure](../viewer/src/server/read-disclosure.ts#L136). Omitted `columns` selects all disclosed fields. [The reader](../viewer/src/server/hyparquet-shards.ts#L1315) sets the requested window to three rows but prefetches whole selected column chunks and calls Hyparquet 1.33.1. Both files lack offset indexes. Hyparquet reads repeated leaves to the end of their chunks, expands delta-encoded strings, and builds list arrays before slicing the result. The Viewer converts and applies final nested disclosure to the three returned rows, then serializes for its size check and HTTP response. There were no row filters or sorts in the probes.
- Meetings representation `meetings:c8d518f7a464ffc3` has one 18,778-row group (8,725,289 B compressed, 27,693,937 B before compression, 24,836 B footer). The wide read touched 91 physical columns. Ninety decoded 18,778 row positions each and `title` decoded 10,240. Nested `document_references` alone uses 3,623,072 / 13,236,363 B across 11 leaves. Its projection alone reached 598.3 MiB JS heap. Within it, `name` is 1,483,479 / 5,479,019 B and `url` is 1,222,489 / 4,217,700 B, both Zstd with delta byte-array encoding. The `event_id` chunk is 2,840 / 7,099 B. Viewer and library range coalescing also reread 2,037,537 B of group data across a prefetch boundary.
- Docket-links representation `fr-docket-links:ea091fff57deb585` has 521 groups of 2,000 rows and a final group of 1,567. Its 1,780,403 B footer describes a 121,588,873 B file. The first group is 314,429 / 1,178,061 B, including the dictionary-encoded Zstd `abstract` at 201,565 / 845,342 B. The cold reader fetches and parses the footer as well as the catalog. The warm replay reuses both and still decodes the same 1,175,674 B of page payload.

## Design

Viewer read owner, with Hyparquet upstream. Make the row window bound repeated-leaf decoding on the unfiltered, unsorted path, including indexless files. Decode only pages needed to finish the requested rows, including list continuations, and release unused values before other columns expand. Align Viewer prefetch with the actual page ranges so it cannot fetch a whole group first or repeat overlapping reads. If the source cannot fit the read budget, return a structured bounded-read result before expansion.

Explicit field projection and cache warming are mitigations. A separately published meetings layout with smaller, indexed pages or smaller row groups can reduce cost for that publication. The publisher currently targets 65,536 rows for this auxiliary export. The Viewer still needs to handle existing indexless releases.

## Acceptance Criteria

- The pinned meetings release returns the same three source-order rows and all disclosed fields from the real Worker on cold and warm requests, with exact values, nested lists and working continuation. The `event_id` and two-column docket-links projections retain their results.
- On the existing indexless meetings file, measured bytes, page decodes and heap show that the first three rows no longer materialize all 18,778 rows of repeated leaves. Cover V1/V2 pages, lists spanning page boundaries, a nonzero offset and an indexed file. Check exact values against an independent reader.
- Exercise cold and warm docket-links requests with the current parser. Record Worker invocation outcomes, CPU and wall time, plus local heap and decompressed bytes. Demonstrate headroom below the 128 MiB isolate ceiling at normal concurrency and an explicit bounded response for a page that cannot fit.

## Closed 2026-12-04

The unfiltered, unsorted Parquet read path now limits decoding to the requested row window and checks page and decompression budgets before expansion. All 13 focused Parquet tests passed. The V1 and V2 list fixtures scanned two pages without overlapping ranges and skipped the trailing page. The indexed offset, dictionary and oversized-page cases also passed.
