---
id: ddk-p49f
status: open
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

