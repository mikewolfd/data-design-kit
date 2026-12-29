/** A trail of rows, each one reached from the last. The address holds all of it. */
import {
  exactEqual,
  exactObjectEntries,
  exactStringify,
  isExactNumber,
  isObject,
  parseRequest,
} from '../../domain/exact';
import type { ViewOffer } from '../offers';
import { easyTexts } from './easy';
import { screenHref, type Place } from './links';
import { blankWords, cell, firstColumns, nameColumn, type Row, type RowColumn } from './rows';

export type Stop = { place: Place & { dataset: string }; where: Row };

/** The longest trail and the longest value an address will carry. */
const farthest = 12;
const longest = 300;
const part = ['catalog', 'dataset', 'version', 'resource', 'release'] as const;

const plain = (value: unknown) =>
  (typeof value === 'string' && value.length <= longest) ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  isExactNumber(value);

/**
 * The few values that name one row: its stated key, or up to four short values when no key is stated or the key
 * itself can't be written down. Those can match more than one row, and the page says so when they do.
 */
export function whereOf(row: Row, keys: string[]): Row | undefined {
  if (keys.length && keys.every((key) => plain(cell(row, key))))
    return Object.fromEntries(keys.map((key) => [key, cell(row, key)])) as Row;
  const named = exactObjectEntries(row).filter(
    ([, value]) =>
      plain(value) && !blankWords(value) && !(typeof value === 'string' && value.length > 80),
  );
  const coded = /(^|_)(id|ids|key|code|number|uuid|slug)$/i;
  const first = [
    ...named.filter(([name]) => coded.test(name)),
    ...named.filter(([name]) => !coded.test(name)),
  ].slice(0, 4);
  return first.length ? (Object.fromEntries(first) as Row) : undefined;
}

export const holds = (row: Row, where: Row): boolean =>
  exactObjectEntries(where).every(([name, value]) => exactEqual(cell(row, name), value));

/** The row a stop names. A table without a key can have several that read the same, and then nothing says which it was. */
export function theOne(rows: Row[], where: Row): Row | undefined {
  const [row, another] = rows.filter((item) => holds(item, where));
  return another ? undefined : row;
}

/** The lists of records from two catalogs that this row starts, each with the group the row names. */
export const listsFrom = (views: ViewOffer[] | undefined, row: Row) =>
  (views ?? []).flatMap((view) => {
    const group = cell(row, view.from);
    return typeof group === 'string' && group ? [{ view, group }] : [];
  });

export const stopKey = (stop: Stop): string => written(stop);
const written = ({ place, where }: Stop) =>
  exactStringify([part.map((name) => place[name] ?? ''), where], 0);

/** The first row sits in plain sight. The rows after it follow in order. */
export function trailHref(trail: Stop[]): string {
  const [first, ...rest] = trail.slice(-farthest);
  if (!first) return '/follow';
  const base = screenHref('follow', first.place, { row: exactStringify(first.where, 0) });
  const then = new URLSearchParams(rest.map((stop) => ['then', written(stop)]));
  return rest.length ? `${base}&${then}` : base;
}

/** The page that opens one row of a table and shows every value in it. `mark` is the value to open at. */
export const rowHref = (place: Place, where: Row, mark = ''): string =>
  screenHref('table', place, { row: exactStringify(where, 0), mark });

const parsed = (text: string): unknown => {
  try {
    return parseRequest(text);
  } catch {
    return undefined;
  }
};
/** The values that name the row in a table's address. A row can also be asked for by its position. */
export const rowAsked = (text: string | null): Row | undefined => rowIn(parsed(text ?? ''));

function rowIn(value: unknown): Row | undefined {
  if (!isObject(value)) return undefined;
  const entries = exactObjectEntries(value);
  return entries.length && entries.length <= 12 && entries.every(([, item]) => plain(item))
    ? (value as Row)
    : undefined;
}

/** What an address asks for. A trail with one unreadable stop ends just before it. */
export function trailIn(query: URLSearchParams): Stop[] {
  const stopAt = (named: unknown[], where: unknown): Stop | undefined => {
    const row = rowIn(where);
    const [catalog, dataset] = named;
    if (!row || !catalog || !dataset || !named.every((name) => typeof name === 'string'))
      return undefined;
    const place = Object.fromEntries(
      part.flatMap((name, at) => (named[at] ? [[name, named[at]]] : [])),
    ) as Stop['place'];
    return { place, where: row };
  };
  const first = stopAt(
    part.map((name) => query.get(name) ?? ''),
    parsed(query.get('row') ?? ''),
  );
  if (!first) return [];
  const trail = [first];
  for (const text of query.getAll('then').slice(0, farthest - 1)) {
    const value = parsed(text);
    const next = Array.isArray(value) && Array.isArray(value[0]) && stopAt(value[0], value[1]);
    if (!next) break;
    trail.push(next);
  }
  return trail;
}

export type Said = { title: string; says: string };

/** A short name for each row and a few more of its values. The column they were matched on says nothing new, so it is left out. */
export function sayRows(rows: Row[], columns: RowColumn[], matched: string[]): Said[] {
  const other = columns.filter((column) => !matched.includes(column.name));
  const from = other.length ? other : columns;
  const name = nameColumn(rows, from);
  const picked = firstColumns(rows, from, 5)
    .filter((item) => item !== name?.name)
    .flatMap((item) => from.find((column) => column.name === item) ?? []);
  const texts = new Map(from.map((column) => [column.name, easyTexts(rows, column.name)] as const));
  const short = (row: Row, column: string, room: number) => {
    const text = texts.get(column)!(cell(row, column)).replace(/\s+/g, ' ').trim();
    return text.length > room ? `${text.slice(0, room)}…` : text;
  };
  return rows.map((row) => {
    const filled = picked.filter((column) => blankWords(cell(row, column.name)) === undefined);
    const own = name && blankWords(cell(row, name.name)) === undefined ? name : undefined;
    const lead = own ?? filled[0];
    return {
      title: lead
        ? own
          ? short(row, lead.name, 140)
          : `${lead.label}: ${short(row, lead.name, 100)}`
        : 'A row with only long text',
      says: filled
        .filter((column) => column !== lead)
        .slice(0, 3)
        .map((column) => `${column.label}: ${short(row, column.name, 60)}`)
        .join(', '),
    };
  });
}
