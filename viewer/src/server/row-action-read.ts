import { endpointDisclosed, fields, recordRoutes } from './record-links';
import { indexedMatches } from './indexed-join';
import type { CatalogReadOptions, CatalogServicePort, ObjectByteStorePort } from './ports';
import { exactObjectField, isObject } from '../domain/exact';
import { linkRule, listedKeys, listKey } from '../domain/link-rules';
import {
  bindRowActionParameters,
  ExactTypeMismatchError,
  matchesWhenDiscriminator,
  MissingCompositeScopeError,
  RowActionContext,
  RowActionDefinition,
  RowActionOutcome,
  StaleContextRefusalError,
  whenClauses,
} from '../domain/row-actions';
import type { CatalogSnapshot, ExactObject, ExactValue, ReadResult } from '../domain/types';
import type { ExtendedReadRequest } from './access';
import { resolveCatalogDatasetBinding } from './read-binding';
import { checkedReadBinding, fail, isHttpErrorLike, LIST_FILTER_VALUES, type StructuredFilterSpec } from './shared';

function refuse(refusalCode: string, refusalReason: string) {
  return new RowActionOutcome({ status: 'refused', refusalCode, refusalReason });
}

export function prepareRowAction(request: { action: unknown; row: ExactObject; context?: unknown }) {
  if (!isObject(request.action) || !isObject(request.row) || Array.isArray(request.action) || Array.isArray(request.row)) {
    fail('invalid_request', 'A rowAction request requires action and row objects.');
  }
  try {
    const action = request.action instanceof RowActionDefinition
      ? request.action : new RowActionDefinition(request.action as any);
    const context = request.context
      ? request.context instanceof RowActionContext ? request.context : new RowActionContext(request.context as any)
      : undefined;
    return { action, boundParams: bindRowActionParameters(action, request.row, context) };
  } catch (error) {
    if (error instanceof StaleContextRefusalError || error instanceof MissingCompositeScopeError ||
        error instanceof ExactTypeMismatchError) {
      return refuse(error.code, error.message);
    }
    throw error;
  }
}

type ActionRead = ReadResult & { outcome?: string };
function readOutcome(result: ActionRead, continued = false) {
  if (result.outcome === 'ambiguous') {
    return new RowActionOutcome({ status: 'multiple', records: result.rows, refusalReason: result.reason });
  }
  if (result.status !== 'ok' || result.outcome === 'incomplete' || result.outcome === 'interrupted') {
    if (result.status === 'refused') return refuse('ACTION-READ-REFUSED', result.reason ?? 'The read was refused.');
    return new RowActionOutcome({
      status: result.outcome === 'interrupted' ? 'interrupted' : 'unresolved',
      refusalReason: result.reason,
    });
  }
  // The last page of many matches can hold one, or none.
  const many = result.rows.length > 1 || result.hasMore || (continued && result.rows.length > 0);
  return new RowActionOutcome({
    status: many ? 'multiple' : result.rows.length ? 'singular' : 'missing',
    records: result.rows, cursor: result.nextCursor, continued,
    ...(many && result.reason ? { refusalReason: result.reason } : {}),
  });
}

