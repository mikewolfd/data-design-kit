# Follow records across DDK catalogs

Start with the [public federation pointer](https://data.spicygov.ai/ddk-catalogs/federation/current.json).
A participating catalog may also advertise this address as `federation.url` on its own
`ddk-remote-pointer-v1` document. Read the `schema_version` at each step.

1. From `ddk-federation-pointer-v1`, fetch `federation.url`. Verify the byte size and SHA-256 against the pointer.
2. In `ddk-federation-v1`, inspect `catalogs`. Each registration has a release ID, catalog URL and lock URL with separate hashes. Use the pinned files for reproducible metadata. A member's `current` can advance independently.
3. Fetch `graph.url` and check its hash. Each edge in `ddk-record-graph-v1` represents an equality join. Each endpoint's `node` indexes the zero-based `nodes` array. Read the single `location` or pass the ordered `members[].path` list to `read_parquet`. For partitioned files with `hiveTypes`, enable `hive_partitioning` and pass that map as `hive_types` to preserve virtual keys. Check pinned file hashes individually. Keep the version and representation IDs with the result. A `live_external` file can change independently of the lock. Its `observedByteSize` records an earlier observation. Save the identity of the bytes read if you need to replay a result.
4. Review the optional SQL examples, checking size and SHA-256 first. Run them in DuckDB with `httpfs`. Use a descriptive user agent for public reads. No graph service or DDK installation is needed.

## Two different questions

**Which paths exist?** Run `example.routes.url` to find a short candidate with a recursive common table expression (CTE). Edit the two dataset selectors and the hop limit to explore another pair. This query reads only the graph. It skips relationships that require explicit rejection of null keys and rules out contradictory equality tests on the same intermediate row. The shortest route can differ from the example path.

**Which records actually match?** Run both statements in `example.duckdb.url`. Each starts with its own key. In SpicyGov the longer example connects the EPA crosswalk to the congressional witness organization anchor through the regulatory statistics and RefSpec registry. The result shows up to 25 ordered key sequences and the number of joined row combinations for each (`matching_rows`). A successful return trip need not produce a unique row.

To use another route, keep each edge ID and direction returned by the CTE. With DDK installed, `ddk.federation.traversal_sql(graph, path, start="…", end="…")` returns the two SQL statements for a verified graph and path. Seeds filter the first join column at each end. The example generator accepts `skip` and `match` null handling. Handle `reject` explicitly in a consumer that reports invalid record keys.

When constructing joins yourself, swap the **entire** source and target for a reverse step. Compare every field pair in order. Apply a single `when` or every clause in `when.all` to its own dataset, including when walking backwards. Skip null keys for `skip`, reject them for `reject`, and use `IS NOT DISTINCT FROM` for `match`. Never infer identity from matching column names alone.

## Build and publish a federation

The [SpicyGov profile](../deploy/spicygov/federation.json) supplies the public base URL, exact registrations, supplemental relationships and an optional worked path. Run from the repository root with each locked public catalog output under its registration name.

```sh
ddk federation deploy/spicygov/federation.json --output out/federation \
  --peer-catalog congressional-tech=inputs/congressional-tech \
  --peer-catalog refspec=inputs/refspec \
  --peer-catalog spicyentities=inputs/spicyentities \
  --peer-catalog spicygov=inputs/spicygov \
  --peer-catalog spicyregs=inputs/spicyregs
```

The build works offline and writes to a new directory. To add a catalog, register its public ID, title, lock hash, release catalog URL and current pointer. Supply its directory and rebuild. Prefer publisher-declared imports. For independently released catalogs, declare a supplemental link once with the ordered keys and identifier conditions on each endpoint. The index and viewer derive both directions. Test real records after changing a lock or adding a join.

Use `ddk.federation_publish.publish_federation(profile, peers, storage=store, expected_pointer=expected, read_public=fetch)` to publish. The storage port addresses keys relative to the public host root. Provide an anonymous HTTPS reader returning bytes and an explicit `ExpectedPointer.absent()` for first publication or `ExpectedPointer.present(etag, sha256, size)` for replacement. The publisher verifies member metadata, creates immutable objects, checks their public bytes, then conditionally updates and reads back the pointer. If a post-write readback fails, inspect the live pointer before retrying.

Use `ddk publish-external --federation-url <URL>` on future compact member publications. For an existing release, `link_member(current_url, federation_url, storage=store, expected_pointer=expected, read_public=fetch)` requires the exact prior pointer and verifies the selected catalog and lock against the federation before adding the discovery link. Release selection stays with each publisher. Refreshing federation pins, rebuilding and publishing are explicit release steps.

When refreshing, first compare each member’s active release and lock with the profile. Recheck any imports that name a changed lock. Review the staged graph, then replace the federation pointer using the previous object’s ETag, digest and size. If interrupted, compare the stored and public bytes with the staged pointer before retrying. If both match, continue with verification. If the stored pointer matches and the public copy lags, wait for delivery. Stop on an unexpected selection. Compare the viewer’s active lock hashes and record graph with the published graph before announcing the refresh.

## Look up FCC filings by proceeding

A filing can name several proceedings. SpicyGov stores them as nested records.
SpicyRegs stores the names in a JSON string. To list the filings for one
proceeding, DDK reads those lists once and groups the results by proceeding
name. It records where each group starts in a local Parquet file and how
many rows belong to it.

Use the two locked catalog directories from the federation example above.
This command reads public data over HTTPS and writes only to the local output
directory. It needs a local filesystem with POSIX file locking.

```sh
ddk indexed-read deploy/spicygov/federation.json --view fcc-filings \
  --peer-catalog spicygov=inputs/spicygov \
  --peer-catalog spicyregs=inputs/spicyregs \
  --output out/ddk-indexes/fcc-filings --key 26-131
```

The first lookup builds the index. Later lookups check the catalog selections,
the index recipe and the live file versions before opening any source data.
If a file version changes or the index is missing, DDK builds a replacement.
Omit `--key` to prepare the index without returning a page.

The result gives the total for that proceeding, the first ten filings and
the index version. To continue, repeat the command with the same key and
pass `nextOffset` as `--offset` and `version` as `--version`. A null
`nextOffset` ends the list. If the version changes, start with the first page
again. A failed check returns an error. A successful lookup with zero rows
means neither file listed that exact name.

### How the two sources fit together

- The key is the exact proceeding name and submission ID. Different names
  sometimes share a proceeding ID. DDK keeps the IDs from both directories
  and flags disagreements. It preserves leading zeros.
- Each filing appears once per proceeding. Each source keeps its own count
  of mentions and zero-based row number in the input file. A null row means
  that source did not list the filing for this proceeding. The file hashes in
  `current.json` identify the inputs those positions refer to.
- Filings appear newest first, then by submission ID. When both files list
  the same pair, the summary uses SpicyGov's date and type. A note identifies
  conflicting summaries or different lists of proceedings. The index keeps
  disputed associations. It excludes filings without a proceeding and counts
  them separately.
- This view accepts one public Parquet file per table, up to 256 MiB each.
  DDK verifies the SpicyGov file hashes. For live SpicyRegs files it checks
  the size and strong HTTP entity tag, requests that exact version, and
  checks again before switching the local index. Missing field permissions,
  malformed lists and duplicate submission IDs within one file stop the build.

### Use the viewer

The viewer offers **Related records → FCC filings** on a proceeding in
either selected public catalog when the index is available. It checks both
catalogs and live source versions, then reads only the required parts of the
index. A filing link opens the original submission on the FCC website.

Publication is a separate release step. In the viewer's object store, place
the generated `<sha256>.parquet` under `ddk-indexes/fcc-filings/`, verify
its SHA-256, then select the matching `current.json` in that directory.
Keep earlier files available for in-flight reads. If a live file changes,
prepare and publish a fresh index. The web request never runs a build.
