/** Self-contained client wire DTOs matching the Wave 3A+3B frozen contract byte-for-byte. */

export type ClientGraphNodeRefInput = {
  dataset: string;
  key: (string | number)[];
};

export type TableNotice = {
  catalogId: string;
  reason: string;
};

export type CoverageNoticeCode =
  | 'blocked_courts'
  | 'oira_exempt'
  | 'sampled_hcris'
  | 'subreg_cms_oig_gap'
  | 'k11_suppressed'
  | 'campaign_finance_notice';

export type CoverageNotice = {
  code: CoverageNoticeCode;
  label: string;
  detail: string;
  affectedDatasets?: string[];
  excludedCount?: number;
  statutoryCitation?: string;
};

export type Rule23FirewallState = {
  mode: 'official_only' | 'campaign_opt_in';
  excludedBundles?: string[];
  statutoryNotice?: string;
};

export type CoverageCandorMeta = {
  blocked_excluded_count?: number;
  rule23Firewall?: Rule23FirewallState;
  notices?: CoverageNotice[];
};

export type DisplayProvenanceTier = 'ASSERTED' | 'DERIVED' | 'HYPOTHESIS_SIGNAL';

export type DisplayProvenance = {
  tier: DisplayProvenanceTier;
  badgeLabel: string;
  label: string;
  showInDefaultCitizenUi: boolean;
  publishableAsFact: boolean;
  caveat: string;
  hypothesisBleedCount: number;
  calibratedFdr?: boolean;
  scoringMode?: string;
};

export type ProvenanceTierOrSuppressed = DisplayProvenanceTier | 'REVOKED' | 'WITHHELD';

export type SuggestRequestInput = {
  catalogId?: string;
  catalogIds?: string[] | 'all';
  dataset?: string;
  q: string;
  limit?: number;
  collections?: string[] | 'all';
  audienceScope?: 'public';
  audience_scope?: 'public';
};

export type SuggestTerm = {
  term: string;
  df: number;
  termId?: number;
};

export type DidYouMeanReplacement = {
  from: string;
  to: string;
  editDistance: number;
  df: number;
};

export type DidYouMeanSuggestion = {
  suggestedQuery: string;
  replacements: DidYouMeanReplacement[];
};

export type SuggestSource = 'sorted_vocab' | 'unsorted_vocab' | 'unavailable';

export type SuggestCollectionStatus = {
  prefixAvailable: boolean;
  vocabSorted: boolean;
  suggestSource: SuggestSource;
};

export type SuggestResponse = {
  schema_version: 'ddk-search-graph-v2';
  catalog: string;
  suggestions: SuggestTerm[];
  prefixAvailable: boolean;
  vocabSorted: boolean;
  suggestSource: SuggestSource;
  didYouMean?: DidYouMeanSuggestion | null;
  degraded?: boolean;
  degradedReason?: string;
  collections?: Record<string, SuggestCollectionStatus>;
};

export type RpqTier = 'asserted' | 'derived' | 'hypothesis';

export type RpqStepInput =
  | number
  | {
      predicate?: number;
      predicates?: number[];
      quantifier?: 'one' | 'opt' | 'star' | 'plus';
    };

export type GraphRpqRequest = {
  catalogId: string;
  action: 'rpq' | 'graph_rpq';
  startNode: number;
  targetNode: number;
  chainPredicates?: RpqStepInput[];
  numStates?: number;
  startMask?: number;
  acceptMask?: number;
  transitions?: Record<string, string>;
  minTier?: RpqTier;
  epochWindow?: { start: number; end: number };
  enforceEpochs?: boolean;
  currentOnly?: boolean;
  asOfYear?: number | null;
  minHops?: number;
  maxHops?: number;
  revokedNodes?: number[];
  includeQuarantined?: boolean;
  maxWaves?: number;
  audienceScope?: 'public';
};

export type GraphRpqWitness = {
  nodeIds: number[];
  edgePreds: number[];
  edgeTiers: RpqTier[];
  witnessTier: RpqTier;
  hopCount: number;
  epochIntersection: { start: number; end: number } | null;
  truncated: boolean;
};

export type GraphRpqResponse = {
  catalog: string;
  catalogSha256: string;
  status: 'matched' | 'unmatched' | 'truncated';
  highestTier: RpqTier | null;
  witness: GraphRpqWitness | null;
  truncated: boolean;
  visitedStates: number;
  assertedEvictions: number;
  droppedLowTier: number;
  revokedMasked: number;
  edgesScanned: number;
  wavesExpanded: number;
  dirGets: number;
  adjGets: number;
};

