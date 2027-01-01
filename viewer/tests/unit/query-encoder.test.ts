import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import {
  createEncoder,
  createEncoderRuntime,
  createEncoderWorker,
  type CachedEncodeProps,
  type EncoderContext,
  type EncoderEnv,
} from '../../query-encoder/encode-core';

const bytes = new Uint8Array([19, 37]).buffer;
const digest = (input: ArrayBuffer) =>
  createHash('sha256').update(new Uint8Array(input)).digest('hex');
const unit = (x: number) =>
  Array.from(new Float32Array([x / Math.hypot(x, 1), 1 / Math.hypot(x, 1)]));
const post = (body: string, headers?: HeadersInit) =>
  new Request('https://encoder/encode', { method: 'POST', body, headers });
const text = '{"query":"harbor"}';
const readWrangler = () =>
  parse(readFileSync(new URL('../../query-encoder/wrangler.jsonc', import.meta.url), 'utf8'));

function fixture(scope = 'public') {
  let reads = 0,
    loads = 0,
    encodes = 0;
  let model = bytes;
  const fetch = createEncoder(
    {
      MODEL_DIM: '2',
      MODEL_SPACE: 'sample',
      MODEL_KEY: 'sample.fsq1',
      MODEL_SHA256: digest(bytes),
      AUDIENCE_SCOPE: scope,
      ROW_SEARCH_BUCKET: {
        async get() {
          reads++;
          return {
            size: model.byteLength,
            async arrayBuffer() {
              return model;
            },
          };
        },
      },
    },
    {
      async sha256(input) {
        return digest(input);
      },
      async loadWasm() {
        loads++;
        return () => ({
          encodeText(query, out) {
            encodes++;
            out.set([query.length, 1]);
            return 2;
          },
        });
      },
    },
  );
  return {
    fetch,
    counts: () => [reads, loads],
    encodes: () => encodes,
    replace: (value: ArrayBuffer) => {
      model = value;
    },
  };
}
test('encoder shares a cold load and health never reads the model', async () => {
  const f = fixture();
  const health = () => f.fetch(new Request('https://encoder/health')).then((r) => r.json());
  const info = {
    ok: true,
    space: 'sample',
    dim: 2,
    modelKey: 'sample.fsq1',
    audienceScope: 'public',
  };
  assert.deepEqual(await health(), { ...info, loaded: false });
  assert.deepEqual(f.counts(), [0, 0]);
  const replies = await Promise.all(Array.from({ length: 8 }, () => f.fetch(post(text))));
  for (const reply of replies) {
    const { elapsedMs, ...body } = await reply.json();
    assert.ok(elapsedMs >= 0);
    assert.deepEqual(body, { vector: unit(6), dim: 2, space: 'sample' });
  }
  assert.deepEqual(f.counts(), [1, 1]);
  assert.deepEqual(await health(), { ...info, loaded: true });
});
test('encoder rejects a mismatched digest before WASM and retries a failed load', async () => {
  const f = fixture();
  f.replace(new Uint8Array([19, 38]).buffer);
  const error = await f.fetch(post(text));
  assert.equal(error.status, 503);
  assert.deepEqual(await error.json(), { code: 'encoder_unavailable' });
  assert.deepEqual(f.counts(), [1, 0]);
  f.replace(bytes);
  assert.equal((await f.fetch(post(text))).status, 200);
  assert.deepEqual(f.counts(), [2, 1]);
});
test('encoder refuses invalid, private and oversized requests before R2', async () => {
  const f = fixture();
  for (const [input, status] of [
    ['{', 400],
    ['{"query":" "}', 400],
    ['{"query":"x","audienceScope":"enclave_private"}', 403],
    [' '.repeat(32769), 413],
  ] as const)
    assert.equal((await f.fetch(post(input))).status, status);
  assert.equal((await fixture('enclave_private').fetch(post(text))).status, 403);
  assert.deepEqual(f.counts(), [0, 0]);
});

function workerFixture() {
  const keys: string[] = [];
  const freed: number[] = [];
  let loads = 0;
  const env: EncoderEnv = {
    MODEL_DIM: '2',
    MODEL_KEY: 'a',
    MODEL_SPACE: 'sample',
    MODEL_SHA256: digest(bytes),
    AUDIENCE_SCOPE: 'public',
    ROW_SEARCH_BUCKET: {
      async get(key) {
        keys.push(key);
        return { size: bytes.byteLength, arrayBuffer: async () => bytes };
      },
    },
  };
  const worker = createEncoderWorker({
    sha256: async (input) => digest(input),
    async loadWasm() {
      return () => {
        const id = ++loads;
        return {
          encodeText(_text, out) {
            assert.ok(!freed.includes(id));
            out.set([id, 1]);
            return 2;
          },
          free() {
            freed.push(id);
          },
        };
      };
    },
  });
  const ask = (patch: Partial<EncoderEnv> = {}, ctx?: EncoderContext) =>
    worker.fetch(post(text), { ...env, ...patch }, ctx);
  return { env, keys, freed, ask };
}

