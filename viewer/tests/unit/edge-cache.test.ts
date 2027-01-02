import assert from 'node:assert/strict';
import test from 'node:test';
import { POST as graphPost } from '../../src/pages/api/graph';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import {
  buildEdgeCacheKey,
  canonicalJson,
  isCacheablePayload,
  isEdgeCacheRequestEligible,
  matchEdgeCache,
  pinsFromSnapshots,
  resolveEdgeCacheOrigin,
  timingHeaders,
  type EdgeCacheLike,
} from '../../src/server/edge-cache';
import { PUBLIC_CORS_HEADERS } from '../../src/server/http';
import type { CatalogSnapshot } from '../../src/domain/types';
import type { CatalogServicePort, GraphQueryPort, SearchEnginePort } from '../../src/server/ports';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const LOCK_A = '1'.repeat(64);
const LOCK_B = '2'.repeat(64);

function makeSnapshot(
  id: string,
  catalogSha256 = SHA_A,
  audience: 'public' | 'local' = 'public',
  lockSha256 = LOCK_A,
): CatalogSnapshot {
  return {
    id,
    title: id.toUpperCase(),
    description: 'desc',
    mode: 'application',
    audience,
    identity: { catalogSha256, reportSha256: '3'.repeat(64), lockSha256 },
    capabilities: {
      read: true,
      structuredRead: true,
      query: false,
      inBrowser: true,
      search: true,
      graph: true,
    },
    catalog: {
      id: `urn:${id}`,
      version: '1',
      project: { id, version: '1' },
      audience,
      datasets: [{ id: `urn:${id}:items`, alias: 'items' }],
      identities: [],
      versions: [{ id: 'v1', dataset: 'items', retention: 'present' }],
      representations: [{ id: 'r1', version: 'v1', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
    },
    lock: { lockVersion: 1 } as never,
    report: { status: 'unknown' } as never,
    definitions: {},
  } as unknown as CatalogSnapshot;
}

function installFakeCache(t: test.TestContext) {
  const entries = new Map<string, Response>();
  const matchKeys: string[] = [];
  const putKeys: string[] = [];
  const matchMethods: string[] = [];
  const putMethods: string[] = [];
  const cache: EdgeCacheLike = {
    async match(req) {
      const url = typeof req === 'string' ? req : req.url;
      matchKeys.push(url);
      matchMethods.push(typeof req === 'string' ? 'GET' : req.method);
      return entries.get(url)?.clone();
    },
    async put(req, res) {
      const url = typeof req === 'string' ? req : req.url;
      putKeys.push(url);
      putMethods.push(typeof req === 'string' ? 'GET' : req.method);
      entries.set(url, res.clone());
    },
  };
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, 'caches', prev);
    else Reflect.deleteProperty(globalThis, 'caches');
    setTestPlatformContainer(undefined);
  });
  return { entries, matchKeys, putKeys, matchMethods, putMethods };
}

