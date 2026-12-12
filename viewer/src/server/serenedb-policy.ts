import {
  decodeHexBytes,
  encodeBase64Bytes,
  exactObjectEntries,
  exactSafeInteger,
  isBinaryField,
  isObject,
} from '../domain/exact';
import {
  COLLECTION_NAME_RE,
  isValidConfiguredCollectionName,
  resolveEffectiveSearchSources,
  normalizeSereneDbSourceId,
  SearchServiceError,
  SOURCE_ID_RE,
} from '../domain/search-source';
import type { CatalogAudience, CatalogField, CatalogSnapshot, ExactObject, FieldPath, SearchSourceMapTarget } from '../domain/types';
import type { SereneDbSearchRequestInput } from './ports';
import { ASSEMBLY as ASSEMBLY_EXT } from './shared';
import {
  type ColumnKind,
  columnUse,
  columnUseFromGrants,
  definedColumnKind,
  filterDisclosedFieldPaths,
  indexFieldPathsByColumn,
  projectExactRowByFieldPaths,
} from './read-disclosure';

export { COLLECTION_NAME_RE, isValidConfiguredCollectionName, normalizeSereneDbSourceId, SearchServiceError };

export const CITATION_ROLE_TIERS = ['defining', 'value', 'amending', 'guard'] as const;
const CITATION_ROLE_SET = new Set<string>(CITATION_ROLE_TIERS);
const CITATION_TIER_SET = new Set<string>([...CITATION_ROLE_TIERS, 'reference']);
export const MAX_FEDERATED_COLLECTIONS = 32;
export const MAX_FEDERATED_WINDOW = 100;

export const DEFAULT_SEARCH_LIMIT = 5;

export function validateCollectionName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !COLLECTION_NAME_RE.test(value) || value === 'all') {
    throw new SearchServiceError(
      'invalid_search_request',
      "Search collection name must match /^[a-z][a-z0-9_-]{0,43}$/ and cannot be 'all'.",
      400,
    );
  }
  return value;
}

export function resolveTargetCollection(
  target?: Pick<SearchSourceMapTarget, 'searchCollection'>,
  snapshot?: Pick<CatalogSnapshot, 'searchCollection'>,
): string | undefined {
  const snapCol = validateCollectionName(snapshot?.searchCollection);
  if (target && target.searchCollection !== undefined) {
    if (!isValidConfiguredCollectionName(target.searchCollection)) {
      throw new SearchServiceError(
        'invalid_search_config',
        "Source searchCollection must match /^[a-z][a-z0-9_-]{0,43}$/ and cannot be reserved ('all' or 'default').",
        500,
      );
    }
    return target.searchCollection;
  }
  return snapCol;
}

export function resolveCollection(
  request: Pick<SereneDbSearchRequestInput, 'collection'> | undefined,
  snapshot?: Pick<CatalogSnapshot, 'searchCollection'>,
  target?: Pick<SearchSourceMapTarget, 'searchCollection'>,
): string | undefined {
  const reqCol = validateCollectionName(request?.collection);
  const boundCol = resolveTargetCollection(target, snapshot);
  if (boundCol && reqCol && reqCol !== boundCol) {
    throw new SearchServiceError(
      'invalid_search_request',
      `Conflicting search collection '${reqCol}' for ${target?.searchCollection ? 'source' : 'catalog'} collection '${boundCol}'.`,
      400,
    );
  }
  return reqCol ?? boundCol;
}

export function normalizeFiltersAll(raw: unknown): Record<string, string[]> | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw) || Array.isArray(raw)) {
    throw new SearchServiceError('invalid_search_request', 'Search filters_all must be an object when supplied.', 400);
  }
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'source_id') {
      throw new SearchServiceError(
        'invalid_search_request',
        'filters_all cannot specify source_id; use dataset or filters.source_id.',
        400,
      );
    }
    if (!Array.isArray(v) || !v.every((item) => typeof item === 'string')) {
      throw new SearchServiceError(
        'invalid_search_request',
        `filters_all.${k} must be an array of strings.`,
        400,
      );
    }
    out[k] = [...v];
  }
  return out;
}

