/**
 * Fail-closed binary container parser and streaming Split-OSQ-4b prefix synthesizer.
 *
 * Supports the canonical sectioned container framing (`8B ASCII magic + <u64 hdr_len + UTF-8 JSON
 * + 64B-aligned sections`) for:
 *   - `RFVP0001` (`.vpack v3`, including Case-2 streaming Split-OSQ-4b metadata relocation)
 *   - `FSRSLM01` (`ivf_rslm.meta.bin`: `cluster_offsets_u64`, `cluster_sizes_u32`)
 *   - `FSTX0001` v1/v2 (`text.meta.bin`: `zdict_32k`, `u64` & `chunked_u32_u16` offsets, `doc_id_perm_u32`)
 *   - `FSBM0002` / `FSBM0003` / `FSSP0002` (`sparse.meta.bin`: `term_df_u32`, optional `mean_dw_u8`)
 *
 * Zero dependencies. Safari 16.4+ & Chrome safe.
 */

export const MAGIC_VPACK = "RFVP0001";
export const MAGIC_IVF_RSLM = "FSRSLM01";
export const MAGIC_TEXT = "FSTX0001";
export const MAGIC_BM25 = "FSBM0002";
export const MAGIC_BM25_CORPUS = "FSBM0003";
export const MAGIC_SPARSE = "FSSP0002";
export const MAGIC_FSQ1 = "FSQ00001";
export const MAGIC_SPLIT_VPACK = "FSSV0001";
export const MAGIC_EXT_IDS = "FSEID001";
export const MAGIC_HASH_INLINE = "FSHI0001";

export const C2HB_BUCKET_MAGIC = "C2HB";
export const C2HB_HEADER_SIZE = 16;
export const C2HB_SLOT_SIZE = 14;
export const C2HB_EXT_PTR_FLAG = 0x8000;
export const C2HB_OFFSET_MASK = 0x7fff;
export const C2HB_EXT_PTR_SIZE_U8 = 16;
export const C2HB_EXT_PTR_SIZE_U4 = 18;
export const FSHI_MAX_ALPHA_TARGET = 0.7;
export const FSHI_PLACEMENT_POLICY = "bfd_h1_pref_2choice";

export const VALID_CANONICAL_ORDERS = Object.freeze(
  new Set(["ivf_order", "morton", "rgp", "identity"]),
);
export const VALID_SPARSE_MODES = Object.freeze(new Set(["tiered", "hash_inline"]));
export const VALID_FSBM2_VAL_CODECS = Object.freeze(
  new Set(["tf_optpfd", "impact_global_u8", "impact_perterm_u4"]),
);

export const ALIGN_64 = 64;
export const SPLIT_RECORD_HDR_SIZE = 28;
export const MAX_HEADER_BYTES = 64 * 1024 * 1024;
export const MAX_ZDICT_BYTES = 32768;
export const FRAME_LEN_U16_OVERFLOW_SENTINEL = 0xffff;
export const INLINE_CRC32_HEADER_BYTES = 4;
export const PGM_DEFAULT_SLOPE_SHIFT = 24;
export const PGM_FRAME_HDR_SIZE = 24;
export const PGM_FRAME_REDIRECT_FLAG = 0x80000000;
export const PGM_FRAME_REDIRECT_PAYLOAD_SIZE = 12;
export const PGM_FRAME_REDIRECT_COMP_FIELD = 0x8000000c;
export const PGM_MAX_ABS_INTERCEPT = 4503599627370496; // 2^52
export const PAGED_U64_DEFAULT_PAGE_BYTES = 4096;

const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();
const U64_HEX_RE = /^0x[0-9a-f]{16}$/;
const SIPHASH_KEY_HEX_RE = /^[0-9a-f]{32}$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0x82f63b78 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes unsigned 32-bit IEEE CRC-32 (matching Python `zlib.crc32` and C++ `-lz`).
 */
export function ieeeCrc32(input) {
  const bytes = toUint8Array(input);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Computes unsigned 32-bit Castagnoli CRC-32C (polynomial 0x82F63B78 reflected;
 * test vector: `crc32c(UTF8("123456789")) === 0xe3069283`).
 */
export function crc32c(input, init = 0) {
  const bytes = toUint8Array(input);
  let crc = ((init >>> 0) ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32C_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const SIP_MASK64 = 0xffffffffffffffffn;

function sipRotl64(x, b) {
  return ((x << b) | (x >> (64n - b))) & SIP_MASK64;
}

/**
 * Computes standard 64-bit SipHash-2-4 (Aumasson & Bernstein 2012) returning a `BigInt`.
 */
export function siphash24_64(k0, k1, input) {
  const bytes = toUint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let v0 = (0x736f6d6570736575n ^ k0) & SIP_MASK64;
  let v1 = (0x646f72616e646f6dn ^ k1) & SIP_MASK64;
  let v2 = (0x6c7967656e657261n ^ k0) & SIP_MASK64;
  let v3 = (0x7465646279746573n ^ k1) & SIP_MASK64;

  function sipRound() {
    v0 = (v0 + v1) & SIP_MASK64;
    v1 = sipRotl64(v1, 13n) ^ v0;
    v0 = sipRotl64(v0, 32n);
    v2 = (v2 + v3) & SIP_MASK64;
    v3 = sipRotl64(v3, 16n) ^ v2;
    v0 = (v0 + v3) & SIP_MASK64;
    v3 = sipRotl64(v3, 21n) ^ v0;
    v2 = (v2 + v1) & SIP_MASK64;
    v1 = sipRotl64(v1, 17n) ^ v2;
    v2 = sipRotl64(v2, 32n);
  }

  const n = bytes.byteLength;
  const n8 = n - (n % 8);
  for (let off = 0; off < n8; off += 8) {
    const lo = BigInt(view.getUint32(off, true));
    const hi = BigInt(view.getUint32(off + 4, true));
    const m = lo | (hi << 32n);
    v3 ^= m;
    sipRound();
    sipRound();
    v0 ^= m;
  }

  let last = BigInt(n & 0xff) << 56n;
  for (let i = n - 1; i >= n8; i--) {
    last |= BigInt(bytes[i]) << BigInt((i - n8) * 8);
  }
  v3 ^= last;
  sipRound();
  sipRound();
  v0 ^= last;

  v2 ^= 0xffn;
  sipRound();
  sipRound();
  sipRound();
  sipRound();
  return (v0 ^ v1 ^ v2 ^ v3) & SIP_MASK64;
}

/**
 * Computes truncated unsigned 32-bit SipHash-2-4 MAC from a 16-byte key.
 */
export function siphash24_32(key16Input, input) {
  const key = toUint8Array(key16Input);
  if (key.byteLength !== 16) {
    throw new RangeError(`siphash24_32 requires 16-byte key, got ${key.byteLength}`);
  }
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const k0 = readU64BigInt(view, 0, "siphash.k0");
  const k1 = readU64BigInt(view, 8, "siphash.k1");
  return Number(siphash24_64(k0, k1, input) & 0xffffffffn) >>> 0;
}

function lowerBoundU32(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundU32(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Expected Uint8Array, ArrayBuffer, or TypedArray view");
}

export function alignUp64(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`alignUp64 requires non-negative safe integer, got ${value}`);
  }
  const rem = value % ALIGN_64;
  const aligned = rem === 0 ? value : value + (ALIGN_64 - rem);
  if (!Number.isSafeInteger(aligned)) {
    throw new RangeError(`alignUp64 overflow past Number.MAX_SAFE_INTEGER for ${value}`);
  }
  return aligned;
}

export function readU64Number(view, byteOffset, label = "u64") {
  if (byteOffset < 0 || byteOffset + 8 > view.byteLength) {
    throw new RangeError(`Out-of-bounds u64 read for ${label}`);
  }
  const lo = view.getUint32(byteOffset, true);
  const hi = view.getUint32(byteOffset + 4, true);
  // 2^21 - 1 = 2097151 is the largest hi where hi * 2^32 + lo <= MAX_SAFE_INTEGER (2^53 - 1).
  if (hi > 0x1fffff) {
    throw new RangeError(`u64 value for ${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return hi * 4294967296 + lo;
}

export function readU64BigInt(view, byteOffset, label = "u64") {
  if (byteOffset < 0 || byteOffset + 8 > view.byteLength) {
    throw new RangeError(`Out-of-bounds u64 read for ${label}`);
  }
  const lo = BigInt(view.getUint32(byteOffset, true));
  const hi = BigInt(view.getUint32(byteOffset + 4, true));
  return lo | (hi << 32n);
}

export function readI64SafeNumber(view, byteOffset, label = "i64") {
  if (byteOffset < 0 || byteOffset + 8 > view.byteLength) {
    throw new RangeError(`Out-of-bounds i64 read for ${label}`);
  }
  const lo = view.getUint32(byteOffset, true);
  const hi = view.getInt32(byteOffset + 4, true); // signed two's complement!
  const val = hi * 4294967296 + lo;
  if (!Number.isSafeInteger(val)) {
    throw new RangeError(`i64 value for ${label} exceeds JS safe integer range`);
  }
  return val;
}

export function pgmSplitMulRshift24(slopeLo32, slopeHi16, dxU32) {
  // Exact floor((slope_q * dx) / 2^24) for 0 <= slope_q < 2^48, 0 <= dx < 2^32.
  // Pure IEEE-754 exact integer arithmetic (< 2^34 intermediates); ZERO BigInt, ZERO int32 shift wraps!
  if (
    !Number.isInteger(slopeLo32) || slopeLo32 < 0 || slopeLo32 > 0xffffffff ||
    !Number.isInteger(slopeHi16) || slopeHi16 < 0 || slopeHi16 > 0xffff ||
    !Number.isInteger(dxU32) || dxU32 < 0 || dxU32 > 0xffffffff
  ) {
    throw new RangeError(
      `Invalid pgmSplitMulRshift24 inputs: lo=${slopeLo32}, hi=${slopeHi16}, dx=${dxU32}`,
    );
  }
  const m0 = slopeLo32 & 0xffff;
  const m1 = (slopeLo32 >>> 16) & 0xffff;
  const m2 = slopeHi16 & 0xffff;
  const d0 = dxU32 & 0xffff;
  const d1 = (dxU32 >>> 16) & 0xffff;

  const c0 = m0 * d0;
  const q0 = Math.floor(c0 / 65536);
  const c1 = m0 * d1 + m1 * d0 + q0;
  const q1 = Math.floor(c1 / 65536);
  const p1 = c1 - q1 * 65536;
  const c2 = m1 * d1 + m2 * d0 + q1;
  const q2 = Math.floor(c2 / 65536);
  const p2 = c2 - q2 * 65536;
  const c3 = m2 * d1 + q2;
  const q3 = Math.floor(c3 / 65536);
  const p3 = c3 - q3 * 65536;
  const p4 = q3;
  // Exact bit-tight bound: p4 <= 8191 <=> max result <= 2^53 - 1 = Number.MAX_SAFE_INTEGER!
  if (p4 >= 8192) {
    throw new RangeError("PGM-Range shifted product exceeds Number.MAX_SAFE_INTEGER");
  }
  return (p1 >>> 8) + p2 * 256 + p3 * 16777216 + p4 * 1099511627776;
}

export function parseU64HexHalves(hexStr, label = "u64") {
  if (typeof hexStr !== "string" || !U64_HEX_RE.test(hexStr)) {
    throw new Error(
      `Invalid fixed 18-char lowercase hex u64 string for ${label}: ${String(hexStr)}`,
    );
  }
  const hi32 = parseInt(hexStr.slice(2, 10), 16) >>> 0;
  const lo32 = parseInt(hexStr.slice(10, 18), 16) >>> 0;
  return { lo32, hi32 };
}

function parseHexBytes16(hexStr, label) {
  if (typeof hexStr !== "string" || !SIPHASH_KEY_HEX_RE.test(hexStr)) {
    throw new Error(`Invalid 32-char lowercase hex string for ${label}: ${String(hexStr)}`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Fail-closed `PGM-Range` window scanner matching Python `scan_pgm_frame_window`:
 * scans EVERY offset in `[0, len - 24]` for `(magicLo32, magicHi32, targetFrameId)` +
 * Castagnoli `crc32c(hdr[0..20])`, rejecting BOTH `0` hits AND `>1` hits (ambiguity rejection),
 * and parsing/verifying 36 B OOO redirect stubs (`0x8000000c` + `<QI`).
 */
export function scanPgmFrameWindow(windowInput, targetFrameId, magicOrLo32, magicHi32 = undefined) {
  if (!Number.isInteger(targetFrameId) || targetFrameId < 0 || targetFrameId > 0xffffffff) {
    throw new RangeError(`Invalid targetFrameId: ${targetFrameId}`);
  }
  let mLo;
  let mHi;
  if (typeof magicOrLo32 === "string") {
    const parsed = parseU64HexHalves(magicOrLo32, "frameSyncMagicU64");
    mLo = parsed.lo32;
    mHi = parsed.hi32;
  } else if (magicOrLo32 && typeof magicOrLo32 === "object") {
    mLo = (magicOrLo32.magicLo32 ?? magicOrLo32.lo32);
    mHi = (magicOrLo32.magicHi32 ?? magicOrLo32.hi32);
    if (
      !Number.isInteger(mLo) || mLo < 0 || mLo > 0xffffffff ||
      !Number.isInteger(mHi) || mHi < 0 || mHi > 0xffffffff
    ) {
      throw new RangeError("Invalid magic halves object for scanPgmFrameWindow");
    }
  } else {
    mLo = magicOrLo32;
    mHi = magicHi32;
    if (
      !Number.isInteger(mLo) || mLo < 0 || mLo > 0xffffffff ||
      !Number.isInteger(mHi) || mHi < 0 || mHi > 0xffffffff
    ) {
      throw new RangeError("Invalid (magicLo32, magicHi32) for scanPgmFrameWindow");
    }
  }

  const bytes = toUint8Array(windowInput);
  const n = bytes.byteLength;
  if (n < PGM_FRAME_HDR_SIZE) {
    throw new Error("PGM-Range frame sync header not found");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, n);
  const b0 = mLo & 0xff;
  const b1 = (mLo >>> 8) & 0xff;
  const targetFid = targetFrameId >>> 0;
  const limit = n - PGM_FRAME_HDR_SIZE;
  const hits = [];

  for (let idx = 0; idx <= limit; idx++) {
    if (bytes[idx] !== b0 || bytes[idx + 1] !== b1) continue;
    if (view.getUint32(idx, true) !== (mLo >>> 0)) continue;
    if (view.getUint32(idx + 4, true) !== (mHi >>> 0)) continue;
    if (view.getUint32(idx + 8, true) !== targetFid) continue;
    const hdrCrc = view.getUint32(idx + 20, true);
    if (crc32c(bytes.subarray(idx, idx + 20)) === hdrCrc) {
      const compLenField = view.getUint32(idx + 12, true);
      const tagU32 = view.getUint32(idx + 16, true);
      hits.push({ idx, compLenField, tagU32 });
    }
  }

  if (hits.length === 0) {
    throw new Error("PGM-Range frame sync header not found");
  }
  if (hits.length > 1) {
    throw new Error(
      `PGM-Range ambiguous frame sync (>1 valid header in window): found ${hits.length} hits for frame ${targetFid}`,
    );
  }

  const { idx, compLenField, tagU32 } = hits[0];
  if ((compLenField & PGM_FRAME_REDIRECT_FLAG) !== 0) {
    if (compLenField !== PGM_FRAME_REDIRECT_COMP_FIELD) {
      throw new Error(
        `PGM-Range corrupt redirect comp_len_field=0x${compLenField.toString(16)} for frame ${targetFid}`,
      );
    }
    const stubEnd = idx + PGM_FRAME_HDR_SIZE + PGM_FRAME_REDIRECT_PAYLOAD_SIZE;
    if (stubEnd > n) {
      throw new Error(`PGM-Range truncated 36 B redirect stub for frame ${targetFid}`);
    }
    const stub12 = bytes.subarray(idx + PGM_FRAME_HDR_SIZE, stubEnd);
    if (crc32c(stub12) !== tagU32) {
      throw new Error(`PGM-Range redirect stub checksum mismatch for frame ${targetFid}`);
    }
    const oooAbsOffset = readU64Number(view, idx + PGM_FRAME_HDR_SIZE, "pgm.oooAbsOffset");
    const oooCompLen = view.getUint32(idx + PGM_FRAME_HDR_SIZE + 8, true);
    if ((oooCompLen & PGM_FRAME_REDIRECT_FLAG) !== 0) {
      throw new Error(`PGM-Range corrupt redirect oooCompLen=${oooCompLen} for frame ${targetFid}`);
    }
    return {
      relOffset: idx,
      isRedirect: true,
      compLen: oooCompLen,
      rawTagU32: tagU32,
      oooAbsOffset,
    };
  }

  return {
    relOffset: idx,
    isRedirect: false,
    compLen: compLenField,
    rawTagU32: tagU32,
    oooAbsOffset: null,
  };
}

export function writeU64Number(view, byteOffset, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`writeU64Number requires non-negative safe integer, got ${value}`);
  }
  const lo = value >>> 0;
  const hi = Math.floor(value / 4294967296) >>> 0;
  view.setUint32(byteOffset, lo, true);
  view.setUint32(byteOffset + 4, hi, true);
}

function readMagicAscii(bytes) {
  let out = "";
  for (let i = 0; i < 8; i++) {
    const c = bytes[i];
    if (c < 0x20 || c > 0x7e) {
      throw new Error("Container magic contains non-ASCII byte");
    }
    out += String.fromCharCode(c);
  }
  return out;
}

function requireNonNegInt(obj, key, label) {
  const val = obj[key];
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error(`${label} invalid non-negative integer field '${key}': ${val}`);
  }
  return val;
}

function normalizeSections(rawSections, label) {
  if (rawSections == null) return Object.create(null);
  if (typeof rawSections !== "object" || Array.isArray(rawSections)) {
    throw new Error(`${label} header.sections must be an object`);
  }
  const out = Object.create(null);
  for (const [name, entry] of Object.entries(rawSections)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label} section '${name}' metadata must be an object`);
    }
    const offset = entry.offset;
    const nbytes = entry.nbytes;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error(`${label} section '${name}' invalid offset: ${offset}`);
    }
    if (!Number.isSafeInteger(nbytes) || nbytes < 0) {
      throw new Error(`${label} section '${name}' invalid nbytes: ${nbytes}`);
    }
    if (!Number.isSafeInteger(offset + nbytes)) {
      throw new Error(`${label} section '${name}' offset+nbytes overflow`);
    }
    out[name] = { offset, nbytes };
  }
  return out;
}

/**
 * Parses ONLY the 16-byte prefix + JSON header of a sectioned container.
 * Safe for partial Range prefix reads (does not require section payloads to lie inside `input`).
 */
export function parseContainerHeader(input, expectedMagic = null) {
  const bytes = toUint8Array(input);
  if (bytes.byteLength < 16) {
    throw new Error(`Container truncated (${bytes.byteLength} B < 16 B prefix)`);
  }
  const magic = readMagicAscii(bytes);
  if (expectedMagic !== null) {
    const allowed = Array.isArray(expectedMagic) ? expectedMagic : [expectedMagic];
    if (!allowed.includes(magic)) {
      throw new Error(`Unexpected container magic '${magic}', expected ${allowed.join(" or ")}`);
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = readU64Number(view, 8, `${magic}.headerLen`);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) {
    throw new Error(`${magic} invalid headerLen=${headerLen}`);
  }
  const headerEnd = 16 + headerLen;
  if (headerEnd > bytes.byteLength) {
    const err = new Error(
      `${magic} header truncated (need ${headerEnd} B, have ${bytes.byteLength} B)`,
    );
    err.code = "HEADER_TRUNCATED";
    err.headerEnd = headerEnd;
    err.magic = magic;
    throw err;
  }
  const jsonText = UTF8_DECODER_FATAL.decode(bytes.subarray(16, headerEnd));
  const header = JSON.parse(jsonText);
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    throw new Error(`${magic} JSON header must be an object`);
  }
  const sections = normalizeSections(header.sections, magic);
  return { magic, headerLen, headerEnd, header, sections };
}

/**
 * Fail-closed full sectioned container parser.
 * Verifies every declared section lies in `[headerEnd, bytes.byteLength]`.
 */
