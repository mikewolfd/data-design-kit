/**
 * Pure ESM Cloudflare Worker handler for DDK `csr-v2` graph traversal
 * (`POST /{catalog}/graph/neighbors` and `POST /{catalog}/graph/paths`).
 *
 * Keeps **`0 B` pinned CSR directory**:
 *   - Wave 1: exact 32-byte `(entry, next_entry)` directory-pair Range GET.
 *   - Wave 2: adjacency slice Range GET (`currentCount * 33 B` on `currentOnly`,
 *     full `degree * 33 B` for historical/as-of queries).
 *
 * Uses WASM `decodeCsrNeighborsFromSlice` when exported, falling back cleanly to a
 * byte-identical pure-JS `DataView` `csr-v2` decoder matching `vpack-core/src/graph.rs`.
 */

import { crc32c, parseTextMeta } from "../vpack-webgpu/container.js";
import {
  capMacroMcpPayload,
  createMacroHandler,
  hasDuplicateJsonObjectKeys,
  inflateDeflateCappedJs,
  inspectMacroManifestScope,
  parseFsmaBytesJs,
  parseFsmaHeaderJs,
  parseStrictJsonBytes,
} from "./macro_routes.mjs";
export {
  capMacroMcpPayload,
  hasDuplicateJsonObjectKeys,
  inflateDeflateCappedJs,
  inspectMacroManifestScope,
  parseFsmaBytesJs,
  parseFsmaHeaderJs,
  parseStrictJsonBytes,
};
import {
  DEFAULT_MAX_BRIDGE_BYTES,
  DEFAULT_MAX_RANGE_BYTES,
  DEFAULT_MAX_SUBREQUESTS,
  R2RangeTransport,
} from "./r2_range_transport.mjs";
import {
  DDK_SCHEMA_VERSION,
  DEFAULT_MAX_FRAME_INFLATE_BYTES,
  DEFAULT_MAX_META_ENTRIES,
  DdkWireError,
  bytesToHex,
  canonicalEncodeKey,
  createBoundedMetaLru,
  ddkErrorResponse,
  exactComponentText,
  exactKeyShardId,
  hydrateFstxDocs,
  isSubrequestBudgetError,
  joinPrefixFromManifestKey,
  loadFsek2AndTextBundle,
  lookupFsek2Docs,
  resolveAssetKey,
} from "./resolve_routes.mjs";

const CSR_V2_DIR_ENTRY_BYTES = 16;
const CSR_RECORD_BYTES = 33;
const OPEN_ENDED_YEAR_SENTINEL = 65535;
const MAX_AS_OF_YEAR = 9999;
const ATTR_PRED_MASK = 0x0fffn;
const ATTR_CURRENT = 1n << 12n;
const ATTR_ASSERTED = 1n << 13n;
const ATTR_CONFLICT = 1n << 14n;
const ATTR_INVERSE = 1n << 15n;
const Q16_DENOM = 65535.0;
const RAW_SEQ_SEP = "\x1f";
const MAX_GRAPH_LIMIT = 100;
const MAX_PATHS_HOPS = 6;
const MAX_PATHS_FRONTIER = 32;
const MAX_BIBFS_DEGREE_LIMIT = 256;
const MAX_BIBFS_SUBREQUEST_RESERVE = 2;
const MAX_RECONSTRUCT_PATHS = 256;
const VALID_DIRECTIONS = new Set(["out", "in", "both"]);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });

const FSGX_V1_MAGIC = "FSGX0001";
const FSGX_V1_FORMAT = "graph_ext_meta_v1";
const FSGX_V1_SCHEMA_VERSION = 1;
const FSGX_HEADER_PREFIX_BYTES = 16;
const FSGX_MAX_HEADER_BYTES = 16 * 1024 * 1024;
const FSGX_ALIGN_BYTES = 64;
const FSGX_SEC_NODE_HUB_CLASS = "node_hub_class_u8";
const FSGX_SEC_EDGE_FLAGS = "edge_flags_u8";
const FSGX_SEC_EDGE_TIME_PRECISION = "edge_time_precision_u8";
const FSGX_SEC_EDGE_WEIGHT = "edge_weight_f32";
const FSGX_SEC_EDGE_SENTINEL = "edge_sentinel_i8";
const FSGX_VALID_SCOPES = new Set(["public", "enclave_private"]);
const FSGX_MAX_TIME_PRECISION = 5;
const FSGX_SHA256_RE = /^[0-9a-f]{64}$/;
const FSGX_EDGE_ELEM_BYTES = {
  [FSGX_SEC_EDGE_FLAGS]: 1,
  [FSGX_SEC_EDGE_TIME_PRECISION]: 1,
  [FSGX_SEC_EDGE_WEIGHT]: 4,
  [FSGX_SEC_EDGE_SENTINEL]: 1,
};
const FSGX_POLICY_ALLOWED_KEYS = new Set([
  "requiredFlagsMask",
  "requireConduitMask",
  "forbiddenFlagsMask",
  "excludeConduitMask",
  "neverTraverseMask",
  "blockConduitTransit",
  "allowConduitEndpoints",
  "excludeSentinels",
  "minSentinelCode",
  "maxSentinelCode",
  "rejectPositiveSentinels",
  "asOfDay",
  "queryStartDay",
  "queryEndDay",
  "includePossibleOverlap",
  "useFsgxWeights",
]);
const MS_PER_DAY = 86_400_000;

function align64(offset) {
  const rem = offset % FSGX_ALIGN_BYTES;
  return rem === 0 ? offset : offset + (FSGX_ALIGN_BYTES - rem);
}

function epochDayFromYear(year) {
  const d = new Date(0);
  d.setUTCFullYear(year, 0, 1);
  return Math.round(d.getTime() / MS_PER_DAY);
}

function evalTimeOverlapHalfOpenYear(startYear, endYear, precision, queryStartDay, queryEndDay) {
  const edgeStartDay = epochDayFromYear(startYear);
  if (endYear === null || endYear === OPEN_ENDED_YEAR_SENTINEL) {
    if (queryEndDay <= edgeStartDay) return "certain_inactive";
    return precision === 0 ? "certain_active" : "possible_overlap";
  }
  const edgeEndDay = epochDayFromYear(endYear);
  if (edgeEndDay <= edgeStartDay) {
    throw fsgxUnavailable(
      `Invalid csr-v2 half-open edge year interval [${startYear}, ${endYear}).`,
    );
  }
  if (edgeEndDay <= queryStartDay || queryEndDay <= edgeStartDay) {
    return "certain_inactive";
  }
  if (precision === 0 || (queryStartDay <= edgeStartDay && edgeEndDay <= queryEndDay)) {
    return "certain_active";
  }
  return "possible_overlap";
}

function fsgxUnavailable(message) {
  return new DdkWireError(503, "search_unavailable", "broken", message);
}

function fsgxDisclosureRefused() {
  return new DdkWireError(
    403,
    "disclosure_refused",
    "unsupported",
    "Refusing audienceScope=enclave_private FSGX0001 sidecar in public context.",
  );
}

function assertPublicFsgxManifestScope(graphManifest) {
  // Non-policy queries perform 0 .fsgx R2 GETs, so they rely on an explicit
  // manifest fsgxAudienceScope === "public" whenever assets.graphExtMeta is
  // declared. Policy queries always re-verify the binary .fsgx header itself.
  const hasExtMeta = Boolean(graphManifest?.assets?.graphExtMeta);
  const scope = graphManifest?.fsgxAudienceScope;
  if (hasExtMeta) {
    if (scope !== "public") {
      throw fsgxDisclosureRefused();
    }
    return;
  }
  if (scope === undefined || scope === null) return;
  if (scope !== "public") {
    throw fsgxDisclosureRefused();
  }
}

function parseFsgxPrefixJs(prefixBytes) {
  if (!prefixBytes || prefixBytes.byteLength < FSGX_HEADER_PREFIX_BYTES) {
    throw fsgxUnavailable("Truncated FSGX0001 16-byte prefix.");
  }
  let magic = "";
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(prefixBytes[i]);
  if (magic !== FSGX_V1_MAGIC) {
    throw fsgxUnavailable("Invalid FSGX0001 magic.");
  }
  const dv = new DataView(prefixBytes.buffer, prefixBytes.byteOffset, prefixBytes.byteLength);
  const headerLen = dv.getUint32(8, true);
  const headerCrc = dv.getUint32(12, true);
  if (headerLen < 1 || headerLen > FSGX_MAX_HEADER_BYTES) {
    throw fsgxUnavailable(`Invalid FSGX0001 header_len=${headerLen}.`);
  }
  return { headerLen, headerCrc };
}

function parseFsgxHeaderFrameJs(frameBytes) {
  const { headerLen, headerCrc } = parseFsgxPrefixJs(frameBytes);
  const headerEnd = FSGX_HEADER_PREFIX_BYTES + headerLen;
  if (frameBytes.byteLength < headerEnd) {
    throw fsgxUnavailable("Truncated FSGX0001 JSON header.");
  }
  const hdrRaw = frameBytes.subarray(FSGX_HEADER_PREFIX_BYTES, headerEnd);
  const calcCrc = crc32c(hdrRaw) >>> 0;
  if (calcCrc !== headerCrc >>> 0) {
    throw fsgxUnavailable("FSGX0001 header CRC32C mismatch.");
  }
  const parsed = parseStrictJsonBytes(hdrRaw, "FSGX0001 header", fsgxUnavailable);
  if (parsed.format !== FSGX_V1_FORMAT) {
    throw fsgxUnavailable(`Unsupported FSGX0001 format '${String(parsed.format)}'.`);
  }
  if (!Number.isSafeInteger(parsed.schemaVersion) || parsed.schemaVersion !== FSGX_V1_SCHEMA_VERSION) {
    throw fsgxUnavailable(`Unsupported FSGX0001 schemaVersion=${String(parsed.schemaVersion)}.`);
  }
  if (!Number.isSafeInteger(parsed.nodes) || parsed.nodes < 0 || parsed.nodes > 0xffffffff) {
    throw fsgxUnavailable(`Invalid FSGX0001 nodes=${String(parsed.nodes)}.`);
  }
  if (!Number.isSafeInteger(parsed.halfEdges) || parsed.halfEdges < 0) {
    throw fsgxUnavailable(`Invalid FSGX0001 halfEdges=${String(parsed.halfEdges)}.`);
  }
  const graphSha256 = parsed.graphSha256 === undefined ? "" : parsed.graphSha256;
  if (typeof graphSha256 !== "string" || (graphSha256 !== "" && !FSGX_SHA256_RE.test(graphSha256))) {
    throw fsgxUnavailable("Invalid FSGX0001 graphSha256.");
  }
  if (typeof parsed.audienceScope !== "string" || !FSGX_VALID_SCOPES.has(parsed.audienceScope)) {
    throw fsgxUnavailable(`Invalid FSGX0001 audienceScope '${String(parsed.audienceScope)}'.`);
  }
  if (parsed.audienceScope !== "public") {
    throw fsgxDisclosureRefused();
  }
  if (!isPlainObject(parsed.sections)) {
    throw fsgxUnavailable("FSGX0001 header missing object 'sections'.");
  }

  const firstFloor = align64(headerEnd);
  const sections = {};
  const spans = [];
  let maxEnd = firstFloor;
  for (const [name, meta] of Object.entries(parsed.sections)) {
    if (!isPlainObject(meta)) {
      throw fsgxUnavailable(`FSGX0001 section '${name}' must be an object.`);
    }
    const keys = Object.keys(meta);
    if (
      keys.length !== 3 ||
      !Object.prototype.hasOwnProperty.call(meta, "offset") ||
      !Object.prototype.hasOwnProperty.call(meta, "byteLength") ||
      !Object.prototype.hasOwnProperty.call(meta, "crc32c")
    ) {
      throw fsgxUnavailable(`FSGX0001 section '${name}' must contain offset, byteLength, crc32c.`);
    }
    const { offset, byteLength, crc32c: secCrc } = meta;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      !Number.isSafeInteger(secCrc) ||
      secCrc < 0 ||
      secCrc > 0xffffffff
    ) {
      throw fsgxUnavailable(`Invalid metadata in FSGX0001 section '${name}'.`);
    }
    let expectedLen;
    if (name === FSGX_SEC_NODE_HUB_CLASS) {
      expectedLen = parsed.nodes;
    } else if (Object.prototype.hasOwnProperty.call(FSGX_EDGE_ELEM_BYTES, name)) {
      expectedLen = parsed.halfEdges * FSGX_EDGE_ELEM_BYTES[name];
    } else {
      throw fsgxUnavailable(`Unknown FSGX0001 section '${name}'.`);
    }
    if (!Number.isSafeInteger(expectedLen) || byteLength !== expectedLen) {
      throw fsgxUnavailable(`FSGX0001 section '${name}' byteLength mismatch.`);
    }
    if (offset % FSGX_ALIGN_BYTES !== 0 || offset < firstFloor) {
      throw fsgxUnavailable(`FSGX0001 section '${name}' offset alignment/bounds error.`);
    }
    const end = offset + byteLength;
    if (!Number.isSafeInteger(end)) {
      throw fsgxUnavailable(`FSGX0001 section '${name}' end overflows safe integer.`);
    }
    if (end > maxEnd) maxEnd = end;
    spans.push({ name, start: offset, end });
    sections[name] = { offset, byteLength, crc32c: secCrc };
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      throw fsgxUnavailable(`FSGX0001 sections '${spans[i - 1].name}' and '${spans[i].name}' overlap.`);
    }
  }
  return {
    format: parsed.format,
    schemaVersion: parsed.schemaVersion,
    nodes: parsed.nodes,
    halfEdges: parsed.halfEdges,
    graphSha256,
    audienceScope: parsed.audienceScope,
    sections,
    headerFrameBytes: headerEnd,
    expectedTotalBytes: spans.length === 0 ? firstFloor : maxEnd,
  };
}

function parseU8Mask(val, name) {
  if (!Number.isSafeInteger(val) || val < 0 || val > 255) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `${name} must be an integer in 0..=255.`,
    );
  }
  return val;
}

function parseStrictBool(val, name) {
  if (typeof val !== "boolean") {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `${name} must be a boolean.`,
    );
  }
  return val;
}

function parseFsgxPolicy(body) {
  const hasFsgxPolicy = body.fsgxPolicy !== undefined && body.fsgxPolicy !== null;
  const hasPolicy = body.policy !== undefined && body.policy !== null;
  if (hasFsgxPolicy && hasPolicy) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Specify either 'fsgxPolicy' or 'policy', not both.",
    );
  }
  if (!hasFsgxPolicy && !hasPolicy) return null;
  const raw = hasFsgxPolicy ? body.fsgxPolicy : body.policy;
  if (!isPlainObject(raw)) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "fsgxPolicy must be a JSON object.",
    );
  }
  for (const key of Object.keys(raw)) {
    if (!FSGX_POLICY_ALLOWED_KEYS.has(key)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `Unknown fsgxPolicy field '${key}'.`,
      );
    }
  }
  if (raw.requiredFlagsMask !== undefined && raw.requireConduitMask !== undefined) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Specify either requiredFlagsMask or requireConduitMask, not both.",
    );
  }
  if (raw.forbiddenFlagsMask !== undefined && raw.excludeConduitMask !== undefined) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Specify either forbiddenFlagsMask or excludeConduitMask, not both.",
    );
  }

  const reqRaw = raw.requiredFlagsMask ?? raw.requireConduitMask;
  const forbRaw = raw.forbiddenFlagsMask ?? raw.excludeConduitMask;
  const requiredFlagsMask = reqRaw === undefined ? 0 : parseU8Mask(reqRaw, "requiredFlagsMask");
  const forbiddenFlagsMask = forbRaw === undefined ? 0 : parseU8Mask(forbRaw, "forbiddenFlagsMask");
  const neverTraverseMask =
    raw.neverTraverseMask === undefined ? 0 : parseU8Mask(raw.neverTraverseMask, "neverTraverseMask");

  const blockConduitTransit =
    raw.blockConduitTransit === undefined
      ? false
      : parseStrictBool(raw.blockConduitTransit, "blockConduitTransit");
  const allowConduitEndpoints =
    raw.allowConduitEndpoints === undefined
      ? true
      : parseStrictBool(raw.allowConduitEndpoints, "allowConduitEndpoints");

  const minSentinelCode = raw.minSentinelCode === undefined || raw.minSentinelCode === null
    ? null
    : raw.minSentinelCode;
  if (minSentinelCode !== null && (!Number.isSafeInteger(minSentinelCode) || minSentinelCode < -128 || minSentinelCode > 0)) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "minSentinelCode must be an integer in -128..=0.",
    );
  }
  const maxSentinelCode = raw.maxSentinelCode === undefined || raw.maxSentinelCode === null
    ? null
    : raw.maxSentinelCode;
  if (maxSentinelCode !== null && (!Number.isSafeInteger(maxSentinelCode) || maxSentinelCode < -128 || maxSentinelCode > 0)) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "maxSentinelCode must be an integer in -128..=0.",
    );
  }
  if (minSentinelCode !== null && maxSentinelCode !== null && minSentinelCode > maxSentinelCode) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "minSentinelCode must be <= maxSentinelCode.",
    );
  }
  let explicitRejectPositive = false;
  if (raw.rejectPositiveSentinels !== undefined) {
    const rps = parseStrictBool(raw.rejectPositiveSentinels, "rejectPositiveSentinels");
    if (!rps) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "rejectPositiveSentinels cannot be false: FSGX0001 v1 forbids positive sentinel codes.",
      );
    }
    explicitRejectPositive = true;
  }
  const explicitExcludeSentinels = raw.excludeSentinels === undefined
    ? null
    : parseStrictBool(raw.excludeSentinels, "excludeSentinels");
  const excludeSentinels =
    explicitExcludeSentinels !== null
      ? explicitExcludeSentinels
      : minSentinelCode === null && maxSentinelCode === null;

  const hasAsOfDay = raw.asOfDay !== undefined && raw.asOfDay !== null;
  const hasStartDay = raw.queryStartDay !== undefined && raw.queryStartDay !== null;
  const hasEndDay = raw.queryEndDay !== undefined && raw.queryEndDay !== null;
  if (hasAsOfDay && (hasStartDay || hasEndDay)) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Specify either asOfDay or [queryStartDay, queryEndDay), not both.",
    );
  }
  if (hasStartDay !== hasEndDay) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "queryStartDay and queryEndDay must be provided together.",
    );
  }
  let queryStartDay = null;
  let queryEndDay = null;
  if (hasAsOfDay) {
    if (!Number.isSafeInteger(raw.asOfDay)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "asOfDay must be a safe integer.",
      );
    }
    queryStartDay = raw.asOfDay;
    queryEndDay = raw.asOfDay + 1;
    if (!Number.isSafeInteger(queryEndDay)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "asOfDay overflows safe integer range.",
      );
    }
  } else if (hasStartDay) {
    if (!Number.isSafeInteger(raw.queryStartDay) || !Number.isSafeInteger(raw.queryEndDay)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "queryStartDay and queryEndDay must be safe integers.",
      );
    }
    if (raw.queryStartDay >= raw.queryEndDay) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "queryStartDay must be strictly less than queryEndDay.",
      );
    }
    queryStartDay = raw.queryStartDay;
    queryEndDay = raw.queryEndDay;
  }
  const includePossibleOverlap =
    raw.includePossibleOverlap === undefined
      ? true
      : parseStrictBool(raw.includePossibleOverlap, "includePossibleOverlap");
  const useFsgxWeights =
    raw.useFsgxWeights === undefined
      ? false
      : parseStrictBool(raw.useFsgxWeights, "useFsgxWeights");
  if (useFsgxWeights && !excludeSentinels) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "useFsgxWeights cannot be combined with a sentinel-permitting policy (excludeSentinels=false or minSentinelCode/maxSentinelCode).",
    );
  }

  return {
    requiredFlagsMask,
    forbiddenFlagsMask,
    neverTraverseMask,
    blockConduitTransit,
    allowConduitEndpoints,
    excludeSentinels,
    explicitExcludeSentinels,
    explicitRejectPositive,
    minSentinelCode,
    maxSentinelCode,
    queryStartDay,
    queryEndDay,
    includePossibleOverlap,
    useFsgxWeights,
  };
}

