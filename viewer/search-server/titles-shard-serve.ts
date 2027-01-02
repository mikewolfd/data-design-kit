/**
 * Pure, engine-import-free DI handler for dedicated `ddk-titles-shard-<N>` Workers.
 * Validates the 96-byte `FSTSHD01` shard binary (IEEE CRC-32 + public scope + codec
 * payload sizing) and serves `/health` and `/v1/titles-shard/score` fail-closed.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */
import {
  hasRefusedVisibilityRankFilter,
  hasRefusedVisibilityRankQueryParam,
  isNonPublicAudience,
  isNonPublicRequestScope,
} from '../src/lib/search-params';
import { isValidQueryVector } from './speculative-wave0';

export const TITLES_SHARD_MAGIC = 'FSTSHD01';
export const TITLES_SHARD_HEADER_BYTES = 96;
export const TITLES_SHARD_VERSION = 1;
export const TITLES_SHARD_CODEC_OSQ2B = 1;
export const TITLES_SHARD_CODEC_EVERETT_4221 = 2;
export const TITLES_SHARD_CODEC_EVERETT_4321 = 3;

export const TITLES_SHARD_HEALTH_PATH = '/health';
export const TITLES_SHARD_SCORE_PATH = '/v1/titles-shard/score';
export const TITLES_SHARD_RESPONSE_SCHEMA = 'fast-search/titles-shard-response';
export const TITLES_SHARD_PROTOCOL_VERSION = 1;

export const MAX_TITLES_SHARD_REQUEST_BYTES = 16 * 1024;
export const DEFAULT_TITLES_SHARD_TOP_K = 64;
export const MAX_TITLES_SHARD_TOP_K = 256;
export const MAX_TITLES_SHARD_COUNT = 32;
export const MAX_TITLES_SHARD_DOC_ID = 0x7fffffff;

const RELEASE_DIGEST_RE = /^[a-f0-9]{64}$/;
const HEADER_CRC_OFFSET = 76;
const HEADER_RESERVED_OFFSET = 80;
const DIGEST_OFFSET = 32;
const DIGEST_BYTES = 32;
const EVERETT_BAND_ALIGN = 64;
const EVERETT_MAX_BANDS = 16;

export type TitlesShardCodecId =
  | typeof TITLES_SHARD_CODEC_OSQ2B
  | typeof TITLES_SHARD_CODEC_EVERETT_4221
  | typeof TITLES_SHARD_CODEC_EVERETT_4321;

export type TitlesShardCodecName = 'osq_2b_fastscan' | 'everett_pca_4221' | 'everett_pca_4321';

export type EverettBandSpec = {
  width: number;
  bits: number;
};

export type TitlesShardMeta = {
  audienceScope: 'public';
  bands?: EverettBandSpec[];
  scale?: number;
  mu?: number;
  qConst?: number;
  fwhtSeed?: number;
  cluster_count?: number;
  [key: string]: unknown;
};

export type ParsedTitlesShard = {
  magic: typeof TITLES_SHARD_MAGIC;
  version: typeof TITLES_SHARD_VERSION;
  codecId: TitlesShardCodecId;
  codec: TitlesShardCodecName;
  shardId: number;
  numShards: number;
  numRows: number;
  dim: number;
  releaseDigestHex: string;
  meta: TitlesShardMeta;
  /** Global document IDs; zero-copy `Uint32Array` view when 4-byte aligned. */
  docIds: Uint32Array;
  /** Zero-copy view of codec payload bytes following `docIds`. */
  payload: Uint8Array;
  byteLength: number;
};

export type TitlesShardHit = {
  docId: number;
  score: number;
};

export type TitlesShardScoreOptions = {
  qConst?: number;
};

export type TitlesShardScorer = (
  shard: ParsedTitlesShard,
  queryVector: Float32Array,
  topK: number,
  options?: TitlesShardScoreOptions,
) => Promise<readonly TitlesShardHit[]> | readonly TitlesShardHit[];

