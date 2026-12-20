import type {
  Catalog,
  CatalogDataset,
  CatalogDatasetSeriesRef,
  CatalogSnapshot,
  DatasetSeries,
  DatasetSeriesEdition,
} from '../domain/types';
import { normalizeDatasetRef } from './dataset-layer';

export type ResolvedSeriesMember = {
  dataset: CatalogDataset;
  edition: DatasetSeriesEdition;
  isLatest: boolean;
  declaredIndex: number;
};

export type ResolvedDatasetSeries = {
  id: string;
  title?: string;
  /** Disclosed members present in `catalog.datasets`, ordered newest-first. */
  members: ResolvedSeriesMember[];
  /** Normalized reference of the latest declared edition in `catalog.series`, if any. */
  latestDeclaredRef?: string;
};

export type CatalogSeriesIndex = {
  byDatasetId: ReadonlyMap<string, CatalogDatasetSeriesRef>;
  bySeriesId: ReadonlyMap<string, ResolvedDatasetSeries>;
  seriesRefFor(
    dataset: Pick<CatalogDataset, 'id' | 'alias' | 'series'>,
  ): CatalogDatasetSeriesRef | undefined;
  seriesFor(
    dataset: Pick<CatalogDataset, 'id' | 'alias' | 'series'>,
  ): ResolvedDatasetSeries | undefined;
  isLatestEdition(dataset: Pick<CatalogDataset, 'id' | 'alias' | 'series'>): boolean;
  filterDeclaredSeries(allowedDatasets: readonly CatalogDataset[]): DatasetSeries[];
};

export function compareSeriesEditionFallback(
  a: DatasetSeriesEdition,
  b: DatasetSeriesEdition,
): number {
  const numA = typeof a === 'number' ? a : /^\s*-?\d+(?:\.\d+)?\s*$/.test(a) ? Number(a) : NaN;
  const numB = typeof b === 'number' ? b : /^\s*-?\d+(?:\.\d+)?\s*$/.test(b) ? Number(b) : NaN;
  if (Number.isFinite(numA) && Number.isFinite(numB)) return numA - numB;
  return String(a).localeCompare(String(b));
}

function buildDatasetRefLookup(datasets: readonly CatalogDataset[]) {
  const byExact = new Map<string, CatalogDataset>();
  const byNormalized = new Map<string, CatalogDataset>();
  for (const ds of datasets) {
    byExact.set(ds.id, ds);
    byExact.set(ds.alias, ds);
    byNormalized.set(normalizeDatasetRef(ds.id), ds);
    byNormalized.set(normalizeDatasetRef(ds.alias), ds);
  }
  return (rawRef: string): CatalogDataset | undefined =>
    byExact.get(rawRef) ?? byNormalized.get(normalizeDatasetRef(rawRef));
}

/**
 * Single authoritative DatasetSeries index merging `catalog.series` and `dataset.series`
 * while normalizing every `member.dataset` reference via `normalizeDatasetRef()`.
 */
