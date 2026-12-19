import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { fail, loadCrossStackOntologyData, ontologyResultBudget } from '../../server/shared';

export const GET: APIRoute = ({ url, locals, request }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const concept = url.searchParams.get('concept')?.trim() || undefined;
    const catalogId = url.searchParams.get('catalogId')?.trim() || undefined;
    const rawKind = url.searchParams.get('kind')?.trim();
    if (rawKind && rawKind !== 'identifier' && rawKind !== 'attribute') {
      fail('invalid_request', "Query parameter 'kind' must be 'identifier' or 'attribute'.", 400);
    }
    const kind =
      rawKind === 'identifier' || rawKind === 'attribute' ? rawKind : undefined;

    const rawShared = url.searchParams.get('sharedOnly')?.trim().toLowerCase();
    let sharedOnly = false;
    if (rawShared === '1' || rawShared === 'true') {
      sharedOnly = true;
    } else if (rawShared !== undefined && rawShared !== '' && rawShared !== '0' && rawShared !== 'false') {
      fail('invalid_request', "Query parameter 'sharedOnly' must be a boolean.", 400);
    }

    const { allFailed, result, unavailable } = await loadCrossStackOntologyData(
      container.catalogService,
      { concept, catalogId, kind, sharedOnly },
      { signal: request?.signal },
    );

    if (allFailed) {
      return json(
        ontologyResultBudget({
          error: {
            code: 'ontology_unavailable',
            message: 'All catalog snapshots failed to load for ontology aggregation.',
          },
          unavailable,
        }),
        503,
      );
    }

    return json(ontologyResultBudget({ status: 'ok', ...result, unavailable }));
  });
