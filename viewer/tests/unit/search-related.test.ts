/** Unit tests for bounded 1-hop graph related-items expansion in search (`search-related.ts` + `row-search.ts`). */
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { CATALOG_INDEX_OFFERS_EXT } from '../../src/lib/offers';
import { isCacheablePayload } from '../../src/server/edge-cache';
import type {
  RoutingSnapshot,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from '../../src/server/ports';
import { RowSearch } from '../../src/server/row-search';
import { parseSearchRouting } from '../../src/server/search-routing';
import {
  expandSearchRelated,
  isStructuredCodeQuery,
  isSubstantiveMultiTermQuery,
  RELATED_LIMITS,
  shouldExpandRelated,
  type RelatedItem,
} from '../../src/server/search-related';
import { ASSEMBLY } from '../../src/server/shared';

const SHA_SG = 'a'.repeat(64);
const SHA_RS = 'b'.repeat(64);
const SHA_SE = 'c'.repeat(64);

const noneEngine = {
  isConfigured: () => false,
  search: async () => ({ results: [], hasMore: false }),
  searchAll: async () => ({ results: [], hasMore: false }),
  facets: async () => ({}),
  record: async () => ({}),
  catalogs: async () => ({ catalogs: [] }),
} as unknown as SearchEnginePort;

function spicygovSnapshot(
  opts: {
    audience?: 'public' | 'local';
    graphIndexUrl?: string | null;
    withholdDocketKey?: boolean;
    withholdLabelCol?: boolean;
    withholdJoinCol?: boolean;
    graphIndexHasExtMeta?: boolean;
  } = {},
): CatalogSnapshot {
  const frCols = ['document_number', 'publication_date', 'title', 'rin'];
  const docketCols = opts.withholdDocketKey ? ['title'] : ['docket_id', 'title'];
  const rinCols = opts.withholdLabelCol ? ['rin'] : ['rin', 'title', 'secret_note'];
  const rinDisclosed = opts.withholdLabelCol ? ['rin'] : ['rin', 'title'];
  const frDisclosed = opts.withholdJoinCol
    ? ['document_number', 'publication_date', 'title']
    : frCols;
  const graphIndexUrl =
    opts.graphIndexUrl === undefined ? 'https://graph.example/spicygov' : opts.graphIndexUrl;
  return {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: opts.audience ?? 'public',
    identity: { catalogSha256: SHA_SG, reportSha256: '1'.repeat(64), lockSha256: '2'.repeat(64) },
    rowSearchUrl: 'https://rows.example/spicygov',
    ...(graphIndexUrl ? { graphIndexUrl } : {}),
    ...(opts.graphIndexHasExtMeta ? { graphIndexHasExtMeta: true } : {}),
    definitions: {
      'federal-register': { properties: frCols.map((name) => ({ name, logicalType: 'string' })) },
      dockets: { properties: docketCols.map((name) => ({ name, logicalType: 'string' })) },
      'regulatory-agenda-items': {
        properties: rinCols.map((name) => ({ name, logicalType: 'string' })),
      },
      'federal-register-cfr-references': {
        properties: ['document_number', 'publication_date', 'idx'].map((name) => ({
          name,
          logicalType: 'string',
        })),
      },
      'secret-notes': {
        properties: ['note_id', 'secret'].map((name) => ({ name, logicalType: 'string' })),
      },
    },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        { alias: 'federal-register', id: 'urn:spicy-regs:dataset:federal-register' },
        { alias: 'dockets', id: 'urn:spicy-regs:dataset:dockets' },
        { alias: 'regulatory-agenda-items', id: 'urn:spicy-regs:dataset:regulatory-agenda-items' },
        {
          alias: 'federal-register-cfr-references',
          id: 'urn:spicy-regs:dataset:federal-register-cfr-references',
        },
        { alias: 'secret-notes', id: 'urn:spicy-regs:dataset:secret-notes' },
      ],
      identities: [
        {
          dataset: 'federal-register',
          kind: 'key',
          fields: [
            { path: [{ field: 'document_number' }] },
            { path: [{ field: 'publication_date' }] },
          ],
        },
        { dataset: 'dockets', kind: 'key', fields: [{ path: [{ field: 'docket_id' }] }] },
        {
          dataset: 'regulatory-agenda-items',
          kind: 'key',
          fields: [{ path: [{ field: 'rin' }] }],
        },
        {
          dataset: 'federal-register-cfr-references',
          kind: 'key',
          fields: [
            { path: [{ field: 'document_number' }] },
            { path: [{ field: 'publication_date' }] },
            { path: [{ field: 'idx' }] },
          ],
        },
        { dataset: 'secret-notes', kind: 'key', fields: [{ path: [{ field: 'note_id' }] }] },
      ],
      versions: [
        { id: 'v-fr', dataset: 'federal-register', retention: 'present' },
        { id: 'v-dk', dataset: 'dockets', retention: 'present' },
        { id: 'v-rin', dataset: 'regulatory-agenda-items', retention: 'present' },
        { id: 'v-cfr', dataset: 'federal-register-cfr-references', retention: 'present' },
        { id: 'v-sec', dataset: 'secret-notes', retention: 'present' },
      ],
      representations: [
        { id: 'r-fr', version: 'v-fr', availability: 'available' },
        { id: 'r-dk', version: 'v-dk', availability: 'available' },
        { id: 'r-rin', version: 'v-rin', availability: 'available' },
        { id: 'r-cfr', version: 'v-cfr', availability: 'available' },
        { id: 'r-sec', version: 'v-sec', availability: 'available' },
      ],
      releases: [],
      selections: [],
      relationships: [
        {
          id: 'edge:fr-rin',
          meaning: 'Linked regulatory agenda item; nullable.',
          source: { dataset: 'federal-register', paths: [[{ field: 'rin' }]] },
          target: { dataset: 'regulatory-agenda-items', paths: [[{ field: 'rin' }]] },
        },
        {
          id: 'edge:fr-docket',
          meaning: 'Related rulemaking docket.',
          source: { dataset: 'federal-register', paths: [[{ field: 'document_number' }]] },
          target: { dataset: 'dockets', paths: [[{ field: 'docket_id' }]] },
        },
        {
          id: 'edge:fr-cfr',
          meaning: 'Affected CFR part in RefSpec.',
          source: { dataset: 'federal-register', paths: [[{ field: 'document_number' }]] },
          target: { catalog: 'refspec', external: true, dataset: 'cfr-parts', paths: [] },
        },
        {
          id: 'edge:secret',
          meaning: 'Private link.',
          source: { dataset: 'federal-register', paths: [[{ field: 'document_number' }]] },
          target: { dataset: 'secret-notes', paths: [[{ field: 'note_id' }]] },
        },
      ],
      extensions: {
        [ASSEMBLY]: {
          disclosedDefinitionPaths: {
            'federal-register': frDisclosed.map((field) => [{ field }]),
            dockets: docketCols.map((field) => [{ field }]),
            'regulatory-agenda-items': rinDisclosed.map((field) => [{ field }]),
            'federal-register-cfr-references': ['document_number', 'publication_date', 'idx'].map(
              (field) => [{ field }],
            ),
            'secret-notes': [],
          },
        },
        ...(graphIndexUrl
          ? {
              [CATALOG_INDEX_OFFERS_EXT]: {
                graphIndex: {
                  url: graphIndexUrl,
                  schemaVersion: 'ddk-graph-index-v1',
                  hasExtMeta: Boolean(opts.graphIndexHasExtMeta),
                  nodeTables: [
                    {
                      nodeIndex: 0,
                      dataset: 'regulatory-agenda-items',
                      key: ['rin'],
                      label: 'title',
                      external: false,
                    },
                  ],
                  edgeTypes: [],
                },
              },
            }
          : {}),
      },
    },
  } as unknown as CatalogSnapshot;
}

