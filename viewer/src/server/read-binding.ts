import { isObject } from '../domain/exact';
import type {
  CatalogDataset,
  CatalogRepresentation,
  CatalogRepresentationMember,
  CatalogSnapshot,
  ExactBinding,
} from '../domain/types';
import { fail } from './shared';

export function activeCatalogReleaseId(snapshot: CatalogSnapshot): string | undefined {
  const { releases = [], selections = [], currentSelection } = snapshot.catalog;
  const matching = currentSelection
    ? selections.filter(
        (s) => s.authority === currentSelection.authority && s.purpose === currentSelection.purpose,
      )
    : selections;
  const selected = new Set(matching.map((s) => s.release));
  if (selected.size === 1) {
    const rel = releases.find((r) => selected.has(r.id));
    return rel?.membership === 'complete' ? rel.id : undefined;
  }
  if (selected.size === 0) {
    const complete = releases.filter((r) => r.membership === 'complete');
    return complete.length === 1 ? complete[0]!.id : undefined;
  }
  return undefined;
}

export function findDatasetByAliasOrId(
  snapshot: CatalogSnapshot,
  ref: string,
): CatalogDataset | undefined {
  const exact = snapshot.catalog.datasets.find((d) => d.id === ref || d.alias === ref);
  if (exact) return exact;
  const suffixMatches = snapshot.catalog.datasets.filter(
    (d) => d.id.endsWith(`:${ref}`) || d.id.endsWith(`/${ref}`) || d.alias.endsWith(`/${ref}`),
  );
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

function activeReleaseForDataset(
  snapshot: CatalogSnapshot,
  ds: CatalogDataset,
  explicitReleaseId?: string,
): { releaseId?: string; memberSet?: ReadonlySet<string> } {
  const { catalog } = snapshot;
  if (explicitReleaseId) {
    const rel = catalog.releases.find((r) => r.id === explicitReleaseId);
    if (!rel) {
      fail('release_mismatch', `Unknown releaseId: ${explicitReleaseId}`, 409);
    }
    return { releaseId: rel.id, memberSet: new Set(rel.members) };
  }

  const dsVersionIds = new Set(
    catalog.versions
      .filter((v) => v.dataset === ds.alias || v.dataset === ds.id)
      .map((v) => v.id),
  );

  if (catalog.currentSelection) {
    const { authority, purpose } = catalog.currentSelection;
    const matchingSelections = catalog.selections.filter(
      (s) => s.authority === authority && s.purpose === purpose,
    );
    for (const sel of matchingSelections) {
      const rel = catalog.releases.find((r) => r.id === sel.release);
      if (rel && rel.members.some((m) => dsVersionIds.has(m))) {
        return {
          ...(rel.membership === 'complete' ? { releaseId: rel.id } : {}),
          memberSet: new Set(rel.members),
        };
      }
    }
  }

  if (catalog.selections?.length === 1) {
    const rel = catalog.releases.find((r) => r.id === catalog.selections[0]!.release);
    if (rel && rel.members.some((m) => dsVersionIds.has(m))) {
      return {
        ...(rel.membership === 'complete' ? { releaseId: rel.id } : {}),
        memberSet: new Set(rel.members),
      };
    }
  }

  const completeReleasesWithDs = catalog.releases.filter(
    (r) => r.membership === 'complete' && r.members.some((m) => dsVersionIds.has(m)),
  );
  if (completeReleasesWithDs.length === 1) {
    return {
      releaseId: completeReleasesWithDs[0]!.id,
      memberSet: new Set(completeReleasesWithDs[0]!.members),
    };
  }

  return {};
}

/** A representation's files in catalog order. The digest of a single file is pinned on its version. */
export function representationFiles(
  snapshot: CatalogSnapshot,
  rep: CatalogRepresentation,
): CatalogRepresentationMember[] {
  if (rep.members?.length) return rep.members;
  if (!rep.location) return [];
  const pin: unknown = snapshot.catalog.versions.find((v) => v.id === rep.version)?.reference?.value;
  const sha256 = isObject(pin) && pin.location === rep.location && typeof pin.sha256 === 'string' ? pin.sha256 : undefined;
  return [{ path: rep.location, sha256, byteSize: rep.byteSize, rowCount: rep.rowCount }];
}

function isParquetRepresentation(rep: Record<string, unknown>): boolean {
  const mediaType = typeof rep.mediaType === 'string' ? rep.mediaType.toLowerCase() : '';
  const loc = typeof rep.location === 'string' ? rep.location.toLowerCase() : '';
  const kind = typeof rep.kind === 'string' ? rep.kind.toLowerCase() : '';
  return (
    mediaType.includes('parquet') ||
    loc.endsWith('.parquet') ||
    kind === 'parquet' ||
    Array.isArray(rep.members)
  );
}

export function resolveCatalogDatasetBinding(
  snapshot: CatalogSnapshot,
  input: {
    datasetRef: string;
    versionId?: string;
    representationId?: string;
    releaseId?: string;
  },
): ExactBinding {
  const ds = findDatasetByAliasOrId(snapshot, input.datasetRef);
  if (!ds) {
    if (input.versionId && input.representationId) {
      return {
        datasetId: input.datasetRef,
        versionId: input.versionId,
        representationId: input.representationId,
        ...(input.releaseId ? { releaseId: input.releaseId } : {}),
      };
    }
    fail(
      'binding_mismatch',
      `Dataset '${input.datasetRef}' is absent from catalog '${snapshot.id}'.`,
      404,
    );
  }

  let versionId = input.versionId;
  let inferredReleaseId = input.releaseId;

  if (!versionId) {
    const activeRel = activeReleaseForDataset(snapshot, ds, input.releaseId);
    if (inferredReleaseId === undefined && activeRel.releaseId) {
      inferredReleaseId = activeRel.releaseId;
    }
    let candidates = snapshot.catalog.versions.filter(
      (v) => v.dataset === ds.alias || v.dataset === ds.id,
    );
    if (activeRel.memberSet) {
      const inRel = candidates.filter((v) => activeRel.memberSet!.has(v.id));
      if (inRel.length > 0) candidates = inRel;
    }
    const presentDisclosed = candidates.filter(
      (v) => v.retention === 'present' && v.referenceDisclosure !== 'withheld',
    );
    if (presentDisclosed.length > 0) {
      const withAvailableParquet = presentDisclosed.filter((v) =>
        snapshot.catalog.representations.some(
          (r) =>
            r.version === v.id &&
            r.availability === 'available' &&
            isParquetRepresentation(r as unknown as Record<string, unknown>),
        ),
      );
      const withAvailableAny = presentDisclosed.filter((v) =>
        snapshot.catalog.representations.some(
          (r) => r.version === v.id && r.availability === 'available',
        ),
      );
      const pool =
        withAvailableParquet.length > 0
          ? withAvailableParquet
          : withAvailableAny.length > 0
            ? withAvailableAny
            : presentDisclosed;
      if (pool.length > 1) {
        fail(
          'ambiguous_version',
          `Dataset '${ds.alias}' has multiple candidate versions; specify versionId or releaseId.`,
          409,
        );
      }
      versionId = pool[0]!.id;
    } else if (candidates.length === 1) {
      versionId = candidates[0]!.id;
    } else {
      fail(
        'binding_mismatch',
        `No available version could be resolved for dataset '${ds.alias}'. Its catalog describes it, but its rows can’t be read here. Look for another dataset on the same subject.`,
        409,
      );
    }
  }

  let representationId = input.representationId;
  if (!representationId) {
    const reps = snapshot.catalog.representations.filter((r) => r.version === versionId);
    const availableParquet = reps.filter(
      (r) =>
        r.availability === 'available' &&
        isParquetRepresentation(r as unknown as Record<string, unknown>),
    );
    const availableAny = reps.filter((r) => r.availability === 'available');
    const chosen = availableParquet[0] ?? availableAny[0] ?? reps[0];
    if (!chosen) {
      fail(
        'binding_mismatch',
        `No representation found for dataset '${ds.alias}' version '${versionId}'.`,
        409,
      );
    }
    representationId = chosen.id;
  }

  return {
    datasetId: ds.id,
    versionId,
    representationId,
    ...(inferredReleaseId ? { releaseId: inferredReleaseId } : {}),
  };
}

/** The datasets of one catalog that SQL names after FROM or JOIN, each at the version it is read at. */
export function inferSqlDatasetBindings(
  snapshot: CatalogSnapshot,
  sql: string,
  defaultReleaseId?: string,
): Record<string, ExactBinding> {
  const stripped = sql
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const cteNames = new Set<string>();
  const cteRegex = /\b(?:WITH(?:\s+RECURSIVE)?|,)\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+AS\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = cteRegex.exec(stripped)) !== null) {
    cteNames.add((match[1] ?? match[2]!).toLowerCase());
  }
  const out: Record<string, ExactBinding> = {};
  const tableRegex = /\b(?:FROM|JOIN)\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_/-]*))/gi;
  while ((match = tableRegex.exec(stripped)) !== null) {
    const rawIdent = (match[1] ?? match[2]!).trim();
    if (!rawIdent || cteNames.has(rawIdent.toLowerCase())) continue;
    const ds = findDatasetByAliasOrId(snapshot, rawIdent);
    if (!ds) continue;
    const key = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(rawIdent) ? rawIdent : ds.alias;
    if (!out[key]) {
      out[key] = resolveCatalogDatasetBinding(snapshot, {
        datasetRef: ds.id,
        releaseId: defaultReleaseId,
      });
    }
  }
  return out;
}
