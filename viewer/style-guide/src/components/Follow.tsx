import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  aboutBill,
  billIn,
  heard,
  parties,
  positionIn,
  senators,
  voteOf,
  votesOn,
  type Position,
} from '../data/senate';

export type Step =
  { kind: 'bill'; id: string } | { kind: 'vote'; id: string } | { kind: 'senator'; id: string };
type Row = { step: Step; title: string; says: string };
type Pane = {
  kind: string;
  title: string;
  says: string;
  dataset: string;
  tie: string;
  groups: { name: string; rows: Row[] }[];
  none?: string;
};

const spoken: Record<Position, string> = {
  yes: 'Voted yes',
  no: 'Voted no',
  absent: 'Did not vote',
};
const same = (a: Step | undefined, b: Step) => a?.kind === b.kind && a.id === b.id;

/** What one row leads to. Each list comes from a link its publisher has stated. */
function pane(step: Step, before?: Step): Pane {
  if (step.kind === 'bill') {
    const votes = votesOn(step.id);
    return {
      kind: 'Bill',
      title: step.id,
      says: aboutBill(step.id) ?? '',
      dataset: 'Roll-call votes',
      tie: 'same bill',
      groups: [
        {
          name: `${votes.length} ${votes.length === 1 ? 'vote' : 'votes'} on it`,
          rows: votes.map((vote) => ({
            step: { kind: 'vote', id: String(vote.n) },
            title: `${vote.yes} to ${vote.no}, ${vote.result.toLowerCase()}`,
            says: `${vote.kind}, ${vote.date}`,
          })),
        },
      ],
      ...(votes.length
        ? {}
        : { none: 'None of the 132 Senate votes in this guide names this bill.' }),
    };
  }
  if (step.kind === 'vote') {
    const n = Number(step.id);
    const vote = voteOf(n);
    const bill = vote?.bill;
    const groups = (['no', 'absent', 'yes'] as const)
      .map((position) => {
        const found = senators.filter((senator) => positionIn(senator, n) === position);
        return {
          name: `${spoken[position]}: ${found.length}`,
          rows: found.map((senator): Row => ({
            step: { kind: 'senator', id: senator.id },
            title: senator.name,
            says: `${parties[senator.party]}, ${senator.state}`,
          })),
        };
      })
      .filter((group) => group.rows.length);
    return {
      kind: 'Vote',
      title: `${vote?.yes} to ${vote?.no}`,
      says: `${vote?.what}. ${vote?.kind}, ${vote?.date}`,
      dataset: 'Member vote positions',
      tie: 'same vote',
      groups: [
        ...(bill && !(before?.kind === 'bill')
          ? [
              {
                name: 'What it was about',
                rows: [
                  {
                    step: { kind: 'bill' as const, id: bill },
                    title: bill,
                    says: aboutBill(bill) ?? '',
                  },
                ],
              },
            ]
          : []),
        ...groups,
      ],
      ...(heard.includes(n)
        ? {}
        : { none: 'Who voted which way has not been read for this vote.' }),
    };
  }
  const senator = senators.find((item) => item.id === step.id);
  return {
    kind: 'Senator',
    title: senator?.name ?? '',
    says: senator ? `${parties[senator.party]}, ${senator.state}` : '',
    dataset: 'Member vote positions',
    tie: 'same senator',
    groups: [
      {
        name: `${senator?.votes.length ?? 0} votes read so far`,
        rows: (senator?.votes ?? []).map(({ n, position }) => {
          const vote = voteOf(n);
          return {
            step: { kind: 'vote', id: String(n) },
            title: spoken[position],
            says: `${vote?.what.split(',')[0]}, ${vote?.kind.toLowerCase()}, ${vote?.date}`,
          };
        }),
      },
    ],
  };
}

/** A trail in the address, such as "bill:hr11270,vote:317,senator:S389". One unknown stop makes the whole trail unusable. */
const written = (path: Step[]) =>
  path.map(({ kind, id }) => `${kind}:${kind === 'bill' ? (billIn(id)?.key ?? id) : id}`).join(',');
