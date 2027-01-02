/** End-to-end unit coverage for v2 searchGraphWorker, RowSearch v2, ExactResolveClient, GraphQueryClient, API routes, MCP discovery, and dual-platform container parity. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { limits, type SearchGraphManifestV2 } from '../../search-server/rows';
import { withBlockGraph } from '../../search-server/block-graph';
import {
  rowSearchWorker,
  searchGraphEntrypoints,
  searchGraphWorker,
  type CachedQueryProps,
  type SearchGraphWorkerEngine,
} from '../../search-server/serve';
import type { CatalogSnapshot } from '../../src/domain/types';
import { graphAnalytics, publicGraphResult } from '../../src/lib/graph-analytics';
import { validateJsonSchema } from '../../src/lib/json-schema';
import { CATALOG_INDEX_OFFERS_EXT, readCatalogIndexOffers, readOffers } from '../../src/lib/offers';
import { POST as graphPost } from '../../src/pages/api/graph';
import { GET as mcpGet, POST as mcpPost, handleMcpRequest } from '../../src/pages/api/mcp';
import { POST as resolvePost } from '../../src/pages/api/resolve';
import {
  createPlatformContainer,
  resolveExactResolveConfigured,
  resolveGraphConfigured,
  resolveSearchConfigured,
  setTestPlatformContainer,
} from '../../src/server/container';
import { ExactResolveClient, GraphQueryClient } from '../../src/server/graph-query';
import type { SearchEnginePort } from '../../src/server/ports';
import { RowSearch } from '../../src/server/row-search';
import { ASSEMBLY, LIMITS } from '../../src/server/shared';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const contract = JSON.parse(
  readFileSync(resolve(ROOT, 'examples/search-graph-v2-wire.json'), 'utf8'),
);

function harborSnapshot(
  opts: {
    withhold?: Record<string, string[]>;
    withholdDatasets?: string[];
    rowSearchUrl?: string;
    exactKeyUrl?: string;
    graphIndexUrl?: string;
    catalogSha256?: string;
  } = {},
): CatalogSnapshot {
  const tables: Array<{ alias: string; cols: string[]; key: string[] }> = [
    {
      alias: 'vessels',
      cols: [
        'vessel_id',
        'name',
        'summary',
        'operator_name',
        'commissioned_on',
        'registry_url',
        'vessel_class',
        'flag_code',
        'visibility_rank',
        'attribution_group',
      ],
      key: ['vessel_id'],
    },
    {
      alias: 'berths',
      cols: ['port_code', 'berth_number', 'status', 'berth_kind'],
      key: ['port_code', 'berth_number'],
    },
    {
      alias: 'vessel-codes',
      cols: ['vessel_id', 'scheme', 'external_code', 'status', 'successor_id'],
      key: [],
    },
  ];
  const hiddenSets = opts.withhold ?? {};
  const hiddenDatasets = new Set(opts.withholdDatasets ?? []);
  const disclosedDefinitionPaths = Object.fromEntries(
    tables.map(({ alias, cols }) => [
      alias,
      hiddenDatasets.has(alias)
        ? []
        : cols
            .filter((col) => !(hiddenSets[alias] ?? []).includes(col))
            .map((field) => [{ field }]),
    ]),
  );
  return {
    id: 'harbor',
    catalogId: 'urn:example:harbor:catalog:public',
    title: 'Harbor',
    description: 'Example harbor catalog',
    mode: 'application',
    audience: 'public',
    identity: {
      catalogSha256: opts.catalogSha256 ?? contract.bucket_manifest.catalogSha256,
      reportSha256: 'b'.repeat(64),
      lockSha256: 'c'.repeat(64),
    },
    capabilities: {
      read: true,
      structuredRead: true,
      query: false,
      search: Boolean(opts.rowSearchUrl),
      exactResolve: Boolean(opts.exactKeyUrl),
      graph: Boolean(opts.graphIndexUrl),
    },
    definitions: Object.fromEntries(
      tables.map(({ alias, cols }) => [
        alias,
        { properties: cols.map((name) => ({ name, logicalType: 'string' })) },
      ]),
    ),
    catalog: {
      id: 'urn:example:harbor:catalog:public',
      audience: 'public',
      datasets: tables.map(({ alias }) => ({
        alias,
        id: `urn:example:harbor:dataset:${alias}`,
        ...(hiddenDatasets.has(alias) ? { disclosure: 'withheld' } : {}),
        ...(hiddenSets[alias] ? { withheldColumns: hiddenSets[alias] } : {}),
      })),
      identities: tables
        .filter(({ key }) => key.length > 0)
        .map(({ alias, key }) => ({
          dataset: alias,
          kind: 'key',
          scope: 'catalog',
          meaning: 'Primary key',
          fields: key.map((field) => ({ path: [{ field }], virtual: false, physicalType: 'text' })),
        })),
      versions: tables.map(({ alias }) => ({
        id: `urn:example:harbor:version:${alias}:1`,
        dataset: alias,
        retention: 'present',
      })),
      representations: tables.map(({ alias }) => ({
        id: `rep-${alias}`,
        version: `urn:example:harbor:version:${alias}:1`,
        availability: 'available',
      })),
      releases: [],
      extensions: { [ASSEMBLY]: { disclosedDefinitionPaths } },
    },
    rowSearchUrl: opts.rowSearchUrl ?? 'https://index.example/harbor',
    exactKeyUrl: opts.exactKeyUrl ?? 'https://index.example/harbor',
    graphIndexUrl: opts.graphIndexUrl ?? 'https://index.example/harbor',
  } as unknown as CatalogSnapshot;
}

const noFallbackSearch = {
  isConfigured: () => false,
  catalogs: async () => ({}),
  search: async () => {
    throw new Error('fallback should not be called');
  },
  facets: async () => {
    throw new Error('fallback should not be called');
  },
  record: async () => {
    throw new Error('fallback should not be called');
  },
} as unknown as SearchEnginePort;

function createV2Harness(overrides: Partial<SearchGraphWorkerEngine> = {}) {
  let manifestReads = 0;
  let lastSearchReq: Record<string, unknown> | undefined;
  const graphRequests: Record<string, unknown>[] = [];
  const manifest = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
  const engine: SearchGraphWorkerEngine = {
    capabilities: [...manifest.capabilities],
    searchV2: async (_bucket, _manifest, req) => {
      lastSearchReq = req;
      return contract.wire_examples.search_v2_response;
    },
    facets: async () => contract.wire_examples.facets_response,
    resolve: async () => contract.wire_examples.resolve_response,
    graphNeighbors: async (_bucket, _manifest, request) => {
      graphRequests.push(request);
      return contract.wire_examples.graph_neighbors_response;
    },
    graphPaths: async (_bucket, _manifest, request) => {
      graphRequests.push(request);
      const response = structuredClone(contract.wire_examples.graph_paths_response) as {
        paths: Array<{ hops: Array<{ target: Record<string, unknown> }> }>;
      };
      for (const path of response.paths) {
        for (const hop of path.hops) {
          if (hop.target.dataset === 'vessels') hop.target.visibility_rank = 0;
        }
      }
      return response;
    },
    ...overrides,
  };
  const worker = searchGraphWorker(engine);
  const bucket = {
    get: async (key: string) => {
      if (key === 'harbor/current.json') {
        manifestReads++;
        return { json: async () => manifest };
      }
      return null;
    },
  };
  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return worker.fetch(req, { ROW_SEARCH_BUCKET: bucket, MANIFEST_TTL_MS: '120000' }, {});
  };
  return {
    fetcher,
    manifest,
    graphRequests,
    worker,
    bucket,
    getManifestReads: () => manifestReads,
    getLastSearchReq: () => lastSearchReq,
  };
}

async function askGraph(
  action: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch,
  snapshot = async () => harborSnapshot(),
  catalogSha256?: string,
) {
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      env: { DDK_ROW_SEARCH_URL: 'https://index.example' },
      catalogService: { snapshot } as never,
      fetchImpl,
    }),
  );
  try {
    return await graphPost({
      request: new Request('https://viewer.example/api/graph', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(catalogSha256 ? { 'x-ddk-catalog-sha256': catalogSha256 } : {}),
        },
        body: JSON.stringify({ catalogId: 'harbor', action, ...args }),
      }),
      locals: {},
    } as never);
  } finally {
    setTestPlatformContainer(undefined);
  }
}

const safePolicy = {
  blockConduitTransit: true,
  allowConduitEndpoints: true,
  excludeSentinels: true,
};
const defaultPolicy = {
  blockConduitTransit: true,
  allowConduitEndpoints: true,
};
const vessel = { dataset: 'vessels', key: ['V-1042'] };

test('/api/graph forwards explicit policies and edge IDs unchanged on both routes', async () => {
  const h = createV2Harness();
  h.manifest.planes.graph!.fsgxHeaderBytes = 256;
  const edgeIds = ['urn:example:harbor:rel:voyages:vessels'];
  const neighbors = {
    blockConduitTransit: false,
    allowConduitEndpoints: false,
    excludeSentinels: false,
    minSentinelCode: -99,
    maxSentinelCode: -66,
    rejectPositiveSentinels: true,
    excludeConduitMask: 4,
    asOfDay: 0,
  };
  const paths = {
    requiredFlagsMask: 0,
    forbiddenFlagsMask: 255,
    neverTraverseMask: 2,
    queryStartDay: -1,
    queryEndDay: 1,
    includePossibleOverlap: false,
    useFsgxWeights: true,
  };
  const near = await askGraph(
    'neighbors',
    { node: vessel, edgeIds, fsgxPolicy: neighbors },
    h.fetcher,
  );
  const far = await askGraph('paths', { start: vessel, edgeIds: [], fsgxPolicy: paths }, h.fetcher);
  assert.equal(near.status, 200);
  assert.equal(far.status, 200);
  assert.deepEqual(
    h.graphRequests.map(({ fsgxPolicy, edgeIds }) => ({ fsgxPolicy, edgeIds })),
    [
      { fsgxPolicy: neighbors, edgeIds },
      { fsgxPolicy: paths, edgeIds: [] },
    ],
  );
});

test('/api/graph and the worker reject malformed policies before any catalog or index read', async () => {
  const h = createV2Harness();
  let snapshots = 0;
  const invalid = [
    null,
    false,
    'true',
    [],
    { blockConduitTransit: 1 },
    { excludeSentinels: 'false' },
    { allowConduitEndpoints: null },
    { ...safePolicy, blockConduitTransits: true },
    { requireConduitMask: 256 },
    { neverTraverseMask: -1 },
    { minSentinelCode: -129 },
    { maxSentinelCode: 1 },
    { minSentinelCode: -77, maxSentinelCode: -88 },
    { requiredFlagsMask: 1, requireConduitMask: 1 },
    { forbiddenFlagsMask: 0, excludeConduitMask: 0 },
    { queryStartDay: 1 },
    { queryStartDay: 2, queryEndDay: 2 },
    { asOfDay: 1, queryStartDay: 1, queryEndDay: 2 },
    { asOfDay: 1.5 },
    { useFsgxWeights: true, excludeSentinels: false },
    { rejectPositiveSentinels: false },
  ];
  for (const action of ['neighbors', 'paths'] as const) {
    const node = action === 'neighbors' ? { node: vessel } : { start: vessel };
    for (const extra of [
      ...invalid.map((fsgxPolicy) => ({ fsgxPolicy })),
      { blockConduitTransit: true },
      { fsgxPolcy: safePolicy },
      { edgeIds: [1] },
      { edgeIds: [''] },
      { edgeIds: Array(65).fill('e') },
    ]) {
      const args = { ...node, ...extra };
      const response = await askGraph(action, args, h.fetcher, async () => {
        snapshots++;
        return harborSnapshot();
      });
      assert.equal(response.status, 400, JSON.stringify(extra));
      assert.equal((await response.json()).error.code, 'invalid_search_request');
      const direct = await h.fetcher('https://index.example/harbor/graph/' + action, {
        method: 'POST',
        body: JSON.stringify(args),
      });
      assert.equal(direct.status, 400, JSON.stringify(extra));
      assert.deepEqual(await direct.json(), { problem: 'question' });
    }
  }
  const client = new GraphQueryClient({ fetchImpl: h.fetcher });
  await assert.rejects(
    client.paths(
      { catalogId: 'harbor', start: vessel, fsgxPolicy: [] as never },
      { snapshot: harborSnapshot() },
    ),
    { status: 400, code: 'invalid_search_request' },
  );
  assert.equal(snapshots, 0);
  assert.equal(h.getManifestReads(), 0);
});

test('MCP graph tools reject misplaced or invalid filters before reading a snapshot', async () => {
  const h = createV2Harness();
  h.manifest.planes.graph!.hasExtMeta = true;
  let snapshots = 0;
  const unexpected = async () => assert.fail('Unexpected catalog access');
  const deps = {
    access: { read: unexpected, query: unexpected, sql: unexpected },
    store: {
      list: unexpected,
      snapshot: async () => {
        snapshots++;
        return harborSnapshot();
      },
    },
    graphQuery: new GraphQueryClient({ fetchImpl: h.fetcher }),
  };
  for (const action of ['neighbors', 'paths'] as const) {
    const node = action === 'neighbors' ? { node: vessel } : { start: vessel };
    const call = (extra: Record<string, unknown>) =>
      handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: `catalog_graph_${action}`,
            arguments: { catalogId: 'harbor', ...node, ...extra },
          },
        },
        deps,
      );
    const misplaced = { ...vessel, blockConduitTransit: false };
    for (const extra of [
      { blockConduitTransit: false },
      { fsgxPolcy: { excludeSentinels: false } },
      { fsgxPolicy: { badField: true } },
      { fsgxPolicy: { excludeSentinels: 'false' } },
      { fsgxPolicy: { queryStartDay: 2, queryEndDay: 1 } },
      { edgeIds: [' '] },
      action === 'neighbors' ? { node: misplaced } : { start: misplaced },
      action === 'neighbors' ? { start: vessel } : { target: misplaced },
      action === 'neighbors'
        ? { node: { ...vessel, key: [''] } }
        : { target: { ...vessel, key: [2 ** 53] } },
    ]) {
      const reply = await call(extra);
      const { isError, structuredContent } = reply.result as {
        isError?: boolean;
        structuredContent: { error?: { code?: string; status?: number } };
      };
      assert.equal(isError, true);
      assert.deepEqual(
        [structuredContent.error?.code, structuredContent.error?.status],
        ['invalid_search_request', 400],
        JSON.stringify({ action, extra }),
      );
    }
    assert.equal(snapshots, 0);
    assert.equal(h.getManifestReads(), 0);
    assert.deepEqual(h.graphRequests, []);
  }
});

test('direct graph calls refuse unknown and wrong-action fields before applying defaults', async () => {
  const h = createV2Harness();
  const client = new GraphQueryClient({ fetchImpl: h.fetcher });
  const snapshot = { ...harborSnapshot(), graphIndexHasExtMeta: true };
  const rejected = { code: 'invalid_search_request', status: 400 };
  const misplaced = [{ blockConduitTransit: false }, { fsgxPolcy: safePolicy }];
  for (const extra of [...misplaced, { start: vessel }]) {
    const args = { catalogId: 'harbor', node: vessel, ...extra };
    await assert.rejects(client.neighbors(args, { snapshot }), rejected);
  }
  for (const extra of [...misplaced, { node: vessel }]) {
    const args = { catalogId: 'harbor', start: vessel, ...extra };
    await assert.rejects(client.paths(args, { snapshot }), rejected);
  }
  assert.equal(h.getManifestReads(), 0);
  assert.deepEqual(h.graphRequests, []);
});

test('only a graph with extended metadata defaults to blocking transit without explicit excludeSentinels', async () => {
  for (const [metadata, expected] of [
    [{ fsgxHeaderBytes: 256 }, defaultPolicy],
    [{ hasExtMeta: true }, defaultPolicy],
    [{ fsgxHeaderBytes: 0, hasExtMeta: false }, undefined],
    [{ fsgxHeaderBytes: '256', hasExtMeta: 'true' }, undefined],
    [{}, undefined],
  ] as const) {
    const h = createV2Harness();
    Object.assign(h.manifest.planes.graph!, metadata);
    for (const action of ['neighbors', 'paths'] as const) {
      const args = action === 'neighbors' ? { node: vessel } : { start: vessel };
      assert.equal((await askGraph(action, args, h.fetcher)).status, 200);
    }
    assert.deepEqual(
      h.graphRequests.map((request) => request.fsgxPolicy),
      [expected, expected],
    );
    if (expected) {
      for (const request of h.graphRequests) {
        assert.equal('excludeSentinels' in (request.fsgxPolicy as object), false);
      }
    }
    assert.equal(h.getManifestReads(), 1);
  }
});

test('explicit excludeSentinels: true is still forwarded verbatim on extended-metadata graphs', async () => {
  const h = createV2Harness();
  h.manifest.planes.graph!.fsgxHeaderBytes = 256;
  const res = await askGraph(
    'neighbors',
    { node: vessel, fsgxPolicy: { excludeSentinels: true } },
    h.fetcher,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(h.graphRequests[0]?.fsgxPolicy, { excludeSentinels: true });
});

test('federation and catalog graph offers reject malformed or contradictory metadata', () => {
  const readBoth = (metadata: Record<string, unknown>) => {
    const graphIndex = { ...contract.federation_offers.graphIndex[0], ...metadata };
    const catalog = { extensions: { [CATALOG_INDEX_OFFERS_EXT]: { graphIndex } } };
    return [
      readOffers({ graphIndex: [graphIndex] }).graphIndex[0],
      readCatalogIndexOffers(catalog, 'harbor').graphIndex,
    ];
  };
  for (const metadata of [
    { hasExtMeta: 'true' },
    { hasExtMeta: 1 },
    { hasExtMeta: null },
    { hasExtMeta: false, fsgxHeaderBytes: 256 },
    { hasExtMeta: true, fsgxHeaderBytes: 0 },
    ...[null, true, '256', 0, -5, 1.5, 2 ** 53].map((fsgxHeaderBytes) => ({ fsgxHeaderBytes })),
  ]) {
    assert.deepEqual(readBoth(metadata), [undefined, undefined], JSON.stringify(metadata));
  }
  for (const metadata of [
    { hasExtMeta: true },
    { fsgxHeaderBytes: 256 },
    { hasExtMeta: true, fsgxHeaderBytes: 256 },
  ]) {
    for (const offer of readBoth(metadata)) assert.equal(offer?.hasExtMeta, true);
  }
  for (const offer of readBoth({ hasExtMeta: false })) {
    assert.ok(offer);
    assert.notEqual(offer.hasExtMeta, true);
  }
});

test('a catalog graph offer only sets defaults for its own endpoint', async () => {
  const h = createV2Harness();
  const graphIndex = { ...contract.federation_offers.graphIndex[0], fsgxHeaderBytes: 512 };
  const snap = harborSnapshot();
  snap.catalog.extensions = {
    ...snap.catalog.extensions,
    [CATALOG_INDEX_OFFERS_EXT]: { graphIndex },
  };
  const client = new GraphQueryClient({ fetchImpl: h.fetcher });
  const args = { catalogId: 'harbor', start: vessel };
  await client.paths(args, { snapshot: snap });
  await client.paths({ ...args, fsgxPolicy: { blockConduitTransit: false } }, { snapshot: snap });
  await client.paths(args, {
    snapshot: { ...snap, graphIndexUrl: 'https://other.example/harbor' },
  });
  assert.deepEqual(
    h.graphRequests.map((request) => request.fsgxPolicy),
    [defaultPolicy, { blockConduitTransit: false }, undefined],
  );
});

test('/api/graph keeps assumed-open state, hub classes and skip counts only on disclosed hops', async () => {
  const state = {
    current: false,
    assumedOpen: true,
    asserted: false,
    conflict: true,
    quarantined: false,
  };
  const hop = {
    ...contract.wire_examples.graph_neighbors_response.neighbors[0],
    edgeState: state,
    hubClass: 'conduit',
    target: {
      dataset: 'berths',
      key: ['OSL', 14],
      external: false,
      hubClass: 2,
      privateNote: 'hidden',
    },
  };
  const catalog = contract.bucket_manifest.catalog;
  const h = createV2Harness({
    graphNeighbors: async () => ({ catalog, neighbors: [hop], conduitSkips: 0 }),
    graphPaths: async () => ({
      catalog,
      paths: [{ hops: [hop] }],
      telemetry: { skippedConduits: 12, privateNote: 'hidden' },
      rangeGets: { fsgx: 2, total: 4 },
    }),
  });
  const near = await askGraph('neighbors', { node: vessel }, h.fetcher);
  const far = await askGraph('paths', { start: vessel }, h.fetcher);
  assert.equal(near.status, 200);
  assert.equal(far.status, 200);
  const neighbors = await near.json();
  const paths = await far.json();
  for (const result of [neighbors.neighbors[0], paths.paths[0].hops[0]]) {
    assert.deepEqual(result.edgeState, state);
    assert.equal(result.hubClass, 'conduit');
    assert.equal(result.target.hubClass, 2);
    assert.equal(result.target.privateNote, undefined);
  }
  assert.equal(neighbors.conduitSkips, 0);
  assert.deepEqual(paths.telemetry, { skippedConduits: 12 });
  assert.deepEqual(paths.rangeGets, { fsgx: 2, total: 4 });
  const hidden = await askGraph('paths', { start: vessel }, h.fetcher, async () =>
    harborSnapshot({ withholdDatasets: ['berths'] }),
  );
  const filtered = await hidden.json();
  assert.deepEqual(filtered.paths, []);
  assert.equal(filtered.filteredWithheld, 1);
  assert.doesNotMatch(JSON.stringify(filtered), /assumedOpen|hubClass|privateNote/);
});

test('searchGraphWorker serves all 7 normative routes with no-store, <=30s TTL, and SHA pin checks', async () => {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const h = createV2Harness();
    const capsRes = await h.fetcher('https://index.example/harbor/capabilities');
    assert.equal(capsRes.status, 200);
    assert.equal(capsRes.headers.get('cache-control'), 'no-store');
    const caps = (await capsRes.json()) as Record<string, unknown>;
    assert.equal(caps.schema_version, 'ddk-search-graph-v2');
    assert.deepEqual(caps.capabilities, contract.wire_examples.capabilities_response.capabilities);
    assert.equal(h.getManifestReads(), 1);

    // Within 30s TTL, cached manifest is reused even though MANIFEST_TTL_MS asked for 120s.
    now += 29_000;
    const s2 = await h.fetcher('https://index.example/harbor/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ddk-catalog-sha256': contract.bucket_manifest.catalogSha256,
      },
      body: JSON.stringify(contract.wire_examples.search_v2_request),
    });
    assert.equal(s2.status, 200);
    assert.equal(s2.headers.get('cache-control'), 'no-store');
    assert.equal(h.getManifestReads(), 1);

    // Past 30s cap, manifest MUST revalidate even with MANIFEST_TTL_MS=120000.
    now += 2_000;
    const facetsRes = await h.fetcher('https://index.example/harbor/facets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(contract.wire_examples.facets_request),
    });
    assert.equal(facetsRes.status, 200);
    assert.equal(facetsRes.headers.get('cache-control'), 'no-store');
    assert.equal(h.getManifestReads(), 2);

    const resolveRes = await h.fetcher('https://index.example/harbor/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(contract.wire_examples.resolve_composite_request),
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.headers.get('cache-control'), 'no-store');

    const nbrRes = await h.fetcher('https://index.example/harbor/graph/neighbors', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(contract.wire_examples.graph_neighbors_request),
    });
    assert.equal(nbrRes.status, 200);

    const pathsRes = await h.fetcher('https://index.example/harbor/graph/paths', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(contract.wire_examples.graph_paths_request),
    });
    assert.equal(pathsRes.status, 200);

    // SHA-256 mismatch refuses stale serving.
    const badPin = await h.fetcher('https://index.example/harbor/capabilities', {
      headers: { 'x-ddk-catalog-sha256': 'f'.repeat(64) },
    });
    assert.equal(badPin.status, 409);
    assert.equal(badPin.headers.get('cache-control'), 'no-store');

    // v1 compat route with object engine lacking `search` returns 501 unsupported.
    const v1Unsupported = await h.fetcher('https://index.example/harbor', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'icebreaker', matching: 'all', limit: 10, page: 1 }),
    });
    assert.equal(v1Unsupported.status, 501);
    assert.deepEqual(await v1Unsupported.json(), { problem: 'unsupported' });

    // Legacy bare function engine stays compatible on rowSearchWorker.
    const legacyWorker = rowSearchWorker(async () => [
      JSON.stringify([['V-1'], 'Aurora', 'Polar vessel', '', '']),
    ]);
    const legacyBucket = {
      get: async () => ({
        json: async () => ({
          schema_version: 'ddk-row-search-v1',
          catalog: 'urn:example:harbor:catalog:public',
          tables: [
            {
              dataset: 'vessels',
              datasetId: 'urn:example:harbor:dataset:vessels',
              versionId: 'v1',
              key: ['vessel_id'],
              title: 'name',
              text: ['summary'],
              index: 'idx',
              rows: 1,
              long: 0,
            },
          ],
        }),
      }),
    };
    const legacyRes = await legacyWorker.fetch(
      new Request('https://index.example/harbor', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'aurora', matching: 'all', limit: 10, page: 1 }),
      }),
      { ROW_SEARCH_BUCKET: legacyBucket },
      {},
    );
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.headers.get('cache-control'), 'no-store');
    assert.equal(((await legacyRes.json()) as { rows: unknown[] }).rows.length, 1);
    assert.ok(LIMITS.manifestRevalidationTtlMs <= 30_000);
  } finally {
    Date.now = realNow;
  }
});

test('RowSearch negotiates v2 capabilities, translates fields, and enforces metadata disclosure', async () => {
  const h = createV2Harness();
  const client = new RowSearch(noFallbackSearch, undefined, h.fetcher);
  const snap = harborSnapshot();
  const out = (await client.search(
    {
      query: 'icebreaker hull',
      searchMode: 'interpreted',
      hybrid: { model: '@example/embedder-mrl', exact: false },
      dataset: 'vessels',
      filters: { vessel_class: ['icebreaker'] },
      date_from: '2020-01-01',
      date_to: '2026-12-31',
      date_field: 'commissioned_on',
      after: 'v2:prev',
      limit: 20,
      page: 1,
    },
    { snapshot: snap },
  )) as {
    results: Array<{
      metadata?: Record<string, unknown>;
      facets?: Record<string, unknown>;
      score?: number;
    }>;
    nextCursor?: string;
  };
  assert.equal(h.getLastSearchReq()?.mode, 'hybrid');
  assert.equal(h.getLastSearchReq()?.cursor, 'v2:prev');
  assert.deepEqual(h.getLastSearchReq()?.dateRange, {
    from: '2020-01-01',
    to: '2026-12-31',
    field: 'commissioned_on',
  });
  assert.equal(out.nextCursor, 'v2:11111111:offset:20');
  assert.equal(out.results[0]?.score, 0.9125);
  assert.deepEqual(out.results[0]?.metadata, {
    visibility_rank: 0,
    attribution_group: 'open-public',
  });

  // Literal and identifier modes translate to sparse rather than hybrid.
  for (const searchMode of ['literal', 'identifier'] as const) {
    await client.search(
      { query: 'icebreaker', searchMode, hybrid: { model: '@example/embedder-mrl', exact: false } },
      { snapshot: snap },
    );
    assert.equal(h.getLastSearchReq()?.mode, 'sparse');
  }

  // Facets endpoint works on v2 and strips withheld columns.
  const facets = (await client.facets(
    { dataset: 'vessels', query: 'icebreaker', filters: { flag_code: ['NO'] }, limit: 10 },
    { snapshot: snap },
  )) as { totalMatching: number; facets: Record<string, unknown> };
  assert.equal(facets.totalMatching, 42);
  assert.ok('vessel_class' in facets.facets);

  // When table omits metadataFields, withheld per-row metadata keys are stripped fail-closed.
  const withheldSnap = harborSnapshot({ withhold: { vessels: ['attribution_group'] } });
  const strippedOut = (await client.search(
    { query: 'icebreaker' },
    { snapshot: withheldSnap },
  )) as {
    results: Array<{ metadata?: Record<string, unknown> }>;
  };
  assert.equal(strippedOut.results.length, 1);
  assert.deepEqual(strippedOut.results[0]?.metadata, { visibility_rank: 0 });

  // When table declares metadataFields and one is withheld, the whole table is hidden fail-closed.
  const declaredMeta = structuredClone(contract.wire_examples.search_v2_response) as {
    tables: Array<Record<string, unknown>>;
  };
  declaredMeta.tables[0]!.metadataFields = ['visibility_rank', 'attribution_group'];
  const hMeta = createV2Harness({ searchV2: async () => declaredMeta });
  const metaClient = new RowSearch(noFallbackSearch, undefined, hMeta.fetcher);
  const hiddenOut = (await metaClient.search(
    { query: 'icebreaker' },
    { snapshot: withheldSnap },
  )) as {
    results: unknown[];
    skippedCatalogs?: Array<{ reason: string }>;
  };
  assert.equal(hiddenOut.results.length, 0);
  assert.deepEqual(hiddenOut.skippedCatalogs, [
    { catalogId: 'harbor', reason: 'vessels:hidden_columns' },
  ]);

  // All 5 error envelopes map to exact status & snake_case codes.
  for (const env of contract.wire_examples.error_envelopes as Array<{
    problem: string;
    code: string;
    status: number;
  }>) {
    const errClient = new RowSearch(noFallbackSearch, undefined, (async () =>
      Response.json({ problem: env.problem }, { status: env.status })) as unknown as typeof fetch);
    await assert.rejects(
      errClient.search({ query: 'icebreaker' }, { snapshot: snap }),
      (error: unknown) => {
        const e = error as { code?: string; status?: number };
        assert.equal(e.code, env.code);
        assert.equal(e.status, env.status);
        return true;
      },
    );
  }
});

test('ExactResolveClient handles keyless primaryKey: null, retired redirects, and disclosure stripping', async () => {
  const h = createV2Harness();
  const closedFetch = (async () => assert.fail('service binding must win')) as typeof fetch;
  const client = new ExactResolveClient({
    service: { fetch: h.fetcher as never },
    fetchImpl: closedFetch,
  });

  const resolved = (await client.resolve(
    { catalogId: 'harbor', ...contract.wire_examples.resolve_composite_request },
    { snapshot: harborSnapshot() },
  )) as {
    matches: Array<{
      primaryKey: unknown;
      recordStatus?: string;
      successorKey?: unknown;
      payload?: Record<string, unknown>;
    }>;
  };
  assert.equal(resolved.matches.length, 1);
  assert.equal(resolved.matches[0]?.primaryKey, null);
  assert.equal(resolved.matches[0]?.recordStatus, 'retired');
  assert.deepEqual(resolved.matches[0]?.successorKey, ['V-1042']);
  assert.equal(resolved.matches[0]?.payload?.vessel_id, 'V-1042');

  // Withheld status/successor/payload columns are stripped fail-closed.
  const stripped = (await client.resolve(
    { catalogId: 'harbor', ...contract.wire_examples.resolve_composite_request },
    { snapshot: harborSnapshot({ withhold: { 'vessel-codes': ['status', 'successor_id'] } }) },
  )) as { matches: Array<Record<string, unknown>> };
  assert.equal(stripped.matches.length, 1);
  assert.equal(stripped.matches[0]?.recordStatus, undefined);
  assert.equal(stripped.matches[0]?.successorKey, undefined);
  assert.equal((stripped.matches[0]?.payload as Record<string, unknown>)?.status, undefined);
});

test('GraphQueryClient preserves external stubs, drops withheld local targets, and bounds maxHops <= 6', async () => {
  const h = createV2Harness();
  const client = new GraphQueryClient({ fetchImpl: h.fetcher });

  const nbr = (await client.neighbors(
    { catalogId: 'harbor', ...contract.wire_examples.graph_neighbors_request },
    { snapshot: harborSnapshot() },
  )) as { neighbors: Array<{ target: { external: boolean; externalCatalog?: string } }> };
  assert.equal(nbr.neighbors.length, 2);
  assert.equal(nbr.neighbors[1]?.target.external, true);
  assert.equal(nbr.neighbors[1]?.target.externalCatalog, 'maritime-registry');

  // Withholding local `berths` drops the local neighbor while keeping the external stub.
  const filteredNbr = (await client.neighbors(
    { catalogId: 'harbor', ...contract.wire_examples.graph_neighbors_request },
    { snapshot: harborSnapshot({ withholdDatasets: ['berths'] }) },
  )) as { neighbors: Array<{ target: { external: boolean } }>; filteredWithheld?: number };
  assert.equal(filteredNbr.neighbors.length, 1);
  assert.equal(filteredNbr.neighbors[0]?.target.external, true);
  assert.equal(filteredNbr.filteredWithheld, 1);

  const paths = (await client.paths(
    { catalogId: 'harbor', ...contract.wire_examples.graph_paths_request },
    { snapshot: harborSnapshot() },
  )) as { paths: Array<{ hops: unknown[] }> };
  assert.equal(paths.paths.length, 1);
  assert.equal(paths.paths[0]?.hops.length, 2);

  // Path hopping through a withheld local intermediate dataset is dropped completely.
  const hiddenPath = (await client.paths(
    { catalogId: 'harbor', ...contract.wire_examples.graph_paths_request },
    { snapshot: harborSnapshot({ withholdDatasets: ['vessels'] }) },
  )) as { paths: unknown[]; filteredWithheld?: number };
  assert.equal(hiddenPath.paths.length, 0);
  assert.equal(hiddenPath.filteredWithheld, 1);

  // An answer that was cut off says so in words. A whole one has no such note.
  assert.ok(!('note' in paths) && !('note' in filteredNbr));
  const cutOff = structuredClone(contract.wire_examples.graph_paths_response) as {
    unread: boolean;
    paths: Array<{ hops: Array<{ target: Record<string, unknown> }> }>;
  };
  cutOff.unread = true;
  for (const path of cutOff.paths) {
    for (const hop of path.hops) {
      if (hop.target.dataset === 'vessels') hop.target.visibility_rank = 0;
    }
  }
  for (const [answer, words] of [
    [
      { ...cutOff, paths: [] },
      /stopped early.*one may exist, so never say that these rows are not connected/,
    ],
    [cutOff, /stopped early.*Other paths may exist/],
  ] as const) {
    const stopped = new GraphQueryClient({
      fetchImpl: createV2Harness({
        graphPaths: async () => answer,
        graphNeighbors: async () => ({
          ...contract.wire_examples.graph_neighbors_response,
          unread: true,
        }),
      }).fetcher,
    });
    const said = await stopped.paths(
      { catalogId: 'harbor', ...contract.wire_examples.graph_paths_request },
      { snapshot: harborSnapshot() },
    );
    assert.match(String(said.note), words);
    const near = await stopped.neighbors(
      { catalogId: 'harbor', ...contract.wire_examples.graph_neighbors_request },
      { snapshot: harborSnapshot() },
    );
    assert.match(String(near.note), /more may exist/);
  }

  // maxHops 3..6 are accepted; maxHops > 6 and < 1 are rejected.
  for (const validHops of [3, 4, 5, 6]) {
    const okHops = (await client.paths(
      { catalogId: 'harbor', ...contract.wire_examples.graph_paths_request, maxHops: validHops },
      { snapshot: harborSnapshot() },
    )) as { paths: Array<{ hops: unknown[] }> };
    assert.equal(okHops.paths.length, 1);
  }
  for (const badHops of [0, -1, 7]) {
    await assert.rejects(
      client.paths(
        { catalogId: 'harbor', ...contract.wire_examples.graph_paths_request, maxHops: badHops },
        { snapshot: harborSnapshot() },
      ),
      { code: 'invalid_search_request' },
    );
  }

  // minHops reaches the engine. A bad one is refused here, and by the search server on its own.
  let seenMinHops: unknown;
  const hMin = createV2Harness({
    graphPaths: async (_b, _m, req) => {
      seenMinHops = req.minHops;
      return contract.wire_examples.graph_paths_response;
    },
  });
  const minClient = new GraphQueryClient({ fetchImpl: hMin.fetcher });
  const start = { dataset: 'berths', key: ['OSL', 14] };
  const target = { dataset: 'vessels', key: ['V-1042'] };
  await minClient.paths({ catalogId: 'harbor', start, minHops: 2 }, { snapshot: harborSnapshot() });
  assert.equal(seenMinHops, 2);
  await minClient.paths({ catalogId: 'harbor', start }, { snapshot: harborSnapshot() });
  assert.equal(seenMinHops, undefined);
  const unseen = Symbol('unseen');
  seenMinHops = unseen;
  for (const bad of [
    { minHops: 0 },
    { minHops: 3 },
    { minHops: 1.5 },
    { minHops: 2, maxHops: 1 },
    { minHops: 2, target },
  ]) {
    await assert.rejects(
      minClient.paths({ catalogId: 'harbor', start, ...bad }, { snapshot: harborSnapshot() }),
      { code: 'invalid_search_request', message: /minHops/ },
    );
    const answer = await hMin.fetcher('https://rows.example/harbor/graph/paths', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ start, ...bad }),
    });
    assert.equal(answer.status, 400, JSON.stringify(bad));
  }
  assert.equal(seenMinHops, unseen);

  // target validation, default maxHops=6 with target, targetDataset mismatch, and withheld target refusal.
  let seenPathsReq: Record<string, unknown> | undefined;
  const hTargetEcho = createV2Harness({
    graphPaths: async (_b, _m, req) => {
      seenPathsReq = req;
      return contract.wire_examples.graph_paths_response;
    },
  });
  const targetClient = new GraphQueryClient({ fetchImpl: hTargetEcho.fetcher });
  const targetRes = (await targetClient.paths(
    {
      catalogId: 'harbor',
      start: { dataset: 'berths', key: ['OSL', 14] },
      target: { dataset: 'urn:example:harbor:dataset:vessels', key: ['V-1042'] },
    },
    { snapshot: harborSnapshot() },
  )) as { target?: { dataset: string; key: unknown[] } };
  assert.deepEqual(seenPathsReq?.target, { dataset: 'vessels', key: ['V-1042'] });
  assert.equal(seenPathsReq?.maxHops, 6);
  assert.deepEqual(targetRes.target, { dataset: 'vessels', key: ['V-1042'] });

  await assert.rejects(
    targetClient.paths(
      {
        catalogId: 'harbor',
        start: { dataset: 'berths', key: ['OSL', 14] },
        target: { dataset: 'vessels', key: ['V-1042'] },
        targetDataset: 'berths',
      },
      { snapshot: harborSnapshot() },
    ),
    { code: 'invalid_search_request' },
  );
  await assert.rejects(
    targetClient.paths(
      {
        catalogId: 'harbor',
        start: { dataset: 'berths', key: ['OSL', 14] },
        target: { dataset: 'vessels', key: ['V-1042'] },
      },
      { snapshot: harborSnapshot({ withholdDatasets: ['vessels'] }) },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // 403 disclosure_refused from Worker is preserved (never downgraded to 501).
  const hRefused = createV2Harness({
    graphPaths: async () => {
      throw Object.assign(new Error('Refusing enclave_private FSGX0001 sidecar'), {
        status: 403,
        code: 'disclosure_refused',
        problem: 'unsupported',
      });
    },
  });
  const refusedWorkerRes = await hRefused.fetcher('https://index.example/harbor/graph/paths', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(contract.wire_examples.graph_paths_request),
  });
  assert.equal(refusedWorkerRes.status, 403);
  await assert.rejects(
    new GraphQueryClient({ fetchImpl: hRefused.fetcher }).paths(
      { catalogId: 'harbor', ...contract.wire_examples.graph_paths_request },
      { snapshot: harborSnapshot() },
    ),
    { code: 'disclosure_refused', status: 403 },
  );
});

test('readOffers validates v2 offers and keeps browserGraph strictly HTTPS-only', () => {
  const offers = readOffers(contract.federation_offers);
  assert.equal(offers.rowSearch[0]?.schemaVersion, 'ddk-search-graph-v2');
  assert.deepEqual(offers.rowSearch[0]?.tables?.[0]?.metadataFields, [
    'visibility_rank',
    'attribution_group',
  ]);
  assert.equal(offers.exactKeyIndex[0]?.tables[0]?.hashShardCount, 16);
  assert.equal(offers.graphIndex[0]?.schemaVersion, 'ddk-graph-index-v1');
  assert.equal(offers.browserGraph.length, 1);

  // Plain http localhost is rejected for browserGraph (HTTPS-only).
  const bad = readOffers({
    browserGraph: [
      { ...contract.federation_offers.browserGraph[0], url: 'http://localhost:8787/g.json' },
    ],
  });
  assert.equal(bad.browserGraph.length, 0);
});

test('/api/resolve, /api/graph, MCP discovery fix, and node-local container parity (C25)', async () => {
  const h = createV2Harness();
  const snap = harborSnapshot();
  const service = {
    list: async () => ({ catalogs: [{ id: 'harbor', title: 'Harbor' }], unavailable: [] }),
    snapshot: async () => snap,
    hasRowSearch: () => true,
    hasExactKeyIndex: () => true,
    hasGraphIndex: () => true,
  };
  const cfContainer = createPlatformContainer({
    provider: 'cloudflare',
    env: { DDK_ROW_SEARCH_URL: 'https://index.example' },
    catalogService: service as never,
    fetchImpl: h.fetcher,
  });
  const nodeContainer = createPlatformContainer({
    provider: 'node-local',
    env: { DDK_ROW_SEARCH_URL: 'https://index.example' },
    catalogService: service as never,
    fetchImpl: h.fetcher,
  });
  assert.ok(nodeContainer.rowSearch);
  assert.ok(nodeContainer.exactResolve);
  assert.ok(nodeContainer.graphQuery);

  // Zero-fetch discovery accurately advertises search/resolve/graph on ROW_SEARCH binding and registrations.
  assert.equal(
    await resolveSearchConfigured({
      runtime: { env: { ROW_SEARCH: { fetch: h.fetcher as never } } },
    }),
    true,
  );
  assert.equal(
    await resolveSearchConfigured({
      runtime: {
        env: {
          DDK_CATALOG_REGISTRATIONS: JSON.stringify([
            {
              id: 'harbor',
              prefix: 'harbor',
              lockSha256: 'a'.repeat(64),
              rowSearchUrl: 'https://index.example/harbor',
            },
          ]),
        },
      },
    }),
    true,
  );
  assert.equal(
    await resolveExactResolveConfigured({
      runtime: { env: { DDK_ROW_SEARCH_URL: 'https://index.example' } },
    }),
    true,
  );
  assert.equal(
    await resolveGraphConfigured({
      runtime: { env: { ROW_SEARCH: { fetch: h.fetcher as never } } },
    }),
    true,
  );

  setTestPlatformContainer(cfContainer);
  try {
    const rRes = await resolvePost({
      request: new Request('https://viewer.example/api/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'harbor',
          ...contract.wire_examples.resolve_composite_request,
        }),
      }),
      locals: {},
    } as never);
    assert.equal(rRes.status, 200);
    assert.equal(((await rRes.json()) as { matches: unknown[] }).matches.length, 1);

    const gRes = await graphPost({
      request: new Request('https://viewer.example/api/graph', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'harbor',
          action: 'paths',
          ...contract.wire_examples.graph_paths_request,
        }),
      }),
      locals: {},
    } as never);
    assert.equal(gRes.status, 200);
    assert.equal(((await gRes.json()) as { paths: unknown[] }).paths.length, 1);

    const getDiscovery = (await (
      await mcpGet({ request: new Request('https://viewer.example/api/mcp'), locals: {} } as never)
    ).json()) as { tools: Array<{ name: string }> };
    const getNames = getDiscovery.tools.map((t) => t.name).sort();

    const postList = (await (
      await mcpPost({
        request: new Request('https://viewer.example/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
        locals: {},
      } as never)
    ).json()) as { result: { tools: Array<{ name: string }> } };
    const postNames = postList.result.tools.map((t) => t.name).sort();

    assert.deepEqual(getNames, postNames);
    assert.ok(getNames.includes('catalog_search'));
    assert.ok(getNames.includes('catalog_resolve_key'));
    assert.ok(getNames.includes('catalog_graph_neighbors'));
    assert.ok(getNames.includes('catalog_graph_paths'));

    const callResolve = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'catalog_resolve_key',
          arguments: {
            catalogId: 'harbor',
            ...contract.wire_examples.resolve_composite_request,
          },
        },
      },
      {
        access: cfContainer.catalogService as never,
        store: cfContainer.catalogService,
        searchEngine: cfContainer.searchEngine,
        exactResolve: cfContainer.exactResolve,
        graphQuery: cfContainer.graphQuery,
      },
    )) as { result?: { structuredContent?: { matches?: unknown[] } } };
    assert.equal(callResolve.result?.structuredContent?.matches?.length, 1);

    const callNbr = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'catalog_graph_neighbors',
          arguments: {
            catalogId: 'harbor',
            ...contract.wire_examples.graph_neighbors_request,
            fsgxPolicy: { requireConduitMask: 1 },
          },
        },
      },
      {
        access: cfContainer.catalogService as never,
        store: cfContainer.catalogService,
        searchEngine: cfContainer.searchEngine,
        exactResolve: cfContainer.exactResolve,
        graphQuery: cfContainer.graphQuery,
      },
    )) as { result?: { structuredContent?: { neighbors?: unknown[] } } };
    assert.equal(callNbr.result?.structuredContent?.neighbors?.length, 2);
    assert.deepEqual(h.graphRequests.at(-1)?.fsgxPolicy, { requireConduitMask: 1 });

    const callPaths = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'catalog_graph_paths',
          arguments: {
            catalogId: 'harbor',
            ...contract.wire_examples.graph_paths_request,
            fsgxPolicy: safePolicy,
          },
        },
      },
      {
        access: cfContainer.catalogService as never,
        store: cfContainer.catalogService,
        searchEngine: cfContainer.searchEngine,
        exactResolve: cfContainer.exactResolve,
        graphQuery: cfContainer.graphQuery,
      },
    )) as { result?: { structuredContent?: { paths?: unknown[] } } };
    assert.equal(callPaths.result?.structuredContent?.paths?.length, 1);
    assert.deepEqual(h.graphRequests.at(-1)?.fsgxPolicy, safePolicy);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('P0-1 ExactResolveClient fails closed on withheld indexName, missing lookup metadata, and safeTables', async () => {
  const withPaddedIndex = structuredClone(contract.wire_examples.resolve_response);
  const h = createV2Harness({ resolve: async () => withPaddedIndex });
  const client = new ExactResolveClient({ fetchImpl: h.fetcher });

  // Whitespace-padded indexName resolving to a lookup index with withheld column `external_code` hides the table.
  const hiddenSnap = harborSnapshot({ withhold: { 'vessel-codes': ['external_code'] } });
  const resPadded = (await client.resolve(
    {
      catalogId: 'harbor',
      dataset: 'vessel-codes',
      indexName: '  by_scheme_and_code  ',
      key: ['IMO', 'IMO-9876543'],
      keyEncoding: 'colon',
    },
    { snapshot: hiddenSnap },
  )) as { tables: unknown[]; matches: unknown[]; skippedTables?: Array<{ reason: string }> };
  assert.equal(resPadded.matches.length, 0);
  assert.equal(resPadded.tables.length, 0);
  assert.deepEqual(resPadded.skippedTables, [
    { dataset: 'vessel-codes', reason: 'hidden_columns' },
  ]);

  // Missing activeLookup metadata fails closed on public snapshots.
  const hMissingIdx = createV2Harness({
    resolve: async () => ({
      ...structuredClone(contract.wire_examples.resolve_response),
      tables: [{ ...withPaddedIndex.tables[0], lookupIndexes: [] }],
    }),
  });
  const resMissing = (await new ExactResolveClient({ fetchImpl: hMissingIdx.fetcher }).resolve(
    {
      catalogId: 'harbor',
      dataset: 'vessel-codes',
      indexName: 'by_external_code',
      key: 'IMO-9876543',
    },
    { snapshot: harborSnapshot() },
  )) as { matches: unknown[] };
  assert.equal(resMissing.matches.length, 0);

  // Undisclosed statusField/successorField omitted from worker table strips recordStatus/successorKey & filters safeTables.
  const hNoStatusMeta = createV2Harness({
    resolve: async () => ({
      ...structuredClone(contract.wire_examples.resolve_response),
      tables: [
        {
          ...withPaddedIndex.tables[0],
          statusField: undefined,
          successorField: undefined,
        },
      ],
    }),
  });
  const resStripped = (await new ExactResolveClient({ fetchImpl: hNoStatusMeta.fetcher }).resolve(
    {
      catalogId: 'harbor',
      dataset: 'vessel-codes',
      indexName: 'by_external_code',
      key: 'IMO-9876543',
    },
    { snapshot: harborSnapshot() },
  )) as { matches: Array<Record<string, unknown>> };
  assert.equal(resStripped.matches[0]?.recordStatus, undefined);
  assert.equal(resStripped.matches[0]?.successorKey, undefined);

  // Withheld columns are removed from safeTables.lookupIndexes / statusField / successorField.
  const resSafeTables = (await client.resolve(
    {
      catalogId: 'harbor',
      dataset: 'vessel-codes',
      fields: ['vessel_id'],
      key: 'V-1042',
    },
    {
      snapshot: harborSnapshot({
        withhold: { 'vessel-codes': ['scheme', 'status', 'successor_id'] },
      }),
    },
  )) as {
    tables: Array<{
      lookupIndexes: Array<{ name: string }>;
      statusField?: string;
      successorField?: string;
    }>;
  };
  assert.equal(resSafeTables.tables.length, 1);
  assert.deepEqual(
    resSafeTables.tables[0]?.lookupIndexes.map((idx) => idx.name),
    ['by_external_code'],
  );
  assert.equal(resSafeTables.tables[0]?.statusField, undefined);
  assert.equal(resSafeTables.tables[0]?.successorField, undefined);

  // Empty fields[] rejected even when indexName is supplied.
  await assert.rejects(
    client.resolve(
      {
        catalogId: 'harbor',
        dataset: 'vessel-codes',
        indexName: 'by_external_code',
        fields: [],
        key: 'IMO-9876543',
      },
      { snapshot: harborSnapshot() },
    ),
    { code: 'invalid_search_request' },
  );
});

test('P0-2/P1-2/P1-5 RowSearch rejects withheld filters/date_field, unsupported params, bad types, and multi-catalog after', async () => {
  const h = createV2Harness();
  const client = new RowSearch(noFallbackSearch, undefined, h.fetcher);

  // Withheld filter column on target dataset refuses before network call.
  await assert.rejects(
    client.search(
      { query: 'icebreaker', dataset: 'vessels', filters: { flag_code: ['NO'] } },
      { snapshot: harborSnapshot({ withhold: { vessels: ['flag_code'] } }) },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // Withheld date_field across all datasets refuses with 403.
  await assert.rejects(
    client.search(
      { query: 'icebreaker', date_field: 'commissioned_on', date_from: '2020-01-01' },
      { snapshot: harborSnapshot({ withhold: { vessels: ['commissioned_on'] } }) },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // Non-string query returns 400 (never TypeError).
  await assert.rejects(
    client.search({ query: 123 as unknown as string }, { snapshot: harborSnapshot() }),
    { code: 'invalid_search_request', status: 400 },
  );

  // Multi-catalog cursor (`after`) rejected cleanly.
  await assert.rejects(
    client.searchAll(
      { query: 'icebreaker', after: 'v2:abc', catalogIds: ['harbor', 'harbor-2'] },
      { snapshots: [harborSnapshot(), { ...harborSnapshot(), id: 'harbor-2' }] },
    ),
    { code: 'invalid_search_request', status: 400 },
  );

  // Facets rejects unsupported parameters and mismatched raw.dataset.
  await assert.rejects(
    client.facets(
      { dataset: 'vessels', query: 'icebreaker', date_from: '2020-01-01' },
      { snapshot: harborSnapshot() },
    ),
    { code: 'invalid_search_request', status: 400 },
  );
  const hBadDs = createV2Harness({
    facets: async () => ({ ...contract.wire_examples.facets_response, dataset: 'other' }),
  });
  await assert.rejects(
    new RowSearch(noFallbackSearch, undefined, hBadDs.fetcher).facets(
      { dataset: 'vessels', query: 'icebreaker' },
      { snapshot: harborSnapshot() },
    ),
    { code: 'search_unavailable', status: 503 },
  );

  // Missing capabilities refuse dates/hybrid/cursors.
  const hSparseOnly = createV2Harness({ capabilities: ['sparse'] });
  const sparseClient = new RowSearch(noFallbackSearch, undefined, hSparseOnly.fetcher);
  // A date refusal has its own code: the ordinary search may be able to filter by date.
  await assert.rejects(
    sparseClient.search(
      { query: 'icebreaker', date_from: '2020-01-01' },
      { snapshot: harborSnapshot() },
    ),
    { code: 'search_not_supported', status: 501 },
  );
  for (const extra of [
    { hybrid: { model: '@example/embedder-mrl', exact: false } },
    { after: 'v2:abc' },
  ]) {
    await assert.rejects(
      sparseClient.search({ query: 'icebreaker', ...extra }, { snapshot: harborSnapshot() }),
      { code: 'invalid_search_request', status: 400 },
    );
  }

  // negotiateCapabilities cancels body on 404 fallback.
  let cancelled = false;
  const body404 = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const cancelClient = new RowSearch(noFallbackSearch, undefined, (async (url) => {
    if (String(url).endsWith('/capabilities')) return new Response(body404, { status: 404 });
    return Response.json({
      catalog: 'urn:example:harbor:catalog:public',
      tables: [],
      rows: [],
      more: false,
      unread: false,
    });
  }) as typeof fetch);
  await cancelClient.search({ query: 'icebreaker' }, { snapshot: harborSnapshot() });
  assert.equal(cancelled, true);

  // TimeoutError maps to 504 search_interrupted.
  const timeoutClient = new RowSearch(noFallbackSearch, undefined, (async () => {
    const err = new Error('timed out');
    err.name = 'TimeoutError';
    throw err;
  }) as typeof fetch);
  await assert.rejects(
    timeoutClient.search({ query: 'icebreaker' }, { snapshot: harborSnapshot() }),
    { code: 'search_interrupted', status: 504 },
  );
});

test('P1-3 serve.ts enforces fail-closed caps, v1 route guard, 413 byte limit, strict types, TTL empty guard, and stale SHA refresh', async () => {
  const realNow = Date.now;
  let now = 1_700_000_100_000;
  Date.now = () => now;
  try {
    // Empty engine capabilities array returns [] (fail closed).
    const emptyCaps = createV2Harness({ capabilities: [] });
    const emptyRes = await emptyCaps.fetcher('https://index.example/harbor/capabilities');
    assert.deepEqual(((await emptyRes.json()) as { capabilities: string[] }).capabilities, []);

    // v1 manifest with object engine lacking search returns [] and rejects v2 routes with 404.
    const v1Manifest = {
      schema_version: 'ddk-row-search-v1',
      catalog: 'urn:example:harbor:catalog:public',
      tables: [],
    };
    const v1Worker = searchGraphWorker({
      resolve: async () => ({}),
      graphNeighbors: async () => ({}),
      graphPaths: async () => ({}),
    });
    const v1Bucket = { get: async () => ({ json: async () => v1Manifest }) };
    const v1Caps = await v1Worker.fetch(
      new Request('https://index.example/harbor/capabilities'),
      { ROW_SEARCH_BUCKET: v1Bucket },
      {},
    );
    assert.deepEqual(((await v1Caps.json()) as { capabilities: string[] }).capabilities, []);
    for (const [path, body] of [
      ['/harbor/resolve', contract.wire_examples.resolve_composite_request],
      ['/harbor/graph/neighbors', contract.wire_examples.graph_neighbors_request],
      ['/harbor/graph/paths', contract.wire_examples.graph_paths_request],
    ] as const) {
      const r = await v1Worker.fetch(
        new Request(`https://index.example${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        { ROW_SEARCH_BUCKET: v1Bucket },
        {},
      );
      assert.equal(r.status, 404);
    }

    // Oversized multibyte UTF-8 POST body (>32 KiB questionBytes) returns 413 without reading unboundedly.
    const h = createV2Harness();
    const big = await h.fetcher('https://index.example/harbor/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'é'.repeat(17_000) }),
    });
    assert.equal(big.status, 413);

    // JSON null and array coercion rejected (400).
    for (const [path, bad] of [
      ['/harbor/search', { query: 'icebreaker', matching: null }],
      [
        '/harbor/resolve',
        { ...contract.wire_examples.resolve_single_request, keyEncoding: ['raw'] },
      ],
      [
        '/harbor/graph/neighbors',
        { ...contract.wire_examples.graph_neighbors_request, direction: ['out'] },
      ],
    ] as const) {
      const r = await h.fetcher(`https://index.example${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bad),
      });
      assert.equal(r.status, 400);
    }

    // Empty MANIFEST_TTL_MS falls back to 30_000 (not 0).
    let reads = 0;
    const manifestV2 = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
    const ttlWorker = searchGraphWorker({ capabilities: ['sparse'], searchV2: async () => ({}) });
    const ttlBucket = {
      get: async () => {
        reads++;
        return { json: async () => manifestV2 };
      },
    };
    await ttlWorker.fetch(
      new Request('https://index.example/harbor/capabilities'),
      { ROW_SEARCH_BUCKET: ttlBucket, MANIFEST_TTL_MS: '' },
      {},
    );
    await ttlWorker.fetch(
      new Request('https://index.example/harbor/capabilities'),
      { ROW_SEARCH_BUCKET: ttlBucket, MANIFEST_TTL_MS: '' },
      {},
    );
    assert.equal(reads, 1);

    // Stale-cache SHA pin mismatch bypasses TTL ONCE to re-read R2.
    const nextSha = 'd'.repeat(64);
    let currentManifest = { ...manifestV2 };
    let pinReads = 0;
    const pinWorker = searchGraphWorker({
      capabilities: [...manifestV2.capabilities],
      searchV2: async () => contract.wire_examples.search_v2_response,
    });
    const pinBucket = {
      get: async () => {
        pinReads++;
        return { json: async () => currentManifest };
      },
    };
    await pinWorker.fetch(
      new Request('https://index.example/harbor/capabilities'),
      { ROW_SEARCH_BUCKET: pinBucket },
      {},
    );
    assert.equal(pinReads, 1);
    currentManifest = { ...manifestV2, catalogSha256: nextSha };
    const refreshed = await pinWorker.fetch(
      new Request('https://index.example/harbor/capabilities', {
        headers: { 'x-ddk-catalog-sha256': nextSha },
      }),
      { ROW_SEARCH_BUCKET: pinBucket },
      {},
    );
    assert.equal(refreshed.status, 200);
    assert.equal(pinReads, 2);

    // Client maps HTTP 409 to catalog_mismatch (not 404 search_not_indexed).
    const mismatchClient = new RowSearch(noFallbackSearch, undefined, (async () =>
      Response.json({ problem: 'missing' }, { status: 409 })) as typeof fetch);
    await assert.rejects(
      mismatchClient.search({ query: 'icebreaker' }, { snapshot: harborSnapshot() }),
      { code: 'catalog_mismatch', status: 409 },
    );

    // facets rejects unknown dataset with 404.
    const badFacetDs = await h.fetcher('https://index.example/harbor/facets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataset: 'missing-table' }),
    });
    assert.equal(badFacetDs.status, 404);
  } finally {
    Date.now = realNow;
  }
});

test('P1-4 offers reject malformed fields, optional sha256 works, and dot-segment/IP URLs are refused', () => {
  const { sha256: _omit, ...noSha } = contract.federation_offers.browserGraph[0];
  assert.equal(readOffers({ browserGraph: [noSha] }).browserGraph.length, 1);
  assert.equal(readOffers({ browserGraph: [{ ...noSha, sha256: 'bad' }] }).browserGraph.length, 0);

  // Malformed optional fields fail closed instead of silently dropping.
  assert.equal(
    readOffers({
      rowSearch: [{ catalog: 'harbor', url: 'https://index.example/harbor', capabilities: [] }],
    }).rowSearch.length,
    0,
  );
  assert.equal(
    readOffers({
      exactKeyIndex: [
        {
          ...contract.federation_offers.exactKeyIndex[0],
          tables: [{ ...contract.federation_offers.exactKeyIndex[0].tables[0], hashShardCount: 0 }],
        },
      ],
    }).exactKeyIndex.length,
    0,
  );

  // Dot segments, IP literals, loopback HTTPS, and invalid hostnames are refused.
  for (const url of [
    'https://index.example/harbor/../secret',
    'https://index.example/harbor/./x',
    'https://127.0.0.1/harbor',
    'https://169.254.169.254/latest/meta-data',
    'https://.../harbor',
    'https://localhost/harbor',
  ]) {
    assert.equal(
      readOffers({ rowSearch: [{ catalog: 'harbor', url }] }).rowSearch.length,
      0,
      `expected rejection for ${url}`,
    );
  }
});

test('GraphQueryClient reads start year 0 as not known, and keeps real years', async () => {
  const [local] = contract.wire_examples.graph_neighbors_response.neighbors;
  const h = createV2Harness({
    graphNeighbors: async () => ({
      ...structuredClone(contract.wire_examples.graph_neighbors_response),
      neighbors: [
        { ...local, startYear: 0, endYear: null },
        { ...local, startYear: 2019, endYear: null },
      ],
    }),
  });
  const { neighbors } = (await new GraphQueryClient({ fetchImpl: h.fetcher }).neighbors(
    { catalogId: 'harbor', ...contract.wire_examples.graph_neighbors_request },
    { snapshot: harborSnapshot() },
  )) as { neighbors: { startYear: number | null; endYear: number | null }[] };
  assert.deepEqual(
    neighbors.map(({ startYear, endYear }) => [startYear, endYear]),
    [
      [null, null],
      [2019, null],
    ],
  );
});

test('P2 GraphQueryClient truncation, empty target.key, validated echo, targetDataset normalization, and API pre-validation', async () => {
  const baseNbr = structuredClone(contract.wire_examples.graph_neighbors_response);
  const h = createV2Harness({
    graphNeighbors: async () => ({
      ...baseNbr,
      node: { dataset: 'spoofed', key: ['WRONG'] },
    }),
  });
  const gClient = new GraphQueryClient({ fetchImpl: h.fetcher });

  // limit=1 truncates cleanly without reporting filteredWithheld.
  const truncated = (await gClient.neighbors(
    { catalogId: 'harbor', node: { dataset: 'vessels', key: ['V-1042'] }, limit: 1 },
    { snapshot: harborSnapshot() },
  )) as { neighbors: unknown[]; filteredWithheld?: number; node: { dataset: string } };
  assert.equal(truncated.neighbors.length, 1);
  assert.equal(truncated.filteredWithheld, undefined);
  assert.equal(truncated.node.dataset, 'vessels');

  // Empty target.key: [] rejected as broken.
  const hEmptyKey = createV2Harness({
    graphNeighbors: async () => ({
      ...baseNbr,
      neighbors: [
        { ...baseNbr.neighbors[0], target: { dataset: 'berths', key: [], external: false } },
      ],
    }),
  });
  await assert.rejects(
    new GraphQueryClient({ fetchImpl: hEmptyKey.fetcher }).neighbors(
      { catalogId: 'harbor', node: { dataset: 'vessels', key: ['V-1042'] } },
      { snapshot: harborSnapshot() },
    ),
    { code: 'search_unavailable', status: 503 },
  );

  // targetDataset given as datasetId is normalized to alias before sending to worker.
  let sentTarget: string | undefined;
  const hTarget = createV2Harness({
    graphPaths: async (_b, _m, req) => {
      sentTarget = req.targetDataset as string;
      return contract.wire_examples.graph_paths_response;
    },
  });
  await new GraphQueryClient({ fetchImpl: hTarget.fetcher }).paths(
    {
      catalogId: 'harbor',
      start: { dataset: 'berths', key: ['OSL', 14] },
      targetDataset: 'urn:example:harbor:dataset:vessels',
    },
    { snapshot: harborSnapshot() },
  );
  assert.equal(sentTarget, 'vessels');

  // /api/resolve rejects malformed indexName even when fields is set; /api/graph validates node before snapshot().
  let snapshotCalled = false;
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      env: { DDK_ROW_SEARCH_URL: 'https://index.example' },
      catalogService: {
        list: async () => ({ catalogs: [], unavailable: [] }),
        snapshot: async () => {
          snapshotCalled = true;
          return harborSnapshot();
        },
      } as never,
      fetchImpl: h.fetcher,
    }),
  );
  try {
    const badIdx = await resolvePost({
      request: new Request('https://viewer.example/api/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'harbor',
          dataset: 'vessel-codes',
          indexName: '   ',
          fields: ['external_code'],
          key: 'IMO-9876543',
        }),
      }),
      locals: {},
    } as never);
    assert.equal(badIdx.status, 400);

    const badNode = await graphPost({
      request: new Request('https://viewer.example/api/graph', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'harbor',
          action: 'neighbors',
          node: { dataset: 'vessels', key: [] },
        }),
      }),
      locals: {},
    } as never);
    assert.equal(badNode.status, 400);
    assert.equal(snapshotCalled, false);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('P1-1 real locals.runtime.env with DDK_ROW_SEARCH_URL enables GET/POST /api/mcp parity without test override', async () => {
  const { createServer } = await import('node:http');
  const h = createV2Harness();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${req.url}`;
    const response = await h.fetcher(url, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body: bodyText } : {}),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const locals = {
      runtime: {
        env: {
          DDK_ROW_SEARCH_URL: `http://127.0.0.1:${port}`,
          DDK_FEDERATION_URL: '',
          DDK_CATALOG_REGISTRATIONS: '[]',
        },
      },
    };
    const cf = createPlatformContainer({
      provider: 'cloudflare',
      env: locals.runtime.env,
    });
    assert.equal(cf.searchEngine.isConfigured(), true);
    assert.equal(cf.exactResolve?.isConfigured(), true);
    assert.equal(cf.graphQuery?.isConfigured(), true);

    const getBody = (await (
      await mcpGet({ request: new Request('https://viewer.example/api/mcp'), locals } as never)
    ).json()) as { tools: Array<{ name: string }> };
    const postBody = (await (
      await mcpPost({
        request: new Request('https://viewer.example/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
        locals,
      } as never)
    ).json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      getBody.tools.map((t) => t.name).sort(),
      postBody.result.tools.map((t) => t.name).sort(),
    );
    assert.ok(getBody.tools.some((t) => t.name === 'catalog_search'));
    assert.ok(getBody.tools.some((t) => t.name === 'catalog_facets'));

    // Direct search + facets succeed through real HTTP against DDK_ROW_SEARCH_URL.
    const found = (await cf.searchEngine.search(
      { query: 'icebreaker' },
      { snapshot: { ...harborSnapshot(), rowSearchUrl: undefined } },
    )) as { results: unknown[] };
    assert.equal(found.results.length, 1);
    const facets = (await cf.searchEngine.facets(
      { dataset: 'vessels', query: 'icebreaker' },
      { snapshot: { ...harborSnapshot(), rowSearchUrl: undefined } },
    )) as { totalMatching: number };
    assert.equal(facets.totalMatching, 42);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('searchGraphWorker normalizes omitted matching to "all" and preserves "any" on searchV2', async () => {
  const h = createV2Harness();
  const omittedRes = await h.fetcher('https://index.example/harbor/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'icebreaker', dataset: 'vessels', limit: 10, page: 1 }),
  });
  assert.equal(omittedRes.status, 200);
  assert.equal(h.getLastSearchReq()?.matching, 'all');

  const anyRes = await h.fetcher('https://index.example/harbor/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: 'icebreaker',
      matching: 'any',
      dataset: 'vessels',
      limit: 10,
      page: 1,
    }),
  });
  assert.equal(anyRes.status, 200);
  assert.equal(h.getLastSearchReq()?.matching, 'any');
});

test('a path receipt cannot refer to a different catalog snapshot', async () => {
  const h = createV2Harness();
  const args = { start: vessel };
  const pin = harborSnapshot().identity.catalogSha256;
  const stale = await askGraph('paths', args, h.fetcher, undefined, '0'.repeat(64));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'catalog_mismatch');
  assert.equal(h.graphRequests.length, 0);
  assert.equal((await askGraph('paths', args, h.fetcher, undefined, pin)).status, 200);
  assert.equal(h.graphRequests.length, 1);
});

test('searchGraphWorker routes /passages/search, gates hybrid/passages capabilities, and accepts 512D queryVector', async () => {
  const vector512 = Array.from({ length: 512 }, (_, i) =>
    Number((Math.sin(i + 1) * 0.5).toFixed(12)),
  );
  assert.ok(
    JSON.stringify({ query: 'icebreaker', mode: 'hybrid', queryVector: vector512 }).length > 4096,
  );

  // Sparse-only catalog (0 vectorSpaces, 0 passages) MUST NOT advertise hybrid or passages.
  const sparseManifest = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
  delete sparseManifest.planes.search![0]!.vectorSpace;
  const sparseWorker = searchGraphWorker({
    capabilities: [...sparseManifest.capabilities],
    searchV2: async () => contract.wire_examples.search_v2_response,
  });
  const sparseBucket = {
    get: async (key: string) =>
      key === 'harbor/current.json' ? { json: async () => sparseManifest } : null,
  };
  const sparseCapsRes = await sparseWorker.fetch(
    new Request('https://index.example/harbor/capabilities'),
    { ROW_SEARCH_BUCKET: sparseBucket },
    {},
  );
  assert.equal(sparseCapsRes.status, 200);
  const sparseCaps = (await sparseCapsRes.json()) as {
    capabilities: string[];
    planes: { passageTables?: string[] };
  };
  assert.ok(sparseCaps.capabilities.includes('sparse'));
  assert.ok(!sparseCaps.capabilities.includes('hybrid'));
  assert.ok(!sparseCaps.capabilities.includes('passages'));
  assert.equal(sparseCaps.planes.passageTables, undefined);

  // VectorSpace catalog advertises hybrid (not passages).
  const vecHarness = createV2Harness();
  const vecCaps = (await (
    await vecHarness.fetcher('https://index.example/harbor/capabilities')
  ).json()) as { capabilities: string[]; planes: { passageTables?: string[] } };
  assert.ok(vecCaps.capabilities.includes('hybrid'));
  assert.ok(!vecCaps.capabilities.includes('passages'));
  assert.equal(vecCaps.planes.passageTables, undefined);

  // Large 512D queryVector (>4 KiB) passes readBoundedText (200, NOT 413).
  const bigVecRes = await vecHarness.fetcher('https://index.example/harbor/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: 'icebreaker',
      mode: 'hybrid',
      dataset: 'vessels',
      queryVector: vector512,
      queryVectorSpace: 'example-mrl-512-v1',
    }),
  });
  assert.equal(bigVecRes.status, 200);
  assert.deepEqual(vecHarness.getLastSearchReq()?.queryVector, vector512);

  // Passages route returns 501 when engine lacks searchPassages, and 403 for non-public audienceScope.
  const noPassagesRes = await vecHarness.fetcher('https://index.example/harbor/passages/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'icebreaker', topK: 5, nprobe: 8 }),
  });
  assert.equal(noPassagesRes.status, 501);
  const noPassagesPrivateRes = await vecHarness.fetcher(
    'https://index.example/harbor/passages/search',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audienceScope: 'enclave_private' }),
    },
  );
  assert.equal(noPassagesPrivateRes.status, 403);

  // Passages catalog advertises hybrid and passages even when engine.capabilities omits 'passages'.
  const passageManifest = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
  delete passageManifest.planes.search![0]!.vectorSpace;
  passageManifest.planes.search![0]!.passages = { manifestKey: 'harbor/passages/manifest.json' };
  let capturedPassageReq: Record<string, unknown> | undefined;
  const passageWorker = searchGraphWorker({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async () => contract.wire_examples.search_v2_response,
    searchPassages: async (_bucket, _manifest, req) => {
      if (req.audienceScope && req.audienceScope !== 'public') {
        throw Object.assign(new Error('Disclosure refused'), {
          status: 403,
          code: 'disclosure_refused',
        });
      }
      capturedPassageReq = req;
      return { docs: [{ docId: 1, score: 0.9 }], telemetry: { totalSubrequests: 2 } };
    },
  });
  const passageBucket = {
    get: async (key: string) =>
      key === 'harbor/current.json' ? { json: async () => passageManifest } : null,
  };
  const askPassages = (path: string, init?: RequestInit) =>
    passageWorker.fetch(
      new Request(`https://index.example${path}`, init),
      { ROW_SEARCH_BUCKET: passageBucket },
      {},
    );

  const pCaps = (await (await askPassages('/harbor/capabilities')).json()) as {
    capabilities: string[];
    planes: { passageTables?: string[] };
  };
  assert.ok(pCaps.capabilities.includes('hybrid'));
  assert.ok(pCaps.capabilities.includes('passages'));
  assert.deepEqual(pCaps.planes.passageTables, ['vessels']);

  // Empty explicit capabilities array stays fail-closed [].
  const closedWorker = searchGraphWorker({
    capabilities: [],
    searchPassages: async () => ({ docs: [] }),
  });
  const closedCaps = (await (
    await closedWorker.fetch(
      new Request('https://index.example/harbor/capabilities'),
      { ROW_SEARCH_BUCKET: passageBucket },
      {},
    )
  ).json()) as { capabilities: string[] };
  assert.deepEqual(closedCaps.capabilities, []);

  // Sparse-only explicit engine caps suppress passages even if searchPassages is defined.
  const sparsePassageWorker = searchGraphWorker({
    capabilities: ['sparse'],
    searchV2: async () => contract.wire_examples.search_v2_response,
    searchPassages: async () => ({ docs: [] }),
  });
  const spCaps = (await (
    await sparsePassageWorker.fetch(
      new Request('https://index.example/harbor/capabilities'),
      { ROW_SEARCH_BUCKET: passageBucket },
      {},
    )
  ).json()) as { capabilities: string[] };
  assert.deepEqual(spCaps.capabilities, ['sparse']);

  // Empty or whitespace-only passages configs never advertise hybrid or passages.
  for (const emptyPassages of [{}, '   ']) {
    const emptyCfgManifest = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
    delete emptyCfgManifest.planes.search![0]!.vectorSpace;
    emptyCfgManifest.planes.search![0]!.passages = emptyPassages;
    const emptyCfgWorker = searchGraphWorker({
      capabilities: ['sparse', 'hybrid'],
      searchV2: async () => contract.wire_examples.search_v2_response,
      searchPassages: async () => ({ docs: [] }),
    });
    const ecCaps = (await (
      await emptyCfgWorker.fetch(
        new Request('https://index.example/harbor/capabilities'),
        {
          ROW_SEARCH_BUCKET: {
            get: async (key: string) =>
              key === 'harbor/current.json' ? { json: async () => emptyCfgManifest } : null,
          },
        },
        {},
      )
    ).json()) as { capabilities: string[]; planes: { passageTables?: string[] } };
    assert.ok(!ecCaps.capabilities.includes('hybrid'));
    assert.ok(!ecCaps.capabilities.includes('passages'));
    assert.equal(ecCaps.planes.passageTables, undefined);
  }

  // 200 happy path with 512D queryVector, queryVectorSpace: null, tokenIds, and nprobe.
  const pOk = await askPassages('/harbor/passages/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dataset: 'vessels',
      query: 'icebreaker',
      topK: 5,
      nprobe: 8,
      queryVector: vector512,
      queryVectorSpace: null,
      tokenIds: [1, 2, 3],
    }),
  });
  assert.equal(pOk.status, 200);
  assert.equal(capturedPassageReq?.dataset, 'vessels');
  assert.deepEqual(capturedPassageReq?.queryVector, vector512);
  assert.equal(capturedPassageReq?.queryVectorSpace, null);

  // 403 disclosure_refused wins over 400 and 404 with zero R2 bucket reads.
  let privateBucketReads = 0;
  const pRefused = await passageWorker.fetch(
    new Request('https://index.example/missing/passages/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audienceScope: 'enclave_private' }),
    }),
    {
      ROW_SEARCH_BUCKET: {
        get: async () => {
          privateBucketReads += 1;
          return null;
        },
      },
    },
    {},
  );
  assert.equal(pRefused.status, 403);
  assert.equal(privateBucketReads, 0);
  assert.equal(((await pRefused.json()) as { code?: string }).code, 'disclosure_refused');

  // Engine throwing 403 enclave_private stays 403 disclosure_refused (never downgrades to 501).
  const enclaveErrWorker = searchGraphWorker({
    capabilities: ['sparse', 'hybrid'],
    searchPassages: async () => {
      throw Object.assign(new Error('Enclave refused'), {
        status: 403,
        code: 'enclave_private',
        problem: 'unsupported',
      });
    },
  });
  const enclaveErrRes = await enclaveErrWorker.fetch(
    new Request('https://index.example/harbor/passages/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'icebreaker', topK: 5, nprobe: 8 }),
    }),
    { ROW_SEARCH_BUCKET: passageBucket },
    {},
  );
  assert.equal(enclaveErrRes.status, 403);
  assert.equal(((await enclaveErrRes.json()) as { code?: string }).code, 'disclosure_refused');

  // sayWithinBudget counts result.telemetry.totalSubrequests (limits.maxSubrequests + 1 -> 504, negative/NaN -> 503).
  for (const [totalSubrequests, expectedStatus] of [
    [limits.maxSubrequests + 1, 504],
    [-1, 503],
    [Number.NaN, 503],
  ] as const) {
    const budgetWorker = searchGraphWorker({
      capabilities: ['sparse', 'hybrid'],
      searchPassages: async () => ({ docs: [], telemetry: { totalSubrequests } }),
    });
    const budgetRes = await budgetWorker.fetch(
      new Request('https://index.example/harbor/passages/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'icebreaker', topK: 5, nprobe: 8 }),
      }),
      { ROW_SEARCH_BUCKET: passageBucket },
      {},
    );
    assert.equal(budgetRes.status, expectedStatus);
  }

  // 405 wrong method, 404 unknown catalog, 409 SHA pin mismatch, 400 invalid shapes.
  assert.equal((await askPassages('/harbor/passages/search', { method: 'GET' })).status, 405);
  assert.equal(
    (
      await askPassages('/missing/passages/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'icebreaker' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await askPassages('/harbor/passages/search', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ddk-catalog-sha256': 'f'.repeat(64),
        },
        body: JSON.stringify({ query: 'icebreaker' }),
      })
    ).status,
    409,
  );
  for (const badBody of [
    {},
    { query: ' ' },
    { query: 'ok', topK: 5, limit: 5 },
    { query: 'ok', nprobe: 7 },
    { query: 'ok', queryVector: null },
    { query: 'ok', queryVectorSpace: null },
    { query: 'ok', queryVectorSpace: 'example-mrl-512-v1' },
    { query: 'ok', unknownField: true },
  ]) {
    const res = await askPassages('/harbor/passages/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(badBody),
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
});

test('both traversal routes preserve the two clocks and reject conflicts before reading R2', async () => {
  for (const action of ['neighbors', 'paths']) {
    const h = createV2Harness();
    const args = action === 'neighbors' ? { node: vessel } : { start: vessel };
    for (const invalid of [
      { asOf: [2020] },
      { asOf: [-1, 4] },
      { asOf: [2020, 1], currentOnly: true },
      { asOfYear: 2020, currentOnly: true },
      { asOf: [2020, 1], asOfYear: 2021 },
      { asOf: [2020, 1], asOfYear: null },
      { asOf: [2020, 1], observed: 2 },
      { observed: 1.2 },
      { observed: Number.MAX_SAFE_INTEGER + 1 },
      { observed: 3, currentOnly: true },
    ]) {
      assert.equal((await askGraph(action, { ...args, ...invalid }, h.fetcher)).status, 400);
      assert.equal(
        (
          await h.fetcher('https://index.example/harbor/graph/' + action, {
            method: 'POST',
            body: JSON.stringify({ ...args, ...invalid }),
          })
        ).status,
        400,
      );
    }
    assert.equal(h.getManifestReads(), 0);
    assert.equal(
      (await askGraph(action, { ...args, asOf: [2022, 43], observed: 43 }, h.fetcher)).status,
      200,
    );
    assert.deepEqual(h.graphRequests[0]!.asOf, [2022, 43]);
    assert.equal(h.graphRequests[0]!.observed, 43);
  }
});

test('historical graph queries default to all versions at both translation boundaries', async () => {
  for (const action of ['neighbors', 'paths']) {
    const h = createV2Harness();
    const args = action === 'neighbors' ? { node: vessel } : { start: vessel };
    const sent: Record<string, unknown>[] = [];
    const capture: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'POST') sent.push(await request.clone().json());
      return h.fetcher(request);
    };
    for (const clocks of [{ asOfYear: 2020 }, { asOfYear: 2020, currentOnly: false }]) {
      const body = { ...args, ...clocks };
      assert.equal((await askGraph(action, body, capture)).status, 200);
      assert.equal(sent.at(-1)?.currentOnly, false);
      assert.equal(
        (
          await h.fetcher('https://index.example/harbor/graph/' + action, {
            method: 'POST',
            body: JSON.stringify(body),
          })
        ).status,
        200,
      );
    }
    assert.equal(h.graphRequests.length, 4);
    for (const req of h.graphRequests) {
      assert.equal(req.asOfYear, 2020);
      assert.equal(req.currentOnly, false);
    }
  }
});

const analyticsCases = [
  {
    cap: 'graph_sparql',
    path: 'sparql',
    body: { p1: 1, p2: 2, anchors: [3, null, null], topK: 5 },
    answer: { bindings: [[3, 2, 1]], scores: [0.8] },
  },
  {
    cap: 'graph_four_cycle',
    path: 'four-cycle',
    body: { anchors: [0], predicates: [1, 1, 1, 1], directions: ['fwd', 'inv', 'fwd', 'inv'] },
    answer: { cycles: [[0, 2, 4, 8]], totalCount: 1 },
  },
  {
    cap: 'graph_scout_splits',
    path: 'splits',
    body: { minSharedNeighbors: 1, topK: 3 },
    answer: { candidates: [{ u: 1, v: 2, ra_score: 0.8 }] },
  },
  {
    cap: 'graph_scout_links',
    path: 'radar/missing-links',
    body: { lensNodes: [1], candidateNodes: [2], k: 5 },
    answer: { candidates: [{ nodes: [1, 2], score: 0.3 }] },
  },
];
function analyticsHarness() {
  const calls: Record<string, unknown>[] = [];
  const invoke =
    (i: number): NonNullable<SearchGraphWorkerEngine['graphPaths']> =>
    async (_bucket, _manifest, body) => {
      calls.push(body);
      return { ...analyticsCases[i]!.answer, internalDebug: 'omit' };
    };
  const capabilities = analyticsCases.map((t) => t.cap);
  const h = createV2Harness({
    capabilities,
    graphSparql: invoke(0),
    graphFourCycle: invoke(1),
    graphScoutSplits: invoke(2),
    graphScoutLinks: invoke(3),
  });
  h.manifest.capabilities.push(...capabilities);
  h.manifest.planes.graph!.nodeTables[0]!.edgeColumns = ['name'];
  return { ...h, calls };
}

test('Wave 3C graph MCP and API call all four pinned routes and expose only public results', async () => {
  const h = analyticsHarness();
  const unexpected = async () => assert.fail('unexpected read');
  const deps = {
    access: { read: unexpected, query: unexpected, sql: unexpected },
    store: { list: unexpected, snapshot: async () => harborSnapshot() },
    graphQuery: new GraphQueryClient({ fetchImpl: h.fetcher, baseUrl: 'https://index.example' }),
  };
  const list = (await handleMcpRequest({ jsonrpc: '2.0', method: 'tools/list', id: 1 }, deps)) as {
    result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> };
  };
  for (const { cap, path, body, answer } of analyticsCases) {
    const name = 'catalog_' + cap;
    assert.equal(list.result.tools.find((t) => t.name === name)?.annotations.readOnlyHint, true);
    const response = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 2,
        params: { name, arguments: { catalogId: 'harbor', ...body } },
      },
      deps,
    )) as { result: { structuredContent: unknown } };
    const expected = {
      catalog: h.manifest.catalog,
      catalogSha256: h.manifest.catalogSha256,
      ...answer,
    };
    assert.deepEqual(response.result.structuredContent, expected);
    assert.deepEqual(await (await askGraph(path, body, h.fetcher)).json(), expected);
    assert.deepEqual(h.calls.at(-1), path === 'four-cycle' ? { ...body, limit: 100 } : body);
  }
  assert.equal(h.calls.length, 8);
});

test('graph analytics require a supported capability and refuse bad inputs, stale pins and hidden columns', async () => {
  const h = analyticsHarness();
  for (const { cap, path, body } of analyticsCases) {
    assert.equal((await askGraph(cap, { ...body, unknownOption: true }, h.fetcher)).status, 400);
    assert.equal(
      (await askGraph(cap, { ...body, audienceScope: 'enclave_private' }, h.fetcher)).status,
      403,
    );
    assert.equal((await askGraph(path, body, createV2Harness().fetcher)).status, 501);
    assert.equal(
      (
        await askGraph(path, body, h.fetcher, async () =>
          harborSnapshot({ withhold: { vessels: ['name'] } }),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await askGraph(path, body, h.fetcher, async () =>
          harborSnapshot({ catalogSha256: 'b'.repeat(64) }),
        )
      ).status,
      409,
    );
  }
  assert.equal((await askGraph('sparql', { anchors: [null, null, null] }, h.fetcher)).status, 400);
  assert.equal(
    (
      await askGraph(
        'radar/missing-links',
        { lensNodes: [20], candidateNodes: Array.from({ length: 16 }, (_, i) => i) },
        h.fetcher,
      )
    ).status,
    400,
  );
  assert.equal(h.calls.length, 0);
});

test('query encoder binding reaches only the engine context and extended options never fall back to sparse', async () => {
  const encoder = { fetch: async () => Response.json({}) };
  const h = createV2Harness({
    searchV2: async (_bucket, _manifest, req, ctx) => {
      assert.equal(ctx.env.QUERY_ENCODER, encoder);
      return req;
    },
  });
  const body = {
    query: 'vessel',
    matching: 'all',
    limit: 10,
    page: 1,
    collapseGroups: true,
    groupCollapseStage: 'edition_collapse',
    useSuperIndex: true,
  };
  const ask = (extra: object, worker = h.worker) =>
    worker.fetch(
      new Request('https://index.example/harbor/search', {
        method: 'POST',
        body: JSON.stringify({ ...body, ...extra }),
      }),
      { ROW_SEARCH_BUCKET: h.bucket, QUERY_ENCODER: encoder },
      {},
    );
  for (const invalid of [
    { collapseGroups: 1 },
    { groupCollapseStage: 'unknown' },
    { useSuperIndex: 'true' },
  ])
    assert.equal((await ask(invalid)).status, 400);
  assert.equal(h.getManifestReads(), 0);
  assert.deepEqual(await (await ask({})).json(), {
    ...body,
    filters: { visibility_rank: ['0'] },
  });
  assert.equal(
    (
      await ask(
        {},
        searchGraphWorker(async () => []),
      )
    ).status,
    501,
  );
});

test('capabilities SWR shares a stalled refresh, retains verified v2 and fails closed on cold or expired errors', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const work: Promise<unknown>[] = [];
  const h = createV2Harness();
  let probes = 0;
  let resume!: () => void;
  const stalled = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const reach: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/capabilities') && ++probes > 1) {
      await stalled;
      return Response.json({ problem: 'broken' }, { status: 503 });
    }
    return h.fetcher(url, init);
  };
  const make = () =>
    new RowSearch(noFallbackSearch, undefined, reach, undefined, (p) => work.push(p));
  const engine = make();
  const run = (client = engine) =>
    client.search({ query: 'icebreaker hull', dataset: 'vessels' }, { snapshot: harborSnapshot() });
  await run();
  now += 29_999;
  await run();
  assert.equal(probes, 1);
  now++;
  await Promise.all([run(), run()]);
  assert.equal(probes, 2);
  assert.equal(work.length, 1);
  resume();
  await work[0];
  await run();
  assert.equal(probes, 2);
  now += 1000;
  await run();
  await work[1];
  assert.equal(probes, 3);
  now = 1000 + LIMITS.maxStaleMs;
  await assert.rejects(run(), { status: 503 });
  await assert.rejects(run(make()), { status: 503 });
});

test('SPARQL accepts a bounded basic graph pattern and rejects disconnected or ambiguous variables', async () => {
  const h = analyticsHarness();
  const pattern = {
    triples: [
      ['?b', 1, '?a'],
      ['?b', 3, '?c'],
    ],
    anchors: { '?a': 2 },
    projection: ['?a', '?c'],
    topK: 5,
  };
  for (const invalid of [
    { anchors: { '?unknown': 2 } },
    { p1: 1 },
    { projection: ['?d'] },
    {
      triples: [
        ['?a', 1, '?b'],
        ['?c', 1, '?d'],
      ],
    },
  ])
    assert.equal((await askGraph('sparql', { ...pattern, ...invalid }, h.fetcher)).status, 400);
  assert.equal(h.getManifestReads(), 0);
  assert.equal((await askGraph('sparql', pattern, h.fetcher)).status, 200);
  assert.deepEqual(h.calls, [
    {
      p1: 1,
      p2: 3,
      inv1: true,
      inv2: false,
      anchors: [2, null, null],
      projection: [0, 2],
      topK: 5,
    },
  ]);
});

test('MCP checks clocks before reading a catalog and reports unsupported graph analytics', async () => {
  const h = createV2Harness();
  let snapshots = 0;
  const unexpected = async () => assert.fail('unexpected read');
  const deps = {
    access: { read: unexpected, query: unexpected, sql: unexpected },
    store: {
      list: unexpected,
      snapshot: async () => {
        snapshots++;
        return harborSnapshot();
      },
    },
    graphQuery: new GraphQueryClient({ fetchImpl: h.fetcher, baseUrl: 'https://index.example' }),
  };
  const call = async (name: string, args: object) =>
    (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: { name, arguments: { catalogId: 'harbor', ...args } },
      },
      deps,
    )) as { result: { isError?: boolean; structuredContent?: unknown } };
  assert.equal(
    (await call('catalog_graph_neighbors', { node: vessel, observed: 3, currentOnly: true })).result
      .isError,
    true,
  );
  assert.equal(
    (
      await call('catalog_graph_paths', {
        start: vessel,
        asOf: [2020, 42],
        asOfYear: null,
      })
    ).result.isError,
    true,
  );
  assert.equal(snapshots, 0);
  const ok = await call('catalog_graph_paths', { start: vessel, asOf: [2020, 42] });
  assert.ok(!ok.result.isError);
  assert.deepEqual(h.graphRequests[0]!.asOf, [2020, 42]);
  const yearOnly = await call('catalog_graph_neighbors', { node: vessel, asOfYear: 2020 });
  assert.ok(!yearOnly.result.isError);
  assert.equal(h.graphRequests.at(-1)?.currentOnly, false);
  for (const { cap, body } of analyticsCases) {
    const result = await call('catalog_' + cap, body);
    assert.equal(result.result.isError, true);
    assert.match(JSON.stringify(result), /search_not_supported/);
  }
});

function blockHarness() {
  const calls: { key: unknown; path: string; body: unknown }[] = [];
  let status = 200;
  const disposed: string[] = [];
  const manifests = new Map<string, SearchGraphManifestV2>();
  for (const [name, prefix] of [
    ['harbor', 'a'],
    ['cove', 'b'],
  ] as const) {
    const manifest = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
    manifest.catalog = name;
    manifest.capabilities = ['graph_paths'];
    manifest.planes.graph!.index = prefix.repeat(64);
    manifest.planes.graph!.blockShards = {
      format: 'graph_block_shards_v1',
      nbytes: 100,
      url: 'blocks.json',
      sha256: 'c'.repeat(64),
    };
    manifests.set(name, manifest);
  }
  const engine = withBlockGraph(
    {
      graphPaths: async () => ({}),
      capabilities: ['graph_paths'],
      dispose() {
        disposed.push('engine');
      },
    },
    () => ({
      async fetch(request, env) {
        const key = env.GRAPH_MANIFEST_KEY;
        calls.push({ key, path: new URL(request.url).pathname, body: await request.json() });
        return Response.json({ key }, { status });
      },
      clearCache() {
        disposed.push('handler');
      },
    }),
  );
  assert.ok(typeof engine !== 'function');
  const worker = searchGraphWorker(engine);
  const bucket = {
    async get(key: string) {
      const manifest = manifests.get(key.split('/')[0]!);
      return manifest ? { json: async () => manifest } : null;
    },
  };
  const ask = (name: string, item?: (typeof analyticsCases)[number]) =>
    worker.fetch(
      new Request(
        'https://index.example/' + name + (item ? '/graph/' + item.path : '/capabilities'),
        item ? { method: 'POST', body: JSON.stringify(item.body) } : {},
      ),
      { ROW_SEARCH_BUCKET: bucket, MANIFEST_TTL_MS: '0' },
      {},
    );
  return {
    ask,
    calls,
    manifests,
    disposed,
    dispose: engine.dispose!,
    setStatus(value: number) {
      status = value;
    },
  };
}

test('the block adapter derives legacy capabilities, isolates catalog keys and disposes both caches', async () => {
  const h = blockHarness();
  assert.deepEqual((await (await h.ask('harbor')).json()).capabilities, [
    'graph_paths',
    ...analyticsCases.map(({ cap }) => cap),
    'graph_rpq',
    'graph_macro',
    'graph_audit',
    'graph_witness_pack',
    'graph_hodge_cut',
    'graph_sheaf_audit',
  ]);
  for (const name of ['harbor', 'cove', 'harbor']) {
    const key = name + '/' + (name === 'harbor' ? 'a' : 'b').repeat(64) + '/graph_manifest.json';
    for (const item of analyticsCases) {
      const response = await h.ask(name, item);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { key });
      assert.deepEqual(h.calls.at(-1), {
        key,
        path: '/' + name + '/graph/' + item.path,
        body: item.cap === 'graph_four_cycle' ? { ...item.body, limit: 100 } : item.body,
      });
    }
  }
  h.dispose();
  assert.deepEqual(h.disposed, ['handler', 'engine']);
});

test('the block adapter requires shards and respects explicit capability limits', async () => {
  const h = blockHarness();
  const legacy = h.manifests.get('harbor')!;
  delete legacy.planes.graph!.blockShards;
  assert.deepEqual((await (await h.ask('harbor')).json()).capabilities, [
    'graph_paths',
    'graph_hodge_cut',
    'graph_sheaf_audit',
  ]);
  assert.equal((await h.ask('harbor', analyticsCases[0])).status, 501);
  legacy.capabilities.push('graph_sparql');
  assert.equal((await h.ask('harbor', analyticsCases[0])).status, 501);
  h.manifests.get('cove')!.capabilities.push('graph_four_cycle');
  assert.equal((await h.ask('cove', analyticsCases[0])).status, 501);
  assert.equal(h.calls.length, 0);
  const unavailable = { graphPaths: async () => ({}), capabilities: [] };
  assert.equal(
    withBlockGraph(unavailable, () => assert.fail('disabled engine')),
    unavailable,
  );
  assert.equal(withBlockGraph(unavailable), unavailable);
});

test('the block adapter maps refused, unsupported and failed handler responses to Worker problems', async () => {
  const h = blockHarness();
  for (const [upstream, expected, problem] of [
    [400, 400, 'question'],
    [403, 403, 'unsupported'],
    [404, 404, 'missing'],
    [501, 501, 'unsupported'],
    [504, 504, 'interrupted'],
    [500, 503, 'broken'],
  ] as const) {
    h.setStatus(upstream);
    const response = await h.ask('harbor', analyticsCases[0]);
    assert.equal(response.status, expected);
    assert.deepEqual(
      await response.json(),
      upstream === 403 ? { problem, code: 'disclosure_refused' } : { problem },
    );
  }
  assert.equal(h.calls.length, 6);
});

test('an expired capability refresh survives cancellation by either waiting search', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const h = createV2Harness();
  let probes = 0;
  let resume!: () => void;
  const stalled = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const engine = new RowSearch(noFallbackSearch, undefined, async (url, init) => {
    if (String(url).endsWith('/capabilities') && ++probes > 1) {
      await stalled;
      init?.signal?.throwIfAborted();
    }
    return h.fetcher(url, init);
  });
  const run = (signal?: AbortSignal) =>
    engine.search(
      { query: 'icebreaker hull', dataset: 'vessels' },
      { snapshot: harborSnapshot(), signal },
    );
  const expected = await run();
  now += LIMITS.maxStaleMs;
  const first = new AbortController();
  const last = new AbortController();
  const cancelled = run(first.signal);
  const waiting = run();
  const joined = run(last.signal);
  last.abort();
  await assert.rejects(joined, { name: 'AbortError' });
  first.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  resume();
  assert.deepEqual(await waiting, expected);
  assert.equal(probes, 4);
});

test('/api/graph validates the per-edge cap before storage and only exposes a disclosed node label', async () => {
  const sent: Record<string, unknown>[] = [];
  const h = createV2Harness({
    graphNeighbors: async (_b, _m, request) => {
      sent.push(request);
      return {
        catalog: contract.bucket_manifest.catalog,
        neighbors: [
          {
            ...contract.wire_examples.graph_neighbors_response.neighbors[0],
            target: { dataset: 'berths', key: ['OSL', 14], label: '  ' + '⚓'.repeat(130) + '  ' },
          },
        ],
      };
    },
  });
  const berth = h.manifest.planes.graph!.nodeTables.find((node) => node.dataset === 'berths')!;
  berth.label = 'status';
  for (const extra of [
    { maxPerEdgeType: 0 },
    { maxPerEdgeType: 101 },
    { maxPerEdgeType: 1.1 },
    { maxPerEdgeType: true },
    { maxPerEdgeType: 2, cursor: 'next' },
    { maxPerEdgeType: 2, unknown: true },
  ]) {
    const body = { node: vessel, ...extra };
    assert.equal((await askGraph('neighbors', body, h.fetcher)).status, 400);
    assert.equal(
      (
        await h.fetcher('https://index.example/harbor/graph/neighbors', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status,
      400,
    );
  }
  assert.equal(
    (await askGraph('paths', { start: vessel, maxPerEdgeType: 1 }, h.fetcher)).status,
    400,
  );
  assert.equal(h.getManifestReads(), 0);
  const get = async (opts: Parameters<typeof harborSnapshot>[0], maxPerEdgeType = 2) => {
    const snap = harborSnapshot(opts);
    const graphIndex = structuredClone(contract.federation_offers.graphIndex[0]);
    graphIndex.nodeTables.find((node: { dataset: string }) => node.dataset === 'berths').label =
      'status';
    snap.catalog.extensions = {
      ...snap.catalog.extensions,
      [CATALOG_INDEX_OFFERS_EXT]: { graphIndex },
    };
    const res = await askGraph(
      'neighbors',
      { node: vessel, maxPerEdgeType },
      h.fetcher,
      async () => snap,
    );
    assert.equal(res.status, 200);
    return (await res.json()).neighbors;
  };
  assert.equal((await get({}, 100))[0].target.label, '⚓'.repeat(120));
  assert.equal(sent[0]!.maxPerEdgeType, 100);
  assert.equal(Object.hasOwn(sent[0]!, 'cursor'), false);
  assert.equal('label' in (await get({ withhold: { berths: ['status'] } }))[0].target, false);
  assert.deepEqual(await get({ withholdDatasets: ['berths'] }), []);
  assert.equal(sent.length, 3);
});

test('legacy block graphs with extended metadata only advertise executable analytics', async () => {
  const h = blockHarness();
  h.manifests.get('harbor')!.planes.graph!.hasExtMeta = true;
  const caps = (await (await h.ask('harbor')).json()).capabilities;
  assert.equal(caps.includes('graph_sparql'), false);
  assert.equal(caps.includes('graph_four_cycle'), true);
  assert.equal((await h.ask('harbor', analyticsCases[0])).status, 501);
  h.dispose();
});

test('paths carry engine policy evidence without accepting a reply-selected label column', async () => {
  for (const enforced of [true, false, undefined]) {
    const h = createV2Harness({
      graphPaths: async () => {
        const answer = structuredClone(contract.wire_examples.graph_paths_response);
        answer.paths[0].hops[0].target.label = 'untrusted label';
        return {
          ...answer,
          labelColumns: { berths: 'status' },
          metadata: { fsgxPolicy: { enforced, blockConduitTransit: true }, privateNote: 'hidden' },
        };
      },
    });
    const result = await askGraph('paths', { start: vessel, fsgxPolicy: defaultPolicy }, h.fetcher);
    assert.equal(result.status, 200);
    const value = await result.json();
    assert.deepEqual(
      value.metadata,
      enforced === undefined ? undefined : { fsgxPolicy: { enforced, blockConduitTransit: true } },
    );
    assert.doesNotMatch(JSON.stringify(value), /untrusted label|privateNote/);
  }
});

test('paths retain public enforcement evidence from a full engine policy receipt', async () => {
  const fsgxPolicy = {
    enforced: true,
    blockConduitTransit: true,
    allowConduitEndpoints: true,
    excludeSentinels: true,
    explicitExcludeSentinels: null,
    explicitRejectPositive: false,
    minSentinelCode: null,
    maxSentinelCode: null,
    requiredFlagsMask: 0,
    forbiddenFlagsMask: 0,
    neverTraverseMask: 0,
    queryStartDay: null,
    queryEndDay: null,
    includePossibleOverlap: false,
    useFsgxWeights: false,
  };
  const h = createV2Harness({
    graphPaths: async () => ({
      ...structuredClone(contract.wire_examples.graph_paths_response),
      metadata: { fsgxPolicy },
    }),
  });
  const result = await askGraph('paths', { start: vessel, fsgxPolicy: defaultPolicy }, h.fetcher);
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).metadata.fsgxPolicy, {
    enforced: true,
    blockConduitTransit: true,
    allowConduitEndpoints: true,
    excludeSentinels: true,
    requiredFlagsMask: 0,
    forbiddenFlagsMask: 0,
    neverTraverseMask: 0,
    includePossibleOverlap: false,
    useFsgxWeights: false,
  });
});

test('different invalid SHA pins share a cooldown and stale manifests refresh once', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const h = createV2Harness();
  const work: Promise<unknown>[] = [];
  const ask = (sha?: string) =>
    h.worker.fetch(
      new Request('https://index.example/harbor/capabilities', {
        headers: sha ? { 'x-ddk-catalog-sha256': sha } : {},
      }),
      { ROW_SEARCH_BUCKET: h.bucket },
      { waitUntil: (p: Promise<unknown>) => work.push(p) },
    );
  assert.equal((await ask()).status, 200);
  for (const char of ['e', 'f', 'd', 'b']) assert.equal((await ask(char.repeat(64))).status, 409);
  assert.equal(h.getManifestReads(), 2);
  now += 5000;
  assert.equal((await ask('e'.repeat(64))).status, 409);
  assert.equal(h.getManifestReads(), 3);
  now += 30000;
  await Promise.all([ask(), ask()]);
  await Promise.all(work);
  assert.equal(work.length, 1);
  assert.equal(h.getManifestReads(), 4);
});

test('LRU retirement defers disposal until a blocked engine request finishes', async () => {
  let start!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const closed: string[] = [];
  const worker = searchGraphWorker(
    {},
    {
      createEngineForEnv({ catalogRootPrefix }) {
        return {
          async graphNeighbors() {
            start();
            await blocked;
            assert.deepEqual(closed, []);
            return contract.wire_examples.graph_neighbors_response;
          },
          dispose() {
            closed.push(catalogRootPrefix!);
          },
        };
      },
    },
  );
  const { bucket } = createV2Harness();
  const ask = (prefix: string, block = false) =>
    worker.fetch(
      new Request(
        'https://index.example/harbor/' + (block ? 'graph/neighbors' : 'capabilities'),
        block ? { method: 'POST', body: JSON.stringify({ node: vessel }) } : {},
      ),
      { ROW_SEARCH_BUCKET: bucket, CATALOG_ROOT_PREFIX: prefix },
      {},
    );
  const pending = ask('busy', true);
  await entered;
  for (let i = 0; i < 8; i++) assert.equal((await ask('other-' + i)).status, 200);
  assert.deepEqual(closed, []);
  resume();
  assert.equal((await pending).status, 200);
  assert.deepEqual(closed, ['busy']);
});

test('POST /<catalog>/graph/hodge-cut validates raw/directed schemas, fails closed on audience_scope, gates capabilities, and allowlists results', async () => {
  const validRawBody = {
    mode: 'raw',
    nodes: 3,
    edges: [
      { u: 0, v: 1, flow: 1.0, weight: 1.0 },
      { u: 1, v: 2, flow: 1.0, weight: 1.0 },
      { u: 2, v: 0, flow: 1.0, weight: 1.0 },
    ],
    method: 'auto',
    top_k: 2,
  };
  const validDirectedBody = {
    mode: 'directed',
    nodes: 2,
    edges: [{ src: 0, dst: 1, weight_q16: 65535, is_conflict: true }],
    method: 'exact',
    top_k: 0,
    audience_scope: 'public',
  };
  const validHodgeResult = {
    total_energy: 3.0,
    cyclic_energy: 3.0,
    frustration_energy: 3.0,
    cyclic_fraction: 1.0,
    method_used: 'exact_cholesky',
    warnings: ['cycle tie'],
    cuts: [
      {
        edge_idx: 0,
        u: 0,
        v: 1,
        leverage: 0.67,
        energy_drop: 1.0,
        drop_fraction: 0.33,
      },
    ],
  };

  const calls: Record<string, unknown>[] = [];
  const h = createV2Harness({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async (_bucket, _manifest, body) => {
      calls.push(body);
      return { ...validHodgeResult, internalNote: 'omit' };
    },
  });
  h.manifest.capabilities.push('graph_hodge_cut');
  h.manifest.planes.graph!.nodeTables[0]!.edgeColumns = ['name'];

  const postHodge = (fetcher: typeof fetch, body: unknown) =>
    fetcher('https://index.example/harbor/graph/hodge-cut', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  // Capabilities advertises graph_hodge_cut only when both engine and manifest support it.
  const capsRes = await h.fetcher('https://index.example/harbor/capabilities');
  assert.deepEqual((await capsRes.json()).capabilities, ['graph_hodge_cut']);

  // Happy path: raw and directed modes.
  for (const body of [validRawBody, validDirectedBody]) {
    const res = await postHodge(h.fetcher, body);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).method_used, 'exact_cholesky');
  }
  assert.deepEqual(calls, [validRawBody, validDirectedBody]);

  // Empty node/edge input is allowed.
  const emptyRes = await postHodge(h.fetcher, {
    mode: 'raw',
    nodes: 0,
    edges: [],
    method: 'jl',
    top_k: 1,
  });
  assert.equal(emptyRes.status, 200);

  // Through GraphQueryClient, publicGraphResult strictly allowlists keys and rejects malformed responses.
  const client = new GraphQueryClient({ fetchImpl: h.fetcher, baseUrl: 'https://index.example' });
  const projected = await client.analytics('graph_hodge_cut', validRawBody, {
    snapshot: harborSnapshot(),
    audience: 'public',
  });
  assert.deepEqual(projected, {
    catalog: h.manifest.catalog,
    catalogSha256: h.manifest.catalogSha256,
    ...validHodgeResult,
  });
  assert.equal(
    publicGraphResult('graph_hodge_cut', { ...validHodgeResult, internalNote: 'drop' })
      ?.internalNote,
    undefined,
  );
  for (const badResult of [
    { ...validHodgeResult, frustration_energy: 2.0 },
    { ...validHodgeResult, method_used: 'svd' },
    { ...validHodgeResult, warnings: [123] },
    { ...validHodgeResult, warnings: ['x'.repeat(513)] },
    {
      ...validHodgeResult,
      cuts: [{ edge_idx: 0, u: 1, v: 1, leverage: 0.1, energy_drop: 0.1, drop_fraction: 0.1 }],
    },
    {
      ...validHodgeResult,
      cuts: [{ edge_idx: 32768, u: 0, v: 1, leverage: 0.1, energy_drop: 0.1, drop_fraction: 0.1 }],
    },
  ]) {
    assert.equal(publicGraphResult('graph_hodge_cut', badResult), undefined);
  }

  // Fresh harness to prove 403 and 400 fail closed before any R2 manifest read.
  const guard = createV2Harness({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async () => validHodgeResult,
  });
  guard.manifest.capabilities.push('graph_hodge_cut');
  assert.equal(guard.getManifestReads(), 0);

  const refused = await postHodge(guard.fetcher, {
    ...validRawBody,
    audience_scope: 'enclave_private',
  });
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { problem: 'unsupported', code: 'disclosure_refused' });

  for (const badBody of [
    { ...validRawBody, extraField: true },
    { ...validRawBody, nodes: 4097 },
    { ...validRawBody, nodes: 0 },
    { ...validRawBody, top_k: -1 },
    { ...validRawBody, method: 'cg' },
    { ...validRawBody, edges: [{ u: 0, v: 3, flow: 1, weight: 1 }] },
    { ...validRawBody, edges: [{ u: 0, v: 1, flow: 1, weight: -0.1 }] },
    { ...validRawBody, edges: [{ u: 0, v: 1, flow: 1 }] },
    { ...validRawBody, edges: [{ u: 0, v: 1, flow: 1, weight: 1, extra: 2 }] },
    { ...validRawBody, edges: [{ src: 0, dst: 1, weight_q16: 1, is_conflict: false }] },
    { ...validDirectedBody, edges: [{ src: 0, dst: 1, weight_q16: 65536, is_conflict: true }] },
    { ...validDirectedBody, edges: [{ src: 0, dst: 1, weight_q16: 10, is_conflict: 'yes' }] },
    { ...validDirectedBody, edges: [{ u: 0, v: 1, flow: 1, weight: 1 }] },
  ]) {
    assert.equal(
      (await postHodge(guard.fetcher, badBody)).status,
      400,
      `expected 400 for ${JSON.stringify(badBody)}`,
    );
  }
  assert.equal(guard.getManifestReads(), 0);

  // 501 when engine.graphHodgeCut is absent even if manifest declares it.
  const noEngine = createV2Harness({ capabilities: ['graph_hodge_cut'] });
  noEngine.manifest.capabilities.push('graph_hodge_cut');
  assert.equal((await postHodge(noEngine.fetcher, validRawBody)).status, 501);
  assert.deepEqual(
    (await (await noEngine.fetcher('https://index.example/harbor/capabilities')).json())
      .capabilities,
    [],
  );

  // Public v2 graph manifest auto-advertises graph_hodge_cut whenever engine exposes graphHodgeCut,
  // even when manifest.capabilities predates graph_hodge_cut.
  const noManifest = createV2Harness({
    capabilities: ['graph_paths', 'graph_hodge_cut'],
    graphPaths: async () => ({}),
    graphHodgeCut: async () => validHodgeResult,
  });
  noManifest.manifest.planes.graph!.blockShards = {
    format: 'graph_block_shards_v1',
    shards: [],
  } as never;
  const liveCaps = (
    await (await noManifest.fetcher('https://index.example/harbor/capabilities')).json()
  ).capabilities;
  assert.equal(liveCaps.includes('graph_hodge_cut'), true);
  assert.equal((await postHodge(noManifest.fetcher, validRawBody)).status, 200);

  // Explicit engine.capabilities omitting graph_hodge_cut, v1 manifest, missing planes.graph,
  // and non-public manifest must NOT advertise or serve graph_hodge_cut.
  const capOmitted = createV2Harness({
    capabilities: ['graph_paths'],
    graphPaths: async () => ({}),
    graphHodgeCut: async () => validHodgeResult,
  });
  assert.equal(
    (
      await (await capOmitted.fetcher('https://index.example/harbor/capabilities')).json()
    ).capabilities.includes('graph_hodge_cut'),
    false,
  );
  assert.equal((await postHodge(capOmitted.fetcher, validRawBody)).status, 501);

  const noGraphPlane = createV2Harness({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async () => validHodgeResult,
  });
  delete noGraphPlane.manifest.planes.graph;
  assert.equal(
    (
      await (await noGraphPlane.fetcher('https://index.example/harbor/capabilities')).json()
    ).capabilities.includes('graph_hodge_cut'),
    false,
  );
  assert.equal((await postHodge(noGraphPlane.fetcher, validRawBody)).status, 501);

  const v1Worker = searchGraphWorker({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async () => validHodgeResult,
  });
  const v1Bucket = {
    async get(key: string) {
      if (key === 'harbor/current.json') {
        return {
          json: async () => ({
            schema_version: 'ddk-row-search-v1',
            catalog: 'urn:harbor',
            tables: [],
          }),
        };
      }
      return null;
    },
  };
  assert.equal(
    (
      await (
        await v1Worker.fetch(
          new Request('https://index.example/harbor/capabilities'),
          { ROW_SEARCH_BUCKET: v1Bucket },
          {},
        )
      ).json()
    ).capabilities.includes('graph_hodge_cut'),
    false,
  );
  assert.equal(
    (
      await v1Worker.fetch(
        new Request('https://index.example/harbor/graph/hodge-cut', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(validRawBody),
        }),
        { ROW_SEARCH_BUCKET: v1Bucket },
        {},
      )
    ).status,
    501,
  );

  // Request-scope and non-public-manifest negative controls fail closed with 403 disclosure_refused.
  const scopeGuard = createV2Harness({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async () => validHodgeResult,
  });
  assert.equal(
    (
      await scopeGuard.worker.fetch(
        new Request('https://index.example/harbor/graph/hodge-cut', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-audience-scope': 'enclave_private',
          },
          body: JSON.stringify(validRawBody),
        }),
        { ROW_SEARCH_BUCKET: scopeGuard.bucket },
        {},
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await scopeGuard.worker.fetch(
        new Request('https://index.example/harbor/graph/hodge-cut?audience_scope=enclave_private', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(validRawBody),
        }),
        { ROW_SEARCH_BUCKET: scopeGuard.bucket },
        {},
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await scopeGuard.worker.fetch(
        new Request('https://index.example/harbor/graph/hodge-cut', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(validRawBody),
        }),
        { ROW_SEARCH_BUCKET: scopeGuard.bucket, AUDIENCE_SCOPE: 'enclave_private' },
        {},
      )
    ).status,
    403,
  );
  assert.equal(scopeGuard.getManifestReads(), 0);

  const privateManifest = createV2Harness({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async () => validHodgeResult,
  });
  (privateManifest.manifest as unknown as Record<string, unknown>).audienceScope =
    'enclave_private';
  const privCaps = await privateManifest.fetcher('https://index.example/harbor/capabilities');
  assert.equal(privCaps.status, 403);
  assert.deepEqual(await privCaps.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  assert.equal((await postHodge(privateManifest.fetcher, validRawBody)).status, 403);

  // JSON Schema items.oneOf rejects malformed edges directly (even before validAnalytics).
  const hodgeTool = graphAnalytics.find((t) => t.capability === 'graph_hodge_cut')!;
  assert.equal(validateJsonSchema(hodgeTool.schema, validRawBody), true);
  assert.equal(validateJsonSchema(hodgeTool.schema, validDirectedBody), true);
  assert.equal(
    validateJsonSchema(hodgeTool.schema, {
      ...validRawBody,
      edges: [{ u: 0, v: 1, flow: 1.5 }],
    }),
    false,
  );
  assert.equal(
    validateJsonSchema(hodgeTool.schema, {
      ...validRawBody,
      edges: [{ u: 0, v: 1, flow: 1.5, weight: -1 }],
    }),
    false,
  );

  // CachedQuery caches graph_hodge_cut across repeat requests (MISS then HIT, 1 engine call).
  let cachedEngineCalls = 0;
  const cacheManifest: SearchGraphManifestV2 = {
    ...h.manifest,
    capabilities: ['graph_paths'],
  };
  const cacheBucket = {
    async get(key: string) {
      return key === 'harbor/current.json' ? { json: async () => cacheManifest } : null;
    },
  };
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async () => {
      cachedEngineCalls += 1;
      return validHodgeResult;
    },
  });
  const cacheStore = new Map<string, Response>();
  const cacheEnv = { ROW_SEARCH_BUCKET: cacheBucket };
  const cacheCtx = {
    exports: {
      CachedQuery: ({ props }: { props: CachedQueryProps }) => ({
        fetch: async (req: Request) => {
          const hit = cacheStore.get(req.url);
          if (hit) {
            const headers = new Headers(hit.headers);
            headers.set('cf-cache-status', 'HIT');
            return new Response(hit.clone().body, { status: hit.status, headers });
          }
          const res = await entrypoints.cachedQueryFetch(req, cacheEnv, { props });
          cacheStore.set(req.url, res.clone());
          const headers = new Headers(res.headers);
          headers.set('cf-cache-status', 'MISS');
          return new Response(res.clone().body, { status: res.status, headers });
        },
      }),
    },
  };
  const askCached = () =>
    entrypoints.fetch(
      new Request('https://index.example/harbor/graph/hodge-cut', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validRawBody),
      }),
      cacheEnv,
      cacheCtx,
    );
  const missRes = await askCached();
  const hitRes = await askCached();
  assert.equal(missRes.status, 200);
  assert.equal(missRes.headers.get('x-row-search-cache'), 'MISS');
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers.get('x-row-search-cache'), 'HIT');
  assert.equal(cachedEngineCalls, 1);

  // withBlockGraph bridges graph_hodge_cut onto the staged block handler and forwards manifest key.
  const bh = blockHarness();
  assert.equal(
    (await (await bh.ask('harbor')).json()).capabilities.includes('graph_hodge_cut'),
    true,
  );
  const blockHodge = await bh.ask('harbor', {
    cap: 'graph_hodge_cut',
    path: 'hodge-cut',
    body: validRawBody,
    answer: validHodgeResult,
  } as never);
  assert.equal(blockHodge.status, 200);
  assert.equal(bh.calls.at(-1)?.path, '/harbor/graph/hodge-cut');
  bh.dispose();
});

test('/api/graph and /api/mcp unwrap exact-number { $number } floats for raw graph_hodge_cut requests and keep invalid objects 400', async () => {
  const received: Record<string, unknown>[] = [];
  const hodgeResult = {
    total_energy: 2.25,
    cyclic_energy: 0.25,
    frustration_energy: 0.25,
    cyclic_fraction: 0.11,
    method_used: 'exact_cholesky',
    warnings: [],
    cuts: [{ edge_idx: 0, u: 0, v: 1, leverage: 0.5, energy_drop: 0.25, drop_fraction: 1.0 }],
  };
  const h = createV2Harness({
    capabilities: ['graph_hodge_cut'],
    graphHodgeCut: async (_bucket, _manifest, body) => {
      received.push(body);
      return hodgeResult;
    },
  });
  h.manifest.planes.graph!.nodeTables[0]!.edgeColumns = ['name'];

  const fractionalBody = {
    mode: 'raw',
    nodes: 2,
    edges: [{ u: 0, v: 1, flow: 1.5, weight: 0.25 }],
    method: 'auto',
    top_k: 1,
  };

  // 1. /api/graph POST goes through http.ts::body() -> { $number: "1.5" } / { $number: "0.25" }.
  const graphRes = await askGraph('hodge-cut', fractionalBody, h.fetcher);
  assert.equal(graphRes.status, 200);
  assert.equal((await graphRes.json()).total_energy, 2.25);
  assert.deepEqual(received.at(-1), fractionalBody);

  // Invalid extra property alongside $number stays 400.
  const badGraphRes = await askGraph(
    'hodge-cut',
    {
      ...fractionalBody,
      edges: [{ u: 0, v: 1, flow: { $number: '1.5', extra: 1 }, weight: 0.25 }],
    },
    h.fetcher,
  );
  assert.equal(badGraphRes.status, 400);

  // 2. /api/mcp POST also goes through http.ts::body() -> { $number: "1.5" } / { $number: "0.25" }.
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      env: { DDK_ROW_SEARCH_URL: 'https://index.example' },
      catalogService: {
        list: async () => assert.fail('unexpected list'),
        snapshot: async () => harborSnapshot(),
      } as never,
      fetchImpl: h.fetcher,
    }),
  );
  try {
    const mcpOk = await mcpPost({
      request: new Request('https://viewer.example/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'catalog_graph_hodge_cut',
            arguments: { catalogId: 'harbor', ...fractionalBody },
          },
        }),
      }),
      locals: {},
    } as never);
    assert.equal(mcpOk.status, 200);
    const mcpPayload = (await mcpOk.json()) as {
      result?: { isError?: boolean; structuredContent?: { total_energy?: number } };
    };
    assert.equal(mcpPayload.result?.isError, undefined);
    assert.equal(mcpPayload.result?.structuredContent?.total_energy, 2.25);
    assert.deepEqual(received.at(-1), fractionalBody);

    // Directed mode never unwraps weight_q16, and extra keys on $number fail closed.
    for (const badArgs of [
      {
        ...fractionalBody,
        edges: [{ u: 0, v: 1, flow: { $number: '1.5', extra: 1 }, weight: 0.25 }],
      },
      {
        mode: 'directed',
        nodes: 2,
        edges: [{ src: 0, dst: 1, weight_q16: 1.5, is_conflict: true }],
        method: 'exact',
        top_k: 1,
      },
    ]) {
      const mcpBad = await mcpPost({
        request: new Request('https://viewer.example/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'catalog_graph_hodge_cut',
              arguments: { catalogId: 'harbor', ...badArgs },
            },
          }),
        }),
        locals: {},
      } as never);
      const badPayload = (await mcpBad.json()) as {
        error?: { code?: number };
        result?: { isError?: boolean };
      };
      assert.equal(Boolean(badPayload.error || badPayload.result?.isError), true);
    }
  } finally {
    setTestPlatformContainer(undefined);
  }
  assert.equal(received.length, 2);
});

test('ddk-yp0g P0-3: ExactResolveClient.resolve enforces visibility_rank == 0 fail-closed', async () => {
  const snap = harborSnapshot();
  snap.definitions = {
    entities: {
      properties: ['entity_id', 'canonical_name', 'visibility_rank'].map((name) => ({
        name,
        logicalType: name === 'visibility_rank' ? 'integer' : 'string',
      })),
    },
  } as unknown as typeof snap.definitions;
  snap.catalog.datasets.push({
    ...snap.catalog.datasets[0]!,
    id: 'urn:entities',
    alias: 'entities',
  });
  snap.catalog.versions.push({
    ...snap.catalog.versions[0]!,
    id: 'v1',
    dataset: 'entities',
  });
  const ext = (snap.catalog.extensions ??= {}) as Record<string, unknown>;
  const assembly = ((ext['urn:ddk:catalog:assembly'] as Record<string, unknown> | undefined) ??
    {}) as Record<string, unknown>;
  const paths = ((assembly.disclosedDefinitionPaths as Record<string, unknown> | undefined) ??
    {}) as Record<string, unknown>;
  ext['urn:ddk:catalog:assembly'] = {
    ...assembly,
    disclosedDefinitionPaths: {
      ...paths,
      entities: ['entity_id', 'canonical_name', 'visibility_rank'].map((field) => [{ field }]),
    },
  };
  const client = new ExactResolveClient({
    fetchImpl: async (url) => {
      if (String(url).includes('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: snap.catalog.id,
          capabilities: ['exact_resolve'],
        });
      }
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: snap.catalog.id,
        tables: [
          {
            dataset: 'entities',
            datasetId: 'urn:entities',
            versionId: 'v1',
            key: ['entity_id'],
            lookupIndexes: [
              {
                name: 'by_entity_id',
                fields: ['entity_id'],
                keyEncoding: 'raw',
                cardinality: 'one-to-one',
              },
            ],
            payloadFields: ['entity_id', 'canonical_name', 'visibility_rank'],
            suggestFilters: { visibility_rank: ['0'] },
          },
        ],
        matches: [
          {
            dataset: 'entities',
            primaryKey: ['e0'],
            payload: { entity_id: 'e0', canonical_name: 'Public Co', visibility_rank: 0 },
          },
          {
            dataset: 'entities',
            primaryKey: ['e1'],
            payload: { entity_id: 'e1', canonical_name: 'Hidden Co', visibility_rank: 1 },
          },
          {
            dataset: 'entities',
            primaryKey: ['e2'],
            payload: { entity_id: 'e2', canonical_name: 'Unstamped Co' },
          },
        ],
        more: false,
        unread: false,
      });
    },
  });
  const out = await client.resolve(
    { catalogId: snap.id, dataset: 'entities', indexName: 'by_entity_id', key: 'e0', limit: 10 },
    { snapshot: snap },
  );
  assert.deepEqual(
    (out.matches as Array<{ primaryKey: string[] }>).map((m) => m.primaryKey),
    [['e0']],
  );
});