function assertFsgxPolicySectionsSupported(fsgxHeader, fsgxPolicy) {
  const secs = fsgxHeader.sections;
  const hasFlagMasks =
    (fsgxPolicy.requiredFlagsMask | fsgxPolicy.forbiddenFlagsMask | fsgxPolicy.neverTraverseMask) !== 0;
  if (hasFlagMasks && !secs[FSGX_SEC_EDGE_FLAGS]) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      `FSGX0001 sidecar lacks required '${FSGX_SEC_EDGE_FLAGS}' section.`,
    );
  }
  const needsExplicitSentinel =
    fsgxPolicy.explicitExcludeSentinels === true ||
    fsgxPolicy.explicitRejectPositive ||
    fsgxPolicy.minSentinelCode !== null ||
    fsgxPolicy.maxSentinelCode !== null;
  if (needsExplicitSentinel && !secs[FSGX_SEC_EDGE_SENTINEL]) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      `FSGX0001 sidecar lacks required '${FSGX_SEC_EDGE_SENTINEL}' section.`,
    );
  }
  if (fsgxPolicy.blockConduitTransit && !secs[FSGX_SEC_NODE_HUB_CLASS]) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      `FSGX0001 sidecar lacks required '${FSGX_SEC_NODE_HUB_CLASS}' section.`,
    );
  }
  if (fsgxPolicy.queryStartDay !== null && !secs[FSGX_SEC_EDGE_TIME_PRECISION]) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      `FSGX0001 sidecar lacks required '${FSGX_SEC_EDGE_TIME_PRECISION}' section.`,
    );
  }
  if (fsgxPolicy.useFsgxWeights && !secs[FSGX_SEC_EDGE_WEIGHT]) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      `FSGX0001 sidecar lacks required '${FSGX_SEC_EDGE_WEIGHT}' section.`,
    );
  }
}

function applyFsgxPostFiltersAndFormat(candidates, heBaseOffset, slices, fsgxPolicy) {
  const { precBytes, weightBytes, sentBytes } = slices;
  const weightDv = weightBytes
    ? new DataView(weightBytes.buffer, weightBytes.byteOffset, weightBytes.byteLength)
    : null;
  if (precBytes) {
    for (let i = 0; i < precBytes.byteLength; i++) {
      if (precBytes[i] > FSGX_MAX_TIME_PRECISION) {
        throw fsgxUnavailable(`Corrupt FSGX0001 edge_time_precision_u8 code ${precBytes[i]}.`);
      }
    }
  }
  if (weightDv) {
    const nWeights = weightBytes.byteLength / 4;
    for (let i = 0; i < nWeights; i++) {
      const sent = sentBytes ? (sentBytes[i] << 24) >> 24 : 0;
      if (sent === 0 && !Number.isFinite(weightDv.getFloat32(i * 4, true))) {
        throw fsgxUnavailable("Corrupt FSGX0001 non-finite non-sentinel edge_weight_f32.");
      }
    }
  }
  const kept = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const cand = candidates[idx];
    const rel = cand.halfEdgeIdx - heBaseOffset;
    if (sentBytes) {
      const sentinel = (sentBytes[rel] << 24) >> 24;
      if (fsgxPolicy.minSentinelCode !== null && sentinel < fsgxPolicy.minSentinelCode) continue;
      if (fsgxPolicy.maxSentinelCode !== null && sentinel > fsgxPolicy.maxSentinelCode) continue;
    }
    let timeOverlap = null;
    if (fsgxPolicy.queryStartDay !== null && precBytes) {
      timeOverlap = evalTimeOverlapHalfOpenYear(
        cand.startYear,
        cand.endYear,
        precBytes[rel],
        fsgxPolicy.queryStartDay,
        fsgxPolicy.queryEndDay,
      );
      if (timeOverlap === "certain_inactive") continue;
      if (timeOverlap === "possible_overlap" && !fsgxPolicy.includePossibleOverlap) continue;
    }
    let effWeight = cand.weight;
    if (fsgxPolicy.useFsgxWeights && weightDv) {
      effWeight = weightDv.getFloat32(rel * 4, true);
    }
    if (!Number.isFinite(effWeight)) {
      throw fsgxUnavailable("Non-finite effective edge weight after FSGX0001 filtering.");
    }
    const { halfEdgeIdx: _he, ...clean } = cand;
    if (timeOverlap !== null) {
      kept.push({ ...clean, weight: effWeight, timeOverlap });
    } else if (effWeight !== cand.weight) {
      kept.push({ ...clean, weight: effWeight });
    } else {
      kept.push(clean);
    }
  }
  return kept;
}

/**
 * Pure-JS byte-exact `FSGX0001` Range-slice filter matching `vpack-core/src/graph_ext_meta.rs`.
 */
function filterPublicHalfEdgesFromSlicesJs(candidates, heBaseOffset, slices, fsgxPolicy) {
  const { flagsBytes, sentBytes } = slices;
  const req = fsgxPolicy.requiredFlagsMask;
  const forb = fsgxPolicy.forbiddenFlagsMask;
  const never = fsgxPolicy.neverTraverseMask;
  const hasFlagMasks = (req | forb | never) !== 0;

  if (sentBytes) {
    for (let i = 0; i < sentBytes.byteLength; i++) {
      const code = (sentBytes[i] << 24) >> 24;
      if (code > 0) {
        throw fsgxUnavailable(`Corrupt FSGX0001 edge_sentinel_i8 positive code ${code}.`);
      }
    }
  }

  const preFiltered = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const cand = candidates[idx];
    const rel = cand.halfEdgeIdx - heBaseOffset;
    if (sentBytes && fsgxPolicy.excludeSentinels) {
      const sentinel = (sentBytes[rel] << 24) >> 24;
      if (sentinel !== 0) continue;
    }
    if (hasFlagMasks) {
      const flags = flagsBytes ? flagsBytes[rel] : 0;
      if ((flags & req) !== req || (flags & forb) !== 0 || (flags & never) !== 0) continue;
    }
    preFiltered.push(cand);
  }
  return applyFsgxPostFiltersAndFormat(preFiltered, heBaseOffset, slices, fsgxPolicy);
}

/**
 * Calls Lane 2E's 13-arg `FsgxRangeHandle.prototype.filterPublicHalfEdgesFromSlices`
 * instance method on candidate-aligned typed arrays, then applies JS-only post-filters.
 */
function filterPublicHalfEdgesFromSlicesWasm(
  fsgxHandle,
  fsgxHeader,
  srcNodeId,
  candidates,
  heBaseOffset,
  slices,
  fsgxPolicy,
  hubMap,
) {
  const n = candidates.length;
  if (n === 0) return [];
  const { flagsBytes, sentBytes } = slices;
  const secs = fsgxHeader.sections;
  const hasHubSec = Boolean(secs[FSGX_SEC_NODE_HUB_CLASS]);
  const needHub = hasHubSec && fsgxPolicy.blockConduitTransit && !fsgxPolicy.allowConduitEndpoints;

  const heIndices = new Float64Array(n);
  const edgeFlags = flagsBytes ? new Uint8Array(n) : new Uint8Array(0);
  const edgeSentinels = sentBytes ? new Int8Array(n) : new Int8Array(0);
  const srcNodes = new Uint32Array(n);
  const dstNodes = new Uint32Array(n);
  const srcHubClasses = needHub ? new Uint8Array(n) : new Uint8Array(0);
  const dstHubClasses = needHub ? new Uint8Array(n) : new Uint8Array(0);

  for (let i = 0; i < n; i++) {
    const cand = candidates[i];
    const rel = cand.halfEdgeIdx - heBaseOffset;
    heIndices[i] = cand.halfEdgeIdx;
    if (flagsBytes) edgeFlags[i] = flagsBytes[rel];
    if (sentBytes) edgeSentinels[i] = (sentBytes[rel] << 24) >> 24;
    srcNodes[i] = srcNodeId;
    dstNodes[i] = cand.target;
    if (needHub) {
      srcHubClasses[i] = hubMap?.get(srcNodeId) ?? 0;
      dstHubClasses[i] = hubMap?.get(cand.target) ?? 0;
    }
  }

  let keptIdxs;
  try {
    keptIdxs = fsgxHandle.filterPublicHalfEdgesFromSlices(
      heIndices,
      edgeFlags,
      edgeSentinels,
      srcNodes,
      srcHubClasses,
      dstNodes,
      dstHubClasses,
      fsgxPolicy.requiredFlagsMask,
      fsgxPolicy.forbiddenFlagsMask,
      fsgxPolicy.neverTraverseMask,
      fsgxPolicy.blockConduitTransit,
      fsgxPolicy.allowConduitEndpoints,
      fsgxPolicy.excludeSentinels,
    );
  } catch (err) {
    const msg = err?.message || String(err || "");
    if (/audienceScope=enclave_private/i.test(msg)) {
      throw fsgxDisclosureRefused();
    }
    throw fsgxUnavailable(`WASM filterPublicHalfEdgesFromSlices failed: ${msg}`);
  }
  const keptSet = new Set();
  for (let i = 0; i < keptIdxs.length; i++) keptSet.add(keptIdxs[i]);
  const keptCands = candidates.filter((c) => keptSet.has(c.halfEdgeIdx));
  return applyFsgxPostFiltersAndFormat(keptCands, heBaseOffset, slices, fsgxPolicy);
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
      // Ignore teardown errors.
    }
  }
}

function parseDirection(raw, fallback = "out") {
  const d = raw === undefined || raw === null ? fallback : raw;
  if (typeof d !== "string" || !VALID_DIRECTIONS.has(d)) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `Invalid direction '${String(d)}'; expected 'out', 'in', or 'both'.`,
    );
  }
  return d;
}

function parseCurrentOnly(raw) {
  if (raw === undefined) return true;
  if (typeof raw !== "boolean") {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "currentOnly must be a boolean.",
    );
  }
  return raw;
}

function parseAsOfYear(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_AS_OF_YEAR) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      `asOfYear must be an integer in 0..=${MAX_AS_OF_YEAR}.`,
    );
  }
  return raw;
}

function parseCursorOffset(cursor) {
  if (cursor === undefined || cursor === null) return 0;
  if (typeof cursor !== "string") {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "cursor must be a string or null.",
    );
  }
  const m = /^g0:(\d+)$/.exec(cursor);
  if (!m) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Malformed graph pagination cursor.",
    );
  }
  const val = Number(m[1]);
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new DdkWireError(
      400,
      "invalid_search_request",
      "question",
      "Cursor offset out of range.",
    );
  }
  return val;
}

function normalizeSha256Hex(raw) {
  if (typeof raw !== "string") return null;
  const m = /^(?:"?sha256:([0-9a-f]{64})"?|([0-9a-f]{64}))$/i.exec(raw.trim());
  return m ? (m[1] || m[2]).toLowerCase() : null;
}

