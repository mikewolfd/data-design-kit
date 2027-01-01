import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy } from '../../../style-guide/src/components/Copy';
import type { ExactBinding, ExactValue } from '../../domain/types';
import { readText } from '../../lib/client';
import { sizeWords } from '../../lib/screens/names';
import {
  countName,
  filledSql,
  openingPlain,
  plainIds,
  plainSql,
  valueOf,
  type Blank,
  type Choices,
  type Plain,
  type PlainId,
  type Question,
} from '../../lib/screens/ask';
import { guidesFor, type Guide } from '../../lib/screens/guides';
import { datasetHref, placeOf, screenHref } from '../../lib/screens/links';
import type { Column } from '../../lib/screens/names';
import { visit } from '../../lib/screens/place';
import { askTitle, linkedSql, ownSql } from '../../lib/screens/titles';
import { mostTables, tableName, type Near, type SqlTable } from '../../lib/screens/tables';
import { trackAction } from '../../lib/telemetry';
import { Answer } from './Answer';
import { countedIn, shownCounts, type Counted } from '../../lib/screens/counts';
import { GuideNote } from './GuideNote';
import { sourceOf } from './rowSources';
import { SqlTables } from './SqlTables';
import { firstMost, lastMost, useAnswer, type Asking } from './useAnswer';
import { useTitle } from './useTitle';

type Bindings = Record<string, ExactBinding>;
type Props = {
  catalog: string;
  sha256: string;
  questions: Question[];
  plain?: Plain;
  /** Whether this site's server can run SQL a reader has changed. */
  sql: boolean;
  /** Whether the reader's own browser can, where the server can't. */
  inBrowser: boolean;
  /** Whether this site has a server that runs SQL for assistants. It also answers SQL that came with a link. */
  assistant: boolean;
  /** The SQL in the address the page was opened with. */
  linked?: string;
  labels: Record<string, string>;
  /** What a row is and what the counts count, for each table a question reads. */
  counted: Record<string, Counted>;
  /** What the publisher wrote about answering questions with this data. */
  guides: Guide[];
  /** Tables the publisher says join to the one this page is about. */
  near: Near[];
  /** The dataset this page is about. */
  about: string;
  /** What that dataset is called. */
  dataset: string;
  /** Where the rest of the publisher's questions are, when this page shows only some. */
  all?: { href: string; says: string };
};
const plainNames: Record<PlainId, string> = {
  count: 'How many rows are there for each value?',
  most: 'Which rows have the highest or lowest value?',
  mention: 'Which rows mention a word?',
};
/** The question a page opens on: the one its address names, or else the first that can be answered as it stands. */
export function openingQuestion(
  questions: Question[],
  plain: Plain | undefined,
  wanted: string | null,
): { id: string; words: string } | undefined {
  const all = [
    ...questions.map(({ id, title }) => ({ id, words: title })),
    ...plainIds(plain).map((id) => ({ id: id as string, words: plainNames[id] })),
  ];
  const ready =
    questions.find(
      (item) => item.run && item.blanks.every((blank) => !blank.required || blank.start),
    )?.id ?? openingPlain(plain);
  return all.find((item) => item.id === wanted) ?? all.find((item) => item.id === ready) ?? all[0];
}
const listFor = (plain: Plain, id: PlainId) =>
  id === 'count' ? plain.counts : id === 'most' ? plain.amounts : plain.texts;
/** What a question that fits any table opens with. */
const plainStart = (plain: Plain | undefined, id: string): Choices => {
  const mine = plainIds(plain).find((item) => item === id);
  return plain && mine
    ? { column: listFor(plain, mine)[0]!.name, ...(mine === 'most' ? { way: 'highest' } : {}) }
    : {};
};
const limit = 100;
/** Longer than the query server may take, waking included. */
const serverPatience = 45_000;
/** The engine and the part of it that reads these files. */
const engineBytes = 13_000_000;

