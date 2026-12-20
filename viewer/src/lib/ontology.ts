import { viewerLinks } from '../../deployments/spicygov';
import { whenClauses } from '../domain/row-actions';
import { matchesCatalogPin } from './catalog-pin';
import type { CatalogImport, CatalogSnapshot, FieldPath, FieldStep } from '../domain/types';
import { pathLabel, titleOf } from './display';
import { datasetLayer, normalizeDatasetRef, type LayerId } from './dataset-layer';

export type CrossStackConceptOccurrence = {
  catalogId: string;
  canonicalCatalogId: string;
  registrationId?: string;
  catalogTitle: string;
  dataset: string;
  datasetId?: string;
  datasetTitle?: string;
  fieldPath: string;
  path: FieldPath;
  layer?: LayerId;
  resolved: boolean;
  lockSha256?: string;
  catalogSha256?: string;
};

export type CrossStackConcept = {
  concept: string;
  definition: string;
  conceptKind?: 'identifier' | 'attribute';
  description?: string;
  iriTemplate?: string;
  exactMatch: string[];
  closeMatch: string[];
  canonicalUrls: string[];
  catalogIds: string[];
  sharedAcrossCatalogs: boolean;
  occurrences: CrossStackConceptOccurrence[];
  occurrenceCount?: number;
  registrationIds?: string[];
};

export type ImportedCatalogLink = {
  fromCatalogId: string;
  peerAlias: string;
  toCatalogId: string;
  audience: 'local' | 'public';
  lockSha256: string;
  resolved: boolean;
  catalogSha256?: string;
};

export type ViewerLinkEndpoint = {
  catalogId: string;
  catalogSha256: string;
  dataset: string;
  title: string;
  fields?: string[];
};

export type CrossStackViewerLink = {
  id: string;
  origin?: 'federation' | 'derived';
  concept?: string;
  source: ViewerLinkEndpoint;
  target: ViewerLinkEndpoint;
};

export type CrossStackOntology = {
  catalogs: {
    id: string;
    catalogId: string;
    title: string;
    audience: 'public' | 'local';
    conceptCount: number;
    datasetCount: number;
  }[];
  imports: ImportedCatalogLink[];
  viewerLinks?: CrossStackViewerLink[];
  concepts: CrossStackConcept[];
  summary: {
    catalogCount: number;
    totalConcepts: number;
    sharedConceptCount: number;
    occurrenceCount: number;
    importCount: number;
  };
  sliced?: boolean;
};

type OntologyDataset = { id: string; alias: string; title: string; layer: LayerId };

export type OntologySnapshotInput = Pick<CatalogSnapshot, 'id' | 'catalogId' | 'title' | 'audience' | 'identity' | 'federation'> & {
  catalog: Pick<CatalogSnapshot['catalog'], 'id' | 'audience' | 'concepts' | 'imports'> & {
    datasets: OntologyDataset[];
  };
  disclosedPaths?: Record<string, unknown>;
};

function downstreamDatasets(snap: CatalogSnapshot, charge: (value: unknown) => void, check: () => void) {
  const aliases = new Map(snap.catalog.datasets.map((dataset) => [dataset.alias, dataset]));
  const ids = new Map(snap.catalog.datasets.map((dataset) => [dataset.id, dataset]));
  const downstream = new Set<string>();
  for (const recipe of snap.catalog.recipes ?? []) {
    charge(recipe);
    for (const input of Object.values(recipe.inputs)) {
      check();
      if (typeof input !== 'string' || !recipe.resultDataset) continue;
      for (const dataset of [aliases.get(normalizeDatasetRef(input)), ids.get(input)]) {
        if (dataset && recipe.resultDataset !== dataset.alias && recipe.resultDataset !== dataset.id) {
          downstream.add(dataset.id);
        }
      }
    }
  }
  for (const production of snap.catalog.productions ?? []) {
    charge(production);
    const outputs = new Set(production.outputs);
    for (const input of production.inputs) {
      check();
      const dataset = aliases.get(input);
      if (dataset && outputs.size > Number(outputs.has(dataset.alias)) + Number(outputs.has(dataset.id))) {
        downstream.add(dataset.id);
      }
    }
  }
  return downstream;
}

