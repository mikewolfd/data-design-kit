import type { CatalogDataset, CatalogSnapshot } from '../../domain/types';
import {
  applyLegacyProjectExtensions,
  object,
  type ContextualRelation,
  type PublisherDatasetMetadata,
} from './legacy-extensions';
import { validWorkflows } from './workflows';
import {
  PUBLISHER_DISCOVERY,
  validatePublisherExtension,
  type PublisherDefaults,
  type PublisherEvidence,
  type PublisherGuide,
  type PublisherRecord,
  type PublisherTarget,
  type PublisherWorkflow,
} from './schema';

export type {
  DateKind,
  PublisherDefaults,
  PublisherEvidence,
  PublisherGuide,
  PublisherLink,
  PublisherPreparedView,
  PublisherRecord,
  PublisherTarget,
  PublisherWorkflow,
  PublisherRowAction,
} from './schema';
export type {
  ContextualRelation,
  DeclaredPublisher,
  PublisherDatasetMetadata,
} from './legacy-extensions';
export { PUBLISHER_DISCOVERY } from './schema';

const ASSEMBLY = 'urn:ddk:catalog:assembly';

type ExtensionRefusal = {
  extension: string;
  code: 'malformed' | 'unsupported_version';
  reason: string;
};
type PublisherMetadata = {
  defaults?: PublisherDefaults;
  datasets: ReadonlyMap<string, PublisherDatasetMetadata>;
  versions: ReadonlyMap<string, PublisherRecord>;
  representations: ReadonlyMap<string, PublisherRecord>;
  /** Dataset IDs for which listing blanket terms without selecting a copy would be misleading. */
  datasetsWithScopedTerms: ReadonlySet<string>;
  recipes: ReadonlyMap<string, PublisherRecord>;
  guides: readonly PublisherGuide[];
  workflows: readonly PublisherWorkflow[];
  contextualRelations: readonly ContextualRelation[];
  refusals: readonly ExtensionRefusal[];
};
const cache = new WeakMap<CatalogSnapshot, PublisherMetadata>();

function mentions(row: PublisherDatasetMetadata, key: keyof PublisherDefaults) {
  return row[key] !== undefined || row.unknowns?.some(({ fact }) => fact === key);
}

export function mentionsTerms(row: PublisherDatasetMetadata | undefined): boolean {
  return row !== undefined && Boolean(mentions(row, 'terms'));
}

/** Pass only the selected records, in order from dataset to version to representation. */
export function publisherAttribution(
  defaults: PublisherDefaults | undefined,
  records: readonly PublisherDatasetMetadata[],
): PublisherDefaults {
  const last = (key: keyof PublisherDefaults) => records.findLast((row) => mentions(row, key));
  // An empty list or explicit unknown also blocks wider permissions. Never combine terms.
  const terms = last('terms');
  return {
    terms: terms ? terms.terms : defaults?.terms,
    // Keep the existing credits and contacts when the publisher supplied any at these scopes.
    publishers: last('publishers')
      ? records.flatMap((row) => row.publishers ?? [])
      : defaults?.publishers,
    support: last('support') ? records.flatMap((row) => row.support ?? []) : defaults?.support,
  };
}

function extensionValues(snapshot: CatalogSnapshot, key: string): unknown[] {
  const assembly = snapshot.catalog.extensions?.[ASSEMBLY];
  if (!object(assembly) || !Array.isArray(assembly.projectExtensions)) return [];
  return assembly.projectExtensions.flatMap((row: unknown) => {
    if (
      !object(row) ||
      row.namespace !== '' ||
      !object(row.project) ||
      row.project.id !== snapshot.catalog.project.id ||
      row.project.version !== snapshot.catalog.project.version ||
      !object(row.extensions) ||
      !Object.hasOwn(row.extensions, key)
    )
      return [];
    return [row.extensions[key]];
  });
}
function exactDefinition(
  dataset: CatalogDataset,
  target: Extract<PublisherTarget, { kind: 'dataset' }>,
) {
  const expected = dataset.definition;
  const provided = target.definition;
  return (
    provided.contractId === expected.contractId &&
    provided.version === expected.version &&
    provided.object === expected.object &&
    provided.sourceSha256 === expected.source.sha256
  );
}
function targetKey(target: PublisherTarget) {
  switch (target.kind) {
    case 'dataset':
      return target.datasetId;
    case 'version':
      return target.versionId;
    case 'representation':
      return target.representationId;
    case 'recipe':
      return target.recipeId;
  }
}
function validateBindings(
  records: PublisherRecord[],
  guides: PublisherGuide[],
  snapshot: CatalogSnapshot,
) {
  if (!records.length && !guides.length) return true;
  const datasetById = new Map(snapshot.catalog.datasets.map((row) => [row.id, row]));
  const versionById = new Map(snapshot.catalog.versions.map((row) => [row.id, row]));
  const resourceById = new Map(snapshot.catalog.representations.map((row) => [row.id, row]));
  const recipeIds = new Set(snapshot.catalog.recipes.map((row) => row.id));
  const refs = new Set<string>();
  for (const ref of [
    ...snapshot.catalog.sourceInventory,
    ...snapshot.catalog.datasets.map(({ definition }) => definition.source),
    ...snapshot.catalog.products.map(({ definition }) => definition),
    ...snapshot.catalog.productions.map(({ definition }) => definition),
    ...snapshot.catalog.relationships.flatMap((rel) =>
      rel.joinMetrics?.record ? [rel.joinMetrics.record] : [],
    ),
    ...[
      snapshot.catalog.versions,
      snapshot.catalog.sources,
      snapshot.catalog.representations,
      snapshot.catalog.releases,
      snapshot.catalog.selections,
      snapshot.catalog.runs,
      snapshot.catalog.checks,
    ].flatMap((records) => records.map(({ record }) => record)),
  ]) {
    if (ref?.sha256) refs.add(JSON.stringify([ref.uri, ref.sha256]));
  }
  function evidenceExists(evidence: PublisherEvidence[] = []) {
    return evidence.every(
      ({ record }) => !record || refs.has(JSON.stringify([record.uri, record.sha256])),
    );
  }
  function exists(target: PublisherTarget | { kind: 'external' }) {
    if (target.kind === 'external') return true;
    if (target.kind === 'recipe') return recipeIds.has(target.recipeId);
    const dataset = datasetById.get(target.datasetId);
    if (!dataset) return false;
    if (target.kind === 'dataset') return exactDefinition(dataset, target);
    if (![dataset.alias, dataset.id].includes(versionById.get(target.versionId)?.dataset ?? ''))
      return false;
    return (
      target.kind === 'version' ||
      resourceById.get(target.representationId)?.version === target.versionId
    );
  }
  function periodIsOrdered(coverage?: PublisherRecord['coverage']) {
    const period = coverage?.period;
    return !period?.start || !period?.end || period.start <= period.end;
  }
  function validPreparedViews(record: PublisherRecord) {
    if (record.preparedViews === undefined) return true;
    if (record.target.kind !== 'dataset') return false;
    const dataset = datasetById.get(record.target.datasetId);
    if (!dataset) return false;
    const definition = snapshot.definitions[dataset.alias];
    const scalarTypes = new Set([
      'string',
      'boolean',
      'integer',
      'number',
      'date',
      'timestamp',
      'time',
    ]);
    const virtualNames = new Set(
      snapshot.catalog.identities
        .filter((identity) => identity.dataset === dataset.alias)
        .flatMap((identity) => identity.fields)
        .flatMap(({ path, virtual }) =>
          virtual && path.length === 1 && 'field' in path[0] ? [path[0].field] : [],
        ),
    );
    const ids = new Set<string>();
    return record.preparedViews.every(({ id, field: [step] }) => {
      if (ids.has(id) || !step || !('field' in step) || virtualNames.has(step.field)) return false;
      ids.add(id);
      const fields = definition?.properties?.filter(({ name }) => name === step.field) ?? [];
      const [field] = fields;
      return (
        fields.length === 1 &&
        !field.items &&
        !field.properties &&
        scalarTypes.has(field.logicalType ?? '')
      );
    });
  }
  const seen = new Set<string>();
  for (const record of records) {
    const key = JSON.stringify([record.target.kind, targetKey(record.target)]);
    if (
      seen.has(key) ||
      !exists(record.target) ||
      record.reuse?.some(({ target }) => !exists(target)) ||
      !periodIsOrdered(record.coverage) ||
      !validPreparedViews(record) ||
      record.cautions?.some(({ evidence }) => !evidenceExists(evidence)) ||
      record.history?.some(({ evidence }) => !evidenceExists(evidence))
    )
      return false;
    seen.add(key);
    if (
      record.target.kind !== 'dataset' &&
      (record.alternateNames ||
        record.variantDescription ||
        record.topics ||
        record.updateFrequency)
    )
      return false;
    if (record.target.kind !== 'representation' && record.resource) return false;
    if (
      record.resource?.kind === 'notification' &&
      ['directFile', 'externalApi'].includes(record.resource.destination?.kind ?? '')
    )
      return false;
    if (record.dates && new Set(record.dates.map(({ kind }) => kind)).size !== record.dates.length)
      return false;
    if (record.topics && new Set(record.topics.map(({ id }) => id)).size !== record.topics.length)
      return false;
    if (
      record.unknowns &&
      new Set(record.unknowns.map(({ fact }) => fact)).size !== record.unknowns.length
    )
      return false;
  }
  const guideIds = new Set<string>();
  for (const guide of guides) {
    if (
      guideIds.has(guide.id) ||
      !periodIsOrdered(guide.coverage) ||
      guide.links.some(({ target }) => !exists(target)) ||
      guide.links.some(({ target }) => {
        if (target.kind !== 'recipe') return false;
        const recipe = snapshot.catalog.recipes.find((item) => item.id === target.recipeId);
        const localInputs = recipe
          ? Object.values(recipe.inputs).filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        return (
          !recipe ||
          ![recipe.resultDataset, ...localInputs].some((alias) =>
            snapshot.catalog.datasets.some(
              (dataset) => dataset.alias === alias || dataset.id === alias,
            ),
          )
        );
      }) ||
      !evidenceExists(guide.evidence)
    )
      return false;
    guideIds.add(guide.id);
  }
  return true;
}

