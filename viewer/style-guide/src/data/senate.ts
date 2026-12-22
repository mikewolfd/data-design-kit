import { votes } from './votes';
import raw from './positions.json';

export type Position = 'yes' | 'no' | 'absent';
export type Senator = {
  id: string;
  name: string;
  party: string;
  state: string;
  votes: { n: number; position: Position }[];
};

const said: Record<string, Position> = { Y: 'yes', N: 'no', A: 'absent' };
export const parties: Record<string, string> = { D: 'Democrat', R: 'Republican', I: 'Independent' };

/** The four votes whose senators were read, newest first. */
export const heard: number[] = raw.votes;
/** Each senator's position in those votes, read from senate.gov's file for each roll call. */
export const senators: Senator[] = (raw.senators as [string, string, string, string, string][]).map(
  ([id, name, party, state, codes]) => ({
    id,
    name,
    party,
    state,
    votes: heard.flatMap((n, at) => {
      const position = said[codes[at] ?? ''];
      return position ? [{ n, position }] : [];
    }),
  }),
);

/** The key a vote has in the publisher's files. */
export const voteId = (n: number) => `119-senate-2-${n}`;
export const positionIn = (senator: Senator, n: number) =>
  senator.votes.find((item) => item.n === n)?.position;
export const votesOn = (bill: string) => votes.filter((vote) => vote.bill === bill);
export const voteOf = (n: number) => votes.find((vote) => vote.n === n);

export const aboutBill = (bill: string) =>
  votesOn(bill)
    .map((vote) => /^[^,]+\d, (.+)$/.exec(vote.what)?.[1])
    .find(Boolean);

export { billIn } from './bills';