test('encoder reuses a bucket across env wrappers and isolates model pins, settings and buckets', async () => {
  const { env, keys, ask } = workerFixture();
  const replies = await Promise.all([ask(), ask(), ask()]);
  for (const res of replies) assert.deepEqual((await res.json()).vector, unit(1));
  assert.equal((await ask()).status, 200);
  assert.deepEqual(keys, ['a']);
  assert.equal((await ask({ MODEL_SHA256: '0'.repeat(64) })).status, 503);
  assert.deepEqual((await (await ask({ MODEL_KEY: 'b' })).json()).vector, unit(2));
  const other = await ask({ ROW_SEARCH_BUCKET: { ...env.ROW_SEARCH_BUCKET! } });
  assert.deepEqual((await other.json()).vector, unit(3));
  assert.equal((await ask({ MODEL_DIM: '3' })).status, 503);
  assert.equal((await (await ask({ MODEL_SPACE: 'new' })).json()).space, 'new');
  assert.equal((await ask({ AUDIENCE_SCOPE: 'enclave_private' })).status, 403);
  assert.deepEqual(keys, ['a', 'a', 'b', 'a', 'a', 'a']);
});

test('encoder evicts the least recently used idle model and frees its WASM handle exactly once', async () => {
  const { ask, keys, freed } = workerFixture();
  for (const MODEL_KEY of ['a', 'b', 'a', 'c', 'a', 'b'])
    assert.equal((await ask({ MODEL_KEY })).status, 200);
  assert.deepEqual(keys, ['a', 'b', 'a', 'c', 'a', 'b']);
  assert.deepEqual(freed, [1, 2, 3, 4, 5]);
});

test('a busy encoder cannot be freed while another configuration loads', async () => {
  const { ask, env, freed } = workerFixture();
  const read = env.ROW_SEARCH_BUCKET!.get;
  let resume!: () => void;
  const loading = new Promise<void>((resolve) => {
    resume = resolve;
  });
  env.ROW_SEARCH_BUCKET!.get = async (key) => {
    await loading;
    return read(key);
  };
  const pending = [ask(), ask()];
  assert.equal((await ask({ MODEL_KEY: 'b' })).status, 503);
  assert.equal((await ask({ MODEL_KEY: 'c' })).status, 503);
  assert.deepEqual(freed, []);
  resume();
  for (const result of await Promise.all(pending)) assert.equal(result.status, 200);
  assert.equal((await ask({ MODEL_KEY: 'c' })).status, 200);
  assert.equal(freed.length, 1);
});

test('wrangler config pins Wave 1C Workers Cache, placement, limits, observability, and ASSETS', () => {
  const cfg = readWrangler();
  assert.equal(cfg.compatibility_date, '2026-11-17');
  assert.equal(cfg.compatibility_flags, undefined);
  assert.equal(cfg.keep_vars, true);
  assert.equal(cfg.workers_dev, false);
  assert.equal(cfg.preview_urls, false);
  assert.equal(cfg.upload_source_maps, true);
  assert.deepEqual(cfg.placement, { region: 'aws:us-east-1' });
  assert.deepEqual(cfg.limits, { cpu_ms: 2000, subrequests: 20 });
  assert.deepEqual(cfg.observability, {
    enabled: true,
    redact_query_string: true,
    logs: { enabled: true, head_sampling_rate: 1 },
    traces: { enabled: true, head_sampling_rate: 0.1 },
  });
  assert.deepEqual(cfg.cache, { enabled: true, cross_version_cache: true });
  assert.deepEqual(cfg.exports, {
    default: { type: 'worker', cache: { enabled: false } },
    CachedEncode: { type: 'worker', cache: { enabled: true } },
  });
  assert.deepEqual(cfg.assets, {
    directory: '.assets',
    binding: 'ASSETS',
    run_worker_first: true,
    html_handling: 'none',
    not_found_handling: 'none',
  });
});

test('the default encoder pin rejects substituted model bytes before loading WASM', async () => {
  const { vars } = readWrangler();
  assert.match(vars.MODEL_SHA256, /^[a-f0-9]{64}$/);
  const { ask, keys } = workerFixture();
  // Keep the fixture's valid dimension to rule out a dimension mismatch as the cause of refusal.
  assert.equal((await ask({ MODEL_SHA256: vars.MODEL_SHA256 })).status, 503);
  assert.deepEqual(keys, ['a']);
  assert.deepEqual((await (await ask()).json()).vector, unit(1));
});

