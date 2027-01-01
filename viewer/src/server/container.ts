import { isRowSearchBaseUrl, isRowSearchUrl } from '../lib/offers';
import {
  isLoopbackUrl,
  parseConfiguredSiteHost,
  parseConfiguredTelemetryEndpoint,
  parseCrossSiteHosts,
  sanitizeCivicFilters,
  sanitizeCivicIdentifier,
  sanitizeCivicItemId,
  summarizeDataResponse,
  utf8ByteLength,
  writeCivicApiCall,
  type CivicApiCallInput,
  type CivicClientTelemetryConfig,
  type CivicTelemetryHostConfig,
} from './civic-telemetry';
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
  parseCloudflareRegistrations,
  type CloudflareCatalogRegistrationConfig,
} from './cloudflare-platform';
import { DigitalOceanDropletSearchHost, LocalSearchHost } from './digitalocean-host';
import { ExactResolveClient, GraphQueryClient } from './graph-query';
import type {
  AnalyticsEngineBinding,
  CatalogServicePort,
  CloudflareWorkerEnv,
  ExactResolvePort,
  GraphQueryPort,
  ObjectByteStorePort,
  SearchEnginePort,
  SearchHostPort,
  ViewerPlatformContainer,
} from './ports';
import { createMeaningFromEnv } from './meaning';
import type { WaitUntil } from './revalidation';
import { RowSearch } from './row-search';
import { getCloudflareWorkerEnv, loadNodeCatalogService } from './runtime-target';
import { SereneDbSearchClient } from './serenedb-search';
import { LIMITS } from './shared';
import type { AnalyticsEngineDatasetLike } from './worker-telemetry';

export interface CreatePlatformContainerOptions {
  /** Edge/storage provider; **defaults to `'cloudflare'`** across DDK. */
  provider?: 'cloudflare' | 'node-local';
  /** Search compute host provider; **defaults to `'digitalocean'`** (SereneDB Droplet). */
  searchHostProvider?: 'digitalocean' | 'local';
  env?: CloudflareWorkerEnv;
  registrations?: readonly CloudflareCatalogRegistrationConfig[];
  objectStore?: ObjectByteStorePort;
  searchHost?: SearchHostPort;
  catalogService?: CatalogServicePort;
  searchEngine?: SearchEnginePort;
  rowSearch?: SearchEnginePort;
  exactResolve?: ExactResolvePort;
  graphQuery?: GraphQueryPort;
  fetchImpl?: typeof fetch;
}

function defaultRowSearchUrl(env: CloudflareWorkerEnv): string | undefined {
  const raw = typeof env.DDK_ROW_SEARCH_URL === 'string' ? env.DDK_ROW_SEARCH_URL.trim() : '';
  return raw && isRowSearchBaseUrl(raw) ? raw.replace(/\/+$/, '') : undefined;
}

function superIndexUrl(env: CloudflareWorkerEnv): string | undefined {
  if (typeof env.DDK_SUPER_INDEX_URL !== 'string') return undefined;
  const url = env.DDK_SUPER_INDEX_URL.trim().replace(/\/+$/, '');
  return url && isRowSearchUrl(url) ? url : undefined;
}

function safeRegistrations(env: CloudflareWorkerEnv): CloudflareCatalogRegistrationConfig[] {
  try {
    return parseCloudflareRegistrations(env);
  } catch {
    return [];
  }
}

function hasRegistrationRowSearchUrl(env: CloudflareWorkerEnv): boolean {
  return safeRegistrations(env).some((reg) => Boolean(reg.rowSearchUrl));
}

function hasRegistrationExactKeyUrl(env: CloudflareWorkerEnv): boolean {
  return safeRegistrations(env).some((reg) => Boolean(reg.exactKeyUrl));
}

function hasRegistrationGraphIndexUrl(env: CloudflareWorkerEnv): boolean {
  return safeRegistrations(env).some((reg) => Boolean(reg.graphIndexUrl));
}

function envFromProcess(): CloudflareWorkerEnv {
  const proc = (globalThis as any).process;
  if (!proc?.env) return {};
  return proc.env as CloudflareWorkerEnv;
}

