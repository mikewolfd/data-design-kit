import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { SideScroll } from '../../../style-guide/src/components/SideScroll';
import type { ExactValue, ReadRequest, ReadResult } from '../../domain/types';
import {
  firstPart,
  mostSheetRows,
  saveFile,
  sheetFile,
  sheetOf,
  tableSource,
  wholeWords,
} from '../../lib/screens/sheet';
import type { WholeFile } from '../../lib/screens/use';
import { FullFile } from './FullFile';
import {
  sampleOf,
  typedColumns,
  typedValue,
  kindNamed,
  kindOf,
  type Look,
} from '../../lib/screens/find';
import { markAsked } from '../../lib/screens/mark';
import { rowAsked, trailHref, whereOf } from '../../lib/screens/follow';
import type { Place } from '../../lib/screens/links';
import { columnWords, count } from '../../lib/screens/names';
import { request } from '../../lib/client';
import { shownCounts } from '../../lib/screens/counts';
import {
  beside,
  codeWords,
  largeWords,
  askInTurn,
  readWhole,
  type Label,
} from '../../lib/screens/read';
import {
  cell,
  filtersOf,
  lower,
  nameColumn,
  newestColumn,
  openingColumns,
  shownText,
  withoutHashes,
  type Filter,
  type Row,
  type RowColumn,
} from '../../lib/screens/rows';
import {
  kindOfOrder,
  nextOrder,
  orderAsked,
  orderWords,
  sortedRows,
  sortKey,
  writeOrder,
  type Order,
} from '../../lib/screens/sorting';
import { rowsTitle } from '../../lib/screens/titles';
import { CountNotes } from './CountNotes';
import { ColumnPicker, Remove, toggled } from './ColumnPicker';
import { FindValue } from './FindValue';
import { FollowRow } from './FollowRow';
import { OpenRow } from './OpenRow';
import { RowsTable } from './RowsTable';
import { SheetDownload } from './SheetDownload';
import { useRows } from './useRows';
import { useTitle } from './useTitle';

type Props = {
  read: ReadRequest;
  known: Label[];
  title: string;
  /** Where all of the data can be had, for rows too large to open here. */
  file?: WholeFile | undefined;
  /** Rows the publisher says the whole table has, when it says. */
  total?: string | undefined;
  /** Whether this browser can open the files itself, so it can make a spreadsheet of every row. */
  opens: boolean;
  structured: boolean;
  /** Small enough to open with its newest rows. */
  sortable: boolean;
  sortsFound: boolean;
  /** Small enough to sort all of it by any column. */
  sortsAll: boolean;
  /** The columns that name one row, and the page they are part of. */
  keys: string[];
  place: Place & { dataset: string };
  follows: boolean;
  /** Set when the page has already said that these rows are made up. */
  example?: boolean;
};
/**
 * A link to a row by its place holds only while the rows are in the order it was made in. It names the date they
 * were sorted by. With no order given, says whether a table may open newest first.
 */
function orderMatches(newest: string | undefined): boolean {
  const asked = new URLSearchParams(location.search);
  const made = asked.get('newest') ?? '';
  if (newest !== undefined) return made === newest;
  return !/^\d+$/.test(asked.get('row') ?? '') || made !== '';
}
type Picks = ReadonlyMap<string, string>;
const page = 20;

/* The width where the style guide starts to fold things for a phone. */
const phoneWidth = '(max-width: 820px)';
const isNarrow = () => matchMedia(phoneWidth).matches;
function onNarrow(changed: () => void) {
  const width = matchMedia(phoneWidth);
  width.addEventListener('change', changed);
  return () => width.removeEventListener('change', changed);
}

function BarFilter({
  filter,
  counts,
  picked,
  onPick,
}: {
  filter: Filter;
  counts: number[];
  picked: string | undefined;
  onPick: (key: string) => void;
}) {
  const top = Math.max(...counts, 1);
  return (
    <div className="filter" role="group" aria-label={`Filter by ${filter.column.label}`}>
      <h3>{filter.column.label}</h3>
      <div className="bars">
        {filter.bins.map((bin, at) => (
          <button
            key={bin.key}
            type="button"
            aria-pressed={picked === bin.key}
            disabled={!counts[at] && picked !== bin.key}
            title={`${bin.label}: ${count(counts[at]!, 'row')}`}
            aria-label={`${bin.label}, ${count(counts[at]!, 'row')}`}
            className={picked !== undefined && picked !== bin.key ? 'off' : ''}
            onClick={() => onPick(bin.key)}
          >
            <i style={{ '--h': `${(counts[at]! / top) * 100}%` } as CSSProperties} />
          </button>
        ))}
      </div>
      <p className="range">
        <span>{filter.low}</span>
        <span>{filter.high}</span>
      </p>
    </div>
  );
}

