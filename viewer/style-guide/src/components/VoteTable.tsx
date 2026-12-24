import type { ReactNode } from 'react';
import type { Vote } from '../data/types';
import { SideScroll } from './SideScroll';

type Shown = {
  votes: Vote[];
  open?: number | undefined;
  onOpen: (vote: Vote) => void;
  caption: string;
};
type VoteColumn = 'what' | 'date' | 'kind' | 'yes' | 'no' | 'result';

const lost = (vote: Vote) => (vote.result === 'Rejected' ? 'lost' : undefined);
const isOpen = (vote: Vote, open: number | undefined) => (vote.n === open ? 'true' : undefined);

/** A few votes beside something else. A phone keeps the date and the kind under each name. */
export function VoteTable({ votes, open, onOpen, caption }: Shown) {
  return (
    <table className="table">
      <caption className="sr">{caption}</caption>
      <thead>
        <tr>
          <th scope="col" className="wide" style={{ width: '10%' }}>
            Date
          </th>
          <th scope="col" style={{ width: '44%' }}>
            What was voted on
          </th>
          <th scope="col" className="wide" style={{ width: '19%' }}>
            Kind of vote
          </th>
          <th scope="col" className="num" style={{ width: '7%' }}>
            Yes
          </th>
          <th scope="col" className="num" style={{ width: '7%' }}>
            No
          </th>
          <th scope="col" style={{ width: '13%' }}>
            Result
          </th>
        </tr>
      </thead>
      <tbody>
        {votes.map((vote) => (
          <tr key={vote.n} aria-current={isOpen(vote, open)}>
            <td className="wide" style={{ whiteSpace: 'nowrap' }}>
              {vote.date}
            </td>
            <td>
              <button type="button" className="open" onClick={() => onOpen(vote)}>
                {vote.what}
                <span
                  className="phone quiet"
                  style={{ display: 'block', fontWeight: 400, fontSize: 'var(--size-note)' }}
                >
                  {vote.kind}, {vote.date}
                </span>
              </button>
            </td>
            <td className="wide quiet">{vote.kind}</td>
            <td className="num">{vote.yes}</td>
            <td className="num">{vote.no}</td>
            <td className={lost(vote)}>{vote.result}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const headings: { key: VoteColumn; label: string; num?: boolean }[] = [
  { key: 'what', label: 'What was voted on' },
  { key: 'date', label: 'Date' },
  { key: 'kind', label: 'Kind of vote' },
  { key: 'yes', label: 'Yes', num: true },
  { key: 'no', label: 'No', num: true },
  { key: 'result', label: 'Result' },
];

/** The rows themselves. Each heading shows what its column holds, and the name stays while the rest scroll sideways. */
export function VoteRows({
  votes,
  open,
  onOpen,
  caption,
  shapes,
}: Shown & { shapes: Record<VoteColumn, ReactNode> }) {
  return (
    <SideScroll label="Rows, scrolls sideways">
      <table className="table chosen rows">
        <caption className="sr">{caption}</caption>
        <thead>
          <tr>
            {headings.map(({ key, label, num }) => (
              <th key={key} scope="col" className={num ? 'num' : undefined}>
                {label}
              </th>
            ))}
          </tr>
          <tr className="shapes">
            {headings.map(({ key }) => (
              <td key={key}>
                <div className="column-shape">{shapes[key]}</div>
              </td>
            ))}
          </tr>
        </thead>
        <tbody>
          {votes.map((vote) => (
            <tr key={vote.n} aria-current={isOpen(vote, open)}>
              <td>
                <button type="button" className="open" onClick={() => onOpen(vote)}>
                  {vote.what}
                </button>
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>{vote.date}</td>
              <td>{vote.kind}</td>
              <td className="num">{vote.yes}</td>
              <td className="num">{vote.no}</td>
              <td className={lost(vote)}>{vote.result}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </SideScroll>
  );
}
