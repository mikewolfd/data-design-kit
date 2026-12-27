/**
 * Lazy Range-backed `FSFC0001` (`FC4K` + `term_df_u32`) vocabulary sidecar reader
 * for `FSHI0001` archives (`fs-wdbo`).
 *
 * Dependency tier: pure Web/Workers APIs only (zero Node globals, zero WASM);
 * reuses `crc32c` from `../vpack-webgpu/container.js` and `parseStrictJsonBytes`
 * from `./strict_json.mjs`.
 */

import { crc32c } from "../vpack-webgpu/container.js";
import { parseStrictJsonBytes } from "./strict_json.mjs";

export const FSFC_V1_MAGIC = "FSFC0001";
export const FSFC_BLOCK_MAGIC = "FC4K";
export const DEFAULT_VOCAB_MAX_SCAN = 512;
export const DEFAULT_VOCAB_MAX_BLOCKS_PER_QUERY = 8;
export const DEFAULT_VOCAB_MAX_HEADER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_VOCAB_TYPO_MAX_CANDIDATES = 512;
export const DEFAULT_VOCAB_TYPO_MAX_EDIT = 2;

const HEADER_PROBE_BYTES = 4096;
const BLOCK_HDR_BYTES = 16;
const PAYLOAD_MODE_SEQ = 0;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const ASCII_ALPHA_RE = /^[a-z]+$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSafeNonNegInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function readU64AsSafeInt(dv, offset, label) {
  const lo = dv.getUint32(offset, true);
  const hi = dv.getUint32(offset + 4, true);
  const val = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error(`${label} exceeds JS safe integer range`);
  }
  return val;
}

function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function bytesStartsWith(haystack, prefix) {
  if (prefix.length > haystack.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (haystack[i] !== prefix[i]) return false;
  }
  return true;
}

function compareUtf8(a, b) {
  return compareBytes(UTF8_ENCODER.encode(a), UTF8_ENCODER.encode(b));
}

function hasControlChar(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function dirnameKey(objectKey) {
  const idx = objectKey.lastIndexOf("/");
  return idx >= 0 ? objectKey.slice(0, idx) : "";
}

/**
 * Validates an `FSHI0001` `vocabExternal` sidecar filename (exact basename match,
 * no traversal, slashes, or control chars).
 */
export function validateVocabSidecarFilename(relName) {
  if (typeof relName !== "string" || !relName) {
    throw new Error(`FSHI0001 vocabExternal must be a non-empty string`);
  }
  if (
    relName.includes("/") ||
    relName.includes("\\") ||
    relName.includes("\0") ||
    hasControlChar(relName) ||
    relName === "." ||
    relName === ".."
  ) {
    throw new Error(`Unsafe FSHI0001 vocabExternal filename: '${relName}'`);
  }
  return relName;
}

export class VocabBudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = "VocabBudgetError";
    this.status = 503;
  }
}

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

/**
 * Resolves the optional `FC4K` vocab sidecar descriptor for an `FSHI0001` bundle
 * with zero cold R2 GETs. Returns `null` cleanly when no sidecar is declared.
 */
export function resolveVocabSidecarAsset(
  sparseMeta,
  sparseAssetTarget,
  resolver,
  assets,
  resolveBundleAsset,
) {
  const hdr = sparseMeta?.header || {};
  const hasEnc = hdr.vocabEncoding !== undefined && hdr.vocabEncoding !== null;
  const hasBytes = hdr.vocabBytes !== undefined && hdr.vocabBytes !== null;
  const hasRawExt = hdr.vocabExternal !== undefined && hdr.vocabExternal !== null;
  if (hasEnc && hdr.vocabEncoding !== "front_coded_4k") {
    throw new Error(`Unsupported FSHI0001 vocabEncoding '${String(hdr.vocabEncoding)}'`);
  }
  if ((hasEnc || hasBytes) && !hasRawExt) {
    throw new Error("FSHI0001 declares vocabBytes/vocabEncoding without vocabExternal");
  }

  let hdrRef = null;
  if (hasRawExt) {
    const fname = validateVocabSidecarFilename(hdr.vocabExternal);
    let expectedBytes = null;
    if (hasBytes) {
      if (!isSafeNonNegInt(hdr.vocabBytes) || hdr.vocabBytes < 16) {
        throw new Error(`Invalid FSHI0001 header vocabBytes: ${String(hdr.vocabBytes)}`);
      }
      expectedBytes = hdr.vocabBytes;
    }
    if (resolver?.segmentMap) {
      const target = resolveBundleAsset(resolver, {
        url: fname,
        ...(expectedBytes !== null ? { nbytes: expectedBytes } : {}),
      });
      hdrRef = {
        key: target.key,
        assetMeta: target.assetMeta,
        expectedBytes: expectedBytes ?? target.assetMeta?.nbytes ?? null,
      };
    } else {
      const baseDir = sparseAssetTarget?.key ? dirnameKey(sparseAssetTarget.key) : resolver?.prefix || "";
      hdrRef = {
        key: baseDir ? `${baseDir}/${fname}` : fname,
        assetMeta: expectedBytes !== null ? { nbytes: expectedBytes } : null,
        expectedBytes,
      };
    }
  }

  const explicit = assets?.sparseVocab ?? assets?.vocabSidecar ?? null;
  if (explicit !== undefined && explicit !== null) {
    const target = resolveBundleAsset(resolver, explicit);
    const expBytes = hasBytes ? hdr.vocabBytes : target.assetMeta?.nbytes;
    if (expBytes !== undefined && expBytes !== null && !isSafeNonNegInt(expBytes)) {
      throw new Error(`Invalid FSHI0001 vocabBytes: ${String(expBytes)}`);
    }
    if (hasBytes && target.assetMeta?.nbytes !== undefined && target.assetMeta.nbytes !== hdr.vocabBytes) {
      throw new Error(
        `FSHI0001 vocabBytes mismatch: header=${hdr.vocabBytes} vs manifest=${target.assetMeta.nbytes}`,
      );
    }
    if (hdrRef && target.key !== hdrRef.key) {
      throw new Error(
        `FSHI0001 vocab sidecar conflict: manifest='${target.key}' vs header='${hdrRef.key}'`,
      );
    }
    return {
      key: target.key,
      assetMeta: {
        ...(target.assetMeta || {}),
        ...(expBytes !== undefined && expBytes !== null ? { nbytes: expBytes } : {}),
      },
      expectedBytes: expBytes ?? null,
    };
  }

  return hdrRef;
}

