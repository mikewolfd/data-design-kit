/** A search for paths that stopped early must never read as proof that there is none. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PathAnswer } from '../../src/components/screens/RowPathFinder';
import type { CatalogSnapshot } from '../../src/domain/types';
import type { GraphPathAnswer, GraphPathHop } from '../../src/lib/screens/row-paths';
import { GraphQueryClient } from '../../src/server/graph-query';

const hop = (id: string, edgeState?: GraphPathHop['edgeState']): GraphPathHop => ({
  edgeId: 'urn:x:member_of',
  direction: 'in',
  target: { dataset: 'members', key: [id] },
  ...(edgeState ? { edgeState } : {}),
});

/** The page's words for an answer the row search server gave, read by the real client. */
async function said(answer: Record<string, unknown>) {
  const snapshot = {
    id: 'a',
    graphIndexUrl: 'https://index.example/a',
    catalog: {
      id: 'urn:a',
      datasets: [
        { id: 'urn:a:members', alias: 'members' },
        { id: 'urn:a:secret', alias: 'secret', disclosure: 'withheld' },
      ],
      identities: [{ kind: 'key', dataset: 'members', fields: [{ path: [{ field: 'id' }] }] }],
      relationships: [],
    },
    audience: 'local',
  } as unknown as CatalogSnapshot;
  const client = new GraphQueryClient({
    fetchImpl: async () => Response.json({ catalog: 'urn:a', ...answer }),
  });
  const node = { dataset: 'members', key: ['Z'] };
  const read = (await client.paths(
    { catalogId: 'a', start: { dataset: 'members', key: ['A'] }, target: node, maxHops: 3 },
    { snapshot },
  )) as unknown as GraphPathAnswer;
  return renderToStaticMarkup(
    createElement(PathAnswer, {
      catalog: 'a',
      startNode: { dataset: 'members', key: ['A'] },
      startStop: { place: { catalog: 'a', dataset: 'members' }, where: { id: 'A' } },
      startTitle: 'Ada',
      startDatasetTitle: 'Members',
      graph: {
        maxHops: 6,
        datasets: { members: { title: 'Members', keys: ['id'] } },
        edges: {},
      },
      target: { node, title: 'Zoe', datasetTitle: 'Members' },
      hops: 3,
      maxAllowed: 6,
      answer: read,
      onMoreSteps: () => {},
      onFollowTrail: () => {},
    }),
  );
}

test('only a search that followed every link says there is no path', async () => {
  const whole = await said({ paths: [], more: false, unread: false });
  assert.match(whole, /No path found between this row and <b>Zoe<\/b> within 3 steps/);
  assert.match(whole, /Try up to 6 steps/);
  const early = await said({
    paths: [],
    more: false,
    unread: true,
    truncated: true,
    truncationReason: 'frontier_cap',
  });
  assert.match(early, /too many links to check them all. One may still exist/);
  assert.doesNotMatch(early, /No path found|Try up to/);
});

test('paths found before the search stopped are not called the shortest there are', async () => {
  const paths = [{ hops: [hop('B'), hop('Z')] }];
  const early = await said({ paths, more: true, unread: true });
  assert.match(early, /It has 2 steps/);
  assert.match(early, /other paths may exist, even shorter ones/);
  const whole = await said({ paths, more: false, unread: false });
  assert.doesNotMatch(whole, /may exist|More paths/);
  assert.match(await said({ paths, more: true, unread: false }), /More paths exist than the 1/);
});

test('a link that sources disagree on says so, and one read backwards does not', async () => {
  const answer = (state: GraphPathHop['edgeState']) =>
    said({ paths: [{ hops: [hop('Z', state)] }], more: false, unread: false });
  assert.match(await answer({ conflict: true }), /sources disagree/);
  assert.doesNotMatch(await answer({ conflict: false, asserted: false }), /disagree/);
});

test('a path through a withheld table is counted but not shown', async () => {
  const through = { ...hop('S'), target: { dataset: 'secret', key: ['S'] } };
  const page = await said({ paths: [{ hops: [through, hop('Z')] }], more: false, unread: false });
  assert.match(
    page,
    /Some paths go through rows the publisher keeps private, so they were left out/,
  );
  assert.doesNotMatch(page, /No path found|secret/);
});

test('each result offers its own table and receipt, and an empty result offers neither', async () => {
  const page = await said({ paths: [{ hops: [hop('Z')] }, { hops: [hop('B'), hop('Z')] }] });
  assert.equal(page.match(/Show as table/g)?.length, 2);
  assert.equal(page.match(/Copy these steps as text/g)?.length, 2);
  assert.equal(page.match(/<ol class="strand"/g)?.length, 2);
  assert.doesNotMatch(await said({ paths: [] }), /Show as table|Copy these steps as text/);
});
