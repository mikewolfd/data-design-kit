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
import { PUBLIC_CORS_PATHS } from '../../src/server/http';
import { POST as facetsPost } from '../../src/pages/api/facets';
import { POST as passagesPost } from '../../src/pages/api/passages';
import { POST as searchPost } from '../../src/pages/api/search';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import { disclosedExactKeyMetadata } from '../../src/server/graph-query';
import type { SearchEnginePort } from '../../src/server/ports';
import { RowSearch } from '../../src/server/row-search';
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
      return { docs: [{ docId: 7, score: 0.91 }], telemetry: { totalSubrequests: 2 } };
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

  // Negative controls: malformed search_fields, queryVector, queryVectorSpace -> 400.
  for (const badBody of [
    { query: 'icebreaker', search_fields: [] },
    { query: 'icebreaker', search_fields: { bad_key: true } },
    { query: 'icebreaker', search_fields: { include_title: 'yes' } },
    { query: 'icebreaker', search_fields: { text: ['a', 'a'] } },
    { query: 'icebreaker', search_fields: { by_source: {} } },
    { query: 'icebreaker', search_fields: { by_source: { __proto__: { include_title: true } } } },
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

test('serve.ts does not stub unimplemented /suggest, /graph/audit, or /graph/witness-pack routes', async () => {
  const h = createHarness();
  for (const path of ['/harbor/suggest', '/harbor/graph/audit', '/harbor/graph/witness-pack']) {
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
      { docId: 7, score: 0.91 },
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
      async () => harborSnapshot({ catalogSha256: 'f'.repeat(64) }),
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
  const sparseH = createHarness(
    { searchPassages: undefined },
    (m) => {
      delete m.planes.search![0]!.vectorSpace;
    },
  );
  await withApiContainer(sparseH.fetcher, async () => harborSnapshot(), async () => {
    const res = await passagesPost({
      request: jsonPost('https://viewer.example/api/passages', {
        catalogId: 'harbor',
        query: 'icebreaker',
      }),
      locals: {},
    } as never);
    assert.equal(res.status, 501);
  });
});

test('disclosedExactKeyMetadata hides lookup indexes referencing withheld columns', () => {
  const offer = {
    catalog: 'harbor',
    url: 'https://index.example/harbor',
    tables: [
      {
        dataset: 'vessels',
        lookupIndexes: [
          { name: 'by_flag', fields: ['flag_code'], keyEncoding: 'raw' as const, cardinality: 'one-to-many' as const },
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
});

test('FacetPanelView, NeighborsAnswerView, and ResolveAnswerView render honest states and controls', () => {
  assert.deepEqual(toggleFacetValue({}, 'vessel_class', 'icebreaker'), {
    vessel_class: ['icebreaker'],
  });
  assert.deepEqual(toggleFacetValue({ vessel_class: ['icebreaker'] }, 'vessel_class', 'icebreaker'), {});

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
          facetStats: { vessel_class: { valuesComplete: false } },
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
  assert.match(facetReady, /Part of the index could not supply filter counts/);
  assert.match(facetReady, /Clear 1 filter/);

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
      },
      loadingMore: false,
      onFollowTrail: noop,
      onLoadMore: noop,
      onRetry: noop,
    }),
  );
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
              locator: { catalogId: 'harbor', dataset: 'vessels', primaryKey: { vessel_id: 'V-42' } },
            },
          ],
          more: true,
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
});