function refspecSnapshot(audience: 'public' | 'local' = 'public'): CatalogSnapshot {
  return {
    id: 'refspec',
    title: 'RefSpec',
    audience,
    identity: { catalogSha256: SHA_RS, reportSha256: '3'.repeat(64), lockSha256: '4'.repeat(64) },
    rowSearchUrl: 'https://rows.example/refspec',
    definitions: {
      'cfr-parts': {
        properties: ['title', 'part'].map((name) => ({ name, logicalType: 'string' })),
      },
    },
    catalog: {
      id: 'urn:refspec:catalog:public',
      datasets: [{ alias: 'cfr-parts', id: 'urn:refspec:dataset:cfr-parts' }],
      identities: [
        {
          dataset: 'cfr-parts',
          kind: 'key',
          fields: [{ path: [{ field: 'title' }] }, { path: [{ field: 'part' }] }],
        },
      ],
      versions: [{ id: 'v-cfr-rs', dataset: 'cfr-parts', retention: 'present' }],
      representations: [{ id: 'r-cfr-rs', version: 'v-cfr-rs', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [],
      extensions: {
        [ASSEMBLY]: {
          disclosedDefinitionPaths: {
            'cfr-parts': ['title', 'part'].map((field) => [{ field }]),
          },
        },
      },
    },
  } as unknown as CatalogSnapshot;
}

function privatePeerSnapshot(): CatalogSnapshot {
  return {
    id: 'enclave',
    title: 'Enclave',
    audience: 'local',
    identity: { catalogSha256: SHA_SE, reportSha256: '5'.repeat(64), lockSha256: '6'.repeat(64) },
    catalog: { id: 'urn:enclave:catalog', datasets: [], relationships: [] },
  } as unknown as CatalogSnapshot;
}

function v2SearchPayload(rows: unknown[] = [cmsRuleRow()]) {
  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:spicy-regs:catalog:public',
    tables: [
      {
        dataset: 'federal-register',
        datasetId: 'urn:spicy-regs:dataset:federal-register',
        versionId: 'v-fr',
        key: ['document_number', 'publication_date'],
        title: 'title',
        text: ['title'],
        live: false,
      },
    ],
    rows,
    more: false,
    unread: false,
    degraded: false,
  };
}

function cmsRuleRow() {
  return {
    dataset: 'federal-register',
    title: 'Medicaid Program; Ensuring Access to Medicaid Services',
    key: ['2024-08363', '2024-05-10'],
    date: '2024-05-10',
    rank: {
      scoreScale: 'calibrated_v1',
      tier: 0,
      score: 0.68,
      effectiveScore: 0.68,
      plane: 'sparse',
      rawScore: 18.7,
      authorityWeight: 1,
    },
  };
}

test('isStructuredCodeQuery accepts codes/citations and rejects vague words or prose', () => {
  for (const good of [
    'CMS-2442-F',
    'CMS-2023-0070',
    '2024-08363',
    '0938-AU68',
    '117-hr-3684',
    '119-hr-1',
    'R49334',
    'D000191',
    'Pub. L. 117-58',
    'P.L. 117-58',
    'PL 117-58',
    '42 CFR 438',
    '42 CFR 438.6',
    '42 U.S.C. 1396a',
    'H.R. 3684',
    'S. 1234',
    'H.J.Res. 58',
    'EO 14110',
  ]) {
    assert.equal(isStructuredCodeQuery(good), true, `expected true for ${good}`);
  }
  for (const bad of [
    '',
    '   ',
    'test',
    'health',
    'medicare',
    'medicaid access',
    'long-term',
    'co-op',
    '2024',
    '12345',
    'compare CMS-2442-F with medicaid rules',
    'how does medicaid access work',
    'https://example.com/2024-08363',
  ]) {
    assert.equal(isStructuredCodeQuery(bad), false, `expected false for ${bad}`);
  }
});

test('CMS-2442-F exact hit triggers 1-hop graph expansion, keeps primary #1, deduplicates, and prioritizes cross-catalog links', async () => {
  const sg = spicygovSnapshot({ graphIndexHasExtMeta: true });
  const graphBodies: Array<Record<string, unknown>> = [];
  const graphHeaders: Array<string | null> = [];
  const fetcher: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: sg.catalog.id,
        capabilities: ['sparse'],
      });
    }
    if (u === 'https://rows.example/spicygov/search') {
      return Response.json(v2SearchPayload());
    }
    if (u === 'https://graph.example/spicygov/graph/neighbors') {
      graphBodies.push(JSON.parse(String(init?.body)));
      graphHeaders.push(new Headers(init?.headers).get('x-ddk-catalog-sha256'));
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: sg.catalog.id,
        neighbors: [
          // Duplicate of primary result: MUST be dropped.
          {
            edgeId: 'edge:fr-rin',
            direction: 'in',
            target: {
              dataset: 'federal-register',
              key: ['2024-08363', '2024-05-10'],
              external: false,
            },
          },
          // Local neighbor with disclosed label column.
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: {
              dataset: 'regulatory-agenda-items',
              key: ['0938-AU68'],
              label: 'Ensuring Access to Medicaid Services',
              external: false,
            },
          },
          // Local docket neighbor.
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
          // Cross-catalog RefSpec CFR part: MUST sort ahead of same-catalog rows.
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-parts',
              key: ['42', '438'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
        ],
        more: false,
        unread: false,
      });
    }
    assert.fail(`unexpected URL: ${u}`);
  };

  const result = (await new RowSearch(noneEngine, undefined, fetcher).search(
    { query: 'CMS-2442-F', page: 1 },
    { snapshot: sg },
  )) as {
    results: Array<{
      title: string;
      locator: { dataset: string; primaryKey: Record<string, unknown> };
    }>;
    related?: RelatedItem[];
    relatedStatus?: string;
    degraded?: boolean;
  };

  assert.equal(graphBodies.length, 1);
  assert.deepEqual(graphBodies[0]?.node, {
    dataset: 'federal-register',
    key: ['2024-08363', '2024-05-10'],
  });
  assert.equal(graphBodies[0]?.direction, 'both');
  assert.equal(graphBodies[0]?.limit, RELATED_LIMITS.neighborLimit);
  assert.deepEqual(graphBodies[0]?.fsgxPolicy, {
    blockConduitTransit: true,
    allowConduitEndpoints: true,
  });
  assert.equal(graphHeaders[0], SHA_SG);

  // Primary ranking 100% untouched.
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0]?.locator.dataset, 'federal-register');
  assert.deepEqual(result.results[0]?.locator.primaryKey, {
    document_number: '2024-08363',
    publication_date: '2024-05-10',
  });
  assert.equal(result.degraded, false);
  assert.equal(result.relatedStatus, undefined);

  assert.ok(result.related);
  assert.equal(result.related.length, 3);
  assert.deepEqual(result.related[0], {
    title: 'cfr-parts: 42 / 438',
    locator: {
      catalogId: 'refspec',
      dataset: 'cfr-parts',
      primaryKey: { key_0: '42', key_1: '438' },
      external: true,
    },
    relation: 'Affected CFR part in RefSpec',
    direction: 'out',
    viaAnchor: {
      catalogId: 'spicygov',
      dataset: 'federal-register',
      primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
    },
  });
  assert.equal(result.related[1]?.locator.dataset, 'regulatory-agenda-items');
  assert.equal(result.related[1]?.title, 'Ensuring Access to Medicaid Services');
  assert.equal(result.related[1]?.relation, 'Linked regulatory agenda item');
  assert.equal(result.related[2]?.locator.dataset, 'dockets');
  assert.deepEqual(result.related[2]?.locator.primaryKey, { docket_id: 'CMS-2023-0070' });
});

