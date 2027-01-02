import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_TIP_AGE_MS,
  mergeDeltaRing,
  RevocationStateUnavailableError,
  type DeltaRingDoc,
} from '../../search-server/delta-ring';

const NOW = 1_800_000_000_000;

test('merges < 5 s D1/KV hot tip updates over base shards and sorts deterministically', async () => {
  const baseDocs: DeltaRingDoc<{ title: string }>[] = [
    { docId: 'doc-a', nodeId: 1, score: 0.7, visibility_rank: 0, version: 1, updatedAtMs: NOW - 20_000, payload: { title: 'old-a' } },
    { docId: 'doc-b', nodeId: 2, score: 0.8, visibility_rank: 0, version: 1, updatedAtMs: NOW - 20_000, payload: { title: 'base-b' } },
  ];
  const tipDocs: DeltaRingDoc<{ title: string }>[] = [
    { docId: 'doc-a', nodeId: 1, score: 0.95, visibility_rank: 0, version: 2, updatedAtMs: NOW - 1_200, payload: { title: 'tip-a' } },
    { docId: 'doc-c', nodeId: 3, score: 0.85, visibility_rank: 0, version: 1, updatedAtMs: NOW - 400, payload: { title: 'tip-c' } },
  ];

  const { docs, diagnostics } = await mergeDeltaRing(baseDocs, {
    now: () => NOW,
    loadRevocationState: async () => ({ epoch: 42 }),
    loadHotTip: async () => tipDocs,
  });

  assert.deepEqual(
    docs.map((d) => ({ id: d.docId, source: d.source, title: d.payload?.title })),
    [
      { id: 'doc-a', source: 'hot_tip', title: 'tip-a' },
      { id: 'doc-c', source: 'hot_tip', title: 'tip-c' },
      { id: 'doc-b', source: 'base', title: 'base-b' },
    ],
  );
  assert.equal(diagnostics.mergedCount, 3);
  assert.equal(diagnostics.revocationEpoch, 42);
  assert.equal(diagnostics.hotTipMaxAgeMs, 1_200);
  assert.equal(diagnostics.hotTipDegraded, false);
});

test('planted negative control: 0-day statutory_takedown, revokedNodes, and visibility_rank != 0 can NEVER survive merge', async () => {
  const baseDocs: DeltaRingDoc[] = [
    { docId: 'clean-ok', nodeId: 10, score: 0.5, visibility_rank: 0 },
    { docId: 'takedown-doc', nodeId: 11, score: 0.99, visibility_rank: 0 },
    { docId: 'revoked-docid', nodeId: 12, score: 0.98, visibility_rank: 0 },
    { docId: 'revoked-node-doc', nodeId: 77, score: 0.97, visibility_rank: 0 },
    { docId: 'vis-1-base', nodeId: 13, score: 0.96, visibility_rank: 1 },
    { docId: 'vis-neg-base', nodeId: 14, score: 0.95, visibility_rank: -1 },
    { docId: 'vis-missing-base', nodeId: 15, score: 0.94, visibility_rank: undefined as unknown as number },
    { docId: 'vis-string-zero', nodeId: 16, score: 0.93, visibility_rank: '0' as unknown as number },
    { docId: 'inline-takedown', nodeId: 17, score: 0.92, visibility_rank: 0, statutory_takedown: true },
    { docId: 'inline-revoked', nodeId: 18, score: 0.91, visibility_rank: 0, revoked: true },
    { docId: 'tip-poisoned-vis', nodeId: 19, score: 0.90, visibility_rank: 0, version: 1 },
    { docId: 'node-swap-attempt', nodeId: 88, score: 0.89, visibility_rank: 0, version: 1 },
  ];
  const tipDocs: DeltaRingDoc[] = [
    // Attacker tries to resurrect taken-down doc via hot tip with visibility_rank=0 and higher version!
    { docId: 'takedown-doc', nodeId: 110, score: 1.0, visibility_rank: 0, version: 99, updatedAtMs: NOW - 100 },
    // Hot tip flips visibility_rank to 1 -> must suppress base copy too.
    { docId: 'tip-poisoned-vis', nodeId: 19, score: 0.99, visibility_rank: 1, version: 2, updatedAtMs: NOW - 100 },
    // Hot tip tries to swap nodeId off a revoked nodeId (base had 88, tip has 999) while revokedNodes has 88.
    { docId: 'node-swap-attempt', nodeId: 999, score: 0.99, visibility_rank: 0, version: 2, updatedAtMs: NOW - 100 },
  ];

  const { docs, diagnostics } = await mergeDeltaRing(baseDocs, {
    now: () => NOW,
    loadRevocationState: async () => ({
      statutoryTakedowns: ['takedown-doc'],
      revokedDocIds: ['revoked-docid'],
      revokedNodes: [77, 88],
    }),
    loadHotTip: async () => tipDocs,
  });

  assert.deepEqual(
    docs.map((d) => d.docId),
    ['clean-ok'],
  );
  assert.ok(diagnostics.droppedByRevocation >= 6);
  assert.ok(diagnostics.droppedByVisibility >= 5);
  assert.ok(diagnostics.droppedByTipTombstone >= 2);
});

