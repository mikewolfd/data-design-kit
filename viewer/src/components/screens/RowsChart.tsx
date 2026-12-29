import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { easyTexts } from '../../lib/screens/easy';
import { count } from '../../lib/screens/names';
import {
  cell,
  lower,
  shownText,
  toldOf,
  toldTitle,
  towering,
  type Front,
  type Mark,
  type Picture,
  type Row,
  type Told,
} from '../../lib/screens/rows';
import { Arrow } from '../../../style-guide/src/components/Marks';

type Drawn = Extract<Picture, { marks: Mark[] }>;
type Props = {
  front: Front;
  picture: Drawn;
  at: number;
  onPick: (at: number) => void;
  tall?: string;
  /** How to tell these rows, when they were asked for newest first. */
  told?: Told;
  /** The name of the thing a row's own ID stands for, once it is known. */
  called?: (row: Row, column: string) => string | undefined;
};

const wide = 0.84;
const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

/** Words under the chart, wherever a new month or year begins and there is room to say so. */
function ticksOf(marks: Mark[]): { says: string; x: number }[] {
  const times = marks.map((mark) => mark.time ?? 0);
  const years = (times.at(-1)! - times[0]!) / 31_557_600_000;
  const say = (time: number) =>
    years > 1.5 ? String(new Date(time).getUTCFullYear()) : month.format(time);
  const ticks: { says: string; x: number }[] = [];
  times.forEach((time, at) => {
    const says = say(time);
    const x = at / marks.length;
    if (
      says !== (at ? say(times[at - 1]!) : '') &&
      x <= 0.92 &&
      (!ticks.length || x - ticks.at(-1)!.x >= 0.12)
    )
      ticks.push({ says, x });
  });
  return ticks;
}

export const lookedAt = (front: Front) =>
  front.end !== 'whole'
    ? `The ${front.newest ? 'newest' : 'first'} ${count(front.rows.length, 'row')}`
    : front.rows.length === 1
      ? 'The only row'
      : `All ${count(front.rows.length, 'row')}`;

