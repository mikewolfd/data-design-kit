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
import {
  expandSearchRelated,
  isStructuredCodeQuery,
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

function spicygovSnapshot(opts: {
  audience?: 'public' | 'local';
  graphIndexUrl?: string | null;
  withholdDocketKey?: boolean;
  withholdLabelCol?: boolean;
  withholdJoinCol?: boolean;
  graphIndexHasExtMeta?: boolean;
} = {}): CatalogSnapshot {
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
    results: Array<{ title: string; locator: { dataset: string; primaryKey: Record<string, unknown> } }>;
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
        rank: { scoreScale: 'calibrated_v1', tier: 0, score: 0.68, effectiveScore: 0.68, plane: 'sparse', rawScore: 18, authorityWeight: 1 },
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
  // Documents the follow-up seam: `edge-cache.ts` does not yet inspect `relatedStatus`.
  assert.equal(isCacheablePayload(out), true);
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

  // 1. Non-public snapshot & RoutingSnapshot make 0 calls and never hydrate fullSnapshot().
  let calls = 0;
  const localSnap = spicygovSnapshot({ audience: 'local' });
  const routingSnap: RoutingSnapshot = {
    id: 'spicygov',
    title: 'SpicyGov',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/spicygov',
    identity: { catalogSha256: SHA_SG, lockSha256: '2'.repeat(64) },
    catalog: { id: 'urn:spicy-regs:catalog:public', datasets: [] },
    fullSnapshot: async () => assert.fail('must never hydrate RoutingSnapshot during hot search'),
  };
  assert.equal(shouldExpandRelated({ query: 'CMS-2442-F' }, baseAnswer, [localSnap]), false);
  assert.equal(shouldExpandRelated({ query: 'CMS-2442-F' }, baseAnswer, [routingSnap]), false);
  assert.equal(
    shouldExpandRelated(
      { query: 'CMS-2442-F', audienceScope: 'enclave_private' },
      baseAnswer,
      [spicygovSnapshot()],
    ),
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
    snapshots: [routingSnap],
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
  const vague = await engine.searchAll({ query: 'health', catalogIds: 'all' }, { snapshots: [sg, rs] });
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
        item.locator.dataset === 'dockets' &&
        item.locator.primaryKey.docket_id === 'CMS-2023-0070',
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
