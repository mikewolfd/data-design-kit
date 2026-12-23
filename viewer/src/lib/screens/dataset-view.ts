/** Everything a dataset's screens say, worked out once from the catalog and sent as plain values. */
import { exactToIntegralBigInt } from '../../domain/exact';
import type {
  CatalogCheck,
  CatalogDataset,
  CatalogRepresentation,
  CatalogSnapshot,
  CatalogVersion,
  ReadRequest,
} from '../../domain/types';
import { contextScopes } from '../../features/dataset-context/scope';
import { datasetIntroduction, formatLabel, isRecordResource, recordAccess } from '../content';
import { resourceRecordAccess } from '../resource-access';
import { resolveCatalogSeries } from '../dataset-series';
import { objectOf, releaseFor, safeLink, selectedVersion, versionsOf } from '../display';
import {
  columnsOf,
  count,
  dayWords,
  firstSentence,
  plainTitle,
  sizeWords,
  type Column,
  type PlainTitle,
} from './names';
import { isWithheldDataset } from '../dataset-products';
import { codesOf } from './codes';
import { fillsOf, gapsOf, gapWarning, type Fills, type Gap } from './gaps';
import { screenHref, type Place } from './links';
import { filesOf } from './open-files';

export type Asked = {
  catalog: string;
  dataset: string;
  version?: string;
  resource?: string;
  release?: string;
  snapshot?: string;
};
export type Choice = { id: string; label: string };
export type Download = { url: string; says: string };
export type CheckLine = {
  says: string;
  status: CatalogCheck['status'];
  reason?: string;
  rule: string;
  evaluator: string;
  record?: string;
  /** The exact record, when this site can open it. */
  full?: CatalogCheck['record'];
};
export type SourceLine = { title: string; url?: string; says?: string };
export type Exact = { name: string; value: string };

export type DatasetView = PlainTitle & {
  place: Place;
  key: string;
  publisher: string;
  example?: string;
  lead?: string;
  row?: string;
  about?: string;
  usage?: string;
  otherNames: string[];
  columns: Column[];
  /** The columns that name one row, when the publisher states them. */
  keys: string[];
  /** The public copy leaves some definitions out. */
  partial: boolean;
  versions: Choice[];
  version?: string;
  /** A version was asked for that this catalog does not list. */
  lostVersion: boolean;
  /** The publisher has not said which version is current, so the first one is shown. */
  guessedVersion: boolean;
  /** The link was made for another copy of the catalog. */
  otherCopy: boolean;
  editions: { key: string; label: string; here: boolean }[];
  resources: Choice[];
  resource?: string;
  read?: ReadRequest;
  structured: boolean;
  /** Small enough to be sorted while someone waits. */
  sortable: boolean;
  /** Links from one row to matching rows elsewhere can be followed. */
  follows: boolean;
  noRows: string;
  rows?: string;
  covers: string[];
  leavesOut: string[];
  before: { says: string; more?: string; href?: string; go?: string }[];
  /** Who made the values and what the dataset is for, in the catalog's own words. */
  made: { origin?: string; role?: string };
  /** The catalog says there are no rows in it. */
  empty: boolean;
  updated?: string;
  downloads: Download[];
  canQuery: boolean;
  canSearchText: boolean;
  /** An address that opens exactly this copy. */
  link: string;
  citation: string;
  citationIsOurs: boolean;
  /** No publisher is named, so our citation can credit only the catalog. */
  citesCatalogOnly: boolean;
  original?: string;
};

export function findDataset(snapshot: CatalogSnapshot, name: string): CatalogDataset | undefined {
  return snapshot.catalog.datasets.find(
    (item) => (item.alias === name || item.id === name) && !isWithheldDataset(item),
  );
}

function keysOf(snapshot: CatalogSnapshot, dataset: CatalogDataset): string[] {
  for (const identity of snapshot.catalog.identities) {
    if (identity.kind !== 'key' || ![dataset.id, dataset.alias].includes(identity.dataset))
      continue;
    const names = identity.fields.flatMap(({ path, virtual }) =>
      !virtual && path.length === 1 && 'field' in path[0]! ? [path[0].field] : [],
    );
    if (names.length && names.length === identity.fields.length) return names;
  }
  return [];
}

