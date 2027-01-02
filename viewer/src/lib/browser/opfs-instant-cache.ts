/** Zero-dependency 4-tier browser instant cache (Memory LRU -> OPFS -> Cache API -> network). */

export const MAX_JSON_CACHE_BYTES = 2 * 1024 * 1024;
export const MAX_WASM_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_OPFS_BYTES = 32 * 1024 * 1024;
export const MAX_MEMORY_BYTES = 8 * 1024 * 1024;
export const MAX_MEMORY_ENTRIES = 64;
export const DEFAULT_OPFS_DIR = 'ddk_instant_cache_v1';
export const DEFAULT_CACHE_API_NAME = 'ddk-instant-cache-v1';

const SAFE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,120}$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SHA256_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const CACHE_API_ORIGIN = 'https://ddk-instant-cache.local';
const CACHED_AT_HEADER = 'x-ddk-cached-at';
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export type CacheArtifactKind = 'json' | 'wasm' | 'binary';
export type CacheHitSource = 'memory' | 'opfs' | 'cache-api' | 'network';

export class ArtifactIntegrityError extends Error {
  readonly code = 'ARTIFACT_INTEGRITY_ERROR';
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
  readonly url: string | null;

  constructor(
    message: string,
    opts: {
      expectedSha256?: string | null;
      actualSha256?: string | null;
      url?: string | null;
    } = {},
  ) {
    super(message);
    this.name = 'ArtifactIntegrityError';
    this.expectedSha256 = opts.expectedSha256 ?? null;
    this.actualSha256 = opts.actualSha256 ?? null;
    this.url = opts.url ?? null;
  }
}

export class ArtifactSizeLimitError extends Error {
  readonly code = 'ARTIFACT_SIZE_LIMIT';
  readonly maxBytes: number | null;
  readonly observedBytes: number | null;
  readonly url: string | null;

  constructor(
    message: string,
    opts: { maxBytes?: number | null; observedBytes?: number | null; url?: string | null } = {},
  ) {
    super(message);
    this.name = 'ArtifactSizeLimitError';
    this.maxBytes = opts.maxBytes ?? null;
    this.observedBytes = opts.observedBytes ?? null;
    this.url = opts.url ?? null;
  }
}

export type OpfsFileLike = {
  size: number;
  lastModified?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
};

export type OpfsWritableLike = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
};

export type OpfsSyncAccessHandleLike = {
  truncate(newSize: number): void;
  write(buffer: Uint8Array, options?: { at?: number }): number;
  flush(): void;
  close(): void;
};

export type OpfsFileHandleLike = {
  getFile(): Promise<OpfsFileLike>;
  createWritable?(): Promise<OpfsWritableLike>;
  createSyncAccessHandle?(): Promise<OpfsSyncAccessHandleLike>;
};

