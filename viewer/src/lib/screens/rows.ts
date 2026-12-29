/** Reads a page of rows the way a person would: which column to draw, which to filter by, and how to say a value. */
import {
  canonicalNumber,
  decodeExactBinary,
  exactObjectEntries,
  exactObjectField,
  exactStringify,
  formatExactValue,
  isExactNumber,
  isNonFinite,
  isObject,
  parseExactData,
} from '../../domain/exact';
import {
  dateText,
  exactDateDays,
  textTime,
  timestampText,
  timestampTick,
} from '../../domain/temporal';
import type { ExactObject } from '../../domain/types';
import type { Linked } from './named';
import { codeWord, few } from '../../../style-guide/src/data/opening';
import { columnWords } from '../../../style-guide/src/data/words';
import { isHash, traceName } from './hashes';
import type { ColumnUse } from './names';

export { lower } from './names';
export type RowColumn = {
  name: string;
  label: string;
  type: string;
  /** What the column counts, when it holds a count. */
  counts?: string;
} & ColumnUse;
export type Row = ExactObject;
/** After the rows in hand: more are known to follow, none do, or the reader did not say. */
export type End = 'more' | 'whole' | 'unknown';

export const cell = (row: Row, column: string): unknown => exactObjectField(row, column);

/** Text that prints as nothing is named, so it never looks like a missing value. */
const unseen = /^[\s\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]+$/u;
const unseenNames: Record<string, string> = {
  ' ': 'space',
  '\t': 'tab',
  '\n': 'line break',
  '\r': 'carriage return',
  '\u00A0': 'no-break space',
};
function unseenWords(text: string): string {
  const runs = text.match(/(.)\1*/gsu) ?? [];
  const said = runs.slice(0, 4).map((run) => {
    const [mark] = run as unknown as [string];
    const name =
      unseenNames[mark] ??
      `invisible character U+${mark.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
    const times = run.length / mark.length;
    return `${times} ${name}${times === 1 || name.includes('U+') ? '' : 's'}`;
  });
  return `Only ${said.join(', ')}${runs.length > 4 ? ` and more, ${text.length} characters in all` : ''}`;
}

/** Blank has several meanings and they are never merged. */
export function blankWords(value: unknown): string | undefined {
  if (value === undefined) return 'Not in this row';
  if (value === null) return 'No value';
  if (value === '') return 'Empty text';
  if (typeof value === 'string' && unseen.test(value)) return unseenWords(value);
  if (Array.isArray(value) && value.length === 0) return 'Empty list';
  return undefined;
}

/** A date or time the reader sent as a value of its own, as exact text. */
function momentText(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  const size = Object.keys(value).length;
  const days = size === 2 ? exactDateDays(value) : undefined;
  if (days !== undefined) {
    const text = dateText(value);
    return typeof text === 'string' ? text : `${days} days from 1970`;
  }
  return size === 3 ? timestampText(value) : undefined;
}

/** The bytes in a value the reader sent as bytes. */
export const bytesIn = (value: unknown): number | undefined =>
  isObject(value) && value.type === 'binary' && Object.keys(value).length === 3
    ? decodeExactBinary(value)?.length
    : undefined;

const notFinite = { NaN: 'Not a number', Infinity: 'Infinity', '-Infinity': '-Infinity' };
/** The text of a value that has no JSON form of its own: a date, a time, bytes, or a number that is not finite. */
function ownText(value: unknown): string | undefined {
  if (isNonFinite(value)) return notFinite[value.value];
  if (bytesIn(value) !== undefined) return (value as { value: string }).value;
  return momentText(value);
}

/**
 * A value as an assistant reads it: 2025-01-03, not a count of days since 1970, and 119, not an object around it.
 * A number that JSON can't hold exactly keeps its digits in `$number`, as it does in an SQL answer.
 */
export function plainValue(value: unknown): unknown {
  if (isExactNumber(value)) {
    const number = Number(value.$number);
    return Number.isFinite(number) &&
      canonicalNumber(String(number)) === canonicalNumber(value.$number)
      ? number
      : value;
  }
  if (Array.isArray(value)) return value.map(plainValue);
  if (!isObject(value) || isNonFinite(value) || bytesIn(value) !== undefined) return value;
  const moment = momentText(value);
  if (moment !== undefined) return moment;
  const parts = exactObjectEntries(value);
  /* A map can hold one key twice, and an object can't. */
  return new Set(parts.map(([key]) => key)).size === parts.length
    ? Object.fromEntries(parts.map(([key, item]) => [key, plainValue(item)]))
    : value;
}

/** Whether a value holds others inside it. */
export const isGroup = (value: unknown): value is ExactObject | unknown[] =>
  value !== null &&
  typeof value === 'object' &&
  !isExactNumber(value) &&
  ownText(value) === undefined;

/** The list or group in a value, also when the publisher keeps it as JSON text. Text such as “[1]” stays text. */
export function groupIn(value: unknown): ExactObject | unknown[] | undefined {
  if (isGroup(value)) return value;
  if (typeof value !== 'string' || !/^\s*(\{[^]*\}|\[(?:\s*|[^]*["{,][^]*)\])\s*$/.test(value))
    return undefined;
  try {
    const read = parseExactData(value);
    return isGroup(read) ? read : undefined;
  } catch {
    return undefined;
  }
}

const callsItself = /^(name|title|label)$|[_\s](name|title|label)$/i;
/** What a list or group holds, in one line: a few names with their values, or what a list's items are called. */
export function partsText(
  value: ExactObject | unknown[],
  say: (item: unknown) => string = shownText,
  deep = false,
): string {
  if (Array.isArray(value)) {
    if (!value.length) return 'Empty list';
    const some = value.slice(0, 6);
    const more = value.length > some.length ? ', …' : '';
    if (!value.some(isGroup)) return `${some.map(say).join(', ')}${more}`;
    const total = `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
    const own = some.map((item) =>
      isObject(item) && !isExactNumber(item)
        ? exactObjectEntries(item).find(
            ([key, name]) => callsItself.test(key) && textual(name),
          )?.[1]
        : undefined,
    );
    return own.every(Boolean) ? `${total}: ${own.join(', ')}${more}` : total;
  }
  const parts = exactObjectEntries(value);
  if (!parts.length) return 'Empty group';
  const filled = parts.filter(([, item]) => blankWords(item) === undefined);
  if (deep || !filled.length) return `${parts.length} ${parts.length === 1 ? 'value' : 'values'}`;
  const said = filled
    .slice(0, 4)
    .map(([key, item]) => {
      const text = isGroup(item) ? partsText(item, say, true) : say(item);
      return `${columnWords(key)}: ${text.length > 60 ? `${text.slice(0, 60)}…` : text}`;
    })
    .join('; ');
  return filled.length > 4 ? `${said}; …` : said;
}

/** A list or group with the dates and bytes inside it written as text. */
function written(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(written);
  if (!isObject(value) || isExactNumber(value)) return value;
  return (
    ownText(value) ?? {
      $object: exactObjectEntries(value).map(([key, item]) => [key, written(item)]),
    }
  );
}

/** A list, one item to a line where the items are simple, or a group with its names. */
export function groupLines(value: unknown): string[] {
  if (Array.isArray(value) && !value.some(isGroup)) return value.map(valueText);
  return exactStringify(written(value)).split('\n');
}

/** The exact value as text. Numbers keep every digit the publisher wrote. */
export function valueText(value: unknown): string {
  const known = blankWords(value) ?? ownText(value);
  if (known !== undefined) return known;
  if (isExactNumber(value)) return value.$number;
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  if (typeof value === 'object') return formatExactValue(written(value));
  return String(value);
}

/** One line for a table cell. Lists and groups say how much they hold. */
export function cellText(value: unknown): string {
  const blank = blankWords(value);
  if (blank) return blank;
  if (Array.isArray(value)) {
    const text = value.every((item) => typeof item === 'string') ? value.join(', ') : '';
    if (text && !unseen.test(text.replaceAll(',', ' '))) return text;
    return `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
  }
  const bytes = bytesIn(value);
  if (bytes !== undefined)
    return `${bytes.toLocaleString('en-US')} ${bytes === 1 ? 'byte' : 'bytes'}`;
  return isGroup(value) ? 'Group of values' : valueText(value);
}

const dayShort = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
/** Dates are easier to read as words, and zeros that only fill a file's fixed width say nothing. The open row keeps the exact value. */
export function shownText(value: unknown): string {
  const padded = isExactNumber(value) && /^(-?\d+\.\d\d(?:\d*[1-9])?)0+$/.exec(value.$number);
  if (padded) return padded[1]!;
  const text = momentText(value) ?? value;
  /* A moment written out in full, as most publishers send it. One in another time zone stays exact. */
  const full =
    typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})T(\d\d:\d\d)(?::(\d\d)(?:\.\d+)?)?(Z|[+-]00:?00)?$/.exec(value);
  const day = full ? drawnTime(full[1]) : undefined;
  if (full && day !== undefined && drawnTime(value) !== undefined) {
    const [, , minutes, seconds = '00', zone] = full;
    const clock = seconds === '00' ? minutes : `${minutes}:${seconds}`;
    return `${dayShort.format(day)}${clock === '00:00' ? '' : `, ${clock}${zone ? ' UTC' : ''}`}`;
  }
  const said = typeof text === 'string' && /^(\d{4}-\d{2}-\d{2})(?: (\S+))?$/.exec(text);
  const time = said ? drawnTime(said[1]) : undefined;
  if (!said || time === undefined || (said[2] && text === value)) return cellText(value);
  const clock = said[2]?.replace(/^(\d\d:\d\d):00$/, '$1');
  return `${dayShort.format(time)}${clock && clock !== '00:00' ? `, ${clock}` : ''}`;
}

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
  if (isObject(value)) {
    if (momentText(value) === undefined) return undefined;
    const days = exactDateDays(value);
    const own =
      days === undefined ? Number(timestampTick(value, 'ms')?.tick) : Number(days) * 86_400_000;
    return Math.abs(own) <= 8.64e15 ? own : undefined;
  }
  return typeof value === 'string' ? textTime(value) : undefined;
}

/** Codes, positions and years are numbers nobody measures, so they are never drawn as amounts. */
export const notMeasured =
  /(^|[_\s.-])(since[_\s]1970|epoch|unix|unix[_\s]time|timestamp|date|(sub)?category|id|ids|key|code|number|num|no|year|yr|month|day|zip|fips|lat|lon|lng|latitude|longitude|index|idx|rank|row|page|version|district|congress|session|roll|roll[_\s]?call|phone|cik|ein|uei|duns|sha256|hash|ordinal|order|position|sequence|seq|offset|bytes|(identifier|id|code|key|source|record|version|conflict)s?[_\s]count)$/i;

/** Seconds or smaller units since 1970, under a name that says it is a time. */
const clockName = /(^|[_\s.-])(time|at|on|updated|modified|created|seen|start|end)$/i;
const isClock = (name: string, numbers: number[]) =>
  clockName.test(name) && numbers.every((number) => number >= 1e8 && Number.isInteger(number));

const share = (rows: Row[], test: (row: Row) => boolean) =>
  rows.length ? rows.filter(test).length / rows.length : 0;

/** The date something happened says more than the date a file was handled. */
const handled =
  /(updated|modified|modify|created|retrieved|fetched|loaded|ingest|scraped|extracted|captured|checked|synced|dump|snapshot|harvest|crawled|imported|exported|generated|processed|accessed|(observed|recorded|collected)[_\s]?at)/i;
/** Dates that lie ahead, or that belong to a person, don't say which rows are new. */
const notRecent =
  /(^|[_\s.-])(expir\w*|ends?|ended|due|deadline|until|through|thru|birth|born|dob|death|died)([_\s.-]|$)/i;
/** The publisher's word comes first. Without it, the name decides. */
const tellsAge = (column: RowColumn) =>
  column.time ?? (!handled.test(column.name) && !notRecent.test(plainName(column.name)));
/** The dates a publisher named as the ones that count, if there are any, and otherwise all it didn't rule out. */
const timesFirst = (columns: RowColumn[]) => {
  const named = columns.filter(({ time }) => time);
  return named.length ? named : columns.filter(({ time }) => time !== false);
};
const isDated = (rows: Row[], column: RowColumn) =>
  share(rows, (row) => drawnTime(cell(row, column.name)) !== undefined) >= 0.8;

export function dateColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  const found = timesFirst(columns.filter((column) => isDated(rows, column)));
  const varied = found.filter(
    (column) =>
      new Set(
        rows.flatMap((row) => {
          const time = drawnTime(cell(row, column.name));
          return time === undefined ? [] : [Math.floor(time / 86_400_000)];
        }),
      ).size > 2,
  );
  return varied.find((column) => column.time || !handled.test(column.name)) ?? varied[0];
}

/** A date by its name, for the many catalogs that call every date text. */
const dateName = /(^|[_\s.-])(date|day|timestamp|datetime|at|on)$/i;
/** The date that says how new a row is. With no rows in hand it is a guess from the catalog, for the rows to confirm. */
export function newestColumn(columns: RowColumn[], rows?: Row[]): RowColumn | undefined {
  if (!rows) {
    const likely = columns.filter(tellsAge);
    const text = (column: RowColumn) => /^(|string|text|varchar|utf8)$/i.test(column.type);
    return (
      likely.find(
        (column) => column.time && (/^(date|timestamp)/i.test(column.type) || text(column)),
      ) ??
      likely.find((column) => /^(date|timestamp)/i.test(column.type)) ??
      likely.find((column) => text(column) && dateName.test(plainName(column.name)))
    );
  }
  const dated = timesFirst(columns.filter((column) => isDated(rows, column) && tellsAge(column)));
  /* The first rows may all be from one day, and their date still says how new they are. */
  return dateColumn(rows, dated) ?? dated[0];
}

const yearMs = 31_557_600_000;
/** Whether rows that were asked for newest first are, and begin with a real date, not a blank or a stand-in such as 9999-12-31. */
export function beginsNewest(rows: Row[], column: string): boolean {
  const times = rows.map((row) => drawnTime(cell(row, column)));
  const dated = times.filter((time) => time !== undefined);
  return (
    times[0] !== undefined &&
    times[0] <= Date.now() + yearMs &&
    dated.every((time, at) => at === 0 || time <= dated[at - 1]!) &&
    dated.length >= rows.length * 0.8
  );
}

/** Whether the rows hold more than one day. When all are from the same day, an order by that day means nothing. */
export const manyDays = (rows: Row[], column: string): boolean =>
  new Set(
    rows.flatMap((row) => {
      const time = drawnTime(cell(row, column));
      return time === undefined ? [] : [Math.floor(time / 86_400_000)];
    }),
  ).size > 1;

/** An amount some files keep as text, such as "38,086". A leading zero makes it a code. It is put in its place, never drawn. */
const amountText = /^[-−+(]?[$€£]?(?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d+)?%?\)?$/;
export const plainName = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1_$2');

/** Whether every value a column has is a number, also when the file keeps its numbers as text. */
export function holdsNumbers(rows: Row[], column: string): boolean {
  const values = rows.flatMap((row) => {
    const value = cell(row, column);
    return blankWords(value) === undefined ? [value] : [];
  });
  const typed = (value: unknown) => typeof value === 'string' && amountText.test(value.trim());
  return (
    values.length > 0 &&
    (values.every((value) => drawnNumber(value) !== undefined) ||
      (!notMeasured.test(plainName(column)) &&
        values.every((value) => drawnNumber(value) !== undefined || typed(value))))
  );
}

/** Names of columns that hold what was decided or found, such as how someone voted. */
const outcomeName =
  /(^|[_\s.-])(vote|votes?[_\s]cast|position|result|outcome|status|decision|disposition|verdict|answer|finding)$/i;
/** Numbers that say where a row stood in someone's list, such as "Display order". */
const placeName =
  /(^|[_\s.-])(order|ordinal|seq|sequence|(display|sort|list|row|item)[_\s.-](index|position|number|no))$/i;
/** Addresses, fingerprints and made identifiers, whatever their column is called. */
const codeValue =
  /^(https?:\/\/\S+|[\da-f]{16,}|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}|(?=\S*\d)(?=\S*[-_:/])\S{8,})$/i;

type Weight = 'when' | 'outcome' | 'amount' | 'words' | 'order' | 'long' | 'code' | 'trace';
/** What a column is to a reader. The rows know it better than the catalog, which often calls everything text. */
function weightOf(rows: Row[], column: RowColumn, names: Set<string>): Weight {
  const name = plainName(column.name);
  const plain = name.toLowerCase();
  if (traceName.test(name)) return 'trace';
  if (isDated(rows, column))
    return column.time === false || (!column.time && handled.test(name)) ? 'trace' : 'when';
  /* A number beside its own name, such as "Agency" and "Agency name", stands for that name. */
  if (codeWord.test(plain) || names.has(`${plain} name`) || names.has(`${plain}_name`))
    return 'code';
  const values = rows.flatMap((row) => {
    const value = cell(row, column.name);
    return blankWords(value) === undefined ? [value] : [];
  });
  if (holdsNumbers(rows, column.name)) {
    if (/(^|[_\s.-])(year|yr)$/i.test(name)) return 'when';
    const numbers = values.flatMap((value) => drawnNumber(value) ?? []);
    if (isClock(name, numbers)) return 'trace';
    if (placeName.test(name)) return 'trace';
    return column.notAmount || notMeasured.test(name) ? 'order' : 'amount';
  }
  const texts = values.filter(textual);
  if (values.length && values.every((value) => groupIn(value))) return 'long';
  const most = (test: (text: string) => boolean) =>
    texts.length > 0 && texts.filter(test).length >= texts.length * 0.8;
  if (most((text) => codeValue.test(text) || /^\d+$/.test(text))) return 'code';
  if (values.some(isGroup)) return 'long';
  if (texts.reduce((sum, text) => sum + text.length, 0) > texts.length * 220) return 'long';
  return outcomeName.test(name) ? 'outcome' : 'words';
}

const holdsHash = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 && value.every(isHash) : isHash(value);

/**
 * The columns without the ones that hold only long made codes, which tell a reader nothing. The ones named in
 * `keep` stay, and so does everything when nothing else would be left.
 */
export function withoutHashes<Column extends { name: string }>(
  rows: Row[],
  columns: Column[],
  keep: readonly string[] = [],
): { shown: Column[]; hidden: Column[] } {
  const hashed = (column: Column) => {
    const values = rows.flatMap((row) => {
      const value = cell(row, column.name);
      return blankWords(value) === undefined ? [value] : [];
    });
    return values.length > 0 && values.filter(holdsHash).length >= values.length * 0.8;
  };
  const hidden = columns.filter((column) => !keep.includes(column.name) && hashed(column));
  return hidden.length < columns.length
    ? { shown: columns.filter((column) => !hidden.includes(column)), hidden }
    : { shown: columns, hidden: [] };
}

/** With more amounts than this, a few words that place the row, such as its state, go before them. */
const manyAmounts = 8;

/**
 * The columns a table opens with: what names a row, when it happened, what came of it, amounts, other words,
 * positions in a list, long text, codes, and at last what only a computer needs and what is mostly blank.
 * Inside each group the publisher's order stays. Columns of long made codes are left out.
 */
export function openingColumns(rows: Row[], given: RowColumn[], limit = few): string[] {
  const columns = withoutHashes(rows, given).shown;
  const filled = columns.filter(
    (column) => share(rows, (row) => blankWords(cell(row, column.name)) === undefined) > 0.2,
  );
  /* The same column names the row here as everywhere else, even where it is a code. */
  const name = nameColumn(rows, filled) ?? filled[0];
  const names = new Set(columns.map((column) => plainName(column.name).toLowerCase()));
  const weights = new Map(filled.map((column) => [column, weightOf(rows, column, names)]));
  /* A date that shows what an earlier one already shows can wait. */
  const seen = new Set<string>();
  const repeats = new Set(
    filled.filter((column) => {
      if (weights.get(column) !== 'when') return false;
      const shows = rows.map((row) => shownText(cell(row, column.name))).join('\u0000');
      const again = rows.length > 2 && seen.has(shows) && tally(rows, column.name).length > 1;
      seen.add(shows);
      return again;
    }),
  );
  const of = (weight: Weight) =>
    filled.filter(
      (column) => column !== name && !repeats.has(column) && weights.get(column) === weight,
    );
  const amounts = of('amount');
  const words = of('words');
  const first = givenOf(name, words);
  const firstNames = first ? [first] : [];
  const placed =
    amounts.length > manyAmounts
      ? words
          .filter((column) => !firstNames.includes(column) && tally(rows, column.name).length > 1)
          .slice(0, 2)
      : [];
  const start = [
    ...(name ? [name] : []),
    ...firstNames,
    ...of('when'),
    ...of('outcome'),
    ...placed,
  ];
  /* When the amounts are years and don't all fit, the newest do. */
  const room = Math.max(limit - start.length, 0);
  const years = amounts.filter((column) => /^(?:19|20)\d\d$/.test(column.name)).length;
  const kept =
    amounts.length > room && years > amounts.length / 2
      ? amounts.slice(amounts.length - room)
      : amounts;
  return [
    ...start,
    ...kept,
    ...words.filter((column) => !placed.includes(column) && !firstNames.includes(column)),
    ...of('order'),
    ...of('long'),
    ...of('code'),
    ...filled.filter((column) => column !== name && repeats.has(column)),
    ...of('trace'),
    ...columns.filter((column) => !filled.includes(column)),
  ]
    .slice(0, limit)
    .map((column) => column.name);
}

/** Whether the catalog lists both a date and something that could be counted. The rows still have the last word. */
export function mayHoldAmountsOverTime(columns: RowColumn[]): boolean {
  const dated = (column: RowColumn) =>
    /^(date|timestamp)/i.test(column.type) ||
    /(^|[_\s.-])(date|day|month|year|at|on)$/i.test(plainName(column.name));
  return (
    columns.some(dated) &&
    columns.some(
      (column) =>
        /^(integer|number|decimal|float|double)/i.test(column.type) &&
        !dated(column) &&
        !column.notAmount &&
        !notMeasured.test(plainName(column.name)),
    )
  );
}

export function amountColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  return columns.find((column) => {
    const name = plainName(column.name);
    if (column.notAmount || notMeasured.test(name)) return false;
    const numbers = rows.flatMap((row) => drawnNumber(cell(row, column.name)) ?? []);
    if (isClock(name, numbers)) return false;
    return numbers.length >= rows.length * 0.6 && new Set(numbers).size > 2;
  });
}

const textual = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const surname = /(^|_)(last_?name|name_last|surname|family_?name)$/i;
const givenName = /(^|_)(first_?name|name_first|given_?name)$/i;
const codedName = /(^|_)(id|key|code|hash|sha256|url|uri|uuid)$/i;

/** The rest of a person's name, which stands beside the last name. */
const givenOf = (name: RowColumn | undefined, columns: RowColumn[]): RowColumn | undefined =>
  name && surname.test(name.name)
    ? columns.find((column) => givenName.test(column.name))
    : undefined;

/** The column that names a row best: words that differ from row to row. */
export function nameColumn(rows: Row[], columns: RowColumn[]): RowColumn | undefined {
  const scored = columns.flatMap((column, at) => {
    const values = rows.map((row) => cell(row, column.name)).filter(textual);
    if (
      values.length < rows.length * 0.7 ||
      values.some((value) => drawnTime(value) !== undefined || /^https?:\/\//.test(value)) ||
      values.filter((value) => isHash(value) || groupIn(value)).length > values.length / 2
    )
      return [];
    const varied = new Set(values).size / values.length;
    const spaced = values.filter((value) => /\s/.test(value)).length / values.length;
    const long = values.reduce((sum, value) => sum + value.length, 0) / values.length;
    const said =
      /(^|_)(title|name|subject|headline|label|question|description|summary)$/i.test(column.name) ||
      surname.test(column.name)
        ? 1.5
        : 0;
    /* A first name says who only beside a last name, so the last name leads. */
    const given = givenName.test(column.name) && columns.some(({ name }) => surname.test(name));
    /* Of two names, one that most rows share, such as a maker that is "Overall", tells them apart less. */
    const shared = said && rows.length ? tally(rows, column.name)[0]!.count / rows.length / 2 : 0;
    const coded = codedName.test(column.name) ? -1 : 0;
    const score =
      varied +
      spaced +
      said +
      coded -
      shared -
      (given ? 1.5 : 0) -
      (long > 220 ? 1 : 0) -
      at / 1000;
    return [{ column, score }];
  });
  return scored.sort((a, b) => b.score - a.score)[0]?.column;
}

/** Prefer a ranking's visible lead column only when it passes the same safeguards as `nameColumn` and names the top row. */
export function rankingNameColumn(
  rows: Row[],
  columns: RowColumn[],
  endColumn: string,
  lead: RowColumn | undefined = columns[0],
): RowColumn | undefined {
  const first = rows[0];
  const leadValue = lead && first ? cell(first, lead.name) : undefined;
  const usableLead =
    lead &&
    lead.name !== endColumn &&
    !codedName.test(lead.name) &&
    !(givenName.test(lead.name) && columns.some(({ name }) => surname.test(name))) &&
    textual(leadValue) &&
    !isHash(leadValue) &&
    (rows.length <= 2 || (tally(rows, lead.name)[0]?.count ?? 0) / rows.length <= 0.5) &&
    nameColumn(rows, [lead]) !== undefined;
  return usableLead ? lead : nameColumn(rows, columns);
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
    /* JSON kept as text is a record of its own, not a kind. */
    if (rows.some((row) => groupIn(cell(row, column.name)))) return false;
    return said >= 0.6 && kinds.length >= 2 && kinds.length <= Math.min(12, rows.length * 0.6);
  });
}

export type Mark = { row: number; amount: number; against?: number; time?: number };

/** Two counts that face each other, such as a yes and a no, can share one picture, one above the line and one below. */
const facing = [
  [
    /^(yeas?|yes|ayes?|for|in[ _]favou?r|approve)$/i,
    /^(nays?|noe?s?|against|oppose[ds]?|disapprove)$/i,
  ],
  [/^majority$/i, /^minority$/i],
] as const;
const bare = (name: string) => name.replace(/[_ ]?(votes?|seats?|counts?|totals?)$/i, '');

function againstColumn(
  rows: Row[],
  amount: RowColumn,
  columns: RowColumn[],
): RowColumn | undefined {
  const other = facing
    .filter(([up]) => up.test(bare(amount.name)))
    .flatMap(([, down]) => columns.find((column) => down.test(bare(column.name))) ?? [])[0];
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

/** How many bars are so much larger than the rest that the rest look flat. */
export function towering(marks: Mark[]): number {
  const sizes = marks
    .map((mark) => Math.max(Math.abs(mark.amount), mark.against ?? 0))
    .sort((a, b) => b - a);
  const usual = sizes[Math.max(1, Math.ceil(sizes.length / 10))] ?? 0;
  return usual > 0 && sizes[0]! / usual >= 20
    ? sizes.filter((size) => size / usual >= 20).length
    : 0;
}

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

/** How well a picture opens the site. Amounts say most. A count of two kinds, such as yes and no, says next to nothing. */
export function pictureWorth(picture: Picture): number {
  if (picture.kind === 'time') return 3;
  if (picture.kind === 'ranked') return 2;
  return picture.kind === 'kinds' && picture.tallies.length > 2 ? 1 : 0;
}

const groupName = /(^|[_\s.-])(organi[sz]ation|agency|employer|affiliation|company|institution)$/i;
const aboutSource = /(^|[_\s.-])source([_\s.-]|$)/i;
/** The few columns a page's front shows: a name, a date, what came of it, a kind and an amount, then the ones the table opens with. */
function frontColumns(
  rows: Row[],
  columns: RowColumn[],
  linked?: Linked,
  room = linked?.joins ? 4 : 6,
): string[] {
  const opening = openingColumns(rows, columns, columns.length);
  const filled = columns.filter(
    (column) => share(rows, (row) => blankWords(cell(row, column.name)) === undefined) > 0.2,
  );
  const names = new Set(columns.map((column) => plainName(column.name).toLowerCase()));
  const weights = new Map(filled.map((column) => [column.name, weightOf(rows, column, names)]));
  const read = filled.filter((column) => ['outcome', 'words'].includes(weights.get(column.name)!));
  const name = nameColumn(rows, filled);
  const chosen = [
    name,
    givenOf(name, filled),
    dateColumn(rows, filled) ?? newestColumn(filled, rows),
    read.find((column) => outcomeName.test(plainName(column.name))),
    read.find((column) => groupName.test(plainName(column.name))),
    kindColumn(
      rows,
      read.filter((column) => !aboutSource.test(plainName(column.name))),
    ),
    amountColumn(rows, filled),
  ].flatMap((column) => (column ? [column.name] : []));
  const leads = (linked?.show ?? []).filter((name) =>
    filled.some((column) => column.name === name),
  );
  const best =
    linked?.joins && leads.length
      ? [...leads, ...chosen]
      : [...chosen.slice(0, 1), ...leads, ...chosen];
  const shown = [...new Set([...best, ...opening])];
  /* What only a computer needs fills no space here, unless there is next to nothing else. */
  const telling = shown.filter((name) => best.includes(name) || weights.get(name) !== 'trace');
  return (telling.length >= 3 ? telling : shown).slice(0, room);
}

/** A few columns worth showing first: a name, a date, an amount and a kind, then whatever comes next. */
export function firstColumns(rows: Row[], given: RowColumn[], room = 6): string[] {
  const columns = withoutHashes(rows, given).shown;
  const filled = columns.filter(
    (column) => share(rows, (row) => blankWords(cell(row, column.name)) === undefined) > 0.2,
  );
  const name = nameColumn(rows, filled);
  const chosen = [
    name,
    givenOf(name, filled),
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
  /** The date these rows are sorted by, newest first. Left out when they are in the source's own order. */
  newest?: RowColumn;
  /** The rows are in the order the publisher's file keeps them. */
  filed?: boolean;
  /** Columns whose values are too large to show here. */
  large?: string[];
  /** Columns left out because they hold only long made codes. */
  codes?: string[];
  /** What a linking table joins, among the columns shown. */
  ends?: string[];
};

const clipped = (value: unknown): unknown => {
  if (typeof value !== 'string' || value.length <= 400) return value;
  /* JSON that is cut short can't be read, so what it holds is said here. */
  const group = groupIn(value);
  return group ? partsText(group) : `${value.slice(0, 400)}…`;
};

/** How to tell rows that were chosen for a page and asked for newest first. */
export type Told = {
  /** What the rows are, to follow “The newest 100”. */
  rows: string;
  /** What to call a row: the first of these columns that is filled. */
  title: string[];
  /** Said about each row where filled, unless it is the title already. A label goes before the ones that need it. */
  also: {
    column: string;
    label?: string;
    /** Left out where it holds no number, such as “ADJOURN” in a list of bill numbers. */ numbered?: boolean;
  }[];
  /** A fact a newcomer needs to read some rows right, such as a rule about which votes pass. */
  explain?: { column: string; has: string; says: string }[];
};

const filled = (row: Row, column: string) => blankWords(cell(row, column)) === undefined;
export const toldTitle = (row: Row, told: Told): string | undefined => {
  const column = told.title.find((name) => filled(row, name));
  return column && shownText(cell(row, column));
};
export function toldOf(row: Row, told: Told): string[] {
  const title = told.title.find((name) => filled(row, name));
  return [
    ...told.also
      .map((item) => ({ ...item, says: shownText(cell(row, item.column)) }))
      .filter(
        ({ column, numbered, says }) =>
          column !== title && filled(row, column) && (!numbered || /\d/.test(says)),
      )
      /* A number such as H R 6504 stays on one line. */
      .map(
        ({ label, numbered, says }) =>
          `${label ? `${label}: ` : ''}${numbered ? says.replaceAll(' ', '\u00a0') : says}`,
      ),
    ...(told.explain ?? [])
      .filter(({ column, has }) => shownText(cell(row, column)).toLowerCase().includes(has))
      .map(({ says }) => says),
  ];
}

/** `every` keeps all the columns, for a page that asked for only the ones it shows. */
export function frontOf(
  rows: Row[],
  given: RowColumn[],
  end: End,
  total?: number,
  every = false,
  newest?: RowColumn,
  linked?: Linked,
): Front {
  const { shown: columns, hidden } = every
    ? { shown: given, hidden: [] }
    : withoutHashes(rows, given, linked?.show);
  /* The first rows of a file are in no order that means anything, so a picture of them would mislead. */
  const picture: Picture =
    !linked?.joins && (end === 'whole' || newest || every)
      ? pictureOf(rows, columns)
      : { kind: 'rows' };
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
  const first = frontColumns(rows, columns, linked).flatMap((item) =>
    item === pair?.amount.name ? [item, pair.against!.name] : [item],
  );
  const wanted = [
    ...new Set([
      ...first,
      ...drawn.flatMap((column) => (column ? [column.name] : [])),
      ...(every ? columns.map((column) => column.name) : []),
    ]),
  ];
  return {
    picture,
    end,
    ...(newest ? { newest } : {}),
    ...(name ? { name } : {}),
    ...(hidden.length ? { codes: hidden.map((column) => column.label) } : {}),
    ...(total === undefined ? {} : { total }),
    ...(linked?.joins ? { ends: linked.show.filter((item) => wanted.includes(item)) } : {}),
    columns: wanted.flatMap((item) => columns.find((column) => column.name === item) ?? []),
    rows: rows.map((row) =>
      Object.fromEntries(
        [...wanted, ...(linked?.carry ?? [])]
          .filter((item) => cell(row, item) !== undefined)
          .map((item) => [item, clipped(cell(row, item))]),
      ),
    ) as Row[],
  };
}

/**
 * Which rows to write out under a table's name: the first ones, or on a linking table the ones where most of what it
 * joins is filled in. They are picked from the rows already here, so nothing more is read. Each keeps its place in
 * `rows`, which is how a link opens it.
 */
export function rowsToShow({ rows, ends = [], newest }: Front, room: number): number[] {
  const all = rows.map((_, index) => index);
  if (newest || !ends.length) return all.slice(0, room);
  const full = rows.map((row) => ends.filter((name) => filled(row, name)).length);
  return all.sort((a, b) => full[b]! - full[a]! || a - b).slice(0, room);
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

export const short = (value: number) => {
  const near = Number(value.toPrecision(3));
  const size = Math.abs(near);
  return size >= 1e15 || (size > 0 && size < 1e-6)
    ? near.toExponential().replace('e+', 'e')
    : near.toLocaleString('en-US', { maximumFractionDigits: 6 });
};
const monthName = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

/** Few enough bars that each one can be pressed with a finger inside its column's own heading. */
const steps = 5;

function amountBins(rows: Row[], column: RowColumn): Filter | undefined {
  const numbers = rows.flatMap((row) => drawnNumber(cell(row, column.name)) ?? []);
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  if (!(high > low)) return undefined;
  /* The distance between two of the largest numbers is itself too large to hold, so both are made smaller first. */
  const scale = Number.isFinite(high - low) ? 1 : 4;
  const wide = (high / scale - low / scale) / steps;
  if (!wide) return undefined;
  const at = (number: number) =>
    Math.min(steps - 1, Math.floor((number / scale - low / scale) / wide));
  const edge = (index: number) => (low / scale + wide * index) * scale;
  /* Next to the rest of the range, an end such as 2.1e-17 is zero with a rounding error. */
  const says = (value: number) => short(Math.abs(value / scale) < wide / 1e6 ? 0 : value);
  const bins = Array.from({ length: steps }, (_, index): Bin => ({
    key: String(index),
    label: `${says(edge(index))} to ${says(index === steps - 1 ? high : edge(index + 1))}`,
    count: numbers.filter((number) => at(number) === index).length,
    test: (value) => {
      const number = drawnNumber(value);
      return number !== undefined && at(number) === index;
    },
  }));
  return { column, shape: 'bars', bins, low: says(low), high: says(high) };
}

const year = (time: number) => new Date(time).getUTCFullYear();

/**
 * The stretch of dates worth dividing. A stand-in such as 9999-12-31, or a few dates farther off than
 * the rest are wide, would squeeze every other row into one bar, so those stay outside it.
 */
function usualDates(times: number[]): number[] {
  const dates = times.filter((time) => year(time) > 1 && year(time) < 9999).sort((a, b) => a - b);
  const few = Math.min(dates.length - 1, Math.max(1, Math.floor(dates.length / 10)));
  const farther = (gap: number, wide: number) => gap > Math.max(wide, 2 * 366 * 86_400_000);
  let [from, to] = [0, dates.length];
  for (let cut = 1; cut <= few; cut += 1) {
    const [low, high] = [dates[cut]!, dates.at(-1 - cut)!];
    if (farther(low - dates[cut - 1]!, dates.at(-1 - few)! - low)) from = cut;
    if (farther(dates.at(-cut)! - high, high - dates[few]!)) to = dates.length - cut;
  }
  return dates.slice(from, to);
}

function dateBins(rows: Row[], column: RowColumn): Filter | undefined {
  const times = rows.flatMap((row) => drawnTime(cell(row, column.name)) ?? []);
  const usual = usualDates(times);
  if (!usual.length) return undefined;
  const from = new Date(usual[0]!);
  const to = new Date(usual.at(-1)!);
  const months =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth() + 1;
  /* Dates outside the usual stretch take a bar of their own on either side, out of the same few. */
  const outside = [
    times.some((time) => time < usual[0]!),
    times.some((time) => time > usual.at(-1)!),
  ].filter(Boolean).length;
  const step = Math.ceil(months / (steps - outside));
  const last = Math.ceil(months / step) - 1;
  /* Minus one is earlier than the usual dates, and one past the last is later. */
  const at = (time: number) => {
    const date = new Date(time);
    const bin = Math.floor(
      ((date.getUTCFullYear() - from.getUTCFullYear()) * 12 +
        date.getUTCMonth() -
        from.getUTCMonth()) /
        step,
    );
    return Math.max(-1, Math.min(last + 1, bin));
  };
  /* Set by its parts, because a browser reads a year such as 1 as 1901. */
  const month = (index: number) => {
    const first = new Date(0);
    first.setUTCFullYear(from.getUTCFullYear(), from.getUTCMonth() + index, 1);
    return `${monthName.format(first)} ${String(first.getUTCFullYear()).padStart(4, '0')}`;
  };
  const bin = (index: number, label: string): Bin => ({
    key: String(index),
    label,
    count: times.filter((time) => at(time) === index).length,
    test: (value) => {
      const time = drawnTime(value);
      return time !== undefined && at(time) === index;
    },
  });
  const earlier = bin(-1, `Before ${month(0)}`);
  const later = bin(last + 1, `After ${month(months - 1)}`);
  const bins = [
    ...(earlier.count ? [earlier] : []),
    ...Array.from({ length: last + 1 }, (_, index) =>
      bin(
        index,
        step === 1
          ? month(index)
          : `${month(index * step)} to ${month(Math.min(months, (index + 1) * step) - 1)}`,
      ),
    ),
    ...(later.count ? [later] : []),
  ];
  if (bins.length < 2) return undefined;
  return {
    column,
    shape: 'bars',
    bins,
    low: earlier.count ? earlier.label : month(0),
    high: later.count ? later.label : month(months - 1),
  };
}

/** One value as comma-separated text holds it. A missing value is left empty, and an empty list is not. */
function csvText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  if (isNonFinite(value)) return value.value;
  return isGroup(value) ? formatExactValue(written(value)) : valueText(value);
}
const csvLineOf = (texts: string[]): string =>
  texts.map((text) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text)).join(',');
export const csvLine = (values: unknown[]): string => csvLineOf(values.map(csvText));

/** A spreadsheet runs text that starts like this as a formula, whoever wrote it. */
const formula = /^[\s\0]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r]/;
/** Numbers, dates and phone numbers can start with a sign, and nothing in them can run. */
const harmless = /^[-+]?(?:[\d\s.,:/()%$€£-]*(?:\de[-+]?\d+)?|Infinity)$/i;
/** The same line for a file that a spreadsheet opens. A leading apostrophe keeps text from being run as a formula. */
export const sheetLine = (values: unknown[]): string =>
  csvLineOf(
    values
      .map(csvText)
      .map((text) => (formula.test(text) && !harmless.test(text) ? `'${text}` : text)),
  );
/** Excel reads accents only when a file starts with this mark. */
export const sheetMark = '\uFEFF';

/** Rows as comma-separated text, every value exactly as the publisher wrote it. */
export const csvOf = (rows: Row[], columns: RowColumn[]): string =>
  [
    csvLine(columns.map((column) => column.name)),
    ...rows.map((row) => csvLine(columns.map((column) => cell(row, column.name)))),
  ].join('\r\n');

/** Each column that splits the loaded rows usefully. Every filter is also a small chart. */
export function filtersOf(rows: Row[], columns: RowColumn[]): Filter[] {
  if (rows.length < 5) return [];
  return withoutHashes(rows, columns).shown.flatMap((column) => {
    if (amountColumn(rows, [column])) return amountBins(rows, column) ?? [];
    if (dateColumn(rows, [column])) return dateBins(rows, column) ?? [];
    return kindColumn(rows, [column]) ? kindBins(rows, column) : [];
  });
}

function kindBins(rows: Row[], column: RowColumn): Filter {
  const bins = tally(rows, column.name).map(({ value, count }): Bin => {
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
  });
  return { column, shape: 'list', low: '', high: '', bins };
}

/** What the loaded rows hold in one column, where no chart can say it. */
export function columnSays(rows: Row[], column: string): string {
  const values = rows.flatMap((row) => {
    const value = cell(row, column);
    return blankWords(value) === undefined ? [cellText(value)] : [];
  });
  const blank = rows.length - values.length;
  if (!values.length) return 'All blank';
  const kinds = new Set(values).size;
  const says =
    kinds === 1
      ? blank
        ? 'One value'
        : 'All the same'
      : kinds === values.length
        ? 'All different'
        : `${kinds} different`;
  return blank ? `${says}, ${blank} blank` : says;
}

/** Whether a table's catalog says it has rows, so an empty read is a problem rather than an empty table. */
export const expectsRows = (rows: string | undefined): boolean => Boolean(rows) && rows !== '0';

/** Whether a table ended with zero rows while its catalog does not claim rows exist. */
export const endedEmpty = (
  front: Pick<Front, 'end' | 'rows'> | undefined,
  rows: string | undefined,
): boolean => front?.end === 'whole' && !front.rows.length && !expectsRows(rows);
