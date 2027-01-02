/**
 * Pure, DI-injected Speculative Wave 0 coordinator for edge search.
 * Fires `exactResolve` (`FSEK0002`), `spqvLookup` (`SPQV0001`), `encodeQuery`
 * (`ddk-query-encoder`), and `lexicalFetch` together at `t = 0 ms` via
 * `Promise.allSettled`, short-circuiting immediately on a pinned exact match
 * (`Exact > RRF(Lex, Dense)`) and starting dense shard fanout the instant
 * `spqvLookup` hits.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */

export const DEFAULT_MAX_WAVE0_CONCURRENCY = 6;
export const HARD_MAX_WAVE0_CONCURRENCY = 6;

export type Wave0BranchName = 'exact' | 'spqv' | 'encoder' | 'lexical' | 'dense';

export type Wave0BranchStatus =
  | 'hit'
  | 'miss'
  | 'ok'
  | 'error'
  | 'aborted'
  | 'skipped'
  | 'superseded';

export type Wave0BranchReport = {
  status: Wave0BranchStatus;
  startedAtMs: number | null;
  settledAtMs: number | null;
  error?: string;
};

export type ExactResolveOutcome<TExact> =
  | { matched: true; pinned: true; result: TExact }
  | { matched: true; pinned: false; result?: TExact }
  | { matched: false };

export type SpqvHit = {
  vector: readonly number[] | Float32Array;
  key?: string;
  model?: string;
  quant?: string;
};

export type QueryEncodeResult = {
  vector: readonly number[] | Float32Array;
  model?: string;
  latencyMs?: number;
};

export type Wave0Context = {
  signal: AbortSignal;
};

export type DenseFanoutContext = {
  signal: AbortSignal;
  vectorSource: 'spqv' | 'encoder';
  /** Bounded runner sharing the Wave-0 `<= 6` concurrency cap (coordinator closure holds no slot, avoiding deadlock at `maxConcurrency: 1`). */
  runWithLimit: <T>(task: () => Promise<T>) => Promise<T>;
};

export type Wave0Deps<TExact, TLex, TDense> = {
  exactResolve?: (ctx: Wave0Context) => Promise<ExactResolveOutcome<TExact> | null>;
  spqvLookup?: (ctx: Wave0Context) => Promise<SpqvHit | null>;
  encodeQuery?: (ctx: Wave0Context) => Promise<QueryEncodeResult | null>;
  lexicalFetch?: (ctx: Wave0Context) => Promise<TLex>;
  denseFanout?: (
    vector: readonly number[] | Float32Array,
    ctx: DenseFanoutContext,
  ) => Promise<TDense>;
  /** Optional clock override for deterministic unit tests (defaults to `Date.now`). */
  now?: () => number;
};

export type Wave0Options = {
  /** Maximum concurrent in-flight operations across Wave 0 and `ctx.runWithLimit` (1..6). */
  maxConcurrency?: number;
  /** Expected embedding dimension; non-matching or non-finite vectors fail closed as invalid. */
  expectedDim?: number;
  /** Abort `encodeQuery` as soon as `SPQV0001` returns a valid hit (defaults to `true`). */
  abortEncoderOnSpqvHit?: boolean;
};

export type Wave0Diagnostics = {
  startedAtMs: number;
  completedAtMs: number;
  maxConcurrency: number;
  peakConcurrency: number;
  shortCircuited: boolean;
  denseTrigger: 'spqv' | 'encoder' | 'none';
  branches: Record<Wave0BranchName, Wave0BranchReport>;
};

export type Wave0Result<TExact, TLex, TDense> =
  | {
      kind: 'exact_short_circuit';
      exact: TExact;
      diagnostics: Wave0Diagnostics;
    }
  | {
      kind: 'hybrid';
      lexical: TLex | undefined;
      dense: TDense | undefined;
      vectorSource: 'spqv' | 'encoder' | 'none';
      diagnostics: Wave0Diagnostics;
    };

type Limiter = {
  run: <T>(task: () => Promise<T>) => Promise<T>;
  getPeak: () => number;
};

function createConcurrencyLimiter(maxConcurrency: number): Limiter {
  let active = 0;
  let peak = 0;
  const waiters: Array<() => void> = [];

  const release = () => {
    active -= 1;
    const next = waiters.shift();
    if (next) {
      active += 1;
      if (active > peak) peak = active;
      next();
    }
  };

  const acquire = (): Promise<void> | null => {
    if (active < maxConcurrency) {
      active += 1;
      if (active > peak) peak = active;
      return null;
    }
    return new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  };

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      const wait = acquire();
      if (wait) await wait;
      try {
        return await task();
      } finally {
        release();
      }
    },
    getPeak: () => peak,
  };
}

