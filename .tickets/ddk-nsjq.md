---
id: ddk-nsjq
status: closed
deps: []
links: [ddk-nx4s]
created: 2026-12-21T02:26:00Z
type: bug
priority: 1
assignee: mikewolfd
tags: [catalog, parquet, query, bug]
---
# Fix Parquet leaf-column indexing in catalog_access._row_group_might_match

Prevent Python DDK filtered Parquet reads from silently dropping matching rows whenever a nested column (struct/map) precedes a filtered column.

Root cause (found via /steal audit of ddk-nx4s): src/ddk/catalog_access.py:1128-1141 builds name_to_idx from top-level arrow_schema field indices and passes col_idx directly to Parquet leaf-indexed rg_meta.column(col_idx). When a preceding struct/map expands to multiple Parquet leaves, rg_meta.column(col_idx) inspects the wrong leaf's min/max statistics and can return False for matching row groups (reproduced on meta: struct<a: string, b: string> + record_id: string).

Fix: resolve the Parquet leaf column index via rg_meta.column(i).path_in_schema == col (failing safe to True for non-primitive/ambiguous columns), matching src/ddk/external_descriptor.py:2426-2452 (_resolve_primitive_leaf_column), src/ddk/federation_probe.py:84, and viewer/src/server/parquet-window.ts:439-442.

## Acceptance Criteria

Filtered reads on a Parquet table with a preceding struct<a: string, b: string> column return matching rows under eq/in/range filters; flat-schema row-group pruning still skips non-matching row groups; full Python test suite passes.


## Notes

**2026-12-21T03:00:48Z**

Resolved in mikewolfd/data-design-kit (f04ae6f, blind review APPROVE): _row_group_might_match() now resolves Parquet leaf columns via path_in_schema == col via shared _is_nested_arrow_type and fails safe on nested/extension/duplicate/ambiguous schemas (192 targeted + 1,438 non-docspec pytest passed).
