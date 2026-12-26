/** Where to look for a subject that no table is about: in the titles of tables that take in every subject. */
import { withoutAccents, withoutAccentsSql } from '../../domain/order';
import { mentions } from './mentions';
import { personIn, type Named } from './person';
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

export type PeopleTable = { entry: Entry; column: string };

/** The tables with a person in each row that open, and the person to look for in them. Nothing when nobody may be meant. */
export function peopleTables(
  query: string,
  entries: Entry[],
): { named: Named; tables: PeopleTable[] } | undefined {
  const named = personIn(query);
  if (!named || (named.unlikely && search(entries, query).some((match) => !match.passing)))
    return undefined;
  const tables = entries.flatMap((entry) => {
    const column = entry.columns.find((name) => lastName.test(name));
    return entry.rows && !entry.kept && column && isPerson.test(entry.row ?? '')
      ? [{ entry, column }]
      : [];
  });
  return tables.length > 0 ? { named, tables } : undefined;
}

/**
 * The tables of people that have the person who was searched for, then the tables of every subject that are here and
 * still have the column to look in. None of the second when a table is about the subject. `having` lists the tables
 * whose rows were checked and have that person.
 */
export function lookouts(
  query: string,
  entries: Entry[],
  subjects: SubjectPick[],
  having: string[],
): Lookout[] {
  const meant = having.length > 0 ? peopleTables(query, entries) : undefined;
  const named = (meant?.tables ?? [])
    .filter(({ entry }) => having.includes(entry.id))
    .map(({ entry, column }) => ({
      entry,
      holds: entry.title,
      column,
      text: meant!.named.last,
      person: true,
    }))
    .sort((a, b) => b.entry.joins - a.entry.joins);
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
      ? mentions(withoutAccentsSql(`"${column}"`), withoutAccents(text))
      : mentions(`"${column}"`, text)
  }`;
