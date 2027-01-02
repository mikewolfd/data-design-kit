/** Accessible pure-HTML/SVG numeric and date histogram bars with k >= minCellCount suppression badge. */

import type { DateHistogram, NumericHistogram } from '../../lib/browser/wire-contracts';
import { columnWords } from '../../lib/screens/names';

export type HistogramChartsProps = {
  dateHistograms?: Record<string, DateHistogram>;
  numericHistograms?: Record<string, NumericHistogram>;
  minCellCount?: number;
  suppressedCells?: number;
};

function formatRange(min: number, max: number): string {
  const fmt = (n: number) =>
    Number.isFinite(n)
      ? n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) >= 100 ? 0 : 2 })
      : String(n);
  return `${fmt(min)}–${fmt(max)}`;
}

export function HistogramCharts({
  dateHistograms,
  numericHistograms,
  minCellCount,
  suppressedCells,
}: HistogramChartsProps) {
  const dateEntries = Object.entries(dateHistograms ?? {}).filter(
    ([, hist]) => hist && Array.isArray(hist.buckets) && hist.buckets.length > 0,
  );
  const numEntries = Object.entries(numericHistograms ?? {}).filter(
    ([, hist]) => hist && Array.isArray(hist.buckets) && hist.buckets.length > 0,
  );
  const hasSuppression =
    (typeof minCellCount === 'number' && Number.isSafeInteger(minCellCount) && minCellCount > 1) ||
    (typeof suppressedCells === 'number' &&
      Number.isSafeInteger(suppressedCells) &&
      suppressedCells > 0);

  if (!dateEntries.length && !numEntries.length && !hasSuppression) return null;

  return (
    <div
      className="facet-histograms"
      role="region"
      aria-label="Date and numeric distributions"
      style={{ marginTop: 12, display: 'grid', gap: 12 }}
    >
      {hasSuppression && (
        <p className="quiet small" data-suppression-badge="true" role="status">
          <b>Small-cell suppression</b>
          {typeof minCellCount === 'number' && minCellCount > 1 ? ` (k >= ${minCellCount})` : ''}
          {typeof suppressedCells === 'number' && suppressedCells > 0
            ? `: ${suppressedCells.toLocaleString('en-US')} ${suppressedCells === 1 ? 'cell' : 'cells'} suppressed to protect disclosure bounds.`
            : ' is active for these counts.'}
        </p>
      )}

      {dateEntries.map(([key, hist]) => {
        const peak = Math.max(1, ...hist.buckets.map((b) => Math.max(0, b.count)));
        const label = `${columnWords(hist.field || key)} by ${hist.interval}`;
        return (
          <figure key={`date:${key}`} style={{ margin: 0 }}>
            <figcaption className="small quiet" style={{ marginBottom: 4 }}>
              <b>{label}</b>
              {hist.missingCount > 0 && ` (${hist.missingCount.toLocaleString('en-US')} missing)`}
            </figcaption>
            <ol
              aria-label={label}
              style={{
                listStyle: 'none',
                margin: 0,
                padding: 0,
                display: 'grid',
                gap: 4,
              }}
            >
              {hist.buckets.map((bucket) => {
                const count = Math.max(0, bucket.count);
                const pct = Math.round((count / peak) * 100);
                return (
                  <li
                    key={bucket.key}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(7ch, 12ch) 1fr minmax(4ch, auto)',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 'var(--size-tick, 0.875rem)',
                    }}
                  >
                    <span className="quiet">{bucket.key}</span>
                    <svg
                      role="img"
                      aria-label={`${bucket.key}: ${count.toLocaleString('en-US')}`}
                      width="100%"
                      height="10"
                      viewBox="0 0 100 10"
                      preserveAspectRatio="none"
                      style={{ display: 'block' }}
                    >
                      <rect
                        x="0"
                        y="0"
                        width="100"
                        height="10"
                        rx="2"
                        fill="var(--divide, #e5e5e5)"
                      />
                      <rect
                        x="0"
                        y="0"
                        width={Math.max(count > 0 ? 1 : 0, pct)}
                        height="10"
                        rx="2"
                        fill="var(--mark, var(--ink, #111))"
                      />
                    </svg>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                      {count.toLocaleString('en-US')}
                    </span>
                  </li>
                );
              })}
            </ol>
          </figure>
        );
      })}

      {numEntries.map(([key, hist]) => {
        const peak = Math.max(1, ...hist.buckets.map((b) => Math.max(0, b.count)));
        const label = `${columnWords(hist.field || key)} distribution`;
        return (
          <figure key={`num:${key}`} style={{ margin: 0 }}>
            <figcaption className="small quiet" style={{ marginBottom: 4 }}>
              <b>{label}</b>
              {hist.missingCount > 0 && ` (${hist.missingCount.toLocaleString('en-US')} missing)`}
            </figcaption>
            <ol
              aria-label={label}
              style={{
                listStyle: 'none',
                margin: 0,
                padding: 0,
                display: 'grid',
                gap: 4,
              }}
            >
              {hist.buckets.map((bucket, idx) => {
                const count = Math.max(0, bucket.count);
                const pct = Math.round((count / peak) * 100);
                const rangeLabel = formatRange(bucket.min, bucket.max);
                return (
                  <li
                    key={`${idx}:${rangeLabel}`}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(10ch, 16ch) 1fr minmax(4ch, auto)',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 'var(--size-tick, 0.875rem)',
                    }}
                  >
                    <span className="quiet">{rangeLabel}</span>
                    <svg
                      role="img"
                      aria-label={`${rangeLabel}: ${count.toLocaleString('en-US')}`}
                      width="100%"
                      height="10"
                      viewBox="0 0 100 10"
                      preserveAspectRatio="none"
                      style={{ display: 'block' }}
                    >
                      <rect
                        x="0"
                        y="0"
                        width="100"
                        height="10"
                        rx="2"
                        fill="var(--divide, #e5e5e5)"
                      />
                      <rect
                        x="0"
                        y="0"
                        width={Math.max(count > 0 ? 1 : 0, pct)}
                        height="10"
                        rx="2"
                        fill="var(--ink, #111)"
                      />
                    </svg>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                      {count.toLocaleString('en-US')}
                    </span>
                  </li>
                );
              })}
            </ol>
          </figure>
        );
      })}
    </div>
  );
}
