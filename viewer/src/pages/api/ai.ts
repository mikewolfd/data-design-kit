import type { APIRoute } from 'astro';
import { madeShort } from '../../../style-guide/src/data/made';
import { search } from '../../../style-guide/src/data/search';
import type { QueryResult, ReadRequest, ReadResult } from '../../domain/types';
import {
  catalogText,
  datasetText,
  moreColumnsText,
  rowHitsOnPage,
  searchText,
  sqlRowsOnPage,
  startText,
  workedText,
  type Asked,
  type RowsRead,
} from '../../lib/screens/assistant';
import { plainQuestions, readyMade } from '../../lib/screens/ask';
import { closest } from '../../lib/screens/closest';
import { countedIn } from '../../lib/screens/counts';
import type { DatasetView } from '../../lib/screens/dataset-view';
import {
  holdsText,
  kindOf,
  sampleOf,
  typedColumns,
  typedPart,
  typedValue,
} from '../../lib/screens/find';
import { columnWords } from '../../lib/screens/names';
import { columnsIn, endOf, isRefused, openRows } from '../../lib/screens/read';
import type { Row } from '../../lib/screens/rows';
import { lookouts } from '../../lib/screens/subjects';
import { resolveRequestContainer } from '../../server/container';
import { rowsMentioning, until } from '../../server/cross-catalog';
import { withApi } from '../../server/http';
import { answerPages, tablesOf } from '../../server/answer-page';
import { closeInMeaning } from '../../server/meaning';
import { datasetPage } from '../../server/page';
import type { CatalogServicePort } from '../../server/ports';
import { inferSqlDatasetBindings } from '../../server/read-binding';
import { tablesWithPerson } from '../../server/people';
import { compactById, loadAtlas, snapshotWhenFree } from '../../server/screens';
import { boundedText, fail, LIMITS } from '../../server/shared';
import { configuredViewerTheme } from '../../server/theme';

/** Few enough to read in a chat, whatever the table holds. */
const rowsOnPage = 20;

/**
 * Assistants give up on a page that takes too long and learn nothing. Claude's web fetch gave up on one that
 * took 16 seconds. A value that is really there, among 27 million rows, took 7 with everything else on the page.
 */
const patienceMs = 8_000;
const tookTooLong =
  'reading took too long and was stopped before everything was checked. This does not mean there are none.';
/** The reader ran out of time or of what it may read. */
const ranOut = (error: unknown) =>
  !!error &&
  typeof error === 'object' &&
  (('name' in error && error.name === 'TimeoutError') ||
    ('code' in error && /^(remote_budget|read_interrupted|deadline)$/.test(String(error.code))));

const plain = (text: string) =>
  new Response(`${text}\n`, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });

/** Ends the wait for rows, and says when it will, so a reader can answer with what it has before then. */
type Late = AbortSignal & { by: number };

async function rowsOf(
  service: CatalogServicePort,
  view: DatasetView,
  request: ReadRequest,
  late: Late,
  also?: string,
): Promise<{ read: RowsRead; rows: Row[] }> {
  const known = view.columns.map(({ name, label, type }) => ({ name, label, type }));
  try {
    const { result } = await openRows(
      async (wanted) =>
        (await until(
          service.read(wanted, { signal: late, withinMs: Math.max(1, late.by - Date.now()) }),
          late,
        )) as ReadResult,
      request,
      { known, structured: view.structured },
      undefined,
      also ? { also } : {},
    );
    const rows = result.rows.slice(0, rowsOnPage);
    const stopped = result.outcome === 'incomplete';
    return {
      rows: result.rows,
      read: {
        rows,
        columns: columnsIn(result, known),
        left: Math.max(0, known.length - result.columns.length),
        all: !stopped && endOf(result) === 'whole' && rows.length === result.rows.length,
        stopped,
        ...(result.total === undefined ? {} : { total: result.total }),
      },
    };
  } catch (error) {
    return {
      rows: [],
      read: {
        problem: isRefused(error)
          ? 'the reader refused this request, so nothing was looked at.'
          : late.aborted || ranOut(error)
            ? tookTooLong
            : 'they did not open. Try again shortly. This does not mean there are none.',
      },
    };
  }
}

