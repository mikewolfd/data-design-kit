/** How many rows a dataset has, where its catalog says. */
import { exactToIntegralBigInt } from '../../domain/exact';
import type {
  CatalogDataset,
  CatalogRepresentation,
  CatalogSnapshot,
  CatalogVersion,
} from '../../domain/types';
import { selectedVersion, versionsOf } from '../display';

export function rowTotal(
  version: CatalogVersion | undefined,
  resource: CatalogRepresentation | undefined,
): string | undefined {
  const observed = version?.coverage?.find(
    (item) => /^(rows?|records?)$/i.test(item.unit) && (!item.stage || item.stage === 'published'),
  )?.observed;
  const total = resource?.rowCount ?? exactToIntegralBigInt(observed);
  return total === undefined ? undefined : total.toLocaleString('en-US');
}

/** The total for the version a dataset opens on, for lists that never build the whole page. */
export function openingTotal(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
): string | undefined {
  const version = selectedVersion(snapshot, dataset) ?? versionsOf(snapshot, dataset)[0];
  return (
    version &&
    rowTotal(
      version,
      snapshot.catalog.representations.find(
        (item) => item.version === version.id && item.rowCount !== undefined,
      ),
    )
  );
}
