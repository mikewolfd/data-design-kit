/**
 * Pure fail-closed gateway routing `/v1/ddk/*` and `/healthz` to the `vpack-server` container pool.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero `@cloudflare/containers` or Node imports).
 */
import { readBoundedText } from '../src/lib/bounded-text';
import { isNonPublicAudience, isNonPublicRequestScope } from '../src/lib/search-params';

export const VPACK_CONTAINER_INTERNAL_ORIGIN = 'http://vpack-container';
export const VPACK_GATEWAY_PREFIX = '/v1/ddk';
export const VPACK_MAX_REQUEST_BYTES = 32_768;
export const VPACK_MAX_POOL_SIZE = 2;

const CATALOG_SHA256_HEADER = 'x-ddk-catalog-sha256';
const AUDIENCE_SCOPE_HEADER = 'x-audience-scope';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
/** Matches `vpack-server` `is_valid_collection_name` (`request.rs`) and reserved prefixes (`ddk_adapter.rs`). */
const CATALOG_NAME_RE = /^[a-z][a-z0-9_-]{0,43}$/;
const RESERVED_CATALOG_NAMES = new Set([
  'v1',
  'mcp',
  'page',
  'passage',
  'health',
  'healthz',
  'search',
  'docs',
  'all',
  'default',
]);
const DDK_ROUTE_RE =
  /^\/v1\/ddk\/([^/]+)\/(capabilities|search|graph\/neighbors|graph\/paths)$/;

export type VpackGatewayEnv = {
  AUDIENCE_SCOPE?: string;
  VPACK_CONTAINER_POOL_SIZE?: string;
};

export type VpackContainerTarget = {
  fetch(request: Request): Promise<Response>;
};

export type VpackGatewayDeps = {
  getContainerByName: (name: string) => VpackContainerTarget;
  getRandomContainer: (poolSize: number) => Promise<VpackContainerTarget>;
};

type ParsedGatewayRoute =
  | { kind: 'healthz'; method: 'GET'; targetPath: '/healthz' }
  | { kind: 'invalid_catalog' }
  | {
      kind: 'ddk';
      catalog: string;
      method: 'GET' | 'POST';
      targetPath: string;
    };

function sayJson(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', ...extraHeaders },
  });
}

