/** Words the new screens show in place of publisher and storage names. Exact names stay one step away. */
import type { CodeList } from './codes';
import { saysNothing } from './plainly';
import {
  columnWords,
  looksLikeName,
  sharedThing,
  splitTitle,
} from '../../../style-guide/src/data/words';
import type { CatalogDataset, CatalogField, CatalogSnapshot } from '../../domain/types';

export {
  columnWords,
  count,
  firstSentence,
  lower,
  typeWords,
} from '../../../style-guide/src/data/words';

const tablesNamed = 5;
/** The first few tables by name, then how many others there are. */
export const firstTables = (names: string[]): string[] => {
  const others = names.length - tablesNamed;
  return others > 0
    ? [...names.slice(0, tablesNamed), `${others} other ${others === 1 ? 'table' : 'tables'}`]
    : names;
};

export type PlainTitle = {
  title: string;
  /** Build wording the publisher left on the end, kept for the exact names. */
  titleNote?: string;
  /** The stored name the title was made from, when the publisher gave none. */
  madeFrom?: string;
};

/** The publisher's own title, in full. A missing one falls back to its product, then to its name in words. */
export function plainTitle(snapshot: CatalogSnapshot, dataset: CatalogDataset): PlainTitle {
  const given =
    dataset.title?.trim() ||
    snapshot.definitions?.[dataset.alias]?.businessName?.trim() ||
    dataset.alias;
  if (!looksLikeName(given)) return splitTitle(given);
  const alone = snapshot.catalog.products.find(
    (product) =>
      product.name?.trim() &&
      product.ports.length === 1 &&
      product.ports[0]!.dataset === dataset.alias,
  );
  return { title: alone?.name?.trim() || columnWords(given), madeFrom: given };
}

/** What two datasets share when they join. A column called only "code" is named by the side that says more. */
export function thingOf(fromColumns: string[], toColumns: string[], listTitle: string): string {
  const vague = /^(id|key|code|name|number|value)$/i;
  const columns =
    toColumns.length === 1 && vague.test(toColumns[0]!) && !vague.test(fromColumns[0] ?? 'id')
      ? fromColumns
      : toColumns;
  const said = sharedThing(columns, listTitle);
  const plain = said.replace(/ (id|key|uuid)$/i, '');
  return vague.test(plain) ? `${plain} in ${listTitle}` : plain;
}

export type Column = {
  name: string;
  label: string;
  type: string;
  says?: string;
  /** Names inside a list or group, so they can be found too. */
  inside?: string[];
  /** What its values stand for, where the publisher says. */
  codes?: CodeList[];
  /** Other names the publisher gives it. */
  also?: string[];
} & ColumnUse;

/** What the publisher says a column is for, in the words of Apache Ossie. Without it the pages go by names and values. */
export type ColumnUse = {
  /** It says when a row happened, or it is a time that doesn't. */
  time?: boolean;
  /** Its numbers must not be added up or drawn as amounts. */
  notAmount?: true;
};

/** The other names of a table or column that are still in use, once each. */
export const synonymsOf = (field: CatalogField | undefined): string[] => {
  const all: unknown[] = Array.isArray(field?.synonyms) ? field.synonyms : [];
  const names = all.flatMap((item) => {
    const { synonym, status } = (item ?? {}) as { synonym?: unknown; status?: unknown };
    const used = status !== 'deprecated' && status !== 'retired';
    return used && typeof synonym === 'string' && synonym.trim() ? [synonym.trim()] : [];
  });
  return [...new Set(names)];
};

function useOf(field: CatalogField): ColumnUse {
  const own = Array.isArray(field.customProperties) ? field.customProperties : [];
  const said = own.find(
    (item: unknown) =>
      (item as { vendor?: unknown } | null)?.vendor === 'ddk' &&
      (item as { property?: unknown }).property === 'semantics',
  ) as { value?: { is_time?: unknown; default_aggregation?: unknown } } | undefined;
  const { is_time: time, default_aggregation: adds } = said?.value ?? {};
  return {
    ...(typeof time === 'boolean' ? { time } : {}),
    ...(adds === 'none' ? { notAmount: true } : {}),
  };
}

function inner(field: CatalogField, depth = 0): string[] {
  if (depth > 6) return [];
  const own = field.items ? inner(field.items, depth + 1) : [];
  return [
    ...own,
    ...(field.properties ?? []).flatMap((child) => [
      child.businessName?.trim() || columnWords(child.name),
      ...inner(child, depth + 1),
    ]),
  ];
}

/** Columns such as `name` and `Name` read the same in words, so they keep the names they are stored under. */
export function apart<T extends { name: string; label: string }>(columns: T[]): T[] {
  const uses = new Map<string, number>();
  for (const { label } of columns)
    uses.set(label.toLowerCase(), (uses.get(label.toLowerCase()) ?? 0) + 1);
  return columns.map((column) =>
    uses.get(column.label.toLowerCase())! > 1 ? { ...column, label: column.name } : column,
  );
}

export function columnsOf(fields: CatalogField[] | undefined): Column[] {
  const columns = (fields ?? []).map((field): Column => {
    const inside = inner(field);
    const text = field.description?.replaceAll('`', '').trim();
    /* A description that only repeats the name is the same as none. */
    const says = text && !saysNothing(field.name, text) ? text : undefined;
    const given = field.businessName?.trim();
    const also = synonymsOf(field);
    return {
      name: field.name,
      label: given && given.length <= 60 && !looksLikeName(given) ? given : columnWords(field.name),
      type: field.logicalType ?? '',
      ...(says ? { says } : {}),
      ...(inside.length ? { inside } : {}),
      ...(also.length ? { also } : {}),
      ...useOf(field),
    };
  });
  return apart(columns);
}

const day = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });
/** A recorded date, said once and without a guess about the time zone. */
export function dayWords(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : day.format(date);
}

const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
export function sizeWords(bytes: number): string {
  let value = bytes;
  let at = 0;
  while (value >= 1000 && at < units.length - 1) {
    value /= 1000;
    at += 1;
  }
  return `${value >= 10 || at === 0 ? Math.round(value) : value.toFixed(1)} ${units[at]}`;
}

const letters = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');
/** A title that only repeats the stored name was written for a computer, so a list never opens on it. */
export const namedForComputers = ({ id, title }: { id: string; title: string }) =>
  letters(title) === letters(id.slice(id.indexOf('/') + 1));
