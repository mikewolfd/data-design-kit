import type { CatalogSnapshot } from '../domain/types';
import type { AvailabilitySummary } from '../domain/source-gaps';
import { Facts, Section } from './Primitives';

export function AvailabilityPanel({
  snapshot,
  versionId,
}: {
  snapshot: CatalogSnapshot;
  versionId?: string;
}) {
  if (!versionId) return null;

  const summaries =
    snapshot.availabilitySummaries ??
    snapshot.catalog.availabilitySummaries ??
    (snapshot.catalog.extensions?.['urn:ddk:availability'] as any) ??
    {};

  let summary: AvailabilitySummary | undefined;
  if (Array.isArray(summaries)) {
    summary = summaries.find((s: any) => s?.versionId === versionId || s?.sourceVersion === versionId);
  } else if (summaries && typeof summaries === 'object') {
    summary = summaries[versionId] as AvailabilitySummary | undefined;
  }
  if (!summary) return null;

  const fieldEntries = Object.entries(summary.fieldAvailability ?? {});
  const dateEntries = Object.entries(summary.dateAvailability ?? {});

  return (
    <Section title="Release-wide date and field availability">
      <p className="muted">
        Precomputed summary bound to exact source version <code>{summary.sourceVersion || 'unspecified'}</code>.
        Loaded on page open without scanning corpus rows. Total admitted rows: {summary.totalRows}.
      </p>

      {fieldEntries.length > 0 && (
        <div className="field-availability-breakdown">
          <p className="eyebrow">Field availability breakdown</p>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Field availability table">
            <table className="data-table">
              <caption className="sr-only">Field availability counts</caption>
              <thead>
                <tr>
                  <th scope="col">Field name</th>
                  <th scope="col">Placed rows</th>
                  <th scope="col">Unplaced rows</th>
                  <th scope="col">Nulls</th>
                  <th scope="col">Empty text</th>
                  <th scope="col">Unread</th>
                  <th scope="col">Missing field</th>
                  <th scope="col">Unplaceable date</th>
                </tr>
              </thead>
              <tbody>
                {fieldEntries.map(([name, counts]) => (
                  <tr key={name}>
                    <td>
                      <code>{counts.fieldName || name}</code>
                    </td>
                    <td>{counts.placedRows}</td>
                    <td>{counts.unplacedRows}</td>
                    <td>{counts.nullValueCount ?? 0}</td>
                    <td>{counts.emptyTextCount ?? 0}</td>
                    <td>{counts.unreadContentCount ?? 0}</td>
                    <td>{counts.missingFieldCount ?? 0}</td>
                    <td>{counts.unplaceableDateCount ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {dateEntries.length > 0 && (
        <div className="date-availability-breakdown">
          <p className="eyebrow">Temporal & categorical availability</p>
          {dateEntries.map(([dimId, dim]) => (
            <div key={dimId} className="date-dimension-card">
              <p>
                <strong>Dimension:</strong> <code>{dim.dimensionId || dimId}</code> (field: <code>{dim.dateField}</code>, granularity: {dim.granularity})
              </p>
              <Facts
                items={[
                  ['Placed rows', `${dim.placedRows} of ${dim.totalRows}`],
                  ['Unplaced rows', `${dim.unplacedRows} rows`],
                  ...(dim.unplaceableDateCount
                    ? ([['Unplaceable dates', `${dim.unplaceableDateCount} records`]] as [string, string][])
                    : []),
                  ['Bucket type', dim.overlapping ? 'Overlapping categories (percentages refused)' : 'Exclusive temporal buckets'],
                ]}
              />
              <div className="bucket-grid">
                {Object.entries(dim.buckets ?? {}).map(([bucketKey, count]) => (
                  <div key={bucketKey} className="bucket-cell">
                    <span className="bucket-name">{bucketKey}:</span> <strong>{count}</strong>
                  </div>
                ))}
              </div>
              {dim.notes && dim.notes.length > 0 && (
                <ul>
                  {dim.notes.map((n, idx) => (
                    <li key={idx} className="muted">
                      {n}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}

      {summary.sampleMissingKeys && summary.sampleMissingKeys.length > 0 && (
        <details>
          <summary>Sample missing or unplaced keys (bounded to {summary.sampleMissingKeys.length} items)</summary>
          <ul>
            {summary.sampleMissingKeys.map((k, idx) => (
              <li key={idx}>
                <code>{k}</code>
              </li>
            ))}
          </ul>
        </details>
      )}

      {summary.notes && summary.notes.length > 0 && (
        <ul className="muted">
          {summary.notes.map((n, idx) => (
            <li key={idx}>{n}</li>
          ))}
        </ul>
      )}
    </Section>
  );
}
