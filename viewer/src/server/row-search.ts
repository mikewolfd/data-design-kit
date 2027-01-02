/** Asks a catalog's own row search (`search-server/`), supporting both v1 and v2 capability negotiation. */
import type {
  AnswerTable,
  ExactKeyTableMeta,
  FoundRow,
  RowAnswer,
  RowProblem,
  RowProblemKind,
  RowTable,
} from '../../search-server/rows';
import {
  extractH6CardFields,
  isLowSignalCardExcerpt,
  isValidSnippetSpan,
  limits,
  lookup,
  safeCardUrl,
  sanitizeCardDate,
  sanitizeCardExcerpt,
  sanitizeCardText,
} from '../../search-server/rows';
import { isObject } from '../domain/exact';
import { CATALOG_INDEX_OFFERS_EXT, isRowSearchUrl, readCatalogIndexOffers } from '../lib/offers';
import {
  extractCoverageCandorResponseFields,
  hasRefusedVisibilityRankFilter,
  isNonPublicAudience,
  isValidDateIntervals,
  isValidMinCellCount,
  isValidNumericHistograms,
  isValidPassagesBody,
  isValidSafeRegex,
  isValidSearchFields,
  isValidSearchMode,
  isValidSuggestBody,
  isValidTypoMode,
  sanitizeDidYouMean,
  validSearchOptions,
  isWithinJsonByteCap,
  SEARCH_QUERY_BYTES_CAP,
  searchFieldTextColumns,
  validateQueryVectorPair,
  WORKER_SUGGEST_MAX_QUERY_CHARS,
  type CoverageCandorMeta,
  type CoverageNotice,
  type Rule23FirewallState,
  type SuggestRequestInput,
} from '../lib/search-params';
import { publicRanking, validRanking } from '../lib/search-rank';
import { deduplicateCanonicalMirrors, mergeCrossCatalogResults } from '../lib/unified-merge';
import type {
  CatalogMetadata,
  CatalogServicePort,
  CloudflareServiceFetcherLike,
  SearchSnapshot,
  PassageSectionRequestInput,
  PassageSectionResult,
  PassagesSearchRequestInput,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from './ports';
import { isImplicitSuperIndexRequest, loadCrossCatalogSnapshots } from './cross-catalog';
import { Revalidation, type WaitUntil } from './revalidation';
import { datasetKeyColumns, IndexPins, isCurrent, showsEveryColumn } from './index-match';
import { findDatasetByAliasOrId, resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetColumns, withheldDatasetColumns } from './read-disclosure';
import { fail, isHttpErrorLike, LIMITS } from './shared';
import { fetchIndex, type IndexFetch } from './index-fetch';
import { expandSearchRelated } from './search-related';

type Skipped = { catalogId: string; reason: string };
type Found = {
  results: unknown[];
  hasMore: boolean;
  /**
   * Whether a row has the identifier that was asked for as its key. Other rows only mention it. Left out when no such
   * row was found but part of the rows went unread, because it may be among those.
   */
  exactMatch?: boolean;
  /** The search server gave up on part of its work, so it can have missed rows. */
  degraded?: boolean;
  /** The list ends where the ordinary search stops ranking, not where the matching rows end. */
  pageLimitReached?: boolean;
  skippedCatalogs?: Skipped[];
  tableNotices?: Skipped[];
};
type Options = NonNullable<Parameters<SearchEnginePort['search']>[1]>;

type NegotiatedCaps = {
  version: 'v1' | 'v2';
  capabilities: ReadonlySet<string>;
  catalogSha256?: string;
  checkedAt: number;
};

const CATALOG_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_CAPABILITY_ENTRIES = LIMITS.catalogs * 4;
const MAX_SUPER_INDEX_TOP_K = 100;

/** Shared worker error mapping matching `examples/search-graph-v2-wire.json::wire_examples.error_envelopes`. */
export const WORKER_ERROR_REASONS: Record<
  RowProblemKind,
  [code: string, message: string, status: number]
> = {
  question: ['invalid_search_request', 'The request parameter failed validation.', 400],
  missing: ['search_not_indexed', 'No index exists for the requested catalog or dataset.', 404],
  unsupported: [
    'search_not_supported',
    'The configured engine does not support this capability.',
    501,
  ],
  broken: ['search_unavailable', 'The index worker failed to answer the request.', 503],
  interrupted: [
    'search_interrupted',
    'The index request exceeded its bounded latency or subrequest budget.',
    504,
  ],
};

/** The search looked at as many similar rows as it may, and none held every word. */
const UNREAD = 'similar_rows_unread';
/** Follows a table's name: the search stopped before it had read that table, or all it needed of it. */
const CUT_SHORT = 'not_fully_searched';
/** The search server gave no answer, which says nothing about the rows. */
const UNANSWERED = new Set(['search_unavailable', 'search_interrupted']);

function broken(): never {
  return fail(...WORKER_ERROR_REASONS.broken);
}
function interrupted(): never {
  return fail(...WORKER_ERROR_REASONS.interrupted);
}

export function workerErrorFromStatus(status: number): [string, string, number] {
  if (status === 403)
    return [
      'disclosure_refused',
      'Access to this index resource was refused by disclosure policy.',
      403,
    ];
  if (status === 409)
    return [
      'catalog_mismatch',
      'Catalog index digest does not match the pinned catalog version.',
      409,
    ];
  if (status === 504) return WORKER_ERROR_REASONS.interrupted;
  if (status === 501) return WORKER_ERROR_REASONS.unsupported;
  if (status === 404) return WORKER_ERROR_REASONS.missing;
  if (status === 413)
    return ['invalid_search_request', 'The request exceeds the supported byte limit.', 413];
  if (status === 400 || status === 405) return WORKER_ERROR_REASONS.question;
  return WORKER_ERROR_REASONS.broken;
}

export function workerReply({ response, text }: Awaited<ReturnType<typeof fetchIndex>>): unknown {
  if (!text && !response.ok) return fail(...workerErrorFromStatus(response.status));
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch {
    return broken();
  }
  if (isObject(said) && 'problem' in said)
    return fail(
      ...(WORKER_ERROR_REASONS[said.problem as RowProblem['problem']] ??
        WORKER_ERROR_REASONS.broken),
    );
  if (!response.ok) return fail(...workerErrorFromStatus(response.status));
  return said;
}

export function resolveWorkerCatalogUrl(
  explicitUrl: string | undefined,
  baseUrl: string | undefined,
  catalogId: string,
): string | undefined {
  if (explicitUrl) return isRowSearchUrl(explicitUrl) ? explicitUrl : undefined;
  if (!baseUrl || !CATALOG_SLUG_RE.test(catalogId)) return undefined;
  const candidate = `${baseUrl.replace(/\/+$/, '')}/${catalogId}`;
  return isRowSearchUrl(candidate) ? candidate : undefined;
}

const isSet = (value: unknown) =>
  value !== undefined &&
  value !== null &&
  value !== '' &&
  !(typeof value === 'object' && Object.keys(value).length === 0);

const V1_UNDERSTOOD = new Set(
  'catalogId catalogIds dataset query identifier limit page matching mode searchMode'.split(' '),
);

const V2_BASE_UNDERSTOOD = new Set(
  'catalogId catalogIds dataset query identifier limit page matching mode searchMode typoMode regex search_fields audienceScope audience_scope collapseGroups groupCollapseStage useSuperIndex'.split(
    ' ',
  ),
);

const asksForDates = (request: SereneDbSearchRequestInput) =>
  isSet(request.date_from) || isSet(request.date_to) || isSet(request.date_field);
/** The ordinary search may know dates, so a refusal says what to do only when that one can't answer either. */
const noDates = (): never =>
  fail(
    'search_not_supported',
    "This catalog's row search can't filter by date. Leave out date_from, date_to and date_field, or read or query the table with a filter on its date column.",
    501,
  );

/** An index holds each word also without its accents, so the plain word finds both spellings. */
const withoutAccents = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC');

/**
 * The words that only rows holding this identifier have: its parts, and the parts joined into one, as the index
 * keeps codes such as 119-hr-1. The parts alone would find every bill that mentions 119, HR and 1.
 */
function identifierWords(identifier: string): string {
  const words = lookup(identifier);
  const parts = words.split(' ').length;
  const joined = lookup(identifier.replace(/[^\p{L}\p{N}\p{M}]/gu, ''));
  if (!words || /\s/.test(identifier) || (parts > 1 && !words.endsWith(` ${joined}`)))
    fail(
      'search_not_supported',
      "This catalog's row search can look up an identifier only if it is one word or a code with a digit, such as 119-hr-1. Read or query the table with a filter on the column that holds it.",
      501,
    );
  return words;
}

const identifierOf = (request: SereneDbSearchRequestInput) =>
  typeof request.identifier === 'string' ? request.identifier.trim() : '';

/** What the search server is asked. Rows that have the identifier as their key are put first here, so it gives a full page. */
function wordsAndPage(request: SereneDbSearchRequestInput) {
  const checked = checkBasicSearchFields(request);
  const identifier = identifierOf(request);
  if (!identifier) return { ...checked, query: withoutAccents(checked.query), asked: checked };
  if (checked.limit * checked.page > limits.pageRows)
    fail(
      'invalid_search_request',
      `A search for an identifier shows the first ${limits.pageRows} rows. Read the table for more.`,
    );
  const also = checked.matching === 'all' ? withoutAccents(request.query?.trim() ?? '') : '';
  const query = [identifierWords(identifier), also].filter(Boolean).join(' ');
  if (query.length > limits.query)
    fail('invalid_search_request', `Search for 1 to ${limits.query} characters.`);
  return { query, matching: 'all', limit: limits.pageRows, page: 1, asked: checked };
}

const FACETS_UNDERSTOOD = new Set([
  'catalogId',
  'dataset',
  'query',
  'filters',
  'field',
  'limit',
  'minCellCount',
  'dateIntervals',
  'numericHistograms',
  'search_fields',
  'audienceScope',
  'audience_scope',
]);

function checkBasicSearchFields(request: SereneDbSearchRequestInput) {
  if (request.query !== undefined && typeof request.query !== 'string')
    fail('invalid_search_request', 'query must be a string.');
  if (
    request.identifier !== undefined &&
    request.identifier !== null &&
    typeof request.identifier !== 'string'
  )
    fail('invalid_search_request', 'identifier must be a string or null.');
  if (
    request.date_from !== undefined &&
    request.date_from !== null &&
    typeof request.date_from !== 'string'
  )
    fail('invalid_search_request', 'date_from must be a string or null.');
  if (
    request.date_to !== undefined &&
    request.date_to !== null &&
    typeof request.date_to !== 'string'
  )
    fail('invalid_search_request', 'date_to must be a string or null.');
  if (request.date_field !== undefined && typeof request.date_field !== 'string')
    fail('invalid_search_request', 'date_field must be a string.');

  const { limit = 20, page = 1, matching = 'all' } = request;
  const query = (request.identifier || request.query || '').trim();
  if (!query || query.length > limits.query)
    fail('invalid_search_request', `Search for 1 to ${limits.query} characters.`);
  if (!Number.isInteger(limit) || limit < 1 || limit > limits.pageRows)
    fail('invalid_search_request', `Ask for 1 to ${limits.pageRows} rows.`);
  if (!Number.isInteger(page) || page < 1)
    fail('invalid_search_request', 'Pages are counted from 1.');
  if (matching !== 'all' && matching !== 'any')
    fail('invalid_search_request', 'matching is "all" or "any".');
  if (request.searchMode !== undefined && !isValidSearchMode(request.searchMode))
    fail(
      'invalid_search_request',
      'searchMode must be "interpreted", "literal", "identifier", or "regex".',
    );
  if (request.typoMode !== undefined && !isValidTypoMode(request.typoMode))
    fail('invalid_search_request', 'typoMode must be "suggest", "off", or "rewrite".');
  if (request.regex !== undefined && !isValidSafeRegex(request.regex))
    fail(
      'invalid_search_request',
      'regex must be 1 to 128 characters, valid syntax, and contain no backreferences or lookarounds.',
    );
  return { query, limit, page, matching };
}

function checkV1Request(request: SereneDbSearchRequestInput) {
  if (asksForDates(request)) noDates();
  if (request.mode === 'hybrid')
    fail('search_not_supported', 'This catalog does not support hybrid search.', 501);
  if (request.mode !== undefined && request.mode !== 'sparse')
    fail('invalid_search_request', 'Choose sparse or hybrid search.');
  const extra = Object.entries(request).filter(
    ([name, value]) => !V1_UNDERSTOOD.has(name) && isSet(value) && value !== 'ranked',
  );
  if (extra.length)
    fail(
      'invalid_search_request',
      `This catalog's row search takes only words, a dataset and a page. Leave out ${extra.map(([name]) => name).join(', ')}.`,
    );
  return wordsAndPage(request);
}

function checkedStringFilters(raw: unknown): Record<string, string[]> {
  if (!isObject(raw) || Array.isArray(raw))
    fail(
      'invalid_search_request',
      'filters must be an object mapping column names to string arrays.',
    );
  const out: Record<string, string[]> = {};
  for (const [col, values] of Object.entries(raw)) {
    if (!col || !Array.isArray(values) || !values.every((v) => typeof v === 'string'))
      fail('invalid_search_request', `Filter values for ${col} must be string arrays.`);
    out[col] = values;
  }
  return out;
}

function translateV2Request(
  request: SereneDbSearchRequestInput,
  caps: ReadonlySet<string>,
  datasetAlias?: string,
) {
  if (isNonPublicAudience(request as unknown as Record<string, unknown>)) {
    fail(
      'disclosure_refused',
      'Access to this index resource was refused by disclosure policy.',
      403,
    );
  }
  if (!validSearchOptions(request))
    fail('invalid_search_request', 'Check collapseGroups, groupCollapseStage and useSuperIndex.');
  const qvCheck = validateQueryVectorPair(request as unknown as Record<string, unknown>);
  if (!qvCheck.ok) {
    fail('invalid_search_request', qvCheck.message);
  }
  if (
    request.search_fields !== undefined &&
    request.search_fields !== null &&
    !isValidSearchFields(request.search_fields)
  ) {
    fail('invalid_search_request', 'search_fields failed validation.');
  }
  if (qvCheck.hasQueryVector && !caps.has('hybrid')) {
    fail('search_not_supported', 'This catalog does not support hybrid search.', 501);
  }
  if ((request.regex !== undefined || request.searchMode === 'regex') && !caps.has('regex')) {
    fail('search_not_supported', 'This catalog does not support regex search.', 501);
  }
  if (request.searchMode === 'regex' && !request.regex) {
    fail('invalid_search_request', 'searchMode "regex" requires a valid regex pattern.');
  }
  if (asksForDates(request) && !caps.has('dates')) noDates();
  const allowed = new Set(V2_BASE_UNDERSTOOD);
  if (caps.has('hybrid')) {
    allowed.add('hybrid');
    allowed.add('queryVector');
    allowed.add('queryVectorSpace');
  }
  if (caps.has('dates')) {
    allowed.add('date_from');
    allowed.add('date_to');
    allowed.add('date_field');
  }
  if (caps.has('facets')) allowed.add('filters');
  if (caps.has('cursors')) allowed.add('after');

  const extra = Object.entries(request).filter(
    ([name, value]) => !allowed.has(name) && isSet(value) && value !== 'ranked',
  );
  if (extra.length)
    fail(
      'invalid_search_request',
      `This catalog's search worker does not support ${extra.map(([name]) => name).join(', ')}.`,
    );

  const { query, limit, page, matching, asked } = wordsAndPage(request);

  if (request.mode === 'hybrid' && !caps.has('hybrid'))
    fail('search_not_supported', 'This catalog does not support hybrid search.', 501);
  let mode: 'sparse' | 'hybrid' = request.mode ?? 'sparse';
  if (request.hybrid !== undefined) {
    if (!caps.has('hybrid'))
      fail('invalid_search_request', 'This catalog does not support hybrid search.');
    if (
      !isObject(request.hybrid) ||
      typeof request.hybrid.model !== 'string' ||
      !request.hybrid.model.trim() ||
      typeof request.hybrid.exact !== 'boolean'
    )
      fail('invalid_search_request', 'hybrid must specify a non-empty model and boolean exact.');
    const byMeaning = request.searchMode === undefined || request.searchMode === 'interpreted';
    if (byMeaning && !identifierOf(request)) {
      mode = 'hybrid';
    }
  }
  if (qvCheck.hasQueryVector) {
    const byMeaning = request.searchMode === undefined || request.searchMode === 'interpreted';
    if (byMeaning && !identifierOf(request)) {
      mode = 'hybrid';
    }
  }
  if (
    request.mode === 'sparse' ||
    identifierOf(request) ||
    request.searchMode === 'literal' ||
    request.searchMode === 'identifier' ||
    request.searchMode === 'regex'
  ) {
    mode = 'sparse';
  }

  let dateRange: { from?: string | null; to?: string | null; field?: string } | undefined;
  if (asksForDates(request)) {
    dateRange = {
      ...(request.date_from !== undefined ? { from: request.date_from } : {}),
      ...(request.date_to !== undefined ? { to: request.date_to } : {}),
      ...(request.date_field !== undefined ? { field: request.date_field } : {}),
    };
  }

  let filters: Record<string, string[]> | undefined;
  if (request.filters !== undefined && Object.keys(request.filters).length > 0) {
    if (!caps.has('facets'))
      fail('invalid_search_request', 'This catalog does not support facet filters.');
    filters = checkedStringFilters(request.filters);
  }

  const cursor = request.after ?? null;
  if (cursor !== null && typeof cursor !== 'string')
    fail('invalid_search_request', 'after cursor must be a string or null.');

  const payload = {
    query,
    mode,
    matching,
    ...(request.useSuperIndex === true && identifierOf(request)
      ? { identifier: identifierOf(request) }
      : {}),
    ...(request.searchMode !== undefined ? { searchMode: request.searchMode } : {}),
    ...(request.typoMode !== undefined ? { typoMode: request.typoMode } : {}),
    ...(request.regex !== undefined ? { regex: request.regex } : {}),
    ...(datasetAlias ? { dataset: datasetAlias } : {}),
    ...(filters ? { filters } : {}),
    ...(dateRange ? { dateRange } : {}),
    ...(request.search_fields !== undefined && request.search_fields !== null
      ? { search_fields: request.search_fields }
      : {}),
    ...(request.collapseGroups !== undefined ? { collapseGroups: request.collapseGroups } : {}),
    ...(request.groupCollapseStage !== undefined
      ? { groupCollapseStage: request.groupCollapseStage }
      : {}),
    ...(request.useSuperIndex !== undefined ? { useSuperIndex: request.useSuperIndex } : {}),
    ...(qvCheck.hasQueryVector ? { queryVector: request.queryVector } : {}),
    ...(qvCheck.hasQueryVectorSpace ? { queryVectorSpace: request.queryVectorSpace } : {}),
    limit,
    page,
    ...(cursor !== null ? { cursor } : {}),
  };
  if (!isWithinJsonByteCap(payload, SEARCH_QUERY_BYTES_CAP)) {
    fail(
      'invalid_search_request',
      `Search request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
      413,
    );
  }
  return { payload, asked, filters, dateRange };
}

/**
 * Translates an `all-titles` super-index identifier query while preserving raw punctuation and spaces
 * (never calling `identifierWords()` or inflating `limit` to `limits.pageRows`).
 */
function translateSuperIndexIdentifierRequest(
  request: SereneDbSearchRequestInput,
  identifier: string,
  datasetAlias?: string,
) {
  if (isNonPublicAudience(request as unknown as Record<string, unknown>)) {
    fail(
      'disclosure_refused',
      'Access to this index resource was refused by disclosure policy.',
      403,
    );
  }
  if (!validSearchOptions(request))
    fail('invalid_search_request', 'Check collapseGroups, groupCollapseStage and useSuperIndex.');
  const qvCheck = validateQueryVectorPair(request as unknown as Record<string, unknown>);
  if (!qvCheck.ok) {
    fail('invalid_search_request', qvCheck.message);
  }
  if (request.hybrid !== undefined) {
    if (
      !isObject(request.hybrid) ||
      typeof request.hybrid.model !== 'string' ||
      !request.hybrid.model.trim() ||
      typeof request.hybrid.exact !== 'boolean'
    ) {
      fail('invalid_search_request', 'hybrid must specify a non-empty model and boolean exact.');
    }
  }
  if (qvCheck.hasQueryVector || request.queryVectorSpace !== undefined) {
    fail(
      'invalid_search_request',
      'Identifier search uses sparse mode and does not accept queryVector or queryVectorSpace.',
    );
  }
  if (request.searchMode === 'interpreted' || request.searchMode === 'literal') {
    fail(
      'invalid_search_request',
      'identifier cannot be combined with searchMode "interpreted" or "literal".',
    );
  }
  if (request.regex !== undefined || request.searchMode === 'regex') {
    fail('search_not_supported', 'This catalog does not support regex search.', 501);
  }
  if (asksForDates(request)) noDates();
  const allowed = new Set(V2_BASE_UNDERSTOOD);
  allowed.add('hybrid');
  allowed.add('queryVector');
  allowed.add('queryVectorSpace');
  const extra = Object.entries(request).filter(
    ([name, value]) => !allowed.has(name) && isSet(value) && value !== 'ranked',
  );
  if (extra.length) {
    fail(
      'invalid_search_request',
      `This catalog's search worker does not support ${extra.map(([name]) => name).join(', ')}.`,
    );
  }
  const { limit, page, matching } = checkBasicSearchFields(request);
  if (limit * page > MAX_SUPER_INDEX_TOP_K) {
    fail(
      'invalid_search_request',
      `A title identifier search shows the first ${MAX_SUPER_INDEX_TOP_K} rows. Read the table for more.`,
    );
  }
  const extraQuery = request.query?.trim() ?? '';
  const query =
    extraQuery && extraQuery.toLowerCase() !== identifier.toLowerCase()
      ? `${identifier} ${extraQuery}`
      : identifier;
  if (query.length > limits.query) {
    fail('invalid_search_request', `Search for 1 to ${limits.query} characters.`);
  }
  const requestedLimit = limit;
  // Omit wire `identifier` because v2 validation rejects combining `identifier` with non-empty `query`.
  const payload = {
    query,
    mode: 'sparse' as const,
    matching,
    searchMode: 'identifier' as const,
    ...(request.typoMode !== undefined ? { typoMode: request.typoMode } : {}),
    ...(datasetAlias ? { dataset: datasetAlias } : {}),
    ...(request.collapseGroups !== undefined ? { collapseGroups: request.collapseGroups } : {}),
    ...(request.groupCollapseStage !== undefined
      ? { groupCollapseStage: request.groupCollapseStage }
      : {}),
    useSuperIndex: true,
    limit: requestedLimit,
    page,
  };
  if (!isWithinJsonByteCap(payload, SEARCH_QUERY_BYTES_CAP)) {
    fail(
      'invalid_search_request',
      `Search request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
      413,
    );
  }
  return { payload, asked: { limit, page }, requestedLimit };
}

/** Ensures filter, date, and `search_fields.text` columns are disclosed on the selected dataset (or at least one catalog dataset when unscoped). */
function permittedDatasetsForPredicates(
  snapshot: SearchSnapshot,
  targetDataset: { id: string; alias: string } | undefined,
  filterCols: readonly string[],
  dateCol: string | undefined,
  textCols: readonly string[] = [],
): Set<string> | undefined {
  if (!filterCols.length && !dateCol && !textCols.length) return undefined;
  const allows = (datasetId: string) => {
    const disclosed = disclosedDatasetColumns(snapshot, datasetId, true);
    if (!disclosed) return true;
    if (disclosed.size === 0) return false;
    return (
      filterCols.every((col) => disclosed.has(col)) &&
      textCols.every((col) => disclosed.has(col)) &&
      (!dateCol || disclosed.has(dateCol))
    );
  };
  if (targetDataset) {
    if (!allows(targetDataset.id)) {
      fail(
        'disclosure_refused',
        'Filter, date, or search field is withheld from this catalog view.',
        403,
      );
    }
    return new Set([targetDataset.alias]);
  }
  const permitted = new Set(
    snapshot.catalog.datasets.filter((entry) => allows(entry.id)).map((entry) => entry.alias),
  );
  if (!permitted.size) {
    fail(
      'disclosure_refused',
      'Filter, date, or search field is withheld from all disclosed datasets.',
      403,
    );
  }
  return permitted;
}

const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === 'string');
const optional = (value: unknown) => value === undefined || typeof value === 'string';

const isLookupIndex = (value: unknown): value is { fields: string[] } =>
  isObject(value) && texts(value.fields);

const VISIBILITY_RANK_FIELD = 'visibility_rank';

function isVisibilityRankZero(value: unknown): boolean {
  return value === 0 || value === '0';
}

function isStringArrayMap(value: unknown): value is Record<string, string[]> {
  return (
    isObject(value) && !Array.isArray(value) && Object.values(value).every((items) => texts(items))
  );
}

function hasVisibilityRankGuard(table: unknown): boolean {
  if (!isObject(table)) return false;
  if (
    isObject(table.suggestFilters) &&
    Object.hasOwn(table.suggestFilters, VISIBILITY_RANK_FIELD)
  ) {
    return true;
  }
  if (Array.isArray(table.metadataFields) && table.metadataFields.includes(VISIBILITY_RANK_FIELD)) {
    return true;
  }
  if (Array.isArray(table.facets) && table.facets.includes(VISIBILITY_RANK_FIELD)) {
    return true;
  }
  if (Array.isArray(table.payloadFields) && table.payloadFields.includes(VISIBILITY_RANK_FIELD)) {
    return true;
  }
  return false;
}

function rawCatalogRowSearchTables(snapshot: SearchSnapshot): Record<string, unknown>[] {
  if ('fullSnapshot' in snapshot) return [];
  const ext = isObject(snapshot.catalog.extensions)
    ? snapshot.catalog.extensions[CATALOG_INDEX_OFFERS_EXT]
    : undefined;
  const rs = isObject(ext) && isObject(ext.rowSearch) ? ext.rowSearch : undefined;
  const tables = rs && Array.isArray(rs.tables) ? rs.tables : [];
  return tables.filter((entry): entry is Record<string, unknown> => isObject(entry));
}

function rawCatalogExactKeyTables(snapshot: SearchSnapshot): Record<string, unknown>[] {
  if ('fullSnapshot' in snapshot) return [];
  const ext = isObject(snapshot.catalog.extensions)
    ? snapshot.catalog.extensions[CATALOG_INDEX_OFFERS_EXT]
    : undefined;
  const ek = isObject(ext) && isObject(ext.exactKeyIndex) ? ext.exactKeyIndex : undefined;
  const tables = ek && Array.isArray(ek.tables) ? ek.tables : [];
  return tables.filter((entry): entry is Record<string, unknown> => isObject(entry));
}

function declaredTableOffer(snapshot: SearchSnapshot, datasetAlias: string): unknown {
  if ('fullSnapshot' in snapshot) return undefined;
  const offers = readCatalogIndexOffers(snapshot.catalog, snapshot.id);
  const searchMatch = offers.rowSearch?.tables?.find((t) => t.dataset === datasetAlias);
  if (searchMatch) return searchMatch;
  return offers.exactKeyIndex?.tables?.find((t) => t.dataset === datasetAlias);
}

function datasetRequiresVisibilityRankZero(
  snapshot: SearchSnapshot,
  datasetAlias: string,
  table?: unknown,
  declared?: unknown,
): boolean {
  if (hasVisibilityRankGuard(table) || hasVisibilityRankGuard(declared)) return true;
  if ('fullSnapshot' in snapshot) {
    const route = snapshot.catalog.datasets.find(
      (d) => d.alias === datasetAlias || d.id === datasetAlias,
    );
    if (
      route?.disclosedColumns?.includes(VISIBILITY_RANK_FIELD) ||
      route?.withheldColumns?.includes(VISIBILITY_RANK_FIELD)
    ) {
      return true;
    }
    return false;
  }
  if (hasVisibilityRankGuard(declaredTableOffer(snapshot, datasetAlias))) return true;
  if (
    hasVisibilityRankGuard(
      snapshot.rowSearchTables?.find((entry) => entry.dataset === datasetAlias),
    ) ||
    hasVisibilityRankGuard(
      rawCatalogRowSearchTables(snapshot).find((entry) => entry.dataset === datasetAlias),
    ) ||
    hasVisibilityRankGuard(
      rawCatalogExactKeyTables(snapshot).find((entry) => entry.dataset === datasetAlias),
    )
  ) {
    return true;
  }
  const props = snapshot.definitions?.[datasetAlias]?.properties;
  if (props?.some((prop) => prop.name === VISIBILITY_RANK_FIELD)) return true;
  return false;
}

function rowPassesVisibilityRankZero(row: Record<string, unknown>, guarded: boolean): boolean {
  const candidates: unknown[] = [];
  if (Object.hasOwn(row, VISIBILITY_RANK_FIELD)) candidates.push(row[VISIBILITY_RANK_FIELD]);
  if (isObject(row.metadata) && Object.hasOwn(row.metadata, VISIBILITY_RANK_FIELD)) {
    candidates.push(row.metadata[VISIBILITY_RANK_FIELD]);
  }
  if (isObject(row.facets) && Object.hasOwn(row.facets, VISIBILITY_RANK_FIELD)) {
    candidates.push(row.facets[VISIBILITY_RANK_FIELD]);
  }
  if (candidates.length === 0) return !guarded;
  return candidates.every(isVisibilityRankZero);
}

function assertAllowedVisibilityFilter(
  filters: Record<string, string[]> | undefined,
  _guarded?: boolean,
): void {
  if (!filters || !Object.hasOwn(filters, VISIBILITY_RANK_FIELD)) return;
  const vals = filters[VISIBILITY_RANK_FIELD];
  // Always fail closed on non-0 visibility_rank queries, even when caller/route guard metadata is absent.
  if (!Array.isArray(vals) || vals.length !== 1 || vals[0] !== '0') {
    fail('disclosure_refused', 'Only public visibility_rank 0 rows may be queried.', 403);
  }
}

function isExcludedFromSuperIndex(entry: unknown): boolean {
  if (!isObject(entry) || entry.excludeFromSuperIndex === undefined) return false;
  if (typeof entry.excludeFromSuperIndex !== 'boolean') return true;
  return entry.excludeFromSuperIndex;
}

function isDatasetExcludedFromSuperIndex(
  snapshot: SearchSnapshot,
  datasetAlias: string,
  table?: unknown,
  declared?: unknown,
): boolean {
  if (isExcludedFromSuperIndex(table) || isExcludedFromSuperIndex(declared)) return true;
  if ('fullSnapshot' in snapshot) {
    const route = snapshot.catalog.datasets.find(
      (d) => d.alias === datasetAlias || d.id === datasetAlias,
    );
    return isExcludedFromSuperIndex(route);
  }
  const offerMatch = readCatalogIndexOffers(snapshot.catalog, snapshot.id).rowSearch?.tables?.find(
    (entry) => entry.dataset === datasetAlias,
  );
  if (isExcludedFromSuperIndex(offerMatch)) return true;
  const metaOfferMatch = snapshot.rowSearchTables?.find((entry) => entry.dataset === datasetAlias);
  if (isExcludedFromSuperIndex(metaOfferMatch)) return true;
  const rawMatch = rawCatalogRowSearchTables(snapshot).find(
    (entry) => entry.dataset === datasetAlias,
  );
  return isExcludedFromSuperIndex(rawMatch);
}

const isSearchTable = (value: unknown): value is RowTable =>
  isObject(value) &&
  texts([value.dataset, value.datasetId, value.versionId, value.title]) &&
  texts(value.key) &&
  texts(value.text) &&
  (value.identifiers === undefined || texts(value.identifiers)) &&
  (value.recencyPolicy === undefined ||
    value.recencyPolicy === 'none' ||
    value.recencyPolicy === 'hyperbolic') &&
  optional(value.date) &&
  optional(value.link) &&
  optional(value.group_by) &&
  (value.facets === undefined || texts(value.facets)) &&
  (value.metadataFields === undefined || texts(value.metadataFields)) &&
  (value.suggestFilters === undefined || isStringArrayMap(value.suggestFilters)) &&
  (value.excludeFromSuperIndex === undefined || typeof value.excludeFromSuperIndex === 'boolean');

const isExactKeyTable = (value: unknown): value is ExactKeyTableMeta =>
  isObject(value) &&
  texts([value.dataset, value.datasetId, value.versionId]) &&
  texts(value.key) &&
  value.title === undefined &&
  value.text === undefined &&
  Array.isArray(value.lookupIndexes) &&
  value.lookupIndexes.every(isLookupIndex) &&
  (value.payloadFields === undefined || texts(value.payloadFields)) &&
  (value.suggestFilters === undefined || isStringArrayMap(value.suggestFilters)) &&
  (value.statusField === undefined ||
    value.statusField === null ||
    typeof value.statusField === 'string') &&
  (value.successorField === undefined ||
    value.successorField === null ||
    typeof value.successorField === 'string');

const isTable = (value: unknown): value is AnswerTable =>
  isSearchTable(value) || isExactKeyTable(value);

const isRow = (value: unknown): value is FoundRow =>
  isObject(value) &&
  validRanking(value) &&
  texts([value.dataset, value.title]) &&
  Array.isArray(value.key) &&
  value.key.every((part) => typeof part === 'string' || Number.isSafeInteger(part)) &&
  optional(value.date) &&
  optional(value.link) &&
  (value.score === undefined ||
    (typeof value.score === 'number' && Number.isFinite(value.score))) &&
  (value.facets === undefined || isObject(value.facets)) &&
  (value.metadata === undefined || isObject(value.metadata)) &&
  (value.snippet === undefined ||
    value.snippet === null ||
    (isObject(value.snippet) &&
      typeof value.snippet.text === 'string' &&
      Array.isArray(value.snippet.spans)));

function checked(value: unknown, snapshot: SearchSnapshot): RowAnswer {
  if (
    !isObject(value) ||
    value.catalog !== snapshot.catalog.id ||
    !Array.isArray(value.tables) ||
    !value.tables.every(isTable) ||
    !Array.isArray(value.rows) ||
    !value.rows.every(isRow) ||
    !(
      value.unreadTables === undefined ||
      (Array.isArray(value.unreadTables) &&
        value.unreadTables.every((name) => typeof name === 'string'))
    )
  )
    broken();
  if (isNonPublicAudience(value)) {
    fail('disclosure_refused', 'This search index is private.', 403);
  }
  return value as unknown as RowAnswer;
}

/** The table as the catalog has it now, or nothing when it is gone or now hides any indexed, faceted, or metadata column. */
function shownTable(snapshot: SearchSnapshot, table: AnswerTable) {
  const dataset = snapshot.catalog.datasets.find(({ id }) => id === table.datasetId);
  if (!dataset || dataset.alias !== table.dataset) return undefined;
  const public_ = disclosedDatasetColumns(snapshot, dataset.id, true);
  const isSearch = typeof (table as RowTable).title === 'string';
  if (!isSearch && public_ && !Array.isArray((table as ExactKeyTableMeta).payloadFields)) {
    return undefined;
  }
  const used = isSearch
    ? [
        ...table.key,
        (table as RowTable).title,
        ...(table as RowTable).text,
        ...((table as RowTable).identifiers ?? []),
        ...((table as RowTable).date ? [(table as RowTable).date!] : []),
        ...((table as RowTable).link ? [(table as RowTable).link!] : []),
        ...((table as RowTable).group_by ? [(table as RowTable).group_by!] : []),
        ...((table as RowTable).facets ?? []),
        ...((table as RowTable).metadataFields ?? []),
      ]
    : [
        ...table.key,
        ...(table as ExactKeyTableMeta).lookupIndexes.flatMap((idx) => idx.fields),
        ...((table as ExactKeyTableMeta).payloadFields ?? []),
        ...(typeof (table as ExactKeyTableMeta).statusField === 'string'
          ? [(table as ExactKeyTableMeta).statusField!]
          : []),
        ...(typeof (table as ExactKeyTableMeta).successorField === 'string'
          ? [(table as ExactKeyTableMeta).successorField!]
          : []),
      ];
  return public_ && !used.every((column) => public_.has(column))
    ? undefined
    : { dataset, disclosed: public_ };
}

function titleOffers(metadata: CatalogMetadata) {
  return (
    metadata.rowSearchTables ??
    readCatalogIndexOffers(metadata.catalog, metadata.id).rowSearch?.tables
  );
}

function isWholeDisclosedDataset(
  snapshot: SearchSnapshot,
  dataset: SearchSnapshot['catalog']['datasets'][number],
  disclosed: ReadonlySet<string> | undefined,
): boolean {
  if (!disclosed?.size) return false;
  if ('disclosure' in dataset && dataset.disclosure !== 'disclosed') return false;
  if (withheldDatasetColumns(snapshot, dataset.id).size > 0) return false;
  if ('fullSnapshot' in snapshot)
    return 'disclosure' in dataset && dataset.disclosure === 'disclosed';
  const props = snapshot.definitions?.[dataset.alias]?.properties;
  return Boolean(props && props.every((p) => disclosed.has(p.name)));
}

function sanitizeCardSnippet(
  value: unknown,
): { text: string; spans: [number, number][] } | undefined {
  if (!isObject(value) || value.redacted === true || typeof value.text !== 'string')
    return undefined;
  const text = sanitizeCardText(value.text, limits.snippet + 4);
  if (text === undefined || !Array.isArray(value.spans)) return undefined;
  // Re-check against raw string so span offsets stay accurate; reject strings needing whitespace rewriting.
  if (text !== value.text) return undefined;
  const spans = value.spans.filter((span): span is [number, number] =>
    isValidSnippetSpan(span, text.length),
  );
  if (isLowSignalCardExcerpt(text, { allowLetterless: spans.length > 0 })) return undefined;
  return { text, spans };
}

/** A title card can name a different catalog on every row. Its key names come from that catalog. */
async function disclosedTitle(
  hit: unknown,
  snapshots: readonly SearchSnapshot[],
  tables: readonly AnswerTable[],
  hydrate: (snapshot: SearchSnapshot) => Promise<CatalogMetadata | undefined>,
  filter?: string,
) {
  if (!isObject(hit) || typeof hit.catalog !== 'string' || typeof hit.dataset !== 'string') return;
  const matching = snapshots.filter((s) => s.id === hit.catalog || s.catalog.id === hit.catalog);
  if (matching.length !== 1 || matching[0]!.audience !== 'public') return;
  const snapshot = matching[0]!;
  const dataset = snapshot.catalog.datasets.find((d) => d.alias === hit.dataset);
  if (
    !dataset ||
    (filter && dataset.alias !== filter) ||
    (hit.datasetId !== undefined && dataset.id !== hit.datasetId)
  )
    return;
  const columns = disclosedDatasetColumns(snapshot, dataset.id, true);
  const keys = datasetKeyColumns(snapshot, dataset);
  const isDatasetOverview =
    isObject(hit.pk) &&
    hit.pk.dataset_overview === true &&
    hit.pk.dataset === dataset.alias &&
    Object.keys(hit.pk).length === 2;
  if (!columns?.size || (!isDatasetOverview && !keys.length) || !keys.every((k) => columns.has(k)))
    return;
  if (
    hit.columns !== undefined &&
    (!texts(hit.columns) || !hit.columns.every((c) => columns.has(c)))
  )
    return;

  const route =
    'fullSnapshot' in snapshot
      ? snapshot.catalog.datasets.find((d) => d.id === dataset.id)
      : undefined;
  let versionId;
  try {
    versionId =
      'fullSnapshot' in snapshot
        ? route?.versionId
        : resolveCatalogDatasetBinding(snapshot, { datasetRef: dataset.id }).versionId;
  } catch {
    return;
  }
  if (!versionId || (hit.versionId !== undefined && hit.versionId !== versionId)) return;
  const sources = tables.filter(
    (t) =>
      t.dataset === dataset.alias &&
      t.datasetId === dataset.id &&
      (!('catalog' in t) || t.catalog === snapshot.id || t.catalog === snapshot.catalog.id),
  );
  const table = sources[0];
  if (
    tables.length &&
    (sources.length !== 1 ||
      !table ||
      !shownTable(snapshot, table) ||
      table.versionId !== versionId ||
      table.key.length !== keys.length ||
      !keys.every((k, i) => table.key[i] === k))
  )
    return;

  let whole = isWholeDisclosedDataset(snapshot, dataset, columns);
  // A native bundle may omit tables. Hydrate RoutingSnapshots when tables are absent so
  // excludeFromSuperIndex and visibility_rank guards on wholly disclosed datasets fail closed.
  let metadata: CatalogMetadata | undefined = 'fullSnapshot' in snapshot ? undefined : snapshot;
  if (!table && (!whole || 'fullSnapshot' in snapshot)) {
    metadata = await hydrate(snapshot);
    const metaDataset = metadata?.catalog.datasets.find(
      (d) => d.id === dataset.id && d.alias === dataset.alias,
    );
    if (!metadata || !metaDataset || !isCurrent(metadata, { datasetId: dataset.id, versionId }))
      return;
    const fullColumns = disclosedDatasetColumns(metadata, dataset.id, true);
    if (!fullColumns?.size || !keys.every((k) => fullColumns.has(k))) return;
    for (const column of columns) if (!fullColumns.has(column)) columns.delete(column);
    if (texts(hit.columns) && !hit.columns.every((c) => columns.has(c))) return;
    whole = isWholeDisclosedDataset(metadata, metaDataset, columns);
  }
  if (isDatasetOverview && !whole) return;
  const offers = metadata && titleOffers(metadata);
  const matchingOffers = offers?.filter((t) => t.dataset === dataset.alias);
  const declared = table ?? (matchingOffers?.length === 1 ? matchingOffers[0] : undefined);
  if (
    isExcludedFromSuperIndex(hit) ||
    isDatasetExcludedFromSuperIndex(snapshot, dataset.alias, table, declared) ||
    (metadata !== undefined &&
      metadata !== snapshot &&
      isDatasetExcludedFromSuperIndex(metadata, dataset.alias, table, declared))
  ) {
    return;
  }
  const guardedVisibility =
    datasetRequiresVisibilityRankZero(snapshot, dataset.alias, table, declared) ||
    (metadata !== undefined &&
      metadata !== snapshot &&
      datasetRequiresVisibilityRankZero(metadata, dataset.alias, table, declared));
  if (!rowPassesVisibilityRankZero(hit, guardedVisibility)) return;
  // Never let updatedAt/asOfDate overwrite publication_date, or empty date/link shadow fallbacks.
  const date =
    typeof hit.date === 'string' && hit.date.trim()
      ? hit.date
      : typeof hit.publication_date === 'string' && hit.publication_date.trim()
        ? hit.publication_date
        : (hit.date ?? hit.publication_date ?? undefined);
  const link =
    typeof hit.link === 'string' && hit.link.trim()
      ? hit.link
      : typeof hit.source_url === 'string' && hit.source_url.trim()
        ? hit.source_url
        : (hit.link ?? hit.source_url ?? undefined);
  const declaredRowTable =
    declared && 'title' in declared && typeof declared.title === 'string' ? declared : undefined;
  if (declaredRowTable) {
    const used = [
      declaredRowTable.title,
      ...(declaredRowTable.text ?? []),
      ...(declaredRowTable.identifiers ?? []),
      declaredRowTable.date,
      declaredRowTable.link,
      declaredRowTable.group_by,
      ...(declaredRowTable.facets ?? []),
      ...(declaredRowTable.metadataFields ?? []),
    ];
    if (used.some((c) => c !== undefined && !columns.has(c))) return;
  } else if (!whole) return;
  if (
    !whole &&
    ((date !== undefined && !declaredRowTable?.date) ||
      (link !== undefined && !declaredRowTable?.link))
  )
    return;

  // The packed positional key may be sorted by name and stringified. Preserve typed values from pk.
  const pk = hit.pk;
  if (
    !isDatasetOverview &&
    pk !== undefined &&
    (!isObject(pk) ||
      Object.keys(pk).length !== keys.length ||
      !keys.every((k) => Object.hasOwn(pk, k)))
  )
    return;
  const key = isDatasetOverview ? [dataset.alias] : isObject(pk) ? keys.map((k) => pk[k]) : hit.key;
  const rawSnippet = hit.snippet;
  const row = {
    ...hit,
    key,
    date,
    link,
    snippet: typeof rawSnippet === 'string' ? undefined : rawSnippet,
  };
  if (!isRow(row) || (!isDatasetOverview && row.key.length !== keys.length)) return;
  const publicationDate = sanitizeCardDate(hit.date) ?? sanitizeCardDate(hit.publication_date);
  const sourceUrl = safeCardUrl(hit.link) ?? safeCardUrl(hit.source_url);
  // Fail closed on non-whole/partial tables unless a verified declaredRowTable is paired with
  // explicit scalar/scalar-list `hit.columns` (all already verified in whole-column `columns`).
  const hasVerifiedColumns =
    Array.isArray(hit.columns) &&
    hit.columns.length > 0 &&
    texts(hit.columns) &&
    hit.columns.every((c) => columns.has(c));
  const allowH6 = whole || (Boolean(declaredRowTable) && hasVerifiedColumns);
  const h6 = allowH6 ? extractH6CardFields(hit) : {};
  let snippetOut: { text: string; spans: [number, number][] } | undefined;
  if (allowH6 && rawSnippet !== undefined && rawSnippet !== null) {
    if (typeof rawSnippet === 'string') {
      if (hit.excerpt === undefined || hit.excerpt === null) {
        const fallbackExcerpt = sanitizeCardExcerpt(rawSnippet);
        if (fallbackExcerpt !== undefined) h6.excerpt = fallbackExcerpt;
      }
    } else {
      snippetOut = sanitizeCardSnippet(rawSnippet);
    }
  }
  const projectedFacets =
    allowH6 && declaredRowTable && isObject(hit.facets)
      ? projectDisclosedMap(hit.facets, declaredRowTable.facets, columns)
      : undefined;
  const projectedMetadata =
    allowH6 && declaredRowTable && isObject(hit.metadata)
      ? projectDisclosedMap(hit.metadata, declaredRowTable.metadataFields, columns)
      : undefined;
  return {
    title: row.title,
    ...(publicationDate ? { publication_date: publicationDate } : {}),
    ...(sourceUrl ? { source_url: sourceUrl } : {}),
    ...h6,
    ...(snippetOut ? { snippet: snippetOut } : {}),
    ...(projectedFacets ? { facets: projectedFacets } : {}),
    ...(projectedMetadata ? { metadata: projectedMetadata } : {}),
    ...(row.score !== undefined ? { score: row.score } : {}),
    ...publicRanking(row),
    ...(row.recencyPolicy === 'none' || declaredRowTable?.recencyPolicy === 'none'
      ? { recencyPolicy: 'none' }
      : {}),
    locator: {
      catalogId: snapshot.id,
      catalogTitle: snapshot.title,
      dataset: dataset.alias,
      datasetId: dataset.id,
      versionId,
      ...(isDatasetOverview
        ? { kind: 'dataset_overview' as const }
        : { primaryKey: Object.fromEntries(keys.map((k, i) => [k, row.key[i]!])) }),
    },
  };
}

function buildPageAnchorUrl(
  sourceUrl: string | undefined,
  pageNumber: number | undefined,
): string | undefined {
  if (
    !sourceUrl ||
    pageNumber === undefined ||
    !Number.isSafeInteger(pageNumber) ||
    pageNumber < 1
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(sourceUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.hash) {
      const cleanedHash = parsed.hash
        .replace(/^#/, '')
        .split('&')
        .filter((part) => !/^page=\d+$/i.test(part))
        .join('&');
      parsed.hash = cleanedHash ? `#${cleanedHash}` : '';
    }
    const base = parsed.href.replace(/#$/, '');
    return `${base}${parsed.hash ? '&' : '#'}page=${pageNumber}`;
  } catch {
    return undefined;
  }
}

const SAFE_SECTION_CITATION_PATH_RE = /^\/(?:page|passage|v1\/record)\?[^\s#\x00-\x1f\x7f]{1,2048}$/;
const REFUSED_SECTION_QUERY_PARAM_RE = /[?&](?:audience_?scope|visibility_rank)(?:=|&|$)/i;
const CITATION_URL_EXACT_LOWER = new Set(['url', 'href', 'link', 'listed_on']);
const CITATION_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isCitationUrlField(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    CITATION_URL_EXACT_LOWER.has(lower) ||
    lower.endsWith('_url') ||
    lower.endsWith('url') ||
    lower.endsWith('_href') ||
    lower.endsWith('href')
  );
}

function hasRefusedNonCitationVisibilityRank(obj: Record<string, unknown>, skipKey?: string): boolean {
  for (const key of Object.keys(obj)) {
    if (skipKey !== undefined && key === skipKey) continue;
    const val = obj[key];
    if (key.toLowerCase() === VISIBILITY_RANK_FIELD) {
      if (hasRefusedVisibilityRankFilter({ [key]: val })) return true;
    } else if (val !== null && typeof val === 'object' && hasRefusedVisibilityRankFilter(val)) {
      return true;
    }
  }
  return false;
}

function sanitizeSafeCitationUrl(raw: unknown): string | undefined {
  const abs = safeCardUrl(raw);
  if (abs !== undefined) return abs;
  if (
    typeof raw === 'string' &&
    SAFE_SECTION_CITATION_PATH_RE.test(raw) &&
    !raw.startsWith('//') &&
    !raw.includes('\\') &&
    !REFUSED_SECTION_QUERY_PARAM_RE.test(raw)
  ) {
    return raw;
  }
  return undefined;
}

function sanitizePassageCitationEntry(raw: unknown): Record<string, unknown> | undefined {
  // Check disclosure & visibility_rank across the ENTIRE entry before any field-count truncation.
  if (!isObject(raw) || isNonPublicAudience(raw) || hasRefusedVisibilityRankFilter(raw)) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const key of Object.keys(raw)) {
    if (kept >= 32) break;
    if (
      !key ||
      key.length > 64 ||
      CITATION_FORBIDDEN_KEYS.has(key) ||
      /[\x00-\x1f\x7f]/.test(key)
    ) {
      continue;
    }
    if (key.toLowerCase() === VISIBILITY_RANK_FIELD) {
      continue;
    }
    const val = raw[key];
    if (isCitationUrlField(key)) {
      const safeUrl = sanitizeSafeCitationUrl(val);
      if (safeUrl !== undefined) {
        out[key] = safeUrl;
        kept += 1;
      }
      continue;
    }
    if (key === 'text_sha256' || key === 'sourceSha256') {
      if (typeof val === 'string' && SHA256_HEX_RE.test(val)) {
        out[key] = val;
        kept += 1;
      }
      continue;
    }
    if (typeof val === 'string') {
      const clean = sanitizeCardText(val, 500);
      if (clean !== undefined) {
        out[key] = clean;
        kept += 1;
      }
    } else if (typeof val === 'number') {
      if (Number.isFinite(val)) {
        out[key] = val;
        kept += 1;
      }
    } else if (typeof val === 'boolean' || val === null) {
      out[key] = val;
      kept += 1;
    } else if (Array.isArray(val)) {
      if (key === 'source_segments') {
        const segs: Array<{ start: number; end: number }> = [];
        for (let i = 0; i < Math.min(val.length, 64); i += 1) {
          const seg = val[i];
          if (
            isObject(seg) &&
            typeof seg.start === 'number' &&
            typeof seg.end === 'number' &&
            Number.isSafeInteger(seg.start) &&
            Number.isSafeInteger(seg.end) &&
            seg.start >= 0 &&
            seg.end > seg.start
          ) {
            segs.push({ start: seg.start, end: seg.end });
          }
        }
        if (segs.length > 0) {
          out[key] = segs;
          kept += 1;
        }
      } else {
        const items: Array<string | number> = [];
        for (let i = 0; i < Math.min(val.length, 64); i += 1) {
          const item = val[i];
          if (typeof item === 'string') {
            const clean = sanitizeCardText(item, 256);
            if (clean !== undefined) items.push(clean);
          } else if (typeof item === 'number' && Number.isFinite(item)) {
            items.push(item);
          }
        }
        if (items.length > 0 || val.length === 0) {
          out[key] = items;
          kept += 1;
        }
      }
    }
  }
  return kept > 0 ? out : undefined;
}

function sanitizePassageDoc(doc: unknown): unknown {
  if (!isObject(doc)) return doc;
  const rawCitations = doc.citations;
  const topPageNumber =
    typeof doc.pageNumber === 'number' &&
    Number.isSafeInteger(doc.pageNumber) &&
    doc.pageNumber >= 1
      ? doc.pageNumber
      : typeof doc.match_page === 'number' &&
          Number.isSafeInteger(doc.match_page) &&
          doc.match_page >= 1
        ? doc.match_page
        : typeof doc.page === 'number' && Number.isSafeInteger(doc.page) && doc.page >= 1
          ? doc.page
          : undefined;
  const topPageCount =
    typeof doc.pageCount === 'number' && Number.isSafeInteger(doc.pageCount) && doc.pageCount >= 1
      ? doc.pageCount
      : typeof doc.page_count === 'number' &&
          Number.isSafeInteger(doc.page_count) &&
          doc.page_count >= 1
        ? doc.page_count
        : undefined;
  const refusedCitationsWrapper =
    isObject(rawCitations) &&
    (isNonPublicAudience(rawCitations) ||
      hasRefusedNonCitationVisibilityRank(
        rawCitations,
        Array.isArray(rawCitations.citations) ? 'citations' : undefined,
      ));
  if (!isObject(rawCitations) || refusedCitationsWrapper) {
    const next: Record<string, unknown> = { ...doc };
    delete next.pageAnchorUrl;
    if (refusedCitationsWrapper) delete next.citations;
    if (topPageNumber !== undefined) next.pageNumber = topPageNumber;
    if (topPageCount !== undefined) next.pageCount = topPageCount;
    return next;
  }
  let nestedCitations: Record<string, unknown> | Array<Record<string, unknown>> | undefined;
  if (Array.isArray(rawCitations.citations)) {
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < Math.min(rawCitations.citations.length, 256); i += 1) {
      const clean = sanitizePassageCitationEntry(rawCitations.citations[i]);
      if (clean !== undefined) items.push(clean);
    }
    nestedCitations = items;
  } else if (isObject(rawCitations.citations)) {
    nestedCitations = sanitizePassageCitationEntry(rawCitations.citations);
  }
  const nestedObj =
    nestedCitations && !Array.isArray(nestedCitations) ? nestedCitations : undefined;

  const sourceUrl =
    safeCardUrl(rawCitations.sourceUrl) ??
    safeCardUrl(rawCitations.source_url) ??
    (nestedObj ? (safeCardUrl(nestedObj.source_url) ?? safeCardUrl(nestedObj.sourceUrl)) : undefined);
  const rawCitePage =
    typeof rawCitations.page === 'number' &&
    Number.isSafeInteger(rawCitations.page) &&
    rawCitations.page >= 1
      ? rawCitations.page
      : undefined;
  const pageNumber =
    typeof rawCitations.pageNumber === 'number' &&
    Number.isSafeInteger(rawCitations.pageNumber) &&
    rawCitations.pageNumber >= 1
      ? rawCitations.pageNumber
      : (rawCitePage ?? topPageNumber);
  const pageCount =
    typeof rawCitations.pageCount === 'number' &&
    Number.isSafeInteger(rawCitations.pageCount) &&
    rawCitations.pageCount >= 1
      ? rawCitations.pageCount
      : topPageCount;
  const pageAnchorUrl = buildPageAnchorUrl(sourceUrl, pageNumber);
  const citations: Record<string, unknown> = {};
  const nestedTitleRaw =
    nestedObj && typeof nestedObj.title === 'string'
      ? nestedObj.title.slice(0, 300)
      : undefined;
  const title =
    sanitizeCardText(rawCitations.title, 300) ??
    (nestedTitleRaw !== undefined ? sanitizeCardText(nestedTitleRaw, 300) : undefined);
  if (title !== undefined) citations.title = title;
  if (sourceUrl !== undefined) citations.sourceUrl = sourceUrl;
  if (pageNumber !== undefined) citations.pageNumber = pageNumber;
  if (pageCount !== undefined) citations.pageCount = pageCount;
  if (pageAnchorUrl !== undefined) citations.pageAnchorUrl = pageAnchorUrl;
  if (
    typeof rawCitations.charStart === 'number' &&
    Number.isSafeInteger(rawCitations.charStart) &&
    rawCitations.charStart >= 0
  ) {
    citations.charStart = rawCitations.charStart;
  }
  if (
    typeof rawCitations.charEnd === 'number' &&
    Number.isSafeInteger(rawCitations.charEnd) &&
    rawCitations.charEnd >= 0
  ) {
    citations.charEnd = rawCitations.charEnd;
  }
  const section = sanitizeCardText(rawCitations.section, 256);
  if (section !== undefined) citations.section = section;
  const snippet = sanitizeCardText(rawCitations.snippet, 640);
  if (snippet !== undefined) citations.snippet = snippet;
  if (
    typeof rawCitations.sourceSha256 === 'string' &&
    SHA256_HEX_RE.test(rawCitations.sourceSha256)
  ) {
    citations.sourceSha256 = rawCitations.sourceSha256;
  }
  const sourceField = sanitizeCardText(rawCitations.source_field, 128);
  if (sourceField !== undefined) {
    citations.source_field = sourceField;
  } else if (rawCitations.source_field === null) {
    citations.source_field = null;
  }
  if (
    typeof rawCitations.text_sha256 === 'string' &&
    SHA256_HEX_RE.test(rawCitations.text_sha256)
  ) {
    citations.text_sha256 = rawCitations.text_sha256;
  } else if (rawCitations.text_sha256 === null) {
    citations.text_sha256 = null;
  }
  if (rawCitePage !== undefined) {
    citations.page = rawCitePage;
  } else if (rawCitations.page === null) {
    citations.page = null;
  }
  if (nestedCitations !== undefined) {
    citations.citations = nestedCitations;
  }
  const out: Record<string, unknown> = { ...doc, citations };
  delete out.pageAnchorUrl;
  if (pageNumber !== undefined) out.pageNumber = pageNumber;
  if (pageCount !== undefined) out.pageCount = pageCount;
  if (pageAnchorUrl !== undefined) out.pageAnchorUrl = pageAnchorUrl;
  return out;
}

