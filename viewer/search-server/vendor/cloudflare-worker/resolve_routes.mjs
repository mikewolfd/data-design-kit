/**
 * Pure ESM Cloudflare Worker handler for DDK exact-key resolution (`POST /{catalog}/resolve`).
 *
 * Uses landed `FSEK0002` (`ExactKeyV2RangeHandle`) + `FSTX0001` payload hydration over
 * `R2RangeTransport`, WebCrypto `sha256_be_u32_mod` shard routing, ref-counted bounded
 * metadata LRU (`maxMetaEntries = 12`), and timestamp single-flight coalescing (never
 * caching unresolved `fetch()` / R2 `Promise`s across requests).
 */

import { parseTextMeta } from "../vpack-webgpu/container.js";
import {
  decodeTextFramePayload,
  inflateDeflateRawZdict,
  stripAndVerifyInlineFrameCrc32,
} from "../vpack-webgpu/range_client.js";
import {
  DEFAULT_MAX_BRIDGE_BYTES,
  DEFAULT_MAX_RANGE_BYTES,
  DEFAULT_MAX_SUBREQUESTS,
  R2RangeTransport,
} from "./r2_range_transport.mjs";
import { parseStrictJsonBytes } from "./strict_json.mjs";

export const DDK_SCHEMA_VERSION = "ddk-search-graph-v2";
export const DEFAULT_MAX_META_ENTRIES = 12;
export const DEFAULT_MAX_FRAME_INFLATE_BYTES = 4 * 1024 * 1024;
export const MAX_RESOLVE_LIMIT = 50;

const KEY_ENCODINGS = new Set(["raw", "at", "hex", "colon"]);
const RAW_SEQ_SEP = "\x1f";
const SINGLE_FLIGHT_STALE_MS = 10_000;
const SINGLE_FLIGHT_MAX_WAIT_MS = 5_000;
const UTF8_ENCODER = new TextEncoder();

/**
 * Structured HTTP error aligned with `ddk-search-graph-v2` `error_envelopes`
 * and `ddk-w1b-viewer/viewer/search-server/serve.ts` `.problem` mapping.
 */
export class DdkWireError extends Error {
  constructor(status, code, problem, message) {
    super(message);
    this.name = "DdkWireError";
    this.status = status;
    this.code = code;
    this.problem = problem;
  }

  toEnvelope() {
    return {
      problem: this.problem,
      code: this.code,
      status: this.status,
      message: this.message,
    };
  }
}

export function isSubrequestBudgetError(err) {
  if (err instanceof DdkWireError && (err.status === 504 || err.problem === "interrupted")) {
    return true;
  }
  const msg = err?.message || String(err || "");
  return /subrequest budget exhausted|maxRequests=\d+ cannot be satisfied/i.test(msg);
}

export function ddkErrorResponse(err) {
  if (err instanceof DdkWireError) {
    return new Response(JSON.stringify(err.toEnvelope()), {
      status: err.status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  if (isSubrequestBudgetError(err)) {
    return ddkErrorResponse(
      new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "The index request exceeded its bounded latency or subrequest budget.",
      ),
    );
  }
  return ddkErrorResponse(
    new DdkWireError(
      503,
      "search_unavailable",
      "broken",
      "The index worker failed to answer the request.",
    ),
  );
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function freeHandleSafe(handle) {
  if (handle && typeof handle.free === "function") {
    try {
      handle.free();
    } catch {
      // Ignore double-free errors during teardown.
    }
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

/**
 * Matches Python `ddk.index_ports._exact_component_text` verbatim.
 */
export function exactComponentText(value) {
  if (value instanceof Uint8Array) {
    return bytesToHex(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "boolean" || value === null || value === undefined) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Boolean, null, or undefined values cannot be used as exact keys.",
    );
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Numeric exact keys must be safe whole integers.",
      );
    }
    return String(value);
  }
  if (typeof value === "string") {
    return value;
  }
  throw new DdkWireError(
    400,
    "invalid_search_request",
    "question",
    "Exact keys must be text, whole numbers, dates, or bytes.",
  );
}

/**
 * Encodes a sequence of key components matching `ddk.index_ports.canonical_encode_key` verbatim.
 */
export function canonicalEncodeKey(values, encoding = "raw") {
  if (!KEY_ENCODINGS.has(encoding)) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `Unsupported keyEncoding '${encoding}'.`,
    );
  }
  if (!Array.isArray(values) || values.length === 0) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Expected a non-empty array of key component values.",
    );
  }
  const parts = values.map((item) => exactComponentText(item));
  if (encoding === "raw") {
    if (parts.length !== 1) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Encoding 'raw' supports single-column keys only; use 'colon' or 'at'.",
      );
    }
    return parts[0];
  }
  if (encoding === "hex") {
    if (parts.length !== 1) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Encoding 'hex' supports single-column keys only; use 'colon' or 'at'.",
      );
    }
    const first = values[0];
    if (first instanceof Uint8Array) {
      return bytesToHex(first);
    }
    return bytesToHex(UTF8_ENCODER.encode(parts[0]));
  }
  const delimiter = encoding === "at" ? "@" : ":";
  if (parts.length > 1 && parts.some((part) => part.includes(delimiter))) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `Composite key component contains delimiter '${delimiter}' under encoding '${encoding}'.`,
    );
  }
  return parts.join(delimiter);
}

