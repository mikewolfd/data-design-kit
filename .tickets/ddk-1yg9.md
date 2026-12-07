---
id: ddk-1yg9
status: closed
deps: []
links: []
created: 2026-12-04T09:01:54Z
type: task
priority: 2
assignee: mikewolfd
tags: [ddk, public-serving]
---
# Track deferred Round 8 public-serving review findings

Round 8 review receipts

- /Users/mikewolfd/Work/congressional-tech/.cache/archive-release/reviews/wave12-data-design-kit-sol-r8.md
- /Users/mikewolfd/Work/congressional-tech/.cache/archive-release/reviews/wave12-data-design-kit-astra-r8.md

Deferred items

- Sol 1 / Astra W2. Use actual excerpt provenance to admit proven body passages. Review the prepared-body allowance once SpicyEngine reports its source (ss-4amj).
- Sol 2 / Astra B4. Restrict public result membership and ranking to disclosed fields (ss-yocj). Resolve native identifier-role type disagreement separately (Sol 3 / Astra B4).
- Sol 5 / Astra W4. Bind executable public export SQL to verified physical schemas, check source-ID collisions among eligible sources, and reconcile stored source_id with the advertised ID.
- Sol 7. Establish stable continuation across tied results in multi-shard Node reads.
- Sol 8. Reconcile early catalog-type rejection with stronger physical evidence.
- Sol 9 / Astra W1. Advance canonical discovery past repeated failed probes.
- Sol 10 / Astra W3. Align numeric request parsing for integral decimal and exponent tokens.
- Sol 11. Preserve scoped read preset IDs in Viewer selection.
- Sol 12 / Astra N1. Remove the redundant derivation label case, reuse the ontology registration set, and share the declared-type classifier with preset validation.

## Acceptance Criteria

Each referenced finding has an owner or a recorded disposition backed by its relevant consumer check.


## Notes

**2026-12-04T09:07:56Z**

Astra B3 outside export. Review declared physical array and JSON classification in other consumers of the shared classifier when addressing Sol 8 and Astra N1.

**2026-12-06T04:17:00Z**

Non-blocked Round 8 items shipped & live-verified on `origin/main` (`09019e6`, `262c9dd`, `c0eab40`; `ddk-viewer` version `469a7ded-8763-4c76-b0b3-33b685976bc3`):

- **Done — Sol 9 / Astra W1:** Canonical discovery probe progression advances past repeated failed probes (`viewer/src/lib/discovery.ts`).
- **Done — Sol 10 / Astra W3:** Strict integral decimal and exponent parsing parity across Python (`src/ddk/catalog_access.py`) and Viewer (`viewer/src/server/hyparquet-shards.ts`). Live-verified on `congressional-tech` `meetings.event_id`: `"100031.0"` -> HTTP 200 (1 row), `"1e5"` -> HTTP 200, `"100031.5"` -> HTTP 400 `invalid_parameters`, `""` -> HTTP 400 `invalid_parameters`.
- **Done — Sol 11:** Scoped read-preset IDs preserved in Viewer selection and fallback payloads (`viewer/src/domain/read-presets.ts`).
- **Done — Sol 12 / Astra N1 / B3:** Single declared column-kind classifier `definedColumnKind` in `viewer/src/domain/read-presets.ts` with `isCompositeDeclaredField` derived directly from it and re-exported by `viewer/src/domain/read-disclosure.ts`; redundant derivation label case removed and ontology registration set reused.
- **Remaining (keeps ticket open):** Sol 3 (native identifier-role type disagreement), Sol 5 / Astra W4, Sol 7, and Sol 8.

**2026-12-07T04:05:00Z**

- **Done — Sol 1 / Astra W2 & Sol 2 / Astra B4 (search field restriction):** Resolved by `ss-4amj`, `ss-u92j`, `ss-yocj` (SpicyEngine `ca741a1`) and `ddk-p49f` (`ddk-viewer` `0f52b171-8339-4ab1-8ee4-63a61d92f946`). Viewer and Python verify `snippet.source_column`, `snippet.page_offset_column`, and echoed public `search_fields` fail-closed.
- **Done — Sol 3 / Astra B4 (native identifier role):** Reconciled `preparedFields.identifiers` conservatively as `scalar-list` (unless explicit native scalar evidence is supplied) across `viewer/src/server/serenedb-policy.ts` and `src/ddk/serenedb_policy.py`.
- **Done — Sol 4 / Astra B1 & Sol 6 / Astra B6 & Astra B7/B8:** Verified physical Parquet JSON/Arrow extension classification (`catalog_query.py`, `catalog_access.py`, `docspec-owner.ts`), deferred pre-physical partition pruning, required `checksPhysicalPredicateColumns` for public structured dispatch (`access.ts`), and defense-in-depth `schema` stripping on `resolved.extraDetails` (`docspec-owner.ts`).
- **Done — Sol 5 / Astra B2 & W4:** Per-dataset DDL binds literal `source_id`, normalized source-ID collisions check eligible datasets when definitions are present, public export omits unprojected per-dataset manifests and accepts `verified_physical_schemas` (`src/ddk/serenedb_compile.py`).
- **Done — Sol 7:** `docspec-owner.ts` appends physically verified whole scalar primary-key tie-breakers to sorted reads and requires a disclosed scalar key tie-breaker for multi-shard sorted reads.
- **Done — Sol 8:** Deferred catalog-declared kind rejection to the physical Parquet schema boundary for physical-checking readers (`read-disclosure.ts`, `access.ts`, `cloudflare-platform.ts`, `catalog_access.py`), keeping missing-grant checks early.
- All Round 8 findings are resolved with paired Python & Viewer regression tests; ticket closed.
