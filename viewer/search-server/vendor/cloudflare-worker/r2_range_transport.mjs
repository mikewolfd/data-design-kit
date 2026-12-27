/**
 * Zero-dependency R2 byte-range transport with exact DP coalescing, strict strong
 * ETag / SHA-256 verification, hard subrequest capping (including optional cache
 * ops), and strictly opt-in bounded synthetic `200 OK` fixed-page (`64 KiB`)
 * `caches.default` caching (OFF by default).
 *
 * Uses native Cloudflare R2 bindings (`env.SEARCH_BUCKET.get(key, { range })`)
 * exclusively — never Cloudflare REST APIs or `multipart/byteranges`.
 */

export const DEFAULT_MAX_SUBREQUESTS = 45;
export const DEFAULT_MAX_PARALLEL_RANGES = 16;
export const DEFAULT_GAP_MERGE_BYTES = 16 * 1024;
export const DEFAULT_WAVE_RTT_BYTES = 187_500;
export const DEFAULT_PAGE_CACHE_BYTES = 65_536;
export const DEFAULT_MAX_CACHE_PAGES = 256;
export const DEFAULT_MAX_META_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_RANGE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_BRIDGE_BYTES = 2 * 1024 * 1024;
export const MAX_DP_TABLE_CELLS = 1_000_000;

const SHA256_TAG_RE = /^(?:"sha256:([0-9a-f]{64})"|sha256:([0-9a-f]{64}))$/i;
const STRONG_ETAG_RE = /^"[^"]+"$/;

function normalizeHexSha256(tag) {
  if (typeof tag !== "string") return null;
  const m = SHA256_TAG_RE.exec(tag.trim());
  if (!m) return null;
  return (m[1] || m[2]).toLowerCase();
}

function isStrongEtag(etag) {
  return typeof etag === "string" && STRONG_ETAG_RE.test(etag);
}

function normalizeStrongEtag(etag) {
  if (typeof etag !== "string") return null;
  const t = etag.trim();
  if (!t || /^W\//i.test(t)) return null;
  if (t.startsWith('"') || t.endsWith('"')) {
    return STRONG_ETAG_RE.test(t) ? t : null;
  }
  if (t.includes('"')) return null;
  return `"${t}"`;
}

async function cancelBodySafe(obj) {
  if (obj && obj.body && typeof obj.body.cancel === "function") {
    try {
      await obj.body.cancel();
    } catch {
      // Ignore cancel errors on already-closed streams.
    }
  }
}

function bytesToHex(buf) {
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, "0");
  return hex;
}

function compareBigIntPair(aBytes, aWaves, aReqs, bBytes, bWaves, bReqs, waveRttBytes, perReqBytes) {
  const lhs = aBytes + aWaves * waveRttBytes + aReqs * perReqBytes;
  const rhs = bBytes + bWaves * waveRttBytes + bReqs * perReqBytes;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  if (aBytes < bBytes) return -1;
  if (aBytes > bBytes) return 1;
  return 0;
}

/**
 * Pure-JS exact integer concurrency-aware DP coalescer matching Rust
 * `vpack_core::range::coalesce_byte_ranges_dp`.
 *
 * Returns sorted, non-overlapping `{ start, end }` half-open intervals with
 * `result.length <= maxRequests` whenever feasible.
 */