function ListFilter({
  filter,
  counts,
  picked,
  onPick,
}: {
  filter: Filter;
  counts: number[];
  picked: string | undefined;
  onPick: (key: string) => void;
}) {
  const [all, setAll] = useState(false);
  const top = Math.max(...counts, 1);
  return (
    <div className="filter" role="group" aria-label={`Filter by ${filter.column.label}`}>
      <h3>{filter.column.label}</h3>
      <div className="choices">
        {(all ? filter.bins : filter.bins.slice(0, 4)).map((bin, at) => (
          <button
            key={bin.key}
            type="button"
            aria-pressed={picked === bin.key}
            className={picked !== undefined && picked !== bin.key ? 'off' : ''}
            onClick={() => onPick(bin.key)}
          >
            <span>{bin.label}</span>
            <span>{counts[at]}</span>
            <i style={{ '--w': `${Math.max(1, (counts[at]! / top) * 100)}%` } as CSSProperties} />
          </button>
        ))}
      </div>
      {filter.bins.length > 4 && (
        <button
          type="button"
          className="link small"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? 'Show fewer' : `Show ${filter.bins.length - 4} more`}
        </button>
      )}
    </div>
  );
}

/** Every chart is a filter and every filter is a chart. Counts always say how many rows were looked at. */
export function TableExplorer({
  read,
  known,
  title,
  file,
  total,
  opens,
  structured,
  sortable,
  sortsFound,
  sortsAll,
  keys,
  place,
  follows,
  example,
}: Props) {
  /** Without a reader that can look one row up again, an address for it would not open. */
  const onward = (row: Row) => {
    const where = structured ? whereOf(row, keys) : undefined;
    return where && trailHref([{ place, where }]);
  };
  const table = useMemo(
    () => ({ known, structured, sortable, sortsFound, telling: true }),
    [known, structured, sortable, sortsFound],
  );
  /** Whether the reader wants the source's own order. Until they say so, only a link can. */
  const filed = useRef<boolean | RowColumn | undefined>(undefined);
  const inOrder = () => {
    if (filed.current === undefined) {
      /* A link to a row by its place is worth waiting for the order it was made in. */
      const made = new URLSearchParams(location.search).get('newest');
      filed.current =
        !orderMatches(undefined) || (known.find(({ name }) => name === made) ?? false);
    }
    return filed.current;
  };
  const labelOf = (column: string): Label =>
    known.find((item) => item.name === column) ?? {
      name: column,
      label: columnWords(column),
      type: '',
    };
  /** The order the reader chose last, or the one in the link they followed. */
  const chosenOrder = useRef<Order | undefined>(undefined);
  const linkedOrder = () => {
    const linked = orderAsked(location.search, labelOf);
    /* Asking for an order a large table can't be put in would only keep the rows waiting. */
    chosenOrder.current = structured && sortsAll ? linked : undefined;
    return chosenOrder.current;
  };
  const { loaded, busy, failed, unsorted, load, add } = useRows(read, table, inOrder, linkedOrder);
  /** The order for rows that are all on the page, which are sorted here. */
  const [local, setLocal] = useState<Order>();
  const keepOrder = (order: Order | undefined) => {
    chosenOrder.current = order;
    const address = new URL(location.href);
    writeOrder(address, order);
    history.replaceState(null, '', address);
  };
  const again = () => {
    if (!sortsAll && chosenOrder.current) {
      keepOrder(undefined);
      setLocal(undefined);
    }
    void load(read, { inOrder: inOrder(), order: chosenOrder.current });
  };
  const [picks, setPicks] = useState<Picks>(new Map());
  /** Set once the whole table was asked for the chosen values, not just the rows on this page. */
  const [whole, setWhole] = useState<{
    read: ReadRequest;
    says: string;
    /** The same, for the name of a download. */
    words: string[];
    typed?: boolean;
    /** The column a typed value was looked up in. */
    column?: string;
    /** A link named one row, so it opens when nothing else matches. */
    one?: boolean;
    /** The words in that row the link points at. */
    mark?: string | undefined;
  }>();
  useTitle(rowsTitle(title, whole?.says));
  /** The value in the look-up line, once the reader has touched it or a link has filled it in. */
  const [look, setLook] = useState<Look>();
  /** Why the value in a link could not be looked up. */
  const [misfit, setMisfit] = useState('');
  /** A link's value that the catalog says can't fit its column, until the rows have had their say. */
  const doubted = useRef<Look | undefined>(undefined);
  /** The first rows of the table, kept so the look-up line still has real values to offer after a search. */
  const [front, setFront] = useState<Row[]>([]);
  const [chosen, setChosen] = useState<string[]>();
  const [shown, setShown] = useState(page);
  const [more, setMore] = useState(false);
  /* On a phone the rows come before the notes on what their numbers count. */
  const narrow = useSyncExternalStore(onNarrow, isNarrow, () => false);
  const [choosing, setChoosing] = useState(false);
  /** The open row, by its place among the rows that are loaded. */
  const [open, setOpen] = useState<number>();
  const [problem, setProblem] = useState('');
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<Element | null>(null);

  const rows = loaded?.rows ?? [];
  const columns = loaded?.columns ?? [];
  const filters = useMemo(() => filtersOf(rows, columns), [loaded?.rows]);
  /** The columns the table's own first rows opened with. The rows that match a search never change them. */
  const first = useRef<string[] | undefined>(undefined);
  const start = useMemo(() => {
    if (first.current || !loaded) return first.current ?? [];
    if (!whole) {
      const names = openingColumns(rows, columns);
      if (rows.length) first.current = names;
      return names;
    }
    /* A link opened on a search, so only the columns of a wide table were chosen from the table's own rows. */
    const had = new Set(columns.map((column) => column.name));
    const names =
      loaded.asked?.filter((column) => had.has(column)) ?? openingColumns(rows, columns);
    return whole.column && had.has(whole.column) ? beside(names, whole.column) : names;
  }, [Boolean(loaded)]);
  const name = useMemo(
    () =>
      whole && !front.length && loaded?.asked
        ? columns.find((column) => column.name === start[0])
        : nameColumn(front.length ? front : rows, columns),
    [loaded?.rows, front],
  );

  useEffect(() => {
    if (open !== undefined) panel.current?.focus();
  }, [open]);
  /* A row chosen on the dataset page opens here as soon as it arrives. */
  const wanted = useRef(true);
  useEffect(() => {
    if (!loaded || !wanted.current) return;
    wanted.current = false;
    if (whole?.one && loaded.rows.length === 1) return setOpen(0);
    const asked = new URLSearchParams(location.search).get('row');
    if (
      asked &&
      /^\d+$/.test(asked) &&
      loaded.rows[Number(asked)] &&
      orderMatches(loaded.newest?.name ?? '')
    )
      setOpen(Number(asked));
  }, [loaded]);

  /** Set while someone waits for the newest rows, so a sort that fails is said. */
  const asking = useRef(false);
  useEffect(() => {
    if (!loaded || !asking.current) return;
    asking.current = false;
    if (!loaded.newest)
      setProblem('We couldn’t put the newest rows first, so these are in the file’s own order.');
  }, [loaded]);
  useEffect(() => {
    if (!unsorted || !loaded) return;
    /* All of the rows arrived anyway, so they can be sorted here. */
    if (loaded.end === 'whole') return setLocal(unsorted.order);
    keepOrder(loaded.sorted);
    const { label } = unsorted.order.column;
    setProblem(
      unsorted.why === 'large'
        ? `${label} holds too much to sort ${whole ? 'these rows' : 'the whole table'} by.${!whole && canSortFound ? ' Look up a value first, then sort the rows that match.' : ''}`
        : unsorted.why === 'busy'
          ? 'The site is still busy sorting another large table. Try again in a moment.'
          : `We couldn’t sort by ${lower(label)}, so the rows are in the order they were. You can try again.`,
    );
  }, [unsorted]);
  /** How each column can be sorted, or nothing where it can't. */
  const kinds = useMemo(
    () => new Map(columns.map(({ name }) => [name, kindOfOrder(rows, name)])),
    [loaded?.rows, loaded?.columns],
  );
  useEffect(() => {
    if (loaded && !whole && !front.length) setFront(loaded.rows);
  }, [loaded, whole]);

  const canSortFound = structured && (sortsFound || sortsAll);
  /** The order for the rows that match a search. A link can hold one that only those can be put in. */
  const orderFound = () =>
    canSortFound ? (chosenOrder.current ?? orderAsked(location.search, labelOf)) : undefined;
  const lookup = (wanted: Look, value: ExactValue) => {
    const next = {
      ...read,
      filters: [{ column: wanted.column, op: 'eq' as const, value }],
    };
    const { label } = labelOf(wanted.column);
    setMisfit('');
    const said = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : `“${wanted.text}”`;
    setWhole({
      read: next,
      says: `${label} is exactly ${said}`,
      words: [`${label} is ${typeof value === 'boolean' ? said : wanted.text}`],
      typed: true,
      column: wanted.column,
    });
    /* The column that was searched is always among the answers. */
    setChosen((now) => {
      const shown = now ?? first.current;
      return shown ? beside(shown, wanted.column) : now;
    });
    setPicks(new Map());
    setOpen(undefined);
    setShown(page);
    void load(next, { also: wanted.column, order: orderFound() });
  };
  /** The address holds what was looked up, so a copied link opens the same rows. */
  const write = (wanted?: Look) => {
    const address = new URL(location.href);
    for (const key of ['find', 'is', 'as', 'row', 'mark', 'newest'])
      address.searchParams.delete(key);
    if (wanted) {
      address.searchParams.set('find', wanted.column);
      address.searchParams.set('is', wanted.text);
      /* A link opens before any rows arrive, so it carries what they said where the catalog says otherwise. */
      if (wanted.kind && wanted.kind !== kindOf(labelOf(wanted.column), []))
        address.searchParams.set('as', wanted.kind);
    }
    history.replaceState(null, '', address);
  };
  /** Looks for the row a link names by its values, which can be a key of several columns. */
  const lookupRow = (where: Row) => {
    const names = Object.keys(where);
    const next = {
      ...read,
      filters: names.map((column) => ({
        column,
        op: 'eq' as const,
        value: cell(where, column) as ExactValue,
      })),
    };
    const says = names.map((column) => {
      const value = shownText(cell(where, column));
      return `${labelOf(column).label} is ${value.length > 80 ? `${value.slice(0, 80)}…` : value}`;
    });
    setWhole({
      read: next,
      says: says.join(' and '),
      words: says,
      typed: true,
      one: true,
      mark: markAsked(new URLSearchParams(location.search).get('mark')),
      column: names[0]!,
    });
    void load(next, { also: names[0]! });
  };
  useEffect(() => {
    const asked = new URLSearchParams(location.search);
    const named = rowAsked(asked.get('row'));
    if (named) {
      if (structured) lookupRow(named);
      else setMisfit('This catalog can’t look up one row across a whole table.');
      return;
    }
    const [column, text] = [asked.get('find'), asked.get('is')];
    if (!column || text === null) return;
    if (!structured) {
      setMisfit('This catalog can’t look up one value across a whole table.');
      return;
    }
    /* A catalog may list no columns at all, so a name it doesn't know is still asked for. */
    const label = labelOf(column);
    /* No rows have arrived yet, so only the catalog can say what kind of value this is. */
    const kind = kindNamed(asked.get('as')) ?? kindOf(label, []) ?? 'string';
    const typed = typedValue(kind, text);
    const wanted = { column: label.name, text, kind };
    setLook(wanted);
    if ('value' in typed) lookup(wanted, typed.value);
    else doubted.current = wanted;
    // Only the address the page was opened with asks for this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const wanted = doubted.current;
    if (!loaded || !wanted) return;
    doubted.current = undefined;
    const label = labelOf(wanted.column);
    const kind = kindOf(label, loaded.rows) ?? 'string';
    const typed = typedValue(kind, wanted.text);
    if ('value' in typed) lookup({ ...wanted, kind }, typed.value);
    else setMisfit(`“${wanted.text}” can’t be a value of ${label.label}. ${typed.wrong}`);
  }, [loaded]);

  const showing = chosen ?? start;
  const codes = useMemo(() => withoutHashes(rows, columns).hidden, [loaded?.rows, loaded?.columns]);
  const unseen = codes.filter((column) => !showing.includes(column.name));
  const opened = new Set(columns.map((column) => column.name));
  const large = new Set(loaded?.large);
  /* A table opened with only some of its columns still offers all of them. */
  const all = loaded && !loaded.asked ? columns : known.filter((column) => !large.has(column.name));
  const waiting = all.filter((column) => showing.includes(column.name) && !opened.has(column.name));
  useEffect(() => {
    if (busy || !loaded || !waiting.length) return;
    const names = waiting.map((column) => column.name);
    void add(loaded, names).then((arrived) => {
      if (arrived) return;
      setChosen((now) => (now ?? start).filter((name) => !names.includes(name)));
      setProblem(`${waiting.map((column) => column.label).join(', ')} didn’t open.`);
    });
    // Asks again only when the choice of columns or the rows change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, loaded, chosen]);

  const clear = () => {
    setPicks(new Map());
    setOpen(undefined);
    if (whole) {
      if (whole.typed) write();
      setWhole(undefined);
      again();
    }
  };

  const samples = front.length ? front : rows;
  const askable = structured ? typedColumns(all, samples) : [];
  /* A key is what people most often have in hand, then the column that names a row. */
  const usual =
    [...keys, name?.name].find(
      (item) =>
        item && askable.some((column) => column.name === item) && sampleOf(item, samples) !== '',
    ) ??
    askable.find((column) => sampleOf(column.name, samples) !== '')?.name ??
    askable[0]?.name;
  const looking = look ?? (usual ? { column: usual, text: sampleOf(usual, samples) } : undefined);
  /* A phone folds the filters so the rows come first, except where a value has to be changed. */
  const mustChange =
    Boolean(misfit) || (whole !== undefined && (loaded ? !rows.length : failed !== undefined));
  const findable =
    looking !== undefined &&
    askable.length > 0 &&
    (whole !== undefined || Boolean(misfit) || rows.length > page);
  /* With nothing to filter by there is no button to unfold with, so nothing is folded. */
  const unfolded = more || mustChange || !(filters.length > 0 || findable);
  /* Its key keeps it the same form while the rows come and go, so the keyboard keeps its place. */
  const finder = looking && askable.length > 0 && (
    <div key="find" className={unfolded ? undefined : 'folded'}>
      <FindValue
        columns={askable}
        rows={samples}
        look={looking}
        busy={busy}
        onLook={setLook}
        onFind={(wanted, value) => {
          setLook(wanted);
          write(wanted);
          lookup(wanted, value);
        }}
      />
    </div>
  );

  if (!loaded) {
    const outcome = failed ? (
      <div className={failed === 'other' ? 'outcome outcome-stop' : 'outcome'} role="alert">
        <h2>
          {whole
            ? failed === 'refused'
              ? 'This catalog can’t look that up'
              : 'We couldn’t finish looking'
            : failed === 'large'
              ? 'These rows are too large to show here'
              : 'The rows didn’t open'}
        </h2>
        <p>
          {whole
            ? failed === 'refused'
              ? `This site can’t search this table that way, so no rows were checked. Rows where ${whole.says} may still be there.`
              : `Rows where ${whole.says} may still be there. This site could not get a clear answer.`
            : failed === 'large'
              ? 'Even a few of these rows are more than this page can open.'
              : 'The data may still be fine. This site could not read it just now.'}
        </p>
        {!whole && failed === 'large' && (
          <p>
            <FullFile file={file} />
          </p>
        )}
        <div className="actions">
          {failed === 'other' && (
            <button
              type="button"
              className="main"
              onClick={() => (whole ? void load(whole.read, { order: orderFound() }) : again())}
            >
              Try again
            </button>
          )}
          {whole && (
            <button type="button" className="link strong" onClick={clear}>
              Go back to the first rows
            </button>
          )}
        </div>
      </div>
    ) : (
      <div className="waiting">
        <p role="status">{whole ? 'Looking through the table' : 'Opening the rows'}</p>
      </div>
    );
    /* The value stays where it was typed, so a question that was turned down can be changed. */
    return (
      <>
        {whole && finder}
        {outcome}
      </>
    );
  }
  if (!rows.length && !whole)
    return (
      <div className={loaded.end === 'whole' ? 'blank ended' : 'blank'}>
        <p>
          {loaded.end === 'whole'
            ? 'This table opened and has no rows in it'
            : 'No rows came back, and the source did not say whether there are any'}
        </p>
      </div>
    );

  /* An end nobody stated is never called the end. */
  const ended = loaded.end === 'whole';
  const passes = (row: Row, skip?: string) =>
    filters.every((filter) => {
      const key = picks.get(filter.column.name);
      return (
        key === undefined ||
        filter.column.name === skip ||
        filter.bins.find((bin) => bin.key === key)?.test(cell(row, filter.column.name))
      );
    });
  /** The order the reader chose, once the rows are in it. */
  const by = (ended ? local : undefined) ?? loaded.sorted;
  const matching = rows.filter((row) => passes(row));
  const found = ended && local ? sortedRows(matching, local) : matching;
  const countsFor = (filter: Filter) => {
    const left = rows.filter((row) => passes(row, filter.column.name));
    return filter.bins.map(
      (bin) => left.filter((row) => bin.test(cell(row, filter.column.name))).length,
    );
  };
  const picked = filters.flatMap((filter) => {
    const bin = filter.bins.find((item) => item.key === picks.get(filter.column.name));
    return bin ? [{ filter, bin }] : [];
  });
  const filtered = picked.length > 0;
  const pick = (column: string, key: string) => {
    setShown(page);
    setOpen(undefined);
    setPicks((now) => {
      const next = new Map(now);
      if (now.get(column) === key) next.delete(column);
      else next.set(column, key);
      return next;
    });
  };
  const canAskWhole =
    structured &&
    !ended &&
    !whole &&
    filtered &&
    picked.every(({ bin }) => bin.exact !== undefined);
  const askWhole = () => {
    const next = {
      ...read,
      filters: picked.map(({ filter, bin }) => ({
        column: filter.column.name,
        op: 'eq' as const,
        value: bin.exact,
      })),
    };
    setWhole({
      read: next,
      says: picked.map(({ filter, bin }) => `${filter.column.label} is ${bin.label}`).join(' and '),
      words: picked.map(({ filter, bin }) => `${filter.column.label} is ${bin.label}`),
    });
    write();
    setPicks(new Map());
    setOpen(undefined);
    void load(next, { order: orderFound() });
  };
  const canSort = ended || (whole || canAskWhole ? canSortFound : structured && sortsAll);
  const resort = (order: Order | undefined) => {
    setProblem('');
    setOpen(undefined);
    setShown(page);
    keepOrder(order);
    setLocal(order);
    if (ended && (order || !loaded.sorted)) return;
    /* A sort covers every row that matches, so chosen bars are asked of the whole table first. */
    if (canAskWhole) return askWhole();
    if (filtered) {
      setPicks(new Map());
      setProblem(
        'The bar you chose was cleared, because a sort covers the whole table and a range can’t be looked up in it.',
      );
    }
    void load(whole?.read ?? read, { order, inOrder: whole ? false : inOrder(), keep: loaded });
  };
  const sorting = busy && chosenOrder.current !== loaded.sorted ? chosenOrder.current : undefined;
  const onSort = (column: RowColumn) => {
    const newest = loaded.newest && { column: loaded.newest, kind: 'date' as const, down: true };
    const now = busy ? chosenOrder.current : (by ?? newest);
    resort(nextOrder(column, kinds.get(column.name) ?? 'words', now));
  };
  const choose = (names: string[]) => {
    setProblem('');
    setChosen(names);
  };
  const shownColumns = showing.flatMap(
    (item) => columns.find((column) => column.name === item) ?? [],
  );
  const nameOf = (row: Row) =>
    name ? shownText(cell(row, name.name)) : `Row ${rows.indexOf(row) + 1}`;
  const openRow = open === undefined ? undefined : rows[open];
  const at = openRow ? found.indexOf(openRow) : -1;
  const show = (row: Row) => {
    opener.current = document.activeElement;
    setOpen(rows.indexOf(row));
  };
  /** One row with the columns that were not opened with the table. */
  const fill = (row: Row, missing: string[], signal: AbortSignal) => {
    const ask = (body: ReadRequest) => request<ReadResult>('/api/read', signal, body);
    return readWhole(loaded.sorted ? askInTurn(ask, signal) : ask, loaded.request, row, {
      offset: rows.indexOf(row),
      seen: [...opened],
      missing,
      all: large.size === 0,
      ...(loaded?.order ? { order: loaded.order } : {}),
    });
  };
  const leftOut = largeWords(
    known.filter((column) => large.has(column.name)).map((column) => column.label),
  );
  const some = all.length > columns.length;
  const bars = filters.filter((filter) => filter.shape === 'bars');
  const lists = filters.filter((filter) => filter.shape === 'list');
  const loadedWords = loaded.stopped
    ? `${count(rows.length, 'match', 'matches')} found so far`
    : !ended
      ? `${loaded.newest ? 'newest' : 'first'} ${count(rows.length, whole ? 'match' : 'row', whole ? 'matches' : 'rows')}`
      : whole
        ? count(rows.length, 'match', 'matches')
        : `${count(rows.length, 'row')}, which is the whole table`;
  /* Rows of a whole small table say all there is to say without an order. */
  const dated = loaded.newest ?? (whole ? loaded.later : newestColumn(columns, rows));
  /** A search that has a date, but couldn't be sorted by it in time. */
  const unordered = Boolean(whole && !loaded.newest && loaded.later);
  /* Newest first is offered to someone who left it, or where sorting would have kept the rows waiting. */
  const could = loaded.newest ?? loaded.later ?? (filed.current === true ? dated : undefined);
  const canReorder = sortable && !by && !whole && !filtered && Boolean(could);
  const reorder = () => {
    filed.current = loaded.newest ? true : (could ?? false);
    asking.current = !loaded.newest;
    setProblem('');
    write();
    setPicks(new Map());
    setOpen(undefined);
    setShown(page);
    again();
  };
  /* A bar with a range counts only the rows opened here, so no whole table can be asked for it. */
  const ranged = picked.some(({ bin }) => bin.exact === undefined);
  const narrowed = [
    ...(whole?.words ?? []),
    ...picked.map(({ filter, bin }) => `${filter.column.label} is ${bin.label}`),
  ];
  const ordered = by ? [`by ${orderWords(by)}`] : [];
  const download = () =>
    saveFile(
      sheetFile(place.dataset, {
        filter: [...narrowed, ...ordered],
        ...(ended && !some && !leftOut
          ? {}
          : {
              part: [
                ...(ended ? [] : [`from the ${firstPart(rows.length, Boolean(loaded.newest))}`]),
                ...(some || leftOut
                  ? [`${columns.length} of ${Math.max(known.length, columns.length)} columns`]
                  : []),
              ].join(' '),
            }),
      }),
      sheetOf(found, columns),
    );
  const { says: every, first: onlyFirst } = wholeWords(whole ? undefined : total);
  const asks = [
    ...(whole?.read.filters ?? []).map(({ column, value }) => ({
      column,
      value: value as ExactValue,
    })),
    ...picked.map(({ filter, bin }) => ({ column: filter.column.name, value: bin.exact! })),
  ];
  /* Sorting more rows than this takes more memory than a browser may use. */
  const sheetSorts = asks.length > 0 || Number(total?.replaceAll(',', '')) <= mostSheetRows;
  const sheetOrder = by && sheetSorts ? sortKey(by) : undefined;
  const sheet = opens && found.length > 0 && !(ended && !some && !leftOut) && !ranged && (
    <SheetDownload
      key={JSON.stringify([asks, sheetOrder])}
      source={tableSource(read, asks, sheetOrder)}
      says={asks.length ? 'every matching row in the table' : every}
      name={place.dataset}
      filter={sheetOrder ? [...narrowed, ...ordered] : narrowed}
      {...(!asks.length && onlyFirst ? { first: true } : {})}
      file={file}
    />
  );

  const counted = found.length > 0 && !openRow && (
    <CountNotes tables={shownCounts(shownColumns)} most={2} />
  );

  return (
    <>
      {!example && rows.length > 0 && (
        <p className="quiet" style={{ marginBottom: 20 }}>
          {filters.length > 0 && (
            <span className={unfolded ? undefined : 'folded'}>
              Choose a bar to narrow the rows, or a row to read all of it.
            </span>
          )}
          {!(filters.length > 0 && unfolded) && (
            <span className={filters.length > 0 ? 'phone' : undefined}>
              Choose a row to read all of it.
            </span>
          )}
        </p>
      )}
      {(filters.length > 0 || findable) && !mustChange && (
        <button
          type="button"
          className="main second phone"
          style={{ marginBottom: 20 }}
          aria-expanded={more}
          onClick={() => setMore(!more)}
        >
          {more ? 'Hide filters' : 'Filter the rows'}
        </button>
      )}
      {filters.length > 0 && (
        <div className={unfolded ? 'filters' : 'filters folded'}>
          {[...bars, ...lists].map((filter) => {
            const Shape = filter.shape === 'bars' ? BarFilter : ListFilter;
            return (
              <Shape
                key={filter.column.name}
                filter={filter}
                counts={countsFor(filter)}
                picked={picks.get(filter.column.name)}
                onPick={(key) => pick(filter.column.name, key)}
              />
            );
          })}
        </div>
      )}
      {misfit && (
        <p className="note" role="status">
          <b>The value in your link was not looked up, so these are the first rows.</b> {misfit}
        </p>
      )}
      {findable && finder}
      {!structured && !ended && (
        <p className="quiet">
          This catalog can’t look up one value across the whole table. The charts filter only the
          rows opened here.
        </p>
      )}
      <ColumnPicker
        columns={all}
        chosen={showing}
        start={start}
        open={choosing}
        onOpen={setChoosing}
        onChoose={choose}
      >
        <div role="status">
          <p>
            {whole && <>Where {whole.says}: </>}
            {filtered ? (
              <>
                <b>{count(found.length, 'row')}</b> in the {loadedWords}
              </>
            ) : !rows.length ? (
              <b>{ended ? 'nothing found' : 'nothing found yet'}</b>
            ) : (
              <>
                Showing the <b>{loadedWords}</b>
              </>
            )}
          </p>
          {/* The bars name the choice themselves, unless a phone has folded them. */}
          {filtered && !unfolded && (
            <p className="phone">
              Only where{' '}
              {picked
                .map(({ filter, bin }) => `${filter.column.label} is ${bin.label}`)
                .join(' and ')}
            </p>
          )}
          {unseen.length > 0 && (
            <p
              className={unfolded ? 'quiet small' : 'quiet small folded'}
              style={{ fontSize: 'var(--size-small)' }}
            >
              {codeWords(unseen.map((column) => column.label))}
            </p>
          )}
          {(sorting ?? by) && (
            <p className="quiet small" style={{ fontSize: 'var(--size-small)' }}>
              {sorting
                ? `Sorting by ${orderWords(sorting)}`
                : `Sorted by ${orderWords(by!)}.${ended ? '' : whole ? ' That covers every match, not only the ones opened.' : ' That covers the whole table, not only these rows.'}${!ended && !loaded.next ? ' This is as far as sorted rows open here.' : ''}`}
            </p>
          )}
          {!canSort && (
            <p className="quiet small" style={{ fontSize: 'var(--size-small)' }}>
              {!structured
                ? 'This catalog can’t sort a table that isn’t all on this page.'
                : canSortFound
                  ? 'This table is too large to sort as a whole. Look up a value first, then sort the rows that match.'
                  : 'This table is too large to sort here. Look up a value first. If this page can hold every match, you can sort them.'}
            </p>
          )}
          {!by && !sorting && dated && (loaded.newest || unordered || !ended) && (
            <p className="quiet small" style={{ fontSize: 'var(--size-small)' }}>
              {loaded.newest
                ? `Newest first, by ${lower(dated.label)}.`
                : unordered
                  ? `We couldn’t put the newest first, so these are in the order the publisher’s file keeps them.${canSort ? ` Press “${dated.label}” to try again.` : ''}`
                  : loaded.order === 'source-row'
                    ? 'In the order the publisher’s file keeps them, which may not be by date.'
                    : 'Not sorted by date.'}
            </p>
          )}
          {!ended && (
            <p className="quiet small" style={{ fontSize: 'var(--size-small)' }}>
              {loaded.stopped
                ? 'We couldn’t look through the whole table in time, so there may be more matches.'
                : loaded.end === 'unknown'
                  ? `The source did not say whether there are more ${whole ? 'matches' : 'rows'}.${total && !whole ? ` The publisher says the whole table has ${total}.` : ''}`
                  : whole
                    ? `We searched the whole table. More matches haven’t been opened yet${filters.length ? ', and the charts count only the ones that have' : ''}.`
                    : total
                      ? `These counts cover only the rows opened here. The whole table has ${total}.`
                      : 'The table has more rows, not counted here.'}
            </p>
          )}
        </div>
        {(canAskWhole || filtered || whole || canReorder || by || unseen.length > 0) && (
          <div className="actions">
            {unseen.length > 0 && (
              <button
                type="button"
                className={unfolded ? 'link strong' : 'link strong folded'}
                onClick={() => choose([...showing, ...unseen.map((column) => column.name)])}
              >
                Show the long codes
              </button>
            )}
            {by && (
              <button type="button" className="link strong" onClick={() => resort(undefined)}>
                Stop sorting
              </button>
            )}
            {canReorder && (
              <button
                type="button"
                className={unfolded ? 'link strong' : 'link strong folded'}
                aria-disabled={busy}
                onClick={() => !busy && reorder()}
              >
                {loaded.newest ? 'Show the file’s own order' : 'Show the newest first'}
              </button>
            )}
            {canAskWhole && (
              <button type="button" className="link strong" onClick={askWhole}>
                Look through the whole table
              </button>
            )}
            {/* With nothing found, the same button is the main one below. */}
            {(filtered || whole) && found.length > 0 && (
              <button type="button" className="link strong" onClick={clear}>
                Clear filters
              </button>
            )}
          </div>
        )}
      </ColumnPicker>
      {/* It stands beside the headings and buttons it is about, not below a hundred rows. */}
      <p role="alert">{problem}</p>
      {openRow && (
        <OpenRow
          box={panel}
          row={openRow}
          columns={all}
          missing={all.flatMap((column) => (opened.has(column.name) ? [] : [column.name]))}
          fill={fill}
          note={leftOut}
          title={nameOf(openRow)}
          mark={whole?.mark}
          at={at}
          of={found.length}
          onMove={(by) => setOpen(rows.indexOf(found[at + by]!))}
          onClose={() => {
            setOpen(undefined);
            (opener.current as HTMLElement | null)?.focus?.();
          }}
        >
          {(whole) =>
            follows && (
              <FollowRow
                row={whole}
                title={title}
                catalog={read.catalogId}
                sha256={read.catalogSha256}
                binding={{
                  datasetId: read.datasetId,
                  versionId: read.versionId,
                  representationId: read.representationId,
                  ...(read.releaseId ? { releaseId: read.releaseId } : {}),
                }}
                onward={onward(whole)}
              />
            )
          }
        </OpenRow>
      )}
      {/* An opened row says this beside each of its own counts. */}
      {!narrow && counted}
      {found.length > 0 ? (
        shownColumns.length ? (
          <SideScroll label="Rows, scrolls sideways">
            <RowsTable
              wide
              raw
              {...(choosing
                ? {
                    head: (column: Label) => (
                      <Remove column={column} onRemove={(name) => choose(toggled(showing, name))} />
                    ),
                  }
                : {})}
              {...(canSort && !choosing
                ? {
                    sort: {
                      by:
                        by ??
                        (loaded.newest && { column: loaded.newest, kind: 'date', down: true }),
                      can: (column: RowColumn) => kinds.get(column.name) !== undefined,
                      onSort,
                    },
                  }
                : {})}
              rows={found.slice(0, shown)}
              columns={shownColumns}
              {...(at >= 0 ? { open: at } : {})}
              onOpen={(index) => show(found[index]!)}
              caption={filtered || whole ? 'Rows that match your filters' : 'Rows of this table'}
            />
          </SideScroll>
        ) : (
          <p>{waiting.length ? 'Opening the columns' : 'No columns chosen. Choose one above.'}</p>
        )
      ) : (
        <div className={whole && !ended ? 'outcome outcome-stop' : 'outcome'}>
          <h2>
            {whole
              ? ended
                ? 'No row in the whole table matches'
                : 'We couldn’t finish looking through the table'
              : `None of the ${loadedWords} match`}
          </h2>
          {!ended && (
            <p>
              {whole
                ? 'No match has turned up so far, but the source did not say it reached the end.'
                : loaded.end === 'more'
                  ? 'The other rows have not been looked at, so a match may be there.'
                  : 'The source did not say whether there are more rows, so a match may still be there.'}
            </p>
          )}
          {whole?.typed && ended && !filtered && (
            <p>
              {whole.one
                ? 'The row may have changed or been removed since the link was made.'
                : 'Capital letters and spaces count, so “Smith” and “smith” are different values.'}
            </p>
          )}
          <div className="actions">
            <button type="button" className="main" onClick={clear}>
              Clear filters
            </button>
          </div>
        </div>
      )}
      {narrow && counted}
      <div className="actions" style={{ marginTop: 12 }}>
        {found.length > shown && (
          <button type="button" className="link strong" onClick={() => setShown(shown + page)}>
            Show {Math.min(page, found.length - shown)} more
          </button>
        )}
        {found.length <= shown && loaded.next && (
          <button
            type="button"
            className="link strong"
            aria-disabled={busy}
            onClick={() => {
              if (busy) return;
              setShown(shown + page);
              void load(loaded.request, { onto: loaded });
            }}
          >
            {busy ? 'Opening more rows' : `Open ${loaded.limit} more rows`}
          </button>
        )}
        {found.length > 0 && (
          <button type="button" className="link" onClick={download}>
            Download {found.length === 1 ? 'this row' : `these ${found.length} rows`}
            {some && `, ${columns.length} of ${all.length} columns`} (CSV)
          </button>
        )}
      </div>
      {sheet}
      {sheet && by && !sheetSorts && (
        <p className="quiet">
          The download of the whole table keeps the file’s own order, because it has too many rows
          to sort in a browser.
        </p>
      )}
      {opens && ranged && !ended && (
        <p className="quiet">
          This download has only rows opened here, because a bar with a range can’t be used on the
          whole table. Clear the filters to download more.
        </p>
      )}
      {leftOut && <p className="quiet">{leftOut}</p>}
      <p role="status">
        {waiting.length > 0 && shownColumns.length > 0
          ? `Opening ${waiting.length === 1 ? waiting[0]!.label : `${waiting.length} columns`}`
          : ''}
      </p>
      <p role="alert">
        {failed
          ? 'The next rows didn’t open. The ones above are still good. You can try again.'
          : ''}
      </p>
    </>
  );
}
