import { federationForSnapshot } from '../../deployments/spicygov';
import type { CatalogSnapshot } from '../domain/types';
import { openIndex, rangePage } from './indexed-view';
import type { CatalogServicePort, ObjectByteStorePort } from './ports';
import { checkSource, stale } from './index-sources';
import { disclosedDatasetFieldPaths } from './read-disclosure';
import { boundedText, fail } from './shared';

const catalogs = ['spicygov', 'spicyregs'];
const tables = ['fcc-proceedings', 'fcc-filings'];
const view = 'fcc-filings';

export async function offersFilings(
  store: ObjectByteStorePort | undefined,
  snapshot: CatalogSnapshot,
  datasetId: string,
) {
  if (
    !store ||
    !catalogs.includes(snapshot.id) ||
    !federationForSnapshot(snapshot) ||
    !snapshot.catalog.datasets.some((d) => d.id === datasetId && d.alias === 'fcc-proceedings')
  )
    return false;
  try {
    return !!(await store.head('ddk-indexes/fcc-filings/current.json')).size;
  } catch {
    // An optional index must not block ordinary relationship discovery.
    return false;
  }
}

export async function readFilings(
  service: Pick<CatalogServicePort, 'snapshot'>,
  store: ObjectByteStorePort,
  params: URLSearchParams,
  signal: AbortSignal,
  fetchHead: typeof fetch = fetch,
) {
  const catalog = params.get('catalogId');
  const key = params.get('proceeding');
  boundedText(key, 'proceeding');
  const rawOffset = params.get('offset') ?? '0';
  if (!catalog || !catalogs.includes(catalog) || !/^\d+$/.test(rawOffset))
    fail('invalid_request', 'Choose a registered FCC proceeding.');
  const opened = await openIndex(store, view, 'fcc-filings-v2', signal);
  const { sources, digests } = opened.index;
  const origin = sources[catalog + '/fcc-proceedings'];
  if (
    origin?.catalogSha256 !== params.get('catalogSha256') ||
    origin.binding.versionId !== params.get('versionId') ||
    origin.binding.representationId !== params.get('representationId') ||
    (params.has('releaseId') && origin.binding.releaseId !== params.get('releaseId'))
  )
    fail('catalog_mismatch', 'Reopen the selected proceeding.', 409);
  await Promise.all(
    catalogs.map(async (id) => {
      const snapshot = await service.snapshot(id, signal);
      if (
        snapshot.id !== id ||
        snapshot.mode !== 'application' ||
        !snapshot.capabilities.read ||
        !federationForSnapshot(snapshot)
      )
        stale();
      await Promise.all(
        tables.map(async (alias) => {
          const name = id + '/' + alias;
          const src = sources[name];
          const columns =
            alias === 'fcc-proceedings'
              ? ['name', 'id_proceeding']
              : [
                  'id_submission',
                  'date_received',
                  'submission_type',
                  ...(id === 'spicygov' ? [] : ['proceeding_names_json']),
                ];
          if (id === 'spicygov' && alias === view) {
            const paths = disclosedDatasetFieldPaths(snapshot, src.binding.datasetId);
            for (const child of ['name', 'id_proceeding']) {
              const path = [{ field: 'proceedings' }, { each: true }, { field: child }];
              if (!paths?.some((p) => JSON.stringify(p) === JSON.stringify(path)))
                fail('disclosure_refused', 'Filing proceedings are withheld.', 403);
            }
          }
          await checkSource(snapshot, alias, src, digests[name], columns, signal, fetchHead);
        }),
      );
    }),
  );
  return rangePage(
    store,
    opened,
    'proceeding',
    key,
    Number(rawOffset),
    params.get('version'),
    signal,
  );
}
