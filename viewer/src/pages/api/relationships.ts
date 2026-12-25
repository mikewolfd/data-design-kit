import type { APIRoute } from 'astro';
import { isObject } from '../../domain/exact';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import { offeredViews } from '../../server/combined-view';
import { discoverRecordLinks } from '../../server/record-links';
import { boundedText, fail, resultBudget } from '../../server/shared';

export const GET: APIRoute = ({ url, request, locals }) =>
  withApi(async () => {
    const { catalogService, objectStore } = await resolveRequestContainer(locals);
    const catalogId = url.searchParams.get('catalogId');
    const datasetId = url.searchParams.get('datasetId');
    boundedText(catalogId, 'catalogId');
    boundedText(datasetId, 'datasetId');
    const snapshot = await catalogService.snapshot(catalogId, request.signal);
    if (snapshot.identity.catalogSha256 !== url.searchParams.get('catalogSha256'))
      fail('catalog_mismatch', 'Reopen this catalog before following links.', 409);
    const releaseId = url.searchParams.get('releaseId') ?? undefined;
    const [result, views] = await Promise.all([
      discoverRecordLinks(catalogService, snapshot, datasetId, releaseId, request.signal),
      offeredViews(catalogService, objectStore, snapshot, datasetId, request.signal),
    ]);
    return json(resultBudget(views.length ? { ...result, views } : result));
  });

// Only the identity of the link and the starting key are supplied by the
// browser. The server resolves both endpoints again before reading any data.
export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    if (!catalogService.rowAction)
      fail('action_unavailable', 'Record navigation is unavailable.', 501);
    const input = await body(request);
    if (
      !isObject(input) ||
      !isObject(input.binding) ||
      !isObject(input.row) ||
      !['forward', 'reverse'].includes(input.direction)
    )
      fail('invalid_request', 'Choose a record link.');
    for (const key of [
      'catalogId',
      'catalogSha256',
      'relationshipId',
      'targetCatalogId',
      'targetCatalogSha256',
    ])
      boundedText(input[key], key);
    for (const key of ['datasetId', 'versionId', 'representationId'])
      boundedText(input.binding[key], key);
    if (input.binding.releaseId !== undefined) boundedText(input.binding.releaseId, 'releaseId');
    const { catalogId, catalogSha256, direction, targetCatalogId, targetCatalogSha256, row } =
      input;
    return json(
      resultBudget(
        await catalogService.rowAction({
          catalogId,
          catalogSha256,
          direction,
          targetCatalogId,
          targetCatalogSha256,
          row,
          ...(input.indexPage !== undefined && { indexPage: input.indexPage }),
          ...(input.cursor !== undefined && { cursor: input.cursor }),
          action: {
            id: 'record-link',
            kind: 'follow_relationship',
            label: 'Follow relationship',
            context: input.binding,
            relationshipId: input.relationshipId,
          },
        }),
      ),
    );
  });
