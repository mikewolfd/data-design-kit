import type { APIRoute } from 'astro';
import { Server } from '@modelcontextprotocol/sdk/server';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import type { CatalogDataset, CatalogRecipe, CatalogSnapshot, ExactBinding } from '../../domain/types';
import type { CatalogAccess } from '../../server/access';
import { disclosedDatasetColumns } from '../../server/read-disclosure';
import type { CatalogStore } from '../../server/catalog-store';
import { resolveRequestContainer } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { SearchEnginePort, SereneDbSearchRequestInput } from '../../server/ports';
import {
  ViewerError,
  isHttpErrorLike,
  loadCrossStackOntologyData,
  LIMITS,
  resultBudget,
} from '../../server/shared';

export interface McpDeps {
  access: Pick<CatalogAccess, 'read' | 'query' | 'sql'> & {
    rowAction?: CatalogAccess['rowAction'];
    sourceGaps?: CatalogAccess['sourceGaps'];
    availabilitySummary?: CatalogAccess['availabilitySummary'];
  };
  store: Pick<CatalogStore, 'list' | 'snapshot'> & Partial<Pick<CatalogStore, 'verifiedCatalogId'>>;
  searchEngine?: SearchEnginePort;
  signal?: AbortSignal;
  requestUrl?: string;
}

export const MCP_TOOLS = [
  {
    name: 'catalog_browse',
    description:
      'List registered catalogs or inspect disclosed datasets, columns, versions, representations, relationships, and recipes for a catalogId.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        catalogId: { type: 'string' },
        audience: { type: ['string', 'null'], enum: ['public', 'local', null] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_read',
    description:
      'Read or compound-key point-lookup rows from a disclosed dataset (by dataset alias or datasetId; auto-resolves active version & Parquet representation when omitted) with column projection, typed filters, deterministic sort, and bound continuation cursor.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId'],
      properties: {
        catalogId: { type: 'string' },
        catalogSha256: { type: 'string' },
        dataset: { type: 'string' },
        datasetId: { type: 'string' },
        versionId: { type: 'string' },
        representationId: { type: 'string' },
        releaseId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0 },
        cursor: { type: 'string' },
        columns: { type: 'array', items: { type: 'string' } },
        filters: { type: 'array', items: { type: 'object' } },
        sort: { type: 'array', items: { type: ['object', 'string'] } },
        pointLookup: { oneOf: [{ type: 'boolean' }, { type: 'object' }] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_query',
    description:
      'Execute a pinned prepared catalog recipe (by recipeId or short name, auto-resolving input bindings when omitted) or bounded read-only SELECT/WITH SQL query over bound dataset aliases or versions.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId'],
      properties: {
        catalogId: { type: 'string' },
        catalogSha256: { type: 'string' },
        recipeId: { type: 'string' },
        recipe: { type: 'string' },
        sql: { type: 'string' },
        dataset: { type: 'string' },
        releaseId: { type: 'string' },
        bindings: { type: 'object' },
        parameters: { type: 'object' },
        columnsByBinding: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        explain: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_row_action',
    description:
      'Execute a version-scoped typed compound-key row action (inspect_row, follow_relationship, related_rows recipe, or RowActionDefinition object) on a record, supporting dataset aliases and active release auto-resolution.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId'],
      properties: {
        catalogId: { type: 'string' },
        catalogSha256: { type: 'string' },
        dataset: { type: 'string' },
        datasetId: { type: 'string' },
        versionId: { type: 'string' },
        representationId: { type: 'string' },
        releaseId: { type: 'string' },
        action: {
          oneOf: [
            { type: 'string', enum: ['inspect_row', 'follow_relationship', 'related_rows'] },
            { type: 'object' },
          ],
        },
        relationshipId: { type: 'string' },
        recipe: { type: 'string' },
        recipeId: { type: 'string' },
        row: { type: 'object' },
        parameters: { type: 'object' },
        columns: { type: 'array', items: { type: 'string' } },
        when: { type: 'object' },
        context: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_ontology',
    description:
      'Inspect canonical DDK semantic concepts, SKOS exactMatch/closeMatch mappings, IRI templates, peer imports, and dataset occurrences across catalogs.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        concept: { type: 'string' },
        catalogId: { type: 'string' },
        kind: { type: 'string', enum: ['identifier', 'attribute'] },
        sharedOnly: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
] as const;

function rpcError(code: number, message: string, data?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), {
    code,
    ...(data !== undefined ? { data } : {}),
  });
}

