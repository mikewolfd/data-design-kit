import { isObject, parseMetadata } from '../domain/exact';
import type {
  Catalog,
  CatalogAudience,
  CatalogField,
  CatalogLock,
  CatalogReport,
  CatalogSnapshot,
  ExactBinding,
  SearchSourceMapTarget,
} from '../domain/types';
import {
  queryRemoteParquetShards,
  type RemoteParquetShardInput,
  type RemoteReadOutput,
  type RemoteReadTelemetry,
} from './hyparquet-shards';
import type {
  CatalogServicePort,
  CloudflareR2BucketLike,
  CloudflareWorkerEnv,
  ObjectByteStorePort,
} from './ports';
import {
  checkedColumns,
  checkedFilters,
  checkedReadBinding,
  checkedSort,
  emptyReadResult,
  enforceColumnDisclosure,
  LIMITS,
  omitExactColumns,
  pageLimit,
  parsePointLookupInput,
  resultBudget,
  sha256HexWeb,
  TRANSPORT,
  ViewerError,
} from './shared';

const ASSEMBLY_EXT = 'urn:ddk:catalog:assembly';
const OUTPUT_MANIFEST_EXT = 'urn:ddk:catalog:output-set';
const DDK_VIEWER_USER_AGENT = 'ddk-viewer/0.1';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function edgeReadDeadlineMs(): number {
  const raw = Number((globalThis as any).process?.env?.DDK_EDGE_READ_DEADLINE_MS);
  return Number.isFinite(raw) && raw >= 1000 ? Math.min(raw, 30_000) : 15_000;
}

export { sha256HexWeb };

export class EdgeViewerError extends ViewerError {
  constructor(code: string, message: string, status: number = 400) {
    super(code, message, status);
    this.name = 'EdgeViewerError';
  }
}

export interface CloudflareCatalogRegistrationConfig {
  id: string;
  prefix: string;
  lockSha256?: string;
  pointerKey?: string;
  publicBaseUrl?: string;
  navigationLabel?: string;
  navigationDescription?: string;
  audience?: CatalogAudience;
  searchSourceMap?: Record<string, string | SearchSourceMapTarget>;
  allowInsecureRemoteHttp?: boolean;
}

