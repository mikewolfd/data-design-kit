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
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { RevocationStateUnavailableError } from '../../search-server/delta-ring';
import {
  createCachedR2MetaHandler,
  createIsolateRangeLru,
  fetchCachedR2RangeObject,
  fetchDirectR2RangeWithL1,
  getIsolateRangeLru,
  isCacheableR2Range,
  isContentAddressedR2Key,
  isPublicEnvAndRequest,
  MAX_ISOLATE_RANGE_LRU_BYTES,
  MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES,
  MAX_R2_RANGE_CACHE_BYTES,
  searchGraphWorker,
  type Bucket,
  type Env,
} from '../../search-server/serve';
import {
  DEFAULT_TITLES_SHARD_TIMEOUT_MS,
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
  normalizeQueryVectorF32,
  parseTitlesShardBinary,
  TITLES_SHARD_CODEC_EVERETT_4221,
  TITLES_SHARD_CODEC_EVERETT_4321,
  TITLES_SHARD_CODEC_EVERETT_GENERAL,
  TITLES_SHARD_CODEC_OSQ2B,
  TITLES_SHARD_HEADER_BYTES,
  TITLES_SHARD_MAGIC,
  TITLES_SHARD_RESPONSE_SCHEMA,
  TITLES_SHARD_SCORE_PATH,
  type TitlesShardCodecId,
  type TitlesShardMeta,
  type TitlesShardWasmModule,
} from '../../search-server/titles-shard-serve';
import {
  checkHealth,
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
      : codecId === TITLES_SHARD_CODEC_EVERETT_GENERAL
        ? {
            bands: [
              { width: dim / 2, bits: 4 },
              { width: dim / 2, bits: 2 },
            ],
            fwhtSeed: 2026,
            muVector: new Array<number>(dim).fill(0),
          }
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
    querySpace: 'rotated',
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
    scorePost({ queryVector: unitVec(8), querySpace: 'rotated', releaseDigest: DIGEST_B }),
    {},
  );
  assert.equal(mismatch.status, 409);

  // 400 on zero vector, float32 overflow (1e200), float32 underflow (1e-100), wrong dim, bad topK, bad querySpace.
  assert.equal(normalizeQueryVectorF32([1e200, 1, 0, 0, 0, 0, 0, 0], 8), null);
  assert.equal(normalizeQueryVectorF32([1e-100, 0, 0, 0, 0, 0, 0, 0], 8), null);
  assert.equal(
    (
      await worker.fetch(
        scorePost({ queryVector: [1e200, 0, 0, 0, 0, 0, 0, 0], querySpace: 'rotated' }),
        {},
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await worker.fetch(
        scorePost({ queryVector: [1e-100, 0, 0, 0, 0, 0, 0, 0], querySpace: 'rotated' }),
        {},
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await worker.fetch(
        scorePost({ queryVector: new Array(8).fill(0), querySpace: 'rotated' }),
        {},
      )
    ).status,
    400,
  );
  assert.equal(
    (await worker.fetch(scorePost({ queryVector: unitVec(4), querySpace: 'rotated' }), {})).status,
    400,
  );
  assert.equal(
    (
      await worker.fetch(
        scorePost({ queryVector: unitVec(8), querySpace: 'rotated', topK: 257 }),
        {},
      )
    ).status,
    400,
  );
  assert.equal(
    (await worker.fetch(scorePost({ queryVector: unitVec(8), querySpace: 'bogus' }), {})).status,
    400,
  );

  // Happy path: dedup keeps max score, ties break docId ASC, NaN & negative docIds stripped.
  const ok = await worker.fetch(
    scorePost({ queryVector: unitVec(8), querySpace: 'rotated', topK: 3, releaseDigest: DIGEST_A }),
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

test('createWasmTitlesShardScorer dispatches OSQ-2b FastScan (with free) and Everett-PCA cleanly', async () => {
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

  // P2-6: duplicate docIds inside an Everett shard keep highest score without shrinking unique Top-K.
  const dupScorer = createWasmTitlesShardScorer({
    Osq2bFastScanScorer: class {
      isBadQuery() {
        return false;
      }
      scoreBlocksWithIds() {}
      finishInto() {
        return 0;
      }
      free() {}
    },
    scoreEverettPcaRows(_q, _qc, _c, _m, _n, _d, _bd, _bb, outScores) {
      outScores[0] = 0.9;
      outScores[1] = 0.95;
      outScores[2] = 0.4;
    },
  });
  const dupEvShard = parseTitlesShardBinary(
    buildShard({ codecId: TITLES_SHARD_CODEC_EVERETT_4221, dim: 256, docIds: [7, 7, 9] }),
  );
  assert.deepEqual(dupScorer(dupEvShard, Float32Array.from(unitVec(256)), 2), [
    { docId: 7, score: Math.fround(0.95) },
    { docId: 9, score: Math.fround(0.4) },
  ]);

  // P0-1: rotated querySpace on Everett requires matching pcaBasisSha256 (400 missing, 409 mismatch).
  const evWithBasis = buildShard({
    codecId: TITLES_SHARD_CODEC_EVERETT_4221,
    dim: 256,
    docIds: [1],
    meta: {
      audienceScope: 'public',
      bands: [
        { width: 64, bits: 4 },
        { width: 64, bits: 2 },
        { width: 64, bits: 2 },
        { width: 64, bits: 1 },
      ],
      mu: 0,
      qConst: 0.5,
      pcaBasisOffset: 0,
      pcaBasisF16Bytes: 256 * 256 * 2,
      pcaBasisSha256: DIGEST_A,
    },
    payloadOverride: new Uint8Array(256 * 256 * 2 + 82),
  });
  const evWorker = createTitlesShardWorker({ shardBytes: evWithBasis, scorer: () => [] });
  assert.equal(
    (await evWorker.fetch(scorePost({ queryVector: unitVec(256), querySpace: 'rotated' }), {}))
      .status,
    400,
  );
  assert.equal(
    (
      await evWorker.fetch(
        scorePost({ queryVector: unitVec(256), querySpace: 'rotated', pcaBasisSha256: DIGEST_B }),
        {},
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await evWorker.fetch(
        scorePost({ queryVector: unitVec(256), querySpace: 'rotated', pcaBasisSha256: DIGEST_A }),
        {},
      )
    ).status,
    200,
  );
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

  // P1-1: revoked / statutory_takedown / visibility_rank != 0 exact match CANNOT short-circuit.
  for (const revCase of [
    { exact: { docId: 'EX-1', title: 'Taken Down' }, snap: { statutoryTakedowns: ['EX-1'] } },
    { exact: { docId: 'EX-2', nodeId: 77, title: 'Node Revoked' }, snap: { revokedNodes: [77] } },
    { exact: { docId: 'EX-3', visibility_rank: 1, title: 'Hidden' }, snap: {} },
  ]) {
    const blocked = await runTitlesCoordinatorSearch({
      query: 'PL 117-58',
      queryVector: unitVec(8),
      topK: 2,
      env: fullEnv,
      deps: {
        exactResolve: async () => ({ matched: true, pinned: true, result: revCase.exact }),
        loadRevocationState: async () => revCase.snap,
      },
    });
    assert.equal(
      blocked.kind,
      'hybrid',
      `revoked exact match must not short-circuit: ${revCase.exact.docId}`,
    );
  }
  const exactRevErr = await runTitlesCoordinatorSearch({
    query: 'PL 117-58',
    queryVector: unitVec(8),
    env: fullEnv,
    deps: {
      exactResolve: async () => ({ matched: true, pinned: true, result: { docId: 'EX-9' } }),
      loadRevocationState: async () => {
        throw new RevocationStateUnavailableError('rev_down');
      },
    },
  });
  assert.equal(exactRevErr.kind, 'error');
  if (exactRevErr.kind === 'error') assert.equal(exactRevErr.status, 503);

  // P1-2: strict majority digest wins when shard_0 is stale and shards 1..15 are fresh; 8-vs-8 tie fails closed.
  const majorityEnv = makeEnv16(async (shardId) =>
    Response.json({
      schema: TITLES_SHARD_RESPONSE_SCHEMA,
      version: 1,
      shardId,
      releaseDigest: shardId === 0 ? DIGEST_B : DIGEST_A,
      codec: 'osq_2b_fastscan',
      rowsScanned: 10,
      topK: 4,
      hits: [{ docId: shardId + 1, score: shardId === 0 ? 9.0 : 0.5 }],
      elapsedMs: 1,
    }),
  );
  const majority = await runTitlesCoordinatorSearch({
    query: 'water',
    queryVector: unitVec(8),
    topK: 4,
    env: majorityEnv,
  });
  assert.equal(majority.kind, 'hybrid');
  if (majority.kind === 'hybrid') {
    assert.equal(majority.releaseDigest, DIGEST_A);
    assert.equal(majority.shardsSucceeded, 15);
    assert.equal(majority.degraded, true);
    assert.deepEqual(majority.degradedShards, [{ shardId: 0, reason: 'release_digest_mismatch' }]);
    assert.ok(!majority.hits.some((h) => h.docId === '1'));
  }
  const tieEnv = makeEnv16(async (shardId) =>
    Response.json({
      schema: TITLES_SHARD_RESPONSE_SCHEMA,
      version: 1,
      shardId,
      releaseDigest: shardId < 8 ? DIGEST_A : DIGEST_B,
      codec: 'osq_2b_fastscan',
      rowsScanned: 10,
      topK: 4,
      hits: [{ docId: shardId + 1, score: 0.5 }],
      elapsedMs: 1,
    }),
  );
  const tie = await runTitlesCoordinatorSearch({
    query: 'water',
    queryVector: unitVec(8),
    topK: 4,
    env: tieEnv,
  });
  assert.equal(tie.kind, 'hybrid');
  if (tie.kind === 'hybrid') {
    assert.equal(tie.shardsSucceeded, 0);
    assert.equal(tie.allShardsFailed, true);
    assert.equal(tie.denseUnavailable, true);
    assert.equal(tie.degraded, true);
    assert.equal(tie.hits.length, 0);
  }

  // P0-2: vectorSource === 'none' marks denseUnavailable + degraded so CachedQuery never caches empty 200.
  const noVec = await runTitlesCoordinatorSearch({
    query: 'water',
    topK: 4,
    env: fullEnv,
    deps: {
      spqvLookup: async () => null,
      encodeQuery: async () => null,
    },
  });
  assert.equal(noVec.kind, 'hybrid');
  if (noVec.kind === 'hybrid') {
    assert.equal(noVec.vectorSource, 'none');
    assert.equal(noVec.denseUnavailable, true);
    assert.equal(noVec.degraded, true);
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
            {
              docId: '43',
              nodeId: 43,
              score: 0.77,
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
          denseUnavailable: false,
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
      hydrateTitleHits: async (hits) =>
        hits.map((h) => ({
          catalog: 'harbor',
          dataset: 'vessels',
          key: [h.docId],
          title: `Vessel ${h.docId}`,
          score: h.score,
          visibility_rank: h.visibility_rank,
        })),
    },
  );
  const baseEnv: Env = { ROW_SEARCH_BUCKET: bucket };
  const makeReq = (body: Record<string, unknown>) =>
    new Request('https://rows.example/all-titles/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  // Flag off -> legacy searchV2.
  const offRes = await worker.fetch(
    makeReq({ query: 'budget', mode: 'hybrid' }),
    { ...baseEnv, TITLES_SHARD_ENABLED: 'false' },
    {},
  );
  assert.equal(offRes.status, 200);
  assert.equal(coordCalls, 0);
  assert.equal(legacyCalls, 1);

  // Flag on + sparse or filtered or non-interpreted -> legacy searchV2.
  for (const body of [
    { query: 'budget', mode: 'sparse' },
    { query: 'budget', mode: 'hybrid', filters: { agency: ['EPA'] } },
    { query: 'budget', mode: 'hybrid', dataset: 'vessels' },
    { query: 'budget', mode: 'hybrid', searchMode: 'literal' },
  ]) {
    const r = await worker.fetch(makeReq(body), { ...baseEnv, TITLES_SHARD_ENABLED: 'true' }, {});
    assert.equal(r.status, 200);
  }
  assert.equal(coordCalls, 0);
  assert.equal(legacyCalls, 5);

  // Flag on + unfiltered interpreted hybrid -> titles-coordinator fast path with limit+1 `more` detection!
  const onRes = await worker.fetch(
    makeReq({ query: 'budget', mode: 'hybrid', limit: 1 }),
    { ...baseEnv, TITLES_SHARD_ENABLED: 'true' },
    {},
  );
  assert.equal(onRes.status, 200);
  assert.equal(onRes.headers.get('x-row-search-accelerator'), 'titles-shards');
  const onJson = (await onRes.json()) as {
    rows: Array<{ catalog: string; dataset: string; key: string[]; title: string }>;
    more: boolean;
    shardsSucceeded: number;
  };
  assert.equal(coordCalls, 1);
  assert.equal(legacyCalls, 5);
  assert.equal(onJson.shardsSucceeded, 16);
  assert.equal(onJson.more, true);
  assert.deepEqual(onJson.rows[0]?.key, ['42']);
  assert.equal(onJson.rows[0]?.title, 'Vessel 42');

  // Unhydrated coordinator hits (no hydrateTitleHits and no embedded title card) fall through to engine.searchV2.
  let fallbackLegacy = 0;
  const unhydratedWorker = searchGraphWorker(
    {
      capabilities: ['hybrid', 'sparse'],
      searchV2: async () => {
        fallbackLegacy += 1;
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
      titlesCoordinator: async () => ({
        kind: 'hybrid',
        hits: [{ docId: '1', nodeId: 1, score: 0.9, visibility_rank: 0, source: 'base' }],
        lexical: undefined,
        releaseDigest: DIGEST_A,
        degraded: false,
        shortCircuited: false,
        shardsContacted: 16,
        shardsSucceeded: 16,
        degradedShards: [],
        allShardsFailed: false,
        denseUnavailable: false,
        vectorSource: 'spqv',
        wave0: {
          startedAtMs: 0,
          completedAtMs: 1,
          maxConcurrency: 6,
          peakConcurrency: 1,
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
      }),
    },
  );
  const fbRes = await unhydratedWorker.fetch(
    makeReq({ query: 'budget', mode: 'hybrid' }),
    { ...baseEnv, TITLES_SHARD_ENABLED: 'true' },
    {},
  );
  assert.equal(fbRes.status, 200);
  assert.equal(fallbackLegacy, 1);

  // P2-4: CachedQuery key diverges when TITLES_SHARD_ENABLED flips.
  const { searchGraphEntrypoints } = await import('../../search-server/serve');
  const ep = searchGraphEntrypoints({
    capabilities: ['hybrid', 'sparse'],
    searchV2: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'all-titles',
      tables: [],
      rows: [],
      more: false,
      unread: false,
    }),
  });
  const cacheUrls: string[] = [];
  for (const flag of ['false', 'true']) {
    const envFlag: Env = { ROW_SEARCH_BUCKET: bucket, TITLES_SHARD_ENABLED: flag };
    await ep.fetch(makeReq({ query: 'budget', mode: 'hybrid' }), envFlag, {
      exports: {
        CachedQuery: ({ props }: { props: unknown }) => ({
          async fetch(req: Request) {
            cacheUrls.push(req.url);
            return ep.cachedQueryFetch(req, envFlag, { props });
          },
        }),
      },
    });
  }
  assert.equal(cacheUrls.length, 2);
  assert.notEqual(
    cacheUrls[0],
    cacheUrls[1],
    'TITLES_SHARD_ENABLED must partition CachedQuery key',
  );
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

    // P2-3: duplicate shardId rejected.
    writeManifest({
      shards: [
        { shardId: 0, file: 'shard_00.bin', sha256: sha },
        { shardId: 0, file: 'shard_00.bin', sha256: sha },
      ],
    });
    assert.throws(() => loadAndValidateManifest(manifestPath, dir), /duplicate shardId/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy-titles-shards checkHealth validates shardId and releaseDigest strictly', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => Response.json({ ok: true, shardId: 3, releaseDigest: DIGEST_A });
  assert.equal((await checkHealth('https://example.invalid/health', 'ua', 3, DIGEST_A)).ok, true);
  assert.equal((await checkHealth('https://example.invalid/health', 'ua', 4, DIGEST_A)).ok, false);
  assert.equal((await checkHealth('https://example.invalid/health', 'ua', 3, DIGEST_B)).ok, false);
});

const STAGED_WASM_DIR =
  process.env.VPACK_WASM_DIR ??
  resolve(
    import.meta.dirname,
    '../../search-server/.engine/vendor/cloudflare-worker/vpack-wasm-pkg',
  );
const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test(
  'P0-1 real vpack_wasm recall: raw unrotated queries hit Top-1 and Top-5 recall >= 0.8 on packed osq_2b and everett_4221 shards',
  {
    skip:
      !existsSync(join(STAGED_WASM_DIR, 'vpack_wasm_bg.wasm')) || !process.env.FAST_SEARCH_SRC
        ? 'Set VPACK_WASM_DIR and FAST_SEARCH_SRC to run real-WASM cross-language recall parity.'
        : undefined,
  },
  async () => {
    const wasmPkg = (await import(
      pathToFileURL(join(STAGED_WASM_DIR, 'vpack_wasm.js')).href
    )) as TitlesShardWasmModule & { initSync(m: { module: BufferSource }): unknown };
    wasmPkg.initSync({ module: readFileSync(join(STAGED_WASM_DIR, 'vpack_wasm_bg.wasm')) });
    const realScorer = createWasmTitlesShardScorer(wasmPkg);

    const tmp = mkdtempSync(join(tmpdir(), 'w2d-real-recall-'));
    try {
      const pyBin = process.env.W2D_PYTHON ?? 'python3';
      const pyScript = `
import hashlib, json, struct, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'scripts'))})
import pack_titles_16shards as P
sys.path.insert(0, ${JSON.stringify(process.env.FAST_SEARCH_SRC!)})
from fast_search.codecs.common import fwht128x2
from fast_search.codecs.osq import encode_osq_2b, unpack_osq_2b_fastscan_blocks

out = Path(${JSON.stringify(tmp)})
rng = np.random.default_rng(2026)
n, d = 128, 256
vecs = rng.normal(size=(n, d)).astype(np.float32)
vecs /= np.linalg.norm(vecs, axis=1, keepdims=True)
# Plant realistic Top-5 semantic neighborhoods around the 5 queried anchors so ranks 2..5 are not white-noise ties.
for qi in (0, 17, 42, 73, 111):
    for offset, alpha in ((1, 0.88), (2, 0.78), (3, 0.68), (4, 0.58)):
        noise = rng.normal(size=(d,)).astype(np.float32)
        noise -= float(np.dot(noise, vecs[qi])) * vecs[qi]
        noise /= np.linalg.norm(noise)
        neighbor = alpha * vecs[qi] + np.sqrt(1.0 - alpha * alpha) * noise
        vecs[qi + offset] = neighbor / np.linalg.norm(neighbor)
np.save(out / "vecs.npy", vecs)

P.pack_everett_from_vectors(
    vectors_path=out / "vecs.npy",
    doc_ids_path=None,
    out_dir=out / "ev",
    codec_id=P.CODEC_EVERETT_4221,
    num_shards=1,
    max_gzip_bytes=10_000_000,
    partition="balanced",
)

blocks, sb = encode_osq_2b(fwht128x2(vecs, seed=2026))
q = unpack_osq_2b_fastscan_blocks(blocks, n).reshape(-1, 32)
pairs = q[:, :16] | (q[:, 16:] << 2)
packed = (pairs[:, ::2] | (pairs[:, 1::2] << 4)).reshape(n, d // 4)
rows = np.column_stack((packed, sb.view(np.uint8)))
doc_ids = np.arange(n, dtype="<u4")
ivf = out / "ivf"
ivf.mkdir()
cbytes = rows.tobytes() + doc_ids.tobytes()
(ivf / "clusters_00.bin").write_bytes(cbytes)
sizes_bytes = np.array([n], dtype="<u4").tobytes()
hdr = json.dumps({"sections": {"list_sizes_u32": {"offset": 0, "nbytes": len(sizes_bytes)}}}).encode()
pad = (64 - ((16 + len(hdr)) % 64)) % 64
off = 16 + len(hdr) + pad
hdr = json.dumps({"sections": {"list_sizes_u32": {"offset": off, "nbytes": len(sizes_bytes)}}}).encode()
pad = (64 - ((16 + len(hdr)) % 64)) % 64
cent = b"FSNVIVF1" + struct.pack("<Q", len(hdr)) + hdr + (b"\\x00" * pad) + sizes_bytes
(ivf / "centroids.bin").write_bytes(cent)
csha = hashlib.sha256(cbytes).hexdigest()
(ivf / "manifest.json").write_text(json.dumps({
    "magic": "FSNVIVF1", "schemaVersion": "1", "audienceScope": "public",
    "dim": d, "nlist": 1, "numDocs": n, "fwhtSeed": 2026,
    "files": {
        "centroids.bin": {"size": len(cent), "sha256": hashlib.sha256(cent).hexdigest()},
        "clusters.bin": {"size": len(cbytes), "sha256": csha},
    },
    "clusterShards": [{"key": "clusters_00.bin", "clusterStart": 0, "clusterEnd": 1, "size": len(cbytes), "sha256": csha}],
}))
P.pack_osq2b_from_ivf(ivf_dir=ivf, out_dir=out / "osq", num_shards=1, max_gzip_bytes=10_000_000, partition="balanced")

queries = []
for qi in (0, 17, 42, 73, 111):
    qv = vecs[qi] + 0.05 * rng.normal(size=(d,)).astype(np.float32)
    qv /= np.linalg.norm(qv)
    sims = vecs @ qv
    top5 = np.argsort(-sims)[:5].tolist()
    queries.append({"q": qv.tolist(), "top5": top5})
(out / "queries.json").write_text(json.dumps(queries))
`;
      execFileSync(pyBin, ['-c', pyScript], { stdio: 'inherit' });

      const queries = JSON.parse(readFileSync(join(tmp, 'queries.json'), 'utf8')) as Array<{
        q: number[];
        top5: number[];
      }>;

      for (const label of ['osq', 'ev'] as const) {
        const shardBytes = readFileSync(join(tmp, label, 'shard_00.bin'));
        const worker = createTitlesShardWorker({ shardBytes, scorer: realScorer });
        let top1Hits = 0;
        let recallSum = 0;
        for (const item of queries) {
          // Send RAW unrotated queryVector (default querySpace: 'raw')!
          const res = await worker.fetch(scorePost({ queryVector: item.q, topK: 5 }), {});
          assert.equal(res.status, 200, `${label} score failed`);
          const body = (await res.json()) as { hits: Array<{ docId: number; score: number }> };
          const gotIds = body.hits.map((h) => h.docId);
          if (gotIds[0] === item.top5[0]) top1Hits += 1;
          const overlap = gotIds.filter((id) => item.top5.includes(id)).length;
          recallSum += overlap / 5;
        }
        assert.equal(top1Hits, queries.length, `${label} expected exact Top-1 on all raw queries`);
        assert.ok(
          recallSum / queries.length >= 0.8,
          `${label} Top-5 recall ${recallSum / queries.length} < 0.8`,
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test('serve.ts wires denseShardScorer onto engine.searchV2 for all-titles and emits x-row-search-accelerator: titles-shards', async () => {
  const digest = '0add3b61ff9a5b9cb802f27535d1b8029b310a20ae30e68c5fd5946be7684d89';
  const manifest = {
    schemaVersion: 'fs-all-titles-superindex-v1',
    audienceScope: 'public',
    releaseDigest: digest,
    planes: { superIndex: { audienceScope: 'public' } },
  };
  const shard0 = createTitlesShardWorker({
    shardBytes: buildShard({
      shardId: 0,
      numShards: 1,
      dim: 256,
      docIds: [42],
      releaseDigestHex: digest,
    }),
    scorer: (_shard, _q, topK) => [{ docId: 42, score: 0.91 }].slice(0, topK),
  });
  let seenSuperDigest: unknown;
  let scorerHits = 0;
  const worker = searchGraphWorker({
    async searchV2(_bucket, m, _req, ctx) {
      seenSuperDigest = m.planes?.superIndex?.releaseDigest;
      assert.equal(typeof ctx.denseShardScorer, 'function');
      const res = await ctx.denseShardScorer!({
        vector: Float32Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)),
        topK: 4,
        releaseDigest: String(seenSuperDigest),
      });
      scorerHits = res.hits.length;
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'all-titles',
        tables: [],
        rows: [
          {
            catalog: 'harbor',
            dataset: 'vessels',
            key: ['42'],
            pk: { id: '42' },
            title: 'Hydrated Card 42',
            score: res.hits[0]!.score,
            visibility_rank: 0,
          },
        ],
        more: false,
        unread: false,
        degraded: res.degraded,
      };
    },
  });
  const bucket: Bucket = {
    async get(key) {
      if (key === 'all-titles/current.json') {
        return { json: async () => manifest };
      }
      return null;
    },
  };
  const res = await worker.fetch(
    new Request('https://row-search.internal/all-titles/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'vessels', mode: 'hybrid', limit: 5 }),
    }),
    {
      ROW_SEARCH_BUCKET: bucket,
      TITLES_SHARD_ENABLED: 'true',
      TITLES_SHARD_COUNT: '1',
      TITLES_SHARD_0: { fetch: (req) => shard0.fetch(req as Request, {}) },
    },
    {},
  );
  assert.equal(res.status, 200);
  assert.equal(seenSuperDigest, digest);
  assert.equal(scorerHits, 1);
  assert.equal(res.headers.get('x-row-search-accelerator'), 'titles-shards');
  const body = (await res.json()) as { rows: Array<{ title: string }> };
  assert.equal(body.rows[0]?.title, 'Hydrated Card 42');
});

test('CachedR2Meta /__r2range/v1 caches <=2 MiB immutable slices with full x-r2-size, clamps tails, and fails closed on negative controls', async () => {
  assert.equal(DEFAULT_TITLES_SHARD_TIMEOUT_MS, 800);
  assert.equal(MAX_R2_RANGE_CACHE_BYTES, 2 * 1024 * 1024);

  // isCacheableR2Range boundary + negative controls.
  assert.equal(isCacheableR2Range({ offset: 0, length: 1 }), true);
  assert.equal(isCacheableR2Range({ offset: 1024, length: MAX_R2_RANGE_CACHE_BYTES }), true);
  assert.equal(isCacheableR2Range({ offset: 0, length: MAX_R2_RANGE_CACHE_BYTES + 1 }), false);
  assert.equal(isCacheableR2Range({ offset: -1, length: 16 }), false);
  assert.equal(isCacheableR2Range({ offset: 0, length: 0 }), false);
  assert.equal(
    isCacheableR2Range({ offset: 0, length: 16, suffix: 8 } as unknown as {
      offset: number;
      length: number;
    }),
    false,
  );
  assert.equal(
    isCacheableR2Range({ suffix: 16 } as unknown as { offset: number; length: number }),
    false,
  );

  const payload = new Uint8Array(64);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i;
  let r2Reads = 0;
  let forceShortSlice = false;
  let forceWeak = false;
  let forceEncoded = false;

  const bucket: Bucket = {
    async get(key, options) {
      r2Reads += 1;
      if (key.endsWith('missing.bin')) return null;
      const off = options?.range?.offset ?? 0;
      const len = options?.range?.length ?? payload.length;
      const end = Math.min(payload.length, off + len);
      const rawSlice = forceShortSlice
        ? payload.slice(off, Math.max(off, end - 1))
        : payload.slice(off, end);
      return {
        size: payload.length,
        etag: forceWeak ? 'W/"weak"' : 'r2etag',
        httpEtag: forceWeak ? 'W/"weak"' : '"r2etag"',
        httpMetadata: forceEncoded ? { contentEncoding: 'gzip' } : {},
        arrayBuffer: async () =>
          rawSlice.buffer.slice(rawSlice.byteOffset, rawSlice.byteOffset + rawSlice.byteLength),
        json: async () => ({}),
      };
    },
  };

  const handler = createCachedR2MetaHandler();
  const key = `all-titles/${DIGEST_A}/sparse_hi.buckets.bin`;
  const env: Env = { ROW_SEARCH_BUCKET: bucket };

  // Happy path: exact slice, immutable cache-control, x-r2-size == full object size (64), content-length == slice (16).
  const okRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/10/16/${encodeURIComponent(key)}`),
    env,
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(okRes.headers.get('content-length'), '16');
  assert.equal(okRes.headers.get('x-r2-size'), '64');
  assert.equal(okRes.headers.get('etag'), '"r2etag"');
  assert.equal(okRes.headers.get('x-r2-etag'), 'r2etag');
  const okBytes = new Uint8Array(await okRes.arrayBuffer());
  assert.deepEqual([...okBytes], [...payload.slice(10, 26)]);

  // fetchCachedR2RangeObject preserves full size (64) on synthetic R2 object while delivering 16-byte slice.
  const synth = await fetchCachedR2RangeObject(
    { fetch: (req) => handler(req as Request, env) },
    key,
    10,
    16,
  );
  assert.ok(synth);
  assert.equal(synth.size, 64);
  assert.equal(synth.etag, 'r2etag');
  assert.deepEqual([...new Uint8Array(await synth.arrayBuffer())], [...payload.slice(10, 26)]);

  // Tail-clamped range (offset=56, length=32 on 64-byte object -> returns 8 bytes, immutable).
  const tailRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/56/32/${encodeURIComponent(key)}`),
    env,
  );
  assert.equal(tailRes.status, 200);
  assert.equal(tailRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(tailRes.headers.get('content-length'), '8');
  assert.equal(tailRes.headers.get('x-r2-size'), '64');
  assert.deepEqual([...new Uint8Array(await tailRes.arrayBuffer())], [...payload.slice(56, 64)]);

  // Out-of-bounds range (offset >= size) returns 416 no-store.
  const oobRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/64/8/${encodeURIComponent(key)}`),
    env,
  );
  assert.equal(oobRes.status, 416);
  assert.equal(oobRes.headers.get('cache-control'), 'no-store');

  // Truncated R2 slice fails closed with 503 no-store (never caches corrupt bytes).
  forceShortSlice = true;
  const shortRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent(key)}`),
    env,
  );
  assert.equal(shortRes.status, 503);
  assert.equal(shortRes.headers.get('cache-control'), 'no-store');
  forceShortSlice = false;

  // Weak ETag & contentEncoding never enter cache (no-store).
  forceWeak = true;
  const weakRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent(key)}`),
    env,
  );
  assert.equal(weakRes.status, 200);
  assert.equal(weakRes.headers.get('cache-control'), 'no-store');
  forceWeak = false;

  forceEncoded = true;
  const encRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent(key)}`),
    env,
  );
  assert.equal(encRes.status, 200);
  assert.equal(encRes.headers.get('cache-control'), 'no-store');
  forceEncoded = false;

  // Missing object returns null via fetchCachedR2RangeObject and 404 no-store directly.
  const missingObj = await fetchCachedR2RangeObject(
    { fetch: (req) => handler(req as Request, env) },
    `all-titles/${DIGEST_A}/missing.bin`,
    0,
    16,
  );
  assert.equal(missingObj, null);

  // Planted negative controls BEFORE R2 access: 403 audience, 400 malformed/leading-zero/over-limit/Range-header/current.json.
  const readsBeforeNeg = r2Reads;
  const res403 = await handler(
    new Request(`https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent(key)}`),
    { ROW_SEARCH_BUCKET: bucket, AUDIENCE_SCOPE: 'enclave_private' },
  );
  assert.equal(res403.status, 403);
  assert.deepEqual(await res403.json(), { problem: 'unsupported', code: 'disclosure_refused' });

  for (const badUrl of [
    `https://row-search.internal/__r2range/v1/00/16/${encodeURIComponent(key)}`,
    `https://row-search.internal/__r2range/v1/0/0/${encodeURIComponent(key)}`,
    `https://row-search.internal/__r2range/v1/0/${MAX_R2_RANGE_CACHE_BYTES + 1}/${encodeURIComponent(key)}`,
    `https://row-search.internal/__r2range/v1/-1/16/${encodeURIComponent(key)}`,
    `https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent(key)}?q=1`,
    `https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent('all-titles/current.json')}`,
    `https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent('all-titles/../secret')}`,
  ]) {
    const badRes = await handler(new Request(badUrl), env);
    assert.equal(badRes.status, 400, badUrl);
    assert.equal(badRes.headers.get('cache-control'), 'no-store', badUrl);
  }
  const rangeHdrRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/0/16/${encodeURIComponent(key)}`, {
      headers: { range: 'bytes=0-15' },
    }),
    env,
  );
  assert.equal(rangeHdrRes.status, 400);
  assert.equal(rangeHdrRes.headers.get('cache-control'), 'no-store');
  assert.equal(r2Reads, readsBeforeNeg, 'negative controls must never touch ROW_SEARCH_BUCKET');

  // P2-1: fetchCachedR2RangeObject propagates 403 disclosure_refused, throws on 416/503, and omits size when x-r2-size is absent.
  await assert.rejects(
    () =>
      fetchCachedR2RangeObject(
        {
          fetch: (req) =>
            handler(req as Request, { ROW_SEARCH_BUCKET: bucket, AUDIENCE_SCOPE: 'enclave_private' }),
        },
        key,
        0,
        16,
      ),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      (err as { status?: number; code?: string }).status === 403 &&
      (err as { code?: string }).code === 'disclosure_refused',
  );
  await assert.rejects(
    () => fetchCachedR2RangeObject({ fetch: (req) => handler(req as Request, env) }, key, 64, 8),
    /HTTP 416/,
  );
  forceShortSlice = true;
  await assert.rejects(
    () => fetchCachedR2RangeObject({ fetch: (req) => handler(req as Request, env) }, key, 0, 16),
    /HTTP 503/,
  );
  forceShortSlice = false;

  const noSizeBucket: Bucket = {
    async get() {
      const slice = payload.slice(0, 12);
      return {
        etag: 'nosz',
        httpEtag: '"nosz"',
        httpMetadata: {},
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        json: async () => ({}),
      };
    },
  };
  const noSizeRes = await handler(
    new Request(`https://row-search.internal/__r2range/v1/0/12/${encodeURIComponent(key)}`),
    { ROW_SEARCH_BUCKET: noSizeBucket },
  );
  assert.equal(noSizeRes.status, 200);
  assert.equal(noSizeRes.headers.get('cache-control'), 'no-store');
  assert.equal(noSizeRes.headers.get('x-r2-size'), null);
  const noSizeSynth = await fetchCachedR2RangeObject(
    { fetch: (req) => handler(req as Request, { ROW_SEARCH_BUCKET: noSizeBucket }) },
    key,
    0,
    12,
  );
  assert.ok(noSizeSynth);
  assert.equal(noSizeSynth.size, undefined);
  assert.equal((await noSizeSynth.arrayBuffer()).byteLength, 12);

  // P2-2: >= 64 KiB slice (BYOB threshold) + no-store streaming body cancel passthrough.
  const bigChunk = new Uint8Array(72 * 1024);
  for (let i = 0; i < bigChunk.length; i += 1) bigChunk[i] = i & 0xff;
  let streamCancelled = false;
  const streamBucket: Bucket = {
    async get(k, options) {
      if (k.endsWith('weak-stream.bin')) {
        return {
          size: 1024,
          etag: 'W/"weak"',
          httpEtag: 'W/"weak"',
          httpMetadata: {},
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(16));
            },
            cancel() {
              streamCancelled = true;
            },
          }),
          json: async () => ({}),
        };
      }
      const off = options?.range?.offset ?? 0;
      const len = options?.range?.length ?? bigChunk.length;
      const slice = bigChunk.slice(off, Math.min(bigChunk.length, off + len));
      return {
        size: bigChunk.length,
        etag: 'big72k',
        httpEtag: '"big72k"',
        httpMetadata: {},
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        json: async () => ({}),
      };
    },
  };
  const big72k = await fetchCachedR2RangeObject(
    { fetch: (req) => handler(req as Request, { ROW_SEARCH_BUCKET: streamBucket }) },
    `all-titles/${DIGEST_A}/big72k.bin`,
    4096,
    65536,
  );
  assert.ok(big72k);
  assert.equal(big72k.size, bigChunk.length);
  assert.equal((await big72k.arrayBuffer()).byteLength, 65536);

  const weakStreamObj = await fetchCachedR2RangeObject(
    { fetch: (req) => handler(req as Request, { ROW_SEARCH_BUCKET: streamBucket }) },
    `all-titles/${DIGEST_A}/weak-stream.bin`,
    0,
    16,
  );
  assert.ok(weakStreamObj?.body);
  await weakStreamObj.body.cancel();
  assert.equal(streamCancelled, true);

  // L1 bounded IsolateRangeLru: zero-I/O repeat hits, buffer clone isolation, LRU eviction, and no-store/oversize bypass.
  assert.equal(MAX_ISOLATE_RANGE_LRU_BYTES, 24 * 1024 * 1024);
  assert.equal(MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES, 256 * 1024);
  const smallLru = createIsolateRangeLru(32, 20);
  smallLru.set('a', { bytes: new Uint8Array(16).fill(1).buffer, size: 100, etag: 'e', httpEtag: '"e"' });
  smallLru.set('b', { bytes: new Uint8Array(16).fill(2).buffer, size: 100, etag: 'e', httpEtag: '"e"' });
  assert.equal(smallLru.totalBytes, 32);
  assert.equal(smallLru.count, 2);
  // Touch 'a' so 'b' becomes LRU, then insert 'c' -> 'b' evicted, 'a' + 'c' retained.
  assert.ok(smallLru.get('a'));
  smallLru.set('c', { bytes: new Uint8Array(16).fill(3).buffer, size: 100, etag: 'e', httpEtag: '"e"' });
  assert.equal(smallLru.get('b'), undefined);
  assert.ok(smallLru.get('a'));
  assert.ok(smallLru.get('c'));
  assert.equal(smallLru.totalBytes, 32);
  // Entry exceeding maxEntryBytes (21 > 20) is ignored cleanly.
  smallLru.set('oversize', { bytes: new Uint8Array(21).buffer, size: 100, etag: 'e', httpEtag: '"e"' });
  assert.equal(smallLru.get('oversize'), undefined);

  // End-to-end L1 + L2 integration: second fetch makes ZERO CachedR2Meta fetches and isolates mutated buffers.
  const liveLru = createIsolateRangeLru();
  let l2Calls = 0;
  const countedBinding = {
    fetch: (req: Request | string) => {
      l2Calls += 1;
      return handler(req as Request, env);
    },
  };
  const firstHit = await fetchCachedR2RangeObject(countedBinding, key, 10, 16, liveLru);
  assert.ok(firstHit);
  assert.equal(l2Calls, 1);
  assert.equal(liveLru.count, 1);
  const mutatedBuf = new Uint8Array(await firstHit.arrayBuffer());
  assert.deepEqual([...mutatedBuf], [...payload.slice(10, 26)]);
  mutatedBuf.fill(255); // Mutate caller's copy!

  const secondHit = await fetchCachedR2RangeObject(countedBinding, key, 10, 16, liveLru);
  assert.ok(secondHit);
  assert.equal(l2Calls, 1, 'L1 hit must not call L2 CachedR2Meta');
  assert.equal(secondHit.size, 64);
  assert.deepEqual([...new Uint8Array(await secondHit.arrayBuffer())], [...payload.slice(10, 26)]);

  // Weak ETag (no-store) must never enter L1 LRU.
  forceWeak = true;
  await fetchCachedR2RangeObject(countedBinding, key, 0, 16, liveLru);
  forceWeak = false;
  assert.equal(liveLru.count, 1, 'no-store response must never populate L1 LRU');

  // Overwrite accounting, WeakMap bucket isolation, isPublicEnvAndRequest, BYOB stream read, and >256 KiB L1 bypass.
  smallLru.set('a', { bytes: new Uint8Array(8).fill(9).buffer, size: 100, etag: 'e', httpEtag: '"e"' });
  assert.equal(smallLru.totalBytes, 24);
  assert.notEqual(getIsolateRangeLru({}), getIsolateRangeLru({}));
  assert.equal(isPublicEnvAndRequest(new Request('https://row-search.internal/sea/search'), {}), true);
  assert.equal(
    isPublicEnvAndRequest(new Request('https://row-search.internal/sea/search'), {
      AUDIENCE_SCOPE: 'enclave_private',
    }),
    false,
  );
  assert.equal(
    isPublicEnvAndRequest(
      new Request('https://row-search.internal/sea/search?audienceScope=enclave_private'),
      {},
    ),
    false,
  );
  const byobHit = await fetchCachedR2RangeObject(countedBinding, key, 10, 16, liveLru);
  assert.ok(byobHit?.body);
  const byobReader = byobHit.body.getReader({ mode: 'byob' });
  const dst = new Uint8Array(16);
  const firstRead = await byobReader.read(dst);
  assert.equal(firstRead.done, false);
  assert.deepEqual([...firstRead.value!], [...payload.slice(10, 26)]);
  assert.equal((await byobReader.read(new Uint8Array(1))).done, true);
  byobReader.releaseLock();
  // > 256 KiB range bypasses L1 while hitting L2.
  const l2BeforeBig = l2Calls;
  await fetchCachedR2RangeObject(
    countedBinding,
    key,
    0,
    MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES + 1,
    liveLru,
  );
  assert.equal(l2Calls, l2BeforeBig + 1);
  assert.equal(liveLru.count, 1);

  // Content-addressed key gate + direct R2 L1 fallback when CachedR2Meta is absent.
  assert.equal(isContentAddressedR2Key(`all-titles/${DIGEST_A}/sparse_hi.buckets.bin`), true);
  assert.equal(isContentAddressedR2Key('all-titles/current.json'), false);
  assert.equal(isContentAddressedR2Key('all-titles/v1/unhashed.bin'), false);
  const directLru = createIsolateRangeLru();
  const readsBeforeDirect = r2Reads;
  const directCounters = { l1Hits: 0, l2Calls: 0 };
  const d1 = await fetchDirectR2RangeWithL1(bucket, key, 10, 16, directLru, directCounters);
  const d2 = await fetchDirectR2RangeWithL1(bucket, key, 10, 16, directLru, directCounters);
  assert.ok(d1 && d2);
  assert.equal(r2Reads, readsBeforeDirect + 1, 'second direct range fetch must hit L1 LRU');
  assert.equal(directCounters.l1Hits, 1);
  assert.equal(directCounters.l2Calls, 1);
  assert.equal(d2.size, 64);
  assert.deepEqual([...new Uint8Array(await d2.arrayBuffer!())], [...payload.slice(10, 26)]);

  // Negative controls on fetchDirectR2RangeWithL1: negative offset, null, oob, 0-byte truncated slice (BYOB EOF must not hang!), weak/encoded, >256 KiB.
  const negLru = createIsolateRangeLru();
  await fetchDirectR2RangeWithL1(bucket, key, -1, 16, negLru);
  assert.equal(negLru.count, 0, 'negative offset must not cache');
  assert.equal(
    await fetchDirectR2RangeWithL1(bucket, `all-titles/${DIGEST_A}/missing.bin`, 0, 16, negLru),
    null,
  );
  await fetchDirectR2RangeWithL1(bucket, key, 64, 8, negLru);
  assert.equal(negLru.count, 0, 'offset >= size must not cache');
  const zeroSliceBucket: Bucket = {
    async get() {
      return {
        size: 64,
        etag: 'z0',
        httpEtag: '"z0"',
        httpMetadata: {},
        arrayBuffer: async () => new ArrayBuffer(0),
        json: async () => ({}),
      };
    },
  };
  const zeroObj = await fetchDirectR2RangeWithL1(zeroSliceBucket, key, 0, 16, negLru);
  assert.equal(negLru.count, 0, '0-byte mismatched slice must not populate L1');
  assert.ok(zeroObj?.body);
  const zeroByob = zeroObj.body.getReader({ mode: 'byob' });
  const zeroRead = await zeroByob.read(new Uint8Array(16));
  assert.equal(zeroRead.done, true);
  assert.equal(zeroRead.value?.byteLength, 0);
  zeroByob.releaseLock();

  forceWeak = true;
  await fetchDirectR2RangeWithL1(bucket, key, 0, 16, negLru);
  forceWeak = false;
  forceEncoded = true;
  await fetchDirectR2RangeWithL1(bucket, key, 0, 16, negLru);
  forceEncoded = false;
  await fetchDirectR2RangeWithL1(bucket, key, 0, MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES + 1, negLru);
  assert.equal(negLru.count, 0, 'weak, encoded, and >256 KiB slices must never populate L1');

  // Entrypoint-scoped L1 persists across fresh per-request Bucket wrappers, emits x-row-search-r2-l1, and preserves budget accounting.
  let freshBucketRangeReads = 0;
  const makeFreshBucket = (): Bucket => ({
    async get(k, options) {
      if (k === 'sea/current.json') {
        return {
          json: async () => ({
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:sea',
            releaseDigest: DIGEST_A,
            capabilities: ['sparse'],
            planes: { search: [] },
          }),
        };
      }
      freshBucketRangeReads += 1;
      const off = options?.range?.offset ?? 0;
      const len = options?.range?.length ?? payload.length;
      const slice = payload.slice(off, Math.min(payload.length, off + len));
      return {
        size: payload.length,
        etag: 'ep1',
        httpEtag: '"ep1"',
        httpMetadata: {},
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        json: async () => ({}),
      };
    },
  });
  const epWorker = searchGraphWorker({
    capabilities: ['sparse'],
    searchV2: async (b, _m, req) => {
      const reads = Number(req.query) || 1;
      for (let i = 0; i < reads; i += 1) {
        const slice = await b.get(`sea/${DIGEST_A}/part.bin`, { range: { offset: 4, length: 16 } });
        assert.equal((await slice?.arrayBuffer?.())?.byteLength, 16);
      }
      return { schema_version: 'ddk-search-graph-v2', catalog: 'urn:sea', tables: [], rows: [], more: false, unread: false };
    },
  });
  const rEp1 = await epWorker.fetch(
    new Request('https://row-search.internal/sea/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '1' }),
    }),
    { ROW_SEARCH_BUCKET: makeFreshBucket(), MAX_SUBREQUESTS: '3', MAX_FANOUT_SUBREQUESTS: '3' },
    {},
  );
  assert.equal(rEp1.status, 200);
  assert.equal(rEp1.headers.get('x-row-search-r2-l1'), '0/1');
  const rEp2 = await epWorker.fetch(
    new Request('https://row-search.internal/sea/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '1' }),
    }),
    { ROW_SEARCH_BUCKET: makeFreshBucket(), MAX_SUBREQUESTS: '3', MAX_FANOUT_SUBREQUESTS: '3' },
    {},
  );
  assert.equal(rEp2.status, 200);
  assert.equal(rEp2.headers.get('x-row-search-r2-l1'), '1/1');
  assert.equal(freshBucketRangeReads, 1, 'second request with fresh Bucket wrapper must hit entrypoint L1');
  // Budget still increments on L1 HITs -> 3 L1 hits + 1 manifest read = 4 > MAX_SUBREQUESTS (3) -> 504!
  const rEpOver = await epWorker.fetch(
    new Request('https://row-search.internal/sea/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '3' }),
    }),
    { ROW_SEARCH_BUCKET: makeFreshBucket(), MAX_SUBREQUESTS: '3', MAX_FANOUT_SUBREQUESTS: '3' },
    {},
  );
  assert.equal(rEpOver.status, 504);
});