test('the service binding checks the pinned space and applies the embedded prefix exactly once', async () => {
  const { vars } = readWrangler();
  const space = 'champion-bge-4l-h384-e256-int8body-emb4-256d-v1';
  assert.deepEqual(vars, {
    MODEL_SPACE: space,
    MODEL_DIM: '256',
    AUDIENCE_SCOPE: 'public',
    MODEL_KEY: 'models/query-encoder/champion_bge_4l_h384_256d.fsq1',
    MODEL_SHA256: 'd558f98bab192b01ed1ba5b134691f35a35e03682508ebc094ef79d851ae955a',
  });
  const body = { query: 'harbor', expectedSpace: space, expectedDim: 256, queryPrefix: 'search: ' };
  const tok = { tokenizer: { queryPrefix: body.queryPrefix } };
  const header = new TextEncoder().encode(JSON.stringify(tok));
  const model = new ArrayBuffer(16 + header.length);
  new Uint8Array(model).set(new TextEncoder().encode('FSQ00001'));
  new DataView(model).setBigUint64(8, BigInt(header.length), true);
  new Uint8Array(model).set(header, 16);
  const expectedPrefix = Array.from(new Float32Array([0.6, 0.8]));
  for (const meta of [tok, { outputDim: 256 }]) {
    const calls: string[] = [];
    const fetch = createEncoder(
      {
        ...vars,
        MODEL_SHA256: digest(model),
        ROW_SEARCH_BUCKET: {
          get: async () => ({ size: model.byteLength, arrayBuffer: async () => model }),
        },
      },
      {
        sha256: async (bytes) => digest(bytes),
        loadWasm: async () => () => ({
          metaJson: () => JSON.stringify(meta),
          encodeText(query, out) {
            calls.push(query);
            out.set([3, 4]);
            return out.length;
          },
        }),
      },
    );
    for (const patch of [
      { expectedDim: 384 },
      { expectedSpace: 'another' },
      { queryPrefix: 'other' },
      { queryPrefix: null },
      { text: 'obsolete' },
      { query: 2 },
    ]) {
      const bad = await fetch(post(JSON.stringify({ ...body, ...patch })));
      assert.equal(bad.status, 400);
      assert.deepEqual(await bad.json(), { code: 'invalid_search_request' });
    }
    const cacheStatuses: (string | null)[] = [];
    for (const input of [body, { query: body.query }, { ...body, queryPrefix: '' }]) {
      const ok = await fetch(post(JSON.stringify(input)));
      assert.equal(ok.status, 200);
      cacheStatuses.push(ok.headers.get('x-encode-cache'));
      const result = await ok.json();
      assert.equal(result.dim, 256);
      assert.equal(result.space, space);
      assert.equal(result.vector.length, 256);
      assert.ok(Math.abs(Math.hypot(...result.vector) - 1) < 1e-6);
      assert.deepEqual(result.vector.slice(0, 2), expectedPrefix);
    }
    assert.deepEqual(cacheStatuses, ['MISS', 'MISS', 'LRU']);
    assert.deepEqual(calls, ['harbor', 'harbor']);
  }
});

test('an absent or malformed digest fails closed before storage access', async () => {
  const { ask, keys } = workerFixture();
  for (const MODEL_SHA256 of [undefined, '', 'bad']) {
    const response = await ask({ MODEL_SHA256 });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'encoder_unavailable' });
  }
  assert.deepEqual(keys, []);
});

test('env.ASSETS loads first with SHA-256 verification and falls back to R2 only on 404 or absence', async () => {
  const assetUrls: string[] = [];
  let r2Reads = 0;
  let wasmLoads = 0;
  const baseEnv: EncoderEnv = {
    MODEL_DIM: '2',
    MODEL_SPACE: 'sample',
    MODEL_KEY: 'models/query-encoder/champion_bge_4l_h384_256d.fsq1',
    MODEL_SHA256: digest(bytes),
    AUDIENCE_SCOPE: 'public',
  };
  const makeRuntime = () =>
    createEncoderRuntime({
      sha256: async (input) => digest(input),
      async loadWasm() {
        wasmLoads++;
        return () => ({
          encodeText(query, out) {
            out.set([query.length, 1]);
            return 2;
          },
        });
      },
    });
  const bucket = {
    async get() {
      r2Reads++;
      return { size: bytes.byteLength, arrayBuffer: async () => bytes };
    },
  };

  // 1. ASSETS 200 without R2 binding succeeds with zero R2 reads.
  const okAssets = {
    async fetch(input: Request | string) {
      assetUrls.push(typeof input === 'string' ? input : input.url);
      return new Response(bytes.slice(0), { status: 200 });
    },
  };
  const res1 = await makeRuntime().fetch(post(text), { ...baseEnv, ASSETS: okAssets });
  assert.equal(res1.status, 200);
  assert.deepEqual(assetUrls, ['https://assets.internal/champion_bge_4l_h384_256d.fsq1']);
  assert.equal(r2Reads, 0);
  assert.equal(wasmLoads, 1);

  // 2. ASSETS 404 falls back seamlessly to R2.
  const missAssets = {
    async fetch() {
      return new Response('missing', { status: 404 });
    },
  };
  const res2 = await makeRuntime().fetch(post(text), {
    ...baseEnv,
    ASSETS: missAssets,
    ROW_SEARCH_BUCKET: bucket,
  });
  assert.equal(res2.status, 200);
  assert.equal(r2Reads, 1);
  assert.equal(wasmLoads, 2);

  // 3. Neither ASSETS (404) nor R2 returns 503.
  const res3 = await makeRuntime().fetch(post(text), { ...baseEnv, ASSETS: missAssets });
  assert.equal(res3.status, 503);
  const res4 = await makeRuntime().fetch(post(text), baseEnv);
  assert.equal(res4.status, 503);

  // 4. Planted negative controls: tampered SHA-256, non-404 status, or oversized asset fail closed without R2 fallback.
  const beforeLoads = wasmLoads;
  const beforeR2 = r2Reads;
  const badShaAssets = {
    async fetch() {
      return new Response(new Uint8Array([99, 99]), { status: 200 });
    },
  };
  assert.equal(
    (
      await makeRuntime().fetch(post(text), {
        ...baseEnv,
        ASSETS: badShaAssets,
        ROW_SEARCH_BUCKET: bucket,
      })
    ).status,
    503,
  );
  const serverErrAssets = {
    async fetch() {
      return new Response('boom', { status: 500 });
    },
  };
  assert.equal(
    (
      await makeRuntime().fetch(post(text), {
        ...baseEnv,
        ASSETS: serverErrAssets,
        ROW_SEARCH_BUCKET: bucket,
      })
    ).status,
    503,
  );
  let oversizedCancelled = 0;
  const oversizedHeaderAssets = {
    async fetch() {
      return new Response(
        new ReadableStream({
          cancel() {
            oversizedCancelled++;
          },
        }),
        { status: 200, headers: { 'content-length': String(48 * 1024 * 1024 + 1) } },
      );
    },
  };
  assert.equal(
    (
      await makeRuntime().fetch(post(text), {
        ...baseEnv,
        ASSETS: oversizedHeaderAssets,
        ROW_SEARCH_BUCKET: bucket,
      })
    ).status,
    503,
  );
  assert.equal(oversizedCancelled, 1);
  assert.equal(r2Reads, beforeR2);
  assert.equal(wasmLoads, beforeLoads);
});

