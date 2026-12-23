import { useState } from 'react';

/** A value too long to read past. It is cut at a word, and says how much more there is. */
export function LongValue({ text, room = 180 }: { text: string; room?: number }) {
  const [all, setAll] = useState(false);
  if (text.length <= room * 1.5) return <>{text}</>;
  const cut = text.lastIndexOf(' ', room);
  return (
    <>
      {all ? text : `${text.slice(0, cut > 0 ? cut : room)}…`}{' '}
      <button type="button" className="link" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? 'Show less' : `Show all ${text.length.toLocaleString('en-US')} characters`}
      </button>
    </>
  );
}
