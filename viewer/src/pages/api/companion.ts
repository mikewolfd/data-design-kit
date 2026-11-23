import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../server/container';
import { withApi } from '../../server/http';

export const GET: APIRoute = ({ url, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const path = url.searchParams.get('path') ?? '';
    const bytes = await catalogService.companion(
      url.searchParams.get('catalogId') ?? '',
      url.searchParams.get('catalogSha256') ?? '',
      path,
    );
    return new Response(new Uint8Array(bytes), {
      headers: {
        'content-type': path.endsWith('.json')
          ? 'application/json; charset=utf-8'
          : 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });
