import type { CatalogField, CatalogSnapshot, FieldPath } from '../../domain/types';
import { calendarDate, safeWebUrl, type PublisherRecord } from './schema';

type DocumentedFieldValues = {
  path: FieldPath;
  domain: string;
  locator: string;
  sourceUrl: string;
  checked: boolean;
  values: { value: string; label?: string }[];
  observedAt?: string;
  observedOffList?: { value: string; reason: string }[];
  unobserved?: string[];
  caveat?: string;
};

export const SPICY_DISCOVERY = 'urn:spicy-regs:discovery';
export const CONGRESS_RELATIONS = 'urn:congressional-tech:archive:upstream-relations';
export const SPICY_PROJECT = 'urn:spicy-regs:definitions';
export const CONGRESS_PROJECT = 'urn:congressional-tech:archive:project';

export type DeclaredPublisher = {
  id: string;
  name: string;
  url: string;
  note: string;
  kind: string;
};

export type PublisherDatasetMetadata = Partial<PublisherRecord> & {
  logicalName?: string;
  interpretation?: string;
  subject?: string;
  coverageStatement?: string;
  observationDate?: string;
  qualityNotes?: string;
  retainedInputReason?: {
    kind: string;
    assurance: string;
    fields?: string[];
    evidenceSha256?: string;
  };
  documentedValues?: DocumentedFieldValues[];
  declaredPublishers?: DeclaredPublisher[];
  intendedSourceFamilies?: string[];
  attributionMeaning?: string;
};

export type ContextualRelation = {
  id: string;
  family: string;
  table: string;
  rowMeaning: string;
  keyColumns: string[];
  joins: { field: string; table: string }[];
  limits: string;
};

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function text(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

export function optionalText(value: unknown, max?: number): value is string | undefined {
  return value === undefined || text(value, max);
}

export function rows(value: unknown, max: number): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length <= max && value.every(object);
}

export function names(value: unknown, max = 100): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every((entry) => text(entry, 256));
}

function fieldPaths(
  definition: CatalogField,
  requested: string,
  parents: FieldPath = [],
  prefix = '',
): FieldPath[] {
  const matches: FieldPath[] = [];
  for (const field of definition.properties ?? []) {
    const name = prefix ? `${prefix}.${field.name}` : field.name;
    const path: FieldPath = [...parents, { field: field.name }];
    if (name === requested) matches.push(path);
    if (requested.startsWith(`${name}.`)) {
      matches.push(...fieldPaths(field, requested, path, name));
    }
  }
  if (definition.items) {
    matches.push(...fieldPaths(definition.items, requested, [...parents, { each: true }], prefix));
  }
  return matches;
}

function documentedValues(value: unknown, definition?: CatalogField) {
  if (!object(value) || Object.keys(value).length > 32 || !definition)
    throw new Error('The documented code list has no matching disclosed definition.');
  return Object.entries(value).map(([key, entry]): DocumentedFieldValues => {
    const matches = fieldPaths(definition, key);
    if (
      matches.length !== 1 ||
      !object(entry) ||
      !text(entry.domain, 256) ||
      !text(entry.locator) ||
      !text(entry.source_url, 2048) ||
      !safeWebUrl(entry.source_url) ||
      typeof entry.checked !== 'boolean' ||
      !optionalText(entry.caveat) ||
      !optionalText(entry.observed_at, 40) ||
      (entry.unobserved !== undefined && !names(entry.unobserved, 1024)) ||
      !rows(entry.values, 1024) ||
      (entry.observed_off_list !== undefined && !rows(entry.observed_off_list, 1024))
    ) {
      throw new Error('A documented code list has an invalid field binding or source.');
    }
    const values = entry.values.map(({ value, label }) => {
      if (typeof value !== 'string' || value.length > 4096 || !optionalText(label))
        throw new Error('A documented code or label is malformed.');
      return { value, ...(label === undefined ? {} : { label }) };
    });
    const observedOffList = entry.observed_off_list?.map(({ value, reason }) => {
      if (typeof value !== 'string' || value.length > 4096 || !text(reason))
        throw new Error('An observed code or reason is malformed.');
      return { value, reason };
    });
    return {
      path: matches[0],
      domain: entry.domain,
      locator: entry.locator,
      sourceUrl: entry.source_url,
      checked: entry.checked,
      values,
      observedAt: entry.observed_at,
      observedOffList,
      unobserved: entry.unobserved,
      caveat: entry.caveat,
    };
  });
}

function inputReason(value: unknown): PublisherDatasetMetadata['retainedInputReason'] {
  if (!object(value)) throw new Error('A SpicyRegs retained-input note is malformed.');
  const { kind, assurance, fields, evidenceSha256 } = value;
  if (
    !text(kind, 256) ||
    !text(assurance) ||
    (fields !== undefined && !names(fields)) ||
    (evidenceSha256 !== undefined &&
      (typeof evidenceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(evidenceSha256)))
  ) {
    throw new Error('A SpicyRegs retained-input note is malformed.');
  }
  return { kind, assurance, fields, evidenceSha256 };
}

