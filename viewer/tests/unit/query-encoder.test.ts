import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createEncoder } from '../../query-encoder/encode-core';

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