export function coalesceByteRangesDpJs(spans, opts = {}) {
  const gapMergeBytes = opts.gapMergeBytes ?? DEFAULT_GAP_MERGE_BYTES;
  const maxRanges = Math.max(1, opts.maxRanges ?? DEFAULT_MAX_PARALLEL_RANGES);
  const waveRttBytes = BigInt(Math.max(0, Math.round(opts.waveRttBytes ?? DEFAULT_WAVE_RTT_BYTES)));
  const perReqBytes = BigInt(Math.max(0, Math.round(opts.perRequestBytes ?? 0)));
  const maxSpanBytes = opts.maxSpanBytes ?? null;
  const maxBridgeBytes = opts.maxBridgeBytes ?? null;
  const maxRequests = opts.maxRequests ?? null;

  if (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1)) {
    throw new RangeError(`maxRequests must be >= 1, got ${maxRequests}`);
  }
  if (maxSpanBytes !== null && (!Number.isSafeInteger(maxSpanBytes) || maxSpanBytes < 1)) {
    throw new RangeError(`maxSpanBytes must be >= 1, got ${maxSpanBytes}`);
  }
  const clean = [];
  for (const s of spans) {
    if (s.end > s.start) clean.push({ start: s.start, end: s.end });
  }
  if (clean.length === 0) return [];
  clean.sort((a, b) => a.start - b.start || a.end - b.end);

  // Pass 1: merge overlaps and gaps strictly smaller than gapMergeBytes.
  const merged = [];
  if (maxSpanBytes !== null) {
    const comps = [{ start: clean[0].start, end: clean[0].end }];
    for (let i = 1; i < clean.length; i++) {
      const cur = comps[comps.length - 1];
      if (clean[i].end <= cur.end) continue;
      if (clean[i].start < cur.end) {
        cur.end = clean[i].end;
      } else {
        comps.push({ start: clean[i].start, end: clean[i].end });
      }
    }
    merged.push(comps[0]);
    for (let i = 1; i < comps.length; i++) {
      const cur = merged[merged.length - 1];
      if (comps[i].start - cur.end < gapMergeBytes && comps[i].end - cur.start <= maxSpanBytes) {
        cur.end = comps[i].end;
      } else {
        merged.push(comps[i]);
      }
    }
  } else {
    merged.push({ start: clean[0].start, end: clean[0].end });
    for (let i = 1; i < clean.length; i++) {
      const cur = merged[merged.length - 1];
      if (clean[i].start < cur.end || clean[i].start - cur.end < gapMergeBytes) {
        if (clean[i].end > cur.end) cur.end = clean[i].end;
      } else {
        merged.push({ start: clean[i].start, end: clean[i].end });
      }
    }
  }

  const m = merged.length;
  if (m === 1) return merged;
  const kMax = maxRequests === null ? m : Math.min(m, maxRequests);

  if (maxSpanBytes === null) {
    const gaps = [];
    for (let i = 0; i < m - 1; i++) {
      gaps.push({ g: merged[i + 1].start - merged[i].end, idx: i });
    }
    gaps.sort((a, b) => a.g - b.g || a.idx - b.idx);
    const prefix = [0n];
    let elig = 0;
    for (const entry of gaps) {
      if (maxBridgeBytes !== null && entry.g > maxBridgeBytes) break;
      elig += 1;
      prefix.push(prefix[elig - 1] + BigInt(entry.g));
    }
    const tMin = Math.max(0, m - kMax);
    if (tMin > elig) {
      throw new Error(`maxRequests=${maxRequests} cannot be satisfied under maxBridgeBytes`);
    }
    const ceilDiv = (n, d) => BigInt(Math.ceil(n / d));
    let bestT = tMin;
    let bestBytes = prefix[tMin];
    let bestWaves = ceilDiv(m - tMin, maxRanges);
    let bestReqs = BigInt(m - tMin);
    for (let t = tMin + 1; t <= elig; t++) {
      const k = m - t;
      const curBytes = prefix[t];
      const curWaves = ceilDiv(k, maxRanges);
      const curReqs = BigInt(k);
      if (
        compareBigIntPair(
          curBytes,
          curWaves,
          curReqs,
          bestBytes,
          bestWaves,
          bestReqs,
          waveRttBytes,
          perReqBytes,
        ) < 0
      ) {
        bestT = t;
        bestBytes = curBytes;
        bestWaves = curWaves;
        bestReqs = curReqs;
      }
    }
    if (bestT === 0) return merged;
    const mergeAfter = new Uint8Array(m);
    for (let i = 0; i < bestT; i++) mergeAfter[gaps[i].idx] = 1;
    const out = [];
    let cur = { start: merged[0].start, end: merged[0].end };
    for (let i = 0; i < m - 1; i++) {
      if (mergeAfter[i]) {
        if (merged[i + 1].end > cur.end) cur.end = merged[i + 1].end;
      } else {
        out.push(cur);
        cur = { start: merged[i + 1].start, end: merged[i + 1].end };
      }
    }
    out.push(cur);
    return out;
  }

  // Span-capped exact sliding-window partition DP minimizing total gap bytes per request count k.
  const gapArr = new Array(m - 1);
  let totalGap = 0n;
  for (let i = 0; i < m - 1; i++) {
    const g = BigInt(merged[i + 1].start - merged[i].end);
    gapArr[i] = g;
    totalGap += g;
  }
  const minStart = new Int32Array(m);
  let bridgeL = 0;
  let spanL = 0;
  for (let j = 0; j < m; j++) {
    if (j > 0 && maxBridgeBytes !== null && gapArr[j - 1] > BigInt(maxBridgeBytes)) {
      bridgeL = j;
    }
    while (spanL < j && merged[j].end - merged[spanL].start > maxSpanBytes) {
      spanL += 1;
    }
    minStart[j] = Math.max(bridgeL, spanL);
  }
  let kMin = 0;
  for (let idx = m; idx > 0; idx = minStart[idx - 1]) kMin += 1;
  if (kMin > kMax) {
    throw new Error(
      `maxRequests=${maxRequests} cannot be satisfied under maxSpanBytes/maxBridgeBytes`,
    );
  }
  const tableCells = m * kMax;
  if (!Number.isSafeInteger(tableCells) || tableCells > MAX_DP_TABLE_CELLS) {
    throw new RangeError(`DP coalescer problem exceeds MAX_DP_TABLE_CELLS (${MAX_DP_TABLE_CELLS})`);
  }
  const split = new Int32Array(tableCells).fill(-1);
  let prev = new Array(m).fill(null);
  let curr = new Array(m).fill(null);
  for (let j = 0; j < m; j++) {
    if (minStart[j] === 0) {
      prev[j] = 0n;
      split[j] = 0;
    }
  }
  const ceilDiv = (n, d) => BigInt(Math.ceil(n / d));
  let bestK = -1;
  let bestBytes = 0n;
  let bestWaves = 0n;
  let bestReqs = 0n;
  if (prev[m - 1] !== null) {
    bestK = 1;
    bestBytes = totalGap - prev[m - 1];
    bestWaves = 1n;
    bestReqs = 1n;
  }
  for (let k = 2; k <= kMax; k++) {
    const dqIdx = [];
    const dqVal = [];
    let head = 0;
    curr.fill(null);
    const rowOff = (k - 1) * m;
    for (let j = k - 1; j < m; j++) {
      const lMin = Math.max(minStart[j], k - 1);
      if (prev[j - 1] !== null) {
        const cand = prev[j - 1] + gapArr[j - 1];
        while (dqIdx.length > head && dqVal[dqVal.length - 1] <= cand) {
          dqIdx.pop();
          dqVal.pop();
        }
        dqIdx.push(j);
        dqVal.push(cand);
      }
      while (head < dqIdx.length && dqIdx[head] < lMin) head += 1;
      if (head < dqIdx.length) {
        curr[j] = dqVal[head];
        split[rowOff + j] = dqIdx[head];
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    if (prev[m - 1] !== null) {
      const curBytes = totalGap - prev[m - 1];
      const curWaves = ceilDiv(k, maxRanges);
      const curReqs = BigInt(k);
      if (
        bestK < 0 ||
        compareBigIntPair(
          curBytes,
          curWaves,
          curReqs,
          bestBytes,
          bestWaves,
          bestReqs,
          waveRttBytes,
          perReqBytes,
        ) < 0
      ) {
        bestK = k;
        bestBytes = curBytes;
        bestWaves = curWaves;
        bestReqs = curReqs;
      }
    }
  }
  if (bestK < 1) throw new Error("No feasible DP coalescing partition found");
  const out = [];
  let endIdx = m - 1;
  let curK = bestK;
  while (curK >= 1) {
    const startIdx = split[(curK - 1) * m + endIdx];
    out.push({ start: merged[startIdx].start, end: merged[endIdx].end });
    if (startIdx === 0) break;
    endIdx = startIdx - 1;
    curK -= 1;
  }
  out.reverse();
  return out;
}

/**
 * Computes lowercase SHA-256 hex digest using Web Crypto (`crypto.subtle`).
 */
export async function sha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return bytesToHex(digest);
}

