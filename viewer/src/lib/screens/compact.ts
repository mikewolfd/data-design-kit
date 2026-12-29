/** The little that home, search and connections need from a catalog, so a phone never downloads the whole thing. */
import { isExactNumber } from '../../domain/exact';
import { whenClauses } from '../../domain/row-actions';
import type {
  CatalogSnapshot,
  FieldPath,
  RelationshipWhenDiscriminator,
  Website,
} from '../../domain/types';
import { isLinking } from '../linking';
import { isWithheldDataset } from '../dataset-products';
import { datasetIntroduction, datasetRecordAccess } from '../content';
import {
  columnsOf,
  dayWords,
  firstSentence,
  namedForComputers,
  plainTitle,
  synonymsOf,
  thingOf,
} from './names';
import { mayHoldAmountsOverTime, type Told } from './rows';
import { madeBy, madeShort } from '../../../style-guide/src/data/made';
import { addressStates, type StateColumn } from '../../../style-guide/src/data/places';
import type { Holds, JoinRows } from '../../../style-guide/src/data/types';
import { questionsOf } from './ask';
import { builtFromOf } from './built';
import { guidesOf } from './guides';
import { keyOf } from './links';
import { noPicks, type Picks } from './picks';
import { openingOf, sortWords } from './plainly';
import { openingTotal } from './size';

export type Entry = {
  id: string;
  publisher: string;
  title: string;
  /** The stored name the title was made from, when the publisher gave none. */
  madeFrom?: string;
  row?: string;
  /** The publisher's description, which search reads in full. */
  about?: string;
  /** The start of that description in sentences for people, which lists show. */
  says?: string;
  /** How many rows it has, where the catalog says. */
  total?: string;
  columns: string[];
  /** Other names the publisher gives the table. */
  also?: string[];
  /** Other names it gives columns, each with the column it stands for. */
  columnsAlso?: { name: string; column: string }[];
  /** The columns that hold U.S. states, so that one state's rows can be found. */
  states?: StateColumn[];
  joins: number;
  /** Rows can be opened on this site. */
  rows: boolean;
  /** Kept in the catalog without being part of any product, such as an earlier layout. */
  kept: boolean;
  /** Its publisher marked it as a table that only joins others. */
  linking?: boolean;
  /** Who made the values and what the dataset is for, in the catalog's own words. */
  origin?: string;
  role?: string;
  /** The catalog's facts allow it on the front page. Its rows still have to open. */
  leads: boolean;
};
/** Says who publishes a linked dataset, when that is not the publisher the reader is already with. */
export const fromElsewhere = (here: Entry, other: Entry): string =>
  other.publisher === here.publisher ? '' : `from ${other.publisher}`;
/** What a list says after a linked dataset's name: another publisher, and the kinds a reader could mistake. */
export const besideName = (here: Entry, other: Entry): string =>
  [fromElsewhere(here, other), other.linking && 'a linking table', madeShort(other)]
    .filter(Boolean)
    .join(', ');
export type StatedJoin = {
  from: string;
  to: string;
  fromColumns: string[];
  toColumns: string[];
  thing: string;
  /** The rows it is about, where that is not all of them. */
  only?: JoinRows[];
  /** Publisher's measured share of rows that match, when it gave one. */
  measured?: string;
};
/** A link into another catalog, resolved once that catalog is known. */
export type OutsideJoin = Omit<StatedJoin, 'to' | 'thing'> & {
  catalogId?: string;
  registration?: string;
  dataset: string;
};
export type CompactCatalog = {
  id: string;
  catalogId: string;
  title: string;
  website?: Website;
  example: boolean;
  searchable: boolean;
  entries: Entry[];
  joins: StatedJoin[];
  outside: OutsideJoin[];
  /** Each dataset's columns that name one row, as `key|columns`. Only such a list can be the main one. */
  keys: string[];
  /** What a build record, or the publisher's own list of steps, says each dataset was made from. */
  builtFrom: [string, string[]][];
  /** What the groups a dataset belongs to list as inputs, for datasets that no build record names. */
  groupInputs: [string, string[]][];
  /** A few of the publisher's own questions, the ones that open with an answer first. */
  asks: { id: string; title: string; key: string; reads: string }[];
  /** Every question the Ask page lists, with the ones explained in words. */
  askCount: number;
};

