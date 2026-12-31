/** Asks a catalog's own row search (`search-server/`), supporting both v1 and v2 capability negotiation. */
import type {
  FoundRow,
  RowAnswer,
  RowProblem,
  RowProblemKind,
  RowTable,
} from '../../search-server/rows';
import { limits, lookup } from '../../search-server/rows';
import { isObject } from '../domain/exact';
import { isRowSearchUrl } from '../lib/offers';
import {
  isNonPublicAudience,
  isValidPassagesBody,
  isValidSearchFields,
  isValidSearchMode,
  validSearchOptions,
  isWithinJsonByteCap,
  SEARCH_QUERY_BYTES_CAP,
  searchFieldTextColumns,
  validateQueryVectorPair,
} from '../lib/search-params';
import { publicRanking, validRanking } from '../lib/search-rank';
import { mergeCrossCatalogResults } from '../lib/unified-merge';
import type {
  CloudflareServiceFetcherLike,
  SearchSnapshot,
  PassagesSearchRequestInput,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from './ports';
import { Revalidation, type WaitUntil } from './revalidation';
import { IndexPins, isCurrent, showsEveryColumn } from './index-match';
import { findDatasetByAliasOrId } from './read-binding';
import { disclosedDatasetColumns, withheldDatasetColumns } from './read-disclosure';
import { fail, isHttpErrorLike, LIMITS } from './shared';
import { fetchIndex, type IndexFetch } from './index-fetch';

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
  'catalogId catalogIds dataset query identifier limit page matching searchMode'.split(' '),
);

