import { isObject, parseMetadata } from '../domain/exact';
import type { CatalogAudience, CatalogSnapshot } from '../domain/types';
import type { CloudflareServiceFetcherLike, SearchEnginePort, SereneDbSearchRequestInput } from './ports';
import { readBoundedBody } from './shared';
import {
  admittedFacetFields,
  buildBatchFacetWire,
  buildBySourceSearchFieldScope,
  buildCatalogMaps,
  buildFacetInnerRequest,
  buildFederatedWirePayload,
  buildInterpretedWirePayload,
  buildSingleFacetWire,
  buildWirePayload,
  evaluateCollectionSourcesForFanout,
  fuseBranchSearchResults,
  getAllowed,
  isInterpretedFederatedResponseDisclosed,
  isInterpretedResponseDisclosed,
  MAX_FEDERATED_COLLECTIONS,
  MAX_FEDERATED_WINDOW,
  MAX_LEGACY_PER_SOURCE_FALLBACK,
  MAX_SEARCH_FIELD_SOURCES,
  normalizeCitationRoles,
  normalizeFiltersAll,
  normalizeSearchSort,
  projectSearchRecord,
  publicSearchFieldScope,
  recordKeyDisclosure,
  resolveCollection,
  resolveKeyDisclosure,
  resolveRecordScope,
  resolveScopeAndAllowed,
  resolveTargetCollection,
  sanitizeFederatedSearchResults,
  sanitizeSearchResults,
  scopedCatalogMetadata,
  searchFieldScopesMatch,
  SearchServiceError,
  shouldAttemptInterpretedSearch,
  validateCatalogMetadata,
  validateCollectionName,
  validatePredicatesAgainstAllowed,
  type FederatedCollectionScope,
  type FederatedSourceOwner,
  type SearchFieldScope,
  type SereneDbCatalogMeta,
  type SourceFanoutBranch,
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

function requestedCollections(request: SereneDbSearchRequestInput): string[] | undefined {
  if (request.resultMode !== undefined && !['ranked', 'by_collection'].includes(request.resultMode)) {
    throw new SearchServiceError('invalid_search_request', 'Unknown search resultMode.', 400);
  }
  if (request.collection !== undefined && request.collections !== undefined) {
    throw new SearchServiceError('invalid_search_request', 'Specify collection or collections once.', 400);
  }
  const names = request.collection !== undefined ? [request.collection] : request.collections;
  if (names === undefined || names === 'all') return undefined;
  if (!Array.isArray(names) || !names.length || names.length > MAX_FEDERATED_COLLECTIONS ||
      names.some(name => !validateCollectionName(name)) || new Set(names).size !== names.length) {
    throw new SearchServiceError('invalid_search_request', 'Expected a nonempty list of unique collection IDs.', 400);
  }
  return names;
}

// Only a leading, explicit scope instruction can narrow an otherwise unscoped question.
function scopeInQuestion(query: string | undefined, mounted: Iterable<[string, string]>) {
  const match = typeof query === 'string' && (
    /^(?:search|find|look in)\s+(.{1,140}?)\s+(?:for|about)\s+(.+)$/i.exec(query.trim()) ??
    /^([^:]{1,140}):\s+(.+)$/.exec(query.trim())
  );
  if (!match) return;
  const normalize = (text: string) => text.toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const lookup = new Map<string, Set<string>>();
  for (const [collection, dataset] of mounted) {
    for (const label of [collection, dataset]) {
      const words = normalize(label).split(' ');
      for (let i = 0; i === 0 || i < words.length - 1; i++) {
        const phrase = words.slice(i).join(' ');
        const ids = lookup.get(phrase) ?? new Set<string>();
        ids.add(collection);
        lookup.set(phrase, ids);
      }
    }
  }
  const names = new Set<string>();
  for (const label of match[1]!.split(/\s+and\s+|,/i)) {
    const ids = lookup.get(normalize(label).replace(/^the /, ''));
    if (ids?.size !== 1) return;
    names.add([...ids][0]!);
  }
  return { names: [...names], query: match[2]!.trim() };
}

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
  /** Request timeout in milliseconds (default 25,000 ms). */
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
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 25_000;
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
    allowStatuses?: readonly number[],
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
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new SearchServiceError(
        'rate_limited', 'Too many search requests. Try again shortly.', 429,
        response.headers.get('Retry-After') ?? undefined,
      );
    }
    if (response.status >= 500 && !allowStatuses?.includes(response.status)) {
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

  private async tryBulkCatalogs(
    targets: ReadonlyArray<[string, string | undefined]>,
    signal?: AbortSignal,
  ): Promise<{
    resolved: Map<string, SereneDbCatalogMeta>;
    bulkSupported: boolean;
    remaining: Array<[string, string | undefined]>;
  }> {
    const resolved = new Map<string, SereneDbCatalogMeta>();
    if (targets.length <= 3) {
      return { resolved, bulkSupported: false, remaining: [...targets] };
    }
    let status: number;
    let data: any;
    try {
      ({ status, data } = await this.requestJson('GET', '/v1/catalogs', undefined, signal));
    } catch {
      return { resolved, bulkSupported: false, remaining: [...targets] };
    }
    if (status !== 200 || !isObject(data)) {
      return { resolved, bulkSupported: false, remaining: [...targets] };
    }
    const collectionsMap = isObject(data.collections) && !Array.isArray(data.collections)
      ? (data.collections as Record<string, unknown>)
      : undefined;
    const defaultMeta: SereneDbCatalogMeta = { ...data, ...validateCatalogMetadata(status, data) };
    if (!collectionsMap) {
      // Legacy /v1/catalogs response without a `collections` map: reuse it for the default key if requested.
      const remaining: Array<[string, string | undefined]> = [];
      for (const [key, col] of targets) {
        if (col === undefined) {
          this.setCachedCatalogMeta(undefined, defaultMeta);
          resolved.set(key, defaultMeta);
        } else {
          remaining.push([key, col]);
        }
      }
      return { resolved, bulkSupported: false, remaining };
    }
    const requestedNames = new Set<string>();
    for (const [, col] of targets) {
      if (col && col !== 'default') requestedNames.add(col);
    }
    this.setCachedCatalogMeta(undefined, defaultMeta);
    const parsedEntries = new Map<string, SereneDbCatalogMeta>();
    for (const [colName, rawEntry] of Object.entries(collectionsMap)) {
      if (!isObject(rawEntry)) continue;
      const validCol = validateCollectionName(colName);
      if (!validCol) continue;
      const entryMeta: SereneDbCatalogMeta = {
        ...(rawEntry as Record<string, unknown>),
        ...validateCatalogMetadata(200, rawEntry),
      };
      parsedEntries.set(validCol, entryMeta);
      if (!requestedNames.has(validCol)) {
        this.setCachedCatalogMeta(validCol, entryMeta);
      }
    }
    // Insert requested collections last so they are never evicted by unrequested entries when > 32 exist.
    for (const colName of requestedNames) {
      const entryMeta = parsedEntries.get(colName);
      if (entryMeta) this.setCachedCatalogMeta(colName, entryMeta);
    }
    const remaining: Array<[string, string | undefined]> = [];
    for (const [key, col] of targets) {
      if (col === undefined || col === 'default') {
        this.setCachedCatalogMeta(col, defaultMeta);
        resolved.set(key, defaultMeta);
      } else if (parsedEntries.has(col)) {
        resolved.set(key, parsedEntries.get(col)!);
      } else {
        remaining.push([key, col]);
      }
    }
    return { resolved, bulkSupported: true, remaining };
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
    const bulkTargets: Array<[string, string | undefined]> = groupList.map((group) => [
      this.collectionKey(group.rawCol),
      group.rawCol,
    ]);
    const bulk = await this.tryBulkCatalogs(bulkTargets, options.signal);
    const remainingByKey = new Map<string, SereneDbCatalogMeta>(bulk.resolved);
    if (bulk.remaining.length > 0) {
      const fetched = await Promise.all(
        bulk.remaining.map(async ([key, col]) => ({
          key,
          meta: await this.catalogs(options.signal, undefined, col),
        })),
      );
      for (const item of fetched) remainingByKey.set(item.key, item.meta);
    }
    const metas = groupList.map((group) => remainingByKey.get(this.collectionKey(group.rawCol))!);
    const recencySources: string[] = [];
    const identifierSources: string[] = [];
    const filterFields: Array<{ name: string; label?: string; requiresPrefix?: boolean }> = [];
    const dateFields: Array<{ name: string; label?: string }> = [];
    const citedReferenceKinds: string[] = [];
    const citationRoles: string[] = [];
    const seenRecency = new Set<string>();
    const seenIdentifier = new Set<string>();
    const seenFilter = new Set<string>();
    const seenDate = new Set<string>();
    const seenCitedKinds = new Set<string>();
    const seenCitationRoles = new Set<string>();
    const configVersions: Record<string, string> = {};
    for (let i = 0; i < groupList.length; i++) {
      const group = groupList[i]!;
      const meta = metas[i]!;
      const colName =
        (group.rawCol && group.rawCol !== 'default' ? group.rawCol : meta.collection) ??
        'default';
      configVersions[colName] = meta.configVersion;
      const scoped = scopedCatalogMetadata(snapshot, audience, meta, group.sourceIds, maps);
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
      for (const kind of scoped.citedReferenceKinds ?? []) {
        if (!seenCitedKinds.has(kind)) {
          seenCitedKinds.add(kind);
          citedReferenceKinds.push(kind);
        }
      }
      for (const role of scoped.citationRoles ?? []) {
        if (!seenCitationRoles.has(role)) {
          seenCitationRoles.add(role);
          citationRoles.push(role);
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
      ...(citedReferenceKinds.length > 0 ? { citedReferenceKinds } : {}),
      ...(citationRoles.length > 0 ? { citationRoles } : {}),
    };
  }

  async search(
    request: SereneDbSearchRequestInput,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    request = { ...request, sort: normalizeSearchSort(request.sort) };
    if (request.filters !== undefined && !isObject(request.filters)) {
      throw new SearchServiceError('invalid_search_request', 'Search filters must be an object when supplied.', 400);
    }
    normalizeFiltersAll(request.filters_all);
    normalizeCitationRoles(request.citation_roles);
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    validateCollectionName(request.collection);
    validateCollectionName(snapshot?.searchCollection);

    // Single-catalog multi-source search without dataset/source_id fans out across all
    // disclosed collections/sources of that catalog instead of refusing with HTTP 400.
    const hasSourceIdFilter = isObject(request.filters) && Object.hasOwn(request.filters, 'source_id');
    const names = requestedCollections(request);
    if (request.collections !== undefined && (request.dataset || hasSourceIdFilter)) {
      throw new SearchServiceError('invalid_search_request', 'Use a dataset or source filter independently of collections.', 400);
    }
    if (request.resultMode === 'by_collection' && (request.dataset || hasSourceIdFilter)) {
      throw new SearchServiceError('invalid_search_request', 'Separate collection lists require collection scope.', 400);
    }
    if (snapshot && !request.dataset && !hasSourceIdFilter) {
      const probeMaps = buildCatalogMaps(snapshot, audience);
      const singleSource = probeMaps.mappedSourceIds.size === 1;
      if (singleSource && request.collection) {
        const target = probeMaps.sourceTargets.get([...probeMaps.mappedSourceIds][0]!);
        resolveCollection(request, snapshot, target);
      }
      if (probeMaps.mappedSourceIds.size > 1 || (names && !request.collection) || request.resultMode === 'by_collection') {
        if (snapshot.capabilities?.search === false) {
          throw new SearchServiceError(
            'search_not_indexed',
            `Catalog '${snapshot.id}' does not have an active SereneDB search index.`,
            400,
          );
        }
        const fanout = await this.searchAll(request, {
          snapshots: [snapshot],
          audience,
          explicitCatalogIds: false,
          signal: options.signal,
        });
        return {
          ...fanout,
          ...(snapshot.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
          ...(snapshot.availabilitySummaries ? { availability: snapshot.availabilitySummaries } : {}),
        };
      }
    }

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
      const target = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
      const withheld = targetAlias ? maps.keyEvidence.get(targetAlias)?.withheld : undefined;
      validatePredicatesAgainstAllowed(request, allowed, meta, target);
      const searchFields: SearchFieldScope | undefined = publicSearchFieldScope(allowed, target, meta, withheld);
      const pkDisclosed =
        snapshot && targetAlias
          ? resolveKeyDisclosure(maps.keyEvidence.get(targetAlias), target, allowed, meta?.preparedFields.key).pkDisclosed
          : true;
      const wire = buildWirePayload(request, datasetSourceId, meta?.configVersion, searchFields, collection);

      let status: number;
      let data: any;
      let usedInterpreted = false;
      if (shouldAttemptInterpretedSearch(request, meta)) {
        const interpretedWire = buildInterpretedWirePayload(wire, request);
        const interpRes = await this.requestJson(
          'POST',
          '/v1/search/interpreted',
          interpretedWire,
          options.signal,
          undefined,
          [501],
        );
        const fallbackStatus =
          interpRes.status === 404 ||
          interpRes.status === 405 ||
          interpRes.status === 501 ||
          interpRes.status === 400;
        if (fallbackStatus) {
          ({ status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal));
        } else if (
          interpRes.status === 200 &&
          wire.configVersion &&
          (effectiveAllowed !== null || typeof interpRes.data?.configVersion === 'string') &&
          interpRes.data?.configVersion !== wire.configVersion
        ) {
          return { status: 409, data: interpRes.data, wire, meta, searchFields, usedInterpreted: false };
        } else if (
          interpRes.status === 200 &&
          !isInterpretedResponseDisclosed(
            interpRes.data?.request ?? interpRes.data?.effective_request,
            allowed,
            target,
            meta,
            searchFields,
            typeof wire.source_id === 'string' ? wire.source_id : undefined,
            pkDisclosed,
          )
        ) {
          // Fail closed: planner injected undisclosed predicates or dropped search_fields; fall back to literal /v1/search.
          ({ status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal));
        } else {
          status = interpRes.status;
          data = interpRes.data;
          usedInterpreted = status === 200;
        }
      } else {
        ({ status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal));
      }

      if (status === 200 && wire.configVersion && (effectiveAllowed !== null || typeof data?.configVersion === 'string') &&
          data?.configVersion !== wire.configVersion) {
        return { status: 409, data, wire, meta, searchFields, usedInterpreted };
      }
      return { status, data, wire, meta, searchFields, usedInterpreted };
    };
    let { status, data, wire, meta, searchFields, usedInterpreted } = await send(initialMeta);
    if (status === 409) this.clearCatalogMeta(collection, meta);
    if (status === 409 && !callerPinnedCv) {
      ({ status, data, wire, meta, searchFields, usedInterpreted } = await send(await this.catalogs(options.signal, undefined, collection)));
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
    const responseReq = data.request ?? data.effective_request;
    const scoreVerified = Boolean(searchFields && searchFieldScopesMatch(searchFields, responseReq?.search_fields));
    return {
      status: 'succeeded',
      engine: {
        id: 'serenedb',
        configVersion: data.configVersion ?? null,
      },
      request: responseReq ?? wire,
      ...(usedInterpreted && isObject(data.interpretation) ? { interpretation: data.interpretation } : {}),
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
    let names = requestedCollections(request);
    const snapshots = options.snapshots ?? [];
    const explicitCatalogIds = Boolean(options.explicitCatalogIds);

    if (normalizedRequest.filters !== undefined && !isObject(normalizedRequest.filters)) {
      throw new SearchServiceError('invalid_search_request', 'Search filters must be an object when supplied.', 400);
    }
    normalizeFiltersAll(normalizedRequest.filters_all);
    normalizeCitationRoles(normalizedRequest.citation_roles);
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
        let toFetch = missing;
        if (missing.length > 3) {
          const bulk = await this.tryBulkCatalogs(missing, options.signal);
          for (const [k, meta] of bulk.resolved) results.set(k, meta);
          if (bulk.bulkSupported) {
            for (const [, col] of bulk.remaining) {
              if (explicitCatalogIds && col && col !== 'default') {
                throw new SearchServiceError(
                  'unknown_collection',
                  `Unknown search collection '${col}'.`,
                  404,
                );
              }
            }
            toFetch = [];
          } else {
            toFetch = bulk.remaining;
          }
        }
        if (toFetch.length > 0) {
          const fetched = await Promise.allSettled(
            toFetch.map(async ([key, col]) => ({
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
      }
      return results;
    };

    const preparedSnapshots: Array<{
      snap: CatalogSnapshot;
      effAudience: CatalogAudience;
      maps: ReturnType<typeof buildCatalogMaps>;
      sourceRawCols: Array<{ sourceId: string; rawCol: string | undefined }>;
    }> = [];
    const staticSkippedCatalogs: Array<{ catalogId: string; collection?: string; reason: string }> = [];
    const allRawCollectionKeys: Array<string | undefined> = [];

    let defaultName: string | undefined;
    const requiresNames = names !== undefined || request.resultMode === 'by_collection';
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
      const sourceRawCols = [];
      for (const sourceId of mappedSources) {
        let rawCol = resolveTargetCollection(maps.sourceTargets.get(sourceId), snap);
        if (requiresNames && (!rawCol || rawCol === 'default')) {
          defaultName ??= (await this.catalogs(options.signal)).collection;
          rawCol = defaultName;
        }

        sourceRawCols.push({ sourceId, rawCol });
      }
      if (sourceRawCols.length) preparedSnapshots.push({ snap, effAudience, maps, sourceRawCols });
    }

    if (request.collections === undefined && !names && !request.identifier && !request.dataset &&
        (!request.searchMode || request.searchMode === 'interpreted')) {
      const mounted: Array<[string, string]> = [];
      for (const { maps, sourceRawCols } of preparedSnapshots) {
        for (const { sourceId, rawCol } of sourceRawCols) {
          if (rawCol) mounted.push([rawCol, maps.sourceToAlias.get(sourceId) ?? sourceId]);
        }
      }
      const instruction = scopeInQuestion(request.query, mounted);
      if (instruction) {
        names = instruction.names;
        normalizedRequest.query = instruction.query;
      }
    }
    const selectedNames = names && new Set(names);
    for (const entry of preparedSnapshots) {
      if (selectedNames) entry.sourceRawCols = entry.sourceRawCols.filter(({ rawCol }) => rawCol && selectedNames.has(rawCol));
      for (const { rawCol } of entry.sourceRawCols) allRawCollectionKeys.push(rawCol);
    }

    for (const name of names ?? []) {
      if (!allRawCollectionKeys.includes(name)) {
        throw new SearchServiceError('unknown_collection', `Unknown search collection '${name}' in selected catalogs.`, 404);
      }
    }
    if (preparedSnapshots.length === 0) {
      throw new SearchServiceError(
        'search_not_indexed',
        'No registered catalog has an active SereneDB search index.',
        400,
      );
    }

    if (request.resultMode === 'by_collection') {
      const selected = names ?? [...new Set(allRawCollectionKeys.filter((c): c is string => Boolean(c)))];
      if (selected.length > MAX_FEDERATED_COLLECTIONS || request.weights !== undefined) {
        throw new SearchServiceError('invalid_search_request', 'Separate lists require a bounded selection without fusion weights.', 400);
      }
      const groups = [];
      for (const collection of selected) {
        options.signal?.throwIfAborted();
        const result = await this.searchAll({ ...normalizedRequest, collection, collections: undefined, resultMode: 'ranked' }, options);
        groups.push({ collection, result });
      }
      return { status: 'succeeded', mode: 'by_collection', groups, skippedCatalogs: staticSkippedCatalogs };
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

    let configRefreshes = 0;
    let legacyBySourceFallback = false;
    for (let attempt = 0; attempt < 3; attempt++) {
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
        maps: ReturnType<typeof buildCatalogMaps>;
        resolvedCol: string;
        sourceIds: string[];
        meta: SereneDbCatalogMeta;
      }> = [];

      for (const { snap, effAudience, maps, sourceRawCols } of preparedSnapshots) {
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
            maps,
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
        if (!callerPinnedCvs && configRefreshes === 0) {
          configRefreshes += 1;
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

      const allActiveColsOrder: string[] = [];
      const allActiveColSet = new Set<string>();
      const perSourceBranchesByCol = new Map<string, SourceFanoutBranch[]>();
      const bySourceBranchesByCol = new Map<string, SourceFanoutBranch[]>();
      const addActiveCol = (col: string, snapId: string, meta: SereneDbCatalogMeta) => {
        if (!allActiveColSet.has(col)) {
          allActiveColSet.add(col);
          allActiveColsOrder.push(col);
          collectionMetas.set(col, meta);
          catalogIdsByCollection.set(col, [snapId]);
        } else if (!catalogIdsByCollection.get(col)!.includes(snapId)) {
          catalogIdsByCollection.get(col)!.push(snapId);
        }
      };
      const ownersToBranches = (col: string, owners: readonly FederatedSourceOwner[]): SourceFanoutBranch[] =>
        owners.map((owner) => {
          const withheld = owner.maps.keyEvidence.get(owner.alias)?.withheld;
          const sf = publicSearchFieldScope(owner.allowed, owner.target, owner.meta, withheld);
          return {
            sourceId: owner.sourceId,
            collection: col,
            scope: { source_id: owner.sourceId, ...(sf ? { search_fields: sf } : {}) },
            owner: { ...owner, collectionSearchFields: sf },
          };
        });
      const promoteCollectionToPerSource = (col: string) => {
        if (!collectionScopes[col]) return;
        const promoted =
          bySourceBranchesByCol.get(col) ?? ownersToBranches(col, ownersByCollection.get(col) ?? []);
        bySourceBranchesByCol.delete(col);
        delete collectionScopes[col];
        const idx = collectionsOrder.indexOf(col);
        if (idx >= 0) collectionsOrder.splice(idx, 1);
        perSourceBranchesByCol.set(col, [...(perSourceBranchesByCol.get(col) ?? []), ...promoted]);
      };
      const recordSkippedSources = (
        snapId: string,
        col: string,
        skippedSources: ReadonlyArray<{ sourceId: string; reason: string }>,
      ) => {
        for (const skipped of skippedSources) {
          skippedCatalogs.push({
            catalogId: snapId,
            collection: col,
            reason: `${skipped.sourceId}:${skipped.reason}`,
          });
        }
      };

      for (const { snap, effAudience, maps, resolvedCol, sourceIds, meta } of groupedCandidates) {
        const evalResult = evaluateCollectionSourcesForFanout(
          snap,
          effAudience,
          normalizedRequest,
          meta,
          resolvedCol,
          sourceIds,
          maps,
        );
        if (evalResult.mode === 'ineligible') {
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

        if (!allActiveColSet.has(resolvedCol) && allActiveColsOrder.length >= MAX_FEDERATED_COLLECTIONS) {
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

        const candidateOwners =
          evalResult.mode === 'per_source'
            ? evalResult.branches.map((b) => b.owner)
            : evalResult.owners;
        for (const owner of candidateOwners) {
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
        addActiveCol(resolvedCol, snap.id, meta);

        if (
          evalResult.mode === 'per_source' ||
          (evalResult.mode === 'by_source' && legacyBySourceFallback) ||
          perSourceBranchesByCol.has(resolvedCol)
        ) {
          promoteCollectionToPerSource(resolvedCol);
          const nextBranches: SourceFanoutBranch[] =
            evalResult.mode === 'per_source' || evalResult.mode === 'by_source'
              ? evalResult.branches
              : ownersToBranches(resolvedCol, evalResult.owners);
          perSourceBranchesByCol.set(resolvedCol, [
            ...(perSourceBranchesByCol.get(resolvedCol) ?? []),
            ...nextBranches,
          ]);
          ownersByCollection.set(resolvedCol, [
            ...(ownersByCollection.get(resolvedCol) ?? []),
            ...nextBranches.map((b) => b.owner),
          ]);
          recordSkippedSources(snap.id, resolvedCol, evalResult.skippedSources);
        } else if (!collectionScopes[resolvedCol]) {
          collectionsOrder.push(resolvedCol);
          collectionScopes[resolvedCol] = { ...evalResult.scope };
          ownersByCollection.set(resolvedCol, [...evalResult.owners]);
          if (evalResult.mode === 'by_source') {
            bySourceBranchesByCol.set(resolvedCol, [...evalResult.branches]);
          }
          recordSkippedSources(snap.id, resolvedCol, evalResult.skippedSources);
        } else {
          // Two catalogs share one collection with disjoint sources.
          const existingScope = collectionScopes[resolvedCol]!;
          const existingOwners = ownersByCollection.get(resolvedCol) ?? [];
          const incomingOwners = evalResult.owners;
          const canStayHomogeneous =
            !bySourceBranchesByCol.has(resolvedCol) &&
            evalResult.mode === 'homogeneous' &&
            evalResult.skippedSources.length === 0 &&
            (existingScope.search_fields === undefined
              ? evalResult.scope.search_fields === undefined
              : searchFieldScopesMatch(existingScope.search_fields, evalResult.scope.search_fields));
          if (canStayHomogeneous) {
            delete existingScope.source_id;
            const colOwners = [...existingOwners, ...incomingOwners];
            for (const o of colOwners) o.collectionSearchFields = existingScope.search_fields;
            ownersByCollection.set(resolvedCol, colOwners);
          } else {
            const existingBranches =
              bySourceBranchesByCol.get(resolvedCol) ?? ownersToBranches(resolvedCol, existingOwners);
            const incomingBranches =
              evalResult.mode === 'by_source'
                ? evalResult.branches
                : ownersToBranches(resolvedCol, incomingOwners);
            const combinedBranches = [...existingBranches, ...incomingBranches];
            if (!legacyBySourceFallback && combinedBranches.length <= MAX_SEARCH_FIELD_SOURCES) {
              const bySourceSf = buildBySourceSearchFieldScope(combinedBranches, meta);
              collectionScopes[resolvedCol] = { search_fields: bySourceSf };
              const colOwners = combinedBranches.map((b) => ({
                ...b.owner,
                collectionSearchFields: bySourceSf,
              }));
              ownersByCollection.set(resolvedCol, colOwners);
              bySourceBranchesByCol.set(resolvedCol, combinedBranches);
            } else {
              promoteCollectionToPerSource(resolvedCol);
              perSourceBranchesByCol.set(resolvedCol, [
                ...(perSourceBranchesByCol.get(resolvedCol) ?? []),
                ...incomingBranches,
              ]);
              ownersByCollection.set(resolvedCol, [
                ...(ownersByCollection.get(resolvedCol) ?? []),
                ...incomingBranches.map((b) => b.owner),
              ]);
            }
          }
          recordSkippedSources(snap.id, resolvedCol, evalResult.skippedSources);
        }
      }

      if (allActiveColsOrder.length === 0) {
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
      for (const col of allActiveColsOrder) {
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

      // Validate global federated request invariants (window, weights, hybrid, filters, etc.) across all active collections.
      const globalValidated = buildFederatedWirePayload(
        normalizedRequest,
        allActiveColsOrder,
        wireConfigVersions,
        collectionScopes,
      );
      const reqLimit = globalValidated.limit as number;
      const reqPage = globalValidated.page as number;
      const cleanWeights = (globalValidated.weights as Record<string, number> | undefined) ?? {};
      const perSourceBranches: SourceFanoutBranch[] = [];
      for (const col of allActiveColsOrder) {
        const list = perSourceBranchesByCol.get(col);
        if (list) perSourceBranches.push(...list);
      }
      const hasPerSource = perSourceBranches.length > 0;

      // Build federated wire payload(s) for homogeneous & by_source collections (if any).
      let fedWire: Record<string, unknown> | undefined;
      let fedPageWires: Record<string, unknown>[] = [];
      if (collectionsOrder.length > 0) {
        const fedCvs: Record<string, string> = {};
        const fedWeights: Record<string, number> = {};
        for (const col of collectionsOrder) {
          fedCvs[col] = wireConfigVersions[col]!;
          if (cleanWeights[col] !== undefined) fedWeights[col] = cleanWeights[col]!;
        }
        if (hasPerSource) {
          const neededRows = Math.min(MAX_FEDERATED_WINDOW, reqPage * reqLimit + 1);
          const fedPageSize = Math.min(50, neededRows);
          const fedPages = neededRows > 50 ? [1, 2] : [1];
          fedPageWires = fedPages.map((p) =>
            buildFederatedWirePayload(
              {
                ...normalizedRequest,
                weights: Object.keys(fedWeights).length > 0 ? fedWeights : undefined,
                limit: fedPageSize,
                page: p,
              },
              collectionsOrder,
              fedCvs,
              collectionScopes,
            ),
          );
          fedWire = fedPageWires[0]!;
        } else {
          fedWire = buildFederatedWirePayload(
            {
              ...normalizedRequest,
              weights: Object.keys(fedWeights).length > 0 ? fedWeights : undefined,
            },
            collectionsOrder,
            fedCvs,
            collectionScopes,
          );
          fedPageWires = [fedWire];
        }
      }

      const executeSingleFederatedPage = async (
        pageWire: Record<string, unknown>,
      ): Promise<{
        status: number;
        data: any;
        usedInterpreted: boolean;
      }> => {
        const direct = names?.length === 1 && !hasPerSource ? names[0] : undefined;
        const sendPage = async (path: string, wire: Record<string, unknown>, allow?: number[]) => {
          if (!direct) return this.requestJson('POST', path, wire, options.signal, undefined, allow);
          const { collections, collection_scopes, configVersions, weights, ...common } = wire;
          const scopes = collection_scopes as Record<string, Record<string, unknown>>;
          const native = { ...common, ...scopes[direct], collection: direct, configVersion: wireConfigVersions[direct] };
          const response = await this.requestJson('POST', path, native, options.signal, undefined, allow);
          if (response.status !== 200) return response;
          const data = response.data;
          if (data?.collection !== direct || typeof data.configVersion !== 'string') {
            throw new SearchServiceError('search_error', 'Single-collection search returned a mismatched scope or missing version.', 502);
          }
          const observed = data.request ?? data.effective_request;
          return { status: 200, data: {
            ...data, fusion: { method: 'single_collection' }, configVersions: { [direct]: data.configVersion },
            request: observed && { ...observed, collection: direct, collection_scopes: { [direct]: observed } },
          } };
        };
        const fedMetas = collectionsOrder.map((col) => collectionMetas.get(col));
        if (shouldAttemptInterpretedSearch(normalizedRequest, fedMetas)) {
          const interpWire = buildInterpretedWirePayload(pageWire, normalizedRequest);
          const interpRes = await sendPage('/v1/search/interpreted', interpWire, [501]);
          if (
            interpRes.status === 404 ||
            interpRes.status === 405 ||
            interpRes.status === 501 ||
            interpRes.status === 400
          ) {
            const lit = await sendPage('/v1/search', pageWire);
            return { ...lit, usedInterpreted: false };
          }
          if (interpRes.status === 200) {
            const skipped = new Set<string>();
            if (Array.isArray(interpRes.data?.skippedCollections)) {
              for (const item of interpRes.data.skippedCollections) {
                if (isObject(item) && typeof item.collection === 'string') skipped.add(item.collection);
              }
            }
            // Detect configVersions drift before disclosure verification so stale configs cleanly refresh (409).
            const respCvs = isObject(interpRes.data?.configVersions)
              ? (interpRes.data.configVersions as Record<string, unknown>)
              : undefined;
            for (const col of collectionsOrder) {
              const expected = wireConfigVersions[col];
              const hasRestrictedOwner = (ownersByCollection.get(col) ?? []).some((o) => o.allowed !== null);
              const observed = respCvs ? respCvs[col] : undefined;
              if (skipped.has(col) && observed === undefined) continue;
              if (expected && (hasRestrictedOwner || typeof observed === 'string') && observed !== expected) {
                return { status: 409, data: interpRes.data, usedInterpreted: false };
              }
            }
            if (
              !isInterpretedFederatedResponseDisclosed(
                interpRes.data?.request ?? interpRes.data?.effective_request,
                collectionsOrder,
                collectionScopes,
                ownersByCollection,
                skipped,
              )
            ) {
              const lit = await sendPage('/v1/search', pageWire);
              return { ...lit, usedInterpreted: false };
            }
            return { status: 200, data: interpRes.data, usedInterpreted: true };
          }
          return { ...interpRes, usedInterpreted: false };
        }
        const lit = await sendPage('/v1/search', pageWire);
        return { ...lit, usedInterpreted: false };
      };

      const executeFederated = async (): Promise<{
        status: number;
        data: any;
        usedInterpreted: boolean;
      }> => {
        if (!fedWire) return { status: 200, data: null, usedInterpreted: false };
        if (fedPageWires.length === 1) {
          return executeSingleFederatedPage(fedPageWires[0]!);
        }
        const allFedHits: any[] = [];
        let lastData: any = null;
        let usedInterpreted = false;
        let pageLimitReached = false;
        let lastHasMore = false;
        for (const pageWire of fedPageWires) {
          const res = await executeSingleFederatedPage(pageWire);
          if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
            return res;
          }
          lastData = res.data;
          if (res.usedInterpreted) usedInterpreted = true;
          if (res.data.pageLimitReached) pageLimitReached = true;
          lastHasMore = Boolean(res.data.hasMore);
          if (Array.isArray(res.data.results)) allFedHits.push(...res.data.results);
          if (!lastHasMore) break;
        }
        return {
          status: 200,
          data: lastData ? { ...lastData, results: allFedHits, hasMore: lastHasMore, pageLimitReached } : null,
          usedInterpreted,
        };
      };

      const executePerSourceBranch = async (branch: SourceFanoutBranch) => {
        const expectedCv = wireConfigVersions[branch.collection]!;
        const neededRows = Math.min(MAX_FEDERATED_WINDOW, reqPage * reqLimit + 1);
        const pageSize = Math.min(50, neededRows);
        const pagesToFetch = neededRows > 50 ? [1, 2] : [1];
        const allHits: any[] = [];
        let lastRequest: any;
        let lastCv: string | undefined;
        let lastInterp: Record<string, unknown> | undefined;
        let pageLimitReached = false;
        let branchHasMore = false;

        for (const p of pagesToFetch) {
          const branchInput: SereneDbSearchRequestInput = {
            ...normalizedRequest,
            limit: pageSize,
            page: p,
          };
          const wire = buildWirePayload(
            branchInput,
            branch.sourceId,
            expectedCv,
            branch.scope.search_fields,
            branch.collection,
          );
          let resStatus: number;
          let resData: any;
          let usedInterp = false;
          if (shouldAttemptInterpretedSearch(normalizedRequest, branch.owner.meta)) {
            const interpWire = buildInterpretedWirePayload(wire, normalizedRequest);
            const interpRes = await this.requestJson(
              'POST',
              '/v1/search/interpreted',
              interpWire,
              options.signal,
              undefined,
              [501],
            );
            if (
              interpRes.status === 404 ||
              interpRes.status === 405 ||
              interpRes.status === 501 ||
              interpRes.status === 400
            ) {
              ({ status: resStatus, data: resData } = await this.requestJson('POST', '/v1/search', wire, options.signal));
            } else if (
              interpRes.status === 200 &&
              expectedCv &&
              (branch.owner.allowed !== null || typeof interpRes.data?.configVersion === 'string') &&
              interpRes.data?.configVersion !== expectedCv
            ) {
              return { branch, status: 409, data: interpRes.data, hits: [], wire, request: undefined, interpretation: undefined, pageLimitReached: false, hasMore: false };
            } else if (
              interpRes.status === 200 &&
              !isInterpretedResponseDisclosed(
                interpRes.data?.request ?? interpRes.data?.effective_request,
                branch.owner.allowed,
                branch.owner.target,
                branch.owner.meta,
                branch.scope.search_fields,
                branch.sourceId,
                resolveKeyDisclosure(
                  branch.owner.maps.keyEvidence.get(branch.owner.alias),
                  branch.owner.target,
                  branch.owner.allowed,
                  branch.owner.meta.preparedFields.key,
                ).pkDisclosed,
              )
            ) {
              ({ status: resStatus, data: resData } = await this.requestJson('POST', '/v1/search', wire, options.signal));
            } else {
              resStatus = interpRes.status;
              resData = interpRes.data;
              usedInterp = resStatus === 200;
            }
          } else {
            ({ status: resStatus, data: resData } = await this.requestJson('POST', '/v1/search', wire, options.signal));
          }

          if (resStatus === 409) {
            return { branch, status: 409, data: resData, hits: [], wire, request: undefined, interpretation: undefined, pageLimitReached: false, hasMore: false };
          }
          if (
            resStatus === 200 &&
            expectedCv &&
            (branch.owner.allowed !== null || typeof resData?.configVersion === 'string') &&
            resData?.configVersion !== expectedCv
          ) {
            return { branch, status: 409, data: resData, hits: [], wire, request: undefined, interpretation: undefined, pageLimitReached: false, hasMore: false };
          }
          if (resStatus !== 200 || !resData || typeof resData !== 'object') {
            return { branch, status: resStatus, data: resData, hits: [], wire, request: undefined, interpretation: undefined, pageLimitReached: false, hasMore: false };
          }
          lastRequest = resData.request ?? resData.effective_request ?? wire;
          if (typeof resData.configVersion === 'string') lastCv = resData.configVersion;
          if (usedInterp && isObject(resData.interpretation)) lastInterp = resData.interpretation;
          if (resData.pageLimitReached) pageLimitReached = true;
          branchHasMore = Boolean(resData.hasMore);
          const pageHits = Array.isArray(resData.results) ? resData.results : [];
          allHits.push(...pageHits);
          if (!branchHasMore) break;
        }

        return {
          branch,
          status: 200,
          data: { configVersion: lastCv ?? expectedCv, request: lastRequest },
          hits: allHits,
          wire: lastRequest,
          request: lastRequest,
          interpretation: lastInterp,
          pageLimitReached,
          hasMore: branchHasMore,
        };
      };

      const [fedRes, ...branchResults] = await Promise.all([
        executeFederated(),
        ...perSourceBranches.map((branch) => executePerSourceBranch(branch)),
      ]);

      let status = fedRes.status;
      const data = fedRes.data;

      // Verify returned configVersions map against sent configVersions to detect silent drift
      const driftedSet = new Set<string>();
      const serverSkippedCols = new Set<string>();
      if (fedWire && status === 200 && data && typeof data === 'object') {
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
            driftedSet.add(col);
          }
        }
        if (driftedSet.size > 0) {
          status = 409;
        }
      }

      for (const br of branchResults) {
        if (br.status === 409) {
          driftedSet.add(br.branch.collection);
        }
      }

      if (status === 409 || driftedSet.size > 0) {
        const rawStale = Array.isArray(data?.staleCollections)
          ? (data.staleCollections as unknown[]).filter(
              (c): c is string => typeof c === 'string' && collectionMetas.has(c),
            )
          : [];
        const staleCols =
          driftedSet.size > 0
            ? [...driftedSet]
            : rawStale.length > 0
              ? rawStale
              : allActiveColsOrder;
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
        if (!callerPinnedCvs && configRefreshes === 0) {
          configRefreshes += 1;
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

      if (
        fedWire &&
        status === 400 &&
        !legacyBySourceFallback &&
        bySourceBranchesByCol.size > 0 &&
        [...bySourceBranchesByCol.values()].every((branches) => branches.length <= MAX_LEGACY_PER_SOURCE_FALLBACK) &&
        /\b(?:by_source|search_fields)\b/i.test(String(data?.error ?? ''))
      ) {
        legacyBySourceFallback = true;
        continue;
      }

      if (fedWire) {
        if (status === 400) {
          throw new SearchServiceError('invalid_search_request', String(data?.error ?? 'Invalid search parameters.'), 400);
        }
        if (status === 404) {
          throw new SearchServiceError('unknown_collection', String(data?.error ?? 'Unknown search collection.'), 404);
        }
        if (status !== 200 || !data || typeof data !== 'object') {
          throw new SearchServiceError('search_error', `SereneDB /v1/search returned HTTP ${status}.`, 502);
        }
      }

      for (const br of branchResults) {
        if (br.status === 400) {
          throw new SearchServiceError('invalid_search_request', String(br.data?.error ?? 'Invalid search parameters.'), 400);
        }
        if (br.status === 404) {
          throw new SearchServiceError('unknown_collection', String(br.data?.error ?? `Unknown search collection '${br.branch.collection}'.`), 404);
        }
        if (br.status !== 200) {
          throw new SearchServiceError('search_error', `SereneDB /v1/search returned HTTP ${br.status}.`, 502);
        }
      }

      if (fedWire && Array.isArray(data.skippedCollections)) {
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

      const fedRespReq = fedWire ? (data?.request ?? data?.effective_request) : undefined;
      const observedScopes =
        fedWire && isObject(fedRespReq?.collection_scopes)
          ? (fedRespReq.collection_scopes as Record<string, any>)
          : undefined;
      const fedResults = fedWire
        ? sanitizeFederatedSearchResults(data.results, ownersByCollectionAndSource, observedScopes)
        : [];
      const returnedConfigVersions: Record<string, string> = {
        ...wireConfigVersions,
        ...(fedWire && isObject(data.configVersions) ? (data.configVersions as Record<string, string>) : {}),
      };
      for (const br of branchResults) {
        if (typeof br.data?.configVersion === 'string') {
          returnedConfigVersions[br.branch.collection] = br.data.configVersion;
        }
      }

      if (!hasPerSource) {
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
          request: fedRespReq ?? fedWire,
          ...(fedRes.usedInterpreted && isObject(data.interpretation) ? { interpretation: data.interpretation } : {}),
          results: fedResults,
          hasMore: Boolean(data.hasMore),
          pageLimitReached: Boolean(data.pageLimitReached),
          ...(data.verificationLimitReached ? { verificationLimitReached: true } : {}),
          configVersion: typeof data.configVersion === 'string' ? data.configVersion : null,
          configVersions: returnedConfigVersions,
        };
      }

      const fusionBranches: Array<{ hits: Record<string, unknown>[]; weight: number }> = [];
      if (fedResults.length > 0) {
        fusionBranches.push({ hits: fedResults, weight: 1 });
      }
      const sourceScopesReport: Record<string, Record<string, unknown>> = {};
      let anyBranchHasMore = Boolean(fedWire && data?.hasMore);
      let anyPageLimitReached = Boolean(fedWire && data?.pageLimitReached);
      let firstInterpretation: Record<string, unknown> | undefined =
        fedRes.usedInterpreted && isObject(data?.interpretation) ? data.interpretation : undefined;

      for (const br of branchResults) {
        const col = br.branch.collection;
        const sid = br.branch.sourceId;
        const branchOwnerMap = new Map<string, FederatedSourceOwner>([[`${col}\0${sid}`, br.branch.owner]]);
        const normalizedHits = br.hits
          .filter((h) => isObject(h) && !Array.isArray(h))
          .map((h) => {
            if (h.collection === undefined && h.source_id === sid) {
              return { ...h, collection: col };
            }
            return h;
          });
        const branchObservedScopes: Record<string, any> = {
          [col]: {
            source_id: sid,
            ...(isObject(br.request?.search_fields) ? { search_fields: br.request.search_fields } : {}),
          },
        };
        const sanitizedBranchHits = sanitizeFederatedSearchResults(
          normalizedHits,
          branchOwnerMap,
          branchObservedScopes,
        );
        fusionBranches.push({
          hits: sanitizedBranchHits,
          weight: cleanWeights[col] ?? 1,
        });
        sourceScopesReport[`${col}:${sid}`] = {
          collection: col,
          source_id: sid,
          ...(br.branch.scope.search_fields ? { search_fields: br.branch.scope.search_fields } : {}),
        };
        if (br.hasMore) anyBranchHasMore = true;
        if (br.pageLimitReached) anyPageLimitReached = true;
        if (!firstInterpretation && br.interpretation) firstInterpretation = br.interpretation;
      }

      const fused = fuseBranchSearchResults(fusionBranches, {
        limit: reqLimit,
        page: reqPage,
        sort: normalizedRequest.sort as 'relevance' | 'recency',
        dateField: normalizedRequest.date_field,
      });

      const mergedRequest: Record<string, unknown> = {
        ...globalValidated,
        ...(Object.keys(sourceScopesReport).length > 0 ? { source_scopes: sourceScopesReport } : {}),
      };

      return {
        status: 'succeeded',
        mode: 'cross_catalog',
        engine: {
          id: 'serenedb',
          configVersions: returnedConfigVersions,
        },
        catalogIds: finalCatalogIds,
        skippedCatalogs,
        fusion: { method: 'rrf', k: 60, branchLimit: 100 },
        request: mergedRequest,
        ...(firstInterpretation ? { interpretation: firstInterpretation } : {}),
        results: fused.results,
        hasMore: fused.hasMore || anyBranchHasMore,
        pageLimitReached: anyPageLimitReached,
        ...(fedWire && data?.verificationLimitReached ? { verificationLimitReached: true } : {}),
        configVersion:
          (fedWire && typeof data?.configVersion === 'string' ? data.configVersion : null) ??
          (allActiveColsOrder.length === 1 ? returnedConfigVersions[allActiveColsOrder[0]!] ?? null : null),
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
    if (request.filters !== undefined && !isObject(request.filters)) {
      throw new SearchServiceError('invalid_search_request', 'Search filters must be an object when supplied.', 400);
    }
    normalizeFiltersAll(request.filters_all);
    normalizeCitationRoles(request.citation_roles);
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
      const target = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
      const withheld = targetAlias ? maps.keyEvidence.get(targetAlias)?.withheld : undefined;
      validatePredicatesAgainstAllowed(request, allowed, meta, target);
      innerRequest = buildFacetInnerRequest(request, datasetSourceId, publicSearchFieldScope(allowed, target, meta, withheld));
      const requestedFields = admittedFacetFields(request, explicitField, allowed, meta, target);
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
