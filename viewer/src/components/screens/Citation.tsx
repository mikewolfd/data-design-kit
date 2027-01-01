import { useEffect, useState } from 'react';
import { trackAction } from '../../lib/telemetry';

/** A citation and a way to copy it. The server can sit behind another address, so the link uses the one the reader sees. */
export function Citation({ text: given, origin }: { text: string; origin: string }) {
  const [text, setText] = useState(given);
  const [said, setSaid] = useState('');
  useEffect(() => setText(given.replace(origin, location.origin)), [given, origin]);
  const copy = async () => {
    trackAction({
      surface: 'sources',
      routeTemplate: '/sources',
      actionName: 'copy_citation',
    });
    try {
      await navigator.clipboard.writeText(text);
      setSaid('Copied');
    } catch {
      setSaid('Your browser blocked copying. Select the text and copy it.');
    }
  };
  return (
    <div className="citation">
      <p className="cite small">{text}</p>
      <p className="actions">
        <button type="button" className="link strong" onClick={() => void copy()}>
          Copy citation
        </button>
        <span role="status" className="quiet">
          {said}
        </span>
      </p>
    </div>
  );
}
