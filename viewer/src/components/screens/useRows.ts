import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadRequest, ReadResult } from '../../domain/types';
import { request } from '../../lib/client';
import {
  columnsIn,
  endOf,
  isRefused,
  isPageTooLarge,
  isTooLarge,
  newestFirst,
  openNewest,
  openRows,
  reopenRows,
  type Table,
} from '../../lib/screens/read';
import { type End, type Row, type RowColumn } from '../../lib/screens/rows';

export type Loaded = {
  /** The question these rows answer. More of them come only from asking the same one. */
  request: ReadRequest;
  /** The date they are sorted by, newest first. */
  newest?: RowColumn;
  /** A date they could be sorted by, if the reader asks. */
  later?: RowColumn;
  rows: Row[];
  /** The columns these rows were opened with, in the order they arrived. */
  columns: RowColumn[];
  /** The columns the reader was asked for, when it was not asked for all of them. */
  asked?: string[];
  /** Columns whose values are too large to show here. */
  large: string[];
  total?: number;
  /** Where the next page starts. A cursor stops working once more columns are added, so a count takes over. */
  next?: { cursor: string } | { offset: number };
  end: End;
  /** The reader found these rows, then ran out of time before it had read every file. */
  stopped?: boolean;
  limit: number;
  /** The order the reader says these rows are in. */
  order?: ReadResult['rowOrder'];
};
/** `refused` means the reader turned the question down, so it looked at nothing. */
type Failure = 'large' | 'refused' | 'other';
export type RowsState = { loaded?: Loaded; busy: boolean; failed?: Failure };

/** Rows from one table, a page at a time. Only the answer to the newest question is ever shown. */
export function useRows(
  read: ReadRequest,
  table: Table,
  /** Whether the page should open in the source's own order, even where the newest rows could come first, or the date it must be sorted by. */
  filed: () => boolean | RowColumn,
) {
  const [state, setState] = useState<RowsState>({ busy: true });
  const turn = useRef<AbortController | null>(null);
  /** The columns the page last opened, so another question about the same table doesn't choose them again. */
  const kept = useRef<{ asked: string[]; large: string[] } | undefined>(undefined);

  const begin = () => {
    turn.current?.abort();
    const abort = new AbortController();
    turn.current = abort;
    const ask = (body: ReadRequest) => request<ReadResult>('/api/read', abort.signal, body);
    return { signal: abort.signal, ask };
  };

  const load = useCallback(
    async (
      wanted: ReadRequest,
      onto?: Loaded,
      also?: string,
      inOrder: boolean | RowColumn = false,
    ) => {
      const { signal, ask } = begin();
      setState({ busy: true, ...(onto ? { loaded: onto } : {}) });
      try {
        const opened =
          onto || inOrder === true || wanted.filters
            ? await openRows(
                ask,
                { ...wanted, ...onto?.next },
                table,
                onto && {
                  ...(onto.asked ? { asked: onto.asked } : {}),
                  limit: onto.limit,
                  rows: onto.rows.length,
                  ...(onto.order ? { order: onto.order } : {}),
                },
                {
                  ...(kept.current ? { before: kept.current.asked } : {}),
                  ...(also ? { also } : {}),
                },
              )
            : await openNewest(ask, wanted, table, {
                ...(kept.current ? { before: kept.current.asked } : {}),
                ...(inOrder ? { wanted: inOrder } : {}),
              });
        const { result, limit, asked, large } = opened;
        const newest = onto?.newest ?? opened.newest;
        if (signal.aborted) return;
        const known = onto?.large ?? kept.current?.large ?? [];
        const tooLarge = [
          ...new Set([...known.filter((name) => onto || !asked?.includes(name)), ...large]),
        ];
        if (asked) kept.current = { asked, large: tooLarge };
        /* A column that turns out too large on a later page leaves the earlier rows too, so no row looks as if it lacked a value. */
        const arrived = new Set(result.columns);
        const columns = onto
          ? onto.columns.filter((column) => arrived.has(column.name) || !asked)
          : columnsIn(result, table.known);
        const total = result.total ?? onto?.total;
        setState({
          busy: false,
          loaded: {
            request: newest && !onto ? newestFirst(wanted, newest.name) : wanted,
            ...(newest ? { newest } : {}),
            ...((onto ?? opened).later ? { later: (onto ?? opened).later! } : {}),
            rows: [...(onto?.rows ?? []), ...result.rows],
            columns,
            ...(asked ? { asked } : {}),
            large: tooLarge,
            limit,
            ...(result.rowOrder ? { order: result.rowOrder } : {}),
            end: endOf(result, onto?.rows.length),
            ...(result.outcome === 'incomplete' ? { stopped: true } : {}),
            ...(result.nextCursor ? { next: { cursor: result.nextCursor } } : {}),
            ...(total === undefined ? {} : { total }),
          },
        });
      } catch (error) {
        if (!signal.aborted)
          setState({
            busy: false,
            failed: isTooLarge(error) ? 'large' : isRefused(error) ? 'refused' : 'other',
            ...(onto ? { loaded: onto } : {}),
          });
      }
    },
    [table],
  );

  /** Brings in columns that were not opened with the rows. Says whether they arrived. */
  const add = useCallback(
    async (onto: Loaded, names: string[]): Promise<boolean> => {
      const { signal, ask } = begin();
      setState({ busy: true, loaded: onto });
      try {
        const asked = [...(onto.asked ?? onto.columns.map((column) => column.name)), ...names];
        const { rows, limit } = await reopenRows(ask, onto.request, asked, onto.rows.length);
        if (signal.aborted) return true;
        kept.current = { asked, large: onto.large };
        const labels = new Map(table.known.map((column) => [column.name, column]));
        setState({
          busy: false,
          loaded: {
            ...onto,
            rows,
            limit,
            columns: [...onto.columns, ...names.flatMap((name) => labels.get(name) ?? [])],
            asked,
            ...(onto.next ? { next: { offset: onto.rows.length } } : {}),
          },
        });
        return true;
      } catch (error) {
        if (signal.aborted) return true;
        /* Only an answer too large to send is about the values. After anything else the column can be chosen again. */
        const large = isPageTooLarge(error) && names.length === 1 ? names : [];
        setState({ busy: false, loaded: { ...onto, large: [...onto.large, ...large] } });
        return false;
      }
    },
    [table],
  );

  useEffect(() => {
    void load(read, undefined, undefined, filed());
    return () => turn.current?.abort();
    // The table a page is about never changes while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return { ...state, load, add };
}
