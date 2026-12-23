import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Arrow } from './Marks';

type Seen = { from: number; to: number; of: number };

/** A table wider than its page. It says which columns are in view, and dots mark an edge that hides more. */
export function SideScroll({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState<Seen>();
  const heads = () => [...(box.current?.querySelectorAll<HTMLElement>('thead th') ?? [])];
  /* The first column stays put, so the others are in view only to the right of it. */
  const edges = () => {
    const [first, ...rest] = heads();
    const view = box.current?.getBoundingClientRect();
    if (!first || !view) return undefined;
    return { left: view.left + first.offsetWidth, right: view.right, rest };
  };
  useEffect(() => {
    const look = () => {
      const at = edges();
      if (!at) return;
      const whole = at.rest.flatMap((head, index) => {
        const { left, right } = head.getBoundingClientRect();
        return left >= at.left - 2 && right <= at.right + 2 ? [index + 2] : [];
      });
      const of = at.rest.length + 1;
      setSeen({ from: whole[0] ?? 2, to: whole.at(-1) ?? 2, of });
    };
    look();
    const node = box.current;
    const watch = new ResizeObserver(look);
    if (node) watch.observe(node);
    node?.addEventListener('scroll', look, { passive: true });
    return () => {
      watch.disconnect();
      node?.removeEventListener('scroll', look);
    };
  }, []);
  /** Brings the next hidden column to the edge, whole. */
  const step = (by: 1 | -1) => {
    const at = edges();
    if (!at || !seen) return;
    const head = at.rest[(by > 0 ? seen.to + 1 : seen.from - 1) - 2];
    if (!head) return;
    const { left, right } = head.getBoundingClientRect();
    box.current?.scrollBy({ left: by > 0 ? right - at.right : left - at.left });
  };
  const wide = seen && (seen.from > 2 || seen.to < seen.of);
  return (
    <div className="side">
      {wide && (
        <div className="side-says">
          <p role="status">
            Column 1, and{' '}
            {seen.from === seen.to ? `column ${seen.to}` : `columns ${seen.from} to ${seen.to}`} of{' '}
            {seen.of}
          </p>
          <span>
            <button
              type="button"
              className="step"
              aria-label="Earlier columns"
              disabled={seen.from <= 2}
              onClick={() => step(-1)}
            >
              <Arrow to="left" />
            </button>
            <button
              type="button"
              className="step"
              aria-label="Later columns"
              disabled={seen.to >= seen.of}
              onClick={() => step(1)}
            >
              <Arrow to="right" />
            </button>
          </span>
        </div>
      )}
      <div
        ref={box}
        className={`scroll side-box${wide && seen.to < seen.of ? ' side-more' : ''}`}
        tabIndex={0}
        role="region"
        aria-label={label}
      >
        {children}
      </div>
    </div>
  );
}