const dotted = (paths: FieldPath[]) =>
  paths.map((path) => path.flatMap((step) => ('field' in step ? [step.field] : [])).join('.'));

function measuredShare(
  metrics: CatalogSnapshot['catalog']['relationships'][number]['joinMetrics'],
): string | undefined {
  if (!metrics) return undefined;
  const floor = typeof metrics.floorPct === 'object' ? metrics.floorPct.$number : metrics.floorPct;
  if (metrics.matchedRows !== undefined && metrics.totalSourceRows)
    return `${metrics.matchedRows.toLocaleString('en-US')} of ${metrics.totalSourceRows.toLocaleString('en-US')} rows matched when the publisher measured it`;
  return floor === undefined
    ? undefined
    : `The publisher expects at least ${floor}% of rows to match`;
}

const noted = 'The publisher measured this on ';
const uncountedMeasure = 'doesn’t say how many rows matched';
const longestNote = 400;
/** What the publisher counted when it measured a link, in its own words, where only the link's note says so. */
export function measuredNote(note: string | undefined): string | undefined {
  const [, before = '', day] =
    /^([\s\S]*?)\bMeasured (?:on )?(\d{4}-\d{2}-\d{2})\b/.exec(note ?? '') ?? [];
  if (!day) return undefined;
  const says = before.trim().replace(/[.;\s]+$/, '');
  /* A year or a form number is not a count of matches. */
  return /\d\s?%|\d of (?:the )?\d|\d[^.;]* matched/.test(says)
    ? `${noted}${dayWords(day)}: “${says.length > longestNote ? `${says.slice(0, longestNote).trimEnd()}…` : says}”`
    : `${noted}${dayWords(day)}, but its note ${uncountedMeasure}`;
}

/** Summary sentence for whether a group of links has measured match counts. */
export function measuredLine(rates: readonly (string | undefined)[]): string {
  const known = rates.filter((rate): rate is string => Boolean(rate));
  if (rates.length === 1 && known.length === 1) return `${known[0]}.`;
  if (known.some((rate) => !rate.includes(uncountedMeasure)))
    return 'How many rows match has been measured for some of these links.';
  if (known.length > 0)
    return 'The publisher noted measuring at least one of these links, without saying how many rows matched.';
  return 'How many rows match has not been measured.';
}

/** Room for a description in a list, where the next result has to stay in sight. */
const mostSaid = 200;

const stateIdeas = /:geography:concept:state-(abbr|fips)$/;
/** The columns each dataset has for U.S. states, as the catalog's own list of shared ideas states them. */
function statedColumns({ catalog }: CatalogSnapshot): Map<string, StateColumn[]> {
  const found = new Map<string, StateColumn[]>();
  for (const { concept, fields } of catalog.concepts ?? []) {
    const holds = stateIdeas.exec(concept)?.[1] as StateColumn['holds'] | undefined;
    if (!holds) continue;
    for (const { catalog: elsewhere, dataset, path } of fields) {
      const [step] = path;
      if (elsewhere || path.length !== 1 || !step || !('field' in step)) continue;
      found.set(dataset, [...(found.get(dataset) ?? []), { column: step.field, holds }]);
    }
  }
  return found;
}

/** Finds a dataset's columns of states among the ones shown. What the publisher states comes before what an address shows, and the table's own state before a payee's. */
export function stateColumnsOf(
  snapshot: CatalogSnapshot,
): (alias: string, columns: string[]) => StateColumn[] {
  const stated = statedColumns(snapshot);
  return (alias, columns) => {
    const own = (stated.get(alias) ?? []).filter(({ column }) => columns.includes(column));
    const rest = addressStates(columns).filter(({ column }) =>
      own.every((item) => item.column !== column),
    );
    const order = ['abbr', 'fips', undefined];
    return [...own, ...rest].sort(
      (a, b) =>
        order.indexOf(a.holds) - order.indexOf(b.holds) ||
        Number(/^state/i.test(b.column)) - Number(/^state/i.test(a.column)),
    );
  };
}

const listKey = (id: string, columns: string[]) => `${id}|${columns.join()}`;

