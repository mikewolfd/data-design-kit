/** Direct DDK facts, plus the viewer's bounded read requests and exact-value transport. */
import type { SortAs } from './order';
import type { SourceGapRecord, AvailabilitySummary } from './source-gaps';
export type ExactNumber = { $number: string };
export type EscapedObject = { $object: [string, ExactValue][] };
export type ExactValue =
  | null
  | boolean
  | string
  | number
  | ExactNumber
  | EscapedObject
  | ExactValue[]
  | { [key: string]: ExactValue };
export type ExactObject = { [key: string]: ExactValue };
export type FieldStep = { field: string } | { each: true };
export type FieldPath = FieldStep[];
export type RecordRef = { uri: string; sha256?: string };
export type ExactReference = { scheme: string; authority: string; value: ExactValue };
export type CatalogField = {
  name: string;
  logicalType?: string;
  physicalType?: string;
  description?: string;
  businessName?: string;
  required?: boolean;
  nullable?: boolean;
  properties?: CatalogField[];
  items?: CatalogField;
  [key: string]: unknown;
};
export type CatalogImport = {
  id: string;
  audience: 'local' | 'public';
  lockSha256: string;
};
export type CatalogConceptField = {
  catalog?: string;
  dataset: string;
  path: FieldPath;
};
export type CatalogConcept = {
  concept: string;
  definition: string;
  conceptKind?: 'identifier' | 'attribute';
  iriTemplate?: string;
  fields: CatalogConceptField[];
  description?: string;
  exactMatch?: string[];
  closeMatch?: string[];
  canonicalUrls?: string[];
};
export type CatalogPurposeDescription = {
  purpose?: string;
  usage?: string;
  limitations?: string;
};
export type CatalogAgentContext = {
  instructions?: string;
  verifiedStatements?: { question: string; [key: string]: unknown }[];
  constraints?: { constraint: string; [key: string]: unknown }[];
};
export type CatalogDatasetContract = {
  description?: CatalogPurposeDescription;
  context?: CatalogAgentContext;
  slaProperties?: { property: string; value: unknown; [key: string]: unknown }[];
  tags?: string[];
  canonicalUrls?: string[];
};
export type CatalogDatasetOrigin =
  'publisher' | 'third_party' | 'rule' | 'human' | 'derived' | 'model';
export type DatasetSeriesEdition = string | number;
export type CatalogDatasetSeriesRef = {
  id: string;
  edition: DatasetSeriesEdition;
  title?: string;
};
export type DatasetSeriesMember = {
  dataset: string;
  edition: DatasetSeriesEdition;
};
export type DatasetSeries = {
  id: string;
  title?: string;
  members: DatasetSeriesMember[];
};
export type CatalogDataset = {
  alias: string;
  id: string;
  title?: string;
  rowMeaning?: string;
  role?: string;
  layer?: string;
  origin?: CatalogDatasetOrigin;
  model?: {
    id: string;
    version: string;
    configurationSha256?: string;
    review?: string;
    reviewer?: string;
  };
  methodColumn?: string;
  status?: string;
  description?: string;
  tags?: string[];
  context?: CatalogAgentContext;
  contract?: CatalogDatasetContract;
  series?: CatalogDatasetSeriesRef;
  definition: {
    contractId: string;
    version: string;
    object: string;
    source: RecordRef & { sha256: string };
  };
};
export type CatalogCoverageKind =
  'true_range' | 'window' | 'sampled' | 'derived' | 'not_a_range' | 'empty';
export type CatalogCoverageStage =
  'expected' | 'discovered' | 'fetched' | 'extracted' | 'published';
export type CatalogCoverageBounds = {
  field: string;
  min: string | number | ExactNumber;
  max: string | number | ExactNumber;
};
export type CatalogVersionDates = {
  publishedAt?: string;
  retrievedAt?: string;
  sourceUpdatedAt?: string;
};
export type CatalogVersion = {
  id: string;
  dataset: string;
  reference?: ExactReference;
  referenceDisclosure?: 'withheld';
  retention: 'present' | 'missing' | 'unknown';
  scope: string;
  record: RecordRef;
  sources: string[];
  dates?: CatalogVersionDates;
  coverage?: {
    scope: string;
    unit: string;
    status: string;
    kind?: CatalogCoverageKind;
    stage?: CatalogCoverageStage;
    observed?: ExactValue;
    expected?: ExactValue;
    bounds?: CatalogCoverageBounds;
    record: RecordRef;
  }[];
};
export type CatalogRepresentationMember = {
  path: string;
  sha256?: string;
  byteSize?: number;
  rowCount?: number;
  rowRange?: [number, number];
  partitionValues?: Record<string, string>;
};
export type CatalogRepresentation = {
  id: string;
  version: string;
  kind: 'file' | 'table' | 'service';
  availability: 'available' | 'unavailable' | 'unknown';
  sourceMode?: 'pinned' | 'live_external';
  location?: string;
  mediaType?: string;
  byteSize?: number;
  rowCount?: number;
  members?: CatalogRepresentationMember[];
  record: RecordRef;
};
export type UnresolvedRelationshipReason =
  'scope_boundary' | 'design_optional' | 'polymorphic_key' | 'publisher_defect' | 'unmeasured';
