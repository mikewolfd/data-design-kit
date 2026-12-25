import { useEffect, useState } from 'react';
import type { ExactBinding } from '../../domain/types';
import { request } from '../../lib/client';
import type { ViewOffer } from '../../lib/offers';
import { count, dayWords } from '../../lib/screens/names';

type Entry = { note: string | null } & Record<string, unknown>;
type Page = { total: number; rows: Entry[]; version: string; nextOffset: number | null };

const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** The records two catalogs list for one group, newest first. Each one opens at its source when the published list says where. */
export function CombinedRows({
  view: { id, words, columns, link },
  read,
  group,
}: {
  view: ViewOffer;
  /** The table this row is in, exactly as it was opened. */
  read: ExactBinding & { catalogId: string; catalogSha256: string };
  group: string;
}) {
  const [page, setPage] = useState<Page>();
  const [state, setState] = useState<'busy' | 'failed'>();
  const load = async (signal: AbortSignal, onto?: Page) => {
    setState('busy');
    const query = new URLSearchParams({
      view: id,
      catalogId: read.catalogId,
      catalogSha256: read.catalogSha256,
      versionId: read.versionId,
      representationId: read.representationId,
      key: group,
      offset: String(onto?.nextOffset ?? 0),
      ...(read.releaseId ? { releaseId: read.releaseId } : {}),
      ...(onto ? { version: onto.version } : {}),
    });
    try {
      const next = await request<Page>(`/api/combined-view?${query}`, signal);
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
    // One group for as long as this list is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const again = () => void load(AbortSignal.timeout(20_000), page);
  return (
    <section>
      <h3>
        {page ? count(page.total, words.record, words.records) : capital(words.records)}
        {words.at && ` ${words.at}`}
      </h3>
      {page && page.total > 0 && (
        <ul>
          {page.rows.map((row) => {
            const key = String(row[columns.id]);
            const kind = String(row[columns.kind] ?? '') || capital(words.record);
            const day = String(row[columns.date] ?? '').slice(0, 10);
            const says = day ? `${kind}, ${dayWords(day)}` : kind;
            return (
              <li key={key} className="pane-says">
                {link ? (
                  <a href={link.replace('{id}', () => encodeURIComponent(key))}>{says}</a>
                ) : (
                  says
                )}
                {row.note && <p className="quiet small">{row.note}</p>}
              </li>
            );
          })}
        </ul>
      )}
      <div className="pane-says" role="status">
        {state === 'busy' && <p>Looking for {words.records}</p>}
        {state === 'failed' && (
          <p>
            We couldn’t finish looking for {words.records}.{' '}
            <button type="button" className="link strong" onClick={again}>
              Try again
            </button>
          </p>
        )}
        {!state && page?.total === 0 && (
          <p>
            Searched. No {words.record} is listed for this {words.group}.
          </p>
        )}
        {!state && page && page.nextOffset !== null && (
          <button type="button" className="link strong" onClick={again}>
            Show more
          </button>
        )}
      </div>
    </section>
  );
}
