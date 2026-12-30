/**
 * Shared pure validation helpers and input types for v2 search, facets, and passages requests.
 *
 * Dependency tier: browser- and Worker-safe pure TypeScript (zero Node or server imports).
 */

export const SEARCH_QUERY_BYTES_CAP = 32_768;
export const MAX_SEARCH_FIELD_SOURCES = 128;
export const MAX_SEARCH_FIELD_TEXT_COLS = 64;

export const PASSAGE_LIMITS = Object.freeze({
  maxQuery: 4096,
  maxTopK: 100,
  minNprobe: 8,
  maxNprobe: 16,
  maxTokenIds: 4096,
});

export const PASSAGE_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'dataset',
  'limit',
  'query',
  'queryVector',
  'queryVectorSpace',
  'topK',
  'nprobe',
  'bm25Passages',
  'tokenIds',
  'audienceScope',
  'audience_scope',
]);

export type QueryVectorSpaceObject = {
  encoderModel?: string;
  vectorSpaceId?: string;
  dim?: number;
  metric?: string;
};

export type QueryVectorSpaceRef = string | QueryVectorSpaceObject;

export type SearchFieldScopeFlatInput = {
  text?: string[];
  include_title?: boolean;
  include_identifiers?: boolean;
  include_cited_reference?: boolean;
};

export type SearchFieldScopeInput = SearchFieldScopeFlatInput & {
  by_source?: Record<string, SearchFieldScopeFlatInput> | null;
};

const FLAT_SEARCH_FIELD_KEYS = new Set([
  'text',
  'include_title',
  'include_identifiers',
  'include_cited_reference',
]);
const ALL_SEARCH_FIELD_KEYS = new Set([...FLAT_SEARCH_FIELD_KEYS, 'by_source']);
const QUERY_VECTOR_SPACE_KEYS = new Set(['encoderModel', 'vectorSpaceId', 'dim', 'metric']);
const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UTF8_ENCODER = new TextEncoder();

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/** Returns true when a request body declares any audience other than `'public'`. */
export const isNonPublicAudience = (value: Record<string, unknown>): boolean =>
  (value.audienceScope !== undefined && value.audienceScope !== 'public') ||
  (value.audience_scope !== undefined && value.audience_scope !== 'public');

function isValidFlatSearchFields(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((key) => !FLAT_SEARCH_FIELD_KEYS.has(key))) return false;
  if (hasOwn(value, 'text') && value.text !== undefined) {
    if (!Array.isArray(value.text) || value.text.length > MAX_SEARCH_FIELD_TEXT_COLS) return false;
    const seen = new Set<string>();
    for (const col of value.text) {
      if (typeof col !== 'string' || !col.trim() || seen.has(col)) return false;
      seen.add(col);
    }
  }
  for (const flag of ['include_title', 'include_identifiers', 'include_cited_reference'] as const) {
    if (hasOwn(value, flag) && value[flag] !== undefined && typeof value[flag] !== 'boolean') {
      return false;
    }
  }
  return true;
}

/** Validates a non-null `search_fields` scoping object matching the edge engine contract. */
export function isValidSearchFields(value: unknown): value is SearchFieldScopeInput {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !ALL_SEARCH_FIELD_KEYS.has(key))) return false;
  const { by_source: rawBySource, ...flat } = value;
  if (!isValidFlatSearchFields(flat)) return false;
  if (rawBySource === undefined || rawBySource === null) return true;
  if (!isPlainRecord(rawBySource)) return false;
  const entries = Object.entries(rawBySource);
  if (entries.length < 1 || entries.length > MAX_SEARCH_FIELD_SOURCES) return false;
  for (const [sourceId, scope] of entries) {
    if (!SOURCE_ID_RE.test(sourceId) || FORBIDDEN_KEYS.has(sourceId)) return false;
    if (!isValidFlatSearchFields(scope)) return false;
  }
  return true;
}

export function isValidQueryVectorSpace(value: unknown): value is QueryVectorSpaceRef | null {
  if (value === null) return true;
  if (typeof value === 'string') return value.trim().length > 0;
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => !QUERY_VECTOR_SPACE_KEYS.has(key))) return false;
  for (const key of ['encoderModel', 'vectorSpaceId', 'metric'] as const) {
    if (hasOwn(value, key) && value[key] !== undefined) {
      if (typeof value[key] !== 'string' || !value[key].trim()) return false;
    }
  }
  if (hasOwn(value, 'dim') && value.dim !== undefined) {
    if (typeof value.dim !== 'number' || !Number.isSafeInteger(value.dim) || value.dim < 1) {
      return false;
    }
  }
  return true;
}

export type QueryVectorCheck =
  | { ok: true; hasQueryVector: boolean; hasQueryVectorSpace: boolean }
  | { ok: false; message: string };

