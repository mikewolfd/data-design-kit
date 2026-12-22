import { useEffect, useRef, useState } from 'react';
import type { QueryRequest, QueryResult, SqlRequest } from '../../domain/types';
import { request, RequestError } from '../../lib/client';
import { columnWords } from '../../lib/screens/names';
import type { Row, RowColumn } from '../../lib/screens/rows';

export type Asking =
  { url: '/api/query'; body: QueryRequest } | { url: '/api/sql'; body: SqlRequest };
export type Answered =
  | { state: 'waiting' }
  | { state: 'looking' }
  | { state: 'found'; rows: Row[]; columns: RowColumn[]; more: boolean | undefined; total?: number }
  /** `known` is false when the question may still have an answer that never arrived. */
  | { state: 'failed'; known: boolean; says: string };

/** Long text can make a hundred rows too much for one reply, so fewer are asked for until they fit. */
async function fitting(
  url: string,
  body: QueryRequest | SqlRequest,
  signal: AbortSignal,
): Promise<QueryResult> {
  try {
    return await request<QueryResult>(url, signal, body);
  } catch (error) {
    const limit = Math.floor((body.limit ?? 0) / 5);
    if (!(error instanceof RequestError) || error.code !== 'result_budget' || limit < 1)
      throw error;
    return fitting(url, { ...body, limit }, signal);
  }
}

/** Asks one question at a time. Only the answer to the newest one is ever shown. */
export function useAnswer() {
  const [answer, setAnswer] = useState<Answered>({ state: 'waiting' });
  const turn = useRef<AbortController | null>(null);
  useEffect(() => () => turn.current?.abort(), []);
  const stop = () => {
    turn.current?.abort();
    setAnswer({ state: 'waiting' });
  };
  const ask = async ({ url, body }: Asking) => {
    turn.current?.abort();
    const abort = new AbortController();
    turn.current = abort;
    setAnswer({ state: 'looking' });
    try {
      const result = await fitting(url, body, abort.signal);
      if (abort.signal.aborted) return;
      if (result.status !== 'ok')
        setAnswer({
          state: 'failed',
          known: result.status === 'refused',
          says: result.reason ?? '',
        });
      else
        setAnswer({
          state: 'found',
          rows: result.rows,
          columns: result.columns.map((name) => ({ name, label: columnWords(name), type: '' })),
          more:
            result.hasMore ??
            (result.total === undefined ? undefined : result.total > result.rows.length),
          ...(result.total === undefined ? {} : { total: result.total }),
        });
    } catch (error) {
      if (abort.signal.aborted) return;
      setAnswer({
        state: 'failed',
        known: error instanceof RequestError && error.status < 500,
        says: error instanceof RequestError ? error.technicalMessage : '',
      });
    }
  };
  return { answer, ask, stop };
}
