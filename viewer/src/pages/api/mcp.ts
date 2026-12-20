import { federationForList, federationForSnapshot } from '../../../deployments/spicygov';
import { discoverRecordLinks } from '../../server/record-links';
import { catalogRouteMetadata, withSearchReadFallback } from '../../server/catalog-routes';
import { findDatasetByAliasOrId, resolveCatalogDatasetBinding } from '../../server/read-binding';
import { isBinaryField } from '../../domain/exact';
import { SUPPORTED_PARAMETER_TYPES } from '../../domain/row-actions';
import { datasetBriefSummary, excerptText, extractLookupKeys, extractReadPresets } from '../../domain/read-presets';
import { publisherMetadata } from '../../features/publisher-metadata';
import { datasetLayer, normalizeDatasetRef } from '../../lib/dataset-layer';
import { buildCatalogSeriesIndex } from '../../lib/dataset-series';
import { createNoEvalJsonSchemaValidator } from '../../lib/json-schema';
export { resolveCatalogDatasetBinding } from '../../server/read-binding';
import type { APIRoute } from 'astro';
import { Server } from '@modelcontextprotocol/sdk/server';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import type { CatalogRecipe, CatalogSnapshot, ExactBinding } from '../../domain/types';
import type { CatalogAccess } from '../../server/access';
import { disclosedDatasetColumns } from '../../server/read-disclosure';
import type { CatalogStore } from '../../server/catalog-store';
import { resolveRequestContainer, resolveSearchConfigured } from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type { CatalogServicePort, SearchEnginePort, SereneDbSearchRequestInput } from '../../server/ports';
import { MAX_FEDERATED_COLLECTIONS } from '../../server/serenedb-policy';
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
  store: Pick<CatalogStore, 'list' | 'snapshot'> &
    Partial<Pick<CatalogServicePort, 'verifiedCatalogId' | 'ontologySlices'>>;
  searchEngine?: SearchEnginePort;
  signal?: AbortSignal;
  requestUrl?: string;
}

