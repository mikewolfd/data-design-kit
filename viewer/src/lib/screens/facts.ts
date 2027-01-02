/**
 * The facts every table is judged by: where it came from, when it was updated, what it covers,
 * what it leaves out and the terms of use. They are worked out once, so the dataset page, the Sources
 * page, the citation, copied code and the text for assistants all say the same. A fact the publisher
 * left blank is said to be blank. Nothing is read out of a publisher's prose.
 */
import type { CatalogDataset, CatalogSnapshot, CatalogVersion } from '../../domain/types';
import {
  publisherAttribution,
  publisherMetadata,
  type PublisherDatasetMetadata,
  type PublisherDefaults,
} from '../../features/publisher-metadata';
import { isWithheldDataset } from '../dataset-products';
import { safeLink } from '../display';
import { builtFromOf } from './built';
import { columnsOf, dayWords, plainTitle } from './names';
import { sortWords } from './plainly';

export type FactLine = {
  title: string;
  url?: string;
  says?: string;
  /** Written for computers, so a page folds it away. */
  technical?: boolean;
  /** Named as publishing the data, with no other role given. Text for assistants says so; a page needs no label. */
  named?: boolean;
  /** Only says that something isn't stated. */
  blank?: boolean;
};
export type Fact = {
  name: string;
  /** The publisher filled this in. When it is false, a line says that it is blank. */
  stated: boolean;
  /** What is blank, as a page lists it after "Not filled in". Pages put every blank fact in one such line. */
  blank: string;
  lines: FactLine[];
};
export type TableFacts = {
  /** `short` is a sentence without its full stop, for the top of a page. */
  source: Fact & { short: string };
  updated: Fact & { short: string };
  covers: Fact;
  leavesOut: Fact;
  terms: Fact;
  /** What the publisher wrote about the data, in full. It can hold facts that have no place of their own. */
  note: string[];
  /** Who the catalog names as publishing the data. */
  makers: FactLine[];
  /** The same selected lists for Sources and structured catalog answers. */
  attribution: PublisherDefaults;
};

export const listOf = (facts: TableFacts): Fact[] => [
  facts.source,
  facts.updated,
  facts.covers,
  facts.leavesOut,
  facts.terms,
];

const unticked = (line: string) => line.replaceAll('`', '');
const joined = (names: string[], most = 2): string => {
  const shown = names.slice(0, most);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
  return shown.length < 2
    ? (shown[0] ?? '')
    : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
};
const line = (title: string, url?: string, says?: string): FactLine => {
  const href = url && safeLink(url);
  return { title, ...(href ? { url: href } : {}), ...(says ? { says } : {}) };
};
const unsaid = (title: string): FactLine => ({ title, blank: true });
const once = (lines: FactLine[]) =>
  lines.filter(
    (item, at) =>
      lines.findIndex(
        (other) => other.title === item.title && other.url === item.url && other.says === item.says,
      ) === at,
  );

/* Dates mean different things, so each keeps its own name wherever it is shown. */
export const versionDateNames = {
  sourceUpdatedAt: 'Source updated',
  publishedAt: 'Published',
  retrievedAt: 'Taken from the source',
} as const;

export function versionDate(version: CatalogVersion): string | undefined {
  for (const key of ['sourceUpdatedAt', 'publishedAt', 'retrievedAt'] as const) {
    const on = version.dates?.[key];
    if (on) return `${versionDateNames[key]} ${dayWords(on)}`;
  }
  return undefined;
}