export function projectSnapshotForOntology(
  snap: CatalogSnapshot, charge: (value: unknown) => void = () => {}, check: () => void = () => {},
): OntologySnapshotInput {
  const ext = snap.catalog.extensions?.['urn:ddk:catalog:assembly'] as
    | Record<string, unknown>
    | undefined;
  const paths = snap.audience === 'public' ? ext?.disclosedDefinitionPaths : undefined;
  for (const entry of Object.entries(snap.catalog.imports ?? {})) charge(entry);
  for (const { fields, ...concept } of snap.catalog.concepts ?? []) {
    charge(concept);
    for (const field of fields) charge(field);
  }
  for (const [alias, pathsForDataset] of Object.entries(paths ?? {})) {
    charge(alias);
    if (Array.isArray(pathsForDataset)) for (const path of pathsForDataset) charge(path);
  }
  for (const dataset of snap.catalog.datasets) charge(dataset);
  const downstream = downstreamDatasets(snap, charge, check);
  return {
    id: snap.id,
    catalogId: snap.catalogId,
    audience: snap.audience,
    title: snap.title,
    identity: snap.identity,
    ...(snap.federation && { federation: snap.federation }),
    catalog: {
      id: snap.catalog.id,
      audience: snap.catalog.audience,
      imports: snap.catalog.imports,
      concepts: snap.catalog.concepts,
      datasets: snap.catalog.datasets.map((dataset) => {
        check();
        return {
        id: dataset.id,
        alias: dataset.alias,
        title: titleOf(dataset),
        layer: datasetLayer(snap, dataset, downstream.has(dataset.id), check),
        };
      }),
    },
    ...(paths && typeof paths === 'object' && !Array.isArray(paths)
      ? { disclosedPaths: paths as Record<string, unknown> }
      : {}),
  };
}

function occurrenceKey(occ: CrossStackConceptOccurrence): string {
  return JSON.stringify([occ.catalogId, occ.dataset, occ.fieldPath, occ.resolved ? null : occ.lockSha256]);
}

type ConceptBuilder = {
  concept: string;
  definition: string;
  conceptKind?: 'identifier' | 'attribute';
  description?: string;
  iriTemplate?: string;
  exactMatch: Set<string>;
  closeMatch: Set<string>;
  canonicalUrls: Set<string>;
  catalogIds: Set<string>;
  occurrences: CrossStackConceptOccurrence[];
  occurrenceKeys: Set<string>;
};

function formatConceptPath(path: FieldPath): string {
  return pathLabel(path);
}

function resolveImportedSnapshot(
  snapshots: readonly OntologySnapshotInput[],
  imp: CatalogImport | undefined,
): OntologySnapshotInput | undefined {
  if (!imp) return undefined;
  return snapshots.find(
    (s) =>
      s.catalog.id === imp.id &&
      s.audience === imp.audience &&
      s.identity.lockSha256 === imp.lockSha256,
  );
}

function grantedPaths(snap: OntologySnapshotInput, check: () => void): Map<string, Set<string>> {
  const entries = new Map<string, Set<string>>();
  for (const [alias, paths] of Object.entries(snap.disclosedPaths ?? {})) {
    if (!Array.isArray(paths)) continue;
    const granted = new Set<string>();
    for (const path of paths) {
      check();
      if (!Array.isArray(path) || !path.length) continue;
      if (!path.every((step): step is FieldStep => Boolean(step) && typeof step === 'object' &&
        (typeof step.field === 'string' || step.each === true))) continue;
      granted.add(JSON.stringify(path));
    }
    entries.set(alias, granted);
  }
  return entries;
}

/**
 * Assemble a deduplicated cross-stack ontology across all loaded catalog snapshots,
 * aligning shared concept URIs, SKOS matches, lock-verified peer imports, and dataset occurrences.
 */
