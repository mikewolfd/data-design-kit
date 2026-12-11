import type { Catalog, CatalogAudience, CatalogSnapshot, SearchSourceMapTarget } from './types';

/** Native spicyengine source IDs and prepared-field wire names use this grammar. */
export const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,63}(?![\s\S])/;

/** Native spicyengine collection names use this grammar (strict TS/Python parity). */
export const COLLECTION_NAME_RE = /^[a-z][a-z0-9_-]{0,43}(?![\s\S])/;

/** Configured collection names (catalog registration or per-source override) reject reserved 'all' and 'default'. */
export function isValidConfiguredCollectionName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    COLLECTION_NAME_RE.test(value) &&
    value !== 'all' &&
    value !== 'default'
  );
}

export const SEARCH_SOURCE_MAP = 'urn:ddk:search:source-map';

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim());
}

function nonEmptyStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim());
}

export function parseSearchSourceTarget(value: unknown): SearchSourceMapTarget | undefined {
  const entry = typeof value === 'string' ? { dataset: value } : value as SearchSourceMapTarget | null;
  if (typeof entry?.dataset !== 'string' || !entry.dataset.trim()) return undefined;
  const { keyFields, keyEncoding, snippetSourceFields, derivedFieldSources, allowSnippetFields, allowPageOffsetColumns, directTextFields } = entry;
  if (entry.searchCollection !== undefined && !isValidConfiguredCollectionName(entry.searchCollection)) return undefined;
  if (entry.sourceUrlField !== undefined && (typeof entry.sourceUrlField !== 'string' || !entry.sourceUrlField.trim())) return undefined;
  if (keyEncoding !== undefined && !['colon', 'at', 'hex', 'raw'].includes(keyEncoding)) return undefined;
  if (directTextFields !== undefined && !stringList(directTextFields)) return undefined;
  if (allowSnippetFields !== undefined && !stringList(allowSnippetFields)) return undefined;
  if (allowPageOffsetColumns !== undefined && !stringList(allowPageOffsetColumns)) return undefined;
  if (keyFields !== undefined && !stringList(keyFields)) return undefined;
  if (snippetSourceFields !== undefined && (!snippetSourceFields || typeof snippetSourceFields !== 'object' ||
      Array.isArray(snippetSourceFields) || !Object.entries(snippetSourceFields).every(([name, columns]) => name.trim() && stringList(columns)))) return undefined;
  let normalizedDerived: Record<string, string[]> | undefined;
  if (derivedFieldSources !== undefined) {
    if (!derivedFieldSources || typeof derivedFieldSources !== 'object' || Array.isArray(derivedFieldSources)) return undefined;
    normalizedDerived = {};
    for (const [name, columns] of Object.entries(derivedFieldSources)) {
      const trimmedName = name.trim();
      if (!trimmedName || !nonEmptyStringList(columns)) return undefined;
      normalizedDerived[trimmedName] = [...new Set(columns.map((col) => col.trim()))];
    }
  }
  return {
    dataset: entry.dataset.trim(),
    ...(entry.searchCollection !== undefined ? { searchCollection: entry.searchCollection } : {}),
    ...(entry.sourceUrlField ? { sourceUrlField: entry.sourceUrlField.trim() } : {}),
    ...(keyEncoding !== undefined ? { keyEncoding } : {}),
    ...(directTextFields !== undefined ? { directTextFields } : {}),
    ...(keyFields !== undefined ? { keyFields } : {}),
    ...(snippetSourceFields !== undefined ? { snippetSourceFields } : {}),
    ...(normalizedDerived !== undefined ? { derivedFieldSources: normalizedDerived } : {}),
    ...(Array.isArray(allowSnippetFields) ? {
      allowSnippetFields: allowSnippetFields.flatMap((field) => typeof field === 'string' && field.trim() ? [field.trim()] : []),
    } : {}),
    ...(Array.isArray(allowPageOffsetColumns) ? {
      allowPageOffsetColumns: allowPageOffsetColumns.flatMap((col) => typeof col === 'string' && col.trim() ? [col.trim()] : []),
    } : {}),
  };
}

