import { labelOf } from '../../../../lib/screens/counts';
import type { APIRoute } from 'astro';
import { datasetView, findDataset, type Asked } from '../../../../lib/screens/dataset-view';
import { resolveRequestContainer } from '../../../../server/container';
import { disclosedExactKeyMetadata, disclosedGraphMetadata } from '../../../../server/graph-query';
import { json, withApi } from '../../../../server/http';
import { compactById } from '../../../../server/screens';
import { boundedText, fail } from '../../../../server/shared';
import type { RowSource } from '../../../../lib/screens/row-source';

/** The little a page needs to open one row of a table and name what it holds. */
export const GET: APIRoute = ({ params, url, locals, request }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    const name = url.searchParams.get('dataset');
    boundedText(name, 'dataset');
    const id = params.id ?? '';
    const snapshot = await container.catalogService.snapshot(id, request.signal);
    const dataset = findDataset(snapshot, name);
    if (!dataset) fail('dataset_not_found', 'This catalog has no dataset by that name.', 404);
    const asked: Asked = { catalog: id, dataset: name };
    for (const key of ['version', 'resource', 'release'] as const) {
      const value = url.searchParams.get(key);
      if (value) asked[key] = value;
    }
    const view = datasetView(snapshot, dataset, asked, url.origin);
    const own = await compactById(container, id);
    const entries = new Map(own.entries.map((entry) => [entry.id, entry]));
    const near = new Set(
      own.joins.flatMap((join) =>
        join.from === view.key ? [join.to] : join.to === view.key ? [join.from] : [],
      ),
    );
    const supportsGraph = container.graphQuery?.supportsCatalog
      ? container.graphQuery.supportsCatalog(snapshot)
      : Boolean(container.graphQuery?.isConfigured() && snapshot.graphIndexUrl);
    const graph = supportsGraph ? disclosedGraphMetadata(snapshot) : undefined;
    const exactKeyOffer = container.catalogService
      .offers?.()
      ?.exactKeyIndex.find((entry) => entry.catalog === snapshot.id);
    const exactResolveClient = container.exactResolve as
      | (NonNullable<typeof container.exactResolve> & {
          supportsCatalog?: (snap: typeof snapshot) => boolean;
        })
      | undefined;
    const supportsExact = exactResolveClient?.supportsCatalog
      ? exactResolveClient.supportsCatalog(snapshot)
      : Boolean(exactResolveClient?.isConfigured() && (snapshot.exactKeyUrl || exactKeyOffer));
    const exactKey = supportsExact
      ? disclosedExactKeyMetadata(snapshot, exactKeyOffer)
      : undefined;
    const source: RowSource = {
      place: { ...view.place, dataset: dataset.alias },
      title: view.title,
      publisher: view.publisher,
      known: view.columns.map(labelOf),
      ...(view.row ? { row: view.row } : {}),
      keys: view.keys,
      structured: view.structured,
      follows: view.follows,
      noRows: view.noRows,
      ...(view.read ? { read: view.read } : {}),
      closed: [...near].flatMap((key) => {
        const entry = entries.get(key);
        return entry && !entry.rows ? [{ key, title: entry.title }] : [];
      }),
      ...(graph && Object.keys(graph.datasets).length > 0 ? { graph } : {}),
      ...(exactKey && Object.keys(exactKey.datasets).length > 0 ? { exactKey } : {}),
    };
    return json(source);
  });
