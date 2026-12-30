/** Answers searches, exact-key lookups, and graph traversals from index files in R2. A pluggable engine reads the files, and `rows.ts` picks sparse rows. */
import {
  limits,
  lookup,
  pick,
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
  hasGraphExtMeta,
  isFsgxPolicy,
  isGraphEdgeIds,
} from '../src/lib/graph-policy';

export type Bucket = {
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
export type Env = {
  ROW_SEARCH_BUCKET: Bucket;
  /** Optional manifest revalidation TTL in milliseconds, strictly capped at 30_000 ms. */
  MANIFEST_TTL_MS?: string;
  /** Single-table (Workers Free-safe) subrequest budget, integer in [1, 45]. */
  MAX_SUBREQUESTS?: string;
  /** Multi-table fanout (Workers Paid) subrequest budget, integer in [MAX_SUBREQUESTS, 180]. */
  MAX_FANOUT_SUBREQUESTS?: string;
  /** Optional Workers AI binding for hybrid query embedding inside the injected adapter. */
  AI?: unknown;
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
}

/** How long a copy of `current.json` is used before a new index is looked for (capped at 30s). */
const freshFor = limits.manifestTtlMs;
const maxCachedCatalogs = 64;
const sha256HexRe = /^[a-f0-9]{64}$/;
const passageControlCharRe = /[\x00-\x1f\x7f]/;
const passageMaxQuery = 4096;
const passageMaxTopK = 100;
const passageMinNprobe = 8;
const passageMaxNprobe = 16;
const passageMaxTokenIds = 4096;
const passageRequestFields = new Set([
  'dataset',
  'limit',
  'query',
  'queryVector',
  'queryVectorSpace',
  'topK',
  'nprobe',
  'bm25Passages',
  'tokenIds',
  'audienceScope',
  'audience_scope',
]);
const keyEncodings = new Set(['raw', 'at', 'hex', 'colon']);
const graphDirections = new Set(['out', 'in', 'both']);
const problemStatus: Record<RowProblemKind, number> = {
  question: 400,
  missing: 404,
  unsupported: 501,
  broken: 503,
  interrupted: 504,
};

const say = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const problem = (name: RowProblemKind, status = problemStatus[name]) =>
  say({ problem: name }, status);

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

/** Resolve and fail-closed validate single-table (<= 45, Free-safe) and fanout (<= 180, Paid) subrequest caps. */
export function resolveSubrequestBudgets(env: Env): SubrequestBudget {
  const maxSubrequests = parseBoundedIntVar(
    env.MAX_SUBREQUESTS,
    limits.maxSubrequests,
    'MAX_SUBREQUESTS',
  );
  if (maxSubrequests > limits.maxSubrequests) {
    throw new Error(
      `MAX_SUBREQUESTS (${maxSubrequests}) exceeds single-table limit (${limits.maxSubrequests}).`,
    );
  }
  const maxFanoutSubrequests = parseBoundedIntVar(
    env.MAX_FANOUT_SUBREQUESTS,
    limits.maxFanoutSubrequests,
    'MAX_FANOUT_SUBREQUESTS',
  );
  if (maxFanoutSubrequests < maxSubrequests || maxFanoutSubrequests > limits.maxFanoutSubrequests) {
    throw new Error(
      `MAX_FANOUT_SUBREQUESTS (${maxFanoutSubrequests}) must be between MAX_SUBREQUESTS (${maxSubrequests}) and ${limits.maxFanoutSubrequests}.`,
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

function countBucketSubrequests(bucket: Bucket): { bucket: Bucket; count: () => number } {
  let used = 0;
  return {
    bucket: {
      async get(key, options) {
        used += 1;
        return bucket.get(key, options);
      },
    },
    count: () => used,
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

function sayWithinBudget(
  result: unknown,
  route: MatchedRoute['route'],
  body: Record<string, unknown>,
  budget: SubrequestBudget,
  bucketCount: number,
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
      if (check.kind === 'broken') return problem('broken', 503);
      if (check.kind === 'interrupted') return problem('interrupted', 504);
      if (check.value > maxUsed) maxUsed = check.value;
    }
  }
  return maxUsed > limit ? problem('interrupted', 504) : say(result);
}

function normalizeEngine(input: Engine | SearchGraphWorkerEngine): SearchGraphWorkerEngine {
  return typeof input === 'function' ? { capabilities: ['sparse'], search: input } : input;
}

function searchTablesOf(manifest: AnyRowManifest): RowTable[] {
  return manifest.schema_version === 'ddk-search-graph-v2'
    ? (manifest.planes.search ?? [])
    : manifest.tables;
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | undefined> {
  if (!request.body) return '';
  const contentLength = request.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    await request.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(joined);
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
  if (value.filters !== undefined && !isStringFilters(value.filters)) return false;
  if (value.dateRange !== undefined && value.dateRange !== null && !isDateRange(value.dateRange))
    return false;
  if (value.cursor !== undefined && value.cursor !== null && typeof value.cursor !== 'string')
    return false;
  return true;
}

const isNonPublicAudience = (value: Record<string, unknown>): boolean =>
  (value.audienceScope !== undefined && value.audienceScope !== 'public') ||
  (value.audience_scope !== undefined && value.audience_scope !== 'public');

const hasPassageConfig = (value: unknown): boolean =>
  (typeof value === 'string' && value.trim().length > 0) ||
  (isRecord(value) && Object.keys(value).length > 0);

function isValidPassagesRequest(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some((key) => !passageRequestFields.has(key))) return false;
  if (value.dataset !== undefined && (typeof value.dataset !== 'string' || !value.dataset))
    return false;
  if (
    typeof value.query !== 'string' ||
    !value.query.trim() ||
    value.query.length > passageMaxQuery ||
    passageControlCharRe.test(value.query)
  )
    return false;
  if (value.limit !== undefined && value.topK !== undefined) return false;
  const topK = value.topK ?? value.limit;
  if (
    topK !== undefined &&
    (typeof topK !== 'number' || !Number.isSafeInteger(topK) || topK < 1 || topK > passageMaxTopK)
  )
    return false;
  if (
    value.nprobe !== undefined &&
    (typeof value.nprobe !== 'number' ||
      !Number.isSafeInteger(value.nprobe) ||
      value.nprobe < passageMinNprobe ||
      value.nprobe > passageMaxNprobe)
  )
    return false;
  if (value.bm25Passages !== undefined && value.bm25Passages !== null) {
    if (!Array.isArray(value.bm25Passages) || value.bm25Passages.length > passageMaxTopK)
      return false;
    for (const item of value.bm25Passages) {
      if (
        !isRecord(item) ||
        typeof item.passageId !== 'number' ||
        !Number.isSafeInteger(item.passageId) ||
        item.passageId < 0 ||
        item.passageId > 0xffffffff ||
        typeof item.score !== 'number' ||
        !Number.isFinite(item.score)
      )
        return false;
    }
  }
  if (value.tokenIds !== undefined && value.tokenIds !== null) {
    if (!Array.isArray(value.tokenIds) || value.tokenIds.length > passageMaxTokenIds) return false;
    for (const id of value.tokenIds) {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || id > 0xffffffff)
        return false;
    }
  }
  const hasQV =
    Object.prototype.hasOwnProperty.call(value, 'queryVector') && value.queryVector !== undefined;
  const hasQVS =
    Object.prototype.hasOwnProperty.call(value, 'queryVectorSpace') &&
    value.queryVectorSpace !== undefined;
  if (hasQV) {
    if (
      !Array.isArray(value.queryVector) ||
      value.queryVector.length === 0 ||
      !value.queryVector.every((n) => typeof n === 'number' && Number.isFinite(n))
    )
      return false;
  }
  if (hasQVS) {
    if (!hasQV) return false;
    const space = value.queryVectorSpace;
    const validSpace =
      space === null || (typeof space === 'string' && space.trim().length > 0) || isRecord(space);
    if (!validSpace) return false;
  }
  return true;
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
  if (value.currentOnly !== undefined && typeof value.currentOnly !== 'boolean') return false;
  if (
    value.asOfYear !== undefined &&
    value.asOfYear !== null &&
    (typeof value.asOfYear !== 'number' ||
      !Number.isInteger(value.asOfYear) ||
      value.asOfYear < 0 ||
      value.asOfYear > 9999)
  )
    return false;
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
    | 'passages'
    | 'facets'
    | 'resolve'
    | 'graph_neighbors'
    | 'graph_paths';
};

function matchRoute(pathname: string): MatchedRoute | undefined {
  const match =
    /^\/([a-z0-9][a-z0-9-]{0,63})(?:\/(capabilities|search|passages\/search|facets|resolve|graph\/neighbors|graph\/paths))?$/.exec(
      pathname,
    );
  if (!match) return undefined;
  const catalog = match[1]!;
  const tail = match[2];
  if (!tail) return { catalog, route: 'search_v1' };
  if (tail === 'capabilities') return { catalog, route: 'capabilities' };
  if (tail === 'search') return { catalog, route: 'search_v2' };
  if (tail === 'passages/search') return { catalog, route: 'passages' };
  if (tail === 'facets') return { catalog, route: 'facets' };
  if (tail === 'resolve') return { catalog, route: 'resolve' };
  if (tail === 'graph/neighbors') return { catalog, route: 'graph_neighbors' };
  if (tail === 'graph/paths') return { catalog, route: 'graph_paths' };
  return undefined;
}

/** What each index was made from, so a reader of a later catalog release can tell whether it still holds. */
function indexedTables({ planes }: SearchGraphManifestV2) {
  const made = ({ dataset, datasetId, versionId, key, live }: RowTable | ExactKeyTableMeta) => ({
    dataset,
    datasetId,
    versionId,
    key,
    live,
  });
  return {
    search: (planes.search ?? []).map((table) => ({
      ...made(table),
      columns: [
        ...new Set([
          ...table.key,
          table.title,
          ...table.text,
          ...(table.date ? [table.date] : []),
          ...(table.link ? [table.link] : []),
          ...(table.facets ?? []),
          ...(table.metadataFields ?? []),
        ]),
      ],
    })),
    exactKeys: (planes.exactKeys ?? []).map(made),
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
  const hasPassages = searchTables.some((table) => hasPassageConfig(table.passages));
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
  if (engine.resolve && (manifest.planes.exactKeys?.length ?? 0) > 0) {
    supported.add('exact_resolve');
  }
  if (engine.graphNeighbors && manifest.planes.graph) supported.add('graph_neighbors');
  if (engine.graphPaths && manifest.planes.graph) supported.add('graph_paths');

  const manifestAllowsPassages =
    manifest.capabilities.includes('passages') || manifest.capabilities.includes('hybrid');
  const capabilities =
    hasExplicitCaps && engineCaps.size === 0
      ? []
      : manifest.capabilities.filter((cap) => {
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
  const passageTables = searchTables
    .filter((table) => hasPassageConfig(table.passages))
    .map((table) => table.dataset);
  const graphEdgeTypes = (manifest.planes.graph?.edgeTypes ?? [])
    .map((edge) => edge.id)
    .filter((id): id is string => typeof id === 'string');
  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: manifest.catalog,
    ...(manifest.catalogSha256 ? { catalogSha256: manifest.catalogSha256 } : {}),
    capabilities,
    ...(Object.keys(vectorSpaces).length > 0 ? { vectorSpaces } : {}),
    planes: {
      searchTables: searchTables.map((table) => table.dataset),
      exactKeyTables: (manifest.planes.exactKeys ?? []).map((table) => table.dataset),
      graphEdgeTypes,
      ...(passageTables.length > 0 ? { passageTables } : {}),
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

export function searchGraphWorker(input: Engine | SearchGraphWorkerEngine) {
  const engine = normalizeEngine(input);
  const known = new Map<string, { manifest: AnyRowManifest; read: number }>();

  async function manifestOf(
    bucket: Bucket,
    name: string,
    ttlMs: number,
    forceRefresh = false,
  ): Promise<{ manifest: AnyRowManifest; fromCache: boolean } | undefined> {
    const kept = known.get(name);
    if (!forceRefresh && kept && Date.now() - kept.read < ttlMs) {
      return { manifest: kept.manifest, fromCache: true };
    }
    const stored = await bucket.get(`${name}/current.json`);
    if (!stored) return undefined;
    const manifest = (await stored.json()) as AnyRowManifest;
    if (
      manifest.schema_version !== 'ddk-row-search-v1' &&
      manifest.schema_version !== 'ddk-search-graph-v2'
    )
      throw new Error('Unknown index version.');
    known.delete(name);
    if (known.size >= maxCachedCatalogs) {
      const oldest = known.keys().next().value;
      if (oldest !== undefined) known.delete(oldest);
    }
    known.set(name, { manifest, read: Date.now() });
    return { manifest, fromCache: false };
  }

  async function candidates(bucket: Bucket, folder: string, query: string, context: unknown) {
    if (!engine.search) throw { problem: 'unsupported' satisfies RowProblemKind };
    const texts = await engine.search(bucket, folder, lookup(query), limits.candidates, context);
    /* A row whose text did not arrive can't be judged, and leaving it out would hide a match. */
    if (!texts.every((text) => typeof text === 'string'))
      throw new Error('A row arrived without its text.');
    return texts;
  }

  async function runSparse(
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
          bucket,
          `${catalogName}/${table.index}`,
          question.query,
          executionCtx,
        ),
      })),
    );
    return pick(manifest.catalog, question, found);
  }

  return {
    async fetch(request: Request, env: Env, context: unknown): Promise<Response> {
      const url = new URL(request.url);
      const matched = matchRoute(url.pathname);
      if (!matched) return problem('missing', 404);
      const { catalog: name, route } = matched;

      const expectedMethod = route === 'capabilities' ? 'GET' : 'POST';
      if (request.method !== expectedMethod) return problem('question', 405);

      const shaPin = request.headers.get('x-ddk-catalog-sha256')?.trim();
      if (shaPin !== undefined && shaPin !== '' && !sha256HexRe.test(shaPin)) {
        return problem('question', 400);
      }

      let parsedBody: unknown;
      if (expectedMethod === 'POST') {
        let body: string | undefined;
        try {
          body = await readBoundedText(request, limits.questionBytes);
        } catch {
          return problem('question', 400);
        }
        if (body === undefined) return problem('question', 413);
        try {
          parsedBody = JSON.parse(body);
        } catch {
          return problem('question', 400);
        }
      }

      // Validate request shape before reading R2 current.json.
      if (route === 'search_v1' && !questionOf(parsedBody)) return problem('question', 400);
      if (route === 'search_v2' && !isValidSearchV2Request(parsedBody))
        return problem('question', 400);
      if (route === 'passages') {
        if (!isRecord(parsedBody)) return problem('question', 400);
        // Fail closed with 403 disclosure_refused before 400 validation or any R2 read.
        if (isNonPublicAudience(parsedBody)) {
          return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
        }
        if (!isValidPassagesRequest(parsedBody)) return problem('question', 400);
      }
      if (route === 'facets' && !isValidFacetsRequest(parsedBody)) return problem('question', 400);
      if (route === 'resolve' && !isValidResolveRequest(parsedBody))
        return problem('question', 400);
      if (route === 'graph_neighbors' && !isValidNeighborsRequest(parsedBody))
        return problem('question', 400);
      if (route === 'graph_paths' && !isValidPathsRequest(parsedBody))
        return problem('question', 400);

      try {
        const subrequestBudget = resolveSubrequestBudgets(env);
        const counted = countBucketSubrequests(env.ROW_SEARCH_BUCKET);
        const ttlMs = manifestTtlMs(env);
        let loaded = await manifestOf(counted.bucket, name, ttlMs);
        if (!loaded) return problem('missing', 404);

        if (shaPin) {
          let actualSha =
            loaded.manifest.schema_version === 'ddk-search-graph-v2'
              ? loaded.manifest.catalogSha256
              : undefined;
          if ((!actualSha || actualSha !== shaPin) && loaded.fromCache) {
            loaded = await manifestOf(counted.bucket, name, ttlMs, true);
            if (!loaded) return problem('missing', 404);
            actualSha =
              loaded.manifest.schema_version === 'ddk-search-graph-v2'
                ? loaded.manifest.catalogSha256
                : undefined;
          }
          if (!actualSha || actualSha !== shaPin) return problem('missing', 409);
        }

        const manifest = loaded.manifest;
        const workerCtx: SearchGraphWorkerContext = {
          env,
          executionCtx: context,
          manifest,
          catalogName: name,
          subrequestBudget,
        };

        if (route === 'capabilities') {
          return say(capabilitiesPayload(manifest, engine, url.searchParams.get('tables') === '1'));
        }

        if (route === 'search_v1') {
          const question = questionOf(parsedBody)!;
          if (!engine.search) return problem('unsupported', 501);
          const answer = await runSparse(counted.bucket, name, manifest, question, context);
          return answer
            ? sayWithinBudget(
                answer,
                route,
                parsedBody as Record<string, unknown>,
                subrequestBudget,
                counted.count(),
              )
            : problem('missing', 404);
        }

        if (route === 'search_v2') {
          const body = parsedBody as Record<string, unknown>;
          if (manifest.schema_version === 'ddk-search-graph-v2' && engine.searchV2) {
            return sayWithinBudget(
              await engine.searchV2(
                counted.bucket,
                manifest,
                { ...body, matching: body.matching ?? 'all' },
                workerCtx,
              ),
              route,
              body,
              subrequestBudget,
              counted.count(),
            );
          }
          const sparseOnly =
            (body.mode === undefined || body.mode === 'sparse') &&
            (body.filters === undefined || Object.keys(body.filters as object).length === 0) &&
            (body.dateRange === undefined || body.dateRange === null) &&
            (body.cursor === undefined || body.cursor === null);
          if (!sparseOnly || !engine.search) return problem('unsupported', 501);
          const question = questionOf({
            query: body.query,
            matching: body.matching,
            dataset: body.dataset,
            limit: body.limit,
            page: body.page,
          })!;
          const answer = await runSparse(counted.bucket, name, manifest, question, context);
          if (!answer) return problem('missing', 404);
          return sayWithinBudget(
            {
              schema_version: 'ddk-search-graph-v2',
              ...answer,
              nextCursor: null,
              degraded: false,
            },
            route,
            body,
            subrequestBudget,
            counted.count(),
          );
        }

        if (route === 'passages') {
          const body = parsedBody as Record<string, unknown>;
          if (!engine.searchPassages) return problem('unsupported', 501);
          return sayWithinBudget(
            await engine.searchPassages(counted.bucket, manifest, body, workerCtx),
            route,
            body,
            subrequestBudget,
            counted.count(),
          );
        }

        if (route === 'facets') {
          const body = parsedBody as Record<string, unknown>;
          if (!engine.facets) return problem('unsupported', 501);
          const exists = searchTablesOf(manifest).some((table) => table.dataset === body.dataset);
          if (!exists) return problem('missing', 404);
          return sayWithinBudget(
            await engine.facets(counted.bucket, manifest, body, workerCtx),
            route,
            body,
            subrequestBudget,
            counted.count(),
          );
        }

        if (route === 'resolve') {
          const body = parsedBody as Record<string, unknown>;
          if (!engine.resolve) return problem('unsupported', 501);
          if (manifest.schema_version !== 'ddk-search-graph-v2') return problem('missing', 404);
          const exists = (manifest.planes.exactKeys ?? []).some(
            (table) => table.dataset === body.dataset,
          );
          if (!exists) return problem('missing', 404);
          return sayWithinBudget(
            await engine.resolve(counted.bucket, manifest, body, workerCtx),
            route,
            body,
            subrequestBudget,
            counted.count(),
          );
        }

        if (route === 'graph_neighbors' || route === 'graph_paths') {
          const body = parsedBody as Record<string, unknown>;
          const query = route === 'graph_neighbors' ? engine.graphNeighbors : engine.graphPaths;
          if (!query) return problem('unsupported', 501);
          if (manifest.schema_version !== 'ddk-search-graph-v2' || !manifest.planes.graph) {
            return problem('missing', 404);
          }
          // Only the worker sees the pinned manifest when a site registers just a URL.
          if (body.fsgxPolicy === undefined && hasGraphExtMeta(manifest.planes.graph)) {
            body.fsgxPolicy = defaultGraphPolicy;
          }
          return sayWithinBudget(
            await query.call(engine, counted.bucket, manifest, body, workerCtx),
            route,
            body,
            subrequestBudget,
            counted.count(),
          );
        }

        return problem('missing', 404);
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          (error as { status?: unknown }).status === 403 &&
          ((error as { code?: unknown }).code === 'disclosure_refused' ||
            (error as { code?: unknown }).code === 'enclave_private')
        ) {
          return say({ problem: 'unsupported', code: 'disclosure_refused' }, 403);
        }
        const mapped = problemFromError(error);
        if (mapped) return problem(mapped);
        console.error('search graph worker failed', error instanceof Error ? error.message : error);
        return problem('broken', 503);
      }
    },
  };
}

/** Backward-compatible entry point accepting either a legacy search function or a v2 engine object. */
export const rowSearchWorker = searchGraphWorker;