/**
 * Routes a canonical lookup key via WebCrypto `SHA-256` big-endian u32 prefix mod `shardCount`.
 */
export async function exactKeyShardId(canonicalKey, shardCount) {
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "hashShardCount must be >= 1.",
    );
  }
  if (shardCount === 1) return 0;
  const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(String(canonicalKey)));
  const view = new DataView(digest);
  return view.getUint32(0, false) % shardCount;
}

function normalizeFullKey(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function compactFullKey(text) {
  return normalizeFullKey(text).replace(/-/g, "");
}

function normalizeSha256Hex(raw) {
  if (typeof raw !== "string") return null;
  const m = /^(?:"?sha256:([0-9a-f]{64})"?|([0-9a-f]{64}))$/i.exec(raw.trim());
  return m ? (m[1] || m[2]).toLowerCase() : null;
}

export function resolveAssetKey(prefix, url) {
  if (!prefix) return url;
  const cleanPrefix = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const cleanUrl = url.startsWith("/") ? url.slice(1) : url;
  return `${cleanPrefix}/${cleanUrl}`;
}

export function joinPrefixFromManifestKey(manifestKey) {
  if (typeof manifestKey !== "string") return "";
  const slash = manifestKey.lastIndexOf("/");
  return slash < 0 ? "" : manifestKey.slice(0, slash);
}

/**
 * Ref-counted bounded LRU cache using timestamp single-flight coalescing.
 * Never stores unresolved `fetch()` / R2 `Promise`s across requests (`IoContext` safe).
 */
export function createBoundedMetaLru({ maxEntries = DEFAULT_MAX_META_ENTRIES, onEvict = null } = {}) {
  const cap = Math.max(1, maxEntries);
  const cache = new Map();
  const inFlight = new Map();
  let nextId = 1;
  let evictionCount = 0;

  function retain(entry) {
    entry.refs += 1;
    let released = false;
    return {
      value: entry.value,
      release() {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.evicted && entry.refs === 0 && typeof onEvict === "function") {
          onEvict(entry.value);
        }
      },
    };
  }

  function get(key) {
    if (!cache.has(key)) return null;
    const entry = cache.get(key);
    cache.delete(key);
    cache.set(key, entry);
    return retain(entry);
  }

  function put(key, value) {
    if (cache.has(key)) {
      if (typeof onEvict === "function") onEvict(value);
      return get(key);
    }
    while (cache.size >= cap) {
      const oldestKey = cache.keys().next().value;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      oldest.evicted = true;
      evictionCount += 1;
      if (oldest.refs === 0 && typeof onEvict === "function") {
        onEvict(oldest.value);
      }
    }
    const entry = { value, refs: 0, evicted: false };
    cache.set(key, entry);
    return retain(entry);
  }

  async function getOrLoad(key, loadFn) {
    const direct = get(key);
    if (direct) return direct;

    let waitedMs = 0;
    while (true) {
      const cur = inFlight.get(key);
      if (cur !== undefined) {
        const age = Date.now() - cur.startedAt;
        if (age < SINGLE_FLIGHT_STALE_MS && waitedMs < SINGLE_FLIGHT_MAX_WAIT_MS) {
          await sleepMs(10);
          waitedMs += 10;
          const retry = get(key);
          if (retry) return retry;
          continue;
        }
      }
      break;
    }

    const token = { id: nextId++, startedAt: Date.now() };
    inFlight.set(key, token);
    try {
      const value = await loadFn();
      return put(key, value);
    } finally {
      if (inFlight.get(key)?.id === token.id) {
        inFlight.delete(key);
      }
    }
  }

  return {
    get,
    put,
    getOrLoad,
    stats() {
      return {
        size: cache.size,
        maxEntries: cap,
        evictions: evictionCount,
        keys: Array.from(cache.keys()),
      };
    },
    clear() {
      for (const entry of cache.values()) {
        entry.evicted = true;
        if (entry.refs === 0 && typeof onEvict === "function") {
          onEvict(entry.value);
        }
      }
      cache.clear();
    },
  };
}