export type MacroSortBy =
  | 'bridge'
  | 'conflict'
  | 'curl'
  | 'curl_per_edge'
  | 'density'
  | 'k_core'
  | 'size'
  | 'surprise'
  | 'temporal_burst';

export type GraphMacroRequest = {
  catalogId: string;
  action: 'macro' | 'graph_macro';
  mode?: 'scan' | 'hotspots';
  sort_by?: MacroSortBy;
  top_k?: number;
  include_global_pills?: boolean;
  audienceScope?: 'public';
};

export type MacroSupernode = {
  comm_id: number;
  node_count: number;
  internal_edges: number;
  cut_edges: number;
  ext_super_neighbors: number;
  max_k_core: number;
  mean_k_core: number;
  conflict_edges: number;
  conflict_density: number;
  curl_energy: number;
  curl_energy_per_edge: number;
  curl_all_frac: number;
  bridge_entropy: number;
  temporal_burst: number;
  surprise_score: number;
  density: number;
  flags: number;
  sample_nodes: number[];
};

export type MacroSuperEdge = {
  src_comm: number;
  dst_comm: number;
  edge_count: number;
  flags: number;
};

export type GraphMacroResponse = {
  catalog: string;
  catalogSha256: string;
  provenance_tier: 'HYPOTHESIS_SIGNAL';
  atlas_source: 'fsma_macro_atlas' | 'fsga_macro_atlas';
  atlas_live_compatible: boolean;
  stpgc_beta1_invariant: boolean;
  nodes: number;
  edges: number;
  num_supernodes: number;
  num_super_edges: number;
  sort_by: MacroSortBy;
  top_k: number;
  stpgc: Record<string, unknown>;
  supernodes: MacroSupernode[];
  super_edges: MacroSuperEdge[];
  super_edges_total: number;
  global_predicate_pills: Array<{ predicate: number; count: number; [k: string]: unknown }>;
  global_churn_pills: Array<{ sample_nodes: number[]; [k: string]: unknown }>;
};

export type GraphAuditRequest = {
  catalogId: string;
  action: 'audit' | 'graph_audit';
  audience?: 'default' | 'citizen';
  audienceScope?: 'public';
};

export type GraphAuditResponse = {
  catalog: string;
  catalogSha256: string;
  schema_version: string;
  provenance_tier: 'DERIVED';
  displayProvenance: DisplayProvenance;
  sheafConflictCycles?: number;
  bitemporalGluingObstructions?: number;
  truncated?: boolean;
  truncated_reason?: string;
  summary?: Record<string, unknown>;
};

export type WitnessTarget =
  number | { dataset: string; key: string | number | (string | number)[] };

export type GraphWitnessPackRequest = {
  catalogId: string;
  action: 'witness-pack' | 'graph_witness_pack';
  targets: WitnessTarget[];
  budgetTokens?: number;
  maxHops?: number;
  maxEdges?: number;
  maxHubDegree?: number;
  format?: 'json' | 'markdown' | 'csv';
  audience?: 'default' | 'citizen';
  observed?: number;
  audienceScope?: 'public';
};

export type GraphWitnessPackResponse = {
  catalog: string;
  catalogSha256: string;
  schema_version: string;
  effective_provenance_tier: 'ASSERTED' | 'DERIVED' | 'HYPOTHESIS_SIGNAL' | 'REVOKED';
  displayProvenance: DisplayProvenance;
  provenanceSemiring?: Record<string, unknown>;
  withholdingGate?: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  truncated?: boolean;
  truncated_reason?: string;
  rendered?: string;
};

export type GraphHodgeCutSubgraphRequest = {
  catalogId: string;
  action: 'hodge-cut';
  mode: 'subgraph';
  nodeRefs: ClientGraphNodeRefInput[];
  maxHops?: 1 | 2;
  edgeIds?: string[];
  method?: 'auto' | 'exact' | 'jl';
  top_k: number;
  audienceScope?: 'public';
};

export type GraphHodgeCutEdge = {
  edge_idx: number;
  u: number;
  v: number;
  leverage: number;
  energy_drop: number;
  drop_fraction: number;
};

