import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Vote } from '../data/types';
import { count } from '../data/words';
import { fields, lookUp, type Field, type Looked } from '../data/lookup';
import { FindLine } from './FindLine';
import { OpenVote } from './OpenVote';
import { VoteTable } from './VoteTable';

type Picks = { yes?: number; month?: string; kind?: string; result?: string };
const tens = Array.from({ length: 10 }, (_, index) => index * 10);
const bin = (vote: Vote) => Math.min(9, Math.floor(vote.yes / 10));
const passes = (vote: Vote, picks: Picks, skip?: keyof Picks) =>
  (skip === 'yes' || picks.yes === undefined || bin(vote) === picks.yes) &&
  (skip === 'month' || !picks.month || vote.month === picks.month) &&
  (skip === 'kind' || !picks.kind || vote.kind === picks.kind) &&
  (skip === 'result' || !picks.result || vote.result === picks.result);
const page = 20;

type BarsProps = { name: string; values: { key: string; label: string; n: number }[]; picked?: string | undefined; onPick: (key: string) => void; low: string; high: string };

function BarFilter({ name, values, picked, onPick, low, high }: BarsProps) {
  const top = Math.max(...values.map((value) => value.n), 1);
  return (
    <div className="filter" role="group" aria-label={`Filter by ${name.toLowerCase()}`}>
      <h3>{name}</h3>
      <div className="bars">
        {values.map((value) => (
          <button key={value.key} type="button" aria-pressed={picked === value.key} disabled={!value.n && picked !== value.key} title={`${value.label}: ${count(value.n, 'vote')}`} aria-label={`${value.label}, ${count(value.n, 'vote')}`} className={picked !== undefined && picked !== value.key ? 'off' : ''} onClick={() => onPick(value.key)}>
            <i style={{ '--h': `${(value.n / top) * 100}%` } as CSSProperties} />
          </button>
        ))}
      </div>
      <p className="range"><span>{low}</span><span>{high}</span></p>
    </div>
  );
}

