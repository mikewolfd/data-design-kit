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

/** Questions the front page offers to hand to an assistant. Each was tried on the live row search, which found rows for it. */
export const homeQuestions: { ask: string; from: string; needs: string[] }[] = [
  {
    ask: 'What have Congress and federal agencies done about PFAS in drinking water?',
    from: 'Bills, rules and research reports',
    needs: ['spicygov', 'congressional-tech'],
  },
  {
    ask: 'What do court cases, regulations and research reports here say about insulin?',
    from: 'Court opinions, federal regulations and research reports',
    needs: ['spicygov'],
  },
  {
    ask: 'Why are mail ballots rejected, and what has the Postal Service changed?',
    from: 'Election data, rules and research reports',
    needs: ['eavs-clc', 'spicygov'],
  },
];
