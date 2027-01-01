import type { APIRoute } from 'astro';
import {
  recordCivicApiCall,
  resolveRequestContainer,
  sanitizeCivicIdentifier,
  summarizeDataResponse,
  utf8ByteLength,
} from '../../server/container';
import { body, jsonText, withApi } from '../../server/http';
import { isHttpErrorLike } from '../../server/shared';

function readSafeIdField(value: unknown, key: string): string {
  if (!value || typeof value !== 'object' || !(key in value)) return '';
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' ? sanitizeCivicIdentifier(field) : '';
}

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const started = performance.now();
    let catalogId = '';
    try {
      const { catalogService } = await resolveRequestContainer(locals);
      const payload: unknown = await body(request);
      catalogId = readSafeIdField(payload, 'catalogId');
      const result = await catalogService.sql(payload);
      const rawJson = JSON.stringify(result);
      const { resultCount, status } = summarizeDataResponse(result);
      await recordCivicApiCall(locals, {
        surface: 'api_sql',
        routeTemplate: '/api/sql',
        itemId: catalogId,
        enginePath: 'ddk-sql',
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
        surface: 'api_sql',
        routeTemplate: '/api/sql',
        itemId: catalogId,
        enginePath: 'ddk-sql',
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
