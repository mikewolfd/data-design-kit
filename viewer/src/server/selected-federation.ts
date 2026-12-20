import { federation, registrations } from '../../deployments/spicygov';
import { isObject, parseMetadata } from '../domain/exact';
import type { FederationEndpoint, FederationLink, FederationPin, FieldPath } from '../domain/types';
import { isLayerId } from '../lib/dataset-layer';
import type {
  CrossStackConcept,
  CrossStackConceptOccurrence,
  CrossStackOntology,
  ImportedCatalogLink,
  ViewerLinkEndpoint,
} from '../lib/ontology';
import type { CloudflareCatalogRegistrationConfig } from './cloudflare-platform';
import type { ObjectByteStorePort } from './ports';
import { fail, LIMITS, ONTOLOGY_LOAD_DEADLINE_MS, sha256HexWeb } from './shared';

type Member = {
  pin: FederationPin;
  prefix: string;
  catalogSha256: string;
  releaseId: string;
};

export type OntologyAssetRef = {
  url: string;
  sha256: string;
  size: number;
};

type ValidatedAssetRef = OntologyAssetRef & {
  objectKey: string;
};

export type VerifiedOntologyIndexCatalog = CrossStackOntology['catalogs'][number] & {
  slices: OntologyAssetRef[];
};

export type VerifiedOntologyIndexConcept = Omit<CrossStackConcept, 'occurrences'> & {
  occurrenceCount: number;
  shard: string;
};

export type VerifiedOntologyIndex = {
  schema_version: 'ddk-federation-ontology-index-v1';
  catalogs: VerifiedOntologyIndexCatalog[];
  imports: ImportedCatalogLink[];
  viewerLinks?: CrossStackOntology['viewerLinks'];
  summary: CrossStackOntology['summary'];
  shards: Record<string, OntologyAssetRef>;
  concepts: VerifiedOntologyIndexConcept[];
};

export type VerifiedOntologySlice = {
  schema_version: 'ddk-federation-ontology-slice-v1';
  kind: 'concepts' | 'catalog';
  catalogId?: string;
  concepts: CrossStackConcept[];
};

export type FederationOntologyLoader = {
  readonly digest: string;
  readonly indexRef: OntologyAssetRef;
  loadIndex(signal?: AbortSignal): Promise<VerifiedOntologyIndex>;
  loadShard(shardId: string, signal?: AbortSignal): Promise<VerifiedOntologySlice>;
  loadCatalogSlice(
    catalogId: string,
    sliceIndex: number,
    signal?: AbortSignal,
  ): Promise<VerifiedOntologySlice>;
};

export type Selection = {
  digest: string;
  members: Map<string, Member>;
  links: FederationLink[];
  ontology?: FederationOntologyLoader;
};

const digest = /^[a-f0-9]{64}$/;
const shardIdRe = /^concepts-\d{3,}$/;
const safeRegRe = /^[A-Za-z0-9._-]+$/;
const base = new URL('.', federation.url);
const MAX_INDEX_CONCEPTS = LIMITS.files * 16;
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((field) => typeof field === 'string' && field.length > 0);
const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const nonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function requireValid(condition: unknown): asserts condition {
  if (!condition) fail('invalid_federation', 'The public federation failed verification.', 409);
}

function validateAssetRef(ref: any, folder: string, file: string): ValidatedAssetRef {
  requireValid(
    isObject(ref) &&
      typeof ref.sha256 === 'string' &&
      digest.test(ref.sha256) &&
      Number.isSafeInteger(ref.size) &&
      ref.size > 0 &&
      ref.size <= LIMITS.fileBytes,
  );
  const path = folder + '/' + ref.sha256 + '/' + file;
  requireValid(ref.url === base.href + path);
  return {
    url: ref.url,
    sha256: ref.sha256,
    size: ref.size,
    objectKey: base.pathname.slice(1) + path,
  };
}

