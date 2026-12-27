/**
 * Pure ESM helpers for `exactKeysV2Shards` validation, `sha256_compact_be_u32_mod` shard
 * routing, shared `FSEK0002` meta integrity checks, and bounded ref-counted LRU caching.
 *
 * Dependency tier: `resolve_routes.mjs` only (reuses `createBoundedMetaLru` and
 * `exactKeyShardId`); zero WASM, zero circular imports, Cloudflare Web Standards only.
 */

import { createBoundedMetaLru, exactKeyShardId } from "./resolve_routes.mjs";

export const FSEK2_SHARDS_MANIFEST_VERSION = "1";
export const FSEK2_COMPACT_SHARD_HASH_ALGORITHM = "sha256_compact_be_u32_mod";
export const MAX_FSEK2_SHARD_COUNT = 65_536;

const FSEK2_PAGE_BYTES = 4096;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OFFSET_FIELDS = ["offset", "byteOffset", "length"];
const SINGLE_SHARD_V2_KEYS = ["exactKeysV2Meta", "exactKeysV2Pages", "exactKeysV2Ext"];
// Complete Unicode 15.1.0 CaseFolding (C+F) delta vs String.prototype.toLowerCase(),
// matching Python `str.casefold()` exactly (125 entries + 3 Cherokee ranges below = 297 code points).
const CASEFOLD_MAP = new Map([
  ["\u00b5", "\u03bc"], ["\u00df", "ss"], ["\u0149", "\u02bcn"], ["\u017f", "s"],
  ["\u01f0", "j\u030c"], ["\u0345", "\u03b9"], ["\u0390", "\u03b9\u0308\u0301"], ["\u03b0", "\u03c5\u0308\u0301"],
  ["\u03c2", "\u03c3"], ["\u03d0", "\u03b2"], ["\u03d1", "\u03b8"], ["\u03d5", "\u03c6"],
  ["\u03d6", "\u03c0"], ["\u03f0", "\u03ba"], ["\u03f1", "\u03c1"], ["\u03f5", "\u03b5"],
  ["\u0587", "\u0565\u0582"], ["\u1c80", "\u0432"], ["\u1c81", "\u0434"], ["\u1c82", "\u043e"],
  ["\u1c83", "\u0441"], ["\u1c84", "\u0442"], ["\u1c85", "\u0442"], ["\u1c86", "\u044a"],
  ["\u1c87", "\u0463"], ["\u1c88", "\ua64b"], ["\u1e96", "h\u0331"], ["\u1e97", "t\u0308"],
  ["\u1e98", "w\u030a"], ["\u1e99", "y\u030a"], ["\u1e9a", "a\u02be"], ["\u1e9b", "\u1e61"],
  ["\u1e9e", "ss"], ["\u1f50", "\u03c5\u0313"], ["\u1f52", "\u03c5\u0313\u0300"], ["\u1f54", "\u03c5\u0313\u0301"],
  ["\u1f56", "\u03c5\u0313\u0342"], ["\u1f80", "\u1f00\u03b9"], ["\u1f81", "\u1f01\u03b9"], ["\u1f82", "\u1f02\u03b9"],
  ["\u1f83", "\u1f03\u03b9"], ["\u1f84", "\u1f04\u03b9"], ["\u1f85", "\u1f05\u03b9"], ["\u1f86", "\u1f06\u03b9"],
  ["\u1f87", "\u1f07\u03b9"], ["\u1f88", "\u1f00\u03b9"], ["\u1f89", "\u1f01\u03b9"], ["\u1f8a", "\u1f02\u03b9"],
  ["\u1f8b", "\u1f03\u03b9"], ["\u1f8c", "\u1f04\u03b9"], ["\u1f8d", "\u1f05\u03b9"], ["\u1f8e", "\u1f06\u03b9"],
  ["\u1f8f", "\u1f07\u03b9"], ["\u1f90", "\u1f20\u03b9"], ["\u1f91", "\u1f21\u03b9"], ["\u1f92", "\u1f22\u03b9"],
  ["\u1f93", "\u1f23\u03b9"], ["\u1f94", "\u1f24\u03b9"], ["\u1f95", "\u1f25\u03b9"], ["\u1f96", "\u1f26\u03b9"],
  ["\u1f97", "\u1f27\u03b9"], ["\u1f98", "\u1f20\u03b9"], ["\u1f99", "\u1f21\u03b9"], ["\u1f9a", "\u1f22\u03b9"],
  ["\u1f9b", "\u1f23\u03b9"], ["\u1f9c", "\u1f24\u03b9"], ["\u1f9d", "\u1f25\u03b9"], ["\u1f9e", "\u1f26\u03b9"],
  ["\u1f9f", "\u1f27\u03b9"], ["\u1fa0", "\u1f60\u03b9"], ["\u1fa1", "\u1f61\u03b9"], ["\u1fa2", "\u1f62\u03b9"],
  ["\u1fa3", "\u1f63\u03b9"], ["\u1fa4", "\u1f64\u03b9"], ["\u1fa5", "\u1f65\u03b9"], ["\u1fa6", "\u1f66\u03b9"],
  ["\u1fa7", "\u1f67\u03b9"], ["\u1fa8", "\u1f60\u03b9"], ["\u1fa9", "\u1f61\u03b9"], ["\u1faa", "\u1f62\u03b9"],
  ["\u1fab", "\u1f63\u03b9"], ["\u1fac", "\u1f64\u03b9"], ["\u1fad", "\u1f65\u03b9"], ["\u1fae", "\u1f66\u03b9"],
  ["\u1faf", "\u1f67\u03b9"], ["\u1fb2", "\u1f70\u03b9"], ["\u1fb3", "\u03b1\u03b9"], ["\u1fb4", "\u03ac\u03b9"],
  ["\u1fb6", "\u03b1\u0342"], ["\u1fb7", "\u03b1\u0342\u03b9"], ["\u1fbc", "\u03b1\u03b9"], ["\u1fbe", "\u03b9"],
  ["\u1fc2", "\u1f74\u03b9"], ["\u1fc3", "\u03b7\u03b9"], ["\u1fc4", "\u03ae\u03b9"], ["\u1fc6", "\u03b7\u0342"],
  ["\u1fc7", "\u03b7\u0342\u03b9"], ["\u1fcc", "\u03b7\u03b9"], ["\u1fd2", "\u03b9\u0308\u0300"], ["\u1fd3", "\u03b9\u0308\u0301"],
  ["\u1fd6", "\u03b9\u0342"], ["\u1fd7", "\u03b9\u0308\u0342"], ["\u1fe2", "\u03c5\u0308\u0300"], ["\u1fe3", "\u03c5\u0308\u0301"],
  ["\u1fe4", "\u03c1\u0313"], ["\u1fe6", "\u03c5\u0342"], ["\u1fe7", "\u03c5\u0308\u0342"], ["\u1ff2", "\u1f7c\u03b9"],
  ["\u1ff3", "\u03c9\u03b9"], ["\u1ff4", "\u03ce\u03b9"], ["\u1ff6", "\u03c9\u0342"], ["\u1ff7", "\u03c9\u0342\u03b9"],
  ["\u1ffc", "\u03c9\u03b9"], ["\ufb00", "ff"], ["\ufb01", "fi"], ["\ufb02", "fl"],
  ["\ufb03", "ffi"], ["\ufb04", "ffl"], ["\ufb05", "st"], ["\ufb06", "st"],
  ["\ufb13", "\u0574\u0576"], ["\ufb14", "\u0574\u0565"], ["\ufb15", "\u0574\u056b"], ["\ufb16", "\u057e\u0576"],
  ["\ufb17", "\u0574\u056d"],
]);