export function normalizeCitationRoles(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new SearchServiceError(
      'invalid_search_request',
      'citation_roles must be a non-empty array of defining, value, amending, or guard.',
      400,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !CITATION_ROLE_SET.has(item)) {
      throw new SearchServiceError(
        'invalid_search_request',
        `Invalid citation_role '${String(item)}'; expected defining, value, amending, or guard.`,
        400,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function normalizeSearchSort(rawSort: unknown): 'relevance' | 'recency' {
  if (rawSort == null) return 'relevance';
  if (typeof rawSort === 'string') {
    if (rawSort === 'relevance') return rawSort;
    if (rawSort === 'newest' || rawSort === 'recency') return 'recency';
  }
  throw new SearchServiceError('invalid_search_request', 'Search sort must be relevance or recency.', 400);
}

type KeyField = { name: string; logicalType?: string; physicalType?: string; required?: boolean };
type KeyEvidence = {
  ordered: unknown[];
  identities: (string[] | undefined)[];
  props?: Map<string, CatalogField>;
  withheld: Set<string>;
};

function mapKeyIdentities(
  identities: NonNullable<CatalogSnapshot['catalog']['identities']>,
): Map<string, (string[] | undefined)[]> {
  const byDataset = new Map<string, (string[] | undefined)[]>();
  for (const item of identities) {
    if (item.kind !== 'key') continue;
    let list = byDataset.get(item.dataset);
    if (!list) {
      list = [];
      byDataset.set(item.dataset, list);
    }
    const fields = item.fields;
    list.push(
      fields?.length && fields.every(({ virtual, path }) =>
        virtual === false && path?.length === 1 && 'field' in path[0]!)
        ? fields.map(({ path }) => (path[0] as { field: string }).field)
        : undefined,
    );
  }
  return byDataset;
}

function orderedKeyNamesFromIdentities(
  identities: (string[] | undefined)[],
  schema: CatalogField,
): unknown[] {
  if (identities.length === 1 && identities[0]) return identities[0];
  const rowIdentities = (Array.isArray(schema.customProperties) ? schema.customProperties : [])
    .filter((item) => item?.vendor === 'ddk' && item.property === 'rowIdentity');
  if (rowIdentities.length > 0) {
    return rowIdentities.length === 1 && Array.isArray(rowIdentities[0].value) ? rowIdentities[0].value : [];
  }
  const flagged = (schema.properties ?? []).filter((prop) => prop?.primaryKey === true);
  const positions = flagged.map((prop) => Number(prop.primaryKeyPosition));
  if (flagged.length > 1 && (!positions.every((n, idx) => typeof flagged[idx]?.primaryKeyPosition === 'number' &&
      Number.isInteger(n) && n >= 1) || new Set(positions).size !== positions.length)) return [];
  return flagged.sort((a, b) => Number(a.primaryKeyPosition) - Number(b.primaryKeyPosition)).map((prop) => prop.name);
}

export function resolveKeyDisclosure(
  evidence: KeyEvidence | undefined,
  target: SearchSourceMapTarget | undefined,
  allowed: Set<string> | null,
  keyColumn: string | null | undefined,
): { pkDisclosed: boolean; keyFields: KeyField[]; withheldKeyFields: string[] } {
  const ordered = target?.keyFields ?? evidence?.ordered ?? [];
  const props = evidence?.props;
  const valid = ordered.length > 0 && new Set(ordered).size === ordered.length &&
    ordered.every((name): name is string => typeof name === 'string' && Boolean(name) && (!props || props.has(name)));
  const keyFields = valid
    ? (ordered as string[]).map((name) => ({
      name,
      logicalType: props?.get(name)?.logicalType,
      physicalType: props?.get(name)?.physicalType,
      required: props?.get(name)?.required,
    }))
    : [];
  const physicalKey = props?.has('member_key');
  const physicalMismatch = physicalKey && (ordered.length !== 1 || ordered[0] !== 'member_key');
  const identityMatches = !evidence?.identities.length || evidence.identities.some((fields) =>
    fields?.length === ordered.length && fields.every((field, i) => field === ordered[i]));
  const encodingMatches = !target?.keyEncoding || target.keyEncoding === 'colon' || target.keyEncoding === 'at' || ordered.length === 1;
  const pkDisclosed = allowed === null || (keyColumn === 'member_key' && Boolean(target?.keyFields) && valid &&
    identityMatches && encodingMatches && !physicalMismatch && !evidence?.withheld.has('member_key') &&
    (!physicalKey || allowed.has('member_key')) && keyFields.every(({ name }) => allowed.has(name)));
  const withheldNames = new Set([
    ...(target?.keyFields ?? []), ...(evidence?.ordered ?? []), ...(evidence?.identities.flatMap((fields) => fields ?? []) ?? []),
  ]);
  return {
    pkDisclosed,
    keyFields: physicalMismatch || !encodingMatches ? [] : keyFields,
    withheldKeyFields: pkDisclosed ? [] : [...withheldNames].filter((name): name is string => typeof name === 'string'),
  };
}

export function returnedRecordKey(data: Record<string, unknown>, sourceId: string): string {
  const prefix = `${sourceId}:`;
  const key = typeof data.member_key === 'string' ? data.member_key
    : typeof data.id === 'string' && data.id.startsWith(prefix) ? data.id.slice(prefix.length) : '';
  if (data.source_id !== sourceId || !key || (data.id !== undefined && data.id !== prefix + key)) {
    throw new SearchServiceError('search_error', 'SereneDB returned an invalid record identity.', 502);
  }
  return key;
}

export function decodeSereneDbMemberKey(
  memberKey: string,
  pkFields: readonly KeyField[],
  encoding?: SearchSourceMapTarget['keyEncoding'],
): ExactObject {
  if (!pkFields.length) return { member_key: memberKey };
  if (encoding === 'hex') {
    if (pkFields.length !== 1 || !/^(?:[0-9a-f]{2})+(?![\s\S])/.test(memberKey)) return { member_key: memberKey };
    const field = pkFields[0]!;
    const bytes = decodeHexBytes(memberKey)!;
    const fixed = /^fixed\[(\d+)\]$/i.exec(field.physicalType ?? '');
    if (fixed) {
      return Number(fixed[1]) === bytes.length ? { [field.name]: memberKey } : { member_key: memberKey };
    }
    if (isBinaryField(field)) {
      return { [field.name]: { type: 'binary', encoding: 'base64', value: encodeBase64Bytes(bytes) } };
    }
    try {
      memberKey = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return { member_key: memberKey };
    }
  }
  const parts = pkFields.length === 1 || encoding === 'raw' ? [memberKey] : memberKey.split(encoding === 'at' ? '@' : ':');
  if (parts.length !== pkFields.length) return { member_key: memberKey };
  return Object.fromEntries(pkFields.map(({ name, logicalType, required }, index) => {
    const value = parts[index]!;
    if (pkFields.length > 1 && value === '' && required === false) {
      return [name, null];
    }
    const number = logicalType === 'integer' && /^-?\d+$/.test(value) ? Number(value) : NaN;
    return [name, Number.isSafeInteger(number) ? number : value];
  }));
}

export const MAX_SEARCH_FIELD_SOURCES = 128;
export const MAX_LEGACY_PER_SOURCE_FALLBACK = 8;

export type SearchFieldScopeFlat = {
  text: string[];
  include_title: boolean;
  include_identifiers: boolean;
  include_cited_reference?: boolean;
};

export type SearchFieldScope = SearchFieldScopeFlat & {
  by_source?: Record<string, SearchFieldScopeFlat>;
};

export type SereneDbCatalogMeta = {
  collection?: string;
  configVersion: string;
  filterFields: Array<{
    name: string;
    column?: string;
    expansionColumn?: string;
    label?: string;
    requiresPrefix?: boolean;
  }>;
  dateFields: Array<{ name: string; column?: string; label?: string }>;
  preparedFields: {
    key: string | null;
    title: string | null;
    url: string | null;
    text: string[];
    identifiers: string | null;
    date_default: string | null;
    pageOffsets?: Record<string, string>;
    citation_roles?: string | null;
  };
  facetLabels: Record<string, Record<string, string>>;
  citedReferenceCoverage?: string[];
  citedReferenceKinds?: string[];
  citationRoles?: string[];
  queryPlanner?: string | null;
};

export function validateCatalogMetadata(status: number, data: any): SereneDbCatalogMeta {
  const invalid = () => new SearchServiceError(
    'search_unavailable', `SereneDB /v1/catalogs returned unusable metadata (HTTP ${status}).`, 502,
  );
  const nonblank = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
  if (status !== 200 || !data || typeof data !== 'object' || Array.isArray(data) ||
      typeof data.configVersion !== 'string' || !/^[0-9a-f]{64}(?![\s\S])/.test(data.configVersion)) throw invalid();
  if ('collection' in data && data.collection !== undefined &&
      (typeof data.collection !== 'string' || !COLLECTION_NAME_RE.test(data.collection) || data.collection === 'all')) throw invalid();
  const fields = (key: 'filterFields' | 'dateFields') => {
    const items = data[key];
    if (!Array.isArray(items)) throw invalid();
    const names = new Set<string>();
    for (const entry of items) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !SOURCE_ID_RE.test(typeof entry.name === 'string' ? entry.name : '') ||
          names.has(entry.name) || !nonblank(entry.column) ||
          ('expansionColumn' in entry && !nonblank(entry.expansionColumn)) ||
          ('requiresPrefix' in entry && typeof entry.requiresPrefix !== 'boolean') ||
          ('label' in entry && typeof entry.label !== 'string')) throw invalid();
      names.add(entry.name);
    }
    return items;
  };
  const filterFields = fields('filterFields');
  const dateFields = fields('dateFields');
  const preparedFields = data.preparedFields;
  if (!preparedFields || typeof preparedFields !== 'object' || Array.isArray(preparedFields) ||
      !Array.isArray(preparedFields.text) || !preparedFields.text.every(nonblank) ||
      ['key', 'title', 'url', 'identifiers', 'date_default'].some(
        (key) => preparedFields[key] !== null && typeof preparedFields[key] !== 'string',
      ) ||
      ('citation_roles' in preparedFields &&
        preparedFields.citation_roles !== undefined &&
        preparedFields.citation_roles !== null &&
        typeof preparedFields.citation_roles !== 'string')) throw invalid();
  if (preparedFields.key !== 'member_key' ||
      (preparedFields.date_default !== null && !dateFields.some((entry) => entry.name === preparedFields.date_default))) throw invalid();
  if ('pageOffsets' in preparedFields && preparedFields.pageOffsets !== undefined) {
    const po = preparedFields.pageOffsets;
    if (!po || typeof po !== 'object' || Array.isArray(po) ||
        Object.entries(po).some(([field, col]) => !preparedFields.text.includes(field) || !nonblank(col))) {
      throw invalid();
    }
  }
  const facetLabels = data.facetLabels ?? {};
  if (typeof facetLabels !== 'object' || Array.isArray(facetLabels) ||
      Object.values(facetLabels).some((labels) => !labels || typeof labels !== 'object' ||
        Array.isArray(labels) || Object.values(labels).some((label) => typeof label !== 'string'))) throw invalid();
  const optionalStringArray = (key: 'citedReferenceCoverage' | 'citedReferenceKinds' | 'citationRoles'): string[] | undefined => {
    if (!(key in data) || data[key] === undefined) return undefined;
    if (!Array.isArray(data[key]) || !data[key].every(nonblank)) throw invalid();
    return [...data[key]];
  };
  const citedReferenceCoverage = optionalStringArray('citedReferenceCoverage');
  const citedReferenceKinds = optionalStringArray('citedReferenceKinds');
  const citationRoles = optionalStringArray('citationRoles');
  if ('queryPlanner' in data && data.queryPlanner !== undefined && data.queryPlanner !== null && typeof data.queryPlanner !== 'string') {
    throw invalid();
  }
  const queryPlanner = typeof data.queryPlanner === 'string' && data.queryPlanner.trim() ? data.queryPlanner.trim() : data.queryPlanner === null ? null : undefined;
  return {
    ...(typeof data.collection === 'string' ? { collection: data.collection } : {}),
    configVersion: data.configVersion,
    filterFields,
    dateFields,
    preparedFields,
    facetLabels,
    ...(citedReferenceCoverage !== undefined ? { citedReferenceCoverage } : {}),
    ...(citedReferenceKinds !== undefined ? { citedReferenceKinds } : {}),
    ...(citationRoles !== undefined ? { citationRoles } : {}),
    ...(queryPlanner !== undefined ? { queryPlanner } : {}),
  };
}

export function isDerivedFieldDisclosed(
  column: string | null | undefined,
  allowed: Set<string> | null,
  target?: SearchSourceMapTarget,
  withheld?: ReadonlySet<string>,
): boolean {
  if (!column) return false;
  if (allowed === null) return true;
  if (withheld?.has(column)) return false;
  const derived = target?.derivedFieldSources;
  if (derived && Object.hasOwn(derived, column)) {
    const constituents = derived[column];
    return Array.isArray(constituents) && constituents.length > 0 && constituents.every((col) => allowed.has(col));
  }
  return allowed.has(column);
}

export function isUrlDisclosed(
  allowed: Set<string> | null,
  target: SearchSourceMapTarget | undefined,
  meta: SereneDbCatalogMeta | undefined,
  withheld?: ReadonlySet<string>,
): boolean {
  const urlCol = meta?.preparedFields.url;
  if (!urlCol) return false;
  if (allowed === null) return true;
  if (target?.sourceUrlField) return !withheld?.has(target.sourceUrlField) && allowed.has(target.sourceUrlField);
  return isDerivedFieldDisclosed(urlCol, allowed, target, withheld);
}

function dateColumnAllowed(
  column: string | undefined,
  allowed: Set<string> | null,
  target?: SearchSourceMapTarget,
): boolean {
  return column !== undefined && (allowed === null || isDerivedFieldDisclosed(column, allowed, target));
}

export function scopedCatalogMetadata(
  snapshot: CatalogSnapshot,
  audience: CatalogAudience,
  meta: SereneDbCatalogMeta,
  sourceIds?: readonly string[],
  precomputedMaps?: SearchCatalogMaps,
) {
  const maps = precomputedMaps ?? buildCatalogMaps(snapshot, audience);
  const { mappedSourceIds, sourceToAlias } = maps;
  const activeSourceIds = sourceIds
    ? [...new Set(sourceIds)].filter((sid) => mappedSourceIds.has(sid))
    : [...mappedSourceIds];
  const activeEntries = activeSourceIds
    .map((sid) => {
      const alias = sourceToAlias.get(sid);
      if (!alias) return undefined;
      return {
        sourceId: sid,
        alias,
        allowed: getAllowed(maps, alias, meta),
        target: maps.sourceTargets.get(sid),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  if (activeEntries.length === 0) {
    throw new SearchServiceError(
      'search_not_indexed',
      `Catalog '${snapshot.id}' does not map any disclosed dataset to SereneDB.`,
      400,
    );
  }
  const dateColumn = resolveDateColumn(meta.preparedFields.date_default, meta);
  const recencySources = dateColumn
    ? activeEntries
        .filter(({ allowed, target }) => allowed === null || isDerivedFieldDisclosed(dateColumn, allowed, target))
        .map(({ sourceId }) => sourceId)
    : [];
  const idColumn = meta.preparedFields.identifiers;
  const identifierSources = idColumn
    ? activeEntries
        .filter(({ allowed, target }) => allowed === null || isDerivedFieldDisclosed(idColumn, allowed, target))
        .map(({ sourceId }) => sourceId)
    : [];
  const isFieldAllowed = (f: { name: string; column?: string; expansionColumn?: string }) =>
    activeEntries.some(({ allowed, target }) =>
      allowed === null ||
      (isDerivedFieldDisclosed(f.column, allowed, target) &&
        (!f.expansionColumn || isDerivedFieldDisclosed(f.expansionColumn, allowed, target))),
    );
  const citedRefDisclosed = activeEntries.some(({ allowed, target }) =>
    isSingleFieldAllowed('cited_reference', allowed, 'filter', meta, target),
  );
  const citationRolesDisclosed = activeEntries.some(({ allowed, target }) =>
    isCitationRoleDisclosed(allowed, meta, target),
  );
  return {
    status: 'ok',
    catalogId: snapshot.id,
    configVersion: meta.configVersion,
    recencySources,
    identifierSources,
    filterFields: meta.filterFields.filter(isFieldAllowed).map((f) => ({
      name: f.name,
      ...(f.label ? { label: f.label } : {}),
      ...(f.requiresPrefix !== undefined ? { requiresPrefix: f.requiresPrefix } : {}),
    })),
    dateFields: meta.dateFields.filter(isFieldAllowed).map((f) => ({
      name: f.name,
      ...(f.label ? { label: f.label } : {}),
    })),
    ...(citedRefDisclosed && meta.citedReferenceKinds?.length
      ? { citedReferenceKinds: [...meta.citedReferenceKinds] }
      : {}),
    ...(citationRolesDisclosed && meta.citationRoles?.length
      ? { citationRoles: [...meta.citationRoles] }
      : {}),
  };
}

export function resolveSourceFilter(
  inputFilters: Record<string, string[]> | undefined,
  datasetSourceId?: string,
): { cleanFilters: Record<string, string[]>; effectiveSourceId?: string } {
  const cleanFilters: Record<string, string[]> = {};
  let filterSourceId: string | undefined;
  if (inputFilters && typeof inputFilters === 'object') {
    for (const [k, v] of Object.entries(inputFilters)) {
      if (k === 'source_id') {
        if (!Array.isArray(v) || v.length !== 1 || typeof v[0] !== 'string' || !SOURCE_ID_RE.test(v[0])) {
          throw new SearchServiceError(
            'invalid_search_request',
            'filters.source_id must be a single non-empty string when supplied.',
            400,
          );
        }
        filterSourceId = v[0];
      } else {
        cleanFilters[k] = v;
      }
    }
  }
  if (datasetSourceId && filterSourceId && datasetSourceId !== filterSourceId) {
    throw new SearchServiceError(
      'invalid_search_request',
      `Conflicting source_id '${filterSourceId}' for selected dataset source '${datasetSourceId}'.`,
      400,
    );
  }
  return { cleanFilters, effectiveSourceId: datasetSourceId ?? filterSourceId };
}

function isExplicitCompositeField(field?: Partial<CatalogField>): boolean {
  if (!field) return false;
  const physical = (field.physicalType ?? '').trim();
  if (/^(?:struct|object|map|jsonb?)\b/i.test(physical)) return true;
  if ((/\[\]$/.test(physical) || /^(?:list|array)\b/i.test(physical)) && /(?:struct|object|map|jsonb?)\b/i.test(physical)) {
    return true;
  }
  if (field.logicalType === 'object' || (Array.isArray(field.properties) && field.properties.length > 0)) return true;
  if (field.items && (definedColumnKind(field.items) === 'composite' || isExplicitCompositeField(field.items))) {
    return true;
  }
  return false;
}

export function getAllowed(
  maps: SearchCatalogMaps,
  alias: string | undefined,
  meta?: SereneDbCatalogMeta,
): Set<string> | null {
  const paths = alias ? maps.allowedPathsByAlias.get(alias) : undefined;
  if (paths === null) return null;
  const allowed = new Set(alias ? maps.allowedByAlias.get(alias) : undefined);
  if (!paths || !meta) return allowed;

  // SpicyEngine registers scalar display/date fields, plus filter/identifier/citation_roles columns
  // that may be backed by either whole-column disclosed ODCS scalars or scalar-lists (`each`).
  // Composite structs/objects/maps/JSON, nested, partial, and withheld columns stay strictly fail-closed.
  const definedKinds = alias ? maps.definedKindsByAlias.get(alias) : undefined;
  const propsByCol = alias ? maps.keyEvidence.get(alias)?.props : undefined;
  const pathsByCol = alias ? maps.allowedPathsByColByAlias.get(alias) : undefined;
  const useOf = (column: string, kind: ColumnKind) =>
    pathsByCol ? columnUseFromGrants(pathsByCol.get(column), kind) : columnUse(paths, column, kind);
  const scalarCols = new Set<string>();
  const flexibleCols = new Set<string>();
  const { text, title, url, identifiers } = meta.preparedFields;
  for (const column of [...text, title, url]) if (column) scalarCols.add(column);
  for (const { column } of meta.dateFields) if (column) scalarCols.add(column);
  for (const { column, expansionColumn } of meta.filterFields) {
    if (column) flexibleCols.add(column);
    if (expansionColumn) flexibleCols.add(expansionColumn);
  }
  if (identifiers) {
    const idKind = (meta.preparedFields as Record<string, unknown>).identifiersKind;
    if (idKind === 'scalar') scalarCols.add(identifiers);
    else flexibleCols.add(identifiers);
  }
  const citationRolesCol = meta.preparedFields.citation_roles;
  if (typeof citationRolesCol === 'string' && citationRolesCol) {
    flexibleCols.add(citationRolesCol);
  }
  for (const column of scalarCols) {
    if (flexibleCols.has(column)) continue;
    const prop = propsByCol?.get(column);
    if (!isExplicitCompositeField(prop) && useOf(column, 'scalar') === 'whole') allowed.add(column);
    else allowed.delete(column);
  }
  for (const column of flexibleCols) {
    const prop = propsByCol?.get(column);
    const odcsKind = definedKinds?.get(column) ?? 'unknown';
    let whole = false;
    if (!isExplicitCompositeField(prop)) {
      if (useOf(column, 'scalar-list') === 'whole') {
        whole = true;
      } else if (odcsKind === 'scalar' && useOf(column, 'scalar') === 'whole') {
        whole = true;
      }
    }
    if (whole) allowed.add(column);
    else allowed.delete(column);
  }
  return allowed;
}

export function resolveDateColumn(fieldName: string | null | undefined, meta?: SereneDbCatalogMeta): string | undefined {
  return meta?.dateFields.find((f) => f.name === fieldName)?.column;
}

export function isSingleFieldAllowed(
  fieldName: string,
  allowed: Set<string> | null,
  kind: 'filter' | 'date',
  catalogMeta?: SereneDbCatalogMeta,
  target?: SearchSourceMapTarget,
): boolean {
  if (allowed === null) return true;
  const fields = kind === 'date' ? catalogMeta?.dateFields : catalogMeta?.filterFields;
  const column = fields?.find((f) => f.name === fieldName)?.column;
  return column !== undefined && isDerivedFieldDisclosed(column, allowed, target);
}

export function isCitationRoleDisclosed(
  allowed: Set<string> | null,
  meta?: SereneDbCatalogMeta,
  target?: SearchSourceMapTarget,
): boolean {
  if (allowed === null) return true;
  if (!isSingleFieldAllowed('cited_reference', allowed, 'filter', meta, target)) return false;
  const rolesCol = meta?.preparedFields?.citation_roles;
  if (typeof rolesCol === 'string' && rolesCol && !isDerivedFieldDisclosed(rolesCol, allowed, target)) return false;
  return true;
}

export function validatePredicatesAgainstAllowed(
  input: SereneDbSearchRequestInput,
  allowed: Set<string> | null,
  meta?: SereneDbCatalogMeta,
  target?: SearchSourceMapTarget,
): void {
  const filtersAll = normalizeFiltersAll(input.filters_all);
  const citationRoles = normalizeCitationRoles(input.citation_roles);
  const dateField = input.date_field;
  if (dateField != null && (meta || allowed !== null) &&
      !dateColumnAllowed(resolveDateColumn(dateField, meta), allowed, target)) {
    throw new SearchServiceError('invalid_search_request', `Date field '${dateField}' is not disclosed in this catalog view.`, 400);
  }
  const defaultDate = meta?.preparedFields.date_default;
  if (dateField == null && (input.sort === 'recency' || input.date_from || input.date_to) &&
      !dateColumnAllowed(resolveDateColumn(defaultDate, meta), allowed, target)) {
    throw new SearchServiceError('invalid_search_request', 'Default date field for this request is not disclosed in this catalog view.', 400);
  }
  if (allowed === null) return;
  if (input.filters && typeof input.filters === 'object') {
    for (const key of Object.keys(input.filters)) {
      if (key === 'source_id') continue;
      if (!isSingleFieldAllowed(key, allowed, 'filter', meta, target)) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Filter field '${key}' is not disclosed in this catalog view.`,
          400,
        );
      }
    }
  }
  if (filtersAll) {
    for (const key of Object.keys(filtersAll)) {
      if (!isSingleFieldAllowed(key, allowed, 'filter', meta, target)) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Filter field '${key}' in filters_all is not disclosed in this catalog view.`,
          400,
        );
      }
    }
  }
  if (citationRoles && !isCitationRoleDisclosed(allowed, meta, target)) {
    throw new SearchServiceError(
      'invalid_search_request',
      'Citation role filtering requires a disclosed cited_reference field in this catalog view.',
      400,
    );
  }
  if (Array.isArray(input.missing_filters)) {
    for (const field of input.missing_filters) {
      if (typeof field !== 'string' || !isSingleFieldAllowed(field, allowed, 'filter', meta, target)) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Missing filter field '${String(field)}' is not disclosed in this catalog view.`,
          400,
        );
      }
    }
  }
  if (Array.isArray(input.include_descendants)) {
    for (const field of input.include_descendants) {
      if (typeof field !== 'string') {
        throw new SearchServiceError('invalid_search_request', 'include_descendants entries must be strings.', 400);
      }
      const descriptor = meta?.filterFields.find(
        (f) => f.name === field,
      );
      const colAllowed = descriptor?.column !== undefined && isDerivedFieldDisclosed(descriptor.column, allowed, target);
      const expAllowed =
        descriptor?.expansionColumn !== undefined &&
        isDerivedFieldDisclosed(descriptor.expansionColumn, allowed, target);
      if (!colAllowed || !expAllowed) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Descendant expansion field '${field}' is not disclosed in this catalog view.`,
          400,
        );
      }
    }
  }
  if (typeof input.identifier === 'string' && input.identifier.trim()) {
    const pf = meta?.preparedFields;
    if (!pf?.identifiers || !isDerivedFieldDisclosed(pf.identifiers, allowed, target)) {
      throw new SearchServiceError(
        'invalid_search_request',
        'Identifier search field is not disclosed in this catalog view.',
        400,
      );
    }
  }
}

