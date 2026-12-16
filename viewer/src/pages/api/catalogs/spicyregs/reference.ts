import type { APIRoute } from 'astro';
import { spicyRegsReference as reference } from '../../../../../deployments/spicygov';
import { isObject } from '../../../../domain/exact';
import { resolveRequestContainer } from '../../../../server/container';
import { json, withApi } from '../../../../server/http';
import {
  activeCatalogReleaseId,
  resolveCatalogDatasetBinding,
} from '../../../../server/read-binding';
import { boundedText, fail, LIMITS, resultBudget } from '../../../../server/shared';

const digest = /^[a-f0-9]{64}$/;

function referencePage(url: URL) {
  if (url.search.length > LIMITS.requestBytes)
    fail('request_budget', 'The request exceeds the supported byte budget.', 413);
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (
      !['datasetId', 'cursor', 'catalogSha256', 'fileVersion'].includes(key) ||
      params.getAll(key).length !== 1
    )
      fail('invalid_request', 'Unsupported or repeated reference parameter.');
  }
  const datasetId = params.get('datasetId') ?? '';
  const location = reference.files.get(datasetId);
  if (!location) fail('invalid_request', 'Choose an available SpicyRegs reference table.');
  const cursor = params.get('cursor');
  const pin = params.get('catalogSha256');
  const fileVersion = params.get('fileVersion');
  if (cursor !== null || pin !== null || fileVersion !== null) {
    if (!pin || !digest.test(pin) || !fileVersion || !digest.test(fileVersion))
      fail('invalid_request', 'Supply both the catalog SHA-256 and file version when paging.');
  }
  if (cursor !== null) boundedText(cursor, 'cursor');
  return { datasetId, location, cursor, pin, fileVersion };
}

export const GET: APIRoute = async ({ url, request, locals }) => {
  const origin = request.headers.get('origin');
  const response = await withApi(async () => {
    if (origin !== null && origin !== reference.origin)
      fail('origin_refused', 'This origin cannot read the reference tables.', 403);
    const { datasetId, location, cursor, pin, fileVersion } = referencePage(url);
    const { provider, catalogService } = await resolveRequestContainer(locals);
    if (provider !== 'cloudflare')
      fail('reference_unavailable', 'Public reference tables are unavailable here.', 404);
    const catalogId = reference.registration;
    const snapshot = await catalogService.snapshot(catalogId, request.signal);
    const {
      catalog,
      identity: { catalogSha256 },
    } = snapshot;
    if (
      snapshot.id !== catalogId ||
      catalog.id !== reference.catalogId ||
      snapshot.mode !== 'application' ||
      snapshot.audience !== 'public' ||
      catalog.audience !== 'public' ||
      !snapshot.capabilities.read
    )
      fail('reference_unavailable', 'The public SpicyRegs catalog is unavailable.', 403);
    if (pin !== null && pin !== catalogSha256)
      fail('catalog_mismatch', 'The catalog changed. Reopen the table from the first page.', 409);

    const releaseId = activeCatalogReleaseId(snapshot);
    const selection = catalog.currentSelection;
    if (
      !releaseId ||
      !selection ||
      !catalog.selections.some(
        (s) =>
          s.authority === selection.authority &&
          s.purpose === selection.purpose &&
          s.release === releaseId,
      )
    )
      fail('release_mismatch', 'SpicyRegs has no complete selected release.', 409);
    const binding = resolveCatalogDatasetBinding(snapshot, { datasetRef: datasetId, releaseId });
    const rep = catalog.representations.find((r) => r.id === binding.representationId);
    if (
      binding.datasetId !== datasetId ||
      rep?.sourceMode !== 'live_external' ||
      rep.location !== location ||
      rep.members?.length
    )
      fail('reference_unavailable', 'The reviewed live SpicyRegs file is unavailable.', 403);

    const result = await catalogService.read(
      { catalogId, catalogSha256, ...binding, limit: 10, ...(cursor !== null ? { cursor } : {}) },
      { signal: request.signal, liveFile: { expectedVersion: fileVersion ?? undefined } },
    );
    if (
      !isObject(result) ||
      Object.entries(binding).some(([key, value]) => result.binding?.[key] !== value) ||
      (result.status === 'ok' &&
        (result.sourceMode !== 'live_external' ||
          typeof result.fileVersion !== 'string' ||
          !digest.test(result.fileVersion) ||
          (fileVersion !== null && result.fileVersion !== fileVersion)))
    )
      fail('binding_mismatch', 'The reader did not return the requested live table.', 409);
    return json(resultBudget({ ...result, catalogId, catalogSha256 }));
  });
  response.headers.append('Vary', 'Origin');
  if (origin === reference.origin) response.headers.set('Access-Control-Allow-Origin', origin);
  return response;
};