function validateSectionDescriptor(sections, name, minOffset, fileSize) {
  if (!Object.prototype.hasOwnProperty.call(sections, name)) {
    throw new Error(`FSFC0001 missing required section '${name}'`);
  }
  const sec = sections[name];
  if (!isPlainObject(sec)) {
    throw new Error(`FSFC0001 section '${name}' must be an object`);
  }
  const offset = sec.offset;
  const nbytes = sec.nbytes;
  if (!isSafeNonNegInt(offset) || !isSafeNonNegInt(nbytes)) {
    throw new Error(`FSFC0001 section '${name}' has invalid offset/nbytes`);
  }
  if (offset < minOffset || (offset & 63) !== 0 || offset + nbytes > fileSize) {
    throw new Error(
      `FSFC0001 section '${name}' bounds/alignment mismatch: [${offset}, ${offset + nbytes}) size=${fileSize}`,
    );
  }
  return { name, offset, nbytes };
}

function assertNonOverlapping(secList) {
  const active = secList.filter((s) => s.nbytes > 0).sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < active.length; i++) {
    const prev = active[i - 1];
    const cur = active[i];
    if (prev.offset + prev.nbytes > cur.offset) {
      throw new Error(`FSFC0001 overlapping sections '${prev.name}' and '${cur.name}'`);
    }
  }
}

function verifyFc4kCrc32c(blockBuf) {
  const dv = new DataView(blockBuf.buffer, blockBuf.byteOffset, blockBuf.byteLength);
  const stored = dv.getUint32(12, true);
  // Copy into a temporary scratch buffer so caller-owned views remain immutable.
  const copy = new Uint8Array(blockBuf.byteLength);
  copy.set(blockBuf);
  copy[12] = 0;
  copy[13] = 0;
  copy[14] = 0;
  copy[15] = 0;
  const calc = crc32c(copy) >>> 0;
  if (calc !== stored) {
    throw new Error(
      `Corrupt FSFC0001 FC4K block CRC32C mismatch: stored=0x${stored.toString(16)}, calc=0x${calc.toString(16)}`,
    );
  }
}

function decodeVarint(buf, pos, end) {
  let val = 0;
  let shift = 0;
  let cur = pos;
  while (true) {
    if (cur >= end) {
      throw new Error("Truncated varint in FSFC0001 FC4K block");
    }
    const b = buf[cur++];
    if (shift >= 64) {
      throw new Error("Varint overflow in FSFC0001 FC4K block");
    }
    if (shift >= 53 && (b & 0x7f) > 0) {
      throw new Error("Varint exceeds JS safe integer range in FSFC0001 FC4K block");
    }
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) {
      if (!Number.isSafeInteger(val)) {
        throw new Error("Varint exceeds JS safe integer range in FSFC0001 FC4K block");
      }
      return { val, pos: cur };
    }
    shift += 7;
  }
}

/**
 * Validates and decodes one `FC4K` block (`payloadMode='seq'`) including
 * header invariants, restart array bounds, Castagnoli `CRC32C`, strict UTF-8,
 * and strictly ascending key order.
 */