export function parseSectionedContainer(input, expectedMagic = null) {
  const bytes = toUint8Array(input);
  const parsed = parseContainerHeader(bytes, expectedMagic);
  const { magic, headerEnd, sections } = parsed;

  const nonEmpty = [];
  for (const [name, sec] of Object.entries(sections)) {
    if (sec.offset < headerEnd) {
      throw new Error(
        `${magic} section '${name}' offset ${sec.offset} overlaps header (${headerEnd})`,
      );
    }
    if (sec.offset + sec.nbytes > bytes.byteLength) {
      throw new Error(
        `${magic} section '${name}' [${sec.offset}, ${sec.offset + sec.nbytes}) exceeds buffer (${bytes.byteLength})`,
      );
    }
    if (sec.nbytes > 0) nonEmpty.push([name, sec]);
  }
  nonEmpty.sort((a, b) => a[1].offset - b[1].offset || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (let i = 1; i < nonEmpty.length; i++) {
    const [prevName, prev] = nonEmpty[i - 1];
    const [curName, cur] = nonEmpty[i];
    if (prev.offset + prev.nbytes > cur.offset) {
      throw new Error(
        `${magic} overlapping sections '${prevName}' [${prev.offset}, ${prev.offset + prev.nbytes}) and '${curName}' [${cur.offset}, ${cur.offset + cur.nbytes})`,
      );
    }
  }

  function requireSection(name) {
    const sec = sections[name];
    if (!sec) {
      throw new Error(`${magic} missing required section '${name}'`);
    }
    return sec;
  }

  function sliceSection(name, expectedBytes = null) {
    const sec = requireSection(name);
    if (expectedBytes !== null && sec.nbytes !== expectedBytes) {
      throw new Error(
        `${magic} section '${name}' length ${sec.nbytes} != expected ${expectedBytes}`,
      );
    }
    return bytes.subarray(sec.offset, sec.offset + sec.nbytes);
  }

  function copySection(name, expectedBytes = null) {
    const sub = sliceSection(name, expectedBytes);
    const out = new Uint8Array(sub.byteLength);
    out.set(sub);
    return out;
  }

  function copyTypedSection(name, TypedArrayCtor, expectedCount = null, alignBytes = null) {
    const sec = requireSection(name);
    const elemSize = TypedArrayCtor.BYTES_PER_ELEMENT;
    if (alignBytes !== null && sec.offset % alignBytes !== 0) {
      throw new Error(
        `${magic} section '${name}' offset ${sec.offset} not aligned to ${alignBytes} B`,
      );
    }
    if (sec.nbytes % elemSize !== 0) {
      throw new Error(
        `${magic} section '${name}' length ${sec.nbytes} not divisible by ${elemSize}`,
      );
    }
    const count = sec.nbytes / elemSize;
    if (expectedCount !== null && count !== expectedCount) {
      throw new Error(
        `${magic} section '${name}' count ${count} != expected ${expectedCount}`,
      );
    }
    const copy = new Uint8Array(sec.nbytes);
    copy.set(bytes.subarray(sec.offset, sec.offset + sec.nbytes));
    return new TypedArrayCtor(copy.buffer, 0, count);
  }

  return {
    ...parsed,
    bytes,
    hasSection(name) {
      return Object.prototype.hasOwnProperty.call(sections, name);
    },
    requireSection,
    sliceSection,
    copySection,
    copyTypedSection,
  };
}

/**
 * Parses `ivf_rslm.meta.bin` (`FSRSLM01`) metadata and extracts cluster byte offset tables.
 */
export function parseIvfRslmMeta(input) {
  const container = parseSectionedContainer(input, MAGIC_IVF_RSLM);
  const { header } = container;
  const schema = String(header.schemaVersion ?? "");
  if (schema !== "1") {
    throw new Error(`Unsupported FSRSLM01 schemaVersion='${schema}'`);
  }
  const nlist = requireNonNegInt(header, "nlist", MAGIC_IVF_RSLM);
  const dim = requireNonNegInt(header, "dim", MAGIC_IVF_RSLM);
  const inputDim = header.inputDim != null ? requireNonNegInt(header, "inputDim", MAGIC_IVF_RSLM) : dim;
  const numDocs = requireNonNegInt(header, "numDocs", MAGIC_IVF_RSLM);
  const clustersBytes =
    header.clustersBytes != null ? requireNonNegInt(header, "clustersBytes", MAGIC_IVF_RSLM) : null;

  const clusterOffsets = container.copyTypedSection("cluster_offsets_u64", BigUint64Array, nlist + 1);
  const clusterSizes = container.copyTypedSection("cluster_sizes_u32", Uint32Array, nlist);

  if (clusterOffsets[0] !== 0n) {
    throw new Error(`FSRSLM01 cluster_offsets_u64[0] must be 0, got ${clusterOffsets[0]}`);
  }
  for (let i = 1; i <= nlist; i++) {
    if (clusterOffsets[i] < clusterOffsets[i - 1]) {
      throw new Error(`FSRSLM01 cluster_offsets_u64 not monotonic at index ${i}`);
    }
  }
  if (clustersBytes !== null && clusterOffsets[nlist] > BigInt(clustersBytes)) {
    throw new Error(
      `FSRSLM01 cluster_offsets_u64 end ${clusterOffsets[nlist]} exceeds clustersBytes=${clustersBytes}`,
    );
  }

  return {
    header,
    nlist,
    dim,
    inputDim,
    numDocs,
    codec: String(header.codec ?? ""),
    clustersBytes,
    clusterOffsets,
    clusterSizes,
  };
}

/**
 * Parses `sparse.meta.bin` (`FSBM0002`, `FSBM0003`, or `FSSP0002`) metadata and extracts `term_df_u32`,
 * Wave 3A `postingLayout`/`valCodec`, optional `doc_id_perm_u32`, and optional `mean_dw_u8`
 * stats for `FSSP0002` `SPARSEUP-Doc`.
 */
export function parseSparseMeta(input) {
  const container = parseSectionedContainer(input, [MAGIC_BM25, MAGIC_BM25_CORPUS, MAGIC_SPARSE]);
  const { magic, header } = container;
  const isCorpus = magic === MAGIC_BM25_CORPUS;
  const kind = isCorpus ? "fsbm0003" : magic === MAGIC_BM25 ? "fsbm0002" : "fssp0002";
  if (kind !== "fssp0002") {
    const hasCorpus = container.hasSection("corpus_stats_json");
    if (isCorpus !== hasCorpus) {
      throw new Error("FSBM0003 magic and corpus_stats_json section must appear together");
    }
    const expectedSchema = isCorpus ? "3" : "2";
    if (
      header.schemaVersion !== undefined &&
      String(header.schemaVersion) !== expectedSchema
    ) {
      throw new Error(
        `${magic} invalid schemaVersion='${String(header.schemaVersion)}' (expected '${expectedSchema}')`,
      );
    }
  }
  const numDocs = requireNonNegInt(header, "numDocs", magic);
  const vocabSize = requireNonNegInt(header, "vocabSize", magic);
  const termDf = container.copyTypedSection("term_df_u32", Uint32Array, vocabSize);
  for (let tid = 0; tid < vocabSize; tid++) {
    if (termDf[tid] > numDocs) {
      throw new Error(`${magic} term_df_u32[${tid}]=${termDf[tid]} exceeds numDocs=${numDocs}`);
    }
  }

  const postingLayout = header.postingLayout === undefined ? "split" : String(header.postingLayout);
  if (postingLayout !== "split" && postingLayout !== "interleaved") {
    throw new Error(`${magic} unsupported postingLayout='${postingLayout}'`);
  }
  const valCodec = header.valCodec === undefined ? "tf_optpfd" : String(header.valCodec);
  if (!VALID_FSBM2_VAL_CODECS.has(valCodec)) {
    throw new Error(`${magic} unsupported valCodec='${valCodec}'`);
  }
  if (kind === "fssp0002" && (postingLayout !== "split" || valCodec !== "tf_optpfd")) {
    throw new Error(
      `${magic} only supports split/tf_optpfd, got ${postingLayout}/${valCodec}`,
    );
  }
  if (postingLayout === "split" && valCodec !== "tf_optpfd") {
    throw new Error(`${magic} postingLayout='split' requires valCodec='tf_optpfd', got '${valCodec}'`);
  }
  const blockSize =
    header.blockSize !== undefined ? requireNonNegInt(header, "blockSize", magic) : 128;
  if (blockSize < 16 || blockSize > 128 || (blockSize & 1) !== 0) {
    throw new Error(`${magic} blockSize must be an even integer in 16..=128, got ${blockSize}`);
  }

  let docIdPerm = null;
  if (container.hasSection("doc_id_perm_u32") && container.requireSection("doc_id_perm_u32").nbytes > 0) {
    const perm = container.copyTypedSection("doc_id_perm_u32", Uint32Array, numDocs);
    const seen = new Uint8Array(numDocs);
    for (let i = 0; i < numDocs; i++) {
      const ext = perm[i];
      if (ext >= numDocs) {
        throw new Error(`${magic} doc_id_perm_u32[${i}]=${ext} out of bounds (numDocs=${numDocs})`);
      }
      if (seen[ext] !== 0) {
        throw new Error(`${magic} duplicate doc_id_perm_u32 target ${ext}`);
      }
      seen[ext] = 1;
    }
    docIdPerm = perm;
  }

  let meanDwU8 = null;
  let meanDwScale = 1.0;
  if (container.hasSection("mean_dw_u8")) {
    meanDwU8 = container.copySection("mean_dw_u8", vocabSize);
    if (typeof header.meanDwScale === "number" && Number.isFinite(header.meanDwScale)) {
      meanDwScale = header.meanDwScale;
    }
  }

  let scoringDocs = numDocs;
  let corpusDf = null;
  const isCorpusIdf = kind === "fsbm0003";
  if (isCorpusIdf) {
    const csRaw = UTF8_DECODER_FATAL.decode(container.sliceSection("corpus_stats_json"));
    const cs = JSON.parse(csRaw);
    if (
      !cs ||
      typeof cs !== "object" ||
      Array.isArray(cs) ||
      !Number.isSafeInteger(cs.num_docs) ||
      cs.num_docs < numDocs ||
      typeof cs.avgdl !== "number" ||
      !Number.isFinite(cs.avgdl) ||
      cs.avgdl < 0 ||
      cs.avgdl !== Number(header.avgdl) ||
      !cs.df ||
      typeof cs.df !== "object" ||
      Array.isArray(cs.df)
    ) {
      throw new Error("FSBM0003 invalid corpus_stats_json");
    }
    scoringDocs = cs.num_docs;
    const outside = scoringDocs - numDocs;
    const vocabOffsets = container.copyTypedSection("vocab_offsets_u32", Uint32Array, vocabSize + 1);
    const vocabUtf8 = container.sliceSection("vocab_utf8");
    if (vocabOffsets[0] !== 0 || vocabOffsets[vocabSize] > vocabUtf8.byteLength) {
      throw new Error("FSBM0003 vocab_offsets_u32 out of bounds");
    }
    corpusDf = new Float64Array(vocabSize);
    const localTerms = new Set();
    for (let tid = 0; tid < vocabSize; tid++) {
      if (vocabOffsets[tid + 1] < vocabOffsets[tid]) {
        throw new Error(`FSBM0003 vocab_offsets_u32 not monotonic at ${tid + 1}`);
      }
      const word = UTF8_DECODER_FATAL.decode(
        vocabUtf8.subarray(vocabOffsets[tid], vocabOffsets[tid + 1]),
      );
      localTerms.add(word);
      const ldf = termDf[tid];
      const cDf = Object.prototype.hasOwnProperty.call(cs.df, word) ? cs.df[word] : 0;
      if (!Number.isSafeInteger(cDf) || cDf < ldf || cDf - ldf > outside) {
        throw new Error("FSBM0003 corpus_stats_json disagrees with shard term_df");
      }
      corpusDf[tid] = cDf;
    }
    for (const [term, cDf] of Object.entries(cs.df)) {
      if (!Number.isSafeInteger(cDf) || cDf <= 0 || cDf > scoringDocs) {
        throw new Error(`FSBM0003 invalid corpus_stats_json df for '${term}'`);
      }
      if (cDf > outside && !localTerms.has(term)) {
        throw new Error("FSBM0003 corpus_stats_json disagrees with shard vocabulary");
      }
    }
  }

  return {
    magic,
    kind,
    isCorpusIdf,
    scoringDocs,
    corpusDf,
    header,
    numDocs,
    vocabSize,
    wirePlane: String(header.wirePlane ?? ""),
    postingLayout,
    valCodec,
    interleaved: postingLayout === "interleaved",
    blockSize,
    docIdPerm,
    hasDocIdPerm: docIdPerm !== null,
    termDf,
    meanDwU8,
    meanDwScale,
  };
}

/**
 * Builds the 5-byte RFC-1951 stored-block header (`BFINAL=0, BTYPE=00`) + preset dictionary
 * so WHATWG `DecompressionStream("deflate-raw")` decodes `zlib(wbits=-15, zdict=...)` with 0 B WASM.
 */
export function buildRfc1951StoredBlockPrefix(zdictInput) {
  const zdict = toUint8Array(zdictInput);
  const n = zdict.byteLength;
  if (n < 1 || n > MAX_ZDICT_BYTES) {
    throw new RangeError(`Invalid zdict length: ${n} (must be 1..${MAX_ZDICT_BYTES})`);
  }
  const nlen = (~n) & 0xffff;
  const prefix = new Uint8Array(5 + n);
  prefix[0] = 0x00; // BFINAL=0, BTYPE=00 (uncompressed stored block)
  prefix[1] = n & 0xff;
  prefix[2] = (n >>> 8) & 0xff;
  prefix[3] = nlen & 0xff;
  prefix[4] = (nlen >>> 8) & 0xff;
  prefix.set(zdict, 5);
  return prefix;
}

/**
 * Parses `FSTX0001` v1/v2 text metadata (split `text.meta.bin` or single-file `FSTX0001`).
 * Supports `u64`, `chunked_u32_u16` (with lossless `0xFFFF` escape into optional
 * `frame_lens_overflow_u32`), `pgm_range` (exact-int SoA spline + 24 B self-delimiting framing),
 * and `paged_u64` (0 B offset table in `text.meta.bin` + external 4 KiB paged `text.offsets.bin`),
 * `doc_id_perm_u32` inverse lookup, `deflate-raw-zdict` `zdict_32k`, and `frameChecksum`.
 */
export function parseTextMeta(input) {
  const container = parseSectionedContainer(input, MAGIC_TEXT);
  const { header, sections } = container;
  const schemaVersion = String(header.schemaVersion ?? "");
  if (schemaVersion !== "1" && schemaVersion !== "2") {
    throw new Error(`Unsupported FSTX0001 schemaVersion='${schemaVersion}'`);
  }
  const frameCodec = String(header.frameCodec ?? "");
  if (frameCodec !== "deflate-raw" && frameCodec !== "deflate-raw-zdict") {
    throw new Error(
      `Unsupported browser FSTX0001 frameCodec='${frameCodec}' (expected deflate-raw or deflate-raw-zdict)`,
    );
  }
  if (schemaVersion === "1" && frameCodec === "deflate-raw-zdict") {
    throw new Error("FSTX0001 schemaVersion='1' does not allow frameCodec='deflate-raw-zdict'");
  }
  const docsPerFrame = requireNonNegInt(header, "docsPerFrame", MAGIC_TEXT);
  if (docsPerFrame <= 0) {
    throw new Error(`FSTX0001 docsPerFrame must be > 0, got ${docsPerFrame}`);
  }
  const numDocs = requireNonNegInt(header, "numDocs", MAGIC_TEXT);
  const numFrames = requireNonNegInt(header, "numFrames", MAGIC_TEXT);
  const expectedFrames = numDocs > 0 ? Math.ceil(numDocs / docsPerFrame) : 0;
  if (numFrames !== expectedFrames) {
    throw new Error(`FSTX0001 numFrames=${numFrames} != expected ${expectedFrames}`);
  }

  const offsetEncoding = String(header.offsetEncoding ?? "u64");
  const chunkFrames = header.chunkFrames != null ? requireNonNegInt(header, "chunkFrames", MAGIC_TEXT) : 64;
  if (
    offsetEncoding !== "u64" &&
    offsetEncoding !== "chunked_u32_u16" &&
    offsetEncoding !== "pgm_range" &&
    offsetEncoding !== "paged_u64"
  ) {
    throw new Error(`Unsupported FSTX0001 offsetEncoding='${offsetEncoding}'`);
  }
  if (schemaVersion === "1" && offsetEncoding !== "u64") {
    throw new Error(`FSTX0001 schemaVersion='1' does not allow offsetEncoding='${offsetEncoding}'`);
  }
  if (offsetEncoding === "chunked_u32_u16" && chunkFrames <= 0) {
    throw new Error(`FSTX0001 chunkFrames must be > 0, got ${chunkFrames}`);
  }

  const rawFrameChecksum = header.frameChecksum;
  let frameChecksum = null;
  if (rawFrameChecksum !== undefined && rawFrameChecksum !== null) {
    if (
      typeof rawFrameChecksum !== "string" ||
      (rawFrameChecksum !== "crc32" &&
        rawFrameChecksum !== "crc32_inline" &&
        rawFrameChecksum !== "pgm_post_inflate_crc32c" &&
        rawFrameChecksum !== "pgm_post_inflate_siphash")
    ) {
      throw new Error(`Unsupported FSTX0001 frameChecksum='${String(rawFrameChecksum)}'`);
    }
    frameChecksum = rawFrameChecksum;
  }
  if (schemaVersion === "1" && frameChecksum !== null && frameChecksum !== "crc32") {
    throw new Error(`FSTX0001 schemaVersion='1' does not allow frameChecksum='${frameChecksum}'`);
  }
  if (offsetEncoding === "pgm_range") {
    if (
      frameChecksum !== "pgm_post_inflate_crc32c" &&
      frameChecksum !== "pgm_post_inflate_siphash"
    ) {
      throw new Error(
        `FSTX0001 offsetEncoding='pgm_range' requires frameChecksum='pgm_post_inflate_crc32c' or 'pgm_post_inflate_siphash', got '${String(frameChecksum)}'`,
      );
    }
    for (const forbidden of [
      "frame_crc32_u32",
      "frame_offsets_u64",
      "chunk_base_u64",
      "frame_lens_u16",
      "frame_lens_overflow_u32",
    ]) {
      if (container.hasSection(forbidden)) {
        throw new Error(`FSTX0001 unexpected section '${forbidden}' with offsetEncoding='pgm_range'`);
      }
    }
  } else {
    if (
      frameChecksum === "pgm_post_inflate_crc32c" ||
      frameChecksum === "pgm_post_inflate_siphash"
    ) {
      throw new Error(
        `FSTX0001 frameChecksum='${frameChecksum}' is only valid with offsetEncoding='pgm_range'`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(header, "frameSipHashKeyHex")) {
      throw new Error(
        `FSTX0001 unexpected header 'frameSipHashKeyHex' with offsetEncoding='${offsetEncoding}'`,
      );
    }
  }
  if (frameChecksum === "crc32" && !container.hasSection("frame_crc32_u32")) {
    throw new Error("FSTX0001 missing required section 'frame_crc32_u32'");
  }
  if (frameChecksum === "crc32_inline" && container.hasSection("frame_crc32_u32")) {
    throw new Error("FSTX0001 unexpected section 'frame_crc32_u32' with frameChecksum='crc32_inline'");
  }
  const hasDictCrc32 = Object.prototype.hasOwnProperty.call(header, "dictCrc32");
  const expectedDictCrc32 = hasDictCrc32 ? requireNonNegInt(header, "dictCrc32", MAGIC_TEXT) : null;
  if (expectedDictCrc32 !== null && expectedDictCrc32 > 0xffffffff) {
    throw new Error(`FSTX0001 invalid dictCrc32=${expectedDictCrc32}`);
  }
  if (
    (frameChecksum === "crc32_inline" ||
      frameChecksum === "pgm_post_inflate_crc32c" ||
      frameChecksum === "pgm_post_inflate_siphash") &&
    frameCodec === "deflate-raw-zdict" &&
    expectedDictCrc32 === null
  ) {
    throw new Error(
      `FSTX0001 frameChecksum='${frameChecksum}' with deflate-raw-zdict requires dictCrc32`,
    );
  }

  const isExternal = typeof header.framesExternal === "string" && header.framesExternal.length > 0;
  const framesBaseOffset = isExternal
    ? 0n
    : BigInt(container.requireSection("frames").offset);
  const framesBaseOffsetNum = Number(framesBaseOffset);
  const totalFramesBytes = isExternal
    ? requireNonNegInt(header, "externalFramesBytes", MAGIC_TEXT)
    : container.requireSection("frames").nbytes;

  let frameOffsets = null;
  let chunkBase = null;
  let frameLens = null;
  let frameLensOverflow = null;
  let overflowFrameIds = null;
  let lastOffset = 0n;

  // PGM-Range state
  let pgmShift = null;
  let pgmEpsBytes = null;
  let lCapBytes = null;
  let oooSectionOffset = null;
  let frameSyncMagicU64 = null;
  let magicLo32 = null;
  let magicHi32 = null;
  let frameSipHashKeyBytes = null;
  let pgmF0 = null;
  let pgmIntercept = null;
  let pgmSlopeLo32 = null;
  let pgmSlopeHi16 = null;

  // Paged-u64 state
  let offsetPageBytes = null;
  let offsetsExternal = null;
  let externalOffsetsBytes = null;

  if (offsetEncoding === "u64") {
    if (container.hasSection("frame_lens_overflow_u32")) {
      throw new Error("FSTX0001 unexpected section 'frame_lens_overflow_u32' with offsetEncoding='u64'");
    }
    frameOffsets = container.copyTypedSection("frame_offsets_u64", BigUint64Array, numFrames + 1);
    if (frameOffsets[0] !== 0n) {
      throw new Error(`FSTX0001 frame_offsets_u64[0] must be 0, got ${frameOffsets[0]}`);
    }
    for (let i = 1; i <= numFrames; i++) {
      if (frameOffsets[i] < frameOffsets[i - 1]) {
        throw new Error(`FSTX0001 frame_offsets_u64 not monotonic at index ${i}`);
      }
      if (frameChecksum === "crc32_inline" && frameOffsets[i] - frameOffsets[i - 1] < BigInt(INLINE_CRC32_HEADER_BYTES)) {
        throw new Error(
          `FSTX0001 corrupt inline-CRC frame ${i - 1} length ${frameOffsets[i] - frameOffsets[i - 1]} (< ${INLINE_CRC32_HEADER_BYTES} B)`,
        );
      }
    }
    lastOffset = frameOffsets[numFrames];
  } else if (offsetEncoding === "chunked_u32_u16") {
    const numChunks = numFrames > 0 ? Math.ceil(numFrames / chunkFrames) : 0;
    chunkBase = container.copyTypedSection("chunk_base_u64", BigUint64Array, numChunks + 1);
    frameLens = container.copyTypedSection("frame_lens_u16", Uint16Array, numFrames);
    if (container.hasSection("frame_lens_overflow_u32")) {
      frameLensOverflow = container.copyTypedSection("frame_lens_overflow_u32", Uint32Array);
    }
    if (chunkBase[0] !== 0n) {
      throw new Error(`FSTX0001 chunk_base_u64[0] must be 0, got ${chunkBase[0]}`);
    }
    if (frameLensOverflow !== null && frameLensOverflow.length > 0) {
      overflowFrameIds = new Uint32Array(frameLensOverflow.length);
    }
    let ovCursor = 0;
    for (let ci = 0; ci < numChunks; ci++) {
      const s0 = ci * chunkFrames;
      const s1 = Math.min(numFrames, s0 + chunkFrames);
      let acc = chunkBase[ci];
      for (let fi = s0; fi < s1; fi++) {
        let trueLen = frameLens[fi];
        if (trueLen === FRAME_LEN_U16_OVERFLOW_SENTINEL) {
          if (frameLensOverflow === null || ovCursor >= frameLensOverflow.length) {
            throw new Error(
              `FSTX0001 truncated or missing frame_lens_overflow_u32 at frame ${fi}`,
            );
          }
          trueLen = frameLensOverflow[ovCursor];
          if (trueLen < FRAME_LEN_U16_OVERFLOW_SENTINEL) {
            throw new Error(
              `FSTX0001 corrupt frame_lens_overflow_u32[${ovCursor}]=${trueLen} (< ${FRAME_LEN_U16_OVERFLOW_SENTINEL})`,
            );
          }
          overflowFrameIds[ovCursor] = fi;
          ovCursor++;
        }
        if (frameChecksum === "crc32_inline" && trueLen < INLINE_CRC32_HEADER_BYTES) {
          throw new Error(
            `FSTX0001 corrupt inline-CRC frame ${fi} length ${trueLen} (< ${INLINE_CRC32_HEADER_BYTES} B)`,
          );
        }
        acc += BigInt(trueLen);
        if (acc > 0xffffffffffffffffn) {
          throw new Error(`FSTX0001 chunk_base_u64 cumulative offset overflow at chunk ${ci}`);
        }
      }
      if (acc !== chunkBase[ci + 1]) {
        throw new Error(
          `FSTX0001 corrupt chunk_base_u64 at chunk ${ci}: cumulative ${acc} != ${chunkBase[ci + 1]}`,
        );
      }
    }
    const declaredOverflow = frameLensOverflow !== null ? frameLensOverflow.length : 0;
    if (ovCursor !== declaredOverflow) {
      throw new Error(
        `FSTX0001 frame_lens_overflow_u32 length ${declaredOverflow} != sentinel count ${ovCursor}`,
      );
    }
    if (ovCursor === 0) {
      frameLensOverflow = null;
      overflowFrameIds = null;
    }
    lastOffset = chunkBase[numChunks];
  } else if (offsetEncoding === "pgm_range") {
    if (header.pgmShift !== PGM_DEFAULT_SLOPE_SHIFT) {
      throw new Error(
        `FSTX0001 unsupported pgmShift=${String(header.pgmShift)} (expected ${PGM_DEFAULT_SLOPE_SHIFT})`,
      );
    }
    pgmShift = PGM_DEFAULT_SLOPE_SHIFT;
    pgmEpsBytes = requireNonNegInt(header, "pgmEpsBytes", MAGIC_TEXT);
    lCapBytes = requireNonNegInt(header, "lCapBytes", MAGIC_TEXT);
    if (lCapBytes < 64) {
      throw new Error(`FSTX0001 lCapBytes must be >= 64, got ${lCapBytes}`);
    }
    oooSectionOffset = requireNonNegInt(header, "oooSectionOffset", MAGIC_TEXT);
    if (oooSectionOffset > totalFramesBytes) {
      throw new Error(
        `FSTX0001 oooSectionOffset=${oooSectionOffset} exceeds totalFramesBytes=${totalFramesBytes}`,
      );
    }
    const magicParsed = parseU64HexHalves(header.frameSyncMagicU64, "FSTX0001.frameSyncMagicU64");
    const magicB0 = magicParsed.lo32 & 0xff;
    const magicB1 = (magicParsed.lo32 >>> 8) & 0xff;
    if (magicB0 < 0xf5 || magicB1 > 0x7f) {
      throw new Error(
        "FSTX0001 frameSyncMagicU64 must have LE byte 0 in 0xF5..0xFF and byte 1 in 0x00..0x7F",
      );
    }
    frameSyncMagicU64 = header.frameSyncMagicU64;
    magicLo32 = magicParsed.lo32;
    magicHi32 = magicParsed.hi32;

    if (frameChecksum === "pgm_post_inflate_siphash") {
      frameSipHashKeyBytes = parseHexBytes16(
        header.frameSipHashKeyHex,
        "FSTX0001.frameSipHashKeyHex",
      );
    } else if (Object.prototype.hasOwnProperty.call(header, "frameSipHashKeyHex")) {
      throw new Error(
        `FSTX0001 unexpected header 'frameSipHashKeyHex' with frameChecksum='${frameChecksum}'`,
      );
    }

    pgmF0 = container.copyTypedSection("pgm_f0_u32", Uint32Array);
    const numSegs = pgmF0.length;
    if (numFrames === 0) {
      if (numSegs !== 0) {
        throw new Error(`FSTX0001 empty pgm_range must have 0 segments, got ${numSegs}`);
      }
    } else {
      if (numSegs === 0) {
        throw new Error(`FSTX0001 non-empty pgm_range (numFrames=${numFrames}) has 0 segments`);
      }
      if (pgmF0[0] !== 0) {
        throw new Error(`FSTX0001 pgm_f0_u32[0] must be 0, got ${pgmF0[0]}`);
      }
      for (let i = 1; i < numSegs; i++) {
        if (pgmF0[i] <= pgmF0[i - 1]) {
          throw new Error(`FSTX0001 pgm_f0_u32 not strictly increasing at index ${i}`);
        }
      }
      if (pgmF0[numSegs - 1] >= numFrames) {
        throw new Error(
          `FSTX0001 pgm_f0_u32[-1]=${pgmF0[numSegs - 1]} >= numFrames=${numFrames}`,
        );
      }
    }

    const bSlice = container.sliceSection("pgm_intercept_i64", numSegs * 8);
    const bView = new DataView(bSlice.buffer, bSlice.byteOffset, bSlice.byteLength);
    pgmIntercept = new Float64Array(numSegs);
    for (let i = 0; i < numSegs; i++) {
      const bVal = readI64SafeNumber(bView, i * 8, `pgm_intercept_i64[${i}]`);
      if (Math.abs(bVal) > PGM_MAX_ABS_INTERCEPT) {
        throw new RangeError(
          `FSTX0001 pgm_intercept_i64[${i}]=${bVal} exceeds |b| <= ${PGM_MAX_ABS_INTERCEPT}`,
        );
      }
      pgmIntercept[i] = bVal;
    }

    const mSlice = container.sliceSection("pgm_slope_q_u64", numSegs * 8);
    const mView = new DataView(mSlice.buffer, mSlice.byteOffset, mSlice.byteLength);
    pgmSlopeLo32 = new Uint32Array(numSegs);
    pgmSlopeHi16 = new Uint16Array(numSegs);
    for (let i = 0; i < numSegs; i++) {
      const lo32 = mView.getUint32(i * 8, true);
      const hi32 = mView.getUint32(i * 8 + 4, true);
      if (hi32 > 0xffff) {
        throw new RangeError(
          `FSTX0001 pgm_slope_q_u64[${i}] exceeds strict bound < 2^48 (hi32=${hi32})`,
        );
      }
      pgmSlopeLo32[i] = lo32;
      pgmSlopeHi16[i] = hi32;
    }
    lastOffset = BigInt(oooSectionOffset);
  } else {
    // offsetEncoding === "paged_u64"
    for (const forbidden of [
      "frame_offsets_u64",
      "chunk_base_u64",
      "frame_lens_u16",
      "frame_lens_overflow_u32",
      "pgm_f0_u32",
      "pgm_intercept_i64",
      "pgm_slope_q_u64",
    ]) {
      if (container.hasSection(forbidden)) {
        throw new Error(`FSTX0001 unexpected section '${forbidden}' with offsetEncoding='paged_u64'`);
      }
    }
    offsetPageBytes = requireNonNegInt(header, "offsetPageBytes", MAGIC_TEXT);
    if (offsetPageBytes <= 0 || offsetPageBytes % 8 !== 0) {
      throw new Error(
        `FSTX0001 offsetPageBytes must be a positive multiple of 8, got ${offsetPageBytes}`,
      );
    }
    if (
      typeof header.offsetsExternal !== "string" ||
      header.offsetsExternal.length === 0 ||
      header.offsetsExternal.includes("/") ||
      header.offsetsExternal.includes("\\") ||
      header.offsetsExternal === "." ||
      header.offsetsExternal === ".."
    ) {
      throw new Error(`FSTX0001 invalid offsetsExternal='${String(header.offsetsExternal)}'`);
    }
    offsetsExternal = header.offsetsExternal;
    externalOffsetsBytes = requireNonNegInt(header, "externalOffsetsBytes", MAGIC_TEXT);
    if (externalOffsetsBytes !== (numFrames + 1) * 8) {
      throw new Error(
        `FSTX0001 externalOffsetsBytes=${externalOffsetsBytes} != expected ${(numFrames + 1) * 8}`,
      );
    }
    lastOffset = 0n;
  }

  if (lastOffset > BigInt(totalFramesBytes)) {
    throw new Error(
      `FSTX0001 frame end offset ${lastOffset} exceeds frames byte length ${totalFramesBytes}`,
    );
  }

  const frameCrc32 =
    frameChecksum === "crc32"
      ? container.copyTypedSection("frame_crc32_u32", Uint32Array, numFrames)
      : null;

  let docIdPerm = null;
  let extToInt = null;
  if (container.hasSection("doc_id_perm_u32")) {
    const perm = container.copyTypedSection("doc_id_perm_u32", Uint32Array, numDocs);
    extToInt = new Uint32Array(numDocs);
    extToInt.fill(0xffffffff);
    for (let i = 0; i < numDocs; i++) {
      const ext = perm[i];
      if (ext >= numDocs) {
        throw new Error(`FSTX0001 doc_id_perm_u32[${i}]=${ext} out of bounds (numDocs=${numDocs})`);
      }
      if (extToInt[ext] !== 0xffffffff) {
        throw new Error(`FSTX0001 duplicate doc_id_perm_u32 target ${ext}`);
      }
      extToInt[ext] = i;
    }
    docIdPerm = perm;
  }

  let zdict = null;
  let storedBlockPrefix = null;
  let dictBytes = 0;
  if (frameCodec === "deflate-raw-zdict") {
    if (header.dictSection !== undefined && header.dictSection !== "zdict_32k") {
      throw new Error(
        `FSTX0001 unsupported dictSection='${header.dictSection}' (expected 'zdict_32k')`,
      );
    }
    const dictSection = "zdict_32k";
    dictBytes = requireNonNegInt(header, "dictBytes", MAGIC_TEXT);
    if (dictBytes < 1 || dictBytes > MAX_ZDICT_BYTES) {
      throw new Error(`FSTX0001 invalid dictBytes=${dictBytes}`);
    }
    zdict = container.copySection(dictSection, dictBytes);
    if (expectedDictCrc32 !== null && ieeeCrc32(zdict) !== expectedDictCrc32) {
      throw new Error("FSTX0001 zdict_32k checksum mismatch");
    }
    storedBlockPrefix = buildRfc1951StoredBlockPrefix(zdict);
  }

  function pgmPredictOffset(frameIdx) {
    if (offsetEncoding !== "pgm_range" || pgmF0 === null) {
      throw new Error(
        `FSTX0001 pgmPredictOffset() requires offsetEncoding='pgm_range', got '${offsetEncoding}'`,
      );
    }
    if (!Number.isInteger(frameIdx) || frameIdx < 0 || frameIdx >= numFrames) {
      throw new RangeError(`FSTX0001 frameIdx=${frameIdx} out of range (numFrames=${numFrames})`);
    }
    const seg = upperBoundU32(pgmF0, frameIdx) - 1;
    const dx = frameIdx - pgmF0[seg];
    const delta = pgmSplitMulRshift24(pgmSlopeLo32[seg], pgmSlopeHi16[seg], dx);
    const pred = pgmIntercept[seg] + delta;
    if (!Number.isSafeInteger(pred)) {
      throw new RangeError(`FSTX0001 PGM predicted offset exceeds MAX_SAFE_INTEGER at frame ${frameIdx}`);
    }
    return pred;
  }

  function pgmFrameWindow(frameIdx) {
    if (offsetEncoding !== "pgm_range") {
      throw new Error(
        `FSTX0001 pgmFrameWindow() requires offsetEncoding='pgm_range', got '${offsetEncoding}'`,
      );
    }
    const pred = pgmPredictOffset(frameIdx);
    const relStart = Math.min(oooSectionOffset, Math.max(0, pred - pgmEpsBytes));
    const relEnd = Math.max(relStart, Math.min(oooSectionOffset, pred + pgmEpsBytes + lCapBytes));
    const start = framesBaseOffsetNum + relStart;
    const end = framesBaseOffsetNum + relEnd;
    if (!Number.isSafeInteger(end)) {
      throw new RangeError(`FSTX0001 PGM frame window exceeds MAX_SAFE_INTEGER at frame ${frameIdx}`);
    }
    return { start, end, pred, relStart, relEnd };
  }

  function offsetPageRange(frameIdx) {
    if (offsetEncoding !== "paged_u64") {
      throw new Error(
        `FSTX0001 offsetPageRange() requires offsetEncoding='paged_u64', got '${offsetEncoding}'`,
      );
    }
    if (!Number.isInteger(frameIdx) || frameIdx < 0 || frameIdx >= numFrames) {
      throw new RangeError(`FSTX0001 frameIdx=${frameIdx} out of range (numFrames=${numFrames})`);
    }
    const bytePos = frameIdx * 8;
    const pageIdx = Math.floor(bytePos / offsetPageBytes);
    const start = pageIdx * offsetPageBytes;
    const end = Math.min(externalOffsetsBytes, (pageIdx + 1) * offsetPageBytes + 8);
    return { pageIdx, start, end, entryOffsetInPage: bytePos - start };
  }

  function frameByteRange(frameIdx) {
    if (offsetEncoding === "pgm_range") {
      throw new Error(
        "FSTX0001 offsetEncoding='pgm_range' does not support frameByteRange(); use pgmFrameWindow() and scanPgmFrameWindow()",
      );
    }
    if (offsetEncoding === "paged_u64") {
      throw new Error(
        "FSTX0001 offsetEncoding='paged_u64' does not support frameByteRange(); use offsetPageRange() to fetch the external offsets page",
      );
    }
    if (!Number.isInteger(frameIdx) || frameIdx < 0 || frameIdx >= numFrames) {
      throw new RangeError(`FSTX0001 frameIdx=${frameIdx} out of range (numFrames=${numFrames})`);
    }
    let relStart;
    let relEnd;
    if (frameOffsets !== null) {
      relStart = frameOffsets[frameIdx];
      relEnd = frameOffsets[frameIdx + 1];
    } else {
      const ci = Math.floor(frameIdx / chunkFrames);
      const s0 = ci * chunkFrames;
      let acc = chunkBase[ci];
      let ovIdx = overflowFrameIds !== null ? lowerBoundU32(overflowFrameIds, s0) : 0;
      for (let f = s0; f < frameIdx; f++) {
        const rawLen = frameLens[f];
        const trueLen =
          rawLen === FRAME_LEN_U16_OVERFLOW_SENTINEL ? frameLensOverflow[ovIdx++] : rawLen;
        acc += BigInt(trueLen);
      }
      relStart = acc;
      const targetRawLen = frameLens[frameIdx];
      const targetTrueLen =
        targetRawLen === FRAME_LEN_U16_OVERFLOW_SENTINEL
          ? frameLensOverflow[ovIdx]
          : targetRawLen;
      relEnd = acc + BigInt(targetTrueLen);
    }
    const absStart = framesBaseOffset + relStart;
    const absEnd = framesBaseOffset + relEnd;
    if (absEnd > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`FSTX0001 frame ${frameIdx} byte offset exceeds MAX_SAFE_INTEGER`);
    }
    return { start: Number(absStart), end: Number(absEnd) };
  }

  function docInternalLocation(extDocId) {
    if (!Number.isInteger(extDocId) || extDocId < 0 || extDocId >= numDocs) {
      throw new RangeError(`FSTX0001 docId=${extDocId} out of range (numDocs=${numDocs})`);
    }
    const internalPos = extToInt ? extToInt[extDocId] : extDocId;
    const frameIdx = Math.floor(internalPos / docsPerFrame);
    const slot = internalPos % docsPerFrame;
    const expectedFrameDocs = Math.min(docsPerFrame, numDocs - frameIdx * docsPerFrame);
    return { internalPos, frameIdx, slot, expectedFrameDocs };
  }

  function docFrameLocation(extDocId) {
    const loc = docInternalLocation(extDocId);
    const { start, end } = frameByteRange(loc.frameIdx);
    return { ...loc, start, end };
  }

  return {
    header,
    schemaVersion,
    frameCodec,
    docsPerFrame,
    numDocs,
    numFrames,
    offsetEncoding,
    chunkFrames,
    frameChecksum,
    frameCrc32,
    inlineFrameCrc32: frameChecksum === "crc32_inline",
    overflowFrameCount: frameLensOverflow !== null ? frameLensOverflow.length : 0,
    pgmShift,
    pgmEpsBytes,
    lCapBytes,
    oooSectionOffset,
    frameSyncMagicU64,
    magicLo32,
    magicHi32,
    frameSipHashKeyBytes,
    pgmSegmentCount: pgmF0 !== null ? pgmF0.length : 0,
    pgmMetaBytes: pgmF0 !== null ? pgmF0.length * 20 : 0,
    offsetPageBytes,
    offsetsExternal,
    externalOffsetsBytes,
    isExternal,
    framesBaseOffset: framesBaseOffsetNum,
    totalFramesBytes,
    docIdPerm,
    hasDocIdPerm: docIdPerm !== null,
    extToInt,
    zdict,
    dictBytes,
    storedBlockPrefix,
    hasInlineFrames: !isExternal && sections.frames != null && sections.frames.nbytes > 0,
    frameByteRange,
    pgmPredictOffset,
    pgmFrameWindow,
    offsetPageRange,
    docInternalLocation,
    docFrameLocation,
  };
}

/**
 * Inspects an `RFVP0001` `.vpack v3` header and plans streaming Split-OSQ-4b loading
 * (Case 1 streaming-ordered vs Case 2 relocated metadata synthesis).
 */
export function planStreamingSplitOsq(header, headerEnd = 16) {
  if (!header || typeof header !== "object") {
    return { canStream: false, reason: "Missing RFVP0001 header" };
  }
  if (!Number.isSafeInteger(headerEnd) || headerEnd < 16) {
    return { canStream: false, reason: `Invalid RFVP0001 headerEnd=${headerEnd}` };
  }
  if (String(header.schemaVersion ?? "") !== "3") {
    return { canStream: false, reason: "Not vpack schemaVersion 3" };
  }
  if (header.codec !== "osq_4b") {
    return { canStream: false, reason: `Codec '${header.codec}' is not osq_4b` };
  }
  if (header.osqCodeLayout && header.osqCodeLayout !== "nibble_packed") {
    return { canStream: false, reason: `Unsupported osqCodeLayout '${header.osqCodeLayout}'` };
  }
  if (header.multiVector === true) {
    return { canStream: false, reason: "Streaming Split-OSQ-4b does not support multiVector packs" };
  }
  if (header.ridLayout != null && header.ridLayout !== "identity") {
    return { canStream: false, reason: `Streaming Split-OSQ-4b requires identity ridLayout, got '${header.ridLayout}'` };
  }
  if (header.hasRerankFp16 === true) {
    return { canStream: false, reason: "Streaming Split-OSQ-4b cannot retain inline rerank_fp16" };
  }
  const sections = normalizeSections(header.sections, MAGIC_VPACK);
  if (sections.rerank_fp16 || sections.rerank_f16) {
    return { canStream: false, reason: "Streaming Split-OSQ-4b cannot retain inline rerank section" };
  }
  if (!sections.codes || !sections.mu_f32 || !sections.scale_bias_f16) {
    return { canStream: false, reason: "Missing required osq_4b sections (codes/mu_f32/scale_bias_f16)" };
  }

  const metaSectionNames = ["mu_f32", "scale_bias_f16"];
  if (header.pcaProjection && typeof header.pcaProjection === "object") {
    const meanName = header.pcaProjection.meanSection || "pca_mean_f32";
    const projName =
      header.pcaProjection.matrixSection || header.pcaProjection.projSection || "pca_proj_f16";
    if (meanName === projName) {
      return { canStream: false, reason: "pcaProjection meanSection and matrixSection must be distinct" };
    }
    if (
      meanName === "mu_f32" || meanName === "scale_bias_f16" || meanName === "codes" ||
      projName === "mu_f32" || projName === "scale_bias_f16" || projName === "codes"
    ) {
      return { canStream: false, reason: "pcaProjection section collides with reserved osq_4b section" };
    }
    if (!sections[meanName] || !sections[projName]) {
      return { canStream: false, reason: `Missing PCA sections (${meanName}, ${projName})` };
    }
    metaSectionNames.push(meanName, projName);
  }

  // Enforce offset >= headerEnd and pairwise non-overlap across all required streaming sections.
  const requiredNames = [...metaSectionNames, "codes"];
  const nonEmptyReq = [];
  for (const name of requiredNames) {
    const sec = sections[name];
    if (sec.offset < headerEnd) {
      return { canStream: false, reason: `Section '${name}' offset ${sec.offset} < headerEnd ${headerEnd}` };
    }
    if (sec.nbytes > 0) nonEmptyReq.push([name, sec]);
  }
  nonEmptyReq.sort((a, b) => a[1].offset - b[1].offset || (a[0] < b[0] ? -1 : 1));
  for (let i = 1; i < nonEmptyReq.length; i++) {
    const [pName, prev] = nonEmptyReq[i - 1];
    const [cName, cur] = nonEmptyReq[i];
    if (prev.offset + prev.nbytes > cur.offset) {
      return { canStream: false, reason: `Overlapping sections '${pName}' and '${cName}'` };
    }
  }

  let maxMetaEnd = 0;
  const metaSections = [];
  for (const name of metaSectionNames) {
    const sec = sections[name];
    metaSections.push({ name, offset: sec.offset, nbytes: sec.nbytes });
    const end = sec.offset + sec.nbytes;
    if (end > maxMetaEnd) maxMetaEnd = end;
  }

  return {
    canStream: true,
    isStreamingOrdered: maxMetaEnd <= sections.codes.offset,
    metaSectionNames,
    metaSections,
    codes: sections.codes,
    maxMetaEnd,
  };
}

/**
 * Case-2 `RFVP0001` prefix synthesizer (`Alignment A1`):
 * Relocates `mu_f32`, `scale_bias_f16`, and optional `pca_*` into a compact 64B-aligned
 * metadata-only `RFVP0001` prefix accepted by `VpackIndexHandle.beginStreamingSplitOsq(prefix)`.
 */
export function synthesizeRelocatedSplitOsqPrefix(header, sectionBytesMap, headerEnd = 16) {
  const plan = planStreamingSplitOsq(header, headerEnd);
  if (!plan.canStream) {
    throw new Error(`Cannot synthesize Split-OSQ-4b prefix: ${plan.reason}`);
  }

  const orderedPayloads = [];
  for (const name of plan.metaSectionNames) {
    let raw;
    if (sectionBytesMap instanceof Map) {
      raw = sectionBytesMap.get(name);
    } else if (sectionBytesMap && typeof sectionBytesMap === "object" && Object.hasOwn(sectionBytesMap, name)) {
      raw = sectionBytesMap[name];
    }
    if (!raw) {
      throw new Error(`Missing payload bytes for relocated section '${name}'`);
    }
    const u8 = toUint8Array(raw);
    const expected = header.sections[name].nbytes;
    if (u8.byteLength !== expected) {
      throw new Error(
        `Relocated section '${name}' byte length ${u8.byteLength} != expected ${expected}`,
      );
    }
    orderedPayloads.push({ name, bytes: u8 });
  }

  // Clone header and normalize pcaProjection.matrixSection if only projSection was set.
  const cloned = { ...header };
  if (cloned.pcaProjection && typeof cloned.pcaProjection === "object") {
    cloned.pcaProjection = { ...cloned.pcaProjection };
    if (!cloned.pcaProjection.matrixSection && cloned.pcaProjection.projSection) {
      cloned.pcaProjection.matrixSection = cloned.pcaProjection.projSection;
    }
  }

  // Fixed-point layout: compute 64B-aligned offsets until header_end <= firstSectionOffset.
  let dataStart = ALIGN_64;
  let jsonBytes = null;
  let layout = [];
  let totalBytes = 0;

  for (let iter = 0; iter < 6; iter++) {
    let cursor = dataStart;
    const newSections = {};
    layout = [];
    for (const item of orderedPayloads) {
      cursor = alignUp64(cursor);
      newSections[item.name] = { offset: cursor, nbytes: item.bytes.byteLength };
      layout.push({ offset: cursor, bytes: item.bytes });
      cursor += item.bytes.byteLength;
    }
    const codesOffset = alignUp64(cursor);
    newSections.codes = { offset: codesOffset, nbytes: plan.codes.nbytes };
    cloned.sections = newSections;

    jsonBytes = UTF8_ENCODER.encode(JSON.stringify(cloned));
    const neededStart = alignUp64(16 + jsonBytes.byteLength);
    if (neededStart <= dataStart) {
      totalBytes = codesOffset;
      break;
    }
    dataStart = neededStart;
  }

  if (!jsonBytes || 16 + jsonBytes.byteLength > dataStart) {
    throw new Error("Failed to converge relocated RFVP0001 prefix header layout");
  }

  const out = new Uint8Array(totalBytes);
  for (let i = 0; i < 8; i++) out[i] = MAGIC_VPACK.charCodeAt(i);
  const view = new DataView(out.buffer);
  writeU64Number(view, 8, jsonBytes.byteLength);
  out.set(jsonBytes, 16);
  for (const item of layout) {
    out.set(item.bytes, item.offset);
  }
  return out;
}

/**
 * Decodes an IEEE-754 binary16 value into a JS number, rejecting NaN and Infinity.
 */
function decodeFp16Value(word, label = "fp16") {
  const exp = (word >>> 10) & 0x1f;
  const frac = word & 0x03ff;
  if (exp === 31) {
    throw new Error(`Non-finite FP16 value (0x${word.toString(16)}) in ${label}`);
  }
  const value = exp === 0 ? frac * 2 ** -24 : (1024 + frac) * 2 ** (exp - 25);
  if (value === 0) return 0;
  return (word & 0x8000) !== 0 ? -value : value;
}

function expectedSplitSidecarVecBytes(dim, precision) {
  if (!Number.isSafeInteger(dim) || dim <= 0) {
    throw new Error(`FSSV0001 invalid dim=${dim}`);
  }
  if (precision === "fp16") return 2 * dim;
  if (precision === "packed10") {
    if (dim % 4 !== 0) {
      throw new Error(`FSSV0001 sidecarPrecision='packed10' requires dim % 4 === 0, got ${dim}`);
    }
    return dim + dim / 4 + 2;
  }
  if (precision === "q8_0_b32") {
    if (dim % 32 !== 0) {
      throw new Error(`FSSV0001 sidecarPrecision='q8_0_b32' requires dim % 32 === 0, got ${dim}`);
    }
    return (dim / 32) * 34;
  }
  throw new Error(`FSSV0001 unsupported sidecarPrecision='${String(precision)}'`);
}

/**
 * Fail-closed parser for `split_sidecar.meta.bin` (`FSSV0001`, schemaVersion="1").
 * Enforces `stage1Codec === "osq_4b"`, `stage1PcaDim === null || stage1PcaDim * 2 >= dim`,
 * valid `sidecarPrecision`, `sidecarOffsetEncoding`, non-UTF-8 `frameSyncMagicU64`, and
 * `dictCrc32` (when `deflate-raw-zdict`), exposing `slotByteRange(slotIdx)`.
 */
export function parseSplitSidecarMeta(input) {
  const container = parseSectionedContainer(input, MAGIC_SPLIT_VPACK);
  const { header } = container;
  const schemaVersion = String(header.schemaVersion ?? "");
  if (schemaVersion !== "1") {
    throw new Error(`Unsupported FSSV0001 schemaVersion='${schemaVersion}'`);
  }
  const numDocs = requireNonNegInt(header, "numDocs", MAGIC_SPLIT_VPACK);
  const dim = requireNonNegInt(header, "dim", MAGIC_SPLIT_VPACK);
  if (dim <= 0) {
    throw new Error(`FSSV0001 dim must be > 0, got ${dim}`);
  }

  const stage1Codec = String(header.stage1Codec ?? "");
  if (stage1Codec !== "osq_4b") {
    throw new Error(
      `FSSV0001 requires stage1Codec='osq_4b' (weaker codecs like '${stage1Codec}' collapse R=16 recall)`,
    );
  }
  const stage1QuantMode =
    header.stage1QuantMode !== undefined
      ? requireNonNegInt(header, "stage1QuantMode", MAGIC_SPLIT_VPACK)
      : 1;

  let stage1PcaDim = null;
  if (header.stage1PcaDim !== null && header.stage1PcaDim !== undefined) {
    stage1PcaDim = requireNonNegInt(header, "stage1PcaDim", MAGIC_SPLIT_VPACK);
    if (
      stage1PcaDim <= 0 ||
      stage1PcaDim > dim ||
      stage1PcaDim * 2 < dim ||
      stage1PcaDim % 32 !== 0
    ) {
      throw new Error(
        `FSSV0001 requires stage1PcaDim >= dim / 2 and divisible by 32 (got stage1PcaDim=${stage1PcaDim}, dim=${dim})`,
      );
    }
  }

  const sidecarBytes = requireNonNegInt(header, "sidecarBytes", MAGIC_SPLIT_VPACK);
  const sidecarPrecision = String(header.sidecarPrecision ?? "");
  const expectedVecBytes = expectedSplitSidecarVecBytes(dim, sidecarPrecision);
  const sidecarVecBytes = requireNonNegInt(header, "sidecarVecBytes", MAGIC_SPLIT_VPACK);
  if (sidecarVecBytes !== expectedVecBytes) {
    throw new Error(
      `FSSV0001 sidecarVecBytes=${sidecarVecBytes} != expected ${expectedVecBytes}`,
    );
  }

  const recordHeaderBytes = requireNonNegInt(header, "recordHeaderBytes", MAGIC_SPLIT_VPACK);
  if (recordHeaderBytes !== SPLIT_RECORD_HDR_SIZE) {
    throw new Error(
      `FSSV0001 recordHeaderBytes=${recordHeaderBytes} != expected ${SPLIT_RECORD_HDR_SIZE}`,
    );
  }

  if (typeof header.lengthSorted !== "boolean") {
    throw new Error(`FSSV0001 lengthSorted must be boolean, got ${String(header.lengthSorted)}`);
  }
  const lengthSorted = header.lengthSorted;

  const magicParsed = parseU64HexHalves(header.frameSyncMagicU64, "FSSV0001.frameSyncMagicU64");
  const magicB0 = magicParsed.lo32 & 0xff;
  const magicB1 = (magicParsed.lo32 >>> 8) & 0xff;
  if (magicB0 < 0xf5 || magicB1 > 0x7f) {
    throw new Error(
      "FSSV0001 frameSyncMagicU64 must have LE byte 0 in 0xF5..0xFF and byte 1 in 0x00..0x7F",
    );
  }
  const frameSyncMagicU64 = header.frameSyncMagicU64;
  const magicLo32 = magicParsed.lo32;
  const magicHi32 = magicParsed.hi32;

  const sidecarOffsetEncoding = String(header.sidecarOffsetEncoding ?? "");
  if (sidecarOffsetEncoding !== "pgm_range" && sidecarOffsetEncoding !== "u32") {
    throw new Error(
      `FSSV0001 unsupported sidecarOffsetEncoding='${sidecarOffsetEncoding}'`,
    );
  }

  const frameCodec = String(header.frameCodec ?? "");
  if (frameCodec !== "deflate-raw" && frameCodec !== "deflate-raw-zdict") {
    throw new Error(`FSSV0001 unsupported frameCodec='${frameCodec}'`);
  }

  let pgmShift = null;
  let pgmEpsBytes = null;
  let pgmF0 = null;
  let pgmIntercept = null;
  let pgmSlopeLo32 = null;
  let pgmSlopeHi16 = null;
  let recordOffsetsU32 = null;

  if (sidecarOffsetEncoding === "pgm_range") {
    if (container.hasSection("record_offsets_u32")) {
      throw new Error("FSSV0001 unexpected section 'record_offsets_u32' with pgm_range");
    }
    if (header.pgmShift !== PGM_DEFAULT_SLOPE_SHIFT) {
      throw new Error(
        `FSSV0001 unsupported pgmShift=${String(header.pgmShift)} (expected ${PGM_DEFAULT_SLOPE_SHIFT})`,
      );
    }
    pgmShift = PGM_DEFAULT_SLOPE_SHIFT;
    pgmEpsBytes = requireNonNegInt(header, "pgmEpsBytes", MAGIC_SPLIT_VPACK);

    pgmF0 = container.copyTypedSection("pgm_f0_u32", Uint32Array);
    const numSegs = pgmF0.length;
    const numEntries = numDocs + 1;
    if (numSegs === 0) {
      throw new Error(`FSSV0001 pgm_range (numEntries=${numEntries}) has 0 segments`);
    }
    if (pgmF0[0] !== 0) {
      throw new Error(`FSSV0001 pgm_f0_u32[0] must be 0, got ${pgmF0[0]}`);
    }
    for (let i = 1; i < numSegs; i++) {
      if (pgmF0[i] <= pgmF0[i - 1]) {
        throw new Error(`FSSV0001 pgm_f0_u32 not strictly increasing at index ${i}`);
      }
    }
    if (pgmF0[numSegs - 1] >= numEntries) {
      throw new Error(
        `FSSV0001 pgm_f0_u32[-1]=${pgmF0[numSegs - 1]} >= numEntries=${numEntries}`,
      );
    }

    const bSlice = container.sliceSection("pgm_intercept_i64", numSegs * 8);
    const bView = new DataView(bSlice.buffer, bSlice.byteOffset, bSlice.byteLength);
    pgmIntercept = new Float64Array(numSegs);
    for (let i = 0; i < numSegs; i++) {
      const bVal = readI64SafeNumber(bView, i * 8, `FSSV0001.pgm_intercept_i64[${i}]`);
      if (Math.abs(bVal) > PGM_MAX_ABS_INTERCEPT) {
        throw new RangeError(
          `FSSV0001 pgm_intercept_i64[${i}]=${bVal} exceeds |b| <= ${PGM_MAX_ABS_INTERCEPT}`,
        );
      }
      pgmIntercept[i] = bVal;
    }

    const mSlice = container.sliceSection("pgm_slope_q_u64", numSegs * 8);
    const mView = new DataView(mSlice.buffer, mSlice.byteOffset, mSlice.byteLength);
    pgmSlopeLo32 = new Uint32Array(numSegs);
    pgmSlopeHi16 = new Uint16Array(numSegs);
    for (let i = 0; i < numSegs; i++) {
      const lo32 = mView.getUint32(i * 8, true);
      const hi32 = mView.getUint32(i * 8 + 4, true);
      if (hi32 > 0xffff) {
        throw new RangeError(
          `FSSV0001 pgm_slope_q_u64[${i}] exceeds strict bound < 2^48 (hi32=${hi32})`,
        );
      }
      pgmSlopeLo32[i] = lo32;
      pgmSlopeHi16[i] = hi32;
    }
  } else {
    for (const forb of ["pgm_f0_u32", "pgm_intercept_i64", "pgm_slope_q_u64"]) {
      if (container.hasSection(forb)) {
        throw new Error(`FSSV0001 unexpected section '${forb}' with sidecarOffsetEncoding='u32'`);
      }
    }
    if (sidecarBytes > 0xffffffff) {
      throw new Error(`FSSV0001 sidecarBytes=${sidecarBytes} exceeds u32 max`);
    }
    recordOffsetsU32 = container.copyTypedSection("record_offsets_u32", Uint32Array, numDocs + 1);
    if (recordOffsetsU32[0] !== 0) {
      throw new Error(`FSSV0001 record_offsets_u32[0] must be 0, got ${recordOffsetsU32[0]}`);
    }
    for (let i = 1; i <= numDocs; i++) {
      if (recordOffsetsU32[i] < recordOffsetsU32[i - 1]) {
        throw new Error(`FSSV0001 record_offsets_u32 not monotonic at index ${i}`);
      }
    }
    if (recordOffsetsU32[numDocs] !== sidecarBytes) {
      throw new Error(
        `FSSV0001 record_offsets_u32[${numDocs}]=${recordOffsetsU32[numDocs]} != sidecarBytes=${sidecarBytes}`,
      );
    }
  }

  let zdict = null;
  let storedBlockPrefix = null;
  let dictBytes = 0;
  if (frameCodec === "deflate-raw-zdict") {
    if (header.dictSection !== undefined && header.dictSection !== "zdict_32k") {
      throw new Error(
        `FSSV0001 unsupported dictSection='${header.dictSection}' (expected 'zdict_32k')`,
      );
    }
    dictBytes = requireNonNegInt(header, "dictBytes", MAGIC_SPLIT_VPACK);
    if (dictBytes < 1 || dictBytes > MAX_ZDICT_BYTES) {
      throw new Error(`FSSV0001 invalid dictBytes=${dictBytes}`);
    }
    const expectedDictCrc32 = requireNonNegInt(header, "dictCrc32", MAGIC_SPLIT_VPACK);
    if (expectedDictCrc32 > 0xffffffff) {
      throw new Error(`FSSV0001 invalid dictCrc32=${expectedDictCrc32}`);
    }
    zdict = container.copySection("zdict_32k", dictBytes);
    if (ieeeCrc32(zdict) !== expectedDictCrc32) {
      throw new Error("FSSV0001 zdict_32k checksum mismatch");
    }
    storedBlockPrefix = buildRfc1951StoredBlockPrefix(zdict);
  } else if (container.hasSection("zdict_32k")) {
    throw new Error("FSSV0001 unexpected section 'zdict_32k' with frameCodec='deflate-raw'");
  }

  const rawAdapt = header.adaptiveRDefault;
  const adaptiveRDefault =
    rawAdapt && typeof rawAdapt === "object" && !Array.isArray(rawAdapt)
      ? {
          enabled: rawAdapt.enabled === true,
          marginDelta:
            typeof rawAdapt.marginDelta === "number" &&
            Number.isFinite(rawAdapt.marginDelta) &&
            rawAdapt.marginDelta >= 0
              ? rawAdapt.marginDelta
              : 0.007,
          baseR:
            Number.isSafeInteger(rawAdapt.baseR) && rawAdapt.baseR >= 1 ? rawAdapt.baseR : 16,
          escalatedR:
            Number.isSafeInteger(rawAdapt.escalatedR) && rawAdapt.escalatedR >= 1
              ? rawAdapt.escalatedR
              : 32,
          http11CapR:
            Number.isSafeInteger(rawAdapt.http11CapR) && rawAdapt.http11CapR >= 1
              ? rawAdapt.http11CapR
              : 12,
        }
      : { enabled: false, marginDelta: 0.007, baseR: 16, escalatedR: 32, http11CapR: 12 };

  function pgmPredictOffset(entryIdx) {
    const seg = upperBoundU32(pgmF0, entryIdx) - 1;
    const dx = entryIdx - pgmF0[seg];
    const delta = pgmSplitMulRshift24(pgmSlopeLo32[seg], pgmSlopeHi16[seg], dx);
    const pred = pgmIntercept[seg] + delta;
    if (!Number.isSafeInteger(pred)) {
      throw new RangeError(`FSSV0001 PGM predicted offset overflow at entry ${entryIdx}`);
    }
    return pred;
  }

  function slotByteRange(slotIdx) {
    if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= numDocs) {
      throw new RangeError(`FSSV0001 slotIdx=${slotIdx} out of range (numDocs=${numDocs})`);
    }
    if (sidecarOffsetEncoding === "pgm_range") {
      const p0 = pgmPredictOffset(slotIdx);
      const p1 = pgmPredictOffset(slotIdx + 1);
      const start = Math.min(sidecarBytes, Math.max(0, p0 - pgmEpsBytes));
      const end = Math.max(start, Math.min(sidecarBytes, p1 + pgmEpsBytes));
      if (!Number.isSafeInteger(end)) {
        throw new RangeError(`FSSV0001 PGM window exceeds MAX_SAFE_INTEGER for slot ${slotIdx}`);
      }
      return { start, end };
    }
    return { start: recordOffsetsU32[slotIdx], end: recordOffsetsU32[slotIdx + 1] };
  }

  return {
    header,
    schemaVersion,
    numDocs,
    dim,
    stage1File: String(header.stage1File ?? "split_stage1.vpack"),
    stage1Codec,
    stage1QuantMode,
    stage1PcaDim,
    sidecarFile: String(header.sidecarFile ?? "split_sidecar.bin"),
    sidecarBytes,
    sidecarPrecision,
    sidecarVecBytes,
    sidecarOffsetEncoding,
    lengthSorted,
    recordHeaderBytes,
    frameSyncMagicU64,
    magicLo32,
    magicHi32,
    pgmShift,
    pgmEpsBytes,
    pgmSegmentCount: pgmF0 !== null ? pgmF0.length : 0,
    pgmMetaBytes: pgmF0 !== null ? pgmF0.length * 20 : 0,
    frameCodec,
    zdict,
    dictBytes,
    storedBlockPrefix,
    adaptiveRDefault,
    slotByteRange,
  };
}

