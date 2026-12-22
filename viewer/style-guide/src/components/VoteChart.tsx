import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { Vote } from '../data/types';
import { Arrow } from './Marks';

type Props = { votes: Vote[]; at: number; onPick: (at: number) => void; tall?: string; children?: ReactNode };

const bar = 0.84;
const paths = (votes: Vote[]) => {
  const last = votes.length - 1;
  const draw = (height: (vote: Vote) => number, up: boolean) => votes.map((vote, at) => `M${last - at} 100h${bar}v${up ? -height(vote) : height(vote)}h-${bar}z`).join('');
  return { yes: draw((vote) => vote.yes, true), no: draw((vote) => vote.no, false) };
};

/** Every row at once, oldest to newest. Yes rises and no falls, so the split never depends on color. */
export function VoteChart({ votes, at, onPick, tall, children }: Props) {
  const [said, setSaid] = useState('');
  const last = votes.length - 1;
  const vote = votes[at] as Vote;
  const { yes, no } = paths(votes);
  const months = votes.map((item, index) => ({ month: item.month, x: last - index })).reverse().filter((item, index, all) => item.month !== all[index - 1]?.month);
  const step = (by: number) => {
    const next = votes[at + by] as Vote;
    onPick(at + by);
    setSaid(`${next.what}: ${next.yes} yes, ${next.no} no. ${next.result}, ${next.long}`);
  };
  return (
    <div>
      <div className="picture-says">
        <p>The newest {votes.length} votes, all from the Senate. <b className="yes">Yes above the line</b>, <b className="against">no below</b>.</p>
        <p className="quiet wide">Drag across the chart to read a vote</p>
      </div>
      <div className="plot" style={tall ? ({ '--tall': tall } as CSSProperties) : undefined}>
        <svg viewBox={`0 0 ${votes.length} 200`} preserveAspectRatio="none" aria-hidden="true">
          <rect className="at" x={last - at - 0.08} y="0" width="1" height="200" />
          <path className="up" d={yes} />
          <path className="down" d={no} />
        </svg>
        <input type="range" min={0} max={last} value={last - at} onChange={(event) => onPick(last - Number(event.target.value))} aria-label="Choose a vote, oldest to newest" aria-valuetext={`${vote.what}: ${vote.yes} yes, ${vote.no} no, ${vote.result}`} />
      </div>
      <div className="ticks" aria-hidden="true">{months.map((item) => <span key={item.month} style={{ '--x': `${(item.x / votes.length) * 100}%` } as CSSProperties}>{item.month}</span>)}</div>
      <div className="readout">
        <div className="readout-text">
          <p className="what">{vote.what}</p>
          <p className="small">{vote.result}, {vote.long}. {children}</p>
        </div>
        <p className="tally"><b>{vote.yes}</b> <span>yes</span> <b>{vote.no}</b> <span>no</span></p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="step" onClick={() => step(1)} disabled={at === last} aria-label="Older vote"><Arrow to="left" /></button>
          <button type="button" className="step" onClick={() => step(-1)} disabled={at === 0} aria-label="Newer vote"><Arrow to="right" /></button>
        </div>
      </div>
      <p className="sr" role="status">{said}</p>
    </div>
  );
}

/** The chart on its own, for pages where nothing else follows the choice. */
export function VoteFront({ votes, start = 0, tall }: { votes: Vote[]; start?: number; tall?: string }) {
  const [at, setAt] = useState(start);
  return <VoteChart votes={votes} at={at} onPick={setAt} {...(tall ? { tall } : {})}><a href="dataset.html">House and Senate roll-call votes</a></VoteChart>;
}
