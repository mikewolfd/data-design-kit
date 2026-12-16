# Follow records across DDK catalogs

Start with the [public federation pointer](https://data.spicygov.ai/ddk-catalogs/federation/current.json).
A participating catalog may also advertise this address as `federation.url` on its own
`ddk-remote-pointer-v1` document. Read the `schema_version` at each step.

1. From `ddk-federation-pointer-v1`, fetch `federation.url`. Verify the byte size and SHA-256 against the pointer.
2. In `ddk-federation-v1`, inspect `catalogs`. Each registration has a release ID, catalog URL and lock URL with separate hashes. Use the pinned files for reproducible metadata. A member's `current` can advance independently.
3. Fetch `graph.url` and check its hash. Each edge in `ddk-record-graph-v1` represents an equality join. Each endpoint's `node` indexes the zero-based `nodes` array. Read `location` as Parquet. Keep the version and representation IDs with the result. A `live_external` file can change independently of the lock.
4. Review the optional SQL examples, checking size and SHA-256 first. Run them in DuckDB with `httpfs`. Use a descriptive user agent for public reads. No graph service or DDK installation is needed.

## Two different questions

**Which paths exist?** Run `example.routes.url` to find a short candidate with a recursive common table expression (CTE). Edit the two dataset selectors and the hop limit to explore another pair. This query reads only the graph. The shortest route can differ from the example path.

**Which records actually match?** Run both statements in `example.duckdb.url`. Each starts with its own key. In SpicyGov the longer example connects the EPA crosswalk to the congressional witness organization anchor through the regulatory statistics and RefSpec registry. Inspect the ordered key pairs in the result. A successful return trip need not produce a unique row.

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
