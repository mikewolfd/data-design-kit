/** Clients for exact secondary-key resolution and bounded CSR graph traversal via the index Worker. */
import {
  graphAnalytics,
  analyticsBody,
  publicGraphResult,
  validAnalytics,
  type GraphCapability,
} from '../lib/graph-analytics';
import { extractCoverageCandorResponseFields, isNonPublicAudience } from '../lib/search-params';
import { isObject } from '../domain/exact';
import type {
  CatalogSnapshot,
  GraphDirection,
  GraphNodeRefInput,
  KeyEncoding,
} from '../domain/types';
import type {
  CloudflareServiceFetcherLike,
  ExactResolvePort,
  ExactResolveRequestInput,
  GraphNeighborsRequestInput,
  GraphPathsRequestInput,
  GraphQueryPort,
} from './ports';
import { fetchIndex } from './index-fetch';
import { datasetKeyColumns, IndexPins, linkIsHidden } from './index-match';
import { findDatasetByAliasOrId } from './read-binding';
import { disclosedDatasetColumns } from './read-disclosure';
import {
  defaultGraphPolicy,
  graphRequestFields,
  validGraphClocks,
  validEdgeTypeLimit,
  withGraphClockDefaults,
  fsgxPolicySchema,
  isFsgxPolicy,
  isGraphEdgeIds,
} from '../lib/graph-policy';
import { readCatalogIndexOffers, type ExactKeyIndexOffer } from '../lib/offers';
import { plainTitle } from '../lib/screens/names';
import type { RowExactKeyMetadata, RowGraphMetadata } from '../lib/screens/row-source';
import { resolveWorkerCatalogUrl, WORKER_ERROR_REASONS, workerReply } from './row-search';
import { fail, LIMITS } from './shared';

