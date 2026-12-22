import { useState } from 'react';
import type { Changes } from '../data/changes';
import { mentioned } from '../data/changes';
import { columnWords, typeWords } from '../data/words';

type Props = { changes: Changes; example: string };

/** A type inside a sentence: "Date and time" becomes "a date and time". */
const kind = (type: string) => {
  const said = typeWords(type).toLowerCase();
  return /^(text|yes or no)/.test(said) ? said : `${/^[aeiou]/.test(said) ? 'an' : 'a'} ${said}`;
};

/** Paste what you wrote against the old layout and read what stops working. Nothing leaves the page. */
export function BreakCheck({ changes, example }: Props) {
  const [text, setText] = useState(example);
  const gone = mentioned(
    text,
    changes.gone.map((column) => column.name),
  );
  const retyped = changes.retyped.filter((column) => mentioned(text, [column.name]).length);
  const fine = mentioned(
    text,
    changes.same.map((column) => column.name),
  );
  const any = gone.length + retyped.length + fine.length;
  return (
    <div className="break">
      <div>
        <label htmlFor="your-code" style={{ display: 'block', fontWeight: 600, marginBottom: 8 }}>
          Your code, or the column names you use
        </label>
        <textarea
          id="your-code"
          className="code"
          rows={9}
          spellCheck={false}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <div className="actions">
          <button type="button" className="link strong" onClick={() => setText(example)}>
            Show the example
          </button>
          {text && (
            <button type="button" className="link strong" onClick={() => setText('')}>
              Clear
            </button>
          )}
          <span className="quiet small">Checked in your browser. Nothing is sent.</span>
        </div>
      </div>
      <div role="status" className="break-says">
        {!text.trim() ? (
          <p className="quiet">Your result appears here.</p>
        ) : !any ? (
          <p className="both-says">None of this dataset’s column names appear in that text</p>
        ) : (
          <>
            <p className="both-says">
              {gone.length
                ? 'This will stop working'
                : retyped.length
                  ? 'This may need a small change'
                  : 'These columns have not changed'}
            </p>
            <ul className="rules begin">
              {gone.map((name) => (
                <li key={name}>
                  <b>{columnWords(name)}</b> is gone <span className="quiet">({name})</span>
                </li>
              ))}
              {retyped.map((column) => (
                <li key={column.name}>
                  <b>{columnWords(column.name)}</b> is now {kind(column.now)}, not{' '}
                  {kind(column.was)} <span className="quiet">({column.name})</span>
                </li>
              ))}
              {fine.length > 0 && (
                <li>
                  {fine.length === 1
                    ? '1 other column is'
                    : `${fine.length} ${gone.length + retyped.length ? 'other ' : ''}columns are`}{' '}
                  unchanged
                </li>
              )}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
