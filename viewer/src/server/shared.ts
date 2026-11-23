import {
  exactObjectEntries,
  isExactNumber,
  isObject,
} from '../domain/exact';
import type {
  CatalogSnapshot,
  ExactBinding,
  ExactObject,
  ExactValue,
  ReadResult,
} from '../domain/types';

export const ASSEMBLY = 'urn:ddk:catalog:assembly';
export const OUTPUT_SET = 'urn:ddk:catalog:output-set';
export const TRANSPORT = 'ddk-exact-json-v1' as const;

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

export const LIMITS = Object.freeze({
  lockBytes: 4 * 1024 * 1024,
  fileBytes: 16 * 1024 * 1024,
  retainedBytes: 128 * 1024 * 1024,
  files: 2048,
  catalogs: 32,
  parsedCatalogs: 2,
  rows: 10_000,
  pageRows: 100,
  resultBytes: 512 * 1024,
  requestBytes: 64 * 1024,
  deadlineMs: 5000,
});

export class ViewerError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export function fail(code: string, message: string, status = 400): never {
  throw new ViewerError(code, message, status);
}

export function isHttpErrorLike(
  error: unknown,
): error is Error & { readonly code: string; readonly status: number } {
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
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > LIMITS.pageRows
  )
    fail('page_budget', `Page size must be an integer from 1 to ${LIMITS.pageRows}.`);
  return value;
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

const VALID_FILTER_OPS = new Set<StructuredFilterOp>(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in']);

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
      fail('invalid_filter', `Unsupported filter operator: ${String(item.op)}`);
    if (!Object.hasOwn(item, 'value'))
      fail('invalid_filter', 'Each filter requires a comparison value.');
    if (
      item.op === 'in' &&
      (!Array.isArray(item.value) || item.value.length === 0 || item.value.length > 256)
    )
      fail('invalid_filter', 'Filter operator "in" requires a bounded non-empty array of values.');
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
      fail('invalid_sort', 'Each sort key requires a valid column name.');
    const dir = item.direction === undefined ? 'asc' : item.direction;
    if (dir !== 'asc' && dir !== 'desc')
      fail('invalid_sort', 'Sort direction must be "asc" or "desc".');
    return { column: item.column, direction: dir };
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

export function disclosedDatasetColumns(
  snapshot: CatalogSnapshot,
  datasetId: string,
): string[] | undefined {
  const ds = snapshot.catalog.datasets.find((d) => d.id === datasetId || d.alias === datasetId);
  if (!ds) return undefined;
  const dsAny = ds as Record<string, unknown>;
  if (dsAny.disclosure === 'withheld') return [];
  const assembly = (snapshot.catalog.extensions?.[ASSEMBLY] ?? {}) as Record<string, unknown>;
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

export function withheldDatasetColumns(snapshot: CatalogSnapshot, datasetId: string): Set<string> {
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

export function enforceColumnDisclosure(
  snapshot: CatalogSnapshot,
  datasetId: string,
  reqColumns: readonly string[] | undefined,
  reqFilters: readonly StructuredFilterSpec[],
  reqSort: readonly StructuredSortSpec[] | undefined,
  legacyFilter?: { path: Array<{ field?: string; each?: boolean }> },
): { disclosedCols?: string[]; withheldSet: Set<string>; emptyRefusal?: boolean } {
  const disclosedCols = disclosedDatasetColumns(snapshot, datasetId);
  const withheldSet = withheldDatasetColumns(snapshot, datasetId);
  if (disclosedCols !== undefined) {
    if (disclosedCols.length === 0) {
      return { disclosedCols, withheldSet, emptyRefusal: true };
    }
    const allowedSet = new Set(disclosedCols);
    if (reqColumns && reqColumns.some((col) => !allowedSet.has(col)))
      fail('disclosure_refused', 'Requested column is withheld from this catalog view.', 403);
    if (reqFilters.some((flt) => !allowedSet.has(flt.column)))
      fail('disclosure_refused', 'Filter column is withheld from this catalog view.', 403);
    if (reqSort && reqSort.some((s) => !allowedSet.has(s.column)))
      fail('disclosure_refused', 'Sort column is withheld from this catalog view.', 403);
    if (legacyFilter) {
      for (const step of legacyFilter.path) {
        if ('field' in step && step.field && !allowedSet.has(step.field))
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
    if (legacyFilter) {
      for (const step of legacyFilter.path) {
        if ('field' in step && step.field && withheldSet.has(step.field))
          fail('disclosure_refused', 'Filter field is withheld from this catalog view.', 403);
      }
    }
  }
  return { disclosedCols, withheldSet };
}

export function projectExactRow(row: ExactObject, columns?: readonly string[]): ExactObject {
  if (!columns) return row;
  const colSet = new Set(columns);
  const entries = exactObjectEntries(row).filter(([k]) => colSet.has(k));
  const out: Record<string, ExactValue> = {};
  for (const [k, v] of entries) out[k] = v;
  return out as ExactObject;
}

export function omitExactColumns(row: ExactObject, excluded: ReadonlySet<string>): ExactObject {
  if (excluded.size === 0) return row;
  const out: Record<string, ExactValue> = {};
  for (const [k, v] of exactObjectEntries(row)) {
    if (!excluded.has(k)) out[k] = v;
  }
  return out as ExactObject;
}

export function rowColumns(rows: ExactObject[]): string[] {
  const columns = [...new Set(rows.flatMap((row) => exactObjectEntries(row).map(([key]) => key)))];
  if (columns.length > 256)
    fail('column_budget', 'The result exceeds the supported column budget.', 413);
  return columns;
}

export function resultBudget<T>(result: T): T {
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > LIMITS.resultBytes)
    fail(
      'result_budget',
      'The result exceeds the supported response byte budget. Request fewer rows.',
      413,
    );
  return result;
}