test('v2 worker advertising graph_neighbors expands even when snapshot omits graphIndexUrl', async () => {
  const sg = spicygovSnapshot({ graphIndexUrl: null });
  let capCalls = 0;
  let graphCalls = 0;
  const fetcher: typeof fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/capabilities')) {
      capCalls++;
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: sg.catalog.id,
        capabilities: ['sparse', 'graph_neighbors'],
      });
    }
    if (u === 'https://rows.example/spicygov/search') return Response.json(v2SearchPayload());
    if (u === 'https://rows.example/spicygov/graph/neighbors') {
      graphCalls++;
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: sg.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
        ],
        unread: false,
      });
    }
    assert.fail(`unexpected URL: ${u}`);
  };
  const result = (await new RowSearch(noneEngine, undefined, fetcher).search(
    { query: 'CMS-2442-F' },
    { snapshot: sg },
  )) as { related?: RelatedItem[] };
  assert.equal(capCalls, 1);
  assert.equal(graphCalls, 1);
  assert.equal(result.related?.length, 1);
});

test('vague queries, page=2, cursors, v1 servers, and 0-hit single-catalog queries make 0 graph calls', async () => {
  const sg = spicygovSnapshot();
  const rs = refspecSnapshot();
  let graphCalls = 0;
  const fetcher: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes('/graph/')) {
      graphCalls++;
      return Response.json({ catalog: sg.catalog.id, neighbors: [] });
    }
    if (u.endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: u.includes('refspec') ? rs.catalog.id : sg.catalog.id,
        capabilities: ['sparse', 'cursors'],
      });
    }
    if (u.includes('refspec/search')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: rs.catalog.id,
        tables: [],
        rows: [],
        more: false,
        unread: false,
        degraded: false,
      });
    }
    // Non-tier-0 rows for vague queries so only query syntax or tier could trigger expansion.
    const body = v2SearchPayload([
      {
        ...cmsRuleRow(),
        rank: { ...cmsRuleRow().rank, tier: 2 },
      },
    ]);
    return Response.json(body);
  };
  const engine = new RowSearch(noneEngine, undefined, fetcher);
  for (const req of [
    { query: 'medicare', page: 1 },
    { query: 'test', page: 1 },
    { query: 'health', page: 1 },
    { query: 'CMS-2442-F', page: 2 },
    { query: 'CMS-2442-F', page: 1, after: 'cursor-1' },
  ] satisfies SereneDbSearchRequestInput[]) {
    const out = await engine.search(req, { snapshot: sg });
    assert.equal('related' in out, false, JSON.stringify(req));
    assert.equal('relatedStatus' in out, false, JSON.stringify(req));
  }
  // 0-hit structured-ID query on refspec strictly respects single-catalog scope.
  const emptyRefspec = await engine.search({ query: 'CMS-2442-F', page: 1 }, { snapshot: rs });
  assert.deepEqual(emptyRefspec.results, []);
  assert.equal('related' in emptyRefspec, false);
  assert.equal(graphCalls, 0);
});

test('slow/hanging graph lookup aborts cleanly within budget, leaves listeners clean, and marks relatedStatus=omitted', async () => {
  const sg = spicygovSnapshot();
  const baseAnswer = {
    results: [
      {
        title: 'Medicaid Program',
        rank: {
          scoreScale: 'calibrated_v1',
          tier: 0,
          score: 0.68,
          effectiveScore: 0.68,
          plane: 'sparse',
          rawScore: 18,
          authorityWeight: 1,
        },
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
    hasMore: false,
    degraded: false,
  };
  const caller = new AbortController();
  const t0 = performance.now();
  const out = await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, baseAnswer, {
    snapshots: [sg],
    timeoutMs: 60,
    signal: caller.signal,
    reach: () => new Promise<Response>(() => {}),
  });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 400, `expected bounded abort, took ${elapsed.toFixed(1)}ms`);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  assert.deepEqual(out.results, baseAnswer.results);
  assert.equal(out.degraded, false);
  assert.equal('related' in out, false);
  assert.equal(out.relatedStatus, 'omitted');
  assert.equal(isCacheablePayload(out), false);
});

test('partial anchor failure keeps verified neighbors and sets relatedStatus=partial', async () => {
  const sg = spicygovSnapshot();
  const answer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
      {
        title: 'Docket',
        locator: {
          catalogId: 'spicygov',
          dataset: 'dockets',
          primaryKey: { docket_id: 'CMS-2023-0070' },
        },
      },
    ],
    degraded: false,
  };
  const out = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sg],
    timeoutMs: 80,
    reach: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { node: { dataset: string } };
      if (body.node.dataset === 'dockets') {
        return new Response('unavailable', { status: 503 });
      }
      return Response.json({
        catalog: sg.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: { dataset: 'regulatory-agenda-items', key: ['0938-AU68'], external: false },
          },
        ],
        unread: false,
      });
    },
  })) as { related?: RelatedItem[]; relatedStatus?: string; degraded?: boolean };
  assert.equal(out.degraded, false);
  assert.equal(out.relatedStatus, 'partial');
  assert.equal(out.related?.length, 1);
  assert.equal(out.related[0]?.locator.dataset, 'regulatory-agenda-items');
});

test('caller abort signal propagates instead of swallowing client cancellation', async () => {
  const sg = spicygovSnapshot();
  const caller = new AbortController();
  const answer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };
  setTimeout(() => caller.abort(new DOMException('client gone', 'AbortError')), 15);
  await assert.rejects(
    expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
      snapshots: [sg],
      timeoutMs: 500,
      signal: caller.signal,
      reach: () => new Promise<Response>(() => {}),
    }),
    { name: 'AbortError' },
  );
});

