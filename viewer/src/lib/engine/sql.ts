/** What the engine in the reader's browser is told to run, and how its answer is read. No browser needed. */
import { canonicalNumber, isExactNumber, nonFinite } from '../../domain/exact';
import { withoutAccentsSql, type SortAs } from '../../domain/order';
import type { ExactObject, ExactValue } from '../../domain/types';

/** One table a question reads, and the files its rows are in. */
export type OpenTable = {
  name: string;
  urls: string[];
  /** The columns the catalog shows. Left out when it shows all of them. */
  columns?: string[];
  /** Columns that hold lists or groups, and the parts of each that the catalog shows, as `partName` writes them. */
  inside?: Record<string, string[]>;
  bytes?: number;
};
/** A column's name and the engine's word for what it holds. */
export type Typed = { name: string; type: string };

const named = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
export const fileList = (table: OpenTable) =>
  `read_parquet([${table.urls.map(quoted).join(', ')}]${table.urls.length > 1 ? ', hive_partitioning = true' : ''})`;

type Part = (string | true)[];
/** One part of a list or group: the names that lead to it, and `true` for the items of a list. */
export const partName = (part: Part) => JSON.stringify(part);

/** Every part of a list or group, read from its type, such as `STRUCT(party VARCHAR)[]`. Nothing for a type that isn't understood. */
export function partsOf(type: string): string[] | undefined {
  const words = type.match(/"(?:[^"]|"")*"|'(?:[^']|'')*'|\[\d*\]|[(),]|[^\s"'(),[\]]+/g) ?? [];
  let at = 0;
  const read = (): Part[] | undefined => {
    let parts: Part[] = [];
    if (words[at] === 'STRUCT') {
      at += 1;
      do {
        at += 1;
        const word = words[at++];
        const inside = read();
        if (!word || !inside) return undefined;
        const name = word.startsWith('"') ? word.slice(1, -1).replaceAll('""', '"') : word;
        parts.push([name], ...inside.map((part) => [name, ...part]));
      } while (words[at] === ',');
      if (words[at++] !== ')') return undefined;
    } else {
      /* The parts of these have no names the catalog could list. */
      if (/^(MAP|UNION|VARIANT|JSON|GEOMETRY)$/.test(words[at] ?? '')) return undefined;
      const start = at;
      /* A plain type can have brackets of its own, as in DECIMAL(9,2). */
      for (let depth = 0; at < words.length; at += 1) {
        const word = words[at]!;
        if (!depth && /^[,)[]/.test(word)) break;
        depth += word === '(' ? 1 : word === ')' ? -1 : 0;
      }
      if (at === start) return undefined;
    }
    for (; words[at]?.startsWith('['); at += 1)
      parts = [[true], ...parts.map((part): Part => [true, ...part])];
    return parts;
  };
  const parts = read();
  return parts && at === words.length ? parts.map(partName) : undefined;
}

/** A list or group can be read when the catalog shows every part of it that is in the file. */
function shownWhole(table: OpenTable, { name, type }: Typed): boolean {
  const shown = Object.hasOwn(table.inside ?? {}, name) ? table.inside![name]! : undefined;
  const parts = shown && partsOf(type);
  if (!shown || !parts?.length) return false;
  const under = (part: string, all: string[]) =>
    all.some((other) => other.startsWith(`${part.slice(0, -1)},`));
  /* Text can hold a group too, as JSON. Its parts can't be checked, so what the catalog calls a group must be one in the file. */
  return parts.every((part) => shown.includes(part) && (under(part, parts) || !under(part, shown)));
}

/** What a reader can do about an error that comes from a list or group. */
export function hintFor(error: string, tables: OpenTable[]): string {
  const missing = /Referenced column "((?:[^"]|"")*)" not found/.exec(error)?.[1];
  if (missing && tables.some(({ inside }) => inside && Object.hasOwn(inside, missing)))
    return `\n\n“${missing}” is left out of SQL, because its file holds parts that the catalog doesn’t show.`;
  return /because it is not a struct|Could not find key|No function matches[^]*?(STRUCT\(|\[\])/.test(
    error,
  )
    ? '\n\nThis column holds a list or a group. Open a list first, then name a part of each item: SELECT item."some-part" FROM my_table, unnest(my_column) AS t(item). Names with a hyphen need double quotes.'
    : '';
}

/** A table the reader's SQL can name. It holds only the columns the catalog shows. */
export function tableSql(table: OpenTable, found: Typed[]): string {
  const shown = found
    .filter(
      (column) =>
        !table.columns || table.columns.includes(column.name) || shownWhole(table, column),
    )
    .map(({ name }) => name);
  if (!shown.length) throw new Error(`No column of ${table.name} can be read here.`);
  return `CREATE VIEW ${named(table.name)} AS SELECT ${shown.map(named).join(', ')} FROM ${fileList(table)}`;
}

/** From here on, SQL can read these files and nothing else, and can't change that. */
export const lockSql = (tables: OpenTable[]): string[] => [
  `SET allowed_paths = [${tables.flatMap((table) => table.urls.map(quoted)).join(', ')}]`,
  'SET enable_external_access = false',
  'SET lock_configuration = true',
];

/** Names that lead only to the engine itself: its settings, secrets, logs and lists of what it holds. */
const ownNames =
  /\b(?:duckdb_\w+|pragma_\w+|sqlite_(?:temp_)?(?:master|schema)|information_schema|pg_(?!typeof\b|size_pretty\b|timezone_names\b)[a-z]\w*)/i;