function chosenVersion(snapshot: CatalogSnapshot, dataset: CatalogDataset, asked?: string) {
  const versions = versionsOf(snapshot, dataset);
  const wanted = asked ? versions.find((item) => item.id === asked) : undefined;
  if (asked) return { versions, version: wanted, lost: !wanted, guessed: false };
  const selected = selectedVersion(snapshot, dataset);
  return {
    versions,
    version: selected ?? versions[0],
    lost: false,
    guessed: !selected && versions.length > 1,
  };
}

/** Positions name a place in the publisher's list, never which copy is newer. */
function versionLabel(version: CatalogVersion, at: number, total: number): string {
  const made = version.dates?.publishedAt ?? version.dates?.sourceUpdatedAt;
  return `${total > 1 ? `Version ${at + 1} of ${total}` : 'The only version'}${made ? `, ${dayWords(made)}` : ''}`;
}

function rowTotal(
  version: CatalogVersion | undefined,
  resource: CatalogRepresentation | undefined,
): string | undefined {
  const observed = version?.coverage?.find(
    (item) => /^(rows?|records?)$/i.test(item.unit) && (!item.stage || item.stage === 'published'),
  )?.observed;
  const total = resource?.rowCount ?? exactToIntegralBigInt(observed);
  return total === undefined ? undefined : total.toLocaleString('en-US');
}

/** More rows or files than this take too long to sort for a page that is opening. */
const mostSorted = { rows: 100_000, files: 8 };

const unavailableRows: Record<string, string> = {
  no_versions: 'This catalog describes the data but lists no copy of it to open.',
  not_connected: 'This site has a description of this data, but can’t open its rows.',
  withheld: 'The publisher keeps the location of these rows private.',
  unavailable: 'The catalog says this version can no longer be opened.',
  unknown: 'The catalog does not say whether this version can be opened.',
  choose_version: 'Choose a version to see its rows.',
};

