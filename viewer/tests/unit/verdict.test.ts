import assert from 'node:assert/strict';
import test from 'node:test';
import { verdictOf } from '../../src/lib/screens/verdict';

type Status = 'passed' | 'failed' | 'unknown' | 'not_run';
const said = (...statuses: Status[]) => {
  const { says, rest } = verdictOf(statuses.map((status) => ({ status })));
  return rest ? `${says}. ${rest}` : says;
};

test('a check that was not run never sounds like one with no known result', () => {
  assert.equal(said('not_run'), 'One check is listed, but it wasn’t run');
  assert.equal(said('unknown'), 'One check is listed, but its result isn’t known');
  assert.equal(said('not_run', 'not_run'), '2 checks are listed, but none was run');
  assert.equal(said('unknown', 'unknown'), '2 checks are listed, but no result is known');
  assert.equal(
    said('not_run', 'not_run', 'unknown'),
    '3 checks are listed. 2 weren’t run and 1 has no known result',
  );
});

test('failed and passed checks keep the ones without a result in view', () => {
  assert.equal(said('passed'), 'The one check passed');
  assert.equal(said('passed', 'passed'), 'All 2 checks passed');
  assert.equal(said('passed', 'not_run'), '1 of 2 checks passed. 1 wasn’t run');
  assert.equal(said('failed', 'unknown'), '1 of 2 checks failed. 1 has no known result');
});
