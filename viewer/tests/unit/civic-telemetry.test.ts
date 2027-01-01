import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse, type ParseError } from 'jsonc-parser';
import {
  classifyHostKind,
  deriveClientReferrerKind,
  initPageTelemetry,
  isTelemetryEnabled,
  itemIdOf,
  newSearchId,
  readRuntimeTelemetryConfig,
  routeTemplateOf,
  sanitizeClientFilters,
  sanitizeItemId,
  scrubDdkQuery,
  sendCivicEvent,
  trackAction,
  trackDataPerf,
  trackResultClick,
  trackSearch,
} from '../../src/lib/telemetry';
import { POST as queryPost } from '../../src/pages/api/query';
import { POST as readPost } from '../../src/pages/api/read';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import { POST as sqlPost } from '../../src/pages/api/sql';
import {
  buildCivicApiCallDataPoint,
  CIVIC_API_CALL_INDEX,
  deriveOriginReferrerKind,
  isLoopbackUrl,
  parseCrossSiteHosts,
  sanitizeCivicFilters,
  sanitizeCivicItemId,
} from '../../src/server/civic-telemetry';
import {
  createPlatformContainer,
  recordCivicApiCall,
  resolveCivicEventsBinding,
  resolveClientTelemetryConfig,
  setTestPlatformContainer,
} from '../../src/server/container';
import type {
  AnalyticsEngineDataPoint,
  AnalyticsEngineDatasetLike,
} from '../../src/server/worker-telemetry';

const TEST_SITE_URL = 'https://viewer.example.org';
const TEST_SELF_HOST = 'viewer.example.org';
const TEST_ENDPOINT = 'https://portal.example.org/api/e';
const TEST_CROSS_HOSTS_CSV = 'portal.example.org,vote.example.org,ref.example.org';
const TEST_CROSS_HOSTS = parseCrossSiteHosts(TEST_CROSS_HOSTS_CSV);

function captureAnalytics() {
  const points: AnalyticsEngineDataPoint[] = [];
  const binding: AnalyticsEngineDatasetLike = {
    writeDataPoint(point) {
      if (point) points.push(point);
    },
  };
  return { binding, points };
}

function makeSnapshot() {
  return {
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
}

test.afterEach(() => {
  setTestPlatformContainer(undefined);
});

test('wrangler.jsonc declares telemetry endpoint, cross-site hosts, and both Analytics Engine bindings', () => {
  const errors: ParseError[] = [];
  const cfg = parse(
    readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'),
    errors,
    { allowTrailingComma: true },
  ) as {
    vars?: Record<string, string>;
    analytics_engine_datasets?: Array<{ binding: string; dataset: string }>;
  };
  assert.deepEqual(errors, []);
  assert.ok(cfg.vars?.DDK_SITE_URL?.startsWith('https://'));
  assert.ok(cfg.vars?.DDK_TELEMETRY_ENDPOINT?.startsWith('https://'));
  assert.ok(parseCrossSiteHosts(cfg.vars?.DDK_TELEMETRY_CROSS_SITE_HOSTS).size >= 4);
  assert.deepEqual(cfg.analytics_engine_datasets, [
    { binding: 'SEARCH_ANALYTICS', dataset: 'ddk_search_metrics' },
    { binding: 'CIVIC_EVENTS', dataset: 'civic_product_events' },
  ]);
});

test('buildCivicApiCallDataPoint matches exact 14-blob / 6-double civic_product_events api_call schema', () => {
  const req = new Request(`${TEST_SITE_URL}/api/search?catalogId=harbor&q=sensitive+query`, {
    headers: { Origin: 'https://portal.example.org' },
  });
  Object.defineProperty(req, 'cf', { value: { colo: 'IAD' }, configurable: true });

  const point = buildCivicApiCallDataPoint(
    {
      surface: 'api_search',
      routeTemplate: '/api/search',
      itemId: 'harbor/vessels',
      enginePath: 'ddk-row-search',
      status: 'ok',
      filters: 'catalog=harbor',
      request: req,
      latencyMs: 42.6,
      resultCount: 17,
      bytes: 2048,
      httpStatus: 200,
    },
    { selfHost: TEST_SELF_HOST, crossSiteHosts: TEST_CROSS_HOSTS },
  );

  assert.deepEqual(point.indexes, [CIVIC_API_CALL_INDEX]);
  assert.equal(point.indexes?.[0], 'ddk:api_call');
  assert.equal(point.blobs?.length, 14);
  assert.deepEqual(point.blobs, [
    'api_call',
    'ddk',
    'api_search',
    '/api/search',
    'harbor/vessels',
    '',
    'ddk-row-search',
    '',
    '',
    'ok',
    '',
    'catalog=harbor',
    'cross_site:portal.example.org',
    'IAD',
  ]);
  assert.equal(point.doubles?.length, 6);
  assert.deepEqual(point.doubles, [43, 17, 0, 2048, 200, 1]);
});

test('deriveOriginReferrerKind classifies configured cross-site hosts, internal, external, IP, and direct callers', () => {
  const opts = { selfHost: TEST_SELF_HOST, crossSiteHosts: TEST_CROSS_HOSTS };
  assert.equal(
    deriveOriginReferrerKind('https://portal.example.org', null, opts),
    'cross_site:portal.example.org',
  );
  assert.equal(
    deriveOriginReferrerKind('https://www.portal.example.org', null, opts),
    'cross_site:portal.example.org',
  );
  assert.equal(
    deriveOriginReferrerKind('https://vote.example.org', null, opts),
    'cross_site:vote.example.org',
  );
  assert.equal(
    deriveOriginReferrerKind('https://ref.example.org', null, opts),
    'cross_site:ref.example.org',
  );
  assert.equal(deriveOriginReferrerKind(TEST_SITE_URL, null, opts), 'internal');
  assert.equal(
    deriveOriginReferrerKind('https://outside.example.net', null, opts),
    'external:outside.example.net',
  );
  assert.equal(deriveOriginReferrerKind('https://203.0.113.42', null, opts), 'external:other');
  assert.equal(
    deriveOriginReferrerKind(null, `${TEST_SITE_URL}/find?q=private_query`, opts),
    'internal',
  );
  assert.equal(
    deriveOriginReferrerKind(null, 'https://vote.example.org/elections?state=NC', opts),
    'cross_site:vote.example.org',
  );
  assert.equal(deriveOriginReferrerKind(null, null, opts), 'direct');
  assert.equal(deriveOriginReferrerKind('null', null, opts), 'direct');
  // Malformed hostnames (leading dot, double dot, single label, leading hyphen) fail closed.
  assert.equal(deriveOriginReferrerKind('https://singlelabel', null, opts), 'external:other');
  assert.equal(deriveOriginReferrerKind('https://a..b.example', null, opts), 'external:other');
  assert.equal(deriveOriginReferrerKind('https://-bad.example', null, opts), 'external:other');
});

test('server and client dot/slash/hostname helpers finish 50k adversarial inputs well under 20ms (no ReDoS)', () => {
  const dots50k = '.'.repeat(50_000) + 'a';
  const slashes50k = '/'.repeat(50_000) + 'a';
  const trailingDots50k = 'example.org' + '.'.repeat(50_000);
  const trailingSlashes50k = '/find' + '/'.repeat(50_000);
  const opts = { selfHost: TEST_SELF_HOST, crossSiteHosts: TEST_CROSS_HOSTS };
  const clientCfg = { prodHost: TEST_SELF_HOST, crossSiteHosts: TEST_CROSS_HOSTS };

  const start = performance.now();
  assert.equal(classifyHostKind(dots50k, clientCfg), 'external:other');
  assert.equal(classifyHostKind(trailingDots50k, clientCfg), 'external:example.org');
  assert.equal(routeTemplateOf(slashes50k), '/other');
  assert.equal(routeTemplateOf(trailingSlashes50k), '/find');
  assert.equal(scrubDdkQuery(`https://${dots50k}/path`), '[redacted]');
  assert.equal(scrubDdkQuery('https://.leading.example/x'), '[redacted]');
  assert.equal(scrubDdkQuery('https://a..b.example/x'), '[redacted]');
  assert.equal(deriveOriginReferrerKind(`https://${dots50k}`, null, opts), 'external:other');
  assert.equal(
    deriveOriginReferrerKind(`https://${trailingDots50k}`, null, opts),
    'external:example.org',
  );
  assert.equal(isLoopbackUrl(`http://${dots50k}`), false);
  assert.equal(parseCrossSiteHosts(dots50k).size, 0);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 20, `50k dot/slash helpers took ${elapsedMs.toFixed(2)}ms (budget 20ms)`);
});

