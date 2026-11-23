import { isObject } from '../domain/exact';
import type { CatalogSnapshot } from '../domain/types';

export const ASSEMBLY = 'urn:ddk:catalog:assembly';
export const OUTPUT_SET = 'urn:ddk:catalog:output-set';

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
