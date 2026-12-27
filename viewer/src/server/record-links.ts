import { matchesCatalogPin } from '../lib/catalog-pin';
import { plainTitle } from '../lib/screens/names';
import { linkRule, listKey } from '../domain/link-rules';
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
  rule?: CatalogRelationship['rule'];
};

export function fields(endpoint: Endpoint) {
  return endpoint.paths.map((path) =>
    path.length === 1 && 'field' in path[0] ? path[0].field : undefined,
  );
}

/** A rule compares one plain column with another. */
const oneColumn = ({ paths }: Endpoint) => paths.length === 1 && paths[0]!.length === 1;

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
  rule?: CatalogRelationship['rule'];
  pin?: CatalogImport & { registration?: string };
};

// Both path discovery and single-record reads start with these same rules.
export function* declarations(
  owner: CatalogSnapshot,
  relationshipId?: string,
): Generator<Declaration> {
  const links = owner.federation?.links ?? [];
  for (const r of owner.catalog.relationships) {
    if (
      (relationshipId && r.id !== relationshipId) ||
      (r.target.catalog &&
        owner.federation?.links.some(
          (l) => l.id === r.id && l.source.pin.registration === owner.id,
        )) ||
      !(
        r.match === 'equal' ||
        (r.match === 'project_rule' && linkRule(r.rule) && oneColumn(r.source))
      ) ||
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
    yield {
      id: r.id,
      origin: 'catalog',
      source: r.source,
      target: r.target,
      nulls: r.nulls,
      ...(r.match === 'project_rule' ? { rule: r.rule } : {}),
      pin,
    };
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
    function add({ id, origin, concept, source, target: destination, nulls, rule }: Declaration) {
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
        ...(rule ? { rule } : {}),
      });
    }
    for (const link of declarations(owner, relationshipId)) {
      if (link.pin ? owner !== other && matchesCatalogPin(link.pin, other) : owner === other)
        add(link);
    }
  }

  collect(current, current, false);
  collect(current, current, true);
  const local = current.catalog.relationships.find((r) => r.id === relationshipId);
  const viewer =
    relationshipId &&
    (current.federation?.links ?? []).find(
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

/** Whether a reader may use every key and condition column at one end of a link. A withheld column throws. */
export function endpointDisclosed(snapshot: CatalogSnapshot, endpoint: Endpoint, keys: string[]) {
  const listed = listKey(endpoint.paths);
  const compared = [
    ...(listed ? [] : keys),
    ...whenClauses(endpoint.when).map((clause) => clause.field),
  ];
  const { emptyRefusal, allowedPaths } = enforceReadDisclosure(
    snapshot,
    dataset(snapshot, endpoint.dataset)!.id,
    // A list is read from the row that is held, and never compared in a file.
    listed ? [listed.column] : undefined,
    compared.map((column) => ({ column, op: 'eq', value: null })),
    undefined,
  );
  const wanted = JSON.stringify(endpoint.paths[0]);
  return (
    !emptyRefusal &&
    (!listed || !allowedPaths || allowedPaths.some((path) => JSON.stringify(path) === wanted))
  );
}

/** Each route whose two ends a reader may use, with the exact copy of the target it leads to. */
export function* usableRoutes(
  snapshot: CatalogSnapshot,
  routes: RecordRoute[],
  releaseId?: string,
) {
  for (const route of routes) {
    const { from, to, target } = route;
    /* Each value of a list can be looked up. Finding the rows whose list holds a value can't be done here. */
    const listed = listKey(from.paths);
    const sourceFields = listed ? [listed.column] : fields(from);
    const targetFields = fields(to);
    if (
      !sourceFields.every((k): k is string => !!k) ||
      !targetFields.every((k): k is string => !!k)
    )
      continue;
    const destination = dataset(target, to.dataset)!;
    try {
      if (
        !endpointDisclosed(snapshot, from, sourceFields) ||
        !endpointDisclosed(target, to, targetFields)
      )
        continue;
      const binding = resolveCatalogDatasetBinding(target, {
        datasetRef: destination.id,
        releaseId: target === snapshot ? releaseId : undefined,
      });
      if (checkedReadBinding(target, binding).refusal) continue;
      yield { route, destination, binding, sourceFields, targetFields, listed: Boolean(listed) };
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
    const { route, destination, binding, sourceFields, targetFields, listed } = usable;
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
      ...(listed ? { matching: 'each value in the list, looked up separately' } : {}),
      ...(route.rule ? { matching: linkRule(route.rule)!.words } : {}),
    });
  }
  // Put peer links first so a long list of local joins cannot bury the return path.
  links.sort(
    (a, b) => Number(a.targetCatalogId === snapshot.id) - Number(b.targetCatalogId === snapshot.id),
  );
  return { links, incomplete };
}
