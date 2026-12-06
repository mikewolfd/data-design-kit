import type { CatalogSnapshot } from '../domain/types';
import { extractReadPresets } from '../domain/read-presets';
import { activeCatalogReleaseId, findDatasetByAliasOrId } from './read-binding';
import { isHttpErrorLike, ViewerError } from './shared';

export { activeCatalogReleaseId };

export function catalogRouteMetadata(snapshot: CatalogSnapshot) {
  const activeReleaseId = activeCatalogReleaseId(snapshot);
  const { capabilities } = snapshot;
  return {
    catalogVersion: snapshot.catalog.version,
    projectVersion: snapshot.catalog.project?.version,
    ...(activeReleaseId ? { activeReleaseId } : {}),
    capabilities: {
      ...capabilities,
      read: capabilities?.read === true,
      structuredRead: capabilities?.structuredRead === true,
      query: capabilities?.query === true,
      search: capabilities?.search === true,
      rowAction: capabilities?.rowAction === true,
    },
  };
}

export async function withSearchReadFallback<T>(
  snapshot: CatalogSnapshot, datasetRef: unknown, search: () => Promise<T>,
): Promise<T> {
  try {
    return await search();
  } catch (error) {
    if (!isHttpErrorLike(error) || error.code !== 'search_not_indexed' || !snapshot.capabilities?.read) throw error;
    const dataset = typeof datasetRef === 'string' ? findDatasetByAliasOrId(snapshot, datasetRef) : undefined;
    const supported = snapshot.capabilities.readDatasetIds;
    if (dataset && supported && !supported.includes(dataset.id)) throw error;
    const { activeReleaseId, catalogVersion, projectVersion, capabilities } = catalogRouteMetadata(snapshot);
    const readPresets = capabilities.structuredRead ? extractReadPresets(snapshot, dataset)
      .filter((preset) => !supported || supported.includes(findDatasetByAliasOrId(snapshot, preset.dataset)?.id ?? '')) : [];
    const fallback = {
      tool: 'catalog_read',
      endpoint: '/api/read',
      catalogId: snapshot.id,
      catalogSha256: snapshot.identity.catalogSha256,
      ...(dataset ? { dataset: dataset.alias, datasetId: dataset.id } : {}),
      ...(activeReleaseId ? { activeReleaseId } : {}),
      catalogVersion,
      projectVersion,
      structuredRead: capabilities.structuredRead,
      readPresets,
    };
    const message = capabilities.structuredRead
      ? 'Use catalog_read with a dataset and structured filters. Use catalog_browse to find datasets and exact version bindings.'
      : 'Use catalog_read to read records. Use catalog_browse to find datasets and exact version bindings.';
    throw new ViewerError(error.code, `${error.message} ${message}`, error.status, { fallback });
  }
}
