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

export const TITLES_SHARD_MAGIC = 'FSTSHD01';
export const TITLES_SHARD_HEADER_BYTES = 96;
export const TITLES_SHARD_VERSION = 1;
export const TITLES_SHARD_CODEC_OSQ2B = 1;
export const TITLES_SHARD_CODEC_EVERETT_4221 = 2;
export const TITLES_SHARD_CODEC_EVERETT_4321 = 3;
export const TITLES_SHARD_CODEC_EVERETT_GENERAL = 4;

export const TITLES_SHARD_HEALTH_PATH = '/health';
export const TITLES_SHARD_SCORE_PATH = '/v1/titles-shard/score';
export const TITLES_SHARD_RESPONSE_SCHEMA = 'fast-search/titles-shard-response';
export const TITLES_SHARD_PROTOCOL_VERSION = 1;

export const MAX_TITLES_SHARD_REQUEST_BYTES = 16 * 1024;
export const DEFAULT_TITLES_SHARD_TOP_K = 64;
export const MAX_TITLES_SHARD_TOP_K = 256;
export const MAX_TITLES_SHARD_COUNT = 32;
export const MAX_TITLES_SHARD_DOC_ID = 0x7fffffff;
export const DEFAULT_FWHT_SEED = 2026;

const RELEASE_DIGEST_RE = /^[a-f0-9]{64}$/;
const HEADER_CRC_OFFSET = 76;
const HEADER_RESERVED_OFFSET = 80;
const DIGEST_OFFSET = 32;
const DIGEST_BYTES = 32;
const EVERETT_BAND_ALIGN = 64;
const EVERETT_MAX_BANDS = 16;
const FWHT_BLOCK_LEN = 128;
const INV_SQRT_128 = Math.fround(1 / Math.sqrt(128));
const M32 = 0xffffffffn;
const M64 = (1n << 64n) - 1n;
const M128 = (1n << 128n) - 1n;
const PCG128_MULT = 0x2360ed051fc65da44385df649fccf645n;
const MAX_SIGN_CACHE_ENTRIES = 16;

export type TitlesShardCodecId =
  | typeof TITLES_SHARD_CODEC_OSQ2B
  | typeof TITLES_SHARD_CODEC_EVERETT_4221
  | typeof TITLES_SHARD_CODEC_EVERETT_4321
  | typeof TITLES_SHARD_CODEC_EVERETT_GENERAL;

export type TitlesShardCodecName =
  | 'osq_2b_fastscan'
  | 'everett_pca_4221'
  | 'everett_pca_4321'
  | 'everett_pca';

export type EverettBandSpec = {
  width: number;
  bits: number;
};

export type TitlesShardMeta = {
  audienceScope: 'public';
  bands?: EverettBandSpec[];
  scale?: number;
  mu?: number;
  muVector?: number[];
  qConst?: number;
  fwhtSeed?: number;
  pcaBasisOffset?: number;
  pcaBasisF16Bytes?: number;
  pcaBasisSha256?: string;
  cluster_count?: number;
  [key: string]: unknown;
};

export type QueryVectorSpace = 'raw' | 'rotated';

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
  if (codecId === TITLES_SHARD_CODEC_EVERETT_GENERAL) return 'everett_pca';
  throw new Error(`Unsupported FSTSHD01 codecId: ${codecId}`);
}

