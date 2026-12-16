import profile from '../../deploy/spicygov/federation.json' with { type: 'json' };
import type {
  CatalogImport,
  CatalogRelationship,
  CatalogSnapshot,
  CatalogSummary,
} from '../src/domain/types';
import { matchesCatalogPin } from '../src/lib/catalog-pin';

type Pin = CatalogImport & { registration: string };
type Endpoint = CatalogRelationship['source'] & { pin: Pin; select?: string[] };
const pins = new Map<string, Pin>(
  Object.entries(profile.catalogs).map(([registration, { id, lockSha256 }]) => [
    registration,
    { registration, id, lockSha256, audience: 'public' },
  ]),
);

// These reads follow the selected public release. Check the published location
// against the reviewed file for each table before allowing cross-origin access.
export const spicyRegsReference = {
  origin: 'https://spicygov.ai',
  registration: 'spicyregs',
  catalogId: profile.catalogs.spicyregs.id,
  files: new Map([
    [
      'urn:ddk:dataset:agency-monthly-volume',
      'https://data.spicy-regs.dev/agency_monthly_volume.parquet',
    ],
    ['urn:ddk:dataset:agency-stats', 'https://data.spicy-regs.dev/agency_stats.parquet'],
    ['urn:ddk:dataset:discovery-signals', 'https://data.spicy-regs.dev/discovery_signals.parquet'],
  ]),
};

function endpoint(side: {
  catalog: string;
  dataset: string;
  fields: string[];
  select?: string[];
  when?: Endpoint['when'];
}): Endpoint {
  const pin = pins.get(side.catalog);
  if (!pin) throw new Error('Unregistered federation catalog ' + side.catalog);
  return {
    pin,
    dataset: side.dataset,
    paths: side.fields.map((field) => [{ field }]),
    ...(side.select && { select: side.select }),
    ...(side.when && { when: side.when }),
  };
}

export const viewerLinks = profile.relationships.map(({ id, source, target }) => ({
  id,
  source: endpoint(source),
  target: endpoint(target),
}));

// A list advertises the public entry point. Only a loaded snapshot can establish a matching lock.
export const federation = { title: profile.title, url: profile.id + 'current.json' };

export function federationForList(
  catalogs: readonly Pick<CatalogSummary, 'id' | 'catalogId' | 'audience'>[],
) {
  return [...pins.values()].every((pin) =>
    catalogs.some(
      (c) =>
        c.id === pin.registration &&
        c.audience === 'public' &&
        (!c.catalogId || c.catalogId === pin.id),
    ),
  )
    ? federation
    : undefined;
}

export function federationForSnapshot(snapshot: CatalogSnapshot) {
  const pin = pins.get(snapshot.id);
  return pin && matchesCatalogPin(pin, snapshot) ? federation : undefined;
}
