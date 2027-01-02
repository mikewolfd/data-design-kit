import { datasetRecordAccess } from '../../lib/content';
import { isLinking, linkingUse } from '../../lib/linking';
import { discoverRecordLinks } from '../../server/record-links';
import { catalogRouteMetadata, withSearchReadFallback } from '../../server/catalog-routes';
import {
  findDatasetByAliasOrId,
  inferSqlDatasetBindings,
  maskFunctionFromKeywords,
  resolveCatalogDatasetBinding,
  sqlTableNames,
  stripSqlLiteralsAndComments,
} from '../../server/read-binding';
import { isBinaryField } from '../../domain/exact';
import { SUPPORTED_PARAMETER_TYPES } from '../../domain/row-actions';
import {
  datasetBriefSummary,
  excerptText,
  extractLookupKeys,
  extractReadPresets,
} from '../../domain/read-presets';
import {
  mentionsTerms,
  publisherAttribution,
  publisherMetadata,
} from '../../features/publisher-metadata';
import { publishedList } from '../../lib/catalog-pin';
import { datasetLayer } from '../../lib/dataset-layer';
import { madeBy } from '../../../style-guide/src/data/made';
import { stateValue } from '../../../style-guide/src/data/places';
import { snapshotWhenFree } from '../../server/screens';
import { lookouts, lookoutSql } from '../../lib/screens/subjects';
import { tablesWithPerson } from '../../server/people';
import { search, type Match } from '../../../style-guide/src/data/search';
import { stateColumnsOf } from '../../lib/screens/compact';
import { columnNotes, connectedGuide, markWords, rowPages } from '../../lib/screens/assistant';
import { countedIn, countedText, countNotes, countWords } from '../../lib/screens/counts';
import { datasetView } from '../../lib/screens/dataset-view';
import { rowHref, whereOf } from '../../lib/screens/follow';
import { screenHref } from '../../lib/screens/links';
import { tablesFor } from '../../lib/screens/tables-for';
import { plainTitle } from '../../lib/screens/names';
import { factsText } from '../../lib/screens/facts';
import { plainValue, type Row } from '../../lib/screens/rows';
import { answerPages, tablesOf } from '../../server/answer-page';
import { buildCatalogProductIndex, isWithheldDataset } from '../../lib/dataset-products';
import { buildCatalogSeriesIndex } from '../../lib/dataset-series';
import { createNoEvalJsonSchemaValidator, validateJsonSchema } from '../../lib/json-schema';
import {
  graphAnalytics,
  normalizeAnalyticsFloatFields,
  validAnalytics,
} from '../../lib/graph-analytics';
import {
  hasRefusedVisibilityRankFilter,
  isNonPublicAudience,
  isValidDateIntervals,
  isValidMinCellCount,
  isValidNumericHistograms,
  isValidPassagesBody,
  isValidSafeRegex,
  isValidTypoMode,
  isWithinJsonByteCap,
  normalizeNumericHistogramFloats,
  PASSAGE_LIMITS,
  SEARCH_QUERY_BYTES_CAP,
} from '../../lib/search-params';
import {
  graphClocks,
  validGraphClocks,
  validEdgeTypeLimit,
  fsgxPolicySchema,
  graphEdgeIdsSchema,
  isFsgxPolicy,
} from '../../lib/graph-policy';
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
import { disclosedDatasetColumns, withheldDatasetColumns } from '../../server/read-disclosure';
import type { CatalogStore } from '../../server/catalog-store';
import {
  resolveExactResolveConfigured,
  resolveGraphConfigured,
  resolveRequestContainer,
  resolveSearchConfigured,
} from '../../server/container';
import { body, json, withApi } from '../../server/http';
import type {
  CatalogServicePort,
  ExactResolvePort,
  ExactResolveRequestInput,
  GraphNeighborsRequestInput,
  GraphPathsRequestInput,
  GraphQueryPort,
  PassagesSearchRequestInput,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from '../../server/ports';
import { MAX_FEDERATED_COLLECTIONS } from '../../server/serenedb-policy';
import {
  fail,
  isHttpErrorLike,
  FILTER_OPS,
  ViewerError,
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
  store: Pick<CatalogStore, 'snapshot'> &
    Pick<CatalogServicePort, 'list'> &
    Partial<
      Pick<
        CatalogServicePort,
        | 'verifiedCatalogId'
        | 'ontologySlices'
        | 'isFederated'
        | 'hasRowSearch'
        | 'picks'
        | 'hasExactKeyIndex'
        | 'hasGraphIndex'
      >
    >;
  searchEngine?: SearchEnginePort;
  rowSearch?: SearchEnginePort;
  exactResolve?: ExactResolvePort;
  graphQuery?: GraphQueryPort;
  searchConfigured?: boolean;
  exactResolveConfigured?: boolean;
  graphConfigured?: boolean;
  signal?: AbortSignal;
  requestUrl?: string;
}

/** Datasets of a search told in full. */
const mostInFull = 12;
/** Past this, a list of names is cut to the ones asked about. */
const mostListed = 30;
/** Tables named when a word is looked for in every catalog. */
const mostFound = 25;

/**
 * Every tool here only reads. Apps take a tool that doesn't say so for one that changes things: ChatGPT asks
 * the person before each call, and a Codex run with nobody to ask refuses it.
 */
const readsOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const MCP_TOOLS = [
  {
    name: 'catalog_browse',
    annotations: readsOnly,
    description:
      'Find tables: pass query with one or two words and no catalogId to look in every catalog, then dataset with its catalogId for one table’s warnings, links and columnNotes, which say what each column holds: read them before you write SQL. rowsOpen false marks a table that is only described: its rows can’t be read here. With no arguments, list registered catalogs. With a catalogId, inspect disclosed datasets (with scope descriptions, limitations, lookup keys, and columns), versions, representations, and recipes. Pass optional dataset (alias/ID) or query to narrow large catalogs and include full usage guidance and starter readPresets. For one dataset, recordLinks lists forward and reverse equality links. Follow federation.url when present for pinned catalogs, a downloadable record graph and DuckDB examples.',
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
    annotations: readsOnly,
    description: `Read a few rows. To count, total, rank or join, use catalog_query, because reading page by page is slow and can stop early. Read or compound-key point-lookup rows from a disclosed dataset (by dataset alias or datasetId; auto-resolves active version & Parquet representation when omitted) with column projection, typed filters, deterministic sort, and bound continuation cursor. Outcome "incomplete" with rows means the read stopped before every file was checked: more rows may match. total is how many rows match in all. It is left out when they were not all counted: returned is then only the size of this page, so count with catalog_query. rowPages gives, for the first 20 rows in order, the page that shows that row to a person: link to it when you tell someone about the row. ${markWords} whatCountsCount says what each count column counts: say it with the number.`,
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
        filters: {
          type: 'array',
          description:
            'Every filter has to match, such as [{"column":"state","op":"eq","value":"TX"}].',
          items: {
            type: 'object',
            required: ['column', 'op', 'value'],
            properties: {
              column: { type: 'string' },
              op: {
                type: 'string',
                enum: [...FILTER_OPS],
                description:
                  'eq is the whole value, contains is text anywhere in it, in takes a list of values.',
              },
              value: {},
            },
          },
        },
        sort: {
          type: 'array',
          items: {
            type: 'object',
            required: ['column'],
            properties: {
              column: { type: 'string' },
              direction: { type: 'string', enum: ['asc', 'desc'] },
              as: {
                type: 'string',
                enum: ['date', 'number', 'words'],
                description: 'For a column that keeps dates or numbers as text.',
              },
            },
          },
        },
        pointLookup: { oneOf: [{ type: 'boolean' }, { type: 'object' }] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_query',
    annotations: readsOnly,
    description:
      'Count, total, rank, filter and join with DuckDB SQL over whole tables. Execute a pinned prepared catalog recipe (by recipeId or short name, auto-resolving input bindings when omitted) or bounded read-only SELECT/WITH SQL query over bound dataset aliases or versions. A column that holds a list of groups is opened with unnest, and names with a hyphen need double quotes: SELECT vote_id, item."yea-total" FROM votes, unnest(party_totals) AS t(item). After SQL, pagesForPeople leads to where a person can see the answer and check the SQL, and whatCountsCount says what its numbers count: say it with the number.',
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
    annotations: readsOnly,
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
          description:
            'Continue a followed relationship: the cursor from its last page, with the same arguments and row.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_ontology',
    annotations: readsOnly,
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

/**
 * What went wrong, as a result of the call. MCP keeps protocol errors for calls that never reached a tool: an
 * app may keep those from its assistant, which then can't put its question right and try again.
 */
const failed = (error: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ error }) }],
  structuredContent: { error },
  isError: true,
});

