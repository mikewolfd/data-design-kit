import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Overview } from '../../src/components/MetadataPanels';
import type { CatalogDataset, CatalogSnapshot } from '../../src/domain/types';
import {
  buildBrowseGroups,
  compareDiscoveryItems,
  datasetProducts,
  discoveryItems,
  facetOptions,
  isMachineTag,
} from '../../src/lib/discovery';
import { buildCatalogProductIndex } from '../../src/lib/dataset-products';
import { buildCatalogSeriesIndex, resolveCatalogSeries } from '../../src/lib/dataset-series';
import { buildDataMapGraph, datasetFamily, LAYER_META } from '../../src/lib/layers';
import { validateJsonSchema } from '../../src/lib/json-schema';
import { GET as mcpGet, handleMcpRequest, type McpDeps } from '../../src/pages/api/mcp';
import { setTestPlatformContainer } from '../../src/server/container';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';

async function baseSnapshot(): Promise<CatalogSnapshot> {
  const pin = fixturePins.find((row) => row.id === 'watershed')!;
  return structuredClone(
    await new CatalogStore([
      { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(pin.id),
  );
}

function makeDataset(
  template: CatalogDataset,
  overrides: Partial<CatalogDataset> & { alias: string; id: string },
): CatalogDataset {
  return {
    ...structuredClone(template),
    title: undefined,
    tags: undefined,
    contract: undefined,
    series: undefined,
    role: undefined,
    origin: undefined,
    description: undefined,
    rowMeaning: undefined,
    ...overrides,
  };
}

test('machine namespace tags are stripped from Topic facets and Overview tags while preserving domain tags', async () => {
  assert.equal(isMachineTag('layer:source'), true);
  assert.equal(isMachineTag('grain:row'), true);
  assert.equal(isMachineTag('origin:publisher'), true);
  assert.equal(isMachineTag('role:source_record'), true);
  assert.equal(isMachineTag('tier:gold'), true);
  assert.equal(isMachineTag('visibility:public'), true);
  assert.equal(isMachineTag('LAYER:ANSWERS'), true);
  assert.equal(isMachineTag('subject:congress'), false);
  assert.equal(isMachineTag('elections'), false);

  const snap = await baseSnapshot();
  snap.catalog.datasets[0]!.tags = [
    'layer:answers',
    'grain:filing',
    'origin:rule',
    'role:application',
    'tier:flagship',
    'visibility:public',
    'elections',
    'subject:campaign-finance',
  ];
  snap.catalog.datasets[0]!.contract = {
    tags: ['tier:internal', 'grain:committee', 'federal-filings'],
  };

  const rows = discoveryItems(snap);
  const topics = rows[0]!.facets.topic;
  assert.ok(topics.includes('elections'));
  assert.ok(topics.includes('subject:campaign-finance'));
  assert.ok(topics.includes('federal-filings'));
  for (const forbidden of [
    'layer:answers',
    'grain:filing',
    'grain:committee',
    'origin:rule',
    'role:application',
    'tier:flagship',
    'tier:internal',
    'visibility:public',
  ]) {
    assert.ok(!topics.includes(forbidden), `Topic facet leaked machine tag ${forbidden}`);
  }

  const topicLabels = facetOptions(rows, {}, 'topic').map((o) => o.label);
  assert.ok(topicLabels.includes('elections'));
  assert.ok(!topicLabels.some((label) => /^(layer|grain|origin|role|tier|visibility):/i.test(label)));

  const html = renderToStaticMarkup(
    createElement(Overview, { snapshot: snap, dataset: snap.catalog.datasets[0]! }),
  );
  assert.match(html, /elections/);
  assert.match(html, /subject:campaign-finance/);
  assert.doesNotMatch(html, /grain:filing|origin:rule|role:application|tier:flagship|visibility:public/);
});

test('Exact-Pinned Stage-1 Authority Priors rank Exact ID > Exact Title > Substring (answers > linked > extracted > source > original) > Title tie-break', async () => {
  const snap = await baseSnapshot();
  const tpl = snap.catalog.datasets[0]!;
  snap.catalog.datasets = [
    makeDataset(tpl, {
      alias: 'dockets',
      id: 'urn:test:dockets',
      title: 'Court Dockets Raw Capture',
      role: 'original',
      origin: 'publisher',
    }),
    makeDataset(tpl, {
      alias: 'source-exact-title',
      id: 'urn:test:source-exact-title',
      title: 'dockets',
      role: 'source_record',
      origin: 'publisher',
    }),
    makeDataset(tpl, {
      alias: 'original-sub',
      id: 'urn:test:original-sub',
      title: 'Alpha dockets archive',
      role: 'original',
      origin: 'publisher',
    }),
    makeDataset(tpl, {
      alias: 'source-sub',
      id: 'urn:test:source-sub',
      title: 'Beta dockets feed',
      role: 'source_record',
      origin: 'publisher',
    }),
    makeDataset(tpl, {
      alias: 'extracted/dockets-chunks',
      id: 'urn:test:extracted-sub',
      title: 'Gamma dockets chunks',
      role: 'derived',
      origin: 'rule',
    }),
    makeDataset(tpl, {
      alias: 'linked/dockets-entities',
      id: 'urn:test:linked-sub',
      title: 'Delta dockets entities',
      role: 'derived',
      origin: 'rule',
    }),
    makeDataset(tpl, {
      alias: 'answers/dockets-z',
      id: 'urn:test:answers-z',
      title: 'Zeta dockets summary',
      role: 'application',
      origin: 'rule',
    }),
    makeDataset(tpl, {
      alias: 'answers/dockets-a',
      id: 'urn:test:answers-a',
      title: 'Alpha dockets summary',
      role: 'application',
      origin: 'rule',
    }),
  ];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  const items = discoveryItems(snap);
  const ranked = items
    .filter((item) => item.searchRank('dockets') >= 0)
    .sort((a, b) => compareDiscoveryItems(a, b, 'dockets'));

  assert.deepEqual(
    ranked.map((item) => item.dataset.alias),
    [
      'dockets', // Rank 0: exact alias (even though L0 Original)
      'source-exact-title', // Rank 1: exact title (even though L1 Source)
      'answers/dockets-a', // Rank 2: substring L4 Answers, tie-broken alphabetically by title ('Alpha' < 'Zeta')
      'answers/dockets-z', // Rank 2: substring L4 Answers
      'linked/dockets-entities', // Rank 3: substring L3 Linked
      'extracted/dockets-chunks', // Rank 4: substring L2 Extracted
      'source-sub', // Rank 5: substring L1 Source
      'original-sub', // Rank 6: substring L0 Original
    ],
  );
  assert.equal(ranked[0]!.searchRank('dockets'), 0);
  assert.equal(ranked[1]!.searchRank('dockets'), 1);
  assert.equal(ranked[2]!.searchRank('dockets'), 2);
  assert.equal(ranked[4]!.searchRank('dockets'), 3);
  assert.equal(ranked[5]!.searchRank('dockets'), 4);
  assert.equal(ranked[6]!.searchRank('dockets'), 5);
  assert.equal(ranked[7]!.searchRank('dockets'), 6);
});

test('buildBrowseGroups adapts cleanly across refspec (0 L4), spicygov (L4 + multi-product), congressional-tech (L4 + layer groups), and DatasetSeries', async () => {
  const base = await baseSnapshot();
  const tpl = base.catalog.datasets[0]!;

  // 1. refspec-like catalog: 0 L4 datasets, 1 product -> grouped visibly by Layer (L3 Linked, L1 Source)
  const refspec = structuredClone(base);
  refspec.catalog.products = [
    {
      id: 'urn:refspec:product',
      alias: 'refspec-product',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'linked/citations', direction: 'output' },
        { dataset: 'source/cfr-sections', direction: 'output' },
      ],
    },
  ];
  refspec.catalog.datasets = [
    makeDataset(tpl, { alias: 'linked/citations', id: 'urn:ref:cit', title: 'Citations', role: 'derived' }),
    makeDataset(tpl, { alias: 'source/cfr-sections', id: 'urn:ref:cfr', title: 'CFR Sections', role: 'source_record' }),
  ];
  refspec.catalog.recipes = [];
  refspec.catalog.productions = [];
  const refGroups = buildBrowseGroups(refspec, discoveryItems(refspec));
  assert.deepEqual(
    refGroups.map((g) => ({ kind: g.kind, label: g.label, count: g.datasetCount })),
    [
      { kind: 'layer', label: 'L3 Linked', count: 1 },
      { kind: 'layer', label: 'L1 Source', count: 1 },
    ],
  );

  // 2. spicygov-like catalog: L4 spotlight + multiple ODPS products in L1/L3 visibly below (0 hidden)
  const spicygov = structuredClone(base);
  spicygov.catalog.datasets = [
    makeDataset(tpl, { alias: 'agency-scoreboard', id: 'urn:sg:score', title: 'Agency Scoreboard', role: 'application' }),
    makeDataset(tpl, { alias: 'court-opinions', id: 'urn:sg:opinions', title: 'Court Opinions', role: 'source_record' }),
    makeDataset(tpl, { alias: 'dockets', id: 'urn:sg:dockets', title: 'Court Dockets', role: 'source_record' }),
    makeDataset(tpl, { alias: 'irs990-filings', id: 'urn:sg:irs990', title: 'IRS 990 Filings', role: 'source_record' }),
    makeDataset(tpl, { alias: 'federal-register', id: 'urn:sg:fr', title: 'Federal Register', role: 'source_record' }),
  ];
  spicygov.catalog.products = [
    {
      id: 'urn:sg:product:courts',
      alias: 'courts-product',
      name: 'Federal Courts',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'court-opinions', direction: 'output' },
        { dataset: 'dockets', direction: 'output' },
      ],
    },
    {
      id: 'urn:sg:product:nonprofits',
      alias: 'irs990-product',
      name: 'Nonprofits & IRS 990',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: 'irs990-filings', direction: 'output' }],
    },
  ];
  spicygov.catalog.recipes = [];
  spicygov.catalog.productions = [];
  const sgGroups = buildBrowseGroups(spicygov, discoveryItems(spicygov));
  assert.deepEqual(
    sgGroups.map((g) => ({ kind: g.kind, label: g.label, count: g.datasetCount })),
    [
      { kind: 'flagship', label: 'Flagship Answers (L4)', count: 1 },
      { kind: 'product', label: 'Federal Courts', count: 2 },
      { kind: 'product', label: 'Nonprofits & IRS 990', count: 1 },
      { kind: 'product', label: 'Other datasets', count: 1 },
    ],
  );
  // Every single dataset is visible!
  assert.equal(
    sgGroups.reduce((sum, g) => sum + g.datasetCount, 0),
    spicygov.catalog.datasets.length,
  );

  // 3. eavs-clc-like DCAT 3 DatasetSeries folding (2024 + 2026 under one head, defaulting to latest 2026)
  const eavs = structuredClone(base);
  eavs.catalog.datasets = [
    makeDataset(tpl, {
      alias: 'eavs-2024',
      id: 'urn:eavs:2024',
      title: 'EAVS Election Administration (2024)',
      role: 'source_record',
      series: { id: 'urn:eavs:series:main', edition: 2024, title: 'EAVS Survey' },
    }),
    makeDataset(tpl, {
      alias: 'eavs-2026',
      id: 'urn:eavs:2026',
      title: 'EAVS Election Administration (2026)',
      role: 'source_record',
      series: { id: 'urn:eavs:series:main', edition: 2026, title: 'EAVS Survey' },
    }),
  ];
  eavs.catalog.series = [
    {
      id: 'urn:eavs:series:main',
      title: 'EAVS Survey',
      members: [
        { dataset: 'eavs-2024', edition: 2024 },
        { dataset: 'eavs-2026', edition: 2026 },
      ],
    },
  ];
  eavs.catalog.products = [];
  eavs.catalog.recipes = [];
  eavs.catalog.productions = [];

  const eavsItems = discoveryItems(eavs);
  const eavsGroups = buildBrowseGroups(eavs, eavsItems);
  assert.equal(eavsGroups.length, 1);
  assert.equal(eavsGroups[0]!.datasetCount, 2);
  assert.equal(eavsGroups[0]!.entries.length, 1);
  assert.equal(eavsGroups[0]!.entries[0]!.head.dataset.alias, 'eavs-2026');
  assert.deepEqual(
    eavsGroups[0]!.entries[0]!.series?.editions.map((ed) => ({
      alias: ed.item.dataset.alias,
      edition: ed.edition,
      isLatest: ed.isLatest,
    })),
    [
      { alias: 'eavs-2026', edition: 2026, isLatest: true },
      { alias: 'eavs-2024', edition: 2024, isLatest: false },
    ],
  );

  // When activeDatasetId is the 2024 edition, head follows the active edition cleanly.
  const active2024 = buildBrowseGroups(eavs, eavsItems, { activeDatasetId: 'urn:eavs:2024' });
  assert.equal(active2024[0]!.entries[0]!.head.dataset.alias, 'eavs-2024');

  // When searching specifically for 'EAVS' (matching both editions), search skips series folding
  // so both editions render flat 1:1 with Datasets N while keeping edition badges.
  const searchBoth = buildBrowseGroups(
    eavs,
    eavsItems.filter((i) => i.searchRank('EAVS') >= 0),
    { query: 'EAVS' },
  );
  assert.equal(searchBoth[0]!.kind, 'search');
  assert.equal(searchBoth[0]!.datasetCount, 2);
  assert.equal(searchBoth[0]!.entries.length, 2);
  assert.deepEqual(
    searchBoth[0]!.entries.map((e) => ({ alias: e.head.dataset.alias, edition: e.series?.edition })),
    [
      { alias: 'eavs-2024', edition: 2024 },
      { alias: 'eavs-2026', edition: 2026 },
    ],
  );

  // When searching specifically for 'eavs-2024', flat search mode surfaces the exact match.
  const search2024 = buildBrowseGroups(
    eavs,
    eavsItems.filter((i) => i.searchRank('eavs-2024') >= 0),
    { query: 'eavs-2024' },
  );
  assert.equal(search2024[0]!.kind, 'search');
  assert.equal(search2024[0]!.entries.length, 1);
  assert.equal(search2024[0]!.entries[0]!.head.dataset.alias, 'eavs-2024');
});