export function decodeAndVerifyFc4kBlock(idx, blockBuf, blockIdx) {
  if (!(blockBuf instanceof Uint8Array) || blockBuf.byteLength !== idx.blockBytes) {
    throw new Error(
      `Corrupt FSFC0001 block size ${blockBuf?.byteLength ?? -1} != ${idx.blockBytes}`,
    );
  }
  const magic = String.fromCharCode(blockBuf[0], blockBuf[1], blockBuf[2], blockBuf[3]);
  if (magic !== FSFC_BLOCK_MAGIC) {
    throw new Error(`Corrupt FSFC0001 block magic '${magic}'`);
  }
  const dv = new DataView(blockBuf.buffer, blockBuf.byteOffset, blockBuf.byteLength);
  const count = dv.getUint16(4, true);
  const restartIv = blockBuf[6];
  const flags = blockBuf[7];
  const dataEnd = dv.getUint16(8, true);
  const nRestarts = dv.getUint16(10, true);

  if (count === 0 || restartIv !== idx.restartInterval || flags !== PAYLOAD_MODE_SEQ) {
    throw new Error(
      `Corrupt FSFC0001 block header: count=${count}, restartIv=${restartIv}, flags=${flags}`,
    );
  }
  const blkStartId = idx.blockFirstId[blockIdx];
  const blkEndId = blockIdx + 1 < idx.numBlocks ? idx.blockFirstId[blockIdx + 1] : idx.numTerms;
  const expCount = blkEndId - blkStartId;
  if (count !== expCount) {
    throw new Error(
      `Corrupt FSFC0001 block ${blockIdx} count=${count} != expected ${expCount}`,
    );
  }
  const expRestarts = Math.floor((count + restartIv - 1) / restartIv);
  if (nRestarts !== expRestarts) {
    throw new Error(
      `Corrupt FSFC0001 block nRestarts=${nRestarts} != expected ${expRestarts}`,
    );
  }
  if (dataEnd < BLOCK_HDR_BYTES || dataEnd + nRestarts * 2 > idx.blockBytes) {
    throw new Error(
      `Corrupt FSFC0001 block bounds: dataEnd=${dataEnd}, nRestarts=${nRestarts}`,
    );
  }

  verifyFc4kCrc32c(blockBuf);

  // Verify restart offsets are strictly increasing and within [16, dataEnd).
  const restartOffsets = new Array(nRestarts);
  let prevRoff = BLOCK_HDR_BYTES - 1;
  for (let ri = 0; ri < nRestarts; ri++) {
    const roff = dv.getUint16(dataEnd + ri * 2, true);
    if (roff <= prevRoff || roff >= dataEnd) {
      throw new Error(`Corrupt FSFC0001 restart offset ${roff} at index ${ri}`);
    }
    restartOffsets[ri] = roff;
    prevRoff = roff;
  }
  if (restartOffsets[0] !== BLOCK_HDR_BYTES) {
    throw new Error(`Corrupt FSFC0001 first restart offset ${restartOffsets[0]} != ${BLOCK_HDR_BYTES}`);
  }

  const entries = new Array(count);
  let pos = BLOCK_HDR_BYTES;
  let prevKey = new Uint8Array(0);
  for (let ei = 0; ei < count; ei++) {
    const isRestart = ei % restartIv === 0;
    if (isRestart) {
      const rIdx = ei / restartIv;
      if (pos !== restartOffsets[rIdx]) {
        throw new Error(
          `Corrupt FSFC0001 restart offset alignment at block ${blockIdx} restart ${rIdx}: pos=${pos} != ${restartOffsets[rIdx]}`,
        );
      }
    }
    const pDec = decodeVarint(blockBuf, pos, dataEnd);
    const sDec = decodeVarint(blockBuf, pDec.pos, dataEnd);
    const plen = pDec.val;
    const slen = sDec.val;
    pos = sDec.pos;
    if (isRestart && plen !== 0) {
      throw new Error(`Corrupt FSFC0001 restart entry plen=${plen} != 0 at block ${blockIdx} entry ${ei}`);
    }
    if (plen > prevKey.length || pos + slen > dataEnd) {
      throw new Error(`Corrupt FSFC0001 entry bounds at block ${blockIdx} entry ${ei}`);
    }
    const curKey = new Uint8Array(plen + slen);
    if (plen > 0) curKey.set(prevKey.subarray(0, plen), 0);
    if (slen > 0) curKey.set(blockBuf.subarray(pos, pos + slen), plen);
    pos += slen;
    if (ei > 0 && compareBytes(prevKey, curKey) >= 0) {
      throw new Error(`FSFC0001 block ${blockIdx} keys not strictly ascending at entry ${ei}`);
    }
    let term;
    try {
      term = UTF8_DECODER_FATAL.decode(curKey);
    } catch {
      throw new Error(`Invalid UTF-8 in FSFC0001 block ${blockIdx} entry ${ei}`);
    }
    entries[ei] = { keyBytes: curKey, term, termId: blkStartId + ei };
    prevKey = curKey;
  }
  if (idx.fenceOffsets && idx.fenceUtf8 && count > 0) {
    const f0 = idx.fenceOffsets[blockIdx];
    const f1 = idx.fenceOffsets[blockIdx + 1];
    const fenceKey = idx.fenceUtf8.subarray(f0, f1);
    if (compareBytes(entries[0].keyBytes, fenceKey) !== 0) {
      throw new Error(`FSFC0001 block ${blockIdx} first key does not match Level-0 fence key`);
    }
  }
  if (pos !== dataEnd) {
    throw new Error(`Corrupt FSFC0001 block ${blockIdx} trailing bytes: pos=${pos} != dataEnd=${dataEnd}`);
  }
  return entries;
}