export type TitlesShardEnv = {
  AUDIENCE_SCOPE?: string;
  TITLES_SHARD_ID?: string;
  TITLES_SHARD_COUNT?: string;
  TITLES_SHARD_CODEC?: string;
  TITLES_RELEASE_TAG?: string;
};

export type TitlesShardWorkerDeps = {
  shardBytes: Uint8Array | ArrayBuffer | (() => Uint8Array | ArrayBuffer);
  scorer?: TitlesShardScorer;
  now?: () => number;
  maxRequestBytes?: number;
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes standard IEEE 802.3 CRC-32 across one or more byte slices (matches Python `zlib.crc32`). */
export function crc32Ieee(parts: readonly Uint8Array[]): number {
  let crc = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.byteLength; i += 1) {
      crc = CRC32_TABLE[(crc ^ part[i]!) & 0xff]! ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function codecNameFromId(codecId: number): TitlesShardCodecName {
  if (codecId === TITLES_SHARD_CODEC_OSQ2B) return 'osq_2b_fastscan';
  if (codecId === TITLES_SHARD_CODEC_EVERETT_4221) return 'everett_pca_4221';
  if (codecId === TITLES_SHARD_CODEC_EVERETT_4321) return 'everett_pca_4321';
  throw new Error(`Unsupported FSTSHD01 codecId: ${codecId}`);
}

/** Resolves validated Everett band specs for `everett_pca_4221` / `everett_pca_4321`. */
export function resolveEverettBands(
  codecId: TitlesShardCodecId,
  dim: number,
  meta: TitlesShardMeta,
): EverettBandSpec[] {
  if (dim <= 0 || dim % EVERETT_BAND_ALIGN !== 0) {
    throw new Error(`Everett-PCA requires dim > 0 divisible by ${EVERETT_BAND_ALIGN}, got ${dim}`);
  }
  const defaultBits =
    codecId === TITLES_SHARD_CODEC_EVERETT_4221
      ? [4, 2, 2, 1]
      : codecId === TITLES_SHARD_CODEC_EVERETT_4321
        ? [4, 3, 2, 1]
        : null;
  if (!defaultBits) {
    throw new Error(`Codec ${codecId} does not use Everett bands.`);
  }
  let bands: EverettBandSpec[];
  if (meta.bands === undefined) {
    if (dim % 4 !== 0 || (dim / 4) % EVERETT_BAND_ALIGN !== 0) {
      throw new Error(`Default 4-band Everett schedule requires dim divisible by 256, got ${dim}`);
    }
    const width = dim / 4;
    bands = defaultBits.map((bits) => ({ width, bits }));
  } else {
    if (
      !Array.isArray(meta.bands) ||
      meta.bands.length === 0 ||
      meta.bands.length > EVERETT_MAX_BANDS
    ) {
      throw new Error(
        'FSTSHD01 meta.bands must be a non-empty array of <= 16 {width, bits} specs.',
      );
    }
    bands = meta.bands.map((entry, idx) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.width !== 'number' ||
        typeof entry.bits !== 'number' ||
        !Number.isInteger(entry.width) ||
        !Number.isInteger(entry.bits) ||
        entry.width <= 0 ||
        entry.width % EVERETT_BAND_ALIGN !== 0 ||
        entry.bits < 1 ||
        entry.bits > 6
      ) {
        throw new Error(`Invalid FSTSHD01 meta.bands[${idx}] specification.`);
      }
      return { width: entry.width, bits: entry.bits };
    });
  }
  const widthSum = bands.reduce((acc, b) => acc + b.width, 0);
  if (widthSum !== dim) {
    throw new Error(`FSTSHD01 Everett band width sum ${widthSum} != dim ${dim}`);
  }
  return bands;
}

