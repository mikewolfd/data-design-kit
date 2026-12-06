import { catalogRouteMetadata } from '../../../server/catalog-routes';
import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';

export const GET: APIRoute = ({ params, url, request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const loaded = await catalogService.snapshot(params.id ?? '');
    const { definitions: _derivedDefinitions, ...snapshot } = loaded;
    const metadata = { ...snapshot, ...catalogRouteMetadata(loaded) };
    if (
      url?.searchParams?.get('compact') === '1' ||
      request?.headers?.get('x-ddk-compact') === '1'
    ) {
      return json({
        ...metadata,
        report: {
          ...snapshot.report,
          checks: [],
          checksDeferred: true,
          checkCount: snapshot.report.checks.length,
        },
      });
    }
    return json(metadata);
  });
