import type { CatalogSnapshot, ExactBinding, ExactObject, RecordRef } from '../../domain/types';
import { exactObjectField, isExactNumber, isObject } from '../../domain/exact';
import {
  formatExactNumber,
  JoinProvenanceRefusalError,
  LocatorSemanticsError,
  matchesWhenDiscriminator,
  MAX_SAFE_INTEGER,
  MIN_SAFE_INTEGER,
} from '../../domain/row-actions';
import { originalSourceRecord } from '../dataset-context/CapturedSources';
import { publisherMetadata, type PublisherRowAction, type PublisherWorkflow } from './index';

export type Resolution =
  | { kind: 'unavailable'; reason: string }
  | { kind: 'original'; record: RecordRef; locator?: unknown }
  | { kind: 'recipe'; workflow: PublisherWorkflow; parameters: Record<string, any> }
  | { kind: 'witness'; record: RecordRef; locator?: unknown; sourceId?: string }
  | { kind: 'join_explanation'; explanation: unknown };

function pathValue(value: unknown, path: string[]): unknown {
  for (const name of path) value = isObject(value) ? exactObjectField(value, name) : undefined;
  return value;
}

export function recordMetadata(snapshot: CatalogSnapshot, binding: ExactBinding) {
  const dataset = snapshot.catalog.datasets.find(({ id }) => id === binding.datasetId);
  const version = snapshot.catalog.versions.find(({ id }) => id === binding.versionId);
  const resource = snapshot.catalog.representations.find(
    ({ id }) => id === binding.representationId,
  );
  if (
    !dataset ||
    !version ||
    ![dataset.id, dataset.alias].includes(version.dataset) ||
    resource?.version !== version.id
  )
    return undefined;
  return publisherMetadata(snapshot).versions.get(version.id);
}

