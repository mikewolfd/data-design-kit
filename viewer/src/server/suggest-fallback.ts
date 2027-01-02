/**
 * Disclosure-safe in-memory catalog metadata prefix suggestion fallback for `/api/suggest`.
 *
 * Used only when a catalog's row-search engine does not support `/suggest` (HTTP 501), so search
 * screens return HTTP 200 with useful dataset/column prefix terms instead of 501 console errors.
 */
import type { SearchSnapshot } from './ports';
import { disclosedDatasetColumns } from './read-disclosure';

const TOKEN_RE = /[a-z0-9]{2,}/g;
const MAX_LIMIT = 32;
const DEFAULT_LIMIT = 10;

function extractTokens(text: string): string[] {
  const matches = text.toLowerCase().match(TOKEN_RE);
  return matches ?? [];
}

function normalizeQuery(q: string): { leading: string[]; prefix: string } | undefined {
  const raw = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!raw.length) return undefined;
  const lastRaw = raw[raw.length - 1] ?? '';
  const prefixMatches = lastRaw.match(/[a-z0-9]+/g);
  const prefix = prefixMatches?.[prefixMatches.length - 1] ?? '';
  if (!prefix) return undefined;
  const leading = raw
    .slice(0, -1)
    .flatMap((part) => part.match(/[a-z0-9]+/g) ?? [])
    .filter(Boolean);
  return { leading, prefix };
}

function datasetTokens(snapshot: SearchSnapshot, datasetIndex: number): Set<string> | undefined {
  const ds = snapshot.catalog.datasets[datasetIndex];
  if (!ds) return undefined;
  const cols = disclosedDatasetColumns(snapshot, ds.id, true);
  if (cols && cols.size === 0) return undefined;

  const tokens = new Set<string>();
  for (const tok of extractTokens(ds.alias)) tokens.add(tok);
  if ('title' in ds && typeof ds.title === 'string') {
    for (const tok of extractTokens(ds.title)) tokens.add(tok);
  }
  if (cols) {
    for (const col of cols) {
      for (const tok of extractTokens(col)) tokens.add(tok);
    }
  } else if ('disclosedColumns' in ds && Array.isArray(ds.disclosedColumns)) {
    for (const col of ds.disclosedColumns) {
      for (const tok of extractTokens(col)) tokens.add(tok);
    }
  } else if ('definitions' in snapshot && snapshot.definitions?.[ds.alias]?.properties) {
    for (const col of Object.keys(snapshot.definitions[ds.alias]!.properties ?? {})) {
      for (const tok of extractTokens(col)) tokens.add(tok);
    }
  }
  return tokens;
}

export function buildCatalogSuggestFallback(options: {
  q: string;
  limit?: number;
  dataset?: string;
  snapshots: readonly SearchSnapshot[];
  scope: 'single' | 'cross';
}): Record<string, unknown> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, options.limit ?? DEFAULT_LIMIT));
  const parsed = normalizeQuery(options.q);
  const counts = new Map<string, number>();

  if (parsed) {
    const { leading, prefix } = parsed;
    const leadingPrefix = leading.length ? `${leading.join(' ')} ` : '';
    const leadingSet = new Set(leading);
    const datasetFilter = options.dataset?.trim();

    for (const snapshot of options.snapshots) {
      if (options.scope === 'cross' && snapshot.audience !== 'public') continue;
      for (let i = 0; i < snapshot.catalog.datasets.length; i += 1) {
        const ds = snapshot.catalog.datasets[i]!;
        if (datasetFilter && ds.alias !== datasetFilter && ds.id !== datasetFilter) continue;
        const tokens = datasetTokens(snapshot, i);
        if (!tokens || tokens.size === 0) continue;
        if (
          leading.length > 0 &&
          !leading.every((word) => {
            if (tokens.has(word)) return true;
            for (const tok of tokens) {
              if (tok.startsWith(word)) return true;
            }
            return false;
          })
        ) {
          continue;
        }
        const matchedTerms = new Set<string>();
        for (const tok of tokens) {
          if (!tok.startsWith(prefix)) continue;
          if (leadingSet.has(tok) && tok !== prefix) continue;
          matchedTerms.add(`${leadingPrefix}${tok}`);
        }
        for (const term of matchedTerms) {
          counts.set(term, (counts.get(term) ?? 0) + 1);
        }
      }
    }
  }

  const suggestions = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([term, df]) => ({ term, df }));

  const collections =
    options.scope === 'cross'
      ? Object.fromEntries(
          options.snapshots
            .filter((snap) => snap.audience === 'public')
            .map((snap) => [
              snap.id,
              {
                prefixAvailable: false,
                vocabSorted: false,
                suggestSource: 'unavailable' as const,
              },
            ]),
        )
      : undefined;

  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: options.scope === 'cross' ? 'all' : (options.snapshots[0]?.catalog.id ?? ''),
    suggestions,
    prefixAvailable: suggestions.length > 0,
    vocabSorted: false,
    suggestSource: 'unavailable',
    fallback: 'catalog_metadata',
    degraded: true,
    degradedReason: 'suggest_worker_unavailable',
    ...(collections ? { collections } : {}),
  };
}