test('strict safe-identifier validation rejects URLs, emails, and SSNs in item_id and filters while keeping valid IDs', async () => {
  // Valid IDs and URN segments stay intact.
  assert.equal(sanitizeCivicItemId('eavs-clc/urn:vessels'), 'eavs-clc/urn:vessels');
  assert.equal(sanitizeItemId('eavs-clc/urn:vessels'), 'eavs-clc/urn:vessels');
  assert.equal(
    itemIdOf(new URLSearchParams('catalog=eavs-clc&dataset=urn:vessels')),
    'eavs-clc/urn:vessels',
  );
  assert.equal(
    sanitizeCivicFilters('catalog=eavs-clc&rows_only=1'),
    'catalog=eavs-clc&rows_only=1',
  );
  assert.equal(
    sanitizeClientFilters('catalog=eavs-clc&rows_only=1'),
    'catalog=eavs-clc&rows_only=1',
  );

  // Poisoned URLs, emails, SSNs, spaces, and path traversal are dropped.
  assert.equal(
    itemIdOf(new URLSearchParams('catalog=https://evil.example/tok?a=1&dataset=alice@example.org')),
    '',
  );
  for (const unsafe of [
    'https://evil.example/tok?a=1',
    'alice@example.org',
    '123-45-6789',
    '123456789',
    'harbor/a/b',
    'harbor/has space',
    'harbor/..',
    'harbor/foo#frag',
  ]) {
    assert.equal(sanitizeCivicItemId(unsafe), '', `server itemId allowed ${unsafe}`);
    assert.equal(sanitizeItemId(unsafe), '', `client itemId allowed ${unsafe}`);
  }
  assert.equal(
    sanitizeCivicFilters('catalog=https://evil.example/tok?a=1&user=alice@example.org&rows_only=1'),
    'rows_only=1',
  );
  assert.equal(
    sanitizeClientFilters(
      'catalog=https://evil.example/tok?a=1&user=alice@example.org&rows_only=1',
    ),
    'rows_only=1',
  );

  // Server data point builder strips poisoned itemId and filters while preserving valid ones.
  const cleanPoint = buildCivicApiCallDataPoint({
    surface: 'api_read',
    routeTemplate: '/api/read',
    itemId: 'eavs-clc/urn:vessels',
    enginePath: 'r2-shard',
    status: 'ok',
    filters: 'catalog=eavs-clc',
    httpStatus: 200,
  });
  assert.equal(cleanPoint.blobs?.[4], 'eavs-clc/urn:vessels');
  assert.equal(cleanPoint.blobs?.[11], 'catalog=eavs-clc');

  const poisonedPoint = buildCivicApiCallDataPoint({
    surface: 'api_read',
    routeTemplate: '/api/read',
    itemId: 'https://evil.example/tok?a=1',
    enginePath: 'r2-shard',
    status: 'error',
    filters: 'catalog=alice@example.org',
    httpStatus: 400,
  });
  assert.equal(poisonedPoint.blobs?.[4], '');
  assert.equal(poisonedPoint.blobs?.[11], '');

  // Route-level negative controls: /api/search, /api/query, /api/sql, /api/read drop poisoned identifiers.
  const civicEvents = captureAnalytics();
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      catalogService: {
        list: async () => ({ catalogs: [], unavailable: [] }),
        snapshot: async () => {
          throw Object.assign(new Error('not found'), { status: 404, code: 'catalog_not_found' });
        },
        companion: async () => new Uint8Array(),
        query: async () => ({ status: 'ok', rows: [], columns: [] }),
        sql: async () => ({ status: 'ok', rows: [], columns: [] }),
        read: async () => ({ status: 'ok', rows: [], columns: [] }),
        evidence: async () => ({}),
        impact: async () => ({}),
      },
      searchEngine: {
        isConfigured: () => true,
        catalogs: async () => ({}),
        search: async () => ({ results: [] }),
        facets: async () => ({}),
        record: async () => ({}),
      },
    }),
  );
  const publicLocals = {
    runtime: {
      env: {
        DDK_VIEWER_AUDIENCE: 'public',
        DDK_SITE_URL: TEST_SITE_URL,
        CIVIC_EVENTS: civicEvents.binding,
      },
    },
  };

  const badSearchUrl = new URL(
    `${TEST_SITE_URL}/api/search?catalogId=${encodeURIComponent('https://evil.example/tok?a=1')}&dataset=${encodeURIComponent('alice@example.org')}`,
  );
  await (searchGet({
    request: new Request(badSearchUrl),
    url: badSearchUrl,
    locals: publicLocals,
  } as never) as Promise<Response>);
  await (queryPost({
    request: new Request(`${TEST_SITE_URL}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        catalogId: 'https://evil.example/tok?a=1',
        recipeId: 'alice@example.org',
      }),
    }),
    locals: publicLocals,
  } as never) as Promise<Response>);
  await (sqlPost({
    request: new Request(`${TEST_SITE_URL}/api/sql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ catalogId: 'alice@example.org', sql: 'SELECT 1' }),
    }),
    locals: publicLocals,
  } as never) as Promise<Response>);
  await (readPost({
    request: new Request(`${TEST_SITE_URL}/api/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        catalogId: 'https://evil.example/tok?a=1',
        datasetId: 'alice@example.org',
      }),
    }),
    locals: publicLocals,
  } as never) as Promise<Response>);

  assert.equal(civicEvents.points.length, 4);
  for (const pt of civicEvents.points) {
    assert.equal(pt.blobs?.[4], '');
    assert.equal(pt.blobs?.[11], '');
    const raw = JSON.stringify(pt);
    assert.equal(raw.includes('evil.example'), false);
    assert.equal(raw.includes('alice@example.org'), false);
  }
});

test('isLoopbackUrl rejects localhost with trailing dots, 127.0.0.0/8, 0.0.0.0, ::1, and IPv4-mapped loopback', () => {
  for (const loopbackUrl of [
    'http://localhost:4321/api/search',
    'http://localhost.:4321/api/search',
    'http://127.0.0.1:4321/api/query',
    'http://127.0.0.2/api/query',
    'http://127.255.255.254/api/read',
    'http://0.0.0.0:4321/api/sql',
    'http://[::1]:4321/api/query',
    'http://[::ffff:127.0.0.1]:4321/api/query',
  ]) {
    assert.equal(isLoopbackUrl(loopbackUrl), true, loopbackUrl);
  }
  assert.equal(isLoopbackUrl(`${TEST_SITE_URL}/api/search`), false);
});

test('resolveCivicEventsBinding, resolveClientTelemetryConfig, and recordCivicApiCall fail closed outside public audience', async () => {
  const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
  const prevEndpoint = process.env.DDK_TELEMETRY_ENDPOINT;
  const prevSiteUrl = process.env.DDK_SITE_URL;
  try {
    const { binding, points } = captureAnalytics();
    const baseEvent = {
      surface: 'api_query' as const,
      routeTemplate: '/api/query' as const,
      itemId: 'harbor/q1',
      enginePath: 'ddk-query' as const,
      status: 'ok' as const,
      filters: 'catalog=harbor',
      request: new Request(`${TEST_SITE_URL}/api/query`),
      latencyMs: 12,
      resultCount: 3,
      bytes: 128,
      httpStatus: 200,
    };

    // 1. Fail closed when workerEnv omits DDK_VIEWER_AUDIENCE even if process.env is public.
    process.env.DDK_VIEWER_AUDIENCE = 'public';
    assert.equal(
      await resolveCivicEventsBinding({ runtime: { env: { CIVIC_EVENTS: binding } } }),
      undefined,
    );
    await recordCivicApiCall({ runtime: { env: { CIVIC_EVENTS: binding } } }, baseEvent);
    assert.equal(points.length, 0);

    // 2. Fail closed on local, internal, and non-public worker audiences.
    for (const audience of ['local', 'internal', 'private', '']) {
      assert.equal(
        await resolveCivicEventsBinding({
          runtime: { env: { DDK_VIEWER_AUDIENCE: audience, CIVIC_EVENTS: binding } },
        }),
        undefined,
        `audience=${audience}`,
      );
      assert.equal(
        await resolveClientTelemetryConfig({
          runtime: {
            env: {
              DDK_VIEWER_AUDIENCE: audience,
              DDK_SITE_URL: TEST_SITE_URL,
              DDK_TELEMETRY_ENDPOINT: TEST_ENDPOINT,
            },
          },
        }),
        undefined,
        `client config audience=${audience}`,
      );
      await recordCivicApiCall(
        { runtime: { env: { DDK_VIEWER_AUDIENCE: audience, CIVIC_EVENTS: binding } } },
        baseEvent,
      );
    }
    assert.equal(points.length, 0);

    // 3. Client config also rejects missing, HTTP, loopback, or .internal endpoints/site URLs.
    assert.equal(
      await resolveClientTelemetryConfig({
        runtime: {
          env: {
            DDK_VIEWER_AUDIENCE: 'public',
            DDK_SITE_URL: TEST_SITE_URL,
            DDK_TELEMETRY_ENDPOINT: 'http://portal.example.org/api/e',
          },
        },
      }),
      undefined,
    );
    assert.equal(
      await resolveClientTelemetryConfig({
        runtime: {
          env: {
            DDK_VIEWER_AUDIENCE: 'public',
            DDK_SITE_URL: 'http://localhost:4321',
            DDK_TELEMETRY_ENDPOINT: TEST_ENDPOINT,
          },
        },
      }),
      undefined,
    );
    assert.deepEqual(
      await resolveClientTelemetryConfig({
        runtime: {
          env: {
            DDK_VIEWER_AUDIENCE: 'public',
            DDK_SITE_URL: TEST_SITE_URL,
            DDK_TELEMETRY_ENDPOINT: TEST_ENDPOINT,
            DDK_TELEMETRY_CROSS_SITE_HOSTS: TEST_CROSS_HOSTS_CSV,
          },
        },
      }),
      {
        endpoint: TEST_ENDPOINT,
        prodHost: TEST_SELF_HOST,
        crossSiteHosts: ['portal.example.org', 'vote.example.org', 'ref.example.org'],
      },
    );

    // 4. Loopback request URLs are strictly disabled even in public audience.
    for (const loopbackUrl of [
      'http://127.0.0.1:4321/api/query',
      'http://127.0.0.2/api/query',
      'http://localhost.:4321/api/query',
      'http://0.0.0.0:4321/api/query',
      'http://[::1]:4321/api/query',
    ]) {
      await recordCivicApiCall(
        { runtime: { env: { DDK_VIEWER_AUDIENCE: 'public', CIVIC_EVENTS: binding } } },
        { ...baseEvent, request: new Request(loopbackUrl) },
      );
    }
    assert.equal(points.length, 0);

    // 5. Unbound env and Astro v6 throwing runtime getter never throw.
    delete process.env.DDK_VIEWER_AUDIENCE;
    await assert.doesNotReject(() =>
      recordCivicApiCall(
        {
          get runtime() {
            throw new Error('Astro.locals.runtime removed');
          },
        },
        baseEvent,
      ),
    );
    await assert.doesNotReject(() =>
      recordCivicApiCall({ runtime: { env: { DDK_VIEWER_AUDIENCE: 'public' } } }, baseEvent),
    );

    // 6. Throwing analytics sink never breaks caller.
    await assert.doesNotReject(() =>
      recordCivicApiCall(
        {
          runtime: {
            env: {
              DDK_VIEWER_AUDIENCE: 'public',
              CIVIC_EVENTS: {
                writeDataPoint() {
                  throw new Error('AE sink failed');
                },
              },
            },
          },
        },
        baseEvent,
      ),
    );

    // 7. Explicit public non-loopback call records exact api_call row.
    const publicLocals = {
      runtime: {
        env: {
          DDK_VIEWER_AUDIENCE: 'public',
          DDK_SITE_URL: TEST_SITE_URL,
          DDK_TELEMETRY_CROSS_SITE_HOSTS: TEST_CROSS_HOSTS_CSV,
          CIVIC_EVENTS: binding,
        },
      },
    };
    assert.equal(await resolveCivicEventsBinding(publicLocals), binding);
    await recordCivicApiCall(publicLocals, baseEvent);
    assert.equal(points.length, 1);
    assert.equal(points[0]!.blobs?.[0], 'api_call');
    assert.equal(points[0]!.indexes?.[0], 'ddk:api_call');
  } finally {
    if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
    if (prevEndpoint === undefined) delete process.env.DDK_TELEMETRY_ENDPOINT;
    else process.env.DDK_TELEMETRY_ENDPOINT = prevEndpoint;
    if (prevSiteUrl === undefined) delete process.env.DDK_SITE_URL;
    else process.env.DDK_SITE_URL = prevSiteUrl;
  }
});

test('/api/search GET & POST preserve SEARCH_ANALYTICS and write api_call to CIVIC_EVENTS without query text', async () => {
  const snapshot = makeSnapshot();
  const searchMetrics = captureAnalytics();
  const civicEvents = captureAnalytics();
  let mode: 'ok' | 'zero' | 'degraded' | 'error' = 'ok';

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
          if (mode === 'error') {
            throw Object.assign(new Error('backend down'), {
              status: 503,
              code: 'search_unavailable',
            });
          }
          if (mode === 'zero') return { results: [], degraded: false };
          if (mode === 'degraded') return { results: [{ title: 'Partial' }], degraded: true };
          return { results: [{ title: 'A' }, { title: 'B' }], degraded: false };
        },
        facets: async () => ({}),
        record: async () => ({}),
      },
    }),
  );

  const locals = {
    runtime: {
      env: {
        DDK_VIEWER_AUDIENCE: 'public',
        DDK_SITE_URL: TEST_SITE_URL,
        DDK_TELEMETRY_CROSS_SITE_HOSTS: TEST_CROSS_HOSTS_CSV,
        SEARCH_ANALYTICS: searchMetrics.binding,
        CIVIC_EVENTS: civicEvents.binding,
      },
    },
  };

  const getUrl = new URL(
    `${TEST_SITE_URL}/api/search?catalogId=harbor&dataset=vessels&q=secret_citizen_term`,
  );
  const getReq = new Request(getUrl, { headers: { Origin: 'https://portal.example.org' } });
  const rOk = await (searchGet({
    request: getReq,
    url: getUrl,
    locals,
  } as never) as Promise<Response>);
  assert.equal(rOk.status, 200);

  mode = 'zero';
  const postReq = new Request(`${TEST_SITE_URL}/api/search`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Origin: 'https://vote.example.org',
    },
    body: JSON.stringify({ catalogId: 'harbor', query: 'another_raw_query' }),
  });
  const rZero = await (searchPost({
    request: postReq,
    url: new URL(postReq.url),
    locals,
  } as never) as Promise<Response>);
  assert.equal(rZero.status, 200);

  mode = 'degraded';
  const rDeg = await (searchGet({
    request: new Request(getUrl, { headers: { Origin: 'https://ref.example.org' } }),
    url: getUrl,
    locals,
  } as never) as Promise<Response>);
  assert.equal(rDeg.status, 200);

  mode = 'error';
  const rErr = await (searchGet({
    request: new Request(getUrl),
    url: getUrl,
    locals,
  } as never) as Promise<Response>);
  assert.equal(rErr.status, 503);

  assert.equal(searchMetrics.points.length, 4);
  assert.equal(civicEvents.points.length, 4);

  for (const pt of civicEvents.points) {
    assert.equal(pt.indexes?.[0], 'ddk:api_call');
    assert.equal(pt.blobs?.[0], 'api_call');
    assert.equal(pt.blobs?.[1], 'ddk');
    assert.equal(pt.blobs?.[2], 'api_search');
    assert.equal(pt.blobs?.[3], '/api/search');
    assert.equal(pt.blobs?.[5], '');
    assert.equal(pt.blobs?.[6], 'ddk-row-search');
    assert.equal(pt.blobs?.[11], 'catalog=harbor');
    const serialized = JSON.stringify(pt);
    assert.equal(serialized.includes('secret_citizen_term'), false);
    assert.equal(serialized.includes('another_raw_query'), false);
  }

  assert.equal(civicEvents.points[0]!.blobs?.[4], 'harbor/vessels');
  assert.equal(civicEvents.points[0]!.blobs?.[9], 'ok');
  assert.equal(civicEvents.points[0]!.blobs?.[12], 'cross_site:portal.example.org');
  assert.equal(civicEvents.points[0]!.doubles?.[1], 2);
  assert.ok((civicEvents.points[0]!.doubles?.[3] ?? 0) > 0);
  assert.equal(civicEvents.points[0]!.doubles?.[4], 200);

  assert.equal(civicEvents.points[1]!.blobs?.[9], 'zero');
  assert.equal(civicEvents.points[1]!.blobs?.[12], 'cross_site:vote.example.org');
  assert.equal(civicEvents.points[1]!.doubles?.[1], 0);

  assert.equal(civicEvents.points[2]!.blobs?.[9], 'degraded');
  assert.equal(civicEvents.points[2]!.blobs?.[12], 'cross_site:ref.example.org');

  assert.equal(civicEvents.points[3]!.blobs?.[9], 'error');
  assert.equal(civicEvents.points[3]!.blobs?.[12], 'direct');
  assert.equal(civicEvents.points[3]!.doubles?.[4], 503);
});

test('/api/query, /api/sql, and /api/read record api_call metrics and respect local audience disable', async () => {
  const civicEvents = captureAnalytics();
  setTestPlatformContainer(
    createPlatformContainer({
      provider: 'cloudflare',
      catalogService: {
        list: async () => ({ catalogs: [], unavailable: [] }),
        snapshot: async () => makeSnapshot() as never,
        companion: async () => new Uint8Array(),
        query: async () => ({ status: 'ok', rows: [{ a: 1 }, { a: 2 }], columns: ['a'] }),
        sql: async () => ({ status: 'ok', rows: [], columns: ['x'] }),
        read: async () => ({
          status: 'ok',
          rows: [{ id: '1' }],
          columns: ['id'],
          returned: 1,
        }),
        evidence: async () => ({}),
        impact: async () => ({}),
      },
    }),
  );

  const publicLocals = {
    runtime: {
      env: {
        DDK_VIEWER_AUDIENCE: 'public',
        DDK_SITE_URL: TEST_SITE_URL,
        DDK_TELEMETRY_CROSS_SITE_HOSTS: TEST_CROSS_HOSTS_CSV,
        CIVIC_EVENTS: civicEvents.binding,
      },
    },
  };
  const localLocals = {
    runtime: { env: { DDK_VIEWER_AUDIENCE: 'local', CIVIC_EVENTS: civicEvents.binding } },
  };

  const qRes = await (queryPost({
    request: new Request(`${TEST_SITE_URL}/api/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: TEST_SITE_URL },
      body: JSON.stringify({ catalogId: 'harbor', recipeId: 'top_vessels' }),
    }),
    locals: publicLocals,
  } as never) as Promise<Response>);
  assert.equal(qRes.status, 200);

  const sqlRes = await (sqlPost({
    request: new Request(`${TEST_SITE_URL}/api/sql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://portal.example.org' },
      body: JSON.stringify({ catalogId: 'harbor', sql: 'SELECT secret_col FROM vessels' }),
    }),
    locals: publicLocals,
  } as never) as Promise<Response>);
  assert.equal(sqlRes.status, 200);

  const readRes = await (readPost({
    request: new Request(`${TEST_SITE_URL}/api/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://outside.example.net' },
      body: JSON.stringify({ catalogId: 'harbor', datasetId: 'urn:vessels' }),
    }),
    locals: publicLocals,
  } as never) as Promise<Response>);
  assert.equal(readRes.status, 200);

  const localRead = await (readPost({
    request: new Request(`${TEST_SITE_URL}/api/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ catalogId: 'harbor', datasetId: 'urn:vessels' }),
    }),
    locals: localLocals,
  } as never) as Promise<Response>);
  assert.equal(localRead.status, 200);

  assert.equal(civicEvents.points.length, 3);

  assert.deepEqual(civicEvents.points[0]!.blobs?.slice(0, 7), [
    'api_call',
    'ddk',
    'api_query',
    '/api/query',
    'harbor/top_vessels',
    '',
    'ddk-query',
  ]);
  assert.equal(civicEvents.points[0]!.blobs?.[9], 'ok');
  assert.equal(civicEvents.points[0]!.blobs?.[12], 'internal');
  assert.equal(civicEvents.points[0]!.doubles?.[1], 2);

  assert.deepEqual(civicEvents.points[1]!.blobs?.slice(0, 7), [
    'api_call',
    'ddk',
    'api_sql',
    '/api/sql',
    'harbor',
    '',
    'ddk-sql',
  ]);
  assert.equal(civicEvents.points[1]!.blobs?.[9], 'zero');
  assert.equal(civicEvents.points[1]!.blobs?.[12], 'cross_site:portal.example.org');
  assert.equal(JSON.stringify(civicEvents.points[1]).includes('secret_col'), false);

  assert.deepEqual(civicEvents.points[2]!.blobs?.slice(0, 7), [
    'api_call',
    'ddk',
    'api_read',
    '/api/read',
    'harbor/urn:vessels',
    '',
    'r2-shard',
  ]);
  assert.equal(civicEvents.points[2]!.blobs?.[9], 'ok');
  assert.equal(civicEvents.points[2]!.blobs?.[12], 'external:outside.example.net');
  assert.equal(civicEvents.points[2]!.doubles?.[1], 1);
  assert.ok((civicEvents.points[2]!.doubles?.[3] ?? 0) > 0);
});

test('scrubDdkQuery scrubs URLs, ZIPs, emails, bare/dashed SSNs, phones, streets, preserves civic queries, and avoids ReDoS', () => {
  assert.equal(
    scrubDdkQuery('https://user:pass@example.org/private/doc?token=abc#sec'),
    'url:example.org',
  );
  assert.equal(scrubDdkQuery('Check http://203.0.113.7/internal'), '[redacted]');

  assert.equal(scrubDdkQuery('20001'), 'zip:200xx');
  assert.equal(scrubDdkQuery('20001-1234'), 'zip:200xx');
  assert.equal(scrubDdkQuery('20001 1234'), 'zip:200xx');
  assert.equal(scrubDdkQuery('zip=94107'), 'zip=941xx');
  assert.equal(scrubDdkQuery('precinct 20001-1234'), 'precinct zip:200xx');

  assert.equal(scrubDdkQuery('contact alice.smith@example.org'), 'contact [redacted]');
  assert.equal(scrubDdkQuery('ssn 123-45-6789'), 'ssn [redacted]');
  assert.equal(scrubDdkQuery('123456789'), '[redacted]');
  assert.equal(scrubDdkQuery('id 123456789'), 'id [redacted]');
  assert.equal(scrubDdkQuery('call (202) 555-0199 now'), 'call [redacted] now');
  assert.equal(scrubDdkQuery('call 2025550199'), 'call [redacted]');
  assert.equal(scrubDdkQuery('1600 Pennsylvania Ave'), '[redacted]');
  assert.equal(scrubDdkQuery('123 Main St'), '[redacted]');

  for (const preserved of [
    '42 u.s.c. 7401',
    'hr 7866',
    's 123',
    '40 cfr 60',
    'p.l. 117-58',
    '2024 polling place',
    '2024 supreme court',
    '2024 voter registration drive',
  ]) {
    assert.equal(scrubDdkQuery(preserved), preserved, `civic query altered: ${preserved}`);
  }

  const longQuery = 'election '.repeat(30);
  assert.ok(scrubDdkQuery(longQuery).length <= 120);

  // ReDoS regression: 20k-char adversarial inputs finish well under 20 ms.
  const redosStart = performance.now();
  scrubDdkQuery('a@' + 'a.'.repeat(10_000) + '!');
  scrubDdkQuery('123 ' + 'main '.repeat(4_000) + 'ave');
  scrubDdkQuery('9'.repeat(20_000));
  assert.ok(performance.now() - redosStart < 20, 'scrubDdkQuery exceeded 20ms ReDoS budget');
});

test('routeTemplateOf, itemIdOf, and host classifiers avoid leaking raw queries or private paths', () => {
  assert.equal(routeTemplateOf('/'), '/');
  assert.equal(routeTemplateOf('/find/'), '/find');
  assert.equal(routeTemplateOf('/dataset'), '/dataset');
  assert.equal(routeTemplateOf('/how-it-works'), '/how-it-works');
  assert.equal(routeTemplateOf('/unknown/secret-slug'), '/other');

  assert.equal(
    itemIdOf(new URLSearchParams('catalog=harbor&dataset=vessels&q=private_word&sql=SELECT+1')),
    'harbor/vessels',
  );
  assert.equal(itemIdOf(new URLSearchParams('q=only_query&ask=question')), '');

  const cfg = { prodHost: TEST_SELF_HOST, crossSiteHosts: TEST_CROSS_HOSTS };
  assert.equal(classifyHostKind(TEST_SELF_HOST, cfg), 'internal');
  assert.equal(classifyHostKind('portal.example.org', cfg), 'cross_site:portal.example.org');
  assert.equal(classifyHostKind('www.portal.example.org', cfg), 'cross_site:portal.example.org');
  assert.equal(classifyHostKind('vote.example.org', cfg), 'cross_site:vote.example.org');
  assert.equal(classifyHostKind('ref.example.org', cfg), 'cross_site:ref.example.org');
  assert.equal(classifyHostKind('outside.example.net', cfg), 'external:outside.example.net');
  assert.equal(classifyHostKind('192.0.2.10', cfg), 'external:other');
  assert.equal(
    deriveClientReferrerKind('https://portal.example.org/bills?q=secret', cfg),
    'cross_site:portal.example.org',
  );
  assert.equal(deriveClientReferrerKind('', cfg), 'direct');
});

test('client telemetry strictly gates on configured host/attributes, links search_id to result_click, and fails silently', (t) => {
  const winDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const docDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const errorCalls: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorCalls.push(args);
  });

  const sent: Array<{ url: string; body: string }> = [];
  const installBrowserEnv = (
    hostname: string,
    pathname = '/find',
    search = '',
    referrer = '',
    dataset: Record<string, string | undefined> = {
      ddkTelemetryEndpoint: TEST_ENDPOINT,
      ddkTelemetryHost: TEST_SELF_HOST,
      ddkTelemetryCrossHosts: TEST_CROSS_HOSTS_CSV,
    },
  ) => {
    Object.defineProperty(globalThis, 'window', {
      value: {
        location: {
          hostname,
          pathname,
          search,
          href: `https://${hostname}${pathname}${search}`,
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        sendBeacon(url: string, data: BodyInit) {
          sent.push({ url, body: String(data) });
          return true;
        },
      },
      configurable: true,
      writable: true,
    });
    const listeners = new Map<string, Array<(event: { target: unknown }) => void>>();
    Object.defineProperty(globalThis, 'document', {
      value: {
        referrer,
        documentElement: { dataset },
        addEventListener(type: string, fn: (event: { target: unknown }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
      },
      configurable: true,
      writable: true,
    });
    return listeners;
  };

  try {
    // Disabled on SSR (no window/document).
    assert.equal(isTelemetryEnabled(), false);
    assert.equal(sendCivicEvent({ event: 'view_open' }), false);

    // Disabled when HTML telemetry attributes are absent (local audience / unconfigured deployment).
    installBrowserEnv(TEST_SELF_HOST, '/find', '', '', {});
    assert.equal(readRuntimeTelemetryConfig(), undefined);
    assert.equal(isTelemetryEnabled(), false);
    assert.equal(sendCivicEvent({ event: 'view_open' }), false);

    // Disabled on localhost, loopback, preview hosts, and lookalike hosts even with attributes present.
    for (const blockedHost of [
      'localhost',
      '127.0.0.1',
      '[::1]',
      'viewer-preview.pages.dev',
      `evil-${TEST_SELF_HOST}`,
      `${TEST_SELF_HOST}.evil.test`,
    ]) {
      installBrowserEnv(blockedHost);
      assert.equal(isTelemetryEnabled(), false, blockedHost);
      assert.equal(
        trackSearch({
          query: 'roll call votes',
          searchId: newSearchId(),
          latencyMs: 50,
          resultCount: 5,
          status: 'ok',
        }),
        false,
      );
    }
    assert.equal(sent.length, 0);

    // Enabled ONLY when attributes are valid AND hostname matches configured prodHost.
    const listeners = installBrowserEnv(
      TEST_SELF_HOST,
      '/dataset',
      '?catalog=harbor&dataset=vessels',
      'https://portal.example.org/search?q=hr+7866',
    );
    assert.equal(isTelemetryEnabled(), true);

    // initPageTelemetry emits exactly ONE view_open even if invoked twice.
    initPageTelemetry();
    initPageTelemetry();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, TEST_ENDPOINT);
    assert.deepEqual(JSON.parse(sent[0]!.body), {
      event: 'view_open',
      surface: 'dataset',
      route_template: '/dataset',
      item_id: 'harbor/vessels',
      referrer_kind: 'cross_site:portal.example.org',
      status: 'ok',
    });

    // Delegated click handlers: cross-site link, external source link, internal no-op, Explore with AI.
    const clickHandlers = listeners.get('click') ?? [];
    assert.equal(clickHandlers.length, 1);
    const fireClick = (attrs: { exploreAi?: boolean; href?: string }) => {
      const target = {
        closest(selector: string) {
          if (selector === '[data-explore-ai]') return attrs.exploreAi ? {} : null;
          if (selector === 'a[href]') {
            return attrs.href ? { getAttribute: () => attrs.href } : null;
          }
          return null;
        },
      };
      for (const fn of clickHandlers) fn({ target });
    };

    fireClick({ href: 'https://vote.example.org/states/nc' });
    fireClick({ href: 'https://outside.example.net/bill/119/hr-7866' });
    fireClick({ href: `${TEST_SITE_URL}/table?catalog=harbor&dataset=vessels` });
    fireClick({ exploreAi: true });

    assert.equal(sent.length, 4);
    assert.deepEqual(JSON.parse(sent[1]!.body), {
      event: 'action',
      surface: 'dataset',
      route_template: '/dataset',
      item_id: 'harbor/vessels',
      action_name: 'cross_site',
      status: 'ok',
      referrer_kind: 'cross_site:vote.example.org',
    });
    assert.deepEqual(JSON.parse(sent[2]!.body), {
      event: 'action',
      surface: 'dataset',
      route_template: '/dataset',
      item_id: 'harbor/vessels',
      action_name: 'outbound_source',
      status: 'ok',
      referrer_kind: 'external:outside.example.net',
    });
    assert.deepEqual(JSON.parse(sent[3]!.body), {
      event: 'action',
      surface: 'dataset',
      route_template: '/dataset',
      item_id: 'harbor/vessels',
      action_name: 'ask_ai_open',
      status: 'ok',
    });

    // Shared ephemeral search_id correlates settled search -> dataset click & row click.
    const sid = newSearchId();
    assert.match(sid, /^[A-Za-z0-9-]{4,16}$/);
    assert.equal(
      trackSearch({
        query: '42 U.S.C. 7401',
        searchId: sid,
        latencyMs: 184.4,
        resultCount: 12,
        status: 'ok',
        filters: 'catalog=harbor',
      }),
      true,
    );
    assert.equal(
      trackResultClick({
        searchId: sid,
        itemId: 'harbor/laws',
        resultKind: 'dataset',
        rank: 1,
      }),
      true,
    );
    assert.equal(
      trackResultClick({
        searchId: sid,
        itemId: 'harbor/statutes',
        resultKind: 'row',
        rank: 3,
      }),
      true,
    );

    const searchPayload = JSON.parse(sent[4]!.body);
    const datasetClickPayload = JSON.parse(sent[5]!.body);
    const rowClickPayload = JSON.parse(sent[6]!.body);
    assert.deepEqual(searchPayload, {
      event: 'search',
      surface: 'find',
      route_template: '/find',
      query_norm: '42 u.s.c. 7401',
      engine_path: 'ddk-search',
      status: 'ok',
      search_id: sid,
      filters: 'catalog=harbor',
      latency_ms: 184,
      result_count: 12,
    });
    assert.equal(datasetClickPayload.event, 'result_click');
    assert.equal(datasetClickPayload.search_id, sid);
    assert.equal(datasetClickPayload.result_kind, 'dataset');
    assert.equal(datasetClickPayload.rank, 1);
    assert.equal(rowClickPayload.event, 'result_click');
    assert.equal(rowClickPayload.search_id, sid);
    assert.equal(rowClickPayload.result_kind, 'row');
    assert.equal(rowClickPayload.rank, 3);

    // Action & data_perf helpers (export_csv, duckdb-wasm).
    assert.equal(
      trackAction({
        surface: 'export',
        routeTemplate: '/table',
        itemId: 'harbor/vessels',
        actionName: 'export_csv',
        resultCount: 500,
        bytes: 40_960,
      }),
      true,
    );
    assert.equal(
      trackDataPerf({
        surface: 'ask',
        routeTemplate: '/ask',
        itemId: 'harbor/vessels',
        enginePath: 'duckdb-wasm',
        status: 'ok',
        latencyMs: 312.7,
        resultCount: 25,
        bytes: 120_000,
      }),
      true,
    );
    assert.equal(JSON.parse(sent[7]!.body).action_name, 'export_csv');
    assert.equal(JSON.parse(sent[8]!.body).engine_path, 'duckdb-wasm');
    assert.equal(JSON.parse(sent[8]!.body).latency_ms, 313);

    // Central sendCivicEvent guard strips unsafe item_id and filters while keeping valid URN IDs.
    assert.equal(
      sendCivicEvent({
        event: 'view_open',
        item_id: 'https://evil.example/tok?a=1',
        filters: 'catalog=alice@example.org',
      }),
      true,
    );
    assert.deepEqual(JSON.parse(sent[9]!.body), { event: 'view_open' });
    assert.equal(
      sendCivicEvent({
        event: 'view_open',
        item_id: 'eavs-clc/urn:vessels',
        filters: 'catalog=eavs-clc&rows_only=1',
      }),
      true,
    );
    assert.deepEqual(JSON.parse(sent[10]!.body), {
      event: 'view_open',
      item_id: 'eavs-clc/urn:vessels',
      filters: 'catalog=eavs-clc&rows_only=1',
    });

    // Throwing sendBeacon fails silently with zero console.error noise.
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        sendBeacon() {
          throw new Error('beacon blocked');
        },
      },
      configurable: true,
      writable: true,
    });
    assert.equal(sendCivicEvent({ event: 'view_open' }), false);
    assert.equal(errorCalls.length, 0);
  } finally {
    if (winDesc) Object.defineProperty(globalThis, 'window', winDesc);
    else delete (globalThis as { window?: unknown }).window;
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc);
    else delete (globalThis as { navigator?: unknown }).navigator;
    if (docDesc) Object.defineProperty(globalThis, 'document', docDesc);
    else delete (globalThis as { document?: unknown }).document;
  }
});
