import { heard, parties, positionIn, senators, voteId, voteOf, type Senator } from './senate';
import type { Vote } from './types';
import { votes } from './votes';
import { count } from './words';

/** One answer. The SQL and the rows come from the same choices, and a test runs the SQL to prove they agree. */
export type Answer = {
  says: string;
  heads: string[];
  rows: { key: string; href?: string; cells: (string | number)[] }[];
  sql: string;
  reads: string;
};
export type QuestionId = 'broke' | 'moved' | 'said' | 'close' | 'month';
export type Choices = {
  vote: number;
  other: number;
  position: 'yes' | 'no' | 'absent';
  margin: number;
  month: string;
};

export const first: Choices = {
  vote: heard[1] ?? 0,
  other: heard[3] ?? 0,
  position: 'no',
  margin: 5,
  month: '',
};
export const months = [...new Set(votes.map((vote) => vote.long.split(' ')[0] ?? ''))];
const numbers: Record<string, string> = {
  July: '07',
  August: '08',
  September: '09',
  October: '10',
  November: '11',
  December: '12',
};
const stored = { yes: 'yea', no: 'nay', absent: 'not_voting' };
export const names: Record<QuestionId, string> = {
  broke: 'Which senators broke with most of their party?',
  moved: 'Who changed sides between two votes?',
  said: 'Who voted yes, no or not at all?',
  close: 'Which votes were close?',
  month: 'How many votes were held each month?',
};
const steps: Record<string, string> = {
  'Passage of the Bill': 'passing',
  'Cloture Motion': 'ending debate on',
  'Cloture on the Motion to Proceed': 'taking up',
};
export const voteName = (n: number) => {
  const vote = voteOf(n);
  return vote ? `${steps[vote.kind] ?? vote.kind.toLowerCase()} ${vote.what.split(',')[0]}` : '';
};

const people = 'member_votes, one row per senator per vote';
const calls = 'roll_call_votes, one row per vote';
const person = (senator: Senator, ...more: string[]) => ({
  key: senator.id,
  href: `follow.html?senator=${senator.id}`,
  cells: [senator.name, parties[senator.party] ?? senator.party, senator.state, ...more],
});
const byName = (a: Senator, b: Senator) =>
  a.name.localeCompare(b.name) || a.state.localeCompare(b.state);
const margin = (vote: Vote) => Math.abs(vote.yes - vote.no);

/** What most of a party did. An even split has no majority, so nobody can break with it. */
export function usual(n: number) {
  const out = new Map<string, 'yes' | 'no'>();
  for (const party of new Set(senators.map((senator) => senator.party))) {
    const own = senators
      .filter((senator) => senator.party === party)
      .map((senator) => positionIn(senator, n));
    const yes = own.filter((item) => item === 'yes').length;
    const no = own.filter((item) => item === 'no').length;
    if (yes !== no) out.set(party, yes > no ? 'yes' : 'no');
  }
  return out;
}

