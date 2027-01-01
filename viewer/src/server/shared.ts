import { maxStaleMs } from '../lib/refresh-gate';
import { Buffer } from 'node:buffer';
import { READ_REQUEST_BYTES } from '../domain/read-limits';
import {
  exactObjectEntries,
  exactObjectField,
  exactSafeInteger,
  exactStringify,
  isObject,
} from '../domain/exact';
import { sortAs, type SortAs } from '../domain/order';
import type { CatalogSnapshot, ExactBinding, ExactObject, ReadResult } from '../domain/types';
import {
  buildCrossStackOntology,
  filterCrossStackOntology,
  projectSnapshotForOntology,
  type CrossStackConcept,
  type CrossStackOntology,
  type OntologySnapshotInput,
} from '../lib/ontology';
import type { FederationOntologyLoader } from './selected-federation';

export const ASSEMBLY = 'urn:ddk:catalog:assembly';
export const OUTPUT_SET = 'urn:ddk:catalog:output-set';
export const TRANSPORT = 'ddk-exact-json-v1' as const;

export type StructuredFilterOp =
  'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'contains' | 'zip5';
export interface StructuredFilterSpec {
  column: string;
  op: StructuredFilterOp;
  value: unknown;
}
export interface StructuredSortSpec {
  column: string;
  direction: 'asc' | 'desc';
  /** Text is put in the order of what it holds. Text that holds no such thing comes last. */
  as?: SortAs;
}

export const LIMITS = Object.freeze({
  lockBytes: 4 * 1024 * 1024,
  searchRoutingBytes: 512 * 1024,
  projectedSearchRoutingBytes: 512 * 1024,
  fileBytes: 16 * 1024 * 1024,
  retainedBytes: 128 * 1024 * 1024,
  files: 2048,
  catalogs: 32,
  parsedCatalogs: 2,
  rows: 10_000,
  pageRows: 100,
  resultBytes: 512 * 1024,
  // Leaves room in a result for column names, positions and read evidence.
  rowBytes: 448 * 1024,
  requestBytes: READ_REQUEST_BYTES,
  deadlineMs: 5000,
  /** Comparing tables by meaning: the longest search, the most tables, and how long a model on another server may take. */
  meaningQuery: 300,
  meaningTables: 2000,
  meaningMs: 30_000,
  /** How long a catalog's own row search may take. */
  rowSearchMs: 15_000,
  /** Bounded timeout and traversal limits for exact-key lookups and graph queries. */
  exactResolveMs: 10_000,
  graphQueryMs: 15_000,
  graphMaxHops: 6,
  graphMaxNeighbors: 100,
  exactResolveMaxMatches: 50,
  maxStaleMs,
  manifestRevalidationTtlMs: 30_000,
});

export class ViewerError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function fail(code: string, message: string, status = 400): never {
  throw new ViewerError(code, message, status);
}

export function isHttpErrorLike(error: unknown): error is Error & {
  readonly code: string;
  readonly status: number;
  readonly data?: Record<string, unknown>;
} {
  if (error instanceof ViewerError) return true;
  if (!(error instanceof Error)) return false;
  const candidate = error as unknown as Record<string, unknown>;
  return typeof candidate.code === 'string' && typeof candidate.status === 'number';
}

export async function sha256HexWeb(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function relativePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    /[\\%?#:\x00-\x1f]/.test(value) ||
    value.startsWith('/') ||
    value.split('/').some((part) => !part || part === '.' || part === '..')
  )
    fail('invalid_path', 'The requested file is not a safe catalog-relative companion.');
  return value;
}

export const emptyReadResult = (
  binding: ExactBinding,
  status: 'refused' | 'unknown',
  reason: string,
): ReadResult => ({
  status,
  reason,
  binding,
  rows: [],
  columns: [],
  returned: 0,
  transport: TRANSPORT,
});

export function boundedText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 2048)
    fail('invalid_request', `${label} must be a nonempty bounded string.`);
}

export function pageLimit(value: unknown): number {
  if (value === undefined) return 25;
  const parsed = exactSafeInteger(value);
  if (parsed === undefined || parsed < 1 || parsed > LIMITS.pageRows)
    fail('page_budget', `Page size must be an integer from 1 to ${LIMITS.pageRows}.`);
  return parsed;
}