function withPublicEnv(t: test.TestContext) {
  const prev = process.env.DDK_VIEWER_AUDIENCE;
  process.env.DDK_VIEWER_AUDIENCE = 'public';
  t.after(() => {
    if (prev === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prev;
  });
}

function setupContainer(options: {
  snapshots: Record<string, CatalogSnapshot>;
  searchResult?: () => Record<string, unknown>;
  searchAllResult?: () => Record<string, unknown>;
  neighborsResult?: () => Record<string, unknown>;
  pathsResult?: () => Record<string, unknown>;
  analyticsResult?: () => Record<string, unknown>;
}) {
  let searchCalls = 0;
  let searchAllCalls = 0;
  let graphCalls = 0;
  const catalogService: CatalogServicePort = {
    async list() {
      return {
        catalogs: Object.values(options.snapshots).map((snap) => ({
          id: snap.id,
          audience: snap.audience,
          capabilities: { search: true },
        })),
        unavailable: [],
      };
    },
    async snapshot(id) {
      const snap = options.snapshots[id];
      if (!snap) throw new Error(`missing ${id}`);
      return snap;
    },
    async companion() {
      return new Uint8Array();
    },
    async read() {
      return {};
    },
    async query() {
      return {};
    },
    async sql() {
      return {};
    },
    async evidence() {
      return {};
    },
    async impact() {
      return {};
    },
  };
  const searchEngine: SearchEnginePort = {
    isConfigured: () => true,
    async catalogs() {
      return { catalogs: [] };
    },
    async search() {
      searchCalls++;
      return options.searchResult
        ? options.searchResult()
        : { results: [{ title: 'Ship' }], hasMore: false };
    },
    async searchAll() {
      searchAllCalls++;
      return options.searchAllResult
        ? options.searchAllResult()
        : { results: [{ title: 'All Ship' }], hasMore: false };
    },
    async facets() {
      return {};
    },
    async record() {
      return { id: 'rec-1' };
    },
  };
  const graphQuery: GraphQueryPort = {
    isConfigured: () => true,
    async neighbors() {
      graphCalls++;
      return options.neighborsResult ? options.neighborsResult() : { neighbors: [{ id: 'n1' }] };
    },
    async paths() {
      graphCalls++;
      return options.pathsResult ? options.pathsResult() : { paths: [[{ id: 'p1' }]] };
    },
    async analytics() {
      graphCalls++;
      return options.analyticsResult ? options.analyticsResult() : { nodes: [] };
    },
  };
  const container = createPlatformContainer({
    provider: 'node-local',
    catalogService,
    searchEngine,
    rowSearch: searchEngine,
    graphQuery,
  });
  setTestPlatformContainer(container);
  return {
    get searchCalls() {
      return searchCalls;
    },
    get searchAllCalls() {
      return searchAllCalls;
    },
    get graphCalls() {
      return graphCalls;
    },
  };
}

test('PUBLIC_CORS_HEADERS exposes Server-Timing and X-DDK-Cache with Timing-Allow-Origin', () => {
  assert.equal(PUBLIC_CORS_HEADERS['Access-Control-Expose-Headers'], 'Server-Timing, X-DDK-Cache');
  assert.equal(PUBLIC_CORS_HEADERS['Timing-Allow-Origin'], '*');
  const hdrs = timingHeaders({ cache: 'hit', snapMs: 2.4, upstreamMs: 0, totalMs: 3.1 });
  assert.equal(hdrs['X-DDK-Cache'], 'HIT');
  assert.equal(hdrs['Server-Timing'], 'cache;desc=hit, snap;dur=2, upstream;dur=0, total;dur=3');
});

test('canonical cache keys ignore object/pin order and rotate on pin changes', async () => {
  assert.equal(
    canonicalJson({ b: 2, a: { d: 4, c: 3, u: undefined } }),
    '{"a":{"c":3,"d":4},"b":2}',
  );
  const k1 = await buildEdgeCacheKey({
    endpoint: '/api/search',
    pins: [
      { id: 'beta', catalogSha256: SHA_B, lockSha256: LOCK_B },
      { id: 'alpha', catalogSha256: SHA_A, lockSha256: LOCK_A },
    ],
    params: { q: 'harbor', page: 1 },
  });
  const k2 = await buildEdgeCacheKey({
    endpoint: '/api/search',
    pins: [
      { id: 'alpha', catalogSha256: SHA_A, lockSha256: LOCK_A },
      { id: 'beta', catalogSha256: SHA_B, lockSha256: LOCK_B },
    ],
    params: { page: 1, q: 'harbor' },
  });
  const kRotatedCatalog = await buildEdgeCacheKey({
    endpoint: '/api/search',
    pins: [
      { id: 'alpha', catalogSha256: 'c'.repeat(64), lockSha256: LOCK_A },
      { id: 'beta', catalogSha256: SHA_B, lockSha256: LOCK_B },
    ],
    params: { page: 1, q: 'harbor' },
  });
  const kRotatedLock = await buildEdgeCacheKey({
    endpoint: '/api/search',
    pins: [
      { id: 'alpha', catalogSha256: SHA_A, lockSha256: '9'.repeat(64) },
      { id: 'beta', catalogSha256: SHA_B, lockSha256: LOCK_B },
    ],
    params: { page: 1, q: 'harbor' },
  });
  assert.equal(k1, k2);
  assert.match(k1, /^https:\/\/ddk\.example\/_ddk-api-cache\/v1\/api\/search\/[a-f0-9]{64}$/);
  assert.notEqual(k1, kRotatedCatalog);
  assert.notEqual(k1, kRotatedLock);

  const customOriginKey = await buildEdgeCacheKey({
    origin: 'https://custom.example.org',
    endpoint: '/api/search',
    pins: [{ id: 'alpha', catalogSha256: SHA_A, lockSha256: LOCK_A }],
    params: { q: 'harbor' },
  });
  assert.match(
    customOriginKey,
    /^https:\/\/custom\.example\.org\/_ddk-api-cache\/v1\/api\/search\/[a-f0-9]{64}$/,
  );

  const prevSite = process.env.DDK_SITE_URL;
  process.env.DDK_SITE_URL = 'https://zone.example.org';
  try {
    assert.equal(
      await resolveEdgeCacheOrigin(new Request('https://worker.internal/api/search')),
      'https://zone.example.org',
    );
    assert.equal(
      await resolveEdgeCacheOrigin(new Request('http://127.0.0.1:4321/api/search')),
      'https://zone.example.org',
    );
    assert.equal(
      await resolveEdgeCacheOrigin(new Request('https://ddk.spicygov.ai/api/search')),
      'https://ddk.spicygov.ai',
    );
  } finally {
    if (prevSite === undefined) delete process.env.DDK_SITE_URL;
    else process.env.DDK_SITE_URL = prevSite;
  }
});

test('matchEdgeCache cancels rejected response bodies cleanly', async () => {
  const cases: ResponseInit[] = [
    {
      status: 206,
      headers: { 'content-type': 'application/json', 'content-range': 'bytes 0-1/2' },
    },
    { status: 200, headers: { 'content-type': 'text/plain' } },
    { status: 500, headers: { 'content-type': 'application/json' } },
  ];
  for (const bad of cases) {
    let cancelled = false;
    const response = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      bad,
    );
    const hit = await matchEdgeCache(
      'https://ddk.spicygov.ai/_ddk-api-cache/v1/api/search/' + SHA_A,
      {
        async match() {
          return response;
        },
        async put() {},
      },
    );
    assert.equal(hit, undefined);
    assert.equal(cancelled, true);
  }
});

