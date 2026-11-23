import type {
  CatalogCheck,
  CatalogConcept,
  CatalogDataset,
  CatalogProduction,
  CatalogRecipe,
  CatalogRelationship,
  CatalogRepresentation,
  CatalogSnapshot,
  CatalogVersion,
  ReportCheck,
} from '../domain/types';

type CatalogIdentity = CatalogSnapshot['catalog']['identities'][number];
type CatalogRelease = CatalogSnapshot['catalog']['releases'][number];
type CatalogRun = CatalogSnapshot['catalog']['runs'][number];
type CatalogSelection = CatalogSnapshot['catalog']['selections'][number];
type CatalogSource = CatalogSnapshot['catalog']['sources'][number];

export interface SnapshotIndex {
  readonly datasetsById: ReadonlyMap<string, CatalogDataset>;
  readonly datasetsByAlias: ReadonlyMap<string, CatalogDataset>;
  readonly datasetCountByContract: ReadonlyMap<string, number>;
  readonly versionsById: ReadonlyMap<string, CatalogVersion>;
  readonly versionsByDatasetRef: ReadonlyMap<string, readonly CatalogVersion[]>;
  readonly repsById: ReadonlyMap<string, CatalogRepresentation>;
  readonly repsByVersion: ReadonlyMap<string, readonly CatalogRepresentation[]>;
  readonly releasesById: ReadonlyMap<string, CatalogRelease>;
  readonly releasesByVersion: ReadonlyMap<string, readonly CatalogRelease[]>;
  readonly selectionsByRelease: ReadonlyMap<string, readonly CatalogSelection[]>;
  readonly matchingSelections: readonly CatalogSelection[];
  readonly identitiesByDatasetRef: ReadonlyMap<string, readonly CatalogIdentity[]>;
  readonly relationshipsByDatasetRef: ReadonlyMap<string, readonly CatalogRelationship[]>;
  readonly recipesByDatasetRef: ReadonlyMap<string, readonly CatalogRecipe[]>;
  readonly conceptsByDatasetRef: ReadonlyMap<string, readonly CatalogConcept[]>;
  readonly checksBySubject: ReadonlyMap<string, readonly CatalogCheck[]>;
  readonly reportChecksBySubject: ReadonlyMap<string, readonly ReportCheck[]>;
  readonly runsByVersion: ReadonlyMap<string, readonly CatalogRun[]>;
  readonly productionsByDatasetRef: ReadonlyMap<string, readonly CatalogProduction[]>;
  readonly sourcesById: ReadonlyMap<string, CatalogSource>;
  datasetByRef(ref: string | undefined): CatalogDataset | undefined;
  versionsForDataset(dataset: Pick<CatalogDataset, 'id' | 'alias'>): readonly CatalogVersion[];
  identitiesForDataset(dataset: Pick<CatalogDataset, 'id' | 'alias'>): readonly CatalogIdentity[];
  relationshipsForDataset(
    dataset: Pick<CatalogDataset, 'id' | 'alias'>,
  ): readonly CatalogRelationship[];
  recipesForDataset(dataset: Pick<CatalogDataset, 'id' | 'alias'>): readonly CatalogRecipe[];
  conceptsForDataset(dataset: Pick<CatalogDataset, 'id' | 'alias'>): readonly CatalogConcept[];
  productionsForDataset(dataset: Pick<CatalogDataset, 'id' | 'alias'>): readonly CatalogProduction[];
  selectedVersionForDataset(
    dataset: Pick<CatalogDataset, 'id' | 'alias'>,
  ): CatalogVersion | undefined;
}

interface SnapshotCacheSignature {
  datasetsRef: unknown;
  datasetsLen: number;
  versionsRef: unknown;
  versionsLen: number;
  repsRef: unknown;
  repsLen: number;
  releasesRef: unknown;
  releasesLen: number;
  releaseMembers: readonly { ref: unknown; len: number }[];
  selectionsRef: unknown;
  selectionsLen: number;
  curSelAuth?: string;
  curSelPurpose?: string;
  identitiesRef: unknown;
  identitiesLen: number;
  relationshipsRef: unknown;
  relationshipsLen: number;
  recipesRef: unknown;
  recipesLen: number;
  conceptsRef: unknown;
  conceptsLen: number;
  checksRef: unknown;
  checksLen: number;
  runsRef: unknown;
  runsLen: number;
  productionsRef: unknown;
  productionsLen: number;
  sourcesRef: unknown;
  sourcesLen: number;
  reportChecksRef: unknown;
  reportChecksLen: number;
}