test('fail-closed security controls block non-public snapshots, RoutingSnapshot, private edges, hidden links, withheld keys/labels, and wrong catalogs', async () => {
  const baseAnswer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };

  // 1. Non-public snapshot & RoutingSnapshot without graphIndexUrl make 0 calls and never hydrate fullSnapshot().
  let calls = 0;
  const localSnap = spicygovSnapshot({ audience: 'local' });
  const routingSnapNoGraph: RoutingSnapshot = {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        {
          id: 'urn:spicy-regs:dataset:federal-register',
          alias: 'federal-register',
          versionId: 'v-fr',
          keyColumns: ['document_number', 'publication_date'],
          disclosure: 'disclosed',
          disclosedColumns: ['document_number', 'publication_date', 'title'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () =>
      assert.fail('must never hydrate RoutingSnapshot without graphIndexUrl'),
  };
  assert.equal(shouldExpandRelated({ query: 'CMS-2442-F' }, baseAnswer, [localSnap]), false);
  assert.equal(
    shouldExpandRelated({ query: 'CMS-2442-F', audienceScope: 'enclave_private' }, baseAnswer, [
      spicygovSnapshot(),
    ]),
    false,
  );
  await expandSearchRelated({ query: 'CMS-2442-F' }, baseAnswer, {
    snapshots: [localSnap],
    reach: async () => {
      calls++;
      return Response.json({});
    },
  });
  await expandSearchRelated({ query: 'CMS-2442-F' }, baseAnswer, {
    snapshots: [routingSnapNoGraph],
    hasGraphNeighborsCap: () => true,
    reach: async () => {
      calls++;
      return Response.json({});
    },
  });
  assert.equal(calls, 0);

  // 2. Top-level enclave_private response leaks 0 items.
  const sg = spicygovSnapshot();
  const privateTop = await expandSearchRelated({ query: 'CMS-2442-F' }, baseAnswer, {
    snapshots: [sg],
    reach: async () =>
      Response.json({
        catalog: sg.catalog.id,
        audienceScope: 'enclave_private',
        neighbors: [
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
        ],
      }),
  });
  assert.equal('related' in privateTop, false);
  assert.equal(privateTop.relatedStatus, 'omitted');

  // 3. Mismatched catalog ID rejects response.
  const wrongCat = await expandSearchRelated({ query: 'CMS-2442-F' }, baseAnswer, {
    snapshots: [sg],
    reach: async () => Response.json({ catalog: 'urn:other', neighbors: [] }),
  });
  assert.equal(wrongCat.relatedStatus, 'omitted');

  // 4. Per-hop filtering strips enclave_private edge, non-public external peer, hidden dataset, and withheld key/label.
  const sgWithheld = spicygovSnapshot({ withholdDocketKey: true, withholdLabelCol: true });
  const mixed = (await expandSearchRelated({ query: 'CMS-2442-F' }, baseAnswer, {
    snapshots: [sgWithheld, privatePeerSnapshot()],
    reach: async () =>
      Response.json({
        catalog: sgWithheld.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            audienceScope: 'enclave_private',
            target: { dataset: 'regulatory-agenda-items', key: ['PRIVATE-1'], external: false },
          },
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'classified',
              key: ['X-1'],
              external: true,
              externalCatalog: 'enclave',
            },
          },
          {
            edgeId: 'edge:secret',
            direction: 'out',
            target: { dataset: 'secret-notes', key: ['S-1'], external: false },
          },
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: {
              dataset: 'regulatory-agenda-items',
              key: ['0938-AU68'],
              label: 'LEAKED_LABEL',
              external: false,
            },
          },
        ],
      }),
  })) as { related?: RelatedItem[] };
  assert.equal(mixed.related?.length, 1);
  assert.equal(mixed.related?.[0]?.locator.dataset, 'regulatory-agenda-items');
  assert.equal(mixed.related?.[0]?.title, 'regulatory-agenda-items: 0938-AU68');
  assert.equal(JSON.stringify(mixed).includes('LEAKED_LABEL'), false);
  assert.equal(JSON.stringify(mixed).includes('PRIVATE-1'), false);
  assert.equal(JSON.stringify(mixed).includes('enclave'), false);

  // 5. Withheld join column (`linkIsHidden`) blocks edge even when target dataset is disclosed.
  const sgHiddenJoin = spicygovSnapshot({ withholdJoinCol: true });
  const hiddenJoinOut = await expandSearchRelated({ query: 'CMS-2442-F' }, baseAnswer, {
    snapshots: [sgHiddenJoin],
    reach: async () =>
      Response.json({
        catalog: sgHiddenJoin.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: { dataset: 'regulatory-agenda-items', key: ['0938-AU68'], external: false },
          },
        ],
      }),
  });
  assert.equal('related' in hiddenJoinOut, false);
});

test('all-titles (searchSuperIndex) expands top 2 anchors, resolves external RefSpec key names, caps at 8, and skips vague queries', async () => {
  const sg = spicygovSnapshot();
  const rs = refspecSnapshot();
  let graphCalls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u === 'https://titles.example/all-titles/search') {
      const req = JSON.parse(String(init?.body)) as { query: string };
      if (req.query === 'health') {
        return Response.json({
          catalog: 'all-titles',
          tables: [],
          rows: [
            {
              catalog: 'spicygov',
              dataset: 'federal-register',
              title: 'Health notice',
              pk: { document_number: '2024-00001', publication_date: '2024-01-01' },
            },
          ],
          more: false,
          unread: false,
        });
      }
      return Response.json({
        catalog: 'all-titles',
        tables: [],
        rows: [
          {
            catalog: 'spicygov',
            dataset: 'federal-register',
            title: 'Medicaid Program; Ensuring Access to Medicaid Services',
            pk: { document_number: '2024-08363', publication_date: '2024-05-10' },
          },
          {
            catalog: 'spicygov',
            dataset: 'dockets',
            title: 'Medicaid Program Docket (CMS-2442-P)',
            pk: { docket_id: 'CMS-2023-0070' },
          },
        ],
        more: false,
        unread: false,
      });
    }
    if (u === 'https://graph.example/spicygov/graph/neighbors') {
      graphCalls++;
      const body = JSON.parse(String(init?.body)) as { node: { dataset: string } };
      if (body.node.dataset === 'federal-register') {
        return Response.json({
          catalog: sg.catalog.id,
          neighbors: [
            {
              edgeId: 'edge:fr-rin',
              direction: 'out',
              target: { dataset: 'regulatory-agenda-items', key: ['0938-AU68'], external: false },
            },
            {
              edgeId: 'edge:fr-cfr',
              direction: 'out',
              target: {
                dataset: 'cfr-parts',
                key: ['42', '431'],
                external: true,
                externalCatalog: 'refspec',
              },
            },
            // Duplicate of anchor #2 (docket): MUST be stripped.
            {
              edgeId: 'edge:fr-docket',
              direction: 'out',
              target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
            },
          ],
          unread: false,
        });
      }
      return Response.json({
        catalog: sg.catalog.id,
        neighbors: [
          // Duplicate of anchor #1's RIN neighbor: MUST appear once.
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: { dataset: 'regulatory-agenda-items', key: ['0938-AU68'], external: false },
          },
          ...Array.from({ length: 8 }, (_, idx) => ({
            edgeId: 'edge:fr-cfr',
            direction: 'in' as const,
            target: {
              dataset: 'federal-register-cfr-references',
              key: ['2024-08363', '2024-05-10', idx],
              external: false,
            },
          })),
        ],
        unread: false,
      });
    }
    assert.fail(`unexpected URL: ${u}`);
  };

  const engine = new RowSearch(
    noneEngine,
    undefined,
    fetcher,
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );
  const vague = await engine.searchAll(
    { query: 'health', catalogIds: 'all' },
    { snapshots: [sg, rs] },
  );
  assert.equal('related' in vague, false);
  assert.equal(graphCalls, 0);

  const enriched = (await engine.searchAll(
    { query: 'CMS-2442-F', catalogIds: 'all' },
    { snapshots: [sg, rs] },
  )) as {
    results: Array<{ title: string }>;
    related?: RelatedItem[];
  };
  assert.equal(graphCalls, 2);
  assert.deepEqual(
    enriched.results.map((r) => r.title),
    [
      'Medicaid Program; Ensuring Access to Medicaid Services',
      'Medicaid Program Docket (CMS-2442-P)',
    ],
  );
  assert.ok(enriched.related);
  assert.equal(enriched.related.length, RELATED_LIMITS.maxItems);
  // First item is external RefSpec with real typed column names, datasetId, and versionId hydrated from `rs`!
  assert.deepEqual(enriched.related[0]?.locator, {
    catalogId: 'refspec',
    catalogTitle: 'RefSpec',
    dataset: 'cfr-parts',
    datasetId: 'urn:refspec:dataset:cfr-parts',
    versionId: 'v-cfr-rs',
    primaryKey: { title: '42', part: '431' },
    external: true,
  });
  // `0938-AU68` appears exactly once; anchor #2 `CMS-2023-0070` never appears in `related`.
  assert.equal(
    enriched.related.filter((item) => item.locator.dataset === 'regulatory-agenda-items').length,
    1,
  );
  assert.equal(
    enriched.related.some(
      (item) =>
        item.locator.dataset === 'dockets' && item.locator.primaryKey.docket_id === 'CMS-2023-0070',
    ),
    false,
  );
});

