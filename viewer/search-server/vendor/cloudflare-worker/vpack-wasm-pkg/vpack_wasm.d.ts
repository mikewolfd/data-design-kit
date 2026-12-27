/* tslint:disable */
/* eslint-disable */

/**
 * Range-based `FSEK0001` exact-key handle pinning only `exact_keys.meta.bin`.
 */
export class ExactKeyRangeHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Parses and validates `exact_keys.meta.bin` (`FSEK0001`) fail-closed.
     *
     * # Errors
     * Returns a JS error string if the metadata buffer fails validation.
     */
    static fromMetaBytes(meta_bytes: Uint8Array | number[]): ExactKeyRangeHandle;
    /**
     * Returns canonical JSON metadata describing the pinned `FSEK0001` store.
     */
    metaJson(): string;
    /**
     * Inspects fetched `C2HB` buckets and plans retry buckets and `ext.bin` ranges.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt buckets, or CRC mismatch.
     */
    planFollowupRangesJson(plan_json: string, bucket_ids: Uint32Array | number[], bucket_bytes: Uint8Array | number[]): string;
    /**
     * Plans primary `b1` bucket byte ranges for an exact identifier query.
     *
     * # Errors
     * Returns a JS error string on unsupported Unicode or corrupt filter spans.
     */
    planLookupRangesJson(query: string, scope?: string | null): string;
    /**
     * Verifies and ranks exact-key matches from fetched bucket and `ext.bin` range slices.
     *
     * # Errors
     * Returns a JS error string on missing/truncated slices, corrupt buckets/records,
     * or unsupported Unicode normalization.
     */
    resolveFromSlicesJson(query: string, scope: string | null | undefined, bucket_ids: Uint32Array | number[], bucket_bytes: Uint8Array | number[], ext_starts: Float64Array | number[], ext_offsets: Uint32Array | number[], ext_payloads: Uint8Array | number[]): string;
}

/**
 * Range-based `FSEK0002` exact-key handle pinning only `exact_keys_v2.meta.bin`.
 *
 * Plans `4 KiB` `FSP2` page reads with zero-I/O `p1`/`p2`/`lenmask`/`p3`/`PtrHash` + 12-bit
 * fingerprint screening, and delegates all `FSP2` page `CRC-32C` checks, record-flag decoding,
 * scope visibility, maximal-munch filtering, and ranking to `vpack_core::sparse::fsek2`.
 */
export class ExactKeyV2RangeHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Parses and validates `exact_keys_v2.meta.bin` (`FSEK0002`) fail-closed.
     *
     * # Errors
     * Returns a JS error string if the metadata buffer fails validation.
     */
    static fromMetaBytes(meta_bytes: Uint8Array | number[]): ExactKeyV2RangeHandle;
    /**
     * Returns canonical JSON metadata describing the pinned `FSEK0002` store.
     */
    metaJson(): string;
    /**
     * Validates fetched `FSP2` pages and plans any `ext.bin` overflow byte ranges.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt pages, or `CRC-32C` mismatch.
     */
    planFollowupRangesJson(plan_json: string, page_ids: Uint32Array | number[], page_bytes: Uint8Array | number[]): string;
    /**
     * Plans `4 KiB` `FSP2` page byte ranges for an exact identifier query.
     *
     * # Errors
     * Returns a JS error string on unsupported Unicode or corrupt MPHF spans.
     */
    planLookupRangesJson(key: string, scope?: string | null): string;
    /**
     * Verifies an overflow `ext.bin` record slice alongside its `FSP2` page.
     *
     * # Errors
     * Returns a JS error string on corrupt pages/records, mismatched lengths, or multi-page queries.
     */
    resolveExtSliceJson(key: string, scope: string | null | undefined, page_bytes: Uint8Array | number[], ext_bytes: Uint8Array | number[]): string;
    /**
     * Verifies and ranks exact-key matches from fetched `FSP2` pages and `ext.bin` slices.
     *
     * # Errors
     * Returns a JS error string on missing/truncated slices, corrupt pages/records,
     * or unsupported Unicode normalization.
     */
    resolveFromSlicesJson(key: string, scope: string | null | undefined, page_ids: Uint32Array | number[], page_bytes: Uint8Array | number[], ext_starts: Float64Array | number[], ext_offsets: Uint32Array | number[], ext_payloads: Uint8Array | number[]): string;
    /**
     * Validates one `4 KiB` `FSP2` page and returns `hit`, `miss`, or `need_ext`.
     *
     * # Errors
     * Returns a JS error string on corrupt `FSP2` pages, bad `CRC-32C`, or multi-page queries.
     */
    resolvePageSliceJson(key: string, scope: string | null | undefined, page_bytes: Uint8Array | number[]): string;
}

