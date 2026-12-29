import { useEffect, useState } from 'react';
import { personIn } from '../../lib/screens/person';

const patience = 10_000;

/** The tables that have the person a search names, or the thing where `things` says some may, once their rows were checked. Undefined until then. */
export function usePeople(query: string, things: boolean): string[] | undefined {
  const [known, setKnown] = useState<{ query: string; tables: string[] }>();
  const maybe = things || personIn(query) !== undefined;
  useEffect(() => {
    if (!maybe) return;
    const abort = new AbortController();
    const ask = async () => {
      let tables: string[] = [];
      try {
        const response = await fetch(`/api/people?${new URLSearchParams({ q: query })}`, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(patience)]),
        });
        if (response.ok) ({ tables } = (await response.json()) as { tables: string[] });
      } catch {
        /* The search itself doesn't need this answer. */
      }
      if (!abort.signal.aborted) setKnown({ query, tables });
    };
    void ask();
    return () => abort.abort();
  }, [maybe, query]);
  if (!maybe) return [];
  return known?.query === query ? known.tables : undefined;
}