export function checkedReadBinding(
  snapshot: CatalogSnapshot,
  value: ExactBinding,
): { refusal?: ReadResult; release?: ReadResult['release'] } {
  if (!isObject(value))
    fail('invalid_binding', 'An exact dataset, version and representation binding is required.');
  if (
    Object.keys(value).some(
      (key) => !['datasetId', 'versionId', 'representationId', 'releaseId'].includes(key),
    )
  )
    fail('invalid_binding', 'The exact binding contains an unsupported property.');
  for (const key of ['datasetId', 'versionId', 'representationId'] as const)
    boundedText(value[key], key);
  const dataset = snapshot.catalog.datasets.find((row) => row.id === value.datasetId);
  if (!dataset)
    fail('binding_mismatch', 'The dataset identity is absent from the selected catalog.', 409);
  const version = snapshot.catalog.versions.find((row) => row.id === value.versionId);
  const representation = snapshot.catalog.representations.find(
    (row) => row.id === value.representationId,
  );
  if (
    !version ||
    version.dataset !== dataset.alias ||
    !representation ||
    representation.version !== version.id
  )
    fail(
      'binding_mismatch',
      'Dataset, version and representation do not identify the same catalog fact.',
      409,
    );
  if (version.referenceDisclosure === 'withheld')
    return {
      refusal: emptyReadResult(
        value,
        'refused',
        'The exact version reference is withheld; no data reader may resolve it.',
      ),
    };
  if (version.retention === 'missing' || representation.availability === 'unavailable')
    return {
      refusal: emptyReadResult(
        value,
        'refused',
        'The selected exact version or representation is unavailable.',
      ),
    };
  if (version.retention === 'unknown' || representation.availability === 'unknown')
    return {
      refusal: emptyReadResult(
        value,
        'unknown',
        'The selected version retention or representation availability remains unknown.',
      ),
    };
  let release: ReadResult['release'];
  if (value.releaseId !== undefined) {
    boundedText(value.releaseId, 'releaseId');
    const row = snapshot.catalog.releases.find((item) => item.id === value.releaseId);
    if (!row || row.membership !== 'complete' || !row.members.includes(version.id))
      fail(
        'release_mismatch',
        'The explicit version is not a member of the complete requested release.',
        409,
      );
    const selector = snapshot.catalog.currentSelection;
    release = {
      id: row.id,
      membership: row.membership,
      ...(selector
        ? {
            selected: snapshot.catalog.selections.some(
              (selection) =>
                selection.authority === selector.authority &&
                selection.purpose === selector.purpose &&
                selection.release === row.id,
            ),
          }
        : {}),
    };
  }
  return { release };
}

export const FILTER_OPS = [
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'in',
  'contains',
  'zip5',
] as const satisfies readonly StructuredFilterOp[];
const VALID_FILTER_OPS = new Set<StructuredFilterOp>(FILTER_OPS);

export function checkedColumns(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 256)
    fail('invalid_columns', 'Columns must be a non-empty list of up to 256 field names.');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const col of value) {
    if (typeof col !== 'string' || !col || col.length > 128)
      fail('invalid_columns', 'Each requested column name must be a nonempty string <= 128 chars.');
    if (seen.has(col)) fail('invalid_columns', `Duplicate requested column: ${col}`);
    seen.add(col);
    out.push(col);
  }
  return out;
}

/** The most values one “in” filter takes. */
export const LIST_FILTER_VALUES = 256;

export function checkedFilters(value: unknown): StructuredFilterSpec[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32)
    fail('invalid_filter', 'Structured filters must be an array of at most 32 predicates.');
  return value.map((item) => {
    if (
      !isObject(item) ||
      typeof item.column !== 'string' ||
      !item.column ||
      item.column.length > 128
    )
      fail('invalid_filter', 'Each filter requires a bounded column string.');
    if (typeof item.op !== 'string' || !VALID_FILTER_OPS.has(item.op as StructuredFilterOp))
      fail(
        'invalid_filter',
        `${item.op === undefined ? 'A filter has no op' : `Unsupported filter operator: ${String(item.op)}`}. Write each filter as {"column": "state", "op": "eq", "value": "TX"}, with one of these as op: ${FILTER_OPS.join(', ')}.`,
      );
    if (!Object.hasOwn(item, 'value'))
      fail('invalid_filter', 'Each filter requires a comparison value.');
    if (
      item.op === 'in' &&
      (!Array.isArray(item.value) ||
        item.value.length === 0 ||
        item.value.length > LIST_FILTER_VALUES)
    )
      fail('invalid_filter', 'Filter operator "in" requires a bounded non-empty array of values.');
    if (
      item.op === 'contains' &&
      (typeof item.value !== 'string' || !item.value.trim() || item.value.length > 2000)
    )
      fail('invalid_filter', 'Filter operator "contains" requires some text to look for.');
    if (item.op === 'zip5' && !(typeof item.value === 'string' && /^[0-9]{5}$/.test(item.value)))
      fail('invalid_filter', 'Filter operator "zip5" requires a ZIP Code of five digits.');
    return { column: item.column, op: item.op as StructuredFilterOp, value: item.value };
  });
}

