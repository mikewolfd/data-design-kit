import { exactObjectEntries, isExactNumber, isObject } from './exact';
import { READ_PRESET_BYTES, READ_PRESET_VALUE_BYTES } from './read-limits';
import type { CatalogDataset, CatalogField, CatalogSnapshot } from './types';

export const LOOKUP_KEYS_EXT = 'urn:ddk:catalog:lookup-keys';

export type ReadPresetFilter = {
  column: string;
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in';
  value: unknown;
};

export type ReadPresetSort = {
  column: string;
  direction: 'asc' | 'desc';
};

export type ReadPreset = {
  id: string;
  scopedId?: string;
  dataset: string;
  title: string;
  description?: string;
  columns?: string[];
  filters?: ReadPresetFilter[];
  sort?: ReadPresetSort[];
  limit?: number;
};

export type LookupKeyCardinality = 'one-to-many' | 'partial' | 'many-to-many';

export type DeclaredLookupKey = {
  dataset: string;
  fields: string[];
  cardinality: LookupKeyCardinality;
  meaning?: string;
};

export type ScopedExtensionValue = {
  namespace: string;
  value: unknown;
};

const VALID_READ_PRESET_OPS = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in']);
const VALID_LOOKUP_CARDINALITIES = new Set<LookupKeyCardinality>([
  'one-to-many',
  'partial',
  'many-to-many',
]);

export type ColumnKind = 'scalar' | 'scalar-list' | 'composite' | 'unknown';

/** Single declared column-kind classifier shared across disclosure and UI (Astra N1 / Sol 12). */
export function definedColumnKind(
  field?: Partial<CatalogField>,
): ColumnKind {
  if (!field) return 'unknown';
  const physical = (field.physicalType ?? '').trim();
  if (/^(?:struct|object|map|jsonb?)\b/i.test(physical)) return 'composite';
  if (/\[\]$/.test(physical) || /^(?:list|array)\b/i.test(physical)) {
    const scalarElement =
      /^(?:varchar|text|string|char|int|integer|bigint|smallint|tinyint|float|double|decimal|numeric|boolean|bool|date|timestamp|time|uuid|binary)\[\]$/i.test(
        physical,
      );
    return scalarElement ? 'scalar-list' : 'composite';
  }
  if (field.logicalType === 'object' || field.properties) return 'composite';
  if (field.logicalType === 'array' || field.items) {
    return definedColumnKind(field.items) === 'scalar' ? 'scalar-list' : 'composite';
  }
  return ['string', 'integer', 'number', 'boolean', 'date', 'timestamp', 'time', 'binary'].includes(field.logicalType ?? '') ||
    /^(?:fixed\[|(?:fixed_size_)?binary\b)/i.test(physical) ? 'scalar' : 'unknown';
}

/** Shared declared composite-type classifier derived from `definedColumnKind` (Astra N1 / Sol 12). */
export function isCompositeDeclaredField(
  field: Pick<CatalogField, 'logicalType' | 'physicalType' | 'properties' | 'items'>,
): boolean {
  const kind = definedColumnKind(field);
  return kind === 'composite' || kind === 'scalar-list';
}

export function collectProjectExtensionValues(
  snapshot: CatalogSnapshot,
  extensionUri: string,
): ScopedExtensionValue[] {
  const out: ScopedExtensionValue[] = [];
  const exts = snapshot.catalog.extensions as Record<string, unknown> | undefined;
  const assembly = exts?.['urn:ddk:catalog:assembly'] as Record<string, unknown> | undefined;
  const projectExtensions = Array.isArray(assembly?.projectExtensions)
    ? (assembly.projectExtensions as Array<Record<string, unknown>>)
    : [];
  const rootProject = snapshot.catalog.project;
  for (const row of projectExtensions) {
    if (!row || typeof row !== 'object') continue;
    const proj = row.project as Record<string, unknown> | undefined;
    if (!proj || typeof proj !== 'object') continue;
    if (typeof proj.id !== 'string' || typeof proj.version !== 'string') continue;
    if (typeof row.namespace !== 'string') continue;
    if (
      row.namespace === '' &&
      (proj.id !== rootProject.id || proj.version !== rootProject.version)
    ) {
      continue;
    }
    const extObj =
      row.extensions && typeof row.extensions === 'object'
        ? (row.extensions as Record<string, unknown>)
        : undefined;
    if (extObj && Object.hasOwn(extObj, extensionUri)) {
      out.push({ namespace: row.namespace, value: extObj[extensionUri] });
    }
  }
  if (exts && Object.hasOwn(exts, extensionUri)) {
    out.push({ namespace: '', value: exts[extensionUri] });
  }
  return out;
}

export function resolveScopedDataset(
  snapshot: CatalogSnapshot,
  namespace: string,
  rawRef: string,
): CatalogDataset | undefined {
  const ref = rawRef.trim();
  if (!ref) return undefined;
  if (!namespace) {
    return snapshot.catalog.datasets.find((d) => d.id === ref || d.alias === ref);
  }
  const prefix = `${namespace}/`;
  const scopedAlias = ref.startsWith(prefix) ? ref : `${prefix}${ref}`;
  return snapshot.catalog.datasets.find(
    (d) => d.alias.startsWith(prefix) && (d.id === ref || d.alias === scopedAlias || d.alias === ref),
  );
}

function presetWireValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(presetWireValue);
  if (!isObject(value) || isExactNumber(value)) return value;
  return Object.fromEntries(exactObjectEntries(value).map(([key, item]) => [key, presetWireValue(item)]));
}