export const MCP_TOOLS = [
  {
    name: 'catalog_browse',
    description:
      'List registered catalogs or inspect disclosed datasets (with scope descriptions, limitations, lookup keys, and columns), versions, representations, and recipes for a catalogId. Pass optional dataset (alias/ID) or query to narrow large catalogs and include full usage guidance and starter readPresets. For one dataset, recordLinks lists forward and reverse equality links. Follow federation.url when present for pinned catalogs, a downloadable record graph and DuckDB examples.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        catalogId: { type: 'string' },
        dataset: { type: 'string' },
        query: { type: 'string' },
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
      'Execute a version-scoped typed compound-key row action (inspect_row, follow_relationship, related_rows recipe, or RowActionDefinition object) on a record, supporting dataset aliases and active release auto-resolution. For follow_relationship, pass the relationshipId, direction, targetCatalogId and targetCatalogSha256 from catalog_browse recordLinks.links, and the starting row.',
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
        direction: { type: 'string', enum: ['forward', 'reverse'] },
        targetCatalogId: { type: 'string' },
        targetCatalogSha256: { type: 'string' },
        recipe: { type: 'string' },
        recipeId: { type: 'string' },
        row: { type: 'object' },
        parameters: { type: 'object' },
        columns: { type: 'array', items: { type: 'string' } },
        when: { type: 'object' },
        context: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: {
          type: 'string',
          description: 'Continue a followed relationship: the cursor from its last page, with the same arguments and row.',
        },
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
        concepts: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64 },
        catalogId: { type: 'string' },
        kind: { type: 'string', enum: ['identifier', 'attribute'] },
        sharedOnly: { type: 'boolean' },
        view: { type: 'string', enum: ['index'] },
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

const failedCanonicalProbes = new WeakMap<object, Map<string, number>>();
let failedProbeClock = 0;

function recordFailedCanonicalProbe(store: object, id: string): void {
  let map = failedCanonicalProbes.get(store);
  if (!map) {
    map = new Map<string, number>();
    failedCanonicalProbes.set(store, map);
  }
  if (!map.has(id) && map.size >= LIMITS.files) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.delete(id);
  map.set(id, ++failedProbeClock);
}

function clearFailedCanonicalProbe(store: object, id: string): void {
  failedCanonicalProbes.get(store)?.delete(id);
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
        const failedMap = failedCanonicalProbes.get(deps.store);
        const prioritizedUnhinted = failedMap && failedMap.size > 0
          ? [...unhinted].sort((a, b) => (failedMap.get(a.id) ?? 0) - (failedMap.get(b.id) ?? 0))
          : unhinted;
        const cold = prioritizedUnhinted.slice(0, LIMITS.catalogs);
        let failedProbe = false;
        for (const candidates of [hints, cold]) {
          for (let i = 0; i < candidates.length; i += LIMITS.parsedCatalogs) {
            const batch = candidates.slice(i, i + LIMITS.parsedCatalogs);
            const matches = await beforeDeadline(() => Promise.allSettled(
              batch.map(({ id }) => deps.store.snapshot(id, signal)),
            ));
            for (let j = 0; j < matches.length; j++) {
              const result = matches[j]!;
              const entryId = batch[j]!.id;
              if (result.status === 'fulfilled') {
                clearFailedCanonicalProbe(deps.store, entryId);
              } else {
                failedProbe = true;
                recordFailedCanonicalProbe(deps.store, entryId);
              }
            }
            const match = matches.find((result) => result.status === 'fulfilled' && result.value?.catalog?.id === rawCatalogId);
            if (match?.status === 'fulfilled') return { catalogId: match.value.id, snapshot: match.value };
          }
        }
        if (prioritizedUnhinted.length > cold.length)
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
    const paramNames = rawKind === 'follow_relationship' ? [] : keyFields.length > 0 ? keyFields : Object.keys(rowInput);
    const dsDef = matchedDs ? (snapshot.definitions?.[matchedDs.alias] as any) : undefined;
    const propTypes = new Map<string, string>();
    if (Array.isArray(dsDef?.properties)) {
      for (const p of dsDef.properties) {
        if (p && typeof p.name === 'string') {
          propTypes.set(p.name, isBinaryField(p) ? 'binary' : p.logicalType);
        }
      }
    }
    const parameters = paramNames.map((name) => {
      const defType = propTypes.get(name);
      const val = rowInput[name];
      const inferred =
        defType && (SUPPORTED_PARAMETER_TYPES as readonly string[]).includes(defType)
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
      'Execute BM25 / exact-phrase / identifier / hybrid / cross-catalog RRF full-text search via SereneDB (spicyengine), returning ranked snippets and disclosed compound-key record locators. Make one request per question. Pass the named collection IDs together when the question specifies sources. Leave collections unset for broad or ambiguous questions. Return separate lists only when requested. The first page defaults to five hits.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        catalogId: {
          type: 'string',
          pattern: '\\S',
          description: 'Viewer registration ID or canonical catalog ID (supply either catalogId or catalogIds, not both).',
        },
        catalogIds: {
          oneOf: [
            { const: 'all' },
            { type: 'array', items: { type: 'string', pattern: '\\S' }, minItems: 1, maxItems: MAX_FEDERATED_COLLECTIONS },
          ],
          description: `Cross-catalog search scope: "all" or 1 to ${MAX_FEDERATED_COLLECTIONS} catalog IDs (mutually exclusive with catalogId).`,
        },
        collection: { type: 'string', description: 'One mounted search collection ID.' },
        collections: { oneOf: [{ const: 'all' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_FEDERATED_COLLECTIONS, uniqueItems: true }] },
        resultMode: { type: 'string', enum: ['ranked', 'by_collection'], description: 'Use by_collection only for explicitly requested separate lists.' },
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
        filters_all: {
          type: 'object',
          description: 'Facet filter map requiring every listed value to match (AND semantics), e.g. cited_reference.',
        },
        citation_roles: {
          type: 'array',
          items: { type: 'string', enum: ['defining', 'value', 'amending', 'guard'] },
          minItems: 1,
          maxItems: 4,
          description: 'Optional semantic citation roles to prioritize when filtering by cited_reference.',
        },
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

const textEncoder = new TextEncoder();
const utf8ByteLength = (text: string): number => textEncoder.encode(text).byteLength;
const noEvalJsonSchemaValidator = createNoEvalJsonSchemaValidator();

function activeToolsForDeps(deps: Pick<McpDeps, 'searchEngine'>) {
  return deps.searchEngine?.isConfigured()
    ? [...MCP_TOOLS, ...MCP_SEARCH_TOOLS]
    : MCP_TOOLS;
}

export function createCatalogMcpServer(deps: McpDeps): Server {
  const server = new Server(
    { name: 'ddk-catalog-mcp', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      jsonSchemaValidator: noEvalJsonSchemaValidator,
    },
  );

  const activeTools = activeToolsForDeps(deps);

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
          const datasetFilter = typeof args.dataset === 'string' && args.dataset.trim() ? args.dataset.trim() : undefined;
          const queryFilter = typeof args.query === 'string' && args.query.trim() ? args.query.trim().toLowerCase() : undefined;
          const isWithheldDataset = (d: (typeof catalog.datasets)[number]) =>
            (d as Record<string, unknown>).disclosure === 'withheld';
          const visibleDatasets = catalog.datasets.filter((d) => !isWithheldDataset(d));
          const seriesIndex = buildCatalogSeriesIndex(catalog);
          const allByExactRef = new Map<string, (typeof catalog.datasets)[number]>();
          const allByNormRef = new Map<string, (typeof catalog.datasets)[number]>();
          for (const d of catalog.datasets) {
            allByExactRef.set(d.alias, d);
            allByExactRef.set(d.id, d);
            allByNormRef.set(normalizeDatasetRef(d.alias), d);
            allByNormRef.set(normalizeDatasetRef(d.id), d);
          }
          const resolveVisiblePortDataset = (rawRef: string) => {
            const exact = allByExactRef.get(rawRef);
            if (exact) return isWithheldDataset(exact) ? undefined : { dataset: exact, ref: rawRef };
            const target = normalizeDatasetRef(rawRef);
            if (!target) return undefined;
            const norm = allByNormRef.get(target);
            if (norm) return isWithheldDataset(norm) ? undefined : { dataset: norm, ref: norm.alias };
            const suffixMatches = catalog.datasets.filter(
              (d) => d.alias.includes('/') && d.alias.endsWith(`/${target}`),
            );
            if (suffixMatches.length === 1 && !isWithheldDataset(suffixMatches[0]!)) {
              return { dataset: suffixMatches[0]!, ref: suffixMatches[0]!.alias };
            }
            return undefined;
          };
          type DisclosedProductSummary = {
            alias: string;
            id: string;
            name?: string;
            version?: string;
            description?: string;
            datasets: string[];
          };
          const disclosedProducts: Array<{ summary: DisclosedProductSummary; datasetIds: Set<string> }> = [];
          const productsByDatasetId = new Map<string, Array<{ id: string; alias: string; name?: string }>>();
          for (const prod of catalog.products ?? []) {
            if (!prod || typeof prod !== 'object' || prod.disclosure === 'withheld') continue;
            const rawAlias = typeof prod.alias === 'string' ? prod.alias.trim() : '';
            const rawId = typeof prod.id === 'string' ? prod.id.trim() : '';
            if (!rawAlias || !rawId) continue;
            const ports = Array.isArray(prod.ports) ? prod.ports : [];
            const matchedDatasetIds = new Set<string>();
            const datasetRefs = new Set<string>();
            for (const port of ports) {
              if (!port || typeof port !== 'object' || typeof port.dataset !== 'string') continue;
              const resolved = resolveVisiblePortDataset(port.dataset);
              if (!resolved) continue;
              matchedDatasetIds.add(resolved.dataset.id);
              datasetRefs.add(resolved.ref);
            }
            if (datasetRefs.size === 0) continue;
            const name = typeof prod.name === 'string' && prod.name.trim() ? prod.name : undefined;
            const version = typeof prod.version === 'string' && prod.version.trim() ? prod.version : undefined;
            const rawDesc = prod.description;
            const prodDesc =
              typeof rawDesc === 'string'
                ? rawDesc
                : rawDesc && typeof rawDesc === 'object' && typeof rawDesc.purpose === 'string'
                  ? rawDesc.purpose
                  : undefined;
            const description = typeof prodDesc === 'string' && prodDesc.trim() ? prodDesc : undefined;
            disclosedProducts.push({
              datasetIds: matchedDatasetIds,
              summary: {
                alias: rawAlias,
                id: rawId,
                ...(name ? { name } : {}),
                ...(version ? { version } : {}),
                ...(description ? { description } : {}),
                datasets: [...datasetRefs].sort(),
              },
            });
            const dsProductBadge = { id: rawId, alias: rawAlias, ...(name ? { name } : {}) };
            for (const dsId of matchedDatasetIds) {
              const list = productsByDatasetId.get(dsId);
              if (list) list.push(dsProductBadge);
              else productsByDatasetId.set(dsId, [dsProductBadge]);
            }
          }
          let selectedDatasets = visibleDatasets;
          if (datasetFilter) {
            const matched = findDatasetByAliasOrId(snapshot, datasetFilter);
            if (!matched || isWithheldDataset(matched)) {
              throw new ViewerError('not_found', `Dataset '${datasetFilter}' was not found in catalog '${snapshot.id}'.`, 404);
            }
            selectedDatasets = [matched];
          } else if (queryFilter) {
            selectedDatasets = visibleDatasets.filter((d) => {
              const intro = datasetBriefSummary(snapshot, d);
              const dsLayer = datasetLayer(snapshot, d);
              const dsProducts = productsByDatasetId.get(d.id) ?? [];
              const dsSeries = seriesIndex.seriesRefFor(d);
              const haystack = [
                d.alias,
                d.id,
                d.title,
                dsLayer,
                d.role,
                ...dsProducts.flatMap((p) => [p.alias, p.name]),
                dsSeries?.id,
                dsSeries?.title,
                intro.purpose,
                intro.limitations,
                intro.rowMeaning,
                ...(disclosedDatasetColumns(snapshot, d.id) ?? []),
              ]
                .filter((part): part is string => typeof part === 'string' && part.length > 0)
                .join(' ')
                .toLowerCase();
              return haystack.includes(queryFilter);
            });
          }
          const singleDataset = Boolean(datasetFilter) && selectedDatasets.length === 1;
          const selectedAliases = new Set(selectedDatasets.map((d) => d.alias));
          const selectedIds = new Set(selectedDatasets.map((d) => d.id));
          const filteredVersions = (datasetFilter || queryFilter)
            ? catalog.versions.filter((v) => selectedAliases.has(v.dataset) || selectedIds.has(v.dataset))
            : catalog.versions;
          const filteredVersionIds = new Set(filteredVersions.map((v) => v.id));
          const filteredRepresentations = (datasetFilter || queryFilter)
            ? catalog.representations.filter((r) => filteredVersionIds.has(r.version))
            : catalog.representations;
          const filteredRecipes = (datasetFilter || queryFilter)
            ? catalog.recipes.filter((rec) =>
                Object.values(rec.inputs ?? {}).some((inp) => {
                  const ref = typeof inp === 'string' ? inp : inp?.dataset;
                  return typeof ref === 'string' && (selectedAliases.has(ref) || selectedIds.has(ref));
                }),
              )
            : catalog.recipes;
          const describeDataset = (d: (typeof catalog.datasets)[number]) => {
            const intro = datasetBriefSummary(snapshot, d);
            const rawDesc = intro.purpose ?? d.description;
            const description = singleDataset ? rawDesc : excerptText(rawDesc, 160);
            const limitations = singleDataset ? intro.limitations : excerptText(intro.limitations, 180);
            const lookupKeys = extractLookupKeys(snapshot, d).map((k) => ({
              fields: k.fields,
              cardinality: k.cardinality,
              ...(k.meaning ? { meaning: singleDataset ? k.meaning : excerptText(k.meaning, 140) } : {}),
            }));
            const pubMeta =
              snapshot.catalog.project && snapshot.catalog.extensions
                ? publisherMetadata(snapshot).datasets.get(d.id)
                : undefined;
            const publishers = pubMeta?.publishers?.length ? pubMeta.publishers : undefined;
            const terms = pubMeta?.terms?.length ? pubMeta.terms : undefined;
            const cautions = pubMeta?.cautions?.length
              ? pubMeta.cautions.map((c) => ({
                  summary: c.summary,
                  ...(singleDataset && c.details ? { details: c.details } : {}),
                }))
              : undefined;
            const citation = singleDataset ? pubMeta?.citation : undefined;
            const layer = datasetLayer(snapshot, d);
            const products = productsByDatasetId.get(d.id) ?? [];
            const series = seriesIndex.seriesRefFor(d);
            return {
              id: d.id,
              alias: d.alias,
              ...(d.title && d.title !== d.alias ? { title: d.title } : {}),
              layer,
              ...(d.role ? { role: d.role } : {}),
              ...(products.length > 0 ? { products } : {}),
              ...(series ? { series } : {}),
              ...(description ? { description } : {}),
              ...(singleDataset && intro.usage ? { usage: intro.usage } : {}),
              ...(limitations ? { limitations } : {}),
              ...(singleDataset && intro.rowMeaning ? { rowMeaning: intro.rowMeaning } : {}),
              ...(publishers ? { publishers } : {}),
              ...(terms ? { terms } : {}),
              ...(cautions ? { cautions } : {}),
              ...(citation ? { citation } : {}),
              ...(lookupKeys.length > 0 ? { lookupKeys } : {}),
              disclosedColumns: [...(disclosedDatasetColumns(snapshot, d.id) ?? [])],
            };
          };
          const filteredProducts = (datasetFilter || queryFilter)
            ? disclosedProducts
                .filter((entry) => [...entry.datasetIds].some((id) => selectedIds.has(id)))
                .map((entry) => entry.summary)
            : disclosedProducts.map((entry) => entry.summary);
          const filteredSeries = seriesIndex.filterDeclaredSeries(selectedDatasets);
          const singleReadPresets = singleDataset
            ? extractReadPresets(snapshot, selectedDatasets[0]!)
            : [];
          toolOutput = {
            catalogId: snapshot.id,
            federation: federationForSnapshot(snapshot),
            audience: catalog.audience,
            ...catalogRouteMetadata(snapshot),
            releases: catalog.releases ?? [],
            selections: catalog.selections ?? [],
            catalogSha256: snapshot.identity.catalogSha256,
            lockSha256: snapshot.identity.lockSha256,
            ...(filteredProducts.length > 0 ? { products: filteredProducts } : {}),
            ...(filteredSeries.length > 0 ? { series: filteredSeries } : {}),
            datasets: selectedDatasets.map(describeDataset),
            ...(singleDataset && deps.access.rowAction ? {
              recordLinks: await discoverRecordLinks(deps.store, snapshot, selectedDatasets[0]!.id, undefined, deps.signal),
            } : {}),
            ...(singleReadPresets.length > 0 ? { readPresets: singleReadPresets } : {}),
            versions: filteredVersions.map((v) => ({
              id: v.id,
              dataset: v.dataset,
              retention: v.retention,
              withheld: v.referenceDisclosure === 'withheld' || !v.reference,
            })),
            representations: filteredRepresentations.map((r) => {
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
            recipes: filteredRecipes.map((rec) => ({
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
          const catalogs = await deps.store.list();
          toolOutput = { catalogs, federation: federationForList(catalogs.catalogs) };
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
        if (args.concept !== undefined && (typeof args.concept !== 'string' || args.concept.length > 2048)) {
          throw new ViewerError(
            'invalid_request',
            "catalog_ontology 'concept' must be a string of at most 2048 characters.",
            400,
          );
        }
        if (args.catalogId !== undefined && (typeof args.catalogId !== 'string' || args.catalogId.length > 2048)) {
          throw new ViewerError(
            'invalid_request',
            "catalog_ontology 'catalogId' must be a string of at most 2048 characters.",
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
        if (args.view !== undefined && args.view !== 'index') {
          throw new ViewerError(
            'invalid_request',
            "catalog_ontology 'view' must be 'index'.",
            400,
          );
        }
        let conceptsArg: string[] | undefined;
        if (args.concepts !== undefined) {
          if (
            !Array.isArray(args.concepts) ||
            args.concepts.length < 1 ||
            args.concepts.length > 64 ||
            !args.concepts.every(
              (u) => typeof u === 'string' && u.trim().length > 0 && u.trim().length <= 2048,
            )
          ) {
            throw new ViewerError(
              'invalid_request',
              "catalog_ontology 'concepts' must be an array of 1 to 64 non-empty concept URIs (<= 2048 chars each).",
              400,
            );
          }
          conceptsArg = [...new Set(args.concepts.map((u) => u.trim()))];
        }
        const conceptArg =
          typeof args.concept === 'string' ? args.concept.trim() || undefined : undefined;
        const catalogArg =
          typeof args.catalogId === 'string' ? args.catalogId.trim() || undefined : undefined;
        const kindArg =
          args.kind === 'identifier' || args.kind === 'attribute' ? args.kind : undefined;
        const sharedOnly = args.sharedOnly === true;
        const viewArg = args.view === 'index' ? ('index' as const) : undefined;

        const { allFailed, result, unavailable } = await loadCrossStackOntologyData(deps.store, {
          concept: conceptArg,
          concepts: conceptsArg,
          catalogId: catalogArg,
          kind: kindArg,
          sharedOnly,
          view: viewArg,
        }, { signal: deps.signal });
        const structuredContent = { status: allFailed ? 'unavailable' : 'ok', ...result, unavailable };
        const response = {
          content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
        if (utf8ByteLength(JSON.stringify(response)) <= LIMITS.resultBytes) return response;

        const query = new URLSearchParams();
        if (conceptArg) query.set('concept', conceptArg);
        if (conceptsArg) {
          for (const uri of conceptsArg) query.append('concepts', uri);
        }
        if (catalogArg) query.set('catalogId', catalogArg);
        if (kindArg) query.set('kind', kindArg);
        if (args.sharedOnly !== undefined) query.set('sharedOnly', String(sharedOnly));
        if (viewArg) query.set('view', viewArg);
        const path = '/api/ontology' + (query.size ? '?' + query : '');
        const link = deps.requestUrl ? new URL(path, deps.requestUrl).href : path;
        response.content[0]!.text = `Full ontology in structuredContent. Text clients can use:\n${link}`;
        if (utf8ByteLength(JSON.stringify(response)) > LIMITS.resultBytes) {
          throw new ViewerError(
            'result_budget',
            'The ontology response exceeds the MCP result byte budget. Pass view: "index" or narrow with concepts: [...], catalogId, or concept.',
            413,
          );
        }
        return resultBudget(response);
      } else if (toolName === 'catalog_search') {
        if (!deps.searchEngine?.isConfigured()) {
          throw new ViewerError(
            'search_unavailable',
            'SereneDB search is not configured on this instance.',
            503,
          );
        }
        const hasCatalogId = args.catalogId !== undefined;
        const hasCatalogIds = args.catalogIds !== undefined;
        if (hasCatalogId && hasCatalogIds) {
          throw new ViewerError(
            'invalid_search_request',
            'Specify either catalogId or catalogIds, not both.',
            400,
          );
        }
        if (!hasCatalogId && !hasCatalogIds) {
          throw new ViewerError(
            'invalid_search_request',
            'catalog_search requires either catalogId or catalogIds.',
            400,
          );
        }
        if (hasCatalogIds) {
          if (!deps.searchEngine.searchAll) {
            throw new ViewerError('search_error', 'Cross-catalog search is unavailable on this engine.', 501);
          }
          const rawIds = args.catalogIds;
          const snapshots: CatalogSnapshot[] = [];
          const preSkipped: Array<{ catalogId: string; reason: string }> = [];
          let explicitCatalogIds = false;
          if (rawIds === 'all') {
            const listed = await deps.store.list(deps.signal);
            const allListed = Array.isArray(listed) ? listed : listed?.catalogs ?? [];
            const searchable: typeof allListed = [];
            for (const entry of allListed) {
              if (entry?.capabilities?.search === false) {
                preSkipped.push({ catalogId: entry.id, reason: 'search_not_indexed' });
              } else {
                searchable.push(entry);
              }
            }
            const entries = searchable.slice(0, MAX_FEDERATED_COLLECTIONS);
            const settled = await Promise.allSettled(
              entries.map((entry: any) => deps.store.snapshot(entry.id, deps.signal)),
            );
            const busyRetries: string[] = [];
            settled.forEach((res, idx) => {
              const id = entries[idx]!.id;
              if (res.status === 'fulfilled') snapshots.push(res.value);
              else if (isHttpErrorLike(res.reason) && res.reason.code === 'server_busy') busyRetries.push(id);
              else preSkipped.push({ catalogId: id, reason: 'snapshot_unavailable' });
            });
            for (const id of busyRetries) {
              try {
                snapshots.push(await deps.store.snapshot(id, deps.signal));
              } catch {
                preSkipped.push({ catalogId: id, reason: 'snapshot_unavailable' });
              }
            }
            if (snapshots.length === 0) {
              throw new ViewerError(
                entries.length > 0 ? 'catalog_unavailable' : 'search_not_indexed',
                entries.length > 0
                  ? 'No registered catalogs could be loaded for cross-catalog search.'
                  : 'No searchable catalogs are registered.',
                entries.length > 0 ? 503 : 400,
              );
            }
          } else if (Array.isArray(rawIds) && rawIds.length >= 1 && rawIds.length <= MAX_FEDERATED_COLLECTIONS) {
            explicitCatalogIds = true;
            const seen = new Set<string>();
            for (const item of rawIds) {
              if (typeof item !== 'string' || !item.trim()) {
                throw new ViewerError(
                  'invalid_search_request',
                  'Each entry in catalogIds must be a non-empty string.',
                  400,
                );
              }
              const trimmed = item.trim();
              if (seen.has(trimmed)) {
                throw new ViewerError(
                  'invalid_search_request',
                  `Duplicate catalogId '${trimmed}' in catalogIds.`,
                  400,
                );
              }
              seen.add(trimmed);
              const resolved = await resolveCatalogSnapshot(deps, trimmed);
              const snap = resolved.snapshot ?? (await deps.store.snapshot(trimmed, deps.signal));
              snapshots.push(snap);
            }
          } else {
            throw new ViewerError(
              'invalid_search_request',
              `catalogIds must be "all" or an array of 1 to ${MAX_FEDERATED_COLLECTIONS} catalog IDs.`,
              400,
            );
          }
          const searchOut = await deps.searchEngine.searchAll(args as SereneDbSearchRequestInput, {
            snapshots,
            explicitCatalogIds,
            signal: deps.signal,
          });
          toolOutput =
            preSkipped.length > 0
              ? {
                  ...searchOut,
                  skippedCatalogs: [
                    ...preSkipped,
                    ...(Array.isArray(searchOut.skippedCatalogs) ? searchOut.skippedCatalogs : []),
                  ],
                }
              : searchOut;
        } else {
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
          toolOutput = await withSearchReadFallback(targetSnap, args.dataset, () => deps.searchEngine!.search(args as SereneDbSearchRequestInput, {
            snapshot: targetSnap,
            audience: targetSnap.audience,
            signal: deps.signal,
          }));
        }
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
          ...error.data,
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

export const GET: APIRoute = ({ locals }) =>
  withApi(async () => {
    const searchConfigured = await resolveSearchConfigured(locals);
    const activeTools = searchConfigured ? [...MCP_TOOLS, ...MCP_SEARCH_TOOLS] : MCP_TOOLS;
    return json({
      protocol: 'mcp',
      protocolVersion: '2024-11-05',
      transport: 'jsonrpc-http-post',
      endpoint: '/api/mcp',
      serverInfo: { name: 'ddk-catalog-mcp', version: '0.1.0' },
      capabilities: { tools: {} },
      tools: activeTools.map((tool) => ({ ...tool })),
    });
  });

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