function casefoldCodePoint(ch) {
  const mapped = CASEFOLD_MAP.get(ch);
  if (mapped !== undefined) return mapped;
  const cp = ch.codePointAt(0);
  // Cherokee casefold targets uppercase (U+13A0..U+13F5) rather than JS toLowerCase().
  if (cp >= 0x13a0 && cp <= 0x13f5) return ch;
  if (cp >= 0x13f8 && cp <= 0x13fd) return String.fromCodePoint(cp - 8);
  if (cp >= 0xab70 && cp <= 0xabbf) return String.fromCodePoint(cp - 0x97d0);
  return ch.toLowerCase();
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasDefinedOwnProp(obj, key) {
  return Boolean(obj) && Object.hasOwn(obj, key) && obj[key] !== undefined && obj[key] !== null;
}

/**
 * Matches Python `fast_search.exact_stage0.compact_exact_key(text)` (`NFKC + casefold`,
 * alphanumeric runs concatenated without separators) so case, punctuation, whitespace, and
 * NFKC variants route to the same standalone `FSEK0002` shard.
 */
export function compactExactKey(text) {
  const nfkc = String(text ?? "").normalize("NFKC");
  let folded = "";
  for (const ch of nfkc) {
    folded += casefoldCodePoint(ch);
  }
  return folded.replace(/[^\p{L}\p{N}]+/gu, "");
}

function assertNoForbiddenKeys(obj, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden key in ${label}`);
    }
  }
}

function assertOptionalSafeInt(obj, field, label, { min = 0, descriptor = "non-negative" } = {}) {
  if (!Object.hasOwn(obj, field) || obj[field] === undefined) return undefined;
  const val = obj[field];
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min) {
    throw new Error(`Invalid ${label}.${field}: expected ${descriptor} safe integer`);
  }
  return val;
}

function assertOptionalNonNegInt(obj, field, label) {
  return assertOptionalSafeInt(obj, field, label, { min: 0, descriptor: "non-negative" });
}

function hasMinCodePoints(text, minCodePoints = 2) {
  if (minCodePoints <= 0) return true;
  // Count Unicode code points (not UTF-16 code units) without array allocation.
  const iter = text[Symbol.iterator]();
  for (let i = 0; i < minCodePoints; i++) {
    if (iter.next().done) return false;
  }
  return true;
}

/**
 * Returns true iff `compactExactKey(identifier)` contains at least `minCodePoints`
 * Unicode code points (matching Python `len(compact) >= n` and Rust `comp.chars().count() >= n`).
 */
export function hasMinCompactCodePoints(identifier, minCodePoints = 2) {
  return hasMinCodePoints(compactExactKey(identifier), minCodePoints);
}

function assertSafeRelativeShardUrl(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > 1024) {
    throw new Error(`Invalid ${label}: expected non-empty relative path string`);
  }
  if (
    rawUrl.startsWith("/") ||
    rawUrl.endsWith("/") ||
    rawUrl.includes("\\") ||
    rawUrl.includes("?") ||
    rawUrl.includes("#") ||
    rawUrl.includes("://")
  ) {
    throw new Error(`Invalid ${label}: disallowed path syntax`);
  }
  for (let i = 0; i < rawUrl.length; i++) {
    const code = rawUrl.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new Error(`Invalid ${label}: control character not allowed`);
    }
  }
  const parts = rawUrl.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Invalid ${label}: unsafe path segment`);
    }
  }
  return rawUrl;
}

