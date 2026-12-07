import { isObject, parseMetadata } from '../domain/exact';
import type { CatalogAudience, CatalogSnapshot } from '../domain/types';
import type { CloudflareServiceFetcherLike, SearchEnginePort, SereneDbSearchRequestInput } from './ports';
import { readBoundedBody } from './shared';
import {
  admittedFacetFields,
  buildBatchFacetWire,
  buildCatalogMaps,
  buildFacetInnerRequest,
  buildFederatedWirePayload,
  buildSingleFacetWire,
  buildWirePayload,
  evaluateCatalogForFederation,
  getAllowed,
  MAX_FEDERATED_COLLECTIONS,
  normalizeSearchSort,
  projectSearchRecord,
  publicSearchFieldScope,
  recordKeyDisclosure,
  resolveCollection,
  resolveRecordScope,
  resolveScopeAndAllowed,
  resolveTargetCollection,
  sanitizeFederatedSearchResults,
  sanitizeSearchResults,
  scopedCatalogMetadata,
  searchFieldScopesMatch,
  SearchServiceError,
  validateCatalogMetadata,
  validateCollectionName,
  validatePredicatesAgainstAllowed,
  type FederatedCollectionScope,
  type FederatedSourceOwner,
  type SearchFieldScope,
  type SereneDbCatalogMeta,
} from './serenedb-policy';

export {
  COLLECTION_NAME_RE,
  decodeSereneDbMemberKey,
  normalizeSereneDbSourceId,
  SearchServiceError,
  validateCollectionName,
} from './serenedb-policy';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const HEX_64_RE = /^[0-9a-f]{64}(?![\s\S])/;

export interface SereneDbClientOptions {
  /** Remote HTTPS origin URL (e.g. DigitalOcean Droplet behind Cloudflare Tunnel or reverse proxy). */
  baseUrl?: string;
  /** Optional Cloudflare Worker Service Binding when routed internally. */
  serviceBinding?: CloudflareServiceFetcherLike;
  /** Optional Bearer token sent in Authorization header (`DDK_SERENEDB_TOKEN`). */
  bearerToken?: string;
  /** Optional Cloudflare Access Service Token ID (`CF_ACCESS_CLIENT_ID`) for zero-trust Tunnel routing. */
  cfAccessClientId?: string;
  /** Optional Cloudflare Access Service Token Secret (`CF_ACCESS_CLIENT_SECRET`). */
  cfAccessClientSecret?: string;
  /** Request timeout in milliseconds (default 10,000 ms). */
  timeoutMs?: number;
  /** Optional custom fetch implementation for deterministic offline unit tests. */
  fetchImpl?: typeof fetch;
}

export class SereneDbSearchClient implements SearchEnginePort {
  private static readonly MAX_CACHED_COLLECTIONS = 32;
  private static readonly DEFAULT_COLLECTION_KEY = '__default__';

  private readonly baseUrl: string | undefined;
  private readonly serviceBinding: CloudflareServiceFetcherLike | undefined;
  private readonly bearerToken: string | undefined;
  private readonly cfAccessClientId: string | undefined;
  private readonly cfAccessClientSecret: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly cachedCatalogMetaByCollection = new Map<string, SereneDbCatalogMeta>();

