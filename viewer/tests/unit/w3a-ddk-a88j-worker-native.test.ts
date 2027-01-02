/**
 * Wave 3A ddk-a88j Worker-native tests (zero container-accelerator.ts changes):
 * - disclosedTitle projects hit.facets & hit.metadata fail-closed and preserves structured snippet alongside excerpt
 * - searchSuperIndex allows identifier=EPA-HQ-OLEM-2019-0341 (200 sparse identifier mode, exactMatch)
 * - mergeCrossCatalogResults + RowSearch.searchAll collapseGroups=true deduplicates CROSS_TABLE_MIRROR_FAMILIES
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeCrossCatalogResults } from '../../src/lib/unified-merge';
import { GET as apiSearchGet } from '../../src/pages/api/search';
import { setTestPlatformContainer } from '../../src/server/container';
import { RowSearch } from '../../src/server/row-search';
import type { SearchEnginePort, SearchSnapshot } from '../../src/server/ports';
import { ASSEMBLY } from '../../src/server/shared';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeCatalogSnapshot(id: string, catalogUrn: string, datasetAlias: string): SearchSnapshot {
  return {
    id,
    title: id,
    audience: 'public',
    rowSearchUrl: `https://rows.example/${id}`,
    identity: { catalogSha256: SHA_A, lockSha256: SHA_B },
    rowSearchTables: [
      {
        dataset: datasetAlias,
        datasetId: `urn:${datasetAlias}`,
        versionId: 'v1',
        key: ['id'],
        title: 'title',
        text: ['body'],
        facets: ['state'],
        metadataFields: ['agency'],
        index: SHA_B,
        rows: 10,
        long: 0,
      },
    ],
    catalog: {
      id: catalogUrn,
      version: '1',
      project: { id, version: '1' },
      audience: 'public',
      datasets: [
        {
          id: `urn:${datasetAlias}`,
          alias: datasetAlias,
          title: datasetAlias,
          role: 'primary',
          origin: 'official',
          withheldColumns: ['secret_col'],
        },
      ],
      identities: [{ dataset: datasetAlias, kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
      versions: [{ dataset: datasetAlias, id: 'v1', retention: 'present' }],
      representations: [{ id: 'r1', version: 'v1', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
      extensions: {
        [ASSEMBLY]: {
          datasetDefinitions: {
            [datasetAlias]: {
              properties: [
                { name: 'id', logicalType: 'string' },
                { name: 'title', logicalType: 'string' },
                { name: 'body', logicalType: 'string' },
                { name: 'state', logicalType: 'string' },
                { name: 'agency', logicalType: 'string' },
                { name: 'secret_col', logicalType: 'string' },
              ],
            },
          },
          disclosedDefinitionPaths: {
            [datasetAlias]: [
              [{ field: 'id' }],
              [{ field: 'title' }],
              [{ field: 'body' }],
              [{ field: 'state' }],
              [{ field: 'agency' }],
            ],
          },
        },
      },
    },
    definitions: {
      [datasetAlias]: {
        properties: [
          { name: 'id', logicalType: 'string' },
          { name: 'title', logicalType: 'string' },
          { name: 'body', logicalType: 'string' },
          { name: 'state', logicalType: 'string' },
          { name: 'agency', logicalType: 'string' },
          { name: 'secret_col', logicalType: 'string' },
        ],
      },
    },
    report: { status: 'not_run' },
    capabilities: { read: false },
  } as unknown as SearchSnapshot;
}

const noopEngine: SearchEnginePort = {
  isConfigured: () => false,
  catalogs: async () => ({}),
  search: async () => ({ results: [], hasMore: false }),
  facets: async () => ({ facets: {} }),
  record: async () => ({}),
};

test.afterEach(() => setTestPlatformContainer(undefined));

test('searchSuperIndex projects facets/metadata fail-closed, preserves structured snippet alongside excerpt, and allows identifier=EPA-HQ-OLEM-2019-0341', async () => {
  const snap = makeCatalogSnapshot('regs', 'urn:regs', 'dockets');
  let seenSuperPayload: Record<string, unknown> | undefined;
  const rs = new RowSearch(
    noopEngine,
    {
      fetch: async (url, init) => {
        assert.equal(String(url), 'https://rows.example/all-titles/search');
        seenSuperPayload = JSON.parse(String(init?.body));
        return Response.json({
          catalog: 'all-titles',
          tables: [
            {
              catalog: 'regs',
              dataset: 'dockets',
              datasetId: 'urn:dockets',
              versionId: 'v1',
              key: ['id'],
              title: 'title',
              text: ['body'],
              facets: ['state'],
              metadataFields: ['agency'],
              index: SHA_B,
              rows: 1,
              long: 0,
            },
          ],
          rows: [
            {
              catalog: 'regs',
              dataset: 'dockets',
              datasetId: 'urn:dockets',
              versionId: 'v1',
              key: ['EPA-HQ-OLEM-2019-0341'],
              pk: { id: 'EPA-HQ-OLEM-2019-0341' },
              columns: ['id', 'title', 'body', 'state', 'agency'],
              title: 'EPA Superfund Cleanup Rule',
              excerpt: 'Cleanup standards for contaminated sites.',
              snippet: { text: 'EPA Superfund Cleanup Rule summary text', spans: [[0, 3]] },
              facets: { state: 'OH', secret_col: 'LEAK' },
              metadata: { agency: 'EPA', extra_col: 'NOPE', secret_col: 'LEAK' },
              score: 1.0,
            },
          ],
          more: false,
          unread: false,
        });
      },
    },
    undefined,
    'https://rows.example',
    undefined,
    'https://rows.example/all-titles',
    {
      list: async () => ({
        catalogs: [{ id: 'regs', audience: 'public', rowSearchUrl: 'https://rows.example/regs' }],
        unavailable: [],
      }),
      snapshot: async () => snap as never,
      searchSnapshot: async () => snap,
      companion: async () => new Uint8Array(),
      read: async () => ({}),
      query: async () => ({}),
      sql: async () => ({}),
      evidence: async () => ({}),
      impact: async () => ({}),
    },
  );
  setTestPlatformContainer({
    catalogService: {
      list: async () => ({
        catalogs: [{ id: 'regs', audience: 'public', rowSearchUrl: 'https://rows.example/regs' }],
        unavailable: [],
      }),
      snapshot: async () => snap as never,
      searchSnapshot: async () => snap,
    },
    searchEngine: noopEngine,
    rowSearch: rs,
  } as never);

  const url = new URL(
    'https://site.example/api/search?catalogIds=all&useSuperIndex=true&identifier=EPA-HQ-OLEM-2019-0341',
  );
  const res = await apiSearchGet({ url, request: new Request(url), locals: {} } as never);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(seenSuperPayload?.mode, 'sparse');
  assert.equal(seenSuperPayload?.searchMode, 'identifier');
  assert.equal(seenSuperPayload?.query, 'EPA-HQ-OLEM-2019-0341');
  assert.equal(seenSuperPayload?.identifier, undefined);
  assert.equal(json.exactMatch, true);
  assert.equal(json.results.length, 1);
  const card = json.results[0];
  assert.equal(card.excerpt, 'Cleanup standards for contaminated sites.');
  assert.deepEqual(card.snippet, {
    text: 'EPA Superfund Cleanup Rule summary text',
    spans: [[0, 3]],
  });
  assert.deepEqual(card.facets, { state: 'OH' });
  assert.deepEqual(card.metadata, { agency: 'EPA' });
});

test('collapseGroups=true collapses all CROSS_TABLE_MIRROR_FAMILIES by mirrorKey and groupTitleKey without affecting default merge', () => {
  const mirrorPairs: Array<[string, string]> = [
    ['congress_bills', 'bills'],
    ['cfr_parts', 'atlas_concepts'],
    ['court_courts', 'courtlistener_courts'],
    ['federal_register', 'federal_register_documents'],
  ];
  for (const [leftDs, rightDs] of mirrorPairs) {
    const groups = [
      {
        catalogId: 'cat-a',
        results: [
          {
            title: 'Shared Federal Record',
            score: 0.9,
            locator: { catalogId: 'cat-a', dataset: leftDs, primaryKey: { id: 'K-1' } },
          },
        ],
      },
      {
        catalogId: 'cat-b',
        results: [
          {
            title: 'Shared Federal Record',
            score: 0.8,
            locator: { catalogId: 'cat-b', dataset: rightDs, primaryKey: { id: 'K-1' } },
          },
        ],
      },
    ];
    // Default keeps both rows from distinct catalogs/dataset names.
    const defaultMerged = mergeCrossCatalogResults(groups);
    assert.equal(
      defaultMerged.results.length,
      2,
      `default should keep both for ${leftDs}/${rightDs}`,
    );
    // collapseGroups=true collapses mirror pair into 1 winner.
    const collapsed = mergeCrossCatalogResults(groups, { collapseGroups: true });
    assert.equal(collapsed.results.length, 1, `collapseGroups should dedup ${leftDs}/${rightDs}`);
    assert.equal(collapsed.deduplicatedCount, 1);
  }

  // Distinct PKs with identical normalized title in same mirror family get damped cross-table.
  const sameTitleGroups = [
    {
      catalogId: 'cat-a',
      results: [
        {
          title: 'Clean Water Rule',
          score: 1.0,
          locator: { catalogId: 'cat-a', dataset: 'federal_register', primaryKey: { id: 'A' } },
        },
      ],
    },
    {
      catalogId: 'cat-b',
      results: [
        {
          title: 'Clean Water Rule',
          score: 0.95,
          locator: {
            catalogId: 'cat-b',
            dataset: 'federal_register_documents',
            primaryKey: { id: 'B' },
          },
        },
        {
          title: 'Air Quality Standard',
          score: 0.85,
          locator: {
            catalogId: 'cat-b',
            dataset: 'federal_register_documents',
            primaryKey: { id: 'C' },
          },
        },
      ],
    },
  ];
  const damped = mergeCrossCatalogResults(sameTitleGroups, { collapseGroups: true });
  assert.deepEqual(
    damped.results.map((r) => r.locator.primaryKey.id),
    ['A', 'C', 'B'],
  );
});

test('RowSearch.searchAll forwards collapseGroups=true into cross-catalog merge', async () => {
  const snapA = makeCatalogSnapshot('cat-a', 'urn:a', 'congress_bills');
  const snapB = makeCatalogSnapshot('cat-b', 'urn:b', 'bills');
  const rs = new RowSearch(noopEngine, {
    fetch: async (url) => {
      const s = String(url);
      if (s.endsWith('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: s.includes('/cat-a/') ? 'urn:a' : 'urn:b',
          capabilities: ['sparse'],
          planes: { search: [] },
        });
      }
      const isA = s.includes('/cat-a/');
      const ds = isA ? 'congress_bills' : 'bills';
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: isA ? 'urn:a' : 'urn:b',
        tables: [
          {
            dataset: ds,
            datasetId: `urn:${ds}`,
            versionId: 'v1',
            key: ['id'],
            title: 'title',
            text: ['body'],
            index: SHA_B,
            rows: 1,
            long: 0,
          },
        ],
        rows: [
          {
            dataset: ds,
            key: ['119-hr-1'],
            title: 'One Big Bill',
            score: isA ? 1.0 : 0.9,
          },
        ],
        more: false,
        unread: false,
      });
    },
  });

  const merged = await rs.searchAll(
    { query: 'bill', collapseGroups: true, limit: 10, page: 1 },
    { snapshots: [snapA, snapB] },
  );
  assert.equal((merged.results as unknown[]).length, 1);

  const uncollapsed = await rs.searchAll(
    { query: 'bill', collapseGroups: false, limit: 10, page: 1 },
    { snapshots: [snapA, snapB] },
  );
  assert.equal((uncollapsed.results as unknown[]).length, 2);
});