export function buildCrossStackOntology(
  snapshots: readonly OntologySnapshotInput[],
  charge: (value: unknown) => void = () => {},
  check: () => void = () => {},
): CrossStackOntology {
  const conceptMap = new Map<string, ConceptBuilder>();
  const imports: ImportedCatalogLink[] = [];
  const importKeys = new Set<string>();
  const catalogConceptCount = new Map(snapshots.map((snap) => [snap.id, new Set<string>()]));

  const datasets = new Map(snapshots.map((snap) => {
    const datasetByRef = new Map<string, OntologyDataset>();
    for (const ds of snap.catalog.datasets) {
      check();
      datasetByRef.set(ds.id, ds);
      datasetByRef.set(ds.alias, ds);
    }
    return [snap, datasetByRef] as const;
  }));
  const grants = new Map(snapshots.filter((snap) => snap.audience === 'public').map((snap) => [snap, grantedPaths(snap, check)]));

  // A viewer link does not change the publisher's list of catalog imports.
  function endpoint({ pin, dataset, paths, when }: (typeof viewerLinks)[number]['source']) {
    const snap = snapshots.find((candidate) => matchesCatalogPin(pin, candidate));
    if (!snap) return;
    const ds = datasets.get(snap)?.get(dataset);
    const allowed = grants.get(snap)?.get(dataset);
    const keys = [...paths, ...whenClauses(when).map(({ field }) => [{ field }])];
    if (!ds || !keys.every((path) => allowed?.has(JSON.stringify(path)))) return;
    const fieldNames = paths
      .map((p) => (p.length === 1 && 'field' in p[0] ? p[0].field : undefined))
      .filter((f): f is string => typeof f === 'string');
    return {
      catalogId: snap.id,
      catalogSha256: snap.identity.catalogSha256,
      dataset,
      title: ds.title,
      ...(fieldNames.length === paths.length && fieldNames.length > 0 ? { fields: fieldNames } : {}),
    };
  }
  const selected = snapshots.find((s) => s.federation)?.federation;
  const links: CrossStackViewerLink[] = (selected?.links ?? viewerLinks).flatMap((link) => {
    check();
    const source = endpoint(link.source);
    const target = endpoint(link.target);
    if (!source || !target) return [];
    const origin: 'federation' | 'derived' | undefined =
      'origin' in link && (link.origin === 'federation' || link.origin === 'derived')
        ? link.origin
        : undefined;
    const concept: string | undefined =
      'concept' in link && typeof link.concept === 'string' ? link.concept : undefined;
    const entry: CrossStackViewerLink = {
      id: link.id,
      ...(origin ? { origin } : {}),
      ...(concept ? { concept } : {}),
      source,
      target,
    };
    charge(entry);
    return [entry];
  });

  for (const snap of snapshots) {
    for (const [peerAlias, imp] of Object.entries(snap.catalog.imports ?? {})) {
      const targetSnap = resolveImportedSnapshot(snapshots, imp);
      const toCatalogId = targetSnap?.id ?? imp.id;
      const impKey = `${snap.id}->${peerAlias}->${toCatalogId}`;
      if (!importKeys.has(impKey)) {
        importKeys.add(impKey);
        const entry: ImportedCatalogLink = {
          fromCatalogId: snap.id,
          peerAlias,
          toCatalogId,
          audience: imp.audience,
          lockSha256: imp.lockSha256,
          resolved: Boolean(targetSnap),
          ...(targetSnap?.identity.catalogSha256
            ? { catalogSha256: targetSnap.identity.catalogSha256 }
            : {}),
        };
        charge([snap.catalog.id, peerAlias, imp.id, imp.audience, imp.lockSha256, entry.resolved]);
        imports.push(entry);
      }
    }

    for (const item of snap.catalog.concepts ?? []) {
      check();
      const uri = item.concept?.trim();
      if (!uri) continue;

      const admittedOccurrences: CrossStackConceptOccurrence[] = [];

      for (const field of item.fields ?? []) {
        check();
        let resolvedSnap: OntologySnapshotInput | undefined = snap;
        let imp: CatalogImport | undefined;
        if (field.catalog) {
          imp = snap.catalog.imports?.[field.catalog];
          resolvedSnap = resolveImportedSnapshot(snapshots, imp);
        }
        let resolvedDs = resolvedSnap ? datasets.get(resolvedSnap)?.get(field.dataset) : undefined;
        const structuredPath: FieldPath = Array.isArray(field.path)
          ? field.path.map((step) => ('field' in step ? { field: step.field } : { each: true }))
          : [];
        const fieldPath = formatConceptPath(structuredPath);

        if (resolvedSnap?.audience === 'public' &&
            (!resolvedDs || !grants.get(resolvedSnap)?.get(resolvedDs.alias)?.has(JSON.stringify(structuredPath)))) {
          if (!field.catalog) continue;
          resolvedDs = undefined;
        }
        if (field.catalog && !resolvedDs) resolvedSnap = undefined;

        const datasetAlias = resolvedDs?.alias ?? field.dataset;
        const canonicalCatalogId = resolvedSnap?.catalog.id ?? imp?.id ?? field.catalog ?? snap.catalog.id;
        const occCatalogId = resolvedSnap?.id ?? canonicalCatalogId;

        const occResolved = Boolean(resolvedSnap && resolvedDs);
        const lockSha = resolvedSnap?.identity.lockSha256 ?? imp?.lockSha256;
        const catSha = resolvedSnap?.identity.catalogSha256;
        const occ: CrossStackConceptOccurrence = {
            catalogId: occCatalogId,
            canonicalCatalogId,
            ...(resolvedSnap ? { registrationId: resolvedSnap.id } : {}),
            catalogTitle: resolvedSnap?.title ?? field.catalog ?? canonicalCatalogId,
            dataset: datasetAlias,
            ...(resolvedDs?.id ? { datasetId: resolvedDs.id } : {}),
            ...(resolvedDs ? { datasetTitle: resolvedDs.title } : {}),
            fieldPath,
            path: structuredPath,
            ...(resolvedDs ? { layer: resolvedDs.layer } : {}),
            resolved: occResolved,
            ...(lockSha ? { lockSha256: lockSha } : {}),
            ...(catSha ? { catalogSha256: catSha } : {}),
        };
        charge([occ.canonicalCatalogId, occ.dataset, occ.path, occ.resolved, occ.resolved ? null : occ.lockSha256 ?? null]);
        admittedOccurrences.push(occ);
      }

      if (admittedOccurrences.length === 0) continue;

      const { fields: _fields, ...description } = item;
      charge(description);
      let builder = conceptMap.get(uri);
      if (!builder) {
        builder = {
          concept: uri,
          definition: item.definition || uri.split(':').pop() || uri,
          conceptKind: item.conceptKind,
          description: item.description,
          iriTemplate: item.iriTemplate,
          exactMatch: new Set<string>(),
          closeMatch: new Set<string>(),
          canonicalUrls: new Set<string>(),
          catalogIds: new Set<string>(),
          occurrences: [],
          occurrenceKeys: new Set<string>(),
        };
        conceptMap.set(uri, builder);
      } else {
        if (!builder.conceptKind && item.conceptKind) builder.conceptKind = item.conceptKind;
        if (!builder.description && item.description) builder.description = item.description;
        if (!builder.iriTemplate && item.iriTemplate) builder.iriTemplate = item.iriTemplate;
      }
      for (const m of item.exactMatch ?? []) if (m) builder.exactMatch.add(m);
      for (const m of item.closeMatch ?? []) if (m) builder.closeMatch.add(m);
      for (const u of item.canonicalUrls ?? []) if (u) builder.canonicalUrls.add(u);

      for (const occ of admittedOccurrences) {
        check();
        const occKey = occurrenceKey(occ);
        builder.catalogIds.add(occ.canonicalCatalogId);
        if (occ.resolved && occ.registrationId) catalogConceptCount.get(occ.registrationId)?.add(uri);
        if (!builder.occurrenceKeys.has(occKey)) {
          builder.occurrenceKeys.add(occKey);
          builder.occurrences.push(occ);
        }
      }
    }
  }

  const checkedSort = <T>(items: T[], compare: (a: T, b: T) => number): T[] =>
    items.sort((a, b) => {
      check();
      return compare(a, b);
    });
  const textOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const concepts: CrossStackConcept[] = [...conceptMap.values()]
    .map((b) => {
      check();
      const catalogIds = checkedSort([...b.catalogIds], textOrder);
      const occurrences = checkedSort(b.occurrences,
        (a, c) =>
          textOrder(a.catalogId, c.catalogId) ||
          textOrder(a.dataset, c.dataset) ||
          textOrder(a.fieldPath, c.fieldPath),
      );
      return {
        concept: b.concept,
        definition: b.definition,
        ...(b.conceptKind ? { conceptKind: b.conceptKind } : {}),
        ...(b.description ? { description: b.description } : {}),
        ...(b.iriTemplate ? { iriTemplate: b.iriTemplate } : {}),
        exactMatch: checkedSort([...b.exactMatch], textOrder),
        closeMatch: checkedSort([...b.closeMatch], textOrder),
        canonicalUrls: checkedSort([...b.canonicalUrls], textOrder),
        catalogIds,
        sharedAcrossCatalogs: catalogIds.length > 1,
        occurrences,
      };
    });
  checkedSort(concepts, (a, b) =>
        Number(b.sharedAcrossCatalogs) - Number(a.sharedAcrossCatalogs) ||
        b.catalogIds.length - a.catalogIds.length ||
        b.occurrences.length - a.occurrences.length ||
        textOrder(a.concept, b.concept),
    );

  const catalogs = snapshots.map((snap) => ({
    id: snap.id,
    catalogId: snap.catalog.id,
    title: snap.title,
    audience: snap.audience,
    conceptCount: catalogConceptCount.get(snap.id)?.size ?? 0,
    datasetCount: snap.catalog.datasets.length,
  }));

  return {
    catalogs,
    ...(links.length && { viewerLinks: links }),
    imports: checkedSort(imports,
      (a, b) =>
        textOrder(a.fromCatalogId, b.fromCatalogId) ||
        textOrder(a.peerAlias, b.peerAlias),
    ),
    concepts,
    summary: {
      catalogCount: catalogs.length,
      totalConcepts: concepts.length,
      sharedConceptCount: concepts.filter((c) => c.sharedAcrossCatalogs).length,
      occurrenceCount: concepts.reduce((acc, c) => acc + c.occurrences.length, 0),
      importCount: imports.length,
    },
  };
}

