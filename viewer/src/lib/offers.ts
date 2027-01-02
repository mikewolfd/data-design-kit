/** What a published list offers beyond links: views that combine two catalogs, tables another site may read, and search/graph endpoints. */
import { isExactNumber, isObject } from '../domain/exact';
import { hasGraphExtMeta, isGraphHeaderSize } from './graph-policy';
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
  tables?: (RowSearchTableOffer & { excludeFromSuperIndex?: boolean })[];
};
/** Where exact secondary keys of one catalog can be resolved. */
export type ExactKeyIndexOffer = {
  catalog: string;
  url: string;
  tables: (ExactKeyTableOffer & { suggestFilters?: Record<string, string[]> })[];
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
const maxGraphEntries = 256;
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

const dnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ipv4Re = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const publicTldRe = /^[a-z]{2,63}$/i;
const pathSegmentRe = /^[\w.~-]+$/;
const numericHostRe = /^(?:\d+|0x[0-9a-f]+)$/i;

function hasSafePathSegments(pathname: string, allowEmpty: boolean): boolean {
  if (allowEmpty && (pathname === '' || pathname === '/')) return true;
  if (!pathname.startsWith('/')) return false;
  const trimmed = allowEmpty ? pathname.replace(/\/$/, '') : pathname;
  const parts = trimmed.slice(1).split('/');
  if (!parts.length) return allowEmpty;
  return parts.every(
    (part) => part !== '' && part !== '.' && part !== '..' && pathSegmentRe.test(part),
  );
}

function isSafePublicHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.startsWith('[') ||
    ipv4Re.test(lower) ||
    numericHostRe.test(lower)
  )
    return false;
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  return (
    labels.every((label) => dnsLabelRe.test(label)) && publicTldRe.test(labels[labels.length - 1]!)
  );
}

