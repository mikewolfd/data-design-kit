import type { APIRoute } from 'astro';
import {
  recordCivicApiCall,
  resolveRequestContainer,
  sanitizeCivicIdentifier,
  summarizeDataResponse,
  utf8ByteLength,
} from '../../server/container';
import { body, jsonText, withApi } from '../../server/http';
import { ReadTrace } from '../../server/read-trace';
import { isHttpErrorLike } from '../../server/shared';

function readSafeIdField(value: unknown, key: string): string {
  if (!value || typeof value !== 'object' || !(key in value)) return '';
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' ? sanitizeCivicIdentifier(field) : '';
}

export const POST: APIRoute = async ({ request, locals }) => {
  const trace = request.headers.get('X-DDK-Trace') === 'ranges' ? new ReadTrace() : undefined;
  const response = await withApi(async () => {
    const started = performance.now();
    let catalogId = '';
    let datasetId = '';
    try {
      const { catalogService } = await resolveRequestContainer(locals);
      if (trace) trace.containerMs = trace.elapsed();
      /* Someone who leaves, or presses another heading, ends the read. */
      const { signal } = request;
      const payload: unknown = await body(request);
      catalogId = readSafeIdField(payload, 'catalogId');
      datasetId = readSafeIdField(payload, 'datasetId');
      const result = await catalogService.read(payload, { trace, signal, askServer: true });
      const rawJson = JSON.stringify(result);
      const { resultCount, status } = summarizeDataResponse(result);
      await recordCivicApiCall(locals, {
        surface: 'api_read',
        routeTemplate: '/api/read',
        itemId: catalogId && datasetId ? `${catalogId}/${datasetId}` : catalogId || datasetId,
        enginePath: 'r2-shard',
        status,
        filters: catalogId ? `catalog=${catalogId}` : '',
        request,
        latencyMs: performance.now() - started,
        resultCount,
        bytes: utf8ByteLength(rawJson),
        httpStatus: 200,
      });
      return jsonText(rawJson, 200);
    } catch (error) {
      const httpStatus = isHttpErrorLike(error)
        ? error.status
        : error instanceof SyntaxError
          ? 400
          : 409;
      await recordCivicApiCall(locals, {
        surface: 'api_read',
        routeTemplate: '/api/read',
        itemId: catalogId && datasetId ? `${catalogId}/${datasetId}` : catalogId || datasetId,
        enginePath: 'r2-shard',
        status: 'error',
        filters: catalogId ? `catalog=${catalogId}` : '',
        request,
        latencyMs: performance.now() - started,
        resultCount: 0,
        bytes: 0,
        httpStatus,
      });
      throw error;
    }
  });
  trace?.write(response.headers);
  return response;
};