test('request eligibility and write guards fail closed on every planted negative control', async (t) => {
  withPublicEnv(t);
  const baseUrl = new URL('https://ddk.spicygov.ai/api/search?catalogId=alpha&q=test');
  assert.equal(
    await isEdgeCacheRequestEligible({ request: new Request(baseUrl), url: baseUrl }),
    true,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl, { headers: { Authorization: 'Bearer secret' } }),
      url: baseUrl,
    }),
    false,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl, { headers: { Cookie: 'session=abc' } }),
      url: baseUrl,
    }),
    false,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl, { headers: { 'x-audience-scope': 'enclave_private' } }),
      url: baseUrl,
    }),
    false,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl),
      url: baseUrl,
      payload: { nested: { audienceScope: 'local' } },
    }),
    false,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl),
      url: baseUrl,
      queryVectorPresent: true,
    }),
    false,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl),
      url: baseUrl,
      isCatalogsMeta: true,
    }),
    false,
  );
  assert.equal(
    await isEdgeCacheRequestEligible({
      request: new Request(baseUrl),
      url: baseUrl,
      isRecordLookup: true,
    }),
    false,
  );

  // Local audience snapshot and preSkipped > 0 fail closed.
  assert.equal(pinsFromSnapshots([makeSnapshot('alpha', SHA_A, 'local')]), undefined);
  assert.equal(pinsFromSnapshots([makeSnapshot('alpha', 'not-a-sha')]), undefined);
  assert.equal(pinsFromSnapshots([makeSnapshot('alpha')], 1), undefined);
  assert.equal(pinsFromSnapshots([]), undefined);

  // Write guards allow informational `tableNotices` entries only when nothing else failed.
  assert.equal(isCacheablePayload({ results: [] }), true);
  assert.equal(
    isCacheablePayload({
      results: [{ title: 'CMS-2442-F' }],
      degraded: false,
      tableNotices: [
        { catalogId: 'spicygov', reason: 'federal-register:long_rows' },
        { catalogId: 'spicygov', reason: 'gao-reports:long_rows' },
        { catalogId: 'spicygov', reason: 'rule-targets:long_rows' },
      ],
    }),
    true,
  );
  // Write guards reject degraded, ANY non-empty skippedCatalogs (incl. legacy :long_rows), malformed tableNotices, unread, unreadTables, truncated, and non-public payloads.
  for (const bad of [
    null,
    { degraded: true },
    {
      degraded: true,
      tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }],
    },
    { skippedCatalogs: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }] },
    { skippedCatalogs: [{ catalogId: 'a', reason: 'timeout' }] },
    { skippedCatalogs: [{ catalogId: 'spicygov', reason: 'search_unavailable' }] },
    {
      skippedCatalogs: [
        { catalogId: 'spicygov', reason: 'federal-register:long_rows' },
        { catalogId: 'spicygov', reason: 'timeout' },
      ],
    },
    {
      skippedCatalogs: [
        { catalogId: 'spicygov', reason: 'federal-register:long_rows' },
        { catalogId: 'spicyregs', reason: 'dockets:older_index' },
      ],
    },
    { tableNotices: [{ catalogId: '', reason: 'federal-register:long_rows' }] },
    { tableNotices: [{ catalogId: 'spicygov', reason: '' }] },
    { tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows\nfake' }] },
    { tableNotices: [{ catalogId: 'spicy\x00gov', reason: 'federal-register:long_rows' }] },
    { tableNotices: ['federal-register:long_rows'] },
    { tableNotices: 'spicygov:long_rows' },
    { skippedCatalogs: ['federal-register:long_rows'] },
    {
      unread: true,
      tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }],
    },
    {
      unreadTables: ['federal-register'],
      tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }],
    },
    {
      truncated: true,
      tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }],
    },
    { unread: true },
    { unreadTables: ['items'] },
    { truncated: true },
    { audienceScope: 'local' },
    { relatedStatus: 'omitted' },
    { relatedStatus: 'partial' },
  ]) {
    assert.equal(isCacheablePayload(bad), false, JSON.stringify(bad));
  }
});

