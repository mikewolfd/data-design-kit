/** Everything a dataset's screens say, worked out once from the catalog and sent as plain values. */
import type {
  CatalogCheck,
  CatalogDataset,
  CatalogRepresentation,
  CatalogSnapshot,
  CatalogVersion,
  FieldPath,
  ReadRequest,
} from '../../domain/types';
import { contextScopes } from '../../features/dataset-context/scope';
import { datasetIntroduction, formatLabel, isRecordResource, recordAccess } from '../content';
import { resourceRecordAccess } from '../resource-access';
import { resolveCatalogSeries } from '../dataset-series';
import { objectOf, releaseFor, safeLink, selectedVersion, versionsOf } from '../display';
import {
  columnsOf,
  columnWords,
  count,
  dayWords,
  firstSentence,
  plainTitle,
  sizeWords,
  type Column,
  type PlainTitle,
} from './names';
import { matchesCatalogPin } from '../catalog-pin';
import { isLinking } from '../linking';
import { isWithheldDataset } from '../dataset-products';
import { codesOf } from './codes';
import { fillsOf, gapsOf, gapWarning, type Fills, type Gap } from './gaps';
import { keyOf, screenHref, type Place } from './links';
import { representationFiles } from '../representation-files';
import { isSha256 } from './hashes';
import { filesOf } from './open-files';
import { forComputers, openingOf, sortWords } from './plainly';
import { rowTotal } from './size';
import { factsOf, originalOf, versionDate, type FactLine, type TableFacts } from './facts';
import {
  displayCatalogLabel,
  displayCitationText,
  displayPublicDataUrl,
} from './brand-labels';
import type { ViewerDisplayOverrides } from '../theme';

export type Asked = {
  catalog: string;
  dataset: string;
  version?: string;
  resource?: string;
  release?: string;
  snapshot?: string;
};
export type Choice = { id: string; label: string };
export type Download = { url: string; says: string; sha256?: string };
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
export type SourceLine = FactLine;
export type Exact = { name: string; value: string };

export type DatasetView = PlainTitle & {
  place: Place;
  key: string;
  publisher: string;
  example?: string;
  lead?: string;
  /** What the data is, in the publisher's sentences for people, short enough for the top of a page. */
  about?: string;
  row?: string;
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
  /** Small enough for the rows that match a search to be sorted while someone waits. */
  sortsFound: boolean;
  /** Small enough for someone to sort all of it by a column of their choice. */
  sortsAll: boolean;
  /** What a table marked as a linking table joins, one line for each column that leads somewhere. */
  joins?: JoinEnd[];
  /** The table that each column leads to, where the publisher states the link and this site has the table. */
  leads: Record<string, { title: string; key: string }>;
  /** Links from one row to matching rows elsewhere can be followed. */
  follows: boolean;
  noRows: string;
  rows?: string;
  /** The facts every page and text about this dataset shows. */
  facts: TableFacts;
  before: {
    says: string;
    more?: string;
    href?: string;
    go?: string;
    /** Written for computers, so a page folds it away. */
    technical?: boolean;
  }[];
  /** Who made the values and what the dataset is for, in the catalog's own words. */
  made: { origin?: string; role?: string };
  /** The catalog says there are no rows in it. */
  empty: boolean;
  downloads: Download[];
  /** Version or catalog SHA-256 fallback when individual download files omit a per-file hash. */
  fingerprint?: string;
  /** Whether a browser can open the files behind these rows, so it can make a spreadsheet of all of them. */
  opens: boolean;
  /** The Parquet files behind these rows, where anyone can open every one of them. */
  files?: { urls: string[]; bytes?: number; resource: string };
  canQuery: boolean;
  canSearchText: boolean;
  /** An address that opens exactly this copy. */
  link: string;
  /** The short address of this page, which people can read and quote. */
  page: string;
  /** How many rows and columns there are, where the catalog says. */
  size?: string;
  citation: string;
  /** The publisher's own citation, where it is written around file names or fingerprints. */
  exactCitation?: string;
  /** Whose words the citation is in, and what it leaves out. */
  citationNote: string;
  original?: string;
};

export type JoinEnd = { columns: string[]; title: string; key?: string };

