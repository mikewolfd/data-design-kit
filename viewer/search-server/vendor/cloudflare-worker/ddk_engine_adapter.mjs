/**
 * Pure ESM DDK `SearchGraphWorkerEngine` bridge matching
 * `ddk-w1b-viewer/viewer/search-server/serve.ts` verbatim.
 *
 * Exposes static `capabilities: readonly string[]`, exact 4-argument v2 methods
 * (`searchV2`, `facets`, `resolve`, `graphNeighbors`, `graphPaths`), and legacy
 * 5-argument `search(bucket, folder, words, limit, ctx): Promise<string[]>`.
 *
 * Strictly zero cross-request shared `fetch()` / R2 `Promise`s (`IoContext` safe).
 * Enforces bounded meta LRU (`maxMetaEntries = 12`) for content-addressed manifests
 * (`${catalogName}/${digest}/{exact,graph,range}_manifest.json`), parses `DDKMETA:`
 * headers for zero-extra-GET `metadata` passthrough, and routes Plane 2 multi-shard
 * `table.shards[].index` layouts directly.
 */

import {
  DEFAULT_MAX_BRIDGE_BYTES,
  DEFAULT_MAX_RANGE_BYTES,
  DEFAULT_MAX_SUBREQUESTS,
  R2RangeTransport,
} from "./r2_range_transport.mjs";
import { createGraphHandler } from "./graph_routes.mjs";
import { parseStrictJsonBytes } from "./strict_json.mjs";
import {
  DDK_SCHEMA_VERSION,
  DEFAULT_MAX_META_ENTRIES,
  DdkWireError,
  canonicalEncodeKey,
  createBoundedMetaLru,
  createResolveHandler,
  ddkErrorResponse,
  exactKeyShardId,
  selectLookupIndex,
} from "./resolve_routes.mjs";

export const DDK_META_HEADER_PREFIX = "\x1eDDKMETA:";

function buildDefaultCapabilities(supportsDateRange) {
  return Object.freeze([
    "sparse",
    "hybrid",
    "facets",
    ...(supportsDateRange ? ["dates"] : []),
    "cursors",
    "exact_resolve",
    "graph_neighbors",
    "graph_paths",
  ]);
}

export const DEFAULT_ENGINE_CAPABILITIES = buildDefaultCapabilities(false);

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Extracts compact DDK JSON header metadata from a `DDKMETA:`-prefixed text string.
 */
export function parseDdkMetaEnvelope(rawText, prefix = DDK_META_HEADER_PREFIX) {
  if (typeof rawText !== "string" || !prefix || !rawText.startsWith(prefix)) {
    return { bodyText: typeof rawText === "string" ? rawText : "", envelope: null };
  }
  const nlIdx = rawText.indexOf("\n", prefix.length);
  if (nlIdx < 0) {
    return { bodyText: "", envelope: null };
  }
  try {
    const parsed = JSON.parse(rawText.slice(prefix.length, nlIdx));
    if (!isPlainObject(parsed)) {
      return { bodyText: rawText.slice(nlIdx + 1), envelope: null };
    }
    return { bodyText: rawText.slice(nlIdx + 1), envelope: parsed };
  } catch {
    return { bodyText: rawText.slice(nlIdx + 1), envelope: null };
  }
}

function unescapeHtmlEntities(str) {
  return str.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, ent) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "quot") return '"';
    if (low === "apos") return "'";
    if (low.startsWith("#x")) return String.fromCodePoint(parseInt(low.slice(2), 16));
    if (low.startsWith("#")) return String.fromCodePoint(parseInt(low.slice(1), 10));
    return match;
  });
}

function extractRelativeSpansFromMarkedHtml(markedHtml, targetText) {
  if (typeof markedHtml !== "string" || !markedHtml.includes("<mark>")) return null;
  const spans = [];
  let plain = "";
  let pos = 0;
  while (pos < markedHtml.length) {
    const openIdx = markedHtml.indexOf("<mark>", pos);
    if (openIdx < 0) {
      plain += unescapeHtmlEntities(markedHtml.slice(pos));
      break;
    }
    if (openIdx > pos) {
      plain += unescapeHtmlEntities(markedHtml.slice(pos, openIdx));
    }
    const closeIdx = markedHtml.indexOf("</mark>", openIdx + 6);
    if (closeIdx < 0) return null;
    const start = plain.length;
    plain += unescapeHtmlEntities(markedHtml.slice(openIdx + 6, closeIdx));
    const end = plain.length;
    if (end > start) spans.push([start, end]);
    pos = closeIdx + 7;
  }
  return plain === targetText ? spans : null;
}

