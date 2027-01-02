/** Answers searches, exact-key lookups, and graph traversals from index files in R2. A pluggable engine reads the files, and `rows.ts` picks sparse rows. */
import {
  graphAnalytics,
  analyticsBody,
  HODGE_CUT_REQUEST_BYTES,
  SHEAF_AUDIT_REQUEST_BYTES,
  resolveGraphEngineMethod,
  validAnalytics,
  type GraphCapability,
} from '../src/lib/graph-analytics';
import {
  hasPassageSectionConfig,
  parsePassageSectionUrl,
  PassageSectionError,
  readPassageSection,
} from './passage-section';
import { RefreshGate, maxStaleMs } from '../src/lib/refresh-gate';
import { readBoundedText } from '../src/lib/bounded-text';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  limits,
  lookup,
  MAX_ALLOWED_SUBREQUESTS,
  pick,
  sanitizeSearchAnswerCards,
  type AnyRowManifest,
  type ExactKeyTableMeta,
  type RowProblemKind,
  type RowQuestion,
  type RowTable,
  type SearchGraphManifestV2,
} from './rows';
import {
  defaultGraphPolicy,
  graphRequestFields,
  validGraphClocks,
  validEdgeTypeLimit,
  withGraphClockDefaults,
  hasGraphExtMeta,
  isFsgxPolicy,
  isGraphEdgeIds,
} from '../src/lib/graph-policy';
import {
  COMPACT_GRAPH_RESPONSE_BYTES,
  hasRefusedVisibilityRankFilter,
  hasRefusedVisibilityRankQueryParam,
  isNonPublicAudience,
  isNonPublicRequestScope,
  isValidDateIntervals,
  isValidMinCellCount,
  isValidNumericHistograms,
  isValidPassagesBody,
  isValidSafeRegex,
  isValidSearchFields,
  isValidSearchMode,
  isValidSuggestBody,
  isValidTypoMode,
  validSearchOptions,
  validateQueryVectorPair,
} from '../src/lib/search-params';

export { hasRefusedVisibilityRankFilter };
import {
  emitAcceleratorFallback,
  tryVpackContainerAcceleration,
  type VpackContainerBinding,
} from './container-accelerator';
import {
  createTitlesDenseShardScorer,
  runTitlesCoordinatorSearch,
  type DenseShardScorerInput,
  type DenseShardScorerResult,
  type TitlesCoordinatorDeps,
  type TitlesCoordinatorInput,
  type TitlesCoordinatorResult,
  type TitlesShardBinding,
  type TitlesShardEnvMap,
} from './titles-coordinator';
import {
  RevocationStateUnavailableError,
  type DeltaRingDoc,
  type MergedDeltaRingDoc,
  type RevocationSnapshot,
} from './delta-ring';
import type { TitlesShardHit } from './titles-shard-serve';
import {
  emitStructuredDegraded,
  emitStructuredError,
  isWasmError,
  recordWorkerMetric,
  type AnalyticsEngineDatasetLike,
  type TelemetryCacheStatus,
} from '../src/server/worker-telemetry';

export type Bucket = {
  head?(key: string): Promise<unknown>;
  get(
    key: string,
    options?: {
      range?: { offset: number; length: number };
      onlyIf?: { etagMatches?: string };
    },
  ): Promise<{
    json(): Promise<unknown>;
    arrayBuffer?(): Promise<ArrayBuffer>;
    size?: number;
    etag?: string;
    httpEtag?: string;
    httpMetadata?: { contentEncoding?: string; contentType?: string };
    checksums?: { sha256?: ArrayBuffer };
    body?: ReadableStream<Uint8Array>;
  } | null>;
};
export type CatalogRegistryEntry = {
  prefix?: string;
  directoryUrl?: string;
  directory?: Record<string, unknown>;
  audienceScope?: 'public' | 'enclave_private';
  audience_scope?: 'public' | 'enclave_private';
};
export type ShardWorkerBinding = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};
export type Env = {
  ROW_SEARCH_BUCKET: Bucket;
  /** Optional deployment-wide audience scope; any value other than `public` fails closed with 403. */
  AUDIENCE_SCOPE?: string;
  /** Optional manifest revalidation TTL in milliseconds, strictly capped at 30_000 ms. */
  MANIFEST_TTL_MS?: string;
  /** Single-table (Workers Paid default) subrequest budget, integer in [1, 2000]. */
  MAX_SUBREQUESTS?: string;
  /** Multi-table fanout (Workers Paid) subrequest budget, integer in [MAX_SUBREQUESTS, 2000]. */
  MAX_FANOUT_SUBREQUESTS?: string;
  /** Optional Workers AI reranking toggle (`"true"` enables `AI_RERANK_MODEL`, defaulting to `@cf/baai/bge-reranker-base`). */
  ENABLE_AI_RERANK?: string;
  /** Explicit Workers AI reranker model slug (pinned to `@cf/baai/bge-reranker-base` in `wrangler.jsonc`). */
  AI_RERANK_MODEL?: string;
  /** Optional JSON map of catalog name -> `{ prefix?, directoryUrl?, directory?, audienceScope? }` for cross-catalog FSGD0003 stub resolution. */
  CATALOG_REGISTRY_JSON?: string;
  /** Optional shared R2 prefix prepended to registered peer catalog names. */
  CATALOG_ROOT_PREFIX?: string;
  /** Optional private multiplexed shard Worker Service Binding (`ddk-row-search-shard`). */
  SHARD_WORKERS?: ShardWorkerBinding;
  QUERY_ENCODER?: ShardWorkerBinding;
  /** Optional private ENAM `vpack-server` Container Worker Service Binding (`ddk-vpack-container`). */
  VPACK_CONTAINER?: VpackContainerBinding;
  /** Optional kill-switch for `VPACK_CONTAINER` fast-path routing (defaults to `'false'`). */
  VPACK_CONTAINER_ENABLED?: string;
  /** Optional per-request timeout for `VPACK_CONTAINER` in milliseconds (clamped to `[50, 5000]`; defaults to `200`). */
  VPACK_CONTAINER_TIMEOUT_MS?: string;
  /** Optional feature flag routing `all-titles` hybrid queries to dedicated shard Workers. */
  TITLES_SHARD_ENABLED?: string;
  /** Expected number of dedicated `TITLES_SHARD_0..N-1` bindings (1..32, default 16). */
  TITLES_SHARD_COUNT?: string;
  /** Per-shard timeout for `TITLES_SHARD_0..N-1` fanout in milliseconds (clamped to `[25, 5000]`; default `800`). */
  TITLES_SHARD_TIMEOUT_MS?: string;
  /** Optional KV namespace for Tier-C `< 5 s` hot-tip / 0-day revocation snapshots. */
  TITLES_DELTA_KV?: { get(key: string, type?: string): Promise<unknown> };
  TITLES_SHARD_0?: TitlesShardBinding;
  TITLES_SHARD_1?: TitlesShardBinding;
  TITLES_SHARD_2?: TitlesShardBinding;
  TITLES_SHARD_3?: TitlesShardBinding;
  TITLES_SHARD_4?: TitlesShardBinding;
  TITLES_SHARD_5?: TitlesShardBinding;
  TITLES_SHARD_6?: TitlesShardBinding;
  TITLES_SHARD_7?: TitlesShardBinding;
  TITLES_SHARD_8?: TitlesShardBinding;
  TITLES_SHARD_9?: TitlesShardBinding;
  TITLES_SHARD_10?: TitlesShardBinding;
  TITLES_SHARD_11?: TitlesShardBinding;
  TITLES_SHARD_12?: TitlesShardBinding;
  TITLES_SHARD_13?: TitlesShardBinding;
  TITLES_SHARD_14?: TitlesShardBinding;
  TITLES_SHARD_15?: TitlesShardBinding;
  /** Optional shard ID -> Service Binding name mapping object expected by shard fanout transports. */
  SHARD_BINDINGS?: Record<string, string>;
  /** Optional JSON string form of `SHARD_BINDINGS` (parsed into a null-prototype object). */
  SHARD_BINDINGS_JSON?: string;
  /** Optional Workers AI binding for hybrid query embedding inside the injected adapter. */
  AI?: unknown;
  /** Optional Workers Analytics Engine dataset binding (`ddk_search_metrics`). */
  SEARCH_ANALYTICS?: AnalyticsEngineDatasetLike;
};

export type SubrequestBudget = {
  maxSubrequests: number;
  maxFanoutSubrequests: number;
};
/** Finds the rows of one index that have any of the words, best first. `folder` is where its files are in the bucket. */
export type Engine = (
  bucket: Bucket,
  folder: string,
  words: string,
  limit: number,
  context: unknown,
) => Promise<string[]>;

export interface SearchGraphWorkerContext {
  env: Env;
  executionCtx: unknown;
  manifest: AnyRowManifest;
  catalogName: string;
  subrequestBudget: SubrequestBudget;
  catalogRegistry?: Record<string, CatalogRegistryEntry>;
  catalogRootPrefix?: string;
  forSearch?: boolean;
  denseShardScorer?: (input: DenseShardScorerInput) => Promise<DenseShardScorerResult>;
}

export interface SearchGraphWorkerOptions {
  createEngineForEnv?: (options: {
    catalogRegistry?: Record<string, CatalogRegistryEntry>;
    catalogRootPrefix?: string;
  }) => Engine | SearchGraphWorkerEngine;
  /** Optional DI override for the dedicated 16-shard `all-titles` coordinator path. */
  titlesCoordinator?: (input: TitlesCoordinatorInput) => Promise<TitlesCoordinatorResult>;
  /** Optional title-card hydrator converting scored shard hits into `disclosedTitle`-valid rows. */
  hydrateTitleHits?: (
    hits: readonly MergedDeltaRingDoc<TitlesShardHit>[],
    context: SearchGraphWorkerContext,
  ) => Promise<readonly Record<string, unknown>[]>;
}

