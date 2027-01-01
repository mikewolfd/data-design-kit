import { useState } from 'react';

/** Copies text and says so in place. When the browser refuses, it says that instead. */
export function Copy({
  text,
  label,
  main = false,
  fallbackLabel,
  onCopy,
}: {
  text: string;
  label: string;
  main?: boolean;
  /** Offer text for manual copying when the original isn't visible in full. */
  fallbackLabel?: string;
  onCopy?: () => void;
}) {
  const [done, setDone] = useState('');
  const [manual, setManual] = useState(false);
  const copy = async () => {
    onCopy?.();
    try {
      await navigator.clipboard.writeText(text);
      setManual(false);
      setDone('Copied');
    } catch {
      setManual(true);
      setDone('Your browser blocked copying. Select the text instead');
    }
    setTimeout(() => setDone(''), 4000);
  };
  return (
    <>
      <button type="button" className={main ? 'main' : 'link strong'} onClick={() => void copy()}>
        {label}
      </button>
      <span role="status" className="quiet">
        {done}
      </span>
      {manual && fallbackLabel && (
        <textarea
          aria-label={fallbackLabel}
          className="pick"
          rows={3}
          readOnly
          value={text}
          onFocus={(event) => event.target.select()}
        />
      )}
    </>
  );
}