export function resolveSearchSources(catalog: Catalog, registrationMap?: unknown) {
  const targets = new Map<string, SearchSourceMapTarget>();
  const invalidSources = new Set<string>();
  let explicit = false;
  const datasetByKey = new Map<string, Catalog['datasets'][number]>();
  for (const d of catalog.datasets ?? []) {
    if (!datasetByKey.has(d.alias)) datasetByKey.set(d.alias, d);
    if (!datasetByKey.has(d.id)) datasetByKey.set(d.id, d);
  }
  for (const map of [catalog.extensions?.[SEARCH_SOURCE_MAP], registrationMap]) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    explicit = true;
    for (const [sourceId, raw] of Object.entries(map)) {
      if (!SOURCE_ID_RE.test(sourceId)) continue;
      const target = parseSearchSourceTarget(raw);
      if (!target) {
        if (targets.has(sourceId)) {
          return { targets: new Map<string, SearchSourceMapTarget>(), explicit, conflict: sourceId };
        }
        invalidSources.add(sourceId);
        continue;
      }
      if (invalidSources.has(sourceId)) {
        return { targets: new Map<string, SearchSourceMapTarget>(), explicit, conflict: sourceId };
      }
      const dataset = datasetByKey.get(target.dataset);
      if (!dataset) continue;
      const previous = targets.get(sourceId);
      if (previous && (previous.dataset !== dataset.alias ||
          (previous.searchCollection && target.searchCollection && previous.searchCollection !== target.searchCollection) ||
          (previous.sourceUrlField && target.sourceUrlField && previous.sourceUrlField !== target.sourceUrlField) ||
          (previous.keyFields && target.keyFields && JSON.stringify(previous.keyFields) !== JSON.stringify(target.keyFields)) ||
          (previous.keyEncoding && target.keyEncoding && previous.keyEncoding !== target.keyEncoding))) {
        return { targets: new Map<string, SearchSourceMapTarget>(), explicit, conflict: sourceId };
      }
      const merged = new Map(Object.entries(previous?.snippetSourceFields ?? {}));
      for (const [field, columns] of Object.entries(target.snippetSourceFields ?? {})) {
        // Requirements from either declaration must hold when both describe a snippet.
        merged.set(field, [...new Set([...(merged.get(field) ?? []), ...columns])]);
      }
      const mergedDerived = new Map(Object.entries(previous?.derivedFieldSources ?? {}));
      for (const [field, columns] of Object.entries(target.derivedFieldSources ?? {})) {
        // Requirements from either declaration must hold when both describe a derived field.
        mergedDerived.set(field, [...new Set([...(mergedDerived.get(field) ?? []), ...columns])]);
      }
      const mergedSearchCollection = target.searchCollection ?? previous?.searchCollection;
      targets.set(sourceId, {
        dataset: dataset.alias,
        ...(mergedSearchCollection !== undefined ? { searchCollection: mergedSearchCollection } : {}),
        sourceUrlField: target.sourceUrlField ?? previous?.sourceUrlField,
        keyFields: target.keyFields ?? previous?.keyFields,
        keyEncoding: target.keyEncoding ?? previous?.keyEncoding,
        directTextFields: [...new Set([...(previous?.directTextFields ?? []), ...(target.directTextFields ?? [])])],
        allowSnippetFields: [...new Set([...(previous?.allowSnippetFields ?? []), ...(target.allowSnippetFields ?? [])])],
        allowPageOffsetColumns: [...new Set([...(previous?.allowPageOffsetColumns ?? []), ...(target.allowPageOffsetColumns ?? [])])],
        snippetSourceFields: Object.fromEntries(merged),
        ...(mergedDerived.size > 0 ? { derivedFieldSources: Object.fromEntries(mergedDerived) } : {}),
      });
    }
  }
  return { targets, explicit, conflict: undefined };
}

export class SearchServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
    public readonly retryAfter?: string,
  ) {
    super(message);
  }
}

export function normalizeSereneDbSourceId(datasetAlias: string): string {
  let cleaned = datasetAlias
    .toLowerCase()
    .replace(/\//g, '--')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    cleaned = `ds-${cleaned}`;
  }
  cleaned = cleaned.slice(0, 64).replace(/[-_]+$/g, '');
  if (!SOURCE_ID_RE.test(cleaned)) {
    throw new SearchServiceError('invalid_source_id', `Cannot derive SereneDB source_id for ${datasetAlias}`, 400);
  }
  return cleaned;
}

export function resolveEffectiveSearchSources(
  snapshot: Pick<CatalogSnapshot, 'catalog' | 'searchSourceMap'>,
  audience: CatalogAudience,
) {
  const resolved = resolveSearchSources(snapshot.catalog, snapshot.searchSourceMap);
  if (resolved.explicit || audience !== 'local') return resolved;
  for (const { alias } of snapshot.catalog.datasets) {
    const sourceId = normalizeSereneDbSourceId(alias);
    if (resolved.targets.has(sourceId) && resolved.targets.get(sourceId)?.dataset !== alias) {
      throw new SearchServiceError('invalid_search_config', `Conflicting search source mapping '${sourceId}'.`, 500);
    }
    resolved.targets.set(sourceId, { dataset: alias });
  }
  return resolved;
}
