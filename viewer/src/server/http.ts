import { parseRequest } from '../domain/exact';
import { readLegacyLocalsEnv } from './container';
import { getCloudflareWorkerEnv } from './runtime-target';
import { LIMITS, ViewerError, fail, isHttpErrorLike } from './shared';

let active = 0;
const MAX_ACTIVE = 32;
export const PUBLIC_CORS_PATHS = new Set([
  '/api/search',
  '/api/suggest',
  '/api/passages',
  '/api/facets',
  '/api/resolve',
  '/api/graph',
  '/api/mcp',
]);
export const PUBLIC_CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Server-Timing, X-DDK-Cache',
  'Timing-Allow-Origin': '*',
  'Access-Control-Max-Age': '600',
});

function isCloudflareWorkersRuntime(): boolean {
  return (
    (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ===
    'Cloudflare-Workers'
  );
}

export async function isPublicAudience(locals?: unknown): Promise<boolean> {
  let workerEnv: unknown = readLegacyLocalsEnv(locals);
  if (workerEnv === undefined) {
    try {
      workerEnv = await getCloudflareWorkerEnv();
    } catch {
      return false;
    }
  }
  if (workerEnv !== undefined) {
    if (workerEnv === null || typeof workerEnv !== 'object') return false;
    try {
      return (workerEnv as { DDK_VIEWER_AUDIENCE?: unknown }).DDK_VIEWER_AUDIENCE === 'public';
    } catch {
      return false;
    }
  }
  if (isCloudflareWorkersRuntime()) return false;
  return globalThis.process?.env?.DDK_VIEWER_AUDIENCE === 'public';
}

export async function isPublicCorsRequest(pathname: string, locals?: unknown): Promise<boolean> {
  return PUBLIC_CORS_PATHS.has(pathname) && (await isPublicAudience(locals));
}

export function publicCorsPreflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...PUBLIC_CORS_HEADERS,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function withPublicCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(PUBLIC_CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonHeaders(extraHeaders?: HeadersInit): Headers {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  if (extraHeaders) {
    for (const [key, val] of new Headers(extraHeaders).entries()) {
      headers.set(key, val);
    }
  }
  return headers;
}

export const jsonText = (rawJson: string, status = 200, extraHeaders?: HeadersInit): Response =>
  new Response(rawJson, { status, headers: jsonHeaders(extraHeaders) });

export const json = (value: unknown, status = 200, extraHeaders?: HeadersInit): Response =>
  jsonText(JSON.stringify(value), status, extraHeaders);
export async function withApi(action: () => Promise<Response>): Promise<Response> {
  if (active >= MAX_ACTIVE) {
    const response = json(
      { error: { code: 'server_busy', message: 'The bounded reader is busy. Retry shortly.' } },
      503,
    );
    response.headers.set('Retry-After', '1');
    return response;
  }
  active++;
  try {
    return await action();
  } catch (error) {
    if (isHttpErrorLike(error)) {
      const response = json(
        {
          error: {
            code: error.code,
            message: error.message,
            ...(error.data ? { data: error.data } : {}),
          },
        },
        error.status,
      );
      if (error.status === 429 && 'retryAfter' in error && typeof error.retryAfter === 'string') {
        response.headers.set('Retry-After', error.retryAfter);
      }
      if (error.status === 503 && error.code === 'server_busy')
        response.headers.set('Retry-After', '1');
      return response;
    }
    if (error instanceof SyntaxError)
      return json(
        {
          error: {
            code: 'invalid_json',
            message:
              'The JSON is malformed, contains duplicate keys, or uses an unsupported value.',
          },
        },
        400,
      );
    return json(
      {
        error: { code: 'internal_error', message: 'The request could not be completed right now.' },
      },
      502,
    );
  } finally {
    active--;
  }
}
export async function body(request: Request): Promise<any> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    fail('content_type', 'Send application/json.');
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > LIMITS.requestBytes))
    fail('request_budget', 'The request exceeds the supported byte budget.', 413);
  if (!request.body) fail('invalid_request', 'A JSON request body is required.');
  const reader = request.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel();
      reject(new ViewerError('deadline', 'The request body exceeded its deadline.', 408));
    }, LIMITS.deadlineMs);
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > LIMITS.requestBytes) {
        await reader.cancel();
        fail('request_budget', 'The request exceeds the supported byte budget.', 413);
      }
      chunks.push(value);
    }
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      return parseRequest(new TextDecoder('utf-8', { fatal: true }).decode(joined));
    } catch {
      fail(
        'invalid_json',
        'The JSON is malformed, ambiguous or exceeds the supported value budget.',
      );
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