function emptyReport(): Wave0BranchReport {
  return { status: 'skipped', startedAtMs: null, settledAtMs: null };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Validates that a query vector is non-empty, finite, and matches `expectedDim` when provided. */
export function isValidQueryVector(
  vector: unknown,
  expectedDim?: number,
): vector is readonly number[] | Float32Array {
  if (!(vector instanceof Float32Array) && !Array.isArray(vector)) return false;
  if (vector.length === 0) return false;
  if (expectedDim !== undefined && vector.length !== expectedDim) return false;
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
    sumSq += v * v;
  }
  return Number.isFinite(sumSq) && sumSq > 0;
}

function validateOptions(options: Wave0Options): {
  maxConcurrency: number;
  expectedDim: number | undefined;
  abortEncoderOnSpqvHit: boolean;
} {
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_WAVE0_CONCURRENCY;
  if (
    typeof maxConcurrency !== 'number' ||
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > HARD_MAX_WAVE0_CONCURRENCY
  ) {
    throw new RangeError(
      `maxConcurrency must be an integer in [1, ${HARD_MAX_WAVE0_CONCURRENCY}], got ${String(maxConcurrency)}`,
    );
  }
  const expectedDim = options.expectedDim;
  if (
    expectedDim !== undefined &&
    (typeof expectedDim !== 'number' || !Number.isInteger(expectedDim) || expectedDim < 1)
  ) {
    throw new RangeError(`expectedDim must be a positive integer, got ${String(expectedDim)}`);
  }
  return {
    maxConcurrency,
    expectedDim,
    abortEncoderOnSpqvHit: options.abortEncoderOnSpqvHit ?? true,
  };
}

/**
 * Coordinates Speculative Wave 0 across exact lookup, head-query vector cache,
 * live query encoding, lexical retrieval, and dense shard fanout.
 */