type Federated = {
  id: string;
  source: { dataset: string; paths: FieldPath[]; when?: RelationshipWhenDiscriminator };
  target: {
    dataset: string;
    paths: FieldPath[];
    when?: RelationshipWhenDiscriminator;
    pin: { id: string; registration: string };
  };
};

const holds = (when?: RelationshipWhenDiscriminator): Holds[] =>
  whenClauses(when).map(({ field, equals }) => ({
    field,
    equals: isExactNumber(equals) ? equals.$number : String(equals),
  }));
function onlyRows(source: Federated['source'], target: { when?: RelationshipWhenDiscriminator }) {
  const rows = { from: holds(source.when), to: holds(target.when) };
  return rows.from.length || rows.to.length ? { only: [rows] } : {};
}

/** `federated` holds the operator's reviewed links that start in this catalog. */
export function compactCatalog(
  snapshot: CatalogSnapshot,
  federated: readonly Federated[] = [],
): CompactCatalog {
  const { catalog } = snapshot;
  const offered = new Set(
    catalog.products.flatMap((product) => product.ports.map((port) => port.dataset)),
  );
  const datasets = catalog.datasets.filter((item) => !isWithheldDataset(item));
  const aliases = new Map(
    datasets.flatMap((item) => [
      [item.alias, item.alias],
      [item.id, item.alias],
    ]),
  );
  const titles = new Map(catalog.datasets.map((item) => [item.alias, plainTitle(snapshot, item)]));
  const joins: StatedJoin[] = [];
  const outside: OutsideJoin[] = [];
  const claimed = new Set(federated.map((link) => link.id));
  for (const link of catalog.relationships) {
    const from = aliases.get(link.source.dataset);
    if (!from || !link.target.dataset || !link.target.paths) continue;
    const measured = measuredShare(link.joinMetrics) ?? measuredNote(link.meaning);
    const shared = {
      from: keyOf(snapshot.id, from),
      fromColumns: dotted(link.source.paths),
      toColumns: dotted(link.target.paths),
      ...onlyRows(link.source, link.target),
      ...(measured ? { measured } : {}),
    };
    if (link.target.catalog) {
      const pin = catalog.imports?.[link.target.catalog];
      if (pin && !claimed.has(link.id))
        outside.push({ ...shared, catalogId: pin.id, dataset: link.target.dataset });
      continue;
    }
    const to = aliases.get(link.target.dataset);
    if (!to || to === from) continue;
    joins.push({
      ...shared,
      to: keyOf(snapshot.id, to),
      thing: thingOf(shared.fromColumns, shared.toColumns, titles.get(to)!.title),
    });
  }
  for (const link of federated) {
    const from = aliases.get(link.source.dataset);
    if (from)
      outside.push({
        from: keyOf(snapshot.id, from),
        fromColumns: dotted(link.source.paths),
        toColumns: dotted(link.target.paths),
        ...onlyRows(link.source, link.target),
        registration: link.target.pin.registration,
        catalogId: link.target.pin.id,
        dataset: link.target.dataset,
      });
  }
  type Inputs = Map<string, Set<string>>;
  const add = (lists: Inputs, output: string, inputs: string[]) => {
    const to = aliases.get(output);
    if (!to) return;
    const list = lists.get(to) ?? new Set<string>();
    for (const input of inputs) {
      const from = aliases.get(input);
      if (from && from !== to) list.add(from);
    }
    if (list.size) lists.set(to, list);
  };
  const builtFrom: Inputs = builtFromOf(snapshot, aliases);
  /* A product lists what goes in and what comes out, and never which input made which output. */
  const groupInputs: Inputs = new Map();
  for (const product of catalog.products) {
    const inputs = product.ports
      .filter((port) => port.direction === 'input')
      .map((port) => port.dataset);
    for (const port of product.ports)
      if (port.direction === 'output' && !builtFrom.has(aliases.get(port.dataset) ?? ''))
        add(groupInputs, port.dataset, inputs);
  }
  const listed = (lists: Inputs): [string, string[]][] =>
    [...lists].map(([to, from]) => [
      keyOf(snapshot.id, to),
      [...from].map((alias) => keyOf(snapshot.id, alias)),
    ]);
  const asks = questionsOf(snapshot);
  const states = stateColumnsOf(snapshot);
  return {
    id: snapshot.id,
    catalogId: catalog.id,
    title: snapshot.title,
    ...(snapshot.website ? { website: snapshot.website } : {}),
    example: snapshot.mode === 'fixture' || Boolean(snapshot.exampleData),
    searchable: snapshot.capabilities.search === true,
    entries: datasets.map((dataset) => {
      const intro = datasetIntroduction(snapshot, dataset);
      const row = firstSentence(intro.rowMeaning ?? '') || firstSentence(intro.purpose ?? '');
      const columns = columnsOf(snapshot.definitions?.[dataset.alias]?.properties);
      const also = synonymsOf(snapshot.definitions?.[dataset.alias]);
      const columnsAlso = columns.flatMap(({ name: column, also: names = [] }) =>
        names.map((name) => ({ name, column })),
      );
      const rows = datasetRecordAccess(snapshot, dataset).state === 'available';
      const says = openingOf(sortWords(intro.purpose?.replaceAll('`', '') ?? '').people, mostSaid);
      const total = rows && openingTotal(snapshot, dataset);
      const made = madeBy(dataset);
      const { madeFrom } = titles.get(dataset.alias)!;
      const inStates = states(
        dataset.alias,
        columns.map(({ name }) => name),
      );
      return {
        id: keyOf(snapshot.id, dataset.alias),
        publisher: snapshot.title,
        title: titles.get(dataset.alias)!.title,
        ...(madeFrom ? { madeFrom } : {}),
        ...(row ? { row } : {}),
        ...(intro.purpose && intro.purpose !== row ? { about: intro.purpose } : {}),
        ...(says && says !== row ? { says } : {}),
        ...(total ? { total } : {}),
        columns: columns.map((column) => column.name),
        ...(also.length ? { also } : {}),
        ...(columnsAlso.length ? { columnsAlso } : {}),
        ...(inStates.length ? { states: inStates } : {}),
        joins: 0,
        rows,
        ...(dataset.origin ? { origin: dataset.origin } : {}),
        ...(dataset.role ? { role: dataset.role } : {}),
        ...(isLinking(dataset) ? { linking: true } : {}),
        leads:
          rows &&
          !isLinking(dataset) &&
          Boolean(intro.rowMeaning?.trim()) &&
          made.stated &&
          !made.warn &&
          !made.also &&
          mayHoldAmountsOverTime(columns),
        kept: offered.size > 0 && !offered.has(dataset.alias),
      };
    }),
    joins,
    outside,
    keys: catalog.identities.flatMap((identity) => {
      const alias = identity.kind === 'key' && aliases.get(identity.dataset);
      const paths = identity.fields.flatMap(({ path, virtual }) => (virtual ? [] : [path]));
      return alias && paths.length === identity.fields.length
        ? [listKey(keyOf(snapshot.id, alias), dotted(paths))]
        : [];
    }),
    askCount: asks.length + guidesOf(snapshot).length,
    asks: [...asks]
      .sort((a, b) => Number(Boolean(b.run)) - Number(Boolean(a.run)))
      .flatMap(({ id, title, inputs }) => {
        const key = inputs.find((input) => input.key)?.key;
        return key
          ? [{ id, title, key, reads: inputs.map((input) => input.title).join(' and ') }]
          : [];
      })
      .slice(0, 3),
    builtFrom: listed(builtFrom),
    groupInputs: listed(groupInputs),
  };
}