/**
 * Zero-init `FSHI0001` sparse directory handle for 2-try parallel browser Range execution.
 *
 * Wraps [`Fshi1Index`] and exposes deterministic `planTry1`, `planTry2`, `planTry2b`,
 * and `scoreResolved` steps matching Python `FSHI1Index` and `_SplitHashInlineSparseReader`.
 */
export class HashInlineSparseHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Parses `sparse_hi.meta.bin` (`FSHI0001`) fail-closed into a reusable handle.
     *
     * # Errors
     * Returns a JS error string if the `FSHI0001` metadata buffer fails validation.
     */
    static fromMetaBytes(meta_bytes: Uint8Array | number[]): HashInlineSparseHandle;
    /**
     * Returns canonical JSON metadata describing the loaded `FSHI0001` directory.
     */
    metaJson(): string;
    /**
     * Plans Try-1 hot-head ext ranges and primary `b1` bucket ranges for `query_text`.
     *
     * Pass `max_terms = None` for unlimited terms or `Some(0)` for an empty plan.
     *
     * # Errors
     * Returns a JS error string on range overflow or serialization failure.
     */
    planTry1(query_text: string, max_terms?: number | null): string;
    /**
     * Inspects fetched Try-1 `b1` buckets and returns a JSON Try-2 fetch plan.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt `C2HB` buckets, or CRC mismatch.
     */
    planTry2(plan_json: string, bucket_ids: Uint32Array | number[], bucket_bytes: Uint8Array | number[]): string;
    /**
     * Inspects fetched Try-2 secondary/overflow buckets and returns any bounded Try-2b ext ranges.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt `C2HB` buckets, or CRC mismatch.
     */
    planTry2b(try2_plan_json: string, bucket_ids: Uint32Array | number[], bucket_bytes: Uint8Array | number[]): string;
    /**
     * Evaluates resolved inline buckets and external posting slices into caller-owned Top-K arrays.
     *
     * Applies optional `tombstones_bitset` and `allow_ids` filters before Top-K truncation and
     * returns only strictly positive hits in `(-score, ext_doc_id)` order.
     *
     * # Errors
     * Returns a JS error string on unresolved terms, invalid bitsets/IDs, or corrupt payloads.
     */
    scoreResolved(resolved_plan_json: string, bucket_ids: Uint32Array | number[], bucket_bytes: Uint8Array | number[], ext_payloads: Uint8Array | number[], ext_offsets: Uint32Array | number[], top_k: number, tombstones_bitset: Uint8Array | number[] | null | undefined, allow_ids: Uint32Array | number[] | null | undefined, out_ids: Int32Array, out_scores: Float32Array): number;
    /**
     * Scores `query_text` directly against complete `buckets_blob` and `ext_blob` buffers.
     *
     * # Errors
     * Returns a JS error string on blob length mismatch, corrupt buckets, or invalid postings.
     */
    scoreWithBlobs(query_text: string, buckets_blob: Uint8Array | number[], ext_blob: Uint8Array | number[], top_k: number, out_ids: Int32Array, out_scores: Float32Array): number;
}

/**
 * Sharded `IVF-RSLM` (`FSRSLM01`) metadata & `delta_rad` cluster scanning handle.
 */
