import type {
  CatalogDataset,
  CatalogDatasetSeriesRef,
  CatalogSnapshot,
  DatasetSeriesEdition,
} from '../domain/types';
import { publisherMetadata } from '../features/publisher-metadata';
import { datasetIntroduction, datasetRecordAccess, formatLabel } from './content';
import { datasetLayer, normalizeDatasetRef, type LayerId } from './dataset-layer';
import { resolveCatalogSeries, type CatalogSeriesIndex } from './dataset-series';
import { titleOf, versionsOf } from './display';
import { LAYER_META } from './layers';
import { getSnapshotIndex } from './snapshot-index';

export const facetLabels = {
  topic: 'Topic',
  publisher: 'Declared source publisher',
  place: 'Geographic coverage',
  period: 'Data period',
  format: 'Format of listed resources',
  update: 'Declared update frequency',
} as const;
export type Facet = keyof typeof facetLabels;
export type FacetSelection = Partial<Record<Facet, string>>;
export const missingFacet = '__unknown__';

export const MACHINE_TAG_PREFIXES = [
  'layer:',
  'grain:',
  'origin:',
  'role:',
  'tier:',
  'visibility:',
] as const;

/** Return true for internal/machine namespace tags that must never pollute user-facing facets or tags. */
export function isMachineTag(tag: string): boolean {
  const normalized = tag.trim().toLocaleLowerCase();
  return MACHINE_TAG_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** Stage-1 static authority prior ordering across architectural layers (`answers > linked > extracted > source > original`). */
export const LAYER_AUTHORITY_RANK: Record<LayerId, number> = {
  answers: 0,
  linked: 1,
  extracted: 2,
  source: 3,
  original: 4,
};

const NON_FLAGSHIP_LAYER_ORDER: readonly LayerId[] = ['linked', 'extracted', 'source', 'original'];

const distinct = (values: (string | undefined)[]) => [
  ...new Set(values.filter((value): value is string => Boolean(value))),
];
const facetValue = (value: string) => `value:${value}`;

function humanizeProductSlug(slug: string): string {
  const cleaned = slug
    .replace(/-product$/i, '')
    .replace(/^(original|source|extracted|linked|answers)[-/]/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!cleaned) return 'General';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export type DatasetProductRef = {
  id: string;
  alias: string;
  label: string;
};

/** Resolve all declared ODPS products that expose the given dataset on a port. */
export function datasetProducts(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
): DatasetProductRef[] {
  const matched: DatasetProductRef[] = [];
  for (const product of snapshot.catalog.products ?? []) {
    const hasPort = (product.ports ?? []).some((port) => {
      const target = normalizeDatasetRef(port.dataset);
      return (
        target === dataset.alias ||
        target === dataset.id ||
        (dataset.alias.includes('/') && dataset.alias.endsWith(`/${target}`))
      );
    });
    if (hasPort) {
      const rawAlias = product.alias || product.id.split(':').pop() || 'Product';
      const cleanedAlias = rawAlias.replace(/-[0-9a-f]{16,}$/i, '') || rawAlias;
      matched.push({
        id: product.id || product.alias,
        alias: product.alias || product.id,
        label: product.name?.trim() || humanizeProductSlug(cleanedAlias),
      });
    }
  }
  return matched;
}

export type DiscoveryItem = ReturnType<typeof discoveryItems>[number];

/** Index only disclosed dataset names and scoped facts; never field descriptions or other catalogs. */
export function discoveryItems(snapshot: CatalogSnapshot) {
  const metadata = publisherMetadata(snapshot);
  const seriesIndex = resolveCatalogSeries(snapshot);
  return snapshot.catalog.datasets.map((dataset) => {
    const supplied = metadata.datasets.get(dataset.id);
    const versions = versionsOf(snapshot, dataset);
    const scoped = [supplied, ...versions.map((version) => metadata.versions.get(version.id))];
    const period = scoped.flatMap((row) => {
      const range = row?.coverage?.period;
      return range
        ? [`${range.start ?? 'Start not supplied'} to ${range.end ?? 'End not supplied'}`]
        : [];
    });
    const rawTags = [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])];
    const facets: Record<Facet, string[]> = {
      topic: distinct([
        supplied?.subject,
        ...(supplied?.topics?.map((topic) => topic.label) ?? []),
        ...rawTags.filter((tag) => typeof tag === 'string' && !isMachineTag(tag)),
      ]),
      publisher: distinct([
        ...(supplied?.publishers?.map((publisher) => publisher.name) ?? []),
        ...(supplied?.declaredPublishers?.map((publisher) => publisher.name) ?? []),
      ]),
      place: distinct(scoped.map((row) => row?.coverage?.geography)),
      period: distinct(period),
      format: distinct(
        versions
          .flatMap((v) => getSnapshotIndex(snapshot).repsByVersion.get(v.id) ?? [])
          .map((row) => (row.mediaType ? formatLabel(row.mediaType, row.kind) : undefined)),
      ),
      update: distinct(scoped.map((row) => row?.updateFrequency)),
    };
    const introduction = datasetIntroduction(snapshot, dataset);
    const layer = datasetLayer(snapshot, dataset);
    const products = datasetProducts(snapshot, dataset);
    const series: CatalogDatasetSeriesRef | undefined = seriesIndex.seriesRefFor(dataset);
    const alternateNames = supplied?.alternateNames ?? [];
    const indexedNames = [
      dataset.id,
      dataset.alias,
      titleOf(dataset),
      ...alternateNames.map((name) => name.name),
    ];
    const searchable = [
      ...indexedNames,
      series?.title,
      series ? String(series.edition) : undefined,
      introduction.purpose,
      introduction.rowMeaning,
      supplied?.variantDescription,
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase();
    return {
      dataset,
      introduction,
      facets,
      alternateNames,
      access: datasetRecordAccess(snapshot, dataset),
      sourceIds: distinct(versions.flatMap((version) => version.sources)),
      variant: supplied?.variantDescription,
      coverage: supplied?.coverageStatement,
      layer,
      products,
      series,
      /**
       * Exact-Pinned Stage-1 Authority Priors:
       * - Rank 0: exact ID or alias match
       * - Rank 1: exact title or supplied alternate name match
       * - Rank 2..6: substring match ordered by layer authority (answers > linked > extracted > source > original)
       * - Rank 10..14: empty query ordered by layer authority
       * - Rank -1: no match
       */
      searchRank(query: string) {
        const normalized = query.trim().toLocaleLowerCase();
        if (!normalized) return 10 + LAYER_AUTHORITY_RANK[layer];
        if ([dataset.id, dataset.alias].some((value) => value.toLocaleLowerCase() === normalized))
          return 0;
        if (indexedNames.some((value) => value.toLocaleLowerCase() === normalized)) return 1;
        return searchable.includes(normalized) ? 2 + LAYER_AUTHORITY_RANK[layer] : -1;
      },
    };
  });
}

/** Deterministic comparator enforcing exact-pinned search rank, layer authority priors, and title tie-break. */
export function compareDiscoveryItems(
  a: DiscoveryItem,
  b: DiscoveryItem,
  query = '',
): number {
  const rankDiff = a.searchRank(query) - b.searchRank(query);
  if (rankDiff !== 0) return rankDiff;
  const layerDiff = LAYER_AUTHORITY_RANK[a.layer] - LAYER_AUTHORITY_RANK[b.layer];
  if (layerDiff !== 0) return layerDiff;
  return (
    titleOf(a.dataset).localeCompare(titleOf(b.dataset)) ||
    a.dataset.alias.localeCompare(b.dataset.alias) ||
    a.dataset.id.localeCompare(b.dataset.id)
  );
}

export type BrowseSeriesEdition = {
  item: DiscoveryItem;
  edition: DatasetSeriesEdition;
  isLatest: boolean;
};

export type BrowseEntry = {
  key: string;
  head: DiscoveryItem;
  layer: LayerId;
  series?: {
    id: string;
    title?: string;
    edition: DatasetSeriesEdition;
    editions: BrowseSeriesEdition[];
  };
};

export type BrowseGroup = {
  id: string;
  kind: 'search' | 'flagship' | 'product' | 'layer';
  label: string;
  description?: string;
  layer?: LayerId;
  entries: BrowseEntry[];
  datasetCount: number;
};

/**
 * Fold DatasetSeries members strictly within a single browse group `(seriesId, groupId)`.
 * Keeps cross-group editions anchored in their own group so selecting an edition never
 * teleports cards across groups or alters group counts/product grouping.
 */
function foldSeriesEntriesInGroup(
  seriesIndex: CatalogSeriesIndex,
  groupId: string,
  groupItems: DiscoveryItem[],
  catalogOrder: ReadonlyMap<string, number>,
  activeDatasetId?: string,
): BrowseEntry[] {
  const groupedBySeries = new Map<string, DiscoveryItem[]>();
  const standalone: BrowseEntry[] = [];

  for (const item of groupItems) {
    const seriesId = item.series?.id;
    if (!seriesId) {
      standalone.push({
        key: item.dataset.id,
        head: item,
        layer: item.layer,
      });
      continue;
    }
    const bucket = groupedBySeries.get(seriesId);
    if (bucket) bucket.push(item);
    else groupedBySeries.set(seriesId, [item]);
  }

  const seriesEntries: BrowseEntry[] = [];
  for (const [seriesId, members] of groupedBySeries.entries()) {
    const resolvedSeries = seriesIndex.bySeriesId.get(seriesId);
    const memberByDatasetId = new Map(members.map((m) => [m.dataset.id, m]));
    const editions: BrowseSeriesEdition[] = [];

    if (resolvedSeries) {
      for (const resolvedMember of resolvedSeries.members) {
        const item = memberByDatasetId.get(resolvedMember.dataset.id);
        if (item) {
          editions.push({
            item,
            edition: resolvedMember.edition,
            isLatest: resolvedMember.isLatest,
          });
        }
      }
    }
    for (const item of members) {
      if (!editions.some((ed) => ed.item.dataset.id === item.dataset.id)) {
        editions.push({
          item,
          edition: item.series!.edition,
          isLatest: seriesIndex.isLatestEdition(item.dataset),
        });
      }
    }

    let head = editions[0]!.item;
    if (activeDatasetId) {
      const activeMember = editions.find((ed) => ed.item.dataset.id === activeDatasetId);
      if (activeMember) head = activeMember.item;
    }

    const headEdition = editions.find((ed) => ed.item.dataset.id === head.dataset.id)!;
    const title = resolvedSeries?.title || head.series?.title;

    seriesEntries.push({
      key: `series:${groupId}:${seriesId}`,
      head,
      layer: head.layer,
      series: {
        id: seriesId,
        ...(title ? { title } : {}),
        edition: headEdition.edition,
        editions,
      },
    });
  }

  // Within a browse group, preserve layer authority (`answers > linked > extracted > source > original`)
  // and keep declared catalog order on same-layer ties so fixture/catalog defaults stay stable.
  const entryPosition = (entry: BrowseEntry): number => {
    if (!entry.series) return catalogOrder.get(entry.head.dataset.id) ?? Number.MAX_SAFE_INTEGER;
    return entry.series.editions.reduce(
      (min, ed) => Math.min(min, catalogOrder.get(ed.item.dataset.id) ?? Number.MAX_SAFE_INTEGER),
      Number.MAX_SAFE_INTEGER,
    );
  };

  return [...standalone, ...seriesEntries].sort(
    (a, b) =>
      LAYER_AUTHORITY_RANK[a.layer] - LAYER_AUTHORITY_RANK[b.layer] ||
      entryPosition(a) - entryPosition(b) ||
      titleOf(a.head.dataset).localeCompare(titleOf(b.head.dataset)),
  );
}

/**
 * Build adaptive, non-hiding browse sections across heterogeneous catalogs:
 * - Active search query: flat Exact-Pinned Stage-1 Authority Priors ranking (no series folding so
 *   matching editions such as "2024" stay directly visible 1:1 with `Datasets N`)
 * - Browse mode:
 *   1. Expanded "Flagship Answers (L4)" spotlight pinned at top whenever L4 datasets are present
 *   2. Remaining L0–L3 datasets rendered visibly below, grouped by ODPS Domain Product when
 *      multiple declared products exist, or by architectural Layer (L3 > L2 > L1 > L0) otherwise
 *   3. DCAT 3 DatasetSeries members folded strictly within their own target group under the series
 *      head with an inline edition selector
 */
export function buildBrowseGroups(
  snapshot: CatalogSnapshot,
  items: DiscoveryItem[],
  options: {
    query?: string;
    activeDatasetId?: string;
  } = {},
): BrowseGroup[] {
  if (items.length === 0) return [];
  const query = options.query ?? '';
  const seriesIndex = resolveCatalogSeries(snapshot);

  // Active search: skip series folding so every matching edition renders 1:1 with Datasets N.
  if (query.trim()) {
    const sortedItems = [...items].sort((a, b) => compareDiscoveryItems(a, b, query));
    const entries: BrowseEntry[] = sortedItems.map((item) => ({
      key: item.dataset.id,
      head: item,
      layer: item.layer,
      ...(item.series
        ? {
            series: {
              id: item.series.id,
              ...(item.series.title ? { title: item.series.title } : {}),
              edition: item.series.edition,
              editions: [
                {
                  item,
                  edition: item.series.edition,
                  isLatest: seriesIndex.isLatestEdition(item.dataset),
                },
              ],
            },
          }
        : {}),
    }));
    return [
      {
        id: 'search',
        kind: 'search',
        label: 'Matching datasets',
        entries,
        datasetCount: entries.length,
      },
    ];
  }

  const catalogOrder = new Map<string, number>();
  snapshot.catalog.datasets.forEach((ds, idx) => catalogOrder.set(ds.id, idx));

  const groups: BrowseGroup[] = [];
  const flagshipItems = items.filter((item) => item.layer === 'answers');
  const otherItems = items.filter((item) => item.layer !== 'answers');

  if (flagshipItems.length > 0) {
    const groupId = 'flagship-answers';
    groups.push({
      id: groupId,
      kind: 'flagship',
      label: 'Flagship Answers (L4)',
      description: LAYER_META.answers.title,
      layer: 'answers',
      entries: foldSeriesEntriesInGroup(
        seriesIndex,
        groupId,
        flagshipItems,
        catalogOrder,
        options.activeDatasetId,
      ),
      datasetCount: flagshipItems.length,
    });
  }

  if (otherItems.length > 0) {
    const productBuckets = new Map<
      string,
      { id: string; label: string; items: DiscoveryItem[] }
    >();
    const ungroupedItems: DiscoveryItem[] = [];
    for (const item of otherItems) {
      const primaryProduct = item.products[0];
      if (primaryProduct) {
        const existing = productBuckets.get(primaryProduct.id);
        if (existing) existing.items.push(item);
        else {
          productBuckets.set(primaryProduct.id, {
            id: primaryProduct.id,
            label: primaryProduct.label,
            items: [item],
          });
        }
      } else {
        ungroupedItems.push(item);
      }
    }

    if (productBuckets.size >= 2) {
      const orderedProducts = [...productBuckets.values()].sort((a, b) =>
        a.label.localeCompare(b.label),
      );
      for (const product of orderedProducts) {
        const groupId = `product:${product.id}`;
        groups.push({
          id: groupId,
          kind: 'product',
          label: product.label,
          entries: foldSeriesEntriesInGroup(
            seriesIndex,
            groupId,
            product.items,
            catalogOrder,
            options.activeDatasetId,
          ),
          datasetCount: product.items.length,
        });
      }
      if (ungroupedItems.length > 0) {
        const groupId = 'product:__other__';
        groups.push({
          id: groupId,
          kind: 'product',
          label: 'Other datasets',
          entries: foldSeriesEntriesInGroup(
            seriesIndex,
            groupId,
            ungroupedItems,
            catalogOrder,
            options.activeDatasetId,
          ),
          datasetCount: ungroupedItems.length,
        });
      }
    } else {
      for (const layer of NON_FLAGSHIP_LAYER_ORDER) {
        const layerItems = otherItems.filter((item) => item.layer === layer);
        if (layerItems.length > 0) {
          const groupId = `layer:${layer}`;
          groups.push({
            id: groupId,
            kind: 'layer',
            label: LAYER_META[layer].shortLabel,
            description: LAYER_META[layer].title,
            layer,
            entries: foldSeriesEntriesInGroup(
              seriesIndex,
              groupId,
              layerItems,
              catalogOrder,
              options.activeDatasetId,
            ),
            datasetCount: layerItems.length,
          });
        }
      }
    }
  }

  return groups;
}

export function matchesFacets(item: DiscoveryItem, selected: FacetSelection, except?: Facet) {
  return (Object.keys(facetLabels) as Facet[]).every((facet) => {
    const selection = selected[facet];
    return (
      !selection ||
      facet === except ||
      (selection === missingFacet
        ? !item.facets[facet].length
        : item.facets[facet].some((value) => facetValue(value) === selection))
    );
  });
}

/** Counts are distinct datasets after other filters; one dataset can appear in several options. */
export function facetOptions(items: DiscoveryItem[], selected: FacetSelection, facet: Facet) {
  const counts = new Map<string, number>();
  let missing = 0;
  for (const item of items) {
    if (!matchesFacets(item, selected, facet)) continue;
    if (!item.facets[facet].length) missing++;
    for (const value of item.facets[facet]) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const active = selected[facet];
  if (active?.startsWith('value:') && !counts.has(active.slice(6))) counts.set(active.slice(6), 0);
  return [
    ...[...counts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, count]) => ({ value: facetValue(label), label, count })),
    { value: missingFacet, label: 'Unknown or not supplied', count: missing },
  ];
}

export function datasetLabel(snapshot: CatalogSnapshot, dataset: CatalogDataset) {
  return (
    publisherMetadata(snapshot).datasets.get(dataset.id)?.variantDescription || titleOf(dataset)
  );
}
