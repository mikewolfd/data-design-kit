import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';

export const GET: APIRoute = ({ params, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const { definitions: _derivedDefinitions, ...snapshot } = await catalogService.snapshot(
      params.id ?? '',
    );
    return json(snapshot);
  });
