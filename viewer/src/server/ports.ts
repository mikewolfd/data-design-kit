import type {
  CatalogAudience,
  CatalogSnapshot,
  GraphDirection,
  GraphNodeRefInput,
  KeyEncoding,
  PublishedList,
} from '../domain/types';
import type { FsgxPolicy } from '../lib/graph-policy';
import type { Offers } from '../lib/offers';
import type { Picks } from '../lib/screens/picks';
import type {
  DateInterval,
  NumericHistogramSpec,
  QueryVectorSpaceRef,
  SearchFieldScopeInput,
  SearchMode,
  SuggestRequestInput,
  TypoMode,
} from '../lib/search-params';
import type { FederationOntologyLoader } from './selected-federation';
import type { AnalyticsEngineDatasetLike } from './worker-telemetry';

/** Minimal Cloudflare Workers R2Bucket structural interface (zero @cloudflare/workers-types runtime dependency). */
export interface CloudflareR2ObjectBodyLike {
  readonly etag: string;
  readonly size: number;
  readonly httpMetadata?: { contentType?: string };
  readonly body?: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface CloudflareR2BucketLike {
  head(
    key: string,
  ): Promise<{ etag: string; size: number; httpMetadata?: { contentType?: string } } | null>;
  get(
    key: string,
    options?: {
      range?: { offset: number; length: number };
      onlyIf?: { etagMatches?: string };
    },
  ): Promise<CloudflareR2ObjectBodyLike | null>;
}

export interface CloudflareServiceFetcherLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** Cloudflare Workers AI, as far as it is used here. */
export interface CloudflareAiLike {
  run(model: string, input: { text: string[]; pooling: 'cls' }): Promise<{ data?: unknown }>;
}

/** Turns texts into lists of numbers that lie close together when the texts mean much the same. */
export interface MeaningPort {
  /** `keep` says the texts will be asked for again, so their numbers are worth storing. */
  vectors(texts: string[], keep: boolean): Promise<number[][]>;
}

export interface CloudflareWorkerEnv {
  DDK_PLATFORM?: string;
  DDK_SEARCH_HOST?: string;
  DDK_VIEWER_AUDIENCE?: string;
  DDK_VIEWER_INCLUDE_EXAMPLES?: string;
  DDK_VIEWER_THEME_JSON?: string;
  /** The published list of public catalogs, as the address of its current.json. */
  DDK_FEDERATION_URL?: string;
  DDK_CATALOG_REGISTRATIONS?: string;
  /** The public address of this site, for search engines, where it answers on more than one. */
  DDK_SITE_URL?: string;
  DDK_R2_PUBLIC_URL?: string;
  DDK_R2_BUCKET?: CloudflareR2BucketLike;
  SERENEDB?: CloudflareServiceFetcherLike;
  /** The small server that runs SQL for assistants (query-server/). Without it, this site refuses SQL. */
  QUERY_SERVER?: CloudflareServiceFetcherLike;
  /** The Worker that searches catalogs' rows (search-server/), where it has no public address or shares this site's account. */
  ROW_SEARCH?: CloudflareServiceFetcherLike;
  /** Optional public or localhost base URL for the DDK search/graph Worker when no ROW_SEARCH binding is attached. */
  DDK_ROW_SEARCH_URL?: string;
  /** Public cross-catalog title index Worker URL, including the manifest prefix. */
  DDK_SUPER_INDEX_URL?: string;
  /** Optional Workers Analytics Engine dataset binding (`ddk_search_metrics`). */
  SEARCH_ANALYTICS?: AnalyticsEngineDatasetLike;
  /** Finds tables by meaning when no table has the words. Without it or DDK_MEANING_URL, this site only looks for words. */
  AI?: CloudflareAiLike;
  DDK_MEANING_URL?: string;
  DDK_SERENEDB_URL?: string;
  SERENEDB_URL?: string;
  DDK_SERENEDB_TOKEN?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  DDK_SERENEDB_TIMEOUT_MS?: string;
  DIGITALOCEAN_TOKEN?: string;
  DO_DROPLET_ID?: string;
  DO_DROPLET_TAG?: string;
  DO_NETWORK_SCOPE?: string;
  DO_SERENEDB_SCHEME?: string;
  DO_SERENEDB_PORT?: string;
  [key: string]: unknown;
}

export interface ObjectByteStorePort {
  head(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ etag?: string; size?: number; contentType?: string }>;
  getBytes(
    key: string,
    options?: {
      offset?: number;
      length?: number;
      ifMatch?: string;
      signal?: AbortSignal;
      maxBytes?: number;
    },
  ): Promise<Uint8Array>;
  objectKeyForUrl?(url: string): string | undefined;
}

export interface SereneDbSearchRequestInput {
  catalogId?: string;
  catalogIds?: string[] | 'all';
  collection?: string;
  collections?: string[] | 'all';
  resultMode?: 'ranked' | 'by_collection';
  dataset?: string;
  query?: string;
  searchMode?: SearchMode;
  identifier?: string | null;
  limit?: number;
  page?: number;
  sort?: unknown;
  must?: string[];
  matching?: 'all' | 'any' | string;
  date_from?: string | null;
  date_to?: string | null;
  date_field?: string;
  filters?: Record<string, string[]>;
  filters_all?: Record<string, string[]>;
  citation_roles?: string[];
  weights?: Record<string, number>;
  include_descendants?: string[];
  missing_filters?: string[];
  configVersion?: string | null;
  configVersions?: Record<string, string>;
  hybrid?: { model: string; exact: boolean };
  collapseGroups?: boolean;
  groupCollapseStage?: 'edition_collapse' | 'window_rollup';
  useSuperIndex?: boolean;
  mode?: 'sparse' | 'hybrid';
  typoMode?: TypoMode;
  regex?: string;
  minCellCount?: number;
  dateIntervals?: Record<string, DateInterval>;
  numericHistograms?: Record<string, NumericHistogramSpec>;
  search_fields?: SearchFieldScopeInput | null;
  queryVector?: number[];
  queryVectorSpace?: QueryVectorSpaceRef | null;
  audienceScope?: string;
  audience_scope?: string;
  field?: string;
  prefix?: string;
  after?: string | null;
  include_values?: boolean;
}

export interface PassagesSearchRequestInput {
  catalogId?: string;
  dataset?: string;
  mode?: 'hybrid' | 'fulltext';
  query: string;
  limit?: number;
  topK?: number;
  nprobe?: number;
  queryVector?: number[];
  queryVectorSpace?: QueryVectorSpaceRef | null;
  bm25Passages?: Array<{ passageId: number; score: number }> | null;
  tokenIds?: number[] | null;
  filters?: Record<string, string[]>;
  audienceScope?: string;
  audience_scope?: string;
}

export interface PassageSectionRequestInput {
  catalogId?: string;
  url: string;
}

export interface PassageSectionResult {
  payload: Record<string, unknown>;
  cacheControl: string;
}

// Search never consumes the qualification report. A routing file grants only
// whole search columns and cannot stand in for a catalog on a read or graph call.
export type CatalogMetadata = Omit<CatalogSnapshot, 'report'>;
export type RoutingDataset = {
  id: string;
  alias: string;
  versionId: string | null;
  keyColumns: string[];
  binaryKeyColumns?: string[];
  disclosure: 'disclosed' | 'withheld' | 'partial';
  disclosedColumns: string[];
  withheldColumns: string[];
};
export type RoutingSnapshot = {
  id: string;
  title: string;
  audience: 'public';
  rowSearchUrl: string;
  graphIndexUrl?: string;
  identity: { catalogSha256: string; lockSha256: string };
  catalog: { id: string; datasets: RoutingDataset[] };
  fullSnapshot(signal?: AbortSignal): Promise<CatalogSnapshot>;
};
export type SearchSnapshot = CatalogMetadata | RoutingSnapshot;

export interface SearchEnginePort {
  isConfigured(): boolean;
  catalogs(
    signal?: AbortSignal,
    timeoutMsOrCollection?: number | string,
    collection?: string,
  ): Promise<Record<string, unknown>>;
  scopedCatalogMeta?(
    snapshot: SearchSnapshot,
    options?: {
      audience?: CatalogAudience;
      dataset?: string;
      sourceId?: string;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  search(
    request: SereneDbSearchRequestInput,
    options?: { snapshot?: SearchSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  searchAll?(
    request: SereneDbSearchRequestInput,
    options: {
      snapshots: readonly SearchSnapshot[];
      audience?: CatalogAudience;
      explicitCatalogIds?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  facets(
    request: SereneDbSearchRequestInput,
    options?: { snapshot?: SearchSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  suggest?(
    request: SuggestRequestInput,
    options?: {
      snapshot?: SearchSnapshot;
      snapshots?: readonly SearchSnapshot[];
      audience?: CatalogAudience;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  passages?(
    request: PassagesSearchRequestInput,
    options?: { snapshot?: SearchSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  passageSection?(
    request: PassageSectionRequestInput,
    options?: { snapshot?: SearchSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<PassageSectionResult>;
  record(
    recordId: string,
    options?: {
      snapshot?: SearchSnapshot;
      audience?: CatalogAudience;
      collection?: string;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
}

export interface ExactResolveRequestInput {
  catalogId: string;
  dataset: string;
  indexName?: string;
  fields?: string[];
  key: string | number | (string | number)[];
  keyEncoding?: KeyEncoding;
  limit?: number;
}

export interface ExactResolvePort {
  isConfigured(): boolean;
  resolve(
    request: ExactResolveRequestInput,
    options?: { snapshot: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
}

interface GraphRequestInput {
  catalogId: string;
  direction?: GraphDirection;
  edgeIds?: string[];
  fsgxPolicy?: FsgxPolicy;
  currentOnly?: boolean;
  asOfYear?: number | null;
  asOf?: [number, number];
  observed?: number;
  limit?: number;
}

export interface GraphNeighborsRequestInput extends GraphRequestInput {
  node: GraphNodeRefInput;
  maxPerEdgeType?: number;
  cursor?: string | null;
}

export interface GraphPathsRequestInput extends GraphRequestInput {
  start: GraphNodeRefInput;
  target?: GraphNodeRefInput;
  targetDataset?: string;
  maxHops?: number;
  /** Leaves out shorter paths, but not with `target`. A search server from before it ignores it. */
  minHops?: number;
}

export interface GraphQueryPort {
  analytics?(
    capability: import('../lib/graph-analytics').GraphCapability,
    body: Record<string, unknown>,
    options: { snapshot: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  isConfigured(): boolean;
  supportsCatalog?(snapshot: CatalogSnapshot): boolean;
  neighbors(
    request: GraphNeighborsRequestInput,
    options?: { snapshot: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  paths(
    request: GraphPathsRequestInput,
    options?: { snapshot: CatalogSnapshot; audience?: CatalogAudience; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
}

/** Internal options. HTTP request bodies cannot enable a live file pin. */
export interface CatalogReadOptions {
  trace?: import('./read-trace').ReadTrace;
  signal?: AbortSignal;
  /** How long the caller waits, where that is shorter than the reader's own limit. The reader then answers with what it has. */
  withinMs?: number;
  /** Observe one live HTTP file, optionally requiring a previously observed version. */
  liveFile?: { expectedVersion?: string };
  /**
   * Page through the matches of one followed link. The cursor only continues this link, and a page
   * of large rows ends early instead of being refused.
   */
  link?: readonly string[];
  /** Ask the query server for rows that hold part of a text when the reader here can't look through all of it. */
  askServer?: boolean;
}

export interface CatalogServicePort {
  verifiedCatalogId?(id: string): string | undefined;
  ontologySlices?(): FederationOntologyLoader | undefined;
  isFederated?(): boolean;
  /** The tables the published list shows first. */
  picks?(): Picks | undefined;
  /** The combined views, feeds and row searches of the published list. */
  offers?(): Offers | undefined;
  /** Whether any catalog has a row search of its own. */
  hasRowSearch?(): boolean;
  /** Whether any catalog has an exact-key index endpoint. */
  hasExactKeyIndex?(): boolean;
  /** Whether any catalog has a graph index endpoint. */
  hasGraphIndex?(): boolean;
  list(
    signal?: AbortSignal,
  ): Promise<{ catalogs: any[]; unavailable: any[]; federation?: PublishedList }>;
  snapshot(id: string, signal?: AbortSignal): Promise<CatalogSnapshot>;
  searchSnapshot?(id: string, signal?: AbortSignal): Promise<SearchSnapshot>;
  companion(id: string, catalogSha256: string, path: string): Promise<Uint8Array>;
  read(body: unknown, options?: CatalogReadOptions): Promise<unknown>;
  query(body: unknown): Promise<unknown>;
  sql(body: unknown): Promise<unknown>;
  evidence(body: unknown): Promise<unknown>;
  impact(catalogId: string, catalogSha256: string): Promise<unknown>;
  rowAction?(body: unknown): Promise<unknown>;
}

export interface SearchHostPort {
  readonly provider: 'digitalocean' | 'local';
  describeHost(signal?: AbortSignal): Promise<Record<string, unknown>>;
  resolveEndpoint(signal?: AbortSignal): Promise<string | undefined>;
  buildRolloutPlan(options: {
    lockSha256: string;
    datasetCount?: number;
    rebuild?: boolean;
  }): Record<string, unknown>;
}

export interface ViewerPlatformContainer {
  readonly provider: 'cloudflare' | 'node-local';
  readonly searchHostProvider: 'digitalocean' | 'local';
  readonly objectStore?: ObjectByteStorePort;
  readonly searchHost: SearchHostPort;
  readonly catalogService: CatalogServicePort;
  readonly searchEngine: SearchEnginePort;
  /** Takes the place of `searchEngine` when a catalog has a row search of its own. */
  readonly rowSearch?: SearchEnginePort;
  /** Resolves secondary exact keys via the index Worker when configured. */
  readonly exactResolve?: ExactResolvePort;
  /** Traverses bounded CSR graph neighborhoods and paths via the index Worker when configured. */
  readonly graphQuery?: GraphQueryPort;
  /** Absent when the site was given no model. */
  readonly meaning?: MeaningPort;
}
