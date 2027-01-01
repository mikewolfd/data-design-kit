import { useEffect, useRef, useState } from 'react';
import type { QueryRequest, QueryResult, SqlRequest } from '../../domain/types';
import { request, RequestError } from '../../lib/client';
import { columnWords } from '../../lib/screens/names';
import type { Row, RowColumn } from '../../lib/screens/rows';
import type { OpenTable } from '../../lib/engine/sql';
import { currentPageContext, trackDataPerf } from '../../lib/telemetry';
import type { SheetSource } from './SheetDownload';

export type Asking =
  | { url: '/api/query'; body: QueryRequest }
  | { url: '/api/sql'; body: SqlRequest; patience?: number }
  /** Worked out in this browser. The SQL of a publisher's question still has to be fetched. */
  | { url: 'here'; body: Omit<SqlRequest, 'sql'>; sql: () => Promise<string>; most?: number };

/** What a question may download before the reader is asked, and after they say go on. */
export const firstMost = 50_000_000;
export const lastMost = 300_000_000;
export type Answered =
  | { state: 'waiting' }
  | { state: 'looking'; read?: number }
  /** Stopped before it had an answer, because it read too much or took too long. */
  | { state: 'stopped'; why: 'size' | 'time'; more: boolean }
  | {
      state: 'found';
      rows: Row[];
      columns: RowColumn[];
      more: boolean | undefined;
      total?: number;
      /** How to get every row, and what kind each column is, for an answer worked out here. */
      sheet?: { source: SheetSource; types: Record<string, string> };
    }
  /** `known` is false when the question may still have an answer that never arrived. */
  | { state: 'failed'; known: boolean; says: string };

/** Long text can make a hundred rows too much for one reply, so fewer are asked for until they fit. */
async function fitting(
  url: string,
  body: QueryRequest | SqlRequest,
  signal: AbortSignal,
  patience?: number,
): Promise<QueryResult> {
  try {
    return await request<QueryResult>(url, signal, body, undefined, patience);
  } catch (error) {
    const limit = Math.floor((body.limit ?? 0) / 5);
    if (!(error instanceof RequestError) || error.code !== 'result_budget' || limit < 1)
      throw error;
    return fitting(url, { ...body, limit }, signal, patience);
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
  const askHere = async (asking: Asking & { url: 'here' }, signal: AbortSignal) => {
    const startedAt = performance.now();
    const most = asking.most ?? firstMost;
    let lastRead = 0;
    const ctx = currentPageContext();
    const itemId = ctx.itemId || asking.body.catalogId;
    /* The engine is large, so it's fetched only by someone who asks it something. */
    const { Stopped, workOut } = await import('../../lib/engine');
    try {
      const [{ tables }, sql] = await Promise.all([
        request<{ tables: OpenTable[] }>('/api/files', signal, asking.body),
        asking.sql(),
      ]);
      const { rows, columns, types, more } = await workOut({
        tables,
        sql,
        limit: asking.body.limit ?? 100,
        most,
        signal,
        onRead: (read) => {
          lastRead = read;
          if (!signal.aborted) setAnswer({ state: 'looking', read });
        },
      });
      if (signal.aborted) return;
      trackDataPerf({
        surface: 'ask',
        routeTemplate: ctx.routeTemplate,
        itemId,
        enginePath: 'duckdb-wasm',
        status: rows.length === 0 ? 'zero' : 'ok',
        latencyMs: performance.now() - startedAt,
        resultCount: rows.length,
        bytes: lastRead,
      });
      setAnswer({
        state: 'found',
        rows,
        columns: columns.map((name) => ({ name, label: columnWords(name), type: '' })),
        more,
        ...(more ? {} : { total: rows.length }),
        sheet: {
          source: { body: asking.body, sql: asking.sql },
          types: Object.fromEntries(columns.map((name, at) => [name, types[at]!])),
        },
      });
    } catch (error) {
      if (signal.aborted) return;
      trackDataPerf({
        surface: 'ask',
        routeTemplate: ctx.routeTemplate,
        itemId,
        enginePath: 'duckdb-wasm',
        status: error instanceof Stopped ? 'degraded' : 'error',
        latencyMs: performance.now() - startedAt,
        bytes: lastRead,
        ...(error instanceof RequestError ? { httpStatus: error.status } : {}),
      });
      if (error instanceof Stopped)
        setAnswer({
          state: 'stopped',
          why: error.why,
          more: error.why === 'size' && most < lastMost,
        });
      else
        setAnswer({
          state: 'failed',
          known:
            /^(Error: )?(Parser|Binder|Catalog|Conversion|Permission|Invalid Input|Out of Range|Not implemented) Error/i.test(
              String(error),
            ),
          says: error instanceof RequestError ? error.technicalMessage : String(error),
        });
    }
  };
  const ask = async (asking: Asking) => {
    turn.current?.abort();
    const abort = new AbortController();
    turn.current = abort;
    setAnswer({ state: 'looking' });
    if (asking.url === 'here') return askHere(asking, abort.signal);
    const startedAt = performance.now();
    const { url, body } = asking;
    const enginePath = url === '/api/sql' ? 'ddk-sql' : 'ddk-query';
    const ctx = currentPageContext();
    const itemId =
      ctx.itemId ||
      ('recipeId' in body && body.recipeId ? `${body.catalogId}/${body.recipeId}` : body.catalogId);
    try {
      const result = await fitting(
        url,
        body,
        abort.signal,
        'patience' in asking ? asking.patience : undefined,
      );
      if (abort.signal.aborted) return;
      if (result.status !== 'ok') {
        trackDataPerf({
          surface: 'ask',
          routeTemplate: ctx.routeTemplate,
          itemId,
          enginePath,
          status: result.status === 'refused' ? 'error' : 'degraded',
          latencyMs: performance.now() - startedAt,
          resultCount: 0,
          httpStatus: 200,
        });
        setAnswer({
          state: 'failed',
          known: result.status === 'refused',
          says: result.reason ?? '',
        });
      } else {
        trackDataPerf({
          surface: 'ask',
          routeTemplate: ctx.routeTemplate,
          itemId,
          enginePath,
          status: result.rows.length === 0 ? 'zero' : 'ok',
          latencyMs: performance.now() - startedAt,
          resultCount: result.rows.length,
          httpStatus: 200,
        });
        setAnswer({
          state: 'found',
          rows: result.rows,
          columns: result.columns.map((name) => ({ name, label: columnWords(name), type: '' })),
          more:
            result.hasMore ??
            (result.total === undefined ? undefined : result.total > result.rows.length),
          ...(result.total === undefined ? {} : { total: result.total }),
        });
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      trackDataPerf({
        surface: 'ask',
        routeTemplate: ctx.routeTemplate,
        itemId,
        enginePath,
        status: 'error',
        latencyMs: performance.now() - startedAt,
        ...(error instanceof RequestError ? { httpStatus: error.status } : {}),
      });
      setAnswer({
        state: 'failed',
        known: error instanceof RequestError && error.status < 500,
        says: error instanceof RequestError ? error.technicalMessage : '',
      });
    }
  };
  return { answer, ask, stop };
}