const indexCache = new WeakMap<
  CatalogSnapshot,
  { sig: SnapshotCacheSignature; index: SnapshotIndex }
>();

function captureSignature(snapshot: CatalogSnapshot): SnapshotCacheSignature {
  const c = snapshot.catalog;
  const r = snapshot.report;
  const releases = c.releases ?? [];
  return {
    datasetsRef: c.datasets,
    datasetsLen: c.datasets?.length ?? 0,
    versionsRef: c.versions,
    versionsLen: c.versions?.length ?? 0,
    repsRef: c.representations,
    repsLen: c.representations?.length ?? 0,
    releasesRef: releases,
    releasesLen: releases.length,
    releaseMembers: releases.map((rel) => ({
      ref: rel.members,
      len: rel.members?.length ?? 0,
    })),
    selectionsRef: c.selections,
    selectionsLen: c.selections?.length ?? 0,
    curSelAuth: c.currentSelection?.authority,
    curSelPurpose: c.currentSelection?.purpose,
    identitiesRef: c.identities,
    identitiesLen: c.identities?.length ?? 0,
    relationshipsRef: c.relationships,
    relationshipsLen: c.relationships?.length ?? 0,
    recipesRef: c.recipes,
    recipesLen: c.recipes?.length ?? 0,
    conceptsRef: c.concepts,
    conceptsLen: c.concepts?.length ?? 0,
    checksRef: c.checks,
    checksLen: c.checks?.length ?? 0,
    runsRef: c.runs,
    runsLen: c.runs?.length ?? 0,
    productionsRef: c.productions,
    productionsLen: c.productions?.length ?? 0,
    sourcesRef: c.sources,
    sourcesLen: c.sources?.length ?? 0,
    reportChecksRef: r?.checks,
    reportChecksLen: r?.checks?.length ?? 0,
  };
}

function signatureMatches(sig: SnapshotCacheSignature, snapshot: CatalogSnapshot): boolean {
  const c = snapshot.catalog;
  const r = snapshot.report;
  const releases = c.releases ?? [];
  if (
    sig.datasetsRef !== c.datasets ||
    sig.datasetsLen !== (c.datasets?.length ?? 0) ||
    sig.versionsRef !== c.versions ||
    sig.versionsLen !== (c.versions?.length ?? 0) ||
    sig.repsRef !== c.representations ||
    sig.repsLen !== (c.representations?.length ?? 0) ||
    sig.releasesRef !== releases ||
    sig.releasesLen !== releases.length ||
    sig.selectionsRef !== c.selections ||
    sig.selectionsLen !== (c.selections?.length ?? 0) ||
    sig.curSelAuth !== c.currentSelection?.authority ||
    sig.curSelPurpose !== c.currentSelection?.purpose ||
    sig.identitiesRef !== c.identities ||
    sig.identitiesLen !== (c.identities?.length ?? 0) ||
    sig.relationshipsRef !== c.relationships ||
    sig.relationshipsLen !== (c.relationships?.length ?? 0) ||
    sig.recipesRef !== c.recipes ||
    sig.recipesLen !== (c.recipes?.length ?? 0) ||
    sig.conceptsRef !== c.concepts ||
    sig.conceptsLen !== (c.concepts?.length ?? 0) ||
    sig.checksRef !== c.checks ||
    sig.checksLen !== (c.checks?.length ?? 0) ||
    sig.runsRef !== c.runs ||
    sig.runsLen !== (c.runs?.length ?? 0) ||
    sig.productionsRef !== c.productions ||
    sig.productionsLen !== (c.productions?.length ?? 0) ||
    sig.sourcesRef !== c.sources ||
    sig.sourcesLen !== (c.sources?.length ?? 0) ||
    sig.reportChecksRef !== r?.checks ||
    sig.reportChecksLen !== (r?.checks?.length ?? 0)
  ) {
    return false;
  }
  for (let i = 0; i < releases.length; i++) {
    const prev = sig.releaseMembers[i];
    const rel = releases[i];
    if (!prev || prev.ref !== rel.members || prev.len !== (rel.members?.length ?? 0)) {
      return false;
    }
  }
  return true;
}

function pushToMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
}

function collectForDataset<T>(
  map: ReadonlyMap<string, readonly T[]>,
  dataset: Pick<CatalogDataset, 'id' | 'alias'>,
): readonly T[] {
  const byAlias = map.get(dataset.alias) ?? [];
  if (dataset.id === dataset.alias) return byAlias;
  const byId = map.get(dataset.id) ?? [];
  if (byAlias.length === 0) return byId;
  if (byId.length === 0) return byAlias;
  const seen = new Set<T>(byAlias);
  const combined = [...byAlias];
  for (const item of byId) {
    if (!seen.has(item)) {
      seen.add(item);
      combined.push(item);
    }
  }
  return combined;
}

export function buildSnapshotIndex(snapshot: CatalogSnapshot): SnapshotIndex {
  const { catalog, report } = snapshot;
  const datasetsById = new Map<string, CatalogDataset>();
  const datasetsByAlias = new Map<string, CatalogDataset>();
  const datasetCountByContract = new Map<string, number>();

  for (const ds of catalog.datasets ?? []) {
    datasetsById.set(ds.id, ds);
    datasetsByAlias.set(ds.alias, ds);
    const cid = ds.definition?.contractId;
    if (cid) datasetCountByContract.set(cid, (datasetCountByContract.get(cid) ?? 0) + 1);
  }

  const versionsById = new Map<string, CatalogVersion>();
  const versionsByDatasetRef = new Map<string, CatalogVersion[]>();
  for (const v of catalog.versions ?? []) {
    versionsById.set(v.id, v);
    pushToMap(versionsByDatasetRef, v.dataset, v);
  }

  const repsById = new Map<string, CatalogRepresentation>();
  const repsByVersion = new Map<string, CatalogRepresentation[]>();
  for (const r of catalog.representations ?? []) {
    repsById.set(r.id, r);
    pushToMap(repsByVersion, r.version, r);
  }

  const releasesById = new Map<string, CatalogRelease>();
  const releasesByVersion = new Map<string, CatalogRelease[]>();
  for (const rel of catalog.releases ?? []) {
    releasesById.set(rel.id, rel);
    for (const memberId of rel.members ?? []) {
      pushToMap(releasesByVersion, memberId, rel);
    }
  }

  const selectionsByRelease = new Map<string, CatalogSelection[]>();
  const matchingSelections: CatalogSelection[] = [];
  const curSel = catalog.currentSelection;
  for (const sel of catalog.selections ?? []) {
    pushToMap(selectionsByRelease, sel.release, sel);
    if (curSel && sel.authority === curSel.authority && sel.purpose === curSel.purpose) {
      matchingSelections.push(sel);
    }
  }

  const identitiesByDatasetRef = new Map<string, CatalogIdentity[]>();
  for (const ident of catalog.identities ?? []) {
    pushToMap(identitiesByDatasetRef, ident.dataset, ident);
  }

  const relationshipsByDatasetRef = new Map<string, CatalogRelationship[]>();
  for (const rel of catalog.relationships ?? []) {
    pushToMap(relationshipsByDatasetRef, rel.source.dataset, rel);
    if (!rel.target.catalog && rel.target.dataset && rel.target.dataset !== rel.source.dataset) {
      pushToMap(relationshipsByDatasetRef, rel.target.dataset, rel);
    }
  }

  const recipesByDatasetRef = new Map<string, CatalogRecipe[]>();
  for (const rec of catalog.recipes ?? []) {
    const refs = new Set<string>();
    for (const val of Object.values(rec.inputs ?? {})) {
      if (typeof val === 'string') refs.add(val);
    }
    if (rec.resultDataset) refs.add(rec.resultDataset);
    for (const ref of refs) pushToMap(recipesByDatasetRef, ref, rec);
  }

  const conceptsByDatasetRef = new Map<string, CatalogConcept[]>();
  for (const concept of catalog.concepts ?? []) {
    const refs = new Set<string>();
    for (const field of concept.fields ?? []) {
      if (!field.catalog) refs.add(field.dataset);
    }
    for (const ref of refs) pushToMap(conceptsByDatasetRef, ref, concept);
  }

  const checksBySubject = new Map<string, CatalogCheck[]>();
  for (const chk of catalog.checks ?? []) {
    pushToMap(checksBySubject, chk.subject, chk);
  }

  const reportChecksBySubject = new Map<string, ReportCheck[]>();
  for (const chk of report?.checks ?? []) {
    pushToMap(reportChecksBySubject, chk.subject, chk);
  }

  const runsByVersion = new Map<string, CatalogRun[]>();
  for (const run of catalog.runs ?? []) {
    const verIds = new Set<string>([...(run.outputs ?? []), ...(run.inputs ?? [])]);
    for (const vid of verIds) {
      pushToMap(runsByVersion, vid, run);
    }
  }

  const productionsByDatasetRef = new Map<string, CatalogProduction[]>();
  for (const prod of catalog.productions ?? []) {
    const refs = new Set<string>([...(prod.inputs ?? []), ...(prod.outputs ?? [])]);
    for (const ref of refs) {
      pushToMap(productionsByDatasetRef, ref, prod);
    }
  }

  const sourcesById = new Map<string, CatalogSource>();
  for (const src of catalog.sources ?? []) {
    sourcesById.set(src.id, src);
  }

  return {
    datasetsById,
    datasetsByAlias,
    datasetCountByContract,
    versionsById,
    versionsByDatasetRef,
    repsById,
    repsByVersion,
    releasesById,
    releasesByVersion,
    selectionsByRelease,
    matchingSelections,
    identitiesByDatasetRef,
    relationshipsByDatasetRef,
    recipesByDatasetRef,
    conceptsByDatasetRef,
    checksBySubject,
    reportChecksBySubject,
    runsByVersion,
    productionsByDatasetRef,
    sourcesById,
    datasetByRef(ref: string | undefined) {
      if (!ref) return undefined;
      return datasetsById.get(ref) ?? datasetsByAlias.get(ref);
    },
    versionsForDataset(dataset) {
      return collectForDataset(versionsByDatasetRef, dataset);
    },
    identitiesForDataset(dataset) {
      return collectForDataset(identitiesByDatasetRef, dataset);
    },
    relationshipsForDataset(dataset) {
      return collectForDataset(relationshipsByDatasetRef, dataset);
    },
    recipesForDataset(dataset) {
      return collectForDataset(recipesByDatasetRef, dataset);
    },
    conceptsForDataset(dataset) {
      return collectForDataset(conceptsByDatasetRef, dataset);
    },
    productionsForDataset(dataset) {
      return collectForDataset(productionsByDatasetRef, dataset);
    },
    selectedVersionForDataset(dataset) {
      if (!curSel || matchingSelections.length === 0) return undefined;
      const versions = collectForDataset(versionsByDatasetRef, dataset);
      if (versions.length === 0) return undefined;
      const versionSet = new Set(versions.map((v) => v.id));
      const matchedVersions = new Set<CatalogVersion>();
      let selectionMatchCount = 0;
      for (const selection of matchingSelections) {
        const rel = releasesById.get(selection.release);
        if (!rel) continue;
        let inRelCount = 0;
        for (const vid of rel.members ?? []) {
          if (versionSet.has(vid)) {
            const v = versionsById.get(vid);
            if (v) matchedVersions.add(v);
            inRelCount++;
          }
        }
        if (inRelCount > 0) selectionMatchCount++;
      }
      return selectionMatchCount === 1 && matchedVersions.size === 1
        ? matchedVersions.values().next().value
        : undefined;
    },
  };
}

export function getSnapshotIndex(snapshot: CatalogSnapshot): SnapshotIndex {
  const cached = indexCache.get(snapshot);
  if (cached && signatureMatches(cached.sig, snapshot)) {
    return cached.index;
  }
  const index = buildSnapshotIndex(snapshot);
  indexCache.set(snapshot, { sig: captureSignature(snapshot), index });
  return index;
}