const V2_BASE_UNDERSTOOD = new Set(
  'catalogId catalogIds dataset query identifier limit page matching searchMode search_fields audienceScope audience_scope collapseGroups groupCollapseStage useSuperIndex'.split(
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

/** One word of several parts with a digit, such as 119-hr-1. */
const isCode = (text: string) => /^\S+$/.test(text) && lookup(text).split(' ').length > 2;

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
    fail('invalid_search_request', 'searchMode must be "interpreted", "literal", or "identifier".');
  return { query, limit, page, matching };
}

function checkV1Request(request: SereneDbSearchRequestInput) {
  if (asksForDates(request)) noDates();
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

  let mode: 'sparse' | 'hybrid' = 'sparse';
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
  if (request.searchMode === 'literal' || request.searchMode === 'identifier') {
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
    ...(request.searchMode !== undefined ? { searchMode: request.searchMode } : {}),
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

const isTable = (value: unknown): value is RowTable =>
  isObject(value) &&
  texts([value.dataset, value.datasetId, value.versionId, value.title]) &&
  texts(value.key) &&
  texts(value.text) &&
  optional(value.date) &&
  optional(value.link) &&
  optional(value.group_by) &&
  (value.facets === undefined || texts(value.facets)) &&
  (value.metadataFields === undefined || texts(value.metadataFields));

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
  return value as unknown as RowAnswer;
}

/** The table as the catalog has it now, or nothing when it is gone or now hides any indexed, faceted, or metadata column. */
function shownTable(snapshot: SearchSnapshot, table: RowTable) {
  const dataset = snapshot.catalog.datasets.find(({ id }) => id === table.datasetId);
  if (!dataset || dataset.alias !== table.dataset) return undefined;
  const public_ = disclosedDatasetColumns(snapshot, dataset.id, true);
  const used = [
    ...table.key,
    table.title,
    ...table.text,
    ...(table.date ? [table.date] : []),
    ...(table.link ? [table.link] : []),
    ...(table.group_by ? [table.group_by] : []),
    ...(table.facets ?? []),
    ...(table.metadataFields ?? []),
  ];
  return public_ && !used.every((column) => public_.has(column))
    ? undefined
    : { dataset, disclosed: public_ };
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
  ) {}

  isConfigured(): boolean {
    return true;
  }

  private targetUrl(snapshot: SearchSnapshot): string | undefined {
    return resolveWorkerCatalogUrl(snapshot.rowSearchUrl, this.defaultBaseUrl, snapshot.id);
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

    const limit = request.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > limits.pageRows)
      fail('invalid_search_request', `Ask for 1 to ${limits.pageRows} facet values.`);

    const ask = (pin?: string) =>
      this.callPost(
        `${baseUrl}/facets`,
        {
          dataset: dataset.alias,
          ...(request.query ? { query: request.query } : {}),
          ...(filters ? { filters } : {}),
          ...(requestedFacets ? { facets: requestedFacets } : {}),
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
    return {
      schema_version:
        typeof raw.schema_version === 'string' ? raw.schema_version : 'ddk-search-graph-v2',
      catalog: snapshot.catalog.id,
      dataset: dataset.alias,
      ...(typeof raw.totalMatching === 'number' ? { totalMatching: raw.totalMatching } : {}),
      facets: filteredFacets,
      ...(filteredFacetStats ? { facetStats: filteredFacetStats } : {}),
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
    if (isNonPublicAudience(record)) {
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

    const payload = {
      ...record,
      ...(dataset ? { dataset: dataset.alias } : {}),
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
    return raw;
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
    return snapshot && this.targetUrl(snapshot)
      ? this.rowsOr(request, snapshot, () => this.others.search(request, options), signal)
      : this.others.search(request, options);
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
    /* Single-catalog calls stay pre-paginated; multi-catalog merges use unified ranking and anti-crowding. */
    const knowsExact = !failed.length && found.every(({ exactMatch }) => exactMatch !== undefined);
    if (single) {
      const only = found[0]!;
      const exactCount = only.exactMatch && (only.results?.length ?? 0) > 0 ? 1 : 0;
      return {
        results: only.results ?? [],
        hasMore: Boolean(only.hasMore),
        page,
        limit,
        ...(exactCount > 0 || knowsExact ? { exactMatch: exactCount > 0 } : {}),
        ...(only.degraded ? { degraded: true } : {}),
        ...(only.pageLimitReached ? { pageLimitReached: true } : {}),
        ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
      };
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
    );
    return {
      results: merged.results.slice(until - limit, until),
      hasMore: found.some(({ hasMore }) => hasMore) || merged.results.length > until,
      page,
      limit,
      ...(merged.exactCount > 0 || knowsExact ? { exactMatch: merged.exactCount > 0 } : {}),
      ...(found.some(({ degraded }) => degraded) ? { degraded: true } : {}),
      ...(found.some(({ pageLimitReached }) => pageLimitReached) ? { pageLimitReached: true } : {}),
      ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
    };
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
    signal?.throwIfAborted();
    return this.capabilityRefresh.read(
      baseUrl,
      cached,
      cached?.checkedAt,
      LIMITS.manifestRevalidationTtlMs,
      (background) => this.readCapabilities(baseUrl, background ? undefined : signal),
      this.waitUntil,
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

  /**
   * The rows a search finds. Someone who types only a code, such as 119-hr-1, most likely wants the row with that key,
   * so it comes first when there is one. The server ranks by the words 119, hr and 1, which can leave it out.
   */
  private async rows(
    request: SereneDbSearchRequestInput,
    snapshot: SearchSnapshot,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const code = typeof request.query === 'string' ? request.query.trim() : '';
    const until = Number(request.limit ?? 20) * Number(request.page ?? 1);
    if (
      identifierOf(request) ||
      isSet(request.after) ||
      (Object.prototype.hasOwnProperty.call(request, 'queryVector') &&
        request.queryVector !== undefined) ||
      !isCode(code) ||
      !(until <= limits.pageRows)
    )
      return this.rowsFrom(request, snapshot, signal);
    const [words, one] = await Promise.all([
      this.rowsFrom(request, snapshot, signal),
      this.rowsFrom(
        { ...request, query: '', identifier: code, limit: 1, page: 1 },
        snapshot,
        signal,
      ).catch(() => undefined),
    ]);
    const exact = one?.exactMatch ? (one as Found).results[0] : undefined;
    if (!exact) return words;
    const page = Number(request.page ?? 1);
    const all = (
      page === 1
        ? words
        : await this.rowsFrom({ ...request, limit: until, page: 1 }, snapshot, signal)
    ) as Found;
    const place = (row: unknown) => JSON.stringify((row as { locator: unknown }).locator);
    const list = [exact, ...all.results.filter((row) => place(row) !== place(exact))];
    return {
      ...words,
      results: list.slice(until - Number(request.limit ?? 20), until),
      hasMore: all.hasMore || list.length > until,
    };
  }

  private async rowsFrom(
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
          : table.long
            ? 'long_rows'
            : undefined;
      return reason ? [{ catalogId, reason: `${table.dataset}:${reason}` }] : [];
    });
    const results = answer.rows.flatMap((row) => {
      const from = shown.get(row.dataset);
      if (!from) return [];
      if (row.key.length !== from.table.key.length) broken();
      const facets = projectDisclosedMap(row.facets, from.table.facets, from.disclosed);
      const metadata = projectDisclosedMap(row.metadata, from.table.metadataFields, from.disclosed);
      return [
        {
          title: row.title,
          ...(row.date ? { publication_date: row.date } : {}),
          ...(row.link ? { source_url: row.link } : {}),
          ...(row.snippet ? { snippet: row.snippet } : {}),
          ...publicRanking(row),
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
      skippedCatalogs.every(({ reason }) => reason.endsWith(':long_rows'));
    return {
      results: shownRows,
      ...(identifier && (exactMatch || readAll) ? { exactMatch } : {}),
      hasMore:
        (identifier !== '' && results.length > page * limit) ||
        answer.more ||
        ((answer.unread || cutShort.length > 0) && results.length > 0),
      page,
      limit,
      ...(answer.nextCursor !== undefined ? { nextCursor: answer.nextCursor } : {}),
      ...(answer.degraded !== undefined ? { degraded: answer.degraded } : {}),
      ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
    };
  }

  private async readCapabilitiesTables(
    baseUrl: string,
    signal?: AbortSignal,
  ): Promise<{ searchTables: unknown[]; passageTables: string[] } | undefined> {
    let said: unknown;
    try {
      const { response, text } = await fetchIndex(
        this.reach,
        `${baseUrl}/capabilities?tables=1`,
        { method: 'GET' },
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
    if (!isObject(said)) return undefined;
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

  private async requestIndex(url: string, request: RequestInit, signal?: AbortSignal) {
    try {
      return await fetchIndex(this.reach, url, request, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'TimeoutError') return interrupted();
      return broken();
    }
  }
}