function packPayloads(buffers) {
  let total = 0;
  for (const b of buffers) total += b.byteLength;
  const offsets = new Uint32Array(buffers.length + 1);
  const payloads = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < buffers.length; i++) {
    offsets[i] = pos;
    payloads.set(buffers[i], pos);
    pos += buffers[i].byteLength;
  }
  offsets[buffers.length] = pos;
  return { offsets, payloads };
}

/**
 * Resolves `FSEK0002` pins over `R2RangeTransport` using an already-loaded `ExactKeyV2RangeHandle`.
 */
export async function lookupFsek2Docs(bundle, queryKey, scope, transport, policy = {}) {
  if (!bundle?.exactV2Engine || !bundle?.exactV2Meta) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      "The configured engine requires ExactKeyV2RangeHandle for FSEK0002 lookups.",
    );
  }
  const plan1Str = bundle.exactV2Engine.planLookupRangesJson(queryKey, scope ?? undefined);
  const plan1 = JSON.parse(plan1Str);
  const pageList = (plan1.pageRanges || []).filter((r) => r.end > r.start);
  if (plan1.hit === false || pageList.length === 0) {
    return { pins: [], exactPageGets: 0, exactOverflowGets: 0, degraded: false };
  }

  const pageSize = bundle.exactV2Meta.pageBytes;
  const pagesAsset = bundle.assets.exactKeysV2Pages;
  const pagesKey = resolveAssetKey(bundle.prefix, pagesAsset.url);
  const pageCap = Math.max(0, policy.maxRequests ?? transport.remainingSubrequests());
  if (pageCap <= 0) {
    throw new DdkWireError(
      504,
      "search_interrupted",
      "interrupted",
      "Subrequest budget exhausted before FSEK0002 page read.",
    );
  }
  if (typeof transport.coalesce === "function") {
    const coalescedPages = transport.coalesce(pageList, { ...policy, maxRequests: pageCap });
    if (coalescedPages.length > pageCap) {
      throw new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "FSEK0002 page reads exceed remaining subrequest budget.",
      );
    }
  }
  const beforePages = transport.stats.rangeGets;
  let pageBufs;
  try {
    pageBufs = await transport.fetchCoalescedSpans(pagesKey, pageList, pagesAsset, {
      ...policy,
      maxRequests: pageCap,
    });
  } catch (err) {
    if (isSubrequestBudgetError(err)) {
      throw new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "Subrequest budget exhausted during FSEK0002 page read.",
      );
    }
    throw err;
  }
  const exactPageGets = transport.stats.rangeGets - beforePages;

  const pageMap = new Map();
  for (let i = 0; i < pageList.length; i++) {
    const buf = pageBufs[i];
    if (!buf || buf.byteLength !== pageSize) {
      throw new Error(`FSEK0002 short page read for pageId=${pageList[i].pageId}`);
    }
    pageMap.set(pageList[i].pageId, buf);
  }
  const ids = Uint32Array.from(Array.from(pageMap.keys()).sort((a, b) => a - b));
  const packedPages = new Uint8Array(ids.length * pageSize);
  ids.forEach((pid, i) => packedPages.set(pageMap.get(pid), i * pageSize));

  const follow = JSON.parse(bundle.exactV2Engine.planFollowupRangesJson(plan1Str, ids, packedPages));
  const extRanges = (follow.extRanges || []).filter((r) => r.end > r.start);
  const extEntries = [];
  let exactOverflowGets = 0;
  if (follow.needsExt && extRanges.length > 0) {
    const extAsset = bundle.assets.exactKeysV2Ext;
    if (!extAsset) {
      throw new Error("FSEK0002 external pointer requested without assets.exactKeysV2Ext");
    }
    const extCap = Math.max(0, transport.remainingSubrequests());
    if (extCap <= 0) {
      throw new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "Subrequest budget exhausted before FSEK0002 overflow read.",
      );
    }
    const extKey = resolveAssetKey(bundle.prefix, extAsset.url);
    const beforeExt = transport.stats.rangeGets;
    let extBufs;
    try {
      extBufs = await transport.fetchCoalescedSpans(extKey, extRanges, extAsset, {
        ...policy,
        maxRequests: extCap,
      });
    } catch (err) {
      if (isSubrequestBudgetError(err)) {
        throw new DdkWireError(
          504,
          "search_interrupted",
          "interrupted",
          "Subrequest budget exhausted during FSEK0002 overflow read.",
        );
      }
      throw err;
    }
    exactOverflowGets = transport.stats.rangeGets - beforeExt;
    for (let i = 0; i < extRanges.length; i++) {
      extEntries.push({ start: extRanges[i].start, buf: extBufs[i] });
    }
  }
  extEntries.sort((a, b) => a.start - b.start);
  const extStarts = Float64Array.from(extEntries.map((x) => x.start));
  const extPacked = packPayloads(extEntries.map((x) => x.buf));

  const res = JSON.parse(
    bundle.exactV2Engine.resolveFromSlicesJson(
      queryKey,
      scope ?? undefined,
      ids,
      packedPages,
      extStarts,
      extPacked.offsets,
      extPacked.payloads,
    ),
  );
  return {
    pins: Array.isArray(res.pins) ? res.pins : [],
    exactPageGets,
    exactOverflowGets,
    degraded: false,
  };
}