function mergeCandorFields(answers: readonly Record<string, unknown>[]): {
  blocked_excluded_count?: number;
  rule23Firewall?: Rule23FirewallState;
  coverageCandor?: CoverageCandorMeta;
} {
  let totalBlocked = 0;
  let sawBlocked = false;
  let rule23Firewall: Rule23FirewallState | undefined;
  const noticeMap = new Map<string, CoverageNotice>();
  for (const ans of answers) {
    const c = extractCoverageCandorResponseFields(ans);
    if (c.blocked_excluded_count !== undefined) {
      sawBlocked = true;
      totalBlocked += c.blocked_excluded_count;
    }
    if (c.rule23Firewall) {
      if (!rule23Firewall || c.rule23Firewall.mode === 'campaign_opt_in') {
        rule23Firewall = c.rule23Firewall;
      }
    }
    if (
      c.coverageCandor?.blocked_excluded_count !== undefined &&
      c.blocked_excluded_count === undefined
    ) {
      sawBlocked = true;
      totalBlocked += c.coverageCandor.blocked_excluded_count;
    }
    if (c.coverageCandor?.rule23Firewall) {
      if (!rule23Firewall || c.coverageCandor.rule23Firewall.mode === 'campaign_opt_in') {
        rule23Firewall = c.coverageCandor.rule23Firewall;
      }
    }
    for (const notice of c.coverageCandor?.notices ?? []) {
      const key = `${notice.code}\0${notice.label}`;
      if (!noticeMap.has(key) && noticeMap.size < 16) noticeMap.set(key, notice);
    }
  }
  const out: {
    blocked_excluded_count?: number;
    rule23Firewall?: Rule23FirewallState;
    coverageCandor?: CoverageCandorMeta;
  } = {};
  if (sawBlocked) out.blocked_excluded_count = totalBlocked;
  if (rule23Firewall) out.rule23Firewall = rule23Firewall;
  if (noticeMap.size > 0 || sawBlocked || rule23Firewall) {
    const candor: CoverageCandorMeta = {
      ...(sawBlocked ? { blocked_excluded_count: totalBlocked } : {}),
      ...(rule23Firewall ? { rule23Firewall } : {}),
      ...(noticeMap.size > 0 ? { notices: [...noticeMap.values()] } : {}),
    };
    if (Object.keys(candor).length > 0) out.coverageCandor = candor;
  }
  return out;
}