export async function readRowAction(
  snapshot: CatalogSnapshot,
  { action, boundParams }: { action: RowActionDefinition; boundParams: Record<string, unknown> },
  row: ExactObject,
  read: (input: ExtendedReadRequest, options?: Pick<CatalogReadOptions, 'link'>) => Promise<ActionRead>,
  store: Pick<CatalogServicePort, 'list' | 'snapshot'>,
  selection: { direction?: unknown; targetCatalogId?: unknown; targetCatalogSha256?: unknown; indexPage?: unknown; cursor?: unknown } = {},
  indexes?: { store: ObjectByteStorePort; fetchHead?: typeof fetch },
): Promise<RowActionOutcome | undefined> {
  const scope = { catalogId: snapshot.id, catalogSha256: snapshot.identity.catalogSha256 };
  const sourceBinding = {
    datasetId: action.context.datasetId,
    versionId: action.context.versionId,
    representationId: action.context.representationId,
    ...(action.context.releaseId ? { releaseId: action.context.releaseId } : {}),
  };
  if (selection.cursor !== undefined && action.kind !== 'follow_relationship') {
    fail('invalid_request', 'Only a followed relationship continues with a cursor.');
  }
  if (action.kind === 'inspect_row') {
    return readOutcome(await read({ ...scope, ...sourceBinding, pointLookup: boundParams as Record<string, ExactValue>, limit: 10 }));
  }
  if (action.kind !== 'follow_relationship') return undefined;

  if (!action.relationshipId) return refuse('ACTION-RELATIONSHIP-MISSING', 'Choose a relationship from catalog_browse.');
  const { refusal } = checkedReadBinding(snapshot, sourceBinding);
  if (refusal) return readOutcome(refusal);
  const { routes, incomplete } = await recordRoutes(store, snapshot, sourceBinding.datasetId, {
    direction: selection.direction, relationshipId: action.relationshipId,
    targetCatalogId: selection.targetCatalogId, targetCatalogSha256: selection.targetCatalogSha256,
  });
  if (routes.length > 1 || (incomplete && !selection.targetCatalogId && routes[0]?.direction === 'reverse')) {
    return refuse('ACTION-RELATIONSHIP-AMBIGUOUS', 'Select a direction and exact destination from catalog_browse.');
  }
  const route = routes[0];
  if (!route) {
    return refuse('ACTION-RELATIONSHIP-UNAVAILABLE', 'No matching disclosed relationship for this dataset and catalog version.');
  }
  const { target: targetSnapshot, from, to } = route;
  const targetScope = { catalogId: targetSnapshot.id, catalogSha256: targetSnapshot.identity.catalogSha256 };
  const targetReleaseId = targetSnapshot === snapshot ? sourceBinding.releaseId : undefined;
  const list = listKey(from.paths);
  const sourceFields = list ? [list.column] : fields(from);
  const targetFields = fields(to);
  if (!sourceFields.length || sourceFields.length !== targetFields.length ||
      sourceFields.some((field) => !field) || targetFields.some((field) => !field)) {
    return refuse('ACTION-RELATIONSHIP-UNAVAILABLE', 'Both endpoints must declare matching top-level key fields.');
  }
  if (!endpointDisclosed(snapshot, from, sourceFields as string[])) {
    return refuse('ACTION-READ-REFUSED', 'The relationship source key is not disclosed.');
  }
  for (const { field } of whenClauses(from.when)) {
    if (exactObjectField(row, field) === undefined) {
      return refuse('ACTION-COMPOSITE-SCOPE-MISSING', `Supply the relationship condition field '${field}'.`);
    }
  }
  if (from.when && !matchesWhenDiscriminator(row, from.when)) {
    return new RowActionOutcome({ status: 'missing' });
  }
  const filters: StructuredFilterSpec[] = [];
  for (const [index, field] of sourceFields.entries()) {
    const val = exactObjectField(row, field!);
    if (val === undefined) return refuse('ACTION-COMPOSITE-SCOPE-MISSING', `Supply the relationship key field '${field}'.`);
    if (val === null && route.nulls !== 'match') {
      return route.nulls === 'reject'
        ? refuse('ACTION-KEY-NULL', 'The relationship does not accept null keys.')
        : new RowActionOutcome({ status: 'missing' });
    }
    const column = targetFields[index]!;
    if (!list && !route.rule) {
      filters.push({ column, op: 'eq', value: val });
      continue;
    }
    const keys = list ? listedKeys(val, list) : [val];
    if (!keys) return refuse('ACTION-KEY-LIST-INVALID', `The relationship key field '${field}' must be a list.`);
    if (!keys.length) return new RowActionOutcome({ status: 'missing' });
    if (keys.length > LIST_FILTER_VALUES) {
      return refuse('ACTION-KEY-LIST-TOO-LONG',
        `'${field}' holds ${keys.length} different values, and one lookup takes at most ${LIST_FILTER_VALUES}.`);
    }
    if (!route.rule) {
      filters.push(keys.length === 1 ? { column, op: 'eq', value: keys[0] } : { column, op: 'in', value: keys });
      continue;
    }
    const found = typeof val === 'string' ? linkRule(route.rule)!.filters(val) : undefined;
    if (!found) return new RowActionOutcome({ status: 'missing' });
    filters.push(...found.map((filter) => ({ column, ...filter })));
  }
  for (const clause of whenClauses(to.when)) {
    filters.push({ column: clause.field, op: 'eq', value: clause.equals });
  }
  let binding;
  try {
    binding = resolveCatalogDatasetBinding(targetSnapshot, {
      datasetRef: to.dataset,
      releaseId: targetReleaseId,
    });
  } catch (error) {
    if (
      isHttpErrorLike(error) &&
      (error.code === 'ambiguous_version' ||
        error.code === 'ambiguous_representation' ||
        error.code === 'binding_mismatch' ||
        error.code === 'release_mismatch')
    ) {
      return new RowActionOutcome({ status: 'unresolved', refusalReason: error.message });
    }
    throw error;
  }
  if (indexes && !list && !route.rule && selection.cursor === undefined && snapshot.audience === 'public' && targetSnapshot.audience === 'public') {
    const page = await indexedMatches(
      indexes.store, snapshot, route, row, sourceBinding, binding, selection.indexPage, indexes.fetchHead,
    );
    if (page) return page;
  }
  if (selection.indexPage !== undefined) fail('cursor_mismatch', 'The index is no longer available.', 409);
  const { cursor } = selection;
  return readOutcome(
    await read(
      { ...targetScope, ...binding, filters, limit: 25, ...(cursor !== undefined && { cursor: cursor as string }) },
      { link: [scope.catalogSha256, route.relationshipId, route.direction] },
    ),
    cursor !== undefined,
  );
}
