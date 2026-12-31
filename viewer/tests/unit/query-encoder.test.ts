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
const post = (body: string) => new Request('https://encoder/encode', { method: 'POST', body });
const text = '{"text":"harbor"}';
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
  assert.deepEqual(await health(), { loaded: false, space: 'sample' });
  assert.deepEqual(f.counts(), [0, 0]);
  const replies = await Promise.all(Array.from({ length: 8 }, () => f.fetch(post(text))));
  for (const reply of replies)
    assert.deepEqual(await reply.json(), { queryVector: [6, 1], queryVectorSpace: 'sample' });
  assert.deepEqual(f.counts(), [1, 1]);
  assert.deepEqual(await health(), { loaded: true, space: 'sample' });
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
    ['{"text":" "}', 400],
    ['{"text":"x","audienceScope":"enclave_private"}', 403],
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
  for (const res of replies) assert.deepEqual((await res.json()).queryVector, [1, 1]);
  assert.equal((await ask()).status, 200);
  assert.deepEqual(keys, ['a']);
  assert.equal((await ask({ MODEL_SHA256: '0'.repeat(64) })).status, 503);
  assert.deepEqual((await (await ask({ MODEL_KEY: 'b' })).json()).queryVector, [2, 1]);
  const other = await ask({ ROW_SEARCH_BUCKET: { ...env.ROW_SEARCH_BUCKET } });
  assert.deepEqual((await other.json()).queryVector, [3, 1]);
  assert.equal((await ask({ MODEL_DIM: '3' })).status, 503);
  assert.equal((await (await ask({ MODEL_SPACE: 'new' })).json()).queryVectorSpace, 'new');
  assert.equal((await ask({ AUDIENCE_SCOPE: 'enclave_private' })).status, 403);
  assert.deepEqual(keys, ['a', 'a', 'b', 'a', 'a', 'a']);
});

test('encoder evicts the least recently used idle model and frees its WASM handle exactly once', async () => {
  const { ask, keys, freed } = workerFixture();
  for (const MODEL_KEY of ['a', 'b', 'a', 'c', 'a', 'b'])
    assert.equal((await ask({ MODEL_KEY })).status, 200);
  assert.deepEqual(keys, ['a', 'b', 'c', 'b']);
  assert.deepEqual(freed, [2, 3]);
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
  const pending = [ask(), ask({ MODEL_KEY: 'b' })];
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
  assert.deepEqual((await (await ask()).json()).queryVector, [1, 1]);
});
