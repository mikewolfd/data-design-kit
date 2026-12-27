/**
 * Pure ESM Cloudflare Worker handler for `FSMA0001` standalone and `FSGA0001`-embedded
 * Level-1 Macro-Atlas (`POST /v1/graph/macro`, `POST /{catalog}/graph/macro`).
 *
 * Dependency tier: zero WASM, Cloudflare Web Standards only (`DataView`, `TextDecoder`,
 * `DecompressionStream("deflate")`, `crypto.subtle`), plus `crc32c` from `container.js`.
 */

import { crc32c } from "../vpack-webgpu/container.js";
import {
  DEFAULT_MAX_BRIDGE_BYTES,
  DEFAULT_MAX_RANGE_BYTES,
  DEFAULT_MAX_SUBREQUESTS,
  R2RangeTransport,
} from "./r2_range_transport.mjs";
import {
  DdkWireError,
  bytesToHex,
  isSubrequestBudgetError,
  resolveAssetKey,
} from "./resolve_routes.mjs";
import {
  hasDuplicateJsonObjectKeys,
  parseStrictJsonBytes as parseStrictJsonObjectBytes,
} from "./strict_json.mjs";

export { hasDuplicateJsonObjectKeys };

const UTF8_ENCODER = new TextEncoder();

const FSMA_V1_MAGIC = "FSMA0001";
const FSMA_V1_SCHEMA_VERSION = 1;
const FSMA_HDR_BYTES = 24;
const FSMA_WIRE_FLAG_ZLIB = 1;
const FSMA_WIRE_FLAG_U32_COMM = 2;
const FSMA_SUPERNODE_BYTES = 64;
const FSMA_SUPER_EDGE_U16_BYTES = 12;
const FSMA_SUPER_EDGE_U32_BYTES = 16;
const FSMA_SUPER_EDGE_FLAG_STPGC_CYCLE = 1;
const FSMA_UNASSIGNED_COMM_U16 = 0xffff;
const FSMA_UNASSIGNED_COMM_U32 = 0xffffffff;
const FSMA_MAX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const FSGA_V1_MAGIC = "FSGA0001";
const FSGA_V1_SCHEMA_VERSION = "1";
const FSGA_V1_FORMAT = "surprise_atlas_v1";
const FSGA_MAX_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_MACRO_TOP_K = 256;
const DEFAULT_MACRO_TOP_K = 20;
const MAX_INLINE_SUPER_EDGES = 200;
const MACRO_SAMPLE_NODES_PER_SUPER = 3;
const MCP_MAX_RESPONSE_BYTES = 64 * 1024;
const VALID_SCOPES = new Set(["public", "enclave_private"]);
const VALID_MACRO_SORT_BY = new Set([
  "bridge",
  "conflict",
  "curl",
  "curl_per_edge",
  "density",
  "k_core",
  "size",
  "surprise",
  "temporal_burst",
]);
const MACRO_ALLOWED_KEYS = new Set([
  "catalog",
  "collection",
  "configVersion",
  "mode",
  "operation",
  "top_k",
  "sort_by",
  "include_global_pills",
  "resolve_ids",
  "fallback_build",
]);
const VALID_MACRO_MODES = new Set(["scan", "hotspots"]);
const FSMA_SHA256_RE = /^[0-9a-f]{64}$/i;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function disclosureRefused(message) {
  return new DdkWireError(403, "disclosure_refused", "unsupported", message);
}

function macroUnavailable(message) {
  return new DdkWireError(503, "search_unavailable", "broken", message);
}

function badRequest(message) {
  return new DdkWireError(400, "invalid_search_request", "question", message);
}

function parseStrictBool(val, name) {
  if (typeof val !== "boolean") throw badRequest(`${name} must be a boolean.`);
  return val;
}

/**
 * Decodes strict UTF-8 JSON bytes rejecting duplicate keys and prototype-pollution keys.
 */
export function parseStrictJsonBytes(bytes, label, errorFactory = macroUnavailable) {
  return parseStrictJsonObjectBytes(bytes, label, errorFactory);
}

function validateRelativeAssetPath(rawPath, label) {
  if (
    typeof rawPath !== "string" ||
    !rawPath ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.includes("\0") ||
    rawPath.includes("://")
  ) {
    throw macroUnavailable(`Invalid relative path in ${label}.`);
  }
  if (rawPath.split("/").some((p) => !p || p === "." || p === "..")) {
    throw macroUnavailable(`Unsafe path segment in ${label}.`);
  }
  return rawPath;
}

function extractStrictAudienceScope(obj, context) {
  if (!isPlainObject(obj)) return { scope: null, error: null };
  let seen = null;
  for (const key of ["audienceScope", "audience_scope"]) {
    if (!hasOwn(obj, key) || obj[key] === undefined) continue;
    const val = obj[key];
    if (typeof val !== "string" || !VALID_SCOPES.has(val)) {
      return {
        scope: null,
        error: `Invalid ${key} in ${context}: expected 'public' or 'enclave_private'.`,
      };
    }
    if (seen !== null && seen !== val) {
      return { scope: null, error: `Conflicting audienceScope/audience_scope in ${context}.` };
    }
    seen = val;
  }
  return { scope: seen, error: null };
}

/**
 * Inspects manifest-level `audienceScope` fields fail-closed before reading payloads or returning `501`.
 */
export function inspectMacroManifestScope(graphManifest) {
  if (!isPlainObject(graphManifest)) {
    return { blocked: false, reason: null, manifestDeclaredPublic: false };
  }
  const block = (reason) => ({ blocked: true, reason, manifestDeclaredPublic: false });

  // Validate top-level own scope properties first (never consult prototype chain).
  let fsgxTopScope = null;
  let manifestDeclaredPublic = false;
  for (const field of ["macroAtlasAudienceScope", "fsgxAudienceScope"]) {
    if (!hasOwn(graphManifest, field) || graphManifest[field] === undefined) continue;
    const val = graphManifest[field];
    if (typeof val !== "string" || !VALID_SCOPES.has(val)) {
      return block(`Invalid ${field}: expected 'public' or 'enclave_private'.`);
    }
    if (val === "enclave_private") {
      return block(`Refusing ${field}=enclave_private in public context.`);
    }
    if (field === "macroAtlasAudienceScope") manifestDeclaredPublic = true;
    else fsgxTopScope = val;
  }

  const planes = hasOwn(graphManifest, "planes") ? graphManifest.planes : undefined;
  const assets = hasOwn(graphManifest, "assets") ? graphManifest.assets : undefined;
  if (planes !== undefined && !isPlainObject(planes)) {
    return block("Invalid non-object 'planes' in manifest.");
  }
  if (assets !== undefined && !isPlainObject(assets)) {
    return block("Invalid non-object 'assets' in manifest.");
  }
  const planesGraphExt = planes && hasOwn(planes, "graphExtMeta") ? planes.graphExtMeta : undefined;
  const assetsGraphExt = assets && hasOwn(assets, "graphExtMeta") ? assets.graphExtMeta : undefined;
  const planesSurprise = planes && hasOwn(planes, "surpriseAtlas") ? planes.surpriseAtlas : undefined;
  const planesMacro = planes && hasOwn(planes, "macroAtlas") ? planes.macroAtlas : undefined;
  const colMeta = hasOwn(graphManifest, "collectionMeta") ? graphManifest.collectionMeta : undefined;

  if (planesGraphExt !== undefined && !isPlainObject(planesGraphExt)) {
    return block("Invalid non-object 'planes.graphExtMeta' in manifest.");
  }
  if (assetsGraphExt !== undefined && !isPlainObject(assetsGraphExt)) {
    return block("Invalid non-object 'assets.graphExtMeta' in manifest.");
  }
  if (planesSurprise !== undefined && !isPlainObject(planesSurprise)) {
    return block("Invalid non-object 'planes.surpriseAtlas' in manifest.");
  }
  if (planesMacro !== undefined && !isPlainObject(planesMacro)) {
    return block("Invalid non-object 'planes.macroAtlas' in manifest.");
  }

  const targets = [
    ["manifest", graphManifest],
    ["collectionMeta", colMeta],
    ["planes.graphExtMeta", planesGraphExt],
    ["assets.graphExtMeta", assetsGraphExt],
    ["planes.surpriseAtlas", planesSurprise],
    ["planes.macroAtlas", planesMacro],
  ];
  for (const [ctx, obj] of targets) {
    const res = extractStrictAudienceScope(obj, ctx);
    if (res.error) return block(res.error);
    if (res.scope === "enclave_private") {
      return block(`Refusing audienceScope=enclave_private in ${ctx}.`);
    }
    if (res.scope === "public" && (ctx === "manifest" || ctx === "planes.macroAtlas")) {
      manifestDeclaredPublic = true;
    }
    if (
      (ctx === "planes.graphExtMeta" || ctx === "assets.graphExtMeta") &&
      obj !== undefined &&
      res.scope !== "public" &&
      fsgxTopScope !== "public"
    ) {
      return block(`Refusing ${ctx} missing explicit audienceScope='public'.`);
    }
  }
  return { blocked: false, reason: null, manifestDeclaredPublic };
}

