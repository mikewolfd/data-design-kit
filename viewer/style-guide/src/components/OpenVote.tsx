import type { Vote } from '../data/types';
import { Arrow } from './Marks';

type Props = { vote: Vote; heading?: string; onNewer?: (() => void) | undefined; onOlder?: (() => void) | undefined; steps?: boolean };

/** One real row, opened up. The largest things on the page are the values people came for. */
export function OpenVote({ vote, heading = 'One row, opened up', onNewer, onOlder, steps = true }: Props) {
  return (
    <section className="plane opened" aria-label={heading}>
      <div className="opened-top">
        <h2>{heading}</h2>
        {steps && (
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="step" onClick={onNewer} disabled={!onNewer} aria-label="Newer vote"><Arrow to="left" /></button>
            <button type="button" className="step" onClick={onOlder} disabled={!onOlder} aria-label="Older vote"><Arrow to="right" /></button>
          </div>
        )}
      </div>
      <div aria-live={steps ? 'polite' : undefined} style={{ display: 'contents' }}>
        <div>
          <p className="quiet">What was voted on</p>
          <p className="opened-title two-lines">{vote.what}</p>
        </div>
        <div>
          <div className="figures">
            <p><span className="quiet">Yes votes</span><b>{vote.yes}</b></p>
            <p><span className="quiet">No votes</span><b>{vote.no}</b></p>
          </div>
          <div className="split" aria-hidden="true"><i style={{ width: `${vote.yes}%` }} /><i style={{ width: `${vote.no}%` }} /></div>
        </div>
        <dl className="record-facts">
          <div><dt>Result</dt><dd>{vote.result}</dd></div>
          <div><dt>Kind of vote</dt><dd>{vote.kind}</dd></div>
          <div><dt>Date</dt><dd>{vote.long}</dd></div>
          <div><dt>Chamber</dt><dd>Senate</dd></div>
        </dl>
      </div>
    </section>
  );
}
