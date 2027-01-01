import type { Website } from '../domain/types';
import { activeCatalogReleaseId, representationFiles } from './read-binding';
import {
  federationBase,
  selectFederation,
  type FederationOntologyLoader,
  type Selection,
} from './selected-federation';
import type { ExtendedReadRequest } from './access';
import { prepareRowAction, readRowAction } from './row-action-read';
import { RowActionOutcome } from '../domain/row-actions';
import { catalogRouteMetadata } from './catalog-routes';
import { parseSearchRouting } from './search-routing';
import {
  disclosedDatasetColumns,
  enforceReadDisclosure,
  omitExactColumns,
  projectExactRowByFieldPaths,
} from './read-disclosure';
import {
  isValidConfiguredCollectionName,
  parseSearchSourceTarget,
  resolveEffectiveSearchSources,
  SOURCE_ID_RE,
} from '../domain/search-source';
import {
  isBrowserGraphOffer,
  isRowSearchUrl,
  readCatalogIndexOffers,
  type Offers,
} from '../lib/offers';
import type { Picks } from '../lib/screens/picks';
import { exactObjectField, isBinaryField, isObject, parseMetadata } from '../domain/exact';
import type {
  BrowserGraphOffer,
  Catalog,
  CatalogAudience,
  CatalogField,
  CatalogLock,
  CatalogReport,
  CatalogRepresentationMember,
  CatalogSnapshot,
  ExactBinding,
  ExactObject,
  PublishedList,
  ReadResult,
  SearchSourceMapTarget,
} from '../domain/types';
import type { RemoteFilterSpec, RemoteParquetShardInput } from './hyparquet-shards';
import { askRecipe, askSql } from './query-server';
import { rowsSql } from '../lib/engine/sql';
import { datasetKeyIndexes, queryRemoteRows } from './key-index';
import type {
  CatalogMetadata,
  CatalogReadOptions,
  RoutingDataset,
  RoutingSnapshot,
  SearchSnapshot,
  CatalogServicePort,
  CloudflareR2BucketLike,
  CloudflareServiceFetcherLike,
  CloudflareWorkerEnv,
  ObjectByteStorePort,
} from './ports';
import {
  checkedColumns,
  checkedFilters,
  checkedReadBinding,
  checkedSort,
  emptyReadResult,
  LIMITS,
  pageLimit,
  parsePointLookupInput,
  fittingRows,
  isHttpErrorLike,
  fittingSorted,
  resultBudget,
  rowsBudget,
  readBoundedBody,
  sha256HexWeb,
  TRANSPORT,
  ViewerError,
} from './shared';

import { Revalidation, awaitWithAbort, forBackgroundWork, type WaitUntil } from './revalidation';
import { getCloudflareWorkerEnv } from './runtime-target';

const ASSEMBLY_EXT = 'urn:ddk:catalog:assembly';
const OUTPUT_MANIFEST_EXT = 'urn:ddk:catalog:output-set';
const DDK_VIEWER_USER_AGENT = 'ddk-viewer/0.1';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
// Every catalog of a published list stays resident, and at least this many others, so that
// /api/ontology and cross-catalog search avoid thrash-evicting active catalogs. The byte limit still holds.
const EDGE_PARSED_CATALOGS = 6;
const EDGE_RETAINED_BYTES = 24 * 1024 * 1024;

function edgeReadDeadlineMs(): number {
  const raw = Number((globalThis as any).process?.env?.DDK_EDGE_READ_DEADLINE_MS);
  return Number.isFinite(raw) && raw >= 1000 ? Math.min(raw, 30_000) : 15_000;
}

/** How long a linked table is read here before the query server is asked. */
const LINK_READ_MS = 5_000;

/** The rows of a linked table as SQL, when every key is text. Other kinds of value keep to the exact reader. */
function linkedSql({ filters }: ExtendedReadRequest): string | undefined {
  if (
    !filters?.length ||
    !filters.every(({ op, value }) => op === 'eq' && typeof value === 'string')
  )
    return undefined;
  const conditions = filters.map(
    ({ column, value }) =>
      `"${column.replaceAll('"', '""')}" = '${String(value).replaceAll("'", "''")}'`,
  );
  return `SELECT * FROM linked WHERE ${conditions.join(' AND ')}`;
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
  catalogId?: string;
  prefix: string;
  lockSha256?: string;
  pointerKey?: string;
  publicBaseUrl?: string;
  navigationLabel?: string;
  website?: Website;
  navigationDescription?: string;
  audience?: CatalogAudience;
  searchCollection?: string;
  searchSourceMap?: Record<string, string | SearchSourceMapTarget>;
  /** The address of the catalog's own row search. */
  rowSearchUrl?: string;
  /** The address of the catalog's exact-key lookup index. */
  exactKeyUrl?: string;
  /** The address of the catalog's graph traversal index. */
  graphIndexUrl?: string;
  /** Optional HTTPS-only downloadable browser graph descriptor. */
  browserGraph?: BrowserGraphOffer;
  allowInsecureRemoteHttp?: boolean;
}

function normalizeSearchSourceMap(raw: unknown): Record<string, SearchSourceMapTarget> | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw) || Array.isArray(raw)) {
    throw new EdgeViewerError(
      'invalid_config',
      'Registration searchSourceMap must be an object.',
      500,
    );
  }
  const out: Record<string, SearchSourceMapTarget> = {};
  for (const [sourceId, target] of Object.entries(raw)) {
    if (!SOURCE_ID_RE.test(sourceId)) {
      throw new EdgeViewerError(
        'invalid_config',
        'searchSourceMap keys must be exact native source IDs.',
        500,
      );
    }
    const parsed = parseSearchSourceTarget(target);
    if (parsed) {
      out[sourceId] = parsed;
    } else {
      throw new EdgeViewerError(
        'invalid_config',
        `Invalid searchSourceMap entry for ${sourceId}.`,
        500,
      );
    }
  }
  return out;
}

function validateRegistrationConfig(
  reg: CloudflareCatalogRegistrationConfig,
): CloudflareCatalogRegistrationConfig {
  const id = typeof reg.id === 'string' ? reg.id.trim() : '';
  if (!id) {
    throw new EdgeViewerError(
      'invalid_config',
      'Catalog registration requires a non-empty id.',
      500,
    );
  }
  const lockSha256 =
    typeof reg.lockSha256 === 'string' && reg.lockSha256.trim() ? reg.lockSha256.trim() : undefined;
  const pointerKey =
    typeof reg.pointerKey === 'string' && reg.pointerKey.trim() ? reg.pointerKey.trim() : undefined;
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
  let searchCollection: string | undefined;
  if (reg.searchCollection !== undefined) {
    if (!isValidConfiguredCollectionName(reg.searchCollection)) {
      throw new EdgeViewerError(
        'invalid_config',
        `Catalog registration '${id}' has invalid searchCollection; must match /^[a-z][a-z0-9_-]{0,43}$/ and cannot be reserved ('all' or 'default'; omit searchCollection to target the default collection).`,
        500,
      );
    }
    searchCollection = reg.searchCollection;
  }
  if (
    reg.rowSearchUrl !== undefined &&
    (typeof reg.rowSearchUrl !== 'string' || !isRowSearchUrl(reg.rowSearchUrl))
  ) {
    throw new EdgeViewerError(
      'invalid_config',
      `Catalog registration '${id}' needs an https rowSearchUrl with a path.`,
      500,
    );
  }
  if (
    reg.exactKeyUrl !== undefined &&
    (typeof reg.exactKeyUrl !== 'string' || !isRowSearchUrl(reg.exactKeyUrl))
  ) {
    throw new EdgeViewerError(
      'invalid_config',
      `Catalog registration '${id}' needs an https exactKeyUrl with a path.`,
      500,
    );
  }
  if (
    reg.graphIndexUrl !== undefined &&
    (typeof reg.graphIndexUrl !== 'string' || !isRowSearchUrl(reg.graphIndexUrl))
  ) {
    throw new EdgeViewerError(
      'invalid_config',
      `Catalog registration '${id}' needs an https graphIndexUrl with a path.`,
      500,
    );
  }
  if (reg.browserGraph !== undefined && !isBrowserGraphOffer(reg.browserGraph)) {
    throw new EdgeViewerError(
      'invalid_config',
      `Catalog registration '${id}' browserGraph must use an https url, format, maxBytes, and optional sha256.`,
      500,
    );
  }
  return {
    ...reg,
    id,
    catalogId: typeof reg.catalogId === 'string' ? reg.catalogId.trim() || undefined : undefined,
    prefix: typeof reg.prefix === 'string' ? reg.prefix : '',
    lockSha256,
    pointerKey,
    publicBaseUrl,
    ...(searchCollection ? { searchCollection } : {}),
    searchSourceMap: normalizeSearchSourceMap(reg.searchSourceMap),
    ...(reg.allowInsecureRemoteHttp === true ? { allowInsecureRemoteHttp: true } : {}),
  };
}