test('P1-1 & P1-3: cross-group series fold only within each target group and shared series helper normalizes leading-slash refs', async () => {
  const base = await baseSnapshot();
  const tpl = base.catalog.datasets[0]!;
  const snap = structuredClone(base);
  snap.catalog.datasets = [
    makeDataset(tpl, {
      alias: 'elections-2024',
      id: 'urn:cg:2024',
      title: 'Election Results 2024',
      role: 'source_record',
      series: { id: 'urn:cg:series', edition: 2024 }, // omits title; should merge from catalog.series
    }),
    makeDataset(tpl, {
      alias: 'elections-2026',
      id: 'urn:cg:2026',
      title: 'Election Results 2026',
      role: 'source_record',
      // omits dataset.series completely; declared only via catalog.series with leading slash
    }),
    makeDataset(tpl, {
      alias: 'answers/elections-2026-flagship',
      id: 'urn:cg:2026-l4',
      title: 'Election Results 2026 Flagship',
      role: 'application',
      series: { id: 'urn:cg:series', edition: '2026-summary' },
    }),
  ];
  snap.catalog.products = [
    {
      id: 'urn:cg:prod:a',
      alias: 'prod-a',
      name: 'Product Alpha',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: 'elections-2024', direction: 'output' }],
    },
    {
      id: 'urn:cg:prod:b',
      alias: 'prod-b',
      name: 'Product Beta',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: 'elections-2026', direction: 'output' }],
    },
  ];
  snap.catalog.series = [
    {
      id: 'urn:cg:series',
      title: 'Unified Election Series',
      members: [
        { dataset: '/elections-2024', edition: 2024 },
        { dataset: '/elections-2026', edition: 2026 },
        { dataset: '/answers/elections-2026-flagship', edition: '2026-summary' },
      ],
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  // Shared helper normalizes leading-slash refs and merges catalog.series title onto dataset.series.
  const seriesIndex = resolveCatalogSeries(snap);
  assert.deepEqual(seriesIndex.seriesRefFor(snap.catalog.datasets[0]!), {
    id: 'urn:cg:series',
    edition: 2024,
    title: 'Unified Election Series',
  });
  assert.deepEqual(seriesIndex.seriesRefFor(snap.catalog.datasets[1]!), {
    id: 'urn:cg:series',
    edition: 2026,
    title: 'Unified Election Series',
  });
  // Full series switcher across all 3 editions stays available for workspace context bar.
  assert.equal(seriesIndex.seriesFor(snap.catalog.datasets[0]!)?.members.length, 3);

  // Overview renders Dataset series even for dataset[1] which relied purely on catalog.series + leading slash.
  const overviewHtml = renderToStaticMarkup(
    createElement(Overview, { snapshot: snap, dataset: snap.catalog.datasets[1]! }),
  );
  assert.match(overviewHtml, /Unified Election Series · Edition 2026/);

  // Browse grouping keeps Flagship + Product Alpha + Product Beta stable regardless of activeDatasetId!
  const items = discoveryItems(snap);
  for (const activeId of [undefined, 'urn:cg:2024', 'urn:cg:2026', 'urn:cg:2026-l4']) {
    const groups = buildBrowseGroups(snap, items, { activeDatasetId: activeId });
    assert.deepEqual(
      groups.map((g) => ({ kind: g.kind, label: g.label, count: g.datasetCount, entries: g.entries.length })),
      [
        { kind: 'flagship', label: 'Flagship Answers (L4)', count: 1, entries: 1 },
        { kind: 'product', label: 'Product Alpha', count: 1, entries: 1 },
        { kind: 'product', label: 'Product Beta', count: 1, entries: 1 },
      ],
      `Groups shifted unexpectedly for activeDatasetId=${String(activeId)}`,
    );
  }
});

