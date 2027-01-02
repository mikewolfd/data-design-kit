/**
 * Wave 1A-ddk Worker hardening tests:
 * - subrequests=2000 ceiling & shard CachedR2Meta routing + budget accounting
 * - CachedR2Meta <= 4 MiB boundary
 * - direct Worker visibility_rank == 0 fail-closed enforcement across all routes
 * - route-scoped 512 KiB hodge-cut JSON body limit on serve.ts and /api/graph
 * - block-graph hodge-cut bridge + executionCtx forwarding
 * - explicit AI_RERANK_MODEL pin alignment
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'jsonc-parser';
import { withBlockGraph } from '../../search-server/block-graph';
import { limits, MAX_ALLOWED_SUBREQUESTS } from '../../search-server/rows';
import {
  createCachedR2MetaHandler,
  hasRefusedVisibilityRankFilter,
  resolveSubrequestBudgets,
  searchGraphEntrypoints,
  searchGraphWorker,
  type Bucket,
  type Env,
} from '../../search-server/serve';
import { createMultiplexedShardWorker, SHARD_SEARCH_PATH } from '../../search-server/shard-serve';
import { graphAnalytics, HODGE_CUT_REQUEST_BYTES } from '../../src/lib/graph-analytics';
import { POST as apiGraphPost } from '../../src/pages/api/graph';
import { setTestPlatformContainer } from '../../src/server/container';
import { LIMITS } from '../../src/server/shared';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function makeGuardedManifest(catalog = 'urn:civic') {
  return {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog,
    catalogSha256: SHA_D,
    capabilities: [
      'sparse',
      'facets',
      'passages',
      'exact_resolve',
      'graph_neighbors',
      'graph_paths',
      'graph_sparql',
      'graph_hodge_cut',
    ],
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
          suggestFilters: { visibility_rank: ['0'] },
          index: SHA_A,
          rows: 2,
          long: 0,
        },
        {
          dataset: 'open_notes',
          datasetId: 'urn:open_notes',
          versionId: 'v1',
          key: ['id'],
          title: 'title',
          text: ['body'],
          index: SHA_B,
          rows: 1,
          long: 0,
        },
      ],
      exactKeys: [
        {
          dataset: 'bills',
          datasetId: 'urn:bills',
          versionId: 'v1',
          key: ['id'],
          lookupIndexes: [],
          suggestFilters: { visibility_rank: ['0'] },
          index: SHA_C,
          rows: 2,
        },
      ],
      graph: {
        index: SHA_C,
        nodes: 2,
        edges: 1,
        nodeTables: [{ dataset: 'bills', suggestFilters: { visibility_rank: ['0'] } }],
        edgeTypes: [{ id: 'cites', link: {} }],
      },
    },
  };
}

function makeManifestBucket(manifest: unknown): { bucket: Bucket; reads: () => number } {
  let count = 0;
  return {
    bucket: {
      async get(key: string) {
        count += 1;
        if (key.endsWith('/current.json')) return { json: async () => manifest };
        return null;
      },
    },
    reads: () => count,
  };
}

test('hasRefusedVisibilityRankFilter and direct Worker refuse non-"0" visibility_rank with 403 before R2 reads', async () => {
  for (const refused of [
    { filters: { visibility_rank: ['1'] } },
    { filters: { visibility_rank: ['0', '1'] } },
    { filters: { visibility_rank: [] } },
    { filters: { visibility_rank: [' 0 '] } },
    { filters: { visibility_rank: ['00'] } },
    { filters: { visibility_rank: ['false'] } },
    { filters: { Visibility_Rank: ['1'] } },
    { visibility_rank: 1 },
    { visibility_rank: null },
    { visibility_rank: false },
    { visibility_rank: -0 },
  ]) {
    assert.equal(
      hasRefusedVisibilityRankFilter(refused),
      true,
      `expected refusal for ${JSON.stringify(refused)}`,
    );
  }
  assert.equal(hasRefusedVisibilityRankFilter({ filters: { visibility_rank: ['0'] } }), false);
  assert.equal(hasRefusedVisibilityRankFilter({ visibility_rank: 0 }), false);

  const mb = makeManifestBucket(makeGuardedManifest());
  const worker = searchGraphWorker({
    capabilities: ['sparse', 'facets', 'passages', 'exact_resolve', 'graph_neighbors'],
    searchV2: async () => ({ rows: [] }),
    facets: async () => ({ facets: {} }),
    searchPassages: async () => ({ docs: [] }),
    resolve: async () => ({ matches: [] }),
    graphNeighbors: async () => ({ neighbors: [] }),
  });
  const env: Env = { ROW_SEARCH_BUCKET: mb.bucket };

  for (const [path, body] of [
    ['/civic/search', { query: 'water', dataset: 'bills', filters: { visibility_rank: ['1'] } }],
    [
      '/civic/search',
      { query: 'water', dataset: 'bills', filters: { visibility_rank: ['0', '1'] } },
    ],
    ['/civic/search', { query: 'water', dataset: 'bills', filters: { visibility_rank: [] } }],
    ['/civic/facets', { dataset: 'bills', filters: { visibility_rank: ['1'] } }],
    ['/civic/passages/search', { query: 'water', dataset: 'bills', visibility_rank: '1' }],
    [
      '/civic/resolve',
      { dataset: 'bills', indexName: 'id', key: '1', filters: { visibility_rank: ['1'] } },
    ],
    [
      '/civic/graph/neighbors',
      { node: { dataset: 'bills', key: ['1'] }, filters: { visibility_rank: ['1'] } },
    ],
  ] as const) {
    const res = await worker.fetch(jsonPost(`https://rows.example${path}`, body), env, {});
    assert.equal(res.status, 403, `expected 403 on ${path}`);
    assert.deepEqual(await res.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  }
  assert.equal(mb.reads(), 0, '403 must fire strictly before any R2 read');
});

test('direct Worker injects visibility_rank=["0"] and fail-closed filters rows/matches/passages/facets/graph', async () => {
  const manifest = makeGuardedManifest();
  const mb = makeManifestBucket(manifest);
  let seenSearchFilters: unknown;
  let seenFacetFilters: unknown;
  let seenSearchCtx: unknown;

  const entrypoints = searchGraphEntrypoints({
    capabilities: [
      'sparse',
      'facets',
      'passages',
      'exact_resolve',
      'graph_neighbors',
      'graph_paths',
    ],
    searchV2: async (_b, _m, req, ctx) => {
      seenSearchFilters = req.filters;
      seenSearchCtx = ctx.executionCtx;
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:civic',
        tables: [],
        total: 8,
        rows: [
          { dataset: 'bills', key: ['1'], title: 'ok-num', visibility_rank: 0 },
          { dataset: 'bills', key: ['2'], title: 'ok-str', metadata: { visibility_rank: '0' } },
          { dataset: 'bills', key: ['3'], title: 'leak-num', visibility_rank: 1 },
          { dataset: 'bills', key: ['4'], title: 'leak-str', visibility_rank: '1' },
          { dataset: 'bills', key: ['5'], title: 'leak-null', visibility_rank: null },
          { dataset: 'bills', key: ['6'], title: 'leak-missing' },
          { dataset: 'bills', key: ['7'], title: 'leak-bool', visibility_rank: false },
          {
            dataset: 'bills',
            key: ['8'],
            title: 'leak-conflict',
            visibility_rank: 0,
            metadata: { visibility_rank: 1 },
          },
          { dataset: 'open_notes', key: ['9'], title: 'open-ok' },
          { dataset: 'open_notes', key: ['10'], title: 'open-leak', visibility_rank: 1 },
        ],
        more: false,
        unread: false,
      };
    },
    facets: async (_b, _m, req) => {
      seenFacetFilters = req.filters;
      return {
        dataset: 'bills',
        facets: {
          visibility_rank: [
            { value: '0', count: 2 },
            { value: '1', count: 5 },
          ],
          status: [{ value: 'open', count: 2 }],
        },
        rows: [
          { dataset: 'bills', key: ['1'], visibility_rank: 0 },
          { dataset: 'bills', key: ['2'], visibility_rank: 1 },
        ],
      };
    },
    searchPassages: async () => ({
      docs: [
        { id: 'p1', visibility_rank: 0 },
        { id: 'p2', visibility_rank: '0' },
        { id: 'p3', visibility_rank: 1 },
        { id: 'p4', visibility_rank: null },
        { id: 'p5' },
      ],
    }),
    resolve: async () => ({
      matches: [
        { dataset: 'bills', key: ['1'], visibility_rank: 0 },
        { dataset: 'bills', key: ['2'], visibility_rank: 1 },
        { dataset: 'bills', key: ['3'] },
      ],
      match: { dataset: 'bills', key: ['2'], visibility_rank: 1 },
    }),
    graphNeighbors: async (_b, _m, req) => {
      const node = req.node as { key: string[] };
      if (node.key[0] === 'hidden-root') {
        return {
          node: { dataset: 'bills', key: ['hidden-root'], visibility_rank: 1 },
          neighbors: [],
        };
      }
      return {
        node: { dataset: 'bills', key: ['1'] },
        neighbors: [
          { node: { dataset: 'bills', key: ['2'], visibility_rank: 0 } },
          { node: { dataset: 'bills', key: ['3'], visibility_rank: 1 } },
          { node: { dataset: 'bills', key: ['4'] } },
          { node: { dataset: 'bills', key: ['5'], metadata: { visibility_rank: null } } },
        ],
      };
    },
    graphPaths: async () => ({
      paths: [
        { nodes: [{ dataset: 'bills', key: ['1'], visibility_rank: 0 }] },
        {
          nodes: [
            { dataset: 'bills', key: ['1'], visibility_rank: 0 },
            { dataset: 'bills', key: ['2'], visibility_rank: 1 },
          ],
        },
        { nodes: [{ dataset: 'bills', key: ['3'] }] },
      ],
    }),
  });
  const env: Env = { ROW_SEARCH_BUCKET: mb.bucket };
  const fakeCtx = { waitUntil() {} };

  // /search auto-injects visibility_rank=['0'], forwards executionCtx, drops non-0 & missing on bills, keeps unguarded open_notes without rank, drops open_notes carrying rank=1.
  const searchRes = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/search', { query: 'water', filters: { agency: ['EPA'] } }),
    env,
    fakeCtx,
  );
  assert.equal(searchRes.status, 200);
  assert.deepEqual(seenSearchFilters, { agency: ['EPA'], visibility_rank: ['0'] });
  assert.equal(seenSearchCtx, fakeCtx);
  const searchJson = await searchRes.json();
  assert.deepEqual(
    searchJson.rows.map((r: { title: string }) => r.title),
    ['ok-num', 'ok-str', 'open-ok'],
  );
  assert.equal(searchJson.total, undefined, 'stale total must be stripped when rows were dropped');
  assert.equal(searchJson.degraded, true);

  // /facets injects visibility_rank=['0'] and strips non-'0' visibility_rank buckets.
  const facetsRes = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/facets', { dataset: 'bills' }),
    env,
    fakeCtx,
  );
  assert.equal(facetsRes.status, 200);
  assert.deepEqual(seenFacetFilters, { visibility_rank: ['0'] });
  const facetsJson = await facetsRes.json();
  assert.deepEqual(facetsJson.facets.visibility_rank, [{ value: '0', count: 2 }]);
  assert.equal(facetsJson.rows.length, 1);

  // /passages/search drops non-0 and missing visibility_rank on guarded catalog.
  const passRes = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/passages/search', { query: 'water', dataset: 'bills' }),
    env,
    fakeCtx,
  );
  assert.equal(passRes.status, 200);
  assert.deepEqual(
    (await passRes.json()).docs.map((d: { id: string }) => d.id),
    ['p1', 'p2'],
  );

  // /resolve filters matches and nulls non-0 single match.
  const resolveRes = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/resolve', { dataset: 'bills', indexName: 'id', key: '1' }),
    env,
    fakeCtx,
  );
  assert.equal(resolveRes.status, 200);
  const resolveJson = await resolveRes.json();
  assert.equal(resolveJson.matches.length, 1);
  assert.equal(resolveJson.match, null);

  // /graph/neighbors drops non-0/missing neighbor nodes and 403s on non-0 root envelope.
  const nbrRes = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/graph/neighbors', {
      node: { dataset: 'bills', key: ['1'] },
    }),
    env,
    fakeCtx,
  );
  assert.equal(nbrRes.status, 200);
  assert.equal((await nbrRes.json()).neighbors.length, 1);

  const rootRefused = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/graph/neighbors', {
      node: { dataset: 'bills', key: ['hidden-root'] },
    }),
    env,
    fakeCtx,
  );
  assert.equal(rootRefused.status, 403);

  // /graph/paths drops any path containing a non-0 or unverified node.
  const pathRes = await entrypoints.fetch(
    jsonPost('https://rows.example/civic/graph/paths', { start: { dataset: 'bills', key: ['1'] } }),
    env,
    fakeCtx,
  );
  assert.equal(pathRes.status, 200);
  assert.equal((await pathRes.json()).paths.length, 1);

  // Unguarded dataset still drops any row carrying visibility_rank !== 0 / '0'.
  const unguardedManifest = {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog: 'urn:open',
    capabilities: ['sparse'],
    planes: {
      search: [
        {
          dataset: 'notes',
          datasetId: 'urn:notes',
          versionId: 'v1',
          key: ['id'],
          title: 'title',
          text: ['body'],
          index: SHA_B,
          rows: 2,
          long: 0,
        },
      ],
    },
  };
  const openWorker = searchGraphWorker({
    capabilities: ['sparse'],
    searchV2: async () => ({
      rows: [
        { dataset: 'notes', key: ['1'], title: 'clean' },
        { dataset: 'notes', key: ['2'], title: 'row-v1', visibility_rank: 1 },
        { dataset: 'notes', key: ['3'], title: 'row-null', visibility_rank: null },
      ],
    }),
  });
  const openRes = await openWorker.fetch(
    jsonPost('https://rows.example/open/search', { query: 'hi', dataset: 'notes' }),
    { ROW_SEARCH_BUCKET: makeManifestBucket(unguardedManifest).bucket },
    {},
  );
  assert.equal(openRes.status, 200);
  assert.deepEqual(
    (await openRes.json()).rows.map((r: { title: string }) => r.title),
    ['clean'],
  );

  // search_v1 guarded table fails closed (rows without visibility_rank cannot pass).
  const v1Worker = searchGraphWorker(async () => [
    JSON.stringify([['1'], 'Secret', 'water body', '', '', '']),
  ]);
  const v1Manifest = {
    schema_version: 'ddk-row-search-v1' as const,
    catalog: 'urn:legacy',
    tables: [
      {
        dataset: 'bills',
        datasetId: 'urn:bills',
        versionId: 'v1',
        key: ['id'],
        title: 'title',
        text: ['body'],
        suggestFilters: { visibility_rank: ['0'] },
        index: SHA_A,
        rows: 1,
        long: 0,
      },
    ],
  };
  const v1Res = await v1Worker.fetch(
    jsonPost('https://rows.example/legacy', { query: 'water' }),
    { ROW_SEARCH_BUCKET: makeManifestBucket(v1Manifest).bucket },
    {},
  );
  assert.equal(v1Res.status, 200);
  assert.deepEqual((await v1Res.json()).rows, []);
});

test('hodge-cut allows 512 KiB payloads on serve.ts and /api/graph while keeping generic limits intact', async () => {
  assert.equal(limits.questionBytes, 32_768);
  assert.equal(limits.hodgeCutBytes, HODGE_CUT_REQUEST_BYTES);
  assert.equal(HODGE_CUT_REQUEST_BYTES, 512 * 1024);
  const hodgeTool = graphAnalytics.find((t) => t.capability === 'graph_hodge_cut')!;
  assert.match(hodgeTool.description, /512 KiB HTTP request body limit/);

  const manifest = makeGuardedManifest();
  const mb = makeManifestBucket(manifest);
  const hodgeAnswer = {
    total_energy: 1,
    cyclic_energy: 0,
    frustration_energy: 0,
    cyclic_fraction: 0,
    method_used: 'exact_cholesky',
    warnings: [],
    cuts: [],
  };
  const worker = searchGraphWorker({
    capabilities: ['sparse', 'graph_hodge_cut'],
    searchV2: async () => ({ rows: [] }),
    graphHodgeCut: async () => hodgeAnswer,
  });
  const env: Env = { ROW_SEARCH_BUCKET: mb.bucket };

  // Build ~100 KiB valid raw hodge-cut graph (> 32 KiB questionBytes AND > 64 KiB LIMITS.requestBytes).
  const edges = Array.from({ length: 2200 }, (_, i) => ({
    u: i % 100,
    v: (i + 1) % 100,
    flow: 1,
    weight: 1,
  }));
  const bigHodgeBody = {
    mode: 'raw',
    nodes: 100,
    edges,
    method: 'auto',
    top_k: 5,
  };
  const bigBytes = new TextEncoder().encode(JSON.stringify(bigHodgeBody)).byteLength;
  assert.ok(bigBytes > LIMITS.requestBytes && bigBytes < HODGE_CUT_REQUEST_BYTES);

  // serve.ts accepts > 64 KiB hodge-cut, rejects > 512 KiB hodge-cut, and keeps /search at 32 KiB.
  assert.equal(
    (
      await worker.fetch(
        jsonPost('https://rows.example/civic/graph/hodge-cut', bigHodgeBody),
        env,
        {},
      )
    ).status,
    200,
  );
  const overHodgeBody = {
    ...bigHodgeBody,
    edges: Array.from({ length: 16_000 }, (_, i) => ({
      u: i % 100,
      v: (i + 1) % 100,
      flow: 1,
      weight: 1,
    })),
  };
  assert.ok(
    new TextEncoder().encode(JSON.stringify(overHodgeBody)).byteLength > HODGE_CUT_REQUEST_BYTES,
  );
  assert.equal(
    (
      await worker.fetch(
        jsonPost('https://rows.example/civic/graph/hodge-cut', overHodgeBody),
        env,
        {},
      )
    ).status,
    413,
  );
  assert.equal(
    (
      await worker.fetch(
        jsonPost('https://rows.example/civic/search', { query: 'x'.repeat(33_000) }),
        env,
        {},
      )
    ).status,
    413,
  );
  // 403-before-413 preserved on hodge-cut via header.
  assert.equal(
    (
      await worker.fetch(
        jsonPost(
          'https://rows.example/civic/graph/hodge-cut',
          { mode: 'raw', nodes: 1, edges: [], method: 'auto', top_k: 1 },
          { 'x-audience-scope': 'enclave_private' },
        ),
        env,
        {},
      )
    ).status,
    403,
  );

  // /api/graph accepts > 64 KiB hodge-cut, refuses > 64 KiB non-hodge, and keeps 403-before-413.
  setTestPlatformContainer({
    catalogService: {
      snapshot: async () => ({
        id: 'civic',
        audience: 'public',
        identity: { catalogSha256: SHA_D },
      }),
    },
    graphQuery: {
      analytics: async () => ({ catalog: 'urn:civic', ...hodgeAnswer }),
      neighbors: async () => ({ neighbors: [] }),
      paths: async () => ({ paths: [] }),
    },
  } as never);
  try {
    const apiBigHodge = await apiGraphPost({
      request: jsonPost('https://app.example/api/graph', {
        catalogId: 'civic',
        action: 'hodge-cut',
        ...bigHodgeBody,
      }),
      locals: {},
    } as never);
    assert.equal(apiBigHodge.status, 200);

    const apiBigNonHodge = await apiGraphPost({
      request: jsonPost('https://app.example/api/graph', {
        catalogId: 'civic',
        action: 'neighbors',
        node: { dataset: 'bills', key: ['x'.repeat(70_000)] },
      }),
      locals: {},
    } as never);
    assert.equal(apiBigNonHodge.status, 413);

    const apiBigRefused = await apiGraphPost({
      request: jsonPost('https://app.example/api/graph', {
        catalogId: 'civic',
        action: 'neighbors',
        audience_scope: 'enclave_private',
        node: { dataset: 'bills', key: ['x'.repeat(70_000)] },
      }),
      locals: {},
    } as never);
    assert.equal(apiBigRefused.status, 403);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('subrequests=2000 ceiling, shard CachedR2Meta caching & budget accounting, 4 MiB meta limit, and AI_RERANK_MODEL pin', async () => {
  assert.equal(MAX_ALLOWED_SUBREQUESTS, 2000);
  const dummyBucket: Bucket = { get: async () => null };
  assert.deepEqual(
    resolveSubrequestBudgets({
      ROW_SEARCH_BUCKET: dummyBucket,
      MAX_SUBREQUESTS: '2000',
      MAX_FANOUT_SUBREQUESTS: '2000',
    }),
    { maxSubrequests: 2000, maxFanoutSubrequests: 2000 },
  );

  // Wrangler configs match 2000 ceiling, shard CachedR2Meta export, and explicit AI_RERANK_MODEL pin.
  const mainCfg = parse(
    readFileSync(new URL('../../search-server/wrangler.jsonc', import.meta.url), 'utf8'),
  );
  const shardCfg = parse(
    readFileSync(new URL('../../search-server/wrangler.shard.jsonc', import.meta.url), 'utf8'),
  );
  assert.equal(mainCfg.limits.subrequests, 2000);
  assert.equal(mainCfg.vars.ENABLE_AI_RERANK, 'false');
  assert.equal(mainCfg.vars.AI_RERANK_MODEL, '@cf/baai/bge-reranker-base');
  assert.equal(shardCfg.limits.subrequests, 2000);
  assert.deepEqual(shardCfg.cache, { enabled: true, cross_version_cache: true });
  assert.equal(shardCfg.exports.CachedR2Meta.cache.enabled, true);

  // CachedR2Meta caches <= 4 MiB (covering live 2.36 MiB sparse_hi.meta.bin) and sends no-store at 4 MiB + 1.
  const exact4MiB = 4 * 1024 * 1024;
  const metaHandler = createCachedR2MetaHandler();
  const sizeBucket: Bucket = {
    async get(key: string) {
      const size = key.endsWith('ok.bin') ? exact4MiB : exact4MiB + 1;
      const bytes = new Uint8Array(size);
      return {
        size,
        etag: 'e1',
        httpEtag: '"e1"',
        httpMetadata: {},
        arrayBuffer: async () => bytes.buffer.slice(0),
        json: async () => ({}),
      };
    },
  };
  const okMeta = await metaHandler(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`s/${SHA_A}/ok.bin`)}`,
    ),
    { ROW_SEARCH_BUCKET: sizeBucket },
  );
  const overMeta = await metaHandler(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`s/${SHA_A}/over.bin`)}`,
    ),
    { ROW_SEARCH_BUCKET: sizeBucket },
  );
  assert.equal(okMeta.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(overMeta.headers.get('cache-control'), 'no-store');

  // shard-serve routes whole-object and <= 2 MiB immutable range reads through ctx.exports.CachedR2Meta, bypasses > 2 MiB ranges, counts budget, and propagates 403.
  let rawGets = 0;
  let cacheFetches = 0;
  let force403 = false;
  const shardBucket: Bucket = {
    async get(key, options) {
      rawGets += 1;
      if (options?.range) return { json: async () => ({ ranged: key }) };
      return { json: async () => ({ raw: key }) };
    },
  };
  const shardWorker = createMultiplexedShardWorker(async (_req, env) => {
    const bucket = env.ROW_SEARCH_BUCKET as Bucket;
    const obj = await bucket.get(`s0/${SHA_A}/meta.bin`);
    await bucket.get(`s0/${SHA_A}/meta.bin`, { range: { offset: 0, length: 4 } });
    await bucket.get(`s0/${SHA_A}/meta.bin`, {
      range: { offset: 0, length: 2 * 1024 * 1024 + 1 },
    });
    return Response.json({ got: await obj?.json() });
  });
  const shardCtx = {
    exports: {
      CachedR2Meta: {
        async fetch() {
          cacheFetches += 1;
          if (force403) return Response.json({ problem: 'unsupported' }, { status: 403 });
          return new Response(JSON.stringify({ cached: true }), {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'x-r2-etag': 'e1',
              'x-r2-size': '1024',
            },
          });
        },
      },
    },
  };
  const shardEnv = {
    ROW_SEARCH_BUCKET: shardBucket,
    SHARD_MANIFEST_ALLOWLIST_JSON: JSON.stringify({
      s0: { manifestKey: 's0/manifest.json', audienceScope: 'public' },
    }),
    MAX_SUBREQUESTS: '3',
  };
  const shardReq = () =>
    jsonPost(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      schema: 'fast-search/shard-search-request',
      version: 1,
      shard: { shardId: 's0' },
      topK: 5,
    });
  const sr = await shardWorker.fetch(shardReq(), shardEnv, shardCtx);
  assert.equal(sr.status, 200);
  assert.deepEqual(await sr.json(), { got: { cached: true } });
  assert.equal(cacheFetches, 2);
  assert.equal(rawGets, 1, '> 2 MiB range GET must bypass CachedR2Meta');

  // Budget limit=1 triggers 504 even on CachedR2Meta HIT.
  assert.equal(
    (await shardWorker.fetch(shardReq(), { ...shardEnv, MAX_SUBREQUESTS: '1' }, shardCtx)).status,
    504,
  );

  // CachedR2Meta 403 surfaces as 403 disclosure_refused, not 503.
  force403 = true;
  const sr403 = await shardWorker.fetch(shardReq(), shardEnv, shardCtx);
  assert.equal(sr403.status, 403);
  assert.deepEqual(await sr403.json(), { problem: 'unsupported', code: 'disclosure_refused' });

  // block-graph forwards graph_hodge_cut and per-request executionCtx cleanly.
  let seenBlockCtx: unknown;
  let seenBlockPath = '';
  const adapted = withBlockGraph(
    { capabilities: ['graph_paths'], graphPaths: async () => ({}) },
    () => ({
      clearCache() {},
      fetch: async (req, _env, ctx) => {
        seenBlockPath = new URL(req.url).pathname;
        seenBlockCtx = ctx;
        return Response.json({ ok: true });
      },
    }),
  );
  const blockCtx = { waitUntil() {} };
  await (adapted as { graphHodgeCut: Function }).graphHodgeCut(
    dummyBucket,
    {
      ...makeGuardedManifest(),
      planes: {
        graph: {
          index: SHA_C,
          nodes: 1,
          edges: 0,
          nodeTables: [],
          edgeTypes: [],
          blockShards: {
            format: 'graph_block_shards_v1',
            url: 'blocks.bin',
            nbytes: 16,
            sha256: SHA_B,
          },
        },
      },
    },
    { mode: 'raw', nodes: 0, edges: [], method: 'auto', top_k: 0 },
    {
      env: { ROW_SEARCH_BUCKET: dummyBucket },
      executionCtx: blockCtx,
      manifest: makeGuardedManifest(),
      catalogName: 'civic',
      subrequestBudget: { maxSubrequests: 120, maxFanoutSubrequests: 250 },
    },
  );
  assert.equal(seenBlockPath, '/civic/graph/hodge-cut');
  assert.equal(seenBlockCtx, blockCtx);
});

test('blind review fixes: v2 graph target/hops, metadataFields/facets/payloadFields guards, hits, totalMatching, targetDataset, scalar facets, query param, and rerankModel cache key', async () => {
  const wire = JSON.parse(
    readFileSync(new URL('../../../examples/search-graph-v2-wire.json', import.meta.url), 'utf8'),
  );
  const baseV2 = structuredClone(wire.bucket_manifest);

  // [P0-1] Exact v2 /graph/neighbors (target) and /graph/paths (hops[].target) wire shapes
  // on both mixed/unguarded graphs and guarded graphs.
  const unguardedGraphManifest = structuredClone(baseV2);
  unguardedGraphManifest.planes.search[0].metadataFields = ['attribution_group'];
  const unguardedGraphWorker = searchGraphWorker({
    capabilities: ['graph_neighbors', 'graph_paths'],
    graphNeighbors: async () => ({
      ...structuredClone(wire.wire_examples.graph_neighbors_response),
      neighbors: [
        {
          edgeId: 'urn:example:harbor:rel:voyages:vessels',
          direction: 'in',
          target: { dataset: 'vessels', key: ['V-OK'], external: false, visibility_rank: 0 },
          edgeState: { current: true, asserted: true, conflict: false, quarantined: false },
          startYear: 2024,
          endYear: null,
          weight: 1.0,
        },
        {
          edgeId: 'urn:example:harbor:rel:voyages:vessels',
          direction: 'in',
          target: { dataset: 'vessels', key: ['V-LEAK'], external: false, visibility_rank: 1 },
          edgeState: { current: true, asserted: true, conflict: false, quarantined: false },
          startYear: 2024,
          endYear: null,
          weight: 1.0,
        },
      ],
    }),
    graphPaths: async () => ({
      ...structuredClone(wire.wire_examples.graph_paths_response),
      paths: [
        {
          hops: [
            {
              edgeId: 'urn:example:harbor:rel:voyages:vessels',
              direction: 'in',
              target: { dataset: 'vessels', key: ['V-OK'], external: false, visibility_rank: 0 },
              edgeState: { current: true, asserted: true, conflict: false, quarantined: false },
              startYear: 2024,
              endYear: null,
              weight: 1.0,
            },
          ],
          score: 1.0,
        },
        {
          hops: [
            {
              edgeId: 'urn:example:harbor:rel:voyages:vessels',
              direction: 'in',
              target: { dataset: 'vessels', key: ['V-OK'], external: false, visibility_rank: 0 },
              edgeState: { current: true, asserted: true, conflict: false, quarantined: false },
              startYear: 2024,
              endYear: null,
              weight: 1.0,
            },
            {
              edgeId: 'urn:example:federation:rel:vessels:insurers',
              direction: 'out',
              target: {
                dataset: 'insurers',
                key: ['INS-LEAK'],
                external: true,
                externalCatalog: 'maritime-registry',
                visibility_rank: 1,
              },
              edgeState: { current: true, asserted: true, conflict: false, quarantined: false },
              startYear: 2023,
              endYear: null,
              weight: 1.0,
            },
          ],
          score: 0.9,
        },
      ],
    }),
  });
  const unguardedNbr = await (
    await unguardedGraphWorker.fetch(
      jsonPost('https://rows.example/harbor/graph/neighbors', {
        node: { dataset: 'berths', key: ['OSL', 14] },
      }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(unguardedGraphManifest).bucket },
      {},
    )
  ).json();
  assert.deepEqual(
    unguardedNbr.neighbors.map((n: { target: { key: string[] } }) => n.target.key[0]),
    ['V-OK'],
    'visibility_rank=1 neighbor target must be stripped even on unguarded graph',
  );
  const unguardedPaths = await (
    await unguardedGraphWorker.fetch(
      jsonPost('https://rows.example/harbor/graph/paths', {
        start: { dataset: 'berths', key: ['OSL', 14] },
      }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(unguardedGraphManifest).bucket },
      {},
    )
  ).json();
  assert.equal(unguardedPaths.paths.length, 1);
  assert.equal(unguardedPaths.paths[0].hops[0].target.key[0], 'V-OK');

  // Guarded graph (via manifest metadataFields: ['visibility_rank'] on vessels, with no suggestFilters)
  // preserves rank=0 targets/hops and drops rankless vessels targets/hops; also verifies [P2-5] targetDataset.
  const guardedV2 = structuredClone(baseV2);
  guardedV2.planes.graph.nodeTables[0].metadataFields = ['visibility_rank'];
  const guardedGraphWorker = searchGraphWorker({
    capabilities: ['graph_neighbors', 'graph_paths'],
    graphNeighbors: async () => ({
      ...structuredClone(wire.wire_examples.graph_neighbors_response),
      neighbors: [
        {
          edgeId: 'e1',
          direction: 'in',
          target: { dataset: 'vessels', key: ['V-0'], external: false, visibility_rank: 0 },
        },
        {
          edgeId: 'e1',
          direction: 'in',
          target: { dataset: 'vessels', key: ['V-RANKLESS'], external: false },
        },
      ],
    }),
    graphPaths: async () => ({
      ...structuredClone(wire.wire_examples.graph_paths_response),
      paths: [
        {
          hops: [
            {
              edgeId: 'e1',
              direction: 'in',
              target: { dataset: 'vessels', key: ['V-0'], external: false, visibility_rank: 0 },
            },
          ],
          score: 1.0,
        },
        {
          hops: [
            {
              edgeId: 'e1',
              direction: 'in',
              target: { dataset: 'vessels', key: ['V-RANKLESS'], external: false },
            },
          ],
          score: 0.8,
        },
      ],
    }),
  });
  const guardedNbr = await (
    await guardedGraphWorker.fetch(
      jsonPost('https://rows.example/harbor/graph/neighbors', {
        node: { dataset: 'berths', key: ['OSL', 14] },
      }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(guardedV2).bucket },
      {},
    )
  ).json();
  assert.deepEqual(
    guardedNbr.neighbors.map((n: { target: { key: string[] } }) => n.target.key[0]),
    ['V-0'],
  );
  // [P2-5] Only targetDataset references guarded 'vessels'; unguarded 'berths' is start.
  const onlyTargetGuarded = structuredClone(baseV2);
  const targetGuardedPaths = await (
    await guardedGraphWorker.fetch(
      jsonPost('https://rows.example/harbor/graph/paths', {
        start: { dataset: 'berths', key: ['OSL', 14] },
        targetDataset: 'vessels',
      }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(onlyTargetGuarded).bucket },
      {},
    )
  ).json();
  assert.equal(targetGuardedPaths.paths.length, 1);
  assert.equal(targetGuardedPaths.paths[0].hops[0].target.key[0], 'V-0');

  // [P0-2] metadataFields-only, facets-only, and payloadFields-only declarations all trigger guard.
  for (const fieldListKey of ['metadataFields', 'facets', 'payloadFields'] as const) {
    const manifest = {
      schema_version: 'ddk-search-graph-v2' as const,
      catalog: 'urn:field-guard',
      capabilities: ['sparse'],
      planes: {
        search: [
          {
            dataset: 'docs',
            datasetId: 'urn:docs',
            versionId: 'v1',
            key: ['id'],
            title: 'title',
            text: ['body'],
            [fieldListKey]: ['Visibility_Rank'],
            index: SHA_A,
            rows: 2,
            long: 0,
          },
        ],
      },
    };
    let seenFilters: unknown;
    const w = searchGraphWorker({
      capabilities: ['sparse'],
      searchV2: async (_b, _m, req) => {
        seenFilters = req.filters;
        return {
          rows: [
            { dataset: 'docs', key: ['1'], title: 'ok', visibility_rank: 0 },
            { dataset: 'docs', key: ['2'], title: 'rankless' },
          ],
          hits: [
            { dataset: 'docs', key: ['1'], title: 'hit-ok', visibility_rank: 0 },
            { dataset: 'docs', key: ['2'], title: 'hit-v1', visibility_rank: 1 },
            { dataset: 'docs', key: ['3'], title: 'hit-rankless' },
          ],
          totalMatching: 3,
        };
      },
    });
    const res = await w.fetch(
      jsonPost('https://rows.example/field-guard/search', { query: 'test', dataset: 'docs' }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(manifest).bucket },
      {},
    );
    assert.equal(res.status, 200, fieldListKey);
    assert.deepEqual(seenFilters, { visibility_rank: ['0'] }, `${fieldListKey} must inject filter`);
    const body = await res.json();
    assert.deepEqual(
      body.rows.map((r: { title: string }) => r.title),
      ['ok'],
      fieldListKey,
    );
    // [P1-3] hits array also strips visibility_rank: 1 and rankless guarded hits.
    assert.deepEqual(
      body.hits.map((h: { title: string }) => h.title),
      ['hit-ok'],
      `${fieldListKey} hits must be filtered`,
    );
    // [P1-4] totalMatching stripped when items are dropped.
    assert.equal(body.totalMatching, undefined, `${fieldListKey} totalMatching must be stripped`);
  }

  // [P1-4] + [P2-6] /facets strips totalMatching and fails closed on non-0 scalar visibility_rank facet value.
  const facetManifest = makeGuardedManifest();
  const facetWorker = searchGraphWorker({
    capabilities: ['facets'],
    facets: async () => ({
      dataset: 'bills',
      totalMatching: 42,
      facets: {
        visibility_rank: 1,
        status: [{ value: 'open', count: 1 }],
      },
    }),
  });
  const facetRes = await (
    await facetWorker.fetch(
      jsonPost('https://rows.example/civic/facets', { dataset: 'bills' }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(facetManifest).bucket },
      {},
    )
  ).json();
  assert.deepEqual(facetRes.facets.visibility_rank, []);
  assert.equal(facetRes.totalMatching, undefined);
  assert.equal(facetRes.degraded, true);

  const facetNullWorker = searchGraphWorker({
    capabilities: ['facets'],
    facets: async () => ({
      dataset: 'bills',
      totalMatching: 5,
      facets: { visibility_rank: null },
    }),
  });
  const facetNullRes = await (
    await facetNullWorker.fetch(
      jsonPost('https://rows.example/civic/facets', { dataset: 'bills' }),
      { ROW_SEARCH_BUCKET: makeManifestBucket(facetManifest).bucket },
      {},
    )
  ).json();
  assert.deepEqual(facetNullRes.facets.visibility_rank, []);
  assert.equal(facetNullRes.totalMatching, undefined);
  assert.equal(facetNullRes.degraded, true);

  // [P2-7] Query-string ?visibility_rank!=0 (case-insensitive) fails closed 403 before body 413 or R2 read.
  const mb = makeManifestBucket(facetManifest);
  const qpWorker = searchGraphWorker({
    capabilities: ['sparse'],
    searchV2: async () => ({ rows: [] }),
  });
  for (const qs of [
    '?visibility_rank=1',
    '?Visibility_Rank=1',
    '?visibility_rank=',
    '?visibility_rank=0%20',
  ]) {
    const res = await qpWorker.fetch(
      jsonPost(`https://rows.example/civic/search${qs}`, { query: 'x'.repeat(40_000) }),
      { ROW_SEARCH_BUCKET: mb.bucket },
      {},
    );
    assert.equal(res.status, 403, `expected 403-before-413 for ${qs}`);
    assert.deepEqual(await res.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  }
  assert.equal(mb.reads(), 0);
  // Exact ?visibility_rank=0 is allowed (hits normal validation/route).
  assert.equal(
    (
      await qpWorker.fetch(
        jsonPost('https://rows.example/civic/search?visibility_rank=0', {
          query: 'ok',
          dataset: 'open_notes',
        }),
        { ROW_SEARCH_BUCKET: makeManifestBucket(facetManifest).bucket },
        {},
      )
    ).status,
    200,
  );

  // [P2-8] CachedQuery key includes AI_RERANK_MODEL when ENABLE_AI_RERANK === 'true'
  // and cachedQueryFetch rejects mismatched rerankModel props.
  const cacheUrls: string[] = [];
  const ep = searchGraphEntrypoints({
    capabilities: ['sparse'],
    searchV2: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:civic',
      tables: [],
      rows: [],
      more: false,
      unread: false,
    }),
  });
  const callWithModel = async (model: string) => {
    const env: Env = {
      ROW_SEARCH_BUCKET: makeManifestBucket(makeGuardedManifest()).bucket,
      ENABLE_AI_RERANK: 'true',
      AI_RERANK_MODEL: model,
    };
    const seenProps: unknown[] = [];
    const ctx = {
      exports: {
        CachedQuery: ({ props }: { props: unknown }) => ({
          async fetch(req: Request) {
            cacheUrls.push(req.url);
            seenProps.push(props);
            return ep.cachedQueryFetch(req, env, { props });
          },
        }),
      },
    };
    const res = await ep.fetch(
      jsonPost('https://rows.example/civic/search', { query: 'water', dataset: 'open_notes' }),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    return seenProps[0] as Record<string, unknown>;
  };
  const propsV1 = await callWithModel('@cf/baai/bge-reranker-base');
  const propsV2 = await callWithModel('@cf/baai/bge-reranker-base-v2');
  assert.notEqual(
    cacheUrls[0],
    cacheUrls[1],
    'different AI_RERANK_MODEL must use distinct cache keys',
  );
  assert.equal(propsV1.rerankModel, '@cf/baai/bge-reranker-base');
  assert.equal(propsV2.rerankModel, '@cf/baai/bge-reranker-base-v2');
  // Calling cachedQueryFetch with stale rerankModel against new env fails closed 400.
  const staleRes = await ep.cachedQueryFetch(
    new Request(cacheUrls[0]!, { method: 'GET' }),
    {
      ROW_SEARCH_BUCKET: makeManifestBucket(makeGuardedManifest()).bucket,
      ENABLE_AI_RERANK: 'true',
      AI_RERANK_MODEL: '@cf/baai/bge-reranker-base-v2',
    },
    { props: propsV1 },
  );
  assert.equal(staleRes.status, 400);
});