function expandCatalogRefIds(ontology: CrossStackOntology, refId: string): Set<string> {
  const ids = new Set<string>([refId]);
  for (const cat of ontology.catalogs) {
    if (cat.catalogId === refId) ids.add(cat.id);
  }
  return ids;
}

function expandCatalogRefIdsForIndex(ontology: CrossStackOntology, refId: string): Set<string> {
  const ids = new Set<string>([refId]);
  for (const cat of ontology.catalogs) {
    if (cat.id === refId || cat.catalogId === refId) {
      ids.add(cat.id);
      ids.add(cat.catalogId);
    }
  }
  return ids;
}

export function filterCrossStackOntology(
  ontology: CrossStackOntology,
  filters: {
    concept?: string;
    concepts?: readonly string[];
    catalogId?: string;
    kind?: 'identifier' | 'attribute';
    sharedOnly?: boolean;
  } = {},
  check: () => void = () => {},
): CrossStackOntology {
  const needle = filters.concept?.trim().toLowerCase() ?? '';
  const exactConcepts =
    filters.concepts && filters.concepts.length > 0
      ? new Set(filters.concepts.map((u) => u.trim()).filter(Boolean))
      : undefined;
  const targetCatalog = filters.catalogId?.trim() ?? '';
  const targetCatalogIds = targetCatalog ? expandCatalogRefIds(ontology, targetCatalog) : undefined;
  const targetIsCanonical = targetCatalog
    ? ontology.catalogs.some((cat) => cat.catalogId === targetCatalog)
    : false;
  const targetIsRegistration = targetCatalog
    ? ontology.catalogs.some((cat) => cat.id === targetCatalog)
    : false;
  const indexCatalogIds = targetCatalog ? expandCatalogRefIdsForIndex(ontology, targetCatalog) : undefined;
  const targetKind = filters.kind;
  const sharedOnly = Boolean(filters.sharedOnly);

  const filtered = ontology.concepts.filter((c) => {
    check();
    if (sharedOnly && !c.sharedAcrossCatalogs) return false;
    if (targetKind && c.conceptKind !== targetKind) return false;
    if (exactConcepts && exactConcepts.size > 0) {
      if (!exactConcepts.has(c.concept) && !c.exactMatch.some((m) => exactConcepts.has(m))) {
        return false;
      }
    }
    if (targetCatalogIds) {
      if (c.occurrences.length > 0) {
        if (
          !c.occurrences.some((occ) => {
            check();
            return (
              targetCatalogIds.has(occ.catalogId) ||
              (occ.registrationId === undefined && targetCatalogIds.has(occ.canonicalCatalogId))
            );
          })
        ) {
          return false;
        }
      } else if ((c.occurrenceCount ?? 0) > 0 && indexCatalogIds) {
        if (c.registrationIds !== undefined) {
          if (targetIsCanonical) {
            const matched =
              c.catalogIds.some((id) => indexCatalogIds.has(id)) ||
              c.registrationIds.some((id) => targetCatalogIds.has(id));
            if (!matched) return false;
          } else if (targetIsRegistration) {
            const matched =
              c.registrationIds.includes(targetCatalog) || c.catalogIds.includes(targetCatalog);
            if (!matched) return false;
          } else if (!c.catalogIds.includes(targetCatalog) && !c.registrationIds.includes(targetCatalog)) {
            return false;
          }
        } else if (!c.catalogIds.some((id) => indexCatalogIds.has(id))) {
          return false;
        }
      } else {
        return false;
      }
    }
    if (needle) {
      const haystack = [
        c.concept,
        c.definition,
        c.description ?? '',
        ...c.exactMatch,
        ...c.closeMatch,
      ]
        .join('\n')
        .toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });

  return {
    ...ontology,
    ...(ontology.viewerLinks && targetCatalogIds && {
      viewerLinks: ontology.viewerLinks.filter(({ source, target }) =>
        targetCatalogIds.has(source.catalogId) || targetCatalogIds.has(target.catalogId)),
    }),
    concepts: filtered,
    summary: {
      catalogCount: ontology.catalogs.length,
      totalConcepts: filtered.length,
      sharedConceptCount: filtered.filter((c) => c.sharedAcrossCatalogs).length,
      occurrenceCount: filtered.reduce((acc, c) => acc + (c.occurrences.length || c.occurrenceCount || 0), 0),
      importCount: ontology.imports.length,
    },
  };
}

export function otherStackOccurrencesForConcept(
  ontology: CrossStackOntology,
  conceptUri: string,
  currentCatalogId: string,
): CrossStackConceptOccurrence[] {
  const canonicalId = ontology.catalogs.find((entry) => entry.id === currentCatalogId)?.catalogId ?? currentCatalogId;
  const matched = ontology.concepts.filter(
    (c) => c.concept === conceptUri || c.exactMatch.includes(conceptUri),
  );
  const out: CrossStackConceptOccurrence[] = [];
  const seen = new Set<string>();
  for (const concept of matched) {
    for (const occ of concept.occurrences) {
      if (occ.canonicalCatalogId === canonicalId) continue;
      const key = occurrenceKey(occ);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(occ);
    }
  }
  return out;
}
