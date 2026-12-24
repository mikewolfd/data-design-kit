import { viewerLinks } from '../../deployments/spicygov';
import { matchesCatalogPin } from '../lib/catalog-pin';
import { plainTitle } from '../lib/screens/names';
import { whenClauses } from '../domain/row-actions';
import type {
  CatalogImport,
  CatalogRelationship,
  CatalogSnapshot,
  RecordLink,
} from '../domain/types';
import type { CatalogServicePort } from './ports';
import { resolveCatalogDatasetBinding } from './read-binding';
import { enforceReadDisclosure } from './read-disclosure';
import { checkedReadBinding, fail, isHttpErrorLike, LIMITS } from './shared';

type Store = Pick<CatalogServicePort, 'list' | 'snapshot'>;
type Endpoint = CatalogRelationship['source'] & { select?: string[] };
type Selection = {
  relationshipId?: string;
  direction?: unknown;
  targetCatalogId?: unknown;
  targetCatalogSha256?: unknown;
};
export type RecordRoute = {
  relationshipId: string;
  direction: 'forward' | 'reverse';
  origin: 'catalog' | 'federation' | 'derived';
  concept?: string;
  from: Endpoint;
  to: Endpoint;
  target: CatalogSnapshot;
  nulls: string;
};

export function fields(endpoint: Endpoint) {
  return endpoint.paths.map((path) =>
    path.length === 1 && 'field' in path[0] ? path[0].field : undefined,
  );
}

function dataset(snapshot: CatalogSnapshot, ref: string) {
  return snapshot.catalog.datasets.find((d) => d.id === ref || d.alias === ref);
}

type Declaration = {
  id: string;
  origin: 'catalog' | 'federation' | 'derived';
  concept?: string;
  source: Endpoint;
  target: Endpoint;
  nulls: string;
  pin?: CatalogImport & { registration?: string };
};

// Both path discovery and single-record reads start with these same rules.
export function* declarations(
  owner: CatalogSnapshot,
  relationshipId?: string,
): Generator<Declaration> {
  const links = owner.federation?.links ?? viewerLinks;
  for (const r of owner.catalog.relationships) {
    if (
      (relationshipId && r.id !== relationshipId) ||
      (r.target.catalog &&
        owner.federation?.links.some(
          (l) => l.id === r.id && l.source.pin.registration === owner.id,
        )) ||
      r.match !== 'equal' ||
      !['match', 'reject', 'skip'].includes(r.nulls) ||
      r.target.external ||
      !r.target.dataset ||
      !r.target.paths?.length ||
      r.target.paths.length !== r.source.paths.length
    )
      continue;
    const pin = r.target.catalog ? owner.catalog.imports?.[r.target.catalog] : undefined;
    if (
      r.target.catalog &&
      (r.scope !== 'version_pair' ||
        !pin ||
        (owner.audience === 'public' && pin.audience !== 'public'))
    )
      continue;
    yield { id: r.id, origin: 'catalog', source: r.source, target: r.target, nulls: r.nulls, pin };
  }
  for (const link of links) {
    if (
      (!relationshipId || link.id === relationshipId) &&
      matchesCatalogPin(link.source.pin, owner)
    ) {
      const origin: 'federation' | 'derived' =
        'origin' in link && link.origin === 'derived' ? 'derived' : 'federation';
      const concept =
        'concept' in link && typeof link.concept === 'string' && link.concept.length > 0
          ? link.concept
          : undefined;
      yield {
        id: link.id,
        origin,
        ...(concept ? { concept } : {}),
        source: link.source,
        target: link.target,
        nulls: 'skip',
        pin: link.target.pin.registration === owner.id ? undefined : link.target.pin,
      };
    }
  }
}