/** Expected exact payload byte length for a validated `FSTSHD01` shard header. */
export function expectedShardPayloadBytes(
  codecId: TitlesShardCodecId,
  numRows: number,
  dim: number,
  meta: TitlesShardMeta,
): number {
  if (codecId === TITLES_SHARD_CODEC_OSQ2B) {
    const nBlocks = Math.ceil(numRows / 32);
    return nBlocks * (dim / 4) * 32 + numRows * 4;
  }
  const bands = resolveEverettBands(codecId, dim, meta);
  const codeBytesPerDoc = bands.reduce((acc, b) => acc + (b.width * b.bits) / 8, 0);
  const metaBytesPerDoc = (bands.length + 1) * 2;
  return numRows * (codeBytesPerDoc + metaBytesPerDoc);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asUint8Array(raw: Uint8Array | ArrayBuffer): Uint8Array {
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}

/**
 * Parses and fail-closed validates an `FSTSHD01` binary shard into zero-copy views.
 * Verifies magic, version, geometry, reserved bytes, IEEE CRC-32, codec payload size,
 * and `meta.audienceScope === 'public'`.
 */
export function parseTitlesShardBinary(rawInput: Uint8Array | ArrayBuffer): ParsedTitlesShard {
  const bytes = asUint8Array(rawInput);
  if (bytes.byteLength < TITLES_SHARD_HEADER_BYTES) {
    throw new Error(
      `Truncated FSTSHD01 shard (${bytes.byteLength} < ${TITLES_SHARD_HEADER_BYTES} bytes).`,
    );
  }
  const magic = new TextDecoder('ascii').decode(bytes.subarray(0, 8));
  if (magic !== TITLES_SHARD_MAGIC) {
    throw new Error(`Invalid FSTSHD01 magic: ${JSON.stringify(magic)}.`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);
  if (version !== TITLES_SHARD_VERSION) {
    throw new Error(`Unsupported FSTSHD01 version: ${version}.`);
  }

  const rawCodecId = view.getUint32(12, true);
  const codec = codecNameFromId(rawCodecId);
  const codecId = rawCodecId as TitlesShardCodecId;
  const shardId = view.getUint32(16, true);
  const numShards = view.getUint32(20, true);
  const numRows = view.getUint32(24, true);
  const dim = view.getUint32(28, true);
  const payloadBytes = view.getUint32(64, true);
  const docIdsBytes = view.getUint32(68, true);
  const metaJsonBytes = view.getUint32(72, true);
  const storedCrc = view.getUint32(HEADER_CRC_OFFSET, true);

  for (let i = HEADER_RESERVED_OFFSET; i < TITLES_SHARD_HEADER_BYTES; i += 1) {
    if (bytes[i] !== 0) {
      throw new Error(`Non-zero reserved header byte at offset ${i}.`);
    }
  }
  if (numShards < 1 || numShards > MAX_TITLES_SHARD_COUNT) {
    throw new Error(
      `Invalid FSTSHD01 numShards: ${numShards} (expected 1..${MAX_TITLES_SHARD_COUNT}).`,
    );
  }
  if (shardId >= numShards) {
    throw new Error(`Invalid FSTSHD01 shardId ${shardId} >= numShards ${numShards}.`);
  }
  if (dim === 0 || dim % 4 !== 0) {
    throw new Error(`Invalid FSTSHD01 dim: ${dim} (must be > 0 and divisible by 4).`);
  }
  const expectedDocIdsBytes = numRows * 4;
  if (!Number.isSafeInteger(expectedDocIdsBytes) || docIdsBytes !== expectedDocIdsBytes) {
    throw new Error(
      `Invalid FSTSHD01 docIdsBytes ${docIdsBytes} != expected ${expectedDocIdsBytes}.`,
    );
  }

  const metaStart = TITLES_SHARD_HEADER_BYTES;
  const docIdsStart = metaStart + metaJsonBytes;
  const payloadStart = docIdsStart + docIdsBytes;
  const expectedTotal = payloadStart + payloadBytes;
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal !== bytes.byteLength) {
    throw new Error(
      `FSTSHD01 length mismatch: header declares ${expectedTotal} bytes, got ${bytes.byteLength}.`,
    );
  }

  const computedCrc = crc32Ieee([
    bytes.subarray(0, HEADER_CRC_OFFSET),
    bytes.subarray(metaStart, bytes.byteLength),
  ]);
  if (computedCrc !== storedCrc) {
    throw new Error(
      `FSTSHD01 CRC-32 mismatch: stored 0x${storedCrc.toString(16)}, computed 0x${computedCrc.toString(16)}.`,
    );
  }

  let parsedMeta: unknown;
  try {
    const metaText = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(metaStart, docIdsStart),
    );
    parsedMeta = JSON.parse(metaText);
  } catch {
    throw new Error('FSTSHD01 metaJson is not valid UTF-8 JSON.');
  }
  if (!isPlainRecord(parsedMeta)) {
    throw new Error('FSTSHD01 metaJson must be a JSON object.');
  }
  if (parsedMeta.audienceScope !== 'public' || isNonPublicAudience(parsedMeta)) {
    throw new Error('FSTSHD01 shard refused: audienceScope must be strictly "public".');
  }

  const meta = parsedMeta as TitlesShardMeta;
  const expectedPayload = expectedShardPayloadBytes(codecId, numRows, dim, meta);
  if (payloadBytes !== expectedPayload) {
    throw new Error(
      `FSTSHD01 payloadBytes ${payloadBytes} != expected ${expectedPayload} for ${codec}.`,
    );
  }

  const releaseDigestHex = bytesToHex(bytes.subarray(DIGEST_OFFSET, DIGEST_OFFSET + DIGEST_BYTES));
  const absDocIdsOffset = bytes.byteOffset + docIdsStart;
  const docIds =
    absDocIdsOffset % 4 === 0
      ? new Uint32Array(bytes.buffer, absDocIdsOffset, numRows)
      : new Uint32Array(bytes.slice(docIdsStart, payloadStart).buffer);
  const payload = bytes.subarray(payloadStart, bytes.byteLength);

  return {
    magic: TITLES_SHARD_MAGIC,
    version: TITLES_SHARD_VERSION,
    codecId,
    codec,
    shardId,
    numShards,
    numRows,
    dim,
    releaseDigestHex,
    meta,
    docIds,
    payload,
    byteLength: bytes.byteLength,
  };
}