/**
 * Range-loads and validates the `FSFC0001` header and Level-0 fence metadata.
 * Keeps `FC4K` blocks and `term_df_u32` strictly on demand outside memory.
 */
export async function loadVocabSidecarIndex(
  assetRef,
  transport,
  { expectedNumTerms = null, expectedNumDocs = null, maxHeaderBytes = DEFAULT_VOCAB_MAX_HEADER_BYTES } = {},
) {
  const probeLen =
    assetRef.expectedBytes !== null && assetRef.expectedBytes !== undefined
      ? Math.min(HEADER_PROBE_BYTES, assetRef.expectedBytes)
      : HEADER_PROBE_BYTES;
  if (probeLen < 16) {
    throw new Error(`Truncated FSFC0001 vocab sidecar (${probeLen} B)`);
  }
  const { bytes: head, size: actualSize } = await transport.getRangeBytesWithSize(
    assetRef.key,
    0,
    probeLen,
    assetRef.assetMeta,
    { allowTailClamp: true },
  );
  if (head.byteLength < 16) {
    throw new Error(`Truncated FSFC0001 vocab sidecar (${head.byteLength} B)`);
  }
  const fileSize = actualSize ?? assetRef.expectedBytes ?? null;
  if (fileSize === null || !isSafeNonNegInt(fileSize) || fileSize < 16) {
    throw new Error(`FSFC0001 vocab sidecar size unavailable or truncated`);
  }
  if (assetRef.expectedBytes !== null && assetRef.expectedBytes !== undefined && fileSize !== assetRef.expectedBytes) {
    throw new Error(
      `FSFC0001 vocab sidecar size ${fileSize} != header vocabBytes ${assetRef.expectedBytes}`,
    );
  }
  const magic = String.fromCharCode(...head.subarray(0, 8));
  if (magic !== FSFC_V1_MAGIC) {
    throw new Error(`Invalid FSFC0001 magic '${magic}'`);
  }
  const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const hdrLen = readU64AsSafeInt(hdv, 8, "FSFC0001 header length");
  if (hdrLen === 0 || hdrLen > maxHeaderBytes || 16 + hdrLen > fileSize) {
    throw new Error(`Corrupt FSFC0001 header length ${hdrLen} for size ${fileSize}`);
  }
  let hdrBytes;
  if (16 + hdrLen <= head.byteLength) {
    hdrBytes = head.subarray(16, 16 + hdrLen);
  } else {
    const rest = await transport.getRangeBytes(
      assetRef.key,
      head.byteLength,
      16 + hdrLen,
      assetRef.assetMeta,
    );
    hdrBytes = new Uint8Array(hdrLen);
    hdrBytes.set(head.subarray(16), 0);
    hdrBytes.set(rest, head.byteLength - 16);
  }
  const hdr = parseStrictJsonBytes(hdrBytes, "FSFC0001 header", (msg) => new Error(msg));
  if (hdr.schemaVersion !== "1") {
    throw new Error(`Unsupported FSFC0001 schemaVersion='${String(hdr.schemaVersion)}'`);
  }
  if (hdr.payloadMode !== "seq") {
    throw new Error(`FSFC0001 vocab sidecar requires payloadMode='seq', got '${String(hdr.payloadMode)}'`);
  }
  const blockBytes = hdr.blockBytes;
  const restartInterval = hdr.restartInterval;
  const numTerms = hdr.numTerms;
  const numBlocks = hdr.numBlocks;
  if (!isSafeNonNegInt(blockBytes) || blockBytes < 256 || blockBytes > 32768 || !isPowerOfTwo(blockBytes)) {
    throw new Error(`Invalid FSFC0001 blockBytes=${String(blockBytes)} (expected power of 2 in [256, 32768])`);
  }
  if (!isSafeNonNegInt(restartInterval) || restartInterval < 1 || restartInterval > 255) {
    throw new Error(`Invalid FSFC0001 restartInterval=${String(restartInterval)}`);
  }
  if (!isSafeNonNegInt(numTerms) || !isSafeNonNegInt(numBlocks)) {
    throw new Error(`Invalid FSFC0001 numTerms/numBlocks`);
  }
  if (expectedNumTerms !== null && numTerms !== expectedNumTerms) {
    throw new Error(
      `FSFC0001 numTerms=${numTerms} != FSHI0001 vocabSize=${expectedNumTerms}`,
    );
  }
  if ((numTerms === 0) !== (numBlocks === 0)) {
    throw new Error(`FSFC0001 inconsistent numTerms=${numTerms} vs numBlocks=${numBlocks}`);
  }
  if (!isPlainObject(hdr.sections)) {
    throw new Error(`FSFC0001 missing sections object`);
  }
  const hdrEnd = 16 + hdrLen;
  const fenceOffSec = validateSectionDescriptor(hdr.sections, "fence_offsets_u32", hdrEnd, fileSize);
  const fenceUtf8Sec = validateSectionDescriptor(hdr.sections, "fence_utf8", hdrEnd, fileSize);
  const firstIdSec = validateSectionDescriptor(hdr.sections, "block_first_id_u64", hdrEnd, fileSize);
  const termDfSec = validateSectionDescriptor(hdr.sections, "term_df_u32", hdrEnd, fileSize);
  const blocksSec = validateSectionDescriptor(hdr.sections, "vocab_blocks", hdrEnd, fileSize);

  assertNonOverlapping([fenceOffSec, fenceUtf8Sec, firstIdSec, termDfSec, blocksSec]);

  if (fenceOffSec.nbytes !== (numBlocks + 1) * 4) {
    throw new Error(`FSFC0001 fence_offsets_u32 nbytes mismatch`);
  }
  if (firstIdSec.nbytes !== numBlocks * 8) {
    throw new Error(`FSFC0001 block_first_id_u64 nbytes mismatch`);
  }
  if (termDfSec.nbytes !== numTerms * 4) {
    throw new Error(`FSFC0001 term_df_u32 nbytes mismatch`);
  }
  if (blocksSec.nbytes !== numBlocks * blockBytes) {
    throw new Error(`FSFC0001 vocab_blocks nbytes mismatch`);
  }

  let fenceOffsets = new Uint32Array(numBlocks + 1);
  let fenceUtf8 = new Uint8Array(0);
  let blockFirstId = new Float64Array(numBlocks);
  if (numBlocks > 0) {
    const spans = [
      { start: fenceOffSec.offset, end: fenceOffSec.offset + fenceOffSec.nbytes },
      ...(fenceUtf8Sec.nbytes > 0
        ? [{ start: fenceUtf8Sec.offset, end: fenceUtf8Sec.offset + fenceUtf8Sec.nbytes }]
        : []),
      { start: firstIdSec.offset, end: firstIdSec.offset + firstIdSec.nbytes },
    ];
    const parts = await transport.fetchCoalescedSpans(assetRef.key, spans, assetRef.assetMeta);
    const foBuf = parts[0];
    const fuBuf = fenceUtf8Sec.nbytes > 0 ? parts[1] : new Uint8Array(0);
    const fiBuf = fenceUtf8Sec.nbytes > 0 ? parts[2] : parts[1];

    const foDv = new DataView(foBuf.buffer, foBuf.byteOffset, foBuf.byteLength);
    for (let i = 0; i <= numBlocks; i++) {
      fenceOffsets[i] = foDv.getUint32(i * 4, true);
      if (i > 0 && fenceOffsets[i] < fenceOffsets[i - 1]) {
        throw new Error(`Corrupt FSFC0001 fence_offsets_u32 not monotonic at ${i}`);
      }
    }
    if (fenceOffsets[0] !== 0 || fenceOffsets[numBlocks] !== fuBuf.byteLength) {
      throw new Error(`Corrupt FSFC0001 fence_offsets_u32 bounds mismatch`);
    }
    fenceUtf8 = new Uint8Array(fuBuf.byteLength);
    fenceUtf8.set(fuBuf);
    for (let i = 1; i < numBlocks; i++) {
      const prevFk = fenceUtf8.subarray(fenceOffsets[i - 1], fenceOffsets[i]);
      const curFk = fenceUtf8.subarray(fenceOffsets[i], fenceOffsets[i + 1]);
      if (compareBytes(prevFk, curFk) >= 0) {
        throw new Error(`Corrupt FSFC0001 fence_utf8 keys not strictly ascending at block ${i}`);
      }
    }

    const fiDv = new DataView(fiBuf.buffer, fiBuf.byteOffset, fiBuf.byteLength);
    for (let i = 0; i < numBlocks; i++) {
      const idVal = readU64AsSafeInt(fiDv, i * 8, `FSFC0001 block_first_id_u64[${i}]`);
      if (i === 0 && idVal !== 0) {
        throw new Error(`Corrupt FSFC0001 block_first_id_u64[0]=${idVal} != 0`);
      }
      if (i > 0 && idVal <= blockFirstId[i - 1]) {
        throw new Error(`Corrupt FSFC0001 block_first_id_u64 not strictly increasing at ${i}`);
      }
      if (idVal >= numTerms) {
        throw new Error(`Corrupt FSFC0001 block_first_id_u64[${i}]=${idVal} >= numTerms=${numTerms}`);
      }
      blockFirstId[i] = idVal;
    }
  }

  return Object.freeze({
    blockBytes,
    restartInterval,
    numTerms,
    numBlocks,
    numDocs: expectedNumDocs,
    fileSize,
    fenceOffsets,
    fenceUtf8,
    blockFirstId,
    termDfSec,
    blocksSec,
    assetRef,
  });
}

