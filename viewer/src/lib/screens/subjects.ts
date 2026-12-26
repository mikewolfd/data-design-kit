/** Where to look for a subject that no table is about: in the titles of tables that take in every subject. */
import { mentions } from './mentions';
import { search, topicOf } from '../../../style-guide/src/data/search';
import type { Entry as Table } from '../../../style-guide/src/data/types';
import { placeOf, screenHref } from './links';
import type { SubjectPick } from './picks';

type Entry = Table & { rows?: boolean };

export type Lookout = {
  entry: Entry;
  /** What the table holds, such as "Bills in Congress". */
  holds: string;
  column: string;
  /** What to look for. A plural gives way to its singular, which is found in both. */
  text: string;
};

const singular = (text: string) => (/[^aeious]s$/i.test(text) ? text.slice(0, -1) : text);

/** The tables of every subject that are here and still have the column to look in. None when a table is about the subject. */
export function lookouts(query: string, entries: Entry[], subjects: SubjectPick[]): Lookout[] {
  const topic = topicOf(query);
  if (!topic || search(entries, topic).some((match) => !match.passing)) return [];
  const here = new Map(entries.map((entry) => [entry.id, entry]));
  return subjects.flatMap(({ id, column, holds }) => {
    const entry = here.get(id);
    return entry?.rows && entry.columns.includes(column)
      ? [{ entry, holds, column, text: singular(topic) }]
      : [];
  });
}

export const lookoutHref = ({ entry, column, text }: Lookout): string =>
  screenHref('ask', placeOf(entry.id), {
    q: 'mention',
    'with.column': column,
    'with.text': text,
  });

/** The same question as SQL, for an assistant. */
export const lookoutSql = ({ entry, column, text }: Lookout): string =>
  `SELECT * FROM "${placeOf(entry.id).dataset}" WHERE ${mentions(`"${column}"`, text)}`;
