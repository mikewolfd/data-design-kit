import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse, type ParseError } from 'jsonc-parser';
import {
  searchGraphEntrypoints,
  searchGraphWorker,
  type Bucket,
  type CachedQueryProps,
} from '../../search-server/serve';
import { POST as graphPost } from '../../src/pages/api/graph';
import { GET as searchGet } from '../../src/pages/api/search';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import {
  ANALYTICS_ENGINE_MAX_BLOBS,
  ANALYTICS_ENGINE_MAX_DOUBLES,
  ANALYTICS_ENGINE_MAX_INDEXES,
  ANALYTICS_ENGINE_MAX_INDEX_BYTES,
  ANALYTICS_ENGINE_MAX_TOTAL_BLOB_BYTES,
  emitStructuredDegraded,
  emitStructuredError,
  isWasmError,
  recordWorkerMetric,
  redactTelemetryText,
  sanitizeDataPoint,
  truncateUtf8,
  type AnalyticsEngineDataPoint,
  type AnalyticsEngineDatasetLike,
} from '../../src/server/worker-telemetry';
import {
  collectTailAlerts,
  createTailHandler,
  validateWebhookUrl,
  type TailTraceItem,
} from '../../tail-worker/worker';

function readJsonc(relativePath: string): Record<string, any> {
  const file = new URL(relativePath, import.meta.url);
  const errors: ParseError[] = [];
  const parsed = parse(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true });
  assert.deepEqual(errors, [], `JSONC parse errors in ${relativePath}`);
  return parsed;
}

function captureAnalytics() {
  const points: AnalyticsEngineDataPoint[] = [];
  const binding: AnalyticsEngineDatasetLike = {
    writeDataPoint(event) {
      if (event) points.push(event);
    },
  };
  return { binding, points };
}

test.afterEach(() => {
  setTestPlatformContainer(undefined);
});

test('all 5 Worker configs enable observability, logs, traces, source maps, and valid Analytics Engine bindings', () => {
  const configs = [
    '../../wrangler.jsonc',
    '../../search-server/wrangler.jsonc',
    '../../search-server/wrangler.shard.jsonc',
    '../../query-encoder/wrangler.jsonc',
    '../../query-server/wrangler.jsonc',
  ];
  for (const path of configs) {
    const cfg = readJsonc(path);
    assert.equal(cfg.observability?.enabled, true, `${path} observability.enabled`);
    assert.equal(
      cfg.observability?.redact_query_string,
      true,
      `${path} observability.redact_query_string`,
    );
    assert.equal(cfg.observability?.logs?.enabled, true, `${path} observability.logs.enabled`);
    assert.equal(cfg.observability?.traces?.enabled, true, `${path} observability.traces.enabled`);
    assert.equal(cfg.upload_source_maps, true, `${path} upload_source_maps`);
    if (path === '../../query-server/wrangler.jsonc') {
      assert.equal(
        cfg.tail_consumers,
        undefined,
        `${path} leaves tail_consumers commented until ddk-query-server image is rebuilt`,
      );
    } else {
      assert.deepEqual(
        cfg.tail_consumers,
        [{ service: 'ddk-error-tail' }],
        `${path} forwards errors to deployed ddk-error-tail`,
      );
    }
  }

  for (const path of ['../../wrangler.jsonc', '../../search-server/wrangler.jsonc']) {
    const cfg = readJsonc(path);
    assert.deepEqual(cfg.analytics_engine_datasets, [
      { binding: 'SEARCH_ANALYTICS', dataset: 'ddk_search_metrics' },
    ]);
  }

  const tailCfg = readJsonc('../../tail-worker/wrangler.jsonc');
  assert.equal(tailCfg.name, 'ddk-error-tail');
  assert.equal(tailCfg.workers_dev, false);
  assert.equal(tailCfg.preview_urls, false);
  assert.equal(tailCfg.observability?.enabled, true);
  assert.equal(tailCfg.observability?.redact_query_string, true);
  assert.equal(tailCfg.observability?.logs?.enabled, true);
  assert.equal(tailCfg.upload_source_maps, true);
});