function parseValidatedWorkerUrl(
  rawUrl: string,
  options: { allowLocalHttp: boolean; allowEmptyPath: boolean },
): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl || /\s/.test(rawUrl)) return false;
  const match = /^(https?):\/\/([^/?#@]+)(\/[^?#]*)?$/.exec(rawUrl);
  if (!match) return false;
  const scheme = match[1]!;
  const hostPort = match[2]!;
  const rawPath = match[3] ?? '';
  if (!hasSafePathSegments(rawPath, options.allowEmptyPath)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }
  const colonIdx = hostPort.lastIndexOf(':');
  const rawHost = colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
  if (colonIdx >= 0 && !/^\d{1,5}$/.test(hostPort.slice(colonIdx + 1))) return false;
  if (scheme === 'https') {
    return isSafePublicHostname(rawHost);
  }
  if (!options.allowLocalHttp) return false;
  return (rawHost === 'localhost' || rawHost === '127.0.0.1') && parsed.port !== '';
}

/** True when a hostname ends in the private `.internal` suffix (case- and trailing-dot-insensitive). */
export const isInternalHostname = (hostname: string): boolean =>
  hostname.trim().toLowerCase().replace(/\.+$/, '').endsWith('.internal');

/** An address that may answer row searches, exact-key lookups, or graph queries. Plain `http` only on localhost. */
export const isRowSearchUrl = (url: string): boolean =>
  parseValidatedWorkerUrl(url, { allowLocalHttp: true, allowEmptyPath: false });

/** True when a validated row-search URL targets a private `.internal` Service Binding hostname. */
export function isInternalRowSearchUrl(rawUrl: string): boolean {
  if (!isRowSearchUrl(rawUrl)) return false;
  try {
    return isInternalHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/** Base origin (or origin + path prefix) for a search/graph Worker before appending `/{catalog}`. */
export const isRowSearchBaseUrl = (url: string): boolean =>
  parseValidatedWorkerUrl(url, { allowLocalHttp: true, allowEmptyPath: true });

/** Strictly HTTPS asset URL with no credentials, query string, or fragment (for downloadable browser graphs). */
export const isHttpsAssetUrl = (url: string): boolean =>
  parseValidatedWorkerUrl(url, { allowLocalHttp: false, allowEmptyPath: false });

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

function rowSearchTable(
  raw: unknown,
): (RowSearchTableOffer & { excludeFromSuperIndex?: boolean }) | undefined {
  const own = texts(raw, 'dataset');
  if (!own || !isObject(raw)) return undefined;
  const identifiers = raw.identifiers === undefined ? undefined : stringList(raw.identifiers);
  const textCols = raw.text === undefined ? undefined : stringList(raw.text);
  const facets = raw.facets === undefined ? undefined : stringList(raw.facets);
  const metadataFields =
    raw.metadataFields === undefined ? undefined : stringList(raw.metadataFields);
  const filters = raw.suggestFilters === undefined ? undefined : suggestFilters(raw.suggestFilters);
  if (
    (raw.title !== undefined && !text(raw.title)) ||
    (raw.text !== undefined && !textCols) ||
    (raw.identifiers !== undefined && !identifiers) ||
    (raw.recencyPolicy !== undefined &&
      raw.recencyPolicy !== 'none' &&
      raw.recencyPolicy !== 'hyperbolic') ||
    (raw.group_by !== undefined && !text(raw.group_by)) ||
    (raw.date !== undefined && !text(raw.date)) ||
    (raw.link !== undefined && !text(raw.link)) ||
    (raw.facets !== undefined && !facets) ||
    (raw.metadataFields !== undefined && !metadataFields) ||
    (raw.suggestFilters !== undefined && !filters) ||
    (raw.excludeFromSuperIndex !== undefined && typeof raw.excludeFromSuperIndex !== 'boolean')
  )
    return undefined;
  return {
    dataset: own.dataset,
    ...(text(raw.title) ? { title: raw.title } : {}),
    ...(textCols ? { text: textCols } : {}),
    ...(identifiers ? { identifiers } : {}),
    ...(text(raw.group_by) ? { group_by: raw.group_by } : {}),
    ...(raw.recencyPolicy ? { recencyPolicy: raw.recencyPolicy } : {}),
    ...(text(raw.date) ? { date: raw.date } : {}),
    ...(text(raw.link) ? { link: raw.link } : {}),
    ...(facets ? { facets } : {}),
    ...(metadataFields ? { metadataFields } : {}),
    ...(filters ? { suggestFilters: filters } : {}),
    ...(raw.excludeFromSuperIndex !== undefined
      ? { excludeFromSuperIndex: raw.excludeFromSuperIndex }
      : {}),
  };
}

function rowSearch(raw: unknown): RowSearchOffer | undefined {
  const own = texts(raw, 'catalog', 'url');
  if (!own || !isObject(raw) || !isRowSearchUrl(own.url)) return undefined;
  if (raw.schemaVersion !== undefined && !text(raw.schemaVersion)) return undefined;
  let capabilities: string[] | undefined;
  if (raw.capabilities !== undefined) {
    capabilities = stringList(raw.capabilities, 32);
    if (!capabilities || !capabilities.length) return undefined;
  }
  let tables: (RowSearchTableOffer & { excludeFromSuperIndex?: boolean })[] = [];
  if (raw.tables !== undefined) {
    if (!Array.isArray(raw.tables) || raw.tables.length > maxTableEntries) return undefined;
    tables = listOf(raw.tables, rowSearchTable, maxTableEntries);
    if (tables.length !== raw.tables.length) return undefined;
  }
  return {
    ...own,
    ...(raw.schemaVersion !== undefined ? { schemaVersion: raw.schemaVersion as string } : {}),
    ...(capabilities ? { capabilities } : {}),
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

function exactKeyTable(
  raw: unknown,
): (ExactKeyTableOffer & { suggestFilters?: Record<string, string[]> }) | undefined {
  const own = texts(raw, 'dataset');
  if (!own || !isObject(raw) || !Array.isArray(raw.lookupIndexes)) return undefined;
  if (raw.lookupIndexes.length > 32) return undefined;
  const lookupIndexes = listOf(raw.lookupIndexes, exactKeyLookupIndex, 32);
  if (!lookupIndexes.length || lookupIndexes.length !== raw.lookupIndexes.length) return undefined;
  const payloadFields = raw.payloadFields === undefined ? undefined : stringList(raw.payloadFields);
  const filters = raw.suggestFilters === undefined ? undefined : suggestFilters(raw.suggestFilters);
  if (raw.payloadFields !== undefined && !payloadFields) return undefined;
  if (raw.suggestFilters !== undefined && !filters) return undefined;
  if (raw.datasetId !== undefined && !text(raw.datasetId)) return undefined;
  if (raw.versionId !== undefined && !text(raw.versionId)) return undefined;
  if (raw.shardHashAlgorithm !== undefined && !text(raw.shardHashAlgorithm)) return undefined;
  if (raw.statusField !== undefined && !text(raw.statusField)) return undefined;
  if (raw.successorField !== undefined && !text(raw.successorField)) return undefined;
  if (
    raw.hashShardCount !== undefined &&
    !(
      typeof raw.hashShardCount === 'number' &&
      Number.isSafeInteger(raw.hashShardCount) &&
      raw.hashShardCount > 0
    )
  )
    return undefined;
  return {
    dataset: own.dataset,
    ...(raw.datasetId !== undefined ? { datasetId: raw.datasetId as string } : {}),
    ...(raw.versionId !== undefined ? { versionId: raw.versionId as string } : {}),
    ...(raw.hashShardCount !== undefined ? { hashShardCount: raw.hashShardCount as number } : {}),
    ...(raw.shardHashAlgorithm !== undefined
      ? { shardHashAlgorithm: raw.shardHashAlgorithm as string }
      : {}),
    lookupIndexes,
    ...(raw.statusField !== undefined ? { statusField: raw.statusField as string } : {}),
    ...(raw.successorField !== undefined ? { successorField: raw.successorField as string } : {}),
    ...(payloadFields ? { payloadFields } : {}),
    ...(filters ? { suggestFilters: filters } : {}),
  };
}

function exactKeyIndex(raw: unknown): ExactKeyIndexOffer | undefined {
  const own = texts(raw, 'catalog', 'url');
  if (
    !own ||
    !isObject(raw) ||
    !isRowSearchUrl(own.url) ||
    !Array.isArray(raw.tables) ||
    raw.tables.length === 0 ||
    raw.tables.length > maxTableEntries
  )
    return undefined;
  const tables = listOf(raw.tables, exactKeyTable, maxTableEntries);
  return tables.length === raw.tables.length ? { ...own, tables } : undefined;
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

function graphNodeTable(raw: unknown, offerCatalog: string): GraphNodeTableOffer | undefined {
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
  if (raw.datasetId !== undefined && !text(raw.datasetId)) return undefined;
  if (raw.versionId !== undefined && !text(raw.versionId)) return undefined;
  if (raw.catalog !== undefined && !text(raw.catalog)) return undefined;
  if (raw.external && raw.catalog === undefined) return undefined;
  if (raw.label !== undefined && (raw.external || !text(raw.label))) return undefined;
  if (!raw.external && raw.catalog !== undefined && raw.catalog !== offerCatalog) return undefined;
  return {
    nodeIndex: raw.nodeIndex,
    external: raw.external,
    ...(text(raw.label) ? { label: raw.label } : {}),
    dataset: own.dataset,
    ...(raw.datasetId !== undefined ? { datasetId: raw.datasetId as string } : {}),
    ...(raw.versionId !== undefined ? { versionId: raw.versionId as string } : {}),
    ...(raw.catalog !== undefined ? { catalog: raw.catalog as string } : {}),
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
    (raw.hasExtMeta !== undefined && typeof raw.hasExtMeta !== 'boolean') ||
    (raw.fsgxHeaderBytes !== undefined &&
      (raw.hasExtMeta === false || !isGraphHeaderSize(raw.fsgxHeaderBytes))) ||
    !Array.isArray(raw.nodeTables) ||
    !Array.isArray(raw.edgeTypes)
  )
    return undefined;
  const nodeTables = listOf(
    raw.nodeTables,
    (item) => graphNodeTable(item, own.catalog),
    maxGraphEntries,
  );
  if (!nodeTables.length || nodeTables.length !== raw.nodeTables.length) return undefined;
  const nodeByIndex = new Map(nodeTables.map((node) => [node.nodeIndex, node] as const));
  if (nodeByIndex.size !== nodeTables.length) return undefined;
  const edgeTypes = listOf(
    raw.edgeTypes,
    (item) => graphEdgeType(item, nodeByIndex),
    maxGraphEntries,
  );
  if (edgeTypes.length !== raw.edgeTypes.length) return undefined;
  return {
    catalog: own.catalog,
    url: own.url,
    schemaVersion: 'ddk-graph-index-v1',
    ...(hasGraphExtMeta(raw) ? { hasExtMeta: true } : {}),
    nodeTables,
    edgeTypes,
  };
}

export function isBrowserGraphOffer(raw: unknown): raw is BrowserGraphOffer {
  const own = texts(raw, 'catalog', 'url', 'format');
  return Boolean(
    own &&
    isObject(raw) &&
    isHttpsAssetUrl(own.url) &&
    typeof raw.maxBytes === 'number' &&
    Number.isSafeInteger(raw.maxBytes) &&
    raw.maxBytes > 0 &&
    (raw.sha256 === undefined || (typeof raw.sha256 === 'string' && sha256HexRe.test(raw.sha256))),
  );
}

function browserGraph(raw: unknown): BrowserGraphOffer | undefined {
  if (!isBrowserGraphOffer(raw)) return undefined;
  return {
    catalog: raw.catalog,
    url: raw.url,
    format: raw.format,
    maxBytes: raw.maxBytes,
    ...(raw.sha256 !== undefined ? { sha256: raw.sha256 } : {}),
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

export const CATALOG_INDEX_OFFERS_EXT = 'urn:ddk:catalog:index-offers';

export type CatalogIndexOffers = {
  rowSearch?: RowSearchOffer;
  exactKeyIndex?: ExactKeyIndexOffer;
  graphIndex?: GraphIndexOffer;
  browserGraph?: BrowserGraphOffer;
};

/** Reads self-advertised index offers from `catalog.extensions["urn:ddk:catalog:index-offers"]`. */
export function readCatalogIndexOffers(catalog: unknown, catalogRef: string): CatalogIndexOffers {
  if (!isObject(catalog) || !text(catalogRef)) return {};
  const ext = isObject(catalog.extensions)
    ? catalog.extensions[CATALOG_INDEX_OFFERS_EXT]
    : undefined;
  if (!isObject(ext)) return {};
  const canonicalId = text(catalog.id) ? catalog.id : undefined;
  const normalize = (raw: unknown): Record<string, unknown> | undefined => {
    if (!isObject(raw)) return undefined;
    if (raw.catalog !== undefined) {
      if (!text(raw.catalog)) return undefined;
      if (raw.catalog !== catalogRef && raw.catalog !== canonicalId) return undefined;
    }
    return { ...raw, catalog: catalogRef };
  };
  const rs = ext.rowSearch !== undefined ? rowSearch(normalize(ext.rowSearch)) : undefined;
  const ek =
    ext.exactKeyIndex !== undefined ? exactKeyIndex(normalize(ext.exactKeyIndex)) : undefined;
  const gi = ext.graphIndex !== undefined ? graphIndex(normalize(ext.graphIndex)) : undefined;
  const bg = ext.browserGraph !== undefined ? browserGraph(normalize(ext.browserGraph)) : undefined;
  return {
    ...(rs ? { rowSearch: rs } : {}),
    ...(ek ? { exactKeyIndex: ek } : {}),
    ...(gi ? { graphIndex: gi } : {}),
    ...(bg ? { browserGraph: bg } : {}),
  };
}
