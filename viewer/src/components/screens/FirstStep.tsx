import { useEffect, useState } from 'react';

type Step = { href: string; says: string };

/** The page's main button leads to the rows, until the page learns that there are none to see. */
export function FirstStep({ rows, besides }: { rows: Step; besides: Step }) {
  const [none, setNone] = useState<string>();
  useEffect(() => {
    const look = () => setNone(document.documentElement.dataset.rows);
    look();
    addEventListener('rows-known', look);
    return () => removeEventListener('rows-known', look);
  }, []);
  const main = none ? besides : rows;
  return (
    <>
      <a className="main" href={main.href}>
        {main.says}
      </a>
      {(none === 'failed' || none === 'unknown') && (
        <a className="link" href={rows.href}>
          Try the rows
        </a>
      )}
    </>
  );
}
