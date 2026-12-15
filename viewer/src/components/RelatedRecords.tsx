import { useEffect, useRef, useState } from 'react';
import { exactObjectField } from '../domain/exact';
import { matchesWhenDiscriminator, whenClauses } from '../domain/row-actions';
import type { ExactBinding, ExactObject, RecordLink } from '../domain/types';
import { request } from '../lib/client';
import { Value } from './Primitives';

// Bound retained result pages even when a visitor follows a cycle repeatedly.
const HISTORY_LIMIT = 16;

type Page = {
  catalogId: string;
  catalogSha256: string;
  title: string;
  binding: ExactBinding;
  records: ExactObject[];
  index: number;
  more?: boolean;
};

type Lookup = { status: string; records: ExactObject[]; refusalReason?: string; cursor?: unknown };
type Links = { links: RecordLink[]; incomplete: boolean };

export function RelatedRecords({ start }: { start: Page }) {
  const [open, setOpen] = useState(false);
  const [trail, setTrail] = useState<Page[]>([]);
  const [options, setOptions] = useState<Links>();
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = trail.at(-1) ?? start;
  const { catalogId, catalogSha256, binding, records, index } = current;
  const { datasetId, versionId, representationId, releaseId } = binding;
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
    setTrail(next);
    setMessage('');
    requestAnimationFrame(() => heading.current?.focus());
  }

  async function follow(link: RecordLink) {
    const signal = controller.current!.signal;
    const { direction, targetCatalogId, targetCatalogSha256, relationshipId } = link;
    const keys = [...link.sourceFields, ...whenClauses(link.when).map((c) => c.field)];
    setPending(true);
    setMessage('');
    try {
      const result = await request<Lookup>('/api/relationships', signal, {
        catalogId,
        catalogSha256,
        binding: { datasetId, versionId, representationId, releaseId },
        direction,
        targetCatalogId,
        targetCatalogSha256,
        relationshipId,
        row: Object.fromEntries(keys.map((key) => [key, exactObjectField(row, key)])),
      });
      if (signal.aborted) return;
      if (result.status === 'missing') setMessage('No matching record for this key.');
      else if (!['singular', 'multiple'].includes(result.status) || !result.records.length)
        setMessage(result.refusalReason ?? 'The viewer could not verify a match.');
      else
        navigate([
          ...trail.slice(1 - HISTORY_LIMIT),
          {
            catalogId: targetCatalogId,
            catalogSha256: targetCatalogSha256,
            binding: link.binding,
            title: link.catalogTitle + ' · ' + link.datasetTitle,
            records: result.records,
            index: 0,
            more: result.cursor !== undefined,
          },
        ]);
    } catch (error) {
      if (!signal.aborted)
        setMessage(error instanceof Error ? error.message : 'Could not open the record.');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  const available = options?.links.filter(
    (link) =>
      matchesWhenDiscriminator(row, link.when) &&
      link.sourceFields.every((field) => exactObjectField(row, field) !== undefined),
  );
  function move(offset: number) {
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
          {records.length > 1 && (
            <div className="record-navigation">
              <button disabled={pending || !index} onClick={() => move(-1)}>
                Previous match
              </button>
              <span>
                {index + 1} of {records.length}
                {current.more ? ' shown · more available' : ''}
              </span>
              <button disabled={pending || index === records.length - 1} onClick={() => move(1)}>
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
                  : !available?.length
                    ? 'No available links for this record.'
                    : '')}
            {options?.incomplete && <p>Some catalogs could not be checked.</p>}
          </div>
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
