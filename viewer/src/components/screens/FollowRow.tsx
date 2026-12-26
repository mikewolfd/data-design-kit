import { useEffect, useRef, useState } from 'react';
import { exactObjectEntries } from '../../domain/exact';
import type { ExactBinding, RecordLink } from '../../domain/types';
import { request } from '../../lib/client';
import type { ViewOffer } from '../../lib/offers';
import { available, lookup, type RecordPage } from '../../lib/record-navigation';
import { listsFrom } from '../../lib/screens/follow';
import { screenHref } from '../../lib/screens/links';
import { columnWords, count, lower } from '../../lib/screens/names';
import { columnsIn, type Label } from '../../lib/screens/read';
import { cell, type Row } from '../../lib/screens/rows';
import { CombinedRows } from './CombinedRows';
import { Values } from './OpenRow';
import { sourceOf } from './rowSources';

type Props = {
  row: Row;
  title: string;
  catalog: string;
  sha256: string;
  binding: ExactBinding;
  /** Where this one row can be followed from dataset to dataset. */
  onward?: string | undefined;
};
type Links = {
  links: RecordLink[];
  incomplete: boolean;
  /** Lists of records from two catalogs, which this row starts. */
  views?: ViewOffer[];
};
const keyOf = (link: RecordLink) =>
  JSON.stringify([link.direction, link.targetCatalogId, link.relationshipId]);
const room = 8;

/** From one row to the rows that match it in other datasets, using links the publishers have stated. */
export function FollowRow({ row, title, catalog, sha256, binding, onward }: Props) {
  const [links, setLinks] = useState<Links | 'failed'>();
  const [found, setFound] = useState<{
    link: RecordLink;
    page?: RecordPage;
    known?: Label[];
    state: 'looking' | 'found' | 'none' | 'failed';
  }>();
  const [all, setAll] = useState(false);
  const turn = useRef<AbortController | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const query = new URLSearchParams({
      catalogId: catalog,
      catalogSha256: sha256,
      datasetId: binding.datasetId,
      ...(binding.releaseId ? { releaseId: binding.releaseId } : {}),
    });
    request<Links>(`/api/relationships?${query}`, abort.signal).then(setLinks, () => {
      if (!abort.signal.aborted) setLinks('failed');
    });
    return () => abort.abort();
  }, [catalog, sha256, binding.datasetId, binding.releaseId]);
  useEffect(() => {
    turn.current?.abort();
    setFound(undefined);
  }, [row]);

  async function follow(link: RecordLink) {
    turn.current?.abort();
    const abort = new AbortController();
    turn.current = abort;
    setFound({ link, state: 'looking' });
    try {
      const page = await lookup(
        { catalogId: catalog, catalogSha256: sha256, title, binding, records: [row], index: 0 },
        link,
        abort.signal,
      );
      if (abort.signal.aborted) return;
      setFound(page ? { link, page, state: 'found' } : { link, state: 'none' });
      if (!page) return;
      /* The row is shown at once. What its columns are called and count follows, and it reads well without. */
      const place = { catalog: page.catalogId, dataset: page.binding.datasetId };
      const { known } = await sourceOf(place).catch(() => ({ known: undefined }));
      if (known && !abort.signal.aborted)
        setFound((now) => (now?.page === page ? { ...now, known } : now));
    } catch {
      if (!abort.signal.aborted) setFound({ link, state: 'failed' });
    }
  }

  if (links === 'failed')
    return <p className="follow quiet">We couldn’t look for matching rows in other datasets.</p>;
  if (!links)
    return (
      <p className="follow quiet" role="status">
        Looking for datasets this row leads to
      </p>
    );
  const open = links.links.filter((link) => available(row, link));
  const unread = links.links.some((link) =>
    link.sourceFields.some((name) => cell(row, name) === undefined),
  );
  const lists = listsFrom(links.views, row).map(({ view, group }) => (
    <CombinedRows
      key={`${view.id} ${group}`}
      view={view}
      group={group}
      read={{ ...binding, catalogId: catalog, catalogSha256: sha256 }}
    />
  ));
  if (!open.length && lists.length && !links.incomplete && !unread)
    return <div className="follow">{lists}</div>;
  if (!open.length)
    return (
      <div className="follow">
        {lists}
        <p className="quiet">
          {links.incomplete
            ? 'Some catalogs did not answer, so there may be links this page can’t show.'
            : unread
              ? 'We couldn’t check every link, because some of this row’s values didn’t arrive.'
              : 'No stated link leads from this row to another dataset.'}
        </p>
      </div>
    );
  const first = found?.page?.records[0];
  return (
    <div className="follow">
      {lists}
      <h3>Find matching rows in other datasets</h3>
      <ul className="web-list" style={{ marginTop: 12 }}>
        {(all ? open : open.slice(0, room)).map((link) => (
          <li key={keyOf(link)}>
            <button
              type="button"
              className="link"
              aria-pressed={found?.link === link}
              onClick={() => void follow(link)}
            >
              {link.datasetTitle}
            </button>{' '}
            <span className="quiet small">
              same {link.sourceFields.map((name) => lower(columnWords(name))).join(' and ')}
            </span>
          </li>
        ))}
      </ul>
      {open.length > room && (
        <button
          type="button"
          className="link small"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? 'Show fewer' : `Show ${open.length - room} more`}
        </button>
      )}
      {links.incomplete && (
        <p className="note">Some catalogs did not answer, so there may be more.</p>
      )}
      <div role="status">
        {found?.state === 'looking' && <p>Looking in {found.link.datasetTitle}</p>}
        {found?.state === 'none' && (
          <p>{found.link.datasetTitle} was searched and has no matching row.</p>
        )}
        {found?.state === 'failed' && (
          <p>
            We couldn’t finish looking in {found.link.datasetTitle}. A match may still be there.
          </p>
        )}
        {found?.state === 'found' && (
          <p>
            <b>
              {found.page!.more
                ? `At least ${count(found.page!.records.length, 'matching row')}`
                : count(found.page!.indexed?.total ?? found.page!.records.length, 'matching row')}
            </b>{' '}
            in{' '}
            <a
              href={screenHref('dataset', {
                catalog: found.page!.catalogId,
                dataset: found.page!.binding.datasetId,
              })}
            >
              {found.link.datasetTitle}
            </a>
            {(found.page!.records.length > 1 || found.page!.more) && '. This is the first.'}
          </p>
        )}
      </div>
      {onward && (
        <p>
          <a className="link strong" href={onward}>
            Follow this row from dataset to dataset
          </a>
        </p>
      )}
      {first && (
        <Values
          row={first}
          columns={columnsIn(
            { columns: exactObjectEntries(first).map(([name]) => name) },
            found?.known ?? [],
          )}
        />
      )}
    </div>
  );
}