function Pick({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: string;
  options: [string, string][];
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
const columnOptions = (columns: Column[]) =>
  columns.map((column): [string, string] => [column.name, column.label]);

/** A question with a few words left to choose. The answer comes first and the SQL behind it stays underneath. */
export function Ask({
  catalog,
  sha256,
  questions,
  plain,
  sql: onServer,
  inBrowser,
  assistant,
  linked,
  labels,
  counted,
  guides,
  near,
  about,
  dataset,
  all,
}: Props) {
  const own = plainIds(plain);
  const canChange = onServer || inBrowser;
  const known = (id: string | null) =>
    questions.some((item) => item.id === id) || own.some((item) => item === id);
  const opening = openingQuestion(questions, plain, null)!.id;
  const [at, setAt] = useState(opening);
  /* The server draws the page before the address is read, and a question about a column has no SQL without one. */
  const [pick, setPick] = useState<Choices>(() => plainStart(plain, opening));
  const [typed, setTyped] = useState<Choices>({});
  const [text, setText] = useState<string>();
  const [draft, setDraft] = useState(linked);
  /** The page opened on SQL in its address, and no other question has been chosen since. */
  const [fromLink, setFromLink] = useState(linked !== undefined);
  const [ran, setRan] = useState(false);
  /** The reader's own SQL behind the answer on screen. */
  const [ranSql, setRanSql] = useState('');
  const [added, setAdded] = useState<SqlTable[]>([]);
  /** The table being added now. */
  const [adding, setAdding] = useState<string>();
  const [trouble, setTrouble] = useState('');
  const tablesFor = useRef(0);
  const answerBox = useRef<HTMLElement>(null);
  const sqlBox = useRef<HTMLTextAreaElement>(null);
  /** Set while the reader waits for SQL they ran themselves. */
  const follow = useRef(false);
  /** The question in the address has been read. Until then, an answer would be to a question with nothing filled in. */
  const [settled, setSettled] = useState(false);
  const [here, setHere] = useState('');
  const [lost, setLost] = useState(false);
  const { answer, ask, stop } = useAnswer();
  /** The reader has asked for an answer, so their browser may download what the next ones need. */
  const started = useRef(false);
  const question = questions.find((item) => item.id === at);
  const plainId = own.find((item) => item === at);
  const words = fromLink
    ? linkedSql
    : draft !== undefined
      ? ownSql
      : (question?.title ?? (plainId && plainNames[plainId]));
  useTitle(askTitle(dataset, words));
  const defaults = (id: string): Choices => {
    const found = questions.find((item) => item.id === id);
    return found
      ? Object.fromEntries(found.blanks.map((blank) => [blank.name, blank.start]))
      : plainStart(plain, id);
  };

  const wrong = (blanks: Blank[], choice: Choices) =>
    blanks.filter((blank) => {
      const value = choice[blank.name] ?? '';
      return value === '' ? blank.required : valueOf(blank, value) === undefined;
    });
  const asking = (id: string, choice: Choices): Asking | undefined => {
    const found = questions.find((item) => item.id === id);
    const base = { catalogId: catalog, catalogSha256: sha256, limit };
    if (found) {
      if (!found.run || wrong(found.blanks, choice).length) return undefined;
      if (found.here)
        return {
          url: 'here',
          body: { ...base, bindings: found.run.bindings },
          sql: async () =>
            filledSql(
              await sqlOf(found.path, AbortSignal.timeout(15_000)),
              found.blanks,
              choice,
              'null',
            ),
        };
      const parameters: Record<string, ExactValue> = {};
      for (const blank of found.blanks)
        if (choice[blank.name]) parameters[blank.name] = valueOf(blank, choice[blank.name]!)!;
      return {
        url: '/api/query',
        body: { ...base, recipeId: found.id, parameters, ...found.run },
      };
    }
    const mine = own.find((item) => item === id);
    if (!plain || !mine || (mine === 'mention' && !choice.text?.trim())) return undefined;
    const bindings = { [plain.table]: plain.binding };
    const sql = plainSql(plain, mine, choice);
    return plain.here
      ? { url: 'here', body: { ...base, bindings }, sql: async () => sql }
      : { url: '/api/sql', body: { ...base, sql, bindings } };
  };
  const sqlOf = async (path: string, signal: AbortSignal) => {
    const address = `/api/companion?${new URLSearchParams({ catalogId: catalog, catalogSha256: sha256, path })}`;
    const response = await fetch(address, { signal });
    if (!response.ok) throw new Error('The publisher’s SQL didn’t open.');
    return (await readText(response, 1024 * 1024)).trim();
  };
  const run = (id: string, choice: Choices, most?: number) => {
    const wanted = asking(id, choice);
    if (wanted?.url === 'here' && started.current)
      void ask({ ...wanted, ...(most ? { most } : {}) });
    else if (wanted && wanted.url !== 'here') void ask(wanted);
    else stop();
  };
  /** The address holds the question, so a copied link opens the same one. */
  const write = (id: string, choice: Choices, changed: string | undefined, push: boolean) => {
    const address = new URL(location.href);
    for (const key of [...address.searchParams.keys()])
      if (key === 'q' || key === 'sql' || key === 'table' || key.startsWith('with.'))
        address.searchParams.delete(key);
    address.searchParams.set('q', id);
    for (const [key, value] of Object.entries(choice))
      if (value) address.searchParams.set(`with.${key}`, value);
    if (changed && changed.length <= 4000) {
      address.searchParams.set('sql', changed);
      for (const table of added) address.searchParams.append('table', table.alias);
    }
    if (push) visit(address);
    else history.replaceState(null, '', address);
    setHere(address.href);
  };
  const noTables = () => {
    tablesFor.current += 1;
    setAdded([]);
    setAdding(undefined);
    setTrouble('');
  };
  const go = (id: string, choice: Choices, push = false) => {
    setAt(id);
    setPick(choice);
    setTyped(choice);
    setDraft(undefined);
    setFromLink(false);
    noTables();
    setRan(false);
    setLost(false);
    write(id, choice, undefined, push);
    run(id, choice);
  };

  const baseOf = (id: string): Bindings =>
    questions.find((item) => item.id === id)?.run?.bindings ??
    (plain ? { [plain.table]: plain.binding } : {});
  /**
   * Brings in tables by their short names, in order, so each keeps the name the SQL uses for it. Gives back the
   * tables it opened, or nothing when one is missing or the reader has moved on.
   */
  const bring = async (aliases: string[], id: string): Promise<SqlTable[] | undefined> => {
    const wanted = aliases.slice(0, mostTables - 1);
    if (!wanted.length) return [];
    const turn = tablesFor.current;
    setTrouble('');
    setAdding(wanted[0]);
    const opened = await Promise.all(
      wanted.map((dataset) => sourceOf({ catalog, dataset }).catch(() => undefined)),
    );
    if (turn !== tablesFor.current) return undefined;
    const base = Object.keys(baseOf(id));
    const missing = wanted.flatMap((alias, index) =>
      opened[index]?.read ? [] : [opened[index]?.title ?? alias],
    );
    const joined = (now: SqlTable[]) => {
      const tables = [...now];
      for (const [index, alias] of wanted.entries()) {
        const source = opened[index];
        if (!source?.read) continue;
        const { datasetId, versionId, representationId, releaseId } = source.read;
        tables.push({
          name: tableName(alias, [...base, ...tables.map((table) => table.name)]),
          alias,
          title: source.title,
          binding: { datasetId, versionId, representationId, ...(releaseId ? { releaseId } : {}) },
          counted: {
            title: source.title,
            ...(source.row ? { row: source.row } : {}),
            counts: shownCounts(source.known)[0]!.counts,
          },
        });
      }
      return tables;
    };
    /* Added to the tables there now, because one may have been taken out while this one was opening. */
    setAdded(joined);
    setAdding(undefined);
    if (missing.length)
      setTrouble(
        `${missing.join(' and ')} didn’t open, so the SQL can’t use ${missing.length === 1 ? 'it' : 'them'} yet.`,
      );
    return missing.length ? undefined : joined([]);
  };
  /**
   * Answers the SQL in a link as soon as the page opens, where a server can. That server runs the same SQL for
   * anyone who opens its /api/ai address, under the same limits. A browser would first have to download the engine,
   * so there the reader is asked.
   */
  const answerLink = async (changed: string, aliases: string[], id: string) => {
    const opened = bring(aliases, id);
    if (!onServer && !assistant) return;
    const turn = tablesFor.current;
    const tables = await opened;
    if (!tables || turn !== tablesFor.current) return;
    setRan(true);
    setRanSql(changed);
    void ask({
      url: '/api/sql',
      body: {
        catalogId: catalog,
        catalogSha256: sha256,
        sql: changed,
        bindings: {
          ...baseOf(id),
          ...Object.fromEntries(tables.map((table) => [table.name, table.binding])),
        },
        limit,
      },
      patience: serverPatience,
    });
  };

  useEffect(() => {
    const open = () => {
      const asked = new URLSearchParams(location.search);
      const wanted = asked.get('q');
      const id = known(wanted) ? wanted! : opening;
      const choice = defaults(id);
      for (const [key, value] of asked) if (key.startsWith('with.')) choice[key.slice(5)] = value;
      const mine = own.find((item) => item === id);
      /* A column that has since gone falls back to the first one, and the sentence shows which. */
      if (plain && mine && !listFor(plain, mine).some((column) => column.name === choice.column))
        choice.column = listFor(plain, mine)[0]!.name;
      setAt(id);
      setPick(choice);
      setTyped(choice);
      setLost(Boolean(wanted) && !known(wanted));
      setHere(location.href);
      setSettled(true);
      setRan(false);
      const changed = canChange ? asked.get('sql')?.trim() || undefined : undefined;
      setDraft(changed);
      setFromLink(changed !== undefined);
      noTables();
      if (changed) {
        stop();
        void answerLink(changed, asked.getAll('table'), id);
      } else run(id, choice);
    };
    open();
    addEventListener('popstate', open);
    return () => removeEventListener('popstate', open);
    // The questions never change while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const path = question?.path;
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    setText(undefined);
    sqlOf(path, abort.signal).then(setText, () => {
      if (!abort.signal.aborted) setText('');
    });
    return () => abort.abort();
    // The SQL depends only on where it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, sha256, path]);

  const sql = question
    ? text && filledSql(text, question.blanks, pick)
    : plain && plainId
      ? plainSql(plain, plainId, pick)
      : undefined;
  /** This question is ready, and only waits for the reader to say its download is fine. */
  const ready =
    draft === undefined && answer.state === 'waiting' && asking(at, pick)?.url === 'here';
  /** The server is still to answer the SQL in the link. */
  const due = fromLink && (onServer || assistant) && !started.current;
  /** No server answered the SQL in the link, so the reader's own browser can. */
  const offer =
    fromLink &&
    inBrowser &&
    !onServer &&
    !started.current &&
    ((answer.state === 'waiting' && (!assistant || trouble !== '')) ||
      (answer.state === 'failed' && !answer.known));
  const inThisBrowser = !due && (question ? question.here : plain?.here);
  const start = (most?: number) => {
    started.current = true;
    if (draft !== undefined) runDraft(most);
    else run(at, pick, most);
  };
  const base = baseOf(at);
  const bindings = {
    ...base,
    ...Object.fromEntries(added.map((table) => [table.name, table.binding])),
  };
  const baseTables = question
    ? question.inputs.filter((input) => input.key && input.name in base)
    : plain
      ? [{ name: plain.table, key: about, title: plain.title }]
      : [];
  /** Every table the SQL on screen may read, under the name it has there. */
  const readable = [
    ...baseTables.flatMap(({ key, name }) => (counted[key] ? [{ ...counted[key], as: name }] : [])),
    ...added.map((table) => ({ ...table.counted, as: table.name })),
  ];
  /** The SQL has moved on since the answer above it was worked out. */
  const behind =
    draft !== undefined && answer.state !== 'waiting' && draft !== (ran ? ranSql : sql);
  const set = (change: Choices) => go(at, { ...pick, ...change });
  const free = question?.blanks.some((blank) => !blank.options && blank.type !== 'boolean');
  const missing = question ? wrong(question.blanks, typed) : [];
  const misfits = missing.filter((blank) => typed[blank.name]);
  const misfitWords = ({ name, label, type }: Blank) =>
    `“${typed[name]}” doesn’t fit ${label}, which takes ${type === 'integer' ? 'a whole number' : type === 'number' ? 'a number' : type === 'boolean' ? 'yes or no' : 'text'}`;
  const runDraft = (most?: number) => {
    if (!draft?.trim()) return;
    started.current = true;
    setRan(true);
    setRanSql(draft);
    write(at, pick, draft, false);
    const base = { catalogId: catalog, catalogSha256: sha256, bindings, limit };
    void ask(
      onServer
        ? { url: '/api/sql', body: { ...base, sql: draft } }
        : { url: 'here', body: base, sql: async () => draft, ...(most ? { most } : {}) },
    );
    follow.current = true;
  };
  /* The answer opens above the SQL. Its height changes when it starts and again when it ends, so the page goes to it each time. */
  useEffect(() => {
    if (!follow.current) return;
    if (answer.state !== 'looking') follow.current = false;
    const box = answerBox.current?.getBoundingClientRect();
    if (box && (box.top < 0 || box.top > innerHeight - 160)) answerBox.current!.scrollIntoView();
  }, [answer]);
  const back = () => {
    setDraft(undefined);
    noTables();
    if (ran || answer.state === 'waiting') go(at, pick);
  };
  const others = [
    ...questions
      .filter((item) => fromLink || item.id !== at)
      .map(({ id, title }) => ({ id, title })),
    ...own
      .filter((item) => fromLink || item !== at)
      .map((id) => ({ id: id as string, title: plainNames[id] })),
  ];
  const [more, setMore] = useState(false);

  let sentence: ReactNode;
  if (plain && plainId) {
    const list = columnOptions(listFor(plain, plainId));
    const column = (
      <Pick
        label="Column"
        value={pick.column ?? list[0]![0]}
        options={list}
        onPick={(value) => set({ column: value })}
      />
    );
    sentence =
      plainId === 'count' ? (
        <>
          How many rows are there for each <span className="keep">{column}?</span>
        </>
      ) : plainId === 'most' ? (
        <>
          Which rows have the{' '}
          <Pick
            label="Highest or lowest"
            value={pick.way ?? 'highest'}
            options={[
              ['highest', 'highest'],
              ['lowest', 'lowest'],
            ]}
            onPick={(value) => set({ way: value })}
          />{' '}
          <span className="keep">{column}?</span>
        </>
      ) : (
        <>
          Which rows mention{' '}
          <form
            className="blank-pick"
            onSubmit={(event) => {
              event.preventDefault();
              started.current = true;
              set({ text: typed.text ?? '' });
            }}
          >
            <input
              aria-label="Word to look for"
              placeholder="a word"
              value={typed.text ?? ''}
              onChange={(event) => setTyped({ ...typed, text: event.target.value })}
              onBlur={() =>
                (typed.text ?? '') !== (pick.text ?? '') && set({ text: typed.text ?? '' })
              }
            />
          </form>{' '}
          in <span className="keep">{column}?</span>
        </>
      );
  }

  return (
    <>
      {lost && !fromLink && (
        <p className="note" role="status" style={{ marginBottom: 16 }}>
          <b>The question in your link is no longer here.</b> This is another one.
        </p>
      )}
      {fromLink ? (
        <>
          <h1 className="ask-line">{linkedSql}</h1>
          <p className="lead" style={{ marginTop: 12, maxWidth: '58ch' }}>
            Anyone can make a link like this, and the publisher of {dataset} didn’t write it. Check
            the SQL below before you rely on the answer.
          </p>
        </>
      ) : question ? (
        <>
          <h1 className="ask-line">{question.title}</h1>
          {(question.says || question.row) && (
            <p className="lead" style={{ marginTop: 12, maxWidth: '58ch' }}>
              {question.says ??
                (/^one /i.test(question.row!)
                  ? `Each row is one ${question.row!.slice(4)}`
                  : `Each row: ${question.row}`)}
            </p>
          )}
          {question.blanks.length > 0 && (
            <form
              className="ask-blanks"
              onSubmit={(event) => {
                event.preventDefault();
                started.current = true;
                go(at, typed);
              }}
            >
              {question.blanks.map((blank) => {
                const choices =
                  blank.options ?? (blank.type === 'boolean' ? ['true', 'false'] : undefined);
                const says = `says-${blank.name}`;
                return (
                  <div key={blank.name} className="ask-blank">
                    <label>
                      <span>
                        {blank.label}
                        {!blank.required && <span className="quiet"> (can be left empty)</span>}
                      </span>
                      {choices ? (
                        <select
                          className="pick"
                          value={typed[blank.name] ?? ''}
                          onChange={(event) =>
                            free
                              ? setTyped({ ...typed, [blank.name]: event.target.value })
                              : set({ [blank.name]: event.target.value })
                          }
                        >
                          {!blank.required && <option value="">Any</option>}
                          {choices.map((item) => (
                            <option key={item} value={item}>
                              {blank.type === 'boolean' ? (item === 'true' ? 'Yes' : 'No') : item}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          className="pick"
                          value={typed[blank.name] ?? ''}
                          inputMode={blank.type === 'string' ? undefined : 'decimal'}
                          aria-describedby={blank.says ? says : undefined}
                          aria-invalid={
                            Boolean(typed[blank.name]) && missing.includes(blank) ? true : undefined
                          }
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(event) =>
                            setTyped({ ...typed, [blank.name]: event.target.value })
                          }
                        />
                      )}
                    </label>
                    {blank.says && (
                      <small id={says} className="quiet">
                        {blank.says}
                      </small>
                    )}
                    {blank.find && (
                      <small className="quiet">
                        Look one up by name in{' '}
                        <a href={screenHref('table', placeOf(blank.find.key))}>
                          {blank.find.title}
                        </a>
                      </small>
                    )}
                  </div>
                );
              })}
              {question.run && free && (
                <button type="submit" className="main" disabled={!settled || missing.length > 0}>
                  Show the answer
                </button>
              )}
              {!question.run && free && (
                <button type="submit" className="link strong">
                  Add these values to the SQL
                </button>
              )}
            </form>
          )}
        </>
      ) : (
        <>
          <h1 className="sr">{words}</h1>
          <div className="ask-line">{sentence}</div>
        </>
      )}
      <div className={others.length ? 'ask-body' : 'ask-body alone'}>
        <section aria-label="Answer" ref={answerBox}>
          {behind && (
            <p className="note" role="status" style={{ marginBottom: 16 }}>
              <b>You have changed the SQL since this answer.</b> Run it to see the new one.
            </p>
          )}
          {(ready || offer) && (
            <>
              <p className="ask-says" role="status">
                Your browser can work this out
              </p>
              <p>
                It reads the publisher’s own files. The first answer downloads about{' '}
                {sizeWords(engineBytes)}, then only the parts of the data it needs, so use Wi-Fi on
                a phone.
              </p>
              {/* A question with something to type has this button beside it already. */}
              {(offer || !(question && free)) && (
                <div className="actions" style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="main"
                    disabled={!settled}
                    onClick={() => start()}
                  >
                    Show the answer
                  </button>
                </div>
              )}
            </>
          )}
          {answer.state === 'waiting' && !ready && !offer && (
            <p className="ask-says" role="status">
              {due && !trouble
                ? 'Working it out'
                : question && !question.run
                  ? question.why
                  : draft !== undefined
                    ? 'Run the SQL below to see its answer'
                    : question
                      ? misfits.length
                        ? misfits.map(misfitWords).join('. ')
                        : 'Fill in what is missing to see the answer'
                      : 'Type a word to see the answer'}
            </p>
          )}
          {answer.state === 'looking' && (
            <p className="ask-says" role="status">
              {answer.read && answer.read > 5_000_000
                ? `Working it out. ${sizeWords(answer.read)} read so far`
                : 'Working it out'}
            </p>
          )}
          {answer.state === 'stopped' && (
            <div role="alert">
              <p className="ask-says">
                {answer.why === 'time'
                  ? 'This took more than a minute, so it was stopped'
                  : answer.more
                    ? `This needs more than ${sizeWords(firstMost)} of the publisher’s files`
                    : `This needs more than ${sizeWords(lastMost)}, which is too much for a browser`}
              </p>
              <p>
                {answer.more
                  ? `Go on only if a large download is fine. It stops at ${sizeWords(lastMost)}.`
                  : 'Copy the SQL and run it on your own computer, or choose a column with shorter values if the question has one.'}
              </p>
              {answer.more && (
                <div className="actions" style={{ marginTop: 12 }}>
                  <button type="button" className="main" onClick={() => start(lastMost)}>
                    Go on
                  </button>
                </div>
              )}
            </div>
          )}
          {answer.state === 'failed' && !offer && (
            <div role="alert">
              <p className="ask-says">
                {answer.known
                  ? draft !== undefined
                    ? 'That SQL did not run'
                    : 'This question can’t be answered here'
                  : 'We couldn’t finish working this out'}
              </p>
              {!answer.known && <p>There may still be an answer. This site did not get one.</p>}
              {answer.says &&
                (draft !== undefined ? (
                  <pre className="code prose">{answer.says}</pre>
                ) : (
                  <details className="more">
                    <summary>The exact error</summary>
                    <p className="quiet">{answer.says}</p>
                  </details>
                ))}
              {!answer.known && (
                <div className="actions" style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="link strong"
                    onClick={() => (draft !== undefined ? runDraft() : run(at, pick))}
                  >
                    Try again
                  </button>
                </div>
              )}
            </div>
          )}
          {answer.state === 'found' && (
            <Answer
              key={`${at}|${JSON.stringify(pick)}|${ran ? ranSql : ''}`}
              rows={answer.rows}
              columns={answer.columns}
              more={answer.more}
              total={answer.total}
              labels={labels}
              bars={plainId === 'count' && !ran ? countName(pick.column) : undefined}
              end={
                plainId === 'most' && !ran
                  ? { column: pick.column!, way: pick.way ?? 'highest' }
                  : undefined
              }
              none={question?.none ?? 'No rows match'}
              file={question?.title ?? `${plain?.table} ${at}`}
              filter={ran ? ['my own SQL'] : Object.values(pick).filter(Boolean)}
              sheet={answer.sheet}
              counted={countedIn(readable, {
                sql: ran ? ranSql : sql,
                columns: answer.columns.map(({ name }) => name),
              })}
            />
          )}
          <div className="actions" style={{ marginTop: 16 }}>
            <Copy text={here} label="Copy a link to this question" />
            {!others.length && all && (
              <a className="link" href={all.href}>
                {all.says}
              </a>
            )}
          </div>
        </section>
        {others.length > 0 && (
          <nav aria-label="Other questions">
            <h2 className="ask-more">Or ask</h2>
            <ul className="rules begin">
              {(more ? others : others.slice(0, 6)).map(({ id, title }) => (
                <li key={id}>
                  <button
                    type="button"
                    className="link strong"
                    onClick={() => {
                      go(id, defaults(id), true);
                      scrollTo({ top: 0 });
                    }}
                  >
                    {title}
                  </button>
                </li>
              ))}
            </ul>
            <div className="actions">
              {others.length > 6 && (
                <button
                  type="button"
                  className="link"
                  aria-expanded={more}
                  onClick={() => setMore(!more)}
                >
                  {more ? 'Show fewer' : `Show ${others.length - 6} more`}
                </button>
              )}
              {all && (
                <a className="link" href={all.href}>
                  {all.says}
                </a>
              )}
            </div>
          </nav>
        )}
      </div>
      {guidesFor(
        guides,
        at,
        questions.map((item) => item.id),
      ).map((guide) => (
        <section key={guide.id} className="section">
          <GuideNote guide={guide} open={question?.id} />
        </section>
      ))}
      <section className="section">
        <div className="head">
          <h2>
            How this{' '}
            {question && !question.run ? 'can be' : answer.state === 'found' ? 'was' : 'will be'}{' '}
            worked out
          </h2>
        </div>
        <dl className="facts" style={{ marginBottom: 24 }}>
          <dt>Reads</dt>
          <dd>
            {question
              ? question.inputs.map((input, index) => (
                  <span key={input.name}>
                    {index > 0 && ', '}
                    {input.key ? <a href={datasetHref(input.key)}>{input.title}</a> : input.title}
                    {question.inputs.length > 1 || input.name !== input.title ? (
                      <span className="quiet">
                        {' '}
                        as <code>{input.name}</code>
                      </span>
                    ) : null}
                  </span>
                ))
              : plain?.title}
          </dd>
          {due && answer.state === 'found' && (
            <>
              <dt>Worked out</dt>
              <dd>On this site’s server, from the publisher’s files</dd>
            </>
          )}
          {inThisBrowser && (
            <>
              <dt>Worked out</dt>
              <dd>In your browser, from the publisher’s files</dd>
            </>
          )}
          <dt>Asked by</dt>
          <dd>
            {fromLink
              ? 'Whoever made this link'
              : question
                ? 'The publisher, who wrote this question'
                : 'This site. It works for any table'}
          </dd>
        </dl>
        {question && !fromLink && question.notes.length > 0 && (
          <div className="read" style={{ marginBottom: 20 }}>
            <b>The publisher’s notes</b>
            {question.notes.map((note) => (
              <p key={note} className="quiet">
                {note}
              </p>
            ))}
          </div>
        )}
        {draft !== undefined && (
          <>
            <SqlTables
              catalog={catalog}
              base={baseTables}
              main={baseTables.find((table) => table.key === about)?.name}
              releases={
                question
                  ? question.inputs.map((input) => input.release)
                  : [plain?.binding.releaseId]
              }
              added={added}
              near={near}
              sql={draft}
              busy={adding}
              onAdd={(alias) => void bring([alias], at)}
              onDrop={(name) => setAdded((now) => now.filter((table) => table.name !== name))}
            />
            <p role="alert">{trouble}</p>
          </>
        )}
        {sql === undefined ? (
          <p role="status">Opening the SQL</p>
        ) : !sql ? (
          <p>The SQL didn’t open. Reload the page to try again.</p>
        ) : draft === undefined ? (
          <pre className="code" tabIndex={0} role="region" aria-label="SQL for this question">
            <code>{sql}</code>
          </pre>
        ) : (
          <textarea
            className="code"
            ref={sqlBox}
            aria-label="Your SQL"
            spellCheck={false}
            rows={Math.min(24, sql.split('\n').length + 2)}
            maxLength={32768}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        )}
        {sql && (
          <div className="actions" style={{ marginTop: 12 }}>
            {draft !== undefined ? (
              <>
                <button
                  type="button"
                  className="main"
                  disabled={!draft.trim() || answer.state === 'looking' || adding !== undefined}
                  onClick={() => runDraft()}
                >
                  Run it
                </button>
                {!fromLink && (
                  <button type="button" className="link strong" onClick={back}>
                    Undo my changes
                  </button>
                )}
              </>
            ) : (
              canChange &&
              Object.keys(bindings).length > 0 && (
                <button
                  type="button"
                  className="link strong"
                  onClick={() => {
                    setDraft(sql);
                    setRan(false);
                    requestAnimationFrame(() => sqlBox.current?.focus());
                  }}
                >
                  Change the SQL
                </button>
              )
            )}
            <Copy
              text={draft ?? sql}
              label="Copy the SQL"
              onCopy={() =>
                trackAction({
                  surface: 'ask',
                  routeTemplate: '/ask',
                  itemId: about,
                  actionName: 'copy_sql',
                })
              }
            />
          </div>
        )}
        {/* The answer is announced above. This repeats its error where the SQL is being fixed. */}
        {draft !== undefined && answer.state === 'failed' && answer.known && answer.says && (
          <p style={{ marginTop: 12 }}>It did not run: {answer.says}</p>
        )}
      </section>
    </>
  );
}