  constructor(options: SereneDbClientOptions = {}) {
    const trimmed = options.baseUrl?.trim();
    if (trimmed) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new SearchServiceError('invalid_serenedb_url', 'DDK_SERENEDB_URL must be a valid http:// or https:// URL.', 500);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new SearchServiceError('invalid_serenedb_url', 'DDK_SERENEDB_URL must use http:// or https://.', 500);
      }
      if (parsed.username || parsed.password) {
        throw new SearchServiceError(
          'serenedb_inline_credentials',
          'Pass SereneDB credentials via DDK_SERENEDB_TOKEN / CF_ACCESS_CLIENT_*, never inside DDK_SERENEDB_URL.',
          500,
        );
      }
      this.baseUrl = trimmed.replace(/\/+$/, '');
    } else if (options.serviceBinding) {
      this.baseUrl = 'https://serenedb.internal';
    }
    this.serviceBinding = options.serviceBinding;
    this.bearerToken = options.bearerToken?.trim() || undefined;
    this.cfAccessClientId = options.cfAccessClientId?.trim() || undefined;
    this.cfAccessClientSecret = options.cfAccessClientSecret?.trim() || undefined;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl || this.serviceBinding);
  }

  private collectionKey(collection?: string): string {
    const trimmed = collection?.trim();
    return trimmed || SereneDbSearchClient.DEFAULT_COLLECTION_KEY;
  }

  private getCachedCatalogMeta(collection?: string): SereneDbCatalogMeta | undefined {
    const key = this.collectionKey(collection);
    const meta = this.cachedCatalogMetaByCollection.get(key);
    if (meta !== undefined) {
      this.cachedCatalogMetaByCollection.delete(key);
      this.cachedCatalogMetaByCollection.set(key, meta);
    }
    return meta;
  }

  private setCachedCatalogMeta(collection: string | undefined, meta: SereneDbCatalogMeta): void {
    const key = this.collectionKey(collection);
    this.cachedCatalogMetaByCollection.delete(key);
    this.cachedCatalogMetaByCollection.set(key, meta);
    while (this.cachedCatalogMetaByCollection.size > SereneDbSearchClient.MAX_CACHED_COLLECTIONS) {
      const oldest = this.cachedCatalogMetaByCollection.keys().next().value;
      if (oldest === undefined) break;
      this.cachedCatalogMetaByCollection.delete(oldest);
    }
  }

  private clearCatalogMeta(collection: string | undefined, meta: SereneDbCatalogMeta | undefined): void {
    // Only evict when a specific stale cache entry was observed; never delete an entry
    // concurrently populated by another request when starting from a cold (undefined) cache.
    if (meta === undefined) return;
    const key = this.collectionKey(collection);
    if (this.cachedCatalogMetaByCollection.get(key) === meta) {
      this.cachedCatalogMetaByCollection.delete(key);
    }
  }

  private scrubSecrets(text: string): string {
    let out = String(text);
    for (const secret of [this.bearerToken, this.cfAccessClientId, this.cfAccessClientSecret]) {
      if (secret) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  private buildHeaders(hasJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'ddk-viewer/0.1',
    };
    if (hasJsonBody) {
      headers['content-type'] = 'application/json; charset=utf-8';
    }
    if (this.bearerToken) {
      headers['authorization'] = `Bearer ${this.bearerToken}`;
    }
    if (this.cfAccessClientId && this.cfAccessClientSecret) {
      headers['cf-access-client-id'] = this.cfAccessClientId;
      headers['cf-access-client-secret'] = this.cfAccessClientSecret;
    }
    return headers;
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
    callerSignal?: AbortSignal,
    timeoutMsOverride?: number,
  ): Promise<{ status: number; data: any }> {
    if (!this.baseUrl) {
      throw new SearchServiceError(
        'search_unavailable',
        'Full-text search (SereneDB) is not configured on this instance. Set DDK_SERENEDB_URL or bind SERENEDB.',
        503,
      );
    }
    const url = `${this.baseUrl}${path}`;
    const timeoutMs =
      timeoutMsOverride && timeoutMsOverride > 0
        ? Math.min(this.timeoutMs, timeoutMsOverride)
        : this.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    const init: RequestInit = {
      method,
      headers: this.buildHeaders(payload !== undefined),
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      // Refuse redirects so Bearer / CF-Access headers never leave the configured Droplet/Tunnel origin
      redirect: 'manual',
      signal,
    };

    let response: Response;
    try {
      response = this.serviceBinding
        ? await this.serviceBinding.fetch(url, init)
        : await this.fetchFn(url, init);
    } catch (err: any) {
      const safe = this.scrubSecrets(err?.message ?? String(err));
      throw new SearchServiceError(
        'search_unavailable',
        `SereneDB search origin is temporarily unreachable (${safe}). Catalog browsing and R2 Parquet reads remain available.`,
        503,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      throw new SearchServiceError(
        'search_unavailable',
        'SereneDB search origin attempted an unexpected HTTP redirect, which is refused to protect credentials.',
        503,
      );
    }
    if (response.status >= 500) {
      throw new SearchServiceError(
        'search_unavailable',
        `SereneDB search origin returned HTTP ${response.status}. Catalog browsing and R2 Parquet reads remain available.`,
        503,
      );
    }

    let rawText: string;
    try {
      rawText = new TextDecoder('utf-8', { fatal: true }).decode(
        await readBoundedBody(response.body, MAX_RESPONSE_BYTES, signal),
      );
    } catch {
      throw new SearchServiceError('search_error', 'SereneDB response exceeded its limits or could not be read.', 502);
    }
    let parsed: any = null;
    try {
      parsed = path.startsWith('/v1/record?') && response.status === 200 ? parseMetadata(rawText) : JSON.parse(rawText);
    } catch {
      if (response.status !== 200) parsed = { error: this.scrubSecrets(rawText.slice(0, 256)) };
    }
    return { status: response.status, data: parsed };
  }

  async catalogs(
    signal?: AbortSignal,
    timeoutMsOrCollection?: number | string,
    collectionArg?: string,
  ): Promise<SereneDbCatalogMeta> {
    let timeoutMsOverride: number | undefined;
    let rawCollection: string | undefined;
    if (typeof timeoutMsOrCollection === 'string') {
      rawCollection = timeoutMsOrCollection;
    } else {
      timeoutMsOverride = timeoutMsOrCollection;
      rawCollection = collectionArg;
    }
    const validCollection = validateCollectionName(rawCollection);
    const previous = this.cachedCatalogMetaByCollection.get(this.collectionKey(validCollection));
    const path = validCollection
      ? `/v1/catalogs?collection=${encodeURIComponent(validCollection)}`
      : '/v1/catalogs';
    try {
      const { status, data } = await this.requestJson('GET', path, undefined, signal, timeoutMsOverride);
      if (validCollection && status === 404) {
        throw new SearchServiceError(
          'unknown_collection',
          String(data?.error ?? `Unknown search collection '${validCollection}'.`),
          404,
        );
      }
      const meta: SereneDbCatalogMeta = { ...data, ...validateCatalogMetadata(status, data) };
      this.setCachedCatalogMeta(validCollection, meta);
      return meta;
    } catch (error) {
      this.clearCatalogMeta(validCollection, previous);
      throw error;
    }
  }

  async scopedCatalogMeta(
    snapshot: CatalogSnapshot,
    options: { audience?: CatalogAudience; dataset?: string; sourceId?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    if (snapshot.capabilities?.search === false) {
      throw new SearchServiceError(
        'search_not_indexed',
        `Catalog '${snapshot.id}' does not have an active SereneDB search index.`,
        400,
      );
    }
    const audience = options.audience ?? snapshot.audience;
    if (options.dataset || options.sourceId) {
      const { maps, datasetSourceId } = resolveScopeAndAllowed(
        snapshot,
        audience,
        {
          ...(options.dataset ? { dataset: options.dataset } : {}),
          ...(options.sourceId ? { filters: { source_id: [options.sourceId] } } : {}),
        },
        'search',
      );
      const target = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
      const collection = resolveTargetCollection(target, snapshot);
      const meta = await this.catalogs(options.signal, undefined, collection);
      return scopedCatalogMetadata(
        snapshot,
        audience,
        meta,
        datasetSourceId ? [datasetSourceId] : undefined,
      );
    }
    const maps = buildCatalogMaps(snapshot, audience);
    const mappedSources = [...maps.mappedSourceIds];
    if (mappedSources.length === 0) {
      const collection = resolveCollection(undefined, snapshot);
      const meta = await this.catalogs(options.signal, undefined, collection);
      return scopedCatalogMetadata(snapshot, audience, meta);
    }
    const groups = new Map<string, { rawCol: string | undefined; sourceIds: string[] }>();
    for (const sourceId of mappedSources) {
      const rawCol = resolveTargetCollection(maps.sourceTargets.get(sourceId), snapshot);
      const key = this.collectionKey(rawCol);
      let entry = groups.get(key);
      if (!entry) {
        entry = { rawCol, sourceIds: [] };
        groups.set(key, entry);
      }
      entry.sourceIds.push(sourceId);
    }
    if (groups.size === 1) {
      const only = [...groups.values()][0]!;
      const meta = await this.catalogs(options.signal, undefined, only.rawCol);
      return scopedCatalogMetadata(snapshot, audience, meta);
    }
    const groupList = [...groups.values()];
    const metas = await Promise.all(
      groupList.map((group) => this.catalogs(options.signal, undefined, group.rawCol)),
    );
    const recencySources: string[] = [];
    const identifierSources: string[] = [];
    const filterFields: Array<{ name: string; label?: string; requiresPrefix?: boolean }> = [];
    const dateFields: Array<{ name: string; label?: string }> = [];
    const seenRecency = new Set<string>();
    const seenIdentifier = new Set<string>();
    const seenFilter = new Set<string>();
    const seenDate = new Set<string>();
    const configVersions: Record<string, string> = {};
    for (let i = 0; i < groupList.length; i++) {
      const group = groupList[i]!;
      const meta = metas[i]!;
      const colName =
        (group.rawCol && group.rawCol !== 'default' ? group.rawCol : meta.collection) ??
        'default';
      configVersions[colName] = meta.configVersion;
      const scoped = scopedCatalogMetadata(snapshot, audience, meta, group.sourceIds);
      for (const sid of scoped.recencySources) {
        if (!seenRecency.has(sid)) {
          seenRecency.add(sid);
          recencySources.push(sid);
        }
      }
      for (const sid of scoped.identifierSources) {
        if (!seenIdentifier.has(sid)) {
          seenIdentifier.add(sid);
          identifierSources.push(sid);
        }
      }
      for (const field of scoped.filterFields) {
        if (!seenFilter.has(field.name)) {
          seenFilter.add(field.name);
          filterFields.push(field);
        }
      }
      for (const field of scoped.dateFields) {
        if (!seenDate.has(field.name)) {
          seenDate.add(field.name);
          dateFields.push(field);
        }
      }
    }
    return {
      status: 'ok',
      catalogId: snapshot.id,
      configVersion: metas[0]!.configVersion,
      configVersions,
      recencySources,
      identifierSources,
      filterFields,
      dateFields,
    };
  }

  async search(
    request: SereneDbSearchRequestInput,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    request = { ...request, sort: normalizeSearchSort(request.sort) };
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    validateCollectionName(request.collection);
    validateCollectionName(snapshot?.searchCollection);
    const { maps, targetAlias, datasetSourceId, effectiveAllowed } = resolveScopeAndAllowed(
      snapshot,
      audience,
      request,
      'search',
    );
    const resolvedTarget = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
    const collection = resolveCollection(request, snapshot, resolvedTarget);

    const callerPinnedCv = Boolean(request.configVersion);
    const needsMeta = effectiveAllowed !== null || request.sort === 'recency' || request.date_from || request.date_to;
    const initialMeta =
      this.getCachedCatalogMeta(collection) ??
      (needsMeta ? await this.catalogs(options.signal, undefined, collection) : undefined);
    const send = async (meta: SereneDbCatalogMeta | undefined) => {
      if (effectiveAllowed !== null && meta?.configVersion && callerPinnedCv &&
          request.configVersion !== meta.configVersion) {
        throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
      }
      const allowed = snapshot ? getAllowed(maps, targetAlias, meta) : null;
      validatePredicatesAgainstAllowed(request, allowed, meta);
      const target = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
      const searchFields: SearchFieldScope | undefined = publicSearchFieldScope(allowed, target, meta);
      const wire = buildWirePayload(request, datasetSourceId, meta?.configVersion, searchFields, collection);
      const { status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal);
      if (status === 200 && wire.configVersion && (effectiveAllowed !== null || typeof data?.configVersion === 'string') &&
          data?.configVersion !== wire.configVersion) {
        return { status: 409, data, wire, meta, searchFields };
      }
      return { status, data, wire, meta, searchFields };
    };
    let { status, data, wire, meta, searchFields } = await send(initialMeta);
    if (status === 409) this.clearCatalogMeta(collection, meta);
    if (status === 409 && !callerPinnedCv) {
      ({ status, data, wire, meta, searchFields } = await send(await this.catalogs(options.signal, undefined, collection)));
    }
    if (status === 409) {
      this.clearCatalogMeta(collection, meta);
      throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
    }

    if (status === 404 && collection) {
      throw new SearchServiceError('unknown_collection', String(data?.error ?? `Unknown search collection '${collection}'.`), 404);
    }
    if (status === 400) {
      throw new SearchServiceError('invalid_search_request', String(data?.error ?? 'Invalid search parameters.'), 400);
    }
    if (status !== 200 || !data || typeof data !== 'object') {
      throw new SearchServiceError('search_error', `SereneDB /v1/search returned HTTP ${status}.`, 502);
    }
    const scoreVerified = Boolean(searchFields && searchFieldScopesMatch(searchFields, data?.request?.search_fields));
    return {
      status: 'succeeded',
      engine: {
        id: 'serenedb',
        configVersion: data.configVersion ?? null,
      },
      request: data.request ?? wire,
      results: sanitizeSearchResults(data.results, wire.source_id, targetAlias, maps, snapshot, meta, scoreVerified),
      hasMore: Boolean(data.hasMore),
      pageLimitReached: Boolean(data.pageLimitReached),
      configVersion: data.configVersion ?? null,
      ...(snapshot?.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
      ...(snapshot?.availabilitySummaries ? { availability: snapshot.availabilitySummaries } : {}),
    };
  }

  async searchAll(
    request: SereneDbSearchRequestInput,
    options: {
      snapshots: readonly CatalogSnapshot[];
      audience?: CatalogAudience;
      explicitCatalogIds?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    const normalizedRequest: SereneDbSearchRequestInput = {
      ...request,
      sort: normalizeSearchSort(request.sort),
    };
    const snapshots = options.snapshots ?? [];
    const explicitCatalogIds = Boolean(options.explicitCatalogIds);

    if (snapshots.length === 0) {
      throw new SearchServiceError(
        'search_not_indexed',
        'No searchable catalogs are available for cross-catalog search.',
        400,
      );
    }
    if (snapshots.length > MAX_FEDERATED_COLLECTIONS) {
      throw new SearchServiceError(
        'invalid_search_request',
        `Cross-catalog search accepts at most ${MAX_FEDERATED_COLLECTIONS} catalogs.`,
        400,
      );
    }
    const seenCatalogIds = new Set<string>();
    for (const snap of snapshots) {
      if (seenCatalogIds.has(snap.id)) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Duplicate catalog '${snap.id}' in cross-catalog search.`,
          400,
        );
      }
      seenCatalogIds.add(snap.id);
    }

    let callerPinnedCvs: Record<string, string> | undefined;
    if (normalizedRequest.configVersions !== undefined) {
      if (!isObject(normalizedRequest.configVersions) || Array.isArray(normalizedRequest.configVersions)) {
        throw new SearchServiceError('invalid_search_request', 'configVersions must be an object mapping collection to 64-hex digest.', 400);
      }
      callerPinnedCvs = {};
      for (const [col, rev] of Object.entries(normalizedRequest.configVersions)) {
        const validCol = validateCollectionName(col)!;
        if (typeof rev !== 'string' || !HEX_64_RE.test(rev)) {
          throw new SearchServiceError('invalid_search_request', `Invalid configVersion digest for collection '${validCol}'.`, 400);
        }
        callerPinnedCvs[validCol] = rev;
      }
    }

    const fetchMetaForCollections = async (
      targets: readonly (string | undefined)[],
      forceRefresh = false,
    ): Promise<Map<string, SereneDbCatalogMeta>> => {
      const uniqueTargets = new Map<string, string | undefined>();
      for (const col of targets) {
        uniqueTargets.set(this.collectionKey(col), col);
      }
      const results = new Map<string, SereneDbCatalogMeta>();
      const missing: Array<[string, string | undefined]> = [];
      for (const [key, col] of uniqueTargets) {
        const cached = forceRefresh ? undefined : this.getCachedCatalogMeta(col);
        if (cached) results.set(key, cached);
        else missing.push([key, col]);
      }
      if (missing.length > 0) {
        const fetched = await Promise.allSettled(
          missing.map(async ([key, col]) => ({
            key,
            col,
            meta: await this.catalogs(options.signal, undefined, col),
          })),
        );
        for (const outcome of fetched) {
          if (outcome.status === 'fulfilled') {
            results.set(outcome.value.key, outcome.value.meta);
          } else {
            const err = outcome.reason;
            if (explicitCatalogIds || !(err instanceof SearchServiceError && err.code === 'unknown_collection')) {
              throw err;
            }
          }
        }
      }
      return results;
    };

    const preparedSnapshots: Array<{
      snap: CatalogSnapshot;
      effAudience: CatalogAudience;
      sourceRawCols: Array<{ sourceId: string; rawCol: string | undefined }>;
    }> = [];
    const staticSkippedCatalogs: Array<{ catalogId: string; collection?: string; reason: string }> = [];
    const allRawCollectionKeys: Array<string | undefined> = [];

    for (const snap of snapshots) {
      if (snap.capabilities?.search === false) {
        if (explicitCatalogIds) {
          throw new SearchServiceError(
            'search_not_indexed',
            `Catalog '${snap.id}' does not have an active SereneDB search index.`,
            400,
          );
        }
        staticSkippedCatalogs.push({ catalogId: snap.id, reason: 'search_not_indexed' });
        continue;
      }
      const effAudience = options.audience ?? snap.audience;
      validateCollectionName(snap.searchCollection);
      const maps = buildCatalogMaps(snap, effAudience);
      const mappedSources = [...maps.mappedSourceIds];
      if (mappedSources.length === 0) {
        if (explicitCatalogIds) {
          throw new SearchServiceError(
            'search_not_indexed',
            `Catalog '${snap.id}' does not map any disclosed dataset to SereneDB.`,
            400,
          );
        }
        staticSkippedCatalogs.push({ catalogId: snap.id, reason: 'search_not_indexed' });
        continue;
      }
      const sourceRawCols = mappedSources.map((sourceId) => {
        const rawCol = resolveTargetCollection(maps.sourceTargets.get(sourceId), snap);
        allRawCollectionKeys.push(rawCol);
        return { sourceId, rawCol };
      });
      preparedSnapshots.push({ snap, effAudience, sourceRawCols });
    }

    if (preparedSnapshots.length === 0) {
      throw new SearchServiceError(
        'search_not_indexed',
        'No registered catalog has an active SereneDB search index.',
        400,
      );
    }

    const distinctNamedRawCols = new Set<string>();
    for (const rawCol of allRawCollectionKeys) {
      if (rawCol && rawCol !== 'default') {
        distinctNamedRawCols.add(rawCol);
      }
    }
    if (explicitCatalogIds && distinctNamedRawCols.size > MAX_FEDERATED_COLLECTIONS) {
      throw new SearchServiceError(
        'invalid_search_request',
        `Multi-collection search accepts at most ${MAX_FEDERATED_COLLECTIONS} collections.`,
        400,
      );
    }

    // Keep /v1/catalogs fan-out strictly bounded in implicit catalogIds='all' mode so a large
    // catalog set cannot exceed the 32-entry cache or Workers subrequest budget.
    const boundedRawKeys: Array<string | undefined> = [];
    const fetchedRawKeySet = new Set<string>();
    for (const rawCol of allRawCollectionKeys) {
      const key = this.collectionKey(rawCol);
      if (fetchedRawKeySet.has(key)) continue;
      if (!explicitCatalogIds && fetchedRawKeySet.size >= SereneDbSearchClient.MAX_CACHED_COLLECTIONS) {
        continue;
      }
      fetchedRawKeySet.add(key);
      boundedRawKeys.push(rawCol);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const metaByKey = await fetchMetaForCollections(boundedRawKeys, false);
      const skippedCatalogs: Array<{ catalogId: string; collection?: string; reason: string }> = [
        ...staticSkippedCatalogs,
      ];
      const participatingCatalogIds: string[] = [];
      const participatingCatalogSet = new Set<string>();
      const collectionsOrder: string[] = [];
      const collectionScopes: Record<string, FederatedCollectionScope> = {};
      const collectionMetas = new Map<string, SereneDbCatalogMeta>();
      const seenColMetas = new Map<string, SereneDbCatalogMeta>();
      const collectionMetasByRawKey = new Map<string, Map<string | undefined, SereneDbCatalogMeta>>();
      const inconsistentCollections = new Set<string>();
      const ownersByCollectionAndSource = new Map<string, FederatedSourceOwner>();
      const ownersByCollection = new Map<string, FederatedSourceOwner[]>();
      const catalogIdsByCollection = new Map<string, string[]>();

      const groupedCandidates: Array<{
        snap: CatalogSnapshot;
        effAudience: CatalogAudience;
        resolvedCol: string;
        sourceIds: string[];
        meta: SereneDbCatalogMeta;
      }> = [];

      for (const { snap, effAudience, sourceRawCols } of preparedSnapshots) {
        const sourcesByResolvedCol = new Map<
          string,
          { sourceIds: string[]; meta: SereneDbCatalogMeta; rawMetas: Map<string | undefined, SereneDbCatalogMeta> }
        >();
        const skippedUnknownRawKeys = new Set<string>();
        const skippedLimitRawKeys = new Set<string>();
        let recordedMissingCollection = false;

        for (const { sourceId, rawCol } of sourceRawCols) {
          const key = this.collectionKey(rawCol);
          if (!fetchedRawKeySet.has(key)) {
            if (!skippedLimitRawKeys.has(key)) {
              skippedLimitRawKeys.add(key);
              skippedCatalogs.push({
                catalogId: snap.id,
                ...(rawCol ? { collection: rawCol } : {}),
                reason: 'collection_limit_reached',
              });
            }
            continue;
          }
          const meta = metaByKey.get(key);
          if (!meta) {
            if (!skippedUnknownRawKeys.has(key)) {
              skippedUnknownRawKeys.add(key);
              skippedCatalogs.push({
                catalogId: snap.id,
                ...(rawCol ? { collection: rawCol } : {}),
                reason: 'unknown_collection',
              });
            }
            continue;
          }
          const resolvedCol =
            rawCol && rawCol !== 'default' ? rawCol : validateCollectionName(meta.collection);
          if (!resolvedCol) {
            if (explicitCatalogIds) {
              throw new SearchServiceError(
                'invalid_search_request',
                `Catalog '${snap.id}' does not declare a searchCollection.`,
                400,
              );
            }
            if (!recordedMissingCollection) {
              recordedMissingCollection = true;
              skippedCatalogs.push({ catalogId: snap.id, reason: 'missing_search_collection' });
            }
            continue;
          }
          let group = sourcesByResolvedCol.get(resolvedCol);
          if (!group) {
            group = {
              sourceIds: [],
              meta,
              rawMetas: new Map<string | undefined, SereneDbCatalogMeta>(),
            };
            sourcesByResolvedCol.set(resolvedCol, group);
          } else if (group.meta.configVersion !== meta.configVersion) {
            inconsistentCollections.add(resolvedCol);
          }
          group.sourceIds.push(sourceId);
          group.rawMetas.set(rawCol, meta);
        }

        for (const [resolvedCol, group] of sourcesByResolvedCol) {
          let rawKeyMap = collectionMetasByRawKey.get(resolvedCol);
          if (!rawKeyMap) {
            rawKeyMap = new Map<string | undefined, SereneDbCatalogMeta>();
            collectionMetasByRawKey.set(resolvedCol, rawKeyMap);
          }
          for (const [rk, m] of group.rawMetas) {
            rawKeyMap.set(rk, m);
          }
          const seenColMeta = seenColMetas.get(resolvedCol);
          if (seenColMeta && seenColMeta.configVersion !== group.meta.configVersion) {
            inconsistentCollections.add(resolvedCol);
          } else if (!seenColMeta) {
            seenColMetas.set(resolvedCol, group.meta);
          }
          groupedCandidates.push({
            snap,
            effAudience,
            resolvedCol,
            sourceIds: group.sourceIds,
            meta: group.meta,
          });
        }
      }

      if (inconsistentCollections.size > 0) {
        const staleRawKeys = new Map<string, string | undefined>();
        for (const col of inconsistentCollections) {
          const rawKeyMap = collectionMetasByRawKey.get(col);
          if (rawKeyMap) {
            for (const [rk, m] of rawKeyMap) {
              this.clearCatalogMeta(rk, m);
              staleRawKeys.set(this.collectionKey(rk), rk);
            }
          }
        }
        if (!callerPinnedCvs && attempt === 0) {
          await Promise.all(
            [...staleRawKeys.values()].map((rk) => this.catalogs(options.signal, undefined, rk)),
          );
          continue;
        }
        throw new SearchServiceError(
          'search_conflict',
          'Search configuration changed. Refresh the catalog metadata.',
          409,
        );
      }

      for (const { snap, effAudience, resolvedCol, sourceIds, meta } of groupedCandidates) {
        const evalResult = evaluateCatalogForFederation(
          snap,
          effAudience,
          normalizedRequest,
          meta,
          resolvedCol,
          sourceIds,
        );
        if (!evalResult.eligible) {
          if (explicitCatalogIds) {
            throw new SearchServiceError(
              evalResult.reason === 'search_not_indexed' ? 'search_not_indexed' : 'invalid_search_request',
              evalResult.message,
              400,
            );
          }
          skippedCatalogs.push({
            catalogId: snap.id,
            collection: resolvedCol,
            reason: evalResult.reason,
          });
          continue;
        }

        if (!collectionScopes[resolvedCol] && collectionsOrder.length >= MAX_FEDERATED_COLLECTIONS) {
          if (explicitCatalogIds) {
            throw new SearchServiceError(
              'invalid_search_request',
              `Multi-collection search accepts at most ${MAX_FEDERATED_COLLECTIONS} collections.`,
              400,
            );
          }
          skippedCatalogs.push({
            catalogId: snap.id,
            collection: resolvedCol,
            reason: 'collection_limit_reached',
          });
          continue;
        }

        for (const owner of evalResult.owners) {
          const ownerKey = `${resolvedCol}\0${owner.sourceId}`;
          const existing = ownersByCollectionAndSource.get(ownerKey);
          if (existing) {
            throw new SearchServiceError(
              'invalid_search_config',
              `Conflicting catalogs '${existing.snapshot.id}' and '${snap.id}' map source '${owner.sourceId}' in collection '${resolvedCol}'.`,
              400,
            );
          }
          ownersByCollectionAndSource.set(ownerKey, owner);
        }

        if (!participatingCatalogSet.has(snap.id)) {
          participatingCatalogSet.add(snap.id);
          participatingCatalogIds.push(snap.id);
        }

        if (!collectionScopes[resolvedCol]) {
          collectionsOrder.push(resolvedCol);
          collectionScopes[resolvedCol] = { ...evalResult.scope };
          collectionMetas.set(resolvedCol, meta);
          ownersByCollection.set(resolvedCol, [...evalResult.owners]);
          catalogIdsByCollection.set(resolvedCol, [snap.id]);
        } else {
          // Two catalogs share one collection with disjoint sources: drop single source_id and
          // intersect search_fields fail-closed across both catalogs.
          const merged = collectionScopes[resolvedCol]!;
          delete merged.source_id;
          const prevSf = merged.search_fields;
          const nextSf = evalResult.scope.search_fields;
          const combinedSf: SearchFieldScope | undefined =
            prevSf && nextSf
              ? {
                  text: prevSf.text.filter((c) => nextSf.text.includes(c)),
                  include_title: prevSf.include_title && nextSf.include_title,
                  include_identifiers: prevSf.include_identifiers && nextSf.include_identifiers,
                }
              : prevSf ?? nextSf;
          if (combinedSf) merged.search_fields = combinedSf;
          const colOwners = [...(ownersByCollection.get(resolvedCol) ?? []), ...evalResult.owners];
          for (const o of colOwners) o.collectionSearchFields = combinedSf;
          ownersByCollection.set(resolvedCol, colOwners);
          catalogIdsByCollection.get(resolvedCol)!.push(snap.id);
        }
      }

      if (collectionsOrder.length === 0) {
        const allNotIndexed =
          skippedCatalogs.length > 0 && skippedCatalogs.every((s) => s.reason === 'search_not_indexed');
        throw new SearchServiceError(
          allNotIndexed ? 'search_not_indexed' : 'invalid_search_request',
          allNotIndexed
            ? 'No registered catalog has an active SereneDB search index.'
            : 'No selected catalog supports the requested search predicates.',
          400,
        );
      }

      const wireConfigVersions: Record<string, string> = {};
      for (const col of collectionsOrder) {
        const meta = collectionMetas.get(col)!;
        const pinned = callerPinnedCvs?.[col];
        const hasRestrictedOwner = (ownersByCollection.get(col) ?? []).some((o) => o.allowed !== null);
        if (pinned && hasRestrictedOwner && pinned !== meta.configVersion) {
          throw new SearchServiceError(
            'search_conflict',
            'Search configuration changed. Refresh the catalog metadata.',
            409,
          );
        }
        wireConfigVersions[col] = pinned ?? meta.configVersion;
      }

      const wire = buildFederatedWirePayload(
        normalizedRequest,
        collectionsOrder,
        wireConfigVersions,
        collectionScopes,
      );

      let { status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal);

      // Verify returned configVersions map against sent configVersions to detect silent drift
      let driftedCollections: string[] = [];
      const serverSkippedCols = new Set<string>();
      if (status === 200 && data && typeof data === 'object') {
        if (Array.isArray(data.skippedCollections)) {
          for (const item of data.skippedCollections) {
            if (isObject(item) && typeof item.collection === 'string') {
              serverSkippedCols.add(item.collection);
            }
          }
        }
        const respCvs = isObject(data.configVersions) ? (data.configVersions as Record<string, unknown>) : undefined;
        for (const col of collectionsOrder) {
          const expected = wireConfigVersions[col];
          const hasRestrictedOwner = (ownersByCollection.get(col) ?? []).some((o) => o.allowed !== null);
          const observed = respCvs ? respCvs[col] : undefined;
          // A collection skipped server-side may be omitted from configVersions; never treat
          // absence of a skipped collection as drift, and strip it from admitted hit owners below.
          if (serverSkippedCols.has(col) && observed === undefined) {
            continue;
          }
          if (expected && (hasRestrictedOwner || typeof observed === 'string') && observed !== expected) {
            driftedCollections.push(col);
          }
        }
        if (driftedCollections.length > 0) {
          status = 409;
        }
      }

      if (status === 409) {
        const rawStale = Array.isArray(data?.staleCollections)
          ? (data.staleCollections as unknown[]).filter(
              (c): c is string => typeof c === 'string' && collectionMetas.has(c),
            )
          : [];
        const staleCols =
          driftedCollections.length > 0
            ? driftedCollections
            : rawStale.length > 0
              ? rawStale
              : collectionsOrder;
        const staleRawKeys = new Map<string, string | undefined>();
        for (const col of staleCols) {
          const rawKeyMap = collectionMetasByRawKey.get(col);
          if (rawKeyMap) {
            for (const [rk, m] of rawKeyMap) {
              this.clearCatalogMeta(rk, m);
              staleRawKeys.set(this.collectionKey(rk), rk);
            }
          }
        }
        if (!callerPinnedCvs && attempt === 0) {
          await Promise.all(
            [...staleRawKeys.values()].map((rk) => this.catalogs(options.signal, undefined, rk)),
          );
          continue;
        }
        throw new SearchServiceError(
          'search_conflict',
          'Search configuration changed. Refresh the catalog metadata.',
          409,
        );
      }

      if (status === 400) {
        throw new SearchServiceError('invalid_search_request', String(data?.error ?? 'Invalid search parameters.'), 400);
      }
      if (status === 404) {
        throw new SearchServiceError('unknown_collection', String(data?.error ?? 'Unknown search collection.'), 404);
      }
      if (status !== 200 || !data || typeof data !== 'object') {
        throw new SearchServiceError('search_error', `SereneDB /v1/search returned HTTP ${status}.`, 502);
      }

      if (Array.isArray(data.skippedCollections)) {
        for (const item of data.skippedCollections) {
          if (isObject(item) && typeof item.collection === 'string') {
            const col = item.collection;
            const reason = typeof item.reason === 'string' ? item.reason : 'skipped';
            const mappedCatalogs = catalogIdsByCollection.get(col) ?? [col];
            for (const cid of mappedCatalogs) {
              skippedCatalogs.push({
                catalogId: cid,
                collection: col,
                reason,
              });
            }
          }
        }
      }
      // Fail-closed: strip server-skipped collections from admitted owners so skipped branches cannot leak hits.
      for (const skippedCol of serverSkippedCols) {
        const prefix = `${skippedCol}\0`;
        for (const key of [...ownersByCollectionAndSource.keys()]) {
          if (key.startsWith(prefix)) ownersByCollectionAndSource.delete(key);
        }
      }
      const remainingCatalogIds = new Set(
        [...ownersByCollectionAndSource.values()].map((o) => o.snapshot.id),
      );
      const finalCatalogIds = participatingCatalogIds.filter((cid) => remainingCatalogIds.has(cid));

      const observedScopes = isObject(data?.request?.collection_scopes)
        ? (data.request.collection_scopes as Record<string, any>)
        : undefined;
      const results = sanitizeFederatedSearchResults(
        data.results,
        ownersByCollectionAndSource,
        observedScopes,
      );
      const returnedConfigVersions = isObject(data.configVersions) ? data.configVersions : wireConfigVersions;

      return {
        status: 'succeeded',
        mode: 'cross_catalog',
        engine: {
          id: 'serenedb',
          configVersions: returnedConfigVersions,
        },
        catalogIds: finalCatalogIds,
        skippedCatalogs,
        fusion: isObject(data.fusion) ? data.fusion : { method: 'rrf', k: 60, branchLimit: 100 },
        request: data.request ?? wire,
        results,
        hasMore: Boolean(data.hasMore),
        pageLimitReached: Boolean(data.pageLimitReached),
        ...(data.verificationLimitReached ? { verificationLimitReached: true } : {}),
        configVersion: typeof data.configVersion === 'string' ? data.configVersion : null,
        configVersions: returnedConfigVersions,
      };
    }

    throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
  }

  async facets(
    request: SereneDbSearchRequestInput,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    request = { ...request, sort: normalizeSearchSort(request.sort) };
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    validateCollectionName(request.collection);
    validateCollectionName(snapshot?.searchCollection);
    const { maps, targetAlias, datasetSourceId, effectiveAllowed } = resolveScopeAndAllowed(
      snapshot,
      audience,
      request,
      'facets',
    );
    const resolvedTarget = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
    const collection = resolveCollection(request, snapshot, resolvedTarget);

    const callerPinnedCv = Boolean(request.configVersion);
    const explicitField = typeof request.field === 'string' && request.field.trim() ? request.field.trim() : undefined;

    const deadline = Date.now() + this.timeoutMs;
    const remaining = () => {
      if (Date.now() >= deadline) {
        throw new SearchServiceError('search_unavailable', 'Facet aggregation exceeded timeout budget.', 504);
      }
      return Math.max(1, deadline - Date.now());
    };
    const refresh = () => this.catalogs(options.signal, remaining(), collection);
    const needsMeta = !explicitField || effectiveAllowed !== null || request.sort === 'recency' || request.date_from || request.date_to;
    let meta = this.getCachedCatalogMeta(collection) ?? (needsMeta ? await refresh() : undefined);

    let innerRequest = buildFacetInnerRequest(request, datasetSourceId);
    const BATCH_SIZE = 4;

    let facetsMap: Record<string, unknown[]> = {};
    let missingCounts: Record<string, number | null> = {};
    let countsUnavailableByField: Record<string, boolean> = {};
    let afterByField: Record<string, string | null> = {};
    let hasMoreByField: Record<string, boolean> = {};
    let fieldErrors: Record<string, string> = {};
    let resolvedConfigVersion: string | null = null;
    let facetLabels: SereneDbCatalogMeta['facetLabels'] | undefined;
    let batchUnsupported = false;

    const recordFieldFacet = (field: string, entry: Record<string, any>) => {
      facetsMap[field] = Array.isArray(entry.values) ? entry.values : [];
      const unavail = Boolean(entry.countsUnavailable);
      if (unavail) {
        countsUnavailableByField[field] = true;
        missingCounts[field] = null;
      } else if (typeof entry.missingCount === 'number') {
        missingCounts[field] = entry.missingCount;
      } else {
        missingCounts[field] = null;
      }
      hasMoreByField[field] = Boolean(entry.hasMore);
      afterByField[field] = typeof entry.after === 'string' ? entry.after : null;
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const allowed = snapshot ? getAllowed(maps, targetAlias, meta) : null;
      if (allowed !== null && meta?.configVersion && callerPinnedCv && request.configVersion !== meta.configVersion) {
        throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
      }
      facetLabels = meta?.facetLabels;
      validatePredicatesAgainstAllowed(request, allowed, meta);
      const target = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
      innerRequest = buildFacetInnerRequest(request, datasetSourceId, publicSearchFieldScope(allowed, target, meta));
      const requestedFields = admittedFacetFields(request, explicitField, allowed, meta);
      facetsMap = {};
      missingCounts = {};
      countsUnavailableByField = {};
      afterByField = {};
      hasMoreByField = {};
      fieldErrors = {};
      let currentCv = request.configVersion || meta?.configVersion;
      resolvedConfigVersion = currentCv ?? null;
      let restartFor409 = false;

      const hasPrefixOrAfter =
        (typeof request.prefix === 'string' && request.prefix.length > 0) ||
        (typeof request.after === 'string' && request.after.length > 0) ||
        request.include_values !== undefined;

      let batchCompleted = false;
      if (!batchUnsupported && !explicitField && requestedFields.length > 1 && !hasPrefixOrAfter) {
        const batchWire = buildBatchFacetWire(requestedFields, innerRequest, request, currentCv, collection);
        const batchRes = await this.requestJson('POST', '/v1/facets', batchWire, options.signal, remaining());
        if (
          batchRes.status === 409 ||
          (batchRes.status === 200 &&
            currentCv &&
            (allowed !== null || typeof batchRes.data?.configVersion === 'string') &&
            batchRes.data?.configVersion !== currentCv)
        ) {
          this.clearCatalogMeta(collection, meta);
          if (!callerPinnedCv && attempt === 0) {
            meta = await refresh();
            restartFor409 = true;
            continue;
          }
          throw new SearchServiceError(
            'search_conflict',
            'SereneDB search index configuration changed during facet computation.',
            409,
          );
        }
        if (batchRes.status === 404 && collection) {
          throw new SearchServiceError(
            'unknown_collection',
            String(batchRes.data?.error ?? `Unknown search collection '${collection}'.`),
            404,
          );
        }
        if (
          batchRes.status === 200 &&
          isObject(batchRes.data) &&
          isObject(batchRes.data.facets) &&
          !Array.isArray(batchRes.data.facets)
        ) {
          if (typeof batchRes.data.configVersion === 'string') {
            resolvedConfigVersion = batchRes.data.configVersion;
            currentCv = batchRes.data.configVersion;
          }
          const batchFacets = batchRes.data.facets as Record<string, unknown>;
          for (const field of requestedFields) {
            const entry = batchFacets[field];
            if (isObject(entry) && !Array.isArray(entry)) {
              recordFieldFacet(field, entry);
            } else {
              facetsMap[field] = [];
              missingCounts[field] = null;
              hasMoreByField[field] = false;
              afterByField[field] = null;
            }
          }
          batchCompleted = true;
        } else if (batchRes.status === 400) {
          // Legacy server without batch `fields` support: fall back transparently to single-field loop.
          batchUnsupported = true;
        } else {
          throw new SearchServiceError('search_error', `SereneDB /v1/facets returned HTTP ${batchRes.status}.`, 502);
        }
      }

      if (!batchCompleted) {
        for (let i = 0; i < requestedFields.length; i += BATCH_SIZE) {
          const batch = requestedFields.slice(i, i + BATCH_SIZE);
          const responses = await Promise.all(
            batch.map(async (field) => ({
              field,
              ...(await this.requestJson(
                'POST', '/v1/facets', buildSingleFacetWire(field, innerRequest, request, currentCv, collection),
                options.signal, remaining(),
              )),
            })),
          );
          if (responses.some((r) => r.status === 409 || (
            r.status === 200 && currentCv && (allowed !== null || typeof r.data?.configVersion === 'string') &&
            r.data?.configVersion !== currentCv
          ))) {
            this.clearCatalogMeta(collection, meta);
            if (!callerPinnedCv && attempt === 0) {
              meta = await refresh();
              restartFor409 = true;
              break;
            }
            throw new SearchServiceError(
              'search_conflict',
              'SereneDB search index configuration changed during facet computation.',
              409,
            );
          }
          for (const res of responses) {
            if (res.status === 404 && collection) {
              throw new SearchServiceError(
                'unknown_collection',
                String(res.data?.error ?? `Unknown search collection '${collection}'.`),
                404,
              );
            }
            if (res.status === 400) {
              if (explicitField) {
                throw new SearchServiceError(
                  'invalid_search_request',
                  String(res.data?.error ?? `Invalid facet request for ${res.field}.`),
                  400,
                );
              }
              fieldErrors[res.field] = String(res.data?.error ?? 'Invalid facet request.');
              continue;
            }
            if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
              throw new SearchServiceError('search_error', `SereneDB /v1/facets returned HTTP ${res.status}.`, 502);
            }
            if (typeof res.data.configVersion === 'string') {
              resolvedConfigVersion = res.data.configVersion;
              currentCv = res.data.configVersion;
            }
            recordFieldFacet(res.field, res.data);
          }
          if (restartFor409) break;
        }
      }
      if (!restartFor409) break;
    }

    const rawFacetLabels = facetLabels ?? {};
    const filteredFacetLabels: Record<string, Record<string, string>> = {};
    for (const [field, buckets] of Object.entries(facetsMap)) {
      const labelDict = rawFacetLabels[field];
      if (!labelDict) continue;
      const scoped: Record<string, string> = {};
      for (const bucket of buckets) {
        const val = bucket && typeof bucket === 'object' ? (bucket as any).value : undefined;
        if (typeof val === 'string' && typeof labelDict[val] === 'string') {
          scoped[val] = labelDict[val];
        }
      }
      if (Object.keys(scoped).length > 0) {
        filteredFacetLabels[field] = scoped;
      }
    }

    return {
      status: 'succeeded',
      engine: {
        id: 'serenedb',
        configVersion: resolvedConfigVersion,
      },
      configVersion: resolvedConfigVersion,
      facets: facetsMap,
      missingCounts,
      countsUnavailableByField,
      ...(Object.keys(fieldErrors).length > 0 ? { fieldErrors } : {}),
      facetLabels: filteredFacetLabels,
      ...(explicitField
        ? {
            field: explicitField,
            values: facetsMap[explicitField] ?? [],
            missingCount: missingCounts[explicitField] ?? null,
            countsUnavailable: Boolean(countsUnavailableByField[explicitField]),
            hasMore: hasMoreByField[explicitField] ?? false,
            after: afterByField[explicitField] ?? null,
          }
        : {
            hasMore: hasMoreByField,
            after: afterByField,
          }),
      ...(snapshot?.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
      ...(snapshot?.availabilitySummaries ? { availability: snapshot.availabilitySummaries } : {}),
    };
  }

  async record(
    recordId: string,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; collection?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    validateCollectionName(options.collection);
    validateCollectionName(snapshot?.searchCollection);
    const scope = resolveRecordScope(recordId, snapshot, audience);
    const collection = resolveCollection({ collection: options.collection }, snapshot, scope.target);
    const { allowed } = scope;
    const meta =
      this.getCachedCatalogMeta(collection) ??
      (allowed !== null ? await this.catalogs(options.signal, undefined, collection) : undefined);
    if (snapshot) scope.allowed = getAllowed(scope.maps, scope.alias, meta);
    const key = recordKeyDisclosure(scope, meta);
    const configVersion = meta?.configVersion;
    const parameters = new URLSearchParams({
      ...(collection ? { collection } : {}),
      id: recordId,
      ...(configVersion ? { configVersion } : {}),
    });
    const { status, data } = await this.requestJson(
      'GET',
      `/v1/record?${parameters}`,
      undefined,
      options.signal,
    );
    if (status === 404) {
      if (collection && typeof data?.error === 'string' && data.error.toLowerCase().includes('unknown collection')) {
        throw new SearchServiceError('unknown_collection', data.error, 404);
      }
      return {
        status: 'missing',
        ...(key.pkDisclosed ? { id: recordId } : {}),
        ...(snapshot?.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
      };
    }
    if (status === 409 || (status === 200 && configVersion && (allowed !== null || typeof data?.configVersion === 'string') && data?.configVersion !== configVersion)) {
      this.clearCatalogMeta(collection, meta);
      throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
    }
    if (status !== 200 || !data || typeof data !== 'object') {
      throw new SearchServiceError('search_error', `SereneDB /v1/record returned HTTP ${status}.`, 502);
    }

    return {
      ...projectSearchRecord(data, scope, key, meta),
      ...(snapshot?.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
      ...(snapshot?.availabilitySummaries ? { availability: snapshot.availabilitySummaries } : {}),
    };
  }
}
