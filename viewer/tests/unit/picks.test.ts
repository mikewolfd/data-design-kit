import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { followHere, noPicks, readPicks, workedHere } from '../../src/lib/screens/picks';
import { profileChoices } from '../../src/server/node-platform';

test('every pick in the reviewed file can be read', () => {
  const { lead, charts, tables, subjects, questions, follows } = readPicks(profile.picks);
  assert.equal(lead, profile.picks.lead);
  assert.deepEqual(
    [charts.length, tables.length, subjects.length, questions.length, follows.length],
    [
      profile.picks.openingCharts.length,
      profile.picks.tablesToOpen.length,
      profile.picks.everySubject.length,
      profile.picks.questions.length,
      profile.picks.rowsToFollow.length,
    ],
  );
  assert.equal(questions[0]!.tryLabel, profile.picks.questions[0]!.tryLabel);
  assert.equal(questions[0]!.note, profile.picks.questions[0]!.note);
  assert.deepEqual(
    questions[0]!.steps.map(({ row, mark }) => ({ row, mark })),
    profile.picks.questions[0]!.steps.map(({ row, mark }) => ({ row, mark })),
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
    {
      charts: [],
      tables: [{ id: 'a/b', holds: 'Things' }],
      subjects: [],
      questions: [],
      follows: [],
    },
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
  /* A row that can't be read would open the wrong rows, so it drops the question too. */
  for (const bad of [{ row: {} }, { row: { a: true } }, { row: 'x' }, { mark: 7 }, { mark: '' }])
    assert.deepEqual(
      readPicks({ questions: [{ ...question, steps: [{ ...step, ...bad }, ...others] }] })
        .questions,
      [],
    );
  const { row: _row, mark: _mark, ...plain } = step!;
  assert.equal(
    readPicks({ questions: [{ ...question, steps: [plain, ...others] }] }).questions[0]!.steps[0]!
      .row,
    undefined,
  );
  assert.deepEqual(
    readPicks({ rowsToFollow: [{ catalog: 'a', dataset: 'b', row: {}, says: 'x' }] }).follows,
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
    question!.steps.map(({ id, column, row }) => [
      id,
      { rows: true, kept: false, columns: [column, ...Object.keys(row!)] },
    ]),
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
  /* A row is named by more columns than the first one. */
  const last = question!.steps.at(-1)!;
  assert.equal(
    workedHere(
      [question!],
      new Map([...valid, [last.id, { rows: true, kept: false, columns: [last.column] }]]),
    ),
    undefined,
  );
  const missing = new Map(valid);
  missing.delete(first.id);
  assert.equal(workedHere([question!], missing), undefined);
});

test('a row to follow is offered only when its table is here with rows and every column that names it', () => {
  const [follow] = readPicks(profile.picks).follows;
  const here = (rows: boolean, kept: boolean, columns: string[]) =>
    followHere([follow!], new Map([[follow!.id, { rows, kept, columns }]]));
  const columns = Object.keys(follow!.row);
  assert.equal(here(true, false, columns), follow);
  assert.equal(here(false, false, columns), undefined);
  assert.equal(here(true, true, columns), undefined);
  assert.equal(here(true, false, ['other_col']), undefined);
  assert.equal(followHere([follow!], new Map()), undefined);
});

test('the Node server reads picks from a named profile, and stops on one it can’t read', () => {
  assert.deepEqual(profileChoices(undefined).picks, noPicks);
  assert.deepEqual(
    profileChoices('../deploy/spicygov/federation.json').picks,
    readPicks(profile.picks),
  );
  assert.throws(() => profileChoices('../deploy/spicygov/absent.json'));
});
