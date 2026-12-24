import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Vote } from '../data/types';
import { count } from '../data/words';
import { fields, lookUp, type Field, type Looked } from '../data/lookup';
import { FindLine } from './FindLine';
import { HeadingChart } from './HeadingChart';
import { OpenVote } from './OpenVote';
import { VoteRows } from './VoteTable';

type Picks = { yes?: number; no?: number; month?: string; kind?: string; result?: string };
/* Five bars of votes, so each is wide enough to press. */
const steps = [0, 20, 40, 60, 80];
const step = (votes: number) => Math.min(steps.length - 1, Math.floor(votes / 20));
const range = (at: number) => `${steps[at]} to ${at === steps.length - 1 ? 100 : steps[at]! + 19}`;
/* Pairs of months, for the same reason. */
const stretches = ['Jul to Aug', 'Sep to Oct', 'Nov to Dec'];
const stretch = (vote: Vote) => stretches.find((name) => name.includes(vote.month));
const passes = (vote: Vote, picks: Picks, skip?: keyof Picks) =>
  (skip === 'yes' || picks.yes === undefined || step(vote.yes) === picks.yes) &&
  (skip === 'no' || picks.no === undefined || step(vote.no) === picks.no) &&
  (skip === 'month' || !picks.month || stretch(vote) === picks.month) &&
  (skip === 'kind' || !picks.kind || vote.kind === picks.kind) &&
  (skip === 'result' || !picks.result || vote.result === picks.result);
const pages = { narrow: 20, wide: 100 };

const phone = '(max-width: 820px)';
const onNarrow = (tell: () => void) => {
  const query = window.matchMedia(phone);
  query.addEventListener('change', tell);
  return () => query.removeEventListener('change', tell);
};

