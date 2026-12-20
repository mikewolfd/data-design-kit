import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { fail, loadCrossStackOntologyData, ontologyResultBudget } from '../../server/shared';

const MAX_CONCEPTS_FILTER = 64;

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

    const rawView = url.searchParams.get('view')?.trim();
    if (rawView && rawView !== 'index') {
      fail('invalid_request', "Query parameter 'view' must be 'index'.", 400);
    }
    const view = rawView === 'index' ? ('index' as const) : undefined;

    const rawConceptsParams = url.searchParams.getAll('concepts');
    let concepts: string[] | undefined;
    if (rawConceptsParams.length > 0) {
      const parsed: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawConceptsParams) {
        for (const part of raw.split(',')) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          if (trimmed.length > 2048) {
            fail('invalid_request', "Each URI in 'concepts' must be at most 2048 characters.", 400);
          }
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            parsed.push(trimmed);
            if (parsed.length > MAX_CONCEPTS_FILTER) {
              fail(
                'invalid_request',
                `Query parameter 'concepts' supports at most ${MAX_CONCEPTS_FILTER} URIs.`,
                400,
              );
            }
          }
        }
      }
      if (parsed.length > 0) concepts = parsed;
    }

    const { allFailed, result, unavailable } = await loadCrossStackOntologyData(
      container.catalogService,
      { concept, concepts, catalogId, kind, sharedOnly, view },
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