function findRecipeByIdOrAlias(snapshot: CatalogSnapshot, ref: string): CatalogRecipe | undefined {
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

/** The catalog describes the table, but its rows can't be read here. */
function onlyDescribed(
  snapshot: CatalogSnapshot,
  dataset: CatalogSnapshot['catalog']['datasets'][number],
) {
  if (!snapshot.capabilities) return false;
  return !['available', 'unknown'].includes(datasetRecordAccess(snapshot, dataset).state);
}

/** The tables of a catalog, as the Find page looks through them. */
function entriesOf(snapshot: CatalogSnapshot) {
  const states = stateColumnsOf(snapshot);
  return snapshot.catalog.datasets
    .filter((d) => !isWithheldDataset(d))
    .map((d) => {
      const intro = datasetBriefSummary(snapshot, d);
      const columns = [...(disclosedDatasetColumns(snapshot, d.id) ?? [])];
      return {
        id: `${snapshot.id}/${d.alias}`,
        publisher: '',
        ...plainTitle(snapshot, d),
        ...(intro.rowMeaning ? { row: intro.rowMeaning } : {}),
        ...(intro.purpose ? { about: intro.purpose } : {}),
        columns,
        states: states(d.alias, columns),
        joins: 0,
        rows: columns.length > 0 && !onlyDescribed(snapshot, d),
      };
    });
}

/** What a name that isn't here may have meant. */
function closeTo(snapshot: CatalogSnapshot, name: string): string {
  const close = search(entriesOf(snapshot), name.replace(/[/_-]+/g, ' ')).slice(0, 5);
  return close.length > 0
    ? ` Close to it: ${close.map(({ entry }) => entry.id.slice(snapshot.id.length + 1)).join(', ')}.`
    : ' Call catalog_browse with query and no catalogId to find it.';
}

const noSuchTable = (snapshot: CatalogSnapshot, name: string) =>
  `The catalog ${snapshot.id} has no table named ${name}. One SQL query reads the tables of one catalog, each by its dataset name in double quotes, with no catalog or schema in front.${closeTo(snapshot, name)}`;

function findBareHyphenatedTable(sql: string): string | undefined {
  const stripped = maskFunctionFromKeywords(stripSqlLiteralsAndComments(sql));
  const head = /\b(?:FROM|JOIN)\s+([A-Za-z_]\w*(?:-\w+)+)/i;
  const clause = /\b(?:FROM|JOIN)\s+(?:"(?:""|[^"])*"|[A-Za-z_]\w*(?:-\w+)*)/gi;
  const next =
    /(?:\s+(?:AS\s+)?(?:"(?:""|[^"])*"|[A-Za-z_]\w*))?\s*,\s*(?:"(?:""|[^"])*"|([A-Za-z_]\w*(?:-\w+)+)|[A-Za-z_]\w*)/iy;
  let match: RegExpExecArray | null;
  while ((match = clause.exec(stripped)) !== null) {
    const first = head.exec(match[0])?.[1];
    if (first) return first;
    let end = clause.lastIndex;
    next.lastIndex = end;
    let one: RegExpExecArray | null;
    while ((one = next.exec(stripped)) !== null) {
      if (one[1]) return one[1];
      end = next.lastIndex;
    }
    if (end > clause.lastIndex) clause.lastIndex = end;
  }
  return undefined;
}

/** Says which name to correct. DuckDB doesn't know the catalog, so it offers tables of its own instead. */
function namesPutRight(error: unknown, snapshot: CatalogSnapshot, sql: string): unknown {
  if (!isHttpErrorLike(error) || error.code !== 'invalid_sql') return error;
  const missing = /Table with name (.+?) does not exist/.exec(error.message)?.[1];
  if (missing) return new ViewerError('unknown_table', noSuchTable(snapshot, missing), 404);
  const bare = findBareHyphenatedTable(sql);
  return bare && error.message.includes('Parser Error')
    ? new ViewerError(
        error.code,
        `${error.message}\n\nPut a name with a hyphen in double quotes: "${bare}".`,
        error.status,
      )
    : error;
}

/**
 * Looks for a subject in the tables of every catalog. An assistant that has to pick a catalog first can pick one
 * that holds only part of the subject, and never learn that another has all of it.
 */
async function findEverywhere(deps: McpDeps, query: string, dataset: unknown) {
  if (dataset !== undefined) fail('invalid_request', "Pass catalogId with 'dataset'.", 400);
  const { catalogs } = await deps.store.list();
  const entries: (ReturnType<typeof entriesOf>[number] & { catalogId: string; limits?: string })[] =
    [];
  const notSearched: string[] = [];
  /* One at a time, because the store refuses a third at once. */
  for (const { id } of catalogs)
    try {
      const snapshot = await snapshotWhenFree(deps.store, id, deps.signal);
      const limits = new Map(
        snapshot.catalog.datasets.map((d) => [
          `${snapshot.id}/${d.alias}`,
          excerptText(datasetBriefSummary(snapshot, d).limitations, 180),
        ]),
      );
      for (const entry of entriesOf(snapshot)) {
        const said = limits.get(entry.id);
        entries.push({ ...entry, catalogId: snapshot.id, ...(said ? { limits: said } : {}) });
      }
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      notSearched.push(id);
    }
  if (catalogs.length > 0 && notSearched.length === catalogs.length)
    fail(
      'catalog_unavailable',
      'No catalog opened, so nothing was searched. Try again shortly.',
      503,
    );
  const { found, matchedWords, words } = tablesFor(entries, query);
  /* What no table is about can still be the subject of a bill, a rule or a report. */
  const subjects = deps.store.picks?.()?.subjects ?? [];
  const having = await tablesWithPerson(
    query,
    entries,
    {
      snapshot: (id) => snapshotWhenFree(deps.store, id, deps.signal),
      read: (request) => deps.access.read(request as Parameters<McpDeps['access']['read']>[0]),
    },
    subjects,
  );
  const missing =
    words.length > 0 && !having.length
      ? words.filter((word) => !matchedWords.includes(word)).join(' ')
      : query;
  const lookIn = (missing ? lookouts(missing, entries, subjects, having) : []).map((item) => ({
    holds: item.holds,
    catalogId: item.entry.id.slice(0, item.entry.id.indexOf('/')),
    sql: lookoutSql(item),
  }));
  /* A table that is only described answers nothing, so it comes after the ones on the subject that open. */
  const order = ({ entry, passing }: Match) =>
    (passing ? 2 : 0) + ((entry as (typeof entries)[number]).rows ? 0 : 1);
  found.sort((a, b) => order(a) - order(b));
  const shown = found.slice(0, mostFound).map(({ entry, passing, why }) => {
    const { id, catalogId, title, row, limits, rows } = entry as (typeof entries)[number];
    return {
      catalogId,
      dataset: id.slice(catalogId.length + 1),
      title,
      ...(row ? { oneRow: excerptText(row, 160) } : {}),
      ...(limits ? { limitations: limits } : {}),
      ...(rows ? {} : { rowsOpen: false }),
      ...(passing ? { notAboutIt: why ?? 'The words are only met in passing' } : {}),
    };
  });
  const onlyPassing = found.length > 0 && found.every(({ passing }) => passing);
  return {
    query,
    found: found.length,
    datasets: shown,
    ...(matchedWords.length > 0 ? { matchedWords } : {}),
    ...(notSearched.length > 0 ? { notSearched } : {}),
    ...(lookIn.length > 0 ? { lookIn } : {}),
    note: [
      matchedWords.length > 0 && !onlyPassing
        ? `No table is about all of these words, so these are about ${matchedWords.join(' or ')}. Look for the rest in their rows, or join two of the tables.`
        : '',
      onlyPassing
        ? 'No table is about this. These only mention it, so check that they fit, and say so if they don’t.'
        : '',
      found.length > 0
        ? 'Closest first. Tables on one subject can differ in what they cover, so compare oneRow and limitations before you choose. Then call catalog_browse with the catalogId and dataset.'
        : 'No table is about this.',
      lookIn.length > 0
        ? 'The tables in lookIn take in every subject or, for a person, hold one person in each row. Run their sql with catalog_query, naming only the columns you need, to find these words.'
        : '',
      found.length === 0
        ? 'Try a broader word for the subject. A name can still be in the rows of a table: use catalog_search, if it is listed. If nothing turns up, say that this site doesn’t have it.'
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

const mostColumns = 40;
/** Room for the notes on the columns of one table. Past it, each keeps its first sentence. */
const mostNotes = 16_000;
/** The columns of the one table asked about, as the page for assistants tells them. A name alone doesn't say what may be added up. */
function columnsTold(
  snapshot: CatalogSnapshot,
  dataset: CatalogSnapshot['catalog']['datasets'][number],
  origin?: string,
) {
  const place = { catalog: snapshot.id, dataset: dataset.alias };
  const view = datasetView(snapshot, dataset, place, origin ?? 'https://ddk.invalid');
  const shown = disclosedDatasetColumns(snapshot, dataset.id);
  const withheld = shown ? undefined : withheldDatasetColumns(snapshot, dataset.id);
  const { lines, whole } = columnNotes(
    view.columns.filter(({ name }) => (shown ? shown.has(name) : !withheld!.has(name))),
    mostNotes,
  );
  if (!lines.length) return {};
  return {
    columnNotes: lines,
    ...(whole
      ? {}
      : {
          columnNotesCut: `Only the first sentence of each note is here.${origin ? ` The full notes are at ${view.page}` : ''}`,
        }),
  };
}
/** Every column of the one table asked about, and the first ones of a table in a list. */
const columnsShown = (columns: string[], all: boolean) =>
  all || columns.length <= mostColumns
    ? { disclosedColumns: columns }
    : { disclosedColumns: columns.slice(0, mostColumns), columnCount: columns.length };

async function resolveCatalogSnapshot(
  deps: McpDeps,
  rawCatalogId: string,
): Promise<{ catalogId: string; snapshot: CatalogSnapshot | undefined }> {
  try {
    const snap = await deps.store.snapshot(rawCatalogId, deps.signal);
    if (snap?.catalog && snap.id !== rawCatalogId && snap.catalog.id !== rawCatalogId)
      fail('unknown_catalog', `Unknown catalog ${rawCatalogId}`, 404);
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
          return await Promise.race([
            new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener('abort', abort, { once: true });
            }),
            load(),
          ]);
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      try {
        const listed = await beforeDeadline(() => deps.store.list(signal));
        const catalogList = Array.isArray(listed) ? listed : (listed?.catalogs ?? []);
        const hints = catalogList.filter((entry) => entry.catalogId === rawCatalogId);
        const unhinted = catalogList.filter(
          (entry) =>
            entry.catalogId !== rawCatalogId &&
            deps.store.verifiedCatalogId?.(entry.id) === undefined,
        );
        const failedMap = failedCanonicalProbes.get(deps.store);
        const prioritizedUnhinted =
          failedMap && failedMap.size > 0
            ? [...unhinted].sort((a, b) => (failedMap.get(a.id) ?? 0) - (failedMap.get(b.id) ?? 0))
            : unhinted;
        const cold = prioritizedUnhinted.slice(0, LIMITS.catalogs);
        let failedProbe = false;
        for (const candidates of [hints, cold]) {
          for (let i = 0; i < candidates.length; i += LIMITS.parsedCatalogs) {
            const batch = candidates.slice(i, i + LIMITS.parsedCatalogs);
            const matches = await beforeDeadline(() =>
              Promise.allSettled(batch.map(({ id }) => deps.store.snapshot(id, signal))),
            );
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
            const match = matches.find(
              (result) =>
                result.status === 'fulfilled' && result.value?.catalog?.id === rawCatalogId,
            );
            if (match?.status === 'fulfilled')
              return { catalogId: match.value.id, snapshot: match.value };
          }
        }
        if (prioritizedUnhinted.length > cold.length)
          fail(
            'catalog_lookup_incomplete',
            'Canonical catalog lookup exceeded its probe budget.',
            503,
          );
        if (failedProbe)
          fail(
            'catalog_lookup_incomplete',
            'A catalog snapshot could not be checked during canonical lookup.',
            503,
          );
        if (catalogList.length > 0)
          fail(
            err.code,
            `This site has no catalog named ${rawCatalogId}. Use one of these as catalogId: ${catalogList
              .slice(0, mostListed)
              .map(({ id }) => id)
              .join(', ')}.`,
            err.status,
          );
      } catch (error) {
        deps.signal?.throwIfAborted();
        if (!timeout.aborted) throw error;
        fail(
          'catalog_lookup_incomplete',
          'Canonical catalog lookup exceeded its time budget.',
          503,
        );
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
    fail('invalid_request', 'catalog_read requires catalogId.', 400);
  }
  const datasetRef =
    typeof args.dataset === 'string' && args.dataset.trim()
      ? args.dataset.trim()
      : typeof args.datasetId === 'string' && args.datasetId.trim()
        ? args.datasetId.trim()
        : '';
  if (!datasetRef) {
    fail('invalid_request', 'catalog_read requires dataset (alias) or datasetId.', 400);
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
    representationId: typeof args.representationId === 'string' ? args.representationId : undefined,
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
      releaseId: typeof entry.releaseId === 'string' ? entry.releaseId : defaultReleaseId,
    });
  }
  return resolveCatalogDatasetBinding(snapshot, {
    datasetRef: tableAlias,
    releaseId: defaultReleaseId,
  });
}

async function resolveQueryArguments(
  args: Record<string, unknown>,
  deps: McpDeps,
): Promise<
  | { mode: 'sql'; req: Parameters<CatalogAccess['sql']>[0]; snapshot?: CatalogSnapshot }
  | { mode: 'recipe'; req: Parameters<CatalogAccess['query']>[0]; snapshot?: CatalogSnapshot }
> {
  const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId : '';
  if (!rawCatalogId) {
    fail('invalid_request', 'catalog_query requires catalogId.', 400);
  }
  const rawSql = typeof args.sql === 'string' ? args.sql : undefined;
  const rawRecipeRef =
    typeof args.recipeId === 'string' && args.recipeId.trim()
      ? args.recipeId.trim()
      : typeof args.recipe === 'string' && args.recipe.trim()
        ? args.recipe.trim()
        : undefined;

  if (rawSql === undefined && rawRecipeRef === undefined) {
    fail('invalid_request', 'catalog_query requires either sql or recipeId.', 400);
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
      const sqlAlias = ds && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(ds.alias) ? ds.alias : 'records';
      resolvedBindings[sqlAlias] = resolveCatalogDatasetBinding(snapshot, {
        datasetRef: args.dataset.trim(),
        releaseId: defaultReleaseId,
      });
    } else {
      Object.assign(resolvedBindings, inferSqlDatasetBindings(snapshot, rawSql, defaultReleaseId));
      const [unknown] = Object.keys(resolvedBindings).length ? [] : sqlTableNames(rawSql);
      if (unknown) fail('unknown_table', noSuchTable(snapshot, unknown), 404);
    }

    const { dataset: _omitDataset, recipe: _omitRecipe, releaseId: _omitRel, ...rest } = args;
    return {
      mode: 'sql',
      snapshot,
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
      const completeReleases = snapshot.catalog.releases.filter((r) => r.membership === 'complete');
      if (snapshot.catalog.currentSelection) {
        const { authority, purpose } = snapshot.catalog.currentSelection;
        const sel = snapshot.catalog.selections.find(
          (s) => s.authority === authority && s.purpose === purpose,
        );
        const selectedRel = sel ? completeReleases.find((r) => r.id === sel.release) : undefined;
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
    snapshot,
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
    const paramNames =
      rawKind === 'follow_relationship'
        ? []
        : keyFields.length > 0
          ? keyFields
          : Object.keys(rowInput);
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
    annotations: readsOnly,
    description:
      'Search inside the rows of every catalog, or of the ones in catalogId or catalogIds. To find a table by its subject, use catalog_browse. Execute BM25 / exact-phrase / identifier / hybrid / cross-catalog RRF full-text search via SereneDB (spicyengine), returning ranked snippets and disclosed compound-key record locators. pageForPeople on a hit shows that row to a person: link to it in your answer. Make one request per question. Pass the named collection IDs together when the question specifies sources. Leave collections unset for broad or ambiguous questions. Return separate lists only when requested. The first page defaults to five hits. Some catalogs have a row search of their own, which takes only the words, a dataset and a page, and says so when it is given more.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        catalogId: {
          type: 'string',
          pattern: '\\S',
          description:
            'Viewer registration ID or canonical catalog ID (supply catalogId or catalogIds, not both; with neither, every catalog is searched).',
        },
        catalogIds: {
          oneOf: [
            { const: 'all' },
            {
              type: 'array',
              items: { type: 'string', pattern: '\\S' },
              minItems: 1,
              maxItems: MAX_FEDERATED_COLLECTIONS,
            },
          ],
          description: `Cross-catalog search scope: "all" or 1 to ${MAX_FEDERATED_COLLECTIONS} catalog IDs (mutually exclusive with catalogId).`,
        },
        collection: { type: 'string', description: 'One mounted search collection ID.' },
        collections: {
          oneOf: [
            { const: 'all' },
            {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              maxItems: MAX_FEDERATED_COLLECTIONS,
              uniqueItems: true,
            },
          ],
        },
        resultMode: {
          type: 'string',
          enum: ['ranked', 'by_collection'],
          description: 'Use by_collection only for explicitly requested separate lists.',
        },
        dataset: { type: 'string' },
        query: { type: 'string' },
        identifier: {
          type: ['string', 'null'],
          description:
            'A code to find exactly, such as 119-hr-1. In the answer, exactMatch true means the first row has it as its key, and false means no row of the tables searched has it as its key, and any rows only mention it. Where exactMatch is missing, such a row may exist but was not reached.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        page: { type: 'integer', minimum: 1 },
        sort: { type: 'string' },
        must: { type: 'array', items: { type: 'string' } },
        matching: { type: 'string', enum: ['all', 'any'] },
        date_from: {
          type: ['string', 'null'],
          description:
            'Not every catalog’s search can filter by date. One that can’t refuses: then use catalog_read or catalog_query with a filter on the table’s date column.',
        },
        date_to: { type: ['string', 'null'] },
        date_field: { type: 'string' },
        filters: { type: 'object' },
        filters_all: {
          type: 'object',
          description:
            'Facet filter map requiring every listed value to match (AND semantics), e.g. cited_reference.',
        },
        citation_roles: {
          type: 'array',
          items: { type: 'string', enum: ['defining', 'value', 'amending', 'guard'] },
          minItems: 1,
          maxItems: 4,
          description:
            'Optional semantic citation roles to prioritize when filtering by cited_reference.',
        },
        typoMode: { type: 'string', enum: ['suggest', 'off', 'rewrite'] },
        regex: { type: 'string', minLength: 1, maxLength: 128 },
        configVersion: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_facets',
    annotations: readsOnly,
    description:
      'Compute faceted value distributions for a SereneDB full-text search query across disclosed catalog fields, with optional minCellCount suppression and date/numeric histograms.',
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
        minCellCount: { type: 'integer', minimum: 1, maximum: 10000 },
        dateIntervals: { type: 'object' },
        numericHistograms: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        configVersion: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_passages',
    annotations: readsOnly,
    description:
      'Search inside document passages across PDFs and long texts, returning sanitized #page=N anchor URLs and disclosed citation metadata.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId', 'query'],
      properties: {
        catalogId: { type: 'string', pattern: '\\S' },
        dataset: { type: 'string', pattern: '\\S' },
        query: { type: 'string', minLength: 1, maxLength: PASSAGE_LIMITS.maxQuery },
        topK: { type: 'integer', minimum: 1, maximum: PASSAGE_LIMITS.maxTopK },
        limit: { type: 'integer', minimum: 1, maximum: PASSAGE_LIMITS.maxTopK },
        nprobe: {
          type: 'integer',
          minimum: PASSAGE_LIMITS.minNprobe,
          maximum: PASSAGE_LIMITS.maxNprobe,
        },
        filters: { type: 'object' },
      },
      additionalProperties: false,
    },
  },
] as const;