export function buildCatalogMaps(snapshot: CatalogSnapshot | undefined, audience: CatalogAudience) {
  const sourceToAlias = new Map<string, string>();
  const aliasToSourceId = new Map<string, string>();
  const mappedSourceIds = new Set<string>();
  const datasetIdByAlias = new Map<string, string>();
  const keyEvidence = new Map<string, KeyEvidence>();
  const allowedByAlias = new Map<string, Set<string> | null>();
  const allowedPathsByAlias = new Map<string, FieldPath[] | null>();
  const allowedPathsByColByAlias = new Map<string, Map<string, FieldPath[]>>();
  const definedKindsByAlias = new Map<string, Map<string, ColumnKind>>();
  const sourceTargets = new Map<string, SearchSourceMapTarget>();

  if (!snapshot) {
    return {
      sourceToAlias,
      aliasToSourceId,
      mappedSourceIds,
      datasetIdByAlias,
      keyEvidence,
      allowedByAlias,
      allowedPathsByAlias,
      allowedPathsByColByAlias,
      definedKindsByAlias,
      sourceTargets,
    };
  }

  const catalog = snapshot.catalog;
  const ext = (catalog.extensions?.[ASSEMBLY_EXT] ?? {}) as Record<string, unknown>;
  const defs = (snapshot.definitions ?? ext.datasetDefinitions ?? {}) as Record<string, CatalogField>;
  const disclosedPathsMap =
    ext.disclosedDefinitionPaths &&
    typeof ext.disclosedDefinitionPaths === 'object' &&
    !Array.isArray(ext.disclosedDefinitionPaths)
      ? (ext.disclosedDefinitionPaths as Record<string, unknown>)
      : undefined;
  const hasDisclosedPaths = disclosedPathsMap !== undefined;
  const keyIdentitiesByDataset = mapKeyIdentities(catalog.identities ?? []);

  for (const ds of catalog.datasets ?? []) {
    const alias = String(ds.alias);
    datasetIdByAlias.set(alias, String(ds.id));
    const dsAny = ds as Record<string, unknown>;
    const schema = defs[alias] ?? { name: alias };
    const withheld = new Set<string>();
    for (const src of [dsAny.withheldColumns, schema?.withheldColumns]) {
      if (Array.isArray(src)) {
        for (const col of src) {
          if (typeof col === 'string' && col.length > 0) withheld.add(col);
        }
      }
    }
    const rawProps = Array.isArray(schema.properties) ? schema.properties : undefined;
    const props = rawProps ? rawProps.filter((p) => typeof p?.name === 'string') : [];
    const propNames = props
      .map((p) => (p && typeof p.name === 'string' ? String(p.name) : ''))
      .filter((n) => n.length > 0);
    const propSet = propNames.length > 0 ? new Set(propNames) : undefined;
    // Match disclosedDatasetFieldPaths: use `properties` name set when `schema.properties` exists (even if empty).
    const defPropNameSet = rawProps !== undefined ? new Set(rawProps.map(({ name }) => name)) : undefined;

    const grantedPaths = audience !== 'local' || hasDisclosedPaths
      ? dsAny.disclosure === 'withheld'
        ? []
        : filterDisclosedFieldPaths(disclosedPathsMap?.[alias], withheld, defPropNameSet)
      : undefined;
    const allowedPaths = dsAny.disclosure === 'withheld' ? []
      : grantedPaths !== undefined ? grantedPaths
      : withheld.size === 0 ? null
      : propNames.filter((name) => !withheld.has(name)).map((field) => [{ field }]);
    const pathsByCol = allowedPaths === null ? undefined : indexFieldPathsByColumn(allowedPaths);
    if (pathsByCol) {
      allowedPathsByColByAlias.set(alias, pathsByCol);
    }
    const definedKinds = new Map<string, ColumnKind>();
    const propMap = propSet ? new Map<string, CatalogField>() : undefined;
    let allowedSet: Set<string> | null = null;
    if (allowedPaths !== null) {
      allowedSet = new Set<string>();
    }
    for (const prop of props) {
      const kind = definedColumnKind(prop);
      definedKinds.set(prop.name, kind);
      if (propMap) propMap.set(prop.name, prop);
      if (allowedSet !== null && columnUseFromGrants(pathsByCol!.get(prop.name), kind) === 'whole') {
        allowedSet.add(prop.name);
      }
    }
    allowedByAlias.set(alias, allowedSet);
    allowedPathsByAlias.set(alias, allowedPaths);
    definedKindsByAlias.set(alias, definedKinds);

    const identities = keyIdentitiesByDataset.get(alias) ?? [];
    keyEvidence.set(alias, {
      ordered: orderedKeyNamesFromIdentities(identities, schema),
      identities,
      props: propMap,
      withheld,
    });
  }

  const { targets, conflict } = resolveEffectiveSearchSources(snapshot, audience);
  if (conflict) {
    throw new SearchServiceError('invalid_search_config', `Conflicting search source mapping '${conflict}'.`, 500);
  }
  for (const [sourceId, target] of targets) {
    sourceToAlias.set(sourceId, target.dataset);
    mappedSourceIds.add(sourceId);
    sourceTargets.set(sourceId, target);
    if (!aliasToSourceId.has(target.dataset)) aliasToSourceId.set(target.dataset, sourceId);
  }

  return {
    sourceToAlias,
    aliasToSourceId,
    mappedSourceIds,
    datasetIdByAlias,
    keyEvidence,
    allowedByAlias,
    allowedPathsByAlias,
    allowedPathsByColByAlias,
    definedKindsByAlias,
    sourceTargets,
  };
}

export function resolveScopeAndAllowed(
  snapshot: CatalogSnapshot | undefined,
  audience: CatalogAudience,
  request: SereneDbSearchRequestInput,
  mode: 'search' | 'facets',
) {
  if (snapshot?.capabilities?.search === false) {
    throw new SearchServiceError(
      'search_not_indexed',
      `Catalog '${snapshot.id}' does not have an active SereneDB search index.`,
      400,
    );
  }
  if (request.filters !== undefined && !isObject(request.filters)) {
    throw new SearchServiceError('invalid_search_request', 'Search filters must be an object when supplied.', 400);
  }
  const maps = buildCatalogMaps(snapshot, audience);
  let targetAlias: string | undefined;
  let datasetSourceId: string | undefined;
  let effectiveAllowed: Set<string> | null = null;

  const filterSource = request.filters?.source_id;
  let filterSid: string | undefined;
  if (request.filters && Object.hasOwn(request.filters, 'source_id')) {
    if (!Array.isArray(filterSource) || filterSource.length !== 1 || typeof filterSource[0] !== 'string' || !SOURCE_ID_RE.test(filterSource[0])) {
      throw new SearchServiceError(
        'invalid_search_request',
        'filters.source_id must be a single non-empty string when supplied.',
        400,
      );
    }
    filterSid = filterSource[0];
  }

  if (request.dataset) {
    if (snapshot) {
      const matched = snapshot.catalog.datasets.find(
        (d) => d.alias === request.dataset || d.id === request.dataset,
      );
      if (!matched) {
        throw new SearchServiceError('unknown_dataset', `Dataset ${request.dataset} is not disclosed in this catalog.`, 404);
      }
      targetAlias = matched.alias;
      if (!maps.aliasToSourceId.has(targetAlias)) {
        throw new SearchServiceError(
          'search_not_indexed',
          `Dataset '${targetAlias}' is not mapped in the SereneDB search index.`,
          400,
        );
      }
      datasetSourceId = maps.aliasToSourceId.get(targetAlias)!;
      effectiveAllowed = getAllowed(maps, targetAlias);
    } else {
      targetAlias = request.dataset;
      datasetSourceId = normalizeSereneDbSourceId(request.dataset);
    }
  } else if (snapshot) {
    if (filterSid) {
      const aliasFromFilter = maps.sourceToAlias.get(filterSid);
      if (!aliasFromFilter) {
        throw new SearchServiceError(
          'unknown_dataset',
          `Source '${filterSid}' is not disclosed in catalog '${snapshot.id}'.`,
          404,
        );
      }
      targetAlias = aliasFromFilter;
      datasetSourceId = filterSid;
      effectiveAllowed = getAllowed(maps, aliasFromFilter);
    } else {
      const mappedSources = [...maps.mappedSourceIds];
      if (mappedSources.length === 0) {
        throw new SearchServiceError(
          'search_not_indexed',
          `Catalog '${snapshot.id}' does not map any disclosed dataset to SereneDB.`,
          400,
        );
      }
      if (mappedSources.length === 1) {
        datasetSourceId = mappedSources[0]!;
        targetAlias = maps.sourceToAlias.get(datasetSourceId);
        effectiveAllowed = getAllowed(maps, targetAlias);
      } else {
        throw new SearchServiceError(
          'invalid_search_request',
          `${mode === 'facets' ? 'Facets require' : 'Search requires'} a dataset selection when the catalog indexes multiple SereneDB sources.`,
          400,
        );
      }
    }
  }

  if (datasetSourceId && filterSid && datasetSourceId !== filterSid) {
    throw new SearchServiceError(
      'invalid_search_request',
      `Conflicting source_id filter '${filterSid}' for dataset source '${datasetSourceId}'.`,
      400,
    );
  }

  return {
    maps,
    targetAlias,
    datasetSourceId,
    effectiveAllowed,
  };
}

