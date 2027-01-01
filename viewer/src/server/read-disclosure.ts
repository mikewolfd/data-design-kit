import { exactObjectEntries, isEscapedObject, isExactNumber, isObject } from '../domain/exact';
import { definedColumnKind, type ColumnKind } from '../domain/read-presets';
import type {
  CatalogField,
  CatalogSnapshot,
  ExactObject,
  ExactValue,
  FieldPath,
} from '../domain/types';
import type { CatalogMetadata, SearchSnapshot } from './ports';
import { ASSEMBLY, fail, type StructuredFilterSpec, type StructuredSortSpec } from './shared';

export { definedColumnKind, type ColumnKind };

export function filterDisclosedFieldPaths(
  paths: unknown,
  withheld: ReadonlySet<string>,
  names?: ReadonlySet<string>,
): FieldPath[] {
  if (!Array.isArray(paths)) return [];
  return paths.filter(
    (path): path is [{ field: string }, ...FieldPath] =>
      Array.isArray(path) &&
      isObject(path[0]) &&
      typeof path[0].field === 'string' &&
      !withheld.has(path[0].field) &&
      (!names || names.has(path[0].field)) &&
      path.every(
        (step) =>
          isObject(step) &&
          Object.keys(step).length === 1 &&
          (typeof step.field === 'string' || step.each === true),
      ),
  );
}

export function disclosedDatasetFieldPaths(
  snapshot: CatalogMetadata,
  datasetId: string,
): FieldPath[] | undefined {
  if (snapshot.audience === 'local') return undefined;
  const dataset = snapshot.catalog.datasets.find(
    (d) => d.id === datasetId || d.alias === datasetId,
  );
  if (!dataset || (dataset as Record<string, unknown>).disclosure === 'withheld') return [];
  const assembly = snapshot.catalog.extensions?.[ASSEMBLY];
  const paths =
    isObject(assembly) && isObject(assembly.disclosedDefinitionPaths)
      ? assembly.disclosedDefinitionPaths[dataset.alias]
      : undefined;
  if (!Array.isArray(paths)) return [];
  const withheld = withheldDatasetColumns(snapshot, datasetId);
  const properties = snapshot.definitions?.[dataset.alias]?.properties;
  const names = properties && new Set(properties.map(({ name }) => name));
  return filterDisclosedFieldPaths(paths, withheld, names);
}

export function indexFieldPathsByColumn(paths: readonly FieldPath[]): Map<string, FieldPath[]> {
  const byColumn = new Map<string, FieldPath[]>();
  for (const path of paths) {
    const step = path[0];
    if (step && 'field' in step) {
      let list = byColumn.get(step.field);
      if (!list) {
        list = [];
        byColumn.set(step.field, list);
      }
      list.push(path);
    }
  }
  return byColumn;
}

export function columnUseFromGrants(
  grants: readonly FieldPath[] | undefined,
  kind: ColumnKind = 'unknown',
): 'none' | 'whole' | 'partial' {
  if (!grants || grants.length === 0) return 'none';
  let parent = false;
  let hasChildren = false;
  let allChildrenScalarList = true;
  for (const path of grants) {
    if (path.length === 1) {
      parent = true;
    } else {
      hasChildren = true;
      if (!(path.length === 2 && 'each' in path[1]!)) {
        allChildrenScalarList = false;
      }
    }
  }
  const scalar = kind === 'scalar' && !hasChildren;
  const scalarList = kind === 'scalar-list' && hasChildren && allChildrenScalarList;
  return parent && (scalar || scalarList) ? 'whole' : 'partial';
}

export function columnUse(
  paths: readonly FieldPath[],
  column: string,
  kind: ColumnKind = 'unknown',
): 'none' | 'whole' | 'partial' {
  const grants = paths.filter(([step]) => step && 'field' in step && step.field === column);
  return columnUseFromGrants(grants, kind);
}

