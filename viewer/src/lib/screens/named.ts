/** The real things behind a table's ID numbers: which column leads where, and what each row there is called. */
import { exactObjectEntries } from '../../domain/exact';
import { matchesWhenDiscriminator } from '../../domain/row-actions';
import type {
  ExactBinding,
  ExactValue,
  ReadRequest,
  RelationshipWhenDiscriminator,
} from '../../domain/types';
import { sameFamily } from '../../../style-guide/src/data/search';
import { rowHref } from './follow';
import type { Ask } from './read';
import { blankWords, cell, isGroup, valueText, type Row } from './rows';

/** A stated link from a column to the one row it names in another table. */
export type NameLink = {
  /** The column whose value stands for the thing. */
  column: string;
  sourceFields: string[];
  targetFields: string[];
  when?: RelationshipWhenDiscriminator;
  catalogId: string;
  catalogSha256: string;
  binding: ExactBinding;
  /** The dataset's short name and title. */
  dataset: string;
  title: string;
  /** The columns that together name a row there. Empty when none does. */
  names: string[];
  /** All the IDs in one read, one read for each, or none because the table is too large to search while someone waits. */
  way: 'together' | 'each' | 'large';
};
/** What a table's own catalog says about its IDs, for choosing the columns a page shows. */
export type Linked = {
  /** The table only joins others, so both ends come first and no chart is drawn. */
  joins?: boolean;
  /** The columns whose names are worth a place on the page. */
  show: string[];
  /** Every column a link needs, sent along with the rows even where it isn't shown. */
  carry: string[];
};
export type Named = { text?: string; href: string; title: string };

const whole = [
  'canonical_name',
  'display_name',
  'full_name',
  'name_official_full',
  'name',
  'title',
  'pref_label',
  'label',
  'case_name',
  'legal_business_name',
  'organization_name',
  'document_title',
];
const parts = [
  ['name_first', 'name_last'],
  ['first_name', 'last_name'],
  ['given_name', 'family_name'],
];

/**
 * The columns that name a row of a table: one that says so plainly, a first and a last name, or a name for what
 * the table lists, such as `county_name` in a table of counties. A name of something else in the row, such as a
 * bill's sponsor, is never taken for the row's own.
 */
export function nameFields(columns: string[], alias: string): string[] {
  const has = new Map(columns.map((name) => [name.toLowerCase(), name]));
  const plain = whole.find((name) => has.has(name));
  if (plain) return [has.get(plain)!];
  const person = parts.find((pair) => pair.every((name) => has.has(name)));
  if (person) return person.map((name) => has.get(name)!);
  const listed = alias.toLowerCase().split(/[^a-z]+/);
  const own = columns.find((name) => {
    const stem = /^([a-z]+)_(?:name|title|full)$/i.exec(name)?.[1]?.toLowerCase();
    return (
      stem && listed.some((word) => word === stem || (word.length > 2 && sameWord(word, stem)))
    );
  });
  return own ? [own] : [];
}
const sameWord = (one: string, other: string) =>
  sameFamily(one.replace(/ies$/, 'y').replace(/s$/, ''), other);

const usable = (value: unknown) => blankWords(value) === undefined && !isGroup(value);
const keyIn = (row: Row, fields: string[]): string | undefined =>
  fields.every((name) => usable(cell(row, name)))
    ? JSON.stringify(fields.map((name) => valueText(cell(row, name))))
    : undefined;

/** Which of a column's links a row takes: some hold only for some rows, such as people and not companies. */
export const linksFor = (links: NameLink[], column: string, row: Row): NameLink[] =>
  links.filter(
    (link) =>
      link.column === column &&
      matchesWhenDiscriminator(row, link.when) &&
      keyIn(row, link.sourceFields) !== undefined,
  );

const whereIn = (row: Row, link: NameLink): Row =>
  Object.fromEntries(
    link.targetFields.map((name, at) => [name, cell(row, link.sourceFields[at]!)]),
  ) as Row;
const linkId = ({ catalogId, dataset, targetFields }: NameLink) =>
  [catalogId, dataset, ...targetFields].join('|');
/** What one lookup is remembered by, so moving between rows never asks twice. */
export const lookupKey = (row: Row, link: NameLink): string =>
  `${linkId(link)}|${keyIn(row, link.sourceFields)}`;

export const recordHref = (row: Row, link: NameLink): string =>
  rowHref({ catalog: link.catalogId, dataset: link.dataset }, whereIn(row, link));

/** The name of each row asked for, `null` where the table has no such row or gives it no name. */
export async function readNames(
  ask: Ask,
  link: NameLink,
  rows: Row[],
): Promise<Map<string, { name?: string } | null>> {
  const wanted = new Map(rows.map((row) => [lookupKey(row, link), row]));
  const base = {
    ...link.binding,
    catalogId: link.catalogId,
    catalogSha256: link.catalogSha256,
    columns: [...new Set([...link.targetFields, ...link.names])],
  };
  const read = async (filters: NonNullable<ReadRequest['filters']>, limit: number) => {
    const result = await ask({ ...base, filters, limit });
    if (result.status !== 'ok' || !Array.isArray(result.rows))
      throw new Error(result.error?.message ?? 'The names were not returned.');
    /* A read that ran out of time has not shown that a row is missing. */
    if (result.outcome === 'incomplete' && result.rows.length < limit)
      throw new Error('The table was not read to its end.');
    return result.rows;
  };
  const found =
    link.way === 'together'
      ? await read(
          [
            {
              column: link.targetFields[0]!,
              op: 'in',
              value: [...wanted.values()].map((row) => cell(row, link.sourceFields[0]!)),
            },
          ],
          100,
        )
      : (
          await Promise.all(
            [...wanted.values()].map((row) =>
              read(
                exactObjectEntries(whereIn(row, link)).map(([column, value]) => ({
                  column,
                  op: 'eq' as const,
                  value: value as ExactValue,
                })),
                2,
              ),
            ),
          )
        ).flat();
  const said = new Map<string, Set<string>>();
  for (const row of found) {
    const key = `${linkId(link)}|${keyIn(row, link.targetFields)}`;
    const text = link.names
      .map((name) => cell(row, name))
      .filter(usable)
      .map(valueText)
      .join(' ');
    said.set(key, (said.get(key) ?? new Set()).add(text));
  }
  return new Map(
    [...wanted.keys()].map((key) => {
      const names = said.get(key);
      /* Two rows that call it different things name nothing. */
      const [name] = names?.size === 1 ? names : [];
      return [key, names ? (name ? { name } : {}) : null];
    }),
  );
}
