/** What a published list offers beyond links: views that combine two catalogs, tables another site may read, and search/graph endpoints. */
import { isExactNumber, isObject } from '../domain/exact';
import type {
  BrowserGraphOffer,
  ExactKeyLookupIndexOffer,
  ExactKeyTableOffer,
  GraphEdgeTypeOffer,
  GraphIndexOffer,
  GraphNodeTableOffer,
  KeyCardinality,
  KeyEncoding,
  RelationshipWhenClause,
  RelationshipWhenDiscriminator,
  RowSearchTableOffer,
} from '../domain/types';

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
export type RowSearchOffer = {
  catalog: string;
  url: string;
  schemaVersion?: string;
  capabilities?: string[];
  tables?: RowSearchTableOffer[];
};
/** Where exact secondary keys of one catalog can be resolved. */
export type ExactKeyIndexOffer = {
  catalog: string;
  url: string;
  tables: ExactKeyTableOffer[];
};
export type Offers = {
  views: CombinedView[];
  feeds: Feed[];
  rowSearch: RowSearchOffer[];
  exactKeyIndex: ExactKeyIndexOffer[];
  graphIndex: GraphIndexOffer[];
  browserGraph: BrowserGraphOffer[];
};

export const noOffers: Offers = {
  views: [],
  feeds: [],
  rowSearch: [],
  exactKeyIndex: [],
  graphIndex: [],
  browserGraph: [],
};

const most = 24;
const maxTableEntries = 64;
const maxFieldEntries = 128;
const sha256HexRe = /^[a-f0-9]{64}$/;
const keyEncodings = new Set<KeyEncoding>(['raw', 'at', 'hex', 'colon']);
const cardinalities = new Set<KeyCardinality>([
  'one-to-one',
  'one-to-many',
  'partial',
  'many-to-many',
]);
const edgeOrigins = new Set<'catalog' | 'federation' | 'derived'>([
  'catalog',
  'federation',
  'derived',
]);

const text = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= 500;

const stringList = (value: unknown, limit = maxFieldEntries): string[] | undefined => {
  if (!Array.isArray(value) || value.length > limit) return undefined;
  return value.every(text) ? [...value] : undefined;
};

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

function listOf<T>(value: unknown, read: (item: unknown) => T | undefined, limit = most): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).flatMap((item) => read(item) ?? []);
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

/** An address that may answer row searches, exact-key lookups, or graph queries. Plain `http` only on localhost. */
export const isRowSearchUrl = (url: string): boolean =>
  /^(https:\/\/[a-z0-9.-]+(:\d{1,5})?|http:\/\/(localhost|127\.0\.0\.1):\d{1,5})(\/[\w.~-]+)+$/.test(
    url,
  );

/** Base origin (or origin + path prefix) for a search/graph Worker before appending `/{catalog}`. */
export const isRowSearchBaseUrl = (url: string): boolean =>
  /^(https:\/\/[a-z0-9.-]+(:\d{1,5})?|http:\/\/(localhost|127\.0\.0\.1):\d{1,5})(\/[\w.~-]+)*\/?$/.test(
    url,
  );

/** Strictly HTTPS asset URL with no credentials, query string, or fragment (for downloadable browser graphs). */
export const isHttpsAssetUrl = (url: string): boolean =>
  /^https:\/\/[a-z0-9.-]+(:\d{1,5})?(\/[\w.~-]+)+$/.test(url);

