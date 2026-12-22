import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Vote } from '../data/types';
import { OpenVote } from './OpenVote';
import { Strand, type Node } from './Strand';
import { VoteTable } from './VoteTable';

type Props = { votes: Vote[]; start: number; rows: string; billDatasets: number; children: ReactNode };

/** The dataset page's live part: the opened row, where that row leads, and the rows around it share one choice. */
export function VoteDataset({ votes, start, rows, billDatasets, children }: Props) {
  const [at, setAt] = useState(start);
  const vote = votes[at] as Vote;
  const first = Math.max(0, Math.min(at - 2, votes.length - 8));
  const nodes: Node[] = [
    { kind: 'Who they are', title: 'Legislators', says: 'One row per legislator', href: 'connections.html' },
    { tie: 'same member', kind: 'Who voted which way', title: 'Member vote positions', says: 'One row per member, per vote', href: 'connections.html' },
    { tie: 'same vote', here: true, kind: 'This vote', title: `${vote.yes} to ${vote.no}`, says: 'Recorded by the U.S. Senate, published by Spicy Regs' },
    ...(vote.bill
      ? [
          { tie: 'same bill', kind: 'What it was about', title: vote.bill, says: 'In Congressional bills', href: 'connections.html' },
          { tie: 'same bill', kind: 'What else touches it', title: `${billDatasets} more datasets`, says: 'Amendments, committee reports, cost estimates and others', href: 'connections.html' },
        ]
      : [{ tie: 'no bill', stop: true, kind: 'What it was about', title: vote.kind === 'Nomination' ? 'A nomination' : 'Not a bill', says: 'This vote names no bill, so the trail stops here' }]),
  ];
  return (
    <>
      <div className="hero">
        <div className="hero-words">{children}</div>
        <OpenVote vote={vote} onNewer={at > 0 ? () => setAt(at - 1) : undefined} onOlder={at < votes.length - 1 ? () => setAt(at + 1) : undefined} />
      </div>
      <section className="wrap section">
        <div className="head"><h2>Follow this vote into other data</h2><p className="quiet">Changes with the row you open</p></div>
        <Strand nodes={nodes} label="Datasets this vote connects to" />
      </section>
      <section className="wrap section">
        <div className="head"><h2>More rows</h2><p className="quiet">Newest first. Choose one to open it above.</p></div>
        <VoteTable votes={votes.slice(first, first + 8)} open={vote.n} onOpen={(next) => setAt(votes.indexOf(next))} caption="Eight votes around the one opened above" />
        <p style={{ marginTop: 12 }}><a className="link strong" href="table.html">Browse all {rows} rows</a></p>
      </section>
    </>
  );
}