export type OpfsDirectoryLike = {
  getDirectoryHandle?(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry?(name: string): Promise<void>;
  entries?(): AsyncIterable<[string, { kind: 'file' | 'directory' }]>;
  keys?(): AsyncIterable<string>;
};

export type CacheLike = {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete(request: string): Promise<boolean>;
  keys?(): Promise<readonly { url: string }[]>;
};

export type CacheStorageLike = {
  open(cacheName: string): Promise<CacheLike>;
};

export type CryptoLike = {
  subtle?: {
    digest(algorithm: string, data: BufferSource): Promise<ArrayBuffer>;
  };
};

export type OpfsInstantCacheDeps = {
  fetchImpl?: typeof fetch;
  cryptoImpl?: CryptoLike | null;
  opfsRoot?: OpfsDirectoryLike | null;
  cacheStorage?: CacheStorageLike | null;
  now?: () => number;
  opfsDirName?: string;
  cacheApiName?: string;
  maxMemoryBytes?: number;
  maxMemoryEntries?: number;
  maxJsonBytes?: number;
  maxWasmBytes?: number;
  maxTotalOpfsBytes?: number;
};

export type LoadArtifactParams = {
  key: string;
  url: string;
  kind?: CacheArtifactKind;
  expectedSha256?: string | null;
  maxBytes?: number;
  maxAgeMs?: number;
  signal?: AbortSignal;
};

export type LoadJsonParams<T> = Omit<LoadArtifactParams, 'kind'> & {
  shouldCache?: (value: T) => boolean;
};

export type LoadArtifactResult = {
  bytes: Uint8Array;
  sha256: string | null;
  cached: boolean;
  source: CacheHitSource;
  byteLength: number;
};

export type LoadJsonResult<T> = {
  value: T;
  sha256: string | null;
  cached: boolean;
  source: CacheHitSource;
  byteLength: number;
};

export function assertSafeCacheKey(key: string): string {
  if (
    typeof key !== 'string' ||
    !SAFE_KEY_RE.test(key) ||
    key.includes('..') ||
    FORBIDDEN_KEYS.has(key.toLowerCase())
  ) {
    throw new TypeError(`Unsafe cache key '${String(key)}'`);
  }
  return key;
}

export function normalizeSha256Hex(expected?: string | null): string | null {
  if (expected === undefined || expected === null || expected === '') return null;
  if (typeof expected !== 'string') {
    throw new ArtifactIntegrityError('Expected SHA-256 digest must be a string');
  }
  const match = SHA256_RE.exec(expected.trim());
  if (!match) {
    throw new ArtifactIntegrityError(`Malformed SHA-256 digest '${expected}'`);
  }
  return match[1]!.toLowerCase();
}

function slugPart(raw: string, maxLen: number): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '');
  return (cleaned || 'item').slice(0, maxLen);
}

function shortHash16(text: string): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function routingCacheKey(sha256OrVersion: string): string {
  const shortSha16 = slugPart(sha256OrVersion, 16);
  return assertSafeCacheKey(`routing_v1_${shortSha16}`);
}

export function suggestCacheKey(
  catalogSlug: string,
  releaseSha: string,
  prefix: string,
  dataset?: string,
): string {
  const catalogPart = slugPart(catalogSlug, 36);
  const shaPart = slugPart(releaseSha, 16);
  const normalizedPrefix = prefix.trim().toLowerCase();
  const normalizedDataset = typeof dataset === 'string' ? dataset.trim().toLowerCase() : '';
  const hashInput = normalizedDataset
    ? `${normalizedDataset}\0${normalizedPrefix}`
    : normalizedPrefix;
  const prefixHash16 = shortHash16(hashInput);
  return assertSafeCacheKey(`suggest_v1_${catalogPart}_${shaPart}_${prefixHash16}`);
}

export function fsekCacheKey(catalogSlug: string, releaseSha: string): string {
  return assertSafeCacheKey(`fsek_v1_${slugPart(catalogSlug, 48)}_${slugPart(releaseSha, 16)}`);
}

export function wasmCacheKey(artifactName: string, sha256: string): string {
  const namePart = slugPart(artifactName, 48);
  const shaPart = slugPart(sha256.replace(/^sha256:/i, ''), 16);
  return assertSafeCacheKey(`wasm_v1_${namePart}_${shaPart}`);
}