test('recordWorkerMetric enforces Analytics Engine limits, handles missing/throwing bindings, and redacts secrets', () => {
  // Missing binding is a complete no-op.
  assert.doesNotThrow(() =>
    recordWorkerMetric(undefined, {
      worker: 'ddk-viewer',
      route: '/api/search',
      catalog: 'harbor',
      status: 200,
    }),
  );

  // Throwing binding never breaks the caller.
  assert.doesNotThrow(() =>
    recordWorkerMetric(
      {
        writeDataPoint() {
          throw new Error('analytics unavailable');
        },
      },
      {
        worker: 'ddk-viewer',
        route: '/api/search',
        catalog: 'harbor',
        status: 200,
      },
    ),
  );

  const { binding, points } = captureAnalytics();
  recordWorkerMetric(binding, {
    worker: 'ddk-viewer',
    route: '/api/search',
    catalog: 'harbor',
    status: 200,
    cacheStatus: 'miss',
    mode: 'hybrid',
    degraded: true,
    zeroHits: false,
    wasmError: false,
    snapMs: 12.4,
    upstreamMs: 45.6,
    totalMs: 58.2,
    subrequests: 7,
  });
  assert.equal(points.length, 1);
  assert.deepEqual(points[0], {
    indexes: ['ddk-viewer:harbor'],
    blobs: ['ddk-viewer', '/api/search', 'harbor', 'miss', 'hybrid', 'none', '2xx'],
    doubles: [200, 58, 12, 46, 7, 1, 0, 0],
  });

  // Limit enforcement & UTF-8 safe truncation.
  const hugePoint = sanitizeDataPoint({
    blobs: Array.from({ length: 30 }, (_, i) => `b${i}-${'x'.repeat(1000)}`),
    doubles: [...Array.from({ length: 22 }, (_, i) => i), Number.NaN, Number.POSITIVE_INFINITY],
    indexes: ['🚀'.repeat(40), 'second-index'],
  });
  assert.equal(hugePoint.blobs!.length, ANALYTICS_ENGINE_MAX_BLOBS);
  const encoder = new TextEncoder();
  const totalBlobBytes = hugePoint.blobs!.reduce(
    (sum, b) => sum + encoder.encode(b).byteLength,
    0,
  );
  assert.ok(totalBlobBytes <= ANALYTICS_ENGINE_MAX_TOTAL_BLOB_BYTES);
  assert.equal(hugePoint.doubles!.length, ANALYTICS_ENGINE_MAX_DOUBLES);
  assert.equal(hugePoint.indexes!.length, ANALYTICS_ENGINE_MAX_INDEXES);
  assert.ok(encoder.encode(hugePoint.indexes![0]!).byteLength <= ANALYTICS_ENGINE_MAX_INDEX_BYTES);
  assert.equal(hugePoint.indexes![0]!.includes('\uFFFD'), false);
  assert.equal(encoder.encode(truncateUtf8('éééé', 5)).byteLength, 4);

  const nonFinite = sanitizeDataPoint({ doubles: [Number.NaN, Infinity, -Infinity, 42] });
  assert.deepEqual(nonFinite.doubles, [0, 0, 0, 42]);

  // Planted negative controls: multi-cookies, auth schemes, compound secret keys, URL userinfo,
  // relative URL queries, escaped JSON quotes, emails, personal paths, IPv4, and IPv6 are stripped.
  const cases: Array<[string, string[]]> = [
    ['Authorization: Token tok_abc123\nAuthorization: Digest username="u", response="r"', ['tok_abc123', 'response="r"']],
    ['Cookie: sid=abc999; csrf=csrf777; theme=dark\nSet-Cookie: sess=s999; HttpOnly', ['abc999', 'csrf777', 'theme=dark', 's999']],
    ['https://alice:hunter2@api.example/v1/resource', ['alice', 'hunter2']],
    ['GET /api/search?q=private_name&token=qtok HTTP/1.1', ['private_name', 'qtok']],
    ['ddk_serenedb_token=serene123 x_api_key=ak_456 cf_access_client_secret=cfsec789', ['serene123', 'ak_456', 'cfsec789']],
    ['{"token":"abc\\"still_secret","password":"p\\"q"}', ['still_secret', 'p\\"q']],
    ['https://api.example/v1?sig=deadbeef user@example.org /Users/alice/private/key.pem 203.0.113.7\ninjected', ['deadbeef', 'user@example.org', '/Users/alice', '203.0.113.7', '\n']],
    ['peer=2001:0db8:85a3::8a2e:0370:7334 mapped=::ffff:127.0.0.1 bracket=[fe80::1]', ['2001:0db8', '8a2e:0370:7334', '127.0.0.1', 'fe80::1']],
  ];
  for (const [sample, forbiddenList] of cases) {
    const out = redactTelemetryText(sample);
    for (const forbidden of forbiddenList) {
      assert.equal(out.includes(forbidden), false, `leaked ${forbidden} in: ${out}`);
    }
  }
  assert.equal(redactTelemetryText('RuntimeError: unreachable'), 'RuntimeError: unreachable');

  // ReDoS regression: 20k-char adversarial inputs finish well under 20 ms.
  const redosStart = performance.now();
  redactTelemetryText('a@' + 'a.'.repeat(10_000) + '!');
  redactTelemetryText('/Users/a' + '/a'.repeat(10_000));
  assert.ok(performance.now() - redosStart < 20, 'redaction exceeded 20ms ReDoS budget');

  recordWorkerMetric(binding, {
    worker: 'ddk-viewer',
    route: 'https://viewer.example/api/search?token=supersecret',
    catalog: 'user@example.org',
    status: 500,
    errorCode: 'Bearer my-raw-token',
  });
  const encodedPoint = JSON.stringify(points[1]);
  assert.equal(encodedPoint.includes('supersecret'), false);
  assert.equal(encodedPoint.includes('user@example.org'), false);
  assert.equal(encodedPoint.includes('my-raw-token'), false);
});

