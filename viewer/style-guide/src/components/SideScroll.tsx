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
      const places = at.rest.map((head) => head.getBoundingClientRect());
      let whole = places.flatMap(({ left, right }, index) =>
        left >= at.left - 2 && right <= at.right + 2 ? [index + 2] : [],
      );
      /* On a narrow page one column can be wider than the room, so the one that fills most of it counts. */
      if (!whole.length && places.length) {
        const parts = places.map(
          ({ left, right }) => Math.min(right, at.right) - Math.max(left, at.left),
        );
        whole = [parts.indexOf(Math.max(...parts)) + 2];
      }
      const of = at.rest.length + 1;
      setSeen({ from: whole[0] ?? 2, to: whole.at(-1) ?? 2, of });
    };
    look();
    const node = box.current;
    const watch = new ResizeObserver(look);
    if (node) watch.observe(node);
    /* Columns can come and go while the page is open, and that changes the table, not its box. */
    if (node?.firstElementChild) watch.observe(node.firstElementChild);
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
    /* A column wider than the room opens at its beginning. */
    const fits = right - left <= at.right - at.left;
    box.current?.scrollBy({ left: by > 0 && fits ? right - at.right : left - at.left });
  };
  const wide = seen && (seen.from > 2 || seen.to < seen.of);
  return (
    <div className="side">
      {wide && (
        <div className="side-says">
          <p role="status">
            {seen.from === 2
              ? `Columns 1 ${seen.to === 2 ? 'and' : 'to'} ${seen.to}`
              : `Column 1, and ${seen.from === seen.to ? `column ${seen.to}` : `columns ${seen.from} to ${seen.to}`}`}{' '}
            of {seen.of}
          </p>
          <span>
            {/* An arrow with nowhere left to go is only marked so. Disabling it would drop the keyboard. */}
            <button
              type="button"
              className="step"
              aria-label="Earlier columns"
              aria-disabled={seen.from <= 2}
              onClick={() => step(-1)}
            >
              <Arrow to="left" />
            </button>
            <button
              type="button"
              className="step"
              aria-label="Later columns"
              aria-disabled={seen.to >= seen.of}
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