/** A missing key or ambiguous original is a refusal, never a broader search or first-match choice. */
export function resolveRowAction(
  snapshot: CatalogSnapshot,
  row: ExactObject,
  action: PublisherRowAction | any,
  invocationContext?: { datasetId?: string; versionId?: string },
): Resolution {
  // 1. Stale or changed context check
  if (
    action.context &&
    invocationContext?.versionId &&
    action.context.versionId &&
    action.context.versionId !== invocationContext.versionId
  ) {
    return {
      kind: 'unavailable',
      reason: `Action ${action.id} bound to version ${action.context.versionId} cannot be executed in context version ${invocationContext.versionId}. Refusing stale/mismatched release context.`,
    };
  }

  // 1b. Polymorphic when discriminator check
  if (action.when && !matchesWhenDiscriminator(row, action.when)) {
    return {
      kind: 'unavailable',
      reason: `Action ${action.id} applies only when ${action.when.field} = ${JSON.stringify(action.when.equals)}.`,
    };
  }

  // 2. Composite scope completeness check
  if (Array.isArray(action.compositeScopes)) {
    for (const comp of action.compositeScopes) {
      const missing = comp.requiredKeys.filter((k: string) => {
        const val = exactObjectField(row, k);
        return val === undefined || val === null || (typeof val === 'string' && !val.trim());
      });
      if (missing.length > 0) {
        return {
          kind: 'unavailable',
          reason: `Action ${action.id} requires complete composite scope '${comp.name}' ([${comp.requiredKeys.join(', ')}]), but missing key(s): [${missing.join(', ')}]. A missing key must not broaden a query.`,
        };
      }
    }
  }

  const read = (field: string) => {
    const value = exactObjectField(row, field);
    return typeof value === 'string' && value.trim() ? value : undefined;
  };

  if (action.kind === 'recipe' || action.kind === 'related_rows') {
    const workflowId = action.workflowId ?? action.recipeId;
    const workflow =
      publisherMetadata(snapshot).workflows.find(({ id }) => id === workflowId) ??
      publisherMetadata(snapshot).workflows.find(({ recipeId }) => recipeId === workflowId);

    if (!workflow) {
      return { kind: 'unavailable', reason: 'The exact lookup is unavailable in this catalog.' };
    }

    const parameters: Record<string, any> = {};
    if (Array.isArray(action.parameters)) {
      for (const param of action.parameters) {
        const rawVal = exactObjectField(row, param.name);
        if (rawVal === undefined || rawVal === null || (typeof rawVal === 'string' && !rawVal.trim())) {
          if (param.required !== false) {
            return {
              kind: 'unavailable',
              reason: `This record has no ${param.name}; the lookup needs every configured key.`,
            };
          }
          continue;
        }
        if (isExactNumber(rawVal)) {
          parameters[param.name] = rawVal;
        } else if (typeof rawVal === 'number' && (rawVal > MAX_SAFE_INTEGER || rawVal < MIN_SAFE_INTEGER)) {
          parameters[param.name] = formatExactNumber(rawVal);
        } else if (typeof rawVal === 'bigint') {
          parameters[param.name] = formatExactNumber(rawVal);
        } else {
          parameters[param.name] = String(rawVal);
        }
      }
    } else if (isObject(action.parameters)) {
      for (const [name, field] of Object.entries(action.parameters)) {
        const rawVal = exactObjectField(row, field as string);
        if (rawVal === undefined || rawVal === null || (typeof rawVal === 'string' && !rawVal.trim())) {
          return {
            kind: 'unavailable',
            reason: `This record has no ${field}; the lookup needs every configured key.`,
          };
        }
        if (isExactNumber(rawVal)) {
          parameters[name] = rawVal;
        } else if (typeof rawVal === 'number' && (rawVal > MAX_SAFE_INTEGER || rawVal < MIN_SAFE_INTEGER)) {
          parameters[name] = formatExactNumber(rawVal);
        } else if (typeof rawVal === 'bigint') {
          parameters[name] = formatExactNumber(rawVal);
        } else {
          parameters[name] = String(rawVal);
        }
      }
    }
    return { kind: 'recipe', workflow, parameters };
  }

  if (action.kind === 'open_source_witness') {
    // Locator semantics validation
    if (action.locator) {
      if (action.locator.kind === 'pdf_text_offset') {
        if (action.locator.startByte !== undefined || action.locator.endByte !== undefined) {
          throw new LocatorSemanticsError(
            'ACTION-LOCATOR-SEMANTICS-CONFUSION',
            "kind='pdf_text_offset' cannot contain byte offsets. Char offsets are not byte offsets.",
          );
        }
      } else if (action.locator.kind === 'pdf_byte_offset') {
        if (action.locator.startChar !== undefined || action.locator.endChar !== undefined) {
          throw new LocatorSemanticsError(
            'ACTION-LOCATOR-SEMANTICS-CONFUSION',
            "kind='pdf_byte_offset' cannot contain char offsets. Byte offsets are not char offsets.",
          );
        }
      }
    }

    const digest = action.contentDigest?.toLowerCase().replace(/^sha256:/, '');
    const matches = snapshot.catalog.sources.filter((s) => {
      const loc = (s.content?.value as any)?.location;
      const sha = (s.content?.value as any)?.sha256;
      const uri = (s.reference?.value as any)?.source_uri ?? (s.reference?.value as any)?.uri;
      return (
        (digest && sha?.toLowerCase() === digest) ||
        (action.sourceUri && uri === action.sourceUri) ||
        (action.sourceUri && loc === action.sourceUri)
      );
    });

    if (matches.length !== 1) {
      return {
        kind: 'unavailable',
        reason: matches.length
          ? 'More than one retained original matches these exact source keys. No original was selected.'
          : 'No retained original matches this URI, digest, and source version in this catalog.',
      };
    }
    const rec = originalSourceRecord(matches[0].content);
    if (!rec) {
      return { kind: 'unavailable', reason: 'No supported local file original found for source.' };
    }
    return { kind: 'original', record: rec, locator: action.locator };
  }

  if (action.kind === 'explain_join') {
    const exp = action.joinExplanation;
    if (!exp?.ruleId || !exp?.ruleExpression) {
      throw new JoinProvenanceRefusalError(
        'ACTION-JOIN-RULE-REQUIRED',
        'A shared hash or shared concept alone does not explain a join; an explicit ruleId and ruleExpression are required.',
      );
    }
    return { kind: 'join_explanation', explanation: exp };
  }

  // Fallback: standard publisher 'original' action
  if (action.kind === 'original') {
    const uri = read(action.fields.uri),
      sha256 = read(action.fields.sha256),
      version = read(action.fields.version);
    if (!uri || !sha256 || !version)
      return {
        kind: 'unavailable',
        reason: 'The record is missing an original URI, digest, or source version.',
      };
    const matches = snapshot.catalog.sources.filter(
      (source) =>
        source.reference?.scheme === action.sourceReference.scheme &&
        pathValue(source.reference.value, action.sourceReference.uriPath) === uri &&
        pathValue(source.reference.value, action.sourceReference.versionPath) === version &&
        originalSourceRecord(source.content)?.sha256 === sha256,
    );
    if (matches.length !== 1)
      return {
        kind: 'unavailable',
        reason: matches.length
          ? 'More than one retained original matches these exact source keys. No original was selected.'
          : 'No retained original matches this URI, digest, and source version in this catalog.',
      };
    return { kind: 'original', record: originalSourceRecord(matches[0].content)! };
  }

  return { kind: 'unavailable', reason: `Unsupported row action kind: ${action.kind}` };
}

/** Only a result dataset that is itself an exact query input can use that version's row actions. */
export function workflowResultBinding(snapshot: CatalogSnapshot, workflow: PublisherWorkflow) {
  const recipe = snapshot.catalog.recipes.find(({ id }) => id === workflow.recipeId);
  const dataset = snapshot.catalog.datasets.find(
    (entry) => entry.id === recipe?.resultDataset || entry.alias === recipe?.resultDataset,
  );
  const matches = Object.values(workflow.bindings).filter(
    (binding) => binding.datasetId === dataset?.id,
  );
  return matches.length === 1 ? matches[0] : undefined;
}