const stop = (text: string): Step | undefined => {
  const [kind, id = ''] = text.split(':');
  const bill = kind === 'bill' ? billIn(id)?.bill : undefined;
  if (bill) return { kind: 'bill', id: bill };
  if (kind === 'vote' && voteOf(Number(id))) return { kind, id };
  if (kind === 'senator' && senators.some((item) => item.id === id)) return { kind, id };
  return undefined;
};

const read = (): Step[] => {
  const asked = new URLSearchParams(location.search);
  const trail = (asked.get('trail') ?? '').split(',').map(stop);
  if (trail.every((item) => item !== undefined)) return trail;
  const bill = billIn(asked.get('bill') ?? '')?.bill;
  const vote = voteOf(Number(asked.get('vote')));
  const senator = senators.find((item) => item.id === asked.get('senator'));
  return bill
    ? [{ kind: 'bill', id: bill }]
    : vote
      ? [{ kind: 'vote', id: String(vote.n) }]
      : senator
        ? [{ kind: 'senator', id: senator.id }]
        : [];
};

/** Start from one thing. Choose a row and the next list opens beside it, until the links run out. */
export function Follow({ start, children }: { start: Step[]; children?: ReactNode }) {
  const [path, setPath] = useState<Step[]>(start);
  const lane = useRef<HTMLOListElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    const open = () => {
      const asked = read();
      setPath(asked.length ? asked : start);
    };
    open();
    addEventListener('popstate', open);
    return () => removeEventListener('popstate', open);
    // The example it starts from never changes on a page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    lane.current?.scrollTo({ left: lane.current.scrollWidth });
    lane.current?.querySelector<HTMLElement>('.pane:last-child h2')?.focus();
  }, [path]);
  const go = (next: Step[]) => {
    moved.current = true;
    const address = new URL(location.href);
    for (const name of ['bill', 'vote', 'senator']) address.searchParams.delete(name);
    address.searchParams.set('trail', written(next));
    history.pushState(null, '', address);
    setPath(next);
  };
  const top = path[0] ? pane(path[0]) : undefined;
  return (
    <>
      <h1 className="long" style={{ fontSize: 'var(--size-title)' }}>
        {top?.kind === 'Vote' ? `The ${top.title} vote` : top?.title}
      </h1>
      <p className="lead" style={{ margin: '12px 0 28px', maxWidth: '60ch' }}>
        {top?.kind === 'Bill'
          ? `A bill about ${top.says}. Choose a row and what it links to opens beside it.`
          : `${top?.says}. Choose a row to see where it leads.`}
      </p>
      <ol className="lane" ref={lane} aria-label="The path you are following">
        {path.map((step, at) => {
          const view = pane(step, path[at - 1]);
          const next = path[at + 1];
          return (
            <li key={`${at}-${step.kind}-${step.id}`} className={next ? 'pane past' : 'pane'}>
              <div className="pane-head">
                <p className="small">{view.kind}</p>
                <h2 tabIndex={-1}>{view.title}</h2>
                <p className="small">{view.says.charAt(0).toUpperCase() + view.says.slice(1)}</p>
                {next && (
                  <button
                    type="button"
                    className="link phone"
                    onClick={() => go(path.slice(0, at + 1))}
                  >
                    Back to this
                  </button>
                )}
              </div>
              <p className="pane-tie small">
                In <b>{view.dataset}</b>, {view.tie}
              </p>
              <div
                className="pane-list"
                tabIndex={0}
                role="region"
                aria-label={`Rows linked to ${view.title}`}
              >
                {view.groups.map((group) => (
                  <section key={group.name}>
                    <h3>{group.name}</h3>
                    <ul>
                      {group.rows.map((row) => (
                        <li key={`${row.step.kind}${row.step.id}`}>
                          <button
                            type="button"
                            aria-pressed={same(next, row.step)}
                            onClick={() => go([...path.slice(0, at + 1), row.step])}
                          >
                            <b>{row.title}</b>
                            <span>{row.says}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
                {view.none && <p className="pane-none">{view.none}</p>}
              </div>
            </li>
          );
        })}
      </ol>
      {top?.kind === 'Bill' && children}
    </>
  );
}
