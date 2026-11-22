import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  compareExactNumbers,
  exactEqual,
  exactObjectEntries,
  exactObjectField,
  isEscapedObject,
  isExactNumber,
  isObject,
  parseExactData,
  validNumber,
} from '../domain/exact';
import type {
  CatalogSnapshot,
  ExactBinding,
  ExactObject,
  ExactValue,
  EvidenceResult,
  FieldPath,
  QueryRequest,
  QueryResult,
  SqlRequest,
  ReadRequest,
  ReadResult,
  RecordRef,
} from '../domain/types';
import {
  CatalogStore,
  fail,
  LIMITS,
  sha256,
  ViewerError,
  type LoadedCatalog,
} from './catalog-store';
import {
  AvailabilitySummary,
  type SourceGapRecord,
} from '../domain/source-gaps';
import {
  bindRowActionParameters,
  ExactTypeMismatchError,
  MissingCompositeScopeError,
  RowActionContext,
  RowActionDefinition,
  RowActionError,
  RowActionOutcome,
  StaleContextRefusalError,
} from '../domain/row-actions';

/** Native owners implement only these reads. No scheduler, selection or runtime SDK lives here. */
export type StructuredFilterOp = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in';
export interface StructuredFilterSpec {
  column: string;
  op: StructuredFilterOp;
  value: unknown;
}
export interface StructuredSortSpec {
  column: string;
  direction: 'asc' | 'desc';
}
export type ReadOutcome =
  | 'complete'
  | 'more'
  | 'exhausted_empty'
  | 'ambiguous'
  | 'incomplete'
  | 'interrupted';

export type ExtendedReadRequest = ReadRequest & {
  offset?: number;
  columns?: string[];
  filters?: StructuredFilterSpec[];
  sort?: StructuredSortSpec[];
  pointLookup?: boolean | Record<string, ExactValue>;
};

export type ExtendedSqlRequest = SqlRequest & {
  columnsByBinding?: Record<string, string[]>;
  explain?: boolean;
};

export interface OwnerReader {
  supportedDatasetIds?: readonly string[];
  supportsStructuredRead?: boolean;
  description?: string;
  read(input: {
    snapshot: CatalogSnapshot;
    binding: ExactBinding;
    offset: number;
    limit: number;
    columns?: string[];
    filters?: StructuredFilterSpec[];
    sort?: StructuredSortSpec[];
    pointLookup?: boolean;
    deadline: number;
    signal: AbortSignal;
    onAttempt?: (record: RecordRef) => void;
  }): Promise<{
    rows: ExactObject[];
    rowPositions: number[];
    rowOrder?: ReadResult['rowOrder'];
    total?: number;
    hasMore?: boolean;
    outcome?: ReadOutcome;
    reason?: string;
    consumed: ExactBinding;
    record?: RecordRef;
    details?: ExactObject;
  }>;
}
export interface OwnerQuery {
  supportedRecipeIds?: readonly string[];
  description?: string;
  query(input: {
    snapshot: CatalogSnapshot;
    recipeId: string;
    bindings: Record<string, ExactBinding>;
    parameters: Record<string, ExactValue>;
    sql: Uint8Array;
    limit: number;
    deadline: number;
    signal: AbortSignal;
    onAttempt?: (record: RecordRef) => void;
  }): Promise<QueryResult>;
}
export type OwnerEvidenceReader = (input: {
  record: RecordRef;
  deadline: number;
  signal: AbortSignal;
}) => Promise<EvidenceResult>;
export type OwnerAdapters = {
  reader?: OwnerReader;
  query?: OwnerQuery;
  evidence?: OwnerEvidenceReader;
  sql?: OwnerSql;
};
export interface OwnerSql {
  query(input: {
    snapshot: CatalogSnapshot;
    bindings: Record<string, ExactBinding>;
    columnsByBinding?: Record<string, string[]>;
    explain?: boolean;
    sql: Uint8Array;
    limit: number;
    deadline: number;
    signal: AbortSignal;
    onAttempt?: (record: RecordRef) => void;
  }): Promise<QueryResult & { plan?: string[] }>;
}
const TRANSPORT = 'ddk-exact-json-v1' as const;
const empty = (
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
function text(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 2048)
    fail('invalid_request', `${label} must be a nonempty bounded string.`);
}
function pageLimit(value: unknown): number {
  if (value === undefined) return 25;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > LIMITS.pageRows
  )
    fail('page_budget', `Page size must be an integer from 1 to ${LIMITS.pageRows}.`);
  return value;
}
function checkedBinding(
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
  for (const key of ['datasetId', 'versionId', 'representationId'] as const) text(value[key], key);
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
      refusal: empty(
        value,
        'refused',
        'The exact version reference is withheld; no data reader may resolve it.',
      ),
    };
  if (version.retention === 'missing' || representation.availability === 'unavailable')
    return {
      refusal: empty(
        value,
        'refused',
        'The selected exact version or representation is unavailable.',
      ),
    };
  if (version.retention === 'unknown' || representation.availability === 'unknown')
    return {
      refusal: empty(
        value,
        'unknown',
        'The selected version retention or representation availability remains unknown.',
      ),
    };
  let release: ReadResult['release'];
  if (value.releaseId !== undefined) {
    text(value.releaseId, 'releaseId');
    const row = snapshot.catalog.releases.find((row) => row.id === value.releaseId);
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
function fieldValues(value: unknown, path: FieldPath): unknown[] {
  let values = [value];
  for (const step of path)
    values = values.flatMap((item) =>
      'each' in step
        ? Array.isArray(item)
          ? item
          : []
        : isObject(item)
          ? [exactObjectField(item, step.field)]
          : [],
    );
  return values;
}
function checkedFilter(value: ReadRequest['filter']) {
  if (value === undefined) return;
  if (
    !isObject(value) ||
    !Array.isArray(value.path) ||
    value.path.length < 1 ||
    value.path.length > 12 ||
    value.path.some(
      (step) =>
        !isObject(step) ||
        Object.keys(step).length !== 1 ||
        !(
          ('field' in step &&
            typeof step.field === 'string' &&
            step.field.length > 0 &&
            step.field.length <= 256) ||
          ('each' in step && step.each === true)
        ),
    ) ||
    !Object.hasOwn(value, 'equals')
  )
    fail('invalid_filter', 'Use a bounded field path and one exact equality value.');
}

const VALID_FILTER_OPS = new Set<StructuredFilterOp>(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in']);

function checkedColumns(value: unknown): string[] | undefined {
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

function checkedFilters(value: unknown): StructuredFilterSpec[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32)
    fail('invalid_filter', 'Structured filters must be an array of at most 32 predicates.');
  return value.map((item) => {
    if (!isObject(item) || typeof item.column !== 'string' || !item.column || item.column.length > 128)
      fail('invalid_filter', 'Each filter requires a bounded column string.');
    if (typeof item.op !== 'string' || !VALID_FILTER_OPS.has(item.op as StructuredFilterOp))
      fail('invalid_filter', `Unsupported filter operator: ${String(item.op)}`);
    if (!Object.hasOwn(item, 'value'))
      fail('invalid_filter', 'Each filter requires a comparison value.');
    if (item.op === 'in' && (!Array.isArray(item.value) || item.value.length === 0 || item.value.length > 256))
      fail('invalid_filter', 'Filter operator "in" requires a bounded non-empty array of values.');
    return { column: item.column, op: item.op as StructuredFilterOp, value: item.value };
  });
}

function checkedSort(value: unknown): StructuredSortSpec[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 8)
    fail('invalid_sort', 'Sort specification must contain 1 to 8 sort keys.');
  return value.map((item) => {
    if (!isObject(item) || typeof item.column !== 'string' || !item.column || item.column.length > 128)
      fail('invalid_sort', 'Each sort key requires a valid column name.');
    const dir = item.direction === undefined ? 'asc' : item.direction;
    if (dir !== 'asc' && dir !== 'desc')
      fail('invalid_sort', 'Sort direction must be "asc" or "desc".');
    return { column: item.column, direction: dir };
  });
}

function normalizeExactComparatorValue(val: unknown): ExactValue | undefined {
  if (val === null || typeof val === 'boolean' || typeof val === 'string') return val;
  if (isExactNumber(val)) return val;
  if (typeof val === 'number' && Number.isFinite(val)) return { $number: String(val) };
  return undefined;
}

function compareExactValues(a: unknown, b: unknown): number {
  const va = normalizeExactComparatorValue(a);
  const vb = normalizeExactComparatorValue(b);
  if (va === undefined || va === null) {
    return vb === undefined || vb === null ? 0 : -1;
  }
  if (vb === undefined || vb === null) return 1;
  if (isExactNumber(va) && isExactNumber(vb)) return compareExactNumbers(va.$number, vb.$number);
  if (typeof va === 'string' && typeof vb === 'string') return va < vb ? -1 : va > vb ? 1 : 0;
  if (typeof va === 'boolean' && typeof vb === 'boolean') return va === vb ? 0 : va ? 1 : -1;
  const sa = isExactNumber(va) ? va.$number : String(va);
  const sb = isExactNumber(vb) ? vb.$number : String(vb);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function rowMatchesFilterSpec(row: ExactObject, spec: StructuredFilterSpec): boolean {
  const actual = exactObjectField(row, spec.column);
  if (spec.op === 'eq') return exactEqual(actual, normalizeExactComparatorValue(spec.value) ?? (spec.value as ExactValue));
  if (spec.op === 'ne') return !exactEqual(actual, normalizeExactComparatorValue(spec.value) ?? (spec.value as ExactValue));
  if (spec.op === 'in') {
    const arr = Array.isArray(spec.value) ? spec.value : [];
    return arr.some((item) => exactEqual(actual, normalizeExactComparatorValue(item) ?? (item as ExactValue)));
  }
  if (actual === undefined || actual === null || spec.value === undefined || spec.value === null) return false;
  const cmp = compareExactValues(actual, spec.value);
  if (spec.op === 'lt') return cmp < 0;
  if (spec.op === 'lte') return cmp <= 0;
  if (spec.op === 'gt') return cmp > 0;
  return cmp >= 0;
}

function projectExactRow(row: ExactObject, columns?: readonly string[]): ExactObject {
  if (!columns) return row;
  const entries = exactObjectEntries(row).filter(([k]) => columns.includes(k));
  const out: Record<string, ExactValue> = {};
  for (const [k, v] of entries) out[k] = v;
  return out as ExactObject;
}

export function disclosedDatasetColumns(
  snapshot: CatalogSnapshot,
  datasetId: string,
): string[] | undefined {
  const ds = snapshot.catalog.datasets.find((d) => d.id === datasetId || d.alias === datasetId);
  if (!ds) return undefined;
  const dsAny = ds as Record<string, unknown>;
  if (dsAny.disclosure === 'withheld') return [];
  const assembly = (snapshot.catalog.extensions?.['urn:ddk:catalog:assembly'] ?? {}) as Record<
    string,
    unknown
  >;
  const disclosedPathsMap = isObject(assembly.disclosedDefinitionPaths)
    ? (assembly.disclosedDefinitionPaths as Record<string, unknown>)
    : undefined;
  const hasDisclosedPaths = disclosedPathsMap !== undefined;
  const def = snapshot.definitions?.[ds.alias] as Record<string, unknown> | undefined;
  const withheld = new Set<string>();
  for (const src of [dsAny.withheldColumns, def?.withheldColumns]) {
    if (Array.isArray(src)) {
      for (const col of src) {
        if (typeof col === 'string' && col.length > 0) withheld.add(col);
      }
    }
  }
  const props = Array.isArray(def?.properties) ? def.properties : undefined;
  const propNames = props
    ? props
        .map((p) => (isObject(p) && typeof p.name === 'string' ? p.name : ''))
        .filter((name) => name.length > 0)
    : undefined;

  if (snapshot.audience === 'public' && disclosedPathsMap) {
    const rawPaths = disclosedPathsMap[ds.alias];
    if (!Array.isArray(rawPaths)) return [];
    const allowedSet = propNames ? new Set(propNames) : undefined;
    const cols: string[] = [];
    for (const item of rawPaths) {
      if (
        Array.isArray(item) &&
        item.length === 1 &&
        isObject(item[0]) &&
        typeof item[0].field === 'string'
      ) {
        const name = item[0].field;
        if ((!allowedSet || allowedSet.has(name)) && !withheld.has(name)) {
          cols.push(name);
        }
      }
    }
    return cols;
  }

  if (!hasDisclosedPaths && withheld.size === 0) return undefined;

  if (propNames && propNames.length > 0) {
    return propNames.filter((name) => !withheld.has(name));
  }
  if (hasDisclosedPaths) return [];
  return undefined;
}

function withheldDatasetColumns(snapshot: CatalogSnapshot, datasetId: string): Set<string> {
  const ds = snapshot.catalog.datasets.find((d) => d.id === datasetId || d.alias === datasetId);
  if (!ds) return new Set();
  const dsAny = ds as Record<string, unknown>;
  const def = snapshot.definitions?.[ds.alias] as Record<string, unknown> | undefined;
  const withheld = new Set<string>();
  for (const src of [dsAny.withheldColumns, def?.withheldColumns]) {
    if (Array.isArray(src)) {
      for (const col of src) {
        if (typeof col === 'string' && col.length > 0) withheld.add(col);
      }
    }
  }
  return withheld;
}

function omitExactColumns(row: ExactObject, excluded: ReadonlySet<string>): ExactObject {
  if (excluded.size === 0) return row;
  const out: Record<string, ExactValue> = {};
  for (const [k, v] of exactObjectEntries(row)) {
    if (!excluded.has(k)) out[k] = v;
  }
  return out as ExactObject;
}

function stripLeadingSqlComments(sql: string): string {
  let s = sql;
  for (;;) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      if (end === -1) return '';
      s = s.slice(end + 2);
      continue;
    }
    break;
  }
  return s;
}