function disclosureRefused(): Response {
  return sayJson({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
}

/** Normalizes a 64-hex SHA-256 digest (optional quotes and `sha256:` prefix). */
export function normalizeCatalogSha256(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  if (/^sha256:/i.test(value)) value = value.slice(7);
  const lower = value.toLowerCase();
  return SHA256_HEX_RE.test(lower) ? lower : undefined;
}

function parsePoolSize(raw: string | undefined): number {
  if (typeof raw !== 'string' || !raw.trim()) return 1;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 1;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 1;
  return Math.min(VPACK_MAX_POOL_SIZE, parsed);
}

function parseGatewayRoute(pathname: string): ParsedGatewayRoute | undefined {
  if (pathname === '/healthz') {
    return { kind: 'healthz', method: 'GET', targetPath: '/healthz' };
  }
  const match = DDK_ROUTE_RE.exec(pathname);
  if (!match) return undefined;
  const catalog = match[1]!;
  const tail = match[2]!;
  if (!CATALOG_NAME_RE.test(catalog) || RESERVED_CATALOG_NAMES.has(catalog)) {
    return { kind: 'invalid_catalog' };
  }
  return {
    kind: 'ddk',
    catalog,
    method: tail === 'capabilities' ? 'GET' : 'POST',
    targetPath: `/${catalog}/${tail}`,
  };
}

function isEnvNonPublic(env: VpackGatewayEnv): boolean {
  return (
    typeof env.AUDIENCE_SCOPE === 'string' &&
    env.AUDIENCE_SCOPE.trim() !== '' &&
    env.AUDIENCE_SCOPE.trim() !== 'public'
  );
}

async function selectTarget(deps: VpackGatewayDeps, poolSize: number): Promise<VpackContainerTarget> {
  if (poolSize <= 1) return deps.getContainerByName('vpack-0');
  return deps.getRandomContainer(poolSize);
}

function sanitizeContainerResponse(
  response: Response,
  expectedPin?: string,
): Response {
  const rawRespPin = response.headers.get(CATALOG_SHA256_HEADER);
  let verifiedUpstreamPin: string | undefined;
  if (expectedPin && rawRespPin !== null) {
    const normalizedRespPin = normalizeCatalogSha256(rawRespPin);
    if (!normalizedRespPin || normalizedRespPin !== expectedPin) {
      response.body?.cancel?.().catch(() => {});
      return sayJson({ problem: 'missing', code: 'catalog_sha_mismatch' }, 409);
    }
    verifiedUpstreamPin = normalizedRespPin;
  }
  const headers = new Headers();
  const contentType = response.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  headers.set('cache-control', 'no-store');
  // Preserve genuine upstream pin attestation only; never synthesize expectedPin if upstream omitted it.
  if (verifiedUpstreamPin) {
    headers.set(CATALOG_SHA256_HEADER, verifiedUpstreamPin);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Creates the fail-closed gateway handler shared by `worker.ts` and pure-Node unit tests. */
export function createVpackContainerGateway(deps: VpackGatewayDeps) {
  return async (request: Request, env: VpackGatewayEnv): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return sayJson({ problem: 'question', code: 'invalid_search_request' }, 400);
    }

    // Fail closed on any non-public deployment/header/query scope before inspecting bodies or waking containers.
    if (isEnvNonPublic(env) || isNonPublicRequestScope(request, url)) {
      return disclosureRefused();
    }

    const route = parseGatewayRoute(url.pathname);
    if (!route) {
      return sayJson({ problem: 'missing', code: 'search_not_indexed' }, 404);
    }
    if (route.kind === 'invalid_catalog') {
      return sayJson({ problem: 'question', code: 'invalid_search_request' }, 400);
    }
    if (request.method !== route.method) {
      return sayJson(
        { problem: 'question', code: 'method_not_allowed' },
        405,
        { allow: route.method },
      );
    }

    const poolSize = parsePoolSize(env.VPACK_CONTAINER_POOL_SIZE);

    if (route.kind === 'healthz') {
      try {
        const target = await selectTarget(deps, poolSize);
        const upstream = await target.fetch(
          new Request(`${VPACK_CONTAINER_INTERNAL_ORIGIN}/healthz`, {
            method: 'GET',
            headers: {
              accept: 'application/json',
              [AUDIENCE_SCOPE_HEADER]: 'public',
            },
          }),
        );
        return sanitizeContainerResponse(upstream);
      } catch {
        return sayJson({ problem: 'broken', code: 'search_unavailable' }, 503);
      }
    }

    // Require a valid 64-hex release pin on every /v1/ddk/* call so stale snapshots cannot silently serve.
    const rawPin = request.headers.get(CATALOG_SHA256_HEADER);
    const catalogPin = normalizeCatalogSha256(rawPin);
    if (!catalogPin) {
      return sayJson(
        {
          problem: 'question',
          code: 'invalid_search_request',
          message: 'x-ddk-catalog-sha256 must be a valid 64-character hexadecimal SHA-256 digest.',
        },
        400,
      );
    }

    let forwardBody: string | undefined;
    if (route.method === 'POST') {
      let text: string | undefined;
      try {
        text = await readBoundedText(request, VPACK_MAX_REQUEST_BYTES);
      } catch {
        return sayJson({ problem: 'question', code: 'invalid_search_request' }, 400);
      }
      if (text === undefined) {
        return sayJson({ problem: 'question', code: 'invalid_search_request' }, 413);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return sayJson({ problem: 'question', code: 'invalid_search_request' }, 400);
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return sayJson({ problem: 'question', code: 'invalid_search_request' }, 400);
      }
      if (isNonPublicAudience(parsed, 32)) {
        return disclosureRefused();
      }
      forwardBody = text;
    }

    // Forward only an explicit minimal header allowlist (never Authorization, Cookie, or client metadata).
    const headers = new Headers({
      accept: 'application/json',
      [AUDIENCE_SCOPE_HEADER]: 'public',
      [CATALOG_SHA256_HEADER]: catalogPin,
    });
    if (route.method === 'POST') headers.set('content-type', 'application/json');

    try {
      const target = await selectTarget(deps, poolSize);
      const upstream = await target.fetch(
        new Request(`${VPACK_CONTAINER_INTERNAL_ORIGIN}${route.targetPath}`, {
          method: route.method,
          headers,
          ...(forwardBody !== undefined ? { body: forwardBody } : {}),
        }),
      );
      return sanitizeContainerResponse(upstream, catalogPin);
    } catch {
      return sayJson({ problem: 'broken', code: 'search_unavailable' }, 503);
    }
  };
}