function findDatasetByAliasOrId(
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

function findRecipeByIdOrAlias(
  snapshot: CatalogSnapshot,
  ref: string,
): CatalogRecipe | undefined {
  const exact = snapshot.catalog.recipes.find((r) => r.id === ref);
  if (exact) return exact;
  const suffixMatches = snapshot.catalog.recipes.filter(
    (r) => r.id.endsWith(`:${ref}`) || r.id.endsWith(`/${ref}`),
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
      throw new ViewerError('release_mismatch', `Unknown releaseId: ${explicitReleaseId}`, 409);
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
    throw new ViewerError(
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
      if (pool.length > 1 && !activeRel.memberSet) {
        throw new ViewerError(
          'ambiguous_version',
          `Dataset '${ds.alias}' has multiple candidate versions; specify versionId or releaseId.`,
          409,
        );
      }
      versionId = pool[0]!.id;
    } else if (candidates.length === 1) {
      versionId = candidates[0]!.id;
    } else {
      throw new ViewerError(
        'binding_mismatch',
        `No available version could be resolved for dataset '${ds.alias}'.`,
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
      throw new ViewerError(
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
    ...(input.releaseId ? { releaseId: input.releaseId } : {}),
  };
}

async function resolveCatalogSnapshot(
  deps: McpDeps,
  rawCatalogId: string,
): Promise<{ catalogId: string; snapshot: CatalogSnapshot | undefined }> {
  try {
    const snap = await deps.store.snapshot(rawCatalogId, deps.signal);
    if (snap?.catalog && snap.id !== rawCatalogId && snap.catalog.id !== rawCatalogId)
      throw new ViewerError('unknown_catalog', `Unknown catalog ${rawCatalogId}`, 404);
    return {
      catalogId: snap?.id ?? rawCatalogId,
      snapshot: snap?.catalog ? snap : undefined,
    };
  } catch (err) {
    if (isHttpErrorLike(err) && err.code === 'unknown_catalog') {
      const timeout = AbortSignal.timeout(LIMITS.deadlineMs);
      const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
      async function beforeDeadline<T>(load: () => Promise<T>): Promise<T> {
        signal.throwIfAborted();
        let abort: () => void = () => {};
        try {
          return await Promise.race([new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
          }), load()]);
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      try {
        const listed = await beforeDeadline(() => deps.store.list(signal));
        const catalogList = Array.isArray(listed) ? listed : listed?.catalogs ?? [];
        const hints = catalogList.filter((entry) => entry.catalogId === rawCatalogId);
        const unhinted = catalogList.filter((entry) =>
          entry.catalogId !== rawCatalogId && deps.store.verifiedCatalogId?.(entry.id) === undefined);
        const cold = unhinted.slice(0, LIMITS.catalogs);
        let failedProbe = false;
        for (const candidates of [hints, cold]) {
          for (let i = 0; i < candidates.length; i += LIMITS.parsedCatalogs) {
            const batch = candidates.slice(i, i + LIMITS.parsedCatalogs);
            const matches = await beforeDeadline(() => Promise.allSettled(
              batch.map(({ id }) => deps.store.snapshot(id, signal)),
            ));
            const match = matches.find((result) => result.status === 'fulfilled' && result.value?.catalog?.id === rawCatalogId);
            if (match?.status === 'fulfilled') return { catalogId: match.value.id, snapshot: match.value };
            failedProbe ||= matches.some((result) => result.status === 'rejected');
          }
        }
        if (unhinted.length > cold.length)
          throw new ViewerError('catalog_lookup_incomplete', 'Canonical catalog lookup exceeded its probe budget.', 503);
        if (failedProbe)
          throw new ViewerError('catalog_lookup_incomplete', 'A catalog snapshot could not be checked during canonical lookup.', 503);
      } catch (error) {
        deps.signal?.throwIfAborted();
        if (!timeout.aborted) throw error;
        throw new ViewerError('catalog_lookup_incomplete', 'Canonical catalog lookup exceeded its time budget.', 503);
      }
    }
    throw err;
  }
}

async function resolveReadArguments(
  args: Record<string, unknown>,
  deps: McpDeps,
): Promise<Parameters<CatalogAccess['read']>[0]> {
  const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId : '';
  if (!rawCatalogId) {
    throw new ViewerError('invalid_request', 'catalog_read requires catalogId.', 400);
  }
  const datasetRef =
    typeof args.dataset === 'string' && args.dataset.trim()
      ? args.dataset.trim()
      : typeof args.datasetId === 'string' && args.datasetId.trim()
        ? args.datasetId.trim()
        : '';
  if (!datasetRef) {
    throw new ViewerError(
      'invalid_request',
      'catalog_read requires dataset (alias) or datasetId.',
      400,
    );
  }

  const hasExplicitFullBinding =
    typeof args.catalogSha256 === 'string' &&
    typeof args.datasetId === 'string' &&
    typeof args.versionId === 'string' &&
    typeof args.representationId === 'string' &&
    args.dataset === undefined;

  if (hasExplicitFullBinding) {
    const { snapshot, catalogId } = await resolveCatalogSnapshot(deps, rawCatalogId);
    if (snapshot) {
      const ds = findDatasetByAliasOrId(snapshot, datasetRef);
      const mappedDatasetId = ds ? ds.id : (args.datasetId as string);
      const { dataset: _omitDataset, ...rest } = args;
      return {
        ...(rest as any),
        catalogId,
        datasetId: mappedDatasetId,
      };
    }
    return args as Parameters<CatalogAccess['read']>[0];
  }

  const { snapshot, catalogId } = await resolveCatalogSnapshot(deps, rawCatalogId);
  if (!snapshot) {
    return args as Parameters<CatalogAccess['read']>[0];
  }

  const binding = resolveCatalogDatasetBinding(snapshot, {
    datasetRef,
    versionId: typeof args.versionId === 'string' ? args.versionId : undefined,
    representationId:
      typeof args.representationId === 'string' ? args.representationId : undefined,
    releaseId: typeof args.releaseId === 'string' ? args.releaseId : undefined,
  });

  const { dataset: _omitDataset, ...rest } = args;
  return {
    ...(rest as any),
    catalogId,
    catalogSha256:
      typeof args.catalogSha256 === 'string' && args.catalogSha256
        ? args.catalogSha256
        : snapshot.identity.catalogSha256,
    datasetId: binding.datasetId,
    versionId: binding.versionId,
    representationId: binding.representationId,
    ...(binding.releaseId ? { releaseId: binding.releaseId } : {}),
  };
}

function resolveBindingEntry(
  snapshot: CatalogSnapshot,
  tableAlias: string,
  rawEntry: unknown,
  defaultReleaseId?: string,
): ExactBinding {
  if (typeof rawEntry === 'string' && rawEntry.trim()) {
    return resolveCatalogDatasetBinding(snapshot, {
      datasetRef: rawEntry.trim(),
      releaseId: defaultReleaseId,
    });
  }
  if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
    const entry = rawEntry as Record<string, unknown>;
    const datasetRef =
      typeof entry.dataset === 'string' && entry.dataset.trim()
        ? entry.dataset.trim()
        : typeof entry.datasetId === 'string' && entry.datasetId.trim()
          ? entry.datasetId.trim()
          : tableAlias;
    return resolveCatalogDatasetBinding(snapshot, {
      datasetRef,
      versionId: typeof entry.versionId === 'string' ? entry.versionId : undefined,
      representationId:
        typeof entry.representationId === 'string' ? entry.representationId : undefined,
      releaseId:
        typeof entry.releaseId === 'string' ? entry.releaseId : defaultReleaseId,
    });
  }
  return resolveCatalogDatasetBinding(snapshot, {
    datasetRef: tableAlias,
    releaseId: defaultReleaseId,
  });
}

function inferSqlDatasetBindings(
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

async function resolveQueryArguments(
  args: Record<string, unknown>,
  deps: McpDeps,
): Promise<
  | { mode: 'sql'; req: Parameters<CatalogAccess['sql']>[0] }
  | { mode: 'recipe'; req: Parameters<CatalogAccess['query']>[0] }
> {
  const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId : '';
  if (!rawCatalogId) {
    throw new ViewerError('invalid_request', 'catalog_query requires catalogId.', 400);
  }
  const rawSql = typeof args.sql === 'string' ? args.sql : undefined;
  const rawRecipeRef =
    typeof args.recipeId === 'string' && args.recipeId.trim()
      ? args.recipeId.trim()
      : typeof args.recipe === 'string' && args.recipe.trim()
        ? args.recipe.trim()
        : undefined;

  if (rawSql === undefined && rawRecipeRef === undefined) {
    throw new ViewerError(
      'invalid_request',
      'catalog_query requires either sql or recipeId.',
      400,
    );
  }

  const { snapshot, catalogId } = await resolveCatalogSnapshot(deps, rawCatalogId);
  const defaultReleaseId = typeof args.releaseId === 'string' ? args.releaseId : undefined;

  if (rawSql !== undefined) {
    if (!snapshot) {
      return { mode: 'sql', req: args as Parameters<CatalogAccess['sql']>[0] };
    }
    const resolvedBindings: Record<string, ExactBinding> = {};
    const rawBindings =
      args.bindings && typeof args.bindings === 'object' && !Array.isArray(args.bindings)
        ? (args.bindings as Record<string, unknown>)
        : undefined;

    if (rawBindings && Object.keys(rawBindings).length > 0) {
      for (const [alias, val] of Object.entries(rawBindings)) {
        resolvedBindings[alias] = resolveBindingEntry(snapshot, alias, val, defaultReleaseId);
      }
    } else if (typeof args.dataset === 'string' && args.dataset.trim()) {
      const ds = findDatasetByAliasOrId(snapshot, args.dataset.trim());
      const sqlAlias =
        ds && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(ds.alias) ? ds.alias : 'records';
      resolvedBindings[sqlAlias] = resolveCatalogDatasetBinding(snapshot, {
        datasetRef: args.dataset.trim(),
        releaseId: defaultReleaseId,
      });
    } else {
      Object.assign(resolvedBindings, inferSqlDatasetBindings(snapshot, rawSql, defaultReleaseId));
    }

    const { dataset: _omitDataset, recipe: _omitRecipe, releaseId: _omitRel, ...rest } = args;
    return {
      mode: 'sql',
      req: {
        ...(rest as any),
        catalogId,
        catalogSha256:
          typeof args.catalogSha256 === 'string' && args.catalogSha256
            ? args.catalogSha256
            : snapshot.identity.catalogSha256,
        bindings: resolvedBindings,
        sql: rawSql,
      },
    };
  }

  if (!snapshot) {
    return {
      mode: 'recipe',
      req: {
        ...(args as any),
        recipeId: rawRecipeRef!,
        parameters: (args.parameters as any) ?? {},
      },
    };
  }

  const recipe = findRecipeByIdOrAlias(snapshot, rawRecipeRef!);
  const resolvedRecipeId = recipe ? recipe.id : rawRecipeRef!;
  let effectiveReleaseId = defaultReleaseId;

  if (recipe && !effectiveReleaseId) {
    const requiresSameRelease = snapshot.catalog.relationships
      .filter((rel) => recipe.relationships.includes(rel.id))
      .some((rel) => rel.scope === 'same_release');
    if (requiresSameRelease) {
      const completeReleases = snapshot.catalog.releases.filter(
        (r) => r.membership === 'complete',
      );
      if (snapshot.catalog.currentSelection) {
        const { authority, purpose } = snapshot.catalog.currentSelection;
        const sel = snapshot.catalog.selections.find(
          (s) => s.authority === authority && s.purpose === purpose,
        );
        const selectedRel = sel
          ? completeReleases.find((r) => r.id === sel.release)
          : undefined;
        if (selectedRel) effectiveReleaseId = selectedRel.id;
      }
      if (!effectiveReleaseId && completeReleases.length === 1) {
        effectiveReleaseId = completeReleases[0]!.id;
      }
    }
  }

  const rawBindings =
    args.bindings && typeof args.bindings === 'object' && !Array.isArray(args.bindings)
      ? (args.bindings as Record<string, unknown>)
      : undefined;
  const resolvedBindings: Record<string, ExactBinding> = {};

  if (recipe) {
    for (const [inputName, spec] of Object.entries(recipe.inputs)) {
      if (rawBindings && rawBindings[inputName] !== undefined) {
        resolvedBindings[inputName] = resolveBindingEntry(
          snapshot,
          typeof spec === 'string' ? spec : inputName,
          rawBindings[inputName],
          effectiveReleaseId,
        );
      } else if (typeof spec === 'string') {
        const bound = resolveCatalogDatasetBinding(snapshot, {
          datasetRef: spec,
          releaseId: effectiveReleaseId,
        });
        resolvedBindings[inputName] = {
          ...bound,
          ...(effectiveReleaseId ? { releaseId: effectiveReleaseId } : {}),
        };
      }
    }
  } else if (rawBindings) {
    for (const [inputName, val] of Object.entries(rawBindings)) {
      resolvedBindings[inputName] = resolveBindingEntry(
        snapshot,
        inputName,
        val,
        effectiveReleaseId,
      );
    }
  }

  const { dataset: _omitDataset, recipe: _omitRecipe, ...rest } = args;
  return {
    mode: 'recipe',
    req: {
      ...(rest as any),
      catalogId,
      catalogSha256:
        typeof args.catalogSha256 === 'string' && args.catalogSha256
          ? args.catalogSha256
          : snapshot.identity.catalogSha256,
      recipeId: resolvedRecipeId,
      bindings: resolvedBindings,
      parameters:
        args.parameters && typeof args.parameters === 'object' && !Array.isArray(args.parameters)
          ? (args.parameters as any)
          : {},
      ...(effectiveReleaseId ? { releaseId: effectiveReleaseId } : {}),
    },
  };
}

async function resolveRowActionArguments(
  args: Record<string, unknown>,
  deps: McpDeps,
): Promise<Parameters<NonNullable<CatalogAccess['rowAction']>>[0]> {
  const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId : '';
  const { snapshot, catalogId } = await resolveCatalogSnapshot(deps, rawCatalogId);
  if (!snapshot) {
    return args as any;
  }

  const defaultReleaseId = typeof args.releaseId === 'string' ? args.releaseId : undefined;
  const topDatasetRef =
    typeof args.dataset === 'string' && args.dataset.trim()
      ? args.dataset.trim()
      : typeof args.datasetId === 'string' && args.datasetId.trim()
        ? args.datasetId.trim()
        : undefined;

  const rowInput =
    args.row && typeof args.row === 'object' && !Array.isArray(args.row)
      ? (args.row as Record<string, unknown>)
      : args.parameters && typeof args.parameters === 'object' && !Array.isArray(args.parameters)
        ? (args.parameters as Record<string, unknown>)
        : {};

  let actionObj: unknown;
  if (args.action && typeof args.action === 'object' && !Array.isArray(args.action)) {
    actionObj = { ...(args.action as Record<string, unknown>) };
  } else {
    const rawKind =
      typeof args.action === 'string' && args.action.trim()
        ? args.action.trim()
        : typeof args.relationshipId === 'string' && args.relationshipId.trim()
          ? 'follow_relationship'
          : typeof args.recipeId === 'string' || typeof args.recipe === 'string'
            ? 'related_rows'
            : 'inspect_row';
    const matchedDs = topDatasetRef ? findDatasetByAliasOrId(snapshot, topDatasetRef) : undefined;
    const keyIdent = matchedDs
      ? snapshot.catalog.identities.find(
          (i) => (i.dataset === matchedDs.alias || i.dataset === matchedDs.id) && i.kind === 'key',
        )
      : undefined;
    const keyFields =
      keyIdent?.fields
        ?.map((f) => (f.path.length === 1 && 'field' in f.path[0] ? f.path[0].field : ''))
        .filter((f) => f.length > 0) ?? [];
    const paramNames = keyFields.length > 0 ? keyFields : Object.keys(rowInput);
    const dsDef = matchedDs ? (snapshot.definitions?.[matchedDs.alias] as any) : undefined;
    const propTypes = new Map<string, string>();
    if (Array.isArray(dsDef?.properties)) {
      for (const p of dsDef.properties) {
        if (p && typeof p.name === 'string' && typeof p.logicalType === 'string') {
          propTypes.set(p.name, p.logicalType);
        }
      }
    }
    const parameters = paramNames.map((name) => {
      const defType = propTypes.get(name);
      const val = rowInput[name];
      const inferred =
        defType && ['integer', 'number', 'string', 'date', 'boolean'].includes(defType)
          ? defType
          : typeof val === 'boolean'
            ? 'boolean'
            : typeof val === 'number'
              ? Number.isInteger(val)
                ? 'integer'
                : 'number'
              : val && typeof val === 'object' && '$number' in (val as Record<string, unknown>)
                ? 'integer'
                : 'string';
      return { name, type: inferred, required: true };
    });
    actionObj = {
      id: `mcp-${rawKind}-${matchedDs?.alias ?? 'row'}`,
      label: `MCP ${rawKind}`,
      kind: rawKind,
      ...(typeof args.recipeId === 'string' && args.recipeId.trim()
        ? { recipeId: args.recipeId.trim() }
        : typeof args.recipe === 'string' && args.recipe.trim()
          ? { recipeId: args.recipe.trim() }
          : {}),
      ...(typeof args.relationshipId === 'string' && args.relationshipId.trim()
        ? { relationshipId: args.relationshipId.trim() }
        : {}),
      ...(args.when !== undefined ? { when: args.when } : {}),
      parameters,
    };
  }

  if (actionObj && typeof actionObj === 'object') {
    const actRec = actionObj as Record<string, unknown>;
    if (typeof actRec.recipeId === 'string' && actRec.recipeId.trim()) {
      const matchedRecipe = findRecipeByIdOrAlias(snapshot, actRec.recipeId.trim());
      if (matchedRecipe) actRec.recipeId = matchedRecipe.id;
    } else if (typeof actRec.recipe === 'string' && actRec.recipe.trim()) {
      const matchedRecipe = findRecipeByIdOrAlias(snapshot, actRec.recipe.trim());
      actRec.recipeId = matchedRecipe ? matchedRecipe.id : actRec.recipe.trim();
      delete actRec.recipe;
    }

    const rawActCtx =
      actRec.context && typeof actRec.context === 'object' && !Array.isArray(actRec.context)
        ? (actRec.context as Record<string, unknown>)
        : undefined;
    const ctxDatasetRef =
      typeof rawActCtx?.dataset === 'string' && rawActCtx.dataset.trim()
        ? rawActCtx.dataset.trim()
        : typeof rawActCtx?.datasetId === 'string' && rawActCtx.datasetId.trim()
          ? rawActCtx.datasetId.trim()
          : typeof actRec.dataset === 'string' && actRec.dataset.trim()
            ? actRec.dataset.trim()
            : topDatasetRef;

    if (ctxDatasetRef) {
      const resolvedCtx = resolveCatalogDatasetBinding(snapshot, {
        datasetRef: ctxDatasetRef,
        versionId:
          typeof rawActCtx?.versionId === 'string'
            ? rawActCtx.versionId
            : typeof args.versionId === 'string'
              ? args.versionId
              : undefined,
        representationId:
          typeof rawActCtx?.representationId === 'string'
            ? rawActCtx.representationId
            : typeof args.representationId === 'string'
              ? args.representationId
              : undefined,
        releaseId:
          typeof rawActCtx?.releaseId === 'string' ? rawActCtx.releaseId : defaultReleaseId,
      });
      actRec.context = resolvedCtx;
      delete actRec.dataset;
    }
  }

  let resolvedInvocationCtx = args.context;
  if (args.context && typeof args.context === 'object' && !Array.isArray(args.context)) {
    const rawInv = args.context as Record<string, unknown>;
    const invDsRef =
      typeof rawInv.dataset === 'string' && rawInv.dataset.trim()
        ? rawInv.dataset.trim()
        : typeof rawInv.datasetId === 'string' && rawInv.datasetId.trim()
          ? rawInv.datasetId.trim()
          : topDatasetRef;
    if (invDsRef) {
      resolvedInvocationCtx = resolveCatalogDatasetBinding(snapshot, {
        datasetRef: invDsRef,
        versionId: typeof rawInv.versionId === 'string' ? rawInv.versionId : undefined,
        representationId:
          typeof rawInv.representationId === 'string' ? rawInv.representationId : undefined,
        releaseId: typeof rawInv.releaseId === 'string' ? rawInv.releaseId : defaultReleaseId,
      });
    }
  }

  const {
    dataset: _omitDataset,
    datasetId: _omitDatasetId,
    versionId: _omitVer,
    representationId: _omitRep,
    releaseId: _omitRel,
    relationshipId: _omitRelId,
    recipe: _omitRecipe,
    recipeId: _omitRecipeId,
    when: _omitWhen,
    parameters: _omitParams,
    columns: _omitCols,
    limit: _omitLim,
    ...rest
  } = args;
  return {
    ...(rest as any),
    catalogId,
    catalogSha256:
      typeof args.catalogSha256 === 'string' && args.catalogSha256
        ? args.catalogSha256
        : snapshot.identity.catalogSha256,
    action: actionObj as any,
    row: rowInput as any,
    ...(resolvedInvocationCtx !== undefined ? { context: resolvedInvocationCtx as any } : {}),
  };
}

export const MCP_SEARCH_TOOLS = [
  {
    name: 'catalog_search',
    description:
      'Execute BM25 / exact-phrase / identifier / hybrid full-text search via SereneDB (spicyengine), returning ranked snippets and disclosed compound-key record locators.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId'],
      properties: {
        catalogId: {
          type: 'string',
          pattern: '\\S',
          description: 'Required Viewer registration ID or canonical catalog ID.',
        },
        dataset: { type: 'string' },
        query: { type: 'string' },
        identifier: { type: ['string', 'null'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        page: { type: 'integer', minimum: 1 },
        sort: { type: 'string' },
        must: { type: 'array', items: { type: 'string' } },
        matching: { type: 'string', enum: ['all', 'any'] },
        date_from: { type: ['string', 'null'] },
        date_to: { type: ['string', 'null'] },
        date_field: { type: 'string' },
        filters: { type: 'object' },
        configVersion: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_facets',
    description:
      'Compute faceted value distributions for a SereneDB full-text search query across disclosed catalog fields.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId'],
      properties: {
        catalogId: {
          type: 'string',
          pattern: '\\S',
          description: 'Required Viewer registration ID or canonical catalog ID.',
        },
        dataset: { type: 'string' },
        query: { type: 'string' },
        identifier: { type: ['string', 'null'] },
        must: { type: 'array', items: { type: 'string' } },
        matching: { type: 'string', enum: ['all', 'any'] },
        date_from: { type: ['string', 'null'] },
        date_to: { type: ['string', 'null'] },
        date_field: { type: 'string' },
        filters: { type: 'object' },
        field: { type: 'string' },
        prefix: { type: 'string' },
        after: { type: ['string', 'null'] },
        include_values: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        configVersion: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  },
] as const;

export function createCatalogMcpServer(deps: McpDeps): Server {
  const server = new Server(
    { name: 'ddk-catalog-mcp', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  const activeTools = deps.searchEngine?.isConfigured()
    ? [...MCP_TOOLS, ...MCP_SEARCH_TOOLS]
    : MCP_TOOLS;

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: activeTools.map((tool) => ({ ...tool })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = (
      request.params.arguments && typeof request.params.arguments === 'object'
        ? request.params.arguments
        : {}
    ) as Record<string, unknown>;

    try {
      let toolOutput: unknown;
      if (toolName === 'catalog_browse') {
        if (typeof args.catalogId === 'string' && args.catalogId.length > 0) {
          const { snapshot: resolvedSnap } = await resolveCatalogSnapshot(deps, args.catalogId);
          const snapshot = resolvedSnap ?? (await deps.store.snapshot(args.catalogId));
          const catalog = snapshot.catalog;
          const isPublic = catalog.audience === 'public';
          toolOutput = {
            catalogId: snapshot.id,
            audience: catalog.audience,
            catalogSha256: snapshot.identity.catalogSha256,
            lockSha256: snapshot.identity.lockSha256,
            datasets: catalog.datasets
              .filter((d) => (d as Record<string, unknown>).disclosure !== 'withheld')
              .map((d) => ({
                id: d.id,
                alias: d.alias,
                disclosedColumns: [...(disclosedDatasetColumns(snapshot, d.id) ?? [])],
              })),
            versions: catalog.versions.map((v) => ({
              id: v.id,
              dataset: v.dataset,
              retention: v.retention,
              withheld: v.referenceDisclosure === 'withheld' || !v.reference,
            })),
            representations: catalog.representations.map((r) => {
              const ver = catalog.versions.find((v) => v.id === r.version);
              const withheld = !ver || ver.referenceDisclosure === 'withheld';
              const isRemote =
                typeof r.location === 'string' &&
                (r.location.startsWith('http://') || r.location.startsWith('https://'));
              return {
                id: r.id,
                version: r.version,
                kind: r.kind,
                availability: r.availability,
                mediaType: r.mediaType,
                ...(!withheld && (!isPublic || isRemote) && r.location
                  ? { location: r.location }
                  : {}),
              };
            }),
            recipes: catalog.recipes.map((rec) => ({
              id: rec.id,
              ...(rec.title ? { title: rec.title } : {}),
              inputs: rec.inputs,
              dialect: rec.dialect,
            })),
            sourceGaps:
              snapshot.sourceGaps ??
              catalog.sourceGaps ??
              (catalog.extensions?.['urn:ddk:source-gaps'] as any) ??
              [],
            availabilitySummaries:
              snapshot.availabilitySummaries ??
              catalog.availabilitySummaries ??
              (catalog.extensions?.['urn:ddk:availability'] as any) ??
              {},
          };
        } else {
          toolOutput = { catalogs: await deps.store.list() };
        }
      } else if (toolName === 'catalog_read') {
        const readReq = await resolveReadArguments(args, deps);
        toolOutput = await deps.access.read(readReq);
      } else if (toolName === 'catalog_query') {
        const resolved = await resolveQueryArguments(args, deps);
        if (resolved.mode === 'sql') {
          toolOutput = await deps.access.sql(resolved.req);
        } else {
          toolOutput = await deps.access.query(resolved.req);
        }
      } else if (toolName === 'catalog_row_action') {
        if (!deps.access.rowAction) {
          throw new ViewerError(
            'action_unavailable',
            'This server does not have rowAction support configured.',
            501,
          );
        }
        const actionReq = await resolveRowActionArguments(args, deps);
        toolOutput = await deps.access.rowAction(actionReq);
      } else if (toolName === 'catalog_ontology') {
        if (args.concept !== undefined && typeof args.concept !== 'string') {
          throw new ViewerError('invalid_request', "catalog_ontology 'concept' must be a string.", 400);
        }
        if (args.catalogId !== undefined && typeof args.catalogId !== 'string') {
          throw new ViewerError(
            'invalid_request',
            "catalog_ontology 'catalogId' must be a string.",
            400,
          );
        }
        if (
          args.kind !== undefined &&
          args.kind !== 'identifier' &&
          args.kind !== 'attribute'
        ) {
          throw new ViewerError(
            'invalid_request',
            "catalog_ontology 'kind' must be 'identifier' or 'attribute'.",
            400,
          );
        }
        if (args.sharedOnly !== undefined && typeof args.sharedOnly !== 'boolean') {
          throw new ViewerError(
            'invalid_request',
            "catalog_ontology 'sharedOnly' must be a boolean.",
            400,
          );
        }
        const conceptArg =
          typeof args.concept === 'string' ? args.concept.trim() || undefined : undefined;
        const catalogArg =
          typeof args.catalogId === 'string' ? args.catalogId.trim() || undefined : undefined;
        const kindArg =
          args.kind === 'identifier' || args.kind === 'attribute' ? args.kind : undefined;
        const sharedOnly = args.sharedOnly === true;

        const { allFailed, result, unavailable } = await loadCrossStackOntologyData(deps.store, {
          concept: conceptArg,
          catalogId: catalogArg,
          kind: kindArg,
          sharedOnly,
        }, { signal: deps.signal });
        const structuredContent = { status: allFailed ? 'unavailable' : 'ok', ...result, unavailable };
        const response = {
          content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
        if (Buffer.byteLength(JSON.stringify(response)) <= LIMITS.resultBytes) return response;

        const query = new URLSearchParams();
        if (conceptArg) query.set('concept', conceptArg);
        if (catalogArg) query.set('catalogId', catalogArg);
        if (kindArg) query.set('kind', kindArg);
        if (args.sharedOnly !== undefined) query.set('sharedOnly', String(sharedOnly));
        const path = '/api/ontology' + (query.size ? '?' + query : '');
        const link = deps.requestUrl ? new URL(path, deps.requestUrl).href : path;
        response.content[0]!.text = `Full ontology in structuredContent. Text clients can use:\n${link}`;
        return resultBudget(response);
      } else if (toolName === 'catalog_search') {
        if (!deps.searchEngine?.isConfigured()) {
          throw new ViewerError(
            'search_unavailable',
            'SereneDB search is not configured on this instance.',
            503,
          );
        }
        const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId.trim() : '';
        if (!rawCatalogId) {
          throw new ViewerError(
            'invalid_search_request',
            'catalogId is required for catalog_search.',
            400,
          );
        }
        const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
        const targetSnap = resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId));
        toolOutput = await deps.searchEngine.search(args as SereneDbSearchRequestInput, {
          snapshot: targetSnap,
          audience: targetSnap.audience,
        });
      } else if (toolName === 'catalog_facets') {
        if (!deps.searchEngine?.isConfigured()) {
          throw new ViewerError(
            'search_unavailable',
            'SereneDB search is not configured on this instance.',
            503,
          );
        }
        const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId.trim() : '';
        if (!rawCatalogId) {
          throw new ViewerError(
            'invalid_search_request',
            'catalogId is required for catalog_facets.',
            400,
          );
        }
        const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
        const targetSnap = resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId));
        toolOutput = await deps.searchEngine.facets(args as SereneDbSearchRequestInput, {
          snapshot: targetSnap,
          audience: targetSnap.audience,
        });
      } else {
        throw rpcError(ErrorCode.MethodNotFound, `Unknown MCP tool: ${String(toolName)}`);
      }

      const structured =
        toolOutput && typeof (toolOutput as any).toJSON === 'function'
          ? ((toolOutput as any).toJSON() as Record<string, unknown>)
          : (toolOutput as Record<string, unknown>);

      const result = {
        content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
      return result;
    } catch (error) {
      if (isHttpErrorLike(error)) {
        throw rpcError(-32000, error.message, {
          viewerCode: error.code,
          status: error.status,
        });
      }
      if (error && typeof error === 'object' && typeof (error as any).code === 'number') {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw rpcError(-32000, message);
    }
  });

  return server;
}

class StatelessOneShotTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private resolveReply?: (msg: JSONRPCMessage) => void;
  readonly replyPromise: Promise<JSONRPCMessage>;

  constructor() {
    this.replyPromise = new Promise<JSONRPCMessage>((resolve) => {
      this.resolveReply = resolve;
    });
  }

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    this.resolveReply?.(message);
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

export async function handleMcpRequest(
  payload: unknown,
  deps: McpDeps,
): Promise<Record<string, unknown>> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: ErrorCode.InvalidRequest, message: 'Invalid JSON-RPC request' },
    };
  }
  const req = payload as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  const reqId = (req.id ?? null) as string | number | null;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: reqId,
      error: { code: ErrorCode.InvalidRequest, message: 'Invalid JSON-RPC 2.0 envelope' },
    };
  }

  const server = createCatalogMcpServer(deps);
  const transport = new StatelessOneShotTransport();
  await server.connect(transport);

  try {
    if (!hasId) {
      transport.onmessage?.(req as unknown as JSONRPCMessage);
      return { jsonrpc: '2.0', id: null, result: {} };
    }

    let normalizedMessage: Record<string, unknown> = req;
    if (req.method === 'initialize') {
      const rawParams =
        req.params && typeof req.params === 'object' && !Array.isArray(req.params)
          ? (req.params as Record<string, unknown>)
          : {};
      normalizedMessage = {
        ...req,
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'ddk-mcp-client', version: '0.1.0' },
          ...rawParams,
        },
      };
    }

    transport.onmessage?.(normalizedMessage as unknown as JSONRPCMessage);
    const response = await transport.replyPromise;
    return response as unknown as Record<string, unknown>;
  } finally {
    await server.close();
  }
}

export const POST: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    const container = await resolveRequestContainer(locals);
    return json(
      await handleMcpRequest(await body(request), {
        access: container.catalogService as unknown as McpDeps['access'],
        store: container.catalogService,
        searchEngine: container.searchEngine,
        signal: request.signal,
        requestUrl: request.url,
      }),
    );
  });