function validateShardAsset(
  rawAsset,
  label,
  { resolver, resolveBundleAsset, normalizeSha256Hex, isPages = false },
) {
  if (!isPlainObject(rawAsset)) {
    throw new Error(`Invalid ${label}: expected asset object`);
  }
  assertNoForbiddenKeys(rawAsset, label);
  const url = assertSafeRelativeShardUrl(rawAsset.url, `${label}.url`);
  const nbytes = assertOptionalNonNegInt(rawAsset, "nbytes", label);
  if (isPages && nbytes !== undefined && nbytes % FSEK2_PAGE_BYTES !== 0) {
    throw new Error(`Invalid ${label}.nbytes: must be a multiple of ${FSEK2_PAGE_BYTES}`);
  }
  for (const field of OFFSET_FIELDS) {
    assertOptionalNonNegInt(rawAsset, field, label);
  }
  if (Object.hasOwn(rawAsset, "sha256") && rawAsset.sha256 !== undefined && rawAsset.sha256 !== null) {
    normalizeSha256Hex(rawAsset.sha256, `${label}.sha256`);
  }
  try {
    return resolveBundleAsset(resolver, { ...rawAsset, url });
  } catch {
    // Do not propagate resolved R2 object keys in error messages.
    throw new Error(`Failed to resolve ${label}`);
  }
}

/**
 * Validates parsed `ExactKeyV2RangeHandle.metaJson()` against manifest declarations.
 */
