---
id: ddk-rqwn
status: closed
deps: []
links: []
created: 2026-12-07T15:17:43Z
type: task
priority: 3
assignee: mikewolfd
tags: [viewer, ux]
---
# Polish DDK Viewer verbose dataset titles and Ontology filter-bar spacing

Live browser audit of https://ddk.spicygov.ai (021778f7) surfaced two minor visual rough edges: (1) when an upstream ODCS contract sets a multi-sentence prose description as businessName/title (such as Congressional Tech detail's 138-char description), the dataset header repeats that prose verbatim in the H1, subtitle, and Data version line; (2) on /ontology at 1440px desktop width, there is a ~267px empty horizontal gap between the 'Stack / catalog' and 'Concept kind' filter controls.

## Acceptance Criteria

Display a clean compact title in dataset header/version chrome when dataset.title exceeds heading length (preserving full publisher prose in Overview without repetition), and tighten the /ontology filter bar flexbox/grid spacing at 1440px and 390px with zero Playwright or WCAG 2.2 AA regressions.


## Notes

**2026-12-07T15:18:27Z**

Upstream contract counterpart: congressional-tech ct-67x4 fixes archive detail's verbose ODCS businessName at the source.

**2026-12-07T16:01:50Z**

Shortened verbose (>80 char) multi-clause dataset titles cleanly in viewer/src/lib/display.ts (keeping full prose once in .dataset-subtitle and Supplied title in Dataset identifiers, and suppressing identical heading/subtitle repetition in Workspace.tsx) and fixed .ontology-filter-form select max-width/flex rules in viewer/src/styles/workspace.css to remove the 267px gap at 1440px.
