import { useState } from 'react';
import type { Code, CodeList } from '../data/types';
import { count } from '../data/words';

const page = 12;
const says = ({ value, means }: Code) => `${value} ${means ?? ''}`.toLowerCase();
/** Whether a search word is one of the codes, or in what a code stands for. */
export const mentions = (list: CodeList, word: string) =>
  [...list.codes, ...list.extra].some((code) => says(code).includes(word));

function Codes({ codes, hit }: { codes: Code[]; hit: (code: Code) => boolean }) {
  return (
    <dl className="codes">
      {codes.map((code, at) => (
        <div key={at} className={hit(code) ? 'on' : undefined}>
          <dt>{code.value === '' ? <i>Empty text</i> : <code>{code.value}</code>}</dt>
          {code.means && <dd>{code.means}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** What a column's codes stand for. Closed until wanted, and it opens by itself when a search matched one of them. */
export function ColumnCodes({
  list,
  wanted = [],
  open = false,
}: {
  list: CodeList;
  /** Search words that matched nothing else about the column. */
  wanted?: string[];
  open?: boolean;
}) {
  const [shown, setShown] = useState(page);
  const hit = (code: Code) => wanted.some((word) => says(code).includes(word));
  const matched = [...list.codes, ...list.extra].some(hit);
  const codes = matched
    ? [...list.codes].sort((a, b) => Number(hit(b)) - Number(hit(a)))
    : list.codes;
  const n = list.codes.length;
  const title = list.codes.some((code) => code.means)
    ? `What the ${count(n, 'value')} mean`
    : list.only
      ? `The ${count(n, 'value')} it allows`
      : `The ${count(n, 'value')} to expect`;
  return (
    <details className="more code-list" key={String(matched)} open={open || matched}>
      <summary>
        {title}
        {list.part && ` in “${list.part}”`}
      </summary>
      {list.caution && (
        <p className="code-caution">
          <b>Before you rely on it.</b> {list.caution}
        </p>
      )}
      <Codes codes={codes.slice(0, shown)} hit={hit} />
      {n > shown && (
        <button type="button" className="link strong" onClick={() => setShown(n)}>
          Show the other {n - shown}
        </button>
      )}
      {list.extra.length > 0 && (
        <div className="code-extra">
          <p>
            <b>In the data, but not in the list</b>
          </p>
          <Codes codes={list.extra} hit={hit} />
        </div>
      )}
      {list.unseen.length > 0 && (
        <p>
          <b>In the list, but never found in the data:</b>{' '}
          {list.unseen.map((value) => `“${value}”`).join(', ')}
        </p>
      )}
      <p className="quiet">
        {list.only
          ? 'The column’s definition allows no other value.'
          : list.compared
            ? `The publisher compared the list with the data on ${list.compared}. Other values can still turn up.`
            : 'The publisher hasn’t said whether it checked this list against the data. Other values may appear.'}
        {list.from && (
          <>
            {' '}
            <a href={list.from.url}>See the original list at {new URL(list.from.url).host}</a> (
            {list.from.where})
          </>
        )}
      </p>
    </details>
  );
}