test('multi-catalog non-super-index searchAll expands once after merge instead of per catalog', async () => {
  const sg = spicygovSnapshot();
  const rs = refspecSnapshot();
  let graphCalls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: u.includes('refspec') ? rs.catalog.id : sg.catalog.id,
        capabilities: ['sparse'],
      });
    }
    if (u === 'https://rows.example/spicygov/search') return Response.json(v2SearchPayload());
    if (u === 'https://rows.example/refspec/search') {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: rs.catalog.id,
        tables: [],
        rows: [],
        more: false,
        unread: false,
        degraded: false,
      });
    }
    if (u === 'https://graph.example/spicygov/graph/neighbors') {
      graphCalls++;
      const body = JSON.parse(String(init?.body)) as { node: { dataset: string } };
      assert.equal(body.node.dataset, 'federal-register');
      return Response.json({
        catalog: sg.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-parts',
              key: ['42', '438'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
        ],
        unread: false,
      });
    }
    assert.fail(`unexpected URL: ${u}`);
  };
  const out = (await new RowSearch(noneEngine, undefined, fetcher).searchAll(
    { catalogIds: ['spicygov', 'refspec'], query: 'CMS-2442-F', page: 1 },
    { snapshots: [sg, rs] },
  )) as { related?: RelatedItem[] };
  assert.equal(graphCalls, 1);
  assert.equal(out.related?.length, 1);
  assert.equal(out.related?.[0]?.locator.catalogId, 'refspec');
  assert.deepEqual(out.related?.[0]?.locator.primaryKey, { title: '42', part: '438' });
});

test('parseSearchRouting propagates trusted graphIndexUrl and drops invalid URLs', () => {
  const doc = {
    schema_version: 'ddk-search-routing-v1',
    audience: 'public',
    catalogSha256: SHA_SG,
    catalogId: 'urn:spicy-regs:catalog:public',
    rowSearchUrl: 'https://rows.example/spicygov',
    datasets: [
      {
        id: 'urn:spicy-regs:dataset:federal-register',
        alias: 'federal-register',
        versionId: 'v-fr',
        keyColumns: ['document_number', 'publication_date'],
        disclosure: 'disclosed',
        disclosedColumns: ['document_number', 'publication_date', 'title'],
        withheldColumns: [],
      },
    ],
  };
  const identity = { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) };
  const load = async () => spicygovSnapshot();
  const valid = parseSearchRouting(
    doc,
    {
      id: 'spicygov',
      rowSearchUrl: 'https://rows.example/spicygov',
      graphIndexUrl: 'https://graph.example/spicygov',
    },
    identity,
    load,
  );
  assert.equal(valid.graphIndexUrl, 'https://graph.example/spicygov');
  const invalid = parseSearchRouting(
    doc,
    {
      id: 'spicygov',
      rowSearchUrl: 'https://rows.example/spicygov',
      graphIndexUrl: 'http://evil.example/spicygov',
    },
    identity,
    load,
  );
  assert.equal(invalid.graphIndexUrl, undefined);
});

test('RoutingSnapshot disclosed fast path skips fullSnapshot, drops partial targets/labels, and hydrates external RoutingSnapshot', async () => {
  const sgRouting: RoutingSnapshot = {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    graphIndexUrl: 'https://graph.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        {
          id: 'urn:spicy-regs:dataset:federal-register',
          alias: 'federal-register',
          versionId: 'v-fr',
          keyColumns: ['document_number', 'publication_date'],
          disclosure: 'disclosed',
          disclosedColumns: ['document_number', 'publication_date', 'title'],
          withheldColumns: [],
        },
        {
          id: 'urn:spicy-regs:dataset:dockets',
          alias: 'dockets',
          versionId: 'v-dk',
          keyColumns: ['docket_id'],
          disclosure: 'disclosed',
          disclosedColumns: ['docket_id', 'title'],
          withheldColumns: [],
        },
        {
          id: 'urn:spicy-regs:dataset:regulatory-agenda-items',
          alias: 'regulatory-agenda-items',
          versionId: 'v-rin',
          keyColumns: ['rin'],
          disclosure: 'partial',
          disclosedColumns: ['rin'],
          withheldColumns: ['secret_note'],
        },
      ],
    },
    fullSnapshot: async () =>
      assert.fail('disclosed RoutingSnapshot must not hydrate fullSnapshot'),
  };
  const rsRouting: RoutingSnapshot = {
    id: 'refspec',
    title: 'RefSpec',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/refspec',
    identity: { catalogSha256: SHA_RS, lockSha256: '4'.repeat(64) },
    catalog: {
      id: 'urn:refspec:catalog:public',
      datasets: [
        {
          id: 'urn:refspec:dataset:cfr-parts',
          alias: 'cfr-parts',
          versionId: 'v-cfr-rs',
          keyColumns: ['title', 'part'],
          disclosure: 'disclosed',
          disclosedColumns: ['title', 'part'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () => assert.fail('external peer RoutingSnapshot must not hydrate'),
  };
  const answer = {
    results: [
      {
        title: 'Medicaid Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };
  const out = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sgRouting, rsRouting],
    reach: async () =>
      Response.json({
        catalog: sgRouting.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: {
              dataset: 'dockets',
              key: ['CMS-2023-0070'],
              label: 'UNVERIFIED_LABEL',
              external: false,
            },
          },
          // Partial local target MUST be dropped on zero-R2 fast path.
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: { dataset: 'regulatory-agenda-items', key: ['0938-AU68'], external: false },
          },
          // External RoutingSnapshot peer gets typed primaryKey and versionId!
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-parts',
              key: ['42', '438'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
        ],
        unread: false,
      }),
  })) as { related?: RelatedItem[] };
  assert.equal(out.related?.length, 2);
  assert.deepEqual(out.related?.[0]?.locator, {
    catalogId: 'refspec',
    catalogTitle: 'RefSpec',
    dataset: 'cfr-parts',
    datasetId: 'urn:refspec:dataset:cfr-parts',
    versionId: 'v-cfr-rs',
    primaryKey: { title: '42', part: '438' },
    external: true,
  });
  assert.equal(out.related?.[1]?.title, 'dockets: CMS-2023-0070');
  assert.equal(out.related?.[1]?.relation, 'edge:fr-docket');
  assert.equal(JSON.stringify(out).includes('UNVERIFIED_LABEL'), false);
});