/**
 * Hydrates `FSTX0001` JSON document strings in one coalesced Range GET wave.
 */
export async function hydrateFstxDocs(
  bundle,
  docIds,
  transport,
  { maxFrameInflateBytes = DEFAULT_MAX_FRAME_INFLATE_BYTES, gapMergeBytes = 4096 } = {},
) {
  if (!bundle?.textMeta || !Array.isArray(docIds) || docIds.length === 0) {
    return { texts: (docIds || []).map(() => null), payloadGets: 0, degraded: false };
  }
  const textMeta = bundle.textMeta;
  const framesAsset = bundle.assets.textFrames;
  const framesKey = resolveAssetKey(bundle.prefix, framesAsset.url);
  const locs = docIds.map((id) => textMeta.docInternalLocation(id));
  const uniqueFrames = new Map();
  for (const loc of locs) {
    if (!uniqueFrames.has(loc.frameIdx)) {
      uniqueFrames.set(loc.frameIdx, {
        frameIdx: loc.frameIdx,
        expectedFrameDocs: loc.expectedFrameDocs,
      });
    }
  }
  const frameEntries = Array.from(uniqueFrames.values());
  const spans = frameEntries.map((fe) => textMeta.frameByteRange(fe.frameIdx));
  const rem = transport.remainingSubrequests();
  if (rem <= 0) {
    return { texts: docIds.map(() => null), payloadGets: 0, degraded: true };
  }
  const beforeGets = transport.stats.rangeGets;
  let frameBufs;
  try {
    frameBufs = await transport.fetchCoalescedSpans(framesKey, spans, framesAsset, {
      gapMergeBytes,
      maxRequests: rem,
    });
  } catch (err) {
    if (isSubrequestBudgetError(err)) {
      return { texts: docIds.map(() => null), payloadGets: transport.stats.rangeGets - beforeGets, degraded: true };
    }
    throw err;
  }
  const payloadGets = transport.stats.rangeGets - beforeGets;
  const decodedFrames = new Map();
  for (let i = 0; i < frameEntries.length; i++) {
    const fe = frameEntries[i];
    let comp = frameBufs[i];
    if (textMeta.frameChecksum === "crc32_inline") {
      comp = stripAndVerifyInlineFrameCrc32(comp, fe.frameIdx);
    }
    const raw = await inflateDeflateRawZdict(
      comp,
      textMeta.storedBlockPrefix,
      textMeta.dictBytes,
      maxFrameInflateBytes,
    );
    decodedFrames.set(fe.frameIdx, decodeTextFramePayload(raw, fe.expectedFrameDocs));
  }
  return {
    texts: locs.map((loc) => decodedFrames.get(loc.frameIdx)?.[loc.slot] ?? null),
    payloadGets,
    degraded: false,
  };
}