export type Silent = { id: string; title: string };
/** Every catalog that answered, joined up, plus the ones that did not. */
export type Atlas = {
  picks: Picks;
  catalogs: CompactCatalog[];
  silent: Silent[];
  /** The list of catalogs itself did not open, so nobody knows what is missing. */
  unlisted?: boolean;
  entries: Map<string, Entry>;
  joins: StatedJoin[];
  builtFrom: Map<string, string[]>;
  groupInputs: Map<string, string[]>;
};

/** Which dataset a link into another catalog lands on, if that catalog is here and lists it. */
function landsOn(
  catalogs: { id: string; catalogId: string }[],
  has: (key: string) => boolean,
  link: Pick<OutsideJoin, 'catalogId' | 'registration' | 'dataset'>,
): string | undefined {
  const home = catalogs.find(
    (item) =>
      (link.registration ? item.id === link.registration : true) &&
      item.catalogId === link.catalogId,
  );
  const to = home && keyOf(home.id, link.dataset);
  return to && has(to) ? to : undefined;
}

/** The datasets each one is linked to, whichever side stated the link. */
function neighbours(links: Iterable<readonly [string, string]>): Map<string, Set<string>> {
  const near = new Map<string, Set<string>>();
  for (const [from, to] of links)
    for (const [one, other] of [
      [from, to],
      [to, from],
    ] as const)
      near.set(one, (near.get(one) ?? new Set()).add(other));
  return near;
}

