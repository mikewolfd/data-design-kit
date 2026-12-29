/** Looking one value up in a whole table: which columns can be asked, and what a reader's typing stands for. */
import { isExactNumber } from '../../domain/exact';
import { parseIsoDateDays, timestampTick } from '../../domain/temporal';
import type { ExactValue } from '../../domain/types';
import { jsonInput } from '../display';
import type { Label } from './read';
import { blankWords, bytesIn, cell, isGroup, valueText, type Row } from './rows';

export type Kind = 'string' | 'integer' | 'number' | 'boolean' | 'date' | 'timestamp';
/** `kind` is what the rows said the column holds, for when there are no rows to ask. */
/** `part` looks for the text anywhere in a value, and without it the whole value has to be the same. */
export type Look = { column: string; text: string; kind?: Kind; part?: boolean };
/** What was typed, as a value to ask for, or why it can't be one. */
export type Typed = { value: ExactValue } | { wrong: string };

const kinds: Record<string, Kind> = {
  '': 'string',
  string: 'string',
  integer: 'integer',
  number: 'number',
  boolean: 'boolean',
  date: 'date',
  timestamp: 'timestamp',
};
const filled = (value: unknown) => blankWords(value) === undefined && !isGroup(value);
const firstOf = (rows: Row[], column: string) =>
  rows.map((row) => cell(row, column)).find((value) => filled(value));

/** The kind of value a column takes. What its rows hold says more than what the catalog calls it. */
export function kindOf(column: Label, rows: Row[], known?: Kind): Kind | undefined {
  const value = firstOf(rows, column.name);
  const said = value === undefined && known ? known : kinds[column.type];
  if (bytesIn(value) !== undefined) return undefined;
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (isExactNumber(value) || typeof value === 'number')
    return said === 'integer' ? 'integer' : 'number';
  return said;
}

/** The kind a link names, if it is one. */
export const kindNamed = (text: string | null): Kind | undefined =>
  Object.values(kinds).find((kind) => kind === text);

/** Columns whose values can be typed. Lists, groups and bytes can't be. */
export const typedColumns = (columns: Label[], rows: Row[]): Label[] =>
  columns.filter((column) => kindOf(column, rows) !== undefined);

/** A real value from the rows in hand, written the way a reader would type it. Short ones are easier to change. */
export function sampleOf(column: string, rows: Row[]): string {
  const texts = rows.map((row) => cell(row, column)).filter(filled);
  const said = texts.map((value) =>
    typeof value === 'boolean' ? String(value) : valueText(value),
  );
  return said.find((text) => text.length <= 40) ?? said.find((text) => text.length <= 400) ?? '';
}

/** An example short enough to read inside the box it is an example for. */
export function exampleOf(column: string, rows: Row[]): string | undefined {
  const text = sampleOf(column, rows);
  return text && text.length <= 40 ? `For example, ${text}` : undefined;
}

/**
 * The column the look-up line opens on. People come with a name, such as a drug or a company, and few have a record
 * number. A table too large to look for part of a name in is asked for a key, which is found much faster.
 */
export function firstAsked(
  columns: Label[],
  rows: Row[],
  { name, keys, inside }: { name?: string | undefined; keys: string[]; inside: boolean },
): string | undefined {
  const filled = columns.filter((column) => sampleOf(column.name, rows) !== '');
  const has = (item: string | undefined) =>
    item !== undefined && filled.some((column) => column.name === item);
  const named = filled.find((column) => column.name === name);
  const words = inside && named && holdsText(named, rows) && startsInside(named, rows);
  return (
    (words ? [name, ...keys] : [...keys, name]).find(has) ?? filled[0]?.name ?? columns[0]?.name
  );
}

/** Text to find anywhere in a value. One letter is in nearly every value. */
export const typedPart = (text: string): Typed =>
  text.trim().length < 2 ? { wrong: 'Type at least two letters.' } : { value: text.trim() };

/** Whether a column holds words, so that part of a value can be looked for. Dates are sent as text but aren't. */
export const holdsText = (column: Label, rows: Row[], known?: Kind): boolean =>
  !/^(date|timestamp)/i.test(column.type) && kindOf(column, rows, known) === 'string';

/**
 * Whether people look for part of this column's values, such as a name, and not for a whole one, such as a record
 * number. A whole value is found much faster, so a column of numbers and codes starts with that.
 */
export function startsInside(column: Label, rows: Row[]): boolean {
  if (/(^|[_ ])(id|key|code)$/i.test(column.name)) return false;
  const texts = rows.flatMap((row) => {
    const value = cell(row, column.name);
    return typeof value === 'string' && value ? [value] : [];
  });
  const codes = texts.filter((text) => /\d/.test(text) && !/\s/.test(text));
  return texts.length > 0 && codes.length < texts.length / 2;
}

export function typedValue(kind: Kind, text: string): Typed {
  if (kind === 'string')
    return text === '' ? { wrong: 'Type the value to look for.' } : { value: text };
  const typed = text.trim();
  if (!typed) return { wrong: 'Type the value to look for.' };
  if (kind === 'date')
    return parseIsoDateDays(typed) === undefined
      ? { wrong: 'Write the date as year, month and day, such as 2026-03-09.' }
      : { value: typed };
  if (kind === 'timestamp')
    return timestampTick(typed, 'ns')
      ? { value: typed }
      : { wrong: 'Write the date and time in full, such as 2026-03-09 17:00:00.' };
  try {
    return { value: jsonInput(typed, kind) };
  } catch {
    return {
      wrong:
        kind === 'boolean'
          ? 'Choose yes or no.'
          : `This column holds ${kind === 'integer' ? 'whole numbers' : 'numbers'}. Type only the digits, such as ${kind === 'integer' ? '1200' : '1200.5'}.`,
    };
  }
}
