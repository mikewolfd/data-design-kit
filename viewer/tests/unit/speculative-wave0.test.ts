import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_WAVE0_CONCURRENCY,
  HARD_MAX_WAVE0_CONCURRENCY,
  isValidQueryVector,
  runSpeculativeWave0,
} from '../../search-server/speculative-wave0';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('fires exact, spqv, encoder, and lexical together at t = 0 ms', async () => {
  const events: string[] = [];
  const exactGate = deferred<{ matched: false }>();
  const spqvGate = deferred<null>();
  const encGate = deferred<{ vector: number[] }>();
  const lexGate = deferred<{ hits: string[] }>();

  const pending = runSpeculativeWave0({
    exactResolve: () => {
      events.push('exact');
      return exactGate.promise;
    },
    spqvLookup: () => {
      events.push('spqv');
      return spqvGate.promise;
    },
    encodeQuery: () => {
      events.push('encoder');
      return encGate.promise;
    },
    lexicalFetch: () => {
      events.push('lexical');
      return lexGate.promise;
    },
    denseFanout: async (vec, ctx) => {
      events.push(`dense:${ctx.vectorSource}:${vec.length}`);
      return { hits: ['d1'] };
    },
  });

  // Yield a single microtask — all four branches must already have launched synchronously at t=0.
  await Promise.resolve();
  assert.deepEqual(events, ['exact', 'spqv', 'encoder', 'lexical']);

  exactGate.resolve({ matched: false });
  spqvGate.resolve(null);
  encGate.resolve({ vector: [0.5, 0.5] });
  lexGate.resolve({ hits: ['l1'] });

  const res = await pending;
  assert.equal(res.kind, 'hybrid');
  assert.equal(res.vectorSource, 'encoder');
  assert.deepEqual(res.lexical, { hits: ['l1'] });
  assert.deepEqual(res.dense, { hits: ['d1'] });
  assert.equal(res.diagnostics.denseTrigger, 'encoder');
  assert.equal(res.diagnostics.shortCircuited, false);
  assert.equal(res.diagnostics.maxConcurrency, DEFAULT_MAX_WAVE0_CONCURRENCY);
  assert.ok(res.diagnostics.peakConcurrency <= HARD_MAX_WAVE0_CONCURRENCY);
});

test('short-circuits immediately on pinned exact match and aborts sibling branches without leaking rejections', async () => {
  const lexGate = deferred<{ hits: string[] }>();
  const encGate = deferred<{ vector: number[] }>();
  const spqvGate = deferred<{ vector: number[] }>();
  const aborted: string[] = [];
  let denseCalled = false;

  const res = await runSpeculativeWave0({
    exactResolve: async () => ({ matched: true, pinned: true, result: { id: 'HR-1234' } }),
    spqvLookup: ({ signal }) => {
      signal.addEventListener('abort', () => {
        aborted.push('spqv');
        spqvGate.reject(new Error('spqv aborted'));
      });
      return spqvGate.promise;
    },
    encodeQuery: ({ signal }) => {
      signal.addEventListener('abort', () => {
        aborted.push('encoder');
        encGate.reject(new Error('encoder aborted'));
      });
      return encGate.promise;
    },
    lexicalFetch: ({ signal }) => {
      signal.addEventListener('abort', () => {
        aborted.push('lexical');
        lexGate.reject(new Error('lexical aborted'));
      });
      return lexGate.promise;
    },
    denseFanout: async () => {
      denseCalled = true;
      return { hits: [] };
    },
  });

  // Never waited for lexGate/encGate/spqvGate to resolve.
  assert.equal(res.kind, 'exact_short_circuit');
  assert.deepEqual(res.exact, { id: 'HR-1234' });
  assert.equal(res.diagnostics.shortCircuited, true);
  assert.equal(res.diagnostics.branches.exact.status, 'hit');
  assert.equal(denseCalled, false);
  assert.deepEqual(aborted.sort(), ['encoder', 'lexical', 'spqv']);

  // Allow late rejections to flush — must remain handled.
  await new Promise((r) => setTimeout(r, 10));
});

