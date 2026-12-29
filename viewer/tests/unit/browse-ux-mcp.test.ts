import { plainValue } from '../../src/lib/screens/rows';
import { fail, ViewerError } from '../../src/server/shared';
import {
  inferSqlDatasetBindings,
  MAX_SQL_TABLE_NAMES,
  sqlTableNames,
} from '../../src/server/read-binding';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { CatalogDataset, CatalogSnapshot } from '../../src/domain/types';
import { buildCatalogProductIndex } from '../../src/lib/dataset-products';
import { buildCatalogSeriesIndex, resolveCatalogSeries } from '../../src/lib/dataset-series';
import { validateJsonSchema } from '../../src/lib/json-schema';
import { GET as mcpGet, handleMcpRequest, withShortValues, type McpDeps } from '../../src/pages/api/mcp';
import { setTestPlatformContainer } from '../../src/server/container';
import { CatalogStore } from '../../src/server/catalog-store';
import { disclosedDatasetColumns } from '../../src/server/read-disclosure';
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

test('P1-3: the shared series helper normalizes leading-slash refs', async () => {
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
    const body = (await res.json()) as { tools: Array<{ name: string; annotations?: Record<string, boolean> }> };
    assert.equal(catalogServiceTouched, false);
    assert.ok(body.tools.some((t) => t.name === 'catalog_search'));
    assert.ok(body.tools.some((t) => t.name === 'catalog_ontology'));
    assert.ok(
      body.tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations.destructiveHint === false),
      'an app asks the person before each call of a tool that does not say it only reads',
    );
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
  assert.equal(eavsDs.layer, 'not stated');
  assert.equal(eavsDs.role, 'source_record');
  assert.deepEqual(eavsDs.products, [
    { id: 'urn:eavs:product:elections', alias: 'elections-product', name: 'Election Administration' },
  ]);
  assert.deepEqual(eavsDs.series, { id: 'urn:eavs:series', edition: 2024, title: 'EAVS Survey' });
  assert.equal(turnoutDs.layer, 'answers');
  assert.equal(eavsDs.origin, 'not stated');
  assert.equal(eavsDs.whoMadeTheValues, 'The publisher hasn’t said who made these values');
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

  // Words match in any form and order, as on the Find page, where the exact phrase is nowhere
  const wordsRes = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: { catalogId: snap.id, query: 'checkbook vendors' } },
    },
    deps,
  )) as any;
  assert.equal(wordsRes.error, undefined);
  assert.deepEqual(
    wordsRes.result.structuredContent.datasets.map((d: any) => d.alias),
    ['election_vendor_checkbooks'],
  );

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

test('ddk-vovp Part A: buildCatalogProductIndex and mcp.ts agree on withheld products, port hijacking, ambiguous suffixes, and malformed ports', async () => {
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

test('MCP catalog_browse keeps a look-up in a large catalog small enough for a chat', async () => {
  const snap = await baseSnapshot();
  const [dataset, version] = [snap.catalog.datasets[0]!, snap.catalog.versions[0]!];
  const release = snap.catalog.releases[0]!;
  const total = 100;
  const all = Array.from({ length: total }, (_, at) => `table-${at}`);
  snap.catalog.datasets = all.map((alias, at) =>
    makeDataset(dataset, { alias, id: `urn:d:${at}`, title: at < 30 ? `Bills part ${at}` : `Drugs part ${at}` }),
  );
  snap.catalog.versions = all.map((alias, at) => ({ ...version, id: `urn:v:${at}`, dataset: alias }));
  snap.catalog.releases = [{ ...release, members: all.map((_, at) => `urn:v:${at}`) }];
  snap.catalog.representations = [];
  snap.catalog.recipes = [];
  snap.catalog.series = [];
  snap.catalog.productions = [];
  snap.catalog.products = [
    { ...snap.catalog.products[0]!, id: 'urn:p', alias: 'all', name: 'All', definition: dataset.definition.source,
      ports: all.map((alias) => ({ dataset: alias, direction: 'output' })) },
  ];
  const unused = async () => { throw new Error('unexpected'); };
  const deps: McpDeps = {
    store: { list: async () => ({ catalogs: [], unavailable: [] }), snapshot: async () => snap },
    access: { read: unused, query: unused, sql: unused },
  };
  const browse = async (args: object) =>
    ((await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: { catalogId: snap.id, ...args } } },
      deps,
    )) as any).result.structuredContent;

  const one = await browse({ dataset: 'table-7' });
  assert.deepEqual(one.releases[0].members, ['urn:v:7']);
  assert.equal(one.releases[0].memberCount, total);
  assert.deepEqual(one.products[0].datasets, ['table-7']);
  assert.equal(one.products[0].datasetCount, total);
  assert.equal(one.note, undefined);

  const found = await browse({ query: 'bills' });
  assert.equal(found.datasets.length, 12);
  assert.equal(found.versions.length, 12);
  assert.equal(found.otherDatasets.length, 18);
  assert.match(found.note, /12 closest matches.*other 18/);

  const whole = await browse({});
  assert.equal(whole.datasets.length, 0);
  assert.equal(whole.versions.length, 0);
  assert.deepEqual(whole.otherDatasets.map((d: any) => d.alias), all);
  assert.match(whole.note, /All 100 datasets/);
});

