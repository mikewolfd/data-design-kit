import { graphAnalytics, validAnalytics } from '../../lib/graph-analytics';
import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import type { GraphDirection, GraphNodeRefInput } from '../../domain/types';
import {
  graphRequestFields,
  validGraphClocks,
  validEdgeTypeLimit,
  isFsgxPolicy,
  isGraphEdgeIds,
} from '../../lib/graph-policy';
import { isNonPublicAudience, isNonPublicRequestScope } from '../../lib/search-params';
import { resolveRequestContainer } from '../../server/container';
import {
  getDefaultEdgeCache,
  isEdgeCacheRequestEligible,
  resolveEdgeCacheOrigin,
  respondWithEdgeCache,
} from '../../server/edge-cache';
import { body, withApi } from '../../server/http';
import type { GraphNeighborsRequestInput, GraphPathsRequestInput } from '../../server/ports';
import { fail, LIMITS } from '../../server/shared';

const GRAPH_DIRECTIONS = new Set<GraphDirection>(['out', 'in', 'both']);

function parseNodeRef(value: unknown, label: string): GraphNodeRefInput {
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => key !== 'dataset' && key !== 'key') ||
    typeof value.dataset !== 'string' ||
    !value.dataset.trim() ||
    !Array.isArray(value.key) ||
    value.key.length === 0 ||
    !value.key.every(
      (part) =>
        (typeof part === 'string' && part.length > 0) ||
        (typeof part === 'number' && Number.isSafeInteger(part)),
    )
  ) {
    fail(
      'invalid_search_request',
      `${label} must specify a non-empty dataset and key array of strings or integers.`,
      400,
    );
  }
  return {
    dataset: value.dataset.trim(),
    key: value.key as (string | number)[],
  };
}

