import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../../server/container';
import { json, withApi } from '../../../../server/http';
import { compactById } from '../../../../server/screens';

/** The short list search reads: titles, row meanings and column names, without the full catalog. */
export const GET: APIRoute = ({ params, locals }) =>
  withApi(async () => {
    const view = await compactById(await resolveRequestContainer(locals), params.id ?? '');
    const near = new Map<string, Set<string>>();
    for (const { from, to } of view.joins)
      for (const [one, other] of [
        [from, to],
        [to, from],
      ] as const)
        near.set(one, (near.get(one) ?? new Set()).add(other));
    return json({
      publisher: view.title,
      searchable: view.searchable,
      entries: view.entries.map((entry) => ({ ...entry, joins: near.get(entry.id)?.size ?? 0 })),
    });
  });
