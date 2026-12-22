import { votes } from './votes';

/** Bills are written many ways. "hr11270", "H.R. 11270" and "H R 11270" are one bill. */
const flat = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
export const billIn = (query: string) => {
  const key = flat(query);
  return /^(hr|s|hres|sres|hjres|sjres|hconres|sconres)\d+$/.test(key)
    ? { key, bill: votes.find((vote) => vote.bill && flat(vote.bill) === key)?.bill }
    : null;
};
