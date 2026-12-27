/**
 * Lazy Range-backed readers for optional archive planes:
 *   - `FSPG0001` (`pageOffsets`): 1-indexed page enrichment matching `http_server.py`.
 *   - `FSEID001` (`externalIds`): exact external-ID resolution & bounded scan filter.
 *   - `FSDT0001` (`dates`): exact `int32` date / `int64` timestamp range filtering and
 *     chronological `year`/`month`/`day` histograms.
 *
 * Dependency tier: pure Web/Workers APIs only (zero Node globals, zero WASM);
 * reuses `parseStrictJsonBytes` from `./strict_json.mjs`.
 */

import { parseStrictJsonBytes } from "./strict_json.mjs";

export const FSPG_V1_MAGIC = "FSPG0001";
export const FSEID_V1_MAGIC = "FSEID001";
export const FSDT_V1_MAGIC = "FSDT0001";

export const DATE_NULL_I32 = -2147483648;
export const INT32_MAX = 2147483647;
export const TIMESTAMP_NULL_I64 = -9223372036854775808n;
export const INT64_MAX = 9223372036854775807n;

export const DEFAULT_MAX_PLANE_HEADER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DATE_CHUNK_DOCS = 65536;
export const DEFAULT_MAX_FSEID_SCAN_BYTES = 4 * 1024 * 1024;
export const MAX_DATE_INTERVAL_FIELDS = 16;

export class PlaneInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlaneInputError";
    this.status = 400;
  }
}

export class PlaneBudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlaneBudgetError";
    this.status = 503;
  }
}

const HEADER_PROBE_BYTES = 4096;
const MICROS_PER_DAY = 86400000000n;
const MICROS_PER_HOUR = 3600000000n;
const MICROS_PER_MINUTE = 60000000n;
const MICROS_PER_SECOND = 1000000n;
const MIN_ORDINAL_DAYS = -719162n; // 0001-01-01 relative to 1970-01-01
const MAX_ORDINAL_DAYS = 2932896n; // 9999-12-31 relative to 1970-01-01
const SHA256_HEX64_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|z|([+-])(\d{2}):(\d{2}))?$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });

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

function readI64BigInt(dv, offset) {
  const lo = BigInt(dv.getUint32(offset, true));
  const hi = BigInt(dv.getInt32(offset + 4, true));
  return (hi << 32n) | lo;
}

function floorDivBigInt(a, b) {
  const q = a / b;
  const r = a % b;
  return r !== 0n && (r < 0n) !== (b < 0n) ? q - 1n : q;
}

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  if (m === 2) return isLeapYear(y) ? 29 : 28;
  if (m === 4 || m === 6 || m === 9 || m === 11) return 30;
  return 31;
}

/** Howard Hinnant days-from-civil (1970-01-01 -> 0n). */
function civilToDays(y, m, d) {
  if (y < 1 || y > 9999 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new Error(`Invalid calendar date ${y}-${m}-${d}`);
  }
  const yr = y - (m <= 2 ? 1 : 0);
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const mp = m > 2 ? m - 3 : m + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return BigInt(era * 146097 + doe - 719468);
}

/** Howard Hinnant civil-from-days (exact integer, zero TZ/DST drift). */
export function daysToIsoDate(daysInt, interval = "day") {
  const z = BigInt(daysInt) + 719468n;
  const era = (z >= 0n ? z : z - 146096n) / 146097n;
  const doe = z - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const y0 = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const d = doy - (153n * mp + 2n) / 5n + 1n;
  const m = mp + (mp < 10n ? 3n : -9n);
  const y = y0 + (m <= 2n ? 1n : 0n);
  const yy = String(y).padStart(4, "0");
  if (interval === "year") return yy;
  const mm = String(m).padStart(2, "0");
  if (interval === "month") return `${yy}-${mm}`;
  const dd = String(d).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function isBitSet(bitset, docId) {
  return (bitset[docId >>> 3] & (1 << (docId & 7))) !== 0;
}

export function setBit(bitset, docId) {
  bitset[docId >>> 3] |= 1 << (docId & 7);
}

function validateSectionDesc(sections, name, minOffset, fileSize, label) {
  if (!Object.prototype.hasOwnProperty.call(sections, name)) {
    throw new Error(`${label} missing required section '${name}'`);
  }
  const sec = sections[name];
  if (!isPlainObject(sec)) {
    throw new Error(`${label} section '${name}' must be an object`);
  }
  const { offset, nbytes } = sec;
  if (!isSafeNonNegInt(offset) || !isSafeNonNegInt(nbytes)) {
    throw new Error(`${label} section '${name}' invalid offset/nbytes`);
  }
  if (offset < minOffset || (offset & 63) !== 0 || offset + nbytes > fileSize) {
    throw new Error(
      `${label} section '${name}' bounds/alignment mismatch: [${offset}, ${offset + nbytes}) size=${fileSize}`,
    );
  }
  return { name, offset, nbytes };
}

function assertNonOverlapping(secList, label) {
  const active = secList.filter((s) => s.nbytes > 0).sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < active.length; i++) {
    const prev = active[i - 1];
    const cur = active[i];
    if (prev.offset + prev.nbytes > cur.offset) {
      throw new Error(`${label} overlapping sections '${prev.name}' and '${cur.name}'`);
    }
  }
}

/**
 * Resolves an optional plane descriptor from either `manifest.assets[assetKey]`
 * (range bundle format) or `manifest.planes[planeKey]` (server archive format)
 * with zero cold R2 GETs.
 */
