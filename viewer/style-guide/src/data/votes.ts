import raw from './votes.json';
import type { Vote } from './types';

const months: Record<string, string> = { Jul: 'July', Aug: 'August', Sep: 'September', Oct: 'October', Nov: 'November', Dec: 'December' };
const billFor: Record<number, string> = { 249: 'S. 4668', 248: 'S. 4668', 247: 'S. 4668', 223: 'H.R. 5334' };

/** Senate votes 209 to 340 of 2026, newest first, read from the Senate's own vote menu. Titles are shortened. */
export const votes: Vote[] = (raw as [number, string, string, string, number, number, string][]).map(
  ([n, date, kind, result, yes, no, what]) => {
    const [day = '', month = ''] = date.split('-');
    const named = /((?:H|S)\.(?:J\.|Con\.)?(?:R\.|Res\.)? ?\d+)/.exec(what)?.[1];
    const bill = kind === 'Nomination' || what.startsWith('Group') ? undefined : (named ?? billFor[n]);
    return {
      n, kind, result, yes, no, what, month,
      date: `${month} ${Number(day)}`,
      long: `${months[month]} ${Number(day)}, 2026`,
      ...(bill ? { bill } : {}),
    };
  },
);
