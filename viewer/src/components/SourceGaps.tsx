import { useState } from 'react';
import type { CatalogSnapshot } from '../domain/types';
import type { SourceGapRecord } from '../domain/source-gaps';
import { Badge, Raw } from './Primitives';

function reasonLabel(reason: string, isValidEmpty?: boolean, isDenominatorUnknown?: boolean): string {
  if (isValidEmpty) return 'Valid empty request · 0 records';
  if (isDenominatorUnknown) return 'Unknown denominator · continuous coverage unestablished';
  switch (reason) {
    case 'failed_acquisition':
      return 'Failed acquisition · source unavailable';
    case 'incomplete_acquisition':
      return 'Incomplete acquisition · shortfall observed';
    case 'retained_unpublished':
      return 'Retained unpublished · bytes held, not published';
    case 'publisher_omission':
      return 'Publisher omission · missing upstream';
    case 'publisher_null':
      return 'Publisher null · null field';
    case 'not_requested':
      return 'Not requested · outside crawl';
    case 'unread':
      return 'Unread content · body not parsed';
    case 'withheld':
      return 'Withheld content · access restricted';
    case 'deleted':
      return 'Deleted upstream · corrected';
    case 'not_selected':
      return 'Source not selected · cohort boundary';
    default:
      return reason;
  }
}

function reasonBadgeStatus(reason: string, isValidEmpty?: boolean): 'passed' | 'failed' | 'unknown' | 'not_run' {
  if (isValidEmpty) return 'passed';
  switch (reason) {
    case 'failed_acquisition':
    case 'incomplete_acquisition':
      return 'failed';
    case 'withheld':
    case 'retained_unpublished':
    case 'unread':
      return 'unknown';
    default:
      return 'not_run';
  }
}

export function SourceGaps({
  snapshot,
  sourceId,
}: {
  snapshot: CatalogSnapshot;
  sourceId?: string;
}) {
  const [limit, setLimit] = useState(25);
  const rawGaps = (snapshot.sourceGaps ??
    snapshot.catalog.sourceGaps ??
    (snapshot.catalog.extensions?.['urn:ddk:source-gaps'] as any) ??
    []) as SourceGapRecord[];

  const gaps = sourceId ? rawGaps.filter((g) => g.sourceId === sourceId) : rawGaps;

  if (!gaps.length) {
    return (
      <p className="muted">
        No discrete source gaps or unacquired source periods recorded for this scope.
      </p>
    );
  }

  return (
    <div className="source-gaps-section" aria-label="Source inventory gaps and acquisition status">
      <p>
        {gaps.length} recorded source gap {gaps.length === 1 ? 'record' : 'records'} in this catalog.
        Distinguishes verified empty, acquisition gaps, retained-unpublished content, unread content,
        withheld content, and unknown denominators.
      </p>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Source gap records">
        <table className="data-table source-gaps-table">
          <caption className="sr-only">Source gaps and acquisition status</caption>
          <thead>
            <tr>
              <th scope="col">Source / Edition</th>
              <th scope="col">Status & Reason</th>
              <th scope="col">Expected / Observed</th>
              <th scope="col">Observation Details</th>
              <th scope="col">Next Route</th>
            </tr>
          </thead>
          <tbody>
            {gaps.slice(0, limit).map((gap, idx) => (
              <tr key={`${gap.sourceId}::${gap.editionOrPeriod}::${idx}`}>
                <td>
                  <strong>{gap.sourceId}</strong>
                  <br />
                  <span className="muted">{gap.editionOrPeriod}</span>
                </td>
                <td>
                  <Badge status={reasonBadgeStatus(gap.reason, gap.isValidEmpty)}>
                    {reasonLabel(gap.reason, gap.isValidEmpty, gap.isDenominatorUnknown)}
                  </Badge>
                </td>
                <td>
                  {gap.isDenominatorUnknown ? (
                    <span className="muted">Expected: Unknown denominator</span>
                  ) : (
                    <span>
                      Expected: {gap.expectedCount ?? 'None'} {gap.units}
                    </span>
                  )}
                  <br />
                  <span>
                    Observed: {gap.observedCount} {gap.units}
                  </span>
                </td>
                <td>
                  <span className="muted">Source: {gap.expectationSource}</span>
                  <br />
                  <time dateTime={gap.observationTime} className="muted">
                    {gap.observationTime}
                  </time>
                  {gap.evidence && (
                    <div>
                      <code title={gap.evidence}>{gap.evidence.slice(0, 32)}…</code>
                    </div>
                  )}
                  {gap.scope && Object.keys(gap.scope).length > 0 && (
                    <Raw label="Gap scope" value={gap.scope} />
                  )}
                </td>
                <td>
                  {gap.nextRoute ? (
                    <code>{gap.nextRoute}</code>
                  ) : (
                    <span className="muted">No retry route configured</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {gaps.length > limit && (
        <button onClick={() => setLimit((prev) => prev + 25)}>
          Show {Math.min(25, gaps.length - limit)} more source gaps
        </button>
      )}
    </div>
  );
}
