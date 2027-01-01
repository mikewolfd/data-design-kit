/**
 * Shared pure validation helpers and input types for v2 search, facets, and passages requests.
 *
 * Dependency tier: browser- and Worker-safe pure TypeScript (zero Node or server imports).
 */

export const SEARCH_QUERY_BYTES_CAP = 32_768;
export const MAX_SEARCH_FIELD_SOURCES = 128;
export const MAX_SEARCH_FIELD_TEXT_COLS = 64;

export const SEARCH_MODES = ['interpreted', 'literal', 'identifier'] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
const SEARCH_MODE_SET: ReadonlySet<string> = new Set(SEARCH_MODES);

export function isValidSearchMode(value: unknown): value is SearchMode {
  return typeof value === 'string' && SEARCH_MODE_SET.has(value);
}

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
  projectionBasis?: string;
  pcaBasisSha256?: string;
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
const QUERY_VECTOR_SPACE_KEYS = new Set([
  'encoderModel',
  'vectorSpaceId',
  'dim',
  'metric',
  'projectionBasis',
  'pcaBasisSha256',
]);
const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const UTF8_ENCODER = new TextEncoder();

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const isNonPublicScalar = (value: unknown): boolean => value !== undefined && value !== 'public';

/**
 * Recursively checks parsed JSON bodies for any own `audienceScope` or `audience_scope`
 * field whose value is not `'public'`. Fails closed if nesting exceeds `maxDepth`.
 */
export function isNonPublicAudience(value: unknown, maxDepth = 8): boolean {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): boolean => {
    if (node === null || typeof node !== 'object') return false;
    if (depth > maxDepth) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item !== null && typeof item === 'object' && walk(item, depth + 1)) return true;
      }
      return false;
    }
    const rec = node as Record<string, unknown>;
    if (
      (hasOwn(rec, 'audienceScope') && isNonPublicScalar(rec.audienceScope)) ||
      (hasOwn(rec, 'audience_scope') && isNonPublicScalar(rec.audience_scope))
    ) {
      return true;
    }
    for (const key of Object.keys(rec)) {
      const child = rec[key];
      if (child !== null && typeof child === 'object' && walk(child, depth + 1)) return true;
    }
    return false;
  };
  return walk(value, 0);
}

/** Checks `x-audience-scope` header and `audienceScope`/`audience_scope` query parameters. */
export function isNonPublicRequestScope(request: Request, url?: URL): boolean {
  const headerScope = request.headers.get('x-audience-scope');
  if (headerScope !== null && headerScope !== 'public') return true;
  let parsedUrl = url;
  if (!parsedUrl) {
    try {
      parsedUrl = new URL(request.url);
    } catch {
      return false;
    }
  }
  for (const name of ['audienceScope', 'audience_scope'] as const) {
    for (const val of parsedUrl.searchParams.getAll(name)) {
      if (val !== 'public') return true;
    }
  }
  return false;
}

/** Extracts all distinct text field names referenced by `search_fields` and `search_fields.by_source`. */
export function searchFieldTextColumns(value: SearchFieldScopeInput | null | undefined): string[] {
  if (!value) return [];
  const cols = new Set<string>();
  if (Array.isArray(value.text)) {
    for (const col of value.text) cols.add(col);
  }
  if (value.by_source && isPlainRecord(value.by_source)) {
    for (const entry of Object.values(value.by_source)) {
      if (entry && Array.isArray(entry.text)) {
        for (const col of entry.text) cols.add(col);
      }
    }
  }
  return [...cols];
}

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
  for (const key of ['encoderModel', 'vectorSpaceId', 'metric', 'projectionBasis'] as const) {
    if (hasOwn(value, key) && value[key] !== undefined) {
      if (typeof value[key] !== 'string' || !value[key].trim()) return false;
    }
  }
  if (
    hasOwn(value, 'pcaBasisSha256') &&
    value.pcaBasisSha256 !== undefined &&
    (typeof value.pcaBasisSha256 !== 'string' ||
      !/^(?:sha256:)?[a-f0-9]{64}$/i.test(value.pcaBasisSha256))
  )
    return false;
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
  if (value.dataset !== undefined && (typeof value.dataset !== 'string' || !value.dataset.trim()))
    return false;
  if (
    typeof value.query !== 'string' ||
    !value.query.trim() ||
    value.query.length > PASSAGE_LIMITS.maxQuery ||
    CONTROL_CHAR_RE.test(value.query)
  )
    return false;
  if (value.limit !== undefined && value.topK !== undefined) return false;
  const topK = hasOwn(value, 'topK') && value.topK !== undefined ? value.topK : value.limit;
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

export const exactNumberToJs = (value: unknown): unknown => {
  if (
    isPlainRecord(value) &&
    hasOwn(value, '$number') &&
    typeof value.$number === 'string' &&
    value.$number.length <= 1024 &&
    JSON_NUMBER_RE.test(value.$number) &&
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

export function validSearchOptions(value: {
  collapseGroups?: unknown;
  groupCollapseStage?: unknown;
  useSuperIndex?: unknown;
  mode?: unknown;
}): boolean {
  return (
    (value.mode === undefined || value.mode === 'sparse' || value.mode === 'hybrid') &&
    (value.collapseGroups === undefined || typeof value.collapseGroups === 'boolean') &&
    (value.useSuperIndex === undefined || typeof value.useSuperIndex === 'boolean') &&
    (value.groupCollapseStage === undefined ||
      value.groupCollapseStage === 'edition_collapse' ||
      value.groupCollapseStage === 'window_rollup')
  );
}
