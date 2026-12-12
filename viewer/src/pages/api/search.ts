import { withSearchReadFallback } from '../../server/catalog-routes';
import type { APIRoute } from 'astro';
import type { CatalogSnapshot } from '../../domain/types';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { CatalogServicePort, SereneDbSearchRequestInput } from '../../server/ports';
import { MAX_FEDERATED_COLLECTIONS } from '../../server/serenedb-policy';
import { fail, isHttpErrorLike } from '../../server/shared';

function readSearchScope(params: URLSearchParams): Partial<SereneDbSearchRequestInput> {
  const collection = params.get('collection');
  const collections = params.get('collections');
  return {
    ...(collection !== null ? { collection } : {}),
    ...(collections !== null ? { collections: collections === 'all' ? 'all' : collections.split(',').map(id => id.trim()) } : {}),
    ...(params.has('resultMode') ? { resultMode: params.get('resultMode') as SereneDbSearchRequestInput['resultMode'] } : {}),
  };
}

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

async function loadCrossCatalogSnapshots(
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
  const settled = await Promise.allSettled(
    parsed.map((id) => catalogService.snapshot(id, signal)),
  );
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

function mergePreSkipped(
  result: Record<string, unknown>,
  preSkipped: Array<{ catalogId: string; reason: string }>,
): Record<string, unknown> {
  if (preSkipped.length === 0) return result;
  const existing = Array.isArray(result.skippedCatalogs) ? result.skippedCatalogs : [];
  return {
    ...result,
    skippedCatalogs: [...preSkipped, ...existing],
  };
}

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const catalogId = url.searchParams.get('catalogId')?.trim() || undefined;
    const rawCatalogIds = url.searchParams.get('catalogIds')?.trim() || undefined;
    if (catalogId && rawCatalogIds) {
      fail('invalid_search_request', 'Specify either catalogId or catalogIds, not both.', 400);
    }
    if (rawCatalogIds) {
      if (url.searchParams.get('catalogs') === '1') {
        fail('invalid_search_request', 'Scoped catalog metadata requires a single catalogId.', 400);
      }
      if (url.searchParams.get('record')?.trim()) {
        fail('invalid_search_request', 'Record inspection requires a single catalogId.', 400);
      }
      if (!container.searchEngine.searchAll) {
        fail('search_error', 'Cross-catalog search is unavailable.', 501);
      }
      const catalogIdsInput =
        rawCatalogIds === 'all'
          ? 'all'
          : rawCatalogIds.split(',').map((item) => item.trim()).filter(Boolean);
      const { snapshots, explicitCatalogIds, preSkipped } = await loadCrossCatalogSnapshots(
        container.catalogService,
        catalogIdsInput,
        request.signal,
      );
      const rawCitationRoles = url.searchParams.get('citation_roles')?.trim();
      const req: SereneDbSearchRequestInput = {
        catalogIds: catalogIdsInput,
        query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
        identifier: url.searchParams.get('identifier')?.trim() || null,
        ...readSearchScope(url.searchParams),
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
        sort: url.searchParams.get('sort'),
        matching: url.searchParams.get('matching') || undefined,
        date_field: url.searchParams.get('date_field') ?? undefined,
        date_from: url.searchParams.get('date_from') || null,
        date_to: url.searchParams.get('date_to') || null,
        ...(rawCitationRoles
          ? { citation_roles: rawCitationRoles.split(',').map((s) => s.trim()).filter(Boolean) }
          : {}),
      };
      const res = await container.searchEngine.searchAll(req, {
        snapshots,
        explicitCatalogIds,
        signal: request.signal,
      });
      return json(mergePreSkipped(res, preSkipped));
    }

    const snapshot = catalogId ? await container.catalogService.snapshot(catalogId, request.signal) : undefined;
    if (!catalogId || !snapshot) {
      fail('invalid_search_request', 'catalogId is required for search.', 400);
    }
    if (url.searchParams.get('catalogs') === '1') {
      if (container.searchEngine.scopedCatalogMeta) {
        return json(
          await container.searchEngine.scopedCatalogMeta(snapshot, {
            audience: snapshot.audience,
            dataset: url.searchParams.get('dataset')?.trim() || undefined,
            sourceId: url.searchParams.get('sourceId')?.trim() || undefined,
            signal: request.signal,
          }),
        );
      }
      fail('search_error', 'Scoped search catalog metadata is unavailable.', 501);
    }
    const recordId = url.searchParams.get('record')?.trim() || undefined;
    if (recordId) {
      return json(
        await container.searchEngine.record(recordId, {
          snapshot,
          audience: snapshot.audience,
          signal: request.signal,
        }),
      );
    }
    const rawSingleCitationRoles = url.searchParams.get('citation_roles')?.trim();
    const req: SereneDbSearchRequestInput = {
      catalogId,
      dataset: url.searchParams.get('dataset')?.trim() || undefined,
      query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
      identifier: url.searchParams.get('identifier')?.trim() || null,
      ...readSearchScope(url.searchParams),
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
      page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
      sort: url.searchParams.get('sort'),
      matching: url.searchParams.get('matching') || undefined,
      date_field: url.searchParams.get('date_field') ?? undefined,
      date_from: url.searchParams.get('date_from') || null,
      date_to: url.searchParams.get('date_to') || null,
      ...(rawSingleCitationRoles
        ? { citation_roles: rawSingleCitationRoles.split(',').map((s) => s.trim()).filter(Boolean) }
        : {}),
    };
    return json(
      await withSearchReadFallback(snapshot, req.dataset, () => container.searchEngine.search(req, {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      })),
    );
  });

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const payload = (await body(request)) as SereneDbSearchRequestInput & { recordId?: string };
    const hasCatalogId = payload.catalogId !== undefined;
    const hasCatalogIds = payload.catalogIds !== undefined;
    if (hasCatalogId && hasCatalogIds) {
      fail('invalid_search_request', 'Specify either catalogId or catalogIds, not both.', 400);
    }
    if (hasCatalogIds) {
      if (typeof payload.recordId === 'string' && payload.recordId.trim()) {
        fail('invalid_search_request', 'Record inspection requires a single catalogId.', 400);
      }
      if (!container.searchEngine.searchAll) {
        fail('search_error', 'Cross-catalog search is unavailable.', 501);
      }
      const { snapshots, explicitCatalogIds, preSkipped } = await loadCrossCatalogSnapshots(
        container.catalogService,
        payload.catalogIds,
        request.signal,
      );
      const res = await container.searchEngine.searchAll(payload, {
        snapshots,
        explicitCatalogIds,
        signal: request.signal,
      });
      return json(mergePreSkipped(res, preSkipped));
    }

    const catalogId = typeof payload.catalogId === 'string' && payload.catalogId.trim()
      ? payload.catalogId.trim()
      : undefined;
    const snapshot = catalogId ? await container.catalogService.snapshot(catalogId, request.signal) : undefined;
    if (!catalogId || !snapshot) {
      fail('invalid_search_request', 'catalogId is required for search.', 400);
    }
    if (typeof payload.recordId === 'string' && payload.recordId.trim()) {
      return json(
        await container.searchEngine.record(payload.recordId.trim(), {
          snapshot,
          audience: snapshot.audience,
          signal: request.signal,
        }),
      );
    }
    return json(
      await withSearchReadFallback(snapshot, payload.dataset, () => container.searchEngine.search(payload, {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      })),
    );
  });