/** Asks for one exact value, or for text anywhere in a column. The first rows say what kind of value the column holds, which a catalog can get wrong. */
async function lookUp(
  service: CatalogServicePort,
  view: DatasetView & { read: ReadRequest },
  asked: Asked,
  late: Late,
): Promise<{ read: RowsRead; looser?: boolean }> {
  const problem = (says: string) => ({ read: { problem: says } });
  if (!view.structured)
    return problem('this catalog can’t look up one value across a whole dataset.');
  if (asked.part && !view.sortsAll)
    return problem(
      'this dataset is too large to look for part of a value, so nothing was looked up. Use value= with the exact value.',
    );
  const label = view.columns.find((column) => column.name === asked.column) ?? {
    name: asked.column,
    label: columnWords(asked.column),
    type: '',
  };
  const { rows } = await rowsOf(service, view, view.read, late, asked.column);
  /* These rows were not matched against the value, so they are never the answer. */
  if (late.aborted) return problem(tookTooLong);
  const kind = kindOf(label, rows);
  if (!kind) return problem('this column holds lists, groups or bytes, which can’t be looked up.');
  const text = holdsText(label, rows);
  if (asked.part && !text)
    return problem('this column doesn’t hold text. Use value= with the exact value.');
  const typed = asked.part ? typedPart(asked.value) : typedValue(kind, asked.value);
  if ('wrong' in typed) return problem(`nothing was looked up. ${typed.wrong}`);
  const filters = [
    {
      column: asked.column,
      op: asked.part ? ('contains' as const) : ('eq' as const),
      value: typed.value,
    },
  ];
  const { read } = await rowsOf(service, view, { ...view.read, filters }, late, asked.column);
  const none = 'rows' in read && !read.rows.length && read.all;
  return { read, looser: none && !asked.part && text && view.sortsAll };
}

/** Runs SQL over the datasets of one catalog that it names. */
async function workOut(
  service: CatalogServicePort,
  origin: string,
  catalogId: string,
  sql: string,
) {
  const snapshot = await service.snapshot(catalogId);
  const bindings = inferSqlDatasetBindings(snapshot, sql);
  if (!Object.keys(bindings).length)
    fail(
      'invalid_binding',
      'Name a dataset of this catalog after FROM, by the name in its address and in double quotes.',
    );
  const { catalogSha256 } = snapshot.identity;
  const result = (await service.sql({
    catalogId,
    catalogSha256,
    bindings,
    sql,
    limit: sqlRowsOnPage,
  })) as QueryResult;
  if (result.status !== 'ok') fail('not_open', result.reason ?? 'This can’t be worked out.', 422);
  const { rows, columns, hasMore } = result;
  const pages = answerPages(origin, snapshot, sql, bindings);
  const counted = countedIn(tablesOf(origin, snapshot, bindings), { sql, columns });
  return { sql, rows, columns, more: hasMore === true, counted, ...pages };
}

/** How many to skip in a list too long for one page. */
function startOf(from = '0'): number {
  const start = Number(from);
  if (!Number.isSafeInteger(start) || start < 0)
    fail('invalid_request', 'from must be a whole number, 0 or more.');
  return start;
}