test('codecId=4 (everett_pca) validates muVector & meta.bands, computes exact qConst, and fails closed', async () => {
  const dim = 256;
  const muVector = new Array<number>(dim).fill(0);
  muVector[0] = 0.6;
  muVector[1] = -0.3;
  muVector[7] = 0.25;
  const basisBytes = new Uint8Array(dim * dim * 2); // FP16 zeros (finite)
  const payload = new Uint8Array(basisBytes.byteLength + 1 * (96 + 6));
  const raw = buildShard({
    codecId: TITLES_SHARD_CODEC_EVERETT_GENERAL,
    shardId: 0,
    numShards: 16,
    dim,
    docIds: [77],
    meta: {
      audienceScope: 'public',
      bands: [
        { width: 128, bits: 4 },
        { width: 128, bits: 2 },
      ],
      fwhtSeed: 2026,
      muVector,
      pcaBasisOffset: 0,
      pcaBasisF16Bytes: basisBytes.byteLength,
      pcaBasisSha256: DIGEST_A,
    },
    payloadOverride: payload,
  });

  const parsed = parseTitlesShardBinary(raw);
  assert.equal(parsed.codecId, TITLES_SHARD_CODEC_EVERETT_GENERAL);
  assert.equal(parsed.codec, 'everett_pca');
  assert.equal(parsed.meta.muVector?.length, dim);

  const qRaw = new Array<number>(dim).fill(0);
  qRaw[0] = 3;
  qRaw[1] = 4; // unit norm -> [0.6, 0.8, 0...]
  const qUnit = normalizeQueryVectorF32(qRaw, dim)!;
  let dotQMu = 0;
  let muNormSq = 0;
  for (let r = 0; r < dim; r += 1) {
    const mr = Math.fround(muVector[r]!);
    dotQMu += qUnit[r]! * mr;
    muNormSq += mr * mr;
  }
  const expectedQConst = Math.fround(Math.fround(dotQMu) + Math.fround(0.5 - 0.5 * muNormSq));

  const seenQConsts: Array<number | undefined> = [];
  const worker = createTitlesShardWorker({
    shardBytes: raw,
    scorer: (_shard, _q, _k, opts) => {
      seenQConsts.push(opts?.qConst);
      return [{ docId: 77, score: 0.42 }];
    },
  });

  const rawRes = await worker.fetch(scorePost({ queryVector: qRaw, querySpace: 'raw', topK: 1 }), {});
  assert.equal(rawRes.status, 200);
  assert.equal(seenQConsts[0], expectedQConst);

  // Explicit qConst override on rotated query succeeds; omitting qConst fails closed with 400 missing_q_const.
  const rotOk = await worker.fetch(
    scorePost({
      queryVector: qRaw,
      querySpace: 'rotated',
      pcaBasisSha256: DIGEST_A,
      qConst: 0.125,
    }),
    {},
  );
  assert.equal(rotOk.status, 200);
  assert.equal(seenQConsts[1], 0.125);

  const rotMissingQConst = await worker.fetch(
    scorePost({ queryVector: qRaw, querySpace: 'rotated', pcaBasisSha256: DIGEST_A }),
    {},
  );
  assert.equal(rotMissingQConst.status, 400);
  assert.deepEqual(await rotMissingQConst.json(), {
    problem: 'question',
    code: 'missing_q_const',
  });

  // 403 disclosure_refused still fires strictly before missing_q_const / 400.
  const rot403 = await worker.fetch(
    scorePost(
      { queryVector: qRaw, querySpace: 'rotated', pcaBasisSha256: DIGEST_A },
      { 'x-audience-scope': 'enclave_private' },
    ),
    {},
  );
  assert.equal(rot403.status, 403);

  // Negative controls at parse time: codecId=4 without meta.bands; bad muVector shapes/values.
  assert.throws(
    () =>
      parseTitlesShardBinary(
        buildShard({
          codecId: TITLES_SHARD_CODEC_EVERETT_GENERAL,
          dim,
          docIds: [1],
          meta: { audienceScope: 'public', muVector },
          payloadOverride: new Uint8Array(0),
        }),
      ),
    /requires explicit meta\.bands/,
  );

  for (const badMu of [
    'not-an-array',
    null,
    new Array<number>(dim - 1).fill(0),
    [null, ...new Array<number>(dim - 1).fill(0)],
    ['0.5', ...new Array<number>(dim - 1).fill(0)],
    [true, ...new Array<number>(dim - 1).fill(0)],
    [1e40, ...new Array<number>(dim - 1).fill(0)],
  ]) {
    assert.throws(
      () =>
        parseTitlesShardBinary(
          buildShard({
            codecId: TITLES_SHARD_CODEC_EVERETT_GENERAL,
            dim,
            docIds: [1],
            meta: {
              audienceScope: 'public',
              bands: [
                { width: 128, bits: 4 },
                { width: 128, bits: 2 },
              ],
              muVector: badMu,
            },
            payloadOverride: new Uint8Array(96 + 6),
          }),
        ),
      /muVector/,
    );
  }

  // deploy-titles-shards accepts codec='everett_pca'.
  const dir = mkdtempSync(join(tmpdir(), 'ddk-deploy-ev42-'));
  try {
    const sha = createHash('sha256').update(raw).digest('hex');
    writeFileSync(join(dir, 'shard_00.bin'), raw);
    const manifestPath = join(dir, 'shards_manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 'fast-search/titles-shards-manifest',
        version: 1,
        codec: 'everett_pca',
        codecId: 4,
        numShards: 16,
        totalRows: 1,
        dim,
        releaseDigest: DIGEST_A,
        audienceScope: 'public',
        shards: [{ shardId: 0, file: 'shard_00.bin', sha256: sha }],
      }),
    );
    const loaded = loadAndValidateManifest(manifestPath, dir);
    assert.equal(loaded.codecTag, 'everett_pca');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('everett-42 Python packer scores end-to-end through createTitlesShardWorker with exact cosine accuracy', async (t) => {
  const pyBin = process.env.W2D_PYTHON ?? 'python3';
  try {
    execFileSync(pyBin, ['-c', 'import numpy'], { stdio: 'ignore' });
  } catch {
    t.skip('NumPy unavailable in W2D_PYTHON / python3');
    return;
  }

  const NTQ_2B = [-1.51041761, -0.45278003, 0.45278003, 1.51041761];
  const NTQ_4B = [
    -2.73259, -2.069018, -1.618047, -1.256231, -0.942341, -0.656759, -0.388048, -0.128395,
    0.128395, 0.388048, 0.656759, 0.942341, 1.256231, 1.618047, 2.069018, 2.73259,
  ];
  const f16ToF32 = (bits: number): number => {
    const sign = (bits & 0x8000) !== 0 ? -1 : 1;
    const exp = (bits >>> 10) & 0x1f;
    const frac = bits & 0x03ff;
    if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024);
    if (exp === 0x1f) return frac === 0 ? sign * Infinity : Number.NaN;
    return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
  };
  const jsEverett42Scorer = (
    shard: ReturnType<typeof parseTitlesShardBinary>,
    qRot: Float32Array,
    topK: number,
    options?: { qConst?: number },
  ) => {
    const qConst = options?.qConst ?? 0;
    const pcaBytes = shard.meta.pcaBasisF16Bytes ?? 0;
    const codesEnd = pcaBytes + shard.numRows * 96;
    const codes = shard.payload.subarray(pcaBytes, codesEnd);
    const metaBytes = shard.payload.subarray(codesEnd);
    const metaView = new DataView(metaBytes.buffer, metaBytes.byteOffset, metaBytes.byteLength);
    const hits: Array<{ docId: number; score: number }> = [];
    for (let row = 0; row < shard.numRows; row += 1) {
      const mOff = row * 6;
      const s0 = Math.fround(f16ToF32(metaView.getUint16(mOff, true)));
      const s1 = Math.fround(f16ToF32(metaView.getUint16(mOff + 2, true)));
      const bi = Math.fround(f16ToF32(metaView.getUint16(mOff + 4, true)));
      if (bi > 8.0) {
        hits.push({ docId: shard.docIds[row]!, score: 0 });
        continue;
      }
      const cOff = row * 96;
      let d0 = 0;
      for (let i = 0; i < 64; i += 1) {
        const byte = codes[cOff + i]!;
        d0 += qRot[i * 2]! * NTQ_4B[byte & 0x0f]! + qRot[i * 2 + 1]! * NTQ_4B[byte >>> 4]!;
      }
      let d1 = 0;
      for (let i = 0; i < 32; i += 1) {
        const byte = codes[cOff + 64 + i]!;
        const base = 128 + i * 4;
        d1 +=
          qRot[base]! * NTQ_2B[byte & 3]! +
          qRot[base + 1]! * NTQ_2B[(byte >>> 2) & 3]! +
          qRot[base + 2]! * NTQ_2B[(byte >>> 4) & 3]! +
          qRot[base + 3]! * NTQ_2B[(byte >>> 6) & 3]!;
      }
      hits.push({ docId: shard.docIds[row]!, score: Math.fround(qConst + bi + s0 * d0 + s1 * d1) });
    }
    return hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.docId - b.docId)).slice(0, topK);
  };

  const tmp = mkdtempSync(join(tmpdir(), 'ddk-ev42-e2e-'));
  try {
    const pyScript = `
import json, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'scripts'))})
import pack_titles_16shards as P

out = Path(${JSON.stringify(tmp)})
rng = np.random.default_rng(1234)
n, d = 240, 256
anchor = np.zeros((d,), dtype=np.float32)
anchor[:16] = 0.25
scales = np.exp(-np.linspace(0.0, 2.5, d)).astype(np.float32)
scales /= np.linalg.norm(scales)
raw = 0.75 * anchor[None, :] + 0.72 * (rng.normal(size=(n, d)).astype(np.float32) * scales[None, :])
vecs = raw / np.linalg.norm(raw, axis=1, keepdims=True)
q_idxs = (12, 60, 120, 180, 220)
for qi in q_idxs:
    for off, alpha in ((1, 0.94), (2, 0.90), (3, 0.85), (4, 0.80)):
        noise = rng.normal(size=(d,)).astype(np.float32)
        noise -= float(np.dot(noise, vecs[qi])) * vecs[qi]
        noise /= np.linalg.norm(noise)
        nb = alpha * vecs[qi] + np.sqrt(1.0 - alpha * alpha) * noise
        vecs[qi + off] = nb / np.linalg.norm(nb)
vecs[3] = 0.0
np.save(out / "vecs.npy", vecs)
P.main(["--mode", "everett-42", "--vectors", str(out / "vecs.npy"), "--out-dir", str(out / "sh"), "--num-shards", "1"])
queries = []
for qi in q_idxs:
    sims = vecs @ vecs[qi]
    queries.append({"q": vecs[qi].tolist(), "sims": sims.tolist(), "top10": np.argsort(-sims)[:10].tolist()})
(out / "queries.json").write_text(json.dumps(queries))
`;
    execFileSync(pyBin, ['-c', pyScript], { stdio: 'inherit' });
    const shardBytes = readFileSync(join(tmp, 'sh', 'shard_00.bin'));
    const queries = JSON.parse(readFileSync(join(tmp, 'queries.json'), 'utf8')) as Array<{
      q: number[];
      sims: number[];
      top10: number[];
    }>;
    const worker = createTitlesShardWorker({ shardBytes, scorer: jsEverett42Scorer });
    let absErrSum = 0;
    let absErrCount = 0;
    let recall10Sum = 0;
    for (const item of queries) {
      const res = await worker.fetch(scorePost({ queryVector: item.q, querySpace: 'raw', topK: 256 }), {});
      assert.equal(res.status, 200);
      const body = (await res.json()) as { codec: string; hits: Array<{ docId: number; score: number }> };
      assert.equal(body.codec, 'everett_pca');
      const byId = new Map(body.hits.map((h) => [h.docId, h.score]));
      assert.equal(byId.get(3), 0); // zero-norm sentinel
      for (const hit of body.hits) {
        if (hit.docId === 3) continue;
        absErrSum += Math.abs(hit.score - item.sims[hit.docId]!);
        absErrCount += 1;
      }
      const gotTop10 = body.hits.slice(0, 10).map((h) => h.docId);
      assert.equal(gotTop10[0], item.top10[0]);
      recall10Sum += gotTop10.filter((id) => item.top10.includes(id)).length / 10;
    }
    assert.ok(absErrSum / absErrCount < 0.03, `MAE ${absErrSum / absErrCount} >= 0.03`);
    assert.ok(recall10Sum / queries.length >= 0.9, `R@10 ${recall10Sum / queries.length} < 0.90`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
