import type { Catalog, CatalogDataset, CatalogSnapshot } from '../domain/types';
import { normalizeDatasetRef } from './dataset-layer';

export type CatalogProduct = Catalog['products'][number];

export type DisclosedProductSummary = {
  alias: string;
  id: string;
  name?: string;
  version?: string;
  description?: string;
  datasets: string[];
};

export type DatasetProductBadge = {
  id: string;
  alias: string;
  name?: string;
};

export type DatasetProductRef = {
  id: string;
  alias: string;
  label: string;
};

export type DisclosedCatalogProduct = {
  summary: DisclosedProductSummary;
  badge: DatasetProductBadge;
  ref: DatasetProductRef;
  datasetIds: ReadonlySet<string>;
  product: CatalogProduct;
};

export type CatalogProductIndex = {
  disclosedProducts: readonly DisclosedCatalogProduct[];
  productsForDataset(datasetId: string): readonly DisclosedCatalogProduct[];
  productBadgesForDataset(datasetId: string): DatasetProductBadge[];
  productRefsForDataset(datasetId: string): DatasetProductRef[];
};

/** Return true when a dataset record is marked withheld under disclosure policy. */
export function isWithheldDataset(dataset: unknown): boolean {
  return Boolean(
    dataset &&
      typeof dataset === 'object' &&
      (dataset as Record<string, unknown>).disclosure === 'withheld',
  );
}

/** Convert a product alias slug into a readable fallback display label. */
export function humanizeProductSlug(slug: string): string {
  const cleaned = slug
    .replace(/-product$/i, '')
    .replace(/^(original|source|extracted|linked|answers)[-/]/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!cleaned) return 'General';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Single authoritative ODPS product index shared across MCP catalog_browse,
 * catalog discovery/browse grouping, DataMap family classification, and Overview panels.
 *
 * Port references resolve against the full `catalog.datasets` first
 * (exact alias/id -> normalized ref -> unique `/suffix` match) and only then drop
 * withheld matches, ensuring a port targeting a withheld dataset never hijacks a
 * visible suffix-matched dataset and ambiguous suffixes remain unbound.
 */
export function buildCatalogProductIndex(
  catalog: Pick<Catalog, 'datasets' | 'products'>,
): CatalogProductIndex {
  const datasets = Array.isArray(catalog.datasets) ? catalog.datasets : [];
  const rawProducts = Array.isArray(catalog.products) ? catalog.products : [];

  const allByExactRef = new Map<string, CatalogDataset>();
  const allByNormRef = new Map<string, CatalogDataset>();
  for (const d of datasets) {
    if (!d || typeof d !== 'object') continue;
    if (typeof d.alias === 'string' && d.alias.length > 0) {
      allByExactRef.set(d.alias, d);
      const normAlias = normalizeDatasetRef(d.alias);
      if (normAlias) allByNormRef.set(normAlias, d);
    }
    if (typeof d.id === 'string' && d.id.length > 0) {
      allByExactRef.set(d.id, d);
      const normId = normalizeDatasetRef(d.id);
      if (normId) allByNormRef.set(normId, d);
    }
  }

  const resolveVisiblePortDataset = (rawRef: string) => {
    const exact = allByExactRef.get(rawRef);
    if (exact) return isWithheldDataset(exact) ? undefined : { dataset: exact, ref: rawRef };
    const target = normalizeDatasetRef(rawRef.trim()).trim();
    if (!target) return undefined;
    const norm = allByNormRef.get(target);
    if (norm) return isWithheldDataset(norm) ? undefined : { dataset: norm, ref: norm.alias };
    const suffixMatches = datasets.filter(
      (d) =>
        d &&
        typeof d === 'object' &&
        typeof d.alias === 'string' &&
        d.alias.includes('/') &&
        d.alias.endsWith(`/${target}`),
    );
    if (suffixMatches.length === 1 && !isWithheldDataset(suffixMatches[0]!)) {
      return { dataset: suffixMatches[0]!, ref: suffixMatches[0]!.alias };
    }
    return undefined;
  };

  const disclosedProducts: DisclosedCatalogProduct[] = [];
  const productsByDatasetId = new Map<string, DisclosedCatalogProduct[]>();

  for (const prod of rawProducts) {
    if (!prod || typeof prod !== 'object' || prod.disclosure === 'withheld') continue;
    const rawAlias = typeof prod.alias === 'string' ? prod.alias.trim() : '';
    const rawId = typeof prod.id === 'string' ? prod.id.trim() : '';
    if (!rawAlias || !rawId) continue;

    const ports = Array.isArray(prod.ports) ? prod.ports : [];
    const matchedDatasetIds = new Set<string>();
    const datasetRefs = new Set<string>();
    for (const port of ports) {
      if (!port || typeof port !== 'object' || typeof port.dataset !== 'string') continue;
      const resolved = resolveVisiblePortDataset(port.dataset);
      if (!resolved) continue;
      matchedDatasetIds.add(resolved.dataset.id);
      datasetRefs.add(resolved.ref);
    }
    if (datasetRefs.size === 0) continue;

    const name = typeof prod.name === 'string' && prod.name.trim() ? prod.name : undefined;
    const version =
      typeof prod.version === 'string' && prod.version.trim() ? prod.version : undefined;
    const rawDesc = prod.description;
    const prodDesc =
      typeof rawDesc === 'string'
        ? rawDesc
        : rawDesc && typeof rawDesc === 'object' && typeof rawDesc.purpose === 'string'
          ? rawDesc.purpose
          : undefined;
    const description = typeof prodDesc === 'string' && prodDesc.trim() ? prodDesc : undefined;

    const cleanedAlias = rawAlias.replace(/-[0-9a-f]{16,}$/i, '') || rawAlias;
    const label = name?.trim() || humanizeProductSlug(cleanedAlias);

    const entry: DisclosedCatalogProduct = {
      summary: {
        alias: rawAlias,
        id: rawId,
        ...(name ? { name } : {}),
        ...(version ? { version } : {}),
        ...(description ? { description } : {}),
        datasets: [...datasetRefs].sort(),
      },
      badge: {
        id: rawId,
        alias: rawAlias,
        ...(name ? { name } : {}),
      },
      ref: {
        id: rawId,
        alias: rawAlias,
        label,
      },
      datasetIds: matchedDatasetIds,
      product: prod,
    };

    disclosedProducts.push(entry);
    for (const dsId of matchedDatasetIds) {
      const list = productsByDatasetId.get(dsId);
      if (list) list.push(entry);
      else productsByDatasetId.set(dsId, [entry]);
    }
  }

  return {
    disclosedProducts,
    productsForDataset(datasetId: string): readonly DisclosedCatalogProduct[] {
      return productsByDatasetId.get(datasetId) ?? [];
    },
    productBadgesForDataset(datasetId: string): DatasetProductBadge[] {
      return (productsByDatasetId.get(datasetId) ?? []).map((entry) => entry.badge);
    },
    productRefsForDataset(datasetId: string): DatasetProductRef[] {
      return (productsByDatasetId.get(datasetId) ?? []).map((entry) => entry.ref);
    },
  };
}

export function resolveCatalogProducts(snapshot: CatalogSnapshot): CatalogProductIndex {
  return buildCatalogProductIndex(snapshot.catalog);
}