export class IvfRslmShardEngine {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Writes `[start0, end0, start1, end1, ...]` byte ranges in `ivf_rslm.clusters.bin` for `cluster_ids`.
     *
     * # Errors
     * Returns a JS error string if any cluster ID is out of range or `out_starts_ends` is too short.
     */
    clusterByteRanges(cluster_ids: Uint32Array | number[], out_starts_ends: BigUint64Array): void;
    /**
     * Evaluates a closed-schema JSON filter expression and returns full bounds JSON.
     *
     * # Errors
     * Returns a JS error string if no `FacetSummary` is present or the filter is invalid.
     */
    evalFacetBoundsJson(filter_json: string): string;
    /**
     * Returns canonical JSON metadata describing the embedded `FacetSummary`, or `"{}"`.
     */
    facetSummaryMetaJson(): string;
    /**
     * Parses `ivf_rslm.meta.bin` (`FSRSLM01`) and optional embedded `facetSummary` (when the
     * `facet-summary` feature is enabled).
     *
     * # Errors
     * Returns a JS error string on invalid `FSRSLM01` metadata or, with `facet-summary`,
     * invalid `facetSummary` metadata.
     */
    static fromMetaBytes(meta_bytes: Uint8Array | number[]): IvfRslmShardEngine;
    /**
     * Returns canonical JSON metadata describing the loaded IVF-RSLM shard index.
     */
    metaJson(): string;
    /**
     * Plans the minimum-cost RTT route (`facet-pruned`, `exhaustive`, or `direct`) as JSON.
     *
     * Pass an optional JSON object string as `options_json` to specify any subset of
     * `hasClusterCentroidF16` / `has_cluster_centroid_f16`, `hasSlotSigma` / `has_slot_sigma`,
     * `maxBridgeBytes` / `max_bridge_bytes`, `maxSpanBytes` / `max_span_bytes`, or
     * `allowedIds` / `allowed_ids`.
     *
     * # Errors
     * Returns a JS error string if `FacetSummary` is absent, filter/options JSON is invalid,
     * or cost knobs fail validation.
     */
    planFilteredRoutesJson(filter_json: string, gap_merge_bytes: number, max_ranges: number, wave_rtt_bytes: number, has_slot_map: boolean, allowed_ids_len?: number | null, options_json?: string | null): string;
    /**
     * Evaluates a closed-schema JSON filter expression and returns active cluster IDs.
     *
     * # Errors
     * Returns a JS error string if no `FacetSummary` is present or the filter is invalid.
     */
    pruneClusters(filter_json: string): Uint32Array;
    /**
     * Scans unframed Range cluster payloads with `fs-uwa1` `delta_rad` and optional radial early stop.
     *
     * # Errors
     * Returns a JS error string on invalid cluster IDs or truncated cluster blobs.
     */
    scanClusters(query_f32: Float32Array | number[], cluster_ids: Uint32Array | number[], coarse_sims: Float32Array | number[], payloads: Uint8Array | number[], payload_offsets: Uint32Array | number[], top_k: number, radial_early_stop_frac: number, out_ids: Int32Array, out_scores: Float32Array): number;
    /**
     * Selects coarse clusters to probe (`nprobe_or_zero == 0` enables `SereneDB` auto-`nprobe`).
     *
     * # Errors
     * Returns a JS error string on query dimension mismatch.
     */
    selectProbes(query_f32: Float32Array | number[], nprobe_or_zero_for_auto: number, top_k: number, max_nprobe: number, out_cluster_ids: Uint32Array, out_coarse_sims: Float32Array): number;
    /**
     * Returns `true` when the loaded `FSRSLM01` container carries a `FacetSummary`.
     */
    readonly hasFacetSummary: boolean;
}

/**
 * Zero-shard-RAM Range-sliced evaluator for packed `csr-v1` / `csr-v2` graphs.
 */