test('emitStructuredError and emitStructuredDegraded emit single-line JSON with WASM detection', (t) => {
  const errorLines: string[] = [];
  const warnLines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnLines.push(args.map(String).join(' '));
  });

  assert.equal(isWasmError(new Error('RuntimeError: unreachable')), true);
  assert.equal(isWasmError('memory access out of bounds'), true);
  assert.equal(isWasmError('exceededMemory'), true);
  assert.equal(isWasmError(new Error('Invalid catalogId parameter')), false);

  emitStructuredError({
    event: 'row_search.error',
    worker: 'ddk-row-search',
    route: 'search_v2',
    catalog: 'harbor',
    status: 503,
    errorCode: 'worker_error',
    cacheStatus: 'bypass',
    subrequests: 14,
    durationMs: 91.7,
    zeroHits: false,
    message: 'RuntimeError: unreachable\nAuthorization: Bearer hidden-tok',
  });
  assert.equal(errorLines.length, 1);
  assert.equal(errorLines[0]!.includes('\n'), false);
  assert.equal(errorLines[0]!.includes('hidden-tok'), false);
  const errJson = JSON.parse(errorLines[0]!);
  assert.equal(errJson.event, 'row_search.error');
  assert.equal(errJson.worker, 'ddk-row-search');
  assert.equal(errJson.route, 'search_v2');
  assert.equal(errJson.catalog, 'harbor');
  assert.equal(errJson.status, 503);
  assert.equal(errJson.errorCode, 'worker_error');
  assert.equal(errJson.degraded, false);
  assert.equal(errJson.cacheStatus, 'bypass');
  assert.equal(errJson.subrequests, 14);
  assert.equal(errJson.durationMs, 92);
  assert.equal(errJson.zeroHits, false);
  assert.equal(errJson.wasmError, true);

  emitStructuredDegraded({
    event: 'search.degraded',
    worker: 'ddk-viewer',
    route: '/api/search',
    catalog: 'all',
    status: 200,
    cacheStatus: 'bypass',
    durationMs: 120,
    zeroHits: true,
  });
  assert.equal(warnLines.length, 1);
  const warnJson = JSON.parse(warnLines[0]!);
  assert.equal(warnJson.event, 'search.degraded');
  assert.equal(warnJson.degraded, true);
  assert.equal(warnJson.zeroHits, true);
  assert.equal(warnJson.wasmError, false);
});

