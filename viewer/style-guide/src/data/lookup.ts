import type { Vote } from './types';

export type Field = {
  key: 'bill' | 'n' | 'result' | 'kind' | 'yes' | 'no' | 'long';
  label: string;
};
/** The columns a value can be looked up in, with the one people know a value for first. */
export const fields: Field[] = [
  { key: 'bill', label: 'Bill' },
  { key: 'n', label: 'Vote number' },
  { key: 'long', label: 'Date' },
  { key: 'result', label: 'Result' },
  { key: 'kind', label: 'Kind of vote' },
  { key: 'yes', label: 'Yes votes' },
  { key: 'no', label: 'No votes' },
];
export type Looked =
  | { state: 'wrong'; says: string }
  | { state: 'found'; votes: Vote[] }
  | { state: 'none'; near: { value: string; n: number }[] };

const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Exact means exact. When nothing is, the nearest real values say what to type instead. */
export function lookUp(votes: Vote[], field: Field, text: string): Looked {
  const typed = text.trim();
  const values = votes.map((vote) => vote[field.key]);
  const sample = values.find((value) => value !== undefined);
  if (!typed) return { state: 'wrong', says: `Type a value, such as ${sample}.` };
  const number = typeof sample === 'number';
  if (number && !/^\d+$/.test(typed))
    return {
      state: 'wrong',
      says: `${field.label} holds whole numbers. Type one, such as ${sample}.`,
    };
  const wanted = number ? String(Number(typed)) : typed;
  const found = votes.filter((vote) => String(vote[field.key] ?? '') === wanted);
  if (found.length) return { state: 'found', votes: found };
  const near = new Map<string, number>();
  const start = plain(typed);
  if (!number && start.length > 1)
    for (const value of values)
      if (value !== undefined && plain(String(value)).includes(start))
        near.set(String(value), (near.get(String(value)) ?? 0) + 1);
  return {
    state: 'none',
    near: [...near]
      .map(([value, n]) => ({ value, n }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 3),
  };
}