function validateFsek2Meta(meta, assets) {
  if (!Number.isSafeInteger(meta.pageBytes) || meta.pageBytes !== 4096) {
    throw new Error(`exact_keys_v2 invalid pageBytes=${String(meta.pageBytes)}`);
  }
  if (
    assets.exactKeysV2Pages?.nbytes !== undefined &&
    assets.exactKeysV2Pages.nbytes !== meta.pagesBytes
  ) {
    throw new Error(
      `exact_keys_v2 pagesBytes mismatch: ${meta.pagesBytes} != ${assets.exactKeysV2Pages.nbytes}`,
    );
  }
  const declaredPagesSha = normalizeSha256Hex(assets.exactKeysV2Pages?.sha256);
  if (declaredPagesSha && declaredPagesSha !== meta.pagesSha256) {
    throw new Error("exact_keys_v2 pagesSha256 mismatch");
  }
  if (meta.extBytes > 0) {
    if (!assets.exactKeysV2Ext) {
      throw new Error("exact_keys_v2 declares extBytes > 0 without assets.exactKeysV2Ext");
    }
    const declaredExtSha = normalizeSha256Hex(assets.exactKeysV2Ext?.sha256);
    if (declaredExtSha && declaredExtSha !== meta.extSha256) {
      throw new Error("exact_keys_v2 extSha256 mismatch");
    }
  }
}

export async function loadFsek2AndTextBundle(prefix, assets, keyFormat, transport, wasm) {
  if (!wasm?.ExactKeyV2RangeHandle?.fromMetaBytes) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      "The configured engine requires ExactKeyV2RangeHandle for exact key resolution.",
    );
  }
  const metaAsset = assets.exactKeysV2Meta;
  const textMetaAsset = assets.textMeta;
  if (!metaAsset || !assets.exactKeysV2Pages || !textMetaAsset || !assets.textFrames) {
    throw new DdkWireError(
      503,
      "search_unavailable",
      "broken",
      "Incomplete FSEK0002/FSTX0001 shard assets.",
    );
  }
  const [rawMeta, rawTextMeta] = await Promise.all([
    transport.getWholeBytes(resolveAssetKey(prefix, metaAsset.url), metaAsset),
    transport.getWholeBytes(resolveAssetKey(prefix, textMetaAsset.url), textMetaAsset),
  ]);
  const engine = wasm.ExactKeyV2RangeHandle.fromMetaBytes(rawMeta);
  try {
    const meta = JSON.parse(engine.metaJson());
    validateFsek2Meta(meta, assets);
    const textMeta = parseTextMeta(rawTextMeta);
    if (textMeta.numDocs !== meta.numDocs) {
      throw new Error(`FSTX0001 numDocs=${textMeta.numDocs} != FSEK0002 numDocs=${meta.numDocs}`);
    }
    return {
      prefix,
      assets,
      keyFormat: keyFormat || "direct_scoped",
      exactV2Engine: engine,
      exactV2Meta: meta,
      textMeta,
      numDocs: meta.numDocs,
    };
  } catch (err) {
    freeHandleSafe(engine);
    throw err;
  }
}

function freeFsek2Bundle(bundle) {
  if (bundle?.exactV2Engine) {
    freeHandleSafe(bundle.exactV2Engine);
    bundle.exactV2Engine = null;
  }
}

/**
 * Validates `indexName`, `fields`, and `keyEncoding` strictly (fail closed with 400).
 */