function compactExactKey(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function validateGraphShardFsek2Meta(meta, assets, expectedNumDocs) {
  if (!Number.isSafeInteger(meta.pageBytes) || meta.pageBytes !== 4096) {
    throw new Error(`exact_keys_v2 invalid pageBytes=${String(meta.pageBytes)}`);
  }
  if (meta.numDocs !== expectedNumDocs) {
    throw new Error(
      `FSTX0001 numDocs=${expectedNumDocs} != sharded FSEK0002 numDocs=${meta.numDocs}`,
    );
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

function buildGraphSchemaIndex(nodeTables, edgeTypes) {
  const nodeTableByDataset = new Map();
  const nodeTableByIndex = new Map();
  let hasCompleteEdgeSchema = true;
  for (const nt of nodeTables || []) {
    nodeTableByDataset.set(nt.dataset, nt);
    if (Number.isSafeInteger(nt.nodeIndex)) {
      nodeTableByIndex.set(nt.nodeIndex, nt);
    } else {
      hasCompleteEdgeSchema = false;
    }
  }
  const edgeIdByPred = new Map();
  const predByEdgeId = new Map();
  const edgeTypeByPred = new Map();
  const list = Array.isArray(edgeTypes) ? edgeTypes : [];
  for (const et of list) {
    edgeIdByPred.set(et.edgeTypeId, et.id);
    predByEdgeId.set(et.id, et.edgeTypeId);
    edgeTypeByPred.set(et.edgeTypeId, et);
    if (
      !Number.isSafeInteger(et.edgeTypeId) ||
      !Number.isSafeInteger(et.sourceNode) ||
      !Number.isSafeInteger(et.targetNode) ||
      !nodeTableByIndex.has(et.sourceNode) ||
      !nodeTableByIndex.has(et.targetNode)
    ) {
      hasCompleteEdgeSchema = false;
    }
  }
  return {
    nodeTableByDataset,
    nodeTableByIndex,
    edgeIdByPred,
    predByEdgeId,
    edgeTypeByPred,
    edgeTypes: list,
    hasCompleteEdgeSchema,
  };
}

function schemaEdgesFrom(edgeTypes, nodeIndex, inverse, allowedPredSet) {
  const out = [];
  for (const et of edgeTypes) {
    if (allowedPredSet !== null && !allowedPredSet.has(et.edgeTypeId)) continue;
    if (!inverse && et.sourceNode === nodeIndex) {
      out.push({ edgeTypeId: et.edgeTypeId, nextNodeIndex: et.targetNode });
    } else if (inverse && et.targetNode === nodeIndex) {
      out.push({ edgeTypeId: et.edgeTypeId, nextNodeIndex: et.sourceNode });
    }
  }
  return out;
}

function predicateFilterFromList(edgeTypeIds) {
  const set = new Set();
  const list = [];
  for (const id of edgeTypeIds) {
    if (!set.has(id)) {
      set.add(id);
      list.push(id);
    }
  }
  return { predicateAllowSet: set, predicateAllowList: list };
}

function planPathsSchema(schema, startNodeIndex, targetNodeIndex, direction, maxHops, allowedPredSet) {
  const dirInverses = direction === "both" ? [false, true] : [direction === "in"];
  const hop2ByMidDir = new Map();
  if (maxHops >= 2) {
    for (const midIdx of schema.nodeTableByIndex.keys()) {
      const nt = schema.nodeTableByIndex.get(midIdx);
      if (nt?.external) continue;
      const dirPlans = [];
      for (const inv of dirInverses) {
        const edges = schemaEdgesFrom(schema.edgeTypes, midIdx, inv, allowedPredSet).filter(
          (e) => targetNodeIndex === null || e.nextNodeIndex === targetNodeIndex,
        );
        if (edges.length > 0) {
          dirPlans.push({
            inverse: inv,
            dirStr: inv ? "in" : "out",
            ...predicateFilterFromList(edges.map((e) => e.edgeTypeId)),
          });
        }
      }
      if (dirPlans.length > 0) {
        hop2ByMidDir.set(midIdx, dirPlans);
      }
    }
  }

  const hop1TasksByPlan = [];
  for (const inv of dirInverses) {
    const validPreds = [];
    for (const e of schemaEdgesFrom(schema.edgeTypes, startNodeIndex, inv, allowedPredSet)) {
      const isDirectHit = targetNodeIndex === null || e.nextNodeIndex === targetNodeIndex;
      const canContinueHop2 = maxHops >= 2 && hop2ByMidDir.has(e.nextNodeIndex);
      if (isDirectHit || canContinueHop2) {
        validPreds.push(e.edgeTypeId);
      }
    }
    if (validPreds.length > 0) {
      hop1TasksByPlan.push({
        inverse: inv,
        dirStr: inv ? "in" : "out",
        ...predicateFilterFromList(validPreds),
      });
    }
  }
  return { hop1TasksByPlan, hop2ByMidDir };
}

function isBudgetExhaustedError(err) {
  return (
    isSubrequestBudgetError(err) ||
    (err instanceof DdkWireError && err.status === 504 && err.problem === "interrupted")
  );
}

function formatPathStr(nodeIds) {
  return `,${nodeIds.join(",")},`;
}

function isBetterEdgeStep(cand, prev) {
  if (!prev) return true;
  if (cand.weight !== prev.weight) return cand.weight > prev.weight;
  if (cand.decoded.predicate !== prev.decoded.predicate) {
    return cand.decoded.predicate < prev.decoded.predicate;
  }
  if (cand.decoded.startYear !== prev.decoded.startYear) {
    return cand.decoded.startYear < prev.decoded.startYear;
  }
  if (cand.dirStr !== prev.dirStr) {
    return cand.dirStr === "out";
  }
  return false;
}

function recordBestEdge(adjMap, key, peerKey, step) {
  let inner = adjMap.get(key);
  if (!inner) {
    inner = new Map();
    adjMap.set(key, inner);
  }
  const prev = inner.get(peerKey);
  if (isBetterEdgeStep(step, prev)) {
    inner.set(peerKey, step);
  }
}

function stepWeightKey(step, useExactQ16) {
  return useExactQ16 ? Math.round(step.weight * Q16_DENOM) : step.weight;
}

function compareShortestPaths(a, b) {
  if (a.hopCount !== b.hopCount) return a.hopCount - b.hopCount;
  if (a.weightKey !== b.weightKey) return b.weightKey - a.weightKey;
  if (a.totalWeight !== b.totalWeight) return b.totalWeight - a.totalWeight;
  return a.pathStr < b.pathStr ? -1 : a.pathStr > b.pathStr ? 1 : 0;
}

function computeBestPrefixes(startNodeId, fwdDist, fwdParents, useExactQ16) {
  const nodesByDepth = Array.from(fwdDist.entries()).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const best = new Map([
    [startNodeId, { weightKey: 0, pathStr: `,${startNodeId},`, ids: [startNodeId], steps: [] }],
  ]);
  for (const [nodeId, depth] of nodesByDepth) {
    if (depth === 0) continue;
    const parents = fwdParents.get(nodeId);
    if (!parents) continue;
    let pick = null;
    for (const [prevId, step] of parents.entries()) {
      const prevBest = best.get(prevId);
      if (!prevBest) continue;
      const candKey = prevBest.weightKey + stepWeightKey(step, useExactQ16);
      const candStr = `${prevBest.pathStr}${nodeId},`;
      if (
        !pick ||
        candKey > pick.weightKey ||
        (candKey === pick.weightKey && candStr < pick.pathStr)
      ) {
        pick = {
          weightKey: candKey,
          pathStr: candStr,
          ids: [...prevBest.ids, nodeId],
          steps: [...prevBest.steps, step],
        };
      }
    }
    if (pick) best.set(nodeId, pick);
  }
  return best;
}

function computeBestSuffixes(targetNodeId, revDist, revChildren, useExactQ16) {
  const nodesByDepth = Array.from(revDist.entries()).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const best = new Map([
    [targetNodeId, { weightKey: 0, pathStr: `${targetNodeId},`, ids: [targetNodeId], steps: [] }],
  ]);
  for (const [nodeId, depth] of nodesByDepth) {
    if (depth === 0) continue;
    const children = revChildren.get(nodeId);
    if (!children) continue;
    let pick = null;
    for (const [nextId, step] of children.entries()) {
      const nextBest = best.get(nextId);
      if (!nextBest) continue;
      const candKey = stepWeightKey(step, useExactQ16) + nextBest.weightKey;
      const candStr = `${nodeId},${nextBest.pathStr}`;
      if (
        !pick ||
        candKey > pick.weightKey ||
        (candKey === pick.weightKey && candStr < pick.pathStr)
      ) {
        pick = {
          weightKey: candKey,
          pathStr: candStr,
          ids: [nodeId, ...nextBest.ids],
          steps: [step, ...nextBest.steps],
        };
      }
    }
    if (pick) best.set(nodeId, pick);
  }
  return best;
}

function reconstructBiBfsCandidates(
  startNodeId,
  targetNodeId,
  meetNodes,
  fwdDist,
  revDist,
  fwdParents,
  revChildren,
  limit,
  useExactQ16 = true,
) {
  const bestFwd = computeBestPrefixes(startNodeId, fwdDist, fwdParents, useExactQ16);
  const bestRev = computeBestSuffixes(targetNodeId, revDist, revChildren, useExactQ16);
  // Sort meeting nodes by optimal total weight DESC, nodeId ASC before multi-path enumeration.
  const sortedMeets = Array.from(new Set(meetNodes)).sort((a, b) => {
    const wa = (bestFwd.get(a)?.weightKey ?? -Infinity) + (bestRev.get(a)?.weightKey ?? -Infinity);
    const wb = (bestFwd.get(b)?.weightKey ?? -Infinity) + (bestRev.get(b)?.weightKey ?? -Infinity);
    if (wb !== wa) return wb - wa;
    return a - b;
  });

  const byPathStr = new Map();
  let reconTruncated = false;

  const addCandidate = (ids, steps) => {
    const pathStr = formatPathStr(ids);
    if (byPathStr.has(pathStr)) return true;
    if (byPathStr.size >= MAX_RECONSTRUCT_PATHS) {
      reconTruncated = true;
      return false;
    }
    let totalWeight = 0;
    let weightKey = 0;
    let prodWeight = 1;
    // Always sum left-to-right to match Python sparql_cte.py accumulation order.
    for (let i = 0; i < steps.length; i++) {
      totalWeight += steps[i].weight;
      weightKey += stepWeightKey(steps[i], useExactQ16);
      prodWeight *= steps[i].weight;
    }
    byPathStr.set(pathStr, {
      ids,
      steps,
      hopCount: steps.length,
      weightKey,
      totalWeight,
      prodWeight: steps.length === 0 ? 0 : prodWeight,
      pathStr,
    });
    return true;
  };

  // Always seed the exact DP optimal path for every meeting node first so rank #1
  // is guaranteed identical to Python cte_shortest_path_astar even on wide diamonds.
  for (const m of sortedMeets) {
    const pre = bestFwd.get(m);
    const suf = bestRev.get(m);
    if (!pre || !suf) continue;
    addCandidate([...pre.ids, ...suf.ids.slice(1)], [...pre.steps, ...suf.steps]);
  }

  if (limit > 1 && !reconTruncated) {
    const enumFwd = (nodeId, out, cap) => {
      if (nodeId === startNodeId) {
        if (out.length >= cap) {
          reconTruncated = true;
          return;
        }
        out.push({ ids: [startNodeId], steps: [] });
        return;
      }
      const parents = fwdParents.get(nodeId);
      if (!parents) return;
      const ordered = Array.from(parents.entries()).sort((a, b) => {
        const wa =
          (bestFwd.get(a[0])?.weightKey ?? 0) + stepWeightKey(a[1], useExactQ16);
        const wb =
          (bestFwd.get(b[0])?.weightKey ?? 0) + stepWeightKey(b[1], useExactQ16);
        if (wb !== wa) return wb - wa;
        return a[0] - b[0];
      });
      for (const [prevId, step] of ordered) {
        const sub = [];
        enumFwd(prevId, sub, cap);
        for (const p of sub) {
          if (out.length >= cap) {
            reconTruncated = true;
            return;
          }
          out.push({ ids: [...p.ids, nodeId], steps: [...p.steps, step] });
        }
      }
    };
    const enumRev = (nodeId, out, cap) => {
      if (nodeId === targetNodeId) {
        if (out.length >= cap) {
          reconTruncated = true;
          return;
        }
        out.push({ ids: [targetNodeId], steps: [] });
        return;
      }
      const children = revChildren.get(nodeId);
      if (!children) return;
      const ordered = Array.from(children.entries()).sort((a, b) => {
        const wa =
          stepWeightKey(a[1], useExactQ16) + (bestRev.get(a[0])?.weightKey ?? 0);
        const wb =
          stepWeightKey(b[1], useExactQ16) + (bestRev.get(b[0])?.weightKey ?? 0);
        if (wb !== wa) return wb - wa;
        return a[0] - b[0];
      });
      for (const [nextId, step] of ordered) {
        const sub = [];
        enumRev(nextId, sub, cap);
        for (const s of sub) {
          if (out.length >= cap) {
            reconTruncated = true;
            return;
          }
          out.push({ ids: [nodeId, ...s.ids], steps: [step, ...s.steps] });
        }
      }
    };
    for (const m of sortedMeets) {
      const prefixes = [];
      enumFwd(m, prefixes, MAX_RECONSTRUCT_PATHS);
      const suffixes = [];
      enumRev(m, suffixes, MAX_RECONSTRUCT_PATHS);
      for (const pre of prefixes) {
        for (const suf of suffixes) {
          if (!addCandidate([...pre.ids, ...suf.ids.slice(1)], [...pre.steps, ...suf.steps])) {
            break;
          }
        }
        if (reconTruncated && byPathStr.size >= MAX_RECONSTRUCT_PATHS) break;
      }
      if (reconTruncated && byPathStr.size >= MAX_RECONSTRUCT_PATHS) break;
    }
  }

  const candidates = Array.from(byPathStr.values()).sort(compareShortestPaths);
  return { candidates, reconTruncated };
}

function endpointNodeIndex(edgeTypeByPred, predicate, inverse) {
  const et = edgeTypeByPred.get(predicate);
  if (!et) return null;
  return inverse ? et.sourceNode : et.targetNode;
}

function encodeGraphNodeKeyParts(keyList, encoding = "raw") {
  if (encoding === "raw" && keyList.length > 1) {
    return keyList.map((v) => exactComponentText(v)).join(RAW_SEQ_SEP);
  }
  if (encoding === "hex" && keyList.length > 1) {
    return keyList.map((v) => bytesToHex(UTF8_ENCODER.encode(exactComponentText(v)))).join(":");
  }
  return canonicalEncodeKey(keyList, encoding);
}

function encodeGraphNodeHexFallback(keyList) {
  if (keyList.length === 1 && keyList[0] instanceof Uint8Array) {
    return bytesToHex(keyList[0]);
  }
  return keyList.map((v) => bytesToHex(UTF8_ENCODER.encode(exactComponentText(v)))).join(":");
}

function assertValidGeometry(geom) {
  const { nodes, edgeCount, directoryBytes, stride } = geom;
  if (
    !Number.isSafeInteger(nodes) ||
    nodes < 1 ||
    !Number.isSafeInteger(edgeCount) ||
    edgeCount < 0
  ) {
    throw new Error("Invalid csr-v2 nodes/edgeCount geometry");
  }
  const expectedDirBytes = (nodes + 1) * CSR_V2_DIR_ENTRY_BYTES;
  const expectedStride = expectedDirBytes + edgeCount * CSR_RECORD_BYTES;
  if (directoryBytes !== expectedDirBytes) {
    throw new Error(
      `Invalid csr-v2 directoryBytes=${directoryBytes} (expected ${expectedDirBytes})`,
    );
  }
  if (stride !== expectedStride) {
    throw new Error(`Invalid csr-v2 stride=${stride} (expected ${expectedStride})`);
  }
}

function parseDirPairV2(pairBytes, numNodes, edgeCount) {
  if (!pairBytes || pairBytes.byteLength !== CSR_V2_DIR_ENTRY_BYTES * 2) {
    throw new Error(`csr-v2 dir pair length mismatch: ${pairBytes?.byteLength}`);
  }
  const dv = new DataView(pairBytes.buffer, pairBytes.byteOffset, pairBytes.byteLength);
  const offset = Number(dv.getBigUint64(0, true));
  const currentCount = dv.getUint32(8, true);
  const degree = dv.getUint32(12, true);
  const nextOffset = Number(dv.getBigUint64(16, true));
  const nextCurr = dv.getUint32(24, true);
  const nextDeg = dv.getUint32(28, true);
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(nextOffset) ||
    offset > edgeCount ||
    nextOffset > edgeCount ||
    nextOffset < offset ||
    offset + degree !== nextOffset
  ) {
    throw new Error("Invalid csr-v2 directory row offsets");
  }
  if (currentCount > degree || nextCurr > nextDeg) {
    throw new Error("csr-v2 current_count exceeds degree");
  }
  if (numNodes < 1) {
    throw new Error("csr-v2 numNodes must be >= 1");
  }
  return { offset, currentCount, degree };
}

function decodeCsrNeighborsFromSliceInternal(
  geom,
  dirPairBytes,
  adjSlice,
  adjSliceStart,
  inverse,
  filter = {},
  includeHalfEdgeIdx = false,
) {
  assertValidGeometry(geom);
  const { nodes, edgeCount, directoryBytes, stride } = geom;
  const entry = parseDirPairV2(dirPairBytes, nodes, edgeCount);
  const currentOnly = filter.currentOnly !== false;
  const asOfYear = filter.asOfYear ?? null;
  const predicateAllowSet = filter.predicateAllowSet ?? null;
  const includeQuarantined = filter.includeQuarantined === true;
  const offset = filter.offset ?? 0;
  const limit = filter.limit ?? 20;

  const scanCount = currentOnly ? entry.currentCount : entry.degree;
  if (scanCount === 0) {
    return { neighbors: [], totalScanned: 0, hasMore: false };
  }
  const halfBase = inverse ? stride : 0;
  const recordsBase = halfBase + directoryBytes;
  const needStart = recordsBase + entry.offset * CSR_RECORD_BYTES;
  const needBytes = scanCount * CSR_RECORD_BYTES;
  const needEnd = needStart + needBytes;
  if (needStart < adjSliceStart || needEnd > adjSliceStart + adjSlice.byteLength) {
    throw new Error("csr-v2 adjacency slice does not cover required node records");
  }

  const localStart = needStart - adjSliceStart;
  const dv = new DataView(adjSlice.buffer, adjSlice.byteOffset + localStart, needBytes);
  const heHalfBase = inverse ? edgeCount : 0;
  const neighbors = [];
  let totalScanned = 0;
  let matched = 0;
  let hasMore = false;

  for (let i = 0; i < scanCount; i++) {
    const pos = i * CSR_RECORD_BYTES;
    const target = dv.getUint32(pos, true);
    const attrs = dv.getBigUint64(pos + 4, true);
    const qByte = dv.getUint8(pos + 32);
    totalScanned += 1;

    if (qByte > 1) {
      throw new Error("CSR record quarantined byte must be 0 or 1");
    }
    if (target >= nodes) {
      throw new Error("CSR record target exceeds node count");
    }
    const predicate = Number(attrs & ATTR_PRED_MASK);
    const current = (attrs & ATTR_CURRENT) !== 0n;
    const asserted = (attrs & ATTR_ASSERTED) !== 0n;
    const conflict = (attrs & ATTR_CONFLICT) !== 0n;
    const recInverse = (attrs & ATTR_INVERSE) !== 0n;
    const startYear = Number((attrs >> 16n) & 0xffffn);
    const endYear = Number((attrs >> 32n) & 0xffffn);
    const weightQ16 = Number((attrs >> 48n) & 0xffffn);
    const quarantined = qByte === 1;

    if (recInverse !== inverse || (inverse && asserted)) {
      throw new Error("CSR record direction or asserted bit mismatch");
    }
    if (current !== (i < entry.currentCount)) {
      throw new Error("csr-v2 record violates current-first partition");
    }
    if (currentOnly && !current) continue;
    if (asOfYear !== null && !(startYear <= asOfYear && asOfYear < endYear)) continue;
    if (predicateAllowSet && !predicateAllowSet.has(predicate)) continue;
    if (!includeQuarantined && quarantined) continue;

    if (matched < offset) {
      matched += 1;
      continue;
    }
    if (neighbors.length < limit) {
      const rec = {
        target,
        predicate,
        current,
        asserted,
        conflict,
        quarantined,
        startYear,
        endYear: endYear === OPEN_ENDED_YEAR_SENTINEL ? null : endYear,
        weight: weightQ16 / Q16_DENOM,
        inverse: recInverse,
      };
      if (includeHalfEdgeIdx) {
        rec.halfEdgeIdx = heHalfBase + entry.offset + i;
      }
      neighbors.push(rec);
      matched += 1;
    } else {
      hasMore = true;
      break;
    }
  }
  return { neighbors, totalScanned, hasMore };
}

/**
 * Pure-JS `DataView` decoder matching `vpack_core::graph::decode_csr_neighbors_from_slice`
 * byte-for-byte for `csr-v2` (used when Wave 2A WASM export is absent).
 */
export function decodeCsrNeighborsFromSliceJs(
  geom,
  dirPairBytes,
  adjSlice,
  adjSliceStart,
  inverse,
  filter = {},
) {
  return decodeCsrNeighborsFromSliceInternal(
    geom,
    dirPairBytes,
    adjSlice,
    adjSliceStart,
    inverse,
    filter,
    false,
  );
}

function decodeNeighborsWithOptionalWasm(
  wasm,
  csrHandle,
  geom,
  pairBytes,
  adjSlice,
  adjSliceStart,
  inverse,
  filter,
) {
  if (csrHandle && typeof csrHandle.decodeNeighborsFromSliceJson === "function") {
    const asOfYearArg =
      filter.asOfYear === null || filter.asOfYear === undefined ? -1 : filter.asOfYear;
    const predArr =
      Array.isArray(filter.predicateAllowList) && filter.predicateAllowList.length > 0
        ? Uint16Array.from(filter.predicateAllowList)
        : new Uint16Array(0);
    const res = csrHandle.decodeNeighborsFromSliceJson(
      pairBytes,
      adjSlice,
      adjSliceStart,
      Boolean(inverse),
      filter.currentOnly !== false,
      asOfYearArg,
      predArr,
      filter.includeQuarantined === true,
      filter.offset ?? 0,
      filter.limit ?? 20,
    );
    return typeof res === "string" ? JSON.parse(res) : res;
  }
  if (wasm && typeof wasm.decodeCsrNeighborsFromSlice === "function") {
    const predArr = filter.predicateAllowList
      ? Uint16Array.from(filter.predicateAllowList)
      : undefined;
    const res = wasm.decodeCsrNeighborsFromSlice(
      geom.nodes,
      geom.edgeCount,
      geom.directoryBytes,
      geom.stride,
      pairBytes,
      adjSlice,
      adjSliceStart,
      inverse,
      filter.currentOnly !== false,
      filter.asOfYear ?? undefined,
      predArr,
      filter.includeQuarantined === true,
      filter.offset ?? 0,
      filter.limit ?? 20,
    );
    return typeof res === "string" ? JSON.parse(res) : res;
  }
  return decodeCsrNeighborsFromSliceJs(geom, pairBytes, adjSlice, adjSliceStart, inverse, filter);
}

function keysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (String(a[i]) !== String(b[i])) return false;
  }
  return true;
}