/** Only the ends of a catalog's links, which is all a count of them needs. */
export type LinkEnds = {
  catalogId: string;
  links: [string, string][];
  outside: Pick<OutsideJoin, 'from' | 'catalogId' | 'registration' | 'dataset'>[];
};
export const linkEndsOf = ({ catalogId, joins, outside }: CompactCatalog): LinkEnds => ({
  catalogId,
  links: [...new Map(joins.map(({ from, to }) => [`${from} ${to}`, [from, to]])).values()] as [
    string,
    string,
  ][],
  outside: outside.map(({ from, catalogId, registration, dataset }) => ({
    from,
    ...(catalogId ? { catalogId } : {}),
    ...(registration ? { registration } : {}),
    dataset,
  })),
});

/** How many datasets each one connects to, across every catalog that has answered so far. */
export function linkCounts(
  catalogs: (LinkEnds & { id: string; entries: { id: string }[] })[],
): Map<string, number> {
  const known = new Set(catalogs.flatMap(({ entries }) => entries.map(({ id }) => id)));
  const has = (key: string) => known.has(key);
  const near = neighbours(
    catalogs.flatMap(({ links, outside }) => [
      ...links,
      ...outside.flatMap((link): [string, string][] => {
        const to = landsOn(catalogs, has, link);
        return to && has(link.from) ? [[link.from, to]] : [];
      }),
    ]),
  );
  return new Map([...near].map(([id, others]) => [id, others.size]));
}

const turned = (only: JoinRows[]): JoinRows[] =>
  only.map(({ from, to }) => ({ from: to, to: from }));

/**
 * Points every link at the main list. A publisher can state a link from either end, such as from the list of states
 * to one table of awards, and that never makes the awards the list of states. The end that names one row is the list.
 * Where both do, it is the one more datasets use.
 */
function towardsLists(joins: StatedJoin[], keys: Set<string>, entries: Map<string, Entry>) {
  const users = new Map<string, Set<string>>();
  for (const { from, to, toColumns } of joins) {
    const list = listKey(to, toColumns);
    users.set(list, (users.get(list) ?? new Set()).add(from));
  }
  const usersOf = (list: string) => users.get(list)?.size ?? 0;
  const once = new Map<string, StatedJoin>();
  for (const join of joins) {
    const [one, other] = [listKey(join.from, join.fromColumns), listKey(join.to, join.toColumns)];
    const turn = keys.has(one) && (!keys.has(other) || usersOf(one) > usersOf(other));
    const { from, to, fromColumns, toColumns } = join;
    const facing = turn
      ? {
          ...join,
          from: to,
          to: from,
          fromColumns: toColumns,
          toColumns: fromColumns,
          thing: thingOf(toColumns, fromColumns, entries.get(from)!.title),
          ...(join.only ? { only: turned(join.only) } : {}),
          /* The share counts rows of the end the publisher stated it from, which a turned link no longer starts at. */
          ...(join.measured && !join.measured.startsWith(noted)
            ? { measured: `${join.measured}, counting rows in ${entries.get(from)!.title}` }
            : {}),
        }
      : join;
    /* A link stated from both ends is one link. */
    const same = [one, other].sort().join(' ');
    const kept = once.get(same);
    if (!kept) {
      once.set(same, facing);
      continue;
    }
    const [link, again] = !kept.measured && facing.measured ? [facing, kept] : [kept, facing];
    const { only, ...every } = link;
    if (!only || !again.only) {
      once.set(same, every);
      continue;
    }
    const more = again.from === link.from ? again.only : turned(again.only);
    const rows = new Map([...only, ...more].map((item) => [JSON.stringify(item), item]));
    once.set(same, { ...every, only: [...rows.values()] });
  }
  return [...once.values()];
}

