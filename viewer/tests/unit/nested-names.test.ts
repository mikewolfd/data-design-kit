/** Names inside a value that read the same in words must still be told apart. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Nested } from '../../src/components/screens/Nested';

const names = (value: unknown, tag: string) =>
  [
    ...renderToStaticMarkup(createElement(Nested, { value })).matchAll(
      new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'g'),
    ),
  ].map((match) => match[1]);

test('nested names that read the same keep the form they are stored in', () => {
  const list = [{ bill_id: 'a', billId: 'b', 'Bill ID': 'c', latest_vote: 'd' }];
  assert.deepEqual(names(list, 'th'), ['bill_id', 'billId', 'Bill ID', 'Latest vote']);
  assert.deepEqual(names({ a_b: '1', 'a-b': '2', other_part: '3' }, 'dt'), [
    'a_b',
    'a-b',
    'Other part',
  ]);
});
