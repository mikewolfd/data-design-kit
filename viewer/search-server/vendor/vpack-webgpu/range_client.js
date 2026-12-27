/**
 * `fs-j9sa` + `fs-wjvp` Part A 2-RTT Range Client & Zero-WASM `FSTX0001 v1/v2` Text Hydrator.
 *
 * Guarantees:
 *   - `<= 2` cold startup RTT rounds (RTT 0 manifest + RTT 1 parallel startup metas), `0` HEAD calls.
 *   - Strict single-Range `bytes=start-end` GETs (`<= 16` concurrency pool, `< 16 KiB` gap coalescing).
 *   - NEVER sends `multipart/byteranges` multi-range headers.
 *   - `If-Range: <etag>` + strict ETag, `Content-Range`, and exact byte-length verification.
 *   - Manual `AbortController` `3000 + 1000 ms/MiB` timeout armed across the ENTIRE body read
 *     (Safari 16.4+ safe, no `AbortSignal.timeout`).
 *   - Zero-WASM RFC-1951 stored-block `zdict_32k` `DecompressionStream("deflate-raw")` with
 *     concurrent `writePromise` + `reader.read()` WebKit deadlock guard, writer abort on reader
 *     error, and 64 MiB deflate-bomb cap.
 */

import {
  INLINE_CRC32_HEADER_BYTES,
  PGM_FRAME_HDR_SIZE,
  PGM_FRAME_REDIRECT_FLAG,
  VALID_CANONICAL_ORDERS,
  VALID_SPARSE_MODES,
  crc32c,
  ieeeCrc32,
  readU64Number,
  scanPgmFrameWindow,
  siphash24_32,
  toUint8Array,
} from "./container.js";
import {
  computeSha256Hex,
  isStrongEtag,
  makeCacheKey,
  mismatchedContentTag,
  wholeFileEtagMatches,
} from "./opfs_cache.js";

const EMPTY_U8 = new Uint8Array(0);
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const SHA256_TAG_RE = /^(?:"sha256:([0-9a-f]{64})"|sha256:([0-9a-f]{64}))$/i;
const CANONICAL_SHA256_ETAG_RE = /^"sha256:[0-9a-f]{64}"$/;

export function normalizeContentTag(asset) {
  if (!asset || typeof asset !== "object") return null;
  let shaFromField = null;
  if (
    Object.prototype.hasOwnProperty.call(asset, "sha256") &&
    asset.sha256 !== undefined &&
    asset.sha256 !== null
  ) {
    if (typeof asset.sha256 !== "string") {
      throw new TypeError(
        `Expected string sha256 digest for '${asset.fileId || asset.url || "asset"}'`,
      );
    }
    const trimmed = asset.sha256.trim();
    const m = SHA256_TAG_RE.exec(trimmed);
    if (!m) {
      throw new Error(
        `Malformed sha256 digest for '${asset.fileId || asset.url || "asset"}': '${trimmed}'`,
      );
    }
    shaFromField = `"sha256:${(m[1] || m[2]).toLowerCase()}"`;
  }
  let shaFromEtag = null;
  if (typeof asset.etag === "string") {
    const mEtag = SHA256_TAG_RE.exec(asset.etag.trim());
    if (mEtag) {
      shaFromEtag = `"sha256:${(mEtag[1] || mEtag[2]).toLowerCase()}"`;
    }
  }
  if (shaFromField !== null && shaFromEtag !== null && shaFromField !== shaFromEtag) {
    throw new Error(
      `Manifest sha256 disagrees with etag for '${asset.fileId || asset.url || "asset"}'`,
    );
  }
  return shaFromField ?? shaFromEtag ?? (asset.etag || null);
}

export function normalizeHttpEtag(asset) {
  if (!asset || typeof asset !== "object") return null;
  if (asset.httpEtag !== undefined && asset.httpEtag !== null) {
    const trimmed = typeof asset.httpEtag === "string" ? asset.httpEtag.trim() : "";
    if (!isStrongEtag(trimmed)) {
      throw new Error(
        `Invalid strong httpEtag for '${asset.fileId || asset.url || "asset"}'`,
      );
    }
    return trimmed;
  }
  return null;
}

function requireSha256ContentTagIfNeeded(asset, isImmutable, explicitHttpEtag) {
  const contentTag = normalizeContentTag(asset);
  if (isImmutable || explicitHttpEtag !== null) {
    if (!contentTag || !CANONICAL_SHA256_ETAG_RE.test(contentTag)) {
      throw new Error(
        `Asset '${asset?.fileId || asset?.url || "asset"}' requires a valid SHA-256 digest when immutableUrls or httpEtag is set`,
      );
    }
  }
  return contentTag;
}
const REQUIRED_DENSE_MANIFEST_ASSETS = Object.freeze(["ivfMeta", "ivfClusters"]);
const REQUIRED_COMMON_MANIFEST_ASSETS = Object.freeze([
  "sparseMeta",
  "sparsePostings",
  "textMeta",
  "textFrames",
]);
const REQUIRED_MANIFEST_ASSETS = Object.freeze([
  ...REQUIRED_DENSE_MANIFEST_ASSETS,
  ...REQUIRED_COMMON_MANIFEST_ASSETS,
]);
const REQUIRED_STARTUP_META_KEYS = new Set(["ivfMeta", "sparseMeta", "textMeta"]);
const REQUIRED_COMMON_STARTUP_META_KEYS = new Set(["sparseMeta", "textMeta"]);
const ALWAYS_STARTUP_OPTIONAL_KEYS = new Set(["tombstones"]);
const WAVE3A_OPTIONAL_ASSET_KEYS = Object.freeze([
  "tombstones",
  "externalIds",
  "sparseBuckets",
  "textOffsets",
]);

const LEXICAL_ONLY_FORBIDDEN_META_KEYS = Object.freeze([
  "vectorSpace",
  "encoderModel",
  "vectorSpaceId",
  "metric",
]);
const LEXICAL_ONLY_FORBIDDEN_ASSET_KEYS = Object.freeze([
  "ivfMeta",
  "ivfClusters",
  "splitStage1",
  "splitSidecarMeta",
  "splitSidecar",
  "tier1Encoder",
  "tier0Starse",
  "filterFp16",
]);

export function manifestHasDense(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("range_manifest must be a JSON object");
  }
  const hd = manifest.hasDense;
  if (hd === undefined) return true;
  if (typeof hd !== "boolean") {
    throw new Error(`Invalid range_manifest hasDense='${String(hd)}'`);
  }
  return hd;
}

export function requiredManifestAssets(manifest) {
  return manifestHasDense(manifest)
    ? REQUIRED_MANIFEST_ASSETS
    : REQUIRED_COMMON_MANIFEST_ASSETS;
}

export function requiredStartupMetaKeys(manifest) {
  return manifestHasDense(manifest)
    ? REQUIRED_STARTUP_META_KEYS
    : REQUIRED_COMMON_STARTUP_META_KEYS;
}

/**
 * Validates Wave 3A manifest invariants (`hasDense`, `canonicalOrder`, `sparseMode`,
 * `sparseBuckets`, optional `tombstones`/`externalIds`/`textOffsets` shapes) fail-closed.
 */
export function validateRangeManifestWave3A(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("range_manifest must be a JSON object");
  }
  const hasDense = manifestHasDense(manifest);
  if (manifest.canonicalOrder !== undefined && manifest.canonicalOrder !== null) {
    if (
      typeof manifest.canonicalOrder !== "string" ||
      !VALID_CANONICAL_ORDERS.has(manifest.canonicalOrder)
    ) {
      throw new Error(
        `Unsupported range_manifest canonicalOrder='${String(manifest.canonicalOrder)}'`,
      );
    }
  }
  if (manifest.sparseMode !== undefined && manifest.sparseMode !== null) {
    if (typeof manifest.sparseMode !== "string" || !VALID_SPARSE_MODES.has(manifest.sparseMode)) {
      throw new Error(`Unsupported range_manifest sparseMode='${String(manifest.sparseMode)}'`);
    }
  }
  const assets = manifest.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) {
    throw new Error("range_manifest missing assets object");
  }
  const hasIvfMeta = assets.ivfMeta !== undefined && assets.ivfMeta !== null;
  const hasIvfClusters = assets.ivfClusters !== undefined && assets.ivfClusters !== null;
  if (!hasDense) {
    const forbidden = [];
    for (const key of LEXICAL_ONLY_FORBIDDEN_ASSET_KEYS) {
      if (assets[key] !== undefined && assets[key] !== null) {
        forbidden.push(`assets.${key}`);
      }
    }
    for (const key of LEXICAL_ONLY_FORBIDDEN_META_KEYS) {
      if (manifest[key] !== undefined && manifest[key] !== null) {
        forbidden.push(key);
      }
    }
    if (
      manifest.canonicalDim !== undefined &&
      manifest.canonicalDim !== null &&
      manifest.canonicalDim !== 0
    ) {
      forbidden.push("canonicalDim");
    }
    if (forbidden.length > 0) {
      throw new Error(
        `range_manifest hasDense=false forbids dense fields: ${forbidden.join(", ")}`,
      );
    }
  }
  if (hasIvfMeta !== hasIvfClusters) {
    throw new Error(
      "range_manifest must provide both 'ivfMeta' and 'ivfClusters' or neither",
    );
  }
  for (const optKey of WAVE3A_OPTIONAL_ASSET_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(assets, optKey) || assets[optKey] === undefined) {
      continue;
    }
    const a = assets[optKey];
    if (
      !a ||
      typeof a !== "object" ||
      Array.isArray(a) ||
      typeof a.url !== "string" ||
      a.url.length === 0 ||
      !Number.isSafeInteger(a.nbytes) ||
      a.nbytes < 0
    ) {
      throw new Error(`range_manifest invalid optional asset '${optKey}'`);
    }
  }
  const isHashInline =
    manifest.sparseMode === "hash_inline" || manifest.sparseLeg === "fshi0001";
  if (isHashInline && !assets.sparseBuckets) {
    throw new Error("range_manifest missing required asset 'sparseBuckets' for FSHI0001");
  }
}

export const DEFAULT_MAX_INFLATE_BYTES = 64 * 1024 * 1024; // 64 MiB deflate-bomb cap
export const DEFAULT_MAX_RANGE_BYTES = 16 * 1024 * 1024; // 16 MiB single-Range GET cap
export const DEFAULT_MAX_BRIDGE_BYTES = 2 * 1024 * 1024; // 2 MiB gap-bridging cap
export const DEFAULT_WAVE_RTT_BYTES = 187500; // round(30 ms * 50 Mbps / 8)

export const DEFAULT_RANGE_POLICY = Object.freeze({
  wholeGetThresholdBytes: 4194304, // 4 MiB
  rangeGapMergeBytes: 16384, // 16 KiB
  maxParallelRanges: 16,
  waveRttBytes: DEFAULT_WAVE_RTT_BYTES,
  perRequestBytes: null,
  maxSpanBytes: null,
  maxBridgeBytes: null,
  maxRangeBytes: null,
  immutableUrls: false,
  timeoutBaseMs: 3000,
  timeoutMsPerMiB: 1000,
  shortTailBlockGuard: true,
});

export class EtagMismatchError extends Error {
  constructor(fileId, expectedEtag, actualEtag, status = 200) {
    super(
      `ETag rotation detected for '${fileId}' (expected ${expectedEtag}, got ${actualEtag ?? "none"}, HTTP ${status})`,
    );
    this.name = "EtagMismatchError";
    this.code = "ETAG_MISMATCH";
    this.fileId = fileId;
    this.expectedEtag = expectedEtag;
    this.actualEtag = actualEtag;
    this.status = status;
  }
}

