/** Opens a page of rows, asking for fewer rows or columns when the page would be too large. */
import type { ReadRequest, ReadResult } from '../../domain/types';
import { exactEqual } from '../../domain/exact';
import { apart, columnWords, type ColumnUse } from './names';
import { sortedRows } from './sorting';
import type { Linked } from './named';
import { few } from '../../../style-guide/src/data/opening';
import {
  beginsNewest,
  cell,
  frontOf,
  manyDays,
  newestColumn,
  openingColumns,
  type End,
  type Front,
  type Row,
  type RowColumn,
} from './rows';

export type Ask = (request: ReadRequest) => Promise<ReadResult>;
/** `counts` is set for a column that counts something: the publisher's note on what, or nothing if there is none. */
export type Label = { name: string; label: string; type: string; counts?: string } & ColumnUse;
/** What the catalog says about a table before it is opened. */
export type Table = {
  known: Label[];
  /** Whether its reader can be asked for some columns and not others. */
  structured: boolean;
  /** Set where a wide table should open with its most telling columns, at the price of one more small question. */
  telling?: boolean;
  /** Set where the whole table is small enough to sort, so it can open with its newest rows. */
  sortable?: boolean;
  /** Set where the rows that match a search can be sorted while someone waits. */
  sortsFound?: boolean;
  /** The columns that lead to named things in other tables. */
  linked?: Linked;
  /** Set where the page asked for only the columns it shows, so none is dropped. */
  every?: boolean;
};

class RowsError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RowsError';
  }
}

const sizes = [100, 25, 5];
const least = sizes.at(-1)!;
/** Above this many columns, only the first few are opened and the rest wait until someone wants them. */
const many = 60;
/** The most columns one question may name. */
const most = 256;
const pageTooLarge = /^(result_budget|column_budget|browser_budget)$/;
/** One answer was too large to send, so fewer rows or columns may fit. */
export const isPageTooLarge = (error: unknown): boolean => pageTooLarge.test(codeOf(error));
const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
/** Asking again will not help, because it is the size of the values, or of the file, that stops them. */
export const isTooLarge = (error: unknown): boolean =>
  pageTooLarge.test(codeOf(error)) || /^(file_budget|remote_budget)$/.test(codeOf(error));
/** The site is already sorting a large table for someone else. */
export const isBusy = (error: unknown): boolean => codeOf(error) === 'sort_busy';
/** How long a sort waits for its turn, and how often it asks. */
const turn = 10_000;
const every = 1000;
/**
 * Asks for a sort until the site is free to do it. The large sort in the way is often this page's own: when someone
 * presses a second heading, the site can take a few seconds to notice that the first sort isn't wanted any more. Any
 * other quick failure is tried once more. A slow one is not, because it would only be as slow again.
 */
export const askInTurn =
  (ask: Ask, signal: AbortSignal): Ask =>
  async (request) => {
    const start = Date.now();
    for (let tries = 1; ; tries++)
      try {
        return await ask(request);
      } catch (error) {
        const waited = Date.now() - start;
        const again = isBusy(error)
          ? waited < turn
          : tries === 1 && waited < turn / 2 && !isTooLarge(error) && !isRefused(error);
        if (signal.aborted || !again) throw error;
        await new Promise((done) => setTimeout(done, every));
        if (signal.aborted) throw error;
      }
  };
/** The reader turned the question down, so it looked at nothing and asking again will not help. */
export const isRefused = (error: unknown): boolean =>
  /^(refused|native_scope_refused|disclosure_refused|disclosure_withheld|invalid_filter|invalid_parameters|unknown_column)$/.test(
    codeOf(error),
  );

/** The most one answer may hold, as the reader counts it, with room for what surrounds the rows. */
const roomBytes = 480 * 1024;
/** How many bytes a row takes in each column, where a reader that found the page too large says so. */
const bytesOf = (error: unknown): Map<string, number> | undefined => {
  const data = isPageTooLarge(error) && (error as { data?: { columnBytes?: unknown } }).data;
  const sizes = data && data.columnBytes;
  return sizes && typeof sizes === 'object'
    ? new Map(Object.entries(sizes).filter(([, bytes]) => Number.isFinite(bytes)))
    : undefined;
};
const total = (bytes: Iterable<number>) => [...bytes].reduce((sum, size) => sum + size, 0);