/**
 * Fail-closed scanner for 28 B `<QIIIII` Split-`.vpack` sidecar records matching Python
 * `scan_split_sidecar_record`. Rejects BOTH `0` hits AND `>1` hits (ambiguity rejection).
 */
export function scanSplitSidecarRecord(windowInput, targetSlotId, meta) {
  if (!Number.isInteger(targetSlotId) || targetSlotId < 0 || targetSlotId > 0xffffffff) {
    throw new RangeError(`Invalid targetSlotId: ${targetSlotId}`);
  }
  if (!meta || typeof meta !== "object") {
    throw new TypeError("scanSplitSidecarRecord requires parsed FSSV0001 meta");
  }
  const mLo = meta.magicLo32;
  const mHi = meta.magicHi32;
  const vecBytesLen = meta.sidecarVecBytes;
  if (
    !Number.isInteger(mLo) || mLo < 0 || mLo > 0xffffffff ||
    !Number.isInteger(mHi) || mHi < 0 || mHi > 0xffffffff ||
    !Number.isSafeInteger(vecBytesLen) || vecBytesLen < 0
  ) {
    throw new RangeError("Invalid FSSV0001 meta magic or sidecarVecBytes");
  }

  const bytes = toUint8Array(windowInput);
  const n = bytes.byteLength;
  if (n < SPLIT_RECORD_HDR_SIZE) {
    throw new Error(`Split sidecar record sync header not found for slot ${targetSlotId}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, n);
  const b0 = mLo & 0xff;
  const b1 = (mLo >>> 8) & 0xff;
  const targetSlot = targetSlotId >>> 0;
  const mLoU = mLo >>> 0;
  const mHiU = mHi >>> 0;
  const limit = n - SPLIT_RECORD_HDR_SIZE;
  const hits = [];

  for (let idx = 0; idx <= limit; idx++) {
    if (bytes[idx] !== b0 || bytes[idx + 1] !== b1) continue;
    if (view.getUint32(idx, true) !== mLoU) continue;
    if (view.getUint32(idx + 4, true) !== mHiU) continue;
    if (view.getUint32(idx + 8, true) !== targetSlot) continue;
    const hdrCrc = view.getUint32(idx + 24, true);
    if (crc32c(bytes.subarray(idx, idx + 24)) === hdrCrc) {
      hits.push({
        idx,
        extDocId: view.getUint32(idx + 12, true),
        textCompLen: view.getUint32(idx + 16, true),
        payloadCrc32c: view.getUint32(idx + 20, true),
      });
    }
  }

  if (hits.length === 0) {
    throw new Error(`Split sidecar record sync header not found for slot ${targetSlot}`);
  }
  if (hits.length > 1) {
    throw new Error(
      `Split sidecar ambiguous sync (>1 valid header in window): found ${hits.length} hits for slot ${targetSlot}`,
    );
  }

  const { idx, extDocId, textCompLen, payloadCrc32c } = hits[0];
  if (meta.numDocs !== undefined) {
    if (!Number.isSafeInteger(meta.numDocs) || meta.numDocs < 0) {
      throw new RangeError(`Invalid meta.numDocs=${String(meta.numDocs)}`);
    }
    if (extDocId >= meta.numDocs) {
      throw new Error(
        `Split sidecar extDocId=${extDocId} out of bounds for numDocs=${meta.numDocs} (slot ${targetSlot})`,
      );
    }
  }
  if (meta.lengthSorted === false && extDocId !== targetSlot) {
    throw new Error(
      `Split sidecar unsorted identity violation for slot ${targetSlot}: extDocId=${extDocId} !== ${targetSlot}`,
    );
  }
  const vecStart = idx + SPLIT_RECORD_HDR_SIZE;
  const vecEnd = vecStart + vecBytesLen;
  const textEnd = vecEnd + textCompLen;
  if (textEnd > n) {
    throw new Error(
      `Split sidecar truncated record for slot ${targetSlot}: need end=${textEnd} > window=${n}`,
    );
  }
  if (meta.sidecarOffsetEncoding === "u32" && (idx !== 0 || textEnd !== n)) {
    throw new Error(
      `Split sidecar u32 record framing mismatch for slot ${targetSlot}: relOffset=${idx}, end=${textEnd}, len=${n}`,
    );
  }

  return {
    relOffset: idx,
    slotId: targetSlot,
    extDocId,
    textCompLen,
    payloadCrc32c,
    vecBytesView: bytes.subarray(vecStart, vecEnd),
    textCompView: bytes.subarray(vecEnd, textEnd),
  };
}

/**
 * Exact Stage-2 dot product matching Python `score_split_sidecar_vector` within `<= 1e-5`
 * across `"fp16"`, `"packed10"`, and `"q8_0_b32"` (exact `0` on zero-norm rows).
 */
export function scoreSplitSidecarVector(queryUnitF32, vecBytesView, precision, dim) {
  const expected = expectedSplitSidecarVecBytes(dim, precision);
  if (!queryUnitF32 || queryUnitF32.length !== dim) {
    throw new RangeError(
      `scoreSplitSidecarVector query length ${queryUnitF32?.length} != dim ${dim}`,
    );
  }
  const vec = toUint8Array(vecBytesView);
  if (vec.byteLength !== expected) {
    throw new RangeError(
      `scoreSplitSidecarVector vec bytes ${vec.byteLength} != expected ${expected} for (${precision}, dim=${dim})`,
    );
  }

  const view = new DataView(vec.buffer, vec.byteOffset, vec.byteLength);

  if (precision === "fp16") {
    let sum = 0;
    for (let i = 0; i < dim; i++) {
      sum += queryUnitF32[i] * decodeFp16Value(view.getUint16(i * 2, true), "split.fp16");
    }
    return sum === 0 ? 0 : sum;
  }

  if (precision === "packed10") {
    const lowOff = dim;
    const scaleOff = dim + (dim >>> 2);
    const scale = decodeFp16Value(view.getUint16(scaleOff, true), "split.packed10.scale");
    if (scale === 0) return 0;
    const high = new Int8Array(vec.buffer, vec.byteOffset, dim);
    let dot = 0;
    for (let j = 0; j < dim; j += 4) {
      const bits = vec[lowOff + (j >>> 2)];
      dot += queryUnitF32[j] * (high[j] * 4 + (bits & 3));
      dot += queryUnitF32[j + 1] * (high[j + 1] * 4 + ((bits >>> 2) & 3));
      dot += queryUnitF32[j + 2] * (high[j + 2] * 4 + ((bits >>> 4) & 3));
      dot += queryUnitF32[j + 3] * (high[j + 3] * 4 + ((bits >>> 6) & 3));
    }
    const out = dot * scale;
    return out === 0 ? 0 : out;
  }

  // precision === "q8_0_b32"
  const numBlocks = dim >>> 5;
  let total = 0;
  for (let b = 0; b < numBlocks; b++) {
    const off = b * 34;
    const scale = decodeFp16Value(view.getUint16(off, true), "split.q8_0_b32.scale");
    if (scale === 0) continue;
    const qBase = b << 5;
    let blkDot = 0;
    for (let j = 0; j < 32; j++) {
      blkDot += queryUnitF32[qBase + j] * view.getInt8(off + 2 + j);
    }
    total += blkDot * scale;
  }
  return total === 0 ? 0 : total;
}

// ---------------------------------------------------------------------------
// Wave 3A Range Formats: FSEID001, tombstones.bin, FSHI0001, & FSBM0002 valCodec
// ---------------------------------------------------------------------------

const _F32_SCRATCH_BUF = new ArrayBuffer(4);
const _F32_SCRATCH_F32 = new Float32Array(_F32_SCRATCH_BUF);
const _F32_SCRATCH_U32 = new Uint32Array(_F32_SCRATCH_BUF);

function f32ToBits(val) {
  _F32_SCRATCH_F32[0] = Math.fround(val);
  return _F32_SCRATCH_U32[0] >>> 0;
}

function bitsToF32(bits) {
  _F32_SCRATCH_U32[0] = bits >>> 0;
  return _F32_SCRATCH_F32[0];
}

function decodeNonNegFp16Value(word, label = "fp16") {
  const v = Math.fround(decodeFp16Value(word, label));
  if (!Number.isFinite(v) || v < 0) {
    throw new Error(`Invalid negative or non-finite FP16 value (${v}) in ${label}`);
  }
  return v;
}

function validateStrictNonNegIntValue(val, label) {
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${String(val)}`);
  }
  return val;
}

