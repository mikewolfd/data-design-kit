import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'jsonc-parser';
import {
  createEncoder,
  createEncoderWorker,
  type EncoderEnv,
} from '../../query-encoder/encode-core';

const bytes = new Uint8Array([19, 37]).buffer;
const digest = (input: ArrayBuffer) =>
  createHash('sha256').update(new Uint8Array(input)).digest('hex');
const unit = (x: number) => [x / Math.hypot(x, 1), 1 / Math.hypot(x, 1)];
const post = (body: string) => new Request('https://encoder/encode', { method: 'POST', body });
const text = '{"query":"harbor"}';
function fixture(scope = 'public') {
  let reads = 0,
    loads = 0;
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
  const ask = (patch: Partial<EncoderEnv> = {}) => worker.fetch(post(text), { ...env, ...patch });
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
  const other = await ask({ ROW_SEARCH_BUCKET: { ...env.ROW_SEARCH_BUCKET } });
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
  const read = env.ROW_SEARCH_BUCKET.get;
  let resume!: () => void;
  const loading = new Promise<void>((resolve) => {
    resume = resolve;
  });
  env.ROW_SEARCH_BUCKET.get = async (key) => {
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

test('the default encoder pin rejects substituted model bytes before loading WASM', async () => {
  const { vars } = parse(
    readFileSync(new URL('../../query-encoder/wrangler.jsonc', import.meta.url), 'utf8'),
  );
  assert.match(vars.MODEL_SHA256, /^[a-f0-9]{64}$/);
  const { ask, keys } = workerFixture();
  // Keep the fixture's valid dimension to rule out a dimension mismatch as the cause of refusal.
  assert.equal((await ask({ MODEL_SHA256: vars.MODEL_SHA256 })).status, 503);
  assert.deepEqual(keys, ['a']);
  assert.deepEqual((await (await ask()).json()).vector, unit(1));
});

test('the service binding checks the pinned space and applies the embedded prefix exactly once', async () => {
  const { vars } = parse(
    readFileSync(new URL('../../query-encoder/wrangler.jsonc', import.meta.url), 'utf8'),
  );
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
    for (const input of [body, { query: body.query }, { ...body, queryPrefix: '' }]) {
      const ok = await fetch(post(JSON.stringify(input)));
      assert.equal(ok.status, 200);
      const result = await ok.json();
      assert.equal(result.dim, 256);
      assert.equal(result.space, space);
      assert.equal(result.vector.length, 256);
      assert.equal(Math.hypot(...result.vector), 1);
      assert.deepEqual(result.vector.slice(0, 2), [0.6, 0.8]);
    }
    assert.deepEqual(calls, ['harbor', 'harbor', 'harbor']);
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
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('/query-encoder/worker.ts')) {
        if (specifier === './engine.mjs') return { shortCircuit: true, url: engine };
        if (specifier.endsWith('.wasm'))
          return { shortCircuit: true, url: 'data:text/javascript,export default {}' };
      }
      return next(specifier, context);
    },
  });
  try {
    const worker = (await import('../../query-encoder/worker')).default;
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
