import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { json, withApi } from '../../server/http';
import { fail, loadCrossStackOntologyData, ontologyResultBudget } from '../../server/shared';

const MAX_CONCEPTS_FILTER = 64;
const MAX_CONCEPTS_RAW_CHARS = 16_384;
const MAX_PARAM_CHARS = 2048;

function parseConceptsQuery(rawSearch: string): string[] | undefined {
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!query) return undefined;
  const rawSegments: string[] = [];
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, '%20'));
    } catch {
      continue;
    }
    if (key === 'concepts') {
      rawSegments.push(eq >= 0 ? pair.slice(eq + 1) : '');
    }
  }
  if (rawSegments.length === 0) return undefined;

  let rawChars = 0;
  let rawTokenCount = 0;
  const parsed: string[] = [];
  const seen = new Set<string>();
  for (const rawSeg of rawSegments) {
    rawChars += rawSeg.length;
    if (rawChars > MAX_CONCEPTS_RAW_CHARS) {
      fail(
        'invalid_request',
        `Query parameter 'concepts' exceeds maximum length of ${MAX_CONCEPTS_RAW_CHARS} characters.`,
        400,
      );
    }
    for (const rawTok of rawSeg.split(',')) {
      rawTokenCount += 1;
      if (rawTokenCount > MAX_CONCEPTS_FILTER) {
        fail(
          'invalid_request',
          `Query parameter 'concepts' supports at most ${MAX_CONCEPTS_FILTER} URIs.`,
          400,
        );
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawTok.replace(/\+/g, '%20'));
      } catch {
        fail('invalid_request', "Query parameter 'concepts' contains invalid percent-encoding.", 400);
      }
      const trimmed = decoded.trim();
      if (!trimmed) continue;
      if (trimmed.length > MAX_PARAM_CHARS) {
        fail(
          'invalid_request',
          `Each URI in 'concepts' must be at most ${MAX_PARAM_CHARS} characters.`,
          400,
        );
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        parsed.push(trimmed);
      }
    }
  }
  if (parsed.length === 0) {
    fail(
      'invalid_request',
      "Query parameter 'concepts' must contain at least one non-empty concept URI.",
      400,
    );
  }
  return parsed;
}

export const GET: APIRoute = ({ url, locals, request }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const rawConcept = url.searchParams.get('concept');
    if (rawConcept !== null && rawConcept.length > MAX_PARAM_CHARS) {
      fail(
        'invalid_request',
        `Query parameter 'concept' must be at most ${MAX_PARAM_CHARS} characters.`,
        400,
      );
    }
    const concept = rawConcept?.trim() || undefined;

    const rawCatalogId = url.searchParams.get('catalogId');
    if (rawCatalogId !== null && rawCatalogId.length > MAX_PARAM_CHARS) {
      fail(
        'invalid_request',
        `Query parameter 'catalogId' must be at most ${MAX_PARAM_CHARS} characters.`,
        400,
      );
    }
    const catalogId = rawCatalogId?.trim() || undefined;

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

    const concepts = parseConceptsQuery(url.search);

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
