import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { answer, first, months, names, voteName, type Choices, type QuestionId } from '../data/ask';
import { heard } from '../data/senate';
import { Copy } from './Copy';

const ids = Object.keys(names) as QuestionId[];

function Blank({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: string | number;
  options: [string | number, string][];
  onPick: (value: string) => void;
}) {
  return (
    <span className="blank-pick">
      <select aria-label={label} value={value} onChange={(event) => onPick(event.target.value)}>
        {options.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
    </span>
  );
}

/** A question with a few words left to choose. The answer, the rows and the SQL all come from the same choices. */
export function Ask() {
  const [question, setQuestion] = useState<QuestionId>('broke');
  const [pick, setPick] = useState<Choices>(first);
  const [draft, setDraft] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [here, setHere] = useState('');

  useEffect(() => {
    const asked = new URLSearchParams(location.search);
    const id = ids.find((item) => item === asked.get('q'));
    if (id) setQuestion(id);
    const known = (name: string) => heard.find((n) => String(n) === asked.get(name));
    setPick((now) => ({
      ...now,
      vote: known('vote') ?? now.vote,
      other: known('other') ?? now.other,
      position:
        (['yes', 'no', 'absent'] as const).find((item) => item === asked.get('position')) ??
        now.position,
      margin: [2, 5, 10].find((n) => String(n) === asked.get('margin')) ?? now.margin,
      month: months.find((item) => item === asked.get('month')) ?? now.month,
    }));
  }, []);

  /** The address holds the question, so a copied link opens the same one. */
  const go = (id: QuestionId, next: Choices) => {
    const used: Record<QuestionId, (keyof Choices)[]> = {
      broke: ['vote'],
      moved: ['vote', 'other'],
      said: ['position', 'vote'],
      close: ['margin', 'month'],
      month: [],
    };
    const address = new URLSearchParams([
      ['q', id],
      ...used[id].filter((key) => next[key] !== '').map((key) => [key, String(next[key])]),
    ]);
    setQuestion(id);
    setPick(next);
    setDraft(null);
    setRefused(false);
    try {
      history.replaceState(null, '', `?${address}`);
      setHere(location.href);
    } catch {
      /* Some viewers fix the address. The question still works. */
    }
  };
  const set = (change: Partial<Choices>) => go(question, { ...pick, ...change });
  const found = answer(question, pick);
  const votes = heard.map((n): [number, string] => [n, voteName(n)]);
  const vote = (
    <Blank
      label="Vote"
      value={pick.vote}
      options={votes}
      onPick={(value) => set({ vote: Number(value) })}
    />
  );
  const sentence: Record<QuestionId, ReactNode> = {
    broke: (
      <>
        Which senators broke with most of their party on <span className="keep">{vote}?</span>
      </>
    ),
    moved: (
      <>
        Who changed sides between {vote} and{' '}
        <Blank
          label="Other vote"
          value={pick.other}
          options={votes}
          onPick={(value) => set({ other: Number(value) })}
        />
        ?
      </>
    ),
    said: (
      <>
        Who{' '}
        <Blank
          label="Position"
          value={pick.position}
          options={[
            ['yes', 'voted yes'],
            ['no', 'voted no'],
            ['absent', 'did not vote'],
          ]}
          onPick={(value) => set({ position: value as Choices['position'] })}
        />{' '}
        on <span className="keep">{vote}?</span>
      </>
    ),
    close: (
      <>
        Which votes were{' '}
        <Blank
          label="Votes apart"
          value={pick.margin}
          options={[
            [2, '2 votes'],
            [5, '5 votes'],
            [10, '10 votes'],
          ]}
          onPick={(value) => set({ margin: Number(value) })}
        />{' '}
        apart or closer in{' '}
        <Blank
          label="Month"
          value={pick.month}
          options={[['', 'any month'], ...months.map((item): [string, string] => [item, item])]}
          onPick={(value) => set({ month: value })}
        />
        ?
      </>
    ),
    month: <>How many votes were held each month?</>,
  };
  const top = Math.max(
    1,
    ...found.rows.map((row) => (question === 'month' ? Number(row.cells[1]) : 0)),
  );
  const save = () => {
    const cell = (value: string | number) =>
      /[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value);
    const file = [found.heads, ...found.rows.map((row) => row.cells)]
      .map((row) => row.map(cell).join(','))
      .join('\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([file], { type: 'text/csv' }));
    link.download = `senate-${question}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  return (
    <>
      <h1 className="sr">Ask the votes a question</h1>
      <p className="ask-line">{sentence[question]}</p>
      <div className="ask-body">
        <section aria-label="Answer">
          <p className="ask-says" role="status">
            {found.says}
          </p>
          {found.rows.length > 0 && (
            <div className="scroll" tabIndex={0} role="region" aria-label="Rows of the answer">
              <table className="table ask-table">
                <thead>
                  <tr>
                    {found.heads.map((head, at) => (
                      <th
                        key={head}
                        scope="col"
                        className={
                          typeof found.rows[0]?.cells[at] === 'number' && question !== 'month'
                            ? 'num'
                            : undefined
                        }
                      >
                        {head}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {found.rows.map((row) => (
                    <tr key={row.key}>
                      {row.cells.map((cell, at) => (
                        <td
                          key={at}
                          className={
                            typeof cell === 'number' && question !== 'month' ? 'num' : undefined
                          }
                        >
                          {at === 0 && row.href ? (
                            <a className="link strong" href={row.href}>
                              {cell}
                            </a>
                          ) : question === 'month' && at === 1 ? (
                            <span className="ask-bar">
                              <i
                                aria-hidden="true"
                                style={{ width: `${(Number(cell) / top) * 80}%` }}
                              />
                              {cell}
                            </span>
                          ) : (
                            cell
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="actions" style={{ marginTop: 16 }}>
            {found.rows.length > 0 && (
              <button type="button" className="link strong" onClick={save}>
                Download these rows
              </button>
            )}
            <Copy text={here || 'ask.html'} label="Copy a link to this question" />
          </div>
        </section>
        <nav aria-label="Other questions">
          <h2 className="ask-more">Or ask</h2>
          <ul className="rules begin">
            {ids
              .filter((id) => id !== question)
              .map((id) => (
                <li key={id}>
                  <button type="button" className="link strong" onClick={() => go(id, pick)}>
                    {names[id]}
                  </button>
                </li>
              ))}
          </ul>
        </nav>
      </div>
      <section className="section">
        <div className="head">
          <h2>How this was worked out</h2>
        </div>
        <dl className="facts" style={{ marginBottom: 24 }}>
          <dt>Read</dt>
          <dd>
            <code>{found.reads}</code>
          </dd>
          <dt>Covers</dt>
          <dd>
            {found.reads.startsWith('member')
              ? `Four Senate votes: three on H.R. 11270 and one on S. 4784. Other votes are not in this guide`
              : 'Senate votes 209 to 340 of 2026, July 23 to December 20'}
          </dd>
        </dl>
        {draft === null ? (
          <pre className="code" tabIndex={0} aria-label="SQL for this question">
            <code>{found.sql}</code>
          </pre>
        ) : (
          <textarea
            className="code"
            aria-label="Your SQL"
            spellCheck={false}
            rows={found.sql.split('\n').length + 1}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setRefused(false);
            }}
          />
        )}
        <div className="actions" style={{ marginTop: 12 }}>
          {draft === null ? (
            <button type="button" className="main" onClick={() => setDraft(found.sql)}>
              Change the SQL
            </button>
          ) : (
            <>
              <button
                type="button"
                className="main"
                onClick={() => (draft.trim() === found.sql ? setDraft(null) : setRefused(true))}
              >
                Run it
              </button>
              <button
                type="button"
                className="link strong"
                onClick={() => {
                  setDraft(null);
                  setRefused(false);
                }}
              >
                Undo my changes
              </button>
            </>
          )}
          <Copy text={draft ?? found.sql} label="Copy the SQL" />
          <a className="link" href="ask-tables.html">
            Join another table
          </a>
        </div>
        {refused && (
          <p role="alert" className="read" style={{ marginTop: 16 }}>
            <b>This guide can’t run changed SQL.</b> On a connected site, the new answer replaces
            the one above and your SQL stays here.
          </p>
        )}
      </section>
    </>
  );
}
