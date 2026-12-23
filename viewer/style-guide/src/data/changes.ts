import type { Column } from './types';

export type Changes = {
  gone: Column[];
  arrived: Column[];
  retyped: { name: string; was: string; now: string }[];
  same: Column[];
};

/** Compares two published lists of columns. It says nothing about rows, because neither list does. */
export function compare(before: Column[], now: Column[]): Changes {
  const old = new Map(before.map((column) => [column.name, column]));
  const next = new Map(now.map((column) => [column.name, column]));
  /* A kind the publisher never stated can't be said to have changed. */
  const moved = (was: string | undefined, is: string) => Boolean(was && is && was !== is);
  return {
    gone: before.filter((column) => !next.has(column.name)),
    arrived: now.filter((column) => !old.has(column.name)),
    retyped: now.flatMap((column) => {
      const was = old.get(column.name)?.type;
      return was && moved(was, column.type) ? [{ name: column.name, was, now: column.type }] : [];
    }),
    same: now.filter(
      (column) => old.has(column.name) && !moved(old.get(column.name)?.type, column.type),
    ),
  };
}

/** Column names that appear as whole words in someone's code or notes. */
export function mentioned(text: string, columns: string[]): string[] {
  const words = new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  return columns.filter((name) => words.has(name));
}
