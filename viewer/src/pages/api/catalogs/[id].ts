import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';

export const GET: APIRoute = ({ params, url, request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const { definitions: _derivedDefinitions, ...snapshot } = await catalogService.snapshot(
      params.id ?? '',
    );
    if (
      url?.searchParams?.get('compact') === '1' ||
      request?.headers?.get('x-ddk-compact') === '1'
    ) {
      return json({
        ...snapshot,
        report: {
          ...snapshot.report,
          checks: [],
          checksDeferred: true,
          checkCount: snapshot.report.checks.length,
        },
      });
    }
    return json(snapshot);
  });
