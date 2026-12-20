import { useEffect, useRef, useState } from 'react';
import type { RecordLink } from '../domain/types';
import {
  available as canFollow,
  lookup,
  withNextMatches,
  type RecordPage as Page,
} from '../lib/record-navigation';
import { exactObjectField } from '../domain/exact';
import { IndexedFilings } from './IndexedFilings';
import { RecordPaths } from './RecordPaths';
import { request } from '../lib/client';
import { Value } from './Primitives';

// Bound retained result pages even when a visitor follows a cycle repeatedly.
const HISTORY_LIMIT = 16;

type Links = { links: RecordLink[]; incomplete: boolean; indexedFilings?: boolean };

export function RelatedRecords({ start }: { start: Page }) {
  const [open, setOpen] = useState(false);
  const [paths, setPaths] = useState(false);
  const [trail, setTrail] = useState<Page[]>([]);
  const [options, setOptions] = useState<Links>();
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = trail.at(-1) ?? start;
  const { catalogId, catalogSha256, binding, records, index } = current;
  const { datasetId, releaseId } = binding;
  const row = records[index]!;

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    controller.current = abort;
    setOptions(undefined);
    setMessage('');
    setPending(false);
    const params = new URLSearchParams({ catalogId, catalogSha256, datasetId });
    if (releaseId) params.set('releaseId', releaseId);
    request<Links>('/api/relationships?' + params, abort.signal)
      .then((data) => {
        if (!abort.signal.aborted) setOptions(data);
      })
      .catch((error) => {
        if (!abort.signal.aborted) setMessage(error.message);
      });
    return () => abort.abort();
  }, [open, catalogId, catalogSha256, datasetId, releaseId]);

  function navigate(next: Page[]) {
    setPaths(false);
    setTrail(next.slice(-HISTORY_LIMIT));
    setMessage('');
    requestAnimationFrame(() => heading.current?.focus());
  }

  // Keep the focus on the button, so a keyboard can step through the matches.
  function showMatch(page: Page) {
    setPaths(false);
    setTrail([...trail.slice(0, -1), page]);
    setMessage('');
  }

  // Show the result and accept the next key press in one step, so that neither is lost.
  async function load(read: (signal: AbortSignal) => Promise<() => void>) {
    const signal = controller.current!.signal;
    setPending(true);
    setMessage('');
    const show = await read(signal).catch(
      (error) => () =>
        setMessage(error instanceof Error ? error.message : 'Could not open the record.'),
    );
    if (signal.aborted) return;
    setPending(false);
    show();
  }

  const follow = (link: RecordLink) =>
    load(async (signal) => {
      const next = await lookup(current, link, signal);
      return next
        ? () => navigate([...trail, next])
        : () => setMessage('No matching record for this key.');
    });

  const available = options?.links.filter((link) => canFollow(row, link));
  const name = exactObjectField(row, 'name');
  const filings = options?.indexedFilings && typeof name === 'string' && name;
  const page = current.indexed;
  const position = (page?.offset ?? 0) + index;
  const total = page?.total ?? records.length;
  const first = position === 0;
  const last = position === total - 1 && !current.more;
  function move(offset: number) {
    const to = index + offset;
    if (pending || position + offset < 0 || (offset > 0 && last)) return;
    if (page && (to < 0 || to >= records.length)) {
      const next = position + offset;
      const indexPage = { token: page.token, offset: next - (next % 10) };
      void load(async (signal) => {
        const read = await lookup(page.origin, page.link, signal, { indexPage });
        return () => read && showMatch({ ...read, index: next % 10 });
      });
    } else if (to === records.length) {
      void load(async (signal) => {
        const read = await withNextMatches(current, signal);
        // A source that changed can end sooner than it said.
        return () => showMatch({ ...read, index: Math.min(to, read.records.length - 1) });
      });
    } else showMatch({ ...current, index: to });
  }
  return (
    <details className="record-links" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Related records</summary>
      {open && (
        <>
          {trail.length > 0 && (
            <button disabled={pending} onClick={() => navigate(trail.slice(0, -1))}>
              ← Back to {trail.at(-2)?.title ?? start.title}
            </button>
          )}
          <h4 tabIndex={-1} ref={heading}>
            {current.title}
          </h4>
          {(total > 1 || current.more) && (
            <div className="record-navigation" role="group" aria-label="Matching records">
              <button aria-disabled={pending || first} onClick={() => move(-1)}>
                Previous match
              </button>
              <span aria-live="polite" aria-atomic="true">
                Match {position + 1}
                {current.more ? ' · more available' : ` of ${total}`}
              </span>
              <button aria-disabled={pending || last} onClick={() => move(1)}>
                Next match
              </button>
            </div>
          )}
          <div role="status">
            {message ||
              (pending
                ? 'Looking up records…'
                : !options
                  ? 'Finding relationships…'
                  : !available?.length && !filings
                    ? 'No available links for this record.'
                    : '')}
            {options?.incomplete && <p>Some catalogs could not be checked.</p>}
          </div>
          {filings && (
            <IndexedFilings
              key={JSON.stringify([catalogSha256, binding, name])}
              start={current}
              proceeding={filings}
            />
          )}
          <button aria-expanded={paths} disabled={pending} onClick={() => setPaths(!paths)}>
            {paths ? 'Close path finder' : 'Find a path'}
          </button>
          {paths && (
            <RecordPaths start={current} onOpen={(pages) => navigate([...trail, ...pages])} />
          )}
          <div className="record-link-options">
            {available?.map((link) => (
              <button
                key={JSON.stringify([link.direction, link.targetCatalogId, link.relationshipId])}
                disabled={pending}
                onClick={() => follow(link)}
              >
                {link.catalogTitle} · {link.datasetTitle}
                <small>
                  {link.direction === 'reverse' ? 'Reverse' : 'Forward'} ·{' '}
                  {link.sourceFields.join(', ')} → {link.targetFields.join(', ')}
                </small>
              </button>
            ))}
          </div>
          {trail.length > 0 && <Value value={row} full />}
        </>
      )}
    </details>
  );
}
