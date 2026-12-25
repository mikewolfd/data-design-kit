/** What a published list offers beyond links: views that combine two catalogs, tables another site may read, and row search. */
import { isObject } from '../domain/exact';

type Directory = { dataset: string; name: string; id: string };
export type ViewSource = {
  catalog: string;
  dataset: string;
  directory: Directory;
  /** Where a record names its groups: a column of JSON names, or a list of records with a name and an ID. */
  groupsIn: { json: string } | { list: string; name: string; id: string };
};
/** Records of two catalogs, listed by the group they name, such as filings by proceeding. */
export type CombinedView = {
  id: string;
  recipe: string;
  words: { group: string; record: string; records: string; at?: string };
  columns: { id: string; date: string; kind: string };
  /** The address of one record, with `{id}` for its ID. */
  link?: string;
  sources: ViewSource[];
};
/** What a page needs to show a combined view beside a row. */
export type ViewOffer = Pick<CombinedView, 'id' | 'words' | 'columns' | 'link'> & {
  /** The row's column that names the group. */
  from: string;
};
/** Tables one other site may read, each only from the file that was reviewed. */
export type Feed = {
  catalog: string;
  origin: string;
  tables: { dataset: string; location: string }[];
};
/** Where the rows of one catalog can be searched. */
export type RowSearchOffer = { catalog: string; url: string };
export type Offers = { views: CombinedView[]; feeds: Feed[]; rowSearch: RowSearchOffer[] };

export const noOffers: Offers = { views: [], feeds: [], rowSearch: [] };

const most = 24;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= 500;

/** The fields of one object, when all of them are text. */
function texts<K extends string>(value: unknown, ...names: K[]): Record<K, string> | undefined {
  if (!isObject(value)) return undefined;
  const found = names.flatMap((name) => {
    const field: unknown = value[name];
    return text(field) ? [[name, field] as const] : [];
  });
  return found.length === names.length
    ? (Object.fromEntries(found) as Record<K, string>)
    : undefined;
}

function listOf<T>(value: unknown, read: (item: unknown) => T | undefined): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, most).flatMap((item) => read(item) ?? []);
}

function source(raw: unknown): ViewSource | undefined {
  const own = texts(raw, 'catalog', 'dataset');
  if (!own || !isObject(raw)) return undefined;
  const directory = texts(raw.directory, 'dataset', 'name', 'id');
  const groupsIn = texts(raw.groupsIn, 'json') ?? texts(raw.groupsIn, 'list', 'name', 'id');
  return directory && groupsIn ? { ...own, directory, groupsIn } : undefined;
}

function view(raw: unknown): CombinedView | undefined {
  const own = texts(raw, 'id', 'recipe');
  if (!own || !isObject(raw) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(own.id)) return undefined;
  const words = texts(raw.words, 'group', 'record', 'records');
  const columns = texts(raw.columns, 'id', 'date', 'kind');
  const sources = listOf(raw.sources, source);
  if (!words || !columns || sources.length !== 2) return undefined;
  const { link } = raw;
  if (
    link !== undefined &&
    !(text(link) && /^https:\/\/[a-z0-9.-]+\/[^\s{}]*\{id\}[^\s{}]*$/.test(link))
  )
    return undefined;
  const at: unknown = isObject(raw.words) ? raw.words.at : undefined;
  return {
    ...own,
    words: { ...words, ...(text(at) ? { at } : {}) },
    columns,
    ...(link ? { link } : {}),
    sources,
  };
}

function feed(raw: unknown): Feed | undefined {
  const own = texts(raw, 'catalog', 'origin');
  if (!own || !isObject(raw) || !/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(own.origin))
    return undefined;
  const tables = listOf(raw.tables, (item) => texts(item, 'dataset', 'location'));
  return tables.length ? { ...own, tables } : undefined;
}

/** An address that may answer row searches. A plain `http` one only on this computer. */
export const isRowSearchUrl = (url: string): boolean =>
  /^(https:\/\/[a-z0-9.-]+(:\d{1,5})?|http:\/\/(localhost|127\.0\.0\.1):\d{1,5})(\/[\w.~-]+)+$/.test(
    url,
  );

function rowSearch(raw: unknown): RowSearchOffer | undefined {
  const own = texts(raw, 'catalog', 'url');
  return own && isRowSearchUrl(own.url) ? own : undefined;
}

/** Reads the offers of a published list. One that can't be read is left out. Each is checked again where it is used. */
export function readOffers(manifest: unknown): Offers {
  if (!isObject(manifest)) return noOffers;
  return {
    views: listOf(manifest.combinedViews, view),
    feeds: listOf(manifest.feeds, feed),
    rowSearch: listOf(manifest.rowSearch, rowSearch),
  };
}
