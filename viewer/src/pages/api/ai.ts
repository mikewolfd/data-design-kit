import type { APIRoute } from 'astro';
import { madeShort } from '../../../style-guide/src/data/made';
import { search } from '../../../style-guide/src/data/search';
import type { ReadRequest, ReadResult } from '../../domain/types';
import {
  catalogText,
  datasetText,
  rowHitsOnPage,
  searchText,
  startText,
  type Asked,
  type RowsRead,
} from '../../lib/screens/assistant';
import type { Entry } from '../../lib/screens/compact';
import type { DatasetView } from '../../lib/screens/dataset-view';
import { kindOf, sampleOf, typedColumns, typedValue } from '../../lib/screens/find';
import { columnWords } from '../../lib/screens/names';
import { columnsIn, endOf, isRefused, openRows } from '../../lib/screens/read';
import type { Row } from '../../lib/screens/rows';
import { resolveRequestContainer } from '../../server/container';
import { rowsMentioning } from '../../server/cross-catalog';
import { withApi } from '../../server/http';
import { datasetPage } from '../../server/page';
import type { CatalogServicePort } from '../../server/ports';
import { compactById, loadAtlas } from '../../server/screens';
import { boundedText, fail } from '../../server/shared';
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

/** Settles with the signal, for readers that don't watch it themselves. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, failed) => {
    const stop = () => failed(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(done, failed).finally(() => signal.removeEventListener('abort', stop));
  });
}

const plain = (text: string) =>
  new Response(`${text}\n`, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });

async function rowsOf(
  service: CatalogServicePort,
  view: DatasetView,
  request: ReadRequest,
  late: AbortSignal,
  also?: string,
): Promise<{ read: RowsRead; rows: Row[] }> {
  const known = view.columns.map(({ name, label, type }) => ({ name, label, type }));
  try {
    const { result } = await openRows(
      async (wanted) => (await until(service.read(wanted, { signal: late }), late)) as ReadResult,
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

/** Asks for one exact value. The first rows say what kind of value the column holds, which a catalog can get wrong. */
async function lookUp(
  service: CatalogServicePort,
  view: DatasetView & { read: ReadRequest },
  asked: Asked,
  late: AbortSignal,
): Promise<RowsRead> {
  if (!view.structured)
    return { problem: 'this catalog can’t look up one value across a whole dataset.' };
  const label = view.columns.find((column) => column.name === asked.column) ?? {
    name: asked.column,
    label: columnWords(asked.column),
    type: '',
  };
  const { rows } = await rowsOf(service, view, view.read, late, asked.column);
  /* These rows were not matched against the value, so they are never the answer. */
  if (late.aborted) return { problem: tookTooLong };
  const kind = kindOf(label, rows);
  if (!kind)
    return { problem: 'this column holds lists, groups or bytes, which can’t be looked up.' };
  const typed = typedValue(kind, asked.value);
  if ('wrong' in typed) return { problem: `nothing was looked up. ${typed.wrong}` };
  const filters = [{ column: asked.column, op: 'eq' as const, value: typed.value }];
  return (await rowsOf(service, view, { ...view.read, filters }, late, asked.column)).read;
}

/** The site as plain text, for assistants that can open a link but not run a page's scripts or call an API. */
export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const get = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const catalog = get('catalog');
    const query = get('q');
    const container = await resolveRequestContainer(locals);
    if (catalog && get('dataset')) {
      const page = await datasetPage(locals, url);
      if ('status' in page)
        fail(
          page.status === 404 ? 'dataset_not_found' : 'catalog_unavailable',
          `${page.title}. ${page.says}`,
          page.status,
        );
      const { view } = page;
      const column = get('column');
      const value = url.searchParams.get('value') ?? undefined;
      if ((column === undefined) !== (value === undefined))
        fail('invalid_request', 'To look up a value, give both column and value.');
      const asked = column !== undefined && value !== undefined ? { column, value } : undefined;
      if (asked) {
        boundedText(asked.column, 'column');
        boundedText(asked.value, 'value');
      }
      const service = container.catalogService;
      const late = AbortSignal.timeout(patienceMs);
      const first = view.read && !asked ? await rowsOf(service, view, view.read, late) : undefined;
      const read =
        view.read && asked
          ? await lookUp(service, { ...view, read: view.read }, asked, late)
          : first?.read;
      /* The example is a value that is really there. */
      const [sample] =
        first && view.structured
          ? typedColumns(view.columns, first.rows).flatMap(({ name }) => {
              const text = sampleOf(name, first.rows);
              return text && text.length <= 40 ? [{ column: name, value: text }] : [];
            })
          : [];
      return plain(
        datasetText(url.origin, view, {
          own: await compactById(container, view.place.catalog),
          ...(read ? { read } : {}),
          ...(asked ? { asked } : {}),
          ...(sample ? { sample } : {}),
        }),
      );
    }
    if (catalog && !query) {
      const from = Number(get('from') ?? '0');
      if (!Number.isSafeInteger(from) || from < 0)
        fail('invalid_request', 'from must be a whole number, 0 or more.');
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
    const found = search(entries, query).map((match) => match.entry as Entry);
    const rows = await rowsMentioning(
      container.catalogService,
      container.searchEngine,
      { query, limit: rowHitsOnPage, ...(catalog ? { catalog } : {}) },
      request.signal,
    );
    return plain(
      searchText(url.origin, query, found, {
        looked: entries.length,
        silent: atlas.silent,
        rows,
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
