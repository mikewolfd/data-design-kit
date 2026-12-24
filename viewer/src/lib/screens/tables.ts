/** The tables a reader's own SQL can use: what each is called there, and how it joins to the others. */
import type { ExactBinding } from '../../domain/types';
import type { CompactCatalog } from './compact';
import type { Counted } from './counts';

/** A table the publisher says goes with the one the page is about. */
export type Near = { key: string; here: string[]; there: string[] };
export type SqlTable = {
  /** What it is called in the SQL. */
  name: string;
  alias: string;
  title: string;
  binding: ExactBinding;
  /** What one of its rows is, and what its counts count. */
  counted: Counted;
};

const plainName = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
export const mostTables = 32;

/** A name SQL accepts for a table, kept apart from the names already in use, whatever their capitals. */
export function tableName(alias: string, taken: string[]): string {
  const used = new Set(taken.map((name) => name.toLowerCase()));
  const start = plainName.test(alias)
    ? alias
    : `${/^[A-Za-z_]/.test(alias) ? '' : 't_'}${alias.replace(/[^A-Za-z0-9_-]+/g, '_')}`.slice(
        0,
        120,
      );
  let name = start;
  for (let at = 2; used.has(name.toLowerCase()); at += 1) name = `${start.slice(0, 120)}_${at}`;
  return name;
}

/** A name as it has to be written in SQL. Only small letters, digits and _ can go without quotes. */
export const inSql = (name: string): string =>
  /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;

/** The line that joins an added table to the one the page is about, by the columns the publisher states. */
export function joinLine(from: string, to: string, { here, there }: Near): string {
  const pairs = here.map(
    (column, at) => `${inSql(from)}.${inSql(column)} = ${inSql(to)}.${inSql(there[at]!)}`,
  );
  return `JOIN ${inSql(to)} ON ${pairs.join(' AND ')}`;
}

/** The stated links of one dataset, one for each table at the other end. Links into nested values can't be written this way. */
export function nearOf({ joins }: Pick<CompactCatalog, 'joins'>, key: string): Near[] {
  const near = new Map<string, Near>();
  for (const { from, to, fromColumns, toColumns } of joins) {
    const other = from === key ? to : to === key ? from : undefined;
    if (!other || near.has(other) || fromColumns.length !== toColumns.length) continue;
    if ([...fromColumns, ...toColumns].some((column) => !column || column.includes('.'))) continue;
    near.set(
      other,
      from === key
        ? { key: other, here: fromColumns, there: toColumns }
        : { key: other, here: toColumns, there: fromColumns },
    );
  }
  return [...near.values()];
}