/**
 * Inspects a bundle manifest for macro-atlas sources and audience scope across both
 * `planes.*` and `assets.*` (reusing `extractStrictAudienceScope` and `inspectMacroManifestScope`).
 */
export function inspectBundleMacroState(rawManifest) {
  const emptyBlocked = (reason) => ({
    blocked: true,
    reason,
    hasSource: false,
    manifestDeclaredPublic: false,
    normalizedManifest: null,
  });
  if (!isPlainObject(rawManifest)) {
    return {
      blocked: false,
      reason: null,
      hasSource: false,
      manifestDeclaredPublic: false,
      normalizedManifest: null,
    };
  }
  const baseScope = inspectMacroManifestScope(rawManifest);
  if (baseScope.blocked) return emptyBlocked(baseScope.reason);

  const assets = hasOwn(rawManifest, "assets") && isPlainObject(rawManifest.assets)
    ? rawManifest.assets
    : null;
  const planes = hasOwn(rawManifest, "planes") && isPlainObject(rawManifest.planes)
    ? rawManifest.planes
    : null;
  let assetDeclaredPublic = false;
  for (const key of ["macroAtlas", "surpriseAtlas"]) {
    const aObj = assets && hasOwn(assets, key) ? assets[key] : undefined;
    if (aObj === undefined) continue;
    if (!isPlainObject(aObj)) return emptyBlocked(`Invalid non-object 'assets.${key}' in manifest.`);
    const sc = extractStrictAudienceScope(aObj, `assets.${key}`);
    if (sc.error) return emptyBlocked(sc.error);
    if (sc.scope === "enclave_private") {
      return emptyBlocked(`Refusing audienceScope=enclave_private in assets.${key}.`);
    }
    if (sc.scope === "public" && (key === "macroAtlas" || aObj.hasMacroAtlas === true)) {
      assetDeclaredPublic = true;
    }
  }

  const nextPlanes = planes ? { ...planes } : {};
  let adapted = false;
  if (!isPlainObject(nextPlanes.macroAtlas) && isPlainObject(assets?.macroAtlas)) {
    const a = assets.macroAtlas;
    const relPath = a.path ?? a.url;
    const byteLen = a.byteLength ?? a.nbytes;
    nextPlanes.macroAtlas = {
      format: a.format ?? "fsma_v1",
      ...(relPath !== undefined ? { path: relPath } : {}),
      ...(byteLen !== undefined ? { byteLength: byteLen } : {}),
      ...(a.sha256 !== undefined ? { sha256: a.sha256 } : {}),
      ...(a.nodes !== undefined ? { nodes: a.nodes } : {}),
      ...(a.embeddedInSurpriseAtlas !== undefined
        ? { embeddedInSurpriseAtlas: a.embeddedInSurpriseAtlas }
        : {}),
      ...(hasOwn(a, "audienceScope") ? { audienceScope: a.audienceScope } : {}),
      ...(hasOwn(a, "audience_scope") ? { audience_scope: a.audience_scope } : {}),
    };
    adapted = true;
  }
  if (!isPlainObject(nextPlanes.surpriseAtlas) && isPlainObject(assets?.surpriseAtlas)) {
    const a = assets.surpriseAtlas;
    if (a.hasMacroAtlas === true) {
      const relPath = a.path ?? a.url;
      const byteLen = a.byteLength ?? a.nbytes;
      nextPlanes.surpriseAtlas = {
        ...(relPath !== undefined ? { path: relPath } : {}),
        ...(byteLen !== undefined ? { byteLength: byteLen } : {}),
        hasMacroAtlas: true,
        ...(a.nodes !== undefined ? { nodes: a.nodes } : {}),
        ...(hasOwn(a, "audienceScope") ? { audienceScope: a.audienceScope } : {}),
        ...(hasOwn(a, "audience_scope") ? { audience_scope: a.audience_scope } : {}),
      };
      adapted = true;
    }
  }

  const hasSource = Boolean(
    isPlainObject(nextPlanes.macroAtlas) ||
      (isPlainObject(nextPlanes.surpriseAtlas) && nextPlanes.surpriseAtlas.hasMacroAtlas === true),
  );
  const normalizedManifest = adapted ? { ...rawManifest, planes: nextPlanes } : rawManifest;
  return {
    blocked: false,
    reason: null,
    hasSource,
    manifestDeclaredPublic: Boolean(baseScope.manifestDeclaredPublic || assetDeclaredPublic),
    normalizedManifest,
  };
}