export function disclosedDatasetColumns(
  snapshot: SearchSnapshot,
  datasetId: string,
  whole = false,
): Set<string> | undefined {
  if ('fullSnapshot' in snapshot) {
    const route = snapshot.catalog.datasets.find(
      (d) => d.id === datasetId || d.alias === datasetId,
    );
    return new Set(route && route.disclosure !== 'withheld' ? route.disclosedColumns : []);
  }
  const ds = snapshot.catalog.datasets.find((d) => d.id === datasetId || d.alias === datasetId);
  if (!ds) return snapshot.audience === 'local' ? undefined : new Set<string>();
  if ((ds as Record<string, unknown>).disclosure === 'withheld') return new Set<string>();
  const props = snapshot.definitions?.[ds.alias]?.properties;
  const paths = disclosedDatasetFieldPaths(snapshot, datasetId);
  if (paths !== undefined) {
    if (!whole) return new Set(paths.map(([step]) => (step as { field: string }).field));
    const byColumn = indexFieldPathsByColumn(paths);
    let propByName: Map<string, CatalogField> | undefined;
    if (props) {
      propByName = new Map();
      for (const prop of props) {
        if (!propByName.has(prop.name)) propByName.set(prop.name, prop);
      }
    }
    const out = new Set<string>();
    for (const [name, grants] of byColumn) {
      if (columnUseFromGrants(grants, definedColumnKind(propByName?.get(name))) === 'whole') {
        out.add(name);
      }
    }
    return out;
  }
  const assembly = snapshot.catalog.extensions?.[ASSEMBLY];
  const hasPaths = isObject(assembly) && isObject(assembly.disclosedDefinitionPaths);
  const withheld = withheldDatasetColumns(snapshot, datasetId);
  if (!hasPaths && withheld.size === 0) return undefined;
  if (props?.length)
    return new Set(props.map(({ name }) => name).filter((name) => !withheld.has(name)));
  return hasPaths ? new Set<string>() : undefined;
}

