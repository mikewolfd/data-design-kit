import type { APIRoute } from 'astro';
import { isObject } from '../../../domain/exact';
import {
  hasRefusedVisibilityRankFilter,
  hasRefusedVisibilityRankQueryParam,
  isNonPublicAudience,
  isNonPublicRequestScope,
} from '../../../lib/search-params';
import { resolveRequestContainer } from '../../../server/container';
import { body, json, withApi } from '../../../server/http';
import { disclosedDatasetColumns } from '../../../server/read-disclosure';
import { prepareSearchSnapshot } from '../../../server/search-routing';
import { fail } from '../../../server/shared';

const MAX_SECTION_URL_CHARS = 32_768;
const CACHE_IMMUTABLE = 'public, max-age=3600, immutable';

function checkInnerSectionUrlDisclosure(rawUrl: string): void {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) return;
  const hashIdx = rawUrl.indexOf('#', qIdx);
  const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      continue;
    }
    if ((key === 'audienceScope' || key === 'audience_scope') && val !== 'public') {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    if (key.toLowerCase() === 'visibility_rank' && val !== '0') {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
  }
}

function extractInnerFieldParam(rawUrl: string): string | undefined {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) return undefined;
  const hashIdx = rawUrl.indexOf('#', qIdx);
  const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    try {
      const key = decodeURIComponent(part.slice(0, eq).replace(/\+/g, ' '));
      if (key === 'field') {
        const val = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' ')).trim();
        return val || undefined;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function handlePassageSection(
  request: Request,
  locals: unknown,
  rawCatalogId: unknown,
  rawUrl: unknown,
  rawPayload?: Record<string, unknown>,
): Promise<Response> {
  if (typeof rawUrl === 'string') {
    checkInnerSectionUrlDisclosure(rawUrl);
  }
  const catalogId = typeof rawCatalogId === 'string' ? rawCatalogId.trim() : '';
  const sectionUrl = typeof rawUrl === 'string' ? rawUrl : '';
  if (!catalogId) {
    fail('invalid_search_request', 'Passage section request requires a non-empty catalogId.', 400);
  }
  if (!sectionUrl || sectionUrl.length > MAX_SECTION_URL_CHARS) {
    fail('invalid_section_url', 'Passage section request requires a valid section url.', 400);
  }
  const innerField = extractInnerFieldParam(sectionUrl);
  const container = await resolveRequestContainer(locals);
  const snapshot = await prepareSearchSnapshot(
    container.catalogService,
    catalogId,
    request.signal,
    rawPayload ?? {},
  );
  if (snapshot.audience !== 'public') {
    fail(
      'disclosure_refused',
      'Access to this index resource was refused by disclosure policy.',
      403,
    );
  }
  if ('fullSnapshot' in snapshot) {
    if (innerField) {
      const withheldAnywhere = snapshot.catalog.datasets.some((ds) =>
        ds.withheldColumns.includes(innerField),
      );
      const disclosedAnywhere = snapshot.catalog.datasets.some((ds) => {
        const cols = disclosedDatasetColumns(snapshot, ds.id, true);
        return Boolean(cols?.size && cols.has(innerField));
      });
      if (withheldAnywhere || !disclosedAnywhere) {
        fail(
          'disclosure_refused',
          'Requested section field is withheld from this catalog view.',
          403,
        );
      }
    } else if (
      snapshot.catalog.datasets.some(
        (ds) => ds.disclosure === 'withheld' || ds.withheldColumns.length > 0,
      )
    ) {
      fail(
        'disclosure_refused',
        'Whole-record section reading refused because a dataset has withheld columns.',
        403,
      );
    }
  }
  const engine =
    snapshot.rowSearchUrl && container.rowSearch ? container.rowSearch : container.searchEngine;
  if (typeof engine.passageSection !== 'function') {
    fail(
      'search_not_supported',
      'This catalog does not support passage section reading.',
      501,
    );
  }
  const result = await engine.passageSection(
    { catalogId, url: sectionUrl },
    { snapshot, audience: snapshot.audience, signal: request.signal },
  );
  if (isNonPublicAudience(result.payload)) {
    fail(
      'disclosure_refused',
      'Access to this index resource was refused by disclosure policy.',
      403,
    );
  }
  const cacheControl =
    result.cacheControl === CACHE_IMMUTABLE ? CACHE_IMMUTABLE : 'no-store';
  return json(result.payload, 200, { 'cache-control': cacheControl });
}

export const GET: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url);
    } catch {
      return fail('invalid_section_url', 'Malformed request URL.', 400);
    }
    if (
      isNonPublicRequestScope(request, parsedUrl) ||
      hasRefusedVisibilityRankQueryParam(parsedUrl)
    ) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const catalogIds = parsedUrl.searchParams.getAll('catalogId');
    const urls = parsedUrl.searchParams.getAll('url');
    for (const candidateUrl of urls) {
      checkInnerSectionUrlDisclosure(candidateUrl);
    }
    if (catalogIds.length > 1 || urls.length > 1) {
      fail('invalid_section_url', 'Duplicate catalogId or url parameter.', 400);
    }
    return handlePassageSection(request, locals, catalogIds[0], urls[0]);
  });

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(request.url);
    } catch {
      parsedUrl = undefined;
    }
    if (
      isNonPublicRequestScope(request, parsedUrl) ||
      (parsedUrl && hasRefusedVisibilityRankQueryParam(parsedUrl))
    ) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    const rawPayload: unknown = await body(request);
    if (!isObject(rawPayload)) {
      fail('invalid_search_request', 'Passage section request body must be a JSON object.', 400);
    }
    if (isNonPublicAudience(rawPayload) || hasRefusedVisibilityRankFilter(rawPayload)) {
      fail(
        'disclosure_refused',
        'Access to this index resource was refused by disclosure policy.',
        403,
      );
    }
    return handlePassageSection(request, locals, rawPayload.catalogId, rawPayload.url, rawPayload);
  });