function buildSnippet(bodyText, query) {
  if (typeof bodyText !== "string" || !bodyText) return null;
  const maxChars = 240;
  const text = bodyText.length > maxChars ? bodyText.slice(0, maxChars) : bodyText;
  const spans = [];
  const lower = text.toLowerCase();
  const terms = String(query || "")
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) spans.push([idx, idx + term.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  return { text, spans };
}

function normalizeSnippet(rawSnippet, bodyText, query) {
  if (!isPlainObject(rawSnippet) || typeof rawSnippet.text !== "string") {
    return buildSnippet(bodyText, query);
  }
  const text = rawSnippet.text;
  const len = text.length;
  const rawSpans = Array.isArray(rawSnippet.spans) ? rawSnippet.spans : [];

  // Fast path: already normalized [start, end] pairs within [0, len].
  if (rawSpans.length === 0) {
    return { text, spans: [] };
  }
  if (Array.isArray(rawSpans[0])) {
    const pairs = [];
    for (const sp of rawSpans) {
      if (!Array.isArray(sp) || sp.length < 2) continue;
      const s = Math.max(0, Math.min(len, Math.trunc(Number(sp[0]))));
      const e = Math.max(0, Math.min(len, Math.trunc(Number(sp[1]))));
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) pairs.push([s, e]);
    }
    return { text, spans: pairs };
  }

  // Exact relative spans from worker.mjs `markedHtml` (`renderMarkedHtml`).
  const fromMarked = extractRelativeSpansFromMarkedHtml(rawSnippet.markedHtml, text);
  if (fromMarked !== null) {
    return { text, spans: fromMarked };
  }

  // Translate doc-absolute `{ utf16Start, utf16End }` objects relative to snippet window.
  const snipStart =
    typeof bodyText === "string" && text.length > 0 ? bodyText.indexOf(text) : -1;
  const offset = snipStart >= 0 ? snipStart : 0;
  const pairs = [];
  for (const sp of rawSpans) {
    if (!isPlainObject(sp)) continue;
    const rawS = Number(sp.utf16Start ?? sp.start);
    const rawE = Number(sp.utf16End ?? sp.end);
    if (!Number.isFinite(rawS) || !Number.isFinite(rawE)) continue;
    const s = Math.max(0, Math.min(len, Math.trunc(rawS - offset)));
    const e = Math.max(0, Math.min(len, Math.trunc(rawE - offset)));
    if (e > s) pairs.push([s, e]);
  }
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { text, spans: pairs };
}

function formatV2SearchRowWithMatchText(hit, fallbackDataset, query) {
  const rawMeta = isPlainObject(hit.metadata) ? hit.metadata : null;
  const rawText = typeof hit.text === "string" ? hit.text : "";
  const parsed = rawMeta ? { bodyText: rawText, envelope: rawMeta } : parseDdkMetaEnvelope(rawText);
  const env = parsed.envelope || {};
  const nestedMeta = isPlainObject(env.metadata)
    ? env.metadata
    : rawMeta && !("key" in rawMeta && "facets" in rawMeta)
      ? rawMeta
      : {};
  const facets = isPlainObject(env.facets) ? env.facets : {};
  const snippet = normalizeSnippet(hit.snippet, parsed.bodyText, query);

  const dateVal =
    typeof env.date === "string" && env.date.length > 0
      ? env.date
      : typeof hit.date === "string" && hit.date.length > 0
        ? hit.date
        : undefined;
  const linkVal =
    typeof env.link === "string" && env.link.length > 0
      ? env.link
      : typeof hit.link === "string" && hit.link.length > 0
        ? hit.link
        : undefined;

  const row = {
    dataset: hit.dataset || hit.collection || fallbackDataset || "",
    key: Array.isArray(env.key) ? env.key : hit.externalId ? [hit.externalId] : [],
    title: typeof env.title === "string" ? env.title : hit.title || "",
    ...(dateVal !== undefined ? { date: dateVal } : {}),
    ...(linkVal !== undefined ? { link: linkVal } : {}),
    ...(typeof hit.match_page === "number" ? { match_page: hit.match_page } : {}),
    ...(typeof hit.page_count === "number" ? { page_count: hit.page_count } : {}),
    ...(typeof hit.passage_at === "number" ? { passage_at: hit.passage_at } : {}),
    ...(typeof hit.match_page_end === "number" ? { match_page_end: hit.match_page_end } : {}),
    score: typeof hit.score === "number" ? hit.score : 0,
    snippet,
    facets,
    metadata: nestedMeta,
  };
  const matchText = [
    ...(Array.isArray(row.key) ? row.key.map(String) : []),
    row.title,
    parsed.bodyText || snippet?.text || "",
    typeof env.spellings === "string" ? env.spellings : "",
    typeof hit.spellings === "string" ? hit.spellings : "",
  ].join(" ");
  return { row, matchText };
}

function formatLegacyHitRow(hit) {
  const rawMeta = isPlainObject(hit?.metadata) ? hit.metadata : null;
  const rawText = typeof hit?.text === "string" ? hit.text : "";
  if (rawMeta && ("key" in rawMeta || "title" in rawMeta || "facets" in rawMeta)) {
    const key = Array.isArray(rawMeta.key)
      ? rawMeta.key
      : hit.externalId
        ? [hit.externalId]
        : [];
    const title = typeof rawMeta.title === "string" ? rawMeta.title : "";
    const date = typeof rawMeta.date === "string" ? rawMeta.date : rawMeta.date ?? "";
    const link = typeof rawMeta.link === "string" ? rawMeta.link : rawMeta.link ?? "";
    return JSON.stringify([key, title, rawText, date || "", link || "", ""]);
  }
  if (rawText.startsWith(DDK_META_HEADER_PREFIX)) {
    const { bodyText, envelope } = parseDdkMetaEnvelope(rawText);
    if (envelope) {
      const key = Array.isArray(envelope.key)
        ? envelope.key
        : hit.externalId
          ? [hit.externalId]
          : [];
      const title = typeof envelope.title === "string" ? envelope.title : "";
      const date = typeof envelope.date === "string" ? envelope.date : envelope.date ?? "";
      const link = typeof envelope.link === "string" ? envelope.link : envelope.link ?? "";
      return JSON.stringify([key, title, bodyText, date || "", link || "", ""]);
    }
    return bodyText;
  }
  return rawText;
}