export function resolveManifestPlaneAsset(
  manifest,
  resolver,
  resolveBundleAsset,
  assetKey,
  planeKey,
  { expectedKind = null, expectedMagic = null, numDocs = null } = {},
) {
  let assetRef = null;
  const assetDef = manifest?.assets?.[assetKey];
  if (assetDef !== undefined && assetDef !== null) {
    const target = resolveBundleAsset(resolver, assetDef);
    if (
      assetDef.numDocs !== undefined &&
      assetDef.numDocs !== null &&
      numDocs !== null &&
      assetDef.numDocs !== numDocs
    ) {
      throw new Error(
        `assets.${assetKey}.numDocs=${String(assetDef.numDocs)} != manifest numDocs=${numDocs}`,
      );
    }
    assetRef = {
      key: target.key,
      assetMeta: target.assetMeta,
      planeMeta: assetDef,
    };
  }

  let planeRef = null;
  const planeDef = manifest?.planes?.[planeKey];
  if (planeDef !== undefined && planeDef !== null) {
    if (!isPlainObject(planeDef)) {
      throw new Error(`Invalid manifest 'planes.${planeKey}'`);
    }
    if (expectedKind && planeDef.kind !== undefined && planeDef.kind !== null && planeDef.kind !== expectedKind) {
      throw new Error(`Unsupported planes.${planeKey}.kind '${String(planeDef.kind)}'`);
    }
    if (expectedMagic && planeDef.magic !== undefined && planeDef.magic !== null && planeDef.magic !== expectedMagic) {
      throw new Error(`Unsupported planes.${planeKey}.magic '${String(planeDef.magic)}'`);
    }
    const hasFile = planeDef.file !== undefined && planeDef.file !== null;
    const hasPath = planeDef.path !== undefined && planeDef.path !== null;
    if (hasFile && hasPath && planeDef.file !== planeDef.path) {
      throw new Error(`Conflicting planes.${planeKey} file vs path`);
    }
    const rel = hasFile ? planeDef.file : planeDef.path;
    if (typeof rel !== "string" || !rel) {
      throw new Error(`Missing planes.${planeKey}.file/path`);
    }
    if (planeDef.numDocs !== undefined && planeDef.numDocs !== null && numDocs !== null) {
      if (!isSafeNonNegInt(planeDef.numDocs) || planeDef.numDocs !== numDocs) {
        throw new Error(
          `planes.${planeKey}.numDocs=${String(planeDef.numDocs)} != manifest numDocs=${numDocs}`,
        );
      }
    }
    let sha256;
    if (planeDef.sha256 !== undefined && planeDef.sha256 !== null) {
      if (typeof planeDef.sha256 !== "string" || !SHA256_HEX64_RE.test(planeDef.sha256.trim())) {
        throw new Error(`Invalid planes.${planeKey}.sha256`);
      }
      sha256 = `sha256:${planeDef.sha256.trim().replace(/^sha256:/i, "").toLowerCase()}`;
    }
    const target = resolveBundleAsset(resolver, {
      url: rel,
      ...(planeDef.nbytes !== undefined && planeDef.nbytes !== null ? { nbytes: planeDef.nbytes } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
    planeRef = {
      key: target.key,
      assetMeta: target.assetMeta,
      planeMeta: planeDef,
    };
  }

  if (assetRef && planeRef) {
    if (assetRef.key !== planeRef.key) {
      throw new Error(
        `Conflicting manifest assets.${assetKey} ('${assetRef.key}') vs planes.${planeKey} ('${planeRef.key}')`,
      );
    }
    const aNb = assetRef.assetMeta?.nbytes;
    const pNb = planeRef.assetMeta?.nbytes;
    if (aNb !== undefined && pNb !== undefined && aNb !== pNb) {
      throw new Error(`Conflicting nbytes between assets.${assetKey} (${aNb}) and planes.${planeKey} (${pNb})`);
    }
    const aSha = assetRef.assetMeta?.sha256;
    const pSha = planeRef.assetMeta?.sha256;
    if (aSha && pSha && String(aSha).toLowerCase() !== String(pSha).toLowerCase()) {
      throw new Error(`Conflicting sha256 between assets.${assetKey} and planes.${planeKey}`);
    }
  }
  return assetRef ?? planeRef;
}

/**
 * Range-reads and strictly validates an 8B-magic + `<Q` JSON header container preamble.
 */
export async function readSectionedContainerHeader(
  transport,
  assetRef,
  expectedMagic,
  { expectedNumDocs = null, maxHeaderBytes = DEFAULT_MAX_PLANE_HEADER_BYTES } = {},
) {
  const declSize = assetRef.assetMeta?.nbytes;
  if (declSize !== undefined && declSize !== null && (!isSafeNonNegInt(declSize) || declSize < 16)) {
    throw new Error(`Truncated ${expectedMagic} container (nbytes=${String(declSize)})`);
  }
  const probeLen =
    declSize !== undefined && declSize !== null ? Math.min(HEADER_PROBE_BYTES, declSize) : HEADER_PROBE_BYTES;
  const { bytes: head, size: actualSize } = await transport.getRangeBytesWithSize(
    assetRef.key,
    0,
    probeLen,
    assetRef.assetMeta,
    { allowTailClamp: true },
  );
  if (head.byteLength < 16) {
    throw new Error(`Truncated ${expectedMagic} container header (${head.byteLength} B)`);
  }
  const fileSize = actualSize ?? declSize ?? null;
  if (fileSize === null || !isSafeNonNegInt(fileSize) || fileSize < 16) {
    throw new Error(`Truncated ${expectedMagic} container header`);
  }
  if (declSize !== undefined && declSize !== null && fileSize !== declSize) {
    throw new Error(`${expectedMagic} size=${fileSize} != manifest nbytes=${declSize}`);
  }
  const magic = String.fromCharCode(...head.subarray(0, 8));
  if (magic !== expectedMagic) {
    throw new Error(`Invalid ${expectedMagic} magic '${magic}'`);
  }
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const hdrLen = readU64AsSafeInt(dv, 8, `${expectedMagic} header length`);
  if (hdrLen === 0 || hdrLen > maxHeaderBytes || 16 + hdrLen > fileSize) {
    throw new Error(`Corrupt ${expectedMagic} header length ${hdrLen} for size ${fileSize}`);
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
  const hdr = parseStrictJsonBytes(hdrBytes, `${expectedMagic} header`, (msg) => new Error(msg));
  if (hdr.schemaVersion !== "1") {
    throw new Error(`Unsupported ${expectedMagic} schemaVersion='${String(hdr.schemaVersion)}'`);
  }
  if (!isSafeNonNegInt(hdr.numDocs)) {
    throw new Error(`Invalid ${expectedMagic} numDocs`);
  }
  if (expectedNumDocs !== null && hdr.numDocs !== expectedNumDocs) {
    throw new Error(`${expectedMagic} numDocs=${hdr.numDocs} != expected ${expectedNumDocs}`);
  }
  if (!isPlainObject(hdr.sections)) {
    throw new Error(`${expectedMagic} missing sections object`);
  }
  return { hdr, fileSize, hdrEnd: 16 + hdrLen };
}

function validateDocIdList(docIds, numDocs, label) {
  const out = [];
  for (const d of docIds) {
    if (!isSafeNonNegInt(d) || d >= numDocs) {
      throw new Error(`${label} docId ${String(d)} out of bounds [0, ${numDocs})`);
    }
    out.push(d);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. `FSPG0001` (`pageOffsets`)
// ---------------------------------------------------------------------------

export async function openPageOffsetsIndex(assetRef, transport, expectedNumDocs) {
  const { hdr, fileSize, hdrEnd } = await readSectionedContainerHeader(
    transport,
    assetRef,
    FSPG_V1_MAGIC,
    { expectedNumDocs },
  );
  const offSec = validateSectionDesc(hdr.sections, "offsets_u64", hdrEnd, fileSize, FSPG_V1_MAGIC);
  const pgSec = validateSectionDesc(hdr.sections, "pages_i32", hdrEnd, fileSize, FSPG_V1_MAGIC);
  assertNonOverlapping([offSec, pgSec], FSPG_V1_MAGIC);
  if (offSec.nbytes !== (hdr.numDocs + 1) * 8) {
    throw new Error(`FSPG0001 offsets_u64 nbytes mismatch`);
  }
  if (pgSec.nbytes % 4 !== 0) {
    throw new Error(`FSPG0001 pages_i32 nbytes not multiple of 4`);
  }
  return Object.freeze({
    assetRef,
    numDocs: hdr.numDocs,
    offBase: offSec.offset,
    pgBase: pgSec.offset,
    pagesCount: pgSec.nbytes / 4,
  });
}

export async function resolvePageOffsets(idx, docIds, transport) {
  const clean = validateDocIdList(docIds, idx.numDocs, "FSPG0001");
  if (clean.length === 0) return [];
  const unique = [...new Set(clean)].sort((a, b) => a - b);
  const offSpans = unique.map((d) => ({
    start: idx.offBase + d * 8,
    end: idx.offBase + (d + 2) * 8,
  }));
  const offParts = await transport.fetchCoalescedSpans(
    idx.assetRef.key,
    offSpans,
    idx.assetRef.assetMeta,
    { gapMergeBytes: 4096 },
  );
  const spansByDoc = new Map();
  const pgSpans = [];
  const pgDocs = [];
  for (let i = 0; i < unique.length; i++) {
    const d = unique[i];
    const dv = new DataView(offParts[i].buffer, offParts[i].byteOffset, offParts[i].byteLength);
    const s0 = readU64AsSafeInt(dv, 0, `FSPG0001 offset[${d}]`);
    const s1 = readU64AsSafeInt(dv, 8, `FSPG0001 offset[${d + 1}]`);
    if (s0 > s1 || s1 > idx.pagesCount) {
      throw new Error(`Corrupt FSPG0001 offset pair for doc ${d}: [${s0}, ${s1}) > ${idx.pagesCount}`);
    }
    spansByDoc.set(d, [s0, s1]);
    if (s1 > s0) {
      pgSpans.push({ start: idx.pgBase + s0 * 4, end: idx.pgBase + s1 * 4 });
      pgDocs.push(d);
    }
  }
  const resolved = new Map();
  for (const d of unique) resolved.set(d, null);
  if (pgSpans.length > 0) {
    const pgParts = await transport.fetchCoalescedSpans(
      idx.assetRef.key,
      pgSpans,
      idx.assetRef.assetMeta,
      { gapMergeBytes: 4096 },
    );
    for (let i = 0; i < pgDocs.length; i++) {
      const d = pgDocs[i];
      const buf = pgParts[i];
      const count = buf.byteLength / 4;
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const arr = new Array(count);
      for (let j = 0; j < count; j++) {
        const val = dv.getInt32(j * 4, true);
        if (val < 0 || (j === 0 && val !== 0) || (j > 0 && val < arr[j - 1])) {
          throw new Error(`Corrupt FSPG0001 page offsets for doc ${d} at index ${j}: ${val}`);
        }
        arr[j] = val;
      }
      resolved.set(d, arr);
    }
  }
  return clean.map((d) => resolved.get(d));
}

function bisectRightInt(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function bisectLeftInt(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Exact 1-indexed page computation matching `http_server.py` (`bisect_right` / `bisect_left`).
 */
export function computePassagePageInfo(pageOffsets, { startByte = 0, endByte = null, sourceBytes = null } = {}) {
  if (!Array.isArray(pageOffsets) || pageOffsets.length === 0 || pageOffsets[0] !== 0) {
    return null;
  }
  const effEnd = endByte === null ? startByte + 1 : endByte;
  if (sourceBytes !== null && effEnd > sourceBytes) {
    return { page_count: pageOffsets.length };
  }
  const pg = bisectRightInt(pageOffsets, startByte);
  const lastPg = bisectLeftInt(pageOffsets, effEnd);
  if (pg < 1 || pg > pageOffsets.length) {
    return { page_count: pageOffsets.length };
  }
  const out = {
    page_count: pageOffsets.length,
    match_page: pg,
    passage_at: startByte - pageOffsets[pg - 1],
  };
  if (pg !== lastPg && lastPg >= 1 && lastPg <= pageOffsets.length && effEnd > startByte) {
    out.match_page_end = lastPg;
    out.passage_end_at = 0;
  }
  return out;
}

function utf8ByteLengthOfPrefix(text, utf16Index) {
  if (utf16Index <= 0) return 0;
  return UTF8_ENCODER.encode(text.slice(0, utf16Index)).byteLength;
}

/**
 * Enriches a hydrated search hit with 1-indexed page metadata and `#page=` URL fragment.
 */
export function enrichHitWithPageInfo(hit, bodyText, pageOffsets) {
  if (!Array.isArray(pageOffsets) || pageOffsets.length === 0 || pageOffsets[0] !== 0) {
    return hit;
  }
  if (typeof bodyText !== "string" || bodyText.length === 0) {
    // Without hydrated body text, never fabricate match_page=1; emit page_count only.
    return { ...hit, page_count: pageOffsets.length };
  }
  const textStr = bodyText;
  const sourceBytes = UTF8_ENCODER.encode(textStr).byteLength;
  let startByte = 0;
  let endByte = Math.max(1, sourceBytes);
  const firstSpan = Array.isArray(hit?.snippet?.spans) && hit.snippet.spans.length > 0 ? hit.snippet.spans[0] : null;
  if (
    firstSpan &&
    typeof firstSpan === "object" &&
    !Array.isArray(firstSpan) &&
    isSafeNonNegInt(firstSpan.utf8Start) &&
    isSafeNonNegInt(firstSpan.utf8End) &&
    firstSpan.utf8End > firstSpan.utf8Start
  ) {
    startByte = firstSpan.utf8Start;
    endByte = firstSpan.utf8End;
  } else {
    const snipText = typeof hit?.snippet?.text === "string" ? hit.snippet.text : null;
    if (snipText && snipText.length > 0) {
      const idx = textStr.indexOf(snipText);
      if (idx >= 0) {
        startByte = utf8ByteLengthOfPrefix(textStr, idx);
        endByte = startByte + UTF8_ENCODER.encode(snipText).byteLength;
      }
    }
  }
  const info = computePassagePageInfo(pageOffsets, {
    startByte,
    endByte,
    sourceBytes: sourceBytes > 0 ? Math.max(sourceBytes, endByte) : null,
  });
  if (!info) return hit;
  let nextUrl = hit.url;
  if (typeof nextUrl === "string" && nextUrl && info.match_page >= 1 && !nextUrl.includes("#")) {
    nextUrl = `${nextUrl}#page=${info.match_page}`;
  }
  return {
    ...hit,
    ...(nextUrl ? { url: nextUrl } : {}),
    ...info,
  };
}

export function enrichSectionWithPageInfo(sectionOut, pageOffsets, { startChar = 0, bodyText = "" } = {}) {
  if (!Array.isArray(pageOffsets) || pageOffsets.length === 0 || pageOffsets[0] !== 0) {
    return sectionOut;
  }
  const startByte = utf8ByteLengthOfPrefix(bodyText, startChar);
  const info = computePassagePageInfo(pageOffsets, { startByte, endByte: startByte + 1 });
  if (!info) return sectionOut;
  return {
    ...sectionOut,
    page_count: info.page_count,
    ...(info.match_page !== undefined ? { page_start: info.match_page, match_page: info.match_page } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. `FSEID001` (`externalIds`)
// ---------------------------------------------------------------------------

export async function openExternalIdsIndex(assetRef, transport, expectedNumDocs) {
  const { hdr, fileSize, hdrEnd } = await readSectionedContainerHeader(
    transport,
    assetRef,
    FSEID_V1_MAGIC,
    { expectedNumDocs },
  );
  const offSec = validateSectionDesc(hdr.sections, "offsets_u64", hdrEnd, fileSize, FSEID_V1_MAGIC);
  const idsSec = validateSectionDesc(hdr.sections, "ids_utf8", hdrEnd, fileSize, FSEID_V1_MAGIC);
  assertNonOverlapping([offSec, idsSec], FSEID_V1_MAGIC);
  if (offSec.nbytes !== (hdr.numDocs + 1) * 8) {
    throw new Error(`FSEID001 offsets_u64 nbytes mismatch`);
  }
  return Object.freeze({
    assetRef,
    numDocs: hdr.numDocs,
    offBase: offSec.offset,
    idsBase: idsSec.offset,
    idsNbytes: idsSec.nbytes,
  });
}

export async function resolveExternalIds(idx, docIds, transport) {
  const clean = validateDocIdList(docIds, idx.numDocs, "FSEID001");
  if (clean.length === 0) return [];
  const unique = [...new Set(clean)].sort((a, b) => a - b);
  const offSpans = unique.map((d) => ({
    start: idx.offBase + d * 8,
    end: idx.offBase + (d + 2) * 8,
  }));
  const offParts = await transport.fetchCoalescedSpans(
    idx.assetRef.key,
    offSpans,
    idx.assetRef.assetMeta,
    { gapMergeBytes: 4096 },
  );
  const spansByDoc = new Map();
  const strSpans = [];
  const strDocs = [];
  for (let i = 0; i < unique.length; i++) {
    const d = unique[i];
    const dv = new DataView(offParts[i].buffer, offParts[i].byteOffset, offParts[i].byteLength);
    const s0 = readU64AsSafeInt(dv, 0, `FSEID001 offset[${d}]`);
    const s1 = readU64AsSafeInt(dv, 8, `FSEID001 offset[${d + 1}]`);
    if (s0 > s1 || s1 > idx.idsNbytes) {
      throw new Error(`Corrupt FSEID001 offset pair for doc ${d}: [${s0}, ${s1}) > ${idx.idsNbytes}`);
    }
    spansByDoc.set(d, [s0, s1]);
    if (s1 > s0) {
      strSpans.push({ start: idx.idsBase + s0, end: idx.idsBase + s1 });
      strDocs.push(d);
    }
  }
  const resolved = new Map();
  for (const d of unique) resolved.set(d, "");
  if (strSpans.length > 0) {
    const strParts = await transport.fetchCoalescedSpans(
      idx.assetRef.key,
      strSpans,
      idx.assetRef.assetMeta,
      { gapMergeBytes: 4096 },
    );
    for (let i = 0; i < strDocs.length; i++) {
      const d = strDocs[i];
      try {
        resolved.set(d, UTF8_DECODER_FATAL.decode(strParts[i]));
      } catch {
        throw new Error(`Invalid UTF-8 in FSEID001 for doc ${d}`);
      }
    }
  }
  return clean.map((d) => resolved.get(d));
}

/**
 * Bounded Range scan over `FSEID001` to resolve/filter exact external IDs.
 * Fails closed (`complete: false, budgetExceeded: true`) when scan budget is exceeded.
 */
export async function findDocIdsByExternalIds(
  idx,
  targetIds,
  transport,
  {
    maxScanBytes = DEFAULT_MAX_FSEID_SCAN_BYTES,
    chunkDocs = 4096,
    stopAfterAllFound = false,
  } = {},
) {
  const targetSet = new Set(targetIds);
  const matchesById = new Map();
  const docIds = [];
  if (targetSet.size === 0 || idx.numDocs === 0) {
    return { docIds, matchesById, scannedDocs: 0, complete: true, budgetExceeded: false };
  }
  let bytesScanned = 0;
  let scannedDocs = 0;
  for (let startDoc = 0; startDoc < idx.numDocs; startDoc += chunkDocs) {
    const endDoc = Math.min(idx.numDocs, startDoc + chunkDocs);
    const offStart = idx.offBase + startDoc * 8;
    const offEnd = idx.offBase + (endDoc + 1) * 8;
    const offLen = offEnd - offStart;
    if (bytesScanned + offLen > maxScanBytes || transport.remainingSubrequests() < 1) {
      return { docIds, matchesById, scannedDocs, complete: false, budgetExceeded: true };
    }
    const offBuf = await transport.getRangeBytes(
      idx.assetRef.key,
      offStart,
      offEnd,
      idx.assetRef.assetMeta,
    );
    bytesScanned += offBuf.byteLength;
    const offDv = new DataView(offBuf.buffer, offBuf.byteOffset, offBuf.byteLength);
    const firstS0 = readU64AsSafeInt(offDv, 0, `FSEID001 offset[${startDoc}]`);
    const lastS1 = readU64AsSafeInt(offDv, (endDoc - startDoc) * 8, `FSEID001 offset[${endDoc}]`);
    if (firstS0 > lastS1 || lastS1 > idx.idsNbytes) {
      throw new Error(`Corrupt FSEID001 chunk offset span [${firstS0}, ${lastS1}) > ${idx.idsNbytes}`);
    }
    const bodyLen = lastS1 - firstS0;
    let bodyBuf = new Uint8Array(0);
    if (bodyLen > 0) {
      if (bytesScanned + bodyLen > maxScanBytes || transport.remainingSubrequests() < 1) {
        return { docIds, matchesById, scannedDocs, complete: false, budgetExceeded: true };
      }
      bodyBuf = await transport.getRangeBytes(
        idx.assetRef.key,
        idx.idsBase + firstS0,
        idx.idsBase + lastS1,
        idx.assetRef.assetMeta,
      );
      bytesScanned += bodyBuf.byteLength;
    }
    let prevOff = firstS0;
    for (let d = startDoc; d < endDoc; d++) {
      const nextOff = readU64AsSafeInt(offDv, (d - startDoc + 1) * 8, `FSEID001 offset[${d + 1}]`);
      if (nextOff < prevOff || nextOff > lastS1) {
        throw new Error(`Corrupt FSEID001 non-monotonic offset at doc ${d}`);
      }
      const s0 = prevOff - firstS0;
      const s1 = nextOff - firstS0;
      prevOff = nextOff;
      let extId;
      try {
        extId = s1 === s0 ? "" : UTF8_DECODER_FATAL.decode(bodyBuf.subarray(s0, s1));
      } catch {
        throw new Error(`Invalid UTF-8 in FSEID001 for doc ${d}`);
      }
      if (targetSet.has(extId)) {
        docIds.push(d);
        let list = matchesById.get(extId);
        if (!list) {
          list = [];
          matchesById.set(extId, list);
        }
        list.push(d);
      }
    }
    scannedDocs = endDoc;
    if (stopAfterAllFound && matchesById.size === targetSet.size) {
      break;
    }
  }
  return { docIds, matchesById, scannedDocs, complete: true, budgetExceeded: false };
}

// ---------------------------------------------------------------------------
// 3. `FSDT0001` (`dates`)
// ---------------------------------------------------------------------------

/**
 * Exact date/timestamp bound parser matching `metadata_store.py` (zero float loss).
 * Returns `number` (int32 epoch days) for `"date"` or `bigint` (int64 UTC epoch us) for `"timestamp"`.
 */
export function parseDateBound(value, kind) {
  if (typeof value === "boolean") {
    throw new Error(`Date bound cannot be boolean`);
  }
  if (kind === "date") {
    let days;
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) throw new Error(`Invalid epoch-day integer: ${String(value)}`);
      days = value;
    } else if (typeof value === "string") {
      const s = value.trim();
      const m = ISO_DATE_RE.exec(s);
      if (!m) throw new Error(`Invalid ISO date '${s}' (expected YYYY-MM-DD)`);
      days = Number(civilToDays(Number(m[1]), Number(m[2]), Number(m[3])));
    } else {
      throw new Error(`Unsupported date bound value`);
    }
    if (days <= DATE_NULL_I32 || days > INT32_MAX) {
      throw new Error(`Date epoch-day ${days} out of int32 range`);
    }
    return days;
  }
  if (kind === "timestamp") {
    let us;
    if (typeof value === "bigint") {
      us = value;
    } else if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) {
        throw new Error(`Invalid epoch-microsecond integer: ${String(value)}`);
      }
      us = BigInt(value);
    } else if (typeof value === "string") {
      const s = value.trim();
      const dm = ISO_DATE_RE.exec(s);
      if (dm) {
        us = civilToDays(Number(dm[1]), Number(dm[2]), Number(dm[3])) * MICROS_PER_DAY;
      } else {
        const tm = ISO_TS_RE.exec(s);
        if (!tm) throw new Error(`Invalid ISO timestamp '${s}'`);
        const days = civilToDays(Number(tm[1]), Number(tm[2]), Number(tm[3]));
        const hh = Number(tm[4]);
        const mm = Number(tm[5]);
        const ss = Number(tm[6]);
        if (hh > 23 || mm > 59 || ss > 59) {
          throw new Error(`Invalid time component in ISO timestamp '${s}'`);
        }
        const frac = tm[7] ? BigInt(tm[7].padEnd(6, "0")) : 0n;
        let tzOffsetUs = 0n;
        if (tm[9]) {
          const oh = Number(tm[10]);
          const om = Number(tm[11]);
          if (oh > 23 || om > 59) throw new Error(`Invalid timezone offset in '${s}'`);
          const sign = tm[9] === "+" ? 1n : -1n;
          tzOffsetUs = sign * (BigInt(oh) * MICROS_PER_HOUR + BigInt(om) * MICROS_PER_MINUTE);
        }
        us =
          days * MICROS_PER_DAY +
          BigInt(hh) * MICROS_PER_HOUR +
          BigInt(mm) * MICROS_PER_MINUTE +
          BigInt(ss) * MICROS_PER_SECOND +
          frac -
          tzOffsetUs;
      }
    } else {
      throw new Error(`Unsupported timestamp bound value`);
    }
    if (us <= TIMESTAMP_NULL_I64 || us > INT64_MAX) {
      throw new Error(`Timestamp epoch-microseconds out of int64 range`);
    }
    return us;
  }
  throw new Error(`Unsupported FSDT0001 field kind '${String(kind)}'`);
}

export async function openDatePlaneIndex(assetRef, transport, expectedNumDocs) {
  const { hdr, fileSize, hdrEnd } = await readSectionedContainerHeader(
    transport,
    assetRef,
    FSDT_V1_MAGIC,
    { expectedNumDocs },
  );
  if (!isPlainObject(hdr.fields)) {
    throw new Error(`FSDT0001 missing fields object`);
  }
  const fields = Object.create(null);
  const fieldNames = [];
  const validatedSecs = [];
  for (const [fname, kind] of Object.entries(hdr.fields)) {
    if (!fname || FORBIDDEN_KEYS.has(fname) || fname.includes("\0")) {
      throw new Error(`Invalid FSDT0001 field name '${fname}'`);
    }
    if (kind !== "date" && kind !== "timestamp") {
      throw new Error(`Unsupported FSDT0001 field kind '${String(kind)}' for '${fname}'`);
    }
    const width = kind === "date" ? 4 : 8;
    const colSec = validateSectionDesc(hdr.sections, `col:${fname}`, hdrEnd, fileSize, FSDT_V1_MAGIC);
    if (colSec.nbytes !== hdr.numDocs * width) {
      throw new Error(`FSDT0001 section 'col:${fname}' nbytes mismatch`);
    }
    validatedSecs.push(colSec);
    const recKey = `recency:${fname}`;
    let recSec = null;
    if (Object.prototype.hasOwnProperty.call(hdr.sections, recKey)) {
      recSec = validateSectionDesc(hdr.sections, recKey, hdrEnd, fileSize, FSDT_V1_MAGIC);
      if (recSec.nbytes !== hdr.numDocs * 4) {
        throw new Error(`FSDT0001 section '${recKey}' nbytes mismatch`);
      }
      validatedSecs.push(recSec);
    }
    fields[fname] = Object.freeze({ name: fname, kind, width, colSec, recSec });
    fieldNames.push(fname);
  }
  assertNonOverlapping(validatedSecs, FSDT_V1_MAGIC);
  return Object.freeze({
    assetRef,
    numDocs: hdr.numDocs,
    fields: Object.freeze(fields),
    fieldNames: Object.freeze(fieldNames),
    defaultField: fieldNames.length > 0 ? fieldNames[0] : null,
  });
}

/**
 * Builds an LSB-first `Uint8Array` allow bitset over `FSDT0001` via bounded Range chunks.
 */
export async function buildDateRangeBitset(
  idx,
  { field = null, from = null, to = null, inclusiveTo = null } = {},
  transport,
  { chunkDocs = DEFAULT_DATE_CHUNK_DOCS } = {},
) {
  const fname = field ?? idx.defaultField;
  if (!fname || !Object.prototype.hasOwnProperty.call(idx.fields, fname)) {
    throw new PlaneInputError(`Unknown date field '${String(fname)}'`);
  }
  const fmeta = idx.fields[fname];
  const effIncTo = inclusiveTo === null || inclusiveTo === undefined ? fmeta.kind === "date" : inclusiveTo;
  if (typeof effIncTo !== "boolean") {
    throw new PlaneInputError(`inclusiveTo must be a boolean`);
  }
  let lo;
  let hi;
  try {
    lo = from === null || from === undefined ? null : parseDateBound(from, fmeta.kind);
    hi = to === null || to === undefined ? null : parseDateBound(to, fmeta.kind);
  } catch (err) {
    throw new PlaneInputError(err instanceof Error ? err.message : "Invalid dateRange bound");
  }
  const bitsetLen = Math.ceil(idx.numDocs / 8);
  const allowBitset = new Uint8Array(bitsetLen);
  if (idx.numDocs === 0) {
    return { field: fname, kind: fmeta.kind, allowBitset, matchCount: 0, missingCount: 0 };
  }
  if (lo !== null && hi !== null && ((effIncTo && lo > hi) || (!effIncTo && lo >= hi))) {
    return { field: fname, kind: fmeta.kind, allowBitset, matchCount: 0, missingCount: 0 };
  }

  const maxDocsPerChunk = Math.max(
    1,
    Math.min(chunkDocs, Math.floor((transport.maxRangeBytes ?? 16 * 1024 * 1024) / fmeta.width)),
  );
  let matchCount = 0;
  let missingCount = 0;
  for (let startDoc = 0; startDoc < idx.numDocs; startDoc += maxDocsPerChunk) {
    if (transport.remainingSubrequests() < 1) {
      throw new PlaneBudgetError(`FSDT0001 date range scan exceeded subrequest budget`);
    }
    const endDoc = Math.min(idx.numDocs, startDoc + maxDocsPerChunk);
    const startByte = fmeta.colSec.offset + startDoc * fmeta.width;
    const endByte = fmeta.colSec.offset + endDoc * fmeta.width;
    const buf = await transport.getRangeBytes(
      idx.assetRef.key,
      startByte,
      endByte,
      idx.assetRef.assetMeta,
    );
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (fmeta.kind === "date") {
      for (let i = 0; i < endDoc - startDoc; i++) {
        const val = dv.getInt32(i * 4, true);
        if (val === DATE_NULL_I32) {
          missingCount += 1;
          continue;
        }
        if (lo !== null && val < lo) continue;
        if (hi !== null && (effIncTo ? val > hi : val >= hi)) continue;
        setBit(allowBitset, startDoc + i);
        matchCount += 1;
      }
    } else {
      for (let i = 0; i < endDoc - startDoc; i++) {
        const val = readI64BigInt(dv, i * 8);
        if (val === TIMESTAMP_NULL_I64) {
          missingCount += 1;
          continue;
        }
        if (lo !== null && val < lo) continue;
        if (hi !== null && (effIncTo ? val > hi : val >= hi)) continue;
        setBit(allowBitset, startDoc + i);
        matchCount += 1;
      }
    }
  }
  return { field: fname, kind: fmeta.kind, allowBitset, matchCount, missingCount };
}

/**
 * Computes chronological `year`/`month`/`day` bucket counts over `FSDT0001`,
 * matching `metadata_store.py:date_histogram`.
 */
export async function computeDateHistogram(
  idx,
  field,
  interval,
  eligibleBitset,
  transport,
  { chunkDocs = DEFAULT_DATE_CHUNK_DOCS } = {},
) {
  if (interval !== "year" && interval !== "month" && interval !== "day") {
    throw new PlaneInputError(`interval must be 'year', 'month', or 'day', got '${String(interval)}'`);
  }
  const fname = field ?? idx.defaultField;
  if (!fname || !Object.prototype.hasOwnProperty.call(idx.fields, fname)) {
    throw new PlaneInputError(`Unknown date field '${String(fname)}'`);
  }
  const fmeta = idx.fields[fname];
  const dayCounts = new Map();
  let missingCount = 0;

  if (idx.numDocs > 0) {
    const maxDocsPerChunk = Math.max(
      1,
      Math.min(chunkDocs, Math.floor((transport.maxRangeBytes ?? 16 * 1024 * 1024) / fmeta.width)),
    );
    for (let startDoc = 0; startDoc < idx.numDocs; startDoc += maxDocsPerChunk) {
      const endDoc = Math.min(idx.numDocs, startDoc + maxDocsPerChunk);
      if (eligibleBitset) {
        let anyElig = false;
        for (let d = startDoc; d < endDoc; d++) {
          if (isBitSet(eligibleBitset, d)) {
            anyElig = true;
            break;
          }
        }
        if (!anyElig) continue;
      }
      if (transport.remainingSubrequests() < 1) {
        throw new PlaneBudgetError(`FSDT0001 date histogram scan exceeded subrequest budget`);
      }
      const startByte = fmeta.colSec.offset + startDoc * fmeta.width;
      const endByte = fmeta.colSec.offset + endDoc * fmeta.width;
      const buf = await transport.getRangeBytes(
        idx.assetRef.key,
        startByte,
        endByte,
        idx.assetRef.assetMeta,
      );
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      if (fmeta.kind === "date") {
        for (let i = 0; i < endDoc - startDoc; i++) {
          const docId = startDoc + i;
          if (eligibleBitset && !isBitSet(eligibleBitset, docId)) continue;
          const val = dv.getInt32(i * 4, true);
          if (val === DATE_NULL_I32) {
            missingCount += 1;
            continue;
          }
          const bd = BigInt(val);
          if (bd < MIN_ORDINAL_DAYS || bd > MAX_ORDINAL_DAYS) {
            missingCount += 1;
            continue;
          }
          dayCounts.set(val, (dayCounts.get(val) ?? 0) + 1);
        }
      } else {
        for (let i = 0; i < endDoc - startDoc; i++) {
          const docId = startDoc + i;
          if (eligibleBitset && !isBitSet(eligibleBitset, docId)) continue;
          const val = readI64BigInt(dv, i * 8);
          if (val === TIMESTAMP_NULL_I64) {
            missingCount += 1;
            continue;
          }
          const dayBig = floorDivBigInt(val, MICROS_PER_DAY);
          if (dayBig < MIN_ORDINAL_DAYS || dayBig > MAX_ORDINAL_DAYS) {
            missingCount += 1;
            continue;
          }
          const dayNum = Number(dayBig);
          dayCounts.set(dayNum, (dayCounts.get(dayNum) ?? 0) + 1);
        }
      }
    }
  }

  const bucketCounts = new Map();
  for (const [dayNum, cnt] of dayCounts.entries()) {
    const key = daysToIsoDate(dayNum, interval);
    bucketCounts.set(key, (bucketCounts.get(key) ?? 0) + cnt);
  }
  const buckets = [...bucketCounts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, count]) => ({ key, count }));

  return { field: fname, interval, buckets, missingCount };
}

// ---------------------------------------------------------------------------
// 4. Shared strict request parsers & lazy bundle loaders
// ---------------------------------------------------------------------------

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function validateRawDateBoundSyntax(value, label) {
  if (typeof value === "boolean") {
    throw new PlaneInputError(`${label} cannot be boolean`);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new PlaneInputError(`${label} must be a safe integer or ISO date/timestamp string`);
    }
    return;
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) throw new PlaneInputError(`${label} cannot be empty`);
    // Validate syntax strictly before 501 missing-plane checks.
    try {
      if (ISO_DATE_RE.test(s)) {
        parseDateBound(s, "date");
      } else {
        parseDateBound(s, "timestamp");
      }
    } catch (err) {
      throw new PlaneInputError(err instanceof Error ? err.message : `Invalid ${label}`);
    }
    return;
  }
  throw new PlaneInputError(`${label} must be an ISO date/timestamp string or safe integer`);
}

export function parseDateRangeParam(body) {
  const hasDr = hasOwn(body, "dateRange") && body.dateRange !== undefined;
  const hasFrom = hasOwn(body, "dateFrom") && body.dateFrom !== undefined;
  const hasTo = hasOwn(body, "dateTo") && body.dateTo !== undefined;
  const hasFromSnake = hasOwn(body, "date_from") && body.date_from !== undefined;
  const hasToSnake = hasOwn(body, "date_to") && body.date_to !== undefined;
  const hasFieldCamel = hasOwn(body, "dateField") && body.dateField !== undefined;
  const hasFieldSnake = hasOwn(body, "date_field") && body.date_field !== undefined;
  if (!hasDr && !hasFrom && !hasTo && !hasFromSnake && !hasToSnake && !hasFieldCamel && !hasFieldSnake) {
    return null;
  }
  if (hasDr && body.dateRange === null) throw new PlaneInputError("dateRange cannot be null");
  if (hasFrom && body.dateFrom === null) throw new PlaneInputError("dateFrom cannot be null");
  if (hasTo && body.dateTo === null) throw new PlaneInputError("dateTo cannot be null");
  if (hasFromSnake && body.date_from === null) throw new PlaneInputError("date_from cannot be null");
  if (hasToSnake && body.date_to === null) throw new PlaneInputError("date_to cannot be null");
  if (hasFieldCamel && body.dateField === null) throw new PlaneInputError("dateField cannot be null");
  if (hasFieldSnake && body.date_field === null) throw new PlaneInputError("date_field cannot be null");
  if (hasFieldCamel && hasFieldSnake) {
    throw new PlaneInputError("Specify either dateField or date_field, not both");
  }
  if (hasDr && (hasFrom || hasTo || hasFromSnake || hasToSnake || hasFieldCamel || hasFieldSnake)) {
    throw new PlaneInputError("Specify either dateRange or dateFrom/dateTo/dateField, not both");
  }
  if (hasFrom && hasFromSnake) throw new PlaneInputError("Specify either dateFrom or date_from, not both");
  if (hasTo && hasToSnake) throw new PlaneInputError("Specify either dateTo or date_to, not both");

  let field = null;
  let from = null;
  let to = null;
  let inclusiveTo = null;
  if (hasDr) {
    if (!isPlainObject(body.dateRange)) {
      throw new PlaneInputError("dateRange must be a JSON object");
    }
    for (const k of Object.keys(body.dateRange)) {
      if (k !== "field" && k !== "from" && k !== "to" && k !== "inclusiveTo") {
        throw new PlaneInputError(`Unsupported dateRange key '${k}'`);
      }
    }
    if (hasOwn(body.dateRange, "field") && body.dateRange.field !== undefined) {
      if (body.dateRange.field === null || typeof body.dateRange.field !== "string" || !body.dateRange.field) {
        throw new PlaneInputError("dateRange.field must be a non-empty string");
      }
      field = body.dateRange.field;
    }
    if (hasOwn(body.dateRange, "from") && body.dateRange.from !== undefined) {
      if (body.dateRange.from === null) throw new PlaneInputError("dateRange.from cannot be null");
      validateRawDateBoundSyntax(body.dateRange.from, "dateRange.from");
      from = body.dateRange.from;
    }
    if (hasOwn(body.dateRange, "to") && body.dateRange.to !== undefined) {
      if (body.dateRange.to === null) throw new PlaneInputError("dateRange.to cannot be null");
      validateRawDateBoundSyntax(body.dateRange.to, "dateRange.to");
      to = body.dateRange.to;
    }
    if (hasOwn(body.dateRange, "inclusiveTo") && body.dateRange.inclusiveTo !== undefined) {
      if (typeof body.dateRange.inclusiveTo !== "boolean") {
        throw new PlaneInputError("dateRange.inclusiveTo must be a boolean");
      }
      inclusiveTo = body.dateRange.inclusiveTo;
    }
  } else {
    if (hasFrom) {
      validateRawDateBoundSyntax(body.dateFrom, "dateFrom");
      from = body.dateFrom;
    } else if (hasFromSnake) {
      validateRawDateBoundSyntax(body.date_from, "date_from");
      from = body.date_from;
    }
    if (hasTo) {
      validateRawDateBoundSyntax(body.dateTo, "dateTo");
      to = body.dateTo;
    } else if (hasToSnake) {
      validateRawDateBoundSyntax(body.date_to, "date_to");
      to = body.date_to;
    }
    const rawField = hasFieldCamel ? body.dateField : hasFieldSnake ? body.date_field : null;
    if (rawField !== null) {
      if (typeof rawField !== "string" || !rawField) {
        throw new PlaneInputError("dateField must be a non-empty string");
      }
      field = rawField;
    }
  }
  if (from === null && to === null) {
    throw new PlaneInputError("dateRange requires at least one of from or to");
  }
  return { field, from, to, inclusiveTo };
}

export function parseDateIntervalsParam(body) {
  const hasCamel = hasOwn(body, "dateIntervals") && body.dateIntervals !== undefined;
  const hasSnake = hasOwn(body, "date_intervals") && body.date_intervals !== undefined;
  if (!hasCamel && !hasSnake) return null;
  if (hasCamel && hasSnake) {
    throw new PlaneInputError("Specify either dateIntervals or date_intervals, not both");
  }
  const raw = hasCamel ? body.dateIntervals : body.date_intervals;
  if (raw === null) {
    throw new PlaneInputError("dateIntervals cannot be null");
  }
  if (!isPlainObject(raw)) {
    throw new PlaneInputError("dateIntervals must be a JSON object mapping field names to 'year'|'month'|'day'");
  }
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > MAX_DATE_INTERVAL_FIELDS) {
    throw new PlaneInputError(`dateIntervals must contain 1..=${MAX_DATE_INTERVAL_FIELDS} fields`);
  }
  const out = Object.create(null);
  for (const [k, v] of entries) {
    if (!k || FORBIDDEN_KEYS.has(k) || k.includes("\0")) {
      throw new PlaneInputError(`Invalid dateIntervals field '${k}'`);
    }
    if (v !== "year" && v !== "month" && v !== "day") {
      throw new PlaneInputError(`dateIntervals['${k}'] must be 'year', 'month', or 'day'`);
    }
    out[k] = v;
  }
  return out;
}

export function parseExternalIdsFilterParam(body) {
  const hasCamel = hasOwn(body, "externalIds") && body.externalIds !== undefined;
  const hasSnake = hasOwn(body, "external_ids") && body.external_ids !== undefined;
  if (!hasCamel && !hasSnake) return null;
  if (hasCamel && hasSnake) {
    throw new PlaneInputError("Specify either externalIds or external_ids, not both");
  }
  const raw = hasCamel ? body.externalIds : body.external_ids;
  if (raw === null) {
    throw new PlaneInputError("externalIds cannot be null");
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) {
    throw new PlaneInputError("externalIds must be a non-empty array of <= 256 strings");
  }
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0") || item.length > 4096) {
      throw new PlaneInputError("externalIds entries must be valid strings <= 4096 chars");
    }
    out.push(item);
  }
  return out;
}

