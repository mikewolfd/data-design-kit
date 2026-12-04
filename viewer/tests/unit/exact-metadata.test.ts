import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMetadata } from '../../src/domain/exact';

test('metadata preserves exact numbers, opaque keys, and literal transport tags', () => {
  const value = parseMetadata(String.raw`{
    "safe": 9007199254740991,
    "exact": [9007199254740993, -0.00, 1E+03, 1e1000],
    "__proto__": {"constructor": true},
    "literal": {"$number": "text", "$object": [1.00]},
    "escaped": "line\n\u1234"
  }`);
  assert.equal(Object.getPrototypeOf(value), null);
  assert.equal(Object.getPrototypeOf(value.__proto__), null);
  assert.equal(value.__proto__.constructor, true);
  assert.equal(value.safe, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(value.exact, ['9007199254740993', '-0.00', '1E+03', '1e1000'].map(
    ($number) => ({ $number }),
  ));
  assert.deepEqual(value.literal.$object, [
    ['$number', 'text'],
    ['$object', [{ $number: '1.00' }]],
  ]);
  assert.equal(value.escaped, 'line\n\u1234');
});

test('metadata requires strict JSON and enforces exact-value and structure budgets', () => {
  for (const input of ['/* comment */ {}', '{"x":1,}', '{"x":01}', '[1,,2]', '{} []'])
    assert.throws(() => parseMetadata(input), SyntaxError);
  assert.throws(() => parseMetadata(String.raw`{"x":1,"\u0078":1}`), /Duplicate JSON key: x/);
  assert.throws(() => parseMetadata('1e1001'), /exact-value budget/);
  assert.throws(() => parseMetadata('['.repeat(49) + '0' + ']'.repeat(49)), /structure.*budget/);
});