test('search-server records SEARCH_ANALYTICS and structured JSON errors across search, all-titles, graph, and WASM traps', async (t) => {
  const errorLines: string[] = [];
  const warnLines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnLines.push(args.map(String).join(' '));
  });

  const manifest = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:harbor',
    capabilities: ['sparse', 'hybrid', 'graph_neighbors'],
    planes: {
      search: [
        {
          dataset: 'vessels',
          datasetId: 'urn:vessels',
          versionId: 'v1',
          key: ['id'],
          title: 'name',
          text: ['name'],
          live: false,
        },
      ],
      graph: { nodeTables: [], edgeTypes: [] },
    },
  };
  const allTitlesManifest = {
    schemaVersion: 'fs-all-titles-superindex-v1',
    audienceScope: 'public',
    planes: { superIndex: { audienceScope: 'public' } },
  };
  const bucket: Bucket = {
    async get(key) {
      if (key === 'harbor/current.json') return { json: async () => manifest };
      if (key === 'all-titles/current.json') return { json: async () => allTitlesManifest };
      return null;
    },
  };
  const worker = searchGraphWorker({
    async searchV2(_b, _m, req) {
      if (req.query === 'boom') throw new Error('RuntimeError: unreachable');
      if (req.query === 'empty') return { rows: [], degraded: true, subrequests: 9 };
      return { rows: [{ title: 'Ship' }], degraded: false, subrequests: 3 };
    },
    async graphNeighbors() {
      return { neighbors: [], subrequests: 5 };
    },
  });

  const { binding, points } = captureAnalytics();
  const env = { ROW_SEARCH_BUCKET: bucket, SEARCH_ANALYTICS: binding };

  const okRes = await worker.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'ship', mode: 'hybrid' }),
    }),
    env,
    {},
  );
  assert.equal(okRes.status, 200);

  const superRes = await worker.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'empty' }),
    }),
    env,
    {},
  );
  assert.equal(superRes.status, 200);

  const graphRes = await worker.fetch(
    new Request('https://row-search.internal/harbor/graph/neighbors', {
      method: 'POST',
      body: JSON.stringify({ node: { dataset: 'vessels', key: ['1'] } }),
    }),
    env,
    {},
  );
  assert.equal(graphRes.status, 200);

  const trapRes = await worker.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'boom' }),
    }),
    env,
    {},
  );
  assert.equal(trapRes.status, 503);

  assert.equal(points.length, 4);
  assert.deepEqual(points[0]!.blobs?.slice(0, 6), [
    'ddk-row-search',
    'search_v2',
    'harbor',
    'bypass',
    'hybrid',
    'none',
  ]);
  assert.equal(points[0]!.doubles?.[4], 3);
  assert.equal(points[0]!.doubles?.[5], 0);
  assert.equal(points[0]!.doubles?.[6], 0);

  assert.deepEqual(points[1]!.blobs?.slice(0, 3), ['ddk-row-search', 'search_v2', 'all-titles']);
  assert.equal(points[1]!.doubles?.[5], 1); // degraded
  assert.equal(points[1]!.doubles?.[6], 1); // zeroHits
  assert.equal(warnLines.length, 1);
  assert.equal(JSON.parse(warnLines[0]!).event, 'row_search.degraded');

  assert.deepEqual(points[2]!.blobs?.slice(0, 5), [
    'ddk-row-search',
    'graph_neighbors',
    'harbor',
    'bypass',
    'neighbors',
  ]);
  assert.equal(points[2]!.doubles?.[4], 5);

  assert.equal(points[3]!.blobs?.[5], 'wasm_trap');
  assert.equal(points[3]!.doubles?.[0], 503);
  assert.equal(points[3]!.doubles?.[7], 1);
  assert.equal(errorLines.length, 1);
  assert.equal(errorLines[0]!.includes('search graph worker failed'), false);
  const trapLog = JSON.parse(errorLines[0]!);
  assert.equal(trapLog.event, 'row_search.error');
  assert.equal(trapLog.errorCode, 'wasm_trap');
  assert.equal(trapLog.wasmError, true);
  assert.equal(trapLog.status, 503);
});

test('CachedQuery MISS propagates subrequests, degraded, zeroHits, and WASM traps without double-logging', async (t) => {
  const errorLines: string[] = [];
  const warnLines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnLines.push(args.map(String).join(' '));
  });

  const pin = 'b'.repeat(64);
  const manifest = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:harbor',
    catalogSha256: pin,
    capabilities: ['sparse'],
    planes: {
      search: [
        {
          dataset: 'vessels',
          datasetId: 'urn:vessels',
          versionId: 'v1',
          key: ['id'],
          title: 'name',
          text: ['name'],
          live: false,
        },
      ],
    },
  };
  const bucket: Bucket = {
    async get(key) {
      return key === 'harbor/current.json' ? { json: async () => manifest } : null;
    },
  };
  const entrypoints = searchGraphEntrypoints({
    async searchV2(_b, _m, req) {
      if (req.query === 'trap') throw new Error('RuntimeError: unreachable');
      return { rows: [], degraded: true, subrequests: 17 };
    },
  });
  const { binding, points } = captureAnalytics();
  const env = { ROW_SEARCH_BUCKET: bucket, SEARCH_ANALYTICS: binding };
  const ctx = {
    exports: {
      CachedQuery: ({ props }: { props: CachedQueryProps }) => ({
        fetch: (req: Request) => entrypoints.cachedQueryFetch(req, env, { props }),
      }),
    },
  };

  // (a) WASM trap on MISS emits exactly 1 row_search.error log and writes wasmError=1 to SEARCH_ANALYTICS.
  const trapRes = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'trap' }),
    }),
    env,
    ctx,
  );
  assert.equal(trapRes.status, 503);
  assert.equal(trapRes.headers.get('x-row-search-cache'), 'MISS');
  assert.equal([...trapRes.headers.keys()].some((k) => k.startsWith('x-ddk-obs-')), false);
  assert.equal(errorLines.length, 1);
  const trapLog = JSON.parse(errorLines[0]!);
  assert.equal(trapLog.event, 'row_search.error');
  assert.equal(trapLog.wasmError, true);
  assert.equal(trapLog.errorCode, 'wasm_trap');
  assert.equal(points.length, 1);
  assert.equal(points[0]!.blobs?.[3], 'miss');
  assert.equal(points[0]!.blobs?.[5], 'wasm_trap');
  assert.equal(points[0]!.doubles?.[7], 1);

  // (b) Degraded 0-hit result on MISS emits 1 row_search.degraded warning and exact subrequests/flags.
  const degRes = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'empty' }),
    }),
    env,
    ctx,
  );
  assert.equal(degRes.status, 200);
  assert.equal(degRes.headers.get('x-row-search-cache'), 'MISS');
  assert.equal([...degRes.headers.keys()].some((k) => k.startsWith('x-ddk-obs-')), false);
  assert.equal(warnLines.length, 1);
  assert.equal(JSON.parse(warnLines[0]!).event, 'row_search.degraded');
  assert.equal(points.length, 2);
  assert.equal(points[1]!.blobs?.[3], 'miss');
  assert.equal(points[1]!.doubles?.[4], 17); // subrequests
  assert.equal(points[1]!.doubles?.[5], 1); // degraded
  assert.equal(points[1]!.doubles?.[6], 1); // zeroHits
});