/** Resolves validated Everett band specs for `everett_pca_4221`, `everett_pca_4321`, and `everett_pca`. */
export function resolveEverettBands(
  codecId: TitlesShardCodecId,
  dim: number,
  meta: TitlesShardMeta,
): EverettBandSpec[] {
  if (dim <= 0 || dim % EVERETT_BAND_ALIGN !== 0) {
    throw new Error(`Everett-PCA requires dim > 0 divisible by ${EVERETT_BAND_ALIGN}, got ${dim}`);
  }
  if (codecId === TITLES_SHARD_CODEC_OSQ2B) {
    throw new Error(`Codec ${codecId} does not use Everett bands.`);
  }
  const defaultBits =
    codecId === TITLES_SHARD_CODEC_EVERETT_4221
      ? [4, 2, 2, 1]
      : codecId === TITLES_SHARD_CODEC_EVERETT_4321
        ? [4, 3, 2, 1]
        : null;
  let bands: EverettBandSpec[];
  if (meta.bands === undefined) {
    if (!defaultBits) {
      throw new Error('FSTSHD01 everett_pca (codecId=4) requires explicit meta.bands.');
    }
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
  let basisBytes = 0;
  if (meta.pcaBasisF16Bytes !== undefined || meta.pcaBasisOffset !== undefined) {
    const expectedBasisBytes = dim * dim * 2;
    if (meta.pcaBasisOffset !== 0 || meta.pcaBasisF16Bytes !== expectedBasisBytes) {
      throw new Error(
        `Invalid FSTSHD01 Everett PCA basis layout: offset=${String(meta.pcaBasisOffset)}, bytes=${String(meta.pcaBasisF16Bytes)} (expected offset=0, bytes=${expectedBasisBytes}).`,
      );
    }
    if (
      meta.pcaBasisSha256 !== undefined &&
      (typeof meta.pcaBasisSha256 !== 'string' || !RELEASE_DIGEST_RE.test(meta.pcaBasisSha256))
    ) {
      throw new Error('Invalid FSTSHD01 meta.pcaBasisSha256 digest.');
    }
    basisBytes = expectedBasisBytes;
  }
  return basisBytes + numRows * (codeBytesPerDoc + metaBytesPerDoc);
}

// Bit-exact port of numpy `default_rng(seed)` PCG64 + `vpack_core::fwht::NumpyPcg64`.
function seedSequenceWords(seed: bigint): [bigint, bigint, bigint, bigint] {
  const entropy = seed <= M32 ? [Number(seed)] : [Number(seed & M32), Number(seed >> 32n)];
  let hashConst = 0x43b0d7e5;
  const hashmix = (value: number) => {
    let v = (value ^ hashConst) >>> 0;
    hashConst = Math.imul(hashConst, 0x931e8875) >>> 0;
    v = Math.imul(v, hashConst) >>> 0;
    return (v ^ (v >>> 16)) >>> 0;
  };
  const mix = (x: number, y: number) => {
    const r = (Math.imul(0xca01f9dd, x) - Math.imul(0x4973f715, y)) >>> 0;
    return (r ^ (r >>> 16)) >>> 0;
  };
  const pool = [0, 1, 2, 3].map((i) => hashmix(i < entropy.length ? entropy[i]! : 0));
  for (let src = 0; src < 4; src += 1) {
    for (let dst = 0; dst < 4; dst += 1) {
      if (src !== dst) pool[dst] = mix(pool[dst]!, hashmix(pool[src]!));
    }
  }
  let genConst = 0x8b51f9dd;
  const out: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    let val = (pool[i % 4]! ^ genConst) >>> 0;
    genConst = Math.imul(genConst, 0x58f38ded) >>> 0;
    val = Math.imul(val, genConst) >>> 0;
    out.push((val ^ (val >>> 16)) >>> 0);
  }
  const w = (lo: number, hi: number) => BigInt(lo) | (BigInt(hi) << 32n);
  return [w(out[0]!, out[1]!), w(out[2]!, out[3]!), w(out[4]!, out[5]!), w(out[6]!, out[7]!)];
}

class NumpyPcg64 {
  private state: bigint;
  private readonly inc: bigint;
  private hasU32 = false;
  private u32 = 0;

  constructor(seed: number) {
    const [a, b, c, d] = seedSequenceWords(BigInt(seed));
    this.inc = ((((c << 64n) | d) << 1n) | 1n) & M128;
    this.state = 0n;
    this.step();
    this.state = (this.state + ((a << 64n) | b)) & M128;
    this.step();
  }

  private step(): void {
    this.state = (this.state * PCG128_MULT + this.inc) & M128;
  }

  private nextU64(): bigint {
    this.step();
    const x = ((this.state >> 64n) ^ (this.state & M64)) & M64;
    const rot = this.state >> 122n;
    return ((x >> rot) | (x << ((64n - rot) & 63n))) & M64;
  }

  private nextU32(): number {
    if (this.hasU32) {
      this.hasU32 = false;
      return this.u32;
    }
    const next = this.nextU64();
    this.hasU32 = true;
    this.u32 = Number(next >> 32n);
    return Number(next & M32);
  }

