/**
 * Shared pure validation helpers and input types for v2 search, facets, and passages requests.
 *
 * Dependency tier: browser- and Worker-safe pure TypeScript (zero Node or server imports).
 */

export const SEARCH_QUERY_BYTES_CAP = 32_768;
export const MAX_SEARCH_FIELD_SOURCES = 128;
export const MAX_SEARCH_FIELD_TEXT_COLS = 64;
export const WORKER_SUGGEST_MAX_QUERY_CHARS = 128;
export const WORKER_SUGGEST_MAX_LIMIT = 32;
export const WORKER_REGEX_MAX_CHARS = 128;
export const FACET_MIN_CELL_COUNT_MIN = 1;
export const FACET_MIN_CELL_COUNT_MAX = 10_000;
export const MAX_DATE_INTERVAL_FIELDS = 4;
export const MAX_NUMERIC_HISTOGRAM_FIELDS = 4;
export const MAX_NUMERIC_HISTOGRAM_BINS = 64;
export const COMPACT_GRAPH_RESPONSE_BYTES = 64 * 1024;

export const TYPO_MODES = ['suggest', 'off', 'rewrite'] as const;
export type TypoMode = (typeof TYPO_MODES)[number];
const TYPO_MODE_SET: ReadonlySet<string> = new Set(TYPO_MODES);

export function isValidTypoMode(value: unknown): value is TypoMode {
  return typeof value === 'string' && TYPO_MODE_SET.has(value);
}

export const DATE_INTERVALS = ['year', 'quarter', 'month', 'week', 'day'] as const;
export type DateInterval = (typeof DATE_INTERVALS)[number];
const DATE_INTERVAL_SET: ReadonlySet<string> = new Set(DATE_INTERVALS);

export const COVERAGE_NOTICE_CODES = [
  'blocked_courts',
  'oira_exempt',
  'sampled_hcris',
  'subreg_cms_oig_gap',
  'k11_suppressed',
  'campaign_finance_notice',
] as const;
export type CoverageNoticeCode = (typeof COVERAGE_NOTICE_CODES)[number];
const COVERAGE_NOTICE_CODE_SET: ReadonlySet<string> = new Set(COVERAGE_NOTICE_CODES);

export type SuggestRequestInput = {
  catalogId?: string;
  catalogIds?: string[] | 'all';
  dataset?: string;
  q: string;
  limit?: number;
  collections?: string[] | 'all';
  audienceScope?: 'public';
  audience_scope?: 'public';
};

export type SuggestTerm = {
  term: string;
  df: number;
  termId?: number;
};

export type DidYouMeanReplacement = {
  from: string;
  to: string;
  editDistance: number;
  df: number;
};

export type DidYouMeanSuggestion = {
  suggestedQuery: string;
  replacements: DidYouMeanReplacement[];
};

export type SuggestCollectionMeta = {
  prefixAvailable: boolean;
  vocabSorted: boolean;
  suggestSource: 'sorted_vocab' | 'unsorted_vocab' | 'unavailable';
};

export type SuggestResponse = {
  schema_version: 'ddk-search-graph-v2';
  catalog: string;
  suggestions: SuggestTerm[];
  prefixAvailable: boolean;
  vocabSorted: boolean;
  suggestSource: 'sorted_vocab' | 'unsorted_vocab' | 'unavailable';
  didYouMean?: DidYouMeanSuggestion | null;
  degraded?: boolean;
  degradedReason?: string;
  collections?: Record<string, SuggestCollectionMeta>;
};

export type DateHistogramBucket = { key: string; count: number };
export type DateHistogram = {
  field: string;
  interval: DateInterval;
  missingCount: number;
  buckets: DateHistogramBucket[];
};

export type NumericHistogramBucket = { min: number; max: number; count: number };
export type NumericHistogram = {
  field: string;
  missingCount: number;
  buckets: NumericHistogramBucket[];
};

