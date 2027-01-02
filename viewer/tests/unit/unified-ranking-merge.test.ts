/** Unit tests for unified cross-catalog ranking, anti-crowding, literal searchMode forwarding, and top-level manifest.passages. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RowTable, SearchGraphManifestV2 } from '../../search-server/rows';
import { searchGraphWorker } from '../../search-server/serve';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  canonicalMirrorFamily,
  canonicalRecordIdentity,
  computeRecencyBoost,
  deduplicateCanonicalMirrors,
  identityKeys,
  mergeCrossCatalogResults,
  normalizeCrossCatalogScore,
  normalizeTitleKey,
} from '../../src/lib/unified-merge';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import { setTestPlatformContainer } from '../../src/server/container';
import { rowsMentioning } from '../../src/server/cross-catalog';
import type {
  CatalogServicePort,
  SearchEnginePort,
  ViewerPlatformContainer,
} from '../../src/server/ports';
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
    primaryKey: Record<string, unknown>;
    versionId?: string;
  };
};

function makeHit(
  catalogId: string,
  dataset: string,
  key: string | number | Record<string, unknown>,
  title: string,
  extra: Partial<Omit<Hit, 'title' | 'locator'>> & { datasetId?: string | null } = {},
): Hit {
  const { datasetId, ...rest } = extra;
  const primaryKey = typeof key === 'object' ? key : { id: key };
  return {
    title,
    ...rest,
    locator: {
      catalogId,
      catalogTitle: catalogId.toUpperCase(),
      dataset,
      ...(datasetId === null ? {} : { datasetId: datasetId ?? `urn:${catalogId}:${dataset}` }),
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
  assert.deepEqual(
    out.results.map((r) => r.score),
    [1.8, 1.5, 1.2, 0.3, 0.2, 0.1],
  );
});

test('mixed calibrated and raw BM25 scores normalize without cliff, 25 vs 3.8 inversion, exact-pin poisoning, or NaN/negative bugs', () => {
  // Direct helper guards: NaN, ±Infinity, negative, and non-number inputs never corrupt ranking.
  assert.equal(normalizeCrossCatalogScore(12, true), 0.75);
  assert.equal(normalizeCrossCatalogScore(0, true), 0);
  assert.equal(normalizeCrossCatalogScore(-5, true), 0);
  assert.equal(normalizeCrossCatalogScore(-0.5, false), 0);
  assert.equal(normalizeCrossCatalogScore(Number.NaN, true), 0);
  assert.equal(normalizeCrossCatalogScore(Number.NEGATIVE_INFINITY, false), 0);
  assert.equal(normalizeCrossCatalogScore(Number.POSITIVE_INFINITY, true), 1.5);
  assert.equal(normalizeCrossCatalogScore(Number.POSITIVE_INFINITY, false), 3.5);
  assert.equal(normalizeCrossCatalogScore('12' as unknown as number, true), 0);

  // 1) All-raw untagged BM25: 25.0 MUST beat 3.8 (never crush 25.0 below uncompressed 3.8).
  const allRaw = mergeCrossCatalogResults([
    { catalogId: 'raw_hi', results: [makeHit('raw_hi', 'docs', '1', 'Raw 25', { score: 25.0 })] },
    { catalogId: 'raw_lo', results: [makeHit('raw_lo', 'docs', '2', 'Raw 3.8', { score: 3.8 })] },
  ]);
  assert.deepEqual(
    allRaw.results.map((r) => r.title),
    ['Raw 25', 'Raw 3.8'],
  );

  // 2) Explicit calibrated + raw_bm25: 25.0 -> 1.0135, 3.8 -> 0.3608; calibrated 1.2 sits cleanly above both.
  const explicitMixed = mergeCrossCatalogResults([
    {
      catalogId: 'cal',
      scoreScale: 'calibrated',
      results: [
        makeHit('cal', 'bills', 'C-1', 'Cal 1.2', { score: 1.2 }),
        makeHit('cal', 'bills', 'C-2', 'Cal 0.6', { score: 0.6 }),
      ],
    },
    {
      catalogId: 'raw',
      scoreScale: 'raw_bm25',
      results: [
        makeHit('raw', 'reports', 'R-1', 'Raw 25', { score: 25.0 }),
        makeHit('raw', 'reports', 'R-2', 'Raw 3.8', { score: 3.8 }),
      ],
    },
  ]);
  assert.deepEqual(
    explicitMixed.results.map((r) => r.title),
    ['Cal 1.2', 'Raw 25', 'Cal 0.6', 'Raw 3.8'],
  );
  // Output .score fields are never mutated.
  assert.deepEqual(
    explicitMixed.results.map((r) => r.score),
    [1.2, 25.0, 0.6, 3.8],
  );

  // 3) Untagged merge with high raw BM25 uses continuous strictly-monotonic shoulder curve (no cliff, no inversion).
  const heuristicMixed = mergeCrossCatalogResults([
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
        makeHit('raw', 'reports', 'R-1', 'Raw 36', { score: 36.0 }),
        makeHit('raw', 'reports', 'R-2', 'Raw 12', { score: 12.0 }),
        makeHit('raw', 'reports', 'R-3', 'Raw 3', { score: 3.0 }),
      ],
    },
  ]);
  assert.deepEqual(
    heuristicMixed.results.map((r) => r.title),
    ['Raw 36', 'Raw 12', 'Raw 3', 'Calibrated Top', 'Calibrated Mid'],
  );

  // 4) Stage-0 exact pin of 4.2 MUST NOT misclassify a calibrated catalog as raw_bm25.
  const exactPinCal = mergeCrossCatalogResults([
    {
      catalogId: 'cal_a',
      exactMatch: true,
      results: [
        makeHit('cal_a', 'bills', 'EX-1', 'Exact 4.2', { score: 4.2 }),
        makeHit('cal_a', 'bills', 'A-1', 'Cal A Body 1.2', { score: 1.2 }),
      ],
    },
    {
      catalogId: 'cal_b',
      results: [makeHit('cal_b', 'bills', 'B-1', 'Cal B Body 1.0', { score: 1.0 })],
    },
    {
      catalogId: 'raw_c',
      scoreScale: 'raw_bm25',
      results: [makeHit('raw_c', 'reports', 'R-1', 'Raw 25', { score: 25.0 })],
    },
  ]);
  assert.deepEqual(
    exactPinCal.results.map((r) => r.title),
    ['Exact 4.2', 'Cal A Body 1.2', 'Raw 25', 'Cal B Body 1.0'],
  );

  // 5) Negative, NaN, ±Infinity, and string scores never invert or boost under damping.
  const weirdScores = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      results: [
        makeHit('alpha', 'docs', '1', 'Repeated', { score: -0.5 }),
        makeHit('alpha', 'docs', '2', 'Repeated', { score: -0.5 }),
        makeHit('alpha', 'docs', '3', 'Positive Low', { score: 0.2 }),
        makeHit('alpha', 'docs', '4', 'NaN Score', { score: Number.NaN }),
        makeHit('alpha', 'docs', '5', 'Inf Score', { score: Number.POSITIVE_INFINITY }),
        makeHit('alpha', 'docs', '6', 'Str Score', { score: '12' as unknown as number }),
      ],
    },
  ]);
  assert.equal(weirdScores.results[0]!.title, 'Positive Low');
  assert.ok(weirdScores.results.length === 6);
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
  assert.ok(
    strongSecond.results.slice(0, 10).some((r) => r.locator?.catalogId === 'beta'),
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

test('Stage-0 exact-ID match pins #1 above higher-scoring full-text hits and suppresses shared-URN duplicates', () => {
  const merged = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      exactMatch: false,
      results: [
        makeHit('alpha', 'bills', '119-hr-99', 'Higher Scoring Mention', {
          score: 2.9,
          datasetId: 'urn:shared:bills',
        }),
        makeHit('alpha', 'bills', '119-hr-1', 'Duplicate Mirror Mention', {
          score: 1.2,
          datasetId: 'urn:shared:bills',
        }),
      ],
    },
    {
      catalogId: 'beta',
      exactMatch: true,
      results: [
        makeHit('beta', 'bills', '119-HR-1', 'Exact Target Bill', {
          score: 0.8,
          datasetId: 'urn:shared:bills',
        }),
        makeHit('beta', 'bills', '119-hr-2', 'Secondary Hit', {
          score: 0.7,
          datasetId: 'urn:shared:bills',
        }),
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

test('dedup preserves distinct-URN and alias-only cross-catalog hits while deduplicating shared URNs, mixed-case composite PKs, and same-catalog aliases', () => {
  // Planted negative control: generic dataset alias "documents" with id=1 across distinct URNs MUST NOT collide.
  const distinctUrn = mergeCrossCatalogResults([
    {
      catalogId: 'catalog-a',
      results: [
        makeHit('catalog-a', 'documents', 1, 'Doc A', {
          score: 1.2,
          datasetId: 'urn:a:documents',
        }),
      ],
    },
    {
      catalogId: 'catalog-b',
      results: [
        makeHit('catalog-b', 'documents', 1, 'Doc B', {
          score: 1.1,
          datasetId: 'urn:b:documents',
        }),
      ],
    },
  ]);
  assert.equal(distinctUrn.deduplicatedCount, 0);
  assert.deepEqual(
    distinctUrn.results.map((r) => r.title),
    ['Doc A', 'Doc B'],
  );

  // Planted negative control: missing datasetId across distinct catalogs MUST NOT collide on bare alias.
  const aliasOnlyCross = mergeCrossCatalogResults([
    {
      catalogId: 'catalog-a',
      results: [makeHit('catalog-a', 'documents', 1, 'Alias A', { score: 1.2, datasetId: null })],
    },
    {
      catalogId: 'catalog-b',
      results: [makeHit('catalog-b', 'documents', 1, 'Alias B', { score: 1.1, datasetId: null })],
    },
  ]);
  assert.equal(aliasOnlyCross.deduplicatedCount, 0);
  assert.equal(aliasOnlyCross.results.length, 2);

  // Mixed-case composite PK keys normalize BEFORE sorting.
  const keyA = canonicalRecordIdentity(
    makeHit('alpha', 'filings', { B: '1', a: '2' }, 'One', {
      datasetId: 'urn:shared:filings',
    }),
  );
  const keyB = canonicalRecordIdentity(
    makeHit('beta', 'FILINGS', { b: '1', a: '2' }, 'Two', {
      datasetId: 'URN:SHARED:FILINGS',
    }),
  );
  assert.equal(keyA, keyB);

  // Non-finite PK scalars do not throw.
  assert.equal(
    typeof canonicalRecordIdentity(
      makeHit('alpha', 'filings', { n: Number.NaN, inf: Number.POSITIVE_INFINITY }, 'Odd PK'),
    ),
    'string',
  );

  // Same-catalog dedup normalizes `-`/`_` aliases and handles exact-vs-body when one copy omits datasetId.
  const sameCatalog = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      exactMatch: true,
      results: [
        makeHit('alpha', 'my-docs', 'X-1', 'Exact Local', {
          score: 1.0,
          datasetId: 'urn:alpha:my-docs',
        }),
        makeHit('alpha', 'my_docs', 'x-1', 'Body Local', {
          score: 0.9,
          datasetId: null,
        }),
      ],
    },
  ]);
  assert.equal(sameCatalog.deduplicatedCount, 1);
  assert.deepEqual(
    sameCatalog.results.map((r) => r.title),
    ['Exact Local'],
  );

  // Shared-URN mirrors keep higher score, non-degraded, and richer metadata.
  const sharedUrn = mergeCrossCatalogResults([
    {
      catalogId: 'alpha',
      results: [
        makeHit('alpha', 'filings', 'F-1', 'Lower Score Copy', {
          score: 0.6,
          datasetId: 'urn:shared:filings',
        }),
      ],
    },
    {
      catalogId: 'beta',
      results: [
        makeHit('beta', 'filings', 'f-1', 'Higher Score Copy', {
          score: 1.4,
          datasetId: 'urn:shared:filings',
        }),
      ],
    },
    {
      catalogId: 'alpha',
      degraded: true,
      results: [
        makeHit('alpha', 'filings', 'F-2', 'Degraded Copy', {
          score: 1.0,
          datasetId: 'urn:shared:filings',
          snippet: { text: 'body', spans: [] },
        }),
      ],
    },
    {
      catalogId: 'beta',
      degraded: false,
      results: [
        makeHit('beta', 'filings', 'F-2', 'Healthy Copy', {
          score: 1.0,
          datasetId: 'urn:shared:filings',
        }),
      ],
    },
    {
      catalogId: 'alpha',
      degraded: false,
      results: [
        makeHit('alpha', 'filings', 'F-3', 'Sparse Copy', {
          score: 1.0,
          datasetId: 'urn:shared:filings',
        }),
      ],
    },
    {
      catalogId: 'beta',
      degraded: false,
      results: [
        makeHit('beta', 'filings', 'F-3', 'Rich Copy', {
          score: 1.0,
          datasetId: 'urn:shared:filings',
          publication_date: '2026-01-01',
          source_url: 'https://example.org/f-3',
          metadata: { status: 'final' },
        }),
      ],
    },
  ]);
  assert.deepEqual(sharedUrn.results.map((r) => r.title).sort(), [
    'Healthy Copy',
    'Higher Score Copy',
    'Rich Copy',
  ]);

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

  // Even shared-URN mirrored ties pick the exact same winner regardless of input order.
  const aMirror = {
    catalogId: 'alpha',
    results: [
      makeHit('alpha', 'items', 'same', 'Alpha Copy', {
        score: 1.0,
        datasetId: 'urn:shared:items',
      }),
    ],
  };
  const bMirror = {
    catalogId: 'beta',
    results: [
      makeHit('beta', 'items', 'same', 'Beta Copy', {
        score: 1.0,
        datasetId: 'urn:shared:items',
      }),
    ],
  };
  assert.deepEqual(
    mergeCrossCatalogResults([aMirror, bMirror]).results.map((r) => r.title),
    mergeCrossCatalogResults([bMirror, aMirror]).results.map((r) => r.title),
  );
});

test('unscored fallback mixed with scored hits never outranks strong scored hits, and rowsMentioning uses unified merge', async () => {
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

  // rowsMentioning delegates to mergeCrossCatalogResults so strong scored hits beat weak ones.
  const alpha = makeSnapshot('alpha', ['bills']);
  const beta = makeSnapshot('beta', ['notes']);
  const fetcher = v2Fetch({
    alpha: [
      { dataset: 'bills', key: ['A-1'], title: 'Strong Alpha 1', score: 1.7 },
      { dataset: 'bills', key: ['A-2'], title: 'Strong Alpha 2', score: 1.4 },
    ],
    beta: [{ dataset: 'notes', key: ['B-1'], title: 'Weak Beta 1', score: 0.2 }],
  });
  const service = {
    list: async () => ({ catalogs: [{ id: 'alpha' }, { id: 'beta' }], unavailable: [] }),
    snapshot: async (id: string) => (id === 'beta' ? beta : alpha),
  } as unknown as CatalogServicePort;
  const found = await rowsMentioning(service, new RowSearch(noFallback, undefined, fetcher), {
    query: 'grid',
    limit: 3,
  });
  assert.equal(found.outcome, 'looked');
  assert.deepEqual(found.outcome === 'looked' ? found.hits.map((h) => h.title) : [], [
    'Strong Alpha 1',
    'Strong Alpha 2',
    'Weak Beta 1',
  ]);
});

test('searchMode=literal forwards through GET/POST /api/search, RowSearch, and serve.ts; duplicate/invalid fail closed 400 before snapshot; identifier returns 501 on v1 workers', async () => {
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

  let snapshotCalls = 0;
  let listCalls = 0;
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
      list: async () => {
        listCalls += 1;
        return { catalogs: [{ id: 'alpha' }, { id: 'beta' }], unavailable: [] };
      },
      snapshot: async (id) => {
        snapshotCalls += 1;
        return id === 'beta' ? beta : alpha;
      },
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
    // 1) Invalid & duplicate searchMode fail closed 400 BEFORE snapshot reads.
    for (const queryString of [
      'catalogId=alpha&q=x&searchMode=fuzzy',
      'catalogId=alpha&q=x&searchMode=',
      'catalogId=alpha&q=x&searchMode=LITERAL',
      'catalogId=alpha&q=x&searchMode=literal&searchMode=fuzzy',
      'catalogId=alpha&q=x&searchMode=literal&searchMode=literal',
      'catalogIds=alpha,beta&q=x&searchMode=fuzzy',
      'catalogIds=all&q=x&searchMode=fuzzy',
      'catalogIds=all&q=x&searchMode=literal&searchMode=literal',
    ]) {
      const badGet = await searchGet({
        url: new URL(`https://viewer.example/api/search?${queryString}`),
        request: new Request(`https://viewer.example/api/search?${queryString}`),
        locals,
      } as never);
      assert.equal(badGet.status, 400, `expected 400 for ${queryString}`);
    }
    assert.equal(listCalls, 0);
    assert.equal(snapshotCalls, 0);

    // 2) GET single-catalog with searchMode=literal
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

    // 3) GET cross-catalog with searchMode=literal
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

    // 4) POST single-catalog with searchMode=literal AND hybrid forces mode='sparse' and preserves searchMode='literal'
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

    // 5) POST cross-catalog with searchMode=literal forwards to all catalogs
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
    for (const b of capturedWorkerBodies.slice(beforePostCross)) {
      assert.equal(b.searchMode, 'literal');
      assert.equal(b.mode, 'sparse');
    }

    // 6) Invalid POST/RowSearch/worker searchMode fail closed 400.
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

    // 7) enclave_private 403 still wins over invalid/duplicate searchMode on GET, POST, and searchAll.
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

  // 8) Legacy v1 worker (lacking searchV2) rejects searchMode='identifier' with 501, while allowing 'literal'.
  const legacyWorker = searchGraphWorker(async () => [
    JSON.stringify([['1'], 'Exact', 'Exact text', '', '', '']),
  ]);
  const legacyBucket = {
    get: async (key: string) =>
      key === 'alpha/current.json' ? { json: async () => manifest } : null,
  };
  const legacyIdRes = await legacyWorker.fetch(
    new Request('https://rows.example/alpha/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'exact', mode: 'sparse', searchMode: 'identifier' }),
    }),
    { ROW_SEARCH_BUCKET: legacyBucket },
    {},
  );
  assert.equal(legacyIdRes.status, 501);
  const legacyLitRes = await legacyWorker.fetch(
    new Request('https://rows.example/alpha/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'exact', mode: 'sparse', searchMode: 'literal' }),
    }),
    { ROW_SEARCH_BUCKET: legacyBucket },
    {},
  );
  assert.equal(legacyLitRes.status, 200);
});

test('top-level manifest.passages works with fail-closed enclave_private, cross-dataset disclosure, and empty-config guards', async () => {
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

  // Withheld column on the table fails closed with 403.
  await assert.rejects(
    client.passages(
      { query: 'grid interconnection', topK: 5, nprobe: 8 },
      { snapshot: makeSnapshot('alpha', ['items'], { items: ['note'] }) },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // 2-dataset catalog: items is public in planes.search, secret_notes is withheld OUTSIDE planes.search -> 403!
  await assert.rejects(
    client.passages(
      { query: 'grid interconnection', topK: 5, nprobe: 8 },
      { snapshot: makeSnapshot('alpha', ['items', 'secret_notes'], { secret_notes: ['note'] }) },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // Planted negative controls: BOTH audienceScope & audience_scope enclave_private on top-level manifest.passages
  // fail closed 403 on GET /capabilities AND POST /passages/search (both with and without engine.searchPassages), with 0 passage R2 GETs.
  for (const enclaveCfg of [
    { audienceScope: 'enclave_private' },
    { audience_scope: 'enclave_private' },
    { manifestKey: 'alpha/passages/manifest.json', audienceScope: 'enclave_private' },
  ] as const) {
    const enclaveManifest: SearchGraphManifestV2 = {
      ...topLevelManifest,
      passages: enclaveCfg,
    };
    for (const withSearchPassages of [true, false]) {
      let passageGets = 0;
      let engineCalled = false;
      const enclaveWorker = searchGraphWorker({
        capabilities: ['sparse', 'hybrid'],
        searchV2: async () => {
          engineCalled = true;
          return {
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:alpha',
            tables: [makeTable('items')],
            rows: [],
            more: false,
            unread: false,
          };
        },
        ...(withSearchPassages
          ? {
              searchPassages: async () => {
                engineCalled = true;
                return { docs: [] };
              },
            }
          : {}),
      });
      const enclaveBucket = {
        get: async (key: string) => {
          if (key === 'alpha/current.json') return { json: async () => enclaveManifest };
          passageGets += 1;
          return null;
        },
      };
      const capRes = await enclaveWorker.fetch(
        new Request('https://rows.example/alpha/capabilities'),
        { ROW_SEARCH_BUCKET: enclaveBucket },
        {},
      );
      assert.equal(capRes.status, 403);
      assert.equal(((await capRes.json()) as { code?: string }).code, 'disclosure_refused');

      const pasRes = await enclaveWorker.fetch(
        new Request('https://rows.example/alpha/passages/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'grid', topK: 5, nprobe: 8 }),
        }),
        { ROW_SEARCH_BUCKET: enclaveBucket },
        {},
      );
      assert.equal(pasRes.status, 403);
      assert.equal(((await pasRes.json()) as { code?: string }).code, 'disclosure_refused');

      const hybRes = await enclaveWorker.fetch(
        new Request('https://rows.example/alpha/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'grid', mode: 'hybrid' }),
        }),
        { ROW_SEARCH_BUCKET: enclaveBucket },
        {},
      );
      assert.equal(hybRes.status, 403);
      assert.equal(engineCalled, false);
      assert.equal(passageGets, 0);
    }
  }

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

test('calibrated_v1 tiers and effective scores order searchAll and preserve group counts and vector options', async () => {
  const row = (title: string, tier: number, effectiveScore: number, score: number) => ({
    dataset: 'items',
    key: [title],
    title,
    score,
    groupId: 0,
    groupSize: 9,
    collapsedCount: 3,
    rank: {
      scoreScale: 'calibrated_v1',
      tier,
      effectiveScore,
      score: effectiveScore,
      rawScore: score,
      plane: 'hybrid',
      authorityWeight: 1,
    },
  });
  const sent: Record<string, unknown>[] = [];
  const fetcher = v2Fetch(
    {
      alpha: [row('weak', 2, 0.9, 99), row('second', 1, 0.4, 12)],
      beta: [row('best', 1, 0.8, 0.1)],
    },
    { onSearch: (_, req) => sent.push(req) },
  );
  const opts = {
    collapseGroups: true,
    groupCollapseStage: 'window_rollup' as const,
    useSuperIndex: false,
    queryVector: [1, 0.25],
    queryVectorSpace: 'space',
  };
  const engine = new RowSearch(noFallback, undefined, fetcher);
  const out = (await engine.searchAll(
    { catalogIds: 'all', query: 'energy', limit: 6, page: 1, ...opts },
    { snapshots: [makeSnapshot('alpha'), makeSnapshot('beta')] },
  )) as { results: Array<Hit & import('../../src/lib/search-rank').RowRanking> };
  assert.deepEqual(
    out.results.map((r) => r.title),
    ['best', 'second', 'weak'],
  );
  const hit = out.results[0]!;
  assert.equal(hit.groupId, 0);
  assert.equal(hit.groupSize, 9);
  assert.equal(hit.collapsedCount, 3);
  assert.equal(hit.duplicateCount, 3);
  assert.deepEqual(hit.rank, row('best', 1, 0.8, 0.1).rank);
  assert.equal(sent.length, 2);
  for (const req of sent) for (const [k, v] of Object.entries(opts)) assert.deepEqual(req[k], v);
});

function rankedHit(catalog: string, id: string, title: string, effectiveScore: number, tier = 3) {
  return {
    ...makeHit(catalog, 'items', id, title),
    rank: {
      scoreScale: 'calibrated_v1',
      tier,
      score: effectiveScore,
      effectiveScore,
      rawScore: 99,
      plane: 'hybrid',
      authorityWeight: 1,
    },
  };
}

test('calibrated title damping and catalog decay use effective scores within each tier', () => {
  const strongest = rankedHit('alpha', '1', 'Report', 1);
  const repeat = rankedHit('alpha', '2', 'REPORT!', 0.99);
  const distinct = rankedHit('alpha', '3', 'Brief', 0.91);
  const other = rankedHit('beta', '4', 'Other', 0.89);
  const merged = mergeCrossCatalogResults([
    { results: [repeat, distinct, strongest] },
    { results: [other] },
  ]);
  // 0.91 / 1.06 falls behind 0.89. The repeated title is damped to 0.99 * 0.60 before decay.
  assert.deepEqual(merged.results, [strongest, other, distinct, repeat]);
  assert.equal(repeat.rank.effectiveScore, 0.99);
});

test('mixed catalogs compare legacy BM25 with tier 3 hits and keep exact pins and stronger tiers first', () => {
  const pin = makeHit('legacy', 'items', '0', 'Pinned', { score: 0 });
  const legacy = makeHit('legacy', 'items', '1', 'Legacy', { score: 4 });
  const body = rankedHit('beta', '2', 'All concepts', 0.1, 2);
  const strong = rankedHit('beta', '3', 'Strong', 0.8);
  const weak = rankedHit('beta', '4', 'Weak', 0.2);
  const mirror = rankedHit('legacy', '1', 'Weak mirror', 0.01);
  const groups = [
    { results: [pin, legacy], exactMatch: true },
    { results: [weak, strong, body, mirror] },
  ];
  for (const input of [groups, [...groups].reverse()]) {
    const merged = mergeCrossCatalogResults(input);
    assert.deepEqual(merged.results, [pin, body, strong, legacy, weak]);
    assert.equal(merged.deduplicatedCount, 1);
  }
});

test('ID tier, abstention and dated duplicate selection precede title damping without changing ranks', () => {
  const nowDate = '2026-01-01';
  const merge = (results: unknown[]) =>
    mergeCrossCatalogResults([{ results }], { nowDate }).results;
  const row = (
    id: string,
    score: number,
    tier: number,
    plane = 'sparse',
    date: string | null = null,
  ) => {
    const hit = rankedHit('alpha', id, id, score, tier);
    return { ...hit, rank: { ...hit.rank, plane }, publication_date: date };
  };
  const pk = row('key', 0.01, 0, 'exact');
  const secondary = row('code', 0.08, 0);
  const text = row('title', 1, 1, 'dense', nowDate);
  const body = row('body', 1, 2);
  const abstain = row('no evidence', 0, 0, 'sparse', nowDate);
  const weak = row('weak', 0.001, 3);
  assert.deepEqual(merge([text, abstain, body, secondary, pk, weak]), [
    pk,
    secondary,
    text,
    body,
    weak,
    abstain,
  ]);
  assert.deepEqual(merge([row('key', 1, 0), pk]), [pk]);
  const older = row('old', 0.61, 1);
  const recent = row('new', 0.5, 1, 'sparse', nowDate);
  const before = structuredClone(recent.rank);
  assert.deepEqual(merge([older, recent]), [recent, older]);
  const posted = { ...recent, publication_date: '2026-01-01 15:30:00' };
  assert.deepEqual(merge([older, posted]), [posted, older]);
  assert.deepEqual(recent.rank, before);
  assert.equal(Object.keys(recent.rank).length, 7);
  assert.deepEqual(merge([recent, row('relevant', 0.63, 1)]).at(0), row('relevant', 0.63, 1));
  assert.equal(merge([older, { ...recent, recencyPolicy: 'none' }])[0], older);
  const repeated = { ...recent, title: older.title };
  assert.equal(merge([older, repeated])[0], repeated);
  assert.equal(merge([pk, row('stronger', 0.05, 0, 'exact', nowDate)])[1], pk);
  assert.deepEqual(
    merge([row('fresh', 0.01, 0, 'exact', nowDate), row('older', 0.05, 0, 'exact')])[0],
    row('older', 0.05, 0, 'exact'),
  );
});

test('hyperbolic recency checks calendar days, policy and the future bound', () => {
  const opts = { nowDate: '2026-01-01' };
  for (const invalid of [null, undefined, '', 'not a date', '2025-02-29', '2026-13-01'])
    assert.equal(computeRecencyBoost(invalid, opts), 0);
  assert.equal(computeRecencyBoost('2027-01-01', opts), 0.12);
  assert.equal(computeRecencyBoost('2025-01-01', opts), 0.06);
  assert.equal(computeRecencyBoost('2026-01-01', { ...opts, recencyPolicy: 'none' }), 0);
  assert.equal(computeRecencyBoost('2025-12-31', { ...opts, halfLifeDays: 1, beta: 0.2 }), 0.1);
});

test('recency uses the UTC day of ISO and Parquet timestamps', () => {
  const opts = { nowDate: '2026-01-01', halfLifeDays: 1 };
  for (const value of [
    '2026',
    '2026-01-01T00:00:00Z',
    '2026-01-01T15:30:00-05:00',
    '2026-01-01 15:30:00',
    '2026-01-01 00:01:02.123456',
    '2025-12-31T23:30-01:00',
  ])
    assert.equal(computeRecencyBoost(value, opts), 0.12, value);
  assert.equal(computeRecencyBoost('2026-01-01T00:30:00.123+01:00', opts), 0.06);
  assert.equal(computeRecencyBoost('2025-12-31 23:59:59.999999', opts), 0.06);
  assert.equal(computeRecencyBoost('2024-02-29T12:34Z', { nowDate: '2024-02-29' }), 0.12);
  for (const invalid of [
    '2025-02-29T00:00:00Z',
    '2025-04-31 23:59:59-01:00',
    '2026-01-01T25:00:00Z',
    '2026-01-01 12:60',
    '2026-01-01T12:00:60Z',
    '2026-01-01T12:00+24:00',
    '2026-01-01T12:00Zjunk',
  ])
    assert.equal(computeRecencyBoost(invalid, opts), 0, invalid);
});

test('binary64 neighbors never invert normalization, even near overflow', () => {
  for (const center of [12 + 2 ** -51, 22.5, 32, Number.MAX_VALUE]) {
    const floats = new Float64Array([center]);
    const bits = new BigUint64Array(floats.buffer);
    const origin = bits[0]!;
    let previous = 0;
    for (let offset = -8n; offset <= 8n; offset++) {
      bits[0] = origin + offset;
      if (!Number.isFinite(floats[0]!)) break;
      const normalized = normalizeCrossCatalogScore(floats[0]!, true);
      assert.ok(normalized >= previous && normalized < 1.5, String(floats[0]));
      previous = normalized;
    }
  }
});

test('a losing bridge still joins both identities, including aliases of a pinned hit', () => {
  const a = makeHit('alpha', 'items', 7, 'A', { datasetId: 'urn:shared', score: 1 });
  const b = makeHit('beta', 'items', 7, 'B', { datasetId: 'urn:shared', score: 0.1 });
  const c = makeHit('beta', 'items', 7, 'C', { datasetId: null, score: 0.8 });
  for (const results of [
    [a, b, c],
    [b, c, a],
    [a, c, b],
    [c, b, a],
  ]) {
    const merged = mergeCrossCatalogResults([{ results }]);
    assert.deepEqual(merged.results, [a]);
    assert.equal(merged.deduplicatedCount, 2);
  }
  assert.deepEqual(
    mergeCrossCatalogResults([{ results: [a], exactMatch: true }, { results: [c, b] }]).results,
    [a],
  );
});

test('secondary IDs, prior tiers and collapsed groups cannot damp the next title', () => {
  const id = rankedHit('alpha', 'id', 'Same', 0.1, 0);
  const title = rankedHit('alpha', '1', 'Same', 0.9, 1);
  const rival = rankedHit('beta', '2', 'Other', 0.88, 1);
  const third = rankedHit('alpha', '3', 'Same', 0.9, 2);
  const fourth = rankedHit('beta', '4', 'Other title', 0.88, 2);
  const merged = mergeCrossCatalogResults([{ results: [third, rival, title, id, fourth] }]);
  assert.deepEqual(merged.results, [id, title, rival, third, fourth]);
  const grouped = { ...rankedHit('alpha', '0', 'Same', 1, 1), groupId: 3 };
  const competitor = rankedHit('alpha', '5', 'Another', 0.8, 1);
  assert.deepEqual(mergeCrossCatalogResults([{ results: [grouped, competitor, title] }]).results, [
    grouped,
    title,
    competitor,
  ]);
  const equal = rankedHit('alpha', '9', 'Same', 0.9, 1);
  for (const results of [
    [equal, title],
    [title, equal],
  ])
    assert.deepEqual(mergeCrossCatalogResults([{ results }]).results, [title, equal]);
});

test('ddk-a88j: canonical mirror aliasKeys collapse domain-typed mirror families and damp identical titles while keeping generic { id } separate', () => {
  const positivePairs: Array<{
    name: string;
    left: Hit;
    right: Hit;
    family: string;
    collapseGroups?: boolean;
  }> = [
    {
      name: 'bills',
      family: 'typed:bill_id',
      left: makeHit('spicygov', 'congress-bills', { bill_id: '119-HR-1' }, 'Bill A', {
        score: 0.8,
        datasetId: 'urn:spicygov:congress-bills',
      }),
      right: makeHit('congressional-tech', 'bills', { bill_id: '119_hr_1' }, 'Bill B', {
        score: 1.1,
        datasetId: 'urn:ct:bills',
      }),
    },
    {
      name: 'cfr-parts vs atlas-concepts (urn)',
      family: 'typed:cfr_part',
      left: makeHit('refspec', 'cfr-parts', { cfr_title: 42, cfr_part: '0438' }, '42 CFR Part 438', {
        score: 0.9,
        datasetId: 'urn:refspec:cfr-parts',
      }),
      right: makeHit(
        'refspec',
        'atlas-concepts',
        { resource: 'urn:refspec:cfr:title-42:part-438' },
        'Managed Care Concept',
        { score: 1.2, datasetId: 'urn:refspec:atlas-concepts' },
      ),
    },
    {
      name: 'cfr-parts vs atlas-concepts (url)',
      family: 'typed:cfr_part',
      left: makeHit('refspec', 'cfr-parts', { cfr_title: '40', cfr_part: '262' }, '40 CFR 262', {
        score: 1.0,
        datasetId: 'urn:refspec:cfr-parts',
      }),
      right: makeHit(
        'refspec',
        'atlas-concepts',
        { resource: 'https://refspec.example/cfr/40/262' },
        'Generator Standards',
        { score: 0.7, datasetId: 'urn:refspec:atlas-concepts' },
      ),
    },
    {
      name: 'dockets',
      family: 'typed:docket_id',
      left: makeHit('spicygov', 'dockets', { docket_id: 'EPA-HQ-OLEM-2019-0341' }, 'Docket A', {
        score: 0.7,
        datasetId: 'urn:spicygov:dockets',
      }),
      right: makeHit('spicyregs', 'dockets', { docket_id: 'epa-hq-olem-2019-0341' }, 'Docket B', {
        score: 1.3,
        datasetId: 'urn:spicyregs:dockets',
      }),
    },
    {
      name: 'federal-register composite vs single (collapseGroups=true)',
      family: 'typed:document_number',
      collapseGroups: true,
      left: makeHit(
        'spicygov',
        'federal-register',
        { document_number: '2024-08363', publication_date: '2024-04-22' },
        'FR Rule A',
        { score: 0.9, datasetId: 'urn:spicygov:federal-register' },
      ),
      right: makeHit(
        'spicyregs',
        'federal-register',
        { document_number: '2024-08363' },
        'FR Rule B',
        { score: 1.0, datasetId: 'urn:spicyregs:federal-register' },
      ),
    },
    {
      name: 'unified-agenda vs regulatory-agenda-items (collapseGroups=true)',
      family: 'typed:rin',
      collapseGroups: true,
      left: makeHit(
        'spicygov',
        'unified-agenda',
        { rin: '0938-AU68', agenda_edition: '202410' },
        'Agenda A',
        { score: 0.85, datasetId: 'urn:spicygov:unified-agenda' },
      ),
      right: makeHit('spicyregs', 'regulatory-agenda-items', { rin: '0938-au68' }, 'Agenda B', {
        score: 1.05,
        datasetId: 'urn:spicyregs:regulatory-agenda-items',
      }),
    },
    {
      name: 'fcc-filings',
      family: 'typed:id_submission',
      left: makeHit('spicygov', 'fcc-filings', { id_submission: '10482910' }, 'FCC A', {
        score: 0.8,
        datasetId: 'urn:spicygov:fcc-filings',
      }),
      right: makeHit('spicyregs', 'fcc-filings', { id_submission: '10482910' }, 'FCC B', {
        score: 0.95,
        datasetId: 'urn:spicyregs:fcc-filings',
      }),
    },
    {
      name: 'lobbying-filings',
      family: 'typed:filing_uuid',
      left: makeHit(
        'spicygov',
        'lobbying-filings',
        { filing_uuid: 'ABCD-1234-5678' },
        'Lobby A',
        { score: 1.0, datasetId: 'urn:spicygov:lobbying-filings' },
      ),
      right: makeHit(
        'spicyregs',
        'lobbying-filings',
        { filing_uuid: 'abcd-1234-5678' },
        'Lobby B',
        { score: 0.6, datasetId: 'urn:spicyregs:lobbying-filings' },
      ),
    },
    {
      name: 'state-comments',
      family: 'typed:state_comment',
      left: makeHit(
        'spicygov',
        'state-comments',
        { jurisdiction: 'CA', comment_id: 'CMT-42' },
        'Comment A',
        { score: 0.7, datasetId: 'urn:spicygov:state-comments' },
      ),
      right: makeHit(
        'spicyregs',
        'state-comments',
        { jurisdiction: 'ca', comment_id: 'cmt-42' },
        'Comment B',
        { score: 1.1, datasetId: 'urn:spicyregs:state-comments' },
      ),
    },
    {
      name: 'members',
      family: 'typed:bioguide_id',
      left: makeHit('spicygov', 'members', { bioguide_id: 'D000191' }, 'Member A', {
        score: 0.8,
        datasetId: 'urn:spicygov:members',
      }),
      right: makeHit('congressional-tech', 'members', { bioguide_id: 'd000191' }, 'Member B', {
        score: 1.2,
        datasetId: 'urn:ct:members',
      }),
    },
  ];

  for (const { name, left, right, family, collapseGroups = false } of positivePairs) {
    assert.ok(left.locator && right.locator, `${name} locators`);
    assert.equal(
      canonicalMirrorFamily(
        left.locator.catalogId,
        left.locator.dataset,
        undefined,
        left.locator.primaryKey,
        collapseGroups,
      ),
      family,
      `${name} left family`,
    );
    assert.equal(
      canonicalMirrorFamily(
        right.locator.catalogId,
        right.locator.dataset,
        undefined,
        right.locator.primaryKey,
        collapseGroups,
      ),
      family,
      `${name} right family`,
    );
    const merged = mergeCrossCatalogResults(
      [
        { catalogId: left.locator.catalogId, results: [left] },
        { catalogId: right.locator.catalogId, results: [right] },
      ],
      { collapseGroups },
    );
    assert.equal(merged.deduplicatedCount, 1, `${name} should collapse`);
    assert.equal(merged.results.length, 1, `${name} single winner`);
    const expectedWinner = (left.score ?? 0) >= (right.score ?? 0) ? left.title : right.title;
    assert.equal(merged.results[0]?.title, expectedWinner, `${name} keeps highest-ranked copy`);
  }

  // Exact Tier-0 pin beats higher-scoring body mirror copy.
  const pinMerged = mergeCrossCatalogResults([
    {
      catalogId: 'spicygov',
      exactMatch: true,
      results: [makeHit('spicygov', 'congress-bills', { bill_id: '119-hr-7' }, 'Pinned Bill', { score: 0.5 })],
    },
    {
      catalogId: 'congressional-tech',
      results: [makeHit('congressional-tech', 'bills', { bill_id: '119-hr-7' }, 'Body Mirror', { score: 2.0 })],
    },
  ]);
  assert.equal(pinMerged.deduplicatedCount, 1);
  assert.equal(pinMerged.exactCount, 1);
  assert.deepEqual(
    pinMerged.results.map((r) => r.title),
    ['Pinned Bill'],
  );

  // groupTitleKey damps unmerged identical-title mirrors across catalog/dataset names.
  const damped = mergeCrossCatalogResults([
    {
      catalogId: 'spicygov',
      results: [
        makeHit('spicygov', 'congress-bills', { bill_id: '119-hr-10' }, 'Clean Water Act', {
          score: 1.0,
        }),
      ],
    },
    {
      catalogId: 'congressional-tech',
      results: [
        makeHit('congressional-tech', 'bills', { bill_id: '118-hr-10' }, 'Clean Water Act', {
          score: 0.95,
        }),
        makeHit('congressional-tech', 'bills', { bill_id: '118-hr-11' }, 'Safe Drinking Water', {
          score: 0.85,
        }),
      ],
    },
  ]);
  assert.deepEqual(
    damped.results.map((r) => r.title),
    ['Clean Water Act', 'Safe Drinking Water', 'Clean Water Act'],
  );

  // Negative controls: generic { id }, non-CFR concepts, CFR sections, 3-key composites, mismatched jurisdiction.
  const negatives: Array<[string, Hit, Hit]> = [
    [
      'generic { id } across documents',
      makeHit('catalog-a', 'documents', { id: 'DOC-1' }, 'Doc A', {
        score: 1.0,
        datasetId: 'urn:a:documents',
      }),
      makeHit('catalog-b', 'documents', { id: 'DOC-1' }, 'Doc B', {
        score: 0.9,
        datasetId: 'urn:b:documents',
      }),
    ],
    [
      'non-CFR concept vs cfr-part',
      makeHit('refspec', 'cfr-parts', { cfr_title: 42, cfr_part: 438 }, '42 CFR 438', { score: 1.0 }),
      makeHit(
        'refspec',
        'atlas-concepts',
        { resource: 'urn:refspec:topic:clean-air' },
        'Clean Air Concept',
        { score: 0.9 },
      ),
    ],
    [
      'CFR section vs cfr-part',
      makeHit('refspec', 'cfr-parts', { cfr_title: 42, cfr_part: 438 }, '42 CFR 438', { score: 1.0 }),
      makeHit('refspec', 'atlas-concepts', { resource: '42 CFR 438.6' }, 'Section 438.6', {
        score: 0.9,
      }),
    ],
    [
      '3-column child table vs federal-register',
      makeHit(
        'spicygov',
        'federal-register',
        { document_number: '2024-08363', publication_date: '2024-04-22' },
        'FR Rule',
        { score: 1.0 },
      ),
      makeHit(
        'spicygov',
        'federal-register-cfr-references',
        { document_number: '2024-08363', publication_date: '2024-04-22', idx: 1 },
        'CFR Ref',
        { score: 0.9 },
      ),
    ],
    [
      'state-comments different jurisdiction',
      makeHit(
        'spicygov',
        'state-comments',
        { jurisdiction: 'CA', comment_id: 'CMT-42' },
        'CA Comment',
        { score: 1.0 },
      ),
      makeHit(
        'spicyregs',
        'state-comments',
        { jurisdiction: 'NY', comment_id: 'CMT-42' },
        'NY Comment',
        { score: 0.9 },
      ),
    ],
  ];
  for (const [label, left, right] of negatives) {
    assert.ok(left.locator && right.locator, `${label} locators`);
    const out = mergeCrossCatalogResults([
      { catalogId: left.locator.catalogId, results: [left] },
      { catalogId: right.locator.catalogId, results: [right] },
    ]);
    assert.equal(out.deduplicatedCount, 0, `${label} must NOT collapse`);
    assert.equal(out.results.length, 2, `${label} must stay separate`);
  }
  assert.deepEqual(
    identityKeys(makeHit('catalog-a', 'documents', { id: 'DOC-1' }, 'Doc A')).aliasKeys,
    [],
  );
  assert.equal(
    canonicalMirrorFamily('catalog-a', 'documents', undefined, { id: 'DOC-1' }),
    undefined,
  );

  // Finding 1 regression: collapseGroups=false preserves distinct agenda_edition rows of same RIN.
  const edition1 = makeHit(
    'spicygov',
    'unified-agenda',
    { rin: '0938-AU68', agenda_edition: '202404' },
    'Spring Edition',
    { score: 0.9, datasetId: 'urn:spicygov:unified-agenda' },
  );
  const edition2 = makeHit(
    'spicygov',
    'unified-agenda',
    { rin: '0938-AU68', agenda_edition: '202410' },
    'Fall Edition',
    { score: 0.8, datasetId: 'urn:spicygov:unified-agenda' },
  );
  const mergeEditions = mergeCrossCatalogResults([{ results: [edition1, edition2] }], {
    collapseGroups: false,
  });
  assert.equal(mergeEditions.deduplicatedCount, 0);
  assert.equal(mergeEditions.results.length, 2);
  const dedupEditions = deduplicateCanonicalMirrors([edition1, edition2], {
    collapseGroups: false,
  });
  assert.equal(dedupEditions.deduplicatedCount, 0);
  assert.equal(dedupEditions.results.length, 2);

  // Finding 2 regression: deduplicateCanonicalMirrors honors isExact even with calibrated rank.tier > 0
  // and breaks non-exact ties by rank.effectiveScore rather than raw top-level score.
  const calibratedPin = {
    ...makeHit('spicygov', 'congress-bills', { bill_id: '119-hr-42' }, 'Pinned Bill', {
      score: 0.1,
    }),
    rank: {
      scoreScale: 'calibrated_v1' as const,
      tier: 1,
      score: 0.2,
      effectiveScore: 0.2,
      rawScore: 0.1,
      plane: 'dense' as const,
      authorityWeight: 1,
    },
  };
  const bodyMirror = {
    ...makeHit('congressional-tech', 'bills', { bill_id: '119-hr-42' }, 'Body Mirror', {
      score: 9.9,
    }),
    rank: {
      scoreScale: 'calibrated_v1' as const,
      tier: 2,
      score: 0.95,
      effectiveScore: 0.95,
      rawScore: 9.9,
      plane: 'hybrid' as const,
      authorityWeight: 1,
    },
  };
  const pinDedup = deduplicateCanonicalMirrors([bodyMirror, calibratedPin], {
    isExact: (item) => item.title === 'Pinned Bill',
  });
  assert.equal(pinDedup.exactCount, 1);
  assert.equal(pinDedup.deduplicatedCount, 1);
  assert.deepEqual(
    pinDedup.results.map((r) => r.title),
    ['Pinned Bill'],
  );

  const highRawLowEffective = {
    ...makeHit('spicygov', 'dockets', { docket_id: 'EPA-1' }, 'High Raw Low Eff', { score: 20.0 }),
    rank: {
      scoreScale: 'calibrated_v1' as const,
      tier: 1,
      score: 0.3,
      effectiveScore: 0.3,
      rawScore: 20.0,
      plane: 'sparse' as const,
      authorityWeight: 1,
    },
  };
  const lowRawHighEffective = {
    ...makeHit('spicyregs', 'dockets', { docket_id: 'EPA-1' }, 'Low Raw High Eff', { score: 0.5 }),
    rank: {
      scoreScale: 'calibrated_v1' as const,
      tier: 1,
      score: 0.85,
      effectiveScore: 0.85,
      rawScore: 0.5,
      plane: 'dense' as const,
      authorityWeight: 1,
    },
  };
  const effDedup = deduplicateCanonicalMirrors([highRawLowEffective, lowRawHighEffective]);
  assert.equal(effDedup.deduplicatedCount, 1);
  assert.deepEqual(
    effDedup.results.map((r) => r.title),
    ['Low Raw High Eff'],
  );

  // Finding 5 regression: deduplicateCanonicalMirrors collapses shared urnKey across distinct catalogIds.
  const urnDedup = deduplicateCanonicalMirrors([
    makeHit('cat-a', 'records', { id: 'R-1' }, 'Copy A', {
      datasetId: 'urn:shared:records',
      score: 0.6,
    }),
    makeHit('cat-b', 'records', { id: 'R-1' }, 'Copy B', {
      datasetId: 'urn:shared:records',
      score: 1.4,
    }),
  ]);
  assert.equal(urnDedup.deduplicatedCount, 1);
  assert.deepEqual(
    urnDedup.results.map((r) => r.title),
    ['Copy B'],
  );

  // Finding 6 regression: invalid CFR title 51 and unrelated /guidance/cfr/40/262 path do NOT alias.
  assert.equal(
    canonicalMirrorFamily('refspec', 'cfr-parts', undefined, { cfr_title: 51, cfr_part: 10 }),
    undefined,
  );
  assert.deepEqual(
    identityKeys(makeHit('refspec', 'atlas-concepts', { resource: '51 CFR 10' }, 'Title 51'))
      .aliasKeys,
    [],
  );
  const badCfrPath = mergeCrossCatalogResults([
    {
      catalogId: 'refspec',
      results: [
        makeHit('refspec', 'cfr-parts', { cfr_title: 40, cfr_part: 262 }, '40 CFR 262', {
          score: 1.0,
        }),
      ],
    },
    {
      catalogId: 'other',
      results: [
        makeHit(
          'other',
          'atlas-concepts',
          { resource: 'https://example.org/guidance/cfr/40/262' },
          'Unrelated Guidance URL',
          { score: 0.9 },
        ),
      ],
    },
  ]);
  assert.equal(badCfrPath.deduplicatedCount, 0);
  assert.equal(badCfrPath.results.length, 2);
});
