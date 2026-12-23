/** Which catalogs a search across several of them covers. */
import type { CatalogSnapshot } from '../domain/types';
import type { RowHit, RowsFound } from '../lib/screens/assistant';
import type { CatalogServicePort, SearchEnginePort } from './ports';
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

/** Opens the catalogs one search covers. With "all", a catalog that can't be searched or opened is named, not fatal. */
export async function loadCrossCatalogSnapshots(
  catalogService: CatalogServicePort,
  rawCatalogIds: unknown,
  signal?: AbortSignal,
): Promise<{
  snapshots: CatalogSnapshot[];
  explicitCatalogIds: boolean;
  preSkipped: Array<{ catalogId: string; reason: string }>;
}> {
  const parsed = parseCatalogIdsInput(rawCatalogIds);
  if (parsed === 'all') {
    const listed = await catalogService.list(signal);
    const allListed = listed.catalogs ?? [];
    const preSkipped: Array<{ catalogId: string; reason: string }> = [];
    const searchable: typeof allListed = [];
    for (const entry of allListed) {
      if (entry.capabilities?.search === false) {
        preSkipped.push({ catalogId: entry.id, reason: 'search_not_indexed' });
      } else {
        searchable.push(entry);
      }
    }
    const candidates = searchable.slice(0, MAX_FEDERATED_COLLECTIONS);
    const snapshots: CatalogSnapshot[] = [];
    const settled = await Promise.allSettled(
      candidates.map((entry) => catalogService.snapshot(entry.id, signal)),
    );
    const busyRetries: string[] = [];
    settled.forEach((res, idx) => {
      const id = candidates[idx]!.id;
      if (res.status === 'fulfilled') {
        snapshots.push(res.value);
      } else if (isHttpErrorLike(res.reason) && res.reason.code === 'server_busy') {
        busyRetries.push(id);
      } else {
        preSkipped.push({ catalogId: id, reason: 'snapshot_unavailable' });
      }
    });
    for (const id of busyRetries) {
      try {
        snapshots.push(await catalogService.snapshot(id, signal));
      } catch {
        preSkipped.push({ catalogId: id, reason: 'snapshot_unavailable' });
      }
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

  const snapshots: CatalogSnapshot[] = [];
  const settled = await Promise.allSettled(parsed.map((id) => catalogService.snapshot(id, signal)));
  const busyIndices: number[] = [];
  const byIndex = new Map<number, CatalogSnapshot>();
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
    byIndex.set(idx, await catalogService.snapshot(parsed[idx]!, signal));
  }
  for (let i = 0; i < parsed.length; i++) {
    snapshots.push(byIndex.get(i)!);
  }
  return { snapshots, explicitCatalogIds: true, preSkipped: [] };
}

/**
 * A search over every catalog has taken 17 seconds, and Claude's web fetch gave up on a page that took 16.
 * Ending sooner still gives the assistant the datasets found, and says that the rows did not answer.
 */
const patienceMs = 12_000;

/** Rows that mention the words, in every catalog or in one. A search that failed is never told as an empty one. */
export async function rowsMentioning(
  service: CatalogServicePort,
  engine: SearchEnginePort,
  { query, catalog, limit }: { query: string; catalog?: string; limit: number },
  asker?: AbortSignal,
): Promise<RowsFound> {
  if (!engine.isConfigured() || !engine.searchAll) return { outcome: 'closed' };
  const late = AbortSignal.timeout(patienceMs);
  const signal = asker ? AbortSignal.any([asker, late]) : late;
  try {
    const { snapshots, explicitCatalogIds, preSkipped } = await loadCrossCatalogSnapshots(
      service,
      catalog ? [catalog] : 'all',
      signal,
    );
    const found = (await engine.searchAll(
      { catalogIds: catalog ? [catalog] : 'all', query, limit, page: 1 },
      { snapshots, explicitCatalogIds, signal },
    )) as { results?: RowHit[]; hasMore?: boolean; skippedCatalogs?: { catalogId?: string }[] };
    if (!Array.isArray(found.results)) return { outcome: 'failed' };
    const unread = [...preSkipped, ...(found.skippedCatalogs ?? [])].flatMap(
      ({ catalogId }) => catalogId ?? [],
    );
    return {
      outcome: 'looked',
      hits: found.results.slice(0, limit),
      more: found.hasMore === true || found.results.length > limit,
      unread: [...new Set(unread)],
    };
  } catch (error) {
    asker?.throwIfAborted();
    const closed = isHttpErrorLike(error) && error.code === 'search_not_indexed';
    return closed ? { outcome: 'closed' } : { outcome: 'failed' };
  }
}