/** A page of rows, and the page size that worked so the next page can ask for the same. */
export async function readRows(
  ask: Ask,
  request: ReadRequest,
  start = sizes[0]!,
): Promise<{ result: ReadResult; limit: number }> {
  let fits = Infinity;
  for (const limit of sizes.filter((size) => size <= start)) {
    if (limit > fits) continue;
    try {
      const result = await ask({ ...request, limit, refuseLarge: true });
      /* Several rows matched where one was expected, and none was sent. That is not the same as no match. */
      if (result.outcome === 'ambiguous')
        throw new RowsError(
          'ambiguous',
          result.reason ?? 'More than one row came back where one was expected.',
        );
      if (result.status === 'ok' && Array.isArray(result.rows)) return { result, limit };
      throw new RowsError(
        result.error?.code ?? (result.status === 'refused' ? 'refused' : 'no_rows'),
        result.error?.message ?? result.reason ?? 'The rows were not returned.',
      );
    } catch (error) {
      /* A search or a sort that read all it may would only read the same again for a smaller page. */
      const spent = codeOf(error) === 'remote_budget' && Boolean(request.filters ?? request.sort);
      if (!isTooLarge(error) || spent || limit === least) throw error;
      /* The reader said how large a row is, so pages that can't fit are not asked for. */
      const row = total(bytesOf(error)?.values() ?? []);
      if (row) fits = Math.min(fits, roomBytes / row);
      if (fits < least) throw error;
    }
  }
  throw new RowsError('no_rows', 'The rows were not returned.');
}

/** Puts a column beside the first one, where it is seen, unless it is already there. */
export const beside = (names: string[], column: string) =>
  names.includes(column) ? names : [...names.slice(0, 1), column, ...names.slice(1)];

/**
 * The columns to open a very wide table with. A few rows say which ones; without them, the first in the file.
 * The rows come from the whole table, because the few that match a search can't show what tells rows apart.
 */
async function tellingColumns(
  ask: Ask,
  { filters: _, sort: __, ...request }: ReadRequest,
  known: Label[],
): Promise<string[]> {
  const names = known.map((column) => column.name);
  const slow = new Promise<undefined>((done) => setTimeout(done, 4000));
  const some = await Promise.race([readRows(ask, request, 25).catch(() => undefined), slow]);
  if (!some?.result.rows.length) return names.slice(0, few);
  const arrived = new Set(some.result.columns);
  return openingColumns(
    some.result.rows,
    known.filter((column) => arrived.has(column.name)),
    few,
  );
}

/**
 * Leaves out the largest columns until a few rows fit, going by the sizes the reader gave. Nothing comes back
 * when it gave none, or when they turn out not to help.
 */
async function withoutLarge(
  columns: string[],
  error: unknown,
  open: (left: string[], large: string[]) => Promise<Opened>,
): Promise<Opened | undefined> {
  let left = columns;
  for (let tries = 0; tries < 3; tries++) {
    const bytes = bytesOf(error);
    if (!bytes) return undefined;
    const size = (name: string) => bytes.get(name) ?? 0;
    const largest = [...left].sort((a, b) => size(b) - size(a));
    let row = total(left.map(size));
    const dropped = new Set<string>();
    for (const name of largest) {
      if (row * least <= roomBytes) break;
      dropped.add(name);
      row -= size(name);
    }
    left = left.filter((name) => !dropped.has(name));
    if (!dropped.size || !left.length) return undefined;
    try {
      return await open(
        left,
        columns.filter((name) => !left.includes(name)),
      );
    } catch (again) {
      if (!isPageTooLarge(again)) throw again;
      error = again;
    }
  }
  return undefined;
}

/** Tries smaller and smaller groups of columns until the ones that are too large stand alone. */
async function sortBySize(
  ask: Ask,
  request: ReadRequest,
  columns: string[],
): Promise<{ fits: string[]; large: string[] }> {
  const halves = (names: string[]) => {
    const middle = Math.ceil(names.length / 2);
    return [names.slice(0, middle), names.slice(middle)].filter((half) => half.length);
  };
  const fits = new Set<string>();
  const large: string[] = [];
  const queue = halves(columns);
  /* A table where nearly everything is too large is not worth a hundred questions. */
  for (let asked = 0; queue.length && asked < 40; asked += 2) {
    await Promise.all(
      queue.splice(0, 2).map(async (names) => {
        try {
          await readRows(ask, { ...request, columns: names }, least);
          for (const name of names) fits.add(name);
        } catch (error) {
          /* A read that ran out says nothing about the size of any one column. */
          if (!isTooLarge(error) || codeOf(error) === 'remote_budget') throw error;
          if (names.length === 1) large.push(names[0]!);
          else queue.push(...halves(names));
        }
      }),
    );
  }
  return { fits: columns.filter((name) => fits.has(name)), large };
}

