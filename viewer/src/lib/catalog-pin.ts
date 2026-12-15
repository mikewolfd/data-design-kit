import type { CatalogImport, CatalogSnapshot } from '../domain/types';

export function matchesCatalogPin(
  pin: CatalogImport & { registration?: string },
  snapshot: Pick<CatalogSnapshot, 'id' | 'identity' | 'audience'> & {
    catalog: Pick<CatalogSnapshot['catalog'], 'id' | 'audience'>;
  },
) {
  return (
    (pin.registration === undefined || pin.registration === snapshot.id) &&
    pin.id === snapshot.catalog.id &&
    pin.audience === snapshot.catalog.audience &&
    pin.lockSha256 === snapshot.identity.lockSha256 &&
    snapshot.audience === pin.audience
  );
}
