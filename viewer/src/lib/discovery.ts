import type {
  CatalogDataset,
  CatalogDatasetSeriesRef,
  CatalogSnapshot,
  DatasetSeriesEdition,
} from '../domain/types';
import { publisherMetadata } from '../features/publisher-metadata';
import { datasetIntroduction, datasetRecordAccess, formatLabel } from './content';
import { datasetLayer, normalizeDatasetRef, type LayerId } from './dataset-layer';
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

function buildSeriesLookup(snapshot: CatalogSnapshot) {
  const byDatasetRef = new Map<
    string,
    { id: string; edition: DatasetSeriesEdition; title?: string; memberIndex: number; memberCount: number }
  >();
  for (const series of snapshot.catalog.series ?? []) {
    const members = series.members ?? [];
    for (let i = 0; i < members.length; i += 1) {
      const member = members[i]!;
      byDatasetRef.set(member.dataset, {
        id: series.id,
        edition: member.edition,
        ...(series.title ? { title: series.title } : {}),
        memberIndex: i,
        memberCount: members.length,
      });
    }
  }
  return byDatasetRef;
}

export type DiscoveryItem = ReturnType<typeof discoveryItems>[number];

/** Index only disclosed dataset names and scoped facts; never field descriptions or other catalogs. */
export function discoveryItems(snapshot: CatalogSnapshot) {
  const metadata = publisherMetadata(snapshot);
  const seriesByRef = buildSeriesLookup(snapshot);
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
    const catalogSeriesEntry = seriesByRef.get(dataset.alias) ?? seriesByRef.get(dataset.id);
    const series: CatalogDatasetSeriesRef | undefined = dataset.series
      ? {
          id: dataset.series.id,
          edition: dataset.series.edition,
          ...(dataset.series.title || catalogSeriesEntry?.title
            ? { title: dataset.series.title || catalogSeriesEntry?.title }
            : {}),
        }
      : catalogSeriesEntry
        ? {
            id: catalogSeriesEntry.id,
            edition: catalogSeriesEntry.edition,
            ...(catalogSeriesEntry.title ? { title: catalogSeriesEntry.title } : {}),
          }
        : undefined;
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

function compareEditionFallback(a: DatasetSeriesEdition, b: DatasetSeriesEdition): number {
  const numA = typeof a === 'number' ? a : /^\s*-?\d+(?:\.\d+)?\s*$/.test(a) ? Number(a) : NaN;
  const numB = typeof b === 'number' ? b : /^\s*-?\d+(?:\.\d+)?\s*$/.test(b) ? Number(b) : NaN;
  if (Number.isFinite(numA) && Number.isFinite(numB)) return numA - numB;
  return String(a).localeCompare(String(b));
}

function foldSeriesEntries(
  snapshot: CatalogSnapshot,
  sortedItems: DiscoveryItem[],
  query: string,
  activeDatasetId?: string,
): BrowseEntry[] {
  const catalogSeriesById = new Map(
    (snapshot.catalog.series ?? []).map((series) => [series.id, series]),
  );
  const groupedBySeries = new Map<string, DiscoveryItem[]>();
  const standalone: BrowseEntry[] = [];

  for (const item of sortedItems) {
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

  const trimmedQuery = query.trim();
  const seriesEntries: BrowseEntry[] = [];
  for (const [seriesId, members] of groupedBySeries.entries()) {
    const declaredSeries = catalogSeriesById.get(seriesId);
    const memberOrder = new Map<string, number>();
    const declaredMembers = declaredSeries?.members ?? [];
    for (let i = 0; i < declaredMembers.length; i += 1) {
      memberOrder.set(declaredMembers[i]!.dataset, i);
    }

    // Sort editions ascending (oldest -> newest), then reverse for newest-first display.
    const ascending = [...members].sort((a, b) => {
      const idxA = memberOrder.get(a.dataset.alias) ?? memberOrder.get(a.dataset.id);
      const idxB = memberOrder.get(b.dataset.alias) ?? memberOrder.get(b.dataset.id);
      if (idxA !== undefined && idxB !== undefined && idxA !== idxB) return idxA - idxB;
      return (
        compareEditionFallback(a.series!.edition, b.series!.edition) ||
        a.dataset.alias.localeCompare(b.dataset.alias)
      );
    });
    const latestDeclaredRef = declaredMembers.length
      ? declaredMembers[declaredMembers.length - 1]!.dataset
      : undefined;
    const latestItem = ascending[ascending.length - 1]!;
    const editions: BrowseSeriesEdition[] = [...ascending].reverse().map((member) => ({
      item: member,
      edition: member.series!.edition,
      isLatest: latestDeclaredRef
        ? member.dataset.alias === latestDeclaredRef || member.dataset.id === latestDeclaredRef
        : member.dataset.id === latestItem.dataset.id,
    }));

    let head = editions[0]!.item;
    if (trimmedQuery) {
      head = [...editions]
        .sort(
          (a, b) =>
            a.item.searchRank(trimmedQuery) - b.item.searchRank(trimmedQuery) ||
            Number(b.isLatest) - Number(a.isLatest),
        )[0]!.item;
    } else if (activeDatasetId) {
      const activeMember = editions.find((ed) => ed.item.dataset.id === activeDatasetId);
      if (activeMember) head = activeMember.item;
    }

    seriesEntries.push({
      key: `series:${seriesId}`,
      head,
      layer: head.layer,
      series: {
        id: seriesId,
        ...(declaredSeries?.title || head.series?.title
          ? { title: declaredSeries?.title || head.series?.title }
          : {}),
        edition: head.series!.edition,
        editions,
      },
    });
  }

  return [...standalone, ...seriesEntries].sort((a, b) =>
    compareDiscoveryItems(a.head, b.head, query),
  );
}

function entryDatasetCount(entries: readonly BrowseEntry[]): number {
  return entries.reduce((sum, entry) => sum + (entry.series ? entry.series.editions.length : 1), 0);
}

/**
 * Build adaptive, non-hiding browse sections across heterogeneous catalogs:
 * - Active search query: flat Exact-Pinned Stage-1 Authority Priors ranking
 * - Browse mode:
 *   1. Expanded "Flagship Answers (L4)" spotlight pinned at top whenever L4 datasets are present
 *   2. Remaining L0–L3 datasets rendered visibly below, grouped by ODPS Domain Product when
 *      multiple declared products exist, or by architectural Layer (L3 > L2 > L1 > L0) otherwise
 *   3. DCAT 3 DatasetSeries members folded under their series head with an edition selector
 */
export function buildBrowseGroups(
  snapshot: CatalogSnapshot,
  items: DiscoveryItem[],
  options: {
    query?: string;
    activeDatasetId?: string;
  } = {},
): BrowseGroup[] {
  const query = options.query ?? '';
  const sortedItems = [...items].sort((a, b) => compareDiscoveryItems(a, b, query));
  const entries = foldSeriesEntries(snapshot, sortedItems, query, options.activeDatasetId);
  if (entries.length === 0) return [];

  if (query.trim()) {
    return [
      {
        id: 'search',
        kind: 'search',
        label: 'Matching datasets',
        entries,
        datasetCount: entryDatasetCount(entries),
      },
    ];
  }

  const groups: BrowseGroup[] = [];
  const flagshipEntries = entries.filter((entry) => entry.layer === 'answers');
  const otherEntries = entries.filter((entry) => entry.layer !== 'answers');

  if (flagshipEntries.length > 0) {
    groups.push({
      id: 'flagship-answers',
      kind: 'flagship',
      label: 'Flagship Answers (L4)',
      description: LAYER_META.answers.title,
      layer: 'answers',
      entries: flagshipEntries,
      datasetCount: entryDatasetCount(flagshipEntries),
    });
  }

  if (otherEntries.length > 0) {
    const productBuckets = new Map<
      string,
      { id: string; label: string; entries: BrowseEntry[] }
    >();
    const ungroupedEntries: BrowseEntry[] = [];
    for (const entry of otherEntries) {
      const primaryProduct = entry.head.products[0];
      if (primaryProduct) {
        const existing = productBuckets.get(primaryProduct.id);
        if (existing) existing.entries.push(entry);
        else {
          productBuckets.set(primaryProduct.id, {
            id: primaryProduct.id,
            label: primaryProduct.label,
            entries: [entry],
          });
        }
      } else {
        ungroupedEntries.push(entry);
      }
    }

    if (productBuckets.size >= 2) {
      const orderedProducts = [...productBuckets.values()].sort((a, b) =>
        a.label.localeCompare(b.label),
      );
      for (const product of orderedProducts) {
        groups.push({
          id: `product:${product.id}`,
          kind: 'product',
          label: product.label,
          entries: product.entries,
          datasetCount: entryDatasetCount(product.entries),
        });
      }
      if (ungroupedEntries.length > 0) {
        groups.push({
          id: 'product:__other__',
          kind: 'product',
          label: 'Other datasets',
          entries: ungroupedEntries,
          datasetCount: entryDatasetCount(ungroupedEntries),
        });
      }
    } else {
      for (const layer of NON_FLAGSHIP_LAYER_ORDER) {
        const layerEntries = otherEntries.filter((entry) => entry.layer === layer);
        if (layerEntries.length > 0) {
          groups.push({
            id: `layer:${layer}`,
            kind: 'layer',
            label: LAYER_META[layer].shortLabel,
            description: LAYER_META[layer].title,
            layer,
            entries: layerEntries,
            datasetCount: entryDatasetCount(layerEntries),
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
