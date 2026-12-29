import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { noPicks, readPicks } from '../../src/lib/screens/picks';
import { profileChoices } from '../../src/server/node-platform';

test('every pick in the reviewed file can be read', () => {
  const { charts, tables, subjects, questions } = readPicks(profile.picks);
  assert.deepEqual(
    [charts.length, tables.length, subjects.length, questions.length],
    [
      profile.picks.openingCharts.length,
      profile.picks.tablesToOpen.length,
      profile.picks.everySubject.length,
      profile.picks.questions.length,
    ],
  );
  assert.deepEqual(charts[0]!.only, { column: 'chamber', value: 'house' });
  assert.equal(charts[0]!.told.explain?.length, 2);
  assert.deepEqual(charts[0]!.told.also[1], {
    column: 'legis_num',
    label: 'Measure',
    numbered: true,
  });
});

test('a list without picks, or with ones that make no sense, still gives a page', () => {
  assert.deepEqual(readPicks(undefined), noPicks);
  assert.deepEqual(readPicks([]), noPicks);
  const good = { catalog: 'a', dataset: 'b', holds: 'Things' };
  const [chart] = profile.picks.openingCharts;
  assert.deepEqual(
    readPicks({
      openingCharts: [
        null,
        { ...chart, newest: 1 },
        { ...chart, only: 'x' },
        { ...chart, told: {} },
      ],
      tablesToOpen: [good, { ...good, holds: 5 }, { ...good, catalog: '' }, 'x'],
      everySubject: { 0: good },
      later: [good],
    }),
    { charts: [], tables: [{ id: 'a/b', holds: 'Things' }], subjects: [], questions: [] },
  );
  const [question] = profile.picks.questions;
  const [step, ...others] = question!.steps;
  /* Part of an answer misleads, so one bad step drops the whole question. */
  assert.deepEqual(
    readPicks({ questions: [{ ...question, steps: [{ ...step, value: '' }, ...others] }] })
      .questions,
    [],
  );
  assert.equal(readPicks({ tablesToOpen: Array(500).fill(good) }).tables.length, 24);
});

test('the Node server reads picks from a named profile, and stops on one it can’t read', () => {
  assert.deepEqual(profileChoices(undefined).picks, noPicks);
  assert.deepEqual(
    profileChoices('../deploy/spicygov/federation.json').picks,
    readPicks(profile.picks),
  );
  assert.throws(() => profileChoices('../deploy/spicygov/absent.json'));
});
