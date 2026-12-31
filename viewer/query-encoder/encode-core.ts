import { readBoundedText } from '../src/lib/bounded-text';
import {
  isNonPublicAudience,
  isNonPublicRequestScope,
  SEARCH_QUERY_BYTES_CAP,
} from '../src/lib/search-params';

export type EncoderHandle = {
  encodeText(text: string, vector: Float32Array): number;
  metaJson?(): string;
  free?(): void;
};

export type AssetFetcher = {
  fetch(input: Request | string): Promise<Response>;
};

export type BucketLike = {
  get(key: string): Promise<{
    size: number;
    body?: { cancel?(): Promise<void> } | null;
    arrayBuffer(): Promise<ArrayBuffer>;
  } | null>;
};

export type EncoderEnv = {
  AUDIENCE_SCOPE: string;
  MODEL_KEY: string;
  MODEL_SPACE: string;
  MODEL_DIM: string;
  MODEL_SHA256?: string;
  ASSETS?: AssetFetcher;
  ROW_SEARCH_BUCKET?: BucketLike;
};

export type CachedEncodeProps = {
  query: string;
  queryPrefix: string;
  modelSpace: string;
  modelDim: number;
  modelSha256: string;
};

export type CachedEncodeBinding = {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
};

export type EncoderContext = {
  props?: Partial<CachedEncodeProps>;
  waitUntil?(promise: Promise<unknown>): void;
  exports?: {
    CachedEncode?: (options: { props: CachedEncodeProps }) => CachedEncodeBinding;
  };
};

type Dependencies = {
  loadWasm(): Promise<(bytes: Uint8Array) => EncoderHandle>;
  sha256(bytes: ArrayBuffer): Promise<string>;
};

type EncodeCacheStatus = 'HIT' | 'MISS' | 'LRU';

const reply = (status: number, body: object, extraHeaders?: Record<string, string>) =>
  Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', ...extraHeaders },
  });
const refused = () => reply(403, { code: 'disclosure_refused' });
const invalid = () => reply(400, { code: 'invalid_search_request' });
const unavailable = () => reply(503, { code: 'encoder_unavailable' });
const maxModelBytes = 48 * 1024 * 1024;
const maxLruEntries = 512;
const maxModelsPerBucket = 1;
const hex64Re = /^[0-9a-f]{64}$/;
// Bump v1 if encoder output math changes without rotating MODEL_SHA256.
const cachedPathRe = /^\/__encode\/v1\/([0-9a-f]{64})$/;
const qValueRe = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
const utf8Encoder = new TextEncoder();
const NO_ASSETS = {};
const NO_BUCKET = {};
const requestKeys = new Set([
  'query',
  'expectedSpace',
  'expectedDim',
  'queryPrefix',
  'audienceScope',
  'audience_scope',
]);

class InvalidPrefixError extends Error {}

// Older WASM builds apply the tokenizer prefix but omit it from metaJson().
function embeddedPrefix(bytes: ArrayBuffer): string {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (bytes.byteLength < 16 || decoder.decode(new Uint8Array(bytes, 0, 8)) !== 'FSQ00001')
    return '';
  const length = new DataView(bytes).getBigUint64(8, true);
  if (length > BigInt(Math.min(bytes.byteLength - 16, 1024 * 1024)))
    throw new Error('Invalid model header');
  const header = JSON.parse(decoder.decode(new Uint8Array(bytes, 16, Number(length))));
  const value = header?.tokenizer?.queryPrefix ?? '';
  if (typeof value !== 'string') throw new Error('Invalid tokenizer prefix');
  return value;
}

function modelAssetName(modelKey: string): string | undefined {
  const parts = modelKey.split('/');
  const name = parts[parts.length - 1];
  if (!name || name === '.' || name === '..' || name.includes('\\') || name.includes('\0'))
    return undefined;
  return name;
}

