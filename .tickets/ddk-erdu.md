---
id: ddk-erdu
status: open
deps: []
links: []
created: 2026-12-04T17:26:41Z
type: feature
priority: 2
assignee: mikewolfd
tags: [catalog, viewer]
---
# Declare one-to-many and partial lookup keys in the Viewer

Add an optional catalog extension for lookup fields that repeat or cover only some rows. Show disclosed lookup fields with a Viewer badge distinct from `PK`. Keep the uniqueness requirement for `kind: key`.

## Acceptance Criteria

A fixture with repeated `oira_reviews.rin` values returns both matching reviews. A fixture with a missing docket ID still loads and supports lookup for docketed rows. Only strict keys receive the `PK` badge, and duplicate strict keys still fail validation.
