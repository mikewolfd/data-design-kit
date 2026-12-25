/** Asks a catalog's own row search (`search-server/`). Catalogs without one keep the site's other search. */
import type { FoundRow, RowAnswer, RowProblem, RowTable } from '../../search-server/rows';
import { inTurn, limits } from '../../search-server/rows';
import { isObject } from '../domain/exact';
import type { CatalogSnapshot } from '../domain/types';
import type {
  CloudflareServiceFetcherLike,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from './ports';
import { findDatasetByAliasOrId, resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetColumns } from './read-disclosure';
import { fail, isHttpErrorLike, LIMITS, readBoundedBody } from './shared';

type Skipped = { catalogId: string; reason: string };
type Found = { results: unknown[]; hasMore: boolean; skippedCatalogs?: Skipped[] };
type Options = NonNullable<Parameters<SearchEnginePort['search']>[1]>;

const reasons: Record<RowProblem['problem'], [code: string, message: string, status: number]> = {
  question: ['invalid_search_request', 'The row search did not take these words.', 400],
  missing: ['search_not_indexed', 'The row search has no index for this.', 404],
  broken: ['search_unavailable', 'The row search failed. Try again shortly.', 503],
};
const broken = () => fail(...reasons.broken);

/** What this search understands. Anything else is refused, because leaving it out would give a wrong answer. */
const understood = new Set(
  'catalogId catalogIds dataset query identifier limit page matching searchMode'.split(' '),
);
const isSet = (value: unknown) =>
  value !== undefined &&
  value !== null &&
  value !== '' &&
  !(typeof value === 'object' && Object.keys(value).length === 0);

function asked(request: SereneDbSearchRequestInput) {
  const extra = Object.entries(request).filter(
    ([name, value]) => !understood.has(name) && isSet(value) && value !== 'ranked',
  );
  if (extra.length)
    fail(
      'invalid_search_request',
      `This catalog's row search takes only words, a dataset and a page. Leave out ${extra.map(([name]) => name).join(', ')}.`,
    );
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
  return { query, limit, page, matching };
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
  optional(value.link);

const isRow = (value: unknown): value is FoundRow =>
  isObject(value) &&
  texts([value.dataset, value.title]) &&
  Array.isArray(value.key) &&
  value.key.every((part) => typeof part === 'string' || Number.isSafeInteger(part)) &&
  optional(value.date) &&
  optional(value.link) &&
  (value.snippet === undefined ||
    (isObject(value.snippet) &&
      typeof value.snippet.text === 'string' &&
      Array.isArray(value.snippet.spans)));

function checked(value: unknown, snapshot: CatalogSnapshot): RowAnswer {
  if (
    !isObject(value) ||
    value.catalog !== snapshot.catalog.id ||
    !Array.isArray(value.tables) ||
    !value.tables.every(isTable) ||
    !Array.isArray(value.rows) ||
    !value.rows.every(isRow)
  )
    broken();
  return value as unknown as RowAnswer;
}

/** The table as the catalog has it now, or nothing when it is gone or now hides a column the index shows. */
function shownTable(snapshot: CatalogSnapshot, table: RowTable) {
  const dataset = snapshot.catalog.datasets.find(({ id }) => id === table.datasetId);
  if (!dataset || dataset.alias !== table.dataset) return undefined;
  const public_ = disclosedDatasetColumns(snapshot, dataset.id, true);
  const used = [
    ...table.key,
    table.title,
    ...table.text,
    table.date ?? [],
    table.link ?? [],
  ].flat();
  return public_ && !used.every((column) => public_.has(column)) ? undefined : dataset;
}

function isCurrent(snapshot: CatalogSnapshot, { datasetId, versionId }: RowTable): boolean {
  try {
    return (
      resolveCatalogDatasetBinding(snapshot, { datasetRef: datasetId }).versionId === versionId
    );
  } catch {
    return false;
  }
}

export class RowSearch implements SearchEnginePort {
  constructor(
    private readonly others: SearchEnginePort,
    /** Reaches the row search without a public address. One Worker can't call another's workers.dev address. */
    private readonly service?: CloudflareServiceFetcherLike,
    private readonly fetchImpl: typeof fetch = (...request) => fetch(...request),
  ) {}

  isConfigured(): boolean {
    return true;
  }

  catalogs: SearchEnginePort['catalogs'] = (...request) => this.others.catalogs(...request);

  async scopedCatalogMeta(
    snapshot: CatalogSnapshot,
    options?: Parameters<NonNullable<SearchEnginePort['scopedCatalogMeta']>>[1],
  ): Promise<Record<string, unknown>> {
    if (snapshot.rowSearchUrl) this.wordsOnly();
    if (!this.others.scopedCatalogMeta)
      return fail('search_error', 'Search catalog metadata is unavailable.', 501);
    return this.others.scopedCatalogMeta(snapshot, options);
  }

  async facets(
    request: SereneDbSearchRequestInput,
    options?: Options,
  ): Promise<Record<string, unknown>> {
    if (options?.snapshot?.rowSearchUrl) this.wordsOnly();
    return this.others.facets(request, options);
  }

  async record(
    recordId: string,
    options?: Parameters<SearchEnginePort['record']>[1],
  ): Promise<Record<string, unknown>> {
    if (options?.snapshot?.rowSearchUrl) this.wordsOnly();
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
    const { snapshot, signal } = options;
    return snapshot?.rowSearchUrl
      ? this.rows(request, snapshot, signal)
      : this.others.search(request, options);
  }

  async searchAll(
    request: SereneDbSearchRequestInput,
    options: Parameters<NonNullable<SearchEnginePort['searchAll']>>[1],
  ): Promise<Record<string, unknown>> {
    const own = options.snapshots.filter(({ rowSearchUrl }) => rowSearchUrl);
    const rest = options.snapshots.filter(({ rowSearchUrl }) => !rowSearchUrl);
    if (!own.length && this.others.searchAll) return this.others.searchAll(request, options);
    const { limit, page } = asked(request);
    const single = own.length === 1 && !rest.length;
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
        work: this.rows(part, snapshot, options.signal),
      })),
      ...(rest.length
        ? [{ ids: rest.map(({ id }) => id), work: this.ask(part, rest, options) }]
        : []),
    ];
    const answers = await Promise.allSettled(parts.map(({ work }) => work));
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
    const results = inTurn(found.map((one) => one.results));
    return {
      results: single ? results : results.slice(until - limit, until),
      hasMore: found.some(({ hasMore }) => hasMore) || (!single && results.length > until),
      page,
      limit,
      ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
    };
  }

  private async ask(
    request: SereneDbSearchRequestInput,
    snapshots: CatalogSnapshot[],
    options: Parameters<NonNullable<SearchEnginePort['searchAll']>>[1],
  ): Promise<Record<string, unknown>> {
    if (!this.others.isConfigured() || !this.others.searchAll) return fail(...reasons.missing);
    const catalogIds = Array.isArray(request.catalogIds) ? snapshots.map(({ id }) => id) : 'all';
    return this.others.searchAll({ ...request, catalogIds }, { ...options, snapshots });
  }

  private async rows(
    request: SereneDbSearchRequestInput,
    snapshot: CatalogSnapshot,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { query, limit, page, matching } = asked(request);
    const dataset = request.dataset ? findDatasetByAliasOrId(snapshot, request.dataset) : undefined;
    if (request.dataset && !dataset) fail(...reasons.missing);
    const answer = checked(
      await this.call(
        snapshot.rowSearchUrl!,
        { query, limit, page, matching, ...(dataset ? { dataset: dataset.alias } : {}) },
        signal,
      ),
      snapshot,
    );

    const catalogId = snapshot.id;
    const tables = answer.tables.filter((table) => !dataset || table.dataset === dataset.alias);
    const shown = new Map(
      tables.flatMap((table) => {
        const now = shownTable(snapshot, table);
        return now ? [[table.dataset, { table, id: now.id }] as const] : [];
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
      return [
        {
          title: row.title,
          ...(row.date ? { publication_date: row.date } : {}),
          ...(row.link ? { source_url: row.link } : {}),
          ...(row.snippet ? { snippet: row.snippet } : {}),
          locator: {
            catalogId,
            catalogTitle: snapshot.title,
            dataset: row.dataset,
            datasetId: from.id,
            primaryKey: Object.fromEntries(from.table.key.map((name, at) => [name, row.key[at]!])),
            versionId: from.table.versionId,
          },
        },
      ];
    });
    if (answer.unread && !results.length)
      skippedCatalogs.push({ catalogId, reason: 'similar_rows_unread' });
    return {
      results,
      hasMore: answer.more || (answer.unread && results.length > 0),
      page,
      limit,
      ...(skippedCatalogs.length ? { skippedCatalogs } : {}),
    };
  }

  private async call(url: string, question: unknown, signal?: AbortSignal): Promise<unknown> {
    const late = AbortSignal.timeout(LIMITS.rowSearchMs);
    const request = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(question),
      signal: signal ? AbortSignal.any([signal, late]) : late,
    };
    let said: unknown;
    try {
      const response = await (this.service
        ? this.service.fetch(url, request)
        : this.fetchImpl(url, request));
      const bytes = await readBoundedBody(response.body, limits.answerBytes, request.signal);
      said = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      signal?.throwIfAborted();
      return broken();
    }
    if (isObject(said) && 'problem' in said)
      return fail(...(reasons[said.problem as RowProblem['problem']] ?? reasons.broken));
    return said;
  }
}
