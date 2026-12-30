import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import type { KeyEncoding } from '../../domain/types';
import { isNonPublicAudience, isNonPublicRequestScope } from '../../lib/search-params';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { ExactResolveRequestInput } from '../../server/ports';
import { fail } from '../../server/shared';

const KEY_ENCODINGS = new Set<KeyEncoding>(['raw', 'at', 'hex', 'colon']);

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    if (isNonPublicRequestScope(request)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const container = await resolveRequestContainer(locals);
    const payload: unknown = await body(request);
    if (!isObject(payload)) {
      fail('invalid_search_request', 'Resolve request body must be a JSON object.', 400);
    }
    if (isNonPublicAudience(payload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    if (!container.exactResolve) {
      fail('search_not_supported', 'Exact-key resolution is not configured.', 501);
    }
    const catalogId = typeof payload.catalogId === 'string' ? payload.catalogId.trim() : '';
    const dataset = typeof payload.dataset === 'string' ? payload.dataset.trim() : '';
    if (!catalogId || !dataset) {
      fail('invalid_search_request', 'Resolve request requires catalogId and dataset.', 400);
    }
    if (
      payload.indexName !== undefined &&
      (typeof payload.indexName !== 'string' || !payload.indexName.trim())
    ) {
      fail('invalid_search_request', 'indexName must be a non-empty string.', 400);
    }
    const indexName = typeof payload.indexName === 'string' ? payload.indexName.trim() : undefined;
    const fields =
      Array.isArray(payload.fields) &&
      payload.fields.length > 0 &&
      payload.fields.every((item) => typeof item === 'string' && item.trim().length > 0)
        ? payload.fields
        : undefined;
    if (payload.fields !== undefined && !fields) {
      fail('invalid_search_request', 'fields must be a non-empty array of non-empty strings.', 400);
    }
    if (!indexName && !fields) {
      fail('invalid_search_request', 'Resolve request requires indexName or fields.', 400);
    }
    const key = payload.key;
    const keyValid =
      typeof key === 'string' ||
      (typeof key === 'number' && Number.isSafeInteger(key)) ||
      (Array.isArray(key) &&
        key.length > 0 &&
        key.every(
          (part) =>
            typeof part === 'string' || (typeof part === 'number' && Number.isSafeInteger(part)),
        ));
    if (!keyValid) {
      fail(
        'invalid_search_request',
        'key must be a string, safe integer, or non-empty array of strings/integers.',
        400,
      );
    }
    const keyEncoding = payload.keyEncoding;
    if (keyEncoding !== undefined && !KEY_ENCODINGS.has(keyEncoding as KeyEncoding)) {
      fail('invalid_search_request', 'keyEncoding must be "raw", "at", "hex", or "colon".', 400);
    }
    const limit = payload.limit;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit))) {
      fail('invalid_search_request', 'limit must be an integer.', 400);
    }

    const req: ExactResolveRequestInput = {
      catalogId,
      dataset,
      ...(indexName ? { indexName } : {}),
      ...(fields ? { fields } : {}),
      key: key as ExactResolveRequestInput['key'],
      ...(keyEncoding !== undefined ? { keyEncoding: keyEncoding as KeyEncoding } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    const snapshot = await container.catalogService.snapshot(catalogId, request.signal);
    return json(
      await container.exactResolve.resolve(req, {
        snapshot,
        audience: snapshot.audience,
        signal: request.signal,
      }),
    );
  });
