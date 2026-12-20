import type { CatalogDataset, CatalogSnapshot } from '../domain/types';
import { getSnapshotIndex } from './snapshot-index';

export const LAYER_ORDER = ['original', 'source', 'extracted', 'linked', 'answers'] as const;
export type LayerId = (typeof LAYER_ORDER)[number];

export function isLayerId(value: string | null | undefined): value is LayerId {
  return Boolean(value && (LAYER_ORDER as readonly string[]).includes(value));
}

export function normalizeDatasetRef(ref: string): string {
  return ref.startsWith('/') ? ref.slice(1) : ref;
}

/**
 * Determine which architectural stratum (L0–L4) a dataset belongs to.
 * Uses explicit multi-layer namespace prefixes (`original/`, `source/`, `extracted/`, `linked/`, `answers/`)
 * or explicit `layer:<id>` dataset tags when present, and falls back deterministically to DDK role/derivation topology.
 */
export function datasetLayer(
  snapshot: CatalogSnapshot, dataset: CatalogDataset, downstream?: boolean, check?: () => void,
): LayerId {
  const prefix = dataset.alias.includes('/') ? dataset.alias.split('/', 1)[0] : '';
  if (isLayerId(prefix)) {
    return prefix;
  }
  const explicitTags = [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])];
  for (const tag of explicitTags) {
    check?.();
    if (typeof tag === 'string' && tag.startsWith('layer:')) {
      const candidate = tag.slice('layer:'.length);
      if (isLayerId(candidate)) {
        return candidate;
      }
    }
  }
  if (dataset.role === 'original') return 'original';
  if (dataset.role === 'source_record') return 'source';
  if (dataset.role === 'application') return 'answers';
  if (dataset.role === 'evidence') {
    return dataset.origin === 'publisher' ? 'original' : 'linked';
  }
  const fedDownstream = downstream ?? (
    (snapshot.catalog.recipes ?? []).some(
      (r) =>
        r.resultDataset &&
        r.resultDataset !== dataset.alias &&
        r.resultDataset !== dataset.id &&
        Object.values(r.inputs).some(
          (inp) =>
            typeof inp === 'string' &&
            (normalizeDatasetRef(inp) === dataset.alias || inp === dataset.id),
        ),
    ) ||
    getSnapshotIndex(snapshot)
      .productionsForDataset(dataset)
      .some(
        (p) =>
          p.inputs.includes(dataset.alias) &&
          p.outputs.some((out) => out !== dataset.alias && out !== dataset.id),
      ));
  if (!fedDownstream) return 'answers';
  if (/(section|reading|extract|chunk|heading|segment|body)/i.test(dataset.alias)) {
    return 'extracted';
  }
  return 'linked';
}