export async function sha256Hex(
  bytes: Uint8Array,
  cryptoImpl?: CryptoLike | null,
): Promise<string> {
  const resolved = cryptoImpl !== undefined ? cryptoImpl : globalThis.crypto;
  if (!resolved?.subtle || typeof resolved.subtle.digest !== 'function') {
    throw new Error('crypto.subtle.digest is unavailable for SHA-256 verification');
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBufferLike);
  const buffer = new Uint8Array(view.byteLength);
  buffer.set(view);
  const digest = new Uint8Array(await resolved.subtle.digest('SHA-256', buffer));
  let hex = '';
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]!.byteLength === totalBytes) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readResponseBytesCapped(
  response: Response,
  maxBytes: number,
  opts: { url?: string | null; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`maxBytes must be a positive safe integer, got ${String(maxBytes)}`);
  }
  const rawLen = response.headers?.get?.('content-length');
  const parsedLen =
    typeof rawLen === 'string' && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : null;
  if (parsedLen !== null && parsedLen > maxBytes) {
    response.body?.cancel?.().catch(() => {});
    throw new ArtifactSizeLimitError(
      `Artifact exceeds ${maxBytes} byte cap (Content-Length: ${parsedLen})`,
      { maxBytes, observedBytes: parsedLen, url: opts.url ?? null },
    );
  }
  if (response.body && typeof response.body.getReader === 'function') {
    opts.signal?.throwIfAborted?.();
    const reader = response.body.getReader();
    const onAbort = () => {
      reader.cancel?.(opts.signal?.reason).catch(() => {});
    };
    opts.signal?.addEventListener?.('abort', onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    try {
      for (;;) {
        opts.signal?.throwIfAborted?.();
        const { value, done } = await reader.read();
        opts.signal?.throwIfAborted?.();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const nextTotal = loaded + value.byteLength;
        if (nextTotal > maxBytes) {
          reader.cancel?.().catch(() => {});
          throw new ArtifactSizeLimitError(
            `Artifact exceeded ${maxBytes} byte cap while streaming (${nextTotal} bytes)`,
            { maxBytes, observedBytes: nextTotal, url: opts.url ?? null },
          );
        }
        chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
        loaded = nextTotal;
      }
      return concatChunks(chunks, loaded);
    } finally {
      opts.signal?.removeEventListener?.('abort', onAbort);
      reader.releaseLock?.();
    }
  }
  const buf = new Uint8Array(await response.arrayBuffer());
  opts.signal?.throwIfAborted?.();
  if (buf.byteLength > maxBytes) {
    throw new ArtifactSizeLimitError(
      `Artifact exceeded ${maxBytes} byte cap (${buf.byteLength} bytes)`,
      { maxBytes, observedBytes: buf.byteLength, url: opts.url ?? null },
    );
  }
  return buf;
}

function defaultMaxBytesForKind(
  kind: CacheArtifactKind,
  maxJsonBytes: number,
  maxWasmBytes: number,
): number {
  if (kind === 'json') return maxJsonBytes;
  return maxWasmBytes;
}

function cacheApiUrl(safeKey: string): string {
  return `${CACHE_API_ORIGIN}/${safeKey}`;
}

function getRuntimeFetch(deps: OpfsInstantCacheDeps): typeof fetch | undefined {
  if (deps.fetchImpl !== undefined) return deps.fetchImpl;
  return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined;
}

function getRuntimeCacheStorage(deps: OpfsInstantCacheDeps): CacheStorageLike | null {
  if (deps.cacheStorage !== undefined) return deps.cacheStorage;
  const candidate = (globalThis as { caches?: CacheStorageLike }).caches;
  return candidate && typeof candidate.open === 'function' ? candidate : null;
}

async function resolveOpfsDir(
  deps: OpfsInstantCacheDeps,
  dirName: string,
): Promise<OpfsDirectoryLike | null> {
  if (deps.opfsRoot !== undefined) {
    if (deps.opfsRoot === null) return null;
    if (typeof deps.opfsRoot.getDirectoryHandle === 'function') {
      return deps.opfsRoot.getDirectoryHandle(dirName, { create: true });
    }
    return deps.opfsRoot;
  }
  const nav = (
    globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsDirectoryLike> } } }
  ).navigator;
  if (!nav || typeof nav.storage?.getDirectory !== 'function') return null;
  const root = await nav.storage.getDirectory();
  return typeof root.getDirectoryHandle === 'function'
    ? root.getDirectoryHandle(dirName, { create: true })
    : root;
}

async function listOpfsFilenames(dir: OpfsDirectoryLike): Promise<string[]> {
  const names: string[] = [];
  if (typeof dir.entries === 'function') {
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file') names.push(name);
    }
    return names;
  }
  if (typeof dir.keys === 'function') {
    for await (const name of dir.keys()) names.push(name);
  }
  return names;
}