export const MCP_EXACT_RESOLVE_TOOLS = [
  {
    name: 'catalog_resolve_key',
    annotations: readsOnly,
    description:
      'Resolve exact single or composite secondary keys (including alias, retired, and keyless rows) via the catalog exact-key index plane.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId', 'dataset', 'key'],
      properties: {
        catalogId: { type: 'string', pattern: '\\S' },
        dataset: { type: 'string', pattern: '\\S' },
        indexName: { type: 'string', pattern: '\\S' },
        fields: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16 },
        key: {
          oneOf: [
            { type: 'string' },
            { type: 'integer' },
            { type: 'array', items: { type: ['string', 'integer'] }, minItems: 1, maxItems: 16 },
          ],
        },
        keyEncoding: { type: 'string', enum: ['raw', 'at', 'hex', 'colon'] },
        limit: { type: 'integer', minimum: 1, maximum: LIMITS.exactResolveMaxMatches },
      },
      additionalProperties: false,
    },
  },
] as const;

const graphNodeSchema = {
  type: 'object',
  required: ['dataset', 'key'],
  properties: {
    dataset: { type: 'string', pattern: '\\S' },
    key: {
      type: 'array',
      items: {
        type: ['string', 'integer'],
        minLength: 1,
        minimum: Number.MIN_SAFE_INTEGER,
        maximum: Number.MAX_SAFE_INTEGER,
      },
      minItems: 1,
      maxItems: 16,
    },
  },
  additionalProperties: false,
} as const;