export class RangeCsrGraphHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Decodes, filters, and paginates 1-hop CSR neighbors from Wave 1/2 slices as JSON.
     *
     * Pass `as_of_year` as `None` (JS `null`/`undefined`) or `< 0` to disable year filtering,
     * and `predicate_allowlist` as `None` or an empty array to allow all predicates.
     * Wire sentinel `endYear == 65535` serializes as JSON `null`.
     *
     * # Errors
     * Returns a JS error string on invalid offsets, filter values, slices, or wire records.
     */
    decodeNeighborsFromSliceJson(dir_pair_bytes: Uint8Array | number[], adj_slice: Uint8Array | number[], adj_slice_start: number, inverse: boolean, current_only: boolean, as_of_year: number | null | undefined, predicate_allowlist: Uint16Array | number[] | null | undefined, include_quarantined: boolean, offset: number, limit: number): string;
    /**
     * Extracts sorted unique middle node IDs from validated hop-1 slices.
     *
     * Pass `year` or `predicate` as `None` (JS `null`/`undefined`) or `< 0` to disable filtering.
     *
     * # Errors
     * Returns a JS error string on invalid directory pairs, records, offsets, or filters.
     */
    extractMidNodes(nodes: Uint32Array | number[], dir_pairs: Uint8Array | number[], dir_offsets: Uint32Array | number[], adj_payloads: Uint8Array | number[], adj_offsets: Uint32Array | number[], year: number | null | undefined, observed: number, inverse: boolean, predicate?: number | null): Uint32Array;
    /**
     * Initializes a Range-sliced CSR handle from file geometry only (0 B shard RAM).
     *
     * # Errors
     * Returns a JS error string if `nodes`, `file_bytes`, or `format_version` is invalid.
     */
    static fromGeometry(nodes: number, file_bytes: number, format_version: number): RangeCsrGraphHandle;
    /**
     * Parses one node's directory pair and returns Wave 2 adjacency range JSON.
     *
     * # Errors
     * Returns a JS error string on invalid directory pairs, bounds errors, or overflow.
     */
    parseDirPairJson(dir_pair_bytes: Uint8Array | number[], node_id: number, inverse: boolean, current_only: boolean): string;
    /**
     * Plans the Wave 1 `[start, end)` byte range for one node's directory pair.
     *
     * # Errors
     * Returns a JS error string if `node_id` is out of range or offsets exceed `MAX_SAFE_INTEGER`.
     */
    planDirPairRange(node_id: number, inverse: boolean): Float64Array;
    /**
     * Computes exact top-K 2-hop paths from Range-fetched hop-1 and hop-2 slices.
     *
     * Pass `year` or `predicate` as `None` (JS `null`/`undefined`) or `< 0` to disable filtering.
     *
     * # Errors
     * Returns a JS error string on undersized outputs, invalid slices, or invalid filters.
     */
    topKTwoHopFromSlices(hop1_nodes: Uint32Array | number[], hop1_dir_pairs: Uint8Array | number[], hop1_dir_offsets: Uint32Array | number[], hop1_adj: Uint8Array | number[], hop1_adj_offsets: Uint32Array | number[], hop2_nodes: Uint32Array | number[], hop2_dir_pairs: Uint8Array | number[], hop2_dir_offsets: Uint32Array | number[], hop2_adj: Uint8Array | number[], hop2_adj_offsets: Uint32Array | number[], top_k: number, year: number | null | undefined, observed: number, inverse: boolean, predicate: number | null | undefined, out_first_src: Uint32Array, out_first_dst: Uint32Array, out_second_dst: Uint32Array, out_scores: Float64Array): number;
    /**
     * Returns the byte length of one direction half's directory table.
     */
    readonly directoryBytes: number;
    /**
     * Returns the directed edge count stored in each direction half.
     */
    readonly edgeCount: number;
    /**
     * Returns the packed CSR format version (`1` or `2`).
     */
    readonly formatVersion: number;
    /**
     * Returns the number of graph nodes.
     */
    readonly nodes: number;
    /**
     * Returns the byte stride between forward and inverse direction halves.
     */
    readonly stride: number;
}

/**
 * Range-directory `FSROAR01` handle excluding bulk `cont_data` from WASM linear memory.
 */
export class RoaringRangeHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Evaluates exact facet counts from `bitmap_dir` (unfiltered) or fetched range slices.
     *
     * # Errors
     * Returns a JS error string on invalid facet JSON, missing/truncated slices, or corrupt payloads.
     */
    countFacetFromSlicesJson(request_json: string, slice_starts: Float64Array | number[], slice_offsets: Uint32Array | number[], slice_payloads: Uint8Array | number[]): string;
    /**
     * Evaluates the filter into a packed `ceil(numDocs / 8)` byte allow-bitset from slices.
     *
     * # Errors
     * Returns a JS error string on invalid filter JSON, missing/truncated slices, or corrupt payloads.
     */
    evalFilterAllowBitset(request_json: string, slice_starts: Float64Array | number[], slice_offsets: Uint32Array | number[], slice_payloads: Uint8Array | number[]): Uint8Array;
    /**
     * Pins a prefix-only `FSROAR01` directory slice without bulk `cont_data`.
     *
     * # Errors
     * Returns a JS error string on invalid header/directory or missing suffix range.
     */
    static fromDirPrefix(prefix_bytes: Uint8Array | number[], total_file_len: number): RoaringRangeHandle;
    /**
     * Pins an `FSROAR01` directory from prefix and optional trailing `val_*` suffix.
     *
     * Pass `suffix_start < 0` (or `NaN`) with empty `suffix_bytes` when no suffix exists.
     *
     * # Errors
     * Returns a JS error string on invalid header/directory or out-of-bounds slices.
     */
    static fromDirSlices(prefix_bytes: Uint8Array | number[], suffix_start: number, suffix_bytes: Uint8Array | number[], total_file_len: number): RoaringRangeHandle;
    /**
     * Returns canonical JSON metadata describing the pinned `FSROAR01` directory.
     */
    metaJson(): string;
    /**
     * Plans compact directory byte ranges from an `FSROAR01` header prefix.
     *
     * # Errors
     * Returns a JS error string on invalid header/sections or out-of-range file length.
     */
    static planDirRangesJson(header_prefix: Uint8Array | number[], total_file_len: number): string;
    /**
     * Plans `<= 4` DP-coalesced `cont_data` byte ranges for a facet-count request.
     *
     * # Errors
     * Returns a JS error string on invalid facet JSON or range overflow.
     */
    planFacetRangesJson(request_json: string, max_requests?: number | null): string;
    /**
     * Plans `<= 4` DP-coalesced `cont_data` byte ranges for a filter request.
     *
     * # Errors
     * Returns a JS error string on invalid filter JSON or range overflow.
     */
    planFilterRangesJson(request_json: string, max_requests?: number | null): string;
    /**
     * Reads the minimum prefix length (`16 + headerLen`) needed for an `FSROAR01` header.
     *
     * # Errors
     * Returns a JS error string on bad magic, truncated preamble, or oversized header.
     */
    static requiredHeaderBytes(first16: Uint8Array | number[]): number;
}