function hasValidConfig(env: EncoderEnv, dimension: number): env is EncoderEnv & {
  MODEL_SHA256: string;
} {
  return (
    Boolean(env.MODEL_KEY) &&
    Boolean(env.MODEL_SPACE) &&
    Number.isSafeInteger(dimension) &&
    dimension >= 1 &&
    dimension <= 4096 &&
    typeof env.MODEL_SHA256 === 'string' &&
    hex64Re.test(env.MODEL_SHA256)
  );
}

function float32ToBytesLE(vector: Float32Array): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(vector.length * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < vector.length; i++) view.setFloat32(i * 4, vector[i], true);
  return new Uint8Array(buffer);
}

function bytesLEToFloat32(buffer: ArrayBuffer, dimension: number): Float32Array | undefined {
  if (buffer.byteLength !== dimension * 4) return undefined;
  const view = new DataView(buffer);
  const out = new Float32Array(dimension);
  for (let i = 0; i < dimension; i++) out[i] = view.getFloat32(i * 4, true);
  if (!out.every(Number.isFinite) || !out.some(Boolean)) return undefined;
  return out;
}

function canonicalKeyText(
  modelSha256: string,
  modelSpace: string,
  dimension: number,
  queryPrefix: string,
  query: string,
): string {
  return JSON.stringify([modelSha256, modelSpace, dimension, queryPrefix, query]);
}

function encodeUtf8Buffer(text: string): ArrayBuffer {
  const bytes = utf8Encoder.encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function createVectorLru(maxEntries = maxLruEntries) {
  const entries = new Map<string, Float32Array>();
  return {
    get(key: string): Float32Array | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return new Float32Array(hit);
    },
    set(key: string, vector: Float32Array): void {
      if (entries.has(key)) entries.delete(key);
      else if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, new Float32Array(vector));
    },
    clear(): void {
      entries.clear();
    },
  };
}

type VectorLru = ReturnType<typeof createVectorLru>;

async function readBoundedArrayBuffer(response: Response, limit: number): Promise<ArrayBuffer> {
  const contentLength = response.headers.get('content-length');
  let expected: number | undefined;
  if (contentLength && /^\d+$/.test(contentLength)) {
    expected = Number(contentLength);
    if (!Number.isSafeInteger(expected) || expected < 1 || expected > limit) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('Model unavailable');
    }
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (
      buffer.byteLength < 1 ||
      buffer.byteLength > limit ||
      (expected !== undefined && buffer.byteLength !== expected)
    )
      throw new Error('Model unavailable');
    return buffer;
  }
  const reader = response.body.getReader();
  let total = 0;
  if (expected !== undefined) {
    const out = new Uint8Array(expected);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total + value.byteLength > expected) {
          await reader.cancel().catch(() => {});
          throw new Error('Model unavailable');
        }
        out.set(value, total);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    if (total !== expected) throw new Error('Model unavailable');
    return out.buffer;
  }
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('Model unavailable');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total < 1) throw new Error('Model unavailable');
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined.buffer;
}

function splitOutsideQuotes(input: string, delimiter: string): string[] | undefined {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  if (inQuotes || escaped) return undefined;
  parts.push(input.slice(start));
  return parts;
}

function prefersBinaryOctetStream(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  const ranges = splitOutsideQuotes(acceptHeader, ',');
  if (!ranges) return false;
  let bestBinary = -1;
  let explicitJson = -1;
  let wildApp = -1;
  let wildAll = -1;
  for (const rawRange of ranges) {
    const parts = splitOutsideQuotes(rawRange.trim(), ';');
    if (!parts) return false;
    const mediaType = parts[0]?.trim().toLowerCase();
    if (
      mediaType !== 'application/octet-stream' &&
      mediaType !== 'application/json' &&
      mediaType !== 'application/*' &&
      mediaType !== '*/*'
    )
      continue;
    let q = 1.0;
    let valid = true;
    let sawQ = false;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i].trim();
      if (!param) continue;
      const eq = param.indexOf('=');
      if (eq < 0) continue;
      const name = param.slice(0, eq).trim().toLowerCase();
      if (name !== 'q') continue;
      const rawQ = param.slice(eq + 1).trim();
      if (sawQ || !qValueRe.test(rawQ)) {
        valid = false;
        break;
      }
      sawQ = true;
      q = Number(rawQ);
    }
    if (!valid) continue;
    if (mediaType === 'application/octet-stream') bestBinary = Math.max(bestBinary, q);
    else if (mediaType === 'application/json') explicitJson = Math.max(explicitJson, q);
    else if (mediaType === 'application/*') wildApp = Math.max(wildApp, q);
    else wildAll = Math.max(wildAll, q);
  }
  const effectiveJson = explicitJson >= 0 ? explicitJson : wildApp >= 0 ? wildApp : wildAll;
  return bestBinary > 0 && bestBinary >= effectiveJson;
}

