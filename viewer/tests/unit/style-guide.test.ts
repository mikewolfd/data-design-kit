import assert from 'node:assert/strict';
import test from 'node:test';
import { branches, reach, trail } from '../../style-guide/src/data/graph';
import { mapOf, nameGroups } from '../../style-guide/src/data/map';
import { palettes } from '../../style-guide/src/data/palettes';
import { contrast, planeTheme } from '../../style-guide/src/data/theme';
import { columnWords, firstSentence, sharedThing, splitTitle } from '../../style-guide/src/data/words';

const joins = [
  { from: 'positions', to: 'votes', fromColumns: ['vote_id'], toColumns: ['vote_id'] },
  { from: 'votes', to: 'bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] },
  { from: 'laws', to: 'bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] },
];

test('a trail follows joins in either direction and is null when none exists', () => {
  assert.deepEqual(trail(joins, 'positions', 'laws')?.map((stop) => stop.id), ['positions', 'votes', 'bills', 'laws']);
  assert.equal(trail(joins, 'positions', 'weather'), null);
  assert.deepEqual([...reach(joins, 'laws')], [['bills', 1], ['votes', 2], ['positions', 3]]);
});

test('branches name the shared column, the list it belongs to and who else uses it', () => {
  assert.deepEqual(branches(joins, 'votes'), [
    { ways: [['vote_id']], hub: 'votes', hubColumns: ['vote_id'], others: ['positions'] },
    { ways: [['bill_id']], hub: 'bills', hubColumns: ['bill_id'], others: ['laws'] },
  ]);
});

test('several columns that point at one list stay on one line', () => {
  const codes = ['code_1', 'code_2'].map((name) => ({ from: 'plants', to: 'fuels', fromColumns: [name], toColumns: ['code'] }));
  assert.deepEqual(branches(codes, 'plants'), [{ ways: [['code_1'], ['code_2']], hub: 'fuels', hubColumns: ['code'], others: [] }]);
});

test('only known build wording is moved off a title', () => {
  assert.deepEqual(splitTitle('Public comments — native output definition'), { title: 'Public comments', titleNote: 'native output definition' });
  assert.deepEqual(splitTitle('Rates — by county'), { title: 'Rates — by county' });
});

test('names become words without inventing meaning', () => {
  assert.equal(columnWords('fec_committee_id'), 'FEC committee ID');
  assert.equal(sharedThing(['bill_id']), 'bill');
  assert.equal(columnWords('core_eia860__scd_plants'), 'Core EIA 860 scd plants');
  assert.equal(sharedThing(['plant_id_eia', 'generator_id', 'report_date']), 'generator and report date');
  assert.equal(sharedThing(['code'], 'Core EIA codes energy sources'), 'energy source');
  assert.equal(sharedThing(['odd_code']), 'odd code');
  assert.equal(firstSentence('Processing:\n  Data was cleaned.'), '');
  assert.equal(firstSentence('Records from 344 [penguins](https://x.test/a)  across\nthree islands. More.'), 'Records from 344 penguins across three islands.');
  assert.equal(firstSentence("One row per roll call: the publisher's own tally. The four tally columns are"), "One row per roll call: the publisher's own tally.");
});

test('a dataset map takes turns between shared things and counts what it leaves out', () => {
  const many = [...joins, ...['notes', 'costs', 'texts'].map((from) => ({ from, to: 'bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] }))];
  const map = mapOf(many, 'votes', 4, 2);
  assert.deepEqual(map.near.map((item) => item.id), ['positions', 'bills']);
  assert.deepEqual(map.far, [{ id: 'laws', through: 1 }, { id: 'notes', through: 1 }]);
  assert.equal(map.farMore, 2);
  assert.equal(mapOf(many, 'bills', 2).nearMore, 3);
  assert.deepEqual(mapOf(many, 'weather'), { near: [], nearMore: 0, far: [], farMore: 0 });
});

test('column names are only drawn when groups cover at least half of a wide table', () => {
  const named = (word: string, n: number) => Array.from({ length: n }, (_, at) => ({ name: `${word}_${at}` }));
  assert.deepEqual(nameGroups([...named('new', 30), ...named('age', 12)]), [{ word: 'new', count: 30 }, { word: 'age', count: 12 }]);
  assert.deepEqual(nameGroups(named('new', 10)), []);
  assert.deepEqual(nameGroups([...named('new', 10), ...Array.from({ length: 60 }, (_, at) => ({ name: `x${at}_y` }))]), []);
});

test('a publisher color is shifted until charts can be read on both pages', () => {
  for (const color of ['#ffc21a', '#0f5c4a', '#8a8a86', '#1d4ed8']) {
    const answer = planeTheme(color);
    assert.ok(answer.ok);
    assert.ok(contrast(answer.theme.light, '#ffffff') >= 5.5 && contrast(answer.theme.dark, '#0e1814') >= 5.5, color);
  }
  assert.equal(planeTheme('#fdf6e3').ok, false);
});

test('every theme stays readable in light and dark', () => {
  for (const { id, plane, light, dark } of palettes) {
    assert.ok(contrast(plane.plane, plane.onPlane) >= 7 && contrast(plane.plane, plane.onPlaneQuiet) >= 4.5, `${id} plane`);
    for (const [mode, shade] of [['light', light], ['dark', dark]] as const) {
      const grounds = [shade.ground, shade.soft, shade.picked];
      const least = (color: string) => Math.min(...grounds.map((ground) => contrast(color, ground)));
      const at = `${id} ${mode}`;
      assert.ok(least(shade.ink) >= 7, `${at} ink`);
      assert.ok(least(shade.quiet) >= 4.5, `${at} quiet`);
      assert.ok(least(shade.mark) >= 7, `${at} mark`);
      assert.ok(contrast(shade.against, shade.ground) >= 4.5, `${at} against`);
      assert.ok(contrast(shade.againstInk, shade.ground) >= 4.5, `${at} against ink`);
      assert.ok(contrast(shade.edge, shade.ground) >= 3, `${at} edge`);
      assert.ok(contrast(shade.caution, shade.ground) >= 4.5, `${at} caution`);
    }
  }
});