export type CatalogRelationshipJoinMetrics = {
  matchedRows?: number;
  totalSourceRows?: number;
  floorPct?: number | ExactNumber;
  basis: string;
  record: RecordRef;
};
export type RelationshipWhenClause = {
  field: string;
  equals: string | number | boolean | ExactNumber;
};
export type RelationshipWhenDiscriminator =
  RelationshipWhenClause | { all: RelationshipWhenClause[] };
export type CatalogRelationship = {
  id: string;
  when?: RelationshipWhenDiscriminator;
  source: {
    dataset: string;
    paths: FieldPath[];
    when?: RelationshipWhenDiscriminator;
  };
  target:
    | {
        catalog?: string;
        dataset: string;
        paths: FieldPath[];
        when?: RelationshipWhenDiscriminator;
        external?: never;
      }
    | {
        external: string;
        externalDataset?: string;
        externalKeyFields?: string[];
        limitations?: string;
        when?: RelationshipWhenDiscriminator;
        catalog?: never;
        dataset?: never;
        paths?: never;
      };
  match: string;
  rule?: { id: string; version: string };
  cardinality: string;
  scope: string;
  resolution: string;
  unresolvedReason?: UnresolvedRelationshipReason;
  joinMetrics?: CatalogRelationshipJoinMetrics;
  meaning: string;
  nulls: string;
  scopeDescription?: string;
};
export type CatalogRecipeInput = string | { catalog: string; dataset: string };
export type CatalogRecipe = {
  id: string;
  title?: string;
  notes?: string[];
  sql: string;
  dialect: string;
  inputs: Record<string, CatalogRecipeInput>;
  relationships: string[];
  contextualRelationships?: string[];
  parameters: Record<string, unknown>;
  parameterOrder?: string[];
  resultGrain?: string;
  resultDataset?: string;
};
export type CatalogProductionStep = {
  id: string;
  kind: 'sql' | 'view' | 'function' | 'export' | 'report';
  sqlSha256?: string;
  function?: string;
};
export type CatalogProduction = {
  alias: string;
  kind?: 'component' | 'design' | 'job';
  identity: { id: string; version: string };
  definition: RecordRef;
  inputs: string[];
  outputs: string[];
  steps?: CatalogProductionStep[];
};
export type CatalogCheck = {
  subject: string;
  rule: { id: string; version: string };
  evaluator: { id: string; version: string };
  scope: string;
  status: 'passed' | 'failed' | 'unknown' | 'not_run';
  record?: RecordRef;
  reason?: string;
};
export type CatalogAudience = 'public' | 'local';
export type Catalog = {
  specVersion: '0.1';
  kind: 'catalog';
  id: string;
  version: string;
  audience: CatalogAudience;
  project: { id: string; version: string };
  imports?: Record<string, CatalogImport>;
  concepts?: CatalogConcept[];
  sourceInventory: { uri: string; sha256: string; role: string }[];
  sourceGaps?: SourceGapRecord[];
  availabilitySummaries?: Record<string, AvailabilitySummary>;
  adapters: { id: string; version: string; [key: string]: unknown }[];
  products: {
    id: string;
    alias: string;
    name?: string;
    version: string;
    description?: string | { purpose?: string; [key: string]: unknown };
    disclosure?: string;
    definition: RecordRef;
    ports: { dataset: string; direction: string; [key: string]: unknown }[];
  }[];
  datasets: CatalogDataset[];
  identities: {
    dataset: string;
    kind: string;
    scope: string;
    meaning: string;
    fields: { path: FieldPath; virtual: boolean; physicalType: string }[];
  }[];
  relationships: CatalogRelationship[];
  recipes: CatalogRecipe[];
  versions: CatalogVersion[];
  sources: {
    id: string;
    reference: ExactReference;
    content?: ExactReference;
    outcome: string;
    scope: string;
    record: RecordRef;
  }[];
  representations: CatalogRepresentation[];
  releases: {
    id: string;
    reference: ExactReference;
    members: string[];
    membership: 'complete' | 'partial' | 'unknown';
    record: RecordRef;
  }[];
  selections: {
    authority: string;
    purpose: string;
    release: string;
    observedAt: string;
    record: RecordRef;
  }[];
  runs: {
    id: string;
    reference: ExactReference;
    inputs: string[];
    outputs: string[];
    outcome: string;
    observedAt: string;
    record: RecordRef;
    inputCoverage: { status: string; scope: string };
    functions?: {
      name: string;
      version: string;
      kind: 'table' | 'scalar';
      sha256: string;
      repeatable: boolean;
      steps?: string[];
      outputs?: string[];
      queries?: string[];
    }[];
    [key: string]: unknown;
  }[];
  checks: CatalogCheck[];
  files: { path: string; role: string; sha256: string }[];
  productions: CatalogProduction[];
  series?: DatasetSeries[];
  currentSelection?: { authority: string; purpose: string };
  extensions?: Record<string, unknown>;
  disclosurePolicy?: RecordRef;
};
export type ReportCheck = {
  id: string;
  requirement: string;
  group: string;
  subject: string;
  status: 'passed' | 'failed' | 'unknown' | 'not_run';
  required: boolean;
  applicable: boolean;
  evidence: 'declared' | 'inferred' | 'executed';
  reason?: string;
  diagnostics: unknown[];
  evidenceRecords?: unknown[];
};
export type CatalogReport = {
  specVersion: '0.1';
  kind: 'report';
  id: string;
  version: string;
  decision: 'passed' | 'failed' | 'incomplete' | 'error';
  checks: ReportCheck[];
  checksDeferred?: boolean;
  checkCount?: number;
  scope: Record<string, unknown>;
  coverage: Record<string, unknown>;
  lock: { verified: boolean; path?: string };
  tools: Record<string, unknown>;
  operationalErrors: unknown[];
  limits: Record<string, unknown>;
  [key: string]: unknown;
};
export type CatalogIcebergSnapshotPin = {
  tableName?: string;
  tableUuid?: string;
  metadataLocation: string;
  metadataSha256: string;
  snapshotId: number;
  schemaId: number;
  manifestList: string;
  remoteKey?: string;
};
export type CatalogLock = {
  specVersion: '0.1';
  kind: 'lock';
  id: string;
  version: string;
  project: string;
  files: { path: string; sha256: string; role: string; identity?: string }[];
  tools: Record<string, unknown>;
  standards: Record<string, string>;
  icebergSnapshots?: CatalogIcebergSnapshotPin[];
  extensions?: Record<string, unknown>;
  catalogOptions?: { audience: 'public' | 'local'; exports: string[]; [key: string]: unknown };
};
export type KeyEncoding = 'raw' | 'at' | 'hex' | 'colon';
export type KeyCardinality = 'one-to-one' | 'one-to-many' | 'partial' | 'many-to-many';
export type GraphDirection = 'out' | 'in' | 'both';
/** One row in a catalog's index of links: its dataset and the values of its key, in order. */
export interface GraphNodeRefInput {
  dataset: string;
  key: (string | number)[];
}
export type SearchGraphCapability =
  | 'sparse'
  | 'hybrid'
  | 'facets'
  | 'dates'
  | 'cursors'
  | 'exact_resolve'
  | 'graph_neighbors'
  | 'graph_paths';