export function isSnippetSourceDisclosed(
  source: string,
  allowed: Set<string>,
  target: SearchSourceMapTarget | undefined,
  meta: SereneDbCatalogMeta | undefined,
  withheld?: ReadonlySet<string>,
): boolean {
  if (withheld?.has(source)) return false;
  return (
    indexedFieldDisclosed(source, allowed, target, meta, withheld) ||
    ((source === 'body' || allowed.has(source)) &&
      !Object.hasOwn(target?.snippetSourceFields ?? {}, source) &&
      Boolean(target?.allowSnippetFields?.includes(source)))
  );
}

export function publicSearchFieldScope(
  allowed: Set<string> | null,
  target: SearchSourceMapTarget | undefined,
  meta: SereneDbCatalogMeta | undefined,
  withheld?: ReadonlySet<string>,
): SearchFieldScope | undefined {
  if (allowed === null || !meta) return undefined;
  const pf = meta.preparedFields;
  const hasCitedFilter = meta.filterFields.some((f) => f.name === 'cited_reference');
  const includeCited =
    hasCitedFilter &&
    !withheld?.has('cited_reference') &&
    isSingleFieldAllowed('cited_reference', allowed, 'filter', meta, target);
  return {
    text: pf.text.filter((col) => !withheld?.has(col) && isSnippetSourceDisclosed(col, allowed, target, meta, withheld)),
    include_title: Boolean(pf.title && !withheld?.has(pf.title) && indexedFieldDisclosed(pf.title, allowed, target, meta, withheld)),
    include_identifiers: Boolean(pf.identifiers && isDerivedFieldDisclosed(pf.identifiers, allowed, target, withheld)),
    ...(includeCited ? { include_cited_reference: true } : {}),
  };
}

export function serializeSearchFieldScopeForWire(scope: SearchFieldScope): Record<string, unknown> {
  if (scope.by_source && Object.keys(scope.by_source).length > 0) {
    // Emit only `by_source` so spicyengine validates each source independently without top-level intersection.
    return { by_source: scope.by_source };
  }
  return {
    text: scope.text,
    include_title: scope.include_title,
    include_identifiers: scope.include_identifiers,
    ...(scope.include_cited_reference !== undefined
      ? { include_cited_reference: scope.include_cited_reference }
      : {}),
  };
}

function flatSearchFieldScopesMatch(expected: SearchFieldScopeFlat, observed: unknown): boolean {
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return false;
  const obs = observed as Record<string, unknown>;
  return (
    Array.isArray(obs.text) &&
    obs.text.length === expected.text.length &&
    obs.text.every((col, idx) => col === expected.text[idx]) &&
    obs.include_title === expected.include_title &&
    obs.include_identifiers === expected.include_identifiers &&
    (obs.include_cited_reference === undefined ? false : obs.include_cited_reference) === Boolean(expected.include_cited_reference)
  );
}

export function searchFieldScopesMatch(
  expected: SearchFieldScope | undefined,
  observed: unknown,
): boolean {
  if (!expected || !observed || typeof observed !== 'object' || Array.isArray(observed)) return false;
  const obs = observed as Record<string, unknown>;
  if (expected.by_source && Object.keys(expected.by_source).length > 0) {
    if (!obs.by_source || typeof obs.by_source !== 'object' || Array.isArray(obs.by_source)) return false;
    const obsBy = obs.by_source as Record<string, unknown>;
    const expKeys = Object.keys(expected.by_source);
    const obsKeys = Object.keys(obsBy);
    if (expKeys.length !== obsKeys.length) return false;
    for (const sid of expKeys) {
      if (!Object.hasOwn(obsBy, sid)) return false;
      if (!flatSearchFieldScopesMatch(expected.by_source[sid]!, obsBy[sid])) return false;
    }
    if (obs.text !== undefined || obs.include_title !== undefined || obs.include_identifiers !== undefined) {
      return flatSearchFieldScopesMatch(expected, obs);
    }
    if (
      obs.include_cited_reference !== undefined &&
      obs.include_cited_reference !== Boolean(expected.include_cited_reference)
    ) {
      return false;
    }
    return true;
  }
  if (obs.by_source !== undefined) return false;
  return flatSearchFieldScopesMatch(expected, obs);
}

export function buildWirePayload(
  input: SereneDbSearchRequestInput,
  datasetSourceId?: string,
  configVersion?: string,
  searchFields?: SearchFieldScope,
  collection?: string,
): Record<string, unknown> {
  const limit = input.limit === undefined ? DEFAULT_SEARCH_LIMIT : exactSafeInteger(input.limit);
  if (limit === undefined || limit < 1 || limit > 50) {
    throw new SearchServiceError('invalid_search_request', 'Search limit must be an integer between 1 and 50.', 400);
  }
  const page = input.page === undefined ? 1 : exactSafeInteger(input.page);
  if (page === undefined || page < 1) {
    throw new SearchServiceError('invalid_search_request', 'Search page must be an integer >= 1.', 400);
  }
  if (page * limit > 1000) {
    throw new SearchServiceError('invalid_search_request', 'Search window page * limit cannot exceed 1000.', 400);
  }
  const validCollection = validateCollectionName(collection);
  const { cleanFilters, effectiveSourceId } = resolveSourceFilter(input.filters, datasetSourceId);
  const filtersAll = normalizeFiltersAll(input.filters_all);
  const citationRoles = normalizeCitationRoles(input.citation_roles);
  const payload: Record<string, unknown> = {
    ...(validCollection ? { collection: validCollection } : {}),
    query: String(input.query ?? ''),
    limit,
    page,
    sort: input.sort,
    must: Array.isArray(input.must) ? input.must.map(String) : [],
    matching: String(input.matching ?? 'all'),
    date_from: input.date_from ?? null,
    date_to: input.date_to ?? null,
    filters: cleanFilters,
  };
  if (filtersAll && Object.keys(filtersAll).length > 0) {
    payload.filters_all = filtersAll;
  }
  if (citationRoles) {
    payload.citation_roles = citationRoles;
  }
  if (effectiveSourceId) {
    payload.source_id = effectiveSourceId;
  }
  const trimmedIdentifier = typeof input.identifier === 'string' ? input.identifier.trim() : '';
  if (trimmedIdentifier) {
    payload.identifier = trimmedIdentifier;
  }
  if (input.date_field) payload.date_field = input.date_field;
  if (input.include_descendants) payload.include_descendants = input.include_descendants;
  if (input.missing_filters) payload.missing_filters = input.missing_filters;
  if (input.hybrid) payload.hybrid = input.hybrid;
  if (searchFields) payload.search_fields = serializeSearchFieldScopeForWire(searchFields);
  if (input.configVersion) {
    payload.configVersion = input.configVersion;
  } else if (configVersion) {
    payload.configVersion = configVersion;
  }
  return payload;
}

export function buildFacetInnerRequest(
  input: SereneDbSearchRequestInput,
  datasetSourceId?: string,
  searchFields?: SearchFieldScope,
): Record<string, unknown> {
  const { cleanFilters, effectiveSourceId } = resolveSourceFilter(input.filters, datasetSourceId);
  const filtersAll = normalizeFiltersAll(input.filters_all);
  const citationRoles = normalizeCitationRoles(input.citation_roles);

  const req: Record<string, unknown> = {
    query: String(input.query ?? ''),
    must: Array.isArray(input.must) ? input.must.map(String) : [],
    matching: String(input.matching ?? 'all'),
    date_from: input.date_from ?? null,
    date_to: input.date_to ?? null,
    filters: cleanFilters,
  };
  if (filtersAll && Object.keys(filtersAll).length > 0) {
    req.filters_all = filtersAll;
  }
  if (citationRoles) {
    req.citation_roles = citationRoles;
  }
  if (effectiveSourceId) {
    req.source_id = effectiveSourceId;
  }
  const trimmedIdentifier = typeof input.identifier === 'string' ? input.identifier.trim() : '';
  if (trimmedIdentifier) {
    req.identifier = trimmedIdentifier;
  }
  if (input.date_field) req.date_field = input.date_field;
  if (input.include_descendants) req.include_descendants = input.include_descendants;
  if (input.missing_filters) req.missing_filters = input.missing_filters;
  if (searchFields) req.search_fields = serializeSearchFieldScopeForWire(searchFields);
  return req;
}

export function buildSingleFacetWire(
  field: string,
  innerRequest: Record<string, unknown>,
  input: SereneDbSearchRequestInput,
  configVersion?: string,
  collection?: string,
): Record<string, unknown> {
  const rawLimit = input.limit === undefined ? 25 : exactSafeInteger(input.limit);
  if (rawLimit === undefined || rawLimit < 1) {
    throw new SearchServiceError('invalid_search_request', 'Facet limit must be an integer >= 1.', 400);
  }
  const validCollection = validateCollectionName(collection);
  const wire: Record<string, unknown> = {
    ...(validCollection ? { collection: validCollection } : {}),
    field,
    request: innerRequest,
    limit: Math.min(rawLimit, 50),
  };
  if (typeof input.prefix === 'string' && input.prefix.length > 0) {
    wire.prefix = input.prefix;
  }
  if (typeof input.after === 'string' && input.after.length > 0) {
    wire.after = input.after;
  }
  if (input.include_values !== undefined) {
    wire.include_values = input.include_values;
  }
  if (configVersion) {
    wire.configVersion = configVersion;
  }
  return wire;
}

export function buildBatchFacetWire(
  fields: readonly string[],
  innerRequest: Record<string, unknown>,
  input: SereneDbSearchRequestInput,
  configVersion?: string,
  collection?: string,
): Record<string, unknown> {
  const rawLimit = input.limit === undefined ? 25 : exactSafeInteger(input.limit);
  if (rawLimit === undefined || rawLimit < 1) {
    throw new SearchServiceError('invalid_search_request', 'Facet limit must be an integer >= 1.', 400);
  }
  const validCollection = validateCollectionName(collection);
  const wire: Record<string, unknown> = {
    ...(validCollection ? { collection: validCollection } : {}),
    fields: [...fields],
    request: innerRequest,
    limit: Math.min(rawLimit, 50),
  };
  if (configVersion) {
    wire.configVersion = configVersion;
  }
  return wire;
}

export function copyDisplayFields(
  raw: Record<string, unknown>,
  out: Record<string, unknown>,
  allowed: Set<string>,
  target: SearchSourceMapTarget | undefined,
  meta: SereneDbCatalogMeta | undefined,
): void {
  const pf = meta?.preparedFields;
  if (pf?.title && indexedFieldDisclosed(pf.title, allowed, target, meta) && raw.title !== undefined) out.title = raw.title;
  if (isUrlDisclosed(allowed, target, meta)) {
    for (const key of ['url', 'source_url']) {
      if (raw[key] !== undefined) out[key] = raw[key];
    }
  }
  const dateColumn = resolveDateColumn(pf?.date_default, meta);
  if (dateColumnAllowed(dateColumn, allowed, target) && raw.publication_date !== undefined) {
    out.publication_date = raw.publication_date;
  }
}

