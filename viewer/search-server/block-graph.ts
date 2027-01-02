import { graphAnalytics, resolveGraphEngineMethod } from '../src/lib/graph-analytics';
import type { Engine, SearchGraphWorkerEngine } from './serve';

type Handler = {
  fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Promise<Response>;
  clearCache(): void;
};
type GraphQuery = NonNullable<SearchGraphWorkerEngine['graphPaths']>;
const blockGraphAnalytics = graphAnalytics;

/** Bridge the staged block handler until the four-argument DDK engine exports these methods itself. */
export function withBlockGraph(
  engine: Engine | SearchGraphWorkerEngine,
  createHandler?: () => Handler,
) {
  if (
    typeof engine === 'function' ||
    !engine.graphPaths ||
    !createHandler ||
    (engine.capabilities && !engine.capabilities.includes('graph_paths'))
  )
    return engine;
  if (blockGraphAnalytics.every(({ method }) => resolveGraphEngineMethod(engine, method)))
    return engine;
  let handler: Handler | undefined;
  const capabilities = engine.capabilities && new Set(engine.capabilities);
  const adapted: SearchGraphWorkerEngine = {
    ...engine,
    dispose() {
      handler?.clearCache();
      engine.dispose?.();
    },
  };
  for (const { method, capability, path } of blockGraphAnalytics) {
    if (resolveGraphEngineMethod(engine, method)) continue;
    // Do not synthesize or advertise graph_sheaf_audit unless the engine itself provides it.
    if (capability === 'graph_sheaf_audit') continue;
    const query: GraphQuery = async (bucket, manifest, body, context) => {
      const graph = manifest.schema_version === 'ddk-search-graph-v2' && manifest.planes.graph;
      const isHodgeCut = capability === 'graph_hodge_cut';
      const hasValidGraphIndex = Boolean(graph && /^[a-f0-9]{64}$/.test(graph.index));
      if (!graph || (!isHodgeCut && (!graph.blockShards || !hasValidGraphIndex)))
        throw { problem: 'unsupported' };
      const catalog = context.catalogName;
      const request = new Request('https://graph.internal/' + catalog + '/graph/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      handler ??= createHandler();
      const response = await handler.fetch(
        request,
        {
          ...context.env,
          ROW_SEARCH_BUCKET: bucket,
          ...(context.subrequestBudget
            ? { MAX_SUBREQUESTS: String(context.subrequestBudget.maxSubrequests) }
            : {}),
          ...(hasValidGraphIndex
            ? { GRAPH_MANIFEST_KEY: catalog + '/' + graph.index + '/graph_manifest.json' }
            : {}),
        },
        context.executionCtx,
      );
      if (response.status === 403) throw { status: 403, code: 'disclosure_refused' };
      if (!response.ok)
        throw {
          problem:
            response.status === 400
              ? 'question'
              : response.status === 404
                ? 'missing'
                : response.status === 501
                  ? 'unsupported'
                  : response.status === 504
                    ? 'interrupted'
                    : 'broken',
        };
      return response.json();
    };
    adapted[method] = query;
    capabilities?.add(capability);
  }
  if (capabilities) adapted.capabilities = [...capabilities];
  return adapted;
}