/**
 * Request-scoped R2 Range transport wrapping `env.SEARCH_BUCKET`.
 *
 * All counters, pinned ETags, and cache tracking live strictly on the instance
 * created per request so isolates never leak mutable request state across invocations.
 */
export class R2RangeTransport {
  constructor(bucket, opts = {}) {
    if (!bucket || typeof bucket.get !== "function") {
      throw new TypeError("R2RangeTransport requires an R2 bucket binding with .get()");
    }
    this.bucket = bucket;
    this.ctx = opts.ctx ?? null;
    this.wasm = opts.wasm ?? null;
    this.maxSubrequests = Math.max(
      1,
      Math.min(DEFAULT_MAX_SUBREQUESTS, opts.maxSubrequests ?? DEFAULT_MAX_SUBREQUESTS),
    );
    this.maxParallelRanges = Math.max(1, opts.maxParallelRanges ?? DEFAULT_MAX_PARALLEL_RANGES);
    this.maxMetaBytes = Math.max(1024, opts.maxMetaBytes ?? DEFAULT_MAX_META_BYTES);
    this.maxRangeBytes = Math.max(64 * 1024, opts.maxRangeBytes ?? DEFAULT_MAX_RANGE_BYTES);
    this.maxBridgeBytes = Math.max(0, opts.maxBridgeBytes ?? DEFAULT_MAX_BRIDGE_BYTES);
    this.verifyEtags = opts.verifyEtags !== false;
    this.verifyMetaSha256 = opts.verifyMetaSha256 !== false;
    // Fixed-page synthetic 200 OK caches.default caching is STRICTLY OFF by default (fs-wbh6).
    this.enablePageCache = opts.enablePageCache === true;
    this.pageCacheBytes = Math.max(4096, opts.pageCacheBytes ?? DEFAULT_PAGE_CACHE_BYTES);
    this.maxCachePages = Math.max(1, opts.maxCachePages ?? DEFAULT_MAX_CACHE_PAGES);
    this.cache = this.enablePageCache ? (opts.cache ?? globalThis.caches?.default ?? null) : null;
    this.cacheKeyOrigin = opts.cacheKeyOrigin ?? "https://r2-range-cache.internal";
    this.cachePutCount = 0;
    this.pinnedEtags = new Map();

    this.stats = {
      subrequests: 0,
      bytesRead: 0,
      rangeGets: 0,
      wholeGets: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cachePuts: 0,
      cacheOps: 0,
      aiCalls: 0,
      otherSubrequests: 0,
    };
  }

