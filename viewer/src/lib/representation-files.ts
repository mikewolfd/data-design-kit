import { isObject } from '../domain/exact';
import type {
  CatalogRepresentation,
  CatalogRepresentationMember,
  CatalogSnapshot,
} from '../domain/types';

/** A representation's files in catalog order. The digest of a single file is pinned on its version. */
export function representationFiles(
  snapshot: CatalogSnapshot,
  rep: CatalogRepresentation,
): CatalogRepresentationMember[] {
  if (rep.members?.length) return rep.members;
  if (!rep.location) return [];
  const pin: unknown = snapshot.catalog.versions.find((v) => v.id === rep.version)?.reference
    ?.value;
  const sha256 =
    isObject(pin) && pin.location === rep.location && typeof pin.sha256 === 'string'
      ? pin.sha256
      : undefined;
  return [{ path: rep.location, sha256, byteSize: rep.byteSize, rowCount: rep.rowCount }];
}
