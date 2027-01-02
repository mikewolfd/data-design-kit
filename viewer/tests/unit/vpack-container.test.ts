/** Unit tests for `ddk-vpack-container` config schema, fail-closed gateway, and `200 ms` R2 failover. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv';
import { parse, type ParseError } from 'jsonc-parser';
import {
  resolveVpackContainerTimeoutMs,
  tryVpackContainerAcceleration,
  VPACK_CONTAINER_DEFAULT_TIMEOUT_MS,
  VPACK_CONTAINER_MAX_TIMEOUT_MS,
  VPACK_CONTAINER_MIN_TIMEOUT_MS,
  type VpackContainerBinding,
} from '../../search-server/container-accelerator';
import {
  searchGraphEntrypoints,
  type Bucket,
  type CachedQueryProps,
  type Env,
} from '../../search-server/serve';
import { createVpackContainerGateway } from '../../vpack-container/gateway';

const shaA = 'a'.repeat(64);
const shaB = 'b'.repeat(64);
const shaC = 'c'.repeat(64);

function readJsonc(relativePath: string): Record<string, unknown> {
  const file = new URL(relativePath, import.meta.url);
  const errors: ParseError[] = [];
  const parsed = parse(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true }) as Record<
    string,
    unknown
  >;
  assert.deepEqual(errors, [], `JSONC parse errors in ${relativePath}`);
  return parsed;
}

function makeFakeEdgeCache<T>(handler: (request: Request, props: T) => Promise<Response>) {
  const store = new Map<string, Response>();
  let originCalls = 0;
  return {
    get originCalls() {
      return originCalls;
    },
    get size() {
      return store.size;
    },
    async fetch(request: Request, props: T): Promise<Response> {
      const key = `${request.method} ${request.url}`;
      const hit = store.get(key);
      if (hit) {
        const headers = new Headers(hit.headers);
        headers.set('cf-cache-status', 'HIT');
        return new Response(hit.clone().body, { status: hit.status, headers });
      }
      originCalls += 1;
      const res = await handler(request, props);
      const cc = res.headers.get('cache-control') ?? '';
      if (res.status === 200 && /\bpublic\b/i.test(cc) && !/\bno-store\b/i.test(cc)) {
        store.set(key, res.clone());
      }
      const headers = new Headers(res.headers);
      headers.set('cf-cache-status', 'MISS');
      return new Response(res.body, { status: res.status, headers });
    },
  };
}

const harborSearchTable = {
  dataset: 'vessels',
  datasetId: 'urn:vessels',
  versionId: 'v1',
  key: ['id'],
  title: 'name',
  text: ['name'],
  index: shaB,
  rows: 10,
  long: 0,
};

function catalogManifest(extra: Record<string, unknown> = {}) {
  return {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog: 'urn:harbor',
    catalogSha256: shaA,
    capabilities: ['sparse', 'hybrid', 'graph_neighbors', 'graph_paths'],
    planes: {
      search: [harborSearchTable],
      graph: {
        index: shaC,
        nodes: 10,
        edges: 12,
        nodeTables: [],
        edgeTypes: [],
      },
    },
    ...extra,
  };
}

function allTitlesManifest(extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 'fs-all-titles-superindex-v1',
    audienceScope: 'public',
    releaseDigest: shaB,
    planes: { superIndex: { audienceScope: 'public' } },
    ...extra,
  };
}

function makeBucket(entries: Record<string, unknown>): Bucket {
  return {
    async get(key) {
      if (!Object.hasOwn(entries, key)) return null;
      const value = entries[key];
      return { json: async () => value };
    },
  };
}

test('vpack-container wrangler.jsonc validates cleanly against Wrangler config-schema.json', () => {
  const schemaPath = new URL('../../node_modules/wrangler/config-schema.json', import.meta.url);
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
  const validate = ajv.compile(schema);
  const cfg = readJsonc('../../vpack-container/wrangler.jsonc');

  const valid = validate(cfg);
  assert.equal(valid, true, `Schema errors: ${JSON.stringify(validate.errors, null, 2)}`);

  assert.equal(cfg.name, 'ddk-vpack-container');
  assert.equal(cfg.workers_dev, false);
  assert.equal(cfg.preview_urls, false);
  assert.equal(cfg.keep_vars, true);
  assert.deepEqual(cfg.placement, { region: 'aws:us-east-1' });
  assert.equal(cfg.upload_source_maps, true);
  const obs = cfg.observability as Record<string, any>;
  assert.equal(obs.enabled, true);
  assert.equal(obs.redact_query_string, true);
  assert.equal(obs.logs?.enabled, true);
  assert.equal(obs.traces?.enabled, true);

  assert.deepEqual(cfg.r2_buckets, [
    { binding: 'ROW_SEARCH_BUCKET', bucket_name: 'ddk-row-search' },
  ]);
  const containers = cfg.containers as Array<Record<string, any>>;
  assert.equal(containers.length, 1);
  assert.equal(containers[0]!.class_name, 'VpackContainer');
  assert.ok(containers[0]!.max_instances >= 1 && containers[0]!.max_instances <= 2);
  assert.deepEqual(containers[0]!.constraints, { regions: ['ENAM'] });
  assert.deepEqual(cfg.durable_objects, {
    bindings: [{ name: 'VPACK_CONTAINER', class_name: 'VpackContainer' }],
  });
  assert.deepEqual(cfg.migrations, [{ tag: 'v1', new_sqlite_classes: ['VpackContainer'] }]);

  // Stage 4a zero-container burn-in: search-server keeps VPACK_CONTAINER bound for instant rollback,
  // disables VPACK_CONTAINER_ENABLED="false", and retains VPACK_CONTAINER_TIMEOUT_MS="900".
  const rowSearchCfg = readJsonc('../../search-server/wrangler.jsonc');
  assert.equal((rowSearchCfg.vars as Record<string, unknown>).VPACK_CONTAINER_ENABLED, 'false');
  assert.equal((rowSearchCfg.vars as Record<string, unknown>).VPACK_CONTAINER_TIMEOUT_MS, '900');
});

test('vpack-container gateway enforces fail-closed audience/pin gates, strips sensitive headers, and routes /v1/ddk/* & /healthz', async () => {
  const seen: Array<{ url: string; method: string; headers: Headers; body: string; target: string }> =
    [];
  let randomCalls = 0;
  const recordTarget = (name: string) => ({
    async fetch(request: Request): Promise<Response> {
      seen.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: request.method === 'POST' ? await request.text() : '',
        target: name,
      });
      if (new URL(request.url).pathname === '/healthz') {
        return Response.json({ ok: true, status: 'ready' });
      }
      return Response.json(
        {
          schema_version: 'ddk-search-graph-v2',
          catalog: 'all-titles',
          rows: [{ title: 'OK' }],
        },
        { headers: { 'x-ddk-catalog-sha256': shaA } },
      );
    },
  });

  const gateway = createVpackContainerGateway({
    getContainerByName: (name) => recordTarget(name),
    getRandomContainer: async (poolSize) => {
      randomCalls += 1;
      return recordTarget(`pool-${poolSize}`);
    },
  });

  // Negative controls: non-public env, header, query, and body NEVER reach container.
  for (const [req, env] of [
    [
      new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
        method: 'POST',
        headers: { 'x-ddk-catalog-sha256': shaA },
        body: JSON.stringify({ query: 'medicaid' }),
      }),
      { AUDIENCE_SCOPE: 'enclave_private' },
    ],
    [
      new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
        method: 'POST',
        headers: { 'x-ddk-catalog-sha256': shaA, 'x-audience-scope': 'enclave_private' },
        body: JSON.stringify({ query: 'medicaid' }),
      }),
      { AUDIENCE_SCOPE: 'public' },
    ],
    [
      new Request('https://vpack-container.internal/v1/ddk/all-titles/search?audienceScope=local', {
        method: 'POST',
        headers: { 'x-ddk-catalog-sha256': shaA },
        body: JSON.stringify({ query: 'medicaid' }),
      }),
      {},
    ],
    [
      new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
        method: 'POST',
        headers: { 'x-ddk-catalog-sha256': shaA },
        body: JSON.stringify({ query: 'medicaid', audienceScope: 'enclave_private' }),
      }),
      {},
    ],
  ] as const) {
    const res = await gateway(req, env);
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  }
  assert.equal(seen.length, 0);

  // Missing or malformed pin fails closed with 400 before touching container.
  assert.equal(
    (
      await gateway(
        new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
          method: 'POST',
          body: JSON.stringify({ query: 'medicaid' }),
        }),
        {},
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await gateway(
        new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
          method: 'POST',
          headers: { 'x-ddk-catalog-sha256': 'not-a-sha' },
          body: JSON.stringify({ query: 'medicaid' }),
        }),
        {},
      )
    ).status,
    400,
  );
  // Unknown route -> 404; invalid/reserved catalog slugs -> 400; wrong method -> 405.
  assert.equal(
    (await gateway(new Request('https://vpack-container.internal/v1/ddk/all-titles/facets'), {}))
      .status,
    404,
  );
  for (const badSlug of [
    'page',
    'passage',
    'search',
    'docs',
    'all',
    'default',
    '%252e%252e',
    'a.b',
    '1bad',
    'a'.repeat(45),
  ]) {
    const res = await gateway(
      new Request(`https://vpack-container.internal/v1/ddk/${badSlug}/search`, {
        method: 'POST',
        headers: { 'x-ddk-catalog-sha256': shaA },
        body: JSON.stringify({ query: 'medicaid' }),
      }),
      {},
    );
    assert.equal(res.status, 400, `expected 400 for bad/reserved slug '${badSlug}'`);
  }
  // '..' and '%2e%2e' are collapsed by WHATWG URL to /v1/search and still rejected (404, 0 container calls).
  for (const traversal of ['..', '%2e%2e']) {
    assert.equal(
      (
        await gateway(
          new Request(`https://vpack-container.internal/v1/ddk/${traversal}/search`, {
            method: 'POST',
            headers: { 'x-ddk-catalog-sha256': shaA },
            body: JSON.stringify({ query: 'medicaid' }),
          }),
          {},
        )
      ).status,
      404,
      traversal,
    );
  }
  assert.equal(
    (
      await gateway(
        new Request('https://vpack-container.internal/v1/ddk/all-titles/search', { method: 'GET' }),
        {},
      )
    ).status,
    405,
  );
  assert.equal(seen.length, 0);

  // Valid production catalog slugs all pass gateway validation.
  for (const goodSlug of [
    'all-titles',
    'spicygov',
    'eavs-clc',
    'congressional-tech',
    'refspec',
    'spicyentities',
    'spicyregs',
  ]) {
    const res = await gateway(
      new Request(`https://vpack-container.internal/v1/ddk/${goodSlug}/capabilities`, {
        method: 'GET',
        headers: { 'x-ddk-catalog-sha256': shaA },
      }),
      {},
    );
    assert.equal(res.status, 200, `expected 200 for valid slug '${goodSlug}'`);
  }
  seen.length = 0;

  // Valid /healthz and /v1/ddk/* forward with sanitized headers (Authorization/Cookie stripped).
  const healthRes = await gateway(
    new Request('https://vpack-container.internal/healthz', { method: 'GET' }),
    {},
  );
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('cache-control'), 'no-store');
  assert.equal(seen[0]!.url, 'http://vpack-container/healthz');
  assert.equal(seen[0]!.target, 'vpack-0');

  const okRes = await gateway(
    new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
      method: 'POST',
      headers: {
        'x-ddk-catalog-sha256': `sha256:${shaA.toUpperCase()}`,
        authorization: 'Bearer secret-token',
        cookie: 'sid=secret-cookie',
        'x-custom-pii': 'nope',
      },
      body: JSON.stringify({ query: 'medicaid', mode: 'hybrid' }),
    }),
    { VPACK_CONTAINER_POOL_SIZE: '2' },
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('x-ddk-catalog-sha256'), shaA);
  assert.equal(okRes.headers.get('cache-control'), 'no-store');
  assert.equal(randomCalls, 1);
  assert.equal(seen[1]!.target, 'pool-2');
  assert.equal(seen[1]!.url, 'http://vpack-container/all-titles/search');
  assert.equal(seen[1]!.headers.get('authorization'), null);
  assert.equal(seen[1]!.headers.get('cookie'), null);
  assert.equal(seen[1]!.headers.get('x-custom-pii'), null);
  assert.equal(seen[1]!.headers.get('x-audience-scope'), 'public');
  assert.equal(seen[1]!.headers.get('x-ddk-catalog-sha256'), shaA);

  // Gateway must NOT synthesize x-ddk-catalog-sha256 when upstream omits it.
  const noHeaderGateway = createVpackContainerGateway({
    getContainerByName: () => ({
      fetch: async () =>
        Response.json({ schema_version: 'ddk-search-graph-v2', catalog: 'all-titles', rows: [] }),
    }),
    getRandomContainer: async () => {
      throw new Error('unused');
    },
  });
  const noHeaderRes = await noHeaderGateway(
    new Request('https://vpack-container.internal/v1/ddk/all-titles/search', {
      method: 'POST',
      headers: { 'x-ddk-catalog-sha256': shaA },
      body: JSON.stringify({ query: 'medicaid' }),
    }),
    {},
  );
  assert.equal(noHeaderRes.status, 200);
  assert.equal(noHeaderRes.headers.get('x-ddk-catalog-sha256'), null);

  // Conflicting response x-ddk-catalog-sha256 from container fails closed with 409 and cancels body.
  let conflictCanceled = false;
  const conflictGateway = createVpackContainerGateway({
    getContainerByName: () => ({
      fetch: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              conflictCanceled = true;
            },
          }),
          { status: 200, headers: { 'x-ddk-catalog-sha256': shaB } },
        ),
    }),
    getRandomContainer: async () => {
      throw new Error('unused');
    },
  });
  const conflictRes = await conflictGateway(
    new Request('https://vpack-container.internal/v1/ddk/all-titles/capabilities', {
      method: 'GET',
      headers: { 'x-ddk-catalog-sha256': shaA },
    }),
    {},
  );
  assert.equal(conflictRes.status, 409);
  await Promise.resolve();
  assert.equal(conflictCanceled, true);
});

test('happy path: VPACK_CONTAINER_ENABLED=true accelerates search_v2 and all-titles with CachedQuery reuse, while graph and unsupported modes stay on R2', async () => {
  const bucket = makeBucket({
    'harbor/current.json': catalogManifest(),
    'multi/current.json': catalogManifest({
      catalog: 'urn:multi',
      planes: {
        search: [
          harborSearchTable,
          { ...harborSearchTable, dataset: 'ports', datasetId: 'urn:ports' },
        ],
      },
    }),
    'all-titles/current.json': allTitlesManifest(),
  });
  let r2Calls = 0;
  const containerCalls: Array<{ path: string; pin: string | null; scope: string | null }> = [];
  const container: VpackContainerBinding = {
    async fetch(req) {
      const request = req instanceof Request ? req : new Request(req);
      const url = new URL(request.url);
      const pin = request.headers.get('x-ddk-catalog-sha256');
      containerCalls.push({
        path: url.pathname,
        pin,
        scope: request.headers.get('x-audience-scope'),
      });
      if (url.pathname === '/v1/ddk/harbor/search') {
        return Response.json(
          {
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:harbor',
            catalogSha256: shaA,
            tables: [harborSearchTable],
            rows: [{ dataset: 'vessels', key: ['1'], title: 'Fast Vessel' }],
            more: false,
            unread: false,
            degraded: false,
            subrequests: 0,
          },
          { headers: { 'x-ddk-catalog-sha256': shaA } },
        );
      }
      if (url.pathname === '/v1/ddk/all-titles/search') {
        return Response.json(
          {
            schema_version: 'ddk-search-graph-v2',
            catalog: 'all-titles',
            releaseDigest: shaB,
            rows: [{ dataset: 'bills', pk: { id: '2' }, title: 'Super Title Hit' }],
            more: false,
            unread: false,
            degraded: false,
            subrequests: 0,
          },
          { headers: { 'x-ddk-catalog-sha256': shaB } },
        );
      }
      return new Response(null, { status: 404 });
    },
  };

  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse', 'hybrid', 'graph_neighbors', 'graph_paths'],
    searchV2: async () => {
      r2Calls += 1;
      return { rows: [{ title: 'R2 Fallback' }], degraded: false };
    },
    graphNeighbors: async () => {
      r2Calls += 1;
      return { neighbors: [{ dataset: 'vessels', key: ['2'] }] };
    },
    graphPaths: async () => {
      r2Calls += 1;
      return { paths: [] };
    },
  });
  const env: Env = {
    ROW_SEARCH_BUCKET: bucket,
    VPACK_CONTAINER: container,
    VPACK_CONTAINER_ENABLED: 'true',
  };
  const queryCache = makeFakeEdgeCache<CachedQueryProps>((request, props) =>
    entrypoints.cachedQueryFetch(request, env, { props }),
  );
  const ctx = {
    exports: {
      CachedQuery: ({ props }: { props: CachedQueryProps }) => ({
        fetch: (req: Request) => queryCache.fetch(req, props),
      }),
    },
  };

  const t0 = performance.now();
  const s1 = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      headers: { 'x-ddk-catalog-sha256': shaA },
      body: JSON.stringify({ query: 'vessel', mode: 'sparse', dataset: 'vessels' }),
    }),
    env,
    ctx,
  );
  const s1Body = (await s1.json()) as Record<string, any>;
  const s1Elapsed = performance.now() - t0;
  assert.equal(s1.status, 200);
  assert.ok(s1Elapsed < 200, `expected <200ms accelerated search, got ${s1Elapsed.toFixed(2)}ms`);
  assert.equal(s1.headers.get('x-row-search-accelerator'), 'vpack-container');
  assert.equal(s1.headers.get('x-row-search-cache'), 'MISS');
  assert.equal(s1Body.rows[0].title, 'Fast Vessel');

  // Repeat hits CachedQuery without touching either the container or R2 engine.
  const s1Hit = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      headers: { 'x-ddk-catalog-sha256': shaA },
      body: JSON.stringify({ query: 'vessel', mode: 'sparse', dataset: 'vessels' }),
    }),
    env,
    ctx,
  );
  assert.equal(s1Hit.status, 200);
  assert.equal(s1Hit.headers.get('x-row-search-cache'), 'HIT');
  assert.equal(s1Hit.headers.get('x-row-search-accelerator'), 'vpack-container');
  assert.equal(containerCalls.length, 1);

  const at = await entrypoints.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'medicaid', mode: 'hybrid' }),
    }),
    env,
    ctx,
  );
  const atBody = (await at.json()) as Record<string, any>;
  assert.equal(at.status, 200);
  assert.equal(at.headers.get('x-row-search-accelerator'), 'vpack-container');
  assert.equal(atBody.rows[0].title, 'Super Title Hit');
  assert.equal(r2Calls, 0);

  // Negative controls: graph_neighbors, graph_paths, searchMode:'literal', non-all-titles hybrid,
  // and multi-table omitted dataset MUST stay on R2 (0 extra container calls).
  for (const [path, body] of [
    ['/harbor/graph/neighbors', { node: { dataset: 'vessels', key: ['1'] } }],
    ['/harbor/graph/paths', { start: { dataset: 'vessels', key: ['1'] } }],
    ['/harbor/search', { query: 'vessel', mode: 'sparse', searchMode: 'literal', dataset: 'vessels' }],
    ['/harbor/search', { query: 'vessel', mode: 'hybrid', dataset: 'vessels' }],
    ['/multi/search', { query: 'vessel', mode: 'sparse' }],
  ] as const) {
    const res = await entrypoints.fetch(
      new Request(`https://row-search.internal${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-row-search-accelerator'), null, path);
  }
  assert.equal(r2Calls, 5);
  assert.deepEqual(containerCalls, [
    { path: '/v1/ddk/harbor/search', pin: shaA, scope: 'public' },
    { path: '/v1/ddk/all-titles/search', pin: shaB, scope: 'public' },
  ]);
});

test('200 ms failover negative control: hanging fetch and hanging body abort, cancel streams, release timers, and fall back to R2 200 OK', async (t) => {
  const warnLines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnLines.push(args.map(String).join(' '));
  });
  assert.equal(VPACK_CONTAINER_DEFAULT_TIMEOUT_MS, 200);

  // (a) Container hangs past 200 ms on fetch(); abort signal fires and late response stream is canceled.
  let abortFired = false;
  let lateStreamCanceled = false;
  let containerCalls = 0;
  let r2Calls = 0;
  const hangingContainer: VpackContainerBinding = {
    fetch(_req, init) {
      containerCalls += 1;
      return new Promise<Response>((resolve) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            abortFired = true;
            // Even if a buggy transport resolves late after abort, its stream must be canceled.
            resolve(
              new Response(
                new ReadableStream({
                  cancel() {
                    lateStreamCanceled = true;
                  },
                }),
                { status: 200 },
              ),
            );
          },
          { once: true },
        );
      });
    },
  };
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async () => {
      r2Calls += 1;
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:harbor',
        rows: [{ title: 'R2 Recovered' }],
        degraded: false,
        unread: false,
        subrequests: 2,
      };
    },
  });
  const env: Env = {
    ROW_SEARCH_BUCKET: makeBucket({ 'harbor/current.json': catalogManifest() }),
    VPACK_CONTAINER: hangingContainer,
    VPACK_CONTAINER_ENABLED: 'true',
  };

  const t0 = performance.now();
  const res = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'private-query-words', mode: 'sparse', dataset: 'vessels' }),
    }),
    env,
    {},
  );
  const elapsed = performance.now() - t0;
  const body = (await res.json()) as Record<string, any>;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(res.status, 200);
  assert.equal(body.rows[0].title, 'R2 Recovered');
  assert.equal(res.headers.get('x-row-search-accelerator'), 'r2-fallback');
  assert.equal(res.headers.get('x-row-search-accelerator-fallback'), 'timeout');
  assert.equal(containerCalls, 1, 'must fail over in 0 extra retries');
  assert.equal(r2Calls, 1);
  assert.equal(abortFired, true);
  assert.equal(lateStreamCanceled, true);
  assert.ok(elapsed >= 180 && elapsed < 350, `expected ~200ms timeout, got ${elapsed.toFixed(1)}ms`);
  assert.equal(warnLines.length, 1);
  assert.equal(warnLines[0]!.includes('private-query-words'), false, 'fallback log must omit query PII');
  const warnJson = JSON.parse(warnLines[0]!);
  assert.equal(warnJson.event, 'row_search.accelerator_fallback');
  assert.equal(warnJson.reason, 'timeout');

  // (b) Container returns 200 headers immediately, then body stream hangs -> reader canceled and times out.
  let bodyCanceled = false;
  const stalledBodyContainer: VpackContainerBinding = {
    async fetch() {
      return new Response(
        new ReadableStream({
          start() {
            // Never enqueues or closes.
          },
          cancel() {
            bodyCanceled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  };
  const stalledResult = await tryVpackContainerAcceleration({
    env: { VPACK_CONTAINER: stalledBodyContainer, VPACK_CONTAINER_ENABLED: 'true' },
    route: 'search_v2',
    catalogName: 'harbor',
    manifest: catalogManifest(),
    body: { query: 'test' },
    shaPin: shaA,
    options: { timeoutMs: 25 },
  });
  assert.equal(stalledResult.kind, 'fallback');
  if (stalledResult.kind === 'fallback') assert.equal(stalledResult.reason, 'timeout');
  assert.equal(bodyCanceled, true);
});

test('fail-closed security negative controls & fallback matrix (enclave_private, pin mismatch, malformed JSON, 5xx, 409, default-off)', async (t) => {
  const warnLines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnLines.push(args.map(String).join(' '));
  });

  let containerCalls = 0;
  let r2Calls = 0;
  let nextResponse: () => Response | Promise<Response> = () =>
    Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:harbor',
      rows: [{ title: 'OK' }],
    });
  const container: VpackContainerBinding = {
    async fetch() {
      containerCalls += 1;
      return nextResponse();
    },
  };
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async () => {
      r2Calls += 1;
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:harbor',
        rows: [{ title: 'R2 Safe' }],
        degraded: false,
        unread: false,
      };
    },
  });
  const bucket = makeBucket({
    'harbor/current.json': catalogManifest(),
    'secret/current.json': catalogManifest({ catalog: 'urn:secret', audienceScope: 'enclave_private' }),
  });

  // 1. Default-off flag (`false` and unset): 0 container calls.
  for (const flag of [undefined, 'false', '1']) {
    const res = await entrypoints.fetch(
      new Request('https://row-search.internal/harbor/search', {
        method: 'POST',
        body: JSON.stringify({ query: 'ship' }),
      }),
      { ROW_SEARCH_BUCKET: bucket, VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: flag },
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-row-search-accelerator'), null);
  }
  assert.equal(containerCalls, 0);
  assert.equal(r2Calls, 3);

  // 2. Non-public request body / header / manifest: 403 disclosure_refused, 0 container calls.
  const enabledEnv: Env = {
    ROW_SEARCH_BUCKET: bucket,
    VPACK_CONTAINER: container,
    VPACK_CONTAINER_ENABLED: 'true',
  };
  for (const req of [
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'ship', audienceScope: 'enclave_private' }),
    }),
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      headers: { 'x-audience-scope': 'enclave_private' },
      body: JSON.stringify({ query: 'ship' }),
    }),
    new Request('https://row-search.internal/secret/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'ship' }),
    }),
  ]) {
    const res = await entrypoints.fetch(req, enabledEnv, {});
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  }
  assert.equal(containerCalls, 0);

  // 3. Container returns 200 containing `enclave_private` -> fails closed with 403 (never returns data or falls back).
  nextResponse = () =>
    Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:harbor',
      audienceScope: 'enclave_private',
      rows: [{ title: 'LEAK' }],
    });
  const r2Before = r2Calls;
  const leakRes = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'ship' }),
    }),
    enabledEnv,
    {},
  );
  assert.equal(leakRes.status, 403);
  assert.equal(r2Calls, r2Before);

  // 4. Fallback matrix: 503, 409, network error, bad JSON, wrong catalog, mismatched pin header/body, degraded -> R2 200 OK.
  const cases: Array<[string, () => Response | Promise<Response>]> = [
    ['http_5xx', () => new Response('boom', { status: 503 })],
    ['http_409', () => Response.json({ problem: 'missing' }, { status: 409 })],
    [
      'network_error',
      () => {
        throw new Error('connection reset');
      },
    ],
    ['invalid_json', () => new Response('{bad-json', { status: 200 })],
    [
      'catalog_mismatch',
      () =>
        Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'harbor',
          tables: [harborSearchTable],
          rows: [{ dataset: 'vessels', key: ['1'], title: 'BareSlugRejected' }],
        }),
    ],
    [
      'invalid_schema',
      () =>
        Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:harbor',
          tables: ['vessels'],
          rows: [{ dataset: 'vessels', key: ['1'], title: 'BareStringTable' }],
        }),
    ],
    [
      'invalid_schema',
      () =>
        Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:harbor',
          tables: [harborSearchTable],
          rows: [{ title: 'MissingDatasetAndKey' }],
        }),
    ],
    [
      'pin_mismatch',
      () =>
        Response.json(
          {
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:harbor',
            catalogSha256: shaC,
            tables: [harborSearchTable],
            rows: [{ dataset: 'vessels', key: ['1'], title: 'Stale' }],
          },
          { headers: { 'x-ddk-catalog-sha256': shaA } },
        ),
    ],
    [
      'pin_mismatch',
      () =>
        Response.json(
          {
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:harbor',
            tables: [harborSearchTable],
            rows: [{ dataset: 'vessels', key: ['1'], title: 'StaleHeader' }],
          },
          { headers: { 'x-ddk-catalog-sha256': shaC } },
        ),
    ],
    [
      'invalid_schema',
      () =>
        Response.json({
          schema_version: 'wrong-v1',
          catalog: 'urn:harbor',
          tables: [harborSearchTable],
          rows: [],
        }),
    ],
    [
      'degraded_response',
      () =>
        Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:harbor',
          tables: [harborSearchTable],
          rows: [],
          degraded: true,
        }),
    ],
  ];

  for (const [expectedReason, responder] of cases) {
    nextResponse = responder;
    const beforeContainer: number = containerCalls;
    const beforeR2: number = r2Calls;
    const res = await entrypoints.fetch(
      new Request('https://row-search.internal/harbor/search', {
        method: 'POST',
        body: JSON.stringify({ query: 'ship' }),
      }),
      enabledEnv,
      {},
    );
    assert.equal(res.status, 200, expectedReason);
    assert.equal(res.headers.get('x-row-search-accelerator'), 'r2-fallback', expectedReason);
    assert.equal(
      res.headers.get('x-row-search-accelerator-fallback'),
      expectedReason,
      expectedReason,
    );
    assert.equal(containerCalls, beforeContainer + 1, `${expectedReason} must do 0 retries`);
    assert.equal(r2Calls, beforeR2 + 1, `${expectedReason} must fall back to R2`);
  }
  assert.equal(warnLines.length, cases.length);
});

test('fs-43ba: H6 card fields pass through vpack-container and Worker JS cleanly while unsafe/oversized values are stripped', async () => {
  const validH6Row = {
    dataset: 'federal-register',
    pk: { document_number: '2025-14600' },
    title: 'SNF Payment Rule',
    excerpt: 'FY 2026 SNF payment update.',
    stage: 'Final Rule',
    agency: 'CMS',
    date: '2025-08-01',
    updatedAt: '2026-01-10',
    asOfDate: '2025-07-01',
    dateKind: 'published',
    link: 'https://www.federalregister.gov/d/2025-14600',
  };
  const unsafeH6Row = {
    dataset: 'federal-register',
    pk: { document_number: '2025-14601' },
    title: 'Unsafe Fields',
    excerpt: 'e'.repeat(641),
    stage: 99,
    agency: 'bad\x00agency',
    dateKind: 'bogus',
    updatedAt: '2026-01-10',
    source_url: 'javascript:alert(1)',
  };
  const bucket = makeBucket({ 'all-titles/current.json': allTitlesManifest() });
  const container: VpackContainerBinding = {
    async fetch() {
      return Response.json(
        {
          schema_version: 'ddk-search-graph-v2',
          catalog: 'all-titles',
          releaseDigest: shaB,
          rows: [validH6Row, unsafeH6Row],
          more: false,
          unread: false,
          degraded: false,
        },
        { headers: { 'x-ddk-catalog-sha256': shaB } },
      );
    },
  };
  const worker = searchGraphEntrypoints({
    capabilities: ['hybrid'],
    searchV2: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'all-titles',
      releaseDigest: shaB,
      rows: [validH6Row, unsafeH6Row],
      more: false,
      unread: false,
      degraded: false,
    }),
  });

  for (const [label, env] of [
    ['vpack-container', { ROW_SEARCH_BUCKET: bucket, VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: 'true' }],
    ['worker-js', { ROW_SEARCH_BUCKET: bucket }],
  ] as const) {
    const res = await worker.fetch(
      new Request('https://row-search.internal/all-titles/search', {
        method: 'POST',
        body: JSON.stringify({ query: 'SNF payment', mode: 'hybrid' }),
      }),
      env,
      {},
    );
    assert.equal(res.status, 200, label);
    const body = (await res.json()) as { rows: Array<Record<string, unknown>> };
    assert.deepEqual(body.rows[0], validH6Row, `${label}: valid H6 row must pass through verbatim`);
    assert.equal('excerpt' in body.rows[1]!, false, `${label}: oversized excerpt stripped`);
    assert.equal('stage' in body.rows[1]!, false, `${label}: non-string stage stripped`);
    assert.equal('agency' in body.rows[1]!, false, `${label}: control-char agency stripped`);
    assert.equal('dateKind' in body.rows[1]!, false, `${label}: invalid dateKind stripped`);
    assert.equal('source_url' in body.rows[1]!, false, `${label}: javascript URL stripped`);
    assert.equal('date' in body.rows[1]!, false, `${label}: updatedAt must not create date`);
    assert.equal(body.rows[1]?.updatedAt, '2026-01-10', `${label}: updatedAt preserved`);
  }

  // P2-1: Worker JS searchV2 refuses enclave_private answers with 403 disclosure_refused (matching container-accelerator).
  const enclaveWorker = searchGraphEntrypoints({
    capabilities: ['hybrid'],
    searchV2: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'all-titles',
      releaseDigest: shaB,
      rows: [{ dataset: 'federal-register', pk: { id: 'secret' }, title: 'Private', audienceScope: 'enclave_private' }],
      more: false,
      unread: false,
    }),
  });
  const refused = await enclaveWorker.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'SNF payment', mode: 'hybrid' }),
    }),
    { ROW_SEARCH_BUCKET: bucket },
    {},
  );
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { problem: 'unsupported', code: 'disclosure_refused' });
});

test('superIndex container unlock: all-titles accelerates collapseGroups/groupCollapseStage/searchMode/matching with H6 card fields while non-superIndex and unsupported flags bypass', async () => {
  const fullH6Card = {
    dataset: 'federal-register',
    pk: { document_number: '2025-14600' },
    title: 'SNF Payment Rule',
    excerpt: 'FY 2026 SNF payment update.',
    stage: 'Final Rule',
    agency: 'CMS',
    date: '2025-08-01',
    updatedAt: '2026-01-10',
    asOfDate: '2025-07-01',
    dateKind: 'published',
    link: 'https://www.federalregister.gov/d/2025-14600',
    source_url: 'https://www.federalregister.gov/d/2025-14600',
    groupSize: 3,
    collapsedCount: 2,
    related: [
      {
        title: '42 CFR 483',
        relation: 'cites',
        direction: 'out',
        locator: { catalogId: 'spicygov', dataset: 'cfr', primaryKey: { part: '483' } },
      },
    ],
  };
  const unsafeH6Card = {
    dataset: 'federal-register',
    pk: { document_number: '2025-14602' },
    title: 'Unsafe H6',
    excerpt: 'x'.repeat(641),
    stage: 42,
    agency: 'bad\x00agency',
    date: '2025-02-30',
    updatedAt: 'not-a-date',
    asOfDate: '2025-13-01',
    dateKind: 'unknown',
    link: 'javascript:alert(1)',
    source_url: 'data:text/html,boom',
    groupSize: 1,
    collapsedCount: 0,
  };
  const bucket = makeBucket({
    'harbor/current.json': catalogManifest(),
    'all-titles/current.json': allTitlesManifest(),
  });
  const forwardedBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  let r2Calls = 0;
  let containerMode: 'ok' | 'related_enclave' = 'ok';
  const container: VpackContainerBinding = {
    async fetch(req) {
      const request = req instanceof Request ? req : new Request(req);
      const url = new URL(request.url);
      const body = (await request.json()) as Record<string, unknown>;
      forwardedBodies.push({ path: url.pathname, body });
      if (containerMode === 'related_enclave') {
        return Response.json(
          {
            schema_version: 'ddk-search-graph-v2',
            catalog: 'all-titles',
            releaseDigest: shaB,
            rows: [
              {
                ...fullH6Card,
                related: [{ title: 'Hidden', audienceScope: 'enclave_private' }],
              },
            ],
          },
          { headers: { 'x-ddk-catalog-sha256': shaB } },
        );
      }
      return Response.json(
        {
          schema_version: 'ddk-search-graph-v2',
          catalog: 'all-titles',
          releaseDigest: shaB,
          rows: [fullH6Card, unsafeH6Card],
          more: false,
          unread: false,
          degraded: false,
          subrequests: 0,
        },
        { headers: { 'x-ddk-catalog-sha256': shaB } },
      );
    },
  };
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async () => {
      r2Calls += 1;
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:harbor',
        rows: [{ title: 'R2 Fallback' }],
        degraded: false,
        unread: false,
      };
    },
  });
  const env: Env = {
    ROW_SEARCH_BUCKET: bucket,
    VPACK_CONTAINER: container,
    VPACK_CONTAINER_ENABLED: 'true',
  };

  // Positive HTTP route cases on /all-titles/search: forward exact payload and preserve H6 fields.
  const positiveBodies: Record<string, unknown>[] = [
    { query: 'medicaid', mode: 'hybrid', collapseGroups: true },
    {
      query: 'medicaid',
      mode: 'hybrid',
      collapseGroups: true,
      groupCollapseStage: 'edition_collapse',
    },
    {
      query: 'medicaid',
      mode: 'hybrid',
      collapseGroups: false,
      groupCollapseStage: 'window_rollup',
    },
    { query: '42 CFR 438.6', mode: 'sparse', searchMode: 'literal' },
    { query: '117-hr-3684', mode: 'sparse', searchMode: 'identifier' },
    { query: 'medicaid chip', mode: 'hybrid', matching: 'any' },
  ];
  for (const payload of positiveBodies) {
    const res = await entrypoints.fetch(
      new Request('https://row-search.internal/all-titles/search', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
      env,
      {},
    );
    assert.equal(res.status, 200, JSON.stringify(payload));
    assert.equal(
      res.headers.get('x-row-search-accelerator'),
      'vpack-container',
      JSON.stringify(payload),
    );
    const json = (await res.json()) as { rows: Array<Record<string, unknown>> };
    assert.deepEqual(json.rows[0], fullH6Card, 'all H6 optional card fields pass through verbatim');
    assert.equal('excerpt' in json.rows[1]!, false);
    assert.equal('stage' in json.rows[1]!, false);
    assert.equal('agency' in json.rows[1]!, false);
    assert.equal('date' in json.rows[1]!, false);
    assert.equal('updatedAt' in json.rows[1]!, false);
    assert.equal('asOfDate' in json.rows[1]!, false);
    assert.equal('dateKind' in json.rows[1]!, false);
    assert.equal('link' in json.rows[1]!, false);
    assert.equal('source_url' in json.rows[1]!, false);
    assert.equal(json.rows[1]?.groupSize, 1);
    assert.equal(json.rows[1]?.collapsedCount, 0);
  }
  assert.equal(r2Calls, 0);
  assert.deepEqual(
    forwardedBodies,
    positiveBodies.map((payload) => ({
      path: '/v1/ddk/all-titles/search',
      body: { matching: 'all', ...payload },
    })),
  );

  // Direct accelerator positive checks for super-index-accepted searchModes and explicit useSuperIndex: true.
  const allTitlesV2Manifest = {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog: 'all-titles',
    releaseDigest: shaB,
    capabilities: ['hybrid'],
    planes: { superIndex: { audienceScope: 'public' } },
  };
  for (const body of [
    { query: 'medicaid', mode: 'sparse', searchMode: 'exact' },
    { query: 'medicaid', mode: 'hybrid', searchMode: 'unified' },
    { query: 'medicaid', mode: 'hybrid', searchMode: 'default' },
    { query: 'medicaid', mode: 'hybrid', searchMode: 'natural' },
    {
      query: 'medicaid',
      mode: 'hybrid',
      useSuperIndex: true,
      collapseGroups: true,
      groupCollapseStage: 'edition_collapse',
      searchMode: 'literal',
      matching: 'any',
    },
  ]) {
    const accel = await tryVpackContainerAcceleration({
      env: { VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: 'true' },
      route: 'search_v2',
      catalogName: 'all-titles',
      manifest: allTitlesV2Manifest,
      body,
    });
    assert.equal(accel.kind, 'hit', JSON.stringify(body));
  }

  // Negative controls: non-superIndex (/harbor/search) STILL bypasses collapseGroups/groupCollapseStage/searchMode/matching.
  const containerCountAfterPositives = forwardedBodies.length;
  for (const body of [
    { query: 'vessel', mode: 'sparse', dataset: 'vessels', collapseGroups: true },
    {
      query: 'vessel',
      mode: 'sparse',
      dataset: 'vessels',
      groupCollapseStage: 'edition_collapse',
    },
    {
      query: 'vessel',
      mode: 'sparse',
      dataset: 'vessels',
      groupCollapseStage: 'window_rollup',
    },
    { query: 'vessel', mode: 'sparse', dataset: 'vessels', searchMode: 'literal' },
    { query: 'vessel', mode: 'sparse', dataset: 'vessels', searchMode: 'identifier' },
    { query: 'vessel', mode: 'sparse', dataset: 'vessels', matching: 'any' },
  ]) {
    const res = await entrypoints.fetch(
      new Request('https://row-search.internal/harbor/search', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      env,
      {},
    );
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(res.headers.get('x-row-search-accelerator'), null, JSON.stringify(body));
  }
  assert.equal(r2Calls, 6);
  // Direct check for searchMode: 'exact' on non-superIndex harbor catalog.
  const harborExact = await tryVpackContainerAcceleration({
    env: { VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: 'true' },
    route: 'search_v2',
    catalogName: 'harbor',
    manifest: catalogManifest(),
    body: { query: 'vessel', mode: 'sparse', dataset: 'vessels', searchMode: 'exact' },
  });
  assert.equal(harborExact.kind, 'skip');

  // Negative controls: superIndex (/all-titles/search) STILL skips unsupported flags, empty filters `{}`,
  // unpinned vectors, invalid superIndex tuning params, page*limit > 100, and AI rerank.
  const superSkipBodies: Record<string, unknown>[] = [
    { query: 'medicaid', mode: 'hybrid', externalIds: ['ext-1'] },
    { query: 'medicaid', mode: 'hybrid', source_id: 'federal-register' },
    { query: 'medicaid', mode: 'hybrid', filters: {} },
    { query: 'medicaid', mode: 'hybrid', filters: { agency: ['CMS'] } },
    { query: 'medicaid', mode: 'hybrid', cursor: 'next-1' },
    { query: 'medicaid', mode: 'hybrid', dateRange: { from: '2025-01-01' } },
    { query: 'medicaid', mode: 'hybrid', search_fields: { include_title: true } },
    { query: 'medicaid', mode: 'hybrid', queryVector: [0.1, 0.2] },
    { query: 'medicaid', mode: 'hybrid', queryVector: null },
    {
      query: 'medicaid',
      mode: 'hybrid',
      queryVector: [0.1, 0.2],
      queryVectorSpace: { vectorSpaceId: 'wrong-space', pcaBasisSha256: shaC },
    },
    { query: 'medicaid', mode: 'hybrid', queryVectorSpace: 'wrong-space' },
    { query: 'medicaid', mode: 'hybrid', queryVectorSpace: null },
    { query: 'medicaid', mode: 'hybrid', catalogFilter: '   ' },
    { query: 'medicaid', mode: 'hybrid', catalogFilter: null },
    { query: 'medicaid', mode: 'hybrid', dataset: '   ' },
    { query: 'medicaid', mode: 'hybrid', dataset: null },
    { query: 'medicaid', mode: 'hybrid', useSuperIndex: true, dataset: '   ' },
    { query: 'medicaid', mode: 'hybrid', nprobe: null },
    { query: 'medicaid', mode: 'hybrid', nprobe: 0 },
    { query: 'medicaid', mode: 'hybrid', nprobe: 65 },
    { query: 'medicaid', mode: 'hybrid', recencyWeight: null },
    { query: 'medicaid', mode: 'hybrid', recencyWeight: -0.1 },
    { query: 'medicaid', mode: 'hybrid', recencyPolicy: 'invalid' },
    { query: 'medicaid', mode: 'hybrid', nowDate: 20260101 },
    { query: 'medicaid', mode: 'dense' },
    { query: 'medicaid', mode: 'lexical' },
    { query: 'medicaid', mode: 'hybrid', page: 6, limit: 20 },
    { query: 'medicaid', mode: 'hybrid', useSuperIndex: null },
    { query: 'medicaid', mode: 'hybrid', collapseGroups: null },
    { query: 'medicaid', mode: 'hybrid', collapseGroups: 'true' },
    { query: 'medicaid', mode: 'hybrid', groupCollapseStage: null },
    { query: 'medicaid', mode: 'hybrid', groupCollapseStage: 'invalid_stage' },
    { query: 'medicaid', mode: 'hybrid', searchMode: null },
    { query: 'medicaid', mode: 'hybrid', searchMode: 'fuzzy' },
    { query: 'medicaid', mode: 'hybrid', matching: null },
    { query: 'medicaid', mode: 'hybrid', matching: 'some' },
  ];
  for (const body of superSkipBodies) {
    const accel = await tryVpackContainerAcceleration({
      env: { VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: 'true' },
      route: 'search_v2',
      catalogName: 'all-titles',
      manifest: allTitlesV2Manifest,
      body,
    });
    assert.equal(accel.kind, 'skip', `expected skip for ${JSON.stringify(body)}`);
  }
  // recencyPolicy: 'hyperbolic' over manifest recencyPolicy: 'none' skips cleanly.
  const recencyConflictSkip = await tryVpackContainerAcceleration({
    env: { VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: 'true' },
    route: 'search_v2',
    catalogName: 'all-titles',
    manifest: {
      ...allTitlesV2Manifest,
      planes: { superIndex: { audienceScope: 'public', recencyPolicy: 'none' } },
    },
    body: { query: 'medicaid', mode: 'hybrid', recencyPolicy: 'hyperbolic' },
  });
  assert.equal(recencyConflictSkip.kind, 'skip');
  // Manifest/route alignment negative controls:
  // - /all-titles/search with dataset and no useSuperIndex skips
  // - /all-titles/search with useSuperIndex: false skips
  // - /harbor/search with useSuperIndex: true skips
  for (const [path, body] of [
    ['/all-titles/search', { query: 'medicaid', dataset: 'federal-register' }],
    ['/all-titles/search', { query: 'medicaid', mode: 'hybrid', useSuperIndex: false }],
    ['/harbor/search', { query: 'vessel', mode: 'sparse', dataset: 'vessels', useSuperIndex: true }],
  ] as const) {
    const res = await entrypoints.fetch(
      new Request(`https://row-search.internal${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      env,
      {},
    );
    assert.equal(res.status, 200, `${path} ${JSON.stringify(body)}`);
    assert.equal(
      res.headers.get('x-row-search-accelerator'),
      null,
      `${path} ${JSON.stringify(body)}`,
    );
  }
  assert.equal(r2Calls, 9);
  const rerankSkip = await tryVpackContainerAcceleration({
    env: {
      VPACK_CONTAINER: container,
      VPACK_CONTAINER_ENABLED: 'true',
      ENABLE_AI_RERANK: 'true',
    },
    route: 'search_v2',
    catalogName: 'all-titles',
    manifest: allTitlesV2Manifest,
    body: { query: 'medicaid', mode: 'hybrid', collapseGroups: true },
  });
  assert.equal(rerankSkip.kind, 'skip');
  // HTTP check for filters: {} on /all-titles/search must skip container and hit R2 fallback.
  const emptyFiltersRes = await entrypoints.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'medicaid', mode: 'hybrid', filters: {} }),
    }),
    env,
    {},
  );
  assert.equal(emptyFiltersRes.status, 200);
  assert.equal(emptyFiltersRes.headers.get('x-row-search-accelerator'), null);
  assert.equal(r2Calls, 10);
  assert.equal(forwardedBodies.length, containerCountAfterPositives);

  // Security negative controls: enclave_private on superIndex (env, body, header, manifest) refuses with 403 disclosure_refused and 0 container calls.
  const enclaveEnvRes = await entrypoints.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'medicaid', mode: 'hybrid', collapseGroups: true }),
    }),
    { ...env, AUDIENCE_SCOPE: 'enclave_private' },
    {},
  );
  assert.equal(enclaveEnvRes.status, 403);
  assert.deepEqual(await enclaveEnvRes.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  for (const req of [
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({
        query: 'medicaid',
        mode: 'hybrid',
        collapseGroups: true,
        audienceScope: 'enclave_private',
      }),
    }),
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      headers: { 'x-audience-scope': 'enclave_private' },
      body: JSON.stringify({ query: 'medicaid', mode: 'hybrid', collapseGroups: true }),
    }),
  ]) {
    const res = await entrypoints.fetch(req, env, {});
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  }
  const enclaveManifestResult = await tryVpackContainerAcceleration({
    env: { VPACK_CONTAINER: container, VPACK_CONTAINER_ENABLED: 'true' },
    route: 'search_v2',
    catalogName: 'all-titles',
    manifest: {
      ...allTitlesV2Manifest,
      planes: { superIndex: { audienceScope: 'enclave_private' } },
    },
    body: { query: 'medicaid', mode: 'hybrid', collapseGroups: true },
  });
  assert.equal(enclaveManifestResult.kind, 'disclosure_refused');
  assert.equal(forwardedBodies.length, containerCountAfterPositives);

  // Nested enclave_private inside related[] from container refuses with 403 and does not fall back to R2.
  containerMode = 'related_enclave';
  const r2BeforeLeak = r2Calls;
  const leakRes = await entrypoints.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'medicaid', mode: 'hybrid', collapseGroups: true }),
    }),
    env,
    {},
  );
  assert.equal(leakRes.status, 403);
  assert.deepEqual(await leakRes.json(), { problem: 'unsupported', code: 'disclosure_refused' });
  assert.equal(r2Calls, r2BeforeLeak);
});

test('VPACK_CONTAINER_TIMEOUT_MS resolves, clamps to [50, 5000], fails closed to 200, and respects explicit options.timeoutMs', async () => {
  assert.equal(VPACK_CONTAINER_DEFAULT_TIMEOUT_MS, 200);
  assert.equal(VPACK_CONTAINER_MIN_TIMEOUT_MS, 50);
  assert.equal(VPACK_CONTAINER_MAX_TIMEOUT_MS, 5000);

  // Valid values in range pass through verbatim.
  assert.equal(resolveVpackContainerTimeoutMs('900', undefined), 900);
  assert.equal(resolveVpackContainerTimeoutMs('50', undefined), 50);
  assert.equal(resolveVpackContainerTimeoutMs('5000', undefined), 5000);

  // Out-of-range positive integers clamp to [50, 5000].
  assert.equal(resolveVpackContainerTimeoutMs('10', undefined), 50);
  assert.equal(resolveVpackContainerTimeoutMs('1', undefined), 50);
  assert.equal(resolveVpackContainerTimeoutMs('99999', undefined), 5000);

  // Planted negative controls: malformed, non-positive, fractional, whitespace-padded, unsafe, or missing fall back to 200.
  for (const bad of [
    undefined,
    '',
    '   ',
    'abc',
    '-5',
    '0',
    '200.5',
    ' 900 ',
    '900ms',
    '99999999999999999999',
  ]) {
    assert.equal(resolveVpackContainerTimeoutMs(bad, undefined), 200, `expected 200 for ${JSON.stringify(bad)}`);
  }

  // Explicit DI options.timeoutMs takes precedence (upper-clamped at 5000 to avoid 32-bit setTimeout overflow; <50 ms allowed for fast DI tests).
  assert.equal(resolveVpackContainerTimeoutMs('900', 25), 25);
  assert.equal(resolveVpackContainerTimeoutMs('10', 350.9), 350);
  assert.equal(resolveVpackContainerTimeoutMs('900', 2_147_483_648), 5000);
  assert.equal(resolveVpackContainerTimeoutMs('900', -10), 900);
  assert.equal(resolveVpackContainerTimeoutMs('900', 0.5), 900);
  assert.equal(resolveVpackContainerTimeoutMs('900', 0), 900);
  assert.equal(resolveVpackContainerTimeoutMs('900', Number.NaN), 900);
  assert.equal(resolveVpackContainerTimeoutMs('abc', Number.POSITIVE_INFINITY), 200);

  // Behavioral check: a 120 ms container response times out under clamped-low "10" (50 ms) and explicit 25 ms,
  // yet succeeds cleanly under VPACK_CONTAINER_TIMEOUT_MS="900".
  const slowWarmContainer: VpackContainerBinding = {
    fetch(_req, init) {
      return new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => {
          resolve(
            Response.json(
              {
                schema_version: 'ddk-search-graph-v2',
                catalog: 'urn:harbor',
                catalogSha256: shaA,
                tables: [harborSearchTable],
                rows: [{ dataset: 'vessels', key: ['1'], title: 'Warm Container Hit' }],
                more: false,
                unread: false,
                degraded: false,
              },
              { headers: { 'x-ddk-catalog-sha256': shaA } },
            ),
          );
        }, 120);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    },
  };

  const clampedLow = await tryVpackContainerAcceleration({
    env: {
      VPACK_CONTAINER: slowWarmContainer,
      VPACK_CONTAINER_ENABLED: 'true',
      VPACK_CONTAINER_TIMEOUT_MS: '10',
    },
    route: 'search_v2',
    catalogName: 'harbor',
    manifest: catalogManifest(),
    body: { query: 'vessel', dataset: 'vessels' },
    shaPin: shaA,
  });
  assert.equal(clampedLow.kind, 'fallback');
  if (clampedLow.kind === 'fallback') assert.equal(clampedLow.reason, 'timeout');

  const explicitOverride = await tryVpackContainerAcceleration({
    env: {
      VPACK_CONTAINER: slowWarmContainer,
      VPACK_CONTAINER_ENABLED: 'true',
      VPACK_CONTAINER_TIMEOUT_MS: '900',
    },
    route: 'search_v2',
    catalogName: 'harbor',
    manifest: catalogManifest(),
    body: { query: 'vessel', dataset: 'vessels' },
    shaPin: shaA,
    options: { timeoutMs: 25 },
  });
  assert.equal(explicitOverride.kind, 'fallback');
  if (explicitOverride.kind === 'fallback') assert.equal(explicitOverride.reason, 'timeout');

  const warmHit = await tryVpackContainerAcceleration({
    env: {
      VPACK_CONTAINER: slowWarmContainer,
      VPACK_CONTAINER_ENABLED: 'true',
      VPACK_CONTAINER_TIMEOUT_MS: '900',
    },
    route: 'search_v2',
    catalogName: 'harbor',
    manifest: catalogManifest(),
    body: { query: 'vessel', dataset: 'vessels' },
    shaPin: shaA,
  });
  assert.equal(warmHit.kind, 'hit');

  // End-to-end serve.ts wiring: env.VPACK_CONTAINER_TIMEOUT_MS flows through maybeAccelerate.
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse'],
    searchV2: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:harbor',
      rows: [{ dataset: 'vessels', key: ['1'], title: 'R2 Fallback' }],
      degraded: false,
      unread: false,
    }),
  });
  const bucket = makeBucket({ 'harbor/current.json': catalogManifest() });
  const lowEnvRes = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'vessel', dataset: 'vessels' }),
    }),
    {
      ROW_SEARCH_BUCKET: bucket,
      VPACK_CONTAINER: slowWarmContainer,
      VPACK_CONTAINER_ENABLED: 'true',
      VPACK_CONTAINER_TIMEOUT_MS: '10',
    },
    {},
  );
  assert.equal(lowEnvRes.status, 200);
  assert.equal(lowEnvRes.headers.get('x-row-search-accelerator'), 'r2-fallback');
  assert.equal(lowEnvRes.headers.get('x-row-search-accelerator-fallback'), 'timeout');

  const highEnvRes = await entrypoints.fetch(
    new Request('https://row-search.internal/harbor/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'vessel', dataset: 'vessels' }),
    }),
    {
      ROW_SEARCH_BUCKET: bucket,
      VPACK_CONTAINER: slowWarmContainer,
      VPACK_CONTAINER_ENABLED: 'true',
      VPACK_CONTAINER_TIMEOUT_MS: '900',
    },
    {},
  );
  assert.equal(highEnvRes.status, 200);
  assert.equal(highEnvRes.headers.get('x-row-search-accelerator'), 'vpack-container');
});
