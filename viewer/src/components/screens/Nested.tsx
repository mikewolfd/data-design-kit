import { useMemo, useState } from 'react';
import { exactObjectEntries, exactObjectField } from '../../domain/exact';
import type { ExactObject } from '../../domain/types';
import { apart, columnWords } from '../../lib/screens/names';
import { blankWords, bytesIn, cellText, groupIn, isGroup, shownText } from '../../lib/screens/rows';

/** Lists show a few before someone asks for the rest, then a page at a time so a huge one can't stall the browser. */
const few = 5;
const page = 500;
const deepest = 3;
const letters = 300;
const isObject = (value: unknown): value is ExactObject => isGroup(value) && !Array.isArray(value);

function Plain({ value }: { value: unknown }) {
  const [all, setAll] = useState(false);
  if (value === undefined) return <span className="quiet">Not in this one</span>;
  const blank = blankWords(value);
  if (blank) return <span className="quiet">{blank}</span>;
  if (bytesIn(value) !== undefined)
    return <span className="quiet">{cellText(value)}, not text</span>;
  const text = shownText(value);
  if (text.length <= letters * 1.5) return <>{text}</>;
  return (
    <>
      {all ? text : `${text.slice(0, letters)}…`}{' '}
      <button type="button" className="link small" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? 'Show less' : `Show all ${text.length.toLocaleString('en-US')} characters`}
      </button>
    </>
  );
}

/** Names that read the same in words keep the form they are stored in, so each can be told from the others. */
const labelled = (names: string[]) =>
  new Map(
    apart(names.map((name) => ({ name, label: columnWords(name) }))).map((part) => [
      part.name,
      part.label,
    ]),
  );

/** The names a list of like groups shares, or none when a small table could not hold them. */
function shared(list: unknown[]): string[] {
  if (!list.length || !list.every(isObject)) return [];
  const names = new Set<string>();
  for (const item of list)
    for (const [name, value] of exactObjectEntries(item)) {
      if (isGroup(value) && !blankWords(value)) return [];
      if (names.add(name).size > 4) return [];
    }
  return [...names];
}

function List({ list, depth }: { list: unknown[]; depth: number }) {
  const [room, setRoom] = useState(few);
  const shown = list.slice(0, room);
  const names = shared(list);
  const labels = labelled(names);
  const total = list.length.toLocaleString('en-US');
  return (
    <>
      {names.length > 0 ? (
        <div className="scroll" tabIndex={0} role="region" aria-label="A small table">
          <table className="nested-table">
            <thead>
              <tr>
                {names.map((name) => (
                  <th key={name} scope="col">
                    {labels.get(name)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((item, at) => (
                <tr key={at}>
                  {names.map((name) => (
                    <td key={name}>
                      <Plain value={exactObjectField(item as ExactObject, name)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ol className="nested-list">
          {shown.map((item, at) => (
            <li key={at}>
              <Nested value={item} depth={depth + 1} />
            </li>
          ))}
        </ol>
      )}
      {list.length > few && (
        <button
          type="button"
          className="link small"
          aria-expanded={room >= list.length}
          onClick={() => setRoom(room >= list.length ? few : room + page)}
        >
          {room >= list.length
            ? 'Show fewer'
            : list.length <= room + page
              ? `Show all ${total}`
              : `Show ${page} more of ${total}`}
        </button>
      )}
    </>
  );
}

function Group({ value, depth }: { value: ExactObject; depth: number }) {
  const parts = exactObjectEntries(value);
  const labels = labelled(parts.map(([name]) => name));
  const [all, setAll] = useState(parts.length <= 30);
  return (
    <>
      <dl className="nested-group">
        {(all ? parts : parts.slice(0, 20)).map(([name, item]) => (
          <div key={name}>
            <dt>{labels.get(name)}</dt>
            <dd>
              <Nested value={item} depth={depth + 1} />
            </dd>
          </div>
        ))}
      </dl>
      {!all && (
        <button type="button" className="link small" onClick={() => setAll(true)}>
          Show all {parts.length.toLocaleString('en-US')} parts
        </button>
      )}
    </>
  );
}

/** A value that holds other values, read as words and small tables instead of code. */
export function Nested({ value: given, depth = 0 }: { value: unknown; depth?: number }) {
  /* JSON kept as text inside a group is read like the rest of it. */
  const value = useMemo(() => groupIn(given) ?? given, [given]);
  const [open, setOpen] = useState(depth < deepest);
  if (!isGroup(value) || blankWords(value)) return <Plain value={value} />;
  if (isObject(value) && !exactObjectEntries(value).length)
    return <span className="quiet">Empty group</span>;
  if (!open)
    return (
      <button type="button" className="link small" onClick={() => setOpen(true)}>
        Open the next level
      </button>
    );
  return Array.isArray(value) ? (
    <List list={value} depth={depth} />
  ) : (
    <Group value={value as ExactObject} depth={depth} />
  );
}