/** Deterministic `(score DESC, docId ASC)` deduped Top-K sanitizer. */
export function normalizeTitlesShardHits(
  rawHits: readonly TitlesShardHit[],
  topK: number,
): TitlesShardHit[] {
  const bestByDocId = new Map<number, number>();
  for (const hit of rawHits) {
    if (
      !hit ||
      typeof hit.docId !== 'number' ||
      !Number.isInteger(hit.docId) ||
      hit.docId < 0 ||
      hit.docId > 0xffffffff ||
      typeof hit.score !== 'number' ||
      !Number.isFinite(hit.score)
    ) {
      continue;
    }
    const prev = bestByDocId.get(hit.docId);
    if (prev === undefined || hit.score > prev) {
      bestByDocId.set(hit.docId, hit.score);
    }
  }
  const out: TitlesShardHit[] = [];
  for (const [docId, score] of bestByDocId.entries()) {
    out.push({ docId, score });
  }
  out.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.docId - b.docId));
  return out.length > topK ? out.slice(0, topK) : out;
}

const jsonNoStore = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

function isNonPublicEnv(env: TitlesShardEnv | undefined): boolean {
  if (!env || typeof env.AUDIENCE_SCOPE !== 'string') return false;
  const trimmed = env.AUDIENCE_SCOPE.trim();
  return trimmed !== '' && trimmed !== 'public';
}

async function readBoundedUtf8(request: Request, maxBytes: number): Promise<string | undefined> {
  if (!request.body) return '';
  const contentLength = request.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    await request.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(joined);
}

