/**
 * Decides whether an index made for an earlier release of a catalog still answers for the release shown. A release that
 * only rewrites descriptions leaves every table's version alone, so its index is still right. Anything that can't be
 * compared counts as changed.
 */
import { exactEqual, isObject, parseMetadata } from '../domain/exact';
import type { CatalogSnapshot } from '../domain/types';
import { limits } from '../../search-server/rows';
import { resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetColumns } from './read-disclosure';
import { isHttpErrorLike, LIMITS, readBoundedBody } from './shared';

/** What an answer is read from: one table of a plane, or the whole graph, because a path can cross any of its tables. */
export type IndexPart = { plane: 'search' | 'exactKeys'; dataset: string } | { plane: 'graph' };
type IndexRecord = { catalogSha256: string; tables: Record<string, unknown>; readAt: number };

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_INDEXES = LIMITS.catalogs * 4;
/** The parts of a link that decide which rows it joins. The rest describes it. */
const JOIN_PARTS = ['source', 'target', 'match', 'nulls', 'when', 'rule'] as const;

export function datasetKeyColumns(
  snapshot: CatalogSnapshot,
  dataset: { alias: string; id: string },
): string[] {
  const ident = snapshot.catalog.identities?.find(
    (entry) =>
      (entry.dataset === dataset.alias || entry.dataset === dataset.id) && entry.kind === 'key',
  );
  if (!ident) return [];
  return ident.fields.flatMap((field) =>
    field.path.length === 1 && 'field' in field.path[0]! ? [field.path[0].field] : [],
  );
}

export function isCurrent(
  snapshot: CatalogSnapshot,
  { datasetId, versionId }: { datasetId: string; versionId: string },
): boolean {
  try {
    return (
      resolveCatalogDatasetBinding(snapshot, { datasetRef: datasetId }).versionId === versionId
    );
  } catch {
    return false;
  }
}

function tableMatches(snapshot: CatalogSnapshot, table: unknown): boolean {
  if (
    !isObject(table) ||
    typeof table.datasetId !== 'string' ||
    typeof table.versionId !== 'string' ||
    !Array.isArray(table.key) ||
    /* A live file changes without a new version, so its version proves nothing. */
    table.live !== false
  )
    return false;
  const dataset = snapshot.catalog.datasets.find(({ id }) => id === table.datasetId);
  if (!dataset || dataset.alias !== table.dataset) return false;
  /* A publisher can index a table under a key that its catalog doesn't declare. Then there is nothing to compare. */
  const declared = datasetKeyColumns(snapshot, dataset);
  return (
    (!declared.length || exactEqual(declared, table.key)) &&
    isCurrent(snapshot, { datasetId: table.datasetId, versionId: table.versionId })
  );
}

const isGone = (snapshot: CatalogSnapshot, link: unknown) =>
  isObject(link) && !snapshot.catalog.relationships.some(({ id }) => id === link.id);

/** Counting rows by words that a hidden column holds would tell what is in it, so one hidden column stops the search. */
export function showsEveryColumn(snapshot: CatalogSnapshot, table: unknown): boolean {
  if (!isObject(table) || typeof table.datasetId !== 'string' || !Array.isArray(table.columns))
    return false;
  const shown = disclosedDatasetColumns(snapshot, table.datasetId, true);
  return !shown || (table.columns.length > 0 && table.columns.every((name) => shown.has(name)));
}

function joinOf(link: object): Record<string, unknown> {
  const stated = new Map<string, unknown>(Object.entries(link));
  const parts: Record<string, unknown> = Object.fromEntries(
    JOIN_PARTS.flatMap((name) => (stated.has(name) ? [[name, stated.get(name)]] : [])),
  );
  if (!isObject(parts.target)) return parts;
  const { limitations: _described, ...target } = parts.target;
  return { ...parts, target };
}

function linkMatches(snapshot: CatalogSnapshot, edge: unknown): boolean {
  if (!isObject(edge) || !isObject(edge.link)) return false;
  const now = snapshot.catalog.relationships.find(({ id }) => id === edge.id);
  return now !== undefined && exactEqual(joinOf(now), joinOf(edge.link));
}