function extractVectorSpaces(catalogManifest) {
  const out = {};
  const searchTables = catalogManifest?.planes?.search || [];
  for (const t of searchTables) {
    if (t.dataset && isPlainObject(t.vectorSpace)) {
      out[t.dataset] = {
        vectorSpaceId: t.vectorSpace.vectorSpaceId,
        dim: t.vectorSpace.dim,
        metric: t.vectorSpace.metric,
      };
    }
  }
  return out;
}

function l2NormalizeVector(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new DdkWireError(503, "search_unavailable", "broken", "Query embedding has zero norm.");
  }
  return vec.map((v) => v / norm);
}

function normalizeFacetBuckets(raw) {
  const out = {};
  if (isPlainObject(raw.fields)) {
    for (const [field, entry] of Object.entries(raw.fields)) {
      if (Array.isArray(entry?.values)) {
        out[field] = entry.values.map((v) => ({
          value: String(v.value ?? ""),
          count: Number(v.count ?? 0),
        }));
      } else if (Array.isArray(entry)) {
        out[field] = entry;
      }
    }
    return out;
  }
  if (isPlainObject(raw.facets)) {
    return raw.facets;
  }
  return out;
}

function resolveCatalogPrefix(ctx, fallback = "") {
  if (typeof ctx?.catalogName === "string" && ctx.catalogName) {
    return ctx.catalogName;
  }
  if (typeof ctx?.manifestPrefix === "string" && ctx.manifestPrefix) {
    return ctx.manifestPrefix;
  }
  return fallback;
}

function workerEnvForTable(bucket, baseEnv, catalogName, table) {
  const env = { ...(baseEnv || {}) };
  if (bucket) {
    env.SEARCH_BUCKET = bucket;
    env.ROW_SEARCH_BUCKET = bucket;
  }
  if (catalogName && table?.index) {
    env.MANIFEST_KEY = `${catalogName}/${table.index}/range_manifest.json`;
  }
  return env;
}

function extractEmbeddingArray(embOut) {
  const first = embOut?.data?.[0];
  if (Array.isArray(first) || ArrayBuffer.isView(first)) {
    return first;
  }
  if (isPlainObject(first) && (Array.isArray(first.embedding) || ArrayBuffer.isView(first.embedding))) {
    return first.embedding;
  }
  return null;
}

const WORKER_MAX_TOP_K = 100;

