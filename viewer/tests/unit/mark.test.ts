/** The words a link points at inside a long value. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { findMark, markAsked, markedText } from '../../src/lib/screens/mark';

test('words are found whatever their capitals and line breaks', () => {
  assert.deepEqual(findMark('We got About\n 220,000 (total).', 'about 220,000 (total)'), [7, 29]);
  assert.equal(findMark('We got 220.000', '220,000'), undefined);
  assert.equal(findMark('anything', '  '), undefined);
});

test('a long text keeps what stands around the words, and says where text was left out', () => {
  const text = `${'a'.repeat(5000)} here ${'b'.repeat(5000)}`;
  const at = findMark(text, 'here')!;
  const part = markedText(text, at, false);
  assert.equal(part.words, 'here');
  assert.ok(part.before.startsWith('…a') && part.after.endsWith('b…'));
  assert.ok(part.before.length + part.after.length < 1300);
  const all = markedText(text, at, true);
  assert.equal(all.before + all.words + all.after, text);
});

test('an address without words points at nothing, and a long one is cut', () => {
  assert.equal(markAsked(null), undefined);
  assert.equal(markAsked('  '), undefined);
  assert.equal(markAsked('x'.repeat(500))!.length, 200);
});