  remainingSubrequests() {
    return Math.max(0, this.maxSubrequests - this.stats.subrequests);
  }

  _consumeSubrequest(label, category = null) {
    if (this.stats.subrequests >= this.maxSubrequests) {
      throw new Error(
        `R2RangeTransport subrequest budget exhausted (${this.stats.subrequests}/${this.maxSubrequests}) before ${label}`,
      );
    }
    this.stats.subrequests += 1;
    if (category === "cacheMatch" || category === "cachePut") {
      this.stats.cacheOps += 1;
    } else if (category === "aiRun") {
      this.stats.aiCalls += 1;
    } else if (category === "other") {
      this.stats.otherSubrequests += 1;
    }
  }

  /**
   * Charges a non-R2 subrequest (`caches.default`, `env.AI.run`, pointer fetches, etc.)
   * against the single shared per-request budget capped at `MAX_SUBREQUESTS`.
   */
  consumeSubrequest(label, category = "other") {
    this._consumeSubrequest(label, category);
  }

  /**
   * Attempts to reserve one shared subrequest slot; returns `false` when exhausted
   * so optional operations (such as query-cache writes) can skip cleanly.
   */
  tryConsumeSubrequest(label, category = "other") {
    if (this.stats.subrequests >= this.maxSubrequests) {
      return false;
    }
    this._consumeSubrequest(label, category);
    return true;
  }