function normalizeSearchSourceMap(
  raw: unknown,
): Record<string, SearchSourceMapTarget> | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw) || Array.isArray(raw)) {
    throw new EdgeViewerError('invalid_config', 'Registration searchSourceMap must be an object.', 500);
  }
  const out: Record<string, SearchSourceMapTarget> = {};
  for (const [sourceId, target] of Object.entries(raw)) {
    if (!sourceId.trim()) {
      throw new EdgeViewerError('invalid_config', 'searchSourceMap keys must be non-empty strings.', 500);
    }
    if (typeof target === 'string' && target.trim()) {
      out[sourceId.trim()] = { dataset: target.trim() };
    } else if (isObject(target) && typeof target.dataset === 'string' && target.dataset.trim()) {
      const fields = Array.isArray(target.allowSnippetFields)
        ? target.allowSnippetFields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : undefined;
      out[sourceId.trim()] = {
        dataset: target.dataset.trim(),
        ...(fields && fields.length > 0 ? { allowSnippetFields: fields } : {}),
      };
    } else {
      throw new EdgeViewerError(
        'invalid_config',
        `Invalid searchSourceMap entry for ${sourceId}.`,
        500,
      );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateRegistrationConfig(reg: CloudflareCatalogRegistrationConfig): CloudflareCatalogRegistrationConfig {
  const id = typeof reg.id === 'string' ? reg.id.trim() : '';
  if (!id) {
    throw new EdgeViewerError('invalid_config', 'Catalog registration requires a non-empty id.', 500);
  }
  const lockSha256 = typeof reg.lockSha256 === 'string' && reg.lockSha256.trim() ? reg.lockSha256.trim() : undefined;
  const pointerKey = typeof reg.pointerKey === 'string' && reg.pointerKey.trim() ? reg.pointerKey.trim() : undefined;
  if (!lockSha256 && !pointerKey) {
    throw new EdgeViewerError(
      'invalid_config',
      `Catalog registration '${id}' must define either lockSha256 or pointerKey.`,
      500,
    );
  }
  let publicBaseUrl: string | undefined;
  if (typeof reg.publicBaseUrl === 'string' && reg.publicBaseUrl.trim()) {
    let parsed: URL;
    try {
      parsed = new URL(reg.publicBaseUrl.trim());
    } catch {
      throw new EdgeViewerError(
        'invalid_config',
        `Catalog registration '${id}' has invalid publicBaseUrl.`,
        500,
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new EdgeViewerError(
        'invalid_config',
        `Catalog registration '${id}' publicBaseUrl must use http:// or https://.`,
        500,
      );
    }
    publicBaseUrl = reg.publicBaseUrl.trim().replace(/\/+$/, '');
  }
  return {
    ...reg,
    id,
    prefix: typeof reg.prefix === 'string' ? reg.prefix : '',
    lockSha256,
    pointerKey,
    publicBaseUrl,
    searchSourceMap: normalizeSearchSourceMap(reg.searchSourceMap),
    ...(reg.allowInsecureRemoteHttp === true ? { allowInsecureRemoteHttp: true } : {}),
  };
}

export class CloudflareR2ObjectStore implements ObjectByteStorePort {
  constructor(
    private readonly options: {
      bucket?: CloudflareR2BucketLike;
      publicBaseUrl?: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  private cleanKey(key: string): string {
    const k = key.replace(/^\/+/, '');
    if (!k || k.split('/').some((p) => p === '..' || p === '.')) {
      throw new EdgeViewerError('invalid_path', `Unsafe R2 object key: ${key}`, 400);
    }
    return k;
  }

  async head(key: string): Promise<{ etag?: string; size?: number; contentType?: string }> {
    const clean = this.cleanKey(key);
    if (this.options.bucket) {
      const res = await this.options.bucket.head(clean);
      if (!res) throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
      return {
        etag: res.etag,
        size: res.size,
        contentType: res.httpMetadata?.contentType,
      };
    }
    if (!this.options.publicBaseUrl) {
      throw new EdgeViewerError('r2_unconfigured', 'Bind DDK_R2_BUCKET or set DDK_R2_PUBLIC_URL on Cloudflare.', 503);
    }
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const url = `${this.options.publicBaseUrl.replace(/\/+$/, '')}/${clean}`;
    const resp = await fetchFn(url, {
      method: 'HEAD',
      headers: { 'user-agent': DDK_VIEWER_USER_AGENT },
      redirect: 'error',
    });
    if (resp.status === 404) throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
    if (!resp.ok) throw new EdgeViewerError('storage_error', `R2 HEAD failed (${resp.status})`, 502);
    const len = resp.headers.get('content-length');
    return {
      etag: resp.headers.get('etag') ?? undefined,
      size: len ? Number(len) : undefined,
      contentType: resp.headers.get('content-type') ?? undefined,
    };
  }

  async getBytes(
    key: string,
    opts: { offset?: number; length?: number; ifMatch?: string; signal?: AbortSignal } = {},
  ): Promise<Uint8Array> {
    const clean = this.cleanKey(key);
    if (this.options.bucket) {
      // Single atomic R2 operation: onlyIf.etagMatches rejects stale ETags without an extra head() round-trip
      const obj = await this.options.bucket.get(clean, {
        ...(opts.offset !== undefined && opts.length !== undefined
          ? { range: { offset: opts.offset, length: opts.length } }
          : {}),
        ...(opts.ifMatch ? { onlyIf: { etagMatches: opts.ifMatch } } : {}),
      });
      if (!obj || typeof obj.arrayBuffer !== 'function') {
        throw new EdgeViewerError(
          opts.ifMatch ? 'upstream_mutated' : 'object_missing',
          opts.ifMatch ? `R2 object ${clean} failed ETag precondition.` : `R2 object not found: ${clean}`,
          opts.ifMatch ? 412 : 404,
        );
      }
      return new Uint8Array(await obj.arrayBuffer());
    }

    if (!this.options.publicBaseUrl) {
      throw new EdgeViewerError('r2_unconfigured', 'Bind DDK_R2_BUCKET or set DDK_R2_PUBLIC_URL on Cloudflare.', 503);
    }
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const headers: Record<string, string> = {
      'user-agent': DDK_VIEWER_USER_AGENT,
    };
    if (opts.offset !== undefined && opts.length !== undefined && opts.length > 0) {
      headers['range'] = `bytes=${opts.offset}-${opts.offset + opts.length - 1}`;
    }
    if (opts.ifMatch) {
      headers['if-match'] = opts.ifMatch;
    }
    const url = `${this.options.publicBaseUrl.replace(/\/+$/, '')}/${clean}`;
    const resp = await fetchFn(url, { method: 'GET', headers, redirect: 'error', signal: opts.signal });
    if (resp.status === 412) {
      throw new EdgeViewerError('upstream_mutated', `R2 object ${clean} ETag precondition failed (412).`, 412);
    }
    if (resp.status === 404) {
      throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
    }
    if (resp.status !== 200 && resp.status !== 206) {
      throw new EdgeViewerError('storage_error', `R2 GET failed with HTTP ${resp.status}.`, 502);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
}

interface CachedCloudflareBundle {
  snapshot: CatalogSnapshot;
  outputFiles: Map<string, { path: string; sha256: string; role: string }>;
  resolvedPrefix: string;
  pointerManifestSha256?: string;
}

export interface PartitionPruneFilter {
  column: string;
  op: string;
  value?: unknown;
}

/**
 * Prunes Parquet shards using catalog-declared `partitionValues`.
 * Fails safe (retains the shard) whenever a predicate targets a non-partition column,
 * uses an unsupported operator, or supplies a non-string comparison value.
 */
export function pruneShardsByPartitionValues<
  T extends { partitionValues?: Record<string, string> },
>(shards: readonly T[], filters: readonly PartitionPruneFilter[]): T[] {
  if (filters.length === 0) return [...shards];
  return shards.filter((shard) => {
    const pv = shard.partitionValues;
    if (!pv) return true;
    for (const flt of filters) {
      if (!Object.hasOwn(pv, flt.column)) continue;
      const partVal = pv[flt.column];
      if (typeof partVal !== 'string') continue;
      switch (flt.op) {
        case 'eq':
          if (typeof flt.value === 'string' && partVal !== flt.value) return false;
          break;
        case 'ne':
        case 'neq':
          if (typeof flt.value === 'string' && partVal === flt.value) return false;
          break;
        case 'in':
          if (
            Array.isArray(flt.value) &&
            flt.value.every((item) => typeof item === 'string') &&
            !flt.value.includes(partVal)
          ) {
            return false;
          }
          break;
        case 'gt':
          if (typeof flt.value === 'string' && !(partVal > flt.value)) return false;
          break;
        case 'gte':
          if (typeof flt.value === 'string' && !(partVal >= flt.value)) return false;
          break;
        case 'lt':
          if (typeof flt.value === 'string' && !(partVal < flt.value)) return false;
          break;
        case 'lte':
          if (typeof flt.value === 'string' && !(partVal <= flt.value)) return false;
          break;
        case 'is_null':
          return false;
        case 'is_not_null':
          break;
        default:
          break;
      }
    }
    return true;
  });
}

const ZERO_REMOTE_READ_TELEMETRY: RemoteReadTelemetry = {
  rangeRequests: 0,
  bytesFetched: 0,
  fileBytes: 0,
  rowGroupsTotal: 0,
  rowGroupsScanned: 0,
  rowGroupsPruned: 0,
  pagesScanned: 0,
  pagesPruned: 0,
  shardsRead: 0,
};

export class CloudflareEdgeCatalogService implements CatalogServicePort {
  private readonly registrations = new Map<string, CloudflareCatalogRegistrationConfig>();
  private readonly perOriginStores = new Map<string, ObjectByteStorePort>();
  private readonly cache = new Map<string, CachedCloudflareBundle>();

  constructor(
    private readonly store: ObjectByteStorePort,
    registrations: readonly CloudflareCatalogRegistrationConfig[],
    private readonly defaultAudience: CatalogAudience = 'public',
    private readonly searchConfigured: boolean = false,
    private readonly fetchImpl?: typeof fetch,
  ) {
    for (const rawReg of registrations) {
      const reg = validateRegistrationConfig(rawReg);
      this.registrations.set(reg.id, reg);
    }
  }

  private storeFor(reg: CloudflareCatalogRegistrationConfig): ObjectByteStorePort {
    if (!reg.publicBaseUrl) return this.store;
    let originStore = this.perOriginStores.get(reg.publicBaseUrl);
    if (!originStore) {
      originStore = new CloudflareR2ObjectStore({
        publicBaseUrl: reg.publicBaseUrl,
        fetchImpl: this.fetchImpl,
      });
      this.perOriginStores.set(reg.publicBaseUrl, originStore);
    }
    return originStore;
  }

  private resolveKey(prefix: string, relPath: string): string {
    const cleanRel = relPath.replace(/^\/+/, '');
    const cleanPrefix = prefix.replace(/\/+$/, '');
    return cleanPrefix ? `${cleanPrefix}/${cleanRel}` : cleanRel;
  }

  async list(): Promise<{ catalogs: any[]; unavailable: any[] }> {
    const catalogs = [...this.registrations.values()].map((reg) => {
      const cached = this.cache.get(reg.id)?.snapshot;
      return {
        id: reg.id,
        title: cached?.title ?? reg.navigationLabel ?? reg.id,
        description:
          cached?.description ??
          reg.navigationDescription ??
          'Cloudflare R2 catalog served directly at the edge.',
        mode: 'application' as const,
        audience: cached?.audience ?? reg.audience ?? this.defaultAudience,
        admission: cached ? ('admitted' as const) : ('not_loaded' as const),
      };
    });
    return { catalogs, unavailable: [] };
  }

  private async loadPinnedKey(store: ObjectByteStorePort, key: string, expectedSha256: string): Promise<any> {
    const cacheStorage = (globalThis as any).caches?.default;
    const cacheUrl = `https://ddk-cache.internal/${expectedSha256}`;
    if (cacheStorage) {
      try {
        const hit = await cacheStorage.match(cacheUrl);
        if (hit) {
          const cachedBytes = new Uint8Array(await hit.arrayBuffer());
          if ((await sha256HexWeb(cachedBytes)) === expectedSha256) {
            return parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(cachedBytes));
          }
        }
      } catch {
        // Ignore Cache API availability errors in non-Worker runtimes
      }
    }

    const cleanKey = key.replace(/^\/+/, '');
    const bytes = await store.getBytes(cleanKey);
    const actual = await sha256HexWeb(bytes);
    if (actual !== expectedSha256) {
      throw new EdgeViewerError('digest_mismatch', `R2 artifact ${cleanKey} SHA-256 mismatch against lock pin.`, 409);
    }
    if (cacheStorage) {
      try {
        await cacheStorage.put(
          cacheUrl,
          new Response(bytes as unknown as BodyInit, {
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'public, max-age=31536000, immutable',
            },
          }),
        );
      } catch {
        // Best-effort edge Cache API fill
      }
    }
    return parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }

  private async loadPinnedJson(
    store: ObjectByteStorePort,
    prefix: string,
    relPath: string,
    expectedSha256: string,
  ): Promise<any> {
    return await this.loadPinnedKey(store, this.resolveKey(prefix, relPath), expectedSha256);
  }

  private async loadBundle(id: string, pinnedCatalogSha256?: string): Promise<CachedCloudflareBundle> {
    const reg = this.registrations.get(id);
    if (!reg) throw new EdgeViewerError('unknown_catalog', `Unknown catalog ${id}`, 404);
    const store = this.storeFor(reg);
    const existing = this.cache.get(id);
    if (pinnedCatalogSha256 && existing && existing.snapshot.identity.catalogSha256 === pinnedCatalogSha256) {
      this.cache.delete(id);
      this.cache.set(id, existing);
      return existing;
    }

    let resolvedPrefix = reg.prefix;
    let lockKey = this.resolveKey(resolvedPrefix, 'catalog.lock.json');
    let effectiveLockSha = reg.lockSha256;
    let pointerManifestSha256: string | undefined;
    const manifestArtifacts = new Map<string, { remoteKey: string; sha256: string }>();

    if (reg.pointerKey) {
      const pointerBytes = await store.getBytes(reg.pointerKey);
      const pointer = parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(pointerBytes)) as Record<
        string,
        any
      >;
      const releaseManifest = pointer?.release_manifest;
      if (
        !isObject(pointer) ||
        pointer.schema_version !== 'ddk-remote-pointer-v1' ||
        !isObject(releaseManifest) ||
        typeof releaseManifest.remote_key !== 'string' ||
        !releaseManifest.remote_key.trim() ||
        typeof releaseManifest.sha256 !== 'string' ||
        !SHA256_HEX_RE.test(releaseManifest.sha256)
      ) {
        throw new EdgeViewerError(
          'invalid_pointer',
          `Remote pointer ${reg.pointerKey} is missing a valid ddk-remote-pointer-v1 release_manifest pin.`,
          409,
        );
      }

      pointerManifestSha256 = releaseManifest.sha256;
      if (existing && existing.pointerManifestSha256 === pointerManifestSha256) {
        this.cache.delete(id);
        this.cache.set(id, existing);
        return existing;
      }

      const manifest = (await this.loadPinnedKey(
        store,
        releaseManifest.remote_key.trim(),
        pointerManifestSha256,
      )) as Record<string, any>;
      if (!isObject(manifest) || !Array.isArray(manifest.catalog_artifacts)) {
        throw new EdgeViewerError(
          'invalid_manifest',
          `Release manifest ${releaseManifest.remote_key} is missing catalog_artifacts.`,
          409,
        );
      }
      for (const art of manifest.catalog_artifacts) {
        if (
          isObject(art) &&
          typeof art.name === 'string' &&
          typeof art.remote_key === 'string' &&
          art.remote_key.trim() &&
          typeof art.sha256 === 'string' &&
          SHA256_HEX_RE.test(art.sha256)
        ) {
          manifestArtifacts.set(art.name, {
            remoteKey: art.remote_key.trim().replace(/^\/+/, ''),
            sha256: art.sha256,
          });
        }
      }
      const lockArt = manifestArtifacts.get('catalog.lock.json');
      if (!lockArt) {
        throw new EdgeViewerError(
          'invalid_manifest',
          `Release manifest ${releaseManifest.remote_key} is missing a valid catalog.lock.json artifact pin.`,
          409,
        );
      }
      lockKey = lockArt.remoteKey;
      effectiveLockSha = lockArt.sha256;
      const slash = lockKey.lastIndexOf('/');
      resolvedPrefix = slash >= 0 ? lockKey.slice(0, slash) : '';
    } else if (existing) {
      this.cache.delete(id);
      this.cache.set(id, existing);
      return existing;
    }

    if (!effectiveLockSha) {
      throw new EdgeViewerError(
        'invalid_config',
        `Catalog registration '${id}' requires either lockSha256 or pointerKey.`,
        500,
      );
    }

    const lock = (await this.loadPinnedKey(store, lockKey, effectiveLockSha)) as CatalogLock;
    const manifestRows = (lock.extensions?.[OUTPUT_MANIFEST_EXT] ?? []) as Array<{
      path: string;
      sha256: string;
      role: string;
    }>;
    const outputFiles = new Map<string, { path: string; sha256: string; role: string }>();
    for (const row of manifestRows) {
      outputFiles.set(row.path, row);
    }
    const catPin = outputFiles.get('catalog.ddk.json');
    const repPin = outputFiles.get('catalog.report.json');
    if (!catPin || !repPin) {
      throw new EdgeViewerError('invalid_catalog', 'Catalog lock is missing catalog.ddk.json or catalog.report.json pin.', 409);
    }

    const catArt = manifestArtifacts.get('catalog.ddk.json');
    if (catArt && catArt.sha256 !== catPin.sha256) {
      throw new EdgeViewerError('digest_mismatch', 'catalog.ddk.json SHA-256 differs between release manifest and lock.', 409);
    }
    const repArt = manifestArtifacts.get('catalog.report.json');
    if (repArt && repArt.sha256 !== repPin.sha256) {
      throw new EdgeViewerError('digest_mismatch', 'catalog.report.json SHA-256 differs between release manifest and lock.', 409);
    }

    const catalog = (await (catArt
      ? this.loadPinnedKey(store, catArt.remoteKey, catPin.sha256)
      : this.loadPinnedJson(store, resolvedPrefix, 'catalog.ddk.json', catPin.sha256))) as Catalog;
    const report = (await (repArt
      ? this.loadPinnedKey(store, repArt.remoteKey, repPin.sha256)
      : this.loadPinnedJson(store, resolvedPrefix, 'catalog.report.json', repPin.sha256))) as CatalogReport;
    const ext = (catalog.extensions ?? {}) as Record<string, any>;
    const sourceGaps = ext['urn:ddk:source-gaps'];
    const availabilitySummaries = ext['urn:ddk:availability'];
    const searchSourceMap = normalizeSearchSourceMap(reg.searchSourceMap);

    const snapshot: CatalogSnapshot = {
      id: reg.id,
      catalogId: catalog.id,
      title: reg.navigationLabel ?? catalog.project.id,
      description: reg.navigationDescription ?? 'Cloudflare R2 edge-served DDK catalog.',
      mode: 'application',
      audience: catalog.audience,
      catalog,
      report,
      lock,
      identity: {
        catalogSha256: catPin.sha256,
        reportSha256: repPin.sha256,
        lockSha256: effectiveLockSha,
      },
      capabilities: {
        read: true,
        query: false,
        ...(this.searchConfigured ? { search: true } : {}),
      } as any,
      definitions: (ext[ASSEMBLY_EXT]?.datasetDefinitions ?? {}) as Record<string, CatalogField>,
      ...(searchSourceMap ? { searchSourceMap } : {}),
      ...(sourceGaps ? { sourceGaps } : {}),
      ...(availabilitySummaries ? { availabilitySummaries } : {}),
    };

    const bundle: CachedCloudflareBundle = {
      snapshot,
      outputFiles,
      resolvedPrefix,
      ...(pointerManifestSha256 ? { pointerManifestSha256 } : {}),
    };
    if (this.cache.size >= LIMITS.parsedCatalogs) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(id, bundle);
    return bundle;
  }

  async snapshot(id: string): Promise<CatalogSnapshot> {
    return (await this.loadBundle(id)).snapshot;
  }

  async companion(id: string, catalogSha256: string, path: string): Promise<Uint8Array> {
    const bundle = await this.loadBundle(id);
    if (bundle.snapshot.identity.catalogSha256 !== catalogSha256) {
      throw new EdgeViewerError('catalog_mismatch', 'Catalog SHA-256 mismatch.', 409);
    }
    const pin = bundle.outputFiles.get(path);
    if (!pin) throw new EdgeViewerError('unknown_companion', `Unknown companion file ${path}`, 404);
    const reg = this.registrations.get(id)!;
    const key = this.resolveKey(bundle.resolvedPrefix, path);
    const bytes = await this.storeFor(reg).getBytes(key);
    if ((await sha256HexWeb(bytes)) !== pin.sha256) {
      throw new EdgeViewerError('digest_mismatch', `Companion ${path} failed SHA-256 verification.`, 409);
    }
    return bytes;
  }

  private resolveObjectKey(prefix: string, location: string): string {
    if (location.startsWith('r2://') || location.startsWith('s3://')) {
      const withoutScheme = location.slice(5);
      const slash = withoutScheme.indexOf('/');
      return slash >= 0 ? withoutScheme.slice(slash + 1) : withoutScheme;
    }
    const clean = location.replace(/^\/+/, '');
    const cleanPrefix = prefix.replace(/\/+$/, '');
    if (!cleanPrefix || clean.startsWith(`${cleanPrefix}/`)) return clean;
    return `${cleanPrefix}/${clean}`;
  }

  /** Unified edge Parquet reader delegating to Web-Standard `queryRemoteParquetShards()`. */
  async read(body: unknown): Promise<unknown> {
    if (!isObject(body) || typeof body.catalogId !== 'string') {
      throw new EdgeViewerError('invalid_request', 'Read request requires catalogId.', 400);
    }
    const req = body as Record<string, any>;
    const pinnedCatalogSha = typeof req.catalogSha256 === 'string' ? req.catalogSha256 : undefined;
    const bundle = await this.loadBundle(body.catalogId, pinnedCatalogSha);
    const snapshot = bundle.snapshot;
    const reg = this.registrations.get(body.catalogId)!;
    const store = this.storeFor(reg);

    // Legacy direct r2Key escape hatch (retains backwards-compat for direct bucket tests)
    if (typeof req.r2Key === 'string' && !req.datasetId) {
      const out = await queryRemoteParquetShards({
        shards: [{ url: `r2://${req.r2Key}`, objectKey: req.r2Key }],
        objectStore: store,
        columns: Array.isArray(req.columns) ? (req.columns as string[]) : undefined,
        limit: pageLimit(req.limit),
        offset: typeof req.offset === 'number' && Number.isSafeInteger(req.offset) ? Math.max(0, req.offset) : 0,
        deadline: Date.now() + edgeReadDeadlineMs(),
      });
      return {
        catalogSha256: snapshot.identity.catalogSha256,
        columns: out.columns,
        rows: out.rows,
        totalRows: out.totalMatched,
      };
    }

    if (typeof req.catalogSha256 === 'string' && req.catalogSha256 !== snapshot.identity.catalogSha256) {
      throw new EdgeViewerError('catalog_mismatch', 'Catalog SHA-256 mismatch.', 409);
    }

    const binding: ExactBinding = {
      datasetId: String(req.datasetId ?? ''),
      versionId: String(req.versionId ?? ''),
      representationId: String(req.representationId ?? ''),
      ...(req.releaseId !== undefined ? { releaseId: String(req.releaseId) } : {}),
    };
    const checked = checkedReadBinding(snapshot, binding);
    if (checked.refusal) return checked.refusal;

    const rep = snapshot.catalog.representations.find((r) => r.id === binding.representationId)!;
    if (
      rep.sourceMode !== undefined &&
      rep.sourceMode !== 'pinned' &&
      rep.sourceMode !== 'live_external'
    ) {
      throw new EdgeViewerError(
        'invalid_catalog',
        `Representation '${rep.id}' has unsupported sourceMode '${String(rep.sourceMode)}'.`,
        409,
      );
    }
    const isLiveExternal = rep.sourceMode === 'live_external';
    const sourceMode: 'pinned' | 'live_external' = isLiveExternal ? 'live_external' : 'pinned';

    const limit = pageLimit(req.limit);
    const offset =
      req.offset === undefined
        ? 0
        : typeof req.offset === 'number' && Number.isSafeInteger(req.offset) && req.offset >= 0
          ? req.offset
          : (() => {
              throw new EdgeViewerError('invalid_request', 'offset must be a non-negative safe integer.', 400);
            })();

    const reqColumns = checkedColumns(req.columns);
    const baseFilters = checkedFilters(req.filters) ?? [];
    const reqSort = checkedSort(req.sort);
    const { isPointLookup, pointFilters } = parsePointLookupInput(req.pointLookup);
    const reqFilters = [...baseFilters, ...pointFilters];
    if (isPointLookup && reqFilters.length === 0) {
      throw new EdgeViewerError('invalid_filter', 'pointLookup requires key filter predicates.', 400);
    }

    const { disclosedCols, withheldSet, emptyRefusal } = enforceColumnDisclosure(
      snapshot,
      binding.datasetId,
      reqColumns,
      reqFilters,
      reqSort,
    );
    if (emptyRefusal) {
      return {
        ...emptyReadResult(
          binding,
          'refused',
          'No columns of this dataset are disclosed in this catalog view.',
        ),
        sourceMode,
      };
    }

    const toShard = (
      loc: string,
      byteSize?: number,
      sha256?: string,
      partitionValues?: Record<string, string>,
    ): RemoteParquetShardInput => {
      const effectiveByteSize = isLiveExternal ? undefined : byteSize;
      const effectiveSha256 = isLiveExternal ? undefined : sha256;
      const base: RemoteParquetShardInput =
        loc.startsWith('https://') || loc.startsWith('http://')
          ? {
              url: loc,
              byteSize: effectiveByteSize,
              footerSha256: undefined,
              ...(isLiveExternal ? { etag: undefined, liveExternal: true } : {}),
              sha256: effectiveSha256,
            }
          : (() => {
              const objectKey = this.resolveObjectKey(bundle.resolvedPrefix, loc);
              return {
                url: `r2://${objectKey}`,
                objectKey,
                byteSize: effectiveByteSize,
                ...(isLiveExternal ? { footerSha256: undefined, etag: undefined, liveExternal: true } : {}),
                sha256: effectiveSha256,
              };
            })();
      return partitionValues ? { ...base, partitionValues } : base;
    };

    const shards: RemoteParquetShardInput[] = [];
    if (Array.isArray(rep.members) && rep.members.length > 0) {
      for (const m of rep.members) {
        if (!isLiveExternal && (typeof m.sha256 !== 'string' || !SHA256_HEX_RE.test(m.sha256))) {
          throw new EdgeViewerError(
            'invalid_catalog',
            `Pinned representation member '${m.path}' is missing a valid SHA-256 digest.`,
            409,
          );
        }
        shards.push(toShard(m.path, m.byteSize, m.sha256, m.partitionValues));
      }
    } else if (rep.location) {
      shards.push(toShard(rep.location, rep.byteSize));
    } else {
      throw new EdgeViewerError(
        'edge_representation_required',
        'Selected representation has no readable R2 or HTTPS Parquet location.',
        422,
      );
    }

    const prunedShards = pruneShardsByPartitionValues(shards, reqFilters);
    const out: RemoteReadOutput =
      prunedShards.length === 0
        ? {
            outcome: 'exhausted_empty',
            rows: [],
            columns: reqColumns ?? disclosedCols ?? [],
            totalMatched: 0,
            hasMore: false,
            telemetry: { ...ZERO_REMOTE_READ_TELEMETRY },
          }
        : await queryRemoteParquetShards({
            shards: prunedShards,
            objectStore: store,
            columns: reqColumns,
            disclosedColumns: disclosedCols,
            filters: reqFilters,
            sort: reqSort,
            limit,
            offset,
            pointLookup: isPointLookup,
            deadline: Date.now() + edgeReadDeadlineMs(),
            allowInsecureHttp: reg.allowInsecureRemoteHttp === true,
          });

    if (out.outcome === 'incomplete' || out.outcome === 'interrupted') {
      return {
        ...emptyReadResult(binding, 'unknown', out.reason ?? 'The bounded read did not complete.'),
        outcome: out.outcome,
        sourceMode,
      };
    }
    const finalRows =
      !disclosedCols && withheldSet.size > 0
        ? out.rows.map((r) => omitExactColumns(r, withheldSet))
        : out.rows;
    const finalColumns =
      !disclosedCols && withheldSet.size > 0
        ? out.columns.filter((c) => !withheldSet.has(c))
        : out.columns;
    if (out.outcome === 'ambiguous') {
      return resultBudget({
        status: 'ok' as const,
        outcome: 'ambiguous' as const,
        reason: out.reason ?? 'Point lookup matched multiple candidate rows.',
        binding,
        rows: [],
        rowPositions: [],
        columns: [],
        returned: 0,
        total: out.totalMatched,
        hasMore: false,
        continuation: 'complete' as const,
        transport: TRANSPORT,
        sourceMode,
        ...(checked.release ? { release: checked.release } : {}),
      });
    }

    const continuation = out.hasMore ? ('more' as const) : ('complete' as const);
    return resultBudget({
      status: 'ok' as const,
      outcome: out.outcome,
      binding,
      rows: finalRows,
      rowPositions: finalRows.map((_, idx) => offset + idx),
      rowOrder: reqSort?.length ? ('query-result' as const) : ('source-row' as const),
      columns: finalColumns,
      returned: finalRows.length,
      ...(!out.hasMore || out.totalMatched > offset + finalRows.length ? { total: out.totalMatched } : {}),
      hasMore: out.hasMore,
      continuation,
      transport: TRANSPORT,
      sourceMode,
      readEvidence: {
        kind: 'owner' as const,
        consumed: binding,
        details: out.telemetry as unknown as Record<string, any>,
      },
      ...(checked.release ? { release: checked.release } : {}),
    });
  }

  async query(_body: unknown): Promise<unknown> {
    throw new EdgeViewerError(
      'query_requires_compute_worker',
      'Arbitrary SQL execution is disabled on the stateless Cloudflare Edge Worker; use /api/read (Hyparquet R2 range reads) or /api/search (SereneDB).',
      501,
    );
  }

  async sql(body: unknown): Promise<unknown> {
    return this.query(body);
  }

  async evidence(_body: unknown): Promise<unknown> {
    throw new EdgeViewerError('evidence_unavailable', 'Local file evidence inspection is not mounted on Cloudflare Edge.', 404);
  }

  async impact(_catalogId: string, _catalogSha256: string): Promise<unknown> {
    throw new EdgeViewerError('impact_unavailable', 'No impact comparison pin is registered for this Cloudflare catalog.', 404);
  }
}

export function parseCloudflareRegistrations(env?: CloudflareWorkerEnv): CloudflareCatalogRegistrationConfig[] {
  const raw = env?.DDK_CATALOG_REGISTRATIONS?.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new EdgeViewerError('invalid_config', 'DDK_CATALOG_REGISTRATIONS must be a JSON array.', 500);
  }
  return parsed.map((item: any) =>
    validateRegistrationConfig({
      id: typeof item?.id === 'string' ? item.id : '',
      prefix: typeof item?.prefix === 'string' ? item.prefix : '',
      lockSha256: typeof item?.lockSha256 === 'string' ? item.lockSha256 : undefined,
      pointerKey: typeof item?.pointerKey === 'string' ? item.pointerKey : undefined,
      publicBaseUrl: typeof item?.publicBaseUrl === 'string' ? item.publicBaseUrl : undefined,
      navigationLabel: item?.navigationLabel ? String(item.navigationLabel) : undefined,
      navigationDescription: item?.navigationDescription ? String(item.navigationDescription) : undefined,
      audience: item?.audience === 'local' ? 'local' : 'public',
      searchSourceMap: item?.searchSourceMap,
      ...(item?.allowInsecureRemoteHttp === true ? { allowInsecureRemoteHttp: true } : {}),
    }),
  );
}