export type NumericHistogramSpec = {
  bins?: number;
  min?: number;
  max?: number;
};

export type FacetResponseV3 = {
  schema_version: string;
  catalog: string;
  dataset: string;
  totalMatching?: number;
  facets: Record<string, Array<{ value: string; count: number }>>;
  facetStats?: Record<
    string,
    { presentCount?: number; missingCount?: number; valuesComplete?: boolean }
  >;
  minCellCount?: number;
  suppressedCells?: number;
  dateHistograms?: Record<string, DateHistogram>;
  numericHistograms?: Record<string, NumericHistogram>;
  queryConditioned?: boolean;
  matchedDocIds?: number;
  matchedComplete?: boolean;
  unavailableShards?: number;
};

export type DisplayProvenance = {
  tier: 'ASSERTED' | 'DERIVED' | 'HYPOTHESIS_SIGNAL';
  badgeLabel: string;
  label: string;
  showInDefaultCitizenUi: boolean;
  publishableAsFact: boolean;
  caveat: string;
  hypothesisBleedCount: number;
  calibratedFdr?: boolean;
  scoringMode?: string;
};

export type CoverageNotice = {
  code: CoverageNoticeCode;
  label: string;
  detail: string;
  affectedDatasets?: string[];
  excludedCount?: number;
  statutoryCitation?: string;
};

export type Rule23FirewallState = {
  mode: 'official_only' | 'campaign_opt_in';
  excludedBundles?: string[];
  statutoryNotice?: string;
};

export type CoverageCandorMeta = {
  blocked_excluded_count?: number;
  rule23Firewall?: Rule23FirewallState;
  notices?: CoverageNotice[];
};

export type PassageCitation = {
  title?: string;
  sourceUrl?: string;
  pageNumber?: number;
  pageCount?: number;
  pageAnchorUrl?: string;
  charStart?: number;
  charEnd?: number;
  section?: string;
  snippet?: string;
  sourceSha256?: string;
};

export type PassageDocHit = {
  docId: number;
  score: number;
  dataset?: string;
  passageId?: number;
  pageNumber?: number;
  pageCount?: number;
  pageAnchorUrl?: string;
  citations: PassageCitation | null;
  provenance?: DisplayProvenance;
};

export type PassagesSearchResponse = {
  catalog: string;
  dataset?: string;
  docs: PassageDocHit[];
  passages: Array<{
    docId: number;
    score: number;
    record: {
      parentDocId: number;
      fieldId: number;
      charStart: number;
      charEnd: number;
      pageNumber?: number;
      pageCount?: number;
    } | null;
  }>;
  coverageCandor?: CoverageCandorMeta;
  telemetry?: Record<string, unknown>;
};

export const SEARCH_MODES = ['interpreted', 'literal', 'identifier', 'regex'] as const;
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
  'mode',
  'query',
  'queryVector',
  'queryVectorSpace',
  'topK',
  'nprobe',
  'bm25Passages',
  'tokenIds',
  'filters',
  'audienceScope',
  'audience_scope',
]);

export const WORKER_SUGGEST_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'dataset',
  'q',
  'limit',
  'collections',
  'audienceScope',
  'audience_scope',
]);

export const SUGGEST_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'catalogId',
  'catalogIds',
  ...WORKER_SUGGEST_REQUEST_FIELDS,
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

const VISIBILITY_RANK_KEY = 'visibility_rank';
const isVisibleZeroRankValue = (value: unknown): boolean => Object.is(value, 0) || value === '0';

/** Returns true if any `visibility_rank` URL query parameter carries a value other than `'0'`. */
export function hasRefusedVisibilityRankQueryParam(url: URL): boolean {
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === VISIBILITY_RANK_KEY && value !== '0') return true;
  }
  return false;
}

