import type { CatalogDataset } from '../domain/types';

export const LAYER_ORDER = ['original', 'source', 'extracted', 'linked', 'answers'] as const;
export type LayerId = (typeof LAYER_ORDER)[number];

export function isLayerId(value: string | null | undefined): value is LayerId {
  return Boolean(value && (LAYER_ORDER as readonly string[]).includes(value));
}

export function normalizeDatasetRef(ref: string): string {
  return ref.startsWith('/') ? ref.slice(1) : ref;
}

/**
 * How finished a dataset is, as its publisher states it: the `layer` field, then the folder in its alias, then a
 * `layer:` tag. Undefined when nobody has stated it. A role, a recipe or a word in a name never decides it.
 * Matches `dataset_layer` in `src/ddk/catalog_descriptions.py`.
 */
export function datasetLayer(
  dataset: Pick<CatalogDataset, 'alias' | 'layer' | 'tags' | 'contract'>,
): LayerId | undefined {
  if (isLayerId(dataset.layer)) return dataset.layer;
  const [folder, ...rest] = dataset.alias.split('/');
  if (rest.length > 0 && isLayerId(folder)) return folder;
  return [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])]
    .filter((tag) => typeof tag === 'string' && tag.startsWith('layer:'))
    .map((tag) => tag.slice('layer:'.length))
    .find(isLayerId);
}