export type GraphHodgeCutResponse = {
  catalog: string;
  catalogSha256: string;
  total_energy: number;
  cyclic_energy: number;
  frustration_energy: number;
  cyclic_fraction: number;
  method_used: string;
  warnings?: string[];
  cuts: GraphHodgeCutEdge[];
};

export type GraphSparqlRequest = {
  catalogId: string;
  action: 'sparql';
  anchors: [number | null, number | null, number | null] | Record<string, number>;
  p1?: number;
  p2?: number;
  inv1?: boolean;
  inv2?: boolean;
  triples?: [[string, number, string], [string, number, string]];
  projection?: string[];
  topK?: number;
  fsgxPolicy?: string;
  year?: number;
  observed?: number;
  audienceScope?: 'public';
};

export type GraphSparqlResponse = {
  catalog: string;
  catalogSha256: string;
  bindings: number[][];
  scores?: number[];
  totalCount?: number;
  truncated?: boolean;
  skippedHubCount?: number;
  fsgxFiltered?: number;
};

export type GraphFourCycleRequest = {
  catalogId: string;
  action: 'four-cycle';
  anchors: number[];
  predicates: [number | null, number | null, number | null, number | null];
  directions: [
    'fwd' | 'inv' | 'undir',
    'fwd' | 'inv' | 'undir',
    'fwd' | 'inv' | 'undir',
    'fwd' | 'inv' | 'undir',
  ];
  countOnly?: boolean;
  limit?: number;
  year?: number;
  observed?: number;
  audienceScope?: 'public';
};

export type GraphFourCycleResponse = {
  catalog: string;
  catalogSha256: string;
  cycles: [number, number, number, number][];
  totalCount?: number;
  truncated?: boolean;
  skippedHubCount?: number;
};

export type PassageCitation = {
  title?: string;
  sourceUrl?: string;
  pageNumber?: number;
  pageCount?: number;
  pageAnchorUrl?: string;
  charStart?: number;
  charEnd?: number;
  section?: string;
  snippet?: string;
  sourceSha256?: string;
};

export type PassageDocHit = {
  docId: number;
  score: number;
  dataset?: string;
  passageId?: number;
  pageNumber?: number;
  pageCount?: number;
  pageAnchorUrl?: string;
  citations: PassageCitation | null;
  provenance?: DisplayProvenance;
};

export type PassageRecordEntry = {
  docId: number;
  score: number;
  record: {
    parentDocId: number;
    fieldId: number;
    charStart: number;
    charEnd: number;
    pageNumber?: number;
    pageCount?: number;
  } | null;
};

export type PassagesSearchRequestInput = {
  catalogId: string;
  dataset?: string;
  mode?: 'hybrid' | 'fulltext';
  query: string;
  topK?: number;
  limit?: number;
  nprobe?: number;
  filters?: Record<string, string[]>;
  audienceScope?: 'public';
};

export type PassagesSearchResponse = {
  catalog: string;
  dataset?: string;
  docs: PassageDocHit[];
  passages: PassageRecordEntry[];
  coverageCandor?: CoverageCandorMeta;
  telemetry?: Record<string, unknown>;
};

export type DateHistogramInterval = 'year' | 'quarter' | 'month' | 'week' | 'day';

export type DateHistogramBucket = {
  key: string;
  count: number;
};

export type DateHistogram = {
  field: string;
  interval: DateHistogramInterval;
  missingCount: number;
  buckets: DateHistogramBucket[];
};

export type NumericHistogramBucket = {
  min: number;
  max: number;
  count: number;
};

export type NumericHistogram = {
  field: string;
  missingCount: number;
  buckets: NumericHistogramBucket[];
};

export type FacetBucket = {
  value: string;
  count: number;
};

export type FacetStats = {
  presentCount?: number;
  missingCount?: number;
  valuesComplete?: boolean;
};

export type FacetResponseV3 = {
  schema_version?: string;
  catalog: string;
  dataset: string;
  totalMatching?: number;
  facets: Record<string, FacetBucket[]>;
  facetStats?: Record<string, FacetStats>;
  minCellCount?: number;
  suppressedCells?: number;
  dateHistograms?: Record<string, DateHistogram>;
  numericHistograms?: Record<string, NumericHistogram>;
  queryConditioned?: boolean;
  matchedDocIds?: number;
  matchedComplete?: boolean;
  unavailableShards?: number;
};