function updatedOf(
  snapshot: CatalogSnapshot,
  version: CatalogVersion | undefined,
  metadata: PublisherDatasetMetadata[],
  live: boolean,
): TableFacts['updated'] {
  /* What is said about one version beats what is said about the dataset. */
  const given = (kind: string) =>
    metadata.flatMap((item) => item.dates ?? []).findLast((date) => date.kind === kind)?.value;
  const dated = (
    [
      ['Source updated', version?.dates?.sourceUpdatedAt],
      ['Data updated', given('dataUpdated')],
      ['Published by the source', given('sourcePublished')],
      ['Taken from the source', version?.dates?.retrievedAt ?? given('retrieved')],
    ] as const
  ).flatMap(([label, on]) => (on ? [`${label} ${dayWords(on)}`] : []));
  const listed = (snapshot.catalog.releases ?? [])
    .filter((release) => version && release.members.includes(version.id))
    .flatMap(({ id }) =>
      (snapshot.catalog.selections ?? []).filter(({ release }) => release === id),
    )
    .map(({ observedAt }) => observedAt)
    .sort()
    .at(-1);
  /* The day the files went out says nothing about how fresh the rows in them are. */
  const published = version?.dates?.publishedAt;
  const next = given('nextExpectedUpdate');
  return {
    name: 'Last updated',
    blank: 'last update',
    stated: dated.length > 0,
    short:
      dated[0] ??
      (published
        ? `Files published ${dayWords(published)}`
        : listed
          ? `Listed in the catalog ${dayWords(listed)}`
          : 'Last update not stated'),
    lines: [
      ...(dated.length
        ? dated.map((says) => line(says))
        : [
            unsaid('The catalog has no entry for this'),
            ...(published
              ? [
                  line(
                    `These files were published on ${dayWords(published)}. The data in them may be older`,
                  ),
                ]
              : listed
                ? [
                    line(
                      `The publisher listed ${live ? 'this address' : 'this copy'} on ${dayWords(listed)}. ${live ? 'The rows may have changed since' : 'The data in it may be older'}`,
                    ),
                  ]
                : []),
          ]),
      ...(next ? [line(`Next update expected ${dayWords(next)}`)] : []),
    ],
  };
}

function sourceOf(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  version: CatalogVersion | undefined,
  makers: FactLine[],
): TableFacts['source'] {
  const { catalog } = snapshot;
  const open = catalog.datasets.filter((item) => !isWithheldDataset(item));
  const aliases = new Map(
    open.flatMap((item) => [
      [item.alias, item.alias],
      [item.id, item.alias],
    ]),
  );
  const inputs = builtFromOf(snapshot, aliases).get(dataset.alias) ?? new Set<string>();
  const built = open
    .filter((item) => inputs.has(item.alias))
    .map((item) => `“${plainTitle(snapshot, item).title}”`);
  const taken = (catalog.sources ?? [])
    .filter(({ id }) => version?.sources.includes(id))
    .map(({ id, scope }) => scope || id);
  const original = originalOf(dataset);
  const named = makers.length > 0 || taken.length > 0 || original !== undefined;
  const blank = 'The catalog has no entry for the original source';
  return {
    name: 'Where it came from',
    blank: 'original source',
    stated: named || built.length > 0,
    short: makers.length
      ? `Source: ${joined(makers.map(({ title }) => title))}`
      : built.length
        ? `Built from ${joined(built)}`
        : taken.length
          ? `Taken from ${taken.length === 1 ? taken[0] : `${taken.length} sources`}`
          : original
            ? `The original is at ${new URL(original).hostname}`
            : 'Original source not named',
    lines: [
      ...makers.map((item) => ({ ...item, ...(item.says ? {} : { named: true }) })),
      ...taken.slice(0, 3).map((item) => line(`Taken from: ${item}`)),
      ...(taken.length > 3
        ? [line(`And ${taken.length - 3} more sources, on the Sources page`)]
        : []),
      ...(built.length ? [line(`Built from other data in this catalog: ${joined(built, 5)}`)] : []),
      ...(original ? [line(`The original is at ${new URL(original).hostname}`, original)] : []),
      ...(named ? [] : [unsaid(blank)]),
    ],
  };
}

export function originalOf(dataset: CatalogDataset): string | undefined {
  return dataset.contract?.canonicalUrls?.map(safeLink).find((url) => url !== undefined);
}