function sanitizeSuggestCollectionEntry(raw: unknown):
  | {
      prefixAvailable: boolean;
      vocabSorted: boolean;
      suggestSource: 'sorted_vocab' | 'unsorted_vocab' | 'unavailable';
    }
  | undefined {
  if (!isObject(raw)) return undefined;
  return {
    prefixAvailable: raw.prefixAvailable === true,
    vocabSorted: raw.vocabSorted === true,
    suggestSource:
      raw.suggestSource === 'sorted_vocab' || raw.suggestSource === 'unsorted_vocab'
        ? raw.suggestSource
        : 'unavailable',
  };
}

function sanitizeSuggestResponse(
  raw: Record<string, unknown>,
  catalogId: string,
): Record<string, unknown> {
  const suggestions = Array.isArray(raw.suggestions)
    ? raw.suggestions.flatMap((item) => {
        if (!isObject(item)) return [];
        const term = sanitizeCardText(item.term, WORKER_SUGGEST_MAX_QUERY_CHARS);
        if (
          term === undefined ||
          typeof item.df !== 'number' ||
          !Number.isSafeInteger(item.df) ||
          item.df < 0
        ) {
          return [];
        }
        const termId =
          typeof item.termId === 'number' &&
          Number.isSafeInteger(item.termId) &&
          item.termId >= 0 &&
          item.termId <= 0xffffffff
            ? item.termId
            : undefined;
        return [{ term, df: item.df, ...(termId !== undefined ? { termId } : {}) }];
      })
    : [];
  const suggestSource =
    raw.suggestSource === 'sorted_vocab' || raw.suggestSource === 'unsorted_vocab'
      ? raw.suggestSource
      : 'unavailable';
  const didYouMean =
    raw.didYouMean !== undefined
      ? sanitizeDidYouMean(raw.didYouMean, WORKER_SUGGEST_MAX_QUERY_CHARS)
      : undefined;
  const collections: Record<
    string,
    {
      prefixAvailable: boolean;
      vocabSorted: boolean;
      suggestSource: 'sorted_vocab' | 'unsorted_vocab' | 'unavailable';
    }
  > = {};
  if (isObject(raw.collections)) {
    for (const [key, entry] of Object.entries(raw.collections)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const clean = sanitizeSuggestCollectionEntry(entry);
      if (clean) collections[key] = clean;
    }
  }
  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: catalogId,
    suggestions,
    prefixAvailable: raw.prefixAvailable === true,
    vocabSorted: raw.vocabSorted === true,
    suggestSource,
    ...(didYouMean !== undefined ? { didYouMean } : {}),
    ...(raw.degraded === true ? { degraded: true } : {}),
    ...(typeof raw.degradedReason === 'string' && sanitizeCardText(raw.degradedReason, 160)
      ? { degradedReason: sanitizeCardText(raw.degradedReason, 160) }
      : {}),
    ...(Object.keys(collections).length > 0 ? { collections } : {}),
    ...extractCoverageCandorResponseFields(raw),
  };
}