export type Osq2bFastScanScorerLike = {
  isBadQuery(): boolean;
  scoreBlocksWithIds(blkPacked: Uint8Array, scaleBiasF16Le: Uint8Array, docIds: Int32Array): void;
  finishInto(outIds: Int32Array, outScores: Float32Array): number;
  free(): void;
};

export type TitlesShardWasmModule = {
  Osq2bFastScanScorer: new (
    dim: number,
    qRot: Float32Array,
    qConst: number,
    aSafe: number,
    coneActive: boolean,
    topK: number,
    polishExtra: number,
    dedup: boolean,
  ) => Osq2bFastScanScorerLike;
  scoreEverettPcaRows: (
    qRot: Float32Array,
    qConst: number,
    codes: Uint8Array,
    metaF16Le: Uint8Array,
    numDocs: number,
    dim: number,
    bandDims: Uint32Array,
    bandBits: Uint8Array,
    outScores: Float32Array,
  ) => void;
  initSync?: (module: { module: BufferSource | WebAssembly.Module }) => unknown;
};

function selectTopKHits(docIds: Uint32Array, scores: Float32Array, topK: number): TitlesShardHit[] {
  const k = Math.min(topK, docIds.length);
  if (k <= 0) return [];
  // Bounded min-heap ordered by worst `(score DESC, docId ASC)` at index 0.
  const heap: TitlesShardHit[] = [];
  const isBetter = (a: TitlesShardHit, b: TitlesShardHit) =>
    a.score !== b.score ? a.score > b.score : a.docId < b.docId;
  const swap = (i: number, j: number) => {
    const tmp = heap[i]!;
    heap[i] = heap[j]!;
    heap[j] = tmp;
  };
  const siftUp = (idx: number) => {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!isBetter(heap[parent]!, heap[i]!)) break;
      swap(parent, i);
      i = parent;
    }
  };
  const siftDown = (idx: number) => {
    let i = idx;
    const len = heap.length;
    for (;;) {
      const left = (i << 1) + 1;
      if (left >= len) break;
      const right = left + 1;
      let worst = left;
      if (right < len && isBetter(heap[left]!, heap[right]!)) worst = right;
      if (!isBetter(heap[i]!, heap[worst]!)) break;
      swap(i, worst);
      i = worst;
    }
  };

  for (let idx = 0; idx < docIds.length; idx += 1) {
    const score = scores[idx]!;
    if (!Number.isFinite(score)) continue;
    const cand: TitlesShardHit = { docId: docIds[idx]!, score };
    if (heap.length < k) {
      heap.push(cand);
      siftUp(heap.length - 1);
    } else if (isBetter(cand, heap[0]!)) {
      heap[0] = cand;
      siftDown(0);
    }
  }
  heap.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.docId - b.docId));
  return heap;
}