test('GET and POST /api/search cache eligible public answers with synthetic GET keys and rotate on pin changes', async (t) => {
  withPublicEnv(t);
  const fake = installFakeCache(t);
  const snaps: Record<string, CatalogSnapshot> = { alpha: makeSnapshot('alpha', SHA_A) };
  const counters = setupContainer({ snapshots: snaps });
  const waited: Promise<unknown>[] = [];
  const cfContext = {
    waitUntil(p: Promise<unknown>) {
      if (this !== cfContext) throw new TypeError('Illegal invocation');
      waited.push(p);
    },
  };
  const locals = { cfContext };

  // GET /api/search miss -> hit -> pin rotation miss
  const getReq = () => {
    const url = new URL('https://ddk.spicygov.ai/api/search?catalogId=alpha&q=ship');
    return searchGet({ url, request: new Request(url), locals } as never) as Promise<Response>;
  };
  const g1 = await getReq();
  await Promise.all(waited);
  assert.equal(g1.status, 200);
  assert.equal(g1.headers.get('X-DDK-Cache'), 'MISS');
  assert.equal(g1.headers.get('cache-control'), 'no-store');
  assert.match(
    g1.headers.get('Server-Timing') ?? '',
    /^cache;desc=miss, snap;dur=\d+, upstream;dur=\d+, total;dur=\d+$/,
  );
  assert.equal(counters.searchCalls, 1);
  assert.equal(
    fake.entries.get(fake.putKeys[0]!)?.headers.get('cache-control'),
    'public, max-age=300',
  );

  const g2 = await getReq();
  assert.equal(g2.headers.get('X-DDK-Cache'), 'HIT');
  assert.match(
    g2.headers.get('Server-Timing') ?? '',
    /^cache;desc=hit, snap;dur=\d+, upstream;dur=0, total;dur=\d+$/,
  );
  assert.equal(counters.searchCalls, 1);

  // Rotate catalogSha256 -> instant miss
  snaps.alpha = makeSnapshot('alpha', SHA_B);
  const g3 = await getReq();
  await Promise.all(waited);
  assert.equal(g3.headers.get('X-DDK-Cache'), 'MISS');
  assert.equal(counters.searchCalls, 2);

  // POST /api/search uses synthetic GET key so caches.default never throws on POST
  const postSearch = (
    headers: Record<string, string> = {},
    extra: Record<string, unknown> = {},
  ) => {
    const req = new Request('https://ddk.spicygov.ai/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ catalogIds: ['alpha'], query: 'ship', ...extra }),
    });
    return searchPost({
      request: req,
      url: new URL(req.url),
      locals,
    } as never) as Promise<Response>;
  };
  const p1 = await postSearch();
  await Promise.all(waited);
  assert.equal(p1.headers.get('X-DDK-Cache'), 'MISS');
  assert.ok(fake.putMethods.every((m) => m === 'GET'));
  assert.ok(fake.matchMethods.every((m) => m === 'GET'));
  assert.equal(counters.searchAllCalls, 1);

  const p2 = await postSearch();
  assert.equal(p2.headers.get('X-DDK-Cache'), 'HIT');
  assert.equal(counters.searchAllCalls, 1);

  // Authorization, Cookie, queryVector, and record bypass both match and put
  const matchesBefore = fake.matchKeys.length;
  const putsBefore = fake.putKeys.length;
  for (const res of [
    await postSearch({ Authorization: 'Bearer tok' }),
    await postSearch({ Cookie: 'sid=1' }),
    await postSearch({}, { queryVector: [1, 0] }),
    (await searchGet({
      url: new URL('https://ddk.spicygov.ai/api/search?catalogId=alpha&record=r1'),
      request: new Request('https://ddk.spicygov.ai/api/search?catalogId=alpha&record=r1'),
      locals,
    } as never)) as Response,
  ]) {
    assert.equal(res.headers.get('X-DDK-Cache'), 'BYPASS');
  }
  assert.equal(fake.matchKeys.length, matchesBefore);
  assert.equal(fake.putKeys.length, putsBefore);
});

