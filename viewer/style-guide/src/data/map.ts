import type { Join } from './types';
import { branches } from './graph';

export type MapItem = { id: string; hub: string; hubColumns: string[] };
export type DatasetMap = { near: MapItem[]; nearMore: number; far: { id: string; through: number }[]; farMore: number; /** The near one that leads to every dataset counted in farMore, when only one does. */ farMoreFrom?: number };

const next = (joins: Join[], id: string) => [...new Set(joins.flatMap((join) => (join.from === id ? [join.to] : join.to === id ? [join.from] : [])))];

/** One dataset, what it joins straight to, and a few steps beyond. Counts what it leaves out. */
export function mapOf(joins: Join[], id: string, nearRoom = 4, farRoom = 4, /** Tables that only join others. They come after the ones people read. */ linking: (id: string) => boolean = () => false): DatasetMap {
  const all: MapItem[] = [];
  const list = branches(joins, id);
  /* Take turns between shared things, so a crowded one never hides the others. */
  const queues = list.map((branch) => (branch.hub === id ? branch.others : [branch.hub]).map((other) => ({ id: other, hub: branch.hub, hubColumns: branch.hubColumns })));
  for (let turn = 0; queues.some((queue) => queue.length > turn); turn += 1)
    for (const queue of queues) { const item = queue[turn]; if (item && !all.some((seen) => seen.id === item.id)) all.push(item); }
  all.sort((a, b) => Number(linking(a.id)) - Number(linking(b.id)));
  const near = all.slice(0, nearRoom);
  const known = new Set([id, ...all.map((item) => item.id)]);
  const beyond = near.map((item) => next(joins, item.id).filter((other) => !known.has(other)).sort((a, b) => Number(linking(a)) - Number(linking(b))));
  const far: DatasetMap['far'] = [];
  const reached = new Set(beyond.flat());
  for (let turn = 0; far.length < farRoom && beyond.some((queue) => queue.length > turn); turn += 1)
    beyond.forEach((queue, through) => { const other = queue[turn]; if (other && far.length < farRoom && !far.some((item) => item.id === other)) far.push({ id: other, through }); });
  far.sort((a, b) => a.through - b.through);
  const drawn = new Set(far.map((item) => item.id));
  const leading = beyond.flatMap((queue, through) => (queue.some((other) => !drawn.has(other)) ? [through] : []));
  return { near, nearMore: all.length - near.length, far, farMore: reached.size - far.length, ...(leading.length === 1 ? { farMoreFrom: leading[0]! } : {}) };
}

export type MapEntry = { title: string; says?: string; href?: string; more?: boolean; /** The place in the column before that leads here. */ from?: number | undefined };
export type MapColumn = { kind: 'from' | 'here' | 'near' | 'far'; head: string; items: MapEntry[] };

/** Where each column and line of a map goes, in percent. Every line runs from one dataset to another it is stated to lead to. */
export function drawMap(all: MapColumn[]) {
  const columns = all.filter((column) => column.items.length);
  const sourced = columns[0]?.kind === 'from';
  const spans: [number, number][] = columns.length === 4 ? [[0, 19], [24, 20], [51, 23], [80, 20]]
    : columns.length === 3 ? (sourced ? [[0, 24], [34, 28], [72, 28]] : [[0, 25], [35, 29], [73, 27]])
      : columns.length === 2 ? [[0, 34], [52, 40]] : [[0, 100]];
  const y = (at: number, n: number) => ((at + 0.5) / n) * 100;
  const lines: string[] = [];
  const placed = columns.map((column, index) => {
    const [left, width] = spans[index]!;
    const next = columns[index + 1];
    return {
      ...column, left, width,
      items: column.items.map((item, at) => ({
        ...item,
        y: y(at, column.items.length),
        /** A line leaves this one for the next column. */
        leads: next !== undefined && (column.kind !== 'near' || next.items.some((other) => other.from === at)),
      })),
    };
  });
  placed.slice(1).forEach((column, index) => {
    const before = placed[index]!;
    const [x1, x2] = [before.left + before.width, column.left];
    const mid = (x1 + x2) / 2;
    for (const item of column.items)
      before.items.forEach((other, at) => {
        if (column.kind !== 'far' || item.from === at) lines.push(`M${x1} ${other.y}C${mid} ${other.y} ${mid} ${item.y} ${x2} ${item.y}`);
      });
  });
  return { columns: placed, lines, rows: Math.max(...columns.map((column) => column.items.length)) };
}

/** How column names begin, when enough of them share a first word to be worth drawing. */
export function nameGroups(columns: { name: string }[], room = 6): { word: string; count: number }[] {
  const words = new Map<string, number>();
  for (const { name } of columns) { const word = (name.split(/[_\s.]+/)[0] ?? '').toLowerCase(); words.set(word, (words.get(word) ?? 0) + 1); }
  const groups = [...words].filter(([word, count]) => word && count > 2).map(([word, count]) => ({ word, count })).sort((a, b) => b.count - a.count).slice(0, room);
  const covered = groups.reduce((sum, group) => sum + group.count, 0);
  return columns.length >= 40 && covered * 2 >= columns.length ? groups : [];
}