test('512-entry LRU skips WASM on hits, resists mutation, and evicts oldest entry', async () => {
  const seenQueries: string[] = [];
  const fetch = createEncoder(
    {
      MODEL_DIM: '2',
      MODEL_SPACE: 'sample',
      MODEL_KEY: 'sample.fsq1',
      MODEL_SHA256: digest(bytes),
      AUDIENCE_SCOPE: 'public',
      ROW_SEARCH_BUCKET: {
        async get() {
          return { size: bytes.byteLength, arrayBuffer: async () => bytes };
        },
      },
    },
    {
      sha256: async (input) => digest(input),
      loadWasm: async () => () => ({
        encodeText(query, out) {
          seenQueries.push(query);
          out.set([query.length, 1]);
          return 2;
        },
      }),
    },
  );
  const first = await fetch(post(JSON.stringify({ query: 'q0' })));
  assert.equal(first.headers.get('x-encode-cache'), 'MISS');
  const firstBody = await first.json();
  firstBody.vector[0] = 999;

  const hit = await fetch(post(JSON.stringify({ query: 'q0' })));
  assert.equal(hit.headers.get('x-encode-cache'), 'LRU');
  assert.deepEqual((await hit.json()).vector, unit(2));
  assert.deepEqual(seenQueries, ['q0']);

  // Fill remaining 511 entries; q0 stays MRU after being accessed above, so q1 becomes oldest.
  for (let i = 1; i < 512; i++) {
    const res = await fetch(post(JSON.stringify({ query: `q${i}` })));
    assert.equal(res.headers.get('x-encode-cache'), 'MISS');
  }
  assert.equal(
    (await fetch(post(JSON.stringify({ query: 'q0' })))).headers.get('x-encode-cache'),
    'LRU',
  );
  // Adding q512 evicts q1 (LRU), keeping q0 warm.
  assert.equal(
    (await fetch(post(JSON.stringify({ query: 'q512' })))).headers.get('x-encode-cache'),
    'MISS',
  );
  assert.equal(
    (await fetch(post(JSON.stringify({ query: 'q0' })))).headers.get('x-encode-cache'),
    'LRU',
  );
  assert.equal(
    (await fetch(post(JSON.stringify({ query: 'q1' })))).headers.get('x-encode-cache'),
    'MISS',
  );
  assert.equal(seenQueries.length, 514);
});