test('P2-1: GET /api/mcp discovers active tools without calling catalogService.forRequest or list/snapshot', async () => {
  let catalogServiceTouched = false;
  setTestPlatformContainer({
    provider: 'cloudflare',
    searchHostProvider: 'digitalocean',
    searchHost: {} as any,
    catalogService: {
      list: async () => {
        catalogServiceTouched = true;
        throw new Error('GET /api/mcp must not touch catalogService.list');
      },
      snapshot: async () => {
        catalogServiceTouched = true;
        throw new Error('GET /api/mcp must not touch catalogService.snapshot');
      },
      forRequest: async () => {
        catalogServiceTouched = true;
        throw new Error('GET /api/mcp must not invoke catalogService.forRequest');
      },
    } as any,
    searchEngine: { isConfigured: () => true } as any,
  });
  try {
    const res = await mcpGet({ locals: {} } as any);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tools: Array<{ name: string }> };
    assert.equal(catalogServiceTouched, false);
    assert.ok(body.tools.some((t) => t.name === 'catalog_search'));
    assert.ok(body.tools.some((t) => t.name === 'catalog_ontology'));
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('MCP catalog_browse enriches dataset output with layer, role, products, and series without altering MCP_TOOLS inputSchema', async () => {
  const snap = await baseSnapshot();
  const tpl = snap.catalog.datasets[0]!;
  snap.catalog.datasets = [
    makeDataset(tpl, {
      alias: 'eavs-2024',
      id: 'urn:eavs:2024',
      title: 'EAVS 2024',
      role: 'source_record',
      series: { id: 'urn:eavs:series', edition: 2024, title: 'EAVS Survey' },
    }),
    makeDataset(tpl, {
      alias: 'answers/turnout-summary',
      id: 'urn:eavs:turnout',
      title: 'Turnout Summary',
      role: 'application',
    }),
  ];
  snap.catalog.products = [
    {
      id: 'urn:eavs:product:elections',
      alias: 'elections-product',
      name: 'Election Administration',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'eavs-2024', direction: 'output' },
        { dataset: 'answers/turnout-summary', direction: 'output' },
      ],
    },
  ];
  snap.catalog.series = [
    {
      id: 'urn:eavs:series',
      title: 'EAVS Survey',
      members: [{ dataset: 'eavs-2024', edition: 2024 }],
    },
  ];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  const deps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [], unavailable: [] }),
      snapshot: async () => snap,
    },
    access: {
      read: async () => {
        throw new Error('unexpected');
      },
      query: async () => {
        throw new Error('unexpected');
      },
      sql: async () => {
        throw new Error('unexpected');
      },
    },
  };

  const res = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id } },
    },
    deps,
  )) as any;

  assert.equal(res.error, undefined);
  const sc = res.result.structuredContent;
  assert.deepEqual(sc.products, [
    {
      alias: 'elections-product',
      id: 'urn:eavs:product:elections',
      name: 'Election Administration',
      version: '1.0.0',
      datasets: ['answers/turnout-summary', 'eavs-2024'],
    },
  ]);
  assert.deepEqual(sc.series, snap.catalog.series);
  const eavsDs = sc.datasets.find((d: any) => d.alias === 'eavs-2024');
  const turnoutDs = sc.datasets.find((d: any) => d.alias === 'answers/turnout-summary');
  assert.equal(eavsDs.layer, 'source');
  assert.equal(eavsDs.role, 'source_record');
  assert.deepEqual(eavsDs.products, [
    { id: 'urn:eavs:product:elections', alias: 'elections-product', name: 'Election Administration' },
  ]);
  assert.deepEqual(eavsDs.series, { id: 'urn:eavs:series', edition: 2024, title: 'EAVS Survey' });
  assert.equal(turnoutDs.layer, 'answers');
  assert.equal(turnoutDs.role, 'application');
  assert.equal(turnoutDs.series, undefined);
});

