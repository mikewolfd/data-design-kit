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

export type EncoderEnv = {
  AUDIENCE_SCOPE: string;
  MODEL_KEY: string;
  MODEL_SPACE: string;
  MODEL_DIM: string;
  MODEL_SHA256?: string;
  ROW_SEARCH_BUCKET: {
    get(key: string): Promise<{
      size: number;
      body?: { cancel?(): Promise<void> } | null;
      arrayBuffer(): Promise<ArrayBuffer>;
    } | null>;
  };
};

type Dependencies = {
  loadWasm(): Promise<(bytes: Uint8Array) => EncoderHandle>;
  sha256(bytes: ArrayBuffer): Promise<string>;
};

const reply = (status: number, body: object) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const refused = () => reply(403, { code: 'disclosure_refused' });
const invalid = () => reply(400, { code: 'invalid_search_request' });
const maxModelBytes = 48 * 1024 * 1024;
const requestKeys = new Set([
  'query',
  'expectedSpace',
  'expectedDim',
  'queryPrefix',
  'audienceScope',
  'audience_scope',
]);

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

export function createEncoder(env: EncoderEnv, deps: Dependencies) {
  const dimension = Number(env.MODEL_DIM);
  let prefix = '';
  let handle: EncoderHandle | undefined;
  let loading: Promise<EncoderHandle> | undefined;

  async function load() {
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
    let bytes: ArrayBuffer | undefined = await object.arrayBuffer();
    if (bytes.byteLength !== object.size || (await deps.sha256(bytes)) !== env.MODEL_SHA256)
      throw new Error('Model verification failed');
    const headerPrefix = embeddedPrefix(bytes);
    const fromBytes = await deps.loadWasm();
    const encoder = fromBytes(new Uint8Array(bytes));
    bytes = undefined;
    try {
      const meta = encoder.metaJson ? JSON.parse(encoder.metaJson()) : undefined;
      prefix = meta?.tokenizer?.queryPrefix ?? meta?.queryPrefix ?? headerPrefix;
      if (typeof prefix !== 'string') throw new Error('Invalid tokenizer prefix');
      return (handle = encoder);
    } catch (error) {
      encoder.free?.();
      throw error;
    }
  }

  async function encode(request: Request) {
    if (env.AUDIENCE_SCOPE !== 'public' || isNonPublicRequestScope(request)) return refused();
    if (
      !env.MODEL_KEY ||
      !env.MODEL_SPACE ||
      !Number.isSafeInteger(dimension) ||
      dimension < 1 ||
      dimension > 4096 ||
      typeof env.MODEL_SHA256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(env.MODEL_SHA256)
    )
      return unavailable();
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
    let query: string, queryPrefix: string | undefined;
    try {
      const raw = await readBoundedText(request, SEARCH_QUERY_BYTES_CAP);
      if (raw === undefined) return reply(413, { code: 'request_too_large' });
      const body = JSON.parse(raw);
      if (isNonPublicAudience(body)) return refused();
      if (
        typeof body?.query !== 'string' ||
        !body.query.trim() ||
        (body.expectedDim !== undefined && body.expectedDim !== dimension) ||
        (body.expectedSpace !== undefined && body.expectedSpace !== env.MODEL_SPACE) ||
        (body.queryPrefix !== undefined && typeof body.queryPrefix !== 'string') ||
        Object.keys(body).some((key) => !requestKeys.has(key))
      )
        return invalid();
      ({ query, queryPrefix } = body);
    } catch {
      return invalid();
    }
    try {
      const encoder =
        handle ??
        (await (loading ??= load().finally(() => {
          loading = undefined;
        })));
      if (queryPrefix && queryPrefix !== prefix) return invalid();
      const vector = new Float32Array(dimension);
      if (
        encoder.encodeText(query, vector) !== dimension ||
        !vector.every(Number.isFinite) ||
        !vector.some(Boolean)
      )
        throw new Error('Invalid encoder output');
      const norm = Math.hypot(...vector);
      return reply(200, {
        vector: Array.from(vector, (value) => value / norm),
        dim: dimension,
        space: env.MODEL_SPACE,
        elapsedMs: performance.now() - started,
      });
    } catch {
      return unavailable();
    }
  }

  return Object.assign(encode, {
    dispose() {
      handle?.free?.();
      handle = undefined;
    },
  });
}

const unavailable = () => reply(503, { code: 'encoder_unavailable' });
const maxModelsPerBucket = 1;
type Entry = { encode: ReturnType<typeof createEncoder>; active: number };

/** Reuse verified models across request wrappers. Never free a handle while a caller is using it. */
export function createEncoderWorker(deps: Dependencies) {
  const buckets = new WeakMap<EncoderEnv['ROW_SEARCH_BUCKET'], Map<string, Entry>>();
  return {
    async fetch(request: Request, env: EncoderEnv) {
      const {
        ROW_SEARCH_BUCKET: bucket,
        AUDIENCE_SCOPE,
        MODEL_KEY,
        MODEL_SPACE,
        MODEL_DIM,
        MODEL_SHA256,
      } = env;
      if (AUDIENCE_SCOPE !== 'public' || isNonPublicRequestScope(request)) return refused();
      if (!bucket) return unavailable();
      // Snapshot the configuration so mutating a wrapper cannot change an in-flight model load.
      const config = { AUDIENCE_SCOPE, MODEL_KEY, MODEL_SPACE, MODEL_DIM, MODEL_SHA256 };
      const key = JSON.stringify(config);
      let models = buckets.get(bucket);
      if (!models) {
        models = new Map();
        buckets.set(bucket, models);
      }
      let entry = models.get(key);
      if (entry) {
        models.delete(key);
      } else {
        if (models.size >= maxModelsPerBucket) {
          const oldest = Array.from(models).find(([, candidate]) => candidate.active === 0);
          if (!oldest) return unavailable();
          models.delete(oldest[0]);
          oldest[1].encode.dispose();
        }
        entry = {
          encode: createEncoder({ ...config, ROW_SEARCH_BUCKET: bucket }, deps),
          active: 0,
        };
      }
      models.set(key, entry);
      entry.active++;
      try {
        return await entry.encode(request);
      } finally {
        entry.active--;
      }
    },
  };
}
