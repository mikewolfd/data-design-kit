import type { Vote } from '../data/types';

type Props = { votes: Vote[]; open?: number | undefined; onOpen: (vote: Vote) => void; caption: string };

export function VoteTable({ votes, open, onOpen, caption }: Props) {
  return (
    <table className="table">
      <caption className="sr">{caption}</caption>
      <thead>
        <tr>
          <th scope="col" className="wide" style={{ width: '10%' }}>Date</th>
          <th scope="col" style={{ width: '44%' }}>What was voted on</th>
          <th scope="col" className="wide" style={{ width: '19%' }}>Kind of vote</th>
          <th scope="col" className="num" style={{ width: '7%' }}>Yes</th>
          <th scope="col" className="num" style={{ width: '7%' }}>No</th>
          <th scope="col" style={{ width: '13%' }}>Result</th>
        </tr>
      </thead>
      <tbody>
        {votes.map((vote) => (
          <tr key={vote.n} aria-current={vote.n === open ? 'true' : undefined}>
            <td className="wide" style={{ whiteSpace: 'nowrap' }}>{vote.date}</td>
            <td>
              <button type="button" className="open" onClick={() => onOpen(vote)}>
                {vote.what}
                <span className="phone quiet" style={{ display: 'block', fontWeight: 400, fontSize: 'var(--size-note)' }}>{vote.kind}, {vote.date}</span>
              </button>
            </td>
            <td className="wide quiet">{vote.kind}</td>
            <td className="num">{vote.yes}</td>
            <td className="num">{vote.no}</td>
            <td className={vote.result === 'Rejected' ? 'lost' : undefined}>{vote.result}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
