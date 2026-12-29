/** Which tables have the person or the thing a search names. Their rows are read, because "grant applications" is written like a name. */
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../domain/types';
import type { Entry as Table } from '../../style-guide/src/data/types';
import { placeOf } from '../lib/screens/links';
import { withoutAccents } from '../domain/order';
import { isNamed, type Named } from '../lib/screens/person';
import type { SubjectPick } from '../lib/screens/picks';
import {
  namesTables,
  peopleTables,
  thingKey,
  type Lookout,
  type PeopleTable,
} from '../lib/screens/subjects';
import { activeCatalogReleaseId, resolveCatalogDatasetBinding } from './read-binding';

/** The columns that hold the names before a last name. */
const givenName =
  /^(name_first|first_name|name_nickname|nickname|name_middle|middle_name|name_official_full)$/;
const patienceMs = 5_000;
const pageRows = 100;
/** "Lee" is part of many longer names, so one page may not reach the person. */
const mostPages = 4;

type Reader = {
  snapshot: (catalogId: string) => Promise<CatalogSnapshot>;
  read: (request: ReadRequest, options: { signal: AbortSignal }) => Promise<unknown>;
};

const text = (row: Record<string, unknown>, name: string) =>
  typeof row[name] === 'string' ? row[name] : '';

function requestFor(
  id: string,
  snapshot: CatalogSnapshot,
  columns: string[],
  column: string,
  value: string,
): ReadRequest {
  const releaseId = activeCatalogReleaseId(snapshot);
  return {
    catalogId: snapshot.id,
    catalogSha256: snapshot.identity.catalogSha256,
    ...resolveCatalogDatasetBinding(snapshot, {
      datasetRef: placeOf(id).dataset,
      ...(releaseId ? { releaseId } : {}),
    }),
    columns,
    filters: [{ column, op: 'contains', value }],
    limit: pageRows,
  };
}

const wordsIn = (value: string) =>
  ` ${withoutAccents(value)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ')} `;

/** Whether `haystack` contains `wanted` as whole normalized words; punctuation-only queries match nothing. */
export function matchesWholeWords(haystack: string, wanted: string): boolean {
  const needle = wordsIn(wanted);
  if (!needle.trim()) return false;
  return wordsIn(haystack).includes(needle);
}

/** Whether a row names it in whole words: "iron" is in "Iron sucrose", and not in "Spironolactone". */
async function hasThing(
  { entry, column, text: wanted }: Lookout,
  snapshot: CatalogSnapshot,
  read: Reader['read'],
  signal: AbortSignal,
): Promise<boolean> {
  if (!wordsIn(wanted).trim()) return false;
  const { rows } = (await read(requestFor(entry.id, snapshot, [column], column, wanted), {
    signal,
  })) as ReadResult;
  return Boolean(rows?.some((row) => matchesWholeWords(text(row, column), wanted)));
}

async function hasPerson(
  { entry, column }: PeopleTable,
  named: Named,
  snapshot: CatalogSnapshot,
  read: Reader['read'],
  signal: AbortSignal,
): Promise<boolean> {
  const given = named.given ? entry.columns.filter((name) => givenName.test(name)) : [];
  const request = requestFor(entry.id, snapshot, [column, ...given], column, named.last);
  let cursor: string | undefined;
  for (let page = 0; page < mostPages; page += 1) {
    const result = (await read(cursor ? { ...request, cursor } : request, {
      signal,
    })) as ReadResult;
    if (
      result.rows?.some((row) =>
        isNamed(
          named,
          text(row, column),
          given.map((name) => text(row, name)),
        ),
      )
    )
      return true;
    cursor = result.nextCursor ?? undefined;
    if (!cursor) return false;
  }
  return false;
}

type Check = (
  snapshot: CatalogSnapshot,
  read: Reader['read'],
  signal: AbortSignal,
) => Promise<boolean>;

/** The tables with a row for the person or the thing that was named. A table that doesn't answer in time is left out. */
export async function tablesWithPerson(
  query: string,
  entries: (Table & { rows?: boolean; kept?: unknown })[],
  { snapshot, read }: Reader,
  subjects: SubjectPick[] = [],
): Promise<string[]> {
  const meant = peopleTables(query, entries);
  const looks: { id: string; key: string; has: Check }[] = [
    ...(meant?.tables ?? []).map((table) => ({
      id: table.entry.id,
      key: table.entry.id,
      has: ((...at) => hasPerson(table, meant!.named, ...at)) as Check,
    })),
    ...namesTables(query, entries, subjects).map((thing) => ({
      id: thing.entry.id,
      key: thingKey(thing),
      has: ((...at) => hasThing(thing, ...at)) as Check,
    })),
  ];
  if (!looks.length) return [];
  const signal = AbortSignal.timeout(patienceMs);
  const late = new Promise<false>((resolve) =>
    signal.addEventListener('abort', () => resolve(false), { once: true }),
  );
  /* Each catalog is opened once, because the store refuses a third at a time. */
  const opened = new Map<string, Promise<CatalogSnapshot>>();
  const found = await Promise.all(
    looks.map(async ({ id, key, has: check }) => {
      const { catalog } = placeOf(id);
      const open = opened.get(catalog) ?? snapshot(catalog);
      opened.set(catalog, open);
      const has = open
        .then((snap) => check(snap, read, signal))
        .catch((error: unknown) => {
          if (!signal.aborted) console.error(`people: ${id} could not be looked in`, error);
          return false;
        });
      return (await Promise.race([has, late])) ? [key] : [];
    }),
  );
  return found.flat();
}
