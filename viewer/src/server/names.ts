/** Which of a table's columns lead to a named thing in another table, and how to read its name. */
import { matchesCatalogPin } from '../lib/catalog-pin';
import { isLinking } from '../lib/linking';
import { titleOf } from '../lib/display';
import { whenClauses } from '../domain/row-actions';
import { nameFields, type Linked, type NameLink } from '../lib/screens/named';
import type { CatalogDataset, CatalogSnapshot, ExactBinding, FieldPath } from '../domain/types';
import type { CatalogServicePort } from './ports';
import { datasetKeyIndexes } from './key-index';
import { representationFiles } from './read-binding';
import { recordRoutes, usableRoutes } from './record-links';

/** The largest table searched from end to end for a few names. A key index makes any size quick. */
const mostRows = 1_000_000;

const columnsOf = (snapshot: CatalogSnapshot, dataset: CatalogDataset) =>
  (snapshot.definitions?.[dataset.alias]?.properties ?? [])
    .filter(({ logicalType }) => !logicalType || logicalType === 'string')
    .map(({ name }) => name);

function isKey(snapshot: CatalogSnapshot, dataset: CatalogDataset, fields: string[]): boolean {
  return snapshot.catalog.identities.some(
    (identity) =>
      identity.kind === 'key' &&
      [dataset.id, dataset.alias].includes(identity.dataset) &&
      identity.fields.length === fields.length &&
      identity.fields.every(
        ({ path }) => path.length === 1 && 'field' in path[0]! && fields.includes(path[0].field),
      ),
  );
}

function rowsIn(snapshot: CatalogSnapshot, binding: ExactBinding): number | undefined {
  const resource = snapshot.catalog.representations.find(
    ({ id }) => id === binding.representationId,
  );
  if (!resource) return undefined;
  if (resource.rowCount !== undefined) return resource.rowCount;
  const counts = representationFiles(snapshot, resource).map(({ rowCount }) => rowCount);
  return counts.some((rows) => rows === undefined)
    ? undefined
    : counts.reduce<number>((sum, rows) => sum + rows!, 0);
}

export async function namedColumns(
  store: Pick<CatalogServicePort, 'list' | 'snapshot'>,
  snapshot: CatalogSnapshot,
  datasetId: string,
  releaseId?: string,
  signal?: AbortSignal,
  /** Links within this catalog only, which opens no other. */
  within = false,
): Promise<{ links: NameLink[]; incomplete: boolean }> {
  const { routes, incomplete } = await recordRoutes(
    store,
    snapshot,
    datasetId,
    { direction: 'forward', ...(within ? { targetCatalogId: snapshot.id } : {}) },
    signal,
  );
  const own = snapshot.catalog.datasets.find(
    ({ id, alias }) => id === datasetId || alias === datasetId,
  )!;
  const ownName = nameFields(columnsOf(snapshot, own), own.alias).length > 0;
  /* Only a link to exactly one row can say what an ID stands for. */
  const usable = [...usableRoutes(snapshot, routes, releaseId)].filter(
    ({ route, destination, sourceFields, targetFields }) =>
      isKey(route.target, destination, targetFields) &&
      /* A table that names its own rows needs no other to name them. */
      !(ownName && isKey(snapshot, own, sourceFields)),
  );
  const alone = new Set(
    usable.flatMap(({ sourceFields }) => (sourceFields.length === 1 ? sourceFields : [])),
  );
  const links = usable.map(
    ({ route, destination, binding, sourceFields, targetFields }): NameLink & { rows: number } => {
      const { target, from } = route;
      const rows = rowsIn(target, binding);
      const indexed = datasetKeyIndexes(target.catalog, destination.id).some(({ columns }) =>
        columns.slice(0, targetFields.length).every((name) => targetFields.includes(name)),
      );
      return {
        /* The part of a longer key that no other link explains is the one this link is about. */
        column: sourceFields.find((name) => !alone.has(name)) ?? sourceFields.at(-1)!,
        sourceFields,
        targetFields,
        ...(from.when ? { when: from.when } : {}),
        catalogId: target.id,
        catalogSha256: target.identity.catalogSha256,
        binding,
        dataset: destination.alias,
        title: titleOf(destination),
        names: nameFields(columnsOf(target, destination), destination.alias),
        way:
          rows !== undefined && rows > mostRows && !indexed
            ? 'large'
            : indexed || targetFields.length > 1
              ? 'each'
              : 'together',
        rows: rows ?? Infinity,
      };
    },
  );
  /* A named thing before a bare record, then this catalog's own table, then the smaller one. */
  const local = (link: NameLink) => Number(link.catalogId === snapshot.id);
  links.sort(
    (a, b) =>
      Number(b.names.length > 0) - Number(a.names.length > 0) ||
      local(b) - local(a) ||
      a.rows - b.rows,
  );
  return { links: links.map(({ rows: _, ...link }) => link), incomplete };
}

const topField = (path: FieldPath): string | undefined =>
  path.length === 1 && 'field' in path[0]! ? path[0].field : undefined;

/** Room on a page of few columns for the things its rows are about, and for all that a linking table joins. */
const mostShown = { usual: 2, linking: 4 };

export async function linkedColumns(
  store: Pick<CatalogServicePort, 'list' | 'snapshot'>,
  snapshot: CatalogSnapshot,
  datasetId: string,
): Promise<Linked> {
  const { links } = await namedColumns(store, snapshot, datasetId, undefined, undefined, true);
  const named = links.filter(({ names, way }) => names.length > 0 && way !== 'large');
  const start = snapshot.catalog.datasets.find(({ id }) => id === datasetId);
  const joins = start !== undefined && isLinking(start);
  /* Links to other catalogs need their columns too, though only the page's reader can open those. */
  const ends = [
    ...snapshot.catalog.relationships.map(({ source }) => source),
    ...(snapshot.federation?.links ?? [])
      .map(({ source }) => source)
      .filter(({ pin }) => matchesCatalogPin(pin, snapshot)),
  ].filter(({ dataset }) => dataset === start?.id || dataset === start?.alias);
  const carry = ends.flatMap(({ paths, when }) => [
    ...paths.map(topField).filter((name) => name !== undefined),
    ...whenClauses(when).map(({ field }) => field),
  ]);
  /* What a linking table joins is all it holds, so an end that can't be named still shows. */
  const show = [
    ...named.map(({ column }) => column),
    ...(joins ? ends.flatMap(({ paths }) => paths.map(topField)) : []),
  ].filter((name) => name !== undefined);
  return {
    ...(joins ? { joins } : {}),
    show: [...new Set(show)].slice(0, joins ? mostShown.linking : mostShown.usual),
    carry: [...new Set(carry)],
  };
}