function suggestFilters(raw: unknown): Record<string, string[]> | undefined {
  if (!isObject(raw) || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  const entries = Object.entries(raw);
  if (entries.length > maxFieldEntries) return undefined;
  for (const [key, value] of entries) {
    const values = stringList(value);
    if (!text(key) || !values) return undefined;
    out[key] = values;
  }
  return out;
}

function rowSearchTable(raw: unknown): RowSearchTableOffer | undefined {
  const own = texts(raw, 'dataset');
  if (!own || !isObject(raw)) return undefined;
  const textCols = raw.text === undefined ? undefined : stringList(raw.text);
  const facets = raw.facets === undefined ? undefined : stringList(raw.facets);
  const metadataFields =
    raw.metadataFields === undefined ? undefined : stringList(raw.metadataFields);
  const filters = raw.suggestFilters === undefined ? undefined : suggestFilters(raw.suggestFilters);
  if (
    (raw.title !== undefined && !text(raw.title)) ||
    (raw.text !== undefined && !textCols) ||
    (raw.date !== undefined && !text(raw.date)) ||
    (raw.link !== undefined && !text(raw.link)) ||
    (raw.facets !== undefined && !facets) ||
    (raw.metadataFields !== undefined && !metadataFields) ||
    (raw.suggestFilters !== undefined && !filters)
  )
    return undefined;
  return {
    dataset: own.dataset,
    ...(text(raw.title) ? { title: raw.title } : {}),
    ...(textCols ? { text: textCols } : {}),
    ...(text(raw.date) ? { date: raw.date } : {}),
    ...(text(raw.link) ? { link: raw.link } : {}),
    ...(facets ? { facets } : {}),
    ...(metadataFields ? { metadataFields } : {}),
    ...(filters ? { suggestFilters: filters } : {}),
  };
}

function rowSearch(raw: unknown): RowSearchOffer | undefined {
  const own = texts(raw, 'catalog', 'url');
  if (!own || !isObject(raw) || !isRowSearchUrl(own.url)) return undefined;
  const schemaVersion = text(raw.schemaVersion) ? raw.schemaVersion : undefined;
  const capabilities =
    raw.capabilities === undefined ? undefined : stringList(raw.capabilities, 32);
  const tables = Array.isArray(raw.tables)
    ? listOf(raw.tables, rowSearchTable, maxTableEntries)
    : [];
  return {
    ...own,
    ...(schemaVersion ? { schemaVersion } : {}),
    ...(capabilities && capabilities.length ? { capabilities } : {}),
    ...(tables.length ? { tables } : {}),
  };
}

function exactKeyLookupIndex(raw: unknown): ExactKeyLookupIndexOffer | undefined {
  const own = texts(raw, 'name', 'keyEncoding', 'cardinality');
  if (!own || !isObject(raw)) return undefined;
  const fields = stringList(raw.fields, 16);
  if (
    !fields?.length ||
    !keyEncodings.has(own.keyEncoding as KeyEncoding) ||
    !cardinalities.has(own.cardinality as KeyCardinality)
  )
    return undefined;
  return {
    name: own.name,
    fields,
    keyEncoding: own.keyEncoding as KeyEncoding,
    cardinality: own.cardinality as KeyCardinality,
  };
}

function exactKeyTable(raw: unknown): ExactKeyTableOffer | undefined {
  const own = texts(raw, 'dataset');
  if (!own || !isObject(raw) || !Array.isArray(raw.lookupIndexes)) return undefined;
  const lookupIndexes = listOf(raw.lookupIndexes, exactKeyLookupIndex, 32);
  if (!lookupIndexes.length || lookupIndexes.length !== raw.lookupIndexes.length) return undefined;
  const payloadFields = raw.payloadFields === undefined ? undefined : stringList(raw.payloadFields);
  if (raw.payloadFields !== undefined && !payloadFields) return undefined;
  const hashShardCount =
    typeof raw.hashShardCount === 'number' &&
    Number.isSafeInteger(raw.hashShardCount) &&
    raw.hashShardCount > 0
      ? raw.hashShardCount
      : undefined;
  return {
    dataset: own.dataset,
    ...(text(raw.datasetId) ? { datasetId: raw.datasetId } : {}),
    ...(text(raw.versionId) ? { versionId: raw.versionId } : {}),
    ...(hashShardCount !== undefined ? { hashShardCount } : {}),
    ...(text(raw.shardHashAlgorithm) ? { shardHashAlgorithm: raw.shardHashAlgorithm } : {}),
    lookupIndexes,
    ...(text(raw.statusField) ? { statusField: raw.statusField } : {}),
    ...(text(raw.successorField) ? { successorField: raw.successorField } : {}),
    ...(payloadFields ? { payloadFields } : {}),
  };
}

function exactKeyIndex(raw: unknown): ExactKeyIndexOffer | undefined {
  const own = texts(raw, 'catalog', 'url');
  if (!own || !isObject(raw) || !isRowSearchUrl(own.url) || !Array.isArray(raw.tables))
    return undefined;
  const tables = listOf(raw.tables, exactKeyTable, maxTableEntries);
  return tables.length ? { ...own, tables } : undefined;
}

function whenClause(raw: unknown): RelationshipWhenClause | undefined {
  if (!isObject(raw) || !text(raw.field)) return undefined;
  const eq = raw.equals;
  if (
    typeof eq === 'string' ||
    typeof eq === 'boolean' ||
    (typeof eq === 'number' && Number.isFinite(eq)) ||
    isExactNumber(eq)
  )
    return { field: raw.field, equals: eq };
  return undefined;
}

function whenDiscriminator(raw: unknown): RelationshipWhenDiscriminator | null | undefined {
  if (raw === null) return null;
  if (!isObject(raw)) return undefined;
  if (Array.isArray(raw.all)) {
    if (!raw.all.length || raw.all.length > 16) return undefined;
    const clauses = listOf(raw.all, whenClause, 16);
    return clauses.length === raw.all.length ? { all: clauses } : undefined;
  }
  return whenClause(raw);
}

function graphNodeTable(raw: unknown): GraphNodeTableOffer | undefined {
  const own = texts(raw, 'dataset');
  if (
    !own ||
    !isObject(raw) ||
    typeof raw.nodeIndex !== 'number' ||
    !Number.isSafeInteger(raw.nodeIndex) ||
    raw.nodeIndex < 0 ||
    typeof raw.external !== 'boolean'
  )
    return undefined;
  const key = stringList(raw.key, 16);
  if (!key) return undefined;
  if (raw.external && !text(raw.catalog)) return undefined;
  return {
    nodeIndex: raw.nodeIndex,
    external: raw.external,
    dataset: own.dataset,
    ...(text(raw.datasetId) ? { datasetId: raw.datasetId } : {}),
    ...(text(raw.versionId) ? { versionId: raw.versionId } : {}),
    ...(text(raw.catalog) ? { catalog: raw.catalog } : {}),
    key,
  };
}

function graphEdgeType(
  raw: unknown,
  nodeByIndex: ReadonlyMap<number, GraphNodeTableOffer>,
): GraphEdgeTypeOffer | undefined {
  const own = texts(raw, 'id', 'origin');
  if (
    !own ||
    !isObject(raw) ||
    !edgeOrigins.has(own.origin as GraphEdgeTypeOffer['origin']) ||
    typeof raw.edgeTypeId !== 'number' ||
    !Number.isSafeInteger(raw.edgeTypeId) ||
    raw.edgeTypeId < 0 ||
    typeof raw.sourceNode !== 'number' ||
    !Number.isSafeInteger(raw.sourceNode) ||
    typeof raw.targetNode !== 'number' ||
    !Number.isSafeInteger(raw.targetNode) ||
    typeof raw.crossCatalogStub !== 'boolean'
  )
    return undefined;
  const sourceNode = nodeByIndex.get(raw.sourceNode);
  const targetNode = nodeByIndex.get(raw.targetNode);
  if (!sourceNode || !targetNode || raw.crossCatalogStub !== targetNode.external) return undefined;
  const sourceWhen = raw.sourceWhen === undefined ? null : whenDiscriminator(raw.sourceWhen);
  const targetWhen = raw.targetWhen === undefined ? null : whenDiscriminator(raw.targetWhen);
  if (sourceWhen === undefined || targetWhen === undefined) return undefined;
  return {
    edgeTypeId: raw.edgeTypeId,
    id: own.id,
    origin: own.origin as GraphEdgeTypeOffer['origin'],
    sourceNode: raw.sourceNode,
    targetNode: raw.targetNode,
    sourceWhen,
    targetWhen,
    crossCatalogStub: raw.crossCatalogStub,
  };
}

function graphIndex(raw: unknown): GraphIndexOffer | undefined {
  const own = texts(raw, 'catalog', 'url', 'schemaVersion');
  if (
    !own ||
    !isObject(raw) ||
    !isRowSearchUrl(own.url) ||
    own.schemaVersion !== 'ddk-graph-index-v1' ||
    !Array.isArray(raw.nodeTables) ||
    !Array.isArray(raw.edgeTypes)
  )
    return undefined;
  const nodeTables = listOf(raw.nodeTables, graphNodeTable, maxTableEntries);
  if (!nodeTables.length || nodeTables.length !== raw.nodeTables.length) return undefined;
  const nodeByIndex = new Map(nodeTables.map((node) => [node.nodeIndex, node] as const));
  if (nodeByIndex.size !== nodeTables.length) return undefined;
  const edgeTypes = listOf(raw.edgeTypes, (item) => graphEdgeType(item, nodeByIndex), 256);
  if (edgeTypes.length !== raw.edgeTypes.length) return undefined;
  return {
    catalog: own.catalog,
    url: own.url,
    schemaVersion: 'ddk-graph-index-v1',
    nodeTables,
    edgeTypes,
  };
}

export function isBrowserGraphOffer(raw: unknown): raw is BrowserGraphOffer {
  const own = texts(raw, 'catalog', 'url', 'format', 'sha256');
  return Boolean(
    own &&
    isObject(raw) &&
    isHttpsAssetUrl(own.url) &&
    sha256HexRe.test(own.sha256) &&
    typeof raw.maxBytes === 'number' &&
    Number.isSafeInteger(raw.maxBytes) &&
    raw.maxBytes > 0,
  );
}

function browserGraph(raw: unknown): BrowserGraphOffer | undefined {
  if (!isBrowserGraphOffer(raw)) return undefined;
  return {
    catalog: raw.catalog,
    url: raw.url,
    format: raw.format,
    maxBytes: raw.maxBytes,
    sha256: raw.sha256,
  };
}

/** Reads the offers of a published list. One that can't be read is left out. Each is checked again where it is used. */
export function readOffers(manifest: unknown): Offers {
  if (!isObject(manifest)) return noOffers;
  return {
    views: listOf(manifest.combinedViews, view),
    feeds: listOf(manifest.feeds, feed),
    rowSearch: listOf(manifest.rowSearch, rowSearch),
    exactKeyIndex: listOf(manifest.exactKeyIndex, exactKeyIndex),
    graphIndex: listOf(manifest.graphIndex, graphIndex),
    browserGraph: listOf(manifest.browserGraph, browserGraph),
  };
}