/** Each link carries its source row's years, weight and state, so hiding one of those columns hides the old links. */
function showsEdgeColumns(snapshot: CatalogSnapshot, node: Record<string, unknown>): boolean {
  if (typeof node.datasetId !== 'string' || !Array.isArray(node.edgeColumns)) return false;
  const shown = disclosedDatasetColumns(snapshot, node.datasetId, true);
  return !shown || node.edgeColumns.every((name) => shown.has(name));
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Whether everything that this part of the index was made from is the same in the catalog shown. */
export function indexMatches(
  snapshot: CatalogSnapshot,
  tables: Record<string, unknown>,
  part: IndexPart,
): boolean {
  if (part.plane !== 'graph') {
    const found = listOf(tables[part.plane]).filter(
      (table) => isObject(table) && table.dataset === part.dataset,
    );
    return (
      found.length === 1 &&
      tableMatches(snapshot, found[0]) &&
      (part.plane !== 'search' || showsEveryColumn(snapshot, found[0]))
    );
  }
  if (!isObject(tables.graph)) return false;
  const nodes = listOf(tables.graph.nodeTables);
  const edges = listOf(tables.graph.edgeTypes);
  if (!Array.isArray(tables.graph.linksLeftOut)) return false;
  const leftOut: unknown[] = tables.graph.linksLeftOut;
  const known = new Set([...edges, ...leftOut].map((link) => isObject(link) && link.id));
  return (
    nodes.length > 0 &&
    edges.length > 0 &&
    nodes.every(
      (node) =>
        isObject(node) &&
        (node.external === true ||
          (tableMatches(snapshot, node) && showsEdgeColumns(snapshot, node))),
    ) &&
    edges.every((edge) => linkMatches(snapshot, edge)) &&
    /* A link that the index never saw could join two rows that it would call unconnected. */
    snapshot.catalog.relationships.every(({ id }) => known.has(id)) &&
    leftOut.every((link) => isGone(snapshot, link) || linkMatches(snapshot, link))
  );
}

/** Whether a link joins on, or depends on, a column that the catalog no longer shows. */
export function linkIsHidden(snapshot: CatalogSnapshot, edgeId: string): boolean {
  const link = snapshot.catalog.relationships?.find(({ id }) => id === edgeId);
  if (!link) return false;
  return [link.source, link.target].some((end) => {
    if (!end.dataset || ('catalog' in end && end.catalog)) return false;
    const shown = disclosedDatasetColumns(snapshot, end.dataset);
    if (!shown) return false;
    const joined = (end.paths ?? []).flatMap(([step]) =>
      step && 'field' in step ? [step.field] : [],
    );
    const conditions = end.when ? ('all' in end.when ? end.when.all : [end.when]) : [];
    return [...joined, ...conditions.map(({ field }) => field)].some((name) => !shown.has(name));
  });
}

const isMismatch = (error: unknown) => isHttpErrorLike(error) && error.code === 'catalog_mismatch';

/**
 * Pins each request to one release of an index. The catalog shown comes first. When the index was made for another
 * release, its tables are compared, and the request is pinned to that release, so an index replaced in between is refused.
 */
export class IndexPins {
  private readonly indexes = new Map<string, IndexRecord>();

  constructor(private readonly reach: (url: string, init: RequestInit) => Promise<Response>) {}

  async ask<Answer>(
    baseUrl: string,
    snapshot: CatalogSnapshot,
    part: IndexPart,
    post: (pin?: string) => Promise<Answer>,
    signal?: AbortSignal,
  ): Promise<Answer> {
    const own = snapshot.identity?.catalogSha256;
    if (typeof own !== 'string' || !SHA256_HEX_RE.test(own)) return post();
    const known = this.indexes.get(baseUrl);
    if (
      known &&
      Date.now() - known.readAt < LIMITS.manifestRevalidationTtlMs &&
      known.catalogSha256 !== own &&
      indexMatches(snapshot, known.tables, part)
    ) {
      try {
        return await post(known.catalogSha256);
      } catch (error) {
        if (!isMismatch(error)) throw error;
        this.indexes.delete(baseUrl);
      }
    }
    try {
      return await post(own);
    } catch (error) {
      if (!isMismatch(error)) throw error;
      const index = await this.read(baseUrl, signal);
      if (!index || index.catalogSha256 === own || !indexMatches(snapshot, index.tables, part))
        throw error;
      return post(index.catalogSha256);
    }
  }

  /** What the index was made from, or nothing when the server can't say. */
  private async read(baseUrl: string, signal?: AbortSignal): Promise<IndexRecord | undefined> {
    const late = AbortSignal.timeout(LIMITS.rowSearchMs);
    const until = signal ? AbortSignal.any([signal, late]) : late;
    let said: unknown;
    try {
      const response = await this.reach(`${baseUrl}/capabilities?tables=1`, {
        method: 'GET',
        signal: until,
      });
      const bytes = await readBoundedBody(response.body, limits.answerBytes, until);
      if (!response.ok) return undefined;
      said = parseMetadata(new TextDecoder().decode(bytes));
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
    if (
      !isObject(said) ||
      typeof said.catalogSha256 !== 'string' ||
      !SHA256_HEX_RE.test(said.catalogSha256) ||
      !isObject(said.tables)
    )
      return undefined;
    const index = { catalogSha256: said.catalogSha256, tables: said.tables, readAt: Date.now() };
    this.indexes.delete(baseUrl);
    const oldest = this.indexes.keys().next().value;
    if (this.indexes.size >= MAX_INDEXES && oldest !== undefined) this.indexes.delete(oldest);
    this.indexes.set(baseUrl, index);
    return index;
  }
}