test('MCP catalog_browse looks for a subject in every catalog when none is named', async () => {
  const base = await baseSnapshot();
  const holding = (id: string, titles: string[]) => {
    const snap = structuredClone(base);
    snap.id = id;
    snap.catalog.datasets = titles.map((title, at) =>
      makeDataset(base.catalog.datasets[0]!, { alias: `t-${at}`, id: `urn:${id}:${at}`, title }),
    );
    return snap;
  };
  const snaps: Record<string, CatalogSnapshot> = {
    first: holding('first', ['Bills linked to committees', 'Hearings']),
    second: holding('second', ['Bills in Congress', 'Prices of drugs']),
  };
  let busy = 1;
  const unused = async () => { throw new Error('unexpected'); };
  const deps: McpDeps = {
    store: {
      list: async () => ({ catalogs: ['first', 'second', 'broken'].map((id) => ({ id })) as any, unavailable: [] }),
      snapshot: async (id: string) => {
        if (id === 'second' && busy-- > 0) throw Object.assign(new Error('Busy'), { status: 503, code: 'server_busy' });
        if (!snaps[id]) throw new Error('down');
        return snaps[id]!;
      },
    },
    access: { read: unused, query: unused, sql: unused },
  };
  const browse = async (args: object) =>
    ((await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: args } },
      deps,
    )) as any).result.structuredContent;
  const named = (answer: any) => answer.datasets.map((d: any) => `${d.catalogId}/${d.dataset}`).sort();

  const bills = await browse({ query: 'bills' });
  assert.deepEqual(named(bills), ['first/t-0', 'second/t-0']);
  assert.deepEqual(bills.notSearched, ['broken']);
  assert.equal(bills.matchedWords, undefined);

  const either = await browse({ query: 'insulin bills' });
  assert.deepEqual(named(either), ['first/t-0', 'second/t-0']);
  assert.deepEqual(either.matchedWords, ['bills']);
  assert.match(either.note, /No table is about all of these words/);

  assert.equal(bills.datasets[0].rowsOpen, false, 'a table with no version is only described');
  assert.equal((await browse({ catalogId: 'first', dataset: 't-0' })).datasets[0].rowsOpen, false);

  const none = await browse({ query: 'zzzz' });
  assert.equal(none.found, 0);
  assert.match(none.note, /broader word/);

  let asked: string[] = [];
  const searchAll = async (_: object, { snapshots }: { snapshots: CatalogSnapshot[] }) => {
    asked = snapshots.map(({ id }) => id).sort();
    throw new Error('stop here');
  };
  await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_search', arguments: { query: 'bills' } } },
    { ...deps, searchEngine: { isConfigured: () => true, searchAll } } as any,
  );
  assert.deepEqual(asked, ['first', 'second'], 'a row search that names no catalog asks every one');

  const noteOn = async (found: object) =>
    ((await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_search', arguments: { query: 'bills' } } },
      { ...deps, searchEngine: { isConfigured: () => true, searchAll: async () => ({ results: [], ...found }) } } as any,
    )) as any).result.structuredContent.note;
  const cut = (reason: string) => ({ hasMore: false, skippedCatalogs: [{ catalogId: 'first', reason }] });
  for (const partial of [
    { hasMore: true },
    { hasMore: false, pageLimitReached: true },
    { hasMore: false, verificationLimitReached: true },
    cut('bills:not_fully_searched'),
    cut('similar_rows_unread'),
  ])
    assert.match(await noteOn(partial), /never count these rows.*catalog_query/, JSON.stringify(partial));
  for (const whole of [{ hasMore: false }, cut('bills:older_index')])
    assert.equal(await noteOn(whole), undefined);
});

