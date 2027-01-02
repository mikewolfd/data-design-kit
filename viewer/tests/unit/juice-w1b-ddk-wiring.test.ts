/** Tests for Wave 1B DDK v2 wiring: search_fields, queryVector/queryVectorSpace, /api/passages, 403-before-400, and UI states. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FacetPanelView, toggleFacetValue } from '../../src/components/screens/RowFacets';
import {
  NeighborsAnswerView,
  ResolveAnswerView,
} from '../../src/components/screens/RowNeighborsPanel';
import type { SearchGraphManifestV2 } from '../../search-server/rows';
import { searchGraphWorker, type SearchGraphWorkerEngine } from '../../search-server/serve';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  isValidPassagesBody,
  normalizeFloatFields,
  searchFieldTextColumns,
} from '../../src/lib/search-params';
import { PUBLIC_CORS_PATHS } from '../../src/server/http';
import { POST as facetsPost } from '../../src/pages/api/facets';
import { POST as graphPost } from '../../src/pages/api/graph';
import { POST as passagesPost } from '../../src/pages/api/passages';
import { POST as resolvePost } from '../../src/pages/api/resolve';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import { disclosedExactKeyMetadata } from '../../src/server/graph-query';
import type { SearchEnginePort } from '../../src/server/ports';
import { RowSearch, workerErrorFromStatus } from '../../src/server/row-search';
import { ASSEMBLY } from '../../src/server/shared';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const contract = JSON.parse(
  readFileSync(resolve(ROOT, 'examples/search-graph-v2-wire.json'), 'utf8'),
);

const vector512 = Array.from({ length: 512 }, (_, i) =>
  Number((Math.sin(i + 1) * 0.5).toFixed(12)),
);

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

function harborSnapshot(
  opts: {
    withhold?: Record<string, string[]>;
    withholdDatasets?: string[];
    catalogSha256?: string;
    rowSearchUrl?: string;
  } = {},
): CatalogSnapshot {
  const tables = [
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
      cols: ['port_code', 'berth_number', 'status'],
      key: ['port_code', 'berth_number'],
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
    capabilities: { read: true, structuredRead: true, query: false, search: true },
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
      identities: tables.map(({ alias, key }) => ({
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
      relationships: [],
      products: [],
      extensions: { [ASSEMBLY]: { disclosedDefinitionPaths } },
    },
    rowSearchUrl: opts.rowSearchUrl ?? 'https://index.example/harbor',
    exactKeyUrl: 'https://index.example/harbor',
    graphIndexUrl: 'https://index.example/harbor',
  } as unknown as CatalogSnapshot;
}

function createHarness(
  overrides: Partial<SearchGraphWorkerEngine> = {},
  manifestMutate?: (m: SearchGraphManifestV2) => void,
) {
  let manifestReads = 0;
  let lastSearchReq: Record<string, unknown> | undefined;
  let lastFacetsReq: Record<string, unknown> | undefined;
  let lastPassagesReq: Record<string, unknown> | undefined;
  const manifest = structuredClone(contract.bucket_manifest) as SearchGraphManifestV2;
  manifestMutate?.(manifest);
  const engine: SearchGraphWorkerEngine = {
    capabilities: [...manifest.capabilities],
    searchV2: async (_bucket, _manifest, req) => {
      lastSearchReq = req;
      return contract.wire_examples.search_v2_response;
    },
    facets: async (_bucket, _manifest, req) => {
      lastFacetsReq = req;
      return {
        ...contract.wire_examples.facets_response,
        queryConditioned: true,
        matchedDocIds: 100,
        matchedComplete: false,
        unavailableShards: 1,
        facetStats: {
          vessel_class: { presentCount: 90, missingCount: 10, valuesComplete: false },
          attribution_group: { presentCount: 5, missingCount: 95, valuesComplete: true },
        },
        facets: {
          ...contract.wire_examples.facets_response.facets,
          attribution_group: [{ value: 'internal', count: 5 }],
        },
      };
    },
    searchPassages: async (_bucket, _manifest, req) => {
      lastPassagesReq = req;
      return {
        docs: [{ docId: 7, score: 0.91, visibility_rank: 0 }],
        telemetry: { totalSubrequests: 2 },
      };
    },
    ...overrides,
  };
  const worker = searchGraphWorker(engine);
  const bucket = {
    get: async (key: string) => {
      if (key === 'harbor/current.json') {
        manifestReads += 1;
        return { json: async () => manifest };
      }
      return null;
    },
  };
  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return worker.fetch(req, { ROW_SEARCH_BUCKET: bucket }, {});
  };
  return {
    fetcher,
    manifest,
    getManifestReads: () => manifestReads,
    getLastSearchReq: () => lastSearchReq,
    getLastFacetsReq: () => lastFacetsReq,
    getLastPassagesReq: () => lastPassagesReq,
  };
}

async function withApiContainer(
  fetcher: typeof fetch,
  snapshotFn: () => Promise<CatalogSnapshot>,
  run: () => Promise<void>,
) {
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      env: { DDK_ROW_SEARCH_URL: 'https://index.example' },
      catalogService: { snapshot: snapshotFn } as never,
      fetchImpl: fetcher,
    }),
  );
  try {
    await run();
  } finally {
    setTestPlatformContainer(undefined);
  }
}

const jsonPost = (url: string, body: unknown) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('serve.ts forwards search_fields, queryVector, and queryVectorSpace and rejects malformed payloads', async () => {
  const h = createHarness();
  const sf = {
    text: ['summary'],
    include_title: true,
    include_identifiers: false,
    by_source: {
      vessels: { text: ['summary'], include_title: true, include_identifiers: false },
    },
  };
  const sOk = await h.fetcher(
    jsonPost('https://index.example/harbor/search', {
      query: 'icebreaker',
      mode: 'hybrid',
      dataset: 'vessels',
      search_fields: sf,
      queryVector: vector512,
      queryVectorSpace: { encoderModel: '@example/embedder-mrl', dim: 512, metric: 'cosine' },
    }),
  );
  assert.equal(sOk.status, 200);
  assert.deepEqual(h.getLastSearchReq()?.search_fields, sf);
  assert.deepEqual(h.getLastSearchReq()?.queryVector, vector512);
  assert.deepEqual(h.getLastSearchReq()?.queryVectorSpace, {
    encoderModel: '@example/embedder-mrl',
    dim: 512,
    metric: 'cosine',
  });

  const fOk = await h.fetcher(
    jsonPost('https://index.example/harbor/facets', {
      dataset: 'vessels',
      query: 'icebreaker',
      search_fields: sf,
    }),
  );
  assert.equal(fOk.status, 200);
  assert.deepEqual(h.getLastFacetsReq()?.search_fields, sf);

  // Negative controls: malformed search_fields (incl. own __proto__/constructor/prototype via JSON.parse),
  // queryVector, queryVectorSpace -> 400.
  for (const badBody of [
    { query: 'icebreaker', search_fields: [] },
    { query: 'icebreaker', search_fields: { bad_key: true } },
    { query: 'icebreaker', search_fields: { include_title: 'yes' } },
    { query: 'icebreaker', search_fields: { text: ['a', 'a'] } },
    { query: 'icebreaker', search_fields: { by_source: {} } },
    JSON.parse(
      '{"query":"icebreaker","search_fields":{"by_source":{"__proto__":{"include_title":true}}}}',
    ),
    { query: 'icebreaker', search_fields: { by_source: { constructor: { include_title: true } } } },
    { query: 'icebreaker', search_fields: { by_source: { prototype: { include_title: true } } } },
    {
      query: 'icebreaker',
      search_fields: { by_source: { vessels: { by_source: { vessels: {} } } } },
    },
    { query: 'icebreaker', queryVector: null },
    { query: 'icebreaker', queryVector: [] },
    { query: 'icebreaker', queryVector: [0, 0] },
    { query: 'icebreaker', queryVector: [1e39] },
    { query: 'icebreaker', queryVectorSpace: 'example-mrl-512-v1' },
    { query: 'icebreaker', queryVectorSpace: null },
    { query: 'icebreaker', queryVector: [0.5, 0.5], queryVectorSpace: {} },
    { query: 'icebreaker', queryVector: [0.5, 0.5], queryVectorSpace: { extra: 1 } },
    { query: 'icebreaker', queryVector: [0.5, 0.5], queryVectorSpace: { dim: 0 } },
  ]) {
    const res = await h.fetcher(jsonPost('https://index.example/harbor/search', badBody));
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
  assert.equal(
    (
      await h.fetcher(
        jsonPost('https://index.example/harbor/facets', {
          dataset: 'vessels',
          search_fields: { bad_key: true },
        }),
      )
    ).status,
    400,
  );
  // Oversized queryVector payload > 32 KiB returns 413.
  const hugeVector = Array.from({ length: 4000 }, (_, i) => Number((i + 1) * 0.001234567));
  assert.equal(
    (
      await h.fetcher(
        jsonPost('https://index.example/harbor/search', {
          query: 'icebreaker',
          mode: 'hybrid',
          queryVector: hugeVector,
        }),
      )
    ).status,
    413,
  );

  // Sparse-only/v1 fallback MUST return 501 (not silently drop search_fields or queryVector).
  const sparseOnly = createHarness({ searchV2: undefined, search: async () => [] });
  for (const body of [
    { query: 'icebreaker', search_fields: { include_title: true } },
    { query: 'icebreaker', queryVector: [0.5, 0.5] },
  ]) {
    const res = await sparseOnly.fetcher(jsonPost('https://index.example/harbor/search', body));
    assert.equal(res.status, 501, `expected 501 for ${JSON.stringify(body)}`);
  }
});

test('serve.ts enforces 403 disclosure_refused before 400 validation and R2 reads on every POST route', async () => {
  const h = createHarness();
  for (const path of [
    '/missing',
    '/missing/search',
    '/missing/passages/search',
    '/missing/facets',
    '/missing/resolve',
    '/missing/graph/neighbors',
    '/missing/graph/paths',
  ]) {
    for (const audiencePayload of [
      { audienceScope: 'enclave_private' },
      { audience_scope: 'enclave_private' },
    ]) {
      const res = await h.fetcher(jsonPost(`https://index.example${path}`, audiencePayload));
      assert.equal(res.status, 403, `${path} ${JSON.stringify(audiencePayload)}`);
      assert.equal(((await res.json()) as { code?: string }).code, 'disclosure_refused');
    }
  }
  assert.equal(h.getManifestReads(), 0);
});

test('serve.ts wires /suggest, /graph/audit, and /graph/witness-pack validation and returns 404 for unknown routes', async () => {
  const h = createHarness();
  for (const path of ['/harbor/suggest', '/harbor/graph/audit', '/harbor/graph/witness-pack']) {
    const res = await h.fetcher(jsonPost(`https://index.example${path}`, { query: 'test' }));
    assert.equal(res.status, 400, `expected 400 validation error for wired route ${path}`);
  }
  for (const path of ['/harbor/graph/unimplemented', '/harbor/unknown-route']) {
    const res = await h.fetcher(jsonPost(`https://index.example${path}`, { query: 'test' }));
    assert.equal(res.status, 404, `expected 404 for unimplemented ${path}`);
  }
});

test('RowSearch forwards search_fields, queryVector/queryVectorSpace, facet metadata, and enforces 32 KiB cap', async () => {
  const h = createHarness();
  const client = new RowSearch(noFallbackSearch, undefined, h.fetcher);
  const sf = { text: ['summary'], include_title: true, include_identifiers: false };
  const snap = harborSnapshot({ withhold: { vessels: ['attribution_group'] } });

  const searchOut = await client.search(
    {
      query: 'icebreaker',
      dataset: 'vessels',
      search_fields: sf,
      queryVector: vector512,
      queryVectorSpace: 'example-mrl-512-v1',
    },
    { snapshot: snap },
  );
  assert.ok(Array.isArray(searchOut.results));
  assert.equal(h.getLastSearchReq()?.mode, 'hybrid');
  assert.deepEqual(h.getLastSearchReq()?.search_fields, sf);
  assert.deepEqual(h.getLastSearchReq()?.queryVector, vector512);
  assert.equal(h.getLastSearchReq()?.queryVectorSpace, 'example-mrl-512-v1');

  // Facets forwards search_fields and keeps queryConditioned metadata while stripping withheld fields.
  const facetsOut = (await client.facets(
    { dataset: 'vessels', query: 'icebreaker', search_fields: sf },
    { snapshot: snap },
  )) as {
    queryConditioned?: boolean;
    matchedDocIds?: number;
    matchedComplete?: boolean;
    unavailableShards?: number;
    facets: Record<string, unknown>;
    facetStats?: Record<string, unknown>;
  };
  assert.deepEqual(h.getLastFacetsReq()?.search_fields, sf);
  assert.equal(facetsOut.queryConditioned, true);
  assert.equal(facetsOut.matchedDocIds, 100);
  assert.equal(facetsOut.matchedComplete, false);
  assert.equal(facetsOut.unavailableShards, 1);
  assert.ok('vessel_class' in facetsOut.facets);
  assert.equal('attribution_group' in facetsOut.facets, false);
  assert.ok(facetsOut.facetStats && 'vessel_class' in facetsOut.facetStats);
  assert.equal('attribution_group' in (facetsOut.facetStats ?? {}), false);

  // Negative controls in RowSearch.
  await assert.rejects(
    client.search({ query: 'icebreaker', queryVector: null as never }, { snapshot: snap }),
    { status: 400, code: 'invalid_search_request' },
  );
  await assert.rejects(
    client.search(
      { query: 'icebreaker', queryVectorSpace: 'example-mrl-512-v1' },
      { snapshot: snap },
    ),
    { status: 400, code: 'invalid_search_request' },
  );
  await assert.rejects(
    client.search(
      { query: 'icebreaker', search_fields: { unknown: true } as never },
      { snapshot: snap },
    ),
    { status: 400, code: 'invalid_search_request' },
  );
  const hugeVector = Array.from({ length: 4000 }, (_, i) => Number((i + 1) * 0.001234567));
  await assert.rejects(
    client.search({ query: 'icebreaker', queryVector: hugeVector }, { snapshot: snap }),
    { status: 413, code: 'invalid_search_request' },
  );
});

test('/api/search, /api/facets, and /api/passages enforce 403-before-400, validation, 32 KiB cap, and 501/409', async () => {
  assert.ok(PUBLIC_CORS_PATHS.has('/api/passages'));
  const h = createHarness(undefined, (m) => {
    m.planes.search![0]!.passages = { manifestKey: 'harbor/passages/manifest.json' };
  });
  let snapshots = 0;
  const countSnapshot = async () => {
    snapshots += 1;
    return harborSnapshot();
  };

  await withApiContainer(h.fetcher, countSnapshot, async () => {
    // 403 disclosure_refused strictly precedes missing catalogId (400) and snapshot reads.
    for (const [handler, url] of [
      [searchPost, 'https://viewer.example/api/search'],
      [facetsPost, 'https://viewer.example/api/facets'],
      [passagesPost, 'https://viewer.example/api/passages'],
    ] as const) {
      const res = await handler({
        request: jsonPost(url, { audienceScope: 'enclave_private' }),
        locals: {},
      } as never);
      assert.equal(res.status, 403, url);
      assert.equal((await res.json()).error.code, 'disclosure_refused');
    }
    assert.equal(snapshots, 0);

    // 32 KiB cap on /api/search and /api/passages triggers 413 before snapshot read.
    const hugeVector = Array.from({ length: 4000 }, (_, i) => Number((i + 1) * 0.001234567));
    for (const [handler, url] of [
      [searchPost, 'https://viewer.example/api/search'],
      [passagesPost, 'https://viewer.example/api/passages'],
    ] as const) {
      const res = await handler({
        request: jsonPost(url, {
          catalogId: 'harbor',
          query: 'icebreaker',
          queryVector: hugeVector,
        }),
        locals: {},
      } as never);
      assert.equal(res.status, 413, url);
    }
    assert.equal(snapshots, 0);

    // /api/search happy path unwraps float queryVector from exact-number transport cleanly.
    const searchOkRes = await searchPost({
      request: jsonPost('https://viewer.example/api/search', {
        catalogId: 'harbor',
        dataset: 'vessels',
        query: 'icebreaker',
        queryVector: vector512,
        queryVectorSpace: 'example-mrl-512-v1',
      }),
      locals: {},
    } as never);
    assert.equal(searchOkRes.status, 200);
    assert.deepEqual(h.getLastSearchReq()?.queryVector, vector512);
    assert.equal(h.getLastSearchReq()?.mode, 'hybrid');

    // /api/passages happy path forwards payload cleanly, including float bm25Passages scores.
    const okRes = await passagesPost({
      request: jsonPost('https://viewer.example/api/passages', {
        catalogId: 'harbor',
        dataset: 'vessels',
        query: 'icebreaker',
        topK: 5,
        nprobe: 8,
        queryVector: vector512,
        queryVectorSpace: null,
        bm25Passages: [{ passageId: 3, score: 1.75 }],
      }),
      locals: {},
    } as never);
    assert.equal(okRes.status, 200);
    assert.deepEqual(((await okRes.json()) as { docs: unknown[] }).docs, [
      { docId: 7, score: 0.91, visibility_rank: 0 },
    ]);
    assert.equal(h.getLastPassagesReq()?.dataset, 'vessels');
    assert.deepEqual(h.getLastPassagesReq()?.queryVector, vector512);
    assert.equal(h.getLastPassagesReq()?.queryVectorSpace, null);
    assert.deepEqual(h.getLastPassagesReq()?.bm25Passages, [{ passageId: 3, score: 1.75 }]);
    assert.equal('catalogId' in (h.getLastPassagesReq() ?? {}), false);

    // /api/passages returns 400 for malformed queryVector / orphan queryVectorSpace / unknown field.
    for (const bad of [
      { catalogId: 'harbor', query: 'ok', queryVector: null },
      { catalogId: 'harbor', query: 'ok', queryVectorSpace: 'space' },
      { catalogId: 'harbor', query: 'ok', unknown: true },
    ]) {
      const res = await passagesPost({
        request: jsonPost('https://viewer.example/api/passages', bad),
        locals: {},
      } as never);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }

    // /api/passages returns 403 on fully withheld dataset and 409 on SHA pin mismatch.
    await withApiContainer(
      h.fetcher,
      async () => harborSnapshot({ withholdDatasets: ['vessels'] }),
      async () => {
        const res = await passagesPost({
          request: jsonPost('https://viewer.example/api/passages', {
            catalogId: 'harbor',
            dataset: 'vessels',
            query: 'icebreaker',
          }),
          locals: {},
        } as never);
        assert.equal(res.status, 403);
      },
    );
    await withApiContainer(
      h.fetcher,
      async () => {
        const stale = harborSnapshot({ catalogSha256: 'f'.repeat(64) });
        // Real version change prevents IndexPins metadata-only re-pin and must return 409.
        stale.catalog.versions[0]!.id = 'urn:example:harbor:version:vessels:2';
        stale.catalog.representations[0]!.version = 'urn:example:harbor:version:vessels:2';
        return stale;
      },
      async () => {
        const res = await passagesPost({
          request: jsonPost('https://viewer.example/api/passages', {
            catalogId: 'harbor',
            query: 'icebreaker',
          }),
          locals: {},
        } as never);
        assert.equal(res.status, 409);
      },
    );
  });

  // /api/passages degrades gracefully to 501 when worker lacks hybrid/passages.
  const sparseH = createHarness({ searchPassages: undefined }, (m) => {
    delete m.planes.search![0]!.vectorSpace;
  });
  await withApiContainer(
    sparseH.fetcher,
    async () => harborSnapshot(),
    async () => {
      const res = await passagesPost({
        request: jsonPost('https://viewer.example/api/passages', {
          catalogId: 'harbor',
          query: 'icebreaker',
        }),
        locals: {},
      } as never);
      assert.equal(res.status, 501);
    },
  );
});

test('P0-1: RowSearch preserves worker 403 disclosure_refused (no 501 downgrade or fallback) and 413 status', async () => {
  assert.equal(workerErrorFromStatus(413)[2], 413);
  let fallbackCalls = 0;
  const fallbackSearch = {
    isConfigured: () => true,
    catalogs: async () => ({}),
    search: async () => {
      fallbackCalls += 1;
      return { results: [{ title: 'should-not-leak' }] };
    },
    facets: async () => ({}),
    record: async () => ({}),
  } as unknown as SearchEnginePort;

  const snap = harborSnapshot();
  const makeClient = (status: number, body: unknown, capStatus?: number) =>
    new RowSearch(fallbackSearch, undefined, (async (input) => {
      const url = String(input);
      if (url.includes('/capabilities')) {
        if (capStatus) return Response.json(body, { status: capStatus });
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: snap.catalog.id,
          catalogSha256: snap.identity.catalogSha256,
          capabilities: ['sparse', 'hybrid', 'facets', 'passages'],
          planes: { searchTables: ['vessels'], passageTables: ['vessels'] },
          tables: {
            search: [
              {
                dataset: 'vessels',
                datasetId: 'urn:example:harbor:dataset:vessels',
                versionId: 'urn:example:harbor:version:vessels:1',
                key: ['vessel_id'],
                live: false,
                columns: ['vessel_id', 'name', 'summary'],
              },
            ],
          },
        });
      }
      return Response.json(body, { status });
    }) as typeof fetch);

  const client403 = makeClient(403, { problem: 'unsupported', code: 'disclosure_refused' });
  await assert.rejects(client403.search({ query: 'icebreaker' }, { snapshot: snap }), {
    status: 403,
    code: 'disclosure_refused',
  });
  await assert.rejects(client403.facets({ dataset: 'vessels', query: 'x' }, { snapshot: snap }), {
    status: 403,
    code: 'disclosure_refused',
  });
  await assert.rejects(client403.passages({ dataset: 'vessels', query: 'x' }, { snapshot: snap }), {
    status: 403,
    code: 'disclosure_refused',
  });
  assert.equal(fallbackCalls, 0);

  const cap403 = makeClient(200, { problem: 'unsupported', code: 'disclosure_refused' }, 403);
  await assert.rejects(cap403.search({ query: 'icebreaker' }, { snapshot: snap }), {
    status: 403,
    code: 'disclosure_refused',
  });

  const client413 = makeClient(413, { problem: 'question' });
  await assert.rejects(client413.search({ query: 'icebreaker' }, { snapshot: snap }), {
    status: 413,
    code: 'invalid_search_request',
  });
  const cap413 = makeClient(200, { problem: 'question' }, 413);
  await assert.rejects(cap413.search({ query: 'icebreaker' }, { snapshot: snap }), {
    status: 413,
    code: 'invalid_search_request',
  });
});

test('P0-2: RowSearch.passages blocks withheld datasets/columns and search/facets block withheld search_fields.text', async () => {
  assert.deepEqual(
    searchFieldTextColumns({ text: ['summary'], by_source: { vessels: { text: ['name'] } } }),
    ['summary', 'name'],
  );
  const h = createHarness(undefined, (m) => {
    m.planes.search![0]!.passages = { manifestKey: 'harbor/passages/manifest.json' };
  });
  const client = new RowSearch(noFallbackSearch, undefined, h.fetcher);

  // Clean disclosed snapshot succeeds with rows > 0 and passages docs array.
  const cleanSnap = harborSnapshot();
  const cleanSearch = (await client.search(
    { query: 'icebreaker', dataset: 'vessels', search_fields: { text: ['summary'] } },
    { snapshot: cleanSnap },
  )) as { results: unknown[] };
  assert.ok(cleanSearch.results.length > 0);
  const cleanPassages = (await client.passages(
    { query: 'icebreaker', dataset: 'vessels' },
    { snapshot: cleanSnap },
  )) as { docs: unknown[] };
  assert.equal(cleanPassages.docs.length, 1);

  // Unscoped withheld (all datasets withheld) -> 403.
  await assert.rejects(
    client.passages(
      { query: 'icebreaker' },
      { snapshot: harborSnapshot({ withholdDatasets: ['vessels', 'berths'] }) },
    ),
    { status: 403, code: 'disclosure_refused' },
  );

  // Partially withheld passage table -> 403 for both scoped and unscoped calls.
  const partialSnap = harborSnapshot({ withhold: { vessels: ['attribution_group'] } });
  await assert.rejects(
    client.passages({ query: 'icebreaker', dataset: 'vessels' }, { snapshot: partialSnap }),
    { status: 403, code: 'disclosure_refused' },
  );
  await assert.rejects(client.passages({ query: 'icebreaker' }, { snapshot: partialSnap }), {
    status: 403,
    code: 'disclosure_refused',
  });

  // Withheld search_fields.text (flat and by_source) -> 403 on facets and search.
  await assert.rejects(
    client.facets(
      { dataset: 'vessels', search_fields: { text: ['attribution_group'] } },
      { snapshot: partialSnap },
    ),
    { status: 403, code: 'disclosure_refused' },
  );
  await assert.rejects(
    client.search(
      {
        query: 'icebreaker',
        dataset: 'vessels',
        search_fields: { by_source: { vessels: { text: ['attribution_group'] } } },
      },
      { snapshot: partialSnap },
    ),
    { status: 403, code: 'disclosure_refused' },
  );

  // Search on partially withheld declared metadataFields table yields hidden_columns and 0 rows.
  const hiddenH = createHarness({
    searchV2: async () => {
      const resp = structuredClone(contract.wire_examples.search_v2_response) as {
        tables: Array<Record<string, unknown>>;
      };
      resp.tables[0]!.metadataFields = ['visibility_rank', 'attribution_group'];
      return resp;
    },
  });
  const hiddenClient = new RowSearch(noFallbackSearch, undefined, hiddenH.fetcher);
  const hiddenRes = (await hiddenClient.search(
    { query: 'icebreaker' },
    { snapshot: partialSnap },
  )) as {
    results: unknown[];
    skippedCatalogs?: Array<{ reason: string }>;
  };
  assert.equal(hiddenRes.results.length, 0);
  assert.deepEqual(hiddenRes.skippedCatalogs, [
    { catalogId: 'harbor', reason: 'vessels:hidden_columns' },
  ]);

  // Missing docs array in passages response fails closed 503 search_unavailable.
  const badDocsH = createHarness(
    { searchPassages: async () => ({ telemetry: { totalSubrequests: 1 } }) },
    (m) => {
      m.planes.search![0]!.passages = { manifestKey: 'harbor/passages/manifest.json' };
    },
  );
  const badDocsClient = new RowSearch(noFallbackSearch, undefined, badDocsH.fetcher);
  await assert.rejects(
    badDocsClient.passages({ query: 'icebreaker', dataset: 'vessels' }, { snapshot: cleanSnap }),
    { status: 503, code: 'search_unavailable' },
  );
});

test('P0-3: nested audienceScope, headers, query params, resolve/graph 403-before-501, and bad shaPin ordering', async () => {
  const h = createHarness();
  // Header scope beats bad shaPin (400) and oversized body (413) with 0 R2 reads.
  const hdrRes = await h.fetcher(
    new Request('https://index.example/harbor/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-audience-scope': 'enclave_private',
        'x-ddk-catalog-sha256': 'not-hex',
      },
      body: 'x'.repeat(40_000),
    }),
  );
  assert.equal(hdrRes.status, 403);
  assert.equal(h.getManifestReads(), 0);

  // Body enclave_private beats bad shaPin (400) and nested audienceScope is rejected.
  for (const body of [
    { audienceScope: 'enclave_private' },
    { query: 'icebreaker', dateRange: { audienceScope: 'enclave_private' } },
    { query: 'icebreaker', filters: { nested: [{ audience_scope: 'enclave_private' }] } },
  ]) {
    const res = await h.fetcher(
      new Request('https://index.example/harbor/search', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ddk-catalog-sha256': 'not-hex',
        },
        body: JSON.stringify(body),
      }),
    );
    assert.equal(res.status, 403, JSON.stringify(body));
  }
  assert.equal(h.getManifestReads(), 0);

  // Unconfigured resolve & graph routes return 403 (not 501) on audienceScope, and GET /api/search rejects query param.
  let snapshots = 0;
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'digitalocean',
    searchHost: {} as never,
    catalogService: {
      snapshot: async () => {
        snapshots += 1;
        return harborSnapshot();
      },
    } as never,
    searchEngine: noFallbackSearch,
  });
  try {
    const getRes = await searchGet({
      url: new URL(
        'https://viewer.example/api/search?catalogId=harbor&q=x&audienceScope=enclave_private',
      ),
      request: new Request(
        'https://viewer.example/api/search?catalogId=harbor&q=x&audienceScope=enclave_private',
      ),
      locals: {},
    } as never);
    assert.equal(getRes.status, 403);
    for (const [handler, url] of [
      [searchPost, 'https://viewer.example/api/search'],
      [facetsPost, 'https://viewer.example/api/facets'],
      [passagesPost, 'https://viewer.example/api/passages'],
      [resolvePost, 'https://viewer.example/api/resolve'],
      [graphPost, 'https://viewer.example/api/graph'],
    ] as const) {
      const hdrApi = await handler({
        request: new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-audience-scope': 'enclave_private' },
          body: JSON.stringify({ catalogId: 'harbor' }),
        }),
        locals: {},
      } as never);
      assert.equal(hdrApi.status, 403, `header 403 on ${url}`);
      const nestedApi = await handler({
        request: jsonPost(url, { meta: { audience_scope: 'enclave_private' } }),
        locals: {},
      } as never);
      assert.equal(nestedApi.status, 403, `nested body 403 on ${url}`);
    }
    assert.equal(snapshots, 0);
  } finally {
    setTestPlatformContainer(undefined);
  }

  const rsClient = new RowSearch(noFallbackSearch, undefined, h.fetcher);
  await assert.rejects(
    rsClient.searchAll(
      { query: 'icebreaker', audienceScope: 'enclave_private' },
      { snapshots: [harborSnapshot()] },
    ),
    { status: 403, code: 'disclosure_refused' },
  );
});

test('P1-1/P1-2/P1-3/P1-4/P2: float grammar, passage nulls, 413-before-400, neighbors SHA pin, hybrid 501, and facet bounds', async () => {
  // P1-1: strict RFC-8259 $number grammar + own-property check.
  const protoNum = Object.create({ $number: '0.5' });
  const badSamples: unknown[] = [
    { $number: '1e309' },
    { $number: 'NaN' },
    { $number: ' 1 ' },
    { $number: '' },
    { $number: '0x10' },
    { $number: '+1' },
    { $number: '0.5', extra: 1 },
    protoNum,
  ];
  const normalized = normalizeFloatFields({ queryVector: [{ $number: '1e-50' }, ...badSamples] });
  const vec = normalized.queryVector as unknown[];
  assert.equal(vec[0], 1e-50);
  for (let i = 1; i < vec.length; i += 1) {
    assert.deepEqual(vec[i], badSamples[i - 1], `bad sample index ${i - 1} must remain unwrapped`);
  }

  // P1-2: reject null topK/limit/nprobe and whitespace-only dataset.
  for (const bad of [
    { query: 'ok', topK: null },
    { query: 'ok', limit: null },
    { query: 'ok', nprobe: null },
    { query: 'ok', dataset: '   ' },
  ]) {
    assert.equal(isValidPassagesBody(bad), false, JSON.stringify(bad));
  }

  // P1-3: /api/passages returns 413 before 400; /api/search rejects invalid queryVector/search_fields before snapshot().
  const h = createHarness();
  let snapshots = 0;
  await withApiContainer(
    h.fetcher,
    async () => {
      snapshots += 1;
      return harborSnapshot();
    },
    async () => {
      const bigInvalid = await passagesPost({
        request: jsonPost('https://viewer.example/api/passages', {
          query: 'x'.repeat(40_000),
          unknownField: true,
        }),
        locals: {},
      } as never);
      assert.equal(bigInvalid.status, 413);
      for (const bad of [
        { catalogId: 'harbor', query: 'ok', queryVector: null },
        { catalogId: 'harbor', query: 'ok', queryVectorSpace: 'space' },
        { catalogId: 'harbor', query: 'ok', search_fields: { bad_key: true } },
      ]) {
        const res = await searchPost({
          request: jsonPost('https://viewer.example/api/search', bad),
          locals: {},
        } as never);
        assert.equal(res.status, 400, JSON.stringify(bad));
      }
      assert.equal(snapshots, 0);

      // P1-4 item 3: /api/graph action: 'neighbors' enforces x-ddk-catalog-sha256 pin check (409).
      const staleNbr = await graphPost({
        request: new Request('https://viewer.example/api/graph', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-ddk-catalog-sha256': '0'.repeat(64),
          },
          body: JSON.stringify({
            catalogId: 'harbor',
            action: 'neighbors',
            node: { dataset: 'vessels', key: ['V-1'] },
          }),
        }),
        locals: {},
      } as never);
      assert.equal(staleNbr.status, 409);
      assert.equal((await staleNbr.json()).error.code, 'catalog_mismatch');
    },
  );

  // P2-2: !caps.has('hybrid') returns 501 consistently (not 400 from extra).
  const sparseH = createHarness(undefined, (m) => {
    delete m.planes.search![0]!.vectorSpace;
  });
  const sparseClient = new RowSearch(noFallbackSearch, undefined, sparseH.fetcher);
  await assert.rejects(
    sparseClient.search(
      { query: 'icebreaker', queryVector: [0.5, 0.5] },
      { snapshot: harborSnapshot() },
    ),
    { status: 501, code: 'search_not_supported' },
  );

  // P2-4: negative matchedDocIds / unavailableShards are dropped from facets output.
  const negFacetH = createHarness({
    facets: async () => ({
      ...contract.wire_examples.facets_response,
      matchedDocIds: -5,
      unavailableShards: -1,
    }),
  });
  const negFacetClient = new RowSearch(noFallbackSearch, undefined, negFacetH.fetcher);
  const nfOut = (await negFacetClient.facets(
    { dataset: 'vessels', query: 'icebreaker' },
    { snapshot: harborSnapshot() },
  )) as { matchedDocIds?: number; unavailableShards?: number };
  assert.equal(nfOut.matchedDocIds, undefined);
  assert.equal(nfOut.unavailableShards, undefined);
});

test('disclosedExactKeyMetadata hides lookup indexes with empty fields, withheld fields, or withheld PKs', () => {
  const offer = {
    catalog: 'harbor',
    url: 'https://index.example/harbor',
    tables: [
      {
        dataset: 'vessels',
        lookupIndexes: [
          {
            name: 'by_flag',
            fields: ['flag_code'],
            keyEncoding: 'raw' as const,
            cardinality: 'one-to-many' as const,
          },
          {
            name: 'empty_idx',
            fields: [],
            keyEncoding: 'raw' as const,
            cardinality: 'one-to-many' as const,
          },
          {
            name: 'by_attribution',
            fields: ['attribution_group'],
            keyEncoding: 'raw' as const,
            cardinality: 'one-to-many' as const,
          },
        ],
      },
    ],
  };
  const meta = disclosedExactKeyMetadata(
    harborSnapshot({ withhold: { vessels: ['attribution_group'] } }),
    offer,
  );
  assert.deepEqual(meta.datasets.vessels?.lookupIndexes, [
    { name: 'by_flag', fields: ['flag_code'] },
  ]);
  // Withholding primary key column drops the entire dataset from exactKey metadata.
  const noPkMeta = disclosedExactKeyMetadata(
    harborSnapshot({ withhold: { vessels: ['vessel_id'] } }),
    offer,
  );
  assert.equal(noPkMeta.datasets.vessels, undefined);
});

test('FacetPanelView, NeighborsAnswerView, and ResolveAnswerView render honest states and controls', () => {
  assert.deepEqual(toggleFacetValue({}, 'vessel_class', 'icebreaker'), {
    vessel_class: ['icebreaker'],
  });
  assert.deepEqual(
    toggleFacetValue({ vessel_class: ['icebreaker'] }, 'vessel_class', 'icebreaker'),
    {},
  );

  const noop = () => {};
  assert.equal(
    renderToStaticMarkup(
      createElement(FacetPanelView, {
        state: { kind: 'unsupported' },
        filters: {},
        onOpen: noop,
        onToggle: noop,
        onClear: noop,
        onRetry: noop,
      }),
    ),
    '',
  );
  assert.match(
    renderToStaticMarkup(
      createElement(FacetPanelView, {
        state: { kind: 'mismatch' },
        filters: {},
        onOpen: noop,
        onToggle: noop,
        onClear: noop,
        onRetry: noop,
      }),
    ),
    /different copy of the catalog/,
  );
  const facetReady = renderToStaticMarkup(
    createElement(FacetPanelView, {
      state: {
        kind: 'ready',
        answer: {
          catalog: 'urn:example:harbor:catalog:public',
          dataset: 'vessels',
          queryConditioned: true,
          matchedDocIds: 100,
          matchedComplete: false,
          unavailableShards: 1,
          facets: { vessel_class: [{ value: 'icebreaker', count: 12 }] },
          facetStats: { vessel_class: { valuesComplete: false, missingCount: 4 } },
        },
      },
      filters: { vessel_class: ['icebreaker'] },
      onOpen: noop,
      onToggle: noop,
      onClear: noop,
      onRetry: noop,
    }),
  );
  assert.match(facetReady, /aria-pressed="true"/);
  assert.match(facetReady, /first 100 matching rows read/);
  assert.match(facetReady, /top values shown/);
  assert.match(facetReady, /4 missing/);
  assert.match(facetReady, /Part of the index could not supply filter counts/);
  assert.match(facetReady, /Clear 1 filter/);

  // matchedComplete: false without matchedDocIds still shows lower-bound caveat; no empty role="status" when clean.
  const facetSubsetNoCount = renderToStaticMarkup(
    createElement(FacetPanelView, {
      state: {
        kind: 'ready',
        answer: {
          catalog: 'urn:example:harbor:catalog:public',
          dataset: 'vessels',
          queryConditioned: true,
          matchedComplete: false,
          facets: { vessel_class: [{ value: 'icebreaker', count: 5 }] },
        },
      },
      filters: {},
      onOpen: noop,
      onToggle: noop,
      onClear: noop,
      onRetry: noop,
    }),
  );
  assert.match(facetSubsetNoCount, /subset of matching rows read/);
  const facetNoSummary = renderToStaticMarkup(
    createElement(FacetPanelView, {
      state: {
        kind: 'ready',
        answer: {
          catalog: 'urn:example:harbor:catalog:public',
          dataset: 'vessels',
          facets: { vessel_class: [{ value: 'icebreaker', count: 5 }] },
        },
      },
      filters: {},
      onOpen: noop,
      onToggle: noop,
      onClear: noop,
      onRetry: noop,
    }),
  );
  assert.doesNotMatch(facetNoSummary, /role="status"><\/p>/);

  // Active filters stay clearable across mismatch, refused, and failed states.
  for (const state of [
    { kind: 'mismatch' as const },
    { kind: 'refused' as const },
    { kind: 'failed' as const, message: 'Boom.' },
  ]) {
    const html = renderToStaticMarkup(
      createElement(FacetPanelView, {
        state,
        filters: { vessel_class: ['icebreaker'] },
        onOpen: noop,
        onToggle: noop,
        onClear: noop,
        onRetry: noop,
      }),
    );
    assert.match(html, /Clear 1 filter/, state.kind);
  }

  const neighborsReady = renderToStaticMarkup(
    createElement(NeighborsAnswerView, {
      catalog: 'harbor',
      startStop: { place: { catalog: 'harbor', dataset: 'vessels' }, where: { vessel_id: 'V-1' } },
      graph: {
        maxHops: 6,
        datasets: { berths: { title: 'Berths', keys: ['port_code', 'berth_number'] } },
        edges: { 'urn:rel:docked': 'docked at' },
      },
      state: {
        kind: 'ready',
        answer: {
          catalog: 'urn:example:harbor:catalog:public',
          neighbors: [],
          unread: true,
          filteredWithheld: 2,
          conduitSkips: 3,
          nextCursor: 'next-1',
        },
        rows: [
          {
            edgeId: 'urn:rel:docked',
            direction: 'out',
            target: { dataset: 'berths', key: ['OSL', 14] },
            startYear: 2022,
            edgeState: { assumedOpen: true, conflict: true },
            hubClass: 'conduit',
          },
        ],
        appendError: 'Couldn’t load the next page of neighbors.',
      },
      loadingMore: false,
      onFollowTrail: noop,
      onLoadMore: noop,
      onRetry: noop,
    }),
  );
  assert.match(neighborsReady, /Showing 1 direct neighbor so far \(more may exist\)\./);
  assert.match(neighborsReady, /Couldn’t load the next page of neighbors\./);
  assert.match(neighborsReady, /docked at \(out\)/);
  assert.match(neighborsReady, /no end date given/);
  assert.match(neighborsReady, /sources disagree/);
  assert.match(neighborsReady, /high-volume hub/);
  assert.match(neighborsReady, /Load more neighbors/);
  assert.match(neighborsReady, /stopped before reading every link/);
  assert.match(neighborsReady, /tables the publisher keeps private/);
  assert.match(neighborsReady, /3 high-volume hub links skipped/);
  assert.match(
    neighborsReady,
    /\/table\?catalog=harbor&amp;dataset=berths&amp;row=%7B%22port_code%22%3A%22OSL%22%2C%22berth_number%22%3A14%7D/,
  );

  // Refused state omits "Try again".
  const neighborsRefused = renderToStaticMarkup(
    createElement(NeighborsAnswerView, {
      catalog: 'harbor',
      startStop: { place: { catalog: 'harbor', dataset: 'vessels' }, where: { vessel_id: 'V-1' } },
      graph: { maxHops: 6, datasets: {}, edges: {} },
      state: { kind: 'refused' },
      loadingMore: false,
      onFollowTrail: noop,
      onLoadMore: noop,
      onRetry: noop,
    }),
  );
  assert.match(neighborsRefused, /isn’t permitted/);
  assert.doesNotMatch(neighborsRefused, /Try again/);

  const resolveReady = renderToStaticMarkup(
    createElement(ResolveAnswerView, {
      state: {
        kind: 'ready',
        answer: {
          catalog: 'urn:example:harbor:catalog:public',
          matches: [
            {
              dataset: 'vessels',
              primaryKey: ['V-42'],
              recordStatus: 'superseded',
              ambiguous: true,
              successorKey: ['V-99'],
              locator: {
                catalogId: 'harbor',
                dataset: 'vessels',
                primaryKey: { vessel_id: 'V-42' },
              },
            },
          ],
          unread: true,
        },
      },
    }),
  );
  assert.match(resolveReady, /At least 1 match/);
  assert.match(resolveReady, /superseded/);
  assert.match(resolveReady, /ambiguous key/);
  assert.match(resolveReady, /replaced by V-99/);
  assert.match(resolveReady, /stopped early/);
  assert.match(
    renderToStaticMarkup(createElement(ResolveAnswerView, { state: { kind: 'refused' } })),
    /isn’t permitted/,
  );
});