export function selectLookupIndex(table, body) {
  const indexes = Array.isArray(table.lookupIndexes) ? table.lookupIndexes : [];
  let byName = null;
  let byFields = null;
  if (body.indexName !== undefined) {
    if (typeof body.indexName !== "string" || !body.indexName) {
      throw new DdkWireError(400, "invalid_search_request", "question", "indexName must be a non-empty string.");
    }
    byName = indexes.find((ix) => ix.name === body.indexName) || null;
    if (!byName) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `Unknown indexName '${body.indexName}' for dataset '${table.dataset}'.`,
      );
    }
  }
  if (body.fields !== undefined) {
    if (!Array.isArray(body.fields) || body.fields.length === 0) {
      throw new DdkWireError(400, "invalid_search_request", "question", "fields must be a non-empty array.");
    }
    const joined = body.fields.join(RAW_SEQ_SEP);
    byFields =
      indexes.find((ix) => Array.isArray(ix.fields) && ix.fields.join(RAW_SEQ_SEP) === joined) || null;
    if (!byFields) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `Unknown lookup fields [${body.fields.join(", ")}] for dataset '${table.dataset}'.`,
      );
    }
  }
  if (byName && byFields && byName.name !== byFields.name) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `indexName '${byName.name}' conflicts with fields [${body.fields.join(", ")}].`,
    );
  }
  const chosen = byName || byFields || (indexes.length > 0 ? indexes[0] : null);
  if (!chosen) {
    throw new DdkWireError(400, "invalid_search_request", "question", "Missing lookupIndex definition.");
  }
  const declaredEnc = chosen.keyEncoding ?? "raw";
  if (body.keyEncoding !== undefined && body.keyEncoding !== declaredEnc) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `keyEncoding '${body.keyEncoding}' does not match index '${chosen.name}' encoding '${declaredEnc}'.`,
    );
  }
  return chosen;
}

function classifyFullKeyMatch(reqCanonicalKey, storedCanonicalKey, pinMatchKind) {
  if (typeof storedCanonicalKey !== "string") {
    return null;
  }
  if (storedCanonicalKey === reqCanonicalKey) {
    return "exact";
  }
  const reqNorm = normalizeFullKey(reqCanonicalKey);
  const storedNorm = normalizeFullKey(storedCanonicalKey);
  if (reqNorm && storedNorm === reqNorm) {
    return "normalized";
  }
  if (pinMatchKind === "compact") {
    const reqComp = compactFullKey(reqCanonicalKey);
    const storedComp = compactFullKey(storedCanonicalKey);
    if (reqComp && storedComp === reqComp) {
      return "compact";
    }
  }
  return null;
}

function formatTableMeta(manifest) {
  const { assets: _assets, ...rest } = manifest;
  return rest;
}

/**
 * Creates a modular exact-key resolve handler obeying `workerd` 128 MiB / 45-subrequest bounds.
 */
