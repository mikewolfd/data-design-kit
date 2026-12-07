import { exactObjectField, isObject } from '../domain/exact';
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
import type { CatalogSnapshot, ExactObject, ExactValue, FieldPath, ReadResult } from '../domain/types';
import type { ExtendedReadRequest } from './access';
import { findDatasetByAliasOrId, resolveCatalogDatasetBinding } from './read-binding';
import { checkedReadBinding, fail, isHttpErrorLike, type StructuredFilterSpec } from './shared';
import { enforceReadDisclosure } from './read-disclosure';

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
function readOutcome(result: ActionRead) {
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
  const status = result.rows.length > 1 || result.hasMore ? 'multiple' : result.rows.length === 1 ? 'singular' : 'missing';
  return new RowActionOutcome({
    status, records: result.rows, cursor: result.nextCursor,
    ...(status === 'multiple' && result.reason ? { refusalReason: result.reason } : {}),
  });
}

function topLevelField(path: FieldPath) {
  return path.length === 1 && path[0] && 'field' in path[0] ? path[0].field : undefined;
}

export async function readRowAction(
  snapshot: CatalogSnapshot,
  { action, boundParams }: { action: RowActionDefinition; boundParams: Record<string, unknown> },
  row: ExactObject,
  read: (input: ExtendedReadRequest) => Promise<ActionRead>,
  resolvePeer?: (alias: string) => Promise<CatalogSnapshot | undefined>,
): Promise<RowActionOutcome | undefined> {
  const scope = { catalogId: snapshot.id, catalogSha256: snapshot.identity.catalogSha256 };
  const sourceBinding = {
    datasetId: action.context.datasetId,
    versionId: action.context.versionId,
    representationId: action.context.representationId,
    ...(action.context.releaseId ? { releaseId: action.context.releaseId } : {}),
  };
  if (action.kind === 'inspect_row') {
    return readOutcome(await read({ ...scope, ...sourceBinding, pointLookup: boundParams as Record<string, ExactValue>, limit: 10 }));
  }
  if (action.kind !== 'follow_relationship') return undefined;

  const rel = snapshot.catalog.relationships.find((item) => item.id === action.relationshipId);
  if (!rel) return refuse('ACTION-RELATIONSHIP-MISSING', 'Choose a disclosed relationship from catalog_browse.');
  if (rel.target.external || rel.match !== 'equal' || !rel.target.dataset || !rel.target.paths) {
    return refuse('ACTION-RELATIONSHIP-UNAVAILABLE', 'Only local or bound-peer equality relationships support structured reads.');
  }
  let targetSnapshot = snapshot;
  let targetScope = scope;
  let targetReleaseId = sourceBinding.releaseId;
  if (rel.target.catalog) {
    const peer = resolvePeer ? await resolvePeer(rel.target.catalog) : undefined;
    if (!peer) {
      return refuse(
        'ACTION-RELATIONSHIP-UNAVAILABLE',
        `Peer catalog '${rel.target.catalog}' is not registered with a matching lockSha256 in this viewer.`,
      );
    }
    targetSnapshot = peer;
    targetScope = { catalogId: peer.id, catalogSha256: peer.identity.catalogSha256 };
    targetReleaseId = undefined;
  }
  if (findDatasetByAliasOrId(snapshot, rel.source.dataset)?.id !== sourceBinding.datasetId) {
    return refuse('ACTION-STALE-CONTEXT', 'The action context does not identify the relationship source dataset.');
  }
  const { refusal } = checkedReadBinding(snapshot, sourceBinding);
  if (refusal) return readOutcome(refusal);

  const sourceFields = rel.source.paths.map(topLevelField);
  const targetFields = rel.target.paths.map(topLevelField);
  if (!sourceFields.length || sourceFields.length !== targetFields.length ||
      sourceFields.some((field) => !field) || targetFields.some((field) => !field)) {
    return refuse('ACTION-RELATIONSHIP-UNAVAILABLE', 'Both endpoints must declare matching top-level key fields.');
  }
  const sourceChecks = [...sourceFields, ...whenClauses(rel.source.when).map((c) => c.field)]
    .map((column): StructuredFilterSpec => ({ column: column!, op: 'eq', value: null }));
  if (enforceReadDisclosure(snapshot, sourceBinding.datasetId, undefined, sourceChecks, undefined).emptyRefusal) {
    return refuse('ACTION-READ-REFUSED', 'The relationship source key is not disclosed.');
  }
  if (rel.source.when && !matchesWhenDiscriminator(row, rel.source.when)) {
    return new RowActionOutcome({ status: 'missing' });
  }
  const filters: StructuredFilterSpec[] = [];
  for (const [index, field] of sourceFields.entries()) {
    const val = exactObjectField(row, field!);
    if (val === undefined) return refuse('ACTION-COMPOSITE-SCOPE-MISSING', `Supply the relationship key field '${field}'.`);
    if (val === null && rel.nulls !== 'match') {
      return rel.nulls === 'reject'
        ? refuse('ACTION-KEY-NULL', 'The relationship does not accept null keys.')
        : new RowActionOutcome({ status: 'missing' });
    }
    filters.push({ column: targetFields[index]!, op: 'eq', value: val });
  }
  for (const clause of whenClauses(rel.target.when)) {
    filters.push({ column: clause.field, op: 'eq', value: clause.equals });
  }
  let binding;
  try {
    binding = resolveCatalogDatasetBinding(targetSnapshot, {
      datasetRef: rel.target.dataset,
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
  return readOutcome(await read({ ...targetScope, ...binding, filters, limit: 25 }));
}