/**
 * Unified 2-plane sparse retrieval handle magic-dispatching `FSSP0002`, `FSBM0002`, and `FSBM0003`.
 */
export class SparseEngineHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Returns canonical JSON Tier-3 typo correction, or `"null"` when none applies.
     */
    didYouMeanJson(query_text: string, max_candidates?: number | null, max_edit?: number | null, min_df?: number | null): string;
    /**
     * Parses a complete offline `FSSP0002`, `FSBM0002`, or `FSBM0003` container into Tiered RAM.
     *
     * # Errors
     * Returns a JS error string on unrecognized magic or corrupt container bytes.
     */
    static fromOfflineBytes(container_bytes: Uint8Array | number[]): SparseEngineHandle;
    /**
     * Parses a `tiered_range` `FSSP0002`, `FSBM0002`, or `FSBM0003` metadata header for HTTP Range scoring.
     *
     * # Errors
     * Returns a JS error string on invalid magic or non-`tiered_range` wire plane.
     */
    static fromRangeMetaBytes(meta_bytes: Uint8Array | number[]): SparseEngineHandle;
    /**
     * Returns `true` when the loaded `FSBM0002`/`FSBM0003` vocabulary is UTF-8 sorted.
     */
    isVocabSorted(): boolean;
    /**
     * Returns canonical JSON metadata describing the loaded `FSBM0002`, `FSBM0003`, or `FSSP0002` index.
     */
    metaJson(): string;
    /**
     * Expands the unfinished trailing word (`>= 3` chars), writing `(term_ids, weights)`.
     *
     * Returns `0` for `FSSP0002` or queries without an eligible trailing prefix.
     */
    planPrefixTerms(query_text: string, max_terms: number, max_df: number, out_term_ids: Uint32Array, out_term_weights: Float32Array, max_scan?: number | null): number;
    /**
     * Tokenizes a lexical query for `FSBM0002` Range fetching, writing `(term_ids, query_tfs)`.
     *
     * # Errors
     * Returns a JS error string if loaded backend is not `FSBM0002`.
     */
    planRangeTerms(query_text: string, max_terms: number, out_term_ids: Uint32Array, out_term_weights: Float32Array): number;
    /**
     * Scores a raw lexical query string on an offline `FSBM0002` BM25 index (exact `0.0000` parity).
     *
     * # Errors
     * Returns a JS error string if loaded backend is not `FSBM0002` or lacks postings.
     */
    scoreOfflineBm25(query_text: string, top_k: number, out_ids: Int32Array, out_scores: Float32Array): number;
    /**
     * Scores `(term_ids, term_weights)` on an offline `FSSP0002` index (`abc` Block-Max TAAT).
     *
     * # Errors
     * Returns a JS error string if loaded backend is not `FSSP0002` or lacks postings.
     */
    scoreOfflineTerms(term_ids: Uint32Array | number[], term_weights: Float32Array | number[], top_k: number, block_max_budget_frac: number, out_ids: Int32Array, out_scores: Float32Array): number;
    /**
     * Scores `FSBM0002`/`FSBM0003` Range posting slices with a pre-Top-K packed allow bitset.
     *
     * # Errors
     * Returns a JS error string on `FSSP0002`, short allow bitset, offset mismatch, or corrupt postings.
     */
    scoreRangeSlicesWithAllowBitset(term_ids: Uint32Array | number[], term_weights: Float32Array | number[], doc_payloads: Uint8Array | number[], doc_offsets: Uint32Array | number[], val_payloads: Uint8Array | number[], val_offsets: Uint32Array | number[], top_k: number, allow_bitset: Uint8Array | number[], out_ids: Int32Array, out_scores: Float32Array): number;
    /**
     * Scores unframed HTTP Range posting slices for `FSBM0002` or `FSSP0002`.
     *
     * # Errors
     * Returns a JS error string on offset bounds mismatch or corrupt posting blocks.
     */
    scoreRangeSlices(term_ids: Uint32Array | number[], term_weights: Float32Array | number[], doc_payloads: Uint8Array | number[], doc_offsets: Uint32Array | number[], val_payloads: Uint8Array | number[], val_offsets: Uint32Array | number[], top_k: number, out_ids: Int32Array, out_scores: Float32Array): number;
    /**
     * Returns canonical JSON typeahead suggestions with zero posting reads.
     */
    suggestPrefixJson(prefix: string, max_suggestions: number, max_scan?: number | null): string;
    /**
     * Writes exact `[start, end)` file byte ranges for `term_ids` into `BigUint64Array` buffers.
     *
     * # Errors
     * Returns a JS error string if any `tid` is out of range or buffers are too small.
     */
    termByteRanges(term_ids: Uint32Array | number[], out_doc_starts_ends: BigUint64Array, out_val_starts_ends: BigUint64Array): void;
}