export type Opened = {
  result: ReadResult;
  limit: number;
  /** The columns that were asked for. Left out when the reader was asked for all of them. */
  asked?: string[];
  /** Columns left out because even a few of their values are too large. */
  large: string[];
  /** The date these rows are sorted by, newest first. */
  newest?: RowColumn;
  /** A date they could be sorted by, if someone is willing to wait for it. For a search, one that couldn't be used in time. */
  later?: RowColumn;
};

/**
 * A page of rows from any table. `onto` says what the pages before it asked for. Without it, a very wide
 * table opens with its first columns, and a column whose values are too large is left out and named.
 */
export async function openRows(
  ask: Ask,
  request: ReadRequest,
  { known, structured, telling }: Table,
  onto?: { asked?: string[]; limit: number; rows: number; order?: ReadResult['rowOrder'] },
  /** What the page already knows: the columns it opened before, and one that must be among them. */
  { before, also }: { before?: string[]; also?: string } = {},
): Promise<Opened> {
  const askable = structured
    ? known.filter((column) => column.name && column.name.length <= 128)
    : [];
  const names = askable.map((column) => column.name);
  const first = onto
    ? onto.asked
    : (before ??
      (names.length <= many
        ? undefined
        : telling
          ? await tellingColumns(ask, request, askable)
          : names.slice(0, few)));
  const asked = first && also && !onto ? beside(first, also).slice(0, most) : first;
  const opened = async (wanted: ReadRequest, large: string[]): Promise<Opened> => ({
    ...(await readRows(ask, wanted, onto?.limit)),
    ...(wanted.columns ? { asked: wanted.columns } : {}),
    large,
  });
  try {
    return await opened(asked ? { ...request, columns: asked } : request, []);
  } catch (error) {
    /* The catalog listed a column that the file does not have. The file itself decides. */
    if (asked && !onto && codeOf(error) === 'unknown_column') return opened(request, []);
    const columns = asked ?? names.slice(0, many);
    if (!pageTooLarge.test(codeOf(error)) || !columns.length) throw error;
    /* A cursor belongs to the exact columns it was made for, so these questions count from the first row. */
    const { cursor: _, ...rest } = request;
    const from = { ...rest, ...(onto ? { offset: onto.rows } : {}) };
    const light = await withoutLarge(columns, error, (left, large) =>
      opened({ ...from, columns: left }, large),
    );
    if (light) {
      if (onto && light.result.rowOrder !== onto.order) throw error;
      return light;
    }
    const sorted = await sortBySize(ask, from, columns);
    for (let left = sorted.fits; left.length; left = left.slice(0, Math.floor(left.length / 2)))
      try {
        const fewer = await opened({ ...from, columns: left }, sorted.large);
        /* Some readers keep one order for whole rows and another for chosen columns. Going on would repeat and miss rows. */
        if (onto && fewer.result.rowOrder !== onto.order) throw error;
        return fewer;
      } catch (again) {
        if (again === error || !isTooLarge(again)) throw again;
      }
    throw error;
  }
}

/** Dates kept as text are read as dates, because "September 9, 2025" comes after "December 20, 2026" in the alphabet. */
export const newestFirst = (request: ReadRequest, { name, type }: RowColumn): ReadRequest => ({
  ...request,
  sort: [
    {
      column: name,
      direction: 'desc',
      ...(/^(date|timestamp)/i.test(type) ? {} : { as: 'date' as const }),
    },
  ],
});

/**
 * How long a page waits for its newest rows, and how long when someone asked for them. Only tables that sort
 * quickly get here, so this is for a reader in trouble. A shorter wait would show other rows from one visit to the next.
 */
const usual = 8000;
const patience = 15_000;

/**
 * A table's own first page: its newest rows where it has a date and is small enough to sort, and otherwise its
 * rows in the source's order. Its size decides which, so a link shows the same rows each time. Both are asked for at
 * once, so a sort that fails costs no second wait.
 */
