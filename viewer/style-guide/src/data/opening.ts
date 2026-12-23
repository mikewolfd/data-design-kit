import type { Column } from './types';

/** Above this many columns a table opens with some of them, and the rest wait behind “Choose columns”. */
export const few = 40;

type Kind = 'name' | 'date' | 'amount' | 'other' | 'code';
/** A word in a column's name that marks a code. The name is in lower case. */
export const codeWord = /(?:^|[^a-z])(?:code|id|key|fips|uuid|hash|url|uri|zip)(?:$|[^a-z])/;
const words = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

/** Amounts are often typed as text, such as "-566,000". A leading zero, as in "04013", marks a code. */
const isAmount = (value: string) =>
  /^[-−(]?[$€£]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?\)?$/.test(value) && !/^0\d/.test(value);

function kindOf(column: Column, values: string[], names: Set<string>): Kind {
  const name = words(column.name);
  /* A number beside its own name, such as "Agency" and "Agency name", stands for that name. */
  if (codeWord.test(name) || names.has(`${name} name`) || names.has(`${name}_name`)) return 'code';
  if (/^(?:date|timestamp)$/.test(column.type)) return 'date';
  if (/^(?:number|integer)$/.test(column.type))
    return /(?:^|_| )year$/.test(name) ? 'date' : 'amount';
  if (column.type !== 'string') return 'other';
  if (/(?:^|[_ ])date$/.test(name)) return 'date';
  const said = values.filter((value) => value.trim());
  if (said.length > 0 && said.every(isAmount)) return 'amount';
  return said.length > 0 && said.every((value) => /^\d+$/.test(value)) ? 'code' : 'other';
}

/**
 * The columns a table opens with: what each row is called, then dates, amounts, other words, and codes last.
 * Inside each group the publisher's order stays. When the amounts are years and don't all fit, the newest do.
 */
export function openWith(columns: Column[], rows: unknown[][] = [], limit = few): string[] {
  const values = columns.map((_, at) => rows.map((row) => String(row[at] ?? '')));
  const names = new Set(columns.map((column) => words(column.name)));
  const kinds = columns.map((column, at) => kindOf(column, values[at] ?? [], names));
  const of = (kind: Kind) => columns.filter((_, at) => kinds[at] === kind);
  /* The words that differ most from row to row tell the rows apart. Without rows, a name does, or the first column. */
  const spread = (column: Column) => new Set(values[columns.indexOf(column)]).size;
  const said = of('other').filter((column) => column.type === 'string');
  const title =
    (rows.length
      ? said.sort((a, b) => spread(b) - spread(a))[0]
      : said.find((column) => /(?:name|title)$/.test(words(column.name)))) ?? columns[0];
  const rest = (kind: Kind) => of(kind).filter((column) => column !== title);
  const start = [...(title ? [title] : []), ...rest('date')];
  const amounts = rest('amount');
  const room = Math.max(limit - start.length, 0);
  const years = amounts.filter((column) => /^(?:19|20)\d\d$/.test(column.name)).length;
  const kept =
    amounts.length > room && years > amounts.length / 2
      ? amounts.slice(amounts.length - room)
      : amounts;
  return [...start, ...kept, ...rest('other'), ...rest('code')]
    .slice(0, limit)
    .map((column) => column.name);
}

/** Whether a column reads as numbers, so its cells line up on the right. */
export const lineUp = (values: string[]) =>
  values.some(Boolean) && values.every((value) => !value || isAmount(value));
