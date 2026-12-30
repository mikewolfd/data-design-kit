/** Unit tests for unified cross-catalog ranking, anti-crowding, literal searchMode forwarding, and top-level manifest.passages. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RowTable, SearchGraphManifestV2 } from '../../search-server/rows';
import { searchGraphWorker } from '../../search-server/serve';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  canonicalRecordIdentity,
  mergeCrossCatalogResults,
  normalizeCrossCatalogScore,
  normalizeTitleKey,
} from '../../src/lib/unified-merge';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import { setTestPlatformContainer } from '../../src/server/container';
import type { SearchEnginePort, ViewerPlatformContainer } from '../../src/server/ports';
import { RowSearch } from '../../src/server/row-search';
import { ASSEMBLY } from '../../src/server/shared';

type Hit = {
  title: string;
  score?: number;
  publication_date?: string;
  source_url?: string;
  snippet?: { text: string; spans: [number, number][] };
  metadata?: Record<string, unknown>;
  facets?: Record<string, unknown>;
  locator?: {
    catalogId: string;
    catalogTitle?: string;
    dataset: string;
    datasetId?: string;
    primaryKey: Record<string, string | number>;
    versionId?: string;
  };
};

function makeHit(
  catalogId: string,
  dataset: string,
  key: string | number | Record<string, string | number>,
  title: string,
  extra: Partial<Omit<Hit, 'title' | 'locator'>> = {},
): Hit {
  const primaryKey = typeof key === 'object' ? key : { id: key };
  return {
    title,
    ...extra,
    locator: {
      catalogId,
      catalogTitle: catalogId.toUpperCase(),
      dataset,
      datasetId: `urn:${dataset}`,
      primaryKey,
      versionId: 'v1',
    },
  };
}

function makeTable(dataset: string, more: Partial<RowTable> = {}): RowTable {
  return {
    dataset,
    datasetId: `urn:${dataset}`,
    versionId: 'v1',
    key: ['id'],
    title: 'name',
    text: ['note'],
    index: 'a'.repeat(64),
    rows: 10,
    long: 0,
    ...more,
  };
}

function makeSnapshot(
  id: string,
  names: string[] = ['items'],
  hides?: Record<string, string[]>,
): CatalogSnapshot {
  const datasets = names.map((alias) => ({
    alias,
    id: `urn:${alias}`,
    ...(hides?.[alias] ? { withheldColumns: hides[alias] } : {}),
  }));
  const disclosedDefinitionPaths = Object.fromEntries(
    names.map((alias) => [
      alias,
      ['id', 'name', 'note']
        .filter((col) => !(hides?.[alias] ?? []).includes(col))
        .map((field) => [{ field }]),
    ]),
  );
  return {
    id,
    title: id.toUpperCase(),
    audience: 'public',
    definitions: Object.fromEntries(
      names.map((alias) => [
        alias,
        { properties: ['id', 'name', 'note'].map((name) => ({ name, logicalType: 'string' })) },
      ]),
    ),
    catalog: {
      id: `urn:${id}`,
      extensions: { [ASSEMBLY]: { disclosedDefinitionPaths } },
      datasets,
      releases: [],
      versions: names.map((dataset) => ({ id: 'v1', dataset, retention: 'present' })),
      representations: names.map((dataset) => ({
        id: `${dataset}-file`,
        version: 'v1',
        availability: 'available',
      })),
    },
    rowSearchUrl: `https://rows.example/${id}`,
  } as unknown as CatalogSnapshot;
}

function v2Fetch(
  catalogRows: Record<
    string,
    Array<{ dataset: string; key: (string | number)[]; title: string; score?: number }>
  >,
  options: {
    capabilities?: string[];
    onSearch?: (catalogId: string, body: Record<string, unknown>) => void;
    exactByCatalog?: Record<string, boolean>;
    degradedByCatalog?: Record<string, boolean>;
  } = {},
): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const [, catalogId = '', tail = ''] = /^\/([^/]+)\/(.+)$/.exec(parsed.pathname) ?? [];
    if (tail === 'capabilities') {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        capabilities: options.capabilities ?? ['sparse', 'hybrid'],
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    options.onSearch?.(catalogId, body);
    const rows = catalogRows[catalogId] ?? [];
    const datasets = [...new Set(rows.map((r) => r.dataset))];
    return Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: `urn:${catalogId}`,
      tables: (datasets.length ? datasets : ['items']).map((ds) => makeTable(ds)),
      rows: rows.slice(0, Number(body.limit ?? 20)),
      more: false,
      unread: false,
      ...(options.degradedByCatalog?.[catalogId] ? { degraded: true } : {}),
    });
  }) as typeof fetch;
}

const noFallback: SearchEnginePort = {
  isConfigured: () => false,
  catalogs: async () => ({}),
  search: async () => ({ results: [], hasMore: false }),
  facets: async () => ({ facets: {} }),
  record: async () => ({}),
};

test('searchAll ranks strong catalog A hits ahead of weak catalog B hits without mutating raw scores', async () => {
  const fetcher = v2Fetch({
    alpha: [
      { dataset: 'bills', key: ['A-1'], title: 'Strong Bill 1', score: 1.8 },
      { dataset: 'bills', key: ['A-2'], title: 'Strong Bill 2', score: 1.5 },
      { dataset: 'bills', key: ['A-3'], title: 'Strong Bill 3', score: 1.2 },
    ],
    beta: [
      { dataset: 'notes', key: ['B-1'], title: 'Weak Note 1', score: 0.3 },
      { dataset: 'notes', key: ['B-2'], title: 'Weak Note 2', score: 0.2 },
      { dataset: 'notes', key: ['B-3'], title: 'Weak Note 3', score: 0.1 },
    ],
  });
  const engine = new RowSearch(noFallback, undefined, fetcher);
  const out = (await engine.searchAll(
    { catalogIds: 'all', query: 'energy', limit: 6, page: 1 },
    { snapshots: [makeSnapshot('alpha', ['bills']), makeSnapshot('beta', ['notes'])] },
  )) as { results: Hit[] };

  assert.deepEqual(
    out.results.map((r) => r.title),
    [
      'Strong Bill 1',
      'Strong Bill 2',
      'Strong Bill 3',
      'Weak Note 1',
      'Weak Note 2',
      'Weak Note 3',
    ],
  );
  // Original calibrated scores are preserved untouched.
  assert.deepEqual(
    out.results.map((r) => r.score),
    [1.8, 1.5, 1.2, 0.3, 0.2, 0.1],
  );
});

test('mixed calibrated and legacy raw BM25 scores normalize smoothly per catalog without inversion', () => {
  assert.equal(normalizeCrossCatalogScore(12, true), 0.5);
  assert.equal(normalizeCrossCatalogScore(0, true), 0);
  assert.equal(normalizeCrossCatalogScore(-5, true), 0);
  assert.equal(normalizeCrossCatalogScore(1.5, false), 1.5);

  const merged = mergeCrossCatalogResults([
    {
      catalogId: 'cal',
      results: [
        makeHit('cal', 'bills', 'C-1', 'Calibrated Top', { score: 0.9 }),
        makeHit('cal', 'bills', 'C-2', 'Calibrated Mid', { score: 0.55 }),
      ],
    },
    {
      catalogId: 'raw',
      results: [
        // Raw BM25 catalog includes a row <= 4.0; per-catalog mapping keeps 12.0 > 3.0.
        makeHit('raw', 'reports', 'R-1', 'Raw Top', { score: 36.0 }), // 36/48 = 0.75
        makeHit('raw', 'reports', 'R-2', 'Raw Mid', { score: 12.0 }), // 12/24 = 0.50
        makeHit('raw', 'reports', 'R-3', 'Raw Low', { score: 3.0 }), // 3/15 = 0.20
      ],
    },
  ]);

  assert.deepEqual(
    merged.results.map((r) => r.title),
    ['Calibrated Top', 'Raw Top', 'Calibrated Mid', 'Raw Mid', 'Raw Low'],
  );
  // Raw score fields on output objects are never overwritten.
  assert.equal(merged.results[1]!.score, 36.0);
  assert.equal(merged.results[3]!.score, 12.0);
  assert.equal(merged.results[4]!.score, 3.0);
});

test('repeated identical-title filings in catalog B are damped behind distinct bills/reports in catalog A', async () => {
  const fetcher = v2Fetch({
    alpha: [
      { dataset: 'bills', key: ['A-1'], title: 'Clean Grid Act', score: 1.15 },
      { dataset: 'bills', key: ['A-2'], title: 'Transmission Modernization Bill', score: 1.1 },
      { dataset: 'bills', key: ['A-3'], title: 'Storage Standards Report', score: 1.05 },
      { dataset: 'bills', key: ['A-4'], title: 'Battery Supply Analysis', score: 1.0 },
      { dataset: 'bills', key: ['A-5'], title: 'Utility Rate Reform', score: 0.95 },
      { dataset: 'bills', key: ['A-6'], title: 'Microgrid Resilience Study', score: 0.9 },
      { dataset: 'bills', key: ['A-7'], title: 'Hydro Permitting Memo', score: 0.85 },
      { dataset: 'bills', key: ['A-8'], title: 'Geothermal Tax Credit', score: 0.8 },
    ],
    beta: [
      { dataset: 'filings', key: ['B-1'], title: 'Quarterly Lobbying Report', score: 1.2 },
      { dataset: 'filings', key: ['B-2'], title: 'quarterly, lobbying report!', score: 1.18 },
      { dataset: 'filings', key: ['B-3'], title: 'Quarterly   Lobbying  Report', score: 1.16 },
      { dataset: 'filings', key: ['B-4'], title: 'QUARTERLY-LOBBYING-REPORT', score: 1.14 },
      { dataset: 'filings', key: ['B-5'], title: 'Quarterly Lobbying Report.', score: 1.12 },
    ],
  });
  const engine = new RowSearch(noFallback, undefined, fetcher);
  const out = (await engine.searchAll(
    { catalogIds: 'all', query: 'lobbying grid', limit: 10, page: 1 },
    { snapshots: [makeSnapshot('alpha', ['bills']), makeSnapshot('beta', ['filings'])] },
  )) as { results: Hit[] };

  const top10 = out.results.slice(0, 10);
  const filingCount = top10.filter(
    (r) => normalizeTitleKey(r.title) === 'quarterly lobbying report',
  ).length;
  assert.ok(
    filingCount <= 2,
    `expected <= 2 identical-title filings in top 10, got ${filingCount}`,
  );
  assert.equal(top10[0]!.locator?.primaryKey.id, 'B-1');
  assert.ok(top10.filter((r) => r.locator?.catalogId === 'alpha').length >= 8);

  // Empty titles must never collapse into one damping group.
  const untitled = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      results: [
        makeHit('alpha', 'docs', '1', '', { score: 1.0 }),
        makeHit('alpha', 'docs', '2', '   ', { score: 0.99 }),
      ],
    },
    {
      catalogId: 'beta',
      results: [makeHit('beta', 'docs', '3', 'Named', { score: 0.7 })],
    },
  ]);
  assert.deepEqual(
    untitled.results.map((r) => r.locator?.primaryKey.id),
    ['1', '2', '3'],
  );
});

test('soft anti-crowding surfaces strong hits from a second catalog without letting junk jump ahead', () => {
  const alphaTop = Array.from({ length: 10 }, (_, i) =>
    makeHit('alpha', 'bills', `A-${i}`, `Alpha Bill ${i}`, { score: 1.5 - i * 0.01 }),
  );
  const strongSecond = mergeCrossCatalogResults([
    { catalogId: 'alpha', results: alphaTop },
    {
      catalogId: 'beta',
      results: [
        makeHit('beta', 'reports', 'B-1', 'Strong Beta Report 1', { score: 1.1 }),
        makeHit('beta', 'reports', 'B-2', 'Strong Beta Report 2', { score: 1.05 }),
      ],
    },
  ]);
  const top10Strong = strongSecond.results.slice(0, 10);
  assert.ok(
    top10Strong.some((r) => r.locator?.catalogId === 'beta'),
    'expected strong second-catalog hit inside top 10',
  );

  // Negative control: junk from beta must not jump ahead of strong alpha hits.
  const junkSecond = mergeCrossCatalogResults([
    { catalogId: 'alpha', results: alphaTop },
    {
      catalogId: 'beta',
      results: [
        makeHit('beta', 'reports', 'J-1', 'Junk 1', { score: 0.15 }),
        makeHit('beta', 'reports', 'J-2', 'Junk 2', { score: 0.1 }),
      ],
    },
  ]);
  assert.deepEqual(
    junkSecond.results.slice(0, 10).map((r) => r.locator?.catalogId),
    Array(10).fill('alpha'),
  );
});

test('Stage-0 exact-ID match pins #1 above higher-scoring full-text hits and suppresses duplicates', () => {
  const merged = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      exactMatch: false,
      results: [
        makeHit('alpha', 'bills', '119-hr-99', 'Higher Scoring Mention', { score: 2.9 }),
        makeHit('alpha', 'bills', '119-hr-1', 'Duplicate Mirror Mention', { score: 1.2 }),
      ],
    },
    {
      catalogId: 'beta',
      exactMatch: true,
      results: [
        makeHit('beta', 'bills', '119-HR-1', 'Exact Target Bill', { score: 0.8 }),
        makeHit('beta', 'bills', '119-hr-2', 'Secondary Hit', { score: 0.7 }),
      ],
    },
  ]);

  assert.equal(merged.exactCount, 1);
  assert.equal(merged.deduplicatedCount, 1);
  assert.deepEqual(
    merged.results.map((r) => r.title),
    ['Exact Target Bill', 'Higher Scoring Mention', 'Secondary Hit'],
  );
});

test('mirrored (dataset, primaryKey) rows deduplicate cleanly preferring higher score, non-degraded, and richer metadata', () => {
  const keyA = canonicalRecordIdentity(makeHit('alpha', 'filings', { b: '2', a: 'XY-1' }, 'One'));
  const keyB = canonicalRecordIdentity(makeHit('beta', 'FILINGS', { a: ' xy-1 ', b: '2' }, 'Two'));
  assert.equal(keyA, keyB);

  // Higher score wins across catalogs.
  const byScore = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      results: [makeHit('alpha', 'filings', 'F-1', 'Lower Score Copy', { score: 0.6 })],
    },
    {
      catalogId: 'beta',
      results: [makeHit('beta', 'filings', 'f-1', 'Higher Score Copy', { score: 1.4 })],
    },
  ]);
  assert.equal(byScore.results.length, 1);
  assert.equal(byScore.deduplicatedCount, 1);
  assert.equal(byScore.results[0]!.title, 'Higher Score Copy');

  // Equal score prefers non-degraded source, then richer metadata.
  const byQuality = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      degraded: true,
      results: [
        makeHit('alpha', 'filings', 'F-2', 'Degraded Copy', {
          score: 1.0,
          snippet: { text: 'body', spans: [] },
        }),
      ],
    },
    {
      catalogId: 'beta',
      degraded: false,
      results: [makeHit('beta', 'filings', 'F-2', 'Healthy Copy', { score: 1.0 })],
    },
    {
      catalogId: 'alpha',
      degraded: false,
      results: [makeHit('alpha', 'filings', 'F-3', 'Sparse Copy', { score: 1.0 })],
    },
    {
      catalogId: 'beta',
      degraded: false,
      results: [
        makeHit('beta', 'filings', 'F-3', 'Rich Copy', {
          score: 1.0,
          publication_date: '2026-01-01',
          source_url: 'https://example.org/f-3',
          metadata: { status: 'final' },
        }),
      ],
    },
  ]);
  const titles = byQuality.results.map((r) => r.title).sort();
  assert.deepEqual(titles, ['Healthy Copy', 'Rich Copy']);

  // Distinct keyless items never falsely deduplicate.
  const keyless = mergeCrossCatalogResults([
    { catalogId: 'alpha', results: ['raw-a', 'raw-b'] },
    { catalogId: 'beta', results: ['raw-c'] },
  ]);
  assert.equal(keyless.deduplicatedCount, 0);
  assert.deepEqual(keyless.results, ['raw-a', 'raw-c', 'raw-b']);
});

test('mergeCrossCatalogResults tie-breaking is deterministic regardless of input catalog order', () => {
  const aGroup = {
    catalogId: 'alpha',
    results: [makeHit('alpha', 'items', '1', 'Alpha One', { score: 1.0 })],
  };
  const bGroup = {
    catalogId: 'beta',
    results: [makeHit('beta', 'items', '2', 'Beta Two', { score: 1.0 })],
  };
  assert.deepEqual(
    mergeCrossCatalogResults([aGroup, bGroup]).results.map((r) => r.title),
    ['Alpha One', 'Beta Two'],
  );
  assert.deepEqual(
    mergeCrossCatalogResults([bGroup, aGroup]).results.map((r) => r.title),
    ['Alpha One', 'Beta Two'],
  );

  // Even mirrored identical-key ties pick the same winner regardless of input order.
  const aMirror = {
    catalogId: 'alpha',
    results: [makeHit('alpha', 'items', 'same', 'Alpha Copy', { score: 1.0 })],
  };
  const bMirror = {
    catalogId: 'beta',
    results: [makeHit('beta', 'items', 'same', 'Beta Copy', { score: 1.0 })],
  };
  assert.deepEqual(
    mergeCrossCatalogResults([aMirror, bMirror]).results.map((r) => r.title),
    mergeCrossCatalogResults([bMirror, aMirror]).results.map((r) => r.title),
  );
});

test('unscored fallback mixed with scored hits never outranks strong scored hits', () => {
  const mixed = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      results: [
        makeHit('alpha', 'bills', 'A-1', 'Scored High', { score: 1.4 }),
        makeHit('alpha', 'bills', 'A-2', 'Scored Low', { score: 0.8 }),
      ],
    },
    {
      catalogId: 'beta',
      results: [makeHit('beta', 'legacy', 'B-1', 'Unscored Legacy')],
    },
  ]);
  assert.deepEqual(
    mixed.results.map((r) => r.title),
    ['Scored High', 'Scored Low', 'Unscored Legacy'],
  );

  // All-unscored still pushes duplicate titles back inside each catalog while interleaving.
  const allUnscored = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      results: [
        makeHit('alpha', 'filings', 'A-1', 'Same Title'),
        makeHit('alpha', 'filings', 'A-2', 'Same Title'),
        makeHit('alpha', 'filings', 'A-3', 'Distinct Title'),
      ],
    },
    {
      catalogId: 'beta',
      results: [makeHit('beta', 'bills', 'B-1', 'Beta Bill')],
    },
  ]);
  assert.deepEqual(
    allUnscored.results.map((r) => r.locator?.primaryKey.id),
    ['A-1', 'B-1', 'A-3', 'A-2'],
  );
});

test('searchMode=literal forwards through GET/POST /api/search, RowSearch, and serve.ts, and rejects invalid searchMode 400', async () => {
  const capturedWorkerBodies: Record<string, unknown>[] = [];
  const manifest: SearchGraphManifestV2 = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:alpha',
    capabilities: ['sparse', 'hybrid'],
    planes: {
      search: [
        makeTable('items', {
          vectorSpace: {
            vectorSpaceId: 'vec-v1',
            dim: 4,
            metric: 'cosine',
          },
        }),
      ],
    },
  };
  const worker = searchGraphWorker({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async (_b, manifestArg, req) => {
      capturedWorkerBodies.push(req);
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: manifestArg.catalog,
        tables: [makeTable('items')],
        rows: [
          {
            dataset: 'items',
            key: [`${manifestArg.catalog}-1`],
            title: `Exact Phrase ${manifestArg.catalog}`,
            score: 1.0,
          },
        ],
        more: false,
        unread: false,
      };
    },
  });
  const bucket = {
    get: async (key: string) =>
      key === 'alpha/current.json' ? { json: async () => manifest } : null,
  };
  const workerFetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    worker.fetch(new Request(input, init), { ROW_SEARCH_BUCKET: bucket }, {})) as typeof fetch;

  const alpha = makeSnapshot('alpha', ['items']);
  const beta = makeSnapshot('beta', ['items']);
  const betaBucket = {
    get: async (key: string) =>
      key === 'beta/current.json'
        ? { json: async () => ({ ...manifest, catalog: 'urn:beta' }) }
        : key === 'alpha/current.json'
          ? { json: async () => manifest }
          : null,
  };
  const multiFetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    worker.fetch(new Request(input, init), { ROW_SEARCH_BUCKET: betaBucket }, {})) as typeof fetch;

  const rowSearch = new RowSearch(noFallback, undefined, multiFetch);
  const container: ViewerPlatformContainer = {
    provider: 'node-local',
    searchHostProvider: 'local',
    searchHost: {
      provider: 'local',
      describeHost: async () => ({}),
      resolveEndpoint: async () => undefined,
      buildRolloutPlan: () => ({}),
    },
    catalogService: {
      list: async () => ({ catalogs: [{ id: 'alpha' }, { id: 'beta' }], unavailable: [] }),
      snapshot: async (id) => (id === 'beta' ? beta : alpha),
      companion: async () => new Uint8Array(),
      read: async () => ({}),
      query: async () => ({}),
      sql: async () => ({}),
      evidence: async () => ({}),
      impact: async () => ({}),
    },
    searchEngine: noFallback,
    rowSearch,
  };
  const locals = {} as App.Locals;
  setTestPlatformContainer(container);
  try {
    // 1) GET single-catalog with searchMode=literal
    const getSingle = await searchGet({
      url: new URL(
        'https://viewer.example/api/search?catalogId=alpha&q=exact+phrase&searchMode=literal',
      ),
      request: new Request(
        'https://viewer.example/api/search?catalogId=alpha&q=exact+phrase&searchMode=literal',
      ),
      locals,
    } as never);
    assert.equal(getSingle.status, 200);
    assert.equal(capturedWorkerBodies.at(-1)?.searchMode, 'literal');
    assert.equal(capturedWorkerBodies.at(-1)?.mode, 'sparse');

    // 2) GET cross-catalog with searchMode=literal
    const beforeCross = capturedWorkerBodies.length;
    const getCross = await searchGet({
      url: new URL(
        'https://viewer.example/api/search?catalogIds=alpha,beta&q=exact+phrase&searchMode=literal',
      ),
      request: new Request(
        'https://viewer.example/api/search?catalogIds=alpha,beta&q=exact+phrase&searchMode=literal',
      ),
      locals,
    } as never);
    assert.equal(getCross.status, 200);
    const getCrossBody = (await getCross.json()) as {
      results: unknown[];
      skippedCatalogs?: unknown[];
    };
    assert.equal(getCrossBody.results.length, 2);
    assert.equal(getCrossBody.skippedCatalogs, undefined);
    const crossBodies = capturedWorkerBodies.slice(beforeCross);
    assert.equal(crossBodies.length, 2);
    for (const b of crossBodies) {
      assert.equal(b.searchMode, 'literal');
      assert.equal(b.mode, 'sparse');
    }

    // 3) POST single-catalog with searchMode=literal AND hybrid forces mode='sparse' and preserves searchMode='literal'
    const postSingle = await searchPost({
      request: new Request('https://viewer.example/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'alpha',
          query: 'exact phrase',
          searchMode: 'literal',
          hybrid: { model: '@example/embed', exact: false },
        }),
      }),
      locals,
    } as never);
    assert.equal(postSingle.status, 200);
    assert.equal(capturedWorkerBodies.at(-1)?.searchMode, 'literal');
    assert.equal(capturedWorkerBodies.at(-1)?.mode, 'sparse');

    // 3b) POST cross-catalog with searchMode=literal forwards to all catalogs
    const beforePostCross = capturedWorkerBodies.length;
    const postCross = await searchPost({
      request: new Request('https://viewer.example/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogIds: ['alpha', 'beta'],
          query: 'exact phrase',
          searchMode: 'literal',
        }),
      }),
      locals,
    } as never);
    assert.equal(postCross.status, 200);
    const postCrossBody = (await postCross.json()) as {
      results: unknown[];
      skippedCatalogs?: unknown[];
    };
    assert.equal(postCrossBody.results.length, 2);
    assert.equal(postCrossBody.skippedCatalogs, undefined);
    const postCrossBodies = capturedWorkerBodies.slice(beforePostCross);
    assert.equal(postCrossBodies.length, 2);
    for (const b of postCrossBodies) {
      assert.equal(b.searchMode, 'literal');
      assert.equal(b.mode, 'sparse');
    }

    // 4) Invalid searchMode fails closed with 400 at GET, POST, RowSearch, and serve.ts.
    for (const bad of ['fuzzy', '', 'LITERAL']) {
      const badGet = await searchGet({
        url: new URL(
          `https://viewer.example/api/search?catalogId=alpha&q=x&searchMode=${encodeURIComponent(bad)}`,
        ),
        request: new Request(
          `https://viewer.example/api/search?catalogId=alpha&q=x&searchMode=${encodeURIComponent(bad)}`,
        ),
        locals,
      } as never);
      assert.equal(badGet.status, 400, `expected 400 for GET searchMode=${JSON.stringify(bad)}`);
    }
    for (const bad of ['fuzzy', '', 123, null]) {
      const badPost = await searchPost({
        request: new Request('https://viewer.example/api/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ catalogId: 'alpha', query: 'x', searchMode: bad }),
        }),
        locals,
      } as never);
      assert.equal(badPost.status, 400, `expected 400 for POST searchMode=${JSON.stringify(bad)}`);
    }
    await assert.rejects(
      new RowSearch(noFallback, undefined, workerFetch).searchAll(
        { catalogIds: 'all', query: 'x', searchMode: 'fuzzy' as never },
        { snapshots: [alpha, beta] },
      ),
      { code: 'invalid_search_request' },
    );
    const badWorkerRes = await worker.fetch(
      new Request('https://rows.example/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'exact', mode: 'sparse', searchMode: 'fuzzy' }),
      }),
      { ROW_SEARCH_BUCKET: bucket },
      {},
    );
    assert.equal(badWorkerRes.status, 400);

    // 5) enclave_private 403 still wins over invalid searchMode on GET, POST, and searchAll.
    const privateGet = await searchGet({
      url: new URL(
        'https://viewer.example/api/search?catalogId=alpha&q=x&searchMode=fuzzy&audienceScope=enclave_private',
      ),
      request: new Request(
        'https://viewer.example/api/search?catalogId=alpha&q=x&searchMode=fuzzy&audienceScope=enclave_private',
      ),
      locals,
    } as never);
    assert.equal(privateGet.status, 403);
    const privatePost = await searchPost({
      request: new Request('https://viewer.example/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'alpha',
          query: 'x',
          searchMode: 'fuzzy',
          audienceScope: 'enclave_private',
        }),
      }),
      locals,
    } as never);
    assert.equal(privatePost.status, 403);
    await assert.rejects(
      rowSearch.searchAll(
        { catalogIds: 'all', query: 'x', audienceScope: 'enclave_private' },
        { snapshots: [alpha, beta] },
      ),
      { code: 'disclosure_refused', status: 403 },
    );
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('top-level manifest.passages works in serve.ts and RowSearch.passages with fail-closed disclosure and empty-config guard', async () => {
  const topLevelManifest: SearchGraphManifestV2 = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:alpha',
    capabilities: ['sparse', 'hybrid'],
    passages: { manifestKey: 'alpha/passages/manifest.json' },
    planes: {
      search: [makeTable('items')],
    },
  };
  let seenPassageReq: Record<string, unknown> | undefined;
  const worker = searchGraphWorker({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:alpha',
      tables: [makeTable('items')],
      rows: [],
      more: false,
      unread: false,
    }),
    searchPassages: async (_b, _m, req) => {
      seenPassageReq = req;
      return { docs: [{ docId: 42, score: 0.91 }], telemetry: { totalSubrequests: 1 } };
    },
  });
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) =>
    worker.fetch(
      new Request(input, init),
      {
        ROW_SEARCH_BUCKET: {
          get: async (key: string) =>
            key === 'alpha/current.json' ? { json: async () => topLevelManifest } : null,
        },
      },
      {},
    )) as typeof fetch;

  const caps = (await (await fetcher('https://rows.example/alpha/capabilities')).json()) as {
    capabilities: string[];
  };
  assert.ok(caps.capabilities.includes('passages'));
  assert.ok(caps.capabilities.includes('hybrid'));

  const client = new RowSearch(noFallback, undefined, fetcher);
  const res = (await client.passages(
    { query: 'grid interconnection', topK: 5, nprobe: 8 },
    { snapshot: makeSnapshot('alpha', ['items']) },
  )) as { docs: Array<{ docId: number }> };
  assert.equal(res.docs[0]?.docId, 42);
  assert.equal(seenPassageReq?.query, 'grid interconnection');

  // Withheld column on the table fails closed with 403 even when passages is advertised at top level.
  await assert.rejects(
    client.passages(
      { query: 'grid interconnection', topK: 5, nprobe: 8 },
      { snapshot: makeSnapshot('alpha', ['items'], { items: ['note'] }) },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // Empty or whitespace-only top-level manifest.passages does NOT advertise passages or hybrid.
  for (const emptyCfg of [{}, '   '] as const) {
    const emptyManifest: SearchGraphManifestV2 = {
      ...topLevelManifest,
      passages: emptyCfg,
    };
    const emptyWorker = searchGraphWorker({
      capabilities: ['sparse', 'hybrid'],
      searchV2: async () => ({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:alpha',
        tables: [makeTable('items')],
        rows: [],
        more: false,
        unread: false,
      }),
      searchPassages: async () => ({ docs: [] }),
    });
    const emptyRes = await emptyWorker.fetch(
      new Request('https://rows.example/alpha/capabilities'),
      {
        ROW_SEARCH_BUCKET: {
          get: async (key: string) =>
            key === 'alpha/current.json' ? { json: async () => emptyManifest } : null,
        },
      },
      {},
    );
    const emptyCaps = (await emptyRes.json()) as { capabilities: string[] };
    assert.ok(!emptyCaps.capabilities.includes('passages'));
    assert.ok(!emptyCaps.capabilities.includes('hybrid'));
  }
});
