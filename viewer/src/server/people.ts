/** Which tables have the person a search names. Their rows are read, because "grant applications" is written like a name. */
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../domain/types';
import type { Entry as Table } from '../../style-guide/src/data/types';
import { placeOf } from '../lib/screens/links';
import { isNamed, type Named } from '../lib/screens/person';
import { peopleTables, type PeopleTable } from '../lib/screens/subjects';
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

async function hasPerson(
  { entry, column }: PeopleTable,
  named: Named,
  snapshot: CatalogSnapshot,
  read: Reader['read'],
  signal: AbortSignal,
): Promise<boolean> {
  const given = named.given ? entry.columns.filter((name) => givenName.test(name)) : [];
  const releaseId = activeCatalogReleaseId(snapshot);
  const request: ReadRequest = {
    catalogId: snapshot.id,
    catalogSha256: snapshot.identity.catalogSha256,
    ...resolveCatalogDatasetBinding(snapshot, {
      datasetRef: placeOf(entry.id).dataset,
      ...(releaseId ? { releaseId } : {}),
    }),
    columns: [column, ...given],
    filters: [{ column, op: 'contains', value: named.last }],
    limit: pageRows,
  };
  let cursor: string | undefined;
  for (let page = 0; page < mostPages; page += 1) {
    const result = (await read(cursor ? { ...request, cursor } : request, {
      signal,
    })) as ReadResult;
    const text = (row: Record<string, unknown>, name: string) =>
      typeof row[name] === 'string' ? row[name] : '';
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

/** The tables of people with a row for the person who was named. A table that doesn't answer in time is left out. */
export async function tablesWithPerson(
  query: string,
  entries: (Table & { rows?: boolean; kept?: unknown })[],
  { snapshot, read }: Reader,
): Promise<string[]> {
  const meant = peopleTables(query, entries);
  if (!meant) return [];
  const signal = AbortSignal.timeout(patienceMs);
  const late = new Promise<false>((resolve) =>
    signal.addEventListener('abort', () => resolve(false), { once: true }),
  );
  /* Each catalog is opened once, because the store refuses a third at a time. */
  const opened = new Map<string, Promise<CatalogSnapshot>>();
  const found = await Promise.all(
    meant.tables.map(async (table) => {
      const { catalog } = placeOf(table.entry.id);
      const open = opened.get(catalog) ?? snapshot(catalog);
      opened.set(catalog, open);
      const has = open
        .then((snap) => hasPerson(table, meant.named, snap, read, signal))
        .catch((error: unknown) => {
          if (!signal.aborted)
            console.error(`people: ${table.entry.id} could not be looked in`, error);
          return false;
        });
      return (await Promise.race([has, late])) ? [table.entry.id] : [];
    }),
  );
  return found.flat();
}