function projectDisclosedMap(
  value: Record<string, unknown> | undefined,
  allowedDeclared: readonly string[] | undefined,
  disclosed: ReadonlySet<string> | undefined,
): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const declared = allowedDeclared ? new Set(allowedDeclared) : undefined;
  const entries = Object.entries(value).filter(
    ([key]) => (!declared || declared.has(key)) && (!disclosed || disclosed.has(key)),
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export class RowSearch implements SearchEnginePort {
  /** Stores only plain completed capability descriptors (never unresolved Promises or AbortSignals). */
  private readonly capabilityRefresh = new Revalidation<NegotiatedCaps>();
  private readonly capabilityCache = new Map<string, NegotiatedCaps>();
  private readonly reach: IndexFetch = (url, init) =>
    this.service ? this.service.fetch(url, init) : this.fetchImpl(url, init);
  private readonly pins = new IndexPins(this.reach);

  constructor(
    private readonly others: SearchEnginePort,
    /** Reaches the row search without a public address. One Worker can't call another's workers.dev address. */
    private readonly service?: CloudflareServiceFetcherLike,
    private readonly fetchImpl: typeof fetch = (...request) => fetch(...request),
    private readonly defaultBaseUrl?: string,
    private readonly waitUntil?: WaitUntil,
    private readonly superIndexUrl?: string,
    private readonly catalogService?: CatalogServicePort,
  ) {}

  forRequest(catalogService: CatalogServicePort, waitUntil?: WaitUntil): RowSearch {
    if (catalogService === this.catalogService && waitUntil === this.waitUntil) return this;
    return Object.create(this, {
      catalogService: { value: catalogService },
      waitUntil: { value: waitUntil },
    });
  }

  isConfigured(): boolean {
    return true;
  }

  hasSuperIndex(): boolean {
    return Boolean(this.superIndexUrl);
  }

  private targetUrl(snapshot: SearchSnapshot): string | undefined {
    return resolveWorkerCatalogUrl(snapshot.rowSearchUrl, this.defaultBaseUrl, snapshot.id);
  }

  private hasGraphNeighborsCap(snapshot: SearchSnapshot): boolean {
    const url = this.targetUrl(snapshot);
    return Boolean(url && this.capabilityCache.get(url)?.capabilities.has('graph_neighbors'));
  }

  private withRelated(
    request: SereneDbSearchRequestInput,
    answer: Record<string, unknown>,
    snapshots: readonly SearchSnapshot[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return expandSearchRelated(request, answer, {
      snapshots,
      reach: this.reach,
      hasGraphNeighborsCap: (snapshot) => this.hasGraphNeighborsCap(snapshot),
      resolveRowSearchUrl: (snapshot) => this.targetUrl(snapshot),
      signal,
    });
  }

  private titleIndexUrl(snapshots: readonly SearchSnapshot[]): string | undefined {
    // A service binding routes by path and does not need a public origin.
    let base = this.defaultBaseUrl ?? (this.service ? 'https://bound-worker.invalid' : undefined);
    if (!this.superIndexUrl && !base) {
      // Only derive a sibling path when every selected catalog uses the same registered Worker.
      for (const snapshot of snapshots) {
        const url = this.targetUrl(snapshot);
        if (!url?.endsWith('/' + snapshot.id)) return;
        const parent = url.slice(0, -(snapshot.id.length + 1));
        if (base && base !== parent) return;
        base = parent;
      }
    }
    return resolveWorkerCatalogUrl(this.superIndexUrl, base, 'all-titles');
  }

  catalogs: SearchEnginePort['catalogs'] = (...request) => this.others.catalogs(...request);

  async scopedCatalogMeta(
    snapshot: SearchSnapshot,
    options?: Parameters<NonNullable<SearchEnginePort['scopedCatalogMeta']>>[1],
  ): Promise<Record<string, unknown>> {
    if (this.targetUrl(snapshot)) this.wordsOnly();
    if (!this.others.scopedCatalogMeta)
      return fail('search_error', 'Search catalog metadata is unavailable.', 501);
    return this.others.scopedCatalogMeta(snapshot, options);
  }

  async facets(
    request: SereneDbSearchRequestInput,
    options?: Options,
  ): Promise<Record<string, unknown>> {
    if (isNonPublicAudience(request as unknown as Record<string, unknown>)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const snapshot = options?.snapshot;
    const baseUrl = snapshot ? this.targetUrl(snapshot) : undefined;
    if (!snapshot || !baseUrl) return this.others.facets(request, options);

    const caps = await this.negotiateCapabilities(baseUrl, options?.signal);
    if (caps.version !== 'v2' || !caps.capabilities.has('facets')) {
      this.wordsOnly();
    }

    const extra = Object.entries(request).filter(
      ([name, value]) => !FACETS_UNDERSTOOD.has(name) && isSet(value),
    );
    if (extra.length) {
      fail(
        'invalid_search_request',
        `This catalog's facets endpoint does not support ${extra.map(([name]) => name).join(', ')}.`,
      );
    }

    if (
      request.search_fields !== undefined &&
      request.search_fields !== null &&
      !isValidSearchFields(request.search_fields)
    ) {
      fail('invalid_search_request', 'search_fields failed validation.');
    }

    const datasetRef = typeof request.dataset === 'string' ? request.dataset.trim() : '';
    if (!datasetRef) fail('invalid_search_request', 'Facets request requires a non-empty dataset.');
    const dataset = findDatasetByAliasOrId(snapshot, datasetRef);
    if (!dataset) fail(...WORKER_ERROR_REASONS.missing);
    const disclosed = disclosedDatasetColumns(snapshot, dataset.id, true);
    if (disclosed && disclosed.size === 0)
      fail('disclosure_refused', 'No columns of this dataset are disclosed.', 403);
    if (disclosed && request.search_fields) {
      const sfCols = searchFieldTextColumns(request.search_fields);
      if (sfCols.some((col) => !disclosed.has(col))) {
        fail(
          'disclosure_refused',
          'Requested search_fields column is withheld from this catalog view.',
          403,
        );
      }
    }

    if (request.query !== undefined) {
      if (typeof request.query !== 'string' || request.query.length > limits.query) {
        fail(
          'invalid_search_request',
          `Facets query must be a string up to ${limits.query} chars.`,
        );
      }
    }

    let requestedFacets: string[] | undefined;
    if (request.field !== undefined) {
      if (typeof request.field !== 'string' || !request.field.trim()) {
        fail('invalid_search_request', 'field must be a non-empty string.');
      }
      requestedFacets = [request.field.trim()];
      if (disclosed && requestedFacets.some((col) => !disclosed.has(col))) {
        fail(
          'disclosure_refused',
          'Requested facet field is withheld from this catalog view.',
          403,
        );
      }
    }

    let filters: Record<string, string[]> | undefined;
    if (request.filters !== undefined && Object.keys(request.filters).length > 0) {
      filters = checkedStringFilters(request.filters);
      if (disclosed) {
        for (const col of Object.keys(filters)) {
          if (!disclosed.has(col))
            fail('disclosure_refused', 'Filter column is withheld from this catalog view.', 403);
        }
      }
    }
    const facetGuarded = datasetRequiresVisibilityRankZero(snapshot, dataset.alias);
    assertAllowedVisibilityFilter(filters, facetGuarded);
    if (facetGuarded && !filters?.[VISIBILITY_RANK_FIELD]) {
      filters = { ...(filters ?? {}), [VISIBILITY_RANK_FIELD]: ['0'] };
    }

    const limit = request.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > limits.pageRows)
      fail('invalid_search_request', `Ask for 1 to ${limits.pageRows} facet values.`);

    if (request.minCellCount !== undefined && !isValidMinCellCount(request.minCellCount)) {
      fail('invalid_search_request', 'minCellCount must be an integer from 1 to 10000.');
    }
    if (request.dateIntervals !== undefined) {
      if (!isValidDateIntervals(request.dateIntervals)) {
        fail(
          'invalid_search_request',
          'dateIntervals must map up to 4 field names to year, quarter, month, week, or day.',
        );
      }
      if (disclosed && Object.keys(request.dateIntervals).some((col) => !disclosed.has(col))) {
        fail(
          'disclosure_refused',
          'Requested dateIntervals column is withheld from this catalog view.',
          403,
        );
      }
    }
    if (request.numericHistograms !== undefined) {
      if (!isValidNumericHistograms(request.numericHistograms)) {
        fail(
          'invalid_search_request',
          'numericHistograms must map up to 4 field names to { bins?: 1..64, min?, max? }.',
        );
      }
      if (disclosed && Object.keys(request.numericHistograms).some((col) => !disclosed.has(col))) {
        fail(
          'disclosure_refused',
          'Requested numericHistograms column is withheld from this catalog view.',
          403,
        );
      }
    }

    const ask = (pin?: string) =>
      this.callPost(
        `${baseUrl}/facets`,
        {
          dataset: dataset.alias,
          ...(request.query ? { query: request.query } : {}),
          ...(filters ? { filters } : {}),
          ...(requestedFacets ? { facets: requestedFacets } : {}),
          ...(request.minCellCount !== undefined ? { minCellCount: request.minCellCount } : {}),
          ...(request.dateIntervals !== undefined ? { dateIntervals: request.dateIntervals } : {}),
          ...(request.numericHistograms !== undefined
            ? { numericHistograms: request.numericHistograms }
            : {}),
          ...(request.search_fields !== undefined && request.search_fields !== null
            ? { search_fields: request.search_fields }
            : {}),
          limit,
        },
        options?.signal,
        pin ? { 'x-ddk-catalog-sha256': pin } : undefined,
      );
    const raw = await (caps.catalogSha256
      ? this.pins.ask(
          baseUrl,
          snapshot,
          { plane: 'search', dataset: dataset.alias },
          ask,
          options?.signal,
        )
      : ask());
    if (
      !isObject(raw) ||
      raw.catalog !== snapshot.catalog.id ||
      raw.dataset !== dataset.alias ||
      !isObject(raw.facets)
    )
      broken();

    const filteredFacets = projectDisclosedMap(raw.facets, undefined, disclosed) ?? {};
    const filteredFacetStats = isObject(raw.facetStats)
      ? projectDisclosedMap(raw.facetStats, undefined, disclosed)
      : undefined;
    const filteredDateHistograms = isObject(raw.dateHistograms)
      ? projectDisclosedMap(raw.dateHistograms, undefined, disclosed)
      : undefined;
    const filteredNumericHistograms = isObject(raw.numericHistograms)
      ? projectDisclosedMap(raw.numericHistograms, undefined, disclosed)
      : undefined;
    return {
      schema_version:
        typeof raw.schema_version === 'string' ? raw.schema_version : 'ddk-search-graph-v2',
      catalog: snapshot.catalog.id,
      dataset: dataset.alias,
      ...(typeof raw.totalMatching === 'number' ? { totalMatching: raw.totalMatching } : {}),
      facets: filteredFacets,
      ...(filteredFacetStats ? { facetStats: filteredFacetStats } : {}),
      ...(isValidMinCellCount(raw.minCellCount) ? { minCellCount: raw.minCellCount } : {}),
      ...(typeof raw.suppressedCells === 'number' &&
      Number.isSafeInteger(raw.suppressedCells) &&
      raw.suppressedCells >= 0
        ? { suppressedCells: raw.suppressedCells }
        : {}),
      ...(filteredDateHistograms ? { dateHistograms: filteredDateHistograms } : {}),
      ...(filteredNumericHistograms ? { numericHistograms: filteredNumericHistograms } : {}),
      ...(typeof raw.queryConditioned === 'boolean'
        ? { queryConditioned: raw.queryConditioned }
        : {}),
      ...(typeof raw.matchedDocIds === 'number' &&
      Number.isSafeInteger(raw.matchedDocIds) &&
      raw.matchedDocIds >= 0
        ? { matchedDocIds: raw.matchedDocIds }
        : {}),
      ...(typeof raw.matchedComplete === 'boolean' ? { matchedComplete: raw.matchedComplete } : {}),
      ...(typeof raw.unavailableShards === 'number' &&
      Number.isSafeInteger(raw.unavailableShards) &&
      raw.unavailableShards >= 0
        ? { unavailableShards: raw.unavailableShards }
        : {}),
      ...(typeof raw.subrequests === 'number' ? { subrequests: raw.subrequests } : {}),
      ...extractCoverageCandorResponseFields(raw),
    };
  }

  async suggest(
    request: SuggestRequestInput,
    options?: {
      snapshot?: SearchSnapshot;
      snapshots?: readonly SearchSnapshot[];
      audience?: string;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    if (!isObject(request)) {
      fail('invalid_search_request', 'Suggest request body must be a JSON object.');
    }
    const record = request as unknown as Record<string, unknown>;
    if (isNonPublicAudience(record) || hasRefusedVisibilityRankFilter(record)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    if (!isValidSuggestBody(record, { allowCatalogScope: true })) {
      fail('invalid_search_request', 'Suggest request failed validation.');
    }
    if (options?.snapshots && !options.snapshot) {
      return this.suggestAcrossCatalogs(request, options.snapshots, options.signal);
    }
    const snapshot = options?.snapshot;
    const baseUrl = snapshot ? this.targetUrl(snapshot) : undefined;
    if (!snapshot || !baseUrl) {
      fail(
        'search_not_supported',
        'This catalog does not have a prefix suggest worker configured.',
        501,
      );
    }
    const dataset =
      typeof request.dataset === 'string'
        ? findDatasetByAliasOrId(snapshot, request.dataset)
        : undefined;
    if (request.dataset !== undefined && !dataset) fail(...WORKER_ERROR_REASONS.missing);
    if (dataset) {
      const cols = disclosedDatasetColumns(snapshot, dataset.id, true);
      if (cols && cols.size === 0) {
        fail('disclosure_refused', 'No columns of this dataset are disclosed.', 403);
      }
    }
    const caps = await this.negotiateCapabilities(baseUrl, options?.signal);
    if (caps.version !== 'v2' || !caps.capabilities.has('suggest')) {
      fail(
        'search_not_supported',
        "This catalog's search worker does not support prefix suggestions.",
        501,
      );
    }
    const payload = {
      q: request.q,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(dataset ? { dataset: dataset.alias } : {}),
      ...(request.collections !== undefined ? { collections: request.collections } : {}),
    };
    const ask = (pin?: string) =>
      this.callPost(
        `${baseUrl}/suggest`,
        payload,
        options?.signal,
        pin ? { 'x-ddk-catalog-sha256': pin } : undefined,
      );
    const snapshotPin =
      caps.catalogSha256 &&
      typeof snapshot.identity?.catalogSha256 === 'string' &&
      SHA256_HEX_RE.test(snapshot.identity.catalogSha256)
        ? snapshot.identity.catalogSha256
        : undefined;
    const raw = await (dataset && caps.catalogSha256
      ? this.pins.ask(
          baseUrl,
          snapshot,
          { plane: 'search', dataset: dataset.alias },
          ask,
          options?.signal,
        )
      : ask(snapshotPin));
    if (!isObject(raw) || isNonPublicAudience(raw)) {
      if (isObject(raw) && isNonPublicAudience(raw)) {
        fail('disclosure_refused', 'Access to this index resource was refused.', 403);
      }
      broken();
    }
    return sanitizeSuggestResponse(raw, snapshot.catalog.id);
  }

  private async suggestAcrossCatalogs(
    request: SuggestRequestInput,
    snapshots: readonly SearchSnapshot[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const publicSnaps = snapshots.filter((snap) => snap.audience === 'public');
    const targets = publicSnaps.filter((snap) => Boolean(this.targetUrl(snap)));
    if (!targets.length) {
      fail('search_not_supported', 'No catalogs with prefix suggest workers are configured.', 501);
    }
    const limit = request.limit ?? 10;
    const perCatalogReq: SuggestRequestInput = {
      q: request.q,
      limit,
      ...(request.dataset !== undefined ? { dataset: request.dataset } : {}),
      ...(request.collections !== undefined ? { collections: request.collections } : {}),
    };
    const MAX_CONCURRENT = 3;
    const settled: PromiseSettledResult<Record<string, unknown>>[] = new Array(targets.length);
    let nextIdx = 0;
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT, targets.length) }, async () => {
        while (nextIdx < targets.length) {
          const idx = nextIdx++;
          const snap = targets[idx]!;
          try {
            settled[idx] = {
              status: 'fulfilled',
              value: await this.suggest(perCatalogReq, {
                snapshot: snap,
                audience: snap.audience,
                signal,
              }),
            };
          } catch (reason) {
            settled[idx] = { status: 'rejected', reason };
          }
        }
      }),
    );
    signal?.throwIfAborted();
    for (const res of settled) {
      if (res.status === 'rejected' && isHttpErrorLike(res.reason) && res.reason.status === 403) {
        throw res.reason;
      }
    }
    const fulfilled: Array<{ snap: SearchSnapshot; body: Record<string, unknown> }> = [];
    let failedCount = publicSnaps.length - targets.length;
    let firstError: unknown;
    settled.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        fulfilled.push({ snap: targets[idx]!, body: res.value });
      } else {
        failedCount += 1;
        firstError ??= res.reason;
      }
    });
    if (!fulfilled.length) {
      throw firstError ?? fail(...WORKER_ERROR_REASONS.unsupported);
    }
    const mergedTerms = new Map<
      string,
      { term: string; bestDf: number; df: number; termId?: number; count: number }
    >();
    const collections: Record<
      string,
      {
        prefixAvailable: boolean;
        vocabSorted: boolean;
        suggestSource: 'sorted_vocab' | 'unsorted_vocab' | 'unavailable';
      }
    > = {};
    let didYouMean: unknown;
    let anyDegraded = failedCount > 0;
    for (const { snap, body } of fulfilled) {
      if (body.degraded === true) anyDegraded = true;
      if (didYouMean === undefined && body.didYouMean !== undefined && body.didYouMean !== null) {
        didYouMean = body.didYouMean;
      }
      const source =
        body.suggestSource === 'sorted_vocab' || body.suggestSource === 'unsorted_vocab'
          ? body.suggestSource
          : 'unavailable';
      collections[snap.id] = {
        prefixAvailable: body.prefixAvailable === true,
        vocabSorted: body.vocabSorted === true,
        suggestSource: source,
      };
      const items = Array.isArray(body.suggestions) ? body.suggestions : [];
      for (const rawItem of items) {
        if (!isObject(rawItem) || typeof rawItem.term !== 'string') continue;
        const df =
          typeof rawItem.df === 'number' && Number.isSafeInteger(rawItem.df) ? rawItem.df : 0;
        const key = rawItem.term.toLowerCase();
        const existing = mergedTerms.get(key);
        if (!existing) {
          mergedTerms.set(key, {
            term: rawItem.term,
            bestDf: df,
            df,
            ...(typeof rawItem.termId === 'number' ? { termId: rawItem.termId } : {}),
            count: 1,
          });
        } else {
          existing.df = Math.min(Number.MAX_SAFE_INTEGER, existing.df + df);
          existing.count += 1;
          if (df > existing.bestDf || (df === existing.bestDf && rawItem.term < existing.term)) {
            existing.term = rawItem.term;
            existing.bestDf = df;
          }
          delete existing.termId;
        }
      }
    }
    const suggestions = [...mergedTerms.values()]
      .sort((a, b) => b.df - a.df || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0))
      .slice(0, limit)
      .map(({ term, df, termId }) => ({
        term,
        df,
        ...(termId !== undefined ? { termId } : {}),
      }));
    const prefixAvailable = fulfilled.some(({ body }) => body.prefixAvailable === true);
    const vocabSorted = fulfilled.every(({ body }) => body.vocabSorted === true);
    const suggestSource = vocabSorted
      ? 'sorted_vocab'
      : fulfilled.some(
            ({ body }) => body.suggestSource === 'unsorted_vocab' || suggestions.length > 0,
          )
        ? 'unsorted_vocab'
        : 'unavailable';
    const candor = mergeCandorFields(fulfilled.map(({ body }) => body));
    return {
      schema_version: 'ddk-search-graph-v2',
      catalog: 'all',
      suggestions,
      prefixAvailable,
      vocabSorted,
      suggestSource,
      ...(didYouMean !== undefined ? { didYouMean } : {}),
      ...(anyDegraded ? { degraded: true, degradedReason: 'partial_catalog_suggest' } : {}),
      collections,
      ...candor,
    };
  }

  async passages(
    request: PassagesSearchRequestInput,
    options?: Options,
  ): Promise<Record<string, unknown>> {
    if (!isObject(request)) {
      fail('invalid_search_request', 'Passages request body must be a JSON object.');
    }
    const record = request as unknown as Record<string, unknown>;
    if (isNonPublicAudience(record) || hasRefusedVisibilityRankFilter(record)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    if (!isWithinJsonByteCap(record, SEARCH_QUERY_BYTES_CAP)) {
      fail(
        'invalid_search_request',
        `Passages request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
        413,
      );
    }
    if (!isValidPassagesBody(record)) {
      fail('invalid_search_request', 'Passages request failed validation.');
    }
    const snapshot = options?.snapshot;
    const baseUrl = snapshot ? this.targetUrl(snapshot) : undefined;
    if (!snapshot || !baseUrl) {
      fail(
        'search_not_supported',
        'This catalog does not have a passage search worker configured.',
        501,
      );
    }
    const dataset =
      typeof request.dataset === 'string'
        ? findDatasetByAliasOrId(snapshot, request.dataset)
        : undefined;
    if (request.dataset !== undefined && !dataset) fail(...WORKER_ERROR_REASONS.missing);
    const datasetDisclosed = dataset
      ? disclosedDatasetColumns(snapshot, dataset.id, true)
      : undefined;
    if (dataset && datasetDisclosed && datasetDisclosed.size === 0) {
      fail('disclosure_refused', 'No columns of this dataset are disclosed.', 403);
    }
    if (!dataset) {
      const anyDisclosed = snapshot.catalog.datasets.some((entry) => {
        const cols = disclosedDatasetColumns(snapshot, entry.id, true);
        return !cols || cols.size > 0;
      });
      if (!anyDisclosed) {
        fail('disclosure_refused', 'No datasets of this catalog are disclosed.', 403);
      }
    }

    const caps = await this.negotiateCapabilities(baseUrl, options?.signal);
    if (
      caps.version !== 'v2' ||
      (!caps.capabilities.has('passages') && !caps.capabilities.has('hybrid'))
    ) {
      fail(
        'search_not_supported',
        "This catalog's search worker does not support passage search.",
        501,
      );
    }

    const needsDisclosureCheck = dataset
      ? datasetDisclosed !== undefined
      : snapshot.catalog.datasets.some(
          (entry) => disclosedDatasetColumns(snapshot, entry.id, true) !== undefined,
        );
    let unscopedPassageDataset: string | undefined;
    if (needsDisclosureCheck) {
      const capTables = await this.readCapabilitiesTables(baseUrl, options?.signal);
      if (!capTables) {
        fail(
          'disclosure_refused',
          'Could not verify disclosed columns for passage search index.',
          403,
        );
      }
      const searchTables = capTables.searchTables;
      if (dataset) {
        const matchMeta = searchTables.find(
          (table) => isObject(table) && table.dataset === dataset.alias,
        );
        if (!matchMeta || !showsEveryColumn(snapshot, matchMeta)) {
          fail(
            'disclosure_refused',
            'Indexed columns of this passage dataset are withheld or unverified.',
            403,
          );
        }
      } else {
        const passageTables = capTables.passageTables;
        const checkedTables =
          passageTables.length > 0
            ? passageTables.map((alias) => ({
                alias,
                meta: searchTables.find((table) => isObject(table) && table.dataset === alias),
              }))
            : searchTables.map((meta) => ({
                alias: isObject(meta) && typeof meta.dataset === 'string' ? meta.dataset : '',
                meta,
              }));
        if (!checkedTables.length) {
          fail(
            'disclosure_refused',
            'Could not verify disclosed columns for passage search index.',
            403,
          );
        }
        for (const { alias, meta } of checkedTables) {
          const entry = alias ? findDatasetByAliasOrId(snapshot, alias) : undefined;
          if (!entry || !meta) {
            fail(
              'disclosure_refused',
              'Passage table disclosure metadata is incomplete or unverified.',
              403,
            );
          }
          const cols = disclosedDatasetColumns(snapshot, entry.id, true);
          if ((cols && cols.size === 0) || !showsEveryColumn(snapshot, meta)) {
            fail(
              'disclosure_refused',
              'Indexed columns of a passage table are withheld from this view.',
              403,
            );
          }
        }
        if (passageTables.length === 0) {
          // Top-level manifest.passages carries no per-table provenance; require every catalog dataset to be fully disclosed.
          for (const entry of snapshot.catalog.datasets) {
            if (
              (entry as Record<string, unknown>).disclosure === 'withheld' ||
              withheldDatasetColumns(snapshot, entry.id).size > 0
            ) {
              fail(
                'disclosure_refused',
                'Top-level passage search refused because a catalog dataset has withheld columns.',
                403,
              );
            }
            const cols = disclosedDatasetColumns(snapshot, entry.id, true);
            if (cols !== undefined) {
              if ('fullSnapshot' in snapshot) {
                if (
                  !cols.size ||
                  !snapshot.catalog.datasets.some(
                    (route) => route.id === entry.id && route.disclosure === 'disclosed',
                  )
                )
                  fail('disclosure_refused', 'A passage dataset is not fully disclosed.', 403);
                continue;
              }
              const props = snapshot.definitions?.[entry.alias]?.properties;
              if (
                cols.size === 0 ||
                !props?.length ||
                !props.every((prop) => cols.has(prop.name))
              ) {
                fail(
                  'disclosure_refused',
                  'Top-level passage search refused because a catalog dataset is not fully disclosed.',
                  403,
                );
              }
            }
          }
        }
        if (passageTables.length === 1) unscopedPassageDataset = passageTables[0];
      }
    }

    let passageFilters = request.filters ? checkedStringFilters(request.filters) : undefined;
    if (passageFilters && Object.keys(passageFilters).length > 0) {
      if (dataset && datasetDisclosed) {
        if (Object.keys(passageFilters).some((col) => !datasetDisclosed.has(col))) {
          fail('disclosure_refused', 'Filter column is withheld from this catalog view.', 403);
        }
      } else if (!dataset) {
        const filterCols = Object.keys(passageFilters);
        const permitted = snapshot.catalog.datasets.some((entry) => {
          const cols = disclosedDatasetColumns(snapshot, entry.id, true);
          return !cols || (cols.size > 0 && filterCols.every((col) => cols.has(col)));
        });
        if (!permitted) {
          fail('disclosure_refused', 'Filter column is withheld from all disclosed datasets.', 403);
        }
      }
    }
    const passageGuarded = dataset
      ? datasetRequiresVisibilityRankZero(snapshot, dataset.alias)
      : snapshot.catalog.datasets.some((entry) =>
          datasetRequiresVisibilityRankZero(snapshot, entry.alias),
        );
    assertAllowedVisibilityFilter(passageFilters, passageGuarded);
    if (passageGuarded && !passageFilters?.[VISIBILITY_RANK_FIELD]) {
      passageFilters = { ...(passageFilters ?? {}), [VISIBILITY_RANK_FIELD]: ['0'] };
    }

    const payload = {
      ...record,
      ...(dataset ? { dataset: dataset.alias } : {}),
      ...(passageFilters ? { filters: passageFilters } : {}),
    };
    if (!isWithinJsonByteCap(payload, SEARCH_QUERY_BYTES_CAP)) {
      fail(
        'invalid_search_request',
        `Passages request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
        413,
      );
    }
    const ask = (pin?: string) =>
      this.callPost(
        `${baseUrl}/passages/search`,
        payload,
        options?.signal,
        pin ? { 'x-ddk-catalog-sha256': pin } : undefined,
      );
    const pinDataset = dataset?.alias ?? unscopedPassageDataset;
    const snapshotPin =
      caps.catalogSha256 &&
      typeof snapshot.identity?.catalogSha256 === 'string' &&
      SHA256_HEX_RE.test(snapshot.identity.catalogSha256)
        ? snapshot.identity.catalogSha256
        : undefined;
    const raw = await (pinDataset && caps.catalogSha256
      ? this.pins.ask(
          baseUrl,
          snapshot,
          { plane: 'search', dataset: pinDataset },
          ask,
          options?.signal,
        )
      : ask(snapshotPin));
    if (!isObject(raw) || !Array.isArray(raw.docs)) broken();
    if (isNonPublicAudience(raw)) {
      fail('disclosure_refused', 'Access to this index resource was refused.', 403);
    }
    return {
      ...raw,
      docs: raw.docs
        .filter((doc) => !(isObject(doc) && hasRefusedNonCitationVisibilityRank(doc, 'citations')))
        .map(sanitizePassageDoc),
      ...extractCoverageCandorResponseFields(raw),
    };
  }

  async passageSection(
    request: PassageSectionRequestInput,
    options?: Parameters<NonNullable<SearchEnginePort['passageSection']>>[1],
  ): Promise<PassageSectionResult> {
    if (
      isNonPublicAudience(request) ||
      (options?.audience !== undefined && options.audience !== 'public')
    ) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const rawUrl = typeof request?.url === 'string' ? request.url : '';
    const qIdx = rawUrl.indexOf('?');
    if (qIdx >= 0) {
      const hashIdx = rawUrl.indexOf('#', qIdx);
      const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
      for (const part of query.split('&')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
        try {
          const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
          const val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
          if ((key === 'audienceScope' || key === 'audience_scope') && val !== 'public') {
            fail(
              'disclosure_refused',
              'Access to this index resource was refused by disclosure policy.',
              403,
            );
          }
          if (key.toLowerCase() === 'visibility_rank' && val !== '0') {
            fail(
              'disclosure_refused',
              'Access to this index resource was refused by disclosure policy.',
              403,
            );
          }
        } catch {
          // Malformed percent encoding will be rejected as 400 by the worker.
        }
      }
    }
    const snapshot = options?.snapshot;
    if (snapshot && snapshot.audience !== 'public') {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const baseUrl = snapshot ? this.targetUrl(snapshot) : undefined;
    if (!snapshot || !baseUrl) {
      fail(
        'search_not_supported',
        'This catalog does not have a passage section worker configured.',
        501,
      );
    }
    const snapshotPin =
      typeof snapshot.identity?.catalogSha256 === 'string' &&
      SHA256_HEX_RE.test(snapshot.identity.catalogSha256)
        ? snapshot.identity.catalogSha256
        : undefined;
    const targetUrl = `${baseUrl}/passages/section?url=${encodeURIComponent(rawUrl)}`;
    const { response, text } = await this.requestIndex(
      targetUrl,
      {
        method: 'GET',
        ...(snapshotPin ? { headers: { 'x-ddk-catalog-sha256': snapshotPin } } : {}),
      },
      options?.signal,
      { readConflictBody: true },
    );
    let said: unknown;
    try {
      said = text ? JSON.parse(text) : undefined;
    } catch {
      return broken();
    }
    if (!response.ok) {
      if (isObject(said) && typeof said.code === 'string') {
        const msg =
          typeof said.message === 'string' && said.message
            ? said.message
            : workerErrorFromStatus(response.status)[1];
        if (response.status === 403 && said.code === 'disclosure_refused') {
          fail('disclosure_refused', msg, 403);
        }
        if (response.status === 409 && said.code === 'configuration_changed') {
          fail('configuration_changed', msg, 409);
        }
        if (response.status === 400 && said.code === 'invalid_section_url') {
          fail('invalid_section_url', msg, 400);
        }
      }
      if (response.status === 403) fail(...workerErrorFromStatus(403));
      if (response.status === 409) fail(...workerErrorFromStatus(409));
      if (isObject(said) && 'problem' in said) {
        return fail(
          ...(WORKER_ERROR_REASONS[said.problem as RowProblem['problem']] ??
            WORKER_ERROR_REASONS.broken),
        );
      }
      return fail(...workerErrorFromStatus(response.status));
    }
    if (!isObject(said)) return broken();
    if (isNonPublicAudience(said)) {
      fail('disclosure_refused', 'Access to this index resource was refused.', 403);
    }
    const rawCache = response.headers.get('cache-control')?.trim();
    const cacheControl =
      rawCache === 'public, max-age=3600, immutable'
        ? 'public, max-age=3600, immutable'
        : 'no-store';
    return { payload: said, cacheControl };
  }

  async record(
    recordId: string,
    options?: Parameters<SearchEnginePort['record']>[1],
  ): Promise<Record<string, unknown>> {
    if (options?.snapshot && this.targetUrl(options.snapshot)) this.wordsOnly();
    return this.others.record(recordId, options);
  }

  private wordsOnly(): never {
    return fail(
      'search_not_supported',
      "This catalog's row search finds rows by their words and has nothing else. Read the table to filter or count.",
      501,
    );
  }

  async search(
    request: SereneDbSearchRequestInput,
    options: Options = {},
  ): Promise<Record<string, unknown>> {
    if (isNonPublicAudience(request as unknown as Record<string, unknown>)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const { snapshot, signal } = options;
    if (request.useSuperIndex === true) {
      if (!this.catalogService)
        fail('search_not_supported', 'Title search requires the active catalog list.', 501);
      const { snapshots, explicitCatalogIds, preSkipped } = await loadCrossCatalogSnapshots(
        this.catalogService,
        request.catalogIds ?? 'all',
        signal,
        { ...request },
        { superIndexEnabled: this.hasSuperIndex() },
      );
      const result = await this.searchAll(request, { snapshots, explicitCatalogIds, signal });
      return preSkipped.length ? { ...result, skippedCatalogs: preSkipped } : result;
    }
    if (!snapshot || !this.targetUrl(snapshot)) return this.others.search(request, options);
    const answer = await this.rowsOr(
      request,
      snapshot,
      () => this.others.search(request, options),
      signal,
    );
    return this.withRelated(request, answer, [snapshot], signal);
  }

  /**
   * A catalog's own row search, or the ordinary one when that server fails, stops before it finds a row, or can't
   * filter by date. When the ordinary one has nothing either, the first answer stands. A cursor belongs to the server that gave it.
   */
  private async rowsOr(
    request: SereneDbSearchRequestInput,
    snapshot: SearchSnapshot,
    ordinary: () => Promise<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const own = this.rows(request, snapshot, signal);
    const [first] = await Promise.allSettled([own]);
    signal?.throwIfAborted();
    const stoppedEmpty = (found: Found) =>
      !found.results?.length &&
      Boolean(
        found.skippedCatalogs?.some(
          ({ reason }) => reason === UNREAD || reason.endsWith(`:${CUT_SHORT}`),
        ),
      );
    let failed =
      first.status === 'rejected'
        ? isHttpErrorLike(first.reason) && UNANSWERED.has(first.reason.code)
        : stoppedEmpty(first.value as Found);
    /* An empty later page follows the server that gave page 1, because the two put rows in a different order. */
    if (failed && first.status === 'fulfilled' && Number(request.page ?? 1) > 1) {
      const start = await this.rows({ ...request, page: 1, limit: 1 }, snapshot, signal).catch(
        () => undefined,
      );
      signal?.throwIfAborted();
      failed = Boolean(start && stoppedEmpty(start as Found));
    }
    const refused =
      first.status === 'rejected' &&
      isHttpErrorLike(first.reason) &&
      first.reason.code === 'search_not_supported';
    const dateless = refused && asksForDates(request);
    const unreadable = refused && Boolean(identifierOf(request));
    /* The ordinary search can hide a server that keeps failing, so it is logged. The words asked are left out. */
    if (failed)
      console.warn('row search gave no full answer', {
        catalog: snapshot.id,
        reason:
          first.status === 'rejected' ? first.reason.code : (first.value as Found).skippedCatalogs,
      });
    // A routing file authorizes only the named row worker. The other engine
    // needs catalog source mappings and disclosure paths that it doesn't carry.
    if (
      'fullSnapshot' in snapshot ||
      !(failed || dateless || unreadable) ||
      !this.others.isConfigured() ||
      isSet(request.after)
    )
      return own;
    const second = (await ordinary().catch(() => undefined)) as Found | undefined;
    signal?.throwIfAborted();
    /* An ordinary search that did filter by date may truly find nothing, unless it left a catalog out. */
    const foundNone = dateless && second?.results && !second.skippedCatalogs?.length;
    return second && (second.results?.length || foundNone) ? second : own;
  }

  async searchAll(
    request: SereneDbSearchRequestInput,
    options: Parameters<NonNullable<SearchEnginePort['searchAll']>>[1],
  ): Promise<Record<string, unknown>> {
    if (isNonPublicAudience(request)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const implicit =
      request.catalogIds === 'all' &&
      isImplicitSuperIndexRequest(
        request as unknown as Record<string, unknown>,
        this.hasSuperIndex(),
      ) &&
      options.snapshots.length > 0 &&
      options.snapshots.every((snapshot) => snapshot.audience === 'public');
    if (request.useSuperIndex === true || implicit) {
      try {
        return await this.searchSuperIndex(request, options);
      } catch (error) {
        options.signal?.throwIfAborted();
        if (
          request.useSuperIndex === true ||
          !(
            isHttpErrorLike(error) &&
            (UNANSWERED.has(error.code) || error.code === 'search_not_indexed')
          )
        )
          throw error;
        console.warn('super-index unavailable, falling back to per-catalog search', {
          code: error.code,
        });
      }
    }
    const own = options.snapshots.filter((snapshot) => this.targetUrl(snapshot));
    const rest = options.snapshots.filter((snapshot) => !this.targetUrl(snapshot));
    if (!own.length && this.others.searchAll) return this.others.searchAll(request, options);
    const { limit, page } = checkBasicSearchFields(request);
    const single = own.length === 1 && !rest.length;
    if (!single && isSet(request.after)) {
      fail(
        'invalid_search_request',
        'Cursors (after) can only be used when searching a single catalog.',
      );
    }
    const until = limit * page;
    if (!single && until > limits.pageRows)
      fail(
        'invalid_search_request',
        `A search of several catalogs shows the first ${limits.pageRows} rows. Search one catalog for more.`,
      );
    const part = single ? request : { ...request, limit: until, page: 1 };
    const parts = [
      ...own.map((snapshot) => ({
        ids: [snapshot.id],
        run: () =>
          this.rowsOr(part, snapshot, () => this.ask(part, [snapshot], options), options.signal),
      })),
      ...(rest.length
        ? [{ ids: rest.map(({ id }) => id), run: () => this.ask(part, rest, options) }]
        : []),
    ];
    // Bound concurrent service-binding catalog calls so 6-catalog fanout cannot spike a single 128 MiB isolate.
    const MAX_CONCURRENT_CATALOG_SEARCHES = 3;
    const answers: PromiseSettledResult<Record<string, unknown>>[] = new Array(parts.length);
    let nextPart = 0;
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT_CATALOG_SEARCHES, parts.length) }, async () => {
        while (nextPart < parts.length) {
          const idx = nextPart++;
          try {
            answers[idx] = { status: 'fulfilled', value: await parts[idx]!.run() };
          } catch (reason) {
            answers[idx] = { status: 'rejected', reason };
          }
        }
      }),
    );
    options.signal?.throwIfAborted();
    const failed = answers.flatMap((answer) =>
      answer.status === 'rejected' ? [answer.reason as unknown] : [],
    );
    if (failed.length === answers.length) throw failed[0];
    const found = answers.flatMap((answer) =>
      answer.status === 'fulfilled' ? [answer.value as Found] : [],
    );
    const skippedCatalogs = answers.flatMap((answer, at) =>
      answer.status === 'fulfilled'
        ? ((answer.value as Found).skippedCatalogs ?? [])
        : parts[at]!.ids.map((catalogId) => ({
            catalogId,
            reason: isHttpErrorLike(answer.reason) ? answer.reason.code : 'search_unavailable',
          })),
    );
    const tableNotices = answers.flatMap((answer) =>
      answer.status === 'fulfilled' ? ((answer.value as Found).tableNotices ?? []) : [],
    );
    /* Single-catalog calls stay pre-paginated; multi-catalog merges use unified ranking and anti-crowding. */
    const knowsExact = !failed.length && found.every(({ exactMatch }) => exactMatch !== undefined);
    if (single) {
      const only = found[0]!;
      const exactCount = only.exactMatch && (only.results?.length ?? 0) > 0 ? 1 : 0;
      const onlyRec = only as unknown as Record<string, unknown>;
      const didYouMean =
        onlyRec.didYouMean !== undefined
          ? sanitizeDidYouMean(onlyRec.didYouMean, limits.query)
          : undefined;
      const answer: Record<string, unknown> = {
        results: only.results ?? [],
        hasMore: Boolean(only.hasMore),
        page,
        limit,
        ...(exactCount > 0 || knowsExact ? { exactMatch: exactCount > 0 } : {}),
        ...(only.degraded ? { degraded: true } : {}),
        ...(only.pageLimitReached ? { pageLimitReached: true } : {}),
        ...(didYouMean !== undefined ? { didYouMean } : {}),
        ...extractCoverageCandorResponseFields(onlyRec),
        ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
        ...(tableNotices.length ? { tableNotices } : {}),
      };
      return this.withRelated(request, answer, options.snapshots, options.signal);
    }
    const merged = mergeCrossCatalogResults(
      answers.flatMap((answer, at) => {
        if (answer.status !== 'fulfilled') return [];
        const one = answer.value as Found;
        const partIds = parts[at]!.ids;
        return [
          {
            catalogId: partIds.length === 1 ? partIds[0] : undefined,
            results: one.results ?? [],
            exactMatch: one.exactMatch,
            degraded: one.degraded,
          },
        ];
      }),
      { collapseGroups: request.collapseGroups === true },
    );
    const mergedCandor = mergeCandorFields(found as unknown as Record<string, unknown>[]);
    const firstDidYouMean = found
      .map((item) => (item as unknown as Record<string, unknown>).didYouMean)
      .find((value) => value !== undefined && value !== null);
    const didYouMean =
      firstDidYouMean !== undefined ? sanitizeDidYouMean(firstDidYouMean, limits.query) : undefined;
    const answer: Record<string, unknown> = {
      results: merged.results.slice(until - limit, until),
      hasMore: found.some(({ hasMore }) => hasMore) || merged.results.length > until,
      page,
      limit,
      ...(merged.exactCount > 0 || knowsExact ? { exactMatch: merged.exactCount > 0 } : {}),
      ...(found.some(({ degraded }) => degraded) ? { degraded: true } : {}),
      ...(found.some(({ pageLimitReached }) => pageLimitReached) ? { pageLimitReached: true } : {}),
      ...(didYouMean !== undefined ? { didYouMean } : {}),
      ...mergedCandor,
      ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
      ...(tableNotices.length ? { tableNotices } : {}),
    };
    return this.withRelated(request, answer, options.snapshots, options.signal);
  }

  private async searchSuperIndex(
    request: SereneDbSearchRequestInput,
    options: Parameters<NonNullable<SearchEnginePort['searchAll']>>[1],
  ): Promise<Record<string, unknown>> {
    const url = this.titleIndexUrl(options.snapshots);
    if (!url) fail('search_not_supported', 'No public title index is configured.', 501);
    if (request.search_fields != null)
      fail('invalid_search_request', 'Title search does not support column filters.');
    const identifier = identifierOf(request);
    if (request.filters !== undefined && Object.keys(request.filters).length > 0) {
      const checkedFilters = checkedStringFilters(request.filters);
      const anyGuarded = options.snapshots.some((snap) =>
        request.dataset
          ? datasetRequiresVisibilityRankZero(snap, request.dataset)
          : snap.catalog.datasets.some((d) => datasetRequiresVisibilityRankZero(snap, d.alias)),
      );
      assertAllowedVisibilityFilter(checkedFilters, anyGuarded);
    }
    const defaultMode: 'sparse' | 'hybrid' =
      identifier || request.searchMode === 'literal' || request.searchMode === 'identifier'
        ? 'sparse'
        : 'hybrid';
    const translated = identifier
      ? translateSuperIndexIdentifierRequest(request, identifier, request.dataset)
      : (() => {
          const v2 = translateV2Request(
            {
              ...request,
              mode: request.mode === undefined ? defaultMode : request.mode,
              useSuperIndex: true,
            },
            new Set(['hybrid']),
            request.dataset,
          );
          return { ...v2, requestedLimit: v2.asked.limit };
        })();
    const {
      payload,
      asked: { limit, page },
      requestedLimit,
    } = translated;
    const answer = await this.callPost(url + '/search', payload, options.signal);
    if (
      !isObject(answer) ||
      isNonPublicAudience(answer) ||
      !Array.isArray(answer.rows) ||
      answer.rows.length > requestedLimit ||
      (answer.tables !== undefined &&
        (!Array.isArray(answer.tables) || !answer.tables.every(isTable)))
    )
      broken();
    // Keep pending metadata reads inside this request's I/O context.
    const pending = new Map<SearchSnapshot, Promise<CatalogMetadata | undefined>>();
    const hydrate = (route: SearchSnapshot) => {
      let load = pending.get(route);
      if (!load) {
        load = this.titleMetadata(route, options.signal).catch(() => {
          options.signal?.throwIfAborted();
          return undefined;
        });
        pending.set(route, load);
      }
      return load;
    };
    const cards = await Promise.all(
      answer.rows.map((hit) =>
        disclosedTitle(hit, options.snapshots, answer.tables ?? [], hydrate, request.dataset),
      ),
    );
    const results = cards.filter((card) => card !== undefined);
    const idLower = identifier.toLowerCase();
    const isExactCard = (card: unknown): boolean => {
      if (identifier === '') return false;
      const rank = (card as { rank?: { tier?: number; plane?: string } }).rank;
      if (rank?.tier === 0 && rank.plane === 'exact') return true;
      const pk = (card as { locator?: { primaryKey?: Record<string, unknown> } }).locator
        ?.primaryKey;
      if (!pk) return false;
      const vals = Object.values(pk);
      return vals.length === 1 && String(vals[0]).toLowerCase() === idLower;
    };
    const orderedCards =
      identifier !== ''
        ? [...results.filter(isExactCard), ...results.filter((card) => !isExactCard(card))]
        : results;
    const merged = deduplicateCanonicalMirrors(orderedCards, {
      collapseGroups: request.collapseGroups === true,
      isExact: identifier !== '' ? isExactCard : undefined,
    });
    const superExactMatch = identifier !== '' ? merged.exactCount > 0 : undefined;
    const finalResults = merged.results.slice(0, limit);
    const superDidYouMean =
      answer.didYouMean !== undefined
        ? sanitizeDidYouMean(answer.didYouMean, limits.query)
        : undefined;
    const superAnswer: Record<string, unknown> = {
      results: finalResults,
      page,
      limit,
      // Single-page best-effort dedup preserves exact limit/page passthrough.
      hasMore: answer.more === true || (answer.unread === true && finalResults.length > 0),
      ...(superExactMatch !== undefined ? { exactMatch: superExactMatch } : {}),
      ...(superDidYouMean !== undefined ? { didYouMean: superDidYouMean } : {}),
      ...extractCoverageCandorResponseFields(answer),
      ...(answer.degraded === true || results.length !== answer.rows.length
        ? { degraded: true }
        : {}),
    };
    return this.withRelated(request, superAnswer, options.snapshots, options.signal);
  }

  private async ask(
    request: SereneDbSearchRequestInput,
    snapshots: SearchSnapshot[],
    options: Parameters<NonNullable<SearchEnginePort['searchAll']>>[1],
  ): Promise<Record<string, unknown>> {
    if (!this.others.isConfigured() || !this.others.searchAll)
      return fail(...WORKER_ERROR_REASONS.missing);
    const catalogIds = Array.isArray(request.catalogIds) ? snapshots.map(({ id }) => id) : 'all';
    return this.others.searchAll({ ...request, catalogIds }, { ...options, snapshots });
  }

  private cacheCaps(baseUrl: string, entry: NegotiatedCaps): NegotiatedCaps {
    this.capabilityCache.delete(baseUrl);
    if (this.capabilityCache.size >= MAX_CAPABILITY_ENTRIES) {
      const oldest = this.capabilityCache.keys().next().value;
      if (oldest !== undefined) this.capabilityCache.delete(oldest);
    }
    this.capabilityCache.set(baseUrl, entry);
    return entry;
  }

  private async negotiateCapabilities(
    baseUrl: string,
    signal?: AbortSignal,
  ): Promise<NegotiatedCaps> {
    const cached = this.capabilityCache.get(baseUrl);
    return this.capabilityRefresh.read(
      baseUrl,
      cached,
      cached?.checkedAt,
      LIMITS.manifestRevalidationTtlMs,
      (_, requestSignal) => this.readCapabilities(baseUrl, requestSignal),
      this.waitUntil,
      signal,
    );
  }

  private async readCapabilities(baseUrl: string, signal?: AbortSignal): Promise<NegotiatedCaps> {
    const reply = await this.requestIndex(`${baseUrl}/capabilities`, { method: 'GET' }, signal);
    if (reply.response.status === 404 || reply.response.status === 405) {
      return this.cacheCaps(baseUrl, {
        version: 'v1',
        capabilities: new Set(['sparse']),
        checkedAt: Date.now(),
      });
    }
    const said = workerReply(reply);
    if (isNonPublicAudience(said)) fail('disclosure_refused', 'This search index is private.', 403);
    if (
      isObject(said) &&
      said.schema_version === 'ddk-search-graph-v2' &&
      Array.isArray(said.capabilities) &&
      said.capabilities.every((c) => typeof c === 'string')
    ) {
      return this.cacheCaps(baseUrl, {
        version: 'v2',
        capabilities: new Set(said.capabilities),
        ...(typeof said.catalogSha256 === 'string' && SHA256_HEX_RE.test(said.catalogSha256)
          ? { catalogSha256: said.catalogSha256 }
          : {}),
        checkedAt: Date.now(),
      });
    }
    if (isObject(said) && said.schema_version === 'ddk-row-search-v1') {
      return this.cacheCaps(baseUrl, {
        version: 'v1',
        capabilities: new Set(['sparse']),
        checkedAt: Date.now(),
      });
    }
    // A malformed refresh cannot downgrade a negotiated Worker to a legacy endpoint.
    if (this.capabilityCache.has(baseUrl) || !isObject(said) || 'schema_version' in said) broken();
    // A legacy server can answer GET with its ordinary row response. Never cache it.
    return {
      version: 'v1',
      capabilities: new Set(['sparse']),
      checkedAt: Date.now(),
    };
  }

  private async rows(
    request: SereneDbSearchRequestInput,
    snapshot: SearchSnapshot,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const baseUrl = this.targetUrl(snapshot);
    if (!baseUrl) fail(...WORKER_ERROR_REASONS.missing);
    const dataset = request.dataset ? findDatasetByAliasOrId(snapshot, request.dataset) : undefined;
    if (request.dataset && !dataset) fail(...WORKER_ERROR_REASONS.missing);

    const caps = await this.negotiateCapabilities(baseUrl, signal);
    let rawAnswer: unknown;
    let limit: number;
    let page: number;
    let permittedByPredicates: Set<string> | undefined;
    if (caps.version === 'v2') {
      const translated = translateV2Request(request, caps.capabilities, dataset?.alias);
      const targetGuarded = dataset
        ? datasetRequiresVisibilityRankZero(snapshot, dataset.alias)
        : snapshot.catalog.datasets.some((entry) =>
            datasetRequiresVisibilityRankZero(snapshot, entry.alias),
          );
      assertAllowedVisibilityFilter(translated.filters, targetGuarded);
      if (
        dataset &&
        targetGuarded &&
        caps.capabilities.has('facets') &&
        !translated.filters?.[VISIBILITY_RANK_FIELD]
      ) {
        const nextFilters = {
          ...(translated.filters ?? {}),
          [VISIBILITY_RANK_FIELD]: ['0'],
        };
        translated.filters = nextFilters;
        translated.payload.filters = nextFilters;
      }
      const filterCols = translated.filters ? Object.keys(translated.filters) : [];
      const dateCol =
        typeof translated.dateRange?.field === 'string' && translated.dateRange.field.trim()
          ? translated.dateRange.field.trim()
          : undefined;
      const textCols = searchFieldTextColumns(request.search_fields);
      permittedByPredicates = permittedDatasetsForPredicates(
        snapshot,
        dataset,
        filterCols,
        dateCol,
        textCols,
      );
      ({ limit, page } = translated.asked);
      rawAnswer = await this.callPost(
        `${baseUrl}/search`,
        translated.payload,
        signal,
        /* Not pinned to the catalog: the answer names each table's version, and `isCurrent` checks it. */
      ).catch((error: unknown) => {
        /* A server can offer dates although none of this catalog's indexes holds them. */
        const refused = isHttpErrorLike(error) && error.code === 'search_not_supported';
        if (refused && translated.dateRange) noDates();
        throw error;
      });
    } else {
      const v1 = checkV1Request(request);
      ({ limit, page } = v1.asked);
      rawAnswer = await this.callPost(
        baseUrl,
        {
          query: v1.query,
          limit: v1.limit,
          page: v1.page,
          matching: v1.matching,
          ...(dataset ? { dataset: dataset.alias } : {}),
        },
        signal,
      );
    }

    const answer = checked(rawAnswer, snapshot);
    const catalogId = snapshot.id;
    const tables = answer.tables.filter((table) => !dataset || table.dataset === dataset.alias);
    const shown = new Map(
      tables.flatMap((table) => {
        if (permittedByPredicates && !permittedByPredicates.has(table.dataset)) return [];
        const now = shownTable(snapshot, table);
        return now ? [[table.dataset, { table, ...now }] as const] : [];
      }),
    );
    const skippedCatalogs = tables.flatMap((table): Skipped[] => {
      const reason = !shown.has(table.dataset)
        ? 'hidden_columns'
        : table.live || !isCurrent(snapshot, table)
          ? 'older_index'
          : undefined;
      return reason ? [{ catalogId, reason: `${table.dataset}:${reason}` }] : [];
    });
    const tableNotices = tables.flatMap((table): Skipped[] =>
      shown.has(table.dataset) && 'long' in table && table.long
        ? [{ catalogId, reason: `${table.dataset}:long_rows` }]
        : [],
    );
    const results = answer.rows.flatMap((row) => {
      const from = shown.get(row.dataset);
      if (!from) return [];
      const guardedVisibility = datasetRequiresVisibilityRankZero(
        snapshot,
        row.dataset,
        from.table,
      );
      if (
        !rowPassesVisibilityRankZero(row as unknown as Record<string, unknown>, guardedVisibility)
      ) {
        return [];
      }
      if (row.key.length !== from.table.key.length) broken();
      const searchTable =
        typeof (from.table as RowTable).title === 'string' ? (from.table as RowTable) : undefined;
      const facets = projectDisclosedMap(
        row.facets,
        searchTable ? searchTable.facets : [],
        from.disclosed,
      );
      const metadata = projectDisclosedMap(
        row.metadata,
        searchTable ? searchTable.metadataFields : (from.table as ExactKeyTableMeta).payloadFields,
        from.disclosed,
      );
      const allowH6 =
        from.disclosed === undefined
          ? withheldDatasetColumns(snapshot, from.dataset.id).size === 0
          : isWholeDisclosedDataset(snapshot, from.dataset, from.disclosed);
      const publicationDate =
        allowH6 || Boolean(searchTable?.date)
          ? (sanitizeCardDate(row.date) ?? sanitizeCardDate(row.publication_date))
          : undefined;
      const sourceUrl =
        allowH6 || Boolean(searchTable?.link)
          ? (safeCardUrl(row.link) ?? safeCardUrl(row.source_url))
          : undefined;
      const h6 = allowH6 ? extractH6CardFields(row as unknown as Record<string, unknown>) : {};
      const snippetOut = sanitizeCardSnippet(row.snippet);
      return [
        {
          title: row.title,
          ...(publicationDate ? { publication_date: publicationDate } : {}),
          ...(sourceUrl ? { source_url: sourceUrl } : {}),
          ...h6,
          ...(snippetOut ? { snippet: snippetOut } : {}),
          ...publicRanking(row),
          ...(row.recencyPolicy === 'none' || searchTable?.recencyPolicy === 'none'
            ? { recencyPolicy: 'none' }
            : {}),
          ...(typeof row.score === 'number' ? { score: row.score } : {}),
          ...(facets ? { facets } : {}),
          ...(metadata ? { metadata } : {}),
          locator: {
            catalogId,
            catalogTitle: snapshot.title,
            dataset: row.dataset,
            datasetId: from.dataset.id,
            primaryKey: Object.fromEntries(from.table.key.map((name, at) => [name, row.key[at]!])),
            versionId: from.table.versionId,
          },
        },
      ];
    });
    const identifier = identifierOf(request).toLowerCase();
    /* One part of a longer key, such as a Congress, doesn't name a row. */
    const isExact = ({ locator }: (typeof results)[number]) => {
      const [part, ...more] = Object.values(locator.primaryKey);
      return !more.length && String(part).toLowerCase() === identifier;
    };
    const exactFirst = identifier
      ? [...results.filter(isExact), ...results.filter((row) => !isExact(row))]
      : results;
    const shownRows = identifier ? exactFirst.slice((page - 1) * limit, page * limit) : results;
    const cutShort = (answer.unreadTables ?? []).filter((name) => shown.has(name));
    for (const name of cutShort)
      skippedCatalogs.push({ catalogId, reason: `${name}:${CUT_SHORT}` });
    if (answer.unread && !cutShort.length && !results.length)
      skippedCatalogs.push({ catalogId, reason: UNREAD });
    /* Named here too, because a search of several catalogs has to say which one it was. */
    if (answer.degraded && !cutShort.length)
      skippedCatalogs.push({ catalogId, reason: 'search_interrupted' });
    const exactMatch = results.some(isExact);
    const readAll =
      !answer.more &&
      !answer.unread &&
      !answer.unreadTables?.length &&
      !answer.degraded &&
      skippedCatalogs.length === 0;
    const rawAnswerRec = answer as unknown as Record<string, unknown>;
    const didYouMean =
      rawAnswerRec.didYouMean !== undefined
        ? sanitizeDidYouMean(rawAnswerRec.didYouMean, limits.query)
        : undefined;
    return {
      results: shownRows,
      ...(identifier && (exactMatch || readAll) ? { exactMatch } : {}),
      hasMore:
        (identifier !== '' && results.length > page * limit) ||
        answer.more ||
        ((answer.unread || cutShort.length > 0) && results.length > 0),
      page,
      limit,
      ...(didYouMean !== undefined ? { didYouMean } : {}),
      ...extractCoverageCandorResponseFields(rawAnswerRec),
      ...(answer.nextCursor !== undefined ? { nextCursor: answer.nextCursor } : {}),
      ...(answer.degraded !== undefined ? { degraded: answer.degraded } : {}),
      ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
      ...(tableNotices.length ? { tableNotices } : {}),
    };
  }

  private async titleMetadata(snapshot: SearchSnapshot, signal?: AbortSignal) {
    const full = 'fullSnapshot' in snapshot ? await snapshot.fullSnapshot(signal) : snapshot;
    if (
      full.audience !== 'public' ||
      full.id !== snapshot.id ||
      full.catalog.id !== snapshot.catalog.id ||
      ('fullSnapshot' in snapshot &&
        (full.identity.catalogSha256 !== snapshot.identity.catalogSha256 ||
          full.identity.lockSha256 !== snapshot.identity.lockSha256))
    )
      return;
    const declared = titleOffers(full);
    if (declared) return { ...full, rowSearchTables: declared };
    if (!this.service) return;
    // Public federation documents omit private Worker URLs and their table offers.
    const base = this.targetUrl(snapshot);
    const pin = snapshot.identity?.catalogSha256;
    if (!base || !pin || !SHA256_HEX_RE.test(pin)) return;
    let reply: { searchTables: unknown[]; passageTables: string[] } | undefined;
    try {
      reply = await this.readCapabilitiesTables(base, signal, full);
    } catch (error) {
      signal?.throwIfAborted();
      // 403 disclosure_refused must fail closed. A 409 means the per-catalog search worker
      // lags behind the live release pin; keep the verified full snapshot with no per-catalog
      // table offer so wholly disclosed public datasets still validate against `full` while
      // partial datasets fail closed.
      if (isHttpErrorLike(error) && error.status === 409) {
        return { ...full, rowSearchTables: undefined };
      }
      throw error;
    }
    const rowSearchTables = reply?.searchTables.filter(isTable).filter((table) => {
      if (table.live !== false || !isCurrent(full, table)) return false;
      const shown = shownTable(full, table);
      if (!shown || !shownTable(snapshot, table)) return false;
      const keys = datasetKeyColumns(snapshot, shown.dataset);
      return keys.length === table.key.length && keys.every((key, i) => key === table.key[i]);
    });
    return { ...full, rowSearchTables };
  }

  private async readCapabilitiesTables(
    baseUrl: string,
    signal?: AbortSignal,
    titleFor?: CatalogMetadata,
  ): Promise<{ searchTables: unknown[]; passageTables: string[] } | undefined> {
    const titlePin = titleFor?.identity.catalogSha256;
    let said: unknown;
    try {
      const { response, text } = await fetchIndex(
        this.reach,
        `${baseUrl}/capabilities?tables=${titlePin ? 'titles' : '1'}`,
        { method: 'GET', ...(titlePin ? { headers: { 'x-ddk-catalog-sha256': titlePin } } : {}) },
        signal,
      );
      if (response.status === 403) return fail(...workerErrorFromStatus(403));
      if (response.status === 409) return fail(...workerErrorFromStatus(409));
      if (!response.ok) return undefined;
      said = JSON.parse(text);
    } catch (error) {
      signal?.throwIfAborted();
      if (isHttpErrorLike(error) && (error.status === 403 || error.status === 409)) throw error;
      if (error instanceof Error && error.name === 'TimeoutError') return interrupted();
      return undefined;
    }
    if (
      !isObject(said) ||
      (titleFor &&
        (said.catalog !== titleFor.catalog.id ||
          said.catalogSha256 !== titlePin ||
          isNonPublicAudience(said)))
    )
      return undefined;
    const searchTables =
      isObject(said.tables) && Array.isArray(said.tables.search) ? said.tables.search : [];
    const passageTables =
      isObject(said.planes) && Array.isArray(said.planes.passageTables)
        ? said.planes.passageTables.filter((name): name is string => typeof name === 'string')
        : [];
    return { searchTables, passageTables };
  }

  private async callPost(
    url: string,
    question: unknown,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<unknown> {
    const request: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify(question),
    };
    return workerReply(await this.requestIndex(url, request, signal));
  }

  private async requestIndex(
    url: string,
    request: RequestInit,
    signal?: AbortSignal,
    options?: { readConflictBody?: boolean },
  ) {
    try {
      return await fetchIndex(this.reach, url, request, signal, undefined, options);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'TimeoutError') return interrupted();
      return broken();
    }
  }
}