function isReadOnlySqlStart(sql: string): boolean {
  const s = stripLeadingSqlComments(sql).replace(/^\(+/, '').trimStart().toUpperCase();
  return s.startsWith('SELECT') || s.startsWith('WITH');
}
function rowColumns(rows: ExactObject[]): string[] {
  const columns = [...new Set(rows.flatMap((row) => exactObjectEntries(row).map(([key]) => key)))];
  if (columns.length > 256)
    fail('column_budget', 'The result exceeds the supported column budget.', 413);
  return columns;
}
function resultBudget<T>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result)) > LIMITS.resultBytes)
    fail(
      'result_budget',
      'The result exceeds the supported response byte budget. Request fewer rows.',
      413,
    );
  return result;
}
function sameBinding(actual: ExactBinding, expected: ExactBinding): boolean {
  return (
    isObject(actual) &&
    actual.datasetId === expected.datasetId &&
    actual.versionId === expected.versionId &&
    actual.representationId === expected.representationId &&
    actual.releaseId === expected.releaseId
  );
}
function validatePage(
  page: {
    rows: ExactObject[];
    rowPositions?: number[];
    rowOrder?: ReadResult['rowOrder'];
    total?: number;
    hasMore?: boolean;
    details?: ExactObject;
  },
  limit: number,
  offset = 0,
) {
  if (
    !Array.isArray(page.rows) ||
    page.rows.length > limit ||
    !Number.isSafeInteger(offset + page.rows.length) ||
    page.rows.some((row) => !isObject(row) || isExactNumber(row)) ||
    !Array.isArray(page.rowPositions) ||
    page.rows.length !== page.rowPositions.length ||
    (page.rowOrder !== undefined && !['source-row', 'query-result'].includes(page.rowOrder)) ||
    page.rowPositions.some(
      (value, index, positions) =>
        !Number.isSafeInteger(value) || value < 0 || (index > 0 && value <= positions[index - 1]),
    ) ||
    (page.hasMore !== undefined && typeof page.hasMore !== 'boolean') ||
    (page.hasMore === true && page.rows.length === 0) ||
    (page.total !== undefined &&
      (!Number.isSafeInteger(page.total) ||
        page.total < offset + page.rows.length ||
        (page.rows.length === 0 && page.total > offset) ||
        (page.hasMore !== undefined && page.hasMore !== offset + page.rows.length < page.total)))
  )
    fail(
      'adapter_budget',
      'The owner reader returned an invalid, oversized or non-progressing page.',
      413,
    );
  rowColumns(page.rows);
  let nodes = 0;
  const activeDetails = new WeakSet<object>();
  function visit(value: unknown, depth: number, inlineDetails = false) {
    if (++nodes > 300_000 || depth > 48)
      fail('adapter_budget', 'The owner result exceeds the supported structure budget.', 413);
    if (inlineDetails && value !== null && typeof value === 'object') {
      const prototype = Object.getPrototypeOf(value);
      if (
        (Array.isArray(value)
          ? prototype !== Array.prototype
          : prototype !== Object.prototype && prototype !== null) ||
        Reflect.ownKeys(value).some((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
          return (
            typeof key !== 'string' ||
            !('value' in descriptor) ||
            (!descriptor.enumerable && !(Array.isArray(value) && key === 'length'))
          );
        })
      )
        fail('adapter_transport', 'Owner read details must contain plain exact JSON values.', 409);
      if (activeDetails.has(value))
        fail('adapter_transport', 'Owner read details must not contain cycles.', 409);
    }
    if (isExactNumber(value) || value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (value.length > 1_000_000)
        fail('adapter_budget', 'An owner string exceeds the supported value budget.', 413);
      return;
    }
    if (Array.isArray(value)) {
      if (inlineDetails) activeDetails.add(value);
      for (const item of value) visit(item, depth + 1, inlineDetails);
      if (inlineDetails) activeDetails.delete(value);
      return;
    }
    if (isObject(value)) {
      if (inlineDetails) activeDetails.add(value);
      if (('$number' in value || '$object' in value) && !isEscapedObject(value))
        fail(
          'adapter_transport',
          'The owner result contains an ambiguous reserved transport value.',
          409,
        );
      const entries = exactObjectEntries(value);
      if (new Set(entries.map(([key]) => key)).size !== entries.length)
        fail('adapter_transport', 'An escaped owner object contains duplicate keys.', 409);
      for (const [, item] of entries) visit(item, depth + 1, inlineDetails);
      if (inlineDetails) activeDetails.delete(value);
      return;
    }
    fail('adapter_transport', 'Owner data numbers must use exact numeric transport tags.', 409);
  }
  for (const row of page.rows) visit(row, 0);
  // Inline owner facts share the row structure budget and the final response
  // byte budget. Convert malformed owner objects into a bounded refusal.
  try {
    const details = page.details;
    if (details !== undefined) {
      if (!isObject(details) || isExactNumber(details))
        fail('adapter_transport', 'Owner read details must be an exact JSON object.', 409);
      visit(details, 0, true);
    }
    return details;
  } catch (error) {
    if (error instanceof ViewerError) throw error;
    fail('adapter_transport', 'Owner read details could not be validated as exact JSON.', 409);
  }
}