function validateSafeExternalBasename(val, label) {
  if (
    typeof val !== "string" ||
    val.length === 0 ||
    val.includes("/") ||
    val.includes("\\") ||
    val.includes("\0") ||
    val === "." ||
    val === ".."
  ) {
    throw new Error(`Invalid or unsafe external basename for ${label}: '${String(val)}'`);
  }
  return val;
}

/**
 * Fail-closed parser for `external_ids.bin` (`FSEID001`, schemaVersion="1") prefix header.
 * Enforces 64B-aligned, non-overlapping `"offsets_u64"` (`(numDocs + 1) * 8` B) and
 * `"ids_utf8"` sections lying at `>= 16 + headerLen` (and `<= fileBytes` when supplied).
 */
export function parseExternalIdsHeader(input, expectedNumDocs = null, fileBytes = null) {
  const parsed = parseContainerHeader(input, MAGIC_EXT_IDS);
  const { header, headerEnd, sections } = parsed;
  const schemaVersion = String(header.schemaVersion ?? "");
  if (schemaVersion !== "1") {
    throw new Error(`Unsupported FSEID001 schemaVersion='${schemaVersion}'`);
  }
  const numDocs = requireNonNegInt(header, "numDocs", MAGIC_EXT_IDS);
  if (expectedNumDocs !== null && expectedNumDocs !== undefined) {
    const expN = validateStrictNonNegIntValue(expectedNumDocs, "expectedNumDocs");
    if (numDocs !== expN) {
      throw new Error(`FSEID001 numDocs=${numDocs} != expected ${expN}`);
    }
  }
  const offSec = sections.offsets_u64;
  const idsSec = sections.ids_utf8;
  if (!offSec || !idsSec) {
    throw new Error("FSEID001 missing required sections ('offsets_u64', 'ids_utf8')");
  }
  const expectedOffBytes = (numDocs + 1) * 8;
  if (offSec.nbytes !== expectedOffBytes) {
    throw new Error(
      `FSEID001 offsets_u64 nbytes=${offSec.nbytes} != expected ${expectedOffBytes}`,
    );
  }
  if (offSec.offset < headerEnd || idsSec.offset < headerEnd) {
    throw new Error(
      `FSEID001 section offset overlaps header (headerEnd=${headerEnd}, offsets=${offSec.offset}, ids=${idsSec.offset})`,
    );
  }
  if (offSec.offset % ALIGN_64 !== 0 || idsSec.offset % ALIGN_64 !== 0) {
    throw new Error(
      `FSEID001 sections must be 64B-aligned (offsets=${offSec.offset}, ids=${idsSec.offset})`,
    );
  }
  const offEnd = offSec.offset + offSec.nbytes;
  const idsEnd = idsSec.offset + idsSec.nbytes;
  if (offSec.nbytes > 0 && idsSec.nbytes > 0 && offSec.offset < idsEnd && idsSec.offset < offEnd) {
    throw new Error(
      `FSEID001 overlapping sections offsets_u64 [${offSec.offset}, ${offEnd}) and ids_utf8 [${idsSec.offset}, ${idsEnd})`,
    );
  }
  if (fileBytes !== null && fileBytes !== undefined) {
    const fsz = validateStrictNonNegIntValue(fileBytes, "fileBytes");
    if (offEnd > fsz || idsEnd > fsz) {
      throw new Error(
        `FSEID001 section bounds exceed fileBytes=${fsz} (offsetsEnd=${offEnd}, idsEnd=${idsEnd})`,
      );
    }
  }
  return {
    magic: MAGIC_EXT_IDS,
    schemaVersion: "1",
    headerLen: parsed.headerLen,
    headerEnd,
    header,
    numDocs,
    offsetsBase: offSec.offset,
    offsetsBytes: offSec.nbytes,
    idsBase: idsSec.offset,
    idsBytes: idsSec.nbytes,
  };
}