export type RowSearchTableOffer = {
  dataset: string;
  title?: string;
  text?: string[];
  identifiers?: string[];
  group_by?: string;
  recencyPolicy?: 'none' | 'hyperbolic';
  date?: string;
  link?: string;
  facets?: string[];
  metadataFields?: string[];
  suggestFilters?: Record<string, string[]>;
};

export type ExactKeyLookupIndexOffer = {
  name: string;
  fields: string[];
  keyEncoding: KeyEncoding;
  cardinality: KeyCardinality;
};

export type ExactKeyTableOffer = {
  dataset: string;
  datasetId?: string;
  versionId?: string;
  hashShardCount?: number;
  shardHashAlgorithm?: string;
  lookupIndexes: ExactKeyLookupIndexOffer[];
  statusField?: string;
  successorField?: string;
  payloadFields?: string[];
};

export type GraphNodeTableOffer = {
  label?: string;
  nodeIndex: number;
  external: boolean;
  dataset: string;
  datasetId?: string;
  versionId?: string;
  catalog?: string;
  key: string[];
};

export type GraphEdgeTypeOffer = {
  edgeTypeId: number;
  id: string;
  origin: 'catalog' | 'federation' | 'derived';
  sourceNode: number;
  targetNode: number;
  sourceWhen: RelationshipWhenDiscriminator | null;
  targetWhen: RelationshipWhenDiscriminator | null;
  crossCatalogStub: boolean;
};