export function createSereneDbSearchFromEnv(
  env: CloudflareWorkerEnv = {},
  fetchImpl?: typeof fetch,
): SereneDbSearchClient {
  const baseUrl =
    (typeof env.DDK_SERENEDB_URL === 'string' && env.DDK_SERENEDB_URL.trim()) ||
    (typeof env.SERENEDB_URL === 'string' && env.SERENEDB_URL.trim()) ||
    undefined;
  const timeoutRaw =
    typeof env.DDK_SERENEDB_TIMEOUT_MS === 'string' ? Number(env.DDK_SERENEDB_TIMEOUT_MS) : NaN;
  return new SereneDbSearchClient({
    baseUrl,
    serviceBinding: env.SERENEDB,
    bearerToken: typeof env.DDK_SERENEDB_TOKEN === 'string' ? env.DDK_SERENEDB_TOKEN : undefined,
    cfAccessClientId:
      typeof env.CF_ACCESS_CLIENT_ID === 'string' ? env.CF_ACCESS_CLIENT_ID : undefined,
    cfAccessClientSecret:
      typeof env.CF_ACCESS_CLIENT_SECRET === 'string' ? env.CF_ACCESS_CLIENT_SECRET : undefined,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 25_000,
    fetchImpl,
  });
}

export function createSearchHostFromEnv(
  env: CloudflareWorkerEnv = {},
  defaultProvider: 'digitalocean' | 'local' = 'digitalocean',
  fetchImpl?: typeof fetch,
): SearchHostPort {
  const selected =
    env.DDK_SEARCH_HOST === 'local'
      ? 'local'
      : env.DDK_SEARCH_HOST === 'digitalocean'
        ? 'digitalocean'
        : defaultProvider;
  const explicitUrl =
    (typeof env.DDK_SERENEDB_URL === 'string' && env.DDK_SERENEDB_URL.trim()) ||
    (typeof env.SERENEDB_URL === 'string' && env.SERENEDB_URL.trim()) ||
    undefined;
  if (selected === 'local') {
    return new LocalSearchHost({ explicitUrl });
  }
  const portRaw = typeof env.DO_SERENEDB_PORT === 'string' ? Number(env.DO_SERENEDB_PORT) : NaN;
  return new DigitalOceanDropletSearchHost({
    dropletId: typeof env.DO_DROPLET_ID === 'string' ? env.DO_DROPLET_ID : undefined,
    dropletTag: typeof env.DO_DROPLET_TAG === 'string' ? env.DO_DROPLET_TAG : undefined,
    apiToken: typeof env.DIGITALOCEAN_TOKEN === 'string' ? env.DIGITALOCEAN_TOKEN : undefined,
    explicitUrl,
    networkScope: env.DO_NETWORK_SCOPE === 'private' ? 'private' : 'public',
    scheme: env.DO_SERENEDB_SCHEME === 'http' ? 'http' : 'https',
    port: Number.isFinite(portRaw) && portRaw > 0 ? portRaw : undefined,
    fetchImpl,
  });
}

/**
 * Synchronous DI composition root for DDK Viewer.
 * **Defaults to `provider: 'cloudflare'` + `searchHostProvider: 'digitalocean'`**
 * (Cloudflare R2/Workers + SereneDB on a DigitalOcean Droplet).
 */