function ListFilter({ name, values, picked, onPick }: Omit<BarsProps, 'low' | 'high'>) {
  const [all, setAll] = useState(false);
  const top = Math.max(...values.map((value) => value.n), 1);
  const shown = all ? values : values.slice(0, 4);
  return (
    <div className="filter" role="group" aria-label={`Filter by ${name.toLowerCase()}`}>
      <h3>{name}</h3>
      <div className="choices">
        {shown.map((value) => (
          <button key={value.key} type="button" aria-pressed={picked === value.key} className={picked !== undefined && picked !== value.key ? 'off' : ''} onClick={() => onPick(value.key)}>
            <span>{value.label}</span><span>{value.n}</span>
            <i style={{ '--w': `${Math.max(1, (value.n / top) * 100)}%` } as CSSProperties} />
          </button>
        ))}
      </div>
      {values.length > 4 && <button type="button" className="link small" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show ${values.length - 4} more`}</button>}
    </div>
  );
}

/** Every chart is a filter and every filter is a chart. Counts always say how many rows were looked at. */
export function TableExplorer({ votes, total }: { votes: Vote[]; total: number }) {
  const [picks, setPicks] = useState<Picks>({});
  const [shown, setShown] = useState(page);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<Vote | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [look, setLook] = useState<{ field: Field; text: string }>({ field: fields[0]!, text: votes.find((vote) => vote.bill)?.bill ?? '' });
  const [asked, setAsked] = useState<{ field: Field; text: string; answer: Looked } | null>(null);
  const find = (field: Field, text: string) => {
    setLook({ field, text });
    setOpen(null);
    setShown(page);
    setPicks({});
    setAsked({ field, text: text.trim(), answer: lookUp(votes, field, text) });
  };
  /* A value of the wrong kind asks nothing, so the rows stay as they were. */
  const answer = asked?.answer.state === 'wrong' ? undefined : asked?.answer;
  const pick = <K extends keyof Picks>(key: K, value: Picks[K]) => {
    setShown(page);
    setAsked(null);
    setPicks((now) => {
      const next = { ...now };
      if (now[key] === value) delete next[key];
      else next[key] = value;
      return next;
    });
  };
  useEffect(() => { if (open) panel.current?.focus(); }, [open]);

  const found = answer ? (answer.state === 'found' ? answer.votes : []) : votes.filter((vote) => passes(vote, picks));
  const tally = (key: 'month' | 'kind' | 'result') => {
    const totals = new Map<string, number>(votes.map((vote) => [vote[key], 0]));
    for (const vote of votes) if (passes(vote, picks, key)) totals.set(vote[key], (totals.get(vote[key]) ?? 0) + 1);
    return [...totals].map(([label, n]) => ({ key: label, label, n }));
  };
  const byCount = (key: 'kind' | 'result') => tally(key).sort((a, b) => b.n - a.n);
  const months = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((month) => tally('month').find((item) => item.key === month) ?? { key: month, label: month, n: 0 });
  const yes = tens.map((from, index) => ({ key: String(index), label: `${from} to ${from === 90 ? 100 : from + 9} yes votes`, n: votes.filter((vote) => passes(vote, picks, 'yes') && bin(vote) === index).length }));
  const filtered = Object.keys(picks).length > 0;

  return (
    <>
      {/* A phone folds the filters so the rows come first. A choice already made is named above the rows. */}
      <button type="button" className="main second phone" style={{ marginBottom: 20 }} aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Hide filters" : "Filter the rows"}</button>
      <div className={more ? "filters" : "filters folded"}>
        <BarFilter name="Yes votes" values={yes} picked={picks.yes === undefined ? undefined : String(picks.yes)} onPick={(key) => pick('yes', Number(key))} low="0" high="100" />
        <BarFilter name="Date" values={months} picked={picks.month} onPick={(key) => pick('month', key)} low="July 2026" high="December 2026" />
        <ListFilter name="Kind of vote" values={byCount('kind')} picked={picks.kind} onPick={(key) => pick('kind', key)} />
        <ListFilter name="Result" values={byCount('result')} picked={picks.result} onPick={(key) => pick('result', key)} />
      </div>
      <div className={more || asked?.answer.state === 'none' || asked?.answer.state === 'wrong' ? undefined : 'folded'}><FindLine
        fields={fields}
        field={look.field.key}
        text={look.text}
        wrong={asked?.answer.state === 'wrong' ? asked.answer.says : undefined}
        onChange={(key, text) => {
          const field = fields.find((item) => item.key === key) ?? look.field;
          setLook({ field, text: field === look.field ? text : String(votes.find((vote) => vote[field.key] !== undefined)?.[field.key] ?? '') });
          if (asked?.answer.state === 'wrong') setAsked(null);
        }}
        onFind={() => find(look.field, look.text)}
      /></div>
      <div className="status">
        <div role="status">
          <p>{answer ? (found.length ? <><b>{count(found.length, 'vote')}</b> where {asked!.field.label.toLowerCase()} is exactly “{String(found[0]?.[asked!.field.key])}”</> : <>Not in the newest {votes.length}</>) : filtered ? <><b>{count(found.length, 'vote')}</b> in the newest {votes.length} from the Senate</> : <>Showing the <b>newest {votes.length}</b> Senate votes</>}</p>
          {filtered && !more && <p className="phone">Only where {[picks.yes !== undefined && `yes votes are ${picks.yes * 10} to ${picks.yes === 9 ? 100 : picks.yes * 10 + 9}`, picks.month && `the month is ${picks.month}`, picks.kind && `the kind of vote is ${picks.kind}`, picks.result && `the result is ${picks.result}`].filter(Boolean).join(' and ')}</p>}
          <p className="quiet small" style={{ fontSize: 'var(--size-small)' }}>{(total - votes.length).toLocaleString('en-US')} other rows {answer ? 'were not looked at' : 'are not counted here'}.</p>
        </div>
        {answer && <button type="button" className="link strong" onClick={() => setAsked(null)}>Show every row</button>}
        {filtered && <button type="button" className="link strong" onClick={() => setPicks({})}>Clear filters</button>}
      </div>
      {open && (
        <div ref={panel} tabIndex={-1} style={{ marginBottom: 24 }}>
          <OpenVote vote={open} onNewer={found.indexOf(open) > 0 ? () => setOpen(found[found.indexOf(open) - 1] ?? open) : undefined} onOlder={found.indexOf(open) >= 0 && found.indexOf(open) < found.length - 1 ? () => setOpen(found[found.indexOf(open) + 1] ?? open) : undefined} />
          <button type="button" className="link strong" onClick={() => setOpen(null)}>Close this row</button>
        </div>
      )}
      {found.length > 0 ? (
        <>
          <VoteTable votes={found.slice(0, shown)} open={open?.n} onOpen={setOpen} caption="Votes that match the filters above" />
          {found.length > shown && <button type="button" className="link strong" style={{ marginTop: 12 }} onClick={() => setShown(shown + page)}>Show {Math.min(page, found.length - shown)} more</button>}
        </>
      ) : answer?.state === 'none' ? (
        <div className="outcome outcome-stop">
          <h2>We only looked at the newest {votes.length}. “{asked!.text}” isn’t in them</h2>
          {answer.near.length > 0 ? (
            <>
              <p>Close, but not exactly the same:</p>
              <ul className="rules begin near">{answer.near.map((item) => <li key={item.value}><button type="button" className="link strong" onClick={() => find(asked!.field, item.value)}>{item.value}</button> <span className="quiet">on {count(item.n, 'row')}</span></li>)}</ul>
            </>
          ) : (
            <p>The other {(total - votes.length).toLocaleString('en-US')} rows may hold it. A connected site asks the whole table.</p>
          )}
        </div>
      ) : (
        <div className="outcome">
          <h2>None of the newest {votes.length} Senate votes match</h2>
          <p>The other {(total - votes.length).toLocaleString("en-US")} rows have not been looked at, so a match may be there.</p>
          <div className="actions"><button type="button" className="main" onClick={() => setPicks({})}>Clear filters</button></div>
        </div>
      )}
    </>
  );
}