  _assertNoContentEncoding(obj, key) {
    const enc = obj?.httpMetadata?.contentEncoding;
    if (typeof enc === "string" && enc.trim() !== "" && enc.trim().toLowerCase() !== "identity") {
      throw new Error(
        `R2 object '${key}' has disallowed Content-Encoding='${enc}' on a Range shard`,
      );
    }
  }

  _verifyObjectIdentity(obj, key, assetMeta) {
    if (assetMeta && typeof assetMeta.nbytes === "number" && typeof obj?.size === "number") {
      if (obj.size !== assetMeta.nbytes) {
        throw new Error(
          `R2 object size mismatch for '${key}': expected ${assetMeta.nbytes} B, got ${obj.size} B`,
        );
      }
    }
    if (assetMeta && Object.prototype.hasOwnProperty.call(assetMeta, "sha256") && assetMeta.sha256 != null) {
      const expSha = normalizeHexSha256(assetMeta.sha256);
      if (!expSha) {
        throw new Error(`Malformed manifest sha256 digest for '${key}'`);
      }
      if (obj?.checksums?.sha256) {
        const objShaHex = bytesToHex(obj.checksums.sha256).toLowerCase();
        if (objShaHex !== expSha) {
          throw new Error(`R2 checksums.sha256 mismatch for '${key}': expected ${expSha}, got ${objShaHex}`);
        }
      }
    }
    if (!this.verifyEtags) return;
    const rawActual = obj?.httpEtag ?? obj?.etag;
    const actual = normalizeStrongEtag(rawActual);
    if (!actual) {
      throw new Error(`Missing or weak ETag for '${key}': got ${String(rawActual)}`);
    }
    const pinned = this.pinnedEtags.get(key);
    if (pinned !== undefined && actual !== pinned) {
      throw new Error(`Concurrent R2 ETag drift for '${key}': pinned ${pinned}, got ${actual}`);
    }
    this.pinnedEtags.set(key, actual);

    const expectedEtag = assetMeta?.httpEtag ?? assetMeta?.etag;
    if (!expectedEtag) return;
    // Logical sha256 content tags are verified via Web Crypto / checksums.sha256 rather than R2 MD5 ETags.
    if (normalizeHexSha256(expectedEtag)) return;
    const normExp = normalizeStrongEtag(expectedEtag);
    if (!normExp) {
      throw new Error(`Malformed or weak manifest ETag for '${key}': ${String(expectedEtag)}`);
    }
    if (actual !== normExp) {
      throw new Error(`Strong ETag mismatch for '${key}': expected ${normExp}, got ${actual}`);
    }
  }

  /**
   * Plans coalesced single-Range intervals honoring `maxRequests`, preferring
   * WASM `coalesceByteRangesDpWasm` when loaded.
   */
  coalesce(spans, opts = {}) {
    if (!spans || spans.length === 0) return [];
    const gapMergeBytes = opts.gapMergeBytes ?? DEFAULT_GAP_MERGE_BYTES;
    const maxRanges = opts.maxRanges ?? this.maxParallelRanges;
    const waveRttBytes = opts.waveRttBytes ?? DEFAULT_WAVE_RTT_BYTES;
    const perRequestBytes = opts.perRequestBytes ?? null;
    let maxSingleSpan = 0;
    for (const s of spans) {
      if (s.end > s.start && s.end - s.start > maxSingleSpan) {
        maxSingleSpan = s.end - s.start;
      }
    }
    const maxSpanBytes =
      opts.maxSpanBytes === Infinity
        ? null
        : opts.maxSpanBytes !== undefined && opts.maxSpanBytes !== null
          ? opts.maxSpanBytes
          : Math.max(this.maxRangeBytes, maxSingleSpan);
    const maxBridgeBytes =
      opts.maxBridgeBytes === Infinity
        ? null
        : opts.maxBridgeBytes !== undefined && opts.maxBridgeBytes !== null
          ? opts.maxBridgeBytes
          : this.maxBridgeBytes;
    const maxRequests = opts.maxRequests ?? Math.max(1, this.remainingSubrequests());

    if (this.wasm && typeof this.wasm.coalesceByteRangesDpWasm === "function") {
      const flat = new Float64Array(spans.length * 2);
      for (let i = 0; i < spans.length; i++) {
        flat[i * 2] = spans[i].start;
        flat[i * 2 + 1] = spans[i].end;
      }
      const res = this.wasm.coalesceByteRangesDpWasm(
        flat,
        gapMergeBytes,
        maxRanges,
        waveRttBytes,
        perRequestBytes ?? undefined,
        maxSpanBytes ?? undefined,
        maxBridgeBytes ?? undefined,
        maxRequests,
      );
      const out = new Array(res.length / 2);
      for (let i = 0; i < out.length; i++) {
        out[i] = { start: res[i * 2], end: res[i * 2 + 1] };
      }
      return out;
    }

    return coalesceByteRangesDpJs(spans, {
      gapMergeBytes,
      maxRanges,
      waveRttBytes,
      perRequestBytes: perRequestBytes ?? 0,
      maxSpanBytes,
      maxBridgeBytes,
      maxRequests,
    });
  }