export function checkedSort(value: unknown): StructuredSortSpec[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 8)
    fail('invalid_sort', 'Sort specification must contain 1 to 8 sort keys.');
  return value.map((item) => {
    if (
      !isObject(item) ||
      typeof item.column !== 'string' ||
      !item.column ||
      item.column.length > 128
    )
      fail(
        'invalid_sort',
        'Each sort key requires a valid column name. Write it as {"column": "year", "direction": "desc"}.',
      );
    const dir = item.direction === undefined ? 'asc' : item.direction;
    if (dir !== 'asc' && dir !== 'desc')
      fail('invalid_sort', 'Sort direction must be "asc" or "desc".');
    const as = sortAs.find((kind) => kind === item.as);
    if (item.as !== undefined && !as)
      fail('invalid_sort', 'A sort key can only be read as "date", "number" or "words".');
    return { column: item.column, direction: dir, ...(as ? { as } : {}) };
  });
}

export function parsePointLookupInput(pointLookup: unknown): {
  isPointLookup: boolean;
  pointFilters: StructuredFilterSpec[];
} {
  if (pointLookup === undefined) {
    return { isPointLookup: false, pointFilters: [] };
  }
  if (typeof pointLookup === 'boolean') {
    return { isPointLookup: pointLookup, pointFilters: [] };
  }
  if (isObject(pointLookup) && !Array.isArray(pointLookup)) {
    const entries = Object.entries(pointLookup);
    if (entries.length === 0 || entries.length > 16)
      fail('invalid_filter', 'pointLookup key mapping must have 1 to 16 fields.');
    const pointFilters: StructuredFilterSpec[] = [];
    for (const [column, value] of entries) {
      if (!column || column.length > 128)
        fail('invalid_filter', 'pointLookup key name is invalid.');
      pointFilters.push({ column, op: 'eq', value });
    }
    return { isPointLookup: true, pointFilters };
  }
  fail('invalid_filter', 'pointLookup must be a boolean or key-value lookup object.');
}

export function rowColumns(rows: ExactObject[]): string[] {
  const columns = [...new Set(rows.flatMap((row) => exactObjectEntries(row).map(([key]) => key)))];
  if (columns.length > 256)
    fail('column_budget', 'The result exceeds the supported column budget.', 413);
  return columns;
}

export async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maximum: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        cancel();
        fail('file_budget', 'The response body exceeds its byte budget.', 413);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** The leading rows that fit in one response. Always at least one. */
export function fittingRows<T>(rows: readonly T[]): T[] {
  let bytes = 0;
  const end = rows.findIndex((row, i) => {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    return i > 0 && bytes > LIMITS.rowBytes;
  });
  return rows.slice(0, end < 0 ? rows.length : end);
}

/**
 * The first rows of a sorted page that fit in one answer. Sorting a large table again for a smaller page takes as long
 * as the first time. Where hardly any fit, the page stays whole, so the reader is told which columns take the room.
 */
export function fittingSorted<T>(rows: T[]): T[] {
  const fits = fittingRows(rows);
  return fits.length < 5 ? rows : fits;
}

/** A page too large to send, with how many bytes a row takes in each column, so the next question can fit. */
export function failWithSizes(columnBytes: Record<string, number>): never {
  throw new ViewerError(
    'result_budget',
    'The result exceeds the supported response byte budget. Request fewer rows or columns.',
    413,
    { columnBytes },
  );
}

/** A page of rows that is checked against the response budget, naming what each column takes when it is over. */
export function rowsBudget<T extends { rows: ExactObject[]; columns: string[] }>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result) ?? '') <= LIMITS.resultBytes) return result;
  const { rows, columns } = result;
  if (!rows.length) return resultBudget(result);
  failWithSizes(
    Object.fromEntries(
      columns.map((name) => {
        const bytes = rows.reduce(
          (sum, row) =>
            sum +
            Buffer.byteLength(JSON.stringify(exactObjectField(row, name)) ?? '') +
            name.length +
            4,
          0,
        );
        return [name, Math.ceil(bytes / rows.length)];
      }),
    ),
  );
}