export function sanitizeSearchHit(
  rawHit: Record<string, any>,
  allowed: Set<string> | null,
  target: SearchSourceMapTarget | undefined,
  pkDisclosed: boolean,
  locator: Record<string, unknown> | undefined,
  meta?: SereneDbCatalogMeta,
  scoreVerified = false,
): Record<string, unknown> {
  if (allowed === null) {
    const hit = structuredClone(rawHit);
    if (locator) hit.locator = locator;
    return hit;
  }
  const prepared = meta?.preparedFields;
  const urlDisclosed = isUrlDisclosed(allowed, target, meta);
  const sourceSnippet = rawHit.snippet;
  let snippet: Record<string, unknown> | undefined;
  let snippetProvenDisclosed = false;
  let snippetSourceCol: string | undefined;
  if (sourceSnippet && typeof sourceSnippet === 'object' && !Array.isArray(sourceSnippet)) {
    const field = sourceSnippet.field;
    const rawSourceCol = typeof sourceSnippet.source_column === 'string' ? sourceSnippet.source_column : undefined;
    const sources = [...(prepared?.text ?? []), ...(prepared?.title ? [prepared.title] : [])];
    // When SpicyEngine reports the actual source_column (ss-4amj), authorize against that column
    // directly; otherwise fall back to the conservative COALESCE contributor check.
    const hasProvenSource = Boolean(rawSourceCol && sources.includes(rawSourceCol));
    const contributors = hasProvenSource
      ? [rawSourceCol!]
      : (field === sources[0] ? sources : [field]);
    const validField = hasProvenSource ? true : sources.includes(field);
    const redactedSnippet = !validField || !contributors.every((source) =>
      isSnippetSourceDisclosed(source, allowed, target, meta));
    if (redactedSnippet) {
      snippet = { text: '', highlights: [], redacted: true };
    } else {
      snippetProvenDisclosed = hasProvenSource;
      snippetSourceCol = rawSourceCol;
      const keys = ['text', 'field', 'spans', 'highlights'];
      if (hasProvenSource) keys.push('source_column');
      const actualCol = rawSourceCol ?? field;
      const offsetCol = typeof sourceSnippet.page_offset_column === 'string' ? sourceSnippet.page_offset_column : undefined;
      const expectedOffsetCol = prepared?.pageOffsets?.[actualCol];
      const pageOffsetDisclosed = Boolean(
        offsetCol &&
        expectedOffsetCol &&
        offsetCol === expectedOffsetCol &&
        (allowed.has(offsetCol) || target?.allowPageOffsetColumns?.includes(offsetCol)),
      );
      if (pageOffsetDisclosed) {
        keys.push('page', 'page_end', 'page_offset_column');
        if (pkDisclosed) keys.push('page_url', 'page_end_url');
        if (urlDisclosed) keys.push('url');
      }
      snippet = Object.fromEntries(keys.filter((key) => Object.hasOwn(sourceSnippet, key))
        .map((key) => [key, sourceSnippet[key]]));
    }
  }
  const facets =
    rawHit.facets && typeof rawHit.facets === 'object'
      ? Object.fromEntries(Object.entries(rawHit.facets).filter(([k]) => isSingleFieldAllowed(k, allowed, 'filter', meta, target)))
      : undefined;
  const dates =
    rawHit.dates && typeof rawHit.dates === 'object'
      ? Object.fromEntries(Object.entries(rawHit.dates).filter(([k]) => isSingleFieldAllowed(k, allowed, 'date', meta, target)))
      : undefined;

  const safeHit: Record<string, any> = {};
  const keys = ['source_id'];
  if (typeof rawHit.collection === 'string' && COLLECTION_NAME_RE.test(rawHit.collection)) {
    keys.push('collection');
  }
  if (scoreVerified) {
    keys.push('score');
    if (
      (typeof rawHit.rrf_score === 'number' && Number.isFinite(rawHit.rrf_score)) ||
      (typeof rawHit.rrf_score === 'string' && rawHit.rrf_score.trim() && Number.isFinite(Number(rawHit.rrf_score)))
    ) {
      keys.push('rrf_score');
    }
    if (typeof rawHit.branch_rank === 'number' && Number.isInteger(rawHit.branch_rank) && rawHit.branch_rank >= 1) {
      keys.push('branch_rank');
    }
    if (isCitationRoleDisclosed(allowed, meta, target)) {
      if (typeof rawHit.citation_rank === 'number' && Number.isInteger(rawHit.citation_rank) &&
          rawHit.citation_rank >= 0 && rawHit.citation_rank <= 4) {
        keys.push('citation_rank');
      }
      if (typeof rawHit.citation_tier === 'string' && CITATION_TIER_SET.has(rawHit.citation_tier)) {
        keys.push('citation_tier');
      }
    }
  }
  if (pkDisclosed) {
    keys.push('id', 'member_key');
    if (typeof rawHit.record === 'string') keys.push('record');
    if (snippetProvenDisclosed && snippetSourceCol && rawHit.snippet?.field === snippetSourceCol) {
      if (typeof rawHit.passage_url === 'string') keys.push('passage_url');
      if (rawHit.passage && typeof rawHit.passage === 'object' && !Array.isArray(rawHit.passage)) {
        keys.push('passage');
      }
    }
  }
  copyDisplayFields(rawHit, safeHit, allowed, target, meta);
  if (prepared?.title && indexedFieldDisclosed(prepared.title, allowed, target, meta) && urlDisclosed) {
    keys.push('display_truncated');
  }
  for (const key of keys) {
    if (rawHit[key] !== undefined) safeHit[key] = rawHit[key];
  }
  if (facets !== undefined) safeHit.facets = facets;
  if (dates !== undefined) safeHit.dates = dates;
  if (snippet !== undefined) safeHit.snippet = snippet;
  if (locator) safeHit.locator = locator;
  return safeHit;
}

// Prepared values with declared constituents require grants for each source column.
export function indexedFieldDisclosed(
  field: string,
  allowed: Set<string>,
  target: SearchSourceMapTarget | undefined,
  meta: SereneDbCatalogMeta | undefined,
  withheld?: ReadonlySet<string>,
): boolean {
  if (withheld?.has(field)) return false;
  if (Object.hasOwn(target?.snippetSourceFields ?? {}, field)) {
    const columns = target!.snippetSourceFields![field]!;
    return columns.length > 0 && columns.every((column) => allowed.has(column));
  }
  return allowed.has(field) && (field === meta?.preparedFields.title ||
    Boolean(target?.directTextFields?.includes(field) && meta?.preparedFields.text.includes(field)));
}

function encodeExactObject(value: ExactObject): ExactObject {
  return Object.hasOwn(value, '$object') || Object.hasOwn(value, '$number') ? { $object: Object.entries(value) } : value;
}

export function sanitizeSearchRecord(
  rawData: Record<string, any>, sid: string, mk: string, allowed: Set<string> | null,
  allowedPaths: FieldPath[] | null, target: SearchSourceMapTarget | undefined,
  pkDisclosed: boolean, withheldKeyFields: string[], locator: Record<string, unknown> | undefined,
  meta: SereneDbCatalogMeta | undefined,
  withheld?: ReadonlySet<string>,
): Record<string, unknown> {
  if (allowedPaths === null) {
    const out: Record<string, any> = structuredClone(rawData);
    if (locator) out.locator = locator;
    out.status = 'succeeded';
    return out;
  }

  const effAllowed = allowed ?? new Set<string>();
  const safeOut: Record<string, unknown> = { status: 'succeeded' };
  if (pkDisclosed) {
    safeOut.id = rawData.id ?? `${sid}:${mk}`;
    safeOut.member_key = mk;
  }
  for (const key of ['source_id']) {
    if (rawData[key] !== undefined) safeOut[key] = rawData[key];
  }
  copyDisplayFields(rawData, safeOut, effAllowed, target, meta);
  const pf = meta?.preparedFields;
  const urlDisclosed = isUrlDisclosed(effAllowed, target, meta);
  const defaultDateCol = resolveDateColumn(pf?.date_default, meta);
  const defaultDateAllowed = dateColumnAllowed(defaultDateCol, effAllowed, target);
  if (rawData.record && typeof rawData.record === 'object' && !Array.isArray(rawData.record)) {
    const rawRec = rawData.record as Record<string, unknown>;
    if (safeOut.title === undefined && pf?.title && indexedFieldDisclosed(pf.title, effAllowed, target, meta)) {
      if (rawRec.title !== undefined) safeOut.title = structuredClone(rawRec.title);
      else if (rawRec[pf.title] !== undefined) safeOut.title = structuredClone(rawRec[pf.title]);
    }
    if (urlDisclosed) {
      for (const key of ['url', 'source_url']) {
        if (safeOut[key] === undefined && rawRec[key] !== undefined) {
          safeOut[key] = structuredClone(rawRec[key]);
        }
      }
      if (safeOut.source_url === undefined && pf?.url && rawRec[pf.url] !== undefined) {
        safeOut.source_url = structuredClone(rawRec[pf.url]);
      }
    }
    if (defaultDateAllowed && defaultDateCol) {
      if (safeOut.publication_date === undefined) {
        if (rawRec.publication_date !== undefined) safeOut.publication_date = structuredClone(rawRec.publication_date);
        else if (rawRec[defaultDateCol] !== undefined) safeOut.publication_date = structuredClone(rawRec[defaultDateCol]);
      }
      if (defaultDateCol === 'document_date' && safeOut.document_date === undefined) {
        const docDate = rawData.document_date !== undefined ? rawData.document_date : rawRec.document_date;
        if (docDate !== undefined) safeOut.document_date = structuredClone(docDate);
      }
    }
  } else if (defaultDateAllowed && defaultDateCol === 'document_date' && safeOut.document_date === undefined && rawData.document_date !== undefined) {
    safeOut.document_date = structuredClone(rawData.document_date);
  }

  const recordPaths = allowedPaths.filter(([step]) => {
    if (!step || !('field' in step)) return false;
    const field = step.field;
    if (!pkDisclosed && (field === 'member_key' || withheldKeyFields.includes(field))) return false;
    if (field === pf?.url && !urlDisclosed) return false;
    if (Object.hasOwn(target?.derivedFieldSources ?? {}, field) && !isDerivedFieldDisclosed(field, effAllowed, target)) {
      return false;
    }
    const indexed = field === pf?.title || pf?.text.includes(field) || Object.hasOwn(target?.snippetSourceFields ?? {}, field);
    return !indexed || indexedFieldDisclosed(field, effAllowed, target, meta);
  });
  const allowedPathTopFields = new Set(
    allowedPaths.flatMap(([step]) => (step && 'field' in step ? [step.field] : [])),
  );
  const canAdmitPreparedKey = (field: string): boolean => {
    if (allowedPathTopFields.has(field)) return false;
    if (withheld?.has(field)) return false;
    if (!pkDisclosed && (field === 'member_key' || withheldKeyFields.includes(field))) return false;
    if (Object.hasOwn(target?.snippetSourceFields ?? {}, field) && indexedFieldDisclosed(field, effAllowed, target, meta, withheld)) {
      return true;
    }
    if (Object.hasOwn(target?.derivedFieldSources ?? {}, field) && isDerivedFieldDisclosed(field, effAllowed, target, withheld)) {
      return true;
    }
    if (field === pf?.url && urlDisclosed) {
      return true;
    }
    return false;
  };
  for (const key of ['record', 'values']) {
    if (rawData[key] && typeof rawData[key] === 'object' && !Array.isArray(rawData[key])) {
      const projected = projectExactRowByFieldPaths(rawData[key], recordPaths);
      const entries: [string, any][] = [...exactObjectEntries(projected)];
      const seenKeys = new Set(entries.map(([k]) => k));
      for (const [field, val] of exactObjectEntries(rawData[key] as ExactObject)) {
        if (seenKeys.has(field)) continue;
        if (canAdmitPreparedKey(field)) {
          entries.push([field, structuredClone(val)]);
          seenKeys.add(field);
        }
      }
      const merged = encodeExactObject(Object.fromEntries(entries));
      if (pkDisclosed) safeOut[key] = merged;
      else safeOut.values = encodeExactObject(Object.fromEntries([
        ...exactObjectEntries((safeOut.values as ExactObject | undefined) ?? {}),
        ...exactObjectEntries(merged),
      ]));
    }
  }
  if (locator) safeOut.locator = locator;
  return safeOut;
}


type SearchCatalogMaps = ReturnType<typeof buildCatalogMaps>;

function searchLocator(
  snapshot: CatalogSnapshot,
  maps: SearchCatalogMaps,
  alias: string,
  primaryKey?: ExactObject,
  includeCatalogTitle = false,
) {
  return {
    catalogId: snapshot.id,
    ...(includeCatalogTitle && snapshot.title ? { catalogTitle: snapshot.title } : {}),
    dataset: alias,
    datasetId: maps.datasetIdByAlias.get(alias),
    ...(primaryKey ? { primaryKey } : {}),
    versionId: null,
  };
}

export type FederatedCollectionScope = {
  source_id?: string;
  search_fields?: SearchFieldScope;
};

export type FederatedSourceOwner = {
  snapshot: CatalogSnapshot;
  collection: string;
  sourceId: string;
  alias: string;
  maps: SearchCatalogMaps;
  target: SearchSourceMapTarget | undefined;
  allowed: Set<string> | null;
  meta: SereneDbCatalogMeta;
  collectionSearchFields: SearchFieldScope | undefined;
};

function coversCitedReferenceTarget(coverage: readonly string[], target: string): boolean {
  for (const pattern of coverage) {
    if (pattern === target || pattern === '*') return true;
    if (pattern.endsWith('*') && target.startsWith(pattern.slice(0, -1))) return true;
  }
  return false;
}

function citedReferenceTargetsFromInput(input: SereneDbSearchRequestInput): string[] {
  const out: string[] = [];
  for (const map of [input.filters, input.filters_all]) {
    const vals = map && typeof map === 'object' ? (map as Record<string, unknown>).cited_reference : undefined;
    if (Array.isArray(vals)) {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) out.push(v.trim());
      }
    }
  }
  return out;
}