  /**
   * Reads a complete small pinned object (manifest or compact metadata) via R2 binding.
   */
  async getWholeBytes(key, assetMeta = null) {
    if (assetMeta && typeof assetMeta.nbytes === "number" && assetMeta.nbytes > this.maxMetaBytes) {
      throw new Error(
        `Whole GET '${key}' exceeds maxMetaBytes (${assetMeta.nbytes} B > ${this.maxMetaBytes} B)`,
      );
    }
    this._consumeSubrequest(`whole GET ${key}`);
    this.stats.wholeGets += 1;
    const obj = await this.bucket.get(key);
    if (!obj) {
      throw new Error(`Missing R2 object '${key}'`);
    }
    try {
      this._assertNoContentEncoding(obj, key);
      if (typeof obj.size === "number" && obj.size > this.maxMetaBytes) {
        throw new Error(
          `Whole GET '${key}' exceeds maxMetaBytes (${obj.size} B > ${this.maxMetaBytes} B)`,
        );
      }
      this._verifyObjectIdentity(obj, key, assetMeta);
    } catch (err) {
      await cancelBodySafe(obj);
      throw err;
    }
    const ab = await obj.arrayBuffer();
    const bytes = new Uint8Array(ab);
    if (bytes.byteLength > this.maxMetaBytes) {
      throw new Error(
        `Whole GET '${key}' body exceeds maxMetaBytes (${bytes.byteLength} B > ${this.maxMetaBytes} B)`,
      );
    }
    this.stats.bytesRead += bytes.byteLength;
    if (assetMeta && typeof assetMeta.nbytes === "number" && bytes.byteLength !== assetMeta.nbytes) {
      throw new Error(
        `Length mismatch for '${key}': expected ${assetMeta.nbytes} B, got ${bytes.byteLength} B`,
      );
    }
    if (this.verifyMetaSha256 && assetMeta) {
      const hasShaField =
        Object.prototype.hasOwnProperty.call(assetMeta, "sha256") && assetMeta.sha256 != null;
      const expSha = hasShaField
        ? normalizeHexSha256(assetMeta.sha256)
        : normalizeHexSha256(assetMeta.etag);
      if (hasShaField && !expSha) {
        throw new Error(`Malformed manifest sha256 digest for '${key}'`);
      }
      if (expSha) {
        const gotSha = await sha256Hex(bytes);
        if (gotSha !== expSha) {
          throw new Error(`SHA-256 mismatch for '${key}': expected ${expSha}, got ${gotSha}`);
        }
      }
    }
    return bytes;
  }