/** The tables a linking table's stated links lead to. One in another catalog goes by its stored name here. */
function joinEnds(snapshot: CatalogSnapshot, dataset: CatalogDataset): JoinEnd[] {
  const { catalog } = snapshot;
  const starts = (name: string) => name === dataset.alias || name === dataset.id;
  const columnsIn = (paths: FieldPath[]) =>
    paths.map((path) => path.flatMap((step) => ('field' in step ? [step.field] : [])).join('.'));
  const ends = catalog.relationships.flatMap(({ source, target }): JoinEnd[] => {
    if (!starts(source.dataset) || !target.dataset) return [];
    const columns = columnsIn(source.paths);
    if (target.catalog) return [{ columns, title: columnWords(target.dataset) }];
    const other = findDataset(snapshot, target.dataset);
    return other
      ? [
          {
            columns,
            title: plainTitle(snapshot, other).title,
            key: keyOf(snapshot.id, other.alias),
          },
        ]
      : [];
  });
  const outside = (snapshot.federation?.links ?? [])
    /* Two catalogs can use the same table name, so the name alone doesn't say whose link it is. */
    .filter(({ source }) => matchesCatalogPin(source.pin, snapshot) && starts(source.dataset))
    .map(({ source, target }) => ({
      columns: columnsIn(source.paths),
      title: columnWords(target.dataset),
      key: keyOf(target.pin.registration, target.dataset),
    }));
  const seen = new Set<string>();
  /* This catalog's own table says best what a column leads to. */
  return [...ends.filter(({ key }) => key), ...outside, ...ends.filter(({ key }) => !key)].filter(
    ({ columns }) => !seen.has(columns.join()) && Boolean(seen.add(columns.join())),
  );
}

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

const unticked = (line: string) => line.replaceAll('`', '');

/**
 * A publisher's warning, with its sentences for computers apart from the rest. Its summary is often its details
 * cut short, and saying both repeats it.
 */
function warningOf(summary: string, details?: string): DatasetView['before'] {
  const start = unticked(summary).replace(/\s*(\.{3}|…)$/, '');
  const more = details && unticked(details);
  const [first, rest] = more?.startsWith(start) ? [more, ''] : [unticked(summary), more ?? ''];
  const says = sortWords(first, { warning: true });
  const also = sortWords(rest, { warning: true });
  const item = (one: string, other: string) =>
    one ? { says: one, ...(other ? { more: other } : {}) } : { says: other };
  return [
    ...(says.people || also.people ? [item(says.people, also.people)] : []),
    ...(says.computers || also.computers
      ? [{ ...item(says.computers, also.computers), technical: true }]
      : []),
  ];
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
  const made = versionDate(version);
  return `${total > 1 ? `Version ${at + 1} of ${total}` : 'The only version'}${made ? `. ${made}` : ''}`;
}

/** More rows, files or bytes than this take too long to sort for a page that is opening. */
const mostSorted = { rows: 100_000, files: 8, bytes: 20 * 1024 * 1024 };
/** The same for the rows that match a search, where only the searched column and the date are read in full. */
const mostSearched = { rows: 20_000_000, files: 8, bytes: 250 * 1024 * 1024 };
/**
 * The same for a whole table someone asks to sort. Only that column is read in full, and the catalog doesn't say how
 * large one column is, so the reader turns down the ones over its own limit before it reads any of them.
 */
const mostAsked = { rows: 12_000_000, files: 64, bytes: Infinity };

