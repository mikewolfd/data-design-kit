/**
 * Wave 3A tests: /suggest (GET/POST, edge cache, 403-before-400), typoMode/didYouMean/safe regex,
 * /api/passages (#page=N sanitization & filters), catalog_passages MCP tool,
 * facets minCellCount/dateIntervals/numericHistograms ({ $number } floats + disclosure),
 * and coverageCandor forwarding + edge-cache soundness.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { searchGraphWorker, type Bucket, type Env } from '../../search-server/serve';
import {
  isValidSafeRegex,
  isValidSuggestBody,
  sanitizeDidYouMean,
} from '../../src/lib/search-params';
import { POST as apiFacetsPost } from '../../src/pages/api/facets';
import { handleMcpRequest, MCP_SEARCH_TOOLS, type McpDeps } from '../../src/pages/api/mcp';
import { POST as apiPassagesPost } from '../../src/pages/api/passages';
import { GET as apiSearchGet, POST as apiSearchPost } from '../../src/pages/api/search';
import { GET as apiSuggestGet, POST as apiSuggestPost } from '../../src/pages/api/suggest';
import { setTestPlatformContainer } from '../../src/server/container';
import { isCacheablePayload } from '../../src/server/edge-cache';
import { PUBLIC_CORS_PATHS } from '../../src/server/http';
import { RowSearch } from '../../src/server/row-search';
import type { SearchEnginePort, SearchSnapshot } from '../../src/server/ports';
import { ASSEMBLY } from '../../src/server/shared';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function makeManifest(caps: string[]) {
  return {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog: 'urn:civic',
    catalogSha256: SHA_A,
    capabilities: caps,
    passages: { manifestKey: 'civic/passages/manifest.json' },
    planes: {
      search: [
        {
          dataset: 'bills',
          datasetId: 'urn:bills',
          versionId: 'v1',
          key: ['id'],
          title: 'title',
          text: ['body'],
          index: SHA_B,
          rows: 10,
          long: 0,
        },
      ],
    },
  };
}

function makeSnapshot(overrides: Partial<Record<string, unknown>> = {}): SearchSnapshot {
  return {
    id: 'civic',
    title: 'Civic',
    audience: 'public',
    rowSearchUrl: 'https://rows.example/civic',
    identity: { catalogSha256: SHA_A, lockSha256: SHA_B },
    catalog: {
      id: 'urn:civic',
      version: '1',
      project: { id: 'Civic', version: '1' },
      audience: 'public',
      datasets: [
        {
          id: 'urn:bills',
          alias: 'bills',
          title: 'Bills',
          role: 'primary',
          origin: 'official',
          withheldColumns: ['secret_col'],
        },
      ],
      identities: [{ dataset: 'bills', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
      versions: [{ dataset: 'bills', id: 'v1', retention: 'present' }],
      representations: [{ id: 'r1', version: 'v1', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
      extensions: {
        [ASSEMBLY]: {
          datasetDefinitions: {
            bills: {
              properties: [
                { name: 'id', logicalType: 'string' },
                { name: 'title', logicalType: 'string' },
                { name: 'body', logicalType: 'string' },
                { name: 'state', logicalType: 'string' },
                { name: 'filed_date', logicalType: 'string' },
                { name: 'amount', logicalType: 'number' },
                { name: 'secret_col', logicalType: 'string' },
              ],
            },
          },
          disclosedDefinitionPaths: {
            bills: [
              [{ field: 'id' }],
              [{ field: 'title' }],
              [{ field: 'body' }],
              [{ field: 'state' }],
              [{ field: 'filed_date' }],
              [{ field: 'amount' }],
            ],
          },
        },
      },
    },
    definitions: {
      bills: {
        properties: [
          { name: 'id', logicalType: 'string' },
          { name: 'title', logicalType: 'string' },
          { name: 'body', logicalType: 'string' },
          { name: 'state', logicalType: 'string' },
          { name: 'filed_date', logicalType: 'string' },
          { name: 'amount', logicalType: 'number' },
          { name: 'secret_col', logicalType: 'string' },
        ],
      },
    },
    report: { status: 'not_run' },
    capabilities: { read: false },
    ...overrides,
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

test('safe regex, suggest body, and didYouMean validators reject planted negative controls', () => {
  assert.equal(isValidSafeRegex('EPA-\\d{4}'), true);
  assert.equal(isValidSafeRegex('\\\\1'), true); // literal backslash followed by '1'
  assert.equal(isValidSafeRegex('(a)\\1'), false);
  assert.equal(isValidSafeRegex('(?<x>a)\\k<x>'), false);
  assert.equal(isValidSafeRegex('(?=foo)bar'), false);
  assert.equal(isValidSafeRegex('(?<=foo)bar'), false);
  assert.equal(isValidSafeRegex('(?!foo)bar'), false);
  assert.equal(isValidSafeRegex('(?<!foo)bar'), false);
  assert.equal(isValidSafeRegex('[unclosed'), false);
  assert.equal(isValidSafeRegex('a'.repeat(129)), false);
  assert.equal(isValidSafeRegex(''), false);

  assert.equal(isValidSuggestBody({ q: 'wat', limit: 10 }, { allowCatalogScope: false }), true);
  assert.equal(
    isValidSuggestBody({ q: 'wat', catalogId: 'civic' }, { allowCatalogScope: false }),
    false,
  );
  assert.equal(isValidSuggestBody({ q: '   ' }, { allowCatalogScope: true }), false);
  assert.equal(isValidSuggestBody({ q: 'a'.repeat(129) }, { allowCatalogScope: true }), false);
  assert.equal(isValidSuggestBody({ q: 'wat', limit: 33 }, { allowCatalogScope: true }), false);
  assert.equal(isValidSuggestBody({ q: 'wat', limit: 1.5 }, { allowCatalogScope: true }), false);
  assert.equal(
    isValidSuggestBody({ q: 'wat', collections: [] }, { allowCatalogScope: true }),
    false,
  );

  assert.deepEqual(
    sanitizeDidYouMean({
      suggestedQuery: 'clean water',
      replacements: [{ from: 'waer', to: 'water', editDistance: 1, df: 42 }],
    }),
    {
      suggestedQuery: 'clean water',
      replacements: [{ from: 'waer', to: 'water', editDistance: 1, df: 42 }],
    },
  );
  assert.equal(
    sanitizeDidYouMean({
      suggestedQuery: 'clean water',
      replacements: [{ from: 'waer', to: 'water', editDistance: 3, df: 42 }],
    }),
    undefined,
  );
  assert.equal(
    sanitizeDidYouMean({
      suggestedQuery: 'clean\x00water',
      replacements: [],
    }),
    undefined,
  );
});

test('Worker serve.ts handles GET and POST /suggest with 403-before-validation, 400 validation, and 501 fallback', async () => {
  let r2Reads = 0;
  const bucket: Bucket = {
    async get(key) {
      r2Reads += 1;
      if (key.endsWith('/current.json'))
        return { json: async () => makeManifest(['sparse', 'suggest']) };
      return null;
    },
  };
  const env: Env = { ROW_SEARCH_BUCKET: bucket };
  const worker = searchGraphWorker({
    capabilities: ['sparse', 'suggest'],
    suggest: async (_b, _m, req) => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:civic',
      suggestions: [{ term: `${req.q}er`, df: 12, termId: 7 }],
      prefixAvailable: true,
      vocabSorted: true,
      suggestSource: 'sorted_vocab',
    }),
  });

  // 403 fires before validation/400/R2 reads.
  assert.equal(
    (
      await worker.fetch(
        new Request('https://rows.example/civic/suggest?limit=bad', {
          headers: { 'x-audience-scope': 'enclave_private' },
        }),
        env,
        {},
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await worker.fetch(
        jsonPost('https://rows.example/civic/suggest', {
          q: '',
          audienceScope: 'enclave_private',
        }),
        env,
        {},
      )
    ).status,
    403,
  );
  assert.equal(r2Reads, 0);

  // Bad query / limit rejected 400.
  assert.equal(
    (await worker.fetch(new Request('https://rows.example/civic/suggest?q=wat&limit=99'), env, {}))
      .status,
    400,
  );
  assert.equal(
    (await worker.fetch(new Request('https://rows.example/civic/suggest?q=a&q=b'), env, {})).status,
    400,
  );

  // GET and POST happy paths.
  const getRes = await worker.fetch(
    new Request('https://rows.example/civic/suggest?q=wat&limit=5&dataset=bills'),
    env,
    {},
  );
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.suggestions[0].term, 'water');
  assert.equal(getJson.vocabSorted, true);

  const postRes = await worker.fetch(
    jsonPost('https://rows.example/civic/suggest', { q: 'pow', limit: 3, collections: 'all' }),
    env,
    {},
  );
  assert.equal(postRes.status, 200);
  assert.equal((await postRes.json()).suggestions[0].term, 'power');

  // Capabilities advertises suggest when engine exposes suggest.
  const capRes = await worker.fetch(
    new Request('https://rows.example/civic/capabilities'),
    env,
    {},
  );
  assert.ok((await capRes.json()).capabilities.includes('suggest'));

  // Engine without suggest returns 501.
  const noSuggest = searchGraphWorker({
    capabilities: ['sparse'],
    searchV2: async () => ({ rows: [] }),
  });
  assert.equal(
    (await noSuggest.fetch(new Request('https://rows.example/civic/suggest?q=wat'), env, {}))
      .status,
    501,
  );
});

test('/api/suggest caches eligible public responses, bypasses degraded responses, and enforces 403-before-400', async (t) => {
  const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
  process.env.DDK_VIEWER_AUDIENCE = 'public';
  t.after(() => {
    if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
  });
  const store = new Map<string, Response>();
  const prevCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(req: Request | string) {
          const key = typeof req === 'string' ? req : req.url;
          return store.get(key)?.clone();
        },
        async put(req: Request | string, res: Response) {
          const key = typeof req === 'string' ? req : req.url;
          store.set(key, res);
        },
      },
    },
  });
  t.after(() => {
    if (prevCaches) Object.defineProperty(globalThis, 'caches', prevCaches);
    else Reflect.deleteProperty(globalThis, 'caches');
  });

  const snap = makeSnapshot();
  let workerCalls = 0;
  let forceDegraded = false;
  const rs = new RowSearch(noopEngine, {
    fetch: async (url) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json({
          ...makeManifest(['sparse', 'suggest']),
          tables: { search: [] },
        });
      }
      workerCalls += 1;
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:civic',
        suggestions: [{ term: 'water', df: 5 }],
        prefixAvailable: true,
        vocabSorted: true,
        suggestSource: 'sorted_vocab',
        ...(forceDegraded ? { degraded: true } : {}),
      });
    },
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: rs,
  } as never);

  // 403 before 400.
  assert.equal(
    (
      await apiSuggestGet({
        url: new URL('https://site.example/api/suggest?limit=bad&audienceScope=enclave_private'),
        request: new Request(
          'https://site.example/api/suggest?limit=bad&audienceScope=enclave_private',
        ),
        locals: {},
      } as never)
    ).status,
    403,
  );
  assert.equal(
    (
      await apiSuggestPost({
        request: jsonPost('https://site.example/api/suggest', {
          q: '',
          audience_scope: 'enclave_private',
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );

  // MISS -> HIT on GET /api/suggest.
  const u = new URL('https://site.example/api/suggest?catalogId=civic&q=wat&limit=5');
  const first = await apiSuggestGet({ url: u, request: new Request(u), locals: {} } as never);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('X-DDK-Cache'), 'MISS');
  const second = await apiSuggestGet({ url: u, request: new Request(u), locals: {} } as never);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('X-DDK-Cache'), 'HIT');
  assert.equal(workerCalls, 1);

  // Degraded payload bypasses cache on POST /api/suggest.
  forceDegraded = true;
  const deg = await apiSuggestPost({
    request: jsonPost('https://site.example/api/suggest', { catalogId: 'civic', q: 'pow' }),
    locals: {},
  } as never);
  assert.equal(deg.status, 200);
  assert.equal(deg.headers.get('X-DDK-Cache'), 'BYPASS');
  assert.equal(workerCalls, 2);
});

test('/api/search forwards typoMode, safe regex (gated on regex cap), didYouMean, and coverageCandor', async () => {
  const snap = makeSnapshot();
  const seenPayloads: Record<string, unknown>[] = [];
  let advertiseRegex = true;
  const rs = new RowSearch(noopEngine, {
    fetch: async (url, init) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json({
          ...makeManifest(advertiseRegex ? ['sparse', 'regex'] : ['sparse']),
        });
      }
      seenPayloads.push(JSON.parse(String(init?.body)));
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:civic',
        tables: [],
        rows: [],
        more: false,
        unread: false,
        didYouMean: {
          suggestedQuery: 'clean water',
          replacements: [{ from: 'waer', to: 'water', editDistance: 1, df: 11 }],
        },
        blocked_excluded_count: 826000,
        rule23Firewall: { mode: 'official_only', excludedBundles: ['campaign_finance'] },
        coverageCandor: {
          blocked_excluded_count: 826000,
          notices: [
            {
              code: 'blocked_courts',
              label: 'Blocked opinions excluded',
              detail: '826,000 blocked court opinions excluded.',
              excludedCount: 826000,
            },
          ],
        },
      });
    },
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: rs,
  } as never);

  const okRes = await apiSearchPost({
    request: jsonPost('https://site.example/api/search', {
      catalogId: 'civic',
      query: 'waer',
      typoMode: 'suggest',
      regex: 'wa[a-z]+',
    }),
    locals: {},
  } as never);
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(seenPayloads[0]?.typoMode, 'suggest');
  assert.equal(seenPayloads[0]?.regex, 'wa[a-z]+');
  assert.equal(okJson.didYouMean.suggestedQuery, 'clean water');
  assert.equal(okJson.blocked_excluded_count, 826000);
  assert.equal(okJson.rule23Firewall.mode, 'official_only');
  assert.equal(okJson.coverageCandor.notices[0].code, 'blocked_courts');

  // Invalid regex rejected 400.
  const badRegex = await apiSearchGet({
    url: new URL('https://site.example/api/search?catalogId=civic&q=a&regex=(a)%5C1'),
    request: new Request('https://site.example/api/search?catalogId=civic&q=a&regex=(a)%5C1'),
    locals: {},
  } as never);
  assert.equal(badRegex.status, 400);

  // Missing regex capability returns 501.
  advertiseRegex = false;
  const rsNoRegex = new RowSearch(noopEngine, {
    fetch: async (url) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json(makeManifest(['sparse']));
      }
      return Response.json({
        catalog: 'urn:civic',
        tables: [],
        rows: [],
        more: false,
        unread: false,
      });
    },
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: rsNoRegex,
  } as never);
  const noRegexRes = await apiSearchPost({
    request: jsonPost('https://site.example/api/search', {
      catalogId: 'civic',
      query: 'water',
      regex: 'wat.*',
    }),
    locals: {},
  } as never);
  assert.equal(noRegexRes.status, 501);
});

test('/api/passages sanitizes #page=N anchors, strips unsafe URLs, enforces disclosed filters, and catalog_passages MCP tool guards 403/501/64KiB', async () => {
  assert.ok(MCP_SEARCH_TOOLS.some((tool) => tool.name === 'catalog_passages'));

  const snap = makeSnapshot();
  let seenFilters: unknown;
  const rs = new RowSearch(noopEngine, {
    fetch: async (url, init) => {
      if (String(url).endsWith('/capabilities?tables=1')) {
        return Response.json({
          ...makeManifest(['sparse', 'passages']),
          planes: { searchTables: ['bills'], passageTables: ['bills'] },
          tables: {
            search: [
              {
                dataset: 'bills',
                datasetId: 'urn:bills',
                versionId: 'v1',
                key: ['id'],
                title: 'title',
                text: ['body'],
                columns: ['id', 'title', 'body'],
                live: false,
              },
            ],
          },
        });
      }
      if (String(url).endsWith('/capabilities')) {
        return Response.json(makeManifest(['sparse', 'passages']));
      }
      seenFilters = JSON.parse(String(init?.body)).filters;
      return Response.json({
        catalog: 'urn:civic',
        dataset: 'bills',
        docs: [
          {
            docId: 1,
            score: 0.9,
            match_page: 7,
            page_count: 20,
            citations: {
              title: 'EPA Memo',
              sourceUrl: 'https://www.epa.gov/memo.pdf#page=3',
              pageNumber: 7,
            },
          },
          {
            docId: 2,
            score: 0.8,
            citations: {
              title: 'Bad XSS',
              sourceUrl: 'javascript:alert(1)',
              pageNumber: 2,
            },
          },
          {
            docId: 3,
            score: 0.7,
            citations: {
              title: 'Bad Data',
              sourceUrl: 'data:text/html,<h1>x</h1>',
              pageNumber: 4,
            },
          },
        ],
        passages: [],
        coverageCandor: {
          notices: [
            {
              code: 'sampled_hcris',
              label: 'Sampled HCRIS',
              detail: '2,325 rows sampled.',
            },
          ],
        },
      });
    },
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: rs,
  } as never);

  const okRes = await apiPassagesPost({
    request: jsonPost('https://site.example/api/passages', {
      catalogId: 'civic',
      dataset: 'bills',
      query: 'water',
      filters: { state: ['CA'] },
    }),
    locals: {},
  } as never);
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.deepEqual(seenFilters, { state: ['CA'] });
  assert.equal(okJson.docs[0].pageAnchorUrl, 'https://www.epa.gov/memo.pdf#page=7');
  assert.equal(okJson.docs[0].citations.pageAnchorUrl, 'https://www.epa.gov/memo.pdf#page=7');
  assert.equal(okJson.docs[0].pageCount, 20);
  assert.equal(okJson.docs[1].citations.sourceUrl, undefined);
  assert.equal(okJson.docs[1].pageAnchorUrl, undefined);
  assert.equal(okJson.docs[2].citations.sourceUrl, undefined);
  assert.equal(okJson.docs[2].pageAnchorUrl, undefined);
  assert.equal(okJson.coverageCandor.notices[0].code, 'sampled_hcris');

  // Withheld filter column fails closed 403.
  assert.equal(
    (
      await apiPassagesPost({
        request: jsonPost('https://site.example/api/passages', {
          catalogId: 'civic',
          dataset: 'bills',
          query: 'water',
          filters: { secret_col: ['x'] },
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );
  // Non-zero visibility_rank fails closed 403.
  assert.equal(
    (
      await apiPassagesPost({
        request: jsonPost('https://site.example/api/passages', {
          catalogId: 'civic',
          dataset: 'bills',
          query: 'water',
          filters: { visibility_rank: ['1'] },
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );

  // MCP catalog_passages: happy path, 501 when engine lacks passages, and 64 KiB cap.
  const baseDeps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [] }) as never,
      snapshot: async () => snap as never,
    },
    access: {
      read: async () => {
        throw new Error('unused');
      },
      query: async () => {
        throw new Error('unused');
      },
      sql: async () => {
        throw new Error('unused');
      },
    },
    rowSearch: rs,
    searchEngine: noopEngine,
  };
  const mcpOk = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'catalog_passages', arguments: { catalogId: 'civic', query: 'water' } },
    },
    baseDeps,
  )) as { result: { structuredContent: Record<string, unknown> } };
  assert.equal(
    (mcpOk.result.structuredContent.docs as Array<Record<string, unknown>>)[0]!.pageAnchorUrl,
    'https://www.epa.gov/memo.pdf#page=7',
  );

  // 501 when engine lacks passages.
  const mcp501 = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'catalog_passages', arguments: { catalogId: 'civic', query: 'water' } },
    },
    { ...baseDeps, rowSearch: noopEngine },
  )) as { result: { isError: boolean; structuredContent: { error: { status: number } } } };
  assert.equal(mcp501.result.isError, true);
  assert.equal(mcp501.result.structuredContent.error.status, 501);

  // 64 KiB cap truncates huge passages payload cleanly.
  const bigPassagesEngine: SearchEnginePort = {
    ...noopEngine,
    isConfigured: () => true,
    passages: async () => ({
      docs: Array.from({ length: 120 }, (_, i) => ({
        docId: i,
        score: 0.5,
        citations: { snippet: 'x'.repeat(1000) },
      })),
      passages: [],
      hasMore: true,
    }),
  };
  const mcpBig = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'catalog_passages', arguments: { catalogId: 'civic', query: 'water' } },
    },
    { ...baseDeps, rowSearch: bigPassagesEngine },
  )) as { result: { structuredContent: Record<string, unknown> } };
  assert.equal(mcpBig.result.structuredContent.truncated, true);
  assert.equal(typeof mcpBig.result.structuredContent.note, 'string');
  assert.ok(
    new TextEncoder().encode(JSON.stringify(mcpBig.result.structuredContent)).byteLength <= 65_536,
  );
});

test('/api/facets forwards minCellCount, dateIntervals, numericHistograms ({ $number }), strips undisclosed histograms, and edge-cache validates candor', async () => {
  const snap = makeSnapshot();
  let seenBody: Record<string, unknown> | undefined;
  const rs = new RowSearch(noopEngine, {
    fetch: async (url, init) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json(makeManifest(['sparse', 'facets']));
      }
      seenBody = JSON.parse(String(init?.body));
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:civic',
        dataset: 'bills',
        facets: { state: [{ value: 'CA', count: 15 }] },
        minCellCount: 11,
        suppressedCells: 3,
        dateHistograms: {
          filed_date: {
            field: 'filed_date',
            interval: 'year',
            missingCount: 0,
            buckets: [{ key: '2025', count: 15 }],
          },
          secret_col: {
            field: 'secret_col',
            interval: 'year',
            missingCount: 0,
            buckets: [{ key: '2025', count: 9 }],
          },
        },
        numericHistograms: {
          amount: {
            field: 'amount',
            missingCount: 0,
            buckets: [{ min: 0.5, max: 10.5, count: 15 }],
          },
          secret_col: {
            field: 'secret_col',
            missingCount: 0,
            buckets: [{ min: 0, max: 1, count: 9 }],
          },
        },
      });
    },
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: rs,
  } as never);

  const okRes = await apiFacetsPost({
    request: jsonPost('https://site.example/api/facets', {
      catalogId: 'civic',
      dataset: 'bills',
      minCellCount: 11,
      dateIntervals: { filed_date: 'year' },
      numericHistograms: { amount: { bins: 8, min: 0.5, max: 10.5 } },
    }),
    locals: {},
  } as never);
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(seenBody?.minCellCount, 11);
  assert.deepEqual(seenBody?.numericHistograms, { amount: { bins: 8, min: 0.5, max: 10.5 } });
  assert.equal(okJson.minCellCount, 11);
  assert.equal(okJson.suppressedCells, 3);
  assert.ok(okJson.dateHistograms.filed_date);
  assert.equal(okJson.dateHistograms.secret_col, undefined);
  assert.ok(okJson.numericHistograms.amount);
  assert.equal(okJson.numericHistograms.secret_col, undefined);

  // Planted negative controls -> 400 / 403.
  for (const bad of [
    { minCellCount: 0 },
    { minCellCount: 10_001 },
    { minCellCount: 11.5 },
    { dateIntervals: { a: 'year', b: 'year', c: 'year', d: 'year', e: 'year' } },
    { numericHistograms: { amount: { bins: 65 } } },
    { numericHistograms: { amount: { min: 10, max: 5 } } },
  ]) {
    assert.equal(
      (
        await apiFacetsPost({
          request: jsonPost('https://site.example/api/facets', {
            catalogId: 'civic',
            dataset: 'bills',
            ...bad,
          }),
          locals: {},
        } as never)
      ).status,
      400,
    );
  }
  assert.equal(
    (
      await apiFacetsPost({
        request: jsonPost('https://site.example/api/facets', {
          catalogId: 'civic',
          dataset: 'bills',
          dateIntervals: { secret_col: 'year' },
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );
  assert.equal(
    (
      await apiFacetsPost({
        request: jsonPost('https://site.example/api/facets', {
          catalogId: 'civic',
          dataset: 'bills',
          numericHistograms: { secret_col: { bins: 4 } },
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );

  // Edge cacheability accepts valid candor & rejects malformed / non-public candor.
  assert.equal(
    isCacheablePayload({
      results: [],
      blocked_excluded_count: 10,
      rule23Firewall: { mode: 'official_only', excludedBundles: ['campaign_finance'] },
      coverageCandor: {
        blocked_excluded_count: 10,
        notices: [{ code: 'k11_suppressed', label: 'k>=11', detail: '3 cells suppressed.' }],
      },
    }),
    true,
  );
  assert.equal(isCacheablePayload({ results: [], blocked_excluded_count: -1 }), false);
  assert.equal(isCacheablePayload({ results: [], rule23Firewall: { mode: 'bogus' } }), false);
  assert.equal(
    isCacheablePayload({
      results: [],
      coverageCandor: { notices: [{ code: 'unknown', label: 'x', detail: 'y' }] },
    }),
    false,
  );
});

test('cold-review fixes P0-1, P0-2, P0-3, P1-5, P2-8, P2-9, P2-10, P2-11', async (t) => {
  // P2-11: /api/suggest is exposed for public CORS preflights.
  assert.equal(PUBLIC_CORS_PATHS.has('/api/suggest'), true);

  // P0-1: searchMode='regex' works on GET & POST /api/search when supported, 501 when unsupported, 400 without regex or invalid.
  const snap = makeSnapshot();
  const seenSearchBodies: Record<string, unknown>[] = [];
  let supportsRegex = true;
  const searchRs = new RowSearch(noopEngine, {
    fetch: async (url, init) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json(makeManifest(supportsRegex ? ['sparse', 'regex'] : ['sparse']));
      }
      seenSearchBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:civic',
        tables: [],
        rows: [],
        more: false,
        unread: false,
      });
    },
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: searchRs,
  } as never);

  const regexGet = await apiSearchGet({
    url: new URL(
      'https://site.example/api/search?catalogId=civic&q=epa&searchMode=regex&regex=EPA-%5Cd%2B',
    ),
    request: new Request(
      'https://site.example/api/search?catalogId=civic&q=epa&searchMode=regex&regex=EPA-%5Cd%2B',
    ),
    locals: {},
  } as never);
  assert.equal(regexGet.status, 200);
  assert.equal(seenSearchBodies[0]?.mode, 'sparse');
  assert.equal(seenSearchBodies[0]?.searchMode, 'regex');
  assert.equal(seenSearchBodies[0]?.regex, 'EPA-\\d+');

  const regexPost = await apiSearchPost({
    request: jsonPost('https://site.example/api/search', {
      catalogId: 'civic',
      query: 'epa',
      searchMode: 'regex',
      regex: 'EPA-[0-9]+',
    }),
    locals: {},
  } as never);
  assert.equal(regexPost.status, 200);
  assert.equal(seenSearchBodies[1]?.mode, 'sparse');
  assert.equal(seenSearchBodies[1]?.searchMode, 'regex');

  // Missing regex with searchMode='regex' -> 400.
  assert.equal(
    (
      await apiSearchPost({
        request: jsonPost('https://site.example/api/search', {
          catalogId: 'civic',
          query: 'epa',
          searchMode: 'regex',
        }),
        locals: {},
      } as never)
    ).status,
    400,
  );
  // Unsupported regex capability -> 501.
  supportsRegex = false;
  const searchNoRegex = new RowSearch(noopEngine, {
    fetch: async (url) =>
      String(url).endsWith('/capabilities')
        ? Response.json(makeManifest(['sparse']))
        : Response.json({ catalog: 'urn:civic', tables: [], rows: [], more: false, unread: false }),
  });
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snap, searchSnapshot: async () => snap },
    searchEngine: noopEngine,
    rowSearch: searchNoRegex,
  } as never);
  assert.equal(
    (
      await apiSearchGet({
        url: new URL(
          'https://site.example/api/search?catalogId=civic&q=epa&searchMode=regex&regex=EPA-%5Cd%2B',
        ),
        request: new Request(
          'https://site.example/api/search?catalogId=civic&q=epa&searchMode=regex&regex=EPA-%5Cd%2B',
        ),
        locals: {},
      } as never)
    ).status,
    501,
  );

  // P0-1 on direct serve.ts: searchMode='regex' without regex -> 400; legacy search-only engine -> 501.
  const workerBucket: Bucket = {
    async get(key) {
      if (key.endsWith('/current.json'))
        return { json: async () => makeManifest(['sparse', 'regex']) };
      return null;
    },
  };
  const legacyOnlyWorker = searchGraphWorker(async () => []);
  assert.equal(
    (
      await legacyOnlyWorker.fetch(
        jsonPost('https://rows.example/civic/search', {
          query: 'epa',
          searchMode: 'regex',
          regex: 'epa.*',
        }),
        { ROW_SEARCH_BUCKET: workerBucket },
        {},
      )
    ).status,
    501,
  );
  assert.equal(
    (
      await legacyOnlyWorker.fetch(
        jsonPost('https://rows.example/civic/search', { query: 'epa', searchMode: 'regex' }),
        { ROW_SEARCH_BUCKET: workerBucket },
        {},
      )
    ).status,
    400,
  );

  // P0-2 + P2-10: GET /api/suggest?q=med&limit=8&catalogIds=all merges df deterministically, caches cleanly, and strips extra fields in collections.
  const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
  process.env.DDK_VIEWER_AUDIENCE = 'public';
  const cacheStore = new Map<string, Response>();
  const prevCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(req: Request | string) {
          return cacheStore.get(typeof req === 'string' ? req : req.url)?.clone();
        },
        async put(req: Request | string, res: Response) {
          cacheStore.set(typeof req === 'string' ? req : req.url, res);
        },
      },
    },
  });
  t.after(() => {
    if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
    if (prevCaches) Object.defineProperty(globalThis, 'caches', prevCaches);
    else Reflect.deleteProperty(globalThis, 'caches');
  });

  const snapA = makeSnapshot({ id: 'alpha', rowSearchUrl: 'https://rows.example/alpha' });
  const snapB = makeSnapshot({ id: 'beta', rowSearchUrl: 'https://rows.example/beta' });
  let multiSuggestCalls = 0;
  const multiRs = new RowSearch(noopEngine, {
    fetch: async (url) => {
      const s = String(url);
      if (s.endsWith('/capabilities')) {
        return Response.json(makeManifest(['sparse', 'suggest']));
      }
      multiSuggestCalls += 1;
      const isAlpha = s.includes('/alpha/');
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: isAlpha ? 'alpha' : 'beta',
        suggestions: isAlpha
          ? [
              { term: 'medicare', df: 10, termId: 3 },
              { term: 'mediation', df: 4 },
            ]
          : [
              { term: 'Medicare', df: 25, termId: 9 },
              { term: 'medicaid', df: 18 },
            ],
        prefixAvailable: true,
        vocabSorted: true,
        suggestSource: 'sorted_vocab',
        collections: {
          bills: {
            prefixAvailable: true,
            vocabSorted: true,
            suggestSource: 'sorted_vocab',
            secretLeak: 'must-strip',
          },
        },
      });
    },
  });
  setTestPlatformContainer({
    catalogService: {
      list: async () => ({
        catalogs: [
          { id: 'alpha', audience: 'public', capabilities: { search: true } },
          { id: 'beta', audience: 'public', capabilities: { search: true } },
        ],
        unavailable: [],
      }),
      snapshot: async (id: string) => (id === 'alpha' ? snapA : snapB),
      searchSnapshot: async (id: string) => (id === 'alpha' ? snapA : snapB),
    },
    searchEngine: noopEngine,
    rowSearch: multiRs,
  } as never);

  const suggestAllUrl = new URL('https://site.example/api/suggest?q=med&limit=8&catalogIds=all');
  const s1 = await apiSuggestGet({
    url: suggestAllUrl,
    request: new Request(suggestAllUrl),
    locals: {},
  } as never);
  assert.equal(s1.status, 200);
  assert.equal(s1.headers.get('X-DDK-Cache'), 'MISS');
  const s1Json = await s1.json();
  assert.equal(s1Json.catalog, 'all');
  assert.deepEqual(s1Json.suggestions, [
    { term: 'Medicare', df: 35 },
    { term: 'medicaid', df: 18 },
    { term: 'mediation', df: 4 },
  ]);
  assert.deepEqual(s1Json.collections, {
    alpha: { prefixAvailable: true, vocabSorted: true, suggestSource: 'sorted_vocab' },
    beta: { prefixAvailable: true, vocabSorted: true, suggestSource: 'sorted_vocab' },
  });
  const s2 = await apiSuggestGet({
    url: suggestAllUrl,
    request: new Request(suggestAllUrl),
    locals: {},
  } as never);
  assert.equal(s2.status, 200);
  assert.equal(s2.headers.get('X-DDK-Cache'), 'HIT');
  assert.equal(multiSuggestCalls, 2);

  // P2-10 single-catalog collections projection strips arbitrary raw properties.
  const singleSuggest = await apiSuggestPost({
    request: jsonPost('https://site.example/api/suggest', { catalogId: 'alpha', q: 'med' }),
    locals: {},
  } as never);
  assert.equal(singleSuggest.status, 200);
  const singleJson = await singleSuggest.json();
  assert.deepEqual(singleJson.collections, {
    bills: { prefixAvailable: true, vocabSorted: true, suggestSource: 'sorted_vocab' },
  });

  // P0-3: 403-before-400/413 for non-'0' visibility_rank across /api/suggest, /api/passages, and MCP.
  assert.equal(
    (
      await apiSuggestGet({
        url: new URL('https://site.example/api/suggest?catalogId=civic&q=epa&visibility_rank=1'),
        request: new Request(
          'https://site.example/api/suggest?catalogId=civic&q=epa&visibility_rank=1',
        ),
        locals: {},
      } as never)
    ).status,
    403,
  );
  assert.equal(
    (
      await apiSuggestPost({
        request: jsonPost('https://site.example/api/suggest', {
          catalogId: 'civic',
          q: 'x'.repeat(35_000),
          visibility_rank: 1,
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );
  assert.equal(
    (
      await apiPassagesPost({
        request: jsonPost('https://site.example/api/passages', {
          catalogId: 'civic',
          query: 'x'.repeat(35_000),
          filters: { visibility_rank: ['1'] },
        }),
        locals: {},
      } as never)
    ).status,
    403,
  );

  // Direct RowSearch.suggest port guard refuses non-'0' visibility_rank with 403 before validation or Worker calls.
  await assert.rejects(
    () => multiRs.suggest({ q: '', visibility_rank: ['1'] } as never, { snapshot: snapA }),
    (err: { status?: number; code?: string }) =>
      err?.status === 403 && err?.code === 'disclosure_refused',
  );

  // MCP catalog_passages / catalog_facets / catalog_search 403 before 413/400.
  const mcpDeps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [] }) as never,
      snapshot: async () => {
        throw new Error('snapshot must not be called on 403');
      },
    },
    access: {
      read: async () => {
        throw new Error('unused');
      },
      query: async () => {
        throw new Error('unused');
      },
      sql: async () => {
        throw new Error('unused');
      },
    },
    rowSearch: multiRs,
    searchEngine: noopEngine,
  };
  for (const [name, args] of [
    [
      'catalog_passages',
      { catalogId: 'civic', query: 'x'.repeat(35_000), filters: { visibility_rank: ['1'] } },
    ],
    ['catalog_facets', { catalogId: 'civic', filters: { visibility_rank: ['1'] } }],
    ['catalog_search', { catalogId: 'civic', query: 'epa', filters: { visibility_rank: ['1'] } }],
  ] as const) {
    const res = (await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      mcpDeps,
    )) as {
      result: { isError: boolean; structuredContent: { error: { status: number; code: string } } };
    };
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.error.status, 403);
    assert.equal(res.result.structuredContent.error.code, 'disclosure_refused');
  }

  // P1-5: passages auto-injects visibility_rank=['0'] on guarded catalogs for both serve.ts and catalog-wide RowSearch.passages.
  const guardedManifest = {
    ...makeManifest(['sparse', 'passages']),
    planes: {
      search: [
        {
          dataset: 'bills',
          datasetId: 'urn:bills',
          versionId: 'v1',
          key: ['id'],
          title: 'title',
          text: ['body'],
          suggestFilters: { visibility_rank: ['0'] },
          index: SHA_B,
          rows: 1,
          long: 0,
        },
      ],
    },
  };
  let seenWorkerPassageFilters: unknown;
  const guardedWorker = searchGraphWorker({
    capabilities: ['sparse', 'passages'],
    searchPassages: async (_b, _m, req) => {
      seenWorkerPassageFilters = req.filters;
      return { docs: [{ docId: 1, visibility_rank: 0 }] };
    },
  });
  const wpRes = await guardedWorker.fetch(
    jsonPost('https://rows.example/civic/passages/search', { query: 'water' }),
    {
      ROW_SEARCH_BUCKET: {
        async get(key: string) {
          if (key.endsWith('/current.json')) return { json: async () => guardedManifest };
          return null;
        },
      },
    },
    {},
  );
  assert.equal(wpRes.status, 200);
  assert.deepEqual(seenWorkerPassageFilters, { visibility_rank: ['0'] });

  const guardedSnap = makeSnapshot({
    rowSearchTables: guardedManifest.planes.search,
  });
  let seenRsPassageFilters: unknown;
  const guardedRs = new RowSearch(noopEngine, {
    fetch: async (url, init) => {
      if (String(url).endsWith('/capabilities?tables=1')) {
        return Response.json({
          ...guardedManifest,
          planes: { searchTables: ['bills'], passageTables: ['bills'] },
          tables: {
            search: [
              {
                ...guardedManifest.planes.search[0],
                columns: ['id', 'title', 'body'],
                live: false,
              },
            ],
          },
        });
      }
      if (String(url).endsWith('/capabilities')) return Response.json(guardedManifest);
      seenRsPassageFilters = JSON.parse(String(init?.body)).filters;
      return Response.json({ catalog: 'urn:civic', docs: [], passages: [] });
    },
  });
  await guardedRs.passages({ query: 'water' }, { snapshot: guardedSnap });
  assert.deepEqual(seenRsPassageFilters, { visibility_rank: ['0'] });

  // P2-8: numericHistogram min === max is allowed (min <= max), min > max is still rejected.
  const eqMinMax = await apiFacetsPost({
    request: jsonPost('https://site.example/api/facets', {
      catalogId: 'civic',
      dataset: 'bills',
      numericHistograms: { amount: { bins: 4, min: 5, max: 5 } },
    }),
    locals: {},
  } as never);
  assert.notEqual(eqMinMax.status, 400);

  // P2-9: capPassageMcpOutput guarantees <= 65_536 bytes even when telemetry/coldFusion/sparse alone exceed 64 KiB.
  const bloatedEngine: SearchEnginePort = {
    ...noopEngine,
    isConfigured: () => true,
    passages: async () => ({
      catalog: 'urn:civic',
      dataset: 'bills',
      docs: [],
      passages: [],
      telemetry: { dump: 't'.repeat(80_000) },
      coldFusion: { dump: 'c'.repeat(80_000) },
      sparse: { dump: 's'.repeat(80_000) },
    }),
  };
  const mcpBloated = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'catalog_passages', arguments: { catalogId: 'civic', query: 'water' } },
    },
    {
      ...mcpDeps,
      store: { list: async () => ({ catalogs: [] }) as never, snapshot: async () => snap as never },
      rowSearch: bloatedEngine,
    },
  )) as { result: { structuredContent: Record<string, unknown> } };
  assert.equal(mcpBloated.result.structuredContent.truncated, true);
  assert.equal(mcpBloated.result.structuredContent.truncated_reason, 'response_budget');
  assert.ok(
    new TextEncoder().encode(JSON.stringify(mcpBloated.result.structuredContent)).byteLength <=
      65_536,
  );
  assert.equal(mcpBloated.result.structuredContent.telemetry, undefined);
  assert.equal(mcpBloated.result.structuredContent.coldFusion, undefined);
  assert.equal(mcpBloated.result.structuredContent.sparse, undefined);
});

test('/api/suggest falls back gracefully to HTTP 200 catalog metadata prefix suggestions when upstream lacks suggest (501), without leaking withheld columns', async (t) => {
  const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
  process.env.DDK_VIEWER_AUDIENCE = 'public';
  t.after(() => {
    if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
    setTestPlatformContainer(undefined);
  });

  const makeCatalogSnap = (id: string, catalogId: string, alias: string, col: string) =>
    ({
      id,
      title: id,
      audience: 'public' as const,
      rowSearchUrl: `https://rows.example/${id}`,
      identity: { catalogSha256: SHA_A, lockSha256: SHA_B },
      catalog: {
        id: catalogId,
        datasets: [
          {
            id: `urn:${alias}`,
            alias,
            versionId: 'v1',
            keyColumns: ['id'],
            disclosure: 'partial' as const,
            disclosedColumns: ['id', col],
            withheldColumns: ['medical_secret_ssn'],
          },
        ],
      },
      fullSnapshot: async () => {
        throw new Error('unexpected fullSnapshot');
      },
    }) as unknown as SearchSnapshot;

  const snapA = makeCatalogSnap('alpha', 'urn:alpha', 'medicare-part-d', 'medication_name');
  const snapB = makeCatalogSnap('beta', 'urn:beta', 'medicaid-spending', 'medicare_code');

  // Upstream worker advertises only sparse (no 'suggest' capability) -> RowSearch.suggest throws 501.
  const noSuggestWorker = new RowSearch(noopEngine, {
    fetch: async (url) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json(makeManifest(['sparse']));
      }
      return new Response('not implemented', { status: 501 });
    },
  });

  setTestPlatformContainer({
    catalogService: {
      list: async () => ({
        catalogs: [
          { id: 'alpha', title: 'Alpha', audience: 'public' },
          { id: 'beta', title: 'Beta', audience: 'public' },
        ],
      }),
      snapshot: async (id: string) => (id === 'alpha' ? snapA : snapB),
      searchSnapshot: async (id: string) => (id === 'alpha' ? snapA : snapB),
    },
    searchEngine: noopEngine,
    rowSearch: noSuggestWorker,
  } as never);

  // Cross-catalog GET /api/suggest?q=Med&limit=8&catalogIds=all returns HTTP 200 (never 501).
  const crossUrl = new URL('https://site.example/api/suggest?q=Med&limit=8&catalogIds=all');
  const crossRes = await apiSuggestGet({
    url: crossUrl,
    request: new Request(crossUrl),
    locals: {},
  } as never);
  assert.equal(crossRes.status, 200);
  assert.equal(crossRes.headers.get('X-DDK-Cache'), 'BYPASS');
  const crossJson = (await crossRes.json()) as {
    catalog: string;
    degraded: boolean;
    fallback: string;
    suggestSource: string;
    suggestions: Array<{ term: string; df: number }>;
    collections: Record<string, { suggestSource: string }>;
  };
  assert.equal(crossJson.catalog, 'all');
  assert.equal(crossJson.degraded, true);
  assert.equal(crossJson.fallback, 'catalog_metadata');
  assert.equal(crossJson.suggestSource, 'unavailable');
  assert.ok(crossJson.suggestions.some((s) => s.term === 'medicare' && s.df === 2));
  assert.ok(crossJson.suggestions.some((s) => s.term === 'medicaid' && s.df === 1));
  assert.ok(crossJson.suggestions.some((s) => s.term === 'medication' && s.df === 1));
  // Planted negative control: withheld column tokens must NEVER appear in fallback suggestions.
  assert.ok(!crossJson.suggestions.some((s) => s.term.includes('medical')));
  assert.equal(crossJson.collections.alpha?.suggestSource, 'unavailable');
  assert.equal(crossJson.collections.beta?.suggestSource, 'unavailable');

  // Single-catalog GET /api/suggest also falls back to HTTP 200 cleanly when engine.suggest is absent.
  setTestPlatformContainer({
    catalogService: {
      snapshot: async () => snapA,
      searchSnapshot: async () => snapA,
    },
    searchEngine: noopEngine,
    rowSearch: undefined,
  } as never);
  const singleUrl = new URL('https://site.example/api/suggest?catalogId=alpha&q=med&limit=5');
  const singleRes = await apiSuggestGet({
    url: singleUrl,
    request: new Request(singleUrl),
    locals: {},
  } as never);
  assert.equal(singleRes.status, 200);
  const singleJson = (await singleRes.json()) as {
    catalog: string;
    fallback: string;
    suggestions: Array<{ term: string; df: number }>;
  };
  assert.equal(singleJson.catalog, 'urn:alpha');
  assert.equal(singleJson.fallback, 'catalog_metadata');
  assert.ok(singleJson.suggestions.some((s) => s.term === 'medicare'));
  assert.ok(!singleJson.suggestions.some((s) => s.term.includes('medical')));

  // Security guard: visibility_rank=1 still fails closed with 403 even without suggest capability.
  const refusedUrl = new URL(
    'https://site.example/api/suggest?catalogId=alpha&q=med&visibility_rank=1',
  );
  const refusedRes = await apiSuggestGet({
    url: refusedUrl,
    request: new Request(refusedUrl),
    locals: {},
  } as never);
  assert.equal(refusedRes.status, 403);
});