export async function openNewest(
  ask: Ask,
  request: ReadRequest,
  table: Table,
  {
    before,
    wanted,
  }: { before?: string[]; /** The date someone asked to sort by. */ wanted?: RowColumn } = {},
): Promise<Opened> {
  const sortable =
    table.structured && table.sortable && !request.sort && !request.filters && !request.cursor;
  const guess = sortable ? (wanted ?? newestColumn(table.known)) : undefined;
  /* A very wide table chooses its columns once, for both questions. */
  const askable = table.known.filter((column) => column.name && column.name.length <= 128);
  const columns =
    before ??
    (guess && table.telling && askable.length > many
      ? await tellingColumns(ask, request, askable)
      : undefined);
  const kept = columns ? { before: columns } : {};
  const plain = openRows(ask, request, table, undefined, kept);
  let refused = false;
  const later = (opened: Opened): Opened => {
    const found = sortable
      ? newestColumn(columnsIn(opened.result, table.known), opened.result.rows)
      : undefined;
    const worth =
      found &&
      !(refused && found.name === guess?.name) &&
      (endOf(opened.result) !== 'whole' || manyDays(opened.result.rows, found.name));
    return worth ? { ...opened, later: found } : opened;
  };
  if (!guess) return later(await plain);

  const sorted = openRows(ask, newestFirst(request, guess), table, undefined, {
    ...kept,
    also: guess.name,
  }).then(
    async (opened): Promise<Opened | undefined> => {
      const { rows } = opened.result;
      /* Rows that all share one day are the newest only if the table holds another day. */
      const other = async () => {
        const rest = await plain.catch(() => undefined);
        return manyDays([...rows, ...(rest?.result.rows ?? [])], guess.name);
      };
      if (beginsNewest(rows, guess.name) && (manyDays(rows, guess.name) || (await other())))
        return { ...opened, newest: guess };
      refused = true;
      return undefined;
    },
    () => undefined,
  );
  const slow = new Promise<undefined>((done) =>
    setTimeout(() => done(undefined), wanted ? patience : usual),
  );
  return (await Promise.race([sorted, slow])) ?? later(await plain);
}

/** How long a search waits for its matches to be put in order. */
const search = 10_000;

/**
 * The rows that match a search, newest first where they have a date. The first ones found in the file can be years
 * old, and nothing on the page would say so. When sorting fails or takes too long, the ones found first are shown.
 */
export async function openFound(
  ask: Ask,
  request: ReadRequest,
  table: Table,
  known: { before?: string[]; also?: string } = {},
): Promise<Opened> {
  const found = await openRows(ask, request, table, undefined, known);
  const { result, asked, limit } = found;
  if (!table.structured || !table.sortsFound || result.rows.length < 2) return found;
  /* A reader that ran out of time once would only do so again. */
  if (result.outcome === 'incomplete') return found;
  const date = newestColumn(columnsIn(result, table.known), result.rows);
  if (!date || (endOf(result) === 'whole' && !manyDays(result.rows, date.name))) return found;
  /* Every match is here with all of its columns, so nothing has to be read again to put them in order. */
  if (endOf(result) === 'whole' && !asked) {
    const rows = sortedRows(result.rows, { column: date, kind: 'date', down: true });
    return beginsNewest(rows, date.name)
      ? { ...found, result: { ...result, rows, rowOrder: 'query-result' }, newest: date }
      : found;
  }
  const sorted = readRows(
    ask,
    { ...newestFirst(request, date), ...(asked ? { columns: asked } : {}) },
    limit,
  ).catch(() => undefined);
  const slow = new Promise<undefined>((done) => setTimeout(() => done(undefined), search));
  const newest = await Promise.race([sorted, slow]);
  if (!newest) return { ...found, later: date };
  const { rows } = newest.result;
  return beginsNewest(rows, date.name) && manyDays([...rows, ...result.rows], date.name)
    ? { ...found, ...newest, newest: date }
    : found;
}

/**
 * The first `rows` rows again, with these columns. Every value of a row comes from one answer. Not every reader
 * promises the same order twice, so columns from two answers are never put together by position.
 */
export async function reopenRows(
  ask: Ask,
  request: ReadRequest,
  columns: string[],
  rows: number,
): Promise<{ rows: ReadResult['rows']; limit: number }> {
  const found: ReadResult['rows'] = [];
  let size = sizes[0]!;
  while (found.length < rows) {
    const { result, limit } = await readRows(
      ask,
      { ...request, columns, offset: found.length },
      size,
    );
    if (!result.rows.length)
      throw new RowsError('no_rows', 'The table ended before the rows already open.');
    found.push(...result.rows);
    size = limit;
  }
  return { rows: found.slice(0, rows), limit: size };
}

