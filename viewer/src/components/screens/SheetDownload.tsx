import { useEffect, useRef, useState } from 'react';
import type { SqlRequest } from '../../domain/types';
import { request, RequestError } from '../../lib/client';
import type { Sheet } from '../../lib/engine';
import type { OpenTable } from '../../lib/engine/sql';
import { count, sizeWords } from '../../lib/screens/names';
import { firstPart, mostSheetRows, saveFile, sheetFile } from '../../lib/screens/sheet';
import { currentPageContext, trackAction, trackDataPerf } from '../../lib/telemetry';
import type { WholeFile } from '../../lib/screens/use';
import { FullFile } from './FullFile';
import { firstMost, lastMost } from './useAnswer';

export type SheetSource = {
  body: Omit<SqlRequest, 'sql'>;
  sql: () => Promise<string>;
};
type Props = {
  source: SheetSource;
  /** What the rows are, to follow “Download”. */
  says: string;
  /** The table or question the file is named after, and what narrows it. */
  name: string;
  filter?: string[];
  /** Set when only the first rows fit one sheet, and the button already says so. */
  first?: boolean;
  /** Where the publisher keeps all of the data. */
  file?: WholeFile | undefined;
};
type State =
  | { at: 'start' }
  | { at: 'asking'; bytes?: number }
  | { at: 'working'; read: number; rows: number }
  | { at: 'part'; sheet: Sheet; why: NonNullable<Sheet['why']> }
  | { at: 'saved'; rows: number; why?: Sheet['why'] }
  | { at: 'failed'; why: 'size' | 'time' | 'other' };