export class ShortRangeError extends Error {
  constructor(fileId, expectedBytes, actualBytes, detail = "") {
    super(
      `Short or out-of-bounds Range payload for '${fileId}' (expected ${expectedBytes} B, got ${actualBytes} B${detail ? `: ${detail}` : ""})`,
    );
    this.name = "ShortRangeError";
    this.code = "SHORT_RANGE_ERROR";
    this.fileId = fileId;
    this.expectedBytes = expectedBytes;
    this.actualBytes = actualBytes;
  }
}

const _F64_BUF = new ArrayBuffer(8);
const _F64_VIEW = new DataView(_F64_BUF);

function _validateNonNegFinite(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-bool finite number >= 0, got ${String(value)}`);
  }
  return value;
}

function _validateSafeIntMin(value, minVal, name) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minVal) {
    throw new RangeError(`${name} must be a safe integer >= ${minVal}, got ${String(value)}`);
  }
  return value;
}

function _validateMaxRangeBytes(value, name) {
  if (value === Infinity) return Infinity;
  return _validateSafeIntMin(value, 1, name);
}

function _validateMaxBridgeBytes(value, name) {
  if (value === Infinity) return Infinity;
  return _validateSafeIntMin(value, 0, name);
}

/**
 * Exact IEEE-754 binary64 -> dyadic rational `num / 2^shift` (`BigInt`), matching Python's
 * `Fraction(float(value))` with zero decimal or float rounding drift.
 */
function _numberToBinaryRational(value) {
  if (value === 0) return { num: 0n, shift: 0 };
  _F64_VIEW.setFloat64(0, value, false);
  const hi = _F64_VIEW.getUint32(0, false);
  const lo = _F64_VIEW.getUint32(4, false);
  const expBits = (hi >>> 20) & 0x7ff;
  const mantHi = hi & 0xfffff;
  let mant = (BigInt(mantHi) << 32n) | BigInt(lo);
  let exp2;
  if (expBits === 0) {
    exp2 = -1074;
  } else {
    mant |= 1n << 52n;
    exp2 = expBits - 1075;
  }
  while ((mant & 1n) === 0n) {
    mant >>= 1n;
    exp2 += 1;
  }
  if (exp2 >= 0) {
    return { num: mant << BigInt(exp2), shift: 0 };
  }
  return { num: mant, shift: -exp2 };
}

function _heapLess(a, b) {
  if (a.g !== b.g) return a.g < b.g;
  if (a.left !== b.left) return a.left < b.left;
  if (a.right !== b.right) return a.right < b.right;
  if (a.vl !== b.vl) return a.vl < b.vl;
  return a.vr < b.vr;
}

function _heapPush(heap, item) {
  heap.push(item);
  let idx = heap.length - 1;
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    if (!_heapLess(heap[idx], heap[parent])) break;
    const tmp = heap[idx];
    heap[idx] = heap[parent];
    heap[parent] = tmp;
    idx = parent;
  }
}

function _heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let idx = 0;
    const n = heap.length;
    while (true) {
      let best = idx;
      const l = (idx << 1) + 1;
      const r = l + 1;
      if (l < n && _heapLess(heap[l], heap[best])) best = l;
      if (r < n && _heapLess(heap[r], heap[best])) best = r;
      if (best === idx) break;
      const tmp = heap[idx];
      heap[idx] = heap[best];
      heap[best] = tmp;
      idx = best;
    }
  }
  return top;
}

/**
 * Exact O(m log m) greedy smallest-eligible-gap coalescing under `maxSpanBytes` & `maxBridgeBytes`,
 * matching Python `fast_search.range_bundle._coalesce_cost_greedy_with_max_span`.
 */
function _coalesceCostGreedyWithMaxSpan(
  merged,
  capBig,
  spanLimBig,
  explicitBridgeLimBig,
  rWave,
  rReq,
  oneScaled,
  rWaveScaled,
  rReqScaled,
) {
  const m = merged.length;
  if (m <= 1 || (rWave.num === 0n && rReq.num === 0n)) {
    return merged.map(([a, b]) => [a, b]);
  }

  const starts = merged.map(([a]) => BigInt(a));
  const ends = merged.map(([, b]) => BigInt(b));
  const origRight = Array.from({ length: m }, (_, i) => i);
  const prevIdx = Array.from({ length: m }, (_, i) => i - 1);
  const nextIdx = Array.from({ length: m }, (_, i) => (i + 1 < m ? i + 1 : -1));
  const alive = new Array(m).fill(true);
  const ver = new Array(m).fill(0);
  const heap = [];

  const maybePush = left => {
    const right = nextIdx[left];
    if (right < 0 || !alive[left] || !alive[right]) return;
    const g = starts[right] - ends[left];
    if (explicitBridgeLimBig !== null && g > explicitBridgeLimBig) return;
    if (ends[right] - starts[left] > spanLimBig) return;
    _heapPush(heap, { g, left, right, vl: ver[left], vr: ver[right] });
  };

  for (let i = 0; i < m - 1; i++) {
    maybePush(i);
  }

  const mBig = BigInt(m);
  const wCur = (mBig + capBig - 1n) / capBig;
  let cumGap = 0n;
  let step = 0;
  let bestDelta = 0n;
  let bestT = 0;
  const boundaries = [];

  while (heap.length > 0) {
    const { g, left, right, vl, vr } = _heapPop(heap);
    if (!alive[left] || !alive[right]) continue;
    if (ver[left] !== vl || ver[right] !== vr || nextIdx[left] !== right) continue;
    if (ends[right] - starts[left] > spanLimBig) continue;

    boundaries.push(origRight[left]);
    ends[left] = ends[right];
    origRight[left] = origRight[right];
    alive[right] = false;
    const nxt = nextIdx[right];
    nextIdx[left] = nxt;
    if (nxt >= 0) prevIdx[nxt] = left;
    ver[left] += 1;

    step += 1;
    cumGap += g;
    const w = (mBig - BigInt(step) + capBig - 1n) / capBig;
    const delta = cumGap * oneScaled + (w - wCur) * rWaveScaled - BigInt(step) * rReqScaled;
    if (delta < bestDelta) {
      bestDelta = delta;
      bestT = step;
    }

    const prv = prevIdx[left];
    if (prv >= 0) maybePush(prv);
    maybePush(left);
  }

  if (bestT === 0) {
    return merged.map(([a, b]) => [a, b]);
  }
  const mergeAfter = new Set(boundaries.slice(0, bestT));
  const out = [];
  let [curA, curB] = merged[0];
  for (let i = 0; i < m - 1; i++) {
    if (mergeAfter.has(i)) {
      if (merged[i + 1][1] > curB) curB = merged[i + 1][1];
    } else {
      out.push([curA, curB]);
      [curA, curB] = merged[i + 1];
    }
  }
  out.push([curA, curB]);
  return out;
}

/**
 * Coalesces sorted half-open byte spans `[start, end)` into single-Range GETs, matching Python
 * `fast_search.range_bundle.coalesce_byte_ranges` exactly (using `BigInt` dyadic rationals for
 * zero float drift). NEVER produces `multipart/byteranges` spans.
 *
 * Backward-compatible with 2- and 3-arg calls; optional 4th `options` accepts:
 *   `{ waveRttBytes, perRequestBytes, maxSpanBytes, maxBridgeBytes }`.
 */
export function coalesceByteRanges(spans, gapMergeBytes = 16384, maxRanges = 16, options = null) {
  const gap = _validateSafeIntMin(gapMergeBytes, 0, "gapMergeBytes");
  const cap = _validateSafeIntMin(maxRanges, 1, "maxRanges");
  let rawWave = null;
  let rawReq = null;
  let rawSpan = null;
  let rawBridge = null;
  if (options !== null && options !== undefined) {
    if (typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("coalesceByteRanges options must be an object or null");
    }
    if (options.waveRttBytes !== undefined && options.waveRttBytes !== null) {
      rawWave = _validateNonNegFinite(options.waveRttBytes, "waveRttBytes");
    }
    if (options.perRequestBytes !== undefined && options.perRequestBytes !== null) {
      rawReq = _validateNonNegFinite(options.perRequestBytes, "perRequestBytes");
    }
    if (options.maxSpanBytes !== undefined && options.maxSpanBytes !== null) {
      rawSpan =
        options.maxSpanBytes === Infinity
          ? null
          : _validateSafeIntMin(options.maxSpanBytes, 1, "maxSpanBytes");
    }
    if (options.maxBridgeBytes !== undefined && options.maxBridgeBytes !== null) {
      rawBridge =
        options.maxBridgeBytes === Infinity
          ? null
          : _validateSafeIntMin(options.maxBridgeBytes, 0, "maxBridgeBytes");
    }
  }

  const clean = spans
    .filter(([a, b]) => b > a)
    .map(([a, b]) => [a, b])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  if (!clean.length) return [];

  const gapBig = BigInt(gap);
  const capBig = BigInt(cap);
  const spanLimBig = rawSpan === null ? null : BigInt(rawSpan);
  const explicitBridgeLimBig = rawBridge === null ? null : BigInt(rawBridge);

  let merged;
  if (spanLimBig === null) {
    merged = [[clean[0][0], clean[0][1]]];
    for (let i = 1; i < clean.length; i++) {
      const [a, b] = clean[i];
      const last = merged[merged.length - 1];
      if (BigInt(a) - BigInt(last[1]) < gapBig) {
        if (b > last[1]) last[1] = b;
      } else {
        merged.push([a, b]);
      }
    }
  } else {
    // Pass 1: union strictly overlapping spans into indivisible 0-overfetch components first.
    const components = [[clean[0][0], clean[0][1]]];
    for (let i = 1; i < clean.length; i++) {
      const [a, b] = clean[i];
      const last = components[components.length - 1];
      if (b <= last[1]) continue;
      if (a < last[1]) {
        last[1] = b;
      } else {
        components.push([a, b]);
      }
    }
    // Pass 2: apply gapMergeBytes only while combined span stays <= maxSpanBytes.
    merged = [components[0]];
    for (let i = 1; i < components.length; i++) {
      const [a, b] = components[i];
      const last = merged[merged.length - 1];
      if (BigInt(a) - BigInt(last[1]) < gapBig && BigInt(b) - BigInt(last[0]) <= spanLimBig) {
        last[1] = b;
      } else {
        merged.push([a, b]);
      }
    }
  }

  if (rawWave !== null || rawReq !== null) {
    const rWave = rawWave === null ? { num: 0n, shift: 0 } : _numberToBinaryRational(rawWave);
    const rReq = rawReq === null ? { num: 0n, shift: 0 } : _numberToBinaryRational(rawReq);
    const commonShift = Math.max(rWave.shift, rReq.shift);
    const oneScaled = 1n << BigInt(commonShift);
    const rWaveScaled = rWave.num << BigInt(commonShift - rWave.shift);
    const rReqScaled = rReq.num << BigInt(commonShift - rReq.shift);

    if (spanLimBig !== null) {
      return _coalesceCostGreedyWithMaxSpan(
        merged,
        capBig,
        spanLimBig,
        explicitBridgeLimBig,
        rWave,
        rReq,
        oneScaled,
        rWaveScaled,
        rReqScaled,
      );
    }

    const m = merged.length;
    if (m <= 1 || (rWave.num === 0n && rReq.num === 0n)) {
      return merged.map(([a, b]) => [a, b]);
    }
    if (rawReq === null && m <= cap) {
      return merged.map(([a, b]) => [a, b]);
    }

    const gaps = [];
    for (let i = 0; i < m - 1; i++) {
      gaps.push({ g: BigInt(merged[i + 1][0]) - BigInt(merged[i][1]), idx: i });
    }
    gaps.sort((a, b) => (a.g < b.g ? -1 : a.g > b.g ? 1 : a.idx - b.idx));

    const prefixBytes = [0n];
    let eligCount = 0;
    for (const { g } of gaps) {
      if (explicitBridgeLimBig === null || g <= explicitBridgeLimBig) {
        eligCount += 1;
        prefixBytes.push(prefixBytes[prefixBytes.length - 1] + g);
      } else {
        break;
      }
    }

    const mBig = BigInt(m);
    const wCur = (mBig + capBig - 1n) / capBig;
    let bestDelta = 0n;
    let bestT = 0;
    if (rawReq === null) {
      for (let targetW = 1n; targetW < wCur; targetW += 1n) {
        const tBig = mBig - targetW * capBig;
        const t = tBig > 0n ? Number(tBig) : 0;
        if (t > eligCount) continue;
        const delta = prefixBytes[t] * oneScaled + (targetW - wCur) * rWaveScaled;
        if (delta < bestDelta) {
          bestDelta = delta;
          bestT = t;
        }
      }
    } else {
      for (let t = 1; t <= eligCount; t++) {
        const w = (mBig - BigInt(t) + capBig - 1n) / capBig;
        const delta = prefixBytes[t] * oneScaled + (w - wCur) * rWaveScaled - BigInt(t) * rReqScaled;
        if (delta < bestDelta) {
          bestDelta = delta;
          bestT = t;
        }
      }
    }

    if (bestT === 0) {
      return merged.map(([a, b]) => [a, b]);
    }
    const mergeAfter = new Set(gaps.slice(0, bestT).map(item => item.idx));
    const out = [];
    let [curA, curB] = merged[0];
    for (let i = 0; i < m - 1; i++) {
      if (mergeAfter.has(i)) {
        if (merged[i + 1][1] > curB) curB = merged[i + 1][1];
      } else {
        out.push([curA, curB]);
        [curA, curB] = merged[i + 1];
      }
    }
    out.push([curA, curB]);
    return out;
  }

  // Legacy mode: optionally bridge only small gaps (<= bridgeLim) toward maxRanges.
  const bridgeLimBig = explicitBridgeLimBig === null ? gapBig : explicitBridgeLimBig;
  while (merged.length > cap) {
    let bestIdx = -1;
    let bestGap = bridgeLimBig + 1n;
    for (let i = 0; i < merged.length - 1; i++) {
      const g = BigInt(merged[i + 1][0]) - BigInt(merged[i][1]);
      if (
        g <= bridgeLimBig &&
        g < bestGap &&
        (spanLimBig === null || BigInt(merged[i + 1][1]) - BigInt(merged[i][0]) <= spanLimBig)
      ) {
        bestGap = g;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    if (merged[bestIdx + 1][1] > merged[bestIdx][1]) {
      merged[bestIdx][1] = merged[bestIdx + 1][1];
    }
    merged.splice(bestIdx + 1, 1);
  }
  return merged;
}

/**
 * Safari 16.4+ safe timeout fetch that keeps the `AbortController` timer armed across
 * BOTH the response headers AND `await onResponse(resp)` body read, clearing only in `finally`.
 */
export async function withFetchTimeout(
  url,
  options = {},
  timeoutMs = 5000,
  externalSignal = null,
  onResponse = null,
) {
  const ctrl = new AbortController();
  let timedOut = false;
  let onExternalAbort = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => ctrl.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new Error(`Fetch timeout after ${timeoutMs} ms: ${url}`));
  }, Math.max(100, Math.ceil(timeoutMs)));

  try {
    const resp = await fetch(url, { ...options, signal: ctrl.signal });
    if (typeof onResponse === "function") {
      return await onResponse(resp);
    }
    return resp;
  } catch (err) {
    if (timedOut) {
      const te = new Error(`Request timed out after ${timeoutMs} ms (${url})`);
      te.name = "TimeoutError";
      te.code = "FETCH_TIMEOUT";
      throw te;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Backward-compatible fetch-headers timeout wrapper (prefer `withFetchTimeout` when reading bodies).
 */
export function fetchWithTimeout(url, options = {}, timeoutMs = 5000, externalSignal = null) {
  return withFetchTimeout(url, options, timeoutMs, externalSignal, null);
}

function validateContentRangeHeader(cache, fileId, headerValue, start, end, totalNbytes) {
  const expectedLen = end - start;
  if (!headerValue) {
    cache.recordShortTailRejection();
    throw new ShortRangeError(fileId, expectedLen, 0, "missing Content-Range header on HTTP 206");
  }
  const expectedPrefix = `bytes ${start}-${end - 1}/`;
  if (!headerValue.startsWith(expectedPrefix)) {
    cache.recordShortTailRejection();
    throw new ShortRangeError(
      fileId,
      expectedLen,
      0,
      `unexpected Content-Range '${headerValue}', expected '${expectedPrefix}*'`,
    );
  }
  const tail = headerValue.slice(expectedPrefix.length).trim();
  if (tail !== "*") {
    if (!/^\d{1,20}$/.test(tail)) {
      cache.recordShortTailRejection();
      throw new ShortRangeError(fileId, expectedLen, 0, `invalid Content-Range total '${tail}'`);
    }
    const parsedTotal = Number(tail);
    if (Number.isFinite(totalNbytes) && parsedTotal !== totalNbytes) {
      cache.recordShortTailRejection();
      throw new ShortRangeError(
        fileId,
        expectedLen,
        0,
        `Content-Range total ${parsedTotal} != manifest nbytes ${totalNbytes}`,
      );
    }
  }
}

export class RangeClient {
  constructor({
    manifestUrl,
    baseUrl = null,
    cache,
    policyOverrides = {},
    maxRangeBytes = undefined,
    maxBridgeBytes = undefined,
  }) {
    if (!manifestUrl) throw new Error("RangeClient requires manifestUrl");
    if (!cache) throw new Error("RangeClient requires cache");
    this.manifestUrl = manifestUrl;
    this.baseUrl = baseUrl || new URL("./", manifestUrl).toString();
    this.cache = cache;
    this.policyOverrides = Object.fromEntries(
      Object.entries(policyOverrides || {}).filter(([, value]) => value !== undefined),
    );
    this._validatePolicyOverrides(this.policyOverrides);
    const rawConfiguredMaxRange =
      maxRangeBytes !== undefined && maxRangeBytes !== null
        ? maxRangeBytes
        : (this.policyOverrides.maxRangeBytes ?? DEFAULT_MAX_RANGE_BYTES);
    const rawConfiguredMaxBridge =
      maxBridgeBytes !== undefined && maxBridgeBytes !== null
        ? maxBridgeBytes
        : (this.policyOverrides.maxBridgeBytes ?? DEFAULT_MAX_BRIDGE_BYTES);
    this._configuredMaxRangeBytes = _validateMaxRangeBytes(rawConfiguredMaxRange, "maxRangeBytes");
    this._configuredMaxBridgeBytes = _validateMaxBridgeBytes(rawConfiguredMaxBridge, "maxBridgeBytes");
    this.policy = { ...DEFAULT_RANGE_POLICY, ...this.policyOverrides };
    this.manifest = null;
  }

  get maxRangeBytes() {
    const mr = this.policy?.maxRangeBytes;
    if (mr !== null && mr !== undefined && Number.isFinite(mr)) {
      return Math.min(this._configuredMaxRangeBytes, mr);
    }
    return this._configuredMaxRangeBytes;
  }

  get maxSpanBytes() {
    const effRange = this.maxRangeBytes;
    const ms = this.policy?.maxSpanBytes;
    if (ms !== null && ms !== undefined && Number.isFinite(ms)) {
      return Math.min(effRange, ms);
    }
    return effRange;
  }

  get maxBridgeBytes() {
    const mb = this.policy?.maxBridgeBytes;
    if (mb !== null && mb !== undefined && Number.isFinite(mb)) {
      return Math.min(this._configuredMaxBridgeBytes, mb);
    }
    return this._configuredMaxBridgeBytes;
  }

  _validatePolicyOverrides(overrides) {
    if (Object.prototype.hasOwnProperty.call(overrides, "waveRttBytes") && overrides.waveRttBytes !== null && overrides.waveRttBytes !== undefined) {
      _validateNonNegFinite(overrides.waveRttBytes, "policyOverrides.waveRttBytes");
    }
    if (Object.prototype.hasOwnProperty.call(overrides, "perRequestBytes") && overrides.perRequestBytes !== null && overrides.perRequestBytes !== undefined) {
      _validateNonNegFinite(overrides.perRequestBytes, "policyOverrides.perRequestBytes");
    }
    if (Object.prototype.hasOwnProperty.call(overrides, "maxSpanBytes") && overrides.maxSpanBytes !== null && overrides.maxSpanBytes !== undefined) {
      _validateMaxRangeBytes(overrides.maxSpanBytes, "policyOverrides.maxSpanBytes");
    }
    if (Object.prototype.hasOwnProperty.call(overrides, "maxBridgeBytes") && overrides.maxBridgeBytes !== null && overrides.maxBridgeBytes !== undefined) {
      _validateMaxBridgeBytes(overrides.maxBridgeBytes, "policyOverrides.maxBridgeBytes");
    }
    if (Object.prototype.hasOwnProperty.call(overrides, "maxRangeBytes") && overrides.maxRangeBytes !== null && overrides.maxRangeBytes !== undefined) {
      _validateMaxRangeBytes(overrides.maxRangeBytes, "policyOverrides.maxRangeBytes");
    }
    if (Object.prototype.hasOwnProperty.call(overrides, "immutableUrls") && overrides.immutableUrls !== undefined) {
      if (typeof overrides.immutableUrls !== "boolean") {
        throw new TypeError(
          `policyOverrides.immutableUrls must be a boolean, got ${String(overrides.immutableUrls)}`,
        );
      }
    }
  }

  resolveAssetUrl(url) {
    return new URL(url, this.baseUrl).toString();
  }

  _computeTimeoutMs(byteLength) {
    const mib = Math.max(0, byteLength) / 1048576;
    return this.policy.timeoutBaseMs + Math.ceil(mib * this.policy.timeoutMsPerMiB);
  }

  _derivePolicy(manifest) {
    const cp = manifest.cachePolicy || {};
    const waveRttBytes = Object.prototype.hasOwnProperty.call(cp, "waveRttBytes")
      ? _validateNonNegFinite(cp.waveRttBytes, "cachePolicy.waveRttBytes")
      : DEFAULT_RANGE_POLICY.waveRttBytes;
    const perRequestBytes = Object.prototype.hasOwnProperty.call(cp, "perRequestBytes")
      ? _validateNonNegFinite(cp.perRequestBytes, "cachePolicy.perRequestBytes")
      : DEFAULT_RANGE_POLICY.perRequestBytes;
    const maxSpanBytes = Object.prototype.hasOwnProperty.call(cp, "maxSpanBytes")
      ? _validateSafeIntMin(cp.maxSpanBytes, 1, "cachePolicy.maxSpanBytes")
      : DEFAULT_RANGE_POLICY.maxSpanBytes;
    const maxBridgeBytes = Object.prototype.hasOwnProperty.call(cp, "maxBridgeBytes")
      ? _validateSafeIntMin(cp.maxBridgeBytes, 0, "cachePolicy.maxBridgeBytes")
      : DEFAULT_RANGE_POLICY.maxBridgeBytes;
    const maxRangeBytes = Object.prototype.hasOwnProperty.call(cp, "maxRangeBytes")
      ? _validateSafeIntMin(cp.maxRangeBytes, 1, "cachePolicy.maxRangeBytes")
      : DEFAULT_RANGE_POLICY.maxRangeBytes;
    let immutableUrls = DEFAULT_RANGE_POLICY.immutableUrls;
    if (Object.prototype.hasOwnProperty.call(cp, "immutableUrls") && cp.immutableUrls !== undefined) {
      if (typeof cp.immutableUrls !== "boolean") {
        throw new TypeError(
          `cachePolicy.immutableUrls must be a boolean, got ${String(cp.immutableUrls)}`,
        );
      }
      immutableUrls = cp.immutableUrls;
    }
    const derived = {
      ...DEFAULT_RANGE_POLICY,
      wholeGetThresholdBytes: cp.wholeGetThresholdBytes ?? DEFAULT_RANGE_POLICY.wholeGetThresholdBytes,
      rangeGapMergeBytes: cp.rangeGapMergeBytes ?? DEFAULT_RANGE_POLICY.rangeGapMergeBytes,
      maxParallelRanges: cp.maxParallelRanges ?? DEFAULT_RANGE_POLICY.maxParallelRanges,
      waveRttBytes,
      perRequestBytes,
      maxSpanBytes,
      maxBridgeBytes,
      maxRangeBytes,
      immutableUrls,
      timeoutBaseMs: cp.timeoutBaseMs ?? DEFAULT_RANGE_POLICY.timeoutBaseMs,
      timeoutMsPerMiB: cp.timeoutMsPerMiB ?? DEFAULT_RANGE_POLICY.timeoutMsPerMiB,
      shortTailBlockGuard: cp.shortTailBlockGuard !== false,
      ...this.policyOverrides,
    };
    // Treat Infinity in policyOverrides as "no extra tightening" so it never widens a finite manifest cap.
    for (const [k, manifestVal] of [
      ["maxSpanBytes", maxSpanBytes],
      ["maxBridgeBytes", maxBridgeBytes],
      ["maxRangeBytes", maxRangeBytes],
    ]) {
      if (
        Object.prototype.hasOwnProperty.call(this.policyOverrides, k) &&
        this.policyOverrides[k] === Infinity &&
        manifestVal !== null &&
        Number.isFinite(manifestVal)
      ) {
        derived[k] = manifestVal;
      }
    }
    return derived;
  }

  /**
   * RTT 0: Fetches and validates `range_manifest.json`.
   * When `commit === false`, leaves `this.manifest` and `this.policy` untouched so callers can
   * download & construct rotated metadata handles atomically before calling `commitManifest(...)`.
   */
  async loadManifest({ commit = true } = {}) {
    const { text, manifestBytes } = await withFetchTimeout(
      this.manifestUrl,
      { cache: "no-store" },
      this.policy.timeoutBaseMs,
      null,
      async resp => {
        if (!resp.ok) {
          resp.body?.cancel?.().catch(() => {});
          throw new Error(`Failed to fetch manifest ${this.manifestUrl} (HTTP ${resp.status})`);
        }
        const bodyText = await resp.text();
        return { text: bodyText, manifestBytes: new TextEncoder().encode(bodyText).byteLength };
      },
    );

    const manifest = JSON.parse(text);
    if (!manifest || String(manifest.schemaVersion ?? "") !== "1") {
      throw new Error(`Unsupported range_manifest schemaVersion='${manifest?.schemaVersion}'`);
    }
    if (!manifest.assets || typeof manifest.assets !== "object" || Array.isArray(manifest.assets)) {
      throw new Error("range_manifest missing assets object");
    }
    for (const reqKey of requiredManifestAssets(manifest)) {
      if (!manifest.assets[reqKey]) {
        throw new Error(`range_manifest missing required asset '${reqKey}'`);
      }
    }
    validateRangeManifestWave3A(manifest);

    const nextPolicy = this._derivePolicy(manifest);
    const rotatedAssetKeys = [];
    const prevAssets = this.manifest?.assets || null;
    if (prevAssets) {
      const allKeys = new Set([...Object.keys(prevAssets), ...Object.keys(manifest.assets)]);
      for (const key of allKeys) {
        const prev = prevAssets[key];
        const cur = manifest.assets[key];
        if (
          !prev ||
          !cur ||
          prev.etag !== cur.etag ||
          prev.sha256 !== cur.sha256 ||
          prev.httpEtag !== cur.httpEtag ||
          prev.url !== cur.url
        ) {
          rotatedAssetKeys.push(key);
        }
      }
    }

    if (commit) {
      await this.commitManifest(manifest, nextPolicy);
    }

    return { manifest, manifestBytes, rotatedAssetKeys, nextPolicy };
  }

  /**
   * Atomically installs a validated manifest + policy and reconciles cache entries against
   * the new manifest's ETags.
   */
  async commitManifest(manifest, nextPolicy = null) {
    const resolvedPolicy = nextPolicy || this._derivePolicy(manifest);
    const isImmutable = resolvedPolicy.immutableUrls === true;
    const tagsByAsset = [];
    for (const asset of Object.values(manifest.assets)) {
      if (!asset || typeof asset !== "object") continue;
      const explicitHttpEtag = normalizeHttpEtag(asset);
      const contentTag = requireSha256ContentTagIfNeeded(asset, isImmutable, explicitHttpEtag);
      if (asset.fileId) {
        tagsByAsset.push([asset.fileId, contentTag ?? null]);
      }
    }
    this.manifest = manifest;
    this.policy = resolvedPolicy;
    for (const [fileId, contentTag] of tagsByAsset) {
      await this.cache.reconcileAssetEtag(fileId, contentTag);
    }
  }

  /**
   * Whole-file GET (`0` HEAD calls!) with OPFS Zone 1 (`cacheZone="pinned"`) or Zone 3
   * (`cacheZone="split"`) lookup, ETag check (`wholeFileEtagMatches`), strict exact `nbytes` +
   * `mismatchedContentTag` + optional `expectedSha256` verification BEFORE writing OPFS,
   * and timeout armed across the entire body read.
   */
  async fetchWholeAsset(
    asset,
    {
      persistInRam = true,
      onProgress = null,
      signal = null,
      cacheZone = "pinned",
      expectedSha256 = null,
      cacheOnly = false,
    } = {},
  ) {
    if (cacheZone !== "pinned" && cacheZone !== "split") {
      throw new RangeError(`Unsupported fetchWholeAsset cacheZone '${String(cacheZone)}'`);
    }
    const fileId = asset.fileId;
    const explicitHttpEtag = normalizeHttpEtag(asset);
    const isImmutable = this.policy.immutableUrls === true;
    const contentTag = requireSha256ContentTagIfNeeded(asset, isImmutable, explicitHttpEtag);
    const pinnedHttpEtag = explicitHttpEtag ?? (isImmutable ? null : (asset.etag || null));
    const fetchCacheMode = isImmutable && !explicitHttpEtag ? "default" : "no-store";
    const expectedBytes = Number.isFinite(asset.nbytes) ? asset.nbytes : null;
    const rawSha = expectedSha256 ?? asset.sha256 ?? (CANONICAL_SHA256_ETAG_RE.test(contentTag || "") ? contentTag : null);
    const expectedShaHex = rawSha ? String(rawSha).replace(/^"?sha256:/i, "").replace(/"$/, "").toLowerCase() : null;

    const verifyShaIfPresent = async payload => {
      if (!expectedShaHex) return;
      if (typeof crypto === "undefined" || !crypto.subtle) return;
      const actualHex = await computeSha256Hex(payload);
      if (actualHex !== expectedShaHex) {
        const err = new Error(
          `SHA-256 mismatch for '${fileId || asset.url}': expected ${expectedShaHex}, got ${actualHex}`,
        );
        err.code = "SHA256_MISMATCH";
        throw err;
      }
    };

    if (fileId && contentTag) {
      const cached =
        cacheZone === "split"
          ? typeof this.cache.getSplitAsset === "function"
            ? await this.cache.getSplitAsset(fileId, contentTag)
            : null
          : await this.cache.getPinned(fileId, contentTag);
      if (cached !== null) {
        const sizeOk = expectedBytes === null || cached.byteLength === expectedBytes;
        let integrityOk = sizeOk;
        if (integrityOk) {
          try {
            const wrongTag = await mismatchedContentTag(contentTag, cached);
            if (wrongTag) integrityOk = false;
            else await verifyShaIfPresent(cached);
          } catch {
            integrityOk = false;
          }
        }
        if (integrityOk) {
          return { bytes: cached, cacheHit: true, wireBytes: 0, opfsCached: true };
        }
        await this.cache.invalidateFile(fileId, contentTag, {
          includePinned: true,
          countAsEtagInvalidation: false,
        });
      }
    }

    if (cacheOnly === true) {
      const missErr = new Error(
        `Cache miss or corrupt entry for '${fileId || asset.url}' (cacheOnly=true)`,
      );
      missErr.code = "CACHE_MISS";
      throw missErr;
    }

    const url = this.resolveAssetUrl(asset.url);
    const timeoutMs = this._computeTimeoutMs(expectedBytes ?? 1048576);
    const bytes = await withFetchTimeout(
      url,
      { cache: fetchCacheMode },
      timeoutMs,
      signal,
      async resp => {
        if (resp.status !== 200) {
          resp.body?.cancel?.().catch(() => {});
          throw new Error(`Whole-file GET failed for ${asset.url} (HTTP ${resp.status})`);
        }
        const respEtag = resp.headers.get("etag");
        if (pinnedHttpEtag && respEtag) {
          const matches = explicitHttpEtag
            ? respEtag.trim() === pinnedHttpEtag
            : wholeFileEtagMatches(pinnedHttpEtag, respEtag);
          if (!matches) {
            resp.body?.cancel?.().catch(() => {});
            throw new EtagMismatchError(fileId || asset.url, pinnedHttpEtag, respEtag.trim(), resp.status);
          }
        }

        if (typeof onProgress === "function" && resp.body && typeof resp.body.getReader === "function") {
          const reader = resp.body.getReader();
          const totalBytes = expectedBytes ?? (Number(resp.headers.get("content-length")) || 0);
          const chunks = [];
          let loaded = 0;
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.byteLength;
            onProgress({ loadedBytes: loaded, totalBytes });
          }
          const joined = new Uint8Array(loaded);
          let off = 0;
          for (const c of chunks) {
            joined.set(c, off);
            off += c.byteLength;
          }
          return joined;
        }
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (typeof onProgress === "function") {
          onProgress({ loadedBytes: buf.byteLength, totalBytes: expectedBytes ?? buf.byteLength });
        }
        return buf;
      },
    );

    signal?.throwIfAborted();
    // Always validate exact byte length (never cache or return truncated whole-file payloads).
    if (expectedBytes !== null && bytes.byteLength !== expectedBytes) {
      this.cache.recordShortTailRejection();
      throw new ShortRangeError(fileId || asset.url, expectedBytes, bytes.byteLength, "whole-file GET");
    }

    const wrongTag = await mismatchedContentTag(contentTag, bytes);
    if (wrongTag) throw new EtagMismatchError(fileId || asset.url, contentTag, wrongTag, 200);
    await verifyShaIfPresent(bytes);

    this.cache.recordWholeFetch(bytes.byteLength);
    let opfsCached = false;
    if (cacheZone === "split") {
      if (fileId && contentTag && typeof this.cache.putSplitAsset === "function") {
        opfsCached = await this.cache.putSplitAsset(fileId, contentTag, bytes);
      }
    } else if (
      fileId &&
      (asset.pinClass === "pinned_meta" || asset.wholeGetShortcut || persistInRam === false)
    ) {
      opfsCached = Boolean(await this.cache.putPinned(fileId, contentTag, bytes, { persistInRam }));
    }
    return { bytes, cacheHit: false, wireBytes: bytes.byteLength, opfsCached };
  }

  /**
   * RTT 1: Fetches ALL startup `wholeGetShortcut && !asyncLoad` assets in ONE parallel batch.
   * Required metadata assets (`sparseMeta`, `textMeta`, plus `ivfMeta` when `hasDense !== false`)
   * are ALWAYS fetched unconditionally even when `asset.nbytes > wholeGetThresholdBytes` (P1-6).
   */
  async fetchStartupAssets(manifest = this.manifest, signal = null) {
    if (!manifest) throw new Error("Manifest not loaded");
    const requiredKeys = requiredStartupMetaKeys(manifest);
    const threshold = this.policy.wholeGetThresholdBytes;
    const entries = [];

    for (const [key, asset] of Object.entries(manifest.assets)) {
      if (!asset || typeof asset !== "object") continue;
      const isRequired = requiredKeys.has(key);
      const isAlwaysOptional = ALWAYS_STARTUP_OPTIONAL_KEYS.has(key);
      if (!isRequired && asset.asyncLoad === true) continue;
      const eligible =
        isRequired ||
        isAlwaysOptional ||
        (asset.wholeGetShortcut === true && asset.nbytes <= threshold);
      if (eligible) {
        entries.push([key, asset]);
      }
    }

    const results = await Promise.all(
      entries.map(async ([key, asset]) => {
        const res = await this.fetchWholeAsset(asset, { signal });
        return { key, ...res };
      }),
    );

    const buffers = new Map();
    let coldStartBytes = 0;
    let startupGets = 0;
    let cacheHits = 0;
    let cacheMisses = 0;

    for (const r of results) {
      buffers.set(r.key, r.bytes);
      coldStartBytes += r.wireBytes;
      if (r.cacheHit) {
        cacheHits += 1;
      } else {
        cacheMisses += 1;
        startupGets += 1;
      }
    }

    for (const reqKey of requiredKeys) {
      if (!buffers.has(reqKey)) {
        throw new Error(`Missing required startup metadata asset '${reqKey}' after fetchStartupAssets`);
      }
    }

    // RTT 0 (manifest) + RTT 1 (parallel startup metas if any cold misses; 0 extra RTTs on warm OPFS).
    const startupRttRounds = startupGets > 0 ? 2 : 1;
    return { buffers, coldStartBytes, startupGets, cacheHits, cacheMisses, startupRttRounds };
  }

  /**
   * Checks Zone 2 cache for each logical item `{ blockIdx, start, end }` and plans
   * gap-coalesced single-Range spans for missing items only (zero alignment inflation!).
   * Optional 3rd arg `coalesceOverrides` allows per-call overrides (e.g. Split-`.vpack`
   * sidecar fetches pass `{ gapMergeBytes: 0, waveRttBytes: null, perRequestBytes: null }`).
   */
  planFileItems(asset, items, coalesceOverrides = null) {
    const fileId = asset.fileId;
    const etag =
      requireSha256ContentTagIfNeeded(
        asset,
        this.policy.immutableUrls === true,
        normalizeHttpEtag(asset),
      ) || "";
    const pinClass = asset.pinClass || "lru_shard";
    const totalNbytes = asset.nbytes;

    const hitMap = new Map(); // blockIdx -> Uint8Array
    const missingByBlock = new Map(); // blockIdx -> { blockIdx, start, end }
    const protectedKeys = new Set();
    let cacheHits = 0;
    let cacheMisses = 0;

    for (const item of items) {
      const { blockIdx, start, end } = item;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || start < 0) {
        this.cache.recordShortTailRejection();
        throw new ShortRangeError(fileId, Math.max(0, end - start), 0, `invalid bounds [${start}, ${end})`);
      }
      if (Number.isFinite(totalNbytes) && end > totalNbytes) {
        this.cache.recordShortTailRejection();
        throw new ShortRangeError(
          fileId,
          end - start,
          Math.max(0, totalNbytes - start),
          `end ${end} > nbytes ${totalNbytes}`,
        );
      }
      if (end === start) {
        hitMap.set(blockIdx, EMPTY_U8);
        continue;
      }

      const key = makeCacheKey(fileId, etag, blockIdx);
      protectedKeys.add(key);

      if (hitMap.has(blockIdx) || missingByBlock.has(blockIdx)) {
        continue;
      }

      const cached = this.cache.getBlock(fileId, etag, blockIdx);
      if (cached !== null) {
        if (cached.byteLength === end - start) {
          hitMap.set(blockIdx, cached);
          cacheHits += 1;
          continue;
        }
      }
      cacheMisses += 1;
      missingByBlock.set(blockIdx, { blockIdx, start, end });
    }

    const missingItems = Array.from(missingByBlock.values());
    const rawSpans = missingItems.map(it => [it.start, it.end]);
    const ov =
      coalesceOverrides !== null &&
      coalesceOverrides !== undefined &&
      typeof coalesceOverrides === "object" &&
      !Array.isArray(coalesceOverrides)
        ? coalesceOverrides
        : null;
    const gapMergeBytes =
      ov && Object.prototype.hasOwnProperty.call(ov, "gapMergeBytes")
        ? ov.gapMergeBytes
        : this.policy.rangeGapMergeBytes;
    const maxParallel =
      ov && Object.prototype.hasOwnProperty.call(ov, "maxParallelRanges")
        ? ov.maxParallelRanges
        : this.policy.maxParallelRanges;
    const waveRttBytes =
      ov && Object.prototype.hasOwnProperty.call(ov, "waveRttBytes")
        ? ov.waveRttBytes
        : (this.policy.waveRttBytes ?? null);
    const perRequestBytes =
      ov && Object.prototype.hasOwnProperty.call(ov, "perRequestBytes")
        ? ov.perRequestBytes
        : (this.policy.perRequestBytes ?? null);
    let maxSingleSpan = 0;
    for (const [s, e] of rawSpans) {
      if (e > s && e - s > maxSingleSpan) maxSingleSpan = e - s;
    }
    const effSpanCap = this.maxSpanBytes;
    const effBridgeCap = this.maxBridgeBytes;
    let ovSpanVal = null;
    if (ov && Object.prototype.hasOwnProperty.call(ov, "maxSpanBytes") && ov.maxSpanBytes !== null && ov.maxSpanBytes !== undefined) {
      ovSpanVal = _validateMaxRangeBytes(ov.maxSpanBytes, "coalesceOverrides.maxSpanBytes");
    }
    let ovBridgeVal = null;
    if (ov && Object.prototype.hasOwnProperty.call(ov, "maxBridgeBytes") && ov.maxBridgeBytes !== null && ov.maxBridgeBytes !== undefined) {
      ovBridgeVal = _validateMaxBridgeBytes(ov.maxBridgeBytes, "coalesceOverrides.maxBridgeBytes");
    }
    // Validate BEFORE clamping, and treat Infinity as "no extra tightening" (never widening finite caps).
    const maxSpanBytes =
      ovSpanVal !== null && ovSpanVal !== Infinity
        ? (effSpanCap === Infinity ? ovSpanVal : Math.min(ovSpanVal, Math.max(effSpanCap, maxSingleSpan)))
        : (effSpanCap === Infinity ? null : Math.max(effSpanCap, maxSingleSpan));
    const isLegacyMode = waveRttBytes === null && perRequestBytes === null;
    let maxBridgeBytes;
    if (ovBridgeVal !== null && ovBridgeVal !== Infinity) {
      maxBridgeBytes =
        effBridgeCap === Infinity ? ovBridgeVal : Math.min(ovBridgeVal, effBridgeCap);
    } else if (isLegacyMode) {
      // Mirror Python _legacy_bridge_cap: never widen legacy bridge_lim past gapMergeBytes.
      maxBridgeBytes =
        effBridgeCap !== Infinity && effBridgeCap < gapMergeBytes ? effBridgeCap : null;
    } else {
      maxBridgeBytes = effBridgeCap === Infinity ? null : effBridgeCap;
    }

    const mergedSpans = coalesceByteRanges(
      rawSpans,
      gapMergeBytes,
      maxParallel,
      {
        waveRttBytes,
        perRequestBytes,
        maxSpanBytes,
        maxBridgeBytes,
      },
    );

    return {
      asset,
      fileId,
      etag,
      pinClass,
      items,
      hitMap,
      missingItems,
      mergedSpans,
      protectedKeys,
      cacheHits,
      cacheMisses,
      rangeBytes: 0,
      rangeGets: 0,
    };
  }

  async _executeSingleRangeGet(asset, start, end, abortSignal) {
    const expectedLen = end - start;
    const maxRangeBytes = this.maxRangeBytes;
    if (expectedLen > maxRangeBytes) {
      throw new Error(
        `Range GET '${asset.fileId || asset.url}' [${start}, ${end}) (${expectedLen} B) exceeds maxRangeBytes (${maxRangeBytes} B)`,
      );
    }
    const url = this.resolveAssetUrl(asset.url);
    const isImmutable = this.policy.immutableUrls === true;
    const explicitHttpEtag = normalizeHttpEtag(asset);
    const contentTag = requireSha256ContentTagIfNeeded(asset, isImmutable, explicitHttpEtag);
    const pinnedHttpEtag = explicitHttpEtag ?? (isImmutable ? null : (asset.etag || null));
    const fetchCacheMode = isImmutable && !explicitHttpEtag ? "default" : "no-store";
    const headers = {
      Range: `bytes=${start}-${end - 1}`,
    };
    if (pinnedHttpEtag && isStrongEtag(pinnedHttpEtag)) {
      headers["If-Range"] = pinnedHttpEtag;
    }

    const timeoutMs = this._computeTimeoutMs(expectedLen);
    const bytes = await withFetchTimeout(
      url,
      { headers, cache: fetchCacheMode },
      timeoutMs,
      abortSignal,
      async resp => {
        const respEtag = resp.headers.get("etag");
        if (pinnedHttpEtag && respEtag && respEtag.trim() !== pinnedHttpEtag) {
          resp.body?.cancel?.().catch(() => {});
          throw new EtagMismatchError(asset.fileId, pinnedHttpEtag, respEtag.trim(), resp.status);
        }
        if (resp.status === 200) {
          // RFC 9110: server rejected If-Range because ETag changed and returned full representation.
          resp.body?.cancel?.().catch(() => {});
          throw new EtagMismatchError(
            asset.fileId,
            pinnedHttpEtag ?? contentTag ?? null,
            respEtag ? respEtag.trim() : null,
            200,
          );
        }
        if (resp.status !== 206) {
          resp.body?.cancel?.().catch(() => {});
          throw new Error(
            `Range GET failed for ${asset.url} bytes=${start}-${end - 1} (HTTP ${resp.status})`,
          );
        }

        validateContentRangeHeader(
          this.cache,
          asset.fileId,
          resp.headers.get("content-range"),
          start,
          end,
          asset.nbytes,
        );

        return new Uint8Array(await resp.arrayBuffer());
      },
    );

    // Always validate exact byte length (never cache or return truncated Range slices).
    if (bytes.byteLength !== expectedLen) {
      this.cache.recordShortTailRejection();
      throw new ShortRangeError(asset.fileId, expectedLen, bytes.byteLength, `bytes=${start}-${end - 1}`);
    }

    this.cache.recordRangeFetch(bytes.byteLength);
    return bytes;
  }

  /**
   * Executes one verified uncached HTTP 206 single-Range read (`[start, end)`) with `If-Range`,
   * strong ETag, `Content-Range`, exact length, and timeout checks (used for lazy `FSEID001` header open).
   */
  async fetchRangeSlice(asset, start, end, signal = null) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      this.cache.recordShortTailRejection();
      throw new ShortRangeError(
        asset?.fileId || asset?.url || "range",
        Math.max(0, end - start),
        0,
        `invalid bounds [${start}, ${end})`,
      );
    }
    if (Number.isFinite(asset?.nbytes) && end > asset.nbytes) {
      this.cache.recordShortTailRejection();
      throw new ShortRangeError(
        asset.fileId || asset.url,
        end - start,
        Math.max(0, asset.nbytes - start),
        `end ${end} > nbytes ${asset.nbytes}`,
      );
    }
    if (end === start) return EMPTY_U8;
    return this._executeSingleRangeGet(asset, start, end, signal);
  }

  /**
   * Dispatches all coalesced single-Range GETs across one or more file plans in ONE
   * bounded concurrency pool (`<= maxParallelRanges = 16`), then populates Zone 2 cache
   * with `stitchedSpanEvictFirst` protecting the union of all plans' `protectedKeys`.
   */
  async executePlannedGets(plans) {
    const tasks = [];
    for (let pi = 0; pi < plans.length; pi++) {
      const plan = plans[pi];
      if (!plan || plan.mergedSpans.length === 0) continue;
      for (let si = 0; si < plan.mergedSpans.length; si++) {
        const [start, end] = plan.mergedSpans[si];
        tasks.push({ pi, si, plan, start, end, bytes: null });
      }
    }
    if (tasks.length === 0) return;

    const maxRangeBytes = this.maxRangeBytes;
    for (const task of tasks) {
      const length = task.end - task.start;
      if (length > maxRangeBytes) {
        throw new Error(
          `Range GET '${task.plan.asset.fileId || task.plan.asset.url}' [${task.start}, ${task.end}) (${length} B) exceeds maxRangeBytes (${maxRangeBytes} B)`,
        );
      }
    }

    const concurrency = Math.max(1, Math.min(this.policy.maxParallelRanges, tasks.length));
    const batchAbort = new AbortController();
    let cursor = 0;
    let firstError = null;

    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        if (firstError) return;
        const idx = cursor++;
        if (idx >= tasks.length) return;
        const task = tasks[idx];
        try {
          task.bytes = await this._executeSingleRangeGet(
            task.plan.asset,
            task.start,
            task.end,
            batchAbort.signal,
          );
          task.plan.rangeBytes += task.bytes.byteLength;
          task.plan.rangeGets += 1;
        } catch (err) {
          if (!firstError) {
            firstError = err;
            batchAbort.abort(err);
          }
          return;
        }
      }
    });

    await Promise.all(workers);
    if (firstError) throw firstError;

    // Union protectedKeys across ALL plans in this wave so inserting plan 1 (e.g. sparse)
    // cannot evict an item just fetched for plan 0 (e.g. dense).
    const allProtectedKeys = new Set();
    for (const plan of plans) {
      if (!plan) continue;
      for (const k of plan.protectedKeys) allProtectedKeys.add(k);
    }

    const spansByPlan = plans.map(() => []);
    for (const task of tasks) {
      spansByPlan[task.pi].push(task);
    }

    for (let pi = 0; pi < plans.length; pi++) {
      const plan = plans[pi];
      if (!plan || plan.missingItems.length === 0) continue;
      const fetched = spansByPlan[pi];
      const batchToCache = [];

      for (const item of plan.missingItems) {
        let slice = null;
        for (const sp of fetched) {
          if (item.start >= sp.start && item.end <= sp.end) {
            // Compact copy so we never pin the entire coalesced span buffer in memory.
            slice = sp.bytes.slice(item.start - sp.start, item.end - sp.start);
            break;
          }
        }
        if (!slice) {
          throw new Error(
            `Internal coalescing mismatch for ${plan.fileId} block ${item.blockIdx} [${item.start}, ${item.end})`,
          );
        }
        plan.hitMap.set(item.blockIdx, slice);
        batchToCache.push({
          fileId: plan.fileId,
          etag: plan.etag,
          blockIdx: item.blockIdx,
          bytes: slice,
          pinClass: plan.pinClass,
        });
      }

      this.cache.putBatch(batchToCache, allProtectedKeys);
    }
  }

  /**
   * Packs a resolved plan (or subset of items) into contiguous `(payloads, offsets)` for WASM.
   */
  packItems(hitMap, items) {
    const n = items.length;
    const offsets = new Uint32Array(n + 1);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const buf = hitMap.get(items[i].blockIdx);
      if (!buf) {
        throw new Error(`Missing resolved payload for blockIdx=${items[i].blockIdx}`);
      }
      total += buf.byteLength;
      offsets[i + 1] = total;
    }
    const payloads = new Uint8Array(total);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const buf = hitMap.get(items[i].blockIdx);
      if (buf.byteLength > 0) {
        payloads.set(buf, cursor);
        cursor += buf.byteLength;
      }
    }
    return { payloads, offsets };
  }
}

/**
 * Zero-WASM WHATWG `DecompressionStream("deflate-raw")` with 5B RFC-1951 stored-block `zdict_32k`
 * prefix, mandatory concurrent `writePromise` + `reader.read()` WebKit deadlock guard,
 * writer abort on reader failure, and `maxOutputBytes` cap against deflate bombs.
 */
export async function inflateDeflateRawZdict(
  compBytes,
  storedBlockPrefix = null,
  zdictLen = 0,
  maxOutputBytes = DEFAULT_MAX_INFLATE_BYTES,
) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream('deflate-raw') is unavailable in this browser");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const limit = Math.max(zdictLen, maxOutputBytes);

  // Mandatory WebKit deadlock guard: start writing concurrently with draining `ds.readable`!
  const writePromise = (async () => {
    try {
      if (storedBlockPrefix && storedBlockPrefix.byteLength > 0) {
        await writer.write(storedBlockPrefix);
      }
      if (compBytes.byteLength > 0) {
        await writer.write(compBytes);
      }
      await writer.close();
    } catch (err) {
      await writer.abort(err).catch(() => {});
      throw err;
    }
  })();

  const readPromise = (async () => {
    try {
      const chunks = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          throw new Error(`Decompressed frame exceeds max output limit (${limit} B)`);
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    } catch (err) {
      await reader.cancel(err).catch(() => {});
      await writer.abort(err).catch(() => {});
      throw err;
    }
  })();

  const [, out] = await Promise.all([writePromise, readPromise]);

  if (zdictLen > 0) {
    if (out.byteLength < zdictLen) {
      throw new Error(`Truncated zdict inflate output (${out.byteLength} B < ${zdictLen} B dict)`);
    }
    return out.subarray(zdictLen);
  }
  return out;
}

/**
 * Decodes `<u32 len + utf8>` records from a decompressed `FSTX0001` frame payload.
 */
export function decodeTextFramePayload(rawBytes, expectedCount = null) {
  const n = rawBytes.byteLength;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, n);
  const out = [];
  let pos = 0;
  while (pos < n) {
    if (pos + 4 > n) {
      throw new Error(`Truncated text record length header at byte ${pos} of ${n}`);
    }
    const slen = view.getUint32(pos, true);
    pos += 4;
    const end = pos + slen;
    if (end > n) {
      throw new Error(`Truncated text record payload at byte ${pos} (need ${slen} B, have ${n - pos} B)`);
    }
    out.push(UTF8_DECODER_FATAL.decode(rawBytes.subarray(pos, end)));
    pos = end;
  }
  if (expectedCount !== null && out.length !== expectedCount) {
    throw new Error(`Text frame doc count mismatch: expected ${expectedCount}, decoded ${out.length}`);
  }
  return out;
}

/**
 * Strips and verifies the leading 4-byte little-endian IEEE CRC-32 header from an inline-CRC
 * `FSTX0001` frame (`frameChecksum === "crc32_inline"`), returning the compressed payload slice
 * BEFORE decompression.
 */
export function stripAndVerifyInlineFrameCrc32(frameBytes, frameIdx = 0) {
  const bytes = toUint8Array(frameBytes);
  if (bytes.byteLength < INLINE_CRC32_HEADER_BYTES) {
    throw new Error(
      `FSTX0001 frame ${frameIdx} truncated inline CRC32 header (${bytes.byteLength} B < ${INLINE_CRC32_HEADER_BYTES} B)`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, INLINE_CRC32_HEADER_BYTES);
  const expectedCrc = view.getUint32(0, true);
  const compPayload = bytes.subarray(INLINE_CRC32_HEADER_BYTES);
  const actualCrc = ieeeCrc32(compPayload);
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `FSTX0001 frame ${frameIdx} checksum mismatch (expected 0x${expectedCrc.toString(16).padStart(8, "0")}, got 0x${actualCrc.toString(16).padStart(8, "0")})`,
    );
  }
  return compPayload;
}

/**
 * Zero-WASM `FSTX0001 v1/v2` text hydrator supporting split HTTP Range (`text.frames.bin`,
 * optional `text.offsets.bin`) and inline single-file `FSTX0001` stores across `u64`,
 * `chunked_u32_u16`, `pgm_range` (`pgm_post_inflate_crc32c` / `pgm_post_inflate_siphash`),
 * and `paged_u64`, including `frameChecksum` (`"crc32"` / `"crc32_inline"`).
 */
export class RangeTextHydrator {
  constructor(parsedTextMeta) {
    this.meta = parsedTextMeta;
  }

  _verifyPgmTag(frameIdx, rawBytes, expectedTag) {
    let actualTag;
    if (this.meta.frameChecksum === "pgm_post_inflate_siphash") {
      if (!this.meta.frameSipHashKeyBytes) {
        throw new Error("FSTX0001 missing frameSipHashKeyBytes for pgm_post_inflate_siphash");
      }
      const msg = new Uint8Array(4 + rawBytes.byteLength);
      const dv = new DataView(msg.buffer);
      dv.setUint32(0, frameIdx >>> 0, true);
      msg.set(rawBytes, 4);
      actualTag = siphash24_32(this.meta.frameSipHashKeyBytes, msg);
    } else {
      actualTag = crc32c(rawBytes);
    }
    if (actualTag !== (expectedTag >>> 0)) {
      throw new Error(
        `FSTX0001 PGM-Range frame ${frameIdx} checksum mismatch (expected 0x${(expectedTag >>> 0).toString(16).padStart(8, "0")}, got 0x${actualTag.toString(16).padStart(8, "0")})`,
      );
    }
  }

  _unpackAndVerifyPgmOooRecord(frameIdx, oooInput, expectedCompLen) {
    const bytes = toUint8Array(oooInput);
    const wantLen = PGM_FRAME_HDR_SIZE + expectedCompLen;
    if (bytes.byteLength !== wantLen) {
      throw new Error(
        `PGM-Range OOO frame ${frameIdx} truncated (${bytes.byteLength} B != ${wantLen} B)`,
      );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, PGM_FRAME_HDR_SIZE);
    const mLo = view.getUint32(0, true);
    const mHi = view.getUint32(4, true);
    const fid = view.getUint32(8, true);
    const compField = view.getUint32(12, true);
    const tagU32 = view.getUint32(16, true);
    const hdrCrc = view.getUint32(20, true);
    if (
      mLo !== (this.meta.magicLo32 >>> 0) ||
      mHi !== (this.meta.magicHi32 >>> 0) ||
      fid !== (frameIdx >>> 0)
    ) {
      throw new Error(`PGM-Range OOO frame ${frameIdx} header identity mismatch`);
    }
    if ((compField & PGM_FRAME_REDIRECT_FLAG) !== 0) {
      throw new Error(`PGM-Range nested OOO redirect forbidden for frame ${frameIdx}`);
    }
    if (compField !== expectedCompLen) {
      throw new Error(
        `PGM-Range OOO frame ${frameIdx} compLen mismatch (${compField} != ${expectedCompLen})`,
      );
    }
    if (crc32c(bytes.subarray(0, 20)) !== hdrCrc) {
      throw new Error(`PGM-Range OOO frame ${frameIdx} header checksum mismatch`);
    }
    return {
      compPayload: bytes.subarray(PGM_FRAME_HDR_SIZE),
      expectedTag: tagU32,
    };
  }

  _validatePagedOffsetPair(frameIdx, s0, s1) {
    if (s0 > s1 || s1 > this.meta.totalFramesBytes) {
      throw new Error(
        `Corrupt FSTX0001 paged_u64 offsets for frame ${frameIdx}: [${s0}, ${s1}) > ${this.meta.totalFramesBytes}`,
      );
    }
    if (this.meta.inlineFrameCrc32 && s1 - s0 < INLINE_CRC32_HEADER_BYTES) {
      throw new Error(
        `Corrupt FSTX0001 paged_u64 inline-CRC frame ${frameIdx} length ${s1 - s0} (< ${INLINE_CRC32_HEADER_BYTES} B)`,
      );
    }
    return {
      start: this.meta.framesBaseOffset + s0,
      end: this.meta.framesBaseOffset + s1,
    };
  }

  async _decodeFrameBytes(storedFrameBytes, frameIdx, expectedFrameDocs) {
    let compBytes = storedFrameBytes;
    if (this.meta.frameChecksum === "crc32_inline") {
      compBytes = stripAndVerifyInlineFrameCrc32(storedFrameBytes, frameIdx);
    }
    const raw = await inflateDeflateRawZdict(
      compBytes,
      this.meta.storedBlockPrefix,
      this.meta.dictBytes,
    );
    if (this.meta.frameChecksum === "crc32" && this.meta.frameCrc32) {
      const expectedCrc = this.meta.frameCrc32[frameIdx];
      const actualCrc = ieeeCrc32(raw);
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `FSTX0001 frame ${frameIdx} checksum mismatch (expected 0x${expectedCrc.toString(16).padStart(8, "0")}, got 0x${actualCrc.toString(16).padStart(8, "0")})`,
        );
      }
    }
    return decodeTextFramePayload(raw, expectedFrameDocs);
  }

  async _decodePgmFramePayload(compPayload, expectedTag, frameIdx, expectedFrameDocs) {
    const raw = await inflateDeflateRawZdict(
      compPayload,
      this.meta.storedBlockPrefix,
      this.meta.dictBytes,
    );
    this._verifyPgmTag(frameIdx, raw, expectedTag);
    return decodeTextFramePayload(raw, expectedFrameDocs);
  }

  /**
   * RTT #2: Fetches unique `FSTX0001` frames via Range GETs (supporting `u64`, `chunked_u32_u16`,
   * `pgm_range`, and `paged_u64` with optional `textOffsetsAsset`), verifies checksums,
   * decompresses natively with `DecompressionStream("deflate-raw")`, and returns snippets in
   * exact `validIds` order.
   */
  async hydrateDocIds(validIds, rangeClient, textFramesAsset, textOffsetsAsset = null) {
    if (!validIds || validIds.length === 0) {
      return {
        texts: [],
        rangeBytes: 0,
        rangeGets: 0,
        cacheHits: 0,
        cacheMisses: 0,
        fetchMs: 0,
        decodeMs: 0,
      };
    }

    if (this.meta.offsetEncoding === "pgm_range") {
      const locs = new Array(validIds.length);
      const uniqueFrames = new Map();
      for (let i = 0; i < validIds.length; i++) {
        const loc = this.meta.docInternalLocation(validIds[i]);
        locs[i] = loc;
        if (!uniqueFrames.has(loc.frameIdx)) {
          const win = this.meta.pgmFrameWindow(loc.frameIdx);
          uniqueFrames.set(loc.frameIdx, {
            frameIdx: loc.frameIdx,
            blockIdx: loc.frameIdx * 2,
            start: win.start,
            end: win.end,
            expectedFrameDocs: loc.expectedFrameDocs,
          });
        }
      }

      const tFetch0 = performance.now();
      const try1Items = Array.from(uniqueFrames.values());
      const plan1 = rangeClient.planFileItems(textFramesAsset, try1Items, {
        gapMergeBytes: 1,
        maxBridgeBytes: 0,
        waveRttBytes: null,
        perRequestBytes: null,
      });
      await rangeClient.executePlannedGets([plan1]);

      const readyComp = new Map(); // frameIdx -> { compPayload, expectedTag, expectedFrameDocs }
      const try2Ooo = [];
      const try2Cont = [];
      const try2Items = [];

      for (const item of try1Items) {
        const winBytes = plan1.hitMap.get(item.blockIdx);
        if (!winBytes) {
          throw new Error(`Missing fetched PGM-Range Try-1 window for frame ${item.frameIdx}`);
        }
        const match = scanPgmFrameWindow(winBytes, item.frameIdx, this.meta);
        if (match.isRedirect) {
          const oooRel = match.oooAbsOffset;
          const oooLen = match.compLen;
          const oooStart = this.meta.framesBaseOffset + oooRel;
          const oooEnd = oooStart + PGM_FRAME_HDR_SIZE + oooLen;
          if (
            oooRel < this.meta.oooSectionOffset ||
            oooEnd > this.meta.framesBaseOffset + this.meta.totalFramesBytes
          ) {
            throw new Error(
              `PGM-Range OOO redirect target [${oooRel}, ${oooRel + PGM_FRAME_HDR_SIZE + oooLen}) out of bounds for frame ${item.frameIdx}`,
            );
          }
          const t2BlockIdx = item.frameIdx * 2 + 1;
          try2Ooo.push({
            frameIdx: item.frameIdx,
            blockIdx: t2BlockIdx,
            oooLen,
            expectedFrameDocs: item.expectedFrameDocs,
          });
          try2Items.push({ blockIdx: t2BlockIdx, start: oooStart, end: oooEnd });
        } else {
          const pStart = match.relOffset + PGM_FRAME_HDR_SIZE;
          const pEnd = pStart + match.compLen;
          if (pEnd <= winBytes.byteLength) {
            readyComp.set(item.frameIdx, {
              compPayload: winBytes.subarray(pStart, pEnd),
              expectedTag: match.rawTagU32,
              expectedFrameDocs: item.expectedFrameDocs,
            });
          } else {
            const absEnd = item.start + pEnd;
            const maxInlineEnd = this.meta.framesBaseOffset + this.meta.oooSectionOffset;
            if (absEnd > maxInlineEnd) {
              throw new Error(
                `PGM-Range frame ${item.frameIdx} extends past oooSectionOffset (${absEnd} > ${maxInlineEnd})`,
              );
            }
            const t2BlockIdx = item.frameIdx * 2 + 1;
            try2Cont.push({
              frameIdx: item.frameIdx,
              blockIdx: t2BlockIdx,
              head: winBytes.subarray(pStart),
              expectedTag: match.rawTagU32,
              expectedFrameDocs: item.expectedFrameDocs,
            });
            try2Items.push({ blockIdx: t2BlockIdx, start: item.end, end: absEnd });
          }
        }
      }

      let plan2 = null;
      if (try2Items.length > 0) {
        plan2 = rangeClient.planFileItems(textFramesAsset, try2Items, {
          gapMergeBytes: 1,
          maxBridgeBytes: 0,
          waveRttBytes: null,
          perRequestBytes: null,
        });
        await rangeClient.executePlannedGets([plan2]);
        for (const entry of try2Ooo) {
          const recBytes = plan2.hitMap.get(entry.blockIdx);
          if (!recBytes) {
            throw new Error(`Missing fetched PGM-Range OOO record for frame ${entry.frameIdx}`);
          }
          const { compPayload, expectedTag } = this._unpackAndVerifyPgmOooRecord(
            entry.frameIdx,
            recBytes,
            entry.oooLen,
          );
          readyComp.set(entry.frameIdx, {
            compPayload,
            expectedTag,
            expectedFrameDocs: entry.expectedFrameDocs,
          });
        }
        for (const entry of try2Cont) {
          const tailBytes = plan2.hitMap.get(entry.blockIdx);
          if (!tailBytes) {
            throw new Error(`Missing fetched PGM-Range tail continuation for frame ${entry.frameIdx}`);
          }
          const joined = new Uint8Array(entry.head.byteLength + tailBytes.byteLength);
          joined.set(entry.head, 0);
          joined.set(tailBytes, entry.head.byteLength);
          readyComp.set(entry.frameIdx, {
            compPayload: joined,
            expectedTag: entry.expectedTag,
            expectedFrameDocs: entry.expectedFrameDocs,
          });
        }
      }
      const fetchMs = performance.now() - tFetch0;

      const tDec0 = performance.now();
      const decodedFrames = new Map();
      await Promise.all(
        try1Items.map(async item => {
          const ready = readyComp.get(item.frameIdx);
          if (!ready) {
            throw new Error(`Missing resolved PGM-Range payload for frame ${item.frameIdx}`);
          }
          const docs = await this._decodePgmFramePayload(
            ready.compPayload,
            ready.expectedTag,
            item.frameIdx,
            ready.expectedFrameDocs,
          );
          decodedFrames.set(item.frameIdx, docs);
        }),
      );
      const texts = locs.map(loc => decodedFrames.get(loc.frameIdx)[loc.slot]);
      const decodeMs = performance.now() - tDec0;

      return {
        texts,
        rangeBytes: plan1.rangeBytes + (plan2?.rangeBytes ?? 0),
        rangeGets: plan1.rangeGets + (plan2?.rangeGets ?? 0),
        cacheHits: plan1.cacheHits + (plan2?.cacheHits ?? 0),
        cacheMisses: plan1.cacheMisses + (plan2?.cacheMisses ?? 0),
        fetchMs,
        decodeMs,
      };
    }

    if (this.meta.offsetEncoding === "paged_u64") {
      if (!textOffsetsAsset) {
        throw new Error(
          "FSTX0001 offsetEncoding='paged_u64' requires manifest asset 'textOffsets'",
        );
      }
      if (
        Number.isFinite(textOffsetsAsset.nbytes) &&
        textOffsetsAsset.nbytes !== this.meta.externalOffsetsBytes
      ) {
        throw new RangeError(
          `FSTX0001 paged_u64 textOffsets.nbytes=${textOffsetsAsset.nbytes} != expected externalOffsetsBytes=${this.meta.externalOffsetsBytes}`,
        );
      }
      const locs = new Array(validIds.length);
      const uniqueFrames = new Map();
      const uniquePages = new Map();
      for (let i = 0; i < validIds.length; i++) {
        const loc = this.meta.docInternalLocation(validIds[i]);
        locs[i] = loc;
        if (!uniqueFrames.has(loc.frameIdx)) {
          const pg = this.meta.offsetPageRange(loc.frameIdx);
          uniqueFrames.set(loc.frameIdx, {
            frameIdx: loc.frameIdx,
            pageIdx: pg.pageIdx,
            entryOffsetInPage: pg.entryOffsetInPage,
            expectedFrameDocs: loc.expectedFrameDocs,
          });
          if (!uniquePages.has(pg.pageIdx)) {
            uniquePages.set(pg.pageIdx, {
              blockIdx: pg.pageIdx,
              start: pg.start,
              end: pg.end,
            });
          }
        }
      }

      const tFetch0 = performance.now();
      const pageItems = Array.from(uniquePages.values());
      const pagePlan = rangeClient.planFileItems(textOffsetsAsset, pageItems, {
        gapMergeBytes: 1,
        maxBridgeBytes: 0,
        waveRttBytes: null,
        perRequestBytes: null,
      });
      await rangeClient.executePlannedGets([pagePlan]);

      const frameItems = [];
      for (const f of uniqueFrames.values()) {
        const pageBytes = pagePlan.hitMap.get(f.pageIdx);
        if (!pageBytes || f.entryOffsetInPage + 16 > pageBytes.byteLength) {
          throw new Error(`Missing or truncated paged_u64 offset page for frame ${f.frameIdx}`);
        }
        const view = new DataView(
          pageBytes.buffer,
          pageBytes.byteOffset + f.entryOffsetInPage,
          16,
        );
        const s0 = readU64Number(view, 0, `paged_u64.start[${f.frameIdx}]`);
        const s1 = readU64Number(view, 8, `paged_u64.end[${f.frameIdx}]`);
        const { start, end } = this._validatePagedOffsetPair(f.frameIdx, s0, s1);
        frameItems.push({
          blockIdx: f.frameIdx,
          start,
          end,
          expectedFrameDocs: f.expectedFrameDocs,
        });
      }

      const framePlan = rangeClient.planFileItems(textFramesAsset, frameItems);
      await rangeClient.executePlannedGets([framePlan]);
      const fetchMs = performance.now() - tFetch0;

      const tDec0 = performance.now();
      const decodedFrames = new Map();
      await Promise.all(
        frameItems.map(async item => {
          const storedBytes = framePlan.hitMap.get(item.blockIdx);
          if (!storedBytes) {
            throw new Error(`Missing fetched payload for text frame ${item.blockIdx}`);
          }
          const docs = await this._decodeFrameBytes(
            storedBytes,
            item.blockIdx,
            item.expectedFrameDocs,
          );
          decodedFrames.set(item.blockIdx, docs);
        }),
      );
      const texts = locs.map(loc => decodedFrames.get(loc.frameIdx)[loc.slot]);
      const decodeMs = performance.now() - tDec0;

      return {
        texts,
        rangeBytes: pagePlan.rangeBytes + framePlan.rangeBytes,
        rangeGets: pagePlan.rangeGets + framePlan.rangeGets,
        cacheHits: pagePlan.cacheHits + framePlan.cacheHits,
        cacheMisses: pagePlan.cacheMisses + framePlan.cacheMisses,
        fetchMs,
        decodeMs,
      };
    }

    const locs = new Array(validIds.length);
    const uniqueFrames = new Map(); // frameIdx -> { blockIdx, start, end, expectedFrameDocs }
    for (let i = 0; i < validIds.length; i++) {
      const loc = this.meta.docFrameLocation(validIds[i]);
      locs[i] = loc;
      if (!uniqueFrames.has(loc.frameIdx)) {
        uniqueFrames.set(loc.frameIdx, {
          blockIdx: loc.frameIdx,
          start: loc.start,
          end: loc.end,
          expectedFrameDocs: loc.expectedFrameDocs,
        });
      }
    }

    const tFetch0 = performance.now();
    const frameItems = Array.from(uniqueFrames.values());
    const plan = rangeClient.planFileItems(textFramesAsset, frameItems);
    await rangeClient.executePlannedGets([plan]);
    const fetchMs = performance.now() - tFetch0;

    const tDec0 = performance.now();
    const decodedFrames = new Map();
    await Promise.all(
      frameItems.map(async item => {
        const storedBytes = plan.hitMap.get(item.blockIdx);
        if (!storedBytes) {
          throw new Error(`Missing fetched payload for text frame ${item.blockIdx}`);
        }
        const docs = await this._decodeFrameBytes(
          storedBytes,
          item.blockIdx,
          item.expectedFrameDocs,
        );
        decodedFrames.set(item.blockIdx, docs);
      }),
    );
    const texts = locs.map(loc => decodedFrames.get(loc.frameIdx)[loc.slot]);
    const decodeMs = performance.now() - tDec0;

    return {
      texts,
      rangeBytes: plan.rangeBytes,
      rangeGets: plan.rangeGets,
      cacheHits: plan.cacheHits,
      cacheMisses: plan.cacheMisses,
      fetchMs,
      decodeMs,
    };
  }

  /**
   * Offline hydration from an in-memory `FSTX0001` container buffer (or external frames/offsets buffers).
   */
  async hydrateInline(validIds, framesBackingBytes, offsetsBackingBytes = null) {
    if (!validIds || validIds.length === 0) return [];
    const backing = toUint8Array(framesBackingBytes);

    if (this.meta.offsetEncoding === "pgm_range") {
      const locs = validIds.map(id => this.meta.docInternalLocation(id));
      const uniqueFrames = new Map();
      for (const loc of locs) {
        if (!uniqueFrames.has(loc.frameIdx)) uniqueFrames.set(loc.frameIdx, loc);
      }
      const decodedFrames = new Map();
      await Promise.all(
        Array.from(uniqueFrames.values()).map(async loc => {
          const win = this.meta.pgmFrameWindow(loc.frameIdx);
          if (win.end > backing.byteLength) {
            throw new RangeError(
              `FSTX0001 PGM window [${win.start}, ${win.end}) exceeds backing buffer (${backing.byteLength} B)`,
            );
          }
          const winBytes = backing.subarray(win.start, win.end);
          const match = scanPgmFrameWindow(winBytes, loc.frameIdx, this.meta);
          let compPayload;
          let expectedTag;
          if (match.isRedirect) {
            const oooRel = match.oooAbsOffset;
            const oooStart = this.meta.framesBaseOffset + oooRel;
            const oooEnd = oooStart + PGM_FRAME_HDR_SIZE + match.compLen;
            if (
              oooRel < this.meta.oooSectionOffset ||
              oooEnd > this.meta.framesBaseOffset + this.meta.totalFramesBytes ||
              oooEnd > backing.byteLength
            ) {
              throw new Error(`PGM-Range OOO redirect target out of bounds for frame ${loc.frameIdx}`);
            }
            const unpacked = this._unpackAndVerifyPgmOooRecord(
              loc.frameIdx,
              backing.subarray(oooStart, oooEnd),
              match.compLen,
            );
            compPayload = unpacked.compPayload;
            expectedTag = unpacked.expectedTag;
          } else {
            const pStart = match.relOffset + PGM_FRAME_HDR_SIZE;
            const absStart = win.start + pStart;
            const absEnd = absStart + match.compLen;
            const maxInlineEnd = this.meta.framesBaseOffset + this.meta.oooSectionOffset;
            if (absEnd > maxInlineEnd || absEnd > backing.byteLength) {
              throw new Error(`PGM-Range frame ${loc.frameIdx} extends past oooSectionOffset`);
            }
            compPayload = backing.subarray(absStart, absEnd);
            expectedTag = match.rawTagU32;
          }
          const docs = await this._decodePgmFramePayload(
            compPayload,
            expectedTag,
            loc.frameIdx,
            loc.expectedFrameDocs,
          );
          decodedFrames.set(loc.frameIdx, docs);
        }),
      );
      return locs.map(loc => decodedFrames.get(loc.frameIdx)[loc.slot]);
    }

    if (this.meta.offsetEncoding === "paged_u64") {
      if (!offsetsBackingBytes) {
        throw new Error("hydrateInline requires offsetsBackingBytes for offsetEncoding='paged_u64'");
      }
      const offBuf = toUint8Array(offsetsBackingBytes);
      if (offBuf.byteLength !== this.meta.externalOffsetsBytes) {
        throw new RangeError(
          `FSTX0001 paged_u64 offsetsBackingBytes length ${offBuf.byteLength} != expected externalOffsetsBytes=${this.meta.externalOffsetsBytes}`,
        );
      }
      const offView = new DataView(offBuf.buffer, offBuf.byteOffset, offBuf.byteLength);
      const locs = validIds.map(id => this.meta.docInternalLocation(id));
      const uniqueFrames = new Map();
      for (const loc of locs) {
        if (!uniqueFrames.has(loc.frameIdx)) uniqueFrames.set(loc.frameIdx, loc);
      }
      const decodedFrames = new Map();
      await Promise.all(
        Array.from(uniqueFrames.values()).map(async loc => {
          const s0 = readU64Number(offView, loc.frameIdx * 8, `paged_u64.start[${loc.frameIdx}]`);
          const s1 = readU64Number(offView, (loc.frameIdx + 1) * 8, `paged_u64.end[${loc.frameIdx}]`);
          const { start, end } = this._validatePagedOffsetPair(loc.frameIdx, s0, s1);
          if (end > backing.byteLength) {
            throw new RangeError(
              `FSTX0001 frame ${loc.frameIdx} span [${start}, ${end}) exceeds backing buffer (${backing.byteLength} B)`,
            );
          }
          const docs = await this._decodeFrameBytes(
            backing.subarray(start, end),
            loc.frameIdx,
            loc.expectedFrameDocs,
          );
          decodedFrames.set(loc.frameIdx, docs);
        }),
      );
      return locs.map(loc => decodedFrames.get(loc.frameIdx)[loc.slot]);
    }

    const locs = validIds.map(id => this.meta.docFrameLocation(id));
    const uniqueFrames = new Map();
    for (const loc of locs) {
      if (!uniqueFrames.has(loc.frameIdx)) {
        uniqueFrames.set(loc.frameIdx, loc);
      }
    }
    const decodedFrames = new Map();
    await Promise.all(
      Array.from(uniqueFrames.values()).map(async loc => {
        if (loc.end > backing.byteLength) {
          throw new RangeError(
            `FSTX0001 frame ${loc.frameIdx} span [${loc.start}, ${loc.end}) exceeds backing buffer (${backing.byteLength} B)`,
          );
        }
        const storedBytes = backing.subarray(loc.start, loc.end);
        const docs = await this._decodeFrameBytes(storedBytes, loc.frameIdx, loc.expectedFrameDocs);
        decodedFrames.set(loc.frameIdx, docs);
      }),
    );
    return locs.map(loc => decodedFrames.get(loc.frameIdx)[loc.slot]);
  }
}