test('does NOT short-circuit on unpinned exact match (fails closed to hybrid)', async () => {
  const res = await runSpeculativeWave0({
    exactResolve: async () => ({ matched: true, pinned: false, result: { id: 'unpinned' } }),
    lexicalFetch: async () => ({ hits: ['lex1'] }),
  });
  assert.equal(res.kind, 'hybrid');
  assert.equal(res.diagnostics.shortCircuited, false);
  assert.equal(res.diagnostics.branches.exact.status, 'miss');
  assert.deepEqual(res.lexical, { hits: ['lex1'] });
});

test('starts dense shard fanout immediately when SPQV0001 hits and supersedes slow encoder', async () => {
  const encGate = deferred<{ vector: number[] }>();
  const events: string[] = [];
  let encoderAborted = false;

  const res = await runSpeculativeWave0({
    exactResolve: async () => ({ matched: false }),
    spqvLookup: async () => {
      events.push('spqv_hit');
      return { vector: new Float32Array([0.6, 0.8]), key: 'q:budget' };
    },
    encodeQuery: ({ signal }) => {
      signal.addEventListener('abort', () => {
        encoderAborted = true;
        events.push('encoder_aborted');
        encGate.resolve({ vector: [1, 0] });
      });
      return encGate.promise;
    },
    lexicalFetch: async () => ({ hits: ['lex1'] }),
    denseFanout: async (vec, ctx) => {
      events.push(`dense_start:${ctx.vectorSource}`);
      assert.equal(vec.length, 2);
      return { hits: ['dense_spqv'] };
    },
  });

  assert.equal(res.kind, 'hybrid');
  assert.equal(res.vectorSource, 'spqv');
  assert.deepEqual(res.dense, { hits: ['dense_spqv'] });
  assert.equal(encoderAborted, true);
  assert.equal(res.diagnostics.branches.spqv.status, 'hit');
  assert.equal(res.diagnostics.branches.encoder.status, 'superseded');
  assert.deepEqual(events, ['spqv_hit', 'encoder_aborted', 'dense_start:spqv']);
});

