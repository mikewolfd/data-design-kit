/** Instant OPFS-cached typeahead input calling GET /api/suggest with keyboard navigation, didYouMean chip, and optional bounded Cox regex toggle. */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  createOpfsInstantCache,
  suggestCacheKey,
  type OpfsInstantCache,
} from '../../lib/browser/opfs-instant-cache';
import type {
  DidYouMeanSuggestion,
  SuggestResponse,
  SuggestTerm,
} from '../../lib/browser/wire-contracts';

export type TypeaheadSuggestProps = {
  id?: string;
  name?: string;
  catalogId?: string;
  dataset?: string;
  releaseSha?: string;
  value: string;
  placeholder?: string;
  regexCapable?: boolean;
  regexEnabled?: boolean;
  onRegexEnabledChange?: (enabled: boolean) => void;
  onValueChange: (next: string) => void;
  onSubmitQuery: (query: string) => void;
  didYouMean?: DidYouMeanSuggestion | null;
  cache?: OpfsInstantCache;
  fetchImpl?: typeof fetch;
  initialSuggestions?: SuggestTerm[];
  initialOpen?: boolean;
  initialActiveIndex?: number;
};

const SUGGEST_LIMIT = 8;
const SUGGEST_DEBOUNCE_MS = 120;

export function TypeaheadDropdownView({
  listboxId,
  suggestions,
  activeIndex,
  source,
  open,
  onSelect,
  didYouMean,
  onPickDidYouMean,
}: {
  listboxId: string;
  suggestions: readonly SuggestTerm[];
  activeIndex: number;
  source?: string;
  open: boolean;
  onSelect: (term: string) => void;
  didYouMean?: DidYouMeanSuggestion | null;
  onPickDidYouMean?: (suggestedQuery: string) => void;
}) {
  return (
    <>
      {open && suggestions.length > 0 && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Search suggestions"
          className="typeahead-list"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: '100%',
            zIndex: 20,
            margin: '4px 0 0',
            padding: 4,
            listStyle: 'none',
            background: 'var(--ground)',
            border: 'var(--line-begin)',
            borderRadius: 'var(--radius, 4px)',
          }}
        >
          {suggestions.map((item, idx) => {
            const selected = idx === activeIndex;
            return (
              <li
                key={item.term}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                aria-selected={selected}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onSelect(item.term);
                }}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '8px 10px',
                  cursor: 'pointer',
                  borderRadius: 'var(--radius, 4px)',
                  background: selected ? 'var(--picked)' : 'transparent',
                }}
              >
                <span>{item.term}</span>
                <span className="quiet small" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {item.df.toLocaleString('en-US')}
                </span>
              </li>
            );
          })}
          {source && (
            <li
              role="presentation"
              className="quiet"
              style={{
                padding: '4px 10px',
                fontSize: 'var(--size-tick, 0.78rem)',
              }}
            >
              Source: {source === 'memory' || source === 'opfs' ? 'instant local cache' : source}
            </li>
          )}
        </ul>
      )}
      {didYouMean?.suggestedQuery && (
        <p className="did-you-mean small" role="status" style={{ marginTop: 8 }}>
          Did you mean{' '}
          <button
            type="button"
            className="link strong"
            onClick={() => onPickDidYouMean?.(didYouMean.suggestedQuery)}
          >
            {didYouMean.suggestedQuery}
          </button>
          ?
        </p>
      )}
    </>
  );
}