// Derive both directions from one declaration. Never add synthetic imports to
// either published catalog, and never infer a join from a shared concept or name.
export async function recordRoutes(
  store: Store,
  current: CatalogSnapshot,
  datasetId: string,
  select: Selection = {},
  signal?: AbortSignal,
) {
  const routes: RecordRoute[] = [];
  const { relationshipId, direction, targetCatalogId, targetCatalogSha256 } = select;
  const accepts = (target: CatalogSnapshot) =>
    (targetCatalogId === undefined || target.id === targetCatalogId) &&
    (targetCatalogSha256 === undefined || target.identity.catalogSha256 === targetCatalogSha256);
  const start = dataset(current, datasetId);
  if (!start) fail('invalid_request', 'Choose a dataset in this catalog.');
  const here = (endpoint: Endpoint) =>
    start.id === endpoint.dataset || start.alias === endpoint.dataset;
  function collect(owner: CatalogSnapshot, other: CatalogSnapshot, reverse: boolean) {
    const way = reverse ? 'reverse' : 'forward';
    const target = reverse ? owner : other;
    if ((direction !== undefined && direction !== way) || !accepts(target)) return;
    function add(
      id: string,
      origin: Declaration['origin'],
      concept: string | undefined,
      source: Endpoint,
      destination: Endpoint,
      nulls: string,
    ) {
      const from = reverse ? destination : source;
      const to = reverse ? source : destination;
      if (!here(from) || !dataset(target, to.dataset)) return;
      if (reverse && !direction && relationshipId && owner === other && here(source)) return;
      routes.push({
        relationshipId: id,
        direction: way,
        origin,
        ...(concept ? { concept } : {}),
        from,
        to,
        target,
        nulls,
      });
    }
    for (const link of declarations(owner, relationshipId)) {
      if (link.pin ? owner !== other && matchesCatalogPin(link.pin, other) : owner === other)
        add(link.id, link.origin, link.concept, link.source, link.target, link.nulls);
    }
  }

  collect(current, current, false);
  collect(current, current, true);
  const local = current.catalog.relationships.find((r) => r.id === relationshipId);
  const viewer =
    relationshipId &&
    (current.federation?.links ?? viewerLinks).find(
      (link) =>
        link.id === relationshipId &&
        matchesCatalogPin(link.source.pin, current) &&
        here(link.source),
    );
  const forward =
    direction !== 'reverse' &&
    (!relationshipId || viewer || (local?.target.catalog && here(local.source)));
  const reverse =
    direction !== 'forward' && (!relationshipId || (!local && !viewer) || direction === 'reverse');
  if ((!forward && !reverse) || targetCatalogId === current.id)
    return { routes, incomplete: false };
  // Links that start here say which catalogs they lead to, so no other one is opened for them.
  const leadsTo = new Set(
    reverse
      ? []
      : [...declarations(current, relationshipId)].flatMap(({ source, pin }) =>
          pin && here(source) ? [pin.id] : [],
        ),
  );
  if (!reverse && !leadsTo.size) return { routes, incomplete: false };

  // Loading all registrations is only necessary for discovery and unqualified
  // reverse calls. A link chosen in the viewer already names its destination.
  const deadline = AbortSignal.timeout(LIMITS.deadlineMs);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const listed = await store.list(bounded);
  const peers = listed.catalogs.filter(
    (entry) =>
      entry.id !== current.id &&
      (reverse || !entry.catalogId || leadsTo.has(entry.catalogId)) &&
      (current.audience !== 'public' || entry.audience !== 'local') &&
      (targetCatalogId === undefined || entry.id === targetCatalogId),
  );
  let incomplete = peers.length > LIMITS.catalogs || (listed.unavailable?.length ?? 0) > 0;
  for (const entry of peers.slice(0, LIMITS.catalogs)) {
    signal?.throwIfAborted();
    if (bounded.aborted) {
      incomplete = true;
      break;
    }
    let peer: CatalogSnapshot;
    try {
      peer = await store.snapshot(entry.id, bounded);
    } catch {
      signal?.throwIfAborted();
      incomplete = true;
      continue;
    }
    if (peer.id !== entry.id || (current.audience === 'public' && peer.audience !== 'public'))
      continue;
    if (forward) collect(current, peer, false);
    if (reverse) collect(peer, current, true);
  }
  return { routes, incomplete };
}

function disclosed(snapshot: CatalogSnapshot, endpoint: Endpoint, keys: string[]) {
  const columns = [...keys, ...whenClauses(endpoint.when).map((c) => c.field)];
  return !enforceReadDisclosure(
    snapshot,
    dataset(snapshot, endpoint.dataset)!.id,
    undefined,
    columns.map((column) => ({ column, op: 'eq', value: null })),
    undefined,
  ).emptyRefusal;
}

/** Each route whose two ends a reader may use, with the exact copy of the target it leads to. */
export function* usableRoutes(
  snapshot: CatalogSnapshot,
  routes: RecordRoute[],
  releaseId?: string,
) {
  for (const route of routes) {
    const { from, to, target } = route;
    const sourceFields = fields(from);
    const targetFields = fields(to);
    if (
      !sourceFields.every((k): k is string => !!k) ||
      !targetFields.every((k): k is string => !!k)
    )
      continue;
    const destination = dataset(target, to.dataset)!;
    try {
      if (!disclosed(snapshot, from, sourceFields) || !disclosed(target, to, targetFields))
        continue;
      const binding = resolveCatalogDatasetBinding(target, {
        datasetRef: destination.id,
        releaseId: target === snapshot ? releaseId : undefined,
      });
      if (checkedReadBinding(target, binding).refusal) continue;
      yield { route, destination, binding, sourceFields, targetFields };
    } catch (error) {
      // An undisclosed field or an ambiguous version cannot be offered as a link.
      if (!isHttpErrorLike(error) || error.status >= 500) throw error;
    }
  }
}

export async function discoverRecordLinks(
  store: Store,
  snapshot: CatalogSnapshot,
  datasetId: string,
  releaseId?: string,
  signal?: AbortSignal,
) {
  const { routes, incomplete } = await recordRoutes(store, snapshot, datasetId, {}, signal);
  const links: RecordLink[] = [];
  for (const usable of usableRoutes(snapshot, routes, releaseId)) {
    const { route, destination, binding, sourceFields, targetFields } = usable;
    const { from, target } = route;
    links.push({
      relationshipId: route.relationshipId,
      direction: route.direction,
      origin: route.origin,
      ...(route.concept ? { concept: route.concept } : {}),
      targetCatalogId: target.id,
      targetCatalogSha256: target.identity.catalogSha256,
      catalogTitle: target.title,
      datasetTitle: plainTitle(target, destination).title,
      binding,
      sourceFields,
      targetFields,
      when: from.when,
    });
  }
  // Put peer links first so a long list of local joins cannot bury the return path.
  links.sort(
    (a, b) => Number(a.targetCatalogId === snapshot.id) - Number(b.targetCatalogId === snapshot.id),
  );
  return { links, incomplete };
}