test('RoutingSnapshot partial anchor hydrates fullSnapshot for linkIsHidden and fails closed on timeout', async () => {
  let hydrations = 0;
  const sgPartialRouting = (fullSnapshot: RoutingSnapshot['fullSnapshot']): RoutingSnapshot => ({
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    graphIndexUrl: 'https://graph.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        {
          id: 'urn:spicy-regs:dataset:federal-register',
          alias: 'federal-register',
          versionId: 'v-fr',
          keyColumns: ['document_number', 'publication_date'],
          disclosure: 'partial',
          disclosedColumns: ['document_number', 'publication_date', 'title'],
          withheldColumns: ['rin'],
        },
      ],
    },
    fullSnapshot,
  });
  const answer = {
    results: [
      {
        title: 'Medicaid Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };

  // Hydrated full snapshot withholds `rin`, so `linkIsHidden` blocks `edge:fr-rin` while keeping `edge:fr-docket`.
  const ok = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [
      sgPartialRouting(async () => {
        hydrations++;
        return spicygovSnapshot({ withholdJoinCol: true });
      }),
    ],
    reach: async () =>
      Response.json({
        catalog: 'urn:spicy-regs:catalog:public',
        neighbors: [
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: { dataset: 'regulatory-agenda-items', key: ['0938-AU68'], external: false },
          },
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
        ],
      }),
  })) as { related?: RelatedItem[]; relatedStatus?: string };
  assert.equal(hydrations, 1);
  assert.equal(ok.relatedStatus, undefined);
  assert.equal(ok.related?.length, 1);
  assert.equal(ok.related?.[0]?.locator.dataset, 'dockets');

  // Timeout during partial fullSnapshot hydration fails closed without calling /graph/neighbors.
  let graphCalls = 0;
  const timedOut = await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sgPartialRouting(() => new Promise<CatalogSnapshot>(() => {}))],
    timeoutMs: 50,
    reach: async () => {
      graphCalls++;
      return Response.json({});
    },
  });
  assert.equal(graphCalls, 0);
  assert.equal('related' in timedOut, false);
  assert.equal(timedOut.relatedStatus, 'omitted');
  assert.equal(isCacheablePayload(timedOut), false);
});

test('external peer snapshot enforces disclosure and key arity fail-closed without positional fallback', async () => {
  const sg = spicygovSnapshot();
  const rsWithheld: RoutingSnapshot = {
    id: 'refspec',
    title: 'RefSpec',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/refspec',
    identity: { catalogSha256: SHA_RS, lockSha256: '4'.repeat(64) },
    catalog: {
      id: 'urn:refspec:catalog:public',
      datasets: [
        {
          id: 'urn:refspec:dataset:cfr-parts',
          alias: 'cfr-parts',
          versionId: 'v-cfr-rs',
          keyColumns: ['title', 'part'],
          disclosure: 'withheld',
          disclosedColumns: [],
          withheldColumns: ['title', 'part'],
        },
        {
          id: 'urn:refspec:dataset:cfr-sections',
          alias: 'cfr-sections',
          versionId: 'v-sec-rs',
          keyColumns: ['title', 'part', 'section'],
          disclosure: 'disclosed',
          disclosedColumns: ['title', 'part', 'section'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () => assert.fail('unexpected hydration'),
  };
  const answer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };
  const out = await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sg, rsWithheld],
    reach: async () =>
      Response.json({
        catalog: sg.catalog.id,
        neighbors: [
          // Withheld dataset in loaded peer RoutingSnapshot: MUST drop (no positional fallback).
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-parts',
              key: ['42', '438'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
          // Key arity mismatch (2 vs 3): MUST drop (no positional fallback).
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-sections',
              key: ['42', '438'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
          // Unknown dataset in loaded peer: MUST drop (no positional fallback).
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'nonexistent',
              key: ['42'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
        ],
      }),
  });
  assert.equal('related' in out, false);
  assert.equal('relatedStatus' in out, false);
});

test('dual-key deduplication suppresses duplicates whether datasetId is present or omitted and tracks positional rawKey', async () => {
  const sg = spicygovSnapshot();
  const answer = {
    results: [
      // Primary hit intentionally omits `datasetId`.
      {
        title: 'Docket CMS-2023-0070',
        locator: {
          catalogId: 'spicygov',
          dataset: 'dockets',
          primaryKey: { docket_id: 'CMS-2023-0070' },
        },
      },
      // Second anchor so two anchors emit the same unknown external positional neighbor.
      {
        title: 'Rule 2024-08363',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          datasetId: 'urn:spicy-regs:dataset:federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };
  const out = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sg],
    reach: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { node: { dataset: string } };
      if (body.node.dataset === 'dockets') {
        return Response.json({
          catalog: sg.catalog.id,
          neighbors: [
            // Same FR row as anchor #2, plus positional external entity.
            {
              edgeId: 'edge:fr-docket',
              direction: 'in',
              target: {
                dataset: 'federal-register',
                key: ['2024-08363', '2024-05-10'],
                external: false,
              },
            },
            {
              edgeId: 'edge:fr-cfr',
              direction: 'out',
              target: {
                dataset: 'entity-identifiers',
                key: ['CMS'],
                external: true,
                externalCatalog: 'spicyentities',
              },
            },
          ],
        });
      }
      return Response.json({
        catalog: sg.catalog.id,
        neighbors: [
          // Same docket as anchor #1 (now WITH datasetId) -> MUST dedup via localKey!
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
          // Duplicate unknown external positional neighbor -> MUST appear only once!
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'entity-identifiers',
              key: ['CMS'],
              external: true,
              externalCatalog: 'spicyentities',
            },
          },
        ],
      });
    },
  })) as { related?: RelatedItem[] };
  assert.equal(out.related?.length, 1);
  assert.equal(out.related?.[0]?.locator.catalogId, 'spicyentities');
  assert.deepEqual(out.related?.[0]?.locator.primaryKey, { key_0: 'CMS' });
});

