/** Verifies Viewer and Worker TypeScript alignment with the frozen v2 cross-repo wire contract. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { limits, lookup } from '../../search-server/rows';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const contract = JSON.parse(
  readFileSync(resolve(ROOT, 'examples/search-graph-v2-wire.json'), 'utf8'),
);

test('frozen v2 wire contract matches Viewer/Worker limits, error codes, and lookup rules', () => {
  assert.equal(contract.schema_version, 'ddk-search-graph-v2-contract');
  assert.equal(contract.compatibility.legacy_row_search_schema, 'ddk-row-search-v1');
  assert.equal(contract.compatibility.v2_manifest_schema, 'ddk-search-graph-v2');

  const {
    capabilities_response: caps,
    search_v2_request: searchReq,
    search_v2_response: searchRes,
    resolve_request: resolveReq,
    resolve_response: resolveRes,
    graph_neighbors_request: nbrReq,
    graph_neighbors_response: nbrRes,
    graph_paths_response: pathsRes,
    error_envelopes: errors,
  } = contract.wire_examples;

  assert.ok(searchReq.query.length >= 1 && searchReq.query.length <= limits.query);
  assert.ok(searchReq.limit >= 1 && searchReq.limit <= limits.pageRows);
  assert.notEqual(lookup(searchReq.query), '');
  assert.equal(searchRes.schema_version, 'ddk-search-graph-v2');
  assert.equal(searchRes.catalog, caps.catalog);
  assert.equal(searchRes.rows.length, 1);

  assert.equal(typeof resolveReq.key, 'string');
  assert.equal(resolveRes.schema_version, 'ddk-search-graph-v2');
  assert.ok(resolveRes.rangeGets <= 2);
  assert.equal(resolveRes.matches[0].matchKind, 'redirect');
  assert.ok(Array.isArray(resolveRes.matches[0].successorKey));

  assert.equal(nbrReq.node.dataset, 'vessels');
  assert.equal(nbrRes.schema_version, 'ddk-search-graph-v2');
  assert.ok(nbrRes.rangeGets <= 2);
  assert.equal(
    nbrRes.neighbors.filter((n: { target: { external: boolean } }) => n.target.external).length,
    1,
  );

  assert.equal(pathsRes.schema_version, 'ddk-search-graph-v2');
  assert.ok(pathsRes.rangeGets <= 2);
  assert.equal(pathsRes.paths.length, 1);

  for (const err of errors) {
    assert.match(err.code, /^[a-z][a-z0-9_]*$/);
    assert.ok([400, 404, 501, 503, 504].includes(err.status));
  }
});