/**
 * Day-0 Tier-0 query encoder handle (`FSBPE001`/`FSWP0001`, `SPARSEUP-Doc`, SAFE-QE `FSLUT001`).
 */
export class Tier0QueryHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Creates an empty Tier-0 query handle.
     */
    static create(): Tier0QueryHandle;
    /**
     * Encodes a sparse query using `SPARSEUP-Doc` + optional SAFE-QE `LUT-max` expansion.
     *
     * # Errors
     * Returns a JS error string if no `FSBPE001` tokenizer is loaded.
     */
    encodeSparseQuery(text: string, max_terms: number, out_term_ids: Uint32Array, out_term_weights: Float32Array): number;
    /**
     * Loads a fail-closed SAFE-QE `FSLUT001` (`max`-only) static expansion table.
     *
     * # Errors
     * Returns a JS error string if `agg != "max"` or any SAFE-QE guard fails.
     */
    loadLutMaxBytes(fslut_bytes: Uint8Array | number[]): void;
    /**
     * Loads static `SPARSEUP-Doc` corpus term weights (`mean_dw_u8 * scale`, `term_df_u32`).
     *
     * # Errors
     * Returns a JS error string if no `FSBPE001` tokenizer is loaded or lengths mismatch.
     */
    loadSparseTermStats(mean_dw_u8: Uint8Array | number[], scale: number, term_df_u32: Uint32Array | number[], num_docs: number): void;
    /**
     * Loads a binary tokenizer (`FSBPE001` or `FSWP0001`) via magic dispatch.
     *
     * # Errors
     * Returns a JS error string on unrecognized magic or invalid container.
     */
    loadTokenizerBytes(bytes: Uint8Array | number[]): void;
    /**
     * Tokenizes raw text using the loaded `FSBPE001` or `FSWP0001` tokenizer.
     *
     * # Errors
     * Returns a JS error string if no tokenizer is loaded.
     */
    tokenizeText(text: string, add_special_tokens: boolean, out_token_ids: Uint32Array): number;
}

/**
 * Coalesces interleaved `[start0, end0, ...]` spans with an exact DP `max_requests` cap.
 *
 * # Errors
 * Returns a JS error string if `starts_ends` has odd length, any numeric knob is invalid,
 * or `max_requests` cannot be satisfied under `max_span_bytes`/`max_bridge_bytes`.
 */
export function coalesceByteRangesDpWasm(starts_ends: Float64Array | number[], gap_merge_bytes: number, max_ranges: number, wave_rtt_bytes?: number | null, per_request_bytes?: number | null, max_span_bytes?: number | null, max_bridge_bytes?: number | null, max_requests?: number | null): Float64Array;

/**
 * Coalesces interleaved `[start0, end0, ...]` byte spans via exact two-parameter wave cost.
 *
 * # Errors
 * Returns a JS error string if `starts_ends` has odd length or any numeric knob is invalid.
 */