export const MCP_GRAPH_TOOLS = [
  ...graphAnalytics.map(({ capability, description, schema }) => ({
    name: 'catalog_' + capability,
    annotations: readsOnly,
    description,
    inputSchema: {
      ...schema,
      required: ['catalogId', ...schema.required],
      properties: { catalogId: { type: 'string', pattern: '\\S' }, ...schema.properties },
    },
  })),
  {
    name: 'catalog_graph_neighbors',
    annotations: readsOnly,
    description:
      'List bounded 1-hop incoming, outgoing, or bidirectional neighbors for a disclosed record node via the catalog graph index plane. External cross-catalog targets remain tagged as external stubs.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId', 'node'],
      properties: {
        catalogId: { type: 'string', pattern: '\\S' },
        node: graphNodeSchema,
        direction: { type: 'string', enum: ['out', 'in', 'both'] },
        edgeIds: graphEdgeIdsSchema,
        fsgxPolicy: fsgxPolicySchema,
        ...graphClocks,
        limit: { type: 'integer', minimum: 1, maximum: LIMITS.graphMaxNeighbors },
        maxPerEdgeType: { type: 'integer', minimum: 1, maximum: LIMITS.graphMaxNeighbors },
        cursor: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'catalog_graph_paths',
    annotations: readsOnly,
    description:
      'Find bounded paths (up to 6 hops; pass target for balanced bidirectional search, defaulting to 2 hops without target or 6 with target) from a disclosed record node via the catalog graph index plane. Paths traversing undisclosed local datasets are withheld.',
    inputSchema: {
      type: 'object' as const,
      required: ['catalogId', 'start'],
      properties: {
        catalogId: { type: 'string', pattern: '\\S' },
        start: graphNodeSchema,
        target: graphNodeSchema,
        targetDataset: { type: 'string', pattern: '\\S' },
        direction: { type: 'string', enum: ['out', 'in', 'both'] },
        edgeIds: graphEdgeIdsSchema,
        fsgxPolicy: fsgxPolicySchema,
        minHops: { type: 'integer', minimum: 1, maximum: LIMITS.graphMaxHops },
        maxHops: { type: 'integer', minimum: 1, maximum: LIMITS.graphMaxHops },
        ...graphClocks,
        limit: { type: 'integer', minimum: 1, maximum: LIMITS.graphMaxNeighbors },
      },
      additionalProperties: false,
    },
  },
] as const;

const textEncoder = new TextEncoder();
const utf8ByteLength = (text: string): number => textEncoder.encode(text).byteLength;
const noEvalJsonSchemaValidator = createNoEvalJsonSchemaValidator();

function activeToolsForCapabilities(caps: {
  search: boolean;
  exactResolve: boolean;
  graph: boolean;
}) {
  return [
    ...MCP_TOOLS,
    ...(caps.search ? MCP_SEARCH_TOOLS : []),
    ...(caps.exactResolve ? MCP_EXACT_RESOLVE_TOOLS : []),
    ...(caps.graph ? MCP_GRAPH_TOOLS : []),
  ];
}

function activeToolsForDeps(
  deps: Pick<
    McpDeps,
    | 'searchEngine'
    | 'exactResolve'
    | 'graphQuery'
    | 'store'
    | 'searchConfigured'
    | 'exactResolveConfigured'
    | 'graphConfigured'
  >,
) {
  return activeToolsForCapabilities({
    search: Boolean(
      deps.searchEngine?.isConfigured() || deps.searchConfigured || deps.store.hasRowSearch?.(),
    ),
    exactResolve: Boolean(
      deps.exactResolve?.isConfigured() ||
      deps.exactResolveConfigured ||
      deps.store.hasExactKeyIndex?.(),
    ),
    graph: Boolean(
      deps.graphQuery?.isConfigured() || deps.graphConfigured || deps.store.hasGraphIndex?.(),
    ),
  });
}

/** Rows past this many get no address, so that addresses never outweigh the rows. */
const rowPagesGiven = 20;
const plainJson = (value: unknown) =>
  (value && typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ? (value as { toJSON: () => unknown }).toJSON()
    : value) as Record<string, unknown>;

/** Writes the values as SQL answers do, once nothing needs them in their exact form. */
function withPlainRows(result: unknown): unknown {
  const read = plainJson(result);
  if (Array.isArray(read?.rows)) return { ...read, rows: read.rows.map(plainValue) };
  /* A row action gives the rows it found as records. */
  if (Array.isArray(read?.records)) return { ...read, records: read.records.map(plainValue) };
  return result;
}

/** Adds the page that shows each row to a person, so an assistant links to it and not to the table's first page. */
function withRowPages(
  result: unknown,
  snapshot: CatalogSnapshot | undefined,
  req: { datasetId: string },
  args: Record<string, unknown>,
  origin: string | undefined,
): unknown {
  const read = plainJson(result);
  const dataset = snapshot && findDatasetByAliasOrId(snapshot, req.datasetId);
  if (!origin || !dataset || !Array.isArray(read?.rows) || !read.rows.length) return result;
  const view = datasetView(
    snapshot,
    dataset,
    {
      catalog: snapshot.id,
      dataset: dataset.alias,
      ...(typeof args.versionId === 'string' ? { version: args.versionId } : {}),
      ...(typeof args.representationId === 'string' ? { resource: args.representationId } : {}),
    },
    origin,
  );
  const pages = rowPages(origin, view, (read.rows as Row[]).slice(0, rowPagesGiven));
  const shown = new Set(Array.isArray(read.columns) ? read.columns : []);
  const counts = countNotes(view.columns.filter(({ name }) => shown.has(name)));
  return pages.some(Boolean) || counts.length
    ? {
        ...read,
        ...(pages.some(Boolean) ? { rowPages: pages } : {}),
        ...(counts.length
          ? {
              whatCountsCount: Object.fromEntries(
                counts.map((note) => [note.name, countWords(note)]),
              ),
            }
          : {}),
      }
    : result;
}

/** What the numbers of an SQL answer count, in the publisher's words. */
function saidCounts(
  origin: string,
  snapshot: CatalogSnapshot,
  { sql, bindings }: { sql: string; bindings: Record<string, ExactBinding> },
  columns: unknown,
): { whatCountsCount?: string[] } {
  const said = countedText(
    countedIn(tablesOf(origin, snapshot, bindings), {
      sql,
      columns: Array.isArray(columns) ? columns.map(String) : [],
    }),
  );
  return said.length ? { whatCountsCount: said } : {};
}

/** Adds to each search hit the page that shows its row to a person. */
function withHitPages(result: unknown, origin: string | undefined): unknown {
  const found = plainJson(result);
  if (!origin || !Array.isArray(found?.results)) return result;
  const results = (
    found.results as { locator?: { catalogId?: string; dataset?: string; primaryKey?: Row } }[]
  ).map((hit) => {
    const { catalogId, dataset, primaryKey } = hit?.locator ?? {};
    const where = primaryKey && whereOf(primaryKey, Object.keys(primaryKey));
    return catalogId && dataset && where
      ? { ...hit, pageForPeople: `${origin}${rowHref({ catalog: catalogId, dataset }, where)}` }
      : hit;
  });
  return { ...found, results };
}

