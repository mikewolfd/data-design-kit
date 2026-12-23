import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { namedColumns } from '../../server/names';
import { boundedText, fail, resultBudget } from '../../server/shared';

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const catalogId = url.searchParams.get('catalogId');
    const datasetId = url.searchParams.get('datasetId');
    boundedText(catalogId, 'catalogId');
    boundedText(datasetId, 'datasetId');
    const snapshot = await catalogService.snapshot(catalogId, request.signal);
    if (snapshot.identity.catalogSha256 !== url.searchParams.get('catalogSha256'))
      fail('catalog_mismatch', 'Reopen this catalog before looking up names.', 409);
    const releaseId = url.searchParams.get('releaseId') ?? undefined;
    return json(
      resultBudget(
        await namedColumns(catalogService, snapshot, datasetId, releaseId, request.signal),
      ),
    );
  });
