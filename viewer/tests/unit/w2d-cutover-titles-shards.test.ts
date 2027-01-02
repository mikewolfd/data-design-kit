/**
 * Wave 2D-cutover unit tests:
 * - `FSTSHD01` binary parser (alignment, zero-copy, IEEE CRC-32, planted negative controls)
 * - `createTitlesShardWorker` (/health, 403-before-413/400, 409 digest mismatch, tie-breaking, dedup)
 * - `createWasmTitlesShardScorer` (OSQ-2b FastScan + Everett-PCA dispatch and `free()` cleanup)
 * - `titles-coordinator.ts` (16-shard parallel fanout, Wave 0 exact short-circuit, SPQV supersede,
 *   partial failure degradation, mixed-digest refusal, Tier-C delta-ring fail-closed revocation)
 * - `serve.ts` (`TITLES_SHARD_ENABLED` hook on `all-titles` hybrid + `2.36 MiB` CachedR2Meta HIT)
 * - `deploy-titles-shards.mjs` (arg parsing, placeholder enforcement, manifest SHA/scope guards)
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RevocationStateUnavailableError } from '../../search-server/delta-ring';
import {
  createCachedR2MetaHandler,
  searchGraphWorker,
  type Bucket,
  type Env,
} from '../../search-server/serve';
import {
  discoverTitlesShardBindings,
  runTitlesCoordinatorSearch,
  type TitlesShardBinding,
  type TitlesShardEnvMap,
} from '../../search-server/titles-coordinator';
import {
  crc32Ieee,
  createTitlesShardWorker,
  createWasmTitlesShardScorer,
  expectedShardPayloadBytes,
  MAX_TITLES_SHARD_REQUEST_BYTES,
  parseTitlesShardBinary,
  TITLES_SHARD_CODEC_EVERETT_4221,
  TITLES_SHARD_CODEC_EVERETT_4321,
  TITLES_SHARD_CODEC_OSQ2B,
  TITLES_SHARD_HEADER_BYTES,
  TITLES_SHARD_MAGIC,
  TITLES_SHARD_RESPONSE_SCHEMA,
  TITLES_SHARD_SCORE_PATH,
  type TitlesShardCodecId,
  type TitlesShardMeta,
} from '../../search-server/titles-shard-serve';
import {
  loadAndValidateManifest,
  parseArgs as parseDeployArgs,
  renderShardConfig,
} from '../../search-server/scripts/deploy-titles-shards.mjs';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function buildShard(options: {
  codecId?: TitlesShardCodecId;
  shardId?: number;
  numShards?: number;
  dim?: number;
  docIds?: number[];
  releaseDigestHex?: string;
  meta?: Record<string, unknown>;
  padMeta?: boolean;
  reservedByte?: number;
  corruptCrc?: boolean;
  payloadOverride?: Uint8Array;
}): Uint8Array {
  const codecId = options.codecId ?? TITLES_SHARD_CODEC_OSQ2B;
  const shardId = options.shardId ?? 0;
  const numShards = options.numShards ?? 16;
  const dim = options.dim ?? 256;
  const docIds = options.docIds ?? [10, 20, 30];
  const numRows = docIds.length;
  const digestHex = options.releaseDigestHex ?? DIGEST_A;
  const metaObj: Record<string, unknown> = options.meta ?? {
    audienceScope: 'public',
    ...(codecId === TITLES_SHARD_CODEC_OSQ2B
      ? { fwhtSeed: 123, qConst: 0.5 }
      : {
          bands: [
            { width: dim / 4, bits: 4 },
            { width: dim / 4, bits: codecId === TITLES_SHARD_CODEC_EVERETT_4221 ? 2 : 3 },
            { width: dim / 4, bits: 2 },
            { width: dim / 4, bits: 1 },
          ],
          mu: 0,
          qConst: 0.5,
        }),
  };
  let metaRaw = new TextEncoder().encode(JSON.stringify(metaObj));
  if (options.padMeta !== false) {
    const pad = (4 - (metaRaw.byteLength % 4)) % 4;
    if (pad > 0) {
      const padded = new Uint8Array(metaRaw.byteLength + pad);
      padded.set(metaRaw);
      padded.fill(0x20, metaRaw.byteLength);
      metaRaw = padded;
    }
  }
  const docIdsBytes = new Uint8Array(numRows * 4);
  const docView = new DataView(docIdsBytes.buffer);
  for (let i = 0; i < numRows; i += 1) {
    docView.setUint32(i * 4, docIds[i]!, true);
  }
  const payload =
    options.payloadOverride ??
    new Uint8Array(expectedShardPayloadBytes(codecId, numRows, dim, metaObj as TitlesShardMeta));

  const out = new Uint8Array(
    TITLES_SHARD_HEADER_BYTES + metaRaw.byteLength + docIdsBytes.byteLength + payload.byteLength,
  );
  out.set(new TextEncoder().encode(TITLES_SHARD_MAGIC), 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 1, true);
  view.setUint32(12, codecId, true);
  view.setUint32(16, shardId, true);
  view.setUint32(20, numShards, true);
  view.setUint32(24, numRows, true);
  view.setUint32(28, dim, true);
  out.set(hexToBytes(digestHex), 32);
  view.setUint32(64, payload.byteLength, true);
  view.setUint32(68, docIdsBytes.byteLength, true);
  view.setUint32(72, metaRaw.byteLength, true);
  if (options.reservedByte !== undefined) {
    out[80] = options.reservedByte;
  }
  out.set(metaRaw, TITLES_SHARD_HEADER_BYTES);
  out.set(docIdsBytes, TITLES_SHARD_HEADER_BYTES + metaRaw.byteLength);
  out.set(payload, TITLES_SHARD_HEADER_BYTES + metaRaw.byteLength + docIdsBytes.byteLength);
  const crc = crc32Ieee([
    out.subarray(0, 76),
    out.subarray(TITLES_SHARD_HEADER_BYTES, out.byteLength),
  ]);
  view.setUint32(76, options.corruptCrc ? crc ^ 1 : crc, true);
  return out;
}

function unitVec(dim: number, hotIdx = 0): number[] {
  const vec = new Array<number>(dim).fill(0);
  vec[hotIdx] = 1;
  return vec;
}

function scorePost(body: unknown, headers: Record<string, string> = {}, query = ''): Request {
  return new Request(`https://titles-shard.internal${TITLES_SHARD_SCORE_PATH}${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('parseTitlesShardBinary validates aligned/unaligned OSQ-2b and Everett shards and fails closed on every corruption mode', () => {
  for (const codecId of [
    TITLES_SHARD_CODEC_OSQ2B,
    TITLES_SHARD_CODEC_EVERETT_4221,
    TITLES_SHARD_CODEC_EVERETT_4321,
  ] as const) {
    const raw = buildShard({ codecId, shardId: 3, numShards: 16, dim: 256, docIds: [7, 13, 99] });
    const parsed = parseTitlesShardBinary(raw);
    assert.equal(parsed.codecId, codecId);
    assert.equal(parsed.shardId, 3);
    assert.equal(parsed.numShards, 16);
    assert.equal(parsed.numRows, 3);
    assert.equal(parsed.dim, 256);
    assert.equal(parsed.releaseDigestHex, DIGEST_A);
    assert.deepEqual([...parsed.docIds], [7, 13, 99]);
    // Zero-copy view checks when metaJson is 4-byte aligned.
    assert.equal(parsed.docIds.buffer, raw.buffer);
    assert.equal(parsed.payload.buffer, raw.buffer);
  }

  // Unaligned metaJson still decodes docIds accurately without throwing RangeError.
  const unaligned = buildShard({
    padMeta: false,
    meta: { audienceScope: 'public', tag: 'x' },
    docIds: [11, 22],
  });
  assert.deepEqual([...parseTitlesShardBinary(unaligned).docIds], [11, 22]);

  // Planted negative controls.
  assert.throws(() => parseTitlesShardBinary(new Uint8Array(12)), /Truncated/);
  const badMagic = buildShard({});
  badMagic[0] = 0x58;
  assert.throws(() => parseTitlesShardBinary(badMagic), /Invalid FSTSHD01 magic/);
  assert.throws(() => parseTitlesShardBinary(buildShard({ corruptCrc: true })), /CRC-32 mismatch/);
  assert.throws(() => parseTitlesShardBinary(buildShard({ reservedByte: 1 })), /reserved/);
  assert.throws(
    () => parseTitlesShardBinary(buildShard({ meta: { audienceScope: 'enclave_private' } })),
    /audienceScope/,
  );
  assert.throws(
    () => parseTitlesShardBinary(buildShard({ meta: { tag: 'missing-scope' } })),
    /audienceScope/,
  );
  assert.throws(
    () => parseTitlesShardBinary(buildShard({ shardId: 16, numShards: 16 })),
    /shardId/,
  );
  assert.throws(
    () => parseTitlesShardBinary(buildShard({ payloadOverride: new Uint8Array(12) })),
    /payloadBytes/,
  );
  const truncated = buildShard({}).subarray(0, 120);
  assert.throws(() => parseTitlesShardBinary(truncated), /length mismatch/);
});

test('createTitlesShardWorker enforces 403-before-413/400, 409 digest mismatch, /health, and deterministic Top-K', async () => {
  const shard = buildShard({ shardId: 2, numShards: 16, dim: 8, docIds: [10, 20, 30, 40] });
  let scorerCalls = 0;
  const worker = createTitlesShardWorker({
    shardBytes: shard,
    scorer: (_parsed, _q, _k) => {
      scorerCalls += 1;
      return [
        { docId: 30, score: 0.5 },
        { docId: 10, score: 0.9 },
        { docId: 10, score: 0.95 },
        { docId: 20, score: 0.95 },
        { docId: 40, score: Number.NaN },
        { docId: -1, score: 99 },
      ];
    },
    now: () => 100,
  });

  // /health ok and 403 on non-public env.
  const healthOk = await worker.fetch(new Request('https://titles-shard.internal/health'), {});
  assert.equal(healthOk.status, 200);
  assert.equal(healthOk.headers.get('cache-control'), 'no-store');
  const healthBody = (await healthOk.json()) as Record<string, unknown>;
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.shardId, 2);
  assert.equal(healthBody.releaseDigest, DIGEST_A);
  assert.equal(
    (
      await worker.fetch(new Request('https://titles-shard.internal/health'), {
        AUDIENCE_SCOPE: 'enclave_private',
      })
    ).status,
    403,
  );

  // 403 strictly before 413 payload_too_large and strictly before scoring.
  const bigBody = {
    queryVector: unitVec(8),
    pad: 'x'.repeat(MAX_TITLES_SHARD_REQUEST_BYTES + 100),
  };
  const refusedHeader = await worker.fetch(
    scorePost(bigBody, { 'x-audience-scope': 'enclave_private' }),
    {},
  );
  assert.equal(refusedHeader.status, 403);
  assert.equal((await worker.fetch(scorePost(bigBody, {}, '?visibility_rank=1'), {})).status, 403);
  assert.equal((await worker.fetch(scorePost(bigBody), {})).status, 413);
  assert.equal(
    (await worker.fetch(scorePost({ queryVector: 'bad', audienceScope: 'enclave_private' }), {}))
      .status,
    403,
  );
  assert.equal(
    (await worker.fetch(scorePost({ queryVector: 'bad', filters: { visibility_rank: ['1'] } }), {}))
      .status,
    403,
  );
  assert.equal(scorerCalls, 0);

  // 409 on releaseDigest mismatch.
  const mismatch = await worker.fetch(
    scorePost({ queryVector: unitVec(8), releaseDigest: DIGEST_B }),
    {},
  );
  assert.equal(mismatch.status, 409);

  // 400 on zero vector, wrong dim, non-finite entry, bad topK.
  assert.equal(
    (await worker.fetch(scorePost({ queryVector: new Array(8).fill(0) }), {})).status,
    400,
  );
  assert.equal((await worker.fetch(scorePost({ queryVector: unitVec(4) }), {})).status, 400);
  assert.equal(
    (await worker.fetch(scorePost({ queryVector: unitVec(8), topK: 257 }), {})).status,
    400,
  );

  // Happy path: dedup keeps max score, ties break docId ASC, NaN & negative docIds stripped.
  const ok = await worker.fetch(
    scorePost({ queryVector: unitVec(8), topK: 3, releaseDigest: DIGEST_A }),
    {},
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const body = (await ok.json()) as {
    schema: string;
    shardId: number;
    hits: Array<{ docId: number; score: number }>;
  };
  assert.equal(body.schema, TITLES_SHARD_RESPONSE_SCHEMA);
  assert.equal(body.shardId, 2);
  assert.deepEqual(body.hits, [
    { docId: 10, score: 0.95 },
    { docId: 20, score: 0.95 },
    { docId: 30, score: 0.5 },
  ]);
  assert.equal(scorerCalls, 1);

  // Corrupt shard bytes fail closed with 503 on /health and /score, still 403 on non-public request.
  const broken = createTitlesShardWorker({ shardBytes: new Uint8Array(4) });
  assert.equal(
    (await broken.fetch(new Request('https://titles-shard.internal/health'), {})).status,
    503,
  );
  assert.equal((await broken.fetch(scorePost({ queryVector: unitVec(8) }), {})).status, 503);
  assert.equal(
    (
      await broken.fetch(
        scorePost({ queryVector: unitVec(8) }, { 'x-audience-scope': 'enclave_private' }),
        {},
      )
    ).status,
    403,
  );
});

test('createWasmTitlesShardScorer dispatches OSQ-2b FastScan (with free) and Everett-PCA cleanly', () => {
  let freed = 0;
  let seenOsqArgs: unknown[] = [];
  let seenEverettRows = 0;
  const scorer = createWasmTitlesShardScorer({
    Osq2bFastScanScorer: class {
      constructor(...args: unknown[]) {
        seenOsqArgs = args;
      }
      isBadQuery() {
        return false;
      }
      scoreBlocksWithIds(_blk: Uint8Array, _sb: Uint8Array, docIds: Int32Array) {
        assert.deepEqual([...docIds], [5, 8]);
      }
      finishInto(outIds: Int32Array, outScores: Float32Array) {
        outIds[0] = 8;
        outScores[0] = 0.8;
        outIds[1] = 5;
        outScores[1] = 0.4;
        return 2;
      }
      free() {
        freed += 1;
      }
    },
    scoreEverettPcaRows(_q, _qConst, _codes, _meta, numDocs, dim, bandDims, bandBits, outScores) {
      seenEverettRows = numDocs;
      assert.equal(dim, 256);
      assert.deepEqual([...bandDims], [64, 64, 64, 64]);
      assert.deepEqual([...bandBits], [4, 2, 2, 1]);
      outScores[0] = 0.2;
      outScores[1] = 0.9;
      outScores[2] = 0.9;
    },
  });

  const osqShard = parseTitlesShardBinary(
    buildShard({ codecId: TITLES_SHARD_CODEC_OSQ2B, dim: 8, docIds: [5, 8] }),
  );
  const osqHits = scorer(osqShard, Float32Array.from(unitVec(8)), 2);
  assert.equal(freed, 1, 'WASM scorer must always call free()');
  assert.equal(seenOsqArgs[0], 8);
  assert.deepEqual(osqHits, [
    { docId: 8, score: Math.fround(0.8) },
    { docId: 5, score: Math.fround(0.4) },
  ]);

  const evShard = parseTitlesShardBinary(
    buildShard({ codecId: TITLES_SHARD_CODEC_EVERETT_4221, dim: 256, docIds: [1, 20, 3] }),
  );
  const evHits = scorer(evShard, Float32Array.from(unitVec(256)), 2);
  assert.equal(seenEverettRows, 3);
  assert.deepEqual(evHits, [
    { docId: 3, score: Math.fround(0.9) },
    { docId: 20, score: Math.fround(0.9) },
  ]);
});

test('titles-coordinator fans out across 16 shards in parallel, handles exact short-circuit, degradation, digest mismatch, and fail-closed delta-ring', async () => {
  const makeEnv16 = (
    handler: (shardId: number, request: Request) => Promise<Response>,
  ): TitlesShardEnvMap => {
    const env: TitlesShardEnvMap = { TITLES_SHARD_ENABLED: 'true', TITLES_SHARD_COUNT: '16' };
    for (let i = 0; i < 16; i += 1) {
      env[`TITLES_SHARD_${i}`] = {
        fetch: (req) => handler(i, req instanceof Request ? req : new Request(req)),
      } satisfies TitlesShardBinding;
    }
    return env;
  };

  // Incomplete bindings fail closed when allowPartialBindings is false.
  const partialEnv: TitlesShardEnvMap = { TITLES_SHARD_0: { fetch: async () => new Response() } };
  const disc = discoverTitlesShardBindings(partialEnv, 16);
  assert.equal(disc.complete, false);
  assert.equal(disc.missingIndices.length, 15);
  const incErr = await runTitlesCoordinatorSearch({
    query: 'test',
    queryVector: unitVec(8),
    env: partialEnv,
  });
  assert.equal(incErr.kind, 'error');
  if (incErr.kind === 'error') assert.equal(incErr.code, 'titles_shards_incomplete');

  // Parallel 16-shard fanout + SPQV aborts/supersedes speculative encoder + Top-K merge + delta-ring takedown & visibility.
  let inFlight = 0;
  let peakInFlight = 0;
  let encoderAborted = false;
  const fullEnv = makeEnv16(async (shardId) => {
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    return Response.json({
      schema: TITLES_SHARD_RESPONSE_SCHEMA,
      version: 1,
      shardId,
      releaseDigest: DIGEST_A,
      codec: 'osq_2b_fastscan',
      rowsScanned: 100,
      topK: 4,
      hits: [{ docId: shardId + 1, score: (shardId + 1) / 20 }],
      elapsedMs: 1,
    });
  });

  const happy = await runTitlesCoordinatorSearch({
    query: 'infrastructure',
    topK: 4,
    releaseDigest: DIGEST_A,
    env: fullEnv,
    deps: {
      spqvLookup: async () => ({ vector: unitVec(8), key: 'head' }),
      encodeQuery: async ({ signal }) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ vector: unitVec(8) }), 500);
          signal.addEventListener(
            'abort',
            () => {
              encoderAborted = true;
              clearTimeout(timer);
              resolve(null);
            },
            { once: true },
          );
        }),
      loadRevocationState: async () => ({
        statutoryTakedowns: ['16'], // docId 16 (highest base score 0.80) must disappear!
        revokedNodes: [15], // docId 15 must disappear!
      }),
      loadHotTip: async () => [
        { docId: '999', score: 0.99, visibility_rank: 0, updatedAtMs: 10_000 },
        { docId: '1000', score: 1.0, visibility_rank: 1, updatedAtMs: 10_000 }, // hidden rank=1
      ],
      now: () => 10_500,
    },
  });
  assert.equal(happy.kind, 'hybrid');
  if (happy.kind === 'hybrid') {
    assert.equal(happy.shardsContacted, 16);
    assert.equal(happy.shardsSucceeded, 16);
    assert.equal(happy.degraded, false);
    assert.equal(happy.vectorSource, 'spqv');
    assert.equal(encoderAborted, true, 'SPQV hit must abort in-flight speculative encoder');
    assert.equal(happy.wave0.branches.encoder.status, 'superseded');
    assert.ok(peakInFlight >= 2, `expected parallel shard fanout, peak=${peakInFlight}`);
    assert.deepEqual(
      happy.hits.map((h) => h.docId),
      ['999', '14', '13', '12'],
    );
  }

  // Exact match short-circuits without hitting any shard.
  let shardTouched = false;
  const exactRes = await runTitlesCoordinatorSearch({
    query: 'PL 117-58',
    env: makeEnv16(async () => {
      shardTouched = true;
      return new Response(null, { status: 500 });
    }),
    deps: {
      exactResolve: async () => ({ matched: true, pinned: true, result: { title: 'Pinned' } }),
      spqvLookup: async () => ({ vector: unitVec(8) }),
    },
  });
  assert.equal(exactRes.kind, 'exact_short_circuit');
  assert.equal(shardTouched, false);

  // One shard HTTP 500 + one shard digest mismatch mark degraded without mixing digests.
  const mixedEnv = makeEnv16(async (shardId) => {
    if (shardId === 4) return new Response('boom', { status: 500 });
    const digest = shardId === 7 ? DIGEST_B : DIGEST_A;
    return Response.json({
      schema: TITLES_SHARD_RESPONSE_SCHEMA,
      version: 1,
      shardId,
      releaseDigest: digest,
      codec: 'osq_2b_fastscan',
      rowsScanned: 10,
      topK: 4,
      hits: [{ docId: shardId + 1, score: shardId === 7 ? 10.0 : 0.5 }],
      elapsedMs: 1,
    });
  });
  const mixed = await runTitlesCoordinatorSearch({
    query: 'grants',
    queryVector: unitVec(8),
    topK: 4,
    env: mixedEnv,
  });
  assert.equal(mixed.kind, 'hybrid');
  if (mixed.kind === 'hybrid') {
    assert.equal(mixed.degraded, true);
    assert.equal(mixed.shardsSucceeded, 14);
    assert.equal(mixed.degradedShards.length, 2);
    assert.ok(!mixed.hits.some((h) => h.docId === '8'), 'mismatched digest shard must be excluded');
  }

  // Revocation state failure fails closed with 503 revocation_unavailable (never leaks base hits!).
  const revFail = await runTitlesCoordinatorSearch({
    query: 'grants',
    queryVector: unitVec(8),
    topK: 4,
    env: fullEnv,
    deps: {
      loadRevocationState: async () => {
        throw new RevocationStateUnavailableError('kv_down');
      },
    },
  });
  assert.equal(revFail.kind, 'error');
  if (revFail.kind === 'error') {
    assert.equal(revFail.status, 503);
    assert.equal(revFail.code, 'revocation_unavailable');
  }
});

test('serve.ts caches 2.36 MiB sparse_hi.meta.bin in CachedR2Meta and routes all-titles hybrid via TITLES_SHARD_ENABLED', async () => {
  // 2.36 MiB object hits CachedR2Meta immutable cache (previously missed at 2 MiB!).
  const size236 = Math.floor(2.36 * 1024 * 1024);
  const metaHandler = createCachedR2MetaHandler();
  const bucket: Bucket = {
    async get(key) {
      if (key.endsWith('sparse_hi.meta.bin')) {
        const bytes = new Uint8Array(size236);
        return {
          size: size236,
          etag: 'm1',
          httpEtag: '"m1"',
          httpMetadata: {},
          arrayBuffer: async () => bytes.buffer.slice(0),
          json: async () => ({}),
        };
      }
      if (key === 'all-titles/current.json') {
        return {
          json: async () => ({
            schema_version: 'ddk-search-graph-v2',
            catalog: 'all-titles',
            releaseDigest: DIGEST_A,
            capabilities: ['hybrid', 'sparse'],
            planes: { search: [] },
          }),
        };
      }
      return null;
    },
  };
  const cachedRes = await metaHandler(
    new Request(
      `https://row-search.internal/__r2meta/v1/${encodeURIComponent(`all-titles/${DIGEST_A}/sparse_hi.meta.bin`)}`,
    ),
    { ROW_SEARCH_BUCKET: bucket },
  );
  assert.equal(cachedRes.status, 200);
  assert.equal(cachedRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // TITLES_SHARD_ENABLED='true' routes all-titles hybrid search through titlesCoordinator hook;
  // TITLES_SHARD_ENABLED='false' stays on legacy searchV2 cleanly.
  let coordCalls = 0;
  let legacyCalls = 0;
  const worker = searchGraphWorker(
    {
      capabilities: ['hybrid', 'sparse'],
      searchV2: async () => {
        legacyCalls += 1;
        return {
          schema_version: 'ddk-search-graph-v2',
          catalog: 'all-titles',
          tables: [],
          rows: [],
          more: false,
          unread: false,
        };
      },
    },
    {
      titlesCoordinator: async () => {
        coordCalls += 1;
        return {
          kind: 'hybrid',
          hits: [
            {
              docId: '42',
              nodeId: 42,
              score: 0.88,
              visibility_rank: 0,
              source: 'base',
            },
          ],
          lexical: undefined,
          releaseDigest: DIGEST_A,
          degraded: false,
          shortCircuited: false,
          shardsContacted: 16,
          shardsSucceeded: 16,
          degradedShards: [],
          allShardsFailed: false,
          vectorSource: 'spqv',
          wave0: {
            startedAtMs: 0,
            completedAtMs: 1,
            maxConcurrency: 6,
            peakConcurrency: 2,
            shortCircuited: false,
            denseTrigger: 'spqv',
            branches: {
              exact: { status: 'skipped', startedAtMs: null, settledAtMs: null },
              spqv: { status: 'hit', startedAtMs: 0, settledAtMs: 1 },
              encoder: { status: 'skipped', startedAtMs: null, settledAtMs: null },
              lexical: { status: 'skipped', startedAtMs: null, settledAtMs: null },
              dense: { status: 'ok', startedAtMs: 1, settledAtMs: 1 },
            },
          },
        };
      },
    },
  );
  const baseEnv: Env = { ROW_SEARCH_BUCKET: bucket };
  const makeReq = (mode: 'hybrid' | 'sparse') =>
    new Request('https://rows.example/all-titles/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'budget', mode }),
    });

  // Flag off -> legacy searchV2.
  const offRes = await worker.fetch(
    makeReq('hybrid'),
    { ...baseEnv, TITLES_SHARD_ENABLED: 'false' },
    {},
  );
  assert.equal(offRes.status, 200);
  assert.equal(coordCalls, 0);
  assert.equal(legacyCalls, 1);

  // Flag on + sparse -> legacy searchV2.
  const sparseRes = await worker.fetch(
    makeReq('sparse'),
    { ...baseEnv, TITLES_SHARD_ENABLED: 'true' },
    {},
  );
  assert.equal(sparseRes.status, 200);
  assert.equal(coordCalls, 0);
  assert.equal(legacyCalls, 2);

  // Flag on + hybrid -> titles-coordinator fast path.
  const onRes = await worker.fetch(
    makeReq('hybrid'),
    { ...baseEnv, TITLES_SHARD_ENABLED: 'true' },
    {},
  );
  assert.equal(onRes.status, 200);
  assert.equal(onRes.headers.get('x-row-search-accelerator'), 'titles-shards');
  const onJson = (await onRes.json()) as {
    rows: Array<{ key: string[] }>;
    shardsSucceeded: number;
  };
  assert.equal(coordCalls, 1);
  assert.equal(legacyCalls, 2);
  assert.equal(onJson.shardsSucceeded, 16);
  assert.deepEqual(onJson.rows[0]?.key, ['42']);
});

test('deploy-titles-shards CLI validates args, templates, SHA-256 digests, symlinks, and public scope', () => {
  const opts = parseDeployArgs([
    '--manifest',
    'shards_manifest.json',
    '--wasm-dir',
    'wasm',
    '--shards',
    '1,0,1',
    '--concurrency',
    '4',
    '--dry-run',
  ]);
  assert.deepEqual(opts.shards, [0, 1]);
  assert.equal(opts.concurrency, 4);
  assert.equal(opts.dryRun, true);
  assert.throws(() => parseDeployArgs(['--concurrency', '5']), /concurrency/);

  assert.throws(
    () =>
      renderShardConfig('{"name":"ddk-titles-shard-__SHARD_ID__","main":"__SHARD_MAIN__"}', {
        __SHARD_ID__: 0,
      }),
    /Unsubstituted/,
  );
  assert.equal(
    renderShardConfig('{"name":"ddk-titles-shard-__SHARD_ID__"}', { __SHARD_ID__: 7 }),
    '{"name":"ddk-titles-shard-7"}',
  );

  const dir = mkdtempSync(join(tmpdir(), 'ddk-deploy-test-'));
  try {
    const shardBytes = buildShard({ shardId: 0, numShards: 1, dim: 8, docIds: [1] });
    const sha = createHash('sha256').update(shardBytes).digest('hex');
    writeFileSync(join(dir, 'shard_00.bin'), shardBytes);
    const manifestPath = join(dir, 'shards_manifest.json');
    const writeManifest = (overrides: Record<string, unknown> = {}) =>
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schema: 'fast-search/titles-shards-manifest',
          version: 1,
          codec: 'osq_2b_fastscan',
          codecId: 1,
          numShards: 1,
          totalRows: 1,
          dim: 8,
          releaseDigest: DIGEST_A,
          audienceScope: 'public',
          shards: [{ shardId: 0, file: 'shard_00.bin', sha256: sha }],
          ...overrides,
        }),
      );

    writeManifest();
    const ok = loadAndValidateManifest(manifestPath, dir);
    assert.equal(ok.codecTag, 'osq_2b');
    assert.equal(ok.byId.size, 1);

    writeManifest({ audienceScope: 'enclave_private' });
    assert.throws(() => loadAndValidateManifest(manifestPath, dir), /non-public/);

    writeManifest({ shards: [{ shardId: 0, file: 'shard_00.bin', sha256: DIGEST_B }] });
    assert.throws(() => loadAndValidateManifest(manifestPath, dir), /SHA-256 mismatch/);

    symlinkSync(join(dir, 'shard_00.bin'), join(dir, 'link.bin'));
    writeManifest({ shards: [{ shardId: 0, file: 'link.bin', sha256: sha }] });
    assert.throws(() => loadAndValidateManifest(manifestPath, dir), /no symlinks/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
