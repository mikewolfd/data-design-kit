/** Which catalogs a search across several of them covers. */
import { isBinaryField } from '../domain/exact';
import type { RowHit, RowsFound } from '../lib/screens/assistant';
import { mergeCrossCatalogResults } from '../lib/unified-merge';
import type { CatalogServicePort, SearchEnginePort, SearchSnapshot } from './ports';
import { prepareSearchSnapshot } from './search-routing';
import { MAX_FEDERATED_COLLECTIONS } from './serenedb-policy';
import { fail, isHttpErrorLike } from './shared';

function parseCatalogIdsInput(raw: unknown): 'all' | string[] {
  if (raw === 'all') return 'all';
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FEDERATED_COLLECTIONS) {
    fail(
      'invalid_search_request',
      `catalogIds must be "all" or an array of 1 to ${MAX_FEDERATED_COLLECTIONS} catalog IDs.`,
      400,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      fail('invalid_search_request', 'Each entry in catalogIds must be a non-empty string.', 400);
    }
    const id = item.trim();
    if (seen.has(id)) {
      fail('invalid_search_request', `Duplicate catalogId '${id}' in catalogIds.`, 400);
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

const isSet = (value: unknown) =>
  value !== undefined &&
  value !== null &&
  value !== '' &&
  !(typeof value === 'object' && Object.keys(value).length === 0);

/** Matches implicit `all-titles` super-index eligibility across `cross-catalog.ts` and `row-search.ts`. */
export function isImplicitSuperIndexRequest(
  request: Record<string, unknown>,
  superIndexEnabled: boolean,
): boolean {
  const identifier = typeof request.identifier === 'string' ? request.identifier.trim() : '';
  const asksForDates =
    isSet(request.date_from) || isSet(request.date_to) || isSet(request.date_field);
  const modeOk = identifier
    ? !request.searchMode || request.searchMode === 'identifier'
    : !request.searchMode || request.searchMode === 'interpreted';
  return (
    request.useSuperIndex === undefined &&
    superIndexEnabled &&
    !request.dataset &&
    !asksForDates &&
    !isSet(request.filters) &&
    !isSet(request.after) &&
    !isSet(request.search_fields) &&
    modeOk
  );
}

/** Opens the catalogs one search covers. With "all", a catalog that can't be searched or opened is named, not fatal. */
export async function loadCrossCatalogSnapshots(
  catalogService: CatalogServicePort,
  rawCatalogIds: unknown,
  signal?: AbortSignal,
  request: Record<string, unknown> = {},
  options?: { superIndexEnabled?: boolean },
): Promise<{
  snapshots: SearchSnapshot[];
  explicitCatalogIds: boolean;
  preSkipped: Array<{ catalogId: string; reason: string }>;
}> {
  const parsed = parseCatalogIdsInput(rawCatalogIds);
  const load = (id: string) => prepareSearchSnapshot(catalogService, id, signal, request);
  if (parsed === 'all') {
    const listed = await catalogService.list(signal);
    const allListed = listed.catalogs ?? [];
    const preSkipped: Array<{ catalogId: string; reason: string }> = [];
    const searchable: typeof allListed = [];
    const implicitSuper = isImplicitSuperIndexRequest(request, options?.superIndexEnabled === true);
    const unsearchableIds = new Set<string>();
    for (const entry of allListed) {
      if (entry.capabilities?.search === false) {
        if (request.useSuperIndex === true) {
          searchable.push(entry);
        } else if (implicitSuper) {
          unsearchableIds.add(entry.id);
          searchable.push(entry);
        } else {
          preSkipped.push({ catalogId: entry.id, reason: 'search_not_indexed' });
        }
      } else {
        searchable.push(entry);
      }
    }
    const candidates = searchable.slice(0, MAX_FEDERATED_COLLECTIONS);
    const snapshots: SearchSnapshot[] = [];
    const include = (snapshot: SearchSnapshot) => {
      if (request.useSuperIndex !== true || snapshot.audience === 'public')
        snapshots.push(snapshot);
    };
    const settled = await Promise.allSettled(candidates.map((entry) => load(entry.id)));
    const busyRetries: string[] = [];
    settled.forEach((res, idx) => {
      const id = candidates[idx]!.id;
      if (res.status === 'fulfilled') {
        include(res.value);
      } else if (isHttpErrorLike(res.reason) && res.reason.code === 'server_busy') {
        busyRetries.push(id);
      } else {
        preSkipped.push({ catalogId: id, reason: 'snapshot_unavailable' });
      }
    });
    for (const id of busyRetries) {
      try {
        include(await load(id));
      } catch {
        preSkipped.push({ catalogId: id, reason: 'snapshot_unavailable' });
      }
    }
    if (
      implicitSuper &&
      unsearchableIds.size > 0 &&
      snapshots.some((snap) => snap.audience !== 'public')
    ) {
      const kept: SearchSnapshot[] = [];
      for (const snap of snapshots) {
        if (unsearchableIds.has(snap.id)) {
          preSkipped.push({ catalogId: snap.id, reason: 'search_not_indexed' });
        } else {
          kept.push(snap);
        }
      }
      snapshots.length = 0;
      snapshots.push(...kept);
    }
    if (snapshots.length === 0) {
      fail(
        candidates.length > 0 ? 'catalog_unavailable' : 'search_not_indexed',
        candidates.length > 0
          ? 'No registered catalogs could be loaded for cross-catalog search.'
          : 'No searchable catalogs are registered.',
        candidates.length > 0 ? 503 : 400,
      );
    }
    return { snapshots, explicitCatalogIds: false, preSkipped };
  }

  const snapshots: SearchSnapshot[] = [];
  const settled = await Promise.allSettled(parsed.map((id) => load(id)));
  const busyIndices: number[] = [];
  const byIndex = new Map<number, SearchSnapshot>();
  settled.forEach((res, idx) => {
    if (res.status === 'fulfilled') {
      byIndex.set(idx, res.value);
    } else if (isHttpErrorLike(res.reason) && res.reason.code === 'server_busy') {
      busyIndices.push(idx);
    } else {
      throw res.reason;
    }
  });
  for (const idx of busyIndices) {
    byIndex.set(idx, await load(parsed[idx]!));
  }
  for (let i = 0; i < parsed.length; i++) {
    snapshots.push(byIndex.get(i)!);
  }
  return { snapshots, explicitCatalogIds: true, preSkipped: [] };
}

/** Assistants give up on a slow page and learn nothing, so the rows get this long and no longer. */
const patienceMs = 10_000;

/** Settles with the signal, for work that doesn't watch it itself. */
export function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, failed) => {
    const stop = () => failed(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(done, failed).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Says which rows have bytes in their key. The search writes such a key as plain text, so only the catalog can tell. */
function withByteKeys(hits: RowHit[], snapshot: SearchSnapshot): RowHit[] {
  const isBytes = (dataset: string, name: string) => {
    if ('fullSnapshot' in snapshot)
      return snapshot.catalog.datasets
        .find((entry) => entry.alias === dataset)
        ?.binaryKeyColumns?.includes(name);
    const { catalog, definitions } = snapshot;
    return (
      (definitions?.[dataset]?.properties ?? []).some(
        (field) => field.name === name && isBinaryField(field),
      ) ||
      (catalog?.identities ?? []).some(
        (identity) =>
          identity.dataset === dataset &&
          (identity.fields ?? []).some(({ path, physicalType }) => {
            const [first] = path;
            return (
              path.length === 1 &&
              !!first &&
              'field' in first &&
              first.field === name &&
              isBinaryField({ physicalType })
            );
          }),
      )
    );
  };
  return hits.map((hit) => {
    const { dataset, primaryKey } = hit.locator ?? {};
    return dataset && Object.keys(primaryKey ?? {}).some((name) => isBytes(dataset, name))
      ? { ...hit, byteKey: true }
      : hit;
  });
}

/**
 * Rows that mention the words, in every catalog or in one. Each catalog is asked by itself, so a slow one is named
 * as not searched and the others still answer. A search that failed is never told as an empty one.
 */
export async function rowsMentioning(
  service: CatalogServicePort,
  engine: SearchEnginePort,
  { query, catalog, limit }: { query: string; catalog?: string; limit: number },
  asker?: AbortSignal,
): Promise<RowsFound> {
  if (!engine.isConfigured() || !engine.searchAll) return { outcome: 'closed' };
  const searchAll = engine.searchAll.bind(engine);
  const late = AbortSignal.timeout(patienceMs);
  const signal = asker ? AbortSignal.any([asker, late]) : late;
  const notIndexed = (error: unknown) =>
    isHttpErrorLike(error) && error.code === 'search_not_indexed';
  try {
    const { snapshots, explicitCatalogIds, preSkipped } = await until(
      loadCrossCatalogSnapshots(service, catalog ? [catalog] : 'all', signal),
      signal,
    );
    const answers = await Promise.allSettled(
      snapshots.map(async (snapshot) => {
        const found = (await until(
          searchAll(
            { catalogIds: [snapshot.id], query, limit, page: 1 },
            { snapshots: [snapshot], explicitCatalogIds, signal },
          ),
          signal,
        )) as {
          results?: RowHit[];
          hasMore?: boolean;
          exactMatch?: boolean;
          degraded?: boolean;
          skippedCatalogs?: { catalogId?: string; reason?: string }[];
        };
        if (!Array.isArray(found.results)) throw new Error('The search gave no list of rows.');
        return {
          ...found,
          catalogId: snapshot.id,
          results: withByteKeys(found.results, snapshot),
        };
      }),
    );
    asker?.throwIfAborted();
    const found = answers.flatMap((answer) =>
      answer.status === 'fulfilled' ? [answer.value] : [],
    );
    if (!found.length) {
      const closed = answers.every(
        (answer) => answer.status === 'rejected' && notIndexed(answer.reason),
      );
      return { outcome: closed ? 'closed' : 'failed' };
    }
    const { results: hits } = mergeCrossCatalogResults(
      found.map((entry) => ({
        catalogId: entry.catalogId,
        results: entry.results,
        exactMatch: entry.exactMatch,
        degraded: entry.degraded,
      })),
    );
    const unread = [
      ...preSkipped.map(({ catalogId }) => catalogId),
      ...snapshots.flatMap(({ id }, place) => (answers[place]?.status === 'rejected' ? [id] : [])),
      ...found.flatMap(({ skippedCatalogs = [] }) =>
        skippedCatalogs.flatMap(({ catalogId, reason }) => {
          if (!catalogId) return [];
          const table = /^(.+):not_fully_searched$/.exec(reason ?? '')?.[1];
          return table ? `${catalogId}/${table}` : catalogId;
        }),
      ),
    ];
    return {
      outcome: 'looked',
      hits: hits.slice(0, limit),
      more: hits.length > limit || found.some(({ hasMore }) => hasMore === true),
      unread: [...new Set(unread)],
    };
  } catch (error) {
    asker?.throwIfAborted();
    return { outcome: notIndexed(error) ? 'closed' : 'failed' };
  }
}
