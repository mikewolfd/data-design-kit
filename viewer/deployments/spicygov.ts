import profile from '../../deploy/spicygov/federation.json' with { type: 'json' };
import type {
  FederationEndpoint as Endpoint,
  FederationPin as Pin,
  CatalogSnapshot,
  CatalogSummary,
} from '../src/domain/types';
import type { Lead } from '../src/lib/screens/compact';
import { matchesCatalogPin } from '../src/lib/catalog-pin';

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
export const registrations = profile.catalogs;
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
  const pin = snapshot.federation?.pin ?? pins.get(snapshot.id);
  return pin && matchesCatalogPin(pin, snapshot) ? federation : undefined;
}

// The home page opens on the first of these that the live catalogs still offer. Each was opened on live data
// and read as a true run of dates. Rows as their files store them are often in no useful order.
export const homeLeads: Lead[] = [
  {
    id: 'spicygov/roll-call-votes',
    columns: ['question', 'vote_day', 'yea', 'nay', 'result', 'vote_desc', 'legis_num'],
    newest: 'vote_day',
    only: { column: 'chamber', value: 'house' },
    told: {
      rows: 'recorded votes in the U.S. House',
      title: ['vote_desc', 'question'],
      also: [
        { column: 'question' },
        { column: 'legis_num', label: 'Measure', numbered: true },
        { column: 'result', label: 'Result' },
      ],
      // The House file does not state the majority a vote needs. These two always need two thirds of those voting.
      explain: [
        {
          column: 'question',
          has: 'suspend the rules',
          says: 'This kind of vote needs two thirds to pass',
        },
        {
          column: 'question',
          has: 'objections of the president',
          says: 'Overriding a veto needs two thirds',
        },
      ],
    },
    labels: { vote_day: 'Date' },
  },
  {
    id: 'spicygov/congress-party-control',
    columns: ['majority_party', 'effective_from', 'majority_seats', 'minority_seats', 'congress'],
    newest: 'effective_from',
    only: { column: 'chamber', value: 'house' },
    told: {
      rows: 'terms of the U.S. House',
      title: ['majority_party'],
      also: [{ column: 'congress', label: 'Congress' }],
    },
    labels: { effective_from: 'Start date', majority_party: 'Party in control' },
  },
];

/** Tables the front page offers to open, one from each publisher. The rows of each opened on the live site on December 23, 2026. */
export const homeTables: { id: string; holds: string }[] = [
  {
    id: 'spicygov/cms-part-d-drug-spending',
    holds: 'What Medicare’s drug plans spent, by drug, maker and year',
  },
  {
    id: 'spicyregs/rulemaking-lifecycles',
    holds: 'The days between a proposed rule and the final one',
  },
  {
    id: 'eavs-clc/verified-voting-2024',
    holds: 'The voting equipment each place used in 2024',
  },
  {
    id: 'congressional-tech/witnesses',
    holds: 'Hearing witnesses, with their job and organization',
  },
  {
    id: 'spicyentities/organization-crosswalk',
    holds: 'One organization’s ID in SAM.gov, the SEC, the IRS and other lists',
  },
  {
    id: 'refspec/usc-popular-names',
    holds: 'Where the U.S. Code keeps a law known by a popular name',
  },
];

/** Tables that take in every subject, for a search that no table is about. `column` holds a title in plain words. */
export const everySubject: { id: string; column: string; holds: string }[] = [
  { id: 'spicygov/congress-bills', column: 'title', holds: 'Bills in Congress' },
  { id: 'spicygov/federal-register', column: 'title', holds: 'Federal rules and notices' },
  { id: 'spicygov/gao-reports', column: 'title', holds: 'Government audits' },
  { id: 'spicygov/crs-reports', column: 'title', holds: 'Research reports for Congress' },
  {
    id: 'spicygov/grants-opportunity-observations',
    column: 'title',
    holds: 'Federal grants on offer',
  },
];