test('ddk-hc8d: MCP catalog_browse returns filtered top-level products matching Python serve_catalog_browse parity', async () => {
  const snap = await baseSnapshot();
  const tpl = snap.catalog.datasets[0]!;
  snap.catalog.datasets = [
    makeDataset(tpl, {
      alias: 'mart_1_registration_and_turnout',
      id: 'urn:eavs:mart1',
      title: 'Registration and Turnout Mart',
      role: 'application',
    }),
    makeDataset(tpl, {
      alias: 'eavs_clean',
      id: 'urn:eavs:clean',
      title: 'EAVS Cleaned Panel',
      role: 'source_record',
    }),
    makeDataset(tpl, {
      alias: 'election_vendor_checkbooks',
      id: 'urn:eavs:vendors',
      title: 'Election Vendor Checkbooks',
      role: 'derived',
    }),
    makeDataset(tpl, {
      alias: 'internal_canary',
      id: 'urn:eavs:canary',
      title: 'Internal Canary',
      role: 'derived',
      ...({ disclosure: 'withheld' } as Record<string, unknown>),
    }),
  ];
  snap.catalog.products = [
    {
      id: 'urn:eavs:product:answers',
      alias: 'flagship-answers',
      name: 'Flagship Analytical Marts',
      version: '2.0.0',
      description: { purpose: 'Cross-cycle EAVS analytical marts for turnout and administration.' },
      definition: tpl.definition.source,
      ports: [
        { dataset: 'eavs_clean', direction: 'input' },
        { dataset: 'mart_1_registration_and_turnout', direction: 'output' },
        { dataset: 'mart_1_registration_and_turnout', direction: 'output' }, // duplicate port deduped
        { dataset: 'internal_canary', direction: 'input' }, // withheld dataset omitted
      ],
    },
    {
      id: 'urn:eavs:product:finance',
      alias: 'election-finance',
      name: 'Election Finance & Vendors',
      version: '1.5.0',
      description: 'Harmonized county budgets and vendor checkbook disbursements.',
      definition: tpl.definition.source,
      ports: [{ dataset: '/election_vendor_checkbooks', direction: 'output' }],
    },
    {
      id: 'urn:eavs:product:secret',
      alias: 'withheld-product',
      name: 'Withheld Product',
      version: '1.0.0',
      disclosure: 'withheld',
      definition: tpl.definition.source,
      ports: [{ dataset: 'eavs_clean', direction: 'output' }],
    },
    {
      id: 'urn:eavs:product:empty',
      alias: 'empty-product',
      name: 'No Visible Datasets',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: 'internal_canary', direction: 'output' }],
    },
  ];
  snap.catalog.series = [];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  const deps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [], unavailable: [] }),
      snapshot: async () => snap,
    },
    access: {
      read: async () => {
        throw new Error('unexpected');
      },
      query: async () => {
        throw new Error('unexpected');
      },
      sql: async () => {
        throw new Error('unexpected');
      },
    },
  };

  // 1. Full catalog returns both disclosed non-empty products (skipping withheld & empty products)
  const fullRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id } },
    },
    deps,
  )) as any;
  assert.equal(fullRes.error, undefined);
  assert.deepEqual(fullRes.result.structuredContent.products, [
    {
      alias: 'flagship-answers',
      id: 'urn:eavs:product:answers',
      name: 'Flagship Analytical Marts',
      version: '2.0.0',
      description: 'Cross-cycle EAVS analytical marts for turnout and administration.',
      datasets: ['eavs_clean', 'mart_1_registration_and_turnout'],
    },
    {
      alias: 'election-finance',
      id: 'urn:eavs:product:finance',
      name: 'Election Finance & Vendors',
      version: '1.5.0',
      description: 'Harmonized county budgets and vendor checkbook disbursements.',
      datasets: ['election_vendor_checkbooks'],
    },
  ]);
  const cleanDs = fullRes.result.structuredContent.datasets.find((d: any) => d.alias === 'eavs_clean');
  assert.deepEqual(cleanDs.products, [
    { id: 'urn:eavs:product:answers', alias: 'flagship-answers', name: 'Flagship Analytical Marts' },
  ]);

  // 2. dataset filter keeps only matching product(s) while retaining full visible sibling dataset list
  const dsRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'catalog_browse',
        arguments: { catalogId: snap.id, dataset: 'mart_1_registration_and_turnout' },
      },
    },
    deps,
  )) as any;
  assert.equal(dsRes.error, undefined);
  assert.deepEqual(dsRes.result.structuredContent.products, [
    {
      alias: 'flagship-answers',
      id: 'urn:eavs:product:answers',
      name: 'Flagship Analytical Marts',
      version: '2.0.0',
      description: 'Cross-cycle EAVS analytical marts for turnout and administration.',
      datasets: ['eavs_clean', 'mart_1_registration_and_turnout'],
    },
  ]);

  // 3. query filter narrows products to those whose visible datasets matched the query
  const qRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id, query: 'vendor' } },
    },
    deps,
  )) as any;
  assert.equal(qRes.error, undefined);
  assert.deepEqual(qRes.result.structuredContent.products, [
    {
      alias: 'election-finance',
      id: 'urn:eavs:product:finance',
      name: 'Election Finance & Vendors',
      version: '1.5.0',
      description: 'Harmonized county budgets and vendor checkbook disbursements.',
      datasets: ['election_vendor_checkbooks'],
    },
  ]);

  // 4. Query matching product name/alias (Python parity) surfaces that product and its datasets
  const prodQueryRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id, query: 'flagship-answers' } },
    },
    deps,
  )) as any;
  assert.equal(prodQueryRes.error, undefined);
  assert.deepEqual(
    prodQueryRes.result.structuredContent.products.map((p: any) => p.alias),
    ['flagship-answers'],
  );
  assert.equal(prodQueryRes.result.structuredContent.datasets.length, 2);

  // 5. Query matching zero datasets omits top-level products completely
  const emptyRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id, query: 'nonexistent-xyz' } },
    },
    deps,
  )) as any;
  assert.equal(emptyRes.error, undefined);
  assert.equal('products' in emptyRes.result.structuredContent, false);

  // 6. Port targeting a withheld dataset must NOT hijack a visible dataset via suffix matching
  const hijackSnap = await baseSnapshot();
  const hTpl = hijackSnap.catalog.datasets[0]!;
  hijackSnap.catalog.datasets = [
    makeDataset(hTpl, {
      alias: 'turnout',
      id: 'urn:hijack:secret-turnout',
      title: 'Withheld Turnout',
      role: 'source_record',
      ...({ disclosure: 'withheld' } as Record<string, unknown>),
    }),
    makeDataset(hTpl, {
      alias: 'answers/turnout',
      id: 'urn:hijack:pub-turnout',
      title: 'Public Turnout',
      role: 'application',
    }),
  ];
  hijackSnap.catalog.products = [
    {
      id: 'urn:hijack:prod:secret-bound',
      alias: 'secret-bound-product',
      name: 'Secret Bound Product',
      version: '1.0.0',
      definition: hTpl.definition.source,
      ports: [
        { dataset: 'turnout', direction: 'output' },
        { dataset: '/', direction: 'input' },
      ],
    },
    {
      id: 'urn:hijack:prod:bad-ports',
      alias: 'malformed-ports-product',
      name: 'Malformed Ports',
      version: '1.0.0',
      definition: hTpl.definition.source,
      ports: 'not-an-array' as any,
    },
  ];
  hijackSnap.catalog.series = [];
  hijackSnap.catalog.recipes = [];
  hijackSnap.catalog.productions = [];
  const hijackRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: hijackSnap.id } },
    },
    { ...deps, store: { list: async () => ({ catalogs: [], unavailable: [] }), snapshot: async () => hijackSnap } },
  )) as any;
  assert.equal(hijackRes.error, undefined);
  assert.equal('products' in hijackRes.result.structuredContent, false);
  const pubTurnout = hijackRes.result.structuredContent.datasets.find((d: any) => d.alias === 'answers/turnout');
  assert.equal(pubTurnout.products, undefined);
});