export function createResolveHandler(options = {}) {
  const wasm = options.wasm ?? null;
  const maxMetaEntries = Math.max(1, options.maxMetaEntries ?? DEFAULT_MAX_META_ENTRIES);
  const maxRangeBytes = options.maxRangeBytes ?? DEFAULT_MAX_RANGE_BYTES;
  const maxBridgeBytes = options.maxBridgeBytes ?? DEFAULT_MAX_BRIDGE_BYTES;
  const maxSubrequests = options.maxSubrequests ?? DEFAULT_MAX_SUBREQUESTS;
  const maxFrameInflateBytes = options.maxFrameInflateBytes ?? DEFAULT_MAX_FRAME_INFLATE_BYTES;

  const metaLru = createBoundedMetaLru({
    maxEntries: maxMetaEntries,
    onEvict: freeFsek2Bundle,
  });

  async function resolve({
    catalog,
    exactManifest,
    manifestPrefix = "",
    tableMeta = null,
    body,
    bucket,
    transport = null,
    ctx = null,
  }) {
    if (!isPlainObject(body)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Request body must be a JSON object.",
      );
    }
    if (!exactManifest || !isPlainObject(exactManifest)) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        "No exact-key index exists for the requested catalog or dataset.",
      );
    }
    const dataset = body.dataset ?? exactManifest.dataset;
    if (typeof dataset !== "string" || dataset !== exactManifest.dataset) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        `Dataset '${String(dataset)}' is not indexed in this exact-key manifest.`,
      );
    }
    const limit = body.limit === undefined ? 10 : body.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RESOLVE_LIMIT) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `limit must be an integer in 1..=${MAX_RESOLVE_LIMIT}.`,
      );
    }
    const idxSpec = selectLookupIndex(tableMeta || exactManifest, body);
    const keyEncoding = body.keyEncoding ?? idxSpec.keyEncoding ?? "raw";
    if (body.key === undefined || body.key === null) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Missing required 'key' parameter.",
      );
    }
    const keyList = Array.isArray(body.key) ? body.key : [body.key];
    const canonicalKey = canonicalEncodeKey(keyList, keyEncoding);

    const shardCount = Number.isSafeInteger(exactManifest.hashShardCount)
      ? exactManifest.hashShardCount
      : 1;
    const shardId = await exactKeyShardId(canonicalKey, shardCount);
    const shards = Array.isArray(exactManifest.shards) ? exactManifest.shards : [];
    const shard =
      shardCount > 1
        ? shards.find((s) => s.shardId === shardId)
        : shards[0] || (exactManifest.assets ? { shardId: 0, assets: exactManifest.assets, index: exactManifest.index, keyFormat: exactManifest.keyFormat, rows: exactManifest.rows, pinnedMetaBytes: exactManifest.pinnedMetaBytes } : null);

    const tableEntry = formatTableMeta({
      dataset: exactManifest.dataset,
      ...(exactManifest.datasetId ? { datasetId: exactManifest.datasetId } : {}),
      ...(exactManifest.versionId ? { versionId: exactManifest.versionId } : {}),
      key: Array.isArray(exactManifest.key) ? exactManifest.key : [],
      hashShardCount: tableMeta?.hashShardCount ?? shardCount,
      shardHashAlgorithm: exactManifest.shardHashAlgorithm || "sha256_be_u32_mod",
      shards: Array.isArray(tableMeta?.shards)
        ? tableMeta.shards
        : shards.map((s) => ({
            shardId: s.shardId,
            index: s.index,
            rows: s.rows,
            pinnedMetaBytes: s.pinnedMetaBytes,
          })),
      lookupIndexes: exactManifest.lookupIndexes || [],
      statusField: exactManifest.statusField ?? null,
      successorField: exactManifest.successorField ?? null,
      payloadFields: exactManifest.payloadFields || [],
      index: tableMeta?.index ?? shard?.index ?? exactManifest.index ?? "",
      rows: tableMeta?.rows ?? exactManifest.rows ?? 0,
    });

    if (!shard) {
      return {
        schema_version: DDK_SCHEMA_VERSION,
        catalog: catalog ?? exactManifest.catalog ?? "",
        tables: [tableEntry],
        matches: [],
        more: false,
        unread: false,
        rangeGets: { exactPage: 0, exactOverflow: 0, payload: 0, total: 0 },
      };
    }

    const ownedTransport =
      transport ??
      new R2RangeTransport(bucket, {
        ctx,
        wasm,
        maxSubrequests,
        maxRangeBytes,
        maxBridgeBytes,
      });

    const shardAssets = shard.assets || exactManifest.assets;
    const keyFormat = shard.keyFormat || exactManifest.keyFormat || "direct_scoped";
    const cacheKey = `${catalog || exactManifest.dataset}:exact:${manifestPrefix}:${exactManifest.dataset}:shard:${shardId}:${shard.index || ""}`;

    const lease = await metaLru.getOrLoad(cacheKey, () =>
      loadFsek2AndTextBundle(manifestPrefix, shardAssets, keyFormat, ownedTransport, wasm),
    );
    try {
      const fsekKey =
        keyFormat === "index_prefixed" ? `${idxSpec.name}${RAW_SEQ_SEP}${canonicalKey}` : canonicalKey;
      const fsekScope = keyFormat === "index_prefixed" ? undefined : idxSpec.name;

      const lookup = await lookupFsek2Docs(lease.value, fsekKey, fsekScope, ownedTransport, {
        maxRequests: ownedTransport.remainingSubrequests(),
      });

      const uniqueDocs = [];
      const seenDoc = new Set();
      const pinByDoc = new Map();
      for (const p of lookup.pins) {
        if (!seenDoc.has(p.docIdx)) {
          seenDoc.add(p.docIdx);
          uniqueDocs.push(p.docIdx);
          pinByDoc.set(p.docIdx, p);
        }
      }

      // Hydrate in bounded batches so high-cardinality alias collisions stop at limit + 1 matches.
      const candidateMatches = [];
      let payloadGets = 0;
      let degraded = Boolean(lookup.degraded);
      let cursor = 0;
      while (cursor < uniqueDocs.length && candidateMatches.length <= limit) {
        const batchSize = Math.max(1, limit + 1 - candidateMatches.length);
        const batchIds = uniqueDocs.slice(cursor, cursor + batchSize);
        cursor += batchIds.length;
        const hydrated = await hydrateFstxDocs(lease.value, batchIds, ownedTransport, {
          maxFrameInflateBytes,
        });
        payloadGets += hydrated.payloadGets;
        if (hydrated.degraded) {
          degraded = true;
          break;
        }
        for (let i = 0; i < batchIds.length; i++) {
          const raw = hydrated.texts[i];
          if (raw === null) continue;
          const parsed = JSON.parse(raw);
          if (parsed.indexName && parsed.indexName !== idxSpec.name) {
            continue;
          }
          const pin = pinByDoc.get(batchIds[i]);
          const matchKind = classifyFullKeyMatch(canonicalKey, parsed.canonicalKey, pin?.matchKind);
          if (matchKind === null) {
            continue;
          }
          if (body.strictExact === true && matchKind !== "exact") {
            continue;
          }
          candidateMatches.push({
            dataset: exactManifest.dataset,
            primaryKey: parsed.primaryKey === undefined ? null : parsed.primaryKey,
            matchedKey: Array.isArray(parsed.matchedKey) ? parsed.matchedKey : keyList,
            keyKind: parsed.keyKind || pin?.kind || "alias",
            exactMatchKind: matchKind,
            recordStatus: parsed.status || "active",
            ambiguous: Boolean(pin?.ambiguous),
            successorKey: parsed.successorKey === undefined ? null : parsed.successorKey,
            payload: isPlainObject(parsed.payload) ? parsed.payload : {},
          });
          if (candidateMatches.length > limit) break;
        }
      }

      if (candidateMatches.length > 1) {
        for (const m of candidateMatches) m.ambiguous = true;
      }
      const more = candidateMatches.length > limit;
      const matches = more ? candidateMatches.slice(0, limit) : candidateMatches;
      return {
        schema_version: DDK_SCHEMA_VERSION,
        catalog: catalog ?? exactManifest.catalog ?? "",
        tables: [tableEntry],
        matches,
        more,
        unread: degraded,
        rangeGets: {
          exactPage: lookup.exactPageGets,
          exactOverflow: lookup.exactOverflowGets,
          payload: payloadGets,
          total: lookup.exactPageGets + lookup.exactOverflowGets + payloadGets,
        },
      };
    } finally {
      lease.release();
    }
  }

  async function fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (request.method !== "POST") {
        throw new DdkWireError(
          400,
          "invalid_search_request",
          "question",
          "Resolve route requires POST.",
        );
      }
      const m = /^\/([^/]+)\/resolve\/?$/.exec(url.pathname);
      if (!m) {
        throw new DdkWireError(404, "search_not_indexed", "missing", "Route not found.");
      }
      const catalog = decodeURIComponent(m[1]);
      const body = await request.json();
      const bucket = env?.ROW_SEARCH_BUCKET ?? env?.SEARCH_BUCKET;
      if (!bucket) {
        throw new DdkWireError(
          503,
          "search_unavailable",
          "broken",
          "ROW_SEARCH_BUCKET/SEARCH_BUCKET binding is missing.",
        );
      }
      const transport = new R2RangeTransport(bucket, {
        ctx,
        wasm,
        maxSubrequests,
        maxRangeBytes,
        maxBridgeBytes,
      });
      const manifestKey =
        (typeof env?.EXACT_MANIFEST_KEY === "string" && env.EXACT_MANIFEST_KEY) ||
        `${catalog}/${body.dataset || ""}/exact_manifest.json`;
      const rawMan = await transport.getWholeBytes(manifestKey);
      const exactManifest = parseStrictJsonBytes(
        rawMan,
        "exact_manifest.json",
        (msg) => new DdkWireError(503, "search_unavailable", "broken", msg),
      );
      const result = await resolve({
        catalog,
        exactManifest,
        manifestPrefix: joinPrefixFromManifestKey(manifestKey),
        body,
        bucket,
        transport,
        ctx,
      });
      return jsonResponse(result);
    } catch (err) {
      return ddkErrorResponse(err);
    }
  }

  return {
    resolve,
    fetch,
    cacheStats: () => metaLru.stats(),
    clearCache: () => metaLru.clear(),
  };
}