test('CachedEncode returns canonical binary Float32Array with 0-ULP JSON parity and strict validation', async () => {
  let modelReads = 0;
  let wasmLoads = 0;
  let encodes = 0;
  const dim = 256;
  const modelSha256 = digest(bytes);
  const env: EncoderEnv = {
    MODEL_DIM: String(dim),
    MODEL_SPACE: 'space-256',
    MODEL_KEY: 'models/query-encoder/champion_bge_4l_h384_256d.fsq1',
    MODEL_SHA256: modelSha256,
    AUDIENCE_SCOPE: 'public',
    ASSETS: {
      async fetch() {
        modelReads++;
        return new Response(bytes.slice(0), { status: 200 });
      },
    },
  };
  const runtime = createEncoderRuntime({
    sha256: async (input) => digest(input),
    async loadWasm() {
      wasmLoads++;
      return () => ({
        encodeText(query, out) {
          encodes++;
          for (let i = 0; i < out.length; i++) out[i] = query.length + i * 0.25 + 1;
          return out.length;
        },
      });
    },
  });

  const edgeCache = new Map<string, { body: ArrayBuffer; headers: Record<string, string> }>();
  const loopbackCalls: { url: string; headers: string[]; props: CachedEncodeProps }[] = [];
  const ctx: EncoderContext = {
    exports: {
      CachedEncode: ({ props }) => ({
        async fetch(input) {
          const req = typeof input === 'string' ? new Request(input) : input;
          loopbackCalls.push({
            url: req.url,
            headers: Array.from(req.headers.keys()),
            props,
          });
          const key = req.url + '|' + JSON.stringify(props);
          const hit = edgeCache.get(key);
          if (hit) {
            return new Response(hit.body.slice(0), {
              status: 200,
              headers: { ...hit.headers, 'cf-cache-status': 'HIT' },
            });
          }
          const res = await runtime.cachedEncodeFetch(req, env, { props });
          if (res.status === 200) {
            const body = await res.arrayBuffer();
            const headers = Object.fromEntries(res.headers.entries());
            edgeCache.set(key, { body, headers });
            return new Response(body.slice(0), {
              status: 200,
              headers: { ...headers, 'cf-cache-status': 'MISS' },
            });
          }
          return res;
        },
      }),
    },
  };

  // Negative controls never touch CachedEncode or model storage.
  for (const [req, expectedStatus] of [
    [post('{"query":"harbor","audienceScope":"enclave_private"}'), 403],
    [post('{"query":"harbor","expectedDim":128}'), 400],
    [post('{"query":"harbor","expectedSpace":"wrong"}'), 400],
    [new Request('https://encoder/health'), 200],
    [new Request('https://encoder/encode', { method: 'GET' }), 400],
  ] as const) {
    assert.equal((await runtime.fetch(req, env, ctx)).status, expectedStatus);
  }
  assert.equal(loopbackCalls.length, 0);
  assert.equal(modelReads, 0);

  // First call with Authorization + Accept headers: loopback strips auth/cookie/accept headers.
  const binRes = await runtime.fetch(
    post('{"query":"harbor"}', {
      authorization: 'Bearer secret',
      cookie: 'session=abc',
      accept: 'application/octet-stream',
    }),
    env,
    ctx,
  );
  assert.equal(binRes.status, 200);
  assert.equal(binRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(binRes.headers.get('cache-control'), 'no-store');
  assert.equal(binRes.headers.get('x-encode-cache'), 'MISS');
  assert.equal(binRes.headers.get('x-vector-dim'), String(dim));
  assert.equal(binRes.headers.get('x-vector-space'), 'space-256');
  assert.equal(loopbackCalls.length, 1);
  assert.match(
    loopbackCalls[0].url,
    /^https:\/\/query-encoder\.internal\/__encode\/v1\/[0-9a-f]{64}$/,
  );
  assert.deepEqual(loopbackCalls[0].headers, []);
  const binBuf = await binRes.arrayBuffer();
  assert.equal(binBuf.byteLength, 1024);
  const binF32 = new Float32Array(binBuf);
  assert.deepEqual([modelReads, wasmLoads, encodes], [1, 1, 1]);

  // Verify the cached entry headers stored by CachedEncode.
  const stored = Array.from(edgeCache.values())[0];
  assert.equal(stored.headers['content-type'], 'application/octet-stream');
  assert.equal(stored.headers['cache-control'], 'public, max-age=86400, immutable');
  assert.equal(stored.headers['x-vector-dim'], String(dim));
  assert.equal(stored.headers['x-vector-space'], 'space-256');
  assert.equal(stored.headers['x-model-sha256'], modelSha256);

  // Second request on the same isolate hits LRU (skips CachedEncode and WASM).
  const lruJsonRes = await runtime.fetch(post('{"query":"harbor"}'), env, ctx);
  assert.equal(lruJsonRes.status, 200);
  assert.equal(lruJsonRes.headers.get('x-encode-cache'), 'LRU');
  assert.equal(lruJsonRes.headers.get('cache-control'), 'no-store');
  const jsonBody = await lruJsonRes.json();
  assert.equal(loopbackCalls.length, 1);
  assert.equal(encodes, 1);

  // 0-ULP bit-exact parity between binary Float32Array and JSON response.
  assert.deepEqual(jsonBody.vector, Array.from(binF32));
  assert.deepEqual(
    new Uint32Array(new Float32Array(jsonBody.vector).buffer),
    new Uint32Array(binF32.buffer),
  );

  // Cold isolate hitting Workers Cache returns X-Encode-Cache: HIT without loading model or WASM,
  // then warms the cold isolate's LRU for subsequent requests.
  let coldLoads = 0;
  const coldRuntime = createEncoderRuntime({
    sha256: async (input) => digest(input),
    loadWasm: async () => {
      coldLoads++;
      throw new Error('should not load WASM on Workers Cache HIT');
    },
  });
  const hitRes = await coldRuntime.fetch(post('{"query":"harbor"}'), env, ctx);
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers.get('x-encode-cache'), 'HIT');
  assert.deepEqual((await hitRes.json()).vector, Array.from(binF32));
  assert.equal(coldLoads, 0);
  assert.equal(loopbackCalls.length, 2);
  const warmAfterHit = await coldRuntime.fetch(
    post('{"query":"harbor"}', { accept: 'application/octet-stream' }),
    env,
    ctx,
  );
  assert.equal(warmAfterHit.headers.get('x-encode-cache'), 'LRU');
  assert.equal(loopbackCalls.length, 2);

  // Direct CachedEncode negative controls: method, mismatched hash, wrong model pin, private scope.
  const validProps = loopbackCalls[0].props;
  assert.equal(
    (
      await runtime.cachedEncodeFetch(new Request(loopbackCalls[0].url, { method: 'POST' }), env, {
        props: validProps,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await runtime.cachedEncodeFetch(
        new Request('https://query-encoder.internal/__encode/v1/' + '0'.repeat(64)),
        env,
        { props: validProps },
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await runtime.cachedEncodeFetch(new Request(loopbackCalls[0].url), env, {
        props: { ...validProps, modelDim: 128 },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await runtime.cachedEncodeFetch(
        new Request(loopbackCalls[0].url),
        { ...env, AUDIENCE_SCOPE: 'enclave_private' },
        { props: validProps },
      )
    ).status,
    403,
  );

  // Default rejects tampered CachedEncode metadata/length with 503 and does not poison LRU.
  const badExportCtx: EncoderContext = {
    exports: {
      CachedEncode: () => ({
        async fetch() {
          return new Response(new Uint8Array(8), {
            status: 200,
            headers: {
              'x-vector-dim': String(dim),
              'x-vector-space': 'space-256',
              'x-model-sha256': modelSha256,
            },
          });
        },
      }),
    },
  };
  const badRes = await coldRuntime.fetch(post('{"query":"tampered"}'), env, badExportCtx);
  assert.equal(badRes.status, 503);
  assert.equal(
    (await coldRuntime.fetch(post('{"query":"tampered"}'), env, badExportCtx)).status,
    503,
  );
});

test('cold load attaches waitUntil with bound receiver, waiter retries abandoned load, and single-flight shares handle', async () => {
  const waitUntilCalls: Promise<unknown>[] = [];
  const receivers: unknown[] = [];
  const freed: number[] = [];
  let attempt = 0;
  let markStarted!: () => void;
  const startedFirst = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let rejectFirst!: (err: Error) => void;
  const env: EncoderEnv = {
    MODEL_DIM: '2',
    MODEL_SPACE: 'sample',
    MODEL_KEY: 'sample.fsq1',
    MODEL_SHA256: digest(bytes),
    AUDIENCE_SCOPE: 'public',
    ASSETS: {
      async fetch() {
        attempt++;
        if (attempt === 1) {
          markStarted();
          return new Promise<Response>((_, reject) => {
            rejectFirst = reject;
          });
        }
        return new Response(bytes.slice(0), {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength) },
        });
      },
    },
  };
  let nextHandleId = 0;
  const runtime = createEncoderRuntime({
    sha256: async (input) => digest(input),
    async loadWasm() {
      return () => {
        const id = ++nextHandleId;
        return {
          encodeText(q, out) {
            out.set([q.length, id]);
            return 2;
          },
          free() {
            freed.push(id);
          },
        };
      };
    },
  });
  const ctx1: EncoderContext = {
    waitUntil(promise) {
      receivers.push(this);
      waitUntilCalls.push(promise);
    },
  };
  const ctx2: EncoderContext = {
    waitUntil(promise) {
      receivers.push(this);
      waitUntilCalls.push(promise);
    },
  };

  // Request 1 starts cold load and stalls; Request 2 waits on the same promise.
  const p1 = runtime.fetch(post(text), env, ctx1);
  await startedFirst;
  const p2 = runtime.fetch(post(text), env, ctx2);
  // Wait for p2 to parse body and attach onto p1's in-flight load promise.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(attempt, 1);
  assert.equal(waitUntilCalls.length, 1);
  assert.equal(receivers[0], ctx1);

  // Request 1's load fails as if its IoContext died; Request 2 retries inside its own IoContext and succeeds.
  rejectFirst(new Error('IoContext cancelled'));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 503);
  assert.equal(r2.status, 200);
  assert.equal(attempt, 2);
  assert.equal(waitUntilCalls.length, 2);
  assert.equal(receivers[1], ctx2);
  await Promise.all(waitUntilCalls);

  // Subsequent request succeeds immediately without wedging on 503.
  assert.equal((await runtime.fetch(post(text), env, ctx2)).status, 200);
  assert.equal(attempt, 2);

  // Racing load test: ensure losing load frees its extra WASM handle instead of leaking.
  let releaseMeta!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseMeta = resolve;
  });
  const raceFreed: number[] = [];
  let raceId = 0;
  let loadCalls = 0;
  const raceEnc = createEncoder(env, {
    sha256: async (input) => digest(input),
    async loadWasm() {
      loadCalls++;
      if (loadCalls === 1) await gate;
      return () => {
        const id = ++raceId;
        return {
          encodeText(_q, out) {
            out.set([1, 1]);
            return 2;
          },
          free() {
            raceFreed.push(id);
          },
        };
      };
    },
  });
  const r1Race = raceEnc.encodeVector('a', undefined);
  await Promise.resolve();
  // Wait for first load to enter loadWasm, then verify concurrent request joins cleanly and frees zero.
  releaseMeta();
  await Promise.all([r1Race, raceEnc.encodeVector('a', undefined)]);
  assert.equal(loadCalls, 1);
  assert.deepEqual(raceFreed, []);
});