export function atlasOf(
  catalogs: CompactCatalog[],
  silent: Silent[] = [],
  picks: Picks = noPicks,
): Atlas {
  const entries = new Map<string, Entry>(
    catalogs.flatMap((catalog) =>
      catalog.entries.map((entry) => [entry.id, { ...entry }] as const),
    ),
  );
  const stated = catalogs.flatMap((catalog) => catalog.joins);
  for (const catalog of catalogs)
    for (const link of catalog.outside) {
      const to = landsOn(catalogs, (key) => entries.has(key), link);
      if (!to || !entries.has(link.from)) continue;
      const {
        catalogId: _catalogId,
        registration: _registration,
        dataset: _dataset,
        ...join
      } = link;
      stated.push({
        ...join,
        to,
        thing: thingOf(link.fromColumns, link.toColumns, entries.get(to)!.title),
      });
    }
  const joins = towardsLists(stated, new Set(catalogs.flatMap(({ keys }) => keys)), entries);
  const near = neighbours(joins.map(({ from, to }) => [from, to] as const));
  for (const entry of entries.values()) entry.joins = near.get(entry.id)?.size ?? 0;
  return {
    picks,
    catalogs,
    silent,
    entries,
    joins,
    builtFrom: new Map(catalogs.flatMap((catalog) => catalog.builtFrom)),
    groupInputs: new Map(catalogs.flatMap((catalog) => catalog.groupInputs)),
  };
}

export type Thing = {
  name: string;
  /** Names its main list, only when the name alone would not tell a newcomer what it is. */
  whose: string;
  hub: string;
  datasets: string[];
};

/** Names that mean something only inside a catalog, such as “source file” or “resource iri”. */
const inside =
  /\b(codes?|identifiers?|ids?|keys?|numbers?|names?|values?|uuid|sources?|records?|geoid|fips|iri|uri|url|sha256|hash|abbr|ein|uei|cik|npi|tin|nid|rows?|entity|reports?|packages?|snapshots?|publications?)\b/i;

const mostFirst = (a: Thing, b: Thing) =>
  b.datasets.length - a.datasets.length || a.name.localeCompare(b.name);

/** A list nobody has searched yet: tables with rows to open, then plain names, then the best connected. */
export const bestFirst = (a: Entry, b: Entry): number =>
  Number(b.rows) - Number(a.rows) ||
  Number(namedForComputers(a)) - Number(namedForComputers(b)) ||
  b.joins - a.joins ||
  a.title.localeCompare(b.title);

/** What a count of datasets counts on every page: not earlier copies, nor tables that only link others. */
export const counted = (entry: Pick<Entry, 'kept' | 'linking'>): boolean =>
  !entry.kept && !entry.linking;

/**
 * Shared things and the datasets that carry each, most carried first. A thing newcomers know, such as a county, is
 * listed once however many lists it has. Any other name counts as one thing only where publishers linked the lists.
 */
export function sharedThings(atlas: Atlas): Thing[] {
  type List = { name: string; list: string; ids: Set<string> };
  const lists = new Map<string, List>();
  for (const join of atlas.joins) {
    const hub = listKey(join.to, join.toColumns);
    const list = lists.get(hub) ?? { name: join.thing, list: join.to, ids: new Set([join.to]) };
    list.ids.add(join.from);
    lists.set(hub, list);
  }
  const root = new Map<string, string>();
  const top = (hub: string): string => {
    const next = root.get(hub);
    return next ? top(next) : hub;
  };
  for (const join of atlas.joins) {
    const [one, other] = [listKey(join.from, join.fromColumns), listKey(join.to, join.toColumns)];
    /* A bill number listed among ID numbers of every kind is still a bill, so the names have to agree. */
    if (lists.get(one)?.name === join.thing && top(one) !== top(other))
      root.set(top(one), top(other));
  }
  const groups = new Map<string, List[]>();
  for (const [hub, list] of lists) {
    const at = inside.test(list.name) ? top(hub) : list.name;
    groups.set(at, [...(groups.get(at) ?? []), list]);
  }
  return [...groups.values()]
    .map((group) => {
      /* The main list is the one most datasets point to, never just the last one a link led to. */
      const main = group.reduce((best, list) => (list.ids.size > best.ids.size ? list : best));
      const title = atlas.entries.get(main.list)?.title;
      return {
        name: main.name,
        whose: title && inside.test(main.name) ? `Main list: ${title}` : '',
        hub: main.list,
        datasets: [...new Set(group.flatMap(({ ids }) => [...ids]))].filter((id) =>
          atlas.entries.has(id),
        ),
      };
    })
    .sort(mostFirst);
}

