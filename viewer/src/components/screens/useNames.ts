import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReadRequest, ReadResult } from '../../domain/types';
import { request } from '../../lib/client';
import {
  linksFor,
  lookupKey,
  readNames,
  recordHref,
  type Named,
  type NameLink,
} from '../../lib/screens/named';
import type { Row, RowColumn } from '../../lib/screens/rows';

type Known = Map<string, { name?: string } | null | 'failed'>;
export type NameOf = (row: Row, column: RowColumn) => Named | undefined;

/** The first link that found its row, or the first still to be tried. */
function linkOf(links: NameLink[], known: Known, column: string, row: Row) {
  for (const link of linksFor(links, column, row)) {
    if (!link.names.length || link.way === 'large') return { link };
    const found = known.get(lookupKey(row, link));
    if (found === undefined) return { link, waiting: true };
    if (found) return { link, found };
  }
  return undefined;
}

/** What the IDs in a few rows stand for, looked up after the rows are on screen so they never wait for it. */
export function useNames(
  read: ReadRequest,
  rows: Row[],
  columns: RowColumn[],
  on: boolean,
): { nameOf: NameOf; note?: string } {
  const [links, setLinks] = useState<NameLink[]>([]);
  const [known, setKnown] = useState<Known>(new Map());
  const asked = useRef(new Set<string>());
  const { catalogId, catalogSha256, datasetId, releaseId } = read;
  const some = on && rows.length > 0;
  useEffect(() => {
    if (!some) return;
    const abort = new AbortController();
    const query = new URLSearchParams({
      catalogId,
      catalogSha256,
      datasetId,
      ...(releaseId ? { releaseId } : {}),
    });
    /* Without the links the page still shows every ID, so there is nothing to tell the reader. */
    request<{ links: NameLink[] }>(`/api/names?${query}`, abort.signal).then(
      (answer) => setLinks(answer.links),
      () => undefined,
    );
    return () => abort.abort();
  }, [some, catalogId, catalogSha256, datasetId, releaseId]);

  const wanted = useMemo(() => {
    const lists = new Map<NameLink, Row[]>();
    for (const row of rows)
      for (const { name } of columns) {
        const next = linkOf(links, known, name, row);
        if (next?.waiting) lists.set(next.link, [...(lists.get(next.link) ?? []), row]);
      }
    return lists;
  }, [links, known, rows, columns]);
  useEffect(() => {
    if (!wanted.size) return;
    /* Someone moving along a chart passes many rows, so only the ones they stop at are looked up. */
    const pause = setTimeout(() => {
      for (const [link, all] of wanted) {
        const fresh = all.filter((row) => !asked.current.has(lookupKey(row, link)));
        if (!fresh.length) continue;
        for (const row of fresh) asked.current.add(lookupKey(row, link));
        readNames((body) => request<ReadResult>('/api/read', undefined, body), link, fresh).then(
          (names) => setKnown((now) => new Map([...now, ...names])),
          () =>
            setKnown(
              (now) =>
                new Map([...now, ...fresh.map((row) => [lookupKey(row, link), 'failed'] as const)]),
            ),
        );
      }
    }, 200);
    return () => clearTimeout(pause);
  }, [wanted]);

  const nameOf: NameOf = (row, column) => {
    const at = linkOf(links, known, column.name, row);
    /* Without a look-up nobody knows the row is there, or that the code means the same thing in both tables. */
    if (!at || at.waiting || at.found === 'failed' || at.link.way === 'large') return undefined;
    if (!at.link.names.length) return undefined;
    const text = typeof at.found === 'object' ? at.found.name : undefined;
    return { ...(text ? { text } : {}), href: recordHref(row, at.link), title: at.link.title };
  };
  const missed = (test: (at: NonNullable<ReturnType<typeof linkOf>>) => boolean) =>
    columns.filter((column) =>
      rows.some((row) => {
        const at = linkOf(links, known, column.name, row);
        return at && test(at);
      }),
    );
  const listed = (list: RowColumn[]) => list.map(({ label }) => `“${label}”`).join(' and ');
  const large = missed((at) => at.link.way === 'large' && at.link.names.length > 0);
  const failed = missed((at) => at.found === 'failed');
  const note = [
    large.length &&
      `${listed(large)} ${large.length === 1 ? 'shows its' : 'show their'} IDs, because the table with the names is too large to search quickly.`,
    failed.length &&
      `We couldn’t look up the names for ${listed(failed)} just now, so the IDs are shown.`,
  ]
    .filter(Boolean)
    .join(' ');
  return { nameOf, ...(note ? { note } : {}) };
}
