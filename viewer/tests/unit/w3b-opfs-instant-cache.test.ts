/** Tests for browser 4-tier OPFS instant cache (memory LRU -> OPFS -> Cache API -> network). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  ArtifactIntegrityError,
  ArtifactSizeLimitError,
  assertSafeCacheKey,
  createOpfsInstantCache,
  fsekCacheKey,
  routingCacheKey,
  suggestCacheKey,
  wasmCacheKey,
  type CacheLike,
  type CacheStorageLike,
  type OpfsDirectoryLike,
} from '../../src/lib/browser/opfs-instant-cache';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

function makeMemoryOpfs(nowFn?: () => number): {
  root: OpfsDirectoryLike;
  files: Map<string, { bytes: Uint8Array; lastModified: number }>;
  tick: () => void;
} {
  const files = new Map<string, { bytes: Uint8Array; lastModified: number }>();
  let clock = 1000;
  const currentTime = () => (nowFn ? nowFn() : clock++);
  const dir: OpfsDirectoryLike = {
    async getDirectoryHandle() {
      return dir;
    },
    async getFileHandle(name, opts) {
      const existing = files.get(name);
      if (!existing && !opts?.create) {
        throw new Error(`NotFoundError: ${name}`);
      }
      return {
        async getFile() {
          const entry = files.get(name);
          if (!entry) throw new Error(`NotFoundError: ${name}`);
          return {
            size: entry.bytes.byteLength,
            lastModified: entry.lastModified,
            async arrayBuffer() {
              return entry.bytes.slice().buffer;
            },
          };
        },
        async createWritable() {
          const chunks: Uint8Array[] = [];
          return {
            async write(chunk: Uint8Array) {
              chunks.push(new Uint8Array(chunk));
            },
            async close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const out = new Uint8Array(total);
              let at = 0;
              for (const c of chunks) {
                out.set(c, at);
                at += c.byteLength;
              }
              files.set(name, { bytes: out, lastModified: currentTime() });
            },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name) {
      files.delete(name);
    },
    async *entries() {
      for (const name of files.keys()) {
        yield [name, { kind: 'file' }] as [string, { kind: 'file' }];
      }
    },
  };
  return {
    root: dir,
    files,
    tick: () => {
      clock += 10;
    },
  };
}

function makeMemoryCacheStorage(): {
  storage: CacheStorageLike;
  entries: Map<string, Response>;
} {
  const entries = new Map<string, Response>();
  const cache: CacheLike = {
    async match(url) {
      const hit = entries.get(url);
      return hit ? hit.clone() : undefined;
    },
    async put(url, response) {
      entries.set(url, response.clone());
    },
    async delete(url) {
      return entries.delete(url);
    },
    async keys() {
      return [...entries.keys()].map((url) => ({ url }));
    },
  };
  return {
    storage: {
      async open() {
        return cache;
      },
    },
    entries,
  };
}

test('key validation and version/digest key builders reject traversal and unsafe chars', () => {
  assert.match(routingCacheKey('abcdef0123456789ffff'), /^routing_v1_abcdef0123456789$/);
  assert.match(
    suggestCacheKey('spicygov', 'deadbeef12345678', 'medicare'),
    /^suggest_v1_spicygov_deadbeef12345678_[0-9a-f]{16}$/,
  );
  assert.match(fsekCacheKey('spicygov', 'deadbeef12345678'), /^fsek_v1_spicygov_deadbeef12345678$/);
  assert.match(
    wasmCacheKey('vpack_bg.wasm', 'sha256:0123456789abcdef1111'),
    /^wasm_v1_vpack_bg\.wasm_0123456789abcdef$/,
  );
  assert.throws(() => assertSafeCacheKey('../escape'), TypeError);
  assert.throws(() => assertSafeCacheKey('bad/slash'), TypeError);
  assert.throws(() => assertSafeCacheKey('bad..dots'), TypeError);
  assert.throws(() => assertSafeCacheKey(''), TypeError);
});

test('4-tier fallback hits memory -> OPFS -> Cache API -> network and enforces SHA-256 before write', async () => {
  const opfs = makeMemoryOpfs();
  const cacheApi = makeMemoryCacheStorage();
  const body = JSON.stringify({ suggestions: [{ term: 'medicare', df: 42 }] });
  const digest = sha256(body);
  let fetches = 0;

  const cache = createOpfsInstantCache({
    opfsRoot: opfs.root,
    cacheStorage: cacheApi.storage,
    fetchImpl: async () => {
      fetches += 1;
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    },
  });

  const key = suggestCacheKey('cms', 'r1', 'med');
  // Cold -> network
  const first = await cache.loadJson<{ suggestions: Array<{ term: string; df: number }> }>({
    key,
    url: 'https://example.org/suggest',
    expectedSha256: digest,
  });
  assert.equal(first.source, 'network');
  assert.equal(first.cached, false);
  assert.equal(fetches, 1);

  // Warm -> memory LRU
  const second = await cache.loadJson({
    key,
    url: 'https://example.org/suggest',
    expectedSha256: digest,
  });
  assert.equal(second.source, 'memory');
  assert.equal(second.cached, true);
  assert.equal(fetches, 1);

  // Clear memory -> OPFS hit
  cache.clearMemory();
  const third = await cache.loadJson({
    key,
    url: 'https://example.org/suggest',
    expectedSha256: digest,
  });
  assert.equal(third.source, 'opfs');
  assert.equal(third.cached, true);
  assert.equal(fetches, 1);

  // Fallback to Cache API when OPFS unavailable
  const apiFallbackCache = createOpfsInstantCache({
    opfsRoot: null,
    cacheStorage: cacheApi.storage,
    fetchImpl: async () => {
      fetches += 1;
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    },
  });
  const apiKey = routingCacheKey('1111222233334444');
  const netApi = await apiFallbackCache.loadJson({
    key: apiKey,
    url: 'https://example.org/routing',
    expectedSha256: digest,
  });
  assert.equal(netApi.source, 'network');
  apiFallbackCache.clearMemory();
  const hitApi = await apiFallbackCache.loadJson({
    key: apiKey,
    url: 'https://example.org/routing',
    expectedSha256: digest,
  });
  assert.equal(hitApi.source, 'cache-api');
  assert.equal(fetches, 2);
});

test('planted negative control: SHA-256 mismatch throws ArtifactIntegrityError and NEVER caches', async () => {
  const opfs = makeMemoryOpfs();
  const cacheApi = makeMemoryCacheStorage();
  const cache = createOpfsInstantCache({
    opfsRoot: opfs.root,
    cacheStorage: cacheApi.storage,
    fetchImpl: async () => new Response('{"tampered":true}'),
  });
  const key = routingCacheKey('deadbeef');
  await assert.rejects(
    () =>
      cache.loadJson({
        key,
        url: 'https://example.org/tampered',
        expectedSha256: '0'.repeat(64),
      }),
    ArtifactIntegrityError,
  );
  assert.equal(cache.memoryStats().entries, 0);
  assert.equal(opfs.files.size, 0);
  assert.equal(cacheApi.entries.size, 0);
});

test('planted negative control: Content-Length and streaming size caps throw ArtifactSizeLimitError', async () => {
  const opfs = makeMemoryOpfs();
  const cache = createOpfsInstantCache({
    opfsRoot: opfs.root,
    cacheStorage: null,
    maxJsonBytes: 16,
    fetchImpl: async (url) => {
      if (String(url).includes('header')) {
        return new Response('tiny', { headers: { 'content-length': '99' } });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10));
          controller.enqueue(new Uint8Array(10));
          controller.close();
        },
      });
      return new Response(stream);
    },
  });
  await assert.rejects(
    () => cache.loadArtifact({ key: 'header_cap', url: 'https://example.org/header' }),
    ArtifactSizeLimitError,
  );
  await assert.rejects(
    () => cache.loadArtifact({ key: 'stream_cap', url: 'https://example.org/stream' }),
    ArtifactSizeLimitError,
  );
  assert.equal(cache.memoryStats().entries, 0);
  assert.equal(opfs.files.size, 0);
});

test('LRU eviction respects entry limit and OPFS 32 MiB/budget pruning + evictPrefix keeps rotated key', async () => {
  const opfs = makeMemoryOpfs();
  const cacheApi = makeMemoryCacheStorage();
  const cache = createOpfsInstantCache({
    opfsRoot: opfs.root,
    cacheStorage: cacheApi.storage,
    maxMemoryEntries: 2,
    maxTotalOpfsBytes: 40,
    fetchImpl: async () => new Response('12345678901234567890'), // 20 bytes
  });
  await cache.loadArtifact({ key: 'suggest_v1_a', url: 'https://example.org/a' });
  opfs.tick();
  await cache.loadArtifact({ key: 'suggest_v1_b', url: 'https://example.org/b' });
  opfs.tick();
  assert.equal(cache.memoryStats().entries, 2);
  await cache.loadArtifact({ key: 'suggest_v1_c', url: 'https://example.org/c' });
  assert.equal(cache.memoryStats().entries, 2);
  // OPFS budget of 40 bytes should have evicted suggest_v1_a
  assert.equal(opfs.files.has('suggest_v1_a.bin'), false);
  assert.equal(opfs.files.has('suggest_v1_c.bin'), true);

  const evicted = await cache.evictPrefix('suggest_v1_', 'suggest_v1_c');
  assert.ok(evicted >= 1);
  assert.equal(opfs.files.has('suggest_v1_b.bin'), false);
  assert.equal(opfs.files.has('suggest_v1_c.bin'), true);
});

test('planted negative controls: forbidden keys, dataset key isolation, TTL expiry, corrupt HTTP 200 & degraded non-caching, pre-aborted signal', async () => {
  assert.throws(() => assertSafeCacheKey('constructor'), TypeError);
  assert.throws(() => assertSafeCacheKey('prototype'), TypeError);
  assert.throws(() => assertSafeCacheKey('__proto__'), TypeError);

  // Cross-dataset key collision prevention
  const kBills = suggestCacheKey('spicygov', 'current', 'medicare', 'congress-bills');
  const kRules = suggestCacheKey('spicygov', 'current', 'medicare', 'federal-register');
  assert.notEqual(kBills, kRules);

  // Degraded / unavailable JSON must NEVER be persisted to any tier
  let clockMs = 10_000;
  const opfs = makeMemoryOpfs(() => clockMs);
  const cacheApi = makeMemoryCacheStorage();
  let fetchCount = 0;
  const cache = createOpfsInstantCache({
    opfsRoot: opfs.root,
    cacheStorage: cacheApi.storage,
    now: () => clockMs,
    fetchImpl: async (url) => {
      fetchCount += 1;
      const u = String(url);
      if (u.includes('corrupt')) {
        return new Response('<html>not json</html>', { status: 200 });
      }
      if (u.includes('degraded')) {
        return new Response(
          JSON.stringify({ suggestions: [], degraded: true, suggestSource: 'unavailable' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ suggestions: [{ term: 'medicare', df: fetchCount }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  // 1. Corrupt HTTP 200 throws and writes ZERO bytes to Memory/OPFS/Cache API
  await assert.rejects(() =>
    cache.loadJson({ key: 'corrupt_key', url: 'https://example.org/corrupt' }),
  );
  assert.equal(cache.memoryStats().entries, 0);
  assert.equal(opfs.files.size, 0);
  assert.equal(cacheApi.entries.size, 0);

  // 2. Degraded suggest response returns value without caching in any tier
  const deg = await cache.loadJson<{ degraded?: boolean; suggestSource?: string }>({
    key: 'degraded_key',
    url: 'https://example.org/degraded',
    shouldCache: (v) => v.degraded !== true && v.suggestSource !== 'unavailable',
  });
  assert.equal(deg.cached, false);
  assert.equal(deg.value.degraded, true);
  assert.equal(cache.memoryStats().entries, 0);
  assert.equal(opfs.files.size, 0);
  assert.equal(cacheApi.entries.size, 0);

  // 3. TTL maxAgeMs expires stale memory & OPFS entries
  const first = await cache.loadJson<{ suggestions: Array<{ df: number }> }>({
    key: 'ttl_key',
    url: 'https://example.org/ok',
    maxAgeMs: 5_000,
  });
  assert.equal(first.source, 'network');
  const warm = await cache.loadJson<{ suggestions: Array<{ df: number }> }>({
    key: 'ttl_key',
    url: 'https://example.org/ok',
    maxAgeMs: 5_000,
  });
  assert.equal(warm.source, 'memory');

  // Pre-aborted signal must reject even on warm memory hit
  const aborted = new AbortController();
  aborted.abort(new Error('cancelled'));
  await assert.rejects(() =>
    cache.loadJson({ key: 'ttl_key', url: 'https://example.org/ok', signal: aborted.signal }),
  );

  // Advance clock past TTL -> refetches from network even if memory cleared (OPFS also expired)
  clockMs += 6_000;
  const refreshed = await cache.loadJson<{ suggestions: Array<{ df: number }> }>({
    key: 'ttl_key',
    url: 'https://example.org/ok',
    maxAgeMs: 5_000,
  });
  assert.equal(refreshed.source, 'network');
  assert.ok(refreshed.value.suggestions[0]!.df > first.value.suggestions[0]!.df);

  // Clear memory while still fresh -> OPFS hit
  cache.clearMemory();
  const opfsWarm = await cache.loadJson<{ suggestions: Array<{ df: number }> }>({
    key: 'ttl_key',
    url: 'https://example.org/ok',
    maxAgeMs: 5_000,
  });
  assert.equal(opfsWarm.source, 'opfs');
});