export function datasetView(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  asked: Asked,
  origin: string,
): DatasetView {
  const names = plainTitle(snapshot, dataset);
  const intro = datasetIntroduction(snapshot, dataset);
  const { versions, version, lost, guessed } = chosenVersion(snapshot, dataset, asked.version);
  const listed = version
    ? snapshot.catalog.representations.filter((item) => item.version === version.id)
    : [];
  const readable = version
    ? listed.filter(
        (item) => resourceRecordAccess(snapshot, dataset, version, item) === 'available',
      )
    : [];
  const resource =
    listed.find((item) => item.id === asked.resource) ??
    readable[0] ??
    listed.find((item) => isRecordResource(snapshot, item)) ??
    listed[0];
  const release = asked.release || releaseFor(snapshot, version?.id)?.id;
  const { scopes } = contextScopes({
    snapshot,
    dataset,
    ...(version ? { version } : {}),
    ...(resource ? { representation: resource } : {}),
  });
  const metadata = scopes.flatMap((scope) => (scope.metadata ? [scope.metadata] : []));
  const lead = firstSentence(intro.rowMeaning ?? '') || firstSentence(intro.purpose ?? '');
  const fields = snapshot.definitions?.[dataset.alias]?.properties;
  const codes = codesOf(
    fields,
    metadata.flatMap((item) => ('documentedValues' in item ? (item.documentedValues ?? []) : [])),
  );
  const columns = columnsOf(fields).map((column) => {
    const lists = codes.get(column.name);
    return lists ? { ...column, codes: lists } : column;
  });
  const rows = rowTotal(version, resource);
  const canRead = version && resource && readable.includes(resource);
  const kinds = new Set((version?.coverage ?? []).map((item) => item.kind));
  const empty =
    kinds.has('empty') ||
    rows === '0' ||
    [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])].includes('coverage:empty');
  const access = recordAccess(snapshot, dataset, version);

  const covers: string[] = [];
  const bound = (value: string | number | { $number: string }) =>
    String(typeof value === 'object' ? value.$number : value);
  const unticked = (line: string) => line.replaceAll('`', '');
  const size = [
    rows && `${rows} ${rows === '1' ? 'row' : 'rows'}`,
    columns.length > 0 && `${count(columns.length, 'column')}`,
  ].filter(Boolean);
  if (size.length) covers.push(`${size.join(', ')}.`);
  for (const { coverage, coverageStatement } of metadata.map((item) => ({
    coverage: item.coverage,
    coverageStatement: 'coverageStatement' in item ? item.coverageStatement : undefined,
  }))) {
    if (coverageStatement) covers.push(coverageStatement);
    if (coverage?.period?.start || coverage?.period?.end)
      covers.push(
        coverage.period.start && coverage.period.end
          ? `From ${dayWords(coverage.period.start)} to ${dayWords(coverage.period.end)}.`
          : coverage.period.start
            ? `From ${dayWords(coverage.period.start)}. No end date is stated.`
            : `Up to ${dayWords(coverage.period.end!)}. No start date is stated.`,
      );
    for (const said of [coverage?.geography, coverage?.population, coverage?.inclusion])
      if (said) covers.push(said);
  }
  /* Only a true range says what the data covers. A sample's ends, or a chosen period's, say less. */
  for (const item of version?.coverage ?? [])
    if (item.bounds && !['not_a_range', 'empty', 'window'].includes(item.kind ?? '')) {
      const label = columnsOf([{ name: item.bounds.field }])[0]!.label;
      covers.push(
        `${item.kind === 'sampled' ? `In the sample, ${label.toLowerCase()}` : label} runs from ${bound(item.bounds.min)} to ${bound(item.bounds.max)}.`,
      );
    }
  const leavesOut = [
    ...metadata.flatMap((item) => (item.coverage?.exclusions ? [item.coverage.exclusions] : [])),
    ...(intro.coverageNote ? [intro.coverageNote] : []),
    ...metadata.flatMap((item) =>
      (item.unknowns ?? []).map(({ fact, reason }) =>
        reason ? `${fact}: ${reason}` : `${fact}: not stated`,
      ),
    ),
  ];
  const context = dataset.context ?? dataset.contract?.context;
  const period = version?.coverage?.find((item) => item.kind === 'window')?.bounds;
  const status = dataset.status?.trim();
  /* What the catalog itself says about this copy. Each could change what a reader does with it. */
  const stated: DatasetView['before'] = [
    ...(status && status !== 'active'
      ? [
          {
            says: `The publisher marks this dataset “${status}”.`,
            ...(['deprecated', 'retired'].includes(status)
              ? {
                  href: `/find?${new URLSearchParams({ q: names.title })}`,
                  go: 'Search for a newer one',
                }
              : {}),
          },
        ]
      : []),
    ...(kinds.has('sampled')
      ? [
          {
            says: 'The catalog calls this a sample.',
            more: 'Don’t treat its totals as the whole, or a missing row as proof of nothing.',
          },
        ]
      : []),
    ...(kinds.has('window')
      ? [
          {
            says: `This covers part of the record${period ? `: ${bound(period.min)} to ${bound(period.max)}` : ''}.`,
            ...(period ? {} : { more: 'Which part isn’t stated.' }),
          },
        ]
      : []),
    ...(resource?.sourceMode === 'live_external'
      ? [
          {
            says: 'These rows can change without a new version.',
            more: 'They are read from the publisher each time. Write down the date you used them.',
          },
        ]
      : []),
  ];
  const before: { says: string; more?: string }[] = [
    ...metadata.flatMap((item) =>
      (item.cautions ?? []).map(({ summary, details }) => ({
        says: summary,
        ...(details ? { more: details } : {}),
      })),
    ),
    ...(context?.constraints ?? []).map(({ constraint }) => ({ says: constraint })),
  ];

  /* Three dates that mean different things, so the page names the one it shows. */
  const dated = (
    [
      ['Source updated', version?.dates?.sourceUpdatedAt],
      [
        'Data updated',
        metadata.flatMap((item) => item.dates ?? []).find((date) => date.kind === 'dataUpdated')
          ?.value,
      ],
      ['Published', version?.dates?.publishedAt],
    ] as const
  ).find(([, on]) => on);
  const downloads = listed.flatMap((item): Download[] => {
    const url = item.location && safeLink(item.location);
    if (
      !url ||
      item.kind !== 'file' ||
      item.availability !== 'available' ||
      version?.referenceDisclosure === 'withheld'
    )
      return [];
    return [
      {
        url,
        says: `${formatLabel(item.mediaType, item.kind)}${item.byteSize ? `, ${sizeWords(item.byteSize)}` : ''}`,
      },
    ];
  });
  const place: Place = {
    catalog: snapshot.id,
    dataset: dataset.alias,
    ...(asked.version && version ? { version: version.id } : {}),
    ...(asked.resource && resource ? { resource: resource.id } : {}),
    ...(asked.release ? { release: asked.release } : {}),
  };
  const given = metadata
    .map((item) => item.citation)
    .filter((item) => item !== undefined)
    .at(-1);
  const makers = [
    ...new Set(metadata.flatMap((item) => (item.publishers ?? []).map(({ name }) => name))),
  ];
  const exactLink = new URL('/dataset', origin);
  for (const [key, value] of Object.entries({
    catalog: snapshot.id,
    dataset: dataset.alias,
    version: version?.id ?? '',
    snapshot: snapshot.identity.catalogSha256,
  }))
    if (value) exactLink.searchParams.set(key, value);
  const missing = gapWarning(gapsOf(snapshot, dataset, version).own);
  const series = resolveCatalogSeries(snapshot).seriesFor(dataset);

  return {
    ...names,
    place,
    key: `${snapshot.id}/${dataset.alias}`,
    publisher: snapshot.title,
    ...(snapshot.mode === 'fixture' || snapshot.exampleData === 'synthetic'
      ? { example: 'Example data. These rows are made up to show how the site works.' }
      : snapshot.exampleData
        ? { example: 'Example data. These rows were written by hand and are not the live records.' }
        : {}),
    ...(lead ? { lead } : {}),
    ...(intro.rowMeaning ? { row: intro.rowMeaning } : {}),
    ...(intro.purpose && intro.purpose !== lead ? { about: intro.purpose } : {}),
    ...(intro.usage ? { usage: intro.usage } : {}),
    otherNames: metadata.flatMap((item) =>
      (item.alternateNames ?? []).map(({ name, kind }) =>
        kind === 'former' ? `Formerly “${name}”` : `Also called “${name}”`,
      ),
    ),
    columns,
    keys: keysOf(snapshot, dataset),
    partial:
      snapshot.audience === 'public' &&
      objectOf(snapshot.catalog.extensions?.['urn:ddk:catalog:assembly'])
        .disclosedDefinitionPaths !== undefined,
    versions: versions.map((item, at) => ({
      id: item.id,
      label: versionLabel(item, at, versions.length),
    })),
    ...(version ? { version: version.id } : {}),
    lostVersion: lost,
    guessedVersion: guessed,
    otherCopy: Boolean(asked.snapshot && asked.snapshot !== snapshot.identity.catalogSha256),
    editions:
      series && series.members.length > 1
        ? series.members.map((member) => ({
            key: member.dataset.alias,
            label: `${String(member.edition)}${member.isLatest ? ' (latest)' : ''}`,
            here: member.dataset.id === dataset.id,
          }))
        : [],
    resources: listed.map((item, at) => ({
      id: item.id,
      label: `${formatLabel(item.mediaType, item.kind)}${listed.length > 1 ? `, file ${at + 1} of ${listed.length}` : ''}`,
    })),
    ...(resource ? { resource: resource.id } : {}),
    ...(canRead
      ? {
          read: {
            catalogId: snapshot.id,
            catalogSha256: snapshot.identity.catalogSha256,
            datasetId: dataset.id,
            versionId: version.id,
            representationId: resource.id,
            ...(release ? { releaseId: release } : {}),
          },
        }
      : {}),
    structured: snapshot.capabilities.structuredRead === true,
    sortable:
      snapshot.capabilities.structuredRead === true &&
      rows !== undefined &&
      Number(rows.replaceAll(',', '')) <= mostSorted.rows &&
      (resource?.members?.length ?? 1) <= mostSorted.files,
    follows: snapshot.capabilities.rowAction ?? snapshot.capabilities.read === true,
    noRows: lost
      ? 'This catalog does not list the version in your link.'
      : (unavailableRows[access.state === 'available' ? 'unknown' : access.state] ?? access.detail),
    ...(rows ? { rows } : {}),
    covers: covers.map(unticked),
    leavesOut: leavesOut.map(unticked),
    made: {
      ...(dataset.origin ? { origin: dataset.origin } : {}),
      ...(dataset.role ? { role: dataset.role } : {}),
    },
    empty,
    before: [
      ...stated,
      ...(missing
        ? [
            {
              ...missing,
              href: `${screenHref('sources', place)}#missing`,
              go: 'See what is missing',
            },
          ]
        : []),
      ...before.map((item) => ({
        says: unticked(item.says),
        ...(item.more ? { more: unticked(item.more) } : {}),
      })),
    ],
    ...(dated ? { updated: `${dated[0]} ${dayWords(dated[1]!)}` } : {}),
    downloads,
    canQuery: Boolean(
      canRead &&
      (snapshot.capabilities.sql ||
        snapshot.capabilities.query ||
        (snapshot.capabilities.inBrowser && resource && filesOf(snapshot, resource.id))),
    ),
    canSearchText: snapshot.capabilities.search === true,
    link: exactLink.href,
    citation: given
      ? given.text
      : `${makers.length ? makers.join(', ') : snapshot.title}. ${names.title}.${version ? ` Version ${version.id}.` : ''}${makers.length ? ` From ${snapshot.title}.` : ''} ${exactLink.href}`,
    citationIsOurs: !given,
    citesCatalogOnly: !given && !makers.length,
    ...(dataset.contract?.canonicalUrls?.map(safeLink).find(Boolean)
      ? { original: dataset.contract.canonicalUrls.map(safeLink).find(Boolean)! }
      : {}),
  };
}