/** Fail-closed validator for `queryVector` and `queryVectorSpace` pairs. */
export function validateQueryVectorPair(value: Record<string, unknown>): QueryVectorCheck {
  const hasQV = hasOwn(value, 'queryVector') && value.queryVector !== undefined;
  const hasQVS = hasOwn(value, 'queryVectorSpace') && value.queryVectorSpace !== undefined;
  if (!hasQV) {
    return hasQVS
      ? { ok: false, message: 'queryVectorSpace requires queryVector.' }
      : { ok: true, hasQueryVector: false, hasQueryVectorSpace: false };
  }
  const vec = value.queryVector;
  if (!Array.isArray(vec) || vec.length === 0) {
    return { ok: false, message: 'queryVector must be a non-empty array of finite numbers.' };
  }
  let sumSq = 0;
  let sumSqF32 = 0;
  for (const item of vec) {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return { ok: false, message: 'queryVector entries must be finite float32 numbers.' };
    }
    const f = Math.fround(item);
    if (!Number.isFinite(f)) {
      return { ok: false, message: 'queryVector entries must be finite float32 numbers.' };
    }
    sumSq += item * item;
    sumSqF32 = Math.fround(sumSqF32 + Math.fround(f * f));
  }
  if (!Number.isFinite(sumSq) || sumSq === 0 || !Number.isFinite(sumSqF32) || sumSqF32 === 0) {
    return { ok: false, message: 'queryVector must have a finite non-zero float32 L2 norm.' };
  }
  if (hasQVS && !isValidQueryVectorSpace(value.queryVectorSpace)) {
    return {
      ok: false,
      message: 'queryVectorSpace must be null, a non-empty string, or a valid space descriptor.',
    };
  }
  return { ok: true, hasQueryVector: true, hasQueryVectorSpace: hasQVS };
}

/** Validates a `/passages/search` payload (without `catalogId`). */
export function isValidPassagesBody(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((key) => !PASSAGE_REQUEST_FIELDS.has(key))) return false;
  if (value.dataset !== undefined && (typeof value.dataset !== 'string' || !value.dataset))
    return false;
  if (
    typeof value.query !== 'string' ||
    !value.query.trim() ||
    value.query.length > PASSAGE_LIMITS.maxQuery ||
    CONTROL_CHAR_RE.test(value.query)
  )
    return false;
  if (value.limit !== undefined && value.topK !== undefined) return false;
  const topK = value.topK ?? value.limit;
  if (
    topK !== undefined &&
    (typeof topK !== 'number' ||
      !Number.isSafeInteger(topK) ||
      topK < 1 ||
      topK > PASSAGE_LIMITS.maxTopK)
  )
    return false;
  if (
    value.nprobe !== undefined &&
    (typeof value.nprobe !== 'number' ||
      !Number.isSafeInteger(value.nprobe) ||
      value.nprobe < PASSAGE_LIMITS.minNprobe ||
      value.nprobe > PASSAGE_LIMITS.maxNprobe)
  )
    return false;
  if (value.bm25Passages !== undefined && value.bm25Passages !== null) {
    if (!Array.isArray(value.bm25Passages) || value.bm25Passages.length > PASSAGE_LIMITS.maxTopK)
      return false;
    for (const item of value.bm25Passages) {
      if (
        !isPlainRecord(item) ||
        typeof item.passageId !== 'number' ||
        !Number.isSafeInteger(item.passageId) ||
        item.passageId < 0 ||
        item.passageId > 0xffffffff ||
        typeof item.score !== 'number' ||
        !Number.isFinite(item.score)
      )
        return false;
    }
  }
  if (value.tokenIds !== undefined && value.tokenIds !== null) {
    if (!Array.isArray(value.tokenIds) || value.tokenIds.length > PASSAGE_LIMITS.maxTokenIds)
      return false;
    for (const id of value.tokenIds) {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || id > 0xffffffff)
        return false;
    }
  }
  return validateQueryVectorPair(value).ok;
}

/** Checks that a JSON-serializable payload fits within `maxBytes` UTF-8 bytes (default 32 KiB). */
export function isWithinJsonByteCap(payload: unknown, maxBytes = SEARCH_QUERY_BYTES_CAP): boolean {
  try {
    const encoded = JSON.stringify(payload);
    if (encoded === undefined) return false;
    return UTF8_ENCODER.encode(encoded).byteLength <= maxBytes;
  } catch {
    return false;
  }
}

const exactNumberToJs = (value: unknown): unknown => {
  if (
    isPlainRecord(value) &&
    typeof value.$number === 'string' &&
    Object.keys(value).length === 1
  ) {
    const num = Number(value.$number);
    return Number.isFinite(num) ? num : value;
  }
  return value;
};

/**
 * Unwraps exact-number transport objects (`{ $number: "..." }`) produced by `http.ts::body()`
 * for float-valued fields (`queryVector` and `bm25Passages[].score`) back to plain JS numbers.
 * Leaves non-exact values untouched so downstream validators still fail closed with 400.
 */
export function normalizeFloatFields(record: Record<string, unknown>): Record<string, unknown> {
  const hasQV = hasOwn(record, 'queryVector') && Array.isArray(record.queryVector);
  const hasBm25 = hasOwn(record, 'bm25Passages') && Array.isArray(record.bm25Passages);
  if (!hasQV && !hasBm25) return record;
  const out: Record<string, unknown> = { ...record };
  if (hasQV) {
    out.queryVector = (record.queryVector as unknown[]).map(exactNumberToJs);
  }
  if (hasBm25) {
    out.bm25Passages = (record.bm25Passages as unknown[]).map((item) =>
      isPlainRecord(item) && hasOwn(item, 'score')
        ? { ...item, score: exactNumberToJs(item.score) }
        : item,
    );
  }
  return out;
}
