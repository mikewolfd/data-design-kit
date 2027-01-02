import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReadResult, RecordLink } from '../../domain/types';
import { whenClauses } from '../../domain/row-actions';
import { request } from '../../lib/client';
import { available, lookup, withNextMatches, type RecordPage } from '../../lib/record-navigation';
import {
  holds,
  listsFrom,
  sayRows,
  stopKey,
  theOne,
  trailHref,
  trailIn,
  whereOf,
  type Stop,
} from '../../lib/screens/follow';
import { datasetHref, screenHref } from '../../lib/screens/links';
import { columnWords, count, lower } from '../../lib/screens/names';
import { visit } from '../../lib/screens/place';
import { followTitle } from '../../lib/screens/titles';
import { columnsIn, openRows } from '../../lib/screens/read';
import type { RowSource } from '../../lib/screens/row-source';
import { cell, type Row, type RowColumn } from '../../lib/screens/rows';
import type { ViewOffer } from '../../lib/offers';
import { CombinedRows } from './CombinedRows';
import { GraphAnalyticsWorkbench } from './GraphAnalyticsWorkbench';
import { Values } from './OpenRow';
import { RowNeighborsPanel, RowResolveLookup } from './RowNeighborsPanel';
import { RowPathFinder } from './RowPathFinder';
import { nodeRefFromStop } from '../../lib/screens/row-paths';
import { sourceOf } from './rowSources';
import { useTitle } from './useTitle';

type Links = {
  links: RecordLink[];
  incomplete: boolean;
  /** Lists of records from two catalogs, which this row starts. */
  views?: ViewOffer[];
  /** Links left out because the values they match on could not be read. */
  unread?: string[];
};
type Opened = {
  source: RowSource;
  row?: Row;
  columns: RowColumn[];
  many: boolean;
  stopped?: boolean;
};
type Search =
  | { state: 'waiting' | 'looking' | 'none' | 'failed' }
  | { state: 'found'; page: RecordPage; source: RowSource };

/** How many datasets are searched without being asked, and how many at once. */
const eager = 4;
const together = 2;
const page = 12;

/** The row a stop names. A row the reader just chose is already here and is not read again. */
async function openStop(stop: Stop, seen: Row | undefined, signal: AbortSignal): Promise<Opened> {
  const source = await sourceOf(stop.place);
  const label = (names: string[]) => columnsIn({ columns: names } as ReadResult, source.known);
  if (seen) return { source, row: seen, columns: label(Object.keys(seen)), many: false };
  if (!source.read || !source.structured) return { source, columns: [], many: false };
  const filters = Object.keys(stop.where).map((column) => ({
    column,
    op: 'eq' as const,
    value: cell(stop.where, column),
  }));
  const { result } = await openRows(
    (body) => request<ReadResult>('/api/read', signal, body),
    { ...source.read, filters },
    source,
  );
  const row = result.rows[0];
  return {
    source,
    ...(row ? { row } : {}),
    columns: columnsIn(result, source.known),
    many: result.rows.length > 1,
    ...(result.outcome === 'incomplete' ? { stopped: true } : {}),
  };
}

