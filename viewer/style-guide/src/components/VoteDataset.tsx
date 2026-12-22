import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Vote } from '../data/types';
import { VoteChart } from './VoteChart';
import { VoteTable } from './VoteTable';

type Props = { votes: Vote[]; start: number; rows: string; billDatasets: number; children: ReactNode };

/** The dataset page's live part: the chart and the rows behind it share one choice. */
export function VoteDataset({ votes, start, rows, billDatasets, children }: Props) {
  const [at, setAt] = useState(start);
  const vote = votes[at] as Vote;
  const first = Math.max(0, Math.min(at - 2, votes.length - 8));
  const leads = vote.bill
    ? <><a href="connections.html">Look for {vote.bill} in {billDatasets + 1} more datasets</a></>
    : vote.kind === 'Nomination' ? 'A nomination, so it leads to no bill' : 'This vote names no bill';
  return (
    <>
      <section className="wrap picture" aria-label="The newest votes"><VoteChart votes={votes} at={at} onPick={setAt}>{leads}</VoteChart></section>
      {children}
      <section className="wrap section">
        <div className="head"><h2>The rows behind the chart</h2><p className="quiet">Choose one to find it above</p></div>
        <VoteTable votes={votes.slice(first, first + 8)} open={vote.n} onOpen={(next) => setAt(votes.indexOf(next))} caption="Eight votes around the one marked on the chart" />
        <p style={{ marginTop: 12 }}><a className="link strong" href="table.html">Browse all {rows} rows</a></p>
      </section>
    </>
  );
}
