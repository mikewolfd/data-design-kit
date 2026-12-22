import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadRequest, ReadResult } from '../../domain/types';
import { request } from '../../lib/client';
import { columnsIn, moreAfter, readRows, type Label } from '../../lib/screens/read';
import type { Row, RowColumn } from '../../lib/screens/rows';

type Loaded = {
  rows: Row[];
  columns: RowColumn[];
  total?: number;
  next?: string;
  more: boolean;
  limit: number;
  page: { request: ReadRequest; result: ReadResult };
};
export type RowsState = { loaded?: Loaded; busy: boolean; failed: boolean };

/** Rows from one table, a page at a time. Only the answer to the newest question is ever shown. */
export function useRows(read: ReadRequest, known: Label[], wait = false) {
  const [state, setState] = useState<RowsState>({ busy: !wait, failed: false });
  const turn = useRef<AbortController | null>(null);

  const load = useCallback(
    async (wanted: ReadRequest, onto?: Loaded) => {
      turn.current?.abort();
      const abort = new AbortController();
      turn.current = abort;
      setState({ busy: true, failed: false, ...(onto ? { loaded: onto } : {}) });
      try {
        const asked = { ...wanted, ...(onto?.next ? { cursor: onto.next } : {}) };
        const { result, limit } = await readRows(
          (body) => request<ReadResult>('/api/read', abort.signal, body),
          asked,
          onto?.limit,
        );
        if (abort.signal.aborted) return;
        setState({
          busy: false,
          failed: false,
          loaded: {
            rows: [...(onto?.rows ?? []), ...result.rows],
            columns: onto?.columns ?? columnsIn(result, known),
            limit,
            more: result.nextCursor ? true : onto ? false : moreAfter(result),
            ...(result.nextCursor ? { next: result.nextCursor } : {}),
            ...(result.total === undefined
              ? onto?.total === undefined
                ? {}
                : { total: onto.total }
              : { total: result.total }),
            page: { request: { ...asked, limit }, result },
          },
        });
      } catch {
        if (!abort.signal.aborted)
          setState({ busy: false, failed: true, ...(onto ? { loaded: onto } : {}) });
      }
    },
    [known],
  );

  useEffect(() => {
    if (!wait) void load(read);
    return () => turn.current?.abort();
    // The table a page is about never changes while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return { ...state, load };
}
