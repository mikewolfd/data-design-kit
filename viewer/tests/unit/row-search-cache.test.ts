/** Unit tests for Wave 2B native Workers Cache entrypoints, subrequest caps, 504 mapping, and rerank forwarding. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { withBlockGraph } from '../../search-server/block-graph';
import {
  searchGraphEntrypoints,
  type Bucket,
  type CachedQueryProps,
  type Env,
} from '../../search-server/serve';
import { createMultiplexedShardWorker, SHARD_SEARCH_PATH } from '../../search-server/shard-serve';

const shaA = 'a'.repeat(64);
const shaB = 'b'.repeat(64);
const shaC = 'c'.repeat(64);

const v2Manifest = (extra: Record<string, unknown> = {}) => ({
  schema_version: 'ddk-search-graph-v2' as const,
  catalog: 'urn:sea',
  catalogSha256: shaA,
  capabilities: ['sparse', 'hybrid', 'graph_paths'],
  planes: {
    search: [
      {
        dataset: 'ships',
        datasetId: 'urn:ships',
        versionId: 'v1',
        key: ['id'],
        title: 'name',
        text: ['name'],
        index: shaB,
        rows: 1,
        long: 0,
      },
    ],
  },
  ...extra,
});

function bytesOf(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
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

test('CachedR2Meta caches immutable <=4 MiB whole objects and <=2 MiB ranges, bypasses current.json/>2MiB range/onlyIf/>4MiB/encoded, and preserves budget.used on HIT', async () => {
  const metaBody = bytesOf('{"ok":true}');
  const bigSize = 4 * 1024 * 1024 + 1;
  const overRangeLen = 2 * 1024 * 1024 + 1;
  const bigBody = new Uint8Array(16).buffer;
  const gzBody = bytesOf('compressed');
  const rawReads: string[] = [];
  const manifest = v2Manifest();

  const rawBucket: Bucket = {
    async get(key, options) {
      rawReads.push(`${key}${options?.range ? ':range' : ''}${options?.onlyIf ? ':onlyIf' : ''}`);
      if (key === 'sea/current.json') {
        return { json: async () => manifest, size: 100, etag: 'cur', httpEtag: '"cur"' };
      }
      if (key === `sea/${shaB}/meta.json`) {
        const slice = options?.range
          ? metaBody.slice(options.range.offset, options.range.offset + options.range.length)
          : metaBody.slice(0);
        return {
          size: metaBody.byteLength,
          etag: 'etag123',
          httpEtag: '"etag123"',
          httpMetadata: {},
          arrayBuffer: async () => slice.slice(0),
          json: async () => JSON.parse(new TextDecoder().decode(slice)),
        };
      }
      if (key === `sea/${shaB}/big.bin`) {
        return {
          size: bigSize,
          etag: 'big1',
          httpEtag: '"big1"',
          httpMetadata: {},
          arrayBuffer: async () => bigBody.slice(0),
          json: async () => ({}),
        };
      }
      if (key === `sea/${shaB}/encoded.bin`) {
        return {
          size: gzBody.byteLength,
          etag: 'gz1',
          httpEtag: '"gz1"',
          httpMetadata: { contentEncoding: 'gzip' },
          arrayBuffer: async () => gzBody.slice(0),
          json: async () => ({}),
        };
      }
      if (key === `sea/${shaB}/weak.bin`) {
        return {
          size: metaBody.byteLength,
          etag: 'W/"weak"',
          httpEtag: 'W/"weak"',
          httpMetadata: {},
          arrayBuffer: async () => metaBody.slice(0),
          json: async () => ({}),
        };
      }
      return null;
    },
  };

  let engineReads = 0;
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse'],
    searchV2: async (bucket, _manifest, req) => {
      const mode = String(req.query);
      if (mode === 'meta') {
        const obj = await bucket.get(`sea/${shaB}/meta.json`);
        assert.ok(obj);
        assert.equal(obj.etag, 'etag123');
        assert.equal(obj.httpEtag, '"etag123"');
        assert.equal(obj.size, metaBody.byteLength);
        assert.deepEqual(obj.httpMetadata, {});
        assert.deepEqual(await obj.json(), { ok: true });
        assert.equal(new TextDecoder().decode(await obj.arrayBuffer!()), '{"ok":true}');
        assert.equal(await (obj as unknown as { text(): Promise<string> }).text(), '{"ok":true}');
        engineReads += 1;
      } else if (mode === 'range') {
        const slice = await bucket.get(`sea/${shaB}/meta.json`, { range: { offset: 0, length: 4 } });
        assert.ok(slice);
        assert.equal(slice.size, metaBody.byteLength);
        assert.equal(new TextDecoder().decode(await slice.arrayBuffer!()), '{"ok');
      } else if (mode === 'range-over') {
        await bucket.get(`sea/${shaB}/meta.json`, { range: { offset: 0, length: overRangeLen } });
      } else if (mode === 'onlyif') {
        await bucket.get(`sea/${shaB}/meta.json`, { onlyIf: { etagMatches: '"etag123"' } });
      } else if (mode === 'budget-hit') {
        for (let i = 0; i < 121; i++) await bucket.get(`sea/${shaB}/meta.json`);
      } else if (mode === 'special') {
        const big = await bucket.get(`sea/${shaB}/big.bin`);
        const enc = await bucket.get(`sea/${shaB}/encoded.bin`);
        const weak = await bucket.get(`sea/${shaB}/weak.bin`);
        const missing = await bucket.get(`sea/${shaB}/missing.bin`);
        assert.equal(big?.size, bigSize);
        assert.equal(enc?.httpMetadata?.contentEncoding, 'gzip');
        assert.equal(weak?.httpEtag, 'W/"weak"');
        assert.equal(missing, null);
      }
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [],
        rows: [],
        more: false,
        unread: false,
      };
    },
  });

  const env: Env = { ROW_SEARCH_BUCKET: rawBucket };
  const metaCache = makeFakeEdgeCache<undefined>((request) =>
    entrypoints.cachedR2MetaFetch(request, env),
  );
  const ctx = {
    exports: { CachedR2Meta: { fetch: (req: Request) => metaCache.fetch(req, undefined) } },
  };

  // Direct negative controls on CachedR2Meta entrypoint.
  assert.equal(
    (
      await entrypoints.cachedR2MetaFetch(
        new Request(
          `https://row-search.internal/__r2meta/v1/${encodeURIComponent('sea/current.json')}`,
        ),
        env,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await entrypoints.cachedR2MetaFetch(
        new Request(
          `https://row-search.internal/__r2meta/v1/${encodeURIComponent('current.json')}`,
        ),
        env,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await entrypoints.cachedR2MetaFetch(
        new Request(
          `https://row-search.internal/__r2meta/v1/${encodeURIComponent('sea/../secret')}`,
        ),
        env,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await entrypoints.cachedR2MetaFetch(
        new Request(`https://row-search.internal/__r2meta/v1/${encodeURIComponent('sea/x')}?q=1`),
        env,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await entrypoints.cachedR2MetaFetch(
        new Request(`https://row-search.internal/__r2meta/v1/${encodeURIComponent('sea/x')}`, {
          method: 'POST',
        }),
        env,
      )
    ).status,
    405,
  );
  assert.equal(
    (
      await entrypoints.cachedR2MetaFetch(
        new Request(`https://row-search.internal/__r2meta/v1/${encodeURIComponent('sea/x')}`),
        { ROW_SEARCH_BUCKET: rawBucket, AUDIENCE_SCOPE: 'enclave_private' },
      )
    ).status,
    403,
  );
  const directMeta = await entrypoints.cachedR2MetaFetch(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`sea/${shaB}/meta.json`)}`,
    ),
    env,
  );
  assert.equal(directMeta.status, 200);
  assert.equal(directMeta.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(directMeta.headers.get('etag'), '"etag123"');
  assert.equal(directMeta.headers.get('x-r2-etag'), 'etag123');
  assert.equal(directMeta.headers.get('content-length'), String(metaBody.byteLength));
  for (const uncacheable of [
    `sea/${shaB}/big.bin`,
    `sea/${shaB}/encoded.bin`,
    `sea/${shaB}/weak.bin`,
    `sea/${shaB}/missing.bin`,
  ]) {
    const res = await entrypoints.cachedR2MetaFetch(
      new Request(`https://row-search.internal/__r2meta/v1/${encodeURIComponent(uncacheable)}`),
      env,
    );
    assert.equal(res.headers.get('cache-control'), 'no-store', uncacheable);
  }
  // Range header directly to CachedR2Meta is refused with 400 no-store (never 206).
  const directRange = await entrypoints.cachedR2MetaFetch(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`sea/${shaB}/meta.json`)}`,
      {
        headers: { range: 'bytes=0-3' },
      },
    ),
    env,
  );
  assert.equal(directRange.status, 400);
  assert.equal(directRange.headers.get('cache-control'), 'no-store');

  const ask = (query: string) =>
    entrypoints.fetch(
      new Request('https://rows.example/sea/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, dataset: 'ships' }),
      }),
      env,
      ctx,
    );

  // Reset rawReads after direct entrypoint checks so gateway assertions measure only ask() calls.
  rawReads.length = 0;

  // First read caches immutable meta; second hits edge cache with zero extra raw R2 reads.
  assert.equal((await ask('meta')).status, 200);
  assert.equal((await ask('meta')).status, 200);
  assert.equal(engineReads, 2);
  assert.equal(metaCache.originCalls, 1);
  assert.equal(rawReads.filter((r) => r === `sea/${shaB}/meta.json`).length, 1);
  // current.json bypassed CachedR2Meta and went directly to raw bucket.
  assert.equal(rawReads.includes('sea/current.json'), true);

  // Immutable <= 2 MiB ranges hit CachedR2Meta on repeat; > 2 MiB ranges and onlyIf bypass straight to rawBucket.get.
  assert.equal((await ask('range')).status, 200);
  assert.equal((await ask('range')).status, 200);
  assert.equal(rawReads.filter((r) => r === `sea/${shaB}/meta.json:range`).length, 1);
  assert.equal(metaCache.originCalls, 2);
  assert.equal((await ask('range-over')).status, 200);
  assert.equal((await ask('onlyif')).status, 200);
  assert.equal(rawReads.filter((r) => r === `sea/${shaB}/meta.json:range`).length, 2);
  assert.equal(rawReads.includes(`sea/${shaB}/meta.json:onlyIf`), true);
  assert.equal(metaCache.originCalls, 2);

  // > 4 MiB, contentEncoding, weak ETag, and 404 never enter edge cache (meta + 1 cached range = 2 entries).
  assert.equal((await ask('special')).status, 200);
  assert.equal(metaCache.size, 2);

  // budget.used still increments on EVERY CachedR2Meta HIT -> 121 HITs triggers 504 interrupted!
  const over = await ask('budget-hit');
  assert.equal(over.status, 504);
  assert.deepEqual(await over.json(), { problem: 'interrupted' });
});

test('CachedQuery runs strictly after 403/409 gates, bypasses queryVector/cursor, skips degraded/unread, and hits on repeat', async () => {
  let manifest: Record<string, unknown> = v2Manifest();
  let engineCalls = 0;
  let seenRerank: unknown;
  let nextResult: Record<string, unknown> = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:sea',
    tables: [],
    rows: [{ dataset: 'ships', key: ['1'], title: 'Swift' }],
    more: false,
    unread: false,
  };

  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse', 'hybrid'],
    searchV2: async (_bucket, _manifest, _req, workerCtx) => {
      engineCalls += 1;
      seenRerank = workerCtx.env.ENABLE_AI_RERANK;
      return nextResult;
    },
  });

  const bucket: Bucket = {
    async get(key) {
      if (key === 'sea/current.json' || key === 'all-titles/current.json') {
        return { json: async () => manifest };
      }
      return null;
    },
  };

  let queryExportCalls = 0;
  let currentEnv: Env = { ROW_SEARCH_BUCKET: bucket, ENABLE_AI_RERANK: 'true' };
  const queryCache = makeFakeEdgeCache<CachedQueryProps>((request, props) =>
    entrypoints.cachedQueryFetch(request, currentEnv, { props }),
  );
  const ctx = {
    exports: {
      CachedQuery: ({ props }: { props: CachedQueryProps }) => ({
        fetch: (request: Request) => {
          queryExportCalls += 1;
          assert.equal(request.headers.get('authorization'), null);
          assert.equal(request.headers.get('cookie'), null);
          return queryCache.fetch(request, props);
        },
      }),
    },
  };

  const call = (
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
    envOverrides: Partial<Env> = {},
  ) => {
    currentEnv = { ROW_SEARCH_BUCKET: bucket, ENABLE_AI_RERANK: 'true', ...envOverrides };
    return entrypoints.fetch(
      new Request(`https://rows.example${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer should-be-stripped',
          cookie: 'sid=secret',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      currentEnv,
      ctx,
    );
  };

  const freshManifestBucket = (): Bucket => ({
    async get(key) {
      if (key === 'sea/current.json' || key === 'all-titles/current.json') {
        return { json: async () => manifest };
      }
      return null;
    },
  });

  // Planted negative controls: 403 disclosure_refused and 409 shaPin NEVER invoke CachedQuery.
  assert.equal(
    (await call('/sea/search', { query: 'swift' }, { 'x-audience-scope': 'enclave_private' }))
      .status,
    403,
  );
  assert.equal(
    (await call('/sea/search', { query: 'swift', audienceScope: 'enclave_private' })).status,
    403,
  );
  assert.equal(
    (await call('/sea/search', { query: 'swift' }, { 'x-ddk-catalog-sha256': shaC })).status,
    409,
  );
  manifest = v2Manifest({ audienceScope: 'enclave_private' });
  assert.equal(
    (
      await call(
        '/sea/search',
        { query: 'swift' },
        {},
        { ROW_SEARCH_BUCKET: freshManifestBucket() },
      )
    ).status,
    403,
  );
  manifest = v2Manifest({ passages: { audienceScope: 'enclave_private' } });
  assert.equal(
    (
      await call(
        '/sea/search',
        { query: 'swift' },
        {},
        { ROW_SEARCH_BUCKET: freshManifestBucket() },
      )
    ).status,
    403,
  );
  assert.equal(queryExportCalls, 0);
  assert.equal(engineCalls, 0);

  // Restore public manifest (fresh bucket avoids TTL cache from private test).
  manifest = v2Manifest();
  const cleanBucket = freshManifestBucket();

  // First search MISS -> caches internally; client receives no-store + X-Row-Search-Cache: MISS.
  const r1 = await call('/sea/search', { query: 'swift' }, {}, { ROW_SEARCH_BUCKET: cleanBucket });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  assert.equal(r1.headers.get('x-row-search-cache'), 'MISS');
  assert.equal(seenRerank, 'true');
  assert.equal(engineCalls, 1);

  // Repeat with different key order hits cache (canonical JSON key!).
  const r2 = await call(
    '/sea/search',
    { dataset: undefined, query: 'swift' },
    {},
    { ROW_SEARCH_BUCKET: cleanBucket },
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('cache-control'), 'no-store');
  assert.equal(r2.headers.get('x-row-search-cache'), 'HIT');
  assert.equal(engineCalls, 1);
  assert.deepEqual(await r2.json(), await r1.json());

  // Changing ENABLE_AI_RERANK partitions cache key cleanly.
  const r3 = await call(
    '/sea/search',
    { query: 'swift' },
    {},
    { ROW_SEARCH_BUCKET: cleanBucket, ENABLE_AI_RERANK: 'false' },
  );
  assert.equal(r3.headers.get('x-row-search-cache'), 'MISS');
  assert.equal(seenRerank, 'false');
  assert.equal(engineCalls, 2);

  // queryVector and cursor bypass CachedQuery cleanly.
  const callsBeforeBypass = queryExportCalls;
  const qvRes = await call(
    '/sea/search',
    { query: 'swift', queryVector: [0.5, 0.5] },
    {},
    { ROW_SEARCH_BUCKET: cleanBucket },
  );
  assert.equal(qvRes.headers.get('x-row-search-cache'), 'BYPASS');
  const curRes = await call(
    '/sea/search',
    { query: 'swift', cursor: 'abc' },
    {},
    { ROW_SEARCH_BUCKET: cleanBucket },
  );
  assert.equal(curRes.headers.get('x-row-search-cache'), 'BYPASS');
  assert.equal(queryExportCalls, callsBeforeBypass);

  // Explicit cursor: null canonicalizes identically to omitted cursor and hits CachedQuery.
  const engineCallsBeforeNull = engineCalls;
  const nullCurRes = await call(
    '/sea/search',
    { query: 'swift', cursor: null },
    {},
    { ROW_SEARCH_BUCKET: cleanBucket, ENABLE_AI_RERANK: 'false' },
  );
  assert.equal(nullCurRes.headers.get('x-row-search-cache'), 'HIT');
  assert.equal(engineCalls, engineCallsBeforeNull);

  // degraded: true, unread: true, unreadTables: ['x'], and non-public result are NEVER cached.
  for (const [label, extra] of [
    ['degraded', { degraded: true }],
    ['unread', { unread: true }],
    ['unreadTables', { unreadTables: ['ships'] }],
    ['private-result', { audienceScope: 'enclave_private' }],
  ] as const) {
    nextResult = {
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      tables: [],
      rows: [],
      more: false,
      unread: false,
      ...extra,
    };
    const sizeBefore = queryCache.size;
    const res = await call(
      '/sea/search',
      { query: `uncacheable ${label}` },
      {},
      { ROW_SEARCH_BUCKET: cleanBucket },
    );
    if (label === 'private-result') {
      // P2-1: serve.ts now refuses non-public searchV2 answers fail-closed with 403 disclosure_refused.
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { problem: 'unsupported', code: 'disclosure_refused' });
    } else {
      assert.equal(res.status, 200);
    }
    assert.equal(res.headers.get('x-row-search-cache'), 'MISS');
    assert.equal(queryCache.size, sizeBefore, `must not cache ${label}`);
  }

  // all-titles uses releaseDigest as releasePin.
  nextResult = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'all-titles',
    tables: [],
    rows: [],
    more: false,
    unread: false,
  };
  manifest = {
    schemaVersion: 'fs-all-titles-superindex-v1',
    releaseDigest: shaC,
    audienceScope: 'public',
    planes: { superIndex: { audienceScope: 'public' } },
  };
  const titlesBucket = freshManifestBucket();
  const t1 = await call(
    '/all-titles/search',
    { query: 'bill' },
    {},
    { ROW_SEARCH_BUCKET: titlesBucket },
  );
  const t2 = await call(
    '/all-titles/search',
    { query: 'bill' },
    {},
    { ROW_SEARCH_BUCKET: titlesBucket },
  );
  assert.equal(t1.headers.get('x-row-search-cache'), 'MISS');
  assert.equal(t2.headers.get('x-row-search-cache'), 'HIT');
});

test('serve maps raw R2RangeTransport and platform subrequest errors to 504 interrupted without engine imports', async () => {
  for (const message of [
    'R2RangeTransport subrequest budget exhausted (120/120) before meta.json',
    'Too many subrequests by single Worker invocation',
  ]) {
    const entrypoints = searchGraphEntrypoints({
      capabilities: ['sparse'],
      searchV2: async () => {
        throw new Error(message);
      },
    });
    const bucket: Bucket = {
      async get(key) {
        return key === 'sea/current.json' ? { json: async () => v2Manifest() } : null;
      },
    };
    const res = await entrypoints.fetch(
      new Request('https://rows.example/sea/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'swift' }),
      }),
      { ROW_SEARCH_BUCKET: bucket },
      {},
    );
    assert.equal(res.status, 504, message);
    assert.deepEqual(await res.json(), { problem: 'interrupted' });
  }
});

test('review fixes: syntheticR2Object exposes cancellable body, prefers x-r2-size, handles weak ETags safely, preserves CachedQuery receiver, and canonicalizes props.body', async () => {
  const cancelled: string[] = [];
  const makeStream = (label: string, text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
      },
      cancel() {
        cancelled.push(label);
      },
    });

  const manifest = v2Manifest();
  const gzPayload = 'gzipped-bytes';
  const weakPayload = 'weak-bytes';
  const rawBucket: Bucket = {
    async get(key) {
      if (key === 'sea/current.json') return { json: async () => manifest };
      if (key === `sea/${shaB}/meta.json`) {
        const bytes = bytesOf('{"ok":true}');
        return {
          size: bytes.byteLength,
          etag: 'raw-strong',
          httpEtag: '"raw-strong"',
          httpMetadata: {},
          arrayBuffer: async () => bytes.slice(0),
          json: async () => ({ ok: true }),
        };
      }
      if (key === `sea/${shaB}/encoded-stream.bin`) {
        return {
          size: gzPayload.length,
          etag: 'enc1',
          httpEtag: '"enc1"',
          httpMetadata: { contentEncoding: 'gzip' },
          body: makeStream('encoded', gzPayload),
          json: async () => ({}),
        };
      }
      if (key === `sea/${shaB}/mixed-weak.bin`) {
        return {
          size: weakPayload.length,
          etag: 'W/"weak"',
          httpEtag: '"abc"',
          httpMetadata: {},
          body: makeStream('mixed-weak', weakPayload),
          json: async () => ({}),
        };
      }
      if (key === `sea/${shaB}/both-weak.bin`) {
        return {
          size: weakPayload.length,
          etag: 'W/"weak"',
          httpEtag: 'W/"weak"',
          httpMetadata: {},
          body: makeStream('both-weak', weakPayload),
          json: async () => ({}),
        };
      }
      return null;
    },
  };

  const env: Env = { ROW_SEARCH_BUCKET: rawBucket };
  let checkMetaStreams = true;
  const entrypoints = searchGraphEntrypoints({
    capabilities: ['sparse'],
    searchV2: async (bucket) => {
      if (!checkMetaStreams) {
        return {
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          tables: [],
          rows: [],
          more: false,
          unread: false,
        };
      }
      // HIGH-2: x-r2-size wins even when content-length is stripped by cache/chunked transfer.
      const stripped = await bucket.get(`sea/${shaB}/meta.json`);
      assert.equal(stripped?.size, '{"ok":true}'.length);
      assert.ok(stripped?.body);
      await stripped.body.cancel();

      // HIGH-1: cancelling obj.body cancels the underlying CachedR2Meta stream.
      const enc = await bucket.get(`sea/${shaB}/encoded-stream.bin`);
      assert.equal(enc?.httpMetadata?.contentEncoding, 'gzip');
      assert.equal(enc?.size, gzPayload.length);
      assert.ok(enc?.body);
      await enc.body.cancel();

      // MEDIUM: mixed weak etag + strong httpEtag must NOT emit a strong etag header.
      const mixed = await bucket.get(`sea/${shaB}/mixed-weak.bin`);
      assert.equal(mixed?.etag, 'W/"weak"');
      assert.equal(mixed?.httpEtag, undefined);
      assert.equal(mixed?.size, weakPayload.length);
      assert.ok(mixed?.body);
      await mixed.body.cancel();

      // MEDIUM: both weak preserves W/"weak" cleanly without quote stripping.
      const both = await bucket.get(`sea/${shaB}/both-weak.bin`);
      assert.equal(both?.etag, 'W/"weak"');
      assert.equal(both?.httpEtag, 'W/"weak"');
      assert.equal(both?.size, weakPayload.length);
      assert.ok(both?.body);
      await both.body.cancel();

      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [],
        rows: [],
        more: false,
        unread: false,
      };
    },
  });

  // Direct header checks on createCachedR2MetaHandler for x-r2-size and weak ETag non-laundering.
  const strongRes = await entrypoints.cachedR2MetaFetch(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`sea/${shaB}/meta.json`)}`,
    ),
    env,
  );
  assert.equal(strongRes.headers.get('x-r2-size'), String('{"ok":true}'.length));
  const mixedRes = await entrypoints.cachedR2MetaFetch(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`sea/${shaB}/mixed-weak.bin`)}`,
    ),
    env,
  );
  assert.equal(mixedRes.headers.get('etag'), null);
  assert.equal(mixedRes.headers.get('x-r2-etag'), 'W/"weak"');
  assert.equal(mixedRes.headers.get('x-r2-size'), String(weakPayload.length));
  await mixedRes.body?.cancel();
  const bothRes = await entrypoints.cachedR2MetaFetch(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`sea/${shaB}/both-weak.bin`)}`,
    ),
    env,
  );
  assert.equal(bothRes.headers.get('etag'), 'W/"weak"');
  assert.equal(bothRes.headers.get('x-r2-etag'), 'W/"weak"');
  await bothRes.body?.cancel();

  // Reset after direct header checks so assertion covers only syntheticR2Object obj.body.cancel().
  cancelled.length = 0;

  // Simulate stripped content-length on CachedR2Meta responses to verify x-r2-size preference.
  const metaOnlyCtx = {
    exports: {
      CachedR2Meta: {
        fetch: async (req: Request) => {
          const res = await entrypoints.cachedR2MetaFetch(req, env);
          const headers = new Headers(res.headers);
          headers.delete('content-length');
          return new Response(res.body, { status: res.status, headers });
        },
      },
    },
  };
  const metaCheckRes = await entrypoints.fetch(
    new Request('https://rows.example/sea/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'swift' }),
    }),
    env,
    metaOnlyCtx,
  );
  assert.equal(metaCheckRes.status, 200);
  assert.deepEqual(cancelled.sort(), ['both-weak', 'encoded', 'mixed-weak']);
  checkMetaStreams = false;

  // LOW + Seat 2 advisory: preserve exportsObj receiver on CachedQuery and canonicalize props.body.
  const seenKeyOrders: string[][] = [];
  const exportsObj = {
    marker: 'receiver-ok',
    CachedQuery(this: { marker: string }, { props }: { props: CachedQueryProps }) {
      assert.equal(this, exportsObj);
      assert.equal(this.marker, 'receiver-ok');
      seenKeyOrders.push(Object.keys(props.body));
      return {
        fetch: (request: Request) => entrypoints.cachedQueryFetch(request, env, { props }),
      };
    },
  };
  const r = await entrypoints.fetch(
    new Request('https://rows.example/sea/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'swift', matching: 'any', dataset: 'ships' }),
    }),
    env,
    { exports: exportsObj },
  );
  assert.equal(r.status, 200);
  assert.deepEqual(seenKeyOrders, [['dataset', 'matching', 'query']]);
});

test('block-graph forwards subrequestBudget.maxSubrequests and shard worker defaults to 120 up to 2000', async () => {
  let seenBlockMax: unknown;
  const adapted = withBlockGraph(
    {
      capabilities: ['graph_paths'],
      graphPaths: async () => ({}),
    },
    () => ({
      clearCache() {},
      fetch: async (_req, env) => {
        seenBlockMax = env.MAX_SUBREQUESTS;
        return Response.json({ ok: true });
      },
    }),
  );
  assert.equal(typeof adapted, 'object');
  const graphManifest = {
    ...v2Manifest(),
    planes: {
      graph: {
        index: shaB,
        nodes: 1,
        edges: 0,
        nodeTables: [],
        edgeTypes: [],
        blockShards: {
          format: 'graph_block_shards_v1' as const,
          url: 'blocks.bin',
          nbytes: 16,
          sha256: shaC,
        },
      },
    },
  };
  await (adapted as { graphFourCycle: Function }).graphFourCycle(
    { get: async () => null },
    graphManifest,
    {},
    {
      env: { ROW_SEARCH_BUCKET: { get: async () => null } },
      executionCtx: {},
      manifest: graphManifest,
      catalogName: 'sea',
      subrequestBudget: { maxSubrequests: 120, maxFanoutSubrequests: 250 },
    },
  );
  assert.equal(seenBlockMax, '120');

  // shard-serve defaults to 120, permits 2000, refuses 2001 with 503.
  let seenShardMax: unknown;
  const shardWorker = createMultiplexedShardWorker(async (_req, env) => {
    seenShardMax = env.MAX_SUBREQUESTS;
    return Response.json({ ok: true });
  });
  const allowlist = JSON.stringify({
    s0: { manifestKey: 's0/manifest.json', audienceScope: 'public' },
  });
  const shardReq = () =>
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      method: 'POST',
      body: JSON.stringify({
        schema: 'fast-search/shard-search-request',
        version: 1,
        shard: { shardId: 's0' },
        topK: 5,
      }),
    });
  const baseShardEnv = {
    ROW_SEARCH_BUCKET: { get: async () => null },
    SHARD_MANIFEST_ALLOWLIST_JSON: allowlist,
  };
  assert.equal((await shardWorker.fetch(shardReq(), baseShardEnv, {})).status, 200);
  assert.equal(seenShardMax, '120');
  assert.equal(
    (await shardWorker.fetch(shardReq(), { ...baseShardEnv, MAX_SUBREQUESTS: '2000' }, {})).status,
    200,
  );
  assert.equal(seenShardMax, '2000');
  assert.equal(
    (await shardWorker.fetch(shardReq(), { ...baseShardEnv, MAX_SUBREQUESTS: '2001' }, {})).status,
    503,
  );
});