export interface SearchGraphWorkerEngine {
  capabilities?: readonly string[];
  search?: Engine;
  searchV2?: (
    bucket: Bucket,
    manifest: SearchGraphManifestV2,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  suggest?: (
    bucket: Bucket,
    manifest: AnyRowManifest,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  searchPassages?: (
    bucket: Bucket,
    manifest: AnyRowManifest,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  facets?: (
    bucket: Bucket,
    manifest: AnyRowManifest,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  resolve?: (
    bucket: Bucket,
    manifest: AnyRowManifest,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  graphNeighbors?: (
    bucket: Bucket,
    manifest: AnyRowManifest,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  graphPaths?: (
    bucket: Bucket,
    manifest: AnyRowManifest,
    request: Record<string, unknown>,
    context: SearchGraphWorkerContext,
  ) => Promise<unknown>;
  graphSparql?: SearchGraphWorkerEngine['graphPaths'];
  graphFourCycle?: SearchGraphWorkerEngine['graphPaths'];
  fourCycle?: SearchGraphWorkerEngine['graphPaths'];
  graphScoutSplits?: SearchGraphWorkerEngine['graphPaths'];
  splits?: SearchGraphWorkerEngine['graphPaths'];
  graphScoutLinks?: SearchGraphWorkerEngine['graphPaths'];
  graphHodgeCut?: SearchGraphWorkerEngine['graphPaths'];
  graphSheafAudit?: SearchGraphWorkerEngine['graphPaths'];
  sheafAudit?: SearchGraphWorkerEngine['graphPaths'];
  graphRpq?: SearchGraphWorkerEngine['graphPaths'];
  graphMacro?: SearchGraphWorkerEngine['graphPaths'];
  macro?: SearchGraphWorkerEngine['graphPaths'];
  graphAudit?: SearchGraphWorkerEngine['graphPaths'];
  audit?: SearchGraphWorkerEngine['graphPaths'];
  graphWitnessPack?: SearchGraphWorkerEngine['graphPaths'];
  witnessPack?: SearchGraphWorkerEngine['graphPaths'];
  dispose?: () => void;
}

/** How long a copy of `current.json` is used before a new index is looked for (capped at 30s). */
const freshFor = limits.manifestTtlMs;
const maxCachedCatalogs = 64;
const maxConfiguredEngines = 8;
const sha256HexRe = /^[a-f0-9]{64}$/;
const catalogNameRe = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const encodedTraversalRe = /%(?:2e|2f|5c|00)/i;
const keyEncodings = new Set(['raw', 'at', 'hex', 'colon']);
const graphDirections = new Set(['out', 'in', 'both']);
const problemStatus: Record<RowProblemKind, number> = {
  question: 400,
  missing: 404,
  unsupported: 501,
  broken: 503,
  interrupted: 504,
};

export type CachedR2MetaBinding = {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
};

export type CachedQueryProps = {
  catalogName: string;
  releasePin: string;
  route: Exclude<MatchedRoute['route'], 'capabilities'>;
  body: Record<string, unknown>;
  shaPin?: string;
  rerankEnabled: boolean;
  rerankModel?: string;
  titlesShardsEnabled?: boolean;
};

export type CachedQueryBinding = {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
};

export type SearchGraphExecutionContext = {
  props?: Partial<CachedQueryProps>;
  waitUntil?(promise: Promise<unknown>): void;
  exports?: {
    CachedR2Meta?: CachedR2MetaBinding;
    CachedQuery?: (options: { props: CachedQueryProps }) => CachedQueryBinding;
  };
};

const INTERNAL_CACHE_ORIGIN = 'https://row-search.internal';
const R2_META_CACHE_PREFIX = '/__r2meta/v1/';
const R2_META_CACHE_PATH_RE = /^\/__r2meta\/v1\/([^/]+)$/;
const R2_RANGE_CACHE_PREFIX = '/__r2range/v1/';
const R2_RANGE_CACHE_PATH_RE = /^\/__r2range\/v1\/(0|[1-9]\d*)\/([1-9]\d*)\/([^/]+)$/;
const R2_META_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MAX_R2_META_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_R2_RANGE_CACHE_BYTES = 2 * 1024 * 1024;
export const MAX_ISOLATE_RANGE_LRU_BYTES = 24 * 1024 * 1024;
export const MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES = 256 * 1024;
const QUERY_CACHE_SCHEMA_VERSION = 'v1';
const QUERY_CACHE_PREFIX = `/__query/${QUERY_CACHE_SCHEMA_VERSION}/`;
const QUERY_CACHE_PATH_RE = /^\/__query\/v1\/([a-f0-9]{64})$/;
const QUERY_CACHE_CONTROL = 'public, max-age=300';
const DEFAULT_AI_RERANK_MODEL = '@cf/baai/bge-reranker-base';
const SUBREQUEST_BUDGET_ERROR_RE = /subrequest budget exhausted|too many subrequests/i;
const TITLES_REVOCATION_KV_KEY = 'titles:revocation:v1';
const TITLES_HOT_TIP_KV_KEY = 'titles:hot_tip:v1';
const QUERY_ENCODER_INTERNAL_URL = 'https://query-encoder.internal/encode';
const MAX_TITLES_COORD_TOP_K = 256;

function isHydratedTitleCard(row: unknown): row is Record<string, unknown> {
  return (
    isRecord(row) &&
    typeof row.catalog === 'string' &&
    row.catalog.length > 0 &&
    typeof row.dataset === 'string' &&
    row.dataset.length > 0 &&
    Array.isArray(row.key) &&
    row.key.length > 0 &&
    typeof row.title === 'string' &&
    row.title.length > 0
  );
}

function buildTitlesCoordinatorDeps(env: Env, queryText: string): TitlesCoordinatorDeps {
  const deps: TitlesCoordinatorDeps = {};
  if (env.QUERY_ENCODER && typeof env.QUERY_ENCODER.fetch === 'function') {
    const encoder = env.QUERY_ENCODER;
    deps.encodeQuery = async ({ signal }) => {
      const res = await encoder.fetch(
        new Request(QUERY_ENCODER_INTERNAL_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ query: queryText, audienceScope: 'public' }),
          signal,
        }),
      );
      if (res.status !== 200) {
        await res.body?.cancel?.().catch(() => {});
        return null;
      }
      const data: unknown = await res.json();
      if (!isRecord(data) || !Array.isArray(data.vector)) return null;
      return { vector: data.vector as number[] };
    };
  }
  if (env.TITLES_DELTA_KV && typeof env.TITLES_DELTA_KV.get === 'function') {
    const kv = env.TITLES_DELTA_KV;
    deps.loadRevocationState = async () => {
      let raw: unknown;
      try {
        raw = await kv.get(TITLES_REVOCATION_KV_KEY, 'json');
      } catch (cause) {
        throw new RevocationStateUnavailableError('TITLES_DELTA_KV revocation read failed', {
          cause,
        });
      }
      if (!isRecord(raw)) {
        throw new RevocationStateUnavailableError(
          'TITLES_DELTA_KV revocation snapshot missing or invalid',
        );
      }
      return raw as RevocationSnapshot;
    };
    deps.loadHotTip = async () => {
      const raw = await kv.get(TITLES_HOT_TIP_KV_KEY, 'json');
      if (raw === null || raw === undefined) return [];
      if (!Array.isArray(raw)) {
        throw new Error('TITLES_DELTA_KV hot tip snapshot must be an array');
      }
      return raw as DeltaRingDoc<TitlesShardHit>[];
    };
  }
  return deps;
}

function effectiveAiRerankModel(env: Env): string {
  return typeof env.AI_RERANK_MODEL === 'string' && env.AI_RERANK_MODEL.trim()
    ? env.AI_RERANK_MODEL.trim()
    : DEFAULT_AI_RERANK_MODEL;
}
const CACHEABLE_ROUTES = new Set<string>([
  'search_v1',
  'search_v2',
  'suggest',
  'passages',
  'facets',
  'resolve',
  'graph_neighbors',
  'graph_paths',
  ...graphAnalytics.map(({ capability }) => capability),
]);

const say = (value: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store', ...extraHeaders } });
const problem = (name: RowProblemKind, status = problemStatus[name]) =>
  say({ problem: name }, status);

const OBS_HEADER_PREFIX = 'x-ddk-obs-';
const OBS_SUBREQUESTS_HEADER = 'x-ddk-obs-subrequests';
const OBS_DEGRADED_HEADER = 'x-ddk-obs-degraded';
const OBS_ZERO_HITS_HEADER = 'x-ddk-obs-zero-hits';
const OBS_WASM_ERROR_HEADER = 'x-ddk-obs-wasm-error';
const OBS_ERROR_CODE_HEADER = 'x-ddk-obs-error-code';
const OBS_ERROR_LOGGED_HEADER = 'x-ddk-obs-error-logged';

function withCacheHeaders(response: Response, cacheStatus: 'HIT' | 'MISS' | 'BYPASS'): Response {
  const headers = new Headers(response.headers);
  for (const key of [...headers.keys()]) {
    if (key.toLowerCase().startsWith(OBS_HEADER_PREFIX)) headers.delete(key);
  }
  headers.set('cache-control', 'no-store');
  headers.set('x-row-search-cache', cacheStatus);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withObsHeaders(
  response: Response,
  observe: RouteTelemetryState,
  budgetUsed: number,
): Response {
  const headers = new Headers(response.headers);
  headers.set(OBS_SUBREQUESTS_HEADER, String(Math.max(budgetUsed, observe.subrequests)));
  headers.set(OBS_DEGRADED_HEADER, observe.degraded ? '1' : '0');
  headers.set(OBS_ZERO_HITS_HEADER, observe.zeroHits ? '1' : '0');
  headers.set(OBS_WASM_ERROR_HEADER, observe.wasmError ? '1' : '0');
  headers.set(OBS_ERROR_LOGGED_HEADER, observe.errorLogged ? '1' : '0');
  if (observe.errorCode) headers.set(OBS_ERROR_CODE_HEADER, observe.errorCode);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function applyObsHeaders(headers: Headers, observe: RouteTelemetryState, hit: boolean): void {
  if (headers.get(OBS_ZERO_HITS_HEADER) === '1') observe.zeroHits = true;
  if (hit) return;
  const rawSub = headers.get(OBS_SUBREQUESTS_HEADER);
  if (rawSub && /^\d+$/.test(rawSub)) {
    const parsed = Number(rawSub);
    if (Number.isSafeInteger(parsed) && parsed > observe.subrequests) {
      observe.subrequests = parsed;
    }
  }
  if (headers.get(OBS_DEGRADED_HEADER) === '1') observe.degraded = true;
  if (headers.get(OBS_WASM_ERROR_HEADER) === '1') observe.wasmError = true;
  if (headers.get(OBS_ERROR_LOGGED_HEADER) === '1') observe.errorLogged = true;
  const errCode = headers.get(OBS_ERROR_CODE_HEADER);
  if (errCode) observe.errorCode = errCode;
}

export function isSafeImmutableR2Key(key: string): boolean {
  if (!key || key !== key.trim()) return false;
  if (/[\x00-\x1f\x7f\\:?#]/.test(key) || encodedTraversalRe.test(key)) return false;
  if (key.startsWith('/') || key.endsWith('/')) return false;
  if (key === 'current.json' || key.endsWith('/current.json')) return false;
  return key.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** True iff `key` is a safe immutable R2 key containing a 64-hex SHA-256 content-addressed release segment. */
export function isContentAddressedR2Key(key: string): boolean {
  if (!isSafeImmutableR2Key(key)) return false;
  return key.split('/').some((seg) => sha256HexRe.test(seg));
}

function strongEtagOf(obj: {
  etag?: string;
  httpEtag?: string;
}): { etag: string; httpEtag: string } | undefined {
  const httpCandidate = typeof obj.httpEtag === 'string' ? obj.httpEtag.trim() : '';
  const rawCandidate = typeof obj.etag === 'string' ? obj.etag.trim() : '';
  const isWeak = (value: string) => /^W\//i.test(value);
  if ((httpCandidate && isWeak(httpCandidate)) || (rawCandidate && isWeak(rawCandidate))) {
    return undefined;
  }
  const strongQuoted =
    httpCandidate && /^"[^"\r\n]+"$/.test(httpCandidate)
      ? httpCandidate
      : rawCandidate && /^"[^"\r\n]+"$/.test(rawCandidate)
        ? rawCandidate
        : rawCandidate && /^[^"\s\r\n]+$/.test(rawCandidate)
          ? `"${rawCandidate}"`
          : '';
  if (!strongQuoted) return undefined;
  return { etag: rawCandidate || strongQuoted.slice(1, -1), httpEtag: strongQuoted };
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Non-finite number in cache key.');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new Error('Unsupported value in cache key.');
  }
  if (seen.has(value)) throw new Error('Circular value in cache key.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item, seen))).join(',')}]`;
    }
    const rec = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(rec).sort()) {
      const child = rec[key];
      if (child !== undefined) {
        parts.push(`${JSON.stringify(key)}:${canonicalJson(child, seen)}`);
      }
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

async function queryCacheDigest(
  catalogName: string,
  releasePin: string,
  route: Exclude<MatchedRoute['route'], 'capabilities'>,
  body: Record<string, unknown>,
  rerankEnabled: boolean,
  rerankModel?: string,
  titlesShardsEnabled = false,
): Promise<string> {
  const canonical = canonicalJson([
    QUERY_CACHE_SCHEMA_VERSION,
    catalogName,
    releasePin,
    route,
    body,
    rerankEnabled,
    ...(rerankEnabled ? [rerankModel ?? DEFAULT_AI_RERANK_MODEL] : []),
    ...(titlesShardsEnabled ? ['titles_shards_v1'] : []),
  ]);
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function releasePinOf(manifest: AnyRowManifest): string | undefined {
  if (manifest.schema_version !== 'ddk-search-graph-v2') return undefined;
  const pin = manifest.catalogSha256 ?? manifest.releaseDigest;
  return typeof pin === 'string' && sha256HexRe.test(pin) ? pin : undefined;
}

function isQueryResultCacheable(result: unknown): boolean {
  if (!isRecord(result)) return false;
  if (result.degraded === true || result.unread === true || result.truncated === true) return false;
  if (
    result.unreadTables !== undefined &&
    result.unreadTables !== null &&
    (!Array.isArray(result.unreadTables) || result.unreadTables.length > 0)
  ) {
    return false;
  }
  if (isNonPublicAudience(result)) return false;
  return true;
}

function isSubrequestBudgetError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : error &&
          typeof error === 'object' &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';
  return SUBREQUEST_BUDGET_ERROR_RE.test(message);
}

export function getCachedR2MetaBinding(context: unknown): CachedR2MetaBinding | undefined {
  if (!context || typeof context !== 'object') return undefined;
  const exportsObj = (context as SearchGraphExecutionContext).exports;
  if (!exportsObj || typeof exportsObj !== 'object') return undefined;
  const binding = exportsObj.CachedR2Meta;
  return binding && typeof binding.fetch === 'function' ? binding : undefined;
}

function getCachedQueryFactory(
  context: unknown,
): ((options: { props: CachedQueryProps }) => CachedQueryBinding) | undefined {
  if (!context || typeof context !== 'object') return undefined;
  const exportsObj = (context as SearchGraphExecutionContext).exports;
  if (!exportsObj || typeof exportsObj !== 'object') return undefined;
  return typeof exportsObj.CachedQuery === 'function'
    ? (options: { props: CachedQueryProps }) => exportsObj.CachedQuery!(options)
    : undefined;
}

function syntheticR2Object(response: Response, isRange = false) {
  const rawSize = isRange
    ? response.headers.get('x-r2-size')
    : (response.headers.get('x-r2-size') ?? response.headers.get('content-length'));
  const parsedSize = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;
  const size =
    parsedSize !== undefined && Number.isSafeInteger(parsedSize) ? parsedSize : undefined;
  const httpEtag = response.headers.get('etag') ?? undefined;
  const rawHeaderEtag = response.headers.get('x-r2-etag');
  const etag =
    rawHeaderEtag ?? (httpEtag && /^"[^"]*"$/.test(httpEtag) ? httpEtag.slice(1, -1) : httpEtag);
  const contentEncoding = response.headers.get('x-r2-content-encoding');
  let loaded: Promise<ArrayBuffer> | undefined;
  let consumed = false;
  const load = () => (loaded ??= response.arrayBuffer());
  return {
    ...(etag !== undefined ? { etag } : {}),
    ...(httpEtag !== undefined ? { httpEtag } : {}),
    ...(size !== undefined ? { size } : {}),
    httpMetadata: contentEncoding ? { contentEncoding } : {},
    body: response.body ?? undefined,
    async arrayBuffer(): Promise<ArrayBuffer> {
      const buf = await load();
      if (!consumed) {
        consumed = true;
        return buf;
      }
      return buf.slice(0);
    },
    async text(): Promise<string> {
      return new TextDecoder('utf-8').decode(await load());
    },
    async json(): Promise<unknown> {
      return JSON.parse(new TextDecoder('utf-8').decode(await load()));
    },
  };
}

/** True iff `range` is a strict `{ offset, length }` pair bounded by `MAX_R2_RANGE_CACHE_BYTES`. */
export function isCacheableR2Range(
  range: { offset: number; length: number } | undefined,
): range is { offset: number; length: number } {
  return (
    range !== undefined &&
    typeof range === 'object' &&
    range !== null &&
    Object.keys(range).every((k) => k === 'offset' || k === 'length') &&
    typeof range.offset === 'number' &&
    Number.isSafeInteger(range.offset) &&
    range.offset >= 0 &&
    typeof range.length === 'number' &&
    Number.isSafeInteger(range.length) &&
    range.length >= 1 &&
    range.length <= MAX_R2_RANGE_CACHE_BYTES
  );
}

/** Fetch an immutable whole object through a managed `CachedR2Meta` Worker entrypoint binding. */
export async function fetchCachedR2MetaObject(
  binding: CachedR2MetaBinding,
  key: string,
): Promise<ReturnType<typeof syntheticR2Object> | null> {
  const res = await binding.fetch(
    new Request(`${INTERNAL_CACHE_ORIGIN}${R2_META_CACHE_PREFIX}${encodeURIComponent(key)}`, {
      method: 'GET',
    }),
  );
  if (res.status === 404) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  if (res.status === 403) {
    await res.body?.cancel?.().catch(() => {});
    throw { status: 403, code: 'disclosure_refused' };
  }
  if (res.status !== 200) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`CachedR2Meta returned HTTP ${res.status}`);
  }
  return syntheticR2Object(res);
}

export type CachedRangeEntry = {
  bytes: ArrayBuffer;
  size: number;
  etag: string;
  httpEtag: string;
};

export type IsolateRangeLru = {
  get(cacheKey: string): CachedRangeEntry | undefined;
  set(cacheKey: string, entry: CachedRangeEntry): void;
  readonly totalBytes: number;
  readonly count: number;
};

/** Bounded per-isolate LRU cache for immutable `<= 256 KiB` R2 byte-range slices (`<= 24 MiB` total). */
export function createIsolateRangeLru(
  maxBytes = MAX_ISOLATE_RANGE_LRU_BYTES,
  maxEntryBytes = MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES,
): IsolateRangeLru {
  const entries = new Map<string, CachedRangeEntry>();
  let total = 0;
  return {
    get(cacheKey: string): CachedRangeEntry | undefined {
      const hit = entries.get(cacheKey);
      if (!hit) return undefined;
      entries.delete(cacheKey);
      entries.set(cacheKey, hit);
      return hit;
    },
    set(cacheKey: string, entry: CachedRangeEntry): void {
      const len = entry.bytes.byteLength;
      if (len < 1 || len > maxEntryBytes || len > maxBytes) return;
      const existing = entries.get(cacheKey);
      if (existing) {
        total -= existing.bytes.byteLength;
        entries.delete(cacheKey);
      }
      while (total + len > maxBytes && entries.size > 0) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (oldest) total -= oldest.bytes.byteLength;
      }
      entries.set(cacheKey, entry);
      total += len;
    },
    get totalBytes() {
      return total;
    },
    get count() {
      return entries.size;
    },
  };
}

const bucketRangeLrus = new WeakMap<object, IsolateRangeLru>();

/** Returns the bounded L1 immutable range LRU scoped strictly to one `Bucket` binding instance. */
export function getIsolateRangeLru(bucket: object): IsolateRangeLru {
  let lru = bucketRangeLrus.get(bucket);
  if (!lru) {
    lru = createIsolateRangeLru();
    bucketRangeLrus.set(bucket, lru);
  }
  return lru;
}

function syntheticR2ObjectFromCachedRange(entry: CachedRangeEntry) {
  let bodyStream: ReadableStream<Uint8Array<ArrayBuffer>> | undefined;
  return {
    etag: entry.etag,
    httpEtag: entry.httpEtag,
    size: entry.size,
    httpMetadata: {} as { contentEncoding?: string; contentType?: string },
    get body(): ReadableStream<Uint8Array<ArrayBuffer>> {
      if (!bodyStream) {
        let offset = 0;
        const src = new Uint8Array(entry.bytes);
        bodyStream = new ReadableStream({
          type: 'bytes',
          pull(controller) {
            if (offset >= src.byteLength) {
              controller.close();
              controller.byobRequest?.respond(0);
              return;
            }
            const byob = controller.byobRequest;
            if (byob && byob.view) {
              const target = new Uint8Array(
                byob.view.buffer,
                byob.view.byteOffset,
                byob.view.byteLength,
              );
              const n = Math.min(target.byteLength, src.byteLength - offset);
              target.set(src.subarray(offset, offset + n));
              offset += n;
              byob.respond(n);
              if (offset >= src.byteLength) controller.close();
              return;
            }
            const chunk = new Uint8Array(entry.bytes.slice(offset));
            offset = src.byteLength;
            controller.enqueue(chunk);
            controller.close();
          },
        });
      }
      return bodyStream;
    },
    async arrayBuffer(): Promise<ArrayBuffer> {
      return entry.bytes.slice(0);
    },
    async text(): Promise<string> {
      return new TextDecoder('utf-8').decode(entry.bytes);
    },
    async json(): Promise<unknown> {
      return JSON.parse(new TextDecoder('utf-8').decode(entry.bytes));
    },
  };
}

/** True iff both environment `AUDIENCE_SCOPE` and incoming request scope are strictly public. */
export function isPublicEnvAndRequest(
  request: Request,
  env: { AUDIENCE_SCOPE?: string },
): boolean {
  if (
    typeof env.AUDIENCE_SCOPE === 'string' &&
    env.AUDIENCE_SCOPE.trim() !== '' &&
    env.AUDIENCE_SCOPE.trim() !== 'public'
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  return !isNonPublicRequestScope(request, url);
}

/** Fetch an immutable `<= 2 MiB` byte range through L1 isolate LRU + L2 managed `CachedR2Meta`. */
export async function fetchCachedR2RangeObject(
  binding: CachedR2MetaBinding,
  key: string,
  offset: number,
  length: number,
  l1Lru?: IsolateRangeLru,
  counters?: { l1Hits?: number; l2Calls?: number },
): Promise<ReturnType<typeof syntheticR2Object> | null> {
  const l1Key = l1Lru && length <= MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES ? `${key}\0${offset}\0${length}` : undefined;
  if (l1Lru && l1Key) {
    const hit = l1Lru.get(l1Key);
    if (hit) {
      if (counters) counters.l1Hits = (counters.l1Hits ?? 0) + 1;
      return syntheticR2ObjectFromCachedRange(hit);
    }
  }
  if (counters) counters.l2Calls = (counters.l2Calls ?? 0) + 1;
  const res = await binding.fetch(
    new Request(
      `${INTERNAL_CACHE_ORIGIN}${R2_RANGE_CACHE_PREFIX}${offset}/${length}/${encodeURIComponent(key)}`,
      { method: 'GET' },
    ),
  );
  if (res.status === 404) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  if (res.status === 403) {
    await res.body?.cancel?.().catch(() => {});
    throw { status: 403, code: 'disclosure_refused' };
  }
  if (res.status !== 200) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`CachedR2Meta range returned HTTP ${res.status}`);
  }
  if (l1Lru && l1Key) {
    const ccLower = (res.headers.get('cache-control') ?? '').toLowerCase();
    const rawSize = res.headers.get('x-r2-size');
    const fullSize = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;
    const rawLen = res.headers.get('content-length');
    const declaredLen = rawLen && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
    const contentEncoding = res.headers.get('x-r2-content-encoding');
    const strong = strongEtagOf({
      etag: res.headers.get('x-r2-etag') ?? undefined,
      httpEtag: res.headers.get('etag') ?? undefined,
    });
    if (
      ccLower.includes('public') &&
      ccLower.includes('immutable') &&
      !ccLower.includes('no-store') &&
      !ccLower.includes('private') &&
      !contentEncoding &&
      strong &&
      fullSize !== undefined &&
      Number.isSafeInteger(fullSize) &&
      fullSize > 0 &&
      (declaredLen === undefined || declaredLen <= MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES)
    ) {
      const bytes = await res.arrayBuffer();
      if (bytes.byteLength >= 1 && bytes.byteLength <= MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES) {
        const entry: CachedRangeEntry = {
          bytes,
          size: fullSize,
          etag: strong.etag,
          httpEtag: strong.httpEtag,
        };
        l1Lru.set(l1Key, entry);
        return syntheticR2ObjectFromCachedRange(entry);
      }
      return syntheticR2ObjectFromCachedRange({
        bytes,
        size: fullSize,
        etag: strong.etag,
        httpEtag: strong.httpEtag,
      });
    }
  }
  return syntheticR2Object(res, true);
}

/** Direct R2 range fallback populating an isolate-scoped L1 LRU for content-addressed immutable slices. */
export async function fetchDirectR2RangeWithL1(
  raw: Bucket,
  key: string,
  offset: number,
  length: number,
  l1Lru: IsolateRangeLru,
  counters?: { l1Hits?: number; l2Calls?: number },
) {
  const validRange = isCacheableR2Range({ offset, length });
  const l1Key =
    validRange && length <= MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES
      ? `${key}\0${offset}\0${length}`
      : undefined;
  if (l1Key) {
    const hit = l1Lru.get(l1Key);
    if (hit) {
      if (counters) counters.l1Hits = (counters.l1Hits ?? 0) + 1;
      return syntheticR2ObjectFromCachedRange(hit);
    }
  }
  if (counters) counters.l2Calls = (counters.l2Calls ?? 0) + 1;
  const obj = await raw.get(key, { range: { offset, length } });
  if (!obj || !l1Key) return obj;
  const strong = strongEtagOf(obj);
  const contentEncoding = obj.httpMetadata?.contentEncoding;
  const validSize =
    offset >= 0 &&
    typeof obj.size === 'number' &&
    Number.isSafeInteger(obj.size) &&
    obj.size > 0 &&
    offset < obj.size;
  const expectedLen = validSize ? Math.min(length, obj.size! - offset) : undefined;
  if (
    validSize &&
    expectedLen !== undefined &&
    expectedLen >= 1 &&
    expectedLen <= MAX_ISOLATE_RANGE_LRU_ENTRY_BYTES &&
    strong &&
    !contentEncoding &&
    typeof obj.arrayBuffer === 'function'
  ) {
    const bytes = await obj.arrayBuffer();
    if (bytes.byteLength === expectedLen) {
      const entry: CachedRangeEntry = {
        bytes,
        size: obj.size!,
        etag: strong.etag,
        httpEtag: strong.httpEtag,
      };
      l1Lru.set(l1Key, entry);
      return syntheticR2ObjectFromCachedRange(entry);
    }
    return syntheticR2ObjectFromCachedRange({
      bytes,
      size: obj.size!,
      etag: strong.etag,
      httpEtag: strong.httpEtag,
    });
  }
  return obj;
}

function applyNoStoreR2Headers(
  headers: Headers,
  obj: { etag?: string; httpEtag?: string },
  strong: { etag: string; httpEtag: string } | undefined,
  contentEncoding: string | undefined,
): void {
  if (strong) {
    headers.set('etag', strong.httpEtag);
    headers.set('x-r2-etag', strong.etag);
  } else {
    const rawEtag = typeof obj.etag === 'string' ? obj.etag.trim() : '';
    const rawHttpEtag = typeof obj.httpEtag === 'string' ? obj.httpEtag.trim() : '';
    const isWeak = (value: string) => /^W\//i.test(value);
    if (rawHttpEtag && (!isWeak(rawEtag) || isWeak(rawHttpEtag))) {
      headers.set('etag', rawHttpEtag);
    }
    if (rawEtag) {
      headers.set('x-r2-etag', rawEtag);
    }
  }
  if (contentEncoding) headers.set('x-r2-content-encoding', contentEncoding);
}

/** Pure `CachedR2Meta` entrypoint handler caching whole immutable `<= 4 MiB` objects and `<= 2 MiB` ranges. */
export function createCachedR2MetaHandler() {
  return async (request: Request, env: Env): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return problem('question', 400);
    }
    if (
      (typeof env.AUDIENCE_SCOPE === 'string' &&
        env.AUDIENCE_SCOPE.trim() !== '' &&
        env.AUDIENCE_SCOPE.trim() !== 'public') ||
      isNonPublicRequestScope(request, url)
    ) {
      return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
    }
    if (request.method !== 'GET') return problem('question', 405);
    if (url.search !== '' || request.headers.has('range')) return problem('question', 400);
    const metaMatch = R2_META_CACHE_PATH_RE.exec(url.pathname);
    const rangeMatch = metaMatch ? null : R2_RANGE_CACHE_PATH_RE.exec(url.pathname);
    if (!metaMatch && !rangeMatch) return problem('question', 400);
    let key: string;
    let range: { offset: number; length: number } | undefined;
    if (rangeMatch) {
      const offset = Number(rangeMatch[1]!);
      const length = Number(rangeMatch[2]!);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > MAX_R2_RANGE_CACHE_BYTES
      ) {
        return problem('question', 400);
      }
      range = { offset, length };
      try {
        key = decodeURIComponent(rangeMatch[3]!);
      } catch {
        return problem('question', 400);
      }
    } else {
      try {
        key = decodeURIComponent(metaMatch![1]!);
      } catch {
        return problem('question', 400);
      }
    }
    if (!isSafeImmutableR2Key(key)) return problem('question', 400);
    if (!env.ROW_SEARCH_BUCKET || typeof env.ROW_SEARCH_BUCKET.get !== 'function') {
      return problem('broken', 503);
    }
    try {
      const obj = range
        ? await env.ROW_SEARCH_BUCKET.get(key, { range })
        : await env.ROW_SEARCH_BUCKET.get(key);
      if (!obj) {
        return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      const strong = strongEtagOf(obj);
      const contentEncoding = obj.httpMetadata?.contentEncoding;
      const validSize =
        typeof obj.size === 'number' && Number.isSafeInteger(obj.size) && obj.size >= 0;

      if (range) {
        if (validSize && range.offset >= obj.size!) {
          await obj.body?.cancel?.().catch(() => {});
          return new Response(null, { status: 416, headers: { 'cache-control': 'no-store' } });
        }
        const expectedLen = validSize ? Math.min(range.length, obj.size! - range.offset) : undefined;
        if (
          validSize &&
          obj.size! > 0 &&
          expectedLen !== undefined &&
          expectedLen >= 1 &&
          expectedLen <= MAX_R2_RANGE_CACHE_BYTES &&
          strong &&
          !contentEncoding &&
          typeof obj.arrayBuffer === 'function'
        ) {
          const bytes = await obj.arrayBuffer();
          if (bytes.byteLength !== expectedLen) return problem('broken', 503);
          return new Response(bytes, {
            status: 200,
            headers: {
              'cache-control': R2_META_CACHE_CONTROL,
              'content-length': String(bytes.byteLength),
              'x-r2-size': String(obj.size),
              'content-type': 'application/octet-stream',
              etag: strong.httpEtag,
              'x-r2-etag': strong.etag,
            },
          });
        }
        const headers = new Headers({
          'cache-control': 'no-store',
          'content-type': 'application/octet-stream',
        });
        applyNoStoreR2Headers(headers, obj, strong, contentEncoding);
        if (validSize) {
          headers.set('x-r2-size', String(obj.size));
        }
        if (obj.body) return new Response(obj.body, { status: 200, headers });
        if (typeof obj.arrayBuffer === 'function') {
          const bytes = await obj.arrayBuffer();
          if (expectedLen !== undefined && bytes.byteLength !== expectedLen) {
            return problem('broken', 503);
          }
          headers.set('content-length', String(bytes.byteLength));
          return new Response(bytes, { status: 200, headers });
        }
        return problem('broken', 503);
      }

      const validCacheSize = validSize && obj.size! > 0 && obj.size! <= MAX_R2_META_CACHE_BYTES;
      if (validCacheSize && strong && !contentEncoding && typeof obj.arrayBuffer === 'function') {
        const bytes = await obj.arrayBuffer();
        if (bytes.byteLength !== obj.size) return problem('broken', 503);
        return new Response(bytes, {
          status: 200,
          headers: {
            'cache-control': R2_META_CACHE_CONTROL,
            'content-length': String(bytes.byteLength),
            'x-r2-size': String(bytes.byteLength),
            'content-type': 'application/octet-stream',
            etag: strong.httpEtag,
            'x-r2-etag': strong.etag,
          },
        });
      }
      const headers = new Headers({
        'cache-control': 'no-store',
        'content-type': 'application/octet-stream',
      });
      applyNoStoreR2Headers(headers, obj, strong, contentEncoding);
      if (validSize) {
        headers.set('content-length', String(obj.size));
        headers.set('x-r2-size', String(obj.size));
      }
      if (obj.body) return new Response(obj.body, { status: 200, headers });
      if (typeof obj.arrayBuffer === 'function') {
        const bytes = await obj.arrayBuffer();
        if (!headers.has('content-length')) {
          headers.set('content-length', String(bytes.byteLength));
        }
        if (!headers.has('x-r2-size')) {
          headers.set('x-r2-size', String(bytes.byteLength));
        }
        return new Response(bytes, { status: 200, headers });
      }
      return problem('broken', 503);
    } catch {
      return problem('broken', 503);
    }
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isStringList = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= max &&
  value.every((item) => typeof item === 'string' && item.length > 0);

const isStringFilters = (value: unknown): value is Record<string, string[]> =>
  isRecord(value) &&
  Object.entries(value).every(
    ([key, items]) =>
      key.length > 0 && Array.isArray(items) && items.every((item) => typeof item === 'string'),
  );

const isDateRange = (value: unknown): boolean =>
  isRecord(value) &&
  (value.from === undefined || value.from === null || typeof value.from === 'string') &&
  (value.to === undefined || value.to === null || typeof value.to === 'string') &&
  (value.field === undefined || (typeof value.field === 'string' && value.field.length > 0));

const isKeyPart = (value: unknown): value is string | number =>
  (typeof value === 'string' && value.length > 0) ||
  (typeof value === 'number' && Number.isSafeInteger(value));

const isNodeRef = (value: unknown): value is { dataset: string; key: (string | number)[] } =>
  isRecord(value) &&
  typeof value.dataset === 'string' &&
  value.dataset.length > 0 &&
  Array.isArray(value.key) &&
  value.key.length > 0 &&
  value.key.length <= 16 &&
  value.key.every(isKeyPart);

function manifestTtlMs(env: Env): number {
  if (typeof env.MANIFEST_TTL_MS !== 'string' || !env.MANIFEST_TTL_MS.trim()) return freshFor;
  const raw = Number(env.MANIFEST_TTL_MS);
  if (!Number.isFinite(raw) || raw < 0) return freshFor;
  return Math.min(freshFor, Math.floor(raw));
}

function parseBoundedIntVar(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a positive integer string.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer string.`);
  }
  return value;
}

function isSafeRelativePrefix(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.length || raw !== raw.trim()) return false;
  if (/[\x00-\x1f\x7f\\:?#]/.test(raw) || encodedTraversalRe.test(raw)) return false;
  if (raw.startsWith('/') || raw.endsWith('/')) return false;
  return raw.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

const forbiddenObjectKeys = new Set(['__proto__', 'constructor', 'prototype']);

function parseShardBindings(env: Env): Record<string, string> | undefined {
  if (env.SHARD_BINDINGS !== undefined) {
    if (!isRecord(env.SHARD_BINDINGS)) {
      throw new Error('SHARD_BINDINGS must be a plain object.');
    }
    const out = Object.create(null) as Record<string, string>;
    for (const [shardId, binding] of Object.entries(env.SHARD_BINDINGS)) {
      if (forbiddenObjectKeys.has(shardId) || typeof binding !== 'string' || !binding.trim()) {
        throw new Error(`Invalid SHARD_BINDINGS entry for '${shardId}'.`);
      }
      out[shardId] = binding.trim();
    }
    return out;
  }
  if (typeof env.SHARD_BINDINGS_JSON !== 'string' || !env.SHARD_BINDINGS_JSON.trim()) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(env.SHARD_BINDINGS_JSON);
  } catch {
    throw new Error('SHARD_BINDINGS_JSON must be valid JSON.');
  }
  if (!isRecord(raw)) {
    throw new Error('SHARD_BINDINGS_JSON must be a JSON object.');
  }
  const out = Object.create(null) as Record<string, string>;
  for (const [shardId, binding] of Object.entries(raw)) {
    if (forbiddenObjectKeys.has(shardId) || typeof binding !== 'string' || !binding.trim()) {
      throw new Error(`Invalid SHARD_BINDINGS_JSON entry for '${shardId}'.`);
    }
    out[shardId] = binding.trim();
  }
  return out;
}

export function resolveCatalogRegistryConfig(env: Env): {
  catalogRegistry?: Record<string, CatalogRegistryEntry>;
  catalogRootPrefix?: string;
  cacheKey: string;
} {
  let catalogRootPrefix: string | undefined;
  if (typeof env.CATALOG_ROOT_PREFIX === 'string' && env.CATALOG_ROOT_PREFIX.trim().length > 0) {
    const trimmed = env.CATALOG_ROOT_PREFIX.trim();
    if (!isSafeRelativePrefix(trimmed)) {
      throw new Error('CATALOG_ROOT_PREFIX must be a safe relative path prefix.');
    }
    catalogRootPrefix = trimmed;
  }
  let catalogRegistry: Record<string, CatalogRegistryEntry> | undefined;
  if (
    typeof env.CATALOG_REGISTRY_JSON === 'string' &&
    env.CATALOG_REGISTRY_JSON.trim().length > 0
  ) {
    let raw: unknown;
    try {
      raw = JSON.parse(env.CATALOG_REGISTRY_JSON);
    } catch {
      throw new Error('CATALOG_REGISTRY_JSON must be valid JSON.');
    }
    if (!isRecord(raw)) {
      throw new Error('CATALOG_REGISTRY_JSON must be a JSON object.');
    }
    const parsed = Object.create(null) as Record<string, CatalogRegistryEntry>;
    for (const [catName, entry] of Object.entries(raw)) {
      if (forbiddenObjectKeys.has(catName) || !catalogNameRe.test(catName) || !isRecord(entry)) {
        throw new Error(`Invalid CATALOG_REGISTRY_JSON entry for '${catName}'.`);
      }
      if (entry.prefix !== undefined && !isSafeRelativePrefix(entry.prefix)) {
        throw new Error(`Unsafe CATALOG_REGISTRY_JSON prefix for '${catName}'.`);
      }
      if (entry.directoryUrl !== undefined && !isSafeRelativePrefix(entry.directoryUrl)) {
        throw new Error(`Unsafe CATALOG_REGISTRY_JSON directoryUrl for '${catName}'.`);
      }
      if (entry.directory !== undefined && !isRecord(entry.directory)) {
        throw new Error(`Invalid CATALOG_REGISTRY_JSON directory for '${catName}'.`);
      }
      for (const scopeKey of ['audienceScope', 'audience_scope'] as const) {
        const val = entry[scopeKey];
        if (val !== undefined && val !== 'public' && val !== 'enclave_private') {
          throw new Error(`Invalid CATALOG_REGISTRY_JSON ${scopeKey} for '${catName}'.`);
        }
      }
      parsed[catName] = {
        ...(entry.prefix !== undefined ? { prefix: entry.prefix } : {}),
        ...(entry.directoryUrl !== undefined ? { directoryUrl: entry.directoryUrl } : {}),
        ...(entry.directory !== undefined ? { directory: entry.directory } : {}),
        ...(entry.audienceScope !== undefined
          ? { audienceScope: entry.audienceScope as 'public' | 'enclave_private' }
          : {}),
        ...(entry.audience_scope !== undefined
          ? { audience_scope: entry.audience_scope as 'public' | 'enclave_private' }
          : {}),
      };
    }
    catalogRegistry = parsed;
  }
  const canonicalEntries = catalogRegistry
    ? Object.keys(catalogRegistry)
        .sort()
        .map((k) => [k, catalogRegistry![k]])
    : null;
  const cacheKey = `${catalogRootPrefix ?? ''}\0${JSON.stringify(canonicalEntries)}`;
  return { catalogRegistry, catalogRootPrefix, cacheKey };
}

function isCatalogEntryNonPublic(
  registry: Record<string, CatalogRegistryEntry> | undefined,
  catalogName: string,
): boolean {
  if (!registry || !Object.hasOwn(registry, catalogName)) return false;
  const entry = registry[catalogName];
  if (!entry) return false;
  return isNonPublicAudience(entry);
}

/** Resolve and fail-closed validate single-table (<= 2000, default 120) and fanout (<= 2000) subrequest caps. */
export function resolveSubrequestBudgets(env: Env): SubrequestBudget {
  const maxSubrequests = parseBoundedIntVar(
    env.MAX_SUBREQUESTS,
    limits.maxSubrequests,
    'MAX_SUBREQUESTS',
  );
  if (maxSubrequests > MAX_ALLOWED_SUBREQUESTS) {
    throw new Error(
      `MAX_SUBREQUESTS (${maxSubrequests}) exceeds allowed limit (${MAX_ALLOWED_SUBREQUESTS}).`,
    );
  }
  const maxFanoutSubrequests = parseBoundedIntVar(
    env.MAX_FANOUT_SUBREQUESTS,
    limits.maxFanoutSubrequests,
    'MAX_FANOUT_SUBREQUESTS',
  );
  if (maxFanoutSubrequests < maxSubrequests || maxFanoutSubrequests > MAX_ALLOWED_SUBREQUESTS) {
    throw new Error(
      `MAX_FANOUT_SUBREQUESTS (${maxFanoutSubrequests}) must be between MAX_SUBREQUESTS (${maxSubrequests}) and ${MAX_ALLOWED_SUBREQUESTS}.`,
    );
  }
  return { maxSubrequests, maxFanoutSubrequests };
}

function subrequestLimitForRoute(
  route: MatchedRoute['route'],
  body: Record<string, unknown>,
  budget: SubrequestBudget,
): number {
  return route === 'search_v2' && typeof body.dataset !== 'string'
    ? budget.maxFanoutSubrequests
    : budget.maxSubrequests;
}

type RequestBudget = {
  used: number;
  cachedR2Meta?: CachedR2MetaBinding;
  audiencePublic: boolean;
  l1RangeLru?: IsolateRangeLru;
  l1Hits: number;
  l2Calls: number;
};
const requestBudgetStorage = new AsyncLocalStorage<RequestBudget>();
const stableBuckets = new WeakMap<Bucket, Bucket>();

// Engines key completed index data by bucket. Only the counter and per-request cache binding live in ALS.
// sayWithinBudget decides which limit applies after the engine has handled fanout.
function getStableCountedBucket(raw: Bucket): Bucket {
  const existing = stableBuckets.get(raw);
  if (existing) return existing;
  const bucket: Bucket = {
    async get(key, options) {
      const store = requestBudgetStorage.getStore();
      if (store) store.used += 1;
      if (options?.onlyIf === undefined && isSafeImmutableR2Key(key)) {
        const l1Lru =
          store?.audiencePublic && store.l1RangeLru && isContentAddressedR2Key(key)
            ? store.l1RangeLru
            : undefined;
        if (store?.cachedR2Meta) {
          if (options?.range === undefined) {
            return fetchCachedR2MetaObject(store.cachedR2Meta, key);
          }
          if (isCacheableR2Range(options.range)) {
            return fetchCachedR2RangeObject(
              store.cachedR2Meta,
              key,
              options.range.offset,
              options.range.length,
              l1Lru,
              store,
            );
          }
        } else if (l1Lru && isCacheableR2Range(options?.range)) {
          return fetchDirectR2RangeWithL1(
            raw,
            key,
            options.range.offset,
            options.range.length,
            l1Lru,
            store,
          );
        }
      }
      return raw.get(key, options);
    },
  };
  if (raw.head) {
    const head = raw.head.bind(raw);
    bucket.head = (key) => {
      const store = requestBudgetStorage.getStore();
      if (store) store.used += 1;
      return head(key);
    };
  }
  stableBuckets.set(raw, bucket);
  return bucket;
}

function withR2L1Header(
  res: Response,
  budget: Pick<RequestBudget, 'l1Hits' | 'l2Calls'>,
): Response {
  const total = budget.l1Hits + budget.l2Calls;
  if (total <= 0 || res.status === 403) return res;
  const headers = new Headers(res.headers);
  headers.set('x-row-search-r2-l1', `${budget.l1Hits}/${total}`);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function withRequestBudget(
  dispatch: (
    request: Request,
    env: Env,
    context: unknown,
    budget: RequestBudget,
  ) => Promise<Response>,
  l1RangeLru?: IsolateRangeLru,
) {
  return (request: Request, env: Env, context: unknown) => {
    const budget: RequestBudget = {
      used: 0,
      cachedR2Meta: getCachedR2MetaBinding(context),
      audiencePublic: isPublicEnvAndRequest(request, env),
      ...(l1RangeLru ? { l1RangeLru } : {}),
      l1Hits: 0,
      l2Calls: 0,
    };
    return requestBudgetStorage.run(budget, dispatch, request, env, context, budget);
  };
}

function checkReportedCounter(
  raw: unknown,
): { kind: 'ok'; value: number } | { kind: 'interrupted' } | { kind: 'broken' } {
  if (raw === undefined) return { kind: 'ok', value: 0 };
  if (typeof raw !== 'number' || Number.isNaN(raw) || raw < 0 || raw === -Infinity) {
    return { kind: 'broken' };
  }
  if (raw === Infinity) return { kind: 'interrupted' };
  return { kind: 'ok', value: raw };
}

type RouteTelemetryState = {
  degraded: boolean;
  zeroHits: boolean;
  subrequests: number;
  errorLogged: boolean;
  wasmError: boolean;
  errorCode?: string;
};

function routeTelemetryMode(route: MatchedRoute['route'], parsedBody: unknown): string {
  if (route === 'search_v2') {
    return isRecord(parsedBody) && parsedBody.mode === 'hybrid' ? 'hybrid' : 'sparse';
  }
  if (route === 'search_v1') return 'sparse';
  if (route === 'graph_neighbors') return 'neighbors';
  if (route === 'graph_paths') return 'paths';
  if (
    route === 'capabilities' ||
    route === 'suggest' ||
    route === 'passages' ||
    route === 'passages_section' ||
    route === 'facets' ||
    route === 'resolve'
  ) {
    return route;
  }
  return 'analytics';
}

function observeDirectResult(result: unknown, observe?: RouteTelemetryState): void {
  if (!observe || !isRecord(result)) return;
  observe.degraded =
    result.degraded === true ||
    result.unread === true ||
    (Array.isArray(result.unreadTables) && result.unreadTables.length > 0);
  observe.zeroHits = Array.isArray(result.results)
    ? result.results.length === 0
    : Array.isArray(result.rows)
      ? result.rows.length === 0
      : false;
}

function sayWithinBudget(
  result: unknown,
  route: MatchedRoute['route'],
  body: Record<string, unknown>,
  budget: SubrequestBudget,
  bucketCount: number,
  allowCache = false,
  observe?: RouteTelemetryState,
  extraHeaders?: Record<string, string>,
): Response {
  const limit = subrequestLimitForRoute(route, body, budget);
  let maxUsed = bucketCount;
  if (isRecord(result)) {
    const reported = [
      checkReportedCounter(result.subrequests),
      checkReportedCounter(isRecord(result.rangeGets) ? result.rangeGets.total : undefined),
      checkReportedCounter(
        isRecord(result.telemetry) ? result.telemetry.totalSubrequests : undefined,
      ),
    ];
    for (const check of reported) {
      if (check.kind === 'broken') {
        if (observe) {
          observe.subrequests = maxUsed;
          observe.errorCode = 'broken_counter';
        }
        return problem('broken', 503);
      }
      if (check.kind === 'interrupted') {
        if (observe) {
          observe.subrequests = maxUsed;
          observe.errorCode = 'subrequest_budget';
        }
        return problem('interrupted', 504);
      }
      if (check.value > maxUsed) maxUsed = check.value;
    }
  }
  if (observe) observe.subrequests = maxUsed;
  if (maxUsed > limit) {
    if (observe) observe.errorCode = 'subrequest_budget';
    return problem('interrupted', 504);
  }
  observeDirectResult(result, observe);
  return say(
    result,
    200,
    allowCache && isQueryResultCacheable(result)
      ? { 'cache-control': QUERY_CACHE_CONTROL, ...extraHeaders }
      : extraHeaders,
  );
}

function normalizeEngine(input: Engine | SearchGraphWorkerEngine): SearchGraphWorkerEngine {
  return typeof input === 'function' ? { capabilities: ['sparse'], search: input } : input;
}

function searchTablesOf(manifest: AnyRowManifest): RowTable[] {
  return manifest.schema_version === 'ddk-search-graph-v2'
    ? (manifest.planes.search ?? [])
    : manifest.tables;
}

function questionOf(value: unknown): RowQuestion | undefined {
  if (!isRecord(value)) return undefined;
  const query = value.query;
  const matching = value.matching === undefined ? 'all' : value.matching;
  const dataset = value.dataset;
  const limit = value.limit === undefined ? 20 : value.limit;
  const page = value.page === undefined ? 1 : value.page;
  const good =
    typeof query === 'string' &&
    query.length <= limits.query &&
    lookup(query) !== '' &&
    (matching === 'all' || matching === 'any') &&
    (dataset === undefined || (typeof dataset === 'string' && dataset.length > 0)) &&
    typeof limit === 'number' &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= limits.pageRows &&
    typeof page === 'number' &&
    Number.isInteger(page) &&
    page >= 1;
  return good
    ? {
        query,
        matching,
        limit,
        page,
        ...(typeof dataset === 'string' ? { dataset } : {}),
      }
    : undefined;
}

function isValidSearchV2Request(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const base = questionOf({
    query: value.query,
    matching: value.matching,
    dataset: value.dataset,
    limit: value.limit,
    page: value.page,
  });
  if (!base) return false;
  if (value.mode !== undefined && value.mode !== 'sparse' && value.mode !== 'hybrid') return false;
  if (value.searchMode !== undefined && !isValidSearchMode(value.searchMode)) return false;
  if (value.searchMode === 'regex' && value.regex === undefined) return false;
  if (value.typoMode !== undefined && !isValidTypoMode(value.typoMode)) return false;
  if (value.regex !== undefined && !isValidSafeRegex(value.regex)) return false;
  if (value.filters !== undefined && !isStringFilters(value.filters)) return false;
  if (value.dateRange !== undefined && value.dateRange !== null && !isDateRange(value.dateRange))
    return false;
  if (value.cursor !== undefined && value.cursor !== null && typeof value.cursor !== 'string')
    return false;
  if (
    value.search_fields !== undefined &&
    value.search_fields !== null &&
    !isValidSearchFields(value.search_fields)
  )
    return false;
  if (!validSearchOptions(value) || !validateQueryVectorPair(value).ok) return false;
  return true;
}

const hasPassageConfig = (value: unknown): boolean =>
  (typeof value === 'string' && value.trim().length > 0) ||
  (isRecord(value) && Object.keys(value).length > 0);

/** Valid v2 graph manifests nest past depth 8 (`planes.graph.edgeTypes[].link...`); check full manifest with depth 32 while keeping default 8 on `passages`. */
const MANIFEST_AUDIENCE_MAX_DEPTH = 32;
const isManifestNonPublic = (manifest: AnyRowManifest): boolean =>
  isNonPublicAudience(manifest, MANIFEST_AUDIENCE_MAX_DEPTH) ||
  (manifest.schema_version === 'ddk-search-graph-v2' &&
    (isNonPublicAudience(manifest.passages) ||
      (manifest.planes.search ?? []).some((table) => isNonPublicAudience(table.passages))));

const VISIBILITY_RANK_KEY = 'visibility_rank';
const VISIBILITY_FIELD_LIST_KEYS = ['metadataFields', 'facets', 'payloadFields'] as const;
const VISIBILITY_ENVELOPE_KEYS = [
  'metadata',
  'facets',
  'fields',
  'properties',
  'attributes',
  'node',
  'target',
  'edge',
  'payload',
] as const;

const isVisibleZeroRankValue = (value: unknown): boolean => Object.is(value, 0) || value === '0';

function isTableVisibilityGuarded(table: unknown): boolean {
  if (!isRecord(table)) return false;
  if (
    isRecord(table.suggestFilters) &&
    Object.keys(table.suggestFilters).some((key) => key.toLowerCase() === VISIBILITY_RANK_KEY)
  ) {
    return true;
  }
  for (const fieldListKey of VISIBILITY_FIELD_LIST_KEYS) {
    const list = table[fieldListKey];
    if (
      Array.isArray(list) &&
      list.some((item) => typeof item === 'string' && item.toLowerCase() === VISIBILITY_RANK_KEY)
    ) {
      return true;
    }
  }
  return false;
}

type VisibilityGuardMap = {
  searchAnyGuarded: boolean;
  exactAnyGuarded: boolean;
  graphAnyGuarded: boolean;
  guardedDatasets: Set<string>;
};

function visibilityGuardMapOf(manifest: AnyRowManifest): VisibilityGuardMap {
  const guardedDatasets = new Set<string>();
  const mark = (entry: unknown): boolean => {
    if (!isTableVisibilityGuarded(entry)) return false;
    const rec = entry as Record<string, unknown>;
    for (const idKey of ['dataset', 'datasetId', 'alias', 'name'] as const) {
      if (typeof rec[idKey] === 'string' && rec[idKey]) guardedDatasets.add(rec[idKey]);
    }
    return true;
  };
  let searchAnyGuarded = false;
  for (const table of searchTablesOf(manifest)) {
    if (mark(table)) searchAnyGuarded = true;
  }
  let exactAnyGuarded = false;
  let graphAnyGuarded = false;
  if (manifest.schema_version === 'ddk-search-graph-v2') {
    for (const table of manifest.planes.exactKeys ?? []) {
      if (mark(table)) exactAnyGuarded = true;
    }
    for (const table of manifest.planes.graph?.nodeTables ?? []) {
      if (mark(table)) graphAnyGuarded = true;
    }
  }
  return { searchAnyGuarded, exactAnyGuarded, graphAnyGuarded, guardedDatasets };
}

function isRequestVisibilityGuarded(
  guards: VisibilityGuardMap,
  route: Exclude<MatchedRoute['route'], 'capabilities'>,
  body: Record<string, unknown>,
): boolean {
  if (route === 'resolve') {
    return typeof body.dataset === 'string'
      ? guards.guardedDatasets.has(body.dataset)
      : guards.exactAnyGuarded;
  }
  if (
    route === 'search_v1' ||
    route === 'search_v2' ||
    route === 'facets' ||
    route === 'passages' ||
    route === 'suggest'
  ) {
    return typeof body.dataset === 'string'
      ? guards.guardedDatasets.has(body.dataset)
      : guards.searchAnyGuarded;
  }
  if (guards.graphAnyGuarded) return true;
  if (
    route === 'graph_paths' &&
    typeof body.targetDataset === 'string' &&
    guards.guardedDatasets.has(body.targetDataset)
  ) {
    return true;
  }
  for (const refKey of ['node', 'start', 'target'] as const) {
    const ref = body[refKey];
    if (
      isRecord(ref) &&
      typeof ref.dataset === 'string' &&
      guards.guardedDatasets.has(ref.dataset)
    ) {
      return true;
    }
  }
  return false;
}

function withInjectedVisibilityFilter(
  body: Record<string, unknown>,
  guarded: boolean,
): Record<string, unknown> {
  if (!guarded) return body;
  const existing = isRecord(body.filters) ? body.filters : {};
  const nextFilters: Record<string, unknown> = {};
  for (const key of Object.keys(existing)) {
    if (key.toLowerCase() !== VISIBILITY_RANK_KEY) nextFilters[key] = existing[key];
  }
  nextFilters[VISIBILITY_RANK_KEY] = ['0'];
  return { ...body, filters: nextFilters };
}

function collectVisibilityRankValues(
  node: unknown,
  out: unknown[],
  seen: WeakSet<object>,
  depth = 0,
): void {
  if (!isRecord(node) || depth > 4 || seen.has(node)) return;
  seen.add(node);
  for (const key of Object.keys(node)) {
    if (key.toLowerCase() === VISIBILITY_RANK_KEY) out.push(node[key]);
  }
  for (const envKey of VISIBILITY_ENVELOPE_KEYS) {
    const child = node[envKey];
    if (isRecord(child)) collectVisibilityRankValues(child, out, seen, depth + 1);
  }
}

function isObjectVisibilityAllowed(item: unknown, guarded: boolean): boolean {
  if (!isRecord(item)) return true;
  const values: unknown[] = [];
  collectVisibilityRankValues(item, values, new WeakSet<object>());
  if (values.length > 0) return values.every(isVisibleZeroRankValue);
  return !guarded;
}

function datasetGuardForItem(
  item: unknown,
  guards: VisibilityGuardMap,
  defaultGuarded: boolean,
): boolean {
  if (isRecord(item)) {
    if (typeof item.dataset === 'string' && item.dataset) {
      return guards.guardedDatasets.has(item.dataset);
    }
    if (isRecord(item.node) && typeof item.node.dataset === 'string' && item.node.dataset) {
      return guards.guardedDatasets.has(item.node.dataset);
    }
    if (isRecord(item.target) && typeof item.target.dataset === 'string' && item.target.dataset) {
      return guards.guardedDatasets.has(item.target.dataset);
    }
  }
  return defaultGuarded;
}

function isPathVisibilityAllowed(
  path: unknown,
  guards: VisibilityGuardMap,
  defaultGuarded: boolean,
): boolean {
  if (!isRecord(path)) return true;
  const listKeys = (['nodes', 'edges', 'steps', 'hops'] as const).filter((k) =>
    Array.isArray(path[k]),
  );
  if (listKeys.length === 0) {
    return isObjectVisibilityAllowed(path, datasetGuardForItem(path, guards, defaultGuarded));
  }
  // Check any visibility_rank carried directly on the path wrapper, while requiring
  // element-level rank verification on its nodes/edges/steps/hops when guarded.
  if (!isObjectVisibilityAllowed(path, false)) return false;
  let elementCount = 0;
  for (const listKey of listKeys) {
    for (const part of path[listKey] as unknown[]) {
      elementCount += 1;
      if (!isObjectVisibilityAllowed(part, datasetGuardForItem(part, guards, defaultGuarded))) {
        return false;
      }
    }
  }
  return elementCount > 0 || !defaultGuarded;
}

function filterVisibilityRankFacetBuckets(raw: unknown): { value: unknown; dropped: boolean } {
  if (Array.isArray(raw)) {
    const kept = raw.filter((bucket) => {
      if (!isRecord(bucket)) return isVisibleZeroRankValue(bucket);
      const val = Object.hasOwn(bucket, 'value')
        ? bucket.value
        : Object.hasOwn(bucket, 'key')
          ? bucket.key
          : undefined;
      return isVisibleZeroRankValue(val);
    });
    return { value: kept, dropped: kept.length !== raw.length };
  }
  if (isRecord(raw)) {
    const out: Record<string, unknown> = {};
    let dropped = false;
    for (const key of Object.keys(raw)) {
      if (isVisibleZeroRankValue(key)) out[key] = raw[key];
      else dropped = true;
    }
    return { value: out, dropped };
  }
  if (isVisibleZeroRankValue(raw)) return { value: raw, dropped: false };
  return { value: [], dropped: true };
}

function filterVisibilityRankResult(
  result: unknown,
  route: Exclude<MatchedRoute['route'], 'capabilities'>,
  guards: VisibilityGuardMap,
  guarded: boolean,
): { refused: true } | { refused: false; value: unknown } {
  if (!isRecord(result)) return { refused: false, value: result };
  // Never leak a graph root node or compact graph envelope carrying a non-zero visibility_rank.
  if (route === 'graph_neighbors' || route === 'graph_paths') {
    for (const rootKey of ['node', 'start', 'target'] as const) {
      const rootVal = result[rootKey];
      if (!isRecord(rootVal)) continue;
      const vals: unknown[] = [];
      collectVisibilityRankValues(rootVal, vals, new WeakSet<object>());
      if (vals.length > 0 && !vals.every(isVisibleZeroRankValue)) {
        return { refused: true };
      }
    }
  }
  if (
    route === 'graph_rpq' ||
    route === 'graph_macro' ||
    route === 'graph_audit' ||
    route === 'graph_witness_pack'
  ) {
    const topVals: unknown[] = [];
    for (const key of Object.keys(result)) {
      if (key.toLowerCase() === VISIBILITY_RANK_KEY) topVals.push(result[key]);
    }
    if (topVals.length > 0 && !topVals.every(isVisibleZeroRankValue)) {
      return { refused: true };
    }
  }

  let next: Record<string, unknown> | undefined;
  let droppedAny = false;
  const setField = (key: string, value: unknown) => {
    next ??= { ...result };
    next[key] = value;
  };

  for (const listKey of [
    'rows',
    'results',
    'hits',
    'matches',
    'records',
    'docs',
    'passages',
    'suggestions',
    'items',
    'neighbors',
    'nodes',
    'edges',
    'bindings',
    'cycles',
    'candidates',
    'supernodes',
    'super_edges',
    'global_predicate_pills',
    'global_churn_pills',
  ] as const) {
    const list = result[listKey];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((item) =>
      isObjectVisibilityAllowed(item, datasetGuardForItem(item, guards, guarded)),
    );
    if (kept.length !== list.length) {
      droppedAny = true;
      setField(listKey, kept);
    }
  }

  if (route === 'graph_rpq' && isRecord(result.witness)) {
    const witness = result.witness;
    const witnessOk =
      isObjectVisibilityAllowed(witness, guarded) &&
      (['nodes', 'edges', 'steps', 'hops'] as const).every((listKey) => {
        const list = witness[listKey];
        if (!Array.isArray(list)) return true;
        return list.every((part) =>
          isObjectVisibilityAllowed(part, datasetGuardForItem(part, guards, guarded)),
        );
      });
    if (!witnessOk) {
      droppedAny = true;
      setField('witness', null);
      setField('status', 'unmatched');
      setField('highestTier', null);
    }
  }

  if (route === 'graph_macro' && isRecord(result.stpgc)) {
    if (!isObjectVisibilityAllowed(result.stpgc, guarded)) {
      droppedAny = true;
      setField('stpgc', {});
    }
  }

  if (route === 'graph_audit' && isRecord(result.summary)) {
    if (!isObjectVisibilityAllowed(result.summary, guarded)) {
      droppedAny = true;
      next ??= { ...result };
      delete next.summary;
    }
  }

  if (Array.isArray(result.paths)) {
    const kept = result.paths.filter((path) => isPathVisibilityAllowed(path, guards, guarded));
    if (kept.length !== result.paths.length) {
      droppedAny = true;
      setField('paths', kept);
    }
  }

  for (const singleKey of ['match', 'record', 'row'] as const) {
    const single = result[singleKey];
    if (
      isRecord(single) &&
      !isObjectVisibilityAllowed(single, datasetGuardForItem(single, guards, guarded))
    ) {
      droppedAny = true;
      setField(singleKey, null);
    }
  }

  if (isRecord(result.facets)) {
    let facetsNext: Record<string, unknown> | undefined;
    for (const key of Object.keys(result.facets)) {
      if (key.toLowerCase() !== VISIBILITY_RANK_KEY) continue;
      const filtered = filterVisibilityRankFacetBuckets(result.facets[key]);
      if (filtered.dropped) {
        droppedAny = true;
        facetsNext ??= { ...result.facets };
        facetsNext[key] = filtered.value;
      }
    }
    if (facetsNext) setField('facets', facetsNext);
  }

  if (droppedAny && next) {
    if (route === 'graph_witness_pack') {
      // Never return stale markdown/CSV rendered from dropped withheld items.
      delete next.rendered;
    }
    delete next.total;
    delete next.totalCount;
    delete next.totalMatching;
    delete next.count;
    if (Array.isArray(next.super_edges)) {
      next.super_edges_total = next.super_edges.length;
    } else {
      delete next.super_edges_total;
    }
    next.degraded = true;
    return { refused: false, value: next };
  }
  return { refused: false, value: result };
}

function isValidPassagesRequest(value: unknown): value is Record<string, unknown> {
  return isValidPassagesBody(value);
}

function isValidFacetsRequest(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (typeof value.dataset !== 'string' || !value.dataset) return false;
  if (
    value.query !== undefined &&
    (typeof value.query !== 'string' || value.query.length > limits.query)
  )
    return false;
  if (value.filters !== undefined && !isStringFilters(value.filters)) return false;
  if (value.facets !== undefined && !isStringList(value.facets, 64)) return false;
  if (value.minCellCount !== undefined && !isValidMinCellCount(value.minCellCount)) return false;
  if (value.dateIntervals !== undefined && !isValidDateIntervals(value.dateIntervals)) return false;
  if (value.numericHistograms !== undefined && !isValidNumericHistograms(value.numericHistograms))
    return false;
  if (
    value.search_fields !== undefined &&
    value.search_fields !== null &&
    !isValidSearchFields(value.search_fields)
  )
    return false;
  if (
    value.limit !== undefined &&
    (typeof value.limit !== 'number' ||
      !Number.isInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > limits.pageRows)
  )
    return false;
  return true;
}

function isValidResolveRequest(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (typeof value.dataset !== 'string' || !value.dataset) return false;
  const hasIndex = typeof value.indexName === 'string' && value.indexName.length > 0;
  const hasFields =
    Array.isArray(value.fields) && value.fields.length > 0 && isStringList(value.fields, 16);
  if (!hasIndex && !hasFields) return false;
  if (value.indexName !== undefined && !hasIndex) return false;
  if (value.fields !== undefined && !hasFields) return false;
  const keyOk =
    isKeyPart(value.key) ||
    (Array.isArray(value.key) &&
      value.key.length > 0 &&
      value.key.length <= 16 &&
      value.key.every(isKeyPart));
  if (!keyOk) return false;
  if (
    value.keyEncoding !== undefined &&
    (typeof value.keyEncoding !== 'string' || !keyEncodings.has(value.keyEncoding))
  )
    return false;
  if (
    value.limit !== undefined &&
    (typeof value.limit !== 'number' ||
      !Number.isInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > limits.maxResolveMatches)
  )
    return false;
  return true;
}

function isValidGraphRequest(
  value: unknown,
  action: 'neighbors' | 'paths',
): value is Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some((key) => !graphRequestFields[action].has(key)))
    return false;
  if (value.fsgxPolicy !== undefined && !isFsgxPolicy(value.fsgxPolicy)) return false;
  if (
    value.direction !== undefined &&
    (typeof value.direction !== 'string' || !graphDirections.has(value.direction))
  )
    return false;
  if (value.edgeIds !== undefined && !isGraphEdgeIds(value.edgeIds)) return false;
  if (!validGraphClocks(value)) return false;
  if (
    value.limit !== undefined &&
    (typeof value.limit !== 'number' ||
      !Number.isInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > limits.maxNeighbors)
  )
    return false;
  return true;
}

function isValidNeighborsRequest(value: unknown): value is Record<string, unknown> {
  return (
    isValidGraphRequest(value, 'neighbors') &&
    validEdgeTypeLimit(value, limits.maxNeighbors) &&
    isNodeRef(value.node) &&
    (value.cursor === undefined || value.cursor === null || typeof value.cursor === 'string')
  );
}

function isValidPathsRequest(value: unknown): value is Record<string, unknown> {
  if (!isValidGraphRequest(value, 'paths') || !isNodeRef(value.start)) return false;
  if (
    value.targetDataset !== undefined &&
    (typeof value.targetDataset !== 'string' || !value.targetDataset)
  )
    return false;
  if (value.target !== undefined && value.target !== null && !isNodeRef(value.target)) return false;
  if (
    isNodeRef(value.target) &&
    typeof value.targetDataset === 'string' &&
    value.target.dataset !== value.targetDataset
  )
    return false;
  if (
    value.maxHops !== undefined &&
    (typeof value.maxHops !== 'number' ||
      !Number.isInteger(value.maxHops) ||
      value.maxHops < 1 ||
      value.maxHops > limits.maxHops)
  )
    return false;
  if (
    value.minHops !== undefined &&
    (typeof value.minHops !== 'number' ||
      !Number.isInteger(value.minHops) ||
      value.minHops < 1 ||
      value.minHops > ((value.maxHops as number | undefined) ?? 2) ||
      (value.minHops > 1 && isNodeRef(value.target)))
  )
    return false;
  return true;
}

type MatchedRoute = {
  catalog: string;
  route:
    | 'capabilities'
    | 'search_v1'
    | 'search_v2'
    | 'suggest'
    | 'passages'
    | 'passages_section'
    | 'facets'
    | 'resolve'
    | 'graph_neighbors'
    | 'graph_paths'
    | GraphCapability;
};

function matchRoute(pathname: string): MatchedRoute | undefined {
  const match =
    /^\/([a-z0-9][a-z0-9-]{0,63})(?:\/(capabilities|search|suggest|passages\/search|passages\/section|facets|resolve|graph\/[a-z-]+(?:\/[a-z-]+)?))?$/.exec(
      pathname,
    );
  if (!match) return undefined;
  const catalog = match[1]!;
  const tail = match[2];
  if (!tail) return { catalog, route: 'search_v1' };
  if (tail === 'capabilities') return { catalog, route: 'capabilities' };
  if (tail === 'search') return { catalog, route: 'search_v2' };
  if (tail === 'suggest') return { catalog, route: 'suggest' };
  if (tail === 'passages/search') return { catalog, route: 'passages' };
  if (tail === 'passages/section') return { catalog, route: 'passages_section' };
  if (tail === 'facets') return { catalog, route: 'facets' };
  if (tail === 'resolve') return { catalog, route: 'resolve' };
  if (tail === 'graph/neighbors') return { catalog, route: 'graph_neighbors' };
  if (tail === 'graph/paths') return { catalog, route: 'graph_paths' };
  const analytics = graphAnalytics.find(({ path }) => tail === 'graph/' + path);
  if (analytics) return { catalog, route: analytics.capability };
  return undefined;
}

/** What each index was made from, so a reader of a later catalog release can tell whether it still holds. */
function tableBinding({ dataset, datasetId, versionId, key, live }: RowTable | ExactKeyTableMeta) {
  return { dataset, datasetId, versionId, key, live };
}

function titleMapping(table: RowTable) {
  const { title, text, identifiers, date, link, group_by, facets, metadataFields, recencyPolicy } =
    table;
  return {
    ...tableBinding(table),
    title,
    text,
    identifiers,
    date,
    link,
    group_by,
    facets,
    metadataFields,
    recencyPolicy,
  };
}

function indexedTables({ planes }: SearchGraphManifestV2) {
  return {
    search: (planes.search ?? []).map((table) => ({
      ...tableBinding(table),
      columns: [
        ...new Set([
          ...table.key,
          table.title,
          ...table.text,
          ...(table.identifiers ?? []),
          ...(table.date ? [table.date] : []),
          ...(table.link ? [table.link] : []),
          ...(table.group_by ? [table.group_by] : []),
          ...(table.facets ?? []),
          ...(table.metadataFields ?? []),
        ]),
      ],
    })),
    exactKeys: (planes.exactKeys ?? []).map(tableBinding),
    ...(planes.graph
      ? {
          graph: {
            nodeTables: planes.graph.nodeTables,
            edgeTypes: planes.graph.edgeTypes.map(({ id, link }) => ({ id, link })),
            linksLeftOut: planes.graph.linksLeftOut,
          },
        }
      : {}),
  };
}

const MEMBER_CATALOG_ALIAS_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const FORBIDDEN_MEMBER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function extractValidReleaseDigest(raw: unknown): string | undefined {
  return typeof raw === 'string' && sha256HexRe.test(raw) ? raw : undefined;
}

function extractValidMemberCatalogShas(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length === 0) return undefined;
  const out: Record<string, string> = Object.create(null);
  for (const key of keys) {
    if (FORBIDDEN_MEMBER_KEYS.has(key) || !MEMBER_CATALOG_ALIAS_RE.test(key)) return undefined;
    const val = raw[key];
    if (typeof val !== 'string' || !sha256HexRe.test(val)) return undefined;
    out[key] = val;
  }
  return out;
}

function sameStringRecord(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function resolveFailClosedPair<T>(
  topRaw: unknown,
  nestedRaw: unknown,
  parse: (value: unknown) => T | undefined,
  equals: (a: T, b: T) => boolean,
): T | undefined {
  const hasTop = topRaw !== undefined;
  const hasNested = nestedRaw !== undefined;
  if (!hasTop && !hasNested) return undefined;
  const topVal = hasTop ? parse(topRaw) : undefined;
  if (hasTop && topVal === undefined) return undefined;
  const nestedVal = hasNested ? parse(nestedRaw) : undefined;
  if (hasNested && nestedVal === undefined) return undefined;
  if (hasTop && hasNested && !equals(topVal!, nestedVal!)) return undefined;
  return hasTop ? topVal : nestedVal;
}

function mapPassageResolveError(err: unknown): PassageSectionError {
  if (err instanceof PassageSectionError) return err;
  const rec = isRecord(err) ? err : undefined;
  const status = typeof rec?.status === 'number' ? rec.status : undefined;
  const code = typeof rec?.code === 'string' ? rec.code : undefined;
  const problemKind = typeof rec?.problem === 'string' ? rec.problem : undefined;
  const message =
    err instanceof Error
      ? err.message
      : typeof rec?.message === 'string'
        ? rec.message
        : 'Exact-key lookup failed.';
  if (status === 403 || code === 'disclosure_refused' || code === 'enclave_private') {
    return new PassageSectionError(403, 'disclosure_refused', 'unsupported', message);
  }
  if (status === 404 || problemKind === 'missing') {
    return new PassageSectionError(404, 'search_not_indexed', 'missing', message);
  }
  if (status === 504 || problemKind === 'interrupted' || code === 'subrequest_budget') {
    return new PassageSectionError(504, 'search_interrupted', 'interrupted', message);
  }
  if (status === 400 || problemKind === 'question') {
    return new PassageSectionError(400, 'invalid_section_url', 'question', message);
  }
  return new PassageSectionError(503, 'search_unavailable', 'broken', message);
}

function canAdvertisePassageSection(
  manifest: SearchGraphManifestV2,
  engine: SearchGraphWorkerEngine,
): boolean {
  const raw = manifest.passages;
  if (!hasPassageSectionConfig(raw) || isNonPublicAudience(raw)) return false;
  if (!isRecord(raw)) return false;
  const block = isRecord(raw.section)
    ? raw.section
    : isRecord(raw.sections)
      ? raw.sections
      : raw;
  const docIdMap =
    (typeof block.docIdMapKey === 'string' && block.docIdMapKey.trim()) ||
    (typeof raw.docIdMapKey === 'string' && raw.docIdMapKey.trim());
  const exactDataset =
    (typeof block.exactKeysDataset === 'string' && block.exactKeysDataset.trim()) ||
    (typeof raw.exactKeysDataset === 'string' && raw.exactKeysDataset.trim());
  if (
    !docIdMap &&
    block.idFormat !== 'doc_id' &&
    typeof exactDataset === 'string' &&
    exactDataset.length > 0
  ) {
    return (
      Boolean(engine.resolve) &&
      (manifest.planes.exactKeys ?? []).some((table) => table.dataset === exactDataset)
    );
  }
  return true;
}

function capabilitiesPayload(
  manifest: AnyRowManifest,
  engine: SearchGraphWorkerEngine,
  withTables = false,
) {
  if (manifest.schema_version === 'ddk-row-search-v1') {
    return {
      schema_version: 'ddk-row-search-v1',
      catalog: manifest.catalog,
      capabilities: engine.search ? ['sparse'] : [],
      planes: {
        searchTables: manifest.tables.map((table) => table.dataset),
      },
    };
  }
  const searchTables = manifest.planes.search ?? [];
  const manifestIsPublic = !isManifestNonPublic(manifest);
  const hasTopLevelPassages =
    manifestIsPublic &&
    hasPassageConfig(manifest.passages) &&
    !isNonPublicAudience(manifest.passages);
  const hasTablePassages = (table: RowTable) =>
    manifestIsPublic && hasPassageConfig(table.passages) && !isNonPublicAudience(table.passages);
  const hasPassages = hasTopLevelPassages || searchTables.some(hasTablePassages);
  const hasVectorSpaces = searchTables.some((table) => Boolean(table.vectorSpace));
  const hasExplicitCaps = engine.capabilities !== undefined;
  const engineCaps = new Set<string>(engine.capabilities ?? []);
  const supported = new Set<string>();
  if ((engine.search || engine.searchV2) && searchTables.length > 0) {
    supported.add('sparse');
  }
  if (engine.searchV2 && searchTables.length > 0) {
    if (engineCaps.has('hybrid') && (hasVectorSpaces || hasPassages)) supported.add('hybrid');
    if (engineCaps.has('dates')) supported.add('dates');
    if (engineCaps.has('cursors')) supported.add('cursors');
  }
  const allowsPassages =
    Boolean(engine.searchPassages) &&
    hasPassages &&
    (!hasExplicitCaps || engineCaps.has('passages') || engineCaps.has('hybrid'));
  if (allowsPassages) supported.add('passages');
  if (engine.facets && searchTables.length > 0) supported.add('facets');
  if (engine.suggest && searchTables.length > 0) supported.add('suggest');
  if (engineCaps.has('regex') && engine.searchV2 && searchTables.length > 0) {
    supported.add('regex');
  }
  if (engine.resolve && (manifest.planes.exactKeys?.length ?? 0) > 0) {
    supported.add('exact_resolve');
  }
  if (engine.graphNeighbors && manifest.planes.graph) supported.add('graph_neighbors');
  if (engine.graphPaths && manifest.planes.graph) supported.add('graph_paths');

  for (const { method, capability } of graphAnalytics) {
    if (resolveGraphEngineMethod(engine, method) && manifest.planes.graph) {
      supported.add(capability);
    }
  }
  // Older packers describe the block graph but predate per-query capability names.
  const declared = [...manifest.capabilities];
  if (
    manifest.planes.graph?.blockShards?.format === 'graph_block_shards_v1' &&
    declared.includes('graph_paths') &&
    !graphAnalytics.some((t) => declared.includes(t.capability))
  ) {
    // Legacy block shards cannot read the extended edge slices required by this query.
    const extended = hasGraphExtMeta(manifest.planes.graph);
    for (const { capability } of graphAnalytics)
      if (
        capability !== 'graph_hodge_cut' &&
        capability !== 'graph_sheaf_audit' &&
        (!extended || capability !== 'graph_sparql')
      )
        declared.push(capability);
  }

  const manifestAllowsPassages =
    manifest.capabilities.includes('passages') || manifest.capabilities.includes('hybrid');
  const capabilities =
    hasExplicitCaps && engineCaps.size === 0
      ? []
      : declared.filter((cap) => {
          if (!supported.has(cap)) return false;
          // Engines may expose searchPassages under 'hybrid' without listing 'passages' separately.
          if (cap === 'passages') return allowsPassages;
          return hasExplicitCaps ? engineCaps.has(cap) : true;
        });
  if (
    !(hasExplicitCaps && engineCaps.size === 0) &&
    allowsPassages &&
    manifestAllowsPassages &&
    !capabilities.includes('passages')
  ) {
    capabilities.push('passages');
  }
  if (
    !(hasExplicitCaps && engineCaps.size === 0) &&
    manifestIsPublic &&
    searchTables.length > 0 &&
    engine.suggest &&
    (!hasExplicitCaps || engineCaps.has('suggest')) &&
    !capabilities.includes('suggest')
  ) {
    capabilities.push('suggest');
  }
  // graph_hodge_cut evaluates caller-supplied public edges with zero R2 graph reads,
  // so advertise it on public v2 graph manifests whenever the engine exposes graphHodgeCut.
  if (
    !(hasExplicitCaps && engineCaps.size === 0) &&
    manifestIsPublic &&
    manifest.planes.graph &&
    resolveGraphEngineMethod(engine, 'graphHodgeCut') &&
    (!hasExplicitCaps || engineCaps.has('graph_hodge_cut')) &&
    !capabilities.includes('graph_hodge_cut')
  ) {
    capabilities.push('graph_hodge_cut');
  }
  // graph_sheaf_audit likewise evaluates caller-supplied public Householder transports with zero R2 graph reads.
  if (
    !(hasExplicitCaps && engineCaps.size === 0) &&
    manifestIsPublic &&
    manifest.planes.graph &&
    resolveGraphEngineMethod(engine, 'graphSheafAudit') &&
    (!hasExplicitCaps || engineCaps.has('graph_sheaf_audit')) &&
    !capabilities.includes('graph_sheaf_audit')
  ) {
    capabilities.push('graph_sheaf_audit');
  }
  if (
    manifestIsPublic &&
    canAdvertisePassageSection(manifest, engine) &&
    !capabilities.includes('passages_section')
  ) {
    capabilities.push('passages_section');
  }

  const releaseDigest = resolveFailClosedPair(
    manifest.releaseDigest,
    manifest.planes.superIndex?.releaseDigest,
    extractValidReleaseDigest,
    (a, b) => a === b,
  );
  const memberCatalogShas = resolveFailClosedPair(
    manifest.memberCatalogShas,
    manifest.planes.superIndex?.memberCatalogShas,
    extractValidMemberCatalogShas,
    sameStringRecord,
  );
  const superIndexSummary =
    releaseDigest || memberCatalogShas
      ? {
          ...(releaseDigest ? { releaseDigest } : {}),
          ...(memberCatalogShas ? { memberCatalogShas } : {}),
        }
      : undefined;

  const vectorSpaces: Record<string, { vectorSpaceId: string; dim: number; metric: string }> = {};
  for (const table of searchTables) {
    if (table.vectorSpace) {
      vectorSpaces[table.dataset] = {
        vectorSpaceId: table.vectorSpace.vectorSpaceId,
        dim: table.vectorSpace.dim,
        metric: table.vectorSpace.metric,
      };
    }
  }
  const passageTables = searchTables.filter(hasTablePassages).map((table) => table.dataset);
  const graphEdgeTypes = (manifest.planes.graph?.edgeTypes ?? [])
    .map((edge) => edge.id)
    .filter((id): id is string => typeof id === 'string');
  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: manifest.catalog,
    ...(manifest.catalogSha256 ? { catalogSha256: manifest.catalogSha256 } : {}),
    ...(releaseDigest ? { releaseDigest } : {}),
    ...(memberCatalogShas ? { memberCatalogShas } : {}),
    capabilities,
    ...(Object.keys(vectorSpaces).length > 0 ? { vectorSpaces } : {}),
    planes: {
      searchTables: searchTables.map((table) => table.dataset),
      exactKeyTables: (manifest.planes.exactKeys ?? []).map((table) => table.dataset),
      graphEdgeTypes,
      ...(passageTables.length > 0 ? { passageTables } : {}),
      ...(superIndexSummary ? { superIndex: superIndexSummary } : {}),
    },
    ...(withTables ? { tables: indexedTables(manifest) } : {}),
  };
}

function problemFromError(error: unknown): RowProblemKind | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const kind = (error as { problem?: unknown }).problem;
  return kind === 'question' ||
    kind === 'missing' ||
    kind === 'unsupported' ||
    kind === 'broken' ||
    kind === 'interrupted'
    ? kind
    : undefined;
}

function isValidRouteBody(route: MatchedRoute['route'], parsedBody: unknown): boolean {
  const analytics = graphAnalytics.find(({ capability }) => capability === route);
  if (analytics) {
    if (!isRecord(parsedBody) || !validAnalytics(analytics, parsedBody)) return false;
    // Subgraph expansion runs in GraphQueryClient.analytics before calling the Worker.
    if (route === 'graph_hodge_cut' && parsedBody.mode === 'subgraph') return false;
  }
  if (route === 'search_v1' && !questionOf(parsedBody)) return false;
  if (route === 'search_v2' && !isValidSearchV2Request(parsedBody)) return false;
  if (route === 'suggest' && !isValidSuggestBody(parsedBody, { allowCatalogScope: false })) {
    return false;
  }
  if (route === 'passages' && !isValidPassagesRequest(parsedBody)) return false;
  if (route === 'facets' && !isValidFacetsRequest(parsedBody)) return false;
  if (route === 'resolve' && !isValidResolveRequest(parsedBody)) return false;
  if (route === 'graph_neighbors' && !isValidNeighborsRequest(parsedBody)) return false;
  if (route === 'graph_paths' && !isValidPathsRequest(parsedBody)) return false;
  return true;
}

const SUGGEST_GET_PARAMS = new Set([
  'q',
  'limit',
  'dataset',
  'collections',
  'audienceScope',
  'audience_scope',
]);

function parseSuggestQueryParams(url: URL): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const key of url.searchParams.keys()) {
    if (!SUGGEST_GET_PARAMS.has(key)) return undefined;
    if (url.searchParams.getAll(key).length > 1) return undefined;
  }
  const q = url.searchParams.get('q');
  if (q === null) return undefined;
  out.q = q;
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) return undefined;
    out.limit = Number(rawLimit);
  }
  const dataset = url.searchParams.get('dataset');
  if (dataset !== null) out.dataset = dataset;
  const collections = url.searchParams.get('collections');
  if (collections !== null) {
    out.collections =
      collections === 'all'
        ? 'all'
        : collections
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
  }
  const audienceScope = url.searchParams.get('audienceScope');
  if (audienceScope !== null) out.audienceScope = audienceScope;
  const audience_scope = url.searchParams.get('audience_scope');
  if (audience_scope !== null) out.audience_scope = audience_scope;
  return out;
}

function capCompactGraphResponse(result: unknown): { ok: true; value: unknown } | { ok: false } {
  const enc = new TextEncoder();
  const byteLen = (val: unknown) => enc.encode(JSON.stringify(val)).byteLength;
  if (byteLen(result) <= COMPACT_GRAPH_RESPONSE_BYTES) return { ok: true, value: result };
  if (!isRecord(result)) return { ok: false };
  const copy: Record<string, unknown> = { ...result };
  for (let i = 0; i < 64; i += 1) {
    let changed = false;
    if (typeof copy.rendered === 'string' && copy.rendered.length > 0) {
      copy.rendered = copy.rendered.slice(0, Math.floor(copy.rendered.length / 2));
      changed = true;
    } else if (Array.isArray(copy.items) && copy.items.length > 0) {
      copy.items = copy.items.slice(0, Math.floor(copy.items.length / 2));
      changed = true;
    } else if (copy.summary !== undefined) {
      delete copy.summary;
      changed = true;
    }
    if (!changed) break;
    copy.truncated = true;
    copy.truncated_reason = 'response_budget';
    if (byteLen(copy) <= COMPACT_GRAPH_RESPONSE_BYTES) return { ok: true, value: copy };
  }
  return byteLen(copy) <= COMPACT_GRAPH_RESPONSE_BYTES ? { ok: true, value: copy } : { ok: false };
}

function isValidCachedQueryProps(props: unknown, env: Env): props is CachedQueryProps {
  if (!isRecord(props)) return false;
  if (typeof props.catalogName !== 'string' || !catalogNameRe.test(props.catalogName)) return false;
  if (typeof props.releasePin !== 'string' || !sha256HexRe.test(props.releasePin)) return false;
  if (typeof props.route !== 'string' || !CACHEABLE_ROUTES.has(props.route)) return false;
  if (!isRecord(props.body)) return false;
  if (props.body.queryVector !== undefined || props.body.cursor !== undefined) return false;
  if (
    props.shaPin !== undefined &&
    (typeof props.shaPin !== 'string' || !sha256HexRe.test(props.shaPin))
  ) {
    return false;
  }
  if (typeof props.rerankEnabled !== 'boolean') return false;
  if (props.rerankEnabled !== (env.ENABLE_AI_RERANK === 'true')) return false;
  if (props.rerankEnabled) {
    if (props.rerankModel !== effectiveAiRerankModel(env)) return false;
  } else if (props.rerankModel !== undefined) {
    return false;
  }
  const envTitlesShards = env.TITLES_SHARD_ENABLED === 'true';
  if (props.titlesShardsEnabled !== undefined && typeof props.titlesShardsEnabled !== 'boolean') {
    return false;
  }
  if ((props.titlesShardsEnabled ?? false) !== envTitlesShards) return false;
  return true;
}

function handleWorkerError(
  error: unknown,
  meta?: {
    route: string;
    catalog: string;
    cacheStatus: TelemetryCacheStatus;
    subrequests: number;
    durationMs: number;
    observe?: RouteTelemetryState;
  },
): Response {
  if (
    error &&
    typeof error === 'object' &&
    (error as { status?: unknown }).status === 403 &&
    ((error as { code?: unknown }).code === 'disclosure_refused' ||
      (error as { code?: unknown }).code === 'enclave_private')
  ) {
    if (meta?.observe) meta.observe.errorCode = 'disclosure_refused';
    return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
  }
  const safeReadProp = (obj: unknown, key: string): unknown => {
    if (!obj || typeof obj !== 'object') return undefined;
    try {
      return (obj as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };
  const safeText = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) {
      const rawName = safeReadProp(value, 'name');
      const rawMsg = safeReadProp(value, 'message');
      const name = typeof rawName === 'string' && rawName ? rawName : 'Error';
      const msg = typeof rawMsg === 'string' ? rawMsg : '';
      return msg ? `${name}: ${msg}` : name;
    }
    if (value && typeof value === 'object') {
      const objMsg = safeReadProp(value, 'message');
      if (typeof objMsg === 'string' && objMsg.trim() !== '') {
        const objName = safeReadProp(value, 'name');
        return typeof objName === 'string' && objName.trim() !== ''
          ? `${objName.trim()}: ${objMsg}`
          : objMsg;
      }
    }
    try {
      return String(value);
    } catch {
      return '[unprintable]';
    }
  };
  const safeIsWasmError = (value: unknown): boolean => {
    try {
      return isWasmError(value);
    } catch {
      return false;
    }
  };
  const cause = safeReadProp(error, 'cause');
  const rawWireCode = safeReadProp(error, 'code');
  const wireCode =
    typeof rawWireCode === 'string' && rawWireCode.trim() !== '' ? rawWireCode.trim() : undefined;
  const formatDiagnosticMessage = (err: unknown): string => {
    const rawMsg = err instanceof Error ? safeReadProp(err, 'message') : undefined;
    const base = typeof rawMsg === 'string' ? rawMsg : safeText(err);
    const parts = [base];
    if (wireCode) parts.push(`code=${wireCode}`);
    if (cause !== undefined) {
      const causeText = safeText(cause);
      if (causeText && causeText !== base && causeText !== safeText(err)) {
        parts.push(`cause=${causeText}`);
      }
    }
    return parts.join(' | ');
  };
  const mapped = problemFromError(error);
  if (mapped) {
    const status = problemStatus[mapped];
    const wasmError = safeIsWasmError(error) || safeIsWasmError(cause);
    if (meta?.observe) {
      meta.observe.errorCode = mapped;
      meta.observe.wasmError = wasmError;
    }
    if (status >= 500 || wasmError) {
      if (meta?.observe) meta.observe.errorLogged = true;
      emitStructuredError({
        event: 'row_search.error',
        worker: 'ddk-row-search',
        route: meta?.route ?? 'unknown',
        catalog: meta?.catalog ?? 'unknown',
        status,
        errorCode: wasmError ? 'wasm_trap' : mapped,
        cacheStatus: meta?.cacheStatus ?? 'none',
        subrequests: meta?.subrequests ?? 0,
        durationMs: meta?.durationMs ?? 0,
        wasmError,
        message: formatDiagnosticMessage(error),
      });
    }
    return problem(mapped);
  }
  if (isSubrequestBudgetError(error)) {
    if (meta?.observe) {
      meta.observe.errorCode = 'subrequest_budget';
      meta.observe.errorLogged = true;
    }
    emitStructuredError({
      event: 'row_search.error',
      worker: 'ddk-row-search',
      route: meta?.route ?? 'unknown',
      catalog: meta?.catalog ?? 'unknown',
      status: 504,
      errorCode: 'subrequest_budget',
      cacheStatus: meta?.cacheStatus ?? 'none',
      subrequests: meta?.subrequests ?? 0,
      durationMs: meta?.durationMs ?? 0,
      message: formatDiagnosticMessage(error),
    });
    return problem('interrupted', 504);
  }
  const wasmError = safeIsWasmError(error) || safeIsWasmError(cause);
  const errorCode = wasmError ? 'wasm_trap' : 'worker_error';
  if (meta?.observe) {
    meta.observe.errorCode = errorCode;
    meta.observe.wasmError = wasmError;
    meta.observe.errorLogged = true;
  }
  emitStructuredError({
    event: 'row_search.error',
    worker: 'ddk-row-search',
    route: meta?.route ?? 'unknown',
    catalog: meta?.catalog ?? 'unknown',
    status: 503,
    errorCode,
    cacheStatus: meta?.cacheStatus ?? 'none',
    subrequests: meta?.subrequests ?? 0,
    durationMs: meta?.durationMs ?? 0,
    wasmError,
    message: formatDiagnosticMessage(error),
  });
  return problem('broken', 503);
}

/** Creates the gateway `fetch`, `CachedR2Meta`, and `CachedQuery` handlers sharing one engine pool. */
export function searchGraphEntrypoints(
  input: Engine | SearchGraphWorkerEngine,
  workerOptions: SearchGraphWorkerOptions = {},
) {
  const baseEngine = normalizeEngine(input);
  type EngineEntry = { engine: SearchGraphWorkerEngine; active: number; retired: boolean };
  const shared = { engine: baseEngine, active: 0, retired: false };
  const configuredEngines = new Map<string, EngineEntry>();
  type CachedManifest = {
    manifest: AnyRowManifest;
    read: number;
    gate?: RefreshGate;
    nextPin: number;
  };
  const manifests = new WeakMap<Bucket, Map<string, CachedManifest>>();
  const isolateRangeLru = createIsolateRangeLru();

  function closeIfIdle(entry: EngineEntry) {
    if (!entry.retired || entry.active) return;
    try {
      entry.engine.dispose?.();
    } catch {
      // Best effort after the last borrower returns.
    }
  }

  function engineForRegistry(config: {
    catalogRegistry?: Record<string, CatalogRegistryEntry>;
    catalogRootPrefix?: string;
    cacheKey: string;
  }): EngineEntry {
    if (
      !workerOptions.createEngineForEnv ||
      (config.catalogRegistry === undefined && config.catalogRootPrefix === undefined)
    ) {
      return shared;
    }
    const cached = configuredEngines.get(config.cacheKey);
    if (cached) {
      configuredEngines.delete(config.cacheKey);
      configuredEngines.set(config.cacheKey, cached);
      return cached;
    }
    const created = normalizeEngine(
      workerOptions.createEngineForEnv({
        ...(config.catalogRegistry !== undefined
          ? { catalogRegistry: config.catalogRegistry }
          : {}),
        ...(config.catalogRootPrefix !== undefined
          ? { catalogRootPrefix: config.catalogRootPrefix }
          : {}),
      }),
    );
    if (configuredEngines.size >= maxConfiguredEngines) {
      const oldest = configuredEngines.keys().next().value;
      if (oldest !== undefined) {
        const evicted = configuredEngines.get(oldest);
        configuredEngines.delete(oldest);
        if (evicted) {
          evicted.retired = true;
          closeIfIdle(evicted);
        }
      }
    }
    const entry = { engine: created, active: 0, retired: false };
    configuredEngines.set(config.cacheKey, entry);
    return entry;
  }

  async function manifestOf(
    bucket: Bucket,
    name: string,
    ttlMs: number,
    context: unknown,
    shaPin?: string,
  ): Promise<AnyRowManifest | undefined> {
    let known = manifests.get(bucket);
    if (!known) {
      known = new Map();
      manifests.set(bucket, known);
    }
    const cache = known;
    const kept = cache.get(name);
    let lease: RefreshGate | undefined;
    const now = Date.now();
    const age = kept ? now - kept.read : -1;
    if (kept && ttlMs && age >= 0 && age < maxStaleMs) {
      const mismatch =
        shaPin &&
        (kept.manifest.schema_version !== 'ddk-search-graph-v2' ||
          kept.manifest.catalogSha256 !== shaPin);
      const cached = kept.manifest;
      if (!mismatch && age < ttlMs) return cached;
      if (mismatch && now < kept.nextPin) return cached;
      const gate = RefreshGate.claim(now, kept.gate);
      if (!gate) return cached;
      kept.gate = lease = gate;
      if (mismatch) kept.nextPin = now + 5000;
      if (
        !mismatch &&
        context &&
        typeof context === 'object' &&
        'waitUntil' in context &&
        typeof context.waitUntil === 'function'
      ) {
        context.waitUntil(reload().catch(() => gate.failed(Date.now())));
        return cached;
      }
    }
    try {
      return await reload();
    } catch (error) {
      lease?.failed(Date.now());
      throw error;
    }

    async function reload() {
      const stored = await bucket.get(`${name}/current.json`);
      if (!stored) {
        if (cache.get(name) === kept && (!lease || lease === kept?.gate)) cache.delete(name);
        return undefined;
      }
      const raw: unknown = await stored.json();
      // The title packer publishes its own manifest with paths relative to this bucket folder.
      let manifest = raw as AnyRowManifest;
      if (
        name === 'all-titles' &&
        isRecord(raw) &&
        raw.schemaVersion === 'fs-all-titles-superindex-v1'
      ) {
        if (
          raw.audienceScope !== 'public' ||
          !isRecord(raw.planes) ||
          !isRecord(raw.planes.superIndex) ||
          raw.planes.superIndex.audienceScope !== 'public'
        )
          throw new Error('Expected a public title index.');
        const digest = resolveFailClosedPair(
          raw.releaseDigest,
          raw.planes.superIndex.releaseDigest,
          extractValidReleaseDigest,
          (a, b) => a === b,
        );
        if (raw.releaseDigest !== undefined && digest === undefined)
          throw new Error('Invalid title release digest.');
        if (
          raw.releaseDigest !== undefined &&
          raw.planes.superIndex.releaseDigest !== undefined &&
          digest === undefined
        )
          throw new Error('Conflicting title release digest.');
        const memberCatalogShas = resolveFailClosedPair(
          raw.memberCatalogShas,
          raw.planes.superIndex.memberCatalogShas,
          extractValidMemberCatalogShas,
          sameStringRecord,
        );
        const prefix = digest ? name + '/' + digest : name;
        manifest = {
          ...raw,
          schema_version: 'ddk-search-graph-v2',
          catalog: name,
          ...(memberCatalogShas ? { memberCatalogShas } : {}),
          capabilities: ['hybrid'],
          planes: {
            ...raw.planes,
            superIndex: {
              ...raw.planes.superIndex,
              prefix,
              ...(digest ? { releaseDigest: digest } : {}),
              ...(memberCatalogShas ? { memberCatalogShas } : {}),
            },
          },
        };
      }
      if (
        manifest.schema_version !== 'ddk-row-search-v1' &&
        manifest.schema_version !== 'ddk-search-graph-v2'
      )
        throw new Error('Unknown index version.');
      // A late refresh must not roll back a newer validated pointer.
      if (cache.get(name) === kept && (!lease || lease === kept?.gate)) {
        cache.delete(name);
        if (cache.size >= maxCachedCatalogs) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(name, {
          manifest,
          read: Date.now(),
          nextPin: kept?.nextPin ?? 0,
        });
      }
      return manifest;
    }
  }

  async function candidates(
    activeEngine: SearchGraphWorkerEngine,
    bucket: Bucket,
    folder: string,
    query: string,
    context: unknown,
  ) {
    if (!activeEngine.search) throw { problem: 'unsupported' satisfies RowProblemKind };
    const texts = await activeEngine.search(
      bucket,
      folder,
      lookup(query),
      limits.candidates,
      context,
    );
    /* A row whose text did not arrive can't be judged, and leaving it out would hide a match. */
    if (!texts.every((text) => typeof text === 'string'))
      throw new Error('A row arrived without its text.');
    return texts;
  }

  async function runSparse(
    activeEngine: SearchGraphWorkerEngine,
    bucket: Bucket,
    catalogName: string,
    manifest: AnyRowManifest,
    question: RowQuestion,
    executionCtx: unknown,
  ) {
    const tables = searchTablesOf(manifest).filter(
      (table) => !question.dataset || table.dataset === question.dataset,
    );
    if (!tables.length) return undefined;
    const found = await Promise.all(
      tables.map(async (table) => ({
        table,
        texts: await candidates(
          activeEngine,
          bucket,
          `${catalogName}/${table.index}`,
          question.query,
          executionCtx,
        ),
      })),
    );
    return pick(manifest.catalog, question, found);
  }

  async function executeQueryRoute(params: {
    route: Exclude<MatchedRoute['route'], 'capabilities'>;
    name: string;
    parsedBody: Record<string, unknown>;
    engine: SearchGraphWorkerEngine;
    bucket: Bucket;
    manifest: AnyRowManifest;
    workerCtx: SearchGraphWorkerContext;
    executionCtx: unknown;
    subrequestBudget: SubrequestBudget;
    budget: RequestBudget;
    allowCache: boolean;
    observe?: RouteTelemetryState;
    shaPin?: string;
  }): Promise<Response> {
    const {
      route,
      name,
      parsedBody,
      engine,
      bucket,
      manifest,
      workerCtx,
      executionCtx,
      subrequestBudget,
      budget,
      allowCache,
      observe,
      shaPin,
    } = params;
    const analytics = graphAnalytics.find(({ capability }) => capability === route);
    const visGuards = visibilityGuardMapOf(manifest);
    const visGuarded = isRequestVisibilityGuarded(visGuards, route, parsedBody);
    const replyWithVisibility = (
      rawResult: unknown,
      requestBody: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ): Response => {
      const checked = filterVisibilityRankResult(rawResult, route, visGuards, visGuarded);
      if (checked.refused) {
        if (observe) observe.errorCode = 'disclosure_refused';
        return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      const finalValue =
        route === 'search_v2' ? sanitizeSearchAnswerCards(checked.value) : checked.value;
      return sayWithinBudget(
        finalValue,
        route,
        requestBody,
        subrequestBudget,
        budget.used,
        allowCache,
        observe,
        extraHeaders,
      );
    };

    async function maybeAccelerate(
      requestBody: Record<string, unknown>,
    ): Promise<{ response?: Response; fallbackHeaders?: Record<string, string> }> {
      const accel = await tryVpackContainerAcceleration({
        env: workerCtx.env,
        route,
        catalogName: name,
        manifest,
        body: requestBody,
        shaPin,
      });
      if (accel.kind === 'disclosure_refused') {
        if (observe) observe.errorCode = 'disclosure_refused';
        return { response: say({ problem: 'unsupported', code: 'disclosure_refused' }, 403) };
      }
      if (accel.kind === 'hit') {
        return {
          response: replyWithVisibility(accel.data, requestBody, {
            'x-row-search-accelerator': 'vpack-container',
          }),
        };
      }
      if (accel.kind === 'fallback') {
        emitAcceleratorFallback({
          route,
          catalog: name,
          reason: accel.reason,
          status: accel.status,
          durationMs: accel.durationMs,
          message: accel.message,
        });
        return {
          fallbackHeaders: {
            'x-row-search-accelerator': 'r2-fallback',
            'x-row-search-accelerator-fallback': accel.reason,
          },
        };
      }
      return {};
    }

    if (route === 'search_v1') {
      const question = questionOf(parsedBody)!;
      if (!engine.search) return problem('unsupported', 501);
      const answer = await runSparse(engine, bucket, name, manifest, question, executionCtx);
      return answer ? replyWithVisibility(answer, parsedBody) : problem('missing', 404);
    }

    if (route === 'search_v2') {
      if (
        manifest.schema_version === 'ddk-search-graph-v2' &&
        isNonPublicAudience(manifest.passages)
      ) {
        return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      const searchV2Body = withInjectedVisibilityFilter(
        { ...parsedBody, matching: parsedBody.matching ?? 'all' },
        visGuarded,
      );
      const page = typeof searchV2Body.page === 'number' ? searchV2Body.page : 1;
      const limit = typeof searchV2Body.limit === 'number' ? searchV2Body.limit : 20;
      const offset = (page - 1) * limit;
      const requestedTopK = offset + limit + 1;
      const hasRawFilters =
        isRecord(parsedBody.filters) && Object.keys(parsedBody.filters).length > 0;
      const isUnfilteredInterpretedHybrid =
        name === 'all-titles' &&
        (searchV2Body.mode === 'hybrid' || searchV2Body.queryVector !== undefined) &&
        parsedBody.dataset === undefined &&
        !hasRawFilters &&
        parsedBody.dateRange == null &&
        parsedBody.cursor == null &&
        parsedBody.regex === undefined &&
        (parsedBody.searchMode === undefined || parsedBody.searchMode === 'interpreted');
      const useTitlesShards =
        isUnfilteredInterpretedHybrid &&
        requestedTopK <= MAX_TITLES_COORD_TOP_K &&
        workerCtx.env.TITLES_SHARD_ENABLED === 'true' &&
        (Boolean(workerOptions.titlesCoordinator) || Boolean(workerOptions.hydrateTitleHits));
      if (useTitlesShards) {
        const coordinator = workerOptions.titlesCoordinator ?? runTitlesCoordinatorSearch;
        const queryText = String(searchV2Body.query ?? '');
        const coordDeps = buildTitlesCoordinatorDeps(workerCtx.env, queryText);
        const coordResult = await coordinator({
          query: queryText,
          queryVector: Array.isArray(searchV2Body.queryVector)
            ? (searchV2Body.queryVector as number[])
            : undefined,
          topK: requestedTopK,
          releaseDigest:
            manifest.schema_version === 'ddk-search-graph-v2' &&
            typeof manifest.releaseDigest === 'string'
              ? manifest.releaseDigest
              : undefined,
          env: workerCtx.env as TitlesShardEnvMap,
          deps: coordDeps,
        });
        if (coordResult.kind === 'error') {
          if (observe) observe.errorCode = coordResult.code;
          return say(
            { problem: coordResult.status === 400 ? 'question' : 'broken', code: coordResult.code },
            coordResult.status,
          );
        }
        if (coordResult.kind === 'exact_short_circuit') {
          return replyWithVisibility(
            {
              schema_version: 'ddk-search-graph-v2',
              catalog: manifest.catalog,
              tables: [],
              rows: [coordResult.exact],
              more: false,
              unread: false,
              degraded: false,
              shortCircuited: true,
              wave0: coordResult.wave0,
            },
            parsedBody,
            { 'x-row-search-accelerator': 'titles-shards' },
          );
        }
        if (!coordResult.allShardsFailed && !coordResult.denseUnavailable) {
          const pageDocs = coordResult.hits.slice(offset, offset + limit);
          let hydratedRows: Record<string, unknown>[] | null = null;
          if (workerOptions.hydrateTitleHits) {
            const out = await workerOptions.hydrateTitleHits(pageDocs, workerCtx);
            if (out.every(isHydratedTitleCard)) hydratedRows = [...out];
          } else if (pageDocs.length === 0) {
            hydratedRows = [];
          } else {
            const embedded: unknown[] = pageDocs.map((doc) => doc.payload);
            if (embedded.every(isHydratedTitleCard)) hydratedRows = embedded;
          }
          // Never emit unhydrated empty-title skeleton rows that RowSearch.disclosedTitle drops.
          if (hydratedRows !== null) {
            return replyWithVisibility(
              {
                schema_version: 'ddk-search-graph-v2',
                catalog: manifest.catalog,
                tables: [],
                rows: hydratedRows,
                more: coordResult.hits.length > offset + limit,
                unread: false,
                degraded: coordResult.degraded,
                shardsContacted: coordResult.shardsContacted,
                shardsSucceeded: coordResult.shardsSucceeded,
                degradedShards: coordResult.degradedShards,
                vectorSource: coordResult.vectorSource,
                wave0: coordResult.wave0,
                ...(coordResult.deltaRing ? { deltaRing: coordResult.deltaRing } : {}),
              },
              parsedBody,
              { 'x-row-search-accelerator': 'titles-shards' },
            );
          }
        }
      }
      const accel = await maybeAccelerate(searchV2Body);
      if (accel.response) return accel.response;
      if (manifest.schema_version === 'ddk-search-graph-v2' && engine.searchV2) {
        let usedEngineDenseShards = false;
        let searchCtx = workerCtx;
        if (
          name === 'all-titles' &&
          workerCtx.env.TITLES_SHARD_ENABLED === 'true' &&
          Boolean(workerCtx.env.TITLES_SHARD_0)
        ) {
          const kvDeps = buildTitlesCoordinatorDeps(
            workerCtx.env,
            String(searchV2Body.query ?? ''),
          );
          const baseScorer = createTitlesDenseShardScorer(workerCtx.env as TitlesShardEnvMap, {
            ...(kvDeps.loadRevocationState
              ? { loadRevocationState: kvDeps.loadRevocationState }
              : {}),
            ...(kvDeps.loadHotTip ? { loadHotTip: kvDeps.loadHotTip } : {}),
          });
          if (baseScorer) {
            searchCtx = {
              ...workerCtx,
              denseShardScorer: async (input) => {
                const res = await baseScorer(input);
                if (!res.allShardsFailed && !res.denseUnavailable) usedEngineDenseShards = true;
                return res;
              },
            };
          }
        }
        const v2Result = await engine.searchV2(bucket, manifest, searchV2Body, searchCtx);
        if (isNonPublicAudience(v2Result, MANIFEST_AUDIENCE_MAX_DEPTH)) {
          if (observe) observe.errorCode = 'disclosure_refused';
          return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
        }
        const extraHeaders = usedEngineDenseShards
          ? { ...(accel.fallbackHeaders ?? {}), 'x-row-search-accelerator': 'titles-shards' }
          : accel.fallbackHeaders;
        return replyWithVisibility(v2Result, parsedBody, extraHeaders);
      }
      const sparseOnly =
        (parsedBody.mode === undefined || parsedBody.mode === 'sparse') &&
        parsedBody.searchMode !== 'identifier' &&
        parsedBody.searchMode !== 'regex' &&
        parsedBody.regex === undefined &&
        (parsedBody.typoMode === undefined || parsedBody.typoMode === 'off') &&
        (parsedBody.filters === undefined ||
          Object.keys(parsedBody.filters as object).length === 0) &&
        (parsedBody.dateRange === undefined || parsedBody.dateRange === null) &&
        (parsedBody.cursor === undefined || parsedBody.cursor === null) &&
        (parsedBody.search_fields === undefined || parsedBody.search_fields === null) &&
        parsedBody.queryVector === undefined &&
        parsedBody.queryVectorSpace === undefined &&
        parsedBody.collapseGroups === undefined &&
        parsedBody.groupCollapseStage === undefined &&
        parsedBody.useSuperIndex === undefined;
      if (!sparseOnly || !engine.search) return problem('unsupported', 501);
      const question = questionOf({
        query: parsedBody.query,
        matching: parsedBody.matching,
        dataset: parsedBody.dataset,
        limit: parsedBody.limit,
        page: parsedBody.page,
      })!;
      const answer = await runSparse(engine, bucket, name, manifest, question, executionCtx);
      if (!answer) return problem('missing', 404);
      return replyWithVisibility(
        {
          schema_version: 'ddk-search-graph-v2',
          ...answer,
          nextCursor: null,
          degraded: false,
        },
        parsedBody,
        accel.fallbackHeaders,
      );
    }

    if (route === 'suggest') {
      if (!engine.suggest) return problem('unsupported', 501);
      const suggestResult = await engine.suggest(bucket, manifest, parsedBody, workerCtx);
      if (isNonPublicAudience(suggestResult, MANIFEST_AUDIENCE_MAX_DEPTH)) {
        if (observe) observe.errorCode = 'disclosure_refused';
        return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      return replyWithVisibility(suggestResult, parsedBody);
    }

    if (route === 'passages') {
      if (
        manifest.schema_version === 'ddk-search-graph-v2' &&
        isNonPublicAudience(manifest.passages)
      ) {
        return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      if (!engine.searchPassages) return problem('unsupported', 501);
      const passagesBody = withInjectedVisibilityFilter(parsedBody, visGuarded);
      return replyWithVisibility(
        await engine.searchPassages(bucket, manifest, passagesBody, workerCtx),
        parsedBody,
      );
    }

    if (route === 'facets') {
      if (!engine.facets) return problem('unsupported', 501);
      const exists = searchTablesOf(manifest).some((table) => table.dataset === parsedBody.dataset);
      if (!exists) return problem('missing', 404);
      const facetsBody = withInjectedVisibilityFilter(parsedBody, visGuarded);
      return replyWithVisibility(
        await engine.facets(bucket, manifest, facetsBody, workerCtx),
        parsedBody,
      );
    }

    if (route === 'resolve') {
      if (!engine.resolve) return problem('unsupported', 501);
      if (manifest.schema_version !== 'ddk-search-graph-v2') return problem('missing', 404);
      const exists = (manifest.planes.exactKeys ?? []).some(
        (table) => table.dataset === parsedBody.dataset,
      );
      if (!exists) return problem('missing', 404);
      return replyWithVisibility(
        await engine.resolve(bucket, manifest, parsedBody, workerCtx),
        parsedBody,
      );
    }

    if (analytics) {
      const query = resolveGraphEngineMethod<
        SearchGraphWorkerEngine,
        SearchGraphWorkerEngine['graphPaths']
      >(engine, analytics.method);
      if (
        !query ||
        manifest.schema_version !== 'ddk-search-graph-v2' ||
        !capabilitiesPayload(manifest, engine, false).capabilities.includes(analytics.capability)
      )
        return problem('unsupported', 501);
      const body = analyticsBody(analytics, parsedBody)!;
      if (route === 'graph_sparql' && !body.fsgxPolicy && hasGraphExtMeta(manifest.planes.graph!))
        body.fsgxPolicy = defaultGraphPolicy;
      const result = await query.call(engine, bucket, manifest, body, workerCtx);
      if (isNonPublicAudience(result))
        return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      if (route === 'graph_audit' || route === 'graph_witness_pack') {
        // Filter withheld items BEFORE measuring the 64 KiB cap so valid public items are preserved.
        const checked = filterVisibilityRankResult(result, route, visGuards, visGuarded);
        if (checked.refused) {
          if (observe) observe.errorCode = 'disclosure_refused';
          return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
        }
        const capped = capCompactGraphResponse(checked.value);
        if (!capped.ok) return problem('broken', 503);
        return sayWithinBudget(
          capped.value,
          route,
          body,
          subrequestBudget,
          budget.used,
          allowCache,
          observe,
        );
      }
      return replyWithVisibility(result, body);
    }

    if (route === 'graph_neighbors' || route === 'graph_paths') {
      const body = withGraphClockDefaults(parsedBody);
      const query = route === 'graph_neighbors' ? engine.graphNeighbors : engine.graphPaths;
      if (!query) return problem('unsupported', 501);
      if (manifest.schema_version !== 'ddk-search-graph-v2' || !manifest.planes.graph) {
        return problem('missing', 404);
      }
      // Only the worker sees the pinned manifest when a site registers just a URL.
      if (body.fsgxPolicy === undefined && hasGraphExtMeta(manifest.planes.graph)) {
        body.fsgxPolicy = defaultGraphPolicy;
      }
      const result = await query.call(engine, bucket, manifest, body, workerCtx);
      return replyWithVisibility(result, body);
    }

    return problem('missing', 404);
  }

  const cachedR2MetaFetch = createCachedR2MetaHandler();

  const cachedQueryFetch = withRequestBudget(async (request, env, context, budget) => {
    const startMs = performance.now();
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return problem('question', 400);
    }
    if (
      (typeof env.AUDIENCE_SCOPE === 'string' &&
        env.AUDIENCE_SCOPE.trim() !== '' &&
        env.AUDIENCE_SCOPE.trim() !== 'public') ||
      isNonPublicRequestScope(request, url)
    ) {
      return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
    }
    if (request.method !== 'GET') return problem('question', 405);
    if (url.search !== '') return problem('question', 400);
    const match = QUERY_CACHE_PATH_RE.exec(url.pathname);
    if (!match) return problem('question', 400);
    const props =
      context && typeof context === 'object'
        ? (context as SearchGraphExecutionContext).props
        : undefined;
    if (!isValidCachedQueryProps(props, env)) return problem('question', 400);
    if (isNonPublicAudience(props.body) || hasRefusedVisibilityRankFilter(props.body)) {
      return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
    }
    const observe: RouteTelemetryState = {
      degraded: false,
      zeroHits: false,
      subrequests: 0,
      errorLogged: false,
      wasmError: false,
    };
    let preResolvedRegistry: ReturnType<typeof resolveCatalogRegistryConfig>;
    try {
      preResolvedRegistry = resolveCatalogRegistryConfig(env);
      if (isCatalogEntryNonPublic(preResolvedRegistry.catalogRegistry, props.catalogName)) {
        observe.errorCode = 'disclosure_refused';
        return withObsHeaders(
          say({ problem: 'unsupported', code: 'disclosure_refused' }, 403),
          observe,
          budget.used,
        );
      }
    } catch (error) {
      const wasmError = isWasmError(error);
      observe.errorCode = wasmError ? 'wasm_trap' : 'invalid_registry_config';
      observe.wasmError = wasmError;
      observe.errorLogged = true;
      emitStructuredError({
        event: 'row_search.error',
        worker: 'ddk-row-search',
        route: props.route,
        catalog: props.catalogName,
        status: 503,
        errorCode: observe.errorCode,
        cacheStatus: 'bypass',
        subrequests: budget.used,
        durationMs: performance.now() - startMs,
        wasmError,
        message: error instanceof Error ? error.message : String(error),
      });
      return withObsHeaders(problem('broken', 503), observe, budget.used);
    }
    if (!isValidRouteBody(props.route, props.body)) return problem('question', 400);
    let expectedDigest: string;
    try {
      expectedDigest = await queryCacheDigest(
        props.catalogName,
        props.releasePin,
        props.route,
        props.body,
        props.rerankEnabled,
        props.rerankModel,
        props.titlesShardsEnabled ?? false,
      );
    } catch {
      return problem('question', 400);
    }
    if (expectedDigest !== match[1]) return problem('question', 400);

    let borrowed: EngineEntry | undefined;
    try {
      const shardBindings = parseShardBindings(env);
      const bucket = getStableCountedBucket(env.ROW_SEARCH_BUCKET);
      const workerEnv: Env = {
        ...env,
        ROW_SEARCH_BUCKET: bucket,
        ...(shardBindings ? { SHARD_BINDINGS: shardBindings } : {}),
      };
      borrowed = engineForRegistry(preResolvedRegistry);
      borrowed.active++;
      const { engine } = borrowed;
      const subrequestBudget = resolveSubrequestBudgets(workerEnv);
      const ttlMs = manifestTtlMs(workerEnv);
      const manifest = await manifestOf(bucket, props.catalogName, ttlMs, context, props.shaPin);
      if (!manifest) return problem('missing', 404);
      if (props.shaPin) {
        const actualSha =
          manifest.schema_version === 'ddk-search-graph-v2' ? manifest.catalogSha256 : undefined;
        if (!actualSha || actualSha !== props.shaPin) return problem('missing', 409);
      }
      if (releasePinOf(manifest) !== props.releasePin) return problem('missing', 409);
      if (isManifestNonPublic(manifest)) {
        return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
      }
      const workerCtx: SearchGraphWorkerContext = {
        env: workerEnv,
        executionCtx: context,
        manifest,
        catalogName: props.catalogName,
        subrequestBudget,
        ...(preResolvedRegistry.catalogRegistry !== undefined
          ? { catalogRegistry: preResolvedRegistry.catalogRegistry }
          : {}),
        ...(preResolvedRegistry.catalogRootPrefix !== undefined
          ? { catalogRootPrefix: preResolvedRegistry.catalogRootPrefix }
          : {}),
      };
      const res = await executeQueryRoute({
        route: props.route,
        name: props.catalogName,
        parsedBody: props.body,
        engine,
        bucket,
        manifest,
        workerCtx,
        executionCtx: context,
        subrequestBudget,
        budget,
        allowCache: true,
        observe,
        shaPin: props.shaPin,
      });
      return withObsHeaders(withR2L1Header(res, budget), observe, budget.used);
    } catch (error) {
      const res = handleWorkerError(error, {
        route: props.route,
        catalog: props.catalogName,
        cacheStatus: 'bypass',
        subrequests: Math.max(budget.used, observe.subrequests),
        durationMs: performance.now() - startMs,
        observe,
      });
      return withObsHeaders(res, observe, budget.used);
    } finally {
      if (borrowed) {
        borrowed.active--;
        closeIfIdle(borrowed);
      }
    }
  }, isolateRangeLru);

  const gatewayFetch = withRequestBudget(async (request, env, context, budget) => {
    const startMs = performance.now();
    const url = new URL(request.url);
    const matched = matchRoute(url.pathname);
    if (!matched) return problem('missing', 404);
    const { catalog: name, route } = matched;
    const observe: RouteTelemetryState = {
      degraded: false,
      zeroHits: false,
      subrequests: 0,
      errorLogged: false,
      wasmError: false,
    };
    let telemetryMode = routeTelemetryMode(route, undefined);

    const finish = (response: Response): Response => {
      const durationMs = performance.now() - startMs;
      const rawCache = response.headers.get('x-row-search-cache')?.toLowerCase();
      const cacheStatus: TelemetryCacheStatus =
        rawCache === 'hit' || rawCache === 'miss' || rawCache === 'bypass' ? rawCache : 'none';
      const subrequests = Math.max(budget.used, observe.subrequests);
      const status = response.status;
      const errorCode =
        observe.errorCode ??
        (status >= 500 ? 'worker_error' : status >= 400 ? `http_${status}` : 'none');
      recordWorkerMetric(env.SEARCH_ANALYTICS, {
        worker: 'ddk-row-search',
        route,
        catalog: name,
        status,
        cacheStatus,
        mode: telemetryMode,
        errorCode,
        degraded: observe.degraded,
        zeroHits: observe.zeroHits,
        wasmError: observe.wasmError,
        totalMs: durationMs,
        subrequests,
      });
      if ((status >= 500 || observe.wasmError) && !observe.errorLogged) {
        emitStructuredError({
          event: 'row_search.error',
          worker: 'ddk-row-search',
          route,
          catalog: name,
          status,
          errorCode,
          degraded: observe.degraded,
          cacheStatus,
          subrequests,
          durationMs,
          zeroHits: observe.zeroHits,
          wasmError: observe.wasmError,
        });
      } else if (status === 200 && observe.degraded) {
        emitStructuredDegraded({
          event: 'row_search.degraded',
          worker: 'ddk-row-search',
          route,
          catalog: name,
          status,
          errorCode: 'degraded',
          degraded: true,
          cacheStatus,
          subrequests,
          durationMs,
          zeroHits: observe.zeroHits,
          wasmError: observe.wasmError,
        });
      }
      return response;
    };

    const methodAllowed =
      route === 'capabilities'
        ? request.method === 'GET'
        : route === 'suggest' || route === 'passages_section'
          ? request.method === 'GET' || request.method === 'POST'
          : request.method === 'POST';
    if (!methodAllowed) return finish(problem('question', 405));
    const expectedMethod = request.method;

    // Fail closed with 403 disclosure_refused strictly before body 413, shaPin 400, schema 400, or any R2 read.
    if (
      (typeof env.AUDIENCE_SCOPE === 'string' &&
        env.AUDIENCE_SCOPE.trim() !== '' &&
        env.AUDIENCE_SCOPE.trim() !== 'public') ||
      isNonPublicRequestScope(request, url) ||
      hasRefusedVisibilityRankQueryParam(url)
    ) {
      observe.errorCode = 'disclosure_refused';
      return finish(say({ problem: 'unsupported', code: 'disclosure_refused' }, 403));
    }

    let preResolvedRegistry: ReturnType<typeof resolveCatalogRegistryConfig> | undefined;
    try {
      preResolvedRegistry = resolveCatalogRegistryConfig(env);
      if (isCatalogEntryNonPublic(preResolvedRegistry.catalogRegistry, name)) {
        observe.errorCode = 'disclosure_refused';
        return finish(say({ problem: 'unsupported', code: 'disclosure_refused' }, 403));
      }
    } catch (error) {
      const wasmError = isWasmError(error);
      observe.errorCode = wasmError ? 'wasm_trap' : 'invalid_registry_config';
      observe.wasmError = wasmError;
      observe.errorLogged = true;
      emitStructuredError({
        event: 'row_search.error',
        worker: 'ddk-row-search',
        route,
        catalog: name,
        status: 503,
        errorCode: observe.errorCode,
        cacheStatus: 'bypass',
        subrequests: budget.used,
        durationMs: performance.now() - startMs,
        wasmError,
        message: error instanceof Error ? error.message : String(error),
      });
      return finish(problem('broken', 503));
    }

    let parsedBody: unknown;
    let passageSectionUrl: string | undefined;
    if (expectedMethod === 'POST') {
      const maxBodyBytes =
        route === 'graph_hodge_cut'
          ? HODGE_CUT_REQUEST_BYTES
          : route === 'graph_sheaf_audit'
            ? SHEAF_AUDIT_REQUEST_BYTES
            : limits.questionBytes;
      let body: string | undefined;
      try {
        body = await readBoundedText(request, maxBodyBytes);
      } catch {
        return finish(problem('question', 400));
      }
      if (body === undefined) return finish(problem('question', 413));
      try {
        parsedBody = JSON.parse(body);
      } catch {
        return finish(problem('question', 400));
      }
      telemetryMode = routeTelemetryMode(route, parsedBody);
    } else if (route === 'suggest') {
      parsedBody = parseSuggestQueryParams(url);
      if (!parsedBody) return finish(problem('question', 400));
    } else if (route === 'passages_section') {
      const urlParams = url.searchParams.getAll('url');
      for (const candidateUrl of urlParams) {
        try {
          parsePassageSectionUrl(candidateUrl);
        } catch (err) {
          if (err instanceof PassageSectionError && err.status === 403) {
            observe.errorCode = err.code;
            return finish(say(err.toEnvelope(), 403));
          }
        }
      }
      if (urlParams.length !== 1) {
        return finish(
          say(
            {
              problem: 'question',
              code: 'invalid_section_url',
              status: 400,
              message: 'Passages section GET requires exactly one url query parameter.',
            },
            400,
          ),
        );
      }
      passageSectionUrl = urlParams[0]!;
    }

    // Fail closed with 403 disclosure_refused before shaPin 400, schema 400, or any R2 read.
    if (
      expectedMethod === 'POST' &&
      (isNonPublicAudience(parsedBody) || hasRefusedVisibilityRankFilter(parsedBody))
    ) {
      observe.errorCode = 'disclosure_refused';
      return finish(say({ problem: 'unsupported', code: 'disclosure_refused' }, 403));
    }

    if (route === 'passages_section') {
      if (expectedMethod === 'POST') {
        if (!isRecord(parsedBody) || typeof parsedBody.url !== 'string') {
          return finish(
            say(
              {
                problem: 'question',
                code: 'invalid_section_url',
                status: 400,
                message: 'Passages section POST requires a JSON object with a string url.',
              },
              400,
            ),
          );
        }
        passageSectionUrl = parsedBody.url;
      }
      try {
        parsePassageSectionUrl(passageSectionUrl);
      } catch (err) {
        if (err instanceof PassageSectionError) {
          if (err.status === 403) observe.errorCode = err.code;
          return finish(say(err.toEnvelope(), err.status));
        }
        throw err;
      }
    }

    const shaPin = request.headers.get('x-ddk-catalog-sha256')?.trim();
    if (shaPin !== undefined && shaPin !== '' && !sha256HexRe.test(shaPin)) {
      return finish(problem('question', 400));
    }

    // Validate request shape before reading R2 current.json.
    if (!isValidRouteBody(route, parsedBody)) return finish(problem('question', 400));

    let borrowed: EngineEntry | undefined;
    try {
      const registryConfig = preResolvedRegistry;
      const shardBindings = parseShardBindings(env);
      const bucket = getStableCountedBucket(env.ROW_SEARCH_BUCKET);
      const workerEnv: Env = {
        ...env,
        ROW_SEARCH_BUCKET: bucket,
        ...(shardBindings ? { SHARD_BINDINGS: shardBindings } : {}),
      };
      borrowed = engineForRegistry(registryConfig);
      borrowed.active++;
      const { engine } = borrowed;
      const subrequestBudget = resolveSubrequestBudgets(workerEnv);
      const ttlMs = manifestTtlMs(workerEnv);
      const manifest = await manifestOf(bucket, name, ttlMs, context, shaPin);
      if (!manifest) return finish(problem('missing', 404));

      if (shaPin) {
        const actualSha =
          manifest.schema_version === 'ddk-search-graph-v2' ? manifest.catalogSha256 : undefined;
        if (!actualSha || actualSha !== shaPin) return finish(problem('missing', 409));
      }

      if (isManifestNonPublic(manifest)) {
        observe.errorCode = 'disclosure_refused';
        return finish(say({ problem: 'unsupported', code: 'disclosure_refused' }, 403));
      }
      const workerCtx: SearchGraphWorkerContext = {
        env: workerEnv,
        executionCtx: context,
        manifest,
        catalogName: name,
        subrequestBudget,
        ...(registryConfig.catalogRegistry !== undefined
          ? { catalogRegistry: registryConfig.catalogRegistry }
          : {}),
        ...(registryConfig.catalogRootPrefix !== undefined
          ? { catalogRootPrefix: registryConfig.catalogRootPrefix }
          : {}),
      };

      if (route === 'capabilities') {
        // Private search bindings may have no public federation offer. Expose only the
        // column mapping for the exact catalog release whose digest was checked above.
        if (url.searchParams.get('tables') === 'titles') {
          if (!shaPin || manifest.schema_version !== 'ddk-search-graph-v2')
            return finish(problem('question', 400));
          const search = (manifest.planes.search ?? []).map(titleMapping);
          return finish(
            withCacheHeaders(
              say({ catalog: manifest.catalog, catalogSha256: shaPin, tables: { search } }),
              'BYPASS',
            ),
          );
        }
        return finish(
          withCacheHeaders(
            say(capabilitiesPayload(manifest, engine, url.searchParams.get('tables') === '1')),
            'BYPASS',
          ),
        );
      }

      if (route === 'passages_section') {
        if (manifest.schema_version !== 'ddk-search-graph-v2') {
          return finish(problem('unsupported', 501));
        }
        if (isNonPublicAudience(manifest.passages)) {
          observe.errorCode = 'disclosure_refused';
          return finish(say({ problem: 'unsupported', code: 'disclosure_refused' }, 403));
        }
        const resolveExactKey = engine.resolve
          ? async (
              id: string,
              exactCtx: {
                exactKeysDataset: string;
                exactKeysIndexName: string | null;
                docIdField: string | null;
              },
            ): Promise<number | null> => {
              const table = (manifest.planes.exactKeys ?? []).find(
                (entry) => entry.dataset === exactCtx.exactKeysDataset,
              );
              if (!table) {
                throw new PassageSectionError(
                  501,
                  'search_not_supported',
                  'unsupported',
                  `Configured exactKeysDataset '${exactCtx.exactKeysDataset}' is not declared in manifest.planes.exactKeys.`,
                );
              }
              const indexes = table.lookupIndexes ?? [];
              const chosen = exactCtx.exactKeysIndexName
                ? indexes.find((idx) => idx.name === exactCtx.exactKeysIndexName)
                : indexes[0];
              if (!chosen) {
                throw new PassageSectionError(
                  501,
                  'search_not_supported',
                  'unsupported',
                  `Exact-key lookup index not declared for dataset '${table.dataset}'.`,
                );
              }
              let resolved: unknown;
              try {
                resolved = await engine.resolve!(
                  bucket,
                  manifest,
                  {
                    dataset: table.dataset,
                    indexName: chosen.name,
                    key: [id],
                    keyEncoding: chosen.keyEncoding ?? 'raw',
                    limit: 2,
                  },
                  { ...workerCtx, forSearch: true },
                );
              } catch (err) {
                throw mapPassageResolveError(err);
              }
              if (isNonPublicAudience(resolved)) {
                throw new PassageSectionError(
                  403,
                  'disclosure_refused',
                  'unsupported',
                  'Access to this passage resource was refused by disclosure policy.',
                );
              }
              if (!isRecord(resolved) || !Array.isArray(resolved.matches)) return null;
              if (resolved.matches.length !== 1) return null;
              const match = resolved.matches[0];
              if (!isRecord(match)) return null;
              if (isNonPublicAudience(match)) {
                throw new PassageSectionError(
                  403,
                  'disclosure_refused',
                  'unsupported',
                  'Access to this passage resource was refused by disclosure policy.',
                );
              }
              const payloadObj = isRecord(match.payload) ? match.payload : undefined;
              const candidate = exactCtx.docIdField
                ? payloadObj?.[exactCtx.docIdField]
                : (payloadObj?.doc_id ??
                  payloadObj?.docId ??
                  (typeof match.primaryKey === 'number' && Number.isSafeInteger(match.primaryKey)
                    ? match.primaryKey
                    : null));
              return typeof candidate === 'number' &&
                Number.isSafeInteger(candidate) &&
                candidate >= 0 &&
                candidate <= 0xffffffff
                ? candidate
                : null;
            }
          : undefined;
        try {
          const section = await readPassageSection({
            bucket,
            manifest: manifest as unknown as Record<string, unknown>,
            catalogName: name,
            rawUrl: passageSectionUrl,
            envAudienceScope: env.AUDIENCE_SCOPE,
            resolveExactKey,
          });
          const res = say(section.payload, 200, { 'cache-control': section.cacheControl });
          const headers = new Headers(res.headers);
          headers.set('x-row-search-cache', 'BYPASS');
          return finish(
            withR2L1Header(new Response(res.body, { status: res.status, headers }), budget),
          );
        } catch (err) {
          if (err instanceof PassageSectionError) {
            if (err.status === 403 || err.status === 409) observe.errorCode = err.code;
            return finish(say(err.toEnvelope(), err.status));
          }
          throw err;
        }
      }

      const bodyRecord = parsedBody as Record<string, unknown>;
      if (
        (route === 'search_v2' || route === 'passages') &&
        manifest.schema_version === 'ddk-search-graph-v2' &&
        isNonPublicAudience(manifest.passages)
      ) {
        observe.errorCode = 'disclosure_refused';
        return finish(say({ problem: 'unsupported', code: 'disclosure_refused' }, 403));
      }

      const cachedQueryFactory = getCachedQueryFactory(context);
      const releasePin = releasePinOf(manifest);
      const shouldCacheQuery = Boolean(
        cachedQueryFactory &&
        releasePin &&
        bodyRecord.queryVector === undefined &&
        bodyRecord.cursor == null &&
        CACHEABLE_ROUTES.has(route),
      );
      if (shouldCacheQuery) {
        const cacheableBody =
          bodyRecord.cursor === null
            ? (({ cursor: _nullCursor, ...rest }) => rest)(bodyRecord)
            : bodyRecord;
        const rerankEnabled = env.ENABLE_AI_RERANK === 'true';
        const rerankModel = rerankEnabled ? effectiveAiRerankModel(env) : undefined;
        const titlesShardsEnabled = env.TITLES_SHARD_ENABLED === 'true';
        const props: CachedQueryProps = {
          catalogName: name,
          releasePin: releasePin!,
          route,
          body: JSON.parse(canonicalJson(cacheableBody)) as Record<string, unknown>,
          ...(shaPin ? { shaPin } : {}),
          rerankEnabled,
          ...(rerankModel !== undefined ? { rerankModel } : {}),
          ...(titlesShardsEnabled ? { titlesShardsEnabled: true } : {}),
        };
        const digest = await queryCacheDigest(
          props.catalogName,
          props.releasePin,
          props.route,
          props.body,
          props.rerankEnabled,
          props.rerankModel,
          titlesShardsEnabled,
        );
        const syntheticGet = new Request(`${INTERNAL_CACHE_ORIGIN}${QUERY_CACHE_PREFIX}${digest}`, {
          method: 'GET',
        });
        const cachedRes = await cachedQueryFactory!({ props }).fetch(syntheticGet);
        const hit =
          cachedRes.status === 200 &&
          cachedRes.headers.get('cf-cache-status')?.toUpperCase() === 'HIT';
        applyObsHeaders(cachedRes.headers, observe, hit);
        return finish(withCacheHeaders(cachedRes, hit ? 'HIT' : 'MISS'));
      }

      const directRes = await executeQueryRoute({
        route,
        name,
        parsedBody: bodyRecord,
        engine,
        bucket,
        manifest,
        workerCtx,
        executionCtx: context,
        subrequestBudget,
        budget,
        allowCache: false,
        observe,
        shaPin,
      });
      return finish(withCacheHeaders(withR2L1Header(directRes, budget), 'BYPASS'));
    } catch (error) {
      return finish(
        handleWorkerError(error, {
          route,
          catalog: name,
          cacheStatus: 'bypass',
          subrequests: Math.max(budget.used, observe.subrequests),
          durationMs: performance.now() - startMs,
          observe,
        }),
      );
    } finally {
      if (borrowed) {
        borrowed.active--;
        closeIfIdle(borrowed);
      }
    }
  }, isolateRangeLru);

  return {
    fetch: gatewayFetch,
    cachedR2MetaFetch,
    cachedQueryFetch,
  };
}

export function searchGraphWorker(
  input: Engine | SearchGraphWorkerEngine,
  workerOptions: SearchGraphWorkerOptions = {},
) {
  const { fetch } = searchGraphEntrypoints(input, workerOptions);
  return { fetch };
}

/** Backward-compatible entry point accepting either a legacy search function or a v2 engine object. */
export const rowSearchWorker = searchGraphWorker;