/**
 * Recursively detects any own `visibility_rank` filter/field specifying a value other than `0` or `"0"`
 * (including empty arrays, `null`, booleans, whitespace-padded strings, or depth > `maxDepth`).
 */
export function hasRefusedVisibilityRankFilter(value: unknown, maxDepth = 8): boolean {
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
    for (const key of Object.keys(rec)) {
      const child = rec[key];
      if (key.toLowerCase() === VISIBILITY_RANK_KEY) {
        if (Array.isArray(child)) {
          if (child.length === 0 || child.some((item) => !isVisibleZeroRankValue(item))) {
            return true;
          }
        } else if (!isVisibleZeroRankValue(child)) {
          return true;
        }
        continue;
      }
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
  if (value.mode !== undefined && value.mode !== 'hybrid' && value.mode !== 'fulltext')
    return false;
  if (value.filters !== undefined && !isValidFilterMap(value.filters)) return false;
  const citedRefFilter =
    isPlainRecord(value.filters) && Array.isArray(value.filters.cited_reference)
      ? value.filters.cited_reference
      : undefined;
  const hasCitedRefFilter = Boolean(
    citedRefFilter &&
      citedRefFilter.length > 0 &&
      citedRefFilter.every((item) => typeof item === 'string' && item.trim().length > 0),
  );
  const hasFulltextBm25 = value.mode === 'fulltext' && Array.isArray(value.bm25Passages);
  if (
    typeof value.query !== 'string' ||
    (!value.query.trim() && !hasCitedRefFilter && !hasFulltextBm25) ||
    value.query.length > PASSAGE_LIMITS.maxQuery ||
    CONTROL_CHAR_RE.test(value.query)
  )
    return false;
  if (
    value.mode === 'fulltext' &&
    ((hasOwn(value, 'queryVector') && value.queryVector !== undefined) ||
      (hasOwn(value, 'queryVectorSpace') && value.queryVectorSpace !== undefined))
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

const SOFT_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const NUMERIC_HISTOGRAM_KEYS = new Set(['bins', 'min', 'max']);

function sanitizeShortText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || SOFT_CONTROL_CHAR_RE.test(value)) return undefined;
  const cleaned = value
    .replace(/[\t\n\r]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!cleaned || Array.from(cleaned).length > maxChars) return undefined;
  return cleaned;
}

function isValidFilterMap(value: unknown): value is Record<string, string[]> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 32) return false;
  for (const [key, items] of entries) {
    if (
      key.length === 0 ||
      FORBIDDEN_KEYS.has(key) ||
      CONTROL_CHAR_RE.test(key) ||
      !Array.isArray(items) ||
      items.length > 64
    ) {
      return false;
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (typeof item !== 'string' || CONTROL_CHAR_RE.test(item)) return false;
    }
  }
  return true;
}

/**
 * Validates bounded Cox-safe regular expressions (1..128 chars, zero control chars,
 * zero backreferences, zero lookarounds, and valid syntax).
 */
export function isValidSafeRegex(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > WORKER_REGEX_MAX_CHARS ||
    CONTROL_CHAR_RE.test(value)
  ) {
    return false;
  }
  let inClass = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '\\') {
      const next = value[i + 1];
      if (next === undefined) return false;
      if (!inClass && ((next >= '1' && next <= '9') || next === 'k')) return false;
      i += 1;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      continue;
    }
    if (!inClass && ch === '(' && value[i + 1] === '?') {
      const look = value[i + 2];
      const look2 = value[i + 3];
      if (look === '=' || look === '!' || (look === '<' && (look2 === '=' || look2 === '!'))) {
        return false;
      }
    }
  }
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