export function createPlatformContainer(
  options: CreatePlatformContainerOptions = {},
): ViewerPlatformContainer {
  const env = options.env ?? envFromProcess();
  const provider =
    options.provider ??
    (env.DDK_PLATFORM === 'node-local' || env.DDK_PLATFORM === 'local'
      ? 'node-local'
      : 'cloudflare');

  const defaultHost = provider === 'node-local' ? 'local' : 'digitalocean';
  const searchHost =
    options.searchHost ??
    createSearchHostFromEnv(env, options.searchHostProvider ?? defaultHost, options.fetchImpl);
  const searchEngine = options.searchEngine ?? createSereneDbSearchFromEnv(env, options.fetchImpl);

  const meaning = createMeaningFromEnv(env, options.fetchImpl);
  const workerBaseUrl = defaultRowSearchUrl(env);
  function searches(catalogService: CatalogServicePort) {
    const rowSearch =
      options.rowSearch ??
      new RowSearch(
        searchEngine,
        env.ROW_SEARCH,
        options.fetchImpl,
        workerBaseUrl,
        undefined,
        superIndexUrl(env),
        catalogService,
      );
    const useRows =
      !options.searchEngine &&
      (workerBaseUrl || env.ROW_SEARCH || superIndexUrl(env) || catalogService.hasRowSearch?.());
    return { rowSearch, searchEngine: useRows ? rowSearch : searchEngine };
  }
  const exactResolve =
    options.exactResolve ??
    new ExactResolveClient({
      service: env.ROW_SEARCH,
      baseUrl: workerBaseUrl,
      fetchImpl: options.fetchImpl,
    });
  const graphQuery =
    options.graphQuery ??
    new GraphQueryClient({
      service: env.ROW_SEARCH,
      baseUrl: workerBaseUrl,
      fetchImpl: options.fetchImpl,
    });

  if (provider === 'node-local') {
    if (!options.catalogService) {
      throw new Error(
        'Synchronous createPlatformContainer({ provider: "node-local" }) requires catalogService; use resolveRequestContainer() for async Node boot.',
      );
    }
    return {
      provider: 'node-local',
      searchHostProvider: searchHost.provider,
      objectStore: options.objectStore,
      searchHost,
      catalogService: options.catalogService,
      ...searches(options.catalogService),
      exactResolve,
      graphQuery,
      ...(meaning ? { meaning } : {}),
    };
  }

  const objectStore =
    options.objectStore ??
    new CloudflareR2ObjectStore({
      bucket: env.DDK_R2_BUCKET,
      publicBaseUrl: typeof env.DDK_R2_PUBLIC_URL === 'string' ? env.DDK_R2_PUBLIC_URL : undefined,
      fetchImpl: options.fetchImpl,
    });

  const registrations = options.registrations ?? parseCloudflareRegistrations(env);
  const audience = env.DDK_VIEWER_AUDIENCE === 'local' ? 'local' : 'public';
  const isLiveCloudflareEdge =
    !options.fetchImpl &&
    !options.objectStore &&
    (globalThis as any).navigator?.userAgent === 'Cloudflare-Workers';
  const catalogService =
    options.catalogService ??
    new CloudflareEdgeCatalogService(
      objectStore,
      registrations,
      audience,
      searchEngine.isConfigured(),
      options.fetchImpl,
      isLiveCloudflareEdge ? LIMITS.manifestRevalidationTtlMs : 0,
      undefined,
      env.QUERY_SERVER,
      typeof env.DDK_FEDERATION_URL === 'string' ? env.DDK_FEDERATION_URL.trim() : undefined,
    );

  // Without storage of its own, the site reads prepared indexes from the host that publishes its list of catalogs.
  const listUrl = typeof env.DDK_FEDERATION_URL === 'string' ? env.DDK_FEDERATION_URL.trim() : '';
  const indexStore =
    options.objectStore || env.DDK_R2_BUCKET || env.DDK_R2_PUBLIC_URL || !listUrl
      ? objectStore
      : new CloudflareR2ObjectStore({
          publicBaseUrl: new URL(listUrl).origin,
          fetchImpl: options.fetchImpl,
        });

  return {
    provider: 'cloudflare',
    searchHostProvider: searchHost.provider,
    objectStore: indexStore,
    searchHost,
    catalogService,
    ...searches(catalogService),
    exactResolve,
    graphQuery,
    ...(meaning ? { meaning } : {}),
  };
}

let cachedNodeContainer: Promise<ViewerPlatformContainer> | undefined;
let testContainerOverride: ViewerPlatformContainer | undefined;

const MAX_ISOLATE_CONTAINERS = 4;
const cachedCloudflareByStringKey = new Map<string, ViewerPlatformContainer>();
const cachedCloudflareByBucket = new WeakMap<object, Map<string, ViewerPlatformContainer>>();

function cloudflareCacheKey(env: CloudflareWorkerEnv): string {
  return [
    typeof env.DDK_FEDERATION_URL === 'string' ? env.DDK_FEDERATION_URL : '',
    typeof env.DDK_CATALOG_REGISTRATIONS === 'string' ? env.DDK_CATALOG_REGISTRATIONS : '',
    typeof env.DDK_R2_PUBLIC_URL === 'string' ? env.DDK_R2_PUBLIC_URL : '',
    typeof env.DDK_SERENEDB_URL === 'string'
      ? env.DDK_SERENEDB_URL
      : typeof env.SERENEDB_URL === 'string'
        ? env.SERENEDB_URL
        : '',
    typeof env.DDK_VIEWER_AUDIENCE === 'string' ? env.DDK_VIEWER_AUDIENCE : '',
    env.QUERY_SERVER ? 'query-server' : '',
    env.ROW_SEARCH ? 'row-search' : '',
    typeof env.DDK_ROW_SEARCH_URL === 'string' ? env.DDK_ROW_SEARCH_URL : '',
    superIndexUrl(env) ?? '',
    env.AI ? 'ai' : (env.DDK_MEANING_URL ?? ''),
    typeof env.DO_DROPLET_ID === 'string' ? env.DO_DROPLET_ID : '',
    typeof env.DO_DROPLET_TAG === 'string' ? env.DO_DROPLET_TAG : '',
  ].join('|');
}

