import { count } from './words';
import { heard } from './senate';
import { votes } from './votes';

export type Gap = {
  title: string;
  /** How many are here. */
  here: number;
  /** How many there should be. Left out when nobody knows. */
  should?: number;
  of: string;
  says: string;
  checked?: string;
  known: [name: string, value: string][];
};

/** How much is here, in words that never round a gap away. */
export function amount({ here, should, of }: Gap): string {
  const n = here.toLocaleString('en-US');
  if (should === undefined)
    return `${here ? n : 'None'} here. How many there should be is not stated`;
  if (here >= should) return `All ${should.toLocaleString('en-US')} ${of} are here`;
  return `${n} of ${should.toLocaleString('en-US')} ${of} ${here === 1 ? 'is' : 'are'} here`;
}
export const share = ({ here, should }: Gap) =>
  should ? Math.min(100, (here / should) * 100) : undefined;

const newest = Math.max(...votes.map((vote) => vote.n));
const page = 'https://www.senate.gov/legislative/votes_new.htm';
/** What this guide's own copy of the votes lacks. The publisher's catalog records no gaps for this data. */
export const gaps: Gap[] = [
  {
    title: 'Who voted how',
    here: heard.length,
    should: votes.length,
    of: 'votes',
    says: 'The Senate lists every senator’s vote. This guide has read only four of those lists.',
    checked: 'December 22, 2026',
    known: [
      ['Who says how many', 'The Senate’s own list of votes'],
      ['Where the rest is', page],
    ],
  },
  {
    title: 'Senate votes in 2026',
    here: votes.length,
    should: newest,
    of: 'votes',
    says: 'The Senate numbers its votes from 1 each year. This guide starts at number 209, from July 23, so the 208 before it are missing.',
    checked: 'December 22, 2026',
    known: [
      ['Who says how many', `The newest vote is number ${newest}`],
      ['Where the rest is', page],
    ],
  },
  {
    title: 'House votes',
    here: 0,
    of: 'votes',
    says: 'The publisher’s data has them. This guide did not read any.',
    known: [['Where the rest is', 'https://clerk.house.gov/Votes']],
  },
];
/** Looked for and really not missing. */
export const whole: Gap = {
  title: 'Senate votes since July 23, 2026',
  here: votes.length,
  should: newest - Math.min(...votes.map((vote) => vote.n)) + 1,
  of: 'votes',
  says: 'Every number from 209 to 340 is here, with none skipped.',
  known: [],
};

export type Fill = { label: string; filled: number; why?: string };
const filled = (label: string, has: (vote: (typeof votes)[number]) => unknown, why?: string) => ({
  label,
  filled: votes.filter((vote) => has(vote) !== undefined && has(vote) !== '').length,
  ...(why ? { why } : {}),
});
export const fills: Fill[] = [
  filled(
    'Bill',
    (vote) => vote.bill,
    'A vote on a nomination has no bill, so a blank can be right.',
  ),
  filled('Vote number', (vote) => vote.n),
  filled('Date', (vote) => vote.date),
  filled('Kind of vote', (vote) => vote.kind),
  filled('Result', (vote) => vote.result),
  filled('Yes votes', (vote) => vote.yes),
  filled('No votes', (vote) => vote.no),
];
export const rows = votes.length;
export const blanks = (fill: Fill) => count(rows - fill.filled, 'row');