async function readOpfsFile(
  dir: OpfsDirectoryLike,
  filename: string,
  maxBytes: number,
  maxAgeMs?: number,
  nowMs?: number,
): Promise<{ bytes: Uint8Array; storedAt: number } | null> {
  try {
    const fh = await dir.getFileHandle(filename, { create: false });
    const file = await fh.getFile();
    if (file.size > maxBytes) {
      await dir.removeEntry?.(filename).catch(() => {});
      return null;
    }
    const storedAt =
      typeof file.lastModified === 'number' && file.lastModified > 0 ? file.lastModified : 0;
    if (
      typeof maxAgeMs === 'number' &&
      maxAgeMs >= 0 &&
      typeof nowMs === 'number' &&
      storedAt > 0 &&
      nowMs - storedAt > maxAgeMs
    ) {
      await dir.removeEntry?.(filename).catch(() => {});
      return null;
    }
    return { bytes: new Uint8Array(await file.arrayBuffer()), storedAt };
  } catch {
    return null;
  }
}

async function pruneOpfsToBudget(
  dir: OpfsDirectoryLike,
  incomingBytes: number,
  maxTotalBytes: number,
  protectedFilename: string,
): Promise<boolean> {
  if (incomingBytes > maxTotalBytes) return false;
  const names = await listOpfsFilenames(dir);
  const items: Array<{ name: string; size: number; lastModified: number }> = [];
  let total = 0;
  for (const name of names) {
    if (!name.endsWith('.bin') || name === protectedFilename) continue;
    try {
      const fh = await dir.getFileHandle(name, { create: false });
      const file = await fh.getFile();
      total += file.size;
      items.push({ name, size: file.size, lastModified: file.lastModified ?? 0 });
    } catch {
      // ignore vanished entries
    }
  }
  if (total + incomingBytes <= maxTotalBytes) return true;
  if (typeof dir.removeEntry !== 'function') return false;
  items.sort((a, b) => a.lastModified - b.lastModified || a.name.localeCompare(b.name));
  for (const item of items) {
    if (total + incomingBytes <= maxTotalBytes) break;
    try {
      await dir.removeEntry(item.name);
      total = Math.max(0, total - item.size);
    } catch {
      // keep total unchanged if deletion failed
    }
  }
  return total + incomingBytes <= maxTotalBytes;
}

async function writeOpfsFile(
  dir: OpfsDirectoryLike,
  filename: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const fh = await dir.getFileHandle(filename, { create: true });
  if (typeof fh.createWritable === 'function') {
    const writable = await fh.createWritable();
    try {
      await writable.write(bytes);
      await writable.close();
      return true;
    } catch (err) {
      await writable.abort?.().catch(() => {});
      throw err;
    }
  }
  if (typeof fh.createSyncAccessHandle === 'function') {
    const handle = await fh.createSyncAccessHandle();
    try {
      handle.truncate(0);
      handle.write(bytes, { at: 0 });
      handle.flush();
    } finally {
      handle.close();
    }
    return true;
  }
  return false;
}

async function readCacheApi(
  storage: CacheStorageLike | null,
  cacheName: string,
  safeKey: string,
  maxBytes: number,
  maxAgeMs?: number,
  nowMs?: number,
): Promise<{ bytes: Uint8Array; storedAt: number } | null> {
  if (!storage || typeof storage.open !== 'function') return null;
  try {
    const cache = await storage.open(cacheName);
    const reqUrl = cacheApiUrl(safeKey);
    const resp = await cache.match(reqUrl);
    if (!resp) return null;
    const rawTs = resp.headers?.get?.(CACHED_AT_HEADER);
    const storedAt = typeof rawTs === 'string' && /^\d+$/.test(rawTs) ? Number(rawTs) : 0;
    if (
      typeof maxAgeMs === 'number' &&
      maxAgeMs >= 0 &&
      typeof nowMs === 'number' &&
      storedAt > 0 &&
      nowMs - storedAt > maxAgeMs
    ) {
      await cache.delete(reqUrl).catch(() => {});
      return null;
    }
    const bytes = await readResponseBytesCapped(resp, maxBytes, { url: reqUrl });
    return { bytes, storedAt };
  } catch {
    return null;
  }
}

