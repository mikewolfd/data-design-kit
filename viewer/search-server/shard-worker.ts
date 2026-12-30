/**
 * Private multiplexed shard Worker entrypoint for `ddk-row-search-shard`.
 *
 * Deployed with `workers_dev: false` and `preview_urls: false` (Service Binding only) sharing the
 * `ddk-row-search` R2 bucket. Every request validates non-public scope (`403` strictly before body
 * `413` or any R2 read) and requires `shard.shardId` to match an explicit `public` entry in
 * `SHARD_MANIFEST_ALLOWLIST_JSON`.
 */
import type { Bucket } from './serve';
import { isNonPublicAudience, isNonPublicRequestScope } from '../src/lib/search-params';

export const SHARD_SEARCH_PATH = '/v1/shard/search';
export const MAX_SHARD_REQUEST_BYTES = 256 * 1024;
const MAX_SHARD_SUBREQUESTS = 45;
const SHARD_REQUEST_SCHEMA = 'fast-search/shard-search-request';
const SHARD_PROTOCOL_VERSION = 1;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;

export type ShardAllowlistEntry = {
  manifestKey: string;
  r2Prefix?: string;
  audienceScope?: 'public' | 'enclave_private';
  audience_scope?: 'public' | 'enclave_private';
};

export type ShardEnv = {
  ROW_SEARCH_BUCKET: Bucket;
  SHARD_MANIFEST_ALLOWLIST_JSON?: string;
  MAX_SUBREQUESTS?: string;
};

export type ShardRequestHandler = (
  request: Request,
  env: ShardEnv,
  ctx: unknown,
  resolved: { shardId: string; manifestKey: string; r2Prefix?: string },
) => Promise<Response>;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function isSafeRelativeKey(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.length || raw !== raw.trim()) return false;
  if (/[\x00-\x1f\x7f\\:?#]/.test(raw) || ENCODED_TRAVERSAL_RE.test(raw)) return false;
  if (raw.startsWith('/') || raw.endsWith('/')) return false;
  return raw.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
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
  const out: Record<string, ShardAllowlistEntry> = {};
  for (const [shardId, entry] of Object.entries(parsed)) {
    if (!SAFE_ID_RE.test(shardId) || !isRecord(entry)) {
      throw new Error(`Invalid shard allowlist entry '${shardId}'.`);
    }
    if (!isSafeRelativeKey(entry.manifestKey)) {
      throw new Error(`Unsafe manifestKey for shard '${shardId}'.`);
    }
    if (entry.r2Prefix !== undefined && !isSafeRelativeKey(entry.r2Prefix)) {
      throw new Error(`Unsafe r2Prefix for shard '${shardId}'.`);
    }
    for (const key of ['audienceScope', 'audience_scope'] as const) {
      const val = entry[key];
      if (val !== undefined && val !== 'public' && val !== 'enclave_private') {
        throw new Error(`Invalid ${key} for shard '${shardId}'.`);
      }
    }
    out[shardId] = {
      manifestKey: entry.manifestKey,
      ...(entry.r2Prefix !== undefined ? { r2Prefix: entry.r2Prefix } : {}),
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

export function createMultiplexedShardWorker(handler?: ShardRequestHandler) {
  return {
    async fetch(request: Request, env: ShardEnv, ctx: unknown): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== SHARD_SEARCH_PATH) {
        return json({ problem: 'missing', code: 'not_found' }, 404);
      }
      if (request.method !== 'POST') {
        return json({ problem: 'question', code: 'method_not_allowed' }, 405);
      }
      // Fail closed with 403 disclosure_refused strictly before body 413 or any R2 read.
      if (isNonPublicRequestScope(request, url)) {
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
      if (!isRecord(shard) || typeof shard.shardId !== 'string' || !SAFE_ID_RE.test(shard.shardId)) {
        return json({ problem: 'question', code: 'bad_request' }, 400);
      }
      if (shard.r2Prefix !== undefined && !isSafeRelativeKey(shard.r2Prefix)) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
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
      if (entry.r2Prefix !== undefined && shard.r2Prefix !== undefined && shard.r2Prefix !== entry.r2Prefix) {
        return json({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }

      if (env.MAX_SUBREQUESTS !== undefined && env.MAX_SUBREQUESTS.trim() !== '') {
        const cap = Number(env.MAX_SUBREQUESTS.trim());
        if (!/^\d+$/.test(env.MAX_SUBREQUESTS.trim()) || !Number.isSafeInteger(cap) || cap < 1 || cap > MAX_SHARD_SUBREQUESTS) {
          return json({ problem: 'broken', code: 'search_unavailable' }, 503);
        }
      }

      if (!handler) {
        return json({ problem: 'unsupported', code: 'search_not_supported' }, 501);
      }

      const forwarded = new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: bodyText,
      });
      return handler(forwarded, env, ctx, {
        shardId: shard.shardId,
        manifestKey: entry.manifestKey,
        r2Prefix: entry.r2Prefix,
      });
    },
  };
}

export default createMultiplexedShardWorker();
