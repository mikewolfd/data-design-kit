/**
 * Zero-dependency Cloudflare Worker R2-Range hybrid retrieval runtime.
 *
 * Serves:
 *   - GET  /v1/health  — runtime/bundle health and budget summary
 *   - POST /v1/search  — lexical (FSBM0002/FSBM0003/FSHI0001) + dense (IVF-RSLM)
 *                        + hybrid (TMM+CC) + FacetSummary cluster pruning
 *                        + tombstones.bin + FSTX0001 DecompressionStream("deflate-raw")
 *   - POST /mcp        — JSON-RPC 2.0 (`2025-03-26`: `initialize`, `ping`, `tools/list`,
 *                        `tools/call`: `docs_health`, `search_docs`, `read_section`,
 *                        `202 Accepted` for notifications)
 *
 * No mutable request-scoped state is stored at module scope. Every invocation
 * constructs its own request-scoped `R2RangeTransport`, validates and caps JSON
 * request bodies (`<= 64 KiB`), frees uncached WASM handles in `finally`, and
 * never leaks internal error messages in HTTP `500` or JSON-RPC `-32603` replies.
 */

import {
  countTombstones,
  createPureJsFsbm2RangeEngine,
  decodeTieredDocBlock,
  decodeTieredTfBlock,
  ieeeCrc32,
  isDocTombstoned,
  parseHashInlineMeta,
  parseIvfRslmMeta,
  parseContainerHeader,
  parseSectionedContainer,
  parseSparseMeta,
  parseTextMeta,
  parseTombstonesBitset,
} from "../vpack-webgpu/container.js";
import {
  highlightDocumentUtf16,
  renderMarkedHtml,
  splitQueryTermsAndPhrases,
} from "../vpack-webgpu/highlight.js";
import {
  decodeTextFramePayload,
  inflateDeflateRawZdict,
  stripAndVerifyInlineFrameCrc32,
} from "../vpack-webgpu/range_client.js";
import {
  DEFAULT_GAP_MERGE_BYTES,
  DEFAULT_MAX_CACHE_PAGES,
  DEFAULT_MAX_PARALLEL_RANGES,
  DEFAULT_MAX_SUBREQUESTS,
  DEFAULT_PAGE_CACHE_BYTES,
  DEFAULT_WAVE_RTT_BYTES,
  R2RangeTransport,
  coalesceByteRangesDpJs,
  sha256Hex,
} from "./r2_range_transport.mjs";
import { createResolveHandler, isSubrequestBudgetError } from "./resolve_routes.mjs";
import {
  capMacroMcpPayload,
  createGraphHandler,
  parseStrictJsonBytes,
} from "./graph_routes.mjs";
import {
  VocabBudgetError,
  didYouMeanFromVocabSidecar,
  ensureVocabSidecarLoaded,
  resolveVocabSidecarAsset,
  suggestFromVocabSidecar,
} from "./fshi_vocab_sidecar.mjs";
import {
  PlaneBudgetError,
  PlaneInputError,
  buildDateRangeBitset,
  computeDateHistogram,
  enrichHitWithPageInfo,
  enrichSectionWithPageInfo,
  ensureDatePlaneLoaded,
  ensureExternalIdsLoaded,
  ensurePageOffsetsLoaded,
  findDocIdsByExternalIds,
  invertAllowToDenyBits,
  parseDateIntervalsParam,
  parseDateRangeParam,
  parseExternalIdsFilterParam,
  resolveExternalIds,
  resolveManifestPlaneAsset,
  resolvePageOffsets,
} from "./plane_extras.mjs";
import {
  inspectBundleMacroState,
  resolveBundleMacroContext,
} from "./macro_routes.mjs";
import {
  createExactV2ShardLru,
  hasMinCompactCodePoints,
  parseExactKeysV2ShardsManifest,
  selectExactV2Shard,
  validateFsek2EngineMeta,
} from "./exact_fsek2_shards.mjs";

const UNFILLED_ID = -1;
const UNFILLED_SCORE = -1e30;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_QUERY_CHARS = 4096;
const FIXED_POOL_SIZE = 100;
const AUTO_NPROBE_MAX_K = 10;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const SECTION_CHARS = 16_000;
const MAX_READER_QUERY_FIELDS = 12;
const VALID_GROUP_COLLAPSE_STAGES = new Set(["window_rollup", "edition_collapse"]);
const MAX_CURSOR_CHARS = 4096;
const CURSOR_VERSION = 1;
const DEFAULT_SNIPPET_CHARS = 240;
const MAX_SNIPPET_CHARS = 4096;
const HIGHLIGHT_MAX_SCAN_CHARS = 65_536;
const MAX_FACET_PREDICATES = 64;
const MAX_IDENTIFIER_CHARS = 1000;
const MAX_ROARING_RANGE_REQUESTS = 4;
const ROARING_HEADER_PROBE_BYTES = 65_536;
const MAX_ROARING_FILTER_FIELDS = 16;
const MAX_ROARING_FILTER_VALUES = 64;
const MAX_ROARING_FACET_FIELDS = 32;
const MAX_ROARING_LIMIT_PER_FIELD = 256;
const BOUNDED_ROAR_OVERSAMPLE_CAP = 4096;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_POOL_MODES = new Set(["fixed100", "exactTopK"]);
const QUERY_CACHE_ORIGIN = "https://query-cache.internal";
const QUERY_CACHE_TTL_SEC = 300;
const QUERY_VECTOR_CACHE_ORIGIN = "https://query-vec-cache.internal";
const QUERY_VECTOR_CACHE_TTL_SEC = 3600;
const MIN_SUBREQUESTS_FOR_VECTOR_CACHE = 6;
const DEFAULT_WORKERS_AI_TIMEOUT_MS = 800;
const MAX_WORKERS_AI_TIMEOUT_MS = 800;
const WORKER_PREFIX_MAX_TERMS = 8;
const WORKER_PREFIX_MAX_BYTES = 256 * 1024;
const WORKER_UNSORTED_PREFIX_MAX_GETS = 2;
const WORKER_PREFIX_MAX_SCAN = 4096;
const WORKER_PREFIX_MIN_CHARS = 3;
const WORKER_PREFIX_HIGHLIGHT_SUGGEST_LIMIT = 128;
const WORKER_PREFIX_HIGHLIGHT_FALLBACK_LIMIT = Math.min(WORKER_PREFIX_MAX_SCAN, 1024);
const WORKER_TYPO_MAX_CANDIDATES = 2048;
const WORKER_UNSORTED_TYPO_MAX_VOCAB = 50_000;
const WORKER_TYPO_MAX_EDIT = 2;
const WORKER_SUGGEST_MAX_LIMIT = 20;
const WORKER_SUGGEST_DEFAULT_LIMIT = 8;
const WORKER_SUGGEST_MAX_QUERY_CHARS = 128;
const VALID_TYPO_MODES = new Set(["suggest", "off", "rewrite"]);
const MIN_SUBREQUESTS_FOR_REWRITE_AUTO_EMBED = 8;
const MAX_EXCLUDE_TERMS = 8;
const MAX_EXCLUDE_TERM_CHARS = 128;
const MAX_EXPANDED_EXCLUDE_TERMS = 32;
const MAX_ACRONYM_RULES = 500;
const MAX_ACRONYM_KEY_CHARS = 128;
const MAX_ACRONYM_EXPANSION_CHARS = 256;
const ACRONYM_KEY_RE = /^[\p{Ll}\p{N}]+(?:-[\p{Ll}\p{N}]+)*$/u;
const OUTER_PUNCT_RE = /^[,;:?!()\[\]{}"'«»“”‘’]+|[,;:?!()\[\]{}"'«»“”‘’.]+$/gu;
const IDENT_INTERNAL_PUNCT_RE = /[-/_.]/;
const MAX_DATE_U16_PINNED_DOCS = 1_000_000;
const MAX_DATE_U16_BYTES = 64 * 1024 * 1024;
const MAX_GROUP_IDS_PINNED_DOCS = 1_000_000;
const GROUP_OVERSAMPLE_CAP = 400;
const MAX_GROUP_SUPPORT_LAMBDA = 0.15;
const VALID_COUNT_UNITS = new Set(["documents", "windows", "rows"]);
const DATE_U16_NULL_SENTINEL = 65535;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const MS_PER_DAY = 86_400_000;
const ISO_DATE_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LEXICAL_TOKEN_RE = /[\p{L}\p{N}]+/gu;
const EG2_MRL_DIMS = new Set([128, 256, 512]);
const WORKERS_AI_MODELS = Object.freeze({
  "@cf/google/embeddinggemma-2": Object.freeze({
    cfModel: "@cf/google/embeddinggemma-2",
    format: "openai",
    nativeDim: 768,
    mrlAllowed: true,
    requiredPooling: null,
    defaultQueryPrefix: "task: search result | query: ",
  }),
  "google/embeddinggemma-2": Object.freeze({
    cfModel: "@cf/google/embeddinggemma-2",
    format: "openai",
    nativeDim: 768,
    mrlAllowed: true,
    requiredPooling: null,
    defaultQueryPrefix: "task: search result | query: ",
  }),
  "embeddinggemma-2": Object.freeze({
    cfModel: "@cf/google/embeddinggemma-2",
    format: "openai",
    nativeDim: 768,
    mrlAllowed: true,
    requiredPooling: null,
    defaultQueryPrefix: "task: search result | query: ",
  }),
  "@cf/baai/bge-small-en-v1.5": Object.freeze({
    cfModel: "@cf/baai/bge-small-en-v1.5",
    format: "flat",
    nativeDim: 384,
    mrlAllowed: false,
    requiredPooling: "cls",
    defaultQueryPrefix: "Represent this sentence for searching relevant passages: ",
  }),
  "baai/bge-small-en-v1.5": Object.freeze({
    cfModel: "@cf/baai/bge-small-en-v1.5",
    format: "flat",
    nativeDim: 384,
    mrlAllowed: false,
    requiredPooling: "cls",
    defaultQueryPrefix: "Represent this sentence for searching relevant passages: ",
  }),
  "xenova/bge-small-en-v1.5": Object.freeze({
    cfModel: "@cf/baai/bge-small-en-v1.5",
    format: "flat",
    nativeDim: 384,
    mrlAllowed: false,
    requiredPooling: "cls",
    defaultQueryPrefix: "Represent this sentence for searching relevant passages: ",
  }),
  "fast-bge-small": Object.freeze({
    cfModel: "@cf/baai/bge-small-en-v1.5",
    format: "flat",
    nativeDim: 384,
    mrlAllowed: false,
    requiredPooling: "cls",
    defaultQueryPrefix: "Represent this sentence for searching relevant passages: ",
  }),
});
const ZERO_RESULT_QUERY_MAX_CHARS = 128;
const DEFAULT_RATE_LIMIT_RETRY_AFTER_SEC = 10;
const MAX_FRAME_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_INFLATE_CONCURRENCY = 4;
const DEFAULT_MAX_META_ENTRIES = 8;
const VALID_MODES = new Set(["lexical", "sparse", "dense", "hybrid"]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const POINTER_SCHEMA = "fast-search/archive-pointer";
const SEGMENT_MANIFEST_SCHEMA = "fast-search/segment-manifest";
const FEDERATION_MANIFEST_SCHEMA = "fast-search/federation-manifest";
const FEDERATION_MANIFEST_SCHEMA_VERSION = 1;
const MAX_FEDERATION_COLLECTIONS = 8;
const MIN_FEDERATION_WEIGHT = 0.01;
const MAX_FEDERATION_WEIGHT = 10.0;
const DEFAULT_POTAS_SKIP_HEAD_RANKS = 2;
const DEFAULT_TIGHT_POTAS_MIN_DEPTH = 64;
const DEFAULT_MAX_POTAS_CANDIDATE_DEPTH = 512;
const DEFAULT_FEDERATION_RRF_K = 60.0;
const DEFAULT_HYBRID_LEX_WEIGHT = 0.5;
const DEFAULT_HYBRID_DENSE_WEIGHT = 0.5;
const DEFAULT_POTAS_CONFIG = Object.freeze({
  tailMaxFrac: 0.10,
  nGrid: 24,
  skipHeadRanks: DEFAULT_POTAS_SKIP_HEAD_RANKS,
  slopeBounds: Object.freeze([0.25, 4.0]),
  slopeRidge: 12.0,
  robust: true,
});
const VALID_DENSE_SYNC_MODES = new Set(["auto", "raw", "hodge"]);
const VALID_HYBRID_FUSION_METHODS = new Set(["tmm_cc", "rrf"]);
const DATASET_ID_RE = /^[a-z][a-z0-9_-]{0,43}$/;
const SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const UNKNOWN_MODEL_NAMES = new Set(["", "dense"]);
const FED_TOP_KEYS = new Set(["schema", "schemaVersion", "corpora", "manifestId", "createdAt", "releaseId"]);
const FED_ENTRY_KEYS = new Set([
  "id",
  "uri",
  "manifestKey",
  "pointerKey",
  "url",
  "kind",
  "weight",
  "defaultInFederation",
  "vectorSpace",
  "vectorSpaceId",
  "encoderModel",
  "dim",
  "dimensions",
  "metric",
  "numDocs",
  "expectedPackId",
  "minReleaseSeq",
  "scope",
]);
const FED_VECTOR_SPACE_KEYS = new Set([
  "model",
  "dimensions",
  "metric",
  "queryPrefix",
  "pooling",
  "mrlTrained",
  "pcaProjection",
]);
const FED_SCOPE_KEYS = new Set([
  "source_id",
  "filters",
  "filters_all",
  "date_field",
  "search_fields",
  "query",
  "matching",
  "must",
]);
const HEX64_RE = /^[0-9a-f]{64}$/;
const SHA256_TAG_RE = /^(?:"sha256:([0-9a-f]{64})"|sha256:([0-9a-f]{64}))$/i;

class HttpError extends Error {
  constructor(status, publicMessage, allow = null, extraBody = null) {
    super(publicMessage);
    this.status = status;
    this.publicMessage = publicMessage;
    this.allow = allow;
    this.extraBody = extraBody;
  }
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function envBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "boolean") return val;
  const s = String(val).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  return fallback;
}

function envInt(val, fallback, minVal = 1, maxVal = Number.MAX_SAFE_INTEGER) {
  if (val === undefined || val === null || val === "" || typeof val === "boolean") return fallback;
  if (typeof val === "string" && val.trim() === "") return fallback;
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n < minVal || n > maxVal) return fallback;
  return n;
}

function normZero(x) {
  return x === 0 ? 0 : x;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function float32ArrayToHex(vec) {
  if (!vec) return null;
  const buf = new ArrayBuffer(vec.length * 4);
  const dv = new DataView(buf);
  for (let i = 0; i < vec.length; i++) {
    dv.setFloat32(i * 4, vec[i], true);
  }
  return bytesToHex(new Uint8Array(buf));
}

function canonicalizeJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? normZero(value) : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = canonicalizeJson(value[key]);
      }
    }
    return out;
  }
  return null;
}

async function sha256HexText(text) {
  const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(text));
  return bytesToHex(new Uint8Array(digest));
}

function utf8ToBase64Url(text) {
  const bytes = UTF8_ENCODER.encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToUtf8(b64u) {
  if (typeof b64u !== "string" || !b64u || !BASE64URL_RE.test(b64u)) {
    throw new HttpError(400, "Invalid cursor encoding");
  }
  const std = b64u.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (std.length % 4)) % 4;
  let bin;
  try {
    bin = atob(std + "=".repeat(padLen));
  } catch {
    throw new HttpError(400, "Invalid cursor encoding");
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw new HttpError(400, "Invalid cursor UTF-8 payload");
  }
}

function getBundlePackId(bundle) {
  if (typeof bundle?.releaseInfo?.packId === "string" && bundle.releaseInfo.packId) {
    return bundle.releaseInfo.packId;
  }
  if (typeof bundle?.manifest?.bundleId === "string" && bundle.manifest.bundleId) {
    return `bundle:${bundle.manifest.bundleId}`;
  }
  return `manifest:${String(bundle?.manifestKey ?? "unknown")}`;
}

function getSinglePackIds(bundle) {
  return [getBundlePackId(bundle)];
}

function getFederationPackIds(items) {
  return items
    .map(({ entry, lease }) => ({ id: entry.id, packId: getBundlePackId(lease.bundle) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((x) => `${x.id}=${x.packId}`);
}

async function computeQueryFingerprint({
  mode,
  query,
  queryVector = null,
  colVectors = null,
  filter = null,
  exactFilter = null,
  dateRange = null,
  externalIdsFilter = null,
  reqNprobe = 0,
  maxNprobe = 0,
  explicitMaxNprobe = null,
  sparseWeight = null,
  wLex = null,
  wDense = null,
  sparseMaxTerms = 64,
  sparseMaxDfFrac = 0.25,
  syncMode = null,
  fusionMethod = null,
  sizePriorGamma = null,
  minRawCosine = null,
  collections = null,
  manifestId = null,
  weights = null,
  poolMode = "fixed100",
  baseTopK = null,
  exclude = null,
  recencyDecay = null,
  acronymDigest = null,
  autoEmbed = false,
  autoEmbedCols = null,
  prefix = false,
  prefixActive = false,
  typoMode = "suggest",
  collapseGroups = false,
  groupSupportLambda = 0,
  groupCollapseStage = null,
}) {
  const vecHex = queryVector ? float32ArrayToHex(queryVector) : null;
  const colVecEntries = colVectors
    ? Array.from(colVectors.entries())
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([cid, vec]) => [cid, float32ArrayToHex(vec)])
    : null;
  const payload = canonicalizeJson({
    v: 1,
    mode,
    query,
    queryVectorHex: vecHex,
    queryVectorsHex: colVecEntries,
    filter: filter ?? null,
    ...(exactFilter?.active ? { exactFilter } : {}),
    ...(dateRange ? { dateRange } : {}),
    ...(externalIdsFilter ? { externalIdsFilter } : {}),
    nprobe: reqNprobe,
    maxNprobe,
    explicitMaxNprobe,
    sparseWeight,
    wLex,
    wDense,
    sparseMaxTerms,
    sparseMaxDfFrac,
    syncMode,
    fusionMethod,
    sizePriorGamma,
    minRawCosine,
    manifestId,
    collections: collections ? [...collections] : null,
    weights: weights ?? null,
    poolMode,
    baseTopK,
    exclude: exclude && exclude.length > 0 ? [...exclude].sort() : null,
    recencyDecay: recencyDecay
      ? {
          beta: normZero(recencyDecay.beta),
          halfLifeDays: recencyDecay.halfLifeDays,
          referenceDate: recencyDecay.referenceDate,
        }
      : null,
    acronymDigest: acronymDigest || null,
    autoEmbed: autoEmbed ? true : null,
    autoEmbedCols:
      Array.isArray(autoEmbedCols) && autoEmbedCols.length > 0
        ? [...autoEmbedCols].sort()
        : null,
    prefix: Boolean(prefix),
    prefixActive: Boolean(prefixActive),
    typoMode: typoMode ?? "suggest",
    collapseGroups: Boolean(collapseGroups),
    groupSupportLambda: normZero(groupSupportLambda),
    ...(groupCollapseStage ? { groupCollapseStage } : {}),
  });
  const digest = await sha256HexText(JSON.stringify(payload));
  return digest.slice(0, 16);
}

function encodeCursor({ packIds, tQuery, poolW, poolMode = "fixed100", baseTopK = null, after }) {
  return utf8ToBase64Url(
    JSON.stringify({
      v: CURSOR_VERSION,
      packIds,
      tQuery,
      poolW,
      poolMode,
      ...(poolMode === "exactTopK" && baseTopK !== null ? { baseTopK } : {}),
      after: [after[0], normZero(after[1]), normZero(after[2]), after[3], after[4]],
    }),
  );
}

function decodeCursorEnvelope(rawCursor) {
  if (typeof rawCursor !== "string" || !rawCursor || rawCursor.length > MAX_CURSOR_CHARS) {
    throw new HttpError(400, "Invalid cursor");
  }
  let parsed;
  try {
    parsed = JSON.parse(base64UrlToUtf8(rawCursor));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Invalid cursor JSON");
  }
  if (!isPlainObject(parsed) || parsed.v !== CURSOR_VERSION) {
    throw new HttpError(400, "Unsupported cursor version");
  }
  if (!Array.isArray(parsed.packIds) || parsed.packIds.length === 0) {
    throw new HttpError(400, "Invalid cursor packIds");
  }
  for (const pid of parsed.packIds) {
    if (typeof pid !== "string" || !pid) {
      throw new HttpError(400, "Invalid cursor packIds");
    }
  }
  if (typeof parsed.tQuery !== "string" || !parsed.tQuery) {
    throw new HttpError(400, "Invalid cursor tQuery");
  }
  if (!Number.isSafeInteger(parsed.poolW) || parsed.poolW < 1 || parsed.poolW > FIXED_POOL_SIZE) {
    throw new HttpError(400, "Invalid cursor poolW");
  }
  const poolMode = parsed.poolMode === undefined ? "fixed100" : parsed.poolMode;
  if (typeof poolMode !== "string" || !VALID_POOL_MODES.has(poolMode)) {
    throw new HttpError(400, "Invalid cursor poolMode");
  }
  let baseTopK = null;
  if (poolMode === "exactTopK") {
    if (!Number.isSafeInteger(parsed.baseTopK) || parsed.baseTopK < 1 || parsed.baseTopK > FIXED_POOL_SIZE) {
      throw new HttpError(400, "Invalid cursor baseTopK");
    }
    baseTopK = parsed.baseTopK;
  } else if (parsed.baseTopK !== undefined && parsed.baseTopK !== null) {
    throw new HttpError(400, "Invalid cursor baseTopK for fixed100 poolMode");
  }
  if (!Array.isArray(parsed.after) || parsed.after.length !== 5) {
    throw new HttpError(400, "Invalid cursor key");
  }
  const [tier, scoreCanonical, secondaryRank, col, docId] = parsed.after;
  if (
    !Number.isSafeInteger(tier) ||
    typeof scoreCanonical !== "number" ||
    !Number.isFinite(scoreCanonical) ||
    typeof secondaryRank !== "number" ||
    !Number.isFinite(secondaryRank) ||
    typeof col !== "string" ||
    !Number.isSafeInteger(docId) ||
    docId < 0
  ) {
    throw new HttpError(400, "Invalid cursor key tuple");
  }
  return {
    v: CURSOR_VERSION,
    packIds: parsed.packIds,
    tQuery: parsed.tQuery,
    poolW: parsed.poolW,
    poolMode,
    baseTopK,
    after: [tier, normZero(scoreCanonical), normZero(secondaryRank), col, docId],
  };
}

function validateCursorBinding(envelope, currentPackIds, currentTQuery) {
  if (
    envelope.packIds.length !== currentPackIds.length ||
    envelope.packIds.some((pid, idx) => pid !== currentPackIds[idx])
  ) {
    throw new HttpError(409, "stale_mapping");
  }
  if (envelope.tQuery !== currentTQuery) {
    throw new HttpError(400, "Cursor does not match current query parameters");
  }
  return envelope;
}

function decodeAndValidateCursor(rawCursor, currentPackIds, currentTQuery) {
  return validateCursorBinding(decodeCursorEnvelope(rawCursor), currentPackIds, currentTQuery);
}

function compareCursorKeys(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return b[1] - a[1];
  if (a[2] !== b[2]) return a[2] - b[2];
  if (a[3] !== b[3]) return a[3] < b[3] ? -1 : 1;
  return a[4] - b[4];
}

function buildSnippetObject(fullText, queryParts, snippetChars) {
  const res = highlightDocumentUtf16(fullText, {
    terms: queryParts.terms,
    phrases: queryParts.phrases,
    snippetChars,
    maxScanChars: HIGHLIGHT_MAX_SCAN_CHARS,
  });
  return {
    text: res.snippet,
    markedHtml: renderMarkedHtml(res.snippet, res.relativeSpans),
    spans: res.spans,
    truncated: res.snippetUtf16Start > 0 || res.snippetUtf16End < fullText.length,
  };
}

function parseCorsConfig(env) {
  const raw = String(env?.CORS_ORIGINS ?? "").trim();
  if (!raw) return { mode: "disabled", origins: null };
  if (raw === "*") return { mode: "wildcard", origins: null };
  const origins = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (origins.size === 0) return { mode: "disabled", origins: null };
  return { mode: "allowlist", origins };
}

function applyCorsHeaders(response, request, corsCfg, isPreflight = false) {
  if (!corsCfg || corsCfg.mode === "disabled") return response;
  const headers = new Headers(response.headers);
  if (corsCfg.mode === "wildcard") {
    headers.set("Access-Control-Allow-Origin", "*");
  } else {
    const existingVary = headers.get("Vary");
    if (!existingVary) {
      headers.set("Vary", "Origin");
    } else if (!existingVary.split(",").map((v) => v.trim().toLowerCase()).includes("origin")) {
      headers.set("Vary", `${existingVary}, Origin`);
    }
    const origin = request.headers.get("Origin");
    if (origin && corsCfg.origins.has(origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
    } else {
      headers.delete("Access-Control-Allow-Origin");
    }
  }
  if (isPreflight) {
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function checkRateLimit(request, env) {
  const limiter = env?.SEARCH_RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== "function") return null;
  const rawIp = request.headers.get("CF-Connecting-IP");
  const key = typeof rawIp === "string" && rawIp.trim() ? rawIp.trim() : "anonymous";
  let outcome;
  try {
    outcome = await limiter.limit({ key });
  } catch (err) {
    logJson("warn", "rate_limit.failed_open", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (!outcome || outcome.success === false) {
    const retryAfter = String(
      envInt(env.RATE_LIMIT_RETRY_AFTER_SEC, DEFAULT_RATE_LIMIT_RETRY_AFTER_SEC, 1, 3600),
    );
    return jsonResponse(
      { error: "rate_limited", message: "Too many requests" },
      429,
      { "Retry-After": retryAfter },
    );
  }
  return null;
}

function scrubQueryForTelemetry(rawQuery) {
  const scrubbed = String(rawQuery ?? "")
    .trim()
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[ssn]")
    .replace(/\b\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,3})?\b|\b\d{4}[ -]\d{6}[ -]\d{5}\b|\b\d{13,19}\b/g, "[card]")
    .replace(/(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]?\d{3}[ .-]?\d{4}\b/g, "[phone]")
    .replace(/\d{6,}/g, "[num]");
  if (scrubbed.length <= ZERO_RESULT_QUERY_MAX_CHARS) return scrubbed;
  let end = ZERO_RESULT_QUERY_MAX_CHARS;
  const code = scrubbed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return scrubbed.slice(0, end);
}

function emitZeroResultTelemetry(env, ctx, payload) {
  logJson("info", "search.zero_results", payload);
  const analytics = env?.SEARCH_ANALYTICS;
  if (analytics && typeof analytics.writeDataPoint === "function") {
    const point = {
      blobs: [
        "search.zero_results",
        payload.endpoint,
        payload.mode,
        payload.reason,
        String(payload.packId ?? "").slice(0, 256),
        payload.query,
      ],
      doubles: [payload.subrequests, payload.filterActive ? 1 : 0],
      indexes: [payload.mode],
    };
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(
        Promise.resolve()
          .then(() => analytics.writeDataPoint(point))
          .catch(() => {}),
      );
    } else {
      try {
        analytics.writeDataPoint(point);
      } catch {
        // Telemetry must never fail search requests.
      }
    }
  }
}

function evalFacetSummaryExpr(ivfEngine, exprObj) {
  let ev;
  try {
    ev = JSON.parse(ivfEngine.evalFacetBoundsJson(JSON.stringify(exprObj)));
  } catch {
    throw new HttpError(400, "Invalid facet filter expression");
  }
  const loArr = Array.isArray(ev.loCounts) ? ev.loCounts : [];
  const hiArr = Array.isArray(ev.hiCounts) ? ev.hiCounts : [];
  const pureArr = Array.isArray(ev.pureMask) ? ev.pureMask : [];
  const nanArr = Array.isArray(ev.nanTainted) ? ev.nanTainted : [];
  const nullArr = Array.isArray(ev.nullTainted) ? ev.nullTainted : [];
  let lo = 0;
  let hi = 0;
  let pureClusters = 0;
  let nanTainted = false;
  let nullTainted = false;
  const n = Math.max(loArr.length, hiArr.length);
  for (let c = 0; c < n; c++) {
    lo += Number(loArr[c] ?? 0);
    hi += Number(hiArr[c] ?? 0);
    if (pureArr[c]) pureClusters += 1;
    if (nanArr[c]) nanTainted = true;
    if (nullArr[c]) nullTainted = true;
  }
  return {
    lo,
    hi,
    exact: lo === hi,
    activeClusters: Array.isArray(ev.activeCids) ? ev.activeCids.length : 0,
    pureClusters,
    ...(nanTainted ? { nanTainted: true } : {}),
    ...(nullTainted ? { nullTainted: true } : {}),
  };
}

function computeFacetCountsForBundle(bundle, customPredicates = null, extraFilter = null) {
  if (
    !bundle?.hasFacetSummary ||
    !bundle.ivfEngine ||
    typeof bundle.ivfEngine.evalFacetBoundsJson !== "function" ||
    typeof bundle.ivfEngine.facetSummaryMetaJson !== "function"
  ) {
    return {
      available: false,
      queryConditioned: false,
      semantics: "cluster_bounds_interval",
      facets: {},
    };
  }
  let fsMeta = {};
  try {
    fsMeta = JSON.parse(bundle.ivfEngine.facetSummaryMetaJson() || "{}");
  } catch {
    return {
      available: false,
      queryConditioned: false,
      semantics: "cluster_bounds_interval",
      facets: {},
    };
  }
  const facets = Object.create(null);
  if (customPredicates !== null) {
    if (!isPlainObject(customPredicates)) {
      throw new HttpError(400, "predicates must be a JSON object");
    }
    const keys = Object.keys(customPredicates);
    if (keys.length > MAX_FACET_PREDICATES) {
      throw new HttpError(400, `predicates exceeds max count (${MAX_FACET_PREDICATES})`);
    }
    for (const label of keys) {
      if (FORBIDDEN_OBJECT_KEYS.has(label)) {
        throw new HttpError(400, "Invalid facet predicate name");
      }
      const expr = customPredicates[label];
      if (!isPlainObject(expr)) {
        throw new HttpError(400, `predicates.${label} must be a JSON object`);
      }
      facets[label] = evalFacetSummaryExpr(bundle.ivfEngine, expr);
    }
  } else {
    const names = Array.isArray(fsMeta.facetNames) ? fsMeta.facetNames.slice(0, MAX_FACET_PREDICATES) : [];
    for (const name of names) {
      if (typeof name !== "string" || FORBIDDEN_OBJECT_KEYS.has(name)) continue;
      facets[name] = evalFacetSummaryExpr(bundle.ivfEngine, { pred: name });
    }
  }
  let filterBounds = null;
  if (extraFilter !== null) {
    if (!isPlainObject(extraFilter)) {
      throw new HttpError(400, "filter must be a JSON object");
    }
    filterBounds = evalFacetSummaryExpr(bundle.ivfEngine, extraFilter);
  }
  return {
    available: true,
    queryConditioned: false,
    semantics: "cluster_bounds_interval",
    nlist: fsMeta.nlist ?? null,
    mode: fsMeta.mode ?? null,
    rangeColumns: Array.isArray(fsMeta.rangeColumns) ? fsMeta.rangeColumns : [],
    facets,
    ...(filterBounds ? { filterBounds } : {}),
  };
}

function aggregateFederationFacetCounts(items, customPredicates = null, extraFilter = null) {
  const perCol = Object.create(null);
  const agg = Object.create(null);
  let anyAvailable = false;
  let filterAgg = null;
  for (const { entry, lease } of items) {
    const colRes = computeFacetCountsForBundle(lease.bundle, customPredicates, extraFilter);
    perCol[entry.id] = colRes;
    if (!colRes.available) continue;
    anyAvailable = true;
    for (const [k, v] of Object.entries(colRes.facets)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const cur = agg[k] ?? { lo: 0, hi: 0, activeClusters: 0, pureClusters: 0 };
      cur.lo += v.lo;
      cur.hi += v.hi;
      cur.activeClusters += v.activeClusters;
      cur.pureClusters += v.pureClusters;
      if (v.nanTainted) cur.nanTainted = true;
      if (v.nullTainted) cur.nullTainted = true;
      cur.exact = cur.lo === cur.hi;
      agg[k] = cur;
    }
    if (colRes.filterBounds) {
      const fb = colRes.filterBounds;
      filterAgg = filterAgg ?? { lo: 0, hi: 0, activeClusters: 0, pureClusters: 0 };
      filterAgg.lo += fb.lo;
      filterAgg.hi += fb.hi;
      filterAgg.activeClusters += fb.activeClusters;
      filterAgg.pureClusters += fb.pureClusters;
      if (fb.nanTainted) filterAgg.nanTainted = true;
      if (fb.nullTainted) filterAgg.nullTainted = true;
      filterAgg.exact = filterAgg.lo === filterAgg.hi;
    }
  }
  return {
    available: anyAvailable,
    queryConditioned: false,
    semantics: "cluster_bounds_interval",
    collections: perCol,
    facets: agg,
    ...(filterAgg ? { filterBounds: filterAgg } : {}),
  };
}

async function computeQueryCacheUrl(spec) {
  const digest = await sha256HexText(JSON.stringify(canonicalizeJson(spec)));
  return `${QUERY_CACHE_ORIGIN}/v1/${digest}`;
}

async function readOptionalBoundedJson(request, maxBytes = MAX_REQUEST_BYTES) {
  const cl = request.headers.get("Content-Length");
  if (cl !== null && Number(cl) === 0) return {};
  if (!request.body) return {};
  try {
    return await readBoundedJson(request, maxBytes);
  } catch (err) {
    if (err instanceof HttpError && err.status === 400 && err.publicMessage === "Empty JSON request body") {
      return {};
    }
    throw err;
  }
}

function logJson(level, event, fields = {}) {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

function jsonResponse(payload, status = 200, extraHeaders = null) {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(payload), { status, headers });
}

function rpcError(id, code, message, httpStatus = 200) {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, httpStatus);
}

async function readBoundedJson(request, maxBytes = MAX_REQUEST_BYTES) {
  const cl = request.headers.get("Content-Length");
  if (cl !== null) {
    const parsedCl = Number(cl);
    if (Number.isFinite(parsedCl) && parsedCl > maxBytes) {
      throw new HttpError(413, "Request body exceeds maximum size");
    }
  }
  if (!request.body || typeof request.body.getReader !== "function") {
    const text = await request.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) {
      throw new HttpError(413, "Request body exceeds maximum size");
    }
    if (bytes.byteLength === 0) throw new HttpError(400, "Empty JSON request body");
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, "Invalid JSON request body");
    }
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "Request body exceeds maximum size");
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  if (total === 0) throw new HttpError(400, "Empty JSON request body");
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  try {
    return JSON.parse(UTF8_DECODER.decode(merged));
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
}

function bigIntToSafeNumber(val, label) {
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`${label} exceeds JS safe integer range: ${String(val)}`);
  }
  return n;
}

function validateObjectKey(key, label) {
  if (typeof key !== "string" || !key || key.startsWith("/") || key.endsWith("/") || key.includes("\\") || key.includes("\0")) {
    throw new Error(`Invalid ${label}: '${String(key)}'`);
  }
  const parts = key.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Unsafe path segment in ${label}: '${key}'`);
    }
  }
  return key;
}

function normalizeSha256HexStrict(val, label) {
  if (typeof val !== "string") {
    throw new Error(`Invalid ${label}: expected string`);
  }
  const trimmed = val.trim();
  if (HEX64_RE.test(trimmed)) return trimmed;
  const m = SHA256_TAG_RE.exec(trimmed);
  if (!m) {
    throw new Error(`Malformed SHA-256 digest for ${label}: '${trimmed}'`);
  }
  return (m[1] || m[2]).toLowerCase();
}

function hasControlChars(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function hasWhitespace(text) {
  return /\s/.test(text);
}

function validateFederationObjectKey(rawKey, label) {
  if (typeof rawKey !== "string" || !rawKey || rawKey.length > 4096) {
    throw new Error(`Invalid ${label}: expected non-empty string`);
  }
  if (hasControlChars(rawKey) || rawKey !== rawKey.trim()) {
    throw new Error(`Invalid ${label}: disallowed control characters or surrounding whitespace`);
  }
  if (rawKey.startsWith("//") || rawKey.includes("://") || SCHEME_PREFIX_RE.test(rawKey)) {
    throw new Error(`External or scheme-prefixed ${label} is not allowed`);
  }
  let decoded = rawKey;
  for (let i = 0; i < 3; i++) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new Error(`Malformed percent-encoding in ${label}`);
    }
    if (next === decoded) break;
    decoded = next;
  }
  for (const candidate of [rawKey, decoded]) {
    if (candidate.includes("\0") || candidate.includes("\\") || hasControlChars(candidate)) {
      throw new Error(`Unsafe character in ${label}`);
    }
    if (candidate.startsWith("/") || candidate.endsWith("/")) {
      throw new Error(`Invalid ${label}: leading/trailing slash not allowed`);
    }
    const parts = candidate.split("/");
    for (const part of parts) {
      if (!part || part === "." || part === "..") {
        throw new Error(`Unsafe path segment in ${label}`);
      }
    }
  }
  return validateObjectKey(rawKey, label);
}

function assertFiniteJsonValue(value, pathLabel = "$") {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Non-finite number at ${pathLabel}`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertFiniteJsonValue(value[i], `${pathLabel}[${i}]`);
    }
    return value;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (key.includes("\0")) {
        throw new Error(`Object key cannot contain NUL at ${pathLabel}`);
      }
      assertFiniteJsonValue(value[key], `${pathLabel}.${key}`);
    }
    return value;
  }
  throw new Error(`Unsupported JSON value at ${pathLabel}`);
}

function parseOptionalVectorSpace(rawObj, label) {
  if (rawObj === undefined || rawObj === null) return null;
  if (!isPlainObject(rawObj)) {
    throw new Error(`${label} must be an object`);
  }
  for (const k of Object.keys(rawObj)) {
    if (!FED_VECTOR_SPACE_KEYS.has(k)) {
      throw new Error(`${label} contains unsupported key '${k}'`);
    }
  }
  const model = rawObj.model;
  if (typeof model !== "string" || !model.trim() || model.length > 256 || hasControlChars(model)) {
    throw new Error(`${label}.model must be a non-empty string`);
  }
  const trimmedModel = model.trim();
  if (UNKNOWN_MODEL_NAMES.has(trimmedModel.toLowerCase())) {
    throw new Error(`${label}.model cannot be empty or placeholder '${trimmedModel}'`);
  }
  const dimensions = rawObj.dimensions;
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new Error(`${label}.dimensions must be a positive integer`);
  }
  const out = { model: trimmedModel, dimensions };
  if (rawObj.metric !== undefined && rawObj.metric !== null) {
    if (typeof rawObj.metric !== "string" || !rawObj.metric.trim() || rawObj.metric.length > 64 || hasControlChars(rawObj.metric)) {
      throw new Error(`${label}.metric must be a non-empty string`);
    }
    out.metric = rawObj.metric.trim().toLowerCase();
  }
  if (rawObj.queryPrefix !== undefined && rawObj.queryPrefix !== null) {
    if (
      typeof rawObj.queryPrefix !== "string" ||
      rawObj.queryPrefix.length > 512 ||
      hasControlChars(rawObj.queryPrefix)
    ) {
      throw new Error(`${label}.queryPrefix must be a string <= 512 chars without control chars`);
    }
    out.queryPrefix = rawObj.queryPrefix;
  }
  if (rawObj.pooling !== undefined && rawObj.pooling !== null) {
    if (
      typeof rawObj.pooling !== "string" ||
      !rawObj.pooling.trim() ||
      rawObj.pooling.length > 64 ||
      hasControlChars(rawObj.pooling) ||
      hasWhitespace(rawObj.pooling.trim())
    ) {
      throw new Error(`${label}.pooling must be a non-empty token string`);
    }
    out.pooling = rawObj.pooling.trim().toLowerCase();
  }
  if (rawObj.mrlTrained !== undefined && rawObj.mrlTrained !== null) {
    if (typeof rawObj.mrlTrained !== "boolean") {
      throw new Error(`${label}.mrlTrained must be a boolean`);
    }
    out.mrlTrained = rawObj.mrlTrained;
  }
  if (rawObj.pcaProjection !== undefined && rawObj.pcaProjection !== null) {
    if (typeof rawObj.pcaProjection !== "boolean" && !isPlainObject(rawObj.pcaProjection)) {
      throw new Error(`${label}.pcaProjection must be a boolean or object`);
    }
    if (isPlainObject(rawObj.pcaProjection)) {
      assertFiniteJsonValue(rawObj.pcaProjection, `${label}.pcaProjection`);
    }
    out.pcaProjection = rawObj.pcaProjection;
  }
  return out;
}

function assertNoDuplicateTopLevelJsonKeys(rawJson) {
  let i = 0;
  const n = rawJson.length;
  const skipWs = () => {
    while (i < n) {
      const c = rawJson.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i += 1;
      else break;
    }
  };
  const readString = () => {
    if (rawJson.charCodeAt(i) !== 34) throw new Error("Expected JSON string");
    const start = i;
    i += 1;
    while (i < n) {
      const c = rawJson.charCodeAt(i++);
      if (c === 92) {
        if (i >= n) throw new Error("Unterminated JSON escape");
        if (rawJson.charCodeAt(i) === 117) {
          i += 5;
        } else {
          i += 1;
        }
      } else if (c === 34) {
        return JSON.parse(rawJson.slice(start, i));
      }
    }
    throw new Error("Unterminated JSON string");
  };
  const skipValue = () => {
    skipWs();
    const c = rawJson.charCodeAt(i);
    if (c === 34) {
      readString();
      return;
    }
    if (c === 123 || c === 91) {
      let depth = 0;
      while (i < n) {
        const ch = rawJson.charCodeAt(i);
        if (ch === 34) {
          readString();
          continue;
        }
        i += 1;
        if (ch === 123 || ch === 91) depth += 1;
        else if (ch === 125 || ch === 93) {
          depth -= 1;
          if (depth === 0) return;
        }
      }
      throw new Error("Unterminated JSON container");
    }
    while (i < n) {
      const ch = rawJson.charCodeAt(i);
      if (ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        return;
      }
      i += 1;
    }
  };

  skipWs();
  if (i >= n || rawJson.charCodeAt(i) !== 123) {
    throw new Error("Acronym map JSON must be an object");
  }
  i += 1;
  skipWs();
  if (i < n && rawJson.charCodeAt(i) === 125) return;
  const seen = new Set();
  while (i < n) {
    skipWs();
    const key = readString();
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new Error(`Forbidden acronym map key '${key}'`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate acronym map key '${key}'`);
    }
    seen.add(key);
    skipWs();
    if (i >= n || rawJson.charCodeAt(i) !== 58) {
      throw new Error("Expected ':' in acronym map JSON");
    }
    i += 1;
    skipValue();
    skipWs();
    const sep = rawJson.charCodeAt(i);
    if (sep === 44) {
      i += 1;
      continue;
    }
    if (sep === 125) return;
    throw new Error("Expected ',' or '}' in acronym map JSON");
  }
  throw new Error("Unterminated acronym map JSON object");
}

function assertAcyclicTarjan(adj) {
  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const sccStack = [];

  for (const start of adj.keys()) {
    if (indices.has(start)) continue;
    const dfs = [{ node: start, neighbors: adj.get(start), ni: 0 }];
    indices.set(start, nextIndex);
    lowlink.set(start, nextIndex);
    nextIndex += 1;
    sccStack.push(start);
    onStack.add(start);

    while (dfs.length > 0) {
      const frame = dfs[dfs.length - 1];
      if (frame.ni < frame.neighbors.length) {
        const w = frame.neighbors[frame.ni++];
        if (w === frame.node) {
          throw new Error(`Cyclic acronym rule (self-loop) on '${w}'`);
        }
        if (!indices.has(w)) {
          indices.set(w, nextIndex);
          lowlink.set(w, nextIndex);
          nextIndex += 1;
          sccStack.push(w);
          onStack.add(w);
          dfs.push({ node: w, neighbors: adj.get(w), ni: 0 });
        } else if (onStack.has(w)) {
          const curLow = lowlink.get(frame.node);
          const wIdx = indices.get(w);
          if (wIdx < curLow) lowlink.set(frame.node, wIdx);
        }
      } else {
        dfs.pop();
        if (dfs.length > 0) {
          const parent = dfs[dfs.length - 1].node;
          const cLow = lowlink.get(frame.node);
          if (cLow < lowlink.get(parent)) lowlink.set(parent, cLow);
        }
        if (lowlink.get(frame.node) === indices.get(frame.node)) {
          let count = 0;
          while (true) {
            const w = sccStack.pop();
            onStack.delete(w);
            count += 1;
            if (w === frame.node) break;
          }
          if (count > 1) {
            throw new Error(`Cyclic acronym rules detected (SCC size ${count})`);
          }
        }
      }
    }
  }
}

function containsContiguousSubsequence(haystack, needle) {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function stripOuterPunct(tok) {
  return String(tok ?? "").replace(OUTER_PUNCT_RE, "");
}

function isIdentifierShapedToken(tok) {
  return tok.length >= 3 && IDENT_INTERNAL_PUNCT_RE.test(tok.slice(1, -1));
}

/**
 * Parses and fail-closed validates a monosemous acronym map (`<= 500` rules,
 * non-empty lowercase terms, zero forbidden keys, zero polysemous cross-sense
 * or token-sequence collisions, and iterative Tarjan SCC acyclic check across
 * contiguous lexical token subsequences).
 */
export function parseAcronymMap(rawInput) {
  if (rawInput === undefined || rawInput === null || rawInput === "") return null;
  let obj = rawInput;
  if (typeof rawInput === "string") {
    if (rawInput.trim() === "") return null;
    assertNoDuplicateTopLevelJsonKeys(rawInput);
    try {
      obj = JSON.parse(rawInput);
    } catch {
      throw new Error("Invalid ACRONYM_MAP_JSON");
    }
  }
  if (!isPlainObject(obj)) {
    throw new Error("Acronym map must be a JSON object");
  }
  const keys = Object.keys(obj);
  if (keys.length > MAX_ACRONYM_RULES) {
    throw new Error(`Acronym map exceeds max rules (${MAX_ACRONYM_RULES})`);
  }
  const rules = new Map();
  const keySeqByKey = new Map();
  const expansionSeqByKey = new Map();
  const seenKeySeq = new Map();
  const multiTokenKeys = [];
  const sortedEntries = [];
  for (const key of keys) {
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      key.length > MAX_ACRONYM_KEY_CHARS ||
      key !== key.trim() ||
      key !== key.toLowerCase() ||
      hasControlChars(key) ||
      hasWhitespace(key) ||
      FORBIDDEN_OBJECT_KEYS.has(key) ||
      !ACRONYM_KEY_RE.test(key)
    ) {
      throw new Error(`Invalid acronym rule key '${String(key)}'`);
    }
    const keySeq = key.match(LEXICAL_TOKEN_RE) ?? [];
    if (keySeq.length === 0) {
      throw new Error(`Invalid acronym rule key '${String(key)}'`);
    }
    const seqStr = keySeq.join("\0");
    if (seenKeySeq.has(seqStr)) {
      throw new Error(
        `Acronym key token-sequence collision between '${seenKeySeq.get(seqStr)}' and '${key}'`,
      );
    }
    seenKeySeq.set(seqStr, key);
    const rawVal = obj[key];
    let senseList;
    if (typeof rawVal === "string") {
      senseList = [rawVal];
    } else if (Array.isArray(rawVal)) {
      if (rawVal.length === 0) {
        throw new Error(`Acronym rule '${key}' has empty expansion list`);
      }
      senseList = rawVal;
    } else {
      throw new Error(`Acronym rule '${key}' must map to a string or array of strings`);
    }
    const uniqueSenses = new Set();
    for (const s of senseList) {
      if (
        typeof s !== "string" ||
        s.length === 0 ||
        s.length > MAX_ACRONYM_EXPANSION_CHARS ||
        s !== s.trim() ||
        s !== s.toLowerCase() ||
        hasControlChars(s)
      ) {
        throw new Error(`Invalid acronym expansion for '${key}'`);
      }
      const sToks = s.match(LEXICAL_TOKEN_RE) ?? [];
      if (sToks.length === 0) {
        throw new Error(`Acronym expansion for '${key}' must contain at least one alphanumeric token`);
      }
      uniqueSenses.add(s);
    }
    if (uniqueSenses.size !== 1) {
      throw new Error(`Polysemous cross-sense collision on acronym '${key}'`);
    }
    const expansion = uniqueSenses.values().next().value;
    const expSeq = expansion.match(LEXICAL_TOKEN_RE) ?? [];
    rules.set(key, expansion);
    keySeqByKey.set(key, keySeq);
    expansionSeqByKey.set(key, expSeq);
    if (keySeq.length > 1) {
      multiTokenKeys.push({ key, seq: keySeq });
    }
    sortedEntries.push([key, expansion]);
  }
  const adj = new Map();
  for (const key of rules.keys()) {
    const neighbors = [];
    const expSeq = expansionSeqByKey.get(key);
    for (const [other, otherSeq] of keySeqByKey.entries()) {
      if (containsContiguousSubsequence(expSeq, otherSeq)) {
        neighbors.push(other);
      }
    }
    adj.set(key, neighbors);
  }
  assertAcyclicTarjan(adj);
  sortedEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    rules,
    keySeqByKey,
    multiTokenKeys,
    size: rules.size,
    canonicalJson: JSON.stringify(sortedEntries),
  };
}

function collectMatchingRuleKeysFromText(text, acronymMap, visitedRules, queue) {
  const unquoted = String(text ?? "").replace(/"([^"]*)"/g, " ");
  const wsTokens = unquoted.split(/\s+/);
  for (const rawWs of wsTokens) {
    const stripped = stripOuterPunct(rawWs).toLowerCase();
    if (!stripped) continue;
    if (acronymMap.rules.has(stripped)) {
      if (!visitedRules.has(stripped)) queue.push(stripped);
      continue;
    }
    // Never sub-tokenize identifier-shaped tokens like EPA-HQ-OAR-2021-9999.
    if (isIdentifierShapedToken(stripped)) continue;
    const lex = stripped.match(LEXICAL_TOKEN_RE) ?? [];
    for (const tk of lex) {
      if (acronymMap.rules.has(tk) && !visitedRules.has(tk)) {
        queue.push(tk);
      }
    }
  }
  if (acronymMap.multiTokenKeys && acronymMap.multiTokenKeys.length > 0) {
    // Only scan contiguous multi-token keys over non-identifier tokens.
    const plainSeq = [];
    for (const rawWs of wsTokens) {
      const stripped = stripOuterPunct(rawWs).toLowerCase();
      if (!stripped || isIdentifierShapedToken(stripped)) {
        if (plainSeq.length > 0) plainSeq.push("\0");
        continue;
      }
      for (const tk of stripped.match(LEXICAL_TOKEN_RE) ?? []) {
        plainSeq.push(tk);
      }
    }
    for (const entry of acronymMap.multiTokenKeys) {
      if (!visitedRules.has(entry.key) && containsContiguousSubsequence(plainSeq, entry.seq)) {
        queue.push(entry.key);
      }
    }
  }
}

function expandAcronymTokensFromList(rawTokens, acronymMap, maxExtraTokens) {
  if (!acronymMap || acronymMap.size === 0 || rawTokens.length === 0 || maxExtraTokens <= 0) {
    return [];
  }
  const seenBase = new Set();
  const queue = [];
  for (const raw of rawTokens) {
    const low = String(raw).toLowerCase();
    seenBase.add(low);
    if (acronymMap.rules.has(low)) {
      queue.push(low);
    }
  }
  const expanded = [];
  const seenExpanded = new Set(seenBase);
  const visitedRules = new Set();
  while (queue.length > 0 && expanded.length < maxExtraTokens) {
    const key = queue.shift();
    if (visitedRules.has(key)) continue;
    visitedRules.add(key);
    const expansion = acronymMap.rules.get(key);
    if (!expansion) continue;
    const toks = expansion.match(LEXICAL_TOKEN_RE) ?? [];
    for (const tk of toks) {
      if (!seenExpanded.has(tk)) {
        seenExpanded.add(tk);
        expanded.push(tk);
        if (expanded.length >= maxExtraTokens) break;
      }
      if (acronymMap.rules.has(tk) && !visitedRules.has(tk)) {
        queue.push(tk);
      }
    }
    collectMatchingRuleKeysFromText(expansion, acronymMap, visitedRules, queue);
  }
  return expanded;
}

function extractUnquotedTokens(queryText) {
  const unquoted = String(queryText ?? "").replace(/"([^"]*)"/g, " ");
  const out = [];
  for (const ws of unquoted.split(/\s+/)) {
    const stripped = stripOuterPunct(ws).toLowerCase();
    if (!stripped) continue;
    out.push(stripped);
    // Preserve identifier-shaped tokens (internal -, /, _, .) intact so EPA-HQ-OAR-2021-9999 never expands 'epa'.
    if (isIdentifierShapedToken(stripped)) continue;
    const lex = stripped.match(LEXICAL_TOKEN_RE) ?? [];
    for (const tk of lex) out.push(tk);
  }
  return out;
}

/**
 * Splits inline `-term` exclusions preceded by start-of-string or whitespace and
 * followed by a letter/digit, preserving quoted phrases and hyphenated IDs such
 * as `EPA-HQ-OAR-2021-9999`.
 */
function parseInlineExcludeQuery(rawQuery) {
  const text = String(rawQuery ?? "");
  if (!text.includes("-")) {
    const posTrim = text.trim();
    const balancedQuotes = ((text.match(/"/g)?.length ?? 0) & 1) === 0;
    const trailingPositiveWord =
      balancedQuotes &&
      text.length > 0 &&
      /[\p{L}\p{N}]$/u.test(text) &&
      hasEligibleTrailingPrefixToken(posTrim) !== null;
    return { positiveQuery: posTrim, inlineExcludes: [], trailingPositiveWord };
  }
  const inlineExcludes = [];
  let out = "";
  let i = 0;
  const n = text.length;
  let inQuotes = false;
  let lastWasExclude = false;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
      lastWasExclude = false;
      i += 1;
      continue;
    }
    if (!inQuotes && ch === "-") {
      const prevIsBoundary = i === 0 || /\s/.test(text[i - 1]);
      if (prevIsBoundary && i + 1 < n && /[\p{L}\p{N}]/u.test(text[i + 1])) {
        let j = i + 1;
        while (j < n && /[\p{L}\p{N}_.-]/u.test(text[j])) j += 1;
        let tok = text.slice(i + 1, j).replace(/[.-]+$/g, "");
        if (tok.length > 0) {
          inlineExcludes.push(tok);
          lastWasExclude = true;
          i = i + 1 + tok.length;
          continue;
        }
      }
    }
    out += ch;
    lastWasExclude = false;
    i += 1;
  }
  const positiveQuery = out.replace(/\s+/g, " ").trim();
  const trailingPositiveWord =
    !lastWasExclude &&
    !inQuotes &&
    out.length > 0 &&
    /[\p{L}\p{N}]$/u.test(out) &&
    hasEligibleTrailingPrefixToken(positiveQuery) !== null;
  return { positiveQuery, inlineExcludes, trailingPositiveWord };
}

function expandExcludeSlots(rawEntry, acronymMap, maxExtraClauses) {
  const wsRaw = rawEntry
    .split(/\s+/)
    .map((s) => stripOuterPunct(s).toLowerCase())
    .filter(Boolean);
  const baseLex = (rawEntry.toLowerCase().match(LEXICAL_TOKEN_RE) ?? []).filter(Boolean);
  if (baseLex.length === 0) return { baseClause: null, extraClauses: [] };

  const baseClause = {
    sortedToks: [...new Set(baseLex)].sort(),
    label: baseLex.join(" "),
  };
  if (!acronymMap || acronymMap.size === 0 || maxExtraClauses <= 0) {
    return { baseClause, extraClauses: [] };
  }

  // Build expandable slots from whitespace tokens; skip sub-tokenizing identifier-shaped slots
  // (e.g. EPA-HQ-OAR-2021-9999) unless the entire identifier itself is an exact rule key.
  const startSlots = [];
  for (const ws of wsRaw) {
    if (acronymMap.rules.has(ws) || isIdentifierShapedToken(ws)) {
      startSlots.push({ text: ws, isIdent: isIdentifierShapedToken(ws) });
    } else {
      const sub = ws.match(LEXICAL_TOKEN_RE) ?? [];
      for (const tk of sub) startSlots.push({ text: tk, isIdent: false });
    }
  }
  const slotListToLex = (slots) => {
    const out = [];
    for (const s of slots) {
      for (const tk of s.text.match(LEXICAL_TOKEN_RE) ?? []) out.push(tk);
    }
    return out;
  };

  const seenClauseKey = new Set([baseClause.sortedToks.join(" ")]);
  const extraClauses = [];
  const queue = [startSlots];
  while (queue.length > 0 && extraClauses.length < maxExtraClauses) {
    const cur = queue.shift();
    for (let i = 0; i < cur.length && extraClauses.length < maxExtraClauses; i++) {
      const slot = cur[i];
      const exp = acronymMap.rules.get(slot.text);
      if (!exp) continue;
      const expSlots = exp
        .split(/\s+/)
        .map((s) => stripOuterPunct(s).toLowerCase())
        .filter(Boolean)
        .flatMap((ws) => {
          if (acronymMap.rules.has(ws) || isIdentifierShapedToken(ws)) {
            return [{ text: ws, isIdent: isIdentifierShapedToken(ws) }];
          }
          return (ws.match(LEXICAL_TOKEN_RE) ?? []).map((tk) => ({ text: tk, isIdent: false }));
        });
      if (expSlots.length === 0) continue;
      const nextSlots = [...cur.slice(0, i), ...expSlots, ...cur.slice(i + 1)];
      const nextLex = slotListToLex(nextSlots);
      if (nextLex.length === 0 || nextLex.length > MAX_EXPANDED_EXCLUDE_TERMS) continue;
      const sortedToks = [...new Set(nextLex)].sort();
      const normKey = sortedToks.join(" ");
      if (!seenClauseKey.has(normKey)) {
        seenClauseKey.add(normKey);
        extraClauses.push({ sortedToks, label: nextLex.join(" ") });
        queue.push(nextSlots);
      }
    }
  }
  return { baseClause, extraClauses };
}

function parseExcludeTerms(bodyExclude, inlineExcludes, acronymMap) {
  const rawList = [];
  if (bodyExclude !== undefined && bodyExclude !== null) {
    if (!Array.isArray(bodyExclude)) {
      throw new HttpError(400, "exclude must be an array of strings");
    }
    if (bodyExclude.length > MAX_EXCLUDE_TERMS) {
      throw new HttpError(400, `exclude exceeds max terms (${MAX_EXCLUDE_TERMS})`);
    }
    for (const item of bodyExclude) {
      if (typeof item !== "string") {
        throw new HttpError(400, "exclude entries must be strings");
      }
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > MAX_EXCLUDE_TERM_CHARS || hasControlChars(trimmed)) {
        throw new HttpError(400, `exclude entries must be non-empty strings <= ${MAX_EXCLUDE_TERM_CHARS} chars`);
      }
      rawList.push(trimmed);
    }
  }
  for (const inc of inlineExcludes) {
    if (inc.length > MAX_EXCLUDE_TERM_CHARS || hasControlChars(inc)) {
      throw new HttpError(400, `inline -exclude term exceeds max length (${MAX_EXCLUDE_TERM_CHARS})`);
    }
    rawList.push(inc);
  }
  const dedupRaw = [];
  const seenRaw = new Set();
  for (const term of rawList) {
    const low = term.toLowerCase();
    if (!seenRaw.has(low)) {
      seenRaw.add(low);
      dedupRaw.push(low);
    }
  }
  if (dedupRaw.length > MAX_EXCLUDE_TERMS) {
    throw new HttpError(400, `exclude exceeds max terms (${MAX_EXCLUDE_TERMS})`);
  }
  dedupRaw.sort();

  // Two-pass phrase-AND allocation (P1-2):
  // Pass 1 guarantees EVERY raw user -exclude entry gets its base clause (<= 8 <= 32).
  // Pass 2 spends remaining budget round-robin on acronym expansion clauses so no user term is dropped.
  const excludeClauses = [];
  const seenClauseKey = new Set();
  const effectiveLabelSet = new Set();
  const perEntryExtras = [];
  for (const entry of dedupRaw) {
    const { baseClause, extraClauses } = expandExcludeSlots(entry, acronymMap, MAX_EXPANDED_EXCLUDE_TERMS);
    if (baseClause) {
      const key = baseClause.sortedToks.join(" ");
      if (!seenClauseKey.has(key)) {
        seenClauseKey.add(key);
        excludeClauses.push(baseClause.sortedToks);
        effectiveLabelSet.add(baseClause.label);
      }
    }
    if (extraClauses.length > 0) perEntryExtras.push({ extras: extraClauses, idx: 0 });
  }
  let progressed = true;
  while (excludeClauses.length < MAX_EXPANDED_EXCLUDE_TERMS && progressed) {
    progressed = false;
    for (const bucket of perEntryExtras) {
      while (bucket.idx < bucket.extras.length && excludeClauses.length < MAX_EXPANDED_EXCLUDE_TERMS) {
        const cand = bucket.extras[bucket.idx++];
        const key = cand.sortedToks.join(" ");
        if (!seenClauseKey.has(key)) {
          seenClauseKey.add(key);
          excludeClauses.push(cand.sortedToks);
          effectiveLabelSet.add(cand.label);
          progressed = true;
          break;
        }
      }
      if (excludeClauses.length >= MAX_EXPANDED_EXCLUDE_TERMS) break;
    }
  }
  if (!acronymMap || dedupRaw.length === 0) {
    return { rawExcludes: dedupRaw, effectiveExcludes: dedupRaw, excludeClauses };
  }
  const effectiveExcludes = Array.from(effectiveLabelSet).sort();
  return { rawExcludes: dedupRaw, effectiveExcludes, excludeClauses };
}

function parseIsoDateYmd(value) {
  if (typeof value !== "string") {
    throw new HttpError(400, "recencyDecay.referenceDate must be a YYYY-MM-DD string");
  }
  const m = ISO_DATE_YMD_RE.exec(value);
  if (!m) {
    throw new HttpError(400, "recencyDecay.referenceDate must match YYYY-MM-DD");
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new HttpError(400, "recencyDecay.referenceDate is not a valid calendar date");
  }
  return value;
}

function isoDateToEpochDay(ymd) {
  const m = ISO_DATE_YMD_RE.exec(ymd);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return Math.floor(Date.UTC(y, mo - 1, d) / MS_PER_DAY);
}

function parseRecencyDecay(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "recencyDecay must be a JSON object");
  }
  for (const k of Object.keys(raw)) {
    if (k !== "beta" && k !== "halfLifeDays" && k !== "referenceDate") {
      throw new HttpError(400, `recencyDecay contains unsupported key '${k}'`);
    }
  }
  const beta = raw.beta;
  if (typeof beta !== "number" || !Number.isFinite(beta) || beta < 0 || beta > 1) {
    throw new HttpError(400, "recencyDecay.beta must be a finite number in [0, 1]");
  }
  const halfLifeDays = raw.halfLifeDays;
  if (typeof halfLifeDays !== "number" || !Number.isFinite(halfLifeDays) || halfLifeDays <= 0) {
    throw new HttpError(400, "recencyDecay.halfLifeDays must be a finite number > 0");
  }
  const referenceDate =
    raw.referenceDate === undefined || raw.referenceDate === null
      ? new Date().toISOString().slice(0, 10)
      : parseIsoDateYmd(raw.referenceDate);
  return {
    beta: normZero(beta),
    halfLifeDays,
    referenceDate,
    refEpochDay: isoDateToEpochDay(referenceDate),
  };
}

function bundleHasDateRangeFallback(bundle) {
  if (
    !bundle?.hasFacetSummary ||
    !bundle.ivfEngine ||
    typeof bundle.ivfEngine.facetSummaryMetaJson !== "function"
  ) {
    return false;
  }
  try {
    const meta = JSON.parse(bundle.ivfEngine.facetSummaryMetaJson() || "{}");
    return Array.isArray(meta.rangeColumns) && meta.rangeColumns.length > 0;
  } catch {
    return false;
  }
}

function applyRecencyDecayToPool(poolRanked, recencyDecay, getBundleForItem, fallbackBundles = null) {
  if (!recencyDecay || recencyDecay.beta <= 0) {
    return {
      pool: poolRanked,
      recencyApplied: false,
      recencySource: "none",
    };
  }
  const { beta, halfLifeDays, refEpochDay } = recencyDecay;
  let anyPinned = false;
  let anyFallback = false;
  const seenBundles = new Set();
  const out = poolRanked.map((item) => {
    const b = getBundleForItem(item);
    if (b && !seenBundles.has(b)) {
      seenBundles.add(b);
      if (b.dateU16 && b.dateU16Meta) anyPinned = true;
      else if (bundleHasDateRangeFallback(b)) anyFallback = true;
    }
    if (!b?.dateU16 || !b?.dateU16Meta) return item;
    if (item.id < 0 || item.id >= b.dateU16.length) return item;
    const rawU16 = b.dateU16[item.id];
    if (rawU16 === DATE_U16_NULL_SENTINEL) return item;
    const docEpochDay = b.dateU16Meta.epochDayI32 + rawU16;
    const ageDays = Math.max(0, refEpochDay - docEpochDay);
    const boost = beta * Math.pow(2, -ageDays / halfLifeDays);
    return { ...item, score: item.score + boost };
  });
  // Ensure source accurately reflects ALL queried bundles even when poolRanked is empty.
  if (seenBundles.size === 0) {
    const candidates = Array.isArray(fallbackBundles)
      ? fallbackBundles
      : [getBundleForItem(null)].filter(Boolean);
    for (const fb of candidates) {
      if (fb?.dateU16 && fb?.dateU16Meta) anyPinned = true;
      else if (fb && bundleHasDateRangeFallback(fb)) anyFallback = true;
    }
  }
  if (anyPinned) {
    return { pool: out, recencyApplied: true, recencySource: "date_u16" };
  }
  if (anyFallback) {
    return { pool: out, recencyApplied: false, recencySource: "facet_summary_fallback" };
  }
  return { pool: out, recencyApplied: false, recencySource: "none" };
}

function validateDateU16AssetMeta(meta, numDocs) {
  if (!isPlainObject(meta)) {
    throw new Error("assets.dateU16 must be a JSON object");
  }
  if (meta.unit !== "day") {
    throw new Error(`assets.dateU16 invalid unit '${String(meta.unit)}' (expected 'day')`);
  }
  if (meta.nullSentinel !== DATE_U16_NULL_SENTINEL) {
    throw new Error(
      `assets.dateU16 invalid nullSentinel '${String(meta.nullSentinel)}' (expected ${DATE_U16_NULL_SENTINEL})`,
    );
  }
  if (
    !Number.isSafeInteger(meta.epochDayI32) ||
    meta.epochDayI32 < INT32_MIN ||
    meta.epochDayI32 > INT32_MAX
  ) {
    throw new Error(`assets.dateU16 invalid epochDayI32: ${String(meta.epochDayI32)}`);
  }
  if (
    !Number.isSafeInteger(meta.maxPinnedDocs) ||
    meta.maxPinnedDocs < 1 ||
    meta.maxPinnedDocs > MAX_DATE_U16_PINNED_DOCS
  ) {
    throw new Error(
      `assets.dateU16 invalid maxPinnedDocs: ${String(meta.maxPinnedDocs)} (expected 1..=${MAX_DATE_U16_PINNED_DOCS})`,
    );
  }
  if (!Number.isSafeInteger(meta.nbytes) || meta.nbytes < 0) {
    throw new Error(`assets.dateU16 invalid nbytes: ${String(meta.nbytes)}`);
  }
  if (meta.nbytes > MAX_DATE_U16_BYTES) {
    throw new Error(`assets.dateU16 nbytes ${meta.nbytes} exceeds max ${MAX_DATE_U16_BYTES}`);
  }
  if (meta.nbytes !== numDocs * 2) {
    throw new Error(
      `assets.dateU16 nbytes mismatch: expected ${numDocs * 2} (numDocs * 2), got ${meta.nbytes}`,
    );
  }
  const hasSha = meta.sha256 !== undefined && meta.sha256 !== null;
  const rawSha = hasSha ? meta.sha256 : typeof meta.etag === "string" ? meta.etag : null;
  if (!rawSha) {
    throw new Error("assets.dateU16 missing required sha256 digest");
  }
  const shaHex = normalizeSha256HexStrict(rawSha, "assets.dateU16.sha256");
  return {
    unit: "day",
    nullSentinel: DATE_U16_NULL_SENTINEL,
    epochDayI32: meta.epochDayI32,
    maxPinnedDocs: meta.maxPinnedDocs,
    nbytes: meta.nbytes,
    shaHex,
  };
}

function parseFederationManifest(rawObj) {
  if (!isPlainObject(rawObj)) {
    throw new Error("federation_manifest.json must be a JSON object");
  }
  assertFiniteJsonValue(rawObj, "$");
  for (const k of Object.keys(rawObj)) {
    if (!FED_TOP_KEYS.has(k)) {
      throw new Error(`federation_manifest.json contains unsupported key '${k}'`);
    }
  }
  if (rawObj.schema !== FEDERATION_MANIFEST_SCHEMA) {
    throw new Error(`Unsupported federation manifest schema '${String(rawObj.schema)}'`);
  }
  if (!Number.isSafeInteger(rawObj.schemaVersion) || rawObj.schemaVersion !== FEDERATION_MANIFEST_SCHEMA_VERSION) {
    throw new Error(`Unsupported federation manifest schemaVersion '${String(rawObj.schemaVersion)}'`);
  }
  let manifestId = null;
  if (rawObj.manifestId !== undefined && rawObj.manifestId !== null) {
    if (
      typeof rawObj.manifestId !== "string" ||
      !rawObj.manifestId.trim() ||
      rawObj.manifestId.length > 256 ||
      hasControlChars(rawObj.manifestId)
    ) {
      throw new Error("federation_manifest.json manifestId must be a non-empty string");
    }
    manifestId = rawObj.manifestId;
  }
  let createdAt = null;
  if (rawObj.createdAt !== undefined && rawObj.createdAt !== null) {
    if (
      typeof rawObj.createdAt !== "string" ||
      !rawObj.createdAt.trim() ||
      rawObj.createdAt.length > 64 ||
      hasControlChars(rawObj.createdAt)
    ) {
      throw new Error("federation_manifest.json createdAt must be a non-empty string");
    }
    createdAt = rawObj.createdAt;
  }
  let releaseId = null;
  if (rawObj.releaseId !== undefined && rawObj.releaseId !== null) {
    if (
      typeof rawObj.releaseId !== "string" ||
      !rawObj.releaseId.trim() ||
      rawObj.releaseId.length > 256 ||
      hasControlChars(rawObj.releaseId)
    ) {
      throw new Error("federation_manifest.json releaseId must be a non-empty string");
    }
    releaseId = rawObj.releaseId.trim();
  }
  if (!Array.isArray(rawObj.corpora) || rawObj.corpora.length === 0) {
    throw new Error("federation_manifest.json corpora must be a non-empty array");
  }
  if (rawObj.corpora.length > MAX_FEDERATION_COLLECTIONS) {
    throw new Error(`federation_manifest.json exceeds max collections (${MAX_FEDERATION_COLLECTIONS})`);
  }

  const seenIds = new Set();
  const corpora = [];
  for (let i = 0; i < rawObj.corpora.length; i++) {
    const item = rawObj.corpora[i];
    const lbl = `corpora[${i}]`;
    if (!isPlainObject(item)) {
      throw new Error(`${lbl} must be a JSON object`);
    }
    for (const k of Object.keys(item)) {
      if (!FED_ENTRY_KEYS.has(k)) {
        throw new Error(`${lbl} contains unsupported key '${k}'`);
      }
    }
    const id = item.id;
    if (typeof id !== "string" || !id || id === "all" || id === "default" || !DATASET_ID_RE.test(id)) {
      throw new Error(`${lbl}.id is invalid or reserved`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate collection id '${id}' in federation manifest`);
    }
    seenIds.add(id);

    const locFields = ["manifestKey", "pointerKey", "uri", "url"].filter(
      (k) => item[k] !== undefined && item[k] !== null,
    );
    if (locFields.length === 0) {
      throw new Error(`${lbl} must specify one of manifestKey, pointerKey, uri, or url`);
    }
    if (locFields.length > 1) {
      throw new Error(`${lbl} must specify only one of manifestKey, pointerKey, uri, or url`);
    }
    const keyField = locFields[0];
    const key = validateFederationObjectKey(item[keyField], `${lbl}.${keyField}`);

    let kind = "range_bundle";
    if (item.kind !== undefined && item.kind !== null) {
      if (item.kind !== "range_bundle") {
        throw new Error(`${lbl}.kind '${String(item.kind)}' is not supported by the Worker runtime`);
      }
      kind = item.kind;
    }

    let weight = 1.0;
    if (item.weight !== undefined && item.weight !== null) {
      if (
        typeof item.weight !== "number" ||
        !Number.isFinite(item.weight) ||
        item.weight < MIN_FEDERATION_WEIGHT ||
        item.weight > MAX_FEDERATION_WEIGHT
      ) {
        throw new Error(
          `${lbl}.weight must be finite and in [${MIN_FEDERATION_WEIGHT}, ${MAX_FEDERATION_WEIGHT}]`,
        );
      }
      weight = item.weight;
    }

    let defaultInFederation = true;
    if (item.defaultInFederation !== undefined && item.defaultInFederation !== null) {
      if (typeof item.defaultInFederation !== "boolean") {
        throw new Error(`${lbl}.defaultInFederation must be a boolean`);
      }
      defaultInFederation = item.defaultInFederation;
    }

    const vsObj = parseOptionalVectorSpace(item.vectorSpace, `${lbl}.vectorSpace`);
    let encoderModel = null;
    if (item.encoderModel !== undefined && item.encoderModel !== null) {
      if (
        typeof item.encoderModel !== "string" ||
        !item.encoderModel.trim() ||
        item.encoderModel.length > 256 ||
        hasControlChars(item.encoderModel)
      ) {
        throw new Error(`${lbl}.encoderModel must be a non-empty string`);
      }
      encoderModel = item.encoderModel.trim();
    }
    if (vsObj && encoderModel && vsObj.model !== encoderModel) {
      throw new Error(`${lbl} encoderModel disagrees with vectorSpace.model`);
    }

    let vectorSpaceId = null;
    if (item.vectorSpaceId !== undefined && item.vectorSpaceId !== null) {
      if (
        typeof item.vectorSpaceId !== "string" ||
        !item.vectorSpaceId.trim() ||
        item.vectorSpaceId.length > 256 ||
        hasControlChars(item.vectorSpaceId)
      ) {
        throw new Error(`${lbl}.vectorSpaceId must be a non-empty string`);
      }
      vectorSpaceId = item.vectorSpaceId.trim();
    }

    const hasDim = item.dim !== undefined && item.dim !== null;
    const hasDims = item.dimensions !== undefined && item.dimensions !== null;
    if (hasDim && (!Number.isSafeInteger(item.dim) || item.dim < 1)) {
      throw new Error(`${lbl}.dim must be a positive integer`);
    }
    if (hasDims && (!Number.isSafeInteger(item.dimensions) || item.dimensions < 1)) {
      throw new Error(`${lbl}.dimensions must be a positive integer`);
    }
    if (hasDim && hasDims && item.dim !== item.dimensions) {
      throw new Error(`${lbl}.dim disagrees with ${lbl}.dimensions`);
    }
    const flatDim = hasDim ? item.dim : hasDims ? item.dimensions : null;
    if (vsObj && flatDim !== null && vsObj.dimensions !== flatDim) {
      throw new Error(`${lbl} dim disagrees with vectorSpace.dimensions`);
    }

    let metric = null;
    if (item.metric !== undefined && item.metric !== null) {
      if (
        typeof item.metric !== "string" ||
        !item.metric.trim() ||
        item.metric.length > 64 ||
        hasControlChars(item.metric)
      ) {
        throw new Error(`${lbl}.metric must be a non-empty string`);
      }
      metric = item.metric.trim().toLowerCase();
    }
    if (vsObj?.metric && metric && vsObj.metric !== metric) {
      throw new Error(`${lbl} metric disagrees with vectorSpace.metric`);
    }

    let numDocs = null;
    if (item.numDocs !== undefined && item.numDocs !== null) {
      if (!Number.isSafeInteger(item.numDocs) || item.numDocs < 0) {
        throw new Error(`${lbl}.numDocs must be a non-negative integer`);
      }
      numDocs = item.numDocs;
    }

    let expectedPackId = null;
    if (item.expectedPackId !== undefined && item.expectedPackId !== null) {
      if (
        typeof item.expectedPackId !== "string" ||
        !item.expectedPackId ||
        item.expectedPackId.length > 256 ||
        hasControlChars(item.expectedPackId) ||
        hasWhitespace(item.expectedPackId)
      ) {
        throw new Error(`${lbl}.expectedPackId must be a non-empty string without whitespace`);
      }
      expectedPackId = item.expectedPackId;
    }

    let minReleaseSeq = null;
    if (item.minReleaseSeq !== undefined && item.minReleaseSeq !== null) {
      if (!Number.isSafeInteger(item.minReleaseSeq) || item.minReleaseSeq < 1) {
        throw new Error(`${lbl}.minReleaseSeq must be a positive integer`);
      }
      minReleaseSeq = item.minReleaseSeq;
    }

    if (item.scope !== undefined && item.scope !== null) {
      if (!isPlainObject(item.scope)) {
        throw new Error(`${lbl}.scope must be an object`);
      }
      for (const sk of Object.keys(item.scope)) {
        if (!FED_SCOPE_KEYS.has(sk)) {
          throw new Error(`${lbl}.scope contains unsupported key '${sk}'`);
        }
      }
    }

    const effModel = vsObj?.model ?? encoderModel ?? null;
    const effDim = vsObj?.dimensions ?? flatDim ?? null;
    const effMetric = vsObj?.metric ?? metric ?? null;
    const vectorSpace = effModel && effDim !== null
      ? {
          model: effModel,
          dimensions: effDim,
          ...(effMetric ? { metric: effMetric } : {}),
          ...(vsObj?.queryPrefix !== undefined ? { queryPrefix: vsObj.queryPrefix } : {}),
          ...(vsObj?.pooling !== undefined ? { pooling: vsObj.pooling } : {}),
          ...(vsObj?.mrlTrained !== undefined ? { mrlTrained: vsObj.mrlTrained } : {}),
          ...(vsObj?.pcaProjection !== undefined ? { pcaProjection: vsObj.pcaProjection } : {}),
        }
      : null;

    corpora.push({
      id,
      key,
      keyField,
      kind,
      weight,
      defaultInFederation,
      vectorSpace,
      vectorSpaceId,
      encoderModel: effModel,
      dim: effDim,
      metric: effMetric,
      numDocs,
      expectedPackId,
      minReleaseSeq,
    });
  }

  return {
    schema: FEDERATION_MANIFEST_SCHEMA,
    schemaVersion: FEDERATION_MANIFEST_SCHEMA_VERSION,
    manifestId,
    createdAt,
    releaseId,
    corpora,
    byId: new Map(corpora.map((c) => [c.id, c])),
  };
}

function roundHalfToEven(x) {
  const f = Math.floor(x);
  const frac = x - f;
  if (frac > 0.5) return f + 1;
  if (frac < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function nextAfterPosInf(x) {
  if (!(x > 0) || !Number.isFinite(x)) return x;
  const scratch = new Float64Array(1);
  const bits = new BigUint64Array(scratch.buffer);
  scratch[0] = x;
  bits[0] += 1n;
  return scratch[0];
}

function validateSizePriorGamma(value, name = "sizePriorGamma") {
  if (value === "auto") return "auto";
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new HttpError(400, `${name} must be 'auto' or a finite number in [0, 1]`);
  }
  return value === 0 ? 0 : value;
}

function computeAutoSizePriorGammaRational(nMin, nMax) {
  if (!Number.isSafeInteger(nMin) || nMin < 1 || !Number.isSafeInteger(nMax) || nMax < 1) {
    throw new RangeError("nMin and nMax must be positive safe integers");
  }
  const lo = BigInt(Math.min(nMin, nMax));
  const hi = BigInt(Math.max(nMin, nMax));
  if (hi <= 2n * lo) {
    return { num: 1n, den: 1n, value: 1.0 };
  }
  const num = hi + 2n * lo;
  const den = 2n * hi;
  return { num, den, value: Number(num) / Number(den) };
}

function resolveSizePriorGamma(collectionSizes, sizePriorGamma = "auto") {
  const spec = validateSizePriorGamma(sizePriorGamma);
  const posSizes = [];
  for (const [, sz] of Object.entries(collectionSizes)) {
    if (!Number.isSafeInteger(sz) || sz < 0) {
      throw new RangeError(`Invalid collection size: ${String(sz)}`);
    }
    if (sz > 0) posSizes.push(sz);
  }
  if (spec !== "auto") {
    return { gamma: spec, mode: "fixed" };
  }
  if (posSizes.length < 2) {
    return { gamma: 1.0, mode: "auto" };
  }
  const q = computeAutoSizePriorGammaRational(Math.min(...posSizes), Math.max(...posSizes));
  return { gamma: q.value, mode: "auto" };
}

function computeEffectiveCollectionSizes(collectionSizes, sizePriorGamma = "auto") {
  const { gamma } = resolveSizePriorGamma(collectionSizes, sizePriorGamma);
  const entries = Object.entries(collectionSizes);
  const posSizes = entries.map(([, sz]) => sz).filter((sz) => sz > 0);
  if (posSizes.length === 0 || gamma === 1.0) {
    return Object.fromEntries(entries);
  }
  const nMax = Math.max(...posSizes);
  const out = {};
  if (gamma === 0.0) {
    for (const [name, sz] of entries) {
      out[name] = sz > 0 ? nMax : 0;
    }
    return out;
  }
  for (const [name, sz] of entries) {
    if (sz <= 0) {
      out[name] = 0;
    } else if (sz === nMax) {
      out[name] = nMax;
    } else {
      out[name] = Math.min(nMax, Math.max(sz, roundHalfToEven(nMax * Math.pow(sz / nMax, gamma))));
    }
  }
  return out;
}

function computeImbalanceDiagnostics(collectionSizes, sizePriorGamma = "auto") {
  const { gamma, mode } = resolveSizePriorGamma(collectionSizes, sizePriorGamma);
  const effSizes = computeEffectiveCollectionSizes(collectionSizes, gamma);
  const rawPos = Object.values(collectionSizes).filter((sz) => sz > 0);
  const effPos = Object.values(effSizes).filter((sz) => sz > 0);
  if (rawPos.length < 2) {
    return {
      sizeRatio: 1.0,
      effectiveSizeRatio: 1.0,
      expectedNullIntrusionFrac: 0.0,
      nullRank1PrefixCount: 0,
      sizePriorGamma: gamma,
      sizePriorGammaMode: mode,
    };
  }
  const nMin = Math.min(...rawPos);
  const nMax = Math.max(...rawPos);
  const effMin = Math.min(...effPos);
  const effMax = Math.max(...effPos);
  const effMinB = BigInt(effMin);
  const effMaxB = BigInt(effMax);
  const prefixCnt = Number((effMaxB + effMinB - 1n) / (2n * effMinB));
  return {
    sizeRatio: nMax / nMin,
    effectiveSizeRatio: effMax / effMin,
    expectedNullIntrusionFrac: effMax / (effMax + effMin),
    nullRank1PrefixCount: prefixCnt,
    sizePriorGamma: gamma,
    sizePriorGammaMode: mode,
  };
}

function computeMinPotasCandidateDepth(
  nSmall,
  nLarge,
  skipHeadRanks = DEFAULT_POTAS_SKIP_HEAD_RANKS,
  maxDepth = DEFAULT_MAX_POTAS_CANDIDATE_DEPTH,
  sizePriorGamma = 1.0,
) {
  const lo = Math.min(nSmall, nLarge);
  const hi = Math.max(nSmall, nLarge);
  const spec = validateSizePriorGamma(sizePriorGamma);
  const gamma = spec === "auto" ? computeAutoSizePriorGammaRational(lo, hi).value : spec;
  let loEff = lo;
  if (gamma === 0) {
    loEff = hi;
  } else if (gamma < 1 && lo < hi) {
    loEff = Math.min(hi, Math.max(lo, roundHalfToEven(hi * Math.pow(lo / hi, gamma))));
  }
  // Exact zero-float integer floor matching federation.py Law F2.
  const skB = BigInt(skipHeadRanks);
  const hiB = BigInt(hi);
  const loEffB = BigInt(loEff);
  const mSmallRaw = Math.max(
    skipHeadRanks + 5,
    Number(((2n * skB + 1n) * 100n + 85n) / 170n + 1n),
  );
  const mLargeRaw = Number(
    ((2n * skB + 1n) * 100n * hiB + 85n * loEffB) / (170n * loEffB) + 1n,
  );
  const mSmall = Math.min(maxDepth, mSmallRaw);
  const mLarge = Math.min(maxDepth, Math.max(mSmallRaw, mLargeRaw));
  return [mSmall, mLarge];
}

function computePotasCandidateDepths(
  collectionSizes,
  {
    skipHeadRanks = DEFAULT_POTAS_SKIP_HEAD_RANKS,
    minDepth = 0,
    maxDepth = DEFAULT_MAX_POTAS_CANDIDATE_DEPTH,
    sizePriorGamma = "auto",
  } = {},
) {
  const { gamma } = resolveSizePriorGamma(collectionSizes, sizePriorGamma);
  const effSizes = computeEffectiveCollectionSizes(collectionSizes, gamma);
  const posSizes = Object.values(effSizes).filter((sz) => sz > 0);
  if (posSizes.length === 0) {
    return Object.fromEntries(Object.keys(effSizes).map((k) => [k, 0]));
  }
  const floorD = Math.min(maxDepth, minDepth);
  const nMin = Math.min(...posSizes);
  const out = {};
  for (const [name, nEffI] of Object.entries(effSizes)) {
    if (nEffI <= 0) {
      out[name] = 0;
    } else if (nEffI === nMin) {
      const mRaw = computeMinPotasCandidateDepth(nMin, nMin, skipHeadRanks, maxDepth, 1.0)[0];
      out[name] = Math.min(maxDepth, Math.max(floorD, mRaw));
    } else {
      const mRaw = computeMinPotasCandidateDepth(nMin, nEffI, skipHeadRanks, maxDepth, 1.0)[1];
      out[name] = Math.min(maxDepth, Math.max(floorD, mRaw));
    }
  }
  return out;
}

function mergeVectorSpaceField(entryVal, bundleVal, field, label) {
  const hasEntry = entryVal !== undefined && entryVal !== null;
  const hasBundle = bundleVal !== undefined && bundleVal !== null;
  if (hasEntry && hasBundle && entryVal !== bundleVal) {
    throw new Error(`${label} ${field} mismatch between federation manifest and bundle manifest`);
  }
  return hasEntry ? entryVal : hasBundle ? bundleVal : undefined;
}

function resolveCollectionSpaceMeta(entry, bundle) {
  const bm = bundle?.manifest || {};
  const isLexicalOnly = bm.hasDense === false || !bundle?.ivfMeta;
  if (isLexicalOnly) {
    const hasEntryVectorMeta =
      entry.dim !== null ||
      entry.metric !== null ||
      entry.encoderModel !== null ||
      entry.vectorSpace !== null ||
      entry.vectorSpaceId !== null;
    if (hasEntryVectorMeta) {
      throw new Error(
        `Collection '${entry.id}' is lexical-only and must not declare vectorSpace/encoderModel/dim/metric/vectorSpaceId`,
      );
    }
    const hasBundleVectorMeta =
      bundle?.vectorSpace !== null && bundle?.vectorSpace !== undefined
        ? true
        : bm.vectorSpace !== undefined && bm.vectorSpace !== null
          ? true
          : bm.metric !== undefined && bm.metric !== null
            ? true
            : typeof bm.encoderModel === "string" && bm.encoderModel.trim() !== ""
              ? true
              : typeof bm.vectorSpaceId === "string" && bm.vectorSpaceId.trim() !== "";
    if (hasBundleVectorMeta) {
      throw new Error(
        `Collection '${entry.id}' is lexical-only and must not declare vectorSpace/encoderModel/metric/vectorSpaceId`,
      );
    }
    return {
      explicitVsId: null,
      vectorSpaceId: null,
      model: null,
      dimensions: null,
      metric: null,
      queryPrefix: undefined,
      pooling: undefined,
      mrlTrained: undefined,
      pcaProjection: undefined,
      vectorSpace: null,
    };
  }
  const bvs = bundle?.vectorSpace ?? (isPlainObject(bm.vectorSpace) ? parseOptionalVectorSpace(bm.vectorSpace, "bundle.vectorSpace") : null);
  const ivfDim = Number(bundle?.ivfMeta?.inputDim ?? bundle?.ivfMeta?.dim ?? 0);
  const entryDim = entry.dim ?? entry.vectorSpace?.dimensions ?? null;
  if (entryDim !== null && ivfDim > 0 && entryDim !== ivfDim) {
    throw new Error(
      `Collection '${entry.id}' dim mismatch: manifest=${entryDim} vs ivfMeta=${ivfDim}`,
    );
  }
  const entryModelRaw = entry.vectorSpace?.model ?? entry.encoderModel ?? null;
  const bundleModelRaw = bvs?.model ?? (typeof bm.encoderModel === "string" ? bm.encoderModel.trim() : null) ?? null;
  if (entryModelRaw && bundleModelRaw && entryModelRaw.trim() !== bundleModelRaw.trim()) {
    throw new Error(`Collection '${entry.id}' model mismatch between federation manifest and bundle manifest`);
  }
  const modelRaw = entryModelRaw ?? bundleModelRaw ?? null;
  const model =
    typeof modelRaw === "string" && !UNKNOWN_MODEL_NAMES.has(modelRaw.trim().toLowerCase())
      ? modelRaw.trim()
      : null;
  if (entryDim !== null && bvs?.dimensions !== undefined && entryDim !== bvs.dimensions) {
    throw new Error(`Collection '${entry.id}' dimensions mismatch between federation manifest and bundle manifest`);
  }
  const dim = entryDim ?? bvs?.dimensions ?? (ivfDim > 0 ? ivfDim : null);
  const entryMetricRaw = entry.vectorSpace?.metric ?? entry.metric ?? null;
  const bundleMetricRaw =
    (typeof bvs?.metric === "string" && bvs.metric.trim() ? bvs.metric : null) ??
    (typeof bm.metric === "string" && bm.metric.trim() ? bm.metric : null) ??
    (typeof bundle?.ivfMeta?.metric === "string" && bundle.ivfMeta.metric.trim() ? bundle.ivfMeta.metric : null);
  const metric =
    typeof entryMetricRaw === "string" && entryMetricRaw.trim()
      ? entryMetricRaw.trim().toLowerCase()
      : typeof bundleMetricRaw === "string" && bundleMetricRaw.trim()
        ? bundleMetricRaw.trim().toLowerCase()
        : null;
  if (
    entryMetricRaw &&
    bundleMetricRaw &&
    entryMetricRaw.trim().toLowerCase() !== bundleMetricRaw.trim().toLowerCase()
  ) {
    throw new Error(`Collection '${entry.id}' metric mismatch between federation manifest and bundle manifest`);
  }
  const queryPrefix = mergeVectorSpaceField(
    entry.vectorSpace?.queryPrefix,
    bvs?.queryPrefix,
    "queryPrefix",
    `Collection '${entry.id}'`,
  );
  const pooling = mergeVectorSpaceField(
    entry.vectorSpace?.pooling,
    bvs?.pooling,
    "pooling",
    `Collection '${entry.id}'`,
  );
  const mrlTrained = mergeVectorSpaceField(
    entry.vectorSpace?.mrlTrained,
    bvs?.mrlTrained,
    "mrlTrained",
    `Collection '${entry.id}'`,
  );
  const hasEntryPca =
    entry.vectorSpace?.pcaProjection !== undefined && entry.vectorSpace?.pcaProjection !== null;
  const hasBundlePca =
    bvs?.pcaProjection !== undefined && bvs?.pcaProjection !== null;
  if (hasEntryPca && hasBundlePca) {
    const entryPcaCanon = JSON.stringify(canonicalizeJson(entry.vectorSpace.pcaProjection));
    const bundlePcaCanon = JSON.stringify(canonicalizeJson(bvs.pcaProjection));
    if (entryPcaCanon !== bundlePcaCanon) {
      throw new Error(
        `Collection '${entry.id}' pcaProjection mismatch between federation manifest and bundle manifest`,
      );
    }
  }
  const pcaProjection = hasEntryPca
    ? entry.vectorSpace.pcaProjection
    : hasBundlePca
      ? bvs.pcaProjection
      : undefined;
  const explicitVsId =
    entry.vectorSpaceId ??
    (typeof bm.vectorSpaceId === "string" && bm.vectorSpaceId.trim() ? bm.vectorSpaceId.trim() : null);
  const vectorSpaceId =
    explicitVsId ?? (model && dim ? `${model}:${dim}${metric ? `:${metric}` : ""}` : null);
  const vectorSpace = model && dim
    ? {
        model,
        dimensions: dim,
        ...(metric ? { metric } : {}),
        ...(queryPrefix !== undefined ? { queryPrefix } : {}),
        ...(pooling !== undefined ? { pooling } : {}),
        ...(mrlTrained !== undefined ? { mrlTrained } : {}),
        ...(pcaProjection !== undefined ? { pcaProjection } : {}),
      }
    : null;
  return {
    explicitVsId,
    vectorSpaceId,
    model,
    dimensions: dim,
    metric,
    queryPrefix,
    pooling,
    mrlTrained,
    pcaProjection,
    vectorSpace,
  };
}

function resolveWorkersAiEmbedPlan(vectorSpace, expectedIvfInputDim) {
  if (!vectorSpace || typeof vectorSpace.model !== "string") {
    return { ok: false, reason: "vector_space_missing" };
  }
  const modelKey = vectorSpace.model.trim().toLowerCase();
  if (UNKNOWN_MODEL_NAMES.has(modelKey)) {
    return { ok: false, reason: "vector_space_missing" };
  }
  const spec = WORKERS_AI_MODELS[modelKey];
  if (!spec) {
    return { ok: false, reason: "vector_space_unsupported_model" };
  }
  if (vectorSpace.pcaProjection) {
    return { ok: false, reason: "vector_space_pca_projection_required" };
  }
  const targetDim =
    Number.isSafeInteger(expectedIvfInputDim) && expectedIvfInputDim > 0
      ? expectedIvfInputDim
      : Number(vectorSpace.dimensions ?? 0);
  if (!Number.isSafeInteger(targetDim) || targetDim < 1) {
    return { ok: false, reason: "vector_space_missing" };
  }
  if (spec.requiredPooling !== null) {
    if (vectorSpace.pooling !== undefined && vectorSpace.pooling !== spec.requiredPooling) {
      return { ok: false, reason: "vector_space_unsupported_pooling" };
    }
    if (vectorSpace.mrlTrained === true) {
      return { ok: false, reason: "vector_space_unsupported_mrl" };
    }
    // Fail-closed PCA guard (e.g. 422K bills 384 -> 256): never silently truncate non-MRL embeddings.
    if (spec.nativeDim !== targetDim) {
      return { ok: false, reason: "vector_space_pca_projection_required" };
    }
  } else {
    // EmbeddingGemma-2: allow 768 natively, or {128, 256, 512} strictly when mrlTrained === true.
    if (targetDim !== spec.nativeDim) {
      const mrlTrained = vectorSpace.mrlTrained === true;
      if (!mrlTrained || targetDim > spec.nativeDim) {
        return { ok: false, reason: "vector_space_pca_projection_required" };
      }
      if (!EG2_MRL_DIMS.has(targetDim)) {
        return { ok: false, reason: "vector_space_unsupported_dimensions" };
      }
    }
  }
  if (
    Number.isSafeInteger(vectorSpace.dimensions) &&
    vectorSpace.dimensions > 0 &&
    vectorSpace.dimensions !== targetDim
  ) {
    return { ok: false, reason: "vector_space_pca_projection_required" };
  }
  const effPrefix =
    vectorSpace.queryPrefix !== undefined ? vectorSpace.queryPrefix : spec.defaultQueryPrefix;
  const effPooling = spec.requiredPooling ?? (vectorSpace.pooling ?? "");
  const mrlTrained = spec.mrlAllowed && vectorSpace.mrlTrained === true;
  return {
    ok: true,
    spec,
    cfModel: spec.cfModel,
    format: spec.format,
    nativeDim: spec.nativeDim,
    targetDim,
    mrlTrained,
    pooling: effPooling,
    queryPrefix: effPrefix,
  };
}

function l2NormalizeToFloat32(rawArr, expectedDim, allowEg2MrlSlice) {
  if (!Array.isArray(rawArr)) {
    return { ok: false, reason: "workers_ai_invalid_response" };
  }
  let src = rawArr;
  if (src.length !== expectedDim) {
    if (allowEg2MrlSlice && src.length === 768 && EG2_MRL_DIMS.has(expectedDim)) {
      src = src.slice(0, expectedDim);
    } else {
      return { ok: false, reason: "workers_ai_dim_mismatch" };
    }
  }
  let sumSq = 0;
  for (let i = 0; i < expectedDim; i++) {
    const v = src[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return { ok: false, reason: "workers_ai_invalid_response" };
    }
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 0) {
    return { ok: false, reason: "workers_ai_zero_norm" };
  }
  const out = new Float32Array(expectedDim);
  for (let i = 0; i < expectedDim; i++) {
    out[i] = src[i] / norm;
  }
  return { ok: true, vector: out };
}

function decodeCachedUnitVector(bytes, expectedDim) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== expectedDim * 4) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(expectedDim);
  let sumSq = 0;
  for (let i = 0; i < expectedDim; i++) {
    const v = dv.getFloat32(i * 4, true);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 0) return null;
  return out;
}

function encodeFloat32LeBytes(vec) {
  const buf = new ArrayBuffer(vec.length * 4);
  const dv = new DataView(buf);
  for (let i = 0; i < vec.length; i++) {
    dv.setFloat32(i * 4, vec[i], true);
  }
  return new Uint8Array(buf);
}

async function computeVectorCacheUrl(plan, queryText) {
  const digest = await sha256HexText(
    JSON.stringify({
      v: 1,
      model: plan.cfModel,
      dim: plan.targetDim,
      pooling: plan.pooling,
      queryPrefix: plan.queryPrefix,
      query: queryText,
    }),
  );
  return `${QUERY_VECTOR_CACHE_ORIGIN}/v1/${digest}`;
}

async function embedQueryWithWorkersAi(plan, queryText, env, transport, ctx, vectorCache) {
  const timeoutMs = envInt(
    env.WORKERS_AI_TIMEOUT_MS,
    DEFAULT_WORKERS_AI_TIMEOUT_MS,
    1,
    MAX_WORKERS_AI_TIMEOUT_MS,
  );
  const enableVecCache = envBool(env.ENABLE_QUERY_VECTOR_CACHE, true) && Boolean(vectorCache);
  const vecCacheUrl = enableVecCache ? await computeVectorCacheUrl(plan, queryText) : null;
  let cacheStatus = enableVecCache ? "miss" : "disabled";

  // Check remainingSubrequests >= 6 BEFORE touching caches.default (match OR put).
  if (enableVecCache) {
    if (transport.remainingSubrequests() < MIN_SUBREQUESTS_FOR_VECTOR_CACHE) {
      cacheStatus = "skipped_low_budget";
    } else if (transport.tryConsumeSubrequest("vec cache match", "cacheMatch")) {
      try {
        const hit = await vectorCache.match(new Request(vecCacheUrl));
        if (hit && hit.status === 200) {
          const buf = new Uint8Array(await hit.arrayBuffer());
          const vec = decodeCachedUnitVector(buf, plan.targetDim);
          if (vec) {
            return { ok: true, vector: vec, cacheStatus: "hit", model: plan.cfModel };
          }
        } else if (hit && hit.body && typeof hit.body.cancel === "function") {
          await hit.body.cancel().catch(() => {});
        }
      } catch (err) {
        logJson("warn", "vec_cache.match_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const ai = env?.AI;
  if (!ai || typeof ai.run !== "function") {
    return { ok: false, reason: "workers_ai_binding_missing", cacheStatus };
  }
  if (transport.remainingSubrequests() < 1) {
    return { ok: false, reason: "subrequest_budget_exhausted", cacheStatus };
  }
  transport.consumeSubrequest("workers ai embed", "aiRun");

  const inputText = plan.queryPrefix + queryText;
  const reqBody =
    plan.format === "flat"
      ? { text: [inputText], pooling: "cls" }
      : { input: [inputText], dimensions: plan.targetDim };

  let timerId = null;
  let rawRes;
  try {
    const runPromise = Promise.resolve().then(() => ai.run(plan.cfModel, reqBody));
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        const err = new Error("workers_ai_timeout");
        err.code = "WORKERS_AI_TIMEOUT";
        reject(err);
      }, timeoutMs);
    });
    // Prevent unhandledRejection if the AI binding rejects after timeout wins the race.
    runPromise.catch(() => {});
    rawRes = await Promise.race([runPromise, timeoutPromise]);
  } catch (err) {
    if (err && err.code === "WORKERS_AI_TIMEOUT") {
      return { ok: false, reason: "workers_ai_timeout", cacheStatus };
    }
    logJson("warn", "workers_ai.run_failed", {
      model: plan.cfModel,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: "workers_ai_error", cacheStatus };
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }

  const rawVec =
    plan.format === "flat" ? rawRes?.data?.[0] : rawRes?.data?.[0]?.embedding;
  const parsed = l2NormalizeToFloat32(
    rawVec,
    plan.targetDim,
    plan.format === "openai" && plan.mrlTrained,
  );
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason, cacheStatus };
  }

  if (
    enableVecCache &&
    transport.remainingSubrequests() >= MIN_SUBREQUESTS_FOR_VECTOR_CACHE &&
    transport.tryConsumeSubrequest("vec cache put", "cachePut")
  ) {
    const vecBytes = encodeFloat32LeBytes(parsed.vector);
    const resp = new Response(vecBytes, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": `public, max-age=${QUERY_VECTOR_CACHE_TTL_SEC}`,
      },
    });
    const putPromise = Promise.resolve()
      .then(() => vectorCache.put(new Request(vecCacheUrl), resp))
      .catch((err) => {
        logJson("warn", "vec_cache.put_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  } else if (enableVecCache && cacheStatus === "miss" && transport.remainingSubrequests() < MIN_SUBREQUESTS_FOR_VECTOR_CACHE) {
    cacheStatus = "skipped_low_budget";
  }

  return { ok: true, vector: parsed.vector, cacheStatus, model: plan.cfModel };
}

function collectionsShareVectorSpace(metas) {
  if (!metas || metas.length === 0) return false;
  const pcaCanon = (m) =>
    m?.pcaProjection === undefined || m?.pcaProjection === null
      ? "null"
      : JSON.stringify(canonicalizeJson(m.pcaProjection));
  const extraMatches = (a, b) =>
    (a.queryPrefix ?? "") === (b.queryPrefix ?? "") &&
    (a.pooling ?? "") === (b.pooling ?? "") &&
    Boolean(a.mrlTrained) === Boolean(b.mrlTrained) &&
    pcaCanon(a) === pcaCanon(b);
  if (metas.some((m) => m && m.explicitVsId)) {
    const first = metas[0];
    if (!first?.explicitVsId) return false;
    const firstMet = first.metric || "";
    for (let i = 1; i < metas.length; i++) {
      const m = metas[i];
      if (!m || m.explicitVsId !== first.explicitVsId) return false;
      if (m.dimensions !== first.dimensions) return false;
      if (m.model !== first.model) return false;
      if ((m.metric || "") !== firstMet) return false;
      if (!extraMatches(first, m)) return false;
    }
    return true;
  }
  const norms = metas.map((m) => {
    if (!m || !m.model || UNKNOWN_MODEL_NAMES.has(m.model.toLowerCase())) return null;
    if (!Number.isSafeInteger(m.dimensions) || m.dimensions < 1) return null;
    return [m.model, m.dimensions, m.metric || ""];
  });
  if (norms.some((n) => n === null)) return false;
  const [m0, d0, met0] = norms[0];
  for (let i = 1; i < norms.length; i++) {
    const [mi, di, meti] = norms[i];
    if (mi !== m0 || di !== d0 || meti !== met0) return false;
    if (!extraMatches(metas[0], metas[i])) return false;
  }
  return true;
}

function safeMean(arr) {
  if (arr.length === 0) return 0.0;
  let maxAbs = 0;
  for (let i = 0; i < arr.length; i++) {
    const a = Math.abs(arr[i]);
    if (a > maxAbs) maxAbs = a;
  }
  if (!Number.isFinite(maxAbs) || maxAbs === 0) return 0.0;
  if (maxAbs > 1e140) {
    let sumS = 0;
    for (let i = 0; i < arr.length; i++) sumS += arr[i] / maxAbs;
    return (sumS / arr.length) * maxAbs;
  }
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const m = sum / arr.length;
  if (Number.isFinite(m)) return m;
  let sumS = 0;
  for (let i = 0; i < arr.length; i++) sumS += arr[i] / maxAbs;
  return (sumS / arr.length) * maxAbs;
}

function safeIntercept(muN, slope, muO) {
  const prod = slope * muO;
  if (Number.isFinite(prod)) {
    const b = muN - prod;
    if (Number.isFinite(b)) return { b, ok: true };
  }
  const halfB = 0.5 * muN - slope * (0.5 * muO);
  if (Number.isFinite(halfB)) {
    const b = 2.0 * halfB;
    if (Number.isFinite(b)) return { b, ok: true };
  }
  return { b: 0.0, ok: false };
}

function interpTailQuantiles(sortedDesc, nPart, pGrid) {
  const m = sortedDesc.length;
  const out = new Float64Array(pGrid.length);
  for (let i = 0; i < pGrid.length; i++) {
    const rawPos = pGrid[i] * nPart - 0.5;
    const pos = rawPos <= 0 ? 0 : rawPos >= m - 1 ? m - 1 : rawPos;
    const lo = Math.floor(pos);
    const hi = lo + 1 < m ? lo + 1 : m - 1;
    const frac = pos - lo;
    out[i] = (1.0 - frac) * sortedDesc[lo] + frac * sortedDesc[hi];
  }
  return out;
}

function sharedExceedanceGrid(scoresList, nList, cfg = DEFAULT_POTAS_CONFIG) {
  const nEffs = scoresList.map((s, i) => Math.max(nList[i], s.length));
  const nMin = Math.min(...nEffs);
  let pCov = Infinity;
  for (let i = 0; i < scoresList.length; i++) {
    const cov = Math.max(0.5, scoresList[i].length - 0.5) / nEffs[i];
    if (cov < pCov) pCov = cov;
  }
  let pHi = Math.min(cfg.tailMaxFrac, pCov);
  const minUsableHi = Math.min(pCov, Math.max((cfg.skipHeadRanks + 4.5) / nMin, 0.01));
  if (pHi < minUsableHi) pHi = minUsableHi;
  let pLo = (cfg.skipHeadRanks + 0.5) / nMin;
  let headProtected = cfg.skipHeadRanks > 0;
  if (pLo >= pHi * 0.85) {
    pLo = 0.5 / nMin;
    headProtected = false;
  }
  if (headProtected) {
    const minRank = cfg.skipHeadRanks;
    while (pLo * nMin - 0.5 < minRank) {
      pLo = nextAfterPosInf(pLo);
    }
  }
  const effRanks = Math.max(0.0, (pHi - pLo) * nMin);
  if (pLo >= pHi) {
    const pRef = Math.max(0.5 / nMin, Math.min(pHi, 1.0));
    return { pGrid: Float64Array.of(pRef), pLo, pHi, effRanks, ok: false };
  }
  const logLo = Math.log(pLo);
  const logHi = Math.log(pHi);
  const pGrid = new Float64Array(cfg.nGrid);
  for (let i = 0; i < cfg.nGrid; i++) {
    const u = i / (cfg.nGrid - 1);
    const val = Math.exp(logLo + (logHi - logLo) * u);
    pGrid[i] = val < pLo ? pLo : val > pHi ? pHi : val;
  }
  pGrid[0] = pLo;
  pGrid[cfg.nGrid - 1] = pHi;
  return { pGrid, pLo, pHi, effRanks, ok: true };
}

function checkPotasHeadProtected(sizes, cfg = DEFAULT_POTAS_CONFIG) {
  if (cfg.skipHeadRanks <= 0 || sizes.length < 2) return cfg.skipHeadRanks > 0;
  const nEffs = sizes.map(([mLen, nTot]) => Math.max(nTot, mLen));
  const nMin = Math.min(...nEffs);
  if (nMin <= 0) return false;
  let pCov = Infinity;
  for (let i = 0; i < sizes.length; i++) {
    const cov = Math.max(0.5, sizes[i][0] - 0.5) / nEffs[i];
    if (cov < pCov) pCov = cov;
  }
  let pHi = Math.min(cfg.tailMaxFrac, pCov);
  const minUsableHi = Math.min(pCov, Math.max((cfg.skipHeadRanks + 4.5) / nMin, 0.01));
  if (pHi < minUsableHi) pHi = minUsableHi;
  const pLo = (cfg.skipHeadRanks + 0.5) / nMin;
  return pLo < pHi * 0.85;
}

function precomputeQuantStats(q) {
  let scale = 0;
  for (let i = 0; i < q.length; i++) {
    const a = Math.abs(q[i]);
    if (a > scale) scale = a;
  }
  if (!Number.isFinite(scale)) {
    throw new Error("Non-finite quantile scale in PoTAS Hodge sync");
  }
  if (scale === 0) {
    return { qs: q, scale: 0, logScale: 0, mi0S: safeMean(q), z: q, sdi0S: 0, mi0: safeMean(q), ok: false };
  }
  const qs = new Float64Array(q.length);
  let sum = 0;
  for (let i = 0; i < q.length; i++) {
    qs[i] = q[i] / scale;
    sum += qs[i];
  }
  const mi0S = sum / qs.length;
  const di0S = new Float64Array(qs.length);
  let dot = 0;
  for (let i = 0; i < qs.length; i++) {
    const d = qs[i] - mi0S;
    di0S[i] = d;
    dot += d * d;
  }
  const sdi0S = Math.sqrt(dot / qs.length);
  const mi0 = mi0S * scale;
  if (!Number.isFinite(sdi0S) || sdi0S <= 1e-12) {
    return { qs, scale, logScale: Math.log(scale), mi0S, z: di0S, sdi0S, mi0, ok: false };
  }
  const z = new Float64Array(qs.length);
  for (let i = 0; i < qs.length; i++) z[i] = di0S[i] / sdi0S;
  return { qs, scale, logScale: Math.log(scale), mi0S, z, sdi0S, mi0, ok: true };
}

function fitSymSmaPairFromStats(stI, stJ, effRanks, cfg, logBound) {
  if (!stI.ok || !stJ.ok) {
    return { logA: 0.0, muI: stI.mi0, muJ: stJ.mi0, ok: false };
  }
  const n = stI.qs.length;
  let muIS;
  let muJS;
  let viS;
  let vjS;
  if (cfg.robust) {
    const res = new Float64Array(n);
    for (let k = 0; k < n; k++) res[k] = Math.abs(stJ.z[k] - stI.z[k]);
    const sorted = Float64Array.from(res).sort();
    const mad = sorted[Math.floor(n / 2)] + 1e-6;
    const delta = 2.0 * mad;
    const w = new Float64Array(n);
    let sw = 0;
    let sumI = 0;
    let sumJ = 0;
    for (let k = 0; k < n; k++) {
      const wk = Math.min(1.0, delta / Math.max(res[k], 1e-12));
      w[k] = wk;
      sw += wk;
      sumI += wk * stI.qs[k];
      sumJ += wk * stJ.qs[k];
    }
    if (!Number.isFinite(sw) || sw <= 0) {
      return { logA: 0.0, muI: stI.mi0, muJ: stJ.mi0, ok: false };
    }
    muIS = sumI / sw;
    muJS = sumJ / sw;
    let vSumI = 0;
    let vSumJ = 0;
    for (let k = 0; k < n; k++) {
      const di = stI.qs[k] - muIS;
      const dj = stJ.qs[k] - muJS;
      vSumI += w[k] * di * di;
      vSumJ += w[k] * dj * dj;
    }
    viS = vSumI / sw;
    vjS = vSumJ / sw;
  } else {
    muIS = stI.mi0S;
    muJS = stJ.mi0S;
    viS = stI.sdi0S * stI.sdi0S;
    vjS = stJ.sdi0S * stJ.sdi0S;
  }
  const muI = muIS * stI.scale;
  const muJ = muJS * stJ.scale;
  if (!Number.isFinite(viS) || !Number.isFinite(vjS) || viS <= 1e-24 || vjS <= 1e-24) {
    return { logA: 0.0, muI, muJ, ok: false };
  }
  const shrink = cfg.slopeRidge > 0 ? effRanks / (effRanks + cfg.slopeRidge) : 1.0;
  const logARaw = 0.5 * (Math.log(vjS) - Math.log(viS)) + (stJ.logScale - stI.logScale);
  if (!Number.isFinite(logARaw)) {
    return { logA: 0.0, muI, muJ, ok: false };
  }
  const logA = Math.max(-logBound, Math.min(logBound, shrink * logARaw));
  return { logA, muI, muJ, ok: true };
}

function hodgePotentialSkew(mat) {
  const p = mat.length;
  let scale = 0;
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) {
      const a = Math.abs(mat[i][j]);
      if (a > scale) scale = a;
    }
  }
  if (scale === 0) return new Array(p).fill(0.0);
  const phiS = new Array(p);
  let meanPhiS = 0;
  for (let i = 0; i < p; i++) {
    let rowSum = 0;
    for (let j = 0; j < p; j++) rowSum += mat[i][j] / scale;
    const v = -rowSum / p;
    phiS[i] = v;
    meanPhiS += v;
  }
  meanPhiS /= p;
  return phiS.map((v) => (v - meanPhiS) * scale);
}

function tieAwareRanks(scoresDesc) {
  const ranks = new Array(scoresDesc.length);
  let cur = 1;
  let prev = null;
  for (let i = 0; i < scoresDesc.length; i++) {
    if (prev === null || Math.abs(scoresDesc[i] - prev) > 1e-12) {
      cur = i + 1;
      prev = scoresDesc[i];
    }
    ranks[i] = cur;
  }
  return ranks;
}

function runPotasHodgeMulti(cleanedParts, tgtIdx, cfg = DEFAULT_POTAS_CONFIG) {
  const nParts = cleanedParts.length;
  const logBound = Math.min(Math.abs(Math.log(cfg.slopeBounds[0])), Math.abs(Math.log(cfg.slopeBounds[1])));
  const nEffAll = cleanedParts.map((p) => Math.max(p.nEff, p.scores.length));
  const emptySet = new Set();
  const nonemptyPids = [];
  const singletonPids = [];
  let fitPids = [];
  const degenPids = [];
  for (let pid = 0; pid < nParts; pid++) {
    const p = cleanedParts[pid];
    if (p.scores.length === 0) {
      emptySet.add(pid);
    } else {
      nonemptyPids.push(pid);
      if (p.nEff <= 0) {
        degenPids.push(pid);
      } else if (p.scores.length === 1) {
        singletonPids.push(pid);
      } else {
        fitPids.push(pid);
      }
    }
  }

  let aHatFull = new Array(nParts).fill(1.0);
  let psiFull = new Array(nParts).fill(0.0);
  let pLo = 0.0;
  let pHi = 0.0;
  let effRanks = 0.0;
  let stage2Ok = true;
  let coordOverflow = false;
  let pGrid = null;
  let qs = [];
  let qStats = [];

  while (fitPids.length >= 2) {
    const fitScores = fitPids.map((pid) => cleanedParts[pid].scores);
    const fitN = fitPids.map((pid) => nEffAll[pid]);
    const g = sharedExceedanceGrid(fitScores, fitN, cfg);
    pGrid = g.pGrid;
    pLo = g.pLo;
    pHi = g.pHi;
    effRanks = g.effRanks;
    if (!g.ok) {
      stage2Ok = false;
      fitPids = [];
      qs = [];
      qStats = [];
      break;
    }
    qs = fitScores.map((s, i) => interpTailQuantiles(s, fitN[i], pGrid));
    qStats = qs.map((q) => precomputeQuantStats(q));
    const keepPids = [];
    const keepQs = [];
    const keepStats = [];
    let dropped = false;
    for (let i = 0; i < fitPids.length; i++) {
      if (qStats[i].ok) {
        keepPids.push(fitPids[i]);
        keepQs.push(qs[i]);
        keepStats.push(qStats[i]);
      } else {
        degenPids.push(fitPids[i]);
        dropped = true;
      }
    }
    if (!dropped) break;
    fitPids = keepPids;
    qs = keepQs;
    qStats = keepStats;
  }

  const nFit = fitPids.length;
  if (nFit >= 2 && pGrid !== null) {
    const logAMat = Array.from({ length: nFit }, () => new Array(nFit).fill(0.0));
    const muSrc = Array.from({ length: nFit }, () => new Array(nFit).fill(0.0));
    const muDst = Array.from({ length: nFit }, () => new Array(nFit).fill(0.0));
    for (let i = 0; i < nFit; i++) {
      for (let j = i + 1; j < nFit; j++) {
        const fit = fitSymSmaPairFromStats(qStats[i], qStats[j], effRanks, cfg, logBound);
        logAMat[i][j] = fit.logA;
        logAMat[j][i] = -fit.logA;
        muSrc[i][j] = fit.muI;
        muDst[i][j] = fit.muJ;
        muSrc[j][i] = fit.muJ;
        muDst[j][i] = fit.muI;
      }
    }
    const theta = hodgePotentialSkew(logAMat);
    const aHatActive = theta.map((v) => Math.exp(v));

    const bTilde = Array.from({ length: nFit }, () => new Array(nFit).fill(0.0));
    for (let i = 0; i < nFit; i++) {
      for (let j = i + 1; j < nFit; j++) {
        const lhs = muDst[i][j] / aHatActive[j];
        const rhs = muSrc[i][j] / aHatActive[i];
        if (!Number.isFinite(lhs) || !Number.isFinite(rhs)) {
          stage2Ok = false;
          break;
        }
        const { b: bt, ok } = safeIntercept(lhs, 1.0, rhs);
        if (!ok) {
          stage2Ok = false;
          break;
        }
        bTilde[i][j] = bt;
        bTilde[j][i] = -bt;
      }
      if (!stage2Ok) break;
    }

    if (stage2Ok) {
      const psiActive = hodgePotentialSkew(bTilde);
      for (let li = 0; li < nFit; li++) {
        const pid = fitPids[li];
        aHatFull[pid] = aHatActive[li];
        psiFull[pid] = psiActive[li];
      }
      if (degenPids.length > 0) {
        const activeCanonMeans = [];
        for (let li = 0; li < nFit; li++) {
          activeCanonMeans.push(safeMean(qs[li]) / aHatActive[li] - psiActive[li]);
        }
        if (activeCanonMeans.every((v) => Number.isFinite(v))) {
          const meanActiveCanon = activeCanonMeans.reduce((a, b) => a + b, 0) / nFit;
          for (const pid of degenPids) {
            const locD =
              cleanedParts[pid].nEff > 0 && cleanedParts[pid].scores.length >= 2
                ? safeMean(interpTailQuantiles(cleanedParts[pid].scores, nEffAll[pid], pGrid))
                : safeMean(cleanedParts[pid].scores);
            const { b: psiD, ok: dOk } = safeIntercept(locD, 1.0, meanActiveCanon);
            if (dOk) psiFull[pid] = psiD;
            else {
              coordOverflow = true;
              break;
            }
          }
        } else {
          coordOverflow = true;
        }
      }
      if (singletonPids.length > 0 && !coordOverflow) {
        const nMinAll = Math.min(...nonemptyPids.map((pid) => nEffAll[pid]));
        const pRef = Math.max(0.5 / nMinAll, Math.min(pHi, 1.0));
        const pRefArr = Float64Array.of(pRef);
        const activeQRefs = [];
        for (let li = 0; li < nFit; li++) {
          const pid = fitPids[li];
          const qRef = interpTailQuantiles(cleanedParts[pid].scores, nEffAll[pid], pRefArr)[0];
          activeQRefs.push(qRef / aHatActive[li] - psiActive[li]);
        }
        if (activeQRefs.every((v) => Number.isFinite(v))) {
          const meanCanonQRef = activeQRefs.reduce((a, b) => a + b, 0) / nFit;
          for (const pid of singletonPids) {
            const { b: psiS, ok: sOk } = safeIntercept(cleanedParts[pid].scores[0], 1.0, meanCanonQRef);
            if (sOk) psiFull[pid] = psiS;
            else {
              coordOverflow = true;
              break;
            }
          }
        } else {
          coordOverflow = true;
        }
      }
    } else {
      for (let li = 0; li < nFit; li++) {
        const pid = fitPids[li];
        aHatFull[pid] = aHatActive[li];
        psiFull[pid] = 0.0;
      }
    }
  } else if (nonemptyPids.length >= 2) {
    const locs = nonemptyPids.map((pid) => safeMean(cleanedParts[pid].scores));
    if (locs.every((v) => Number.isFinite(v))) {
      const meanLoc = safeMean(Float64Array.from(locs));
      for (let i = 0; i < nonemptyPids.length; i++) {
        const { b: psiV, ok } = safeIntercept(locs[i], 1.0, meanLoc);
        if (ok) psiFull[nonemptyPids[i]] = psiV;
        else {
          coordOverflow = true;
          break;
        }
      }
    } else {
      coordOverflow = true;
    }
  }

  let canonScores = [];
  if (!coordOverflow) {
    for (let pid = 0; pid < nParts; pid++) {
      if (emptySet.has(pid)) {
        canonScores.push(new Float64Array(0));
        continue;
      }
      const sc = cleanedParts[pid].scores;
      const cArr = new Float64Array(sc.length);
      for (let i = 0; i < sc.length; i++) {
        const v = sc[i] / aHatFull[pid] - psiFull[pid];
        if (!Number.isFinite(v)) {
          coordOverflow = true;
          break;
        }
        cArr[i] = v;
      }
      if (coordOverflow) break;
      canonScores.push(cArr);
    }
  }
  if (coordOverflow) {
    aHatFull = new Array(nParts).fill(1.0);
    psiFull = new Array(nParts).fill(0.0);
    canonScores = cleanedParts.map((p, pid) => (emptySet.has(pid) ? new Float64Array(0) : Float64Array.from(p.scores)));
  }

  const aTgt = aHatFull[tgtIdx];
  const psiTgt = psiFull[tgtIdx];
  const merged = [];
  let targetOverflow = false;
  const MAX_F32 = 3.4028234663852886e38;
  for (let pid = 0; pid < nParts; pid++) {
    const p = cleanedParts[pid];
    const cArr = canonScores[pid];
    for (let i = 0; i < cArr.length; i++) {
      const tgtSc = aTgt * (cArr[i] + psiTgt);
      if (!Number.isFinite(tgtSc) || !Number.isFinite(Math.fround(tgtSc))) targetOverflow = true;
      merged.push({ nsId: p.nsIds[i], canon: cArr[i], tgtSc });
    }
  }
  for (const item of merged) {
    const raw = targetOverflow ? item.canon : item.tgtSc;
    const f32 = Math.fround(raw);
    item.outSc = Number.isFinite(f32) ? f32 : raw >= 0 ? MAX_F32 : -MAX_F32;
  }
  merged.sort((a, b) => b.canon - a.canon || a.nsId - b.nsId);

  const fitSizes = fitPids.map((pid) => [cleanedParts[pid].scores.length, nEffAll[pid]]);
  const activeNEffs = fitPids.map((pid) => Math.max(nEffAll[pid], cleanedParts[pid].scores.length));
  const headProtected =
    stage2Ok &&
    !coordOverflow &&
    !targetOverflow &&
    nFit >= 2 &&
    fitSizes.length >= 2 &&
    cfg.skipHeadRanks > 0 &&
    pLo >= (cfg.skipHeadRanks + 0.5) / Math.min(...activeNEffs) &&
    checkPotasHeadProtected(fitSizes, cfg);

  return { merged, headProtected };
}

function mergeFederatedDenseScores(
  branches,
  {
    syncMode = "auto",
    skipHeadRanks = DEFAULT_POTAS_SKIP_HEAD_RANKS,
    maxDepth = DEFAULT_MAX_POTAS_CANDIDATE_DEPTH,
    sizePriorGamma = "auto",
  } = {},
) {
  if (!VALID_DENSE_SYNC_MODES.has(syncMode)) {
    throw new HttpError(400, "syncMode must be one of: auto, raw, hodge");
  }
  const gammaSpec = validateSizePriorGamma(sizePriorGamma);
  const gammaModeDefault = gammaSpec === "auto" ? "auto" : "fixed";
  const emptyGamma = gammaSpec === "auto" ? 1.0 : gammaSpec;
  const cfg = { ...DEFAULT_POTAS_CONFIG, skipHeadRanks };

  const cleaned = [];
  for (let colIdx = 0; colIdx < branches.length; colIdx++) {
    const br = branches[colIdx];
    const dedup = new Map();
    for (let i = 0; i < br.ids.length; i++) {
      const id = br.ids[i];
      const sc = br.scores[i];
      if (id < 0 || !Number.isFinite(sc)) continue;
      const prev = dedup.get(id);
      if (prev === undefined || sc > prev) dedup.set(id, sc);
    }
    const pairs = Array.from(dedup.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    cleaned.push({
      colIdx,
      collection: br.collection,
      totalDocs: Math.max(br.totalDocs, pairs.length),
      weight: br.weight,
      spaceMeta: br.spaceMeta,
      pairs,
    });
  }

  const nonEmpty = cleaned.filter((c) => c.pairs.length > 0);
  const vsSubjects = nonEmpty.length > 0 ? nonEmpty : cleaned;
  const sameVectorSpace = collectionsShareVectorSpace(vsSubjects.map((c) => c.spaceMeta));
  const rawAllSizes = Object.fromEntries(cleaned.map((c) => [c.collection, c.totalDocs]));
  const requiredDenseDepths = computePotasCandidateDepths(rawAllSizes, {
    skipHeadRanks: cfg.skipHeadRanks,
    maxDepth,
    sizePriorGamma: gammaSpec,
  });

  if (nonEmpty.length === 0) {
    return {
      hits: [],
      syncMode: "raw",
      sameVectorSpace,
      headProtected: true,
      requiredDenseDepths,
      namespacedDocCount: 0,
      sizePriorGamma: emptyGamma,
      sizePriorGammaMode: gammaModeDefault,
      sizeRatio: 1.0,
      expectedNullIntrusionFrac: 0.0,
    };
  }

  let effMode = "raw";
  if (syncMode === "auto") {
    effMode = sameVectorSpace || nonEmpty.length < 2 ? "raw" : "hodge";
  } else if (syncMode === "hodge") {
    effMode = nonEmpty.length >= 2 ? "hodge" : "raw";
  }

  const rawNonEmptySizes = Object.fromEntries(nonEmpty.map((c) => [c.collection, c.totalDocs]));
  const { gamma: effGamma, mode: effGammaMode } =
    effMode === "hodge"
      ? resolveSizePriorGamma(rawNonEmptySizes, gammaSpec)
      : { gamma: gammaSpec === "auto" ? 1.0 : gammaSpec, mode: gammaModeDefault };
  const effSizesMap = computeEffectiveCollectionSizes(rawNonEmptySizes, effGamma);
  const imbalance = computeImbalanceDiagnostics(rawNonEmptySizes, effGamma);

  // Namespace every (colIdx, localDocId) into a strictly unique sequential integer ID
  // so Hodge merging never collides raw 0..N_small-1 local document IDs across corpora.
  const nsLookup = [];
  const partitions = [];
  for (const c of nonEmpty) {
    const startNs = nsLookup.length;
    const nsIds = new Array(c.pairs.length);
    const scores = new Float64Array(c.pairs.length);
    for (let i = 0; i < c.pairs.length; i++) {
      const [docId, rawScore] = c.pairs[i];
      nsIds[i] = startNs + i;
      scores[i] = rawScore;
      nsLookup.push({ colIdx: c.colIdx, collection: c.collection, docId, rawScore, weight: c.weight });
    }
    partitions.push({ nsIds, scores, nEff: effSizesMap[c.collection] });
  }

  let tgtIdx = 0;
  for (let i = 1; i < nonEmpty.length; i++) {
    if (nonEmpty[i].totalDocs >= nonEmpty[tgtIdx].totalDocs) tgtIdx = i;
  }

  let orderedItems;
  let headProtected = true;
  if (effMode === "hodge") {
    const hRes = runPotasHodgeMulti(partitions, tgtIdx, cfg);
    headProtected = hRes.headProtected;
    orderedItems = hRes.merged.map((m) => {
      const meta = nsLookup[m.nsId];
      return { ...meta, score: m.outSc };
    });
    orderedItems.sort((a, b) => b.score - a.score || a.colIdx - b.colIdx || a.docId - b.docId);
  } else {
    orderedItems = nsLookup.map((meta) => ({ ...meta, score: meta.rawScore }));
    orderedItems.sort((a, b) => b.score - a.score || a.colIdx - b.colIdx || a.docId - b.docId);
  }

  const ranks = tieAwareRanks(orderedItems.map((it) => it.score));
  const hits = orderedItems.map((it, i) => ({
    collection: it.collection,
    docId: it.docId,
    score: it.score,
    rawScore: it.rawScore,
    weight: it.weight,
    rank: ranks[i],
  }));

  return {
    hits,
    syncMode: effMode,
    sameVectorSpace,
    headProtected,
    requiredDenseDepths,
    namespacedDocCount: nsLookup.length,
    sizePriorGamma: effGamma,
    sizePriorGammaMode: effGammaMode,
    sizeRatio: imbalance.sizeRatio,
    expectedNullIntrusionFrac: effMode === "hodge" ? imbalance.expectedNullIntrusionFrac : 0.0,
  };
}

function normalizeScoresTmm(pairs, anchorZeroForPositive) {
  const out = new Map();
  if (pairs.length === 0) return out;
  let sMin = Infinity;
  let sMax = -Infinity;
  for (let i = 0; i < pairs.length; i++) {
    const s = pairs[i].score;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  if (sMax > sMin) {
    if (anchorZeroForPositive && sMin >= 0 && sMax > 0) {
      for (const p of pairs) out.set(p.key, Math.max(0, p.score) / sMax);
      return out;
    }
    const span = sMax - sMin;
    for (const p of pairs) out.set(p.key, (p.score - sMin) / span);
    return out;
  }
  const fill = anchorZeroForPositive ? (sMax > 0 ? 1.0 : 0.0) : pairs.length === 1 ? 1.0 : 0.5;
  for (const p of pairs) out.set(p.key, fill);
  return out;
}

function fuseFederatedHybridBranches(
  lexicalBranches,
  denseResult,
  {
    weights = new Map(),
    lexicalOnlyCols = null,
    groupIdsByCol = null,
    groupSupportLambda = 0.0,
    method = "tmm_cc",
    rrfK = DEFAULT_FEDERATION_RRF_K,
    wLex = DEFAULT_HYBRID_LEX_WEIGHT,
    wDense = DEFAULT_HYBRID_DENSE_WEIGHT,
    topK = 10,
  } = {},
) {
  const keyOf = (col, id) => `${col}\0${id}`;
  const hasAnyGroupIds = groupIdsByCol instanceof Map && groupIdsByCol.size > 0;
  const grpOf = (col, id) => {
    const gids = groupIdsByCol instanceof Map ? groupIdsByCol.get(col) : null;
    if (!gids) return { key: keyOf(col, id), gid: undefined };
    const { gid, key } = groupKeyForDoc(id, gids);
    return { key: `${col}\0G${key}`, gid };
  };
  const lexOnlySet = lexicalOnlyCols instanceof Set ? lexicalOnlyCols : new Set();
  const unitChannelMass = wLex + wDense;
  const lexRankByKey = new Map();
  const lexNormByKey = new Map();
  const lexWinNormByKey = new Map();
  const denseWinNormByKey = new Map();
  const allKeys = new Map();
  const winIdsByGroup = new Map();
  const addWinId = (gKey, wid) => {
    let set = winIdsByGroup.get(gKey);
    if (!set) {
      set = new Set();
      winIdsByGroup.set(gKey, set);
    }
    set.add(wid);
  };
  const fallbackWeights = new Map();
  for (const h of denseResult.hits) {
    fallbackWeights.set(h.collection, h.weight);
  }

  for (const [col, pairs] of lexicalBranches.entries()) {
    const gids = groupIdsByCol instanceof Map ? groupIdsByCol.get(col) : null;
    const isLexOnly = lexOnlySet.has(col);
    if (isLexOnly && wLex === 0) continue;
    const colLexNorm =
      gids
        ? normalizeByMax(
            pairs.map((p) => p.id),
            pairs.map((p) => p.score),
            true,
          )
        : null;
    const dedup = new Map();
    const lexWinLists = new Map();
    for (const p of pairs) {
      if (p.id < 0 || !Number.isFinite(p.score)) continue;
      const gInfo = grpOf(col, p.id);
      if (gids && colLexNorm) {
        const lN = colLexNorm.get(p.id) ?? 0.0;
        lexWinNormByKey.set(keyOf(col, p.id), lN);
        addWinId(gInfo.key, p.id);
        let wm = lexWinLists.get(gInfo.key);
        if (!wm) {
          wm = new Map();
          lexWinLists.set(gInfo.key, wm);
        }
        const prevW = wm.get(p.id);
        if (prevW === undefined || lN > prevW) wm.set(p.id, lN);
        if (!allKeys.has(gInfo.key)) allKeys.set(gInfo.key, { collection: col, id: p.id, gid: gInfo.gid });
      } else {
        const prev = dedup.get(gInfo.key);
        if (!prev || p.score > prev.score || (p.score === prev.score && p.id < prev.id)) {
          dedup.set(gInfo.key, { id: p.id, score: p.score, gid: gInfo.gid });
        }
      }
    }
    let ordered;
    if (gids) {
      ordered = Array.from(lexWinLists.entries())
        .map(([gKey, wm]) => {
          const wins = Array.from(wm.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
          const best = wins[0];
          const s2Norm = wins.length >= 2 ? Math.max(0, wins[1][1]) : 0.0;
          const groupScore = best[1] + (groupSupportLambda > 0 ? groupSupportLambda * s2Norm : 0.0);
          return { id: best[0], score: groupScore, key: gKey, gid: allKeys.get(gKey)?.gid };
        })
        .sort((a, b) => b.score - a.score || a.id - b.id);
    } else {
      ordered = Array.from(dedup.entries())
        .map(([gKey, v]) => ({ id: v.id, score: v.score, key: gKey, gid: v.gid }))
        .sort((a, b) => b.score - a.score || a.id - b.id);
    }
    const ranks = tieAwareRanks(ordered.map((x) => x.score));
    for (let i = 0; i < ordered.length; i++) {
      const k = ordered[i].key;
      lexRankByKey.set(k, ranks[i]);
      if (!allKeys.has(k)) allKeys.set(k, { collection: col, id: ordered[i].id, gid: ordered[i].gid });
    }
    if (method === "tmm_cc" && ordered.length > 0) {
      const normMap = normalizeScoresTmm(ordered, true);
      for (const [k, v] of normMap.entries()) lexNormByKey.set(k, v);
    }
  }

  // Dense branch: keep all dense windows for normalized Top-2 support and winner selection.
  const denseByKey = new Map();
  const denseRankByKey = new Map();
  const denseNormByKey = new Map();
  if (hasAnyGroupIds && denseResult.hits.length > 0) {
    const denseGlobalNorm = normalizeByMax(
      denseResult.hits.map((_, i) => i),
      denseResult.hits.map((h) => h.score),
      false,
    );
    const denseWinLists = new Map();
    for (let i = 0; i < denseResult.hits.length; i++) {
      const h = denseResult.hits[i];
      const gInfo = grpOf(h.collection, h.docId);
      const dN = denseGlobalNorm.get(i) ?? 0.0;
      const gids = groupIdsByCol.get(h.collection);
      if (gids) {
        const wk = keyOf(h.collection, h.docId);
        const prevD = denseWinNormByKey.get(wk);
        if (prevD === undefined || dN > prevD) denseWinNormByKey.set(wk, dN);
        addWinId(gInfo.key, h.docId);
      }
      let wm = denseWinLists.get(gInfo.key);
      if (!wm) {
        wm = new Map();
        denseWinLists.set(gInfo.key, wm);
      }
      const prevW = wm.get(h.docId);
      if (prevW === undefined || dN > prevW) {
        wm.set(h.docId, { dN, hit: h });
      }
      if (!allKeys.has(gInfo.key)) {
        allKeys.set(gInfo.key, { collection: h.collection, id: h.docId, gid: gInfo.gid });
      }
    }
    const denseOrdered = Array.from(denseWinLists.entries())
      .map(([gKey, wm]) => {
        const wins = Array.from(wm.entries())
          .map(([docId, v]) => ({ docId, dN: v.dN, hit: v.hit }))
          .sort((a, b) => b.dN - a.dN || a.docId - b.docId);
        const best = wins[0];
        const s2Norm = wins.length >= 2 ? Math.max(0, wins[1].dN) : 0.0;
        const groupScore = best.dN + (groupSupportLambda > 0 ? groupSupportLambda * s2Norm : 0.0);
        denseByKey.set(gKey, best.hit);
        return { key: gKey, collection: best.hit.collection, docId: best.docId, score: groupScore };
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.docId - b.docId),
      );
    const dRanks = tieAwareRanks(denseOrdered.map((x) => x.score));
    for (let i = 0; i < denseOrdered.length; i++) {
      denseRankByKey.set(denseOrdered[i].key, dRanks[i]);
    }
    if (method === "tmm_cc" && denseOrdered.length > 0) {
      const nm = normalizeScoresTmm(denseOrdered, false);
      for (const [k, v] of nm.entries()) denseNormByKey.set(k, v);
    }
  } else {
    for (const h of denseResult.hits) {
      const k = keyOf(h.collection, h.docId);
      denseByKey.set(k, h);
      denseRankByKey.set(k, h.rank);
      allKeys.set(k, { collection: h.collection, id: h.docId, gid: undefined });
    }
    if (method === "tmm_cc" && denseResult.hits.length > 0) {
      const nm = normalizeScoresTmm(
        denseResult.hits.map((h) => ({ key: keyOf(h.collection, h.docId), score: h.score })),
        false,
      );
      for (const [k, v] of nm.entries()) denseNormByKey.set(k, v);
    }
  }

  const out = [];
  for (const [k, ref] of allKeys.entries()) {
    const dh = denseByKey.get(k) ?? null;
    const colW = weights.get(ref.collection) ?? dh?.weight ?? fallbackWeights.get(ref.collection) ?? 1.0;
    const lRk = lexRankByKey.get(k) ?? null;
    const dRk = denseRankByKey.get(k) ?? null;
    const isLexOnly = lexOnlySet.has(ref.collection);
    if (isLexOnly && wLex === 0) continue;
    let score = 0;
    if (method === "rrf") {
      // Active-channel renormalization gives lexical-only rank-1 parity with agreeing hybrid rank-1
      // when wLex > 0, while honoring explicit sparseWeight === 0.
      // Top-2 group corroboration has already folded into lRk/dRk on [0, 1] before RRF.
      if (isLexOnly) {
        if (lRk !== null && wLex > 0) score += unitChannelMass / (rrfK + lRk);
      } else {
        if (lRk !== null) score += wLex / (rrfK + lRk);
        if (dRk !== null) score += wDense / (rrfK + dRk);
      }
      score *= colW;
    } else if (isLexOnly) {
      score = wLex > 0 ? colW * unitChannelMass * (lexNormByKey.get(k) ?? 0.0) : 0.0;
    } else {
      score = colW * (wLex * (lexNormByKey.get(k) ?? 0.0) + wDense * (denseNormByKey.get(k) ?? 0.0));
    }
    if (ref.gid !== undefined) {
      const widSet = winIdsByGroup.get(k);
      const winOrdered = widSet
        ? Array.from(widSet)
            .map((wid) => {
              const wk = keyOf(ref.collection, wid);
              const lN = lexWinNormByKey.get(wk) ?? 0.0;
              const dN = denseWinNormByKey.get(wk) ?? 0.0;
              const winScore = isLexOnly
                ? wLex > 0
                  ? unitChannelMass * lN
                  : 0.0
                : wDense * dN + wLex * lN;
              return [wid, winScore];
            })
            .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        : [[ref.id, score]];
      out.push({
        collection: ref.collection,
        id: winOrdered[0][0],
        score,
        groupId: ref.gid,
        matchedWindows: winOrdered.slice(0, 32).map((w) => w[0]),
      });
    } else {
      out.push({ collection: ref.collection, id: ref.id, score });
    }
  }
  out.sort((a, b) => b.score - a.score || (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.id - b.id));
  return out.slice(0, topK);
}

function resolveReleaseId(bundle, fed = null) {
  const raw =
    bundle?.manifest?.releaseId ??
    bundle?.manifest?.release_id ??
    bundle?.releaseInfo?.release ??
    fed?.releaseId ??
    null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function sanitizeJsonObject(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonObject(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const clean = Object.create(null);
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    clean[key] = sanitizeJsonObject(value[key]);
  }
  return clean;
}

function parseStructuredHeaderEnvelope(rawText, prefix) {
  if (typeof rawText !== "string" || typeof prefix !== "string" || !prefix) {
    return { text: rawText, externalId: null, metadata: null };
  }
  if (!rawText.startsWith(prefix)) {
    return { text: rawText, externalId: null, metadata: null };
  }
  const nlIdx = rawText.indexOf("\n", prefix.length);
  if (nlIdx < 0) {
    return { text: rawText, externalId: null, metadata: null };
  }
  const jsonLine = rawText.slice(prefix.length, nlIdx);
  try {
    const rawParsed = JSON.parse(jsonLine);
    if (!isPlainObject(rawParsed)) {
      return { text: rawText, externalId: null, metadata: null };
    }
    const parsed = sanitizeJsonObject(rawParsed);
    const bodyText = rawText.slice(nlIdx + 1);
    const externalId =
      typeof parsed.externalId === "string"
        ? parsed.externalId
        : typeof parsed.external_id === "string"
          ? parsed.external_id
          : typeof parsed.docId === "string"
            ? parsed.docId
            : null;
    return { text: bodyText, externalId, metadata: parsed };
  } catch {
    return { text: rawText, externalId: null, metadata: null };
  }
}

function resolveRecordConfigVersion(bundle, fed = null) {
  const releaseId = resolveReleaseId(bundle, fed);
  if (releaseId) return releaseId;
  const configVer =
    typeof bundle?.manifest?.configVersion === "string" && bundle.manifest.configVersion.trim()
      ? bundle.manifest.configVersion.trim()
      : null;
  if (configVer) return configVer;
  const bundleId =
    typeof bundle?.manifest?.bundleId === "string" && bundle.manifest.bundleId.trim()
      ? bundle.manifest.bundleId.trim()
      : null;
  return bundleId;
}

function extractPositivePageNumber(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of ["pageStart", "page_start", "page"]) {
    if (!Object.prototype.hasOwnProperty.call(metadata, key)) continue;
    const candidate = metadata[key];
    if (candidate === null || candidate === undefined) continue;
    if (typeof candidate !== "number" || !Number.isSafeInteger(candidate)) return null;
    if (candidate < 1 || candidate > 99_999_999) return null;
    return candidate;
  }
  return null;
}

function attachCollectionToSectionUrl(rawUrl, collection) {
  const parsed = parseReadSectionUrl(rawUrl);
  if (!parsed.ok) return null;
  if (!collection || Object.prototype.hasOwnProperty.call(parsed.params, "collection")) {
    return rawUrl;
  }
  const qIdx = rawUrl.indexOf("?");
  return `${rawUrl.slice(0, qIdx + 1)}collection=${encodeURIComponent(collection)}&${rawUrl.slice(qIdx + 1)}`;
}

function buildSearchHitUrl(base, bundle, fed = null, metadata = null) {
  const col =
    typeof base?.collection === "string" && base.collection.length > 0 && !base.collection.includes("\0")
      ? base.collection
      : null;
  if (typeof base?.url === "string" && base.url) {
    const preserved = attachCollectionToSectionUrl(base.url, col);
    if (preserved) return preserved;
  }
  const rawId = base?.id;
  const idStr =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId >= 0
      ? String(rawId)
      : typeof rawId === "string" && rawId && !rawId.includes("\0")
        ? rawId
        : null;
  const configVersion = resolveRecordConfigVersion(bundle, fed);
  if (!idStr || !configVersion) return null;
  const params = [];
  if (col) params.push(`collection=${encodeURIComponent(col)}`);
  params.push(`id=${encodeURIComponent(idStr)}`);
  params.push(`configVersion=${encodeURIComponent(configVersion)}`);
  const page = extractPositivePageNumber(metadata);
  const fragment = page !== null ? `#page=${page}` : "";
  return `/v1/record?${params.join("&")}${fragment}`;
}

function buildHydratedHit(base, rawText, bundle, req, queryParts, fed = null) {
  if (!req.hydrateText) {
    const url = buildSearchHitUrl(base, bundle, fed, null);
    return url ? { ...base, url } : base;
  }
  const headerPrefix =
    typeof bundle?.manifest?.structuredHeaderPrefix === "string" && bundle.manifest.structuredHeaderPrefix
      ? bundle.manifest.structuredHeaderPrefix
      : null;
  const env = rawText === null ? { text: null, externalId: null, metadata: null } : parseStructuredHeaderEnvelope(rawText, headerPrefix);
  const url = buildSearchHitUrl(base, bundle, fed, env.metadata);
  const hit = {
    ...base,
    ...(url ? { url } : {}),
    text: env.text,
    ...(env.externalId !== null ? { externalId: env.externalId } : {}),
    ...(env.metadata !== null ? { metadata: env.metadata } : {}),
  };
  if (!req.includeSnippets) return hit;
  return {
    ...hit,
    snippet: env.text === null ? null : buildSnippetObject(env.text, queryParts, req.snippetChars),
  };
}

function parsePrimaryWindowFacet(manifest) {
  const pf = manifest?.primaryWindowFacet;
  if (pf === undefined || pf === null) return null;
  if (!isPlainObject(pf) || typeof pf.field !== "string" || !pf.field || FORBIDDEN_OBJECT_KEYS.has(pf.field) || pf.field.includes("\0")) {
    throw new Error("range_manifest.json primaryWindowFacet.field must be a valid non-empty string");
  }
  if (typeof pf.value !== "string" || pf.value.includes("\0")) {
    throw new Error("range_manifest.json primaryWindowFacet.value must be a string");
  }
  return { field: pf.field, value: pf.value };
}

function parseGroupCollapseParams(body) {
  let collapseGroupsOpt = null;
  if (body.collapseGroups !== undefined && body.collapseGroups !== null) {
    if (typeof body.collapseGroups !== "boolean") {
      throw new HttpError(400, "collapseGroups must be a boolean");
    }
    collapseGroupsOpt = body.collapseGroups;
  }
  let groupSupportLambda = 0.0;
  if (body.groupSupportLambda !== undefined && body.groupSupportLambda !== null) {
    if (
      typeof body.groupSupportLambda !== "number" ||
      !Number.isFinite(body.groupSupportLambda) ||
      body.groupSupportLambda < 0 ||
      body.groupSupportLambda > MAX_GROUP_SUPPORT_LAMBDA
    ) {
      throw new HttpError(400, `groupSupportLambda must be a finite number in [0, ${MAX_GROUP_SUPPORT_LAMBDA}]`);
    }
    groupSupportLambda = normZero(body.groupSupportLambda);
  }
  let groupCollapseStageOpt = null;
  if (body.groupCollapseStage !== undefined && body.groupCollapseStage !== null) {
    if (
      typeof body.groupCollapseStage !== "string" ||
      !VALID_GROUP_COLLAPSE_STAGES.has(body.groupCollapseStage)
    ) {
      throw new HttpError(400, "groupCollapseStage must be one of: window_rollup, edition_collapse");
    }
    groupCollapseStageOpt = body.groupCollapseStage;
  }
  return { collapseGroupsOpt, groupSupportLambda, groupCollapseStageOpt };
}

function parseVerifyQuotedPhrases(body) {
  const opt = parseOptionalAlias(
    body,
    "verifyQuotedPhrases",
    "verify_quoted_phrases",
    "verifyQuotedPhrases",
  );
  if (!opt.present) return false;
  if (typeof opt.value !== "boolean") {
    throw new HttpError(400, "verifyQuotedPhrases must be a boolean");
  }
  return opt.value;
}

function hasDistinctDatesWithinGroup(idArrays, groupIds, dateU16) {
  if (!groupIds || !dateU16) return false;
  const seenDateByGid = new Map();
  const seenDocIds = new Set();
  for (const ids of idArrays) {
    if (!ids) continue;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id < 0 || id >= groupIds.length || id >= dateU16.length) continue;
      if (seenDocIds.has(id)) continue;
      seenDocIds.add(id);
      const gid = groupIds[id];
      if (gid === 0) continue;
      const rawDate = dateU16[id];
      const prev = seenDateByGid.get(gid);
      if (prev === undefined) {
        seenDateByGid.set(gid, rawDate);
      } else if (prev !== rawDate) {
        return true;
      }
    }
  }
  return false;
}

function resolveGroupCollapseStage({
  collapseGroups,
  groupCollapseStageOpt = null,
  recencyDecay = null,
  candidates = [],
}) {
  if (!collapseGroups) return null;
  if (groupCollapseStageOpt === "edition_collapse" || groupCollapseStageOpt === "window_rollup") {
    return groupCollapseStageOpt;
  }
  if (recencyDecay && recencyDecay.beta > 0) {
    for (const c of candidates) {
      if (
        c &&
        c.groupIds &&
        c.dateU16 &&
        hasDistinctDatesWithinGroup(c.idArrays, c.groupIds, c.dateU16)
      ) {
        return "edition_collapse";
      }
    }
  }
  return "window_rollup";
}

function collapseEditionPool(items, groupIds, lambda, topK) {
  if (!groupIds || items.length === 0) return items.slice(0, topK);
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.id < 0 || !Number.isFinite(item.score)) continue;
    const { gid, key } = groupKeyForDoc(item.id, groupIds);
    let grp = groups.get(key);
    if (!grp) {
      grp = { gid, members: new Map() };
      groups.set(key, grp);
    }
    const prev = grp.members.get(item.id);
    if (!prev || item.score > prev.score) grp.members.set(item.id, item);
  }
  const out = [];
  for (const grp of groups.values()) {
    const wins = Array.from(grp.members.values()).sort(
      (a, b) => b.score - a.score || a.id - b.id,
    );
    const best = wins[0];
    const s2 = wins.length >= 2 ? wins[1].score : 0;
    const score = lambda > 0 ? Math.fround(best.score + lambda * Math.max(0, s2)) : best.score;
    out.push({
      ...best,
      score,
      groupId: grp.gid,
      matchedWindows: wins.slice(0, 32).map((w) => w.id),
    });
  }
  out.sort((a, b) => b.score - a.score || a.id - b.id);
  return out.slice(0, topK);
}

function collapseEditionPoolFederated(items, groupIdsByCol, lambda, topK, compareTie) {
  if (!(groupIdsByCol instanceof Map) || groupIdsByCol.size === 0 || items.length === 0) {
    return items.slice(0, topK);
  }
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.id < 0 || !Number.isFinite(item.score)) continue;
    const gids = groupIdsByCol.get(item.collection);
    if (!gids) {
      groups.set(`${item.collection}\0S${item.id}`, { gid: undefined, members: new Map([[item.id, item]]) });
      continue;
    }
    const { gid, key } = groupKeyForDoc(item.id, gids);
    const gKey = `${item.collection}\0G${key}`;
    let grp = groups.get(gKey);
    if (!grp) {
      grp = { gid, members: new Map() };
      groups.set(gKey, grp);
    }
    const prev = grp.members.get(item.id);
    if (!prev || item.score > prev.score) grp.members.set(item.id, item);
  }
  const out = [];
  for (const grp of groups.values()) {
    if (grp.gid === undefined) {
      const only = grp.members.values().next().value;
      out.push(only);
      continue;
    }
    const wins = Array.from(grp.members.values()).sort(
      (a, b) => b.score - a.score || compareTie(a, b),
    );
    const best = wins[0];
    const s2 = wins.length >= 2 ? wins[1].score : 0;
    const score = lambda > 0 ? Math.fround(best.score + lambda * Math.max(0, s2)) : best.score;
    out.push({
      ...best,
      score,
      groupId: grp.gid,
      matchedWindows: wins.slice(0, 32).map((w) => w.id),
    });
  }
  out.sort((a, b) => b.score - a.score || compareTie(a, b));
  return out.slice(0, topK);
}

function safePublicUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function sliceCodepoints(text, maxChars) {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    if (count >= maxChars) return { content: text.slice(0, i), truncated: true };
    const cp = text.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return { content: text, truncated: false };
}

const DDK_MCP_TOOL_ROUTES = {
  resolve_entity: "/v1/resolve",
  graph_neighbors: "/v1/graph/neighbors",
  graph_paths: "/v1/graph/paths",
  graph_macro_scan: "/v1/graph/macro",
  graph_macro_hotspots: "/v1/graph/macro",
};

const MACRO_MCP_ALLOWED_ARGS = new Set([
  "catalog",
  "collection",
  "top_k",
  "sort_by",
  "include_global_pills",
  "resolve_ids",
  "fallback_build",
]);

const MACRO_SORT_BY_ENUM = [
  "bridge",
  "conflict",
  "curl",
  "curl_per_edge",
  "density",
  "k_core",
  "size",
  "surprise",
  "temporal_burst",
];

function getDdkEnvFlags(wasm, env) {
  const hasExactV2Wasm = Boolean(wasm?.ExactKeyV2RangeHandle?.fromMetaBytes);
  const exactManifestKey =
    typeof env?.EXACT_MANIFEST_KEY === "string" ? env.EXACT_MANIFEST_KEY.trim() : "";
  const graphManifestKey =
    typeof env?.GRAPH_MANIFEST_KEY === "string" ? env.GRAPH_MANIFEST_KEY.trim() : "";
  const macroAtlasKey =
    typeof env?.MACRO_ATLAS_KEY === "string" ? env.MACRO_ATLAS_KEY.trim() : "";
  const macroAtlasScope =
    typeof env?.MACRO_ATLAS_AUDIENCE_SCOPE === "string"
      ? env.MACRO_ATLAS_AUDIENCE_SCOPE.trim()
      : "";
  const macroAtlasEnvBlocked =
    macroAtlasScope !== "" && macroAtlasScope !== "public";
  const ddkExactResolve = hasExactV2Wasm && Boolean(exactManifestKey);
  const ddkGraphEnv = hasExactV2Wasm && Boolean(graphManifestKey);
  const ddkMacroAtlas =
    Boolean(graphManifestKey || macroAtlasKey) &&
    macroAtlasScope === "public" &&
    !macroAtlasEnvBlocked;
  return {
    hasExactV2Wasm,
    exactManifestKey,
    graphManifestKey,
    macroAtlasKey,
    macroAtlasScope,
    macroAtlasEnvBlocked,
    ddkExactResolve,
    ddkGraphEnv,
    ddkMacroAtlas,
  };
}

function buildDdkMcpTools(wasm, env, { macroAtlasEnabled = undefined } = {}) {
  const { ddkExactResolve, ddkGraphEnv, ddkMacroAtlas } = getDdkEnvFlags(wasm, env);
  const showMacroTools = macroAtlasEnabled !== undefined ? Boolean(macroAtlasEnabled) : ddkMacroAtlas;
  const tools = [];
  if (ddkExactResolve) {
    tools.push({
      name: "resolve_entity",
      description:
        "Resolves an exact entity or identifier key via FSEK0002 + FSTX0001 with bounded subrequests.",
      inputSchema: {
        type: "object",
        properties: {
          key: {
            oneOf: [
              { type: "string" },
              { type: "integer" },
              {
                type: "array",
                minItems: 1,
                items: {
                  oneOf: [{ type: "string" }, { type: "integer" }],
                },
              },
            ],
            description: "Exact key value or composite key component array.",
          },
          dataset: { type: "string" },
          catalog: { type: "string" },
          indexName: { type: "string" },
          fields: { type: "array", items: { type: "string" } },
          keyEncoding: { type: "string", enum: ["raw", "at", "hex", "colon"] },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          strictExact: { type: "boolean" },
        },
        required: ["key"],
      },
    });
  }
  if (ddkGraphEnv) {
    const graphNodeRefSchema = {
      type: "object",
      properties: {
        dataset: { type: "string" },
        key: {
          oneOf: [
            { type: "string" },
            { type: "integer" },
            {
              type: "array",
              minItems: 1,
              items: {
                oneOf: [{ type: "string" }, { type: "integer" }],
              },
            },
          ],
        },
      },
      required: ["dataset", "key"],
    };
    tools.push(
      {
        name: "graph_neighbors",
        description:
          "Lists bounded 1-hop csr-v2 graph neighbors (0 B pinned directory) with strict temporal filtering.",
        inputSchema: {
          type: "object",
          properties: {
            node: graphNodeRefSchema,
            catalog: { type: "string" },
            direction: { type: "string", enum: ["out", "in", "both"] },
            edgeIds: { type: "array", items: { type: "string" } },
            currentOnly: { type: "boolean" },
            asOfYear: { type: "integer", minimum: 0, maximum: 9999 },
            includeQuarantined: { type: "boolean" },
            limit: { type: "integer", minimum: 1, maximum: 100 },
            cursor: { type: "string" },
          },
          required: ["node"],
        },
      },
      {
        name: "graph_paths",
        description:
          "Finds bounded 1- to 6-hop csr-v2 graph paths (0 B pinned directory, frontier-capped Range Balanced BiBFS when target is provided) with strict temporal and conduit filtering.",
        inputSchema: {
          type: "object",
          properties: {
            start: graphNodeRefSchema,
            target: graphNodeRefSchema,
            catalog: { type: "string" },
            direction: { type: "string", enum: ["out", "in", "both"] },
            edgeIds: { type: "array", items: { type: "string" } },
            maxHops: { type: "integer", minimum: 1, maximum: 6 },
            targetDataset: { type: "string" },
            currentOnly: { type: "boolean" },
            asOfYear: { type: "integer", minimum: 0, maximum: 9999 },
            includeQuarantined: { type: "boolean" },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          required: ["start"],
        },
      },
    );
  }
  if (showMacroTools) {
    const macroProps = {
      catalog: { type: "string" },
      collection: { type: "string" },
      top_k: { type: "integer", minimum: 0, maximum: 256 },
      sort_by: { type: "string", enum: MACRO_SORT_BY_ENUM },
      include_global_pills: { type: "boolean" },
      resolve_ids: { type: "boolean" },
      fallback_build: { type: "boolean" },
    };
    tools.push(
      {
        name: "graph_macro_scan",
        description:
          "Read the pre-built FSMA0001/FSGA0001 Level-1 Macro-Atlas (0 B WASM, pure JS) and return ranked supernodes plus global predicate and churn pills.",
        inputSchema: { type: "object", properties: macroProps, additionalProperties: false },
      },
      {
        name: "graph_macro_hotspots",
        description:
          "Read pre-built standalone FSMA0001 macroAtlas or embedded FSGA0001 macro_atlas (0 B WASM, pure JS) and return HYPOTHESIS_SIGNAL supernodes, STPGC beta_1 check, and global predicate/churn pills.",
        inputSchema: { type: "object", properties: macroProps, additionalProperties: false },
      },
    );
  }
  return tools;
}

function buildCapabilitiesForBundles(bundles, wasm, env) {
  const hasDense = bundles.some((b) => Boolean(b.ivfMeta));
  const canDense = bundles.some((b) => Boolean(b.ivfEngine));
  const hasSparse = bundles.some((b) => Boolean(b.sparseMeta));
  const canSparse = bundles.some((b) => Boolean(b.sparseEngine));
  const canFsek1 = bundles.some((b) => bundleCanExactV1(b, wasm));
  const canFsek2 = bundles.some((b) => bundleCanExactV2(b, wasm));
  const hasExactKeys = bundles.some((b) =>
    Boolean(
      b.exactEngine ||
        b.exactMetaAsset ||
        b.exactV2Engine ||
        b.exactV2MetaAsset ||
        b.exactV2Shards,
    ),
  );
  const canExact = canFsek1 || canFsek2;
  const hasRoaringFilters = bundles.some((b) => Boolean(b.hasRoaringFilters));
  const hasFacetSummary = bundles.some((b) => Boolean(b.hasFacetSummary));
  const hasGroupIds = bundles.some((b) => Boolean(b.hasGroupIds));
  const hasDateU16 = bundles.some((b) => Boolean(b.hasDateU16));
  const hasDatePlane = bundles.some((b) => Boolean(b.hasDatePlane));
  const hasPageOffsets = bundles.some((b) => Boolean(b.hasPageOffsets));
  const hasExternalIds = bundles.some((b) => Boolean(b.hasExternalIds));
  const hasVocabSidecar = bundles.some((b) => Boolean(b.hasVocabSidecar));
  const hasTextStore = bundles.some((b) => Boolean(b.textMeta));
  const modes = [];
  if (canSparse) modes.push("lexical", "sparse");
  if (canDense) modes.push("dense");
  if (canDense && canSparse) modes.push("hybrid");
  if (canExact) modes.push("exact_identifier");
  const denseCodecs = Array.from(
    new Set(
      bundles
        .map((b) => (b.ivfMeta ? String(b.ivfMeta.codec || "ivf_rslm") : null))
        .filter(Boolean),
    ),
  ).sort();
  const textCodecs = Array.from(
    new Set(
      bundles
        .map((b) => (b.textMeta ? String(b.textMeta.frameCodec || "deflate-raw") : null))
        .filter(Boolean),
    ),
  ).sort();
  const {
    hasExactV2Wasm,
    ddkExactResolve,
    ddkGraphEnv,
    ddkMacroAtlas,
    macroAtlasScope,
    macroAtlasEnvBlocked,
  } = getDdkEnvFlags(wasm, env);
  const bundleMacroStates = bundles.map((b) => inspectBundleMacroState(b?.manifest));
  const bundleScopeBlocked = bundleMacroStates.some((s) => s.blocked);
  const bundleHasPublicMacro = bundleMacroStates.some(
    (s) => s.hasSource && (s.manifestDeclaredPublic || macroAtlasScope === "public"),
  );
  const enclavePrivateBlocked = macroAtlasEnvBlocked || bundleScopeBlocked;
  const hasMacroAtlas = (ddkMacroAtlas || bundleHasPublicMacro) && !enclavePrivateBlocked;
  const hasGraph =
    ddkGraphEnv ||
    (hasExactV2Wasm &&
      bundles.some((b) => Boolean(b.graphMeta || b.manifest?.assets?.graph || b.manifest?.assets?.graphBin)));
  const routes = [];
  if (canFsek2 || ddkExactResolve) routes.push("exact_resolve");
  if (hasGraph) routes.push("graph_neighbors", "graph_paths");
  if (hasMacroAtlas) routes.push("graph_macro");
  const mcpTools = ["docs_health", "search_docs", "read_section"];
  if (ddkExactResolve) mcpTools.push("resolve_entity");
  if (ddkGraphEnv) mcpTools.push("graph_neighbors", "graph_paths");
  if (hasMacroAtlas) mcpTools.push("graph_macro_scan", "graph_macro_hotspots");
  return {
    modes,
    planes: {
      dense: hasDense,
      lexical: hasSparse,
      exactKeys: hasExactKeys,
      roaringFilters: hasRoaringFilters,
      facetSummary: hasFacetSummary,
      groupIds: hasGroupIds,
      dateU16: hasDateU16,
      datePlane: hasDatePlane,
      pageOffsets: hasPageOffsets,
      externalIds: hasExternalIds,
      vocabSidecar: hasVocabSidecar,
      textStore: hasTextStore,
    },
    denseCodecs,
    textCodecs,
    quotedPhraseVerify: false,
    groupCollapseStage: hasGroupIds
      ? hasDateU16
        ? "edition_collapse"
        : "window_rollup"
      : "none",
    groupCollapseStages: ["window_rollup", "edition_collapse"],
    graph: hasGraph,
    ddkExactResolve,
    ddkGraph: hasGraph,
    hasMacroAtlas,
    ...(enclavePrivateBlocked ? { enclavePrivateBlocked: true } : {}),
    routes,
    mcpTools,
    exactKeys: { fsek1: canFsek1, fsek2: canFsek2 },
    canonicalOrder: bundles.some((b) => Boolean(b.manifest?.canonicalOrder)),
    autoEmbedEnabled: envBool(env?.ENABLE_WORKERS_AI_EMBED, false),
    mcpVersion: MCP_PROTOCOL_VERSION,
    wasmEnabled: Boolean(wasm),
  };
}

function parseReadSectionUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.includes("\0") || rawUrl.includes("\\")) {
    return { ok: false, error: "Section not found" };
  }
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
    return { ok: false, error: "Section not found" };
  }
  const hashIdx = rawUrl.indexOf("#");
  let fragment = null;
  let baseUrl = rawUrl;
  if (hashIdx !== -1) {
    fragment = rawUrl.slice(hashIdx + 1);
    baseUrl = rawUrl.slice(0, hashIdx);
    if (!/^(?:match|page=[1-9]\d{0,7})$/.test(fragment)) {
      return { ok: false, error: "Section not found" };
    }
  }
  const qIdx = baseUrl.indexOf("?");
  const pathname = qIdx === -1 ? baseUrl : baseUrl.slice(0, qIdx);
  if (pathname !== "/v1/record" && pathname !== "/page" && pathname !== "/passage") {
    return { ok: false, error: "Section not found" };
  }
  const queryStr = qIdx === -1 ? "" : baseUrl.slice(qIdx + 1);
  if (!queryStr) {
    return { ok: false, error: "Use the section URL returned by search" };
  }
  const parts = queryStr.split("&");
  if (parts.length > MAX_READER_QUERY_FIELDS) {
    return { ok: false, error: "Use the section URL returned by search" };
  }
  const params = Object.create(null);
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) {
      return { ok: false, error: "Use the section URL returned by search" };
    }
    let key;
    let val;
    try {
      key = decodeURIComponent(part.slice(0, eqIdx).replace(/\+/g, " "));
      val = decodeURIComponent(part.slice(eqIdx + 1).replace(/\+/g, " "));
    } catch {
      return { ok: false, error: "Use the section URL returned by search" };
    }
    if (!key || !val || FORBIDDEN_OBJECT_KEYS.has(key) || key.includes("\0") || val.includes("\0")) {
      return { ok: false, error: "Use the section URL returned by search" };
    }
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return { ok: false, error: "Use the section URL returned by search" };
    }
    params[key] = val;
  }
  const required = new Set(["id", "configVersion"]);
  const optional = new Set(["collection"]);
  const pinned = Object.prototype.hasOwnProperty.call(params, "edition") ||
    Object.prototype.hasOwnProperty.call(params, "sha256");
  if (pathname === "/page") {
    required.add("page");
    required.add("field");
    optional.add("at");
    optional.add("match");
    if (pinned) {
      required.add("edition");
      required.add("sha256");
      required.add("at");
      required.add("match");
    }
  } else if (pathname === "/passage") {
    if (!pinned) return { ok: false, error: "Section not found" };
    for (const k of ["edition", "sha256", "field", "start", "end", "match"]) required.add(k);
    optional.add("markSegments");
  }
  for (const k of required) {
    if (!Object.prototype.hasOwnProperty.call(params, k)) {
      return { ok: false, error: "Use the section URL returned by search" };
    }
  }
  for (const k of Object.keys(params)) {
    if (!required.has(k) && !optional.has(k)) {
      return { ok: false, error: "Use the section URL returned by search" };
    }
  }
  return { ok: true, pathname, params, ...(fragment !== null ? { fragment } : {}) };
}

function groupKeyForDoc(id, groupIds) {
  const gid = id >= 0 && id < groupIds.length ? groupIds[id] : 0;
  return { gid, key: gid === 0 ? -1 - id : gid };
}

function collapseSingleChannelHits(ids, scores, groupIds, lambda, topK) {
  const groups = new Map();
  const n = Math.min(ids.length, scores.length);
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    const sc = scores[i];
    if (id < 0 || !Number.isFinite(sc)) continue;
    const { gid, key } = groupKeyForDoc(id, groupIds);
    let grp = groups.get(key);
    if (!grp) {
      grp = { gid, windows: new Map() };
      groups.set(key, grp);
    }
    const prev = grp.windows.get(id);
    if (prev === undefined || sc > prev) grp.windows.set(id, sc);
  }
  const out = [];
  for (const grp of groups.values()) {
    const wins = Array.from(grp.windows.entries())
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || a.id - b.id);
    const best = wins[0];
    const s2 = wins.length >= 2 ? wins[1].score : 0;
    const score = Math.fround(best.score + (lambda > 0 ? lambda * Math.max(0, s2) : 0));
    out.push({
      id: best.id,
      score,
      groupId: grp.gid,
      matchedWindows: wins.slice(0, 32).map((w) => w.id),
    });
  }
  out.sort((a, b) => b.score - a.score || a.id - b.id);
  return out.slice(0, topK);
}

function normalizeByMax(ids, scores, tminZero) {
  const dedup = new Map();
  let lo = Infinity;
  let hi = -Infinity;
  const n = Math.min(ids.length, scores.length);
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    const sc = scores[i];
    if (id < 0 || !Number.isFinite(sc)) continue;
    const prev = dedup.get(id);
    if (prev === undefined || sc > prev) dedup.set(id, sc);
  }
  for (const sc of dedup.values()) {
    if (sc < lo) lo = sc;
    if (sc > hi) hi = sc;
  }
  const norm = new Map();
  if (dedup.size === 0) return norm;
  if (tminZero) {
    for (const [id, sc] of dedup.entries()) {
      norm.set(id, hi > 1e-12 ? Math.min(1, Math.max(0, sc / hi)) : 0.0);
    }
    return norm;
  }
  if (hi > 1e-12) {
    for (const [id, sc] of dedup.entries()) {
      norm.set(id, Math.min(1, Math.max(0, sc / hi)));
    }
    return norm;
  }
  const span = hi - lo;
  for (const [id, sc] of dedup.entries()) {
    norm.set(id, span > 1e-12 ? Math.min(1, Math.max(0, (sc - lo) / span)) : 1.0);
  }
  return norm;
}

function collapseAndFuseCollection(
  denseRes,
  sparseRes,
  {
    mode,
    wantDense,
    wantSparse,
    sparseWeight,
    groupIds,
    collapseGroups,
    groupSupportLambda = 0.0,
    topK = FIXED_POOL_SIZE,
    wasm = null,
  },
) {
  const useCollapse = Boolean(collapseGroups && groupIds);
  if (!useCollapse) {
    if (mode === "dense" || !wantSparse) {
      return denseRes.ids.slice(0, topK).map((id, i) => ({ id, score: denseRes.scores[i] }));
    }
    if (mode === "sparse" || !wantDense) {
      return sparseRes.ids.slice(0, topK).map((id, i) => ({ id, score: sparseRes.scores[i] }));
    }
    return fuseHybrid(
      wasm,
      denseRes.ids,
      denseRes.scores,
      sparseRes.ids,
      sparseRes.scores,
      sparseWeight,
      topK,
    ).map((h) => ({ id: h.id, score: h.sc }));
  }

  if (mode === "dense" || !wantSparse) {
    return collapseSingleChannelHits(denseRes.ids, denseRes.scores, groupIds, groupSupportLambda, topK);
  }
  if (mode === "sparse" || !wantDense) {
    return collapseSingleChannelHits(sparseRes.ids, sparseRes.scores, groupIds, groupSupportLambda, topK);
  }

  const wLex = Number.isFinite(sparseWeight) ? Math.min(1, Math.max(0, sparseWeight)) : 0.25;
  const wDense = 1 - wLex;
  const denseNorm = wDense > 0 ? normalizeByMax(denseRes.ids, denseRes.scores, false) : new Map();
  const sparseNorm = wLex > 0 ? normalizeByMax(sparseRes.ids, sparseRes.scores, true) : new Map();
  const groups = new Map();

  const registerWindow = (id, dN, sN) => {
    const { gid, key } = groupKeyForDoc(id, groupIds);
    let grp = groups.get(key);
    if (!grp) {
      grp = { gid, bestD: 0.0, bestS: 0.0, windows: new Map() };
      groups.set(key, grp);
    }
    if (dN > grp.bestD) grp.bestD = dN;
    if (sN > grp.bestS) grp.bestS = sN;
    const winScore = wDense * dN + wLex * sN;
    const prev = grp.windows.get(id);
    if (prev === undefined || winScore > prev) grp.windows.set(id, winScore);
  };

  for (const [id, dN] of denseNorm.entries()) {
    registerWindow(id, dN, sparseNorm.get(id) ?? 0.0);
  }
  if (wLex > 0) {
    for (const [id, sN] of sparseNorm.entries()) {
      if (!denseNorm.has(id)) registerWindow(id, 0.0, sN);
    }
  }

  const out = [];
  for (const grp of groups.values()) {
    const wins = Array.from(grp.windows.entries())
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || a.id - b.id);
    const best = wins[0];
    const s2 = wins.length >= 2 ? wins[1].score : 0;
    const baseGroupScore = wDense * grp.bestD + wLex * grp.bestS;
    const score = Math.fround(baseGroupScore + (groupSupportLambda > 0 ? groupSupportLambda * Math.max(0, s2) : 0));
    out.push({
      id: best.id,
      score,
      groupId: grp.gid,
      matchedWindows: wins.slice(0, 32).map((w) => w.id),
    });
  }
  out.sort((a, b) => b.score - a.score || a.id - b.id);
  return out.slice(0, topK);
}

function fuseCollapsedMixedFederation(
  colLists,
  {
    weights = new Map(),
    lexicalOnlyCols = null,
    method = "rrf",
    rrfK = DEFAULT_FEDERATION_RRF_K,
    wLex = DEFAULT_HYBRID_LEX_WEIGHT,
    wDense = DEFAULT_HYBRID_DENSE_WEIGHT,
    topK = FIXED_POOL_SIZE,
  } = {},
) {
  const lexOnlySet = lexicalOnlyCols instanceof Set ? lexicalOnlyCols : new Set();
  const unitChannelMass = wLex + wDense;
  const out = [];
  for (const [col, hits] of colLists.entries()) {
    const isLexOnly = lexOnlySet.has(col);
    if (isLexOnly && wLex === 0) continue;
    const colW = weights.get(col) ?? 1.0;
    const activeMass = isLexOnly ? unitChannelMass : wLex === 0 ? wDense : unitChannelMass;
    if (hits.length === 0 || activeMass <= 0) continue;
    const ordered = [...hits].sort((a, b) => b.score - a.score || a.id - b.id);
    if (method === "rrf") {
      const ranks = tieAwareRanks(ordered.map((x) => x.score));
      for (let i = 0; i < ordered.length; i++) {
        const h = ordered[i];
        out.push({
          collection: col,
          id: h.id,
          score: (colW * activeMass) / (rrfK + ranks[i]),
          ...(h.groupId !== undefined ? { groupId: h.groupId } : {}),
          ...(h.matchedWindows !== undefined ? { matchedWindows: h.matchedWindows } : {}),
        });
      }
    } else {
      const normMap = normalizeScoresTmm(
        ordered.map((h, i) => ({ key: String(i), score: h.score })),
        isLexOnly,
      );
      for (let i = 0; i < ordered.length; i++) {
        const h = ordered[i];
        out.push({
          collection: col,
          id: h.id,
          score: colW * activeMass * (normMap.get(String(i)) ?? 0.0),
          ...(h.groupId !== undefined ? { groupId: h.groupId } : {}),
          ...(h.matchedWindows !== undefined ? { matchedWindows: h.matchedWindows } : {}),
        });
      }
    }
  }
  out.sort((a, b) => b.score - a.score || (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.id - b.id));
  return out.slice(0, topK);
}

function allocateWeightedBudgets(activeSpecs, totalBudget) {
  const out = new Map();
  if (activeSpecs.length === 0 || totalBudget <= 0) {
    for (const s of activeSpecs) out.set(s.idx, 0);
    return out;
  }
  const sumFloors = activeSpecs.reduce((a, s) => a + s.floor, 0);
  if (totalBudget <= sumFloors) {
    let rem = totalBudget;
    const byW = [...activeSpecs].sort((a, b) => b.weight - a.weight || a.idx - b.idx);
    for (const s of byW) out.set(s.idx, 0);
    for (const s of byW) {
      if (rem <= 0) break;
      out.set(s.idx, 1);
      rem -= 1;
    }
    for (const s of byW) {
      if (rem <= 0) break;
      if (out.get(s.idx) < s.floor) {
        out.set(s.idx, out.get(s.idx) + 1);
        rem -= 1;
      }
    }
    return out;
  }
  const extra = totalBudget - sumFloors;
  const totalW = activeSpecs.reduce((a, s) => a + s.weight, 0);
  const shares = activeSpecs.map((s) => {
    const exact = (extra * s.weight) / totalW;
    const base = Math.floor(exact);
    return { idx: s.idx, weight: s.weight, floor: s.floor, base, frac: exact - base };
  });
  const used = shares.reduce((a, x) => a + x.base, 0);
  const rem = extra - used;
  shares.sort((a, b) => b.frac - a.frac || b.weight - a.weight || a.idx - b.idx);
  for (let i = 0; i < rem; i++) shares[i].base += 1;
  for (const x of shares) out.set(x.idx, x.floor + x.base);
  return out;
}

function formatReleaseFields(releaseInfo) {
  if (!releaseInfo) return {};
  return {
    layout: releaseInfo.layout,
    release: releaseInfo.release,
    releaseSeq: releaseInfo.releaseSeq,
    packId: releaseInfo.packId,
    ...(releaseInfo.segmentManifestKey
      ? { segmentManifestKey: releaseInfo.segmentManifestKey }
      : {}),
  };
}

function resolveBundleAsset(bundle, asset) {
  const rel = validateObjectKey(String(asset?.url ?? "").replace(/^\/+/, ""), "manifest asset URL");
  if (!bundle.segmentMap) {
    return {
      key: bundle.prefix ? `${bundle.prefix}/${rel}` : rel,
      assetMeta: asset,
    };
  }
  const seg = bundle.segmentMap.get(rel);
  if (!seg) {
    throw new Error(`segment_manifest.json missing asset '${rel}'`);
  }
  if (asset?.nbytes !== undefined) {
    if (!Number.isSafeInteger(asset.nbytes) || asset.nbytes < 0) {
      throw new Error(`Invalid manifest nbytes for '${rel}': ${String(asset.nbytes)}`);
    }
    if (asset.nbytes !== seg.nbytes) {
      throw new Error(
        `segment_manifest.json nbytes mismatch for '${rel}': manifest=${asset.nbytes} vs segment=${seg.nbytes}`,
      );
    }
  }
  if (asset?.sha256 !== undefined && asset?.sha256 !== null) {
    const assetHex = normalizeSha256HexStrict(asset.sha256, `manifest.assets[${rel}].sha256`);
    if (assetHex !== seg.shaHex) {
      throw new Error(
        `segment_manifest.json sha256 mismatch for '${rel}': manifest=${assetHex} vs segment=${seg.shaHex}`,
      );
    }
  }
  if (typeof asset?.etag === "string") {
    const mEtag = SHA256_TAG_RE.exec(asset.etag.trim());
    if (mEtag) {
      const etagHex = (mEtag[1] || mEtag[2]).toLowerCase();
      if (etagHex !== seg.shaHex) {
        throw new Error(
          `segment_manifest.json etag sha256 mismatch for '${rel}': manifest=${etagHex} vs segment=${seg.shaHex}`,
        );
      }
    }
  }
  return {
    key: seg.objectKey,
    assetMeta: {
      ...asset,
      nbytes: seg.nbytes,
      sha256: `sha256:${seg.shaHex}`,
    },
  };
}

function parseSegmentManifest(rawObj) {
  if (!isPlainObject(rawObj)) {
    throw new Error("segment_manifest.json must be a JSON object");
  }
  if (rawObj.schema !== SEGMENT_MANIFEST_SCHEMA || rawObj.schemaVersion !== 1) {
    throw new Error(
      `Unsupported segment_manifest schema '${String(rawObj.schema)}' v${String(rawObj.schemaVersion)}`,
    );
  }
  if (rawObj.layout !== undefined && rawObj.layout !== "content_addressed") {
    throw new Error(`Unsupported segment_manifest layout '${String(rawObj.layout)}'`);
  }
  if (!Number.isSafeInteger(rawObj.releaseSeq) || rawObj.releaseSeq < 1) {
    throw new Error(`segment_manifest.json invalid releaseSeq: ${String(rawObj.releaseSeq)}`);
  }
  if (!Array.isArray(rawObj.segments) || rawObj.segments.length === 0) {
    throw new Error("segment_manifest.json missing non-empty segments array");
  }
  const segmentMap = new Map();
  for (const entry of rawObj.segments) {
    if (!isPlainObject(entry)) {
      throw new Error("segment_manifest.json segment entry must be an object");
    }
    const rawRel = entry.relName !== undefined ? entry.relName : entry.segmentId;
    if (typeof rawRel !== "string") {
      throw new Error("segment_manifest.json segment entry missing string relName/segmentId");
    }
    const rel = validateObjectKey(rawRel, "segment relName");
    const objectKey = validateObjectKey(entry.objectKey, `segment[${rel}].objectKey`);
    const shaHex = normalizeSha256HexStrict(entry.sha256, `segment[${rel}].sha256`);
    const nbytes = entry.nbytes;
    if (!Number.isSafeInteger(nbytes) || nbytes < 0) {
      throw new Error(`segment_manifest.json invalid nbytes for '${rel}': ${String(nbytes)}`);
    }
    if (segmentMap.has(rel)) {
      throw new Error(`segment_manifest.json duplicate relName '${rel}'`);
    }
    segmentMap.set(rel, {
      relName: rel,
      objectKey,
      shaHex,
      nbytes,
      role: typeof entry.role === "string" ? entry.role : null,
      isRangeShard: Boolean(entry.isRangeShard),
    });
  }
  return {
    segmentMap,
    releaseInfo: {
      archive: typeof rawObj.archive === "string" ? rawObj.archive : null,
      release: typeof rawObj.releaseId === "string" ? rawObj.releaseId : null,
      releaseSeq: rawObj.releaseSeq,
      packId: typeof rawObj.packId === "string" ? rawObj.packId : null,
      layout: "content_addressed",
    },
  };
}

function parseArchivePointer(rawObj) {
  if (!isPlainObject(rawObj)) {
    throw new Error("latest.json pointer must be a JSON object");
  }
  if (rawObj.schema !== POINTER_SCHEMA || rawObj.schemaVersion !== 1) {
    throw new Error(
      `Unsupported archive pointer schema '${String(rawObj.schema)}' v${String(rawObj.schemaVersion)}`,
    );
  }
  if (typeof rawObj.release !== "string" || !rawObj.release) {
    throw new Error("latest.json pointer missing release");
  }
  if (!Number.isSafeInteger(rawObj.releaseSeq) || rawObj.releaseSeq < 1) {
    throw new Error(`latest.json pointer invalid releaseSeq: ${String(rawObj.releaseSeq)}`);
  }
  const packHex = normalizeSha256HexStrict(rawObj.packId, "latest.json packId");
  const packId = `sha256:${packHex}`;
  let layout;
  if (rawObj.layout === undefined) {
    layout = "release";
  } else if (rawObj.layout === "release" || rawObj.layout === "content_addressed") {
    layout = rawObj.layout;
  } else {
    throw new Error(`Unsupported latest.json pointer layout '${String(rawObj.layout)}'`);
  }
  const releasePrefix = validateObjectKey(rawObj.releasePrefix, "latest.json releasePrefix");
  let segmentManifestKey = null;
  let segmentManifestSha256 = null;
  if (layout === "content_addressed") {
    segmentManifestKey = validateObjectKey(rawObj.segmentManifestKey, "latest.json segmentManifestKey");
    const segHex = normalizeSha256HexStrict(rawObj.segmentManifestSha256, "latest.json segmentManifestSha256");
    segmentManifestSha256 = `sha256:${segHex}`;
  }
  return {
    archive: typeof rawObj.archive === "string" ? rawObj.archive : null,
    release: rawObj.release,
    releasePrefix,
    releaseSeq: rawObj.releaseSeq,
    packId,
    layout,
    segmentManifestKey,
    segmentManifestSha256,
  };
}

function dirnamePrefix(key) {
  const idx = key.lastIndexOf("/");
  return idx >= 0 ? key.slice(0, idx) : "";
}

function packPayloads(buffers) {
  const offsets = new Uint32Array(buffers.length + 1);
  let total = 0;
  for (let i = 0; i < buffers.length; i++) {
    total += buffers[i].byteLength;
    offsets[i + 1] = total;
  }
  const payloads = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < buffers.length; i++) {
    const b = buffers[i];
    if (b.byteLength > 0) {
      payloads.set(b, off);
      off += b.byteLength;
    }
  }
  return { payloads, offsets };
}

function freeHandleSafe(handle) {
  if (handle && typeof handle.free === "function") {
    try {
      handle.free();
    } catch {
      // Ignore double-free during cleanup.
    }
  }
}

function freeBundle(bundle) {
  if (!bundle) return;
  freeHandleSafe(bundle.ivfEngine);
  freeHandleSafe(bundle.sparseEngine);
  freeHandleSafe(bundle.exactEngine);
  freeHandleSafe(bundle.exactV2Engine);
  freeHandleSafe(bundle.roaringEngine);
  if (bundle.exactV2ShardLru) {
    bundle.exactV2ShardLru.clear();
  }
}

function getSparseTokenizer(bundle) {
  return bundle?.sparseTokenizer || "plain";
}

function assertNoUnsupportedEnStemError(err, fallbackMsg = "Unsupported en_stem query text") {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes("unsupported") ||
    msg.includes("non-ASCII") ||
    msg.includes("stopwords") ||
    msg.includes("en_stem")
  ) {
    throw new HttpError(501, msg);
  }
  throw new Error(msg || fallbackMsg);
}

function tokenizeEnStemForBundle(bundle, wasm, text) {
  if (typeof wasm?.tokenizeEnStemWasm !== "function") {
    throw new HttpError(501, "en_stem tokenization requires vpack-wasm tokenizeEnStemWasm");
  }
  const opts = { ...(bundle?.sparseMeta?.header || {}), ...(bundle?.sparseMeta || {}) };
  try {
    if (
      typeof wasm.tokenizeEnStemWithOptionsWasm === "function" &&
      (opts.lowercase !== undefined ||
        opts.minTokenLen !== undefined ||
        opts.dehyphenateLinebreaks !== undefined)
    ) {
      return wasm.tokenizeEnStemWithOptionsWasm(
        text,
        opts.lowercase !== false,
        Number(opts.minTokenLen ?? 1),
        opts.dehyphenateLinebreaks === true,
      );
    }
    return wasm.tokenizeEnStemWasm(text);
  } catch (err) {
    assertNoUnsupportedEnStemError(err, "en_stem tokenization failed");
  }
}

function parseOptionalAlias(obj, primary, alias, label) {
  const hasPrimary = Object.prototype.hasOwnProperty.call(obj, primary);
  const hasAlias = alias !== null && Object.prototype.hasOwnProperty.call(obj, alias);
  if (hasPrimary && hasAlias) {
    throw new HttpError(400, `Specify either ${primary} or ${alias}, not both`);
  }
  if (hasPrimary) {
    if (obj[primary] === null) throw new HttpError(400, `${label} must not be null`);
    return { present: true, value: obj[primary] };
  }
  if (hasAlias) {
    if (obj[alias] === null) throw new HttpError(400, `${label} must not be null`);
    return { present: true, value: obj[alias] };
  }
  return { present: false, value: undefined };
}

function validateRoaringFilterMap(rawVal, label) {
  if (!isPlainObject(rawVal)) {
    throw new HttpError(400, `${label} must be a JSON object`);
  }
  const keys = Object.keys(rawVal);
  if (keys.length > MAX_ROARING_FILTER_FIELDS) {
    throw new HttpError(400, `${label} exceeds max fields (${MAX_ROARING_FILTER_FIELDS})`);
  }
  const out = Object.create(null);
  let totalValues = 0;
  for (const field of keys) {
    if (!field || FORBIDDEN_OBJECT_KEYS.has(field) || field.includes("\0")) {
      throw new HttpError(400, `Invalid filter field name in ${label}`);
    }
    const vals = rawVal[field];
    if (!Array.isArray(vals)) {
      throw new HttpError(400, `${label}.${field} must be an array of strings`);
    }
    if (vals.length > MAX_ROARING_FILTER_VALUES) {
      throw new HttpError(400, `${label}.${field} exceeds max values (${MAX_ROARING_FILTER_VALUES})`);
    }
    const clean = [];
    for (const v of vals) {
      if (typeof v !== "string" || v.includes("\0")) {
        throw new HttpError(400, `${label}.${field} entries must be valid strings`);
      }
      clean.push(v);
      totalValues += 1;
    }
    if (totalValues > MAX_ROARING_FILTER_VALUES * 2) {
      throw new HttpError(400, `${label} exceeds total value budget`);
    }
    out[field] = clean;
  }
  return out;
}

function validateRoaringStringList(rawVal, label, maxItems) {
  if (!Array.isArray(rawVal)) {
    throw new HttpError(400, `${label} must be an array of strings`);
  }
  if (rawVal.length > maxItems) {
    throw new HttpError(400, `${label} exceeds max length (${maxItems})`);
  }
  const out = [];
  for (const item of rawVal) {
    if (typeof item !== "string" || !item || FORBIDDEN_OBJECT_KEYS.has(item) || item.includes("\0")) {
      throw new HttpError(400, `${label} entries must be non-empty field names`);
    }
    out.push(item);
  }
  return out;
}

function parseExactFilterArgs(body) {
  const fOpt = parseOptionalAlias(body, "filters", null, "filters");
  const faOpt = parseOptionalAlias(body, "filters_all", "filtersAll", "filters_all");
  const mfOpt = parseOptionalAlias(body, "missing_filters", "missingFilters", "missing_filters");
  const idOpt = parseOptionalAlias(body, "include_descendants", "includeDescendants", "include_descendants");
  if (!fOpt.present && !faOpt.present && !mfOpt.present && !idOpt.present) {
    return null;
  }
  const filters = fOpt.present ? validateRoaringFilterMap(fOpt.value, "filters") : Object.create(null);
  const filtersAll = faOpt.present ? validateRoaringFilterMap(faOpt.value, "filters_all") : Object.create(null);
  const missingFilters = mfOpt.present
    ? validateRoaringStringList(mfOpt.value, "missing_filters", MAX_ROARING_FILTER_FIELDS)
    : [];
  let includeDescendants = false;
  if (idOpt.present) {
    if (typeof idOpt.value !== "boolean") {
      throw new HttpError(400, "include_descendants must be a boolean");
    }
    includeDescendants = idOpt.value;
  }
  for (const f of missingFilters) {
    if (Object.prototype.hasOwnProperty.call(filtersAll, f)) {
      throw new HttpError(400, `Cannot combine missing_filters with filters_all on '${f}'`);
    }
  }
  const active =
    Object.values(filters).some((arr) => arr.length > 0) ||
    Object.values(filtersAll).some((arr) => arr.length > 0) ||
    missingFilters.length > 0;
  if (!active && !idOpt.present) return null;
  return {
    active,
    filters,
    filters_all: filtersAll,
    missing_filters: missingFilters,
    include_descendants: includeDescendants,
  };
}

function parseIdentifierParam(body) {
  const hasIdent = Object.prototype.hasOwnProperty.call(body, "identifier") && body.identifier !== null;
  let identifier = null;
  if (hasIdent) {
    if (typeof body.identifier !== "string") {
      throw new HttpError(400, "identifier must be a non-empty string");
    }
    const trimmed = body.identifier.trim();
    if (!trimmed || [...body.identifier].length > MAX_IDENTIFIER_CHARS || body.identifier.includes("\0")) {
      throw new HttpError(400, `Use a nonempty exact identifier of at most ${MAX_IDENTIFIER_CHARS} characters`);
    }
    identifier = body.identifier;
  }
  const scopeOpt = parseOptionalAlias(body, "identifierScope", "scope", "identifierScope");
  let identifierScope = null;
  if (scopeOpt.present) {
    if (identifier === null) {
      throw new HttpError(400, "identifierScope/scope requires identifier");
    }
    if (typeof scopeOpt.value !== "string" || !scopeOpt.value || scopeOpt.value.includes("\0")) {
      throw new HttpError(400, "identifierScope must be a non-empty string");
    }
    identifierScope = scopeOpt.value;
  }
  return { identifier, identifierScope };
}

function hasAnyDenyBit(denyBits) {
  if (!denyBits) return false;
  for (let i = 0; i < denyBits.length; i++) {
    if (denyBits[i] !== 0) return true;
  }
  return false;
}

function invertAllowBitset(allowBits, numDocs) {
  const nBytes = Math.ceil(numDocs / 8);
  const deny = new Uint8Array(nBytes);
  for (let i = 0; i < nBytes; i++) {
    deny[i] = (~(allowBits[i] ?? 0)) & 0xff;
  }
  const rem = numDocs & 7;
  if (rem !== 0 && nBytes > 0) {
    deny[nBytes - 1] &= (1 << rem) - 1;
  }
  return deny;
}

function mergeDenyMasks(baseBits, extraBits, numDocs) {
  if (!baseBits) return extraBits;
  if (!extraBits) return baseBits;
  const nBytes = Math.ceil(numDocs / 8);
  const out = new Uint8Array(nBytes);
  for (let i = 0; i < nBytes; i++) {
    out[i] = (baseBits[i] ?? 0) | (extraBits[i] ?? 0);
  }
  return out;
}

async function loadRoaringDirFromAsset(resolver, asset, numDocs, transport, wasm) {
  if (!wasm?.RoaringRangeHandle || typeof wasm.RoaringRangeHandle.planDirRangesJson !== "function") {
    return null;
  }
  const resolved = resolveBundleAsset(resolver, asset);
  const { key, assetMeta } = resolved;
  const totalLen = Number(assetMeta.nbytes ?? 0);
  if (!Number.isSafeInteger(totalLen) || totalLen < 16) {
    throw new Error("assets.filtersRoar requires safe integer nbytes >= 16");
  }

  let prefixBytes = null;
  let suffixStart = -1;
  let suffixBytes = new Uint8Array(0);
  if (
    Number.isSafeInteger(assetMeta.dirPrefixEnd) &&
    assetMeta.dirPrefixEnd >= 16 &&
    assetMeta.dirPrefixEnd <= totalLen
  ) {
    const hasSuffix =
      Number.isSafeInteger(assetMeta.dirSuffixStart) &&
      Number.isSafeInteger(assetMeta.dirSuffixEnd) &&
      assetMeta.dirSuffixEnd > assetMeta.dirSuffixStart &&
      assetMeta.dirSuffixEnd <= totalLen;
    const [pBuf, sBuf] = await Promise.all([
      transport.getRangeBytes(key, 0, assetMeta.dirPrefixEnd, assetMeta),
      hasSuffix
        ? transport.getRangeBytes(key, assetMeta.dirSuffixStart, assetMeta.dirSuffixEnd, assetMeta)
        : Promise.resolve(new Uint8Array(0)),
    ]);
    prefixBytes = pBuf;
    if (hasSuffix) {
      suffixStart = assetMeta.dirSuffixStart;
      suffixBytes = sBuf;
    }
  } else {
    const probeEnd = Math.min(totalLen, ROARING_HEADER_PROBE_BYTES);
    let probe = await transport.getRangeBytes(key, 0, probeEnd, assetMeta);
    const reqHdr = wasm.RoaringRangeHandle.requiredHeaderBytes(probe.subarray(0, 16));
    if (reqHdr > totalLen) {
      throw new Error(`FSROAR01 headerLen ${reqHdr} exceeds file size ${totalLen}`);
    }
    if (probe.byteLength < reqHdr) {
      probe = await transport.getRangeBytes(key, 0, reqHdr, assetMeta);
    }
    const plan = JSON.parse(wasm.RoaringRangeHandle.planDirRangesJson(probe, totalLen));
    const hasSuffix =
      Number.isSafeInteger(plan.suffixStart) &&
      Number.isSafeInteger(plan.suffixEnd) &&
      plan.suffixEnd > plan.suffixStart;
    const needMorePrefix = plan.prefixEnd > probe.byteLength;
    const [pBuf, sBuf] = await Promise.all([
      needMorePrefix
        ? transport.getRangeBytes(key, 0, plan.prefixEnd, assetMeta)
        : Promise.resolve(probe.subarray(0, plan.prefixEnd)),
      hasSuffix
        ? transport.getRangeBytes(key, plan.suffixStart, plan.suffixEnd, assetMeta)
        : Promise.resolve(new Uint8Array(0)),
    ]);
    prefixBytes = pBuf;
    if (hasSuffix) {
      suffixStart = plan.suffixStart;
      suffixBytes = sBuf;
    }
  }

  const handle =
    suffixStart >= 0
      ? wasm.RoaringRangeHandle.fromDirSlices(prefixBytes, suffixStart, suffixBytes, totalLen)
      : wasm.RoaringRangeHandle.fromDirPrefix(prefixBytes, totalLen);
  try {
    const meta = JSON.parse(handle.metaJson());
    if (meta.numDocs !== numDocs) {
      throw new Error(`filters.roar numDocs=${meta.numDocs} != manifest numDocs=${numDocs}`);
    }
    return { roaringEngine: handle, roaringMeta: meta, roaringAsset: resolved };
  } catch (err) {
    freeHandleSafe(handle);
    throw err;
  }
}

const SINGLE_FLIGHT_POLL_BACKOFF_MS = [15, 25, 40, 60, 80, 100];
const SINGLE_FLIGHT_MAX_WAIT_MS = 5000;
const SINGLE_FLIGHT_STALE_MS = 8000;
const LARGE_SPARSE_META_SERIALIZE_BYTES = 4 * 1024 * 1024;
let singleFlightSeq = 0;

/**
 * Cloudflare `workerd`-safe single-flight helper that stores ONLY primitive
 * `{ id, startedAt }` metadata in `inFlightMap` (never a cross-request `Promise`,
 * callback, or R2/Response I/O object). Waiting requests poll via request-local
 * `setTimeout` strictly within their own `IoContext`. On stale/aborted leader
 * takeover, a single follower atomically overwrites `{ id, startedAt }` so peer
 * followers re-coalesce on the new leader instead of stampeding.
 */
async function runSingleFlightTimestamp(inFlightMap, key, tryHit, runLoad) {
  const immediate = tryHit();
  if (immediate !== null && immediate !== undefined && immediate !== false) {
    return immediate;
  }
  if (!inFlightMap) {
    return runLoad();
  }
  let waitedMs = 0;
  let pollIdx = 0;
  let observedId = null;
  let takeoverResets = 0;
  while (true) {
    const current = inFlightMap.get(key);
    if (current !== undefined) {
      if (observedId === null) {
        observedId = current.id;
      } else if (current.id !== observedId) {
        // Another follower took over leadership; re-coalesce once without stampeding.
        observedId = current.id;
        if (takeoverResets < 1) {
          takeoverResets += 1;
          waitedMs = 0;
          pollIdx = 0;
        }
      }
      const age = Date.now() - current.startedAt;
      if (age < SINGLE_FLIGHT_STALE_MS && waitedMs < SINGLE_FLIGHT_MAX_WAIT_MS) {
        const stepMs =
          SINGLE_FLIGHT_POLL_BACKOFF_MS[
            Math.min(pollIdx, SINGLE_FLIGHT_POLL_BACKOFF_MS.length - 1)
          ];
        pollIdx += 1;
        await new Promise((resolve) => setTimeout(resolve, stepMs));
        waitedMs += stepMs;
        const after = tryHit();
        if (after !== null && after !== undefined && after !== false) {
          return after;
        }
        continue;
      }
      // Stale leader (e.g. client disconnect canceled leader IoContext without running finally)
      // or wait cap exceeded: atomically claim leadership so siblings re-coalesce on us.
    }
    const entry = { id: ++singleFlightSeq, startedAt: Date.now() };
    inFlightMap.set(key, entry);
    try {
      return await runLoad();
    } finally {
      if (inFlightMap.get(key)?.id === entry.id) {
        inFlightMap.delete(key);
      }
    }
  }
}

/**
 * Returns the largest priority-ordered prefix length `k` (`0..spans.length`) whose
 * spans coalesce cleanly under `opts` (`maxRequests`, `maxBridgeBytes`, `maxSpanBytes`)
 * without bridging multi-megabyte gaps on multi-GB shards.
 */
function selectCoalescablePrefix(transport, spans, opts) {
  if (!spans || spans.length === 0) return 0;
  const maxReq = opts?.maxRequests ?? transport.remainingSubrequests();
  if (!Number.isFinite(maxReq) || maxReq <= 0) return 0;
  try {
    transport.coalesce(spans, opts);
    return spans.length;
  } catch {
    // Fall through to binary search on priority-ordered prefix.
  }
  let lo = 0;
  let hi = spans.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    try {
      transport.coalesce(spans.slice(0, mid), opts);
      lo = mid;
    } catch {
      hi = mid - 1;
    }
  }
  return lo;
}

function getBundleLazyInFlight(bundle) {
  if (!bundle._lazyInFlight) {
    bundle._lazyInFlight = new Map();
  }
  return bundle._lazyInFlight;
}

function bundleCanExactV2(bundle, wasm) {
  return Boolean(
    bundle?.exactV2Engine ||
      ((bundle?.exactV2MetaAsset || bundle?.exactV2Shards) &&
        wasm?.ExactKeyV2RangeHandle?.fromMetaBytes),
  );
}

function bundleCanExactV1(bundle, wasm) {
  return Boolean(
    bundle?.exactEngine ||
      (bundle?.exactMetaAsset && wasm?.ExactKeyRangeHandle?.fromMetaBytes),
  );
}

function bundleCanExact(bundle, wasm) {
  return bundleCanExactV2(bundle, wasm) || bundleCanExactV1(bundle, wasm);
}

async function ensureExactLoaded(bundle, transport, wasm) {
  if (bundle.exactV2Engine || bundle.exactEngine) return true;
  if (bundle.exactV2Shards && wasm?.ExactKeyV2RangeHandle?.fromMetaBytes) {
    return true;
  }
  if (bundle.exactV2MetaAsset && wasm?.ExactKeyV2RangeHandle?.fromMetaBytes) {
    return runSingleFlightTimestamp(
      getBundleLazyInFlight(bundle),
      "exactV2",
      () => Boolean(bundle.exactV2Engine),
      async () => {
        if (bundle.exactV2Engine) return true;
        const rawBytes = await transport.getWholeBytes(
          bundle.exactV2MetaAsset.key,
          bundle.exactV2MetaAsset.assetMeta,
        );
        const engine = wasm.ExactKeyV2RangeHandle.fromMetaBytes(rawBytes);
        try {
          const meta = JSON.parse(engine.metaJson());
          validateFsek2EngineMeta(meta, {
            numDocs: bundle.numDocs,
            pagesAsset: bundle.exactV2PagesAsset,
            extAsset: bundle.exactV2ExtAsset,
            normalizeSha256Hex: normalizeSha256HexStrict,
          });
          if (bundle.exactV2Engine) {
            freeHandleSafe(engine);
            return true;
          }
          bundle.exactV2Engine = engine;
          bundle.exactV2Meta = meta;
          return true;
        } catch (err) {
          freeHandleSafe(engine);
          throw err;
        }
      },
    );
  }
  if (!bundle.exactMetaAsset || !wasm?.ExactKeyRangeHandle?.fromMetaBytes) return false;
  return runSingleFlightTimestamp(
    getBundleLazyInFlight(bundle),
    "exact",
    () => (bundle.exactEngine ? true : false),
    async () => {
      if (bundle.exactEngine) return true;
      const rawBytes = await transport.getWholeBytes(bundle.exactMetaAsset.key, bundle.exactMetaAsset.assetMeta);
      const engine = wasm.ExactKeyRangeHandle.fromMetaBytes(rawBytes);
      try {
        const meta = JSON.parse(engine.metaJson());
        if (meta.numDocs !== bundle.numDocs) {
          throw new Error(`exact_keys numDocs=${meta.numDocs} != manifest numDocs=${bundle.numDocs}`);
        }
        if (bundle.exactEngine) {
          freeHandleSafe(engine);
          return true;
        }
        bundle.exactEngine = engine;
        bundle.exactMeta = meta;
        return true;
      } catch (err) {
        freeHandleSafe(engine);
        throw err;
      }
    },
  );
}

async function ensureRoaringLoaded(bundle, transport, wasm) {
  if (bundle.roaringEngine) return true;
  if (!bundle.filtersRoarAsset || !wasm?.RoaringRangeHandle) return false;
  return runSingleFlightTimestamp(
    getBundleLazyInFlight(bundle),
    "roaring",
    () => (bundle.roaringEngine ? true : false),
    async () => {
      if (bundle.roaringEngine) return true;
      const resolver = { prefix: bundle.prefix, segmentMap: bundle.segmentMap };
      const loaded = await loadRoaringDirFromAsset(
        resolver,
        bundle.filtersRoarAsset.rawAsset,
        bundle.numDocs,
        transport,
        wasm,
      );
      if (!loaded) return false;
      if (bundle.roaringEngine) {
        freeHandleSafe(loaded.roaringEngine);
        return true;
      }
      bundle.roaringEngine = loaded.roaringEngine;
      bundle.roaringMeta = loaded.roaringMeta;
      bundle.roaringAsset = loaded.roaringAsset;
      return true;
    },
  );
}

async function ensureDateU16Loaded(bundle, transport) {
  if (bundle.dateU16) return true;
  if (!bundle.dateU16Asset || !bundle.dateU16Meta) return false;
  return runSingleFlightTimestamp(
    getBundleLazyInFlight(bundle),
    "dateU16",
    () => (bundle.dateU16 ? true : false),
    async () => {
      if (bundle.dateU16) return true;
      const rawBytes = await transport.getWholeBytes(bundle.dateU16Asset.key, bundle.dateU16Asset.assetMeta);
      if (rawBytes.byteLength !== bundle.numDocs * 2) {
        throw new Error(
          `assets.dateU16 byteLength mismatch: expected ${bundle.numDocs * 2}, got ${rawBytes.byteLength}`,
        );
      }
      // Unconditional SHA-256 verification for fs-yt84 even if VERIFY_META_SHA256 is false.
      const gotSha = await sha256Hex(rawBytes);
      if (gotSha !== bundle.dateU16Meta.shaHex) {
        throw new Error(
          `assets.dateU16 SHA-256 mismatch: expected ${bundle.dateU16Meta.shaHex}, got ${gotSha}`,
        );
      }
      const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
      const arr = new Uint16Array(bundle.numDocs);
      for (let i = 0; i < bundle.numDocs; i++) {
        arr[i] = dv.getUint16(i * 2, true);
      }
      if (!bundle.dateU16) {
        bundle.dateU16 = arr;
      }
      return true;
    },
  );
}

async function runFsek2ExactLookup(bundle, identifier, scope, transport, policy) {
  if (!bundle.exactV2Engine) {
    throw new HttpError(
      501,
      "exact identifier lookup requires FSEK0002 exactKeysV2Meta and vpack-wasm ExactKeyV2RangeHandle",
    );
  }
  let plan1Str;
  try {
    plan1Str = bundle.exactV2Engine.planLookupRangesJson(identifier, scope ?? undefined);
  } catch (err) {
    assertNoUnsupportedEnStemError(err, "FSEK0002 exact identifier lookup failed");
  }
  const plan1 = JSON.parse(plan1Str);
  const pageList = (plan1.pageRanges || []).filter((r) => r.end > r.start);
  if (plan1.hit === false || pageList.length === 0) {
    return { pins: [], rangeGets: 0 };
  }
  const pAsset = bundle.exactV2PagesAsset;
  const eAsset = bundle.exactV2ExtAsset;
  const pagesAssetMeta =
    pAsset.assetMeta?.nbytes === undefined
      ? { ...(pAsset.assetMeta || {}), nbytes: bundle.exactV2Meta.pagesBytes }
      : pAsset.assetMeta;
  const pageSize = bundle.exactV2Meta.pageBytes;
  const totalBudget = Math.max(0, policy.maxRequests ?? transport.remainingSubrequests());
  let usedBudget = 0;
  const roundBudget = () => Math.max(0, Math.min(totalBudget - usedBudget, transport.remainingSubrequests()));
  const countRound = (keyList, cap) => {
    const nonEmpty = keyList.filter((r) => r.end > r.start);
    if (nonEmpty.length === 0) return 0;
    if (cap <= 0) return Infinity;
    try {
      return transport.coalesce(nonEmpty, { ...policy, maxRequests: cap }).length;
    } catch {
      return Infinity;
    }
  };

  const pageBudget = roundBudget();
  const pagePlanned = countRound(pageList, pageBudget);
  if (pageBudget <= 0 || pagePlanned > pageBudget) {
    return { pins: [], rangeGets: 0, degraded: true };
  }
  usedBudget += pagePlanned;
  const pageBufs = await transport.fetchCoalescedSpans(pAsset.key, pageList, pagesAssetMeta, {
    ...policy,
    maxRequests: pageBudget,
  });
  let rangeGets = pagePlanned;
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
  const extMap = new Map();
  if (follow.needsExt && extRanges.length > 0) {
    if (!eAsset) {
      throw new Error("FSEK0002 external pointer requested but assets.exactKeysV2Ext is missing");
    }
    const extAssetMeta =
      eAsset.assetMeta?.nbytes === undefined
        ? { ...(eAsset.assetMeta || {}), nbytes: bundle.exactV2Meta.extBytes }
        : eAsset.assetMeta;
    const extBudget = roundBudget();
    const extPlanned = countRound(extRanges, extBudget);
    if (extBudget <= 0 || extPlanned > extBudget) {
      return { pins: [], rangeGets, degraded: true };
    }
    usedBudget += extPlanned;
    const extBufs = await transport.fetchCoalescedSpans(eAsset.key, extRanges, extAssetMeta, {
      ...policy,
      maxRequests: extBudget,
    });
    rangeGets += extPlanned;
    extRanges.forEach((r, i) => extMap.set(`${r.start}:${r.end}`, extBufs[i]));
  }

  const extEntries = Array.from(extMap.entries()).map(([k, buf]) => {
    const [s] = k.split(":");
    return { start: Number(s), buf };
  });
  extEntries.sort((a, b) => a.start - b.start);
  const extStarts = Float64Array.from(extEntries.map((x) => x.start));
  const extPacked = packPayloads(extEntries.map((x) => x.buf));

  const res = JSON.parse(
    bundle.exactV2Engine.resolveFromSlicesJson(
      identifier,
      scope ?? undefined,
      ids,
      packedPages,
      extStarts,
      extPacked.offsets,
      extPacked.payloads,
    ),
  );
  return { pins: Array.isArray(res.pins) ? res.pins : [], rangeGets };
}

async function runFsekExactLookup(
  bundle,
  identifier,
  scope,
  transport,
  policy,
  wasm = null,
  maxShardMetaEntries = DEFAULT_MAX_META_ENTRIES,
) {
  if (bundle.exactV2Engine) {
    return runFsek2ExactLookup(bundle, identifier, scope, transport, policy);
  }
  if (bundle.exactV2Shards && wasm?.ExactKeyV2RangeHandle?.fromMetaBytes) {
    const shard = await selectExactV2Shard(bundle.exactV2Shards, identifier);
    if (!shard) {
      return { pins: [], rangeGets: 0 };
    }
    if (!bundle.exactV2ShardLru) {
      bundle.exactV2ShardLru = createExactV2ShardLru({
        maxEntries: maxShardMetaEntries,
        onEvict: (entry) => freeHandleSafe(entry?.exactV2Engine),
      });
    }
    const cacheKey = `shard:${shard.shardId}:${shard.metaAsset.assetMeta?.sha256 || ""}`;
    let loadedMetaHere = false;
    let lease = bundle.exactV2ShardLru.get(cacheKey);
    if (!lease) {
      const reqBudget = policy.maxRequests ?? transport.remainingSubrequests();
      if (reqBudget <= 0 || transport.remainingSubrequests() <= 0) {
        return { pins: [], rangeGets: 0, degraded: true };
      }
      try {
        lease = await bundle.exactV2ShardLru.getOrLoad(cacheKey, async () => {
          loadedMetaHere = true;
          const rawBytes = await transport.getWholeBytes(
            shard.metaAsset.key,
            shard.metaAsset.assetMeta,
          );
          if (shard.pinnedMetaBytes !== undefined && rawBytes.byteLength !== shard.pinnedMetaBytes) {
            throw new Error(
              `exact_keys_v2 shard=${shard.shardId} meta byteLength=${rawBytes.byteLength} != pinnedMetaBytes=${shard.pinnedMetaBytes}`,
            );
          }
          const engine = wasm.ExactKeyV2RangeHandle.fromMetaBytes(rawBytes);
          try {
            const meta = JSON.parse(engine.metaJson());
            validateFsek2EngineMeta(meta, {
              numDocs: bundle.numDocs,
              pagesAsset: shard.pagesAsset,
              extAsset: shard.extAsset,
              normalizeSha256Hex: normalizeSha256HexStrict,
            });
            return {
              exactV2Engine: engine,
              exactV2Meta: meta,
              exactV2PagesAsset: shard.pagesAsset,
              exactV2ExtAsset: shard.extAsset,
            };
          } catch (err) {
            freeHandleSafe(engine);
            throw err;
          }
        });
      } catch (err) {
        if (isSubrequestBudgetError(err)) {
          return { pins: [], rangeGets: 0, degraded: true };
        }
        throw err;
      }
    }
    const metaSubUsed = loadedMetaHere ? 1 : 0;
    const remPolicy =
      policy.maxRequests !== undefined
        ? { ...policy, maxRequests: Math.max(0, policy.maxRequests - metaSubUsed) }
        : policy;
    try {
      return await runFsek2ExactLookup(lease.value, identifier, scope, transport, remPolicy);
    } finally {
      lease.release();
    }
  }
  if (!bundle.exactEngine) {
    throw new HttpError(
      501,
      "exact identifier lookup requires FSEK0002 exactKeysV2Meta or FSEK0001 exactMeta and vpack-wasm ExactKeyV2RangeHandle or ExactKeyRangeHandle",
    );
  }
  let plan1Str;
  try {
    plan1Str = bundle.exactEngine.planLookupRangesJson(identifier, scope ?? undefined);
  } catch (err) {
    assertNoUnsupportedEnStemError(err, "FSEK0001 exact identifier lookup failed");
  }
  const plan1 = JSON.parse(plan1Str);
  const b1List = (plan1.b1Ranges || []).filter((r) => r.end > r.start);
  if (b1List.length === 0) {
    return { pins: [], rangeGets: 0 };
  }
  const bAsset = bundle.exactBucketsAsset;
  const eAsset = bundle.exactExtAsset;
  const bbLen = bundle.exactMeta.bucketBytes;
  const totalBudget = Math.max(0, policy.maxRequests ?? transport.remainingSubrequests());
  let usedBudget = 0;
  const roundBudget = () => Math.max(0, Math.min(totalBudget - usedBudget, transport.remainingSubrequests()));
  const countRound = (keyList, cap) => {
    const nonEmpty = keyList.filter((r) => r.end > r.start);
    if (nonEmpty.length === 0) return 0;
    if (cap <= 0) return Infinity;
    try {
      return transport.coalesce(nonEmpty, { ...policy, maxRequests: cap }).length;
    } catch {
      return Infinity;
    }
  };

  const b1Budget = roundBudget();
  const b1Planned = countRound(b1List, b1Budget);
  if (b1Budget <= 0 || b1Planned > b1Budget) {
    return { pins: [], rangeGets: 0, degraded: true };
  }
  usedBudget += b1Planned;
  const b1Bufs = await transport.fetchCoalescedSpans(bAsset.key, b1List, bAsset.assetMeta, {
    ...policy,
    maxRequests: b1Budget,
  });
  let rangeGets = b1Planned;
  const bucketMap = new Map();
  b1List.forEach((b, i) => bucketMap.set(b.bucketId, b1Bufs[i]));

  const packBuckets = () => {
    const ids = Uint32Array.from(Array.from(bucketMap.keys()).sort((a, b) => a - b));
    const packed = new Uint8Array(ids.length * bbLen);
    ids.forEach((bid, i) => packed.set(bucketMap.get(bid), i * bbLen));
    return { ids, packed };
  };

  let packedB = packBuckets();
  let follow = JSON.parse(bundle.exactEngine.planFollowupRangesJson(plan1Str, packedB.ids, packedB.packed));
  const extMap = new Map();

  if (follow.needsBuckets && follow.retryBuckets?.length > 0) {
    const retryList = follow.retryBuckets.filter((r) => r.end > r.start && !bucketMap.has(r.bucketId));
    if (retryList.length > 0) {
      const retryBudget = roundBudget();
      const retryPlanned = countRound(retryList, retryBudget);
      if (retryBudget <= 0 || retryPlanned > retryBudget) {
        return { pins: [], rangeGets, degraded: true };
      }
      usedBudget += retryPlanned;
      const retryBufs = await transport.fetchCoalescedSpans(bAsset.key, retryList, bAsset.assetMeta, {
        ...policy,
        maxRequests: retryBudget,
      });
      rangeGets += retryPlanned;
      retryList.forEach((b, i) => bucketMap.set(b.bucketId, retryBufs[i]));
      packedB = packBuckets();
      if (eAsset) {
        follow = JSON.parse(bundle.exactEngine.planFollowupRangesJson(plan1Str, packedB.ids, packedB.packed));
      }
    }
  }

  const extRanges = (follow.extRanges || []).filter((r) => r.end > r.start);
  if (extRanges.length > 0) {
    if (!eAsset) {
      throw new Error("FSEK0001 external pointer requested but assets.exactExt is missing");
    }
    const extBudget = roundBudget();
    const extPlanned = countRound(extRanges, extBudget);
    if (extBudget <= 0 || extPlanned > extBudget) {
      return { pins: [], rangeGets, degraded: true };
    }
    usedBudget += extPlanned;
    const extBufs = await transport.fetchCoalescedSpans(eAsset.key, extRanges, eAsset.assetMeta, {
      ...policy,
      maxRequests: extBudget,
    });
    rangeGets += extPlanned;
    extRanges.forEach((r, i) => extMap.set(`${r.start}:${r.end}`, extBufs[i]));
  }

  const extEntries = Array.from(extMap.entries()).map(([k, buf]) => {
    const [s] = k.split(":");
    return { start: Number(s), buf };
  });
  extEntries.sort((a, b) => a.start - b.start);
  const extStarts = Float64Array.from(extEntries.map((x) => x.start));
  const extPacked = packPayloads(extEntries.map((x) => x.buf));

  const res = JSON.parse(
    bundle.exactEngine.resolveFromSlicesJson(
      identifier,
      scope ?? undefined,
      packedB.ids,
      packedB.packed,
      extStarts,
      extPacked.offsets,
      extPacked.payloads,
    ),
  );
  return { pins: Array.isArray(res.pins) ? res.pins : [], rangeGets };
}

async function fetchRoaringSlices(bundle, ranges, transport) {
  if (!ranges || ranges.length === 0) {
    return { starts: new Float64Array(0), offsets: new Uint32Array(0), payloads: new Uint8Array(0), rangeGets: 0 };
  }
  const { key, assetMeta } = bundle.roaringAsset;
  const bufs = await Promise.all(
    ranges.map((r) => transport.getRangeBytes(key, r.start, r.end, assetMeta)),
  );
  const starts = Float64Array.from(ranges.map((r) => r.start));
  const packed = packPayloads(bufs);
  return { starts, offsets: packed.offsets, payloads: packed.payloads, rangeGets: ranges.length };
}

function planRoaringFilter(bundle, exactFilterSpec, maxRequests) {
  if (!bundle.roaringEngine || !bundle.roaringAsset) {
    throw new HttpError(501, "filters/filters_all/missing_filters require FSROAR01 filters.roar and vpack-wasm RoaringRangeHandle");
  }
  const reqJson = JSON.stringify({
    filters: exactFilterSpec.filters,
    filters_all: exactFilterSpec.filters_all,
    missing_filters: exactFilterSpec.missing_filters,
    include_descendants: exactFilterSpec.include_descendants,
  });
  let plan;
  try {
    plan = JSON.parse(bundle.roaringEngine.planFilterRangesJson(reqJson, Math.max(1, maxRequests)));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("unsupported")) throw new HttpError(501, msg);
    throw new HttpError(400, msg);
  }
  return { reqJson, plan };
}

async function validateRoaringFilterPlanOnly(
  bundle,
  exactFilterSpec,
  transport,
  wasm,
  maxRequests = MAX_ROARING_RANGE_REQUESTS,
) {
  await ensureRoaringLoaded(bundle, transport, wasm);
  const effMax = Math.max(0, Math.min(maxRequests, transport.remainingSubrequests()));
  planRoaringFilter(bundle, exactFilterSpec, effMax);
}

async function runRoaringFilter(bundle, exactFilterSpec, transport, maxRequests = MAX_ROARING_RANGE_REQUESTS) {
  const effMax = Math.max(0, Math.min(maxRequests, transport.remainingSubrequests()));
  const { reqJson, plan } = planRoaringFilter(bundle, exactFilterSpec, effMax);
  if (plan.emptyMatch) {
    return { emptyMatch: true, allowBits: null, denyBits: null, rangeGets: 0 };
  }
  const ranges = plan.ranges || [];
  if (ranges.length > effMax) {
    // Fail closed under exhausted/tight budget so unfiltered docs never leak past an exact Roaring filter.
    return { emptyMatch: true, allowBits: null, denyBits: null, rangeGets: 0, degraded: true };
  }
  const fetched = await fetchRoaringSlices(bundle, ranges, transport);
  const allowBits = bundle.roaringEngine.evalFilterAllowBitset(
    reqJson,
    fetched.starts,
    fetched.offsets,
    fetched.payloads,
  );
  return {
    emptyMatch: false,
    allowBits,
    denyBits: invertAllowBitset(allowBits, bundle.numDocs),
    rangeGets: fetched.rangeGets,
  };
}

async function runRoaringFacets(bundle, facetSpec, transport) {
  if (!bundle.roaringEngine || !bundle.roaringAsset) {
    throw new HttpError(501, "Roaring facet counting requires FSROAR01 filters.roar and vpack-wasm RoaringRangeHandle");
  }
  const reqJson = JSON.stringify(facetSpec);
  let plan;
  try {
    plan = JSON.parse(bundle.roaringEngine.planFacetRangesJson(reqJson, MAX_ROARING_RANGE_REQUESTS));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("unsupported")) throw new HttpError(501, msg);
    throw new HttpError(400, msg);
  }
  const fetched = plan.needsRanges
    ? await fetchRoaringSlices(bundle, plan.ranges || [], transport)
    : { starts: new Float64Array(0), offsets: new Uint32Array(0), payloads: new Uint8Array(0), rangeGets: 0 };
  const counted = JSON.parse(
    bundle.roaringEngine.countFacetFromSlicesJson(
      reqJson,
      fetched.starts,
      fetched.offsets,
      fetched.payloads,
    ),
  );
  return {
    available: true,
    ...counted,
    roaringRangeGets: fetched.rangeGets,
  };
}

function trimPositiveHits(ids, scores, count) {
  let n = 0;
  for (let i = 0; i < count; i++) {
    if (ids[i] >= 0 && scores[i] > 0 && Number.isFinite(scores[i])) {
      n += 1;
    } else {
      break;
    }
  }
  return n;
}

function filterTombstones(ids, scores, count, tombBits, targetK) {
  const outIds = [];
  const outScores = [];
  for (let i = 0; i < count && outIds.length < targetK; i++) {
    const id = ids[i];
    const sc = scores[i];
    if (id < 0 || !Number.isFinite(sc)) break;
    if (tombBits && isDocTombstoned(tombBits, id)) continue;
    outIds.push(id);
    outScores.push(sc);
  }
  return { ids: outIds, scores: outScores };
}

function fuseTmmCcJs(denseIds, denseScores, sparseIds, sparseScores, sparseWeight, topK) {
  const wS = Number.isFinite(sparseWeight) ? Math.min(1, Math.max(0, sparseWeight)) : 0.25;
  const wD = 1 - wS;
  const fused = new Map();

  const accum = (ids, scores, weight, tmin) => {
    if (weight <= 0) return;
    const dedup = new Map();
    for (let i = 0; i < Math.min(ids.length, scores.length); i++) {
      const id = ids[i];
      const sc = scores[i];
      if (id < 0 || !Number.isFinite(sc)) continue;
      const prev = dedup.get(id);
      if (prev === undefined || sc > prev) dedup.set(id, sc);
    }
    if (dedup.size === 0) return;
    let lo = Infinity;
    let hi = -Infinity;
    for (const sc of dedup.values()) {
      if (sc < lo) lo = sc;
      if (sc > hi) hi = sc;
    }
    const base = tmin === null ? lo : Math.min(tmin, lo);
    const span = hi - base;
    if (!(span > 1e-12)) {
      for (const id of dedup.keys()) fused.set(id, (fused.get(id) ?? 0) + weight);
      return;
    }
    for (const [id, sc] of dedup.entries()) {
      const norm = Math.min(1, Math.max(0, (sc - base) / span));
      fused.set(id, (fused.get(id) ?? 0) + weight * norm);
    }
  };

  accum(denseIds, denseScores, wD, null);
  accum(sparseIds, sparseScores, wS, 0.0);

  const ranked = Array.from(fused.entries()).map(([id, sc]) => ({ id, sc: Math.fround(sc) }));
  ranked.sort((a, b) => b.sc - a.sc || a.id - b.id);
  return ranked.slice(0, topK);
}

function fuseHybrid(wasm, denseIds, denseScores, sparseIds, sparseScores, sparseWeight, topK) {
  if (wasm && typeof wasm.fuseTmmCc === "function") {
    const outIds = new Int32Array(topK).fill(UNFILLED_ID);
    const outScores = new Float32Array(topK).fill(UNFILLED_SCORE);
    const got = wasm.fuseTmmCc(
      Int32Array.from(denseIds),
      Float32Array.from(denseScores),
      Int32Array.from(sparseIds),
      Float32Array.from(sparseScores),
      sparseWeight,
      topK,
      outIds,
      outScores,
    );
    const hits = [];
    for (let i = 0; i < got; i++) hits.push({ id: outIds[i], sc: outScores[i] });
    return hits;
  }
  return fuseTmmCcJs(denseIds, denseScores, sparseIds, sparseScores, sparseWeight, topK);
}

function planFsbmTerms(sparseHandle, sparseMeta, queryText, maxTerms, maxDfFrac = 0.25, extraTerms = null) {
  const isCorpus = sparseMeta.isCorpusIdf === true;
  const scoringDocs =
    isCorpus && sparseMeta.scoringDocs > 0 ? sparseMeta.scoringDocs : (sparseMeta.numDocs || 0);
  const effDf = isCorpus && sparseMeta.corpusDf ? sparseMeta.corpusDf : sparseMeta.termDf;
  const vocabSize = sparseMeta.vocabSize || 0;

  const planSinglePass = (text, limit, excludeTidSet) => {
    if (!text || limit <= 0) return [];
    let rawCap = Math.max(64, limit * 4);
    const maxCap = Math.max(rawCap, Math.min(vocabSize || 4096, 4096));
    let tids = new Uint32Array(rawCap);
    let weights = new Float32Array(rawCap);
    let nRaw = 0;

    while (true) {
      try {
        nRaw = sparseHandle.planRangeTerms(text, 0, tids, weights);
      } catch (err) {
        assertNoUnsupportedEnStemError(err, "planRangeTerms failed");
      }
      if (nRaw === rawCap && rawCap < maxCap) {
        rawCap = Math.min(maxCap, rawCap * 2);
        tids = new Uint32Array(rawCap);
        weights = new Float32Array(rawCap);
        continue;
      }
      break;
    }
    if (nRaw === 0) return [];

    const dfLim =
      maxDfFrac > 0 && maxDfFrac < 1 && scoringDocs > 0
        ? Math.ceil(maxDfFrac * scoringDocs)
        : scoringDocs;
    const filtered = [];
    const unfiltered = [];
    for (let i = 0; i < nRaw; i++) {
      const tid = tids[i];
      if (excludeTidSet && excludeTidSet.has(tid)) continue;
      const qtf = weights[i];
      const df = effDf && tid < effDf.length ? effDf[tid] : 1;
      if (df <= 0 || qtf <= 0) continue;
      const idf =
        scoringDocs > 0 ? Math.log(1 + (scoringDocs - df + 0.5) / (df + 0.5)) : 0;
      const item = { tid, qtf, score: qtf * idf };
      unfiltered.push(item);
      if (df <= dfLim) filtered.push(item);
    }
    const chosen = filtered.length > 0 ? filtered : unfiltered;
    if (limit > 0 && chosen.length > limit) {
      chosen.sort((a, b) => b.score - a.score || a.tid - b.tid);
      chosen.length = limit;
    }
    return chosen;
  };

  const chosen = planSinglePass(queryText, maxTerms, null);
  if (Array.isArray(extraTerms) && extraTerms.length > 0 && chosen.length < maxTerms) {
    const used = new Set(chosen.map((x) => x.tid));
    const extraChosen = planSinglePass(extraTerms.join(" "), maxTerms - chosen.length, used);
    for (const item of extraChosen) chosen.push(item);
  }
  if (chosen.length === 0) return { tids: new Uint32Array(0), weights: new Float32Array(0) };
  chosen.sort((a, b) => a.tid - b.tid);
  return {
    tids: Uint32Array.from(chosen.map((x) => x.tid)),
    weights: Float32Array.from(chosen.map((x) => x.qtf)),
  };
}

function makeTransport(env, ctx, wasm, bucket = env.SEARCH_BUCKET) {
  return new R2RangeTransport(bucket, {
    ctx,
    wasm,
    maxSubrequests: envInt(env.MAX_SUBREQUESTS, DEFAULT_MAX_SUBREQUESTS, 1, DEFAULT_MAX_SUBREQUESTS),
    maxParallelRanges: envInt(env.MAX_PARALLEL_RANGES, DEFAULT_MAX_PARALLEL_RANGES, 1, 50),
    verifyEtags: envBool(env.VERIFY_ETAGS, true),
    verifyMetaSha256: envBool(env.VERIFY_META_SHA256, true),
    enablePageCache: envBool(env.ENABLE_PAGE_CACHE, false),
    pageCacheBytes: envInt(env.PAGE_CACHE_BYTES, DEFAULT_PAGE_CACHE_BYTES, 4096, 4 * 1024 * 1024),
    maxCachePages: envInt(env.MAX_CACHE_PAGES, DEFAULT_MAX_CACHE_PAGES, 1, 4096),
  });
}

async function loadRangeBundleFromManifest(
  manifestKey,
  manifest,
  transport,
  wasm,
  { segmentMap = null, releaseInfo = null } = {},
) {
  const prefix = dirnamePrefix(manifestKey);
  const assets = manifest.assets;
  if (!isPlainObject(assets)) {
    throw new Error("range_manifest.json missing assets map");
  }
  if (manifest.hasDense !== undefined && typeof manifest.hasDense !== "boolean") {
    throw new Error("range_manifest.json hasDense must be a boolean");
  }
  const vectorSpace = parseOptionalVectorSpace(
    manifest.vectorSpace,
    "range_manifest.json.vectorSpace",
  );
  const hasIvfMeta = Boolean(assets.ivfMeta);
  const hasIvfClusters = Boolean(assets.ivfClusters);
  if (hasIvfMeta !== hasIvfClusters) {
    throw new Error(
      "range_manifest.json half-dense assets invalid: ivfMeta and ivfClusters must both be present or both omitted",
    );
  }
  if (manifest.hasDense === false) {
    if (hasIvfMeta || hasIvfClusters) {
      throw new Error("Lexical-only range_manifest.json (hasDense=false) must not declare ivfMeta/ivfClusters");
    }
    if (
      vectorSpace !== null ||
      (manifest.metric !== undefined && manifest.metric !== null) ||
      (manifest.vectorSpaceId !== undefined && manifest.vectorSpaceId !== null) ||
      (manifest.encoderModel !== undefined && manifest.encoderModel !== null) ||
      (manifest.canonicalDim !== undefined && manifest.canonicalDim !== null && manifest.canonicalDim !== 0)
    ) {
      throw new Error("Lexical-only range_manifest.json (hasDense=false) must not declare vector metadata");
    }
  } else if (manifest.hasDense === true && (!hasIvfMeta || !hasIvfClusters)) {
    throw new Error("range_manifest.json declares hasDense=true without ivfMeta/ivfClusters");
  }
  const primaryWindowFacet = parsePrimaryWindowFacet(manifest);
  const resolver = { prefix, segmentMap };

  // Cold-start P0 fix: never eagerly fetch exactMeta, filtersRoar, or dateU16 here.
  // groupIds is tiny (4 B/doc) and needed for default MaxP collapse, so pin when <= MAX_GROUP_IDS_PINNED_DOCS.
  const manifestNumDocs =
    manifest.numDocs !== undefined && manifest.numDocs !== null ? Number(manifest.numDocs) : null;
  const wantGroupIds =
    Boolean(assets.groupIds) &&
    (manifestNumDocs === null || (Number.isSafeInteger(manifestNumDocs) && manifestNumDocs >= 0 && manifestNumDocs <= MAX_GROUP_IDS_PINNED_DOCS));
  const sparseAssetTarget = assets.sparseMeta ? resolveBundleAsset(resolver, assets.sparseMeta) : null;
  const sparseAssetBytes = Number(sparseAssetTarget?.assetMeta?.nbytes ?? assets.sparseMeta?.nbytes ?? 0);
  const serializeLargeSparseFirst = Boolean(
    sparseAssetTarget &&
      wasm &&
      Number.isFinite(sparseAssetBytes) &&
      sparseAssetBytes > LARGE_SPARSE_META_SERIALIZE_BYTES,
  );
  const keys = [
    ...(serializeLargeSparseFirst ? [] : ["sparseMeta"]),
    "ivfMeta",
    "textMeta",
    "tombstones",
    ...(wantGroupIds ? ["groupIds"] : []),
  ].filter((k) => Boolean(assets[k]));

  let ivfEngine = null;
  let sparseEngine = null;
  try {
    let sparseKind = null;
    let sparseMeta = null;
    let sparseTokenizer = "plain";

    function initSparseFromBytes(spBytes) {
      const isFshi =
        spBytes.byteLength >= 4 &&
        spBytes[0] === 0x46 &&
        spBytes[1] === 0x53 &&
        spBytes[2] === 0x48 &&
        spBytes[3] === 0x49;
      if (isFshi) {
        sparseKind = "fshi0001";
        if (wasm && typeof wasm.HashInlineSparseHandle?.fromMetaBytes === "function") {
          // P0 RAM fix: keep ONLY lightweight JSON header metadata when WASM owns FSHI0001
          // (avoids duplicating binary_fuse8_u8 and hot_* TypedArrays onto the V8 heap).
          sparseEngine = wasm.HashInlineSparseHandle.fromMetaBytes(spBytes);
          const parsedHdr = parseContainerHeader(spBytes, "FSHI0001");
          let smJson = {};
          try {
            smJson = JSON.parse(sparseEngine.metaJson());
          } catch {
            // Fall back to parsed header metadata when metaJson is unavailable.
          }
          const hdr = parsedHdr.header || {};
          sparseMeta = {
            kind: "fshi0001",
            magic: "FSHI0001",
            numDocs: Number(smJson.numDocs ?? hdr.numDocs ?? 0),
            vocabSize: Number(smJson.vocabSize ?? hdr.vocabSize ?? 0),
            nnz: Number(smJson.nnz ?? hdr.nnz ?? 0),
            hotHeadSize: Number(smJson.hotHeadSize ?? hdr.hotHeadSize ?? 0),
            numBuckets: Number(smJson.numBuckets ?? hdr.numBuckets ?? 0),
            bucketBytes: Number(smJson.bucketBytes ?? hdr.bucketBytes ?? 0),
            inlineCapBytes: Number(smJson.inlineCapBytes ?? hdr.inlineCapBytes ?? 0),
            alphaTarget: smJson.alphaTarget ?? hdr.alphaTarget,
            valCodec: smJson.valCodec ?? hdr.valCodec,
            postingLayout: smJson.postingLayout ?? "interleaved",
            interleaved: true,
            blockSize: Number(smJson.blockSize ?? hdr.blockSize ?? 128),
            tokenizer:
              typeof smJson.tokenizer === "string"
                ? smJson.tokenizer
                : typeof hdr.tokenizer === "string"
                  ? hdr.tokenizer
                  : "plain",
            lowercase: smJson.lowercase ?? hdr.lowercase,
            minTokenLen: smJson.minTokenLen ?? hdr.minTokenLen,
            dehyphenateLinebreaks: smJson.dehyphenateLinebreaks ?? hdr.dehyphenateLinebreaks,
            header: hdr,
            wasmOnly: true,
          };
          sparseTokenizer = sparseMeta.tokenizer;
        } else {
          sparseMeta = parseHashInlineMeta(spBytes);
          const metaTok = sparseMeta?.tokenizer ?? sparseMeta?.header?.tokenizer;
          if (typeof metaTok === "string") {
            sparseTokenizer = metaTok;
          }
        }
      } else {
        sparseMeta = parseSparseMeta(spBytes);
        sparseKind = sparseMeta.kind;
        if (
          (sparseKind === "fsbm0002" || sparseKind === "fsbm0003") &&
          sparseMeta.interleaved &&
          sparseMeta.valCodec === "tf_optpfd"
        ) {
          const c = parseSectionedContainer(spBytes, ["FSBM0002", "FSBM0003"]);
          const blkOff = new Uint32Array(sparseMeta.vocabSize + 1);
          if (c.hasSection("term_block_offsets_u32") && c.requireSection("term_block_offsets_u32").nbytes > 0) {
            blkOff.set(c.copyTypedSection("term_block_offsets_u32", Uint32Array, sparseMeta.vocabSize + 1));
          } else {
            let acc = 0;
            for (let ti = 0; ti < sparseMeta.vocabSize; ti++) {
              acc += Math.ceil(sparseMeta.termDf[ti] / sparseMeta.blockSize);
              blkOff[ti + 1] = acc;
            }
          }
          sparseMeta.termBlockOffsets = blkOff;
          sparseMeta.blockAllTfEq1Bits = c.copySection("block_all_tf_eq_1_bits");
        }
        if (wasm && typeof wasm.SparseEngineHandle?.fromRangeMetaBytes === "function") {
          sparseEngine = wasm.SparseEngineHandle.fromRangeMetaBytes(spBytes);
          try {
            const smJson = JSON.parse(sparseEngine.metaJson());
            if (typeof smJson.tokenizer === "string") sparseTokenizer = smJson.tokenizer;
          } catch {
            // Keep default tokenizer if metaJson is absent.
          }
        } else if (sparseKind === "fsbm0002" || sparseKind === "fsbm0003") {
          sparseEngine = createPureJsFsbm2RangeEngine(spBytes);
        }
        const metaTok = sparseMeta?.tokenizer ?? sparseMeta?.header?.tokenizer;
        if (typeof metaTok === "string") {
          sparseTokenizer = metaTok;
        }
      }
    }

    // Fetch and instantiate large sparseMeta (>4 MiB, e.g. FSHI0001) BEFORE smaller
    // assets so the freed wasm-bindgen scratch slab is reused by ivf_rslm and raw
    // download buffers never pile up simultaneously inside a 128 MiB Worker isolate.
    if (serializeLargeSparseFirst) {
      let spBytes = await transport.getWholeBytes(sparseAssetTarget.key, sparseAssetTarget.assetMeta);
      initSparseFromBytes(spBytes);
      spBytes = null;
    }

    const buffers = new Map();
    await Promise.all(
      keys.map(async (k) => {
        const target = resolveBundleAsset(resolver, assets[k]);
        buffers.set(k, await transport.getWholeBytes(target.key, target.assetMeta));
      }),
    );

    if (buffers.has("sparseMeta")) {
      const spBytes = buffers.get("sparseMeta");
      buffers.delete("sparseMeta");
      initSparseFromBytes(spBytes);
    }

    let ivfMeta = null;
    if (buffers.has("ivfMeta")) {
      const ivfBytes = buffers.get("ivfMeta");
      buffers.delete("ivfMeta");
      if (wasm && typeof wasm.IvfRslmShardEngine?.fromMetaBytes === "function") {
        // Skip parseIvfRslmMeta so cluster_offsets_u64/cluster_sizes_u32 are never copied onto V8 heap.
        ivfEngine = wasm.IvfRslmShardEngine.fromMetaBytes(ivfBytes);
        const container = parseSectionedContainer(ivfBytes, "FSRSLM01");
        const header = container.header ?? {};
        if (String(header.schemaVersion ?? "") !== "1") {
          throw new Error(`Unsupported FSRSLM01 schemaVersion='${String(header.schemaVersion ?? "")}'`);
        }
        const engineMeta =
          typeof ivfEngine?.metaJson === "function" ? JSON.parse(ivfEngine.metaJson() || "{}") : {};
        const dim = Number(engineMeta.dim ?? header.dim ?? 0);
        ivfMeta = {
          magic: "FSRSLM01",
          numDocs: Number(engineMeta.numDocs ?? header.numDocs ?? 0),
          nlist: Number(engineMeta.nlist ?? header.nlist ?? 0),
          dim,
          inputDim: Number(engineMeta.inputDim ?? header.inputDim ?? dim),
          metric: header.metric ?? null,
          codec: String(engineMeta.codec ?? header.codec ?? ""),
          centroidCodec: header.centroidCodec ?? null,
          hasFacetSummary: Boolean(ivfEngine?.hasFacetSummary),
          header,
          wasmOnly: true,
        };
      } else {
        ivfMeta = parseIvfRslmMeta(ivfBytes);
      }
    }

    let textMeta = null;
    if (buffers.has("textMeta")) {
      const textBytes = buffers.get("textMeta");
      buffers.delete("textMeta");
      textMeta = parseTextMeta(textBytes);
    }
    const numDocs = Number(manifest.numDocs ?? ivfMeta?.numDocs ?? sparseMeta?.numDocs ?? 0);

    // Lightweight lazy descriptors (0 cold R2 GETs).
    let exactMetaAsset = null;
    let exactBucketsAsset = null;
    let exactExtAsset = null;
    if (assets.exactMeta) {
      if (!assets.exactBuckets) {
        throw new Error("range_manifest.json declares assets.exactMeta without assets.exactBuckets");
      }
      exactMetaAsset = resolveBundleAsset(resolver, assets.exactMeta);
      exactBucketsAsset = resolveBundleAsset(resolver, assets.exactBuckets);
      exactExtAsset = assets.exactExt ? resolveBundleAsset(resolver, assets.exactExt) : null;
    }

    const exactV2Shards = parseExactKeysV2ShardsManifest(manifest.exactKeysV2Shards, {
      assets,
      resolver,
      resolveBundleAsset,
      normalizeSha256Hex: normalizeSha256HexStrict,
    });

    let exactV2MetaAsset = null;
    let exactV2PagesAsset = null;
    let exactV2ExtAsset = null;
    if (assets.exactKeysV2Meta || assets.exactKeysV2Pages || assets.exactKeysV2Ext) {
      if (!assets.exactKeysV2Meta || !assets.exactKeysV2Pages) {
        throw new Error(
          "range_manifest.json declares incomplete exactKeysV2 assets (exactKeysV2Meta and exactKeysV2Pages are both required)",
        );
      }
      exactV2MetaAsset = resolveBundleAsset(resolver, assets.exactKeysV2Meta);
      exactV2PagesAsset = resolveBundleAsset(resolver, assets.exactKeysV2Pages);
      exactV2ExtAsset = assets.exactKeysV2Ext ? resolveBundleAsset(resolver, assets.exactKeysV2Ext) : null;
    }

    const roarAssetDef = assets.filtersRoar ?? assets.filters ?? null;
    let filtersRoarAsset = null;
    if (roarAssetDef) {
      const resolvedRoar = resolveBundleAsset(resolver, roarAssetDef);
      if (
        resolvedRoar.assetMeta?.nbytes !== undefined &&
        (!Number.isSafeInteger(resolvedRoar.assetMeta.nbytes) || resolvedRoar.assetMeta.nbytes < 16)
      ) {
        throw new Error("assets.filtersRoar requires safe integer nbytes >= 16");
      }
      filtersRoarAsset = {
        key: resolvedRoar.key,
        assetMeta: resolvedRoar.assetMeta,
        rawAsset: {
          ...roarAssetDef,
          ...(Number.isSafeInteger(roarAssetDef.dirPrefixEnd) ? { dirPrefixEnd: roarAssetDef.dirPrefixEnd } : {}),
          ...(Number.isSafeInteger(roarAssetDef.dirSuffixStart) ? { dirSuffixStart: roarAssetDef.dirSuffixStart } : {}),
          ...(Number.isSafeInteger(roarAssetDef.dirSuffixEnd) ? { dirSuffixEnd: roarAssetDef.dirSuffixEnd } : {}),
        },
      };
    }

    let tombstones = null;
    if (buffers.has("tombstones")) {
      const tombBytes = buffers.get("tombstones");
      buffers.delete("tombstones");
      tombstones = parseTombstonesBitset(tombBytes, numDocs);
    }
    const tombstoneCount = tombstones ? countTombstones(tombstones) : 0;

    let groupIds = null;
    let groupIdsSkippedReason = null;
    if (assets.groupIds !== undefined && assets.groupIds !== null) {
      if (numDocs > MAX_GROUP_IDS_PINNED_DOCS) {
        groupIdsSkippedReason = "exceeds_max_pinned_docs";
      } else {
        const gBytes = buffers.has("groupIds")
          ? (() => {
              const b = buffers.get("groupIds");
              buffers.delete("groupIds");
              return b;
            })()
          : await (() => {
              const gt = resolveBundleAsset(resolver, assets.groupIds);
              return transport.getWholeBytes(gt.key, gt.assetMeta);
            })();
        if (gBytes.byteLength !== numDocs * 4) {
          throw new Error(
            `assets.groupIds byteLength mismatch: expected ${numDocs * 4}, got ${gBytes.byteLength}`,
          );
        }
        const gdv = new DataView(gBytes.buffer, gBytes.byteOffset, gBytes.byteLength);
        const gArr = new Uint32Array(numDocs);
        for (let i = 0; i < numDocs; i++) {
          gArr[i] = gdv.getUint32(i * 4, true);
        }
        groupIds = gArr;
      }
    }

    let dateU16Asset = null;
    let dateU16Meta = null;
    let dateU16SkippedReason = null;
    if (assets.dateU16 !== undefined && assets.dateU16 !== null) {
      const target = resolveBundleAsset(resolver, assets.dateU16);
      const mergedDateMeta = {
        ...assets.dateU16,
        nbytes: target.assetMeta.nbytes,
        sha256: target.assetMeta.sha256 ?? assets.dateU16.sha256,
      };
      dateU16Meta = validateDateU16AssetMeta(mergedDateMeta, numDocs);
      const pinCap = Math.min(dateU16Meta.maxPinnedDocs, MAX_DATE_U16_PINNED_DOCS);
      if (numDocs > pinCap) {
        dateU16SkippedReason = "exceeds_max_pinned_docs";
      } else {
        dateU16Asset = {
          key: target.key,
          assetMeta: {
            ...target.assetMeta,
            nbytes: dateU16Meta.nbytes,
            sha256: `sha256:${dateU16Meta.shaHex}`,
          },
        };
      }
    }

    const vocabSidecarAsset =
      sparseKind === "fshi0001"
        ? resolveVocabSidecarAsset(
            sparseMeta,
            sparseAssetTarget,
            resolver,
            assets,
            resolveBundleAsset,
          )
        : null;
    const pageOffsetsAsset = resolveManifestPlaneAsset(
      manifest,
      resolver,
      resolveBundleAsset,
      "pageOffsets",
      "pageOffsets",
      { expectedKind: "fspg1", expectedMagic: "FSPG0001", numDocs },
    );
    const externalIdsAsset = resolveManifestPlaneAsset(
      manifest,
      resolver,
      resolveBundleAsset,
      "externalIds",
      "externalIds",
      { expectedKind: "fseid1", expectedMagic: "FSEID001", numDocs },
    );
    const datePlaneAsset =
      resolveManifestPlaneAsset(
        manifest,
        resolver,
        resolveBundleAsset,
        "dates",
        "dates",
        { expectedKind: "fsdt1", expectedMagic: "FSDT0001", numDocs },
      ) ??
      resolveManifestPlaneAsset(
        manifest,
        resolver,
        resolveBundleAsset,
        "datePlane",
        "datePlane",
        { expectedKind: "fsdt1", expectedMagic: "FSDT0001", numDocs },
      );

    return {
      manifestKey,
      prefix,
      segmentMap,
      releaseInfo,
      manifest,
      vectorSpace,
      primaryWindowFacet,
      numDocs,
      hasDense: Boolean(ivfMeta),
      hasSparse: Boolean(sparseMeta),
      hasExactKeys: Boolean(assets.exactKeysV2Meta || assets.exactMeta || exactV2Shards),
      hasRoaringFilters: Boolean(roarAssetDef),
      hasDateU16: Boolean(assets.dateU16 && !dateU16SkippedReason),
      hasDatePlane: Boolean(datePlaneAsset),
      hasPageOffsets: Boolean(pageOffsetsAsset),
      hasExternalIds: Boolean(externalIdsAsset),
      hasVocabSidecar: Boolean(vocabSidecarAsset),
      hasGroupIds: Boolean(groupIds),
      ivfMeta,
      ivfEngine,
      hasFacetSummary: Boolean(ivfEngine?.hasFacetSummary),
      sparseKind,
      sparseMeta,
      sparseTokenizer,
      sparseEngine,
      exactEngine: null,
      exactMeta: null,
      exactMetaAsset,
      exactBucketsAsset,
      exactExtAsset,
      exactV2Engine: null,
      exactV2Meta: null,
      exactV2MetaAsset,
      exactV2PagesAsset,
      exactV2ExtAsset,
      exactV2Shards,
      exactV2ShardLru: null,
      roaringEngine: null,
      roaringMeta: null,
      roaringAsset: null,
      filtersRoarAsset,
      textMeta,
      tombstones,
      tombstoneCount,
      groupIds,
      groupIdsSkippedReason,
      dateU16: null,
      dateU16Meta,
      dateU16Asset,
      dateU16SkippedReason,
      vocabSidecarAsset,
      vocabSidecarIndex: null,
      pageOffsetsAsset,
      pageOffsetsIndex: null,
      externalIdsAsset,
      externalIdsIndex: null,
      datePlaneAsset,
      datePlaneIndex: null,
    };
  } catch (err) {
    freeHandleSafe(ivfEngine);
    freeHandleSafe(sparseEngine);
    throw err;
  }
}

async function loadBundleFromSegmentManifest(segManifestKey, segManifestObj, transport, wasm, pointerInfo = null) {
  const parsed = parseSegmentManifest(segManifestObj);
  if (pointerInfo) {
    if (parsed.releaseInfo.release !== pointerInfo.release) {
      throw new Error(
        `Pointer release '${pointerInfo.release}' disagrees with segment_manifest releaseId '${String(parsed.releaseInfo.release)}'`,
      );
    }
    if (parsed.releaseInfo.releaseSeq !== pointerInfo.releaseSeq) {
      throw new Error(
        `Pointer releaseSeq ${pointerInfo.releaseSeq} disagrees with segment_manifest releaseSeq ${String(parsed.releaseInfo.releaseSeq)}`,
      );
    }
    if (pointerInfo.archive !== null && parsed.releaseInfo.archive !== pointerInfo.archive) {
      throw new Error(
        `Pointer archive '${pointerInfo.archive}' disagrees with segment_manifest archive '${String(parsed.releaseInfo.archive)}'`,
      );
    }
  }
  const rmSeg = parsed.segmentMap.get("range_manifest.json");
  if (!rmSeg) {
    throw new Error("segment_manifest.json missing 'range_manifest.json' entry");
  }
  const rmBytes = await transport.getWholeBytes(rmSeg.objectKey, {
    nbytes: rmSeg.nbytes,
    sha256: `sha256:${rmSeg.shaHex}`,
  });
  const rangeManifest = parseStrictJsonBytes(
    rmBytes,
    "range_manifest.json",
    (msg) => new Error(msg),
  );
  const releaseInfo = {
    ...(parsed.releaseInfo || {}),
    ...(pointerInfo
      ? {
          pointerKey: pointerInfo.pointerKey,
          archive: pointerInfo.archive ?? parsed.releaseInfo.archive,
          release: pointerInfo.release,
          releaseSeq: pointerInfo.releaseSeq,
          packId: pointerInfo.packId,
          layout: "content_addressed",
        }
      : {}),
    segmentManifestKey: segManifestKey,
  };
  return loadRangeBundleFromManifest(rmSeg.objectKey, rangeManifest, transport, wasm, {
    segmentMap: parsed.segmentMap,
    releaseInfo,
  });
}

async function runFshiSparseSearch(
  bundle,
  transport,
  queryText,
  maxTerms,
  fetchK,
  tombBits,
  policy,
  precomputedPlan1Str = null,
) {
  if (!bundle.sparseEngine || typeof bundle.sparseEngine.planTry1 !== "function") {
    throw new Error("FSHI0001 search requires vpack-wasm HashInlineSparseHandle");
  }
  const extResolved = resolveBundleAsset(bundle, bundle.manifest.assets.sparsePostings);
  const bucketResolved = resolveBundleAsset(bundle, bundle.manifest.assets.sparseBuckets);
  const extAsset = extResolved.assetMeta;
  const bucketAsset = bucketResolved.assetMeta;
  const extKey = extResolved.key;
  const bucketKey = bucketResolved.key;
  const bucketBytesLen = bundle.sparseMeta.bucketBytes;
  const totalBudget = Math.max(0, policy.maxRequests ?? transport.remainingSubrequests());
  let usedBudget = 0;
  const remainingFshiBudget = () => Math.max(0, Math.min(totalBudget - usedBudget, transport.remainingSubrequests()));

  const plan1Str =
    precomputedPlan1Str !== null
      ? precomputedPlan1Str
      : (() => {
          try {
            return bundle.sparseEngine.planTry1(queryText, maxTerms);
          } catch (err) {
            assertNoUnsupportedEnStemError(err, "FSHI0001 planTry1 failed");
          }
        })();
  const plan1 = JSON.parse(plan1Str);
  const hotExt = (plan1.hotExtTerms || []).filter((h) => h.end > h.start);
  const b1List = (plan1.b1Buckets || []).filter((b) => b.end > b.start);
  const try1Budget = remainingFshiBudget();
  const minTry1 = (hotExt.length > 0 ? 1 : 0) + (b1List.length > 0 ? 1 : 0);
  if (try1Budget < minTry1) {
    return { ids: [], scores: [], degraded: true };
  }
  const hotCap = hotExt.length > 0 && b1List.length > 0 ? Math.floor(try1Budget / 2) : hotExt.length > 0 ? try1Budget : 0;
  const b1Cap = b1List.length > 0 ? try1Budget - hotCap : 0;
  const countRound = (spans, cap) => {
    const nonEmpty = spans.filter((s) => s.end > s.start);
    if (nonEmpty.length === 0) return 0;
    if (cap <= 0) return Infinity;
    try {
      return transport.coalesce(nonEmpty, { ...policy, maxRequests: cap }).length;
    } catch {
      return Infinity;
    }
  };
  const hotPlanned = hotExt.length > 0 ? countRound(hotExt, hotCap) : 0;
  const b1Planned = b1List.length > 0 ? countRound(b1List, b1Cap) : 0;
  if (hotPlanned + b1Planned > try1Budget) {
    return { ids: [], scores: [], degraded: true };
  }
  usedBudget += hotPlanned + b1Planned;

  const [hotBufs, b1Bufs] = await Promise.all([
    hotExt.length > 0 ? transport.fetchCoalescedSpans(extKey, hotExt, extAsset, { ...policy, maxRequests: hotCap }) : [],
    b1List.length > 0 ? transport.fetchCoalescedSpans(bucketKey, b1List, bucketAsset, { ...policy, maxRequests: b1Cap }) : [],
  ]);

  const extMap = new Map();
  hotExt.forEach((h, i) => extMap.set(`${h.start}:${h.end}`, hotBufs[i]));
  const bucketMap = new Map();
  b1List.forEach((b, i) => bucketMap.set(b.bucketId, b1Bufs[i]));

  const b1Ids = Uint32Array.from(b1List.map((b) => b.bucketId));
  const b1Packed = new Uint8Array(b1List.length * bucketBytesLen);
  b1Bufs.forEach((buf, i) => b1Packed.set(buf, i * bucketBytesLen));

  let finalPlanStr = bundle.sparseEngine.planTry2(plan1Str, b1Ids, b1Packed);
  let finalPlan = JSON.parse(finalPlanStr);

  const ext2 = (finalPlan.try2ExtTerms || []).filter((t) => t.end > t.start);
  const b2List = (finalPlan.try2Buckets || []).filter((b) => b.end > b.start);
  if (ext2.length > 0 || b2List.length > 0) {
    const try2Budget = remainingFshiBudget();
    const minTry2 = (ext2.length > 0 ? 1 : 0) + (b2List.length > 0 ? 1 : 0);
    if (try2Budget < minTry2) {
      return { ids: [], scores: [], degraded: true };
    }
    const e2Cap = ext2.length > 0 && b2List.length > 0 ? Math.floor(try2Budget / 2) : ext2.length > 0 ? try2Budget : 0;
    const b2Cap = b2List.length > 0 ? try2Budget - e2Cap : 0;
    const e2Planned = ext2.length > 0 ? countRound(ext2, e2Cap) : 0;
    const b2Planned = b2List.length > 0 ? countRound(b2List, b2Cap) : 0;
    if (e2Planned + b2Planned > try2Budget) {
      return { ids: [], scores: [], degraded: true };
    }
    usedBudget += e2Planned + b2Planned;
    const [ext2Bufs, b2Bufs] = await Promise.all([
      ext2.length > 0 ? transport.fetchCoalescedSpans(extKey, ext2, extAsset, { ...policy, maxRequests: e2Cap }) : [],
      b2List.length > 0 ? transport.fetchCoalescedSpans(bucketKey, b2List, bucketAsset, { ...policy, maxRequests: b2Cap }) : [],
    ]);
    ext2.forEach((t, i) => extMap.set(`${t.start}:${t.end}`, ext2Bufs[i]));
    b2List.forEach((b, i) => bucketMap.set(b.bucketId, b2Bufs[i]));

    if ((finalPlan.unresolvedTailTerms || []).length > 0 && b2List.length > 0) {
      const b2Ids = Uint32Array.from(b2List.map((b) => b.bucketId));
      const b2Packed = new Uint8Array(b2List.length * bucketBytesLen);
      b2Bufs.forEach((buf, i) => b2Packed.set(buf, i * bucketBytesLen));
      finalPlanStr = bundle.sparseEngine.planTry2b(finalPlanStr, b2Ids, b2Packed);
      finalPlan = JSON.parse(finalPlanStr);
      const ext2b = (finalPlan.try2bExtTerms || []).filter((t) => t.end > t.start);
      if (ext2b.length > 0) {
        const try2bBudget = remainingFshiBudget();
        if (try2bBudget < 1) {
          return { ids: [], scores: [], degraded: true };
        }
        const e2bPlanned = countRound(ext2b, try2bBudget);
        if (e2bPlanned > try2bBudget) {
          return { ids: [], scores: [], degraded: true };
        }
        usedBudget += e2bPlanned;
        const ext2bBufs = await transport.fetchCoalescedSpans(extKey, ext2b, extAsset, {
          ...policy,
          maxRequests: try2bBudget,
        });
        ext2b.forEach((t, i) => extMap.set(`${t.start}:${t.end}`, ext2bBufs[i]));
      }
    }
  }

  const inlineIdsSet = new Set((finalPlan.resolvedInline || []).map((x) => x.bucketId));
  const inlineIds = Uint32Array.from(Array.from(inlineIdsSet).sort((a, b) => a - b));
  const inlinePacked = new Uint8Array(inlineIds.length * bucketBytesLen);
  inlineIds.forEach((bid, i) => inlinePacked.set(bucketMap.get(bid), i * bucketBytesLen));

  const allExt = finalPlan.allExtTerms || [];
  const extPacked = packPayloads(
    allExt.map((t) => {
      if (t.end <= t.start) return new Uint8Array(0);
      const buf = extMap.get(`${t.start}:${t.end}`);
      if (!buf) {
        throw new Error(`Missing FSHI0001 external payload [${t.start}, ${t.end})`);
      }
      return buf;
    }),
  );
  const outIds = new Int32Array(fetchK).fill(UNFILLED_ID);
  const outScores = new Float32Array(fetchK).fill(UNFILLED_SCORE);
  const got = bundle.sparseEngine.scoreResolved(
    finalPlanStr,
    inlineIds,
    inlinePacked,
    extPacked.payloads,
    extPacked.offsets,
    fetchK,
    tombBits ?? undefined,
    undefined,
    outIds,
    outScores,
  );
  return {
    ...filterTombstones(outIds, outScores, trimPositiveHits(outIds, outScores, got), tombBits, fetchK),
    degraded: false,
  };
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function hydrateDocTexts(bundle, transport, docIds, policy) {
  if (!bundle.textMeta || docIds.length === 0) return docIds.map(() => null);
  const textMeta = bundle.textMeta;
  const framesResolved = resolveBundleAsset(bundle, bundle.manifest.assets.textFrames);
  const framesAsset = framesResolved.assetMeta;
  const framesKey = framesResolved.key;

  if (textMeta.offsetEncoding === "pgm_range") {
    throw new Error("worker.mjs hydrates u64, chunked_u32_u16, and paged_u64 FSTX0001 frames");
  }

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
  let activeEntries = frameEntries;
  let spans;
  let frameMaxRequests = policy.maxRequests;
  if (textMeta.offsetEncoding === "paged_u64") {
    const offBudget = Math.max(0, Math.min(policy.maxRequests ?? transport.remainingSubrequests(), transport.remainingSubrequests()));
    if (offBudget < 2) {
      return docIds.map(() => null);
    }
    const offCap = Math.max(1, Math.floor(offBudget / 2));
    frameMaxRequests = Math.max(0, offBudget - offCap);
    const offResolved = resolveBundleAsset(bundle, bundle.manifest.assets.textOffsets);
    const offAsset = offResolved.assetMeta;
    const offKey = offResolved.key;
    const allPairSpans = activeEntries.map((fe) => ({ start: fe.frameIdx * 8, end: fe.frameIdx * 8 + 16 }));
    const offOpts = { ...policy, maxRequests: offCap };
    const fitOff = selectCoalescablePrefix(transport, allPairSpans, offOpts);
    if (fitOff === 0) {
      return docIds.map(() => null);
    }
    activeEntries = activeEntries.slice(0, fitOff);
    const pairSpans = allPairSpans.slice(0, fitOff);
    const pairBufs = await transport.fetchCoalescedSpans(offKey, pairSpans, offAsset, offOpts);
    spans = pairBufs.map((buf) => {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const s0 = bigIntToSafeNumber(dv.getBigUint64(0, true), "paged_u64 start");
      const s1 = bigIntToSafeNumber(dv.getBigUint64(8, true), "paged_u64 end");
      return { start: textMeta.framesBaseOffset + s0, end: textMeta.framesBaseOffset + s1 };
    });
  } else {
    spans = activeEntries.map((fe) => textMeta.frameByteRange(fe.frameIdx));
  }

  const remAfterOffsets = Math.max(
    0,
    Math.min(
      transport.remainingSubrequests(),
      frameMaxRequests === undefined ? transport.remainingSubrequests() : frameMaxRequests,
    ),
  );
  if (remAfterOffsets <= 0) {
    return docIds.map(() => null);
  }
  const frameCoalesceOpts = {
    ...policy,
    gapMergeBytes: Math.min(policy.gapMergeBytes, 4096),
    maxRequests: remAfterOffsets,
  };
  const fitFrames = selectCoalescablePrefix(transport, spans, frameCoalesceOpts);
  if (fitFrames === 0) {
    return docIds.map(() => null);
  }
  const hydratedEntries = activeEntries.slice(0, fitFrames);
  const hydratedSpans = spans.slice(0, fitFrames);
  const frameBufs = await transport.fetchCoalescedSpans(framesKey, hydratedSpans, framesAsset, frameCoalesceOpts);
  const decodedFrames = new Map();
  await mapWithConcurrency(hydratedEntries, MAX_INFLATE_CONCURRENCY, async (fe, i) => {
    let comp = frameBufs[i];
    if (textMeta.frameChecksum === "crc32_inline") {
      comp = stripAndVerifyInlineFrameCrc32(comp, fe.frameIdx);
    }
    const raw = await inflateDeflateRawZdict(
      comp,
      textMeta.storedBlockPrefix,
      textMeta.dictBytes,
      MAX_FRAME_INFLATE_BYTES,
    );
    if (textMeta.frameChecksum === "crc32" && textMeta.frameCrc32) {
      const expected = textMeta.frameCrc32[fe.frameIdx];
      const actual = ieeeCrc32(raw);
      if (actual !== expected) {
        throw new Error(
          `FSTX0001 frame ${fe.frameIdx} CRC32 mismatch (expected ${expected}, got ${actual})`,
        );
      }
    }
    decodedFrames.set(fe.frameIdx, decodeTextFramePayload(raw, fe.expectedFrameDocs));
  });

  return locs.map((loc) => decodedFrames.get(loc.frameIdx)?.[loc.slot] ?? null);
}

function parsePaginationAndUxParams(body, wantDense, anyTextMeta) {
  const hasTopK = body.topK !== undefined;
  const hasLimit = body.limit !== undefined;
  if (hasTopK && (!Number.isSafeInteger(body.topK) || body.topK < 1 || body.topK > FIXED_POOL_SIZE)) {
    throw new HttpError(400, `topK must be an integer in 1..=${FIXED_POOL_SIZE}`);
  }
  if (hasLimit && (!Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > FIXED_POOL_SIZE)) {
    throw new HttpError(400, `limit must be an integer in 1..=${FIXED_POOL_SIZE}`);
  }
  if (hasTopK && hasLimit && body.topK !== body.limit) {
    throw new HttpError(400, "Specify either topK or limit, or pass matching values");
  }
  const topK = hasLimit ? body.limit : hasTopK ? body.topK : 10;

  const hasOffset = body.offset !== undefined;
  const hasCursor = body.cursor !== undefined && body.cursor !== null;
  if (hasOffset && hasCursor) {
    throw new HttpError(400, "Specify either offset or cursor, not both");
  }
  let offset = 0;
  if (hasOffset) {
    if (!Number.isSafeInteger(body.offset) || body.offset < 0 || body.offset >= FIXED_POOL_SIZE) {
      throw new HttpError(400, `offset must be an integer in 0..=${FIXED_POOL_SIZE - 1}`);
    }
    offset = body.offset;
  }
  let cursor = null;
  if (body.cursor !== undefined && body.cursor !== null) {
    if (typeof body.cursor !== "string" || !body.cursor || body.cursor.length > MAX_CURSOR_CHARS) {
      throw new HttpError(400, "cursor must be a non-empty opaque string");
    }
    cursor = body.cursor;
  }

  if (body.hydrateText !== undefined && typeof body.hydrateText !== "boolean") {
    throw new HttpError(400, "hydrateText must be a boolean");
  }
  const hydrateText = body.hydrateText !== false && anyTextMeta;

  if (body.includeSnippets !== undefined && typeof body.includeSnippets !== "boolean") {
    throw new HttpError(400, "includeSnippets must be a boolean");
  }
  if (body.highlight !== undefined && typeof body.highlight !== "boolean") {
    throw new HttpError(400, "highlight must be a boolean");
  }
  if (
    body.includeSnippets !== undefined &&
    body.highlight !== undefined &&
    body.includeSnippets !== body.highlight
  ) {
    throw new HttpError(400, "Specify either includeSnippets or highlight, or pass matching values");
  }
  const wantSnippets = hydrateText && (body.includeSnippets ?? body.highlight ?? true);

  const snippetChars = body.snippetChars === undefined ? DEFAULT_SNIPPET_CHARS : body.snippetChars;
  if (!Number.isSafeInteger(snippetChars) || snippetChars < 1 || snippetChars > MAX_SNIPPET_CHARS) {
    throw new HttpError(400, `snippetChars must be an integer in 1..=${MAX_SNIPPET_CHARS}`);
  }

  let minRawCosine = null;
  if (body.minRawCosine !== undefined && body.minRawCosine !== null) {
    if (
      typeof body.minRawCosine !== "number" ||
      !Number.isFinite(body.minRawCosine) ||
      body.minRawCosine < -1 ||
      body.minRawCosine > 1
    ) {
      throw new HttpError(400, "minRawCosine must be a finite number in [-1, 1]");
    }
    if (!wantDense) {
      throw new HttpError(400, "minRawCosine requires dense or hybrid mode");
    }
    minRawCosine = normZero(body.minRawCosine);
  }

  if (body.includeFacetCounts !== undefined && typeof body.includeFacetCounts !== "boolean") {
    throw new HttpError(400, "includeFacetCounts must be a boolean");
  }
  const includeFacetCounts = body.includeFacetCounts === true;

  const hasPrefix = body.prefix !== undefined;
  const hasPrefixLast = body.prefixLastToken !== undefined;
  if (hasPrefix && typeof body.prefix !== "boolean") {
    throw new HttpError(400, "prefix must be a boolean");
  }
  if (hasPrefixLast && typeof body.prefixLastToken !== "boolean") {
    throw new HttpError(400, "prefixLastToken must be a boolean");
  }
  if (hasPrefix && hasPrefixLast && body.prefix !== body.prefixLastToken) {
    throw new HttpError(400, "Specify either prefix or prefixLastToken, or pass matching values");
  }
  const prefix = hasPrefix ? body.prefix : hasPrefixLast ? body.prefixLastToken : false;

  let typoMode = "suggest";
  if (body.typoMode !== undefined && body.typoMode !== null) {
    if (typeof body.typoMode !== "string" || !VALID_TYPO_MODES.has(body.typoMode)) {
      throw new HttpError(400, "typoMode must be one of: suggest, off, rewrite");
    }
    typoMode = body.typoMode;
  }

  return {
    topK,
    offset,
    cursor,
    isPaginatedRequest: hasOffset || hasCursor || hasLimit,
    hydrateText,
    includeSnippets: wantSnippets,
    snippetChars,
    minRawCosine,
    includeFacetCounts,
    prefix,
    typoMode,
  };
}

function validateSearchInput(body, bundle, { enableAutoEmbed = false, acronymMap = null, wasm = null } = {}) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "Search parameters must be a JSON object");
  }
  const { identifier, identifierScope } = parseIdentifierParam(body);
  const exactFilter = parseExactFilterArgs(body);
  let rawQueryUntrimmed = "";
  let query = "";
  if (body.query !== undefined && body.query !== null) {
    if (typeof body.query !== "string") {
      throw new HttpError(400, "query must be a string");
    }
    if (body.query.length > MAX_QUERY_CHARS) {
      throw new HttpError(400, `query exceeds max length (${MAX_QUERY_CHARS})`);
    }
    rawQueryUntrimmed = body.query;
    query = body.query.trim();
  }
  if (identifier !== null && query.length > 0) {
    throw new HttpError(400, "combining identifier with query text is not supported");
  }
  if (identifier !== null && body.queryVector !== undefined && body.queryVector !== null) {
    throw new HttpError(400, "combining identifier with queryVector is not supported");
  }
  const { positiveQuery, inlineExcludes, trailingPositiveWord } = parseInlineExcludeQuery(rawQueryUntrimmed);
  const { rawExcludes, effectiveExcludes, excludeClauses } = parseExcludeTerms(body.exclude, inlineExcludes, acronymMap);
  const recencyDecay = parseRecencyDecay(body.recencyDecay);
  if (identifier !== null && effectiveExcludes.length > 0) {
    throw new HttpError(400, "combining identifier with exclude is not supported");
  }
  if (identifier !== null && recencyDecay !== null) {
    throw new HttpError(400, "combining identifier with recencyDecay is not supported");
  }
  if (identifier !== null && body.cursor !== undefined && body.cursor !== null) {
    throw new HttpError(400, "combining identifier with cursor is not supported");
  }

  let queryVector = null;
  if (body.queryVector !== undefined && body.queryVector !== null) {
    if (!Array.isArray(body.queryVector) || body.queryVector.length === 0) {
      throw new HttpError(400, "queryVector must be a non-empty array of finite numbers");
    }
    queryVector = new Float32Array(body.queryVector.length);
    for (let i = 0; i < body.queryVector.length; i++) {
      const v = body.queryVector[i];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new HttpError(400, "queryVector entries must be finite numbers");
      }
      queryVector[i] = v;
    }
  }

  const rawMode =
    body.mode !== undefined && body.mode !== null
      ? body.mode
      : queryVector && query
        ? "hybrid"
        : queryVector
          ? "dense"
          : enableAutoEmbed && positiveQuery.length > 0 && bundle.ivfEngine
            ? "hybrid"
            : "sparse";
  if (typeof rawMode !== "string" || !VALID_MODES.has(rawMode)) {
    throw new HttpError(400, "mode must be one of: lexical, sparse, dense, hybrid");
  }
  const mode = rawMode === "lexical" ? "sparse" : rawMode;
  const wantDense = identifier === null && (mode === "dense" || mode === "hybrid");
  const wantSparse = identifier === null && (mode === "sparse" || mode === "hybrid");

  const rawFilter = body.filter ?? null;
  if (rawFilter !== undefined && rawFilter !== null) {
    if (!isPlainObject(rawFilter)) {
      throw new HttpError(400, "filter must be a JSON object");
    }
    if (!wantDense) {
      throw new HttpError(400, "filter requires dense or hybrid cluster-pruned mode");
    }
  }

  if (body.collections !== undefined && body.collections !== null) {
    throw new HttpError(400, "collections parameter is only supported in federated mode");
  }
  if (body.queryVectors !== undefined && body.queryVectors !== null) {
    throw new HttpError(400, "queryVectors parameter is only supported in federated mode");
  }
  const hasCamelGamma = Object.prototype.hasOwnProperty.call(body, "sizePriorGamma") && body.sizePriorGamma !== undefined;
  const hasSnakeGamma = Object.prototype.hasOwnProperty.call(body, "size_prior_gamma") && body.size_prior_gamma !== undefined;
  if (hasCamelGamma && hasSnakeGamma) {
    throw new HttpError(400, "Specify either sizePriorGamma or size_prior_gamma, not both");
  }
  if (hasCamelGamma) validateSizePriorGamma(body.sizePriorGamma, "sizePriorGamma");
  if (hasSnakeGamma) validateSizePriorGamma(body.size_prior_gamma, "size_prior_gamma");

  let needsAutoEmbed = false;
  if (wantDense) {
    if (!bundle.ivfEngine) {
      if (!bundle.ivfMeta) {
        throw new HttpError(
          501,
          "Collection is lexical-only (hasDense=false) and does not support dense/hybrid mode",
        );
      }
      throw new HttpError(501, "Dense/hybrid search requires WASM IvfRslmShardEngine");
    }
    if (!queryVector) {
      if (enableAutoEmbed && positiveQuery.length > 0) {
        needsAutoEmbed = true;
      } else if (enableAutoEmbed && mode === "dense") {
        throw new HttpError(400, "query must contain positive text for auto-embedding");
      } else {
        throw new HttpError(400, "queryVector is required for dense or hybrid mode");
      }
    } else {
      const expectedDim = Number(bundle.ivfMeta?.inputDim ?? bundle.ivfMeta?.dim ?? 0);
      if (expectedDim > 0 && queryVector.length !== expectedDim) {
        throw new HttpError(400, `queryVector length ${queryVector.length} != expected dim ${expectedDim}`);
      }
    }
  }

  if (effectiveExcludes.length > 0 && (!bundle.sparseEngine || (bundle.sparseKind !== "fsbm0002" && bundle.sparseKind !== "fsbm0003"))) {
    throw new HttpError(501, "exclude requires FSBM0002/FSBM0003 sparse leg");
  }

  const defaults = bundle.manifest.searchDefaults || {};
  const nlist = Math.max(1, Number(bundle.ivfMeta?.nlist ?? 1));

  const ux = parsePaginationAndUxParams(body, wantDense, Boolean(bundle.textMeta));
  const topK = ux.topK;
  const { collapseGroupsOpt, groupSupportLambda, groupCollapseStageOpt } = parseGroupCollapseParams(body);
  const collapseGroups = collapseGroupsOpt !== null ? collapseGroupsOpt : Boolean(bundle.groupIds);
  const verifyQuotedPhrases = parseVerifyQuotedPhrases(body);

  const maxNprobe =
    body.maxNprobe === undefined
      ? Math.max(1, Math.min(nlist, Number(defaults.maxNprobe ?? 12)))
      : body.maxNprobe;
  if (!Number.isSafeInteger(maxNprobe) || maxNprobe < 1 || maxNprobe > nlist) {
    throw new HttpError(400, `maxNprobe must be an integer in 1..=${nlist}`);
  }

  const reqNprobe = body.nprobe === undefined ? 0 : body.nprobe;
  if (!Number.isSafeInteger(reqNprobe) || reqNprobe < 0 || reqNprobe > nlist) {
    throw new HttpError(400, `nprobe must be an integer in 0..=${nlist}`);
  }

  const sparseWeight =
    body.sparseWeight === undefined ? Number(defaults.sparseWeight ?? 0.25) : body.sparseWeight;
  if (typeof sparseWeight !== "number" || !Number.isFinite(sparseWeight) || sparseWeight < 0 || sparseWeight > 1) {
    throw new HttpError(400, "sparseWeight must be a finite number in [0, 1]");
  }

  const sparseMaxTerms = body.sparseMaxTerms === undefined ? 64 : body.sparseMaxTerms;
  if (!Number.isSafeInteger(sparseMaxTerms) || sparseMaxTerms < 1 || sparseMaxTerms > 256) {
    throw new HttpError(400, "sparseMaxTerms must be an integer in 1..=256");
  }

  const sparseMaxDfFrac = body.sparseMaxDfFrac === undefined ? 0.25 : body.sparseMaxDfFrac;
  if (
    typeof sparseMaxDfFrac !== "number" ||
    !Number.isFinite(sparseMaxDfFrac) ||
    sparseMaxDfFrac <= 0 ||
    sparseMaxDfFrac > 1
  ) {
    throw new HttpError(400, "sparseMaxDfFrac must be a finite number in (0, 1]");
  }

  // Enforce 501 feature checks strictly AFTER all 400 input validations.
  const canExact = bundleCanExact(bundle, wasm);
  const canRoar = Boolean(bundle.roaringEngine || (bundle.filtersRoarAsset && wasm?.RoaringRangeHandle));
  if (identifier !== null && !canExact) {
    throw new HttpError(
      501,
      "exact identifier lookup requires FSEK0002 exactKeysV2Meta or FSEK0001 exactMeta and vpack-wasm ExactKeyV2RangeHandle or ExactKeyRangeHandle",
    );
  }
  if (exactFilter?.active && !canRoar) {
    throw new HttpError(501, "filters/filters_all/missing_filters require FSROAR01 filters.roar and vpack-wasm RoaringRangeHandle");
  }
  if (verifyQuotedPhrases) {
    throw new HttpError(
      501,
      "Strict quoted-phrase verification is not supported on Cloudflare Worker R2-Range (capability 'quotedPhraseVerify' is false)",
      null,
      { missingCapability: "quotedPhraseVerify" },
    );
  }

  const extraLexicalTerms =
    acronymMap && positiveQuery.length > 0
      ? expandAcronymTokensFromList(extractUnquotedTokens(positiveQuery), acronymMap, sparseMaxTerms)
      : [];

  let dateRange = null;
  let externalIdsFilter = null;
  try {
    dateRange = parseDateRangeParam(body);
    externalIdsFilter = parseExternalIdsFilterParam(body);
  } catch (err) {
    if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
    throw err;
  }
  if (dateRange && !bundle.datePlaneAsset) {
    throw new HttpError(501, "dateRange filtering requires an FSDT0001 dates plane");
  }
  if (externalIdsFilter && !bundle.externalIdsAsset) {
    throw new HttpError(501, "externalIds filtering requires an FSEID001 externalIds plane");
  }

  return {
    query,
    positiveQuery,
    trailingPositiveWord,
    extraLexicalTerms,
    rawExcludes,
    effectiveExcludes,
    excludeClauses,
    recencyDecay,
    dateRange,
    externalIdsFilter,
    queryVector,
    needsAutoEmbed,
    mode,
    wantDense,
    wantSparse,
    topK,
    offset: ux.offset,
    cursor: ux.cursor,
    isPaginatedRequest: ux.isPaginatedRequest,
    reqNprobe,
    maxNprobe,
    sparseWeight: normZero(sparseWeight),
    sparseMaxTerms,
    sparseMaxDfFrac,
    filter: body.filter ?? null,
    exactFilter,
    identifier,
    identifierScope,
    hydrateText: ux.hydrateText,
    includeSnippets: ux.includeSnippets,
    snippetChars: ux.snippetChars,
    minRawCosine: ux.minRawCosine,
    includeFacetCounts: ux.includeFacetCounts,
    prefix: ux.prefix,
    typoMode: ux.typoMode,
    collapseGroups,
    groupSupportLambda,
    groupCollapseStageOpt,
    verifyQuotedPhrases,
  };
}

function validateFederationCollectionsParam(rawCols, fed, { includeOptIn = false } = {}) {
  if (rawCols === undefined || rawCols === null) {
    if (includeOptIn) return fed.corpora;
    const defaults = fed.corpora.filter((c) => c.defaultInFederation !== false);
    if (defaults.length === 0) {
      throw new HttpError(400, "No default collections configured in federation manifest; specify collections explicitly");
    }
    return defaults;
  }
  if (rawCols === "all") {
    return fed.corpora;
  }
  if (!Array.isArray(rawCols) || rawCols.length === 0) {
    throw new HttpError(400, "collections must be 'all' or a non-empty array of collection IDs");
  }
  const seen = new Set();
  const out = [];
  for (const cid of rawCols) {
    if (typeof cid !== "string" || !cid) {
      throw new HttpError(400, "collections entries must be non-empty strings");
    }
    if (seen.has(cid)) {
      throw new HttpError(400, `Duplicate collection '${cid}' in collections parameter`);
    }
    const entry = fed.byId.get(cid);
    if (!entry) {
      throw new HttpError(400, `Unknown collection '${cid}'`);
    }
    seen.add(cid);
    out.push(entry);
  }
  return out;
}

function parseFloatVector(rawVec, label) {
  if (!Array.isArray(rawVec) || rawVec.length === 0) {
    throw new HttpError(400, `${label} must be a non-empty array of finite numbers`);
  }
  const arr = new Float32Array(rawVec.length);
  for (let i = 0; i < rawVec.length; i++) {
    const v = rawVec[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new HttpError(400, `${label} entries must be finite numbers`);
    }
    arr[i] = v;
  }
  return arr;
}

function validateFederationSearchInput(
  body,
  selectedEntries,
  bundlesById,
  { enableAutoEmbed = false, acronymMap = null, wasm = null } = {},
) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "Search parameters must be a JSON object");
  }
  const fedIdent = parseIdentifierParam(body);
  const fedExactFilter = parseExactFilterArgs(body);
  let rawQueryUntrimmed = "";
  let query = "";
  if (body.query !== undefined && body.query !== null) {
    if (typeof body.query !== "string") {
      throw new HttpError(400, "query must be a string");
    }
    if (body.query.length > MAX_QUERY_CHARS) {
      throw new HttpError(400, `query exceeds max length (${MAX_QUERY_CHARS})`);
    }
    rawQueryUntrimmed = body.query;
    query = body.query.trim();
  }
  const { positiveQuery, inlineExcludes, trailingPositiveWord } = parseInlineExcludeQuery(rawQueryUntrimmed);
  const { rawExcludes, effectiveExcludes, excludeClauses } = parseExcludeTerms(body.exclude, inlineExcludes, acronymMap);
  const recencyDecay = parseRecencyDecay(body.recencyDecay);
  const hasSharedVec = body.queryVector !== undefined && body.queryVector !== null;
  const hasPerColVecs = body.queryVectors !== undefined && body.queryVectors !== null;
  if (fedIdent.identifier !== null) {
    if (query.length > 0) {
      throw new HttpError(400, "combining identifier with query text is not supported");
    }
    if (hasSharedVec || hasPerColVecs) {
      throw new HttpError(400, "combining identifier with queryVector/queryVectors is not supported");
    }
    if (effectiveExcludes.length > 0) {
      throw new HttpError(400, "combining identifier with exclude is not supported");
    }
    if (recencyDecay !== null) {
      throw new HttpError(400, "combining identifier with recencyDecay is not supported");
    }
    if (body.cursor !== undefined && body.cursor !== null) {
      throw new HttpError(400, "combining identifier with cursor is not supported");
    }
  }
  if (hasSharedVec && hasPerColVecs) {
    throw new HttpError(400, "Specify either queryVector or queryVectors, not both");
  }
  let sharedVector = null;
  const vectorsByCol = new Map();
  const selectedIds = new Set(selectedEntries.map((e) => e.id));
  if (hasSharedVec) {
    sharedVector = parseFloatVector(body.queryVector, "queryVector");
  }
  if (hasPerColVecs) {
    if (!isPlainObject(body.queryVectors)) {
      throw new HttpError(400, "queryVectors must be a JSON object mapping collection IDs to float arrays");
    }
    for (const [cid, vec] of Object.entries(body.queryVectors)) {
      if (!selectedIds.has(cid)) {
        throw new HttpError(400, `queryVectors contains unknown or unselected collection '${cid}'`);
      }
      vectorsByCol.set(cid, parseFloatVector(vec, `queryVectors.${cid}`));
    }
  }

  const denseEntries = selectedEntries.filter((e) => Boolean(bundlesById.get(e.id)?.ivfEngine));
  const lexicalOnlyEntries = selectedEntries.filter((e) => !bundlesById.get(e.id)?.ivfEngine);
  const anyHaveIvf = denseEntries.length > 0;
  const isMixedDenseLex = denseEntries.length > 0 && lexicalOnlyEntries.length > 0;
  const anyVecProvided = hasSharedVec || vectorsByCol.size > 0;
  const rawMode =
    body.mode !== undefined && body.mode !== null
      ? body.mode
      : anyVecProvided && query
        ? "hybrid"
        : anyVecProvided
          ? "dense"
          : enableAutoEmbed && positiveQuery.length > 0 && anyHaveIvf
            ? "hybrid"
            : "sparse";
  if (typeof rawMode !== "string" || !VALID_MODES.has(rawMode)) {
    throw new HttpError(400, "mode must be one of: lexical, sparse, dense, hybrid");
  }
  const mode = rawMode === "lexical" ? "sparse" : rawMode;
  const wantDense = fedIdent.identifier === null && (mode === "dense" || mode === "hybrid");
  const wantSparse = fedIdent.identifier === null && (mode === "sparse" || mode === "hybrid");

  if (wantDense && hasPerColVecs) {
    for (const entry of lexicalOnlyEntries) {
      if (vectorsByCol.has(entry.id)) {
        const b = bundlesById.get(entry.id);
        if (!b?.ivfMeta) {
          throw new HttpError(
            400,
            `queryVectors entry for collection '${entry.id}' is not supported because it is lexical-only`,
          );
        }
      }
    }
  }

  if (body.filter !== undefined && body.filter !== null) {
    if (!isPlainObject(body.filter)) {
      throw new HttpError(400, "filter must be a JSON object");
    }
    if (!wantDense) {
      throw new HttpError(400, "filter requires dense or hybrid cluster-pruned mode");
    }
    if (isMixedDenseLex && mode === "hybrid") {
      throw new HttpError(
        400,
        `filter (FacetSummary cluster pruning) requires all selected collections to have dense FacetSummary; collection '${lexicalOnlyEntries[0].id}' is lexical-only`,
      );
    }
  }

  const hasCamelGamma =
    Object.prototype.hasOwnProperty.call(body, "sizePriorGamma") && body.sizePriorGamma !== undefined;
  const hasSnakeGamma =
    Object.prototype.hasOwnProperty.call(body, "size_prior_gamma") && body.size_prior_gamma !== undefined;
  if (hasCamelGamma && hasSnakeGamma) {
    throw new HttpError(400, "Specify either sizePriorGamma or size_prior_gamma, not both");
  }
  const sizePriorGamma = hasCamelGamma
    ? validateSizePriorGamma(body.sizePriorGamma, "sizePriorGamma")
    : hasSnakeGamma
      ? validateSizePriorGamma(body.size_prior_gamma, "size_prior_gamma")
      : "auto";

  const hasCamelSync =
    Object.prototype.hasOwnProperty.call(body, "syncMode") && body.syncMode !== undefined;
  const hasSnakeSync =
    Object.prototype.hasOwnProperty.call(body, "sync_mode") && body.sync_mode !== undefined;
  if (hasCamelSync && hasSnakeSync) {
    throw new HttpError(400, "Specify either syncMode or sync_mode, not both");
  }
  const rawSync = hasCamelSync ? body.syncMode : hasSnakeSync ? body.sync_mode : "auto";
  if (typeof rawSync !== "string" || !VALID_DENSE_SYNC_MODES.has(rawSync)) {
    throw new HttpError(400, "syncMode must be one of: auto, raw, hodge");
  }

  const hasCamelFusion =
    Object.prototype.hasOwnProperty.call(body, "fusionMethod") && body.fusionMethod !== undefined;
  const hasSnakeFusion =
    Object.prototype.hasOwnProperty.call(body, "fusion_method") && body.fusion_method !== undefined;
  if (hasCamelFusion && hasSnakeFusion) {
    throw new HttpError(400, "Specify either fusionMethod or fusion_method, not both");
  }
  const rawFusion = hasCamelFusion
    ? body.fusionMethod
    : hasSnakeFusion
      ? body.fusion_method
      : isMixedDenseLex && mode === "hybrid"
        ? "rrf"
        : "tmm_cc";
  if (typeof rawFusion !== "string" || !VALID_HYBRID_FUSION_METHODS.has(rawFusion)) {
    throw new HttpError(400, "fusionMethod must be one of: tmm_cc, rrf");
  }

  const anyTextMeta = selectedEntries.some((e) => Boolean(bundlesById.get(e.id)?.textMeta));
  const anyGroupIds = selectedEntries.some((e) => Boolean(bundlesById.get(e.id)?.groupIds));
  const ux = parsePaginationAndUxParams(body, wantDense, anyTextMeta);
  const topK = ux.topK;
  const { collapseGroupsOpt, groupSupportLambda, groupCollapseStageOpt } = parseGroupCollapseParams(body);
  const collapseGroups = collapseGroupsOpt !== null ? collapseGroupsOpt : anyGroupIds;
  const verifyQuotedPhrases = parseVerifyQuotedPhrases(body);

  const maxNlist = Math.max(
    1,
    ...selectedEntries.map((e) => Math.max(1, Number(bundlesById.get(e.id)?.ivfMeta?.nlist ?? 1))),
  );
  if (body.maxNprobe !== undefined && (!Number.isSafeInteger(body.maxNprobe) || body.maxNprobe < 1 || body.maxNprobe > maxNlist)) {
    throw new HttpError(400, `maxNprobe must be an integer in 1..=${maxNlist}`);
  }
  const reqNprobe = body.nprobe === undefined ? 0 : body.nprobe;
  if (!Number.isSafeInteger(reqNprobe) || reqNprobe < 0 || reqNprobe > maxNlist) {
    throw new HttpError(400, `nprobe must be an integer in 0..=${maxNlist}`);
  }

  const hasSparseWeight = body.sparseWeight !== undefined && body.sparseWeight !== null;
  let wLex = DEFAULT_HYBRID_LEX_WEIGHT;
  let wDense = DEFAULT_HYBRID_DENSE_WEIGHT;
  if (hasSparseWeight) {
    if (
      typeof body.sparseWeight !== "number" ||
      !Number.isFinite(body.sparseWeight) ||
      body.sparseWeight < 0 ||
      body.sparseWeight > 1
    ) {
      throw new HttpError(400, "sparseWeight must be a finite number in [0, 1]");
    }
    wLex = normZero(body.sparseWeight);
    wDense = normZero(1 - body.sparseWeight);
  }

  const sparseMaxTerms = body.sparseMaxTerms === undefined ? 64 : body.sparseMaxTerms;
  if (!Number.isSafeInteger(sparseMaxTerms) || sparseMaxTerms < 1 || sparseMaxTerms > 256) {
    throw new HttpError(400, "sparseMaxTerms must be an integer in 1..=256");
  }

  const sparseMaxDfFrac = body.sparseMaxDfFrac === undefined ? 0.25 : body.sparseMaxDfFrac;
  if (
    typeof sparseMaxDfFrac !== "number" ||
    !Number.isFinite(sparseMaxDfFrac) ||
    sparseMaxDfFrac <= 0 ||
    sparseMaxDfFrac > 1
  ) {
    throw new HttpError(400, "sparseMaxDfFrac must be a finite number in (0, 1]");
  }

  const colVectors = new Map();
  const autoEmbedCols = [];
  if (wantDense) {
    if (mode === "dense") {
      for (const entry of lexicalOnlyEntries) {
        const b = bundlesById.get(entry.id);
        if (!b?.ivfMeta) {
          throw new HttpError(
            501,
            `Collection '${entry.id}' is lexical-only (hasDense=false) and does not support mode='dense'`,
          );
        }
        throw new HttpError(
          501,
          `Dense/hybrid search requires WASM IvfRslmShardEngine for collection '${entry.id}'`,
        );
      }
    } else if (denseEntries.length === 0) {
      const firstB = bundlesById.get(selectedEntries[0].id);
      if (!firstB?.ivfMeta) {
        throw new HttpError(
          501,
          `Collection '${selectedEntries[0].id}' is lexical-only (hasDense=false) and does not support mode='${mode}'`,
        );
      }
      throw new HttpError(
        501,
        `Dense/hybrid search requires WASM IvfRslmShardEngine for collection '${selectedEntries[0].id}'`,
      );
    } else {
      // Fail closed if a dense-capable bundle (has ivfMeta) lacks WASM IvfRslmShardEngine.
      for (const entry of lexicalOnlyEntries) {
        const b = bundlesById.get(entry.id);
        if (b?.ivfMeta) {
          throw new HttpError(
            501,
            `Dense/hybrid search requires WASM IvfRslmShardEngine for collection '${entry.id}'`,
          );
        }
      }
    }
    for (const entry of denseEntries) {
      const b = bundlesById.get(entry.id);
      const vec = sharedVector ?? vectorsByCol.get(entry.id) ?? null;
      if (!vec) {
        if (enableAutoEmbed && positiveQuery.length > 0) {
          autoEmbedCols.push(entry.id);
          continue;
        }
        throw new HttpError(
          400,
          `Missing query vector for collection '${entry.id}' in ${mode} mode`,
        );
      }
      const expectedDim = Number(b.ivfMeta?.inputDim ?? b.ivfMeta?.dim ?? 0);
      if (expectedDim > 0 && vec.length !== expectedDim) {
        throw new HttpError(
          400,
          `queryVector length ${vec.length} != expected dim ${expectedDim} for collection '${entry.id}'`,
        );
      }
      colVectors.set(entry.id, vec);
    }
  }

  const excludeSkippedCols = [];
  if (effectiveExcludes.length > 0) {
    const fsbmEntries = selectedEntries.filter((e) => {
      const b = bundlesById.get(e.id);
      return Boolean(b.sparseEngine && (b.sparseKind === "fsbm0002" || b.sparseKind === "fsbm0003"));
    });
    if (fsbmEntries.length === 0) {
      throw new HttpError(
        501,
        `exclude requires FSBM0002/FSBM0003 sparse leg for collection '${selectedEntries[0].id}'`,
      );
    }
    for (const entry of selectedEntries) {
      const b = bundlesById.get(entry.id);
      if (!b.sparseEngine || (b.sparseKind !== "fsbm0002" && b.sparseKind !== "fsbm0003")) {
        excludeSkippedCols.push(entry.id);
      }
    }
  }

  const extraLexicalTerms =
    acronymMap && positiveQuery.length > 0
      ? expandAcronymTokensFromList(extractUnquotedTokens(positiveQuery), acronymMap, sparseMaxTerms)
      : [];

  // Enforce 501 feature checks strictly AFTER all 400 federated input validations.
  const exactCapableCols = selectedEntries
    .filter((e) => bundleCanExact(bundlesById.get(e.id), wasm))
    .map((e) => e.id);
  const exactSkippedCols = selectedEntries.filter((e) => !exactCapableCols.includes(e.id)).map((e) => e.id);
  if (fedIdent.identifier !== null && exactCapableCols.length === 0) {
    throw new HttpError(
      501,
      "identifier lookup requires at least one selected collection with FSEK0002 exactKeysV2Meta or FSEK0001 exactMeta and vpack-wasm ExactKeyV2RangeHandle or ExactKeyRangeHandle",
    );
  }
  const exactFilterCapableCols = selectedEntries
    .filter((e) => {
      const b = bundlesById.get(e.id);
      return Boolean(b?.roaringEngine || (b?.filtersRoarAsset && wasm?.RoaringRangeHandle));
    })
    .map((e) => e.id);
  const exactFilterSkippedCols = selectedEntries
    .filter((e) => !exactFilterCapableCols.includes(e.id))
    .map((e) => e.id);
  if (fedExactFilter?.active && exactFilterCapableCols.length === 0) {
    throw new HttpError(
      501,
      "filters/filters_all/missing_filters require at least one selected collection with FSROAR01 filters.roar and vpack-wasm RoaringRangeHandle",
    );
  }
  if (verifyQuotedPhrases) {
    throw new HttpError(
      501,
      "Strict quoted-phrase verification is not supported on Cloudflare Worker R2-Range (capability 'quotedPhraseVerify' is false)",
      null,
      { missingCapability: "quotedPhraseVerify" },
    );
  }
  let fedDateRange = null;
  let fedExternalIdsFilter = null;
  try {
    fedDateRange = parseDateRangeParam(body);
    fedExternalIdsFilter = parseExternalIdsFilterParam(body);
  } catch (err) {
    if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
    throw err;
  }
  if (fedDateRange) {
    throw new HttpError(501, "dateRange filtering is not yet supported in federated search");
  }
  if (fedExternalIdsFilter) {
    throw new HttpError(501, "externalIds filtering is not yet supported in federated search");
  }

  return {
    query,
    positiveQuery,
    trailingPositiveWord,
    extraLexicalTerms,
    rawExcludes,
    effectiveExcludes,
    excludeClauses,
    excludeSkippedCols,
    recencyDecay,
    colVectors,
    autoEmbedCols,
    mode,
    wantDense,
    wantSparse,
    topK,
    offset: ux.offset,
    cursor: ux.cursor,
    isPaginatedRequest: ux.isPaginatedRequest,
    reqNprobe,
    explicitMaxNprobe: body.maxNprobe ?? null,
    hasSparseWeight,
    wLex,
    wDense,
    sparseMaxTerms,
    sparseMaxDfFrac,
    filter: body.filter ?? null,
    exactFilter: fedExactFilter,
    exactFilterCapableCols,
    exactFilterSkippedCols,
    identifier: fedIdent.identifier,
    identifierScope: fedIdent.identifierScope,
    exactCapableCols,
    exactSkippedCols,
    hydrateText: ux.hydrateText,
    includeSnippets: ux.includeSnippets,
    snippetChars: ux.snippetChars,
    minRawCosine: ux.minRawCosine,
    includeFacetCounts: ux.includeFacetCounts,
    prefix: ux.prefix,
    typoMode: ux.typoMode,
    sizePriorGamma,
    syncMode: rawSync,
    fusionMethod: rawFusion,
    collapseGroups,
    groupSupportLambda,
    groupCollapseStageOpt,
    verifyQuotedPhrases,
    isMixedDenseLex,
    denseCols: denseEntries.map((e) => e.id),
    lexicalOnlyCols: lexicalOnlyEntries.map((e) => e.id),
  };
}

function buildPolicyForBundle(bundle, env) {
  const cp = bundle.manifest.cachePolicy || {};
  return {
    gapMergeBytes: Number(cp.rangeGapMergeBytes ?? DEFAULT_GAP_MERGE_BYTES),
    maxRanges: envInt(env.MAX_PARALLEL_RANGES, Number(cp.maxParallelRanges ?? DEFAULT_MAX_PARALLEL_RANGES), 1, 50),
    waveRttBytes: Number(cp.waveRttBytes ?? DEFAULT_WAVE_RTT_BYTES),
    perRequestBytes: cp.perRequestBytes ?? null,
    maxSpanBytes: cp.maxSpanBytes ?? null,
    maxBridgeBytes: cp.maxBridgeBytes ?? null,
  };
}

function decodeFsbmDocIdsIntoBitset(sparseMeta, tid, docSlice, bitsOut) {
  const numDocs = sparseMeta.numDocs || 0;
  if (numDocs === 0 || tid < 0 || tid >= sparseMeta.vocabSize) return;
  const df = sparseMeta.termDf[tid];
  if (!df || df === 0) return;
  const blockSize = sparseMeta.blockSize || 128;
  const interleaved = sparseMeta.interleaved === true;
  const valCodec = sparseMeta.valCodec || "tf_optpfd";
  const docIdPerm = sparseMeta.docIdPerm || null;
  const docsScratch = new Uint32Array(Math.min(blockSize, 128));
  const tfsScratch =
    interleaved && valCodec === "tf_optpfd" ? new Uint32Array(Math.min(blockSize, 128)) : null;
  const blk0 = interleaved && valCodec === "tf_optpfd" ? sparseMeta.termBlockOffsets[tid] : 0;
  const all1Bits = interleaved && valCodec === "tf_optpfd" ? sparseMeta.blockAllTfEq1Bits : null;

  let dPos = 0;
  let base = 0;
  let bi = 0;
  for (let s = 0; s < df; s += blockSize) {
    const m = Math.min(blockSize, df - s);
    dPos = decodeTieredDocBlock(docSlice, m, base, blockSize, dPos, docsScratch);
    for (let j = 0; j < m; j++) {
      const intDoc = docsScratch[j];
      if (intDoc >= numDocs) {
        throw new Error(`FSBM exclude decoded docID ${intDoc} >= numDocs ${numDocs}`);
      }
      const extDoc = docIdPerm ? docIdPerm[intDoc] : intDoc;
      bitsOut[extDoc >>> 3] |= 1 << (extDoc & 7);
    }
    if (interleaved) {
      if (valCodec === "impact_global_u8") {
        if (dPos + m > docSlice.byteLength) {
          throw new Error("Truncated impact_global_u8 posting block in exclude decode");
        }
        dPos += m;
      } else if (valCodec === "impact_perterm_u4") {
        const nBytes = (m + 1) >>> 1;
        if (dPos + nBytes > docSlice.byteLength) {
          throw new Error("Truncated impact_perterm_u4 posting block in exclude decode");
        }
        dPos += nBytes;
      } else if (valCodec === "tf_optpfd") {
        const byteIdx = (blk0 + bi) >>> 3;
        const all1 =
          all1Bits && byteIdx < all1Bits.byteLength
            ? ((all1Bits[byteIdx] >>> ((blk0 + bi) & 7)) & 1) !== 0
            : false;
        dPos = decodeTieredTfBlock(docSlice, m, all1, dPos, tfsScratch);
      } else {
        throw new Error(`Unsupported interleaved valCodec='${valCodec}' in exclude decode`);
      }
    }
    base = (docsScratch[m - 1] + 1) >>> 0;
    bi += 1;
  }
}

function compareUtf8Strings(a, b) {
  const ab = UTF8_ENCODER.encode(String(a ?? ""));
  const bb = UTF8_ENCODER.encode(String(b ?? ""));
  const n = Math.min(ab.length, bb.length);
  for (let i = 0; i < n; i++) {
    if (ab[i] !== bb[i]) return ab[i] - bb[i];
  }
  return ab.length - bb.length;
}

function isFsbmBundle(bundle) {
  return bundle?.sparseKind === "fsbm0002" || bundle?.sparseKind === "fsbm0003";
}

function getBundleVocabSorted(bundle) {
  if (bundle?.hasVocabSidecar) return true;
  if (!isFsbmBundle(bundle) || !bundle?.sparseEngine) return false;
  if (typeof bundle.sparseEngine.isVocabSorted === "function") {
    return Boolean(bundle.sparseEngine.isVocabSorted());
  }
  return Boolean(bundle.sparseMeta?.vocabSorted);
}

function bundleHasPrefixAvailable(bundle) {
  return Boolean(
    isFsbmBundle(bundle) && typeof bundle?.sparseEngine?.planPrefixTerms === "function",
  );
}

function bundleHasUxQuery(bundle) {
  return Boolean(
    isFsbmBundle(bundle) &&
      typeof bundle?.sparseEngine?.planPrefixTerms === "function" &&
      typeof bundle?.sparseEngine?.suggestPrefixJson === "function" &&
      typeof bundle?.sparseEngine?.didYouMeanJson === "function",
  );
}

function hasEligibleTrailingPrefixToken(posQueryText) {
  if (typeof posQueryText !== "string" || posQueryText.length === 0) return null;
  const m = /([\p{L}\p{N}]+)$/u.exec(posQueryText);
  if (!m) return null;
  return [...m[1]].length >= WORKER_PREFIX_MIN_CHARS ? m[1] : null;
}

function runDidYouMeanForBundle(bundle, rawQuery) {
  if (!isFsbmBundle(bundle) || typeof bundle?.sparseEngine?.didYouMeanJson !== "function") {
    return null;
  }
  const vocabSorted = getBundleVocabSorted(bundle);
  const vocabSize = Number(bundle.sparseMeta?.vocabSize ?? 0);
  // Double CPU guard (Free-tier 10 ms protection): skip unsorted > 50K vocabularies.
  if (!vocabSorted && vocabSize > WORKER_UNSORTED_TYPO_MAX_VOCAB) {
    return null;
  }
  const minDf = Number(bundle.sparseMeta?.numDocs ?? 0) >= 1000 ? 2 : 1;
  let parsed;
  try {
    const rawJson = bundle.sparseEngine.didYouMeanJson(
      rawQuery,
      WORKER_TYPO_MAX_CANDIDATES,
      WORKER_TYPO_MAX_EDIT,
      minDf,
    );
    if (!rawJson || rawJson === "null") return null;
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.suggestedQuery !== "string") return null;
  if (!Array.isArray(parsed.replacements) || parsed.replacements.length === 0) return null;
  if (parsed.suggestedQuery === rawQuery) return null;
  return parsed;
}

function pickBestFederatedDidYouMean(byCollection) {
  let best = null;
  let bestScore = -1;
  let bestEdit = Infinity;
  for (const dym of Object.values(byCollection)) {
    if (!dym) continue;
    const totalDf = dym.replacements.reduce((acc, r) => acc + Number(r.df ?? 0), 0);
    const totalEdit = dym.replacements.reduce((acc, r) => acc + Number(r.editDistance ?? 0), 0);
    if (
      !best ||
      totalDf > bestScore ||
      (totalDf === bestScore && totalEdit < bestEdit) ||
      (totalDf === bestScore &&
        totalEdit === bestEdit &&
        compareUtf8Strings(dym.suggestedQuery, best.suggestedQuery) < 0)
    ) {
      best = dym;
      bestScore = totalDf;
      bestEdit = totalEdit;
    }
  }
  return best;
}

function suggestPrefixForBundle(bundle, rawPrefix, limit) {
  if (!isFsbmBundle(bundle) || typeof bundle?.sparseEngine?.suggestPrefixJson !== "function") {
    return {
      suggestions: [],
      prefixAvailable: false,
      vocabSorted: false,
      suggestSource: "unavailable",
    };
  }
  const vocabSorted = getBundleVocabSorted(bundle);
  const suggestSource = vocabSorted ? "sorted_vocab" : "unsorted_vocab";
  if (!rawPrefix) {
    return { suggestions: [], prefixAvailable: true, vocabSorted, suggestSource };
  }
  let parsed;
  try {
    parsed = JSON.parse(
      bundle.sparseEngine.suggestPrefixJson(rawPrefix, limit, WORKER_PREFIX_MAX_SCAN),
    );
  } catch {
    return { suggestions: [], prefixAvailable: true, vocabSorted, suggestSource };
  }
  const rawItems = Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
  const suggestions = [];
  for (const item of rawItems) {
    if (!isPlainObject(item) || typeof item.term !== "string") continue;
    suggestions.push({
      term: item.term,
      termId: Number(item.termId ?? 0),
      df: Number(item.df ?? 0),
    });
    if (suggestions.length >= limit) break;
  }
  const effSorted = typeof parsed?.vocabSorted === "boolean" ? parsed.vocabSorted : vocabSorted;
  return {
    suggestions,
    prefixAvailable: true,
    vocabSorted: effSorted,
    suggestSource: effSorted ? "sorted_vocab" : "unsorted_vocab",
  };
}

function parseSuggestParams(request, url) {
  let rawQ = null;
  let limit = WORKER_SUGGEST_DEFAULT_LIMIT;
  let collections = null;
  if (request.method === "GET") {
    const hasQ = url.searchParams.has("q");
    const hasPrefix = url.searchParams.has("prefix");
    const hasQuery = url.searchParams.has("query");
    const vals = [];
    if (hasQ) vals.push(url.searchParams.get("q"));
    if (hasPrefix) vals.push(url.searchParams.get("prefix"));
    if (hasQuery) vals.push(url.searchParams.get("query"));
    if (vals.length > 1 && vals.some((v) => v !== vals[0])) {
      throw new HttpError(400, "Conflicting q/prefix/query parameters");
    }
    rawQ = vals.length > 0 ? vals[0] : "";
    if (url.searchParams.has("limit")) {
      const limStr = url.searchParams.get("limit");
      if (typeof limStr !== "string" || !/^\d+$/.test(limStr)) {
        throw new HttpError(400, `limit must be an integer in 1..=${WORKER_SUGGEST_MAX_LIMIT}`);
      }
      const parsedLim = Number(limStr);
      if (!Number.isSafeInteger(parsedLim) || parsedLim < 1 || parsedLim > WORKER_SUGGEST_MAX_LIMIT) {
        throw new HttpError(400, `limit must be an integer in 1..=${WORKER_SUGGEST_MAX_LIMIT}`);
      }
      limit = parsedLim;
    }
    const colParam = url.searchParams.get("collections");
    if (colParam !== null && colParam.trim() !== "") {
      collections =
        colParam.trim() === "all"
          ? "all"
          : colParam
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
    }
    return { rawQ, limit, collections };
  }
  return { needsBody: true };
}

function validateSuggestBody(body) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "Suggest parameters must be a JSON object");
  }
  const hasQ = body.q !== undefined && body.q !== null;
  const hasPrefix = body.prefix !== undefined && body.prefix !== null;
  const hasQuery = body.query !== undefined && body.query !== null;
  const vals = [];
  if (hasQ) vals.push(body.q);
  if (hasPrefix) vals.push(body.prefix);
  if (hasQuery) vals.push(body.query);
  for (const v of vals) {
    if (typeof v !== "string") {
      throw new HttpError(400, "q must be a string");
    }
  }
  if (vals.length > 1 && vals.some((v) => v !== vals[0])) {
    throw new HttpError(400, "Conflicting q/prefix/query parameters");
  }
  const rawQ = vals.length > 0 ? vals[0] : "";
  if (rawQ.length > WORKER_SUGGEST_MAX_QUERY_CHARS || hasControlChars(rawQ)) {
    throw new HttpError(
      400,
      `q must be <= ${WORKER_SUGGEST_MAX_QUERY_CHARS} chars without control characters`,
    );
  }
  const limit = body.limit === undefined || body.limit === null ? WORKER_SUGGEST_DEFAULT_LIMIT : body.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > WORKER_SUGGEST_MAX_LIMIT) {
    throw new HttpError(400, `limit must be an integer in 1..=${WORKER_SUGGEST_MAX_LIMIT}`);
  }
  const collections = body.collections !== undefined && body.collections !== null ? body.collections : null;
  return { rawQ, limit, collections };
}

function planBoundedPrefixExpansion(bundle, posQueryText, exactTidSet, maxDfFrac, isInterleaved, policy) {
  const vocabSorted = getBundleVocabSorted(bundle);
  const prefixAvailable = bundleHasPrefixAvailable(bundle);
  const empty = {
    prefixAvailable,
    vocabSorted,
    tids: [],
    weights: [],
    docSpans: [],
    valSpans: [],
    docBridgeSpan: null,
    valBridgeSpan: null,
    prefixBytes: 0,
    prefixRangeGets: 0,
    termsResolved: [],
  };
  if (!prefixAvailable || !hasEligibleTrailingPrefixToken(posQueryText)) {
    return empty;
  }
  const vocabSize = Number(bundle.sparseMeta?.vocabSize ?? 0);
  if (vocabSize <= 0) return empty;
  // Use shard-local numDocs for planPrefixTerms maxDf (matches ux_query.rs & container.js).
  const shardDocs = bundle.sparseMeta?.numDocs || 0;
  const maxDf =
    maxDfFrac > 0 && maxDfFrac < 1 && shardDocs > 0
      ? Math.ceil(maxDfFrac * shardDocs)
      : shardDocs;
  const pTids = new Uint32Array(WORKER_PREFIX_MAX_TERMS);
  const pWeights = new Float32Array(WORKER_PREFIX_MAX_TERMS);
  const nPref = bundle.sparseEngine.planPrefixTerms(
    posQueryText,
    WORKER_PREFIX_MAX_TERMS,
    maxDf,
    pTids,
    pWeights,
    WORKER_PREFIX_MAX_SCAN,
  );
  if (nPref === 0) return empty;

  const dedup = [];
  const seen = new Set(exactTidSet);
  for (let i = 0; i < nPref; i++) {
    const tid = pTids[i];
    const weight = pWeights[i];
    if (seen.has(tid) || !(weight > 0) || !Number.isFinite(weight)) continue;
    seen.add(tid);
    dedup.push({ tid, weight });
  }
  if (dedup.length === 0) return empty;
  dedup.sort((a, b) => b.weight - a.weight || a.tid - b.tid);

  const candTids = Uint32Array.from(dedup.map((d) => d.tid));
  const docRanges = new BigUint64Array(candTids.length * 2);
  const valRanges = new BigUint64Array(candTids.length * 2);
  bundle.sparseEngine.termByteRanges(candTids, docRanges, valRanges);

  const cands = dedup.map((d, i) => {
    const docStart = bigIntToSafeNumber(docRanges[i * 2], "prefixDocStart");
    const docEnd = bigIntToSafeNumber(docRanges[i * 2 + 1], "prefixDocEnd");
    const valStart = isInterleaved ? 0 : bigIntToSafeNumber(valRanges[i * 2], "prefixValStart");
    const valEnd = isInterleaved ? 0 : bigIntToSafeNumber(valRanges[i * 2 + 1], "prefixValEnd");
    const docBytes = Math.max(0, docEnd - docStart);
    const valBytes = isInterleaved ? 0 : Math.max(0, valEnd - valStart);
    return {
      tid: d.tid,
      weight: d.weight,
      docStart,
      docEnd,
      valStart,
      valEnd,
      totalBytes: docBytes + valBytes,
    };
  });

  const kept = [];
  let sumBytes = 0;
  let docMin = Infinity;
  let docMax = -Infinity;
  let valMin = Infinity;
  let valMax = -Infinity;
  let prefixRangeGets = 0;
  const maxSpanLimit = policy?.maxSpanBytes ?? null;

  if (vocabSorted) {
    // Keep highest-weight prefix terms fitting inside a 1-GET contiguous bounding span <= 256 KiB.
    for (const c of cands) {
      if (sumBytes + c.totalBytes > WORKER_PREFIX_MAX_BYTES) continue;
      const nextDocMin = c.docEnd > c.docStart ? Math.min(docMin, c.docStart) : docMin;
      const nextDocMax = c.docEnd > c.docStart ? Math.max(docMax, c.docEnd) : docMax;
      const nextDocSpan = Number.isFinite(nextDocMin) ? Math.max(0, nextDocMax - nextDocMin) : 0;
      const nextValMin = !isInterleaved && c.valEnd > c.valStart ? Math.min(valMin, c.valStart) : valMin;
      const nextValMax = !isInterleaved && c.valEnd > c.valStart ? Math.max(valMax, c.valEnd) : valMax;
      const nextValSpan =
        !isInterleaved && Number.isFinite(nextValMin) ? Math.max(0, nextValMax - nextValMin) : 0;
      if (nextDocSpan + nextValSpan > WORKER_PREFIX_MAX_BYTES) continue;
      if (maxSpanLimit !== null && (nextDocSpan > maxSpanLimit || nextValSpan > maxSpanLimit)) continue;
      kept.push(c);
      sumBytes += c.totalBytes;
      docMin = nextDocMin;
      docMax = nextDocMax;
      valMin = nextValMin;
      valMax = nextValMax;
    }
    if (kept.length > 0) {
      prefixRangeGets =
        (Number.isFinite(docMin) && docMax > docMin ? 1 : 0) +
        (!isInterleaved && Number.isFinite(valMin) && valMax > valMin ? 1 : 0);
    }
  } else {
    // Legacy unsorted vocab: cap prefix postings to <= 2 coalesced GETs AND <= 256 KiB.
    const docSpansAcc = [];
    const valSpansAcc = [];
    const coalesceOpts = {
      gapMergeBytes: policy?.gapMergeBytes ?? DEFAULT_GAP_MERGE_BYTES,
      maxRanges: policy?.maxRanges ?? DEFAULT_MAX_PARALLEL_RANGES,
      waveRttBytes: 0,
      perRequestBytes: 0,
      maxSpanBytes: maxSpanLimit,
      maxBridgeBytes: policy?.maxBridgeBytes ?? null,
      maxRequests: null,
    };
    for (const c of cands) {
      const nextDocSpans =
        c.docEnd > c.docStart ? [...docSpansAcc, { start: c.docStart, end: c.docEnd }] : docSpansAcc;
      const nextValSpans =
        !isInterleaved && c.valEnd > c.valStart
          ? [...valSpansAcc, { start: c.valStart, end: c.valEnd }]
          : valSpansAcc;
      const coalDoc = nextDocSpans.length > 0 ? coalesceByteRangesDpJs(nextDocSpans, coalesceOpts) : [];
      const coalVal = nextValSpans.length > 0 ? coalesceByteRangesDpJs(nextValSpans, coalesceOpts) : [];
      const totalGets = coalDoc.length + coalVal.length;
      if (totalGets > WORKER_UNSORTED_PREFIX_MAX_GETS) continue;
      let totalCoalBytes = 0;
      for (const r of coalDoc) totalCoalBytes += r.end - r.start;
      for (const r of coalVal) totalCoalBytes += r.end - r.start;
      if (totalCoalBytes > WORKER_PREFIX_MAX_BYTES) continue;
      kept.push(c);
      sumBytes = totalCoalBytes;
      prefixRangeGets = totalGets;
      if (c.docEnd > c.docStart) docSpansAcc.push({ start: c.docStart, end: c.docEnd });
      if (!isInterleaved && c.valEnd > c.valStart) valSpansAcc.push({ start: c.valStart, end: c.valEnd });
    }
  }

  if (kept.length === 0) return empty;
  const docBridgeSpan =
    vocabSorted && Number.isFinite(docMin) && docMax > docMin ? { start: docMin, end: docMax } : null;
  const valBridgeSpan =
    vocabSorted && !isInterleaved && Number.isFinite(valMin) && valMax > valMin
      ? { start: valMin, end: valMax }
      : null;
  const finalBytes =
    vocabSorted
      ? (docBridgeSpan ? docBridgeSpan.end - docBridgeSpan.start : 0) +
        (valBridgeSpan ? valBridgeSpan.end - valBridgeSpan.start : 0)
      : sumBytes;

  return {
    prefixAvailable: true,
    vocabSorted,
    tids: kept.map((c) => c.tid),
    weights: kept.map((c) => c.weight),
    docSpans: kept.map((c) => ({ start: c.docStart, end: c.docEnd })),
    valSpans: isInterleaved ? [] : kept.map((c) => ({ start: c.valStart, end: c.valEnd })),
    docBridgeSpan,
    valBridgeSpan,
    prefixBytes: finalBytes,
    prefixRangeGets,
    termsResolved: [],
  };
}

function resolvePrefixTermsForHighlight(bundle, posQueryText, prefixTids) {
  if (!prefixTids || prefixTids.length === 0) return [];
  const tidSet = new Set(prefixTids);
  const resolved = new Map();
  const collectFromSuggest = (limit) => {
    if (typeof bundle?.sparseEngine?.suggestPrefixJson !== "function") return;
    try {
      const parsed = JSON.parse(
        bundle.sparseEngine.suggestPrefixJson(posQueryText, limit, WORKER_PREFIX_MAX_SCAN),
      );
      const items = Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
      for (const item of items) {
        if (!isPlainObject(item) || typeof item.term !== "string") continue;
        const tid = Number(item.termId);
        if (tidSet.has(tid) && !resolved.has(tid)) {
          resolved.set(tid, item.term);
        }
      }
    } catch {
      // Highlight resolution is best-effort.
    }
  };
  collectFromSuggest(WORKER_PREFIX_HIGHLIGHT_SUGGEST_LIMIT);
  if (resolved.size < tidSet.size && Array.isArray(bundle?.sparseMeta?.vocab)) {
    for (const tid of tidSet) {
      if (!resolved.has(tid) && typeof bundle.sparseMeta.vocab[tid] === "string") {
        resolved.set(tid, bundle.sparseMeta.vocab[tid]);
      }
    }
  }
  if (resolved.size < tidSet.size && WORKER_PREFIX_HIGHLIGHT_FALLBACK_LIMIT > WORKER_PREFIX_HIGHLIGHT_SUGGEST_LIMIT) {
    collectFromSuggest(WORKER_PREFIX_HIGHLIGHT_FALLBACK_LIMIT);
  }
  return Array.from(resolved.values());
}

function preplanCollectionRtt1(bundle, params, policy, precomputedRoaringRes = null) {
  const tombBits = bundle.tombstoneCount > 0 ? bundle.tombstones : null;
  const denseCandK = params.denseCandK ?? params.candK;
  const sparseCandK = params.sparseCandK ?? params.candK;
  const oversampleBase = Math.max(denseCandK, sparseCandK, FIXED_POOL_SIZE);
  const oversample = tombBits ? Math.min(bundle.tombstoneCount, Math.max(oversampleBase * 4, 256)) : 0;
  const isFshi = bundle.sparseKind === "fshi0001";
  const isInterleaved = bundle.sparseMeta?.interleaved === true;
  const isFsbm = bundle.sparseKind === "fsbm0002" || bundle.sparseKind === "fsbm0003";
  const excludeTerms = Array.isArray(params.excludeTerms) ? params.excludeTerms : [];
  const rawExcludeClauses =
    Array.isArray(params.excludeClauses) && params.excludeClauses.length > 0
      ? params.excludeClauses
      : excludeTerms
          .map((t) => (String(t).toLowerCase().match(LEXICAL_TOKEN_RE) ?? []).filter(Boolean))
          .filter((c) => c.length > 0);
  const extraLexicalTerms = Array.isArray(params.extraLexicalTerms) ? params.extraLexicalTerms : [];
  const posQueryText =
    params.positiveQuery !== undefined ? params.positiveQuery : params.query;
  const roaringRes = precomputedRoaringRes ??
    params.precomputedRoaringRes ?? { emptyMatch: false, allowBits: null, denyBits: null, rangeGets: 0 };
  const vocabSorted = getBundleVocabSorted(bundle);
  const prefixAvailable = bundleHasPrefixAvailable(bundle);

  let allowedSet = null;
  let prunedClusters = null;
  if (!roaringRes.emptyMatch && params.wantDense && denseCandK > 0 && params.filter) {
    if (!bundle.hasFacetSummary) {
      throw new HttpError(400, "filter requested but FSRSLM01 metadata has no FacetSummary");
    }
    let active;
    try {
      active = bundle.ivfEngine.pruneClusters(JSON.stringify(params.filter));
    } catch {
      throw new HttpError(400, "Invalid facet filter expression");
    }
    allowedSet = new Set(active);
    prunedClusters = active.length;
  }

  let exclAllDocs = false;
  const activeExclClauses = [];
  const exclTidToDf = new Map();
  let estExclUpper = 0;
  if (!roaringRes.emptyMatch && rawExcludeClauses.length > 0 && isFsbm && bundle.sparseEngine && bundle.numDocs > 0) {
    const tokenPlanCache = new Map();
    const resolveTokenTids = (tok) => {
      if (tokenPlanCache.has(tok)) return tokenPlanCache.get(tok);
      const pl = planFsbmTerms(bundle.sparseEngine, bundle.sparseMeta, tok, 16, 1.0);
      const arr = Array.from(pl.tids);
      tokenPlanCache.set(tok, arr);
      return arr;
    };
    for (const clause of rawExcludeClauses) {
      const partialTids = [];
      let clauseSatisfiable = true;
      let clauseMinDf = bundle.numDocs;
      for (const tok of clause) {
        const tids = resolveTokenTids(tok);
        if (tids.length === 0) {
          clauseSatisfiable = false;
          break;
        }
        for (const tid of tids) {
          const df =
            bundle.sparseMeta?.termDf && tid < bundle.sparseMeta.termDf.length
              ? bundle.sparseMeta.termDf[tid]
              : 0;
          if (df <= 0) {
            clauseSatisfiable = false;
            break;
          }
          if (df < clauseMinDf) clauseMinDf = df;
          if (df < bundle.numDocs) {
            partialTids.push(tid);
            if (!exclTidToDf.has(tid)) exclTidToDf.set(tid, df);
          }
        }
        if (!clauseSatisfiable) break;
      }
      if (!clauseSatisfiable) continue;
      const uniqPartial = [...new Set(partialTids)];
      if (uniqPartial.length === 0) {
        exclAllDocs = true;
        break;
      }
      activeExclClauses.push(uniqPartial);
      estExclUpper = Math.min(bundle.numDocs, estExclUpper + clauseMinDf);
    }
  }

  let termIds = new Uint32Array(0);
  let termWeights = new Float32Array(0);
  let docSpans = [];
  let valSpans = [];
  let docBridgeSpans = [];
  let valBridgeSpans = [];
  let prefixExpanded = 0;
  let prefixBytes = 0;
  let prefixRangeGets = 0;
  let prefixTerms = [];
  if (
    !roaringRes.emptyMatch &&
    !exclAllDocs &&
    params.wantSparse &&
    sparseCandK > 0 &&
    !isFshi &&
    (posQueryText.length > 0 || extraLexicalTerms.length > 0) &&
    bundle.sparseEngine
  ) {
    const mergedPairs = [];
    const exactTidSet = new Set();
    if (isFsbm) {
      const planned = planFsbmTerms(
        bundle.sparseEngine,
        bundle.sparseMeta,
        posQueryText,
        params.sparseMaxTerms,
        params.sparseMaxDfFrac,
        extraLexicalTerms,
      );
      for (let i = 0; i < planned.tids.length; i++) {
        exactTidSet.add(planned.tids[i]);
        mergedPairs.push({ tid: planned.tids[i], weight: planned.weights[i] });
      }
      if (params.prefix === true && params.trailingPositiveWord !== false && posQueryText.length > 0) {
        const pExp = planBoundedPrefixExpansion(
          bundle,
          posQueryText,
          exactTidSet,
          params.sparseMaxDfFrac,
          isInterleaved,
          policy,
        );
        if (pExp.tids.length > 0) {
          prefixExpanded = pExp.tids.length;
          prefixBytes = pExp.prefixBytes;
          prefixRangeGets = pExp.prefixRangeGets;
          if (pExp.docBridgeSpan) docBridgeSpans.push(pExp.docBridgeSpan);
          if (pExp.valBridgeSpan) valBridgeSpans.push(pExp.valBridgeSpan);
          for (let i = 0; i < pExp.tids.length; i++) {
            mergedPairs.push({ tid: pExp.tids[i], weight: pExp.weights[i] });
          }
          if (params.includeSnippets) {
            prefixTerms = resolvePrefixTermsForHighlight(bundle, posQueryText, pExp.tids);
          }
        }
      }
    }
    if (mergedPairs.length > 0) {
      mergedPairs.sort((a, b) => a.tid - b.tid);
      termIds = Uint32Array.from(mergedPairs.map((p) => p.tid));
      termWeights = Float32Array.from(mergedPairs.map((p) => p.weight));
      const docRanges = new BigUint64Array(termIds.length * 2);
      const valRanges = new BigUint64Array(termIds.length * 2);
      bundle.sparseEngine.termByteRanges(termIds, docRanges, valRanges);
      for (let i = 0; i < termIds.length; i++) {
        docSpans.push({
          start: bigIntToSafeNumber(docRanges[i * 2], "docStart"),
          end: bigIntToSafeNumber(docRanges[i * 2 + 1], "docEnd"),
        });
        if (!isInterleaved) {
          valSpans.push({
            start: bigIntToSafeNumber(valRanges[i * 2], "valStart"),
            end: bigIntToSafeNumber(valRanges[i * 2 + 1], "valEnd"),
          });
        }
      }
    }
  }

  let exclTermIds = new Uint32Array(0);
  let exclDocSpans = [];
  if (!roaringRes.emptyMatch && !exclAllDocs && activeExclClauses.length > 0 && exclTidToDf.size > 0) {
    const neededTids = Array.from(exclTidToDf.keys()).sort((a, b) => a - b);
    exclTermIds = Uint32Array.from(neededTids);
    const docRanges = new BigUint64Array(exclTermIds.length * 2);
    const valRanges = new BigUint64Array(exclTermIds.length * 2);
    bundle.sparseEngine.termByteRanges(exclTermIds, docRanges, valRanges);
    for (let i = 0; i < exclTermIds.length; i++) {
      exclDocSpans.push({
        start: bigIntToSafeNumber(docRanges[i * 2], "exclDocStart"),
        end: bigIntToSafeNumber(docRanges[i * 2 + 1], "exclDocEnd"),
      });
    }
  }

  const exclOversample =
    exclTermIds.length > 0
      ? Math.min(bundle.numDocs, Math.min(estExclUpper, Math.max(oversampleBase * 4, 256)))
      : 0;
  const hasRoarDeny = hasAnyDenyBit(roaringRes.denyBits) || hasAnyDenyBit(params.extraDenyBits);
  const boundedRoarOversample = hasRoarDeny
    ? Math.min(bundle.numDocs, Math.min(Math.max(oversampleBase * 4, 256), BOUNDED_ROAR_OVERSAMPLE_CAP))
    : 0;
  const canPreFilterSparse =
    isFshi || (isFsbm && typeof bundle.sparseEngine?.scoreRangeSlicesWithAllowBitset === "function");
  const denseRoarOversample = boundedRoarOversample;
  const sparseRoarOversample = canPreFilterSparse ? 0 : boundedRoarOversample;
  const denseFetchK = Math.min(bundle.numDocs || denseCandK, denseCandK + oversample + exclOversample + denseRoarOversample);
  const sparseFetchK = Math.min(bundle.numDocs || sparseCandK, sparseCandK + oversample + exclOversample + sparseRoarOversample);

  let probeIds = new Uint32Array(0);
  let probeSims = new Float32Array(0);
  let denseSpans = [];
  if (!roaringRes.emptyMatch && !exclAllDocs && params.wantDense && denseCandK > 0 && denseFetchK > 0 && params.queryVector) {
    const nlist = bundle.ivfMeta.nlist;
    const rawIds = new Uint32Array(nlist);
    const rawSims = new Float32Array(nlist);
    const kProbe = Math.max(1, Math.min(params.probeTopK ?? Math.min(params.topK, AUTO_NPROBE_MAX_K), AUTO_NPROBE_MAX_K));
    const nSel = bundle.ivfEngine.selectProbes(
      params.queryVector,
      allowedSet ? nlist : params.reqNprobe,
      kProbe,
      allowedSet ? nlist : params.maxNprobe,
      rawIds,
      rawSims,
    );
    const effLimit = params.reqNprobe > 0 ? Math.min(params.reqNprobe, params.maxNprobe) : params.maxNprobe;
    const keptIds = [];
    const keptSims = [];
    for (let i = 0; i < nSel && keptIds.length < effLimit; i++) {
      if (!allowedSet || allowedSet.has(rawIds[i])) {
        keptIds.push(rawIds[i]);
        keptSims.push(rawSims[i]);
      }
    }
    probeIds = Uint32Array.from(keptIds);
    probeSims = Float32Array.from(keptSims);
    if (probeIds.length > 0) {
      const rangeArr = new BigUint64Array(probeIds.length * 2);
      bundle.ivfEngine.clusterByteRanges(probeIds, rangeArr);
      for (let i = 0; i < probeIds.length; i++) {
        denseSpans.push({
          start: bigIntToSafeNumber(rangeArr[i * 2], `clusterStart[${probeIds[i]}]`),
          end: bigIntToSafeNumber(rangeArr[i * 2 + 1], `clusterEnd[${probeIds[i]}]`),
        });
      }
    }
  }

  const fshiQueryText =
    extraLexicalTerms.length > 0
      ? [posQueryText, ...extraLexicalTerms].filter(Boolean).join(" ")
      : posQueryText;
  let fshiPlan1Str = null;
  let fshiNeedFetch = false;
  if (
    !roaringRes.emptyMatch &&
    !exclAllDocs &&
    params.wantSparse &&
    sparseCandK > 0 &&
    sparseFetchK > 0 &&
    isFshi &&
    fshiQueryText.length > 0 &&
    bundle.sparseEngine &&
    typeof bundle.sparseEngine.planTry1 === "function"
  ) {
    try {
      fshiPlan1Str = bundle.sparseEngine.planTry1(fshiQueryText, params.sparseMaxTerms);
    } catch (err) {
      assertNoUnsupportedEnStemError(err, "FSHI0001 planTry1 failed");
    }
    const p1 = JSON.parse(fshiPlan1Str);
    fshiNeedFetch =
      (p1.hotExtTerms || []).some((h) => h.end > h.start) ||
      (p1.b1Buckets || []).some((b) => b.end > b.start);
  }

  const combinedDocSpans = [...docSpans, ...exclDocSpans];
  const combinedValSpans = isInterleaved ? [] : valSpans;
  const needDenseFetch = denseSpans.length > 0;
  const needExclFetch = exclTermIds.length > 0;
  const needSparseFetch = combinedDocSpans.length > 0 || combinedValSpans.length > 0 || fshiNeedFetch;
  const needsRtt1 = !roaringRes.emptyMatch && !exclAllDocs && (needDenseFetch || needSparseFetch);
  const weight = !needsRtt1
    ? 0
    : params.wantDense && params.wantSparse && isFshi
      ? 3
      : (params.wantDense && params.wantSparse) || (!params.wantDense && params.wantSparse && isFshi) || (params.wantDense && !params.wantSparse)
        ? 2
        : 1;
  const minFloor = !needsRtt1 ? 0 : needDenseFetch && needSparseFetch ? 2 : 1;

  return {
    tombBits,
    denseCandK,
    sparseCandK,
    denseFetchK,
    sparseFetchK,
    isFshi,
    isInterleaved,
    isFsbm,
    roaringRes,
    vocabSorted,
    prefixAvailable,
    allowedSet,
    prunedClusters,
    exclAllDocs,
    activeExclClauses,
    exclTidToDf,
    termIds,
    termWeights,
    docSpans,
    valSpans,
    docBridgeSpans,
    valBridgeSpans,
    prefixExpanded,
    prefixBytes,
    prefixRangeGets,
    prefixTerms,
    exclTermIds,
    exclDocSpans,
    probeIds,
    probeSims,
    denseSpans,
    fshiQueryText,
    fshiPlan1Str,
    combinedDocSpans,
    combinedValSpans,
    needDenseFetch,
    needExclFetch,
    needSparseFetch,
    needsRtt1,
    weight,
    minFloor,
  };
}

async function runCollectionLegs(bundle, params, transport, policy, rtt1Budget) {
  // Validate filter expression FIRST (preserving 400 on invalid filters even if exclAllDocs triggers).
  let roaringRes = params.preplan?.roaringRes ??
    params.precomputedRoaringRes ?? { emptyMatch: false, allowBits: null, denyBits: null, rangeGets: 0 };
  if (!params.preplan && !params.precomputedRoaringRes && params.exactFilter?.active) {
    roaringRes = await runRoaringFilter(bundle, params.exactFilter, transport);
  }
  const filterSemantics = params.exactFilter?.active
    ? "exact_roaring"
    : params.filter
      ? "cluster_pruned_approximate"
      : "none";
  if (roaringRes.emptyMatch || roaringRes.degraded) {
    return {
      denseRes: { ids: [], scores: [] },
      sparseRes: { ids: [], scores: [] },
      nprobeUsed: 0,
      prunedClusters: null,
      filterSemantics,
      roaringRes,
      roaringRangeGets: roaringRes.rangeGets,
      excludedDocCount: 0,
      exclAllDocs: false,
      vocabSorted: getBundleVocabSorted(bundle),
      prefixAvailable: bundleHasPrefixAvailable(bundle),
      prefixExpanded: 0,
      prefixBytes: 0,
      prefixRangeGets: 0,
      prefixTerms: [],
      degraded: Boolean(roaringRes.degraded),
    };
  }

  const plan = params.preplan ?? preplanCollectionRtt1(bundle, params, policy, roaringRes);
  if (plan.exclAllDocs) {
    return {
      denseRes: { ids: [], scores: [] },
      sparseRes: { ids: [], scores: [] },
      nprobeUsed: 0,
      prunedClusters: plan.prunedClusters,
      filterSemantics,
      roaringRes: plan.roaringRes,
      roaringRangeGets: plan.roaringRes.rangeGets,
      excludedDocCount: bundle.numDocs,
      exclAllDocs: true,
      vocabSorted: plan.vocabSorted,
      prefixAvailable: plan.prefixAvailable,
      prefixExpanded: 0,
      prefixBytes: 0,
      prefixRangeGets: 0,
      prefixTerms: [],
      degraded: false,
    };
  }

  const {
    tombBits,
    denseCandK,
    sparseCandK,
    denseFetchK,
    sparseFetchK,
    isFshi,
    isInterleaved,
    isFsbm,
    vocabSorted,
    prefixAvailable,
    prunedClusters,
    activeExclClauses,
    termIds,
    termWeights,
    docSpans,
    valSpans,
    docBridgeSpans,
    valBridgeSpans,
    prefixExpanded,
    prefixBytes,
    prefixRangeGets,
    prefixTerms,
    exclTermIds,
    probeIds,
    probeSims,
    denseSpans,
    fshiQueryText,
    fshiPlan1Str,
    combinedDocSpans,
    combinedValSpans,
    needDenseFetch,
    needExclFetch,
    needSparseFetch,
  } = plan;

  const effRtt1 = Math.max(0, Math.min(rtt1Budget, transport.remainingSubrequests()));
  let denseBudget = 0;
  let sparseBudget = 0;
  if (needDenseFetch && needSparseFetch) {
    denseBudget = Math.floor(effRtt1 / 2);
    sparseBudget = effRtt1 - denseBudget;
  } else if (needDenseFetch) {
    denseBudget = effRtt1;
  } else if (needSparseFetch) {
    sparseBudget = effRtt1;
  }
  if (needExclFetch && sparseBudget <= 0) {
    throw new HttpError(503, "subrequest_budget_exhausted", null, {
      degradedReason: "subrequest_budget_exhausted",
    });
  }

  let denseResolved =
    needDenseFetch && denseBudget > 0 ? resolveBundleAsset(bundle, bundle.manifest.assets.ivfClusters) : null;
  let effProbeIds = probeIds;
  let effProbeSims = probeSims;
  let effDenseSpans = denseSpans;
  let denseTrimmed = false;
  if (denseResolved && denseSpans.length > 0) {
    const fitDense = selectCoalescablePrefix(transport, denseSpans, { ...policy, maxRequests: denseBudget });
    if (fitDense < denseSpans.length) {
      denseTrimmed = true;
      effProbeIds = probeIds.subarray(0, fitDense);
      effProbeSims = probeSims.subarray(0, fitDense);
      effDenseSpans = denseSpans.slice(0, fitDense);
      if (fitDense === 0) {
        denseResolved = null;
      }
    }
  }

  let sparseResolved =
    !isFshi && sparseBudget > 0 && (combinedDocSpans.length > 0 || combinedValSpans.length > 0)
      ? resolveBundleAsset(bundle, bundle.manifest.assets.sparsePostings)
      : null;
  let effTermIds = termIds;
  let effTermWeights = termWeights;
  let effDocSpans = docSpans;
  let effValSpans = valSpans;
  let effCombinedDocSpans = combinedDocSpans;
  let effCombinedValSpans = combinedValSpans;
  let effDocBridgeSpans = docBridgeSpans;
  let effValBridgeSpans = valBridgeSpans;
  let sparseTrimmed = false;
  if (sparseResolved) {
    const sparseOpts = { ...policy, maxRequests: sparseBudget };
    const fullSparseSpans = isInterleaved
      ? [...effCombinedDocSpans, ...effDocBridgeSpans]
      : [...effCombinedDocSpans, ...effCombinedValSpans, ...effDocBridgeSpans, ...effValBridgeSpans];
    let fitsFull = false;
    try {
      transport.coalesce(fullSparseSpans, sparseOpts);
      fitsFull = true;
    } catch {
      fitsFull = false;
    }
    if (!fitsFull) {
      // Drop optional prefix bridge spans first, then trim lowest-weight positive terms
      // while NEVER dropping `-exclude` terms (fail closed with 503 if exclude cannot fit).
      const exclOnlyDocSpans = combinedDocSpans.slice(docSpans.length);
      if (needExclFetch) {
        try {
          transport.coalesce(exclOnlyDocSpans, sparseOpts);
        } catch {
          throw new HttpError(503, "subrequest_budget_exhausted", null, {
            degradedReason: "subrequest_budget_exhausted",
          });
        }
      }
      const order = Array.from({ length: termIds.length }, (_, i) => i).sort(
        (a, b) => (termWeights[b] ?? 0) - (termWeights[a] ?? 0) || a - b,
      );
      let lo = 0;
      let hi = order.length;
      const buildCandidate = (k) => {
        const chosen = order.slice(0, k).sort((a, b) => a - b);
        const cDoc = chosen.map((i) => docSpans[i]);
        const cVal = isInterleaved ? [] : chosen.map((i) => valSpans[i]);
        const cAll = isInterleaved ? [...cDoc, ...exclOnlyDocSpans] : [...cDoc, ...exclOnlyDocSpans, ...cVal];
        return { chosen, cDoc, cVal, cAll };
      };
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const cand = buildCandidate(mid);
        try {
          if (cand.cAll.length > 0) transport.coalesce(cand.cAll, sparseOpts);
          lo = mid;
        } catch {
          hi = mid - 1;
        }
      }
      const best = buildCandidate(lo);
      sparseTrimmed = true;
      effTermIds = Uint32Array.from(best.chosen.map((i) => termIds[i]));
      effTermWeights = Float32Array.from(best.chosen.map((i) => termWeights[i]));
      effDocSpans = best.cDoc;
      effValSpans = best.cVal;
      effCombinedDocSpans = [...best.cDoc, ...exclOnlyDocSpans];
      effCombinedValSpans = best.cVal;
      effDocBridgeSpans = [];
      effValBridgeSpans = [];
      if (effCombinedDocSpans.length === 0 && effCombinedValSpans.length === 0) {
        sparseResolved = null;
      }
    }
  }

  const fshiMaskBits = mergeDenyMasks(
    mergeDenyMasks(tombBits, roaringRes.denyBits, bundle.numDocs),
    params.extraDenyBits ?? null,
    bundle.numDocs,
  );
  const [denseBufs, sparseCombinedBufs, fshiRes] = await Promise.all([
    denseResolved
      ? transport.fetchCoalescedSpans(
          denseResolved.key,
          effDenseSpans,
          denseResolved.assetMeta,
          { ...policy, maxRequests: denseBudget },
        )
      : [],
    sparseResolved
      ? transport.fetchCoalescedSpans(
          sparseResolved.key,
          isInterleaved
            ? [...effCombinedDocSpans, ...effDocBridgeSpans]
            : [...effCombinedDocSpans, ...effCombinedValSpans, ...effDocBridgeSpans, ...effValBridgeSpans],
          sparseResolved.assetMeta,
          { ...policy, maxRequests: sparseBudget },
        )
      : [],
    params.wantSparse &&
    sparseFetchK > 0 &&
    isFshi &&
    fshiQueryText.length > 0 &&
    (sparseBudget > 0 || fshiPlan1Str !== null)
      ? runFshiSparseSearch(
          bundle,
          transport,
          fshiQueryText,
          params.sparseMaxTerms,
          sparseFetchK,
          fshiMaskBits,
          {
            ...policy,
            maxRequests: sparseBudget,
          },
          fshiPlan1Str,
        )
      : null,
  ]);

  // P2-1: Decode FSBM0002/3 doc-ID posting slices directly into compact bitsets (immune to q==0 impact
  // filtering and zero O(df) Int32/Float32 sort-heap allocation), intersect within each phrase-AND clause,
  // and union across distinct clauses into a fresh bitmask merged with tombBits before top-W_fixed finalization.
  let combinedMaskBits = tombBits;
  let excludedDocCount = 0;
  if (needExclFetch && sparseResolved) {
    const exclDocBufs = sparseCombinedBufs.slice(effDocSpans.length, effCombinedDocSpans.length);
    const maskBytes = Math.ceil(bundle.numDocs / 8);
    const tidBitsets = new Map();
    for (let i = 0; i < exclTermIds.length; i++) {
      const tid = exclTermIds[i];
      const bits = new Uint8Array(maskBytes);
      decodeFsbmDocIdsIntoBitset(bundle.sparseMeta, tid, exclDocBufs[i], bits);
      tidBitsets.set(tid, bits);
    }

    const exclUnion = new Uint8Array(maskBytes);
    for (const clause of activeExclClauses) {
      if (clause.length === 1) {
        const b = tidBitsets.get(clause[0]);
        if (b) {
          for (let bi = 0; bi < maskBytes; bi++) exclUnion[bi] |= b[bi];
        }
      } else {
        const first = tidBitsets.get(clause[0]);
        if (!first) continue;
        const inter = new Uint8Array(first);
        for (let ci = 1; ci < clause.length; ci++) {
          const next = tidBitsets.get(clause[ci]);
          if (!next) {
            inter.fill(0);
            break;
          }
          for (let bi = 0; bi < maskBytes; bi++) inter[bi] &= next[bi];
        }
        for (let bi = 0; bi < maskBytes; bi++) exclUnion[bi] |= inter[bi];
      }
    }

    for (let did = 0; did < bundle.numDocs; did++) {
      if ((exclUnion[did >>> 3] & (1 << (did & 7))) !== 0) {
        excludedDocCount += 1;
      }
    }
    if (excludedDocCount > 0) {
      const merged = new Uint8Array(maskBytes);
      if (tombBits) merged.set(tombBits.subarray(0, Math.min(tombBits.byteLength, maskBytes)));
      for (let bi = 0; bi < maskBytes; bi++) merged[bi] |= exclUnion[bi];
      combinedMaskBits = merged;
    }
  }

  if (roaringRes.denyBits) {
    combinedMaskBits = mergeDenyMasks(combinedMaskBits, roaringRes.denyBits, bundle.numDocs);
  }
  if (params.extraDenyBits) {
    combinedMaskBits = mergeDenyMasks(combinedMaskBits, params.extraDenyBits, bundle.numDocs);
  }
  let denseRes = { ids: [], scores: [] };
  if (params.wantDense && denseResolved && effProbeIds.length > 0) {
    const packedDense = packPayloads(denseBufs);
    const outIds = new Int32Array(denseFetchK).fill(UNFILLED_ID);
    const outScores = new Float32Array(denseFetchK).fill(UNFILLED_SCORE);
    const nRaw = bundle.ivfEngine.scanClusters(
      params.queryVector,
      effProbeIds,
      effProbeSims,
      packedDense.payloads,
      packedDense.offsets,
      denseFetchK,
      0.0,
      outIds,
      outScores,
    );
    denseRes = filterTombstones(outIds, outScores, nRaw, combinedMaskBits, denseCandK);
  }

  let sparseRes = fshiRes ?? { ids: [], scores: [] };
  if (params.wantSparse && sparseResolved && !isFshi && effTermIds.length > 0) {
    const docBufs = sparseCombinedBufs.slice(0, effDocSpans.length);
    const valBufs = isInterleaved
      ? []
      : sparseCombinedBufs.slice(effCombinedDocSpans.length, effCombinedDocSpans.length + effValSpans.length);
    const docPacked = packPayloads(docBufs);
    const valPacked = isInterleaved
      ? { payloads: new Uint8Array(0), offsets: new Uint32Array(0) }
      : packPayloads(valBufs);
    const outIds = new Int32Array(sparseFetchK).fill(UNFILLED_ID);
    const outScores = new Float32Array(sparseFetchK).fill(UNFILLED_SCORE);
    const usePreFilterAllow =
      isFsbm &&
      combinedMaskBits &&
      typeof bundle.sparseEngine.scoreRangeSlicesWithAllowBitset === "function";
    let nRaw;
    if (usePreFilterAllow) {
      const effAllowBits = invertAllowBitset(combinedMaskBits, bundle.numDocs);
      nRaw = bundle.sparseEngine.scoreRangeSlicesWithAllowBitset(
        effTermIds,
        effTermWeights,
        docPacked.payloads,
        docPacked.offsets,
        valPacked.payloads,
        valPacked.offsets,
        sparseFetchK,
        effAllowBits,
        outIds,
        outScores,
      );
      sparseRes = filterTombstones(
        outIds,
        outScores,
        trimPositiveHits(outIds, outScores, nRaw),
        null,
        sparseCandK,
      );
    } else {
      nRaw = bundle.sparseEngine.scoreRangeSlices(
        effTermIds,
        effTermWeights,
        docPacked.payloads,
        docPacked.offsets,
        valPacked.payloads,
        valPacked.offsets,
        sparseFetchK,
        outIds,
        outScores,
      );
      sparseRes = filterTombstones(
        outIds,
        outScores,
        trimPositiveHits(outIds, outScores, nRaw),
        combinedMaskBits,
        sparseCandK,
      );
    }
  }

  const legDegraded =
    (needDenseFetch && denseBudget <= 0) ||
    (needSparseFetch && sparseBudget <= 0) ||
    denseTrimmed ||
    sparseTrimmed ||
    Boolean(fshiRes?.degraded) ||
    Boolean(roaringRes?.degraded);
  return {
    denseRes,
    sparseRes,
    nprobeUsed: denseResolved ? effProbeIds.length : 0,
    prunedClusters,
    filterSemantics,
    roaringRes,
    roaringRangeGets: roaringRes.rangeGets,
    excludedDocCount,
    exclAllDocs: false,
    vocabSorted,
    prefixAvailable,
    prefixExpanded,
    prefixBytes,
    prefixRangeGets,
    prefixTerms,
    degraded: legDegraded,
  };
}

/**
 * Creates a Cloudflare Worker fetch handler with optional injected `vpack-wasm`
 * module and bounded immutable isolate-level metadata reuse.
 */
export function createWorkerHandler(options = {}) {
  const wasm = options.wasm ?? null;
  const reuseMeta = options.reuseMeta === true;
  const maxMetaEntries = Math.max(1, options.maxMetaEntries ?? DEFAULT_MAX_META_ENTRIES);
  const maxExactShardMetaEntries = Math.max(1, options.maxExactShardMetaEntries ?? maxMetaEntries);
  const queryCacheOverride = options.queryCache ?? null;
  const vectorCacheOverride = options.vectorCache ?? null;
  const defaultAcronymMap = options.acronymMap !== undefined ? parseAcronymMap(options.acronymMap) : null;
  // Scoped strictly to this handler instance; stores ref-counted immutable metadata entries
  // `{ bundle, refs, evicted }` so LRU eviction never frees WASM handles still in use by
  // concurrent requests, and concurrent miss races never leak duplicate handles.
  const metaCache = reuseMeta ? new Map() : null;
  const metaInFlight = reuseMeta ? new Map() : null;
  const resolveHandler = reuseMeta ? createResolveHandler({ wasm, maxMetaEntries }) : null;
  const graphHandler = reuseMeta ? createGraphHandler({ wasm, maxMetaEntries }) : null;
  let ddkManifestCache = reuseMeta ? new WeakMap() : null;

  function isSafeManifestSegment(value) {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 128 &&
      value.trim() === value &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      !value.includes("/") &&
      !value.includes("\\") &&
      value !== "." &&
      value !== ".."
    );
  }

  function makeDdkEnvelope(status, code, problem, message) {
    return { problem, code, status, message };
  }

  function makeDdkHttpError(status, code, problem, message) {
    const err = new Error(message);
    err.status = status;
    err.toEnvelope = () => makeDdkEnvelope(status, code, problem, message);
    return err;
  }

  function ddkErrorResponseFromErr(pathname, err) {
    if (err && typeof err.toEnvelope === "function" && Number.isInteger(err.status)) {
      return jsonResponse(err.toEnvelope(), err.status);
    }
    if (err instanceof HttpError) {
      return jsonResponse(
        makeDdkEnvelope(err.status, "invalid_search_request", "question", err.publicMessage),
        err.status,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/subrequest budget exhausted/i.test(msg) || /maxRequests=\d+ cannot be satisfied/i.test(msg)) {
      return jsonResponse(
        makeDdkEnvelope(
          504,
          "search_interrupted",
          "interrupted",
          "The index request exceeded its bounded latency or subrequest budget.",
        ),
        504,
      );
    }
    logJson("error", "ddk_route.failed", { path: pathname, error: msg });
    return jsonResponse(
      makeDdkEnvelope(
        503,
        "search_unavailable",
        "broken",
        "The index worker failed to answer the request.",
      ),
      503,
    );
  }

  async function loadDdkManifest(manifestKey, bucket, env, ddkTransport) {
    const ttlMs = envInt(env?.MANIFEST_TTL_MS, 30_000, 0, 3_600_000);
    const cacheRef = ddkManifestCache;
    if (cacheRef && ttlMs > 0) {
      const bucketMap = cacheRef.get(bucket);
      if (bucketMap && bucketMap.has(manifestKey)) {
        const entry = bucketMap.get(manifestKey);
        if (Date.now() < entry.expiresAt) {
          bucketMap.delete(manifestKey);
          bucketMap.set(manifestKey, entry);
          return entry.manifest;
        }
        bucketMap.delete(manifestKey);
      }
      let rawMan;
      try {
        rawMan = await ddkTransport.getWholeBytes(manifestKey);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/^Missing R2 object '/.test(msg)) {
          throw makeDdkHttpError(
            404,
            "search_not_indexed",
            "missing",
            "The requested manifest object was not found.",
          );
        }
        throw err;
      }
      const parsed = parseStrictJsonBytes(
        rawMan,
        "manifest",
        (msg) => makeDdkHttpError(503, "search_unavailable", "broken", msg),
      );
      if (ddkManifestCache !== cacheRef) {
        return parsed;
      }
      let postMap = cacheRef.get(bucket);
      if (!postMap) {
        postMap = new Map();
        cacheRef.set(bucket, postMap);
      }
      if (postMap.has(manifestKey)) {
        postMap.delete(manifestKey);
      }
      while (postMap.size >= maxMetaEntries) {
        const oldestKey = postMap.keys().next().value;
        postMap.delete(oldestKey);
      }
      postMap.set(manifestKey, { manifest: parsed, expiresAt: Date.now() + ttlMs });
      return parsed;
    }
    let rawMan;
    try {
      rawMan = await ddkTransport.getWholeBytes(manifestKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/^Missing R2 object '/.test(msg)) {
        throw makeDdkHttpError(
          404,
          "search_not_indexed",
          "missing",
          "The requested manifest object was not found.",
        );
      }
      throw err;
    }
    return parseStrictJsonBytes(
      rawMan,
      "manifest",
      (msg) => makeDdkHttpError(503, "search_unavailable", "broken", msg),
    );
  }

  function resolveExactManifestKey(env, body) {
    const envKey = typeof env?.EXACT_MANIFEST_KEY === "string" ? env.EXACT_MANIFEST_KEY.trim() : "";
    if (envKey) return envKey;
    if (body.dataset !== undefined && body.dataset !== null && !isSafeManifestSegment(body.dataset)) {
      throw makeDdkHttpError(400, "invalid_search_request", "question", "Invalid 'dataset' parameter.");
    }
    if (isSafeManifestSegment(body.catalog) && isSafeManifestSegment(body.dataset)) {
      return `${body.catalog}/${body.dataset}/exact_manifest.json`;
    }
    if (isSafeManifestSegment(body.dataset)) {
      return `${body.dataset}/exact_manifest.json`;
    }
    return "";
  }

  function resolveGraphManifestKey(env, body) {
    const envKey = typeof env?.GRAPH_MANIFEST_KEY === "string" ? env.GRAPH_MANIFEST_KEY.trim() : "";
    if (envKey) return envKey;
    if (isSafeManifestSegment(body.catalog)) {
      return `${body.catalog}/graph_manifest.json`;
    }
    return "";
  }

  function loadBundleMacroCtx(env, ddkTransport, requestedTarget = null) {
    const bucket = env?.ROW_SEARCH_BUCKET ?? env?.SEARCH_BUCKET;
    const ddkFlags = getDdkEnvFlags(wasm, env);
    return resolveBundleMacroContext({
      env,
      bucket,
      transport: ddkTransport,
      loadManifest: (key) => loadDdkManifest(key, bucket, env, ddkTransport),
      parseArchivePointer,
      parseSegmentManifest,
      parseFederationManifest,
      macroAtlasScope: ddkFlags.macroAtlasScope,
      requestedTarget,
    });
  }

  async function handleDdkRoute(pathname, request, env, ctx, options = {}) {
    let activeHandler = null;
    let ownsActiveHandler = false;
    try {
      const body = await readBoundedJson(request, MAX_REQUEST_BYTES);
      if (!isPlainObject(body)) {
        return jsonResponse(
          makeDdkEnvelope(400, "invalid_search_request", "question", "Request body must be a JSON object."),
          400,
        );
      }
      if (body.catalog !== undefined && body.catalog !== null && !isSafeManifestSegment(body.catalog)) {
        return jsonResponse(
          makeDdkEnvelope(400, "invalid_search_request", "question", "Invalid 'catalog' parameter."),
          400,
        );
      }
      if (
        body.collection !== undefined &&
        body.collection !== null &&
        typeof body.collection === "string" &&
        body.catalog !== undefined &&
        body.catalog !== null &&
        typeof body.catalog === "string" &&
        body.collection !== body.catalog
      ) {
        return jsonResponse(
          makeDdkEnvelope(
            400,
            "invalid_search_request",
            "question",
            "Conflicting 'collection' and 'catalog' parameters.",
          ),
          400,
        );
      }
      const bucket = env?.ROW_SEARCH_BUCKET ?? env?.SEARCH_BUCKET;
      if (!bucket || typeof bucket.get !== "function") {
        return jsonResponse(
          makeDdkEnvelope(503, "search_unavailable", "broken", "ROW_SEARCH_BUCKET/SEARCH_BUCKET binding is missing."),
          503,
        );
      }
      const isResolve = pathname === "/v1/resolve";
      const isMacro = pathname === "/v1/graph/macro";
      if (isMacro) {
        const macroScope =
          typeof env?.MACRO_ATLAS_AUDIENCE_SCOPE === "string"
            ? env.MACRO_ATLAS_AUDIENCE_SCOPE.trim()
            : "";
        if (macroScope !== "" && macroScope !== "public") {
          return jsonResponse(
            makeDdkEnvelope(
              403,
              "disclosure_refused",
              "unsupported",
              `Refusing MACRO_ATLAS_AUDIENCE_SCOPE='${macroScope}' in public context.`,
            ),
            403,
          );
        }
      }
      const ddkTransport = makeTransport(env, ctx, wasm, bucket);
      const envGraphKey =
        typeof env?.GRAPH_MANIFEST_KEY === "string" ? env.GRAPH_MANIFEST_KEY.trim() : "";
      const envMacroKey =
        typeof env?.MACRO_ATLAS_KEY === "string" ? env.MACRO_ATLAS_KEY.trim() : "";
      const useStandaloneMacro = isMacro && !envGraphKey && Boolean(envMacroKey);
      let bundleMacroCtx = null;
      if (isMacro) {
        // Always check bundle-root audience scope strictly BEFORE envGraphKey/MACRO_ATLAS_KEY/501!
        bundleMacroCtx =
          options.preloadedMacroCtx ??
          (await loadBundleMacroCtx(env, ddkTransport, body.collection ?? body.catalog ?? null));
        if (bundleMacroCtx.enclavePrivateBlocked) {
          return jsonResponse(
            makeDdkEnvelope(
              403,
              "disclosure_refused",
              "unsupported",
              bundleMacroCtx.blockReason,
            ),
            403,
          );
        }
        if (!envGraphKey && !envMacroKey && bundleMacroCtx.ambiguous) {
          return jsonResponse(
            makeDdkEnvelope(
              400,
              "invalid_search_request",
              "question",
              "Multiple collections expose macroAtlas; specify 'collection' or 'catalog'.",
            ),
            400,
          );
        }
      }
      const useBundleMacro = isMacro && !envGraphKey && !envMacroKey && Boolean(bundleMacroCtx?.manifest);
      const manifestKey = useStandaloneMacro || useBundleMacro
        ? ""
        : isResolve
          ? resolveExactManifestKey(env, body)
          : resolveGraphManifestKey(env, body);
      if (!manifestKey && !useStandaloneMacro && !useBundleMacro) {
        return jsonResponse(
          makeDdkEnvelope(
            404,
            "search_not_indexed",
            "missing",
            isResolve
              ? "No exact-key manifest is configured."
              : "No graph manifest is configured.",
          ),
          404,
        );
      }
      let manifest;
      let manifestPrefix = "";
      if (useStandaloneMacro) {
        manifest = {
          planes: {
            macroAtlas: {
              path: envMacroKey,
              format: "fsma_v1",
              ...(typeof env?.MACRO_ATLAS_AUDIENCE_SCOPE === "string" &&
              env.MACRO_ATLAS_AUDIENCE_SCOPE.trim()
                ? { audienceScope: env.MACRO_ATLAS_AUDIENCE_SCOPE.trim() }
                : {}),
            },
          },
        };
      } else if (useBundleMacro) {
        manifest = bundleMacroCtx.manifest;
        manifestPrefix = bundleMacroCtx.manifestPrefix;
      } else {
        const rawMan = await loadDdkManifest(manifestKey, bucket, env, ddkTransport);
        if (isMacro) {
          const macroState = inspectBundleMacroState(rawMan);
          if (macroState.blocked) {
            return jsonResponse(
              makeDdkEnvelope(
                403,
                "disclosure_refused",
                "unsupported",
                macroState.reason,
              ),
              403,
            );
          }
          manifest = macroState.normalizedManifest ?? rawMan;
        } else {
          manifest = rawMan;
        }
        manifestPrefix = dirnamePrefix(manifestKey);
      }
      const manifestCatalog =
        typeof manifest.catalog === "string" && manifest.catalog.trim() ? manifest.catalog.trim() : "";
      const catalog = manifestCatalog || (isSafeManifestSegment(body.catalog) ? body.catalog : "");
      if (isResolve) {
        activeHandler = resolveHandler ?? createResolveHandler({ wasm, maxMetaEntries: 1 });
        ownsActiveHandler = !resolveHandler;
        const result = await activeHandler.resolve({
          catalog,
          exactManifest: manifest,
          manifestPrefix,
          body,
          bucket,
          transport: ddkTransport,
          ctx,
        });
        return jsonResponse(result);
      }
      activeHandler = graphHandler ?? createGraphHandler({ wasm, maxMetaEntries: 1 });
      ownsActiveHandler = !graphHandler;
      const actionFn =
        pathname === "/v1/graph/neighbors"
          ? activeHandler.neighbors
          : pathname === "/v1/graph/paths"
            ? activeHandler.paths
            : activeHandler.macro;
      const result = await actionFn({
        catalog,
        graphManifest: manifest,
        manifestPrefix,
        body,
        bucket,
        transport: ddkTransport,
        ctx,
      });
      return jsonResponse(result);
    } catch (err) {
      return ddkErrorResponseFromErr(pathname, err);
    } finally {
      if (ownsActiveHandler && activeHandler) {
        activeHandler.clearCache();
      }
    }
  }

  function retainEntry(entry) {
    entry.refs += 1;
    let released = false;
    return {
      bundle: entry.bundle,
      release() {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.evicted && entry.refs === 0) {
          freeBundle(entry.bundle);
        }
      },
    };
  }

  function cacheGet(key) {
    if (!metaCache || !metaCache.has(key)) return null;
    const entry = metaCache.get(key);
    // Refresh LRU position.
    metaCache.delete(key);
    metaCache.set(key, entry);
    return retainEntry(entry);
  }

  function cachePut(key, bundle) {
    if (!metaCache) {
      let released = false;
      return {
        bundle,
        release() {
          if (released) return;
          released = true;
          freeBundle(bundle);
        },
      };
    }
    // Concurrent cache-miss race: keep the existing cached entry and free the duplicate immediately.
    if (metaCache.has(key)) {
      freeBundle(bundle);
      return cacheGet(key);
    }
    while (metaCache.size >= maxMetaEntries) {
      const oldestKey = metaCache.keys().next().value;
      const evicted = metaCache.get(oldestKey);
      metaCache.delete(oldestKey);
      evicted.evicted = true;
      if (evicted.refs === 0) {
        freeBundle(evicted.bundle);
      }
    }
    const entry = { bundle, refs: 0, evicted: false };
    metaCache.set(key, entry);
    return retainEntry(entry);
  }

  async function loadOrJoinMetaCache(cacheKey, loadFn) {
    return runSingleFlightTimestamp(
      metaInFlight,
      cacheKey,
      () => cacheGet(cacheKey),
      async () => {
        const cached = cacheGet(cacheKey);
        if (cached) return cached;
        const bundle = await loadFn();
        return cachePut(cacheKey, bundle);
      },
    );
  }

  async function resolveBundleDescriptor(manifestKey, env, transport, { allowFederation = false } = {}) {
    const directCacheKey = `direct:${manifestKey}`;
    // Direct immutable manifest keys hit metaCache with 0 R2 subrequests.
    // Mutable archive pointers (latest.json) and federation manifests are NEVER stored
    // under `directCacheKey`, so every request re-checks the tiny root JSON and hits
    // metaCache keyed by each immutable target bundle descriptor for instant cutover/rollback.
    const directHit = cacheGet(directCacheKey);
    if (directHit) {
      return { kind: "bundle", lease: directHit };
    }
    const rootBytes = await transport.getWholeBytes(manifestKey, null);
    const rootObj = parseStrictJsonBytes(rootBytes, "root manifest", (msg) => new Error(msg));

    if (isPlainObject(rootObj) && rootObj.schema === FEDERATION_MANIFEST_SCHEMA) {
      if (!allowFederation) {
        throw new Error("Nested federation_manifest.json is not allowed");
      }
      const federation = parseFederationManifest(rootObj);
      return { kind: "federation", manifestKey, federation };
    }

    if (isPlainObject(rootObj) && rootObj.schema === POINTER_SCHEMA) {
      const ptr = parseArchivePointer(rootObj);
      const pointerInfo = { ...ptr, pointerKey: manifestKey };
      if (ptr.layout === "content_addressed") {
        const cacheKey = `seg:${JSON.stringify([
          ptr.segmentManifestKey,
          ptr.segmentManifestSha256,
          ptr.packId,
          ptr.release,
          ptr.releaseSeq,
          ptr.archive ?? "",
        ])}`;
        const cached = cacheGet(cacheKey);
        if (cached) {
          return { kind: "bundle", lease: cached };
        }
        return {
          kind: "pending",
          cacheKey,
          loadFn: async () => {
            const segBytes = await transport.getWholeBytes(ptr.segmentManifestKey, {
              sha256: ptr.segmentManifestSha256,
            });
            const segObj = parseStrictJsonBytes(
              segBytes,
              "segment_manifest.json",
              (msg) => new Error(msg),
            );
            return loadBundleFromSegmentManifest(
              ptr.segmentManifestKey,
              segObj,
              transport,
              wasm,
              pointerInfo,
            );
          },
        };
      }
      const targetManifestKey = `${ptr.releasePrefix}/range_manifest.json`;
      const cacheKey = `ptr:${JSON.stringify([
        targetManifestKey,
        ptr.packId,
        ptr.release,
        ptr.releaseSeq,
        ptr.archive ?? "",
      ])}`;
      const cached = cacheGet(cacheKey);
      if (cached) {
        return { kind: "bundle", lease: cached };
      }
      return {
        kind: "pending",
        cacheKey,
        loadFn: async () => {
          const rmBytes = await transport.getWholeBytes(targetManifestKey, null);
          const rmObj = parseStrictJsonBytes(
            rmBytes,
            "range_manifest.json",
            (msg) => new Error(msg),
          );
          return loadRangeBundleFromManifest(targetManifestKey, rmObj, transport, wasm, {
            releaseInfo: {
              pointerKey: manifestKey,
              archive: ptr.archive,
              release: ptr.release,
              releaseSeq: ptr.releaseSeq,
              packId: ptr.packId,
              layout: "release",
              segmentManifestKey: null,
            },
          });
        },
      };
    }

    if (isPlainObject(rootObj) && rootObj.schema === SEGMENT_MANIFEST_SCHEMA) {
      return {
        kind: "pending",
        cacheKey: directCacheKey,
        loadFn: () => loadBundleFromSegmentManifest(manifestKey, rootObj, transport, wasm, null),
      };
    }

    return {
      kind: "pending",
      cacheKey: directCacheKey,
      hintHasDense: Boolean(rootObj?.assets?.ivfMeta),
      hintSparseBytes: Number(rootObj?.assets?.sparseMeta?.nbytes ?? 0),
      loadFn: () => loadRangeBundleFromManifest(manifestKey, rootObj, transport, wasm),
    };
  }

  async function acquireBundleByKey(manifestKey, env, transport, { allowFederation = false } = {}) {
    const desc = await resolveBundleDescriptor(manifestKey, env, transport, { allowFederation });
    if (desc.kind !== "pending") {
      return desc;
    }
    const lease = await loadOrJoinMetaCache(desc.cacheKey, desc.loadFn);
    return { kind: "bundle", lease };
  }

  function validateFederationEntryLease(entry, lease) {
    try {
      const b = lease.bundle;
      if (entry.expectedPackId && b.releaseInfo?.packId !== entry.expectedPackId) {
        throw new Error(`Collection '${entry.id}' packId mismatch`);
      }
      if (
        entry.minReleaseSeq !== null &&
        (!Number.isSafeInteger(b.releaseInfo?.releaseSeq) || b.releaseInfo.releaseSeq < entry.minReleaseSeq)
      ) {
        throw new Error(`Collection '${entry.id}' releaseSeq below minReleaseSeq`);
      }
      const spaceMeta = resolveCollectionSpaceMeta(entry, b);
      return { entry, lease, spaceMeta };
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  async function acquireFederationBundles(entries, env, transport) {
    // Phase 1: resolve tiny pointers in parallel (1 RTT on warm cache hits).
    const descSettled = await Promise.allSettled(
      entries.map(async (entry, idx) => {
        const desc = await resolveBundleDescriptor(entry.key, env, transport, { allowFederation: false });
        if (desc.kind === "federation") {
          throw new Error(`Collection '${entry.id}' did not resolve to a range bundle`);
        }
        return { idx, entry, desc };
      }),
    );

    const resultsByIdx = new Array(entries.length).fill(null);
    const pendingCold = [];
    let firstErr = null;
    for (const item of descSettled) {
      if (item.status === "fulfilled") {
        const { idx, entry, desc } = item.value;
        if (desc.kind === "bundle") {
          try {
            resultsByIdx[idx] = validateFederationEntryLease(entry, desc.lease);
          } catch (err) {
            if (!firstErr) firstErr = err;
          }
        } else {
          pendingCold.push({ idx, entry, desc });
        }
      } else if (!firstErr) {
        firstErr = item.reason;
      }
    }

    if (firstErr) {
      for (const a of resultsByIdx) {
        if (a) a.lease.release();
      }
      throw firstErr;
    }

    // Phase 2: load cold misses sequentially largest/dense-first (e.g. `ct` FSHI+IVF before
    // smaller lexical siblings) through single-flight `metaInFlight` so the largest
    // wasm-bindgen scratch slab is reused by all subsequent bundles (-15 MiB permanent WASM
    // RAM) and concurrent cold requests never stampede the 128 MiB isolate ceiling.
    if (pendingCold.length > 0) {
      const coldPriority = (item) => {
        const e = item.entry;
        const hasDenseHint = Boolean(
          e.vectorSpace ||
            e.dim !== null ||
            e.encoderModel ||
            e.vectorSpaceId ||
            item.desc.hintHasDense,
        );
        const largeSparseHint = Number(item.desc.hintSparseBytes ?? 0) > LARGE_SPARSE_META_SERIALIZE_BYTES;
        return (hasDenseHint ? 4 : 0) + (largeSparseHint ? 2 : 0) + ((e.weight ?? 1) > 1 ? 1 : 0);
      };
      pendingCold.sort((a, b) => coldPriority(b) - coldPriority(a) || a.idx - b.idx);
      try {
        for (const item of pendingCold) {
          const lease = await loadOrJoinMetaCache(item.desc.cacheKey, item.desc.loadFn);
          resultsByIdx[item.idx] = validateFederationEntryLease(item.entry, lease);
        }
      } catch (err) {
        for (const a of resultsByIdx) {
          if (a) a.lease.release();
        }
        throw err;
      }
    }

    const acquired = resultsByIdx.filter(Boolean);
    let released = false;
    return {
      items: acquired,
      release() {
        if (released) return;
        released = true;
        for (const a of acquired) a.lease.release();
      },
    };
  }

  async function acquireRoot(env, transport) {
    const manifestKey = String(env.MANIFEST_KEY || "range_manifest.json");
    return acquireBundleByKey(manifestKey, env, transport, { allowFederation: true });
  }

  function formatFederationHealth(fed, items, transport, env, includeRuntimeFields = true) {
    const autoEmbedEnabled = envBool(env?.ENABLE_WORKERS_AI_EMBED, false);
    const loadedIds = new Set(items.map((it) => it.entry.id));
    const collections = items.map(({ entry, lease, spaceMeta }) => {
      const b = lease.bundle;
      const colReleaseId = resolveReleaseId(b, fed);
      return {
        id: entry.id,
        bundleId: b.manifest.bundleId ?? null,
        release_id: colReleaseId,
        ...formatReleaseFields(b.releaseInfo),
        numDocs: b.numDocs,
        defaultInFederation: entry.defaultInFederation !== false,
        hasDense: Boolean(b.ivfMeta),
        hasSparse: Boolean(b.sparseMeta),
        hasExactKeys: Boolean(b.hasExactKeys),
        hasRoaringFilters: Boolean(b.hasRoaringFilters),
        hasGroupIds: Boolean(b.hasGroupIds),
        vectorSpaceId: spaceMeta.vectorSpaceId,
        vectorSpace: spaceMeta.vectorSpace ?? null,
        sparseLeg: b.sparseKind,
        sparseKind: b.sparseKind,
        tokenizer: b.sparseTokenizer,
        vocabSize: b.sparseMeta?.vocabSize ?? null,
        hasFacetSummary: b.hasFacetSummary,
        tombstoneCount: b.tombstoneCount,
        vocabSorted: getBundleVocabSorted(b),
        uxQueryEnabled: bundleHasUxQuery(b),
        prefixAvailable: bundleHasPrefixAvailable(b),
        suggestAvailable: bundleHasPrefixAvailable(b) || Boolean(b.hasVocabSidecar),
        hasDateU16: Boolean(b.hasDateU16),
        hasDatePlane: Boolean(b.hasDatePlane),
        hasPageOffsets: Boolean(b.hasPageOffsets),
        hasExternalIds: Boolean(b.hasExternalIds),
        hasVocabSidecar: Boolean(b.hasVocabSidecar),
        autoEmbedEnabled,
        wasmEnabled: Boolean(wasm && (b.ivfEngine || b.sparseEngine)),
      };
    });
    const optInCollections = fed.corpora
      .filter((c) => c.defaultInFederation === false && !loadedIds.has(c.id))
      .map((c) => ({
        id: c.id,
        loaded: false,
        defaultInFederation: false,
        weight: c.weight,
        numDocs: c.numDocs ?? null,
      }));
    const fedReleaseId =
      fed.releaseId ?? collections.find((c) => c.release_id !== null)?.release_id ?? null;
    const capabilities = buildCapabilitiesForBundles(
      items.map((it) => it.lease.bundle),
      wasm,
      env,
    );
    const base = {
      status: "ok",
      mode: "federated",
      manifestId: fed.manifestId,
      release_id: fedReleaseId,
      collections,
      optInCollections,
      vocabSorted: collections.length > 0 && collections.every((c) => c.vocabSorted),
      uxQueryEnabled: collections.some((c) => c.uxQueryEnabled),
      prefixAvailable: collections.some((c) => c.prefixAvailable),
      suggestAvailable: collections.some((c) => c.suggestAvailable),
      hasExactKeys: collections.some((c) => c.hasExactKeys),
      hasRoaringFilters: collections.some((c) => c.hasRoaringFilters),
      hasGroupIds: collections.some((c) => c.hasGroupIds),
      hasDateU16: collections.some((c) => c.hasDateU16),
      hasDatePlane: collections.some((c) => c.hasDatePlane),
      hasPageOffsets: collections.some((c) => c.hasPageOffsets),
      hasExternalIds: collections.some((c) => c.hasExternalIds),
      hasVocabSidecar: collections.some((c) => c.hasVocabSidecar),
      autoEmbedEnabled,
      wasmEnabled: Boolean(wasm),
      ddkExactResolve: capabilities.ddkExactResolve,
      ddkGraph: capabilities.ddkGraph,
      ...(capabilities.hasMacroAtlas ? { hasMacroAtlas: true } : {}),
      ...(capabilities.enclavePrivateBlocked ? { enclavePrivateBlocked: true } : {}),
      capabilities,
      subrequests: transport.stats.subrequests,
    };
    if (!includeRuntimeFields) return base;
    return {
      ...base,
      runtime: "cloudflare-worker-r2-range",
      subrequestBudget: transport.maxSubrequests,
      pageCacheEnabled: transport.enablePageCache,
      ...transport.stats,
    };
  }

  function resolveQueryCache(env) {
    if (!envBool(env.ENABLE_QUERY_CACHE, false)) return null;
    return queryCacheOverride ?? globalThis.caches?.default ?? null;
  }

  async function tryQueryCacheLookup(cache, cacheUrl, transport) {
    if (!cache || !cacheUrl) return { hit: null, status: "disabled" };
    if (!transport.tryConsumeSubrequest("query-cache match", "cacheMatch")) {
      return { hit: null, status: "bypass" };
    }
    try {
      const resp = await cache.match(new Request(cacheUrl));
      if (!resp) return { hit: null, status: "miss" };
      if (resp.status !== 200) {
        if (resp.body && typeof resp.body.cancel === "function") {
          await resp.body.cancel().catch(() => {});
        }
        return { hit: null, status: "miss" };
      }
      const parsed = await resp.json();
      if (!isPlainObject(parsed) || !Array.isArray(parsed.hits) || !isPlainObject(parsed.meta)) {
        return { hit: null, status: "miss" };
      }
      return { hit: parsed, status: "hit" };
    } catch (err) {
      logJson("warn", "query_cache.match_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { hit: null, status: "miss" };
    }
  }

  async function tryQueryCacheStore(cache, cacheUrl, payload, transport, ctx) {
    if (!cache || !cacheUrl || payload?.meta?.degraded) return;
    if (!transport.tryConsumeSubrequest("query-cache put", "cachePut")) return;
    const cacheableMeta = { ...payload.meta };
    delete cacheableMeta.cacheStatus;
    const resp = new Response(JSON.stringify({ hits: payload.hits, meta: cacheableMeta }), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${QUERY_CACHE_TTL_SEC}`,
      },
    });
    const putPromise = Promise.resolve()
      .then(() => cache.put(new Request(cacheUrl), resp))
      .catch((err) => {
        logJson("warn", "query_cache.put_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  function applyPagination(
    poolItems,
    req,
    packIds,
    tQuery,
    decodedCursor,
    makeCursorKey,
    { poolW = FIXED_POOL_SIZE, poolMode = "fixed100", baseTopK = null } = {},
  ) {
    const keyed = poolItems.map((item) => ({ item, key: makeCursorKey(item) }));
    keyed.sort((a, b) => compareCursorKeys(a.key, b.key));
    let sliced;
    let hasMore;
    if (decodedCursor) {
      const after = keyed.filter((entry) => compareCursorKeys(entry.key, decodedCursor.after) > 0);
      sliced = after.slice(0, req.topK);
      hasMore = after.length > sliced.length;
    } else {
      sliced = keyed.slice(req.offset, req.offset + req.topK);
      hasMore = req.offset + sliced.length < keyed.length;
    }
    const poolExhausted = !hasMore;
    const nextCursor =
      hasMore && sliced.length > 0
        ? encodeCursor({
            packIds,
            tQuery,
            poolW,
            poolMode,
            baseTopK,
            after: sliced[sliced.length - 1].key,
          })
        : null;
    return {
      page: sliced.map((entry) => entry.item),
      pageMeta: {
        poolW,
        poolMode,
        poolSize: keyed.length,
        hasMore,
        poolExhausted,
        nextCursor,
        ...(decodedCursor ? {} : { offset: req.offset }),
      },
    };
  }

  async function resolveAcronymMapForRequest(env) {
    const rawEnv = env?.ACRONYM_MAP_JSON;
    if (typeof rawEnv === "string" && rawEnv.trim() !== "") {
      let mapObj;
      try {
        mapObj = parseAcronymMap(rawEnv);
      } catch (err) {
        logJson("error", "acronym_map.invalid", {
          error: err instanceof Error ? err.message : String(err),
        });
        throw new HttpError(500, "Invalid acronym map configuration");
      }
      const digest = await sha256HexText(mapObj.canonicalJson);
      return { map: mapObj, digest: digest.slice(0, 16) };
    }
    if (defaultAcronymMap) {
      const digest = await sha256HexText(defaultAcronymMap.canonicalJson);
      return { map: defaultAcronymMap, digest: digest.slice(0, 16) };
    }
    return { map: null, digest: null };
  }

  function resolveVectorCache(env) {
    if (!envBool(env.ENABLE_QUERY_VECTOR_CACHE, true)) return null;
    return vectorCacheOverride ?? globalThis.caches?.default ?? null;
  }

  async function executeSingleSearch(body, lease, env, transport, ctx) {
    const { bundle } = lease;
    try {
      const enableAutoEmbed = envBool(env.ENABLE_WORKERS_AI_EMBED, false);
      const { map: acronymMap, digest: acronymDigest } = await resolveAcronymMapForRequest(env);
      const req = validateSearchInput(body, bundle, { enableAutoEmbed, acronymMap, wasm });
      if (req.identifier !== null) {
        const policy = buildPolicyForBundle(bundle, env);
        let roaringRes = { emptyMatch: false, allowBits: null, denyBits: null, rangeGets: 0 };
        let fsekRes = { pins: [], rangeGets: 0 };
        if (hasMinCompactCodePoints(req.identifier)) {
          await ensureExactLoaded(bundle, transport, wasm);
          if (req.exactFilter?.active) {
            await ensureRoaringLoaded(bundle, transport, wasm);
            roaringRes = await runRoaringFilter(bundle, req.exactFilter, transport);
          }
          if (!roaringRes.emptyMatch && !roaringRes.degraded) {
            fsekRes = await runFsekExactLookup(
              bundle,
              req.identifier,
              req.identifierScope,
              transport,
              policy,
              wasm,
              maxExactShardMetaEntries,
            );
          }
        } else if (req.exactFilter?.active) {
          // Run plan-only Roaring validation so FSROAR01 High-tier fields still fail closed 501
          // without fetching exact-key objects or Roaring bitmap slices.
          await validateRoaringFilterPlanOnly(bundle, req.exactFilter, transport, wasm);
        }
        const maskBits = mergeDenyMasks(
          bundle.tombstoneCount > 0 ? bundle.tombstones : null,
          roaringRes.denyBits,
          bundle.numDocs,
        );
        let exactExtraDeny = null;
        if (req.dateRange) {
          if (!bundle.datePlaneAsset) {
            throw new HttpError(501, "dateRange filtering requires an FSDT0001 dates plane");
          }
          const dtIdx = await ensureDatePlaneLoaded(bundle, transport);
          let dtRes;
          try {
            dtRes = await buildDateRangeBitset(dtIdx, req.dateRange, transport);
          } catch (err) {
            if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
            if (err instanceof PlaneBudgetError) {
              throw new HttpError(503, err.message, null, { degradedReason: "subrequest_budget_exhausted" });
            }
            throw err;
          }
          exactExtraDeny = mergeDenyMasks(
            exactExtraDeny,
            invertAllowToDenyBits(dtRes.allowBitset, bundle.numDocs),
            bundle.numDocs,
          );
        }
        if (req.externalIdsFilter) {
          if (!bundle.externalIdsAsset) {
            throw new HttpError(501, "externalIds filtering requires an FSEID001 externalIds plane");
          }
          const eIdx = await ensureExternalIdsLoaded(bundle, transport);
          const scanRes = await findDocIdsByExternalIds(eIdx, req.externalIdsFilter, transport);
          if (!scanRes.complete) {
            throw new HttpError(503, "externalIds scan exceeded bounded Range/subrequest budget", null, {
              degradedReason: "subrequest_budget_exhausted",
            });
          }
          const allowBits = new Uint8Array(Math.ceil(bundle.numDocs / 8));
          for (const did of scanRes.docIds) allowBits[did >>> 3] |= 1 << (did & 7);
          exactExtraDeny = mergeDenyMasks(
            exactExtraDeny,
            invertAllowToDenyBits(allowBits, bundle.numDocs),
            bundle.numDocs,
          );
        }
        const effExactMaskBits = mergeDenyMasks(maskBits, exactExtraDeny, bundle.numDocs);
        const livePins = fsekRes.pins.filter(
          (pin) => !effExactMaskBits || !isDocTombstoned(effExactMaskBits, pin.docIdx),
        );
        const slicedPins = livePins.slice(req.offset, req.offset + req.topK);
        const texts =
          req.hydrateText && slicedPins.length > 0 && transport.remainingSubrequests() >= 1
            ? await hydrateDocTexts(
                bundle,
                transport,
                slicedPins.map((p) => p.docIdx),
                { ...policy, maxRequests: transport.remainingSubrequests() },
              )
            : slicedPins.map(() => null);
        const exactHydrationDegraded =
          req.hydrateText &&
          Boolean(bundle.textMeta) &&
          slicedPins.length > 0 &&
          texts.some((t) => t === null);
        const exactHitIds = slicedPins.map((p) => p.docIdx);
        let exactExtIds = null;
        if (bundle.externalIdsAsset && exactHitIds.length > 0 && transport.remainingSubrequests() >= 2) {
          const eIdx = await ensureExternalIdsLoaded(bundle, transport);
          exactExtIds = await resolveExternalIds(eIdx, exactHitIds, transport);
        }
        let exactPageOffs = null;
        if (bundle.pageOffsetsAsset && exactHitIds.length > 0 && transport.remainingSubrequests() >= 2) {
          const pgIdx = await ensurePageOffsetsLoaded(bundle, transport);
          exactPageOffs = await resolvePageOffsets(pgIdx, exactHitIds, transport);
        }
        const exactQueryParts = req.includeSnippets ? { phrases: [], terms: [req.identifier] } : null;
        const hits = slicedPins.map((pin, i) => {
          const base = {
            id: pin.docIdx,
            score: 1.0,
            exactKey: pin.key,
            matchKind: pin.matchKind,
            kind: pin.kind,
            ambiguous: Boolean(pin.ambiguous),
          };
          let hitObj = buildHydratedHit(base, texts[i], bundle, req, exactQueryParts);
          if (exactExtIds && exactExtIds[i] !== undefined && hitObj.externalId === undefined) {
            hitObj = { ...hitObj, externalId: exactExtIds[i] };
          }
          if (exactPageOffs && exactPageOffs[i]) {
            hitObj = enrichHitWithPageInfo(
              hitObj,
              req.hydrateText && texts[i] !== null ? (hitObj.text ?? texts[i]) : null,
              exactPageOffs[i],
            );
          }
          return hitObj;
        });
        return {
          response: {
            hits,
            meta: {
              mode: "exact_identifier",
              exactLookup: true,
              identifier: req.identifier,
              exactFormat: bundleCanExactV2(bundle, wasm) ? "FSEK0002" : "FSEK0001",
              release_id: resolveReleaseId(bundle),
              fsekRangeGets: fsekRes.rangeGets,
              ...(req.exactFilter?.active ? { roaringRangeGets: roaringRes.rangeGets } : {}),
              bundleId: bundle.manifest.bundleId,
              ...formatReleaseFields(bundle.releaseInfo),
              sparseLeg: bundle.sparseKind,
              filterSemantics: req.exactFilter?.active ? "exact_roaring" : "none",
              ...(roaringRes.degraded || fsekRes.degraded || exactHydrationDegraded
                ? { degraded: true, degradedReason: "subrequest_budget_exhausted" }
                : {}),
              tombstoneCount: bundle.tombstoneCount,
              poolSize: livePins.length,
              hasMore: req.offset + slicedPins.length < livePins.length,
              poolExhausted: req.offset + slicedPins.length >= livePins.length,
              nextCursor: null,
              offset: req.offset,
              ...transport.stats,
            },
          },
          telemetry: {
            mode: "exact_identifier",
            query: req.identifier,
            filterActive: Boolean(req.exactFilter?.active),
            packIds: getSinglePackIds(bundle),
            reason: livePins.length === 0 ? "no_matches" : "exact_identifier",
          },
        };
      }
      if (getSparseTokenizer(bundle) === "en_stem" && req.wantSparse && req.positiveQuery.length > 0) {
        // Validate en_stem WASM support and Unicode parity fail-closed before planning spans.
        tokenizeEnStemForBundle(bundle, wasm, req.positiveQuery);
      }
      const packIds = getSinglePackIds(bundle);
      const tQuery = await computeQueryFingerprint({
        mode: req.mode,
        query: req.query,
        queryVector: req.queryVector,
        filter: req.filter,
        ...(req.exactFilter?.active ? { exactFilter: req.exactFilter } : {}),
        ...(req.dateRange ? { dateRange: req.dateRange } : {}),
        ...(req.externalIdsFilter ? { externalIdsFilter: req.externalIdsFilter } : {}),
        reqNprobe: req.reqNprobe,
        maxNprobe: req.maxNprobe,
        sparseWeight: req.sparseWeight,
        sparseMaxTerms: req.sparseMaxTerms,
        sparseMaxDfFrac: req.sparseMaxDfFrac,
        minRawCosine: req.minRawCosine,
        poolMode: "fixed100",
        baseTopK: null,
        exclude: req.effectiveExcludes,
        recencyDecay: req.recencyDecay,
        acronymDigest,
        autoEmbed: req.needsAutoEmbed,
        prefix: req.prefix,
        prefixActive: Boolean(req.prefix && req.trailingPositiveWord),
        typoMode: req.typoMode,
        collapseGroups: req.collapseGroups,
        groupSupportLambda: req.groupSupportLambda,
        groupCollapseStage: req.groupCollapseStageOpt,
      });
      const decodedCursor = req.cursor ? decodeAndValidateCursor(req.cursor, packIds, tQuery) : null;

      const queryCache = resolveQueryCache(env);
      const queryCacheUrl = queryCache
        ? await computeQueryCacheUrl({
            v: 1,
            packIds,
            poolMode: "fixed100",
            baseTopK: null,
            mode: req.mode,
            query: req.query,
            queryVectorHex: req.queryVector ? float32ArrayToHex(req.queryVector) : null,
            filter: req.filter,
            ...(req.exactFilter?.active ? { exactFilter: req.exactFilter } : {}),
            ...(req.dateRange ? { dateRange: req.dateRange } : {}),
            ...(req.externalIdsFilter ? { externalIdsFilter: req.externalIdsFilter } : {}),
            topK: req.topK,
            offset: decodedCursor ? null : req.offset,
            cursor: req.cursor,
            nprobe: req.reqNprobe,
            maxNprobe: req.maxNprobe,
            sparseWeight: req.sparseWeight,
            sparseMaxTerms: req.sparseMaxTerms,
            sparseMaxDfFrac: req.sparseMaxDfFrac,
            hydrateText: req.hydrateText,
            highlight: req.includeSnippets,
            snippetChars: req.snippetChars,
            minRawCosine: req.minRawCosine,
            includeFacetCounts: req.includeFacetCounts,
            exclude: req.effectiveExcludes.length > 0 ? req.effectiveExcludes : null,
            recencyDecay: req.recencyDecay
              ? {
                  beta: req.recencyDecay.beta,
                  halfLifeDays: req.recencyDecay.halfLifeDays,
                  referenceDate: req.recencyDecay.referenceDate,
                }
              : null,
            acronymDigest,
            autoEmbed: req.needsAutoEmbed ? true : null,
            prefix: req.prefix,
            prefixActive: Boolean(req.prefix && req.trailingPositiveWord),
            typoMode: req.typoMode,
            collapseGroups: req.collapseGroups,
            groupSupportLambda: req.groupSupportLambda,
            ...(req.groupCollapseStageOpt ? { groupCollapseStage: req.groupCollapseStageOpt } : {}),
          })
        : null;
      const cacheLookup = await tryQueryCacheLookup(queryCache, queryCacheUrl, transport);
      if (cacheLookup.hit) {
        const hitPayload = {
          hits: cacheLookup.hit.hits,
          meta: {
            ...cacheLookup.hit.meta,
            cacheStatus: "hit",
            ...transport.stats,
          },
        };
        return {
          response: hitPayload,
          telemetry: {
            mode: req.mode,
            query: req.query,
            filterActive: Boolean(req.filter || req.exactFilter?.active),
            packIds,
            reason: hitPayload.meta.abstained
              ? "min_raw_cosine"
              : hitPayload.meta.prunedClusters === 0
                ? "filter_pruned"
                : hitPayload.meta.poolSize > 0
                  ? (decodedCursor ? "cursor_past_pool" : "offset_past_pool")
                  : "no_matches",
          },
        };
      }

      let effQueryVector = req.queryVector;
      let effWantDense = req.wantDense;
      let effWantSparse = req.wantSparse;
      let degraded = false;
      let degradedReason = null;
      let autoEmbedMeta = null;

      if (req.needsAutoEmbed) {
        const expectedDim = Number(bundle.ivfMeta?.inputDim ?? bundle.ivfMeta?.dim ?? 0);
        const spaceMeta = resolveCollectionSpaceMeta({ id: "default" }, bundle);
        const plan = resolveWorkersAiEmbedPlan(spaceMeta.vectorSpace, expectedDim);
        let embedRes;
        if (!plan.ok) {
          embedRes = { ok: false, reason: plan.reason, cacheStatus: "disabled" };
        } else {
          embedRes = await embedQueryWithWorkersAi(
            plan,
            req.positiveQuery,
            env,
            transport,
            ctx,
            resolveVectorCache(env),
          );
        }
        if (embedRes.ok) {
          effQueryVector = embedRes.vector;
          autoEmbedMeta = {
            enabled: true,
            ok: true,
            model: embedRes.model,
            vectorCacheStatus: embedRes.cacheStatus,
          };
        } else {
          const canDegrade =
            req.mode === "hybrid" &&
            !req.filter &&
            req.minRawCosine === null &&
            Boolean(bundle.sparseEngine);
          if (!canDegrade) {
            throw new HttpError(503, embedRes.reason, null, { degradedReason: embedRes.reason });
          }
          effWantDense = false;
          effWantSparse = true;
          degraded = true;
          degradedReason = embedRes.reason;
          autoEmbedMeta = {
            enabled: true,
            ok: false,
            reason: embedRes.reason,
            vectorCacheStatus: embedRes.cacheStatus,
          };
        }
      }

      const policy = buildPolicyForBundle(bundle, env);
      const poolW = Math.min(bundle.numDocs || FIXED_POOL_SIZE, FIXED_POOL_SIZE);
      const useGroupCollapse = Boolean(req.collapseGroups && bundle.groupIds);
      const candK = useGroupCollapse
        ? Math.min(bundle.numDocs || GROUP_OVERSAMPLE_CAP, Math.min(GROUP_OVERSAMPLE_CAP, poolW * 4))
        : poolW;
      if (req.exactFilter?.active) {
        await ensureRoaringLoaded(bundle, transport, wasm);
      }
      if (req.recencyDecay && req.recencyDecay.beta > 0) {
        await ensureDateU16Loaded(bundle, transport);
      }
      let extraDenyBits = null;
      let dateFilterMeta = null;
      if (req.dateRange) {
        if (!bundle.datePlaneAsset) {
          throw new HttpError(501, "dateRange filtering requires an FSDT0001 dates plane");
        }
        const dtIdx = await ensureDatePlaneLoaded(bundle, transport);
        let dtRes;
        try {
          dtRes = await buildDateRangeBitset(dtIdx, req.dateRange, transport);
        } catch (err) {
          if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
          if (err instanceof PlaneBudgetError) {
            throw new HttpError(503, err.message, null, { degradedReason: "subrequest_budget_exhausted" });
          }
          throw err;
        }
        dateFilterMeta = {
          field: dtRes.field,
          matchCount: dtRes.matchCount,
          missingCount: dtRes.missingCount,
        };
        extraDenyBits = mergeDenyMasks(
          extraDenyBits,
          invertAllowToDenyBits(dtRes.allowBitset, bundle.numDocs),
          bundle.numDocs,
        );
      }
      let extIdFilterMeta = null;
      if (req.externalIdsFilter) {
        if (!bundle.externalIdsAsset) {
          throw new HttpError(501, "externalIds filtering requires an FSEID001 externalIds plane");
        }
        const eIdx = await ensureExternalIdsLoaded(bundle, transport);
        const scanRes = await findDocIdsByExternalIds(eIdx, req.externalIdsFilter, transport);
        if (!scanRes.complete) {
          throw new HttpError(
            503,
            "externalIds scan exceeded bounded Range/subrequest budget",
            null,
            { degradedReason: "subrequest_budget_exhausted" },
          );
        }
        const allowBits = new Uint8Array(Math.ceil(bundle.numDocs / 8));
        for (const did of scanRes.docIds) allowBits[did >>> 3] |= 1 << (did & 7);
        extIdFilterMeta = { matchedCount: scanRes.docIds.length, scannedDocs: scanRes.scannedDocs };
        extraDenyBits = mergeDenyMasks(
          extraDenyBits,
          invertAllowToDenyBits(allowBits, bundle.numDocs),
          bundle.numDocs,
        );
      }
      const textReserve = req.hydrateText
        ? Math.min(req.topK, Math.max(2, Math.floor(transport.remainingSubrequests() / 3)))
        : 0;
      const rtt1Budget = Math.max(1, transport.remainingSubrequests() - textReserve);

      let leg = await runCollectionLegs(
        bundle,
        {
          ...req,
          queryVector: effQueryVector,
          wantDense: effWantDense,
          wantSparse: effWantSparse,
          excludeTerms: req.effectiveExcludes,
          excludeClauses: req.excludeClauses,
          extraDenyBits,
          candK,
          probeTopK: Math.min(req.topK, AUTO_NPROBE_MAX_K),
        },
        transport,
        policy,
        rtt1Budget,
      );
      if (leg.degraded) {
        degraded = true;
        if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
      }

          // Bounded Tier-3 didYouMean (0 R2 GETs for FSBM2; on-demand FC4K Range read for FSHI0001+vocabSidecar).
      let didYouMean = null;
      let rewrittenQuery = null;
      let highlightPositiveQuery = req.positiveQuery;
      let highlightExtraTerms = req.extraLexicalTerms;
      let highlightPrefixTerms = leg.prefixTerms ?? [];
      if (
        req.typoMode !== "off" &&
        effWantSparse &&
        !leg.exclAllDocs &&
        req.positiveQuery.length > 0 &&
        leg.sparseRes.ids.length === 0
      ) {
        if (bundle.hasVocabSidecar && transport.remainingSubrequests() >= 4) {
          const vIdx = await ensureVocabSidecarLoaded(bundle, transport);
          if (vIdx) {
            didYouMean = await didYouMeanFromVocabSidecar(vIdx, req.query, transport);
          }
        } else {
          didYouMean = runDidYouMeanForBundle(bundle, req.query);
        }
        if (
          req.typoMode === "rewrite" &&
          didYouMean &&
          didYouMean.suggestedQuery !== req.query
        ) {
          const { positiveQuery: rwPosQuery } = parseInlineExcludeQuery(didYouMean.suggestedQuery);
          const rwExtraTerms =
            acronymMap && rwPosQuery.length > 0
              ? expandAcronymTokensFromList(extractUnquotedTokens(rwPosQuery), acronymMap, req.sparseMaxTerms)
              : [];
          let rwQueryVector = effQueryVector;
          let rwReembedded = false;
          if (
            req.needsAutoEmbed &&
            effWantDense &&
            rwPosQuery.length > 0 &&
            transport.remainingSubrequests() >= MIN_SUBREQUESTS_FOR_REWRITE_AUTO_EMBED
          ) {
            const expectedDim = Number(bundle.ivfMeta?.inputDim ?? bundle.ivfMeta?.dim ?? 0);
            const spaceMeta = resolveCollectionSpaceMeta({ id: "default" }, bundle);
            const rwPlan = resolveWorkersAiEmbedPlan(spaceMeta.vectorSpace, expectedDim);
            if (rwPlan.ok) {
              const rwEmbed = await embedQueryWithWorkersAi(
                rwPlan,
                rwPosQuery,
                env,
                transport,
                ctx,
                resolveVectorCache(env),
              );
              if (rwEmbed.ok) {
                rwQueryVector = rwEmbed.vector;
                rwReembedded = true;
              }
            }
          }
          const rwTextReserve = req.hydrateText
            ? Math.min(req.topK, Math.max(2, Math.floor(transport.remainingSubrequests() / 3)))
            : 0;
          const rwBudget = transport.remainingSubrequests() - rwTextReserve;
          const rwWantDense = rwReembedded && rwBudget >= 2;
          if (rwBudget >= 1) {
            let rwLeg = null;
            try {
              rwLeg = await runCollectionLegs(
                bundle,
                {
                  ...req,
                  query: didYouMean.suggestedQuery,
                  positiveQuery: rwPosQuery,
                  extraLexicalTerms: rwExtraTerms,
                  prefix: false,
                  queryVector: rwQueryVector,
                  wantDense: rwWantDense,
                  wantSparse: true,
                  excludeTerms: req.effectiveExcludes,
                  excludeClauses: req.excludeClauses,
                  extraDenyBits,
                  candK,
                  probeTopK: Math.min(req.topK, AUTO_NPROBE_MAX_K),
                  precomputedRoaringRes: leg.roaringRes,
                },
                transport,
                policy,
                rwBudget,
              );
            } catch (err) {
              if (err instanceof HttpError && err.status === 400) throw err;
              degraded = true;
              degradedReason = "subrequest_budget_exhausted";
            }
            if (rwLeg) {
              const replaceDense = rwWantDense && (rwLeg.nprobeUsed > 0 || rwLeg.prunedClusters === 0);
              leg = {
                ...rwLeg,
                denseRes: replaceDense ? rwLeg.denseRes : leg.denseRes,
                nprobeUsed: replaceDense ? rwLeg.nprobeUsed : leg.nprobeUsed,
                prunedClusters: replaceDense ? rwLeg.prunedClusters : leg.prunedClusters,
                prefixExpanded: leg.prefixExpanded,
                prefixBytes: leg.prefixBytes,
                prefixRangeGets: leg.prefixRangeGets,
                prefixTerms: [],
              };
              if (rwLeg.degraded) {
                degraded = true;
                if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
              }
              rewrittenQuery = didYouMean.suggestedQuery;
              highlightPositiveQuery = rwPosQuery;
              highlightExtraTerms = rwExtraTerms;
              highlightPrefixTerms = [];
            }
          } else {
            degraded = true;
            if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
          }
        }
      }

      // Query-level OOD abstention strictly on unmodified raw dense cosine; never truncate dense legs before TMM+CC.
      let maxRawCosine = null;
      let abstained = false;
      if (req.minRawCosine !== null && effWantDense) {
        let best = -Infinity;
        for (let i = 0; i < leg.denseRes.scores.length; i++) {
          if (leg.denseRes.scores[i] > best) best = leg.denseRes.scores[i];
        }
        maxRawCosine = Number.isFinite(best) ? best : null;
        if (maxRawCosine === null || maxRawCosine < req.minRawCosine) {
          abstained = true;
        }
      }

      const effCollapseStage = resolveGroupCollapseStage({
        collapseGroups: useGroupCollapse,
        groupCollapseStageOpt: req.groupCollapseStageOpt,
        recencyDecay: req.recencyDecay,
        candidates: useGroupCollapse
          ? [
              {
                idArrays: [leg.denseRes.ids, leg.sparseRes.ids],
                groupIds: bundle.groupIds,
                dateU16: bundle.dateU16,
              },
            ]
          : [],
      });

      let poolRanked;
      let recencyRes;
      if (abstained) {
        poolRanked = [];
        recencyRes = applyRecencyDecayToPool(poolRanked, req.recencyDecay, () => bundle);
      } else if (useGroupCollapse && effCollapseStage === "edition_collapse") {
        // Post-recency thm_ux1 order: apply recency to every uncollapsed member, truncate to topW, then collapse.
        const uncollapsedTopK = Math.max(
          poolW,
          leg.denseRes.ids.length + leg.sparseRes.ids.length,
        );
        const uncollapsed = collapseAndFuseCollection(leg.denseRes, leg.sparseRes, {
          mode: req.mode,
          wantDense: effWantDense,
          wantSparse: effWantSparse,
          sparseWeight: req.sparseWeight,
          groupIds: bundle.groupIds,
          collapseGroups: false,
          groupSupportLambda: req.groupSupportLambda,
          topK: uncollapsedTopK,
          wasm,
        });
        recencyRes = applyRecencyDecayToPool(uncollapsed, req.recencyDecay, () => bundle);
        const sortedPostRecency = [...recencyRes.pool].sort((a, b) => b.score - a.score || a.id - b.id);
        const topWPool = sortedPostRecency.slice(0, FIXED_POOL_SIZE);
        poolRanked = collapseEditionPool(topWPool, bundle.groupIds, req.groupSupportLambda, FIXED_POOL_SIZE);
      } else {
        poolRanked = collapseAndFuseCollection(leg.denseRes, leg.sparseRes, {
          mode: req.mode,
          wantDense: effWantDense,
          wantSparse: effWantSparse,
          sparseWeight: req.sparseWeight,
          groupIds: bundle.groupIds,
          collapseGroups: req.collapseGroups,
          groupSupportLambda: req.groupSupportLambda,
          topK: poolW,
          wasm,
        });
        // Pre-recency window_rollup path preserves cross-window join and groupSupportLambda parity.
        recencyRes = applyRecencyDecayToPool(poolRanked, req.recencyDecay, () => bundle);
        poolRanked = recencyRes.pool;
      }

      const { page: ranked, pageMeta } = applyPagination(
        poolRanked,
        req,
        packIds,
        tQuery,
        decodedCursor,
        (h) => [0, normZero(h.score), 0, "", h.id],
        { poolW: FIXED_POOL_SIZE, poolMode: "fixed100", baseTopK: null },
      );

      let texts = ranked.map(() => null);
      if (req.hydrateText && ranked.length > 0) {
        const minHydBudget = bundle.textMeta?.offsetEncoding === "paged_u64" ? 2 : 1;
        if (transport.remainingSubrequests() >= minHydBudget) {
          texts = await hydrateDocTexts(
            bundle,
            transport,
            ranked.map((h) => h.id),
            { ...policy, maxRequests: transport.remainingSubrequests() },
          );
          if (bundle.textMeta && texts.some((t) => t === null)) {
            degraded = true;
            if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
          }
        } else {
          degraded = true;
          if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
        }
      }

      const queryParts = req.includeSnippets
        ? (() => {
            const baseParts = splitQueryTermsAndPhrases(highlightPositiveQuery);
            const extraAll = [...highlightExtraTerms, ...highlightPrefixTerms];
            if (extraAll.length === 0) return baseParts;
            return {
              phrases: baseParts.phrases,
              terms: [...baseParts.terms, ...extraAll],
            };
          })()
        : null;
      const facetCounts = req.includeFacetCounts ? computeFacetCountsForBundle(bundle) : null;

      const meta = {
        mode: req.mode,
        bundleId: bundle.manifest.bundleId,
        release_id: resolveReleaseId(bundle),
        ...formatReleaseFields(bundle.releaseInfo),
        sparseLeg: bundle.sparseKind,
        nprobeUsed: leg.nprobeUsed,
        prunedClusters: leg.prunedClusters,
        filterSemantics: leg.filterSemantics,
        ...(req.exactFilter?.active ? { roaringRangeGets: leg.roaringRangeGets ?? 0 } : {}),
        tombstoneCount: bundle.tombstoneCount,
        recencyApplied: recencyRes.recencyApplied,
        recencySource: recencyRes.recencySource,
        ...(useGroupCollapse
          ? {
              collapseGroups: true,
              groupSupportLambda: req.groupSupportLambda,
              groupCollapseStage: effCollapseStage,
            }
          : {}),
        ...(bundle.dateU16SkippedReason ? { dateU16SkippedReason: bundle.dateU16SkippedReason } : {}),
        ...(req.prefix
          ? {
              prefixAvailable: leg.prefixAvailable,
              prefixExpanded: leg.prefixExpanded,
              vocabSorted: leg.vocabSorted,
              ...(leg.prefixExpanded > 0
                ? { prefixRangeGets: leg.prefixRangeGets, prefixBytes: leg.prefixBytes }
                : {}),
            }
          : {}),
        ...(req.typoMode !== "off" ? { didYouMean } : {}),
        ...(rewrittenQuery ? { rewrittenQuery } : {}),
        ...(req.effectiveExcludes.length > 0
          ? { excludedTerms: req.effectiveExcludes, excludedDocCount: leg.excludedDocCount }
          : {}),
        ...(highlightExtraTerms.length > 0 ? { expandedTerms: highlightExtraTerms } : {}),
        ...(autoEmbedMeta ? { autoEmbed: autoEmbedMeta } : {}),
        ...pageMeta,
        ...(req.minRawCosine !== null ? { abstained, minRawCosine: req.minRawCosine, maxRawCosine } : {}),
        ...(abstained ? { abstentionReason: "below_min_raw_cosine" } : {}),
        ...(facetCounts ? { facetCounts } : {}),
        ...(degraded ? { degraded: true, ...(degradedReason ? { degradedReason } : {}) } : {}),
        ...(queryCache ? { cacheStatus: cacheLookup.status } : {}),
        ...transport.stats,
      };
      const hitDocIds = ranked.map((h) => h.id);
      let resolvedExternalIds = null;
      if (bundle.externalIdsAsset && hitDocIds.length > 0 && transport.remainingSubrequests() >= 2) {
        const eIdx = await ensureExternalIdsLoaded(bundle, transport);
        resolvedExternalIds = await resolveExternalIds(eIdx, hitDocIds, transport);
      }
      let resolvedPageOffsets = null;
      if (bundle.pageOffsetsAsset && hitDocIds.length > 0 && transport.remainingSubrequests() >= 2) {
        const pgIdx = await ensurePageOffsetsLoaded(bundle, transport);
        resolvedPageOffsets = await resolvePageOffsets(pgIdx, hitDocIds, transport);
      }

      const resultPayload = {
        hits: ranked.map((h, i) => {
          const base = {
            id: h.id,
            score: h.score,
            ...(h.groupId !== undefined ? { groupId: h.groupId } : {}),
            ...(h.matchedWindows !== undefined ? { matchedWindows: h.matchedWindows } : {}),
          };
          let hitObj = buildHydratedHit(base, texts[i], bundle, req, queryParts);
          if (resolvedExternalIds && resolvedExternalIds[i] !== undefined && hitObj.externalId === undefined) {
            hitObj = { ...hitObj, externalId: resolvedExternalIds[i] };
          }
          if (resolvedPageOffsets && resolvedPageOffsets[i]) {
            hitObj = enrichHitWithPageInfo(
              hitObj,
              req.hydrateText && texts[i] !== null ? (hitObj.text ?? texts[i]) : null,
              resolvedPageOffsets[i],
            );
          }
          return hitObj;
        }),
        meta: {
          ...meta,
          ...(dateFilterMeta ? { dateFilter: dateFilterMeta } : {}),
          ...(extIdFilterMeta ? { externalIdFilter: extIdFilterMeta } : {}),
        },
      };
      if (queryCache && !degraded) {
        await tryQueryCacheStore(queryCache, queryCacheUrl, resultPayload, transport, ctx);
        Object.assign(resultPayload.meta, transport.stats);
      }
      return {
        response: resultPayload,
        telemetry: {
          mode: req.mode,
          query: req.query,
          filterActive: Boolean(req.filter || req.exactFilter?.active),
          packIds,
          reason: abstained
            ? "min_raw_cosine"
            : leg.prunedClusters === 0
              ? "filter_pruned"
              : poolRanked.length > 0
                ? (decodedCursor ? "cursor_past_pool" : "offset_past_pool")
                : !req.query && !effQueryVector
                  ? "empty_query"
                  : "no_matches",
        },
      };
    } finally {
      lease.release();
    }
  }

  async function executeFederatedSearch(body, fed, env, transport, ctx) {
    if (!isPlainObject(body)) {
      throw new HttpError(400, "Search parameters must be a JSON object");
    }
    const selectedEntries = validateFederationCollectionsParam(body.collections, fed);
    const fedHandle = await acquireFederationBundles(selectedEntries, env, transport);
    try {
      const bundlesById = new Map(fedHandle.items.map((it) => [it.entry.id, it.lease.bundle]));
      const spaceById = new Map(fedHandle.items.map((it) => [it.entry.id, it.spaceMeta]));
      const enableAutoEmbed = envBool(env.ENABLE_WORKERS_AI_EMBED, false);
      const { map: acronymMap, digest: acronymDigest } = await resolveAcronymMapForRequest(env);
      const req = validateFederationSearchInput(body, selectedEntries, bundlesById, {
        enableAutoEmbed,
        acronymMap,
        wasm,
      });
      if (req.identifier !== null) {
        const exactEntries = selectedEntries.filter((e) => req.exactCapableCols.includes(e.id));
        const roarSet = new Set(req.exactFilterCapableCols);
        const activeExactEntries = req.exactFilter?.active
          ? exactEntries.filter((e) => roarSet.has(e.id))
          : exactEntries;
        if (req.exactFilter?.active && activeExactEntries.length === 0) {
          const emptyReleaseId =
            fed.releaseId ??
            fedHandle.items.map((it) => resolveReleaseId(it.lease.bundle, fed)).find((v) => v !== null) ??
            null;
          return {
            response: {
              hits: [],
              meta: {
                mode: "exact_identifier",
                exactLookup: true,
                federated: true,
                manifestId: fed.manifestId,
                release_id: emptyReleaseId,
                collections: selectedEntries.map((e) => e.id),
                identifier: req.identifier,
                fsekRangeGets: 0,
                fsekRangeGetsByCollection: {},
                exactSkippedCollections: req.exactSkippedCols,
                exactFilterSkippedCollections: req.exactFilterSkippedCols,
                roaringRangeGets: 0,
                filterSemantics: "exact_roaring",
                poolSize: 0,
                hasMore: false,
                poolExhausted: true,
                nextCursor: null,
                offset: req.offset,
                ...transport.stats,
              },
            },
            telemetry: {
              mode: "exact_identifier",
              query: req.identifier,
              filterActive: true,
              packIds: getFederationPackIds(fedHandle.items),
              reason: "no_matches",
            },
          };
        }
        const fsekGetsByCol = Object.create(null);
        let fsekRangeGetsTotal = 0;
        let roaringRangeGetsTotal = 0;
        let identDegraded = false;
        const allPins = [];
        if (hasMinCompactCodePoints(req.identifier)) {
          await Promise.all(
            activeExactEntries.map(async (entry) => {
              const b = bundlesById.get(entry.id);
              await ensureExactLoaded(b, transport, wasm);
              if (req.exactFilter?.active) await ensureRoaringLoaded(b, transport, wasm);
            }),
          );
          const remIdentTotal = transport.remainingSubrequests();
          const identHydReserve =
            req.hydrateText && activeExactEntries.length > 0
              ? Math.min(activeExactEntries.length, Math.max(0, Math.floor(remIdentTotal / 3)))
              : 0;
          const identLookupBudget = Math.max(0, remIdentTotal - identHydReserve);
          const identBaseBudget = activeExactEntries.length > 0 ? Math.floor(identLookupBudget / activeExactEntries.length) : 0;
          const identExtraBudget = activeExactEntries.length > 0 ? identLookupBudget % activeExactEntries.length : 0;
          await Promise.all(
            activeExactEntries.map(async (entry, eIdx) => {
              const b = bundlesById.get(entry.id);
              const policy = buildPolicyForBundle(b, env);
              const colIdentBudget = identBaseBudget + (eIdx < identExtraBudget ? 1 : 0);
              let colRem = colIdentBudget;
              let roaringRes = { emptyMatch: false, allowBits: null, denyBits: null, rangeGets: 0 };
              if (req.exactFilter?.active) {
                const roarCap = colRem > 1 ? Math.min(MAX_ROARING_RANGE_REQUESTS, Math.floor(colRem / 2)) : colRem;
                roaringRes = await runRoaringFilter(b, req.exactFilter, transport, roarCap);
                roaringRangeGetsTotal += roaringRes.rangeGets;
                colRem = Math.max(0, colRem - roaringRes.rangeGets);
                if (roaringRes.degraded) identDegraded = true;
              }
              const fsekRes = roaringRes.emptyMatch
                ? { pins: [], rangeGets: 0 }
                : roaringRes.degraded
                  ? { pins: [], rangeGets: 0, degraded: true }
                  : await runFsekExactLookup(
                      b,
                      req.identifier,
                      req.identifierScope,
                      transport,
                      {
                        ...policy,
                        maxRequests: colRem,
                      },
                      wasm,
                      maxExactShardMetaEntries,
                    );
              if (fsekRes.degraded) identDegraded = true;
              fsekGetsByCol[entry.id] = fsekRes.rangeGets;
              fsekRangeGetsTotal += fsekRes.rangeGets;
              const maskBits = mergeDenyMasks(
                b.tombstoneCount > 0 ? b.tombstones : null,
                roaringRes.denyBits,
                b.numDocs,
              );
              for (const pin of fsekRes.pins) {
                if (maskBits && isDocTombstoned(maskBits, pin.docIdx)) continue;
                allPins.push({
                  collection: entry.id,
                  id: pin.docIdx,
                  score: 1.0,
                  exactKey: pin.key,
                  matchKind: pin.matchKind,
                  kind: pin.kind,
                  ambiguous: Boolean(pin.ambiguous),
                });
              }
            }),
          );
        } else {
          if (req.exactFilter?.active) {
            await Promise.all(
              activeExactEntries.map((entry) =>
                validateRoaringFilterPlanOnly(bundlesById.get(entry.id), req.exactFilter, transport, wasm),
              ),
            );
          }
          for (const entry of activeExactEntries) {
            fsekGetsByCol[entry.id] = 0;
          }
        }
        allPins.sort((a, b) => (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.id - b.id));
        const slicedPins = allPins.slice(req.offset, req.offset + req.topK);
        const textsByIdx = new Array(slicedPins.length).fill(null);
        if (req.hydrateText && slicedPins.length > 0) {
          const groups = new Map();
          for (let i = 0; i < slicedPins.length; i++) {
            const cid = slicedPins[i].collection;
            if (!groups.has(cid)) groups.set(cid, []);
            groups.get(cid).push({ outIdx: i, id: slicedPins[i].id });
          }
          const hydGroups = Array.from(groups.entries()).filter(([cid]) => Boolean(bundlesById.get(cid)?.textMeta));
          const remHyd = transport.remainingSubrequests();
          if (hydGroups.length > 0 && remHyd > 0) {
            const baseHyd = Math.floor(remHyd / hydGroups.length);
            const extraHyd = remHyd % hydGroups.length;
            await Promise.all(
              hydGroups.map(async ([cid, items], gIdx) => {
                const colHydBudget = Math.max(0, baseHyd + (gIdx < extraHyd ? 1 : 0));
                const b = bundlesById.get(cid);
                const minHyd = b.textMeta.offsetEncoding === "paged_u64" ? 2 : 1;
                if (colHydBudget < minHyd) {
                  identDegraded = true;
                  return;
                }
                const hydrated = await hydrateDocTexts(
                  b,
                  transport,
                  items.map((x) => x.id),
                  { ...buildPolicyForBundle(b, env), maxRequests: colHydBudget },
                );
                if (hydrated.some((t) => t === null)) {
                  identDegraded = true;
                }
                for (let j = 0; j < items.length; j++) textsByIdx[items[j].outIdx] = hydrated[j];
              }),
            );
          } else if (hydGroups.length > 0) {
            identDegraded = true;
          }
        }
        const exactQueryParts = req.includeSnippets ? { phrases: [], terms: [req.identifier] } : null;
        const hits = slicedPins.map((pin, i) =>
          buildHydratedHit(pin, textsByIdx[i], bundlesById.get(pin.collection), req, exactQueryParts, fed),
        );
        const fedReleaseId =
          fed.releaseId ??
          fedHandle.items.map((it) => resolveReleaseId(it.lease.bundle, fed)).find((v) => v !== null) ??
          null;
        return {
          response: {
            hits,
            meta: {
              mode: "exact_identifier",
              exactLookup: true,
              federated: true,
              manifestId: fed.manifestId,
              release_id: fedReleaseId,
              collections: selectedEntries.map((e) => e.id),
              identifier: req.identifier,
              fsekRangeGets: fsekRangeGetsTotal,
              fsekRangeGetsByCollection: fsekGetsByCol,
              ...(req.exactSkippedCols.length > 0 ? { exactSkippedCollections: req.exactSkippedCols } : {}),
              ...(req.exactFilter?.active
                ? {
                    roaringRangeGets: roaringRangeGetsTotal,
                    ...(req.exactFilterSkippedCols.length > 0
                      ? { exactFilterSkippedCollections: req.exactFilterSkippedCols }
                      : {}),
                  }
                : {}),
              filterSemantics: req.exactFilter?.active ? "exact_roaring" : "none",
              ...(identDegraded ? { degraded: true, degradedReason: "subrequest_budget_exhausted" } : {}),
              poolSize: allPins.length,
              hasMore: req.offset + slicedPins.length < allPins.length,
              poolExhausted: req.offset + slicedPins.length >= allPins.length,
              nextCursor: null,
              offset: req.offset,
              ...transport.stats,
            },
          },
          telemetry: {
            mode: "exact_identifier",
            query: req.identifier,
            filterActive: Boolean(req.exactFilter?.active),
            packIds: getFederationPackIds(fedHandle.items),
            reason: allPins.length === 0 ? "no_matches" : "exact_identifier",
          },
        };
      }
      if (req.wantSparse && req.positiveQuery.length > 0) {
        for (const entry of selectedEntries) {
          const b = bundlesById.get(entry.id);
          if (getSparseTokenizer(b) === "en_stem") {
            tokenizeEnStemForBundle(b, wasm, req.positiveQuery);
          }
        }
      }
      const packIds = getFederationPackIds(fedHandle.items);
      const collectionsQueried = selectedEntries.map((e) => e.id);
      const orderedWeights = selectedEntries.map((e) => [e.id, normZero(e.weight)]);
      const cursorEnvelope = req.cursor ? decodeCursorEnvelope(req.cursor) : null;
      const effPoolMode = cursorEnvelope
        ? cursorEnvelope.poolMode
        : req.isPaginatedRequest
          ? "fixed100"
          : "exactTopK";
      const effBaseTopK = cursorEnvelope
        ? cursorEnvelope.baseTopK
        : effPoolMode === "exactTopK"
          ? req.topK
          : null;
      const clientColVectors = new Map(req.colVectors);
      const sortedAutoEmbedCols =
        req.autoEmbedCols.length > 0 ? [...req.autoEmbedCols].sort() : null;
      const tQuery = await computeQueryFingerprint({
        mode: req.mode,
        query: req.query,
        colVectors: req.wantDense && clientColVectors.size > 0 ? clientColVectors : null,
        filter: req.filter,
        exactFilter: req.exactFilter?.active ? req.exactFilter : null,
        reqNprobe: req.reqNprobe,
        explicitMaxNprobe: req.explicitMaxNprobe,
        wLex: req.wLex,
        wDense: req.wDense,
        sparseMaxTerms: req.sparseMaxTerms,
        sparseMaxDfFrac: req.sparseMaxDfFrac,
        syncMode: req.syncMode,
        fusionMethod: req.fusionMethod,
        sizePriorGamma: req.sizePriorGamma,
        minRawCosine: req.minRawCosine,
        manifestId: fed.manifestId ?? null,
        collections: collectionsQueried,
        weights: orderedWeights,
        poolMode: effPoolMode,
        baseTopK: effBaseTopK,
        exclude: req.effectiveExcludes,
        recencyDecay: req.recencyDecay,
        acronymDigest,
        autoEmbed: sortedAutoEmbedCols !== null,
        autoEmbedCols: sortedAutoEmbedCols,
        prefix: req.prefix,
        prefixActive: Boolean(req.prefix && req.trailingPositiveWord),
        typoMode: req.typoMode,
        collapseGroups: req.collapseGroups,
        groupSupportLambda: req.groupSupportLambda,
        groupCollapseStage: req.groupCollapseStageOpt,
      });
      const decodedCursor = cursorEnvelope ? validateCursorBinding(cursorEnvelope, packIds, tQuery) : null;

      const queryCache = resolveQueryCache(env);
      const queryCacheUrl = queryCache
        ? await computeQueryCacheUrl({
            v: 1,
            federated: true,
            packIds,
            manifestId: fed.manifestId ?? null,
            collections: collectionsQueried,
            weights: orderedWeights,
            poolMode: effPoolMode,
            baseTopK: effBaseTopK,
            mode: req.mode,
            query: req.query,
            queryVectorsHex:
              req.wantDense && clientColVectors.size > 0
                ? Array.from(clientColVectors.entries())
                    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                    .map(([cid, vec]) => [cid, float32ArrayToHex(vec)])
                : null,
            filter: req.filter,
            ...(req.exactFilter?.active ? { exactFilter: req.exactFilter } : {}),
            ...(req.dateRange ? { dateRange: req.dateRange } : {}),
            ...(req.externalIdsFilter ? { externalIdsFilter: req.externalIdsFilter } : {}),
            topK: req.topK,
            offset: decodedCursor ? null : req.offset,
            cursor: req.cursor,
            nprobe: req.reqNprobe,
            explicitMaxNprobe: req.explicitMaxNprobe,
            wLex: req.wLex,
            wDense: req.wDense,
            sparseMaxTerms: req.sparseMaxTerms,
            sparseMaxDfFrac: req.sparseMaxDfFrac,
            syncMode: req.syncMode,
            fusionMethod: req.fusionMethod,
            sizePriorGamma: req.sizePriorGamma,
            hydrateText: req.hydrateText,
            highlight: req.includeSnippets,
            snippetChars: req.snippetChars,
            minRawCosine: req.minRawCosine,
            includeFacetCounts: req.includeFacetCounts,
            exclude: req.effectiveExcludes.length > 0 ? req.effectiveExcludes : null,
            recencyDecay: req.recencyDecay
              ? {
                  beta: req.recencyDecay.beta,
                  halfLifeDays: req.recencyDecay.halfLifeDays,
                  referenceDate: req.recencyDecay.referenceDate,
                }
              : null,
            acronymDigest,
            autoEmbed: sortedAutoEmbedCols !== null ? true : null,
            autoEmbedCols: sortedAutoEmbedCols,
            prefix: req.prefix,
            prefixActive: Boolean(req.prefix && req.trailingPositiveWord),
            typoMode: req.typoMode,
            collapseGroups: req.collapseGroups,
            groupSupportLambda: req.groupSupportLambda,
            ...(req.groupCollapseStageOpt ? { groupCollapseStage: req.groupCollapseStageOpt } : {}),
          })
        : null;
      const cacheLookup = await tryQueryCacheLookup(queryCache, queryCacheUrl, transport);
      if (cacheLookup.hit) {
        const hitPayload = {
          hits: cacheLookup.hit.hits,
          meta: {
            ...cacheLookup.hit.meta,
            cacheStatus: "hit",
            ...transport.stats,
          },
        };
        return {
          response: hitPayload,
          telemetry: {
            mode: req.mode,
            query: req.query,
            filterActive: Boolean(req.filter || req.exactFilter?.active),
            packIds,
            reason: hitPayload.meta.abstained
              ? "min_raw_cosine"
              : hitPayload.meta.prunedClusters === 0
                ? "filter_pruned"
                : hitPayload.meta.poolSize > 0
                  ? (decodedCursor ? "cursor_past_pool" : "offset_past_pool")
                  : "no_matches",
          },
        };
      }

      // Federated auto-embed with deduplication across collections sharing (model, dim, pooling, queryPrefix).
      let effWantDense = req.wantDense;
      let effWantSparse = req.wantSparse;
      let degraded = false;
      let degradedReason = null;
      let autoEmbedMeta = null;
      if (req.autoEmbedCols.length > 0) {
        const vectorCache = resolveVectorCache(env);
        const dedupPlans = new Map();
        const colToDedupKey = new Map();
        let preFailure = null;
        for (const cid of req.autoEmbedCols) {
          const b = bundlesById.get(cid);
          const sm = spaceById.get(cid);
          const expectedDim = Number(b.ivfMeta?.inputDim ?? b.ivfMeta?.dim ?? 0);
          const plan = resolveWorkersAiEmbedPlan(sm.vectorSpace, expectedDim);
          if (!plan.ok) {
            preFailure = plan.reason;
            break;
          }
          const dedupKey = JSON.stringify([
            plan.cfModel,
            plan.targetDim,
            plan.pooling,
            plan.queryPrefix,
          ]);
          colToDedupKey.set(cid, dedupKey);
          if (!dedupPlans.has(dedupKey)) {
            dedupPlans.set(dedupKey, plan);
          }
        }
        if (preFailure) {
          const canDegrade =
            req.mode === "hybrid" &&
            !req.filter &&
            req.minRawCosine === null &&
            selectedEntries.every((e) => Boolean(bundlesById.get(e.id)?.sparseEngine));
          if (!canDegrade) {
            throw new HttpError(503, preFailure, null, { degradedReason: preFailure });
          }
          effWantDense = false;
          effWantSparse = true;
          degraded = true;
          degradedReason = preFailure;
          autoEmbedMeta = { enabled: true, ok: false, reason: preFailure, dedupedCalls: 0 };
        } else {
          const dedupResults = new Map();
          const entries = Array.from(dedupPlans.entries());
          const settled = await Promise.all(
            entries.map(async ([dk, plan]) => [
              dk,
              await embedQueryWithWorkersAi(plan, req.positiveQuery, env, transport, ctx, vectorCache),
            ]),
          );
          let failReason = null;
          for (const [dk, res] of settled) {
            if (!res.ok && !failReason) failReason = res.reason;
            dedupResults.set(dk, res);
          }
          if (failReason) {
            const canDegrade =
              req.mode === "hybrid" &&
              !req.filter &&
              req.minRawCosine === null &&
              selectedEntries.every((e) => Boolean(bundlesById.get(e.id)?.sparseEngine));
            if (!canDegrade) {
              throw new HttpError(503, failReason, null, { degradedReason: failReason });
            }
            effWantDense = false;
            effWantSparse = true;
            degraded = true;
            degradedReason = failReason;
            autoEmbedMeta = {
              enabled: true,
              ok: false,
              reason: failReason,
              dedupedCalls: entries.length,
            };
          } else {
            for (const cid of req.autoEmbedCols) {
              const dk = colToDedupKey.get(cid);
              req.colVectors.set(cid, dedupResults.get(dk).vector);
            }
            autoEmbedMeta = {
              enabled: true,
              ok: true,
              dedupedCalls: entries.length,
              collectionsEmbedded: req.autoEmbedCols.length,
            };
          }
        }
      }

      const liveDocCount = (b) => Math.max(0, (b.numDocs || 0) - (b.tombstoneCount || 0));
      const colSizes = Object.fromEntries(
        fedHandle.items.map((it) => [it.entry.id, liveDocCount(it.lease.bundle)]),
      );
      const denseItems = fedHandle.items.filter((it) => Boolean(it.lease.bundle.ivfEngine));
      const denseColSizes = Object.fromEntries(
        denseItems.map((it) => [it.entry.id, liveDocCount(it.lease.bundle)]),
      );
      const sameVsPre =
        denseItems.length > 0
          ? collectionsShareVectorSpace(denseItems.map((it) => it.spaceMeta))
          : false;
      const densePosSizes = Object.values(denseColSizes).filter((sz) => sz > 0);
      const nMinCol = densePosSizes.length > 0 ? Math.min(...densePosSizes) : 0;
      const nMaxCol = densePosSizes.length > 0 ? Math.max(...densePosSizes) : 0;
      const needHodgeDepth =
        effWantDense &&
        denseItems.length >= 2 &&
        (req.syncMode === "hodge" || (req.syncMode === "auto" && !sameVsPre));
      const useAsymmetricTightM = needHodgeDepth && nMinCol > 0 && nMaxCol > 2 * nMinCol;
      // Preserve page-invariant PoTAS depths; NEVER clamp federated PoTAS down to FIXED_POOL_SIZE.
      const reqDepths = needHodgeDepth
        ? computePotasCandidateDepths(denseColSizes, {
            skipHeadRanks: DEFAULT_POTAS_SKIP_HEAD_RANKS,
            minDepth: useAsymmetricTightM ? DEFAULT_TIGHT_POTAS_MIN_DEPTH : 0,
            maxDepth: DEFAULT_MAX_POTAS_CANDIDATE_DEPTH,
            sizePriorGamma: req.sizePriorGamma,
          })
        : {};

      // Lazy-load optional side-meta ONLY when the query actually uses exactFilter or recencyDecay.
      const roarCapableSet = new Set(req.exactFilterCapableCols);
      const excludeSkippedSet = new Set(req.excludeSkippedCols);
      const precomputedRoaringByCol = new Map();
      if (req.exactFilter?.active) {
        const roarItemsFed = fedHandle.items.filter(
          ({ entry }) => roarCapableSet.has(entry.id) && !excludeSkippedSet.has(entry.id),
        );
        await Promise.all(
          roarItemsFed.map(({ lease }) => ensureRoaringLoaded(lease.bundle, transport, wasm)),
        );
        const remAfterRoarDir = transport.remainingSubrequests();
        // Reserve at least 1 subrequest per active collection for RTT-1 search when possible.
        const roarBudgetTotal = Math.max(
          roarItemsFed.length,
          Math.floor(remAfterRoarDir / 2),
        );
        const effRoarTotal = Math.min(remAfterRoarDir, roarBudgetTotal);
        const roarBase = roarItemsFed.length > 0 ? Math.floor(effRoarTotal / roarItemsFed.length) : 0;
        const roarExtra = roarItemsFed.length > 0 ? effRoarTotal % roarItemsFed.length : 0;
        await Promise.all(
          roarItemsFed.map(async ({ entry, lease }, rIdx) => {
            const colRoarCap = Math.min(
              MAX_ROARING_RANGE_REQUESTS,
              roarBase + (rIdx < roarExtra ? 1 : 0),
            );
            const rr = await runRoaringFilter(lease.bundle, req.exactFilter, transport, colRoarCap);
            if (rr.degraded) {
              degraded = true;
              if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
            }
            precomputedRoaringByCol.set(entry.id, rr);
          }),
        );
      }
      if (req.recencyDecay && req.recencyDecay.beta > 0) {
        await Promise.all(
          fedHandle.items.map(({ lease }) => ensureDateU16Loaded(lease.bundle, transport)),
        );
      }

      // Build per-collection specs and run ALL 0-GET planners BEFORE allocating RTT-1 budgets!
      const colSpecs = fedHandle.items.map(({ entry, lease }, idx) => {
        const b = lease.bundle;
        const colHasDense = Boolean(b.ivfEngine);
        const colWantDense = effWantDense && colHasDense;
        const skippedForExactFilter = Boolean(req.exactFilter?.active && !roarCapableSet.has(entry.id));
        const skippedForExclude = excludeSkippedSet.has(entry.id);
        const skipLexOnlyZeroW = Boolean(req.isMixedDenseLex && effWantDense && !colHasDense && req.wLex === 0);
        const colWantSparse = effWantSparse && !skippedForExactFilter && !skippedForExclude && !skipLexOnlyZeroW;
        const effColWantDense = colWantDense && !skippedForExactFilter && !skippedForExclude;
        const policy = buildPolicyForBundle(b, env);
        const nlist = colHasDense ? Math.max(1, Number(b.ivfMeta?.nlist ?? 1)) : 1;
        const defaults = b.manifest.searchDefaults || {};
        const maxNprobe = colHasDense
          ? req.explicitMaxNprobe !== null
            ? Math.min(nlist, req.explicitMaxNprobe)
            : Math.max(1, Math.min(nlist, Number(defaults.maxNprobe ?? 12)))
          : 1;
        const reqNprobe = colHasDense ? Math.min(nlist, req.reqNprobe) : 0;
        const liveN = colSizes[entry.id];
        let sparseCandK;
        let denseCandK;
        if (effPoolMode === "fixed100") {
          const fixedDepth = Math.min(liveN || FIXED_POOL_SIZE, FIXED_POOL_SIZE);
          sparseCandK = fixedDepth;
          denseCandK = effColWantDense ? fixedDepth : 0;
        } else {
          const kBase = effBaseTopK ?? req.topK;
          sparseCandK =
            req.mode === "hybrid"
              ? Math.min(liveN || kBase, Math.max(kBase * 4, 50))
              : Math.min(liveN || kBase, kBase);
          denseCandK = effColWantDense ? sparseCandK : 0;
        }
        if (effColWantDense && useAsymmetricTightM) {
          const colReqDepth = reqDepths[entry.id] ?? DEFAULT_TIGHT_POTAS_MIN_DEPTH;
          if (liveN > 0 && nMaxCol <= 2 * liveN) {
            denseCandK = Math.min(
              liveN,
              Math.min(DEFAULT_MAX_POTAS_CANDIDATE_DEPTH, Math.max(sparseCandK, colReqDepth)),
            );
          } else {
            const tightFloor =
              effPoolMode === "fixed100"
                ? DEFAULT_TIGHT_POTAS_MIN_DEPTH
                : Math.max(effBaseTopK ?? req.topK, DEFAULT_TIGHT_POTAS_MIN_DEPTH);
            denseCandK = Math.min(
              liveN,
              Math.min(DEFAULT_MAX_POTAS_CANDIDATE_DEPTH, Math.max(tightFloor, colReqDepth)),
            );
          }
        } else if (effColWantDense && needHodgeDepth) {
          const colReqDepth = reqDepths[entry.id] ?? 0;
          denseCandK = Math.min(
            liveN || Math.max(sparseCandK, colReqDepth),
            Math.min(DEFAULT_MAX_POTAS_CANDIDATE_DEPTH, Math.max(sparseCandK, colReqDepth)),
          );
        }
        const colCollapse = Boolean(req.collapseGroups && b.groupIds);
        if (colCollapse) {
          sparseCandK = Math.max(
            sparseCandK,
            Math.min(liveN || GROUP_OVERSAMPLE_CAP, Math.min(GROUP_OVERSAMPLE_CAP, sparseCandK * 4)),
          );
          if (effColWantDense) {
            denseCandK = Math.max(
              denseCandK,
              Math.min(liveN || GROUP_OVERSAMPLE_CAP, Math.min(GROUP_OVERSAMPLE_CAP, denseCandK * 4)),
            );
          }
        }
        const colMode = effColWantDense ? req.mode : "sparse";
        const colExcludeTerms = excludeSkippedSet.has(entry.id) ? [] : req.effectiveExcludes;
        const colExcludeClauses = excludeSkippedSet.has(entry.id) ? [] : req.excludeClauses;
        const legParams = {
          query: req.query,
          positiveQuery: req.positiveQuery,
          extraLexicalTerms: req.extraLexicalTerms,
          excludeTerms: colExcludeTerms,
          excludeClauses: colExcludeClauses,
          prefix: req.prefix,
          trailingPositiveWord: req.trailingPositiveWord,
          includeSnippets: req.includeSnippets,
          queryVector: effColWantDense ? (req.colVectors.get(entry.id) ?? null) : null,
          mode: colMode,
          wantDense: effColWantDense,
          wantSparse: colWantSparse,
          topK: req.topK,
          probeTopK: Math.min(req.topK, AUTO_NPROBE_MAX_K),
          reqNprobe,
          maxNprobe,
          sparseMaxTerms: req.sparseMaxTerms,
          sparseMaxDfFrac: req.sparseMaxDfFrac,
          filter: effColWantDense ? req.filter : null,
          exactFilter: skippedForExactFilter ? null : req.exactFilter,
          candK: sparseCandK,
          denseCandK,
          sparseCandK,
        };
        const preRoar = skippedForExactFilter
          ? { emptyMatch: true, allowBits: null, denyBits: null, rangeGets: 0 }
          : (precomputedRoaringByCol.get(entry.id) ?? { emptyMatch: false, allowBits: null, denyBits: null, rangeGets: 0 });
        const preplan = preplanCollectionRtt1(b, legParams, policy, preRoar);
        return {
          idx,
          entry,
          bundle: b,
          hasDense: colHasDense,
          legWantDense: effColWantDense,
          colWantSparse,
          skippedForExactFilter,
          skippedForExclude,
          colCollapse,
          colMode,
          policy,
          sparseCandK,
          denseCandK,
          reqNprobe,
          maxNprobe,
          legParams,
          preplan,
        };
      });

      const activeBudgetSpecs = colSpecs
        .filter((s) => s.preplan.needsRtt1)
        .map((s) => ({ idx: s.idx, weight: s.preplan.weight, floor: s.preplan.minFloor }));
      const reclaimedCollections = colSpecs
        .filter((s) => !s.preplan.needsRtt1)
        .map((s) => s.entry.id);
      const minRtt1Floors = activeBudgetSpecs.reduce((a, s) => a + s.floor, 0);
      const remStart = transport.remainingSubrequests();
      const desiredTextReserve = req.hydrateText
        ? Math.min(req.topK, Math.max(activeBudgetSpecs.length, Math.floor(remStart / 3)))
        : 0;
      const textReserve = Math.max(
        0,
        Math.min(desiredTextReserve, Math.max(0, remStart - minRtt1Floors)),
      );
      const rtt1TotalBudget = Math.max(0, remStart - textReserve);
      const budgetByIdx = allocateWeightedBudgets(activeBudgetSpecs, rtt1TotalBudget);
      const colBudgets = colSpecs.map((s) => budgetByIdx.get(s.idx) ?? 0);

      const legResults = await Promise.all(
        colSpecs.map(async (s) => {
          const leg = await runCollectionLegs(
            s.bundle,
            { ...s.legParams, preplan: s.preplan },
            transport,
            s.policy,
            colBudgets[s.idx],
          );
          return {
            entry: s.entry,
            bundle: s.bundle,
            hasDense: s.hasDense,
            legWantDense: s.legWantDense,
            colCollapse: s.colCollapse,
            colMode: s.colMode,
            policy: s.policy,
            sparseCandK: s.sparseCandK,
            denseCandK: s.denseCandK,
            reqNprobe: s.reqNprobe,
            maxNprobe: s.maxNprobe,
            skippedForExactFilter: s.skippedForExactFilter,
            skippedForExclude: s.skippedForExclude,
            leg,
          };
        }),
      );

      // Bounded Tier-3 didYouMean across federated collections (0 R2 GETs in default "suggest").
      const didYouMeanByCollection = Object.create(null);
      let fedDidYouMean = null;
      let fedRewrittenQuery = null;
      let fedHighlightPositiveQuery = req.positiveQuery;
      let fedHighlightExtraTerms = req.extraLexicalTerms;
      if (req.typoMode !== "off" && effWantSparse && req.positiveQuery.length > 0) {
        for (const lr of legResults) {
          if (
            !lr.skippedForExactFilter &&
            !lr.skippedForExclude &&
            !lr.leg.roaringRes?.emptyMatch &&
            !lr.leg.exclAllDocs &&
            lr.leg.sparseRes.ids.length === 0
          ) {
            let dym = null;
            if (lr.bundle.hasVocabSidecar && transport.remainingSubrequests() >= 4) {
              const vIdx = await ensureVocabSidecarLoaded(lr.bundle, transport);
              if (vIdx) {
                dym = await didYouMeanFromVocabSidecar(vIdx, req.query, transport);
              }
            } else {
              dym = runDidYouMeanForBundle(lr.bundle, req.query);
            }
            if (dym) didYouMeanByCollection[lr.entry.id] = dym;
          }
        }
        fedDidYouMean = pickBestFederatedDidYouMean(didYouMeanByCollection);
        const allNonExclEmpty = legResults.every(
          (lr) =>
            lr.skippedForExactFilter ||
            lr.skippedForExclude ||
            lr.leg.roaringRes?.emptyMatch ||
            lr.leg.exclAllDocs ||
            lr.leg.sparseRes.ids.length === 0,
        );
        if (
          allNonExclEmpty &&
          req.typoMode === "rewrite" &&
          fedDidYouMean &&
          fedDidYouMean.suggestedQuery !== req.query
        ) {
          const retryTargets = legResults.filter(
            (lr) =>
              !lr.skippedForExactFilter &&
              !lr.skippedForExclude &&
              !lr.leg.roaringRes?.emptyMatch &&
              !lr.leg.exclAllDocs &&
              lr.leg.sparseRes.ids.length === 0,
          );
          const { positiveQuery: rwPosQuery } = parseInlineExcludeQuery(fedDidYouMean.suggestedQuery);
          const rwExtraTerms =
            acronymMap && rwPosQuery.length > 0
              ? expandAcronymTokensFromList(extractUnquotedTokens(rwPosQuery), acronymMap, req.sparseMaxTerms)
              : [];

          // Deduplicated auto-embed re-embed across federated collections sharing (model, dim, pooling, queryPrefix).
          const rwColVectors = new Map();
          const rwReembeddedCols = new Set();
          if (
            req.autoEmbedCols.length > 0 &&
            effWantDense &&
            rwPosQuery.length > 0 &&
            transport.remainingSubrequests() >= MIN_SUBREQUESTS_FOR_REWRITE_AUTO_EMBED
          ) {
            const vectorCache = resolveVectorCache(env);
            const dedupPlans = new Map();
            const colToDedupKey = new Map();
            for (const cid of req.autoEmbedCols) {
              const b = bundlesById.get(cid);
              const sm = spaceById.get(cid);
              const expectedDim = Number(b.ivfMeta?.inputDim ?? b.ivfMeta?.dim ?? 0);
              const plan = resolveWorkersAiEmbedPlan(sm.vectorSpace, expectedDim);
              if (!plan.ok) continue;
              const dedupKey = JSON.stringify([
                plan.cfModel,
                plan.targetDim,
                plan.pooling,
                plan.queryPrefix,
              ]);
              colToDedupKey.set(cid, dedupKey);
              if (!dedupPlans.has(dedupKey)) dedupPlans.set(dedupKey, plan);
            }
            if (dedupPlans.size > 0) {
              const dedupResults = new Map();
              const entries = Array.from(dedupPlans.entries());
              const settled = await Promise.all(
                entries.map(async ([dk, plan]) => [
                  dk,
                  await embedQueryWithWorkersAi(plan, rwPosQuery, env, transport, ctx, vectorCache),
                ]),
              );
              for (const [dk, res] of settled) {
                if (res.ok) dedupResults.set(dk, res.vector);
              }
              for (const cid of req.autoEmbedCols) {
                const dk = colToDedupKey.get(cid);
                const vec = dk ? dedupResults.get(dk) : null;
                if (vec) {
                  rwColVectors.set(cid, vec);
                  rwReembeddedCols.add(cid);
                }
              }
            }
          }

          const rwSpecs = retryTargets.map((lr, rIdx) => {
            const rwCanDense =
              lr.hasDense &&
              rwReembeddedCols.has(lr.entry.id) &&
              !lr.skippedForExactFilter &&
              !lr.skippedForExclude;
            const colExcludeTerms = excludeSkippedSet.has(lr.entry.id) ? [] : req.effectiveExcludes;
            const colExcludeClauses = excludeSkippedSet.has(lr.entry.id) ? [] : req.excludeClauses;
            const rwParams = {
              query: fedDidYouMean.suggestedQuery,
              positiveQuery: rwPosQuery,
              extraLexicalTerms: rwExtraTerms,
              excludeTerms: colExcludeTerms,
              excludeClauses: colExcludeClauses,
              prefix: false,
              includeSnippets: req.includeSnippets,
              queryVector: rwCanDense ? rwColVectors.get(lr.entry.id) : null,
              mode: rwCanDense ? req.mode : "sparse",
              wantDense: rwCanDense,
              wantSparse: !lr.skippedForExactFilter && !lr.skippedForExclude,
              topK: req.topK,
              probeTopK: Math.min(req.topK, AUTO_NPROBE_MAX_K),
              reqNprobe: lr.reqNprobe,
              maxNprobe: lr.maxNprobe,
              sparseMaxTerms: req.sparseMaxTerms,
              sparseMaxDfFrac: req.sparseMaxDfFrac,
              filter: rwCanDense ? req.filter : null,
              exactFilter: lr.skippedForExactFilter ? null : req.exactFilter,
              candK: lr.sparseCandK,
              denseCandK: rwCanDense ? lr.denseCandK : 0,
              sparseCandK: lr.sparseCandK,
            };
            const preplan = preplanCollectionRtt1(lr.bundle, rwParams, lr.policy, lr.leg.roaringRes);
            return { idx: rIdx, lr, rwCanDense, rwParams, preplan };
          });
          const rwActiveSpecs = rwSpecs
            .filter((s) => s.preplan.needsRtt1)
            .map((s) => ({ idx: s.idx, weight: s.preplan.weight, floor: s.preplan.minFloor }));
          const rwMinFloors = rwActiveSpecs.reduce((a, s) => a + s.floor, 0);
          const rwReserve = req.hydrateText
            ? Math.min(req.topK, Math.max(rwActiveSpecs.length, Math.floor(transport.remainingSubrequests() / 3)))
            : 0;
          const rwTotalBudget = Math.max(0, transport.remainingSubrequests() - Math.min(rwReserve, Math.max(0, transport.remainingSubrequests() - rwMinFloors)));
          if (rwActiveSpecs.length > 0 && rwTotalBudget >= 1) {
            const rwBudgetByIdx = allocateWeightedBudgets(rwActiveSpecs, rwTotalBudget);
            let anySucceeded = false;
            await Promise.all(
              rwSpecs.filter((s) => s.preplan.needsRtt1).map(async (s) => {
                const rwColBudget = rwBudgetByIdx.get(s.idx) ?? 0;
                const rwWantDense = s.rwCanDense && rwColBudget >= 2;
                const effRwParams = rwWantDense
                  ? s.rwParams
                  : { ...s.rwParams, wantDense: false, mode: "sparse", queryVector: null, denseCandK: 0 };
                let rwLeg = null;
                try {
                  rwLeg = await runCollectionLegs(
                    s.lr.bundle,
                    {
                      ...effRwParams,
                      preplan: rwWantDense ? s.preplan : undefined,
                      precomputedRoaringRes: s.lr.leg.roaringRes,
                    },
                    transport,
                    s.lr.policy,
                    rwColBudget,
                  );
                } catch (err) {
                  if (err instanceof HttpError && err.status === 400) throw err;
                  degraded = true;
                  degradedReason = "subrequest_budget_exhausted";
                  return;
                }
                anySucceeded = true;
                const replaceDense = rwWantDense && (rwLeg.nprobeUsed > 0 || rwLeg.prunedClusters === 0);
                s.lr.leg = {
                  ...s.lr.leg,
                  sparseRes: rwLeg.sparseRes,
                  denseRes: replaceDense ? rwLeg.denseRes : s.lr.leg.denseRes,
                  nprobeUsed: replaceDense ? rwLeg.nprobeUsed : s.lr.leg.nprobeUsed,
                  prunedClusters: replaceDense ? rwLeg.prunedClusters : s.lr.leg.prunedClusters,
                  prefixTerms: [],
                  degraded: s.lr.leg.degraded || rwLeg.degraded,
                };
              }),
            );
            if (anySucceeded) {
              fedRewrittenQuery = fedDidYouMean.suggestedQuery;
              fedHighlightPositiveQuery = rwPosQuery;
              fedHighlightExtraTerms = rwExtraTerms;
            }
          } else if (rwActiveSpecs.length > 0) {
            degraded = true;
            if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
          }
        }
      }

      // Query-level OOD abstention strictly on unmodified raw dense cosines across dense-capable
      // collections BEFORE Hodge/fusion; leave dense branches completely untruncated when in-distribution.
      let abstained = false;
      let maxRawCosine = null;
      if (req.minRawCosine !== null && effWantDense) {
        let best = -Infinity;
        for (const lr of legResults) {
          if (!lr.hasDense) continue;
          const scores = lr.leg.denseRes.scores;
          for (let i = 0; i < scores.length; i++) {
            if (scores[i] > best) best = scores[i];
          }
        }
        maxRawCosine = Number.isFinite(best) ? best : null;
        if (maxRawCosine === null || maxRawCosine < req.minRawCosine) {
          abstained = true;
        }
      }

      const weightsMap = new Map(selectedEntries.map((e) => [e.id, e.weight]));
      const colIdxByName = new Map(selectedEntries.map((e, idx) => [e.id, idx]));
      const lexOnlyColSet = new Set(req.lexicalOnlyCols);
      const groupIdsByCol = new Map();
      for (const lr of legResults) {
        if (lr.colCollapse && lr.bundle.groupIds) {
          groupIdsByCol.set(lr.entry.id, lr.bundle.groupIds);
        }
      }
      const hasAnyActiveCollapse = groupIdsByCol.size > 0;
      const effFedCollapseStage = resolveGroupCollapseStage({
        collapseGroups: hasAnyActiveCollapse,
        groupCollapseStageOpt: req.groupCollapseStageOpt,
        recencyDecay: req.recencyDecay,
        candidates: hasAnyActiveCollapse
          ? legResults
              .filter((lr) => lr.colCollapse && lr.bundle.groupIds)
              .map((lr) => ({
                idArrays: [lr.leg.denseRes.ids, lr.leg.sparseRes.ids],
                groupIds: lr.bundle.groupIds,
                dateU16: lr.bundle.dateU16,
              }))
          : [],
      });
      const fedEditionPostRecency = hasAnyActiveCollapse && effFedCollapseStage === "edition_collapse";
      const fedFuseGroupIdsByCol = fedEditionPostRecency ? null : groupIdsByCol;
      const fedFusionTopK = fedEditionPostRecency
        ? Math.max(
            FIXED_POOL_SIZE,
            legResults.reduce(
              (acc, lr) => acc + lr.leg.denseRes.ids.length + lr.leg.sparseRes.ids.length,
              0,
            ),
          )
        : FIXED_POOL_SIZE;
      const useTwoTierMixedCollapse =
        effWantDense &&
        req.mode === "hybrid" &&
        req.isMixedDenseLex &&
        denseItems.length === 1 &&
        hasAnyActiveCollapse &&
        groupIdsByCol.has(denseItems[0].entry.id);
      let poolRanked = [];
      let useColIdxTieBreak = false;
      let fusionMeta;

      if (abstained) {
        fusionMeta = {
          method: req.mode === "dense" ? "dense" : req.fusionMethod,
          denseSync: "none",
          sameVectorSpace: sameVsPre,
          collectionsQueried,
          ...(req.isMixedDenseLex
            ? {
                mixedDenseLexical: true,
                channelRenormalized: req.wLex > 0,
                denseCollections: req.denseCols,
                lexicalOnlyCollections: req.lexicalOnlyCols,
              }
            : {}),
        };
      } else if (useTwoTierMixedCollapse) {
        const colLists = new Map();
        for (const lr of legResults) {
          const defSW = Number(lr.bundle.manifest.searchDefaults?.sparseWeight);
          const colSW = lr.hasDense
            ? req.hasSparseWeight
              ? req.wLex
              : Number.isFinite(defSW)
                ? Math.min(1, Math.max(0, defSW))
                : req.wLex
            : 1.0;
          const collapsed = collapseAndFuseCollection(lr.leg.denseRes, lr.leg.sparseRes, {
            mode: lr.colMode,
            wantDense: lr.legWantDense,
            wantSparse: effWantSparse,
            sparseWeight: colSW,
            groupIds: lr.bundle.groupIds,
            collapseGroups: fedEditionPostRecency ? false : lr.colCollapse,
            groupSupportLambda: req.groupSupportLambda,
            topK: fedFusionTopK,
            wasm,
          });
          colLists.set(lr.entry.id, collapsed);
        }
        poolRanked = fuseCollapsedMixedFederation(colLists, {
          weights: weightsMap,
          lexicalOnlyCols: lexOnlyColSet,
          method: req.fusionMethod,
          rrfK: DEFAULT_FEDERATION_RRF_K,
          wLex: req.wLex,
          wDense: req.wDense,
          topK: fedFusionTopK,
        });
        const mixedImb = computeImbalanceDiagnostics(colSizes, 1.0);
        fusionMeta = {
          method: req.fusionMethod,
          twoTier: true,
          denseSync: "none",
          sameVectorSpace: sameVsPre,
          sizeRatio: Number(mixedImb.sizeRatio.toFixed(4)),
          expectedNullIntrusionFrac: 0,
          lexWeight: req.wLex,
          denseWeight: req.wDense,
          collectionsQueried,
          mixedDenseLexical: true,
          channelRenormalized: req.wLex > 0,
          denseCollections: req.denseCols,
          lexicalOnlyCollections: req.lexicalOnlyCols,
        };
      } else if (effWantDense) {
        // Keep ALL dense windows uncollapsed through Hodge alignment so 2nd dense windows
        // remain available for groupSupportLambda corroboration across 2+ dense collections.
        const denseBranches = legResults
          .filter((lr) => lr.hasDense)
          .map(({ entry, leg }) => ({
            collection: entry.id,
            ids: leg.denseRes.ids,
            scores: leg.denseRes.scores,
            totalDocs: colSizes[entry.id],
            weight: entry.weight,
            spaceMeta: spaceById.get(entry.id),
          }));
        const denseMerged = mergeFederatedDenseScores(denseBranches, {
          syncMode: req.syncMode,
          skipHeadRanks: DEFAULT_POTAS_SKIP_HEAD_RANKS,
          maxDepth: DEFAULT_MAX_POTAS_CANDIDATE_DEPTH,
          sizePriorGamma: req.sizePriorGamma,
        });

        if (req.mode === "dense") {
          useColIdxTieBreak = true;
          if (hasAnyActiveCollapse && !fedEditionPostRecency) {
            const byColAligned = new Map();
            for (const h of denseMerged.hits) {
              let bucket = byColAligned.get(h.collection);
              if (!bucket) {
                bucket = { ids: [], scores: [] };
                byColAligned.set(h.collection, bucket);
              }
              bucket.ids.push(h.docId);
              bucket.scores.push(h.score);
            }
            const collapsedAll = [];
            for (const [cid, vecs] of byColAligned.entries()) {
              const gids = groupIdsByCol.get(cid);
              if (gids) {
                const c = collapseSingleChannelHits(
                  vecs.ids,
                  vecs.scores,
                  gids,
                  req.groupSupportLambda,
                  FIXED_POOL_SIZE,
                );
                for (const x of c) {
                  collapsedAll.push({
                    collection: cid,
                    id: x.id,
                    score: x.score,
                    groupId: x.groupId,
                    matchedWindows: x.matchedWindows,
                  });
                }
              } else {
                for (let i = 0; i < vecs.ids.length; i++) {
                  collapsedAll.push({ collection: cid, id: vecs.ids[i], score: vecs.scores[i] });
                }
              }
            }
            collapsedAll.sort(
              (a, b) =>
                b.score - a.score ||
                (colIdxByName.get(a.collection) ?? 0) - (colIdxByName.get(b.collection) ?? 0) ||
                a.id - b.id,
            );
            poolRanked = collapsedAll.slice(0, FIXED_POOL_SIZE);
          } else {
            poolRanked = denseMerged.hits.slice(0, fedFusionTopK).map((h) => ({
              collection: h.collection,
              id: h.docId,
              score: h.score,
            }));
          }
        } else {
          // Strict Probe 4 invariant: fuse lexical branches strictly AFTER Hodge dense alignment.
          const lexBranches = new Map(
            legResults.map(({ entry, leg }) => [
              entry.id,
              leg.sparseRes.ids.map((id, i) => ({ id, score: leg.sparseRes.scores[i] })),
            ]),
          );
          poolRanked = fuseFederatedHybridBranches(lexBranches, denseMerged, {
            weights: weightsMap,
            lexicalOnlyCols: lexOnlyColSet,
            groupIdsByCol: fedFuseGroupIdsByCol,
            groupSupportLambda: req.groupSupportLambda,
            method: req.fusionMethod,
            rrfK: DEFAULT_FEDERATION_RRF_K,
            wLex: req.wLex,
            wDense: req.wDense,
            topK: fedFusionTopK,
          });
        }

        fusionMeta = {
          method: req.mode === "dense" ? "dense" : req.fusionMethod,
          denseSync: denseMerged.syncMode,
          sameVectorSpace: denseMerged.sameVectorSpace,
          headProtected: denseMerged.headProtected,
          sizeRatio: Number(denseMerged.sizeRatio.toFixed(4)),
          expectedNullIntrusionFrac: Number(denseMerged.expectedNullIntrusionFrac.toFixed(4)),
          requiredDenseDepths: reqDepths,
          namespacedDocCount: denseMerged.namespacedDocCount,
          lexWeight: req.mode === "dense" ? 0 : req.wLex,
          denseWeight: req.mode === "dense" ? 1 : req.wDense,
          collectionsQueried,
          ...(req.isMixedDenseLex
            ? {
                mixedDenseLexical: true,
                channelRenormalized: req.wLex > 0,
                denseCollections: req.denseCols,
                lexicalOnlyCollections: req.lexicalOnlyCols,
              }
            : {}),
        };
        if (denseMerged.syncMode === "hodge") {
          fusionMeta.sizePriorGamma = Number(denseMerged.sizePriorGamma.toFixed(6));
          fusionMeta.sizePriorGammaMode = denseMerged.sizePriorGammaMode;
        }
      } else {
        const lexHits = [];
        for (const { entry, leg, bundle: b, colCollapse } of legResults) {
          const items =
            colCollapse && b.groupIds && !fedEditionPostRecency
              ? collapseSingleChannelHits(
                  leg.sparseRes.ids,
                  leg.sparseRes.scores,
                  b.groupIds,
                  req.groupSupportLambda,
                  FIXED_POOL_SIZE,
                )
              : leg.sparseRes.ids.map((id, i) => ({ id, score: leg.sparseRes.scores[i] }));
          for (const it of items) {
            lexHits.push({
              collection: entry.id,
              id: it.id,
              score: it.score * entry.weight,
              ...(it.groupId !== undefined ? { groupId: it.groupId } : {}),
              ...(it.matchedWindows !== undefined ? { matchedWindows: it.matchedWindows } : {}),
            });
          }
        }
        lexHits.sort(
          (a, b) =>
            b.score - a.score ||
            (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.id - b.id),
        );
        poolRanked = lexHits.slice(0, fedFusionTopK);
        const lexImbalance = computeImbalanceDiagnostics(colSizes, 1.0);
        fusionMeta = {
          method: "lexical",
          denseSync: "none",
          sameVectorSpace: sameVsPre,
          sizeRatio: Number(lexImbalance.sizeRatio.toFixed(4)),
          expectedNullIntrusionFrac: 0,
          collectionsQueried,
        };
      }

      // Strictly after Hodge/hybrid fusion and strictly before pagination slicing (thm_ux2).
      const allFedBundles = fedHandle.items.map((it) => it.lease.bundle);
      const recencyRes = applyRecencyDecayToPool(
        poolRanked,
        req.recencyDecay,
        (item) => (item ? bundlesById.get(item.collection) : null),
        allFedBundles,
      );
      if (fedEditionPostRecency && !abstained) {
        const compareFedTie = (a, b) =>
          (useColIdxTieBreak
            ? (colIdxByName.get(a.collection) ?? 0) - (colIdxByName.get(b.collection) ?? 0)
            : 0) ||
          (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.id - b.id);
        const topWPool = [...recencyRes.pool]
          .sort((a, b) => b.score - a.score || compareFedTie(a, b))
          .slice(0, FIXED_POOL_SIZE);
        poolRanked = collapseEditionPoolFederated(
          topWPool,
          groupIdsByCol,
          req.groupSupportLambda,
          FIXED_POOL_SIZE,
          compareFedTie,
        );
      } else {
        poolRanked = recencyRes.pool;
      }
      const dateU16SkippedReasons = Object.create(null);
      let hasDateU16Skipped = false;
      for (const it of fedHandle.items) {
        if (it.lease.bundle.dateU16SkippedReason) {
          dateU16SkippedReasons[it.entry.id] = it.lease.bundle.dateU16SkippedReason;
          hasDateU16Skipped = true;
        }
      }

      const { page: ranked, pageMeta } = applyPagination(
        poolRanked,
        req,
        packIds,
        tQuery,
        decodedCursor,
        (h) => [0, normZero(h.score), useColIdxTieBreak ? (colIdxByName.get(h.collection) ?? 0) : 0, h.collection, h.id],
        {
          poolW: FIXED_POOL_SIZE,
          poolMode: effPoolMode,
          baseTopK: effBaseTopK,
        },
      );

      // RTT #2: hydrate FSTX0001 text frames per owning collection within remaining budget.
      if (legResults.some((lr) => Boolean(lr.leg.degraded))) {
        degraded = true;
        if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
      }
      const textsByIdx = new Array(ranked.length).fill(null);
      if (req.hydrateText && ranked.length > 0) {
        const groups = new Map();
        for (let i = 0; i < ranked.length; i++) {
          const cid = ranked[i].collection;
          if (!groups.has(cid)) groups.set(cid, []);
          groups.get(cid).push({ outIdx: i, id: ranked[i].id });
        }
        const legByCol = new Map(legResults.map((lr) => [lr.entry.id, lr]));
        const hydGroups = Array.from(groups.entries()).filter(([cid]) => Boolean(legByCol.get(cid)?.bundle.textMeta));
        const remHyd = transport.remainingSubrequests();
        if (hydGroups.length > 0 && remHyd <= 0) {
          degraded = true;
          if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
        } else if (hydGroups.length > 0 && remHyd > 0) {
          const baseHyd = Math.floor(remHyd / hydGroups.length);
          const extraHyd = remHyd % hydGroups.length;
          await Promise.all(
            hydGroups.map(async ([cid, items], gIdx) => {
              const colHydBudget = Math.max(0, baseHyd + (gIdx < extraHyd ? 1 : 0));
              const lr = legByCol.get(cid);
              const isPaged = lr.bundle.textMeta.offsetEncoding === "paged_u64";
              const minHydBudget = isPaged ? 2 : 1;
              if (colHydBudget < minHydBudget) {
                degraded = true;
                if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
                return;
              }
              const hydrated = await hydrateDocTexts(
                lr.bundle,
                transport,
                items.map((x) => x.id),
                { ...lr.policy, maxRequests: colHydBudget },
              );
              if (hydrated.some((t) => t === null)) {
                degraded = true;
                if (!degradedReason) degradedReason = "subrequest_budget_exhausted";
              }
              for (let j = 0; j < items.length; j++) {
                textsByIdx[items[j].outIdx] = hydrated[j];
              }
            }),
          );
        }
      }

      const nprobeTotal = legResults.reduce((acc, lr) => acc + lr.leg.nprobeUsed, 0);
      const prunedAny = legResults.some((lr) => lr.leg.prunedClusters !== null);
      const prunedClusters = prunedAny
        ? legResults.reduce((acc, lr) => acc + (lr.leg.prunedClusters ?? 0), 0)
        : null;
      const tombstoneTotal = legResults.reduce((acc, lr) => acc + lr.bundle.tombstoneCount, 0);
      const excludedDocTotal = legResults.reduce((acc, lr) => acc + (lr.leg.excludedDocCount ?? 0), 0);
      const fedPrefixTerms = req.prefix && !fedRewrittenQuery
        ? legResults.flatMap((lr) => lr.leg.prefixTerms ?? [])
        : [];
      const queryParts = req.includeSnippets
        ? (() => {
            const baseParts = splitQueryTermsAndPhrases(fedHighlightPositiveQuery);
            const extraAll = [...fedHighlightExtraTerms, ...fedPrefixTerms];
            if (extraAll.length === 0) return baseParts;
            return {
              phrases: baseParts.phrases,
              terms: [...baseParts.terms, ...extraAll],
            };
          })()
        : null;
      const facetCounts = req.includeFacetCounts
        ? aggregateFederationFacetCounts(fedHandle.items)
        : null;
      const hasFedDymByCol = Object.keys(didYouMeanByCollection).length > 0;
      const fedPrefixExpanded = legResults.reduce((acc, lr) => acc + (lr.leg.prefixExpanded ?? 0), 0);
      const fedPrefixBytes = legResults.reduce((acc, lr) => acc + (lr.leg.prefixBytes ?? 0), 0);
      const fedPrefixGets = legResults.reduce((acc, lr) => acc + (lr.leg.prefixRangeGets ?? 0), 0);
      const fedPrefixAvailable = legResults.some((lr) => Boolean(lr.leg.prefixAvailable));
      const fedVocabSorted = legResults.length > 0 && legResults.every((lr) => Boolean(lr.leg.vocabSorted));

      const collectionModes = Object.create(null);
      for (const lr of legResults) {
        collectionModes[lr.entry.id] = {
          mode: lr.colMode,
          hasDense: Boolean(lr.bundle.ivfMeta),
          hasSparse: Boolean(lr.bundle.sparseMeta),
          sparseKind: lr.bundle.sparseKind,
        };
      }
      const roaringRangeGetsTotal = legResults.reduce((acc, lr) => acc + (lr.leg.roaringRangeGets ?? 0), 0);
      const fedReleaseId =
        fed.releaseId ??
        legResults.map((lr) => resolveReleaseId(lr.bundle, fed)).find((v) => v !== null) ??
        null;
      const resultPayload = {
        hits: ranked.map((h, i) => {
          const base = {
            collection: h.collection,
            id: h.id,
            score: h.score,
            ...(h.groupId !== undefined ? { groupId: h.groupId } : {}),
            ...(h.matchedWindows !== undefined ? { matchedWindows: h.matchedWindows } : {}),
          };
          return buildHydratedHit(base, textsByIdx[i], bundlesById.get(h.collection), req, queryParts, fed);
        }),
        meta: {
          mode: req.mode,
          federated: true,
          manifestId: fed.manifestId,
          release_id: fedReleaseId,
          collections: collectionsQueried,
          collectionModes,
          fusion: fusionMeta,
          nprobeUsed: nprobeTotal,
          prunedClusters,
          filterSemantics: req.exactFilter?.active
            ? "exact_roaring"
            : req.filter
              ? "cluster_pruned_approximate"
              : "none",
          ...(req.exactFilter?.active
            ? {
                roaringRangeGets: roaringRangeGetsTotal,
                ...(req.exactFilterSkippedCols.length > 0
                  ? { exactFilterSkippedCollections: req.exactFilterSkippedCols }
                  : {}),
              }
            : {}),
          ...(hasAnyActiveCollapse
            ? {
                collapseGroups: true,
                groupSupportLambda: req.groupSupportLambda,
                groupCollapseStage: effFedCollapseStage,
              }
            : {}),
          ...(reclaimedCollections.length > 0 ? { reclaimedCollections } : {}),
          ...(req.excludeSkippedCols.length > 0 ? { excludeSkippedCollections: req.excludeSkippedCols } : {}),
          tombstoneCount: tombstoneTotal,
          recencyApplied: recencyRes.recencyApplied,
          recencySource: recencyRes.recencySource,
          ...(hasDateU16Skipped ? { dateU16SkippedReasons } : {}),
          ...(req.prefix
            ? {
                prefixAvailable: fedPrefixAvailable,
                prefixExpanded: fedPrefixExpanded,
                vocabSorted: fedVocabSorted,
                ...(fedPrefixExpanded > 0
                  ? { prefixRangeGets: fedPrefixGets, prefixBytes: fedPrefixBytes }
                  : {}),
              }
            : {}),
          ...(req.typoMode !== "off" ? { didYouMean: fedDidYouMean } : {}),
          ...(hasFedDymByCol ? { didYouMeanByCollection } : {}),
          ...(fedRewrittenQuery ? { rewrittenQuery: fedRewrittenQuery } : {}),
          ...(req.effectiveExcludes.length > 0
            ? { excludedTerms: req.effectiveExcludes, excludedDocCount: excludedDocTotal }
            : {}),
          ...(fedHighlightExtraTerms.length > 0 ? { expandedTerms: fedHighlightExtraTerms } : {}),
          ...(autoEmbedMeta ? { autoEmbed: autoEmbedMeta } : {}),
          ...pageMeta,
          ...(req.minRawCosine !== null
            ? {
                abstained,
                minRawCosine: req.minRawCosine,
                maxRawCosine,
                ...(req.isMixedDenseLex && effWantDense
                  ? { minRawCosineScope: "dense_collections_only" }
                  : {}),
              }
            : {}),
          ...(abstained ? { abstentionReason: "below_min_raw_cosine" } : {}),
          ...(facetCounts ? { facetCounts } : {}),
          ...(degraded ? { degraded: true, ...(degradedReason ? { degradedReason } : {}) } : {}),
          ...(queryCache ? { cacheStatus: cacheLookup.status } : {}),
          ...transport.stats,
        },
      };
      if (queryCache && !degraded) {
        await tryQueryCacheStore(queryCache, queryCacheUrl, resultPayload, transport, ctx);
        Object.assign(resultPayload.meta, transport.stats);
      }
      return {
        response: resultPayload,
        telemetry: {
          mode: req.mode,
          query: req.query,
          filterActive: Boolean(req.filter || req.exactFilter?.active),
          packIds,
          reason: abstained
            ? "min_raw_cosine"
            : prunedClusters === 0
              ? "filter_pruned"
              : poolRanked.length > 0
                ? (decodedCursor ? "cursor_past_pool" : "offset_past_pool")
                : !req.query && !effWantDense
                  ? "empty_query"
                  : "no_matches",
        },
      };
    } finally {
      fedHandle.release();
    }
  }

  async function executeSearch(body, env, transport, ctx) {
    const root = await acquireRoot(env, transport);
    if (root.kind === "federation") {
      return executeFederatedSearch(body, root.federation, env, transport, ctx);
    }
    return executeSingleSearch(body, root.lease, env, transport, ctx);
  }

  async function executeFacets(body, env, transport) {
    if (!isPlainObject(body)) {
      throw new HttpError(400, "Facet parameters must be a JSON object");
    }
    const predicates = body.predicates !== undefined && body.predicates !== null ? body.predicates : null;
    const filter = body.filter !== undefined && body.filter !== null ? body.filter : null;
    const hasCollection = body.collection !== undefined && body.collection !== null;
    const hasCollections = body.collections !== undefined && body.collections !== null;
    if (hasCollection && hasCollections) {
      throw new HttpError(400, "Specify either collection or collections, not both");
    }
    if (hasCollection && (typeof body.collection !== "string" || !body.collection.trim())) {
      throw new HttpError(400, "collection must be a non-empty string");
    }
    const effCollections = hasCollections ? body.collections : hasCollection ? [body.collection.trim()] : undefined;
    const countUnitOpt = parseOptionalAlias(body, "countUnit", "count_unit", "countUnit");
    if (countUnitOpt.present) {
      if (typeof countUnitOpt.value !== "string" || !VALID_COUNT_UNITS.has(countUnitOpt.value)) {
        throw new HttpError(400, "countUnit must be one of: documents, windows, rows");
      }
    }
    const requestedCountUnit = countUnitOpt.present ? countUnitOpt.value : null;

    const applyPrimaryWindowFacet = (bundle, baseSpec) => {
      const pf = bundle.primaryWindowFacet;
      if (!pf) {
        if (requestedCountUnit === "documents" && (bundle.hasGroupIds || Boolean(bundle.groupIdsSkippedReason))) {
          throw new HttpError(
            400,
            "countUnit='documents' requires manifest primaryWindowFacet on windowed bundles",
          );
        }
        return {
          spec: baseSpec,
          countUnit: requestedCountUnit === "windows" ? "windows" : "rows",
        };
      }
      if (requestedCountUnit === "windows" || requestedCountUnit === "rows") {
        return {
          spec: baseSpec,
          countUnit: requestedCountUnit,
        };
      }
      if (Array.isArray(baseSpec.missing_filters) && baseSpec.missing_filters.includes(pf.field)) {
        return { spec: baseSpec, countUnit: "windows" };
      }
      const isAlreadyPrimaryOnly = (arr) =>
        Array.isArray(arr) && arr.length === 1 && arr[0] === pf.value;
      if (baseSpec.filters && Object.prototype.hasOwnProperty.call(baseSpec.filters, pf.field)) {
        return {
          spec: baseSpec,
          countUnit: isAlreadyPrimaryOnly(baseSpec.filters[pf.field]) ? "documents" : "windows",
        };
      }
      if (baseSpec.filters_all && Object.prototype.hasOwnProperty.call(baseSpec.filters_all, pf.field)) {
        return {
          spec: baseSpec,
          countUnit: isAlreadyPrimaryOnly(baseSpec.filters_all[pf.field]) ? "documents" : "windows",
        };
      }
      const nextFiltersAll = { ...(baseSpec.filters_all || {}) };
      nextFiltersAll[pf.field] = [pf.value];
      return {
        spec: { ...baseSpec, filters_all: nextFiltersAll },
        countUnit: "documents",
      };
    };

    const buildFacetSpec = (exactFilter, ffOpt, lpfOpt, seOpt) => {
      const facetSpec = {};
      if (ffOpt.present) {
        facetSpec.facetFields = validateRoaringStringList(ffOpt.value, "facetFields", MAX_ROARING_FACET_FIELDS);
      }
      if (lpfOpt.present) {
        if (!Number.isSafeInteger(lpfOpt.value) || lpfOpt.value < 1 || lpfOpt.value > MAX_ROARING_LIMIT_PER_FIELD) {
          throw new HttpError(400, `limitPerField must be an integer in 1..=${MAX_ROARING_LIMIT_PER_FIELD}`);
        }
        facetSpec.limitPerField = lpfOpt.value;
      }
      if (seOpt.present) {
        if (typeof seOpt.value !== "boolean") {
          throw new HttpError(400, "selfExcluding must be a boolean");
        }
        facetSpec.selfExcluding = seOpt.value;
      }
      if (exactFilter) {
        facetSpec.filters = exactFilter.filters;
        facetSpec.filters_all = exactFilter.filters_all;
        facetSpec.missing_filters = exactFilter.missing_filters;
        facetSpec.include_descendants = exactFilter.include_descendants;
      }
      return facetSpec;
    };

    const root = await acquireRoot(env, transport);
    if (root.kind === "federation") {
      let fedDateIntervals = null;
      try {
        fedDateIntervals = parseDateIntervalsParam(body);
      } catch (err) {
        if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
        throw err;
      }
      if (fedDateIntervals) {
        throw new HttpError(501, "dateIntervals histograms are not yet supported in federated /v1/facets");
      }
      const selectedEntries = validateFederationCollectionsParam(effCollections, root.federation);
      const exactFilterFed = parseExactFilterArgs(body);
      const ffOptFed = parseOptionalAlias(body, "facetFields", "facet_fields", "facetFields");
      const lpfOptFed = parseOptionalAlias(body, "limitPerField", "limit_per_field", "limitPerField");
      const seOptFed = parseOptionalAlias(body, "selfExcluding", "self_excluding", "selfExcluding");
      const baseFacetSpec = buildFacetSpec(exactFilterFed, ffOptFed, lpfOptFed, seOptFed);
      const fedHandle = await acquireFederationBundles(selectedEntries, env, transport);
      try {
        const roarItems = fedHandle.items.filter((it) =>
          Boolean(it.lease.bundle.roaringEngine || (it.lease.bundle.filtersRoarAsset && wasm?.RoaringRangeHandle)),
        );
        const wantRoaringFed =
          ffOptFed.present ||
          lpfOptFed.present ||
          seOptFed.present ||
          exactFilterFed !== null ||
          countUnitOpt.present ||
          fedHandle.items.some((it) => !it.lease.bundle.hasFacetSummary && roarItems.includes(it));
        if (wantRoaringFed) {
          if (roarItems.length === 0) {
            throw new HttpError(
              501,
              "Roaring exact facets/filters require at least one selected collection with FSROAR01 filters.roar and vpack-wasm RoaringRangeHandle",
            );
          }
          await Promise.all(roarItems.map((it) => ensureRoaringLoaded(it.lease.bundle, transport, wasm)));
          const byCollection = Object.create(null);
          const mergedFields = Object.create(null);
          let totalMatching = 0;
          let totalRoarGets = 0;
          const unitsSeen = new Set();
          const roarSet = new Set(roarItems.map((it) => it.entry.id));
          await Promise.all(
            fedHandle.items.map(async ({ entry, lease }) => {
              if (!roarSet.has(entry.id)) {
                byCollection[entry.id] = { available: false, countUnit: null };
                return;
              }
              const b = lease.bundle;
              const { spec, countUnit } = applyPrimaryWindowFacet(b, baseFacetSpec);
              const r = await runRoaringFacets(b, spec, transport);
              byCollection[entry.id] = { ...r, countUnit };
              unitsSeen.add(countUnit);
            }),
          );
          for (const { entry } of roarItems) {
            const r = byCollection[entry.id];
            totalMatching += Number(r.totalMatching ?? 0);
            totalRoarGets += Number(r.roaringRangeGets ?? 0);
            for (const [field, fObj] of Object.entries(r.fields || {})) {
              if (FORBIDDEN_OBJECT_KEYS.has(field)) continue;
              let mf = mergedFields[field];
              if (!mf) {
                mf = { presentCount: 0, missingCount: 0, valueCounts: new Map() };
                mergedFields[field] = mf;
              }
              mf.presentCount += Number(fObj.presentCount ?? 0);
              mf.missingCount += Number(fObj.missingCount ?? 0);
              for (const ve of fObj.values || []) {
                mf.valueCounts.set(ve.value, (mf.valueCounts.get(ve.value) ?? 0) + Number(ve.count ?? 0));
              }
            }
          }
          const finalFields = Object.create(null);
          const limitVal = baseFacetSpec.limitPerField ?? null;
          for (const [field, mf] of Object.entries(mergedFields)) {
            const sortedVals = Array.from(mf.valueCounts.entries())
              .map(([value, count]) => ({ value, count }))
              .sort((a, b) => b.count - a.count || compareUtf8Strings(a.value, b.value));
            finalFields[field] = {
              presentCount: mf.presentCount,
              missingCount: mf.missingCount,
              values: limitVal !== null ? sortedVals.slice(0, limitVal) : sortedVals,
            };
          }
          const fedCountUnit = unitsSeen.size === 1 ? Array.from(unitsSeen)[0] : "mixed";
          const fedReleaseId =
            root.federation.releaseId ??
            fedHandle.items.map((it) => resolveReleaseId(it.lease.bundle, root.federation)).find((v) => v !== null) ??
            null;
          return {
            available: true,
            queryConditioned: false,
            semantics: "exact_roaring_bitmap",
            countUnit: fedCountUnit,
            totalMatching,
            fields: finalFields,
            roaringRangeGets: totalRoarGets,
            byCollection,
            collections: byCollection,
            manifestId: root.federation.manifestId,
            release_id: fedReleaseId,
            ...transport.stats,
          };
        }
        const res = aggregateFederationFacetCounts(fedHandle.items, predicates, filter);
        const fedReleaseId =
          root.federation.releaseId ??
          fedHandle.items.map((it) => resolveReleaseId(it.lease.bundle, root.federation)).find((v) => v !== null) ??
          null;
        return { ...res, manifestId: root.federation.manifestId, release_id: fedReleaseId, ...transport.stats };
      } finally {
        fedHandle.release();
      }
    }
    const { bundle } = root.lease;
    try {
      if (effCollections !== undefined) {
        throw new HttpError(400, "collections parameter is only supported in federated mode");
      }
      const exactFilter = parseExactFilterArgs(body);
      const ffOpt = parseOptionalAlias(body, "facetFields", "facet_fields", "facetFields");
      const lpfOpt = parseOptionalAlias(body, "limitPerField", "limit_per_field", "limitPerField");
      const seOpt = parseOptionalAlias(body, "selfExcluding", "self_excluding", "selfExcluding");
      const baseFacetSpec = buildFacetSpec(exactFilter, ffOpt, lpfOpt, seOpt);
      let dateIntervals = null;
      try {
        dateIntervals = parseDateIntervalsParam(body);
      } catch (err) {
        if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
        throw err;
      }
      const canRoar = Boolean(bundle.roaringEngine || (bundle.filtersRoarAsset && wasm?.RoaringRangeHandle));
      const wantRoaringFacets =
        ffOpt.present ||
        lpfOpt.present ||
        seOpt.present ||
        exactFilter !== null ||
        countUnitOpt.present ||
        (!bundle.hasFacetSummary && canRoar);
      if (dateIntervals && (predicates !== null || filter !== null)) {
        throw new HttpError(501, "dateIntervals cannot yet be combined with approximate predicates/filter");
      }
      let eligibleDateBits = null;
      let roarFacetPre = null;
      if (wantRoaringFacets) {
        await ensureRoaringLoaded(bundle, transport, wasm);
        const { spec, countUnit } = applyPrimaryWindowFacet(bundle, baseFacetSpec);
        const roarFacetRes = await runRoaringFacets(bundle, spec, transport);
        roarFacetPre = { roarFacetRes, countUnit };
        if (dateIntervals) {
          const hasSpecFilter =
            (spec.filters && Object.keys(spec.filters).length > 0) ||
            (spec.filters_all && Object.keys(spec.filters_all).length > 0) ||
            (Array.isArray(spec.missing_filters) && spec.missing_filters.length > 0);
          if (hasSpecFilter) {
            const rf = await runRoaringFilter(bundle, spec, transport);
            if (rf.degraded) {
              throw new HttpError(503, "subrequest_budget_exhausted", null, {
                degradedReason: "subrequest_budget_exhausted",
              });
            }
            if (rf.emptyMatch) {
              eligibleDateBits = new Uint8Array(Math.ceil(bundle.numDocs / 8));
            } else {
              let deny = bundle.tombstoneCount > 0 ? bundle.tombstones : null;
              if (rf.denyBits) deny = mergeDenyMasks(deny, rf.denyBits, bundle.numDocs);
              eligibleDateBits = deny ? invertAllowToDenyBits(deny, bundle.numDocs) : null;
            }
          }
        }
      }
      let dateHistograms = null;
      if (dateIntervals) {
        if (!bundle.datePlaneAsset) {
          throw new HttpError(501, "dateIntervals histograms require an FSDT0001 dates plane");
        }
        const dtIdx = await ensureDatePlaneLoaded(bundle, transport);
        if (eligibleDateBits === null && bundle.tombstoneCount > 0 && bundle.tombstones) {
          eligibleDateBits = invertAllowToDenyBits(bundle.tombstones, bundle.numDocs);
        }
        dateHistograms = Object.create(null);
        for (const [df, iv] of Object.entries(dateIntervals)) {
          try {
            dateHistograms[df] = await computeDateHistogram(dtIdx, df, iv, eligibleDateBits, transport);
          } catch (err) {
            if (err instanceof PlaneInputError) throw new HttpError(400, err.message);
            if (err instanceof PlaneBudgetError) {
              throw new HttpError(503, err.message, null, { degradedReason: "subrequest_budget_exhausted" });
            }
            throw err;
          }
        }
      }
      if (roarFacetPre) {
        return {
          ...roarFacetPre.roarFacetRes,
          ...(dateHistograms ? { dateHistograms } : {}),
          countUnit: roarFacetPre.countUnit,
          bundleId: bundle.manifest.bundleId,
          release_id: resolveReleaseId(bundle),
          ...formatReleaseFields(bundle.releaseInfo),
          ...transport.stats,
        };
      }
      const res = computeFacetCountsForBundle(bundle, predicates, filter);
      return {
        ...res,
        ...(dateHistograms ? { dateHistograms } : {}),
        bundleId: bundle.manifest.bundleId,
        release_id: resolveReleaseId(bundle),
        ...formatReleaseFields(bundle.releaseInfo),
        ...transport.stats,
      };
    } finally {
      root.lease.release();
    }
  }

  async function executeSuggest(params, env, transport) {
    const root = await acquireRoot(env, transport);
    if (root.kind === "federation") {
      const selectedEntries = validateFederationCollectionsParam(params.collections, root.federation);
      const fedHandle = await acquireFederationBundles(selectedEntries, env, transport);
      try {
        const mergedDf = new Map();
        const perCol = Object.create(null);
        let anyAvailable = false;
        const availSorted = [];
        const colLimit = Math.min(Math.max(params.limit * 4, 32), 128);
        for (const { entry, lease } of fedHandle.items) {
          let res;
          if (lease.bundle.hasVocabSidecar && transport.remainingSubrequests() >= 2) {
            const vIdx = await ensureVocabSidecarLoaded(lease.bundle, transport);
            try {
              res = vIdx
                ? await suggestFromVocabSidecar(vIdx, params.rawQ, colLimit, transport)
                : suggestPrefixForBundle(lease.bundle, params.rawQ, colLimit);
            } catch (err) {
              if (err instanceof VocabBudgetError) {
                throw new HttpError(503, err.message, null, { degradedReason: "subrequest_budget_exhausted" });
              }
              throw err;
            }
          } else if (lease.bundle.hasVocabSidecar) {
            throw new HttpError(503, "FSFC0001 suggest exceeded subrequest budget", null, {
              degradedReason: "subrequest_budget_exhausted",
            });
          } else {
            res = suggestPrefixForBundle(lease.bundle, params.rawQ, colLimit);
          }
          perCol[entry.id] = {
            prefixAvailable: res.prefixAvailable,
            vocabSorted: res.vocabSorted,
            suggestSource: res.suggestSource,
          };
          if (res.prefixAvailable) {
            anyAvailable = true;
            availSorted.push(res.vocabSorted);
          }
          for (const s of res.suggestions) {
            mergedDf.set(s.term, (mergedDf.get(s.term) ?? 0) + s.df);
          }
        }
        const suggestions = Array.from(mergedDf.entries())
          .map(([term, df]) => ({ term, df }))
          .sort((a, b) => b.df - a.df || compareUtf8Strings(a.term, b.term))
          .slice(0, params.limit);
        const vocabSorted = availSorted.length > 0 && availSorted.every(Boolean);
        return {
          suggestions,
          prefixAvailable: anyAvailable,
          vocabSorted,
          suggestSource: !anyAvailable
            ? "unavailable"
            : vocabSorted
              ? "sorted_vocab"
              : "unsorted_vocab",
          collections: perCol,
          manifestId: root.federation.manifestId,
          ...transport.stats,
        };
      } finally {
        fedHandle.release();
      }
    }
    const { bundle } = root.lease;
    try {
      if (params.collections !== null) {
        throw new HttpError(400, "collections parameter is only supported in federated mode");
      }
      let res;
      if (bundle.hasVocabSidecar && transport.remainingSubrequests() >= 2) {
        const vIdx = await ensureVocabSidecarLoaded(bundle, transport);
        try {
          res = vIdx
            ? await suggestFromVocabSidecar(vIdx, params.rawQ, params.limit, transport)
            : suggestPrefixForBundle(bundle, params.rawQ, params.limit);
        } catch (err) {
          if (err instanceof VocabBudgetError) {
            throw new HttpError(503, err.message, null, { degradedReason: "subrequest_budget_exhausted" });
          }
          throw err;
        }
      } else if (bundle.hasVocabSidecar) {
        throw new HttpError(503, "FSFC0001 suggest exceeded subrequest budget", null, {
          degradedReason: "subrequest_budget_exhausted",
        });
      } else {
        res = suggestPrefixForBundle(bundle, params.rawQ, params.limit);
      }
      return {
        ...res,
        bundleId: bundle.manifest.bundleId,
        ...formatReleaseFields(bundle.releaseInfo),
        ...transport.stats,
      };
    } finally {
      root.lease.release();
    }
  }

  async function executeReadSection(args, env, transport) {
    if (Object.keys(args).length !== 1 || typeof args.url !== "string") {
      return { ok: false, error: "read_section requires a single url string" };
    }
    const parsed = parseReadSectionUrl(args.url);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    if (parsed.pathname === "/page" || parsed.pathname === "/passage") {
      return {
        ok: false,
        error: `${parsed.pathname} reader plane is unavailable on this Cloudflare Worker R2-Range bundle`,
      };
    }
    const { params } = parsed;
    if (!/^(?:0|[1-9]\d*)$/.test(params.id)) {
      return { ok: false, error: "Section not found" };
    }
    const docId = Number(params.id);
    if (!Number.isSafeInteger(docId) || docId < 0) {
      return { ok: false, error: "Section not found" };
    }
    const root = await acquireRoot(env, transport);
    if (root.kind === "federation") {
      if (!params.collection) {
        return { ok: false, error: "collection parameter is required for federated read_section" };
      }
      const entry = root.federation.byId.get(params.collection);
      if (!entry) {
        return { ok: false, error: `Unknown collection '${params.collection}'` };
      }
      const fedHandle = await acquireFederationBundles([entry], env, transport);
      try {
        const bundle = fedHandle.items[0].lease.bundle;
        return await hydrateReadSectionRecord(bundle, entry.id, params, docId, root.federation, env, transport);
      } finally {
        fedHandle.release();
      }
    }
    const { bundle } = root.lease;
    try {
      const singleCol = bundle.manifest?.collection ?? bundle.manifest?.bundleId ?? null;
      if (params.collection && params.collection !== singleCol) {
        return { ok: false, error: `Unknown collection '${params.collection}'` };
      }
      return await hydrateReadSectionRecord(bundle, params.collection ?? null, params, docId, null, env, transport);
    } finally {
      root.lease.release();
    }
  }

  async function hydrateReadSectionRecord(bundle, colName, params, docId, fed, env, transport) {
    const releaseId = resolveReleaseId(bundle, fed);
    const configVer =
      typeof bundle.manifest?.configVersion === "string" && bundle.manifest.configVersion.trim()
        ? bundle.manifest.configVersion.trim()
        : null;
    const allowedVersions = new Set([releaseId, configVer].filter(Boolean));
    if (allowedVersions.size === 0) {
      const bundleId =
        typeof bundle.manifest?.bundleId === "string" && bundle.manifest.bundleId.trim()
          ? bundle.manifest.bundleId.trim()
          : null;
      if (bundleId) allowedVersions.add(bundleId);
    }
    if (allowedVersions.size === 0 || !allowedVersions.has(params.configVersion)) {
      return { ok: false, error: "The archive configuration changed; search again" };
    }
    if (docId >= bundle.numDocs || (bundle.tombstones && isDocTombstoned(bundle.tombstones, docId))) {
      return { ok: false, error: "Section not found" };
    }
    if (!bundle.textMeta) {
      return { ok: false, error: "Text hydration plane (FSTX0001) is unavailable on this bundle" };
    }
    const policy = buildPolicyForBundle(bundle, env);
    const minHydBudget = bundle.textMeta.offsetEncoding === "paged_u64" ? 2 : 1;
    if (transport.remainingSubrequests() < minHydBudget) {
      return { ok: false, error: "subrequest_budget_exhausted" };
    }
    const hydrated = await hydrateDocTexts(bundle, transport, [docId], {
      ...policy,
      maxRequests: transport.remainingSubrequests(),
    });
    const rawText = hydrated[0];
    if (rawText === null || rawText === undefined) {
      return { ok: false, error: "subrequest_budget_exhausted" };
    }
    const headerPrefix =
      typeof bundle?.manifest?.structuredHeaderPrefix === "string" && bundle.manifest.structuredHeaderPrefix
        ? bundle.manifest.structuredHeaderPrefix
        : null;
    const envelope = parseStructuredHeaderEnvelope(rawText, headerPrefix);
    const bodyText = envelope.text ?? "";
    const sliced = sliceCodepoints(bodyText, SECTION_CHARS);
    const meta = envelope.metadata ?? null;
    const title =
      (typeof meta?.title === "string" && meta.title.trim() ? meta.title : null) ??
      envelope.externalId ??
      params.id;
    const sourceUrl = safePublicUrl(meta?.sourceUrl ?? meta?.source_url);
    const publisherUrl = safePublicUrl(meta?.listedOn ?? meta?.listed_on ?? meta?.publisherUrl ?? meta?.publisher_url);
    let out = {
      id: params.id,
      url: null,
      title,
      crumb: "Document",
      content: sliced.content,
      truncated: sliced.truncated,
      start_char: 0,
      source_url: sourceUrl,
      publisher_url: publisherUrl,
      release_id: releaseId,
      configVersion: params.configVersion,
      ...(colName ? { collection: colName } : {}),
    };
    if (bundle.pageOffsetsAsset && transport.remainingSubrequests() >= 2) {
      const pgIdx = await ensurePageOffsetsLoaded(bundle, transport);
      const [pgOffs] = await resolvePageOffsets(pgIdx, [docId], transport);
      if (pgOffs) {
        out = enrichSectionWithPageInfo(out, pgOffs, { startChar: 0, bodyText });
      }
    }
    if (bundle.externalIdsAsset && !envelope.externalId && transport.remainingSubrequests() >= 2) {
      const eIdx = await ensureExternalIdsLoaded(bundle, transport);
      const [extId] = await resolveExternalIds(eIdx, [docId], transport);
      if (extId) out = { ...out, externalId: extId };
    }
    return { ok: true, value: out };
  }

  return {
    dispose() {
      resolveHandler?.clearCache();
      graphHandler?.clearCache();
      ddkManifestCache = reuseMeta ? new WeakMap() : null;
      if (metaInFlight) {
        metaInFlight.clear();
      }
      if (!metaCache) return;
      for (const entry of metaCache.values()) {
        entry.evicted = true;
        if (entry.refs === 0) {
          freeBundle(entry.bundle);
        }
      }
      metaCache.clear();
    },
    cachedBundleCount() {
      return metaCache ? metaCache.size : 0;
    },
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const corsCfg = parseCorsConfig(env);
      const knownRoute =
        url.pathname === "/v1/health" ||
        url.pathname === "/v1/search" ||
        url.pathname === "/v1/resolve" ||
        url.pathname === "/v1/graph/neighbors" ||
        url.pathname === "/v1/graph/paths" ||
        url.pathname === "/v1/graph/macro" ||
        url.pathname === "/v1/facets" ||
        url.pathname === "/v1/suggest" ||
        url.pathname === "/mcp";
      const isDdkRoute =
        url.pathname === "/v1/resolve" ||
        url.pathname === "/v1/graph/neighbors" ||
        url.pathname === "/v1/graph/paths" ||
        url.pathname === "/v1/graph/macro";
      const allowForPath =
        url.pathname === "/v1/health"
          ? "GET"
          : url.pathname === "/v1/facets" || url.pathname === "/v1/suggest"
            ? "GET, POST"
            : "POST";
      if (knownRoute && request.method === "OPTIONS" && corsCfg.mode !== "disabled") {
        return applyCorsHeaders(new Response(null, { status: 204 }), request, corsCfg, true);
      }
      const finish = (resp) => applyCorsHeaders(resp, request, corsCfg, false);

      if (url.pathname === "/v1/health" && request.method !== "GET") {
        return finish(jsonResponse({ error: "Method not allowed" }, 405, { Allow: allowForPath }));
      }
      if (
        (url.pathname === "/v1/facets" || url.pathname === "/v1/suggest") &&
        request.method !== "GET" &&
        request.method !== "POST"
      ) {
        return finish(jsonResponse({ error: "Method not allowed" }, 405, { Allow: allowForPath }));
      }
      if (
        (url.pathname === "/v1/search" || isDdkRoute || url.pathname === "/mcp") &&
        request.method !== "POST"
      ) {
        return finish(jsonResponse({ error: "Method not allowed" }, 405, { Allow: allowForPath }));
      }
      if (!knownRoute) {
        return finish(jsonResponse({ error: "Not found" }, 404));
      }

      if (url.pathname !== "/v1/health") {
        const limited = await checkRateLimit(request, env);
        if (limited) return finish(limited);
      }

      try {
        let _transport = null;
        const getTransport = () => (_transport ??= makeTransport(env, ctx, wasm));
        if (url.pathname === "/v1/health") {
          const transport = getTransport();
          const root = await acquireRoot(env, transport);
          if (root.kind === "federation") {
            const incOptInRaw = url.searchParams.get("includeOptIn");
            const includeOptIn = incOptInRaw === "true" || incOptInRaw === "1";
            const colParam = url.searchParams.get("collections");
            const rawCols =
              colParam !== null && colParam.trim() !== ""
                ? colParam.trim() === "all"
                  ? "all"
                  : colParam.split(",").map((s) => s.trim()).filter(Boolean)
                : undefined;
            const selected = validateFederationCollectionsParam(rawCols, root.federation, { includeOptIn });
            const fedHandle = await acquireFederationBundles(selected, env, transport);
            try {
              const payload = formatFederationHealth(root.federation, fedHandle.items, transport, env, true);
              logJson("info", "health.ok", {
                mode: "federated",
                manifestId: payload.manifestId,
                collections: payload.collections.length,
                subrequests: transport.stats.subrequests,
              });
              return finish(jsonResponse(payload));
            } finally {
              fedHandle.release();
            }
          }
          const { bundle } = root.lease;
          try {
            const capabilities = buildCapabilitiesForBundles([bundle], wasm, env);
            const payload = {
              status: "ok",
              runtime: "cloudflare-worker-r2-range",
              bundleId: bundle.manifest.bundleId,
              release_id: resolveReleaseId(bundle),
              ...formatReleaseFields(bundle.releaseInfo),
              numDocs: bundle.numDocs,
              hasDense: Boolean(bundle.ivfMeta),
              hasSparse: Boolean(bundle.sparseMeta),
              hasExactKeys: Boolean(bundle.hasExactKeys),
              hasRoaringFilters: Boolean(bundle.hasRoaringFilters),
              hasGroupIds: Boolean(bundle.hasGroupIds),
              sparseLeg: bundle.sparseKind,
              sparseKind: bundle.sparseKind,
              tokenizer: bundle.sparseTokenizer,
              vocabSize: bundle.sparseMeta?.vocabSize ?? null,
              hasFacetSummary: bundle.hasFacetSummary,
              tombstoneCount: bundle.tombstoneCount,
              vocabSorted: getBundleVocabSorted(bundle),
              uxQueryEnabled: bundleHasUxQuery(bundle),
              prefixAvailable: bundleHasPrefixAvailable(bundle),
              suggestAvailable: bundleHasPrefixAvailable(bundle) || Boolean(bundle.hasVocabSidecar),
              hasDateU16: Boolean(bundle.hasDateU16),
              hasDatePlane: Boolean(bundle.hasDatePlane),
              hasPageOffsets: Boolean(bundle.hasPageOffsets),
              hasExternalIds: Boolean(bundle.hasExternalIds),
              hasVocabSidecar: Boolean(bundle.hasVocabSidecar),
              autoEmbedEnabled: envBool(env.ENABLE_WORKERS_AI_EMBED, false),
              wasmEnabled: Boolean(wasm),
              ddkExactResolve: capabilities.ddkExactResolve,
              ddkGraph: capabilities.ddkGraph,
              ...(capabilities.hasMacroAtlas ? { hasMacroAtlas: true } : {}),
              ...(capabilities.enclavePrivateBlocked ? { enclavePrivateBlocked: true } : {}),
              subrequestBudget: transport.maxSubrequests,
              pageCacheEnabled: transport.enablePageCache,
              queryCacheEnabled: envBool(env.ENABLE_QUERY_CACHE, false),
              capabilities,
              ...transport.stats,
            };
            logJson("info", "health.ok", {
              bundleId: payload.bundleId,
              subrequests: transport.stats.subrequests,
            });
            return finish(jsonResponse(payload));
          } finally {
            root.lease.release();
          }
        }

        if (url.pathname === "/v1/suggest") {
          let suggestParams = parseSuggestParams(request, url);
          if (suggestParams.needsBody) {
            const body = await readOptionalBoundedJson(request, MAX_REQUEST_BYTES);
            suggestParams = validateSuggestBody(body);
          } else if (
            suggestParams.rawQ.length > WORKER_SUGGEST_MAX_QUERY_CHARS ||
            hasControlChars(suggestParams.rawQ)
          ) {
            throw new HttpError(
              400,
              `q must be <= ${WORKER_SUGGEST_MAX_QUERY_CHARS} chars without control characters`,
            );
          }
          const suggestRes = await executeSuggest(suggestParams, env, getTransport());
          return finish(jsonResponse(suggestRes));
        }

        if (url.pathname === "/v1/facets") {
          let facetBody = {};
          if (request.method === "POST") {
            facetBody = await readOptionalBoundedJson(request, MAX_REQUEST_BYTES);
          } else {
            const singleCol = url.searchParams.get("collection");
            const colParam = url.searchParams.get("collections");
            if (singleCol !== null && singleCol.trim() !== "") {
              facetBody.collection = singleCol.trim();
            }
            if (colParam !== null && colParam.trim() !== "") {
              facetBody.collections =
                colParam.trim() === "all"
                  ? "all"
                  : colParam
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean);
            }
            const hasCuCamel = url.searchParams.has("countUnit");
            const hasCuSnake = url.searchParams.has("count_unit");
            if (hasCuCamel && hasCuSnake) {
              throw new HttpError(400, "Specify either countUnit or count_unit, not both");
            }
            const cuParam = hasCuCamel
              ? url.searchParams.get("countUnit")
              : hasCuSnake
                ? url.searchParams.get("count_unit")
                : null;
            if (cuParam !== null && cuParam.trim() !== "") {
              facetBody.countUnit = cuParam.trim();
            }
          }
          const facetRes = await executeFacets(facetBody, env, getTransport());
          return finish(jsonResponse(facetRes));
        }

        if (url.pathname === "/v1/search") {
          const body = await readBoundedJson(request, MAX_REQUEST_BYTES);
          if (!isPlainObject(body)) {
            throw new HttpError(400, "Request body must be a JSON object");
          }
          const { response: result, telemetry } = await executeSearch(body, env, getTransport(), ctx);
          if (result.hits.length === 0) {
            emitZeroResultTelemetry(env, ctx, {
              event: "search.zero_results",
              query: scrubQueryForTelemetry(telemetry.query),
              mode: telemetry.mode,
              endpoint: "/v1/search",
              reason: telemetry.reason,
              filterActive: telemetry.filterActive,
              packId: telemetry.packIds.join(","),
              subrequests: result.meta.subrequests,
            });
          }
          logJson("info", "search.ok", {
            mode: result.meta.mode,
            hits: result.hits.length,
            subrequests: result.meta.subrequests,
            bytesRead: result.meta.bytesRead,
          });
          return finish(jsonResponse(result));
        }

        if (url.pathname === "/v1/resolve") {
          return finish(await handleDdkRoute("/v1/resolve", request, env, ctx));
        }

        if (
          url.pathname === "/v1/graph/neighbors" ||
          url.pathname === "/v1/graph/paths" ||
          url.pathname === "/v1/graph/macro"
        ) {
          return finish(await handleDdkRoute(url.pathname, request, env, ctx));
        }

        // POST /mcp (JSON-RPC 2.0)
        let rpc;
        try {
          rpc = await readBoundedJson(request, MAX_REQUEST_BYTES);
        } catch (err) {
          if (err instanceof HttpError && err.status === 413) {
            return finish(rpcError(null, -32600, "Request body exceeds maximum size", 413));
          }
          return finish(rpcError(null, -32700, "Parse error"));
        }
        if (!isPlainObject(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
          return finish(rpcError(rpc?.id ?? null, -32600, "Invalid Request"));
        }
        const isNotification = !Object.prototype.hasOwnProperty.call(rpc, "id");
        if (isNotification || rpc.method === "notifications/initialized") {
          return finish(new Response(null, { status: 202 }));
        }
        if (rpc.method === "initialize") {
          return finish(
            jsonResponse({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "fast-search-r2-range", version: "0.1.0" },
              },
            }),
          );
        }
        if (rpc.method === "ping") {
          return finish(
            jsonResponse({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {},
            }),
          );
        }
        if (rpc.method === "tools/list") {
          const ddkFlags = getDdkEnvFlags(wasm, env);
          let macroAtlasEnabled = ddkFlags.ddkMacroAtlas;
          if (!ddkFlags.macroAtlasEnvBlocked && (env?.ROW_SEARCH_BUCKET ?? env?.SEARCH_BUCKET)?.get) {
            try {
              const bm = await loadBundleMacroCtx(env, getTransport(), null);
              if (bm.enclavePrivateBlocked) {
                macroAtlasEnabled = false;
              } else if (!macroAtlasEnabled && bm.hasPublicMacro) {
                macroAtlasEnabled = true;
              }
            } catch {
              // Fail closed: never advertise macro tools when bundle metadata fails strict validation.
              macroAtlasEnabled = false;
            }
          }
          return finish(
            jsonResponse({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "docs_health",
                    description: "Returns R2-Range bundle health, sparse leg, capability flags, release_id, and budget settings.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        includeOptIn: { type: "boolean" },
                        collections: {
                          oneOf: [
                            { type: "string", enum: ["all"] },
                            { type: "array", items: { type: "string" } },
                          ],
                        },
                      },
                    },
                  },
                  {
                    name: "search_docs",
                    description:
                      "Runs exact identifier, lexical, dense, or hybrid R2-Range search with optional exact Roaring or FacetSummary filtering.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        query: { type: "string" },
                        identifier: { type: "string" },
                        identifierScope: { type: "string" },
                        scope: { type: "string" },
                        queryVector: { type: "array", items: { type: "number" } },
                        queryVectors: {
                          type: "object",
                          additionalProperties: { type: "array", items: { type: "number" } },
                        },
                        collections: {
                          oneOf: [
                            { type: "string", enum: ["all"] },
                            { type: "array", items: { type: "string" } },
                          ],
                        },
                        filters: { type: "object" },
                        filters_all: { type: "object" },
                        missing_filters: { type: "array", items: { type: "string" } },
                        include_descendants: { type: "boolean" },
                        collapseGroups: { type: "boolean" },
                        groupSupportLambda: { type: "number", minimum: 0, maximum: MAX_GROUP_SUPPORT_LAMBDA },
                        groupCollapseStage: { type: "string", enum: ["window_rollup", "edition_collapse"] },
                        verifyQuotedPhrases: { type: "boolean" },
                        verify_quoted_phrases: { type: "boolean" },
                        topK: { type: "integer" },
                        limit: { type: "integer" },
                        offset: { type: "integer", minimum: 0, maximum: 99 },
                        cursor: { type: "string" },
                        mode: { type: "string", enum: ["lexical", "sparse", "dense", "hybrid"] },
                        syncMode: { type: "string", enum: ["auto", "raw", "hodge"] },
                        fusionMethod: { type: "string", enum: ["tmm_cc", "rrf"] },
                        sizePriorGamma: {
                          oneOf: [{ type: "string", enum: ["auto"] }, { type: "number", minimum: 0, maximum: 1 }],
                        },
                        minRawCosine: { type: "number", minimum: -1, maximum: 1 },
                        filter: { type: "object" },
                        hydrateText: { type: "boolean" },
                        includeSnippets: { type: "boolean" },
                        highlight: { type: "boolean" },
                        snippetChars: { type: "integer", minimum: 1, maximum: 4096 },
                        includeFacetCounts: { type: "boolean" },
                        prefix: { type: "boolean" },
                        prefixLastToken: { type: "boolean" },
                        typoMode: { type: "string", enum: ["suggest", "off", "rewrite"] },
                        exclude: {
                          type: "array",
                          maxItems: MAX_EXCLUDE_TERMS,
                          items: { type: "string", maxLength: MAX_EXCLUDE_TERM_CHARS },
                        },
                        recencyDecay: {
                          type: "object",
                          properties: {
                            beta: { type: "number", minimum: 0, maximum: 1 },
                            halfLifeDays: { type: "number", exclusiveMinimum: 0 },
                            referenceDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
                          },
                          required: ["beta", "halfLifeDays"],
                        },
                      },
                    },
                  },
                  {
                    name: "read_section",
                    title: "Read a cited page, passage, or document section",
                    description:
                      "Open a section URL returned by search_docs verbatim, bounded to 16,000 characters with server-side citation checks.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        url: {
                          type: "string",
                          description: "Section URL returned by search_docs, passed verbatim.",
                        },
                      },
                      required: ["url"],
                      additionalProperties: false,
                    },
                  },
                  ...buildDdkMcpTools(wasm, env, { macroAtlasEnabled }),
                ],
              },
            }),
          );
        }
        if (rpc.method === "tools/call") {
          if (!isPlainObject(rpc.params) || typeof rpc.params.name !== "string") {
            return finish(rpcError(rpc.id, -32602, "Invalid params"));
          }
          const name = rpc.params.name;
          const args = rpc.params.arguments === undefined ? {} : rpc.params.arguments;
          if (!isPlainObject(args)) {
            return finish(rpcError(rpc.id, -32602, "Tool arguments must be a JSON object"));
          }
          if (name === "docs_health") {
            try {
              const transport = getTransport();
              const root = await acquireRoot(env, transport);
              if (root.kind === "federation") {
                if (args.includeOptIn !== undefined && typeof args.includeOptIn !== "boolean") {
                  return finish(rpcError(rpc.id, -32602, "includeOptIn must be a boolean"));
                }
                const includeOptIn = args.includeOptIn === true;
                const selected = validateFederationCollectionsParam(args.collections, root.federation, {
                  includeOptIn,
                });
                const fedHandle = await acquireFederationBundles(selected, env, transport);
                try {
                  return finish(
                    jsonResponse({
                      jsonrpc: "2.0",
                      id: rpc.id,
                      result: {
                        content: [
                          {
                            type: "text",
                            text: JSON.stringify(
                              formatFederationHealth(root.federation, fedHandle.items, transport, env, false),
                            ),
                          },
                        ],
                      },
                    }),
                  );
                } finally {
                  fedHandle.release();
                }
              }
              const { bundle } = root.lease;
              try {
                const capabilities = buildCapabilitiesForBundles([bundle], wasm, env);
                return finish(
                  jsonResponse({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify({
                            status: "ok",
                            bundleId: bundle.manifest.bundleId,
                            release_id: resolveReleaseId(bundle),
                            ...formatReleaseFields(bundle.releaseInfo),
                            numDocs: bundle.numDocs,
                            hasDense: Boolean(bundle.ivfMeta),
                            hasSparse: Boolean(bundle.sparseMeta),
                            hasExactKeys: Boolean(bundle.hasExactKeys),
                            hasRoaringFilters: Boolean(bundle.hasRoaringFilters),
                            hasGroupIds: Boolean(bundle.hasGroupIds),
                            sparseLeg: bundle.sparseKind,
                            sparseKind: bundle.sparseKind,
                            tokenizer: bundle.sparseTokenizer,
                            vocabSize: bundle.sparseMeta?.vocabSize ?? null,
                            hasFacetSummary: bundle.hasFacetSummary,
                            tombstoneCount: bundle.tombstoneCount,
                            vocabSorted: getBundleVocabSorted(bundle),
                            uxQueryEnabled: bundleHasUxQuery(bundle),
                            prefixAvailable: bundleHasPrefixAvailable(bundle),
                            suggestAvailable: bundleHasPrefixAvailable(bundle) || Boolean(bundle.hasVocabSidecar),
                            hasDateU16: Boolean(bundle.hasDateU16),
                            hasDatePlane: Boolean(bundle.hasDatePlane),
                            hasPageOffsets: Boolean(bundle.hasPageOffsets),
                            hasExternalIds: Boolean(bundle.hasExternalIds),
                            hasVocabSidecar: Boolean(bundle.hasVocabSidecar),
                            autoEmbedEnabled: envBool(env.ENABLE_WORKERS_AI_EMBED, false),
                            ddkExactResolve: capabilities.ddkExactResolve,
                            ddkGraph: capabilities.ddkGraph,
                            ...(capabilities.hasMacroAtlas ? { hasMacroAtlas: true } : {}),
                            ...(capabilities.enclavePrivateBlocked ? { enclavePrivateBlocked: true } : {}),
                            capabilities,
                          }),
                        },
                      ],
                    },
                  }),
                );
              } finally {
                root.lease.release();
              }
            } catch (err) {
              if (err instanceof HttpError && err.status === 400) {
                return finish(rpcError(rpc.id, -32602, err.publicMessage));
              }
              const msg = err instanceof Error ? err.message : String(err);
              logJson("error", "mcp.health_failed", { error: msg });
              return finish(rpcError(rpc.id, -32603, "Internal server error"));
            }
          }
          if (name === "search_docs") {
            try {
              const { response: result, telemetry } = await executeSearch(args, env, getTransport(), ctx);
              if (result.hits.length === 0) {
                emitZeroResultTelemetry(env, ctx, {
                  event: "search.zero_results",
                  query: scrubQueryForTelemetry(telemetry.query),
                  mode: telemetry.mode,
                  endpoint: "/mcp",
                  reason: telemetry.reason,
                  filterActive: telemetry.filterActive,
                  packId: telemetry.packIds.join(","),
                  subrequests: result.meta.subrequests,
                });
              }
              return finish(
                jsonResponse({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: JSON.stringify(result) }],
                  },
                }),
              );
            } catch (err) {
              if (err instanceof HttpError && err.status === 400) {
                return finish(rpcError(rpc.id, -32602, err.publicMessage));
              }
              if (err instanceof HttpError && err.status === 409) {
                return finish(rpcError(rpc.id, -32009, err.publicMessage));
              }
              if (err instanceof HttpError && err.status === 503) {
                return finish(rpcError(rpc.id, -32003, err.publicMessage));
              }
              if (err instanceof HttpError && err.status === 501) {
                return finish(
                  jsonResponse({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      content: [{ type: "text", text: err.publicMessage }],
                      isError: true,
                    },
                  }),
                );
              }
              const msg = err instanceof Error ? err.message : String(err);
              logJson("error", "mcp.search_failed", { error: msg });
              return finish(rpcError(rpc.id, -32603, "Internal server error"));
            }
          }
          if (name === "read_section") {
            try {
              const sec = await executeReadSection(args, env, getTransport());
              if (!sec.ok) {
                return finish(
                  jsonResponse({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      content: [{ type: "text", text: sec.error }],
                      isError: true,
                    },
                  }),
                );
              }
              sec.value.url = args.url;
              return finish(
                jsonResponse({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: JSON.stringify(sec.value) }],
                    isError: false,
                  },
                }),
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              logJson("error", "mcp.read_section_failed", { error: msg });
              return finish(rpcError(rpc.id, -32603, "Internal server error"));
            }
          }
          if (Object.prototype.hasOwnProperty.call(DDK_MCP_TOOL_ROUTES, name)) {
            const ddkFlags = getDdkEnvFlags(wasm, env);
            const isMacroTool =
              name === "graph_macro_scan" || name === "graph_macro_hotspots";
            if (isMacroTool && ddkFlags.macroAtlasEnvBlocked) {
              return finish(
                jsonResponse({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify(
                          makeDdkEnvelope(
                            403,
                            "disclosure_refused",
                            "unsupported",
                            `Refusing MACRO_ATLAS_AUDIENCE_SCOPE='${ddkFlags.macroAtlasScope}' in public context.`,
                          ),
                        ),
                      },
                    ],
                    isError: true,
                  },
                }),
              );
            }
            let enabled =
              name === "resolve_entity"
                ? ddkFlags.ddkExactResolve
                : isMacroTool
                  ? ddkFlags.ddkMacroAtlas
                  : ddkFlags.ddkGraphEnv;
            let preloadedMacroCtx = null;
            if (isMacroTool && (env?.ROW_SEARCH_BUCKET ?? env?.SEARCH_BUCKET)?.get) {
              try {
                preloadedMacroCtx = await loadBundleMacroCtx(
                  env,
                  getTransport(),
                  args.collection ?? args.catalog ?? null,
                );
              } catch (err) {
                const isWire =
                  err && typeof err.toEnvelope === "function" && Number.isInteger(err.status);
                const status = isWire
                  ? err.status
                  : err instanceof HttpError
                    ? err.status
                    : 503;
                const envelope = isWire
                  ? err.toEnvelope()
                  : makeDdkEnvelope(
                      status,
                      status === 403
                        ? "disclosure_refused"
                        : status === 404
                          ? "search_not_indexed"
                          : "search_unavailable",
                      status === 403 ? "unsupported" : status === 404 ? "missing" : "broken",
                      err instanceof HttpError
                        ? err.publicMessage
                        : "Bundle manifest failed strict validation.",
                    );
                return finish(
                  jsonResponse({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify(envelope),
                        },
                      ],
                      isError: true,
                    },
                  }),
                );
              }
              if (preloadedMacroCtx.enclavePrivateBlocked) {
                return finish(
                  jsonResponse({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify(
                            makeDdkEnvelope(
                              403,
                              "disclosure_refused",
                              "unsupported",
                              preloadedMacroCtx.blockReason,
                            ),
                          ),
                        },
                      ],
                      isError: true,
                    },
                  }),
                );
              }
              if (!enabled && preloadedMacroCtx.hasPublicMacro) {
                enabled = true;
              }
            }
            if (!enabled) {
              return finish(
                rpcError(rpc.id, -32602, `MCP tool '${name}' is not configured on this worker`),
              );
            }
            if (isMacroTool) {
              for (const argKey of Object.keys(args)) {
                if (!MACRO_MCP_ALLOWED_ARGS.has(argKey)) {
                  return finish(
                    rpcError(rpc.id, -32602, `Unsupported ${name} parameter: ${argKey}`),
                  );
                }
              }
            }
            const routePath = DDK_MCP_TOOL_ROUTES[name];
            const toolBody = isMacroTool
              ? {
                  ...args,
                  mode: name === "graph_macro_hotspots" ? "hotspots" : "scan",
                }
              : args;
            try {
              const ddkReq = new Request(new URL(routePath, request.url).toString(), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(toolBody),
              });
              const resp = await handleDdkRoute(
                routePath,
                ddkReq,
                env,
                ctx,
                isMacroTool && preloadedMacroCtx ? { preloadedMacroCtx } : undefined,
              );
              const rawText = await resp.text();
              const text =
                isMacroTool && resp.status === 200
                  ? capMacroMcpPayload(rawText)
                  : rawText;
              return finish(
                jsonResponse({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text }],
                    isError: resp.status !== 200,
                  },
                }),
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              logJson("error", "mcp.ddk_tool_failed", { tool: name, error: msg });
              return finish(rpcError(rpc.id, -32603, "Internal server error"));
            }
          }
          return finish(rpcError(rpc.id, -32602, `Unknown MCP tool '${name}'`));
        }
        return finish(rpcError(rpc.id, -32601, `Method not found: ${rpc.method}`));
      } catch (err) {
        if (err instanceof HttpError) {
          const extra = err.allow ? { Allow: err.allow } : null;
          const body = err.extraBody ? { error: err.publicMessage, ...err.extraBody } : { error: err.publicMessage };
          return finish(jsonResponse(body, err.status, extra));
        }
        const message = err instanceof Error ? err.message : String(err);
        logJson("error", "request.failed", { path: url.pathname, error: message });
        if (url.pathname === "/mcp") {
          return finish(rpcError(null, -32603, "Internal server error"));
        }
        return finish(jsonResponse({ error: "Internal server error" }, 500));
      }
    },
  };
}

// Stateless default export (zero mutable module-level state).
export default {
  async fetch(request, env, ctx) {
    return createWorkerHandler({ reuseMeta: false }).fetch(request, env, ctx);
  },
};