test('deterministic 404/501 stay cacheable without relatedStatus while 503/409 mark omitted and bypass edge cache', async () => {
  const sg = spicygovSnapshot();
  const answer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
    degraded: false,
  };
  for (const status of [404, 501]) {
    const out = await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
      snapshots: [sg],
      reach: async () =>
        Response.json({ problem: status === 404 ? 'missing' : 'unsupported' }, { status }),
    });
    assert.equal('related' in out, false);
    assert.equal('relatedStatus' in out, false);
    assert.equal(isCacheablePayload(out), true, `expected status ${status} to remain cacheable`);
  }
  for (const status of [409, 503]) {
    const out = await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
      snapshots: [sg],
      reach: async () => Response.json({ problem: 'broken' }, { status }),
    });
    assert.equal(out.degraded, false);
    assert.equal(out.relatedStatus, 'omitted');
    assert.equal(isCacheablePayload(out), false, `expected status ${status} to bypass edge cache`);
  }
});

test('fs-43ba: substantive multi-term queries (>5 tokens / >64 chars) expand Top-2 graph-anchored hits while staying fail-closed public-only', async () => {
  const sg = spicygovSnapshot();
  const unanchored: CatalogSnapshot = {
    ...refspecSnapshot(),
    id: 'no-graph',
    title: 'NoGraph',
    catalog: {
      ...refspecSnapshot().catalog,
      id: 'urn:nograph:catalog:public',
      datasets: [{ alias: 'cfr-parts', id: 'urn:nograph:dataset:cfr-parts' }],
    },
  } as unknown as CatalogSnapshot;
  const longQuery =
    'environmental protection agency hazardous waste generator reporting requirements under RCRA subtitle C final rule 2025';
  assert.ok(longQuery.length > RELATED_LIMITS.maxQueryChars);
  assert.ok(longQuery.split(/\s+/).length > RELATED_LIMITS.maxQueryTokens);
  assert.equal(isStructuredCodeQuery(longQuery), false);
  assert.equal(isSubstantiveMultiTermQuery(longQuery), true);

  const answer = {
    results: [
      // Non-graph-anchored hit at rank 0 must be skipped cleanly.
      {
        title: 'Unanchored CFR summary',
        locator: {
          catalogId: 'no-graph',
          dataset: 'cfr-parts',
          primaryKey: { title: '40', part: '262' },
        },
      },
      // Graph-anchored anchor #1
      {
        title: 'FR Rule #1',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2025-00001', publication_date: '2025-02-01' },
        },
      },
      // Graph-anchored anchor #2
      {
        title: 'Docket #2',
        locator: {
          catalogId: 'spicygov',
          dataset: 'dockets',
          primaryKey: { docket_id: 'EPA-HQ-OLEM-2019-0341' },
        },
      },
      // Graph-anchored #3 must NOT be queried (maxAnchors === 2).
      {
        title: 'FR Rule #3',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2025-00003', publication_date: '2025-03-01' },
        },
      },
    ],
  };

  // Fail-closed gates still return false.
  for (const blocked of [
    { query: longQuery, audienceScope: 'enclave_private' },
    { query: longQuery, audience_scope: 'local' },
    { query: longQuery, page: 2 },
    { query: longQuery, page: 1, after: 'cursor-xyz' },
    { query: '' },
    { query: 'a' },
    { query: '   ' },
    { query: 'a b' },
    { query: 'medicare' },
  ] satisfies SereneDbSearchRequestInput[]) {
    assert.equal(
      shouldExpandRelated(blocked, answer, [sg, unanchored]),
      false,
      JSON.stringify(blocked),
    );
  }
  assert.equal(shouldExpandRelated({ query: longQuery, page: 1 }, { results: [] }, [sg]), false);
  assert.equal(
    shouldExpandRelated({ query: longQuery, page: 1 }, answer, [privatePeerSnapshot()]),
    false,
  );
  assert.equal(shouldExpandRelated({ query: longQuery, page: 1 }, answer, [sg, unanchored]), true);

  const queried: string[] = [];
  const out = (await expandSearchRelated({ query: longQuery, page: 1 }, answer, {
    snapshots: [sg, unanchored],
    reach: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { node: { dataset: string; key: string[] } };
      queried.push(`${body.node.dataset}:${body.node.key[0]}`);
      return Response.json({
        catalog: sg.catalog.id,
        neighbors: Array.from({ length: 6 }, (_, i) => ({
          edgeId: 'edge:fr-cfr',
          direction: 'out',
          target: {
            dataset: 'federal-register-cfr-references',
            key: [body.node.key[0], '2025-02-01', i],
            external: false,
          },
        })),
      });
    },
  })) as { related?: RelatedItem[] };
  assert.deepEqual(queried, ['federal-register:2025-00001', 'dockets:EPA-HQ-OLEM-2019-0341']);
  assert.equal(out.related?.length, RELATED_LIMITS.maxItems);
});

test('RoutingSnapshot with versionId: null drops local unversioned target and omits versionId on external peer target', async () => {
  const localRouting: RoutingSnapshot = {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    graphIndexUrl: 'https://graph.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        {
          id: 'urn:spicy-regs:dataset:federal-register',
          alias: 'federal-register',
          versionId: 'v-fr',
          keyColumns: ['document_number', 'publication_date'],
          disclosure: 'disclosed',
          disclosedColumns: ['document_number', 'publication_date', 'title'],
          withheldColumns: [],
        },
        {
          id: 'urn:spicy-regs:dataset:dockets',
          alias: 'dockets',
          versionId: null,
          keyColumns: ['docket_id'],
          disclosure: 'disclosed',
          disclosedColumns: ['docket_id', 'title'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () =>
      assert.fail('disclosed RoutingSnapshot must not hydrate fullSnapshot'),
  };
  const peerRoutingNullVersion: RoutingSnapshot = {
    id: 'refspec',
    title: 'RefSpec',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/refspec',
    identity: { catalogSha256: SHA_RS, lockSha256: '4'.repeat(64) },
    catalog: {
      id: 'urn:refspec:catalog:public',
      datasets: [
        {
          id: 'urn:refspec:dataset:cfr-parts',
          alias: 'cfr-parts',
          versionId: null,
          keyColumns: ['title', 'part'],
          disclosure: 'disclosed',
          disclosedColumns: ['title', 'part'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () => assert.fail('unexpected peer hydration'),
  };
  const answer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };
  const out = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [localRouting, peerRoutingNullVersion],
    reach: async () =>
      Response.json({
        catalog: 'urn:spicy-regs:catalog:public',
        neighbors: [
          // Local target with versionId: null must be dropped fail-closed.
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['CMS-2023-0070'], external: false },
          },
          // External peer target with versionId: null keeps locator without versionId.
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-parts',
              key: ['42', '438'],
              external: true,
              externalCatalog: 'refspec',
            },
          },
        ],
      }),
  })) as { related?: RelatedItem[] };
  assert.equal(out.related?.length, 1);
  assert.equal(out.related?.[0]?.locator.catalogId, 'refspec');
  assert.equal(out.related?.[0]?.locator.dataset, 'cfr-parts');
  assert.equal(out.related?.[0]?.locator.versionId, undefined);
});