test('/api/search and /api/graph record SEARCH_ANALYTICS metrics and structured 5xx error logs', async (t) => {
  const errorLines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });
  const snapshot = {
    id: 'harbor',
    title: 'Harbor',
    audience: 'public' as const,
    identity: { catalogSha256: 'a'.repeat(64) },
    catalog: {
      id: 'urn:harbor',
      version: '1',
      project: { id: 'Harbor', version: '1' },
      audience: 'public' as const,
      datasets: [{ id: 'urn:vessels', alias: 'vessels' }],
      identities: [],
      versions: [],
      representations: [],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
      extensions: {},
    },
    report: { status: 'unknown' },
  };
  const { binding, points } = captureAnalytics();
  let failSearch = false;
  let failGraph = false;
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      catalogService: {
        list: async () => ({ catalogs: [snapshot], unavailable: [] }),
        snapshot: async () => snapshot as never,
        searchSnapshot: async () => snapshot as never,
        companion: async () => new Uint8Array(),
        read: async () => ({}),
        query: async () => ({}),
        sql: async () => ({}),
        evidence: async () => ({}),
        impact: async () => ({}),
      },
      searchEngine: {
        isConfigured: () => true,
        catalogs: async () => ({}),
        search: async () => {
          if (failSearch) {
            throw Object.assign(new Error('RuntimeError: unreachable'), {
              status: 503,
              code: 'search_unavailable',
            });
          }
          return { results: [], degraded: false };
        },
        facets: async () => ({}),
        record: async () => ({}),
      },
      graphQuery: {
        isConfigured: () => true,
        neighbors: async () => {
          if (failGraph) {
            throw Object.assign(new Error('graph backend unavailable'), {
              status: 503,
              code: 'search_unavailable',
            });
          }
          return { neighbors: [{ id: 'n1' }] };
        },
        paths: async () => ({ paths: [] }),
      },
    }),
  );
  const locals = { runtime: { env: { DDK_VIEWER_AUDIENCE: 'public', SEARCH_ANALYTICS: binding } } };

  const searchUrl = new URL('https://viewer.example/api/search?catalogId=harbor&q=boat');
  const sOk = await (searchGet({ request: new Request(searchUrl), url: searchUrl, locals } as never) as Promise<Response>);
  assert.equal(sOk.status, 200);

  const gReq = new Request('https://viewer.example/api/graph', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      catalogId: 'harbor',
      action: 'neighbors',
      node: { dataset: 'vessels', key: ['1'] },
    }),
  });
  const gOk = await (graphPost({ request: gReq, url: new URL(gReq.url), locals } as never) as Promise<Response>);
  assert.equal(gOk.status, 200);

  failSearch = true;
  const sErr = await (searchGet({ request: new Request(searchUrl), url: searchUrl, locals } as never) as Promise<Response>);
  assert.equal(sErr.status, 503);

  failGraph = true;
  const gErrReq = new Request('https://viewer.example/api/graph', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      catalogId: 'harbor',
      action: 'neighbors',
      node: { dataset: 'vessels', key: ['1'] },
    }),
  });
  const gErr = await (graphPost({ request: gErrReq, url: new URL(gErrReq.url), locals } as never) as Promise<Response>);
  assert.equal(gErr.status, 503);

  assert.equal(points.length, 4);
  assert.deepEqual(points[0]!.blobs?.slice(0, 5), [
    'ddk-viewer',
    '/api/search',
    'harbor',
    'bypass',
    'sparse',
  ]);
  assert.equal(points[0]!.doubles?.[6], 1); // zeroHits
  assert.deepEqual(points[1]!.blobs?.slice(0, 5), [
    'ddk-viewer',
    '/api/graph',
    'harbor',
    'bypass',
    'neighbors',
  ]);
  assert.equal(points[2]!.doubles?.[0], 503);
  assert.equal(points[2]!.doubles?.[7], 1); // wasmError
  assert.equal(points[3]!.blobs?.[1], '/api/graph');
  assert.equal(points[3]!.doubles?.[0], 503);
  assert.equal(errorLines.length, 2);
  assert.equal(JSON.parse(errorLines[0]!).event, 'search.error');
  assert.equal(JSON.parse(errorLines[1]!).event, 'graph.error');
});