test('RFC 9110 Accept parsing chooses binary only when octet-stream has q > 0 and q >= json', async () => {
  const f = fixture();
  const cases: [string | undefined, string][] = [
    [undefined, 'application/json'],
    ['*/*', 'application/json'],
    ['*/*, application/octet-stream; q=0.5', 'application/json'],
    ['application/*;q=0.8, application/octet-stream;q=0.5', 'application/json'],
    ['application/*;q=0.4, application/octet-stream;q=0.5', 'application/octet-stream'],
    [
      'application/json;q=0.4, */*;q=0.9, application/octet-stream;q=0.5',
      'application/octet-stream',
    ],
    ['application/octet-stream+foo', 'application/json'],
    ['application/octet-stream; foo="a,b"; q=0', 'application/json'],
    ['application/json; foo="a, application/octet-stream; q=1, b"', 'application/json'],
    ['application/octet-stream; foo="a;q=0"; q=0.8', 'application/octet-stream'],
    ['application/octet-stream; foo="a\\"b;q=0"; q=0.8', 'application/octet-stream'],
    ['application/octet-stream; foo="unterminated', 'application/json'],
    ['application/octet-stream;q=0', 'application/json'],
    ['application/json, application/octet-stream;q=0.5', 'application/json'],
    ['application/octet-stream;q=bad', 'application/json'],
    ['application/octet-stream;q=1.5', 'application/json'],
    ['application/octet-stream, application/json;q=0.9', 'application/octet-stream'],
    ['APPLICATION/OCTET-STREAM', 'application/octet-stream'],
    ['application/octet-stream, application/json', 'application/octet-stream'],
  ];
  for (const [accept, expectedType] of cases) {
    const res = await f.fetch(post(text, accept ? { accept } : undefined));
    assert.equal(res.status, 200);
    assert.ok(
      res.headers.get('content-type')?.startsWith(expectedType),
      `${accept} -> ${res.headers.get('content-type')}`,
    );
  }
});