  rademacher(len: number): Float32Array {
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) out[i] = this.nextU32() >>> 31 ? 1 : -1;
    return out;
  }
}

const FWHT_SIGN_CACHE = new Map<string, readonly [Float32Array, Float32Array]>();

/** Generates deterministic NumPy PCG64 `(r1, r2)` Rademacher signs for `fwht128x2`. */
export function makeFwhtSigns(
  dim: number,
  seed: number = DEFAULT_FWHT_SEED,
): readonly [Float32Array, Float32Array] {
  const key = `${dim}:${seed}`;
  let pair = FWHT_SIGN_CACHE.get(key);
  if (!pair) {
    const rng = new NumpyPcg64(seed);
    pair = [rng.rademacher(dim), rng.rademacher(dim)] as const;
    if (FWHT_SIGN_CACHE.size >= MAX_SIGN_CACHE_ENTRIES) {
      const oldest = FWHT_SIGN_CACHE.keys().next().value;
      if (oldest !== undefined) FWHT_SIGN_CACHE.delete(oldest);
    }
    FWHT_SIGN_CACHE.set(key, pair);
  }
  return pair;
}

function fwhtBlock128(buf: Float32Array, start: number): void {
  for (let h = 1; h < FWHT_BLOCK_LEN; h <<= 1) {
    for (let i = start; i < start + FWHT_BLOCK_LEN; i += h << 1) {
      for (let j = i; j < i + h; j += 1) {
        const u = buf[j]!;
        const w = buf[j + h]!;
        buf[j] = u + w;
        buf[j + h] = u - w;
      }
    }
  }
}

/** Exact 2-pass block-128 randomized orthogonal FWHT matching `fast_search.codecs.common.fwht128x2`. */
export function fwht128x2(
  input: Float32Array,
  dim: number,
  r1: Float32Array,
  r2: Float32Array,
): Float32Array {
  if (dim <= 0 || dim % FWHT_BLOCK_LEN !== 0) {
    throw new Error(`fwht128x2 requires dim > 0 divisible by ${FWHT_BLOCK_LEN}, got ${dim}`);
  }
  const nBlk = dim / FWHT_BLOCK_LEN;
  const tmp = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) tmp[i] = input[i]! * r1[i]!;
  for (let b = 0; b < nBlk; b += 1) {
    fwhtBlock128(tmp, b * FWHT_BLOCK_LEN);
    for (let i = b * FWHT_BLOCK_LEN; i < (b + 1) * FWHT_BLOCK_LEN; i += 1) {
      tmp[i] = tmp[i]! * INV_SQRT_128;
    }
  }
  const out = new Float32Array(dim);
  for (let j = 0; j < FWHT_BLOCK_LEN; j += 1) {
    for (let k = 0; k < nBlk; k += 1) {
      out[j * nBlk + k] = tmp[k * FWHT_BLOCK_LEN + j]! * r2[j * nBlk + k]!;
    }
  }
  for (let b = 0; b < nBlk; b += 1) {
    fwhtBlock128(out, b * FWHT_BLOCK_LEN);
    for (let i = b * FWHT_BLOCK_LEN; i < (b + 1) * FWHT_BLOCK_LEN; i += 1) {
      out[i] = out[i]! * INV_SQRT_128;
    }
  }
  return out;
}

/** Validates finiteness/non-underflow in IEEE float32 and L2-normalizes to a unit `Float32Array`. */
export function normalizeQueryVectorF32(vector: unknown, expectedDim: number): Float32Array | null {
  if (!(vector instanceof Float32Array) && !Array.isArray(vector)) return null;
  if (vector.length !== expectedDim || expectedDim <= 0) return null;
  const f32 = new Float32Array(expectedDim);
  let maxAbs = 0;
  for (let i = 0; i < expectedDim; i += 1) {
    const raw = vector[i];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    const rounded = Math.fround(raw);
    if (!Number.isFinite(rounded)) return null;
    f32[i] = rounded;
    const abs = Math.abs(rounded);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs <= 0 || !Number.isFinite(maxAbs)) return null;
  let scaledSumSq = 0;
  for (let i = 0; i < expectedDim; i += 1) {
    const s = f32[i]! / maxAbs;
    scaledSumSq += s * s;
  }
  const scaledNorm = Math.sqrt(scaledSumSq);
  if (!Number.isFinite(scaledNorm) || scaledNorm <= 0) return null;
  const norm = maxAbs * scaledNorm;
  if (!Number.isFinite(norm) || norm <= 0) return null;
  for (let i = 0; i < expectedDim; i += 1) {
    const v = Math.fround(f32[i]! / norm);
    if (!Number.isFinite(v)) return null;
    f32[i] = v;
  }
  return f32;
}

