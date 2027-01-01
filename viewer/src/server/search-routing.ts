import { isObject } from '../domain/exact';
import type { CatalogSnapshot } from '../domain/types';
import { isInternalRowSearchUrl, isRowSearchUrl } from '../lib/offers';
import { isNonPublicAudience, searchFieldTextColumns } from '../lib/search-params';
import type { CatalogServicePort, RoutingDataset, RoutingSnapshot, SearchSnapshot } from './ports';
import { findDatasetByAliasOrId } from './read-binding';
import { disclosedDatasetColumns } from './read-disclosure';
import { fail } from './shared';

const fields = new Set([
  'schema_version',
  'audience',
  'catalogSha256',
  'catalogId',
  'title',
  'rowSearchUrl',
  'datasets',
]);
const datasetFields = new Set([
  'id',
  'alias',
  'versionId',
  'keyColumns',
  'binaryKeyColumns',
  'disclosure',
  'disclosedColumns',
  'withheldColumns',
]);
const name = (value: unknown): value is string =>
  typeof value === 'string' && !!value && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
const names = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(name) && new Set(value).size === value.length;

function invalid(): never {
  fail('invalid_manifest', 'Publish a valid ddk-search-routing-v1 search-routing.json.', 409);
}
function refused(): never {
  fail('disclosure_refused', 'The requested search data is withheld from this view.', 403);
}
function mismatch(): never {
  fail(
    'catalog_mismatch',
    'The search routing file and catalog must describe the same release.',
    409,
  );
}

export type ParseSearchRoutingOptions = {
  /** Only for local synthetic cache projections verified against trusted registration config. */
  allowInternalRowSearchUrl?: boolean;
  /** Only for local synthetic cache projections covering catalog schemas with no version in the active release. */
  allowUnversionedDatasets?: boolean;
};

/** Only the pinned release manifest may opt into this public, whole-column search summary. */
export function parseSearchRouting(
  value: unknown,
  registration: {
    id: string;
    catalogId?: string;
    navigationLabel?: string;
    rowSearchUrl?: string;
    graphIndexUrl?: string;
    audience?: string;
  },
  identity: { catalogSha256: string; lockSha256: string },
  load: RoutingSnapshot['fullSnapshot'],
  options?: ParseSearchRoutingOptions,
): RoutingSnapshot {
  if (!isObject(value)) invalid();
  if (
    value.audience !== 'public' ||
    registration.audience === 'local' ||
    isNonPublicAudience(value)
  )
    refused();
  if (value.catalogSha256 !== identity.catalogSha256) mismatch();
  if (
    value.schema_version !== 'ddk-search-routing-v1' ||
    Object.keys(value).some((key) => !fields.has(key)) ||
    !name(value.catalogId) ||
    (value.title !== undefined && !name(value.title)) ||
    !name(value.rowSearchUrl) ||
    !value.rowSearchUrl.startsWith('https://') ||
    !isRowSearchUrl(value.rowSearchUrl) ||
    (isInternalRowSearchUrl(value.rowSearchUrl) &&
      (!options?.allowInternalRowSearchUrl || registration.rowSearchUrl !== value.rowSearchUrl)) ||
    !Array.isArray(value.datasets) ||
    !value.datasets.length
  )
    invalid();
  const { catalogId, rowSearchUrl } = value;
  const regIsInternal = Boolean(
    registration.rowSearchUrl && isInternalRowSearchUrl(registration.rowSearchUrl),
  );
  if (
    (registration.catalogId && registration.catalogId !== catalogId) ||
    (registration.rowSearchUrl && !regIsInternal && registration.rowSearchUrl !== rowSearchUrl)
  )
    mismatch();
  const effectiveRowSearchUrl = regIsInternal ? registration.rowSearchUrl! : rowSearchUrl;

  const seen = new Set<string>();
  const datasets: RoutingDataset[] = [];
  for (const row of value.datasets) {
    if (!isObject(row)) invalid();
    if (row.audience !== undefined && row.audience !== 'public') refused();
    const {
      id,
      alias,
      versionId,
      keyColumns,
      binaryKeyColumns,
      disclosure,
      disclosedColumns,
      withheldColumns,
    } = row;
    if (
      Object.keys(row).some((key) => !datasetFields.has(key)) ||
      !name(id) ||
      !name(alias) ||
      !(name(versionId) || (options?.allowUnversionedDatasets === true && versionId === null)) ||
      seen.has(id) ||
      seen.has(alias) ||
      !names(keyColumns) ||
      !names(disclosedColumns) ||
      !names(withheldColumns) ||
      (binaryKeyColumns !== undefined &&
        (!names(binaryKeyColumns) || binaryKeyColumns.some((key) => !keyColumns.includes(key)))) ||
      !['disclosed', 'withheld', 'partial'].includes(disclosure)
    )
      invalid();
    if (
      disclosedColumns.some((column) => withheldColumns.includes(column)) ||
      (disclosure === 'withheld' && disclosedColumns.length) ||
      (disclosure !== 'withheld' && keyColumns.some((column) => !disclosedColumns.includes(column)))
    )
      refused();
    seen.add(id);
    seen.add(alias);
    datasets.push({
      id,
      alias,
      versionId,
      keyColumns,
      binaryKeyColumns,
      disclosure,
      disclosedColumns,
      withheldColumns,
    });
  }
  const graphIndexUrl =
    typeof registration.graphIndexUrl === 'string' &&
    isRowSearchUrl(registration.graphIndexUrl.trim())
      ? registration.graphIndexUrl.trim()
      : undefined;
  return {
    id: registration.id,
    title: registration.navigationLabel ?? value.title ?? registration.id,
    audience: 'public',
    rowSearchUrl: effectiveRowSearchUrl,
    ...(graphIndexUrl ? { graphIndexUrl } : {}),
    catalog: { id: catalogId, datasets },
    identity,
    async fullSnapshot(signal) {
      const full = await load(signal);
      if (full.audience !== 'public') refused();
      if (
        full.catalog.id !== catalogId ||
        full.identity.catalogSha256 !== identity.catalogSha256 ||
        full.identity.lockSha256 !== identity.lockSha256 ||
        (full.rowSearchUrl && full.rowSearchUrl !== effectiveRowSearchUrl)
      )
        mismatch();
      return full;
    },
  };
}