function isMissingManifestError(err) {
  return Boolean(
    err &&
      (err.status === 404 ||
        err.extraBody?.code === "search_not_indexed" ||
        (typeof err.message === "string" && /^Missing R2 object '/.test(err.message))),
  );
}

function dirnamePrefixJs(key) {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? "" : key.slice(0, idx + 1);
}

async function resolveSegmentMacroState(segObj, segKey, { transport, parseSegmentManifest }) {
  const segState = inspectBundleMacroState(segObj);
  if (segState.blocked) {
    return { manifestKey: segKey, state: segState };
  }
  const parsedSeg = parseSegmentManifest(segObj);
  const rmSeg = parsedSeg?.segmentMap?.get("range_manifest.json");
  if (!rmSeg) {
    throw macroUnavailable("segment_manifest.json missing range_manifest.json.");
  }
  const rmBytes = await transport.getWholeBytes(rmSeg.objectKey, {
    nbytes: rmSeg.nbytes,
    sha256: `sha256:${rmSeg.shaHex}`,
  });
  const rmObj = parseStrictJsonBytes(rmBytes, "range_manifest.json", macroUnavailable);
  const rmState = inspectBundleMacroState(rmObj);
  return { manifestKey: rmSeg.objectKey, state: rmState };
}

async function resolveSingleBundleManifestForMacro(key, {
  transport,
  loadManifest,
  parseArchivePointer,
  parseSegmentManifest,
  preloadedObj = undefined,
}) {
  const obj = preloadedObj !== undefined ? preloadedObj : await loadManifest(key);
  const objState = inspectBundleMacroState(obj);
  if (objState.blocked) {
    return { manifestKey: key, state: objState };
  }
  if (isPlainObject(obj) && obj.schema === "fast-search/segment-manifest") {
    return resolveSegmentMacroState(obj, key, { transport, parseSegmentManifest });
  }
  if (isPlainObject(obj) && obj.schema === "fast-search/archive-pointer") {
    const ptr = parseArchivePointer(obj);
    if (ptr.layout === "content_addressed") {
      const segBytes = await transport.getWholeBytes(ptr.segmentManifestKey, {
        sha256: ptr.segmentManifestSha256,
      });
      const segObj = parseStrictJsonBytes(segBytes, "segment_manifest.json", macroUnavailable);
      return resolveSegmentMacroState(segObj, ptr.segmentManifestKey, {
        transport,
        parseSegmentManifest,
      });
    }
    const targetKey = `${ptr.releasePrefix}/range_manifest.json`;
    const rmObj = await loadManifest(targetKey);
    const rmState = inspectBundleMacroState(rmObj);
    return { manifestKey: targetKey, state: rmState };
  }
  return { manifestKey: key, state: objState };
}

/**
 * Resolves bundle-root macro-atlas visibility and audience-scope blocks across single bundles,
 * `fast-search/archive-pointer` (`latest.json`), `fast-search/segment-manifest`, and
 * `fast-search/federation-manifest` (all 4 locator fields: `manifestKey`, `pointerKey`, `uri`, `url`).
 * Never swallows strict JSON, integrity, or unexpected I/O failures.
 */
export async function resolveBundleMacroContext({
  env,
  bucket,
  transport,
  loadManifest,
  parseArchivePointer,
  parseSegmentManifest,
  parseFederationManifest,
  macroAtlasScope = "",
  requestedTarget = null,
}) {
  const empty = {
    hasRoot: false,
    enclavePrivateBlocked: false,
    blockReason: null,
    hasPublicMacro: false,
    manifest: null,
    manifestPrefix: "",
    catalog: "",
    ambiguous: false,
  };
  if (!bucket || typeof bucket.get !== "function") {
    return empty;
  }
  const fedKey =
    typeof env?.FEDERATION_MANIFEST_KEY === "string" ? env.FEDERATION_MANIFEST_KEY.trim() : "";
  const explicitSingleKey =
    typeof env?.MANIFEST_KEY === "string" ? env.MANIFEST_KEY.trim() : "";
  const isDefaultRoot = !fedKey && !explicitSingleKey;
  const rootKey = fedKey || explicitSingleKey || "range_manifest.json";

  let rootObj;
  try {
    rootObj = await loadManifest(rootKey);
  } catch (err) {
    if (isDefaultRoot && isMissingManifestError(err)) {
      return empty;
    }
    throw err;
  }

  const rootState = inspectBundleMacroState(rootObj);
  if (rootState.blocked) {
    return {
      ...empty,
      hasRoot: true,
      enclavePrivateBlocked: true,
      blockReason: rootState.reason || "Refusing enclave_private manifest in public context.",
    };
  }

  const entries = [];
  if (isPlainObject(rootObj) && rootObj.schema === "fast-search/federation-manifest") {
    const fed = parseFederationManifest(rootObj);
    const allCorpora = [...(fed.defaultCorpora ?? []), ...(fed.optInCorpora ?? [])];
    const corpora = allCorpora.length > 0 ? allCorpora : Array.isArray(fed.corpora) ? fed.corpora : [];
    for (const corp of corpora) {
      const resolved = await resolveSingleBundleManifestForMacro(corp.key, {
        transport,
        loadManifest,
        parseArchivePointer,
        parseSegmentManifest,
      });
      entries.push({
        id: typeof corp.id === "string" ? corp.id : "",
        manifestKey: resolved.manifestKey,
        state: resolved.state,
      });
    }
  } else if (
    isPlainObject(rootObj) &&
    (rootObj.schema === "fast-search/archive-pointer" ||
      rootObj.schema === "fast-search/segment-manifest")
  ) {
    const resolved = await resolveSingleBundleManifestForMacro(rootKey, {
      transport,
      loadManifest,
      parseArchivePointer,
      parseSegmentManifest,
      preloadedObj: rootObj,
    });
    entries.push({
      id: typeof resolved.state.normalizedManifest?.catalog === "string"
        ? resolved.state.normalizedManifest.catalog
        : "",
      manifestKey: resolved.manifestKey,
      state: resolved.state,
    });
  } else {
    entries.push({
      id: typeof rootObj?.catalog === "string" ? rootObj.catalog : "",
      manifestKey: rootKey,
      state: rootState,
    });
  }

  const blockedEntry = entries.find((e) => e.state.blocked);
  if (blockedEntry) {
    return {
      ...empty,
      hasRoot: true,
      enclavePrivateBlocked: true,
      blockReason: blockedEntry.state.reason || "Refusing enclave_private manifest in public context.",
    };
  }
  const targetStr =
    typeof requestedTarget === "string" && requestedTarget.trim()
      ? requestedTarget.trim()
      : null;
  const publicMatches = entries.filter(
    (e) => e.state.hasSource && (e.state.manifestDeclaredPublic || macroAtlasScope === "public"),
  );
  const chosen = targetStr
    ? entries.find((e) => e.id === targetStr) ?? null
    : publicMatches.length === 1
      ? publicMatches[0]
      : entries.length === 1
        ? entries[0]
        : null;
  return {
    hasRoot: entries.length > 0,
    enclavePrivateBlocked: false,
    blockReason: null,
    hasPublicMacro: publicMatches.length > 0,
    manifest: chosen ? chosen.state.normalizedManifest : null,
    manifestPrefix: chosen ? dirnamePrefixJs(chosen.manifestKey) : "",
    catalog: chosen ? chosen.id : "",
    ambiguous: !targetStr && publicMatches.length > 1,
  };
}

function roundHalfEven(val, decimals) {
  const scale = 10 ** decimals;
  const scaled = val * scale;
  const floorVal = Math.floor(scaled);
  const diff = scaled - floorVal;
  let rounded;
  if (diff > 0.5) rounded = floorVal + 1;
  else if (diff < 0.5) rounded = floorVal;
  else rounded = floorVal % 2 === 0 ? floorVal : floorVal + 1;
  const out = rounded / scale;
  return out === 0 ? 0 : out;
}

/**
 * Validates the fixed 24-byte `FSMA0001` prefix (`<8sHHIII`: magic, version, flags, metaLen, nSuper, nEdges).
 */
export function parseFsmaHeaderJs(prefixBytes) {
  if (!prefixBytes || prefixBytes.byteLength < FSMA_HDR_BYTES) {
    throw macroUnavailable(`Truncated FSMA0001 header (${prefixBytes?.byteLength ?? 0} B).`);
  }
  let magic = "";
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(prefixBytes[i]);
  if (magic !== FSMA_V1_MAGIC) throw macroUnavailable("Invalid FSMA0001 magic header.");
  const dv = new DataView(prefixBytes.buffer, prefixBytes.byteOffset, prefixBytes.byteLength);
  const schemaVersion = dv.getUint16(8, true);
  if (schemaVersion !== FSMA_V1_SCHEMA_VERSION) {
    throw macroUnavailable(`Unsupported FSMA0001 schema_version=${schemaVersion}.`);
  }
  const flags = dv.getUint16(10, true);
  if ((flags & ~(FSMA_WIRE_FLAG_ZLIB | FSMA_WIRE_FLAG_U32_COMM)) !== 0) {
    throw macroUnavailable(`Unknown FSMA0001 flags=0x${flags.toString(16)}.`);
  }
  const metaLen = dv.getUint32(12, true);
  const nSuper = dv.getUint32(16, true);
  const nEdges = dv.getUint32(20, true);
  const useU32 = (flags & FSMA_WIRE_FLAG_U32_COMM) !== 0;
  if (nSuper > 0x7fffffff) {
    throw macroUnavailable(`FSMA0001 num_supernodes=${nSuper} exceeds i32 max.`);
  }
  if (!useU32 && nSuper >= 65535) {
    throw macroUnavailable(`FSMA0001 u16 comm encoding requires num_supernodes < 65535, got ${nSuper}.`);
  }
  if (metaLen < 1 || metaLen > FSMA_MAX_UNCOMPRESSED_BYTES) {
    throw macroUnavailable(`FSMA0001 meta_len=${metaLen} outside [1, ${FSMA_MAX_UNCOMPRESSED_BYTES}].`);
  }
  return {
    flags,
    isZlib: (flags & FSMA_WIRE_FLAG_ZLIB) !== 0,
    useU32,
    metaLen,
    nSuper,
    nEdges,
  };
}

function requireStrictInt(val, field, minVal = -Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(val) || val < minVal) {
    throw macroUnavailable(`FSMA0001 field '${field}' must be an integer >= ${minVal}.`);
  }
  return val;
}

function requireFiniteNum(val, field) {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw macroUnavailable(`FSMA0001 field '${field}' must be a finite number.`);
  }
  return val;
}