test('enforces <= 6 concurrency cap across Wave 0 and shard fanout via runWithLimit', async () => {
  let active = 0;
  let maxObserved = 0;

  const res = await runSpeculativeWave0(
    {
      exactResolve: async () => ({ matched: false }),
      spqvLookup: async () => ({ vector: [1, 0, 0] }),
      lexicalFetch: async () => {
        active += 1;
        maxObserved = Math.max(maxObserved, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return ['l1'];
      },
      denseFanout: async (_vec, ctx) => {
        const shardIds = Array.from({ length: 16 }, (_, i) => i);
        return Promise.all(
          shardIds.map((id) =>
            ctx.runWithLimit(async () => {
              active += 1;
              maxObserved = Math.max(maxObserved, active);
              await new Promise((r) => setTimeout(r, 5));
              active -= 1;
              return id;
            }),
          ),
        );
      },
    },
    { maxConcurrency: 6 },
  );

  assert.equal(res.kind, 'hybrid');
  assert.equal(res.dense?.length, 16);
  assert.ok(maxObserved <= 6, `Expected peak <= 6, got ${maxObserved}`);
  assert.ok(res.diagnostics.peakConcurrency <= 6);
});

test('rejects invalid maxConcurrency > 6 and rejects invalid/non-finite SPQV vector (falls back to encoder)', async () => {
  await assert.rejects(() => runSpeculativeWave0({}, { maxConcurrency: 7 }), RangeError);
  await assert.rejects(() => runSpeculativeWave0({}, { maxConcurrency: 0 }), RangeError);
  await assert.rejects(() => runSpeculativeWave0({}, { expectedDim: 0 }), RangeError);

  assert.equal(isValidQueryVector([0, 0]), false);
  assert.equal(isValidQueryVector([NaN, 1]), false);
  assert.equal(isValidQueryVector([1, 2], 3), false);
  assert.equal(isValidQueryVector(new Float32Array([0.3, 0.4]), 2), true);

  const res = await runSpeculativeWave0(
    {
      spqvLookup: async () => ({ vector: [NaN, 1] }),
      encodeQuery: async () => ({ vector: [0.6, 0.8] }),
      denseFanout: async (_vec, ctx) => ctx.vectorSource,
    },
    { expectedDim: 2 },
  );

  assert.equal(res.kind, 'hybrid');
  assert.equal(res.vectorSource, 'encoder');
  assert.equal(res.dense, 'encoder');
  assert.equal(res.diagnostics.branches.spqv.status, 'error');
  assert.equal(res.diagnostics.branches.spqv.error, 'invalid_spqv_vector');
});

test('does not deadlock at maxConcurrency = 1 when denseFanout uses runWithLimit', async () => {
  const res = await runSpeculativeWave0(
    {
      exactResolve: async () => ({ matched: false }),
      spqvLookup: async () => ({ vector: [1, 0] }),
      denseFanout: async (_vec, ctx) =>
        Promise.all([
          ctx.runWithLimit(async () => 's0'),
          ctx.runWithLimit(async () => 's1'),
        ]),
    },
    { maxConcurrency: 1 },
  );
  assert.equal(res.kind, 'hybrid');
  assert.deepEqual(res.dense, ['s0', 's1']);
  assert.equal(res.diagnostics.peakConcurrency, 1);
});

test('regression: slow non-aborting superseded encoder does NOT delay fast SPQV+lexical+dense hybrid return', async () => {
  const start = Date.now();
  let encoderSettledLate = false;
  const res = await runSpeculativeWave0({
    exactResolve: async () => ({ matched: false }),
    spqvLookup: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { vector: [0.6, 0.8] };
    },
    encodeQuery: async () => {
      // Deliberately ignores AbortSignal and rejects late.
      await new Promise((r) => setTimeout(r, 120));
      encoderSettledLate = true;
      throw new Error('late encoder failure');
    },
    lexicalFetch: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ['l1'];
    },
    denseFanout: async (_vec, ctx) => {
      await new Promise((r) => setTimeout(r, 5));
      return { source: ctx.vectorSource };
    },
  });
  const elapsedMs = Date.now() - start;

  assert.equal(res.kind, 'hybrid');
  assert.equal(res.vectorSource, 'spqv');
  assert.deepEqual(res.lexical, ['l1']);
  assert.deepEqual(res.dense, { source: 'spqv' });
  assert.equal(encoderSettledLate, false);
  assert.ok(elapsedMs < 80, `Expected fast SPQV return < 80ms, got ${elapsedMs}ms`);
  assert.equal(res.diagnostics.branches.encoder.status, 'superseded');

  // Snapshot diagnostics must stay immutable when the late encoder rejects.
  const encoderSnapshot = { ...res.diagnostics.branches.encoder };
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(encoderSettledLate, true);
  assert.deepEqual(res.diagnostics.branches.encoder, encoderSnapshot);
});

test('regression: rejects sumSq overflow to Infinity, clones diagnostics on short-circuit, and skips queued aborted branches', async () => {
  assert.equal(isValidQueryVector([1e200, 1e200]), false);

  let invokedAfterAbort = 0;
  const res = await runSpeculativeWave0(
    {
      exactResolve: async () => ({ matched: true, pinned: true, result: { id: 'PIN-1' } }),
      spqvLookup: async () => {
        invokedAfterAbort += 1;
        return { vector: [1, 0] };
      },
      encodeQuery: async () => {
        invokedAfterAbort += 1;
        return { vector: [1, 0] };
      },
      lexicalFetch: async () => {
        invokedAfterAbort += 1;
        return ['should-not-run'];
      },
    },
    { maxConcurrency: 1 },
  );

  assert.equal(res.kind, 'exact_short_circuit');
  assert.equal(invokedAfterAbort, 0);
  const lexSnapshot = { ...res.diagnostics.branches.lexical };
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(res.diagnostics.branches.lexical, lexSnapshot);
});
