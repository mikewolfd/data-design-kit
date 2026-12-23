import type {
  CatalogDataset,
  CatalogRepresentation,
  CatalogSnapshot,
  CatalogVersion,
} from '../domain/types';
import { isRecordResource } from './content';

type ResourceAccess =
  'available' | 'not_connected' | 'not_records' | 'withheld' | 'unavailable' | 'unknown';

/** Whether this exact file can be opened here, and if not, why. */
export function resourceRecordAccess(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  version: CatalogVersion,
  representation: CatalogRepresentation,
): ResourceAccess {
  if (
    representation.version !== version.id ||
    ![dataset.alias, dataset.id].includes(version.dataset)
  )
    return 'unavailable';
  if (version.referenceDisclosure === 'withheld') return 'withheld';
  if (version.retention === 'missing' || representation.availability === 'unavailable')
    return 'unavailable';
  if (!isRecordResource(snapshot, representation)) return 'not_records';
  if (version.retention === 'unknown' || representation.availability === 'unknown')
    return 'unknown';
  if (
    !snapshot.capabilities.read ||
    snapshot.capabilities.readDatasetIds?.includes(dataset.id) === false
  )
    return 'not_connected';
  return 'available';
}