test('CachedEncode hardens scope, query string, and queryPrefix bytes; /health and invalid paths never evict', async () => {
  const modelSha256 = digest(bytes);
  const env: EncoderEnv = {
    MODEL_DIM: '2',
    MODEL_SPACE: 'sample',
    MODEL_KEY: 'a',
    MODEL_SHA256: modelSha256,
    AUDIENCE_SCOPE: 'public',
    ASSETS: {
      async fetch() {
        return new Response(bytes.slice(0), {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength) },
        });
      },
    },
  };
  const freed: number[] = [];
  let loads = 0;
  const runtime = createEncoderRuntime({
    sha256: async (input) => digest(input),
    loadWasm: async () => () => {
      const id = ++loads;
      return {
        encodeText(_q, out) {
          out.set([id, 1]);
          return 2;
        },
        free() {
          freed.push(id);
        },
      };
    },
  });
  const baseProps: CachedEncodeProps = {
    query: 'harbor',
    queryPrefix: '',
    modelSpace: 'sample',
    modelDim: 2,
    modelSha256,
  };
  const hash = createHash('sha256')
    .update(JSON.stringify([modelSha256, 'sample', 2, '', 'harbor']))
    .digest('hex');
  const validUrl = `https://query-encoder.internal/__encode/v1/${hash}`;

  assert.equal(
    (await runtime.cachedEncodeFetch(new Request(validUrl + '?foo=bar'), env, { props: baseProps }))
      .status,
    400,
  );
  assert.equal(
    (
      await runtime.cachedEncodeFetch(
        new Request(validUrl + '?audienceScope=enclave_private'),
        env,
        { props: baseProps },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await runtime.cachedEncodeFetch(
        new Request(validUrl, { headers: { 'x-audience-scope': 'enclave_private' } }),
        env,
        { props: baseProps },
      )
    ).status,
    403,
  );
  const bigPrefix = 'p'.repeat(32_765);
  const bigHash = createHash('sha256')
    .update(JSON.stringify([modelSha256, 'sample', 2, bigPrefix, 'harbor']))
    .digest('hex');
  assert.equal(
    (
      await runtime.cachedEncodeFetch(
        new Request(`https://query-encoder.internal/__encode/v1/${bigHash}`),
        env,
        { props: { ...baseProps, queryPrefix: bigPrefix } },
      )
    ).status,
    400,
  );

  // Content-length mismatch on ASSETS fails closed.
  const mismatchEnv: EncoderEnv = {
    ...env,
    ASSETS: {
      async fetch() {
        return new Response(new Uint8Array([19]), {
          status: 200,
          headers: { 'content-length': '2' },
        });
      },
    },
  };
  assert.equal((await runtime.fetch(post(text), mismatchEnv)).status, 503);

  // Non-function ctx.exports.CachedEncode falls back cleanly to local encodeVector.
  const fallbackCtx = { exports: { CachedEncode: { fetch: async () => new Response('nope') } } };
  const okRes = await runtime.fetch(post(text), env, fallbackCtx as unknown as EncoderContext);
  assert.equal(okRes.status, 200);
  assert.equal(loads, 1);

  // GET /health and invalid paths for another MODEL_KEY must NOT evict the active handle or LRU.
  const healthOther = await runtime.fetch(new Request('https://encoder/health'), {
    ...env,
    MODEL_KEY: 'b',
  });
  assert.equal(healthOther.status, 200);
  assert.equal((await healthOther.json()).loaded, false);
  const badPathOther = await runtime.fetch(new Request('https://encoder/unknown'), {
    ...env,
    MODEL_KEY: 'b',
  });
  assert.equal(badPathOther.status, 400);
  assert.deepEqual(freed, []);
  const warmHit = await runtime.fetch(post(text), env);
  assert.equal(warmHit.headers.get('x-encode-cache'), 'LRU');
  assert.equal(loads, 1);
  const healthSame = await runtime.fetch(new Request('https://encoder/health'), env);
  assert.equal((await healthSame.json()).loaded, true);
});

