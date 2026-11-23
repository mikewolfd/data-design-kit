import { compressors } from 'hyparquet-compressors';
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { isObject, parseMetadata } from '../domain/exact';
import type {
  Catalog,
  CatalogAudience,
  CatalogField,
  CatalogLock,
  CatalogReport,
  CatalogSnapshot,
} from '../domain/types';
import type {
  CatalogServicePort,
  CloudflareR2BucketLike,
  CloudflareWorkerEnv,
  ObjectByteStorePort,
} from './ports';

const ASSEMBLY_EXT = 'urn:ddk:catalog:assembly';
const OUTPUT_MANIFEST_EXT = 'urn:ddk:catalog:output-set';

export class EdgeViewerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

export async function sha256HexWeb(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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
      if (opts.ifMatch) {
        const head = await this.options.bucket.head(clean);
        if (!head) throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
        if (head.etag !== opts.ifMatch) {
          throw new EdgeViewerError('upstream_mutated', `R2 object ${clean} ETag changed since pin.`, 412);
        }
      }
      const obj = await this.options.bucket.get(clean, {
        ...(opts.offset !== undefined && opts.length !== undefined
          ? { range: { offset: opts.offset, length: opts.length } }
          : {}),
        ...(opts.ifMatch ? { onlyIf: { etagMatches: opts.ifMatch } } : {}),
      });
      if (!obj) {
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
    const key = prefix ? `${prefix.replace(/\/+$/, '')}/${relPath}` : relPath;
    const bytes = await this.store.getBytes(key);
    const actual = await sha256HexWeb(bytes);
    if (actual !== expectedSha256) {
      throw new EdgeViewerError('digest_mismatch', `R2 artifact ${key} SHA-256 mismatch against lock pin.`, 409);
    }
    return parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }

  private async loadBundle(id: string) {
    const existing = this.cache.get(id);
    if (existing) return existing;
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

  /** Read Parquet rows directly from Cloudflare R2 via Hyparquet byte-range slices! */
  async readParquetObject(
    r2Key: string,
    options: { columns?: string[]; limit?: number; offset?: number; ifMatch?: string } = {},
  ): Promise<{ columns: string[]; rows: Record<string, unknown>[]; totalRows: number }> {
    const head = await this.store.head(r2Key);
    const byteLength = head.size ?? 0;
    if (byteLength < 12) {
      throw new EdgeViewerError('invalid_parquet', `R2 Parquet object ${r2Key} is smaller than 12 bytes.`, 422);
    }
    const etag = options.ifMatch ?? head.etag;
    const asyncBuffer = {
      byteLength,
      slice: async (start: number, end?: number): Promise<ArrayBuffer> => {
        const s = Math.max(0, start);
        const e = end === undefined ? byteLength : Math.min(byteLength, end);
        const bytes = await this.store.getBytes(r2Key, {
          offset: s,
          length: Math.max(0, e - s),
          ifMatch: etag,
        });
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    };
    const metadata = await parquetMetadataAsync(asyncBuffer);
    const limit = Math.min(Math.max(1, Number(options.limit ?? 50)), 100);
    const rowStart = Math.max(0, Number(options.offset ?? 0));
    const rowEnd = Math.min(Number(metadata.num_rows), rowStart + limit);
    const rows = (await parquetReadObjects({
      file: asyncBuffer,
      metadata,
      compressors,
      columns: options.columns?.length ? options.columns : undefined,
      rowStart,
      rowEnd,
    })) as Record<string, unknown>[];
    const cols = options.columns?.length
      ? options.columns
      : rows[0]
        ? Object.keys(rows[0])
        : metadata.schema.slice(1).map((s) => s.name);
    return { columns: cols, rows, totalRows: Number(metadata.num_rows) };
  }

  async read(body: unknown): Promise<unknown> {
    if (!isObject(body) || typeof body.catalogId !== 'string') {
      throw new EdgeViewerError('invalid_request', 'Read request requires catalogId.', 400);
    }
    const snapshot = await this.snapshot(body.catalogId);
    const r2Key = typeof (body as any).r2Key === 'string' ? (body as any).r2Key : undefined;
    if (!r2Key) {
      throw new EdgeViewerError(
        'edge_representation_required',
        'Supply r2Key or bind an R2 Parquet representation to read rows on Cloudflare Edge.',
        422,
      );
    }
    return {
      catalogSha256: snapshot.identity.catalogSha256,
      ...(await this.readParquetObject(r2Key, {
        columns: Array.isArray((body as any).columns) ? ((body as any).columns as string[]) : undefined,
        limit: typeof (body as any).limit === 'number' ? (body as any).limit : 50,
        offset: typeof (body as any).offset === 'number' ? (body as any).offset : 0,
      })),
    };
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
