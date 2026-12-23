import { useState } from 'react';
import type { Code, CodeList } from '../../lib/screens/codes';
import { count } from '../../lib/screens/names';

const page = 20;
const says = ({ value, means }: Code) => `${value} ${means ?? ''}`.toLowerCase();

/** The codes a column holds and what each stands for. It opens by itself when a search matched one of them. */
export function ColumnCodes({ list, wanted }: { list: CodeList; wanted: string[] }) {
  const [shown, setShown] = useState(page);
  const hit = (code: Code) => wanted.some((word) => says(code).includes(word));
  const matched = wanted.length > 0 && list.codes.some(hit);
  const codes = matched
    ? [...list.codes].sort((a, b) => Number(hit(b)) - Number(hit(a)))
    : list.codes;
  const explained = list.codes.some((code) => code.means);
  const title = `${explained ? 'What the values mean' : list.only ? 'The values it allows' : 'The values to expect'}${list.part ? ` in “${list.part}”` : ''}`;
  return (
    <details className="more small" key={String(matched)} open={matched}>
      <summary>
        {title} ({list.codes.length})
      </summary>
      {list.caution && <p className="read">{list.caution}</p>}
      <dl className="codes">
        {codes.slice(0, shown).map((code, at) => (
          <div key={at}>
            <dt>
              <code>{code.value === '' ? 'empty text' : code.value}</code>
            </dt>
            {code.means && <dd>{code.means}</dd>}
          </div>
        ))}
      </dl>
      {codes.length > shown && (
        <button type="button" className="link strong" onClick={() => setShown(codes.length)}>
          Show {count(codes.length - shown, 'more value')}
        </button>
      )}
      {list.extra.length > 0 && (
        <>
          <p>
            <b>Also in the data, though not in that list</b>
          </p>
          <dl className="codes told">
            {list.extra.map((code, at) => (
              <div key={at}>
                <dt>
                  <code>{code.value}</code>
                </dt>
                <dd>{code.means}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {list.unseen.length > 0 && (
        <p className="read">
          In the list, but never found in the data:{' '}
          {list.unseen.map((value) => `“${value}”`).join(', ')}.
        </p>
      )}
      {list.only ? (
        <p className="quiet">The column’s definition allows no other value.</p>
      ) : (
        <p className="quiet read">
          {list.compared
            ? `The publisher compared this list with the data on ${list.compared}. Other values can still turn up.`
            : 'The publisher does not say that this list was compared with the data, so other values can turn up.'}
          {list.from && (
            <>
              {' '}
              <a href={list.from.url}>Where the list comes from</a> ({list.from.where})
            </>
          )}
        </p>
      )}
    </details>
  );
}