function formatEdgeTarget(nodeRec) {
  const target = {
    dataset: nodeRec.dataset,
    key: nodeRec.key,
    external: Boolean(nodeRec.external),
  };
  if (nodeRec.external && nodeRec.externalCatalog) {
    target.externalCatalog = nodeRec.externalCatalog;
  }
  return target;
}

function formatHop(decoded, edgeIdByPred, directionStr, targetRec) {
  const hop = {
    edgeId: edgeIdByPred.get(decoded.predicate) || `edge:${decoded.predicate}`,
    direction: directionStr,
    target: formatEdgeTarget(targetRec),
    edgeState: {
      current: Boolean(decoded.current),
      asserted: Boolean(decoded.asserted),
      conflict: Boolean(decoded.conflict),
      quarantined: Boolean(decoded.quarantined),
    },
    startYear: decoded.startYear,
    endYear:
      decoded.endYear === null || decoded.endYear === OPEN_ENDED_YEAR_SENTINEL
        ? null
        : decoded.endYear,
    weight: Math.round(decoded.weight * 1e6) / 1e6,
  };
  if (decoded.timeOverlap !== undefined && decoded.timeOverlap !== null) {
    hop.timeOverlap = decoded.timeOverlap;
  }
  return hop;
}

function buildGraphGeometry(manifest) {
  const nodes = Number(manifest.nodes);
  const edgeCount = Number(manifest.edges);
  const dirBytes = Number(manifest.dir_bytes ?? (nodes + 1) * CSR_V2_DIR_ENTRY_BYTES);
  const stride = Number(manifest.stride ?? dirBytes + edgeCount * CSR_RECORD_BYTES);
  const geom = { nodes, edgeCount, directoryBytes: dirBytes, stride };
  assertValidGeometry(geom);
  const graphAssetNbytes = manifest.assets?.graph?.nbytes;
  if (graphAssetNbytes !== undefined && 2 * stride !== graphAssetNbytes) {
    throw new Error(
      `Invalid csr-v2 graph.bin size=${graphAssetNbytes} (expected 2 * stride = ${2 * stride})`,
    );
  }
  return geom;
}

function dirPairRange(geom, nodeId, inverse, csrHandle = null) {
  if (csrHandle && typeof csrHandle.planDirPairRange === "function") {
    const pair = csrHandle.planDirPairRange(nodeId, Boolean(inverse));
    return { start: pair[0], end: pair[1] };
  }
  const halfBase = inverse ? geom.stride : 0;
  const start = halfBase + nodeId * CSR_V2_DIR_ENTRY_BYTES;
  return { start, end: start + CSR_V2_DIR_ENTRY_BYTES * 2 };
}

function adjSliceRange(geom, pairBytes, nodeId, inverse, currentOnly, csrHandle = null) {
  if (csrHandle && typeof csrHandle.parseDirPairJson === "function") {
    const parsed = JSON.parse(
      csrHandle.parseDirPairJson(pairBytes, nodeId, Boolean(inverse), currentOnly),
    );
    if (!parsed.scanCount) return null;
    return { start: parsed.adjStart, end: parsed.adjEnd };
  }
  const entry = parseDirPairV2(pairBytes, geom.nodes, geom.edgeCount);
  const scanCount = currentOnly ? entry.currentCount : entry.degree;
  if (scanCount === 0) return null;
  const halfBase = inverse ? geom.stride : 0;
  const start = halfBase + geom.directoryBytes + entry.offset * CSR_RECORD_BYTES;
  return { start, end: start + scanCount * CSR_RECORD_BYTES };
}

async function ensureFsgxHeaderLoaded(bundle, graphManifest, transport, wasm) {
  const fsgxAsset = bundle.assets?.graphExtMeta;
  if (!fsgxAsset || typeof fsgxAsset.url !== "string" || !fsgxAsset.url) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      "Graph manifest does not include an FSGX0001 'assets.graphExtMeta' sidecar.",
    );
  }
  if (bundle.fsgxHeader !== null) {
    return { header: bundle.fsgxHeader, fsgxGets: 0 };
  }
  const fsgxKey = resolveAssetKey(bundle.prefix, fsgxAsset.url);
  const beforeGets = transport.stats.rangeGets;
  let frameBytes;
  const declaredHdrBytes = graphManifest?.fsgxHeaderBytes;
  try {
    if (declaredHdrBytes !== undefined) {
      if (
        !Number.isSafeInteger(declaredHdrBytes) ||
        declaredHdrBytes < FSGX_HEADER_PREFIX_BYTES ||
        declaredHdrBytes > FSGX_MAX_HEADER_BYTES
      ) {
        throw fsgxUnavailable(
          `Invalid fsgxHeaderBytes=${String(declaredHdrBytes)} (expected integer in ${FSGX_HEADER_PREFIX_BYTES}..=${FSGX_MAX_HEADER_BYTES}).`,
        );
      }
      if (fsgxAsset.nbytes !== undefined && declaredHdrBytes > fsgxAsset.nbytes) {
        throw fsgxUnavailable("fsgxHeaderBytes exceeds assets.graphExtMeta.nbytes.");
      }
      frameBytes = await transport.getRangeBytes(fsgxKey, 0, declaredHdrBytes, fsgxAsset);
      const { headerLen } = parseFsgxPrefixJs(frameBytes);
      if (FSGX_HEADER_PREFIX_BYTES + headerLen !== declaredHdrBytes) {
        throw fsgxUnavailable("FSGX0001 header frame length does not match fsgxHeaderBytes.");
      }
    } else {
      const prefix = await transport.getRangeBytes(fsgxKey, 0, FSGX_HEADER_PREFIX_BYTES, fsgxAsset);
      const { headerLen } = parseFsgxPrefixJs(prefix);
      const headerEnd = FSGX_HEADER_PREFIX_BYTES + headerLen;
      if (fsgxAsset.nbytes !== undefined && headerEnd > fsgxAsset.nbytes) {
        throw fsgxUnavailable("FSGX0001 header exceeds assets.graphExtMeta.nbytes.");
      }
      const body = await transport.getRangeBytes(
        fsgxKey,
        FSGX_HEADER_PREFIX_BYTES,
        headerEnd,
        fsgxAsset,
      );
      frameBytes = new Uint8Array(headerEnd);
      frameBytes.set(prefix, 0);
      frameBytes.set(body, FSGX_HEADER_PREFIX_BYTES);
    }
  } catch (err) {
    if (isSubrequestBudgetError(err)) {
      throw new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "Subrequest budget exhausted during FSGX0001 header read.",
      );
    }
    throw err;
  }
  const fsgxGets = transport.stats.rangeGets - beforeGets;
  const header = parseFsgxHeaderFrameJs(frameBytes);
  if (header.nodes !== bundle.geom.nodes) {
    throw fsgxUnavailable(
      `FSGX0001 nodes=${header.nodes} does not match csr-v2 nodes=${bundle.geom.nodes}.`,
    );
  }
  const expectedHalfEdges = bundle.geom.edgeCount * 2;
  if (header.halfEdges !== expectedHalfEdges) {
    throw fsgxUnavailable(
      `FSGX0001 halfEdges=${header.halfEdges} does not match 2 * csr-v2 edges=${expectedHalfEdges}.`,
    );
  }
  if (fsgxAsset.nbytes !== undefined && fsgxAsset.nbytes !== header.expectedTotalBytes) {
    throw fsgxUnavailable(
      `FSGX0001 nbytes=${fsgxAsset.nbytes} does not match expectedTotalBytes=${header.expectedTotalBytes}.`,
    );
  }
  const declaredGraphSha = normalizeSha256Hex(bundle.assets?.graph?.sha256);
  if (header.graphSha256 && declaredGraphSha && header.graphSha256 !== declaredGraphSha) {
    throw fsgxUnavailable("FSGX0001 graphSha256 does not match graph.bin sha256.");
  }
  let handle = null;
  if (wasm?.FsgxRangeHandle && typeof wasm.FsgxRangeHandle.fromHeaderFrame === "function") {
    try {
      handle = wasm.FsgxRangeHandle.fromHeaderFrame(frameBytes);
    } catch (err) {
      const msg = err?.message || String(err || "");
      if (/audienceScope=enclave_private/i.test(msg)) {
        throw fsgxDisclosureRefused();
      }
      throw fsgxUnavailable(`WASM FsgxRangeHandle rejected FSGX0001 header: ${msg}`);
    }
  }
  if (bundle.fsgxHeader === null) {
    bundle.fsgxHeader = header;
    bundle.fsgxHandle = handle;
  } else {
    freeHandleSafe(handle);
  }
  return { header: bundle.fsgxHeader, fsgxGets };
}

async function fetchNodeHubClasses(bundle, nodeIds, transport) {
  const uniqueIds = [];
  const seen = new Set();
  for (const nid of nodeIds) {
    if (!seen.has(nid)) {
      seen.add(nid);
      uniqueIds.push(nid);
    }
  }
  const hubMap = new Map();
  if (uniqueIds.length === 0) return { hubMap, fsgxGets: 0 };
  const sec = bundle.fsgxHeader?.sections?.[FSGX_SEC_NODE_HUB_CLASS];
  if (!sec) {
    throw new DdkWireError(
      501,
      "search_not_supported",
      "unsupported",
      `FSGX0001 sidecar lacks required '${FSGX_SEC_NODE_HUB_CLASS}' section.`,
    );
  }
  const fsgxAsset = bundle.assets.graphExtMeta;
  const fsgxKey = resolveAssetKey(bundle.prefix, fsgxAsset.url);
  const rem = transport.remainingSubrequests();
  if (rem <= 0) {
    throw new DdkWireError(
      504,
      "search_interrupted",
      "interrupted",
      "Subrequest budget exhausted before FSGX0001 node_hub_class_u8 read.",
    );
  }
  const spans = uniqueIds.map((nid) => {
    if (nid < 0 || nid >= bundle.fsgxHeader.nodes) {
      throw fsgxUnavailable(`FSGX0001 node_hub_class_u8 index ${nid} out of range.`);
    }
    return { start: sec.offset + nid, end: sec.offset + nid + 1 };
  });
  const before = transport.stats.rangeGets;
  let bufs;
  try {
    bufs = await transport.fetchCoalescedSpans(fsgxKey, spans, fsgxAsset, { maxRequests: rem });
  } catch (err) {
    if (isSubrequestBudgetError(err)) {
      throw new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "Subrequest budget exhausted during FSGX0001 node_hub_class_u8 read.",
      );
    }
    throw err;
  }
  const fsgxGets = transport.stats.rangeGets - before;
  for (let i = 0; i < uniqueIds.length; i++) {
    hubMap.set(uniqueIds[i], bufs[i][0]);
  }
  return { hubMap, fsgxGets };
}

/**
 * Fetches 1-hop raw CSR neighbors for a batch of `(nodeId, inverse)` pairs in at most 2 waves.
 * When `fsgxPolicy` is supplied, also fetches exact `.fsgx` Range slices (zero whole-file reads)
 * and filters before applying pagination.
 * Rethrows real R2 integrity/ETag/missing errors; catches only subrequest/coalescing budget errors.
 */