function bisectRightFence(idx, targetBytes) {
  let lo = 0;
  let hi = idx.numBlocks;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const s0 = idx.fenceOffsets[mid];
    const s1 = idx.fenceOffsets[mid + 1];
    const fk = idx.fenceUtf8.subarray(s0, s1);
    if (compareBytes(fk, targetBytes) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

async function fetchBlockEntriesCached(idx, blockIdx, transport, reqBlockCache) {
  if (reqBlockCache.has(blockIdx)) {
    return reqBlockCache.get(blockIdx);
  }
  const start = idx.blocksSec.offset + blockIdx * idx.blockBytes;
  const raw = await transport.getRangeBytes(
    idx.assetRef.key,
    start,
    start + idx.blockBytes,
    idx.assetRef.assetMeta,
  );
  const decoded = decodeAndVerifyFc4kBlock(idx, raw, blockIdx);
  reqBlockCache.set(blockIdx, decoded);
  return decoded;
}

async function fetchBlockRangeCached(idx, startBlk, count, transport, reqBlockCache) {
  const missing = [];
  for (let b = startBlk; b < startBlk + count && b < idx.numBlocks; b++) {
    if (!reqBlockCache.has(b)) missing.push(b);
  }
  if (missing.length > 0) {
    const spans = missing.map((b) => ({
      start: idx.blocksSec.offset + b * idx.blockBytes,
      end: idx.blocksSec.offset + (b + 1) * idx.blockBytes,
    }));
    const rawParts = await transport.fetchCoalescedSpans(
      idx.assetRef.key,
      spans,
      idx.assetRef.assetMeta,
    );
    for (let i = 0; i < missing.length; i++) {
      const b = missing[i];
      reqBlockCache.set(b, decodeAndVerifyFc4kBlock(idx, rawParts[i], b));
    }
  }
  const out = [];
  for (let b = startBlk; b < startBlk + count && b < idx.numBlocks; b++) {
    out.push(reqBlockCache.get(b));
  }
  return out;
}

async function fetchTermDfMap(idx, termIds, transport) {
  const dfMap = new Map();
  if (termIds.length === 0) return dfMap;
  const sorted = [...new Set(termIds)].sort((a, b) => a - b);
  const spans = [];
  let runStart = sorted[0];
  let runEnd = sorted[0] + 1;
  const runs = [];
  for (let i = 1; i < sorted.length; i++) {
    const tid = sorted[i];
    if (tid <= runEnd) {
      runEnd = tid + 1;
    } else {
      runs.push([runStart, runEnd]);
      spans.push({
        start: idx.termDfSec.offset + runStart * 4,
        end: idx.termDfSec.offset + runEnd * 4,
      });
      runStart = tid;
      runEnd = tid + 1;
    }
  }
  runs.push([runStart, runEnd]);
  spans.push({
    start: idx.termDfSec.offset + runStart * 4,
    end: idx.termDfSec.offset + runEnd * 4,
  });

  const parts = await transport.fetchCoalescedSpans(
    idx.assetRef.key,
    spans,
    idx.assetRef.assetMeta,
  );
  for (let r = 0; r < runs.length; r++) {
    const [r0, r1] = runs[r];
    const buf = parts[r];
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let tid = r0; tid < r1; tid++) {
      const df = dv.getUint32((tid - r0) * 4, true);
      if (idx.numDocs !== null && idx.numDocs !== undefined && df > idx.numDocs) {
        throw new Error(
          `Corrupt FSFC0001 term_df_u32[${tid}]=${df} > numDocs=${idx.numDocs}`,
        );
      }
      dfMap.set(tid, df);
    }
  }
  return dfMap;
}

/**
 * Prefix typeahead scan over `FSFC0001` (`FC4K`) using bounded Range reads.
 * Returns `{ suggestions, prefixAvailable, vocabSorted, suggestSource }`.
 */
export async function suggestFromVocabSidecar(
  idx,
  rawPrefix,
  limit,
  transport,
  {
    maxScan = DEFAULT_VOCAB_MAX_SCAN,
    maxBlocksPerQuery = DEFAULT_VOCAB_MAX_BLOCKS_PER_QUERY,
    reqBlockCache = new Map(),
  } = {},
) {
  if (!rawPrefix || idx.numBlocks === 0 || limit <= 0) {
    return {
      suggestions: [],
      prefixAvailable: true,
      vocabSorted: true,
      suggestSource: "sorted_vocab",
    };
  }
  const prefBytes = UTF8_ENCODER.encode(rawPrefix.toLowerCase());
  const startBlk = Math.max(0, bisectRightFence(idx, prefBytes) - 1);
  const maxBatchBytes = Math.max(idx.blockBytes, Math.floor((transport.maxRangeBytes ?? 16 * 1024 * 1024) / 4));
  const batchBlocks = Math.max(
    1,
    Math.min(maxBlocksPerQuery, Math.floor(maxBatchBytes / idx.blockBytes), idx.numBlocks - startBlk),
  );

  const matched = [];
  let curBlk = startBlk;
  let done = false;
  let budgetExhausted = false;
  while (!done && curBlk < idx.numBlocks && matched.length < maxScan) {
    // Reserve at least 1 subrequest for term_df_u32 lookup.
    if (transport.remainingSubrequests() < 2) {
      budgetExhausted = true;
      break;
    }
    const take = Math.min(batchBlocks, idx.numBlocks - curBlk);
    const decodedBlocks = await fetchBlockRangeCached(idx, curBlk, take, transport, reqBlockCache);
    for (const entries of decodedBlocks) {
      for (const e of entries) {
        if (compareBytes(e.keyBytes, prefBytes) < 0) continue;
        if (!bytesStartsWith(e.keyBytes, prefBytes)) {
          done = true;
          break;
        }
        matched.push({ term: e.term, termId: e.termId });
        if (matched.length >= maxScan) {
          done = true;
          break;
        }
      }
      if (done) break;
    }
    curBlk += take;
  }

  if (matched.length === 0) {
    if (budgetExhausted) {
      throw new VocabBudgetError("FSFC0001 suggest exceeded subrequest budget");
    }
    return {
      suggestions: [],
      prefixAvailable: true,
      vocabSorted: true,
      suggestSource: "sorted_vocab",
    };
  }
  if (transport.remainingSubrequests() < 1) {
    throw new VocabBudgetError("FSFC0001 suggest term_df lookup exceeded subrequest budget");
  }
  const dfMap = await fetchTermDfMap(
    idx,
    matched.map((m) => m.termId),
    transport,
  );
  const ranked = matched
    .map((m) => ({ term: m.term, termId: m.termId, df: dfMap.get(m.termId) ?? 0 }))
    .sort((a, b) => b.df - a.df || a.termId - b.termId || compareUtf8(a.term, b.term))
    .slice(0, limit);
  return {
    suggestions: ranked,
    prefixAvailable: true,
    vocabSorted: true,
    suggestSource: "sorted_vocab",
    ...(budgetExhausted ? { degraded: true, degradedReason: "subrequest_budget_exhausted" } : {}),
  };
}

export async function ensureVocabSidecarLoaded(bundle, transport) {
  if (!bundle?.vocabSidecarAsset) return null;
  if (bundle.vocabSidecarIndex) return bundle.vocabSidecarIndex;
  const idx = await loadVocabSidecarIndex(bundle.vocabSidecarAsset, transport, {
    expectedNumTerms: Number.isSafeInteger(bundle.sparseMeta?.vocabSize)
      ? bundle.sparseMeta.vocabSize
      : null,
    expectedNumDocs: bundle.numDocs,
  });
  bundle.vocabSidecarIndex = idx;
  return idx;
}

function damerauLevenshteinBounded(a, b, maxEdit) {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxEdit) return maxEdit + 1;
  if (a === b) return 0;
  const dp = new Array(al + 1);
  for (let i = 0; i <= al; i++) {
    dp[i] = new Array(bl + 1).fill(0);
    dp[i][0] = i;
  }
  for (let j = 0; j <= bl; j++) dp[0][j] = j;
  for (let i = 1; i <= al; i++) {
    let rowMin = maxEdit + 1;
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxEdit) return maxEdit + 1;
  }
  return dp[al][bl];
}