export type SourcesView = {
  sources: SourceLine[];
  publishers: SourceLine[];
  terms: SourceLine[];
  help: SourceLine[];
  checks: CheckLine[];
  /** What the version's checks were run against, in the publisher's words. */
  checkedScope?: string;
  /** The last recorded build that made this version. */
  built?: { on: string; ended: boolean; inputs: string; functions: string[] };
  /** The groups that list this dataset as something they offer, and what they list as inputs. */
  groups: { name?: string; size: number; inputs: number }[];
  gaps: { own: Gap[]; others: Gap[] };
  fills?: Fills;
  exact: Exact[];
};

export function sourcesView(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  view: DatasetView,
): SourcesView {
  const version = view.version
    ? snapshot.catalog.versions.find((item) => item.id === view.version)
    : undefined;
  const resource = view.resource
    ? snapshot.catalog.representations.find((item) => item.id === view.resource)
    : undefined;
  const { scopes } = contextScopes({
    snapshot,
    dataset,
    ...(version ? { version } : {}),
    ...(resource ? { representation: resource } : {}),
  });
  const metadata = scopes.flatMap((scope) => (scope.metadata ? [scope.metadata] : []));
  const own = scopes[0]!.metadata;
  const line = (title: string, url?: string, says?: string): SourceLine => {
    const href = url && safeLink(url);
    return { title, ...(href ? { url: href } : {}), ...(says ? { says } : {}) };
  };
  const once = (lines: SourceLine[]) =>
    lines.filter(
      (item, at) =>
        lines.findIndex((other) => other.title === item.title && other.url === item.url) === at,
    );
  const outcome: Record<string, string> = {
    retained: 'The publisher kept a copy of it',
    empty: 'It opened and held no records',
    confirmed_absent: 'The publisher recorded that the source has no such file',
    failed: 'It couldn’t be collected, so records may be missing here',
    unknown: 'Nothing says whether it was collected',
  };
  const subjects = new Set([version?.id, resource?.id].filter(Boolean));
  const run = version
    ? snapshot.catalog.runs
        .filter((item) => item.outputs.includes(version.id))
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0]
    : undefined;
  const definition = dataset.definition;
  const terms: Record<string, string> = {
    data: 'For the data',
    portalText: 'For the descriptions',
    derivedView: 'For derived tables',
  };
  const fills = fillsOf(snapshot, view.columns, version);
  const facts: [string, string | undefined][] = [
    ['Dataset name', dataset.id],
    ['Short name', dataset.alias],
    ['Full supplied title', view.titleNote || view.madeFrom ? dataset.title : undefined],
    ['Definition version', definition.version],
    ['Definition fingerprint', definition.source.sha256],
    ['Data version', version?.id],
    ['Data fingerprint', fingerprint(version)],
    ['Catalog', snapshot.catalog.id],
    ['Catalog fingerprint', snapshot.identity.catalogSha256],
    ...(run?.functions ?? []).map(({ name, version: is, sha256 }): [string, string] => [
      `Function ${name} ${is}`,
      sha256,
    ]),
  ];
  return {
    sources: snapshot.catalog.sources
      .filter(({ id }) => version?.sources.includes(id))
      .map((source) =>
        line(
          source.scope || source.id,
          undefined,
          outcome[source.outcome] ?? `The catalog’s word for how it went is “${source.outcome}”`,
        ),
      ),
    publishers: once([
      ...metadata.flatMap((item) =>
        (item.publishers ?? []).map(({ name, url }) => line(name, url)),
      ),
      ...(own?.declaredPublishers ?? []).map(({ name, url, note }) => line(name, url, note)),
      ...(own?.intendedSourceFamilies ?? []).map((name) =>
        line(name, undefined, 'Intended source'),
      ),
    ]),
    terms: once(
      metadata.flatMap((item) =>
        (item.terms ?? []).map(({ label, scope, url }) => line(label, url, terms[scope])),
      ),
    ),
    help: once(
      metadata.flatMap((item) =>
        (item.support ?? []).map(({ label, url }) =>
          url.startsWith('mailto:') ? { title: label, url } : line(label, url),
        ),
      ),
    ),
    checks: snapshot.catalog.checks
      .filter((check) => subjects.has(check.subject))
      .map((check) => ({
        says: check.scope,
        status: check.status,
        ...(check.reason ? { reason: check.reason } : {}),
        rule: `${check.rule.id} ${check.rule.version}`,
        evaluator: `${check.evaluator.id} ${check.evaluator.version}`,
        ...(check.record && safeLink(check.record.uri)
          ? { record: safeLink(check.record.uri)! }
          : {}),
        ...(check.record && snapshot.capabilities.evidence ? { full: check.record } : {}),
      })),
    ...(version?.scope ? { checkedScope: version.scope } : {}),
    ...(run
      ? {
          built: {
            on: dayWords(typeof run.endedAt === 'string' ? run.endedAt : run.observedAt),
            ended: run.outcome === 'succeeded',
            inputs: run.inputCoverage.status,
            functions: (run.functions ?? []).map(({ name, version: is }) => `${name} ${is}`),
          },
        }
      : {}),
    groups: groupsOf(snapshot, dataset),
    gaps: gapsOf(snapshot, dataset, version),
    ...(fills ? { fills } : {}),
    exact: facts.flatMap(([name, value]) => (value ? [{ name, value }] : [])),
  };
}

/** Products are lists. They don't say which input was used for which output. */
function groupsOf(snapshot: CatalogSnapshot, dataset: CatalogDataset): SourcesView['groups'] {
  const names = [dataset.id, dataset.alias];
  return snapshot.catalog.products.flatMap(({ name, ports }) => {
    const out = ports.filter((port) => port.direction === 'output').map((port) => port.dataset);
    const inputs = new Set(
      ports.filter((port) => port.direction === 'input').map((port) => port.dataset),
    );
    for (const own of names) inputs.delete(own);
    if (!inputs.size || !out.some((item) => names.includes(item))) return [];
    return [
      {
        ...(name?.trim() ? { name: name.trim() } : {}),
        size: new Set(out).size,
        inputs: inputs.size,
      },
    ];
  });
}

function fingerprint(version?: CatalogVersion): string | undefined {
  if (!version || version.referenceDisclosure === 'withheld') return undefined;
  const value = objectOf(version.reference?.value);
  return typeof value.sha256 === 'string' ? value.sha256 : undefined;
}