async function fetchCsrNeighborsBatch(bundle, tasks, transport, filter, wasm, fsgxPolicy = null) {
  if (tasks.length === 0) {
    return { results: [], hasMore: false, rangeGets: 0, fsgxGets: 0, waves: 0, unread: false };
  }
  const geom = bundle.geom;
  const graphAsset = bundle.assets.graph;
  const graphKey = resolveAssetKey(bundle.prefix, graphAsset.url);

  const remW1 = transport.remainingSubrequests();
  if (remW1 <= 0) {
    throw new DdkWireError(
      504,
      "search_interrupted",
      "interrupted",
      "Subrequest budget exhausted before CSR directory read.",
    );
  }
  const dirSpans = tasks.map((t) => dirPairRange(geom, t.nodeId, t.inverse, bundle.csrHandle));
  const beforeW1 = transport.stats.rangeGets;
  let dirBufs;
  let w1Unread = false;
  let activeTasks = tasks;
  let activeDirSpans = dirSpans;
  try {
    const w1Cap = Math.max(1, Math.min(remW1, Math.floor(remW1 / 2) || 1));
    dirBufs = await transport.fetchCoalescedSpans(graphKey, dirSpans, graphAsset, {
      maxRequests: w1Cap,
    });
  } catch (err) {
    if (!isSubrequestBudgetError(err)) {
      throw err;
    }
    if (tasks.length === 1) {
      throw new DdkWireError(
        504,
        "search_interrupted",
        "interrupted",
        "Subrequest budget exhausted during CSR directory read.",
      );
    }
    activeTasks = tasks.slice(0, 1);
    activeDirSpans = dirSpans.slice(0, 1);
    try {
      dirBufs = await transport.fetchCoalescedSpans(graphKey, activeDirSpans, graphAsset, {
        maxRequests: Math.max(1, transport.remainingSubrequests()),
      });
    } catch (retryErr) {
      if (isSubrequestBudgetError(retryErr)) {
        throw new DdkWireError(
          504,
          "search_interrupted",
          "interrupted",
          "Subrequest budget exhausted during CSR directory read.",
        );
      }
      throw retryErr;
    }
    w1Unread = true;
  }
  const w1Gets = transport.stats.rangeGets - beforeW1;

  const currentOnly = filter.currentOnly !== false;
  const adjPlan = [];
  const taskEntries = new Array(activeTasks.length).fill(null);
  const taskToAdjIdx = new Array(activeTasks.length).fill(-1);
  for (let i = 0; i < activeTasks.length; i++) {
    const r = adjSliceRange(
      geom,
      dirBufs[i],
      activeTasks[i].nodeId,
      activeTasks[i].inverse,
      currentOnly,
      bundle.csrHandle,
    );
    if (r !== null) {
      taskEntries[i] = parseDirPairV2(dirBufs[i], geom.nodes, geom.edgeCount);
      taskToAdjIdx[i] = adjPlan.length;
      adjPlan.push(r);
    }
  }

  let adjBufs = [];
  let w2Gets = 0;
  let w2Unread = false;
  if (adjPlan.length > 0) {
    const remW2 = transport.remainingSubrequests();
    if (remW2 <= 0) {
      w2Unread = true;
    } else {
      const beforeW2 = transport.stats.rangeGets;
      try {
        adjBufs = await transport.fetchCoalescedSpans(graphKey, adjPlan, graphAsset, {
          maxRequests: remW2,
        });
      } catch (err) {
        if (!isSubrequestBudgetError(err)) {
          throw err;
        }
        adjBufs = [];
        for (const span of adjPlan) {
          if (transport.remainingSubrequests() <= 0) {
            w2Unread = true;
            break;
          }
          try {
            const buf = await transport.getRangeBytes(graphKey, span.start, span.end, graphAsset);
            adjBufs.push(buf);
          } catch (innerErr) {
            if (!isSubrequestBudgetError(innerErr)) {
              throw innerErr;
            }
            w2Unread = true;
            break;
          }
        }
      }
      w2Gets = transport.stats.rangeGets - beforeW2;
    }
  }

  let fsgxGets = 0;
  let fsgxSlicesByTask = null;
  if (fsgxPolicy !== null && adjBufs.length > 0) {
    const secs = bundle.fsgxHeader.sections;
    const needFlags =
      (fsgxPolicy.requiredFlagsMask | fsgxPolicy.forbiddenFlagsMask | fsgxPolicy.neverTraverseMask) !== 0 &&
      Boolean(secs[FSGX_SEC_EDGE_FLAGS]);
    const needWeight = fsgxPolicy.useFsgxWeights && Boolean(secs[FSGX_SEC_EDGE_WEIGHT]);
    const needSent =
      (fsgxPolicy.excludeSentinels ||
        fsgxPolicy.explicitRejectPositive ||
        fsgxPolicy.minSentinelCode !== null ||
        fsgxPolicy.maxSentinelCode !== null ||
        needWeight) &&
      Boolean(secs[FSGX_SEC_EDGE_SENTINEL]);
    const needPrec = fsgxPolicy.queryStartDay !== null && Boolean(secs[FSGX_SEC_EDGE_TIME_PRECISION]);

    if (needFlags || needSent || needPrec || needWeight) {
      const fsgxAsset = bundle.assets.graphExtMeta;
      const fsgxKey = resolveAssetKey(bundle.prefix, fsgxAsset.url);
      const fsgxSpans = [];
      const taskSpanIdx = new Array(activeTasks.length).fill(null);
      for (let i = 0; i < activeTasks.length; i++) {
        const ai = taskToAdjIdx[i];
        if (ai < 0 || ai >= adjBufs.length) continue;
        const entry = taskEntries[i];
        const scanCount = currentOnly ? entry.currentCount : entry.degree;
        if (scanCount === 0) continue;
        const heStart = (activeTasks[i].inverse ? geom.edgeCount : 0) + entry.offset;
        const map = { heStart, scanCount, flagsIdx: -1, sentIdx: -1, precIdx: -1, weightIdx: -1 };
        if (needFlags) {
          map.flagsIdx = fsgxSpans.length;
          fsgxSpans.push({
            start: secs[FSGX_SEC_EDGE_FLAGS].offset + heStart,
            end: secs[FSGX_SEC_EDGE_FLAGS].offset + heStart + scanCount,
          });
        }
        if (needSent) {
          map.sentIdx = fsgxSpans.length;
          fsgxSpans.push({
            start: secs[FSGX_SEC_EDGE_SENTINEL].offset + heStart,
            end: secs[FSGX_SEC_EDGE_SENTINEL].offset + heStart + scanCount,
          });
        }
        if (needPrec) {
          map.precIdx = fsgxSpans.length;
          fsgxSpans.push({
            start: secs[FSGX_SEC_EDGE_TIME_PRECISION].offset + heStart,
            end: secs[FSGX_SEC_EDGE_TIME_PRECISION].offset + heStart + scanCount,
          });
        }
        if (needWeight) {
          map.weightIdx = fsgxSpans.length;
          fsgxSpans.push({
            start: secs[FSGX_SEC_EDGE_WEIGHT].offset + heStart * 4,
            end: secs[FSGX_SEC_EDGE_WEIGHT].offset + (heStart + scanCount) * 4,
          });
        }
        taskSpanIdx[i] = map;
      }

      if (fsgxSpans.length > 0) {
        const remFsgx = transport.remainingSubrequests();
        if (remFsgx <= 0) {
          throw new DdkWireError(
            504,
            "search_interrupted",
            "interrupted",
            "Subrequest budget exhausted before FSGX0001 column Range read.",
          );
        }
        const beforeFsgx = transport.stats.rangeGets;
        let fetched;
        try {
          fetched = await transport.fetchCoalescedSpans(fsgxKey, fsgxSpans, fsgxAsset, {
            maxRequests: remFsgx,
          });
        } catch (err) {
          if (isSubrequestBudgetError(err)) {
            throw new DdkWireError(
              504,
              "search_interrupted",
              "interrupted",
              "Subrequest budget exhausted during FSGX0001 column Range read.",
            );
          }
          throw err;
        }
        fsgxGets = transport.stats.rangeGets - beforeFsgx;
        fsgxSlicesByTask = taskSpanIdx.map((m) =>
          m === null
            ? null
            : {
                heBaseOffset: m.heStart,
                flagsBytes: m.flagsIdx >= 0 ? fetched[m.flagsIdx] : null,
                sentBytes: m.sentIdx >= 0 ? fetched[m.sentIdx] : null,
                precBytes: m.precIdx >= 0 ? fetched[m.precIdx] : null,
                weightBytes: m.weightIdx >= 0 ? fetched[m.weightIdx] : null,
              },
        );
      }
    }
  }

  const results = [];
  let anyMore = false;
  const pendingDecoded = [];
  const useWasmSliceFilter =
    fsgxPolicy !== null &&
    typeof bundle.fsgxHandle?.filterPublicHalfEdgesFromSlices === "function";
  const needEndpointHubCheck =
    fsgxPolicy !== null &&
    fsgxPolicy.blockConduitTransit &&
    !fsgxPolicy.allowConduitEndpoints;

  for (let i = 0; i < activeTasks.length; i++) {
    const ai = taskToAdjIdx[i];
    if (ai < 0) {
      results.push([]);
      pendingDecoded.push(null);
      continue;
    }
    if (ai >= adjBufs.length) {
      results.push([]);
      pendingDecoded.push(null);
      w2Unread = true;
      continue;
    }
    const taskFilter =
      activeTasks[i].predicateAllowSet !== undefined
        ? {
            ...filter,
            predicateAllowSet: activeTasks[i].predicateAllowSet,
            predicateAllowList: activeTasks[i].predicateAllowList,
          }
        : filter;
    if (fsgxPolicy !== null) {
      const entry = taskEntries[i];
      const scanCount = currentOnly ? entry.currentCount : entry.degree;
      const rawDecoded = decodeCsrNeighborsFromSliceInternal(
        geom,
        dirBufs[i],
        adjBufs[ai],
        adjPlan[ai].start,
        activeTasks[i].inverse,
        { ...taskFilter, offset: 0, limit: scanCount },
        true,
      );
      const heBaseOffset = (activeTasks[i].inverse ? geom.edgeCount : 0) + entry.offset;
      const slices = fsgxSlicesByTask ? fsgxSlicesByTask[i] : { heBaseOffset };
      pendingDecoded.push({ candidates: rawDecoded.neighbors, heBaseOffset, slices });
      results.push(null);
    } else {
      const decoded = decodeNeighborsWithOptionalWasm(
        wasm,
        bundle.csrHandle,
        geom,
        dirBufs[i],
        adjBufs[ai],
        adjPlan[ai].start,
        activeTasks[i].inverse,
        taskFilter,
      );
      if (decoded.hasMore) anyMore = true;
      results.push(decoded.neighbors);
      pendingDecoded.push(null);
    }
  }
  if (fsgxPolicy !== null) {
    let hubMap = null;
    if (useWasmSliceFilter) {
      if (needEndpointHubCheck) {
        const checkIds = [];
        for (let i = 0; i < pendingDecoded.length; i++) {
          const item = pendingDecoded[i];
          if (item && item.candidates.length > 0) {
            checkIds.push(activeTasks[i].nodeId);
            for (const c of item.candidates) checkIds.push(c.target);
          }
        }
        if (checkIds.length > 0) {
          const hubRes = await fetchNodeHubClasses(bundle, checkIds, transport);
          fsgxGets += hubRes.fsgxGets;
          hubMap = hubRes.hubMap;
        }
      }
      const off = filter.offset ?? 0;
      const lim = filter.limit ?? 20;
      for (let i = 0; i < pendingDecoded.length; i++) {
        const item = pendingDecoded[i];
        if (item === null) continue;
        const filtered = filterPublicHalfEdgesFromSlicesWasm(
          bundle.fsgxHandle,
          bundle.fsgxHeader,
          activeTasks[i].nodeId,
          item.candidates,
          item.heBaseOffset,
          item.slices,
          fsgxPolicy,
          hubMap,
        );
        if (filtered.length > off + lim) anyMore = true;
        results[i] = filtered.slice(off, off + lim);
      }
    } else {
      const pendingFiltered = pendingDecoded.map((item) =>
        item === null
          ? null
          : filterPublicHalfEdgesFromSlicesJs(
              item.candidates,
              item.heBaseOffset,
              item.slices,
              fsgxPolicy,
            ),
      );
      if (needEndpointHubCheck) {
        const checkIds = [];
        for (let i = 0; i < pendingFiltered.length; i++) {
          const filtered = pendingFiltered[i];
          if (filtered && filtered.length > 0) {
            checkIds.push(activeTasks[i].nodeId);
            for (const n of filtered) checkIds.push(n.target);
          }
        }
        if (checkIds.length > 0) {
          const hubRes = await fetchNodeHubClasses(bundle, checkIds, transport);
          fsgxGets += hubRes.fsgxGets;
          hubMap = hubRes.hubMap;
        }
      }
      const off = filter.offset ?? 0;
      const lim = filter.limit ?? 20;
      for (let i = 0; i < pendingFiltered.length; i++) {
        let filtered = pendingFiltered[i];
        if (filtered === null) continue;
        if (hubMap !== null && filtered.length > 0) {
          if ((hubMap.get(activeTasks[i].nodeId) ?? 0) !== 0) {
            filtered = [];
          } else {
            filtered = filtered.filter((n) => (hubMap.get(n.target) ?? 0) === 0);
          }
        }
        if (filtered.length > off + lim) anyMore = true;
        results[i] = filtered.slice(off, off + lim);
      }
    }
  }
  while (results.length < tasks.length) results.push([]);

  return {
    results,
    hasMore: anyMore,
    rangeGets: w1Gets + w2Gets,
    fsgxGets,
    waves: adjPlan.length > 0 ? 2 : 1,
    unread: w1Unread || w2Unread,
  };
}

function resolveEdgeAllowlist(predByEdgeId, edgeIds) {
  if (!Array.isArray(edgeIds) || edgeIds.length === 0) {
    return { predicateAllowSet: null, predicateAllowList: null };
  }
  const list = [];
  const set = new Set();
  for (const eid of edgeIds) {
    const tid = predByEdgeId.get(eid);
    if (tid !== undefined && !set.has(tid)) {
      set.add(tid);
      list.push(tid);
    }
  }
  return { predicateAllowSet: set, predicateAllowList: list };
}

/**
 * Creates a modular `csr-v2` graph handler (`0 B` pinned CSR directory).
 */
