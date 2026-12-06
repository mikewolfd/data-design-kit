import { withSearchReadFallback } from '../../server/catalog-routes';
import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { SereneDbSearchRequestInput } from '../../server/ports';
import { fail } from '../../server/shared';

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const catalogId = url.searchParams.get('catalogId')?.trim() || undefined;
    const snapshot = catalogId ? await container.catalogService.snapshot(catalogId, request.signal) : undefined;
    if (!catalogId || !snapshot) {
      fail('invalid_search_request', 'catalogId is required for search.', 400);
    }
    if (url.searchParams.get('catalogs') === '1') {
      if (container.searchEngine.scopedCatalogMeta) {
        return json(
          await container.searchEngine.scopedCatalogMeta(snapshot, {
            audience: snapshot.audience,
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
    const req: SereneDbSearchRequestInput = {
      catalogId,
      dataset: url.searchParams.get('dataset')?.trim() || undefined,
      query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
      identifier: url.searchParams.get('identifier')?.trim() || null,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 25,
      page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
      sort: url.searchParams.get('sort'),
      matching: url.searchParams.get('matching') || 'all',
      date_field: url.searchParams.get('date_field') ?? undefined,
      date_from: url.searchParams.get('date_from') || null,
      date_to: url.searchParams.get('date_to') || null,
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