test('non-public audience and degraded/unread/truncated/skipped payloads never enter caches.default', async (t) => {
  const fake = installFakeCache(t);
  const snaps = { alpha: makeSnapshot('alpha', SHA_A) };
  for (const badPayload of [
    { results: [], degraded: true },
    { results: [], skippedCatalogs: [{ catalogId: 'alpha', reason: 'timeout' }] },
    { results: [], unread: true },
    { results: [], unreadTables: ['items'] },
    { results: [], truncated: true },
  ]) {
    withPublicEnv(t);
    setupContainer({ snapshots: snaps, searchResult: () => badPayload });
    const url = new URL('https://ddk.spicygov.ai/api/search?catalogId=alpha&q=ship');
    const res = await (searchGet({
      url,
      request: new Request(url),
      locals: {},
    } as never) as Promise<Response>);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-DDK-Cache'), 'BYPASS');
  }
  assert.equal(fake.putKeys.length, 0);

  // Non-public runtime audience bypasses match and put entirely.
  const prev = process.env.DDK_VIEWER_AUDIENCE;
  process.env.DDK_VIEWER_AUDIENCE = 'local';
  t.after(() => {
    if (prev === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prev;
  });
  const matchesBefore = fake.matchKeys.length;
  const url = new URL('https://ddk.spicygov.ai/api/search?catalogId=alpha&q=ship');
  const localRes = await (searchGet({
    url,
    request: new Request(url),
    locals: {},
  } as never) as Promise<Response>);
  assert.equal(localRes.headers.get('X-DDK-Cache'), 'BYPASS');
  assert.equal(fake.matchKeys.length, matchesBefore);
  assert.equal(fake.putKeys.length, 0);
});

test('POST /api/graph caches neighbors/paths with synthetic GET keys and enforces digest pin before hit', async (t) => {
  withPublicEnv(t);
  const fake = installFakeCache(t);
  const counters = setupContainer({ snapshots: { alpha: makeSnapshot('alpha', SHA_A) } });
  const waited: Promise<unknown>[] = [];
  const cfContext = {
    waitUntil(p: Promise<unknown>) {
      if (this !== cfContext) throw new TypeError('Illegal invocation');
      waited.push(p);
    },
  };
  const locals = { cfContext };

  const ask = (bodyObj: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const req = new Request('https://ddk.spicygov.ai/api/graph', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(bodyObj),
    });
    return graphPost({ request: req, url: new URL(req.url), locals } as never) as Promise<Response>;
  };

  const n1 = await ask({
    catalogId: 'alpha',
    action: 'neighbors',
    node: { dataset: 'items', key: ['1'] },
  });
  await Promise.all(waited);
  assert.equal(n1.status, 200);
  assert.equal(n1.headers.get('X-DDK-Cache'), 'MISS');
  assert.equal(counters.graphCalls, 1);
  assert.ok(fake.putMethods.every((m) => m === 'GET'));

  const n2 = await ask({
    catalogId: 'alpha',
    action: 'neighbors',
    node: { dataset: 'items', key: ['1'] },
  });
  assert.equal(n2.headers.get('X-DDK-Cache'), 'HIT');
  assert.equal(counters.graphCalls, 1);

  const mismatched = await ask(
    { catalogId: 'alpha', action: 'neighbors', node: { dataset: 'items', key: ['1'] } },
    { 'x-ddk-catalog-sha256': SHA_B },
  );
  assert.equal(mismatched.status, 409);

  const p1 = await ask({
    catalogId: 'alpha',
    action: 'paths',
    start: { dataset: 'items', key: ['1'] },
    maxHops: 2,
  });
  await Promise.all(waited);
  assert.equal(p1.headers.get('X-DDK-Cache'), 'MISS');
  const p2 = await ask({
    catalogId: 'alpha',
    action: 'paths',
    start: { dataset: 'items', key: ['1'] },
    maxHops: 2,
  });
  assert.equal(p2.headers.get('X-DDK-Cache'), 'HIT');
  assert.equal(counters.graphCalls, 2);
});