/** Test hook allowing deterministic container injection in route-level unit tests. */
export function setTestPlatformContainer(container: ViewerPlatformContainer | undefined): void {
  testContainerOverride = container;
}

export function readLegacyLocalsEnv(locals?: unknown): CloudflareWorkerEnv | undefined {
  try {
    return (locals as any)?.runtime?.env as CloudflareWorkerEnv | undefined;
  } catch {
    return undefined;
  }
}

/** Resolves the optional `SEARCH_ANALYTICS` Analytics Engine binding without throwing. */
export async function resolveSearchAnalyticsBinding(
  locals?: unknown,
): Promise<AnalyticsEngineDatasetLike | undefined> {
  let workerEnv: unknown = readLegacyLocalsEnv(locals);
  if (workerEnv === undefined) {
    try {
      workerEnv = await getCloudflareWorkerEnv();
    } catch {
      return undefined;
    }
  }
  if (!workerEnv || typeof workerEnv !== 'object') return undefined;
  try {
    const candidate = (workerEnv as CloudflareWorkerEnv).SEARCH_ANALYTICS;
    return candidate && typeof candidate.writeDataPoint === 'function' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export interface CivicEventsContext extends CivicTelemetryHostConfig {
  binding: AnalyticsEngineBinding;
}

async function resolvePublicTelemetryEnv(
  locals?: unknown,
): Promise<CloudflareWorkerEnv | undefined> {
  let workerEnv: unknown = readLegacyLocalsEnv(locals);
  if (workerEnv === undefined) {
    try {
      workerEnv = await getCloudflareWorkerEnv();
    } catch {
      return undefined;
    }
  }
  if (workerEnv !== undefined) {
    if (workerEnv === null || typeof workerEnv !== 'object') return undefined;
    try {
      const typed = workerEnv as CloudflareWorkerEnv;
      return typed.DDK_VIEWER_AUDIENCE === 'public' ? typed : undefined;
    } catch {
      return undefined;
    }
  }
  if (
    (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ===
    'Cloudflare-Workers'
  ) {
    return undefined;
  }
  const procEnv = envFromProcess();
  return procEnv.DDK_VIEWER_AUDIENCE === 'public' ? procEnv : undefined;
}

/**
 * Resolves the optional `CIVIC_EVENTS` (`civic_product_events`) Analytics Engine binding.
 * Fails closed unless `DDK_VIEWER_AUDIENCE === 'public'` and `CIVIC_EVENTS` is bound; never throws.
 */
export async function resolveCivicEventsBinding(
  locals?: unknown,
): Promise<AnalyticsEngineBinding | undefined> {
  const env = await resolvePublicTelemetryEnv(locals);
  if (!env) return undefined;
  try {
    const candidate = env.CIVIC_EVENTS;
    return candidate && typeof candidate.writeDataPoint === 'function' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the `CIVIC_EVENTS` binding alongside env-configured `DDK_SITE_URL` selfHost
 * and `DDK_TELEMETRY_CROSS_SITE_HOSTS`. Fails closed outside `DDK_VIEWER_AUDIENCE=public`.
 */
export async function resolveCivicEventsContext(
  locals?: unknown,
): Promise<CivicEventsContext | undefined> {
  const env = await resolvePublicTelemetryEnv(locals);
  if (!env) return undefined;
  try {
    const candidate = env.CIVIC_EVENTS;
    if (!candidate || typeof candidate.writeDataPoint !== 'function') return undefined;
    const selfHost = parseConfiguredSiteHost(env.DDK_SITE_URL);
    const crossSiteHosts = parseCrossSiteHosts(env.DDK_TELEMETRY_CROSS_SITE_HOSTS);
    return {
      binding: candidate,
      ...(selfHost ? { selfHost } : {}),
      crossSiteHosts,
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolves browser telemetry configuration strictly when `DDK_VIEWER_AUDIENCE === 'public'`
 * and both `DDK_TELEMETRY_ENDPOINT` and `DDK_SITE_URL` are validly configured.
 */
export async function resolveClientTelemetryConfig(
  locals?: unknown,
): Promise<CivicClientTelemetryConfig | undefined> {
  const env = await resolvePublicTelemetryEnv(locals);
  if (!env) return undefined;
  try {
    const endpoint = parseConfiguredTelemetryEndpoint(env.DDK_TELEMETRY_ENDPOINT);
    const prodHost = parseConfiguredSiteHost(env.DDK_SITE_URL);
    if (!endpoint || !prodHost) return undefined;
    const crossSiteHosts = [...parseCrossSiteHosts(env.DDK_TELEMETRY_CROSS_SITE_HOSTS)];
    return { endpoint, prodHost, crossSiteHosts };
  } catch {
    return undefined;
  }
}

export {
  sanitizeCivicFilters,
  sanitizeCivicIdentifier,
  sanitizeCivicItemId,
  summarizeDataResponse,
  utf8ByteLength,
  writeCivicApiCall,
  type CivicApiCallInput,
  type CivicClientTelemetryConfig,
};

/**
 * Fail-safe server-side `api_call` logger for `civic_product_events`.
 * Strictly disabled outside `DDK_VIEWER_AUDIENCE=public`, on loopback hosts, or when unbound.
 */
export async function recordCivicApiCall(locals: unknown, event: CivicApiCallInput): Promise<void> {
  if (event.request && isLoopbackUrl(event.request.url)) return;
  const ctx = await resolveCivicEventsContext(locals);
  if (!ctx) return;
  writeCivicApiCall(ctx.binding, event, ctx);
}

async function forRequest(container: ViewerPlatformContainer, locals?: unknown) {
  const service = container.catalogService;
  if (!(service instanceof CloudflareEdgeCatalogService)) return container;
  let waitUntil: WaitUntil | undefined;
  try {
    type Context = { waitUntil?: WaitUntil };
    const local = locals as
      { cfContext?: Context; executionCtx?: Context; runtime?: { ctx?: Context } } | undefined;
    const ctx = local?.cfContext ?? local?.executionCtx ?? local?.runtime?.ctx;
    waitUntil = ctx?.waitUntil?.bind(ctx);
  } catch {
    // Astro can expose a throwing legacy runtime getter outside workerd.
  }
  const catalogService = await service.forRequest(waitUntil);
  const rowSearch =
    container.rowSearch instanceof RowSearch
      ? container.rowSearch.forRequest(catalogService, waitUntil)
      : container.rowSearch;
  /* Swap to rowSearch whenever any catalog declares rowSearchUrl OR a default Worker URL is active. */
  const searchEngine =
    ((catalogService.hasRowSearch() || container.searchEngine === container.rowSearch) &&
      rowSearch) ||
    container.searchEngine;
  return catalogService === service &&
    searchEngine === container.searchEngine &&
    rowSearch === container.rowSearch
    ? container
    : { ...container, catalogService, searchEngine, rowSearch };
}

async function mergedRequestEnv(locals?: unknown): Promise<CloudflareWorkerEnv> {
  const localsEnv = readLegacyLocalsEnv(locals);
  const workerEnv = localsEnv ?? (await getCloudflareWorkerEnv());
  const procEnv = envFromProcess();
  return workerEnv ? { ...procEnv, ...workerEnv } : procEnv;
}

/**
 * Resolve search configuration for lightweight discovery endpoints (e.g. `GET /api/mcp`)
 * without triggering `catalogService.forRequest()` or cold R2 federation fetches.
 */
export async function resolveSearchConfigured(locals?: unknown): Promise<boolean> {
  if (testContainerOverride) {
    return Boolean(
      testContainerOverride.searchEngine?.isConfigured() ||
      testContainerOverride.catalogService?.hasRowSearch?.(),
    );
  }
  const mergedEnv = await mergedRequestEnv(locals);
  return Boolean(
    createSereneDbSearchFromEnv(mergedEnv).isConfigured() ||
    mergedEnv.ROW_SEARCH ||
    defaultRowSearchUrl(mergedEnv) ||
    superIndexUrl(mergedEnv) ||
    hasRegistrationRowSearchUrl(mergedEnv),
  );
}

/** Resolve exact-key resolution availability without triggering cold R2 federation fetches. */
export async function resolveExactResolveConfigured(locals?: unknown): Promise<boolean> {
  if (testContainerOverride) {
    return Boolean(
      testContainerOverride.exactResolve?.isConfigured() ||
      testContainerOverride.catalogService?.hasExactKeyIndex?.(),
    );
  }
  const mergedEnv = await mergedRequestEnv(locals);
  return Boolean(
    mergedEnv.ROW_SEARCH || defaultRowSearchUrl(mergedEnv) || hasRegistrationExactKeyUrl(mergedEnv),
  );
}

/** Resolve graph query availability without triggering cold R2 federation fetches. */
export async function resolveGraphConfigured(locals?: unknown): Promise<boolean> {
  if (testContainerOverride) {
    return Boolean(
      testContainerOverride.graphQuery?.isConfigured() ||
      testContainerOverride.catalogService?.hasGraphIndex?.(),
    );
  }
  const mergedEnv = await mergedRequestEnv(locals);
  return Boolean(
    mergedEnv.ROW_SEARCH ||
    defaultRowSearchUrl(mergedEnv) ||
    hasRegistrationGraphIndexUrl(mergedEnv),
  );
}

export async function resolveRequestContainer(locals?: unknown): Promise<ViewerPlatformContainer> {
  if (testContainerOverride) return testContainerOverride;

  const localsEnv = readLegacyLocalsEnv(locals);
  const workerEnv = localsEnv ?? (await getCloudflareWorkerEnv());
  const procEnv = envFromProcess();
  const mergedEnv: CloudflareWorkerEnv = workerEnv ? { ...procEnv, ...workerEnv } : procEnv;

  const isWorkerd = Boolean(
    workerEnv ||
    (globalThis as any).navigator?.userAgent === 'Cloudflare-Workers' ||
    mergedEnv.DDK_PLATFORM === 'cloudflare',
  );

  if (isWorkerd && mergedEnv.DDK_PLATFORM !== 'node-local' && mergedEnv.DDK_PLATFORM !== 'local') {
    const key = cloudflareCacheKey(mergedEnv);
    const bucketObj =
      mergedEnv.DDK_R2_BUCKET && typeof mergedEnv.DDK_R2_BUCKET === 'object'
        ? (mergedEnv.DDK_R2_BUCKET as object)
        : undefined;
    const pool = bucketObj
      ? (cachedCloudflareByBucket.get(bucketObj) ??
        (() => {
          const m = new Map<string, ViewerPlatformContainer>();
          cachedCloudflareByBucket.set(bucketObj, m);
          return m;
        })())
      : cachedCloudflareByStringKey;
    const cached = pool.get(key);
    if (cached) {
      pool.delete(key);
      pool.set(key, cached);
      return forRequest(cached, locals);
    }
    const created = createPlatformContainer({ provider: 'cloudflare', env: mergedEnv });
    if (pool.size >= MAX_ISOLATE_CONTAINERS) {
      const oldest = pool.keys().next().value;
      if (oldest !== undefined) pool.delete(oldest);
    }
    pool.set(key, created);
    return forRequest(created, locals);
  }

  cachedNodeContainer ??= (async () => {
    const searchHost = createSearchHostFromEnv(mergedEnv, 'local');
    const searchEngine = createSereneDbSearchFromEnv(mergedEnv);
    const catalogService = await loadNodeCatalogService(searchEngine);
    const meaning = createMeaningFromEnv(mergedEnv);
    const workerBaseUrl = defaultRowSearchUrl(mergedEnv);
    const rowSearch = new RowSearch(
      searchEngine,
      mergedEnv.ROW_SEARCH,
      undefined,
      workerBaseUrl,
      undefined,
      superIndexUrl(mergedEnv),
      catalogService,
    );
    const exactResolve = new ExactResolveClient({
      service: mergedEnv.ROW_SEARCH,
      baseUrl: workerBaseUrl,
    });
    const graphQuery = new GraphQueryClient({
      service: mergedEnv.ROW_SEARCH,
      baseUrl: workerBaseUrl,
    });
    return {
      provider: 'node-local',
      searchHostProvider: searchHost.provider,
      searchHost,
      catalogService,
      searchEngine:
        workerBaseUrl ||
        mergedEnv.ROW_SEARCH ||
        superIndexUrl(mergedEnv) ||
        hasRegistrationRowSearchUrl(mergedEnv)
          ? rowSearch
          : searchEngine,
      rowSearch,
      exactResolve,
      graphQuery,
      ...(meaning ? { meaning } : {}),
    };
  })();

  return await cachedNodeContainer;
}
