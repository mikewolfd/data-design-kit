import type { CatalogDataset, CatalogSnapshot, ExactBinding } from '../domain/types';
import type { CatalogMetadata, SearchSnapshot } from './ports';
import { fail } from './shared';

export function activeCatalogReleaseId(snapshot: CatalogMetadata): string | undefined {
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

const normalizeDatasetName = (name: string) => name.toLowerCase().replaceAll('-', '_');

function addSuffixes(
  map: Map<string, CatalogDataset | null>,
  text: string,
  sep: string,
  ds: CatalogDataset,
): void {
  for (let at = text.indexOf(sep); at !== -1; at = text.indexOf(sep, at + 1)) {
    const suffix = text.slice(at + 1);
    if (!suffix) continue;
    const prev = map.get(suffix);
    if (prev === undefined) map.set(suffix, ds);
    else if (prev !== ds) map.set(suffix, null);
  }
}

/** Pre-index a catalog's datasets once so resolving many SQL table names stays O(1) per name. */
function buildDatasetLookup(snapshot: CatalogSnapshot): (ref: string) => CatalogDataset | undefined {
  const exact = new Map<string, CatalogDataset>();
  const suffix = new Map<string, CatalogDataset | null>();
  const normalized = new Map<string, CatalogDataset | null>();
  for (const ds of snapshot.catalog.datasets) {
    if (!exact.has(ds.id)) exact.set(ds.id, ds);
    if (!exact.has(ds.alias)) exact.set(ds.alias, ds);
    addSuffixes(suffix, ds.id, ':', ds);
    addSuffixes(suffix, ds.id, '/', ds);
    addSuffixes(suffix, ds.alias, '/', ds);
    const key = normalizeDatasetName(ds.alias);
    const prev = normalized.get(key);
    if (prev === undefined) normalized.set(key, ds);
    else if (prev !== ds) normalized.set(key, null);
  }
  return (ref: string) => {
    const hit = exact.get(ref);
    if (hit) return hit;
    const suf = suffix.get(ref);
    if (suf !== undefined) return suf ?? undefined;
    return normalized.get(normalizeDatasetName(ref)) ?? undefined;
  };
}

export function findDatasetByAliasOrId(snapshot: CatalogMetadata, ref: string): CatalogDataset | undefined;
export function findDatasetByAliasOrId(snapshot: SearchSnapshot, ref: string): Pick<CatalogDataset, 'id' | 'alias'> | undefined;
export function findDatasetByAliasOrId(snapshot: SearchSnapshot, ref: string) {
  const exact = snapshot.catalog.datasets.find((d) => d.id === ref || d.alias === ref);
  if (exact) return exact;
  const suffixMatches = snapshot.catalog.datasets.filter(
    (d) => d.id.endsWith(`:${ref}`) || d.id.endsWith(`/${ref}`) || d.alias.endsWith(`/${ref}`),
  );
  if (suffixMatches.length > 0) return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
  /* SQL can't take a hyphen without quotes, so people and assistants write "water_samples" for "water-samples". */
  const target = normalizeDatasetName(ref);
  const sameWords = snapshot.catalog.datasets.filter((d) => normalizeDatasetName(d.alias) === target);
  return sameWords.length === 1 ? sameWords[0] : undefined;
}

function activeReleaseForDataset(
  snapshot: CatalogMetadata,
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

export { representationFiles } from '../lib/representation-files';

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
  snapshot: CatalogMetadata,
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

/** Bounded above the 32-table binding ceiling so crafted comma-lists cannot stall the server. */
export const MAX_SQL_TABLE_NAMES = 64;

const FROM_CLAUSE_FUNCTIONS = new Set(['extract', 'trim', 'substring', 'substr', 'overlay']);

/** Strip SQL single-quoted literals and comments in one linear pass while keeping double-quoted identifiers. */
export function stripSqlLiteralsAndComments(sql: string): string {
  return sql.replace(
    /"(?:""|[^"])*"|'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    (token) => (token.startsWith('"') ? token : token.startsWith("'") ? "''" : ' '),
  );
}

/** Blank `FROM` keywords directly inside `EXTRACT(... FROM ...)`, `TRIM(... FROM ...)`, etc. in one pass. */
export function maskFunctionFromKeywords(stripped: string): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  let lastWord = '';
  let i = 0;
  while (i < stripped.length) {
    const ch = stripped[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < stripped.length) {
        if (stripped[j] === '"') {
          if (stripped[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out.push(stripped.slice(i, j));
      lastWord = '';
      i = j;
      continue;
    }
    if (ch === '(') {
      stack.push(FROM_CLAUSE_FUNCTIONS.has(lastWord));
      out.push(ch);
      lastWord = '';
      i += 1;
      continue;
    }
    if (ch === ')') {
      stack.pop();
      out.push(ch);
      lastWord = '';
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < stripped.length && /[A-Za-z0-9_]/.test(stripped[j]!)) j += 1;
      const word = stripped.slice(i, j);
      const lower = word.toLowerCase();
      out.push(lower === 'from' && stack.at(-1) === true ? ' '.repeat(word.length) : word);
      lastWord = lower;
      i = j;
      continue;
    }
    out.push(ch);
    if (!/\s/.test(ch)) lastWord = '';
    i += 1;
  }
  return out.join('');
}

/** The tables SQL names after FROM or JOIN, and after a comma in such a list, without the ones it makes itself. */
export function sqlTableNames(sql: string): string[] {
  const stripped = maskFunctionFromKeywords(stripSqlLiteralsAndComments(sql));
  const cteNames = new Set<string>();
  const cteRegex =
    /(?:\bWITH(?:\s+RECURSIVE)?|,)\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+AS\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = cteRegex.exec(stripped)) !== null) {
    cteNames.add((match[1] ?? match[2]!).toLowerCase());
  }
  const names = new Set<string>();
  const tableRegex = /\b(?:FROM|JOIN)\s+(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_/-]*))/gi;
  const nextInList =
    /(?:\s+(?:AS\s+)?(?:"(?:""|[^"])*"|[A-Za-z_]\w*))?\s*,\s*(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_/-]*))/iy;
  while (names.size < MAX_SQL_TABLE_NAMES && (match = tableRegex.exec(stripped)) !== null) {
    let end = tableRegex.lastIndex;
    for (let one: RegExpExecArray | null = match; one; one = nextInList.exec(stripped)) {
      const name = (one[1] ?? one[2]!).replaceAll('""', '"').trim();
      if (name && !cteNames.has(name.toLowerCase())) {
        names.add(name);
        if (names.size >= MAX_SQL_TABLE_NAMES) break;
      }
      if (one !== match) end = nextInList.lastIndex;
      nextInList.lastIndex = end;
    }
    if (end > tableRegex.lastIndex) tableRegex.lastIndex = end;
  }
  return [...names];
}

/** The datasets of one catalog that SQL names, each at the version it is read at. */
export function inferSqlDatasetBindings(
  snapshot: CatalogSnapshot,
  sql: string,
  defaultReleaseId?: string,
): Record<string, ExactBinding> {
  const out: Record<string, ExactBinding> = {};
  const find = buildDatasetLookup(snapshot);
  for (const name of sqlTableNames(sql)) {
    const ds = find(name);
    if (!ds) continue;
    const key = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ? name : ds.alias;
    out[key] ??= resolveCatalogDatasetBinding(snapshot, {
      datasetRef: ds.id,
      releaseId: defaultReleaseId,
    });
  }
  return out;
}
