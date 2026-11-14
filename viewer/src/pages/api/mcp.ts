import type { APIRoute } from 'astro';
import { disclosedDatasetColumns, type CatalogAccess } from '../../server/access';
import { ViewerError, type CatalogStore } from '../../server/catalog-store';
import { body, json, withApi } from '../../server/http';
import { access, store } from '../../server/registry';

export interface McpDeps {
  access: Pick<CatalogAccess, 'read' | 'query' | 'sql'> & {
    rowAction?: CatalogAccess['rowAction'];
    sourceGaps?: CatalogAccess['sourceGaps'];
    availabilitySummary?: CatalogAccess['availabilitySummary'];
  };
  store: Pick<CatalogStore, 'list' | 'snapshot'>;
}

export const MCP_TOOLS = [
  {
    name: 'catalog_browse',
    description:
      'List registered catalogs or inspect disclosed datasets, columns, versions, representations, and recipes for a catalogId.',
    inputSchema: {
      type: 'object',
      properties: {
        catalogId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_read',
    description:
      'Read or compound-key point-lookup rows from a disclosed dataset version with column projection, typed filters, deterministic sort, and bound continuation cursor.',
    inputSchema: {
      type: 'object',
      required: ['catalogId', 'datasetId', 'versionId', 'representationId'],
      properties: {
        catalogId: { type: 'string' },
        catalogSha256: { type: 'string' },
        datasetId: { type: 'string' },
        versionId: { type: 'string' },
        representationId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0 },
        cursor: { type: 'string' },
        columns: { type: 'array', items: { type: 'string' } },
        filters: { type: 'array', items: { type: 'object' } },
        sort: { type: 'array', items: { type: 'object' } },
        pointLookup: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_query',
    description:
      'Execute a pinned prepared catalog recipe (recipeId) or bounded read-only SELECT/WITH SQL query over explicitly bound versions.',
    inputSchema: {
      type: 'object',
      required: ['catalogId', 'bindings'],
      properties: {
        catalogId: { type: 'string' },
        catalogSha256: { type: 'string' },
        recipeId: { type: 'string' },
        sql: { type: 'string' },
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
      'Execute a version-scoped typed compound-key row action (recipe, point-lookup, source witness locator, or join explanation) on a record.',
    inputSchema: {
      type: 'object',
      required: ['catalogId', 'action', 'row'],
      properties: {
        catalogId: { type: 'string' },
        catalogSha256: { type: 'string' },
        action: { type: 'object' },
        row: { type: 'object' },
        context: { type: 'object' },
      },
      additionalProperties: false,
    },
  },
] as const;

export async function handleMcpRequest(payload: unknown, deps: McpDeps): Promise<Record<string, unknown>> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC request' },
    };
  }
  const req = payload as Record<string, unknown>;
  const reqId = (req.id ?? null) as string | number | null;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: reqId,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 envelope' },
    };
  }

  try {
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'ddk-catalog-mcp', version: '0.1.0' },
          capabilities: { tools: {} },
        },
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: { tools: MCP_TOOLS },
      };
    }

    if (req.method === 'tools/call') {
      const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<
        string,
        unknown
      >;
      const toolName = params.name;
      const args = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>;

      let toolOutput: unknown;
      if (toolName === 'catalog_browse') {
        if (typeof args.catalogId === 'string' && args.catalogId.length > 0) {
          const snapshot = await deps.store.snapshot(args.catalogId);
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
                disclosedColumns: disclosedDatasetColumns(snapshot, d.id) ?? [],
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
                ...(!withheld && (!isPublic || isRemote) && r.location ? { location: r.location } : {}),
              };
            }),
            recipes: catalog.recipes.map((rec) => ({
              id: rec.id,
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
        toolOutput = await deps.access.read(args as Parameters<CatalogAccess['read']>[0]);
      } else if (toolName === 'catalog_query') {
        if (typeof args.sql === 'string') {
          toolOutput = await deps.access.sql(args as Parameters<CatalogAccess['sql']>[0]);
        } else if (typeof args.recipeId === 'string') {
          toolOutput = await deps.access.query(args as Parameters<CatalogAccess['query']>[0]);
        } else {
          throw new ViewerError(
            'invalid_request',
            'catalog_query requires either sql or recipeId.',
            400,
          );
        }
      } else if (toolName === 'catalog_row_action') {
        if (!deps.access.rowAction) {
          throw new ViewerError(
            'action_unavailable',
            'This server does not have rowAction support configured.',
            501,
          );
        }
        toolOutput = await deps.access.rowAction(args as any);
      } else {
        return {
          jsonrpc: '2.0',
          id: reqId,
          error: { code: -32601, message: `Unknown MCP tool: ${String(toolName)}` },
        };
      }

      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          content: [{ type: 'text', text: JSON.stringify(toolOutput) }],
          structuredContent: toolOutput,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id: reqId,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  } catch (error) {
    if (error instanceof ViewerError) {
      return {
        jsonrpc: '2.0',
        id: reqId,
        error: {
          code: -32000,
          message: error.message,
          data: { viewerCode: error.code, status: error.status },
        },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      jsonrpc: '2.0',
      id: reqId,
      error: { code: -32000, message },
    };
  }
}

export const POST: APIRoute = ({ request }) =>
  withApi(async () => json(await handleMcpRequest(await body(request), { access, store })));