/** An empty answer to a followed link is easily told as “there is none”. */
const noMatchWords =
  'No row in the other table has this key as it is written here. That is not proof that it has nothing: the two tables can write the same thing differently, such as a nine-digit ZIP Code and a five-digit one. Check how each column is written before you say that nothing matches.';

/** A link as catalog_row_action takes it. The version it is bound to is found again from the catalog's address. */
const linksToFollow = ({ links, ...rest }: Awaited<ReturnType<typeof discoverRecordLinks>>) => ({
  ...rest,
  links: links.map(({ binding: _binding, ...link }) => link),
});

/** A search of every catalog repeats which columns it looked in, for each index. That is longer than the hits. */
function withoutScopes<T extends object>(found: T): T {
  const { request, engine } = found as { request?: object; engine?: object };
  const { collection_scopes: _scopes, ...asked } = (request ?? {}) as Record<string, unknown>;
  const { configVersions: _versions, ...by } = (engine ?? {}) as Record<string, unknown>;
  return { ...found, ...(request ? { request: asked } : {}), ...(engine ? { engine: by } : {}) };
}

const moreMayMatch =
  'More rows may match than this search lists, so never count these rows or call them all. For a count or a full list, use catalog_query, or catalog_read with a filter.';
/** A list of hits can end where the search stopped looking, so an answer that is not complete says so in words. */
function withLimits<T extends object>(found: T): T {
  const { hasMore, pageLimitReached, verificationLimitReached, skippedCatalogs } = found as {
    hasMore?: boolean;
    pageLimitReached?: boolean;
    verificationLimitReached?: boolean;
    skippedCatalogs?: { reason?: string }[];
  };
  const stopped = skippedCatalogs?.some(({ reason }) =>
    /(^|:)(not_fully_searched|similar_rows_unread)$/.test(reason ?? ''),
  );
  return hasMore || pageLimitReached || verificationLimitReached || stopped
    ? { ...found, note: moreMayMatch }
    : found;
}

/** Reads fewer rows when those asked for are too large to send, and says so, so that long texts still get an answer. */
async function readWhatFits(deps: McpDeps, request: Parameters<McpDeps['access']['read']>[0]) {
  try {
    return await deps.access.read(request);
  } catch (error) {
    const sizes =
      isHttpErrorLike(error) && error.code === 'result_budget' && error.data?.columnBytes;
    const asked = Number(request.limit ?? 0);
    if (!sizes || request.cursor || !(asked > 1)) throw error;
    const oneRow = Object.values(sizes as Record<string, number>).reduce((sum, n) => sum + n, 0);
    /* Rows differ in length, so half the room is left for ones longer than usual. */
    const limit = Math.min(asked - 1, Math.max(1, Math.floor(LIMITS.resultBytes / 2 / oneRow)));
    const read = await deps.access.read({ ...request, limit });
    return {
      ...read,
      fewerRows: `The ${asked} rows asked for are too large to send, so these are the first ${limit}. To go on, send nextCursor with limit ${limit}, or ask for fewer columns.`,
    };
  }
}

/** Past this, an answer crowds out the rest of a chat. */
const mostInAnswer = 60_000;

function capPassageMcpOutput(answer: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...answer };
  for (let i = 0; i < 64; i += 1) {
    let changed = false;
    if (Array.isArray(copy.docs) && copy.docs.length > 0) {
      copy.docs = copy.docs.slice(0, Math.floor(copy.docs.length / 2));
      changed = true;
    }
    if (Array.isArray(copy.passages) && copy.passages.length > 0) {
      copy.passages = copy.passages.slice(0, Math.floor(copy.passages.length / 2));
      changed = true;
    }
    if (!changed) break;
    copy.truncated = true;
    copy.truncated_reason = 'response_budget';
    if (utf8ByteLength(JSON.stringify(copy)) <= 65_536) return copy;
  }
  copy.docs = [];
  copy.passages = [];
  copy.truncated = true;
  copy.truncated_reason = 'response_budget';
  if (utf8ByteLength(JSON.stringify(copy)) <= 65_536) return copy;
  for (const key of ['telemetry', 'coldFusion', 'sparse']) delete copy[key];
  if (utf8ByteLength(JSON.stringify(copy)) <= 65_536) return copy;
  return {
    ...(typeof copy.catalog === 'string' ? { catalog: copy.catalog } : {}),
    ...(typeof copy.dataset === 'string' ? { dataset: copy.dataset } : {}),
    docs: [],
    passages: [],
    truncated: true,
    truncated_reason: 'response_budget',
  };
}

/** Cuts the longest texts in the rows of an answer that is too long for a chat, and says how to read the rest. */
export function withShortValues(answer: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(answer ?? null).length <= mostInAnswer) return answer;
  let short = answer;
  let anyCut = false;
  for (const most of [4_000, 1_500, 500, 200]) {
    const cut = (value: unknown): unknown => {
      if (typeof value === 'string') {
        if (value.length <= most) return value;
        anyCut = true;
        return `${value.slice(0, most)}… (${value.length} characters)`;
      }
      if (Array.isArray(value)) return value.map(cut);
      return value && typeof value === 'object' && !(value as { toJSON?: unknown }).toJSON
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cut(item)]))
        : value;
    };
    short = {
      ...answer,
      ...(answer.rows ? { rows: cut(answer.rows) } : {}),
      ...(answer.exactRows ? { exactRows: cut(answer.exactRows) } : {}),
      cutValues: `Values longer than ${most} characters are cut, and end with their full length. Ask for fewer columns or rows, or read a long text in pieces with catalog_query and substr("column", 1, 4000).`,
    };
    if (JSON.stringify(short).length <= mostInAnswer) break;
  }
  return anyCut ? short : answer;
}