/** Every chart is a filter and every filter is a chart. Counts always say how many rows were looked at. */
export function TableExplorer({ votes, total }: { votes: Vote[]; total: number }) {
  const [picks, setPicks] = useState<Picks>({});
  const [turns, setTurns] = useState(1);
  const [finding, setFinding] = useState(false);
  const narrow = useSyncExternalStore(
    onNarrow,
    () => window.matchMedia(phone).matches,
    () => false,
  );
  const page = narrow ? pages.narrow : pages.wide;
  const shown = turns * page;
  const room = narrow ? 3 : 4;
  const [open, setOpen] = useState<Vote | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [look, setLook] = useState<{ field: Field; text: string }>({
    field: fields[0]!,
    text: votes.find((vote) => vote.bill)?.bill ?? '',
  });
  const [asked, setAsked] = useState<{ field: Field; text: string; answer: Looked } | null>(null);
  const find = (field: Field, text: string) => {
    setLook({ field, text });
    setOpen(null);
    setTurns(1);
    setPicks({});
    setAsked({ field, text: text.trim(), answer: lookUp(votes, field, text) });
  };
  /* A value of the wrong kind asks nothing, so the rows stay as they were. */
  const answer = asked?.answer.state === 'wrong' ? undefined : asked?.answer;
  const pick = <K extends keyof Picks>(key: K, value: Picks[K]) => {
    setTurns(1);
    setAsked(null);
    setPicks((now) => {
      const next = { ...now };
      if (now[key] === value) delete next[key];
      else next[key] = value;
      return next;
    });
  };
  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);

  const found = answer
    ? answer.state === 'found'
      ? answer.votes
      : []
    : votes.filter((vote) => passes(vote, picks));
  const tally = (key: 'kind' | 'result') => {
    const totals = new Map<string, number>(votes.map((vote) => [vote[key], 0]));
    for (const vote of votes)
      if (passes(vote, picks, key)) totals.set(vote[key], (totals.get(vote[key]) ?? 0) + 1);
    return [...totals].map(([label, n]) => ({ key: label, label, n }));
  };
  const byCount = (key: 'kind' | 'result') => tally(key).sort((a, b) => b.n - a.n);
  const dates = stretches.map((name) => ({
    key: name,
    label: name,
    n: votes.filter((vote) => passes(vote, picks, 'month') && stretch(vote) === name).length,
  }));
  const amounts = (key: 'yes' | 'no') =>
    steps.map((_, at) => ({
      key: String(at),
      label: `${range(at)} ${key} votes`,
      n: votes.filter((vote) => passes(vote, picks, key) && step(vote[key]) === at).length,
    }));
  const amountChart = (key: 'yes' | 'no') => (
    <HeadingChart
      name={`${key} votes`}
      values={amounts(key)}
      range={{ low: '0', high: '100' }}
      picked={picks[key]?.toString()}
      onPick={(at) => pick(key, Number(at))}
      room={room}
    />
  );
  const listChart = (key: 'kind' | 'result', name: string) => (
    <HeadingChart
      name={name}
      values={byCount(key)}
      picked={picks[key]}
      onPick={(value) => pick(key, value)}
      room={room}
    />
  );
  const different = new Set(votes.map((vote) => vote.what)).size;
  const shapes = {
    what: <p>{different === votes.length ? 'All different' : `${different} different`}</p>,
    date: (
      <HeadingChart
        name="date"
        values={dates}
        range={{ low: 'Jul 2026', high: 'Dec 2026' }}
        picked={picks.month}
        onPick={(month) => pick('month', month)}
        room={room}
      />
    ),
    kind: listChart('kind', 'kind of vote'),
    yes: amountChart('yes'),
    no: amountChart('no'),
    result: listChart('result', 'result'),
  };
  const chosen = [
    picks.yes !== undefined && `yes votes are ${range(picks.yes)}`,
    picks.no !== undefined && `no votes are ${range(picks.no)}`,
    picks.month && `the date is ${picks.month}`,
    picks.kind && `the kind of vote is ${picks.kind}`,
    picks.result && `the result is ${picks.result}`,
  ].filter(Boolean);
  const filtered = Object.keys(picks).length > 0;

  return (
    <>
      {finding && (
        <div id="look-up">
          <FindLine
            fields={fields}
            field={look.field.key}
            text={look.text}
            wrong={asked?.answer.state === 'wrong' ? asked.answer.says : undefined}
            onChange={(key, text) => {
              const field = fields.find((item) => item.key === key) ?? look.field;
              setLook({
                field,
                text:
                  field === look.field
                    ? text
                    : String(
                        votes.find((vote) => vote[field.key] !== undefined)?.[field.key] ?? '',
                      ),
              });
              if (asked?.answer.state === 'wrong') setAsked(null);
            }}
            onFind={() => find(look.field, look.text)}
          />
        </div>
      )}
      <div className="status">
        <div role="status">
          <p>
            {answer ? (
              found.length ? (
                <>
                  <b>{count(found.length, 'vote')}</b> where {asked!.field.label.toLowerCase()} is
                  exactly “{String(found[0]?.[asked!.field.key])}”
                </>
              ) : (
                <>Not in the newest {votes.length}</>
              )
            ) : filtered ? (
              <>
                <b>{count(found.length, 'vote')}</b> in the newest {votes.length} from the Senate
              </>
            ) : (
              <>
                Showing the <b>newest {votes.length}</b> Senate votes
              </>
            )}
          </p>
          {/* The chosen bar can be in a column that has scrolled away. */}
          {filtered && <p>Only where {chosen.join(' and ')}</p>}
          <p className="quiet small" style={{ fontSize: 'var(--size-small)' }}>
            {(total - votes.length).toLocaleString('en-US')} other rows{' '}
            {answer ? 'were not looked at' : 'are not counted here'}.
          </p>
        </div>
        <p className="tools">
          <button
            type="button"
            className="link strong"
            aria-expanded={finding}
            aria-controls="look-up"
            onClick={() => setFinding(!finding)}
          >
            Look up a value
          </button>
          {answer && (
            <button type="button" className="link strong" onClick={() => setAsked(null)}>
              Show every row
            </button>
          )}
          {filtered && (
            <button type="button" className="link strong" onClick={() => setPicks({})}>
              Clear filters
            </button>
          )}
        </p>
      </div>
      {open && (
        <div ref={panel} tabIndex={-1} style={{ marginBottom: 24 }}>
          <OpenVote
            vote={open}
            onNewer={
              found.indexOf(open) > 0
                ? () => setOpen(found[found.indexOf(open) - 1] ?? open)
                : undefined
            }
            onOlder={
              found.indexOf(open) >= 0 && found.indexOf(open) < found.length - 1
                ? () => setOpen(found[found.indexOf(open) + 1] ?? open)
                : undefined
            }
          />
          <button type="button" className="link strong" onClick={() => setOpen(null)}>
            Close this row
          </button>
        </div>
      )}
      {found.length > 0 ? (
        <>
          <VoteRows
            shapes={shapes}
            votes={found.slice(0, shown)}
            open={open?.n}
            onOpen={setOpen}
            caption="Votes that match the filters in the headings"
          />
          {found.length > shown && (
            <button
              type="button"
              className="link strong"
              style={{ marginTop: 12 }}
              onClick={() => setTurns(turns + 1)}
            >
              Show {Math.min(page, found.length - shown)} more
            </button>
          )}
        </>
      ) : answer?.state === 'none' ? (
        <div className="outcome outcome-stop">
          <h2>
            We only looked at the newest {votes.length}. “{asked!.text}” isn’t in them
          </h2>
          {answer.near.length > 0 ? (
            <>
              <p>Close, but not exactly the same:</p>
              <ul className="rules begin near">
                {answer.near.map((item) => (
                  <li key={item.value}>
                    <button
                      type="button"
                      className="link strong"
                      onClick={() => find(asked!.field, item.value)}
                    >
                      {item.value}
                    </button>{' '}
                    <span className="quiet">on {count(item.n, 'row')}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>
              The other {(total - votes.length).toLocaleString('en-US')} rows may hold it. A
              connected site asks the whole table.
            </p>
          )}
        </div>
      ) : (
        <div className="outcome">
          <h2>None of the newest {votes.length} Senate votes match</h2>
          <p>
            The other {(total - votes.length).toLocaleString('en-US')} rows have not been looked at,
            so a match may be there.
          </p>
          <div className="actions">
            <button type="button" className="main" onClick={() => setPicks({})}>
              Clear filters
            </button>
          </div>
        </div>
      )}
    </>
  );
}