  /**
   * Reads an exact half-open byte range `[start, end)` from R2 via native binding.
   */
  async getRangeBytes(key, start, end, assetMeta = null) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      throw new RangeError(`Invalid byte range [${start}, ${end}) for '${key}'`);
    }
    if (this.enablePageCache && this.cache && assetMeta) {
      return this._getRangeWithPageCache(key, start, end, assetMeta);
    }
    return this._fetchRangeDirectNoCache(key, start, end, assetMeta, false);
  }

  async _getRangeWithPageCache(key, start, end, assetMeta) {
    const hasShaField =
      Object.prototype.hasOwnProperty.call(assetMeta, "sha256") && assetMeta.sha256 != null;
    const shaTag = hasShaField
      ? normalizeHexSha256(assetMeta.sha256)
      : normalizeHexSha256(assetMeta.etag);
    if (hasShaField && !shaTag) {
      throw new Error(`Malformed manifest sha256 digest for '${key}'`);
    }
    const tag = shaTag ?? normalizeStrongEtag(assetMeta.httpEtag ?? assetMeta.etag);
    if (!tag) {
      return this._fetchRangeDirectNoCache(key, start, end, assetMeta, false);
    }
    const pageBytes = this.pageCacheBytes;
    const firstPage = Math.floor(start / pageBytes);
    const lastPage = Math.floor((end - 1) / pageBytes);
    const totalSize = typeof assetMeta.nbytes === "number" ? assetMeta.nbytes : null;
    const out = new Uint8Array(end - start);
    const missing = [];

    for (let p = firstPage; p <= lastPage; p++) {
      this._consumeSubrequest(`cache match ${key}[page ${p}]`, "cacheMatch");
      const cacheUrl = `${this.cacheKeyOrigin}/${encodeURIComponent(key)}/${encodeURIComponent(tag)}/${pageBytes}/${p}`;
      const hit = await this.cache.match(new Request(cacheUrl));
      if (hit && hit.status === 200) {
        this.stats.cacheHits += 1;
        const pageBuf = new Uint8Array(await hit.arrayBuffer());
        copyPageOverlap(pageBuf, p * pageBytes, start, end, out);
      } else {
        if (hit) await cancelBodySafe(hit);
        this.stats.cacheMisses += 1;
        missing.push(p);
      }
    }

    if (missing.length > 0) {
      const missSpans = missing.map((p) => {
        const ps = p * pageBytes;
        const pe = totalSize !== null ? Math.min(totalSize, ps + pageBytes) : ps + pageBytes;
        return { start: ps, end: pe };
      });
      const coalesced = this.coalesce(missSpans, { gapMergeBytes: 1, maxRanges: this.maxParallelRanges });
      const fetched = await Promise.all(
        coalesced.map((r) =>
          this._fetchRangeDirectNoCache(key, r.start, r.end, assetMeta, totalSize === null),
        ),
      );
      for (const p of missing) {
        const ps = p * pageBytes;
        const peNominal = totalSize !== null ? Math.min(totalSize, ps + pageBytes) : ps + pageBytes;
        const pageSlice = extractSubrangeAllowTail(coalesced, fetched, ps, peNominal, totalSize === null);
        copyPageOverlap(pageSlice, ps, start, end, out);
        if (this.cachePutCount < this.maxCachePages && this.remainingSubrequests() > 0) {
          this._consumeSubrequest(`cache put ${key}[page ${p}]`, "cachePut");
          this.cachePutCount += 1;
          this.stats.cachePuts += 1;
          const cacheUrl = `${this.cacheKeyOrigin}/${encodeURIComponent(key)}/${encodeURIComponent(tag)}/${pageBytes}/${p}`;
          const respEtag = isStrongEtag(assetMeta.httpEtag ?? assetMeta.etag)
            ? (assetMeta.httpEtag ?? assetMeta.etag)
            : `"sha256:${shaTag ?? tag}"`;
          // Always store synthetic 200 OK (never 206 Partial Content) for caches.default.
          const resp = new Response(pageSlice, {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "Cache-Control": "public, max-age=3600, immutable",
              ETag: respEtag,
            },
          });
          const putPromise = this.cache.put(new Request(cacheUrl), resp);
          if (this.ctx && typeof this.ctx.waitUntil === "function") {
            this.ctx.waitUntil(putPromise);
          } else {
            await putPromise;
          }
        }
      }
    }
    return out;
  }

  /**
   * Reads an exact half-open byte range `[start, end)` from R2 along with the object's total size.
   * Bypasses page caching so callers needing exact EOF verification get authoritative `obj.size`.
   * Set `allowTailClamp: true` for small-file header probes where total size is unknown.
   */
  async getRangeBytesWithSize(
    key,
    start,
    end,
    assetMeta = null,
    { allowTailClamp = false } = {},
  ) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      throw new RangeError(`Invalid byte range [${start}, ${end}) for '${key}'`);
    }
    return this._fetchRangeDirectNoCacheWithSize(
      key,
      start,
      end,
      assetMeta,
      allowTailClamp === true,
    );
  }

  async _fetchRangeDirectNoCache(key, start, end, assetMeta, allowTailClamp) {
    const { bytes } = await this._fetchRangeDirectNoCacheWithSize(
      key,
      start,
      end,
      assetMeta,
      allowTailClamp,
    );
    return bytes;
  }

  async _fetchRangeDirectNoCacheWithSize(key, start, end, assetMeta, allowTailClamp) {
    const length = end - start;
    if (length > this.maxRangeBytes) {
      throw new Error(
        `Range GET '${key}' [${start}, ${end}) (${length} B) exceeds maxRangeBytes (${this.maxRangeBytes} B)`,
      );
    }
    this._consumeSubrequest(`range GET ${key}[${start},${end})`);
    this.stats.rangeGets += 1;
    const obj = await this.bucket.get(key, { range: { offset: start, length } });
    if (!obj) {
      throw new Error(`Missing R2 object '${key}' for range [${start}, ${end})`);
    }
    try {
      this._assertNoContentEncoding(obj, key);
      this._verifyObjectIdentity(obj, key, assetMeta);
    } catch (err) {
      await cancelBodySafe(obj);
      throw err;
    }
    const size = typeof obj.size === "number" ? obj.size : null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const expectedLen =
      allowTailClamp && size !== null
        ? Math.max(0, Math.min(end, size) - start)
        : length;
    if (bytes.byteLength !== expectedLen) {
      throw new Error(
        `Short R2 range read for '${key}' [${start}, ${end}): expected ${expectedLen} B, got ${bytes.byteLength} B`,
      );
    }
    this.stats.bytesRead += bytes.byteLength;
    return { bytes, size };
  }

  /**
   * Fetches multiple requested spans using DP coalescing and returns exact sliced
   * payloads in the caller's original span order.
   */
  async fetchCoalescedSpans(key, spans, assetMeta = null, coalesceOpts = {}) {
    if (!spans || spans.length === 0) return [];
    const nonEmpty = spans.filter((s) => s.end > s.start);
    if (nonEmpty.length === 0) return spans.map(() => new Uint8Array(0));
    const coalesced = this.coalesce(nonEmpty, coalesceOpts);
    const buffers = await Promise.all(
      coalesced.map((r) => this.getRangeBytes(key, r.start, r.end, assetMeta)),
    );
    return spans.map((s) => {
      if (s.end <= s.start) return new Uint8Array(0);
      return extractSubrangeAllowTail(coalesced, buffers, s.start, s.end, false);
    });
  }
}

function copyPageOverlap(pageBuf, pageStart, reqStart, reqEnd, out) {
  const ovStart = Math.max(pageStart, reqStart);
  const ovEnd = Math.min(pageStart + pageBuf.byteLength, reqEnd);
  if (ovEnd <= ovStart) return;
  out.set(pageBuf.subarray(ovStart - pageStart, ovEnd - pageStart), ovStart - reqStart);
}

function extractSubrangeAllowTail(coalescedRanges, buffers, start, end, allowTail) {
  for (let i = 0; i < coalescedRanges.length; i++) {
    const r = coalescedRanges[i];
    const actualEnd = r.start + buffers[i].byteLength;
    if (start >= r.start && end <= actualEnd) {
      const off = start - r.start;
      return buffers[i].subarray(off, off + (end - start));
    }
    if (allowTail && start >= r.start && start < actualEnd && end > actualEnd) {
      return buffers[i].subarray(start - r.start, buffers[i].byteLength);
    }
  }
  throw new Error(`Span [${start}, ${end}) not contained in any coalesced range`);
}
