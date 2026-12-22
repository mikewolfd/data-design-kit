/** Reads a page of rows the way a person would: which column to draw, which to filter by, and how to say a value. */
import { exactObjectField, isExactNumber } from '../../domain/exact';
import type { ExactObject } from '../../domain/types';
import { formatExactValue } from '../../domain/exact';

export type RowColumn = { name: string; label: string; type: string };
export type Row = ExactObject;
/** After the rows in hand: more are known to follow, none do, or the reader did not say. */
export type End = 'more' | 'whole' | 'unknown';

export const cell = (row: Row, column: string): unknown => exactObjectField(row, column);

/** Blank has several meanings and they are never merged. */
export function blankWords(value: unknown): string | undefined {
  if (value === undefined) return 'Not in this row';
  if (value === null) return 'No value';
  if (value === '') return 'Empty text';
  if (Array.isArray(value) && value.length === 0) return 'Empty list';
  return undefined;
}

/** The exact value as text. Numbers keep every digit the publisher wrote. */
export function valueText(value: unknown): string {
  const blank = blankWords(value);
  if (blank) return blank;
  if (isExactNumber(value)) return value.$number;
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  if (typeof value === 'object') return formatExactValue(value);
  return String(value);
}

/** One line for a table cell. Lists and groups say how much they hold. */
export function cellText(value: unknown): string {
  if (Array.isArray(value) && value.length) {
    if (value.every((item) => typeof item === 'string')) return value.join(', ');
    return `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
  }
  if (value && typeof value === 'object' && !isExactNumber(value)) return 'Group of values';
  return valueText(value);
}

const dayShort = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
/** Dates without a time are easier to read as words. The open row keeps the exact value. */
export const shownText = (value: unknown): string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && drawnTime(value) !== undefined
    ? dayShort.format(drawnTime(value)!)
    : cellText(value);

/** For drawing only. The page always prints the exact text. */
export function drawnNumber(value: unknown): number | undefined {
  const number = isExactNumber(value)
    ? Number(value.$number)
    : typeof value === 'number'
      ? value
      : undefined;
  return number !== undefined && Number.isFinite(number) ? number : undefined;
}

export function drawnTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}.*)?$/.test(value))
    return undefined;
  const time = Date.parse(
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value)
      ? `${value.replace(' ', 'T')}Z`
      : value.replace(' ', 'T'),
  );
  return Number.isNaN(time) ? undefined : time;
}

/** Codes, positions and years are numbers nobody measures, so they are never drawn as amounts. */
const notMeasured =
  /(^|[_\s.-])(id|ids|key|code|number|num|no|year|yr|month|day|zip|fips|lat|lon|lng|latitude|longitude|index|idx|rank|row|page|version|district|congress|session|phone|cik|ein|uei|duns|sha256|hash)$/i;

const share = (rows: Row[], test: (row: Row) => boolean) =>
  rows.length ? rows.filter(test).length / rows.length : 0;

export function dateColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  const found = columns.filter(
    (column) => share(rows, (row) => drawnTime(cell(row, column.name)) !== undefined) >= 0.8,
  );
  const varied = found.filter(
    (column) => new Set(rows.map((row) => String(cell(row, column.name)).slice(0, 10))).size > 2,
  );
  /* The date something happened says more than the date a file was handled. */
  const handled =
    /(updated|modified|created|retrieved|fetched|loaded|ingest|scraped|extracted|captured|checked|synced)/i;
  return varied.find((column) => !handled.test(column.name)) ?? varied[0];
}

export function amountColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  return columns.find((column) => {
    if (notMeasured.test(column.name.replace(/([a-z])([A-Z])/g, '$1_$2'))) return false;
    const numbers = rows.flatMap((row) => drawnNumber(cell(row, column.name)) ?? []);
    return numbers.length >= rows.length * 0.6 && new Set(numbers).size > 2;
  });
}

const textual = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** The column that names a row best: words that differ from row to row. */
export function nameColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  const scored = columns.flatMap((column, at) => {
    const values = rows.map((row) => cell(row, column.name)).filter(textual);
    if (
      values.length < rows.length * 0.7 ||
      values.some((value) => drawnTime(value) !== undefined || /^https?:\/\//.test(value))
    )
      return [];
    const varied = new Set(values).size / values.length;
    const spaced = values.filter((value) => /\s/.test(value)).length / values.length;
    const long = values.reduce((sum, value) => sum + value.length, 0) / values.length;
    const said = /(^|_)(title|name|subject|headline|label|question|description|summary)$/i.test(
      column.name,
    )
      ? 1.5
      : 0;
    const coded = /(^|_)(id|key|code|hash|sha256|url|uri|uuid)$/i.test(column.name) ? -1 : 0;
    return [{ column, score: varied + spaced + said + coded - (long > 220 ? 1 : 0) - at / 1000 }];
  });
  return scored.sort((a, b) => b.score - a.score)[0]?.column;
}

export type Tally = { value: string; count: number };
export function tally(rows: Row[], column: string): Tally[] {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const said = cellText(cell(row, column));
    totals.set(said, (totals.get(said) ?? 0) + 1);
  }
  return [...totals]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

export function kindColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  return columns.find((column) => {
    const kinds = tally(rows, column.name);
    const said = share(
      rows,
      (row) => textual(cell(row, column.name)) || typeof cell(row, column.name) === 'boolean',
    );
    return said >= 0.6 && kinds.length >= 2 && kinds.length <= Math.min(12, rows.length * 0.6);
  });
}

export type Mark = { row: number; amount: number; against?: number; time?: number };

/** Two counts that are a yes and a no can share one picture, one above the line and one below. */
const yesNo = [
  /^(yeas?|yes|ayes?|for|in[ _]favou?r|approve)$/i,
  /^(nays?|noe?s?|against|oppose[ds]?|disapprove)$/i,
] as const;
const bare = (name: string) => name.replace(/[_ ]?(votes?|counts?|totals?)$/i, '');

function againstColumn(
  rows: Row[],
  amount: RowColumn,
  columns: RowColumn[],
): RowColumn | undefined {
  if (!yesNo[0].test(bare(amount.name))) return undefined;
  const other = columns.find((column) => yesNo[1].test(bare(column.name)));
  return other && share(rows, (row) => (drawnNumber(cell(row, other.name)) ?? -1) >= 0) >= 0.6
    ? other
    : undefined;
}

/** What a page of rows can honestly show. Rows over time, rows from least to most, how many of each kind, or just the rows. */
export type Picture =
  | {
      kind: 'time';
      date: RowColumn;
      amount: RowColumn;
      against?: RowColumn;
      marks: Mark[];
      left: number;
    }
  | { kind: 'ranked'; amount: RowColumn; against?: RowColumn; marks: Mark[]; left: number }
  | { kind: 'kinds'; column: RowColumn; tallies: Tally[] }
  | { kind: 'rows' };

export function pictureOf(rows: Row[], columns: RowColumn[]): Picture {
  if (rows.length < 3) return { kind: 'rows' };
  const amount = amountColumn(rows, columns);
  if (amount) {
    const date = dateColumn(rows, columns);
    const against = againstColumn(rows, amount, columns);
    const all = rows.flatMap((row, at): Mark[] => {
      const drawn = drawnNumber(cell(row, amount.name));
      if (drawn === undefined) return [];
      const time = date ? drawnTime(cell(row, date.name)) : undefined;
      const other = against ? drawnNumber(cell(row, against.name)) : undefined;
      if ((date && time === undefined) || (against && other === undefined)) return [];
      return [
        {
          row: at,
          amount: drawn,
          ...(other === undefined ? {} : { against: other }),
          ...(time === undefined ? {} : { time }),
        },
      ];
    });
    const left = rows.length - all.length;
    const drawn = { amount, ...(against ? { against } : {}), left };
    return date
      ? {
          kind: 'time',
          date,
          ...drawn,
          marks: all.sort((a, b) => a.time! - b.time! || a.row - b.row),
        }
      : {
          kind: 'ranked',
          ...drawn,
          marks: all.sort((a, b) => a.amount - b.amount || a.row - b.row),
        };
  }
  const column = kindColumn(rows, columns);
  return column ? { kind: 'kinds', column, tallies: tally(rows, column.name) } : { kind: 'rows' };
}

/** A few columns worth showing first: a name, a date, an amount and a kind, then whatever comes next. */
export function firstColumns(rows: Row[], columns: RowColumn[], room = 6): string[] {
  const filled = columns.filter(
    (column) => share(rows, (row) => blankWords(cell(row, column.name)) === undefined) > 0.2,
  );
  const chosen = [
    nameColumn(rows, filled),
    dateColumn(rows, filled),
    kindColumn(rows, filled),
    amountColumn(rows, filled),
  ].flatMap((column) => (column ? [column.name] : []));
  const rest = (filled.length ? filled : columns).map((column) => column.name);
  return [...new Set([...chosen, ...rest])].slice(0, room);
}

/** What a page's front needs: its picture and the few columns it names. A phone is never sent the rest. */
export type Front = {
  picture: Picture;
  columns: RowColumn[];
  name?: string;
  rows: Row[];
  total?: number;
  end: End;
};

const clipped = (value: unknown): unknown =>
  typeof value === 'string' && value.length > 400 ? `${value.slice(0, 400)}…` : value;

export function frontOf(rows: Row[], columns: RowColumn[], end: End, total?: number): Front {
  const picture = pictureOf(rows, columns);
  const name = nameColumn(rows, columns)?.name;
  const drawn =
    picture.kind === 'time'
      ? [picture.date, picture.amount, picture.against]
      : picture.kind === 'ranked'
        ? [picture.amount, picture.against]
        : picture.kind === 'kinds'
          ? [picture.column]
          : [];
  /* A yes and a no read as one fact, so they sit side by side. */
  const pair = 'against' in picture && picture.against ? picture : undefined;
  const first = firstColumns(rows, columns).flatMap((item) =>
    item === pair?.amount.name ? [item, pair.against!.name] : [item],
  );
  const wanted = [
    ...new Set([...first, ...drawn.flatMap((column) => (column ? [column.name] : []))]),
  ];
  return {
    picture,
    end,
    ...(name ? { name } : {}),
    ...(total === undefined ? {} : { total }),
    columns: wanted.flatMap((item) => columns.find((column) => column.name === item) ?? []),
    rows: rows.map((row) =>
      Object.fromEntries(wanted.map((item) => [item, clipped(cell(row, item))])),
    ) as Row[],
  };
}

/** `exact` is set when a publisher's own value names the bar, so a server can be asked for the same rows. */
export type Bin = {
  key: string;
  label: string;
  count: number;
  test: (value: unknown) => boolean;
  exact?: string | boolean;
};
export type Filter = {
  column: RowColumn;
  shape: 'bars' | 'list';
  bins: Bin[];
  low: string;
  high: string;
};

const short = (value: number) =>
  Number(value.toPrecision(3)).toLocaleString('en-US', { maximumFractionDigits: 6 });
const monthName = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

function amountBins(rows: Row[], column: RowColumn): Filter | undefined {
  const numbers = rows.flatMap((row) => drawnNumber(cell(row, column.name)) ?? []);
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  if (!(high > low)) return undefined;
  const wide = (high - low) / 10;
  const at = (number: number) => Math.min(9, Math.floor((number - low) / wide));
  const bins = Array.from({ length: 10 }, (_, index): Bin => ({
    key: String(index),
    label: `${short(low + wide * index)} to ${short(low + wide * (index + 1))}`,
    count: numbers.filter((number) => at(number) === index).length,
    test: (value) => {
      const number = drawnNumber(value);
      return number !== undefined && at(number) === index;
    },
  }));
  return { column, shape: 'bars', bins, low: short(low), high: short(high) };
}

function dateBins(rows: Row[], column: RowColumn): Filter | undefined {
  const times = rows.flatMap((row) => drawnTime(cell(row, column.name)) ?? []);
  const from = new Date(Math.min(...times));
  const to = new Date(Math.max(...times));
  const months =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth() + 1;
  const step = Math.ceil(months / 12);
  if (months < 2) return undefined;
  const at = (time: number) => {
    const date = new Date(time);
    return Math.floor(
      ((date.getUTCFullYear() - from.getUTCFullYear()) * 12 +
        date.getUTCMonth() -
        from.getUTCMonth()) /
        step,
    );
  };
  const month = (index: number) =>
    monthName.format(new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + index, 1)));
  const bins = Array.from({ length: Math.ceil(months / step) }, (_, index): Bin => ({
    key: String(index),
    label:
      step === 1
        ? month(index)
        : `${month(index * step)} to ${month(Math.min(months, (index + 1) * step) - 1)}`,
    count: times.filter((time) => at(time) === index).length,
    test: (value) => {
      const time = drawnTime(value);
      return time !== undefined && at(time) === index;
    },
  }));
  return { column, shape: 'bars', bins, low: month(0), high: month(months - 1) };
}

/** Up to four columns that split the loaded rows usefully. Every filter is also a small chart. */
export function filtersOf(rows: Row[], columns: RowColumn[], room = 4): Filter[] {
  if (rows.length < 5) return [];
  const amount = amountColumn(rows, columns);
  const date = dateColumn(rows, columns);
  const kinds = columns.filter(
    (column) => column !== amount && column !== date && kindColumn(rows, [column]),
  );
  return [
    amount && amountBins(rows, amount),
    date && dateBins(rows, date),
    ...kinds.map((column): Filter => ({
      column,
      shape: 'list',
      low: '',
      high: '',
      bins: tally(rows, column.name).map(({ value, count }) => {
        const exact = rows
          .map((row) => cell(row, column.name))
          .find((item) => cellText(item) === value);
        const plain = (typeof exact === 'string' && exact !== '') || typeof exact === 'boolean';
        return {
          key: value,
          label: value,
          count,
          test: (item) => cellText(item) === value,
          ...(plain ? { exact } : {}),
        };
      }),
    })),
  ]
    .filter((filter): filter is Filter => Boolean(filter))
    .slice(0, room);
}
