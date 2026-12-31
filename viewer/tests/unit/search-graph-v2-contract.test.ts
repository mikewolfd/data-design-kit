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
const STRICT_SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

test('frozen v2 wire contract matches Viewer/Worker routes, limits, and error codes', () => {
  assert.equal(contract.schema_version, 'ddk-search-graph-v2-contract');
  assert.equal(contract.compatibility.legacy_row_search_schema, 'ddk-row-search-v1');
  assert.equal(contract.compatibility.v2_manifest_schema, 'ddk-search-graph-v2');

  assert.equal(contract.routes.capabilities.method, 'GET');
  assert.equal(contract.routes.search_v1_compat.path, '/{catalog}');
  assert.equal(contract.routes.search_v2.path, '/{catalog}/search');
  assert.equal(contract.routes.facets.path, '/{catalog}/facets');
  assert.equal(contract.routes.resolve.path, '/{catalog}/resolve');
  assert.equal(contract.routes.graph_neighbors.path, '/{catalog}/graph/neighbors');
  assert.equal(contract.routes.graph_paths.path, '/{catalog}/graph/paths');

  const nodeTables = contract.bucket_manifest.planes.graph.nodeTables;
  for (const edge of contract.bucket_manifest.planes.graph.edgeTypes) {
    assert.ok(edge.sourceNode >= 0 && edge.sourceNode < nodeTables.length);
    assert.ok(edge.targetNode >= 0 && edge.targetNode < nodeTables.length);
    assert.equal(edge.crossCatalogStub, nodeTables[edge.targetNode].external);
  }

  const {
    capabilities_response: caps,
    search_v2_request: searchReq,
    search_v2_response: searchRes,
    facets_response: facetsRes,
    resolve_single_request: resolveSingle,
    resolve_composite_request: resolveComposite,
    resolve_response: resolveRes,
    graph_neighbors_request: nbrReq,
    graph_neighbors_response: nbrRes,
    graph_paths_request: pathsReq,
    graph_paths_response: pathsRes,
    error_envelopes: errors,
  } = contract.wire_examples;

  assert.ok(searchReq.query.length >= 1 && searchReq.query.length <= limits.query);
  assert.ok(searchReq.limit >= 1 && searchReq.limit <= limits.pageRows);
  assert.notEqual(lookup(searchReq.query), '');
  assert.equal(searchRes.schema_version, 'ddk-search-graph-v2');
  assert.equal(searchRes.catalog, caps.catalog);
  assert.equal(typeof searchRes.nextCursor, 'string');
  assert.equal(searchRes.rows[0].metadata.visibility_rank, 0);
  assert.equal(facetsRes.totalMatching, 42);
  assert.ok(contract.policy_defaults.manifest_revalidation_ttl_ms <= 30_000);
  assert.equal(contract.policy_defaults.manifest_cache_control, 'no-store');
  assert.equal(contract.policy_defaults.worker_max_subrequests, limits.maxSubrequests);
  assert.equal(contract.policy_defaults.worker_max_single_table_subrequests, 120);
  assert.equal(contract.policy_defaults.worker_max_fanout_subrequests, limits.maxFanoutSubrequests);
  assert.equal(limits.maxFanoutSubrequests, 250);
  assert.equal(contract.bucket_manifest.planes.exactKeys[0].hashShardCount, 16);
  assert.equal(contract.federation_offers.browserGraph.length, 1);

  assert.equal(typeof resolveSingle.key, 'string');
  assert.ok(Array.isArray(resolveComposite.key));
  assert.equal(resolveRes.schema_version, 'ddk-search-graph-v2');
  assert.equal(resolveRes.matches[0].primaryKey, null);
  assert.ok(Array.isArray(resolveRes.matches[0].matchedKey));
  assert.equal(resolveRes.matches[0].keyKind, 'alias');
  assert.equal(resolveRes.matches[0].exactMatchKind, 'normalized');
  assert.equal(resolveRes.matches[0].recordStatus, 'retired');
  assert.ok(resolveRes.rangeGets.total <= 3);

  assert.equal(nbrReq.node.dataset, 'vessels');
  assert.equal(nbrRes.schema_version, 'ddk-search-graph-v2');
  assert.ok(nbrRes.rangeGets.csrPerHop <= 2);
  assert.equal(
    nbrRes.neighbors.filter((n: { target: { external: boolean } }) => n.target.external).length,
    1,
  );
  assert.equal(nbrRes.neighbors[0].edgeState.current, true);
  assert.equal(typeof nbrRes.neighbors[0].startYear, 'number');
  assert.equal(nbrRes.neighbors[0].endYear, null);

  assert.equal(limits.maxHops, 6);
  assert.equal(pathsReq.maxHops, 2);
  assert.ok(pathsReq.maxHops <= limits.maxHops);
  assert.equal(pathsReq.start.dataset, 'berths');
  assert.equal(pathsRes.schema_version, 'ddk-search-graph-v2');
  assert.equal(pathsRes.paths[0].hops.length, 2);
  assert.equal(pathsRes.paths[0].hops[0].direction, 'in');
  assert.equal(pathsRes.paths[0].hops[0].target.dataset, 'vessels');
  assert.equal(pathsRes.paths[0].hops[1].direction, 'out');
  assert.equal(pathsRes.paths[0].hops[1].target.dataset, 'insurers');
  assert.ok(pathsRes.rangeGets.csrPerHop <= 2);
  assert.ok(pathsRes.rangeGets.total <= contract.policy_defaults.worker_max_subrequests);

  for (const err of errors) {
    assert.match(err.code, STRICT_SNAKE);
    assert.ok([400, 404, 501, 503, 504].includes(err.status));
  }
});
