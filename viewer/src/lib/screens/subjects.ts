/** Where to look for a subject that no table is about: in the titles of tables that take in every subject. */
import { withoutAccents, withoutAccentsSql } from '../../domain/order';
import { mentions } from './mentions';
import { personIn, type Named } from './person';
import { search, topicOf, triedAlone } from '../../../style-guide/src/data/search';
import { statesIn } from '../../../style-guide/src/data/places';
import type { Entry as Table } from '../../../style-guide/src/data/types';
import { placeOf, screenHref } from './links';
import { columnWords } from './names';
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
  /** `column` holds names of things, such as drugs, and a row was found with `text` in it. */
  thing?: boolean;
};

/** A title can mention any subject. A name is of one thing, so its rows are checked before the table is offered. */
const isNames = (column: string) => /(^|_)name$/i.test(column);

/** Each column is one more read for a search that finds nothing. */
const mostNames = 3;

const singular = (text: string) => (/[^aeious]s$/i.test(text) ? text.slice(0, -1) : text);

const lastName = /^(name_last|last_name|surname)$/;
/** "One member of Congress." and "One judge in one saved copy", but not "One member's seat". */
const isPerson = /^one (person|member|judge|senator|representative|official|candidate)(?![\w'’])/i;

/** Words that ask for an amount, whichever word the table itself uses for it. */
const asksAmount = /^(costs?|prices?|spend|spent|spending|total)$/i;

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

/** What a check that found the thing is called, because a table can have several columns to look in. */
export const thingKey = ({ entry, column }: Lookout): string => `${entry.id}|${column}`;

/**
 * The tables that may name what was searched for, such as a drug, where no table is about it. Words that say what the
 * table is about are left out, so "Medicare insulin" looks for insulin in Medicare's spending.
 */
export function namesTables(query: string, entries: Entry[], subjects: SubjectPick[]): Lookout[] {
  const picks = subjects.filter(({ column }) => isNames(column));
  if (!picks.length || search(entries, query).some((match) => !match.passing)) return [];
  const states = statesIn(query).map(({ name }) => name);
  const words = triedAlone(query).filter(
    (word) => !states.includes(word) && !asksAmount.test(word),
  );
  return picks.flatMap(({ id, column, holds }) => {
    const entry = entries.find((item) => item.id === id);
    if (!entry?.rows || entry.kept || !entry.columns.includes(column)) return [];
    const text = words.filter((word) => search([entry], word).length === 0).join(' ');
    if (!text) return [];
    /* A drug has a generic name, a brand name and a maker, and people search for any of them. */
    const names = [column, ...entry.columns.filter((name) => name !== column && isNames(name))];
    return names
      .slice(0, mostNames)
      .map((name) => ({ entry, holds, column: name, text: singular(text), thing: true }));
  });
}

/**
 * The tables of people that have the person who was searched for, then the tables of every subject that are here and
 * still have the column to look in. None of the second when a table is about the subject. `having` lists the tables
 * whose rows were checked and have that person or name.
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
  /* One way into a table is enough, even where two of its names have it. */
  const things = namesTables(query, entries, subjects)
    .filter((thing) => having.includes(thingKey(thing)))
    .filter(({ entry }, at, all) => all.findIndex((other) => other.entry.id === entry.id) === at);
  const topic = topicOf(query);
  if (!topic || search(entries, topic).some((match) => !match.passing))
    return [...named, ...things];
  const here = new Map(entries.map((entry) => [entry.id, entry]));
  const inTitles = subjects
    .filter(({ column }) => !isNames(column))
    .flatMap(({ id, column, holds }) => {
      const entry = here.get(id);
      return entry?.rows && !entry.kept && entry.columns.includes(column)
        ? [{ entry, holds, column, text: singular(topic) }]
        : [];
    });
  return [...named, ...things, ...inTitles];
}

export const lookoutHref = ({ entry, column, text, person, thing }: Lookout): string =>
  person || thing
    ? screenHref('table', placeOf(entry.id), { find: column, has: text })
    : screenHref('ask', placeOf(entry.id), {
        q: 'mention',
        'with.column': column,
        'with.text': text,
      });

/** What the link leads to, in words. */
export const lookoutSays = ({ holds, text, person, thing, column }: Lookout): string =>
  person
    ? `${holds} with the last name “${text}”`
    : `${holds} with “${text}” in the ${thing ? columnWords(column).toLowerCase() : 'title'}`;

/** The same question as SQL, for an assistant. */
export const lookoutSql = ({ entry, column, text, person }: Lookout): string =>
  `SELECT * FROM "${placeOf(entry.id).dataset}" WHERE ${
    person
      ? mentions(withoutAccentsSql(`"${column}"`), withoutAccents(text))
      : mentions(`"${column}"`, text)
  }`;