/**
 * Parses and validates one 16-byte `<QQ` `(start, end)` pair from `FSEID001` `offsets_u64`.
 */
export function parseExternalIdOffsetPair(pairBytesInput, idsBytes, docId = 0) {
  const bytes = toUint8Array(pairBytesInput);
  if (bytes.byteLength !== 16) {
    throw new RangeError(
      `FSEID001 offset pair for doc ${docId} must be 16 B, got ${bytes.byteLength} B`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, 16);
  const start = readU64Number(view, 0, `FSEID001.offsetStart[${docId}]`);
  const end = readU64Number(view, 8, `FSEID001.offsetEnd[${docId}]`);
  const lim = idsBytes !== null && idsBytes !== undefined
    ? validateStrictNonNegIntValue(idsBytes, "idsBytes")
    : null;
  if (start > end || (lim !== null && end > lim)) {
    throw new Error(
      `Corrupt FSEID001 offset pair for doc ${docId}: [${start}, ${end}) exceeds idsBytes=${String(lim)}`,
    );
  }
  return { start, end };
}

/**
 * Decodes external UTF-8 string IDs from fetched `FSEID001` offset-pair bytes and UTF-8 slices.
 *
 * Accepts either:
 *   - Arrays of per-doc slices: `(offsetPairsArray, utf8SlicesArray, { idsBytes })`
 *   - Contiguous buffers: `(offsetPairsU8, utf8SliceU8, { idsBytes, utf8BaseOffset })`
 */
export function decodeExternalIdsFromSlices(offsetPairsBytes, utf8SliceBytes, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const idsBytes = opts.idsBytes ?? null;
  const utf8BaseOffset = opts.utf8BaseOffset ?? 0;

  if (Array.isArray(offsetPairsBytes)) {
    if (!Array.isArray(utf8SliceBytes) || utf8SliceBytes.length !== offsetPairsBytes.length) {
      throw new TypeError("decodeExternalIdsFromSlices array inputs must have matching lengths");
    }
    const out = new Array(offsetPairsBytes.length);
    for (let i = 0; i < offsetPairsBytes.length; i++) {
      const { start, end } = parseExternalIdOffsetPair(offsetPairsBytes[i], idsBytes, i);
      const wantLen = end - start;
      const slice = toUint8Array(utf8SliceBytes[i]);
      if (slice.byteLength !== wantLen) {
        throw new Error(
          `FSEID001 UTF-8 slice length mismatch at index ${i}: got ${slice.byteLength} B != expected ${wantLen} B`,
        );
      }
      out[i] = wantLen === 0 ? "" : UTF8_DECODER_FATAL.decode(slice);
    }
    return out;
  }

  const pairBuf = toUint8Array(offsetPairsBytes);
  if (pairBuf.byteLength % 16 !== 0) {
    throw new RangeError(
      `FSEID001 offsetPairsBytes length ${pairBuf.byteLength} is not a multiple of 16`,
    );
  }
  const strBuf = toUint8Array(utf8SliceBytes);
  const count = pairBuf.byteLength / 16;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const { start, end } = parseExternalIdOffsetPair(
      pairBuf.subarray(i * 16, (i + 1) * 16),
      idsBytes,
      i,
    );
    if (end === start) {
      out[i] = "";
      continue;
    }
    const relStart = start - utf8BaseOffset;
    const relEnd = end - utf8BaseOffset;
    if (relStart < 0 || relEnd > strBuf.byteLength) {
      throw new RangeError(
        `FSEID001 UTF-8 slice [${start}, ${end}) outside buffer base=${utf8BaseOffset}, len=${strBuf.byteLength}`,
      );
    }
    out[i] = UTF8_DECODER_FATAL.decode(strBuf.subarray(relStart, relEnd));
  }
  return out;
}

/**
 * Fail-closed parser for `tombstones.bin` little-endian bitsets (`Math.ceil(numDocs / 8)` B).
 * Strictly REJECTS wrong lengths and non-zero trailing unused bits in the final byte!
 */
export function parseTombstonesBitset(bytesInput, numDocs) {
  const n = validateStrictNonNegIntValue(numDocs, "numDocs");
  const bytes = toUint8Array(bytesInput);
  const expectedBytes = Math.ceil(n / 8);
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(
      `tombstones bitset byte length ${bytes.byteLength} != expected ${expectedBytes} for numDocs=${n}`,
    );
  }
  const rem = n & 7;
  if (rem !== 0) {
    const unusedMask = (~((1 << rem) - 1)) & 0xff;
    if ((bytes[expectedBytes - 1] & unusedMask) !== 0) {
      throw new Error("Corrupt tombstones bitset: trailing unused bits must be zero");
    }
  }
  const copy = new Uint8Array(expectedBytes);
  copy.set(bytes);
  return copy;
}

/**
 * Returns `true` iff canonical `docId` is marked deleted in little-endian `bitset`.
 */
export function isDocTombstoned(bitset, docId) {
  if (!bitset) return false;
  if (typeof docId !== "number" || !Number.isSafeInteger(docId) || docId < 0) {
    return false;
  }
  const byteIdx = docId >>> 3;
  if (byteIdx >= bitset.byteLength) return false;
  return ((bitset[byteIdx] >>> (docId & 7)) & 1) !== 0;
}

const POPCNT_U8_LUT = (() => {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    let c = 0;
    while (v !== 0) {
      v &= v - 1;
      c += 1;
    }
    lut[i] = c;
  }
  return lut;
})();

/**
 * Counts total deleted documents set in a validated tombstone bitset.
 */
export function countTombstones(bitset) {
  if (!bitset || bitset.byteLength === 0) return 0;
  let total = 0;
  for (let i = 0; i < bitset.byteLength; i++) {
    total += POPCNT_U8_LUT[bitset[i]];
  }
  return total;
}

// ---------------------------------------------------------------------------
// FSHI0001 Cross-Language Primitives (SplitMix64, SipHash-2-4, BinaryFuse8, C2HB)
// ---------------------------------------------------------------------------

const FSHI_SIP_V0 = 0x736f6d6570736575n;
const FSHI_SIP_V1 = 0x646f72616e646f6dn;
const FSHI_H1_KEY_MIX = 0x9e3779b97f4a7c15n;
const FSHI_H2_KEY_MIX = 0xbf58476d1ce4e5b9n;
const U64_HEX_ANYCASE_RE = /^0x[0-9a-fA-F]{16}$/;

export function formatU64HexBigInt(val) {
  const v = BigInt(val) & SIP_MASK64;
  return `0x${v.toString(16).padStart(16, "0")}`;
}

export function parseU64HexBigInt(hexStr, label = "u64") {
  if (typeof hexStr !== "string" || !U64_HEX_ANYCASE_RE.test(hexStr)) {
    throw new Error(`Invalid 18-char '0x...' hex u64 string for ${label}: ${String(hexStr)}`);
  }
  return BigInt(hexStr) & SIP_MASK64;
}

export function splitmix64Finalize(z) {
  let v = BigInt(z) & SIP_MASK64;
  v = ((v ^ (v >> 30n)) * 0xbf58476d1ce4e5b9n) & SIP_MASK64;
  v = ((v ^ (v >> 27n)) * 0x94d049bb133111ebn) & SIP_MASK64;
  return (v ^ (v >> 31n)) & SIP_MASK64;
}

export function splitmix64(x) {
  return splitmix64Finalize((BigInt(x) + 0x9e3779b97f4a7c15n) & SIP_MASK64);
}

export function deriveHashKeys(seed) {
  const s = BigInt(seed) & SIP_MASK64;
  const k0 = (s ^ FSHI_SIP_V0) & SIP_MASK64;
  const k1 = (splitmix64(s) ^ FSHI_SIP_V1) & SIP_MASK64;
  return { k0, k1 };
}

export function hashTermFp64(seed, termUtf8Input) {
  const termBytes =
    typeof termUtf8Input === "string" ? UTF8_ENCODER.encode(termUtf8Input) : toUint8Array(termUtf8Input);
  const { k0, k1 } = deriveHashKeys(seed);
  const fp = siphash24_64(k0, k1, termBytes);
  return fp === 0n ? 1n : fp;
}

export function hashTermBuckets(seed, termUtf8Input, numBuckets) {
  const nb = validateStrictNonNegIntValue(numBuckets, "numBuckets");
  if (nb < 1) {
    throw new RangeError(`numBuckets must be >= 1, got ${nb}`);
  }
  const termBytes =
    typeof termUtf8Input === "string" ? UTF8_ENCODER.encode(termUtf8Input) : toUint8Array(termUtf8Input);
  const { k0, k1 } = deriveHashKeys(seed);
  const nbBig = BigInt(nb);
  const h1Raw = siphash24_64(k0 ^ 1n, k1 ^ FSHI_H1_KEY_MIX, termBytes);
  const b1Big = h1Raw % nbBig;
  if (nb === 1) {
    return { b1: Number(b1Big), b2: Number(b1Big) };
  }
  const h2Raw = siphash24_64(k0 ^ 2n, k1 ^ FSHI_H2_KEY_MIX, termBytes);
  let b2Big = h2Raw % nbBig;
  if (b2Big === b1Big) {
    b2Big = (b1Big + 1n + ((h2Raw / nbBig) % (nbBig - 1n))) % nbBig;
  }
  return { b1: Number(b1Big), b2: Number(b2Big) };
}

export function hashTermAll(seed, termUtf8Input, numBuckets) {
  const nb = validateStrictNonNegIntValue(numBuckets, "numBuckets");
  const termBytes =
    typeof termUtf8Input === "string" ? UTF8_ENCODER.encode(termUtf8Input) : toUint8Array(termUtf8Input);
  const { k0, k1 } = deriveHashKeys(seed);
  let fp64 = siphash24_64(k0, k1, termBytes);
  if (fp64 === 0n) fp64 = 1n;
  if (nb === 0) return { fp64, b1: 0, b2: 0 };
  const nbBig = BigInt(nb);
  const h1Raw = siphash24_64(k0 ^ 1n, k1 ^ FSHI_H1_KEY_MIX, termBytes);
  const b1Big = h1Raw % nbBig;
  if (nb === 1) return { fp64, b1: Number(b1Big), b2: Number(b1Big) };
  const h2Raw = siphash24_64(k0 ^ 2n, k1 ^ FSHI_H2_KEY_MIX, termBytes);
  let b2Big = h2Raw % nbBig;
  if (b2Big === b1Big) {
    b2Big = (b1Big + 1n + ((h2Raw / nbBig) % (nbBig - 1n))) % nbBig;
  }
  return { fp64, b1: Number(b1Big), b2: Number(b2Big) };
}

/**
 * Exact clean-room `Binary-Fuse8` membership test matching Python `BinaryFuse8.contains`
 * and Rust `BinaryFuse8::contains`.
 */
export function binaryFuse8Contains(fuse8, fp64) {
  if (!fuse8 || fuse8.arrayLength === 0) return false;
  const segLen = BigInt(fuse8.segmentLength);
  const segMask = segLen - 1n;
  const segCountLen = BigInt(fuse8.segmentCount) * segLen;
  const h = splitmix64Finalize((BigInt(fp64) ^ fuse8.seed) & SIP_MASK64);
  const h0 = (h * segCountLen) >> 64n;
  const h1 = (h0 + segLen) ^ ((h >> 18n) & segMask);
  const h2 = (h0 + (segLen << 1n)) ^ (h & segMask);
  const f8 = Number((h ^ (h >> 32n)) & 0xffn);
  const fp = fuse8.fingerprints;
  return (fp[Number(h0)] ^ fp[Number(h1)] ^ fp[Number(h2)]) === f8;
}

/**
 * Validates a `C2HB` bucket header and Castagnoli `CRC-32C` checksum (fail-closed).
 */
export function parseC2hbBucketHeader(bucketInput, expectedBucketBytes = null) {
  const bytes = toUint8Array(bucketInput);
  const n = bytes.byteLength;
  if (expectedBucketBytes !== null && expectedBucketBytes !== undefined && n !== expectedBucketBytes) {
    throw new Error(`C2HB bucket size ${n} != expected ${expectedBucketBytes}`);
  }
  if (n < C2HB_HEADER_SIZE) {
    throw new Error(`Truncated C2HB bucket (${n} B < ${C2HB_HEADER_SIZE} B)`);
  }
  if (
    bytes[0] !== 0x43 ||
    bytes[1] !== 0x32 ||
    bytes[2] !== 0x48 ||
    bytes[3] !== 0x42
  ) {
    throw new Error("Invalid C2HB bucket magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, n);
  const nSlots = view.getUint16(4, true);
  const usedBytes = view.getUint16(6, true);
  const overflowHint = view.getUint32(8, true);
  const storedCrc = view.getUint32(12, true);
  const dirEnd = C2HB_HEADER_SIZE + nSlots * C2HB_SLOT_SIZE;
  if (usedBytes < dirEnd || usedBytes > n) {
    throw new Error(
      `Corrupt C2HB bucket usedBytes=${usedBytes} (dirEnd=${dirEnd}, bucketBytes=${n})`,
    );
  }
  const calcCrc = crc32c(bytes.subarray(16), crc32c(bytes.subarray(0, 12)));
  if (calcCrc !== storedCrc) {
    throw new Error(
      `C2HB bucket CRC32C mismatch: stored=0x${storedCrc.toString(16).padStart(8, "0")}, computed=0x${calcCrc.toString(16).padStart(8, "0")}`,
    );
  }
  return { nSlots, usedBytes, overflowHint, crc32cU32: storedCrc };
}

/**
 * Verifies a `C2HB` bucket and binary-searches its sorted 14-byte slot directory for `fp64`.
 */
export function lookupInC2hbBucket(
  bucketInput,
  fp64Input,
  expectedBucketBytes = null,
  valCodec = null,
) {
  const bytes = toUint8Array(bucketInput);
  const header = parseC2hbBucketHeader(bytes, expectedBucketBytes);
  const n = bytes.byteLength;
  const nSlots = header.nSlots;
  if (nSlots === 0) return { header, hit: null };
  const dirEnd = C2HB_HEADER_SIZE + nSlots * C2HB_SLOT_SIZE;
  const view = new DataView(bytes.buffer, bytes.byteOffset, n);
  const target = BigInt(fp64Input) & SIP_MASK64;
  let lo = 0;
  let hi = nSlots;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const off = C2HB_HEADER_SIZE + mid * C2HB_SLOT_SIZE;
    const slotFp = readU64BigInt(view, off, "C2HB.slotFp64");
    if (slotFp < target) {
      lo = mid + 1;
    } else if (slotFp > target) {
      hi = mid;
    } else {
      const offFlag = view.getUint16(off + 8, true);
      const plen = view.getUint16(off + 10, true);
      const idfF16Bits = view.getUint16(off + 12, true);
      const isExtPtr = (offFlag & C2HB_EXT_PTR_FLAG) !== 0;
      const poff = offFlag & C2HB_OFFSET_MASK;
      if (poff < dirEnd || poff + plen > n) {
        throw new Error(
          `Corrupt C2HB slot payload bounds: off=${poff}, len=${plen}, dirEnd=${dirEnd}, B=${n}`,
        );
      }
      const idfF32 = decodeNonNegFp16Value(idfF16Bits, "C2HB.idfF16");
      const payload = bytes.subarray(poff, poff + plen);
      const hit = {
        fp64: slotFp,
        isExtPtr,
        idfF16Bits,
        idfF32,
        payload,
      };
      if (valCodec !== null && valCodec !== undefined) {
        const pView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        if (isExtPtr) {
          if (valCodec === "impact_global_u8") {
            if (payload.byteLength !== C2HB_EXT_PTR_SIZE_U8) {
              throw new Error(
                `Expected ${C2HB_EXT_PTR_SIZE_U8} B u8 ext ptr, got ${payload.byteLength} B`,
              );
            }
            hit.extPtr = {
              extOffset: readU64Number(pView, 0, "C2HB.extOffset"),
              extLen: pView.getUint32(8, true),
              df: pView.getUint32(12, true),
              impactMaxF16Bits: 0,
            };
          } else if (valCodec === "impact_perterm_u4") {
            if (payload.byteLength !== C2HB_EXT_PTR_SIZE_U4) {
              throw new Error(
                `Expected ${C2HB_EXT_PTR_SIZE_U4} B u4 ext ptr, got ${payload.byteLength} B`,
              );
            }
            const maxBits = pView.getUint16(16, true);
            decodeNonNegFp16Value(maxBits, "C2HB.ext.impactMaxF16");
            hit.extPtr = {
              extOffset: readU64Number(pView, 0, "C2HB.extOffset"),
              extLen: pView.getUint32(8, true),
              df: pView.getUint32(12, true),
              impactMaxF16Bits: maxBits,
            };
          } else {
            throw new Error(`Unsupported FSHI0001 valCodec='${String(valCodec)}'`);
          }
        } else if (valCodec === "impact_global_u8") {
          if (payload.byteLength < 4) {
            throw new Error("Truncated C2HB inline u8 payload (< 4 B)");
          }
          hit.inline = {
            df: pView.getUint32(0, true),
            impactMaxF16Bits: 0,
            blocks: payload.subarray(4),
          };
        } else if (valCodec === "impact_perterm_u4") {
          if (payload.byteLength < 6) {
            throw new Error("Truncated C2HB inline u4 payload (< 6 B)");
          }
          const maxBits = pView.getUint16(4, true);
          decodeNonNegFp16Value(maxBits, "C2HB.inline.impactMaxF16");
          hit.inline = {
            df: pView.getUint32(0, true),
            impactMaxF16Bits: maxBits,
            blocks: payload.subarray(6),
          };
        } else {
          throw new Error(`Unsupported FSHI0001 valCodec='${String(valCodec)}'`);
        }
      }
      return { header, hit };
    }
  }
  return { header, hit: null };
}

// ---------------------------------------------------------------------------
// Shared Lexical Tokenizer & Tiered Posting Block Decoders (VByte/OptPFD/EF128)
// ---------------------------------------------------------------------------

const LEXICAL_TOKEN_RE = /[\p{L}\p{N}]+/gu;

function isAsciiLetterCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiLowerCode(c) {
  return c >= 97 && c <= 122;
}

function isAsciiUpperCode(c) {
  return c >= 65 && c <= 90;
}

function rejoinLinebreakHyphens(text) {
  const n = text.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (
      i >= 2 &&
      (ch === 0x2d || ch === 0x00ad || ch === 0x2010 || ch === 0x2011)
    ) {
      let j = i + 1;
      if (j < n && text.charCodeAt(j) === 0x0d) j += 1;
      if (j < n && text.charCodeAt(j) === 0x0a) {
        j += 1;
        while (j < n && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09)) {
          j += 1;
        }
        if (j + 1 < n) {
          const p2 = text.charCodeAt(i - 2);
          const p1 = text.charCodeAt(i - 1);
          const n0 = text.charCodeAt(j);
          const n1 = text.charCodeAt(j + 1);
          const prevAlpha = isAsciiLetterCode(p2) && isAsciiLetterCode(p1);
          const nextLower = isAsciiLowerCode(n0) && isAsciiLowerCode(n1);
          const prevUpper = isAsciiUpperCode(p2) && isAsciiUpperCode(p1);
          const nextUpper = isAsciiUpperCode(n0) && isAsciiUpperCode(n1);
          if ((prevAlpha && nextLower) || (prevUpper && nextUpper)) {
            i = j;
            continue;
          }
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * Unicode alphanumeric lexical tokenizer matching Python `tokenize_lexical` and Rust `bm25::tokenize_lexical`.
 */
export function tokenizeLexical(
  text,
  lowercase = true,
  minTokenLen = 1,
  dehyphenateLinebreaks = false,
) {
  if (typeof text !== "string" || text.length === 0) return [];
  const src =
    dehyphenateLinebreaks && (text.includes("\n") || text.includes("\r"))
      ? rejoinLinebreakHyphens(text)
      : text;
  const effMin = Math.max(1, minTokenLen | 0);
  const normSrc = lowercase ? src.toLowerCase() : src;
  const matches = normSrc.match(LEXICAL_TOKEN_RE);
  if (!matches) return [];
  const out = [];
  for (let i = 0; i < matches.length; i++) {
    const tok = matches[i];
    if (effMin <= 1 || [...tok].length >= effMin) {
      out.push(tok);
    }
  }
  return out;
}

// Matches `ux_query.rs`: 3-char minimum prefix, 0.5 weight, and bounded scans.
const PREFIX_MIN_CHARS = 3;
const PREFIX_MATCH_WEIGHT = 0.5;
const DEFAULT_MAX_PREFIX_SCAN = 4096;
const DEFAULT_MAX_TYPO_CANDIDATES = 2048;
const UNSORTED_TYPO_MAX_VOCAB = 50000;
const TYPO_MIN_CHARS = 4;
const TYPO_MAX_CHARS = 64;
const UX_UTF8_ENCODER = new TextEncoder();

function compareUtf8Bytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function nextPrefixBytes(prefix) {
  const out = Array.from(prefix);
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last < 255) {
      out[out.length - 1] = last + 1;
      return new Uint8Array(out);
    }
    out.pop();
  }
  return null;
}

function isUxIdentifierLike(token) {
  // Skip any token containing an ASCII digit (e.g. "401k", "fp16", "1099-MISC", "12345").
  return Boolean(token && /\d/.test(token));
}

function toNonNegU32(value, fallback) {
  if (value == null) return fallback;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0xffffffff, Math.max(0, n));
}

function buildPaddedBigramList(chars) {
  const out = [];
  if (chars.length === 0) return out;
  const START = "\u0000";
  const END = "\u0001";
  let prev = START;
  for (let i = 0; i < chars.length; i++) {
    out.push(`${prev}\u0002${chars[i]}`);
    prev = chars[i];
  }
  out.push(`${prev}\u0002${END}`);
  out.sort();
  return out;
}

function sortedBigramIntersectionCount(a, b) {
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    if (a[i] < b[j]) i += 1;
    else if (a[i] > b[j]) j += 1;
    else {
      shared += 1;
      i += 1;
      j += 1;
    }
  }
  return shared;
}

function trueDamerauLevenshteinJs(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const maxDist = m + n;
  const cols = n + 2;
  const d = new Int32Array((m + 2) * cols);
  d[0] = maxDist;
  for (let i = 0; i <= m; i++) {
    d[(i + 1) * cols] = maxDist;
    d[(i + 1) * cols + 1] = i;
  }
  for (let j = 0; j <= n; j++) {
    d[j + 1] = maxDist;
    d[cols + j + 1] = j;
  }
  const da = new Map();
  for (let i = 1; i <= m; i++) {
    const ai = a[i - 1];
    let db = 0;
    for (let j = 1; j <= n; j++) {
      const bj = b[j - 1];
      const k = da.get(bj) ?? 0;
      const l = db;
      const cost = ai === bj ? 0 : 1;
      if (cost === 0) db = j;
      const sub = d[i * cols + j] + cost;
      const ins = d[(i + 1) * cols + j] + 1;
      const del = d[i * cols + (j + 1)] + 1;
      const trans = d[k * cols + l] + (i - k - 1) + 1 + (j - l - 1);
      d[(i + 1) * cols + (j + 1)] = Math.min(sub, ins, del, trans);
    }
    da.set(ai, i);
  }
  return d[(m + 1) * cols + (n + 1)];
}

