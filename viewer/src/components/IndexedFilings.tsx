import { useEffect, useState } from 'react';
import { request } from '../lib/client';
import type { RecordPage } from '../lib/record-navigation';

type Filing = {
  id_submission: string;
  date_received: string;
  submission_type: string | null;
  spicygov_row: unknown;
  spicyregs_row: unknown;
  note: string | null;
};
type Page = {
  total: number;
  rows: Filing[];
  version: string;
  offset: number;
  nextOffset: number | null;
};

export function IndexedFilings({ start, proceeding }: { start: RecordPage; proceeding: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>FCC filings for {proceeding}</summary>
      {open && <FilingList start={start} proceeding={proceeding} />}
    </details>
  );
}

function FilingList({ start, proceeding }: { start: RecordPage; proceeding: string }) {
  const [page, setPage] = useState<Page>();
  const [message, setMessage] = useState('');
  const [position, setPosition] = useState<{ offset: number; version?: string }>({ offset: 0 });
  const { catalogId, catalogSha256, binding } = start;

  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams({
      catalogId,
      catalogSha256,
      proceeding,
      versionId: binding.versionId,
      representationId: binding.representationId,
      offset: String(position.offset),
    });
    if (binding.releaseId) params.set('releaseId', binding.releaseId);
    if (position.version) params.set('version', position.version);
    setMessage('');
    request<Page>('/api/fcc-filings?' + params, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) setPage(result);
      })
      .catch((error) => {
        if (!abort.signal.aborted) setMessage(error.message);
      });
    return () => abort.abort();
  }, [catalogId, catalogSha256, binding, proceeding, position]);

  if (message)
    return (
      <p role="alert">
        {message}{' '}
        <button
          onClick={() => {
            setPage(undefined);
            setPosition({ offset: 0 });
          }}
        >
          Reload first page
        </button>
      </p>
    );
  if (!page) return <p role="status">Loading filings…</p>;
  if (!page.total) return <p role="status">Neither catalog lists filings for this proceeding.</p>;
  const busy = position.offset !== page.offset;
  const startNumber = (page.offset + 1).toLocaleString('en-US');
  const endNumber = (page.offset + page.rows.length).toLocaleString('en-US');
  const range = page.rows.length === 1 ? startNumber : startNumber + '–' + endNumber;
  const lastPage = Math.floor((page.total - 1) / 10) * 10;
  const move = (offset: number) => setPosition({ offset, version: page.version });
  return (
    <>
      <p>Newest filings first. A filing listed by both catalogs appears once.</p>
      <div className="record-navigation filing-navigation">
        {lastPage > 10 && (
          <button disabled={busy || !page.offset} onClick={() => move(0)}>
            First
          </button>
        )}
        <button disabled={busy || !page.offset} onClick={() => move(Math.max(0, page.offset - 10))}>
          Previous
        </button>
        <span role="status">
          {busy ? 'Loading…' : `${range} of ${page.total.toLocaleString('en-US')}`}
        </span>
        <button disabled={busy || page.nextOffset === null} onClick={() => move(page.nextOffset!)}>
          Next
        </button>
        {lastPage > 10 && (
          <button disabled={busy || page.nextOffset === null} onClick={() => move(lastPage)}>
            Last
          </button>
        )}
      </div>
      <ol className="filing-list" key={page.offset} start={page.offset + 1}>
        {page.rows.map((row) => (
          <li key={row.id_submission}>
            <a
              href={'https://www.fcc.gov/ecfs/filing/' + encodeURIComponent(row.id_submission)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {row.submission_type || 'Filing'} {row.id_submission}
            </a>
            <small>
              {row.date_received.slice(0, 10)} ·{' '}
              {row.spicygov_row === null
                ? 'SpicyRegs'
                : row.spicyregs_row === null
                  ? 'SpicyGov'
                  : 'SpicyGov and SpicyRegs'}
            </small>
            {row.note && <small>{row.note}.</small>}
          </li>
        ))}
      </ol>
    </>
  );
}