export function createCatalogMcpServer(deps: McpDeps): Server {
  const server = new Server(
    { name: 'ddk-catalog-mcp', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions: connectedGuide,
      jsonSchemaValidator: noEvalJsonSchemaValidator,
    },
  );

  const activeTools = activeToolsForDeps(deps);
  const origin = deps.requestUrl ? new URL(deps.requestUrl).origin : undefined;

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
          const datasetFilter =
            typeof args.dataset === 'string' && args.dataset.trim()
              ? args.dataset.trim()
              : undefined;
          const queryFilter =
            typeof args.query === 'string' && args.query.trim()
              ? args.query.trim().toLowerCase()
              : undefined;
          const visibleDatasets = catalog.datasets.filter((d) => !isWithheldDataset(d));
          const seriesIndex = buildCatalogSeriesIndex(catalog);
          const productIndex = buildCatalogProductIndex(catalog);
          let selectedDatasets = visibleDatasets;
          let foundBy = new Map<string, Match>();
          if (datasetFilter) {
            const matched = findDatasetByAliasOrId(snapshot, datasetFilter);
            if (!matched || isWithheldDataset(matched)) {
              fail(
                'not_found',
                `Dataset '${datasetFilter}' was not found in catalog '${snapshot.id}'.${closeTo(snapshot, datasetFilter)}`,
                404,
              );
            }
            selectedDatasets = [matched];
          } else if (queryFilter) {
            /* Matched and ordered the way the Find page does it, with anything that holds the text as typed after that. */
            const found = search(entriesOf(snapshot), queryFilter);
            const rank = new Map(found.map(({ entry }, at) => [entry.id, at]));
            foundBy = new Map(found.map((match) => [match.entry.id, match]));
            const rankOf = (d: (typeof visibleDatasets)[number]) =>
              rank.get(`${snapshot.id}/${d.alias}`) ?? found.length;
            selectedDatasets = visibleDatasets
              .filter((d) => {
                if (rankOf(d) < found.length) return true;
                const intro = datasetBriefSummary(snapshot, d);
                const dsLayer = datasetLayer(d);
                const dsProducts = productIndex.productBadgesForDataset(d.id);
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
              })
              .sort((a, b) => rankOf(a) - rankOf(b));
          }
          const singleDataset = Boolean(datasetFilter) && selectedDatasets.length === 1;
          const narrowed = Boolean(datasetFilter || queryFilter);
          /* The best matches in full and the others by name, so that one look-up can't fill a chat. */
          const inFull = narrowed
            ? mostInFull
            : selectedDatasets.length > mostListed
              ? 0
              : selectedDatasets.length;
          const byName = selectedDatasets.slice(inFull);
          selectedDatasets = selectedDatasets.slice(0, inFull);
          const brief = narrowed || inFull === 0;
          const selectedAliases = new Set(selectedDatasets.map((d) => d.alias));
          const selectedIds = new Set(selectedDatasets.map((d) => d.id));
          const filteredVersions = brief
            ? catalog.versions.filter(
                (v) => selectedAliases.has(v.dataset) || selectedIds.has(v.dataset),
              )
            : catalog.versions;
          const filteredVersionIds = new Set(filteredVersions.map((v) => v.id));
          const filteredRepresentations = brief
            ? catalog.representations.filter((r) => filteredVersionIds.has(r.version))
            : catalog.representations;
          const filteredRecipes = brief
            ? catalog.recipes.filter((rec) =>
                Object.values(rec.inputs ?? {}).some((inp) => {
                  const ref = typeof inp === 'string' ? inp : inp?.dataset;
                  return (
                    typeof ref === 'string' && (selectedAliases.has(ref) || selectedIds.has(ref))
                  );
                }),
              )
            : catalog.recipes;
          const publisher =
            catalog.project && catalog.extensions ? publisherMetadata(snapshot) : undefined;
          const datasetByRef = new Map<string, (typeof catalog.datasets)[number]>();
          for (const ds of catalog.datasets) {
            datasetByRef.set(ds.id, ds);
            datasetByRef.set(ds.alias, ds);
          }
          const describeDataset = (d: (typeof catalog.datasets)[number]) => {
            const intro = datasetBriefSummary(snapshot, d);
            const rawDesc = intro.purpose ?? d.description;
            const description = singleDataset ? rawDesc : excerptText(rawDesc, 160);
            const limitations = singleDataset
              ? intro.limitations
              : excerptText(intro.limitations, 180);
            const lookupKeys = extractLookupKeys(snapshot, d).map((k) => ({
              fields: k.fields,
              cardinality: k.cardinality,
              ...(k.meaning
                ? { meaning: singleDataset ? k.meaning : excerptText(k.meaning, 140) }
                : {}),
            }));
            const pubMeta = publisher?.datasets.get(d.id);
            const view = singleDataset
              ? datasetView(
                  snapshot,
                  d,
                  { catalog: snapshot.id, dataset: d.alias },
                  'https://ddk.invalid',
                )
              : undefined;
            const { publishers, terms } =
              view?.facts.attribution ??
              publisherAttribution(publisher?.defaults, pubMeta ? [pubMeta] : []);
            const datasetVersions = filteredVersions.filter(
              (v) => v.dataset === d.id || v.dataset === d.alias,
            );
            const datasetVersionIds = new Set(datasetVersions.map((v) => v.id));
            const datasetReps = filteredRepresentations.filter((r) =>
              datasetVersionIds.has(r.version),
            );
            const hasScopedSiblingTerms = Boolean(
              publisher?.datasetsWithScopedTerms.has(d.id) &&
              (datasetVersions.length > 1 ||
                datasetReps.length > 1 ||
                datasetVersions.some(
                  (v) => v.id !== view?.version && mentionsTerms(publisher.versions.get(v.id)),
                ) ||
                datasetReps.some(
                  (r) =>
                    r.id !== view?.resource && mentionsTerms(publisher.representations.get(r.id)),
                )),
            );
            const cautions = pubMeta?.cautions?.length
              ? pubMeta.cautions.map((c) => ({
                  summary: c.summary,
                  ...(singleDataset && c.details ? { details: c.details } : {}),
                }))
              : undefined;
            const citation = singleDataset ? pubMeta?.citation : undefined;
            const made = madeBy(d);
            const products = productIndex.productBadgesForDataset(d.id);
            const series = seriesIndex.seriesRefFor(d);
            const within = foundBy.get(`${snapshot.id}/${d.alias}`)?.within;
            return {
              id: d.id,
              alias: d.alias,
              ...(d.title && d.title !== d.alias ? { title: d.title } : {}),
              layer: datasetLayer(d) ?? 'not stated',
              role: d.role || 'not stated',
              origin: d.origin || 'not stated',
              whoMadeTheValues: made.also ? `${made.says}. ${made.also}` : made.says,
              ...(isLinking(d)
                ? {
                    linkingTable: view ? { use: linkingUse, joins: view.joins } : true,
                  }
                : {}),
              /* The table was found by its column for the state, not because it is about that state. */
              ...(within
                ? {
                    narrowTo: {
                      state: within.state.name,
                      column: within.column.column,
                      ...(within.column.holds
                        ? { value: stateValue(within.state, within.column) }
                        : {}),
                      note: 'Not checked for rows of this state.',
                    },
                  }
                : {}),
              ...(products.length > 0 ? { products } : {}),
              ...(series ? { series } : {}),
              ...(description ? { description } : {}),
              /* The same facts, in the same words, as the pages and /api/ai. A blank one says so. */
              ...(view ? { tableFacts: factsText(view.facts) } : {}),
              ...(singleDataset && origin
                ? {
                    pageForPeople: `${origin}${screenHref('dataset', { catalog: snapshot.id, dataset: d.alias })}`,
                  }
                : {}),
              ...(singleDataset && intro.usage ? { usage: intro.usage } : {}),
              ...(limitations ? { limitations } : {}),
              ...(singleDataset && intro.rowMeaning ? { rowMeaning: intro.rowMeaning } : {}),
              ...(publishers?.length ? { publishers } : {}),
              ...(terms?.length &&
              (view ? !hasScopedSiblingTerms : !publisher?.datasetsWithScopedTerms.has(d.id))
                ? { terms }
                : {}),
              ...(publisher?.datasetsWithScopedTerms.has(d.id) && (!view || hasScopedSiblingTerms)
                ? {
                    termsNote: view
                      ? 'Terms vary by version or file; see terms on any entry in versions or representations that overrides them. tableFacts describes the default copy only.'
                      : 'Terms vary by version or file. Call catalog_browse with this dataset alias to see terms for each version and file.',
                  }
                : {}),
              ...(cautions ? { cautions } : {}),
              ...(citation ? { citation } : {}),
              ...(lookupKeys.length > 0 ? { lookupKeys } : {}),
              ...(onlyDescribed(snapshot, d) ? { rowsOpen: false } : {}),
              ...columnsShown([...(disclosedDatasetColumns(snapshot, d.id) ?? [])], singleDataset),
              ...(singleDataset ? columnsTold(snapshot, d, origin) : {}),
            };
          };
          const filteredProducts = productIndex.disclosedProducts
            .filter((entry) => !narrowed || [...entry.datasetIds].some((id) => selectedIds.has(id)))
            .map(({ summary }) =>
              brief && summary.datasets.length > mostListed
                ? {
                    ...summary,
                    datasets: summary.datasets.filter((alias) => selectedAliases.has(alias)),
                    datasetCount: summary.datasets.length,
                  }
                : summary,
            );
          const filteredSeries = seriesIndex.filterDeclaredSeries(selectedDatasets);
          const singleReadPresets = singleDataset
            ? extractReadPresets(snapshot, selectedDatasets[0]!)
            : [];
          toolOutput = {
            catalogId: snapshot.id,
            federation: publishedList(snapshot),
            audience: catalog.audience,
            ...catalogRouteMetadata(snapshot),
            releases: (catalog.releases ?? []).map((release) =>
              brief && release.members.length > mostListed
                ? {
                    ...release,
                    members: release.members.filter((id) => filteredVersionIds.has(id)),
                    memberCount: release.members.length,
                  }
                : release,
            ),
            selections: catalog.selections ?? [],
            catalogSha256: snapshot.identity.catalogSha256,
            lockSha256: snapshot.identity.lockSha256,
            ...(filteredProducts.length > 0 ? { products: filteredProducts } : {}),
            ...(filteredSeries.length > 0 ? { series: filteredSeries } : {}),
            datasets: selectedDatasets.map(describeDataset),
            ...(byName.length > 0
              ? {
                  otherDatasets: byName.map((d) => ({
                    alias: d.alias,
                    title: plainTitle(snapshot, d).title,
                  })),
                  note: `${narrowed ? `The ${inFull} closest matches are in datasets. The other ${byName.length} are` : `All ${byName.length} datasets are`} in otherDatasets, by name only. Call catalog_browse again with one of their aliases as dataset, or with a narrower query, to see what it holds.`,
                }
              : {}),
            ...(singleDataset && deps.access.rowAction
              ? {
                  recordLinks: linksToFollow(
                    await discoverRecordLinks(
                      deps.store,
                      snapshot,
                      selectedDatasets[0]!.id,
                      undefined,
                      deps.signal,
                    ),
                  ),
                }
              : {}),
            ...(singleReadPresets.length > 0 ? { readPresets: singleReadPresets } : {}),
            versions: filteredVersions.map((v) => {
              const verMeta = publisher?.versions.get(v.id);
              const ds = datasetByRef.get(v.dataset);
              const dsMeta = ds ? publisher?.datasets.get(ds.id) : undefined;
              const verTerms = mentionsTerms(verMeta)
                ? (publisherAttribution(publisher?.defaults, [
                    ...(dsMeta ? [dsMeta] : []),
                    verMeta!,
                  ]).terms ?? [])
                : undefined;
              return {
                id: v.id,
                dataset: v.dataset,
                retention: v.retention,
                withheld: v.referenceDisclosure === 'withheld' || !v.reference,
                ...(verTerms !== undefined ? { terms: verTerms } : {}),
              };
            }),
            representations: filteredRepresentations.map((r) => {
              const ver = catalog.versions.find((v) => v.id === r.version);
              const withheld = !ver || ver.referenceDisclosure === 'withheld';
              const isRemote =
                typeof r.location === 'string' &&
                (r.location.startsWith('http://') || r.location.startsWith('https://'));
              const repMeta = publisher?.representations.get(r.id);
              const ds = ver ? datasetByRef.get(ver.dataset) : undefined;
              const dsMeta = ds ? publisher?.datasets.get(ds.id) : undefined;
              const verMeta = ver ? publisher?.versions.get(ver.id) : undefined;
              const repTerms = mentionsTerms(repMeta)
                ? (publisherAttribution(publisher?.defaults, [
                    ...(dsMeta ? [dsMeta] : []),
                    ...(verMeta ? [verMeta] : []),
                    repMeta!,
                  ]).terms ?? [])
                : undefined;
              return {
                id: r.id,
                version: r.version,
                kind: r.kind,
                availability: r.availability,
                mediaType: r.mediaType,
                ...(!withheld && (!isPublic || isRemote) && r.location
                  ? { location: r.location }
                  : {}),
                ...(repTerms !== undefined ? { terms: repTerms } : {}),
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
        } else if (typeof args.query === 'string' && args.query.trim()) {
          toolOutput = await findEverywhere(deps, args.query.trim(), args.dataset);
        } else {
          const { federation, ...catalogs } = await deps.store.list();
          toolOutput = {
            catalogs,
            federation,
            note: 'To find a table by its subject in every catalog, call catalog_browse with query and no catalogId.',
          };
        }
      } else if (toolName === 'catalog_read') {
        const readReq = await resolveReadArguments(args, deps);
        const read = await readWhatFits(deps, readReq);
        const { snapshot } = origin ? await resolveCatalogSnapshot(deps, readReq.catalogId) : {};
        toolOutput = withPlainRows(withRowPages(read, snapshot, readReq, args, origin));
      } else if (toolName === 'catalog_query') {
        const resolved = await resolveQueryArguments(args, deps);
        if (resolved.mode === 'sql') {
          const { snapshot } = resolved;
          const answer = await deps.access.sql(resolved.req).catch((error: unknown) => {
            throw snapshot ? namesPutRight(error, snapshot, resolved.req.sql) : error;
          });
          toolOutput =
            origin && snapshot
              ? {
                  ...plainJson(answer),
                  pagesForPeople: answerPages(
                    origin,
                    snapshot,
                    resolved.req.sql,
                    resolved.req.bindings,
                  ).pages,
                  ...saidCounts(origin, snapshot, resolved.req, plainJson(answer)?.columns),
                }
              : answer;
        } else {
          toolOutput = await deps.access.query(resolved.req);
        }
      } else if (toolName === 'catalog_row_action') {
        if (!deps.access.rowAction) {
          fail(
            'action_unavailable',
            'This server does not have rowAction support configured.',
            501,
          );
        }
        const actionReq = await resolveRowActionArguments(args, deps);
        const outcome = await deps.access.rowAction(actionReq);
        toolOutput = withPlainRows(
          outcome.status === 'missing' && actionReq.action?.kind === 'follow_relationship'
            ? { ...outcome.toJSON(), note: noMatchWords }
            : outcome,
        );
      } else if (toolName === 'catalog_ontology') {
        if (
          args.concept !== undefined &&
          (typeof args.concept !== 'string' || args.concept.length > 2048)
        ) {
          fail(
            'invalid_request',
            "catalog_ontology 'concept' must be a string of at most 2048 characters.",
            400,
          );
        }
        if (
          args.catalogId !== undefined &&
          (typeof args.catalogId !== 'string' || args.catalogId.length > 2048)
        ) {
          fail(
            'invalid_request',
            "catalog_ontology 'catalogId' must be a string of at most 2048 characters.",
            400,
          );
        }
        if (args.kind !== undefined && args.kind !== 'identifier' && args.kind !== 'attribute') {
          fail(
            'invalid_request',
            "catalog_ontology 'kind' must be 'identifier' or 'attribute'.",
            400,
          );
        }
        if (args.sharedOnly !== undefined && typeof args.sharedOnly !== 'boolean') {
          fail('invalid_request', "catalog_ontology 'sharedOnly' must be a boolean.", 400);
        }
        if (args.view !== undefined && args.view !== 'index') {
          fail('invalid_request', "catalog_ontology 'view' must be 'index'.", 400);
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
            fail(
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

        const { allFailed, result, unavailable } = await loadCrossStackOntologyData(
          deps.store,
          {
            concept: conceptArg,
            concepts: conceptsArg,
            catalogId: catalogArg,
            kind: kindArg,
            sharedOnly,
            view: viewArg,
          },
          { signal: deps.signal },
        );
        const structuredContent = {
          status: allFailed ? 'unavailable' : 'ok',
          ...result,
          unavailable,
        };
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
          fail(
            'result_budget',
            'The ontology response exceeds the MCP result byte budget. Pass view: "index" or narrow with concepts: [...], catalogId, or concept.',
            413,
          );
        }
        return resultBudget(response);
      } else if (toolName === 'catalog_search') {
        if (isNonPublicAudience(args) || hasRefusedVisibilityRankFilter(args)) {
          fail('disclosure_refused', 'Access to this index resource was refused.', 403);
        }
        if (args.typoMode !== undefined && !isValidTypoMode(args.typoMode)) {
          fail('invalid_search_request', 'typoMode must be "suggest", "off", or "rewrite".', 400);
        }
        if (args.regex !== undefined && !isValidSafeRegex(args.regex)) {
          fail(
            'invalid_search_request',
            'regex must be 1 to 128 characters, valid syntax, and contain no backreferences or lookarounds.',
            400,
          );
        }
        if (!deps.searchEngine?.isConfigured() && !deps.rowSearch) {
          fail('search_unavailable', 'SereneDB search is not configured on this instance.', 503);
        }
        const hasCatalogId = args.catalogId !== undefined;
        const hasCatalogIds = !hasCatalogId || args.catalogIds !== undefined;
        if (hasCatalogId && hasCatalogIds) {
          fail('invalid_search_request', 'Specify either catalogId or catalogIds, not both.', 400);
        }
        if (hasCatalogIds) {
          const rawIds = args.catalogIds ?? 'all';
          const snapshots: CatalogSnapshot[] = [];
          const preSkipped: Array<{ catalogId: string; reason: string }> = [];
          let explicitCatalogIds = false;
          if (rawIds === 'all') {
            const listed = await deps.store.list(deps.signal);
            const allListed = Array.isArray(listed) ? listed : (listed?.catalogs ?? []);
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
              else if (isHttpErrorLike(res.reason) && res.reason.code === 'server_busy')
                busyRetries.push(id);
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
              fail(
                entries.length > 0 ? 'catalog_unavailable' : 'search_not_indexed',
                entries.length > 0
                  ? 'No registered catalogs could be loaded for cross-catalog search.'
                  : 'No searchable catalogs are registered.',
                entries.length > 0 ? 503 : 400,
              );
            }
          } else if (
            Array.isArray(rawIds) &&
            rawIds.length >= 1 &&
            rawIds.length <= MAX_FEDERATED_COLLECTIONS
          ) {
            explicitCatalogIds = true;
            const seen = new Set<string>();
            for (const item of rawIds) {
              if (typeof item !== 'string' || !item.trim()) {
                fail(
                  'invalid_search_request',
                  'Each entry in catalogIds must be a non-empty string.',
                  400,
                );
              }
              const trimmed = item.trim();
              if (seen.has(trimmed)) {
                fail(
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
            fail(
              'invalid_search_request',
              `catalogIds must be "all" or an array of 1 to ${MAX_FEDERATED_COLLECTIONS} catalog IDs.`,
              400,
            );
          }
          const engine =
            snapshots.some((snap) => snap.rowSearchUrl) && deps.rowSearch
              ? deps.rowSearch
              : deps.searchEngine;
          if (!engine?.isConfigured()) {
            fail('search_unavailable', 'SereneDB search is not configured on this instance.', 503);
          }
          if (!engine.searchAll) {
            fail('search_error', 'Cross-catalog search is unavailable on this engine.', 501);
          }
          const searchOut = await engine.searchAll(args as SereneDbSearchRequestInput, {
            snapshots,
            explicitCatalogIds,
            signal: deps.signal,
          });
          const told = withoutScopes(searchOut);
          toolOutput =
            preSkipped.length > 0
              ? {
                  ...told,
                  skippedCatalogs: [
                    ...preSkipped,
                    ...(Array.isArray(searchOut.skippedCatalogs) ? searchOut.skippedCatalogs : []),
                  ],
                }
              : told;
        } else {
          const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId.trim() : '';
          if (!rawCatalogId) {
            fail('invalid_search_request', 'catalogId is required for catalog_search.', 400);
          }
          const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
          const targetSnap = resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId));
          const engine =
            targetSnap.rowSearchUrl && deps.rowSearch ? deps.rowSearch : deps.searchEngine;
          if (!engine?.isConfigured()) {
            fail('search_unavailable', 'SereneDB search is not configured on this instance.', 503);
          }
          toolOutput = await withSearchReadFallback(targetSnap, args.dataset, () =>
            engine.search(args as SereneDbSearchRequestInput, {
              snapshot: targetSnap,
              audience: targetSnap.audience,
              signal: deps.signal,
            }),
          );
        }
      } else if (toolName === 'catalog_facets') {
        if (isNonPublicAudience(args) || hasRefusedVisibilityRankFilter(args)) {
          fail('disclosure_refused', 'Access to this index resource was refused.', 403);
        }
        const facetArgs = normalizeNumericHistogramFloats(args);
        if (facetArgs.minCellCount !== undefined && !isValidMinCellCount(facetArgs.minCellCount)) {
          fail('invalid_search_request', 'minCellCount must be an integer from 1 to 10000.', 400);
        }
        if (
          facetArgs.dateIntervals !== undefined &&
          !isValidDateIntervals(facetArgs.dateIntervals)
        ) {
          fail(
            'invalid_search_request',
            'dateIntervals must map up to 4 field names to year, quarter, month, week, or day.',
            400,
          );
        }
        if (
          facetArgs.numericHistograms !== undefined &&
          !isValidNumericHistograms(facetArgs.numericHistograms)
        ) {
          fail(
            'invalid_search_request',
            'numericHistograms must map up to 4 field names to { bins?: 1..64, min?, max? }.',
            400,
          );
        }
        if (!deps.searchEngine?.isConfigured() && !deps.rowSearch) {
          fail('search_unavailable', 'SereneDB search is not configured on this instance.', 503);
        }
        const rawCatalogId =
          typeof facetArgs.catalogId === 'string' ? facetArgs.catalogId.trim() : '';
        if (!rawCatalogId) {
          fail('invalid_search_request', 'catalogId is required for catalog_facets.', 400);
        }
        const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
        const targetSnap = resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId));
        const engine =
          targetSnap.rowSearchUrl && deps.rowSearch ? deps.rowSearch : deps.searchEngine;
        if (!engine?.isConfigured()) {
          fail('search_unavailable', 'SereneDB search is not configured on this instance.', 503);
        }
        toolOutput = await engine.facets(facetArgs as SereneDbSearchRequestInput, {
          snapshot: targetSnap,
          audience: targetSnap.audience,
        });
      } else if (toolName === 'catalog_passages') {
        // Fail closed 403 disclosure_refused strictly before 413, validation, or catalog lookup.
        if (isNonPublicAudience(args) || hasRefusedVisibilityRankFilter(args)) {
          fail('disclosure_refused', 'Access to this index resource was refused.', 403);
        }
        const { catalogId: rawCatalogIdValue, ...passageArgs } = args;
        if (!isWithinJsonByteCap(passageArgs, SEARCH_QUERY_BYTES_CAP)) {
          fail(
            'invalid_search_request',
            `catalog_passages request exceeds the ${SEARCH_QUERY_BYTES_CAP}-byte limit.`,
            413,
          );
        }
        const rawCatalogId = typeof rawCatalogIdValue === 'string' ? rawCatalogIdValue.trim() : '';
        if (!rawCatalogId) {
          fail('invalid_search_request', 'catalogId is required for catalog_passages.', 400);
        }
        if (!isValidPassagesBody(passageArgs)) {
          fail('invalid_search_request', 'Passages request failed validation.', 400);
        }
        const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
        const targetSnap =
          resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId, deps.signal));
        const engine =
          targetSnap.rowSearchUrl && deps.rowSearch ? deps.rowSearch : deps.searchEngine;
        if (typeof engine?.passages !== 'function') {
          fail(
            'search_not_supported',
            "This catalog's search engine does not support passage search.",
            501,
          );
        }
        const passagesRaw = await engine.passages(
          passageArgs as unknown as PassagesSearchRequestInput,
          {
            snapshot: targetSnap,
            audience: targetSnap.audience,
            signal: deps.signal,
          },
        );
        toolOutput = withLimits(passagesRaw);
      } else if (toolName === 'catalog_resolve_key') {
        if (!deps.exactResolve) {
          fail(
            'search_not_supported',
            'Exact-key resolution is not configured on this instance.',
            501,
          );
        }
        const rawCatalogId = typeof args.catalogId === 'string' ? args.catalogId.trim() : '';
        if (!rawCatalogId) {
          fail('invalid_search_request', 'catalogId is required for catalog_resolve_key.', 400);
        }
        const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
        const targetSnap =
          resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId, deps.signal));
        toolOutput = await deps.exactResolve.resolve(args as unknown as ExactResolveRequestInput, {
          snapshot: targetSnap,
          audience: targetSnap.audience,
          signal: deps.signal,
        });
      } else if (MCP_GRAPH_TOOLS.some((t) => t.name === toolName)) {
        if (!deps.graphQuery) {
          fail('search_not_supported', 'Graph query is not configured on this instance.', 501);
        }
        // The SDK checks the call structure. Check the tool's arguments before reading a catalog.
        const tool = MCP_GRAPH_TOOLS.find(({ name }) => name === toolName);
        const analytics = graphAnalytics.find((t) => 'catalog_' + t.capability === toolName);
        if (isNonPublicAudience(args)) fail('disclosure_refused', 'Graph access refused.', 403);
        const { catalogId: _catalog, ...rawGraphArgs } = args;
        const graphArgs = analytics
          ? normalizeAnalyticsFloatFields(analytics, rawGraphArgs)
          : rawGraphArgs;
        const schemaArgs = analytics ? { catalogId: args.catalogId, ...graphArgs } : args;
        if (
          !tool ||
          typeof args.catalogId !== 'string' ||
          !validateJsonSchema(tool.inputSchema, schemaArgs) ||
          (toolName === 'catalog_graph_neighbors' &&
            !validEdgeTypeLimit(args, LIMITS.graphMaxNeighbors)) ||
          !(analytics ? validAnalytics(analytics, graphArgs) : validGraphClocks(args)) ||
          (args.fsgxPolicy !== undefined && !isFsgxPolicy(args.fsgxPolicy))
        ) {
          fail(
            'invalid_search_request',
            'Check the graph arguments. Put traversal filters inside fsgxPolicy.',
            400,
          );
        }
        const rawCatalogId = args.catalogId.trim();
        const resolved = await resolveCatalogSnapshot(deps, rawCatalogId);
        const snapshot =
          resolved.snapshot ?? (await deps.store.snapshot(rawCatalogId, deps.signal));
        const options = { snapshot, audience: snapshot.audience, signal: deps.signal };
        if (analytics) {
          if (!deps.graphQuery.analytics)
            fail('search_not_supported', 'Graph analytics unavailable.', 501);
          toolOutput = await deps.graphQuery.analytics(analytics.capability, graphArgs, options);
        } else
          toolOutput =
            toolName === 'catalog_graph_neighbors'
              ? await deps.graphQuery.neighbors(
                  args as unknown as GraphNeighborsRequestInput,
                  options,
                )
              : await deps.graphQuery.paths(args as unknown as GraphPathsRequestInput, options);
      } else {
        throw rpcError(ErrorCode.MethodNotFound, `Unknown MCP tool: ${String(toolName)}`);
      }

      if (toolName === 'catalog_search')
        toolOutput = withLimits(withHitPages(toolOutput, origin) as object);
      const structured =
        toolOutput && typeof (toolOutput as any).toJSON === 'function'
          ? ((toolOutput as any).toJSON() as Record<string, unknown>)
          : (toolOutput as Record<string, unknown>);

      const told =
        toolName === 'catalog_read' ||
        toolName === 'catalog_query' ||
        toolName === 'catalog_passages'
          ? withShortValues(structured)
          : structured;
      const finalTold =
        toolName === 'catalog_passages' && utf8ByteLength(JSON.stringify(told ?? null)) > 65_536
          ? capPassageMcpOutput(told)
          : told;
      const result = {
        content: [{ type: 'text' as const, text: JSON.stringify(finalTold) }],
        structuredContent: finalTold,
      };
      return result;
    } catch (error) {
      if (isHttpErrorLike(error))
        return failed({
          ...error.data,
          code: error.code,
          message: error.message,
          status: error.status,
        });
      if (
        error &&
        typeof error === 'object' &&
        'name' in error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      )
        return failed({
          code: 'deadline',
          message: 'The request timed out before it finished. Try again with a narrower query.',
          status: 504,
        });
      /* A wait that ran out has a number too, but above zero. */
      if (
        error &&
        typeof error === 'object' &&
        typeof (error as { code?: unknown }).code === 'number' &&
        (error as { code: number }).code < 0
      )
        throw error;
      return failed({
        code: 'internal_error',
        message: 'The request could not be completed safely.',
        status: 500,
      });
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

export const GET: APIRoute = ({ request, locals }) =>
  withApi(async () => {
    /* A client that asks to listen for events is told there are none, as the MCP transport requires. */
    if (request?.headers.get('accept')?.includes('text/event-stream'))
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    const [searchConfigured, exactResolveConfigured, graphConfigured] = await Promise.all([
      resolveSearchConfigured(locals),
      resolveExactResolveConfigured(locals),
      resolveGraphConfigured(locals),
    ]);
    const activeTools = activeToolsForCapabilities({
      search: searchConfigured,
      exactResolve: exactResolveConfigured,
      graph: graphConfigured,
    });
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
    const [container, searchConfigured, exactResolveConfigured, graphConfigured] =
      await Promise.all([
        resolveRequestContainer(locals),
        resolveSearchConfigured(locals),
        resolveExactResolveConfigured(locals),
        resolveGraphConfigured(locals),
      ]);
    const message: unknown = await body(request);
    const reply = await handleMcpRequest(message, {
      access: container.catalogService as unknown as McpDeps['access'],
      store: container.catalogService,
      searchEngine: container.searchEngine,
      rowSearch: container.rowSearch,
      exactResolve: container.exactResolve,
      graphQuery: container.graphQuery,
      searchConfigured,
      exactResolveConfigured,
      graphConfigured,
      signal: request.signal,
      requestUrl: request.url,
    });
    /* A notification has no id and gets no answer, only word that it arrived. */
    const heard =
      !reply.error &&
      message !== null &&
      typeof message === 'object' &&
      !Object.hasOwn(message, 'id');
    return heard ? new Response(null, { status: 202 }) : json(reply);
  });