test('zero-eval validateJsonSchema enforces oneOf, uniqueItems, Unicode maxLength, required undefined, bounded regexCache, and additionalProperties', () => {
  assert.equal(
    validateJsonSchema({ type: 'string', maxLength: 2 }, '😀😀'),
    true,
    'Code-point length should count surrogate pairs as 1 char',
  );
  assert.equal(validateJsonSchema({ type: 'string', maxLength: 1 }, '😀😀'), false);
  assert.equal(
    validateJsonSchema({ type: 'array', uniqueItems: true }, [{ a: 1, b: 2 }, { b: 2, a: 1 }]),
    false,
  );
  assert.equal(
    validateJsonSchema({ oneOf: [{ type: 'integer' }, { type: 'number' }] }, 4),
    false,
    'oneOf must fail when multiple branches match',
  );
  assert.equal(
    validateJsonSchema(
      { type: 'object', properties: { a: { type: 'integer' } }, additionalProperties: false },
      { a: 1, extra: true },
    ),
    false,
  );
  assert.equal(
    validateJsonSchema(
      { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      { id: undefined },
    ),
    false,
    'Required own property set to undefined must fail validation',
  );
  for (let i = 0; i < 300; i += 1) {
    assert.equal(validateJsonSchema({ type: 'string', pattern: `^pat-${i}$` }, `pat-${i}`), true);
  }
});

test('ddk-vovp Part A: buildCatalogProductIndex unifies mcp.ts, discovery.ts, layers.ts, and Overview against withheld products, port hijacking, ambiguous suffixes, and malformed ports', async () => {
  const snap = await baseSnapshot();
  const tpl = snap.catalog.datasets[0]!;
  const secretTurnout = makeDataset(tpl, {
    alias: 'turnout',
    id: 'urn:vovp:secret-turnout',
    title: 'Withheld Turnout',
    role: 'source_record',
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });
  const pubTurnout = makeDataset(tpl, {
    alias: 'answers/turnout',
    id: 'urn:vovp:pub-turnout',
    title: 'Public Turnout',
    role: 'application',
  });
  const srcBills = makeDataset(tpl, {
    alias: 'source/bills',
    id: 'urn:vovp:src-bills',
    title: 'Source Bills',
    role: 'source_record',
  });
  const ansBills = makeDataset(tpl, {
    alias: 'answers/bills',
    id: 'urn:vovp:ans-bills',
    title: 'Answers Bills',
    role: 'application',
  });
  const srcAmbigSecret = makeDataset(tpl, {
    alias: 'source/ambig-secret',
    id: 'urn:vovp:src-ambig-secret',
    title: 'Withheld Ambiguous Record',
    role: 'source_record',
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });
  const lnkAmbigSecret = makeDataset(tpl, {
    alias: 'linked/ambig-secret',
    id: 'urn:vovp:lnk-ambig-secret',
    title: 'Linked Ambiguous Record',
    role: 'derived',
  });
  const srcHearings = makeDataset(tpl, {
    alias: 'source/unique-hearings',
    id: 'urn:vovp:src-hearings',
    title: 'Unique Hearings',
    role: 'source_record',
  });
  const srcCourts = makeDataset(tpl, {
    alias: 'source/courts',
    id: 'urn:vovp:src-courts',
    title: 'Federal Courts',
    role: 'source_record',
  });

  snap.catalog.datasets = [
    secretTurnout,
    pubTurnout,
    srcBills,
    ansBills,
    srcAmbigSecret,
    lnkAmbigSecret,
    srcHearings,
    srcCourts,
  ];
  snap.catalog.products = [
    {
      id: 'urn:vovp:prod:withheld',
      alias: 'withheld-product',
      name: 'Withheld Secret Product',
      version: '1.0.0',
      disclosure: 'withheld',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'source/courts', direction: 'output' },
        { dataset: 'source/unique-hearings', direction: 'output' },
      ],
    },
    {
      id: 'urn:vovp:prod:secret-turnout',
      alias: 'secret-turnout-product',
      name: 'Secret Turnout Product',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'turnout', direction: 'output' },
        { dataset: '/turnout', direction: 'input' },
        { dataset: 'urn:vovp:secret-turnout', direction: 'input' },
      ],
    },
    {
      id: 'urn:vovp:prod:ambiguous',
      alias: 'ambiguous-bills-product',
      name: 'Ambiguous Bills Product',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'bills', direction: 'output' },
        { dataset: '/bills', direction: 'input' },
        { dataset: 'ambig-secret', direction: 'output' },
      ],
    },
    {
      id: 'urn:vovp:prod:malformed-nonarray',
      alias: 'malformed-nonarray',
      name: 'Malformed Non-Array Ports',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: 'not-an-array' as any,
    },
    {
      id: 'urn:vovp:prod:malformed-entries',
      alias: 'malformed-entries',
      name: 'Malformed Port Entries',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        null,
        42,
        {},
        { dataset: 123 },
        { dataset: '' },
        { dataset: '/' },
        { dataset: '  /  ' },
      ] as any,
    },
    {
      id: 'urn:vovp:prod:blank-alias',
      alias: '   ',
      name: 'Blank Alias Product',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: 'source/courts', direction: 'output' }],
    },
    {
      id: '',
      alias: 'blank-id-product',
      name: 'Blank Id Product',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: 'source/courts', direction: 'output' }],
    },
    {
      id: 'urn:vovp:prod:hearings',
      alias: 'hearings-product',
      name: 'Congressional Hearings',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [
        { dataset: 'unique-hearings', direction: 'output' }, // unique suffix -> source/unique-hearings
        { dataset: 'turnout', direction: 'input' }, // withheld exact -> dropped without hijacking answers/turnout
      ],
    },
    {
      id: 'urn:vovp:prod:courts',
      alias: 'courts-product',
      name: 'Federal Courts',
      version: '1.0.0',
      definition: tpl.definition.source,
      ports: [{ dataset: '/source/courts', direction: 'output' }], // normalized leading slash -> source/courts
    },
  ];
  snap.catalog.series = [];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  // 1. Direct shared index assertions
  const productIndex = buildCatalogProductIndex(snap.catalog);
  assert.deepEqual(
    productIndex.disclosedProducts.map((p) => p.summary),
    [
      {
        alias: 'hearings-product',
        id: 'urn:vovp:prod:hearings',
        name: 'Congressional Hearings',
        version: '1.0.0',
        datasets: ['source/unique-hearings'],
      },
      {
        alias: 'courts-product',
        id: 'urn:vovp:prod:courts',
        name: 'Federal Courts',
        version: '1.0.0',
        datasets: ['source/courts'],
      },
    ],
  );
  for (const unboundId of [
    secretTurnout.id,
    pubTurnout.id,
    srcBills.id,
    ansBills.id,
    srcAmbigSecret.id,
    lnkAmbigSecret.id,
  ]) {
    assert.deepEqual(productIndex.productsForDataset(unboundId), []);
    assert.deepEqual(productIndex.productBadgesForDataset(unboundId), []);
    assert.deepEqual(productIndex.productRefsForDataset(unboundId), []);
  }
  assert.deepEqual(productIndex.productRefsForDataset(srcHearings.id), [
    { id: 'urn:vovp:prod:hearings', alias: 'hearings-product', label: 'Congressional Hearings' },
  ]);
  assert.deepEqual(productIndex.productRefsForDataset(srcCourts.id), [
    { id: 'urn:vovp:prod:courts', alias: 'courts-product', label: 'Federal Courts' },
  ]);

  // 2. MCP catalog_browse uses buildCatalogProductIndex with identical results
  const deps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [], unavailable: [] }),
      snapshot: async () => snap,
    },
    access: {
      read: async () => {
        throw new Error('unexpected');
      },
      query: async () => {
        throw new Error('unexpected');
      },
      sql: async () => {
        throw new Error('unexpected');
      },
    },
  };
  const mcpRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 91,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id } },
    },
    deps,
  )) as any;
  assert.equal(mcpRes.error, undefined);
  assert.deepEqual(
    mcpRes.result.structuredContent.products.map((p: any) => p.alias),
    ['hearings-product', 'courts-product'],
  );
  const mcpByAlias = new Map<string, any>(
    mcpRes.result.structuredContent.datasets.map((d: any) => [d.alias, d]),
  );
  assert.equal(mcpByAlias.has('turnout'), false);
  assert.equal(mcpByAlias.has('source/ambig-secret'), false);
  assert.equal(mcpByAlias.get('answers/turnout')?.products, undefined);
  assert.equal(mcpByAlias.get('source/bills')?.products, undefined);
  assert.equal(mcpByAlias.get('answers/bills')?.products, undefined);
  assert.equal(mcpByAlias.get('linked/ambig-secret')?.products, undefined);
  assert.deepEqual(mcpByAlias.get('source/unique-hearings')?.products, [
    { id: 'urn:vovp:prod:hearings', alias: 'hearings-product', name: 'Congressional Hearings' },
  ]);
  assert.deepEqual(mcpByAlias.get('source/courts')?.products, [
    { id: 'urn:vovp:prod:courts', alias: 'courts-product', name: 'Federal Courts' },
  ]);

  // 3. discovery.ts (datasetProducts, discoveryItems, buildBrowseGroups)
  assert.deepEqual(datasetProducts(snap, pubTurnout), []);
  assert.deepEqual(datasetProducts(snap, secretTurnout), []);
  assert.deepEqual(datasetProducts(snap, srcBills), []);
  assert.deepEqual(datasetProducts(snap, ansBills), []);
  assert.deepEqual(datasetProducts(snap, lnkAmbigSecret), []);
  assert.deepEqual(datasetProducts(snap, srcHearings), [
    { id: 'urn:vovp:prod:hearings', alias: 'hearings-product', label: 'Congressional Hearings' },
  ]);

  const items = discoveryItems(snap);
  assert.equal(items.some((item) => item.dataset.alias === 'turnout'), false);
  assert.equal(items.some((item) => item.dataset.alias === 'source/ambig-secret'), false);
  assert.deepEqual(
    items.find((i) => i.dataset.id === pubTurnout.id)?.products,
    [],
  );
  assert.deepEqual(
    items.find((i) => i.dataset.id === srcBills.id)?.products,
    [],
  );

  const groups = buildBrowseGroups(snap, items);
  assert.deepEqual(
    groups.map((g) => ({
      kind: g.kind,
      label: g.label,
      aliases: g.entries.map((e) => e.head.dataset.alias),
    })),
    [
      {
        kind: 'flagship',
        label: 'Flagship Answers (L4)',
        aliases: ['answers/turnout', 'answers/bills'],
      },
      {
        kind: 'product',
        label: 'Congressional Hearings',
        aliases: ['source/unique-hearings'],
      },
      {
        kind: 'product',
        label: 'Federal Courts',
        aliases: ['source/courts'],
      },
      {
        kind: 'product',
        label: 'Other datasets',
        aliases: ['linked/ambig-secret', 'source/bills'],
      },
    ],
  );

  // 4. layers.ts (datasetFamily, buildDataMapGraph)
  assert.deepEqual(datasetFamily(snap, pubTurnout), {
    id: 'layer-answers',
    label: LAYER_META.answers.title,
  });
  assert.deepEqual(datasetFamily(snap, srcBills), {
    id: 'layer-source',
    label: LAYER_META.source.title,
  });
  assert.deepEqual(datasetFamily(snap, ansBills), {
    id: 'layer-answers',
    label: LAYER_META.answers.title,
  });
  assert.deepEqual(datasetFamily(snap, lnkAmbigSecret), {
    id: 'layer-linked',
    label: LAYER_META.linked.title,
  });
  assert.deepEqual(datasetFamily(snap, srcHearings), {
    id: 'hearings-product',
    label: 'Congressional Hearings',
  });
  assert.deepEqual(datasetFamily(snap, srcCourts), {
    id: 'courts-product',
    label: 'Federal Courts',
  });

  const graph = buildDataMapGraph(snap);
  assert.equal(graph.nodeById.has(secretTurnout.id), false);
  assert.equal(graph.nodeById.has(srcAmbigSecret.id), false);
  assert.equal(graph.nodeById.get(pubTurnout.id)?.familyId, 'layer-answers');
  assert.equal(graph.nodeById.get(srcBills.id)?.familyId, 'layer-source');
  assert.equal(graph.nodeById.get(srcHearings.id)?.familyId, 'hearings-product');
  assert.equal(graph.nodeById.get(srcCourts.id)?.familyId, 'courts-product');

  // 5. MetadataPanels Overview omits withheld/hijacked products cleanly
  const pubTurnoutHtml = renderToStaticMarkup(
    createElement(Overview, { snapshot: snap, dataset: pubTurnout }),
  );
  assert.doesNotMatch(pubTurnoutHtml, /Secret Turnout|Withheld Secret Product|Collections containing/);
  const srcCourtsHtml = renderToStaticMarkup(
    createElement(Overview, { snapshot: snap, dataset: srcCourts }),
  );
  assert.match(srcCourtsHtml, /Federal Courts/);
  assert.doesNotMatch(srcCourtsHtml, /Withheld Secret Product/);
});