function foldUnicodeText(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function parseQuerySegments(query) {
  const folded = foldUnicodeText(query);
  const segments = [];
  for (const chunk of folded.split(/\s+/)) {
    if (!chunk) continue;
    const tokens = chunk.split(/[^\p{L}\p{N}]+/gu).filter(Boolean);
    if (tokens.length === 0) continue;
    segments.push({ tokens, compact: tokens.join("") });
  }
  return segments;
}

function countQueryTokens(segments) {
  let total = 0;
  for (const seg of segments) total += seg.tokens.length;
  return total;
}

function buildFoldedTokenSets(text) {
  const folded = foldUnicodeText(text);
  const tokens = new Set();
  const compactIdents = new Set();
  for (const tok of folded.split(/[^\p{L}\p{N}]+/gu)) {
    if (tok) tokens.add(tok);
  }
  for (const chunk of folded.split(/\s+/)) {
    if (!chunk) continue;
    const stripped = chunk.replace(/[^\p{L}\p{N}]+/gu, "");
    if (stripped && stripped !== chunk) {
      compactIdents.add(stripped);
    }
  }
  return { tokens, compactIdents };
}

function matchesMatchingMode(row, query, matching, fullMatchText = null) {
  if (matching !== "all") return true;
  const segments = Array.isArray(query) ? query : parseQuerySegments(query);
  if (countQueryTokens(segments) <= 1) return true;
  const hayText =
    typeof fullMatchText === "string"
      ? fullMatchText
      : [
          ...(Array.isArray(row.key) ? row.key.map(String) : []),
          row.title || "",
          row.snippet?.text || "",
        ].join(" ");
  const hay = buildFoldedTokenSets(hayText);
  return segments.every((seg) => {
    if (seg.tokens.every((t) => hay.tokens.has(t) || hay.compactIdents.has(t))) {
      return true;
    }
    return (
      seg.tokens.length > 1 &&
      seg.compact.length >= 2 &&
      (hay.tokens.has(seg.compact) || hay.compactIdents.has(seg.compact))
    );
  });
}

/**
 * Adapts `worker.mjs` (`createWorkerHandler`) + `resolve_routes.mjs` + `graph_routes.mjs`
 * into `ddk-w1b-viewer/viewer/search-server/serve.ts`'s `SearchGraphWorkerEngine` contract.
 */
export function createDdkSearchGraphEngine(options = {}) {
  const wasm = options.wasm ?? null;
  const workerHandler = options.workerHandler ?? null;
  // `ddk_engine_adapter` passes dateRange/externalIds/dateIntervals through cleanly.
  const supportsDateRange = options.supportsDateRange === true;
  const supportsQueryConditionedFacets = options.supportsQueryConditionedFacets === true;
  const isFederatedWorker = options.federated === true;
  const maxMetaEntries = Math.max(1, options.maxMetaEntries ?? DEFAULT_MAX_META_ENTRIES);
  const maxRangeBytes = options.maxRangeBytes ?? DEFAULT_MAX_RANGE_BYTES;
  const maxBridgeBytes = options.maxBridgeBytes ?? DEFAULT_MAX_BRIDGE_BYTES;
  const maxSubrequests = options.maxSubrequests ?? DEFAULT_MAX_SUBREQUESTS;
  const capabilities = Object.freeze(
    Array.isArray(options.capabilities)
      ? [...options.capabilities]
      : [...buildDefaultCapabilities(supportsDateRange)],
  );

  const resolveHandler =
    options.resolveHandler ??
    createResolveHandler({
      wasm,
      maxMetaEntries,
      maxRangeBytes,
      maxBridgeBytes,
      maxSubrequests,
    });

  const graphHandler =
    options.graphHandler ??
    createGraphHandler({
      wasm,
      maxMetaEntries,
      maxRangeBytes,
      maxBridgeBytes,
      maxSubrequests,
    });

  // Bounded LRU for parsed content-addressed JSON manifests (`${catalogName}/${digest}/*.json`).
  const manifestLru = createBoundedMetaLru({ maxEntries: maxMetaEntries });

  function getOrCreateTransport(bucket, ctx) {
    if (ctx?.transport) return ctx.transport;
    if (!bucket || typeof bucket.get !== "function") {
      throw new DdkWireError(
        503,
        "search_unavailable",
        "broken",
        "ROW_SEARCH_BUCKET/SEARCH_BUCKET binding is missing.",
      );
    }
    return new R2RangeTransport(bucket, {
      ctx: ctx?.executionCtx ?? ctx?.ctx ?? null,
      wasm,
      maxSubrequests,
      maxRangeBytes,
      maxBridgeBytes,
    });
  }

  async function loadJsonManifest(manifestKey, transport) {
    return manifestLru.getOrLoad(manifestKey, async () => {
      const rawBytes = await transport.getWholeBytes(manifestKey);
      return parseStrictJsonBytes(
        rawBytes,
        "manifest",
        (msg) => new DdkWireError(503, "search_unavailable", "broken", msg),
      );
    });
  }

  function describeCapabilities(manifest = {}, catalogOverride = "") {
    const searchTables = manifest?.planes?.search || [];
    const exactTables = manifest?.planes?.exactKeys || [];
    const graphPlane = manifest?.planes?.graph || null;
    return {
      schema_version: DDK_SCHEMA_VERSION,
      catalog: catalogOverride || manifest.catalog || "",
      catalogSha256: manifest.catalogSha256 || "",
      capabilities: Array.isArray(manifest.capabilities)
        ? manifest.capabilities
        : [...capabilities],
      vectorSpaces: extractVectorSpaces(manifest),
      planes: {
        searchTables: searchTables.map((t) => t.dataset),
        exactKeyTables: exactTables.map((t) => t.dataset),
        graphEdgeTypes: (graphPlane?.edgeTypes || []).map((e) => e.id),
      },
    };
  }

  async function embedQueryForSpace(vectorSpace, query, baseEnv) {
    if (!vectorSpace || typeof vectorSpace.encoderModel !== "string" || !vectorSpace.encoderModel) {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "Hybrid search requires a declared vectorSpace with encoderModel.",
      );
    }
    if (!baseEnv.AI || typeof baseEnv.AI.run !== "function") {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "Hybrid search requires a Workers AI binding (env.AI).",
      );
    }
    const embOut = await baseEnv.AI.run(vectorSpace.encoderModel, {
      text: [String(query || "")],
    });
    const rawVec = extractEmbeddingArray(embOut);
    if (!rawVec) {
      throw new DdkWireError(
        503,
        "search_unavailable",
        "broken",
        "Workers AI returned an invalid embedding vector.",
      );
    }
    let vec = Array.from(rawVec, Number);
    if (vec.length === 0 || !vec.every((x) => Number.isFinite(x))) {
      throw new DdkWireError(
        503,
        "search_unavailable",
        "broken",
        "Workers AI returned a non-finite or empty embedding vector.",
      );
    }
    if (vectorSpace.dim) {
      if (vec.length < vectorSpace.dim) {
        throw new DdkWireError(
          503,
          "search_unavailable",
          "broken",
          `Embedding dim ${vec.length} < vectorSpace.dim ${vectorSpace.dim}.`,
        );
      }
      if (vec.length > vectorSpace.dim) {
        if (vectorSpace.mrlTrained !== true) {
          throw new DdkWireError(
            501,
            "search_not_supported",
            "unsupported",
            `Embedding dim ${vec.length} > vectorSpace.dim ${vectorSpace.dim} without mrlTrained=true.`,
          );
        }
        vec = vec.slice(0, vectorSpace.dim);
        if (vectorSpace.metric === "cosine") {
          vec = l2NormalizeVector(vec);
        }
      }
    }
    return vec;
  }

  function parseMatchingMode(raw) {
    const matching = raw ?? "all";
    if (matching !== "all" && matching !== "any") {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `Invalid matching mode '${String(matching)}'; expected 'all' or 'any'.`,
      );
    }
    return matching;
  }

  async function runSingleTableSearch(bucket, baseEnv, executionCtx, catalogName, table, request, queryVector, topK, offset) {
    const workerEnv = workerEnvForTable(bucket, baseEnv, catalogName, table);
    const mode = request.mode || "sparse";
    const matching = parseMatchingMode(request.matching);
    const querySegments = parseQuerySegments(request.query);
    const isMultiTermAll = matching === "all" && countQueryTokens(querySegments) > 1;
    const useCursor = Boolean(request.cursor);
    const sliceOffset = isMultiTermAll && !useCursor ? (offset ?? 0) : 0;
    const fetchTopK = isMultiTermAll ? WORKER_MAX_TOP_K : topK;
    const fetchOffset = isMultiTermAll && !useCursor ? 0 : offset;

    const sendCollections = isFederatedWorker && !workerEnv.MANIFEST_KEY;
    const workerReqBody = {
      query: request.query || "",
      mode,
      topK: fetchTopK,
      ...(fetchOffset !== undefined && fetchOffset > 0 ? { offset: fetchOffset } : {}),
      ...(sendCollections && table?.dataset ? { collections: [table.dataset] } : {}),
      ...(isPlainObject(request.filters) && Object.keys(request.filters).length > 0
        ? { filters: request.filters }
        : {}),
      ...(isPlainObject(request.dateRange) ? { dateRange: request.dateRange } : {}),
      ...(Array.isArray(request.externalIds) && request.externalIds.length > 0
        ? { externalIds: request.externalIds }
        : {}),
      ...(request.cursor ? { cursor: request.cursor } : {}),
      ...(queryVector ? { queryVector } : {}),
      hydrateText: true,
      includeSnippets: true,
    };

    const req = new Request("https://index.internal/v1/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(workerReqBody),
    });
    const resp = await workerHandler.fetch(req, workerEnv, executionCtx);
    if (!resp.ok) {
      if (resp.status === 504) {
        throw new DdkWireError(
          504,
          "search_interrupted",
          "interrupted",
          "Search backend exceeded bounded latency or subrequest budget.",
        );
      }
      throw new DdkWireError(
        resp.status >= 400 && resp.status < 600 ? resp.status : 503,
        resp.status === 400
          ? "invalid_search_request"
          : resp.status === 501
            ? "search_not_supported"
            : "search_unavailable",
        resp.status === 400 ? "question" : resp.status === 501 ? "unsupported" : "broken",
        `Search backend returned HTTP ${resp.status}.`,
      );
    }
    const raw = await resp.json();
    const hits = Array.isArray(raw.hits) ? raw.hits : Array.isArray(raw.rows) ? raw.rows : [];
    const formatted = hits.map((h) =>
      formatV2SearchRowWithMatchText(h, table?.dataset, request.query),
    );
    const rawMore = Boolean(raw.meta?.hasMore ?? raw.meta?.more ?? raw.more ?? false);
    let rows;
    let more;
    let nextCursor;
    if (isMultiTermAll) {
      const filtered = formatted.filter((item) =>
        matchesMatchingMode(item.row, querySegments, "all", item.matchText),
      );
      rows = filtered.slice(sliceOffset, sliceOffset + topK).map((item) => item.row);
      more = filtered.length > sliceOffset + topK || (rows.length >= topK && rawMore);
      nextCursor = null;
    } else {
      rows = formatted.map((item) => item.row);
      more = rawMore;
      nextCursor = raw.meta?.nextCursor ?? raw.nextCursor ?? null;
    }
    return {
      rows,
      more,
      unread: Boolean(raw.meta?.unread ?? raw.unread ?? false),
      nextCursor,
      degraded: Boolean(raw.meta?.degraded ?? raw.degraded ?? false),
      subrequests: Number(raw.meta?.subrequests ?? raw.subrequests ?? 0),
    };
  }

  /**
   * 4-arg v2 search contract: `searchV2(bucket, manifest, request, ctx)`.
   */
  async function searchV2(bucket, manifest, request, ctx = {}) {
    if (!workerHandler || typeof workerHandler.fetch !== "function") {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "No search workerHandler configured for /search.",
      );
    }
    if (!isPlainObject(request)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Request body must be a JSON object.",
      );
    }
    parseMatchingMode(request.matching);
    const baseEnv = ctx?.env || {};
    const executionCtx = ctx?.executionCtx ?? ctx?.ctx ?? null;
    const catalogName = resolveCatalogPrefix(ctx);
    const searchTables = manifest?.planes?.search || manifest?.tables || [];

    if (request.dateRange !== undefined && request.dateRange !== null && !supportsDateRange) {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "The configured search backend does not support dateRange filtering.",
      );
    }

    const targets = request.dataset
      ? searchTables.filter((t) => t.dataset === request.dataset)
      : searchTables;
    if (targets.length === 0) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        request.dataset
          ? `Search dataset '${request.dataset}' is not indexed.`
          : "No searchable datasets exist for this catalog.",
      );
    }

    const mode = request.mode || "sparse";
    const limit = request.limit === undefined ? 20 : request.limit;
    const page = request.page === undefined ? 1 : request.page;
    const offset = request.cursor ? undefined : (page - 1) * limit;

    // Single-table fast path preserves exact pagination cursor and offset.
    if (targets.length === 1) {
      const table = targets[0];
      let queryVector = null;
      let aiSubrequests = 0;
      if (mode === "hybrid") {
        queryVector = await embedQueryForSpace(table.vectorSpace, request.query, baseEnv);
        aiSubrequests = 1;
      }
      const res = await runSingleTableSearch(
        bucket,
        baseEnv,
        executionCtx,
        catalogName,
        table,
        request,
        queryVector,
        limit,
        offset,
      );
      return {
        schema_version: DDK_SCHEMA_VERSION,
        catalog: manifest?.catalog || catalogName,
        tables: [table],
        rows: res.rows,
        more: res.more,
        unread: res.unread,
        nextCursor: res.nextCursor,
        degraded: res.degraded,
        subrequests: res.subrequests + aiSubrequests,
      };
    }

    // Multi-table fan-out when `dataset` is omitted (share budget across tables).
    const needTotal = Math.min(100, page * limit);
    const mergedRows = [];
    let totalSubrequests = 0;
    let anyMore = false;
    let anyUnread = false;
    let anyDegraded = false;
    const embCache = new Map();

    for (const table of targets) {
      if (totalSubrequests >= maxSubrequests) {
        anyUnread = true;
        anyDegraded = true;
        break;
      }
      let queryVector = null;
      if (mode === "hybrid") {
        const vsKey = `${table.vectorSpace?.encoderModel || ""}:${table.vectorSpace?.dim || 0}:${table.vectorSpace?.metric || ""}`;
        if (!embCache.has(vsKey)) {
          queryVector = await embedQueryForSpace(table.vectorSpace, request.query, baseEnv);
          embCache.set(vsKey, queryVector);
          totalSubrequests += 1;
        } else {
          queryVector = embCache.get(vsKey);
        }
      }
      const res = await runSingleTableSearch(
        bucket,
        baseEnv,
        executionCtx,
        catalogName,
        table,
        { ...request, cursor: undefined },
        queryVector,
        needTotal,
        0,
      );
      totalSubrequests += res.subrequests;
      if (res.more) anyMore = true;
      if (res.unread) anyUnread = true;
      if (res.degraded) anyDegraded = true;
      mergedRows.push(...res.rows);
    }

    mergedRows.sort((a, b) => b.score - a.score);
    const start = (page - 1) * limit;
    const pageRows = mergedRows.slice(start, start + limit);
    const more = anyMore || mergedRows.length > start + limit;
    return {
      schema_version: DDK_SCHEMA_VERSION,
      catalog: manifest?.catalog || catalogName,
      tables: targets,
      rows: pageRows,
      more,
      unread: anyUnread,
      nextCursor: null,
      degraded: anyDegraded,
      subrequests: totalSubrequests,
    };
  }

  /**
   * Legacy 5-arg sparse row-search wrapper: `search(bucket, folder, words, limit, ctx): Promise<string[]>`.
   * Emits 6-element JSON tuple strings compatible with `viewer/search-server/rows.ts`.
   */
  async function search(bucket, folder, words, limit, executionCtx = null) {
    if (!workerHandler || typeof workerHandler.fetch !== "function") {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "No search workerHandler configured for legacy search.",
      );
    }
    const env = {
      SEARCH_BUCKET: bucket,
      ROW_SEARCH_BUCKET: bucket,
      MANIFEST_KEY: `${folder}/range_manifest.json`,
    };
    const req = new Request("https://index.internal/v1/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: words,
        mode: "sparse",
        topK: limit,
        hydrateText: true,
        includeSnippets: false,
      }),
    });
    const resp = await workerHandler.fetch(req, env, executionCtx);
    if (!resp.ok) {
      if (resp.status === 504) {
        throw new DdkWireError(504, "search_interrupted", "interrupted", "Search interrupted.");
      }
      throw new DdkWireError(
        503,
        "search_unavailable",
        "broken",
        `Search failed (${resp.status}).`,
      );
    }
    const raw = await resp.json();
    const hits = Array.isArray(raw.hits) ? raw.hits : [];
    return hits.map(formatLegacyHitRow).filter((s) => s.length > 0);
  }

  /**
   * 4-arg v2 facets contract: `facets(bucket, manifest, request, ctx)`.
   */
  async function facets(bucket, manifest, request, ctx = {}) {
    if (!workerHandler || typeof workerHandler.fetch !== "function") {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "No search workerHandler configured for /facets.",
      );
    }
    if (
      typeof request?.query === "string" &&
      request.query.trim().length > 0 &&
      !supportsQueryConditionedFacets
    ) {
      throw new DdkWireError(
        501,
        "search_not_supported",
        "unsupported",
        "Query-conditioned facet counting is not supported by this worker backend.",
      );
    }
    const baseEnv = ctx?.env || {};
    const executionCtx = ctx?.executionCtx ?? ctx?.ctx ?? null;
    const catalogName = resolveCatalogPrefix(ctx);
    const searchTables = manifest?.planes?.search || manifest?.tables || [];
    const selectedTable = request?.dataset
      ? searchTables.find((t) => t.dataset === request.dataset) || null
      : null;
    if (request?.dataset && !selectedTable) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        `Search dataset '${request.dataset}' is not indexed.`,
      );
    }
    const workerEnv = workerEnvForTable(bucket, baseEnv, catalogName, selectedTable);
    const sendCollection = isFederatedWorker && !workerEnv.MANIFEST_KEY;
    const workerReqBody = {
      ...(sendCollection && request?.dataset ? { collection: request.dataset } : {}),
      ...(Array.isArray(request?.facets) ? { facetFields: request.facets } : {}),
      ...(request?.limit !== undefined ? { limitPerField: request.limit } : {}),
      ...(isPlainObject(request?.filters) && Object.keys(request.filters).length > 0
        ? { filters: request.filters }
        : {}),
      ...(isPlainObject(request?.dateIntervals) ? { dateIntervals: request.dateIntervals } : {}),
    };
    const req = new Request("https://index.internal/v1/facets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(workerReqBody),
    });
    const resp = await workerHandler.fetch(req, workerEnv, executionCtx);
    if (!resp.ok) {
      if (resp.status === 504) {
        throw new DdkWireError(504, "search_interrupted", "interrupted", "Facets interrupted.");
      }
      throw new DdkWireError(
        resp.status >= 400 && resp.status < 600 ? resp.status : 503,
        resp.status === 400
          ? "invalid_search_request"
          : resp.status === 501
            ? "search_not_supported"
            : "search_unavailable",
        resp.status === 400 ? "question" : resp.status === 501 ? "unsupported" : "broken",
        `Facets backend returned HTTP ${resp.status}.`,
      );
    }
    const raw = await resp.json();
    return {
      schema_version: DDK_SCHEMA_VERSION,
      catalog: manifest?.catalog || catalogName,
      dataset: request?.dataset || raw.dataset || "",
      totalMatching: raw.totalMatching ?? raw.totalDocs ?? 0,
      facets: normalizeFacetBuckets(raw),
      ...(isPlainObject(raw.dateHistograms) ? { dateHistograms: raw.dateHistograms } : {}),
      subrequests: raw.meta?.subrequests ?? raw.subrequests ?? 0,
    };
  }

  /**
   * 4-arg v2 exact-key resolution contract: `resolve(bucket, manifest, request, ctx)`.
   */
  async function resolve(bucket, manifest, request, ctx = {}) {
    if (!isPlainObject(request)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Request body must be a JSON object.",
      );
    }
    const catalogName = resolveCatalogPrefix(ctx);
    const executionCtx = ctx?.executionCtx ?? ctx?.ctx ?? null;
    const requestTransport = getOrCreateTransport(bucket, ctx);

    if (ctx?.exactManifest) {
      return resolveHandler.resolve({
        catalog: manifest?.catalog || catalogName,
        exactManifest: ctx.exactManifest,
        manifestPrefix: ctx.manifestPrefix || "",
        body: request,
        bucket,
        transport: requestTransport,
        ctx: executionCtx,
      });
    }

    const exactTables = manifest?.planes?.exactKeys || [];
    const tableEntry = exactTables.find((t) => t.dataset === request.dataset);
    if (!tableEntry) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        `Exact-key dataset '${String(request.dataset)}' is not indexed.`,
      );
    }

    const shardCount = Number.isSafeInteger(tableEntry.hashShardCount)
      ? tableEntry.hashShardCount
      : 1;
    let targetDigest = tableEntry.index;

    if (Array.isArray(tableEntry.shards) && shardCount > 1) {
      const idxSpec = selectLookupIndex(tableEntry, request);
      const keyEnc = request.keyEncoding ?? idxSpec.keyEncoding ?? "raw";
      const keyList = Array.isArray(request.key) ? request.key : [request.key];
      const canonicalKey = canonicalEncodeKey(keyList, keyEnc);
      const shardId = await exactKeyShardId(canonicalKey, shardCount);
      const shardEntry = tableEntry.shards.find((s) => s.shardId === shardId);
      if (!shardEntry) {
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: manifest?.catalog || catalogName,
          tables: [tableEntry],
          matches: [],
          more: false,
          unread: false,
          rangeGets: { exactPage: 0, exactOverflow: 0, payload: 0, total: 0 },
        };
      }
      targetDigest = shardEntry.index;
    }

    if (!targetDigest) {
      throw new DdkWireError(
        503,
        "search_unavailable",
        "broken",
        `Missing manifest digest for exact-key dataset '${tableEntry.dataset}'.`,
      );
    }
    const prefix = catalogName ? `${catalogName}/${targetDigest}` : targetDigest;
    const lease = await loadJsonManifest(`${prefix}/exact_manifest.json`, requestTransport);
    try {
      return await resolveHandler.resolve({
        catalog: manifest?.catalog || catalogName,
        exactManifest: lease.value,
        manifestPrefix: prefix,
        tableMeta: tableEntry,
        body: request,
        bucket,
        transport: requestTransport,
        ctx: executionCtx,
      });
    } finally {
      lease.release();
    }
  }

  /**
   * 4-arg v2 graph neighbors contract: `graphNeighbors(bucket, manifest, request, ctx)`.
   */
  async function graphNeighbors(bucket, manifest, request, ctx = {}) {
    const catalogName = resolveCatalogPrefix(ctx);
    const executionCtx = ctx?.executionCtx ?? ctx?.ctx ?? null;
    const requestTransport = getOrCreateTransport(bucket, ctx);

    if (ctx?.graphManifest) {
      return graphHandler.neighbors({
        catalog: manifest?.catalog || catalogName,
        graphManifest: ctx.graphManifest,
        manifestPrefix: ctx.manifestPrefix || "",
        body: request,
        bucket,
        transport: requestTransport,
        ctx: executionCtx,
      });
    }
    const graphDigest = manifest?.planes?.graph?.index;
    if (!graphDigest) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        "No graph index exists for this catalog.",
      );
    }
    const prefix = catalogName ? `${catalogName}/${graphDigest}` : graphDigest;
    const lease = await loadJsonManifest(`${prefix}/graph_manifest.json`, requestTransport);
    try {
      return await graphHandler.neighbors({
        catalog: manifest?.catalog || catalogName,
        graphManifest: lease.value,
        manifestPrefix: prefix,
        body: request,
        bucket,
        transport: requestTransport,
        ctx: executionCtx,
      });
    } finally {
      lease.release();
    }
  }

  /**
   * 4-arg v2 graph paths contract: `graphPaths(bucket, manifest, request, ctx)`.
   */
  async function graphPaths(bucket, manifest, request, ctx = {}) {
    const catalogName = resolveCatalogPrefix(ctx);
    const executionCtx = ctx?.executionCtx ?? ctx?.ctx ?? null;
    const requestTransport = getOrCreateTransport(bucket, ctx);

    if (ctx?.graphManifest) {
      return graphHandler.paths({
        catalog: manifest?.catalog || catalogName,
        graphManifest: ctx.graphManifest,
        manifestPrefix: ctx.manifestPrefix || "",
        body: request,
        bucket,
        transport: requestTransport,
        ctx: executionCtx,
      });
    }
    const graphDigest = manifest?.planes?.graph?.index;
    if (!graphDigest) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        "No graph index exists for this catalog.",
      );
    }
    const prefix = catalogName ? `${catalogName}/${graphDigest}` : graphDigest;
    const lease = await loadJsonManifest(`${prefix}/graph_manifest.json`, requestTransport);
    try {
      return await graphHandler.paths({
        catalog: manifest?.catalog || catalogName,
        graphManifest: lease.value,
        manifestPrefix: prefix,
        body: request,
        bucket,
        transport: requestTransport,
        ctx: executionCtx,
      });
    } finally {
      lease.release();
    }
  }

  async function fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const bucket = env?.ROW_SEARCH_BUCKET ?? env?.SEARCH_BUCKET;
      const capMatch = /^\/([^/]+)\/capabilities\/?$/.exec(url.pathname);
      if (capMatch && request.method === "GET") {
        const catalogName = decodeURIComponent(capMatch[1]);
        const manifest = env?.CATALOG_MANIFEST || {};
        return jsonResponse(describeCapabilities(manifest, catalogName));
      }
      if (/^\/[^/]+\/resolve\/?$/.test(url.pathname)) {
        return resolveHandler.fetch(request, env, ctx);
      }
      if (/^\/[^/]+\/graph\/(?:neighbors|paths)\/?$/.test(url.pathname)) {
        return graphHandler.fetch(request, env, ctx);
      }
      const searchMatch = /^\/([^/]+)(?:\/(search|facets))?\/?$/.exec(url.pathname);
      if (searchMatch && request.method === "POST") {
        const catalogName = decodeURIComponent(searchMatch[1]);
        const sub = searchMatch[2] || "search";
        const body = await request.json();
        const workerCtx = {
          env,
          executionCtx: ctx,
          manifest: env?.CATALOG_MANIFEST || {},
          catalogName,
        };
        const result =
          sub === "facets"
            ? await facets(bucket, workerCtx.manifest, body, workerCtx)
            : await searchV2(bucket, workerCtx.manifest, body, workerCtx);
        return jsonResponse(result);
      }
      throw new DdkWireError(404, "search_not_indexed", "missing", "Route not found.");
    } catch (err) {
      return ddkErrorResponse(err);
    }
  }

  return {
    schemaVersion: DDK_SCHEMA_VERSION,
    capabilities,
    describeCapabilities,
    search,
    searchV2,
    facets,
    resolve,
    graphNeighbors,
    graphPaths,
    fetch,
    legacyFetch: fetch,
    cacheStats: () => ({
      manifests: manifestLru.stats(),
      resolve: resolveHandler.cacheStats(),
      graph: graphHandler.cacheStats(),
    }),
    clearCache: () => {
      manifestLru.clear();
      resolveHandler.clearCache();
      graphHandler.clearCache();
    },
  };
}
