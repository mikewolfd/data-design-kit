/** How text is put in order when it holds something else, or was written for people. */
import { textTime } from './temporal';

/** `date` and `number` read what the text says. `words` ignores capital letters and the spaces around it. */
export type SortAs = 'date' | 'number' | 'words';
export const sortAs: readonly SortAs[] = ['date', 'number', 'words'];

const NUMBER =
  /^([-+]?)([$€£]?)([-+]?)(\d+|\d{1,3}(?:,\d{3})+)?(\.\d+)?(?:e([-+]?\d{1,3}))?\s?%?$/i;

/** The number that text holds, such as `1,234.50`, `$5`, `-3%` or an accountant's `(200)`. */
export function textNumber(text: string): number | bigint | undefined {
  const trimmed = text.trim();
  const owed = /^\((.*)\)$/.exec(trimmed);
  const parts = NUMBER.exec(owed ? owed[1]! : trimmed);
  if (!parts || (!parts[4] && !parts[5]) || (parts[1] && parts[3])) return undefined;
  const digits = (parts[4] ?? '0').replaceAll(',', '');
  /* A long record number would lose its last digits as an ordinary number. */
  const size =
    digits.length > 15 && !parts[5] && !parts[6]
      ? BigInt(digits)
      : Number(`${digits}${parts[5] ?? ''}e${parts[6] ?? '0'}`);
  return owed || parts[1] === '-' || parts[3] === '-' ? -size : size;
}

/** What to compare instead of the text. Nothing when the text holds no such thing, and that comes last. */
export function textOrder(text: string, as: SortAs): string | number | bigint | null {
  if (as === 'date') return textTime(text.trim()) ?? null;
  if (as === 'number') return textNumber(text) ?? null;
  return text.trim().toLowerCase() || null;
}

/** "Luján" as "Lujan". Plain letters are left as they are, because a whole column may be read. */
export const withoutAccents = (text: string): string =>
  /[^\0-\x7f]/.test(text)
    ? text
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u2018\u2019\u02bc]/g, "'")
    : text;

/** The same in SQL. `text` is a column or a value that is already written for SQL. */
export const withoutAccentsSql = (text: string): string =>
  `translate(strip_accents(${text}), '\u2018\u2019\u02bc', '''''''')`;

/** Whether some text is anywhere in a value. Capital letters and accents don't count, and spaces inside the text do. */
export const textContains = (value: string, wanted: unknown): boolean =>
  withoutAccents(value)
    .toLowerCase()
    .includes(withoutAccents(String(wanted)).toLowerCase());