function parseJsonBytes(bytes: Uint8Array): any {
  return parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function awaitWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    promise.catch(() => {});
    signal.throwIfAborted();
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          promise.catch(() => {});
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function validateViewerEndpoint(raw: any): ViewerLinkEndpoint {
  requireValid(
    isObject(raw) &&
      nonEmptyString(raw.catalogId) &&
      typeof raw.catalogSha256 === 'string' &&
      digest.test(raw.catalogSha256) &&
      nonEmptyString(raw.dataset) &&
      typeof raw.title === 'string',
  );
  return {
    catalogId: raw.catalogId,
    catalogSha256: raw.catalogSha256,
    dataset: raw.dataset,
    title: raw.title,
  };
}

function validateFieldPath(raw: unknown): FieldPath {
  requireValid(Array.isArray(raw) && raw.length <= 64);
  return raw.map((step) => {
    requireValid(isObject(step));
    if (typeof step.field === 'string') return { field: step.field };
    requireValid(step.each === true);
    return { each: true as const };
  });
}

function validateOccurrence(raw: any): CrossStackConceptOccurrence {
  requireValid(
    isObject(raw) &&
      nonEmptyString(raw.catalogId) &&
      nonEmptyString(raw.canonicalCatalogId) &&
      typeof raw.catalogTitle === 'string' &&
      nonEmptyString(raw.dataset) &&
      typeof raw.fieldPath === 'string' &&
      typeof raw.resolved === 'boolean' &&
      (raw.registrationId === undefined || nonEmptyString(raw.registrationId)) &&
      (raw.datasetId === undefined || nonEmptyString(raw.datasetId)) &&
      (raw.datasetTitle === undefined || typeof raw.datasetTitle === 'string') &&
      (raw.layer === undefined || (typeof raw.layer === 'string' && isLayerId(raw.layer))) &&
      (raw.lockSha256 === undefined || nonEmptyString(raw.lockSha256)) &&
      (raw.catalogSha256 === undefined || nonEmptyString(raw.catalogSha256)),
  );
  const path = validateFieldPath(raw.path);
  return {
    catalogId: raw.catalogId,
    canonicalCatalogId: raw.canonicalCatalogId,
    ...(raw.registrationId !== undefined ? { registrationId: raw.registrationId } : {}),
    catalogTitle: raw.catalogTitle,
    dataset: raw.dataset,
    ...(raw.datasetId !== undefined ? { datasetId: raw.datasetId } : {}),
    ...(raw.datasetTitle !== undefined ? { datasetTitle: raw.datasetTitle } : {}),
    fieldPath: raw.fieldPath,
    path,
    ...(raw.layer !== undefined ? { layer: raw.layer } : {}),
    resolved: raw.resolved,
    ...(raw.lockSha256 !== undefined ? { lockSha256: raw.lockSha256 } : {}),
    ...(raw.catalogSha256 !== undefined ? { catalogSha256: raw.catalogSha256 } : {}),
  };
}

function validateConceptFields(raw: any) {
  requireValid(
    isObject(raw) &&
      nonEmptyString(raw.concept) &&
      typeof raw.definition === 'string' &&
      (raw.conceptKind === undefined ||
        raw.conceptKind === 'identifier' ||
        raw.conceptKind === 'attribute') &&
      (raw.description === undefined || typeof raw.description === 'string') &&
      (raw.iriTemplate === undefined || typeof raw.iriTemplate === 'string') &&
      strings(raw.exactMatch) &&
      strings(raw.closeMatch) &&
      strings(raw.canonicalUrls) &&
      strings(raw.catalogIds) &&
      typeof raw.sharedAcrossCatalogs === 'boolean',
  );
  return {
    concept: raw.concept as string,
    definition: raw.definition as string,
    ...(raw.conceptKind !== undefined
      ? { conceptKind: raw.conceptKind as 'identifier' | 'attribute' }
      : {}),
    ...(raw.description !== undefined ? { description: raw.description as string } : {}),
    ...(raw.iriTemplate !== undefined ? { iriTemplate: raw.iriTemplate as string } : {}),
    exactMatch: raw.exactMatch as string[],
    closeMatch: raw.closeMatch as string[],
    canonicalUrls: raw.canonicalUrls as string[],
    catalogIds: raw.catalogIds as string[],
    sharedAcrossCatalogs: raw.sharedAcrossCatalogs as boolean,
  };
}

function createOntologyLoader(
  store: ObjectByteStorePort,
  federationDigest: string,
  indexRef: ValidatedAssetRef,
): FederationOntologyLoader {
  let cachedIndex:
    | {
        index: VerifiedOntologyIndex;
        shardRefs: Map<string, ValidatedAssetRef>;
        catalogSliceRefs: Map<string, ValidatedAssetRef[]>;
      }
    | undefined;
  let inflightIndex:
    | Promise<{
        index: VerifiedOntologyIndex;
        shardRefs: Map<string, ValidatedAssetRef>;
        catalogSliceRefs: Map<string, ValidatedAssetRef[]>;
      }>
    | undefined;
  const shardCache = new Map<string, VerifiedOntologySlice>();
  const inflightShards = new Map<string, Promise<VerifiedOntologySlice>>();
  const catalogSliceCache = new Map<string, VerifiedOntologySlice>();
  const inflightCatalogSlices = new Map<string, Promise<VerifiedOntologySlice>>();

  async function fetchVerifiedObject(ref: ValidatedAssetRef): Promise<any> {
    const signal = AbortSignal.timeout(ONTOLOGY_LOAD_DEADLINE_MS);
    const bytes = await store.getBytes(ref.objectKey, { maxBytes: ref.size, signal });
    requireValid(bytes.byteLength === ref.size && (await sha256HexWeb(bytes)) === ref.sha256);
    return parseJsonBytes(bytes);
  }

  async function loadIndexInternal() {
    if (cachedIndex) return cachedIndex;
    if (!inflightIndex) {
      inflightIndex = (async () => {
        const raw = await fetchVerifiedObject(indexRef);
        requireValid(
          isObject(raw) &&
            raw.schema_version === 'ddk-federation-ontology-index-v1' &&
            Array.isArray(raw.catalogs) &&
            raw.catalogs.length <= LIMITS.catalogs &&
            Array.isArray(raw.imports) &&
            raw.imports.length <= LIMITS.files &&
            isObject(raw.summary) &&
            isObject(raw.shards) &&
            Array.isArray(raw.concepts) &&
            raw.concepts.length <= MAX_INDEX_CONCEPTS,
        );

        const shardRefs = new Map<string, ValidatedAssetRef>();
        const shardsOut: Record<string, OntologyAssetRef> = {};
        const shardEntries = Object.entries(raw.shards);
        requireValid(shardEntries.length <= LIMITS.files);
        for (const [shardId, rawRef] of shardEntries) {
          requireValid(shardIdRe.test(shardId));
          const validated = validateAssetRef(rawRef, 'objects', `ontology-${shardId}.json`);
          shardRefs.set(shardId, validated);
          shardsOut[shardId] = {
            url: validated.url,
            sha256: validated.sha256,
            size: validated.size,
          };
        }

        const catalogSliceRefs = new Map<string, ValidatedAssetRef[]>();
        const catalogsOut: VerifiedOntologyIndexCatalog[] = [];
        for (const rawCat of raw.catalogs) {
          requireValid(
            isObject(rawCat) &&
              nonEmptyString(rawCat.id) &&
              safeRegRe.test(rawCat.id) &&
              rawCat.id !== '.' &&
              rawCat.id !== '..' &&
              nonEmptyString(rawCat.catalogId) &&
              typeof rawCat.title === 'string' &&
              (rawCat.audience === 'public' || rawCat.audience === 'local') &&
              nonNegInt(rawCat.conceptCount) &&
              nonNegInt(rawCat.datasetCount) &&
              Array.isArray(rawCat.slices) &&
              rawCat.slices.length <= LIMITS.files,
          );
          const validatedSlices: ValidatedAssetRef[] = [];
          const slicesOut: OntologyAssetRef[] = [];
          for (let i = 0; i < rawCat.slices.length; i++) {
            const validated = validateAssetRef(
              rawCat.slices[i],
              'objects',
              `ontology-catalog-${rawCat.id}-${String(i).padStart(3, '0')}.json`,
            );
            validatedSlices.push(validated);
            slicesOut.push({
              url: validated.url,
              sha256: validated.sha256,
              size: validated.size,
            });
          }
          catalogSliceRefs.set(rawCat.id, validatedSlices);
          catalogsOut.push({
            id: rawCat.id,
            catalogId: rawCat.catalogId,
            title: rawCat.title,
            audience: rawCat.audience,
            conceptCount: rawCat.conceptCount,
            datasetCount: rawCat.datasetCount,
            slices: slicesOut,
          });
        }

        const importsOut: ImportedCatalogLink[] = raw.imports.map((imp: any) => {
          requireValid(
            isObject(imp) &&
              nonEmptyString(imp.fromCatalogId) &&
              nonEmptyString(imp.peerAlias) &&
              nonEmptyString(imp.toCatalogId) &&
              (imp.audience === 'public' || imp.audience === 'local') &&
              nonEmptyString(imp.lockSha256) &&
              typeof imp.resolved === 'boolean' &&
              (imp.catalogSha256 === undefined || nonEmptyString(imp.catalogSha256)),
          );
          return {
            fromCatalogId: imp.fromCatalogId,
            peerAlias: imp.peerAlias,
            toCatalogId: imp.toCatalogId,
            audience: imp.audience,
            lockSha256: imp.lockSha256,
            resolved: imp.resolved,
            ...(imp.catalogSha256 !== undefined ? { catalogSha256: imp.catalogSha256 } : {}),
          };
        });

        let viewerLinksOut: CrossStackOntology['viewerLinks'];
        if (raw.viewerLinks !== undefined) {
          requireValid(Array.isArray(raw.viewerLinks) && raw.viewerLinks.length <= LIMITS.files);
          viewerLinksOut = raw.viewerLinks.map((link: any) => {
            requireValid(isObject(link) && nonEmptyString(link.id));
            return {
              id: link.id,
              source: validateViewerEndpoint(link.source),
              target: validateViewerEndpoint(link.target),
            };
          });
        }

        requireValid(
          nonNegInt(raw.summary.catalogCount) &&
            nonNegInt(raw.summary.totalConcepts) &&
            nonNegInt(raw.summary.sharedConceptCount) &&
            nonNegInt(raw.summary.occurrenceCount) &&
            nonNegInt(raw.summary.importCount),
        );
        const summary = {
          catalogCount: raw.summary.catalogCount,
          totalConcepts: raw.summary.totalConcepts,
          sharedConceptCount: raw.summary.sharedConceptCount,
          occurrenceCount: raw.summary.occurrenceCount,
          importCount: raw.summary.importCount,
        };

        const conceptsOut: VerifiedOntologyIndexConcept[] = raw.concepts.map((rawConcept: any) => {
          const baseFields = validateConceptFields(rawConcept);
          requireValid(
            nonNegInt(rawConcept.occurrenceCount) &&
              typeof rawConcept.shard === 'string' &&
              shardRefs.has(rawConcept.shard),
          );
          return {
            ...baseFields,
            occurrenceCount: rawConcept.occurrenceCount,
            shard: rawConcept.shard,
          };
        });

        const loaded = {
          index: {
            schema_version: 'ddk-federation-ontology-index-v1' as const,
            catalogs: catalogsOut,
            imports: importsOut,
            ...(viewerLinksOut && viewerLinksOut.length > 0 ? { viewerLinks: viewerLinksOut } : {}),
            summary,
            shards: shardsOut,
            concepts: conceptsOut,
          },
          shardRefs,
          catalogSliceRefs,
        };
        cachedIndex = loaded;
        return loaded;
      })().finally(() => {
        inflightIndex = undefined;
      });
    }
    return inflightIndex;
  }

  function validateSliceDocument(
    raw: any,
    expectedKind: 'concepts' | 'catalog',
    expectedCatalogId?: string,
  ): VerifiedOntologySlice {
    requireValid(
      isObject(raw) &&
        raw.schema_version === 'ddk-federation-ontology-slice-v1' &&
        raw.kind === expectedKind &&
        (expectedKind !== 'catalog' || raw.catalogId === expectedCatalogId) &&
        Array.isArray(raw.concepts) &&
        raw.concepts.length <= MAX_INDEX_CONCEPTS,
    );
    const concepts: CrossStackConcept[] = raw.concepts.map((rawConcept: any) => {
      const baseFields = validateConceptFields(rawConcept);
      requireValid(Array.isArray(rawConcept.occurrences));
      return {
        ...baseFields,
        occurrences: rawConcept.occurrences.map(validateOccurrence),
      };
    });
    return {
      schema_version: 'ddk-federation-ontology-slice-v1',
      kind: expectedKind,
      ...(expectedKind === 'catalog' ? { catalogId: expectedCatalogId } : {}),
      concepts,
    };
  }

  return {
    digest: federationDigest,
    indexRef: { url: indexRef.url, sha256: indexRef.sha256, size: indexRef.size },
    async loadIndex(signal?: AbortSignal): Promise<VerifiedOntologyIndex> {
      signal?.throwIfAborted();
      const loaded = await awaitWithCallerSignal(loadIndexInternal(), signal);
      return loaded.index;
    },
    async loadShard(shardId: string, signal?: AbortSignal): Promise<VerifiedOntologySlice> {
      signal?.throwIfAborted();
      const existing = shardCache.get(shardId);
      if (existing) return existing;
      const { shardRefs } = await awaitWithCallerSignal(loadIndexInternal(), signal);
      const ref = shardRefs.get(shardId);
      requireValid(ref);
      let promise = inflightShards.get(shardId);
      if (!promise) {
        promise = (async () => {
          const raw = await fetchVerifiedObject(ref);
          const validated = validateSliceDocument(raw, 'concepts');
          shardCache.set(shardId, validated);
          return validated;
        })().finally(() => {
          inflightShards.delete(shardId);
        });
        inflightShards.set(shardId, promise);
      }
      return await awaitWithCallerSignal(promise, signal);
    },
    async loadCatalogSlice(
      catalogId: string,
      sliceIndex: number,
      signal?: AbortSignal,
    ): Promise<VerifiedOntologySlice> {
      signal?.throwIfAborted();
      const cacheKey = `${catalogId}:${sliceIndex}`;
      const existing = catalogSliceCache.get(cacheKey);
      if (existing) return existing;
      const { catalogSliceRefs } = await awaitWithCallerSignal(loadIndexInternal(), signal);
      const refs = catalogSliceRefs.get(catalogId);
      requireValid(refs && Number.isSafeInteger(sliceIndex) && sliceIndex >= 0 && sliceIndex < refs.length);
      const ref = refs[sliceIndex]!;
      let promise = inflightCatalogSlices.get(cacheKey);
      if (!promise) {
        promise = (async () => {
          const raw = await fetchVerifiedObject(ref);
          const validated = validateSliceDocument(raw, 'catalog', catalogId);
          catalogSliceCache.set(cacheKey, validated);
          return validated;
        })().finally(() => {
          inflightCatalogSlices.delete(cacheKey);
        });
        inflightCatalogSlices.set(cacheKey, promise);
      }
      return await awaitWithCallerSignal(promise, signal);
    },
  };
}

// Other deployments and individually pinned registrations remain independent.
export function usesFederation(config: ReadonlyMap<string, CloudflareCatalogRegistrationConfig>) {
  return Object.entries(registrations).every(([name, spec]) => {
    const reg = config.get(name);
    return (
      reg &&
      reg.audience !== 'local' &&
      !reg.lockSha256 &&
      (!reg.catalogId || spec.id === reg.catalogId) &&
      reg.publicBaseUrl + '/' + reg.pointerKey === spec.current
    );
  });
}

export async function selectFederation(
  store: ObjectByteStorePort,
  previous?: Selection,
): Promise<Selection> {
  const signal = AbortSignal.timeout(LIMITS.deadlineMs);
  const pointer = parseJsonBytes(
    await store.getBytes(base.pathname.slice(1) + 'current.json', {
      maxBytes: LIMITS.lockBytes,
      signal,
    }),
  );
  function key(ref: any, folder: string, file: string) {
    return validateAssetRef(ref, folder, file).objectKey;
  }
  async function verified(ref: any, path: string) {
    const bytes = await store.getBytes(path, { maxBytes: ref.size, signal });
    requireValid(bytes.byteLength === ref.size && (await sha256HexWeb(bytes)) === ref.sha256);
    return parseJsonBytes(bytes);
  }
  requireValid(
    pointer?.schema_version === 'ddk-federation-pointer-v1' &&
      pointer.id === base.href &&
      pointer.release_id === pointer.federation?.sha256,
  );
  const path = key(pointer.federation, 'releases', 'federation.json');
  if (previous && previous.digest === pointer.release_id) return previous;
  const manifest = await verified(pointer.federation, path);
  requireValid(
    manifest?.schema_version === 'ddk-federation-v1' &&
      manifest['@id'] === base.href &&
      isObject(manifest.catalogs) &&
      Object.keys(manifest.catalogs).length === Object.keys(registrations).length,
  );
  const members = new Map<string, Member>();
  for (const [registration, spec] of Object.entries(registrations)) {
    const m = manifest.catalogs[registration];
    const root = new URL('releases/', spec.current);
    requireValid(
      m?.id === spec.id &&
        m.current === spec.current &&
        typeof m.lockSha256 === 'string' &&
        digest.test(m.lockSha256) &&
        typeof m.catalogSha256 === 'string' &&
        digest.test(m.catalogSha256) &&
        typeof m.releaseId === 'string' &&
        !!m.releaseId &&
        typeof m.url === 'string' &&
        m.url.startsWith(root.href) &&
        /^[0-9a-f]{64}\/catalog\/catalog\.ddk\.json$/.test(m.url.slice(root.href.length)) &&
        m.lockUrl === new URL('catalog.lock.json', m.url).href,
    );
    members.set(registration, {
      pin: { registration, id: spec.id, lockSha256: m.lockSha256, audience: 'public' },
      prefix: new URL('.', m.url).pathname.slice(1, -1),
      catalogSha256: m.catalogSha256,
      releaseId: m.releaseId,
    });
  }
  let ontology: FederationOntologyLoader | undefined;
  if (manifest.ontology !== undefined) {
    const ontologyRef = validateAssetRef(manifest.ontology, 'objects', 'ontology-index.json');
    ontology = createOntologyLoader(store, pointer.release_id, ontologyRef);
  }
  const graph = await verified(manifest.graph, key(manifest.graph, 'objects', 'record-graph.json'));
  requireValid(
    graph?.schema_version === 'ddk-record-graph-v1' &&
      Array.isArray(graph.nodes) &&
      Array.isArray(graph.edges) &&
      graph.nodes.length <= LIMITS.files &&
      graph.edges.length <= LIMITS.files,
  );
  function endpoint(side: any): FederationEndpoint {
    requireValid(Number.isSafeInteger(side?.node) && strings(side.fields) && side.fields.length);
    const node = graph.nodes[side.node];
    const member = members.get(node?.catalogId);
    requireValid(
      member &&
        member.catalogSha256 === node.catalogSha256 &&
        member.releaseId === node.binding?.releaseId &&
        typeof node.alias === 'string' &&
        node.alias &&
        (side.select === undefined || strings(side.select)),
    );
    if (side.when !== undefined) {
      const tests = side.when?.all ?? [side.when];
      requireValid(
        Array.isArray(tests) &&
          tests.length &&
          tests.every(
            (c) =>
              typeof c?.field === 'string' &&
              !!c.field &&
              c.equals !== undefined &&
              c.equals !== null,
          ),
      );
    }
    return {
      pin: member.pin,
      dataset: node.alias,
      paths: side.fields.map((field: string) => [{ field }]),
      ...(side.select && { select: side.select }),
      ...(side.when && { when: side.when }),
    };
  }
  const links: FederationLink[] = [];
  const ids = new Set<string>();
  for (const edge of graph.edges) {
    requireValid(typeof edge?.id === 'string' && !!edge.id && !ids.has(edge.id));
    ids.add(edge.id);
    if (edge.origin === 'catalog') continue;
    requireValid(
      (edge.origin === 'federation' || edge.origin === 'derived') &&
        edge.nulls === 'skip' &&
        (edge.concept === undefined ||
          (typeof edge.concept === 'string' && edge.concept.trim().length > 0)),
    );
    const source = endpoint(edge.source),
      target = endpoint(edge.target);
    requireValid(source.paths.length === target.paths.length);
    links.push({
      id: edge.id,
      source,
      target,
      origin: edge.origin,
      ...(edge.concept !== undefined ? { concept: edge.concept } : {}),
    });
  }
  return {
    digest: pointer.release_id,
    members,
    links,
    ...(ontology ? { ontology } : {}),
  };
}
