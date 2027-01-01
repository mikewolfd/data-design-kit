import { isObject, parseMetadata } from '../domain/exact';
import type {
  FederationEndpoint,
  FederationLink,
  FederationPin,
  FieldPath,
  PublishedList,
  Website,
} from '../domain/types';
import { isLayerId } from '../lib/dataset-layer';
import { isInternalHostname, readOffers, type Offers } from '../lib/offers';
import { readPicks, type Picks } from '../lib/screens/picks';
import { readWebsites } from '../lib/websites';
import type {
  CrossStackConcept,
  CrossStackConceptOccurrence,
  CrossStackOntology,
  CrossStackViewerLink,
  ImportedCatalogLink,
  ViewerLinkEndpoint,
} from '../lib/ontology';
import type { ObjectByteStorePort } from './ports';
import { fail, LIMITS, ONTOLOGY_LOAD_DEADLINE_MS, sha256HexWeb } from './shared';

type Member = {
  pin: FederationPin;
  title: string;
  current: URL;
  prefix: string;
  catalogSha256: string;
  releaseId: string;
  routing?: { remoteKey: string; sha256: string; size: number };
};

export type OntologyAssetRef = {
  url: string;
  sha256: string;
  size: number;
};

type ValidatedAssetRef = OntologyAssetRef & {
  objectKey: string;
};

export type VerifiedOntologyIndexConcept = Omit<CrossStackConcept, 'occurrences'> & {
  occurrenceCount: number;
  registrationIds: string[];
  shard: string;
};

export type VerifiedOntologyIndex = {
  schema_version: 'ddk-federation-ontology-index-v1';
  catalogs: CrossStackOntology['catalogs'];
  imports: ImportedCatalogLink[];
  viewerLinks?: CrossStackViewerLink[];
  summary: CrossStackOntology['summary'];
  shards: Record<string, OntologyAssetRef>;
  concepts: VerifiedOntologyIndexConcept[];
};

export type VerifiedOntologySlice = {
  schema_version: 'ddk-federation-ontology-slice-v1';
  kind: 'concepts';
  concepts: CrossStackConcept[];
};

export type FederationOntologyLoader = {
  readonly digest: string;
  readonly indexRef: OntologyAssetRef;
  loadIndex(signal?: AbortSignal): Promise<VerifiedOntologyIndex>;
  loadShard(shardId: string, signal?: AbortSignal): Promise<VerifiedOntologySlice>;
};

export type Selection = {
  digest: string;
  /** The public list these catalogs came from. */
  list: PublishedList;
  members: Map<string, Member>;
  links: FederationLink[];
  picks: Picks;
  offers: Offers;
  websites: Map<string, Website>;
  ontology?: FederationOntologyLoader;
};

export type VerifiedFederationJson = {
  kind: 'federation' | 'record-graph';
  sha256: string;
  bytes: Uint8Array;
  /** True only when `parseMetadata` verified zero `$number`/`$object` tags or prototype-risk keys. */
  fastJsonSafe: boolean;
};

export type SelectFederationOptions = {
  /** Called only after size, SHA-256, strict `parseMetadata`, and full structural validation succeed. */
  onVerifiedJson?: (entry: VerifiedFederationJson) => void;
  /** Returns true only for digests that previously passed strict `parseMetadata` + structural validation. */
  canUseFastJson?: (sha256: string) => boolean;
};

const digest = /^[a-f0-9]{64}$/;
const shardIdRe = /^concepts-\d{3,}$/;
const safeRegRe = /^[A-Za-z0-9._-]+$/;
const MAX_INDEX_CONCEPTS = LIMITS.files * 16;
const MAX_SLICE_OCCURRENCES = 65_536;
export const MAX_SHARD_CACHE_BYTES = 4 * 1024 * 1024;
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((field) => typeof field === 'string' && field.length > 0);
const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const nonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function requireValid(condition: unknown): asserts condition {
  if (!condition) fail('invalid_federation', 'The public federation failed verification.', 409);
}

