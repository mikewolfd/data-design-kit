/** What the engine in the reader's browser is told to run, and how its answer is read. No browser needed. */
import { canonicalNumber, nonFinite } from '../../domain/exact';
import type { ExactObject, ExactValue } from '../../domain/types';

/** One table a question reads, and the files its rows are in. */
export type OpenTable = {
  name: string;
  urls: string[];
  /** The columns the catalog shows. Left out when it shows all of them. */
  columns?: string[];
  bytes?: number;
};

const named = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
export const fileList = (table: OpenTable) =>
  `read_parquet([${table.urls.map(quoted).join(', ')}]${table.urls.length > 1 ? ', hive_partitioning = true' : ''})`;

/** A table the reader's SQL can name. It holds only the columns the catalog shows. */
export function tableSql(table: OpenTable, found: string[]): string {
  const shown = table.columns ? found.filter((name) => table.columns!.includes(name)) : found;
  if (!shown.length) throw new Error(`No column of ${table.name} can be read here.`);
  return `CREATE VIEW ${named(table.name)} AS SELECT ${shown.map(named).join(', ')} FROM ${fileList(table)}`;
}

/** From here on, SQL can read these files and nothing else, and can't change that. */
export const lockSql = (tables: OpenTable[]): string[] => [
  `SET allowed_paths = [${tables.flatMap((table) => table.urls.map(quoted)).join(', ')}]`,
  'SET enable_external_access = false',
  'SET lock_configuration = true',
];

export type Typed = { name: string; type: string };
/** The reader's SQL becomes a table inside ours, so only a question can run, never a command. Prepare the result: that refuses a second statement. */
export const inner = (sql: string) => `(\n${sql.trim().replace(/;+\s*$/, '')}\n)`;
const plainNumber = /^(U?(TINY|SMALL)INT|U?INTEGER|FLOAT|DOUBLE|BOOLEAN|VARCHAR)$/;
const longNumber = /^(DECIMAL|U?BIGINT|U?HUGEINT)(\(|$)/;
const nested = /^STRUCT|^MAP|\[\d*\]$/;
/* Inside a group these arrive as counts of days or unscaled digits, so the whole group is read as text. */
const lossyInside = /DECIMAL|DATE|TIME|HUGEINT/;

/** One row more than is shown, so the page can say whether there are others. */
export function answerSql(sql: string, columns: Typed[], limit: number): string {
  const shown = columns.map(({ name, type }) =>
    plainNumber.test(type) || (nested.test(type) && !lossyInside.test(type))
      ? named(name)
      : `CAST(${named(name)} AS VARCHAR) AS ${named(name)}`,
  );
  return `SELECT ${shown.join(', ')} FROM (SELECT * FROM ${inner(sql)} LIMIT ${limit + 1})`;
}

const safe = (text: string): ExactValue => {
  const near = Number(text);
  return canonicalNumber(String(near)) === canonicalNumber(text) ? near : { $number: text };
};
export const objectFrom = (entries: [string, ExactValue][]): ExactObject =>
  entries.some(([name]) => name.startsWith('$') || name === '__proto__')
    ? { $object: entries }
    : Object.fromEntries(entries);

function insideValue(value: unknown): ExactValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return safe(String(value));
  if (typeof value === 'number') return Number.isFinite(value) ? value : nonFinite(value);
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (Symbol.iterator in Object(value) && !(value instanceof Map))
    return [...(value as Iterable<unknown>)].map((item) =>
      /* A map gives its pairs one at a time. */ Array.isArray(item) && item.length === 2
        ? objectFrom([
            ['key', insideValue(item[0])],
            ['value', insideValue(item[1])],
          ])
        : insideValue(item),
    );
  return objectFrom(
    Object.entries(value as Record<string, unknown>).map(([name, item]) => [
      name,
      insideValue(item),
    ]),
  );
}

/** One value as the rest of the site holds it: numbers never lose digits, and times are written the standard way. */
export function valueFrom(value: unknown, type: string): ExactValue {
  if (typeof value !== 'string') return insideValue(value);
  if (longNumber.test(type)) return safe(value);
  if (/^TIMESTAMP/.test(type)) return value.replace(/^(\S+) /, '$1T').replace(/\+00$/, 'Z');
  return value;
}