/** Builds a DI-pure `TitlesShardScorer` backed by real `vpack_wasm` exports. */
export function createWasmTitlesShardScorer(wasm: TitlesShardWasmModule): TitlesShardScorer {
  return (
    shard: ParsedTitlesShard,
    queryVector: Float32Array,
    topK: number,
    options?: TitlesShardScoreOptions,
  ): TitlesShardHit[] => {
    if (shard.numRows === 0) return [];
    const qConst =
      options?.qConst ??
      (typeof shard.meta.qConst === 'number' && Number.isFinite(shard.meta.qConst)
        ? shard.meta.qConst
        : 0.5);

    if (shard.codecId === TITLES_SHARD_CODEC_OSQ2B) {
      const docIdsI32 = new Int32Array(shard.numRows);
      for (let i = 0; i < shard.numRows; i += 1) {
        const id = shard.docIds[i]!;
        if (id > MAX_TITLES_SHARD_DOC_ID) {
          throw new Error(`OSQ-2b FastScan docId ${id} exceeds signed i32 ceiling.`);
        }
        docIdsI32[i] = id;
      }
      const nBlocks = Math.ceil(shard.numRows / 32);
      const blkBytes = nBlocks * (shard.dim / 4) * 32;
      const blkPacked = shard.payload.subarray(0, blkBytes);
      const scaleBiasF16Le = shard.payload.subarray(blkBytes);

      const scorer = new wasm.Osq2bFastScanScorer(
        shard.dim,
        queryVector,
        qConst,
        1.0,
        false,
        topK,
        0,
        true,
      );
      try {
        if (scorer.isBadQuery()) {
          throw new Error('OSQ-2b FastScan rejected query parameters.');
        }
        scorer.scoreBlocksWithIds(blkPacked, scaleBiasF16Le, docIdsI32);
        const outIds = new Int32Array(topK);
        const outScores = new Float32Array(topK);
        const count = scorer.finishInto(outIds, outScores);
        const hits: TitlesShardHit[] = [];
        for (let i = 0; i < count; i += 1) {
          const docId = outIds[i]!;
          const score = outScores[i]!;
          if (docId >= 0 && Number.isFinite(score)) {
            hits.push({ docId, score });
          }
        }
        return hits;
      } finally {
        scorer.free();
      }
    }

    const bands = resolveEverettBands(shard.codecId, shard.dim, shard.meta);
    const bandDims = Uint32Array.from(bands, (b) => b.width);
    const bandBits = Uint8Array.from(bands, (b) => b.bits);
    const codeBytesPerDoc = bands.reduce((acc, b) => acc + (b.width * b.bits) / 8, 0);
    const codesEnd = shard.numRows * codeBytesPerDoc;
    const codes = shard.payload.subarray(0, codesEnd);
    const metaF16Le = shard.payload.subarray(codesEnd);
    const outScores = new Float32Array(shard.numRows);
    wasm.scoreEverettPcaRows(
      queryVector,
      qConst,
      codes,
      metaF16Le,
      shard.numRows,
      shard.dim,
      bandDims,
      bandBits,
      outScores,
    );
    return selectTopKHits(shard.docIds, outScores, topK);
  };
}