export function coalesceByteRangesWasm(starts_ends: Float64Array | number[], gap_merge_bytes: number, max_ranges: number, wave_rtt_bytes?: number | null, per_request_bytes?: number | null, max_span_bytes?: number | null, max_bridge_bytes?: number | null): Float64Array;

/**
 * Fuses dense and sparse scored rankings via Theoretical-Min-Max Convex Combination (`TMM+CC`).
 */
export function fuseTmmCc(dense_ids: Int32Array | number[], dense_scores: Float32Array | number[], sparse_ids: Int32Array | number[], sparse_scores: Float32Array | number[], sparse_weight: number, top_k: number, out_ids: Int32Array, out_scores: Float32Array): number;

/**
 * Tokenizes English text via `#![no_std]` Porter2 `en_stem` (fail-closed on unsupported Unicode).
 *
 * # Errors
 * Returns a JS error string if `text` contains non-ASCII characters requiring full `std` tables.
 */
export function tokenizeEnStemWasm(text: string): string[];

/**
 * Tokenizes English text via Porter2 `en_stem` with explicit header options.
 *
 * # Errors
 * Returns a JS error string if `text` contains non-ASCII characters requiring full `std` tables.
 */
export function tokenizeEnStemWithOptionsWasm(text: string, lowercase: boolean, min_token_len: number, dehyphenate_linebreaks: boolean): string[];

/**
 * Returns a comma-separated list of Cargo features compiled into this WASM module.
 */