export type GraphIndexOffer = {
  catalog: string;
  url: string;
  schemaVersion: 'ddk-graph-index-v1';
  hasExtMeta?: boolean;
  nodeTables: GraphNodeTableOffer[];
  edgeTypes: GraphEdgeTypeOffer[];
};

export type BrowserGraphOffer = {
  catalog: string;
  url: string;
  format: string;
  maxBytes: number;
  sha256?: string;
};

/** A publisher's public website. */
export type Website = {
  url: string;
  title: string;
  description?: string;
  /** The address of a square image. */
  logo?: string;
};
export type CatalogSummary = {
  id: string;
  catalogId?: string;
  title: string;
  description: string;
  /** The publisher's own website, when the published list states one. */
  website?: Website;
  mode: 'fixture' | 'application';
  exampleData?: 'synthetic' | 'authored';
  audience: 'public' | 'local';
  admission?: 'not_loaded' | 'admitted';
  searchCollection?: string;
  exactKeyUrl?: string;
  graphIndexUrl?: string;
  browserGraph?: BrowserGraphOffer;
  capabilities?: {
    read?: boolean;
    structuredRead?: boolean;
    query?: boolean;
    search?: boolean;
    rowAction?: boolean;
    exactResolve?: boolean;
    graph?: boolean;
  };
};
export type CatalogListResult = {
  catalogs: CatalogSummary[];
  unavailable: { id: string; code: string; reason: string }[];
};
export type SearchLocator = {
  catalogId: string;
  catalogTitle?: string;
  dataset: string;
  datasetId?: string;
  kind?: 'dataset_overview';
  primaryKey?: ExactObject;
  versionId: string | null;
};
export type SearchSourceMapTarget = {
  dataset: string;
  searchCollection?: string;
  sourceUrlField?: string;
  allowSnippetFields?: string[];
  allowPageOffsetColumns?: string[];
  keyFields?: string[];
  keyEncoding?: 'colon' | 'at' | 'hex' | 'raw';
  directTextFields?: string[];
  snippetSourceFields?: Record<string, string[]>;
  derivedFieldSources?: Record<string, string[]>;
};
/** The public list of catalogs a site was given, for others to read too. */
export type PublishedList = { title: string; url: string };
export type FederationPin = CatalogImport & { registration: string };
export type FederationEndpoint = CatalogRelationship['source'] & {
  pin: FederationPin;
  select?: string[];
};
export type FederationLink = {
  id: string;
  source: FederationEndpoint;
  target: FederationEndpoint;
  origin?: 'federation' | 'derived';
  concept?: string;
};
export type CatalogSnapshot = CatalogSummary & {
  federation?: { digest: string; pin: FederationPin; links: FederationLink[]; list: PublishedList };
  catalog: Catalog;
  report: CatalogReport;
  lock: CatalogLock;
  identity: { catalogSha256: string; reportSha256: string; lockSha256: string };
  capabilities: {
    read: boolean;
    /** Structured presets require an explicit true capability. */
    structuredRead?: boolean;
    query: boolean;
    sql?: boolean;
    /** The reader's browser may work answers out from the publisher's files, where this server can't. */
    inBrowser?: boolean;
    /** A small query server answers assistants. Pages for people use the reader's browser instead. */
    assistantSql?: boolean;
    evidence?: boolean;
    search?: boolean;
    rowAction?: boolean;
    exactResolve?: boolean;
    graph?: boolean;
    rowActionKinds?: readonly string[];
    readDatasetIds?: readonly string[];
    queryRecipeIds?: readonly string[];
    description?: string;
    reason?: string;
  };
  definitions: Record<string, CatalogField>;
  searchCollection?: string;
  searchSourceMap?: Record<string, string | SearchSourceMapTarget>;
  /** The address of the catalog's own row search. */
  rowSearchUrl?: string;
  /** Columns offered by the selected federation for this row search endpoint. */
  rowSearchTables?: readonly RowSearchTableOffer[];
  /** The address of the catalog's exact-key lookup index. */
  exactKeyUrl?: string;
  /** The address of the catalog's graph traversal index. */
  graphIndexUrl?: string;
  /** Whether the selected federation offer advertises extended graph metadata. */
  graphIndexHasExtMeta?: boolean;
  /** Optional HTTPS-only downloadable browser graph descriptor. */
  browserGraph?: BrowserGraphOffer;
  sourceGaps?: SourceGapRecord[];
  availabilitySummaries?: Record<string, AvailabilitySummary>;
};
export type ExactBinding = {
  datasetId: string;
  versionId: string;
  representationId: string;
  releaseId?: string;
};
export type ReadRequest = ExactBinding & {
  catalogId: string;
  catalogSha256: string;
  cursor?: string;
  /** Where to start when there is no cursor for this exact request. */
  offset?: number;
  limit?: number;
  /** Answer at once, with the size of each column, when the file says the page would be far too large to send. */
  refuseLarge?: boolean;
  columns?: string[];
  /** `contains` finds text anywhere in a text column, whatever its capital letters. It has to read the whole column.
   * `zip5` finds the ZIP Codes that start with these five digits, with or without the last four. */
  filters?: {
    column: string;
    op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'contains' | 'zip5';
    value: unknown;
  }[];
  /** `as` puts text in the order of the dates, numbers or words it holds, however they are written. */
  sort?: { column: string; direction: 'asc' | 'desc'; as?: SortAs }[];
  filter?: { path: FieldPath; equals: ExactValue };
};
export type QueryRequest = {
  catalogId: string;
  catalogSha256: string;
  recipeId: string;
  bindings: Record<string, ExactBinding>;
  parameters: Record<string, ExactValue>;
  limit?: number;
  releaseId?: string;
};
export type SqlRequest = {
  catalogId: string;
  catalogSha256: string;
  bindings: Record<string, ExactBinding>;
  sql: string;
  limit?: number;
};
export type ReadResultError = {
  code: string;
  message: string;
  retryable: boolean;
  suggestion?: string;
};
export type ReadResult = {
  status: 'ok' | 'refused' | 'unknown';
  outcome?: 'complete' | 'more' | 'exhausted_empty' | 'ambiguous' | 'incomplete' | 'interrupted';
  reason?: string;
  error?: ReadResultError;
  binding: ExactBinding;
  rows: ExactObject[];
  columns: string[];
  returned: number;
  total?: number;
  hasMore?: boolean;
  continuation?: 'more' | 'complete' | 'unknown';
  nextCursor?: string;
  rowPositions?: number[];
  rowOrder?: 'source-row' | 'query-result';
  attempt?: RecordRef;
  transport: 'ddk-exact-json-v1';
  sourceMode?: 'pinned' | 'live_external';
  readEvidence?: {
    kind: 'fixture' | 'owner';
    consumed: ExactBinding;
    record?: RecordRef;
    details?: ExactObject;
  };
  release?: { id: string; membership: string; selected?: boolean };
};
export type QueryEngineProvenance = {
  id: string;
  version: string;
  binarySha256?: string;
};
export type QueryResult = Omit<ReadResult, 'binding'> & {
  bindings: Record<string, ExactBinding>;
  execution?: {
    kind: 'fixture' | 'owner';
    recipeId: string;
    sqlSha256: string;
    inputs: string[];
    contextualRelationships: string[];
    record?: RecordRef;
    engine?: QueryEngineProvenance;
    consumedBindings?: Record<string, ExactBinding>;
    elapsedMs?: number;
  };
};
export type EvidenceResult = {
  record: RecordRef;
  document: unknown;
  scope: string;
};

export * from './source-gaps';
export * from './row-actions';

/** A navigable view of a declared relationship, never persisted. */
export type RecordLink = {
  relationshipId: string;
  direction: 'forward' | 'reverse';
  origin?: 'catalog' | 'federation' | 'derived';
  concept?: string;
  targetCatalogId: string;
  targetCatalogSha256: string;
  catalogTitle: string;
  datasetTitle: string;
  binding: ExactBinding;
  sourceFields: string[];
  targetFields: string[];
  when?: RelationshipWhenDiscriminator;
  /** What has to agree, when it is not simply the whole of each value. */
  matching?: string;
};