function f16BitsToF32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) {
    return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

const DECODED_PCA_BASIS_CACHE = new WeakMap<ParsedTitlesShard, Float32Array>();
const DECODED_MU_VECTOR_CACHE = new WeakMap<
  ParsedTitlesShard,
  { mu: Float32Array; muNormSq: number }
>();

function validateAndDecodeMuVector(
  raw: unknown,
  dim: number,
): { mu: Float32Array; muNormSq: number } {
  if (!Array.isArray(raw) || raw.length !== dim) {
    throw new Error(`Invalid FSTSHD01 meta.muVector: expected array of length ${dim}.`);
  }
  const mu = new Float32Array(dim);
  let muNormSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const v: unknown = raw[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`Invalid FSTSHD01 meta.muVector[${i}]: expected finite number.`);
    }
    const f = Math.fround(v);
    if (!Number.isFinite(f)) {
      throw new Error(`Invalid FSTSHD01 meta.muVector[${i}]: overflows float32.`);
    }
    mu[i] = f;
    muNormSq += f * f;
  }
  if (!Number.isFinite(muNormSq)) {
    throw new Error('Invalid FSTSHD01 meta.muVector: non-finite squared norm.');
  }
  return { mu, muNormSq };
}

function getDecodedMuVector(
  shard: ParsedTitlesShard,
): { mu: Float32Array; muNormSq: number } | null {
  const cached = DECODED_MU_VECTOR_CACHE.get(shard);
  if (cached) return cached;
  if (shard.meta.muVector === undefined) return null;
  try {
    const decoded = validateAndDecodeMuVector(shard.meta.muVector, shard.dim);
    DECODED_MU_VECTOR_CACHE.set(shard, decoded);
    return decoded;
  } catch {
    return null;
  }
}

function getEmbeddedPcaBasisF32(shard: ParsedTitlesShard): Float32Array | null {
  const cached = DECODED_PCA_BASIS_CACHE.get(shard);
  if (cached) return cached;
  const expectedBytes = shard.dim * shard.dim * 2;
  if (shard.meta.pcaBasisOffset !== 0 || shard.meta.pcaBasisF16Bytes !== expectedBytes) {
    return null;
  }
  if (shard.payload.byteLength < expectedBytes) return null;
  const view = new DataView(shard.payload.buffer, shard.payload.byteOffset, expectedBytes);
  const out = new Float32Array(shard.dim * shard.dim);
  for (let i = 0; i < out.length; i += 1) {
    const val = f16BitsToF32(view.getUint16(i * 2, true));
    if (!Number.isFinite(val)) return null;
    out[i] = val;
  }
  DECODED_PCA_BASIS_CACHE.set(shard, out);
  return out;
}