test('fails closed when revocation state loader throws or returns malformed snapshot', async () => {
  const baseDocs: DeltaRingDoc[] = [{ docId: 'secret-if-unfiltered', nodeId: 1, score: 1.0, visibility_rank: 0 }];

  await assert.rejects(
    () =>
      mergeDeltaRing(baseDocs, {
        loadRevocationState: async () => {
          throw new Error('D1 unreachable');
        },
      }),
    RevocationStateUnavailableError,
  );

  await assert.rejects(
    () =>
      mergeDeltaRing(baseDocs, {
        loadRevocationState: async () => ({ revokedNodes: ['not-a-number' as unknown as number] }),
      }),
    RevocationStateUnavailableError,
  );

  await assert.rejects(
    () =>
      mergeDeltaRing(baseDocs, {
        loadRevocationState: async () => null as unknown as Record<string, never>,
      }),
    RevocationStateUnavailableError,
  );
});

test('drops stale hot tip records older than maxTipAgeMs (5 s) and degrades gracefully if hot tip errors', async () => {
  const baseDocs: DeltaRingDoc[] = [{ docId: 'base-1', nodeId: 1, score: 0.5, visibility_rank: 0 }];
  const resStale = await mergeDeltaRing(
    baseDocs,
    {
      now: () => NOW,
      loadRevocationState: async () => ({}),
      loadHotTip: async () => [
        { docId: 'too-old', nodeId: 2, score: 0.9, visibility_rank: 0, updatedAtMs: NOW - (DEFAULT_MAX_TIP_AGE_MS + 1) },
        { docId: 'future-skew', nodeId: 3, score: 0.9, visibility_rank: 0, updatedAtMs: NOW + 10_000 },
        { docId: 'fresh', nodeId: 4, score: 0.7, visibility_rank: 0, updatedAtMs: NOW - 4_999 },
      ],
    },
    { maxTipAgeMs: DEFAULT_MAX_TIP_AGE_MS },
  );
  assert.deepEqual(resStale.docs.map((d) => d.docId), ['fresh', 'base-1']);
  assert.equal(resStale.diagnostics.droppedByStaleTip, 2);

  // Hot tip failure still enforces mandatory revocation against baseDocs.
  const resDegraded = await mergeDeltaRing(
    [
      { docId: 'ok', nodeId: 1, score: 0.6, visibility_rank: 0 },
      { docId: 'revoked', nodeId: 2, score: 0.9, visibility_rank: 0 },
    ],
    {
      now: () => NOW,
      loadRevocationState: async () => ({ statutoryTakedowns: ['revoked'] }),
      loadHotTip: async () => {
        throw new Error('KV timeout');
      },
    },
  );
  assert.deepEqual(resDegraded.docs.map((d) => d.docId), ['ok']);
  assert.equal(resDegraded.diagnostics.hotTipDegraded, true);
  assert.equal(resDegraded.diagnostics.hotTipError, 'KV timeout');
});

