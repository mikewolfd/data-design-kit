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
  discoveryItems,
  facetOptions,
  isMachineTag,
} from '../../src/lib/discovery';
import { resolveCatalogSeries } from '../../src/lib/dataset-series';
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
