/** A row search that only partly answered must never read as a whole one. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RowHits, type Inside } from '../../src/components/screens/RowHits';

const shelf = { id: 'a', title: 'Alpha' };
const said = (found: Inside[string]) =>
  renderToStaticMarkup(
    createElement(RowHits, {
      shelves: [shelf] as never,
      inside: { a: found },
      query: 'court opinions',
      titles: new Map([['a/cases', 'Cases']]),
      unread: [],
      onLook: () => {},
    }),
  );
const hit = { title: 'One', locator: { catalogId: 'a', dataset: 'cases' } };
const late = [{ reason: 'branch_timeout' }];

test('a search with a part that did not answer says so, with rows and without', () => {
  const some = said({ results: [hit], hasMore: false, skippedCatalogs: late });
  assert.match(some, /At least 1 row/);
  assert.match(some, /Only some of the rows of Alpha were searched/);
  const none = said({ results: [], skippedCatalogs: late });
  assert.match(none, /Only some of the rows of Alpha were searched/);
  assert.doesNotMatch(none, /none matches/);
});

test('a whole search, or one that skipped only what was never indexed, is not called partial', () => {
  assert.match(said({ results: [] }), /none matches/);
  assert.doesNotMatch(
    said({ results: [hit], skippedCatalogs: [{ reason: 'search_not_indexed' }] }),
    /Only some/,
  );
});