function parseCommonGraphArgs(payload: Record<string, unknown>) {
  const direction = payload.direction;
  if (direction !== undefined && !GRAPH_DIRECTIONS.has(direction as GraphDirection)) {
    fail('invalid_search_request', 'direction must be "out", "in", or "both".', 400);
  }
  const edgeIds = payload.edgeIds;
  if (edgeIds !== undefined && !isGraphEdgeIds(edgeIds)) {
    fail('invalid_search_request', 'edgeIds must be an array of up to 64 non-empty strings.', 400);
  }
  const { fsgxPolicy } = payload;
  if (fsgxPolicy !== undefined && !isFsgxPolicy(fsgxPolicy)) {
    fail('invalid_search_request', 'Check the fields and values in fsgxPolicy.', 400);
  }
  if (!validGraphClocks(payload))
    fail(
      'invalid_search_request',
      'Check asOf, observed, asOfYear and currentOnly for conflicting or invalid values.',
      400,
    );
  if (
    payload.limit !== undefined &&
    (typeof payload.limit !== 'number' || !Number.isInteger(payload.limit))
  ) {
    fail('invalid_search_request', 'limit must be an integer.', 400);
  }
  return {
    ...(direction !== undefined ? { direction: direction as GraphDirection } : {}),
    ...(edgeIds !== undefined ? { edgeIds } : {}),
    ...(fsgxPolicy !== undefined ? { fsgxPolicy } : {}),
    ...(payload.asOf !== undefined ? { asOf: payload.asOf as [number, number] } : {}),
    ...(payload.observed !== undefined ? { observed: payload.observed as number } : {}),
    ...(payload.currentOnly !== undefined ? { currentOnly: payload.currentOnly as boolean } : {}),
    ...(payload.asOfYear !== undefined ? { asOfYear: payload.asOfYear as number | null } : {}),
    ...(payload.limit !== undefined ? { limit: payload.limit as number } : {}),
  };
}

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const totalStart = performance.now();
    if (isNonPublicRequestScope(request)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const containerStart = performance.now();
    const container = await resolveRequestContainer(locals);
    const containerMs = performance.now() - containerStart;
    const payload: unknown = await body(request);
    if (!isObject(payload)) {
      fail('invalid_search_request', 'Graph request body must be a JSON object.', 400);
    }
    if (isNonPublicAudience(payload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    if (!container.graphQuery) {
      fail('search_not_supported', 'Graph query is not configured.', 501);
    }
    const catalogId = typeof payload.catalogId === 'string' ? payload.catalogId.trim() : '';
    if (!catalogId) {
      fail('invalid_search_request', 'Graph request requires catalogId.', 400);
    }
    const edgeCache = getDefaultEdgeCache();
    const eligible =
      Boolean(edgeCache) &&
      (await isEdgeCacheRequestEligible({
        request,
        locals,
        payload,
      }));
    const origin = eligible ? await resolveEdgeCacheOrigin(request, locals) : undefined;
    const action: unknown = payload.action;
    if (action !== 'neighbors' && action !== 'paths') {
      const tool = graphAnalytics.find((t) => t.path === action || t.capability === action);
      const { catalogId: _catalog, action: _action, ...args } = payload;
      if (!tool || !validAnalytics(tool, args))
        fail('invalid_search_request', 'Check the graph action and its arguments.', 400);
      if (!container.graphQuery.analytics)
        fail('search_not_supported', 'Graph analytics unavailable.', 501);
      const snapStart = performance.now();
      const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
      const snapMs = containerMs + (performance.now() - snapStart);
      const expected = request.headers.get('x-ddk-catalog-sha256');
      if (expected !== null && expected !== snapshot.identity.catalogSha256)
        fail('catalog_mismatch', 'Reopen this catalog before querying the graph.', 409);
      return respondWithEdgeCache({
        origin,
        endpoint: '/api/graph',
        params: { action: tool.capability, catalogId, args },
        snapshots: [snapshot],
        eligible,
        edgeCache,
        locals,
        snapMs,
        totalStart,
        run: () =>
          container.graphQuery!.analytics!(tool.capability, args, {
            snapshot,
            audience: snapshot.audience,
            signal: request.signal,
          }),
      });
    }
    if (
      Object.keys(payload).some(
        (key) => key !== 'catalogId' && key !== 'action' && !graphRequestFields[action].has(key),
      )
    ) {
      fail(
        'invalid_search_request',
        'Unknown graph field. Put traversal filters inside fsgxPolicy.',
        400,
      );
    }
    const common = parseCommonGraphArgs(payload);

    if (action === 'neighbors') {
      if (!validEdgeTypeLimit(payload, LIMITS.graphMaxNeighbors))
        fail(
          'invalid_search_request',
          'Use a positive maxPerEdgeType within the neighbor limit and omit cursor.',
          400,
        );
      if (
        payload.cursor !== undefined &&
        payload.cursor !== null &&
        typeof payload.cursor !== 'string'
      ) {
        fail('invalid_search_request', 'cursor must be a string or null.', 400);
      }
      const req: GraphNeighborsRequestInput = {
        catalogId,
        node: parseNodeRef(payload.node, 'node'),
        ...common,
        ...(payload.maxPerEdgeType !== undefined
          ? { maxPerEdgeType: payload.maxPerEdgeType as number }
          : {}),
        ...(payload.cursor !== undefined ? { cursor: payload.cursor as string | null } : {}),
      };
      const snapStart = performance.now();
      const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
      const snapMs = containerMs + (performance.now() - snapStart);
      // Pin neighbors to the same catalog snapshot as paths when the caller supplies a digest.
      const expected = request.headers.get('x-ddk-catalog-sha256');
      if (expected !== null && expected !== snapshot.identity.catalogSha256)
        fail('catalog_mismatch', 'Reopen this catalog before inspecting neighbors.', 409);
      return respondWithEdgeCache({
        origin,
        endpoint: '/api/graph',
        params: { action: 'neighbors', req },
        snapshots: [snapshot],
        eligible,
        edgeCache,
        locals,
        snapMs,
        totalStart,
        run: () =>
          container.graphQuery!.neighbors(req, {
            snapshot,
            audience: snapshot.audience,
            signal: request.signal,
          }),
      });
    }

    if (
      payload.maxHops !== undefined &&
      (typeof payload.maxHops !== 'number' ||
        !Number.isInteger(payload.maxHops) ||
        payload.maxHops < 1 ||
        payload.maxHops > LIMITS.graphMaxHops)
    ) {
      fail(
        'invalid_search_request',
        `maxHops must be an integer from 1 to ${LIMITS.graphMaxHops}.`,
        400,
      );
    }
    if (payload.minHops !== undefined && typeof payload.minHops !== 'number') {
      fail('invalid_search_request', 'minHops must be an integer from 1 to maxHops.', 400);
    }
    if (
      payload.targetDataset !== undefined &&
      (typeof payload.targetDataset !== 'string' || !payload.targetDataset.trim())
    ) {
      fail('invalid_search_request', 'targetDataset must be a non-empty string.', 400);
    }
    const target =
      payload.target !== undefined && payload.target !== null
        ? parseNodeRef(payload.target, 'target')
        : undefined;
    const req: GraphPathsRequestInput = {
      catalogId,
      start: parseNodeRef(payload.start, 'start'),
      ...(target ? { target } : {}),
      ...(typeof payload.targetDataset === 'string'
        ? { targetDataset: payload.targetDataset.trim() }
        : {}),
      ...(payload.maxHops !== undefined ? { maxHops: payload.maxHops as number } : {}),
      ...(payload.minHops !== undefined ? { minHops: payload.minHops } : {}),
      ...common,
    };
    const snapStart = performance.now();
    const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
    const snapMs = containerMs + (performance.now() - snapStart);
    // Each wave of a copied path must use the same catalog as the starting row.
    const expected = request.headers.get('x-ddk-catalog-sha256');
    if (expected !== null && expected !== snapshot.identity.catalogSha256)
      fail('catalog_mismatch', 'Reopen this catalog before following paths.', 409);
    return respondWithEdgeCache({
      origin,
      endpoint: '/api/graph',
      params: { action: 'paths', req },
      snapshots: [snapshot],
      eligible,
      edgeCache,
      locals,
      snapMs,
      totalStart,
      run: () =>
        container.graphQuery!.paths(req, {
          snapshot,
          audience: snapshot.audience,
          signal: request.signal,
        }),
    });
  });