function spicyMetadata(value: Record<string, unknown>, snapshot: CatalogSnapshot) {
  if (
    !object(value.datasets) ||
    Object.keys(value.datasets).length > 1024 ||
    !rows(value.publishers, 256) ||
    !rows(value.sourceFamilies, 512) ||
    !rows(value.datasetAttribution, 1024) ||
    !text(value.attributionMeaning)
  ) {
    throw new Error('The SpicyRegs discovery inventories are malformed.');
  }
  const publishers = new Map<string, DeclaredPublisher>();
  for (const { id, name, url, note, kind } of value.publishers) {
    if (
      !text(id, 256) ||
      publishers.has(id) ||
      !text(name, 256) ||
      !text(url, 2048) ||
      !safeWebUrl(url) ||
      typeof note !== 'string' ||
      note.length > 4096 ||
      !text(kind, 256)
    ) {
      throw new Error('A declared SpicyRegs publisher is malformed.');
    }
    publishers.set(id, { id, name, url, note, kind });
  }
  const logicalNames = new Set(
    Object.values(value.datasets)
      .filter(object)
      .map((row) => row.logicalName),
  );
  const attribution = new Map<
    string,
    { declaredPublishers: DeclaredPublisher[]; intendedSourceFamilies: string[] }
  >();
  for (const { datasetName, publisherIds, inputFamilies } of value.datasetAttribution) {
    if (
      !text(datasetName, 256) ||
      !logicalNames.has(datasetName) ||
      attribution.has(datasetName) ||
      !names(publisherIds) ||
      publisherIds.some((id) => !publishers.has(id)) ||
      !names(inputFamilies)
    ) {
      throw new Error('A SpicyRegs attribution row has an invalid publisher or logical name.');
    }
    attribution.set(datasetName, {
      declaredPublishers: publisherIds.map((id) => publishers.get(id)!),
      intendedSourceFamilies: inputFamilies,
    });
  }
  const datasets = new Map(snapshot.catalog.datasets.map((row) => [row.alias, row]));
  const result = new Map<string, PublisherDatasetMetadata>();
  for (const [alias, entry] of Object.entries(value.datasets)) {
    const dataset = datasets.get(alias);
    if (
      !dataset ||
      !object(entry) ||
      !text(entry.logicalName, 256) ||
      !text(entry.interpretation, 256) ||
      !optionalText(entry.subject, 256) ||
      !optionalText(entry.coverageStatement) ||
      !optionalText(entry.qualityNotes) ||
      (entry.observationDate !== undefined &&
        (typeof entry.observationDate !== 'string' || !calendarDate(entry.observationDate)))
    ) {
      throw new Error('A SpicyRegs discovery row has an invalid dataset binding or description.');
    }
    const reason =
      entry.retainedInputReason === undefined ? undefined : inputReason(entry.retainedInputReason);
    result.set(dataset.id, {
      logicalName: entry.logicalName,
      interpretation: entry.interpretation,
      subject: entry.subject,
      coverageStatement: entry.coverageStatement,
      observationDate: entry.observationDate,
      qualityNotes: entry.qualityNotes,
      retainedInputReason: reason,
      ...attribution.get(entry.logicalName),
      attributionMeaning: value.attributionMeaning,
      ...(entry.documentedValues === undefined
        ? {}
        : {
            documentedValues: documentedValues(entry.documentedValues, snapshot.definitions[alias]),
          }),
    });
  }
  return result;
}

function congressMetadata(value: unknown): ContextualRelation[] {
  if (!rows(value, 100)) throw new Error('The Congress upstream relation inventory is malformed.');
  const ids = new Set<string>();
  return value.map(({ id, family, table, row_meaning, key_columns, joins, limits }) => {
    if (
      !text(id, 256) ||
      ids.has(id) ||
      !text(family, 256) ||
      !text(table, 256) ||
      !text(row_meaning) ||
      !names(key_columns) ||
      !rows(joins, 100) ||
      !text(limits)
    ) {
      throw new Error('A Congress upstream relation has invalid metadata.');
    }
    ids.add(id);
    const declaredJoins = joins.map(({ field, table: target }) => {
      if (!text(field, 256) || !text(target, 256))
        throw new Error('A declared upstream join is malformed.');
      return { field, table: target };
    });
    return {
      id,
      family,
      table,
      rowMeaning: row_meaning,
      keyColumns: key_columns,
      joins: declaredJoins,
      limits,
    };
  });
}

/** Isolate project-specific legacy publisher extension URNs (`urn:spicy-regs:discovery`, `urn:congressional-tech:archive:upstream-relations`). */
export function applyLegacyProjectExtensions(options: {
  snapshot: CatalogSnapshot;
  consume: (key: string, versioned: boolean, read: (value: unknown) => void) => void;
  datasets: Map<string, PublisherDatasetMetadata>;
  setContextualRelations: (relations: ContextualRelation[]) => void;
}): void {
  const { snapshot, consume, datasets, setContextualRelations } = options;
  if (snapshot.catalog.project.id === SPICY_PROJECT) {
    consume(SPICY_DISCOVERY, true, (value) => {
      if (!object(value) || value.schemaVersion !== 1)
        throw new Error('The SpicyRegs discovery version is missing.');
      for (const [id, entry] of spicyMetadata(value, snapshot)) datasets.set(id, entry);
    });
  }
  if (snapshot.catalog.project.id === CONGRESS_PROJECT) {
    consume(CONGRESS_RELATIONS, false, (value) => {
      setContextualRelations(congressMetadata(value));
    });
  }
}