export async function runSpeculativeWave0<TExact, TLex, TDense>(
  deps: Wave0Deps<TExact, TLex, TDense>,
  options: Wave0Options = {},
): Promise<Wave0Result<TExact, TLex, TDense>> {
  const cfg = validateOptions(options);
  const now = deps.now ?? Date.now;
  const startedAtMs = now();
  const limiter = createConcurrencyLimiter(cfg.maxConcurrency);

  const exactAbort = new AbortController();
  const spqvAbort = new AbortController();
  const encoderAbort = new AbortController();
  const lexicalAbort = new AbortController();
  const denseAbort = new AbortController();

  const branches: Record<Wave0BranchName, Wave0BranchReport> = {
    exact: emptyReport(),
    spqv: emptyReport(),
    encoder: emptyReport(),
    lexical: emptyReport(),
    dense: emptyReport(),
  };

  let shortCircuited = false;
  let spqvWon = false;
  let denseStarted = false;
  let denseTrigger: 'spqv' | 'encoder' | 'none' = 'none';
  let lexicalResult: TLex | undefined;
  let denseResult: TDense | undefined;
  let densePromise: Promise<void> | null = null;
  let resolveShortCircuit!: (value: Wave0Result<TExact, TLex, TDense>) => void;

  const shortCircuitPromise = new Promise<Wave0Result<TExact, TLex, TDense>>((resolve) => {
    resolveShortCircuit = resolve;
  });

  const abortNonExact = (reason: string) => {
    if (!spqvAbort.signal.aborted) spqvAbort.abort(reason);
    if (!encoderAbort.signal.aborted) encoderAbort.abort(reason);
    if (!lexicalAbort.signal.aborted) lexicalAbort.abort(reason);
    if (!denseAbort.signal.aborted) denseAbort.abort(reason);
  };

  let releaseEncoderWait!: () => void;
  const encoderSupersededGate = new Promise<void>((resolve) => {
    releaseEncoderWait = resolve;
  });

  const buildDiagnostics = (): Wave0Diagnostics => ({
    startedAtMs,
    completedAtMs: now(),
    maxConcurrency: cfg.maxConcurrency,
    peakConcurrency: limiter.getPeak(),
    shortCircuited,
    denseTrigger,
    branches: {
      exact: { ...branches.exact },
      spqv: { ...branches.spqv },
      encoder: { ...branches.encoder },
      lexical: { ...branches.lexical },
      dense: { ...branches.dense },
    },
  });

  const triggerShortCircuit = (exact: TExact) => {
    if (shortCircuited) return;
    shortCircuited = true;
    abortNonExact('exact_short_circuit');
    if (branches.spqv.startedAtMs !== null && branches.spqv.settledAtMs === null) {
      branches.spqv.status = 'aborted';
    }
    if (branches.encoder.startedAtMs !== null && branches.encoder.settledAtMs === null) {
      branches.encoder.status = 'aborted';
    }
    if (branches.lexical.startedAtMs !== null && branches.lexical.settledAtMs === null) {
      branches.lexical.status = 'aborted';
    }
    if (branches.dense.startedAtMs !== null && branches.dense.settledAtMs === null) {
      branches.dense.status = 'aborted';
    }
    resolveShortCircuit({
      kind: 'exact_short_circuit',
      exact,
      diagnostics: buildDiagnostics(),
    });
  };

  const maybeStartDense = (
    vector: readonly number[] | Float32Array,
    source: 'spqv' | 'encoder',
  ) => {
    if (shortCircuited || denseStarted || !deps.denseFanout) return;
    denseStarted = true;
    denseTrigger = source;
    const fanoutFn = deps.denseFanout;
    branches.dense.startedAtMs = now();
    densePromise = Promise.resolve()
      .then(() =>
        fanoutFn(vector, {
          signal: denseAbort.signal,
          vectorSource: source,
          runWithLimit: limiter.run,
        }),
      )
      .then(
        (res) => {
          branches.dense.settledAtMs = now();
          if (shortCircuited || denseAbort.signal.aborted) {
            branches.dense.status = 'aborted';
            return;
          }
          denseResult = res;
          branches.dense.status = 'ok';
        },
        (err) => {
          branches.dense.settledAtMs = now();
          if (shortCircuited || denseAbort.signal.aborted) {
            branches.dense.status = 'aborted';
            return;
          }
          branches.dense.status = 'error';
          branches.dense.error = errorMessage(err);
        },
      );
  };

  const runExact = (): Promise<void> => {
    if (!deps.exactResolve) return Promise.resolve();
    const fn = deps.exactResolve;
    branches.exact.startedAtMs = now();
    return limiter
      .run(async () => {
        if (shortCircuited || exactAbort.signal.aborted) {
          return { matched: false } as ExactResolveOutcome<TExact>;
        }
        const outcome = await fn({ signal: exactAbort.signal });
        // Abort siblings before `limiter.run` releases its slot so queued tasks never fire post-match.
        if (outcome && outcome.matched === true && outcome.pinned === true) {
          branches.exact.settledAtMs = now();
          branches.exact.status = 'hit';
          triggerShortCircuit(outcome.result);
        }
        return outcome;
      })
      .then(
        (outcome) => {
          if (branches.exact.status === 'hit') return;
          branches.exact.settledAtMs = now();
          if (outcome && outcome.matched === true && outcome.pinned === true) {
            branches.exact.status = 'hit';
            triggerShortCircuit(outcome.result);
            return;
          }
          branches.exact.status = 'miss';
        },
        (err) => {
          branches.exact.settledAtMs = now();
          branches.exact.status = 'error';
          branches.exact.error = errorMessage(err);
        },
      );
  };

  const runSpqv = (): Promise<void> => {
    if (!deps.spqvLookup) return Promise.resolve();
    const fn = deps.spqvLookup;
    branches.spqv.startedAtMs = now();
    return limiter
      .run(async () => {
        if (shortCircuited || spqvAbort.signal.aborted) {
          return null;
        }
        const hit = await fn({ signal: spqvAbort.signal });
        // Abort encoder before `limiter.run` releases its slot so a queued encoder never starts.
        if (
          !shortCircuited &&
          !spqvAbort.signal.aborted &&
          hit &&
          isValidQueryVector(hit.vector, cfg.expectedDim)
        ) {
          spqvWon = true;
          if (cfg.abortEncoderOnSpqvHit && !encoderAbort.signal.aborted) {
            encoderAbort.abort('spqv_hit');
          }
          if (branches.encoder.startedAtMs !== null && branches.encoder.settledAtMs === null) {
            branches.encoder.status = 'superseded';
          }
        }
        return hit;
      })
      .then(
        (hit) => {
          branches.spqv.settledAtMs = now();
          if (shortCircuited || spqvAbort.signal.aborted) {
            branches.spqv.status = 'aborted';
            return;
          }
          if (!hit) {
            branches.spqv.status = 'miss';
            return;
          }
          if (!isValidQueryVector(hit.vector, cfg.expectedDim)) {
            branches.spqv.status = 'error';
            branches.spqv.error = 'invalid_spqv_vector';
            return;
          }
          branches.spqv.status = 'hit';
          if (cfg.abortEncoderOnSpqvHit && !encoderAbort.signal.aborted) {
            encoderAbort.abort('spqv_hit');
          }
          if (branches.encoder.startedAtMs !== null && branches.encoder.settledAtMs === null) {
            branches.encoder.status = 'superseded';
          }
          // Speculatively start dense shard fanout the instant SPQV0001 hits,
          // and unblock hybrid completion without awaiting the superseded encoder.
          maybeStartDense(hit.vector, 'spqv');
          releaseEncoderWait();
        },
        (err) => {
          branches.spqv.settledAtMs = now();
          if (shortCircuited || spqvAbort.signal.aborted) {
            branches.spqv.status = 'aborted';
            return;
          }
          branches.spqv.status = 'error';
          branches.spqv.error = errorMessage(err);
        },
      );
  };

  const runEncoder = (): Promise<void> => {
    if (!deps.encodeQuery) return Promise.resolve();
    const fn = deps.encodeQuery;
    branches.encoder.startedAtMs = now();
    return limiter
      .run(() => {
        if (shortCircuited || encoderAbort.signal.aborted || (denseStarted && denseTrigger === 'spqv')) {
          return Promise.resolve(null);
        }
        return fn({ signal: encoderAbort.signal });
      })
      .then(
        (encoded) => {
          branches.encoder.settledAtMs = now();
          if (shortCircuited) {
            branches.encoder.status = 'aborted';
            return;
          }
          if (spqvWon || (denseStarted && denseTrigger === 'spqv')) {
            branches.encoder.status = 'superseded';
            return;
          }
          if (encoderAbort.signal.aborted) {
            branches.encoder.status = 'aborted';
            return;
          }
          if (!encoded) {
            branches.encoder.status = 'miss';
            return;
          }
          if (!isValidQueryVector(encoded.vector, cfg.expectedDim)) {
            branches.encoder.status = 'error';
            branches.encoder.error = 'invalid_encoded_vector';
            return;
          }
          branches.encoder.status = 'hit';
          maybeStartDense(encoded.vector, 'encoder');
        },
        (err) => {
          branches.encoder.settledAtMs = now();
          if (shortCircuited) {
            branches.encoder.status = 'aborted';
            return;
          }
          if (spqvWon || (denseStarted && denseTrigger === 'spqv')) {
            branches.encoder.status = 'superseded';
            return;
          }
          if (encoderAbort.signal.aborted) {
            branches.encoder.status = 'aborted';
            return;
          }
          branches.encoder.status = 'error';
          branches.encoder.error = errorMessage(err);
        },
      );
  };

  const runLexical = (): Promise<void> => {
    if (!deps.lexicalFetch) return Promise.resolve();
    const fn = deps.lexicalFetch;
    branches.lexical.startedAtMs = now();
    return limiter
      .run(() => {
        if (shortCircuited || lexicalAbort.signal.aborted) {
          return Promise.resolve(undefined as TLex);
        }
        return fn({ signal: lexicalAbort.signal });
      })
      .then(
        (res) => {
          branches.lexical.settledAtMs = now();
          if (shortCircuited || lexicalAbort.signal.aborted) {
            branches.lexical.status = 'aborted';
            return;
          }
          lexicalResult = res;
          branches.lexical.status = 'ok';
        },
        (err) => {
          branches.lexical.settledAtMs = now();
          if (shortCircuited || lexicalAbort.signal.aborted) {
            branches.lexical.status = 'aborted';
            return;
          }
          branches.lexical.status = 'error';
          branches.lexical.error = errorMessage(err);
        },
      );
  };

  // Launch all Wave 0 branches together at t = 0 ms via Promise.allSettled.
  const exactDone = runExact();
  const spqvDone = runSpqv();
  const encDone = runEncoder();
  const lexDone = runLexical();
  // Ensure late rejections from a superseded encoder are always handled.
  void encDone.catch(() => {});

  const wave0Settled = Promise.allSettled([
    exactDone,
    spqvDone,
    lexDone,
    Promise.race([encDone, encoderSupersededGate]),
  ]).then(async (): Promise<Wave0Result<TExact, TLex, TDense>> => {
    if (shortCircuited) {
      return shortCircuitPromise;
    }
    if (densePromise) {
      await Promise.allSettled([densePromise]);
    }
    if (shortCircuited) {
      return shortCircuitPromise;
    }
    return {
      kind: 'hybrid',
      lexical: lexicalResult,
      dense: denseResult,
      vectorSource: denseTrigger,
      diagnostics: buildDiagnostics(),
    };
  });

  // Return immediately on exact short-circuit without blocking on slow branches.
  // `wave0Settled` stays caught inside Promise.allSettled so late rejections never leak.
  return Promise.race([shortCircuitPromise, wave0Settled]);
}