function parseAtomicReadPreset(
  raw: unknown,
  resolvedDataset: CatalogDataset,
): ReadPreset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!id || !title) return null;

  let columns: string[] | undefined;
  if (item.columns !== undefined) {
    if (!Array.isArray(item.columns) || item.columns.length === 0 || item.columns.length > 256) return null;
    columns = [];
    for (const col of item.columns) {
      if (typeof col !== 'string' || !col.trim() || col.trim().length > 128) return null;
      columns.push(col.trim());
    }
    if (new Set(columns).size !== columns.length) return null;
  }

  const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(presetWireValue(value))).byteLength;
  let filters: ReadPresetFilter[] | undefined;
  if (item.filters !== undefined) {
    if (!Array.isArray(item.filters) || item.filters.length > 32) return null;
    filters = [];
    for (const rawFilter of item.filters) {
      if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) return null;
      const flt = rawFilter as Record<string, unknown>;
      const col = typeof flt.column === 'string' ? flt.column.trim() : '';
      const op = typeof flt.op === 'string' ? flt.op : '';
      if (!col || col.length > 128 || !VALID_READ_PRESET_OPS.has(op) || !Object.hasOwn(flt, 'value')) return null;
      if (op === 'in' && (!Array.isArray(flt.value) || flt.value.length < 1 || flt.value.length > 256)) return null;
      if (byteLength(flt.value) > READ_PRESET_VALUE_BYTES) return null;
      filters.push({
        column: col,
        op: op as ReadPresetFilter['op'],
        value: flt.value,
      });
    }
  }

  let sort: ReadPresetSort[] | undefined;
  if (item.sort !== undefined) {
    if (!Array.isArray(item.sort) || item.sort.length < 1 || item.sort.length > 8) return null;
    sort = [];
    for (const rawSort of item.sort) {
      if (!rawSort || typeof rawSort !== 'object' || Array.isArray(rawSort)) return null;
      const srt = rawSort as Record<string, unknown>;
      const col = typeof srt.column === 'string' ? srt.column.trim() : '';
      const direction = srt.direction;
      if (!col || col.length > 128 || (direction !== 'asc' && direction !== 'desc')) return null;
      sort.push({ column: col, direction });
    }
  }

  let limit: number | undefined;
  if (item.limit !== undefined) {
    if (typeof item.limit !== 'number' || !Number.isInteger(item.limit) || item.limit < 1 || item.limit > 100) {
      return null;
    }
    limit = item.limit;
  }

  const readOptions = { columns, filters, sort, limit };
  if (byteLength(readOptions) > READ_PRESET_BYTES) return null;

  return {
    id,
    dataset: resolvedDataset.alias,
    title,
    ...(typeof item.description === 'string' && item.description.trim()
      ? { description: item.description.trim() }
      : {}),
    ...(columns ? { columns } : {}),
    ...(filters ? { filters } : {}),
    ...(sort ? { sort } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function extractReadPresets(
  snapshot: CatalogSnapshot,
  dataset?: Pick<CatalogDataset, 'id' | 'alias'>,
): ReadPreset[] {
  const seen = new Set<string>();
  const presets: ReadPreset[] = [];
  for (const { namespace, value } of collectProjectExtensionValues(snapshot, 'urn:ddk:read-presets')) {
    const rows = Array.isArray(value) ? value : [value];
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const dsRef = typeof item.dataset === 'string' ? item.dataset.trim() : '';
      if (!dsRef) continue;
      const resolvedDs = resolveScopedDataset(snapshot, namespace, dsRef);
      if (!resolvedDs) continue;
      if (dataset && resolvedDs.alias !== dataset.alias && resolvedDs.id !== dataset.id) continue;
      const parsed = parseAtomicReadPreset(raw, resolvedDs);
      if (!parsed) continue;
      const scopedId = `${namespace}:${resolvedDs.id}:${parsed.id}`;
      if (seen.has(scopedId)) continue;
      seen.add(scopedId);
      presets.push({ ...parsed, scopedId });
    }
  }
  return presets;
}

export function excerptText(value: string | undefined, limit = 220): string | undefined {
  if (!value) return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  if (text.length <= limit) return text;
  const end = text.lastIndexOf(' ', limit);
  return `${text.slice(0, end > limit / 2 ? end : limit)}…`;
}

/** Pure, Worker-safe summary extraction without pulling Ajv/publisher-metadata into API bundles. */
export function datasetBriefSummary(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
): { purpose?: string; usage?: string; limitations?: string; rowMeaning?: string } {
  const def = snapshot.definitions?.[dataset.alias];
  const defDesc = typeof def?.description === 'string' ? def.description.trim() : undefined;
  const coverageStart = defDesc?.indexOf('Coverage limits:') ?? -1;
  const nullabilityStart = defDesc?.indexOf('Nullability basis:') ?? -1;
  const hasTechnicalBlocks = coverageStart >= 0 && nullabilityStart > coverageStart;
  const legacyCoverage =
    hasTechnicalBlocks && defDesc
      ? defDesc.slice(coverageStart + 'Coverage limits:'.length, nullabilityStart).trim() || undefined
      : undefined;
  const contractPurpose = dataset.contract?.description?.purpose?.trim() || undefined;
  const contractUsage = dataset.contract?.description?.usage?.trim() || undefined;
  const contractLimitations = dataset.contract?.description?.limitations?.trim() || undefined;
  const rowMeaning =
    dataset.rowMeaning?.trim() ||
    (typeof def?.dataGranularityDescription === 'string' && def.dataGranularityDescription.trim()
      ? def.dataGranularityDescription.trim()
      : undefined);
  const rawPurpose =
    (contractPurpose && !contractPurpose.startsWith('Deterministic ODCS ') ? contractPurpose : undefined) ||
    dataset.description?.trim() ||
    (!hasTechnicalBlocks ? defDesc : defDesc?.slice(0, coverageStart).trim() || undefined) ||
    rowMeaning ||
    contractPurpose;
  return {
    ...(rawPurpose ? { purpose: rawPurpose } : {}),
    ...(contractUsage ? { usage: contractUsage } : {}),
    ...(contractLimitations || legacyCoverage ? { limitations: contractLimitations ?? legacyCoverage } : {}),
    ...(rowMeaning ? { rowMeaning } : {}),
  };
}

/**
 * Extract declared non-unique or partial lookup keys from optional `urn:ddk:catalog:lookup-keys`
 * extensions (ddk-erdu). Only returns fields present in the dataset's disclosed schema when known.
 */
export function extractLookupKeys(
  snapshot: CatalogSnapshot,
  dataset?: Pick<CatalogDataset, 'id' | 'alias'>,
): DeclaredLookupKey[] {
  const seen = new Set<string>();
  const out: DeclaredLookupKey[] = [];
  for (const { namespace, value } of collectProjectExtensionValues(snapshot, LOOKUP_KEYS_EXT)) {
    const rows = Array.isArray(value) ? value : [value];
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const dsRef = typeof item.dataset === 'string' ? item.dataset.trim() : '';
      if (!dsRef) continue;
      const resolvedDs = resolveScopedDataset(snapshot, namespace, dsRef);
      if (!resolvedDs) continue;
      if (dataset && resolvedDs.alias !== dataset.alias && resolvedDs.id !== dataset.id) continue;
      const rawFields = Array.isArray(item.fields) ? item.fields : [];
      const fields: string[] = [];
      let valid = rawFields.length > 0 && rawFields.length <= 16;
      for (const f of rawFields) {
        if (typeof f !== 'string' || !f.trim() || f.trim().length > 128) {
          valid = false;
          break;
        }
        fields.push(f.trim());
      }
      if (!valid || new Set(fields).size !== fields.length) continue;
      // Only disclose lookup keys whose fields are disclosed in the dataset definition when present.
      const props = snapshot.definitions?.[resolvedDs.alias]?.properties;
      if (Array.isArray(props) && props.length > 0) {
        const propNames = new Set(props.map((p) => p.name));
        if (!fields.every((f) => propNames.has(f))) continue;
      }
      const rawCard = typeof item.cardinality === 'string' ? item.cardinality.trim() : 'one-to-many';
      if (!VALID_LOOKUP_CARDINALITIES.has(rawCard as LookupKeyCardinality)) continue;
      const cardinality = rawCard as LookupKeyCardinality;
      const meaning =
        typeof item.meaning === 'string' && item.meaning.trim() ? item.meaning.trim() : undefined;
      const dedupKey = `${resolvedDs.id}:${cardinality}:${fields.join(',')}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push({
        dataset: resolvedDs.alias,
        fields,
        cardinality,
        ...(meaning ? { meaning } : {}),
      });
    }
  }
  return out;
}
