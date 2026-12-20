import type { CatalogRelationship, CatalogSnapshot } from '../domain/types';
import type { GraphEndpoint, GraphNode, RecordGraph } from '../domain/record-graph';
import { whenClauses } from '../domain/row-actions';
import { matchesCatalogPin } from '../lib/catalog-pin';
import { titleOf } from '../lib/display';
import type { CatalogServicePort } from './ports';
import { resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetColumns, withheldDatasetColumns } from './read-disclosure';
import { declarations, fields } from './record-links';
import { checkedReadBinding, fail, isHttpErrorLike, LIMITS } from './shared';

// Reduce each snapshot before opening the next one. No record data, raw
// definitions, storage locations or external URLs go into the graph.
function project(snapshot: CatalogSnapshot) {
  const { id, identity, audience, catalog } = snapshot;
  const datasets = new Map<
    string,
    {
      node: GraphNode;
      grants?: Set<string>;
      withheld: Set<string>;
    }
  >();
  for (const ds of catalog.datasets) {
    try {
      const binding = resolveCatalogDatasetBinding(snapshot, { datasetRef: ds.id });
      if (checkedReadBinding(snapshot, binding).refusal) continue;
      const entry = {
        node: {
          catalogId: id,
          catalogSha256: identity.catalogSha256,
          catalogTitle: snapshot.title,
          datasetTitle: titleOf(ds),
          binding,
        },
        grants: disclosedDatasetColumns(snapshot, ds.id, true),
        withheld: withheldDatasetColumns(snapshot, ds.id),
      };
      datasets.set(ds.id, entry);
      datasets.set(ds.alias, entry);
    } catch (error) {
      if (!isHttpErrorLike(error) || error.status >= 500) throw error;
    }
  }
  return {
    id,
    identity,
    audience,
    catalog: { id: catalog.id, audience: catalog.audience },
    datasets,
    links: Array.from(declarations(snapshot)),
  };
}

type Projection = ReturnType<typeof project>;

function keys(owner: Projection, endpoint: CatalogRelationship['source']) {
  const entry = owner.datasets.get(endpoint.dataset);
  const names = fields(endpoint);
  if (!entry || !names.every((v): v is string => !!v)) return;
  const required = [...names, ...whenClauses(endpoint.when).map((c) => c.field)];
  if (required.some((k) => entry.withheld.has(k) || (entry.grants && !entry.grants.has(k)))) return;
  return { node: entry.node, fields: names, when: endpoint.when };
}

export async function recordGraph(
  store: Pick<CatalogServicePort, 'list' | 'snapshot'>,
  signal: AbortSignal,
): Promise<RecordGraph> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.deadlineMs)]);
  const { catalogs, unavailable } = await store.list(bounded);
  const graph: RecordGraph = {
    nodes: [],
    edges: [],
    incomplete: !!unavailable?.length || catalogs.length > LIMITS.catalogs,
  };
  const views: Projection[] = [];
  for (const entry of catalogs.slice(0, LIMITS.catalogs)) {
    if (bounded.aborted) {
      graph.incomplete = true;
      break;
    }
    try {
      const snapshot = await store.snapshot(entry.id, bounded);
      if (snapshot.id !== entry.id || snapshot.audience !== entry.audience) {
        graph.incomplete = true;
        continue;
      }
      if (snapshot.capabilities.rowAction) views.push(project(snapshot));
    } catch {
      signal.throwIfAborted();
      graph.incomplete = true;
    }
  }
  if (!views.length && graph.incomplete)
    fail('graph_unavailable', 'The catalog graph could not be loaded.', 503);
  const ids = new Map<GraphNode, number>();
  function endpoint(key: NonNullable<ReturnType<typeof keys>>): GraphEndpoint {
    if (!ids.has(key.node)) {
      ids.set(key.node, graph.nodes.length);
      graph.nodes.push(key.node);
    }
    return { ...key, node: ids.get(key.node)! };
  }
  for (const owner of views) {
    for (const { source, target, pin, id, nulls, origin, concept } of owner.links) {
      const from = keys(owner, source);
      if (!from) continue;
      const peers = pin
        ? views.filter(
            (peer) =>
              peer !== owner && peer.audience === owner.audience && matchesCatalogPin(pin, peer),
          )
        : [owner];
      for (const peer of peers) {
        const to = keys(peer, target);
        if (!to) continue;
        // A same-catalog row action inherits the starting release.
        if (peer === owner && from.node.binding.releaseId !== to.node.binding.releaseId) continue;
        graph.edges.push({
          id,
          origin,
          ...(concept ? { concept } : {}),
          source: endpoint(from),
          target: endpoint(to),
          nulls,
        });
      }
    }
  }
  return graph;
}