function subtractTidRanges(targetStart, targetEnd, visited) {
  let cur = [[targetStart, targetEnd]];
  for (const [vs, ve] of visited) {
    const next = [];
    for (const [s, e] of cur) {
      if (ve <= s || vs >= e) {
        next.push([s, e]);
      } else {
        if (s < vs) next.push([s, vs]);
        if (ve < e) next.push([ve, e]);
      }
    }
    cur = next;
  }
  return cur;
}

/** Returns the trailing lexical word (`>= 3` chars), or "" when ending on a separator or too short. */
export function trailingWord(text, lowercase = true) {
  const word = /[\p{L}\p{N}]+$/u.exec(typeof text === "string" ? text : "")?.[0] ?? "";
  if ([...word].length < PREFIX_MIN_CHARS) return "";
  return lowercase ? word.toLowerCase() : word;
}

function decodeVbyteInto(buf, count, offset, out) {
  let pos = offset;
  const n = buf.byteLength;
  for (let i = 0; i < count; i++) {
    let val = 0;
    let shift = 0;
    while (true) {
      if (pos >= n) throw new Error("Truncated VByte stream");
      const b = buf[pos++];
      val = (val | ((b & 0x7f) << shift)) >>> 0;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) throw new Error("Corrupt VByte stream (>35-bit shift)");
    }
    out[i] = val;
  }
  return pos;
}

function unpackFixedBitsLeInto(buf, count, bitwidth, offset, out) {
  if (bitwidth > 32) throw new Error(`Invalid bitwidth=${bitwidth} > 32`);
  if (count === 0 || bitwidth === 0) {
    out.fill(0, 0, count);
    return offset;
  }
  const nBytes = Math.ceil((count * bitwidth) / 8);
  const end = offset + nBytes;
  if (end > buf.byteLength) throw new Error("Truncated bit-packed posting block");
  if (bitwidth === 8) {
    for (let i = 0; i < count; i++) out[i] = buf[offset + i];
    return end;
  }
  if (bitwidth === 16) {
    const view = new DataView(buf.buffer, buf.byteOffset + offset, nBytes);
    for (let i = 0; i < count; i++) out[i] = view.getUint16(i * 2, true);
    return end;
  }
  if (bitwidth === 32) {
    const view = new DataView(buf.buffer, buf.byteOffset + offset, nBytes);
    for (let i = 0; i < count; i++) out[i] = view.getUint32(i * 4, true);
    return end;
  }
  if (bitwidth === 4 && (count & 1) === 0) {
    const pairs = count >>> 1;
    for (let i = 0; i < pairs; i++) {
      const b = buf[offset + i];
      out[i * 2] = b & 0x0f;
      out[i * 2 + 1] = b >>> 4;
    }
    return end;
  }
  const bwBig = BigInt(bitwidth);
  const mask = (1n << bwBig) - 1n;
  let bitBuf = 0n;
  let bitCnt = 0n;
  let byteIdx = offset;
  for (let i = 0; i < count; i++) {
    while (bitCnt < bwBig) {
      bitBuf |= BigInt(buf[byteIdx++]) << bitCnt;
      bitCnt += 8n;
    }
    out[i] = Number(bitBuf & mask) >>> 0;
    bitBuf >>= bwBig;
    bitCnt -= bwBig;
  }
  return end;
}

function decodeOptPfdBlockInto(buf, count, offset, out) {
  if (offset + 2 > buf.byteLength) throw new Error("Truncated OptPFD block header");
  const b0 = buf[offset];
  const nExc = buf[offset + 1];
  if ((b0 & 0x80) !== 0) throw new Error("Invalid OptPFD header");
  const hiCode = (b0 >>> 5) & 0x03;
  const b = b0 & 0x1f;
  let pos = offset + 2;
  if (b === 31 && hiCode === 3 && nExc === 0) {
    return unpackFixedBitsLeInto(buf, count, 32, pos, out);
  }
  pos = unpackFixedBitsLeInto(buf, count, b, pos, out);
  if (nExc > 0) {
    const hiBytes = hiCode + 1;
    const excEnd = pos + nExc * (1 + hiBytes);
    if (excEnd > buf.byteLength) throw new Error("Truncated OptPFD exceptions");
    const posBase = pos;
    pos += nExc;
    for (let e = 0; e < nExc; e++) {
      const slot = buf[posBase + e];
      if (slot >= count) throw new Error(`OptPFD exception slot ${slot} >= count ${count}`);
      let hv = 0;
      for (let k = 0; k < hiBytes; k++) {
        hv = (hv | (buf[pos + k] << (8 * k))) >>> 0;
      }
      pos += hiBytes;
      out[slot] = (out[slot] | ((hv << b) >>> 0)) >>> 0;
    }
  }
  return pos;
}

function decodeEf128BlockInto(buf, count, base, offset, out) {
  if (count > 128) throw new Error(`EF128 count=${count} > 128`);
  if (offset + 2 > buf.byteLength) throw new Error("Truncated EF128 block header");
  const b0 = buf[offset];
  if ((b0 & 0x80) === 0) throw new Error("Invalid EF128 header");
  const loB = b0 & 0x3f;
  if (loB > 32) throw new Error(`EF128 loB=${loB} > 32`);
  const hiNbytes = buf[offset + 1];
  const hiStart = offset + 2;
  const hiEnd = hiStart + hiNbytes;
  if (hiEnd > buf.byteLength) throw new Error("Truncated EF128 upper unary bitmap");
  const loVals = new Uint32Array(count);
  const endPos = unpackFixedBitsLeInto(buf, count, loB, hiEnd, loVals);
  let k = 0;
  const baseBig = BigInt(base >>> 0);
  const loBBig = BigInt(loB);
  for (let byteIdx = 0; byteIdx < hiNbytes; byteIdx++) {
    let byteVal = buf[hiStart + byteIdx];
    while (byteVal !== 0) {
      const lsb = byteVal & -byteVal;
      const bitInByte = 31 - Math.clz32(lsb);
      const bitPos = (byteIdx << 3) + bitInByte;
      const hiV = BigInt(bitPos - k);
      const docVal = baseBig + ((hiV << loBBig) | BigInt(loVals[k]));
      if (docVal > 0xffffffffn) throw new Error("EF128 docID > u32::MAX");
      out[k] = Number(docVal) >>> 0;
      k += 1;
      if (k === count) return endPos;
      byteVal &= byteVal - 1;
    }
  }
  throw new Error("Corrupt EF128 block: insufficient unary 1-bits");
}

function gapsToDocsCheckedInto(gaps, count, base, out) {
  if (count === 0) return;
  let cur = (base >>> 0) + gaps[0];
  if (cur > 0xffffffff) throw new Error("docID gap overflow");
  out[0] = cur >>> 0;
  for (let i = 1; i < count; i++) {
    cur += 1 + gaps[i];
    if (cur > 0xffffffff) throw new Error("docID gap overflow");
    out[i] = cur >>> 0;
  }
}

/**
 * Decodes one tiered docID block (`VByte`, `OptPFD`, or `EF128`) into `out[0..count]`.
 */
export function decodeTieredDocBlock(buf, count, base, blockSize, offset, out) {
  if (count === 0) return offset;
  if (count > 128) throw new Error(`Tiered doc block count=${count} > 128`);
  if (count < 16) {
    const gaps = new Uint32Array(count);
    const next = decodeVbyteInto(buf, count, offset, gaps);
    gapsToDocsCheckedInto(gaps, count, base, out);
    return next;
  }
  if (offset >= buf.byteLength) throw new Error("Truncated tiered doc block");
  if (count === blockSize && (buf[offset] & 0x80) !== 0) {
    return decodeEf128BlockInto(buf, count, base, offset, out);
  }
  const gaps = new Uint32Array(count);
  const next = decodeOptPfdBlockInto(buf, count, offset, gaps);
  gapsToDocsCheckedInto(gaps, count, base, out);
  return next;
}

/**
 * Decodes one tiered BM25 `tf` block (`allTfEq1` fast path, `VByte`, or `OptPFD` `+1`).
 */
export function decodeTieredTfBlock(buf, count, allTfEq1, offset, out) {
  if (count === 0) return offset;
  if (allTfEq1) {
    out.fill(1, 0, count);
    return offset;
  }
  const next =
    count < 16
      ? decodeVbyteInto(buf, count, offset, out)
      : decodeOptPfdBlockInto(buf, count, offset, out);
  for (let i = 0; i < count; i++) {
    out[i] = (out[i] + 1) >>> 0;
  }
  return next;
}

function unpackBitFlag(bits, idx) {
  if (!bits) return false;
  const b = idx >>> 3;
  if (b >= bits.byteLength) return false;
  return ((bits[b] >>> (idx & 7)) & 1) !== 0;
}

function accumulateInterleavedImpactBlocks({
  blocksBuf,
  df,
  blockSize,
  valCodec,
  k1,
  idfF32,
  impactMaxF16Bits,
  qTf,
  numDocs,
  docIdPerm,
  scores,
}) {
  if (df === 0) return;
  if (df > numDocs) {
    throw new Error(`Interleaved term df=${df} > numDocs=${numDocs}`);
  }
  const buf = toUint8Array(blocksBuf);
  const docsBuf = new Uint32Array(Math.min(blockSize, 128));
  const scale =
    valCodec === "impact_global_u8"
      ? Math.fround(Math.fround(k1 + 1) / 255)
      : Math.fround(decodeNonNegFp16Value(impactMaxF16Bits, "impactMaxF16") / 15);
  const qTfF32 = Math.fround(qTf);
  const isUnitQ = qTfF32 === 1.0;

  let pos = 0;
  let base = 0;
  let rem = df;
  while (rem > 0) {
    const m = Math.min(blockSize, rem);
    pos = decodeTieredDocBlock(buf, m, base, blockSize, pos, docsBuf);
    if (valCodec === "impact_global_u8") {
      if (pos + m > buf.byteLength) {
        throw new Error("Truncated impact_global_u8 posting block");
      }
      for (let i = 0; i < m; i++) {
        const intDoc = docsBuf[i];
        if (intDoc >= numDocs) {
          throw new Error(`Decoded docID ${intDoc} >= numDocs ${numDocs}`);
        }
        const rawSc = Math.fround(idfF32 * Math.fround(buf[pos + i] * scale));
        const sc = isUnitQ ? rawSc : Math.fround(qTfF32 * rawSc);
        const extDoc = docIdPerm ? docIdPerm[intDoc] : intDoc;
        scores[extDoc] = Math.fround(scores[extDoc] + sc);
      }
      pos += m;
    } else if (valCodec === "impact_perterm_u4") {
      const nBytes = (m + 1) >>> 1;
      if (pos + nBytes > buf.byteLength) {
        throw new Error("Truncated impact_perterm_u4 posting block");
      }
      for (let i = 0; i < m; i++) {
        const intDoc = docsBuf[i];
        if (intDoc >= numDocs) {
          throw new Error(`Decoded docID ${intDoc} >= numDocs ${numDocs}`);
        }
        const byteVal = buf[pos + (i >>> 1)];
        const q = (i & 1) === 0 ? (byteVal & 0x0f) : (byteVal >>> 4);
        const rawSc = Math.fround(idfF32 * Math.fround(q * scale));
        const sc = isUnitQ ? rawSc : Math.fround(qTfF32 * rawSc);
        const extDoc = docIdPerm ? docIdPerm[intDoc] : intDoc;
        scores[extDoc] = Math.fround(scores[extDoc] + sc);
      }
      pos += nBytes;
    } else {
      throw new Error(`Unsupported impact valCodec='${String(valCodec)}'`);
    }
    base = (docsBuf[m - 1] + 1) >>> 0;
    rem -= m;
  }
}

/**
 * Fail-closed parser & pure-JS 2-try Range handle for `sparse_hi.meta.bin` (`FSHI0001`).
 *
 * Exposes both parsed metadata fields AND the exact `HashInlineSparseHandle` method interface
 * (`metaJson`, `planTry1`, `planTry2`, `planTry2b`, `scoreResolved`, `free`) so `search_worker.js`
 * can seamlessly run with either WASM `HashInlineSparseHandle` or pure-JS fallback at `<= 1e-6`
 * parity with Python `FSHI1Index` / `_SplitHashInlineSparseReader`.
 */