export function createGraphHandler(options = {}) {
  const wasm = options.wasm ?? null;
  const maxMetaEntries = Math.max(1, options.maxMetaEntries ?? DEFAULT_MAX_META_ENTRIES);
  const maxRangeBytes = options.maxRangeBytes ?? DEFAULT_MAX_RANGE_BYTES;
  const maxBridgeBytes = options.maxBridgeBytes ?? DEFAULT_MAX_BRIDGE_BYTES;
  const maxSubrequests = options.maxSubrequests ?? DEFAULT_MAX_SUBREQUESTS;
  const maxFrameInflateBytes = options.maxFrameInflateBytes ?? DEFAULT_MAX_FRAME_INFLATE_BYTES;

  const metaLru = createBoundedMetaLru({
    maxEntries: maxMetaEntries,
    onEvict: freeHandleSafe,
  });
  const macro = createMacroHandler({ maxRangeBytes, maxBridgeBytes, maxSubrequests });

  async function loadGraphMetaBundle(manifestPrefix, graphManifest, transport) {
    assertPublicFsgxManifestScope(graphManifest);
    const geom = buildGraphGeometry(graphManifest);
    const nkShardCount = Number.isSafeInteger(graphManifest.nodeKeyHashShardCount)
      ? graphManifest.nodeKeyHashShardCount
      : 1;
    const isSharded = nkShardCount > 1 && Array.isArray(graphManifest.nodeKeyShards);
    let keyBundle;
    let nodeKeyShardById = null;
    if (isSharded) {
      if (!wasm?.ExactKeyV2RangeHandle?.fromMetaBytes) {
        throw new DdkWireError(
          501,
          "search_not_supported",
          "unsupported",
          "The configured engine requires ExactKeyV2RangeHandle for exact key resolution.",
        );
      }
      const textMetaAsset =
        graphManifest.assets?.textMeta || graphManifest.assets?.nodeTextMeta;
      const textFramesAsset =
        graphManifest.assets?.textFrames || graphManifest.assets?.nodeTextFrames;
      if (!textMetaAsset || !textFramesAsset) {
        throw new DdkWireError(
          503,
          "search_unavailable",
          "broken",
          "Incomplete FSTX0001 node text assets for sharded graph bundle.",
        );
      }
      const rawTextMeta = await transport.getWholeBytes(
        resolveAssetKey(manifestPrefix, textMetaAsset.url),
        textMetaAsset,
      );
      const textMeta = parseTextMeta(rawTextMeta);
      nodeKeyShardById = new Map();
      for (const s of graphManifest.nodeKeyShards) {
        nodeKeyShardById.set(s.shardId, s);
      }
      keyBundle = {
        prefix: manifestPrefix,
        assets: {
          ...graphManifest.assets,
          textMeta: textMetaAsset,
          textFrames: textFramesAsset,
        },
        keyFormat: "node_index_prefixed",
        exactV2Engine: null,
        exactV2Meta: null,
        textMeta,
        numDocs: textMeta.numDocs,
      };
    } else {
      keyBundle = await loadFsek2AndTextBundle(
        manifestPrefix,
        graphManifest.assets,
        "node_index_prefixed",
        transport,
        wasm,
      );
    }
    let csrHandle = null;
    try {
      csrHandle =
        wasm?.RangeCsrGraphHandle && typeof wasm.RangeCsrGraphHandle.fromGeometry === "function"
          ? wasm.RangeCsrGraphHandle.fromGeometry(geom.nodes, geom.stride * 2, 2)
          : null;
      const schema = buildGraphSchemaIndex(graphManifest.nodeTables, graphManifest.edgeTypes);
      return {
        ...keyBundle,
        shardedNodeKeys: isSharded,
        nodeKeyHashShardCount: nkShardCount,
        nodeKeyShardById,
        geom,
        csrHandle,
        fsgxHeader: null,
        fsgxHandle: null,
        ...schema,
        free() {
          freeHandleSafe(this.fsgxHandle);
          this.fsgxHandle = null;
          freeHandleSafe(this.csrHandle);
          this.csrHandle = null;
          csrHandle = null;
          freeHandleSafe(this.exactV2Engine);
          this.exactV2Engine = null;
          keyBundle.exactV2Engine = null;
        },
      };
    } catch (err) {
      freeHandleSafe(csrHandle);
      freeHandleSafe(keyBundle.exactV2Engine);
      keyBundle.exactV2Engine = null;
      throw err;
    }
  }

  async function loadNodeKeyShard(catalog, manifestPrefix, graphManifest, bundle, shardSpec, transport) {
    const metaSha = shardSpec.assets?.exactKeysV2Meta?.sha256 || "";
    const graphSha = graphManifest.assets?.graph?.sha256 || "";
    const shardCacheKey = `${catalog || graphManifest.catalog || ""}:graph-nk:${manifestPrefix}:${graphSha}:shard:${shardSpec.shardId}:${metaSha}`;
    return metaLru.getOrLoad(shardCacheKey, async () => {
      if (!wasm?.ExactKeyV2RangeHandle?.fromMetaBytes) {
        throw new DdkWireError(
          501,
          "search_not_supported",
          "unsupported",
          "The configured engine requires ExactKeyV2RangeHandle for exact key resolution.",
        );
      }
      const metaAsset = shardSpec.assets?.exactKeysV2Meta;
      const pagesAsset = shardSpec.assets?.exactKeysV2Pages;
      if (!metaAsset || !pagesAsset) {
        throw new DdkWireError(
          503,
          "search_unavailable",
          "broken",
          `Incomplete FSEK0002 node-key shard ${shardSpec.shardId} assets.`,
        );
      }
      const rawMeta = await transport.getWholeBytes(
        resolveAssetKey(manifestPrefix, metaAsset.url),
        metaAsset,
      );
      const engine = wasm.ExactKeyV2RangeHandle.fromMetaBytes(rawMeta);
      try {
        const meta = JSON.parse(engine.metaJson());
        validateGraphShardFsek2Meta(meta, shardSpec.assets, bundle.numDocs);
        return {
          prefix: manifestPrefix,
          assets: shardSpec.assets,
          exactV2Engine: engine,
          exactV2Meta: meta,
          free() {
            freeHandleSafe(this.exactV2Engine);
            this.exactV2Engine = null;
          },
        };
      } catch (err) {
        freeHandleSafe(engine);
        throw err;
      }
    });
  }

  async function lookupGraphNodeKey(catalog, manifestPrefix, graphManifest, bundle, lookupKey, transport) {
    if (!bundle.shardedNodeKeys) {
      return lookupFsek2Docs(bundle, lookupKey, undefined, transport, {
        maxRequests: transport.remainingSubrequests(),
      });
    }
    const shardId = await exactKeyShardId(lookupKey, bundle.nodeKeyHashShardCount);
    const shardSpec = bundle.nodeKeyShardById.get(shardId);
    if (!shardSpec) {
      return { pins: [], exactPageGets: 0, exactOverflowGets: 0, degraded: false };
    }
    const shardLease = await loadNodeKeyShard(
      catalog,
      manifestPrefix,
      graphManifest,
      bundle,
      shardSpec,
      transport,
    );
    try {
      return await lookupFsek2Docs(shardLease.value, lookupKey, undefined, transport, {
        maxRequests: transport.remainingSubrequests(),
      });
    } finally {
      shardLease.release();
    }
  }

  async function resolveStartNode(catalog, manifestPrefix, graphManifest, bundle, nodeRef, transport) {
    if (!isPlainObject(nodeRef) || typeof nodeRef.dataset !== "string" || !nodeRef.key) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "Invalid node reference.",
      );
    }
    const nt = bundle.nodeTableByDataset.get(nodeRef.dataset);
    if (!nt) {
      return { nodeId: null, nodeIndex: null, keyLookupGets: 0, keyHydrateGets: 0 };
    }
    const keyList = Array.isArray(nodeRef.key) ? nodeRef.key : [nodeRef.key];
    const enc = nt.keyEncoding || "raw";
    const encoded = encodeGraphNodeKeyParts(keyList, enc);
    let lookupKey = `${nt.nodeIndex}${RAW_SEQ_SEP}${encoded}`;
    let triedHex = enc === "hex";
    if (enc !== "hex" && compactExactKey(lookupKey).length < 2) {
      const hexEnc = encodeGraphNodeHexFallback(keyList);
      lookupKey = `${nt.nodeIndex}${RAW_SEQ_SEP}${hexEnc}`;
      triedHex = true;
    }
    let lookup = await lookupGraphNodeKey(
      catalog,
      manifestPrefix,
      graphManifest,
      bundle,
      lookupKey,
      transport,
    );
    let keyLookupGets = lookup.exactPageGets + lookup.exactOverflowGets;
    if (lookup.pins.length === 0 && !triedHex && !bundle.shardedNodeKeys) {
      const hexEnc = encodeGraphNodeHexFallback(keyList);
      lookupKey = `${nt.nodeIndex}${RAW_SEQ_SEP}${hexEnc}`;
      lookup = await lookupGraphNodeKey(
        catalog,
        manifestPrefix,
        graphManifest,
        bundle,
        lookupKey,
        transport,
      );
      keyLookupGets += lookup.exactPageGets + lookup.exactOverflowGets;
    }
    if (lookup.pins.length === 0) {
      return { nodeId: null, nodeIndex: nt.nodeIndex, keyLookupGets, keyHydrateGets: 0 };
    }
    const candIds = [];
    const seen = new Set();
    for (const p of lookup.pins) {
      if (!seen.has(p.docIdx)) {
        seen.add(p.docIdx);
        candIds.push(p.docIdx);
      }
    }
    const hyd = await hydrateFstxDocs(bundle, candIds, transport, { maxFrameInflateBytes });
    for (let i = 0; i < candIds.length; i++) {
      if (hyd.texts[i] === null) continue;
      const rec = JSON.parse(hyd.texts[i]);
      if (rec.nodeIndex === nt.nodeIndex && keysEqual(rec.key, keyList)) {
        return {
          nodeId: candIds[i],
          nodeIndex: nt.nodeIndex,
          keyLookupGets,
          keyHydrateGets: hyd.payloadGets,
        };
      }
    }
    return {
      nodeId: null,
      nodeIndex: nt.nodeIndex,
      keyLookupGets,
      keyHydrateGets: hyd.payloadGets,
    };
  }

  async function neighbors({
    catalog,
    graphManifest,
    manifestPrefix = "",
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
    if (!graphManifest || !isPlainObject(graphManifest)) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        "No graph index exists for this catalog.",
      );
    }
    const direction = parseDirection(body.direction, "out");
    const limit = body.limit === undefined ? 20 : body.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_GRAPH_LIMIT) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `limit must be an integer in 1..=${MAX_GRAPH_LIMIT}.`,
      );
    }
    const offset = parseCursorOffset(body.cursor);
    const currentOnly = parseCurrentOnly(body.currentOnly);
    const asOfYear = parseAsOfYear(body.asOfYear);
    const fsgxPolicy = parseFsgxPolicy(body);
    assertPublicFsgxManifestScope(graphManifest);

    const ownedTransport =
      transport ??
      new R2RangeTransport(bucket, {
        ctx,
        wasm,
        maxSubrequests,
        maxRangeBytes,
        maxBridgeBytes,
      });

    const cacheKey = `${catalog || graphManifest.catalog || ""}:graph:${manifestPrefix}:${graphManifest.assets?.graph?.sha256 || ""}:${graphManifest.assets?.graphExtMeta?.sha256 || ""}:${graphManifest.fsgxHeaderBytes ?? ""}`;
    const lease = await metaLru.getOrLoad(cacheKey, () =>
      loadGraphMetaBundle(manifestPrefix, graphManifest, ownedTransport),
    );
    try {
      const b = lease.value;
      let fsgxGets = 0;
      if (fsgxPolicy !== null) {
        const hdrRes = await ensureFsgxHeaderLoaded(b, graphManifest, ownedTransport, wasm);
        fsgxGets += hdrRes.fsgxGets;
        assertFsgxPolicySectionsSupported(hdrRes.header, fsgxPolicy);
      }
      const start = await resolveStartNode(
        catalog,
        manifestPrefix,
        graphManifest,
        b,
        body.node,
        ownedTransport,
      );
      const withFsgxRangeGets = (rg) =>
        fsgxGets > 0 ? { ...rg, fsgx: fsgxGets, total: rg.total + fsgxGets } : rg;
      if (start.nodeId === null) {
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          node: body.node,
          neighbors: [],
          more: false,
          unread: false,
          nextCursor: null,
          rangeGets: withFsgxRangeGets({
            csrPerHop: 0,
            csrWavesPerHop: 0,
            keyLookup: start.keyLookupGets,
            keyHydrate: start.keyHydrateGets,
            total: start.keyLookupGets + start.keyHydrateGets,
          }),
        };
      }

      const allow = resolveEdgeAllowlist(b.predByEdgeId, body.edgeIds);
      if (allow.predicateAllowList && allow.predicateAllowList.length === 0) {
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          node: body.node,
          neighbors: [],
          more: false,
          unread: false,
          nextCursor: null,
          rangeGets: withFsgxRangeGets({
            csrPerHop: 0,
            csrWavesPerHop: 0,
            keyLookup: start.keyLookupGets,
            keyHydrate: start.keyHydrateGets,
            total: start.keyLookupGets + start.keyHydrateGets,
          }),
        };
      }

      const dirInverses = direction === "both" ? [false, true] : [direction === "in"];
      const tasks = [];
      for (const inv of dirInverses) {
        if (b.hasCompleteEdgeSchema) {
          const valid = schemaEdgesFrom(
            b.edgeTypes,
            start.nodeIndex,
            inv,
            allow.predicateAllowSet,
          );
          if (valid.length === 0) continue;
        }
        tasks.push({ nodeId: start.nodeId, inverse: inv, dirStr: inv ? "in" : "out" });
      }
      if (tasks.length === 0) {
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          node: body.node,
          neighbors: [],
          more: false,
          unread: false,
          nextCursor: null,
          rangeGets: withFsgxRangeGets({
            csrPerHop: 0,
            csrWavesPerHop: 0,
            keyLookup: start.keyLookupGets,
            keyHydrate: start.keyHydrateGets,
            total: start.keyLookupGets + start.keyHydrateGets,
          }),
        };
      }

      const dualDir = tasks.length > 1;
      const filter = {
        currentOnly,
        asOfYear,
        predicateAllowSet: allow.predicateAllowSet,
        predicateAllowList: allow.predicateAllowList,
        includeQuarantined: body.includeQuarantined === true,
        offset: dualDir ? 0 : offset,
        limit: dualDir ? offset + limit + 1 : limit,
      };

      const batch = await fetchCsrNeighborsBatch(b, tasks, ownedTransport, filter, wasm, fsgxPolicy);
      fsgxGets += batch.fsgxGets;
      const rawItems = [];
      for (let t = 0; t < tasks.length; t++) {
        for (const n of batch.results[t]) {
          rawItems.push({ decoded: n, dirStr: tasks[t].dirStr });
        }
      }
      const more = dualDir ? rawItems.length > offset + limit : Boolean(batch.hasMore);
      const pageItems = dualDir
        ? rawItems.slice(offset, offset + limit)
        : rawItems.slice(0, limit);

      const targetIds = [];
      const seenTarget = new Set();
      for (const item of pageItems) {
        if (!seenTarget.has(item.decoded.target)) {
          seenTarget.add(item.decoded.target);
          targetIds.push(item.decoded.target);
        }
      }
      const hydTargets = await hydrateFstxDocs(b, targetIds, ownedTransport, {
        maxFrameInflateBytes,
      });
      const recByNode = new Map();
      for (let i = 0; i < targetIds.length; i++) {
        if (hydTargets.texts[i] !== null) {
          recByNode.set(targetIds[i], JSON.parse(hydTargets.texts[i]));
        }
      }

      const outNeighbors = [];
      for (const item of pageItems) {
        const rec = recByNode.get(item.decoded.target);
        if (!rec) continue;
        outNeighbors.push(formatHop(item.decoded, b.edgeIdByPred, item.dirStr, rec));
      }

      const keyHydrate = start.keyHydrateGets + hydTargets.payloadGets;
      return {
        schema_version: DDK_SCHEMA_VERSION,
        catalog: catalog ?? graphManifest.catalog ?? "",
        node: body.node,
        neighbors: outNeighbors,
        more,
        unread: Boolean(batch.unread || hydTargets.degraded),
        nextCursor: more ? `g0:${offset + outNeighbors.length}` : null,
        rangeGets: withFsgxRangeGets({
          csrPerHop: batch.rangeGets,
          csrWavesPerHop: batch.waves,
          keyLookup: start.keyLookupGets,
          keyHydrate,
          total: start.keyLookupGets + keyHydrate + batch.rangeGets,
        }),
      };
    } finally {
      lease.release();
    }
  }

  async function paths({
    catalog,
    graphManifest,
    manifestPrefix = "",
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
    if (!graphManifest || !isPlainObject(graphManifest)) {
      throw new DdkWireError(
        404,
        "search_not_indexed",
        "missing",
        "No graph index exists for this catalog.",
      );
    }
    const direction = parseDirection(body.direction, "both");
    const maxHops = body.maxHops === undefined ? 2 : body.maxHops;
    if (!Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > MAX_PATHS_HOPS) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `maxHops must be in 1..=${MAX_PATHS_HOPS}.`,
      );
    }
    const limit = body.limit === undefined ? 10 : body.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_GRAPH_LIMIT) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        `limit must be an integer in 1..=${MAX_GRAPH_LIMIT}.`,
      );
    }
    const targetDataset =
      body.targetDataset === undefined || body.targetDataset === null ? null : body.targetDataset;
    if (targetDataset !== null && (typeof targetDataset !== "string" || !targetDataset)) {
      throw new DdkWireError(
        400,
        "invalid_search_request",
        "question",
        "targetDataset must be a non-empty string when provided.",
      );
    }
    const hasTarget = body.target !== undefined && body.target !== null;
    if (hasTarget) {
      if (!isPlainObject(body.target) || typeof body.target.dataset !== "string" || !body.target.key) {
        throw new DdkWireError(
          400,
          "invalid_search_request",
          "question",
          "Invalid target node reference.",
        );
      }
      if (targetDataset !== null && body.target.dataset !== targetDataset) {
        throw new DdkWireError(
          400,
          "invalid_search_request",
          "question",
          "target.dataset does not match targetDataset.",
        );
      }
    }
    const currentOnly = parseCurrentOnly(body.currentOnly);
    const asOfYear = parseAsOfYear(body.asOfYear);
    const fsgxPolicy = parseFsgxPolicy(body);
    assertPublicFsgxManifestScope(graphManifest);

    const ownedTransport =
      transport ??
      new R2RangeTransport(bucket, {
        ctx,
        wasm,
        maxSubrequests,
        maxRangeBytes,
        maxBridgeBytes,
      });

    const cacheKey = `${catalog || graphManifest.catalog || ""}:graph:${manifestPrefix}:${graphManifest.assets?.graph?.sha256 || ""}:${graphManifest.assets?.graphExtMeta?.sha256 || ""}:${graphManifest.fsgxHeaderBytes ?? ""}`;
    const lease = await metaLru.getOrLoad(cacheKey, () =>
      loadGraphMetaBundle(manifestPrefix, graphManifest, ownedTransport),
    );
    try {
      const b = lease.value;
      let fsgxGets = 0;
      if (fsgxPolicy !== null) {
        const hdrRes = await ensureFsgxHeaderLoaded(b, graphManifest, ownedTransport, wasm);
        fsgxGets += hdrRes.fsgxGets;
        assertFsgxPolicySectionsSupported(hdrRes.header, fsgxPolicy);
      }
      const withFsgxRangeGets = (rg) =>
        fsgxGets > 0 ? { ...rg, fsgx: fsgxGets, total: rg.total + fsgxGets } : rg;
      const start = await resolveStartNode(
        catalog,
        manifestPrefix,
        graphManifest,
        b,
        body.start,
        ownedTransport,
      );
      if (start.nodeId === null) {
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          start: body.start,
          ...(hasTarget ? { target: body.target } : {}),
          paths: [],
          more: false,
          unread: false,
          ...(hasTarget || maxHops >= 3
            ? { truncated: false, subrequests: ownedTransport.stats.subrequests }
            : {}),
          rangeGets: withFsgxRangeGets({
            csrPerHop: 0,
            csrWavesPerHop: 0,
            csrTotal: 0,
            keyLookup: start.keyLookupGets,
            keyHydrate: start.keyHydrateGets,
            total: start.keyLookupGets + start.keyHydrateGets,
            ...(hasTarget || maxHops >= 3
              ? { wholeGets: ownedTransport.stats.wholeGets }
              : {}),
          }),
        };
      }

      const allow = resolveEdgeAllowlist(b.predByEdgeId, body.edgeIds);
      const makeEmptyPathsResp = (keyLookup, keyHydrate, extra = {}) => ({
        schema_version: DDK_SCHEMA_VERSION,
        catalog: catalog ?? graphManifest.catalog ?? "",
        start: body.start,
        ...(hasTarget ? { target: body.target } : {}),
        paths: [],
        more: false,
        unread: Boolean(extra.unread),
        ...(hasTarget || maxHops >= 3
          ? {
              truncated: Boolean(extra.truncated),
              ...(extra.truncationReason ? { truncationReason: extra.truncationReason } : {}),
              subrequests: ownedTransport.stats.subrequests,
            }
          : {}),
        rangeGets: withFsgxRangeGets({
          csrPerHop: 0,
          csrWavesPerHop: 0,
          csrTotal: 0,
          keyLookup,
          keyHydrate,
          total: keyLookup + keyHydrate,
          ...(hasTarget || maxHops >= 3
            ? {
                wholeGets: ownedTransport.stats.wholeGets,
                subrequests: ownedTransport.stats.subrequests,
                frontierCap: MAX_PATHS_FRONTIER,
                wavesExpanded: 0,
                fwdExpanded: 0,
                revExpanded: 0,
              }
            : {}),
        }),
      });
      const emptyPathsResp = () => makeEmptyPathsResp(start.keyLookupGets, start.keyHydrateGets);

      if (allow.predicateAllowList && allow.predicateAllowList.length === 0) {
        return emptyPathsResp();
      }

      let targetNodeIndex = null;
      if (targetDataset !== null) {
        const targetNt = b.nodeTableByDataset.get(targetDataset);
        if (!targetNt) return emptyPathsResp();
        targetNodeIndex = targetNt.nodeIndex;
      }

      const baseFilter = {
        currentOnly,
        asOfYear,
        predicateAllowSet: allow.predicateAllowSet,
        predicateAllowList: allow.predicateAllowList,
        includeQuarantined: body.includeQuarantined === true,
        offset: 0,
        limit: MAX_GRAPH_LIMIT,
      };

      const hydrateWinningCandidates = async (candidates, startHydrateGets) => {
        const nodeRecCache = new Map();
        const foundPaths = [];
        let keyHydrate = startHydrateGets;
        let hydUnread = false;
        let extraCsrGets = 0;
        let cursor = 0;
        while (cursor < candidates.length && foundPaths.length < limit) {
          const take = limit - foundPaths.length;
          const batchCands = candidates.slice(cursor, cursor + take);
          cursor += batchCands.length;

          // Resolve true forward csr-v2 `asserted` bit for any reverse-expanded "out" hops
          // (since inverse CSR half always clears asserted=false).
          const fwdAssertedFromIds = [];
          const fwdSeen = new Set();
          for (const cand of batchCands) {
            for (const step of cand.steps) {
              if (step.needsForwardAsserted && !fwdSeen.has(step.from)) {
                fwdSeen.add(step.from);
                fwdAssertedFromIds.push(step.from);
              }
            }
          }
          const fwdRecordsByFrom = new Map();
          if (fwdAssertedFromIds.length > 0) {
            fwdAssertedFromIds.sort((a, b2) => a - b2);
            const fwdTasks = fwdAssertedFromIds.map((nodeId) => ({
              nodeId,
              inverse: false,
              dirStr: "out",
            }));
            try {
              const fwdBatch = await fetchCsrNeighborsBatch(
                b,
                fwdTasks,
                ownedTransport,
                { ...baseFilter, limit: MAX_BIBFS_DEGREE_LIMIT },
                wasm,
                null,
              );
              extraCsrGets += fwdBatch.rangeGets;
              if (fwdBatch.unread || fwdBatch.hasMore) hydUnread = true;
              for (let t = 0; t < fwdTasks.length; t++) {
                fwdRecordsByFrom.set(fwdTasks[t].nodeId, fwdBatch.results[t]);
              }
            } catch (err) {
              if (!isBudgetExhaustedError(err)) throw err;
              hydUnread = true;
            }
          }

          const needHydrateIds = [];
          const needSet = new Set();
          for (const cand of batchCands) {
            for (const nid of cand.ids) {
              if (!nodeRecCache.has(nid) && !needSet.has(nid)) {
                needSet.add(nid);
                needHydrateIds.push(nid);
              }
            }
          }
          let hydDegraded = false;
          if (needHydrateIds.length > 0) {
            try {
              const hyd = await hydrateFstxDocs(b, needHydrateIds, ownedTransport, {
                maxFrameInflateBytes,
              });
              keyHydrate += hyd.payloadGets;
              if (hyd.degraded) {
                hydUnread = true;
                hydDegraded = true;
              }
              for (let i = 0; i < needHydrateIds.length; i++) {
                if (hyd.texts[i] !== null) {
                  nodeRecCache.set(needHydrateIds[i], JSON.parse(hyd.texts[i]));
                }
              }
            } catch (err) {
              if (!isBudgetExhaustedError(err)) throw err;
              hydUnread = true;
              hydDegraded = true;
            }
          }

          for (const cand of batchCands) {
            if (cand.steps.length === 0) {
              foundPaths.push({
                hops: [],
                hopCount: 0,
                totalWeight: 0,
                score: 0,
                pathIds: cand.ids,
              });
              continue;
            }
            let valid = true;
            const hops = [];
            for (let i = 0; i < cand.steps.length; i++) {
              const step = cand.steps[i];
              const toRec = nodeRecCache.get(step.to);
              if (!toRec) {
                valid = false;
                break;
              }
              if (i < cand.steps.length - 1 && toRec.external) {
                valid = false;
                break;
              }
              let hopDecoded = step.decoded;
              if (step.needsForwardAsserted) {
                const fwdList = fwdRecordsByFrom.get(step.from) || [];
                const matches = fwdList.filter(
                  (r) =>
                    r.target === step.to &&
                    r.predicate === step.decoded.predicate &&
                    r.startYear === step.decoded.startYear &&
                    r.endYear === step.decoded.endYear &&
                    r.current === step.decoded.current &&
                    r.conflict === step.decoded.conflict &&
                    r.quarantined === step.decoded.quarantined,
                );
                const exact =
                  (!fsgxPolicy?.useFsgxWeights &&
                    matches.find((r) => r.weight === step.decoded.weight)) ||
                  matches.sort((a, b2) => b2.weight - a.weight)[0];
                if (exact) {
                  hopDecoded = { ...step.decoded, asserted: Boolean(exact.asserted), inverse: false };
                }
              }
              hops.push(formatHop(hopDecoded, b.edgeIdByPred, step.dirStr, toRec));
            }
            if (!valid) continue;
            const lastRec = nodeRecCache.get(cand.ids[cand.ids.length - 1]);
            if (targetDataset !== null && lastRec?.dataset !== targetDataset) continue;
            foundPaths.push({
              hops,
              hopCount: cand.hopCount,
              totalWeight: Math.round(cand.totalWeight * 1e6) / 1e6,
              score: Math.round(cand.prodWeight * 1e6) / 1e6,
              pathIds: cand.ids,
            });
          }
          if (hydDegraded) break;
        }
        return {
          foundPaths,
          keyHydrate,
          extraCsrGets,
          hydUnread,
          hasMoreCands: cursor < candidates.length,
        };
      };

      const checkHubsCached = async (hubCache, nodeIds) => {
        const missing = [];
        for (const nid of nodeIds) {
          if (!hubCache.has(nid)) missing.push(nid);
        }
        if (missing.length === 0) return { ok: true };
        try {
          const hubRes = await fetchNodeHubClasses(b, missing, ownedTransport);
          fsgxGets += hubRes.fsgxGets;
          for (const [nid, cls] of hubRes.hubMap.entries()) {
            hubCache.set(nid, cls);
          }
          return { ok: true };
        } catch (err) {
          if (isBudgetExhaustedError(err)) return { ok: false, budgetHit: true };
          throw err;
        }
      };

      if (hasTarget) {
        let target;
        try {
          target = await resolveStartNode(
            catalog,
            manifestPrefix,
            graphManifest,
            b,
            body.target,
            ownedTransport,
          );
        } catch (err) {
          if (!isBudgetExhaustedError(err)) throw err;
          return makeEmptyPathsResp(start.keyLookupGets, start.keyHydrateGets, {
            unread: true,
            truncated: true,
            truncationReason: "subrequest_budget",
          });
        }
        const baseKeyLookup = start.keyLookupGets + target.keyLookupGets;
        const baseKeyHydrate = start.keyHydrateGets + target.keyHydrateGets;
        if (target.nodeId === null) {
          return makeEmptyPathsResp(baseKeyLookup, baseKeyHydrate);
        }
        if (targetDataset !== null && target.nodeIndex !== targetNodeIndex) {
          return makeEmptyPathsResp(baseKeyLookup, baseKeyHydrate);
        }

        const hubCache = new Map();
        if (fsgxPolicy?.blockConduitTransit && !fsgxPolicy.allowConduitEndpoints) {
          const check = await checkHubsCached(hubCache, [start.nodeId, target.nodeId]);
          if (!check.ok) {
            return makeEmptyPathsResp(baseKeyLookup, baseKeyHydrate, {
              unread: true,
              truncated: true,
              truncationReason: "subrequest_budget",
            });
          }
          if ((hubCache.get(start.nodeId) ?? 0) !== 0 || (hubCache.get(target.nodeId) ?? 0) !== 0) {
            return makeEmptyPathsResp(baseKeyLookup, baseKeyHydrate);
          }
        }

        if (start.nodeId === target.nodeId) {
          return {
            schema_version: DDK_SCHEMA_VERSION,
            catalog: catalog ?? graphManifest.catalog ?? "",
            start: body.start,
            target: body.target,
            paths: [
              {
                hops: [],
                hopCount: 0,
                totalWeight: 0,
                score: 0,
                pathIds: [start.nodeId],
              },
            ],
            more: false,
            unread: false,
            truncated: false,
            subrequests: ownedTransport.stats.subrequests,
            rangeGets: withFsgxRangeGets({
              csrPerHop: 0,
              csrWavesPerHop: 0,
              csrTotal: 0,
              keyLookup: baseKeyLookup,
              keyHydrate: baseKeyHydrate,
              total: baseKeyLookup + baseKeyHydrate,
              wholeGets: ownedTransport.stats.wholeGets,
              subrequests: ownedTransport.stats.subrequests,
              frontierCap: MAX_PATHS_FRONTIER,
              wavesExpanded: 0,
              fwdExpanded: 0,
              revExpanded: 0,
            }),
          };
        }

        const bibfsFilter = { ...baseFilter, limit: MAX_BIBFS_DEGREE_LIMIT };
        const nodeIndexById = new Map([
          [start.nodeId, start.nodeIndex],
          [target.nodeId, target.nodeIndex],
        ]);
        const fwdDist = new Map([[start.nodeId, 0]]);
        const revDist = new Map([[target.nodeId, 0]]);
        const fwdParents = new Map();
        const revChildren = new Map();
        let fwdFrontier = [start.nodeId];
        let revFrontier = [target.nodeId];
        let fwdDepth = 0;
        let revDepth = 0;
        let csrTotal = 0;
        let csrPerHop = 0;
        let csrWavesPerHop = 0;
        let wavesExpanded = 0;
        let fwdExpanded = 0;
        let revExpanded = 0;
        let unread = false;
        let truncated = false;
        let truncationReason = null;
        let meetNodes = [];

        while (fwdFrontier.length > 0 && revFrontier.length > 0 && fwdDepth + revDepth < maxHops) {
          const expandFwd = fwdFrontier.length <= revFrontier.length;
          const activeFrontier = expandFwd ? fwdFrontier : revFrontier;

          if (activeFrontier.length > MAX_PATHS_FRONTIER) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "frontier_cap";
            break;
          }
          if (ownedTransport.remainingSubrequests() < MAX_BIBFS_SUBREQUEST_RESERVE) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "subrequest_budget";
            break;
          }

          const sortedFrontier = activeFrontier.slice().sort((a, b2) => a - b2);
          const scanInvs =
            direction === "both"
              ? [false, true]
              : expandFwd
                ? [direction === "in"]
                : [direction === "out"];
          const waveTasks = [];
          for (const nodeId of sortedFrontier) {
            const knownIdx = nodeIndexById.get(nodeId);
            for (const inv of scanInvs) {
              if (b.hasCompleteEdgeSchema && knownIdx !== undefined) {
                const valid = schemaEdgesFrom(b.edgeTypes, knownIdx, inv, allow.predicateAllowSet);
                if (valid.length === 0) continue;
              }
              waveTasks.push({ nodeId, inverse: inv, dirStr: inv ? "in" : "out" });
            }
          }
          if (waveTasks.length === 0) {
            break;
          }
          waveTasks.sort((a, b2) =>
            a.inverse === b2.inverse ? a.nodeId - b2.nodeId : a.inverse ? 1 : -1,
          );

          let batch;
          try {
            batch = await fetchCsrNeighborsBatch(
              b,
              waveTasks,
              ownedTransport,
              bibfsFilter,
              wasm,
              fsgxPolicy,
            );
          } catch (err) {
            if (!isBudgetExhaustedError(err)) throw err;
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "subrequest_budget";
            break;
          }

          fsgxGets += batch.fsgxGets;
          csrTotal += batch.rangeGets;
          csrPerHop = Math.max(csrPerHop, batch.rangeGets);
          csrWavesPerHop = Math.max(csrWavesPerHop, batch.waves);
          wavesExpanded += 1;
          if (expandFwd) fwdExpanded += sortedFrontier.length;
          else revExpanded += sortedFrontier.length;
          if (batch.hasMore) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "degree_cap";
          } else if (batch.unread) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "subrequest_budget";
          }

          const ownDist = expandFwd ? fwdDist : revDist;
          const oppDist = expandFwd ? revDist : fwdDist;
          const nextDepth = (expandFwd ? fwdDepth : revDepth) + 1;

          const pendingEdges = [];
          const needHubIds = new Set();
          for (let t = 0; t < waveTasks.length; t++) {
            const task = waveTasks[t];
            for (const n of batch.results[t]) {
              const peerId = n.target;
              if (peerId === task.nodeId) continue;
              const prevOwnDepth = ownDist.get(peerId);
              if (prevOwnDepth !== undefined && prevOwnDepth < nextDepth) continue;

              const peerIdx = b.hasCompleteEdgeSchema
                ? endpointNodeIndex(b.edgeTypeByPred, n.predicate, task.inverse)
                : null;
              if (peerIdx !== null) {
                nodeIndexById.set(peerId, peerIdx);
                const isEndpoint = peerId === start.nodeId || peerId === target.nodeId;
                if (!isEndpoint && b.nodeTableByIndex.get(peerIdx)?.external) continue;
              }
              const step = expandFwd
                ? {
                    from: task.nodeId,
                    to: peerId,
                    decoded: n,
                    dirStr: task.dirStr,
                    inverse: task.inverse,
                    weight: n.weight,
                    needsForwardAsserted: false,
                  }
                : {
                    from: peerId,
                    to: task.nodeId,
                    // csr-v2 always clears asserted=false on inverse ("in") hops; for
                    // reverse-expanded "out" hops, resolve the true forward asserted bit
                    // once winning paths are selected.
                    decoded: task.inverse
                      ? { ...n, asserted: false, inverse: false }
                      : { ...n, asserted: false, inverse: true },
                    dirStr: task.inverse ? "out" : "in",
                    inverse: !task.inverse,
                    weight: n.weight,
                    needsForwardAsserted: task.inverse,
                  };
              const isMeet = oppDist.has(peerId);
              pendingEdges.push({ peerId, from: step.from, to: step.to, step, isMeet });
              if (
                fsgxPolicy?.blockConduitTransit &&
                !isMeet &&
                peerId !== start.nodeId &&
                peerId !== target.nodeId &&
                !hubCache.has(peerId)
              ) {
                needHubIds.add(peerId);
              }
            }
          }

          if (needHubIds.size > 0) {
            const check = await checkHubsCached(hubCache, Array.from(needHubIds));
            if (!check.ok) {
              truncated = true;
              unread = true;
              truncationReason = truncationReason ?? "subrequest_budget";
              break;
            }
          }

          const nextFrontierSet = new Set();
          const waveMeetSet = new Set();
          for (const pe of pendingEdges) {
            if (
              fsgxPolicy?.blockConduitTransit &&
              !pe.isMeet &&
              pe.peerId !== start.nodeId &&
              pe.peerId !== target.nodeId &&
              (hubCache.get(pe.peerId) ?? 0) !== 0
            ) {
              continue;
            }
            if (expandFwd) {
              recordBestEdge(fwdParents, pe.to, pe.from, pe.step);
            } else {
              recordBestEdge(revChildren, pe.from, pe.to, pe.step);
            }
            if (ownDist.get(pe.peerId) === undefined) {
              ownDist.set(pe.peerId, nextDepth);
              nextFrontierSet.add(pe.peerId);
            }
            if (pe.isMeet) {
              waveMeetSet.add(pe.peerId);
            }
          }

          if (expandFwd) {
            fwdDepth = nextDepth;
            fwdFrontier = Array.from(nextFrontierSet).sort((a, b2) => a - b2);
          } else {
            revDepth = nextDepth;
            revFrontier = Array.from(nextFrontierSet).sort((a, b2) => a - b2);
          }
          if (waveMeetSet.size > 0) {
            meetNodes = Array.from(waveMeetSet).sort((a, b2) => a - b2);
            break;
          }
        }

        let foundPaths = [];
        let keyHydrate = baseKeyHydrate;
        let more = false;
        if (meetNodes.length > 0) {
          const recon = reconstructBiBfsCandidates(
            start.nodeId,
            target.nodeId,
            meetNodes,
            fwdDist,
            revDist,
            fwdParents,
            revChildren,
            limit,
            !fsgxPolicy?.useFsgxWeights,
          );
          if (recon.reconTruncated) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "path_cap";
          }
          const hydRes = await hydrateWinningCandidates(recon.candidates, baseKeyHydrate);
          foundPaths = hydRes.foundPaths;
          keyHydrate = hydRes.keyHydrate;
          csrTotal += hydRes.extraCsrGets;
          if (hydRes.hydUnread) {
            unread = true;
            truncated = true;
            truncationReason = truncationReason ?? "subrequest_budget";
          }
          more = hydRes.hasMoreCands || recon.reconTruncated;
        }

        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          start: body.start,
          target: body.target,
          paths: foundPaths,
          more,
          unread,
          truncated,
          ...(truncationReason ? { truncationReason } : {}),
          subrequests: ownedTransport.stats.subrequests,
          rangeGets: withFsgxRangeGets({
            csrPerHop,
            csrWavesPerHop,
            csrTotal,
            keyLookup: baseKeyLookup,
            keyHydrate,
            total: baseKeyLookup + keyHydrate + csrTotal,
            wholeGets: ownedTransport.stats.wholeGets,
            subrequests: ownedTransport.stats.subrequests,
            frontierCap: MAX_PATHS_FRONTIER,
            wavesExpanded,
            fwdExpanded,
            revExpanded,
          }),
        };
      }

      if (maxHops >= 3) {
        const hubCache = new Map();
        if (fsgxPolicy?.blockConduitTransit && !fsgxPolicy.allowConduitEndpoints) {
          const check = await checkHubsCached(hubCache, [start.nodeId]);
          if (!check.ok) {
            return makeEmptyPathsResp(start.keyLookupGets, start.keyHydrateGets, {
              unread: true,
              truncated: true,
              truncationReason: "subrequest_budget",
            });
          }
          if ((hubCache.get(start.nodeId) ?? 0) !== 0) {
            return makeEmptyPathsResp(start.keyLookupGets, start.keyHydrateGets);
          }
        }

        const bfsFilter = { ...baseFilter, limit: MAX_BIBFS_DEGREE_LIMIT };
        const nodeIndexById = new Map([[start.nodeId, start.nodeIndex]]);
        const scanInvs = direction === "both" ? [false, true] : [direction === "in"];
        let activeStates = [
          { ids: [start.nodeId], steps: [], weightKey: 0, totalWeight: 0, prodWeight: 1 },
        ];
        const allCandidates = [];
        let csrTotal = 0;
        let csrPerHop = 0;
        let csrWavesPerHop = 0;
        let wavesExpanded = 0;
        let fwdExpanded = 0;
        let unread = false;
        let truncated = false;
        let truncationReason = null;

        for (let hop = 1; hop <= maxHops; hop++) {
          const frontierSet = new Set();
          for (const st of activeStates) {
            frontierSet.add(st.ids[st.ids.length - 1]);
          }
          const sortedFrontier = Array.from(frontierSet).sort((a, b2) => a - b2);
          if (sortedFrontier.length === 0) break;
          if (sortedFrontier.length > MAX_PATHS_FRONTIER) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "frontier_cap";
            break;
          }
          if (ownedTransport.remainingSubrequests() < MAX_BIBFS_SUBREQUEST_RESERVE) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "subrequest_budget";
            break;
          }

          const waveTasks = [];
          for (const nodeId of sortedFrontier) {
            const knownIdx = nodeIndexById.get(nodeId);
            for (const inv of scanInvs) {
              if (b.hasCompleteEdgeSchema && knownIdx !== undefined) {
                const valid = schemaEdgesFrom(b.edgeTypes, knownIdx, inv, allow.predicateAllowSet);
                if (valid.length === 0) continue;
              }
              waveTasks.push({ nodeId, inverse: inv, dirStr: inv ? "in" : "out" });
            }
          }
          if (waveTasks.length === 0) break;
          waveTasks.sort((a, b2) =>
            a.inverse === b2.inverse ? a.nodeId - b2.nodeId : a.inverse ? 1 : -1,
          );

          let batch;
          try {
            batch = await fetchCsrNeighborsBatch(
              b,
              waveTasks,
              ownedTransport,
              bfsFilter,
              wasm,
              fsgxPolicy,
            );
          } catch (err) {
            if (!isBudgetExhaustedError(err)) throw err;
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "subrequest_budget";
            break;
          }

          fsgxGets += batch.fsgxGets;
          csrTotal += batch.rangeGets;
          csrPerHop = Math.max(csrPerHop, batch.rangeGets);
          csrWavesPerHop = Math.max(csrWavesPerHop, batch.waves);
          wavesExpanded += 1;
          fwdExpanded += sortedFrontier.length;
          if (batch.hasMore) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "degree_cap";
          } else if (batch.unread) {
            truncated = true;
            unread = true;
            truncationReason = truncationReason ?? "subrequest_budget";
          }

          const bestOutByNode = new Map();
          const needHubIds = new Set();
          for (let t = 0; t < waveTasks.length; t++) {
            const task = waveTasks[t];
            for (const n of batch.results[t]) {
              if (n.target === task.nodeId) continue;
              const peerIdx = b.hasCompleteEdgeSchema
                ? endpointNodeIndex(b.edgeTypeByPred, n.predicate, task.inverse)
                : null;
              if (peerIdx !== null) nodeIndexById.set(n.target, peerIdx);
              recordBestEdge(bestOutByNode, task.nodeId, n.target, {
                from: task.nodeId,
                to: n.target,
                decoded: n,
                dirStr: task.dirStr,
                inverse: task.inverse,
                weight: n.weight,
              });
              if (
                fsgxPolicy?.blockConduitTransit &&
                hop < maxHops &&
                n.target !== start.nodeId &&
                !hubCache.has(n.target)
              ) {
                needHubIds.add(n.target);
              }
            }
          }

          if (needHubIds.size > 0) {
            const check = await checkHubsCached(hubCache, Array.from(needHubIds));
            if (!check.ok) {
              truncated = true;
              unread = true;
              truncationReason = truncationReason ?? "subrequest_budget";
              break;
            }
          }

          const nextStates = [];
          for (const st of activeStates) {
            const tip = st.ids[st.ids.length - 1];
            const outs = bestOutByNode.get(tip);
            if (!outs) continue;
            for (const [peerId, step] of outs.entries()) {
              if (st.ids.includes(peerId)) continue;
              const nextIds = [...st.ids, peerId];
              const nextSteps = [...st.steps, step];
              const nextTotal = st.totalWeight + step.weight;
              const nextProd = st.prodWeight * step.weight;
              const peerIdx = nodeIndexById.get(peerId);
              if (
                targetNodeIndex === null ||
                !b.hasCompleteEdgeSchema ||
                peerIdx === targetNodeIndex
              ) {
                if (allCandidates.length >= MAX_RECONSTRUCT_PATHS) {
                  truncated = true;
                  unread = true;
                  truncationReason = truncationReason ?? "path_cap";
                  break;
                }
                allCandidates.push({
                  ids: nextIds,
                  steps: nextSteps,
                  hopCount: hop,
                  weightKey:
                    st.weightKey + stepWeightKey(step, !fsgxPolicy?.useFsgxWeights),
                  totalWeight: nextTotal,
                  prodWeight: nextProd,
                  pathStr: formatPathStr(nextIds),
                });
              }
              if (hop < maxHops) {
                const isExt =
                  peerIdx !== null &&
                  peerIdx !== undefined &&
                  Boolean(b.nodeTableByIndex.get(peerIdx)?.external);
                const isConduit =
                  Boolean(fsgxPolicy?.blockConduitTransit) && (hubCache.get(peerId) ?? 0) !== 0;
                if (!isExt && !isConduit) {
                  if (nextStates.length < MAX_RECONSTRUCT_PATHS) {
                    nextStates.push({
                      ids: nextIds,
                      steps: nextSteps,
                      weightKey:
                        st.weightKey + stepWeightKey(step, !fsgxPolicy?.useFsgxWeights),
                      totalWeight: nextTotal,
                      prodWeight: nextProd,
                    });
                  } else {
                    truncated = true;
                    unread = true;
                    truncationReason = truncationReason ?? "path_cap";
                  }
                }
              }
            }
            if (truncationReason === "path_cap" && allCandidates.length >= MAX_RECONSTRUCT_PATHS) {
              break;
            }
          }
          activeStates = nextStates;
          if (truncationReason === "path_cap" && allCandidates.length >= MAX_RECONSTRUCT_PATHS) {
            break;
          }
        }

        allCandidates.sort(compareShortestPaths);
        const hydRes = await hydrateWinningCandidates(allCandidates, start.keyHydrateGets);
        csrTotal += hydRes.extraCsrGets;
        if (hydRes.hydUnread) {
          unread = true;
          truncated = true;
          truncationReason = truncationReason ?? "subrequest_budget";
        }
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          start: body.start,
          paths: hydRes.foundPaths,
          more: hydRes.hasMoreCands || truncated,
          unread,
          truncated,
          ...(truncationReason ? { truncationReason } : {}),
          subrequests: ownedTransport.stats.subrequests,
          rangeGets: withFsgxRangeGets({
            csrPerHop,
            csrWavesPerHop,
            csrTotal,
            keyLookup: start.keyLookupGets,
            keyHydrate: hydRes.keyHydrate,
            total: start.keyLookupGets + hydRes.keyHydrate + csrTotal,
            wholeGets: ownedTransport.stats.wholeGets,
            subrequests: ownedTransport.stats.subrequests,
            frontierCap: MAX_PATHS_FRONTIER,
            wavesExpanded,
            fwdExpanded,
            revExpanded: 0,
          }),
        };
      }

      if (b.hasCompleteEdgeSchema) {
        const plan = planPathsSchema(
          b,
          start.nodeIndex,
          targetNodeIndex,
          direction,
          maxHops,
          allow.predicateAllowSet,
        );
        if (plan.hop1TasksByPlan.length === 0) {
          return emptyPathsResp();
        }
        const hop1Tasks = plan.hop1TasksByPlan.map((p) => ({
          nodeId: start.nodeId,
          inverse: p.inverse,
          dirStr: p.dirStr,
          predicateAllowSet: p.predicateAllowSet,
          predicateAllowList: p.predicateAllowList,
        }));
        const hop1Batch = await fetchCsrNeighborsBatch(
          b,
          hop1Tasks,
          ownedTransport,
          baseFilter,
          wasm,
          fsgxPolicy,
        );
        fsgxGets += hop1Batch.fsgxGets;
        const hop1Links = [];
        for (let t = 0; t < hop1Tasks.length; t++) {
          for (const n of hop1Batch.results[t]) {
            hop1Links.push({
              decoded: n,
              dirStr: hop1Tasks[t].dirStr,
              inverse: hop1Tasks[t].inverse,
              midNodeIndex: endpointNodeIndex(b.edgeTypeByPred, n.predicate, hop1Tasks[t].inverse),
            });
          }
        }

        let csrTotal = hop1Batch.rangeGets;
        let hop2RangeGets = 0;
        let hop2Waves = 0;
        let keyHydrate = start.keyHydrateGets;
        let unread = Boolean(hop1Batch.unread || hop1Batch.hasMore);

        // Defer ALL intermediate and target node hydration until AFTER Hop 2 finishes.
        const candidates = [];
        for (const h1 of hop1Links) {
          if (targetNodeIndex === null || h1.midNodeIndex === targetNodeIndex) {
            candidates.push({
              hop1: h1,
              hop2: null,
              score: Math.round(h1.decoded.weight * 1e6) / 1e6,
              hopCount: 1,
            });
          }
        }

        if (maxHops >= 2) {
          const midNodeIndexById = new Map();
          for (const h1 of hop1Links) {
            const mid = h1.decoded.target;
            if (mid === start.nodeId || midNodeIndexById.has(mid)) continue;
            if (h1.midNodeIndex !== null && plan.hop2ByMidDir.has(h1.midNodeIndex)) {
              midNodeIndexById.set(mid, h1.midNodeIndex);
            }
          }
          if (fsgxPolicy?.blockConduitTransit && midNodeIndexById.size > 0) {
            const hubRes = await fetchNodeHubClasses(
              b,
              Array.from(midNodeIndexById.keys()),
              ownedTransport,
            );
            fsgxGets += hubRes.fsgxGets;
            for (const mid of Array.from(midNodeIndexById.keys())) {
              if ((hubRes.hubMap.get(mid) ?? 0) !== 0) {
                midNodeIndexById.delete(mid);
              }
            }
          }
          const hop2Tasks = [];
          for (const [mid, midIdx] of midNodeIndexById.entries()) {
            const dirPlans = plan.hop2ByMidDir.get(midIdx) || [];
            for (const dp of dirPlans) {
              hop2Tasks.push({
                nodeId: mid,
                inverse: dp.inverse,
                dirStr: dp.dirStr,
                predicateAllowSet: dp.predicateAllowSet,
                predicateAllowList: dp.predicateAllowList,
              });
            }
          }
          // Sort by (inverse, nodeId) so contiguous same-table intermediate IDs coalesce.
          hop2Tasks.sort((a, b2) =>
            a.inverse === b2.inverse ? a.nodeId - b2.nodeId : a.inverse ? 1 : -1,
          );
          const hop2Batch = await fetchCsrNeighborsBatch(
            b,
            hop2Tasks,
            ownedTransport,
            baseFilter,
            wasm,
            fsgxPolicy,
          );
          fsgxGets += hop2Batch.fsgxGets;
          hop2RangeGets = hop2Batch.rangeGets;
          csrTotal += hop2RangeGets;
          hop2Waves = hop2Batch.waves;
          if (hop2Batch.unread || hop2Batch.hasMore) unread = true;

          const hop2ByMid = new Map();
          for (let t = 0; t < hop2Tasks.length; t++) {
            const mid = hop2Tasks[t].nodeId;
            const dirStr = hop2Tasks[t].dirStr;
            const inv = hop2Tasks[t].inverse;
            for (const n of hop2Batch.results[t]) {
              if (n.target === start.nodeId || n.target === mid) continue;
              const endNodeIdx = endpointNodeIndex(b.edgeTypeByPred, n.predicate, inv);
              if (targetNodeIndex !== null && endNodeIdx !== targetNodeIndex) continue;
              if (!hop2ByMid.has(mid)) hop2ByMid.set(mid, []);
              hop2ByMid.get(mid).push({ decoded: n, dirStr });
            }
          }

          for (const h1 of hop1Links) {
            const outs = hop2ByMid.get(h1.decoded.target);
            if (!outs) continue;
            for (const h2 of outs) {
              candidates.push({
                hop1: h1,
                hop2: h2,
                score: Math.round(h1.decoded.weight * h2.decoded.weight * 1e6) / 1e6,
                hopCount: 2,
              });
            }
          }
        }

        candidates.sort((a, b2) => b2.score - a.score || a.hopCount - b2.hopCount);

        // Hydrate ONLY winning candidate node IDs in a single coalesced FSTX batch.
        const nodeRecCache = new Map();
        const foundPaths = [];
        let cursor = 0;
        while (cursor < candidates.length && foundPaths.length < limit) {
          const take = limit - foundPaths.length;
          const batchCands = candidates.slice(cursor, cursor + take);
          cursor += batchCands.length;

          const needHydrateIds = [];
          const needSet = new Set();
          for (const cand of batchCands) {
            const mid = cand.hop1.decoded.target;
            if (!nodeRecCache.has(mid) && !needSet.has(mid)) {
              needSet.add(mid);
              needHydrateIds.push(mid);
            }
            if (cand.hop2) {
              const end = cand.hop2.decoded.target;
              if (!nodeRecCache.has(end) && !needSet.has(end)) {
                needSet.add(end);
                needHydrateIds.push(end);
              }
            }
          }
          let hydDegraded = false;
          if (needHydrateIds.length > 0) {
            const hyd = await hydrateFstxDocs(b, needHydrateIds, ownedTransport, {
              maxFrameInflateBytes,
            });
            keyHydrate += hyd.payloadGets;
            if (hyd.degraded) {
              unread = true;
              hydDegraded = true;
            }
            for (let i = 0; i < needHydrateIds.length; i++) {
              if (hyd.texts[i] !== null) {
                nodeRecCache.set(needHydrateIds[i], JSON.parse(hyd.texts[i]));
              }
            }
          }

          for (const cand of batchCands) {
            const rec1 = nodeRecCache.get(cand.hop1.decoded.target);
            if (!rec1) continue;
            if (!cand.hop2) {
              if (targetDataset !== null && rec1.dataset !== targetDataset) continue;
              foundPaths.push({
                hops: [formatHop(cand.hop1.decoded, b.edgeIdByPred, cand.hop1.dirStr, rec1)],
                score: cand.score,
              });
            } else {
              if (rec1.external) continue;
              const rec2 = nodeRecCache.get(cand.hop2.decoded.target);
              if (!rec2 || (targetDataset !== null && rec2.dataset !== targetDataset)) continue;
              foundPaths.push({
                hops: [
                  formatHop(cand.hop1.decoded, b.edgeIdByPred, cand.hop1.dirStr, rec1),
                  formatHop(cand.hop2.decoded, b.edgeIdByPred, cand.hop2.dirStr, rec2),
                ],
                score: cand.score,
              });
            }
          }
          if (hydDegraded) break;
        }

        const more = cursor < candidates.length;
        return {
          schema_version: DDK_SCHEMA_VERSION,
          catalog: catalog ?? graphManifest.catalog ?? "",
          start: body.start,
          paths: foundPaths,
          more,
          unread,
          rangeGets: withFsgxRangeGets({
            csrPerHop: Math.max(hop1Batch.rangeGets, hop2RangeGets),
            csrWavesPerHop: Math.max(hop1Batch.waves, hop2Waves),
            csrTotal,
            keyLookup: start.keyLookupGets,
            keyHydrate,
            total: start.keyLookupGets + keyHydrate + csrTotal,
          }),
        };
      }

      // Defensive fallback when legacy manifest omits sourceNode/targetNode on edgeTypes.
      const hop1Tasks =
        direction === "both"
          ? [
              { nodeId: start.nodeId, inverse: false, dirStr: "out" },
              { nodeId: start.nodeId, inverse: true, dirStr: "in" },
            ]
          : [{ nodeId: start.nodeId, inverse: direction === "in", dirStr: direction }];

      const hop1Batch = await fetchCsrNeighborsBatch(
        b,
        hop1Tasks,
        ownedTransport,
        baseFilter,
        wasm,
        fsgxPolicy,
      );
      fsgxGets += hop1Batch.fsgxGets;
      const hop1Links = [];
      for (let t = 0; t < hop1Tasks.length; t++) {
        for (const n of hop1Batch.results[t]) {
          hop1Links.push({ decoded: n, dirStr: hop1Tasks[t].dirStr });
        }
      }

      let csrTotal = hop1Batch.rangeGets;
      let hop2RangeGets = 0;
      let keyHydrate = start.keyHydrateGets;
      let unread = Boolean(hop1Batch.unread || hop1Batch.hasMore);
      const foundPaths = [];
      const nodeRecCache = new Map();

      const midIds = [];
      const seenMid = new Set();
      for (const h1 of hop1Links) {
        if (!seenMid.has(h1.decoded.target)) {
          seenMid.add(h1.decoded.target);
          midIds.push(h1.decoded.target);
        }
      }
      const hydMid = await hydrateFstxDocs(b, midIds, ownedTransport, { maxFrameInflateBytes });
      keyHydrate += hydMid.payloadGets;
      if (hydMid.degraded) unread = true;
      for (let i = 0; i < midIds.length; i++) {
        if (hydMid.texts[i] !== null) {
          nodeRecCache.set(midIds[i], JSON.parse(hydMid.texts[i]));
        }
      }

      for (const h1 of hop1Links) {
        const rec1 = nodeRecCache.get(h1.decoded.target);
        if (rec1 && (targetDataset === null || rec1.dataset === targetDataset)) {
          const hopObj = formatHop(h1.decoded, b.edgeIdByPred, h1.dirStr, rec1);
          foundPaths.push({
            hops: [hopObj],
            score: Math.round(h1.decoded.weight * 1e6) / 1e6,
          });
        }
      }

      let hop2Waves = 0;
      if (maxHops >= 2) {
        let expandMids = midIds.filter((mid) => {
          if (mid === start.nodeId) return false;
          const rec = nodeRecCache.get(mid);
          return rec && !rec.external;
        });
        if (fsgxPolicy?.blockConduitTransit && expandMids.length > 0) {
          const hubRes = await fetchNodeHubClasses(b, expandMids, ownedTransport);
          fsgxGets += hubRes.fsgxGets;
          expandMids = expandMids.filter((mid) => (hubRes.hubMap.get(mid) ?? 0) === 0);
        }
        const hop2Tasks = [];
        for (const mid of expandMids) {
          if (direction === "both") {
            hop2Tasks.push({ nodeId: mid, inverse: false, dirStr: "out" });
            hop2Tasks.push({ nodeId: mid, inverse: true, dirStr: "in" });
          } else {
            hop2Tasks.push({ nodeId: mid, inverse: direction === "in", dirStr: direction });
          }
        }
        hop2Tasks.sort((a, b2) =>
          a.inverse === b2.inverse ? a.nodeId - b2.nodeId : a.inverse ? 1 : -1,
        );
        const hop2Batch = await fetchCsrNeighborsBatch(
          b,
          hop2Tasks,
          ownedTransport,
          baseFilter,
          wasm,
          fsgxPolicy,
        );
        fsgxGets += hop2Batch.fsgxGets;
        hop2RangeGets = hop2Batch.rangeGets;
        csrTotal += hop2RangeGets;
        hop2Waves = hop2Batch.waves;
        if (hop2Batch.unread || hop2Batch.hasMore) unread = true;

        const hop2ByMid = new Map();
        const needHydrateIds = [];
        const needSet = new Set();
        for (let t = 0; t < hop2Tasks.length; t++) {
          const mid = hop2Tasks[t].nodeId;
          const dirStr = hop2Tasks[t].dirStr;
          for (const n of hop2Batch.results[t]) {
            if (n.target === start.nodeId || n.target === mid) continue;
            if (!hop2ByMid.has(mid)) hop2ByMid.set(mid, []);
            hop2ByMid.get(mid).push({ decoded: n, dirStr });
            if (!nodeRecCache.has(n.target) && !needSet.has(n.target)) {
              needSet.add(n.target);
              needHydrateIds.push(n.target);
            }
          }
        }
        if (needHydrateIds.length > 0) {
          const hyd2 = await hydrateFstxDocs(b, needHydrateIds, ownedTransport, {
            maxFrameInflateBytes,
          });
          keyHydrate += hyd2.payloadGets;
          if (hyd2.degraded) unread = true;
          for (let i = 0; i < needHydrateIds.length; i++) {
            if (hyd2.texts[i] !== null) {
              nodeRecCache.set(needHydrateIds[i], JSON.parse(hyd2.texts[i]));
            }
          }
        }

        for (const h1 of hop1Links) {
          const rec1 = nodeRecCache.get(h1.decoded.target);
          if (!rec1) continue;
          const outs = hop2ByMid.get(h1.decoded.target) || [];
          for (const h2 of outs) {
            const rec2 = nodeRecCache.get(h2.decoded.target);
            if (!rec2 || (targetDataset !== null && rec2.dataset !== targetDataset)) continue;
            const hop1Obj = formatHop(h1.decoded, b.edgeIdByPred, h1.dirStr, rec1);
            const hop2Obj = formatHop(h2.decoded, b.edgeIdByPred, h2.dirStr, rec2);
            foundPaths.push({
              hops: [hop1Obj, hop2Obj],
              score: Math.round(h1.decoded.weight * h2.decoded.weight * 1e6) / 1e6,
            });
          }
        }
      }

      foundPaths.sort((a, b2) => b2.score - a.score || a.hops.length - b2.hops.length);
      const more = foundPaths.length > limit;
      const sliced = more ? foundPaths.slice(0, limit) : foundPaths;

      return {
        schema_version: DDK_SCHEMA_VERSION,
        catalog: catalog ?? graphManifest.catalog ?? "",
        start: body.start,
        paths: sliced,
        more,
        unread,
        rangeGets: withFsgxRangeGets({
          csrPerHop: Math.max(hop1Batch.rangeGets, hop2RangeGets),
          csrWavesPerHop: Math.max(hop1Batch.waves, hop2Waves),
          csrTotal,
          keyLookup: start.keyLookupGets,
          keyHydrate,
          total: start.keyLookupGets + keyHydrate + csrTotal,
        }),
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
          "Graph routes require POST.",
        );
      }
      const m = /^\/([^/]+)\/graph\/(neighbors|paths|macro)\/?$/.exec(url.pathname);
      if (!m) {
        throw new DdkWireError(404, "search_not_indexed", "missing", "Graph route not found.");
      }
      const catalog = decodeURIComponent(m[1]);
      const action = m[2];
      if (action === "macro") {
        const macroScope =
          typeof env?.MACRO_ATLAS_AUDIENCE_SCOPE === "string"
            ? env.MACRO_ATLAS_AUDIENCE_SCOPE.trim()
            : "";
        if (macroScope !== "" && macroScope !== "public") {
          throw new DdkWireError(
            403,
            "disclosure_refused",
            "unsupported",
            `Refusing MACRO_ATLAS_AUDIENCE_SCOPE='${macroScope}' in public context.`,
          );
        }
      }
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
        (typeof env?.GRAPH_MANIFEST_KEY === "string" && env.GRAPH_MANIFEST_KEY) ||
        `${catalog}/graph_manifest.json`;
      const rawMan = await transport.getWholeBytes(manifestKey);
      const graphManifest = parseStrictJsonBytes(rawMan, "graph_manifest.json");
      const callArgs = {
        catalog,
        graphManifest,
        manifestPrefix: joinPrefixFromManifestKey(manifestKey),
        body,
        bucket,
        transport,
        ctx,
      };
      const payload =
        action === "neighbors"
          ? await neighbors(callArgs)
          : action === "paths"
            ? await paths(callArgs)
            : await macro(callArgs);
      return jsonResponse(payload);
    } catch (err) {
      return ddkErrorResponse(err);
    }
  }

  return {
    neighbors,
    paths,
    macro,
    fetch,
    cacheStats: () => metaLru.stats(),
    clearCache: () => metaLru.clear(),
  };
}
