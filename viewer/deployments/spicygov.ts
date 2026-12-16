import type { CatalogImport, CatalogRelationship } from '../src/domain/types';

// These are viewer declarations between independent public releases. Recheck
// the keys and both directions before updating a lock. Never edit a publisher's
// catalog or infer an edge just because two columns have the same name.
type Pin = CatalogImport & { registration: string };
type Endpoint = CatalogRelationship['source'] & { pin: Pin };

function pin(registration: string, id: string, lockSha256: string): Pin {
  return { registration, id, audience: 'public', lockSha256 };
}

const regs = pin(
  'spicyregs',
  'urn:ddk:catalog:civictechdc-spicy-regs',
  '27f08d1c815e69e7729fe0d0d7d37d420ffd3ce4b6b062a56cc3010fd6de0197',
);

// These reads follow the selected public release. Check the published location
// against the reviewed file for each table before allowing cross-origin access.
export const spicyRegsReference = {
  origin: 'https://spicygov.ai',
  registration: regs.registration,
  catalogId: regs.id,
  files: new Map([
    [
      'urn:ddk:dataset:agency-monthly-volume',
      'https://data.spicy-regs.dev/agency_monthly_volume.parquet',
    ],
    ['urn:ddk:dataset:agency-stats', 'https://data.spicy-regs.dev/agency_stats.parquet'],
    ['urn:ddk:dataset:discovery-signals', 'https://data.spicy-regs.dev/discovery_signals.parquet'],
  ]),
};

const gov = pin(
  'spicygov',
  'urn:spicy-regs:catalog:public',
  '30dded09fa47d99aa300cf84a9859ca4e0602a85d76e11cd2d0b209e4e0a2779',
);
const congress = pin(
  'congressional-tech',
  'urn:congressional-tech:catalog:archive',
  '7793a2acf8689d469402489ce16ab4aa6fd2376ce97f2ef11cd17b517d051b43',
);
const entities = pin(
  'spicyentities',
  'urn:spicyentities:catalog:public',
  'c7bb664149759e1762c28381bf4d3ccdad52311c4994cd0c333deb8bb84c5acb',
);

function key(pin: Pin, dataset: string, field: string): Endpoint {
  return { pin, dataset, paths: [[{ field }]] };
}

function identifier(kind: 'organization' | 'person', system: string): Endpoint {
  return {
    ...key(entities, 'entity-identifiers', 'source_identifier'),
    when: {
      all: [
        { field: 'entity_kind', equals: kind },
        { field: 'source_system', equals: system },
      ],
    },
  };
}

function link(name: string, source: Endpoint, target: Endpoint) {
  return { id: 'urn:ddk:viewer:spicygov:' + name, source, target };
}

const agencies = key(regs, 'agency-stats', 'agency_code');
const bills = key(regs, 'congress-bills', 'bill_id');
const committees = key(regs, 'fec-committees', 'committee_id');
const registrants = key(regs, 'sam-entities', 'uei');
const members = key(congress, 'members', 'bioguide_id');
const bioguide = identifier('person', 'bioguide');

export const viewerLinks = [
  link('agency-totals', agencies, key(gov, 'agency-stats', 'agency_code')),
  link('dockets', key(regs, 'dockets', 'docket_id'), key(gov, 'dockets', 'docket_id')),
  link('bills', bills, key(gov, 'congress-bills', 'bill_id')),
  link('committees', committees, key(gov, 'fec-committees', 'committee_id')),
  link('registrants', registrants, key(gov, 'sam-entities', 'uei')),
  link('agency-id', agencies, identifier('organization', 'regulations_gov_agency')),
  link('agency-crosswalk', agencies, key(entities, 'organization-crosswalk', 'agency_code')),
  link('committee-id', committees, identifier('organization', 'fec_committee')),
  link('registrant-id', registrants, identifier('organization', 'sam')),
  link('archive-bills', bills, key(congress, 'bills', 'bill_id')),
  link('member-id', members, bioguide),
  link('member-crosswalk', members, key(entities, 'person-crosswalk', 'bioguide_id')),
  link('bill-sponsor', key(congress, 'bills', 'sponsor_bioguide_id'), bioguide),
];