export function evaluateCatalogForFederation(
  snapshot: CatalogSnapshot,
  audience: CatalogAudience,
  input: SereneDbSearchRequestInput,
  meta: SereneDbCatalogMeta,
  collection: string,
  sourceIds?: readonly string[],
  precomputedMaps?: SearchCatalogMaps,
):
  | {
      eligible: true;
      scope: FederatedCollectionScope;
      owners: FederatedSourceOwner[];
    }
  | {
      eligible: false;
      reason: string;
      message: string;
    } {
  if (snapshot.capabilities?.search === false) {
    return {
      eligible: false,
      reason: 'search_not_indexed',
      message: `Catalog '${snapshot.id}' does not have an active SereneDB search index.`,
    };
  }
  const maps = precomputedMaps ?? buildCatalogMaps(snapshot, audience);
  const mappedSources = sourceIds
    ? [...new Set(sourceIds)].filter((sid) => maps.mappedSourceIds.has(sid))
    : [...maps.mappedSourceIds];
  if (mappedSources.length === 0) {
    return {
      eligible: false,
      reason: 'search_not_indexed',
      message: `Catalog '${snapshot.id}' does not map any disclosed dataset to SereneDB.`,
    };
  }

  const entries = mappedSources.map((sourceId) => {
    const alias = maps.sourceToAlias.get(sourceId)!;
    const allowed = getAllowed(maps, alias, meta);
    const target = maps.sourceTargets.get(sourceId);
    const evidence = maps.keyEvidence.get(alias);
    return { sourceId, alias, allowed, target, evidence };
  });

  const allUnrestricted = entries.every((e) => e.allowed === null);

  // Strict fail-closed intersection across every mapped source in the collection:
  // a column or prepared field is admitted ONLY if every mapped source is unrestricted or
  // explicitly discloses it (for prepared fields like `title`, via `snippetSourceFields` /
  // `directTextFields` / `allowSnippetFields` authorized on EVERY source). Never infer safety
  // from column absence in `datasetDefinitions` (which public catalog output strips for withheld columns).
  const isColumnSafeAcrossSources = (
    disclosedOn: (entry: (typeof entries)[number]) => boolean,
  ): boolean => entries.every((entry) => entry.allowed === null || disclosedOn(entry));

  const isFieldSafeAcrossSources = (fieldName: string, kind: 'filter' | 'date'): boolean => {
    const list = kind === 'date' ? meta.dateFields : meta.filterFields;
    const desc = list.find((f) => f.name === fieldName);
    if (!desc?.column) return false;
    if (allUnrestricted) return true;
    return isColumnSafeAcrossSources((e) => e.allowed === null || isDerivedFieldDisclosed(desc.column!, e.allowed, e.target));
  };

  // Check cited_reference coverage & filter disclosure
  const citedTargets = citedReferenceTargetsFromInput(input);
  if (citedTargets.length > 0) {
    if (!isFieldSafeAcrossSources('cited_reference', 'filter')) {
      return {
        eligible: false,
        reason: 'cited_reference_not_covered',
        message: `Catalog '${snapshot.id}' does not disclose cited_reference.`,
      };
    }
    if (
      Array.isArray(meta.citedReferenceCoverage) &&
      !citedTargets.every((t) => coversCitedReferenceTarget(meta.citedReferenceCoverage!, t))
    ) {
      return {
        eligible: false,
        reason: 'cited_reference_not_covered',
        message: `Catalog '${snapshot.id}' does not cover the requested cited_reference target(s).`,
      };
    }
  }

  // Check citation_roles disclosure
  const citationRoles = normalizeCitationRoles(input.citation_roles);
  if (citationRoles) {
    const rolesCol = meta.preparedFields.citation_roles;
    const rolesSafe =
      isFieldSafeAcrossSources('cited_reference', 'filter') &&
      (allUnrestricted ||
        !rolesCol ||
        isColumnSafeAcrossSources((e) => e.allowed === null || isDerivedFieldDisclosed(rolesCol, e.allowed, e.target)));
    if (!rolesSafe) {
      return {
        eligible: false,
        reason: 'cited_reference_not_covered',
        message: `Catalog '${snapshot.id}' does not disclose citation_roles/cited_reference.`,
      };
    }
  }

  // Check date predicates
  const dateField = input.date_field;
  if (dateField != null && !isFieldSafeAcrossSources(dateField, 'date')) {
    return {
      eligible: false,
      reason: 'unsupported_date_field',
      message: `Date field '${dateField}' is not disclosed in catalog '${snapshot.id}'.`,
    };
  }
  const defaultDate = meta.preparedFields.date_default;
  if (dateField == null && (input.sort === 'recency' || input.date_from || input.date_to)) {
    if (!defaultDate || !isFieldSafeAcrossSources(defaultDate, 'date')) {
      return {
        eligible: false,
        reason: 'unsupported_date_field',
        message: `Default date field is not disclosed in catalog '${snapshot.id}'.`,
      };
    }
  }

  // Check filters, filters_all, missing_filters, include_descendants
  if (input.filters && typeof input.filters === 'object') {
    for (const key of Object.keys(input.filters)) {
      if (!isFieldSafeAcrossSources(key, 'filter')) {
        return {
          eligible: false,
          reason: key === 'cited_reference' ? 'cited_reference_not_covered' : 'unsupported_filter',
          message: `Filter field '${key}' is not disclosed in catalog '${snapshot.id}'.`,
        };
      }
    }
  }
  const filtersAll = normalizeFiltersAll(input.filters_all);
  if (filtersAll) {
    for (const key of Object.keys(filtersAll)) {
      if (!isFieldSafeAcrossSources(key, 'filter')) {
        return {
          eligible: false,
          reason: key === 'cited_reference' ? 'cited_reference_not_covered' : 'unsupported_filter',
          message: `Filter field '${key}' in filters_all is not disclosed in catalog '${snapshot.id}'.`,
        };
      }
    }
  }
  if (Array.isArray(input.missing_filters)) {
    for (const field of input.missing_filters) {
      if (typeof field !== 'string' || !isFieldSafeAcrossSources(field, 'filter')) {
        return {
          eligible: false,
          reason: 'unsupported_filter',
          message: `Missing filter field '${String(field)}' is not disclosed in catalog '${snapshot.id}'.`,
        };
      }
    }
  }
  if (Array.isArray(input.include_descendants)) {
    for (const field of input.include_descendants) {
      const desc = typeof field === 'string' ? meta.filterFields.find((f) => f.name === field) : undefined;
      const ok =
        Boolean(desc?.column && desc?.expansionColumn) &&
        isFieldSafeAcrossSources(field, 'filter') &&
        (allUnrestricted ||
          isColumnSafeAcrossSources((e) => e.allowed === null || isDerivedFieldDisclosed(desc!.expansionColumn!, e.allowed, e.target)));
      if (!ok) {
        return {
          eligible: false,
          reason: 'unsupported_filter',
          message: `Descendant expansion field '${String(field)}' is not disclosed in catalog '${snapshot.id}'.`,
        };
      }
    }
  }

  // Check identifier predicate
  if (typeof input.identifier === 'string' && input.identifier.trim()) {
    const idCol = meta.preparedFields.identifiers;
    const idOk =
      Boolean(idCol) &&
      (allUnrestricted ||
        isColumnSafeAcrossSources((e) => e.allowed === null || isDerivedFieldDisclosed(idCol!, e.allowed, e.target)));
    if (!idOk) {
      return {
        eligible: false,
        reason: 'unsupported_identifier',
        message: `Identifier search field is not disclosed in catalog '${snapshot.id}'.`,
      };
    }
  }

  // Compute collection search_fields scope via strict fail-closed intersection across all mapped sources
  let collectionSearchFields: SearchFieldScope | undefined;
  if (!allUnrestricted) {
    const pf = meta.preparedFields;
    const text = pf.text.filter((col) =>
      isColumnSafeAcrossSources(
        (e) =>
          e.allowed === null ||
          isSnippetSourceDisclosed(col, e.allowed, e.target, meta, e.evidence?.withheld),
      ),
    );
    const include_title = Boolean(
      pf.title &&
        isColumnSafeAcrossSources(
          (e) =>
            e.allowed === null ||
            indexedFieldDisclosed(pf.title!, e.allowed, e.target, meta, e.evidence?.withheld),
        ),
    );
    const include_identifiers = Boolean(
      pf.identifiers &&
        isColumnSafeAcrossSources(
          (e) =>
            e.allowed === null ||
            isDerivedFieldDisclosed(pf.identifiers!, e.allowed, e.target, e.evidence?.withheld),
        ),
    );
    const hasCitedFilter = meta.filterFields.some((f) => f.name === 'cited_reference');
    const include_cited_reference =
      hasCitedFilter &&
      isColumnSafeAcrossSources(
        (e) =>
          e.allowed === null ||
          (!e.evidence?.withheld.has('cited_reference') &&
            isSingleFieldAllowed('cited_reference', e.allowed, 'filter', meta, e.target)),
      );
    collectionSearchFields = {
      text,
      include_title,
      include_identifiers,
      ...(include_cited_reference ? { include_cited_reference: true } : {}),
    };
  }

  const hasTextQuery = Boolean(
    (typeof input.query === 'string' && input.query.trim()) ||
      (Array.isArray(input.must) && input.must.some((m) => typeof m === 'string' && m.trim())),
  );
  if (
    hasTextQuery &&
    collectionSearchFields &&
    collectionSearchFields.text.length === 0 &&
    !collectionSearchFields.include_title
  ) {
    return {
      eligible: false,
      reason: 'no_searchable_text',
      message: `Catalog '${snapshot.id}' has no disclosed full-text search columns.`,
    };
  }

  const scope: FederatedCollectionScope = {
    ...(entries.length === 1 ? { source_id: entries[0]!.sourceId } : {}),
    ...(collectionSearchFields ? { search_fields: collectionSearchFields } : {}),
  };

  const owners: FederatedSourceOwner[] = entries.map((e) => ({
    snapshot,
    collection,
    sourceId: e.sourceId,
    alias: e.alias,
    maps,
    target: e.target,
    allowed: e.allowed,
    meta,
    collectionSearchFields,
  }));

  return { eligible: true, scope, owners };
}