/** Validates a `/suggest` request body for either the Worker (`allowCatalogScope: false`) or Viewer API. */
export function isValidSuggestBody(
  value: unknown,
  options: { allowCatalogScope?: boolean } = {},
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  const allowed = options.allowCatalogScope
    ? SUGGEST_REQUEST_FIELDS
    : WORKER_SUGGEST_REQUEST_FIELDS;
  if (Object.keys(value).some((key) => !allowed.has(key))) return false;
  if (
    typeof value.q !== 'string' ||
    !value.q.trim() ||
    Array.from(value.q).length > WORKER_SUGGEST_MAX_QUERY_CHARS ||
    CONTROL_CHAR_RE.test(value.q)
  ) {
    return false;
  }
  if (
    value.limit !== undefined &&
    (typeof value.limit !== 'number' ||
      !Number.isSafeInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > WORKER_SUGGEST_MAX_LIMIT)
  ) {
    return false;
  }
  if (
    value.dataset !== undefined &&
    (typeof value.dataset !== 'string' ||
      !value.dataset.trim() ||
      CONTROL_CHAR_RE.test(value.dataset))
  ) {
    return false;
  }
  if (value.collections !== undefined) {
    if (value.collections !== 'all') {
      if (
        !Array.isArray(value.collections) ||
        value.collections.length < 1 ||
        value.collections.length > 64 ||
        !value.collections.every(
          (item) =>
            typeof item === 'string' && item.trim().length > 0 && !CONTROL_CHAR_RE.test(item),
        )
      ) {
        return false;
      }
    }
  }
  if (options.allowCatalogScope) {
    const hasId = value.catalogId !== undefined;
    const hasIds = value.catalogIds !== undefined;
    if (hasId && hasIds) return false;
    if (hasId && (typeof value.catalogId !== 'string' || !value.catalogId.trim())) return false;
    if (hasIds && value.catalogIds !== 'all') {
      if (
        !Array.isArray(value.catalogIds) ||
        value.catalogIds.length < 1 ||
        value.catalogIds.length > 64 ||
        !value.catalogIds.every((item) => typeof item === 'string' && item.trim().length > 0)
      ) {
        return false;
      }
    }
  }
  return true;
}

export function isValidMinCellCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= FACET_MIN_CELL_COUNT_MIN &&
    value <= FACET_MIN_CELL_COUNT_MAX
  );
}

export function isValidDateIntervals(value: unknown): value is Record<string, DateInterval> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > MAX_DATE_INTERVAL_FIELDS) return false;
  return entries.every(
    ([field, interval]) =>
      field.trim().length > 0 &&
      !FORBIDDEN_KEYS.has(field) &&
      !CONTROL_CHAR_RE.test(field) &&
      typeof interval === 'string' &&
      DATE_INTERVAL_SET.has(interval),
  );
}

export function isValidNumericHistograms(
  value: unknown,
): value is Record<string, NumericHistogramSpec> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > MAX_NUMERIC_HISTOGRAM_FIELDS) return false;
  for (const [field, spec] of entries) {
    if (
      field.trim().length === 0 ||
      FORBIDDEN_KEYS.has(field) ||
      CONTROL_CHAR_RE.test(field) ||
      !isPlainRecord(spec)
    ) {
      return false;
    }
    if (Object.keys(spec).some((key) => !NUMERIC_HISTOGRAM_KEYS.has(key))) return false;
    if (
      spec.bins !== undefined &&
      (typeof spec.bins !== 'number' ||
        !Number.isSafeInteger(spec.bins) ||
        spec.bins < 1 ||
        spec.bins > MAX_NUMERIC_HISTOGRAM_BINS)
    ) {
      return false;
    }
    if (spec.min !== undefined && (typeof spec.min !== 'number' || !Number.isFinite(spec.min))) {
      return false;
    }
    if (spec.max !== undefined && (typeof spec.max !== 'number' || !Number.isFinite(spec.max))) {
      return false;
    }
    if (typeof spec.min === 'number' && typeof spec.max === 'number' && spec.min > spec.max) {
      return false;
    }
  }
  return true;
}