test('tail worker ignores healthy traffic, deduplicates storms, redacts secrets, and validates webhook URLs', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let canceledBodies = 0;
  const handler = createTailHandler(async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(
      new ReadableStream({
        cancel() {
          canceledBodies += 1;
        },
      }),
      { status: 200 },
    );
  });

  // Planted negative controls for webhook URL validation (SSRF hardening).
  for (const rejected of [
    undefined,
    '',
    'http://alerts.example/hook',
    'https://row-search.internal/hook',
    'https://row-search.internal./hook',
    'https://localhost/hook',
    'https://localhost./hook',
    'https://foo.local/hook',
    'https://printer.home.arpa/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://192.168.1.5/hook',
    'https://198.18.0.1/hook',
    'https://224.0.0.1/hook',
    'https://255.255.255.255/hook',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:169.254.169.254]/hook',
    'https://[::127.0.0.1]/hook',
    'https://[64:ff9b::127.0.0.1]/hook',
    'https://[2002:7f00:1::]/hook',
    'https://user:pass@alerts.example/hook',
  ]) {
    assert.equal(validateWebhookUrl(rejected), undefined, `should reject ${String(rejected)}`);
  }
  assert.equal(validateWebhookUrl('https://alerts.example/hook'), 'https://alerts.example/hook');

  // Healthy traffic and bare client disconnects (`outcome: 'canceled'`) issue zero outbound requests.
  const healthyEvents: TailTraceItem[] = [
    {
      scriptName: 'ddk-viewer',
      outcome: 'ok',
      logs: [
        { level: 'info', message: ['request completed'] },
        { level: 'warn', message: [JSON.stringify({ event: 'search.degraded', status: 200 })] },
      ],
      exceptions: [],
    },
    {
      scriptName: 'ddk-viewer',
      outcome: 'canceled',
      logs: [],
      exceptions: [],
    },
  ];
  await handler(healthyEvents, { ALERT_WEBHOOK_URL: 'https://alerts.example/hook' });
  assert.equal(calls.length, 0);

  // Actionable failure batch with duplicates, secrets, CPU/memory limits, and 5xx structured log.
  const failureEvents: TailTraceItem[] = [
    {
      scriptName: 'ddk-row-search',
      outcome: 'exception',
      eventTimestamp: 1000,
      event: {
        request: {
          method: 'POST',
          url: 'https://row-search.internal/harbor/search?token=query-secret',
          headers: { authorization: 'Bearer header-secret', cookie: 'sid=cookie-secret' },
        },
        response: { status: 503 },
      },
      exceptions: [
        {
          timestamp: 1001,
          name: 'RuntimeError',
          message: 'RuntimeError: unreachable user@example.org /Users/bob/secret Bearer tok-9',
        },
      ],
    },
    {
      scriptName: 'ddk-row-search',
      outcome: 'exception',
      eventTimestamp: 2000,
      exceptions: [
        {
          timestamp: 2005,
          name: 'RuntimeError',
          message: 'RuntimeError: unreachable user@example.org /Users/bob/secret Bearer tok-9',
        },
      ],
    },
    {
      scriptName: 'ddk-row-search',
      outcome: 'exceededCpu',
      eventTimestamp: 3000,
    },
    {
      scriptName: 'ddk-viewer',
      outcome: 'exceededMemory',
      eventTimestamp: 4000,
    },
    {
      scriptName: 'ddk-viewer',
      outcome: 'exceededMemory',
      eventTimestamp: 4100,
      logs: [{ timestamp: 4101, level: 'error', message: ['worker aborted during request'] }],
    },
    {
      scriptName: 'ddk-viewer',
      outcome: 'ok',
      eventTimestamp: 5000,
      logs: [
        {
          timestamp: 5001,
          level: 'log',
          message: [
            JSON.stringify({
              event: 'search.error',
              status: 504,
              errorCode: 'search_interrupted',
              message: 'upstream timeout cookie=sid123',
            }),
          ],
        },
      ],
    },
  ];

  // Unset or invalid webhook URL is a safe no-op.
  await handler(failureEvents, {});
  await handler(failureEvents, { ALERT_WEBHOOK_URL: 'https://evil.internal/hook' });
  assert.equal(calls.length, 0);

  await handler(failureEvents, { ALERT_WEBHOOK_URL: 'https://alerts.example/hook' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://alerts.example/hook');
  assert.equal(calls[0]!.init.redirect, 'error');
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
  assert.equal(canceledBodies, 1);

  const rawBody = String(calls[0]!.init.body);
  for (const forbidden of [
    'query-secret',
    'header-secret',
    'cookie-secret',
    'user@example.org',
    '/Users/bob',
    'tok-9',
    'sid123',
  ]) {
    assert.equal(rawBody.includes(forbidden), false, `tail leaked ${forbidden}: ${rawBody}`);
  }
  const body = JSON.parse(rawBody);
  assert.equal(body.source, 'ddk-error-tail');
  assert.equal(body.totalFailures, 6);
  assert.equal(body.alerts.length, 5);

  const deduped = body.alerts.find((a: any) => a.errorName === 'RuntimeError');
  assert.equal(deduped.count, 2);
  assert.equal(deduped.firstSeenMs, 1001);
  assert.equal(deduped.lastSeenMs, 2005);
  assert.equal(deduped.wasmError, true);
  assert.equal(deduped.path, '/harbor/search');

  const memAlerts = body.alerts.filter((a: any) => a.outcome === 'exceededMemory');
  assert.equal(memAlerts.length, 2);
  assert.ok(memAlerts.every((a: any) => a.wasmError === true));

  // Alert batch cap prevents webhook flooding.
  const storm: TailTraceItem[] = Array.from({ length: 30 }, (_, i) => ({
    scriptName: 'ddk-viewer',
    outcome: 'exception',
    exceptions: [{ name: 'Error', message: `distinct failure ${i}` }],
  }));
  const collected = collectTailAlerts(storm);
  assert.equal(collected.alerts.length, 25);
  assert.equal(collected.totalFailures, 30);
  assert.equal(collected.truncatedCount, 5);

  // Webhook fetch errors never throw out of tail().
  const failing = createTailHandler(async () => {
    throw new Error('network down');
  });
  await assert.doesNotReject(() =>
    failing(failureEvents, { ALERT_WEBHOOK_URL: 'https://alerts.example/hook' }),
  );
});