function validateSingleRecord(record: PublisherRecord, snapshot: CatalogSnapshot): boolean {
  return validateBindings([record], [], snapshot);
}

function validateSingleGuide(guide: PublisherGuide, snapshot: CatalogSnapshot): boolean {
  return validateBindings([], [guide], snapshot);
}

function isActionRecord(record: unknown): boolean {
  return object(record) && (record.rowActions !== undefined || record.readableFields !== undefined);
}

/** Read supported publisher facts from the already admitted, immutable catalog snapshot. */
export function publisherMetadata(snapshot: CatalogSnapshot): PublisherMetadata {
  const cached = cache.get(snapshot);
  if (cached) return cached;
  const datasets = new Map<string, PublisherDatasetMetadata>();
  const versions = new Map<string, PublisherRecord>();
  const representations = new Map<string, PublisherRecord>();
  const datasetsWithScopedTerms = new Set<string>();
  const recipes = new Map<string, PublisherRecord>();
  const refusals: ExtensionRefusal[] = [];
  let defaults: PublisherDefaults | undefined;
  let guides: PublisherGuide[] = [];
  let workflows: PublisherWorkflow[] = [];
  let contextualRelations: ContextualRelation[] = [];
  function keepRecord(record: PublisherRecord) {
    const { target } = record;
    const id = targetKey(target);
    if (target.kind === 'dataset') {
      datasets.set(id, { ...datasets.get(id), ...record });
    } else if (target.kind === 'recipe') {
      recipes.set(id, record);
    } else {
      const records = target.kind === 'version' ? versions : representations;
      records.set(id, record);
      if (mentions(record, 'terms')) datasetsWithScopedTerms.add(target.datasetId);
    }
  }

  function consume(key: string, versioned: boolean, read: (value: unknown) => void) {
    const values = extensionValues(snapshot, key);
    if (!values.length) return;
    try {
      if (values.length !== 1)
        throw new Error('More than one declaration claims the selected project.');
      const value = values[0];
      if (
        versioned &&
        object(value) &&
        Number.isSafeInteger(value.schemaVersion) &&
        value.schemaVersion !== 1
      ) {
        refusals.push({
          extension: key,
          code: 'unsupported_version',
          reason: 'This publisher metadata version is not supported.',
        });
        return;
      }
      read(value);
    } catch (error) {
      refusals.push({
        extension: key,
        code: 'malformed',
        reason: error instanceof Error ? error.message : 'Publisher metadata could not be read.',
      });
    }
  }
  applyLegacyProjectExtensions({
    snapshot,
    consume,
    datasets,
    setContextualRelations: (relations) => {
      contextualRelations = relations;
    },
  });
  consume(PUBLISHER_DISCOVERY, true, (value) => {
    if (
      !object(value) ||
      new TextEncoder().encode(JSON.stringify(value)).length > 512 * 1024 ||
      value.schemaVersion !== 1
    ) {
      throw new Error('Publisher metadata has an invalid field, date, link, or size.');
    }
    const allowedTopKeys = new Set(['schemaVersion', 'defaults', 'records', 'guides', 'workflows']);
    if (Object.keys(value).some((k) => !allowedTopKeys.has(k))) {
      throw new Error('Publisher metadata has an unsupported top-level property.');
    }
    if (
      (value.records !== undefined &&
        (!Array.isArray(value.records) || value.records.length > 1024)) ||
      (value.guides !== undefined && (!Array.isArray(value.guides) || value.guides.length > 32)) ||
      (value.workflows !== undefined &&
        (!Array.isArray(value.workflows) || value.workflows.length > 16))
    ) {
      throw new Error('Publisher metadata has an invalid collection or exceeds size limits.');
    }

    const rawRecords = (value.records ?? []) as unknown[];
    const rawGuides = (value.guides ?? []) as unknown[];
    const rawWorkflows = (value.workflows ?? []) as unknown[];
    const itemErrors: string[] = [];

    // Fast path when the entire extension is valid
    if (
      validatePublisherExtension(value) &&
      validateBindings(value.records ?? [], value.guides ?? [], snapshot) &&
      validWorkflows(value.workflows ?? [], value.records ?? [], snapshot)
    ) {
      defaults = value.defaults;
      for (const record of value.records ?? []) keepRecord(record);
      guides = value.guides ?? [];
      workflows = value.workflows ?? [];
      return;
    }

    // Dropping a stale or malformed exception could silently grant the catalog's wider terms.
    if (Object.hasOwn(value, 'defaults')) {
      throw new Error(
        'Check the catalog defaults and all publisher records, guides and workflows.',
      );
    }

    // Per-item tolerant isolation:
    // 1. Keep workflow + action-bearing record validation atomic per publisher-workflows invariant.
    const actionRecords = rawRecords.filter(isActionRecord);
    const plainRecords = rawRecords.filter((r) => !isActionRecord(r));

    const workflowsSchemaValid =
      (rawWorkflows.length === 0 ||
        validatePublisherExtension({ schemaVersion: 1, workflows: rawWorkflows })) &&
      (actionRecords.length === 0 ||
        validatePublisherExtension({ schemaVersion: 1, records: actionRecords }));

    const typedWorkflows = workflowsSchemaValid ? (rawWorkflows as PublisherWorkflow[]) : [];
    const typedActionRecords = workflowsSchemaValid ? (actionRecords as PublisherRecord[]) : [];
    const workflowsBoundValid =
      workflowsSchemaValid &&
      validateBindings(typedActionRecords, [], snapshot) &&
      validWorkflows(typedWorkflows, typedActionRecords, snapshot);

    const acceptedRecords: PublisherRecord[] = [];
    if (workflowsBoundValid) {
      workflows = typedWorkflows;
      acceptedRecords.push(...typedActionRecords);
    } else if (rawWorkflows.length > 0 || actionRecords.length > 0) {
      itemErrors.push(
        'Workflow or row-action bindings contain an invalid target, field, or parameter.',
      );
    }

    // 2. Isolate plain dataset/version/representation/recipe records individually.
    const targetKeysInPlain = new Map<string, number>();
    const actionTargetKeys = new Set(
      workflowsBoundValid
        ? typedActionRecords.map((r) => JSON.stringify([r.target.kind, targetKey(r.target)]))
        : [],
    );
    const validPlainCandidates: { key: string; record: PublisherRecord }[] = [];
    for (let i = 0; i < plainRecords.length; i++) {
      const candidate = plainRecords[i];
      if (!validatePublisherExtension({ schemaVersion: 1, records: [candidate] })) {
        itemErrors.push(`Record #${i + 1} has an invalid field, date, or link.`);
        continue;
      }
      const typed = candidate as PublisherRecord;
      if (!validateSingleRecord(typed, snapshot)) {
        itemErrors.push(`Record #${i + 1} has an unbound target, evidence, or prepared view.`);
        continue;
      }
      const key = JSON.stringify([typed.target.kind, targetKey(typed.target)]);
      targetKeysInPlain.set(key, (targetKeysInPlain.get(key) ?? 0) + 1);
      validPlainCandidates.push({ key, record: typed });
    }
    const reportedDuplicateTargets = new Set<string>();
    for (const { key, record } of validPlainCandidates) {
      if ((targetKeysInPlain.get(key) ?? 0) > 1 || actionTargetKeys.has(key)) {
        if (!reportedDuplicateTargets.has(key)) {
          reportedDuplicateTargets.add(key);
          itemErrors.push('Publisher metadata contains a duplicate target record.');
        }
        continue;
      }
      acceptedRecords.push(record);
    }

    for (const record of acceptedRecords) keepRecord(record);

    // 3. Isolate guides individually.
    const seenGuideIds = new Set<string>();
    const acceptedGuides: PublisherGuide[] = [];
    for (let i = 0; i < rawGuides.length; i++) {
      const candidate = rawGuides[i];
      if (!validatePublisherExtension({ schemaVersion: 1, guides: [candidate] })) {
        itemErrors.push(`Guide #${i + 1} has an invalid field, date, or link.`);
        continue;
      }
      const typed = candidate as PublisherGuide;
      if (seenGuideIds.has(typed.id) || !validateSingleGuide(typed, snapshot)) {
        itemErrors.push(`Guide "${typed.id}" has a duplicate id or unbound target/evidence.`);
        continue;
      }
      seenGuideIds.add(typed.id);
      acceptedGuides.push(typed);
    }
    guides = acceptedGuides;

    if (itemErrors.length > 0) {
      const preview = itemErrors.slice(0, 3).join(' ');
      const extra = itemErrors.length > 3 ? ` (+${itemErrors.length - 3} more)` : '';
      refusals.push({
        extension: PUBLISHER_DISCOVERY,
        code: 'malformed',
        reason: `${preview}${extra}`,
      });
    }
  });
  const result = {
    defaults,
    datasets,
    versions,
    representations,
    datasetsWithScopedTerms,
    recipes,
    guides,
    workflows,
    contextualRelations,
    refusals,
  };
  cache.set(snapshot, result);
  return result;
}
