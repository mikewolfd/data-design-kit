import { federationForSnapshot } from '../../deployments/spicygov';
import { isObject } from '../domain/exact';
import type { CatalogSnapshot } from '../domain/types';
import { openIndex, rangePage, type IndexedSource } from './indexed-view';
import type { CatalogServicePort, ObjectByteStorePort } from './ports';
import { activeCatalogReleaseId, resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetFieldPaths, enforceReadDisclosure } from './read-disclosure';
import { boundedText, checkedReadBinding, fail, LIMITS } from './shared';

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

function stale(): never {
  fail('index_stale', 'The FCC files changed. The filing list needs a new index.', 409);
}

function checkSource(
  snapshot: CatalogSnapshot,
  alias: string,
  source: IndexedSource,
  digest: string,
) {
  const releaseId = activeCatalogReleaseId(snapshot);
  if (
    !releaseId ||
    source?.catalogSha256 !== snapshot.identity.catalogSha256 ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    stale();
  const binding = resolveCatalogDatasetBinding(snapshot, { datasetRef: alias, releaseId });
  if (
    Object.entries(binding).some(([k, v]) => source.binding?.[k as keyof typeof binding] !== v) ||
    checkedReadBinding(snapshot, binding).refusal
  )
    stale();
  const { datasetId, representationId, versionId } = binding;
  const supported = snapshot.capabilities.readDatasetIds;
  if (supported && !supported.includes(datasetId)) stale();
  const rep = snapshot.catalog.representations.find((r) => r.id === representationId);
  const ref: unknown = snapshot.catalog.versions.find((v) => v.id === versionId)?.reference?.value;
  if (
    !rep?.location ||
    rep.members?.length ||
    source.location !== rep.location ||
    !isObject(ref) ||
    ref.location !== rep.location
  )
    stale();
  const gov = snapshot.id === 'spicygov';
  if (
    gov
      ? source.sha256 !== digest || ref.sha256 !== digest
      : rep.sourceMode !== 'live_external' || ref.sourceMode !== 'live_external'
  )
    stale();
  const columns =
    alias === 'fcc-proceedings'
      ? ['name', 'id_proceeding']
      : [
          'id_submission',
          'date_received',
          'submission_type',
          ...(gov ? [] : ['proceeding_names_json']),
        ];
  if (enforceReadDisclosure(snapshot, datasetId, columns, [], undefined).emptyRefusal)
    fail('disclosure_refused', 'FCC fields are withheld.', 403);
  if (gov && alias === view) {
    const paths = disclosedDatasetFieldPaths(snapshot, datasetId);
    for (const child of ['name', 'id_proceeding']) {
      const path = [{ field: 'proceedings' }, { each: true }, { field: child }];
      if (!paths?.some((p) => JSON.stringify(p) === JSON.stringify(path)))
        fail('disclosure_refused', 'Filing proceedings are withheld.', 403);
    }
  }
  return rep.location;
}

async function verifyLiveFile(
  url: string,
  src: IndexedSource,
  fetchHead: typeof fetch,
  signal: AbortSignal,
) {
  const head = await fetchHead(url, {
    method: 'HEAD',
    redirect: 'error',
    headers: { 'User-Agent': 'ddk-viewer/0.1' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(LIMITS.deadlineMs)]),
  }).catch(() => undefined);
  const etag = head?.headers.get('etag');
  const size = head?.headers.get('content-length');
  if (head?.status !== 200 || !etag || etag.startsWith('W/') || !size || !/^\d+$/.test(size))
    fail('index_unavailable', 'Could not check the current FCC files. Try again shortly.', 503);
  if (etag !== src.etag || size !== String(src.byteSize)) stale();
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
  const opened = await openIndex(store, view, 'fcc-filings-v1', signal);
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
          // Only contact a registered live URL after verifying both the lock and exact binding.
          const url = checkSource(snapshot, alias, src, digests[name]);
          if (id === 'spicygov') return;
          await verifyLiveFile(url, src, fetchHead, signal);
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
