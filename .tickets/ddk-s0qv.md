---
id: ddk-s0qv
status: open
deps: []
links: []
created: 2026-12-04T17:26:44Z
type: task
priority: 2
assignee: mikewolfd
tags: [catalog, search]
---
# Carry the external descriptor search source map into the catalog

Have `build_external_generation_bundle()` copy a declared `urn:ddk:search:source-map` into the top-level `extensions` of `catalog.ddk.json`. The publisher can then maintain the mapping in the external descriptor without repeating it in Worker registration.

## Acceptance Criteria

A bundle fixture retains the exact map alongside existing catalog extensions. A descriptor without the map produces no map entry. With the registration override omitted, the Viewer resolves a search hit to the declared dataset and key.
