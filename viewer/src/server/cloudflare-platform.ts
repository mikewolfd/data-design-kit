import { isObject, parseMetadata } from '../domain/exact';
import type {
  Catalog,
  CatalogAudience,
  CatalogField,
  CatalogLock,
  CatalogReport,
  CatalogSnapshot,
  ExactBinding,
} from '../domain/types';
import { queryRemoteParquetShards, type RemoteParquetShardInput } from './hyparquet-shards';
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
  lockSha256: string;
  navigationLabel?: string;
  navigationDescription?: string;
  audience?: CatalogAudience;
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
    const resp = await fetchFn(url, { method: 'HEAD', redirect: 'error' });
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
    const headers: Record<string, string> = {};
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

export class CloudflareEdgeCatalogService implements CatalogServicePort {
  private readonly registrations = new Map<string, CloudflareCatalogRegistrationConfig>();
  private readonly cache = new Map<
    string,
    { snapshot: CatalogSnapshot; outputFiles: Map<string, { path: string; sha256: string; role: string }> }
  >();

  constructor(
    private readonly store: ObjectByteStorePort,
    registrations: readonly CloudflareCatalogRegistrationConfig[],
    private readonly defaultAudience: CatalogAudience = 'public',
    private readonly searchConfigured: boolean = false,
  ) {
    for (const reg of registrations) {
      this.registrations.set(reg.id, reg);
    }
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

  private async loadPinnedJson(prefix: string, relPath: string, expectedSha256: string): Promise<any> {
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

    const key = prefix ? `${prefix.replace(/\/+$/, '')}/${relPath}` : relPath;
    const bytes = await this.store.getBytes(key);
    const actual = await sha256HexWeb(bytes);
    if (actual !== expectedSha256) {
      throw new EdgeViewerError('digest_mismatch', `R2 artifact ${key} SHA-256 mismatch against lock pin.`, 409);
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

  private async loadBundle(id: string) {
    const existing = this.cache.get(id);
    if (existing) {
      this.cache.delete(id);
      this.cache.set(id, existing);
      return existing;
    }
    const reg = this.registrations.get(id);
    if (!reg) throw new EdgeViewerError('unknown_catalog', `Unknown catalog ${id}`, 404);

    const lock = (await this.loadPinnedJson(reg.prefix, 'catalog.lock.json', reg.lockSha256)) as CatalogLock;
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

    const catalog = (await this.loadPinnedJson(reg.prefix, 'catalog.ddk.json', catPin.sha256)) as Catalog;
    const report = (await this.loadPinnedJson(reg.prefix, 'catalog.report.json', repPin.sha256)) as CatalogReport;
    const ext = (catalog.extensions ?? {}) as Record<string, any>;
    const sourceGaps = ext['urn:ddk:source-gaps'];
    const availabilitySummaries = ext['urn:ddk:availability'];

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
        lockSha256: reg.lockSha256,
      },
      capabilities: {
        read: true,
        query: false,
        ...(this.searchConfigured ? { search: true } : {}),
      } as any,
      definitions: (ext[ASSEMBLY_EXT]?.datasetDefinitions ?? {}) as Record<string, CatalogField>,
      ...(sourceGaps ? { sourceGaps } : {}),
      ...(availabilitySummaries ? { availabilitySummaries } : {}),
    };

    const bundle = { snapshot, outputFiles };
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
    const key = reg.prefix ? `${reg.prefix.replace(/\/+$/, '')}/${path}` : path;
    const bytes = await this.store.getBytes(key);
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
    const snapshot = await this.snapshot(body.catalogId);
    const reg = this.registrations.get(body.catalogId)!;
    const req = body as Record<string, any>;

    // Legacy direct r2Key escape hatch (retains backwards-compat for direct bucket tests)
    if (typeof req.r2Key === 'string' && !req.datasetId) {
      const out = await queryRemoteParquetShards({
        shards: [{ url: `r2://${req.r2Key}`, objectKey: req.r2Key }],
        objectStore: this.store,
        columns: Array.isArray(req.columns) ? (req.columns as string[]) : undefined,
        limit: pageLimit(req.limit),
        offset: typeof req.offset === 'number' && Number.isSafeInteger(req.offset) ? Math.max(0, req.offset) : 0,
        deadline: Date.now() + LIMITS.deadlineMs,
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
      return emptyReadResult(
        binding,
        'refused',
        'No columns of this dataset are disclosed in this catalog view.',
      );
    }

    const rep = snapshot.catalog.representations.find((r) => r.id === binding.representationId)!;
    const toShard = (loc: string, byteSize?: number, sha256?: string): RemoteParquetShardInput => {
      if (loc.startsWith('https://') || loc.startsWith('http://')) {
        return { url: loc, byteSize, footerSha256: undefined, sha256 };
      }
      const objectKey = this.resolveObjectKey(reg.prefix, loc);
      return { url: `r2://${objectKey}`, objectKey, byteSize, sha256 };
    };

    const shards: RemoteParquetShardInput[] = [];
    if (Array.isArray(rep.members) && rep.members.length > 0) {
      for (const m of rep.members) {
        shards.push(toShard(m.path, m.byteSize, m.sha256));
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

    const out = await queryRemoteParquetShards({
      shards,
      objectStore: this.store,
      columns: reqColumns,
      disclosedColumns: disclosedCols,
      filters: reqFilters,
      sort: reqSort,
      limit,
      offset,
      pointLookup: isPointLookup,
      deadline: Date.now() + LIMITS.deadlineMs,
    });

    if (out.outcome === 'incomplete' || out.outcome === 'interrupted') {
      return {
        ...emptyReadResult(binding, 'unknown', out.reason ?? 'The bounded read did not complete.'),
        outcome: out.outcome,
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
  return parsed.map((item: any) => ({
    id: String(item.id),
    prefix: String(item.prefix ?? ''),
    lockSha256: String(item.lockSha256),
    navigationLabel: item.navigationLabel ? String(item.navigationLabel) : undefined,
    navigationDescription: item.navigationDescription ? String(item.navigationDescription) : undefined,
    audience: item.audience === 'local' ? 'local' : 'public',
  }));
}