export function TypeaheadSuggest({
  id = 'find',
  name = 'q',
  catalogId,
  dataset,
  releaseSha = 'current',
  value,
  placeholder,
  regexCapable = false,
  regexEnabled = false,
  onRegexEnabledChange,
  onValueChange,
  onSubmitQuery,
  didYouMean,
  cache: injectedCache,
  fetchImpl,
  initialSuggestions = [],
  initialOpen = false,
  initialActiveIndex = -1,
}: TypeaheadSuggestProps) {
  const listboxId = useId();
  const cacheRef = useRef<OpfsInstantCache | null>(injectedCache ?? null);
  const abortRef = useRef<AbortController | null>(null);
  const interactedRef = useRef(initialOpen);
  const [suggestions, setSuggestions] = useState<SuggestTerm[]>(initialSuggestions);
  const [open, setOpen] = useState(initialOpen);
  const [activeIndex, setActiveIndex] = useState(initialActiveIndex);
  const [localDidYouMean, setLocalDidYouMean] = useState<DidYouMeanSuggestion | null>(null);
  const [cacheSource, setCacheSource] = useState<string | undefined>(undefined);

  const getCache = useCallback((): OpfsInstantCache => {
    if (!cacheRef.current) {
      cacheRef.current = createOpfsInstantCache({
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }
    return cacheRef.current;
  }, [fetchImpl]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const trimmed = value.trim();
    if (regexEnabled || trimmed.length < 2) {
      abortRef.current?.abort();
      setSuggestions([]);
      setLocalDidYouMean(null);
      setOpen(false);
      setActiveIndex(-1);
      return;
    }
    const timer = setTimeout(() => {
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      const params = new URLSearchParams({
        q: trimmed.slice(0, 128),
        limit: String(SUGGEST_LIMIT),
        ...(catalogId ? { catalogId } : { catalogIds: 'all' }),
        ...(dataset ? { dataset } : {}),
      });
      const url = `/api/suggest?${params.toString()}`;
      const key = suggestCacheKey(catalogId ?? 'all', releaseSha, trimmed, dataset);
      void getCache()
        .loadJson<SuggestResponse>({
          key,
          url,
          signal: abort.signal,
          ...(releaseSha === 'current' ? { maxAgeMs: 300_000 } : {}),
          shouldCache: (v) =>
            Boolean(v) && v.degraded !== true && v.suggestSource !== 'unavailable',
        })
        .then((res) => {
          if (abort.signal.aborted) return;
          const next = Array.isArray(res.value?.suggestions) ? res.value.suggestions : [];
          setSuggestions(next);
          setLocalDidYouMean(res.value?.didYouMean ?? null);
          setCacheSource(res.source);
          setOpen(interactedRef.current && next.length > 0);
          setActiveIndex(-1);
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setSuggestions([]);
          setOpen(false);
        });
    }, SUGGEST_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [catalogId, dataset, getCache, regexEnabled, releaseSha, value]);

  const effectiveDidYouMean = didYouMean ?? localDidYouMean;

  const choose = (term: string) => {
    setOpen(false);
    setActiveIndex(-1);
    onValueChange(term);
    onSubmitQuery(term);
  };

  return (
    <div className="typeahead-wrap" style={{ position: 'relative', flex: '1 1 16rem' }}>
      <label className="field" style={{ display: 'block' }}>
        <span className="sr">Find data</span>
        <input
          id={id}
          name={name}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open && suggestions.length > 0}
          aria-controls={listboxId}
          aria-activedescendant={
            open && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined
          }
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          onChange={(event) => {
            interactedRef.current = true;
            onValueChange(event.target.value);
          }}
          onFocus={() => {
            interactedRef.current = true;
            if (suggestions.length > 0 && !regexEnabled) setOpen(true);
          }}
          onBlur={() => {
            setTimeout(() => setOpen(false), 120);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' && suggestions.length > 0) {
              event.preventDefault();
              setOpen(true);
              setActiveIndex((idx) => (idx + 1) % suggestions.length);
            } else if (event.key === 'ArrowUp' && suggestions.length > 0) {
              event.preventDefault();
              setOpen(true);
              setActiveIndex((idx) => (idx <= 0 ? suggestions.length - 1 : idx - 1));
            } else if (
              event.key === 'Enter' &&
              open &&
              activeIndex >= 0 &&
              suggestions[activeIndex]
            ) {
              event.preventDefault();
              choose(suggestions[activeIndex]!.term);
            } else if (event.key === 'Escape') {
              setOpen(false);
              setActiveIndex(-1);
            }
          }}
        />
      </label>
      {regexCapable && (
        <label className="tick small" style={{ marginTop: 6, display: 'inline-flex', gap: 6 }}>
          <input
            type="checkbox"
            checked={regexEnabled}
            onChange={(event) => onRegexEnabledChange?.(event.target.checked)}
          />
          <span>Bounded Cox regex (no backreferences, max 128 chars)</span>
        </label>
      )}
      <TypeaheadDropdownView
        listboxId={listboxId}
        suggestions={suggestions}
        activeIndex={activeIndex}
        {...(cacheSource ? { source: cacheSource } : {})}
        open={open}
        onSelect={choose}
        didYouMean={effectiveDidYouMean}
        onPickDidYouMean={(suggested) => choose(suggested)}
      />
    </div>
  );
}