/** The shared things a newcomer knows by name. */
export const everydayThings = (things: Thing[]): Thing[] =>
  things.filter(({ name }) => !inside.test(name));

/** Pairs worth asking about first, because the answer is not nearly every dataset. */
const goodPairs = [
  ['bill', 'committee'],
  ['docket', 'agency'],
  ['bill', 'lobbying filing'],
  ['state', 'committee'],
];

/** Two everyday things that some dataset mentions together, for a question a newcomer can read. */
export function plainPair(things: Thing[]): [Thing, Thing] | undefined {
  const plain = everydayThings(things);
  const pairs = plain.flatMap((one, at) =>
    plain
      .slice(at + 1)
      .filter(
        (other) =>
          one.name !== other.name && one.datasets.some((id) => other.datasets.includes(id)),
      )
      .map((other): [Thing, Thing] => [one, other]),
  );
  for (const names of goodPairs)
    for (const pair of pairs) if (pair.every(({ name }) => names.includes(name))) return pair;
  return pairs[0];
}

/** One picture chosen for this site: which rows of which dataset to open with, and what to call them. */
export type Lead = {
  /** The dataset's key, such as `weather/daily-readings`. */
  id: string;
  /** Only these columns are read, in this order. */
  columns: string[];
  /** The newest rows by this date. */
  newest: string;
  only?: { column: string; value: string };
  told: Told;
  /** Plainer names than the catalog has for some columns. */
  labels?: Record<string, string>;
};

/** The chosen pictures whose dataset is here, may lead, and still has the columns, best first. */
export const leadsHere = (atlas: Atlas, leads: Lead[]): Lead[] =>
  leads.filter(({ id, columns, only }) => {
    const entry = atlas.entries.get(id);
    return (
      entry?.leads &&
      !entry.kept &&
      [...columns, ...(only ? [only.column] : [])].every((name) => entry.columns.includes(name))
    );
  });

/** Datasets to open the site with, best first. One that points to other lists holds events or records. One that is only pointed at is often a list of codes. */
export function openers(atlas: Atlas): Entry[] {
  const uses = new Map<string, Set<string>>();
  for (const { from, to } of atlas.joins) uses.set(from, (uses.get(from) ?? new Set()).add(to));
  const pointsTo = ({ id }: Entry) => uses.get(id)?.size ?? 0;
  return [...atlas.entries.values()]
    .filter((entry) => entry.rows)
    .sort(
      (a, b) =>
        Number(a.kept) - Number(b.kept) ||
        Number(a.linking ?? false) - Number(b.linking ?? false) ||
        pointsTo(b) - pointsTo(a) ||
        b.joins - a.joins ||
        a.title.localeCompare(b.title),
    );
}

/** The table whose connections the front page draws: the first chosen for it that connects to another, or else the best connected. Real data comes before made-up data. */
export function connectedStart(atlas: Atlas): Entry | undefined {
  const example = new Set(atlas.catalogs.filter((item) => item.example).map(({ id }) => id));
  const isExample = ({ id }: Entry) => [...example].some((catalog) => id.startsWith(`${catalog}/`));
  const known = openers(atlas);
  const fit = [
    ...atlas.picks.charts.flatMap(({ id }) => atlas.entries.get(id) ?? []),
    ...known.filter(({ leads }) => leads),
    ...known,
  ].filter((entry) => entry.joins > 0 && !entry.kept && !entry.linking);
  return fit.find((entry) => !isExample(entry)) ?? fit[0];
}