export function parseHashInlineMeta(input) {
  const container = parseSectionedContainer(input, MAGIC_HASH_INLINE);
  const { header } = container;
  if (String(header.schemaVersion ?? "") !== "1") {
    throw new Error(`Unsupported FSHI0001 schemaVersion='${String(header.schemaVersion)}'`);
  }
  if (header.placementPolicy !== FSHI_PLACEMENT_POLICY) {
    throw new Error(
      `Unsupported FSHI0001 placementPolicy='${String(header.placementPolicy)}'`,
    );
  }
  const numDocs = requireNonNegInt(header, "numDocs", MAGIC_HASH_INLINE);
  const vocabSize = requireNonNegInt(header, "vocabSize", MAGIC_HASH_INLINE);
  const nnz = requireNonNegInt(header, "nnz", MAGIC_HASH_INLINE);
  const hotHeadSize = requireNonNegInt(header, "hotHeadSize", MAGIC_HASH_INLINE);
  if (hotHeadSize > vocabSize) {
    throw new Error(`FSHI0001 hotHeadSize=${hotHeadSize} > vocabSize=${vocabSize}`);
  }
  const bucketBytes = requireNonNegInt(header, "bucketBytes", MAGIC_HASH_INLINE);
  if (bucketBytes !== 4096 && bucketBytes !== 8192) {
    throw new Error(`FSHI0001 bucketBytes must be 4096 or 8192, got ${bucketBytes}`);
  }
  const inlineCapBytes = requireNonNegInt(header, "inlineCapBytes", MAGIC_HASH_INLINE);
  const maxCap = bucketBytes === 4096 ? 512 : 2048;
  if (inlineCapBytes > maxCap || inlineCapBytes > Math.floor((bucketBytes - C2HB_HEADER_SIZE) / 2)) {
    throw new Error(`FSHI0001 inlineCapBytes=${inlineCapBytes} exceeds safe bound for ${bucketBytes}`);
  }
  const alphaTarget = header.alphaTarget;
  if (
    typeof alphaTarget !== "number" ||
    !Number.isFinite(alphaTarget) ||
    alphaTarget <= 0 ||
    alphaTarget > FSHI_MAX_ALPHA_TARGET
  ) {
    throw new Error(
      `FSHI0001 alphaTarget=${String(alphaTarget)} violates (0, ${FSHI_MAX_ALPHA_TARGET}]`,
    );
  }
  const valCodec = String(header.valCodec ?? "");
  if (valCodec !== "impact_global_u8" && valCodec !== "impact_perterm_u4") {
    throw new Error(`FSHI0001 unsupported valCodec='${valCodec}'`);
  }
  const numBuckets = requireNonNegInt(header, "numBuckets", MAGIC_HASH_INLINE);
  if (vocabSize > hotHeadSize && numBuckets < 1) {
    throw new Error("FSHI0001 tail terms present but numBuckets === 0");
  }
  const blockSize =
    header.blockSize !== undefined ? requireNonNegInt(header, "blockSize", MAGIC_HASH_INLINE) : 128;
  if (blockSize < 16 || blockSize > 128 || (blockSize & 1) !== 0) {
    throw new Error(`FSHI0001 invalid blockSize=${blockSize}`);
  }
  const hashSeed = parseU64HexBigInt(header.hashSeed, "FSHI0001.hashSeed");

  const k1 = header.k1;
  const b = header.b;
  const avgdl = header.avgdl;
  if (
    typeof k1 !== "number" || !Number.isFinite(k1) || k1 < 0 ||
    typeof b !== "number" || !Number.isFinite(b) || b < 0 || b > 1 ||
    typeof avgdl !== "number" || !Number.isFinite(avgdl) || avgdl < 0
  ) {
    throw new Error(`FSHI0001 invalid BM25 params: k1=${k1}, b=${b}, avgdl=${avgdl}`);
  }
  const k1F32 = Math.fround(k1);
  if (header.lowercase !== undefined && typeof header.lowercase !== "boolean") {
    throw new Error("FSHI0001 lowercase must be boolean");
  }
  if (header.dehyphenateLinebreaks !== undefined && typeof header.dehyphenateLinebreaks !== "boolean") {
    throw new Error("FSHI0001 dehyphenateLinebreaks must be boolean");
  }
  const lowercase = header.lowercase !== false;
  const minTokenLen =
    header.minTokenLen !== undefined ? requireNonNegInt(header, "minTokenLen", MAGIC_HASH_INLINE) : 1;
  const dehyphenateLinebreaks = header.dehyphenateLinebreaks === true;

  const bfMeta = header.binaryFuse8;
  if (!bfMeta || typeof bfMeta !== "object" || Array.isArray(bfMeta)) {
    throw new Error("FSHI0001 missing mandatory binaryFuse8 header object");
  }
  const bfSeed = parseU64HexBigInt(bfMeta.seed, "FSHI0001.binaryFuse8.seed");
  const bfSegLen = requireNonNegInt(bfMeta, "segmentLength", "FSHI0001.binaryFuse8");
  const bfSegCnt = requireNonNegInt(bfMeta, "segmentCount", "FSHI0001.binaryFuse8");
  const bfArrLen = requireNonNegInt(bfMeta, "arrayLength", "FSHI0001.binaryFuse8");
  if (vocabSize > 0 && bfArrLen === 0) {
    throw new Error("FSHI0001 non-empty vocab requires non-empty binaryFuse8 filter");
  }
  if (bfArrLen === 0) {
    if (bfSegLen !== 0 || bfSegCnt !== 0) {
      throw new Error("FSHI0001 empty binaryFuse8 must have segmentLength=segmentCount=0");
    }
  } else {
    if (bfSegLen < 8 || (bfSegLen & (bfSegLen - 1)) !== 0 || bfSegCnt < 1) {
      throw new Error("FSHI0001 invalid binaryFuse8 segment parameters");
    }
    if ((bfSegCnt + 2) * bfSegLen !== bfArrLen) {
      throw new Error("FSHI0001 binaryFuse8 arrayLength mismatch");
    }
  }

  const bucketsBytes = requireNonNegInt(header, "bucketsBytes", MAGIC_HASH_INLINE);
  if (bucketsBytes !== numBuckets * bucketBytes) {
    throw new Error(
      `FSHI0001 bucketsBytes=${bucketsBytes} != numBuckets*bucketBytes (${numBuckets * bucketBytes})`,
    );
  }
  const extBaseOffset =
    header.extPostingsBaseOffset !== undefined
      ? requireNonNegInt(header, "extPostingsBaseOffset", MAGIC_HASH_INLINE)
      : 0;
  const extBytes = requireNonNegInt(header, "extPostingsBytes", MAGIC_HASH_INLINE);
  if (!Number.isSafeInteger(extBaseOffset + extBytes)) {
    throw new RangeError(
      `FSHI0001 extPostingsBaseOffset (${extBaseOffset}) + extPostingsBytes (${extBytes}) exceeds MAX_SAFE_INTEGER`,
    );
  }
  const bucketsExternal = validateSafeExternalBasename(
    header.bucketsExternal,
    "FSHI0001.bucketsExternal",
  );
  const extPostingsExternal = validateSafeExternalBasename(
    header.extPostingsExternal,
    "FSHI0001.extPostingsExternal",
  );

  const hotFp64 = container.copyTypedSection("hot_fp64_u64", BigUint64Array, hotHeadSize);
  for (let i = 1; i < hotHeadSize; i++) {
    if (hotFp64[i] <= hotFp64[i - 1]) {
      throw new Error(`FSHI0001 hot_fp64_u64 not strictly ascending at index ${i}`);
    }
  }
  const hotExtOffset = container.copyTypedSection("hot_ext_offset_u64", BigUint64Array, hotHeadSize);
  const hotExtLen = container.copyTypedSection("hot_ext_len_u32", Uint32Array, hotHeadSize);
  const hotDf = container.copyTypedSection("hot_df_u32", Uint32Array, hotHeadSize);
  const hotIdfBits = container.copyTypedSection("hot_idf_f16", Uint16Array, hotHeadSize);
  const hotIdfF32 = new Float32Array(hotHeadSize);
  const extBytesBig = BigInt(extBytes);
  for (let i = 0; i < hotHeadSize; i++) {
    hotIdfF32[i] = decodeNonNegFp16Value(hotIdfBits[i], `FSHI0001.hot_idf_f16[${i}]`);
    if (hotDf[i] > numDocs) {
      throw new Error(`FSHI0001 hot_df_u32[${i}]=${hotDf[i]} exceeds numDocs=${numDocs}`);
    }
    if (
      hotExtOffset[i] > extBytesBig ||
      BigInt(hotExtLen[i]) > extBytesBig - hotExtOffset[i]
    ) {
      throw new Error(`FSHI0001 hot_ext_offset + hot_ext_len exceeds extPostingsBytes at ${i}`);
    }
  }
  let hotImpactMaxBits = null;
  if (valCodec === "impact_perterm_u4") {
    hotImpactMaxBits = container.copyTypedSection("hot_impact_max_f16", Uint16Array, hotHeadSize);
    for (let i = 0; i < hotHeadSize; i++) {
      decodeNonNegFp16Value(hotImpactMaxBits[i], `FSHI0001.hot_impact_max_f16[${i}]`);
    }
  }

  const bfBytes = container.copySection("binary_fuse8_u8", bfArrLen);
  const fuse8 = {
    seed: bfSeed,
    segmentLength: bfSegLen,
    segmentCount: bfSegCnt,
    arrayLength: bfArrLen,
    fingerprints: bfBytes,
  };

  let docIdPerm = null;
  if (container.hasSection("doc_id_perm_u32") && container.requireSection("doc_id_perm_u32").nbytes > 0) {
    const perm = container.copyTypedSection("doc_id_perm_u32", Uint32Array, numDocs);
    const seen = new Uint8Array(numDocs);
    for (let i = 0; i < numDocs; i++) {
      const ext = perm[i];
      if (ext >= numDocs) {
        throw new Error(`FSHI0001 doc_id_perm_u32[${i}]=${ext} out of bounds (numDocs=${numDocs})`);
      }
      if (seen[ext] !== 0) {
        throw new Error(`FSHI0001 duplicate doc_id_perm_u32 target ${ext}`);
      }
      seen[ext] = 1;
    }
    docIdPerm = perm;
  }

  function lookupHotIndex(fp64) {
    let lo = 0;
    let hi = hotHeadSize;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const v = hotFp64[mid];
      if (v < fp64) lo = mid + 1;
      else if (v > fp64) hi = mid;
      else return mid;
    }
    return -1;
  }

  function mapBuckets(bucketIds, bucketBytesBuf) {
    const bBuf = toUint8Array(bucketBytesBuf);
    const expectedLen = bucketIds.length * bucketBytes;
    if (bBuf.byteLength !== expectedLen) {
      throw new Error(
        `bucketBytes length ${bBuf.byteLength} != bucketIds.length * bucketBytes (${expectedLen})`,
      );
    }
    const map = new Map();
    for (let i = 0; i < bucketIds.length; i++) {
      const bid = bucketIds[i];
      if (!Number.isInteger(bid) || bid < 0 || bid >= numBuckets) {
        throw new RangeError(`bucketId ${bid} out of range (numBuckets=${numBuckets})`);
      }
      if (map.has(bid)) {
        throw new Error(`Duplicate bucketId ${bid}`);
      }
      map.set(bid, bBuf.subarray(i * bucketBytes, (i + 1) * bucketBytes));
    }
    return map;
  }

  function metaJson() {
    return JSON.stringify({
      magic: MAGIC_HASH_INLINE,
      kind: "fshi0001",
      numDocs,
      vocabSize,
      nnz,
      hotHeadSize,
      numBuckets,
      bucketBytes,
      inlineCapBytes,
      alphaTarget,
      valCodec,
      postingLayout: "interleaved",
      bucketsBytes,
      extBaseOffset,
      extBytes,
      hasDocIdPerm: docIdPerm !== null,
      fuse8ArrayLength: bfArrLen,
      k1,
      b,
      avgdl,
      lowercase,
      minTokenLen,
      dehyphenateLinebreaks,
      blockSize,
    });
  }

  function planTry1(queryText, maxTerms = undefined) {
    const toks = tokenizeLexical(
      typeof queryText === "string" ? queryText : "",
      lowercase,
      minTokenLen,
      dehyphenateLinebreaks,
    );
    const uniqOrder = [];
    const uniqPos = new Map();
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i];
      const existing = uniqPos.get(tok);
      if (existing !== undefined) {
        uniqOrder[existing].qTf += 1;
      } else {
        uniqPos.set(tok, uniqOrder.length);
        uniqOrder.push({ term: tok, qTf: 1 });
      }
    }

    let hotItems = [];
    let tailItems = [];
    let oovFuse8Rejected = 0;

    for (let ordIdx = 0; ordIdx < uniqOrder.length; ordIdx++) {
      const { term, qTf } = uniqOrder[ordIdx];
      const { fp64, b1, b2 } = hashTermAll(hashSeed, term, numBuckets);
      const hotIdx = lookupHotIndex(fp64);
      if (hotIdx >= 0) {
        const start = extBaseOffset + Number(hotExtOffset[hotIdx]);
        const end = start + hotExtLen[hotIdx];
        const idfF32 = hotIdfF32[hotIdx];
        hotItems.push({
          priority: Math.fround(idfF32 * Math.fround(qTf)),
          fp64,
          ordIdx,
          qTf,
          start,
          end,
          df: hotDf[hotIdx],
          idfF32,
          impactMaxF16Bits: hotImpactMaxBits ? hotImpactMaxBits[hotIdx] : 0,
        });
        continue;
      }
      if (!binaryFuse8Contains(fuse8, fp64)) {
        oovFuse8Rejected += 1;
        continue;
      }
      if (numBuckets > 0) {
        tailItems.push({ fp64, ordIdx, qTf, b1, b2 });
      }
    }

    if (maxTerms !== undefined && maxTerms !== null) {
      const lim = validateStrictNonNegIntValue(maxTerms, "maxTerms");
      if (lim > 0xffffffff) {
        throw new RangeError(`maxTerms=${lim} exceeds uint32 maximum (4294967295)`);
      }
      if (lim === 0) {
        hotItems = [];
        tailItems = [];
      } else if (tailItems.length + hotItems.length > lim) {
        tailItems.sort((a, c) => (a.fp64 < c.fp64 ? -1 : a.fp64 > c.fp64 ? 1 : 0));
        if (tailItems.length >= lim) {
          tailItems = tailItems.slice(0, lim);
          hotItems = [];
        } else {
          const rem = lim - tailItems.length;
          hotItems.sort(
            (a, c) =>
              c.priority - a.priority || (a.fp64 < c.fp64 ? -1 : a.fp64 > c.fp64 ? 1 : 0),
          );
          hotItems = hotItems.slice(0, rem);
        }
      }
    }

    const hotExtTerms = [];
    for (const h of hotItems) {
      if (h.df > 0 && h.end > h.start) {
        hotExtTerms.push({
          ordIdx: h.ordIdx,
          fp64Hex: formatU64HexBigInt(h.fp64),
          qTf: h.qTf,
          start: h.start,
          end: h.end,
          df: h.df,
          idfF32: h.idfF32,
          idfF32Bits: f32ToBits(h.idfF32),
          impactMaxF16Bits: h.impactMaxF16Bits,
        });
      }
    }

    const uniqB1 = new Set();
    const tailTerms = tailItems.map(t => {
      uniqB1.add(t.b1);
      return {
        ordIdx: t.ordIdx,
        fp64Hex: formatU64HexBigInt(t.fp64),
        qTf: t.qTf,
        b1: t.b1,
        b2: t.b2,
      };
    });
    const b1Buckets = Array.from(uniqB1)
      .sort((a, c) => a - c)
      .map(bid => ({
        bucketId: bid,
        start: bid * bucketBytes,
        end: (bid + 1) * bucketBytes,
      }));

    return JSON.stringify({
      phase: "try1",
      uniqueTokens: uniqOrder.length,
      oovFuse8Rejected,
      hotExtTerms,
      allExtTerms: hotExtTerms.slice(),
      b1Buckets,
      tailTerms,
      resolvedInline: [],
      unresolvedTailTerms: [],
    });
  }

  function planTry2(planJson, bucketIds, bucketBytesBuf) {
    const plan1 = typeof planJson === "string" ? JSON.parse(planJson) : planJson;
    if (!plan1 || plan1.phase !== "try1") {
      throw new Error("planTry2 requires a try1 plan JSON from planTry1");
    }
    const hotExtIn = Array.isArray(plan1.hotExtTerms) ? plan1.hotExtTerms : [];
    const tailTermsIn = Array.isArray(plan1.tailTerms) ? plan1.tailTerms : [];
    const bMap = mapBuckets(bucketIds, bucketBytesBuf);

    const resolvedInline = [];
    const try2ExtTerms = [];
    const unresolvedTailTerms = [];
    const newTry2Buckets = new Set();

    for (const t of tailTermsIn) {
      const fp64 = parseU64HexBigInt(t.fp64Hex, "tailTerm.fp64Hex");
      const b1 = validateStrictNonNegIntValue(t.b1, "tailTerm.b1");
      const b2 = validateStrictNonNegIntValue(t.b2, "tailTerm.b2");
      if (b1 >= numBuckets || b2 >= numBuckets) {
        throw new RangeError(`tailTerm b1=${b1}/b2=${b2} out of range (numBuckets=${numBuckets})`);
      }
      const b1Slice = bMap.get(b1);
      if (!b1Slice) {
        throw new Error(`planTry2 missing fetched b1 bucket ${b1}`);
      }
      const { header: hdr1, hit } = lookupInC2hbBucket(b1Slice, fp64, bucketBytes, valCodec);
      if (hdr1.overflowHint >= numBuckets) {
        throw new Error(
          `FSHI0001 C2HB overflowHint=${hdr1.overflowHint} >= numBuckets=${numBuckets}`,
        );
      }
      if (hit) {
        if (hit.isExtPtr) {
          const ptr = hit.extPtr;
          if (
            !Number.isSafeInteger(ptr.extOffset) ||
            !Number.isSafeInteger(ptr.extLen) ||
            !Number.isSafeInteger(ptr.extOffset + ptr.extLen) ||
            ptr.extOffset + ptr.extLen > extBytes ||
            !Number.isSafeInteger(extBaseOffset + ptr.extOffset + ptr.extLen)
          ) {
            throw new Error("FSHI0001 C2HB ext pointer exceeds extPostingsBytes or safe integer bounds");
          }
          if (ptr.df > numDocs) {
            throw new Error("FSHI0001 C2HB ext df > numDocs");
          }
          if (ptr.df > 0 && ptr.extLen > 0) {
            const start = extBaseOffset + ptr.extOffset;
            try2ExtTerms.push({
              ordIdx: t.ordIdx,
              fp64Hex: t.fp64Hex,
              qTf: t.qTf,
              start,
              end: start + ptr.extLen,
              df: ptr.df,
              idfF32: hit.idfF32,
              idfF32Bits: f32ToBits(hit.idfF32),
              idfF16Bits: hit.idfF16Bits,
              impactMaxF16Bits: ptr.impactMaxF16Bits,
            });
          }
        } else {
          const inl = hit.inline;
          if (inl.df > numDocs) {
            throw new Error("FSHI0001 C2HB inline df > numDocs");
          }
          if (inl.df > 0) {
            resolvedInline.push({
              ordIdx: t.ordIdx,
              fp64Hex: t.fp64Hex,
              qTf: t.qTf,
              bucketId: b1,
            });
          }
        }
      } else {
        const cands = [];
        if (numBuckets > 1 && b2 !== b1) cands.push(b2);
        if (hdr1.overflowHint > 0) {
          for (let step = 1; step <= hdr1.overflowHint; step++) {
            const cand = (b1 + step) % numBuckets;
            if (cand !== b2) cands.push(cand);
          }
        }
        if (cands.length > 0) {
          for (const c of cands) {
            if (!bMap.has(c)) newTry2Buckets.add(c);
          }
          unresolvedTailTerms.push({
            ordIdx: t.ordIdx,
            fp64Hex: t.fp64Hex,
            qTf: t.qTf,
            candidates: cands,
          });
        }
      }
    }

    const try2Buckets = Array.from(newTry2Buckets)
      .sort((a, c) => a - c)
      .map(bid => ({
        bucketId: bid,
        start: bid * bucketBytes,
        end: (bid + 1) * bucketBytes,
      }));
    const allExtTerms = [...hotExtIn, ...try2ExtTerms];
    const needsTry2 =
      try2ExtTerms.length > 0 || try2Buckets.length > 0 || unresolvedTailTerms.length > 0;

    return JSON.stringify({
      phase: "try2",
      needsTry2,
      hotExtTerms: hotExtIn,
      try2ExtTerms,
      allExtTerms,
      try2Buckets,
      resolvedInline,
      unresolvedTailTerms,
      tailTerms: [],
    });
  }

  function planTry2b(try2PlanJson, bucketIds, bucketBytesBuf) {
    const plan2 = typeof try2PlanJson === "string" ? JSON.parse(try2PlanJson) : try2PlanJson;
    if (!plan2 || plan2.phase !== "try2") {
      throw new Error("planTry2b requires a try2 plan JSON from planTry2");
    }
    const hotExtIn = Array.isArray(plan2.hotExtTerms) ? plan2.hotExtTerms : [];
    const try2ExtIn = Array.isArray(plan2.try2ExtTerms) ? plan2.try2ExtTerms : [];
    const resolvedInline = Array.isArray(plan2.resolvedInline) ? plan2.resolvedInline.slice() : [];
    const unresolvedIn = Array.isArray(plan2.unresolvedTailTerms) ? plan2.unresolvedTailTerms : [];
    const bMap = mapBuckets(bucketIds, bucketBytesBuf);

    const try2bExtTerms = [];
    let oovFuse8Fp = 0;

    for (const u of unresolvedIn) {
      const fp64 = parseU64HexBigInt(u.fp64Hex, "unresolvedTailTerm.fp64Hex");
      let matched = false;
      for (const cand of u.candidates) {
        const cSlice = bMap.get(cand);
        if (!cSlice) {
          throw new Error(`planTry2b missing fetched candidate bucket ${cand}`);
        }
        const { hit } = lookupInC2hbBucket(cSlice, fp64, bucketBytes, valCodec);
        if (hit) {
          matched = true;
          if (hit.isExtPtr) {
            const ptr = hit.extPtr;
            if (
              !Number.isSafeInteger(ptr.extOffset) ||
              !Number.isSafeInteger(ptr.extLen) ||
              !Number.isSafeInteger(ptr.extOffset + ptr.extLen) ||
              ptr.extOffset + ptr.extLen > extBytes ||
              !Number.isSafeInteger(extBaseOffset + ptr.extOffset + ptr.extLen)
            ) {
              throw new Error("FSHI0001 C2HB ext pointer exceeds extPostingsBytes or safe integer bounds");
            }
            if (ptr.df > numDocs) {
              throw new Error("FSHI0001 C2HB ext df > numDocs");
            }
            if (ptr.df > 0 && ptr.extLen > 0) {
              const start = extBaseOffset + ptr.extOffset;
              try2bExtTerms.push({
                ordIdx: u.ordIdx,
                fp64Hex: u.fp64Hex,
                qTf: u.qTf,
                start,
                end: start + ptr.extLen,
                df: ptr.df,
                idfF32: hit.idfF32,
                idfF32Bits: f32ToBits(hit.idfF32),
                idfF16Bits: hit.idfF16Bits,
                impactMaxF16Bits: ptr.impactMaxF16Bits,
              });
            }
          } else {
            const inl = hit.inline;
            if (inl.df > numDocs) {
              throw new Error("FSHI0001 C2HB inline df > numDocs");
            }
            if (inl.df > 0) {
              resolvedInline.push({
                ordIdx: u.ordIdx,
                fp64Hex: u.fp64Hex,
                qTf: u.qTf,
                bucketId: cand,
              });
            }
          }
          break;
        }
      }
      if (!matched) oovFuse8Fp += 1;
    }

    const allExtTerms = [...hotExtIn, ...try2ExtIn, ...try2bExtTerms];
    return JSON.stringify({
      phase: "try2b",
      needsTry2b: try2bExtTerms.length > 0,
      oovFuse8Fp,
      hotExtTerms: hotExtIn,
      try2ExtTerms: try2ExtIn,
      try2bExtTerms,
      allExtTerms,
      resolvedInline,
      unresolvedTailTerms: [],
      tailTerms: [],
    });
  }

  function scoreResolved(
    resolvedPlanJson,
    bucketIds,
    bucketBytesBuf,
    extPayloadsBuf,
    extOffsets,
    topK,
    tombstonesBitset,
    allowIds,
    outIds,
    outScores,
  ) {
    let validTomb = null;
    if (tombstonesBitset !== undefined && tombstonesBitset !== null) {
      validTomb = parseTombstonesBitset(tombstonesBitset, numDocs);
    }
    let allowMask = null;
    if (allowIds !== undefined && allowIds !== null) {
      allowMask = new Uint8Array(numDocs);
      for (let i = 0; i < allowIds.length; i++) {
        const d = allowIds[i];
        if (typeof d !== "number" || !Number.isSafeInteger(d) || d < 0 || d >= numDocs) {
          throw new RangeError(`allowIds entry ${String(d)} out of range (numDocs=${numDocs})`);
        }
        allowMask[d] = 1;
      }
    }

    const plan =
      typeof resolvedPlanJson === "string" ? JSON.parse(resolvedPlanJson) : resolvedPlanJson;
    if (!plan || typeof plan !== "object") {
      throw new Error("scoreResolved requires a resolved plan JSON");
    }
    if (Array.isArray(plan.tailTerms) && plan.tailTerms.length > 0) {
      throw new Error("scoreResolved received unprobed tailTerms; run planTry2 first");
    }
    if (Array.isArray(plan.unresolvedTailTerms) && plan.unresolvedTailTerms.length > 0) {
      throw new Error("scoreResolved received unresolvedTailTerms; run planTry2b first");
    }
    const resolvedInline = Array.isArray(plan.resolvedInline) ? plan.resolvedInline : [];
    const allExtTerms = Array.isArray(plan.allExtTerms) ? plan.allExtTerms : [];

    if (extOffsets.length !== allExtTerms.length + 1) {
      throw new Error(
        `scoreResolved extOffsets length ${extOffsets.length} != allExtTerms.length + 1 (${allExtTerms.length + 1})`,
      );
    }
    const extBuf = toUint8Array(extPayloadsBuf);
    const bMap = mapBuckets(bucketIds, bucketBytesBuf);

    const jobs = [];
    for (const item of resolvedInline) {
      const fp64 = parseU64HexBigInt(item.fp64Hex, "resolvedInline.fp64Hex");
      const bid = validateStrictNonNegIntValue(item.bucketId, "resolvedInline.bucketId");
      if (!bMap.has(bid)) {
        throw new Error(`scoreResolved missing bucketId ${bid} for inline hit`);
      }
      jobs.push({
        kind: "inline",
        ordIdx: item.ordIdx,
        fp64,
        qTf: item.qTf,
        bucketId: bid,
      });
    }
    for (let i = 0; i < allExtTerms.length; i++) {
      const t = allExtTerms[i];
      const s0 = extOffsets[i];
      const s1 = extOffsets[i + 1];
      const expectedLen = t.end - t.start;
      if (s1 < s0 || s1 > extBuf.byteLength || s1 - s0 !== expectedLen) {
        throw new Error(
          `scoreResolved ext slice ${i} bounds [${s0}, ${s1}) mismatch expectedLen=${expectedLen}`,
        );
      }
      const idfF32 =
        typeof t.idfF32Bits === "number"
          ? bitsToF32(t.idfF32Bits)
          : typeof t.idfF16Bits === "number"
            ? decodeNonNegFp16Value(t.idfF16Bits, "allExtTerm.idfF16Bits")
            : Math.fround(t.idfF32);
      if (!Number.isFinite(idfF32) || idfF32 < 0) {
        throw new Error(`scoreResolved invalid idfF32 for ext term ${i}`);
      }
      jobs.push({
        kind: "ext",
        ordIdx: t.ordIdx,
        qTf: t.qTf,
        s0,
        s1,
        df: t.df,
        idfF32,
        impactMaxF16Bits: t.impactMaxF16Bits ?? 0,
      });
    }

    const k = Math.min(topK | 0, outIds.length, outScores.length);
    if (k <= 0) return 0;
    if (numDocs === 0 || jobs.length === 0) {
      outIds.fill(-1, 0, k);
      outScores.fill(-1e30, 0, k);
      return 0;
    }

    jobs.sort((a, c) => a.ordIdx - c.ordIdx);
    const scores = new Float32Array(numDocs);

    for (const job of jobs) {
      if (job.kind === "inline") {
        const bSlice = bMap.get(job.bucketId);
        const { hit } = lookupInC2hbBucket(bSlice, job.fp64, bucketBytes, valCodec);
        if (!hit || hit.isExtPtr) {
          throw new Error(`scoreResolved expected inline hit in bucket ${job.bucketId}`);
        }
        accumulateInterleavedImpactBlocks({
          blocksBuf: hit.inline.blocks,
          df: hit.inline.df,
          blockSize,
          valCodec,
          k1: k1F32,
          idfF32: hit.idfF32,
          impactMaxF16Bits: hit.inline.impactMaxF16Bits,
          qTf: job.qTf,
          numDocs,
          docIdPerm,
          scores,
        });
      } else {
        accumulateInterleavedImpactBlocks({
          blocksBuf: extBuf.subarray(job.s0, job.s1),
          df: job.df,
          blockSize,
          valCodec,
          k1: k1F32,
          idfF32: job.idfF32,
          impactMaxF16Bits: job.impactMaxF16Bits,
          qTf: job.qTf,
          numDocs,
          docIdPerm,
          scores,
        });
      }
    }

    const hits = [];
    for (let docId = 0; docId < numDocs; docId++) {
      const sc = scores[docId];
      if (!(sc > 0) || !Number.isFinite(sc)) continue;
      if (validTomb && isDocTombstoned(validTomb, docId)) continue;
      if (allowMask && allowMask[docId] === 0) continue;
      hits.push({ docId, sc });
    }
    hits.sort((a, c) => c.sc - a.sc || a.docId - c.docId);
    const got = Math.min(k, hits.length);
    for (let i = 0; i < got; i++) {
      outIds[i] = hits[i].docId;
      outScores[i] = hits[i].sc;
    }
    for (let i = got; i < k; i++) {
      outIds[i] = -1;
      outScores[i] = -1e30;
    }
    return got;
  }

  return {
    magic: MAGIC_HASH_INLINE,
    kind: "fshi0001",
    header,
    numDocs,
    vocabSize,
    nnz,
    hotHeadSize,
    numBuckets,
    bucketBytes,
    inlineCapBytes,
    alphaTarget,
    valCodec,
    postingLayout: "interleaved",
    interleaved: true,
    blockSize,
    hashSeed,
    k1,
    b,
    avgdl,
    lowercase,
    minTokenLen,
    dehyphenateLinebreaks,
    bucketsExternal,
    bucketsBytes,
    extPostingsExternal,
    extBaseOffset,
    extBytes,
    fuse8,
    docIdPerm,
    hasDocIdPerm: docIdPerm !== null,
    metaJson,
    planTry1,
    planTry2,
    planTry2b,
    scoreResolved,
    free() {},
  };
}

/**
 * Pure-JS `FSBM0002` / `FSBM0003` Range engine implementing the exact `SparseEngineHandle` Range ABI
 * (`metaJson`, `planRangeTerms`, `termByteRanges`, `scoreRangeSlices`, `free`) across
 * split `tf_optpfd` AND interleaved `tf_optpfd` (including stripped block tables),
 * `impact_global_u8`, and `impact_perterm_u4` at `<= 1e-6` parity with Rust & Python.
 */
