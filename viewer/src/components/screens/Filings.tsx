import { useEffect, useState } from 'react';
import type { ReadRequest } from '../../domain/types';
import { request } from '../../lib/client';
import { count, dayWords } from '../../lib/screens/names';

type Filing = {
  id_submission: string;
  date_received: string;
  submission_type: string | null;
  note: string | null;
};
type Page = { total: number; rows: Filing[]; version: string; nextOffset: number | null };

/** Filings on one FCC proceeding, newest first. Each one opens at the FCC, because this site keeps only the list. */
export function Filings({ read, proceeding }: { read: ReadRequest; proceeding: string }) {
  const [page, setPage] = useState<Page>();
  const [state, setState] = useState<'busy' | 'failed'>();
  const load = async (signal: AbortSignal, onto?: Page) => {
    setState('busy');
    const query = new URLSearchParams({
      catalogId: read.catalogId,
      catalogSha256: read.catalogSha256,
      versionId: read.versionId,
      representationId: read.representationId,
      proceeding,
      offset: String(onto?.nextOffset ?? 0),
      ...(read.releaseId ? { releaseId: read.releaseId } : {}),
      ...(onto ? { version: onto.version } : {}),
    });
    try {
      const next = await request<Page>(`/api/fcc-filings?${query}`, signal);
      if (signal.aborted) return;
      setPage({ ...next, rows: [...(onto?.rows ?? []), ...next.rows] });
      setState(undefined);
    } catch {
      if (!signal.aborted) setState('failed');
    }
  };
  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal);
    return () => abort.abort();
    // One proceeding for as long as this list is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const again = () => void load(AbortSignal.timeout(20_000), page);
  return (
    <section>
      <h3>{page ? count(page.total, 'filing') : 'Filings'} at the FCC</h3>
      {page && page.total > 0 && (
        <ul>
          {page.rows.map((row) => (
            <li key={row.id_submission} className="pane-says">
              <a href={`https://www.fcc.gov/ecfs/filing/${encodeURIComponent(row.id_submission)}`}>
                {row.submission_type || 'Filing'}, {dayWords(row.date_received.slice(0, 10))}
              </a>
              {row.note && <p className="quiet small">{row.note}</p>}
            </li>
          ))}
        </ul>
      )}
      <div className="pane-says" role="status">
        {state === 'busy' && <p>Looking for filings</p>}
        {state === 'failed' && (
          <p>
            We couldn’t finish looking for filings.{' '}
            <button type="button" className="link strong" onClick={again}>
              Try again
            </button>
          </p>
        )}
        {!state && page?.total === 0 && <p>Searched. No filing is listed for this proceeding.</p>}
        {!state && page && page.nextOffset !== null && (
          <button type="button" className="link strong" onClick={again}>
            Show more
          </button>
        )}
      </div>
    </section>
  );
}