test('MCP catalog_browse offers the tables of every subject, and names what only mentions a word', async () => {
  const snap = await baseSnapshot();
  const template = snap.catalog.datasets[0]!;
  const [water, jobs] = [
    { alias: 'counties', title: 'Counties', description: 'Land and water of each county.' },
    { alias: 'jobs', title: 'Jobs held at courts' },
  ].map((said, at) => makeDataset(template, { id: `urn:s:${at}`, ...said }));
  /* Keeps its id, so that its columns are still known. */
  const bills = { ...template, title: 'Bills in Congress', description: undefined, rowMeaning: undefined };
  snap.catalog.datasets = [bills, water!, jobs!];
  const column = [...disclosedDatasetColumns(snap, template.id)!][0]!;
  const unused = async () => { throw new Error('unexpected'); };
  const deps = {
    store: {
      list: async () => ({ catalogs: [{ id: snap.id }] as any, unavailable: [] }),
      snapshot: async () => snap,
      picks: () => ({ charts: [], tables: [], subjects: [{ id: `${snap.id}/${bills.alias}`, holds: 'Bills', column }] }),
    },
    access: { read: unused, query: unused, sql: unused },
  } as unknown as McpDeps;
  const ask = async (args: object) =>
    (await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: args } },
      deps,
    )) as any;
  const browse = async (query: string) => (await ask({ query })).result.structuredContent;

  const ai = await browse('AI');
  assert.equal(ai.found, 0);
  assert.match(ai.lookIn[0].sql, /\\bais\?\\b/, 'two letters are looked for as a word, not inside "maintain"');

  const insulin = await browse('insulin bills');
  assert.equal(insulin.datasets[0].rowsOpen, undefined, 'a table with rows to read isn’t marked');
  assert.deepEqual(insulin.matchedWords, ['bills']);
  assert.match(insulin.lookIn[0].sql, /'insulin'/, 'only the word no table is about');

  const passing = await browse('water');
  assert.match(passing.note, /No table is about this\. These only mention it/);
  const both = await browse('zzzz water');
  assert.match(both.note, /^No table is about this\./, 'no word is claimed as a subject');
  assert.match(passing.datasets[0].notAboutIt, /description/);

  const plain = await browse('jobs at the EPA');
  assert.deepEqual(plain.matchedWords, ['jobs'], 'small words find nothing by themselves');

  const wrong = await ask({ catalogId: snap.id, dataset: 'job' });
  assert.match(wrong.result.structuredContent.error.message, /was not found.*Close to it: jobs/);
});

test('MCP answers cut long texts only when the whole is too long for a chat', () => {
  const small = { rows: [{ text: 'a'.repeat(50_000), n: 1 }] };
  assert.equal(withShortValues(small), small);
  const long = withShortValues({ status: 'ok', rows: Array.from({ length: 100 }, (_, n) => ({ n, text: 'a'.repeat(9_000) })) });
  assert.ok(JSON.stringify(long).length <= 60_000);
  assert.equal((long.rows as { n: number }[])[99]!.n, 99);
  assert.match((long.rows as { text: string }[])[0]!.text, /\(9000 characters\)$/);
  assert.match(String(long.cutValues), /substr/);
});

test('MCP answers of many short values are left whole', () => {
  const wide = { rows: Array.from({ length: 5_000 }, (_, n) => ({ n, text: 'short' })) };
  assert.equal(withShortValues(wide), wide);
});

test('MCP catalog_read sends the rows that fit when those asked for are too large', async () => {
  const snap = await baseSnapshot();
  const asked: number[] = [];
  const read = async ({ limit }: { limit: number }) => {
    asked.push(limit);
    if (limit > 2) throw new ViewerError('result_budget', 'Too large.', 413, { columnBytes: { text: 120_000 } });
    return { status: 'ok', rows: Array.from({ length: limit }, (_, n) => ({ n })), columns: ['n'] };
  };
  const answer = (await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_read', arguments: { catalogId: snap.id, dataset: snap.catalog.datasets[0]!.alias, limit: 5 } } },
    { store: { list: async () => ({ catalogs: [], unavailable: [] }), snapshot: async () => snap }, access: { read } } as any,
  )) as any;
  assert.deepEqual(asked, [5, 2]);
  assert.equal(answer.result.structuredContent.rows.length, 2);
  assert.match(answer.result.structuredContent.fewerRows, /first 2/);
});