export function validateFsek2EngineMeta(
  meta,
  { numDocs, pagesAsset, extAsset, normalizeSha256Hex },
) {
  if (!isPlainObject(meta)) {
    throw new Error("exact_keys_v2 metaJson must be an object");
  }
  if (meta.numDocs !== numDocs) {
    throw new Error(`exact_keys_v2 numDocs=${String(meta.numDocs)} != manifest numDocs=${String(numDocs)}`);
  }
  if (!Number.isSafeInteger(meta.pageBytes) || meta.pageBytes !== FSEK2_PAGE_BYTES) {
    throw new Error(`exact_keys_v2 invalid pageBytes=${String(meta.pageBytes)}`);
  }
  if (!Number.isSafeInteger(meta.pagesBytes) || meta.pagesBytes < 0 || meta.pagesBytes % FSEK2_PAGE_BYTES !== 0) {
    throw new Error(`exact_keys_v2 invalid pagesBytes=${String(meta.pagesBytes)}`);
  }
  const declaredPagesBytes = pagesAsset?.assetMeta?.nbytes;
  if (declaredPagesBytes !== undefined && declaredPagesBytes !== meta.pagesBytes) {
    throw new Error(
      `exact_keys_v2 pagesBytes=${meta.pagesBytes} != manifest exactKeysV2Pages.nbytes=${declaredPagesBytes}`,
    );
  }
  const declaredPagesSha = pagesAsset?.assetMeta?.sha256;
  if (declaredPagesSha !== undefined && declaredPagesSha !== null) {
    const pagesShaHex = normalizeSha256Hex(declaredPagesSha, "exactKeysV2Pages.sha256");
    if (pagesShaHex !== meta.pagesSha256) {
      throw new Error("exact_keys_v2 pagesSha256 mismatch");
    }
  }
  if (!Number.isSafeInteger(meta.extBytes) || meta.extBytes < 0) {
    throw new Error(`exact_keys_v2 invalid extBytes=${String(meta.extBytes)}`);
  }
  if (meta.extBytes > 0) {
    if (!extAsset) {
      throw new Error("exact_keys_v2 declares extBytes > 0 without exactKeysV2Ext");
    }
    const declaredExtBytes = extAsset?.assetMeta?.nbytes;
    if (declaredExtBytes !== undefined && declaredExtBytes !== meta.extBytes) {
      throw new Error(
        `exact_keys_v2 extBytes=${meta.extBytes} != manifest exactKeysV2Ext.nbytes=${declaredExtBytes}`,
      );
    }
    const declaredExtSha = extAsset?.assetMeta?.sha256;
    if (declaredExtSha !== undefined && declaredExtSha !== null) {
      const extShaHex = normalizeSha256Hex(declaredExtSha, "exactKeysV2Ext.sha256");
      if (extShaHex !== meta.extSha256) {
        throw new Error("exact_keys_v2 extSha256 mismatch");
      }
    }
  }
}

/**
 * Parses and strictly validates top-level `manifest.exactKeysV2Shards`.
 * Requires `hashAlgorithm === "sha256_compact_be_u32_mod"` so standalone `/v1/search`
 * case/punctuation/NFKC folding cannot silently miss shards. Fails closed on conflicts
 * with `assets.exactKeysV2*`, falsy asset entries, non-power-of-2 shard counts, duplicate
 * or OOB shard IDs, mismatched `pinnedMetaBytes`, invalid offsets, or unsafe URLs.
 */
