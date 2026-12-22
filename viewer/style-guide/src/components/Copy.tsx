import { useState } from 'react';

/** Copies text and says so in place. When the browser refuses, it says that instead. */
export function Copy({
  text,
  label,
  main = false,
}: {
  text: string;
  label: string;
  main?: boolean;
}) {
  const [done, setDone] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone('Copied');
    } catch {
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
    </>
  );
}