export function vpackWasmFeatures(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_exactkeyrangehandle_free: (a: number, b: number) => void;
    readonly __wbg_exactkeyv2rangehandle_free: (a: number, b: number) => void;
    readonly __wbg_hashinlinesparsehandle_free: (a: number, b: number) => void;
    readonly __wbg_ivfrslmshardengine_free: (a: number, b: number) => void;
    readonly __wbg_rangecsrgraphhandle_free: (a: number, b: number) => void;
    readonly __wbg_roaringrangehandle_free: (a: number, b: number) => void;
    readonly __wbg_sparseenginehandle_free: (a: number, b: number) => void;
    readonly __wbg_tier0queryhandle_free: (a: number, b: number) => void;
    readonly coalesceByteRangesDpWasm: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number, number, number];
    readonly coalesceByteRangesWasm: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly exactkeyrangehandle_fromMetaBytes: (a: number, b: number) => [number, number, number];
    readonly exactkeyrangehandle_metaJson: (a: number) => [number, number];
    readonly exactkeyrangehandle_planFollowupRangesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly exactkeyrangehandle_planLookupRangesJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly exactkeyrangehandle_resolveFromSlicesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number) => [number, number, number, number];
    readonly exactkeyv2rangehandle_fromMetaBytes: (a: number, b: number) => [number, number, number];
    readonly exactkeyv2rangehandle_metaJson: (a: number) => [number, number];
    readonly exactkeyv2rangehandle_planFollowupRangesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly exactkeyv2rangehandle_planLookupRangesJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly exactkeyv2rangehandle_resolveExtSliceJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly exactkeyv2rangehandle_resolveFromSlicesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number) => [number, number, number, number];
    readonly exactkeyv2rangehandle_resolvePageSliceJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly fuseTmmCc: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: any, n: number, o: number, p: any) => number;
    readonly hashinlinesparsehandle_fromMetaBytes: (a: number, b: number) => [number, number, number];
    readonly hashinlinesparsehandle_metaJson: (a: number) => [number, number];
    readonly hashinlinesparsehandle_planTry1: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly hashinlinesparsehandle_planTry2: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly hashinlinesparsehandle_planTry2b: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly hashinlinesparsehandle_scoreResolved: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: any, t: number, u: number, v: any) => [number, number, number];
    readonly hashinlinesparsehandle_scoreWithBlobs: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: any, l: number, m: number, n: any) => [number, number, number];
    readonly ivfrslmshardengine_clusterByteRanges: (a: number, b: number, c: number, d: number, e: number, f: any) => [number, number];
    readonly ivfrslmshardengine_evalFacetBoundsJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly ivfrslmshardengine_facetSummaryMetaJson: (a: number) => [number, number];
    readonly ivfrslmshardengine_fromMetaBytes: (a: number, b: number) => [number, number, number];
    readonly ivfrslmshardengine_hasFacetSummary: (a: number) => number;
    readonly ivfrslmshardengine_metaJson: (a: number) => [number, number];
    readonly ivfrslmshardengine_planFilteredRoutesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly ivfrslmshardengine_pruneClusters: (a: number, b: number, c: number) => [number, number, number, number];
    readonly ivfrslmshardengine_scanClusters: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: any, q: number, r: number, s: any) => [number, number, number];
    readonly ivfrslmshardengine_selectProbes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: any, j: number, k: number, l: any) => [number, number, number];
    readonly rangecsrgraphhandle_decodeNeighborsFromSliceJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number, number, number];
    readonly rangecsrgraphhandle_directoryBytes: (a: number) => number;
    readonly rangecsrgraphhandle_edgeCount: (a: number) => number;
    readonly rangecsrgraphhandle_extractMidNodes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number) => [number, number, number, number];
    readonly rangecsrgraphhandle_formatVersion: (a: number) => number;
    readonly rangecsrgraphhandle_fromGeometry: (a: number, b: number, c: number) => [number, number, number];
    readonly rangecsrgraphhandle_nodes: (a: number) => number;
    readonly rangecsrgraphhandle_parseDirPairJson: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly rangecsrgraphhandle_planDirPairRange: (a: number, b: number, c: number) => [number, number, number, number];
    readonly rangecsrgraphhandle_stride: (a: number) => number;
    readonly rangecsrgraphhandle_topKTwoHopFromSlices: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number, c1: any, d1: number, e1: number, f1: any, g1: number, h1: number, i1: any, j1: number, k1: number, l1: any) => [number, number, number];
    readonly roaringrangehandle_countFacetFromSlicesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly roaringrangehandle_evalFilterAllowBitset: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly roaringrangehandle_fromDirPrefix: (a: number, b: number, c: number) => [number, number, number];
    readonly roaringrangehandle_fromDirSlices: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly roaringrangehandle_metaJson: (a: number) => [number, number];
    readonly roaringrangehandle_planDirRangesJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly roaringrangehandle_planFacetRangesJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly roaringrangehandle_planFilterRangesJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly roaringrangehandle_requiredHeaderBytes: (a: number, b: number) => [number, number, number];
    readonly sparseenginehandle_didYouMeanJson: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly sparseenginehandle_fromOfflineBytes: (a: number, b: number) => [number, number, number];
    readonly sparseenginehandle_fromRangeMetaBytes: (a: number, b: number) => [number, number, number];
    readonly sparseenginehandle_isVocabSorted: (a: number) => number;
    readonly sparseenginehandle_metaJson: (a: number) => [number, number];
    readonly sparseenginehandle_planPrefixTerms: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: any, i: number, j: number, k: any, l: number) => number;
    readonly sparseenginehandle_planRangeTerms: (a: number, b: number, c: number, d: number, e: number, f: number, g: any, h: number, i: number, j: any) => [number, number, number];
    readonly sparseenginehandle_scoreOfflineBm25: (a: number, b: number, c: number, d: number, e: number, f: number, g: any, h: number, i: number, j: any) => [number, number, number];
    readonly sparseenginehandle_scoreOfflineTerms: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: any, k: number, l: number, m: any) => [number, number, number];
    readonly sparseenginehandle_scoreRangeSlices: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: any, r: number, s: number, t: any) => [number, number, number];
    readonly sparseenginehandle_scoreRangeSlicesWithAllowBitset: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: any, t: number, u: number, v: any) => [number, number, number];
    readonly sparseenginehandle_suggestPrefixJson: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly sparseenginehandle_termByteRanges: (a: number, b: number, c: number, d: number, e: number, f: any, g: number, h: number, i: any) => [number, number];
    readonly tier0queryhandle_create: () => number;
    readonly tier0queryhandle_encodeSparseQuery: (a: number, b: number, c: number, d: number, e: number, f: number, g: any, h: number, i: number, j: any) => [number, number, number];
    readonly tier0queryhandle_loadLutMaxBytes: (a: number, b: number, c: number) => [number, number];
    readonly tier0queryhandle_loadSparseTermStats: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly tier0queryhandle_loadTokenizerBytes: (a: number, b: number, c: number) => [number, number];
    readonly tier0queryhandle_tokenizeText: (a: number, b: number, c: number, d: number, e: number, f: number, g: any) => [number, number, number];
    readonly tokenizeEnStemWasm: (a: number, b: number) => [number, number, number, number];
    readonly tokenizeEnStemWithOptionsWasm: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly vpackWasmFeatures: () => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