export function invertAllowToDenyBits(allowBits, numDocs) {
  const nBytes = Math.ceil(numDocs / 8);
  const deny = new Uint8Array(nBytes);
  for (let i = 0; i < nBytes; i++) {
    deny[i] = ~(allowBits[i] ?? 0) & 0xff;
  }
  const rem = numDocs & 7;
  if (rem !== 0 && nBytes > 0) {
    deny[nBytes - 1] &= (1 << rem) - 1;
  }
  return deny;
}

export async function ensurePageOffsetsLoaded(bundle, transport) {
  if (!bundle?.pageOffsetsAsset) return null;
  if (bundle.pageOffsetsIndex) return bundle.pageOffsetsIndex;
  const idx = await openPageOffsetsIndex(bundle.pageOffsetsAsset, transport, bundle.numDocs);
  bundle.pageOffsetsIndex = idx;
  return idx;
}

export async function ensureExternalIdsLoaded(bundle, transport) {
  if (!bundle?.externalIdsAsset) return null;
  if (bundle.externalIdsIndex) return bundle.externalIdsIndex;
  const idx = await openExternalIdsIndex(bundle.externalIdsAsset, transport, bundle.numDocs);
  bundle.externalIdsIndex = idx;
  return idx;
}

export async function ensureDatePlaneLoaded(bundle, transport) {
  if (!bundle?.datePlaneAsset) return null;
  if (bundle.datePlaneIndex) return bundle.datePlaneIndex;
  const idx = await openDatePlaneIndex(bundle.datePlaneAsset, transport, bundle.numDocs);
  bundle.datePlaneIndex = idx;
  return idx;
}