test('filters unlabeled raw 64-hex SHA-256 keys from related[] across local, routing, and external neighbors while preserving labeled hashes and normal keys', async () => {
  const hashLower = '35613cbba192618ccfbe0d76d8983cdb08da3fbeff472384d25c58f0341ed024';
  const hashUpper = '  ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789  ';
  const hashLabeled = '111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000';
  const answer = {
    results: [
      {
        title: 'Rule',
        locator: {
          catalogId: 'spicygov',
          dataset: 'federal-register',
          primaryKey: { document_number: '2024-08363', publication_date: '2024-05-10' },
        },
      },
    ],
  };

  // 1. Full snapshot: drops unlabeled SHA-256 (lower, upper+padded, composite, withheld-label),
  //    keeps labeled SHA-256 with verified label, keeps unlabeled human-readable keys, and drops external SHA-256 (loaded & unloaded peers).
  const sg = spicygovSnapshot();
  const sgWithheldLabel = spicygovSnapshot({ withholdLabelCol: true });
  const rs = refspecSnapshot();
  const fullOut = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sg, rs],
    reach: async () =>
      Response.json({
        catalog: sg.catalog.id,
        neighbors: [
          // Unlabeled local 64-hex lower -> DROP
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: [hashLower], external: false },
          },
          // Unlabeled local 64-hex upper + whitespace -> DROP
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: [hashUpper], external: false },
          },
          // Unlabeled composite key containing a 64-hex part -> DROP
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'federal-register-cfr-references',
              key: ['2024-08363', hashLower, 0],
              external: false,
            },
          },
          // Unlabeled local with unverified label (dockets has no label col) -> DROP
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: {
              dataset: 'dockets',
              key: [hashLabeled],
              label: 'Unverified Label',
              external: false,
            },
          },
          // External loaded peer with 64-hex key -> DROP
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'cfr-parts',
              key: ['42', hashLower],
              external: true,
              externalCatalog: 'refspec',
            },
          },
          // External unloaded peer with 64-hex key -> DROP
          {
            edgeId: 'edge:fr-cfr',
            direction: 'out',
            target: {
              dataset: 'rule-targets',
              key: [hashLower],
              external: true,
              externalCatalog: 'othercat',
            },
          },
          // Labeled local with disclosed label col + 64-hex PK -> KEEP
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: {
              dataset: 'regulatory-agenda-items',
              key: [hashLabeled],
              label: 'Clean Air Rule Target',
              external: false,
            },
          },
          // Unlabeled human-readable local PKs -> KEEP (fills slots freed by dropped hashes)
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['PA'], external: false },
          },
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['3046-AB23'], external: false },
          },
        ],
      }),
  })) as { related?: RelatedItem[] };
  assert.deepEqual(
    fullOut.related?.map((item) => item.title),
    ['Clean Air Rule Target', 'dockets: PA', 'dockets: 3046-AB23'],
  );

  // When label column is withheld on full snapshot, even a SHA-256 neighbor with target.label is dropped.
  const withheldOut = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [sgWithheldLabel],
    reach: async () =>
      Response.json({
        catalog: sgWithheldLabel.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-rin',
            direction: 'out',
            target: {
              dataset: 'regulatory-agenda-items',
              key: [hashLabeled],
              label: 'Withheld Title',
              external: false,
            },
          },
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['PA'], external: false },
          },
        ],
      }),
  })) as { related?: RelatedItem[] };
  assert.deepEqual(
    withheldOut.related?.map((item) => item.title),
    ['dockets: PA'],
  );

  // 2. RoutingSnapshot: drops unlabeled local & external 64-hex keys, keeps human-readable keys.
  const localRouting: RoutingSnapshot = {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    graphIndexUrl: 'https://graph.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        {
          id: 'urn:spicy-regs:dataset:federal-register',
          alias: 'federal-register',
          versionId: 'v-fr',
          keyColumns: ['document_number', 'publication_date'],
          disclosure: 'disclosed',
          disclosedColumns: ['document_number', 'publication_date', 'title'],
          withheldColumns: [],
        },
        {
          id: 'urn:spicy-regs:dataset:dockets',
          alias: 'dockets',
          versionId: 'v-dk',
          keyColumns: ['docket_id'],
          disclosure: 'disclosed',
          disclosedColumns: ['docket_id', 'title'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () =>
      assert.fail('disclosed RoutingSnapshot must not hydrate fullSnapshot'),
  };
  const routingOut = (await expandSearchRelated({ query: 'CMS-2442-F', page: 1 }, answer, {
    snapshots: [localRouting],
    reach: async () =>
      Response.json({
        catalog: localRouting.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: [hashLower], external: false },
          },
          {
            edgeId: 'edge:fr-docket',
            direction: 'out',
            target: { dataset: 'dockets', key: ['3046-AB23'], external: false },
          },
        ],
      }),
  })) as { related?: RelatedItem[] };
  assert.deepEqual(
    routingOut.related?.map((item) => item.title),
    ['dockets: 3046-AB23'],
  );
});

test('ddk-a88j: expandSearchRelated preserves distinct agenda_edition neighbors of the same RIN (collapseGroups=false)', async () => {
  const routing: RoutingSnapshot = {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    graphIndexUrl: 'https://graph.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: {
      id: 'urn:spicy-regs:catalog:public',
      datasets: [
        {
          id: 'urn:spicy-regs:dataset:dockets',
          alias: 'dockets',
          versionId: 'v-dk',
          keyColumns: ['docket_id'],
          disclosure: 'disclosed',
          disclosedColumns: ['docket_id', 'title'],
          withheldColumns: [],
        },
        {
          id: 'urn:spicy-regs:dataset:unified-agenda',
          alias: 'unified-agenda',
          versionId: 'v-ua',
          keyColumns: ['rin', 'agenda_edition'],
          disclosure: 'disclosed',
          disclosedColumns: ['rin', 'agenda_edition', 'title'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () => assert.fail('disclosed RoutingSnapshot must not hydrate'),
  };
  const answer = {
    results: [
      {
        title: 'Docket',
        locator: {
          catalogId: 'spicygov',
          dataset: 'dockets',
          primaryKey: { docket_id: 'CMS-2023-0070' },
        },
      },
    ],
  };
  const out = (await expandSearchRelated({ query: 'CMS-2023-0070', page: 1 }, answer, {
    snapshots: [routing],
    reach: async () =>
      Response.json({
        catalog: routing.catalog.id,
        neighbors: [
          {
            edgeId: 'edge:docket-ua',
            direction: 'out',
            target: { dataset: 'unified-agenda', key: ['0938-AU68', '202404'], external: false },
          },
          {
            edgeId: 'edge:docket-ua',
            direction: 'out',
            target: { dataset: 'unified-agenda', key: ['0938-AU68', '202410'], external: false },
          },
        ],
      }),
  })) as { related?: RelatedItem[] };
  assert.deepEqual(
    out.related?.map((item) => item.locator.primaryKey),
    [
      { rin: '0938-AU68', agenda_edition: '202404' },
      { rin: '0938-AU68', agenda_edition: '202410' },
    ],
  );
});
