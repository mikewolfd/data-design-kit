import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMITS, ontologyResultBudget, resultBudget } from '../../src/server/shared';

test('the ontology response may exceed a row page but stays within its work budget', () => {
  const ontology = { concepts: [{ occurrences: 'x'.repeat(LIMITS.resultBytes * 2) }] };
  assert.throws(() => resultBudget(ontology), /response byte budget/);
  assert.equal(ontologyResultBudget(ontology), ontology);
  const oversized = { concepts: [{ occurrences: 'x'.repeat(LIMITS.resultBytes * 8) }] };
  assert.throws(() => ontologyResultBudget(oversized), /Filter by catalog or concept/);
});