/** Every row at once. One count rises from the line. A yes and a no share it, so the split never depends on color. */
export function RowsChart({ front, picture, at, onPick, tall, told, called }: Props) {
  const [said, setSaid] = useState('');
  const { marks, amount, against } = picture;
  const amountText = useMemo(() => easyTexts(front.rows, amount.name), [front.rows, amount.name]);
  const againstText = useMemo(
    () => easyTexts(front.rows, against?.name ?? ''),
    [front.rows, against?.name],
  );
  const last = marks.length - 1;
  const giants = towering(marks);
  const mark = marks[at]!;
  const row = front.rows[mark.row]!;
  const lows = !against && marks.some((item) => item.amount < 0);
  const top = Math.max(
    ...marks.map((item) => Math.max(Math.abs(item.amount), item.against ?? 0)),
    Number.MIN_VALUE,
  );
  const split = Boolean(against) || lows;
  const base = split ? 100 : 200;
  const size = (value: number) =>
    value ? Math.max(1, (Math.abs(value) / top) * (split ? 100 : 196)) : 0;
  const draw = (height: (item: Mark) => number) =>
    marks
      .map((item, x) => {
        const h = height(item);
        return h ? `M${x} ${base}h${wide}v${h}h-${wide}z` : '';
      })
      .join('');
  const nameOf = (item: Mark) => {
    const own = front.rows[item.row]!;
    if (told) return toldTitle(own, told) ?? `Row ${item.row + 1}`;
    if (!front.name) return `Row ${item.row + 1}`;
    return called?.(own, front.name) ?? easyTexts(front.rows, front.name)(cell(own, front.name));
  };
  const words = (item: Mark) => {
    const own = front.rows[item.row]!;
    return `${nameOf(item)}: ${amount.label} ${amountText(cell(own, amount.name))}${against ? `, ${against.label} ${againstText(cell(own, against.name))}` : ''}${picture.kind === 'time' ? `, ${shownText(cell(own, picture.date.name))}` : ''}`;
  };
  const step = (by: number) => {
    /* The arrow at either end stays in place, so the keyboard does too. */
    if (!marks[at + by]) return;
    onPick(at + by);
    setSaid(words(marks[at + by]!));
  };
  const drawn = new Set([
    front.name,
    amount.name,
    against?.name,
    ...(picture.kind === 'time' ? [picture.date.name] : []),
  ]);
  const extra = front.columns.find((column) => !drawn.has(column.name));
  const small = [
    picture.kind === 'time' && shownText(cell(row, picture.date.name)),
    ...(told
      ? toldOf(row, told)
      : [extra && `${extra.label}: ${easyTexts(front.rows, extra.name)(cell(row, extra.name))}`]),
  ]
    .filter(Boolean)
    .join('. ');
  return (
    <div>
      <div className="picture-says">
        <p>
          {told ? `The newest ${front.rows.length} ${told.rows}` : lookedAt(front)},{' '}
          {picture.kind === 'time'
            ? `in order of ${lower(picture.date.label)}`
            : `sorted by ${lower(amount.label)}, lowest first`}
          .{' '}
          {against ? (
            <>
              <b className="yes">{amount.label} above the line</b>,{' '}
              <b className="against">{lower(against.label)} below</b>.
            </>
          ) : (
            <>
              Each bar is one row’s <b className="yes">{lower(amount.label)}</b>.
            </>
          )}
        </p>
        <p className="quiet wide">Drag across the chart to read a row</p>
      </div>
      <div
        className={split ? 'plot' : 'plot low'}
        style={tall ? ({ '--tall': tall } as CSSProperties) : undefined}
      >
        <svg viewBox={`0 0 ${marks.length} 200`} preserveAspectRatio="none" aria-hidden="true">
          <rect className="at" x={at - 0.08} y="0" width="1" height="200" />
          <path className="up" d={draw((item) => (item.amount > 0 ? -size(item.amount) : 0))} />
          <path
            className="down"
            d={draw((item) =>
              against ? size(item.against ?? 0) : item.amount < 0 ? size(item.amount) : 0,
            )}
          />
        </svg>
        <input
          type="range"
          min={0}
          max={last}
          value={at}
          onChange={(event) => onPick(Number(event.target.value))}
          aria-label={
            picture.kind === 'time'
              ? 'Choose a row, earliest to latest'
              : 'Choose a row, least to most'
          }
          aria-valuetext={words(mark)}
        />
      </div>
      <div className="ticks" aria-hidden="true">
        {(picture.kind === 'time'
          ? ticksOf(marks)
          : [
              { says: 'Least', x: 0 },
              { says: 'Most', x: 0.9 },
            ]
        ).map((item) => (
          <span key={item.x} style={{ '--x': `${item.x * 100}%` } as CSSProperties}>
            {item.says}
          </span>
        ))}
      </div>
      <div className="readout">
        <div className="readout-text">
          <p className="what">{nameOf(mark)}</p>
          <p className="small">{small}</p>
        </div>
        <p className="tally">
          <b>{amountText(cell(row, amount.name))}</b> <span>{lower(amount.label)}</span>
          {against && (
            <>
              {' '}
              <b>{againstText(cell(row, against.name))}</b> <span>{lower(against.label)}</span>
            </>
          )}
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="step"
            onClick={() => step(-1)}
            aria-disabled={at === 0}
            aria-label={picture.kind === 'time' ? 'Earlier row' : 'Smaller row'}
          >
            <Arrow to="left" />
          </button>
          <button
            type="button"
            className="step"
            onClick={() => step(1)}
            aria-disabled={at === last}
            aria-label={picture.kind === 'time' ? 'Later row' : 'Larger row'}
          >
            <Arrow to="right" />
          </button>
        </div>
      </div>
      {giants > 0 && (
        <p className="note" style={{ marginTop: 8 }}>
          {giants === 1 ? 'One value is' : `${giants} values are`} so much larger than the rest that
          the other bars look flat. Choose any bar to read its number.
        </p>
      )}
      {picture.left > 0 && (
        <p className="note" style={{ marginTop: 8 }}>
          {count(picture.left, 'row')} had nothing to draw and {picture.left === 1 ? 'is' : 'are'}{' '}
          left out.
        </p>
      )}
      <p className="sr" role="status">
        {said}
      </p>
    </div>
  );
}