const bytesOf = (resource?: CatalogRepresentation): number =>
  resource?.byteSize ??
  resource?.members?.reduce((sum, { byteSize }) => sum + (byteSize ?? 0), 0) ??
  0;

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
  display?: ViewerDisplayOverrides,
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
  const about = openingOf(sortWords(unticked(intro.purpose ?? '')).people);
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
  const ends = joinEnds(snapshot, dataset);
  const canRead = version && resource && readable.includes(resource);
  const files = canRead ? filesOf(snapshot, resource.id) : undefined;
  const kinds = new Set((version?.coverage ?? []).map((item) => item.kind));
  const empty =
    kinds.has('empty') ||
    rows === '0' ||
    [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])].includes('coverage:empty');
  const access = recordAccess(snapshot, dataset, version);

  const bound = (value: string | number | { $number: string }) =>
    String(typeof value === 'object' ? value.$number : value);
  const size = [
    rows && `${rows} ${rows === '1' ? 'row' : 'rows'}`,
    columns.length > 0 && `${count(columns.length, 'column')}`,
  ].filter(Boolean);
  const context = dataset.context ?? dataset.contract?.context;
  const period = version?.coverage?.find((item) => item.kind === 'window')?.bounds;
  const status = dataset.status?.trim();
  /* What the catalog itself says about this copy. Each could change what a reader does with it. */
  const stated: DatasetView['before'] = [
    ...(status && status !== 'active'
      ? [
          {
            says: `The publisher marks this table “${status}”.`,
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
            more: 'Don’t treat its totals as the whole, or a missing row as proof that none exists.',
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
  const warned = [
    ...metadata.flatMap((item) =>
      (item.cautions ?? []).flatMap(({ summary, details }) => warningOf(summary, details)),
    ),
    ...(context?.constraints ?? []).flatMap(({ constraint }) => warningOf(constraint)),
  ];

  /* Copied code names only the first few, so the ones for people come first. */
  const before = [
    ...warned.filter(({ technical }) => !technical),
    ...warned.filter(({ technical }) => technical),
  ];

  const downloads = listed.flatMap((item): Download[] => {
    const url = item.location && safeLink(item.location);
    if (
      !url ||
      item.kind !== 'file' ||
      item.availability !== 'available' ||
      version?.referenceDisclosure === 'withheld'
    )
      return [];
    // A live URL can change. A member digest only identifies its own file.
    const matches =
      item.sourceMode === 'live_external'
        ? []
        : representationFiles(snapshot, item).filter((part) => part.path === item.location);
    const sha256 = matches.length === 1 ? matches[0]?.sha256 : undefined;
    return [
      {
        url,
        ...(isSha256(sha256) ? { sha256 } : {}),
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
  const exactCitation = given && forComputers(given.text) ? given.text : undefined;
  const exactLink = new URL('/dataset', origin);
  for (const [key, value] of Object.entries({
    catalog: snapshot.id,
    dataset: dataset.alias,
    version: version?.id ?? '',
    snapshot: snapshot.identity.catalogSha256,
  }))
    if (value) exactLink.searchParams.set(key, value);
  /* The address people quote. The one that opens exactly this copy is long, and waits on the Sources page. */
  const shortLink = new URL(
    screenHref('dataset', {
      catalog: place.catalog,
      dataset: dataset.alias,
      ...(versions.length > 1 && place.version ? { version: place.version } : {}),
      ...(listed.length > 1 && place.resource ? { resource: place.resource } : {}),
    }),
    origin,
  );
  const original = originalOf(dataset);
  const missing = gapWarning(gapsOf(snapshot, dataset, version).own);
  const facts = factsOf(snapshot, dataset, {
    ...(version ? { version } : {}),
    metadata,
    ...(size.length ? { size: size.join(', ') } : {}),
    live: resource?.sourceMode === 'live_external',
    ...(intro.coverageNote ? { limits: intro.coverageNote } : {}),
    note: [intro.purpose, intro.usage],
    ...(missing ? { missing: [missing.says, missing.more].filter(Boolean).join(' ') } : {}),
  });
  const credited = facts.makers.map(({ title }) => title);
  const series = resolveCatalogSeries(snapshot).seriesFor(dataset);

  const sorts = (most: { rows: number; files: number; bytes: number }) =>
    snapshot.capabilities.structuredRead === true &&
    rows !== undefined &&
    Number(rows.replaceAll(',', '')) <= most.rows &&
    (resource?.members?.length ?? 1) <= most.files &&
    bytesOf(resource) <= most.bytes;

  const rawCitation =
    given && !exactCitation
      ? given.text
      : [
          `${credited.length ? credited.join(', ') : displayCatalogLabel(snapshot.title, display)}.`,
          `${names.title}.`,
          ...(facts.updated.stated || version?.dates?.publishedAt
            ? [`${facts.updated.short}.`]
            : []),
          ...(credited.length ? [`From ${displayCatalogLabel(snapshot.title, display)}.`] : []),
          shortLink.href,
        ].join(' ');
  const versionFingerprint = fingerprint(version);
  const resolvedFingerprint = isSha256(versionFingerprint)
    ? versionFingerprint
    : isSha256(snapshot.identity.catalogSha256)
      ? snapshot.identity.catalogSha256
      : undefined;

  return {
    ...names,
    place,
    key: `${snapshot.id}/${dataset.alias}`,
    publisher: displayCatalogLabel(snapshot.title, display),
    ...(snapshot.mode === 'fixture' || snapshot.exampleData === 'synthetic'
      ? { example: 'Example data. These rows are made up to show how the site works.' }
      : snapshot.exampleData
        ? { example: 'Example data. These rows were written by hand and are not the live records.' }
        : {}),
    ...(lead ? { lead } : {}),
    ...(about ? { about } : {}),
    ...(intro.rowMeaning ? { row: intro.rowMeaning } : {}),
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
    sortable: sorts(mostSorted),
    sortsFound: sorts(mostSearched),
    sortsAll: sorts(mostAsked),
    ...(isLinking(dataset) ? { joins: ends } : {}),
    leads: Object.fromEntries(
      ends.flatMap(({ columns: from, title, key }) =>
        from.length === 1 && key ? [[from[0]!, { title, key }]] : [],
      ),
    ),
    follows: snapshot.capabilities.rowAction ?? snapshot.capabilities.read === true,
    noRows: lost
      ? 'This catalog does not list the version in your link.'
      : (unavailableRows[access.state === 'available' ? 'unknown' : access.state] ?? access.detail),
    ...(rows ? { rows } : {}),
    facts,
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
      ...before,
    ],
    downloads: downloads.map((item) => ({
      ...item,
      url: displayPublicDataUrl(item.url, display),
    })),
    ...(resolvedFingerprint ? { fingerprint: resolvedFingerprint } : {}),
    opens: Boolean(snapshot.capabilities.inBrowser && files),
    ...(files
      ? {
          files: {
            urls: files.urls.map((u) => displayPublicDataUrl(u, display)),
            resource: files.file.id,
            ...(files.bytes ? { bytes: files.bytes } : {}),
          },
        }
      : {}),
    canQuery: Boolean(
      canRead &&
      (snapshot.capabilities.sql ||
        snapshot.capabilities.query ||
        (snapshot.capabilities.inBrowser && files)),
    ),
    canSearchText: snapshot.capabilities.search === true,
    link: exactLink.href,
    page: shortLink.href,
    ...(size.length ? { size: size.join(', ') } : {}),
    ...(exactCitation ? { exactCitation } : {}),
    citation: displayCitationText(rawCitation, display),
    citationNote: exactCitation
      ? 'The publisher’s own citation names the exact files. It is on the Sources page, under “Exact names and fingerprints”.'
      : given
        ? 'In the publisher’s own words.'
        : credited.length
          ? 'The publisher gave no citation, so this one uses the names the catalog lists.'
          : 'The publisher gave no citation. This one names the catalog, so add the original source if you know it.',
    ...(original ? { original } : {}),
  };
}

export type SourcesView = {
  sources: SourceLine[];
  publishers: SourceLine[];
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
    empty: 'It opened and held no rows',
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
  const fills = fillsOf(snapshot, view.columns, version);
  const facts: [string, string | undefined][] = [
    ['Table name', dataset.id],
    ['Short name', dataset.alias],
    ['Full supplied title', view.titleNote || view.madeFrom ? dataset.title : undefined],
    ['Definition version', definition.version],
    ['Definition fingerprint', definition.source.sha256],
    ['The publisher’s own citation', view.exactCitation],
    ['Link to this version, while it is listed', view.link],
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
      ...view.facts.makers,
      ...(own?.intendedSourceFamilies ?? []).map((name) =>
        line(name, undefined, 'Intended source'),
      ),
    ]),
    help: once(
      (view.facts.attribution.support ?? []).map(({ label, url }) =>
        /^mailto:/i.test(url) ? { title: label, url } : line(label, url),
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
