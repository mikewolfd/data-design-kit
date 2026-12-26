/** Where to look for a subject that no table is about: in the titles of tables that take in every subject. */
import { withoutAccents } from '../../domain/order';
import { mentions } from './mentions';
import { personIn } from './person';
import { search, topicOf } from '../../../style-guide/src/data/search';
import type { Entry as Table } from '../../../style-guide/src/data/types';
import { placeOf, screenHref } from './links';
import type { SubjectPick } from './picks';

type Entry = Table & { rows?: boolean; kept?: unknown };

export type Lookout = {
  entry: Entry;
  /** What the table holds, such as "Bills in Congress". */
  holds: string;
  column: string;
  /** What to look for. A plural gives way to its singular, which is found in both. */
  text: string;
  /** Each row is a person, and `text` is a last name. */
  person?: boolean;
};

const singular = (text: string) => (/[^aeious]s$/i.test(text) ? text.slice(0, -1) : text);

const lastName = /^(name_last|last_name|surname)$/;
/** "One member of Congress." and "One judge in one saved copy", but not "One member's seat". */
const isPerson = /^one (person|member|judge|senator|representative|official|candidate)(?![\w'’])/i;

/** Tables with a person in each row, for a search by someone's name. */
function people(query: string, entries: Entry[]): Lookout[] {
  const person = personIn(query);
  if (!person) return [];
  const text = person.last;
  if (person.unsure && search(entries, text).some((match) => !match.passing)) return [];
  return entries
    .flatMap((entry) => {
      const column = entry.columns.find((name) => lastName.test(name));
      return entry.rows && !entry.kept && column && isPerson.test(entry.row ?? '')
        ? [{ entry, holds: entry.title, column, text, person: true }]
        : [];
    })
    .sort((a, b) => b.entry.joins - a.entry.joins);
}

/**
 * Tables of people, for a search by someone's name, then the tables of every subject that are here and still have the
 * column to look in. None of the second when a table is about the subject.
 */
export function lookouts(query: string, entries: Entry[], subjects: SubjectPick[]): Lookout[] {
  const named = people(query, entries);
  const topic = topicOf(query);
  if (!topic || search(entries, topic).some((match) => !match.passing)) return named;
  const here = new Map(entries.map((entry) => [entry.id, entry]));
  const inTitles = subjects.flatMap(({ id, column, holds }) => {
    const entry = here.get(id);
    return entry?.rows && entry.columns.includes(column)
      ? [{ entry, holds, column, text: singular(topic) }]
      : [];
  });
  return [...named, ...inTitles];
}

export const lookoutHref = ({ entry, column, text, person }: Lookout): string =>
  person
    ? screenHref('table', placeOf(entry.id), { find: column, has: text })
    : screenHref('ask', placeOf(entry.id), {
        q: 'mention',
        'with.column': column,
        'with.text': text,
      });

/** What the link leads to, in words. */
export const lookoutSays = ({ holds, text, person }: Lookout): string =>
  person ? `${holds} with the last name “${text}”` : `${holds} with “${text}” in the title`;

/** The same question as SQL, for an assistant. */
export const lookoutSql = ({ entry, column, text, person }: Lookout): string =>
  `SELECT * FROM "${placeOf(entry.id).dataset}" WHERE ${
    person
      ? mentions(`strip_accents("${column}")`, withoutAccents(text))
      : mentions(`"${column}"`, text)
  }`;
