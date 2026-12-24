/**
 * What each count counts, in the publisher's own words. A number under "Comment count" can be comments received or
 * records posted, and only the publisher knows which. Where the publisher doesn't say, that is said instead.
 */
import { firstSentence, type Column } from './names';

/** `says` is the publisher's note, and empty when there is none. */
export type CountNote = { name: string; label: string; says: string };
/** One table behind an answer: what one of its rows is, and what its counts count. */
export type Counted = {
  title: string;
  /** What SQL calls it. Without one, the table counts as used. */
  as?: string;
  row?: string;
  counts: CountNote[];
};

/** The catalog calls a column a count by its name. One that holds text, such as a document number, is not one. */
export const isCount = ({ name, type }: { name: string; type: string }): boolean =>
  /(^|_)counts?(_|$)|^(num|n)_/i.test(name.replace(/([a-z])([A-Z])/g, '$1_$2')) &&
  /^(integer|number|)$/.test(type);

/** A column as the pages carry it. Only a count takes its note along, so a wide table stays small. */
export const labelOf = ({ name, label, type, says, time, notAmount }: Column) => ({
  name,
  label,
  type,
  ...(isCount({ name, type }) ? { counts: says ?? '' } : {}),
  ...(time === undefined ? {} : { time }),
  ...(notAmount ? { notAmount } : {}),
});

export const countNotes = (columns: Column[]): CountNote[] =>
  columns.filter(isCount).map(({ name, label, says = '' }) => ({ name, label, says }));

const filler = new Set(
  'a an and count counts for how in is it many number of on or per that the this to total'.split(
    ' ',
  ),
);
/** Whether a note says more than the name does. "Number of comments" doesn't. The review of a catalog asks the same. */
export function explains({ name, says }: { name: string; says: string }): boolean {
  const own = new Set([...filler, ...(name.toLowerCase().match(/[a-z]+/g) ?? [])]);
  return (says.toLowerCase().match(/[a-z]+/g) ?? []).some(
    (word) => !own.has(word) && !own.has(word.replace(/s+$/, '')),
  );
}

/** A whole sentence about one count, for a reader who sees its label beside it. */
export const countWords = (count: { name: string; says: string }): string => {
  if (explains(count)) return count.says;
  const said = count.says.trim().replace(/[.\s]+$/, '');
  return said
    ? `The publisher says only “${said}”.`
    : 'The publisher doesn’t say what this counts.';
};

/** The counts among the columns of one table on screen. */
export const shownCounts = (
  columns: { name: string; label: string; counts?: string }[],
): Counted[] => [
  {
    title: '',
    counts: columns.flatMap(({ name, label, counts }) =>
      counts === undefined ? [] : [{ name, label, says: counts }],
    ),
  },
];

const longest = 240;
/** A long note opens with its first sentence, and the rest waits. */
export function countParts(count: { name: string; says: string }): { says: string; more?: string } {
  const words = countWords(count).replace(/\s+/g, ' ').trim();
  const first = firstSentence(words);
  return words.length <= longest || !first || first.length >= words.length
    ? { says: words }
    : { says: first, more: words.slice(first.length).trim() };
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Text in quotes and comments of SQL names no column. */
const code = (sql: string) =>
  sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (part) =>
    part[0] === "'" ? "''" : ' ',
  );

/** What the numbers of an answer count: the count columns it shows or adds up, and the rows it counts. */
export function countedIn(
  tables: Counted[],
  { sql = '', columns = [] }: { sql?: string | undefined; columns?: string[] },
): Counted[] {
  const text = code(sql);
  const names = (name: string) =>
    new RegExp(`(?<![\\w$])${escaped(name)}(?![\\w$]|\\s*\\()`, 'i').test(text);
  const shown = new Set(columns);
  const rows = /\bcount\s*\(/i.test(text);
  return tables.flatMap(({ title, as, row, counts }) => {
    if (as && text.trim() && !names(as)) return [];
    const used = counts.filter(({ name }) => shown.has(name) || names(name));
    const found: Counted = { title, ...(rows && row ? { row } : {}), counts: used };
    return used.length || found.row ? [found] : [];
  });
}

/** What one row is. A second sentence often says how many real things it can stand for, so a short text stays whole. */
export const rowWords = (row: string): string =>
  row.length <= longest ? row : firstSentence(row) || row;

/** The same as lines of plain text, for assistants. */
export const countedText = (tables: Counted[]): string[] =>
  tables.flatMap(({ title, row, counts }) => [
    ...(row ? [`One row of ${title}: ${rowWords(row)}`] : []),
    ...counts.map((count) => `${count.name} in ${title}: ${countWords(count)}`),
  ]);