function effectiveTypoBudget(len, maxEdit) {
  if (len <= 2) return 0;
  if (len <= 4) return Math.min(1, maxEdit);
  return Math.min(2, maxEdit);
}

async function lookupExactTermCached(idx, term, transport, reqBlockCache) {
  if (idx.numBlocks === 0) return false;
  const targetBytes = UTF8_ENCODER.encode(term);
  const blkIdx = bisectRightFence(idx, targetBytes) - 1;
  if (blkIdx < 0) return false;
  const entries = await fetchBlockEntriesCached(idx, blkIdx, transport, reqBlockCache);
  for (const e of entries) {
    const cmp = compareBytes(e.keyBytes, targetBytes);
    if (cmp === 0) return true;
    if (cmp > 0) return false;
  }
  return false;
}

/**
 * Bounded Tier-3 Damerau-Levenshtein `didYouMean` recovery over `FSFC0001` (`FC4K`)
 * preserving `-exclude` clauses verbatim and skipping digit-bearing identifiers.
 */
export async function didYouMeanFromVocabSidecar(
  idx,
  rawQuery,
  transport,
  {
    maxCandidates = DEFAULT_VOCAB_TYPO_MAX_CANDIDATES,
    maxEdit = DEFAULT_VOCAB_TYPO_MAX_EDIT,
    reqBlockCache = new Map(),
  } = {},
) {
  if (typeof rawQuery !== "string" || !rawQuery.trim() || idx.numBlocks === 0) {
    return null;
  }
  const minDf = idx.numDocs !== null && idx.numDocs >= 1000 ? 2 : 1;
  const parts = rawQuery.split(/(\s+)/);
  const replacements = [];
  let changed = false;

  for (let pi = 0; pi < parts.length; pi++) {
    const piece = parts[pi];
    if (!piece || /^\s+$/.test(piece) || piece.startsWith("-") || piece.startsWith('"')) {
      continue;
    }
    const lower = piece.toLowerCase();
    // Skip identifiers with digits or punctuation, matching worker.mjs.
    if (!ASCII_ALPHA_RE.test(lower) || lower.length < 3) continue;
    const budget = effectiveTypoBudget(lower.length, maxEdit);
    if (budget <= 0) continue;
    if (transport.remainingSubrequests() < 3) break;

    if (await lookupExactTermCached(idx, lower, transport, reqBlockCache)) {
      continue;
    }

    const prefixes = [];
    for (const plen of [4, 3, 2]) {
      if (lower.length >= plen) {
        const p = lower.slice(0, plen);
        if (!prefixes.includes(p)) prefixes.push(p);
      }
    }
    if (lower.length >= 2 && lower[0] !== lower[1]) {
      const sw = lower[1] + lower[0];
      if (lower.length >= 4) prefixes.push(sw + lower.slice(2, 4));
      prefixes.push(sw);
    }

    const seenIds = new Set();
    const cands = [];
    let scanned = 0;
    for (const pref of prefixes) {
      if (scanned >= maxCandidates || transport.remainingSubrequests() < 2) break;
      const prefBytes = UTF8_ENCODER.encode(pref);
      const startBlk = Math.max(0, bisectRightFence(idx, prefBytes) - 1);
      const entries = await fetchBlockEntriesCached(idx, startBlk, transport, reqBlockCache);
      let donePref = false;
      for (const e of entries) {
        if (compareBytes(e.keyBytes, prefBytes) < 0) continue;
        if (!bytesStartsWith(e.keyBytes, prefBytes)) {
          donePref = true;
          break;
        }
        scanned += 1;
        if (!seenIds.has(e.termId) && !FORBIDDEN_KEYS.has(e.term)) {
          seenIds.add(e.termId);
          const dist = damerauLevenshteinBounded(lower, e.term, budget);
          if (dist >= 1 && dist <= budget) {
            cands.push({ term: e.term, termId: e.termId, editDistance: dist });
          }
        }
        if (scanned >= maxCandidates) {
          donePref = true;
          break;
        }
      }
      if (
        !donePref &&
        scanned < maxCandidates &&
        startBlk + 1 < idx.numBlocks &&
        transport.remainingSubrequests() >= 2
      ) {
        const nextEntries = await fetchBlockEntriesCached(
          idx,
          startBlk + 1,
          transport,
          reqBlockCache,
        );
        for (const e of nextEntries) {
          if (!bytesStartsWith(e.keyBytes, prefBytes)) break;
          scanned += 1;
          if (!seenIds.has(e.termId) && !FORBIDDEN_KEYS.has(e.term)) {
            seenIds.add(e.termId);
            const dist = damerauLevenshteinBounded(lower, e.term, budget);
            if (dist >= 1 && dist <= budget) {
              cands.push({ term: e.term, termId: e.termId, editDistance: dist });
            }
          }
          if (scanned >= maxCandidates) break;
        }
      }
    }

    if (cands.length === 0 || transport.remainingSubrequests() < 1) continue;
    const dfMap = await fetchTermDfMap(
      idx,
      cands.map((c) => c.termId),
      transport,
    );
    let best = null;
    for (const c of cands) {
      const df = dfMap.get(c.termId) ?? 0;
      if (df < minDf) continue;
      if (
        !best ||
        c.editDistance < best.editDistance ||
        (c.editDistance === best.editDistance && df > best.df) ||
        (c.editDistance === best.editDistance && df === best.df && compareUtf8(c.term, best.term) < 0)
      ) {
        best = { term: c.term, editDistance: c.editDistance, df };
      }
    }
    if (best) {
      parts[pi] = best.term;
      replacements.push({
        from: piece,
        to: best.term,
        editDistance: best.editDistance,
        df: best.df,
      });
      changed = true;
    }
  }

  if (!changed || replacements.length === 0) return null;
  const suggestedQuery = parts.join("");
  if (suggestedQuery === rawQuery) return null;
  return { suggestedQuery, replacements };
}