test('GET /api/search caches informational tableNotices (MISS -> HIT) while bypassing skippedCatalogs errors', async (t) => {
  withPublicEnv(t);
  const fake = installFakeCache(t);
  const counters = setupContainer({
    snapshots: { spicygov: makeSnapshot('spicygov', SHA_A) },
    searchResult: () => ({
      results: [{ title: 'CMS-2442-F' }],
      hasMore: false,
      degraded: false,
      tableNotices: [
        { catalogId: 'spicygov', reason: 'federal-register:long_rows' },
        { catalogId: 'spicygov', reason: 'gao-reports:long_rows' },
        { catalogId: 'spicygov', reason: 'rule-targets:long_rows' },
      ],
    }),
  });
  const url = new URL('https://ddk.spicygov.ai/api/search?catalogId=spicygov&q=CMS-2442-F&limit=5');
  const first = (await searchGet({
    url,
    request: new Request(url),
    locals: {},
  } as never)) as Response;
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('X-DDK-Cache'), 'MISS');
  assert.equal(counters.searchCalls, 1);

  const second = (await searchGet({
    url,
    request: new Request(url),
    locals: {},
  } as never)) as Response;
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('X-DDK-Cache'), 'HIT');
  assert.equal(counters.searchCalls, 1);
  assert.equal(fake.putKeys.length, 1);

  // tableNotices combined with a genuine skippedCatalogs entry must bypass without caching.
  const putsBefore = fake.putKeys.length;
  setupContainer({
    snapshots: { spicygov: makeSnapshot('spicygov', SHA_B) },
    searchResult: () => ({
      results: [],
      hasMore: false,
      degraded: false,
      tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }],
      skippedCatalogs: [{ catalogId: 'spicygov', reason: 'search_unavailable' }],
    }),
  });
  const mixed = (await searchGet({
    url,
    request: new Request(url),
    locals: {},
  } as never)) as Response;
  assert.equal(mixed.status, 200);
  assert.equal(mixed.headers.get('X-DDK-Cache'), 'BYPASS');
  assert.equal(fake.putKeys.length, putsBefore);

  // Non-array malformed skippedCatalogs, tableNotices, or unreadTables must fail closed.
  assert.equal(isCacheablePayload({ results: [], skippedCatalogs: 'spicygov:long_rows' }), false);
  assert.equal(
    isCacheablePayload({ results: [], skippedCatalogs: { catalogId: 'spicygov' } }),
    false,
  );
  assert.equal(isCacheablePayload({ results: [], tableNotices: 'spicygov:long_rows' }), false);
  assert.equal(isCacheablePayload({ results: [], unreadTables: 'federal-register' }), false);
  assert.equal(isCacheablePayload({ results: [], unreadTables: true }), false);
});