/** After route syntax checks, refuse withheld targets before the engine checks paging or sends a query. */
export async function prepareSearchSnapshot(
  service: CatalogServicePort,
  id: string,
  signal: AbortSignal | undefined,
  request: Record<string, unknown>,
): Promise<SearchSnapshot> {
  const snapshot = await (service.searchSnapshot?.(id, signal) ?? service.snapshot(id, signal));
  if (!('fullSnapshot' in snapshot)) return snapshot;
  const ref = typeof request.dataset === 'string' ? request.dataset.trim() : '';
  const dataset = ref ? findDatasetByAliasOrId(snapshot, ref) : undefined;
  if (ref && !dataset) return snapshot;
  const columns = [
    ...(isObject(request.filters) ? Object.keys(request.filters) : []),
    ...(isObject(request.search_fields)
      ? searchFieldTextColumns(request.search_fields).filter(name)
      : []),
    ...[request.field, request.date_field]
      .map((field) => (typeof field === 'string' ? field.trim() : ''))
      .filter(name),
  ];
  const targets = dataset ? [dataset] : snapshot.catalog.datasets;
  if (
    !targets.some(({ id }) => {
      const shown = disclosedDatasetColumns(snapshot, id, true);
      return shown?.size && columns.every((col) => shown.has(col));
    })
  )
    refused();
  return snapshot;
}

/** Read recommendations must come from the same catalog the search tried. */
export function readFallbackSource(
  service: CatalogServicePort,
  snapshot: SearchSnapshot,
  signal: AbortSignal,
) {
  return async () => {
    if ('fullSnapshot' in snapshot) return snapshot.fullSnapshot(signal);
    if ('report' in snapshot) return snapshot as CatalogSnapshot;
    const full = await service.snapshot(snapshot.id, signal);
    if (
      snapshot.identity.catalogSha256 !== full.identity.catalogSha256 ||
      snapshot.identity.lockSha256 !== full.identity.lockSha256
    )
      mismatch();
    return full;
  };
}