/** The site as plain text, for assistants that can open a link but not run a page's scripts or call an API. */
export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const get = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const catalog = get('catalog');
    const query = get('q');
    const container = await resolveRequestContainer(locals);
    const sql = get('sql');
    if (sql) {
      if (!catalog) fail('invalid_request', 'Add catalog to say which catalog the SQL reads.');
      boundedText(sql, 'sql');
      const worked = await workOut(container.catalogService, url.origin, catalog, sql);
      return plain(workedText(url.origin, catalog, worked));
    }
    if (catalog && get('dataset')) {
      const page = await datasetPage(locals, url);
      if ('status' in page)
        fail(
          page.status === 404 ? 'dataset_not_found' : 'catalog_unavailable',
          `${page.title}. ${page.says}`,
          page.status,
        );
      const { view } = page;
      const start = startOf(get('from'));
      if (start) return plain(moreColumnsText(url.origin, view, start));
      const column = get('column');
      const inside = url.searchParams.get('contains')?.trim() || undefined;
      const value = url.searchParams.get('value') ?? inside;
      if ((column === undefined) !== (value === undefined))
        fail(
          'invalid_request',
          'To look up a value, give both column and value, or column and contains.',
        );
      if (inside && url.searchParams.has('value'))
        fail('invalid_request', 'Give value or contains, not both.');
      const asked =
        column !== undefined && value !== undefined
          ? { column, value, ...(inside ? { part: true } : {}) }
          : undefined;
      if (asked) {
        boundedText(asked.column, 'column');
        boundedText(asked.value, 'value');
      }
      const service = container.catalogService;
      const late: Late = Object.assign(AbortSignal.timeout(patienceMs), {
        by: Date.now() + patienceMs,
      });
      const first = view.read && !asked ? await rowsOf(service, view, view.read, late) : undefined;
      const { read, looser } =
        view.read && asked
          ? await lookUp(service, { ...view, read: view.read }, asked, late)
          : { read: first?.read };
      /* The example is a value that is really there. */
      const [sample] =
        first && view.structured
          ? typedColumns(view.columns, first.rows).flatMap(({ name }) => {
              const text = sampleOf(name, first.rows);
              return text && text.length <= 40 ? [{ column: name, value: text }] : [];
            })
          : [];
      const { capabilities } = page.snapshot;
      const sqlHere = capabilities.sql === true || capabilities.assistantSql === true;
      const plainly = sqlHere ? plainQuestions(page.snapshot, view) : undefined;
      return plain(
        datasetText(url.origin, view, {
          sql: sqlHere,
          /* The SQL page knows a table only by the name in its address. */
          ...(plainly && plainly.table === view.place.dataset ? { ready: readyMade(plainly) } : {}),
          own: await compactById(container, view.place.catalog),
          ...(read ? { read } : {}),
          ...(asked ? { asked } : {}),
          ...(looser ? { looser } : {}),
          ...(sample ? { sample } : {}),
        }),
      );
    }
    if (catalog && !query) {
      const from = startOf(get('from'));
      return plain(catalogText(url.origin, await compactById(container, catalog), from));
    }
    const atlas = await loadAtlas(locals);
    if (atlas.unlisted)
      fail('catalog_unavailable', 'The list of catalogs did not open. Nothing was searched.', 503);
    if (!query) {
      const { brand } = await configuredViewerTheme(locals);
      return plain(startText(url.origin, brand.name, atlas.catalogs, atlas.silent));
    }
    boundedText(query, 'q');
    const entries = [...atlas.entries.values()].filter(
      (entry) => !catalog || entry.id.startsWith(`${catalog}/`),
    );
    const found = search(entries, query);
    const { meaning } = container;
    const [rows, meant, having] = await Promise.all([
      rowsMentioning(
        container.catalogService,
        container.searchEngine,
        { query, limit: rowHitsOnPage, ...(catalog ? { catalog } : {}) },
        request.signal,
      ),
      /* The words still say something when the model doesn't answer. */
      meaning && !found.length && query.length <= LIMITS.meaningQuery
        ? closeInMeaning(meaning, entries, query).catch(() => [])
        : [],
      tablesWithPerson(
        query,
        entries,
        {
          snapshot: (id) => snapshotWhenFree(container.catalogService, id),
          read: (wanted, options) => container.catalogService.read(wanted, options),
        },
        atlas.picks.subjects,
      ),
    ]);
    return plain(
      searchText(url.origin, query, found, {
        looked: entries.length,
        silent: atlas.silent,
        rows,
        elsewhere: lookouts(query, entries, atlas.picks.subjects, having),
        ...(found.length ? {} : { close: closest(entries, query, meant) }),
        titles: new Map([
          ...atlas.catalogs.map(({ id, title }) => [id, title] as const),
          /* A row found by search says as much about who made it as its dataset does in a list. */
          ...entries.map((entry) => {
            const made = madeShort(entry);
            return [entry.id, made ? `${entry.title} (${made})` : entry.title] as const;
          }),
        ]),
      }),
    );
  });