function parseFsmaMetaJsonJs(metaBytes, expectedNodes, manifestDeclaredPublic) {
  const meta = parseStrictJsonBytes(metaBytes, "FSMA0001 metadata", macroUnavailable);
  if (hasOwn(meta, "params") && !isPlainObject(meta.params)) {
    throw macroUnavailable("FSMA0001 metadata 'params' must be a JSON object.");
  }
  const scopeRes = extractStrictAudienceScope(meta.params, "macro_atlas.params");
  if (scopeRes.error) throw disclosureRefused(scopeRes.error);
  if (scopeRes.scope === "enclave_private") {
    throw disclosureRefused("Refusing audienceScope=enclave_private macro_atlas.params in public context.");
  }
  if (scopeRes.scope !== "public" && !manifestDeclaredPublic) {
    throw disclosureRefused("Refusing macroAtlas missing explicit audienceScope='public'.");
  }
  const nodes = requireStrictInt(meta.nodes, "nodes", 0);
  const edges = requireStrictInt(meta.edges, "edges", 0);
  if (expectedNodes !== null && expectedNodes !== undefined && nodes !== expectedNodes) {
    throw macroUnavailable(`macroAtlas nodes=${nodes} != expected ${expectedNodes}.`);
  }
  if (!isPlainObject(meta.stpgc)) throw macroUnavailable("FSMA0001 metadata missing stpgc object.");
  const stpgc = {};
  for (const key of [
    "beta1_full",
    "beta1_2core",
    "beta1_quotient",
    "nodes_2core",
    "edges_2core",
    "bridges_contracted",
    "leaves_peeled",
    "quotient_nodes",
    "quotient_edges",
    "quotient_components",
  ]) {
    stpgc[key] = requireStrictInt(meta.stpgc[key], `stpgc.${key}`);
  }
  if (stpgc.beta1_full < 0 || stpgc.beta1_2core < 0 || stpgc.beta1_quotient < 0) {
    throw macroUnavailable("FSMA0001 STPGC beta_1 values must be non-negative.");
  }
  if (stpgc.beta1_full !== stpgc.beta1_2core || stpgc.beta1_2core !== stpgc.beta1_quotient) {
    throw macroUnavailable(
      `STPGC beta_1 invariance violated: full=${stpgc.beta1_full}, 2core=${stpgc.beta1_2core}, quotient=${stpgc.beta1_quotient}.`,
    );
  }
  const predPills = [];
  if (hasOwn(meta, "global_predicate_pills")) {
    if (!Array.isArray(meta.global_predicate_pills)) {
      throw macroUnavailable("FSMA0001 global_predicate_pills must be an array.");
    }
    for (const p of meta.global_predicate_pills) {
      if (!isPlainObject(p) || typeof p.scattered_anomaly_flag !== "boolean") {
        throw macroUnavailable("FSMA0001 global_predicate_pills entry is malformed.");
      }
      predPills.push({
        pred_id: requireStrictInt(p.pred_id, "pred_id"),
        edge_count: requireStrictInt(p.edge_count, "edge_count"),
        active_nodes: requireStrictInt(p.active_nodes, "active_nodes"),
        conflict_edges: requireStrictInt(p.conflict_edges, "conflict_edges"),
        communities_spanned: requireStrictInt(p.communities_spanned, "communities_spanned"),
        max_community_share: requireFiniteNum(p.max_community_share, "max_community_share"),
        dispersion_entropy: requireFiniteNum(p.dispersion_entropy, "dispersion_entropy"),
        normalized_dispersion: requireFiniteNum(p.normalized_dispersion, "normalized_dispersion"),
        scattered_anomaly_flag: p.scattered_anomaly_flag,
      });
    }
  }
  const churnPills = [];
  if (hasOwn(meta, "global_churn_pills")) {
    if (!Array.isArray(meta.global_churn_pills)) {
      throw macroUnavailable("FSMA0001 global_churn_pills must be an array.");
    }
    for (const c of meta.global_churn_pills) {
      if (!isPlainObject(c) || typeof c.pill_type !== "string" || typeof c.key !== "string") {
        throw macroUnavailable("FSMA0001 global_churn_pills entry is malformed.");
      }
      const sampleNodes = hasOwn(c, "sample_nodes") ? c.sample_nodes : [];
      if (!Array.isArray(sampleNodes)) {
        throw macroUnavailable("FSMA0001 global_churn_pills sample_nodes must be an array.");
      }
      churnPills.push({
        pill_type: c.pill_type,
        key: c.key,
        node_count: requireStrictInt(c.node_count, "node_count"),
        edge_count: requireStrictInt(c.edge_count, "edge_count"),
        burst_score: requireFiniteNum(c.burst_score, "burst_score"),
        churn_rate: requireFiniteNum(c.churn_rate, "churn_rate"),
        sample_nodes: sampleNodes.map((x) => requireStrictInt(x, "sample_nodes[]", 0)),
      });
    }
  }
  return { nodes, edges, stpgc, predPills, churnPills };
}

function fsmaBodyByteLength(hdr, nodes) {
  const seItem = hdr.useU32 ? FSMA_SUPER_EDGE_U32_BYTES : FSMA_SUPER_EDGE_U16_BYTES;
  const n2cItem = hdr.useU32 ? 4 : 2;
  const total = hdr.metaLen + hdr.nSuper * FSMA_SUPERNODE_BYTES + hdr.nEdges * seItem + nodes * n2cItem;
  if (!Number.isSafeInteger(total) || total < 0) {
    throw macroUnavailable("FSMA0001 body size overflow.");
  }
  return total;
}

function copyPrefix(chunks, prefixLen) {
  const out = new Uint8Array(prefixLen);
  let off = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, prefixLen - off);
    out.set(chunk.subarray(0, take), off);
    off += take;
    if (off >= prefixLen) break;
  }
  return out;
}

/**
 * Inflates an RFC 1950 zlib stream via Web Standard `DecompressionStream("deflate")` with strict
 * byte cap and optional early prefix callback (`403` before hitting `16 MiB` `503` cap).
 */