export function createPureJsFsbm2RangeEngine(metaBytesInput) {
  const container = parseSectionedContainer(metaBytesInput, [MAGIC_BM25, MAGIC_BM25_CORPUS]);
  const { magic, header } = container;
  const isCorpusIdf = magic === MAGIC_BM25_CORPUS;
  const hasCorpusStats = container.hasSection("corpus_stats_json");
  if (isCorpusIdf !== hasCorpusStats) {
    throw new Error("FSBM0003 magic and corpus_stats_json section must appear together");
  }
  const expectedSchema = isCorpusIdf ? "3" : "2";
  if (header.schemaVersion !== undefined && String(header.schemaVersion) !== expectedSchema) {
    throw new Error(
      `${magic} invalid schemaVersion='${String(header.schemaVersion)}' (expected '${expectedSchema}')`,
    );
  }
  const numDocs = requireNonNegInt(header, "numDocs", magic);
  const vocabSize = requireNonNegInt(header, "vocabSize", magic);
  const nnz = header.nnz !== undefined ? requireNonNegInt(header, "nnz", magic) : 0;
  const blockSize =
    header.blockSize !== undefined ? requireNonNegInt(header, "blockSize", magic) : 128;
  if (blockSize < 16 || blockSize > 128 || (blockSize & 1) !== 0) {
    throw new Error(`FSBM0002 blockSize must be an even integer in 16..=128, got ${blockSize}`);
  }
  const postingLayout = header.postingLayout === undefined ? "split" : String(header.postingLayout);
  const valCodec = header.valCodec === undefined ? "tf_optpfd" : String(header.valCodec);
  if (postingLayout !== "split" && postingLayout !== "interleaved") {
    throw new Error(`FSBM0002 unsupported postingLayout='${postingLayout}'`);
  }
  if (!VALID_FSBM2_VAL_CODECS.has(valCodec)) {
    throw new Error(`FSBM0002 unsupported valCodec='${valCodec}'`);
  }
  if (postingLayout === "split" && valCodec !== "tf_optpfd") {
    throw new Error(`FSBM0002 split layout requires valCodec='tf_optpfd', got '${valCodec}'`);
  }
  const interleaved = postingLayout === "interleaved";
  const k1 = Math.fround(Number(header.k1));
  const b = Math.fround(Number(header.b));
  const avgdl = Math.fround(Number(header.avgdl));
  if (!Number.isFinite(k1) || k1 < 0 || !Number.isFinite(b) || b < 0 || b > 1 || !Number.isFinite(avgdl) || avgdl < 0) {
    throw new Error("FSBM0002 invalid BM25 params");
  }
  const lowercase = header.lowercase !== false;
  const minTokenLen =
    header.minTokenLen !== undefined ? requireNonNegInt(header, "minTokenLen", MAGIC_BM25) : 1;
  const dehyphenateLinebreaks = header.dehyphenateLinebreaks === true;

  const termDf = container.copyTypedSection("term_df_u32", Uint32Array, vocabSize);
  for (let tid = 0; tid < vocabSize; tid++) {
    if (termDf[tid] > numDocs) {
      throw new Error(`FSBM0002 term_df_u32[${tid}]=${termDf[tid]} exceeds numDocs=${numDocs}`);
    }
  }
  const termDocOffsets = container.copyTypedSection(
    interleaved ? "term_interleaved_offsets_u64" : "term_doc_offsets_u64",
    BigUint64Array,
    vocabSize + 1,
  );
  for (let i = 0; i < vocabSize; i++) {
    if (termDocOffsets[i + 1] < termDocOffsets[i]) {
      throw new Error(`FSBM0002 term doc offsets not monotonic at index ${i + 1}`);
    }
  }
  const termValOffsets = interleaved
    ? null
    : container.copyTypedSection("term_tf_offsets_u64", BigUint64Array, vocabSize + 1);
  if (termValOffsets) {
    for (let i = 0; i < vocabSize; i++) {
      if (termValOffsets[i + 1] < termValOffsets[i]) {
        throw new Error(`FSBM0002 term_tf_offsets_u64 not monotonic at index ${i + 1}`);
      }
    }
  }

  const termBlockOffsets = new Uint32Array(vocabSize + 1);
  if (container.hasSection("term_block_offsets_u32") && container.requireSection("term_block_offsets_u32").nbytes > 0) {
    termBlockOffsets.set(container.copyTypedSection("term_block_offsets_u32", Uint32Array, vocabSize + 1));
    if (termBlockOffsets[0] !== 0) {
      throw new Error(`FSBM0002 term_block_offsets_u32[0] must be 0, got ${termBlockOffsets[0]}`);
    }
    let expectedBlk = 0;
    for (let i = 0; i < vocabSize; i++) {
      expectedBlk += Math.ceil(termDf[i] / blockSize);
      if (termBlockOffsets[i + 1] !== expectedBlk) {
        throw new Error(
          `FSBM0002 term_block_offsets_u32[${i + 1}]=${termBlockOffsets[i + 1]} != expected ${expectedBlk}`,
        );
      }
    }
  } else {
    let accBlk = 0;
    for (let i = 0; i < vocabSize; i++) {
      accBlk += Math.ceil(termDf[i] / blockSize);
      termBlockOffsets[i + 1] = accBlk;
    }
  }
  const totalBlocks = termBlockOffsets[vocabSize];

  let docIdPerm = null;
  if (container.hasSection("doc_id_perm_u32") && container.requireSection("doc_id_perm_u32").nbytes > 0) {
    const perm = container.copyTypedSection("doc_id_perm_u32", Uint32Array, numDocs);
    const seen = new Uint8Array(numDocs);
    for (let i = 0; i < numDocs; i++) {
      const ext = perm[i];
      if (ext >= numDocs) {
        throw new Error(`FSBM0002 doc_id_perm_u32[${i}]=${ext} out of bounds (numDocs=${numDocs})`);
      }
      if (seen[ext] !== 0) {
        throw new Error(`FSBM0002 duplicate doc_id_perm_u32 target ${ext}`);
      }
      seen[ext] = 1;
    }
    docIdPerm = perm;
  }

  const vocabOffsets = container.copyTypedSection("vocab_offsets_u32", Uint32Array, vocabSize + 1);
  const vocabUtf8 = container.sliceSection("vocab_utf8");
  if (vocabOffsets[0] !== 0 || vocabOffsets[vocabSize] > vocabUtf8.byteLength) {
    throw new Error("FSBM0002 vocab_offsets_u32 out of bounds");
  }
  const termToId = new Map();
  const vocabTerms = new Array(vocabSize);
  const vocabBytes = new Array(vocabSize);
  let vocabSorted = true;
  let prevTermBytes = null;
  for (let tid = 0; tid < vocabSize; tid++) {
    if (vocabOffsets[tid + 1] < vocabOffsets[tid]) {
      throw new Error(`FSBM0002 vocab_offsets_u32 not monotonic at ${tid + 1}`);
    }
    const rawTerm = vocabUtf8.subarray(vocabOffsets[tid], vocabOffsets[tid + 1]);
    if (prevTermBytes !== null && compareUtf8Bytes(rawTerm, prevTermBytes) <= 0) {
      vocabSorted = false;
    }
    prevTermBytes = rawTerm;
    vocabBytes[tid] = rawTerm;
    const word = UTF8_DECODER_FATAL.decode(rawTerm);
    vocabTerms[tid] = word;
    termToId.set(word, tid);
  }

  function lowerBoundTermBytes(start, end, targetBytes) {
    let lo = start;
    let hi = end;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareUtf8Bytes(vocabBytes[mid], targetBytes) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function sortedPrefixRange(prefixBytes) {
    if (!vocabSorted) return null;
    if (prefixBytes.length === 0) return [0, vocabSize];
    const lo = lowerBoundTermBytes(0, vocabSize, prefixBytes);
    const upper = nextPrefixBytes(prefixBytes);
    const hi = upper ? lowerBoundTermBytes(lo, vocabSize, upper) : vocabSize;
    return [lo, hi];
  }

  function scanPrefixCandidates(prefixBytes, maxDf, excludeTid, maxScan) {
    const found = [];
    const sr = sortedPrefixRange(prefixBytes);
    if (sr !== null) {
      const [lo, hi] = sr;
      const len = hi - lo;
      const scanLen = Math.min(len, maxScan);
      for (let tid = lo; tid < lo + scanLen; tid++) {
        if (tid === excludeTid) continue;
        const df = termDf[tid];
        if (df > 0 && df <= maxDf) found.push(tid);
      }
      return found;
    }
    const scanLen = Math.min(vocabSize, maxScan);
    for (let tid = 0; tid < scanLen; tid++) {
      if (tid === excludeTid) continue;
      const df = termDf[tid];
      if (df === 0 || df > maxDf) continue;
      const tb = vocabBytes[tid];
      if (tb.length < prefixBytes.length) continue;
      let match = true;
      for (let j = 0; j < prefixBytes.length; j++) {
        if (tb[j] !== prefixBytes[j]) {
          match = false;
          break;
        }
      }
      if (match) found.push(tid);
    }
    return found;
  }

  const idfF32 = new Float32Array(vocabSize);
  let scoringDocs = numDocs;
  if (isCorpusIdf) {
    const csRaw = UTF8_DECODER_FATAL.decode(container.sliceSection("corpus_stats_json"));
    const cs = JSON.parse(csRaw);
    if (
      !cs ||
      typeof cs !== "object" ||
      Array.isArray(cs) ||
      !Number.isSafeInteger(cs.num_docs) ||
      cs.num_docs < numDocs ||
      typeof cs.avgdl !== "number" ||
      !Number.isFinite(cs.avgdl) ||
      cs.avgdl < 0 ||
      cs.avgdl !== Number(header.avgdl) ||
      !cs.df ||
      typeof cs.df !== "object" ||
      Array.isArray(cs.df)
    ) {
      throw new Error("FSBM0003 invalid corpus_stats_json");
    }
    const outside = cs.num_docs - numDocs;
    scoringDocs = cs.num_docs;
    const localTermSet = new Set(termToId.keys());
    for (const [term, cDf] of Object.entries(cs.df)) {
      if (!Number.isSafeInteger(cDf) || cDf <= 0 || cDf > scoringDocs) {
        throw new Error(`FSBM0003 invalid corpus_stats_json df for '${term}'`);
      }
      if (cDf > outside && !localTermSet.has(term)) {
        throw new Error("FSBM0003 corpus_stats_json disagrees with shard vocabulary");
      }
    }
    for (const [word, tid] of termToId.entries()) {
      const ldf = termDf[tid];
      const cDf = Object.prototype.hasOwnProperty.call(cs.df, word) ? cs.df[word] : 0;
      if (cDf < ldf || cDf - ldf > outside) {
        throw new Error("FSBM0003 corpus_stats_json disagrees with shard term_df");
      }
      idfF32[tid] =
        cDf > 0 && scoringDocs > 0
          ? Math.fround(Math.log(1 + (scoringDocs - cDf + 0.5) / (cDf + 0.5)))
          : 0.0;
    }
  } else {
    for (let tid = 0; tid < vocabSize; tid++) {
      idfF32[tid] =
        termDf[tid] > 0 && numDocs > 0
          ? Math.fround(Math.log(1 + (numDocs - termDf[tid] + 0.5) / (termDf[tid] + 0.5)))
          : 0.0;
    }
  }

  let dlNorm = null;
  let blockAllTfEq1Bits = null;
  let termImpactMaxBits = null;
  if (valCodec === "tf_optpfd") {
    const dlU16 = container.copyTypedSection("doclen_u16", Uint16Array, numDocs);
    const dlOv =
      container.hasSection("doclen_overflow_u32") && container.requireSection("doclen_overflow_u32").nbytes > 0
        ? container.copyTypedSection("doclen_overflow_u32", Uint32Array)
        : null;
    dlNorm = new Float32Array(numDocs);
    let ovIdx = 0;
    for (let d = 0; d < numDocs; d++) {
      let dl = dlU16[d];
      if (dl === 0xffff) {
        if (!dlOv || ovIdx >= dlOv.length) {
          throw new Error("FSBM0002 truncated doclen_overflow_u32");
        }
        dl = dlOv[ovIdx++];
      }
      dlNorm[d] =
        avgdl > 0
          ? Math.fround(Math.fround(1 - b) + Math.fround(b * Math.fround(dl / avgdl)))
          : 1.0;
    }
    if (dlOv && ovIdx !== dlOv.length) {
      throw new Error(`FSBM0002 doclen_overflow_u32 length ${dlOv.length} != sentinel count ${ovIdx}`);
    }
    blockAllTfEq1Bits = container.copySection("block_all_tf_eq_1_bits");
    const minFlagBytes = Math.ceil(totalBlocks / 8);
    if (blockAllTfEq1Bits.byteLength < minFlagBytes) {
      throw new Error(
        `FSBM0002 block_all_tf_eq_1_bits length ${blockAllTfEq1Bits.byteLength} < required ${minFlagBytes} for ${totalBlocks} blocks`,
      );
    }
  } else if (valCodec === "impact_perterm_u4") {
    termImpactMaxBits = container.copyTypedSection("term_impact_max_f16", Uint16Array, vocabSize);
    for (let i = 0; i < vocabSize; i++) {
      decodeNonNegFp16Value(termImpactMaxBits[i], `FSBM0002.term_impact_max_f16[${i}]`);
    }
  }

  const docBase = BigInt(
    interleaved
      ? (header.externalPostingsInterleavedOffset ?? header.externalPostingsDocOffset ?? 0)
      : (header.externalPostingsDocOffset ?? 0),
  );
  const valBase = interleaved ? 0n : BigInt(header.externalPostingsValOffset ?? 0);

  return {
    metaJson() {
      return JSON.stringify({
        magic,
        kind: isCorpusIdf ? "fsbm0003" : "fsbm0002",
        isCorpusIdf,
        scoringDocs,
        numDocs,
        vocabSize,
        nnz,
        postingLayout,
        valCodec,
        k1: Number(header.k1),
        b: Number(header.b),
        avgdl: Number(header.avgdl),
        vocabSorted,
      });
    },
    isVocabSorted() {
      return vocabSorted;
    },
    // Mirrors `ux_query::plan_prefix_terms`.
    planPrefixTerms(
      queryText,
      maxTerms,
      maxDf,
      outTermIds,
      outTermWeights,
      maxScan = DEFAULT_MAX_PREFIX_SCAN,
    ) {
      if (maxTerms <= 0) return 0;
      const prefix = trailingWord(queryText, lowercase);
      if (!prefix) return 0;
      const prefixBytes = UX_UTF8_ENCODER.encode(prefix);
      const typed = termToId.get(prefix);
      const effScan = toNonNegU32(maxScan, DEFAULT_MAX_PREFIX_SCAN);
      let found = scanPrefixCandidates(prefixBytes, maxDf, typed, effScan);
      found.sort(
        (a, c) =>
          termDf[c] - termDf[a] || compareUtf8Bytes(vocabBytes[a], vocabBytes[c]) || a - c,
      );
      found = found.slice(0, Math.min(maxTerms, outTermIds.length, outTermWeights.length));
      let groupIdf = typed !== undefined && termDf[typed] > 0 ? idfF32[typed] : Infinity;
      for (const tid of found) {
        const val = idfF32[tid];
        if (Number.isFinite(val) && val >= 0) groupIdf = Math.min(groupIdf, val);
      }
      if (!Number.isFinite(groupIdf)) return 0;
      let written = 0;
      for (let i = 0; i < found.length; i++) {
        const tid = found[i];
        const denom = idfF32[tid];
        if (denom > 0 && Number.isFinite(denom)) {
          const weight = PREFIX_MATCH_WEIGHT * Math.fround(groupIdf / denom);
          if (weight > 0 && Number.isFinite(weight)) {
            outTermIds[written] = tid;
            outTermWeights[written] = weight;
            written += 1;
          }
        }
      }
      return written;
    },
    // Mirrors `ux_query::suggest_prefix_terms` (zero posting reads).
    suggestPrefixJson(prefix, maxSuggestions = 8, maxScan = DEFAULT_MAX_PREFIX_SCAN) {
      if (maxSuggestions <= 0) return JSON.stringify({ suggestions: [], vocabSorted });
      const norm = trailingWord(prefix, lowercase);
      if (!norm) return JSON.stringify({ suggestions: [], vocabSorted });
      const prefixBytes = UX_UTF8_ENCODER.encode(norm);
      const effScan = toNonNegU32(maxScan, DEFAULT_MAX_PREFIX_SCAN);
      let found = scanPrefixCandidates(prefixBytes, 0xffffffff, -1, effScan);
      found.sort(
        (a, c) =>
          termDf[c] - termDf[a] || compareUtf8Bytes(vocabBytes[a], vocabBytes[c]) || a - c,
      );
      found = found.slice(0, maxSuggestions);
      const suggestions = found.map(tid => ({
        df: termDf[tid],
        term: vocabTerms[tid],
        termId: tid,
      }));
      return JSON.stringify({ suggestions, vocabSorted });
    },
    // Mirrors `ux_query::did_you_mean_tier3`.
    didYouMeanJson(
      queryText,
      maxCandidates = DEFAULT_MAX_TYPO_CANDIDATES,
      maxEdit = 2,
      minDf = 1,
    ) {
      const q = typeof queryText === "string" ? queryText : "";
      const effCand = toNonNegU32(maxCandidates, DEFAULT_MAX_TYPO_CANDIDATES);
      const effEdit = toNonNegU32(maxEdit, 2);
      const effMinDf = Math.max(1, toNonNegU32(minDf, 1));
      if (!q || effCand === 0 || effEdit === 0) return "null";
      if (!vocabSorted && vocabSize > UNSORTED_TYPO_MAX_VOCAB) return "null";

      function findBestTypo(normWord, localMaxEdit) {
        const qChars = [...normWord];
        if (qChars.length < TYPO_MIN_CHARS || qChars.length > TYPO_MAX_CHARS) return null;
        const qBg = buildPaddedBigramList(qChars);
        let best = null; // { edit, df, tid }

        function considerTid(tid) {
          const df = termDf[tid];
          if (df < effMinDf) return false;
          const candTerm = vocabTerms[tid];
          const cChars = [...candTerm];
          if (cChars.length === 0 || cChars.length > TYPO_MAX_CHARS) return false;
          if (Math.abs(qChars.length - cChars.length) > localMaxEdit) return false;
          const req = Math.max(qChars.length, cChars.length) + 1 - 3 * localMaxEdit;
          if (sortedBigramIntersectionCount(qBg, buildPaddedBigramList(cChars)) < req) return false;
          const dist = trueDamerauLevenshteinJs(qChars, cChars);
          if (dist === 0 || dist > localMaxEdit) return true;
          if (
            !best ||
            dist < best.edit ||
            (dist === best.edit && df > best.df) ||
            (dist === best.edit &&
              df === best.df &&
              compareUtf8Bytes(vocabBytes[tid], vocabBytes[best.tid]) < 0)
          ) {
            best = { edit: dist, df, tid };
          }
          return true;
        }

        if (vocabSorted) {
          const c0 = qChars[0];
          const c1 = qChars[1];
          const probes = [`${c0}${c1}`];
          if (c1 !== c0) probes.push(`${c1}${c0}`);
          probes.push(c0);
          if (c1 !== c0) probes.push(c1);
          if (localMaxEdit >= 2 && qChars.length >= 6) {
            const c2 = qChars[2];
            if (c2 !== c0 && c2 !== c1) probes.push(c2);
          }
          const visited = [];
          let inspected = 0;
          outer: for (const p of probes) {
            const range = sortedPrefixRange(UX_UTF8_ENCODER.encode(p));
            if (!range) break;
            for (const [s, e] of subtractTidRanges(range[0], range[1], visited)) {
              for (let tid = s; tid < e; tid++) {
                if (inspected >= effCand) break outer;
                inspected += 1;
                considerTid(tid);
              }
              visited.push([s, e]);
            }
          }
        } else {
          let evaluated = 0;
          for (let tid = 0; tid < vocabSize && evaluated < effCand; tid++) {
            if (considerTid(tid)) evaluated += 1;
          }
        }
        return best;
      }

      const replacements = [];
      let suggested = "";
      let inQuotes = false;
      const parts = q.split(/(")/);
      for (const part of parts) {
        if (part === '"') {
          suggested += '"';
          inQuotes = !inQuotes;
          continue;
        }
        if (inQuotes) {
          suggested += part;
          continue;
        }
        suggested += part.replace(/\S+/g, span => {
          const trimmed = span.replace(/^[^\p{L}\p{N}/-]+|[^\p{L}\p{N}/-]+$/gu, "");
          if (span.startsWith("-") || isUxIdentifierLike(trimmed)) return span;
          return span.replace(/[\p{L}\p{N}]+/gu, word => {
            const norm = lowercase ? word.toLowerCase() : word;
            const len = [...norm].length;
            const tid = termToId.get(norm);
            if ((tid !== undefined && termDf[tid] > 0) || len < TYPO_MIN_CHARS || len > TYPO_MAX_CHARS) {
              return word;
            }
            const localEdit = len <= 5 ? Math.min(effEdit, 1) : Math.min(effEdit, 2);
            const best = findBestTypo(norm, localEdit);
            if (!best) return word;
            const repl = vocabTerms[best.tid];
            replacements.push({
              df: best.df,
              editDistance: best.edit,
              original: word,
              replacement: repl,
              termId: best.tid,
            });
            return repl;
          });
        });
      }
      if (replacements.length === 0) return "null";
      return JSON.stringify({
        originalQuery: q,
        replacements,
        suggestedQuery: suggested,
      });
    },
    planRangeTerms(queryText, maxTerms, outTermIds, outTermWeights) {
      const toks = tokenizeLexical(
        typeof queryText === "string" ? queryText : "",
        lowercase,
        minTokenLen,
        dehyphenateLinebreaks,
      );
      const counts = new Map();
      for (let i = 0; i < toks.length; i++) {
        const tid = termToId.get(toks[i]);
        if (tid !== undefined && termDf[tid] > 0) {
          counts.set(tid, (counts.get(tid) || 0) + 1);
        }
      }
      let entries = Array.from(counts.entries());
      if (maxTerms > 0 && entries.length > maxTerms) {
        entries.sort(
          (a, c) =>
            c[1] * idfF32[c[0]] - a[1] * idfF32[a[0]] || a[0] - c[0],
        );
        entries = entries.slice(0, maxTerms);
      }
      const cap = Math.min(entries.length, outTermIds.length, outTermWeights.length);
      for (let i = 0; i < cap; i++) {
        outTermIds[i] = entries[i][0];
        outTermWeights[i] = entries[i][1];
      }
      return cap;
    },
    termByteRanges(termIds, outDocRanges, outValRanges) {
      for (let i = 0; i < termIds.length; i++) {
        const tid = termIds[i];
        outDocRanges[i * 2] = docBase + termDocOffsets[tid];
        outDocRanges[i * 2 + 1] = docBase + termDocOffsets[tid + 1];
        if (interleaved) {
          outValRanges[i * 2] = 0n;
          outValRanges[i * 2 + 1] = 0n;
        } else {
          outValRanges[i * 2] = valBase + termValOffsets[tid];
          outValRanges[i * 2 + 1] = valBase + termValOffsets[tid + 1];
        }
      }
    },
    scoreRangeSlices(
      termIds,
      termWeights,
      docPayloads,
      docOffsets,
      valPayloads,
      valOffsets,
      topK,
      outIds,
      outScores,
    ) {
      const k = Math.min(topK | 0, outIds.length, outScores.length);
      if (k <= 0) return 0;
      if (numDocs === 0 || termIds.length === 0) {
        outIds.fill(-1, 0, k);
        outScores.fill(-1e30, 0, k);
        return 0;
      }
      const dBuf = toUint8Array(docPayloads);
      const vBuf = toUint8Array(valPayloads);
      if (!docOffsets || docOffsets.length !== termIds.length + 1) {
        throw new Error(
          `FSBM0002 docOffsets length ${docOffsets?.length ?? 0} != termIds.length + 1 (${termIds.length + 1})`,
        );
      }
      for (let ti = 0; ti < termIds.length; ti++) {
        const s0 = docOffsets[ti];
        const s1 = docOffsets[ti + 1];
        if (!Number.isSafeInteger(s0) || !Number.isSafeInteger(s1) || s0 < 0 || s1 < s0 || s1 > dBuf.byteLength) {
          throw new RangeError(
            `FSBM0002 invalid docOffsets slice [${s0}, ${s1}) for term slot ${ti} (len=${dBuf.byteLength})`,
          );
        }
      }
      if (!interleaved) {
        if (!valOffsets || valOffsets.length !== termIds.length + 1) {
          throw new Error(
            `FSBM0002 valOffsets length ${valOffsets?.length ?? 0} != termIds.length + 1 (${termIds.length + 1})`,
          );
        }
        for (let ti = 0; ti < termIds.length; ti++) {
          const s0 = valOffsets[ti];
          const s1 = valOffsets[ti + 1];
          if (!Number.isSafeInteger(s0) || !Number.isSafeInteger(s1) || s0 < 0 || s1 < s0 || s1 > vBuf.byteLength) {
            throw new RangeError(
              `FSBM0002 invalid valOffsets slice [${s0}, ${s1}) for term slot ${ti} (len=${vBuf.byteLength})`,
            );
          }
        }
      }
      const scores = new Float32Array(numDocs);
      const docsScratch = new Uint32Array(Math.min(blockSize, 128));
      const tfsScratch = new Uint32Array(Math.min(blockSize, 128));
      const k1Plus1 = Math.fround(k1 + 1);

      for (let ti = 0; ti < termIds.length; ti++) {
        const tid = termIds[ti];
        const qMult = Math.fround(termWeights[ti]);
        if (tid >= vocabSize || !(qMult > 0) || !Number.isFinite(qMult)) continue;
        const df = termDf[tid];
        if (df === 0) continue;
        const docSlice = dBuf.subarray(docOffsets[ti], docOffsets[ti + 1]);
        const idfT = idfF32[tid];

        if (interleaved && valCodec !== "tf_optpfd") {
          accumulateInterleavedImpactBlocks({
            blocksBuf: docSlice,
            df,
            blockSize,
            valCodec,
            k1,
            idfF32: idfT,
            impactMaxF16Bits: termImpactMaxBits ? termImpactMaxBits[tid] : 0,
            qTf: qMult,
            numDocs,
            docIdPerm,
            scores,
          });
          continue;
        }

        const valSlice = interleaved ? docSlice : vBuf.subarray(valOffsets[ti], valOffsets[ti + 1]);
        const blk0 = termBlockOffsets[tid];
        let dPos = 0;
        let vPos = 0;
        let base = 0;
        let bi = 0;
        for (let s = 0; s < df; s += blockSize) {
          const m = Math.min(blockSize, df - s);
          dPos = decodeTieredDocBlock(docSlice, m, base, blockSize, dPos, docsScratch);
          const all1 = unpackBitFlag(blockAllTfEq1Bits, blk0 + bi);
          if (interleaved) {
            dPos = decodeTieredTfBlock(docSlice, m, all1, dPos, tfsScratch);
          } else {
            vPos = decodeTieredTfBlock(valSlice, m, all1, vPos, tfsScratch);
          }
          for (let j = 0; j < m; j++) {
            const intDoc = docsScratch[j];
            if (intDoc >= numDocs) {
              throw new Error(`FSBM0002 decoded docID ${intDoc} >= numDocs ${numDocs}`);
            }
            const tfF = Math.fround(tfsScratch[j]);
            const rawSc = Math.fround(
              Math.fround(Math.fround(idfT * k1Plus1) * tfF) /
                Math.fround(tfF + Math.fround(k1 * dlNorm[intDoc])),
            );
            const sc = qMult === 1.0 ? rawSc : Math.fround(qMult * rawSc);
            const extDoc = docIdPerm ? docIdPerm[intDoc] : intDoc;
            scores[extDoc] = Math.fround(scores[extDoc] + sc);
          }
          base = (docsScratch[m - 1] + 1) >>> 0;
          bi += 1;
        }
      }

      const hits = [];
      for (let d = 0; d < numDocs; d++) {
        const sc = scores[d];
        if (sc > 0 && Number.isFinite(sc)) hits.push({ d, sc });
      }
      hits.sort((a, c) => c.sc - a.sc || a.d - c.d);
      const got = Math.min(k, hits.length);
      for (let i = 0; i < got; i++) {
        outIds[i] = hits[i].d;
        outScores[i] = hits[i].sc;
      }
      for (let i = got; i < k; i++) {
        outIds[i] = -1;
        outScores[i] = -1e30;
      }
      return got;
    },
    free() {},
  };
}