test('regression: SQLite integer/string takedown flags, string/null revocation fields, null docs, and revoked NaN-score baseDoc', async () => {
  // 1. D1/SQLite integer & truthy-string flags must fail closed (only undefined or false allowed).
  const flagRes = await mergeDeltaRing(
    [
      { docId: 'ok-undef', nodeId: 1, score: 0.5, visibility_rank: 0 },
      { docId: 'ok-false', nodeId: 2, score: 0.4, visibility_rank: 0, statutory_takedown: false, revoked: false },
      { docId: 'td-int-1', nodeId: 3, score: 0.9, visibility_rank: 0, statutory_takedown: 1 as unknown as boolean },
      { docId: 'td-str-1', nodeId: 4, score: 0.9, visibility_rank: 0, statutory_takedown: '1' as unknown as boolean },
      { docId: 'td-str-true', nodeId: 5, score: 0.9, visibility_rank: 0, statutory_takedown: 'true' as unknown as boolean },
      { docId: 'td-null', nodeId: 6, score: 0.9, visibility_rank: 0, statutory_takedown: null as unknown as boolean },
      { docId: 'rev-int-1', nodeId: 7, score: 0.9, visibility_rank: 0, revoked: 1 as unknown as boolean },
      { docId: 'rev-str-true', nodeId: 8, score: 0.9, visibility_rank: 0, revoked: 'true' as unknown as boolean },
      { docId: 'rev-null', nodeId: 9, score: 0.9, visibility_rank: 0, revoked: null as unknown as boolean },
    ],
    { now: () => NOW, loadRevocationState: async () => ({}) },
  );
  assert.deepEqual(
    flagRes.docs.map((d) => d.docId),
    ['ok-undef', 'ok-false'],
  );
  assert.equal(flagRes.diagnostics.droppedByRevocation, 7);

  // 2. String and null revocation snapshot fields must throw RevocationStateUnavailableError (never iterate chars or throw raw TypeError).
  for (const badSnap of [
    { statutoryTakedowns: 'doc-1' as unknown as string[] },
    { revokedDocIds: 'abc' as unknown as string[] },
    { statutoryTakedowns: null as unknown as string[] },
    { revokedDocIds: null as unknown as string[] },
    { revokedNodes: null as unknown as number[] },
  ]) {
    await assert.rejects(
      () =>
        mergeDeltaRing([], {
          loadRevocationState: async () => badSnap,
        }),
      RevocationStateUnavailableError,
    );
  }

  // 3. null docs in baseDocs/tipDocs must not crash registerPoison(null).
  // 4. Revoked baseDoc with malformed NaN score must poison docId & nodeId so hot_tip cannot resurrect it.
  const poisonRes = await mergeDeltaRing(
    [
      null as unknown as DeltaRingDoc,
      { docId: 'ok-survives', nodeId: 10, score: 0.5, visibility_rank: 0 },
      { docId: 'revoked-nan', nodeId: 50, score: Number.NaN, visibility_rank: 0, statutory_takedown: 1 as unknown as boolean },
      { docId: 'revoked-list-nan', nodeId: 51, score: Number.NaN, visibility_rank: 0 },
      { docId: 'invalid-nan-base', nodeId: 52, score: Number.NaN, visibility_rank: 0 },
    ],
    {
      now: () => NOW,
      loadRevocationState: async () => ({ revokedDocIds: ['revoked-list-nan'] }),
      loadHotTip: async () => [
        null as unknown as DeltaRingDoc,
        { docId: 'revoked-nan', nodeId: 500, score: 0.99, visibility_rank: 0, updatedAtMs: NOW - 100 },
        { docId: 'other-same-node', nodeId: 50, score: 0.99, visibility_rank: 0, updatedAtMs: NOW - 100 },
        { docId: 'revoked-list-nan', nodeId: 510, score: 0.99, visibility_rank: 0, updatedAtMs: NOW - 100 },
        { docId: 'invalid-nan-base', nodeId: 520, score: 0.99, visibility_rank: 0, updatedAtMs: NOW - 100 },
      ],
    },
  );
  assert.deepEqual(
    poisonRes.docs.map((d) => d.docId),
    ['ok-survives'],
  );
  assert.ok(poisonRes.diagnostics.droppedByInvalid >= 3);
  assert.ok(poisonRes.diagnostics.droppedByRevocation >= 2);
});