/** Unwraps `{ $number }` exact floats inside `numericHistograms[field].{min,max}` produced by `http.ts::body()`. */
export function normalizeNumericHistogramFloats(
  record: Record<string, unknown>,
): Record<string, unknown> {
  if (!hasOwn(record, 'numericHistograms') || !isPlainRecord(record.numericHistograms)) {
    return record;
  }
  const nextHistograms: Record<string, unknown> = {};
  let changed = false;
  for (const [field, spec] of Object.entries(record.numericHistograms)) {
    if (!isPlainRecord(spec)) {
      nextHistograms[field] = spec;
      continue;
    }
    const hasMin = hasOwn(spec, 'min');
    const hasMax = hasOwn(spec, 'max');
    if (!hasMin && !hasMax) {
      nextHistograms[field] = spec;
      continue;
    }
    changed = true;
    nextHistograms[field] = {
      ...spec,
      ...(hasMin ? { min: exactNumberToJs(spec.min) } : {}),
      ...(hasMax ? { max: exactNumberToJs(spec.max) } : {}),
    };
  }
  return changed ? { ...record, numericHistograms: nextHistograms } : record;
}

/** Validates and sanitizes an optional `didYouMean` suggestion payload from the search Worker. */
export function sanitizeDidYouMean(
  raw: unknown,
  maxQueryChars = 300,
): DidYouMeanSuggestion | null | undefined {
  if (raw === null) return null;
  if (!isPlainRecord(raw)) return undefined;
  const suggestedQuery = sanitizeShortText(raw.suggestedQuery, maxQueryChars);
  if (suggestedQuery === undefined || !Array.isArray(raw.replacements)) return undefined;
  if (raw.replacements.length > 16) return undefined;
  const replacements: DidYouMeanReplacement[] = [];
  for (const item of raw.replacements) {
    if (!isPlainRecord(item)) return undefined;
    const from = sanitizeShortText(item.from, WORKER_SUGGEST_MAX_QUERY_CHARS);
    const to = sanitizeShortText(item.to, WORKER_SUGGEST_MAX_QUERY_CHARS);
    const editDistance = item.editDistance;
    const df = item.df;
    if (
      from === undefined ||
      to === undefined ||
      typeof editDistance !== 'number' ||
      !Number.isSafeInteger(editDistance) ||
      editDistance < 1 ||
      editDistance > 2 ||
      typeof df !== 'number' ||
      !Number.isSafeInteger(df) ||
      df < 0
    ) {
      return undefined;
    }
    replacements.push({ from, to, editDistance, df });
  }
  return { suggestedQuery, replacements };
}

const isNonNegSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function sanitizeStringArray(
  value: unknown,
  maxItems: number,
  maxLen: number,
): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const clean = sanitizeShortText(item, maxLen);
    if (clean === undefined) return undefined;
    out.push(clean);
  }
  return out;
}

export function sanitizeRule23Firewall(raw: unknown): Rule23FirewallState | undefined {
  if (!isPlainRecord(raw) || isNonPublicAudience(raw)) return undefined;
  if (raw.mode !== 'official_only' && raw.mode !== 'campaign_opt_in') return undefined;
  const out: Rule23FirewallState = { mode: raw.mode };
  if (raw.excludedBundles !== undefined) {
    const bundles = sanitizeStringArray(raw.excludedBundles, 16, 64);
    if (!bundles) return undefined;
    out.excludedBundles = bundles;
  }
  if (raw.statutoryNotice !== undefined) {
    const notice = sanitizeShortText(raw.statutoryNotice, 256);
    if (!notice) return undefined;
    out.statutoryNotice = notice;
  }
  return out;
}