function encodeObjectKeyPath(cleanKey: string): string {
  return cleanKey.replace(/%(?![0-9A-Fa-f]{2})|[?#\s]/g, (ch) => encodeURIComponent(ch));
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
    if (!key || !key.trim() || key.includes('\\') || key.includes('//')) {
      throw new EdgeViewerError('invalid_path', `Unsafe R2 object key: ${key}`, 400);
    }
    const k = key.replace(/^\/+/, '');
    if (!k || k.split('/').some((p) => !p || p === '..' || p === '.')) {
      throw new EdgeViewerError('invalid_path', `Unsafe R2 object key: ${key}`, 400);
    }
    return k;
  }

  objectKeyForUrl(rawUrl: string): string | undefined {
    if (!this.options.bucket || !this.options.publicBaseUrl) return undefined;
    try {
      const base = new URL(this.options.publicBaseUrl);
      if (base.search || base.hash) return undefined;
      const basePath = base.pathname.replace(/\/+$/, '') + '/';
      const target = new URL(rawUrl);
      if (target.search || target.hash || target.origin !== base.origin) return undefined;
      if (!target.pathname.startsWith(basePath)) return undefined;
      const rawRel = target.pathname.slice(basePath.length);
      if (!rawRel || rawRel.startsWith('/') || rawRel.includes('//') || rawRel.includes('\\'))
        return undefined;
      const decoded = decodeURIComponent(rawRel);
      if (
        decoded.includes('//') ||
        decoded.includes('\\') ||
        decoded.split('/').some((p) => !p || p === '.' || p === '..')
      ) {
        return undefined;
      }
      return this.cleanKey(rawRel);
    } catch {
      return undefined;
    }
  }

  async head(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ etag?: string; size?: number; contentType?: string }> {
    signal?.throwIfAborted();
    const clean = this.cleanKey(key);
    if (this.options.bucket) {
      const res = await awaitWithAbort(this.options.bucket.head(clean), signal);
      signal?.throwIfAborted();
      if (!res) throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
      return {
        etag: res.etag,
        size: res.size,
        contentType: res.httpMetadata?.contentType,
      };
    }
    if (!this.options.publicBaseUrl) {
      throw new EdgeViewerError(
        'r2_unconfigured',
        'Bind DDK_R2_BUCKET or set DDK_R2_PUBLIC_URL on Cloudflare.',
        503,
      );
    }
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const url = `${this.options.publicBaseUrl.replace(/\/+$/, '')}/${encodeObjectKeyPath(clean)}`;
    const resp = await fetchFn(url, {
      method: 'HEAD',
      headers: { 'user-agent': DDK_VIEWER_USER_AGENT },
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    });
    if (resp.status === 404)
      throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
    if (!resp.ok)
      throw new EdgeViewerError('storage_error', `R2 HEAD failed (${resp.status})`, 502);
    const len = resp.headers.get('content-length');
    return {
      etag: resp.headers.get('etag') ?? undefined,
      size: len ? Number(len) : undefined,
      contentType: resp.headers.get('content-type') ?? undefined,
    };
  }

  async getBytes(
    key: string,
    opts: {
      offset?: number;
      length?: number;
      ifMatch?: string;
      signal?: AbortSignal;
      maxBytes?: number;
    } = {},
  ): Promise<Uint8Array> {
    opts.signal?.throwIfAborted();
    const clean = this.cleanKey(key);
    if (this.options.bucket) {
      // Single atomic R2 operation: onlyIf.etagMatches rejects stale ETags without an extra head() round-trip
      const obj = await awaitWithAbort(
        this.options.bucket.get(clean, {
          ...(opts.offset !== undefined && opts.length !== undefined
            ? { range: { offset: opts.offset, length: opts.length } }
            : {}),
          ...(opts.ifMatch ? { onlyIf: { etagMatches: opts.ifMatch } } : {}),
        }),
        opts.signal,
      );
      if (!obj || typeof obj.arrayBuffer !== 'function') {
        throw new EdgeViewerError(
          opts.ifMatch ? 'upstream_mutated' : 'object_missing',
          opts.ifMatch
            ? `R2 object ${clean} failed ETag precondition.`
            : `R2 object not found: ${clean}`,
          opts.ifMatch ? 412 : 404,
        );
      }
      opts.signal?.throwIfAborted();
      if (opts.maxBytes !== undefined) {
        if (obj.body)
          return await awaitWithAbort(
            readBoundedBody(obj.body, opts.maxBytes, opts.signal),
            opts.signal,
          );
        if (!Number.isSafeInteger(obj.size) || obj.size > opts.maxBytes)
          throw new EdgeViewerError('file_budget', 'The R2 object exceeds its byte budget.', 413);
      }
      return new Uint8Array(await awaitWithAbort(obj.arrayBuffer(), opts.signal));
    }

    if (!this.options.publicBaseUrl) {
      throw new EdgeViewerError(
        'r2_unconfigured',
        'Bind DDK_R2_BUCKET or set DDK_R2_PUBLIC_URL on Cloudflare.',
        503,
      );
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
    const url = `${this.options.publicBaseUrl.replace(/\/+$/, '')}/${encodeObjectKeyPath(clean)}`;
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: opts.signal,
    });
    if (resp.status === 412) {
      throw new EdgeViewerError(
        'upstream_mutated',
        `R2 object ${clean} ETag precondition failed (412).`,
        412,
      );
    }
    if (resp.status === 404) {
      throw new EdgeViewerError('object_missing', `R2 object not found: ${clean}`, 404);
    }
    if (resp.status !== 200 && resp.status !== 206) {
      throw new EdgeViewerError('storage_error', `R2 GET failed with HTTP ${resp.status}.`, 502);
    }
    if (opts.maxBytes !== undefined) return readBoundedBody(resp.body, opts.maxBytes, opts.signal);
    return new Uint8Array(await resp.arrayBuffer());
  }
}

type Artifact = { remoteKey: string; sha256: string };
interface CatalogBundle {
  metadata: CatalogMetadata;
  snapshot?: CatalogSnapshot;
  report: Artifact;
  outputFiles: Map<string, { path: string; sha256: string; role: string }>;
  resolvedPrefix: string;
}

// Only completed values cross request boundaries. Each stage is charged once.
interface CachedRelease {
  sourceBytes: number;
  lock: Artifact;
  catalog?: Artifact;
  report?: Artifact;
  routing?: Artifact;
  search?: RoutingSnapshot;
  bundle?: CatalogBundle;
  resolvedPrefix: string;
  pointerManifestSha256?: string;
  pointerCheckedAt?: number;
}

const DEFAULT_SITE_ORIGIN = 'https://ddk.example';

type DefaultCacheLike = {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
};

function getDefaultEdgeCache(): DefaultCacheLike | undefined {
  const cachesObj = (globalThis as { caches?: unknown }).caches;
  if (!cachesObj || typeof cachesObj !== 'object') return undefined;
  const candidate = (cachesObj as { default?: unknown }).default;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const match = (candidate as { match?: unknown }).match;
  const put = (candidate as { put?: unknown }).put;
  if (typeof match !== 'function' || typeof put !== 'function') return undefined;
  return candidate as DefaultCacheLike;
}

function parseZoneHttpsOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase().endsWith('.internal')) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

async function resolveRoutingCacheOrigin(): Promise<string> {
  let workerEnv: unknown;
  try {
    workerEnv = await getCloudflareWorkerEnv();
  } catch {
    workerEnv = undefined;
  }
  const fromWorker =
    workerEnv && typeof workerEnv === 'object'
      ? parseZoneHttpsOrigin((workerEnv as { DDK_SITE_URL?: unknown }).DDK_SITE_URL)
      : undefined;
  if (fromWorker) return fromWorker;
  return parseZoneHttpsOrigin(globalThis.process?.env?.DDK_SITE_URL) ?? DEFAULT_SITE_ORIGIN;
}

const isRoutingName = (value: unknown): value is string =>
  typeof value === 'string' && !!value && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