export function resultBudget<T>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result) ?? '') > LIMITS.resultBytes)
    fail(
      'result_budget',
      'The result exceeds the supported response byte budget. Request fewer rows.',
      413,
    );
  return result;
}

export const ONTOLOGY_LOAD_DEADLINE_MS = 15_000;
const ONTOLOGY_WORK_BYTES = 8 * LIMITS.resultBytes;

// The ontology is catalog metadata aggregated once and cached, not a page of rows,
// so its response shares the bound already applied to building it.
export function ontologyResultBudget<T>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result) ?? '') > ONTOLOGY_WORK_BYTES)
    fail(
      'result_budget',
      'The ontology exceeds its response byte budget. Filter by catalog or concept.',
      413,
    );
  return result;
}
const ONTOLOGY_WORK_STEPS = 1_000_000;
const ONTOLOGY_SHARD_CONCURRENCY = 4;
export const MAX_ONTOLOGY_SHARDS_PER_REQUEST = 32;
const ontologyBuildCache = new WeakMap<object, { key: string; ontology: CrossStackOntology }>();
const slicedFullOntologyCache = new WeakMap<FederationOntologyLoader, CrossStackOntology>();

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export async function loadCrossStackOntologyData(
  store: {
    list(signal?: AbortSignal): Promise<{
      catalogs: Array<{ id: string }>;
      unavailable?: Array<{ id: string; reason: string }>;
    }>;
    snapshot(id: string, signal?: AbortSignal): Promise<CatalogSnapshot>;
    ontologySlices?(): FederationOntologyLoader | undefined;
    isFederated?(): boolean;
  },
  filters: {
    concept?: string;
    concepts?: readonly string[];
    catalogId?: string;
    kind?: 'identifier' | 'attribute';
    sharedOnly?: boolean;
    view?: 'index';
  } = {},
  options: { deadlineMs?: number; maxCatalogs?: number; signal?: AbortSignal } = {},
): Promise<{
  allFailed: boolean;
  result: CrossStackOntology;
  unavailable: Array<{ id: string; reason: string }>;
}> {
  const deadline = options.deadlineMs ?? ONTOLOGY_LOAD_DEADLINE_MS;
  const deadlineAt = Date.now() + deadline;
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const timeout = () =>
    new ViewerError('ontology_deadline', 'Ontology load exceeded timeout deadline.', 504);
  const timer = setTimeout(() => controller.abort(timeout()), deadline);
  function checkDeadline() {
    if (Date.now() >= deadlineAt && !controller.signal.aborted) controller.abort(timeout());
    signal.throwIfAborted();
  }
  // Reserve part of the request deadline to aggregate any snapshots that arrived.
  const reserve = Math.min(1_000, Math.floor(deadline / 3));
  const loadDeadlineAt = deadlineAt - reserve;
  const loadController = new AbortController();
  const loadSignal = AbortSignal.any([signal, loadController.signal]);
  const loadTimer = setTimeout(() => loadController.abort(timeout()), deadline - reserve);
  let steps = 0;
  function checkWork() {
    checkDeadline();
    if (++steps > ONTOLOGY_WORK_STEPS)
      fail('result_budget', 'Ontology work exceeds its operation budget.', 413);
  }
  async function beforeDeadline<T>(load: () => Promise<T>, phaseSignal = signal): Promise<T> {
    checkDeadline();
    phaseSignal.throwIfAborted();
    let cancel: () => void = () => {};
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          cancel = () => reject(phaseSignal.reason);
          phaseSignal.addEventListener('abort', cancel, { once: true });
        }),
        load(),
      ]);
    } finally {
      phaseSignal.removeEventListener('abort', cancel);
    }
  }

  try {
    const loader = store.ontologySlices?.();
    if (loader) {
      const index = await beforeDeadline(() => loader.loadIndex(signal));
      const baseCatalogs = index.catalogs;
      const indexOntology: CrossStackOntology = {
        catalogs: baseCatalogs,
        imports: index.imports,
        ...(index.viewerLinks && index.viewerLinks.length > 0
          ? { viewerLinks: index.viewerLinks }
          : {}),
        concepts: index.concepts.map(({ shard: _shard, ...concept }) => ({
          ...concept,
          occurrences: [],
        })),
        summary: index.summary,
        sliced: true,
      };
      if (filters.view === 'index') {
        const result = ontologyResultBudget(
          filterCrossStackOntology(indexOntology, filters, checkWork),
        );
        checkDeadline();
        return { allFailed: false, result, unavailable: [] };
      }

      const isUnfiltered =
        !filters.concept?.trim() &&
        !(filters.concepts && filters.concepts.length > 0) &&
        !filters.catalogId?.trim() &&
        !filters.kind &&
        !filters.sharedOnly;

      if (isUnfiltered) {
        const cachedFull = slicedFullOntologyCache.get(loader);
        if (cachedFull) {
          const result = ontologyResultBudget(cachedFull);
          checkDeadline();
          return { allFailed: false, result, unavailable: [] };
        }
      }

      const preFiltered = filterCrossStackOntology(indexOntology, filters, checkWork);
      const indexByUri = new Map(index.concepts.map((c) => [c.concept, c]));
      const neededShardSet = new Set<string>();
      for (const c of preFiltered.concepts) {
        checkWork();
        const entry = indexByUri.get(c.concept);
        if (!entry) fail('invalid_federation', 'The ontology index is inconsistent.', 409);
        neededShardSet.add(entry.shard);
      }
      const neededShardIds = [...neededShardSet];
      if (neededShardIds.length > MAX_ONTOLOGY_SHARDS_PER_REQUEST) {
        fail(
          'result_budget',
          `Ontology query requires ${neededShardIds.length} shards (limit ${MAX_ONTOLOGY_SHARDS_PER_REQUEST}). Filter by catalog or concept.`,
          413,
        );
      }
      let plannedShardBytes = 0;
      for (const shardId of neededShardIds) {
        const ref = index.shards[shardId];
        if (!ref)
          fail('invalid_federation', 'The ontology index references an unknown shard.', 409);
        plannedShardBytes += ref.size;
        if (plannedShardBytes > ONTOLOGY_WORK_BYTES) {
          fail(
            'result_budget',
            'Ontology shards exceed their cumulative byte budget. Filter by catalog or concept.',
            413,
          );
        }
      }

      const hydratedByUri = new Map<string, { concept: CrossStackConcept; shardId: string }>();
      for (let i = 0; i < neededShardIds.length; i += ONTOLOGY_SHARD_CONCURRENCY) {
        const batch = neededShardIds.slice(i, i + ONTOLOGY_SHARD_CONCURRENCY);
        const slices = await beforeDeadline(() =>
          Promise.all(batch.map((shardId) => loader.loadShard(shardId, signal))),
        );
        for (let b = 0; b < slices.length; b++) {
          const shardId = batch[b]!;
          const slice = slices[b]!;
          for (const concept of slice.concepts) {
            checkWork();
            if (hydratedByUri.has(concept.concept)) {
              fail('invalid_federation', 'Duplicate concept URI across ontology shards.', 409);
            }
            hydratedByUri.set(concept.concept, { concept, shardId });
          }
        }
      }

      const fullConcepts: CrossStackConcept[] = [];
      for (const c of preFiltered.concepts) {
        checkWork();
        const hydrated = hydratedByUri.get(c.concept);
        const indexEntry = indexByUri.get(c.concept)!;
        if (
          !hydrated ||
          hydrated.shardId !== indexEntry.shard ||
          hydrated.concept.occurrences.length !== indexEntry.occurrenceCount ||
          hydrated.concept.sharedAcrossCatalogs !== indexEntry.sharedAcrossCatalogs ||
          hydrated.concept.conceptKind !== indexEntry.conceptKind ||
          !stringArraysEqual(hydrated.concept.catalogIds, indexEntry.catalogIds) ||
          !stringArraysEqual(hydrated.concept.exactMatch, indexEntry.exactMatch)
        ) {
          fail(
            'invalid_federation',
            'Ontology shard contents disagree with the verified index.',
            409,
          );
        }
        fullConcepts.push(hydrated.concept);
      }
      const assembled: CrossStackOntology = {
        catalogs: baseCatalogs,
        imports: index.imports,
        ...(index.viewerLinks && index.viewerLinks.length > 0
          ? { viewerLinks: index.viewerLinks }
          : {}),
        concepts: fullConcepts,
        summary: {
          catalogCount: baseCatalogs.length,
          totalConcepts: fullConcepts.length,
          sharedConceptCount: fullConcepts.filter((c) => c.sharedAcrossCatalogs).length,
          occurrenceCount: fullConcepts.reduce((acc, c) => acc + c.occurrences.length, 0),
          importCount: index.imports.length,
        },
      };
      const result = ontologyResultBudget(filterCrossStackOntology(assembled, filters, checkWork));
      if (isUnfiltered) {
        slicedFullOntologyCache.set(loader, result);
      }
      checkDeadline();
      return { allFailed: false, result, unavailable: [] };
    }
    if (store.isFederated?.()) {
      fail(
        'ontology_unavailable',
        'Federated ontology slices are unavailable; full-catalog ontology aggregation fallback is disabled on federated deployments.',
        503,
      );
    }

    const listed = await beforeDeadline(() => store.list(signal));
    if (listed.catalogs.length + (listed.unavailable?.length ?? 0) > LIMITS.files)
      fail('result_budget', 'Ontology discovery exceeds its registration budget.', 413);
    const unavailable: Array<{ id: string; reason: string }> = [...(listed.unavailable ?? [])];
    const maxCatalogs = options.maxCatalogs ?? LIMITS.catalogs;
    const candidates = listed.catalogs.slice(0, maxCatalogs);
    if (listed.catalogs.length > maxCatalogs) {
      for (const skipped of listed.catalogs.slice(maxCatalogs)) {
        unavailable.push({
          id: skipped.id,
          reason: `Exceeded ontology catalog limit (${maxCatalogs}).`,
        });
      }
    }

    const snapshots: OntologySnapshotInput[] = [];
    let inputBytes = 0;
    const encodedSize = (value: unknown) => Buffer.byteLength(exactStringify(value, 0, true));
    const chargeInput = (value: unknown) => {
      checkWork();
      inputBytes += encodedSize(value) + 1;
      if (inputBytes > ONTOLOGY_WORK_BYTES)
        fail('result_budget', 'Ontology inputs exceed their cumulative byte budget.', 413);
    };
    for (const entry of candidates) {
      try {
        if (Date.now() >= loadDeadlineAt && !loadController.signal.aborted)
          loadController.abort(timeout());
        const snap = await beforeDeadline(() => store.snapshot(entry.id, loadSignal), loadSignal);
        snapshots.push(projectSnapshotForOntology(snap, chargeInput, checkWork));
      } catch (err) {
        checkDeadline();
        if (isHttpErrorLike(err) && err.code === 'result_budget') throw err;
        unavailable.push({
          id: entry.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    checkWork();
    const allFailed = listed.catalogs.length > 0 && snapshots.length === 0;
    const digestKey = `${listed.catalogs.length}|${snapshots
      .map(
        (s) =>
          `${s.id}:${s.audience}:${s.identity.lockSha256}:${s.identity.catalogSha256}:${s.catalog.concepts?.length ?? 0}`,
      )
      .sort()
      .join('|')}`;

    const cached = ontologyBuildCache.get(store);
    let ontology: CrossStackOntology;
    if (cached && cached.key === digestKey) {
      ontology = cached.ontology;
    } else {
      let aggregateBytes = 0;
      ontology = buildCrossStackOntology(
        snapshots,
        (value) => {
          checkWork();
          aggregateBytes += encodedSize(value) + 1;
          if (aggregateBytes > ONTOLOGY_WORK_BYTES)
            fail('result_budget', 'Ontology aggregation exceeds its work byte budget.', 413);
        },
        checkWork,
      );
      ontologyBuildCache.set(store, { key: digestKey, ontology });
    }

    const filtered = filterCrossStackOntology(ontology, filters, checkWork);
    const projected: CrossStackOntology =
      filters.view === 'index'
        ? {
            ...filtered,
            sliced: true,
            concepts: filtered.concepts.map((c) => ({
              ...c,
              occurrenceCount: c.occurrences.length,
              registrationIds: [
                ...new Set(
                  c.occurrences
                    .filter((o) => o.resolved && o.registrationId)
                    .map((o) => o.registrationId!),
                ),
              ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
              occurrences: [],
            })),
          }
        : filtered;
    const result = ontologyResultBudget(projected);
    checkDeadline();
    return { allFailed, result, unavailable };
  } finally {
    clearTimeout(loadTimer);
    clearTimeout(timer);
  }
}
