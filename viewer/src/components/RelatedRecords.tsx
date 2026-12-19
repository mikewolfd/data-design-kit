import { useEffect, useRef, useState } from 'react';
import type { RecordLink } from '../domain/types';
import { available as canFollow, lookup, type RecordPage as Page } from '../lib/record-navigation';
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

  async function follow(
    link: RecordLink,
    page?: { source: Page; token: string; offset: number; index: number },
  ) {
    const signal = controller.current!.signal;
    setPending(true);
    setMessage('');
    try {
      const next = await lookup(
        page?.source ?? current,
        link,
        signal,
        page && { token: page.token, offset: page.offset },
      );
      if (signal.aborted) return;
      if (!next) setMessage('No matching record for this key.');
      else if (page) navigate([...trail.slice(0, -1), { ...next, index: page.index }]);
      else navigate([...trail, next]);
    } catch (error) {
      if (!signal.aborted)
        setMessage(error instanceof Error ? error.message : 'Could not open the record.');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  const available = options?.links.filter((link) => canFollow(row, link));
  const name = exactObjectField(row, 'name');
  const filings = options?.indexedFilings && typeof name === 'string' && name;
  const page = current.indexed;
  const position = (page?.offset ?? 0) + index;
  const total = page?.total ?? records.length;
  function move(offset: number) {
    if (page && (index + offset < 0 || index + offset >= records.length)) {
      const next = position + offset;
      void follow(page.link, {
        source: page.origin,
        token: page.token,
        offset: next - (next % 10),
        index: next % 10,
      });
      return;
    }
    navigate([...trail.slice(0, -1), { ...current, index: index + offset }]);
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
            <div className="record-navigation">
              <button disabled={pending || !position} onClick={() => move(-1)}>
                Previous match
              </button>
              <span>
                {position + 1} of {total}
                {current.more ? ' shown · more available' : ''}
              </span>
              <button disabled={pending || position === total - 1} onClick={() => move(1)}>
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