export function sanitizeCoverageNotice(raw: unknown): CoverageNotice | undefined {
  if (!isPlainRecord(raw) || isNonPublicAudience(raw)) return undefined;
  if (typeof raw.code !== 'string' || !COVERAGE_NOTICE_CODE_SET.has(raw.code)) return undefined;
  const label = sanitizeShortText(raw.label, 160);
  const detail = sanitizeShortText(raw.detail, 512);
  if (!label || !detail) return undefined;
  const out: CoverageNotice = {
    code: raw.code as CoverageNoticeCode,
    label,
    detail,
  };
  if (raw.affectedDatasets !== undefined) {
    const ds = sanitizeStringArray(raw.affectedDatasets, 32, 128);
    if (!ds) return undefined;
    out.affectedDatasets = ds;
  }
  if (raw.excludedCount !== undefined) {
    if (!isNonNegSafeInt(raw.excludedCount)) return undefined;
    out.excludedCount = raw.excludedCount;
  }
  if (raw.statutoryCitation !== undefined) {
    const citation = sanitizeShortText(raw.statutoryCitation, 160);
    if (!citation) return undefined;
    out.statutoryCitation = citation;
  }
  return out;
}

export function sanitizeCoverageCandor(raw: unknown): CoverageCandorMeta | undefined {
  if (!isPlainRecord(raw) || isNonPublicAudience(raw)) return undefined;
  const out: CoverageCandorMeta = {};
  if (raw.blocked_excluded_count !== undefined) {
    if (!isNonNegSafeInt(raw.blocked_excluded_count)) return undefined;
    out.blocked_excluded_count = raw.blocked_excluded_count;
  }
  if (raw.rule23Firewall !== undefined) {
    const fw = sanitizeRule23Firewall(raw.rule23Firewall);
    if (!fw) return undefined;
    out.rule23Firewall = fw;
  }
  if (raw.notices !== undefined) {
    if (!Array.isArray(raw.notices) || raw.notices.length > 16) return undefined;
    const notices: CoverageNotice[] = [];
    for (const item of raw.notices) {
      const clean = sanitizeCoverageNotice(item);
      if (!clean) return undefined;
      notices.push(clean);
    }
    out.notices = notices;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isValidCoverageCandorMeta(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const allowedKeys = new Set(['blocked_excluded_count', 'rule23Firewall', 'notices']);
  if (Object.keys(value).some((k) => !allowedKeys.has(k))) return false;
  return sanitizeCoverageCandor(value) !== undefined;
}

/** Validates and extracts optional candor metadata fields from a Worker or API response payload. */
export function extractCoverageCandorResponseFields(raw: Record<string, unknown>): {
  blocked_excluded_count?: number;
  rule23Firewall?: Rule23FirewallState;
  coverageCandor?: CoverageCandorMeta;
} {
  const out: {
    blocked_excluded_count?: number;
    rule23Firewall?: Rule23FirewallState;
    coverageCandor?: CoverageCandorMeta;
  } = {};
  if (isNonNegSafeInt(raw.blocked_excluded_count)) {
    out.blocked_excluded_count = raw.blocked_excluded_count;
  }
  if (raw.rule23Firewall !== undefined) {
    const fw = sanitizeRule23Firewall(raw.rule23Firewall);
    if (fw) out.rule23Firewall = fw;
  }
  if (raw.coverageCandor !== undefined) {
    const candor = sanitizeCoverageCandor(raw.coverageCandor);
    if (candor) out.coverageCandor = candor;
  }
  return out;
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
  typoMode?: unknown;
  regex?: unknown;
}): boolean {
  return (
    (value.mode === undefined || value.mode === 'sparse' || value.mode === 'hybrid') &&
    (value.collapseGroups === undefined || typeof value.collapseGroups === 'boolean') &&
    (value.useSuperIndex === undefined || typeof value.useSuperIndex === 'boolean') &&
    (value.groupCollapseStage === undefined ||
      value.groupCollapseStage === 'edition_collapse' ||
      value.groupCollapseStage === 'window_rollup') &&
    (value.typoMode === undefined || isValidTypoMode(value.typoMode)) &&
    (value.regex === undefined || isValidSafeRegex(value.regex))
  );
}