/** Functions that read a setting, change the engine, or run SQL that is hidden inside a value. */
const ownCalls =
  /\b(?:current_setting|which_secret|current_query|query|query_table|json_execute_serialized_sql|sql_auto_complete|check_peg_parser|write_log|truncate_duckdb_logs|(?:force_)?checkpoint|(?:enable|disable)_(?:logging|profiling)|(?:add|remove)_grammar_extension|(?:create|destroy|register|deregister)_external_resource(?:_type)?)"?[\s\u200b-\u200f\u2060]*(?:\(|\/\*|--)/i;
/** "SHOW threads" tells a setting. It can stand where a question can: first, in brackets, after UNION and its like, or after a comment. */
const shows =
  /(?:^|\(|\*\/|--[^\n\r]*[\n\r]|\b(?:union|intersect|except|all|distinct|name|describe|desc|summarize)\b)[\s\u200b-\u200f\u2060]*show\b/i;

/** Functions that open a file by its address. A table's own columns can be hidden there, and only its name leaves them out. */
const fileCalls = /\b(?:read_\w+|parquet_\w+|sniff_csv)"?[\s\u200b-\u200f\u2060]*(?:\(|\/\*|--)/i;
/** An address in quotes can stand where a table's name can. */
const fileNames = /"[^"]*:\/\/[^"]*"|["'][^"']*\/[^"']*\.parquet\b[^"']*["']/i;

/**
 * Refuses SQL about the engine instead of the data. No question needs it. The whole text is searched, comments and
 * quoted values too, so there is no way of writing a name that this reads differently from the engine.
 */
function aboutData(sql: string): string {
  const file = (fileCalls.exec(sql) ?? fileNames.exec(sql))?.[0];
  if (file !== undefined)
    throw new Error(
      `Permission Error: SQL here reads a table by its name, not by the address of its file. Take out ${file.replace(/[^\w"']+$/, '')}.`,
    );
  const found = (ownNames.exec(sql) ?? ownCalls.exec(sql) ?? shows.exec(sql))?.[0];
  if (found === undefined) return sql;
  const word = /\w+/.exec(found.replace(/^[^]*(?=show$)/i, ''))![0];
  throw new Error(
    `Permission Error: SQL here can read the tables of this catalog, not the query engine’s own settings and lists. Take out “${word}”.`,
  );
}

/** The reader's SQL becomes a table inside ours, so only a question can run, never a command. Prepare the result: that refuses a second statement. */
export const inner = (sql: string) => `(\n${aboutData(sql.trim()).replace(/;+\s*$/, '')}\n)`;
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

const days = ['%d-%b-%Y', '%d %b %Y', '%d %B %Y', '%b %d, %Y', '%B %d, %Y', '%b %d %Y', '%B %d %Y'];
const clocks = ['', ', %I:%M %p', ' %I:%M %p', ', %H:%M', ' %H:%M', ' %H:%M:%S'];
/** What to sort a column by, whether the file keeps its values as text or not. Blanks come last, as on the page. */
function orderSql({ column, direction, as }: SheetOrder): string {
  const text = `trim(CAST(${named(column)} AS VARCHAR))`;
  const formats = ['%Y-%m', ...days.flatMap((day) => clocks.map((clock) => `${day}${clock}`))];
  const keys = {
    words: [`nullif(lower(${text}), '')`],
    /* Long record numbers that share their first digits are told apart by the value itself. */
    number: [
      `TRY_CAST(regexp_replace(regexp_replace(${text}, '^\\((.*)\\)$', '-\\1'), '[$€£,%\\s]', '', 'g') AS DOUBLE)`,
      named(column),
    ],
    date: [
      `coalesce(TRY_CAST(${text} AS TIMESTAMP), try_strptime(regexp_replace(${text}, '\\s+', ' ', 'g'), [${formats.map(quoted).join(', ')}]))`,
    ],
  };
  const by = as ? keys[as] : [named(column)];
  return by.map((key) => `${key} ${direction === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`).join(', ');
}
export type SheetOrder = { column: string; direction: 'asc' | 'desc'; as?: SortAs };

/** The SQL behind a whole table, or the part of it that matches what the reader chose, in the order they chose. */
export function rowsSql(
  table: string,
  filters: { column: string; value: ExactValue; part?: boolean }[],
  order?: SheetOrder,
): string {
  const said = (value: ExactValue) => {
    if (typeof value === 'boolean') return String(value);
    if (isExactNumber(value)) return canonicalNumber(value.$number);
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'string') return quoted(value);
    throw new Error('This filter can’t be asked of a whole table.');
  };
  const where = filters.map(({ column, value, part }) =>
    part
      ? `contains(${withoutAccentsSql(`lower(${named(column)})`)}, ${withoutAccentsSql(`lower(${said(value)})`)})`
      : `${named(column)} = ${said(value)}`,
  );
  return `SELECT * FROM ${named(table)}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}${order ? ` ORDER BY ${orderSql(order)}` : ''}`;
}

const zoned = /^TIMESTAMP WITH TIME ZONE$/;
/** A time with a zone arrives in UTC. Spreadsheets read no zone, so the column's name says it. */
export const sheetName = ({ name, type }: Typed) => (zoned.test(type) ? `${name} (UTC)` : name);

/** Every value as the text a spreadsheet reads. The engine writes it, so numbers keep every digit. */
export function sheetSql(sql: string, columns: Typed[], limit: number): string {
  const shown = columns.map(({ name, type }) =>
    nested.test(type) && !lossyInside.test(type)
      ? named(name)
      : `CAST(${named(name)} AS VARCHAR) AS ${named(name)}`,
  );
  return `SELECT ${shown.join(', ')} FROM ${inner(sql)} LIMIT ${limit + 1}`;
}

/** One value for a spreadsheet, from what `sheetSql` gives. */
export const sheetValue = (value: unknown, type: string): ExactValue =>
  typeof value !== 'string'
    ? insideValue(value)
    : zoned.test(type)
      ? value.replace(/\+00$/, '')
      : value;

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