export class FixtureReader implements OwnerReader {
  constructor(private store: CatalogStore) {}
  async all(
    loaded: LoadedCatalog,
    binding: ExactBinding,
    deadline: number,
  ): Promise<ExactObject[]> {
    if (loaded.registration.mode !== 'fixture')
      fail('reader_refused', 'The fixture reader cannot read application data.', 403);
    const matches = loaded.snapshot.lock.files.filter(
      (row) => row.role === 'data' && row.identity === binding.representationId,
    );
    if (matches.length !== 1)
      fail(
        'reader_refused',
        'No single pinned fixture data file is registered for this representation.',
        409,
      );
    const file = matches[0];
    const bytes = await this.store.readPinned(
      loaded.registration,
      file.path,
      file.sha256,
      deadline,
      1024 * 1024,
    );
    const rows = parseExactData(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      !Array.isArray(rows) ||
      rows.length > LIMITS.rows ||
      rows.some((row) => !isObject(row) || isExactNumber(row))
    )
      fail('row_budget', 'The fixture must be a bounded array of JSON objects.', 413);
    if (Date.now() >= deadline) fail('deadline', 'The fixture parse exceeded its deadline.', 408);
    return rows as ExactObject[];
  }
  async read(input: {
    snapshot: CatalogSnapshot;
    binding: ExactBinding;
    offset: number;
    limit: number;
    deadline: number;
    signal?: AbortSignal;
  }) {
    const rows = await this.all(
      await this.store.load(input.snapshot.id, input.deadline),
      input.binding,
      input.deadline,
    );
    const file = input.snapshot.lock.files.find(
      (row) => row.role === 'data' && row.identity === input.binding.representationId,
    )!;
    return {
      rows: rows.slice(input.offset, input.offset + input.limit),
      rowPositions: rows
        .slice(input.offset, input.offset + input.limit)
        .map((_, index) => input.offset + index),
      total: rows.length,
      consumed: input.binding,
      record: { uri: `urn:sha256:${file.sha256}`, sha256: file.sha256 },
    };
  }
}

const FIXTURE_RECIPES = Object.freeze({
  'urn:ddk-viewer:fixture:watershed:recipe:minimum': {
    catalog: 'watershed',
    input: 'observations',
    parameter: 'minimum_concentration',
    field: 'concentration',
    sql: 'SELECT * FROM records WHERE concentration >= $minimum_concentration;\n',
  },
  'urn:ddk-viewer:fixture:grants:recipe:minimum': {
    catalog: 'grants',
    input: 'awards',
    parameter: 'minimum_amount',
    field: 'amount',
    sql: 'SELECT * FROM records WHERE amount >= $minimum_amount;\n',
  },
});

function unavailableReason(error: ViewerError | Error | undefined, fallback: string): string {
  if (!error) return fallback;
  const message = error.message;
  return message.startsWith('The configured local owner is unavailable:')
    ? message
    : `The configured local owner is unavailable: ${message}`;
}