/**
 * One open row with all its columns, and only if it is the row on screen. It comes from one answer, unless the
 * reader keeps chosen columns in a stated order of their own and there are more than one question may name. Then
 * each answer has to hold every value on screen.
 */
export async function readWhole(
  ask: Ask,
  request: ReadRequest,
  row: Row,
  {
    offset,
    seen,
    missing,
    all,
    order,
  }: {
    offset: number;
    seen: string[];
    missing: string[];
    all: boolean;
    order?: ReadResult['rowOrder'];
  },
): Promise<Row> {
  const one = async (columns?: string[]) => {
    const result = await ask({ ...request, ...(columns ? { columns } : {}), offset, limit: 1 });
    const whole = result.rows?.[0];
    if (result.status !== 'ok' || !whole)
      throw new RowsError('no_rows', result.error?.message ?? 'The row was not returned.');
    return { result, whole };
  };
  const same = (whole: Row) => seen.every((name) => exactEqual(cell(whole, name), cell(row, name)));
  if (all) {
    const { result, whole } = await one();
    if (same(whole)) return whole;
    /* A reader that says it answered in another order is asked again the way the table was. */
    if (!order || result.rowOrder === order)
      throw new RowsError('row_moved', 'The source answered with a different row.');
  }
  const room = most - seen.length;
  if (missing.length > room && (!all || room < 1))
    throw new RowsError('column_budget', 'The row has more columns than one answer can hold.');
  const found: Row = Object.create(null);
  for (let at = 0; at === 0 || at < missing.length; at += room) {
    const { whole } = await one([...seen, ...missing.slice(at, at + room)]);
    if (!same(whole)) throw new RowsError('row_moved', 'The source answered with a different row.');
    Object.assign(found, whole);
  }
  return found;
}

/** The columns a page of rows really has, with the catalog's names where it lists them. */
export function columnsIn(result: Pick<ReadResult, 'columns'>, known: Label[]): RowColumn[] {
  const said = new Map(known.map((column) => [column.name, column]));
  return apart(
    result.columns.map((name) => {
      const column = said.get(name);
      return {
        name,
        label: column?.label ?? columnWords(name),
        type: column?.type ?? '',
        ...(column?.counts === undefined ? {} : { counts: column.counts }),
        ...(column?.time === undefined ? {} : { time: column.time }),
        ...(column?.notAmount ? { notAmount: true } : {}),
      };
    }),
  );
}

/** Whether a page of rows is the last one. Only a reader that says so can make a table whole. */
export function endOf(result: ReadResult, before = 0): End {
  const seen = before + result.rows.length;
  if (result.nextCursor || result.hasMore === true || result.continuation === 'more') return 'more';
  if (result.total !== undefined && result.total > seen) return 'more';
  if (result.continuation === 'unknown') return 'unknown';
  return result.continuation === 'complete' ||
    result.hasMore === false ||
    result.total !== undefined
    ? 'whole'
    : 'unknown';
}

/** The words for columns that were left out, or nothing when none were. */
export function largeWords(labels: string[]): string | undefined {
  if (!labels.length) return undefined;
  const named = labels.slice(0, 3).map((label) => `“${label}”`);
  const rest = labels.length - named.length;
  const all = rest ? [...named, `${rest} more`] : named;
  const said = all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all[0];
  return labels.length === 1
    ? `${said} is left out because its values are too large to show here.`
    : `${said} are left out because their values are too large to show here.`;
}

export async function readFront(ask: Ask, request: ReadRequest, table: Table): Promise<Front> {
  const { result, large, newest } = await openNewest(ask, request, table);
  const labels = new Map(table.known.map((column) => [column.name, column.label]));
  return {
    ...frontOf(
      result.rows,
      columnsIn(result, table.known),
      endOf(result),
      result.total,
      table.every,
      newest,
      table.linked,
    ),
    ...(!newest && !request.sort && result.rowOrder === 'source-row' ? { filed: true } : {}),
    ...(large.length ? { large: large.map((name) => labels.get(name) ?? name) } : {}),
  };
}

/** The words for columns of long made codes, or nothing when there are none. */
export function codeWords(labels: string[]): string | undefined {
  if (!labels.length) return undefined;
  const said =
    labels.length === 1
      ? `“${labels[0]}” is`
      : `${labels.length} columns, such as “${labels[0]}”, are`;
  return `${said} hidden because ${labels.length === 1 ? 'it holds' : 'they hold'} only long codes made for computers.`;
}