test('MCP says what the columns of one table hold, and gives dates and numbers as written', async () => {
  const snap = await baseSnapshot();
  const dataset = snap.catalog.datasets[0]!;
  const fields = snap.definitions![dataset.alias]!.properties!;
  const [first, second] = fields;
  const shown = disclosedDatasetColumns(snap, dataset.id)!;
  assert.ok(shown.has(first!.name) && shown.has(second!.name));
  first!.description = 'People served. Never add it across years.';
  const row = {
    count: { $number: '119' },
    share: { $number: '10454.600000000000' },
    big: { $number: '9007199254740993' },
    day: { type: 'date', days: { $number: '20091' } },
    at: { type: 'timestamp', unit: 'ms', value: { $number: '1735862400000' } },
    list: [{ $number: '1' }],
    none: null,
  };
  const deps = {
    store: { list: async () => ({ catalogs: [{ id: snap.id }], unavailable: [] }), snapshot: async () => snap },
    access: { read: async () => ({ status: 'ok', rows: [row], columns: Object.keys(row) }) },
  } as unknown as McpDeps;
  const ask = async (name: string, args: object) =>
    ((await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { catalogId: snap.id, ...args } } },
      deps,
    )) as any).result.structuredContent;

  const one = (await ask('catalog_browse', { dataset: dataset.alias })).datasets[0];
  assert.equal(one.columnNotes.length, one.disclosedColumns.length);
  assert.match(one.columnNotes[0], new RegExp(`^${first!.name} \\(.+\\): People served\\. Never add it across years\\.`));
  assert.equal(one.columnNotesCut, undefined);

  second!.description = `Short. ${'Long. '.repeat(4000)}`;
  const cut = (await ask('catalog_browse', { dataset: dataset.alias })).datasets[0];
  assert.match(cut.columnNotes[1], /: Short\.$/);
  assert.match(cut.columnNotesCut, /first sentence/);

  const several = (await ask('catalog_browse', { query: 'a' })).datasets;
  assert.ok(several.every((item: object) => !('columnNotes' in item)), 'a list stays short');

  /* 20,091 days after the start of 1970 is January 3, 2025. */
  assert.deepEqual((await ask('catalog_read', { dataset: dataset.alias })).rows, [
    {
      count: 119,
      share: 10454.6,
      big: { $number: '9007199254740993' },
      day: '2025-01-03',
      at: '2025-01-03 00:00:00',
      list: [1],
      none: null,
    },
  ]);
  const twice = { $object: [['a', 1], ['a', 2]] };
  assert.deepEqual(plainValue(twice), twice, 'a key held twice keeps both values');
  assert.deepEqual(plainValue({ $object: [['type', 'date'], ['days', 'Monday']] }), { type: 'date', days: 'Monday' });

  /* Local/unrestricted catalogs without disclosedDefinitionPaths or withheldColumns return undefined from disclosedDatasetColumns; columnNotes still populate and withheldColumns stay excluded. */
  const localSnap = await baseSnapshot();
  localSnap.audience = 'local';
  delete localSnap.catalog.extensions;
  const localDs = localSnap.catalog.datasets[0]!;
  const localDef = localSnap.definitions![localDs.alias]!;
  const [keepCol, hideCol] = localDef.properties!;
  keepCol!.description = 'Visible on local catalog.';
  hideCol!.description = 'Must stay hidden.';
  (localDef as Record<string, unknown>).withheldColumns = [hideCol!.name];
  const localDeps = {
    store: {
      list: async () => ({ catalogs: [{ id: localSnap.id }], unavailable: [] }),
      snapshot: async () => localSnap,
    },
    access: { read: async () => ({ status: 'ok', rows: [], columns: [] }) },
  } as unknown as McpDeps;
  const localOne = ((await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: { catalogId: localSnap.id, dataset: localDs.alias } } },
    localDeps,
  )) as any).result.structuredContent.datasets[0];
  assert.ok(localOne.columnNotes.some((line: string) => line.startsWith(`${keepCol!.name} (`) && line.includes('Visible on local catalog.')));
  assert.ok(localOne.columnNotes.every((line: string) => !line.startsWith(`${hideCol!.name} (`) && !line.includes('Must stay hidden.')));

  /* With no disclosedDefinitionPaths and no withheldColumns, disclosedDatasetColumns returns undefined and every column note is still included. */
  delete (localDef as Record<string, unknown>).withheldColumns;
  assert.equal(disclosedDatasetColumns(localSnap, localDs.id), undefined);
  const localAll = ((await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: { catalogId: localSnap.id, dataset: localDs.alias } } },
    localDeps,
  )) as any).result.structuredContent.datasets[0];
  assert.equal(localAll.columnNotes.length, localDef.properties!.length);
  assert.ok(localAll.columnNotes.some((line: string) => line.startsWith(`${hideCol!.name} (`)));
});