export function buildFederatedWirePayload(
  input: SereneDbSearchRequestInput,
  collections: readonly string[],
  configVersions: Record<string, string>,
  collectionScopes: Record<string, FederatedCollectionScope>,
): Record<string, unknown> {
  if (input.hybrid !== undefined) {
    throw new SearchServiceError(
      'invalid_search_request',
      'Multi-collection search currently supports lexical and reverse-citation RRF only.',
      400,
    );
  }
  if (input.configVersion !== undefined && input.configVersion !== null && String(input.configVersion).trim() !== '') {
    throw new SearchServiceError(
      'invalid_search_request',
      'Use configVersions map for multi-collection search.',
      400,
    );
  }
  if (typeof input.dataset === 'string' && input.dataset.trim()) {
    throw new SearchServiceError(
      'invalid_search_request',
      'Cross-catalog search does not accept a single dataset parameter.',
      400,
    );
  }
  if (collections.length === 0 || collections.length > MAX_FEDERATED_COLLECTIONS) {
    throw new SearchServiceError(
      'invalid_search_request',
      `Multi-collection search requires between 1 and ${MAX_FEDERATED_COLLECTIONS} collections.`,
      400,
    );
  }
  const limit = input.limit === undefined ? DEFAULT_SEARCH_LIMIT : exactSafeInteger(input.limit);
  if (limit === undefined || limit < 1 || limit > 50) {
    throw new SearchServiceError('invalid_search_request', 'Search limit must be an integer between 1 and 50.', 400);
  }
  const page = input.page === undefined ? 1 : exactSafeInteger(input.page);
  if (page === undefined || page < 1) {
    throw new SearchServiceError('invalid_search_request', 'Search page must be an integer >= 1.', 400);
  }
  if (page * limit > MAX_FEDERATED_WINDOW) {
    throw new SearchServiceError(
      'invalid_search_request',
      `Multi-collection search window page * limit cannot exceed ${MAX_FEDERATED_WINDOW}.`,
      400,
    );
  }
  if (input.filters !== undefined && (!isObject(input.filters) || Array.isArray(input.filters))) {
    throw new SearchServiceError('invalid_search_request', 'Search filters must be an object when supplied.', 400);
  }
  if (input.filters && Object.hasOwn(input.filters, 'source_id')) {
    throw new SearchServiceError(
      'invalid_search_request',
      'Cross-catalog search does not accept filters.source_id; use a single catalogId to filter one source.',
      400,
    );
  }
  const filtersAll = normalizeFiltersAll(input.filters_all);
  const citationRoles = normalizeCitationRoles(input.citation_roles);
  const colSet = new Set(collections);
  let cleanWeights: Record<string, number> | undefined;
  if (input.weights !== undefined) {
    if (!isObject(input.weights) || Array.isArray(input.weights)) {
      throw new SearchServiceError('invalid_search_request', 'Search weights must be an object when supplied.', 400);
    }
    cleanWeights = {};
    for (const [col, w] of Object.entries(input.weights)) {
      if (!colSet.has(col)) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Weight collection '${col}' is not part of this search.`,
          400,
        );
      }
      if (typeof w !== 'number' || !Number.isFinite(w) || w < 0.01 || w > 10.0) {
        throw new SearchServiceError(
          'invalid_search_request',
          `Weight for collection '${col}' must be a finite number between 0.01 and 10.0.`,
          400,
        );
      }
      cleanWeights[col] = w;
    }
  }

  const wireCollectionScopes: Record<string, Record<string, unknown>> = {};
  for (const [col, scope] of Object.entries(collectionScopes)) {
    wireCollectionScopes[col] = {
      ...(scope.source_id ? { source_id: scope.source_id } : {}),
      ...(scope.search_fields ? { search_fields: serializeSearchFieldScopeForWire(scope.search_fields) } : {}),
    };
  }

  const payload: Record<string, unknown> = {
    collections: [...collections],
    configVersions: { ...configVersions },
    collection_scopes: wireCollectionScopes,
    query: String(input.query ?? ''),
    limit,
    page,
    sort: input.sort,
    must: Array.isArray(input.must) ? input.must.map(String) : [],
    matching: String(input.matching ?? 'all'),
    date_from: input.date_from ?? null,
    date_to: input.date_to ?? null,
    filters: input.filters ? { ...input.filters } : {},
  };
  if (filtersAll && Object.keys(filtersAll).length > 0) {
    payload.filters_all = filtersAll;
  }
  if (citationRoles) {
    payload.citation_roles = citationRoles;
  }
  if (cleanWeights && Object.keys(cleanWeights).length > 0) {
    payload.weights = cleanWeights;
  }
  const trimmedIdentifier = typeof input.identifier === 'string' ? input.identifier.trim() : '';
  if (trimmedIdentifier) {
    payload.identifier = trimmedIdentifier;
  }
  if (input.date_field) payload.date_field = input.date_field;
  if (input.include_descendants) payload.include_descendants = input.include_descendants;
  if (input.missing_filters) payload.missing_filters = input.missing_filters;
  return payload;
}

export function sanitizeFederatedSearchResults(
  rawResults: unknown,
  ownersByCollectionAndSource: ReadonlyMap<string, FederatedSourceOwner>,
  observedCollectionScopes: Record<string, any> | undefined,
): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  for (const rawHit of Array.isArray(rawResults) ? rawResults : []) {
    if (!rawHit || typeof rawHit !== 'object' || Array.isArray(rawHit)) continue;
    const col = typeof (rawHit as any).collection === 'string' ? (rawHit as any).collection : '';
    const sid = typeof (rawHit as any).source_id === 'string' ? (rawHit as any).source_id : '';
    if (!col || !sid) continue;
    const owner = ownersByCollectionAndSource.get(`${col}\0${sid}`);
    // Fail-closed: drop any hit whose (collection, source_id) is not in the admitted map.
    if (!owner) continue;
    const mk = String((rawHit as any).member_key ?? '');
    const { pkDisclosed, keyFields } = resolveKeyDisclosure(
      owner.maps.keyEvidence.get(owner.alias),
      owner.target,
      owner.allowed,
      owner.meta.preparedFields.key,
    );
    const locator = searchLocator(
      owner.snapshot,
      owner.maps,
      owner.alias,
      pkDisclosed ? decodeSereneDbMemberKey(mk, keyFields, owner.target?.keyEncoding) : undefined,
      true,
    );
    const scoreVerified =
      owner.allowed === null ||
      Boolean(
        owner.collectionSearchFields &&
          searchFieldScopesMatch(
            owner.collectionSearchFields,
            observedCollectionScopes?.[col]?.search_fields,
          ),
      );
    results.push(
      sanitizeSearchHit(
        rawHit as Record<string, any>,
        owner.allowed,
        owner.target,
        pkDisclosed,
        locator,
        owner.meta,
        scoreVerified,
      ),
    );
  }
  return results;
}

export function sanitizeSearchResults(
  rawResults: unknown, sourceId: unknown, targetAlias: string | undefined,
  maps: SearchCatalogMaps, snapshot: CatalogSnapshot | undefined, meta: SereneDbCatalogMeta | undefined,
  scoreVerified = false,
) {
  const results: Record<string, unknown>[] = [];
  const allowed = snapshot ? getAllowed(maps, targetAlias, meta) : null;
  for (const rawHit of Array.isArray(rawResults) ? rawResults : []) {
    if (!rawHit || typeof rawHit !== 'object') continue;
    const sid = typeof rawHit.source_id === 'string' ? rawHit.source_id : '';
    if (sourceId !== undefined && sid !== sourceId) continue;
    const mk = String((rawHit as any).member_key ?? '');

    if (snapshot) {
      const alias = maps.sourceToAlias.get(sid);
      if (!alias || alias !== targetAlias) continue;
      const target = maps.sourceTargets.get(sid);
      const { pkDisclosed, keyFields } = resolveKeyDisclosure(maps.keyEvidence.get(alias), target, allowed, meta?.preparedFields.key);
      const locator = searchLocator(snapshot, maps, alias, pkDisclosed ? decodeSereneDbMemberKey(mk, keyFields, target?.keyEncoding) : undefined);
      results.push(sanitizeSearchHit(rawHit as Record<string, any>, allowed, target, pkDisclosed, locator, meta, scoreVerified));
    } else {
      results.push(sanitizeSearchHit(rawHit as Record<string, any>, null, undefined, true, undefined));
    }
  }

  return results;
}


const MAX_FACET_FIELDS = 16;

export function admittedFacetFields(
  request: SereneDbSearchRequestInput, explicitField: string | undefined,
  allowed: Set<string> | null, meta: SereneDbCatalogMeta | undefined,
  target?: SearchSourceMapTarget,
): string[] {
  const facetAllowed = (field: string) => {
    const kind = meta?.dateFields.some((entry) => entry.name === field)
      ? 'date' : 'filter';
    return isSingleFieldAllowed(field, allowed, kind, meta, target);
  };
  if (explicitField && !facetAllowed(explicitField)) {
    throw new SearchServiceError('invalid_search_request', `Facet field '${explicitField}' is not disclosed in this catalog view.`, 400);
  }
  return explicitField
    ? [explicitField]
    : [...new Set((meta?.filterFields ?? [])
        .filter((entry) =>
          (!entry.requiresPrefix || (typeof request.prefix === 'string' && request.prefix.trim().length >= 2)) &&
          facetAllowed(entry.name))
        .map((entry) => entry.name))].slice(0, MAX_FACET_FIELDS);
}

export function resolveRecordScope(recordId: string, snapshot: CatalogSnapshot | undefined, audience: CatalogAudience) {
  const colon = recordId.indexOf(':');
  if (colon <= 0 || !SOURCE_ID_RE.test(recordId.slice(0, colon))) {
    throw new SearchServiceError('invalid_record_id', 'SereneDB record ID must have shape source_id:member_key.', 400);
  }
  const sid = recordId.slice(0, colon);
  if (snapshot?.capabilities?.search === false) {
    throw new SearchServiceError(
      'search_not_indexed',
      `Catalog '${snapshot.id}' does not have an active SereneDB search index.`,
      400,
    );
  }
  const maps = buildCatalogMaps(snapshot, audience);
  const alias = maps.sourceToAlias.get(sid);
  if (snapshot && !alias) {
    throw new SearchServiceError('unknown_dataset', 'Record belongs to an undisclosed dataset.', 404);
  }
  const allowed = alias ? getAllowed(maps, alias) : null;
  const allowedPaths = alias && maps.allowedPathsByAlias.has(alias)
    ? maps.allowedPathsByAlias.get(alias)!
    : snapshot ? [] : null;
  return { allowed, allowedPaths, alias, maps, sid, snapshot, target: maps.sourceTargets.get(sid) };
}

export function recordKeyDisclosure(scope: ReturnType<typeof resolveRecordScope>, meta: SereneDbCatalogMeta | undefined) {
  const { alias, maps, target, allowed } = scope;
  return resolveKeyDisclosure(alias ? maps.keyEvidence.get(alias) : undefined, target, allowed, meta?.preparedFields.key);
}

export function projectSearchRecord(
  rawData: Record<string, any>, scope: ReturnType<typeof resolveRecordScope>,
  key: ReturnType<typeof recordKeyDisclosure>, meta: SereneDbCatalogMeta | undefined,
) {
  const { allowed, allowedPaths, alias, maps, sid, snapshot, target } = scope;
  const { pkDisclosed, keyFields, withheldKeyFields } = key;
  const mk = returnedRecordKey(rawData, sid);
  const locator = snapshot && alias
    ? searchLocator(snapshot, maps, alias, pkDisclosed ? decodeSereneDbMemberKey(mk, keyFields, target?.keyEncoding) : undefined)
    : undefined;
  const withheld = alias ? maps.keyEvidence.get(alias)?.withheld : undefined;
  return sanitizeSearchRecord(rawData, sid, mk, allowed, allowedPaths, target, pkDisclosed, withheldKeyFields, locator, meta, withheld);
}

const RAW_BOOLEAN_SYNTAX_RE = /\b(?:AND|OR|NOT)\b/;

function stripQuotedPhrases(query: string): string | null {
  let out = '';
  let inStraight = false;
  let curlyDepth = 0;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]!;
    if (ch === '"' && curlyDepth === 0) {
      inStraight = !inStraight;
      out += ' ';
      continue;
    }
    if (ch === '“' && !inStraight) {
      curlyDepth += 1;
      out += ' ';
      continue;
    }
    if (ch === '”' && !inStraight) {
      if (curlyDepth === 0) return null;
      curlyDepth -= 1;
      out += ' ';
      continue;
    }
    if (!inStraight && curlyDepth === 0) out += ch;
  }
  if (inStraight || curlyDepth !== 0) return null;
  return out;
}

export function shouldAttemptInterpretedSearch(
  input: SereneDbSearchRequestInput,
  metas: SereneDbCatalogMeta | readonly (SereneDbCatalogMeta | undefined)[] | undefined,
): boolean {
  if (input.searchMode === 'literal' || input.searchMode === 'identifier') return false;
  const metaList = Array.isArray(metas) ? metas : metas ? [metas] : [];
  if (metaList.length === 0) return false;
  if (!metaList.every((m) => typeof m?.queryPlanner === 'string' && m.queryPlanner.trim().length > 0)) {
    return false;
  }
  if (typeof input.identifier === 'string' && input.identifier.trim().length > 0) return false;
  const q = typeof input.query === 'string' ? input.query.trim() : '';
  if (!q) return false;
  const outsideQuotes = stripQuotedPhrases(q);
  if (outsideQuotes === null) return false;
  if (RAW_BOOLEAN_SYNTAX_RE.test(outsideQuotes)) return false;
  return true;
}

export function buildInterpretedWirePayload(
  baseWire: Record<string, unknown>,
  input: SereneDbSearchRequestInput,
): Record<string, unknown> {
  const wire: Record<string, unknown> = { ...baseWire };
  // Omit default 'all' matching when caller did not explicitly specify matching,
  // so spicyengine does not clobber the planner's natural-language matching ('any').
  if (input.matching === undefined || input.matching === null || String(input.matching).trim() === '') {
    delete wire.matching;
  }
  return wire;
}

export function isSearchResponseDisclosed(
  executedRequest: unknown,
  allowed: Set<string> | null,
  target: SearchSourceMapTarget | undefined,
  meta: SereneDbCatalogMeta | undefined,
  expectedSearchFields: SearchFieldScope | undefined,
  expectedSourceId?: string,
  pkDisclosed = true,
): boolean {
  if (allowed === null) return true;
  if (!isObject(executedRequest) || Array.isArray(executedRequest)) return false;
  if (expectedSearchFields && !searchFieldScopesMatch(expectedSearchFields, executedRequest.search_fields)) {
    return false;
  }
  if (expectedSourceId && executedRequest.source_id !== expectedSourceId) {
    return false;
  }
  if (!pkDisclosed && typeof executedRequest.member_key === 'string' && executedRequest.member_key.length > 0) {
    return false;
  }
  const hasCitedPredicate =
    (isObject(executedRequest.filters) && Object.hasOwn(executedRequest.filters, 'cited_reference')) ||
    (isObject(executedRequest.filters_all) && Object.hasOwn(executedRequest.filters_all, 'cited_reference'));
  if (hasCitedPredicate && expectedSearchFields && !expectedSearchFields.include_cited_reference) {
    return false;
  }
  try {
    const reqInput: SereneDbSearchRequestInput = {
      ...(executedRequest as SereneDbSearchRequestInput),
      sort: normalizeSearchSort(executedRequest.sort),
    };
    validatePredicatesAgainstAllowed(reqInput, allowed, meta, target);
    return true;
  } catch {
    return false;
  }
}

export function isFederatedSearchResponseDisclosed(
  executedRequest: unknown,
  collectionsOrder: readonly string[],
  collectionScopes: Readonly<Record<string, FederatedCollectionScope>>,
  ownersByCollection: ReadonlyMap<string, FederatedSourceOwner[]>,
  serverSkippedCols: ReadonlySet<string>,
): boolean {
  const activeCols = collectionsOrder.filter((col) => !serverSkippedCols.has(col));
  const hasAnyRestricted = activeCols.some((col) =>
    (ownersByCollection.get(col) ?? []).some((owner) => owner.allowed !== null),
  );
  if (!hasAnyRestricted) return true;
  if (!isObject(executedRequest) || Array.isArray(executedRequest)) return false;
  const observedScopes = isObject(executedRequest.collection_scopes)
    ? (executedRequest.collection_scopes as Record<string, unknown>)
    : undefined;
  if (observedScopes && Object.keys(observedScopes).some(col => !Object.hasOwn(collectionScopes, col))) {
    return false;
  }
  let normalizedSort: 'relevance' | 'recency';
  try {
    normalizedSort = normalizeSearchSort(executedRequest.sort);
  } catch {
    return false;
  }
  const globalMemberKey = typeof executedRequest.member_key === 'string' && executedRequest.member_key.length > 0;
  for (const col of activeCols) {
    const restrictedOwners = (ownersByCollection.get(col) ?? []).filter((owner) => owner.allowed !== null);
    if (restrictedOwners.length === 0) continue;
    const expectedScope = collectionScopes[col];
    const observedScope = observedScopes && isObject(observedScopes[col])
      ? (observedScopes[col] as Record<string, unknown>)
      : undefined;
    if (expectedScope?.search_fields && !searchFieldScopesMatch(expectedScope.search_fields, observedScope?.search_fields)) {
      return false;
    }
    if (expectedScope?.source_id && observedScope?.source_id !== expectedScope.source_id) {
      return false;
    }
    const mergedFilters: Record<string, string[]> = {
      ...(isObject(executedRequest.filters) ? (executedRequest.filters as Record<string, string[]>) : {}),
      ...(isObject(observedScope?.filters) ? (observedScope!.filters as Record<string, string[]>) : {}),
    };
    const mergedFiltersAll: Record<string, string[]> = {
      ...(isObject(executedRequest.filters_all) ? (executedRequest.filters_all as Record<string, string[]>) : {}),
      ...(isObject(observedScope?.filters_all) ? (observedScope!.filters_all as Record<string, string[]>) : {}),
    };
    const colHasCitedPredicate =
      Object.hasOwn(mergedFilters, 'cited_reference') || Object.hasOwn(mergedFiltersAll, 'cited_reference');
    const colMemberKey = globalMemberKey || (typeof observedScope?.member_key === 'string' && observedScope.member_key.length > 0);
    const reqInput: SereneDbSearchRequestInput = {
      ...(executedRequest as SereneDbSearchRequestInput),
      sort: normalizedSort,
      filters: mergedFilters,
      ...(Object.keys(mergedFiltersAll).length > 0 ? { filters_all: mergedFiltersAll } : {}),
      ...(typeof observedScope?.date_field === 'string' ? { date_field: observedScope.date_field } : {}),
    };
    for (const owner of restrictedOwners) {
      if (colMemberKey) {
        const { pkDisclosed } = resolveKeyDisclosure(
          owner.maps.keyEvidence.get(owner.alias),
          owner.target,
          owner.allowed,
          owner.meta.preparedFields.key,
        );
        if (!pkDisclosed) return false;
      }
      if (colHasCitedPredicate && expectedScope?.search_fields) {
        const ownerSf = expectedScope.search_fields.by_source?.[owner.sourceId] ?? expectedScope.search_fields;
        if (!ownerSf.include_cited_reference) return false;
      }
      try {
        validatePredicatesAgainstAllowed(reqInput, owner.allowed, owner.meta, owner.target);
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function buildBySourceSearchFieldScope(
  branches: ReadonlyArray<Pick<SourceFanoutBranch, 'sourceId' | 'scope' | 'owner'>>,
  meta: SereneDbCatalogMeta,
): SearchFieldScope {
  const pf = meta.preparedFields;
  const hasCitedFilter = meta.filterFields.some((f) => f.name === 'cited_reference');
  const sorted = [...branches].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  const bySource: Record<string, SearchFieldScopeFlat> = {};
  for (const b of sorted) {
    if (b.scope.search_fields) {
      const sf = b.scope.search_fields;
      bySource[b.sourceId] = {
        text: [...sf.text],
        include_title: sf.include_title,
        include_identifiers: sf.include_identifiers,
        ...(sf.include_cited_reference ? { include_cited_reference: true } : {}),
      };
    } else {
      bySource[b.sourceId] = {
        text: [...pf.text],
        include_title: Boolean(pf.title),
        include_identifiers: Boolean(pf.identifiers),
        ...(hasCitedFilter ? { include_cited_reference: true } : {}),
      };
    }
  }
  const entries = Object.values(bySource);
  const unionText = pf.text.filter((col) => entries.some((e) => e.text.includes(col)));
  const unionTitle = entries.some((e) => e.include_title);
  const unionIdentifiers = entries.some((e) => e.include_identifiers);
  const allCited = hasCitedFilter && entries.length > 0 && entries.every((e) => e.include_cited_reference === true);
  return {
    text: unionText,
    include_title: unionTitle,
    include_identifiers: unionIdentifiers,
    ...(allCited ? { include_cited_reference: true } : {}),
    by_source: bySource,
  };
}

export type SourceFanoutBranch = {
  sourceId: string;
  collection: string;
  scope: FederatedCollectionScope;
  owner: FederatedSourceOwner;
};

export function evaluateCollectionSourcesForFanout(
  snapshot: CatalogSnapshot,
  audience: CatalogAudience,
  input: SereneDbSearchRequestInput,
  meta: SereneDbCatalogMeta,
  collection: string,
  sourceIds?: readonly string[],
  precomputedMaps?: SearchCatalogMaps,
):
  | {
      mode: 'homogeneous';
      scope: FederatedCollectionScope;
      owners: FederatedSourceOwner[];
      skippedSources: Array<{ sourceId: string; reason: string; message: string }>;
    }
  | {
      mode: 'by_source';
      scope: FederatedCollectionScope;
      owners: FederatedSourceOwner[];
      branches: SourceFanoutBranch[];
      skippedSources: Array<{ sourceId: string; reason: string; message: string }>;
    }
  | {
      mode: 'per_source';
      branches: SourceFanoutBranch[];
      skippedSources: Array<{ sourceId: string; reason: string; message: string }>;
    }
  | { mode: 'ineligible'; reason: string; message: string } {
  const maps = precomputedMaps ?? buildCatalogMaps(snapshot, audience);
  const mappedSources = sourceIds
    ? [...new Set(sourceIds)].filter((sid) => maps.mappedSourceIds.has(sid))
    : [...maps.mappedSourceIds];
  if (mappedSources.length <= 1) {
    const single = evaluateCatalogForFederation(snapshot, audience, input, meta, collection, mappedSources, maps);
    return single.eligible
      ? { mode: 'homogeneous', scope: single.scope, owners: single.owners, skippedSources: [] }
      : { mode: 'ineligible', reason: single.reason, message: single.message };
  }

  const branches: SourceFanoutBranch[] = [];
  const skippedSources: Array<{ sourceId: string; reason: string; message: string }> = [];
  for (const sid of mappedSources) {
    const evalOne = evaluateCatalogForFederation(snapshot, audience, input, meta, collection, [sid], maps);
    if (evalOne.eligible && evalOne.owners[0]) {
      branches.push({
        sourceId: sid,
        collection,
        scope: evalOne.scope,
        owner: evalOne.owners[0]!,
      });
    } else if (!evalOne.eligible) {
      skippedSources.push({ sourceId: sid, reason: evalOne.reason, message: evalOne.message });
    }
  }

  if (branches.length === 0) {
    const first = skippedSources[0] ?? {
      reason: 'search_not_indexed',
      message: `Catalog '${snapshot.id}' has no eligible sources in collection '${collection}'.`,
    };
    return { mode: 'ineligible', reason: first.reason, message: first.message };
  }

  // Single surviving source -> exact source_id scope, 0 extra requests.
  if (branches.length === 1) {
    const only = branches[0]!;
    return {
      mode: 'homogeneous',
      scope: only.scope,
      owners: [only.owner],
      skippedSources,
    };
  }

  // Fast path: every source is eligible AND all have identical search_fields (or all unrestricted).
  if (skippedSources.length === 0) {
    const firstSf = branches[0]!.scope.search_fields;
    const allUnrestricted = branches.every((b) => b.owner.allowed === null);
    const allSameSf =
      allUnrestricted ||
      branches.every((b) =>
        firstSf === undefined
          ? b.scope.search_fields === undefined
          : searchFieldScopesMatch(firstSf, b.scope.search_fields),
      );
    if (allSameSf) {
      const owners = branches.map((b) => ({ ...b.owner, collectionSearchFields: firstSf }));
      return {
        mode: 'homogeneous',
        scope: { ...(firstSf ? { search_fields: firstSf } : {}) },
        owners,
        skippedSources: [],
      };
    }
  }

  // Heterogeneous or partially-skipped collection: collapse into ONE request via search_fields.by_source
  // (up to MAX_SEARCH_FIELD_SOURCES=128) to avoid Cloudflare Workers subrequest storms!
  if (branches.length <= MAX_SEARCH_FIELD_SOURCES) {
    const bySourceScope = buildBySourceSearchFieldScope(branches, meta);
    const owners = branches.map((b) => ({ ...b.owner, collectionSearchFields: bySourceScope }));
    return {
      mode: 'by_source',
      scope: { search_fields: bySourceScope },
      owners,
      branches,
      skippedSources,
    };
  }

  return { mode: 'per_source', branches, skippedSources };
}

export function fuseBranchSearchResults(
  branches: ReadonlyArray<{ hits: Record<string, unknown>[]; weight: number }>,
  options: { limit: number; page: number; sort: 'relevance' | 'recency'; dateField?: string; rrfK?: number },
): { results: Record<string, unknown>[]; hasMore: boolean } {
  const k = options.rrfK ?? 60;
  const byDocKey = new Map<
    string,
    {
      hit: Record<string, unknown>;
      rrf: number;
      bestBranchRank: number;
      hasTitle: number;
      bestScoreDom: number;
      bestScore: number;
      dateKey: string;
    }
  >();

  for (const branch of branches) {
    const weight = Number.isFinite(branch.weight) && branch.weight > 0 ? branch.weight : 1;
    const numericScores = branch.hits.map((raw) =>
      typeof raw.score === 'number' && Number.isFinite(raw.score)
        ? raw.score
        : typeof raw.score === 'string' && raw.score.trim() && Number.isFinite(Number(raw.score))
          ? Number(raw.score)
          : NaN,
    );
    const validScores = numericScores.filter((s) => Number.isFinite(s) && s >= 0);
    const avgScore = validScores.length > 0 ? validScores.reduce((a, b) => a + b, 0) / validScores.length : 0;

    for (let idx = 0; idx < branch.hits.length; idx++) {
      const raw = branch.hits[idx]!;
      const col = typeof raw.collection === 'string' ? raw.collection : '';
      const sid = typeof raw.source_id === 'string' ? raw.source_id : '';
      const mk = typeof raw.member_key === 'string' ? raw.member_key : String(raw.id ?? idx);
      const docKey = `${col}\0${sid}\0${mk}`;
      const existingRank =
        typeof raw.branch_rank === 'number' && Number.isInteger(raw.branch_rank) && raw.branch_rank >= 1
          ? raw.branch_rank
          : idx + 1;
      const precomputedRrf =
        typeof raw.rrf_score === 'number' && Number.isFinite(raw.rrf_score)
          ? raw.rrf_score
          : typeof raw.rrf_score === 'string' && raw.rrf_score.trim() && Number.isFinite(Number(raw.rrf_score))
            ? Number(raw.rrf_score)
            : undefined;
      const contrib = precomputedRrf !== undefined ? precomputedRrf : weight / (k + existingRank);
      const numScore = Number.isFinite(numericScores[idx]!) ? numericScores[idx]! : -Infinity;
      const scoreDom = avgScore > 0 && numScore >= 0 ? numScore / avgScore : 0;
      const hasTitle = typeof raw.title === 'string' && raw.title.trim().length > 0 ? 1 : 0;
      const datesObj = isObject(raw.dates) ? (raw.dates as Record<string, unknown>) : undefined;
      const rawDate =
        (options.dateField && typeof datesObj?.[options.dateField] === 'string'
          ? String(datesObj[options.dateField])
          : undefined) ??
        (typeof raw.publication_date === 'string' ? raw.publication_date : undefined) ??
        (datesObj
          ? (Object.values(datesObj).find((v) => typeof v === 'string') as string | undefined)
          : undefined) ??
        '';
      const scoreWasVerified = raw.score !== undefined || raw.rrf_score !== undefined;
      const enriched: Record<string, unknown> = {
        ...raw,
        ...(scoreWasVerified && raw.branch_rank === undefined ? { branch_rank: existingRank } : {}),
      };
      const prev = byDocKey.get(docKey);
      if (prev) {
        prev.rrf += contrib;
        if (existingRank < prev.bestBranchRank) prev.bestBranchRank = existingRank;
        if (hasTitle > prev.hasTitle) prev.hasTitle = hasTitle;
        if (scoreDom > prev.bestScoreDom) prev.bestScoreDom = scoreDom;
        if (numScore > prev.bestScore) prev.bestScore = numScore;
        if (rawDate > prev.dateKey) prev.dateKey = rawDate;
      } else {
        byDocKey.set(docKey, {
          hit: enriched,
          rrf: contrib,
          bestBranchRank: existingRank,
          hasTitle,
          bestScoreDom: scoreDom,
          bestScore: numScore,
          dateKey: rawDate,
        });
      }
    }
  }

  const sorted = [...byDocKey.values()].sort((a, b) => {
    if (options.sort === 'recency' && a.dateKey !== b.dateKey) {
      if (!a.dateKey) return 1;
      if (!b.dateKey) return -1;
      return b.dateKey.localeCompare(a.dateKey);
    }
    if (b.rrf !== a.rrf) return b.rrf - a.rrf;
    if (a.bestBranchRank !== b.bestBranchRank) return a.bestBranchRank - b.bestBranchRank;
    if (b.hasTitle !== a.hasTitle) return b.hasTitle - a.hasTitle;
    if (b.bestScoreDom !== a.bestScoreDom) return b.bestScoreDom - a.bestScoreDom;
    if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
    const aKey = `${String(a.hit.collection ?? '')}\0${String(a.hit.source_id ?? '')}\0${String(a.hit.member_key ?? '')}`;
    const bKey = `${String(b.hit.collection ?? '')}\0${String(b.hit.source_id ?? '')}\0${String(b.hit.member_key ?? '')}`;
    return aKey.localeCompare(bKey);
  });

  const start = (options.page - 1) * options.limit;
  const pageItems = sorted.slice(start, start + options.limit).map((entry) => {
    const out = { ...entry.hit };
    if ((out.score !== undefined || out.rrf_score !== undefined) && out.rrf_score === undefined) {
      out.rrf_score = entry.rrf.toFixed(6);
    }
    return out;
  });
  return {
    results: pageItems,
    hasMore: sorted.length > start + pageItems.length,
  };
}