export async function inflateDeflateCappedJs(
  compressedBytes,
  maxBytes = FSMA_MAX_UNCOMPRESSED_BYTES,
  opts = {},
) {
  if (typeof DecompressionStream !== "function") {
    throw macroUnavailable("DecompressionStream('deflate') is unavailable in this runtime.");
  }
  const prefixLen = opts?.prefixLen ?? 0;
  const onPrefix = typeof opts?.onPrefix === "function" ? opts.onPrefix : null;
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(compressedBytes);
      controller.close();
    },
  });
  const reader = source.pipeThrough(new DecompressionStream("deflate")).getReader();
  const chunks = [];
  let total = 0;
  let prefixChecked = false;
  let canceled = false;
  const cancelOnce = async () => {
    if (!canceled) {
      canceled = true;
      await reader.cancel().catch(() => {});
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (!prefixChecked && onPrefix && prefixLen > 0 && total >= prefixLen) {
        prefixChecked = true;
        onPrefix(copyPrefix(chunks, prefixLen));
      }
      if (total > maxBytes) {
        await cancelOnce();
        throw macroUnavailable(`FSMA0001 decompressed payload exceeds cap ${maxBytes} B.`);
      }
    }
  } catch (err) {
    await cancelOnce();
    if (err instanceof DdkWireError) throw err;
    throw macroUnavailable(`Corrupt FSMA0001 zlib stream: ${err?.message || String(err)}`);
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

function readFiniteF32(dv, off, field) {
  const v = dv.getFloat32(off, true);
  if (!Number.isFinite(v)) {
    throw macroUnavailable(`FSMA0001 supernode_table contains non-finite value in column '${field}'.`);
  }
  return v;
}

function parseFsmaBodyArraysJs(hdr, meta, rawBody) {
  const seItem = hdr.useU32 ? FSMA_SUPER_EDGE_U32_BYTES : FSMA_SUPER_EDGE_U16_BYTES;
  const n2cItem = hdr.useU32 ? 4 : 2;
  const expectedLen = fsmaBodyByteLength(hdr, meta.nodes);
  if (rawBody.byteLength !== expectedLen) {
    throw macroUnavailable(`FSMA0001 body length mismatch: got ${rawBody.byteLength} B, expected ${expectedLen} B.`);
  }
  const dv = new DataView(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  let pos = hdr.metaLen;
  const supernodes = new Array(hdr.nSuper);
  for (let i = 0; i < hdr.nSuper; i++) {
    const base = pos + i * FSMA_SUPERNODE_BYTES;
    const commId = dv.getUint32(base, true);
    if (commId !== i) throw macroUnavailable("FSMA0001 supernode_table comm_id must equal 0..num_supernodes-1.");
    supernodes[i] = {
      comm_id: commId,
      node_count: dv.getUint32(base + 4, true),
      internal_edges: dv.getUint32(base + 8, true),
      cut_edges: dv.getUint32(base + 12, true),
      ext_super_neighbors: dv.getUint32(base + 16, true),
      max_k_core: dv.getUint32(base + 20, true),
      conflict_edges: dv.getUint32(base + 24, true),
      flags: dv.getUint32(base + 28, true),
      mean_k_core: readFiniteF32(dv, base + 32, "mean_k_core"),
      curl_energy: readFiniteF32(dv, base + 36, "curl_energy"),
      curl_energy_per_edge: readFiniteF32(dv, base + 40, "curl_energy_per_edge"),
      curl_all_frac: readFiniteF32(dv, base + 44, "curl_all_frac"),
      bridge_entropy: readFiniteF32(dv, base + 48, "bridge_entropy"),
      temporal_burst: readFiniteF32(dv, base + 52, "temporal_burst"),
      conflict_density: readFiniteF32(dv, base + 56, "conflict_density"),
      surprise_score: readFiniteF32(dv, base + 60, "surprise_score"),
    };
  }
  pos += hdr.nSuper * FSMA_SUPERNODE_BYTES;
  if (hdr.nEdges > 0 && hdr.nSuper === 0) {
    throw macroUnavailable("FSMA0001 has super_edges with num_supernodes == 0.");
  }
  const superEdges = new Array(hdr.nEdges);
  for (let i = 0; i < hdr.nEdges; i++) {
    const base = pos + i * seItem;
    const srcComm = hdr.useU32 ? dv.getUint32(base, true) : dv.getUint16(base, true);
    const dstComm = hdr.useU32 ? dv.getUint32(base + 4, true) : dv.getUint16(base + 2, true);
    const ecOff = hdr.useU32 ? base + 8 : base + 4;
    if (srcComm >= hdr.nSuper || dstComm >= hdr.nSuper) {
      throw macroUnavailable(`FSMA0001 super_edge endpoint out of range [0, ${hdr.nSuper}).`);
    }
    superEdges[i] = {
      src_comm: srcComm,
      dst_comm: dstComm,
      edge_count: dv.getUint32(ecOff, true),
      pred_diversity: dv.getUint16(ecOff + 4, true),
      stpgc_cycle_flag: (dv.getUint16(ecOff + 6, true) & FSMA_SUPER_EDGE_FLAG_STPGC_CYCLE) !== 0,
    };
  }
  pos += hdr.nEdges * seItem;
  const nodeToComm = new Uint32Array(meta.nodes);
  for (let i = 0; i < meta.nodes; i++) {
    const off = pos + i * n2cItem;
    const cid = hdr.useU32
      ? dv.getUint32(off, true)
      : (() => {
          const v = dv.getUint16(off, true);
          return v === FSMA_UNASSIGNED_COMM_U16 ? FSMA_UNASSIGNED_COMM_U32 : v;
        })();
    if (cid !== FSMA_UNASSIGNED_COMM_U32 && cid >= hdr.nSuper) {
      throw macroUnavailable(`FSMA0001 node_to_comm contains out-of-range ID ${cid} >= ${hdr.nSuper}.`);
    }
    nodeToComm[i] = cid;
  }
  return { ...meta, supernodes, superEdges, nodeToComm };
}

/**
 * Pure-JS `FSMA0001` deserializer enforcing header bounds, streaming `<= 16 MiB` inflate cap,
 * early `audienceScope` refusal (`403` before `503`), and STPGC/column integrity checks.
 */
export async function parseFsmaBytesJs(data, opts = {}) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const hdr = parseFsmaHeaderJs(bytes);
  const maxBytes = opts.maxUncompressedBytes ?? FSMA_MAX_UNCOMPRESSED_BYTES;
  const expectedNodes = opts.expectedNodes ?? null;
  const manifestDeclaredPublic = Boolean(opts.manifestDeclaredPublic);
  const bodySlice = bytes.subarray(FSMA_HDR_BYTES);
  let rawBody;
  let preParsedMeta = null;
  if (hdr.isZlib) {
    rawBody = await inflateDeflateCappedJs(bodySlice, maxBytes, {
      prefixLen: hdr.metaLen,
      onPrefix(metaBytes) {
        const meta = parseFsmaMetaJsonJs(metaBytes, expectedNodes, manifestDeclaredPublic);
        const bodyLen = fsmaBodyByteLength(hdr, meta.nodes);
        if (bodyLen > maxBytes) {
          throw macroUnavailable(`FSMA0001 decompressed payload ${bodyLen} B exceeds cap ${maxBytes} B.`);
        }
        preParsedMeta = meta;
      },
    });
  } else {
    if (hdr.metaLen > bodySlice.byteLength) {
      throw macroUnavailable("FSMA0001 metadata length exceeds payload.");
    }
    preParsedMeta = parseFsmaMetaJsonJs(
      bodySlice.subarray(0, hdr.metaLen),
      expectedNodes,
      manifestDeclaredPublic,
    );
    if (bodySlice.byteLength > maxBytes) {
      throw macroUnavailable(`FSMA0001 raw payload ${bodySlice.byteLength} B exceeds cap ${maxBytes} B.`);
    }
    rawBody = bodySlice;
  }
  if (hdr.metaLen > rawBody.byteLength) {
    throw macroUnavailable("FSMA0001 metadata length exceeds payload.");
  }
  const meta =
    preParsedMeta ??
    parseFsmaMetaJsonJs(rawBody.subarray(0, hdr.metaLen), expectedNodes, manifestDeclaredPublic);
  return parseFsmaBodyArraysJs(hdr, meta, rawBody);
}

function macroSortTuple(sn, sortBy) {
  switch (sortBy) {
    case "curl": return [sn.curl_energy, sn.curl_all_frac];
    case "curl_per_edge": return [sn.curl_energy_per_edge, sn.curl_energy];
    case "conflict": return [sn.conflict_density, sn.conflict_edges];
    case "bridge": return [sn.bridge_entropy, sn.cut_edges];
    case "temporal_burst": return [sn.temporal_burst, sn.node_count];
    case "k_core": return [sn.max_k_core, sn.mean_k_core];
    case "density": return [sn.internal_edges / Math.max(1, sn.node_count), sn.internal_edges];
    case "size": return [sn.node_count, sn.internal_edges];
    default: return [sn.surprise_score, sn.curl_energy];
  }
}

async function verifySha256Optional(bytes, expectedHex, label) {
  if (expectedHex === undefined || expectedHex === null) return;
  if (typeof expectedHex !== "string" || !FSMA_SHA256_RE.test(expectedHex)) {
    throw macroUnavailable(`Invalid sha256 digest on ${label}.`);
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const got = bytesToHex(new Uint8Array(digest));
  if (got !== expectedHex.toLowerCase()) {
    throw macroUnavailable(`SHA-256 mismatch on ${label}: expected ${expectedHex.toLowerCase()}, got ${got}.`);
  }
}

function parseFsgaMacroHeaderJs(hdrBytes, fileSize, expectedNodes) {
  const hdr = parseStrictJsonBytes(hdrBytes, "FSGA0001 header", macroUnavailable);
  if (
    hdr.magic !== FSGA_V1_MAGIC ||
    hdr.schemaVersion !== FSGA_V1_SCHEMA_VERSION ||
    hdr.format !== FSGA_V1_FORMAT ||
    hdr.nodeIdSpace !== "canonical_doc"
  ) {
    throw macroUnavailable("Unsupported or malformed FSGA0001 header.");
  }
  const nodes = requireStrictInt(hdr.nodes, "fsga.nodes", 0);
  if (expectedNodes !== null && expectedNodes !== undefined && nodes !== expectedNodes) {
    throw macroUnavailable(`FSGA0001 nodes=${nodes} != expected ${expectedNodes}.`);
  }
  if (hdr.hasMacroAtlas !== true) return { hasMacroAtlas: false, nodes };
  if (!isPlainObject(hdr.sections) || !isPlainObject(hdr.crc32c)) {
    throw macroUnavailable("FSGA0001 header missing sections/crc32c objects.");
  }
  const readSpan = (name) => {
    const s = hdr.sections[name];
    const crc = hdr.crc32c[name];
    if (!isPlainObject(s) || !Number.isSafeInteger(crc) || crc < 0 || crc > 0xffffffff) {
      throw macroUnavailable(`FSGA0001 missing/invalid section metadata or crc32c for '${name}'.`);
    }
    const offset = requireStrictInt(s.offset, `fsga.sections.${name}.offset`, 16 + hdrBytes.byteLength);
    const nbytes = requireStrictInt(s.nbytes, `fsga.sections.${name}.nbytes`, 1);
    if ((offset & 63) !== 0 || (fileSize !== null && offset + nbytes > fileSize)) {
      throw macroUnavailable(`FSGA0001 section '${name}' unaligned or out of bounds.`);
    }
    return { offset, nbytes, crc32c: crc >>> 0 };
  };
  const macroSpan = readSpan("macro_atlas");
  let buildLiveSpan = null;
  if (hdr.builtWithLiveBitset === true) {
    buildLiveSpan = readSpan("build_live_bitset");
    const expWords = Math.ceil(nodes / 64);
    if (buildLiveSpan.nbytes !== expWords * 8) {
      throw macroUnavailable(`FSGA0001 build_live_bitset nbytes=${buildLiveSpan.nbytes} != expected ${expWords * 8}.`);
    }
  }
  return {
    hasMacroAtlas: true,
    nodes,
    graphSha256: typeof hdr.graphSha256 === "string" ? hdr.graphSha256 : null,
    buildLiveBitsetSha256: typeof hdr.buildLiveBitsetSha256 === "string" ? hdr.buildLiveBitsetSha256 : null,
    macroSpan,
    buildLiveSpan,
  };
}

function checkLiveBitsetSubset(buildRaw, nodes, liveCheckFn) {
  if (buildRaw.byteLength % 8 !== 0) {
    throw macroUnavailable("FSGA0001 build_live_bitset length not divisible by 8.");
  }
  const dv = new DataView(buildRaw.buffer, buildRaw.byteOffset, buildRaw.byteLength);
  const words = buildRaw.byteLength / 8;
  const rem = nodes % 64;
  if (rem !== 0 && words > 0) {
    const tailMask = (1n << BigInt(rem)) - 1n;
    if ((dv.getBigUint64((words - 1) * 8, true) & ~tailMask) !== 0n) {
      throw macroUnavailable("FSGA0001 build_live_bitset trailing unused bits must be zero.");
    }
  }
  for (let i = 0; i < nodes; i++) {
    if (!liveCheckFn(i)) continue;
    const word = dv.getBigUint64((i >>> 6) * 8, true);
    if (((word >> BigInt(i & 63)) & 1n) === 0n) return false;
  }
  return true;
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function resolveMacroSource(graphManifest) {
  const maObj = isPlainObject(graphManifest?.planes?.macroAtlas) ? graphManifest.planes.macroAtlas : null;
  const saObj = isPlainObject(graphManifest?.planes?.surpriseAtlas) ? graphManifest.planes.surpriseAtlas : null;
  if (maObj) {
    if (maObj.kind !== undefined && maObj.kind !== "fsma1" && maObj.kind !== "macro_atlas_v1") {
      throw macroUnavailable(`Unsupported macroAtlas plane kind '${String(maObj.kind)}'.`);
    }
    if (maObj.format !== undefined && maObj.format !== "fsma_v1") {
      throw macroUnavailable(`Unsupported macroAtlas plane format '${String(maObj.format)}'.`);
    }
    if (maObj.embeddedInSurpriseAtlas !== undefined && typeof maObj.embeddedInSurpriseAtlas !== "boolean") {
      throw macroUnavailable("planes.macroAtlas.embeddedInSurpriseAtlas must be a boolean.");
    }
    const expectedNodes =
      maObj.nodes === undefined ? null : requireStrictInt(maObj.nodes, "planes.macroAtlas.nodes", 0);
    if (maObj.embeddedInSurpriseAtlas === true) {
      if (!saObj) throw macroUnavailable("planes.macroAtlas.embeddedInSurpriseAtlas=true requires planes.surpriseAtlas.");
      return {
        kind: "embedded",
        relPath: validateRelativeAssetPath(saObj.path ?? saObj.url, "planes.surpriseAtlas.path"),
        byteLength: saObj.byteLength === undefined ? null : requireStrictInt(saObj.byteLength, "planes.surpriseAtlas.byteLength", 16),
        expectedNodes,
      };
    }
    return {
      kind: "standalone",
      relPath: validateRelativeAssetPath(maObj.path ?? maObj.url, "planes.macroAtlas.path"),
      byteLength: maObj.byteLength === undefined ? null : requireStrictInt(maObj.byteLength, "planes.macroAtlas.byteLength", 1),
      sha256: maObj.sha256 ?? null,
      expectedNodes,
    };
  }
  if (saObj && saObj.hasMacroAtlas === true) {
    return {
      kind: "embedded",
      relPath: validateRelativeAssetPath(saObj.path ?? saObj.url, "planes.surpriseAtlas.path"),
      byteLength: saObj.byteLength === undefined ? null : requireStrictInt(saObj.byteLength, "planes.surpriseAtlas.byteLength", 16),
      expectedNodes: saObj.nodes === undefined ? null : requireStrictInt(saObj.nodes, "planes.surpriseAtlas.nodes", 0),
    };
  }
  return null;
}

async function fetchFsmaSourceBytes({
  key,
  baseOffset,
  payloadLen,
  expectedCrc32c,
  expectedSha256,
  expectedNodes,
  manifestDeclaredPublic,
  transport,
}) {
  if (payloadLen !== null && payloadLen < FSMA_HDR_BYTES) {
    throw macroUnavailable(`macroAtlas payload size ${payloadLen} B < ${FSMA_HDR_BYTES} B.`);
  }
  const useSizedRead = payloadLen === null && typeof transport.getRangeBytesWithSize === "function";
  // Header-only Range GET BEFORE reading body so invalid headers and >16 MiB enclave_private fail closed without OOM.
  let prefix;
  let actualTotalSize = payloadLen;
  if (useSizedRead) {
    const res = await transport.getRangeBytesWithSize(key, baseOffset, baseOffset + FSMA_HDR_BYTES);
    prefix = res.bytes;
    actualTotalSize = res.size;
  } else {
    prefix = await transport.getRangeBytes(key, baseOffset, baseOffset + FSMA_HDR_BYTES);
  }
  const hdr = parseFsmaHeaderJs(prefix);
  if (!hdr.isZlib) {
    const metaEndRel = FSMA_HDR_BYTES + hdr.metaLen;
    if (actualTotalSize !== null && metaEndRel > actualTotalSize) {
      throw macroUnavailable("FSMA0001 metadata length exceeds payload.");
    }
    const metaRaw = await transport.getRangeBytes(key, baseOffset + FSMA_HDR_BYTES, baseOffset + metaEndRel);
    const meta = parseFsmaMetaJsonJs(metaRaw, expectedNodes, manifestDeclaredPublic);
    const bodyLen = fsmaBodyByteLength(hdr, meta.nodes);
    const totalLen = FSMA_HDR_BYTES + bodyLen;
    if (actualTotalSize !== null && actualTotalSize !== totalLen) {
      throw macroUnavailable(
        `FSMA0001 body length mismatch: got ${actualTotalSize - FSMA_HDR_BYTES} B, expected ${bodyLen} B.`,
      );
    }
    if (bodyLen > FSMA_MAX_UNCOMPRESSED_BYTES) {
      throw macroUnavailable(`FSMA0001 raw payload ${bodyLen} B exceeds cap ${FSMA_MAX_UNCOMPRESSED_BYTES} B.`);
    }
    const restLen = bodyLen - hdr.metaLen;
    const rest =
      restLen > 0
        ? await transport.getRangeBytes(key, baseOffset + metaEndRel, baseOffset + totalLen)
        : new Uint8Array(0);
    if (expectedCrc32c !== null || expectedSha256) {
      const full = concatBytes([prefix, metaRaw, rest]);
      if (expectedCrc32c !== null) {
        const gotCrc = crc32c(full) >>> 0;
        if (gotCrc !== expectedCrc32c >>> 0) {
          throw macroUnavailable(
            `FSGA0001 section 'macro_atlas' CRC32C mismatch: expected 0x${(expectedCrc32c >>> 0).toString(16)}, got 0x${gotCrc.toString(16)}.`,
          );
        }
      }
      await verifySha256Optional(full, expectedSha256, "macroAtlas");
    }
    return parseFsmaBodyArraysJs(hdr, meta, concatBytes([metaRaw, rest]));
  }
  if (payloadLen === null) {
    const full = await transport.getWholeBytes(key);
    await verifySha256Optional(full, expectedSha256, "macroAtlas");
    return parseFsmaBytesJs(full, { expectedNodes, manifestDeclaredPublic });
  }
  if (payloadLen > FSMA_MAX_UNCOMPRESSED_BYTES) {
    throw macroUnavailable(`FSMA0001 compressed payload ${payloadLen} B exceeds cap ${FSMA_MAX_UNCOMPRESSED_BYTES} B.`);
  }
  const compBody = await transport.getRangeBytes(key, baseOffset + FSMA_HDR_BYTES, baseOffset + payloadLen);
  const full = concatBytes([prefix, compBody]);
  if (expectedCrc32c !== null) {
    const gotCrc = crc32c(full) >>> 0;
    if (gotCrc !== expectedCrc32c >>> 0) {
      throw macroUnavailable(
        `FSGA0001 section 'macro_atlas' CRC32C mismatch: expected 0x${(expectedCrc32c >>> 0).toString(16)}, got 0x${gotCrc.toString(16)}.`,
      );
    }
  }
  await verifySha256Optional(full, expectedSha256, "macroAtlas");
  return parseFsmaBytesJs(full, { expectedNodes, manifestDeclaredPublic });
}

function makeDocLiveFn(liveBitset) {
  if (!liveBitset) return () => true;
  if (typeof liveBitset === "function") return liveBitset;
  if (liveBitset instanceof Set) return (id) => liveBitset.has(id);
  if (liveBitset instanceof BigUint64Array) {
    return (id) => ((liveBitset[id >>> 6] ?? 0n) & (1n << BigInt(id & 63))) !== 0n;
  }
  if (liveBitset instanceof Uint8Array) {
    return (id) => ((liveBitset[id >>> 3] ?? 0) & (1 << (id & 7))) !== 0;
  }
  return () => true;
}

/**
 * Deterministically compacts a macro-atlas MCP JSON response to `<= maxBytes` UTF-8 bytes,
 * matching `vpack-server/src/mcp.rs:cap_mcp_json_payload` (`super_edges` -> `global_churn_pills`
 * -> `global_predicate_pills` -> `supernodes`).
 */
export function capMacroMcpPayload(rawText, maxBytes = MCP_MAX_RESPONSE_BYTES) {
  if (UTF8_ENCODER.encode(rawText).byteLength <= maxBytes) return rawText;
  let obj;
  try {
    obj = JSON.parse(rawText);
  } catch {
    return JSON.stringify({
      truncated: true,
      truncated_reason: "mcp_64kib_cap",
      provenance_tier: "HYPOTHESIS_SIGNAL",
    });
  }
  if (!isPlainObject(obj)) return rawText;
  obj.truncated = true;
  obj.truncated_reason = "mcp_64kib_cap";
  let cardsOmitted = 0;
  let serialized = JSON.stringify(obj);
  for (const key of ["super_edges", "global_churn_pills", "global_predicate_pills", "supernodes"]) {
    while (UTF8_ENCODER.encode(serialized).byteLength > maxBytes) {
      if (!Array.isArray(obj[key]) || obj[key].length === 0) break;
      obj[key].pop();
      cardsOmitted += 1;
      obj.cards_omitted = cardsOmitted;
      serialized = JSON.stringify(obj);
    }
  }
  if (UTF8_ENCODER.encode(serialized).byteLength > maxBytes) {
    return JSON.stringify({
      truncated: true,
      truncated_reason: "mcp_64kib_cap",
      provenance_tier:
        typeof obj.provenance_tier === "string" ? obj.provenance_tier : "HYPOTHESIS_SIGNAL",
    });
  }
  return serialized;
}

/**
 * Creates the pure-JS `FSMA0001` macro-atlas handler (`0 B` WASM).
 */
export function createMacroHandler(options = {}) {
  const maxRangeBytes = options.maxRangeBytes ?? DEFAULT_MAX_RANGE_BYTES;
  const maxBridgeBytes = options.maxBridgeBytes ?? DEFAULT_MAX_BRIDGE_BYTES;
  const maxSubrequests = options.maxSubrequests ?? DEFAULT_MAX_SUBREQUESTS;

  return async function macro({
    catalog,
    graphManifest,
    manifestPrefix = "",
    body = {},
    bucket,
    transport = null,
    ctx = null,
    liveBitset = null,
  }) {
    if (!isPlainObject(body)) throw badRequest("Request body must be a JSON object.");
    for (const key of Object.keys(body)) {
      if (!MACRO_ALLOWED_KEYS.has(key)) throw badRequest(`Unsupported radar macro parameter: ${key}.`);
    }
    const hasMode = hasOwn(body, "mode");
    const hasOp = hasOwn(body, "operation");
    if (hasMode && (typeof body.mode !== "string" || !VALID_MACRO_MODES.has(body.mode))) {
      throw badRequest("mode must be 'scan' or 'hotspots'.");
    }
    if (hasOp && (typeof body.operation !== "string" || !VALID_MACRO_MODES.has(body.operation))) {
      throw badRequest("operation must be 'scan' or 'hotspots'.");
    }
    if (hasMode && hasOp && body.mode !== body.operation) {
      throw badRequest("Conflicting 'mode' and 'operation' fields.");
    }
    if (hasOwn(body, "collection") && typeof body.collection !== "string") {
      throw badRequest("collection must be a string.");
    }
    if (hasOwn(body, "configVersion") && typeof body.configVersion !== "string") {
      throw badRequest("configVersion must be a string.");
    }
    const topK = hasOwn(body, "top_k") ? body.top_k : DEFAULT_MACRO_TOP_K;
    if (!Number.isSafeInteger(topK) || topK < 0 || topK > MAX_MACRO_TOP_K) {
      throw badRequest(`top_k must be an integer in 0..=${MAX_MACRO_TOP_K}.`);
    }
    const sortBy = hasOwn(body, "sort_by") ? body.sort_by : "surprise";
    if (typeof sortBy !== "string" || !VALID_MACRO_SORT_BY.has(sortBy)) {
      throw badRequest(`sort_by must be one of ${Array.from(VALID_MACRO_SORT_BY).sort().join(", ")}.`);
    }
    const includeGlobalPills = hasOwn(body, "include_global_pills")
      ? parseStrictBool(body.include_global_pills, "include_global_pills")
      : true;
    if (hasOwn(body, "resolve_ids")) parseStrictBool(body.resolve_ids, "resolve_ids");
    const fallbackBuild = hasOwn(body, "fallback_build")
      ? parseStrictBool(body.fallback_build, "fallback_build")
      : false;

    // Fail closed with 403 strictly BEFORE checking missing atlas / fallback_build (501) or reading bytes.
    const scopeCheck = inspectMacroManifestScope(graphManifest);
    if (scopeCheck.blocked) throw disclosureRefused(scopeCheck.reason);

    const source = resolveMacroSource(graphManifest);
    if (!source) {
      const msg = fallbackBuild
        ? "fallback_build=true is not supported in Cloudflare Worker; provide a pre-built FSMA0001 macroAtlas."
        : "Archive does not contain a pre-built macroAtlas (.fsma) or embedded FSGA0001 macro_atlas section; pass fallback_build=True to compute in-memory.";
      throw new DdkWireError(501, "search_not_supported", "unsupported", msg);
    }
    if (!bucket && !transport) {
      throw macroUnavailable("ROW_SEARCH_BUCKET/SEARCH_BUCKET binding is missing.");
    }
    const ownedTransport =
      transport ??
      new R2RangeTransport(bucket, {
        ctx,
        wasm: null,
        maxSubrequests,
        maxRangeBytes,
        maxBridgeBytes,
      });
    const isDocLive = makeDocLiveFn(liveBitset);
    const assetKey = resolveAssetKey(manifestPrefix, source.relPath);
    let parsed;
    let atlasSource;
    let liveCompatible = true;
    try {
      if (source.kind === "embedded") {
        const fsgaPrefix = await ownedTransport.getRangeBytes(assetKey, 0, 16);
        let magic = "";
        for (let i = 0; i < 8; i++) magic += String.fromCharCode(fsgaPrefix[i]);
        if (magic !== FSGA_V1_MAGIC) throw macroUnavailable("Invalid FSGA0001 magic header.");
        const pdv = new DataView(fsgaPrefix.buffer, fsgaPrefix.byteOffset, fsgaPrefix.byteLength);
        const hdrLenBig = pdv.getBigUint64(8, true);
        if (hdrLenBig < 1n || hdrLenBig > BigInt(FSGA_MAX_HEADER_BYTES)) {
          throw macroUnavailable(`Invalid FSGA0001 hdr_len=${hdrLenBig}.`);
        }
        const hdrLen = Number(hdrLenBig);
        if (source.byteLength !== null && 16 + hdrLen > source.byteLength) {
          throw macroUnavailable("FSGA0001 hdr_len exceeds file byteLength.");
        }
        const fsgaHdrBytes = await ownedTransport.getRangeBytes(assetKey, 16, 16 + hdrLen);
        const fsgaHdr = parseFsgaMacroHeaderJs(fsgaHdrBytes, source.byteLength, source.expectedNodes);
        if (!fsgaHdr.hasMacroAtlas) {
          throw new DdkWireError(501, "search_not_supported", "unsupported", "FSGA0001 sidecar does not contain a macro_atlas section.");
        }
        const declaredGraphSha = graphManifest?.assets?.graph?.sha256;
        if (
          typeof declaredGraphSha === "string" &&
          fsgaHdr.graphSha256 &&
          declaredGraphSha.replace(/^sha256:/i, "").toLowerCase() !== fsgaHdr.graphSha256.toLowerCase()
        ) {
          throw macroUnavailable("FSGA0001 graphSha256 does not match graph manifest.");
        }
        parsed = await fetchFsmaSourceBytes({
          key: assetKey,
          baseOffset: fsgaHdr.macroSpan.offset,
          payloadLen: fsgaHdr.macroSpan.nbytes,
          expectedCrc32c: fsgaHdr.macroSpan.crc32c,
          expectedSha256: null,
          expectedNodes: fsgaHdr.nodes,
          manifestDeclaredPublic: scopeCheck.manifestDeclaredPublic,
          transport: ownedTransport,
        });
        atlasSource = "fsga_macro_atlas";
        if (fsgaHdr.buildLiveSpan) {
          const bsRaw = await ownedTransport.getRangeBytes(
            assetKey,
            fsgaHdr.buildLiveSpan.offset,
            fsgaHdr.buildLiveSpan.offset + fsgaHdr.buildLiveSpan.nbytes,
          );
          const bsCrc = crc32c(bsRaw) >>> 0;
          if (bsCrc !== fsgaHdr.buildLiveSpan.crc32c >>> 0) {
            throw macroUnavailable("FSGA0001 section 'build_live_bitset' CRC32C mismatch.");
          }
          await verifySha256Optional(bsRaw, fsgaHdr.buildLiveBitsetSha256, "build_live_bitset");
          liveCompatible = checkLiveBitsetSubset(bsRaw, parsed.nodes, isDocLive);
        }
      } else {
        parsed = await fetchFsmaSourceBytes({
          key: assetKey,
          baseOffset: 0,
          payloadLen: source.byteLength,
          expectedCrc32c: null,
          expectedSha256: source.sha256,
          expectedNodes: source.expectedNodes,
          manifestDeclaredPublic: scopeCheck.manifestDeclaredPublic,
          transport: ownedTransport,
        });
        atlasSource = "fsma_macro_atlas";
      }
    } catch (err) {
      if (isSubrequestBudgetError(err)) {
        throw new DdkWireError(504, "search_interrupted", "interrupted", "Subrequest budget exhausted during FSMA0001 macro-atlas read.");
      }
      throw err;
    }

    const ranked = parsed.supernodes
      .slice()
      .sort((a, b) => {
        const [ap, as] = macroSortTuple(a, sortBy);
        const [bp, bs] = macroSortTuple(b, sortBy);
        if (bp !== ap) return bp - ap;
        if (bs !== as) return bs - as;
        return a.comm_id - b.comm_id;
      })
      .slice(0, Math.min(topK, parsed.supernodes.length));

    const rankedSlot = new Map();
    const samplesByIdx = ranked.map((sn, i) => {
      rankedSlot.set(sn.comm_id, i);
      return [];
    });
    let remainingSlots = ranked.length;
    for (let nid = 0; nid < parsed.nodeToComm.length && remainingSlots > 0; nid++) {
      const cid = parsed.nodeToComm[nid];
      if (cid === FSMA_UNASSIGNED_COMM_U32) continue;
      const idx = rankedSlot.get(cid);
      if (idx === undefined || samplesByIdx[idx].length >= MACRO_SAMPLE_NODES_PER_SUPER) continue;
      if (!isDocLive(nid)) continue;
      samplesByIdx[idx].push(nid);
      if (samplesByIdx[idx].length === MACRO_SAMPLE_NODES_PER_SUPER) remainingSlots -= 1;
    }

    const supernodesOut = ranked.map((sn, i) => ({
      comm_id: sn.comm_id,
      node_count: sn.node_count,
      internal_edges: sn.internal_edges,
      cut_edges: sn.cut_edges,
      ext_super_neighbors: sn.ext_super_neighbors,
      max_k_core: sn.max_k_core,
      mean_k_core: roundHalfEven(sn.mean_k_core, 5),
      conflict_edges: sn.conflict_edges,
      conflict_density: roundHalfEven(sn.conflict_density, 6),
      curl_energy: roundHalfEven(sn.curl_energy, 6),
      curl_energy_per_edge: roundHalfEven(sn.curl_energy_per_edge, 6),
      curl_all_frac: roundHalfEven(sn.curl_all_frac, 6),
      bridge_entropy: roundHalfEven(sn.bridge_entropy, 6),
      temporal_burst: roundHalfEven(sn.temporal_burst, 6),
      surprise_score: roundHalfEven(sn.surprise_score, 6),
      density: roundHalfEven(sn.internal_edges / Math.max(1, sn.node_count), 5),
      flags: sn.flags,
      sample_nodes: samplesByIdx[i],
    }));

    const seSorted = parsed.superEdges.slice().sort(
      (a, b) => b.edge_count - a.edge_count || a.src_comm - b.src_comm || a.dst_comm - b.dst_comm,
    );
    const superEdgesTotal = seSorted.length;
    const superEdgesOut = seSorted.slice(0, MAX_INLINE_SUPER_EDGES);

    const predPillsOut = includeGlobalPills ? parsed.predPills : [];
    const churnPillsOut = includeGlobalPills
      ? parsed.churnPills.map((p) => ({ ...p, sample_nodes: p.sample_nodes.filter((nid) => isDocLive(nid)) }))
      : [];

    return {
      provenance_tier: "HYPOTHESIS_SIGNAL",
      atlas_source: atlasSource,
      atlas_live_compatible: liveCompatible,
      stpgc_beta1_invariant: true,
      nodes: parsed.nodes,
      edges: parsed.edges,
      num_supernodes: parsed.supernodes.length,
      num_super_edges: superEdgesTotal,
      sort_by: sortBy,
      top_k: topK,
      stpgc: parsed.stpgc,
      supernodes: supernodesOut,
      super_edges: superEdgesOut,
      super_edges_total: superEdgesTotal,
      global_predicate_pills: predPillsOut,
      global_churn_pills: churnPillsOut,
      collection: hasOwn(body, "collection") ? body.collection : (graphManifest?.catalog || catalog || ""),
      configVersion: hasOwn(body, "configVersion") ? body.configVersion : "",
    };
  };
}