const KEY_ENCODINGS = new Set<KeyEncoding>(['raw', 'at', 'hex', 'colon']);
const GRAPH_DIRECTIONS = new Set<GraphDirection>(['out', 'in', 'both']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const isKeyPart = (value: unknown): value is string | number =>
  (typeof value === 'string' && value.length > 0) ||
  (typeof value === 'number' && Number.isSafeInteger(value));

const isKeyArray = (value: unknown): value is (string | number)[] =>
  Array.isArray(value) && value.length <= 16 && value.every(isKeyPart);

const isStringArray = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= max &&
  value.every((item) => typeof item === 'string' && item.length > 0);

function broken(): never {
  return fail(...WORKER_ERROR_REASONS.broken);
}
function interrupted(): never {
  return fail(...WORKER_ERROR_REASONS.interrupted);
}

interface WorkerTransportOptions {
  service?: CloudflareServiceFetcherLike;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

async function postWorkerJson(
  transport: {
    service?: CloudflareServiceFetcherLike;
    fetchImpl: typeof fetch;
  },
  url: string,
  payload: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  catalogSha256?: string,
): Promise<unknown> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (typeof catalogSha256 === 'string' && SHA256_HEX_RE.test(catalogSha256)) {
    headers['x-ddk-catalog-sha256'] = catalogSha256;
  }
  const init: RequestInit = {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  };
  let reply: Awaited<ReturnType<typeof fetchIndex>>;
  try {
    reply = await fetchIndex(
      (input, options) =>
        transport.service
          ? transport.service.fetch(input, options)
          : transport.fetchImpl(input, options),
      url,
      init,
      signal,
      timeoutMs,
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'TimeoutError') return interrupted();
    return broken();
  }
  return workerReply(reply);
}

function isDisclosedLocalDataset(
  snapshot: CatalogSnapshot,
  datasetRef: string,
  requiredColumns: readonly string[] = [],
): { alias: string; id: string; disclosed: ReadonlySet<string> | undefined } | undefined {
  const dataset = findDatasetByAliasOrId(snapshot, datasetRef);
  if (!dataset) return undefined;
  const disclosed = disclosedDatasetColumns(snapshot, dataset.id, true);
  if (!disclosed) return { alias: dataset.alias, id: dataset.id, disclosed: undefined };
  if (disclosed.size === 0) return undefined;
  const keyCols = datasetKeyColumns(snapshot, dataset);
  if (keyCols.some((col) => !disclosed.has(col))) return undefined;
  if (requiredColumns.some((col) => !disclosed.has(col))) return undefined;
  return { alias: dataset.alias, id: dataset.id, disclosed };
}

/** Disclosed dataset labels, primary-key columns, and relationship labels for the 6-hop row path finder UI. */
export function disclosedGraphMetadata(snapshot: CatalogSnapshot): RowGraphMetadata {
  const datasets: RowGraphMetadata['datasets'] = {};
  const disclosedIds = new Set<string>();
  for (const dataset of snapshot.catalog.datasets) {
    if (!isDisclosedLocalDataset(snapshot, dataset.id)) continue;
    disclosedIds.add(dataset.id);
    disclosedIds.add(dataset.alias);
    const keys = datasetKeyColumns(snapshot, dataset);
    if (!keys.length) continue;
    datasets[dataset.alias] = {
      title: plainTitle(snapshot, dataset).title,
      keys,
    };
  }
  const edges: Record<string, string> = {};
  for (const rel of snapshot.catalog.relationships) {
    if (!disclosedIds.has(rel.source.dataset)) continue;
    if (
      !('external' in rel.target && rel.target.external) &&
      (!rel.target.dataset || !disclosedIds.has(rel.target.dataset))
    )
      continue;
    /* What follows a semicolon is a note for people who work with the data, such as "null is allowed". */
    const meaning = rel.meaning?.split(';')[0]!.trim();
    if (meaning && meaning.length <= 64) {
      edges[rel.id] = meaning.replace(/\.$/, '');
    }
  }
  return {
    catalogSha256: snapshot.identity?.catalogSha256,
    maxHops: LIMITS.graphMaxHops,
    datasets,
    edges,
  };
}

/** Disclosed secondary-key lookup indexes safe to advertise on the Follow screen for `/api/resolve`. */
export function disclosedExactKeyMetadata(
  snapshot: CatalogSnapshot,
  offer?: ExactKeyIndexOffer,
): RowExactKeyMetadata {
  const effective = offer ?? readCatalogIndexOffers(snapshot.catalog, snapshot.id).exactKeyIndex;
  const datasets: RowExactKeyMetadata['datasets'] = {};
  if (!effective) return { datasets };
  for (const table of effective.tables) {
    const dataset = findDatasetByAliasOrId(snapshot, table.dataset);
    if (!dataset) continue;
    const disclosed = disclosedDatasetColumns(snapshot, dataset.id, true);
    if (disclosed && disclosed.size === 0) continue;
    const keyCols = datasetKeyColumns(snapshot, dataset);
    if (disclosed && keyCols.some((col) => !disclosed.has(col))) continue;
    const safeIndexes = table.lookupIndexes
      .filter(
        (idx) =>
          idx.fields.length > 0 && (!disclosed || idx.fields.every((col) => disclosed.has(col))),
      )
      .map((idx) => ({ name: idx.name, fields: [...idx.fields] }));
    if (!safeIndexes.length) continue;
    datasets[dataset.alias] = {
      title: plainTitle(snapshot, dataset).title,
      lookupIndexes: safeIndexes,
    };
  }
  return { datasets };
}

function validateNodeRef(
  snapshot: CatalogSnapshot,
  node: GraphNodeRefInput | undefined,
  label: string,
): { dataset: string; key: (string | number)[] } {
  if (!isObject(node) || typeof node.dataset !== 'string' || !node.dataset.trim()) {
    fail('invalid_search_request', `${label} requires a non-empty dataset.`);
  }
  if (!Array.isArray(node.key) || !node.key.length || !isKeyArray(node.key)) {
    fail(
      'invalid_search_request',
      `${label}.key must be a non-empty array of strings or integers.`,
    );
  }
  const dataset = findDatasetByAliasOrId(snapshot, node.dataset.trim());
  if (!dataset) fail(...WORKER_ERROR_REASONS.missing);
  const disclosed = isDisclosedLocalDataset(snapshot, dataset.id);
  if (!disclosed) {
    fail('disclosure_refused', `${label} dataset or its key fields are withheld.`, 403);
  }
  return { dataset: dataset.alias, key: node.key };
}

function validateGraphOptions(
  action: keyof typeof graphRequestFields,
  options: GraphNeighborsRequestInput | GraphPathsRequestInput,
  snapshot: CatalogSnapshot,
  targetBase: string,
) {
  if (
    Object.keys(options).some((key) => key !== 'catalogId' && !graphRequestFields[action].has(key))
  ) {
    fail('invalid_search_request', 'Unknown graph field. Put traversal filters inside fsgxPolicy.');
  }
  const direction: GraphDirection = options.direction ?? 'both';
  if (!GRAPH_DIRECTIONS.has(direction)) {
    fail('invalid_search_request', 'direction must be "out", "in", or "both".');
  }
  if (options.edgeIds !== undefined && !isGraphEdgeIds(options.edgeIds)) {
    fail('invalid_search_request', 'edgeIds must be an array of up to 64 non-empty strings.');
  }
  let { fsgxPolicy } = options;
  if (fsgxPolicy !== undefined && !isFsgxPolicy(fsgxPolicy)) {
    fail('invalid_search_request', 'Check the fields and values in fsgxPolicy.');
  }
  if (!validGraphClocks(options))
    fail(
      'invalid_search_request',
      'Check asOf, observed, asOfYear and currentOnly for conflicting or invalid values.',
      400,
    );
  const limit = options.limit ?? (action === 'paths' ? 10 : 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.graphMaxNeighbors) {
    fail(
      'invalid_search_request',
      `limit must be an integer from 1 to ${LIMITS.graphMaxNeighbors}.`,
    );
  }
  if (fsgxPolicy === undefined) {
    const offer = readCatalogIndexOffers(snapshot.catalog, snapshot.id).graphIndex;
    if (snapshot.graphIndexHasExtMeta || (offer?.hasExtMeta && offer.url === targetBase)) {
      fsgxPolicy = defaultGraphPolicy;
    }
  }
  return withGraphClockDefaults({
    direction,
    limit,
    ...(options.edgeIds !== undefined ? { edgeIds: options.edgeIds } : {}),
    ...(fsgxPolicy !== undefined ? { fsgxPolicy } : {}),
    ...(options.asOf !== undefined ? { asOf: options.asOf as [number, number] } : {}),
    ...(options.observed !== undefined ? { observed: options.observed as number } : {}),
    ...(options.currentOnly !== undefined ? { currentOnly: options.currentOnly } : {}),
    ...(options.asOfYear !== undefined ? { asOfYear: options.asOfYear } : {}),
  });
}

/* Said in words, because an assistant reads an empty list as "not connected", whatever `unread` says. */
const stoppedWithoutPath =
  'The search stopped early because there were too many links to check them all. It found no path, but one may exist, so never say that these rows are not connected. To check, use catalog_query to look for a row that both link to, such as a shared committee.';
const otherPathsMayExist =
  'The search stopped early because there were too many links to check them all. Other paths may exist, even shorter ones, so never call these all the paths or the shortest.';
const moreLinksMayExist =
  'The search stopped before it had read every link of this row, so more may exist. Never count these or call them all.';

export class ExactResolveClient implements ExactResolvePort {
  private readonly service?: CloudflareServiceFetcherLike;
  private readonly baseUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pins: IndexPins;

  constructor(options: WorkerTransportOptions = {}) {
    this.service = options.service;
    this.baseUrl = options.baseUrl?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.pins = new IndexPins((url, init) =>
      this.service ? this.service.fetch(url, init) : this.fetchImpl(url, init),
    );
  }

  isConfigured(): boolean {
    return Boolean(this.service || this.baseUrl);
  }

  supportsCatalog(snapshot: CatalogSnapshot): boolean {
    return Boolean(resolveWorkerCatalogUrl(snapshot.exactKeyUrl, this.baseUrl, snapshot.id));
  }

  async resolve(
    request: ExactResolveRequestInput,
    options?: { snapshot: CatalogSnapshot; audience?: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const snapshot = options?.snapshot;
    if (!snapshot)
      fail('invalid_search_request', 'Catalog snapshot is required for exact resolve.');
    const targetBase = resolveWorkerCatalogUrl(snapshot.exactKeyUrl, this.baseUrl, snapshot.id);
    if (!targetBase) {
      fail('search_not_supported', 'Exact-key resolution is not configured for this catalog.', 501);
    }

    const datasetRef = typeof request.dataset === 'string' ? request.dataset.trim() : '';
    if (!datasetRef) fail('invalid_search_request', 'resolve requires a non-empty dataset.');
    const dataset = findDatasetByAliasOrId(snapshot, datasetRef);
    if (!dataset) fail(...WORKER_ERROR_REASONS.missing);

    if (
      request.indexName !== undefined &&
      (typeof request.indexName !== 'string' || !request.indexName.trim())
    ) {
      fail('invalid_search_request', 'indexName must be a non-empty string.');
    }
    const indexName = typeof request.indexName === 'string' ? request.indexName.trim() : undefined;
    if (
      request.fields !== undefined &&
      (!Array.isArray(request.fields) ||
        request.fields.length === 0 ||
        !isStringArray(request.fields, 16))
    ) {
      fail('invalid_search_request', 'fields must be a non-empty array of up to 16 field names.');
    }
    const fields = request.fields;
    if (!indexName && !fields) {
      fail('invalid_search_request', 'resolve requires indexName or fields.');
    }

    const keyValid =
      isKeyPart(request.key) ||
      (Array.isArray(request.key) && request.key.length > 0 && isKeyArray(request.key));
    if (!keyValid) {
      fail(
        'invalid_search_request',
        'key must be a non-empty string, safe integer, or array of key parts.',
      );
    }
    if (request.keyEncoding !== undefined && !KEY_ENCODINGS.has(request.keyEncoding)) {
      fail('invalid_search_request', 'keyEncoding must be "raw", "at", "hex", or "colon".');
    }
    const limit = request.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.exactResolveMaxMatches) {
      fail(
        'invalid_search_request',
        `limit must be an integer from 1 to ${LIMITS.exactResolveMaxMatches}.`,
      );
    }

    const disclosed = disclosedDatasetColumns(snapshot, dataset.id, true);
    if (disclosed && disclosed.size === 0) {
      fail('disclosure_refused', 'No columns of this dataset are disclosed.', 403);
    }
    if (fields && disclosed && fields.some((col) => !disclosed.has(col))) {
      fail('disclosure_refused', 'Lookup field is withheld from this catalog view.', 403);
    }

    const raw = await this.pins.ask(
      targetBase,
      snapshot,
      { plane: 'exactKeys', dataset: dataset.alias },
      (pin) =>
        postWorkerJson(
          { service: this.service, fetchImpl: this.fetchImpl },
          `${targetBase}/resolve`,
          {
            dataset: dataset.alias,
            ...(indexName ? { indexName } : {}),
            ...(fields ? { fields } : {}),
            key: request.key,
            ...(request.keyEncoding ? { keyEncoding: request.keyEncoding } : {}),
            limit,
          },
          LIMITS.exactResolveMs,
          options?.signal,
          pin,
        ),
      options?.signal,
    );

    if (
      !isObject(raw) ||
      raw.catalog !== snapshot.catalog.id ||
      !Array.isArray(raw.tables) ||
      !Array.isArray(raw.matches)
    ) {
      broken();
    }

    type ValidTable = {
      dataset: string;
      datasetId: string;
      key: string[];
      lookupIndexes: Array<{ name?: string; fields?: string[]; [key: string]: unknown }>;
      statusField?: string;
      successorField?: string;
      payloadFields?: string[];
      [key: string]: unknown;
    };

    const allowedTables = new Map<
      string,
      {
        table: ValidTable;
        rawTable: Record<string, unknown>;
        disclosed: ReadonlySet<string> | undefined;
      }
    >();
    const skippedTables: Array<{ dataset: string; reason: string }> = [];
    const safeTables: Record<string, unknown>[] = [];

    for (const rawTable of raw.tables) {
      if (
        !isObject(rawTable) ||
        typeof rawTable.dataset !== 'string' ||
        typeof rawTable.datasetId !== 'string' ||
        !Array.isArray(rawTable.key) ||
        !rawTable.key.every((col) => typeof col === 'string')
      ) {
        broken();
      }
      const matchDs = snapshot.catalog.datasets.find(
        (entry) => entry.id === rawTable.datasetId && entry.alias === rawTable.dataset,
      );
      if (!matchDs) {
        skippedTables.push({ dataset: rawTable.dataset, reason: 'hidden_columns' });
        continue;
      }
      const tableDisclosed = disclosedDatasetColumns(snapshot, matchDs.id, true);
      if (tableDisclosed && tableDisclosed.size === 0) {
        skippedTables.push({ dataset: rawTable.dataset, reason: 'hidden_columns' });
        continue;
      }
      if (
        tableDisclosed &&
        rawTable.key.length > 0 &&
        rawTable.key.some((col) => !tableDisclosed.has(col))
      ) {
        skippedTables.push({ dataset: rawTable.dataset, reason: 'hidden_columns' });
        continue;
      }
      if (tableDisclosed && fields && fields.some((col) => !tableDisclosed.has(col))) {
        skippedTables.push({ dataset: rawTable.dataset, reason: 'hidden_columns' });
        continue;
      }

      const rawLookupIndexes = Array.isArray(rawTable.lookupIndexes)
        ? (rawTable.lookupIndexes as Array<{
            name?: string;
            fields?: string[];
            [key: string]: unknown;
          }>)
        : [];
      if (tableDisclosed && indexName) {
        const activeLookup = rawLookupIndexes.find((idx) => idx.name === indexName);
        if (
          !activeLookup ||
          !Array.isArray(activeLookup.fields) ||
          activeLookup.fields.length === 0 ||
          activeLookup.fields.some((col) => typeof col !== 'string' || !tableDisclosed.has(col))
        ) {
          skippedTables.push({ dataset: rawTable.dataset, reason: 'hidden_columns' });
          continue;
        }
      }

      const safeLookupIndexes = tableDisclosed
        ? rawLookupIndexes.filter(
            (idx) =>
              Array.isArray(idx.fields) &&
              idx.fields.length > 0 &&
              idx.fields.every((col) => typeof col === 'string' && tableDisclosed.has(col)),
          )
        : rawLookupIndexes;
      const statusField =
        typeof rawTable.statusField === 'string' &&
        (!tableDisclosed || tableDisclosed.has(rawTable.statusField))
          ? rawTable.statusField
          : undefined;
      const successorField =
        typeof rawTable.successorField === 'string' &&
        (!tableDisclosed || tableDisclosed.has(rawTable.successorField))
          ? rawTable.successorField
          : undefined;

      const {
        statusField: _omitStatus,
        successorField: _omitSuccessor,
        lookupIndexes: _omitIndexes,
        payloadFields: rawPayloadFields,
        ...restTable
      } = rawTable;

      const tableRecord: ValidTable = {
        ...restTable,
        dataset: rawTable.dataset,
        datasetId: rawTable.datasetId,
        key: rawTable.key,
        lookupIndexes: safeLookupIndexes,
        ...(statusField ? { statusField } : {}),
        ...(successorField ? { successorField } : {}),
        ...(Array.isArray(rawPayloadFields)
          ? {
              payloadFields: tableDisclosed
                ? rawPayloadFields.filter(
                    (col): col is string => typeof col === 'string' && tableDisclosed.has(col),
                  )
                : rawPayloadFields,
            }
          : {}),
      };
      allowedTables.set(rawTable.dataset, {
        table: tableRecord,
        rawTable,
        disclosed: tableDisclosed,
      });
      safeTables.push(tableRecord);
    }

    const safeMatches: Record<string, unknown>[] = [];
    for (const rawMatch of raw.matches) {
      if (!isObject(rawMatch) || typeof rawMatch.dataset !== 'string') broken();
      const entry = allowedTables.get(rawMatch.dataset);
      if (!entry) continue;
      const { table, rawTable, disclosed: tableDisclosed } = entry;

      const pk = rawMatch.primaryKey;
      if (pk !== null && pk !== undefined) {
        if (!isKeyArray(pk) || pk.length !== table.key.length) broken();
      }
      const matchedKey = rawMatch.matchedKey;
      if (matchedKey !== undefined && !isKeyPart(matchedKey) && !isKeyArray(matchedKey)) {
        broken();
      }

      const rawPayload = isObject(rawMatch.payload) ? rawMatch.payload : undefined;
      const guardedVisibility = exactTableRequiresVisibilityRankZero(
        snapshot,
        rawMatch.dataset,
        rawTable,
      );
      if (!exactMatchPassesVisibilityRankZero(rawMatch, rawPayload, guardedVisibility)) {
        continue;
      }
      const safePayload = rawPayload
        ? Object.fromEntries(
            Object.entries(rawPayload).filter(
              ([col]) => !tableDisclosed || tableDisclosed.has(col),
            ),
          )
        : undefined;

      const showStatus =
        !tableDisclosed || Boolean(table.statusField && tableDisclosed.has(table.statusField));
      const showSuccessor =
        !tableDisclosed ||
        Boolean(table.successorField && tableDisclosed.has(table.successorField));

      const safeMatch: Record<string, unknown> = {
        dataset: rawMatch.dataset,
        primaryKey: pk ?? null,
        ...(matchedKey !== undefined ? { matchedKey } : {}),
        ...(typeof rawMatch.keyKind === 'string' ? { keyKind: rawMatch.keyKind } : {}),
        ...(typeof rawMatch.exactMatchKind === 'string'
          ? { exactMatchKind: rawMatch.exactMatchKind }
          : {}),
        ...(showStatus && typeof rawMatch.recordStatus === 'string'
          ? { recordStatus: rawMatch.recordStatus }
          : {}),
        ...(typeof rawMatch.ambiguous === 'boolean' ? { ambiguous: rawMatch.ambiguous } : {}),
        ...(showSuccessor && rawMatch.successorKey !== undefined
          ? { successorKey: rawMatch.successorKey }
          : {}),
        ...(safePayload ? { payload: safePayload } : {}),
        ...(Array.isArray(pk) && table.key.length > 0 && pk.length === table.key.length
          ? {
              locator: {
                catalogId: snapshot.id,
                catalogTitle: snapshot.title,
                dataset: rawMatch.dataset,
                datasetId: table.datasetId,
                primaryKey: Object.fromEntries(table.key.map((col, idx) => [col, pk[idx]!])),
                versionId: typeof table.versionId === 'string' ? table.versionId : null,
              },
            }
          : {}),
      };
      safeMatches.push(safeMatch);
      if (safeMatches.length >= limit) break;
    }

    return {
      schema_version:
        typeof raw.schema_version === 'string' ? raw.schema_version : 'ddk-search-graph-v2',
      catalog: snapshot.catalog.id,
      tables: safeTables,
      matches: safeMatches,
      more: Boolean(raw.more),
      unread: Boolean(raw.unread),
      ...(isObject(raw.rangeGets) ? { rangeGets: raw.rangeGets } : {}),
      ...(skippedTables.length ? { skippedTables } : {}),
    };
  }
}

const VISIBILITY_RANK_FIELD = 'visibility_rank';

function isVisibilityRankZero(value: unknown): boolean {
  return value === 0 || value === '0';
}

function hasExactVisibilityGuard(table: unknown): boolean {
  if (!isObject(table)) return false;
  if (
    isObject(table.suggestFilters) &&
    Object.hasOwn(table.suggestFilters, VISIBILITY_RANK_FIELD)
  ) {
    return true;
  }
  for (const key of ['payloadFields', 'metadataFields', 'facets'] as const) {
    const cols = table[key];
    if (Array.isArray(cols) && cols.includes(VISIBILITY_RANK_FIELD)) return true;
  }
  return false;
}

function exactTableRequiresVisibilityRankZero(
  snapshot: CatalogSnapshot,
  datasetAlias: string,
  rawTable: Record<string, unknown>,
): boolean {
  if (hasExactVisibilityGuard(rawTable)) return true;
  const offers = readCatalogIndexOffers(snapshot.catalog, snapshot.id);
  if (
    hasExactVisibilityGuard(
      offers.exactKeyIndex?.tables?.find((t) => t.dataset === datasetAlias),
    ) ||
    hasExactVisibilityGuard(offers.rowSearch?.tables?.find((t) => t.dataset === datasetAlias))
  ) {
    return true;
  }
  const props = snapshot.definitions?.[datasetAlias]?.properties;
  return Boolean(props?.some((prop) => prop.name === VISIBILITY_RANK_FIELD));
}

function exactMatchPassesVisibilityRankZero(
  rawMatch: Record<string, unknown>,
  rawPayload: Record<string, unknown> | undefined,
  guarded: boolean,
): boolean {
  const candidates: unknown[] = [];
  if (Object.hasOwn(rawMatch, VISIBILITY_RANK_FIELD)) {
    candidates.push(rawMatch[VISIBILITY_RANK_FIELD]);
  }
  if (rawPayload && Object.hasOwn(rawPayload, VISIBILITY_RANK_FIELD)) {
    candidates.push(rawPayload[VISIBILITY_RANK_FIELD]);
  }
  if (isObject(rawMatch.metadata) && Object.hasOwn(rawMatch.metadata, VISIBILITY_RANK_FIELD)) {
    candidates.push(rawMatch.metadata[VISIBILITY_RANK_FIELD]);
  }
  if (candidates.length === 0) return !guarded;
  return candidates.every(isVisibilityRankZero);
}

/** Public hub labels or byte codes only. Never spread a worker node or its private fields. */
function hubClasses(record: Record<string, unknown>) {
  const result: Record<string, string | number> = {};
  for (const key of ['hubClass', 'sourceHubClass', 'targetHubClass']) {
    const value = record[key];
    if (
      (typeof value === 'string' && value.length > 0) ||
      (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255)
    ) {
      result[key] = value;
    }
  }
  return result;
}

// Only an engine acknowledgement establishes enforcement. Never infer it from request defaults.
function policyEvidence(raw: Record<string, unknown>) {
  const metadata = isObject(raw.metadata) ? raw.metadata : {};
  const policy = metadata.fsgxPolicy ?? raw.fsgxPolicy;
  const enforced = isObject(policy)
    ? policy.enforced
    : (metadata.fsgxPolicyEnforced ?? raw.fsgxPolicyEnforced);
  if (typeof enforced !== 'boolean') return {};
  const projected = Object.fromEntries(
    Object.entries(isObject(policy) ? policy : {}).filter(
      ([key, value]) => Object.hasOwn(fsgxPolicySchema.properties, key) && value != null,
    ),
  );
  return { metadata: { fsgxPolicy: { enforced, ...(isFsgxPolicy(projected) ? projected : {}) } } };
}

function graphTelemetry(raw: Record<string, unknown>) {
  const counts = (record: Record<string, unknown>) => {
    const result: Record<string, number> = {};
    for (const key of ['conduitSkips', 'skippedConduits', 'conduitsSkipped']) {
      const count = record[key];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
        result[key] = count;
    }
    return result;
  };
  const telemetry = isObject(raw.telemetry)
    ? { ...hubClasses(raw.telemetry), ...counts(raw.telemetry) }
    : {};
  return {
    ...policyEvidence(raw),
    ...hubClasses(raw),
    ...counts(raw),
    ...(Object.keys(telemetry).length ? { telemetry } : {}),
    ...(isObject(raw.rangeGets) ? { rangeGets: raw.rangeGets } : {}),
  };
}

export class GraphQueryClient implements GraphQueryPort {
  private readonly service?: CloudflareServiceFetcherLike;
  private readonly baseUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pins: IndexPins;

  constructor(options: WorkerTransportOptions = {}) {
    this.service = options.service;
    this.baseUrl = options.baseUrl?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.pins = new IndexPins((url, init) =>
      this.service ? this.service.fetch(url, init) : this.fetchImpl(url, init),
    );
  }

  isConfigured(): boolean {
    return Boolean(this.service || this.baseUrl);
  }

  supportsCatalog(snapshot: CatalogSnapshot): boolean {
    return Boolean(resolveWorkerCatalogUrl(snapshot.graphIndexUrl, this.baseUrl, snapshot.id));
  }

  private labelColumns(snapshot: CatalogSnapshot, url: string) {
    const { graphIndex } = readCatalogIndexOffers(snapshot.catalog, snapshot.id);
    const declared = new Map<string, string>();
    if (graphIndex?.url === url)
      for (const node of graphIndex.nodeTables)
        if (!node.external && node.label) declared.set(node.dataset, node.label);
    return declared;
  }

  private checkTarget(
    snapshot: CatalogSnapshot,
    target: unknown,
    labelColumns: ReadonlyMap<string, string>,
  ): Record<string, unknown> | undefined {
    if (
      !isObject(target) ||
      typeof target.dataset !== 'string' ||
      !Array.isArray(target.key) ||
      target.key.length === 0 ||
      !isKeyArray(target.key)
    ) {
      broken();
    }
    if (target.external === true) {
      return {
        dataset: target.dataset,
        key: target.key,
        external: true,
        ...hubClasses(target),
        ...(typeof target.externalCatalog === 'string'
          ? { externalCatalog: target.externalCatalog }
          : {}),
      };
    }
    const disclosed = isDisclosedLocalDataset(snapshot, target.dataset);
    if (!disclosed) return undefined;
    const column = labelColumns.get(disclosed.alias);
    const label = typeof target.label === 'string' ? target.label.trim() : '';
    const canLabel =
      snapshot.audience === 'public' &&
      typeof column === 'string' &&
      disclosed.disclosed?.has(column);
    return {
      dataset: disclosed.alias,
      ...(canLabel && label ? { label: Array.from(label).slice(0, 120).join('').trimEnd() } : {}),
      key: target.key,
      external: false,
      ...hubClasses(target),
    };
  }

  private checkHop(
    snapshot: CatalogSnapshot,
    hop: unknown,
    labelColumns: ReadonlyMap<string, string>,
  ): Record<string, unknown> | undefined {
    if (
      !isObject(hop) ||
      typeof hop.edgeId !== 'string' ||
      typeof hop.direction !== 'string' ||
      !GRAPH_DIRECTIONS.has(hop.direction as GraphDirection)
    ) {
      broken();
    }
    const safeTarget = this.checkTarget(snapshot, hop.target, labelColumns);
    if (!safeTarget || linkIsHidden(snapshot, hop.edgeId)) return undefined;
    return {
      edgeId: hop.edgeId,
      direction: hop.direction,
      target: safeTarget,
      ...hubClasses(hop),
      ...(isObject(hop.edgeState) ? { edgeState: hop.edgeState } : {}),
      /* The index writes year 0 for a link with no known start. */
      ...(hop.startYear === null || Number.isInteger(hop.startYear)
        ? { startYear: hop.startYear === 0 ? null : hop.startYear }
        : {}),
      ...(hop.endYear === null || Number.isInteger(hop.endYear) ? { endYear: hop.endYear } : {}),
      ...(typeof hop.weight === 'number' && Number.isFinite(hop.weight)
        ? { weight: hop.weight }
        : {}),
    };
  }

  async analytics(
    capability: GraphCapability,
    body: Record<string, unknown>,
    {
      snapshot,
      audience,
      signal,
    }: { snapshot: CatalogSnapshot; audience?: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const tool = graphAnalytics.find((t) => t.capability === capability);
    const base = resolveWorkerCatalogUrl(snapshot.graphIndexUrl, this.baseUrl, snapshot.id);
    if (!tool || !base) fail('search_not_supported', 'This graph query is unavailable.', 501);
    if (
      snapshot.audience !== 'public' ||
      (audience !== undefined && audience !== 'public') ||
      isNonPublicAudience(body)
    )
      fail('disclosure_refused', 'Graph access refused.', 403);
    if (!validAnalytics(tool, body))
      fail('invalid_search_request', 'Check graph query arguments.', 400);
    const pin = snapshot.identity.catalogSha256;
    if (!SHA256_HEX_RE.test(pin)) broken();
    // A numeric ID cannot be remapped across catalog releases. Check the exact pin twice.
    let reply;
    try {
      reply = await fetchIndex(
        (url, init) => (this.service ? this.service.fetch(url, init) : this.fetchImpl(url, init)),
        base + '/capabilities?tables=1',
        { method: 'GET', headers: { 'x-ddk-catalog-sha256': pin } },
        signal,
        LIMITS.graphQueryMs,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'TimeoutError') interrupted();
      broken();
    }
    if ([404, 405].includes(reply.response.status))
      fail('search_not_supported', 'Graph capabilities unavailable.', 501);
    const caps = workerReply(reply);
    if (
      !isObject(caps) ||
      caps.schema_version !== 'ddk-search-graph-v2' ||
      !Array.isArray(caps.capabilities) ||
      !caps.capabilities.includes(capability)
    )
      fail('search_not_supported', 'The index does not support this graph query.', 501);
    if (caps.catalog !== snapshot.catalog.id || caps.catalogSha256 !== pin)
      fail('catalog_mismatch', 'Reopen this graph.', 409);
    const graph = isObject(caps.tables) ? caps.tables.graph : undefined;
    // Aggregate counts can reveal a hidden relationship even if no node IDs are returned.
    if (
      isNonPublicAudience(caps, 32) ||
      !isObject(graph) ||
      !Array.isArray(graph.nodeTables) ||
      !graph.nodeTables.length ||
      !graph.nodeTables.every(
        (node) =>
          isObject(node) &&
          (node.external === true ||
            (typeof node.datasetId === 'string' &&
              typeof node.dataset === 'string' &&
              isStringArray(node.key, 16) &&
              node.key.length > 0 &&
              isStringArray(node.edgeColumns ?? [], 256) &&
              isDisclosedLocalDataset(snapshot, node.dataset, [
                ...node.key,
                ...((node.edgeColumns ?? []) as string[]),
              ])?.id === node.datasetId)),
      ) ||
      !Array.isArray(graph.edgeTypes) ||
      !graph.edgeTypes.every(
        (edge) => isObject(edge) && typeof edge.id === 'string' && !linkIsHidden(snapshot, edge.id),
      )
    )
      fail('disclosure_refused', 'The complete graph is not disclosed for this query.', 403);
    const requestBody =
      capability === 'graph_hodge_cut' && body.mode === 'subgraph'
        ? await this.buildHodgeSubgraphBody(body, { snapshot, audience, signal })
        : analyticsBody(tool, body);
    const raw = await postWorkerJson(
      { service: this.service, fetchImpl: this.fetchImpl },
      base + '/graph/' + tool.path,
      requestBody,
      LIMITS.graphQueryMs,
      signal,
      pin,
    );
    if (!isObject(raw) || (raw.catalog !== undefined && raw.catalog !== snapshot.catalog.id))
      broken();
    if (isNonPublicAudience(raw)) fail('disclosure_refused', 'Graph result refused.', 403);
    const result = publicGraphResult(capability, raw);
    if (!result) broken();
    return { catalog: snapshot.catalog.id, catalogSha256: pin, ...result };
  }

  private async buildHodgeSubgraphBody(
    body: Record<string, unknown>,
    options: { snapshot: CatalogSnapshot; audience?: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const MAX_NODES = 4096;
    const MAX_EDGES = 32768;
    const MAX_SUBGRAPH_EXPANSIONS = 32;
    const SUBGRAPH_CONCURRENCY = 4;
    const rawRefs = body.nodeRefs as GraphNodeRefInput[];
    const maxHops = body.maxHops === 2 ? 2 : 1;
    const edgeIds = Array.isArray(body.edgeIds) ? (body.edgeIds as string[]) : undefined;
    const refKey = (ref: { dataset: string; key: readonly (string | number)[] }) =>
      JSON.stringify([ref.dataset, ref.key]);
    const nodeIndex = new Map<string, number>();
    const frontier: Array<{ ref: GraphNodeRefInput; depth: number }> = [];
    for (const rawRef of rawRefs) {
      const checked = validateNodeRef(options.snapshot, rawRef, 'nodeRefs');
      const k = refKey(checked);
      if (!nodeIndex.has(k) && nodeIndex.size < MAX_NODES) {
        nodeIndex.set(k, nodeIndex.size);
        frontier.push({ ref: checked, depth: 0 });
      }
    }
    const seenEdges = new Set<string>();
    const directedEdges: Array<{
      src: number;
      dst: number;
      weight_q16: number;
      is_conflict: boolean;
    }> = [];
    let cursor = 0;
    let expansions = 0;
    while (
      cursor < frontier.length &&
      directedEdges.length < MAX_EDGES &&
      expansions < MAX_SUBGRAPH_EXPANSIONS
    ) {
      options.signal?.throwIfAborted();
      const batchSize = Math.min(
        SUBGRAPH_CONCURRENCY,
        MAX_SUBGRAPH_EXPANSIONS - expansions,
        frontier.length - cursor,
      );
      const batch = frontier.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      expansions += batchSize;
      const results = await Promise.all(
        batch.map(async (item) => ({
          item,
          res: await this.neighbors(
            {
              catalogId: options.snapshot.id,
              node: item.ref,
              direction: 'both',
              ...(edgeIds ? { edgeIds } : {}),
              limit: LIMITS.graphMaxNeighbors,
            },
            options,
          ),
        })),
      );
      options.signal?.throwIfAborted();
      for (const { item, res } of results) {
        const srcIdx = nodeIndex.get(refKey(item.ref))!;
        const hops = Array.isArray(res.neighbors) ? res.neighbors : [];
        for (const rawHop of hops) {
          if (!isObject(rawHop) || !isObject(rawHop.target)) continue;
          if (rawHop.target.external === true) continue;
          const tDataset = typeof rawHop.target.dataset === 'string' ? rawHop.target.dataset : '';
          const tKey = Array.isArray(rawHop.target.key)
            ? (rawHop.target.key as (string | number)[])
            : undefined;
          if (!tDataset || !tKey || tKey.length === 0) continue;
          const tk = refKey({ dataset: tDataset, key: tKey });
          let dstIdx = nodeIndex.get(tk);
          if (dstIdx === undefined) {
            if (nodeIndex.size >= MAX_NODES) continue;
            dstIdx = nodeIndex.size;
            nodeIndex.set(tk, dstIdx);
            if (item.depth + 1 < maxHops) {
              frontier.push({ ref: { dataset: tDataset, key: tKey }, depth: item.depth + 1 });
            }
          }
          const [u, v] = rawHop.direction === 'in' ? [dstIdx, srcIdx] : [srcIdx, dstIdx];
          if (u === v) continue;
          const edgeId = typeof rawHop.edgeId === 'string' ? rawHop.edgeId : '';
          const isConflict = isObject(rawHop.edgeState) && rawHop.edgeState.conflict === true;
          const dedupKey = `${edgeId}\0${u}\0${v}`;
          if (seenEdges.has(dedupKey)) continue;
          seenEdges.add(dedupKey);
          const rawWeight =
            typeof rawHop.weight === 'number' && Number.isFinite(rawHop.weight) && rawHop.weight > 0
              ? rawHop.weight
              : 1;
          const weight_q16 = Math.max(1, Math.min(65535, Math.round(rawWeight * 256)));
          directedEdges.push({ src: u, dst: v, weight_q16, is_conflict: isConflict });
          if (directedEdges.length >= MAX_EDGES) break;
        }
        if (directedEdges.length >= MAX_EDGES) break;
      }
    }
    return {
      mode: 'directed',
      nodes: nodeIndex.size,
      edges: directedEdges,
      method: body.method,
      top_k: body.top_k,
    };
  }

  async neighbors(
    request: GraphNeighborsRequestInput,
    options?: { snapshot: CatalogSnapshot; audience?: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const snapshot = options?.snapshot;
    if (!snapshot) fail('invalid_search_request', 'Catalog snapshot is required for graph query.');
    const targetBase = resolveWorkerCatalogUrl(snapshot.graphIndexUrl, this.baseUrl, snapshot.id);
    if (!targetBase) {
      fail('search_not_supported', 'Graph index is not configured for this catalog.', 501);
    }
    const node = validateNodeRef(snapshot, request.node, 'node');
    const common = validateGraphOptions('neighbors', request, snapshot, targetBase);
    if (!validEdgeTypeLimit(request, LIMITS.graphMaxNeighbors))
      fail(
        'invalid_search_request',
        'Use a positive maxPerEdgeType within the neighbor limit and omit cursor.',
        400,
      );
    if (
      request.cursor !== undefined &&
      request.cursor !== null &&
      typeof request.cursor !== 'string'
    ) {
      fail('invalid_search_request', 'cursor must be a string or null.');
    }

    const raw = await this.pins.ask(
      targetBase,
      snapshot,
      { plane: 'graph' },
      (pin) =>
        postWorkerJson(
          { service: this.service, fetchImpl: this.fetchImpl },
          `${targetBase}/graph/neighbors`,
          {
            node,
            ...common,
            ...(request.maxPerEdgeType !== undefined
              ? { maxPerEdgeType: request.maxPerEdgeType }
              : { cursor: request.cursor ?? null }),
          },
          LIMITS.graphQueryMs,
          options?.signal,
          pin,
        ),
      options?.signal,
    );

    if (!isObject(raw) || raw.catalog !== snapshot.catalog.id || !Array.isArray(raw.neighbors)) {
      broken();
    }
    const labels = this.labelColumns(snapshot, targetBase);
    const neighbors: Record<string, unknown>[] = [];
    let filteredCount = 0;
    for (const hop of raw.neighbors) {
      const checked = this.checkHop(snapshot, hop, labels);
      if (!checked) {
        filteredCount++;
        continue;
      }
      if (neighbors.length < common.limit) neighbors.push(checked);
    }

    return {
      schema_version:
        typeof raw.schema_version === 'string' ? raw.schema_version : 'ddk-search-graph-v2',
      catalog: snapshot.catalog.id,
      node,
      neighbors,
      more: Boolean(raw.more),
      unread: Boolean(raw.unread),
      ...(raw.unread ? { note: moreLinksMayExist } : {}),
      nextCursor: typeof raw.nextCursor === 'string' ? raw.nextCursor : null,
      ...(filteredCount > 0 ? { filteredWithheld: filteredCount } : {}),
      ...extractCoverageCandorResponseFields(raw),
      ...graphTelemetry(raw),
    };
  }

  async paths(
    request: GraphPathsRequestInput,
    options?: { snapshot: CatalogSnapshot; audience?: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const snapshot = options?.snapshot;
    if (!snapshot) fail('invalid_search_request', 'Catalog snapshot is required for graph query.');
    const targetBase = resolveWorkerCatalogUrl(snapshot.graphIndexUrl, this.baseUrl, snapshot.id);
    if (!targetBase) {
      fail('search_not_supported', 'Graph index is not configured for this catalog.', 501);
    }
    const start = validateNodeRef(snapshot, request.start, 'start');
    const target =
      request.target !== undefined && request.target !== null
        ? validateNodeRef(snapshot, request.target, 'target')
        : undefined;
    const common = validateGraphOptions('paths', request, snapshot, targetBase);
    const defaultMaxHops = target ? LIMITS.graphMaxHops : 2;
    const maxHops = request.maxHops ?? defaultMaxHops;
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > LIMITS.graphMaxHops) {
      fail(
        'invalid_search_request',
        `maxHops must be an integer from 1 to ${LIMITS.graphMaxHops}.`,
      );
    }
    const { minHops } = request;
    if (minHops !== undefined) {
      if (!Number.isInteger(minHops) || minHops < 1 || minHops > maxHops) {
        fail('invalid_search_request', 'minHops must be an integer from 1 to maxHops.');
      }
      if (minHops > 1 && target) {
        fail(
          'invalid_search_request',
          'minHops can’t be used with target, because that search returns only the shortest paths.',
        );
      }
    }
    let targetDataset: string | undefined;
    if (request.targetDataset !== undefined) {
      if (typeof request.targetDataset !== 'string' || !request.targetDataset.trim()) {
        fail('invalid_search_request', 'targetDataset must be a non-empty string.');
      }
      const trimmed = request.targetDataset.trim();
      const localTarget = findDatasetByAliasOrId(snapshot, trimmed);
      if (localTarget && !isDisclosedLocalDataset(snapshot, localTarget.id)) {
        fail('disclosure_refused', 'targetDataset or its key fields are withheld.', 403);
      }
      targetDataset = localTarget ? localTarget.alias : trimmed;
    }
    if (target && targetDataset && target.dataset !== targetDataset) {
      fail('invalid_search_request', 'target.dataset does not match targetDataset.');
    }

    const raw = await this.pins.ask(
      targetBase,
      snapshot,
      { plane: 'graph' },
      (pin) =>
        postWorkerJson(
          { service: this.service, fetchImpl: this.fetchImpl },
          `${targetBase}/graph/paths`,
          {
            start,
            ...(target ? { target } : {}),
            ...(targetDataset ? { targetDataset } : {}),
            ...common,
            maxHops,
            ...(minHops !== undefined ? { minHops } : {}),
          },
          LIMITS.graphQueryMs,
          options?.signal,
          pin,
        ),
      options?.signal,
    );

    if (!isObject(raw) || raw.catalog !== snapshot.catalog.id || !Array.isArray(raw.paths)) {
      broken();
    }

    const labels = this.labelColumns(snapshot, targetBase);
    const paths: Record<string, unknown>[] = [];
    let filteredCount = 0;
    for (const rawPath of raw.paths) {
      if (!isObject(rawPath) || !Array.isArray(rawPath.hops)) broken();
      if (rawPath.hops.length > maxHops) broken();
      const safeHops: Record<string, unknown>[] = [];
      let blocked = false;
      for (const hop of rawPath.hops) {
        const checked = this.checkHop(snapshot, hop, labels);
        if (!checked) {
          blocked = true;
          break;
        }
        safeHops.push(checked);
      }
      if (blocked) {
        filteredCount++;
        continue;
      }
      if (paths.length < common.limit) {
        paths.push({
          hops: safeHops,
          ...(typeof rawPath.score === 'number' && Number.isFinite(rawPath.score)
            ? { score: rawPath.score }
            : {}),
        });
      }
    }

    return {
      schema_version:
        typeof raw.schema_version === 'string' ? raw.schema_version : 'ddk-search-graph-v2',
      catalog: snapshot.catalog.id,
      start,
      ...(target ? { target } : {}),
      paths,
      more: Boolean(raw.more),
      unread: Boolean(raw.unread),
      ...(raw.unread ? { note: paths.length ? otherPathsMayExist : stoppedWithoutPath } : {}),
      ...(typeof raw.truncationReason === 'string'
        ? { truncationReason: raw.truncationReason }
        : {}),
      ...(filteredCount > 0 ? { filteredWithheld: filteredCount } : {}),
      ...extractCoverageCandorResponseFields(raw),
      ...graphTelemetry(raw),
    };
  }
}