export function factsOf(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  about: {
    version?: CatalogVersion;
    /** From the widest to the narrowest: the dataset, its version, then the file. */
    metadata: PublisherDatasetMetadata[];
    /** How much there is, already in words. */
    size?: string;
    /** The rows are read from the publisher each time. */
    live: boolean;
    limits?: string;
    note: (string | undefined)[];
    /** One sentence on recorded gaps. */
    missing?: string;
  },
): TableFacts {
  const { version, metadata, size } = about;
  const publisher = snapshot.title;
  const attribution = publisherAttribution(publisherMetadata(snapshot).defaults, metadata);
  const makers = once([
    ...(attribution.publishers ?? []).map(({ name, url }) => line(name, url)),
    ...metadata.flatMap((item) =>
      (item.declaredPublishers ?? []).map(({ name, url, note }) => line(name, url, note)),
    ),
  ]);
  const bound = (value: string | number | { $number: string }) =>
    String(typeof value === 'object' ? value.$number : value);

  const covers: string[] = [];
  for (const { coverage, coverageStatement } of metadata) {
    if (coverageStatement) covers.push(coverageStatement);
    const { start, end } = coverage?.period ?? {};
    if (start || end)
      covers.push(
        start && end
          ? `From ${dayWords(start)} to ${dayWords(end)}.`
          : start
            ? `From ${dayWords(start)}. No end date is stated.`
            : `Up to ${dayWords(end!)}. No start date is stated.`,
      );
    for (const said of [coverage?.geography, coverage?.population, coverage?.inclusion])
      if (said) covers.push(said);
  }
  /* Only a true range says what the data covers. A sample's ends say less, and a window marks partial coverage. */
  for (const item of version?.coverage ?? [])
    if (item.bounds && !['not_a_range', 'empty'].includes(item.kind ?? '')) {
      const label = columnsOf([{ name: item.bounds.field }])[0]!.label;
      covers.push(
        item.kind === 'window'
          ? `Covers part of the record (${label.toLowerCase()} from ${bound(item.bounds.min)} to ${bound(item.bounds.max)}).`
          : `${item.kind === 'sampled' ? `In the sample, ${label.toLowerCase()}` : label} runs from ${bound(item.bounds.min)} to ${bound(item.bounds.max)}.`,
      );
    }
  const leavesOut = [
    ...metadata.flatMap((item) => (item.coverage?.exclusions ? [item.coverage.exclusions] : [])),
    ...(about.limits ? [about.limits] : []),
    ...metadata.flatMap((item) =>
      (item.unknowns ?? []).map(({ fact, reason }) =>
        reason ? `${fact}: ${reason}` : `${fact}: not stated`,
      ),
    ),
    ...(about.missing ? [about.missing] : []),
  ];
  const terms = {
    data: 'for the data',
    portalText: 'for the descriptions',
    derivedView: 'for derived tables',
  };
  const termLines = once(
    (attribution.terms ?? []).map(({ label, scope, url }) => line(label, url, terms[scope])),
  );
  /* Sentences for people and for computers part ways here, so that a page can fold the second kind. */
  const said = (lines: string[], warning = false) =>
    [...new Set(lines.map(unticked))].flatMap((text) => {
      const { people, computers } = sortWords(text, { warning });
      return [
        ...(people ? [line(computers ? people : text)] : []),
        ...(computers ? [{ ...line(people ? computers : text), technical: true }] : []),
      ];
    });
  return {
    attribution,
    source: sourceOf(snapshot, dataset, version, makers),
    updated: updatedOf(snapshot, version, metadata, about.live),
    covers: {
      name: 'What it covers',
      blank: 'dates or places covered',
      stated: covers.length > 0,
      lines: [
        ...(size ? [line(size)] : []),
        ...(covers.length
          ? said(covers)
          : [unsaid('The catalog has no entry for dates or places')]),
      ],
    },
    leavesOut: {
      name: 'What it leaves out',
      blank: 'what is left out',
      stated: leavesOut.length > 0,
      lines: leavesOut.length
        ? said(leavesOut, true)
        : [unsaid('The catalog has no entry for this. Something may still be missing')],
    },
    terms: {
      name: 'Terms of use',
      blank: 'terms of use',
      stated: termLines.length > 0,
      lines: termLines.length
        ? termLines
        : [
            unsaid(
              `The catalog has no entry for this. Ask ${publisher} before you republish the data`,
            ),
          ],
    },
    note: [...new Set(about.note.flatMap((item) => (item?.trim() ? [unticked(item.trim())] : [])))],
    makers,
  };
}

const ended = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);
/** One line of a fact as a sentence, with its address when it has one. */
export const lineText = ({ title, url, says = '', named }: FactLine) =>
  lineWords(title, url, says || (named ? 'named as a source' : ''));
const lineWords = (title: string, url: string | undefined, says: string) =>
  `${ended(says ? `${title.replace(/\.$/, '')} (${says.replace(/\.$/, '')})` : title)}${url ? ` ${url}` : ''}`;

/** The facts as plain text, one block for each, for an assistant to read. */
export const factsText = (facts: TableFacts): string[] => [
  ...listOf(facts).map(
    ({ name, lines }) =>
      `${name}:\n${lines.map((item) => `- ${lineText(item).replace(/\s+/g, ' ')}`).join('\n')}`,
  ),
  ...(facts.note.length
    ? [
        `The publisher’s own note:\n${facts.note.map((item) => `- ${item.replace(/\s+/g, ' ')}`).join('\n')}`,
      ]
    : []),
];
