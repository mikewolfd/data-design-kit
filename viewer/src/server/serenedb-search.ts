import type { CatalogAudience, CatalogField, CatalogSnapshot } from '../domain/types';
import type {
  CloudflareServiceFetcherLike,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from './ports';

const ASSEMBLY_EXT = 'urn:ddk:catalog:assembly';
const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export class SearchServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

export function normalizeSereneDbSourceId(datasetAlias: string): string {
  let cleaned = datasetAlias
    .toLowerCase()
    .replace(/\//g, '--')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    cleaned = `ds-${cleaned}`;
  }
  cleaned = cleaned.slice(0, 64).replace(/[-_]+$/g, '');
  if (!SOURCE_ID_RE.test(cleaned)) {
    throw new SearchServiceError('invalid_source_id', `Cannot derive SereneDB source_id for ${datasetAlias}`, 400);
  }
  return cleaned;
}

export function decodeSereneDbMemberKey(
  memberKey: string,
  pkFields: readonly { name: string; logicalType?: string }[],
): Record<string, string | number> {
  if (!pkFields.length) {
    return { member_key: memberKey };
  }
  if (pkFields.length === 1) {
    const f = pkFields[0]!;
    if (f.logicalType === 'integer' && /^-?\d+$/.test(memberKey)) {
      const asNum = Number(memberKey);
      if (Number.isSafeInteger(asNum)) return { [f.name]: asNum };
    }
    return { [f.name]: memberKey };
  }
  const parts: string[] = [];
  let rest = memberKey;
  for (let i = 0; i < pkFields.length - 1; i++) {
    const idx = rest.indexOf(':');
    if (idx < 0) {
      parts.push(rest);
      rest = '';
    } else {
      parts.push(rest.slice(0, idx));
      rest = rest.slice(idx + 1);
    }
  }
  parts.push(rest);

  const out: Record<string, string | number> = {};
  pkFields.forEach((f, idx) => {
    const raw = parts[idx] ?? '';
    if (f.logicalType === 'integer' && /^-?\d+$/.test(raw)) {
      const asNum = Number(raw);
      if (Number.isSafeInteger(asNum)) {
        out[f.name] = asNum;
        return;
      }
    }
    out[f.name] = raw;
  });
  return out;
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
  private cachedConfigVersion: string | undefined;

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
  ): Promise<{ status: number; data: any }> {
    if (!this.baseUrl) {
      throw new SearchServiceError(
        'search_unavailable',
        'Full-text search (SereneDB) is not configured on this instance. Set DDK_SERENEDB_URL or bind SERENEDB.',
        503,
      );
    }
    const url = `${this.baseUrl}${path}`;
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    const init: RequestInit = {
      method,
      headers: this.buildHeaders(payload !== undefined),
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      // Refuse redirects so Bearer / CF-Access headers never leave the configured Droplet/Tunnel origin
      redirect: 'error',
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

    const rawText = await response.text();
    let parsed: any = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { error: this.scrubSecrets(rawText.slice(0, 256)) };
      }
    }
    return { status: response.status, data: parsed };
  }

  async catalogs(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { status, data } = await this.requestJson('GET', '/v1/catalogs', undefined, signal);
    if (status !== 200 || !data || typeof data !== 'object') {
      throw new SearchServiceError('search_error', `SereneDB /v1/catalogs failed with HTTP ${status}.`, 502);
    }
    if (typeof data.configVersion === 'string') {
      this.cachedConfigVersion = data.configVersion;
    }
    return data as Record<string, unknown>;
  }

  private buildCatalogMaps(snapshot: CatalogSnapshot | undefined, audience: CatalogAudience) {
    const sourceToAlias = new Map<string, string>();
    const aliasToSourceId = new Map<string, string>();
    const datasetIdByAlias = new Map<string, string>();
    const pkByAlias = new Map<string, { name: string; logicalType?: string }[]>();
    const allowedByAlias = new Map<string, Set<string> | null>();
    const extraSnippetFieldsByAlias = new Map<string, Set<string>>();
    const versionByAlias = new Map<string, string>();

    if (!snapshot) {
      return {
        sourceToAlias,
        aliasToSourceId,
        datasetIdByAlias,
        pkByAlias,
        allowedByAlias,
        extraSnippetFieldsByAlias,
        versionByAlias,
      };
    }

    const catalog = snapshot.catalog as any;
    const ext = catalog.extensions?.[ASSEMBLY_EXT] ?? {};
    const defs = (snapshot.definitions ?? ext.datasetDefinitions ?? {}) as Record<string, CatalogField>;
    const disclosedPaths = (ext.disclosedDefinitionPaths ?? {}) as Record<string, Array<Array<{ field?: string }>>>;
    const effAudience = audience ?? snapshot.audience ?? 'public';

    const releases = Array.isArray(catalog.releases) ? catalog.releases : [];
    const versions = Array.isArray(catalog.versions) ? catalog.versions : [];
    const activeMembers = new Set<string>(
      releases.length > 0 ? releases[releases.length - 1]?.members ?? [] : versions.map((v: any) => v.id),
    );
    for (const v of versions) {
      if (activeMembers.has(v.id) && !versionByAlias.has(v.dataset)) {
        versionByAlias.set(v.dataset, v.id);
      }
    }

    for (const ds of catalog.datasets ?? []) {
      const alias = String(ds.alias);
      const sid = normalizeSereneDbSourceId(alias);
      sourceToAlias.set(sid, alias);
      sourceToAlias.set(alias, alias);
      datasetIdByAlias.set(alias, String(ds.id));

      const schema = (defs[alias] ?? {}) as any;
      const props: any[] = Array.isArray(schema.properties) ? schema.properties : [];
      const pkProps = props
        .filter((p) => p && p.primaryKey === true && typeof p.name === 'string')
        .sort((a, b) => Number(a.primaryKeyPosition ?? 1) - Number(b.primaryKeyPosition ?? 1))
        .map((p) => ({ name: String(p.name), logicalType: p.logicalType ? String(p.logicalType) : undefined }));
      pkByAlias.set(alias, pkProps);

      if (effAudience === 'public' && Array.isArray(disclosedPaths[alias])) {
        const set = new Set<string>();
        for (const kp of disclosedPaths[alias]!) {
          if (Array.isArray(kp) && kp.length === 1 && typeof kp[0]?.field === 'string') {
            set.add(kp[0].field);
          }
        }
        allowedByAlias.set(alias, set);
      } else {
        allowedByAlias.set(alias, null);
      }
    }

    const extSourceMap = (catalog.extensions as Record<string, any> | undefined)?.['urn:ddk:search:source-map'];
    const regSourceMap = snapshot.searchSourceMap;
    for (const rawMap of [extSourceMap, regSourceMap]) {
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue;
      for (const [rawSourceId, entry] of Object.entries(rawMap)) {
        const sourceId = rawSourceId.trim();
        if (!sourceId) continue;
        const targetRef =
          typeof entry === 'string'
            ? entry.trim()
            : entry && typeof entry === 'object' && typeof (entry as any).dataset === 'string'
              ? String((entry as any).dataset).trim()
              : '';
        if (!targetRef) continue;
        const matchedDataset = (catalog.datasets ?? []).find(
          (d: any) => d.alias === targetRef || d.id === targetRef,
        );
        if (!matchedDataset) continue;
        const targetAlias = String(matchedDataset.alias);
        sourceToAlias.set(sourceId, targetAlias);
        try {
          sourceToAlias.set(normalizeSereneDbSourceId(sourceId), targetAlias);
        } catch {
          // Ignore non-normalizeable raw IDs while still keeping exact match
        }
        if (!aliasToSourceId.has(targetAlias)) {
          aliasToSourceId.set(targetAlias, sourceId);
        }
        if (entry && typeof entry === 'object' && Array.isArray((entry as any).allowSnippetFields)) {
          let extraSet = extraSnippetFieldsByAlias.get(targetAlias);
          if (!extraSet) {
            extraSet = new Set<string>();
            extraSnippetFieldsByAlias.set(targetAlias, extraSet);
          }
          for (const fieldName of (entry as any).allowSnippetFields) {
            if (typeof fieldName === 'string' && fieldName.trim()) {
              extraSet.add(fieldName.trim());
            }
          }
        }
      }
    }

    return {
      sourceToAlias,
      aliasToSourceId,
      datasetIdByAlias,
      pkByAlias,
      allowedByAlias,
      extraSnippetFieldsByAlias,
      versionByAlias,
    };
  }

  private buildWirePayload(input: SereneDbSearchRequestInput, datasetSourceId?: string): Record<string, unknown> {
    const limit = Number(input.limit ?? 25);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new SearchServiceError('invalid_search_request', 'Search limit must be an integer between 1 and 100.', 400);
    }
    const page = Number(input.page ?? 1);
    if (!Number.isInteger(page) || page < 1) {
      throw new SearchServiceError('invalid_search_request', 'Search page must be an integer >= 1.', 400);
    }
    const filters: Record<string, string[]> = { ...(input.filters ?? {}) };
    if (datasetSourceId && !filters.source_id) {
      filters.source_id = [datasetSourceId];
    }
    const payload: Record<string, unknown> = {
      query: String(input.query ?? ''),
      limit,
      page,
      sort: String(input.sort ?? 'relevance'),
      must: Array.isArray(input.must) ? input.must.map(String) : [],
      matching: String(input.matching ?? 'all'),
      date_from: input.date_from ?? null,
      date_to: input.date_to ?? null,
      filters,
    };
    const trimmedIdentifier = typeof input.identifier === 'string' ? input.identifier.trim() : '';
    if (trimmedIdentifier) {
      payload.identifier = trimmedIdentifier;
    }
    if (input.date_field) payload.date_field = input.date_field;
    if (input.include_descendants) payload.include_descendants = input.include_descendants;
    if (input.missing_filters) payload.missing_filters = input.missing_filters;
    if (input.hybrid) payload.hybrid = input.hybrid;
    if (input.configVersion) {
      payload.configVersion = input.configVersion;
    } else if (this.cachedConfigVersion) {
      payload.configVersion = this.cachedConfigVersion;
    }
    return payload;
  }

  async search(
    request: SereneDbSearchRequestInput,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    const {
      sourceToAlias,
      aliasToSourceId,
      datasetIdByAlias,
      pkByAlias,
      allowedByAlias,
      extraSnippetFieldsByAlias,
      versionByAlias,
    } = this.buildCatalogMaps(snapshot, audience);

    let datasetSourceId: string | undefined;
    if (request.dataset) {
      const targetAlias = snapshot
        ? (snapshot.catalog.datasets.find((d) => d.alias === request.dataset || d.id === request.dataset)?.alias ?? null)
        : request.dataset;
      if (snapshot && !targetAlias) {
        throw new SearchServiceError('unknown_dataset', `Dataset ${request.dataset} is not disclosed in this catalog.`, 404);
      }
      if (targetAlias) {
        datasetSourceId = aliasToSourceId.get(targetAlias) ?? normalizeSereneDbSourceId(targetAlias);
      }
    }

    const callerPinnedCv = Boolean(request.configVersion);
    let wire = this.buildWirePayload(request, datasetSourceId);
    let { status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal);
    if (status === 409 && !callerPinnedCv) {
      this.cachedConfigVersion = undefined;
      await this.catalogs(options.signal);
      wire = this.buildWirePayload(request, datasetSourceId);
      ({ status, data } = await this.requestJson('POST', '/v1/search', wire, options.signal));
    }

    if (status === 400) {
      throw new SearchServiceError('invalid_search_request', String(data?.error ?? 'Invalid search parameters.'), 400);
    }
    if (status !== 200 || !data || typeof data !== 'object') {
      throw new SearchServiceError('search_error', `SereneDB /v1/search returned HTTP ${status}.`, 502);
    }
    if (typeof data.configVersion === 'string') {
      this.cachedConfigVersion = data.configVersion;
    }

    const results: Record<string, unknown>[] = [];
    for (const rawHit of Array.isArray(data.results) ? data.results : []) {
      if (!rawHit || typeof rawHit !== 'object') continue;
      const hit: Record<string, any> = structuredClone(rawHit);
      const sid = String(hit.source_id ?? '');
      const mk = String(hit.member_key ?? '');

      if (snapshot) {
        const alias = sourceToAlias.get(sid);
        if (!alias) continue;
        const allowed = allowedByAlias.get(alias);
        const extraSnippets = extraSnippetFieldsByAlias.get(alias);
        if (allowed) {
          if (hit.facets && typeof hit.facets === 'object') {
            hit.facets = Object.fromEntries(Object.entries(hit.facets).filter(([k]) => allowed.has(k)));
          }
          if (hit.dates && typeof hit.dates === 'object') {
            hit.dates = Object.fromEntries(Object.entries(hit.dates).filter(([k]) => allowed.has(k)));
          }
          if (
            hit.snippet &&
            typeof hit.snippet === 'object' &&
            typeof hit.snippet.field === 'string' &&
            !allowed.has(hit.snippet.field) &&
            !extraSnippets?.has(hit.snippet.field)
          ) {
            hit.snippet = { text: '', highlights: [], redacted: true };
          }
        }
        hit.locator = {
          catalogId: snapshot.id,
          dataset: alias,
          datasetId: datasetIdByAlias.get(alias),
          primaryKey: decodeSereneDbMemberKey(mk, pkByAlias.get(alias) ?? []),
          versionId: versionByAlias.get(alias) ?? null,
        };
      }
      results.push(hit);
    }

    return {
      status: 'succeeded',
      engine: {
        id: 'serenedb',
        configVersion: data.configVersion ?? null,
      },
      request: data.request ?? wire,
      results,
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
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    const { aliasToSourceId, allowedByAlias } = this.buildCatalogMaps(snapshot, audience);

    let targetAlias: string | undefined;
    let datasetSourceId: string | undefined;
    if (request.dataset) {
      targetAlias = snapshot
        ? snapshot.catalog.datasets.find((d) => d.alias === request.dataset || d.id === request.dataset)?.alias
        : request.dataset;
      if (snapshot && !targetAlias) {
        throw new SearchServiceError('unknown_dataset', `Dataset ${request.dataset} is not disclosed in this catalog.`, 404);
      }
      if (targetAlias) {
        datasetSourceId = aliasToSourceId.get(targetAlias) ?? normalizeSereneDbSourceId(targetAlias);
      }
    }

    const callerPinnedCv = Boolean(request.configVersion);
    let wire = this.buildWirePayload(request, datasetSourceId);
    let { status, data } = await this.requestJson('POST', '/v1/facets', wire, options.signal);
    if (status === 409 && !callerPinnedCv) {
      this.cachedConfigVersion = undefined;
      await this.catalogs(options.signal);
      wire = this.buildWirePayload(request, datasetSourceId);
      ({ status, data } = await this.requestJson('POST', '/v1/facets', wire, options.signal));
    }
    if (status !== 200 || !data || typeof data !== 'object') {
      throw new SearchServiceError('search_error', `SereneDB /v1/facets returned HTTP ${status}.`, 502);
    }

    const out: Record<string, any> = structuredClone(data);
    if (snapshot && targetAlias) {
      const allowed = allowedByAlias.get(targetAlias);
      if (allowed && out.facets && typeof out.facets === 'object') {
        out.facets = Object.fromEntries(Object.entries(out.facets).filter(([k]) => allowed.has(k)));
      }
    }
    out.status = 'succeeded';
    if (snapshot?.sourceGaps) out.sourceGaps = snapshot.sourceGaps;
    if (snapshot?.availabilitySummaries) out.availability = snapshot.availabilitySummaries;
    return out;
  }

  async record(
    recordId: string,
    options: { snapshot?: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const colon = recordId.indexOf(':');
    if (colon <= 0) {
      throw new SearchServiceError('invalid_record_id', 'SereneDB record ID must have shape source_id:member_key.', 400);
    }
    const sid = recordId.slice(0, colon);
    const mk = recordId.slice(colon + 1);
    const snapshot = options.snapshot;
    const audience = options.audience ?? snapshot?.audience ?? 'public';
    const { sourceToAlias, datasetIdByAlias, pkByAlias, allowedByAlias, versionByAlias } = this.buildCatalogMaps(
      snapshot,
      audience,
    );

    let alias: string | undefined;
    if (snapshot) {
      alias = sourceToAlias.get(sid);
      if (!alias) {
        throw new SearchServiceError('unknown_dataset', `Record ${recordId} belongs to an undisclosed dataset.`, 404);
      }
    }

    const { status, data } = await this.requestJson(
      'GET',
      `/v1/record?id=${encodeURIComponent(recordId)}`,
      undefined,
      options.signal,
    );
    if (status === 404) {
      return {
        status: 'missing',
        id: recordId,
        ...(snapshot?.sourceGaps ? { sourceGaps: snapshot.sourceGaps } : {}),
      };
    }
    if (status !== 200 || !data || typeof data !== 'object') {
      throw new SearchServiceError('search_error', `SereneDB /v1/record returned HTTP ${status}.`, 502);
    }

    const out: Record<string, any> = structuredClone(data);
    if (snapshot && alias) {
      const allowed = allowedByAlias.get(alias);
      if (allowed) {
        if (out.values && typeof out.values === 'object') {
          out.values = Object.fromEntries(Object.entries(out.values).filter(([k]) => allowed.has(k)));
        }
        if (out.record && typeof out.record === 'object') {
          out.record = Object.fromEntries(Object.entries(out.record).filter(([k]) => allowed.has(k)));
        }
      }
      out.locator = {
        catalogId: snapshot.id,
        dataset: alias,
        datasetId: datasetIdByAlias.get(alias),
        primaryKey: decodeSereneDbMemberKey(mk, pkByAlias.get(alias) ?? []),
        versionId: versionByAlias.get(alias) ?? null,
      };
    }
    out.status = 'succeeded';
    if (snapshot?.sourceGaps) out.sourceGaps = snapshot.sourceGaps;
    if (snapshot?.availabilitySummaries) out.availability = snapshot.availabilitySummaries;
    return out;
  }
}