/** The folder of a published list. Its address is a setting, so a mistake there is named as one. */
export function federationBase(address: string): URL {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith('/current.json')
  )
    fail(
      'invalid_config',
      'DDK_FEDERATION_URL must be an HTTPS address of a current.json file.',
      500,
    );
  return new URL('.', url);
}

function validateAssetRef(base: URL, ref: any, folder: string, file: string): ValidatedAssetRef {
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

function parseFederationJsonBytes(bytes: Uint8Array): any {
  try {
    return parseMetadata(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    fail('invalid_federation', 'The public federation failed verification.', 409);
  }
}

function validateViewerEndpoint(
  raw: any,
  members: ReadonlyMap<string, Member>,
): ViewerLinkEndpoint {
  requireValid(
    isObject(raw) &&
      nonEmptyString(raw.catalogId) &&
      typeof raw.catalogSha256 === 'string' &&
      digest.test(raw.catalogSha256) &&
      nonEmptyString(raw.dataset) &&
      typeof raw.title === 'string' &&
      (raw.fields === undefined || (strings(raw.fields) && raw.fields.length > 0)),
  );
  const member = members.get(raw.catalogId);
  requireValid(member && member.catalogSha256 === raw.catalogSha256);
  return {
    catalogId: raw.catalogId,
    catalogSha256: raw.catalogSha256,
    dataset: raw.dataset,
    title: raw.title,
    ...(raw.fields !== undefined ? { fields: raw.fields } : {}),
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
      (raw.lockSha256 === undefined ||
        (typeof raw.lockSha256 === 'string' && digest.test(raw.lockSha256))) &&
      (raw.catalogSha256 === undefined ||
        (typeof raw.catalogSha256 === 'string' && digest.test(raw.catalogSha256))),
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
  base: URL,
  federationDigest: string,
  indexRef: ValidatedAssetRef,
  members: ReadonlyMap<string, Member>,
): FederationOntologyLoader {
  // Cache ONLY completed, verified plain JS objects — never share unresolved fetch/AbortSignal
  // promises across concurrent Worker requests (Cloudflare IoContext isolation).
  let cachedIndex:
    | {
        index: VerifiedOntologyIndex;
        shardRefs: Map<string, ValidatedAssetRef>;
      }
    | undefined;
  const shardCache = new Map<string, { slice: VerifiedOntologySlice; bytes: number }>();
  let shardCacheBytes = 0;

  async function fetchVerifiedObject(ref: ValidatedAssetRef, signal?: AbortSignal): Promise<any> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(ONTOLOGY_LOAD_DEADLINE_MS);
    const effectiveSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const bytes = await store.getBytes(ref.objectKey, {
      maxBytes: ref.size,
      signal: effectiveSignal,
    });
    requireValid(bytes.byteLength === ref.size && (await sha256HexWeb(bytes)) === ref.sha256);
    return parseFederationJsonBytes(bytes);
  }

  async function loadIndexInternal(signal?: AbortSignal) {
    if (cachedIndex) return cachedIndex;
    const raw = await fetchVerifiedObject(indexRef, signal);
    requireValid(
      isObject(raw) &&
        raw.schema_version === 'ddk-federation-ontology-index-v1' &&
        Array.isArray(raw.catalogs) &&
        raw.catalogs.length === members.size &&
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
      const validated = validateAssetRef(base, rawRef, 'objects', `ontology-${shardId}.json`);
      shardRefs.set(shardId, validated);
      shardsOut[shardId] = {
        url: validated.url,
        sha256: validated.sha256,
        size: validated.size,
      };
    }

    const seenCatalogIds = new Set<string>();
    const catalogsOut: CrossStackOntology['catalogs'] = [];
    for (const rawCat of raw.catalogs) {
      requireValid(
        isObject(rawCat) &&
          nonEmptyString(rawCat.id) &&
          safeRegRe.test(rawCat.id) &&
          rawCat.id !== '.' &&
          rawCat.id !== '..' &&
          !seenCatalogIds.has(rawCat.id) &&
          nonEmptyString(rawCat.catalogId) &&
          typeof rawCat.title === 'string' &&
          rawCat.audience === 'public' &&
          nonNegInt(rawCat.conceptCount) &&
          nonNegInt(rawCat.datasetCount),
      );
      const member = members.get(rawCat.id);
      requireValid(member && member.pin.id === rawCat.catalogId);
      seenCatalogIds.add(rawCat.id);
      catalogsOut.push({
        id: rawCat.id,
        catalogId: rawCat.catalogId,
        title: rawCat.title,
        audience: rawCat.audience,
        conceptCount: rawCat.conceptCount,
        datasetCount: rawCat.datasetCount,
      });
    }

    const importsOut: ImportedCatalogLink[] = raw.imports.map((imp: any) => {
      requireValid(
        isObject(imp) &&
          nonEmptyString(imp.fromCatalogId) &&
          nonEmptyString(imp.peerAlias) &&
          nonEmptyString(imp.toCatalogId) &&
          (imp.audience === 'public' || imp.audience === 'local') &&
          typeof imp.lockSha256 === 'string' &&
          digest.test(imp.lockSha256) &&
          typeof imp.resolved === 'boolean' &&
          (imp.catalogSha256 === undefined ||
            (typeof imp.catalogSha256 === 'string' && digest.test(imp.catalogSha256))),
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

    let viewerLinksOut: CrossStackViewerLink[] | undefined;
    if (raw.viewerLinks !== undefined) {
      requireValid(Array.isArray(raw.viewerLinks) && raw.viewerLinks.length <= LIMITS.files);
      viewerLinksOut = raw.viewerLinks.map((link: any) => {
        requireValid(
          isObject(link) &&
            nonEmptyString(link.id) &&
            (link.origin === undefined ||
              link.origin === 'federation' ||
              link.origin === 'derived'),
        );
        if (link.origin === 'derived') {
          requireValid(typeof link.concept === 'string' && link.concept.trim().length > 0);
        } else {
          requireValid(link.concept === undefined);
        }
        return {
          id: link.id,
          ...(link.origin !== undefined ? { origin: link.origin } : {}),
          ...(link.concept !== undefined ? { concept: link.concept } : {}),
          source: validateViewerEndpoint(link.source, members),
          target: validateViewerEndpoint(link.target, members),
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

    const seenConcepts = new Set<string>();
    const conceptsOut: VerifiedOntologyIndexConcept[] = raw.concepts.map((rawConcept: any) => {
      const baseFields = validateConceptFields(rawConcept);
      requireValid(
        !seenConcepts.has(baseFields.concept) &&
          nonNegInt(rawConcept.occurrenceCount) &&
          typeof rawConcept.shard === 'string' &&
          shardRefs.has(rawConcept.shard) &&
          strings(rawConcept.registrationIds) &&
          rawConcept.registrationIds.every((reg: string) => members.has(reg)),
      );
      seenConcepts.add(baseFields.concept);
      return {
        ...baseFields,
        occurrenceCount: rawConcept.occurrenceCount,
        registrationIds: rawConcept.registrationIds as string[],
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
    };
    cachedIndex = loaded;
    return loaded;
  }

  function validateSliceDocument(raw: any): VerifiedOntologySlice {
    requireValid(
      isObject(raw) &&
        raw.schema_version === 'ddk-federation-ontology-slice-v1' &&
        raw.kind === 'concepts' &&
        Array.isArray(raw.concepts) &&
        raw.concepts.length <= MAX_INDEX_CONCEPTS,
    );
    const seenUris = new Set<string>();
    let totalOccurrences = 0;
    const concepts: CrossStackConcept[] = raw.concepts.map((rawConcept: any) => {
      const baseFields = validateConceptFields(rawConcept);
      requireValid(!seenUris.has(baseFields.concept) && Array.isArray(rawConcept.occurrences));
      seenUris.add(baseFields.concept);
      totalOccurrences += rawConcept.occurrences.length;
      requireValid(totalOccurrences <= MAX_SLICE_OCCURRENCES);
      return {
        ...baseFields,
        occurrences: rawConcept.occurrences.map(validateOccurrence),
      };
    });
    return {
      schema_version: 'ddk-federation-ontology-slice-v1',
      kind: 'concepts',
      concepts,
    };
  }

  function cacheShard(shardId: string, slice: VerifiedOntologySlice, bytes: number) {
    if (bytes > MAX_SHARD_CACHE_BYTES) return;
    const existing = shardCache.get(shardId);
    if (existing) {
      shardCacheBytes -= existing.bytes;
      shardCache.delete(shardId);
    }
    while (shardCache.size > 0 && shardCacheBytes + bytes > MAX_SHARD_CACHE_BYTES) {
      const oldestKey = shardCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = shardCache.get(oldestKey)!;
      shardCache.delete(oldestKey);
      shardCacheBytes -= oldest.bytes;
    }
    shardCache.set(shardId, { slice, bytes });
    shardCacheBytes += bytes;
  }

  return {
    digest: federationDigest,
    indexRef: { url: indexRef.url, sha256: indexRef.sha256, size: indexRef.size },
    async loadIndex(signal?: AbortSignal): Promise<VerifiedOntologyIndex> {
      const loaded = await loadIndexInternal(signal);
      return loaded.index;
    },
    async loadShard(shardId: string, signal?: AbortSignal): Promise<VerifiedOntologySlice> {
      signal?.throwIfAborted();
      const existing = shardCache.get(shardId);
      if (existing) {
        // Refresh LRU order.
        shardCache.delete(shardId);
        shardCache.set(shardId, existing);
        return existing.slice;
      }
      const { shardRefs } = await loadIndexInternal(signal);
      const ref = shardRefs.get(shardId);
      requireValid(ref);
      const raw = await fetchVerifiedObject(ref, signal);
      const validated = validateSliceDocument(raw);
      cacheShard(shardId, validated, ref.size);
      return validated;
    },
  };
}

/** Where one listed catalog publishes. Only a location below its own pointer is accepted. */
function listedMember(registration: string, m: unknown): Member {
  requireValid(
    safeRegRe.test(registration) &&
      registration !== '.' &&
      registration !== '..' &&
      isObject(m) &&
      nonEmptyString(m.id) &&
      (m.title === undefined || nonEmptyString(m.title)) &&
      typeof m.current === 'string' &&
      URL.canParse(m.current),
  );
  const current = new URL(m.current);
  requireValid(
    current.protocol === 'https:' &&
      !current.username &&
      !current.password &&
      current.href === m.current &&
      m.current.endsWith('/current.json') &&
      !current.search &&
      !current.hash,
  );
  const root = new URL('releases/', current);
  requireValid(
    typeof m.lockSha256 === 'string' &&
      digest.test(m.lockSha256) &&
      typeof m.catalogSha256 === 'string' &&
      digest.test(m.catalogSha256) &&
      nonEmptyString(m.releaseId) &&
      typeof m.url === 'string' &&
      m.url.startsWith(root.href) &&
      /^[0-9a-f]{64}\/catalog\/catalog\.ddk\.json$/.test(m.url.slice(root.href.length)) &&
      m.lockUrl === new URL('catalog.lock.json', m.url).href,
  );
  let routing: Member['routing'];
  if (m.searchRouting !== undefined) {
    const expectedRoutingUrl = new URL('search-routing.json', m.url);
    const catalogRoot = new URL('.', current);
    const relRoutingPath = expectedRoutingUrl.href.startsWith(catalogRoot.href)
      ? expectedRoutingUrl.href.slice(catalogRoot.href.length)
      : '';
    requireValid(
      isObject(m.searchRouting) &&
        !isInternalHostname(expectedRoutingUrl.hostname) &&
        typeof m.searchRouting.url === 'string' &&
        m.searchRouting.url === expectedRoutingUrl.href &&
        /^releases\/[0-9a-f]{64}\/catalog\/search-routing\.json$/.test(relRoutingPath) &&
        typeof m.searchRouting.sha256 === 'string' &&
        digest.test(m.searchRouting.sha256) &&
        typeof m.searchRouting.size === 'number' &&
        Number.isSafeInteger(m.searchRouting.size) &&
        m.searchRouting.size > 0 &&
        m.searchRouting.size < LIMITS.searchRoutingBytes,
    );
    routing = {
      remoteKey: expectedRoutingUrl.pathname.slice(1),
      sha256: m.searchRouting.sha256,
      size: m.searchRouting.size,
    };
  }
  return {
    pin: { registration, id: m.id, lockSha256: m.lockSha256, audience: 'public' },
    title: m.title ?? registration,
    current,
    prefix: new URL('.', m.url).pathname.slice(1, -1),
    catalogSha256: m.catalogSha256,
    releaseId: m.releaseId,
    ...(routing ? { routing } : {}),
  };
}

function isFastJsonSafe(text: string, value: unknown): boolean {
  if (
    text.includes('$number') ||
    text.includes('$object') ||
    text.includes('__proto__') ||
    text.includes('constructor') ||
    text.includes('prototype')
  ) {
    return false;
  }
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    if (
      Object.hasOwn(cur, '$number') ||
      Object.hasOwn(cur, '$object') ||
      Object.hasOwn(cur, '__proto__') ||
      Object.hasOwn(cur, 'constructor') ||
      Object.hasOwn(cur, 'prototype')
    ) {
      return false;
    }
    for (const child of Object.values(cur as Record<string, unknown>)) stack.push(child);
  }
  return true;
}

export async function selectFederation(
  store: ObjectByteStorePort,
  address: string,
  previous?: Selection,
  options?: SelectFederationOptions,
): Promise<Selection> {
  const base = federationBase(address);
  const signal = AbortSignal.timeout(LIMITS.deadlineMs);
  const pointer = parseFederationJsonBytes(
    await store.getBytes(base.pathname.slice(1) + 'current.json', {
      maxBytes: LIMITS.lockBytes,
      signal,
    }),
  );
  function key(ref: any, folder: string, file: string) {
    return validateAssetRef(base, ref, folder, file).objectKey;
  }
  async function verified(
    ref: any,
    path: string,
  ): Promise<{
    parsed: unknown;
    bytes: Uint8Array;
    fastJsonSafe: boolean;
  }> {
    const bytes = await store.getBytes(path, { maxBytes: ref.size, signal });
    requireValid(bytes.byteLength === ref.size && (await sha256HexWeb(bytes)) === ref.sha256);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      fail('invalid_federation', 'The public federation failed verification.', 409);
    }
    if (options?.canUseFastJson?.(ref.sha256) === true) {
      try {
        return { parsed: JSON.parse(text), bytes, fastJsonSafe: true };
      } catch {
        fail('invalid_federation', 'The public federation failed verification.', 409);
      }
    }
    let parsed: unknown;
    try {
      parsed = parseMetadata(text);
    } catch {
      fail('invalid_federation', 'The public federation failed verification.', 409);
    }
    return { parsed, bytes, fastJsonSafe: isFastJsonSafe(text, parsed) };
  }
  requireValid(
    pointer?.schema_version === 'ddk-federation-pointer-v1' &&
      pointer.id === base.href &&
      pointer.release_id === pointer.federation?.sha256,
  );
  const path = key(pointer.federation, 'releases', 'federation.json');
  if (previous && previous.digest === pointer.release_id) return previous;
  const manifestRes = await verified(pointer.federation, path);
  const manifest = manifestRes.parsed as Record<string, unknown> | null;
  requireValid(
    isObject(manifest) &&
      manifest.schema_version === 'ddk-federation-v1' &&
      manifest['@id'] === base.href &&
      (manifest['dct:title'] === undefined || nonEmptyString(manifest['dct:title'])) &&
      isObject(manifest.catalogs),
  );
  // The list says which catalogs there are, so one can be added without a viewer deployment.
  const listed = Object.entries(manifest.catalogs);
  requireValid(listed.length > 0 && listed.length <= LIMITS.catalogs);
  const members = new Map(listed.map(([name, m]) => [name, listedMember(name, m)] as const));
  requireValid(new Set([...members.values()].map(({ pin }) => pin.id)).size === members.size);
  let ontology: FederationOntologyLoader | undefined;
  if (manifest.ontology !== undefined) {
    const ontologyRef = validateAssetRef(base, manifest.ontology, 'objects', 'ontology-index.json');
    ontology = createOntologyLoader(store, base, pointer.release_id, ontologyRef, members);
  }
  const graphRef = validateAssetRef(base, manifest.graph, 'objects', 'record-graph.json');
  const graphRes = await verified(graphRef, graphRef.objectKey);
  const graph = graphRes.parsed as Record<string, unknown> | null;
  requireValid(
    isObject(graph) &&
      graph.schema_version === 'ddk-record-graph-v1' &&
      Array.isArray(graph.nodes) &&
      Array.isArray(graph.edges) &&
      graph.nodes.length <= LIMITS.files &&
      graph.edges.length <= LIMITS.files,
  );
  const graphNodes = graph.nodes as unknown[];
  const graphEdges = graph.edges as unknown[];
  function endpoint(side: any): FederationEndpoint {
    requireValid(Number.isSafeInteger(side?.node) && strings(side.fields) && side.fields.length);
    const node = graphNodes[side.node] as Record<string, unknown> | undefined;
    const member = typeof node?.catalogId === 'string' ? members.get(node.catalogId) : undefined;
    requireValid(
      member &&
        member.catalogSha256 === node?.catalogSha256 &&
        member.releaseId === (node?.binding as Record<string, unknown> | undefined)?.releaseId &&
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
  for (const rawEdge of graphEdges) {
    const edge = rawEdge as Record<string, unknown> | null;
    requireValid(isObject(edge) && typeof edge.id === 'string' && !!edge.id && !ids.has(edge.id));
    ids.add(edge.id);
    if (edge.origin === 'catalog') continue;
    requireValid(
      (edge.origin === 'federation' || edge.origin === 'derived') &&
        edge.nulls === 'skip' &&
        (edge.origin === 'derived'
          ? typeof edge.concept === 'string' && edge.concept.trim().length > 0
          : edge.concept === undefined),
    );
    const source = endpoint(edge.source),
      target = endpoint(edge.target);
    requireValid(source.paths.length === target.paths.length);
    links.push({
      id: edge.id,
      source,
      target,
      origin: edge.origin,
      ...(typeof edge.concept === 'string' ? { concept: edge.concept } : {}),
    });
  }
  const selection: Selection = {
    digest: pointer.release_id,
    list: { title: manifest['dct:title'] ?? base.href, url: base.href + 'current.json' },
    members,
    links,
    picks: readPicks(manifest.picks),
    offers: readOffers(manifest),
    websites: readWebsites(manifest.websites),
    ...(ontology ? { ontology } : {}),
  };
  if (options?.onVerifiedJson) {
    options.onVerifiedJson({
      kind: 'federation',
      sha256: pointer.federation.sha256,
      bytes: manifestRes.bytes,
      fastJsonSafe: manifestRes.fastJsonSafe,
    });
    options.onVerifiedJson({
      kind: 'record-graph',
      sha256: graphRef.sha256,
      bytes: graphRes.bytes,
      fastJsonSafe: graphRes.fastJsonSafe,
    });
  }
  return selection;
}
