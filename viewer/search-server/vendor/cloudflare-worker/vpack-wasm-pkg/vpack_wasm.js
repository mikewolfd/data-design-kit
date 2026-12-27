/* @ts-self-types="./vpack_wasm.d.ts" */

/**
 * Range-based `FSEK0001` exact-key handle pinning only `exact_keys.meta.bin`.
 */
export class ExactKeyRangeHandle {
    static __wrap(ptr) {
        const obj = Object.create(ExactKeyRangeHandle.prototype);
        obj.__wbg_ptr = ptr;
        ExactKeyRangeHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        ExactKeyRangeHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_exactkeyrangehandle_free(ptr, 0);
    }
    /**
     * Parses and validates `exact_keys.meta.bin` (`FSEK0001`) fail-closed.
     *
     * # Errors
     * Returns a JS error string if the metadata buffer fails validation.
     * @param {Uint8Array | number[]} meta_bytes
     * @returns {ExactKeyRangeHandle}
     */
    static fromMetaBytes(meta_bytes) {
        const ptr0 = passArray8ToWasm0(meta_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.exactkeyrangehandle_fromMetaBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ExactKeyRangeHandle.__wrap(ret[0]);
    }
    /**
     * Returns canonical JSON metadata describing the pinned `FSEK0001` store.
     * @returns {string}
     */
    metaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.exactkeyrangehandle_metaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Inspects fetched `C2HB` buckets and plans retry buckets and `ext.bin` ranges.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt buckets, or CRC mismatch.
     * @param {string} plan_json
     * @param {Uint32Array | number[]} bucket_ids
     * @param {Uint8Array | number[]} bucket_bytes
     * @returns {string}
     */
    planFollowupRangesJson(plan_json, bucket_ids, bucket_bytes) {
        let deferred5_0;
        let deferred5_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2;
            try {
                ptr0 = passStringToWasm0(plan_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = passArray32ToWasm0(bucket_ids, wasm.__wbindgen_malloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray8ToWasm0(bucket_bytes, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyrangehandle_planFollowupRangesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * Plans primary `b1` bucket byte ranges for an exact identifier query.
     *
     * # Errors
     * Returns a JS error string on unsupported Unicode or corrupt filter spans.
     * @param {string} query
     * @param {string | null} [scope]
     * @returns {string}
     */
    planLookupRangesJson(query, scope) {
        let deferred4_0;
        let deferred4_1;
        try {
            let ptr0, len0, ptr1, len1;
            try {
                ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyrangehandle_planLookupRangesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Verifies and ranks exact-key matches from fetched bucket and `ext.bin` range slices.
     *
     * # Errors
     * Returns a JS error string on missing/truncated slices, corrupt buckets/records,
     * or unsupported Unicode normalization.
     * @param {string} query
     * @param {string | null | undefined} scope
     * @param {Uint32Array | number[]} bucket_ids
     * @param {Uint8Array | number[]} bucket_bytes
     * @param {Float64Array | number[]} ext_starts
     * @param {Uint32Array | number[]} ext_offsets
     * @param {Uint8Array | number[]} ext_payloads
     * @returns {string}
     */
    resolveFromSlicesJson(query, scope, bucket_ids, bucket_bytes, ext_starts, ext_offsets, ext_payloads) {
        let deferred9_0;
        let deferred9_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6;
            try {
                ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray32ToWasm0(bucket_ids, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
                ptr3 = passArray8ToWasm0(bucket_bytes, wasm.__wbindgen_malloc);
                len3 = WASM_VECTOR_LEN;
                ptr4 = passArrayF64ToWasm0(ext_starts, wasm.__wbindgen_malloc);
                len4 = WASM_VECTOR_LEN;
                ptr5 = passArray32ToWasm0(ext_offsets, wasm.__wbindgen_malloc);
                len5 = WASM_VECTOR_LEN;
                ptr6 = passArray8ToWasm0(ext_payloads, wasm.__wbindgen_malloc);
                len6 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 1, 1); }
                if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
                if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 8, 8); }
                if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyrangehandle_resolveFromSlicesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6);
            var ptr8 = ret[0];
            var len8 = ret[1];
            if (ret[3]) {
                ptr8 = 0; len8 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred9_0 = ptr8;
            deferred9_1 = len8;
            return getStringFromWasm0(ptr8, len8);
        } finally {
            wasm.__wbindgen_free(deferred9_0, deferred9_1, 1);
        }
    }
}
if (Symbol.dispose) ExactKeyRangeHandle.prototype[Symbol.dispose] = ExactKeyRangeHandle.prototype.free;

/**
 * Range-based `FSEK0002` exact-key handle pinning only `exact_keys_v2.meta.bin`.
 *
 * Plans `4 KiB` `FSP2` page reads with zero-I/O `p1`/`p2`/`lenmask`/`p3`/`PtrHash` + 12-bit
 * fingerprint screening, and delegates all `FSP2` page `CRC-32C` checks, record-flag decoding,
 * scope visibility, maximal-munch filtering, and ranking to `vpack_core::sparse::fsek2`.
 */
export class ExactKeyV2RangeHandle {
    static __wrap(ptr) {
        const obj = Object.create(ExactKeyV2RangeHandle.prototype);
        obj.__wbg_ptr = ptr;
        ExactKeyV2RangeHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        ExactKeyV2RangeHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_exactkeyv2rangehandle_free(ptr, 0);
    }
    /**
     * Parses and validates `exact_keys_v2.meta.bin` (`FSEK0002`) fail-closed.
     *
     * # Errors
     * Returns a JS error string if the metadata buffer fails validation.
     * @param {Uint8Array | number[]} meta_bytes
     * @returns {ExactKeyV2RangeHandle}
     */
    static fromMetaBytes(meta_bytes) {
        const ptr0 = passArray8ToWasm0(meta_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.exactkeyv2rangehandle_fromMetaBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ExactKeyV2RangeHandle.__wrap(ret[0]);
    }
    /**
     * Returns canonical JSON metadata describing the pinned `FSEK0002` store.
     * @returns {string}
     */
    metaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.exactkeyv2rangehandle_metaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Validates fetched `FSP2` pages and plans any `ext.bin` overflow byte ranges.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt pages, or `CRC-32C` mismatch.
     * @param {string} plan_json
     * @param {Uint32Array | number[]} page_ids
     * @param {Uint8Array | number[]} page_bytes
     * @returns {string}
     */
    planFollowupRangesJson(plan_json, page_ids, page_bytes) {
        let deferred5_0;
        let deferred5_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2;
            try {
                ptr0 = passStringToWasm0(plan_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = passArray32ToWasm0(page_ids, wasm.__wbindgen_malloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray8ToWasm0(page_bytes, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyv2rangehandle_planFollowupRangesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * Plans `4 KiB` `FSP2` page byte ranges for an exact identifier query.
     *
     * # Errors
     * Returns a JS error string on unsupported Unicode or corrupt MPHF spans.
     * @param {string} key
     * @param {string | null} [scope]
     * @returns {string}
     */
    planLookupRangesJson(key, scope) {
        let deferred4_0;
        let deferred4_1;
        try {
            let ptr0, len0, ptr1, len1;
            try {
                ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyv2rangehandle_planLookupRangesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Verifies an overflow `ext.bin` record slice alongside its `FSP2` page.
     *
     * # Errors
     * Returns a JS error string on corrupt pages/records, mismatched lengths, or multi-page queries.
     * @param {string} key
     * @param {string | null | undefined} scope
     * @param {Uint8Array | number[]} page_bytes
     * @param {Uint8Array | number[]} ext_bytes
     * @returns {string}
     */
    resolveExtSliceJson(key, scope, page_bytes, ext_bytes) {
        let deferred6_0;
        let deferred6_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
            try {
                ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray8ToWasm0(page_bytes, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
                ptr3 = passArray8ToWasm0(ext_bytes, wasm.__wbindgen_malloc);
                len3 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyv2rangehandle_resolveExtSliceJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    /**
     * Verifies and ranks exact-key matches from fetched `FSP2` pages and `ext.bin` slices.
     *
     * # Errors
     * Returns a JS error string on missing/truncated slices, corrupt pages/records,
     * or unsupported Unicode normalization.
     * @param {string} key
     * @param {string | null | undefined} scope
     * @param {Uint32Array | number[]} page_ids
     * @param {Uint8Array | number[]} page_bytes
     * @param {Float64Array | number[]} ext_starts
     * @param {Uint32Array | number[]} ext_offsets
     * @param {Uint8Array | number[]} ext_payloads
     * @returns {string}
     */
    resolveFromSlicesJson(key, scope, page_ids, page_bytes, ext_starts, ext_offsets, ext_payloads) {
        let deferred9_0;
        let deferred9_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6;
            try {
                ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray32ToWasm0(page_ids, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
                ptr3 = passArray8ToWasm0(page_bytes, wasm.__wbindgen_malloc);
                len3 = WASM_VECTOR_LEN;
                ptr4 = passArrayF64ToWasm0(ext_starts, wasm.__wbindgen_malloc);
                len4 = WASM_VECTOR_LEN;
                ptr5 = passArray32ToWasm0(ext_offsets, wasm.__wbindgen_malloc);
                len5 = WASM_VECTOR_LEN;
                ptr6 = passArray8ToWasm0(ext_payloads, wasm.__wbindgen_malloc);
                len6 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 1, 1); }
                if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
                if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 8, 8); }
                if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyv2rangehandle_resolveFromSlicesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6);
            var ptr8 = ret[0];
            var len8 = ret[1];
            if (ret[3]) {
                ptr8 = 0; len8 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred9_0 = ptr8;
            deferred9_1 = len8;
            return getStringFromWasm0(ptr8, len8);
        } finally {
            wasm.__wbindgen_free(deferred9_0, deferred9_1, 1);
        }
    }
    /**
     * Validates one `4 KiB` `FSP2` page and returns `hit`, `miss`, or `need_ext`.
     *
     * # Errors
     * Returns a JS error string on corrupt `FSP2` pages, bad `CRC-32C`, or multi-page queries.
     * @param {string} key
     * @param {string | null | undefined} scope
     * @param {Uint8Array | number[]} page_bytes
     * @returns {string}
     */
    resolvePageSliceJson(key, scope, page_bytes) {
        let deferred5_0;
        let deferred5_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2;
            try {
                ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray8ToWasm0(page_bytes, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.exactkeyv2rangehandle_resolvePageSliceJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
}
if (Symbol.dispose) ExactKeyV2RangeHandle.prototype[Symbol.dispose] = ExactKeyV2RangeHandle.prototype.free;

/**
 * Zero-init `FSHI0001` sparse directory handle for 2-try parallel browser Range execution.
 *
 * Wraps [`Fshi1Index`] and exposes deterministic `planTry1`, `planTry2`, `planTry2b`,
 * and `scoreResolved` steps matching Python `FSHI1Index` and `_SplitHashInlineSparseReader`.
 */
export class HashInlineSparseHandle {
    static __wrap(ptr) {
        const obj = Object.create(HashInlineSparseHandle.prototype);
        obj.__wbg_ptr = ptr;
        HashInlineSparseHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        HashInlineSparseHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_hashinlinesparsehandle_free(ptr, 0);
    }
    /**
     * Parses `sparse_hi.meta.bin` (`FSHI0001`) fail-closed into a reusable handle.
     *
     * # Errors
     * Returns a JS error string if the `FSHI0001` metadata buffer fails validation.
     * @param {Uint8Array | number[]} meta_bytes
     * @returns {HashInlineSparseHandle}
     */
    static fromMetaBytes(meta_bytes) {
        const ptr0 = passArray8ToWasm0(meta_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.hashinlinesparsehandle_fromMetaBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return HashInlineSparseHandle.__wrap(ret[0]);
    }
    /**
     * Returns canonical JSON metadata describing the loaded `FSHI0001` directory.
     * @returns {string}
     */
    metaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.hashinlinesparsehandle_metaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Plans Try-1 hot-head ext ranges and primary `b1` bucket ranges for `query_text`.
     *
     * Pass `max_terms = None` for unlimited terms or `Some(0)` for an empty plan.
     *
     * # Errors
     * Returns a JS error string on range overflow or serialization failure.
     * @param {string} query_text
     * @param {number | null} [max_terms]
     * @returns {string}
     */
    planTry1(query_text, max_terms) {
        let deferred4_0;
        let deferred4_1;
        try {
            const val2 = +(isLikeNone(max_terms) ? Number.MAX_SAFE_INTEGER : (max_terms) >>> 0);
            const ptr0 = passStringToWasm0(query_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.hashinlinesparsehandle_planTry1(this.__wbg_ptr, ptr0, len0, val2);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Inspects fetched Try-1 `b1` buckets and returns a JSON Try-2 fetch plan.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt `C2HB` buckets, or CRC mismatch.
     * @param {string} plan_json
     * @param {Uint32Array | number[]} bucket_ids
     * @param {Uint8Array | number[]} bucket_bytes
     * @returns {string}
     */
    planTry2(plan_json, bucket_ids, bucket_bytes) {
        let deferred5_0;
        let deferred5_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2;
            try {
                ptr0 = passStringToWasm0(plan_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = passArray32ToWasm0(bucket_ids, wasm.__wbindgen_malloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray8ToWasm0(bucket_bytes, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.hashinlinesparsehandle_planTry2(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * Inspects fetched Try-2 secondary/overflow buckets and returns any bounded Try-2b ext ranges.
     *
     * # Errors
     * Returns a JS error string on invalid JSON, missing/corrupt `C2HB` buckets, or CRC mismatch.
     * @param {string} try2_plan_json
     * @param {Uint32Array | number[]} bucket_ids
     * @param {Uint8Array | number[]} bucket_bytes
     * @returns {string}
     */
    planTry2b(try2_plan_json, bucket_ids, bucket_bytes) {
        let deferred5_0;
        let deferred5_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2;
            try {
                ptr0 = passStringToWasm0(try2_plan_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = passArray32ToWasm0(bucket_ids, wasm.__wbindgen_malloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray8ToWasm0(bucket_bytes, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.hashinlinesparsehandle_planTry2b(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * Evaluates resolved inline buckets and external posting slices into caller-owned Top-K arrays.
     *
     * Applies optional `tombstones_bitset` and `allow_ids` filters before Top-K truncation and
     * returns only strictly positive hits in `(-score, ext_doc_id)` order.
     *
     * # Errors
     * Returns a JS error string on unresolved terms, invalid bitsets/IDs, or corrupt payloads.
     * @param {string} resolved_plan_json
     * @param {Uint32Array | number[]} bucket_ids
     * @param {Uint8Array | number[]} bucket_bytes
     * @param {Uint8Array | number[]} ext_payloads
     * @param {Uint32Array | number[]} ext_offsets
     * @param {number} top_k
     * @param {Uint8Array | number[] | null | undefined} tombstones_bitset
     * @param {Uint32Array | number[] | null | undefined} allow_ids
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scoreResolved(resolved_plan_json, bucket_ids, bucket_bytes, ext_payloads, ext_offsets, top_k, tombstones_bitset, allow_ids, out_ids, out_scores) {
        const val10 = +top_k;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8;
        try {
            ptr0 = passStringToWasm0(resolved_plan_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(bucket_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray8ToWasm0(bucket_bytes, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray8ToWasm0(ext_payloads, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray32ToWasm0(ext_offsets, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
            ptr5 = isLikeNone(tombstones_bitset) ? 0 : passArray8ToWasm0(tombstones_bitset, wasm.__wbindgen_malloc);
            len5 = WASM_VECTOR_LEN;
            ptr6 = isLikeNone(allow_ids) ? 0 : passArray32ToWasm0(allow_ids, wasm.__wbindgen_malloc);
            len6 = WASM_VECTOR_LEN;
            ptr7 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len7 = WASM_VECTOR_LEN;
            ptr8 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len8 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr8) { wasm.__wbindgen_free(ptr8, len8 * 4, 4); }
            if (ptr7) { wasm.__wbindgen_free(ptr7, len7 * 4, 4); }
            if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 4, 4); }
            if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 1, 1); }
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.hashinlinesparsehandle_scoreResolved(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, val10, ptr5, len5, ptr6, len6, ptr7, len7, out_ids, ptr8, len8, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Scores `query_text` directly against complete `buckets_blob` and `ext_blob` buffers.
     *
     * # Errors
     * Returns a JS error string on blob length mismatch, corrupt buckets, or invalid postings.
     * @param {string} query_text
     * @param {Uint8Array | number[]} buckets_blob
     * @param {Uint8Array | number[]} ext_blob
     * @param {number} top_k
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scoreWithBlobs(query_text, buckets_blob, ext_blob, top_k, out_ids, out_scores) {
        const val6 = +top_k;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4;
        try {
            ptr0 = passStringToWasm0(query_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(buckets_blob, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray8ToWasm0(ext_blob, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 4, 4); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.hashinlinesparsehandle_scoreWithBlobs(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, val6, ptr3, len3, out_ids, ptr4, len4, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
}
if (Symbol.dispose) HashInlineSparseHandle.prototype[Symbol.dispose] = HashInlineSparseHandle.prototype.free;

/**
 * Sharded `IVF-RSLM` (`FSRSLM01`) metadata & `delta_rad` cluster scanning handle.
 */
export class IvfRslmShardEngine {
    static __wrap(ptr) {
        const obj = Object.create(IvfRslmShardEngine.prototype);
        obj.__wbg_ptr = ptr;
        IvfRslmShardEngineFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        IvfRslmShardEngineFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_ivfrslmshardengine_free(ptr, 0);
    }
    /**
     * Writes `[start0, end0, start1, end1, ...]` byte ranges in `ivf_rslm.clusters.bin` for `cluster_ids`.
     *
     * # Errors
     * Returns a JS error string if any cluster ID is out of range or `out_starts_ends` is too short.
     * @param {Uint32Array | number[]} cluster_ids
     * @param {BigUint64Array} out_starts_ends
     */
    clusterByteRanges(cluster_ids, out_starts_ends) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArray32ToWasm0(cluster_ids, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray64ToWasm0(out_starts_ends, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.ivfrslmshardengine_clusterByteRanges(this.__wbg_ptr, ptr0, len0, ptr1, len1, out_starts_ends);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Evaluates a closed-schema JSON filter expression and returns full bounds JSON.
     *
     * # Errors
     * Returns a JS error string if no `FacetSummary` is present or the filter is invalid.
     * @param {string} filter_json
     * @returns {string}
     */
    evalFacetBoundsJson(filter_json) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(filter_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.ivfrslmshardengine_evalFacetBoundsJson(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * Returns canonical JSON metadata describing the embedded `FacetSummary`, or `"{}"`.
     * @returns {string}
     */
    facetSummaryMetaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.ivfrslmshardengine_facetSummaryMetaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Parses `ivf_rslm.meta.bin` (`FSRSLM01`) and optional embedded `facetSummary` (when the
     * `facet-summary` feature is enabled).
     *
     * # Errors
     * Returns a JS error string on invalid `FSRSLM01` metadata or, with `facet-summary`,
     * invalid `facetSummary` metadata.
     * @param {Uint8Array | number[]} meta_bytes
     * @returns {IvfRslmShardEngine}
     */
    static fromMetaBytes(meta_bytes) {
        const ptr0 = passArray8ToWasm0(meta_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ivfrslmshardengine_fromMetaBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return IvfRslmShardEngine.__wrap(ret[0]);
    }
    /**
     * Returns `true` when the loaded `FSRSLM01` container carries a `FacetSummary`.
     * @returns {boolean}
     */
    get hasFacetSummary() {
        const ret = wasm.ivfrslmshardengine_hasFacetSummary(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Returns canonical JSON metadata describing the loaded IVF-RSLM shard index.
     * @returns {string}
     */
    metaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.ivfrslmshardengine_metaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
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
     * @param {string} filter_json
     * @param {number} gap_merge_bytes
     * @param {number} max_ranges
     * @param {number} wave_rtt_bytes
     * @param {boolean} has_slot_map
     * @param {number | null} [allowed_ids_len]
     * @param {string | null} [options_json]
     * @returns {string}
     */
    planFilteredRoutesJson(filter_json, gap_merge_bytes, max_ranges, wave_rtt_bytes, has_slot_map, allowed_ids_len, options_json) {
        let deferred9_0;
        let deferred9_1;
        try {
            const val3 = +gap_merge_bytes;
            const val4 = +max_ranges;
            const val5 = +wave_rtt_bytes;
            const val6 = +has_slot_map;
            const val7 = +(isLikeNone(allowed_ids_len) ? Number.MAX_SAFE_INTEGER : (allowed_ids_len) >>> 0);
            let ptr0, len0, ptr1, len1;
            try {
                ptr0 = passStringToWasm0(filter_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = isLikeNone(options_json) ? 0 : passStringToWasm0(options_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len1 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.ivfrslmshardengine_planFilteredRoutesJson(this.__wbg_ptr, ptr0, len0, val3, val4, val5, val6, val7, ptr1, len1);
            var ptr8 = ret[0];
            var len8 = ret[1];
            if (ret[3]) {
                ptr8 = 0; len8 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred9_0 = ptr8;
            deferred9_1 = len8;
            return getStringFromWasm0(ptr8, len8);
        } finally {
            wasm.__wbindgen_free(deferred9_0, deferred9_1, 1);
        }
    }
    /**
     * Evaluates a closed-schema JSON filter expression and returns active cluster IDs.
     *
     * # Errors
     * Returns a JS error string if no `FacetSummary` is present or the filter is invalid.
     * @param {string} filter_json
     * @returns {Uint32Array}
     */
    pruneClusters(filter_json) {
        const ptr0 = passStringToWasm0(filter_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ivfrslmshardengine_pruneClusters(this.__wbg_ptr, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v2;
    }
    /**
     * Scans unframed Range cluster payloads with `fs-uwa1` `delta_rad` and optional radial early stop.
     *
     * # Errors
     * Returns a JS error string on invalid cluster IDs or truncated cluster blobs.
     * @param {Float32Array | number[]} query_f32
     * @param {Uint32Array | number[]} cluster_ids
     * @param {Float32Array | number[]} coarse_sims
     * @param {Uint8Array | number[]} payloads
     * @param {Uint32Array | number[]} payload_offsets
     * @param {number} top_k
     * @param {number} radial_early_stop_frac
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scanClusters(query_f32, cluster_ids, coarse_sims, payloads, payload_offsets, top_k, radial_early_stop_frac, out_ids, out_scores) {
        const val8 = +top_k;
        const val9 = +radial_early_stop_frac;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6;
        try {
            ptr0 = passArrayF32ToWasm0(query_f32, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(cluster_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF32ToWasm0(coarse_sims, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray8ToWasm0(payloads, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray32ToWasm0(payload_offsets, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
            ptr5 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len5 = WASM_VECTOR_LEN;
            ptr6 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len6 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 4, 4); }
            if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.ivfrslmshardengine_scanClusters(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, val8, val9, ptr5, len5, out_ids, ptr6, len6, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Selects coarse clusters to probe (`nprobe_or_zero == 0` enables `SereneDB` auto-`nprobe`).
     *
     * # Errors
     * Returns a JS error string on query dimension mismatch.
     * @param {Float32Array | number[]} query_f32
     * @param {number} nprobe_or_zero_for_auto
     * @param {number} top_k
     * @param {number} max_nprobe
     * @param {Uint32Array} out_cluster_ids
     * @param {Float32Array} out_coarse_sims
     * @returns {number}
     */
    selectProbes(query_f32, nprobe_or_zero_for_auto, top_k, max_nprobe, out_cluster_ids, out_coarse_sims) {
        const val4 = +nprobe_or_zero_for_auto;
        const val5 = +top_k;
        const val6 = +max_nprobe;
        let ptr0, len0, ptr1, len1, ptr2, len2;
        try {
            ptr0 = passArrayF32ToWasm0(query_f32, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(out_cluster_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF32ToWasm0(out_coarse_sims, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.ivfrslmshardengine_selectProbes(this.__wbg_ptr, ptr0, len0, val4, val5, val6, ptr1, len1, out_cluster_ids, ptr2, len2, out_coarse_sims);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
}
if (Symbol.dispose) IvfRslmShardEngine.prototype[Symbol.dispose] = IvfRslmShardEngine.prototype.free;

/**
 * Zero-shard-RAM Range-sliced evaluator for packed `csr-v1` / `csr-v2` graphs.
 */
export class RangeCsrGraphHandle {
    static __wrap(ptr) {
        const obj = Object.create(RangeCsrGraphHandle.prototype);
        obj.__wbg_ptr = ptr;
        RangeCsrGraphHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RangeCsrGraphHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_rangecsrgraphhandle_free(ptr, 0);
    }
    /**
     * Decodes, filters, and paginates 1-hop CSR neighbors from Wave 1/2 slices as JSON.
     *
     * Pass `as_of_year` as `None` (JS `null`/`undefined`) or `< 0` to disable year filtering,
     * and `predicate_allowlist` as `None` or an empty array to allow all predicates.
     * Wire sentinel `endYear == 65535` serializes as JSON `null`.
     *
     * # Errors
     * Returns a JS error string on invalid offsets, filter values, slices, or wire records.
     * @param {Uint8Array | number[]} dir_pair_bytes
     * @param {Uint8Array | number[]} adj_slice
     * @param {number} adj_slice_start
     * @param {boolean} inverse
     * @param {boolean} current_only
     * @param {number | null | undefined} as_of_year
     * @param {Uint16Array | number[] | null | undefined} predicate_allowlist
     * @param {boolean} include_quarantined
     * @param {number} offset
     * @param {number} limit
     * @returns {string}
     */
    decodeNeighborsFromSliceJson(dir_pair_bytes, adj_slice, adj_slice_start, inverse, current_only, as_of_year, predicate_allowlist, include_quarantined, offset, limit) {
        let deferred12_0;
        let deferred12_1;
        try {
            const val4 = +adj_slice_start;
            const val5 = +inverse;
            const val6 = +current_only;
            const val7 = +(isLikeNone(as_of_year) ? Number.MAX_SAFE_INTEGER : (as_of_year) >> 0);
            const val8 = +include_quarantined;
            const val9 = +offset;
            const val10 = +limit;
            let ptr0, len0, ptr1, len1, ptr2, len2;
            try {
                ptr0 = passArray8ToWasm0(dir_pair_bytes, wasm.__wbindgen_malloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = passArray8ToWasm0(adj_slice, wasm.__wbindgen_malloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = isLikeNone(predicate_allowlist) ? 0 : passArray16ToWasm0(predicate_allowlist, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 2, 2); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.rangecsrgraphhandle_decodeNeighborsFromSliceJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, val4, val5, val6, val7, ptr2, len2, val8, val9, val10);
            var ptr11 = ret[0];
            var len11 = ret[1];
            if (ret[3]) {
                ptr11 = 0; len11 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred12_0 = ptr11;
            deferred12_1 = len11;
            return getStringFromWasm0(ptr11, len11);
        } finally {
            wasm.__wbindgen_free(deferred12_0, deferred12_1, 1);
        }
    }
    /**
     * Returns the byte length of one direction half's directory table.
     * @returns {number}
     */
    get directoryBytes() {
        const ret = wasm.rangecsrgraphhandle_directoryBytes(this.__wbg_ptr);
        return ret;
    }
    /**
     * Returns the directed edge count stored in each direction half.
     * @returns {number}
     */
    get edgeCount() {
        const ret = wasm.rangecsrgraphhandle_edgeCount(this.__wbg_ptr);
        return ret;
    }
    /**
     * Extracts sorted unique middle node IDs from validated hop-1 slices.
     *
     * Pass `year` or `predicate` as `None` (JS `null`/`undefined`) or `< 0` to disable filtering.
     *
     * # Errors
     * Returns a JS error string on invalid directory pairs, records, offsets, or filters.
     * @param {Uint32Array | number[]} nodes
     * @param {Uint8Array | number[]} dir_pairs
     * @param {Uint32Array | number[]} dir_offsets
     * @param {Uint8Array | number[]} adj_payloads
     * @param {Uint32Array | number[]} adj_offsets
     * @param {number | null | undefined} year
     * @param {number} observed
     * @param {boolean} inverse
     * @param {number | null} [predicate]
     * @returns {Uint32Array}
     */
    extractMidNodes(nodes, dir_pairs, dir_offsets, adj_payloads, adj_offsets, year, observed, inverse, predicate) {
        const val6 = +(isLikeNone(year) ? Number.MAX_SAFE_INTEGER : (year) >> 0);
        const val7 = +observed;
        const val8 = +inverse;
        const val9 = +(isLikeNone(predicate) ? Number.MAX_SAFE_INTEGER : (predicate) >> 0);
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4;
        try {
            ptr0 = passArray32ToWasm0(nodes, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(dir_pairs, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray32ToWasm0(dir_offsets, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray8ToWasm0(adj_payloads, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray32ToWasm0(adj_offsets, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.rangecsrgraphhandle_extractMidNodes(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, val6, val7, val8, val9);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v10 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v10;
    }
    /**
     * Returns the packed CSR format version (`1` or `2`).
     * @returns {number}
     */
    get formatVersion() {
        const ret = wasm.rangecsrgraphhandle_formatVersion(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Initializes a Range-sliced CSR handle from file geometry only (0 B shard RAM).
     *
     * # Errors
     * Returns a JS error string if `nodes`, `file_bytes`, or `format_version` is invalid.
     * @param {number} nodes
     * @param {number} file_bytes
     * @param {number} format_version
     * @returns {RangeCsrGraphHandle}
     */
    static fromGeometry(nodes, file_bytes, format_version) {
        const ret = wasm.rangecsrgraphhandle_fromGeometry(nodes, file_bytes, format_version);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return RangeCsrGraphHandle.__wrap(ret[0]);
    }
    /**
     * Returns the number of graph nodes.
     * @returns {number}
     */
    get nodes() {
        const ret = wasm.rangecsrgraphhandle_nodes(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Parses one node's directory pair and returns Wave 2 adjacency range JSON.
     *
     * # Errors
     * Returns a JS error string on invalid directory pairs, bounds errors, or overflow.
     * @param {Uint8Array | number[]} dir_pair_bytes
     * @param {number} node_id
     * @param {boolean} inverse
     * @param {boolean} current_only
     * @returns {string}
     */
    parseDirPairJson(dir_pair_bytes, node_id, inverse, current_only) {
        let deferred6_0;
        let deferred6_1;
        try {
            const val2 = +node_id;
            const val3 = +inverse;
            const val4 = +current_only;
            const ptr0 = passArray8ToWasm0(dir_pair_bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.rangecsrgraphhandle_parseDirPairJson(this.__wbg_ptr, ptr0, len0, val2, val3, val4);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    /**
     * Plans the Wave 1 `[start, end)` byte range for one node's directory pair.
     *
     * # Errors
     * Returns a JS error string if `node_id` is out of range or offsets exceed `MAX_SAFE_INTEGER`.
     * @param {number} node_id
     * @param {boolean} inverse
     * @returns {Float64Array}
     */
    planDirPairRange(node_id, inverse) {
        const ret = wasm.rangecsrgraphhandle_planDirPairRange(this.__wbg_ptr, node_id, inverse);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * Returns the byte stride between forward and inverse direction halves.
     * @returns {number}
     */
    get stride() {
        const ret = wasm.rangecsrgraphhandle_stride(this.__wbg_ptr);
        return ret;
    }
    /**
     * Computes exact top-K 2-hop paths from Range-fetched hop-1 and hop-2 slices.
     *
     * Pass `year` or `predicate` as `None` (JS `null`/`undefined`) or `< 0` to disable filtering.
     *
     * # Errors
     * Returns a JS error string on undersized outputs, invalid slices, or invalid filters.
     * @param {Uint32Array | number[]} hop1_nodes
     * @param {Uint8Array | number[]} hop1_dir_pairs
     * @param {Uint32Array | number[]} hop1_dir_offsets
     * @param {Uint8Array | number[]} hop1_adj
     * @param {Uint32Array | number[]} hop1_adj_offsets
     * @param {Uint32Array | number[]} hop2_nodes
     * @param {Uint8Array | number[]} hop2_dir_pairs
     * @param {Uint32Array | number[]} hop2_dir_offsets
     * @param {Uint8Array | number[]} hop2_adj
     * @param {Uint32Array | number[]} hop2_adj_offsets
     * @param {number} top_k
     * @param {number | null | undefined} year
     * @param {number} observed
     * @param {boolean} inverse
     * @param {number | null | undefined} predicate
     * @param {Uint32Array} out_first_src
     * @param {Uint32Array} out_first_dst
     * @param {Uint32Array} out_second_dst
     * @param {Float64Array} out_scores
     * @returns {number}
     */
    topKTwoHopFromSlices(hop1_nodes, hop1_dir_pairs, hop1_dir_offsets, hop1_adj, hop1_adj_offsets, hop2_nodes, hop2_dir_pairs, hop2_dir_offsets, hop2_adj, hop2_adj_offsets, top_k, year, observed, inverse, predicate, out_first_src, out_first_dst, out_second_dst, out_scores) {
        const val15 = +top_k;
        const val16 = +(isLikeNone(year) ? Number.MAX_SAFE_INTEGER : (year) >> 0);
        const val17 = +observed;
        const val18 = +inverse;
        const val19 = +(isLikeNone(predicate) ? Number.MAX_SAFE_INTEGER : (predicate) >> 0);
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8, ptr9, len9, ptr10, len10, ptr11, len11, ptr12, len12, ptr13, len13;
        try {
            ptr0 = passArray32ToWasm0(hop1_nodes, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(hop1_dir_pairs, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray32ToWasm0(hop1_dir_offsets, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray8ToWasm0(hop1_adj, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray32ToWasm0(hop1_adj_offsets, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
            ptr5 = passArray32ToWasm0(hop2_nodes, wasm.__wbindgen_malloc);
            len5 = WASM_VECTOR_LEN;
            ptr6 = passArray8ToWasm0(hop2_dir_pairs, wasm.__wbindgen_malloc);
            len6 = WASM_VECTOR_LEN;
            ptr7 = passArray32ToWasm0(hop2_dir_offsets, wasm.__wbindgen_malloc);
            len7 = WASM_VECTOR_LEN;
            ptr8 = passArray8ToWasm0(hop2_adj, wasm.__wbindgen_malloc);
            len8 = WASM_VECTOR_LEN;
            ptr9 = passArray32ToWasm0(hop2_adj_offsets, wasm.__wbindgen_malloc);
            len9 = WASM_VECTOR_LEN;
            ptr10 = passArray32ToWasm0(out_first_src, wasm.__wbindgen_malloc);
            len10 = WASM_VECTOR_LEN;
            ptr11 = passArray32ToWasm0(out_first_dst, wasm.__wbindgen_malloc);
            len11 = WASM_VECTOR_LEN;
            ptr12 = passArray32ToWasm0(out_second_dst, wasm.__wbindgen_malloc);
            len12 = WASM_VECTOR_LEN;
            ptr13 = passArrayF64ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len13 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr13) { wasm.__wbindgen_free(ptr13, len13 * 8, 8); }
            if (ptr12) { wasm.__wbindgen_free(ptr12, len12 * 4, 4); }
            if (ptr11) { wasm.__wbindgen_free(ptr11, len11 * 4, 4); }
            if (ptr10) { wasm.__wbindgen_free(ptr10, len10 * 4, 4); }
            if (ptr9) { wasm.__wbindgen_free(ptr9, len9 * 4, 4); }
            if (ptr8) { wasm.__wbindgen_free(ptr8, len8 * 1, 1); }
            if (ptr7) { wasm.__wbindgen_free(ptr7, len7 * 4, 4); }
            if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 1, 1); }
            if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.rangecsrgraphhandle_topKTwoHopFromSlices(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8, ptr9, len9, val15, val16, val17, val18, val19, ptr10, len10, out_first_src, ptr11, len11, out_first_dst, ptr12, len12, out_second_dst, ptr13, len13, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
}
if (Symbol.dispose) RangeCsrGraphHandle.prototype[Symbol.dispose] = RangeCsrGraphHandle.prototype.free;

/**
 * Range-directory `FSROAR01` handle excluding bulk `cont_data` from WASM linear memory.
 */
export class RoaringRangeHandle {
    static __wrap(ptr) {
        const obj = Object.create(RoaringRangeHandle.prototype);
        obj.__wbg_ptr = ptr;
        RoaringRangeHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RoaringRangeHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_roaringrangehandle_free(ptr, 0);
    }
    /**
     * Evaluates exact facet counts from `bitmap_dir` (unfiltered) or fetched range slices.
     *
     * # Errors
     * Returns a JS error string on invalid facet JSON, missing/truncated slices, or corrupt payloads.
     * @param {string} request_json
     * @param {Float64Array | number[]} slice_starts
     * @param {Uint32Array | number[]} slice_offsets
     * @param {Uint8Array | number[]} slice_payloads
     * @returns {string}
     */
    countFacetFromSlicesJson(request_json, slice_starts, slice_offsets, slice_payloads) {
        let deferred6_0;
        let deferred6_1;
        try {
            let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
            try {
                ptr0 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                len0 = WASM_VECTOR_LEN;
                ptr1 = passArrayF64ToWasm0(slice_starts, wasm.__wbindgen_malloc);
                len1 = WASM_VECTOR_LEN;
                ptr2 = passArray32ToWasm0(slice_offsets, wasm.__wbindgen_malloc);
                len2 = WASM_VECTOR_LEN;
                ptr3 = passArray8ToWasm0(slice_payloads, wasm.__wbindgen_malloc);
                len3 = WASM_VECTOR_LEN;
            } catch (e) {
                if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
                if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
                if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
                if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
                throw e;
            }
            const ret = wasm.roaringrangehandle_countFacetFromSlicesJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    /**
     * Evaluates the filter into a packed `ceil(numDocs / 8)` byte allow-bitset from slices.
     *
     * # Errors
     * Returns a JS error string on invalid filter JSON, missing/truncated slices, or corrupt payloads.
     * @param {string} request_json
     * @param {Float64Array | number[]} slice_starts
     * @param {Uint32Array | number[]} slice_offsets
     * @param {Uint8Array | number[]} slice_payloads
     * @returns {Uint8Array}
     */
    evalFilterAllowBitset(request_json, slice_starts, slice_offsets, slice_payloads) {
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
        try {
            ptr0 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF64ToWasm0(slice_starts, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray32ToWasm0(slice_offsets, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray8ToWasm0(slice_payloads, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 1, 1); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.roaringrangehandle_evalFilterAllowBitset(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v5 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v5;
    }
    /**
     * Pins a prefix-only `FSROAR01` directory slice without bulk `cont_data`.
     *
     * # Errors
     * Returns a JS error string on invalid header/directory or missing suffix range.
     * @param {Uint8Array | number[]} prefix_bytes
     * @param {number} total_file_len
     * @returns {RoaringRangeHandle}
     */
    static fromDirPrefix(prefix_bytes, total_file_len) {
        const val2 = +total_file_len;
        const ptr0 = passArray8ToWasm0(prefix_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.roaringrangehandle_fromDirPrefix(ptr0, len0, val2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return RoaringRangeHandle.__wrap(ret[0]);
    }
    /**
     * Pins an `FSROAR01` directory from prefix and optional trailing `val_*` suffix.
     *
     * Pass `suffix_start < 0` (or `NaN`) with empty `suffix_bytes` when no suffix exists.
     *
     * # Errors
     * Returns a JS error string on invalid header/directory or out-of-bounds slices.
     * @param {Uint8Array | number[]} prefix_bytes
     * @param {number} suffix_start
     * @param {Uint8Array | number[]} suffix_bytes
     * @param {number} total_file_len
     * @returns {RoaringRangeHandle}
     */
    static fromDirSlices(prefix_bytes, suffix_start, suffix_bytes, total_file_len) {
        const val3 = +suffix_start;
        const val4 = +total_file_len;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArray8ToWasm0(prefix_bytes, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(suffix_bytes, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.roaringrangehandle_fromDirSlices(ptr0, len0, val3, ptr1, len1, val4);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return RoaringRangeHandle.__wrap(ret[0]);
    }
    /**
     * Returns canonical JSON metadata describing the pinned `FSROAR01` directory.
     * @returns {string}
     */
    metaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.roaringrangehandle_metaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Plans compact directory byte ranges from an `FSROAR01` header prefix.
     *
     * # Errors
     * Returns a JS error string on invalid header/sections or out-of-range file length.
     * @param {Uint8Array | number[]} header_prefix
     * @param {number} total_file_len
     * @returns {string}
     */
    static planDirRangesJson(header_prefix, total_file_len) {
        let deferred4_0;
        let deferred4_1;
        try {
            const val2 = +total_file_len;
            const ptr0 = passArray8ToWasm0(header_prefix, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.roaringrangehandle_planDirRangesJson(ptr0, len0, val2);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Plans `<= 4` DP-coalesced `cont_data` byte ranges for a facet-count request.
     *
     * # Errors
     * Returns a JS error string on invalid facet JSON or range overflow.
     * @param {string} request_json
     * @param {number | null} [max_requests]
     * @returns {string}
     */
    planFacetRangesJson(request_json, max_requests) {
        let deferred4_0;
        let deferred4_1;
        try {
            const val2 = +(isLikeNone(max_requests) ? Number.MAX_SAFE_INTEGER : (max_requests) >>> 0);
            const ptr0 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.roaringrangehandle_planFacetRangesJson(this.__wbg_ptr, ptr0, len0, val2);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Plans `<= 4` DP-coalesced `cont_data` byte ranges for a filter request.
     *
     * # Errors
     * Returns a JS error string on invalid filter JSON or range overflow.
     * @param {string} request_json
     * @param {number | null} [max_requests]
     * @returns {string}
     */
    planFilterRangesJson(request_json, max_requests) {
        let deferred4_0;
        let deferred4_1;
        try {
            const val2 = +(isLikeNone(max_requests) ? Number.MAX_SAFE_INTEGER : (max_requests) >>> 0);
            const ptr0 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.roaringrangehandle_planFilterRangesJson(this.__wbg_ptr, ptr0, len0, val2);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Reads the minimum prefix length (`16 + headerLen`) needed for an `FSROAR01` header.
     *
     * # Errors
     * Returns a JS error string on bad magic, truncated preamble, or oversized header.
     * @param {Uint8Array | number[]} first16
     * @returns {number}
     */
    static requiredHeaderBytes(first16) {
        const ptr0 = passArray8ToWasm0(first16, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.roaringrangehandle_requiredHeaderBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
}
if (Symbol.dispose) RoaringRangeHandle.prototype[Symbol.dispose] = RoaringRangeHandle.prototype.free;

/**
 * Unified 2-plane sparse retrieval handle magic-dispatching `FSSP0002`, `FSBM0002`, and `FSBM0003`.
 */
export class SparseEngineHandle {
    static __wrap(ptr) {
        const obj = Object.create(SparseEngineHandle.prototype);
        obj.__wbg_ptr = ptr;
        SparseEngineHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SparseEngineHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_sparseenginehandle_free(ptr, 0);
    }
    /**
     * Returns canonical JSON Tier-3 typo correction, or `"null"` when none applies.
     * @param {string} query_text
     * @param {number | null} [max_candidates]
     * @param {number | null} [max_edit]
     * @param {number | null} [min_df]
     * @returns {string}
     */
    didYouMeanJson(query_text, max_candidates, max_edit, min_df) {
        let deferred5_0;
        let deferred5_1;
        try {
            const val2 = +(isLikeNone(max_candidates) ? Number.MAX_SAFE_INTEGER : (max_candidates) >>> 0);
            const val3 = +(isLikeNone(max_edit) ? 0xFFFFFF : max_edit);
            const val4 = +(isLikeNone(min_df) ? Number.MAX_SAFE_INTEGER : (min_df) >>> 0);
            const ptr0 = passStringToWasm0(query_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.sparseenginehandle_didYouMeanJson(this.__wbg_ptr, ptr0, len0, val2, val3, val4);
            deferred5_0 = ret[0];
            deferred5_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * Parses a complete offline `FSSP0002`, `FSBM0002`, or `FSBM0003` container into Tiered RAM.
     *
     * # Errors
     * Returns a JS error string on unrecognized magic or corrupt container bytes.
     * @param {Uint8Array | number[]} container_bytes
     * @returns {SparseEngineHandle}
     */
    static fromOfflineBytes(container_bytes) {
        const ptr0 = passArray8ToWasm0(container_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.sparseenginehandle_fromOfflineBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return SparseEngineHandle.__wrap(ret[0]);
    }
    /**
     * Parses a `tiered_range` `FSSP0002`, `FSBM0002`, or `FSBM0003` metadata header for HTTP Range scoring.
     *
     * # Errors
     * Returns a JS error string on invalid magic or non-`tiered_range` wire plane.
     * @param {Uint8Array | number[]} meta_bytes
     * @returns {SparseEngineHandle}
     */
    static fromRangeMetaBytes(meta_bytes) {
        const ptr0 = passArray8ToWasm0(meta_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.sparseenginehandle_fromRangeMetaBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return SparseEngineHandle.__wrap(ret[0]);
    }
    /**
     * Returns `true` when the loaded `FSBM0002`/`FSBM0003` vocabulary is UTF-8 sorted.
     * @returns {boolean}
     */
    isVocabSorted() {
        const ret = wasm.sparseenginehandle_isVocabSorted(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Returns canonical JSON metadata describing the loaded `FSBM0002`, `FSBM0003`, or `FSSP0002` index.
     * @returns {string}
     */
    metaJson() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.sparseenginehandle_metaJson(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Expands the unfinished trailing word (`>= 3` chars), writing `(term_ids, weights)`.
     *
     * Returns `0` for `FSSP0002` or queries without an eligible trailing prefix.
     * @param {string} query_text
     * @param {number} max_terms
     * @param {number} max_df
     * @param {Uint32Array} out_term_ids
     * @param {Float32Array} out_term_weights
     * @param {number | null} [max_scan]
     * @returns {number}
     */
    planPrefixTerms(query_text, max_terms, max_df, out_term_ids, out_term_weights, max_scan) {
        const val4 = +max_terms;
        const val5 = +max_df;
        const val6 = +(isLikeNone(max_scan) ? Number.MAX_SAFE_INTEGER : (max_scan) >>> 0);
        let ptr0, len0, ptr1, len1, ptr2, len2;
        try {
            ptr0 = passStringToWasm0(query_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(out_term_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF32ToWasm0(out_term_weights, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_planPrefixTerms(this.__wbg_ptr, ptr0, len0, val4, val5, ptr1, len1, out_term_ids, ptr2, len2, out_term_weights, val6);
        return ret >>> 0;
    }
    /**
     * Tokenizes a lexical query for `FSBM0002` Range fetching, writing `(term_ids, query_tfs)`.
     *
     * # Errors
     * Returns a JS error string if loaded backend is not `FSBM0002`.
     * @param {string} query_text
     * @param {number} max_terms
     * @param {Uint32Array} out_term_ids
     * @param {Float32Array} out_term_weights
     * @returns {number}
     */
    planRangeTerms(query_text, max_terms, out_term_ids, out_term_weights) {
        const val4 = +max_terms;
        let ptr0, len0, ptr1, len1, ptr2, len2;
        try {
            ptr0 = passStringToWasm0(query_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(out_term_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF32ToWasm0(out_term_weights, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_planRangeTerms(this.__wbg_ptr, ptr0, len0, val4, ptr1, len1, out_term_ids, ptr2, len2, out_term_weights);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Scores a raw lexical query string on an offline `FSBM0002` BM25 index (exact `0.0000` parity).
     *
     * # Errors
     * Returns a JS error string if loaded backend is not `FSBM0002` or lacks postings.
     * @param {string} query_text
     * @param {number} top_k
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scoreOfflineBm25(query_text, top_k, out_ids, out_scores) {
        const val4 = +top_k;
        let ptr0, len0, ptr1, len1, ptr2, len2;
        try {
            ptr0 = passStringToWasm0(query_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_scoreOfflineBm25(this.__wbg_ptr, ptr0, len0, val4, ptr1, len1, out_ids, ptr2, len2, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Scores `(term_ids, term_weights)` on an offline `FSSP0002` index (`abc` Block-Max TAAT).
     *
     * # Errors
     * Returns a JS error string if loaded backend is not `FSSP0002` or lacks postings.
     * @param {Uint32Array | number[]} term_ids
     * @param {Float32Array | number[]} term_weights
     * @param {number} top_k
     * @param {number} block_max_budget_frac
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scoreOfflineTerms(term_ids, term_weights, top_k, block_max_budget_frac, out_ids, out_scores) {
        const val5 = +top_k;
        const val6 = +block_max_budget_frac;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
        try {
            ptr0 = passArray32ToWasm0(term_ids, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF32ToWasm0(term_weights, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 4, 4); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_scoreOfflineTerms(this.__wbg_ptr, ptr0, len0, ptr1, len1, val5, val6, ptr2, len2, out_ids, ptr3, len3, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Scores `FSBM0002`/`FSBM0003` Range posting slices with a pre-Top-K packed allow bitset.
     *
     * # Errors
     * Returns a JS error string on `FSSP0002`, short allow bitset, offset mismatch, or corrupt postings.
     * @param {Uint32Array | number[]} term_ids
     * @param {Float32Array | number[]} term_weights
     * @param {Uint8Array | number[]} doc_payloads
     * @param {Uint32Array | number[]} doc_offsets
     * @param {Uint8Array | number[]} val_payloads
     * @param {Uint32Array | number[]} val_offsets
     * @param {number} top_k
     * @param {Uint8Array | number[]} allow_bitset
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scoreRangeSlicesWithAllowBitset(term_ids, term_weights, doc_payloads, doc_offsets, val_payloads, val_offsets, top_k, allow_bitset, out_ids, out_scores) {
        const val10 = +top_k;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8;
        try {
            ptr0 = passArray32ToWasm0(term_ids, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF32ToWasm0(term_weights, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray8ToWasm0(doc_payloads, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray32ToWasm0(doc_offsets, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray8ToWasm0(val_payloads, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
            ptr5 = passArray32ToWasm0(val_offsets, wasm.__wbindgen_malloc);
            len5 = WASM_VECTOR_LEN;
            ptr6 = passArray8ToWasm0(allow_bitset, wasm.__wbindgen_malloc);
            len6 = WASM_VECTOR_LEN;
            ptr7 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len7 = WASM_VECTOR_LEN;
            ptr8 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len8 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr8) { wasm.__wbindgen_free(ptr8, len8 * 4, 4); }
            if (ptr7) { wasm.__wbindgen_free(ptr7, len7 * 4, 4); }
            if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 1, 1); }
            if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 1, 1); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 4, 4); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_scoreRangeSlicesWithAllowBitset(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, val10, ptr6, len6, ptr7, len7, out_ids, ptr8, len8, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Scores unframed HTTP Range posting slices for `FSBM0002` or `FSSP0002`.
     *
     * # Errors
     * Returns a JS error string on offset bounds mismatch or corrupt posting blocks.
     * @param {Uint32Array | number[]} term_ids
     * @param {Float32Array | number[]} term_weights
     * @param {Uint8Array | number[]} doc_payloads
     * @param {Uint32Array | number[]} doc_offsets
     * @param {Uint8Array | number[]} val_payloads
     * @param {Uint32Array | number[]} val_offsets
     * @param {number} top_k
     * @param {Int32Array} out_ids
     * @param {Float32Array} out_scores
     * @returns {number}
     */
    scoreRangeSlices(term_ids, term_weights, doc_payloads, doc_offsets, val_payloads, val_offsets, top_k, out_ids, out_scores) {
        const val9 = +top_k;
        let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7;
        try {
            ptr0 = passArray32ToWasm0(term_ids, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF32ToWasm0(term_weights, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray8ToWasm0(doc_payloads, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
            ptr3 = passArray32ToWasm0(doc_offsets, wasm.__wbindgen_malloc);
            len3 = WASM_VECTOR_LEN;
            ptr4 = passArray8ToWasm0(val_payloads, wasm.__wbindgen_malloc);
            len4 = WASM_VECTOR_LEN;
            ptr5 = passArray32ToWasm0(val_offsets, wasm.__wbindgen_malloc);
            len5 = WASM_VECTOR_LEN;
            ptr6 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
            len6 = WASM_VECTOR_LEN;
            ptr7 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
            len7 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr7) { wasm.__wbindgen_free(ptr7, len7 * 4, 4); }
            if (ptr6) { wasm.__wbindgen_free(ptr6, len6 * 4, 4); }
            if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
            if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 1, 1); }
            if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 4, 4); }
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 1, 1); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_scoreRangeSlices(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, val9, ptr6, len6, out_ids, ptr7, len7, out_scores);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Returns canonical JSON typeahead suggestions with zero posting reads.
     * @param {string} prefix
     * @param {number} max_suggestions
     * @param {number | null} [max_scan]
     * @returns {string}
     */
    suggestPrefixJson(prefix, max_suggestions, max_scan) {
        let deferred4_0;
        let deferred4_1;
        try {
            const val2 = +max_suggestions;
            const val3 = +(isLikeNone(max_scan) ? Number.MAX_SAFE_INTEGER : (max_scan) >>> 0);
            const ptr0 = passStringToWasm0(prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.sparseenginehandle_suggestPrefixJson(this.__wbg_ptr, ptr0, len0, val2, val3);
            deferred4_0 = ret[0];
            deferred4_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Writes exact `[start, end)` file byte ranges for `term_ids` into `BigUint64Array` buffers.
     *
     * # Errors
     * Returns a JS error string if any `tid` is out of range or buffers are too small.
     * @param {Uint32Array | number[]} term_ids
     * @param {BigUint64Array} out_doc_starts_ends
     * @param {BigUint64Array} out_val_starts_ends
     */
    termByteRanges(term_ids, out_doc_starts_ends, out_val_starts_ends) {
        let ptr0, len0, ptr1, len1, ptr2, len2;
        try {
            ptr0 = passArray32ToWasm0(term_ids, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray64ToWasm0(out_doc_starts_ends, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArray64ToWasm0(out_val_starts_ends, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 8, 8); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.sparseenginehandle_termByteRanges(this.__wbg_ptr, ptr0, len0, ptr1, len1, out_doc_starts_ends, ptr2, len2, out_val_starts_ends);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
}
if (Symbol.dispose) SparseEngineHandle.prototype[Symbol.dispose] = SparseEngineHandle.prototype.free;

/**
 * Day-0 Tier-0 query encoder handle (`FSBPE001`/`FSWP0001`, `SPARSEUP-Doc`, SAFE-QE `FSLUT001`).
 */
export class Tier0QueryHandle {
    static __wrap(ptr) {
        const obj = Object.create(Tier0QueryHandle.prototype);
        obj.__wbg_ptr = ptr;
        Tier0QueryHandleFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        Tier0QueryHandleFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_tier0queryhandle_free(ptr, 0);
    }
    /**
     * Creates an empty Tier-0 query handle.
     * @returns {Tier0QueryHandle}
     */
    static create() {
        const ret = wasm.tier0queryhandle_create();
        return Tier0QueryHandle.__wrap(ret);
    }
    /**
     * Encodes a sparse query using `SPARSEUP-Doc` + optional SAFE-QE `LUT-max` expansion.
     *
     * # Errors
     * Returns a JS error string if no `FSBPE001` tokenizer is loaded.
     * @param {string} text
     * @param {number} max_terms
     * @param {Uint32Array} out_term_ids
     * @param {Float32Array} out_term_weights
     * @returns {number}
     */
    encodeSparseQuery(text, max_terms, out_term_ids, out_term_weights) {
        const val4 = +max_terms;
        let ptr0, len0, ptr1, len1, ptr2, len2;
        try {
            ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(out_term_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
            ptr2 = passArrayF32ToWasm0(out_term_weights, wasm.__wbindgen_malloc);
            len2 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.tier0queryhandle_encodeSparseQuery(this.__wbg_ptr, ptr0, len0, val4, ptr1, len1, out_term_ids, ptr2, len2, out_term_weights);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Loads a fail-closed SAFE-QE `FSLUT001` (`max`-only) static expansion table.
     *
     * # Errors
     * Returns a JS error string if `agg != "max"` or any SAFE-QE guard fails.
     * @param {Uint8Array | number[]} fslut_bytes
     */
    loadLutMaxBytes(fslut_bytes) {
        const ptr0 = passArray8ToWasm0(fslut_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tier0queryhandle_loadLutMaxBytes(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Loads static `SPARSEUP-Doc` corpus term weights (`mean_dw_u8 * scale`, `term_df_u32`).
     *
     * # Errors
     * Returns a JS error string if no `FSBPE001` tokenizer is loaded or lengths mismatch.
     * @param {Uint8Array | number[]} mean_dw_u8
     * @param {number} scale
     * @param {Uint32Array | number[]} term_df_u32
     * @param {number} num_docs
     */
    loadSparseTermStats(mean_dw_u8, scale, term_df_u32, num_docs) {
        const val3 = +scale;
        const val4 = +num_docs;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArray8ToWasm0(mean_dw_u8, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(term_df_u32, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.tier0queryhandle_loadSparseTermStats(this.__wbg_ptr, ptr0, len0, val3, ptr1, len1, val4);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Loads a binary tokenizer (`FSBPE001` or `FSWP0001`) via magic dispatch.
     *
     * # Errors
     * Returns a JS error string on unrecognized magic or invalid container.
     * @param {Uint8Array | number[]} bytes
     */
    loadTokenizerBytes(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tier0queryhandle_loadTokenizerBytes(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Tokenizes raw text using the loaded `FSBPE001` or `FSWP0001` tokenizer.
     *
     * # Errors
     * Returns a JS error string if no tokenizer is loaded.
     * @param {string} text
     * @param {boolean} add_special_tokens
     * @param {Uint32Array} out_token_ids
     * @returns {number}
     */
    tokenizeText(text, add_special_tokens, out_token_ids) {
        const val3 = +add_special_tokens;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray32ToWasm0(out_token_ids, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.tier0queryhandle_tokenizeText(this.__wbg_ptr, ptr0, len0, val3, ptr1, len1, out_token_ids);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
}
if (Symbol.dispose) Tier0QueryHandle.prototype[Symbol.dispose] = Tier0QueryHandle.prototype.free;

/**
 * Coalesces interleaved `[start0, end0, ...]` spans with an exact DP `max_requests` cap.
 *
 * # Errors
 * Returns a JS error string if `starts_ends` has odd length, any numeric knob is invalid,
 * or `max_requests` cannot be satisfied under `max_span_bytes`/`max_bridge_bytes`.
 * @param {Float64Array | number[]} starts_ends
 * @param {number} gap_merge_bytes
 * @param {number} max_ranges
 * @param {number | null} [wave_rtt_bytes]
 * @param {number | null} [per_request_bytes]
 * @param {number | null} [max_span_bytes]
 * @param {number | null} [max_bridge_bytes]
 * @param {number | null} [max_requests]
 * @returns {Float64Array}
 */
export function coalesceByteRangesDpWasm(starts_ends, gap_merge_bytes, max_ranges, wave_rtt_bytes, per_request_bytes, max_span_bytes, max_bridge_bytes, max_requests) {
    const val2 = +gap_merge_bytes;
    const val3 = +max_ranges;
    const val4 = +(isLikeNone(wave_rtt_bytes) ? 0 : wave_rtt_bytes);
    const val5 = +(isLikeNone(per_request_bytes) ? 0 : per_request_bytes);
    const val6 = +(isLikeNone(max_span_bytes) ? 0 : max_span_bytes);
    const val7 = +(isLikeNone(max_bridge_bytes) ? 0 : max_bridge_bytes);
    const val8 = +(isLikeNone(max_requests) ? 0 : max_requests);
    const ptr0 = passArrayF64ToWasm0(starts_ends, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.coalesceByteRangesDpWasm(ptr0, len0, val2, val3, !isLikeNone(wave_rtt_bytes), val4, !isLikeNone(per_request_bytes), val5, !isLikeNone(max_span_bytes), val6, !isLikeNone(max_bridge_bytes), val7, !isLikeNone(max_requests), val8);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v9 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
    return v9;
}

/**
 * Coalesces interleaved `[start0, end0, ...]` byte spans via exact two-parameter wave cost.
 *
 * # Errors
 * Returns a JS error string if `starts_ends` has odd length or any numeric knob is invalid.
 * @param {Float64Array | number[]} starts_ends
 * @param {number} gap_merge_bytes
 * @param {number} max_ranges
 * @param {number | null} [wave_rtt_bytes]
 * @param {number | null} [per_request_bytes]
 * @param {number | null} [max_span_bytes]
 * @param {number | null} [max_bridge_bytes]
 * @returns {Float64Array}
 */
export function coalesceByteRangesWasm(starts_ends, gap_merge_bytes, max_ranges, wave_rtt_bytes, per_request_bytes, max_span_bytes, max_bridge_bytes) {
    const val2 = +gap_merge_bytes;
    const val3 = +max_ranges;
    const val4 = +(isLikeNone(wave_rtt_bytes) ? 0 : wave_rtt_bytes);
    const val5 = +(isLikeNone(per_request_bytes) ? 0 : per_request_bytes);
    const val6 = +(isLikeNone(max_span_bytes) ? 0 : max_span_bytes);
    const val7 = +(isLikeNone(max_bridge_bytes) ? 0 : max_bridge_bytes);
    const ptr0 = passArrayF64ToWasm0(starts_ends, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.coalesceByteRangesWasm(ptr0, len0, val2, val3, !isLikeNone(wave_rtt_bytes), val4, !isLikeNone(per_request_bytes), val5, !isLikeNone(max_span_bytes), val6, !isLikeNone(max_bridge_bytes), val7);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v8 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
    return v8;
}

/**
 * Fuses dense and sparse scored rankings via Theoretical-Min-Max Convex Combination (`TMM+CC`).
 * @param {Int32Array | number[]} dense_ids
 * @param {Float32Array | number[]} dense_scores
 * @param {Int32Array | number[]} sparse_ids
 * @param {Float32Array | number[]} sparse_scores
 * @param {number} sparse_weight
 * @param {number} top_k
 * @param {Int32Array} out_ids
 * @param {Float32Array} out_scores
 * @returns {number}
 */
export function fuseTmmCc(dense_ids, dense_scores, sparse_ids, sparse_scores, sparse_weight, top_k, out_ids, out_scores) {
    const val7 = +sparse_weight;
    const val8 = +top_k;
    let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5;
    try {
        ptr0 = passArray32ToWasm0(dense_ids, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF32ToWasm0(dense_scores, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArray32ToWasm0(sparse_ids, wasm.__wbindgen_malloc);
        len2 = WASM_VECTOR_LEN;
        ptr3 = passArrayF32ToWasm0(sparse_scores, wasm.__wbindgen_malloc);
        len3 = WASM_VECTOR_LEN;
        ptr4 = passArray32ToWasm0(out_ids, wasm.__wbindgen_malloc);
        len4 = WASM_VECTOR_LEN;
        ptr5 = passArrayF32ToWasm0(out_scores, wasm.__wbindgen_malloc);
        len5 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr5) { wasm.__wbindgen_free(ptr5, len5 * 4, 4); }
        if (ptr4) { wasm.__wbindgen_free(ptr4, len4 * 4, 4); }
        if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 4, 4); }
        if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
        throw e;
    }
    const ret = wasm.fuseTmmCc(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, val7, val8, ptr4, len4, out_ids, ptr5, len5, out_scores);
    return ret >>> 0;
}

/**
 * Tokenizes English text via `#![no_std]` Porter2 `en_stem` (fail-closed on unsupported Unicode).
 *
 * # Errors
 * Returns a JS error string if `text` contains non-ASCII characters requiring full `std` tables.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeEnStemWasm(text) {
    const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.tokenizeEnStemWasm(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v2;
}

/**
 * Tokenizes English text via Porter2 `en_stem` with explicit header options.
 *
 * # Errors
 * Returns a JS error string if `text` contains non-ASCII characters requiring full `std` tables.
 * @param {string} text
 * @param {boolean} lowercase
 * @param {number} min_token_len
 * @param {boolean} dehyphenate_linebreaks
 * @returns {string[]}
 */
export function tokenizeEnStemWithOptionsWasm(text, lowercase, min_token_len, dehyphenate_linebreaks) {
    const val2 = +lowercase;
    const val3 = +min_token_len;
    const val4 = +dehyphenate_linebreaks;
    const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.tokenizeEnStemWithOptionsWasm(ptr0, len0, val2, val3, val4);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v5 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v5;
}

/**
 * Returns a comma-separated list of Cargo features compiled into this WASM module.
 * @returns {string}
 */
export function vpackWasmFeatures() {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.vpackWasmFeatures();
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_copy_to_typed_array_680b191e71920dc1: function(arg0, arg1, arg2) {
            new Uint8Array(arg2.buffer, arg2.byteOffset, arg2.byteLength).set(getArrayU8FromWasm0(arg0, arg1));
        },
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_generic_0000000000000001: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./vpack_wasm_bg.js": import0,
    };
}

const ExactKeyRangeHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_exactkeyrangehandle_free(ptr, 1));
const ExactKeyV2RangeHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_exactkeyv2rangehandle_free(ptr, 1));
const HashInlineSparseHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_hashinlinesparsehandle_free(ptr, 1));
const IvfRslmShardEngineFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_ivfrslmshardengine_free(ptr, 1));
const RangeCsrGraphHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_rangecsrgraphhandle_free(ptr, 1));
const RoaringRangeHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_roaringrangehandle_free(ptr, 1));
const SparseEngineHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_sparseenginehandle_free(ptr, 1));
const Tier0QueryHandleFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_tier0queryhandle_free(ptr, 1));

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

function getArrayU32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedBigUint64ArrayMemory0 = null;
function getBigUint64ArrayMemory0() {
    if (cachedBigUint64ArrayMemory0 === null || cachedBigUint64ArrayMemory0.byteLength === 0) {
        cachedBigUint64ArrayMemory0 = new BigUint64Array(wasm.memory.buffer);
    }
    return cachedBigUint64ArrayMemory0;
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint16ArrayMemory0 = null;
function getUint16ArrayMemory0() {
    if (cachedUint16ArrayMemory0 === null || cachedUint16ArrayMemory0.byteLength === 0) {
        cachedUint16ArrayMemory0 = new Uint16Array(wasm.memory.buffer);
    }
    return cachedUint16ArrayMemory0;
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray16ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 2, 2) >>> 0;
    getUint16ArrayMemory0().set(arg, ptr / 2);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getBigUint64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedBigUint64ArrayMemory0 = null;
    cachedDataViewMemory0 = null;
    cachedFloat32ArrayMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint16ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('vpack_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
