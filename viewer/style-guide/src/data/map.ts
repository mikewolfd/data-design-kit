import type { Join } from './types';
import { branches } from './graph';

export type MapItem = { id: string; hub: string; hubColumns: string[] };
export type DatasetMap = { near: MapItem[]; nearMore: number; far: { id: string; through: number }[]; farMore: number };

const next = (joins: Join[], id: string) => [...new Set(joins.flatMap((join) => (join.from === id ? [join.to] : join.to === id ? [join.from] : [])))];

/** One dataset, what it joins straight to, and a few steps beyond. Counts what it leaves out. */
export function mapOf(joins: Join[], id: string, nearRoom = 4, farRoom = 4): DatasetMap {
  const all: MapItem[] = [];
  const list = branches(joins, id);
  /* Take turns between shared things, so a crowded one never hides the others. */
  const queues = list.map((branch) => (branch.hub === id ? branch.others : [branch.hub]).map((other) => ({ id: other, hub: branch.hub, hubColumns: branch.hubColumns })));
  for (let turn = 0; queues.some((queue) => queue.length > turn); turn += 1)
    for (const queue of queues) { const item = queue[turn]; if (item && !all.some((seen) => seen.id === item.id)) all.push(item); }
  const near = all.slice(0, nearRoom);
  const known = new Set([id, ...all.map((item) => item.id)]);
  const beyond = near.map((item) => next(joins, item.id).filter((other) => !known.has(other)));
  const far: DatasetMap['far'] = [];
  const reached = new Set(beyond.flat());
  for (let turn = 0; far.length < farRoom && beyond.some((queue) => queue.length > turn); turn += 1)
    beyond.forEach((queue, through) => { const other = queue[turn]; if (other && far.length < farRoom && !far.some((item) => item.id === other)) far.push({ id: other, through }); });
  far.sort((a, b) => a.through - b.through);
  return { near, nearMore: all.length - near.length, far, farMore: reached.size - far.length };
}

/** How column names begin, when enough of them share a first word to be worth drawing. */
export function nameGroups(columns: { name: string }[], room = 6): { word: string; count: number }[] {
  const words = new Map<string, number>();
  for (const { name } of columns) { const word = (name.split(/[_\s.]+/)[0] ?? '').toLowerCase(); words.set(word, (words.get(word) ?? 0) + 1); }
  const groups = [...words].filter(([word, count]) => word && count > 2).map(([word, count]) => ({ word, count })).sort((a, b) => b.count - a.count).slice(0, room);
  const covered = groups.reduce((sum, group) => sum + group.count, 0);
  return columns.length >= 40 && covered * 2 >= columns.length ? groups : [];
}
