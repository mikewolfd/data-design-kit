/** What a catalog says is missing, and how many rows each column is filled in on. Nothing here is worked out from rows. */
import { exactToIntegralBigInt } from '../../domain/exact';
import type { CatalogDataset, CatalogSnapshot, CatalogVersion } from '../../domain/types';
import { objectOf, words } from '../display';
import { columnWords, count, dayWords, type Column } from './names';

export type Gap = {
  title: string;
  period: string;
  says: string;
  /** How much is here against how much there should be. */
  amount?: string;
  checked?: string;
  facts: { name: string; value: string }[];
  /** Records that should be here are not, so it could change what someone uses the data for. */
  matters: boolean;
};
type Reason = [says: string, matters: boolean];
const reasons: Record<string, Reason> = {
  valid_empty: ['Checked, and there really is nothing there. Nothing is missing.', false],
  not_selected: ['Not part of this catalog. Nobody has collected it for it.', false],
  not_requested: ['It was never asked for.', false],
  failed_acquisition: ['Fetching it failed.', true],
  incomplete_acquisition: ['Only part of it was fetched.', true],
  retained_unpublished: ['It was fetched and kept, but it is not published here.', true],
  unread: ['It was fetched, but what it says has not been read.', true],
  withheld: ['It is held back, because access to it is restricted.', true],
  deleted: ['The original source has removed it.', true],
  publisher_omission: ['The original source left it out.', true],
  publisher_null: ['The original source left the value blank.', false],
};
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : '');
const whole = (value: unknown) => {
  const number = exactToIntegralBigInt(value);
  return number === undefined || number < 0n ? undefined : number;
};
const said = (number: bigint) => number.toLocaleString('en-US');

/** The records a catalog keeps under a name of its own, an extension's, or in the project it was built from. Not every server lifts the last ones out. */
function kept(snapshot: CatalogSnapshot, name: 'sourceGaps' | 'availabilitySummaries'): unknown {
  const extension = name === 'sourceGaps' ? 'urn:ddk:source-gaps' : 'urn:ddk:availability';
  const { catalog } = snapshot;
  const found = snapshot[name] ?? catalog[name] ?? catalog.extensions?.[extension];
  if (found) return found;
  const projects = objectOf(catalog.extensions?.['urn:ddk:catalog:assembly']).projectExtensions;
  return (Array.isArray(projects) ? projects : [])
    .map((project) => objectOf(objectOf(project).extensions)[extension])
    .findLast(Boolean);
}

function amountOf(gap: Record<string, unknown>): string | undefined {
  const units = text(gap.units) || 'records';
  const here = whole(gap.observedCount);
  const should = whole(gap.expectedCount);
  if (here === undefined) return undefined;
  if (gap.isDenominatorUnknown === true)
    return `${said(here)} ${units} here. Nobody knows how many there should be.`;
  return should === undefined
    ? `${said(here)} ${units} here. How many there should be is not stated.`
    : `${said(here)} of ${said(should)} ${units} are here.`;
}