export function withheldDatasetColumns(snapshot: SearchSnapshot, datasetId: string): Set<string> {
  if ('fullSnapshot' in snapshot) {
    const route = snapshot.catalog.datasets.find(
      (d) => d.id === datasetId || d.alias === datasetId,
    );
    return new Set(route?.withheldColumns);
  }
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

/** Says which name was refused and what can be read, but not whether the publisher holds a column by that name. */
function refuseColumn(
  use: string,
  column: string | undefined,
  allowed?: ReadonlySet<string>,
): never {
  const names = allowed ? [...allowed] : [];
  const listed =
    names.length > 60
      ? `${names.slice(0, 60).join(', ')} and ${names.length - 60} more`
      : names.join(', ');
  return fail(
    'disclosure_refused',
    `${use} column '${String(column).slice(0, 80)}' can't be read here. Either this table has no such column, or its publisher withholds it.${listed ? ` Columns you can read: ${listed}.` : ''}`,
    403,
  );
}

function enforceColumnDisclosure(
  snapshot: CatalogSnapshot,
  datasetId: string,
  reqColumns: readonly string[] | undefined,
  reqFilters: readonly StructuredFilterSpec[],
  reqSort: readonly StructuredSortSpec[] | undefined,
  legacyFilter?: { path: Array<{ field?: string; each?: boolean }> },
  allowedPaths?: FieldPath[],
): { disclosedCols?: string[]; withheldSet: Set<string>; emptyRefusal?: boolean } {
  const allowedSet =
    allowedPaths === undefined
      ? disclosedDatasetColumns(snapshot, datasetId)
      : new Set(allowedPaths.flatMap(([step]) => (step && 'field' in step ? [step.field] : [])));
  const disclosedCols = allowedSet && [...allowedSet];
  const withheldSet = withheldDatasetColumns(snapshot, datasetId);
  if (allowedSet) {
    if (allowedSet.size === 0) {
      return { disclosedCols, withheldSet, emptyRefusal: true };
    }
    if (reqColumns?.some((col) => !allowedSet.has(col)))
      refuseColumn(
        'Requested',
        reqColumns.find((col) => !allowedSet.has(col)),
        allowedSet,
      );
    if (reqFilters.some((flt) => !allowedSet.has(flt.column)))
      refuseColumn(
        'Filter',
        reqFilters.find((flt) => !allowedSet.has(flt.column))?.column,
        allowedSet,
      );
    if (reqSort?.some((s) => !allowedSet.has(s.column)))
      refuseColumn('Sort', reqSort.find((s) => !allowedSet.has(s.column))?.column, allowedSet);
    if (legacyFilter) {
      if (snapshot.audience === 'public') {
        const grants = allowedPaths ?? disclosedDatasetFieldPaths(snapshot, datasetId) ?? [];
        if (!grants.some((path) => JSON.stringify(path) === JSON.stringify(legacyFilter.path)))
          fail('disclosure_refused', 'Filter field is withheld from this catalog view.', 403);
      } else if (legacyFilter.path.some((step) => step.field && !allowedSet.has(step.field))) {
        fail('disclosure_refused', 'Filter field is withheld from this catalog view.', 403);
      }
    }
  } else if (withheldSet.size > 0) {
    if (reqColumns?.some((col) => withheldSet.has(col)))
      refuseColumn(
        'Requested',
        reqColumns.find((col) => withheldSet.has(col)),
      );
    if (reqFilters.some((flt) => withheldSet.has(flt.column)))
      refuseColumn('Filter', reqFilters.find((flt) => withheldSet.has(flt.column))?.column);
    if (reqSort?.some((s) => withheldSet.has(s.column)))
      refuseColumn('Sort', reqSort.find((s) => withheldSet.has(s.column))?.column);
    if (legacyFilter) {
      for (const step of legacyFilter.path) {
        if ('field' in step && step.field && withheldSet.has(step.field))
          fail('disclosure_refused', 'Filter field is withheld from this catalog view.', 403);
      }
    }
  }
  return { disclosedCols, withheldSet };
}

export function enforceReadDisclosure(
  snapshot: CatalogSnapshot,
  datasetId: string,
  columns: readonly string[] | undefined,
  filters: readonly StructuredFilterSpec[],
  sort: readonly StructuredSortSpec[] | undefined,
  legacyFilter?: { path: Array<{ field?: string; each?: boolean }>; equals?: unknown },
  options?: { deferCatalogKindCheck?: boolean },
) {
  const allowedPaths = disclosedDatasetFieldPaths(snapshot, datasetId);
  const admission = enforceColumnDisclosure(
    snapshot,
    datasetId,
    columns,
    filters,
    sort,
    legacyFilter,
    allowedPaths,
  );
  const alias = snapshot.catalog.datasets.find(
    (d) => d.id === datasetId || d.alias === datasetId,
  )?.alias;
  const datasetDefinition = alias === undefined ? undefined : snapshot.definitions?.[alias];
  if (!admission.emptyRefusal && allowedPaths !== undefined) {
    const predicateCols = [...filters, ...(sort ?? [])].map(({ column }) => column);
    for (const column of predicateCols) {
      if (options?.deferCatalogKindCheck) {
        // Missing parent/element grants refuse early regardless of physical kind;
        // catalog-declared composite/list kinds over granted parents defer to the physical Parquet boundary (Sol 8).
        if (
          columnUse(allowedPaths, column, 'scalar') !== 'whole' &&
          columnUse(allowedPaths, column, 'scalar-list') !== 'whole'
        ) {
          fail(
            'disclosure_refused',
            'Filter and sort columns require a disclosed scalar or scalar array.',
            403,
          );
        }
        continue;
      }
      const kind = definedColumnKind(
        datasetDefinition?.properties?.find((field) => field.name === column),
      );
      // A name-only definition can be resolved against the reader's physical schema.
      if (kind !== 'unknown' && columnUse(allowedPaths, column, kind) !== 'whole') {
        fail(
          'disclosure_refused',
          'Filter and sort columns require a disclosed scalar or scalar array.',
          403,
        );
      }
    }
    if (legacyFilter) {
      const field = legacyFilter.path.reduce<CatalogField | undefined>(
        (node, step) =>
          step.each ? node?.items : node?.properties?.find((child) => child.name === step.field),
        datasetDefinition,
      );
      const value = legacyFilter.equals;
      const kind = definedColumnKind(field);
      if (
        kind === 'scalar-list' ||
        kind === 'composite' ||
        Array.isArray(value) ||
        (isObject(value) && !isExactNumber(value) && !isMarkedExactScalar(value))
      ) {
        fail('disclosure_refused', 'An equality filter requires a disclosed scalar field.', 403);
      }
    }
  }
  return { ...admission, allowedPaths, datasetDefinition };
}

export function projectExactRow(row: ExactObject, columns?: readonly string[]): ExactObject {
  if (!columns) return row;
  const colSet = new Set(columns);
  const entries = exactObjectEntries(row).filter(([key]) => colSet.has(key));
  return isEscapedObject(row) ? { $object: entries } : Object.fromEntries(entries);
}

// Parquet decoding establishes scalar identity before the value is serialized.
const exactScalars = new WeakSet<object>();

export function markExactScalar<T extends ExactObject>(value: T): T {
  exactScalars.add(value);
  return value;
}

const isMarkedExactScalar = (value: unknown): boolean => isObject(value) && exactScalars.has(value);

export function fixtureColumnKind(value: ExactValue | undefined, fallback: ColumnKind): ColumnKind {
  if (value == null) return fallback;
  if (Array.isArray(value)) {
    const items = value.filter((item) => item !== null);
    if (items.length === 0) return fallback === 'scalar-list' ? fallback : 'unknown';
    return items.every((item) => fixtureColumnKind(item, 'unknown') === 'scalar')
      ? 'scalar-list'
      : 'composite';
  }
  return !isObject(value) || isExactNumber(value) || isMarkedExactScalar(value)
    ? 'scalar'
    : 'composite';
}

function projectExactValue(
  value: ExactValue,
  paths: FieldPath[],
  defNode?: CatalogField,
): ExactValue | undefined {
  const leaf = paths.some((path) => path.length === 0);
  if (Array.isArray(value)) {
    const eachPaths = paths.flatMap(([step, ...rest]) => (step && 'each' in step ? [rest] : []));
    if (!eachPaths.length) return leaf ? [] : undefined;
    return value.flatMap((item) => {
      const projected = projectExactValue(item, eachPaths, defNode?.items);
      return projected === undefined ? [] : [projected];
    });
  }
  const kind = definedColumnKind(defNode);
  if (
    !isObject(value) ||
    (kind !== 'composite' &&
      kind !== 'scalar-list' &&
      (isExactNumber(value) || isMarkedExactScalar(value)))
  ) {
    return leaf ? value : undefined;
  }
  const children = new Map<string, FieldPath[]>();
  for (const [step, ...rest] of paths) {
    if (!step || !('field' in step)) continue;
    const childPaths = children.get(step.field) ?? [];
    childPaths.push(rest);
    children.set(step.field, childPaths);
  }
  if (!children.size) return undefined;
  const entries: [string, ExactValue][] = [];
  for (const [name, child] of exactObjectEntries(value)) {
    const childPaths = children.get(name);
    if (!childPaths) continue;
    const childDefinition = defNode?.properties?.find((field) => field.name === name);
    const projected = projectExactValue(child, childPaths, childDefinition);
    if (projected !== undefined) entries.push([name, projected]);
  }
  return entries.some(([name]) => name === '$object' || name === '$number')
    ? { $object: entries }
    : Object.fromEntries(entries);
}

export function projectExactRowByFieldPaths(
  row: ExactObject,
  allowedPaths: FieldPath[],
  datasetDefinition?: CatalogField,
): ExactObject {
  return (projectExactValue(row, allowedPaths, datasetDefinition) ?? {}) as ExactObject;
}

export function omitExactColumns(row: ExactObject, excluded: ReadonlySet<string>): ExactObject {
  if (excluded.size === 0) return row;
  const entries = exactObjectEntries(row).filter(([key]) => !excluded.has(key));
  return isEscapedObject(row) ? { $object: entries } : Object.fromEntries(entries);
}
