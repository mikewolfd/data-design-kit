/** Sorting a table by one of its columns: what kind of order suits its values, and how the page says it. */
import { textNumber, textOrder, type SortAs } from '../../domain/order';
import { isExactNumber } from '../../domain/exact';
import type { ReadRequest } from '../../domain/types';
import { lower } from './names';
import {
  blankWords,
  bytesIn,
  cell,
  drawnNumber,
  drawnTime,
  isGroup,
  type Row,
  type RowColumn,
} from './rows';

type Kind = SortAs | 'answer';
export type Order = { column: RowColumn; kind: Kind; down: boolean };

/** For each kind, the way up and the way down: what a link calls it, and what the page says. */
const ways: Record<Kind, [up: [string, string], down: [string, string]]> = {
  words: [
    ['a-z', 'A to Z'],
    ['z-a', 'Z to A'],
  ],
  number: [
    ['lowest', 'lowest first'],
    ['highest', 'highest first'],
  ],
  date: [
    ['oldest', 'oldest first'],
    ['newest', 'newest first'],
  ],
  answer: [
    ['no', 'No first'],
    ['yes', 'Yes first'],
  ],
};
const wayOf = ({ kind, down }: Omit<Order, 'column'>) => ways[kind][down ? 1 : 0];
export const orderWords = (order: Order) => `${lower(order.column.label)}, ${wayOf(order)[1]}`;

/** How a column's values are put in order, going by the rows in hand. Lists, groups and bytes have no order. */
export function kindOfOrder(rows: Row[], column: string): Kind | undefined {
  const values = rows
    .map((row) => cell(row, column))
    .filter((value) => blankWords(value) === undefined);
  if (values.some((value) => isGroup(value) || bytesIn(value) !== undefined)) return undefined;
  const most = (test: (value: unknown) => boolean) =>
    values.length > 0 && values.filter(test).length >= values.length * 0.8;
  if (most((value) => typeof value === 'boolean')) return 'answer';
  if (most((value) => drawnTime(value) !== undefined)) return 'date';
  const number = (value: unknown) =>
    drawnNumber(value) !== undefined ||
    (typeof value === 'string' && textNumber(value) !== undefined);
  return most(number) ? 'number' : 'words';
}

/** What pressing a heading does next: the more useful way first, then the other, then back to how it was. */
export function nextOrder(
  column: RowColumn,
  kind: Kind,
  now: Order | undefined,
): Order | undefined {
  const first = kind === 'number' || kind === 'date';
  if (now?.column.name !== column.name) return { column, kind, down: first };
  return now.down === first ? { ...now, down: !first } : undefined;
}

export const sortKey = ({ column, kind, down }: Order) => ({
  column: column.name,
  direction: down ? ('desc' as const) : ('asc' as const),
  ...(kind === 'answer' ? {} : { as: kind }),
});
export const inOrderOf = (request: ReadRequest, order: Order): ReadRequest => ({
  ...request,
  sort: [sortKey(order)],
});

function keyOf(value: unknown, kind: Kind) {
  if (blankWords(value) !== undefined) return null;
  if (kind === 'answer') return typeof value === 'boolean' ? Number(value) : null;
  if (kind === 'date') return drawnTime(value) ?? null;
  if (typeof value === 'string') return textOrder(value, kind);
  if (kind === 'number')
    return isExactNumber(value)
      ? (textNumber(value.$number) ?? null)
      : (drawnNumber(value) ?? null);
  return String(isExactNumber(value) ? value.$number : value).toLowerCase();
}

/** Rows that are all on the page, put in order here. Blanks come last either way, and equal rows keep their places. */
export function sortedRows(rows: Row[], { column, kind, down }: Order): Row[] {
  return rows
    .map((row) => ({ row, key: keyOf(cell(row, column.name), kind) }))
    .sort((a, b) => {
      if (a.key === null || b.key === null) return Number(a.key === null) - Number(b.key === null);
      if (a.key === b.key) return 0;
      return a.key < b.key !== down ? -1 : 1;
    })
    .map(({ row }) => row);
}

/** The order in an address, so a copied link opens the same rows first. */
export function orderAsked(
  search: string,
  labelOf: (column: string) => RowColumn,
): Order | undefined {
  const asked = new URLSearchParams(search);
  const [column, said] = [asked.get('sort'), asked.get('order')];
  if (!column || column.length > 128) return undefined;
  for (const kind of Object.keys(ways) as Kind[]) {
    const at = ways[kind].findIndex(([name]) => name === said);
    if (at >= 0) return { column: labelOf(column), kind, down: at === 1 };
  }
  return undefined;
}
export function writeOrder(address: URL, order: Order | undefined) {
  address.searchParams.delete('sort');
  address.searchParams.delete('order');
  if (!order) return;
  address.searchParams.set('sort', order.column.name);
  address.searchParams.set('order', wayOf(order)[0]);
}
