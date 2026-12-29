import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import { ReadTrace } from '../../server/read-trace';

export const POST: APIRoute = async ({ request, locals }) => {
  const trace = request.headers.get('X-DDK-Trace') === 'ranges' ? new ReadTrace() : undefined;
  const response = await withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    if (trace) trace.containerMs = trace.elapsed();
    /* Someone who leaves, or presses another heading, ends the read. */
    const { signal } = request;
    return json(await catalogService.read(await body(request), { trace, signal, askServer: true }));
  });
  trace?.write(response.headers);
  return response;
};