export function answer(question: QuestionId, pick: Choices): Answer {
  if (question === 'broke') {
    const most = usual(pick.vote);
    const found = senators
      .filter((senator) => {
        const own = positionIn(senator, pick.vote);
        return (
          own && own !== 'absent' && most.has(senator.party) && own !== most.get(senator.party)
        );
      })
      .sort(byName);
    const only = new Set(found.map((senator) => senator.party));
    return {
      says: found.length
        ? `${count(found.length, 'senator')}${only.size === 1 ? `, ${found.length === 1 ? 'a' : 'all'} ${parties[found[0]?.party ?? '']}${found.length === 1 ? '' : 's'}` : ''}`
        : 'No senator did',
      heads: ['Senator', 'Party', 'State', 'Voted', 'Most of the party'],
      rows: found.map((senator) =>
        person(senator, positionIn(senator, pick.vote) ?? '', most.get(senator.party) ?? ''),
      ),
      reads: people,
      sql: `WITH said AS (
  SELECT member_name, party, state, position_normalized AS position
  FROM member_votes
  WHERE vote_id = '${voteId(pick.vote)}'
    AND position_normalized IN ('yea', 'nay')
), party_side AS (
  SELECT party,
         CASE WHEN sum(position = 'yea') > sum(position = 'nay') THEN 'yea'
              WHEN sum(position = 'yea') < sum(position = 'nay') THEN 'nay' END AS most
  FROM said GROUP BY party
)
SELECT member_name, party, state, position, most
FROM said JOIN party_side USING (party)
WHERE position <> most
ORDER BY member_name, state`,
    };
  }
  if (question === 'moved') {
    const found = senators
      .filter((senator) => {
        const pair = [positionIn(senator, pick.vote), positionIn(senator, pick.other)];
        return pair.includes('yes') && pair.includes('no');
      })
      .sort(byName);
    return {
      says:
        pick.vote === pick.other
          ? 'Choose two different votes'
          : found.length
            ? count(found.length, 'senator')
            : 'No senator did',
      heads: [
        'Senator',
        'Party',
        'State',
        voteOf(pick.vote)?.date ?? '',
        voteOf(pick.other)?.date ?? '',
      ],
      rows: found.map((senator) =>
        person(
          senator,
          positionIn(senator, pick.vote) ?? '',
          positionIn(senator, pick.other) ?? '',
        ),
      ),
      reads: people,
      sql: `SELECT a.member_name, a.party, a.state,
       a.position_normalized AS first_vote, b.position_normalized AS second_vote
FROM member_votes a
JOIN member_votes b ON a.lis_id = b.lis_id
WHERE a.vote_id = '${voteId(pick.vote)}'
  AND b.vote_id = '${voteId(pick.other)}'
  AND a.position_normalized IN ('yea', 'nay')
  AND b.position_normalized IN ('yea', 'nay')
  AND a.position_normalized <> b.position_normalized
ORDER BY a.member_name, a.state`,
    };
  }
  if (question === 'said') {
    const found = senators
      .filter((senator) => positionIn(senator, pick.vote) === pick.position)
      .sort(byName);
    return {
      says: count(found.length, 'senator'),
      heads: ['Senator', 'Party', 'State'],
      rows: found.map((senator) => person(senator)),
      reads: people,
      sql: `SELECT member_name, party, state
FROM member_votes
WHERE vote_id = '${voteId(pick.vote)}'
  AND position_normalized = '${stored[pick.position]}'
ORDER BY member_name, state`,
    };
  }
  if (question === 'close') {
    const found = votes
      .filter(
        (vote) => margin(vote) <= pick.margin && (!pick.month || vote.long.startsWith(pick.month)),
      )
      .sort((a, b) => margin(a) - margin(b) || b.n - a.n);
    const from = `2026-${numbers[pick.month]}`;
    return {
      says: found.length ? count(found.length, 'vote') : 'None were',
      heads: ['What was voted on', 'Date', 'Yes', 'No', 'Apart by'],
      rows: found.map((vote) => ({
        key: String(vote.n),
        href: `follow.html?vote=${vote.n}`,
        cells: [vote.what, vote.date, vote.yes, vote.no, margin(vote)],
      })),
      reads: calls,
      sql: `SELECT roll_number, vote_day, yea, nay, abs(yea - nay) AS apart
FROM roll_call_votes
WHERE chamber = 'senate' AND congress = '119' AND session = '2'
  AND CAST(roll_number AS INTEGER) BETWEEN 209 AND 340
  AND abs(yea - nay) <= ${pick.margin}${pick.month ? `\n  AND vote_day LIKE '${from}-%'` : ''}
ORDER BY apart, CAST(roll_number AS INTEGER) DESC`,
    };
  }
  const found = [...months]
    .reverse()
    .map((month) => ({ month, n: votes.filter((vote) => vote.long.startsWith(month)).length }));
  const most = [...found].sort((a, b) => b.n - a.n)[0];
  return {
    says: `${most?.month} had the most, with ${most?.n}`,
    heads: ['Month', 'Votes'],
    rows: found.map(({ month, n }) => ({ key: month, cells: [month, n] })),
    reads: calls,
    sql: `SELECT substr(vote_day, 1, 7) AS month, count(*) AS votes
FROM roll_call_votes
WHERE chamber = 'senate' AND congress = '119' AND session = '2'
  AND CAST(roll_number AS INTEGER) BETWEEN 209 AND 340
GROUP BY month
ORDER BY month`,
  };
}