/** Requests bind exact catalog bytes. Opaque cursors also bind the filter and page size. */
export class CatalogAccess {
  private cursorKey = randomBytes(32);
  private fixture: FixtureReader;
  private activeOwners = 0;
  private activeLookups = 0;
  private activePaging = 0;
  private activeQueries = 0;
  private maxConcurrent: number;
  private deadlineMs: number;
  private unavailableOwners: ReadonlyMap<string, ViewerError | Error>;
  constructor(
    private store: CatalogStore,
    private adapters: ReadonlyMap<string, OwnerAdapters> = new Map(),
    options: {
      deadlineMs?: number;
      unavailableOwners?: ReadonlyMap<string, ViewerError | Error>;
      maxConcurrent?: number;
    } = {},
  ) {
    this.fixture = new FixtureReader(store);
    this.deadlineMs = options.deadlineMs ?? LIMITS.deadlineMs;
    this.unavailableOwners = options.unavailableOwners ?? new Map();
    const rawCap = options.maxConcurrent ?? 2;
    this.maxConcurrent = Number.isSafeInteger(rawCap) ? Math.max(1, Math.min(32, rawCap)) : 2;
    if (
      !Number.isSafeInteger(this.deadlineMs) ||
      this.deadlineMs < 1 ||
      this.deadlineMs > LIMITS.deadlineMs
    )
      fail('invalid_deadline', 'The read deadline must stay within the viewer budget.');
  }
  private capabilities(snapshot: CatalogSnapshot): CatalogSnapshot {
    if (snapshot.mode === 'fixture') return snapshot;
    const owner = this.adapters.get(snapshot.id);
    const unavailable = this.unavailableOwners.get(snapshot.id);
    return {
      ...snapshot,
      capabilities: {
        read: Boolean(owner?.reader),
        query: Boolean(owner?.query),
        ...(owner?.sql ? { sql: true } : {}),
        ...(owner?.evidence ? { evidence: true } : {}),
        ...(owner?.reader?.supportedDatasetIds
          ? { readDatasetIds: owner.reader.supportedDatasetIds }
          : {}),
        ...(owner?.query?.supportedRecipeIds
          ? { queryRecipeIds: owner.query.supportedRecipeIds }
          : {}),
        ...(owner?.reader?.description || owner?.query?.description
          ? { description: owner.reader?.description || owner.query?.description }
          : {}),
        ...(!owner?.reader && !owner?.query
          ? {
              reason: unavailableReason(
                unavailable,
                'Dataset descriptions and fields are available. Reading records and running queries are not connected to this portal.',
              ),
            }
          : {}),
      },
    };
  }
  /** The same explicit adapter registry controls both UI capabilities and API access. */
  async snapshot(id: string): Promise<CatalogSnapshot> {
    return this.capabilities(await this.store.snapshot(id));
  }
  /** Retrieve bounded source gaps for this catalog without scanning corpus rows. */
  async sourceGaps(
    catalogId: string,
    filter?: { sourceId?: string; reason?: string },
  ): Promise<SourceGapRecord[]> {
    text(catalogId, 'catalogId');
    const snapshot = await this.snapshot(catalogId);
    const gaps = (snapshot.sourceGaps ??
      snapshot.catalog.sourceGaps ??
      (snapshot.catalog.extensions?.['urn:ddk:source-gaps'] as any) ??
      []) as SourceGapRecord[];
    return gaps.filter((g) => {
      if (filter?.sourceId && g.sourceId !== filter.sourceId) return false;
      if (filter?.reason && g.reason !== filter.reason) return false;
      return true;
    });
  }
  /** Retrieve bounded precomputed release-wide availability summary for a version without scanning rows. */
  async availabilitySummary(
    catalogId: string,
    versionId: string,
  ): Promise<AvailabilitySummary | undefined> {
    text(catalogId, 'catalogId');
    text(versionId, 'versionId');
    const snapshot = await this.snapshot(catalogId);
    const summaries =
      snapshot.availabilitySummaries ??
      snapshot.catalog.availabilitySummaries ??
      (snapshot.catalog.extensions?.['urn:ddk:availability'] as any) ??
      {};
    const summary = summaries[versionId];
    if (!summary) return undefined;
    if (summary instanceof AvailabilitySummary) return summary;
    return AvailabilitySummary.fromJSON(summary);
  }
  /** Execute or resolve a typed compound-key row action with composite scope preservation. */
  async rowAction(request: {
    catalogId: string;
    catalogSha256?: string;
    action: RowActionDefinition | Record<string, unknown>;
    row: ExactObject;
    context?: RowActionContext | Record<string, unknown>;
  }): Promise<RowActionOutcome> {
    if (!isObject(request) || !isObject(request.action) || !isObject(request.row)) {
      fail('invalid_request', 'A rowAction request requires action and row objects.');
    }
    const deadline = Date.now() + this.deadlineMs;
    const loaded = request.catalogSha256
      ? await this.selected(request.catalogId, request.catalogSha256, deadline)
      : await this.store.load(request.catalogId, deadline);
    const snapshot = this.capabilities(loaded.snapshot);

    const action =
      request.action instanceof RowActionDefinition
        ? request.action
        : new RowActionDefinition(request.action as any);

    const invocationContext = request.context
      ? request.context instanceof RowActionContext
        ? request.context
        : new RowActionContext(request.context as any)
      : undefined;

    let boundParams: Record<string, unknown>;
    try {
      boundParams = bindRowActionParameters(action, request.row, invocationContext);
    } catch (err: any) {
      if (
        err instanceof StaleContextRefusalError ||
        err instanceof MissingCompositeScopeError ||
        err instanceof ExactTypeMismatchError ||
        (err instanceof RowActionError && err.code === 'ACTION-WHEN-MISMATCH')
      ) {
        return new RowActionOutcome({
          status: 'refused',
          refusalCode: err.code,
          refusalReason: err.message,
        });
      }
      throw err;
    }

    if (action.kind === 'inspect_row') {
      const readRes = await this.read({
        catalogId: snapshot.id,
        catalogSha256: snapshot.identity.catalogSha256,
        datasetId: action.context.datasetId,
        versionId: action.context.versionId,
        representationId: action.context.representationId,
        pointLookup: boundParams as Record<string, ExactValue>,
        limit: 10,
      });
      if (readRes.outcome === 'ambiguous' || readRes.rows.length > 1) {
        return new RowActionOutcome({
          status: 'multiple',
          records: readRes.rows,
          refusalReason: readRes.reason ?? 'Point lookup matched multiple candidate rows.',
        });
      }
      if (readRes.rows.length === 1) {
        return new RowActionOutcome({
          status: 'singular',
          records: readRes.rows,
        });
      }
      return new RowActionOutcome({
        status: 'missing',
        records: [],
      });
    }

    if (action.kind === 'related_rows') {
      if (!action.recipeId) {
        return new RowActionOutcome({
          status: 'refused',
          refusalCode: 'ACTION-RECIPE-MISSING',
          refusalReason: 'related_rows action requires recipeId.',
        });
      }
      const recipe = snapshot.catalog.recipes.find((r) => r.id === action.recipeId);
      if (!recipe) {
        return new RowActionOutcome({
          status: 'missing',
          records: [],
          refusalReason: `Recipe ${action.recipeId} not found in catalog.`,
        });
      }
      const bindings: Record<string, ExactBinding> = {};
      for (const [inputName, datasetAlias] of Object.entries(recipe.inputs)) {
        const dataset = snapshot.catalog.datasets.find(
          (d) => d.alias === datasetAlias || d.id === datasetAlias,
        );
        const version = snapshot.catalog.versions.find(
          (v) => v.dataset === dataset?.alias || v.dataset === dataset?.id,
        );
        const rep = snapshot.catalog.representations.find((r) => r.version === version?.id);
        if (dataset && version && rep) {
          bindings[inputName] = {
            datasetId: dataset.id,
            versionId: version.id,
            representationId: rep.id,
            ...(action.context.releaseId ? { releaseId: action.context.releaseId } : {}),
          };
        }
      }
      const queryRes = await this.query({
        catalogId: snapshot.id,
        catalogSha256: snapshot.identity.catalogSha256,
        recipeId: action.recipeId,
        bindings,
        parameters: boundParams as Record<string, ExactValue>,
        limit: 100,
      });
      if (queryRes.status !== 'ok') {
        return new RowActionOutcome({
          status: 'refused',
          refusalCode: 'ACTION-QUERY-FAILED',
          refusalReason: queryRes.reason ?? 'Query failed.',
        });
      }
      if (queryRes.rows.length === 1) {
        return new RowActionOutcome({
          status: 'singular',
          records: queryRes.rows,
        });
      }
      if (queryRes.rows.length > 1) {
        return new RowActionOutcome({
          status: 'multiple',
          records: queryRes.rows,
        });
      }
      return new RowActionOutcome({
        status: 'missing',
        records: [],
      });
    }

    if (action.kind === 'open_source_witness') {
      const digest = action.contentDigest?.toLowerCase().replace(/^sha256:/, '');
      const matches = snapshot.catalog.sources.filter((s) => {
        const loc = (s.content?.value as any)?.location;
        const sha = (s.content?.value as any)?.sha256;
        const uri = (s.reference?.value as any)?.source_uri ?? (s.reference?.value as any)?.uri;
        return (
          sha?.toLowerCase() === digest ||
          uri === action.sourceUri ||
          loc === action.sourceUri
        );
      });
      if (matches.length === 0) {
        return new RowActionOutcome({
          status: 'missing',
          records: [],
          refusalReason: 'No retained original matches source locator.',
        });
      }
      if (matches.length > 1) {
        return new RowActionOutcome({
          status: 'refused',
          refusalCode: 'ACTION-WITNESS-AMBIGUOUS',
          refusalReason: 'Multiple matching source witnesses found; refusal to arbitrarily choose.',
        });
      }
      const witness = matches[0];
      return new RowActionOutcome({
        status: 'singular',
        records: [request.row],
        sourceWitness: {
          uri: action.sourceUri,
          digest: action.contentDigest,
          sourceVersion: action.sourceVersion,
          sourceId: witness.id,
          locator: action.locator?.toJSON(),
        },
      });
    }

    if (action.kind === 'explain_join') {
      const joinExp = (action as any).joinExplanation;
      return new RowActionOutcome({
        status: 'singular',
        records: [request.row],
        ...(joinExp ? { joinExplanation: joinExp } : {}),
      });
    }

    return new RowActionOutcome({
      status: 'refused',
      refusalCode: 'ACTION-KIND-UNSUPPORTED',
      refusalReason: `Unsupported action kind: ${action.kind}`,
    });
  }
  async evidence(request: {
    catalogId: string;
    catalogSha256: string;
    record: RecordRef;
  }): Promise<EvidenceResult> {
    const deadline = Date.now() + this.deadlineMs;
    if (!isObject(request) || !isObject(request.record))
      fail('invalid_request', 'An exact catalog and evidence record are required.');
    text(request.record.uri, 'record.uri');
    if (typeof request.record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(request.record.sha256))
      fail('invalid_request', 'The exact evidence SHA-256 is required.');
    const { snapshot } = await this.selected(request.catalogId, request.catalogSha256, deadline);
    const reader = this.adapters.get(snapshot.id)?.evidence;
    if (!reader) {
      const unavailable = this.unavailableOwners.get(snapshot.id);
      if (unavailable) {
        fail(
          unavailable instanceof ViewerError ? unavailable.code : 'owner_unavailable',
          unavailableReason(unavailable, 'This catalog has no registered evidence reader.'),
          unavailable instanceof ViewerError ? unavailable.status : 503,
        );
      }
      fail('evidence_unavailable', 'This catalog has no registered evidence reader.', 404);
    }
    const result = await this.callOwner(
      (signal) => reader({ record: request.record, deadline, signal }),
      deadline,
    );
    if (
      !isObject(result) ||
      !isObject(result.record) ||
      result.record.uri !== request.record.uri ||
      result.record.sha256 !== request.record.sha256
    )
      fail(
        'evidence_mismatch',
        'The owner evidence response does not match the requested record.',
        409,
      );
    return resultBudget(result);
  }
  /** A timed-out owner still holds its concurrency slot until its promise settles. */
  private async callOwner<T>(
    run: (signal: AbortSignal) => Promise<T>,
    deadline: number,
    bucket: 'default' | 'lookup' | 'paging' | 'query' = 'default',
  ): Promise<T> {
    if (bucket === 'lookup') {
      if (this.activeLookups >= Math.max(this.maxConcurrent, 32))
        fail('owner_busy', 'Too many concurrent point lookups remain unsettled. Retry shortly.', 503);
    } else if (bucket === 'paging') {
      if (this.activePaging >= Math.max(this.maxConcurrent, 16))
        fail('owner_busy', 'Too many concurrent paged reads remain unsettled. Retry shortly.', 503);
    } else if (bucket === 'query') {
      if (this.activeQueries >= Math.max(this.maxConcurrent, 4))
        fail('owner_busy', 'Too many concurrent queries remain unsettled. Retry shortly.', 503);
    } else if (this.activeOwners >= this.maxConcurrent) {
      fail(
        'owner_busy',
        'Two owner reads remain unsettled. Retry after the owner reports completion.',
        503,
      );
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (bucket === 'lookup') this.activeLookups++;
    else if (bucket === 'paging') this.activePaging++;
    else if (bucket === 'query') this.activeQueries++;
    else this.activeOwners++;
    const running = Promise.resolve()
      .then(() => run(controller.signal))
      .finally(() => {
        if (bucket === 'lookup') this.activeLookups--;
        else if (bucket === 'paging') this.activePaging--;
        else if (bucket === 'query') this.activeQueries--;
        else this.activeOwners--;
      });
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          controller.abort();
          reject(
            new ViewerError(
              'owner_deadline',
              'The owner read deadline elapsed. Cancellation was requested; completion remains unknown.',
              408,
            ),
          );
        },
        Math.max(1, deadline - Date.now()),
      );
    });
    try {
      return await Promise.race([running, expired]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async selected(id: string, catalogSha256: string, deadline: number) {
    text(id, 'catalogId');
    text(catalogSha256, 'catalogSha256');
    const loaded = await this.store.load(id, deadline);
    if (loaded.snapshot.identity.catalogSha256 !== catalogSha256)
      fail('catalog_mismatch', 'The request does not match the exact selected catalog bytes.', 409);
    return { ...loaded, snapshot: this.capabilities(loaded.snapshot) };
  }
  private cursor(scope: string, offset: number): string {
    const payload = Buffer.from(JSON.stringify({ scope, offset })).toString('base64url');
    return `${payload}.${createHmac('sha256', this.cursorKey).update(payload).digest('base64url')}`;
  }
  private offset(cursor: unknown, scope: string): number {
    if (cursor === undefined) return 0;
    if (
      typeof cursor !== 'string' ||
      cursor.length > 1024 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)
    )
      fail('invalid_cursor', 'The page cursor is invalid.');
    const [payload, signature] = cursor.split('.'),
      expected = createHmac('sha256', this.cursorKey).update(payload).digest();
    const received = Buffer.from(signature, 'base64url');
    if (received.length !== expected.length || !timingSafeEqual(received, expected))
      fail('invalid_cursor', 'The page cursor is invalid or belongs to another server process.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (decoded.scope !== scope || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0)
      fail(
        'cursor_mismatch',
        'The page cursor does not match this exact binding, filter and page size.',
        409,
      );
    return decoded.offset;
  }
  async read(
    request: ExtendedReadRequest,
  ): Promise<ReadResult & { outcome?: ReadOutcome }> {
    const deadline = Date.now() + this.deadlineMs;
    if (!isObject(request)) fail('invalid_request', 'A read request object is required.');
    const loaded = await this.selected(request.catalogId, request.catalogSha256, deadline),
      snapshot = loaded.snapshot;
    const binding: ExactBinding = {
      datasetId: request.datasetId,
      versionId: request.versionId,
      representationId: request.representationId,
      ...(request.releaseId !== undefined ? { releaseId: request.releaseId } : {}),
    };
    const checked = checkedBinding(snapshot, binding);
    if (checked.refusal) return checked.refusal;
    const limit = pageLimit(request.limit);
    checkedFilter(request.filter);
    const reqColumns = checkedColumns(request.columns);
    const baseFilters = checkedFilters(request.filters) ?? [];
    const reqSort = checkedSort(request.sort);
    let isPointLookup = false;
    const pointFilters: StructuredFilterSpec[] = [];
    if (request.pointLookup !== undefined) {
      if (typeof request.pointLookup === 'boolean') {
        isPointLookup = request.pointLookup;
      } else if (isObject(request.pointLookup) && !Array.isArray(request.pointLookup)) {
        const entries = Object.entries(request.pointLookup);
        if (entries.length === 0 || entries.length > 16)
          fail('invalid_filter', 'pointLookup key mapping must have 1 to 16 fields.');
        isPointLookup = true;
        for (const [column, value] of entries) {
          if (!column || column.length > 128)
            fail('invalid_filter', 'pointLookup key name is invalid.');
          pointFilters.push({ column, op: 'eq', value });
        }
      } else {
        fail('invalid_filter', 'pointLookup must be a boolean or key-value lookup object.');
      }
    }
    const reqFilters = [...baseFilters, ...pointFilters];
    if (isPointLookup && reqFilters.length === 0 && !request.filter) {
      fail('invalid_filter', 'pointLookup requires key filter predicates.');
    }

    const disclosedCols = disclosedDatasetColumns(snapshot, binding.datasetId);
    const withheldSet = withheldDatasetColumns(snapshot, binding.datasetId);
    if (disclosedCols !== undefined) {
      if (disclosedCols.length === 0)
        return empty(
          binding,
          'refused',
          'No columns of this dataset are disclosed in this catalog view.',
        );
      const allowedSet = new Set(disclosedCols);
      if (reqColumns && reqColumns.some((col) => !allowedSet.has(col)))
        fail('disclosure_refused', 'Requested column is withheld from this catalog view.', 403);
      if (reqFilters.some((flt) => !allowedSet.has(flt.column)))
        fail('disclosure_refused', 'Filter column is withheld from this catalog view.', 403);
      if (reqSort && reqSort.some((s) => !allowedSet.has(s.column)))
        fail('disclosure_refused', 'Sort column is withheld from this catalog view.', 403);
      if (request.filter) {
        for (const step of request.filter.path) {
          if ('field' in step && !allowedSet.has(step.field))
            fail('disclosure_refused', 'Filter field is withheld from this catalog view.', 403);
        }
      }
    } else if (withheldSet.size > 0) {
      if (reqColumns && reqColumns.some((col) => withheldSet.has(col)))
        fail('disclosure_refused', 'Requested column is withheld from this catalog view.', 403);
      if (reqFilters.some((flt) => withheldSet.has(flt.column)))
        fail('disclosure_refused', 'Filter column is withheld from this catalog view.', 403);
      if (reqSort && reqSort.some((s) => withheldSet.has(s.column)))
        fail('disclosure_refused', 'Sort column is withheld from this catalog view.', 403);
      if (request.filter) {
        for (const step of request.filter.path) {
          if ('field' in step && withheldSet.has(step.field))
            fail('disclosure_refused', 'Filter field is withheld from this catalog view.', 403);
        }
      }
    }
    const effectiveColumns = reqColumns ?? disclosedCols;
    const hasStructured =
      Boolean(reqColumns) || reqFilters.length > 0 || Boolean(reqSort) || isPointLookup;

    const scopePayload: Record<string, unknown> = {
      catalogSha256: request.catalogSha256,
      binding,
      filter: request.filter,
      limit,
    };
    if (reqColumns) scopePayload.columns = reqColumns;
    if (reqFilters.length > 0) scopePayload.filters = reqFilters;
    if (reqSort) scopePayload.sort = reqSort;
    if (isPointLookup) scopePayload.pointLookup = true;
    const scope = sha256(JSON.stringify(scopePayload));
    let offset = this.offset(request.cursor, scope);
    if (request.cursor === undefined && request.offset !== undefined) {
      if (
        typeof request.offset !== 'number' ||
        !Number.isSafeInteger(request.offset) ||
        request.offset < 0
      ) {
        fail('invalid_request', 'offset must be a non-negative safe integer.', 400);
      }
      offset = request.offset;
    }
    const reader: OwnerReader | undefined =
      loaded.registration.mode === 'fixture'
        ? this.fixture
        : this.adapters.get(snapshot.id)?.reader;
    if (!reader)
      return empty(
        binding,
        'refused',
        unavailableReason(
          this.unavailableOwners.get(snapshot.id),
          'No qualified owner reader is registered for this application catalog.',
        ),
      );
    if (reader.supportedDatasetIds && !reader.supportedDatasetIds.includes(binding.datasetId))
      return empty(
        binding,
        'refused',
        'This dataset is outside the registered owner reader scope.',
      );
    let page: {
      rows: ExactObject[];
      rowPositions: number[];
      rowOrder?: ReadResult['rowOrder'];
      total?: number;
      hasMore?: boolean;
      outcome?: ReadOutcome;
      reason?: string;
      consumed: ExactBinding;
      record?: RecordRef;
      details?: ExactObject;
    };
    if ((request.filter || hasStructured) && reader === this.fixture) {
      const rows = await this.fixture.all(loaded, binding, deadline);
      let matches = rows
        .map((row, index) => ({ row, index }))
        .filter((item) => {
          if (
            request.filter &&
            !fieldValues(item.row, request.filter.path).some((value) =>
              exactEqual(value, request.filter!.equals),
            )
          )
            return false;
          return reqFilters.every((flt) => rowMatchesFilterSpec(item.row, flt));
        });
      if (reqSort && reqSort.length > 0) {
        matches = [...matches].sort((a, b) => {
          for (const key of reqSort) {
            const cmp = compareExactValues(
              exactObjectField(a.row, key.column),
              exactObjectField(b.row, key.column),
            );
            if (cmp !== 0) return key.direction === 'desc' ? -cmp : cmp;
          }
          return a.index - b.index;
        });
      }
      const file = snapshot.lock.files.find(
        (row) => row.role === 'data' && row.identity === binding.representationId,
      )!;
      if (isPointLookup && matches.length > 1) {
        page = {
          rows: [],
          rowPositions: [],
          total: matches.length,
          hasMore: false,
          outcome: 'ambiguous',
          reason: `Point lookup matched ${matches.length} rows instead of at most 1.`,
          consumed: binding,
          record: { uri: `urn:sha256:${file.sha256}`, sha256: file.sha256 },
        };
      } else {
        const selected = matches.slice(offset, offset + limit);
        page = {
          rows: selected.map((item) => projectExactRow(item.row, effectiveColumns)),
          rowPositions: reqSort?.length
            ? selected.map((_, idx) => offset + idx)
            : selected.map((item) => item.index),
          ...(reqSort?.length ? { rowOrder: 'query-result' as const } : {}),
          total: matches.length,
          consumed: binding,
          record: { uri: `urn:sha256:${file.sha256}`, sha256: file.sha256 },
        };
      }
    } else {
      if (request.filter)
        return empty(
          binding,
          'refused',
          'This owner adapter has not declared support for generic filters.',
        );
      if (hasStructured && reader !== this.fixture && !reader.supportsStructuredRead)
        return empty(
          binding,
          'refused',
          'This owner adapter has not declared support for structured filters, projection, or sorting.',
        );
      if (reader === this.fixture)
        page = await this.fixture.read({ snapshot, binding, offset, limit, deadline });
      else {
        let attempt: RecordRef | undefined;
        const bucket = isPointLookup ? 'lookup' : hasStructured ? 'paging' : 'default';
        try {
          page = await this.callOwner(
            (signal) =>
              reader.read({
                snapshot,
                binding,
                offset,
                limit,
                ...(effectiveColumns ? { columns: effectiveColumns } : {}),
                ...(reqFilters.length > 0 ? { filters: reqFilters } : {}),
                ...(reqSort ? { sort: reqSort } : {}),
                ...(isPointLookup ? { pointLookup: true } : {}),
                deadline,
                signal,
                onAttempt: (record) => {
                  attempt = record;
                },
              }),
            deadline,
            bucket,
          );
        } catch (error) {
          if (
            error instanceof ViewerError &&
            ['owner_deadline', 'owner_busy', 'native_read_unknown'].includes(error.code)
          )
            return {
              ...empty(binding, 'unknown', error.message),
              ...(hasStructured ? { outcome: 'interrupted' as const } : {}),
              ...(attempt ? { attempt } : {}),
            };
          throw error;
        }
      }
    }
    if (effectiveColumns && page.rows.length > 0) {
      page = { ...page, rows: page.rows.map((r) => projectExactRow(r, effectiveColumns)) };
    } else if (withheldSet.size > 0 && page.rows.length > 0) {
      page = { ...page, rows: page.rows.map((r) => omitExactColumns(r, withheldSet)) };
    }
    if (page.outcome === 'incomplete' || page.outcome === 'interrupted') {
      return {
        ...empty(binding, 'unknown', page.reason ?? 'The bounded read did not complete.'),
        outcome: page.outcome,
        ...(page.record ? { attempt: page.record } : {}),
        ...(page.details
          ? {
              readEvidence: {
                kind: reader === this.fixture ? 'fixture' : 'owner',
                consumed: page.consumed,
                details: page.details,
              },
            }
          : {}),
      };
    }
    if (page.outcome === 'ambiguous') {
      return resultBudget({
        status: 'ok' as const,
        outcome: 'ambiguous' as const,
        reason: page.reason ?? 'Point lookup matched multiple candidate rows.',
        binding,
        rows: [],
        rowPositions: [],
        columns: [],
        returned: 0,
        ...(page.total !== undefined ? { total: page.total } : {}),
        hasMore: false,
        continuation: 'complete' as const,
        transport: TRANSPORT,
        readEvidence: {
          kind: reader === this.fixture ? 'fixture' : 'owner',
          consumed: page.consumed,
          ...(page.record ? { record: page.record } : {}),
          ...(page.details !== undefined ? { details: page.details } : {}),
        },
        ...(checked.release ? { release: checked.release } : {}),
      });
    }
    const details = validatePage(page, limit, offset);
    if (!sameBinding(page.consumed, binding))
      fail(
        'adapter_binding',
        'The owner receipt does not identify the exact requested input.',
        409,
      );
    const continuation =
      page.total !== undefined
        ? offset + page.rows.length < page.total
          ? 'more'
          : 'complete'
        : page.hasMore !== undefined
          ? page.hasMore
            ? 'more'
            : 'complete'
          : 'unknown';
    const computedOutcome: ReadOutcome =
      page.outcome ??
      (continuation === 'more'
        ? 'more'
        : continuation === 'complete'
          ? page.rows.length === 0
            ? 'exhausted_empty'
            : 'complete'
          : 'interrupted');
    return resultBudget({
      status: 'ok',
      ...(hasStructured || page.outcome ? { outcome: computedOutcome } : {}),
      binding,
      rows: page.rows,
      rowPositions: page.rowPositions,
      ...(page.rowOrder
        ? { rowOrder: page.rowOrder }
        : reader === this.fixture
          ? { rowOrder: 'source-row' as const }
          : {}),
      columns: rowColumns(page.rows),
      returned: page.rows.length,
      ...(page.total !== undefined ? { total: page.total } : {}),
      ...(continuation !== 'unknown' ? { hasMore: continuation === 'more' } : {}),
      continuation,
      ...(continuation === 'more'
        ? { nextCursor: this.cursor(scope, offset + page.rows.length) }
        : {}),
      transport: TRANSPORT,
      readEvidence: {
        kind: reader === this.fixture ? 'fixture' : 'owner',
        consumed: page.consumed,
        ...(page.record ? { record: page.record } : {}),
        ...(details !== undefined ? { details } : {}),
      },
      ...(checked.release ? { release: checked.release } : {}),
    });
  }
  async sql(
    request: ExtendedSqlRequest,
  ): Promise<QueryResult & { plan?: string[] }> {
    const deadline = Date.now() + this.deadlineMs;
    if (
      !isObject(request) ||
      !isObject(request.bindings) ||
      typeof request.sql !== 'string' ||
      !request.sql.trim() ||
      Buffer.byteLength(request.sql) > LIMITS.requestBytes
    )
      fail('invalid_request', 'Supply bounded SQL and explicit input versions.');
    if (!isReadOnlySqlStart(request.sql))
      fail('invalid_sql', 'Only read-only SELECT or WITH SQL queries are permitted.', 400);
    if (request.explain !== undefined && typeof request.explain !== 'boolean')
      fail('invalid_request', 'explain must be a boolean if supplied.', 400);
    if (request.columnsByBinding !== undefined && (!isObject(request.columnsByBinding) || Array.isArray(request.columnsByBinding)))
      fail('invalid_request', 'columnsByBinding must be an object mapping table names to column arrays.', 400);
    const { snapshot } = await this.selected(request.catalogId, request.catalogSha256, deadline);
    const names = Object.keys(request.bindings);
    if (
      !names.length ||
      names.length > 32 ||
      names.some((name) => name.length > 128 || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name))
    )
      fail('invalid_binding', 'Bind between 1 and 32 SQL table names.');
    if (request.columnsByBinding) {
      const boundSet = new Set(names);
      for (const key of Object.keys(request.columnsByBinding)) {
        if (!boundSet.has(key)) {
          fail('invalid_binding', `columnsByBinding references unbound SQL table ${key}.`, 400);
        }
      }
    }
    const columnsByBinding: Record<string, string[]> = {};
    for (const [alias, binding] of Object.entries(request.bindings)) {
      const checked = checkedBinding(snapshot, binding);
      if (checked.refusal) return { ...checked.refusal, bindings: request.bindings };
      const disclosedCols = disclosedDatasetColumns(snapshot, binding.datasetId);
      const withheldSet = withheldDatasetColumns(snapshot, binding.datasetId);
      const reqCols = request.columnsByBinding
        ? checkedColumns(request.columnsByBinding[alias])
        : undefined;
      if (disclosedCols !== undefined) {
        if (disclosedCols.length === 0) {
          fail(
            'disclosure_refused',
            `Dataset ${alias} has no disclosed columns available for SQL querying.`,
            403,
          );
        }
        const allowedSet = new Set(disclosedCols);
        if (reqCols && reqCols.some((c) => !allowedSet.has(c))) {
          fail('disclosure_refused', 'Requested SQL column is withheld from this catalog view.', 403);
        }
        columnsByBinding[alias] = reqCols ?? disclosedCols;
      } else if (withheldSet.size > 0 && reqCols) {
        if (reqCols.some((c) => withheldSet.has(c))) {
          fail('disclosure_refused', 'Requested SQL column is withheld from this catalog view.', 403);
        }
        columnsByBinding[alias] = reqCols;
      } else if (reqCols) {
        columnsByBinding[alias] = reqCols;
      }
    }
    const limit = pageLimit(request.limit),
      sql = Buffer.from(request.sql, 'utf8');
    const owner = this.adapters.get(snapshot.id)?.sql;
    const refusal = (status: 'refused' | 'unknown', reason: string): QueryResult => ({
      status,
      reason,
      bindings: request.bindings,
      rows: [],
      columns: [],
      returned: 0,
      transport: TRANSPORT,
    });
    if (!owner)
      return refusal(
        'refused',
        unavailableReason(
          this.unavailableOwners.get(snapshot.id),
          'Local SQL is not connected to this catalog.',
        ),
      );
    let attempt: RecordRef | undefined;
    let answer: QueryResult & { plan?: string[] };
    try {
      answer = await this.callOwner(
        (signal) =>
          owner.query({
            snapshot,
            bindings: request.bindings,
            ...(Object.keys(columnsByBinding).length > 0 ? { columnsByBinding } : {}),
            ...(request.explain ? { explain: true } : {}),
            sql,
            limit,
            deadline,
            signal,
            onAttempt: (record) => {
              attempt = record;
            },
          }),
        deadline,
      );
    } catch (error) {
      if (
        error instanceof ViewerError &&
        ['owner_deadline', 'owner_busy', 'native_read_unknown'].includes(error.code)
      )
        return { ...refusal('unknown', error.message), ...(attempt ? { attempt } : {}) };
      throw error;
    }
    if (
      !isObject(answer) ||
      !['ok', 'unknown', 'refused'].includes(answer.status) ||
      answer.transport !== TRANSPORT ||
      !isObject(answer.bindings) ||
      Object.keys(answer.bindings).length !== names.length ||
      names.some((name) => !sameBinding(answer.bindings[name], request.bindings[name]))
    )
      fail('adapter_binding', 'The SQL receipt differs from the selected inputs.', 409);
    validatePage({ ...answer, rowPositions: answer.rowPositions ?? [] }, limit);
    if (
      answer.returned !== answer.rows.length ||
      (answer.status !== 'ok' && answer.rows.length) ||
      (answer.status === 'ok' &&
        (answer.execution?.kind !== 'owner' || answer.execution.sqlSha256 !== sha256(sql)))
    )
      fail('adapter_receipt', 'The SQL result lacks an exact execution receipt.', 409);
    return resultBudget(answer);
  }
  async query(request: QueryRequest): Promise<QueryResult> {
    const deadline = Date.now() + this.deadlineMs;
    if (!isObject(request) || !isObject(request.bindings) || !isObject(request.parameters))
      fail('invalid_request', 'Recipe bindings and exact parameters are required.');
    text(request.recipeId, 'recipeId');
    const loaded = await this.selected(request.catalogId, request.catalogSha256, deadline),
      { snapshot } = loaded;
    const recipe = snapshot.catalog.recipes.find((row) => row.id === request.recipeId);
    if (!recipe) fail('unknown_recipe', 'This recipe is absent from the selected catalog.', 404);
    const supported = this.adapters.get(snapshot.id)?.query?.supportedRecipeIds;
    if (loaded.registration.mode !== 'fixture' && supported && !supported.includes(recipe.id))
      return {
        status: 'refused',
        reason: 'This recipe is outside the registered owner query scope.',
        bindings: request.bindings,
        rows: [],
        columns: [],
        returned: 0,
        transport: TRANSPORT,
      };
    const names = Object.keys(recipe.inputs).sort(),
      bound = Object.keys(request.bindings).sort();
    if (Object.values(recipe.inputs).some((target) => isObject(target) && 'catalog' in target))
      return {
        status: 'refused',
        reason:
          'This recipe binds a cross-catalog input from a peer catalog and cannot execute inside a single-catalog view.',
        bindings: request.bindings,
        rows: [],
        columns: [],
        returned: 0,
        transport: TRANSPORT,
      };
    if (names.length !== bound.length || names.some((name, index) => name !== bound[index]))
      fail(
        'recipe_inputs',
        'Bind exactly the recipe execution inputs. Context relationships do not add inputs.',
        409,
      );
    const bindings: Record<string, ExactBinding> = Object.create(null);
    for (const name of names) {
      const supplied = request.bindings[name];
      if (
        request.releaseId !== undefined &&
        supplied.releaseId !== undefined &&
        request.releaseId !== supplied.releaseId
      )
        fail(
          'release_mismatch',
          'The input release differs from the requested query release.',
          409,
        );
      const binding =
        request.releaseId !== undefined ? { ...supplied, releaseId: request.releaseId } : supplied;
      const result = checkedBinding(snapshot, binding);
      if (result.refusal) return { ...result.refusal, bindings: request.bindings };
      const dataset = snapshot.catalog.datasets.find((row) => row.id === binding.datasetId)!;
      const expectedInput = recipe.inputs[name];
      if (typeof expectedInput !== 'string' || dataset.alias !== expectedInput)
        fail('recipe_inputs', 'A recipe input is bound to a different logical dataset.', 409);
      bindings[name] = binding;
    }
    const requiredRelationships = snapshot.catalog.relationships.filter((row) =>
      recipe.relationships.includes(row.id),
    );
    if (requiredRelationships.length !== recipe.relationships.length)
      fail('recipe_relationships', 'A required recipe relationship is absent.', 409);
    if (
      requiredRelationships.some(
        (row) =>
          !['same_release', 'version_pair'].includes(row.scope) ||
          'external' in row.target ||
          ('catalog' in row.target && row.target.catalog !== undefined),
      )
    )
      return {
        status: 'unknown',
        reason:
          'The recipe requires a relationship scope that the pinned DDK resolver cannot bind. A project-specific scope resolver is required.',
        bindings,
        rows: [],
        columns: [],
        returned: 0,
        transport: TRANSPORT,
      };
    if (requiredRelationships.some((row) => row.scope === 'same_release')) {
      const releaseId = request.releaseId;
      text(releaseId, 'releaseId');
      const release = snapshot.catalog.releases.find((row) => row.id === releaseId);
      if (
        !release ||
        release.membership !== 'complete' ||
        Object.values(bindings).some((binding) => !release.members.includes(binding.versionId))
      )
        fail(
          'release_mismatch',
          'Same-release recipe inputs must belong to one explicit complete release.',
          409,
        );
    }
    const limit = pageLimit(request.limit);
    const nativeQuery = this.adapters.get(snapshot.id)?.query;
    if (loaded.registration.mode !== 'fixture') {
      if (!nativeQuery)
        return {
          status: 'refused',
          reason: unavailableReason(
            this.unavailableOwners.get(snapshot.id),
            'No qualified owner query adapter is registered for this application catalog.',
          ),
          bindings,
          rows: [],
          columns: [],
          returned: 0,
          transport: TRANSPORT,
        };
      const sql = await this.store.companion(snapshot.id, request.catalogSha256, recipe.sql);
      let result: QueryResult;
      let attempt: RecordRef | undefined;
      try {
        result = await this.callOwner(
          (signal) =>
            nativeQuery.query({
              snapshot,
              recipeId: recipe.id,
              bindings,
              parameters: request.parameters,
              sql,
              limit,
              deadline,
              signal,
              onAttempt: (record) => {
                attempt = record;
              },
            }),
          deadline,
          'query',
        );
      } catch (error) {
        if (
          error instanceof ViewerError &&
          ['owner_deadline', 'owner_busy', 'native_read_unknown'].includes(error.code)
        )
          return {
            status: 'unknown',
            reason: error.message,
            bindings,
            rows: [],
            columns: [],
            returned: 0,
            transport: TRANSPORT,
            ...(attempt ? { attempt } : {}),
          };
        throw error;
      }
      if (
        !isObject(result) ||
        !['ok', 'unknown', 'refused'].includes(result.status) ||
        result.transport !== TRANSPORT ||
        !isObject(result.bindings) ||
        Object.keys(result.bindings).length !== names.length ||
        names.some((name) => !sameBinding(result.bindings[name], bindings[name]))
      )
        fail(
          'adapter_binding',
          'The owner query receipt differs from its exact requested inputs.',
          409,
        );
      validatePage(
        {
          ...result,
          rowPositions:
            result.rowPositions ??
            (result.status !== 'ok' && result.rows.length === 0 ? [] : undefined),
        },
        limit,
      );
      if (
        result.returned !== result.rows.length ||
        (result.status !== 'ok' && result.rows.length !== 0) ||
        (result.status === 'ok' &&
          (!result.execution ||
            result.execution.kind !== 'owner' ||
            result.execution.recipeId !== recipe.id ||
            result.execution.sqlSha256 !== sha256(sql)))
      )
        fail('adapter_receipt', 'The owner query result has an invalid execution receipt.', 409);
      return resultBudget({ ...result, columns: rowColumns(result.rows) });
    }
    const sql = await this.store.companion(snapshot.id, request.catalogSha256, recipe.sql);
    const registered = FIXTURE_RECIPES[recipe.id as keyof typeof FIXTURE_RECIPES];
    if (
      !registered ||
      registered.catalog !== snapshot.id ||
      recipe.sql !== `recipes/${registered.input}-minimum.sql` ||
      sql.toString('utf8') !== registered.sql ||
      names.length !== 1 ||
      names[0] !== 'records' ||
      recipe.inputs.records !== registered.input
    )
      fail(
        'unregistered_recipe',
        'The fixture evaluator refuses an unregistered or changed recipe companion.',
        409,
      );
    const parameters = Object.keys(request.parameters);
    if (parameters.length !== 1 || parameters[0] !== registered.parameter)
      fail('invalid_parameters', 'Supply exactly the declared recipe parameter.');
    const raw = request.parameters[registered.parameter];
    const minimum = isExactNumber(raw)
      ? raw.$number
      : typeof raw === 'string' && validNumber(raw)
        ? raw
        : undefined;
    if (minimum === undefined)
      fail(
        'invalid_parameters',
        'Enter the recipe number as an exact numeric string or $number value.',
      );
    const rows = await this.fixture.all(loaded, bindings.records, deadline);
    const matches = rows
      .map((row, index) => ({ row, index }))
      .filter((item) => {
        const value = exactObjectField(item.row, registered.field);
        return isExactNumber(value) && compareExactNumbers(value.$number, minimum) >= 0;
      });
    const selected = matches.slice(0, limit);
    return resultBudget({
      status: 'ok',
      bindings,
      rows: selected.map((item) => item.row),
      rowPositions: selected.map((item) => item.index),
      columns: rowColumns(selected.map((item) => item.row)),
      returned: selected.length,
      total: matches.length,
      transport: TRANSPORT,
      execution: {
        kind: 'fixture',
        recipeId: recipe.id,
        sqlSha256: sha256(sql),
        inputs: names,
        contextualRelationships: recipe.contextualRelationships ?? [],
      },
    });
  }
}