function bindWaitUntil(
  ctx?: EncoderContext,
): ((promise: Promise<unknown>) => void) | undefined {
  if (typeof ctx?.waitUntil !== 'function') return undefined;
  return (promise) => {
    ctx.waitUntil?.(promise);
  };
}

function formatEncodeResponse(
  request: Request,
  vector: Float32Array,
  dimension: number,
  space: string,
  started: number,
  cacheStatus: EncodeCacheStatus,
): Response {
  if (prefersBinaryOctetStream(request.headers.get('accept'))) {
    return new Response(float32ToBytesLE(vector), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'x-vector-dim': String(dimension),
        'x-vector-space': space,
        'x-encode-cache': cacheStatus,
      },
    });
  }
  return reply(
    200,
    {
      vector: Array.from(vector),
      dim: dimension,
      space,
      elapsedMs: performance.now() - started,
    },
    { 'x-encode-cache': cacheStatus },
  );
}

async function fetchModelBytes(env: EncoderEnv): Promise<ArrayBuffer> {
  const assetName = modelAssetName(env.MODEL_KEY);
  if (env.ASSETS && assetName) {
    const assetRes = await env.ASSETS.fetch(
      new Request('https://assets.internal/' + encodeURIComponent(assetName)),
    );
    if (assetRes.status === 404) {
      await assetRes.body?.cancel?.().catch(() => {});
    } else if (assetRes.ok) {
      return readBoundedArrayBuffer(assetRes, maxModelBytes);
    } else {
      await assetRes.body?.cancel?.().catch(() => {});
      throw new Error('Model unavailable');
    }
  }
  if (!env.ROW_SEARCH_BUCKET) throw new Error('Model unavailable');
  const object = await env.ROW_SEARCH_BUCKET.get(env.MODEL_KEY);
  if (
    !object ||
    !Number.isSafeInteger(object.size) ||
    object.size < 1 ||
    object.size > maxModelBytes
  ) {
    await object?.body?.cancel?.().catch(() => {});
    throw new Error('Model unavailable');
  }
  const bytes = await object.arrayBuffer();
  if (bytes.byteLength !== object.size) throw new Error('Model verification failed');
  return bytes;
}

async function parseEncodeRequest(
  request: Request,
  dimension: number,
  modelSpace: string,
): Promise<{ ok: true; query: string; queryPrefix: string | undefined } | { ok: false; response: Response }> {
  try {
    const raw = await readBoundedText(request, SEARCH_QUERY_BYTES_CAP);
    if (raw === undefined) return { ok: false, response: reply(413, { code: 'request_too_large' }) };
    const body = JSON.parse(raw);
    if (isNonPublicAudience(body)) return { ok: false, response: refused() };
    if (
      typeof body?.query !== 'string' ||
      !body.query.trim() ||
      (body.expectedDim !== undefined && body.expectedDim !== dimension) ||
      (body.expectedSpace !== undefined && body.expectedSpace !== modelSpace) ||
      (body.queryPrefix !== undefined && typeof body.queryPrefix !== 'string') ||
      Object.keys(body).some((key) => !requestKeys.has(key))
    )
      return { ok: false, response: invalid() };
    return { ok: true, query: body.query, queryPrefix: body.queryPrefix };
  } catch {
    return { ok: false, response: invalid() };
  }
}