/** Creates a fail-closed, DI-injectable Worker handler for one `FSTSHD01` titles shard. */
export function createTitlesShardWorker(deps: TitlesShardWorkerDeps) {
  const now = deps.now ?? (() => performance.now());
  const maxRequestBytes = deps.maxRequestBytes ?? MAX_TITLES_SHARD_REQUEST_BYTES;

  let shard: ParsedTitlesShard | undefined;
  let shardError: string | undefined;
  try {
    const raw = typeof deps.shardBytes === 'function' ? deps.shardBytes() : deps.shardBytes;
    shard = parseTitlesShardBinary(raw);
  } catch (err) {
    shardError = err instanceof Error ? err.message : String(err);
  }

  return {
    async fetch(request: Request, env: TitlesShardEnv = {}): Promise<Response> {
      const url = new URL(request.url);

      // Fail closed with 403 disclosure_refused strictly before body size, JSON parse, or scoring.
      if (
        isNonPublicEnv(env) ||
        isNonPublicRequestScope(request, url) ||
        hasRefusedVisibilityRankQueryParam(url)
      ) {
        return jsonNoStore({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }

      if (url.pathname === TITLES_SHARD_HEALTH_PATH) {
        if (request.method !== 'GET') {
          return jsonNoStore({ problem: 'question', code: 'method_not_allowed' }, 405);
        }
        if (!shard) {
          return jsonNoStore(
            { ok: false, problem: 'broken', code: 'shard_invalid', detail: shardError },
            503,
          );
        }
        return jsonNoStore({
          ok: true,
          shardId: shard.shardId,
          numShards: shard.numShards,
          numRows: shard.numRows,
          dim: shard.dim,
          codec: shard.codec,
          releaseDigest: shard.releaseDigestHex,
          byteLength: shard.byteLength,
        });
      }

      if (url.pathname !== TITLES_SHARD_SCORE_PATH) {
        return jsonNoStore({ problem: 'missing', code: 'not_found' }, 404);
      }
      if (request.method !== 'POST') {
        return jsonNoStore({ problem: 'question', code: 'method_not_allowed' }, 405);
      }

      let bodyText: string | undefined;
      try {
        bodyText = await readBoundedUtf8(request, maxRequestBytes);
      } catch {
        return jsonNoStore({ problem: 'question', code: 'bad_request' }, 400);
      }
      if (bodyText === undefined) {
        return jsonNoStore({ problem: 'question', code: 'payload_too_large' }, 413);
      }

      let body: unknown;
      try {
        body = JSON.parse(bodyText);
      } catch {
        return jsonNoStore({ problem: 'question', code: 'bad_request' }, 400);
      }
      if (!isPlainRecord(body)) {
        return jsonNoStore({ problem: 'question', code: 'bad_request' }, 400);
      }

      // Enforce body-level audience and visibility_rank refusals strictly before field/digest checks.
      if (isNonPublicAudience(body) || hasRefusedVisibilityRankFilter(body)) {
        return jsonNoStore({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }

      if (!shard) {
        return jsonNoStore({ problem: 'broken', code: 'shard_invalid' }, 503);
      }
      if (!deps.scorer) {
        return jsonNoStore({ problem: 'unsupported', code: 'scorer_unavailable' }, 501);
      }

      if (!isValidQueryVector(body.queryVector, shard.dim)) {
        return jsonNoStore({ problem: 'question', code: 'invalid_query_vector' }, 400);
      }

      let topK = DEFAULT_TITLES_SHARD_TOP_K;
      if (body.topK !== undefined) {
        if (
          typeof body.topK !== 'number' ||
          !Number.isSafeInteger(body.topK) ||
          body.topK < 1 ||
          body.topK > MAX_TITLES_SHARD_TOP_K
        ) {
          return jsonNoStore({ problem: 'question', code: 'invalid_top_k' }, 400);
        }
        topK = body.topK;
      }

      let qConst: number | undefined;
      if (body.qConst !== undefined) {
        if (typeof body.qConst !== 'number' || !Number.isFinite(body.qConst)) {
          return jsonNoStore({ problem: 'question', code: 'invalid_q_const' }, 400);
        }
        qConst = body.qConst;
      }

      if (body.releaseDigest !== undefined) {
        if (typeof body.releaseDigest !== 'string' || !RELEASE_DIGEST_RE.test(body.releaseDigest)) {
          return jsonNoStore({ problem: 'question', code: 'invalid_release_digest' }, 400);
        }
        if (body.releaseDigest !== shard.releaseDigestHex) {
          return jsonNoStore(
            {
              problem: 'question',
              code: 'release_digest_mismatch',
              expected: shard.releaseDigestHex,
              got: body.releaseDigest,
            },
            409,
          );
        }
      }

      const queryF32 = new Float32Array(shard.dim);
      for (let i = 0; i < shard.dim; i += 1) {
        queryF32[i] = body.queryVector[i]!;
      }

      const startedMs = now();
      try {
        const rawHits = await deps.scorer(
          shard,
          queryF32,
          topK,
          qConst !== undefined ? { qConst } : undefined,
        );
        const hits = normalizeTitlesShardHits(rawHits, topK);
        const elapsedMs = Math.max(0, now() - startedMs);
        return jsonNoStore({
          schema: TITLES_SHARD_RESPONSE_SCHEMA,
          version: TITLES_SHARD_PROTOCOL_VERSION,
          shardId: shard.shardId,
          releaseDigest: shard.releaseDigestHex,
          codec: shard.codec,
          rowsScanned: shard.numRows,
          topK,
          hits,
          elapsedMs,
        });
      } catch {
        return jsonNoStore({ problem: 'broken', code: 'shard_score_failed' }, 503);
      }
    },
  };
}