test('MCP reads the table names assistants write, and says which name to put right', async () => {
  const sql = (text: string) => sqlTableNames(text);
  assert.deepEqual(sql('SELECT * FROM "a-b" x, c_d AS y, e JOIN "f" ON 1=1'), ['a-b', 'c_d', 'e', 'f']);
  assert.deepEqual(sql('WITH n AS (SELECT 1 FROM a), m AS (SELECT 2 FROM b) SELECT * FROM n, m'), ['a', 'b']);
  assert.deepEqual(sql('SELECT x FROM a ORDER BY b, c'), ['a']);
  assert.deepEqual(sql("SELECT 'FROM z, y' FROM a -- FROM c"), ['a']);

  const snap = await baseSnapshot();
  const dataset = snap.catalog.datasets[0]!;
  for (const version of snap.catalog.versions)
    if (version.dataset === dataset.alias) version.dataset = dataset.id;
  dataset.alias = 'court-cases';
  let ran: { sql: string; bindings: Record<string, { datasetId: string }> } | undefined;
  let problem = '';
  const deps = {
    store: {
      list: async () => ({ catalogs: [{ id: snap.id }] as any, unavailable: [] }),
      snapshot: async (id: string) =>
        id === snap.id ? snap : fail('unknown_catalog', `Unknown catalog ${id}`, 404),
    },
    access: {
      sql: async (request: typeof ran) => {
        ran = request;
        if (problem) fail('invalid_sql', problem, 400);
        return { status: 'ok', rows: [], columns: [] };
      },
    },
  } as unknown as McpDeps;
  const ask = async (text: string, catalogId = snap.id) =>
    ((await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_query', arguments: { catalogId, sql: text } } },
      deps,
    )) as any).result;

  assert.equal((await ask('SELECT 1 FROM court_cases')).isError, undefined);
  assert.equal(ran?.bindings.court_cases?.datasetId, dataset.id, 'an underscore stands for a hyphen');

  ran = undefined;
  const wrong = await ask('SELECT 1 FROM "court"');
  assert.equal(wrong.isError, true);
  assert.equal(ran, undefined, 'nothing runs without a table');
  assert.equal(wrong.structuredContent.error.code, 'unknown_table');
  assert.match(wrong.content[0].text, /no table named court\..*Close to it: court-cases/);

  problem = 'The SQL did not run. DuckDB says: Catalog Error: Table with name other does not exist!\nDid you mean "pg_collation"?';
  const other = await ask('SELECT 1 FROM "court-cases" JOIN other USING (id)');
  assert.match(other.content[0].text, /no table named other/);
  assert.equal(other.structuredContent.error.code, 'unknown_table');
  assert.doesNotMatch(other.content[0].text, /pg_collation/);

  problem = 'The SQL did not run. DuckDB says: Parser Error: syntax error at or near "-"';
  assert.match((await ask('SELECT 1 FROM court-cases')).content[0].text, /double quotes: \\"court-cases\\"/);

  const nowhere = await ask('SELECT 1 FROM "court-cases"', 'Nope');
  assert.equal(nowhere.structuredContent.error.code, 'unknown_catalog');
  assert.match(nowhere.content[0].text, new RegExp(`no catalog named Nope.*${snap.id}`));

  const late = (await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: { query: 'court' } } },
    { ...deps, store: { ...deps.store, list: async () => { throw new DOMException('Too slow', 'TimeoutError'); } } } as McpDeps,
  )) as any;
  assert.equal(late.result.isError, true, 'a wait that ran out is told to the assistant too');
  assert.equal(late.result.structuredContent.error.code, 'deadline');
  assert.equal(late.result.structuredContent.error.status, 504);

  const aborted = (await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: { query: 'court' } } },
    { ...deps, store: { ...deps.store, list: async () => { throw new DOMException('Cancelled', 'AbortError'); } } } as McpDeps,
  )) as any;
  assert.equal(aborted.result.structuredContent.error.code, 'deadline');
  assert.equal(aborted.result.structuredContent.error.status, 504);

  const secretCrash = (await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_browse', arguments: { query: 'court' } } },
    { ...deps, store: { ...deps.store, list: async () => { throw new Error('secret-token-leak'); } } } as McpDeps,
  )) as any;
  assert.equal(secretCrash.result.isError, true);
  assert.equal(secretCrash.result.structuredContent.error.code, 'internal_error');
  assert.doesNotMatch(secretCrash.result.content[0].text, /secret-token-leak/);

  /* EXTRACT / TRIM / SUBSTRING FROM must not be mistaken for table names. */
  assert.deepEqual(
    sql('SELECT EXTRACT(YEAR FROM filed_at), TRIM(BOTH \' \' FROM label), SUBSTRING(title FROM 1 FOR 5) FROM missing_table'),
    ['missing_table'],
  );
  assert.deepEqual(
    sql("SELECT TRIM(' ' FROM (SELECT x FROM inner_t)) FROM outer_t"),
    ['inner_t', 'outer_t'],
  );
  const extractWrong = await ask('SELECT EXTRACT(YEAR FROM filed_at) FROM missing_table');
  assert.equal(extractWrong.structuredContent.error.code, 'unknown_table');
  assert.match(extractWrong.content[0].text, /no table named missing_table/);
  assert.doesNotMatch(extractWrong.content[0].text, /filed_at/);

  /* String literals and comments with bare hyphens do not trigger hyphen suggestions; comma lists do. */
  problem = 'The SQL did not run. DuckDB says: Parser Error: syntax error at or near "-"';
  const ignored = await ask("SELECT 'FROM bad-name', /* JOIN worse-name */ 1 FROM \"court-cases\" -- FROM ignored-name");
  assert.doesNotMatch(ignored.content[0].text, /double quotes:/);
  const commaBare = await ask('SELECT 1 FROM "court-cases", bad-name');
  assert.match(commaBare.content[0].text, /double quotes: \\"bad-name\\"/);

  /* Quoted missing table names with spaces are caught without leaking DuckDB suggestions. */
  problem = 'The SQL did not run. DuckDB says: Catalog Error: Table with name my table does not exist!\nDid you mean "pg_collation"?';
  const spaced = await ask('SELECT 1 FROM "court-cases" JOIN "my table" USING (id)');
  assert.equal(spaced.structuredContent.error.code, 'unknown_table');
  assert.match(spaced.content[0].text, /no table named my table\./);
  assert.doesNotMatch(spaced.content[0].text, /pg_collation/);

  /* catalog_query resolves the catalog snapshot only once. */
  problem = '';
  let snapshotCalls = 0;
  const onceDeps = {
    ...deps,
    store: {
      ...deps.store,
      snapshot: async (id: string) => {
        snapshotCalls += 1;
        return id === snap.id ? snap : fail('unknown_catalog', `Unknown catalog ${id}`, 404);
      },
    },
  } as unknown as McpDeps;
  await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_query', arguments: { catalogId: snap.id, sql: 'SELECT 1 FROM "court-cases"' } } },
    onceDeps,
  );
  assert.equal(snapshotCalls, 1);

  /* 5,000 comma-listed fake table names stay bounded and finish quickly. */
  const manySql = `SELECT 1 FROM ${Array.from({ length: 5000 }, (_, i) => `t${i}`).join(',')}`;
  const start = performance.now();
  const extracted = sqlTableNames(manySql);
  const bindings = inferSqlDatasetBindings(snap, manySql);
  const elapsedMs = performance.now() - start;
  assert.equal(extracted.length, MAX_SQL_TABLE_NAMES);
  assert.deepEqual(bindings, {});
  assert.ok(elapsedMs < 100, `expected < 100ms, got ${elapsedMs.toFixed(1)}ms`);
});