test('two model loads initialize the staged WASM module exactly once', async () => {
  const { registerHooks } = await import('node:module');
  const engine =
    'data:text/javascript,' +
    encodeURIComponent(`
    export let calls = 0;
    export function initSync() { calls++; }
    export const Tier1EncoderHandle = {
      fromFsq1Bytes() { return { encodeText(q, out) { out.set([1, 2]); return 2; } }; }
    };`);
  const cfWorkers =
    'data:text/javascript,' +
    encodeURIComponent(`
    export class WorkerEntrypoint {
      constructor(ctx, env) { this.ctx = ctx; this.env = env; }
    }`);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('/query-encoder/worker.ts')) {
        if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: cfWorkers };
        if (specifier === './engine.mjs') return { shortCircuit: true, url: engine };
        if (specifier.endsWith('.wasm'))
          return { shortCircuit: true, url: 'data:text/javascript,export default {}' };
      }
      return next(specifier, context);
    },
  });
  try {
    const mod = await import('../../query-encoder/worker');
    const worker = mod.default;
    assert.equal(typeof mod.CachedEncode, 'function');
    const { env, keys } = workerFixture();
    for (const MODEL_KEY of ['first', 'second'])
      assert.equal((await worker.fetch(post(text), { ...env, MODEL_KEY })).status, 200);
    assert.deepEqual(keys, ['first', 'second']);
    assert.equal((await import(engine)).calls, 1);
  } finally {
    hooks.deregister();
  }
});

test('reject oversize objects before buffering and bad header lengths before WASM', async () => {
  const { env } = workerFixture();
  const bad = new ArrayBuffer(16);
  new Uint8Array(bad).set(new TextEncoder().encode('FSQ00001'));
  new DataView(bad).setBigUint64(8, 1n, true);
  let loads = 0,
    cancels = 0,
    reads = 0;
  const worker = createEncoderWorker({
    sha256: async (input) => digest(input),
    async loadWasm() {
      loads++;
      throw new Error('unexpected WASM');
    },
  });
  for (const size of [48 * 1024 * 1024 + 1, bad.byteLength]) {
    const result = await worker.fetch(post(text), {
      ...env,
      MODEL_SHA256: digest(bad),
      ROW_SEARCH_BUCKET: {
        get: async () => ({
          size,
          body: {
            async cancel() {
              cancels++;
              throw new Error('already closed');
            },
          },
          arrayBuffer: async () => {
            reads++;
            return bad;
          },
        }),
      },
    });
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { code: 'encoder_unavailable' });
  }
  assert.deepEqual([reads, loads, cancels], [1, 0, 1]);
});

test('stage.mjs creates .assets on stage and removes .assets on --clean', () => {
  const root = mkdtempSync(join(tmpdir(), 'ddk-qe-stage-'));
  try {
    const src = join(root, 'pkg');
    const dest = join(root, 'dest');
    mkdirSync(src, { recursive: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(src, 'vpack_enc.js'), 'export {};\n');
    writeFileSync(join(src, 'vpack_enc_bg.wasm'), new Uint8Array([0, 97, 115, 109]));
    const stageScript = new URL('../../query-encoder/stage.mjs', import.meta.url).pathname;
    execFileSync(process.execPath, [stageScript, src, '--dest', dest], { stdio: 'pipe' });
    assert.equal(existsSync(join(dest, '.assets')), true);
    writeFileSync(join(dest, '.assets', 'model.fsq1'), new Uint8Array([1, 2, 3]));
    execFileSync(process.execPath, [stageScript, '--clean', '--dest', dest], { stdio: 'pipe' });
    assert.equal(existsSync(join(dest, '.assets')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