async function fetchViaCachedExport(
  cachedExport: (options: { props: CachedEncodeProps }) => CachedEncodeBinding,
  deps: Dependencies,
  cacheKey: string,
  props: CachedEncodeProps,
): Promise<{ ok: true; vector: Float32Array; cacheStatus: EncodeCacheStatus } | { ok: false; response: Response }> {
  const keyHash = await deps.sha256(encodeUtf8Buffer(cacheKey));
  const target = cachedExport({ props });
  const cachedRes = await target.fetch(
    new Request('https://query-encoder.internal/__encode/v1/' + keyHash, { method: 'GET' }),
  );
  if (cachedRes.status === 400) {
    await cachedRes.body?.cancel?.().catch(() => {});
    return { ok: false, response: invalid() };
  }
  if (cachedRes.status === 403) {
    await cachedRes.body?.cancel?.().catch(() => {});
    return { ok: false, response: refused() };
  }
  if (cachedRes.status !== 200) {
    await cachedRes.body?.cancel?.().catch(() => {});
    return { ok: false, response: unavailable() };
  }
  if (
    cachedRes.headers.get('x-vector-dim') !== String(props.modelDim) ||
    cachedRes.headers.get('x-vector-space') !== props.modelSpace ||
    cachedRes.headers.get('x-model-sha256') !== props.modelSha256
  ) {
    await cachedRes.body?.cancel?.().catch(() => {});
    return { ok: false, response: unavailable() };
  }
  const vector = bytesLEToFloat32(
    await readBoundedArrayBuffer(cachedRes, props.modelDim * 4),
    props.modelDim,
  );
  if (!vector) return { ok: false, response: unavailable() };
  const cacheStatus: EncodeCacheStatus =
    cachedRes.headers.get('cf-cache-status')?.toUpperCase() === 'HIT' ? 'HIT' : 'MISS';
  return { ok: true, vector, cacheStatus };
}

function configKeyFor(env: EncoderEnv): string {
  return JSON.stringify({
    AUDIENCE_SCOPE: env.AUDIENCE_SCOPE,
    MODEL_KEY: env.MODEL_KEY,
    MODEL_SPACE: env.MODEL_SPACE,
    MODEL_DIM: env.MODEL_DIM,
    MODEL_SHA256: env.MODEL_SHA256,
  });
}

