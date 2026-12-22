/** Words the new screens show in place of publisher and storage names. Exact names stay one step away. */
import {
  columnWords,
  looksLikeName,
  sharedThing,
  splitTitle,
} from '../../../style-guide/src/data/words';
import type { CatalogDataset, CatalogField, CatalogSnapshot } from '../../domain/types';

export { columnWords, count, firstSentence, typeWords } from '../../../style-guide/src/data/words';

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
};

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

export function columnsOf(fields: CatalogField[] | undefined): Column[] {
  return (fields ?? []).map((field) => {
    const inside = inner(field);
    const says = field.description?.replaceAll('`', '').trim();
    const given = field.businessName?.trim();
    return {
      name: field.name,
      label: given && given.length <= 60 && !looksLikeName(given) ? given : columnWords(field.name),
      type: field.logicalType ?? '',
      ...(says ? { says } : {}),
      ...(inside.length ? { inside } : {}),
    };
  });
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