export function buildCatalogSeriesIndex(
  catalog: Pick<Catalog, 'datasets' | 'series'>,
): CatalogSeriesIndex {
  const datasets = catalog.datasets ?? [];
  const declaredSeriesList = catalog.series ?? [];
  const findDataset = buildDatasetRefLookup(datasets);

  const byDatasetId = new Map<string, CatalogDatasetSeriesRef>();
  const declaredBySeriesId = new Map<string, DatasetSeries>();
  const declaredOrderBySeries = new Map<string, Map<string, number>>();
  const latestDeclaredDatasetIdBySeries = new Map<string, string | undefined>();
  const latestDeclaredRefBySeries = new Map<string, string | undefined>();

  // 1. Index catalog-level `catalog.series` declarations (normalized refs, ascending order).
  for (const series of declaredSeriesList) {
    declaredBySeriesId.set(series.id, series);
    const members = series.members ?? [];
    const orderMap = new Map<string, number>();
    for (let i = 0; i < members.length; i += 1) {
      const member = members[i]!;
      const normRef = normalizeDatasetRef(member.dataset);
      const ds = findDataset(member.dataset);
      if (ds) {
        orderMap.set(ds.id, i);
        const mergedTitle = ds.series?.title || series.title;
        byDatasetId.set(ds.id, {
          id: series.id,
          edition: ds.series?.edition ?? member.edition,
          ...(mergedTitle ? { title: mergedTitle } : {}),
        });
      }
      orderMap.set(normRef, i);
    }
    declaredOrderBySeries.set(series.id, orderMap);
    const lastMember = members.length > 0 ? members[members.length - 1] : undefined;
    if (lastMember) {
      const normLast = normalizeDatasetRef(lastMember.dataset);
      latestDeclaredRefBySeries.set(series.id, normLast);
      latestDeclaredDatasetIdBySeries.set(series.id, findDataset(lastMember.dataset)?.id);
    }
  }

  // 2. Merge dataset-level `dataset.series` declarations (filling in any datasets not listed in `catalog.series`).
  for (const ds of datasets) {
    if (!ds.series) continue;
    const declared = declaredBySeriesId.get(ds.series.id);
    const existing = byDatasetId.get(ds.id);
    const title = ds.series.title || existing?.title || declared?.title;
    byDatasetId.set(ds.id, {
      id: ds.series.id,
      edition: ds.series.edition,
      ...(title ? { title } : {}),
    });
  }

  // 3. Collect disclosed datasets per series ID, ordered newest-first.
  const membersBySeriesId = new Map<string, CatalogDataset[]>();
  for (const ds of datasets) {
    const ref = byDatasetId.get(ds.id);
    if (!ref) continue;
    const list = membersBySeriesId.get(ref.id);
    if (list) list.push(ds);
    else membersBySeriesId.set(ref.id, [ds]);
  }

  const bySeriesId = new Map<string, ResolvedDatasetSeries>();
  for (const [seriesId, seriesDatasets] of membersBySeriesId.entries()) {
    const declared = declaredBySeriesId.get(seriesId);
    const orderMap = declaredOrderBySeries.get(seriesId);
    const ascending = [...seriesDatasets].sort((a, b) => {
      const idxA =
        orderMap?.get(a.id) ?? orderMap?.get(normalizeDatasetRef(a.alias));
      const idxB =
        orderMap?.get(b.id) ?? orderMap?.get(normalizeDatasetRef(b.alias));
      if (idxA !== undefined && idxB !== undefined && idxA !== idxB) return idxA - idxB;
      if (idxA !== undefined && idxB === undefined) return -1;
      if (idxA === undefined && idxB !== undefined) return 1;
      const refA = byDatasetId.get(a.id)!;
      const refB = byDatasetId.get(b.id)!;
      return (
        compareSeriesEditionFallback(refA.edition, refB.edition) ||
        a.alias.localeCompare(b.alias) ||
        a.id.localeCompare(b.id)
      );
    });

    const latestDeclaredRef = latestDeclaredRefBySeries.get(seriesId);
    const latestDeclaredId = latestDeclaredDatasetIdBySeries.get(seriesId);
    const fallbackLatestId = ascending[ascending.length - 1]?.id;

    const title =
      declared?.title ||
      ascending.map((ds) => byDatasetId.get(ds.id)?.title).find((t): t is string => Boolean(t));

    const members: ResolvedSeriesMember[] = [...ascending].reverse().map((ds, revIdx) => {
      const ref = byDatasetId.get(ds.id)!;
      const declaredIndex =
        orderMap?.get(ds.id) ??
        orderMap?.get(normalizeDatasetRef(ds.alias)) ??
        ascending.length - 1 - revIdx;
      const isLatest =
        latestDeclaredRef !== undefined
          ? ds.id === latestDeclaredId ||
            normalizeDatasetRef(ds.alias) === latestDeclaredRef ||
            normalizeDatasetRef(ds.id) === latestDeclaredRef
          : ds.id === fallbackLatestId;
      return {
        dataset: ds,
        edition: ref.edition,
        isLatest,
        declaredIndex,
      };
    });

    bySeriesId.set(seriesId, {
      id: seriesId,
      ...(title ? { title } : {}),
      members,
      ...(latestDeclaredRef !== undefined ? { latestDeclaredRef } : {}),
    });
  }

  return {
    byDatasetId,
    bySeriesId,
    seriesRefFor(dataset) {
      const resolved = byDatasetId.get(dataset.id);
      if (resolved) return resolved;
      const byAlias = findDataset(dataset.alias);
      if (byAlias) {
        const fromAlias = byDatasetId.get(byAlias.id);
        if (fromAlias) return fromAlias;
      }
      return dataset.series;
    },
    seriesFor(dataset) {
      const ref = this.seriesRefFor(dataset);
      return ref ? bySeriesId.get(ref.id) : undefined;
    },
    isLatestEdition(dataset) {
      const resolved = this.seriesFor(dataset);
      if (!resolved) return false;
      const member = resolved.members.find((m) => m.dataset.id === dataset.id);
      return Boolean(member?.isLatest);
    },
    filterDeclaredSeries(allowedDatasets) {
      const allowedIds = new Set(allowedDatasets.map((d) => d.id));
      const allowedAliases = new Set(allowedDatasets.map((d) => normalizeDatasetRef(d.alias)));
      const emittedIds = new Set<string>();
      const result: DatasetSeries[] = [];

      for (const series of declaredSeriesList) {
        const members = (series.members ?? []).filter((member) => {
          const matched = findDataset(member.dataset);
          if (matched) return allowedIds.has(matched.id);
          const norm = normalizeDatasetRef(member.dataset);
          return allowedIds.has(member.dataset) || allowedAliases.has(norm);
        });
        if (members.length > 0) {
          emittedIds.add(series.id);
          const resolvedTitle = bySeriesId.get(series.id)?.title ?? series.title;
          result.push({
            id: series.id,
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
            members: members.map((m) => ({ dataset: m.dataset, edition: m.edition })),
          });
        }
      }

      for (const [seriesId, resolved] of bySeriesId.entries()) {
        if (emittedIds.has(seriesId)) continue;
        const members = [...resolved.members]
          .reverse()
          .filter((m) => allowedIds.has(m.dataset.id))
          .map((m) => ({ dataset: m.dataset.alias, edition: m.edition }));
        if (members.length > 0) {
          result.push({
            id: seriesId,
            ...(resolved.title ? { title: resolved.title } : {}),
            members,
          });
        }
      }

      return result;
    },
  };
}

export function resolveCatalogSeries(snapshot: CatalogSnapshot): CatalogSeriesIndex {
  return buildCatalogSeriesIndex(snapshot.catalog);
}
