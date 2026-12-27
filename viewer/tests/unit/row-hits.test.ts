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

test('a whole search is not called partial', () => {
  const none = said({ results: [] });
  assert.match(none, /The rows of Alpha were searched too, and none matches/);
  assert.doesNotMatch(none, /Only some|can’t be searched|Try again/);
});

for (const reason of [
  'search_not_indexed',
  'missing_search_collection',
  'no_searchable_text',
  'members:no_searchable_text',
  'members:search_not_indexed',
  'collection_limit_reached',
])
  test(`rows skipped for ${reason} are never said to have not answered`, () => {
    for (const results of [[hit], []]) {
      const page = said({ results, skippedCatalogs: [{ reason }] });
      assert.match(page, /Some rows of Alpha can’t be searched here/);
      assert.doesNotMatch(page, /did not answer|Try again|were searched too/);
      if (!results.length) assert.match(page, /None of the rows that can be searched in Alpha/);
    }
  });

test('a part that did not answer still offers another try beside one that never can', () => {
  const page = said({
    results: [],
    skippedCatalogs: [{ reason: 'members:no_searchable_text' }, { reason: 'votes:branch_timeout' }],
  });
  assert.match(page, /did not answer/);
  assert.match(page, /Try again/);
});

test('a table that was not fully searched is named, with rows and without', () => {
  const skippedCatalogs = [{ reason: 'cases:not_fully_searched' }];
  for (const results of [[hit], []]) {
    const page = said({ results, skippedCatalogs });
    assert.match(
      page,
      /stopped before it had read all it needed in Alpha.*mention this in Cases\./,
    );
    assert.doesNotMatch(page, /can’t be searched|did not answer|Try again|none matches/);
    if (results.length) assert.match(page, /At least 1 row/);
  }
});

test('a long list of tables names the first five and counts the others', () => {
  const page = (tables: number) =>
    said({
      results: [hit],
      skippedCatalogs: Array.from({ length: tables }, (_, at) => ({
        reason: `t${at}:not_fully_searched`,
      })),
    });
  assert.doesNotMatch(page(5), /other table/);
  assert.match(page(6), / and 1 other table\./);
  assert.match(page(11), / and 6 other tables\./);
  assert.equal(page(11).match(/T\d/gi)!.length, 5);
});

test('rows searched in an older copy are said to be possibly out of date, not unsearchable', () => {
  const skippedCatalogs = [{ reason: 'cases:older_index' }];
  const some = said({ results: [hit], skippedCatalogs });
  assert.match(some, /Some tables of Alpha have changed since they were prepared for search/);
  assert.doesNotMatch(some, /can’t be searched|did not answer|Try again/);
  /* An older copy without a match doesn't show that the table has none now. */
  const none = said({ results: [], skippedCatalogs });
  assert.match(none, /Some tables of Alpha have changed/);
  assert.doesNotMatch(none, /were searched too, and none/);
  const both = said({
    results: [hit],
    skippedCatalogs: [...skippedCatalogs, { reason: 'votes:no_searchable_text' }],
  });
  assert.match(both, /Some tables of Alpha have changed/);
  assert.match(both, /Some rows of Alpha can’t be searched here/);
});