export function createEncoder(env: EncoderEnv, deps: Dependencies, sharedLru?: VectorLru) {
  const dimension = Number(env.MODEL_DIM);
  const lru = sharedLru ?? createVectorLru();
  let prefix = '';
  let handle: EncoderHandle | undefined;
  let loading: Promise<EncoderHandle> | undefined;

  async function load() {
    let bytes: ArrayBuffer | undefined = await fetchModelBytes(env);
    if ((await deps.sha256(bytes)) !== env.MODEL_SHA256)
      throw new Error('Model verification failed');
    const headerPrefix = embeddedPrefix(bytes);
    const fromBytes = await deps.loadWasm();
    const encoder = fromBytes(new Uint8Array(bytes));
    bytes = undefined;
    try {
      const meta = encoder.metaJson ? JSON.parse(encoder.metaJson()) : undefined;
      const nextPrefix = meta?.tokenizer?.queryPrefix ?? meta?.queryPrefix ?? headerPrefix;
      if (typeof nextPrefix !== 'string') throw new Error('Invalid tokenizer prefix');
      if (handle) {
        encoder.free?.();
        return handle;
      }
      prefix = nextPrefix;
      return (handle = encoder);
    } catch (error) {
      encoder.free?.();
      throw error;
    }
  }

  async function ensureEncoder(
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<EncoderHandle> {
    if (handle) return handle;
    let pending = loading;
    let isCreator = false;
    if (!pending) {
      isCreator = true;
      pending = load().finally(() => {
        if (loading === pending) loading = undefined;
      });
      loading = pending;
      // Keep the initiating request's IoContext alive even if the caller aborts mid-load.
      waitUntil?.(pending.catch(() => {}));
    }
    try {
      return await pending;
    } catch (error) {
      if (handle) return handle;
      if (loading === pending) loading = undefined;
      if (!isCreator) {
        // Retry once inside the waiter's own IoContext if the creator's promise died.
        const current = loading;
        if (current) return await current;
        const retry = load().finally(() => {
          if (loading === retry) loading = undefined;
        });
        loading = retry;
        waitUntil?.(retry.catch(() => {}));
        return await retry;
      }
      throw error;
    }
  }

  async function encodeVector(
    query: string,
    queryPrefix: string | undefined,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<Float32Array> {
    const encoder = await ensureEncoder(waitUntil);
    if (queryPrefix && queryPrefix !== prefix) throw new InvalidPrefixError('Invalid queryPrefix');
    const raw = new Float32Array(dimension);
    if (
      encoder.encodeText(query, raw) !== dimension ||
      !raw.every(Number.isFinite) ||
      !raw.some(Boolean)
    )
      throw new Error('Invalid encoder output');
    const norm = Math.hypot(...raw);
    const normalized = new Float32Array(dimension);
    for (let i = 0; i < dimension; i++) normalized[i] = raw[i] / norm;
    if (!normalized.every(Number.isFinite) || !normalized.some(Boolean))
      throw new Error('Invalid encoder output');
    return normalized;
  }

  async function encode(request: Request, ctx?: EncoderContext) {
    if (env.AUDIENCE_SCOPE !== 'public' || isNonPublicRequestScope(request)) return refused();
    if (!hasValidConfig(env, dimension) || (!env.ASSETS && !env.ROW_SEARCH_BUCKET))
      return unavailable();
    const modelSha256 = env.MODEL_SHA256;
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET')
      return reply(200, {
        ok: true,
        loaded: !!handle,
        space: env.MODEL_SPACE,
        dim: dimension,
        modelKey: env.MODEL_KEY,
        audienceScope: env.AUDIENCE_SCOPE,
      });
    if (path !== '/encode' || request.method !== 'POST') return invalid();
    const started = performance.now();
    const parsed = await parseEncodeRequest(request, dimension, env.MODEL_SPACE);
    if (!parsed.ok) return parsed.response;
    const normalizedPrefix = parsed.queryPrefix ?? '';
    if (handle && normalizedPrefix && normalizedPrefix !== prefix) return invalid();
    const cacheKey = canonicalKeyText(
      modelSha256,
      env.MODEL_SPACE,
      dimension,
      normalizedPrefix,
      parsed.query,
    );
    const lruHit = lru.get(cacheKey);
    if (lruHit)
      return formatEncodeResponse(request, lruHit, dimension, env.MODEL_SPACE, started, 'LRU');
    try {
      let vector: Float32Array;
      let cacheStatus: EncodeCacheStatus = 'MISS';
      const cachedExport = ctx?.exports?.CachedEncode;
      if (typeof cachedExport === 'function') {
        const res = await fetchViaCachedExport(cachedExport, deps, cacheKey, {
          query: parsed.query,
          queryPrefix: normalizedPrefix,
          modelSpace: env.MODEL_SPACE,
          modelDim: dimension,
          modelSha256,
        });
        if (!res.ok) return res.response;
        ({ vector, cacheStatus } = res);
      } else {
        vector = await encodeVector(parsed.query, normalizedPrefix || undefined, bindWaitUntil(ctx));
      }
      lru.set(cacheKey, vector);
      return formatEncodeResponse(request, vector, dimension, env.MODEL_SPACE, started, cacheStatus);
    } catch (error) {
      if (error instanceof InvalidPrefixError) return invalid();
      return unavailable();
    }
  }

  return Object.assign(encode, {
    encodeVector,
    isLoaded() {
      return Boolean(handle);
    },
    checkPrefix(queryPrefix: string | undefined) {
      return !(handle && queryPrefix && queryPrefix !== prefix);
    },
    dispose() {
      handle?.free?.();
      handle = undefined;
    },
  });
}

type PoolState = {
  models: Map<string, Entry>;
  lru: VectorLru;
};
type Entry = { encode: ReturnType<typeof createEncoder>; active: number };

/**
 * Shared isolate runtime for both `default` gateway and `CachedEncode` Workers Cache entrypoint.
 * Reuses verified models and the 512-entry LRU per binding pair without loading duplicate WASM heaps.
 */
export function createEncoderRuntime(deps: Dependencies) {
  const pools = new WeakMap<object, WeakMap<object, PoolState>>();

  function getPool(env: EncoderEnv): PoolState {
    const assetKey = env.ASSETS ?? NO_ASSETS;
    const bucketKey = env.ROW_SEARCH_BUCKET ?? NO_BUCKET;
    let byBucket = pools.get(assetKey);
    if (!byBucket) {
      byBucket = new WeakMap();
      pools.set(assetKey, byBucket);
    }
    let state = byBucket.get(bucketKey);
    if (!state) {
      state = { models: new Map(), lru: createVectorLru() };
      byBucket.set(bucketKey, state);
    }
    return state;
  }

  function snapshotEnv(env: EncoderEnv): EncoderEnv {
    return {
      AUDIENCE_SCOPE: env.AUDIENCE_SCOPE,
      MODEL_KEY: env.MODEL_KEY,
      MODEL_SPACE: env.MODEL_SPACE,
      MODEL_DIM: env.MODEL_DIM,
      MODEL_SHA256: env.MODEL_SHA256,
      ASSETS: env.ASSETS,
      ROW_SEARCH_BUCKET: env.ROW_SEARCH_BUCKET,
    };
  }

  function acquireEntry(state: PoolState, config: EncoderEnv): Entry | undefined {
    const key = configKeyFor(config);
    let entry = state.models.get(key);
    if (entry) {
      state.models.delete(key);
    } else {
      if (state.models.size >= maxModelsPerBucket) {
        const oldest = Array.from(state.models).find(([, candidate]) => candidate.active === 0);
        if (!oldest) return undefined;
        state.models.delete(oldest[0]);
        state.lru.clear();
        oldest[1].encode.dispose();
      }
      entry = {
        encode: createEncoder(config, deps, state.lru),
        active: 0,
      };
    }
    state.models.set(key, entry);
    entry.active++;
    return entry;
  }

  async function fetch(request: Request, env: EncoderEnv, ctx?: EncoderContext): Promise<Response> {
    if (env.AUDIENCE_SCOPE !== 'public' || isNonPublicRequestScope(request)) return refused();
    if (!env.ASSETS && !env.ROW_SEARCH_BUCKET) return unavailable();
    const dimension = Number(env.MODEL_DIM);
    if (!hasValidConfig(env, dimension)) return unavailable();
    const modelSha256 = env.MODEL_SHA256;
    const config = snapshotEnv(env);
    const state = getPool(env);
    const path = new URL(request.url).pathname;
    const configKey = configKeyFor(config);
    const existing = state.models.get(configKey);

    // Handle /health and invalid paths/methods before acquiring or evicting any model slot.
    if (path === '/health' && request.method === 'GET')
      return reply(200, {
        ok: true,
        loaded: existing?.encode.isLoaded() ?? false,
        space: config.MODEL_SPACE,
        dim: dimension,
        modelKey: config.MODEL_KEY,
        audienceScope: config.AUDIENCE_SCOPE,
      });
    if (path !== '/encode' || request.method !== 'POST') return invalid();

    // When Workers Cache entrypoint is present, validate + check LRU before acquiring a model slot
    // so pure cache HITs on cold isolates never load or evict WASM models.
    const cachedExport = ctx?.exports?.CachedEncode;
    if (typeof cachedExport === 'function') {
      const started = performance.now();
      const parsed = await parseEncodeRequest(request, dimension, config.MODEL_SPACE);
      if (!parsed.ok) return parsed.response;
      const normalizedPrefix = parsed.queryPrefix ?? '';
      if (existing && !existing.encode.checkPrefix(normalizedPrefix || undefined)) return invalid();
      const cacheKey = canonicalKeyText(
        modelSha256,
        config.MODEL_SPACE,
        dimension,
        normalizedPrefix,
        parsed.query,
      );
      const lruHit = state.lru.get(cacheKey);
      if (lruHit)
        return formatEncodeResponse(request, lruHit, dimension, config.MODEL_SPACE, started, 'LRU');
      try {
        const res = await fetchViaCachedExport(cachedExport, deps, cacheKey, {
          query: parsed.query,
          queryPrefix: normalizedPrefix,
          modelSpace: config.MODEL_SPACE,
          modelDim: dimension,
          modelSha256,
        });
        if (!res.ok) return res.response;
        state.lru.set(cacheKey, res.vector);
        return formatEncodeResponse(
          request,
          res.vector,
          dimension,
          config.MODEL_SPACE,
          started,
          res.cacheStatus,
        );
      } catch {
        return unavailable();
      }
    }

    const entry = acquireEntry(state, config);
    if (!entry) return unavailable();
    try {
      return await entry.encode(request, ctx);
    } finally {
      entry.active--;
    }
  }

  async function cachedEncodeFetch(
    request: Request,
    env: EncoderEnv,
    ctx?: EncoderContext,
  ): Promise<Response> {
    if (env.AUDIENCE_SCOPE !== 'public' || isNonPublicRequestScope(request)) return refused();
    if (request.method !== 'GET') return invalid();
    const url = new URL(request.url);
    if (url.search) return invalid();
    const match = cachedPathRe.exec(url.pathname);
    if (!match) return invalid();
    if (!env.ASSETS && !env.ROW_SEARCH_BUCKET) return unavailable();
    const dimension = Number(env.MODEL_DIM);
    if (!hasValidConfig(env, dimension)) return unavailable();
    const props = ctx?.props;
    if (
      !props ||
      typeof props.query !== 'string' ||
      !props.query.trim() ||
      props.modelSha256 !== env.MODEL_SHA256 ||
      props.modelSpace !== env.MODEL_SPACE ||
      props.modelDim !== dimension ||
      (props.queryPrefix !== undefined && typeof props.queryPrefix !== 'string')
    )
      return invalid();
    const normalizedPrefix = props.queryPrefix ?? '';
    const queryBytes = encodeUtf8Buffer(props.query);
    const prefixBytes = encodeUtf8Buffer(normalizedPrefix);
    if (queryBytes.byteLength + prefixBytes.byteLength > SEARCH_QUERY_BYTES_CAP) return invalid();
    const cacheKey = canonicalKeyText(
      env.MODEL_SHA256,
      env.MODEL_SPACE,
      dimension,
      normalizedPrefix,
      props.query,
    );
    const expectedHash = await deps.sha256(encodeUtf8Buffer(cacheKey));
    if (match[1] !== expectedHash) return invalid();

    const config = snapshotEnv(env);
    const state = getPool(env);
    const entry = acquireEntry(state, config);
    if (!entry) return unavailable();
    try {
      const vector = await entry.encode.encodeVector(
        props.query,
        normalizedPrefix || undefined,
        bindWaitUntil(ctx),
      );
      state.lru.set(cacheKey, vector);
      return new Response(float32ToBytesLE(vector), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'public, max-age=86400, immutable',
          'x-vector-dim': String(dimension),
          'x-vector-space': env.MODEL_SPACE,
          'x-model-sha256': env.MODEL_SHA256,
        },
      });
    } catch (error) {
      if (error instanceof InvalidPrefixError) return invalid();
      return unavailable();
    } finally {
      entry.active--;
    }
  }

  return { fetch, cachedEncodeFetch };
}

/** Reuse verified models across request wrappers. Never free a handle while a caller is using it. */
export function createEncoderWorker(deps: Dependencies) {
  const runtime = createEncoderRuntime(deps);
  return {
    fetch(request: Request, env: EncoderEnv, ctx?: EncoderContext) {
      return runtime.fetch(request, env, ctx);
    },
  };
}