test('search-server logs wrapped error.code and redacted cause without leaking into HTTP 503 body', async (t) => {
  const errorLines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });

  const manifest = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:harbor',
    capabilities: ['sparse', 'passages'],
    passages: 'harbor/passages/passage_manifest.json',
    planes: {
      search: [
        {
          dataset: 'vessels',
          datasetId: 'urn:vessels',
          versionId: 'v1',
          key: ['id'],
          title: 'name',
          text: ['name'],
          live: false,
        },
      ],
    },
  };
  const bucket: Bucket = {
    async get(key) {
      if (key === 'harbor/current.json') return { json: async () => manifest };
      return null;
    },
  };
  const worker = searchGraphWorker({
    async searchV2() {
      return { rows: [], degraded: false, subrequests: 1 };
    },
    async searchPassages(_b, _m, req) {
      if (req.query === 'wasm-trap') {
        const err = new Error('Passage assets could not be read or scored.') as Error & {
          status?: number;
          code?: string;
          problem?: string;
          cause?: unknown;
        };
        err.status = 503;
        err.code = 'search_unavailable';
        err.problem = 'broken';
        err.cause = new Error('RuntimeError: unreachable token=secret123');
        throw err;
      }
      const err = new Error('Passage assets could not be read or scored.') as Error & {
        status?: number;
        code?: string;
        problem?: string;
        cause?: unknown;
      };
      err.status = 503;
      err.code = 'search_unavailable';
      err.problem = 'broken';
      err.cause = new Error('Range GET exceeds in-flight buffer budget');
      throw err;
    },
  });

  const res1 = await worker.fetch(
    new Request('https://row-search.internal/harbor/passages/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'normal-503' }),
    }),
    { ROW_SEARCH_BUCKET: bucket },
    {},
  );
  assert.equal(res1.status, 503);
  assert.deepEqual(await res1.json(), { problem: 'broken' });

  const res2 = await worker.fetch(
    new Request('https://row-search.internal/harbor/passages/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'wasm-trap' }),
    }),
    { ROW_SEARCH_BUCKET: bucket },
    {},
  );
  assert.equal(res2.status, 503);
  assert.deepEqual(await res2.json(), { problem: 'broken' });

  assert.equal(errorLines.length, 2);
  const log1 = JSON.parse(errorLines[0]!);
  assert.equal(log1.errorCode, 'broken');
  assert.equal(log1.wasmError, false);
  assert.match(log1.message, /code=search_unavailable/);
  assert.match(log1.message, /in-flight buffer budget/);

  const log2 = JSON.parse(errorLines[1]!);
  assert.equal(log2.errorCode, 'wasm_trap');
  assert.equal(log2.wasmError, true);
  assert.match(log2.message, /code=search_unavailable/);
  assert.equal(log2.message.includes('secret123'), false, 'secret in cause must be redacted');
});

