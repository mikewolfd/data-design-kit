import { parseMetadata } from '../domain/exact';
import type { CatalogAudience, CatalogSnapshot } from '../domain/types';
import type { CloudflareServiceFetcherLike, SearchEnginePort, SereneDbSearchRequestInput } from './ports';
import { readBoundedBody } from './shared';
import {
  admittedFacetFields, buildFacetInnerRequest, buildSingleFacetWire, buildWirePayload, getAllowed, normalizeSearchSort,
  projectSearchRecord, publicSearchFieldScope, recordKeyDisclosure, resolveRecordScope, resolveScopeAndAllowed,
  sanitizeSearchResults, scopedCatalogMetadata, searchFieldScopesMatch, SearchServiceError, validateCatalogMetadata,
  validatePredicatesAgainstAllowed, type SearchFieldScope, type SereneDbCatalogMeta,
} from './serenedb-policy';

export { decodeSereneDbMemberKey, normalizeSereneDbSourceId, SearchServiceError } from './serenedb-policy';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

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
  private readonly baseUrl: string | undefined;
  private readonly serviceBinding: CloudflareServiceFetcherLike | undefined;
  private readonly bearerToken: string | undefined;
  private readonly cfAccessClientId: string | undefined;
  private readonly cfAccessClientSecret: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private cachedCatalogMeta: SereneDbCatalogMeta | undefined;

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

  private clearCatalogMeta(meta: SereneDbCatalogMeta | undefined): void {
    if (this.cachedCatalogMeta === meta) {
      this.cachedCatalogMeta = undefined;
    }
  }

  async catalogs(signal?: AbortSignal, timeoutMsOverride?: number): Promise<SereneDbCatalogMeta> {
    const previous = this.cachedCatalogMeta;
    try {
      const { status, data } = await this.requestJson('GET', '/v1/catalogs', undefined, signal, timeoutMsOverride);
      const meta: SereneDbCatalogMeta = { ...data, ...validateCatalogMetadata(status, data) };
      this.cachedCatalogMeta = meta;
      return meta;
    } catch (error) {
      this.clearCatalogMeta(previous);
      throw error;
    }
  }

  async scopedCatalogMeta(
    snapshot: CatalogSnapshot,
    options: { audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    if (snapshot.capabilities?.search === false) {
      throw new SearchServiceError(
        'search_not_indexed',
        `Catalog '${snapshot.id}' does not have an active SereneDB search index.`,
        400,
      );
    }
    const meta = await this.catalogs(options.signal);
    return scopedCatalogMetadata(snapshot, options.audience ?? snapshot.audience, meta);
  }

  async search(
    request: SereneDbSearchRequestInput,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    request = { ...request, sort: normalizeSearchSort(request.sort) };
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    const { maps, targetAlias, datasetSourceId, effectiveAllowed } = resolveScopeAndAllowed(
      snapshot,
      audience,
      request,
      'search',
    );

    const callerPinnedCv = Boolean(request.configVersion);
    const needsMeta = effectiveAllowed !== null || request.sort === 'recency' || request.date_from || request.date_to;
    const initialMeta = this.cachedCatalogMeta ?? (needsMeta ? await this.catalogs(options.signal) : undefined);
    const send = async (meta: SereneDbCatalogMeta | undefined) => {
      if (effectiveAllowed !== null && meta?.configVersion && callerPinnedCv &&
          request.configVersion !== meta.configVersion) {
        throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
      }
      const allowed = snapshot ? getAllowed(maps, targetAlias, meta) : null;
      validatePredicatesAgainstAllowed(request, allowed, meta);
      const target = datasetSourceId ? maps.sourceTargets.get(datasetSourceId) : undefined;
      const searchFields: SearchFieldScope | undefined = publicSearchFieldScope(allowed, target, meta);
      const wire = buildWirePayload(request, datasetSourceId, meta?.configVersion, searchFields);
      const { status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal);
      if (status === 200 && wire.configVersion && (effectiveAllowed !== null || typeof data?.configVersion === 'string') &&
          data?.configVersion !== wire.configVersion) {
        return { status: 409, data, wire, meta, searchFields };
      }
      return { status, data, wire, meta, searchFields };
    };
    let { status, data, wire, meta, searchFields } = await send(initialMeta);
    if (status === 409) this.clearCatalogMeta(meta);
    if (status === 409 && !callerPinnedCv) {
      ({ status, data, wire, meta, searchFields } = await send(await this.catalogs(options.signal)));
    }
    if (status === 409) {
      this.clearCatalogMeta(meta);
      throw new SearchServiceError('search_conflict', 'Search configuration changed. Refresh the catalog metadata.', 409);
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

  async facets(
    request: SereneDbSearchRequestInput,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    request = { ...request, sort: normalizeSearchSort(request.sort) };
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    const { maps, targetAlias, datasetSourceId, effectiveAllowed } = resolveScopeAndAllowed(
      snapshot,
      audience,
      request,
      'facets',
    );

    const callerPinnedCv = Boolean(request.configVersion);
    const explicitField = typeof request.field === 'string' && request.field.trim() ? request.field.trim() : undefined;

    const deadline = Date.now() + this.timeoutMs;
    const remaining = () => {
      if (Date.now() >= deadline) {
        throw new SearchServiceError('search_unavailable', 'Facet aggregation exceeded timeout budget.', 504);
      }
      return Math.max(1, deadline - Date.now());
    };
    const refresh = () => this.catalogs(options.signal, remaining());
    const needsMeta = !explicitField || effectiveAllowed !== null || request.sort === 'recency' || request.date_from || request.date_to;
    let meta = this.cachedCatalogMeta ?? (needsMeta ? await refresh() : undefined);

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
      let currentCv =
        request.configVersion || meta?.configVersion;
      resolvedConfigVersion = currentCv ?? null;
      let restartFor409 = false;

      for (let i = 0; i < requestedFields.length; i += BATCH_SIZE) {
        const batch = requestedFields.slice(i, i + BATCH_SIZE);
        const responses = await Promise.all(
          batch.map(async (field) => ({
            field,
            ...(await this.requestJson(
              'POST', '/v1/facets', buildSingleFacetWire(field, innerRequest, request, currentCv),
              options.signal, remaining(),
            )),
          })),
        );
        if (responses.some((r) => r.status === 409 || (
          r.status === 200 && currentCv && (allowed !== null || typeof r.data?.configVersion === 'string') &&
          r.data?.configVersion !== currentCv
        ))) {
          this.clearCatalogMeta(meta);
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
          facetsMap[res.field] = Array.isArray(res.data.values) ? res.data.values : [];
          const unavail = Boolean(res.data.countsUnavailable);
          if (unavail) {
            countsUnavailableByField[res.field] = true;
            missingCounts[res.field] = null;
          } else if (typeof res.data.missingCount === 'number') {
            missingCounts[res.field] = res.data.missingCount;
          } else {
            missingCounts[res.field] = null;
          }
          hasMoreByField[res.field] = Boolean(res.data.hasMore);
          afterByField[res.field] = typeof res.data.after === 'string' ? res.data.after : null;
        }
        if (restartFor409) break;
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
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    const scope = resolveRecordScope(recordId, snapshot, audience);
    const { allowed } = scope;
    const meta = this.cachedCatalogMeta ?? (allowed !== null ? await this.catalogs(options.signal) : undefined);
    if (snapshot) scope.allowed = getAllowed(scope.maps, scope.alias, meta);
    const key = recordKeyDisclosure(scope, meta);
    const configVersion = meta?.configVersion;
    const parameters = new URLSearchParams({ id: recordId, ...(configVersion ? { configVersion } : {}) });
    const { status, data } = await this.requestJson(
      'GET',
      `/v1/record?${parameters}`,
      undefined,
      options.signal,
    );
    if (status === 404) {
      return {
        status: 'missing',
        ...(key.pkDisclosed ? { id: recordId } : {}),
        ...(snapshot?.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
      };
    }
    if (status === 409 || (status === 200 && configVersion && (allowed !== null || typeof data?.configVersion === 'string') && data?.configVersion !== configVersion)) {
      this.clearCatalogMeta(meta);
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
