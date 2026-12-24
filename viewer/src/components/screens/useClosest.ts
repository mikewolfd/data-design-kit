import { useEffect, useState } from 'react';
import { closest, type Closest } from '../../lib/screens/closest';
import type { Entry } from '../../lib/screens/compact';

const patience = 10_000;

/** What to offer when a search found nothing. Undefined until the site has said which tables are close in meaning, so the list never changes under a reader. */
export function useClosest(entries: Entry[], query: string, nothing: boolean): Closest | undefined {
  const [meant, setMeant] = useState<{ query: string; tables: string[] }>();
  useEffect(() => {
    if (!nothing || meant?.query === query) return;
    const abort = new AbortController();
    const ask = async () => {
      let tables: string[] = [];
      try {
        const response = await fetch(`/api/closest?${new URLSearchParams({ q: query })}`, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(patience)]),
        });
        if (response.ok) ({ tables } = (await response.json()) as { tables: string[] });
      } catch {
        /* The words still say something when the model doesn't answer. */
      }
      if (!abort.signal.aborted) setMeant({ query, tables });
    };
    void ask();
    return () => abort.abort();
  }, [nothing, query, meant]);
  return nothing && meant?.query === query ? closest(entries, query, meant.tables) : undefined;
}