function gapOf(snapshot: CatalogSnapshot, gap: Record<string, unknown>): Gap {
  const id = text(gap.sourceId);
  const source = snapshot.catalog.sources.find((item) => item.id === id);
  const reason = gap.isValidEmpty === true ? 'valid_empty' : text(gap.reason);
  const [says, matters] = reasons[reason] ?? [
    reason ? `Reason given: ${words(reason)}.` : 'No reason is given.',
    true,
  ];
  const amount = reason === 'valid_empty' ? undefined : amountOf(gap);
  const seen = text(gap.observationTime);
  const should = whole(gap.expectedCount);
  /* A source that is all here has nothing missing, whatever reason was written beside it. */
  const complete = should !== undefined && whole(gap.observedCount) === should;
  const facts: [string, string][] = [
    ['Source', id],
    ['Who says how many', text(gap.expectationSource)],
    ['Evidence', text(gap.evidence)],
    ['Where to look next', text(gap.nextRoute)],
    ...Object.entries(objectOf(gap.scope)).map(([name, value]): [string, string] => [
      columnWords(name),
      typeof value === 'string' ? value : String(whole(value) ?? JSON.stringify(value)),
    ]),
  ];
  return {
    /* The exact name of a source is often an address made for machines. It stays under “How this is known”. */
    title:
      source?.scope ||
      columnWords(id.split(/[:/#]/).filter(Boolean).at(-1) ?? '') ||
      'A source that is not named',
    period: text(gap.editionOrPeriod),
    says,
    ...(amount ? { amount } : {}),
    ...(seen ? { checked: dayWords(seen) } : {}),
    facts: facts.flatMap(([name, value]) => (value ? [{ name, value }] : [])),
    matters: matters && !complete,
  };
}

/** Gaps in what this dataset was made from, and those the catalog records for its other data. */
export function gapsOf(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  version?: CatalogVersion,
): { own: Gap[]; others: Gap[] } {
  const list = kept(snapshot, 'sourceGaps');
  const names = new Set([dataset.id, dataset.alias, ...(version ? [version.id] : [])]);
  const own: Gap[] = [];
  const others: Gap[] = [];
  for (const item of Array.isArray(list) ? list : []) {
    const gap = objectOf(item);
    const tied =
      version?.sources.includes(text(gap.sourceId)) ||
      Object.values(objectOf(gap.scope)).some(
        (value) => typeof value === 'string' && names.has(value),
      );
    (tied ? own : others).push(gapOf(snapshot, gap));
  }
  own.sort((a, b) => Number(b.matters) - Number(a.matters));
  return { own, others };
}

/** One warning for the front page of a dataset, or none when nothing missing could change a decision. */
export function gapWarning(gaps: Gap[]): { says: string; more?: string } | undefined {
  const missing = gaps.filter((gap) => gap.matters);
  const [first] = missing;
  if (!first) return undefined;
  const name = `${first.title}${first.period ? `, ${first.period}` : ''}`;
  return missing.length === 1
    ? { says: `Some records are known to be missing. ${name}: ${first.amount ?? first.says}` }
    : {
        says: `Records are known to be missing in ${count(missing.length, 'place')}.`,
        more: `One is ${name}: ${first.amount ?? first.says}`,
      };
}

export type Fill = {
  name: string;
  label: string;
  filled: string;
  total: string;
  /** Out of a hundred, for the bar. */
  share: number;
  /** The share in words, which never rounds up to all or down to none. */
  words: string;
  why: string[];
};
export type Fills = {
  /** Columns with a blank somewhere, the emptiest first. */
  some: Fill[];
  /** How many columns have a value on every row. */
  full: number;
  /** Columns the catalog lists that nobody measured. */
  unmeasured: string[];
  measured?: string;
  spreads: { label: string; by: string; overlap: boolean; buckets: [string, string][] }[];
  samples: string[];
  notes: string[];
};
const blanks: [string, string][] = [
  ['nullValueCount', 'have no value'],
  ['emptyTextCount', 'hold empty text'],
  ['unreadContentCount', 'hold something nobody has read'],
  ['missingFieldCount', 'don’t have this column'],
  ['unplaceableDateCount', 'hold a date that can’t be read'],
];

function shareWords(filled: bigint, total: bigint): string {
  if (filled === 0n) return 'None';
  if (filled === total) return '100%';
  const tenths = Math.min(999, Number((filled * 2000n + total) / (total * 2n)));
  return tenths < 10 ? 'Under 1%' : `${tenths % 10 ? (tenths / 10).toFixed(1) : tenths / 10}%`;
}

function fillOf(name: string, counts: Record<string, unknown>, label: string): Fill | undefined {
  const [filled, total] = [whole(counts.placedRows), whole(counts.totalRows)];
  if (filled === undefined || !total || filled > total) return undefined;
  return {
    name,
    label,
    filled: said(filled),
    total: said(total),
    share: Number((filled * 10000n) / total) / 100,
    words: shareWords(filled, total),
    why: blanks.flatMap(([key, says]) => {
      const number = whole(counts[key]);
      return number ? [`${said(number)} ${says}`] : [];
    }),
  };
}

const list = (value: unknown) =>
  Array.isArray(value) ? value.map(text).filter((item) => item) : [];

export function fillsOf(
  snapshot: CatalogSnapshot,
  columns: Column[],
  version?: CatalogVersion,
): Fills | undefined {
  if (!version) return undefined;
  const all = kept(snapshot, 'availabilitySummaries');
  const summary = objectOf(
    Array.isArray(all)
      ? all.find((item) =>
          [objectOf(item).versionId, objectOf(item).sourceVersion].includes(version.id),
        )
      : objectOf(all)[version.id],
  );
  const labels = new Map(columns.map((column) => [column.name, column.label]));
  const labelOf = (name: string) => labels.get(name) ?? columnWords(name);
  const measured = new Map<string, Fill>();
  const fields = Object.entries(objectOf(summary.fieldAvailability));
  const dates = Object.values(objectOf(summary.dateAvailability)).map(objectOf);
  for (const [key, value] of [
    ...dates.map((date) => ['', { ...date, fieldName: date.dateField }] as const),
    ...fields,
  ]) {
    const counts = objectOf(value);
    const name = text(counts.fieldName) || key;
    const fill = name
      ? fillOf(name, { totalRows: summary.totalRows, ...counts }, labelOf(name))
      : undefined;
    if (fill) measured.set(name, fill);
  }
  if (!measured.size) return undefined;
  const fills = [...measured.values()];
  const seen = text(summary.observationTime);
  return {
    some: fills.filter((fill) => fill.filled !== fill.total).sort((a, b) => a.share - b.share),
    full: fills.filter((fill) => fill.filled === fill.total).length,
    unmeasured: columns.flatMap(({ name, label }) => (measured.has(name) ? [] : [label])),
    ...(seen ? { measured: dayWords(seen) } : {}),
    spreads: dates.flatMap((date) => {
      const buckets = Object.entries(objectOf(date.buckets)).flatMap(([name, value]) => {
        const number = whole(value);
        return number === undefined ? [] : [[name, said(number)] as [string, string]];
      });
      return buckets.length
        ? [
            {
              label: labelOf(text(date.dateField)),
              by: words(text(date.granularity)) || 'group',
              overlap: date.overlapping === true,
              buckets,
            },
          ]
        : [];
    }),
    samples: list(summary.sampleMissingKeys),
    notes: [...list(summary.notes), ...dates.flatMap((date) => list(date.notes))],
  };
}
