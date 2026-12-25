import type { CatalogImport, CatalogSnapshot, PublishedList } from '../domain/types';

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

/** The public list this exact catalog was read from. Undefined when it came from anywhere else. */
export const publishedList = (snapshot: CatalogSnapshot): PublishedList | undefined =>
  snapshot.federation && matchesCatalogPin(snapshot.federation.pin, snapshot)
    ? snapshot.federation.list
    : undefined;
