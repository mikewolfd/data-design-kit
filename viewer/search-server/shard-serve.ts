/**
 * Pure, engine-import-free multiplexed shard Worker logic for `ddk-row-search-shard`.
 *
 * Mirror of `serve.ts` vs `worker.ts`: keeps unit tests and CI free of static `.wasm` / `engine.mjs`
 * imports while `shard-worker.ts` supplies `engineMod.shardSearchHandler` at deploy time.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createIsolateRangeLru,
  fetchCachedR2MetaObject,
  fetchCachedR2RangeObject,
  fetchDirectR2RangeWithL1,
  getCachedR2MetaBinding,
  isCacheableR2Range,
  isContentAddressedR2Key,
  isPublicEnvAndRequest,
  isSafeImmutableR2Key,
  type Bucket,
  type CachedR2MetaBinding,
  type IsolateRangeLru,
} from './serve';
import { isNonPublicAudience, isNonPublicRequestScope } from '../src/lib/search-params';

export const SHARD_SEARCH_PATH = '/v1/shard/search';
export const MAX_SHARD_REQUEST_BYTES = 256 * 1024;
const DEFAULT_SHARD_SUBREQUESTS = 120;
const MAX_SHARD_SUBREQUESTS = 2000;
const SHARD_REQUEST_SCHEMA = 'fast-search/shard-search-request';
const SHARD_PROTOCOL_VERSION = 1;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ShardAllowlistEntry = {
  manifestKey: string;
  r2Prefix?: string;
  audienceScope?: 'public' | 'enclave_private';
  audience_scope?: 'public' | 'enclave_private';
};

export type ShardEnv = {
  ROW_SEARCH_BUCKET: Bucket & { head?(key: string): Promise<unknown> };
  AUDIENCE_SCOPE?: string;
  SHARD_MANIFEST_ALLOWLIST_JSON?: string;
  MAX_SUBREQUESTS?: string;
};

export type ShardResolvedTarget = {
  shardId: string;
  manifestKey: string;
  r2Prefix: string;
};

export type ShardRequestHandler = (
  request: Request,
  env: Record<string, unknown>,
  ctx: unknown,
  resolved: ShardResolvedTarget,
) => Promise<Response>;

export type ShardFetchObject = {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    ctx?: unknown,
  ): Promise<Response>;
};

class ShardSubrequestBudgetError extends Error {
  constructor(limit: number) {
    super(`shard subrequest budget ${limit} exhausted`);
    this.name = 'ShardSubrequestBudgetError';
  }
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function isSafeRelativeKey(raw: unknown, allowTrailingSlash = false): raw is string {
  if (typeof raw !== 'string' || !raw.length || raw !== raw.trim()) return false;
  if (/[\x00-\x1f\x7f\\:?#]/.test(raw) || ENCODED_TRAVERSAL_RE.test(raw)) return false;
  if (raw.startsWith('/')) return false;
  if (!allowTrailingSlash && raw.endsWith('/')) return false;
  const trimmed = allowTrailingSlash && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (!trimmed.length) return false;
  return trimmed.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function normalizePrefix(raw: string): string {
  return raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

function derivePrefixFromManifestKey(manifestKey: string): string {
  const slash = manifestKey.lastIndexOf('/');
  return slash === -1 ? '' : manifestKey.slice(0, slash);
}

type ShardBudgetStore = {
  used: number;
  limit: number;
  cachedR2Meta?: CachedR2MetaBinding;
  audiencePublic: boolean;
  l1RangeLru?: IsolateRangeLru;
};

const shardBudgetStorage = new AsyncLocalStorage<ShardBudgetStore>();
const stableBucketProxies = new WeakMap<object, ShardEnv['ROW_SEARCH_BUCKET']>();

function getStableCountedBucket(
  bucket: ShardEnv['ROW_SEARCH_BUCKET'],
): ShardEnv['ROW_SEARCH_BUCKET'] {
  const existing = stableBucketProxies.get(bucket);
  if (existing) return existing;
  const take = () => {
    const store = shardBudgetStorage.getStore();
    if (!store) {
      throw new ShardSubrequestBudgetError(0);
    }
    if (store.used >= store.limit) {
      throw new ShardSubrequestBudgetError(store.limit);
    }
    store.used += 1;
    return store;
  };
  const proxy: ShardEnv['ROW_SEARCH_BUCKET'] = {
    async get(key, options) {
      const store = take();
      if (options?.onlyIf === undefined && isSafeImmutableR2Key(key)) {
        const l1Lru =
          store.audiencePublic && store.l1RangeLru && isContentAddressedR2Key(key)
            ? store.l1RangeLru
            : undefined;
        if (store.cachedR2Meta) {
          if (options?.range === undefined) {
            return fetchCachedR2MetaObject(store.cachedR2Meta, key);
          }
          if (isCacheableR2Range(options.range)) {
            return fetchCachedR2RangeObject(
              store.cachedR2Meta,
              key,
              options.range.offset,
              options.range.length,
              l1Lru,
            );
          }
        } else if (l1Lru && isCacheableR2Range(options?.range)) {
          return fetchDirectR2RangeWithL1(
            bucket,
            key,
            options.range.offset,
            options.range.length,
            l1Lru,
          );
        }
      }
      return bucket.get(key, options);
    },
    ...(typeof bucket.head === 'function'
      ? {
          async head(key: string) {
            take();
            return bucket.head!(key);
          },
        }
      : {}),
  };
  stableBucketProxies.set(bucket, proxy);
  return proxy;
}

export function parseShardAllowlist(raw: string | undefined): Record<string, ShardAllowlistEntry> {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('SHARD_MANIFEST_ALLOWLIST_JSON is required.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SHARD_MANIFEST_ALLOWLIST_JSON must be valid JSON.');
  }
  if (!isRecord(parsed)) {
    throw new Error('SHARD_MANIFEST_ALLOWLIST_JSON must be a JSON object.');
  }
  const out = Object.create(null) as Record<string, ShardAllowlistEntry>;
  for (const [shardId, entry] of Object.entries(parsed)) {
    if (FORBIDDEN_KEYS.has(shardId) || !SAFE_ID_RE.test(shardId) || !isRecord(entry)) {
      throw new Error(`Invalid shard allowlist entry '${shardId}'.`);
    }
    if (!isSafeRelativeKey(entry.manifestKey, false)) {
      throw new Error(`Unsafe manifestKey for shard '${shardId}'.`);
    }
    let normalizedPrefix: string | undefined;
    if (entry.r2Prefix !== undefined) {
      if (!isSafeRelativeKey(entry.r2Prefix, true)) {
        throw new Error(`Unsafe r2Prefix for shard '${shardId}'.`);
      }
      normalizedPrefix = normalizePrefix(entry.r2Prefix);
    }
    for (const key of ['audienceScope', 'audience_scope'] as const) {
      const val = entry[key];
      if (val !== undefined && val !== 'public' && val !== 'enclave_private') {
        throw new Error(`Invalid ${key} for shard '${shardId}'.`);
      }
    }
    out[shardId] = {
      manifestKey: entry.manifestKey,
      ...(normalizedPrefix !== undefined ? { r2Prefix: normalizedPrefix } : {}),
      ...(entry.audienceScope !== undefined
        ? { audienceScope: entry.audienceScope as 'public' | 'enclave_private' }
        : {}),
      ...(entry.audience_scope !== undefined
        ? { audience_scope: entry.audience_scope as 'public' | 'enclave_private' }
        : {}),
    };
  }
  return out;
}

async function readBoundedUtf8(request: Request, maxBytes: number): Promise<string | undefined> {
  if (!request.body) return '';
  const contentLength = request.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    await request.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(joined);
}

export function createMultiplexedShardWorker(
  handler?: ShardRequestHandler | ShardFetchObject,
) {
  const isolateRangeLru = createIsolateRangeLru();
  return {
    async fetch(request: Request, env: ShardEnv, ctx: unknown): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== SHARD_SEARCH_PATH) {
        return json({ problem: 'missing', code: 'not_found' }, 404);
      }
      if (request.method !== 'POST') {
        return json({ problem: 'question', code: 'method_not_allowed' }, 405);
      }
      // Fail closed with 403 disclosure_refused strictly before body 413, 400, or any R2 read.
      if (
        (typeof env.AUDIENCE_SCOPE === 'string' &&
          env.AUDIENCE_SCOPE.trim() !== '' &&
          env.AUDIENCE_SCOPE.trim() !== 'public') ||
        isNonPublicRequestScope(request, url)
      ) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }

      let bodyText: string | undefined;
      try {
        bodyText = await readBoundedUtf8(request, MAX_SHARD_REQUEST_BYTES);
      } catch {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }
      if (bodyText === undefined) {
        return json({ problem: 'question', code: 'payload_too_large' }, 413);
      }

      let body: unknown;
      try {
        body = JSON.parse(bodyText);
      } catch {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }
      if (!isRecord(body)) {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }
      // Fail closed 403 on non-public audienceScope/audience_scope anywhere in body or shard descriptor.
      if (isNonPublicAudience(body) || (isRecord(body.shard) && isNonPublicAudience(body.shard))) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }

      if (body.schema !== SHARD_REQUEST_SCHEMA || body.version !== SHARD_PROTOCOL_VERSION) {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }
      const shard = body.shard;
      if (
        !isRecord(shard) ||
        typeof shard.shardId !== 'string' ||
        FORBIDDEN_KEYS.has(shard.shardId) ||
        !SAFE_ID_RE.test(shard.shardId)
      ) {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }
      let reqPrefix: string | undefined;
      if (shard.r2Prefix !== undefined) {
        if (!isSafeRelativeKey(shard.r2Prefix, true)) {
          return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
        }
        reqPrefix = normalizePrefix(shard.r2Prefix);
      }
      if (
        typeof body.topK !== 'number' ||
        !Number.isSafeInteger(body.topK) ||
        body.topK < 1 ||
        body.topK > 1000
      ) {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }

      let allowlist: Record<string, ShardAllowlistEntry>;
      try {
        allowlist = parseShardAllowlist(env.SHARD_MANIFEST_ALLOWLIST_JSON);
      } catch {
        return json({ problem: 'broken', code: 'search_unavailable' }, 503);
      }

      const entry = Object.hasOwn(allowlist, shard.shardId) ? allowlist[shard.shardId] : undefined;
      if (!entry) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      if (
        (entry.audienceScope !== undefined && entry.audienceScope !== 'public') ||
        (entry.audience_scope !== undefined && entry.audience_scope !== 'public')
      ) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      const expectedPrefix =
        entry.r2Prefix !== undefined
          ? entry.r2Prefix
          : derivePrefixFromManifestKey(entry.manifestKey);
      if (reqPrefix !== undefined && reqPrefix !== expectedPrefix) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }

      let subrequestCap = DEFAULT_SHARD_SUBREQUESTS;
      if (env.MAX_SUBREQUESTS !== undefined && env.MAX_SUBREQUESTS.trim() !== '') {
        const trimmed = env.MAX_SUBREQUESTS.trim();
        const cap = Number(trimmed);
        if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(cap) || cap < 1 || cap > MAX_SHARD_SUBREQUESTS) {
          return json({ problem: 'broken', code: 'search_unavailable' }, 503);
        }
        subrequestCap = cap;
      }

      if (!handler) {
        return json({ problem: 'unsupported', code: 'search_not_supported' }, 501);
      }

      if (!env.ROW_SEARCH_BUCKET || typeof env.ROW_SEARCH_BUCKET.get !== 'function') {
        return json({ problem: 'broken', code: 'search_unavailable' }, 503);
      }

      const countedBucket = getStableCountedBucket(env.ROW_SEARCH_BUCKET);
      const shardEnv: Record<string, unknown> = {
        ...env,
        SEARCH_BUCKET: countedBucket,
        ROW_SEARCH_BUCKET: countedBucket,
        MANIFEST_KEY: entry.manifestKey,
        MAX_SUBREQUESTS: String(subrequestCap),
      };
      const forwarded = new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: bodyText,
      });
      const resolved: ShardResolvedTarget = {
        shardId: shard.shardId,
        manifestKey: entry.manifestKey,
        r2Prefix: expectedPrefix,
      };
      try {
        return await shardBudgetStorage.run(
          {
            used: 0,
            limit: subrequestCap,
            cachedR2Meta: getCachedR2MetaBinding(ctx),
            audiencePublic: isPublicEnvAndRequest(request, env),
            l1RangeLru: isolateRangeLru,
          },
          () =>
            typeof handler === 'function'
              ? handler(forwarded, shardEnv, ctx, resolved)
              : handler.fetch(forwarded, shardEnv, ctx),
        );
      } catch (err) {
        if (err instanceof ShardSubrequestBudgetError) {
          return json({ problem: 'interrupted', code: 'shard_subrequest_budget' }, 504);
        }
        if (
          err &&
          typeof err === 'object' &&
          (err as { status?: unknown }).status === 403 &&
          (err as { code?: unknown }).code === 'disclosure_refused'
        ) {
          return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
        }
        return json({ problem: 'broken', code: 'search_unavailable' }, 503);
      }
    },
  };
}