test('ddk-vovp Part B: DatasetSeries isolates withheld members from shared titles, isLatestEdition pointers, and filterDeclaredSeries', async () => {
  const snap = await baseSnapshot();
  const tpl = snap.catalog.datasets[0]!;

  // Series 1: catalog.series omits title; withheld newer 2025 member carries secret title and sits last in members
  const pub2022 = makeDataset(tpl, {
    alias: 'pub-2022',
    id: 'urn:vovp:series1:2022',
    title: 'Public Release 2022',
    role: 'source_record',
    series: { id: 'urn:vovp:series:no-header-title', edition: 2022 },
  });
  const pub2024 = makeDataset(tpl, {
    alias: 'pub-2024',
    id: 'urn:vovp:series1:2024',
    title: 'Public Release 2024',
    role: 'source_record',
    series: { id: 'urn:vovp:series:no-header-title', edition: 2024 },
  });
  const secret2025 = makeDataset(tpl, {
    alias: 'secret-2025',
    id: 'urn:vovp:series1:2025',
    title: 'Unreleased 2025 Draft',
    role: 'source_record',
    series: {
      id: 'urn:vovp:series:no-header-title',
      edition: 2025,
      title: 'Confidential Embargoed 2025 Series',
    },
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });

  // Series 2: catalog.series declares explicit title; withheld newer edition carries a different secret title
  const explicitPub2024 = makeDataset(tpl, {
    alias: 'explicit-2024',
    id: 'urn:vovp:series2:2024',
    title: 'Explicit 2024',
    role: 'source_record',
  });
  const explicitSecret2025 = makeDataset(tpl, {
    alias: 'explicit-2025',
    id: 'urn:vovp:series2:2025',
    title: 'Explicit 2025 Withheld',
    role: 'source_record',
    series: {
      id: 'urn:vovp:series:with-header-title',
      edition: 2025,
      title: 'Secret Title Override',
    },
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });

  // Series 3: dataset.series ONLY (not listed in catalog.series); visible 2022 has title, visible 2024 omits title, withheld 2025 has secret title
  const dsOnly2022 = makeDataset(tpl, {
    alias: 'dsonly-2022',
    id: 'urn:vovp:series3:2022',
    title: 'DS Only 2022',
    role: 'source_record',
    series: { id: 'urn:vovp:series:dataset-only', edition: 2022, title: 'Visible Survey Series' },
  });
  const dsOnly2024 = makeDataset(tpl, {
    alias: 'dsonly-2024',
    id: 'urn:vovp:series3:2024',
    title: 'DS Only 2024',
    role: 'source_record',
    series: { id: 'urn:vovp:series:dataset-only', edition: 2024 },
  });
  const dsOnlySecret2025 = makeDataset(tpl, {
    alias: 'dsonly-2025',
    id: 'urn:vovp:series3:2025',
    title: 'DS Only 2025 Withheld',
    role: 'source_record',
    series: { id: 'urn:vovp:series:dataset-only', edition: 2025, title: 'Embargoed Draft Title' },
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });

  // Series 4: dataset.series ONLY where ONLY the withheld member has a title
  const untitledPub2024 = makeDataset(tpl, {
    alias: 'untitled-2024',
    id: 'urn:vovp:series4:2024',
    title: 'Untitled 2024',
    role: 'source_record',
    series: { id: 'urn:vovp:series:untitled-visible', edition: 2024 },
  });
  const untitledSecret2025 = makeDataset(tpl, {
    alias: 'untitled-2025',
    id: 'urn:vovp:series4:2025',
    title: 'Untitled 2025 Withheld',
    role: 'source_record',
    series: { id: 'urn:vovp:series:untitled-visible', edition: 2025, title: 'Hidden Only Title' },
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });

  // Series 5: all declared members are withheld
  const allWithheld2025 = makeDataset(tpl, {
    alias: 'all-secret-2025',
    id: 'urn:vovp:series5:2025',
    title: 'All Withheld 2025',
    role: 'source_record',
    series: { id: 'urn:vovp:series:all-withheld', edition: 2025, title: 'Fully Secret Series' },
    ...({ disclosure: 'withheld' } as Record<string, unknown>),
  });

  snap.catalog.datasets = [
    pub2022,
    pub2024,
    secret2025,
    explicitPub2024,
    explicitSecret2025,
    dsOnly2022,
    dsOnly2024,
    dsOnlySecret2025,
    untitledPub2024,
    untitledSecret2025,
    allWithheld2025,
  ];
  snap.catalog.series = [
    {
      id: 'urn:vovp:series:no-header-title',
      members: [
        { dataset: 'pub-2022', edition: 2022 },
        { dataset: 'pub-2024', edition: 2024 },
        { dataset: 'secret-2025', edition: 2025 },
      ],
    },
    {
      id: 'urn:vovp:series:with-header-title',
      title: 'Public Election Series',
      members: [
        { dataset: 'explicit-2024', edition: 2024 },
        { dataset: 'explicit-2025', edition: 2025 },
      ],
    },
    {
      id: 'urn:vovp:series:all-withheld',
      title: 'All Withheld Declared Series',
      members: [{ dataset: 'all-secret-2025', edition: 2025 }],
    },
  ];
  snap.catalog.products = [];
  snap.catalog.recipes = [];
  snap.catalog.productions = [];

  const idx = buildCatalogSeriesIndex(snap.catalog);
  const resolvedViaSnap = resolveCatalogSeries(snap);
  assert.equal(resolvedViaSnap.bySeriesId.size, idx.bySeriesId.size);

  // Series 1: no title leaked from secret2025; latest visible pub2024 stays latest!
  const s1 = idx.bySeriesId.get('urn:vovp:series:no-header-title')!;
  assert.equal(s1.title, undefined);
  assert.equal(s1.latestDeclaredRef, 'pub-2024');
  assert.deepEqual(
    s1.members.map((m) => ({ alias: m.dataset.alias, edition: m.edition, isLatest: m.isLatest })),
    [
      { alias: 'pub-2024', edition: 2024, isLatest: true },
      { alias: 'pub-2022', edition: 2022, isLatest: false },
    ],
  );
  assert.equal(idx.isLatestEdition(pub2024), true);
  assert.equal(idx.isLatestEdition(pub2022), false);
  assert.equal(idx.isLatestEdition(secret2025), false);
  assert.equal(idx.seriesRefFor(secret2025), undefined);
  assert.equal(idx.seriesFor(secret2025), undefined);
  assert.deepEqual(idx.seriesRefFor(pub2024), {
    id: 'urn:vovp:series:no-header-title',
    edition: 2024,
  });

  // Series 2: explicit catalog.series.title preserved, withheld member excluded and cannot suppress latest
  const s2 = idx.bySeriesId.get('urn:vovp:series:with-header-title')!;
  assert.equal(s2.title, 'Public Election Series');
  assert.equal(s2.latestDeclaredRef, 'explicit-2024');
  assert.equal(idx.isLatestEdition(explicitPub2024), true);
  assert.equal(idx.isLatestEdition(explicitSecret2025), false);
  assert.deepEqual(idx.seriesRefFor(explicitPub2024), {
    id: 'urn:vovp:series:with-header-title',
    edition: 2024,
    title: 'Public Election Series',
  });

  // Series 3: dataset-only series falls back to visible title only; 2024 stays latest over withheld 2025
  const s3 = idx.bySeriesId.get('urn:vovp:series:dataset-only')!;
  assert.equal(s3.title, 'Visible Survey Series');
  assert.deepEqual(
    s3.members.map((m) => ({ alias: m.dataset.alias, isLatest: m.isLatest })),
    [
      { alias: 'dsonly-2024', isLatest: true },
      { alias: 'dsonly-2022', isLatest: false },
    ],
  );
  assert.equal(idx.isLatestEdition(dsOnly2024), true);
  assert.equal(idx.isLatestEdition(dsOnly2022), false);
  assert.equal(idx.isLatestEdition(dsOnlySecret2025), false);

  // Series 4: dataset-only series with title only on withheld member does not leak title
  const s4 = idx.bySeriesId.get('urn:vovp:series:untitled-visible')!;
  assert.equal(s4.title, undefined);
  assert.equal(idx.isLatestEdition(untitledPub2024), true);
  assert.equal(idx.isLatestEdition(untitledSecret2025), false);

  // Series 5: all-withheld series is omitted completely
  assert.equal(idx.bySeriesId.has('urn:vovp:series:all-withheld'), false);

  // filterDeclaredSeries excludes withheld members & titles even if passed full catalog.datasets
  const filtered = idx.filterDeclaredSeries(snap.catalog.datasets);
  assert.deepEqual(filtered, [
    {
      id: 'urn:vovp:series:no-header-title',
      members: [
        { dataset: 'pub-2022', edition: 2022 },
        { dataset: 'pub-2024', edition: 2024 },
      ],
    },
    {
      id: 'urn:vovp:series:with-header-title',
      title: 'Public Election Series',
      members: [{ dataset: 'explicit-2024', edition: 2024 }],
    },
    {
      id: 'urn:vovp:series:dataset-only',
      title: 'Visible Survey Series',
      members: [
        { dataset: 'dsonly-2022', edition: 2022 },
        { dataset: 'dsonly-2024', edition: 2024 },
      ],
    },
    {
      id: 'urn:vovp:series:untitled-visible',
      members: [{ dataset: 'untitled-2024', edition: 2024 }],
    },
  ]);

  // Verify browse groups fold visible editions with latestVisible marked latest and no leaked title
  const items = discoveryItems(snap);
  const groups = buildBrowseGroups(snap, items);
  const s1Entry = groups
    .flatMap((g) => g.entries)
    .find((e) => e.series?.id === 'urn:vovp:series:no-header-title')!;
  assert.equal(s1Entry.head.dataset.alias, 'pub-2024');
  assert.equal(s1Entry.series?.title, undefined);
  assert.deepEqual(
    s1Entry.series?.editions.map((ed) => ({ alias: ed.item.dataset.alias, isLatest: ed.isLatest })),
    [
      { alias: 'pub-2024', isLatest: true },
      { alias: 'pub-2022', isLatest: false },
    ],
  );

  // Verify MCP catalog_browse never leaks withheld series members or titles
  const deps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [], unavailable: [] }),
      snapshot: async () => snap,
    },
    access: {
      read: async () => {
        throw new Error('unexpected');
      },
      query: async () => {
        throw new Error('unexpected');
      },
      sql: async () => {
        throw new Error('unexpected');
      },
    },
  };
  const mcpRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 92,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id } },
    },
    deps,
  )) as any;
  assert.equal(mcpRes.error, undefined);
  assert.deepEqual(mcpRes.result.structuredContent.series, filtered);
  const serialized = JSON.stringify(mcpRes.result.structuredContent);
  assert.equal(serialized.includes('Confidential Embargoed 2025 Series'), false);
  assert.equal(serialized.includes('Secret Title Override'), false);
  assert.equal(serialized.includes('Embargoed Draft Title'), false);
  assert.equal(serialized.includes('Hidden Only Title'), false);
  assert.equal(serialized.includes('All Withheld Declared Series'), false);
  assert.equal(serialized.includes('secret-2025'), false);
});
