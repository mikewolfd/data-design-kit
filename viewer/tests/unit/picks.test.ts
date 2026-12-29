import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { noPicks, readPicks, workedHere } from '../../src/lib/screens/picks';
import { profileChoices } from '../../src/server/node-platform';

test('every pick in the reviewed file can be read', () => {
  const { lead, charts, tables, subjects, questions } = readPicks(profile.picks);
  assert.equal(lead, profile.picks.lead);
  assert.deepEqual(
    [charts.length, tables.length, subjects.length, questions.length],
    [
      profile.picks.openingCharts.length,
      profile.picks.tablesToOpen.length,
      profile.picks.everySubject.length,
      profile.picks.questions.length,
    ],
  );
  assert.equal(questions[0]!.tryLabel, profile.picks.questions[0]!.tryLabel);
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
  assert.equal(readPicks({ lead: '   ' }).lead, undefined);
  assert.equal(readPicks({ lead: 5 }).lead, undefined);
  assert.equal(readPicks({ lead: 'x'.repeat(201) }).lead, undefined);
  assert.equal(readPicks({ lead: 'Valid subject lead.' }).lead, 'Valid subject lead.');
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
  const { tryLabel: _drop, ...withoutTryLabel } = question!;
  const [step, ...others] = question!.steps;
  /* Part of an answer misleads, so one bad step drops the whole question. */
  assert.deepEqual(
    readPicks({ questions: [{ ...question, steps: [{ ...step, value: '' }, ...others] }] })
      .questions,
    [],
  );
  /* Two steps in the same table do not connect two tables. */
  assert.deepEqual(
    readPicks({ questions: [{ ...question, steps: [step, { ...step, value: '78701' }] }] })
      .questions,
    [],
  );
  /* Invalid tryLabel drops the question; omitted tryLabel stays omitted for generic fallback. */
  assert.deepEqual(readPicks({ questions: [{ ...question, tryLabel: '' }] }).questions, []);
  assert.deepEqual(readPicks({ questions: [{ ...question, tryLabel: 42 }] }).questions, []);
  assert.equal(readPicks({ questions: [withoutTryLabel] }).questions[0]!.tryLabel, undefined);
  assert.equal(readPicks({ tablesToOpen: Array(500).fill(good) }).tables.length, 24);
});

test('a worked question is shown only when every table is public, not kept, has rows, and exposes its column', () => {
  const [question] = readPicks(profile.picks).questions;
  const valid = new Map(
    question!.steps.map(({ id, column }) => [id, { rows: true, kept: false, columns: [column] }]),
  );
  assert.equal(workedHere([question!], valid), question);
  const first = question!.steps[0]!;
  assert.equal(
    workedHere(
      [question!],
      new Map([...valid, [first.id, { rows: false, kept: false, columns: [first.column] }]]),
    ),
    undefined,
  );
  assert.equal(
    workedHere(
      [question!],
      new Map([...valid, [first.id, { rows: true, kept: true, columns: [first.column] }]]),
    ),
    undefined,
  );
  assert.equal(
    workedHere(
      [question!],
      new Map([...valid, [first.id, { rows: true, kept: false, columns: ['other_col'] }]]),
    ),
    undefined,
  );
  const missing = new Map(valid);
  missing.delete(first.id);
  assert.equal(workedHere([question!], missing), undefined);
});

test('the Node server reads picks from a named profile, and stops on one it can’t read', () => {
  assert.deepEqual(profileChoices(undefined).picks, noPicks);
  assert.deepEqual(
    profileChoices('../deploy/spicygov/federation.json').picks,
    readPicks(profile.picks),
  );
  assert.throws(() => profileChoices('../deploy/spicygov/absent.json'));
});