function Group({
  link,
  search,
  before,
  next,
  onOpen,
  onLook,
  onMore,
}: {
  link: RecordLink;
  search: Search;
  before: Stop | undefined;
  next: Stop | undefined;
  onOpen: (stop: Stop, row: Row) => void;
  onLook: () => void;
  onMore: () => Promise<void>;
}) {
  const [shown, setShown] = useState(page);
  const [busy, setBusy] = useState<'busy' | 'failed'>();
  const by = link.sourceFields.map((name) => lower(columnWords(name))).join(' and ');
  const found = search.state === 'found' ? search : undefined;
  const said = useMemo(() => {
    if (!found) return [];
    const names = [...new Set(found.page.records.flatMap((row) => Object.keys(row)))];
    return sayRows(
      found.page.records,
      columnsIn({ columns: names } as ReadResult, found.source.known),
      link.targetFields,
    );
  }, [found, link]);
  if (!found)
    return (
      <section>
        <h3>{link.datasetTitle}</h3>
        <div className="pane-says" role="status">
          {search.state === 'none' && <p>Searched. No row has the same {by}.</p>}
          {search.state === 'looking' && <p>Looking for the same {by}</p>}
          {search.state === 'failed' && (
            <p>
              We couldn’t finish looking. A match may still be there.{' '}
              <button type="button" className="link strong" onClick={onLook}>
                Try again
              </button>
            </p>
          )}
          {search.state === 'waiting' && (
            <button type="button" className="link strong" onClick={onLook}>
              Look for the same {by}
            </button>
          )}
        </div>
      </section>
    );
  const { records, more, indexed } = found.page;
  /* The one row this list holds is the row the reader just came from. */
  if (
    before &&
    records.length === 1 &&
    !more &&
    found.source.place.dataset === before.place.dataset &&
    found.source.place.catalog === before.place.catalog &&
    holds(records[0]!, before.where)
  )
    return null;
  const total = indexed?.total ?? records.length;
  const left = records.length - shown;
  const grow = async () => {
    if (left > 0) return setShown(shown + page);
    setBusy('busy');
    try {
      await onMore();
      setShown(shown + page);
      setBusy(undefined);
    } catch {
      setBusy('failed');
    }
  };
  const nextKey = next && stopKey(next);
  const from =
    before?.place.dataset === found.source.place.dataset &&
    before.place.catalog === found.source.place.catalog &&
    !more
      ? theOne(records, before.where)
      : undefined;
  return (
    <section>
      <h3>
        {more ? `More than ${records.length} rows` : count(total, 'row')} in {link.datasetTitle}
      </h3>
      <p className="pane-by">Same {by}</p>
      <ul>
        {records.slice(0, shown).map((row, at) => {
          const where = whereOf(row, found.source.keys);
          const { binding } = link;
          const stop: Stop | undefined = where && {
            place: {
              catalog: link.targetCatalogId,
              dataset: found.source.place.dataset,
              version: binding.versionId,
              resource: binding.representationId,
              ...(binding.releaseId ? { release: binding.releaseId } : {}),
            },
            where,
          };
          const same = from === row;
          return (
            <li key={at}>
              <button
                type="button"
                disabled={!stop}
                aria-pressed={Boolean(stop && nextKey === stopKey(stop))}
                onClick={() => stop && onOpen(stop, row)}
              >
                <b>{said[at]?.title}</b>
                <span>{same ? 'The row you came from' : said[at]?.says}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {(left > 0 || more) && (
        <p className="pane-says">
          <button
            type="button"
            className="link strong"
            disabled={busy === 'busy'}
            onClick={() => void grow()}
          >
            {left > 0 ? `Show ${Math.min(page, left)} more` : 'Look for more'}
          </button>
          {busy === 'failed' && <span role="alert"> The next rows didn’t arrive.</span>}
        </p>
      )}
      {!more && indexed && indexed.total > records.length && left <= 0 && (
        <p className="pane-says">
          These are the first {records.length}.{' '}
          <a
            href={screenHref('table', {
              catalog: link.targetCatalogId,
              dataset: found.source.place.dataset,
            })}
          >
            Filter the table to see the rest
          </a>
        </p>
      )}
    </section>
  );
}

function Pane({
  stop,
  seen,
  before,
  next,
  onOpen,
  onBack,
  onNamed,
  focus,
}: {
  stop: Stop;
  seen: Row | undefined;
  before: Stop | undefined;
  next: Stop | undefined;
  onOpen: (stop: Stop, row: Row) => void;
  onBack: () => void;
  onNamed: (name: { title: string; source: RowSource }) => void;
  focus: boolean;
}) {
  const [opened, setOpened] = useState<Opened | 'failed'>();
  const [links, setLinks] = useState<Links | 'failed'>();
  /* The values each link matches on. A wide table opens without some of its columns, so they are read apart. */
  const [matching, setMatching] = useState<Row>();
  const [found, setFound] = useState<Record<number, Search>>({});
  const [turn, setTurn] = useState(0);
  const life = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const abort = new AbortController();
    life.current = abort;
    setOpened(undefined);
    setLinks(undefined);
    setFound({});
    setMatching(undefined);
    void (async () => {
      let open: Opened;
      try {
        open = await openStop(stop, seen, abort.signal);
      } catch {
        if (!abort.signal.aborted) setOpened('failed');
        return;
      }
      if (abort.signal.aborted) return;
      setOpened(open);
      const { source, row } = open;
      if (!row || !source.follows || !source.read)
        return setLinks({ links: [], incomplete: false });
      const { read } = source;
      try {
        const answer = await request<Links>(
          `/api/relationships?${new URLSearchParams({
            catalogId: read.catalogId,
            catalogSha256: read.catalogSha256,
            datasetId: read.datasetId,
            ...(read.releaseId ? { releaseId: read.releaseId } : {}),
          })}`,
          abort.signal,
        );
        const known = new Set(source.known.map((column) => column.name));
        const absent = [
          ...new Set(
            answer.links.flatMap((link) => [
              ...link.sourceFields,
              ...whenClauses(link.when).map((clause) => clause.field),
            ]),
          ),
        ].filter((name) => known.has(name) && cell(row, name) === undefined);
        let matching = row;
        let unread = new Set(absent);
        if (absent.length && source.structured && !open.many) {
          const result = await request<ReadResult>('/api/read', abort.signal, {
            ...read,
            columns: absent.slice(0, 100),
            filters: Object.keys(stop.where).map((column) => ({
              column,
              op: 'eq',
              value: cell(stop.where, column),
            })),
            limit: 1,
          }).catch(() => undefined);
          const more = result?.rows?.[0];
          if (more) {
            matching = { ...row, ...more } as Row;
            unread = new Set(absent.filter((name) => cell(more, name) === undefined));
          }
        }
        if (abort.signal.aborted) return;
        setMatching(matching);
        setLinks({
          ...answer,
          links: answer.links.filter((link) => available(matching, link)),
          unread: [
            ...new Set(
              answer.links
                .filter(
                  (link) =>
                    !available(matching, link) &&
                    [
                      ...link.sourceFields,
                      ...whenClauses(link.when).map(({ field }) => field),
                    ].some((name) => unread.has(name)),
                )
                .map((link) => link.datasetTitle),
            ),
          ],
        });
      } catch {
        if (!abort.signal.aborted) setLinks('failed');
      }
    })();
    return () => abort.abort();
    // A pane is made anew for each stop, so only trying again starts it over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn]);

  const ready = opened && opened !== 'failed' ? opened : undefined;
  const look = async (at: number) => {
    if (!links || links === 'failed' || !ready?.source.read || !matching) return;
    const { signal } = life.current!;
    const link = links.links[at]!;
    const set = (search: Search) =>
      !signal.aborted && setFound((now) => ({ ...now, [at]: search }));
    set({ state: 'looking' });
    const { read, title } = ready.source;
    try {
      const { datasetId, versionId, representationId, releaseId } = read;
      const page = await lookup(
        {
          catalogId: read.catalogId,
          catalogSha256: read.catalogSha256,
          title,
          binding: {
            datasetId,
            versionId,
            representationId,
            ...(releaseId ? { releaseId } : {}),
          },
          records: [matching],
          index: 0,
        },
        link,
        signal,
      );
      if (!page) return void set({ state: 'none' });
      const source = await sourceOf({
        catalog: link.targetCatalogId,
        dataset: link.binding.datasetId,
      });
      set({ state: 'found', page, source });
    } catch {
      set({ state: 'failed' });
    }
  };
  useEffect(() => {
    if (!links || links === 'failed') return;
    let at = 0;
    const work = async () => {
      while (at < Math.min(eager, links.links.length)) await look(at++);
    };
    for (let n = 0; n < together; n += 1) void work();
    // Each set of links is looked through once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [links]);

  const name = useMemo(() => {
    if (!ready?.row) return undefined;
    return sayRows([ready.row], ready.columns, [])[0];
  }, [ready]);
  useEffect(() => {
    if (ready) onNamed({ title: name?.title ?? '', source: ready.source });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, name]);
  useEffect(() => {
    if (focus) heading.current?.focus();
  }, [focus]);

  const row = ready?.row;
  const read = ready?.source.read;
  const lists =
    row && read && links && links !== 'failed'
      ? listsFrom(links.views, row).map((list) => ({ ...list, read }))
      : [];
  const title =
    name?.title ??
    (opened === 'failed'
      ? 'This row didn’t open'
      : ready
        ? ready.source.read && ready.source.structured
          ? 'No row matches this link'
          : 'This row can’t be opened here'
        : 'Opening the row');
  return (
    <li className={next ? 'pane past' : 'pane'}>
      <div className="pane-head">
        <p className="small">{ready?.source.title ?? ' '}</p>
        <h2 tabIndex={-1} ref={heading}>
          {title}
        </h2>
        {name?.says && <p className="small">{name.says}</p>}
        {next && (
          <button type="button" className="link phone" onClick={onBack}>
            Back to this
          </button>
        )}
      </div>
      <div
        className="pane-list"
        tabIndex={0}
        role="region"
        aria-label={`What ${title.slice(0, 80)} leads to`}
      >
        {opened === 'failed' && (
          <p className="pane-none" role="alert">
            It may still be there.{' '}
            <button type="button" className="link strong" onClick={() => setTurn(turn + 1)}>
              Try again
            </button>
          </p>
        )}
        {ready && !row && (
          <p className="pane-none">
            {ready.source.read
              ? ready.source.structured
                ? `${ready.source.title} was searched and has no row with these values. It may have been removed since the link was made.`
                : 'This site can’t look up a single row in this data.'
              : ready.source.noRows}{' '}
            <a href={screenHref(ready.source.read ? 'table' : 'dataset', ready.source.place)}>
              {ready.source.read ? 'Browse its rows' : 'See what is known about it'}
            </a>
          </p>
        )}
        {ready?.many && (
          <p className="pane-says">
            More than one row fits this link, because the publisher states no key for them. This is
            the first.
          </p>
        )}
        {ready?.stopped && !ready.many && (
          <p className="pane-says">
            We couldn’t look through the whole table in time, so more rows may fit this link.
          </p>
        )}
        {row && ready && (
          <details className="more pane-row">
            <summary>Read the whole row</summary>
            <Values row={row} columns={ready.columns} />
          </details>
        )}
        {row && !links && (
          <p className="pane-says" role="status">
            Looking for tables this row leads to
          </p>
        )}
        {links === 'failed' && (
          <p className="pane-none" role="alert">
            We couldn’t find out what this row leads to.{' '}
            <button type="button" className="link strong" onClick={() => setTurn(turn + 1)}>
              Try again
            </button>
          </p>
        )}
        {row && links && links !== 'failed' && (
          <>
            {links.links.map((link, at) => (
              <Group
                key={at}
                link={link}
                search={found[at] ?? { state: at < eager ? 'looking' : 'waiting' }}
                before={before}
                next={next}
                onOpen={onOpen}
                onLook={() => void look(at)}
                onMore={async () => {
                  const now = found[at];
                  if (now?.state !== 'found') return;
                  const grown = await withNextMatches(now.page, life.current!.signal);
                  setFound((all) => ({ ...all, [at]: { ...now, page: grown } }));
                }}
              />
            ))}
            {lists.map(({ view, group, read }) => (
              <CombinedRows key={view.id} view={view} group={group} read={read} />
            ))}
            {!links.links.length && !lists.length && !links.incomplete && !links.unread?.length && (
              <p className="pane-none">
                No stated link leads on from this row. That doesn’t mean nothing else mentions it.
              </p>
            )}
            {Boolean(links.unread?.length) && (
              <p className="pane-none">
                We couldn’t check {links.unread!.slice(0, 3).join(', ')}
                {links.unread!.length > 3 ? ` and ${links.unread!.length - 3} more` : ''}, because
                the values this row is matched on didn’t arrive.
              </p>
            )}
            {links.incomplete && (
              <p className="pane-none">Some catalogs did not answer, so there may be more.</p>
            )}
          </>
        )}
      </div>
    </li>
  );
}

const pathTo = (trail: Stop[], at: number) =>
  trail
    .slice(0, at + 1)
    .map(stopKey)
    .join();

/** Start from one row. Choose a row it leads to and that one opens beside it, until the links run out. */
export function Follow() {
  const [trail, setTrail] = useState<Stop[]>();
  /** What each open row is called, by its place in the trail. */
  const [names, setNames] = useState<Record<string, { title: string; source: RowSource }>>({});
  const [moved, setMoved] = useState(0);
  const seen = useRef(new Map<string, Row>());
  const lane = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const open = () => {
      setMoved(0);
      setTrail(trailIn(new URLSearchParams(location.search)));
    };
    open();
    addEventListener('popstate', open);
    return () => removeEventListener('popstate', open);
  }, []);
  useEffect(() => {
    if (moved) lane.current?.scrollTo({ left: lane.current.scrollWidth });
  }, [moved, trail]);
  const go = (next: Stop[]) => {
    visit(trailHref(next));
    setMoved(moved + 1);
    setTrail(next);
  };
  const paths = (trail ?? []).map((_, at) => pathTo(trail!, at));
  const top = names[paths[0] ?? ''];
  const last = names[paths.at(-1) ?? ''];
  useTitle(last && followTitle(last.source.title, last.title));
  if (!trail) return <h1 className="long">Opening the row</h1>;
  if (!trail.length)
    return (
      <>
        <h1 className="long">This link doesn’t name a row</h1>
        <p className="lead" style={{ margin: '12px 0 28px' }}>
          Part of it may be missing. Open a table and choose a row to follow.
        </p>
        <a className="main" href="/find">
          Find data
        </a>
      </>
    );
  const closed = top?.source.closed ?? [];
  return (
    <>
      <h1 className="long" style={{ fontSize: 'var(--size-title)' }}>
        {top?.title || 'Follow a row'}
      </h1>
      <p className="lead" style={{ margin: '12px 0 28px', maxWidth: '60ch' }}>
        {top && (
          <>
            One row of <a href={screenHref('dataset', top.source.place)}>{top.source.title}</a>
            .{' '}
          </>
        )}
        Choose a row below to see what it leads to.
      </p>
      <ol className="lane" ref={lane} aria-label="The path you are following">
        {trail.map((stop, at) => {
          const key = paths[at]!;
          return (
            <Pane
              key={key}
              stop={stop}
              seen={seen.current.get(stopKey(stop))}
              before={trail[at - 1]}
              next={trail[at + 1]}
              focus={moved > 0 && at === trail.length - 1}
              onBack={() => go(trail.slice(0, at + 1))}
              onNamed={(name) => setNames((now) => ({ ...now, [key]: name }))}
              onOpen={(next, row) => {
                seen.current.set(stopKey(next), row);
                go([...trail.slice(0, at + 1), next]);
              }}
            />
          );
        })}
        {trail.length === 1 && (
          <li className="pane-next wide" aria-hidden="true">
            The row you choose opens here, beside this one.
          </li>
        )}
      </ol>
      {top?.source.graph && trail[0] && (
        <RowNeighborsPanel
          key={JSON.stringify(['neighbors', paths[0], top.source.graph.catalogSha256])}
          catalog={top.source.place.catalog}
          startStop={trail[0]}
          startKeys={top.source.keys}
          graph={top.source.graph}
          onFollowTrail={(stops) => {
            go(stops);
            lane.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}
      {top?.source.graph && trail[0] && (
        <RowPathFinder
          key={JSON.stringify([paths[0], top.source.graph.catalogSha256])}
          catalog={top.source.place.catalog}
          startStop={trail[0]}
          startTitle={top.title || 'This row'}
          startDatasetTitle={top.source.title}
          startKeys={top.source.keys}
          graph={top.source.graph}
          onFollowTrail={(stops) => {
            go(stops);
            lane.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}
      {top?.source.graph &&
        trail[0] &&
        (() => {
          const seedNode = nodeRefFromStop(trail[0], top.source.keys);
          return (
            <details className="more" style={{ marginTop: 24 }}>
              <summary>
                Advanced graph analytics workbench (RPQ, macro atlas, Hodge cut, audit)
              </summary>
              <GraphAnalyticsWorkbench
                catalogId={top.source.place.catalog}
                {...(top.source.graph.catalogSha256
                  ? { catalogSha256: top.source.graph.catalogSha256 }
                  : {})}
                {...(seedNode ? { seedNodeRefs: [seedNode] } : {})}
              />
            </details>
          );
        })()}
      {top?.source.exactKey && (
        <RowResolveLookup
          key={JSON.stringify(['resolve', top.source.place.catalog])}
          catalog={top.source.place.catalog}
          exactKey={top.source.exactKey}
        />
      )}
      {closed.length > 0 && (
        <section className="section">
          <div className="head">
            <h2>{count(closed.length, 'more table')} may mention this</h2>
          </div>
          <p className="read" style={{ marginBottom: 20 }}>
            {closed.length === 1 ? 'It is' : 'They are'} linked to this data, but this site can’t
            read {closed.length === 1 ? 'its' : 'their'} rows, so we don’t know.
          </p>
          <ul className="web-list">
            {closed.map((item) => (
              <li key={item.key}>
                <a href={datasetHref(item.key)}>{item.title}</a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
