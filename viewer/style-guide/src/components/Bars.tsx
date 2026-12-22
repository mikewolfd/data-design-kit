import type { CSSProperties } from 'react';

const px = (value: number, top: number, height: number) => (value ? Math.max(3, (value / Math.max(top, 1)) * height) : 1);

/** A column's shape at a glance. The words beside it carry the same fact, so the drawing is hidden from screen readers. */
export function Bars({ values, low, high }: { values: number[]; low: string; high?: string }) {
  const top = Math.max(...values, 1);
  return (
    <div>
      {values.length > 0 && (
        <div className="bars" aria-hidden="true">
          {values.map((value, index) => <i key={index} style={{ '--h': `${px(value, top, 44)}px` } as CSSProperties} />)}
        </div>
      )}
      <p className="range"><span>{low}</span>{high && <span>{high}</span>}</p>
    </div>
  );
}

export function ColumnNote({ name, says, children }: { name: string; says: string; children?: React.ReactNode }) {
  return (
    <div className="column">
      <div><h4>{name}</h4><p>{says}</p></div>
      {children && <div>{children}</div>}
    </div>
  );
}