test('handleWorkerError survives null-prototype, throwing getters/toString, plain-object causes, 504 budget, and unmapped fallback', async (t) => {
  const errorLines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });

  const manifest = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:harbor',
    capabilities: ['sparse', 'passages'],
    passages: 'harbor/passages/passage_manifest.json',
    planes: {
      search: [
        {
          dataset: 'vessels',
          datasetId: 'urn:vessels',
          versionId: 'v1',
          key: ['id'],
          title: 'name',
          text: ['name'],
          live: false,
        },
      ],
    },
  };
  const bucket: Bucket = {
    async get(key) {
      if (key === 'harbor/current.json') return { json: async () => manifest };
      return null;
    },
  };
  const worker = searchGraphWorker({
    async searchV2() {
      return { rows: [], degraded: false, subrequests: 1 };
    },
    async searchPassages(_b, _m, req) {
      if (req.query === 'null-proto') {
        const nullCause = Object.create(null);
        const err = new Error('Passage assets could not be read or scored.') as Error & {
          problem?: string;
          code?: string;
          cause?: unknown;
        };
        err.problem = 'broken';
        err.code = 'search_unavailable';
        err.cause = nullCause;
        throw err;
      }
      if (req.query === 'throwing-cause') {
        const badCause = {
          [Symbol.toPrimitive]() {
            throw new Error('primitive boom');
          },
          toString() {
            throw new Error('toString boom');
          },
        };
        const err = new Error('Unmapped boom') as Error & { cause?: unknown };
        Object.defineProperty(err, 'code', {
          get() {
            throw new Error('getter boom');
          },
        });
        err.cause = badCause;
        throw err;
      }
      if (req.query === 'plain-wasm-cause') {
        const err = new Error('Unmapped boom') as Error & { cause?: unknown };
        err.cause = {
          name: 'WasmFault',
          message: 'RuntimeError: unreachable at /Users/alice/secret?token=abc',
        };
        throw err;
      }
      if (req.query === 'budget-504') {
        const err = new Error('R2RangeTransport subrequest budget exhausted (45/45)') as Error & {
          cause?: unknown;
        };
        err.cause = new Error('R2RangeTransport subrequest budget exhausted (45/45)');
        throw err;
      }
      throw Object.create(null);
    },
  });

  const post = (query: string) =>
    worker.fetch(
      new Request('https://row-search.internal/harbor/passages/search', {
        method: 'POST',
        body: JSON.stringify({ query }),
      }),
      { ROW_SEARCH_BUCKET: bucket },
      {},
    );

  const rNull = await post('null-proto');
  assert.equal(rNull.status, 503);
  assert.deepEqual(await rNull.json(), { problem: 'broken' });

  const rThrow = await post('throwing-cause');
  assert.equal(rThrow.status, 503);
  assert.deepEqual(await rThrow.json(), { problem: 'broken' });

  const rPlain = await post('plain-wasm-cause');
  assert.equal(rPlain.status, 503);
  assert.deepEqual(await rPlain.json(), { problem: 'broken' });

  const rBudget = await post('budget-504');
  assert.equal(rBudget.status, 504);
  assert.deepEqual(await rBudget.json(), { problem: 'interrupted' });

  const rRawNull = await post('raw-null-proto');
  assert.equal(rRawNull.status, 503);
  assert.deepEqual(await rRawNull.json(), { problem: 'broken' });

  assert.equal(errorLines.length, 5);
  const [lNull, lThrow, lPlain, lBudget, lRawNull] = errorLines.map((line) => JSON.parse(line));
  assert.match(lNull.message, /cause=\[unprintable\]/);
  assert.match(lThrow.message, /cause=\[unprintable\]/);
  assert.equal(lPlain.wasmError, true);
  assert.equal(lPlain.errorCode, 'wasm_trap');
  assert.match(lPlain.message, /cause=WasmFault: RuntimeError: unreachable/);
  assert.equal(lPlain.message.includes('/Users/alice'), false, 'personal path must be redacted');
  assert.equal(lPlain.message.includes('token=abc'), false, 'query token must be redacted');
  assert.equal(lBudget.errorCode, 'subrequest_budget');
  assert.equal(lBudget.message.includes('cause='), false, 'duplicate cause equal to base must be deduped');
  assert.equal(lRawNull.errorCode, 'worker_error');
  assert.equal(lRawNull.message, '[unprintable]');
});