function rotateByRowMajorBasis(
  qUnit: Float32Array,
  basis: Float32Array,
  dim: number,
): Float32Array {
  const out = new Float32Array(dim);
  for (let j = 0; j < dim; j += 1) {
    let acc = 0;
    for (let i = 0; i < dim; i += 1) {
      acc += qUnit[i]! * basis[i * dim + j]!;
    }
    out[j] = Math.fround(acc);
  }
  return out;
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
  const decodedMu =
    meta.muVector !== undefined ? validateAndDecodeMuVector(meta.muVector, dim) : undefined;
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

  const parsed: ParsedTitlesShard = {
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
  if (decodedMu) {
    DECODED_MU_VECTOR_CACHE.set(parsed, decodedMu);
  }
  return parsed;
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
  // Deduplicate docIds first (keeping highest finite score) so duplicates never shrink unique Top-K.
  const bestByDocId = new Map<number, number>();
  for (let idx = 0; idx < docIds.length; idx += 1) {
    const score = scores[idx]!;
    if (!Number.isFinite(score)) continue;
    const docId = docIds[idx]!;
    const prev = bestByDocId.get(docId);
    if (prev === undefined || score > prev) {
      bestByDocId.set(docId, score);
    }
  }
  const k = Math.min(topK, bestByDocId.size);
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

  for (const [docId, score] of bestByDocId.entries()) {
    const cand: TitlesShardHit = { docId, score };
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
    const pcaOff =
      shard.meta.pcaBasisOffset === 0 && typeof shard.meta.pcaBasisF16Bytes === 'number'
        ? shard.meta.pcaBasisF16Bytes
        : 0;
    const codeBytesPerDoc = bands.reduce((acc, b) => acc + (b.width * b.bits) / 8, 0);
    const codesEnd = pcaOff + shard.numRows * codeBytesPerDoc;
    const codes = shard.payload.subarray(pcaOff, codesEnd);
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

      const queryUnit = normalizeQueryVectorF32(body.queryVector, shard.dim);
      if (!queryUnit) {
        return jsonNoStore({ problem: 'question', code: 'invalid_query_vector' }, 400);
      }

      const querySpace: QueryVectorSpace =
        body.querySpace === undefined
          ? 'raw'
          : body.querySpace === 'raw' || body.querySpace === 'rotated'
            ? body.querySpace
            : ('' as QueryVectorSpace);
      if (!querySpace) {
        return jsonNoStore({ problem: 'question', code: 'invalid_query_space' }, 400);
      }

      if (body.pcaBasisSha256 !== undefined) {
        if (
          typeof body.pcaBasisSha256 !== 'string' ||
          !RELEASE_DIGEST_RE.test(body.pcaBasisSha256)
        ) {
          return jsonNoStore({ problem: 'question', code: 'invalid_pca_basis_sha256' }, 400);
        }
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

      let queryRot: Float32Array;
      if (querySpace === 'rotated') {
        if (shard.codecId !== TITLES_SHARD_CODEC_OSQ2B) {
          if (typeof body.pcaBasisSha256 !== 'string') {
            return jsonNoStore({ problem: 'question', code: 'missing_pca_basis_sha256' }, 400);
          }
          if (body.pcaBasisSha256 !== shard.meta.pcaBasisSha256) {
            return jsonNoStore({ problem: 'question', code: 'pca_basis_mismatch' }, 409);
          }
          if (shard.meta.muVector !== undefined && qConst === undefined) {
            return jsonNoStore({ problem: 'question', code: 'missing_q_const' }, 400);
          }
        }
        queryRot = queryUnit;
      } else if (shard.codecId === TITLES_SHARD_CODEC_OSQ2B) {
        if (shard.dim % FWHT_BLOCK_LEN !== 0) {
          return jsonNoStore({ problem: 'question', code: 'invalid_query_space' }, 400);
        }
        const seed =
          typeof shard.meta.fwhtSeed === 'number' &&
          Number.isSafeInteger(shard.meta.fwhtSeed) &&
          shard.meta.fwhtSeed >= 0
            ? shard.meta.fwhtSeed
            : DEFAULT_FWHT_SEED;
        const [r1, r2] = makeFwhtSigns(shard.dim, seed);
        queryRot = fwht128x2(queryUnit, shard.dim, r1, r2);
      } else {
        const basis = getEmbeddedPcaBasisF32(shard);
        if (!basis) {
          return jsonNoStore({ problem: 'broken', code: 'missing_pca_basis' }, 500);
        }
        queryRot = rotateByRowMajorBasis(queryUnit, basis, shard.dim);
        if (qConst === undefined && shard.meta.muVector !== undefined) {
          const muEntry = getDecodedMuVector(shard);
          if (!muEntry) {
            return jsonNoStore({ problem: 'broken', code: 'invalid_mu_vector' }, 503);
          }
          let dotQMu = 0;
          for (let r = 0; r < shard.dim; r += 1) {
            dotQMu += queryUnit[r]! * muEntry.mu[r]!;
          }
          const computed = Math.fround(
            Math.fround(dotQMu) + Math.fround(0.5 - 0.5 * muEntry.muNormSq),
          );
          if (!Number.isFinite(computed)) {
            return jsonNoStore({ problem: 'broken', code: 'invalid_q_const' }, 503);
          }
          qConst = computed;
        }
      }

      const startedMs = now();
      try {
        const rawHits = await deps.scorer(
          shard,
          queryRot,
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