/** Every row of a table or an answer as one CSV file, made in this browser. A file with rows missing is never saved as if it were whole. */
export function SheetDownload({ source, says, name, filter = [], first, file }: Props) {
  const [state, setState] = useState<State>({ at: 'start' });
  const turn = useRef<AbortController | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => () => turn.current?.abort(), []);
  /* The button that was pressed is gone by now, so the keyboard goes to what took its place. */
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    box.current?.focus();
  }, [state.at]);

  const save = (sheet: Sheet) => {
    saveFile(
      sheetFile(name, { filter, ...(sheet.why ? { part: firstPart(sheet.rows) } : {}) }),
      sheet.file,
    );
    const ctx = currentPageContext();
    trackAction({
      surface: 'export',
      routeTemplate: ctx.routeTemplate,
      itemId: ctx.itemId || name,
      actionName: 'export_csv',
      status: sheet.why ? 'partial' : 'ok',
      resultCount: sheet.rows,
      bytes: sheet.file.size,
    });
    setState({ at: 'saved', rows: sheet.rows, ...(sheet.why ? { why: sheet.why } : {}) });
  };
  const start = async (agreed: boolean) => {
    turn.current?.abort();
    const abort = new AbortController();
    turn.current = abort;
    const { signal } = abort;
    pressed.current = true;
    setState({ at: 'working', read: 0, rows: 0 });
    let stopped: typeof import('../../lib/engine').Stopped | undefined;
    let engineStart: number | undefined;
    let read = 0;
    try {
      const { tables } = await request<{ tables: OpenTable[] }>('/api/files', signal, source.body);
      const sizes = tables.map(({ bytes }) => bytes);
      const bytes = sizes.every((size) => size !== undefined)
        ? sizes.reduce((sum, size) => sum + size, 0)
        : undefined;
      if (!agreed && (bytes === undefined || bytes > firstMost)) {
        pressed.current = true;
        setState({ at: 'asking', ...(bytes === undefined ? {} : { bytes }) });
        return;
      }
      engineStart = performance.now();
      const [{ makeSheet, Stopped }, sql] = await Promise.all([
        import('../../lib/engine'),
        source.sql(),
      ]);
      stopped = Stopped;
      let rows = 0;
      let told = 0;
      /* News arrives hundreds of times a second, faster than anyone reads. */
      const tell = () => {
        if (signal.aborted || Date.now() - told < 250) return;
        told = Date.now();
        setState({ at: 'working', read, rows });
      };
      const sheet = await makeSheet({
        tables,
        sql,
        limit: mostSheetRows,
        most: lastMost,
        signal,
        onRead: (now) => {
          read = now;
          tell();
        },
        onRows: (now) => {
          rows = now;
          tell();
        },
      });
      if (signal.aborted) return;
      const ctx = currentPageContext();
      trackDataPerf({
        surface: 'export',
        routeTemplate: ctx.routeTemplate,
        itemId: ctx.itemId || name,
        enginePath: 'duckdb-wasm',
        status: sheet.why ? 'degraded' : sheet.rows === 0 ? 'zero' : 'ok',
        latencyMs: performance.now() - engineStart,
        resultCount: sheet.rows,
        bytes: sheet.file.size || read,
      });
      pressed.current = true;
      if (sheet.why && !(first && sheet.why === 'rows'))
        setState({ at: 'part', sheet, why: sheet.why });
      else save(sheet);
    } catch (error) {
      if (signal.aborted) return;
      if (engineStart !== undefined) {
        const ctx = currentPageContext();
        trackDataPerf({
          surface: 'export',
          routeTemplate: ctx.routeTemplate,
          itemId: ctx.itemId || name,
          enginePath: 'duckdb-wasm',
          status: stopped && error instanceof stopped ? 'degraded' : 'error',
          latencyMs: performance.now() - engineStart,
          bytes: read,
          ...(error instanceof RequestError ? { httpStatus: error.status } : {}),
        });
      }
      pressed.current = true;
      setState({
        at: 'failed',
        why: stopped && error instanceof stopped ? error.why : 'other',
      });
      if (!(error instanceof RequestError)) console.error(error);
    }
  };
  const again = () => {
    turn.current?.abort();
    pressed.current = true;
    setState({ at: 'start' });
  };
  const limits = `It stops at ${count(mostSheetRows, 'row')} or ${sizeWords(lastMost)}, and tells you if rows are left out.`;
  const full = file && (
    <p>
      <FullFile file={file} />
    </p>
  );
  const why = {
    rows: `There are more than ${count(mostSheetRows, 'row')}, about as many as one Excel sheet can hold`,
    size: `The rest is too much for a browser to download`,
    time: 'The rest took too long to read',
  };

  return (
    <div className="sheet" ref={box} tabIndex={-1}>
      {state.at === 'start' && (
        <button type="button" className="link strong" onClick={() => void start(false)}>
          Download {says} (CSV)
        </button>
      )}
      {state.at === 'asking' && (
        <>
          <p>
            <b>
              {state.bytes === undefined
                ? 'This could be a large download.'
                : `This table’s files are ${sizeWords(state.bytes)}.`}
            </b>{' '}
            Your browser may have to read all of them to make the spreadsheet, so use Wi-Fi on a
            phone. {limits}
          </p>
          {full}
          <div className="actions">
            <button type="button" className="main" onClick={() => void start(true)}>
              Make the spreadsheet
            </button>
            <button type="button" className="link strong" onClick={again}>
              Cancel
            </button>
          </div>
        </>
      )}
      {state.at === 'working' && (
        <>
          <p>
            Making the spreadsheet.{' '}
            {state.rows > 0
              ? `${count(state.rows, 'row')} so far`
              : state.read > 1_000_000 && `${sizeWords(state.read)} read so far`}
          </p>
          <button type="button" className="link strong" onClick={again}>
            Cancel
          </button>
        </>
      )}
      {state.at === 'part' && (
        <>
          <p>
            <b>This isn’t every row.</b> {why[state.why]}. You can save the first{' '}
            {count(state.sheet.rows, 'row')}, or narrow it down to get fewer.
          </p>
          {full}
          <div className="actions">
            <button type="button" className="main" onClick={() => save(state.sheet)}>
              Save the first {count(state.sheet.rows, 'row')}
            </button>
            <button type="button" className="link strong" onClick={again}>
              Cancel
            </button>
          </div>
        </>
      )}
      {state.at === 'saved' && (
        <>
          <p>
            {state.why ? (
              <>
                <b>Saved the first {count(state.rows, 'row')}.</b> There are more that aren’t in the
                file.
              </>
            ) : (
              <>
                <b>
                  Saved {state.rows === 1 ? 'the only row' : `all ${count(state.rows, 'row')}`}.
                </b>{' '}
                The file opens in Excel, Google Sheets or Numbers. Text that looks like a formula
                gets an apostrophe in front.
              </>
            )}
          </p>
          {state.why && full}
          <button type="button" className="link" onClick={again}>
            Download it again
          </button>
        </>
      )}
      {state.at === 'failed' && (
        <>
          <p>
            <b>The spreadsheet wasn’t made, so nothing was saved.</b>{' '}
            {state.why === 'size'
              ? `It needs more than ${sizeWords(lastMost)} of the publisher’s files, which is too much for a browser.`
              : state.why === 'time'
                ? 'It took more than 10 minutes.'
                : 'Your browser couldn’t read all of the publisher’s files.'}
          </p>
          {full}
          <button type="button" className="link strong" onClick={() => void start(true)}>
            Try again
          </button>
        </>
      )}
      <p className="sr" role="status">
        {state.at === 'working'
          ? 'Making the spreadsheet'
          : state.at === 'saved'
            ? 'The spreadsheet was saved'
            : state.at === 'part'
              ? 'The spreadsheet doesn’t have every row'
              : state.at === 'failed'
                ? 'The spreadsheet wasn’t made'
                : ''}
      </p>
    </div>
  );
}
