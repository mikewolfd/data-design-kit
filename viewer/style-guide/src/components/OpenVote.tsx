import type { Vote } from '../data/types';
import { Arrow } from './Marks';

type Props = { vote: Vote; onNewer?: (() => void) | undefined; onOlder?: (() => void) | undefined };

/** One row chosen from a table, said in words. */
export function OpenVote({ vote, onNewer, onOlder }: Props) {
  return (
    <section className="readout opened" aria-label="The row you chose">
      <div className="readout-text" aria-live="polite">
        <p className="what opened-title">{vote.what}</p>
        <p className="small">{vote.kind} in the Senate. {vote.result}, {vote.long}{vote.bill && <>. <a href={`follow.html?bill=${encodeURIComponent(vote.bill)}`}>Follow {vote.bill}</a></>}</p>
      </div>
      <p className="tally"><b>{vote.yes}</b> <span>yes</span> <b>{vote.no}</b> <span>no</span></p>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" className="step" onClick={onOlder} disabled={!onOlder} aria-label="Older vote"><Arrow to="left" /></button>
        <button type="button" className="step" onClick={onNewer} disabled={!onNewer} aria-label="Newer vote"><Arrow to="right" /></button>
      </div>
    </section>
  );
}
