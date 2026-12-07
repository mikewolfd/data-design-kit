---
id: ddk-p49f
status: closed
deps: []
links: []
created: 2026-12-04T09:01:54Z
type: task
priority: 2
assignee: mikewolfd
tags: [ddk, public-serving]
---
# Restore score and page metadata for restricted search

After SpicyEngine reports excerpt source (ss-4amj) and page-offset provenance (ss-u92j) and supplies a public-only match and rank field set (ss-yocj), restore restricted-response metadata where evidence permits it. Verify the public field set before returning score. Verify page and page_end against disclosed offset sources before returning page numbers or links. Keep fields omitted when the corresponding evidence is missing.

## Acceptance Criteria

Viewer and Python agree. Withheld text does not affect public scores, and unavailable or withheld page-offset evidence keeps page metadata absent.

## Notes

**2026-12-07T04:05:00Z**

Closed after shipping end-to-end across SpicyEngine (`ca741a1`, live on `hotgap-engine` `45.55.61.191`) and Data Design Kit (`ddk-viewer` version `0f52b171-8339-4ab1-8ee4-63a61d92f946`, CI green):
- SpicyEngine (`ss-4amj`, `ss-u92j`, `ss-yocj`): reports exact `snippet.source_column`, `preparedFields.pageOffsets` + `snippet.page_offset_column`, and enforces `search_fields: {text, include_title, include_identifiers}` during candidate retrieval, ranking, and facet counts.
- DDK Viewer (`viewer/src/server/serenedb-policy.ts`, `viewer/src/server/serenedb-search.ts`, `viewer/src/domain/search-source.ts`) & Python (`src/ddk/serenedb_policy.py`, `src/ddk/serenedb.py`, `src/ddk/publication.py`, `src/ddk/catalog.py`) enforce symmetric fail-closed provenance verification: scores are restored only when SpicyEngine echoes the exact public `search_fields` scope; `page`/`page_end`/`page_url`/`passage_url` are restored only when `page_offset_column` is explicitly disclosed or authorized via `allowPageOffsetColumns` and snippet provenance matches a disclosed/authorized field; withheld/unverified provenance stays stripped.
- Live-verified on `https://ddk.spicygov.ai/api/search` for `"Alan Shaw East Palestine"` (`HTTP 200`, `score: 0.41666666666666663`, `snippet.source_column: "body"`, `snippet.page: 3`, `snippet.page_offset_column: "page_offsets"`, `snippet.page_url` & `passage_url` present, zero withheld `source_url`/`listed_on`/`snippet.url`).


