import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Raw = {
  question: string;
  summary: string;
  author: { name: string };
  reviewedOn: string;
  reviewTrigger?: string;
  coverage?: { population?: string; geography?: string; exclusions?: string };
  links: { label: string; purpose: string }[];
};
const catalog = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures/watershed/catalog.ddk.json'), 'utf8'),
);
const raw: Raw =
  catalog.extensions['urn:ddk:catalog:assembly'].projectExtensions[0].extensions[
    'urn:ddk:publisher:discovery'
  ].guides[0];

/** The one guide in the repository's catalogs. It comes with example data, and says so. */
export const guide = {
  question: raw.question,
  summary: raw.summary,
  steps: raw.links.map(({ label, purpose }) => ({ label, says: purpose })),
  by: raw.author.name,
  reviewed: new Date(`${raw.reviewedOn}T00:00:00Z`).toLocaleDateString('en-US', {
    dateStyle: 'long',
    timeZone: 'UTC',
  }),
  covers: [raw.coverage?.population, raw.coverage?.geography].filter(Boolean).join(' '),
  leaves: raw.coverage?.exclusions ?? '',
  again: raw.reviewTrigger ?? '',
};
