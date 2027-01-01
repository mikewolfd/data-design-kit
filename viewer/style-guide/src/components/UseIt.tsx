import { useState } from 'react';
import { Copy } from './Copy';

export type Way = { name: string; says: string; text: string; prose?: boolean };

/** Ways to start, ready to paste. Each one carries the dataset's warning with it. */
export function UseIt({ ways, onCopy }: { ways: Way[]; onCopy?: (way: Way) => void }) {
  const [at, setAt] = useState(0);
  const way = ways[at] as Way;
  return (
    <div className="use">
      <div role="group" aria-label="Where you will use it" className="use-ways">
        {ways.map((item, index) => (
          <button
            key={item.name}
            type="button"
            aria-pressed={index === at}
            onClick={() => setAt(index)}
          >
            {item.name}
          </button>
        ))}
      </div>
      <div>
        <p style={{ marginBottom: 12 }}>{way.says}</p>
        <pre
          className={way.prose ? 'code prose' : 'code'}
          tabIndex={0}
          aria-label={`${way.name} text to copy`}
        >
          <code>{way.text}</code>
        </pre>
        <div className="actions" style={{ marginTop: 12 }}>
          <Copy
            key={way.name}
            main
            text={way.text}
            label="Copy"
            {...(onCopy ? { onCopy: () => onCopy(way) } : {})}
          />
        </div>
      </div>
    </div>
  );
}