export function parseExactKeysV2ShardsManifest(
  raw,
  { assets, resolver, resolveBundleAsset, normalizeSha256Hex },
) {
  if (hasDefinedOwnProp(assets, "exactKeysV2Shards")) {
    throw new Error("Misplaced assets.exactKeysV2Shards: declare exactKeysV2Shards at manifest top level");
  }
  if (raw === undefined || raw === null) {
    return null;
  }
  if (assets && SINGLE_SHARD_V2_KEYS.some((k) => hasDefinedOwnProp(assets, k))) {
    throw new Error(
      "Conflicting exactKeysV2 manifest: cannot combine exactKeysV2Shards with single-shard assets.exactKeysV2*",
    );
  }
  if (!isPlainObject(raw)) {
    throw new Error("range_manifest.json exactKeysV2Shards must be an object");
  }
  assertNoForbiddenKeys(raw, "exactKeysV2Shards");
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== FSEK2_SHARDS_MANIFEST_VERSION) {
    throw new Error(`Unsupported exactKeysV2Shards schemaVersion='${String(raw.schemaVersion)}'`);
  }
  const maxQueryTokens = assertOptionalSafeInt(raw, "maxQueryTokens", "exactKeysV2Shards", {
    min: 1,
    descriptor: "positive",
  });
  if (raw.hashAlgorithm !== FSEK2_COMPACT_SHARD_HASH_ALGORITHM) {
    throw new Error(
      `Unsupported exactKeysV2Shards hashAlgorithm='${String(raw.hashAlgorithm)}' (expected '${FSEK2_COMPACT_SHARD_HASH_ALGORITHM}')`,
    );
  }
  const shardCount = raw.shardCount;
  if (
    !Number.isSafeInteger(shardCount) ||
    shardCount < 1 ||
    shardCount > MAX_FSEK2_SHARD_COUNT ||
    (shardCount & (shardCount - 1)) !== 0
  ) {
    throw new Error(
      `Invalid exactKeysV2Shards shardCount=${String(shardCount)} (must be a power of 2 in 1..${MAX_FSEK2_SHARD_COUNT})`,
    );
  }
  if (!Array.isArray(raw.shards) || raw.shards.length > shardCount) {
    throw new Error("Invalid exactKeysV2Shards shards array");
  }
  const shardsById = new Map();
  for (let i = 0; i < raw.shards.length; i++) {
    const entry = raw.shards[i];
    const label = `exactKeysV2Shards.shards[${i}]`;
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid ${label}: expected object`);
    }
    assertNoForbiddenKeys(entry, label);
    const shardId = entry.shardId;
    if (!Number.isSafeInteger(shardId) || shardId < 0 || shardId >= shardCount) {
      throw new Error(`Invalid ${label}.shardId=${String(shardId)}`);
    }
    if (shardsById.has(shardId)) {
      throw new Error(`Duplicate exactKeysV2Shards shardId=${shardId}`);
    }
    const pinnedMetaBytes = assertOptionalNonNegInt(entry, "pinnedMetaBytes", label);
    assertOptionalNonNegInt(entry, "keys", label);
    assertOptionalNonNegInt(entry, "nodes", label);
    assertOptionalNonNegInt(entry, "rows", label);
    for (const field of OFFSET_FIELDS) {
      assertOptionalNonNegInt(entry, field, label);
    }
    const sAssets = entry.assets;
    if (!isPlainObject(sAssets)) {
      throw new Error(`Invalid ${label}.assets: expected object`);
    }
    assertNoForbiddenKeys(sAssets, `${label}.assets`);
    if (!hasDefinedOwnProp(sAssets, "exactKeysV2Meta") || !hasDefinedOwnProp(sAssets, "exactKeysV2Pages")) {
      throw new Error(`Incomplete ${label}.assets: exactKeysV2Meta and exactKeysV2Pages are required`);
    }
    const metaAsset = validateShardAsset(sAssets.exactKeysV2Meta, `${label}.assets.exactKeysV2Meta`, {
      resolver,
      resolveBundleAsset,
      normalizeSha256Hex,
    });
    if (
      pinnedMetaBytes !== undefined &&
      metaAsset?.assetMeta?.nbytes !== undefined &&
      metaAsset.assetMeta.nbytes !== pinnedMetaBytes
    ) {
      throw new Error(
        `Invalid ${label}.pinnedMetaBytes=${pinnedMetaBytes} != exactKeysV2Meta.nbytes=${metaAsset.assetMeta.nbytes}`,
      );
    }
    const pagesAsset = validateShardAsset(sAssets.exactKeysV2Pages, `${label}.assets.exactKeysV2Pages`, {
      resolver,
      resolveBundleAsset,
      normalizeSha256Hex,
      isPages: true,
    });
    let extAsset = null;
    if (hasDefinedOwnProp(sAssets, "exactKeysV2Ext")) {
      extAsset = validateShardAsset(sAssets.exactKeysV2Ext, `${label}.assets.exactKeysV2Ext`, {
        resolver,
        resolveBundleAsset,
        normalizeSha256Hex,
      });
    }
    shardsById.set(shardId, {
      shardId,
      pinnedMetaBytes,
      metaAsset,
      pagesAsset,
      extAsset,
    });
  }
  return {
    schemaVersion: FSEK2_SHARDS_MANIFEST_VERSION,
    hashAlgorithm: FSEK2_COMPACT_SHARD_HASH_ALGORITHM,
    shardCount,
    ...(maxQueryTokens !== undefined ? { maxQueryTokens } : {}),
    shardsById,
  };
}

/**
 * Selects the single shard descriptor for `identifier` via `compactExactKey` +
 * `sha256_compact_be_u32_mod` (`null` when `< 2` alphanumeric Unicode code points
 * or when the target shard is empty).
 */
export async function selectExactV2Shard(shardConfig, identifier) {
  const compact = compactExactKey(identifier);
  if (!hasMinCodePoints(compact, 2)) {
    return null;
  }
  const shardId = await exactKeyShardId(compact, shardConfig.shardCount);
  return shardConfig.shardsById.get(shardId) ?? null;
}

/**
 * Creates a bounded ref-counted metadata LRU for per-shard `ExactKeyV2RangeHandle` entries.
 */
export function createExactV2ShardLru({ maxEntries, onEvict }) {
  return createBoundedMetaLru({ maxEntries, onEvict });
}