async function writeCacheApi(
  storage: CacheStorageLike | null,
  cacheName: string,
  safeKey: string,
  bytes: Uint8Array,
  storedAt: number,
): Promise<boolean> {
  if (!storage || typeof storage.open !== 'function' || typeof Response !== 'function') {
    return false;
  }
  try {
    const cache = await storage.open(cacheName);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await cache.put(
      cacheApiUrl(safeKey),
      new Response(copy, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
          [CACHED_AT_HEADER]: String(storedAt),
        },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

async function deleteCacheApi(
  storage: CacheStorageLike | null,
  cacheName: string,
  safeKey: string,
): Promise<void> {
  if (!storage || typeof storage.open !== 'function') return;
  try {
    const cache = await storage.open(cacheName);
    await cache.delete(cacheApiUrl(safeKey));
  } catch {
    // ignore cleanup failures
  }
}

/**
 * Creates an SSR-safe 4-tier instant cache backed by:
 *   1. Bounded in-memory LRU (`8 MiB` / `64` entries)
 *   2. Origin Private File System (`ddk_instant_cache_v1`, `32 MiB` budget)
 *   3. Cache API (`ddk-instant-cache-v1`)
 *   4. Network fetch with streaming byte caps + SHA-256 verification before write
 */
export function createOpfsInstantCache(deps: OpfsInstantCacheDeps = {}) {
  const opfsDirName = deps.opfsDirName ?? DEFAULT_OPFS_DIR;
  const cacheApiName = deps.cacheApiName ?? DEFAULT_CACHE_API_NAME;
  const maxMemoryBytes = deps.maxMemoryBytes ?? MAX_MEMORY_BYTES;
  const maxMemoryEntries = deps.maxMemoryEntries ?? MAX_MEMORY_ENTRIES;
  const maxJsonBytes = deps.maxJsonBytes ?? MAX_JSON_CACHE_BYTES;
  const maxWasmBytes = deps.maxWasmBytes ?? MAX_WASM_CACHE_BYTES;
  const maxTotalOpfsBytes = deps.maxTotalOpfsBytes ?? MAX_TOTAL_OPFS_BYTES;

  const nowFn = deps.now ?? (() => Date.now());
  const memoryLru = new Map<string, { bytes: Uint8Array; storedAt: number }>();
  let memoryBytes = 0;
  let opfsUnavailable = false;
  let opfsWriteChain: Promise<void> = Promise.resolve();

  function memoryDelete(key: string): void {
    const existing = memoryLru.get(key);
    if (!existing) return;
    memoryLru.delete(key);
    memoryBytes = Math.max(0, memoryBytes - existing.bytes.byteLength);
  }

  function memoryGet(key: string, maxAgeMs?: number): Uint8Array | undefined {
    const hit = memoryLru.get(key);
    if (!hit) return undefined;
    if (typeof maxAgeMs === 'number' && maxAgeMs >= 0 && nowFn() - hit.storedAt > maxAgeMs) {
      memoryDelete(key);
      return undefined;
    }
    memoryLru.delete(key);
    memoryLru.set(key, hit);
    return hit.bytes;
  }

  function memorySet(key: string, bytes: Uint8Array, storedAt: number = nowFn()): void {
    if (bytes.byteLength > maxMemoryBytes || maxMemoryEntries < 1) return;
    memoryDelete(key);
    while (
      memoryLru.size > 0 &&
      (memoryLru.size >= maxMemoryEntries || memoryBytes + bytes.byteLength > maxMemoryBytes)
    ) {
      const oldest = memoryLru.keys().next().value;
      if (oldest === undefined) break;
      memoryDelete(oldest);
    }
    memoryLru.set(key, { bytes, storedAt });
    memoryBytes += bytes.byteLength;
  }

  async function persistVerifiedBytes(safeKey: string, bytes: Uint8Array): Promise<void> {
    const storedAt = nowFn();
    const filename = `${safeKey}.bin`;
    const opfsDir = await tryGetOpfsDir();
    const exceedsTotalBudget = bytes.byteLength > maxTotalOpfsBytes;
    let storedOpfs = false;
    if (opfsDir && !exceedsTotalBudget) {
      const runWrite = async () => {
        try {
          const fits = await pruneOpfsToBudget(
            opfsDir,
            bytes.byteLength,
            maxTotalOpfsBytes,
            filename,
          );
          if (fits) storedOpfs = await writeOpfsFile(opfsDir, filename, bytes);
        } catch {
          storedOpfs = false;
        }
      };
      const queued = opfsWriteChain.then(runWrite, runWrite);
      opfsWriteChain = queued.catch(() => {});
      await queued;
    }
    const cacheStorage = getRuntimeCacheStorage(deps);
    if (!storedOpfs && !exceedsTotalBudget && cacheStorage) {
      await writeCacheApi(cacheStorage, cacheApiName, safeKey, bytes, storedAt);
    }
    memorySet(safeKey, bytes, storedAt);
  }

  async function tryGetOpfsDir(): Promise<OpfsDirectoryLike | null> {
    if (opfsUnavailable) return null;
    try {
      const dir = await resolveOpfsDir(deps, opfsDirName);
      if (!dir) opfsUnavailable = true;
      return dir;
    } catch {
      opfsUnavailable = true;
      return null;
    }
  }

  async function verifyDigest(
    bytes: Uint8Array,
    expectedHex: string | null,
    url: string,
  ): Promise<string | null> {
    const cryptoImpl = deps.cryptoImpl !== undefined ? deps.cryptoImpl : globalThis.crypto;
    if (expectedHex !== null) {
      const actualHex = await sha256Hex(bytes, cryptoImpl);
      if (actualHex !== expectedHex) {
        throw new ArtifactIntegrityError(
          `SHA-256 mismatch for ${url}: expected ${expectedHex}, got ${actualHex}`,
          { expectedSha256: expectedHex, actualSha256: actualHex, url },
        );
      }
      return actualHex;
    }
    if (cryptoImpl?.subtle && typeof cryptoImpl.subtle.digest === 'function') {
      return sha256Hex(bytes, cryptoImpl);
    }
    return null;
  }

  async function loadArtifactInternal(
    params: LoadArtifactParams,
    persistOnNetwork: boolean,
  ): Promise<LoadArtifactResult> {
    params.signal?.throwIfAborted?.();
    const safeKey = assertSafeCacheKey(params.key);
    if (typeof params.url !== 'string' || params.url.trim().length === 0) {
      throw new TypeError('loadArtifact requires a non-empty url string');
    }
    const kind = params.kind ?? 'json';
    const expectedHex = normalizeSha256Hex(params.expectedSha256);
    const cap = params.maxBytes ?? defaultMaxBytesForKind(kind, maxJsonBytes, maxWasmBytes);
    if (!Number.isSafeInteger(cap) || cap < 1) {
      throw new RangeError(`maxBytes must be a positive safe integer, got ${String(cap)}`);
    }
    const maxAgeMs =
      typeof params.maxAgeMs === 'number' &&
      Number.isFinite(params.maxAgeMs) &&
      params.maxAgeMs >= 0
        ? params.maxAgeMs
        : undefined;
    const filename = `${safeKey}.bin`;
    const cacheStorage = getRuntimeCacheStorage(deps);

    // 1. In-memory LRU hit
    const memHit = memoryGet(safeKey, maxAgeMs);
    if (memHit) {
      params.signal?.throwIfAborted?.();
      if (memHit.byteLength <= cap) {
        try {
          const sha256 = await verifyDigest(memHit, expectedHex, params.url);
          params.signal?.throwIfAborted?.();
          return {
            bytes: memHit,
            sha256,
            cached: true,
            source: 'memory',
            byteLength: memHit.byteLength,
          };
        } catch {
          memoryDelete(safeKey);
        }
      } else {
        memoryDelete(safeKey);
      }
    }

    // 2. OPFS hit
    const opfsDir = await tryGetOpfsDir();
    params.signal?.throwIfAborted?.();
    if (opfsDir) {
      const opfsHit = await readOpfsFile(opfsDir, filename, cap, maxAgeMs, nowFn());
      params.signal?.throwIfAborted?.();
      if (opfsHit) {
        try {
          const sha256 = await verifyDigest(opfsHit.bytes, expectedHex, params.url);
          params.signal?.throwIfAborted?.();
          memorySet(safeKey, opfsHit.bytes, opfsHit.storedAt || nowFn());
          return {
            bytes: opfsHit.bytes,
            sha256,
            cached: true,
            source: 'opfs',
            byteLength: opfsHit.bytes.byteLength,
          };
        } catch {
          await opfsDir.removeEntry?.(filename).catch(() => {});
        }
      }
    }

    // 3. Cache API hit
    if (cacheStorage) {
      const apiHit = await readCacheApi(
        cacheStorage,
        cacheApiName,
        safeKey,
        cap,
        maxAgeMs,
        nowFn(),
      );
      params.signal?.throwIfAborted?.();
      if (apiHit) {
        try {
          const sha256 = await verifyDigest(apiHit.bytes, expectedHex, params.url);
          params.signal?.throwIfAborted?.();
          memorySet(safeKey, apiHit.bytes, apiHit.storedAt || nowFn());
          return {
            bytes: apiHit.bytes,
            sha256,
            cached: true,
            source: 'cache-api',
            byteLength: apiHit.bytes.byteLength,
          };
        } catch {
          await deleteCacheApi(cacheStorage, cacheApiName, safeKey);
        }
      }
    }

    // 4. Direct network fetch + strict byte cap + SHA-256 verification BEFORE any write
    params.signal?.throwIfAborted?.();
    const fetchImpl = getRuntimeFetch(deps);
    if (typeof fetchImpl !== 'function') {
      throw new Error('No fetch implementation available for instant cache');
    }
    const resp = await fetchImpl(params.url, {
      ...(params.signal ? { signal: params.signal } : {}),
      cache: expectedHex ? 'default' : 'no-store',
    });
    if (!resp.ok) {
      resp.body?.cancel?.().catch(() => {});
      throw new Error(`Failed to fetch ${kind} artifact ${params.url} (HTTP ${resp.status})`);
    }
    const bytes = await readResponseBytesCapped(resp, cap, {
      url: params.url,
      ...(params.signal ? { signal: params.signal } : {}),
    });

    // Fail closed BEFORE persisting to Memory LRU, OPFS, or Cache API!
    const actualSha256 = await verifyDigest(bytes, expectedHex, params.url);
    params.signal?.throwIfAborted?.();

    if (persistOnNetwork) {
      await persistVerifiedBytes(safeKey, bytes);
    }

    return {
      bytes,
      sha256: actualSha256,
      cached: false,
      source: 'network',
      byteLength: bytes.byteLength,
    };
  }

  async function loadArtifact(params: LoadArtifactParams): Promise<LoadArtifactResult> {
    return loadArtifactInternal(params, true);
  }

  async function loadJson<T>(params: LoadJsonParams<T>): Promise<LoadJsonResult<T>> {
    const safeKey = assertSafeCacheKey(params.key);
    const res = await loadArtifactInternal({ ...params, kind: 'json' }, false);
    let value: T;
    try {
      value = JSON.parse(UTF8_DECODER.decode(res.bytes)) as T;
    } catch (err) {
      await evict(safeKey);
      throw err;
    }
    if (params.shouldCache && !params.shouldCache(value)) {
      await evict(safeKey);
      return {
        value,
        sha256: res.sha256,
        cached: false,
        source: res.source,
        byteLength: res.byteLength,
      };
    }
    if (res.source === 'network') {
      await persistVerifiedBytes(safeKey, res.bytes);
    }
    return {
      value,
      sha256: res.sha256,
      cached: res.cached,
      source: res.source,
      byteLength: res.byteLength,
    };
  }

  async function putJson(
    key: string,
    value: unknown,
    expectedSha256?: string | null,
  ): Promise<{ byteLength: number; sha256: string | null }> {
    const safeKey = assertSafeCacheKey(key);
    const bytes = UTF8_ENCODER.encode(JSON.stringify(value));
    if (bytes.byteLength > maxJsonBytes) {
      throw new ArtifactSizeLimitError(
        `JSON cache entry exceeds ${maxJsonBytes} byte cap (${bytes.byteLength} bytes)`,
        { maxBytes: maxJsonBytes, observedBytes: bytes.byteLength, url: safeKey },
      );
    }
    const expectedHex = normalizeSha256Hex(expectedSha256);
    const actualSha256 = await verifyDigest(bytes, expectedHex, safeKey);
    await persistVerifiedBytes(safeKey, bytes);
    return { byteLength: bytes.byteLength, sha256: actualSha256 };
  }

  async function evict(key: string): Promise<void> {
    const safeKey = assertSafeCacheKey(key);
    memoryDelete(safeKey);
    const opfsDir = await tryGetOpfsDir();
    if (opfsDir) {
      await opfsDir.removeEntry?.(`${safeKey}.bin`).catch(() => {});
    }
    const cacheStorage = getRuntimeCacheStorage(deps);
    if (cacheStorage) {
      await deleteCacheApi(cacheStorage, cacheApiName, safeKey);
    }
  }

  async function evictPrefix(prefix: string, keepKey?: string): Promise<number> {
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new TypeError('evictPrefix requires a non-empty prefix string');
    }
    const keepSafe = keepKey ? assertSafeCacheKey(keepKey) : undefined;
    const evicted = new Set<string>();

    for (const key of [...memoryLru.keys()]) {
      if (key.startsWith(prefix) && key !== keepSafe) {
        memoryDelete(key);
        evicted.add(key);
      }
    }

    const opfsDir = await tryGetOpfsDir();
    if (opfsDir && typeof opfsDir.removeEntry === 'function') {
      const filenames = await listOpfsFilenames(opfsDir);
      for (const name of filenames) {
        if (!name.endsWith('.bin')) continue;
        const key = name.slice(0, -4);
        if (key.startsWith(prefix) && key !== keepSafe) {
          await opfsDir.removeEntry(name).catch(() => {});
          evicted.add(key);
        }
      }
    }

    const cacheStorage = getRuntimeCacheStorage(deps);
    if (cacheStorage && typeof cacheStorage.open === 'function') {
      try {
        const cache = await cacheStorage.open(cacheApiName);
        if (typeof cache.keys === 'function') {
          const prefixUrl = `${CACHE_API_ORIGIN}/${prefix}`;
          const keepUrl = keepSafe ? cacheApiUrl(keepSafe) : undefined;
          for (const req of await cache.keys()) {
            if (req.url.startsWith(prefixUrl) && req.url !== keepUrl) {
              await cache.delete(req.url).catch(() => {});
              evicted.add(req.url.slice(CACHE_API_ORIGIN.length + 1));
            }
          }
        }
      } catch {
        // ignore Cache API enumeration errors
      }
    }

    return evicted.size;
  }

  function clearMemory(): void {
    memoryLru.clear();
    memoryBytes = 0;
  }

  function memoryStats(): { entries: number; bytes: number } {
    return { entries: memoryLru.size, bytes: memoryBytes };
  }

  return { loadArtifact, loadJson, putJson, evict, evictPrefix, clearMemory, memoryStats };
}

export type OpfsInstantCache = ReturnType<typeof createOpfsInstantCache>;
