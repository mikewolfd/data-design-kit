import type { CatalogSnapshot, FieldPath } from '../domain/types';
import { publishedList } from '../lib/catalog-pin';
import type { CombinedView, ViewOffer, ViewSource } from '../lib/offers';
import { checkSource, stale } from './index-sources';
import { openIndex, rangePage } from './indexed-view';
import type { CatalogServicePort, ObjectByteStorePort } from './ports';
import { disclosedDatasetFieldPaths } from './read-disclosure';
import { boundedText, fail, LIMITS } from './shared';

const viewsOf = (service: Pick<CatalogServicePort, 'offers'>) => service.offers?.()?.views ?? [];

/** The combined views that start from this table and have an index made from the files selected now. */
export async function offeredViews(
  service: Pick<CatalogServicePort, 'snapshot' | 'offers'>,
  store: ObjectByteStorePort | undefined,
  snapshot: CatalogSnapshot,
  datasetId: string,
  signal: AbortSignal,
  fetchHead: typeof fetch = fetch,
): Promise<ViewOffer[]> {
  if (!store || !publishedList(snapshot)) return [];
  const alias = snapshot.catalog.datasets.find(({ id }) => id === datasetId)?.alias;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.deadlineMs)]);
  const found = await Promise.all(
    viewsOf(service).map(async (view) => {
      const { id, words, columns, link, sources } = view;
      const from = sources.find(
        ({ catalog, directory }) => catalog === snapshot.id && directory.dataset === alias,
      )?.directory.name;
      if (!from) return [];
      try {
        const { index } = await openIndex(store, id, view.recipe, bounded);
        await checkView(view, service, index, bounded, fetchHead);
        return [{ id, words, columns, ...(link ? { link } : {}), from }];
      } catch {
        // An index that is missing, or made from older files, must not block ordinary relationship discovery.
        return [];
      }
    }),
  );
  return found.flat();
}

/** The columns an index was made from, checked for disclosure one by one. */
function checkNested(snapshot: CatalogSnapshot, datasetId: string, groups: ViewSource['groupsIn']) {
  if ('json' in groups) return;
  const paths = disclosedDatasetFieldPaths(snapshot, datasetId);
  for (const child of [groups.name, groups.id]) {
    const path: FieldPath = [{ field: groups.list }, { each: true }, { field: child }];
    if (!paths?.some((known) => JSON.stringify(known) === JSON.stringify(path)))
      fail('disclosure_refused', 'A field this view was made from is withheld.', 403);
  }
}

async function checkView(
  { columns, sources: from }: CombinedView,
  service: Pick<CatalogServicePort, 'snapshot'>,
  { sources, digests }: Awaited<ReturnType<typeof openIndex>>['index'],
  signal: AbortSignal,
  fetchHead: typeof fetch,
) {
  await Promise.all(
    from.map(async ({ catalog, dataset, directory, groupsIn }) => {
      const snapshot = await service.snapshot(catalog, signal);
      if (
        snapshot.id !== catalog ||
        snapshot.mode !== 'application' ||
        !snapshot.capabilities.read ||
        !publishedList(snapshot)
      )
        stale();
      const check = (alias: string, names: string[]) => {
        const key = `${catalog}/${alias}`;
        if (!sources[key]) stale();
        if (alias === dataset) checkNested(snapshot, sources[key].binding.datasetId, groupsIn);
        return checkSource(snapshot, alias, sources[key], digests[key], names, signal, fetchHead);
      };
      await Promise.all([
        check(directory.dataset, [directory.name, directory.id]),
        check(dataset, [
          columns.id,
          columns.date,
          columns.kind,
          ...('json' in groupsIn ? [groupsIn.json] : []),
        ]),
      ]);
    }),
  );
}

/** One page of the records that name a group, after checking that the index still matches the selected files. */
export async function readCombinedView(
  service: Pick<CatalogServicePort, 'snapshot' | 'offers'>,
  store: ObjectByteStorePort,
  params: URLSearchParams,
  signal: AbortSignal,
  fetchHead: typeof fetch = fetch,
) {
  const catalog = params.get('catalogId');
  const key = params.get('key');
  boundedText(key, 'key');
  const rawOffset = params.get('offset') ?? '0';
  const view = viewsOf(service).find(({ id }) => id === params.get('view'));
  const start = view?.sources.find((source) => source.catalog === catalog);
  if (!view || !start || !/^\d+$/.test(rawOffset))
    fail('invalid_request', 'Choose a view this site offers, and a table it starts from.');
  const opened = await openIndex(store, view.id, view.recipe, signal);
  const origin = opened.index.sources[`${catalog}/${start.directory.dataset}`];
  if (
    origin?.catalogSha256 !== params.get('catalogSha256') ||
    origin.binding.versionId !== params.get('versionId') ||
    origin.binding.representationId !== params.get('representationId') ||
    (params.has('releaseId') && origin.binding.releaseId !== params.get('releaseId'))
  )
    fail('catalog_mismatch', 'Reopen the selected row.', 409);
  await checkView(view, service, opened.index, signal, fetchHead);
  return rangePage(
    store,
    opened,
    view.words.group,
    key,
    Number(rawOffset),
    params.get('version'),
    signal,
  );
}