function fallbackKeyNames(definition: CatalogField | undefined): string[] {
  const rowIdentities = (
    Array.isArray(definition?.customProperties) ? definition.customProperties : []
  ).filter((item) => item?.vendor === 'ddk' && item.property === 'rowIdentity');
  if (rowIdentities.length > 0) {
    return rowIdentities.length === 1 &&
      Array.isArray(rowIdentities[0]!.value) &&
      rowIdentities[0]!.value.every(
        (v: unknown): v is string => typeof v === 'string' && v.length > 0,
      )
      ? rowIdentities[0]!.value
      : [];
  }
  const flagged = (definition?.properties ?? []).filter((prop) => prop?.primaryKey === true);
  if (flagged.length === 0) return [];
  const positions = flagged.map((prop) => prop.primaryKeyPosition);
  if (
    flagged.length > 1 &&
    (!positions.every((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1) ||
      new Set(positions).size !== positions.length)
  )
    return [];
  return flagged
    .sort((a, b) => Number(a.primaryKeyPosition ?? 0) - Number(b.primaryKeyPosition ?? 0))
    .map((prop) => prop.name);
}

/** Projects a strict public, whole-column `ddk-search-routing-v1` document from verified catalog metadata. */
function projectSearchRouting(
  metadata: CatalogMetadata,
  reg: CloudflareCatalogRegistrationConfig,
  identity: { catalogSha256: string; lockSha256: string },
  load: RoutingSnapshot['fullSnapshot'],
): { raw: Uint8Array; search: RoutingSnapshot } | undefined {
  if (metadata.audience !== 'public' || reg.audience === 'local') return undefined;
  const rowSearchUrl = metadata.rowSearchUrl;
  if (
    !rowSearchUrl ||
    !rowSearchUrl.startsWith('https://') ||
    !isRowSearchUrl(rowSearchUrl) ||
    (reg.rowSearchUrl && reg.rowSearchUrl !== rowSearchUrl)
  )
    return undefined;
  const { catalog } = metadata;
  if (!isRoutingName(catalog.id) || !catalog.datasets.length) return undefined;
  if (reg.catalogId && reg.catalogId !== catalog.id) return undefined;
  const assembly = catalog.extensions?.[ASSEMBLY_EXT];
  if (!isObject(assembly) || !isObject(assembly.disclosedDefinitionPaths)) return undefined;

  const choice = catalog.currentSelection;
  const selected = new Set(
    (catalog.selections ?? [])
      .filter((s) => !choice || (s.authority === choice.authority && s.purpose === choice.purpose))
      .map((s) => s.release),
  );
  const releases = (catalog.releases ?? []).filter((r) =>
    selected.size > 0 ? selected.has(r.id) : r.membership === 'complete',
  );
  if (selected.size > 1 || ((catalog.releases?.length ?? 0) > 0 && releases.length !== 1)) {
    return undefined;
  }
  const members = releases.length === 1 ? new Set(releases[0]!.members) : undefined;
  const versionsByDataset = new Map<string, string[]>();
  for (const version of catalog.versions ?? []) {
    if (!members || members.has(version.id)) {
      const list = versionsByDataset.get(version.dataset) ?? [];
      list.push(version.id);
      versionsByDataset.set(version.dataset, list);
    }
  }

  // Match datasetKeyColumns() in index-match.ts: keep the first kind === 'key' identity in array order.
  const firstKeyByDataset = new Map<
    string,
    { index: number; ident: (typeof catalog.identities)[number] }
  >();
  const keyIdentities = catalog.identities ?? [];
  for (let i = 0; i < keyIdentities.length; i++) {
    const ident = keyIdentities[i]!;
    if (ident.kind !== 'key') continue;
    if (!firstKeyByDataset.has(ident.dataset)) {
      firstKeyByDataset.set(ident.dataset, { index: i, ident });
    }
  }

  const datasets: RoutingDataset[] = [];
  const seen = new Set<string>();
  for (const ds of catalog.datasets) {
    const dsRecord = ds as Record<string, unknown>;
    if (dsRecord.audience !== undefined && dsRecord.audience !== 'public') return undefined;
    if (!isRoutingName(ds.id) || !isRoutingName(ds.alias)) return undefined;
    if (seen.has(ds.alias) || seen.has(ds.id)) return undefined;
    seen.add(ds.alias);
    seen.add(ds.id);

    const versionIds: string[] = [];
    for (const ref of new Set([ds.alias, ds.id])) {
      const list = versionsByDataset.get(ref);
      if (list) versionIds.push(...list);
    }
    if (versionIds.length > 1 || (versionIds.length === 1 && !isRoutingName(versionIds[0]))) {
      return undefined;
    }

    const shownSet = disclosedDatasetColumns(metadata, ds.id, true);
    if (shownSet === undefined) return undefined;

    const definition = metadata.definitions?.[ds.alias];
    const props = definition?.properties;
    const propByName = new Map((props ?? []).map((prop) => [prop.name, prop]));
    const byAlias = firstKeyByDataset.get(ds.alias);
    const byId = firstKeyByDataset.get(ds.id);
    const ident =
      byAlias && byId
        ? byAlias.index <= byId.index
          ? byAlias.ident
          : byId.ident
        : (byAlias?.ident ?? byId?.ident);
    const keyFields = ident?.fields ?? [];
    const directKeys = keyFields.flatMap((field) => {
      const step = field.path.length === 1 ? field.path[0] : undefined;
      return step && 'field' in step && !(field as { virtual?: boolean }).virtual
        ? [step.field]
        : [];
    });
    const keys = keyFields.length > 0 ? directKeys : fallbackKeyNames(definition);

    const withheldSet = new Set<string>();
    for (const src of [
      dsRecord.withheldColumns,
      (definition as Record<string, unknown> | undefined)?.withheldColumns,
    ]) {
      if (src !== undefined && !Array.isArray(src)) return undefined;
      if (Array.isArray(src)) {
        for (const col of src) {
          if (!isRoutingName(col)) return undefined;
          withheldSet.add(col);
        }
      }
    }

    for (const col of shownSet) {
      if (!isRoutingName(col)) return undefined;
    }
    const keysValid =
      (keyFields.length === 0 || keys.length === keyFields.length) &&
      keys.every((col) => shownSet.has(col) && isRoutingName(col));
    const shown = keysValid ? [...shownSet].sort() : [];
    const finalShownSet = new Set(shown);
    for (const col of shownSet) {
      if (!finalShownSet.has(col)) withheldSet.add(col);
    }
    for (const prop of props ?? []) {
      if (!finalShownSet.has(prop.name)) {
        if (!isRoutingName(prop.name)) return undefined;
        withheldSet.add(prop.name);
      }
    }
    const withheld = [...withheldSet].filter((col) => !finalShownSet.has(col)).sort();
    const rowKeys = shown.length > 0 ? keys : [];
    const binaryKeyColumns =
      shown.length > 0
        ? rowKeys.filter((col) => {
            const prop = propByName.get(col);
            const identField = keyFields.find(
              (f) => f.path.length === 1 && 'field' in f.path[0]! && f.path[0].field === col,
            );
            return (
              (prop ? isBinaryField(prop) : false) ||
              (identField ? isBinaryField(identField) : false)
            );
          })
        : [];
    const disclosure: RoutingDataset['disclosure'] =
      shown.length === 0
        ? 'withheld'
        : withheld.length > 0 || dsRecord.disclosure === 'partial'
          ? 'partial'
          : 'disclosed';
    datasets.push({
      id: ds.id,
      alias: ds.alias,
      versionId: versionIds.length === 1 ? versionIds[0]! : null,
      keyColumns: rowKeys,
      ...(binaryKeyColumns.length > 0 ? { binaryKeyColumns } : {}),
      disclosure,
      disclosedColumns: shown,
      withheldColumns: withheld,
    });
  }

  const rawTitle = (catalog as { title?: unknown }).title ?? catalog.project?.id ?? catalog.id;
  const doc = {
    schema_version: 'ddk-search-routing-v1',
    audience: 'public',
    catalogSha256: identity.catalogSha256,
    catalogId: catalog.id,
    ...(isRoutingName(rawTitle) ? { title: rawTitle } : {}),
    rowSearchUrl,
    datasets,
  };
  const raw = new TextEncoder().encode(JSON.stringify(doc));
  if (raw.byteLength >= LIMITS.projectedSearchRoutingBytes) return undefined;
  try {
    return {
      raw,
      search: parseSearchRouting(doc, reg, identity, load, {
        allowInternalRowSearchUrl: true,
        allowUnversionedDatasets: true,
      }),
    };
  } catch {
    return undefined;
  }
}

const undescribed = 'This catalog doesn’t say what it holds. Look for a subject in its tables.';

export class CloudflareEdgeCatalogService implements CatalogServicePort {
  private readonly federationRefresh = new Revalidation<CloudflareEdgeCatalogService>();
  private readonly releaseRefresh = new Revalidation<CachedRelease>();
  private readonly root = this;
  private active?: { service: CloudflareEdgeCatalogService; checked: number };
  private readonly registrations = new Map<string, CloudflareCatalogRegistrationConfig>();
  private readonly perOriginStores = new Map<string, ObjectByteStorePort>();
  private readonly cache = new Map<string, CachedRelease>();
  // One verified canonical ID per configured registration (bounded by LIMITS.files).
  private readonly canonicalCatalogIds = new Map<string, string>();

  constructor(
    private readonly store: ObjectByteStorePort,
    registrations: readonly CloudflareCatalogRegistrationConfig[],
    private readonly defaultAudience: CatalogAudience = 'public',
    private readonly searchConfigured: boolean = false,
    private readonly fetchImpl?: typeof fetch,
    private readonly pointerTtlMs: number = 0,
    private readonly selection?: Selection,
    private readonly queryServer?: CloudflareServiceFetcherLike,
    /** The published list the public catalogs come from. */
    private readonly federationUrl?: string,
    private readonly waitUntil?: WaitUntil,
  ) {
    if (federationUrl) federationBase(federationUrl);
    if (registrations.length > LIMITS.files)
      throw new EdgeViewerError(
        'invalid_config',
        'Catalog registrations exceed the discovery budget.',
        500,
      );
    for (const rawReg of registrations) {
      const reg = validateRegistrationConfig(rawReg);
      this.registrations.set(reg.id, reg);
    }
  }

  // Keep a single verified release for the lifetime of a request, including
  // nested row actions. A new selection gets a separate parsed catalog cache.
  async forRequest(waitUntil = this.waitUntil): Promise<CloudflareEdgeCatalogService> {
    if (this.selection || this.defaultAudience !== 'public' || !this.federationUrl)
      return forBackgroundWork(this, waitUntil);
    const last = this.active;
    const url = this.federationUrl;
    const selected = await this.federationRefresh.read(
      url,
      last?.service,
      last?.checked,
      this.pointerTtlMs,
      () => this.refreshFederation(url),
      waitUntil,
    );
    return forBackgroundWork(selected, waitUntil);
  }

  private async refreshFederation(url: string): Promise<CloudflareEdgeCatalogService> {
    const last = this.active;
    const baseFetch = this.fetchImpl ?? fetch;
    const cacheStorage = getDefaultEdgeCache();
    const cachedOrigin = cacheStorage ? await resolveRoutingCacheOrigin() : undefined;
    const fastJsonHits = new Set<string>();
    const cacheHits = new Set<string>();
    const nonCacheableShas = new Set<string>();
    const cachedFetch: typeof fetch =
      cacheStorage && cachedOrigin
        ? async (input, init) => {
            const reqUrl =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const immMatch =
              /\/releases\/([a-f0-9]{64})\/federation\.json$|\/objects\/([a-f0-9]{64})\/record-graph\.json$/.exec(
                reqUrl,
              );
            if (!immMatch || (init?.method && init.method.toUpperCase() !== 'GET')) {
              return baseFetch(input, init);
            }
            const expectedSha = immMatch[1] ?? immMatch[2]!;
            const namespace = immMatch[1] ? 'federation-v1' : 'federation-object-v1';
            const cacheKey = `${cachedOrigin}/_ddk-cache/${namespace}/${expectedSha}`;
            try {
              const hit = await cacheStorage.match(cacheKey);
              if (hit && hit.status === 200 && !hit.headers.has('content-range')) {
                cacheHits.add(expectedSha);
                if (hit.headers.get('x-ddk-json-fast') === '1') fastJsonHits.add(expectedSha);
                return hit;
              }
              if (hit) await hit.body?.cancel().catch(() => {});
            } catch {
              // Fall through to origin fetch.
            }
            const res = await baseFetch(input, init);
            if (res.status !== 200 || res.headers.has('content-range')) {
              nonCacheableShas.add(expectedSha);
            }
            return res;
          }
        : baseFetch;
    const store = new CloudflareR2ObjectStore({
      publicBaseUrl: new URL(url).origin,
      fetchImpl: cachedFetch,
    });
    const toCache: Array<{
      kind: 'federation' | 'record-graph';
      sha256: string;
      bytes: Uint8Array;
      fastJsonSafe: boolean;
    }> = [];
    try {
      const selected = await selectFederation(store, url, last?.service.selection, {
        canUseFastJson: (sha256) => fastJsonHits.has(sha256),
        onVerifiedJson: (entry) => {
          const needsUpgrade = entry.fastJsonSafe && !fastJsonHits.has(entry.sha256);
          if (
            cacheStorage &&
            cachedOrigin &&
            (!cacheHits.has(entry.sha256) || needsUpgrade) &&
            !nonCacheableShas.has(entry.sha256) &&
            entry.bytes.byteLength > 0 &&
            entry.bytes.byteLength <= LIMITS.fileBytes
          ) {
            toCache.push(entry);
          }
        },
      });
      if (cacheStorage && cachedOrigin && toCache.length > 0) {
        const write = Promise.all(
          toCache.map(async (entry) => {
            const namespace =
              entry.kind === 'federation' ? 'federation-v1' : 'federation-object-v1';
            const cacheKey = `${cachedOrigin}/_ddk-cache/${namespace}/${entry.sha256}`;
            const headers: Record<string, string> = {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'public, max-age=31536000, immutable',
              ...(entry.fastJsonSafe ? { 'x-ddk-json-fast': '1' } : {}),
            };
            try {
              await cacheStorage.put(
                cacheKey,
                new Response(entry.bytes as unknown as BodyInit, { headers }),
              );
            } catch {
              // Best-effort edge cache write.
            }
          }),
        );
        if (this.waitUntil) this.waitUntil(write);
        else await write;
      }
      const service =
        last?.service.selection === selected
          ? last.service
          : new CloudflareEdgeCatalogService(
              this.store,
              this.registrationsWith(selected),
              this.defaultAudience,
              this.searchConfigured,
              this.fetchImpl,
              this.pointerTtlMs,
              selected,
              this.queryServer,
              this.federationUrl,
            );
      if (this.active === last) this.active = { service, checked: Date.now() };
      return service;
    } catch (error) {
      // Zero TTL is the legacy synchronous rotation mode.
      if (!last || this.pointerTtlMs || Date.now() - last.checked >= LIMITS.maxStaleMs) throw error;
      console.warn(
        'DDK federation refresh failed, retaining verified release',
        last.service.selection?.digest,
      );
      return last.service;
    }
  }

  /**
   * Every catalog on the published list, then the ones only this site was given. The list decides what a catalog is
   * called and where it is. A setting for a listed catalog adds what the list doesn't say: its row search and a description.
   */
  private registrationsWith({
    members,
    offers,
    websites,
  }: Selection): CloudflareCatalogRegistrationConfig[] {
    const listed = [...members].map(([id, { pin, title, current }]) => {
      const own = this.registrations.get(id);
      const here = own && (!own.catalogId || own.catalogId === pin.id) ? own : undefined;
      const website = websites.get(id);
      return {
        id,
        catalogId: pin.id,
        prefix: '',
        publicBaseUrl: current.origin,
        pointerKey: current.pathname.slice(1),
        audience: 'public' as const,
        navigationLabel: title,
        ...(website ? { website } : {}),
        ...(here?.navigationDescription
          ? { navigationDescription: here.navigationDescription }
          : {}),
        ...(here?.searchCollection ? { searchCollection: here.searchCollection } : {}),
        ...(here?.searchSourceMap ? { searchSourceMap: here.searchSourceMap } : {}),
        rowSearchUrl:
          here?.rowSearchUrl ?? offers.rowSearch.find(({ catalog }) => catalog === id)?.url,
        exactKeyUrl:
          here?.exactKeyUrl ?? offers.exactKeyIndex.find(({ catalog }) => catalog === id)?.url,
        graphIndexUrl:
          here?.graphIndexUrl ?? offers.graphIndex.find(({ catalog }) => catalog === id)?.url,
        browserGraph:
          here?.browserGraph ?? offers.browserGraph.find(({ catalog }) => catalog === id),
      };
    });
    return [...listed, ...[...this.registrations.values()].filter(({ id }) => !members.has(id))];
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

  verifiedCatalogId(id: string): string | undefined {
    return this.canonicalCatalogIds.get(id);
  }

  ontologySlices(): FederationOntologyLoader | undefined {
    return this.selection?.ontology;
  }

  picks(): Picks | undefined {
    return this.selection?.picks;
  }

  offers(): Offers | undefined {
    return this.selection?.offers;
  }

  hasRowSearch(): boolean {
    return (
      [...this.registrations.values()].some(({ rowSearchUrl }) => rowSearchUrl) ||
      [...this.cache.values()].some(({ search, bundle }) => search || bundle?.metadata.rowSearchUrl)
    );
  }

  hasExactKeyIndex(): boolean {
    return (
      [...this.registrations.values()].some(({ exactKeyUrl }) => exactKeyUrl) ||
      [...this.cache.values()].some(({ bundle }) => bundle?.metadata.exactKeyUrl)
    );
  }

  hasGraphIndex(): boolean {
    return (
      [...this.registrations.values()].some(({ graphIndexUrl }) => graphIndexUrl) ||
      [...this.cache.values()].some(({ bundle }) => bundle?.metadata.graphIndexUrl)
    );
  }

  isFederated(): boolean {
    return Boolean(this.selection || (this.defaultAudience === 'public' && this.federationUrl));
  }

  async list(
    signal?: AbortSignal,
  ): Promise<{ catalogs: any[]; unavailable: any[]; federation?: PublishedList }> {
    signal?.throwIfAborted();
    const catalogs = [...this.registrations.values()]
      .filter((reg) => !(this.defaultAudience === 'public' && reg.audience === 'local'))
      .map((reg) => {
        const cached = this.cache.get(reg.id)?.bundle?.snapshot;
        const catalogId = this.canonicalCatalogIds.get(reg.id) ?? reg.catalogId;
        const configuredSearchHint = Boolean(
          reg.rowSearchUrl ||
          (this.searchConfigured &&
            reg.searchSourceMap &&
            Object.keys(reg.searchSourceMap).length > 0),
        );
        const exactKeyUrl = cached?.exactKeyUrl ?? reg.exactKeyUrl;
        const graphIndexUrl = cached?.graphIndexUrl ?? reg.graphIndexUrl;
        const browserGraph = cached?.browserGraph ?? reg.browserGraph;
        return {
          id: reg.id,
          ...(catalogId ? { catalogId } : {}),
          title: cached?.title ?? reg.navigationLabel ?? reg.id,
          description:
            cached?.description ??
            reg.navigationDescription ??
            reg.website?.description ??
            undescribed,
          ...(reg.website ? { website: reg.website } : {}),
          mode: 'application' as const,
          audience: cached?.audience ?? reg.audience ?? this.defaultAudience,
          admission: cached ? ('admitted' as const) : ('not_loaded' as const),
          ...(reg.searchCollection ? { searchCollection: reg.searchCollection } : {}),
          ...(exactKeyUrl ? { exactKeyUrl } : {}),
          ...(graphIndexUrl ? { graphIndexUrl } : {}),
          ...(browserGraph ? { browserGraph } : {}),
          ...(cached
            ? catalogRouteMetadata(cached)
            : configuredSearchHint || exactKeyUrl || graphIndexUrl
              ? {
                  capabilities: {
                    ...(configuredSearchHint ? { search: true } : {}),
                    ...(exactKeyUrl ? { exactResolve: true } : {}),
                    ...(graphIndexUrl ? { graph: true } : {}),
                  },
                }
              : {}),
        };
      });
    return {
      catalogs,
      unavailable: [],
      ...(this.selection ? { federation: this.selection.list } : {}),
    };
  }

  private async loadPinnedKey<T>(
    store: ObjectByteStorePort,
    key: string,
    expectedSha256: string,
    signal?: AbortSignal,
    maxBytes = LIMITS.fileBytes,
  ): Promise<{ document: T; sourceBytes: number }> {
    signal?.throwIfAborted();
    const parse = (bytes: Uint8Array) => ({
      document: parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T,
      sourceBytes: bytes.byteLength,
    });
    if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256))
      throw new EdgeViewerError('digest_mismatch', 'The artifact needs a valid SHA-256 pin.', 409);
    const cacheStorage = (globalThis as any).caches?.default;
    const cacheOrigin = cacheStorage ? await resolveRoutingCacheOrigin() : undefined;
    const cacheUrl = cacheOrigin
      ? `${cacheOrigin}/_ddk-cache/pinned-v1/${expectedSha256}`
      : undefined;
    if (cacheStorage && cacheUrl) {
      try {
        const hit = await cacheStorage.match(cacheUrl);
        // This private content-addressed namespace has one writer, below. Only
        // complete origin bodies that matched their digest can be cache hits.
        if (hit?.status === 200 && !hit.headers.has('content-range'))
          return parse(await readBoundedBody(hit.body, maxBytes, signal));
      } catch (error) {
        signal?.throwIfAborted();
        if (isHttpErrorLike(error) && error.code === 'file_budget') throw error;
        // Ignore Cache API availability errors in non-Worker runtimes.
      }
    }

    const cleanKey = key.replace(/^\/+/, '');
    const bytes = await store.getBytes(cleanKey, { signal, maxBytes });
    signal?.throwIfAborted();
    if (bytes.byteLength > maxBytes)
      throw new EdgeViewerError('file_budget', 'The artifact exceeds its byte budget.', 413);
    const actual = await sha256HexWeb(bytes);
    if (actual !== expectedSha256) {
      throw new EdgeViewerError(
        'digest_mismatch',
        `R2 artifact ${cleanKey} SHA-256 mismatch against lock pin.`,
        409,
      );
    }
    if (cacheStorage && cacheUrl) {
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
    signal?.throwIfAborted();
    return parse(bytes);
  }

  private async resolveRelease(
    id: string,
    pinnedCatalogSha256?: string,
    signal?: AbortSignal,
  ): Promise<CachedRelease> {
    signal?.throwIfAborted();
    const reg = this.registrations.get(id);
    if (!reg) throw new EdgeViewerError('unknown_catalog', `Unknown catalog ${id}`, 404);
    const store = this.storeFor(reg);
    const existing = this.cache.get(id);
    if (
      pinnedCatalogSha256 &&
      existing &&
      existing.bundle?.metadata.identity.catalogSha256 === pinnedCatalogSha256
    ) {
      this.cache.delete(id);
      this.cache.set(id, existing);
      return existing;
    }

    if (reg.pointerKey && !this.selection?.members.has(id) && existing?.pointerManifestSha256) {
      this.cache.delete(id);
      this.cache.set(id, existing);
      return this.releaseRefresh.read(
        id,
        existing,
        existing.pointerCheckedAt,
        this.pointerTtlMs,
        async (background, requestSignal) => {
          const fresh = await this.readRelease(id, reg, store, existing, requestSignal);
          // A new manifest alone cannot replace a verified snapshot. Admit the corresponding bytes first.
          if (background && fresh !== existing) {
            if (existing.search) await this.readSearch(id, fresh, undefined, false);
            if (existing.bundle?.snapshot) await this.hydrateBundle(id, fresh, undefined, false);
            else if (existing.bundle) await this.loadCatalog(id, fresh, undefined, false);
            if (this.cache.get(id) === existing) this.retain(id, fresh);
          }
          return fresh;
        },
        this.waitUntil,
        signal,
      );
    }
    return this.readRelease(id, reg, store, existing, signal);
  }

  private async readRelease(
    id: string,
    reg: CloudflareCatalogRegistrationConfig,
    store: ObjectByteStorePort,
    existing?: CachedRelease,
    signal?: AbortSignal,
  ): Promise<CachedRelease> {
    let resolvedPrefix = reg.prefix;
    let lockKey = this.resolveKey(resolvedPrefix, 'catalog.lock.json');
    let effectiveLockSha = reg.lockSha256;
    let pointerManifestSha256: string | undefined;
    const manifestArtifacts = new Map<string, Artifact>();

    let pointerCheckedAt: number | undefined;
    const member = this.selection?.members.get(id);
    if (member) {
      if (existing) return existing;
      resolvedPrefix = member.prefix;
      lockKey = this.resolveKey(resolvedPrefix, 'catalog.lock.json');
      effectiveLockSha = member.pin.lockSha256;
      manifestArtifacts.set('catalog.ddk.json', {
        remoteKey: this.resolveKey(resolvedPrefix, 'catalog.ddk.json'),
        sha256: member.catalogSha256,
      });
      if (member.routing) {
        manifestArtifacts.set('search-routing.json', {
          remoteKey: member.routing.remoteKey,
          sha256: member.routing.sha256,
        });
      }
    } else if (reg.pointerKey) {
      const pointerBytes = await store.getBytes(reg.pointerKey, {
        signal,
        maxBytes: LIMITS.lockBytes,
      });
      pointerCheckedAt = Date.now();
      const pointer = parseMetadata(
        new TextDecoder('utf-8', { fatal: true }).decode(pointerBytes),
      ) as Record<string, any>;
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
      const cached = this.cache.get(id);
      if (cached && cached.pointerManifestSha256 === pointerManifestSha256) {
        cached.pointerCheckedAt = pointerCheckedAt;
        this.cache.delete(id);
        this.cache.set(id, cached);
        return cached;
      }

      const { document: manifest } = await this.loadPinnedKey<Record<string, any>>(
        store,
        releaseManifest.remote_key.trim(),
        pointerManifestSha256,
        signal,
      );
      if (
        !isObject(manifest) ||
        !Array.isArray(manifest.catalog_artifacts) ||
        manifest.catalog_artifacts.length > LIMITS.files
      ) {
        throw new EdgeViewerError(
          'invalid_manifest',
          `Release manifest ${releaseManifest.remote_key} is missing catalog_artifacts.`,
          409,
        );
      }
      for (const art of manifest.catalog_artifacts) {
        if (isObject(art) && typeof art.name === 'string' && manifestArtifacts.has(art.name))
          throw new EdgeViewerError('invalid_manifest', 'Duplicate catalog artifact name.', 409);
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
        } else if (
          isObject(art) &&
          ['catalog.ddk.json', 'catalog.report.json', 'search-routing.json'].includes(art.name)
        ) {
          throw new EdgeViewerError(
            'invalid_manifest',
            'A catalog artifact is missing its key or SHA-256 pin.',
            409,
          );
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

    return {
      sourceBytes: 0,
      lock: { remoteKey: lockKey, sha256: effectiveLockSha },
      catalog: manifestArtifacts.get('catalog.ddk.json'),
      report: manifestArtifacts.get('catalog.report.json'),
      routing: manifestArtifacts.get('search-routing.json'),
      resolvedPrefix,
      pointerManifestSha256,
      pointerCheckedAt,
    };
  }

  private async loadCatalog(
    id: string,
    release: CachedRelease,
    signal?: AbortSignal,
    admit = true,
  ): Promise<CatalogBundle> {
    if (release.bundle) return release.bundle;
    const reg = this.registrations.get(id)!;
    const store = this.storeFor(reg);
    const member = this.selection?.members.get(id);
    const { resolvedPrefix, catalog: catArt, report: repArt } = release;
    const { remoteKey: lockKey, sha256: effectiveLockSha } = release.lock;
    const lockPromise = this.loadPinnedKey<CatalogLock>(
      store,
      lockKey,
      effectiveLockSha,
      signal,
      LIMITS.lockBytes,
    );
    const prefetchedCatalogPromise = catArt
      ? this.loadPinnedKey<Catalog>(store, catArt.remoteKey, catArt.sha256, signal)
      : undefined;
    // Lock validation can fail before the concurrent catalog read finishes.
    prefetchedCatalogPromise?.catch(() => {});

    const { document: lock, sourceBytes: lockBytes } = await lockPromise;
    const manifestRows = (lock.extensions?.[OUTPUT_MANIFEST_EXT] ?? []) as Array<{
      path: string;
      sha256: string;
      role: string;
    }>;
    if (!Array.isArray(manifestRows) || manifestRows.length > LIMITS.files)
      throw new EdgeViewerError(
        'invalid_inventory',
        'Catalog lock inventory exceeds its file budget.',
        409,
      );
    const outputFiles = new Map<string, { path: string; sha256: string; role: string }>();
    for (const row of manifestRows) {
      if (!row || typeof row.path !== 'string' || outputFiles.has(row.path))
        throw new EdgeViewerError('invalid_inventory', 'The lock must name each output once.', 409);
      outputFiles.set(row.path, row);
    }
    const catPin = outputFiles.get('catalog.ddk.json');
    const repPin = outputFiles.get('catalog.report.json');
    if (
      !catPin ||
      !repPin ||
      typeof catPin.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(catPin.sha256) ||
      typeof repPin.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(repPin.sha256)
    ) {
      throw new EdgeViewerError(
        'invalid_catalog',
        'Catalog lock is missing catalog.ddk.json or catalog.report.json pin.',
        409,
      );
    }

    if (catArt && catArt.sha256 !== catPin.sha256) {
      throw new EdgeViewerError(
        'digest_mismatch',
        'catalog.ddk.json SHA-256 differs between release manifest and lock.',
        409,
      );
    }
    if (repArt && repArt.sha256 !== repPin.sha256) {
      throw new EdgeViewerError(
        'digest_mismatch',
        'catalog.report.json SHA-256 differs between release manifest and lock.',
        409,
      );
    }

    const { document: catalog, sourceBytes: catalogBytes } = await (prefetchedCatalogPromise ??
      this.loadPinnedKey<Catalog>(
        store,
        this.resolveKey(resolvedPrefix, 'catalog.ddk.json'),
        catPin.sha256,
        signal,
      ));
    const regAudience = reg.audience ?? this.defaultAudience;
    const lockAudience = (lock as any)?.catalogOptions?.audience;
    if (lockAudience && lockAudience !== catalog.audience) {
      throw new EdgeViewerError(
        'audience_refused',
        'The catalog audience differs from its pinned lock.',
        403,
      );
    }
    if (
      (this.defaultAudience === 'public' || regAudience === 'public') &&
      catalog.audience !== 'public'
    ) {
      throw new EdgeViewerError(
        'audience_refused',
        `Catalog '${id}' has audience '${catalog.audience}' and cannot be served in public mode.`,
        403,
      );
    }
    const ext = (catalog.extensions ?? {}) as Record<string, any>;
    const sourceGaps = ext['urn:ddk:source-gaps'];
    const availabilitySummaries = ext['urn:ddk:availability'];
    const searchSourceMap = normalizeSearchSourceMap(reg.searchSourceMap);
    const hasOwnSearchMap =
      resolveEffectiveSearchSources({ catalog, searchSourceMap }, catalog.audience).targets.size >
      0;
    const catalogOffers = readCatalogIndexOffers(catalog, reg.id);
    const effectiveRowSearchUrl = reg.rowSearchUrl ?? catalogOffers.rowSearch?.url;
    const effectiveExactKeyUrl = reg.exactKeyUrl ?? catalogOffers.exactKeyIndex?.url;
    const effectiveGraphIndexUrl = reg.graphIndexUrl ?? catalogOffers.graphIndex?.url;
    const effectiveBrowserGraph = reg.browserGraph ?? catalogOffers.browserGraph;
    const searchEnabled = Boolean(
      effectiveRowSearchUrl || (this.searchConfigured && hasOwnSearchMap),
    );

    const snapshot: CatalogMetadata = {
      id: reg.id,
      catalogId: catalog.id,
      title: reg.navigationLabel ?? catalog.project.id,
      description: reg.navigationDescription ?? reg.website?.description ?? undescribed,
      ...(reg.website ? { website: reg.website } : {}),
      mode: 'application',
      audience: catalog.audience,
      catalog,
      lock,
      identity: {
        catalogSha256: catPin.sha256,
        reportSha256: repPin.sha256,
        lockSha256: effectiveLockSha,
      },
      capabilities: {
        read: true,
        structuredRead: true,
        query: false,
        inBrowser: true,
        ...(this.queryServer ? { assistantSql: true } : {}),
        search: searchEnabled,
        ...(effectiveExactKeyUrl ? { exactResolve: true } : {}),
        ...(effectiveGraphIndexUrl ? { graph: true } : {}),
        rowAction: true,
        rowActionKinds: ['inspect_row', 'follow_relationship'],
      },
      definitions: (ext[ASSEMBLY_EXT]?.datasetDefinitions ?? {}) as Record<string, CatalogField>,
      ...(reg.searchCollection ? { searchCollection: reg.searchCollection } : {}),
      ...(searchSourceMap ? { searchSourceMap } : {}),
      ...(effectiveRowSearchUrl ? { rowSearchUrl: effectiveRowSearchUrl } : {}),
      ...(effectiveExactKeyUrl ? { exactKeyUrl: effectiveExactKeyUrl } : {}),
      ...(effectiveGraphIndexUrl ? { graphIndexUrl: effectiveGraphIndexUrl } : {}),
      ...(effectiveBrowserGraph ? { browserGraph: effectiveBrowserGraph } : {}),
      ...(sourceGaps ? { sourceGaps } : {}),
      ...(availabilitySummaries ? { availabilitySummaries } : {}),
    };

    if (member && this.selection) {
      if (member.pin.id !== catalog.id || member.releaseId !== activeCatalogReleaseId(snapshot))
        throw new EdgeViewerError(
          'catalog_mismatch',
          'The selected federation member differs from its catalog.',
          409,
        );
      snapshot.federation = {
        digest: this.selection.digest,
        pin: member.pin,
        links: this.selection.links,
        list: this.selection.list,
      };
      const search = this.selection.offers.rowSearch.find(({ catalog }) => catalog === reg.id);
      if (search?.tables && search.url === effectiveRowSearchUrl) {
        snapshot.rowSearchTables = search.tables;
      }
      const offer = this.selection.offers.graphIndex.find(({ catalog }) => catalog === reg.id);
      if (offer?.hasExtMeta && offer.url === effectiveGraphIndexUrl) {
        snapshot.graphIndexHasExtMeta = true;
      }
    }
    if (release.bundle) return release.bundle;
    release.bundle = {
      metadata: snapshot,
      outputFiles,
      resolvedPrefix,
      report: repArt ?? {
        remoteKey: this.resolveKey(resolvedPrefix, 'catalog.report.json'),
        sha256: repPin.sha256,
      },
    };
    release.sourceBytes += lockBytes + catalogBytes;
    if (admit) this.retain(id, release);
    return release.bundle;
  }

  private retain(id: string, release: CachedRelease) {
    // A delayed hydration must not roll the cache back after a pointer rotation.
    const current = this.cache.get(id);
    if (
      current &&
      current !== release &&
      current.pointerCheckedAt !== undefined &&
      release.pointerCheckedAt !== undefined &&
      current.pointerCheckedAt > release.pointerCheckedAt
    )
      return;
    this.cache.delete(id);
    let retainedBytes = release.sourceBytes;
    for (const cached of this.cache.values()) retainedBytes += cached.sourceBytes;
    for (const [oldestKey, oldest] of this.cache) {
      if (
        this.cache.size < Math.max(EDGE_PARSED_CATALOGS, this.selection?.members.size ?? 0) &&
        retainedBytes <= EDGE_RETAINED_BYTES
      )
        break;
      this.cache.delete(oldestKey);
      retainedBytes -= oldest.sourceBytes;
    }
    this.cache.set(id, release);
    if (release.bundle) this.canonicalCatalogIds.set(id, release.bundle.metadata.catalog.id);
  }

  async searchSnapshot(id: string, signal?: AbortSignal): Promise<SearchSnapshot> {
    const release = await this.resolveRelease(id, undefined, signal);
    return this.readSearch(id, release, signal);
  }

  private async readOrProjectSearchRouting(
    id: string,
    release: CachedRelease,
    signal?: AbortSignal,
    admit = true,
  ): Promise<SearchSnapshot> {
    if (release.bundle) return release.bundle.metadata;
    if (release.search) return release.search;
    const reg = this.registrations.get(id)!;
    const cacheStorage = getDefaultEdgeCache();
    const canCache =
      Boolean(cacheStorage) &&
      (!this.searchConfigured || Boolean(reg.rowSearchUrl)) &&
      this.defaultAudience === 'public' &&
      reg.audience !== 'local' &&
      Boolean(release.catalog?.sha256) &&
      SHA256_HEX_RE.test(release.catalog!.sha256) &&
      SHA256_HEX_RE.test(release.lock.sha256);
    if (!canCache || !cacheStorage) {
      return (await this.loadCatalog(id, release, signal, admit)).metadata;
    }

    const identity = {
      catalogSha256: release.catalog!.sha256,
      lockSha256: release.lock.sha256,
    };
    const regHash = await sha256HexWeb(
      new TextEncoder().encode(
        JSON.stringify({
          id: reg.id,
          catalogId: reg.catalogId ?? null,
          navigationLabel: reg.navigationLabel ?? null,
          audience: reg.audience ?? this.defaultAudience,
          rowSearchUrl: reg.rowSearchUrl ?? null,
          graphIndexUrl: reg.graphIndexUrl ?? null,
          releaseId: this.selection?.members.get(id)?.releaseId ?? null,
        }),
      ),
    );
    const siteOrigin = await resolveRoutingCacheOrigin();
    const cacheUrl = `${siteOrigin}/_ddk-cache/search-routing-v1/${identity.lockSha256}/${identity.catalogSha256}/${regHash}`;
    const root = this.root;
    const loadFull: RoutingSnapshot['fullSnapshot'] = (caller) => root.snapshot(id, caller);

    let hit: Response | undefined;
    try {
      hit = await cacheStorage.match(cacheUrl);
      if (hit) {
        if (hit.status !== 200 || hit.headers.has('content-range')) {
          await hit.body?.cancel().catch(() => {});
        } else {
          const bytes = await readBoundedBody(hit.body, LIMITS.projectedSearchRoutingBytes, signal);
          if (bytes.byteLength < LIMITS.projectedSearchRoutingBytes) {
            const doc = parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            const search = parseSearchRouting(doc, reg, identity, loadFull, {
              allowInternalRowSearchUrl: true,
              allowUnversionedDatasets: true,
            });
            if (release.search) return release.search;
            release.search = search;
            release.sourceBytes += bytes.byteLength;
            if (admit) this.retain(id, release);
            return search;
          }
          await hit.body?.cancel().catch(() => {});
        }
      }
    } catch {
      if (hit && !hit.bodyUsed) await hit.body?.cancel().catch(() => {});
      signal?.throwIfAborted();
      // Fall through cleanly on corrupt, invalid, or unavailable cached routing projections.
    }

    const bundle = await this.loadCatalog(id, release, signal, admit);
    const projected = projectSearchRouting(bundle.metadata, reg, identity, loadFull);
    if (projected) {
      if (!release.search) release.search = projected.search;
      const write = Promise.resolve()
        .then(() =>
          cacheStorage.put(
            cacheUrl,
            new Response(projected.raw as unknown as BodyInit, {
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'public, max-age=31536000, immutable',
              },
            }),
          ),
        )
        .catch(() => {});
      if (this.waitUntil) this.waitUntil(write);
      else await write;
    }
    return bundle.metadata;
  }

  private async readSearch(
    id: string,
    release: CachedRelease,
    signal?: AbortSignal,
    admit = true,
  ): Promise<SearchSnapshot> {
    if (!release.routing) return this.readOrProjectSearchRouting(id, release, signal, admit);
    if (release.search) return release.search;
    if (!release.catalog)
      throw new EdgeViewerError('catalog_mismatch', 'Search routing requires a catalog pin.', 409);
    const reg = this.registrations.get(id)!;
    const { document, sourceBytes } = await this.loadPinnedKey<unknown>(
      this.storeFor(reg),
      release.routing.remoteKey,
      release.routing.sha256,
      signal,
      LIMITS.searchRoutingBytes,
    );
    if (sourceBytes >= LIMITS.searchRoutingBytes)
      throw new EdgeViewerError('file_budget', 'Search routing must be smaller than 512 KiB.', 413);
    const root = this.root;
    const search = parseSearchRouting(
      document,
      reg,
      { catalogSha256: release.catalog.sha256, lockSha256: release.lock.sha256 },
      (caller) => root.snapshot(id, caller),
    );
    if (release.search) return release.search;
    release.search = search;
    release.sourceBytes += sourceBytes;
    if (admit) this.retain(id, release);
    return search;
  }

  private async loadBundle(id: string, pin?: string, signal?: AbortSignal) {
    const release = await this.resolveRelease(id, pin, signal);
    return this.hydrateBundle(id, release, signal);
  }

  private async hydrateBundle(
    id: string,
    release: CachedRelease,
    signal?: AbortSignal,
    admit = true,
  ) {
    const readReport = (pin: Artifact) =>
      this.loadPinnedKey<CatalogReport>(
        this.storeFor(this.registrations.get(id)!),
        pin.remoteKey,
        pin.sha256,
        signal,
      );
    // A full cold read can still overlap all three manifest-pinned downloads.
    const pending = !release.bundle && release.report ? readReport(release.report) : undefined;
    pending?.catch(() => {});
    const bundle = await this.loadCatalog(id, release, signal, admit);
    if (!bundle.snapshot) {
      const { document: report, sourceBytes } = await (pending ?? readReport(bundle.report));
      if (!bundle.snapshot) {
        bundle.snapshot = { ...bundle.metadata, report };
        release.sourceBytes += sourceBytes;
        if (this.cache.get(id) === release) this.retain(id, release);
      }
    }
    return {
      snapshot: bundle.snapshot,
      outputFiles: bundle.outputFiles,
      resolvedPrefix: bundle.resolvedPrefix,
    };
  }

  async snapshot(id: string, signal?: AbortSignal): Promise<CatalogSnapshot> {
    return (await this.loadBundle(id, undefined, signal)).snapshot;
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
      throw new EdgeViewerError(
        'digest_mismatch',
        `Companion ${path} failed SHA-256 verification.`,
        409,
      );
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

  private encodeCursor(scopeDigest: string, offset: number): string {
    const jsonText = JSON.stringify({ v: 1, s: scopeDigest, o: offset });
    const bytes = new TextEncoder().encode(jsonText);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  private decodeCursor(cursor: unknown, expectedScopeDigest: string): number {
    if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(cursor)) {
      throw new EdgeViewerError('invalid_cursor', 'The page cursor is invalid.', 400);
    }
    let parsed: any;
    try {
      const padded =
        cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (cursor.length % 4)) % 4);
      const bin = atob(padded);
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new EdgeViewerError('invalid_cursor', 'The page cursor is invalid.', 400);
    }
    if (
      !isObject(parsed) ||
      parsed.v !== 1 ||
      typeof parsed.s !== 'string' ||
      typeof parsed.o !== 'number' ||
      !Number.isSafeInteger(parsed.o) ||
      parsed.o < 0
    ) {
      throw new EdgeViewerError('invalid_cursor', 'The page cursor is invalid.', 400);
    }
    if (parsed.s !== expectedScopeDigest) {
      throw new EdgeViewerError(
        'cursor_mismatch',
        'The page cursor does not match this request. Send the same columns, filters, sort and limit as for the first page. To count rows, use SQL instead.',
        409,
      );
    }
    return parsed.o;
  }

  /** Unified edge Parquet reader delegating to Web-Standard `queryRemoteRows()`. */
  async read(
    body: unknown,
    options?: CatalogReadOptions,
  ): Promise<ReadResult & { fileVersion?: string }> {
    if (!isObject(body) || typeof body.catalogId !== 'string') {
      throw new EdgeViewerError('invalid_request', 'Read request requires catalogId.', 400);
    }
    const req = body as Record<string, any>;
    const pinnedCatalogSha = typeof req.catalogSha256 === 'string' ? req.catalogSha256 : undefined;
    const trace = options?.trace;
    const start = trace?.elapsed() ?? 0;
    const bundle = await this.loadBundle(body.catalogId, pinnedCatalogSha, options?.signal);
    if (trace) trace.catalogMs = trace.elapsed() - start;
    const snapshot = bundle.snapshot;
    const reg = this.registrations.get(body.catalogId)!;
    const store = this.storeFor(reg);

    if (
      typeof req.catalogSha256 === 'string' &&
      req.catalogSha256 !== snapshot.identity.catalogSha256
    ) {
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
    const reqColumns = checkedColumns(req.columns);
    const baseFilters = checkedFilters(req.filters) ?? [];
    const reqSort = checkedSort(req.sort);
    const { isPointLookup, pointFilters } = parsePointLookupInput(req.pointLookup);
    const reqFilters = [...baseFilters, ...pointFilters];
    if (req.filter !== undefined) {
      const filter = req.filter;
      const first = Array.isArray(filter?.path) ? filter.path[0] : undefined;
      if (filter?.path?.length > 1 && isObject(first) && typeof first.field === 'string') {
        enforceReadDisclosure(
          snapshot,
          binding.datasetId,
          undefined,
          [{ column: first.field, op: 'eq', value: filter.equals }],
          undefined,
        );
      }
      const step =
        isObject(filter) && Array.isArray(filter.path) && filter.path.length === 1
          ? filter.path[0]
          : undefined;
      if (
        !isObject(step) ||
        Object.keys(step).length !== 1 ||
        typeof step.field !== 'string' ||
        !Object.hasOwn(filter, 'equals') ||
        filter.equals === undefined
      ) {
        throw new EdgeViewerError(
          'invalid_filter',
          'The edge reader requires a single top-level equality filter.',
          400,
        );
      }
      reqFilters.push(...checkedFilters([{ column: step.field, op: 'eq', value: filter.equals }])!);
    }
    if (isPointLookup && reqFilters.length === 0) {
      throw new EdgeViewerError(
        'invalid_filter',
        'pointLookup requires key filter predicates.',
        400,
      );
    }

    const scopeObj = {
      catalogSha256: snapshot.identity.catalogSha256,
      binding,
      limit,
      columns: reqColumns ?? null,
      filters: reqFilters,
      sort: reqSort ?? null,
      pointLookup: isPointLookup,
      ...(options?.link ? { link: options.link } : {}),
    };
    const cursorScope = async (fileVersion?: string) =>
      (
        await sha256HexWeb(new TextEncoder().encode(JSON.stringify({ ...scopeObj, fileVersion })))
      ).slice(0, 32);
    let scopeDigest: string | undefined;

    let offset = 0;
    if (req.cursor !== undefined) {
      if (req.offset !== undefined) {
        throw new EdgeViewerError(
          'invalid_request',
          'Supply either cursor or offset, not both.',
          400,
        );
      }
      scopeDigest = await cursorScope(options?.liveFile?.expectedVersion);
      offset = this.decodeCursor(req.cursor, scopeDigest);
    } else if (req.offset !== undefined) {
      if (typeof req.offset !== 'number' || !Number.isSafeInteger(req.offset) || req.offset < 0) {
        throw new EdgeViewerError(
          'invalid_request',
          'offset must be a non-negative safe integer.',
          400,
        );
      }
      offset = req.offset;
    }

    if (reqSort?.length && offset + limit > LIMITS.rows) {
      throw new EdgeViewerError(
        'offset_budget',
        'The sorted page exceeds the supported row window.',
        400,
      );
    }

    const { disclosedCols, withheldSet, emptyRefusal, allowedPaths, datasetDefinition } =
      enforceReadDisclosure(
        snapshot,
        binding.datasetId,
        reqColumns,
        reqFilters,
        reqSort,
        undefined,
        { deferCatalogKindCheck: true },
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

    const toShard = (file: CatalogRepresentationMember): RemoteParquetShardInput => {
      const { path, byteSize, rowCount, sha256, partitionValues } = file;
      const remote = path.startsWith('https://') || path.startsWith('http://');
      const objectKey = remote ? undefined : this.resolveObjectKey(bundle.resolvedPrefix, path);
      return {
        url: remote ? path : `r2://${objectKey}`,
        objectKey,
        partitionValues,
        ...(isLiveExternal ? { liveExternal: true } : { byteSize, rowCount, sha256 }),
      };
    };

    const shards = representationFiles(snapshot, rep).map((m) => {
      if (
        rep.members?.length &&
        !isLiveExternal &&
        (typeof m.sha256 !== 'string' || !SHA256_HEX_RE.test(m.sha256))
      ) {
        throw new EdgeViewerError(
          'invalid_catalog',
          `Pinned representation member '${m.path}' is missing a valid SHA-256 digest.`,
          409,
        );
      }
      return toShard(m);
    });
    if (!shards.length) {
      throw new EdgeViewerError(
        'edge_representation_required',
        'Selected representation has no readable R2 or HTTPS Parquet location.',
        422,
      );
    }

    // A followed link has to tell one match from several, so it needs every file.
    const findFirst = !options?.link && !isPointLookup && reqFilters.length > 0 && !reqSort?.length;
    const readHere = queryRemoteRows({
      findFirst,
      refuseLarge: req.refuseLarge === true,
      keyIndexes: datasetKeyIndexes(snapshot.catalog, binding.datasetId),
      shards,
      objectStore: store,
      columns: reqColumns,
      disclosedColumns: disclosedCols,
      allowedPaths,
      filters: reqFilters,
      sort: reqSort,
      limit,
      offset,
      pointLookup: isPointLookup,
      timeoutMs: Math.min(edgeReadDeadlineMs(), options?.withinMs ?? Infinity),
      signal: options?.signal,
      liveFile: options?.liveFile,
      trace,
      allowInsecureHttp: reg.allowInsecureRemoteHttp === true,
    });
    const shownRow = (row: ExactObject): ExactObject =>
      allowedPaths !== undefined
        ? projectExactRowByFieldPaths(row, allowedPaths, datasetDefinition)
        : !disclosedCols && withheldSet.size > 0
          ? omitExactColumns(row, withheldSet)
          : row;
    const shownColumns = (columns: string[]) =>
      !disclosedCols && withheldSet.size > 0
        ? columns.filter((name) => !withheldSet.has(name))
        : columns;
    const askServer = async (): Promise<ReadResult | undefined> => {
      if (
        !this.queryServer ||
        !options?.askServer ||
        options?.signal?.aborted ||
        reqSort?.length ||
        isPointLookup
      )
        return;
      const wanted = {
        filters: reqFilters,
        limit,
        offset,
        ...(reqColumns && { columns: reqColumns }),
      };
      const found = await this.lookInside(snapshot, binding, wanted, options?.signal);
      if (!found) return;
      const rows = fittingSorted(found.rows.map(shownRow));
      const hasMore = found.more || rows.length < found.rows.length;
      const next = offset + rows.length;
      return rowsBudget({
        status: 'ok' as const,
        outcome: hasMore ? ('more' as const) : ('complete' as const),
        binding,
        rows,
        rowOrder: 'query-result' as const,
        columns: shownColumns(found.columns),
        returned: rows.length,
        ...(hasMore
          ? { nextCursor: this.encodeCursor(scopeDigest ?? (await cursorScope()), next) }
          : offset === 0 || rows.length > 0
            ? { total: next }
            : {}),
        hasMore,
        continuation: hasMore ? ('more' as const) : ('complete' as const),
        transport: TRANSPORT,
        sourceMode,
        ...(checked.release ? { release: checked.release } : {}),
      });
    };
    let out: Awaited<typeof readHere>;
    try {
      out = await readHere;
    } catch (error) {
      const found =
        !options?.signal?.aborted && isHttpErrorLike(error) && error.code === 'remote_budget'
          ? await askServer()
          : undefined;
      if (found) return found;
      throw error;
    }

    const unfinished = out.outcome === 'incomplete' || out.outcome === 'interrupted';
    if (unfinished && !out.rows.length) {
      const found = options?.signal?.aborted ? undefined : await askServer();
      if (found) return found;
      const errorCode =
        out.errorCode ?? (out.outcome === 'interrupted' ? 'read_interrupted' : 'remote_budget');
      const reason = out.reason ?? 'The bounded read did not complete.';
      const suggestion =
        errorCode === 'remote_budget'
          ? 'Narrow the requested columns (omitting large text/body columns) or reduce limit/filters to fit within bounded edge read budgets.'
          : errorCode === 'read_interrupted'
            ? 'Retry the request or narrow the requested columns/filters to reduce remote Range I/O latency.'
            : errorCode === 'deep_offset_unsupported'
              ? 'Use a smaller offset or add a narrower filter; deep offsets on large matching key spans exceed bounded lookup budgets.'
              : 'Inspect representation integrity or retry with narrower columns.';
      return {
        ...emptyReadResult(binding, 'unknown', reason),
        outcome: out.outcome,
        error: {
          code: errorCode,
          message: reason,
          retryable: out.outcome === 'interrupted',
          suggestion,
        },
        sourceMode,
        readEvidence: {
          kind: 'owner' as const,
          consumed: binding,
          details: out.telemetry as unknown as Record<string, any>,
        },
      };
    }
    const readRows = out.rows.map(shownRow);
    // Looking for part of a text a second time, for a smaller page, takes as long as the first time.
    const inside = reqFilters.some(({ op }) => op === 'contains');
    const finalRows = options?.link
      ? fittingRows(readRows)
      : reqSort?.length || inside
        ? fittingSorted(readRows)
        : readRows;
    const cut = finalRows.length < readRows.length;
    const hasMore = out.hasMore || cut;
    const finalColumns = shownColumns(out.columns);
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
        hasMore: false,
        continuation: 'complete' as const,
        transport: TRANSPORT,
        sourceMode,
        ...(checked.release ? { release: checked.release } : {}),
      });
    }

    const rowOrder =
      reqSort?.length || out.reordered ? ('query-result' as const) : ('source-row' as const);
    const nextOffset = offset + finalRows.length;
    const canContinue = hasMore && (!reqSort?.length || nextOffset + limit <= LIMITS.rows);
    // Rows were found, but not every file was read. Never state a total or an end.
    const continuation =
      unfinished && !cut
        ? ('unknown' as const)
        : hasMore
          ? ('more' as const)
          : ('complete' as const);
    const nextCursor = canContinue
      ? this.encodeCursor(scopeDigest ?? (await cursorScope(out.fileVersion)), nextOffset)
      : undefined;
    return rowsBudget({
      status: 'ok' as const,
      outcome: cut ? ('more' as const) : unfinished ? ('incomplete' as const) : out.outcome,
      ...(unfinished ? { reason: out.reason ?? 'The bounded read did not complete.' } : {}),
      binding,
      rows: finalRows,
      rowPositions: finalRows.map((_, idx) => offset + idx),
      rowOrder,
      columns: finalColumns,
      returned: finalRows.length,
      ...(out.total === undefined ? {} : { total: out.total }),
      ...(unfinished ? {} : { hasMore }),
      ...(out.fileVersion ? { fileVersion: out.fileVersion } : {}),
      ...(nextCursor ? { nextCursor } : {}),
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

  async rowAction(request: unknown): Promise<RowActionOutcome> {
    if (!isObject(request) || typeof request.catalogId !== 'string') {
      throw new EdgeViewerError('invalid_request', 'Row action requires catalogId.', 400);
    }
    const pin = typeof request.catalogSha256 === 'string' ? request.catalogSha256 : undefined;
    const { snapshot } = await this.loadBundle(request.catalogId, pin);
    if (pin && pin !== snapshot.identity.catalogSha256) {
      throw new EdgeViewerError('catalog_mismatch', 'Catalog SHA-256 mismatch.', 409);
    }
    const row = request.row as ExactObject;
    const prepared = prepareRowAction({ action: request.action, row, context: request.context });
    if (prepared instanceof RowActionOutcome) return prepared;
    if (prepared.action.kind === 'related_rows') {
      return new RowActionOutcome({
        status: 'refused',
        refusalCode: 'ACTION-QUERY-UNAVAILABLE',
        refusalReason:
          'Edge cannot run recipe queries. Use catalog_read with the target dataset and disclosed key filters.',
      });
    }
    const outcome = await readRowAction(
      snapshot,
      prepared,
      row,
      (input, options) => this.readLinked(input, options),
      this,
      request,
      { store: this.store, fetchHead: this.fetchImpl },
    );
    return (
      outcome ??
      new RowActionOutcome({
        status: 'refused',
        refusalCode: 'ACTION-KIND-UNSUPPORTED',
        refusalReason: `Edge does not support ${prepared.action.kind}.`,
      })
    );
  }

  /**
   * Reads the rows at the other end of a link. A table in hundreds of files can't be read to its end in one request
   * here, so the query server, which reads many files at once, is asked when that happens.
   */
  private async readLinked(
    input: ExtendedReadRequest,
    options?: Pick<CatalogReadOptions, 'link'>,
  ): Promise<ReadResult & { outcome?: string }> {
    const sql = this.queryServer && options?.link && !input.cursor ? linkedSql(input) : undefined;
    if (!sql) return this.read(input, options);
    const read: ReadResult & { outcome?: string } = await this.read(input, {
      ...options,
      withinMs: LINK_READ_MS,
    });
    if (read.outcome !== 'incomplete' && read.outcome !== 'interrupted') return read;
    const { catalogId, catalogSha256, datasetId, versionId, representationId, releaseId } = input;
    const bindings = {
      linked: { datasetId, versionId, representationId, ...(releaseId ? { releaseId } : {}) },
    };
    /* Rows with long texts may be too large together, so a few are asked for next. */
    for (const limit of [input.limit ?? 25, 5]) {
      try {
        const answer = await askSql(this, this.queryServer!, {
          catalogId,
          catalogSha256,
          bindings,
          sql,
          limit,
        });
        if (answer.status !== 'ok') return read;
        /* DuckDB takes text for a number when they look alike. A link never does. */
        const exact = answer.rows.every((row) =>
          input.filters!.every(({ column, value }) => exactObjectField(row, column) === value),
        );
        if (!exact) return read;
        return {
          ...answer,
          binding: read.binding,
          ...(answer.hasMore
            ? {
                reason: `These are ${answer.rows.length} of the matching rows. For the rest, or to count them, use catalog_query with the same key in WHERE.`,
              }
            : {}),
        } as ReadResult;
      } catch (error) {
        if (!isHttpErrorLike(error)) throw error;
        if (error.code !== 'result_budget') return read;
      }
    }
    return read;
  }

  /**
   * Rows whose text holds part of a value, found by the query server. The reader here must take in a whole column of
   * text to find them, and a large one doesn't fit. Nothing when the server can't say either.
   */
  private async lookInside(
    snapshot: CatalogSnapshot,
    binding: ExactBinding,
    wanted: { filters: RemoteFilterSpec[]; columns?: string[]; limit: number; offset: number },
    signal?: AbortSignal,
  ): Promise<{ rows: ExactObject[]; columns: string[]; more: boolean } | undefined> {
    const { filters, columns, limit, offset } = wanted;
    if (
      !filters.length ||
      !filters.every(({ op, value }) => op === 'contains' && typeof value === 'string')
    )
      return undefined;
    const matching = rowsSql(
      'searched',
      filters.map(({ column, value }) => ({ column, value: String(value), part: true })),
    );
    const names = columns?.map((name) => `"${name.replaceAll('"', '""')}"`).join(', ') ?? '*';
    const sql = `SELECT ${names} FROM (${matching})${offset ? ` OFFSET ${offset}` : ''}`;
    /* Rows with long texts may be too large together, so fewer are asked for next. */
    for (const most of new Set([limit, Math.min(limit, 10), Math.min(limit, 3)])) {
      if (signal?.aborted) return undefined;
      try {
        const answer = await askSql(
          this,
          this.queryServer!,
          {
            catalogId: snapshot.id,
            catalogSha256: snapshot.identity.catalogSha256,
            bindings: { searched: binding },
            sql,
            limit: most,
          },
          signal,
        );
        if (answer.status !== 'ok' || signal?.aborted) return undefined;
        return { rows: answer.rows, columns: answer.columns, more: answer.hasMore === true };
      } catch (error) {
        if (signal?.aborted) return undefined;
        if (!isHttpErrorLike(error)) throw error;
        if (error.code !== 'result_budget') return undefined;
      }
    }
    return undefined;
  }

  async query(body: unknown): Promise<unknown> {
    return this.queryServer ? askRecipe(this, this.queryServer, body) : this.noQueries();
  }

  async sql(body: unknown): Promise<unknown> {
    return this.queryServer ? askSql(this, this.queryServer, body) : this.noQueries();
  }

  private noQueries(): never {
    throw new EdgeViewerError(
      'query_requires_compute_worker',
      'Arbitrary SQL execution is disabled on the stateless Cloudflare Edge Worker; use /api/read (Hyparquet R2 range reads) or /api/search (SereneDB).',
      501,
    );
  }

  async evidence(_body: unknown): Promise<unknown> {
    throw new EdgeViewerError(
      'evidence_unavailable',
      'Local file evidence inspection is not mounted on Cloudflare Edge.',
      404,
    );
  }

  async impact(_catalogId: string, _catalogSha256: string): Promise<unknown> {
    throw new EdgeViewerError(
      'impact_unavailable',
      'No impact comparison pin is registered for this Cloudflare catalog.',
      404,
    );
  }
}

export function parseCloudflareRegistrations(
  env?: CloudflareWorkerEnv,
): CloudflareCatalogRegistrationConfig[] {
  const raw = env?.DDK_CATALOG_REGISTRATIONS?.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new EdgeViewerError(
      'invalid_config',
      'DDK_CATALOG_REGISTRATIONS must be a JSON array.',
      500,
    );
  }
  return parsed.map((item: any) =>
    validateRegistrationConfig({
      id: typeof item?.id === 'string' ? item.id : '',
      catalogId:
        typeof item?.catalogId === 'string' ? item.catalogId.trim() || undefined : undefined,
      prefix: typeof item?.prefix === 'string' ? item.prefix : '',
      lockSha256: typeof item?.lockSha256 === 'string' ? item.lockSha256 : undefined,
      pointerKey: typeof item?.pointerKey === 'string' ? item.pointerKey : undefined,
      publicBaseUrl: typeof item?.publicBaseUrl === 'string' ? item.publicBaseUrl : undefined,
      navigationLabel: item?.navigationLabel ? String(item.navigationLabel) : undefined,
      navigationDescription: item?.navigationDescription
        ? String(item.navigationDescription)
        : undefined,
      audience: item?.audience === 'local' ? 'local' : 'public',
      ...(item?.searchCollection !== undefined ? { searchCollection: item.searchCollection } : {}),
      searchSourceMap: item?.searchSourceMap,
      ...(item?.rowSearchUrl !== undefined ? { rowSearchUrl: item.rowSearchUrl } : {}),
      ...(item?.exactKeyUrl !== undefined ? { exactKeyUrl: item.exactKeyUrl } : {}),
      ...(item?.graphIndexUrl !== undefined ? { graphIndexUrl: item.graphIndexUrl } : {}),
      ...(item?.browserGraph !== undefined ? { browserGraph: item.browserGraph } : {}),
      ...(item?.allowInsecureRemoteHttp === true ? { allowInsecureRemoteHttp: true } : {}),
    }),
  );
}
