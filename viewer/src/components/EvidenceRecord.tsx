import { useEffect, useMemo, useRef, useState } from 'react';
import { exactObjectEntries, exactStringify, isExactNumber, isObject } from '../domain/exact';
import type { CatalogSnapshot, EvidenceResult, RecordRef } from '../domain/types';
import { request } from '../lib/client';
import { Notice, Raw, RecordLink } from './Primitives';

type FormattedLine = {
  lineNumber: number;
  text: string;
  highlighted: boolean;
};

type FormattedDocument = {
  format: 'xml' | 'json' | 'text';
  lines: FormattedLine[];
  rawText: string;
  truncated: boolean;
  matchCount: number;
  locatorSummary?: string;
};

const MAX_DISPLAY_CHARS = 131072;
const MAX_READABLE_LINES = 1500;
const MAX_CONTAINER_HIGHLIGHT_LINES = 12;

function extractLocatorPointer(locator: unknown): string | undefined {
  if (typeof locator === 'string' && locator.trim()) return locator.trim();
  if (!isObject(locator)) return undefined;
  const details = isObject(locator.details) ? locator.details : undefined;
  const candidates = [
    details?.pointer,
    details?.xpath,
    details?.path,
    locator.pointer,
    locator.xpath,
    locator.json_pointer,
    locator.clerk_pointer,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const raw = candidate.trim();
      if (raw.startsWith('#/')) {
        try {
          return decodeURIComponent(raw.slice(1));
        } catch {
          return raw.slice(1);
        }
      }
      return raw;
    }
  }
  return undefined;
}

function describeLocator(locator: unknown): string | undefined {
  if (typeof locator === 'string' && locator.trim()) return locator.trim();
  if (!isObject(locator)) return undefined;
  const pointer = extractLocatorPointer(locator);
  const kind = typeof locator.kind === 'string' ? locator.kind : undefined;
  const details = isObject(locator.details) ? locator.details : undefined;
  if (pointer && kind) return `${kind}: ${pointer}`;
  if (pointer) return pointer;
  if (
    details &&
    typeof details.startChar === 'number' &&
    typeof details.endChar === 'number'
  ) {
    return `${kind ?? 'text'}: chars ${details.startChar}–${details.endChar}`;
  }
  if (
    details &&
    typeof details.startByte === 'number' &&
    typeof details.endByte === 'number'
  ) {
    return `${kind ?? 'bytes'}: bytes ${details.startByte}–${details.endByte}`;
  }
  if (details) {
    const pairs = Object.entries(details)
      .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
      .slice(0, 3)
      .map(([k, v]) => `${k}=${v}`);
    if (pairs.length) return `${kind ? `${kind}: ` : ''}${pairs.join(', ')}`;
  }
  return kind;
}

function extractRawTextCandidate(document: unknown): string | undefined {
  if (typeof document === 'string') return document;
  if (isObject(document)) {
    const entries = exactObjectEntries(document);
    if (entries.length === 1 && typeof entries[0][1] === 'string') {
      const key = entries[0][0];
      if (key === 'text' || key === 'xml' || key === 'content' || key === 'body') {
        return entries[0][1];
      }
    }
  }
  return undefined;
}

function isXmlString(text: string, locator?: unknown): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('<')) return true;
  if (isObject(locator) && (locator.rendition === 'xml' || locator.kind === 'clerk_pointer')) {
    return trimmed.includes('<');
  }
  return false;
}

type XmlSegment = { tag: string; index?: number };

function parseXmlPointer(pointer: string): XmlSegment[] {
  return pointer
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = /^([^\[\]]+)(?:\[(\d+)\])?$/.exec(part);
      if (!match) return { tag: part };
      return {
        tag: match[1],
        index: match[2] ? Number(match[2]) : undefined,
      };
    });
}

function tokenizeXmlLines(xml: string): string[] {
  const normalized = xml.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  // Always split adjacent tags cleanly so multi-tag XML lines match locator paths accurately
  const tokens = normalized.replace(/>\s*</g, '>\n<').split('\n');
  const out: string[] = [];
  let depth = 0;
  for (const raw of tokens) {
    const line = raw.trim();
    if (!line) continue;
    const isClosing = /^<\//.test(line);
    const isSelfClosing = /\/>$/.test(line) || /^<\?/.test(line) || /^<!/.test(line);
    const hasInlineClose = /^<([^/\s>!?]+)[^>]*>.*<\/\1>$/.test(line);
    if (isClosing) depth = Math.max(0, depth - 1);
    out.push(`${'  '.repeat(depth)}${line}`);
    if (!isClosing && !isSelfClosing && !hasInlineClose && /^<[^/\s>!?]/.test(line)) {
      depth += 1;
    }
  }
  return out;
}

function formatXmlDocument(xml: string, locator: unknown): FormattedDocument {
  const rawSlice = xml.slice(0, MAX_DISPLAY_CHARS);
  const allLines = tokenizeXmlLines(rawSlice);
  const truncated = xml.length > MAX_DISPLAY_CHARS || allLines.length > MAX_READABLE_LINES;
  const visible = allLines.slice(0, MAX_READABLE_LINES);

  const pointer = extractLocatorPointer(locator);
  const segments = pointer ? parseXmlPointer(pointer) : [];
  const details = isObject(locator) && isObject(locator.details) ? locator.details : undefined;
  const detailNeedles = details
    ? Object.entries(details)
        .filter(([k, v]) => k !== 'pointer' && k !== 'xpath' && typeof v === 'string' && v.trim())
        .map(([, v]) => String(v).trim())
    : [];

  const highlightedLineIdx = new Set<number>();
  if (segments.length > 0) {
    const stack: { tag: string; childCounts: Map<string, number> }[] = [];
    let activeMatchDepth: number | null = null;
    for (let i = 0; i < visible.length; i++) {
      const trimmed = visible[i].trim();
      const openMatch = /^<([A-Za-z_][\w:.-]*)(?=[\s/>])/.exec(trimmed);
      const closeMatch = /^<\/([A-Za-z_][\w:.-]*)\s*>/.exec(trimmed);
      const selfClosing = /\/>$/.test(trimmed);
      const inlineClosed = openMatch ? new RegExp(`</${openMatch[1]}\\s*>$`).test(trimmed) : false;

      if (openMatch) {
        const tag = openMatch[1];
        const parent = stack[stack.length - 1];
        const siblingCount = parent ? (parent.childCounts.get(tag) ?? 0) + 1 : 1;
        if (parent) parent.childCounts.set(tag, siblingCount);

        const candidatePath = [...stack.map((s) => s.tag), tag];
        const pathMatches =
          candidatePath.length >= segments.length &&
          segments.every((seg, idx) => {
            const offset = candidatePath.length - segments.length + idx;
            if (candidatePath[offset] !== seg.tag) return false;
            if (idx === segments.length - 1 && seg.index !== undefined) {
              return siblingCount === seg.index;
            }
            return true;
          });

        if (activeMatchDepth === null && pathMatches) {
          activeMatchDepth = stack.length + 1;
        }
        if (activeMatchDepth !== null) {
          highlightedLineIdx.add(i);
        }
        if (!selfClosing && !inlineClosed) {
          stack.push({ tag, childCounts: new Map() });
        } else if (activeMatchDepth === stack.length + 1) {
          activeMatchDepth = null;
        }
      } else if (closeMatch) {
        if (activeMatchDepth !== null) {
          highlightedLineIdx.add(i);
        }
        const closingTag = closeMatch[1];
        while (stack.length > 0) {
          const popped = stack.pop()!;
          if (activeMatchDepth !== null && stack.length + 1 <= activeMatchDepth) {
            if (stack.length + 1 === activeMatchDepth && popped.tag === closingTag) {
              activeMatchDepth = null;
            }
          }
          if (popped.tag === closingTag) break;
        }
      } else if (activeMatchDepth !== null) {
        highlightedLineIdx.add(i);
      }
    }
  }

  // Fallback: match detail identifiers (e.g. member_id / vote_id) or leaf tag name
  if (highlightedLineIdx.size === 0 && detailNeedles.length > 0) {
    for (let i = 0; i < visible.length; i++) {
      if (detailNeedles.some((needle) => visible[i].includes(needle))) {
        highlightedLineIdx.add(i);
      }
    }
  }
  if (highlightedLineIdx.size === 0 && segments.length > 0) {
    const leafTag = segments[segments.length - 1].tag;
    const tagRe = new RegExp(`<${leafTag}(?=[\\s/>])`);
    for (let i = 0; i < visible.length; i++) {
      if (tagRe.test(visible[i])) {
        highlightedLineIdx.add(i);
        break;
      }
    }
  }

  // Cap root/container highlights (e.g. /rollcall-vote) to opening header lines instead of painting 1,500 lines
  const rawMatchList = [...highlightedLineIdx].sort((a, b) => a - b);
  const cappedHighlightIdx = new Set(
    rawMatchList.length > MAX_CONTAINER_HIGHLIGHT_LINES
      ? rawMatchList.slice(0, MAX_CONTAINER_HIGHLIGHT_LINES)
      : rawMatchList,
  );

  const lines: FormattedLine[] = visible.map((text, index) => ({
    lineNumber: index + 1,
    text,
    highlighted: cappedHighlightIdx.has(index),
  }));

  return {
    format: 'xml',
    lines,
    rawText: xml,
    truncated,
    matchCount: rawMatchList.length,
    locatorSummary: describeLocator(locator),
  };
}

function escapeJsonPointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function formatJsonScalar(value: unknown): string {
  if (isExactNumber(value)) return value.$number;
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(value) ?? 'null';
}

function formatJsonDocument(document: unknown, locator: unknown): FormattedDocument {
  const rawPointer = extractLocatorPointer(locator);
  const targetPointer =
    rawPointer && rawPointer.startsWith('/') ? rawPointer.replace(/\/+$/, '') || '/' : undefined;

  const lines: FormattedLine[] = [];
  let truncated = false;

  const isPathHighlighted = (pointer: string): boolean => {
    if (!targetPointer) return false;
    if (targetPointer === '/') return pointer === '';
    return pointer === targetPointer || pointer.startsWith(`${targetPointer}/`);
  };

  const pushLine = (text: string, pointer: string) => {
    if (lines.length >= MAX_READABLE_LINES) {
      truncated = true;
      return;
    }
    lines.push({
      lineNumber: lines.length + 1,
      text,
      highlighted: isPathHighlighted(pointer),
    });
  };

  const writeValue = (
    value: unknown,
    pointer: string,
    indent: number,
    prefix: string,
    suffix: string,
  ) => {
    if (lines.length >= MAX_READABLE_LINES) {
      truncated = true;
      return;
    }
    const pad = '  '.repeat(indent);
    if (Array.isArray(value)) {
      if (value.length === 0) {
        pushLine(`${pad}${prefix}[]${suffix}`, pointer);
        return;
      }
      pushLine(`${pad}${prefix}[`, pointer);
      for (let i = 0; i < value.length; i++) {
        const itemPointer = `${pointer}/${i}`;
        const itemSuffix = i < value.length - 1 ? ',' : '';
        writeValue(value[i], itemPointer, indent + 1, '', itemSuffix);
        if (truncated) break;
      }
      pushLine(`${pad}]${suffix}`, pointer);
      return;
    }
    if (isObject(value) && !isExactNumber(value)) {
      const entries = exactObjectEntries(value);
      if (entries.length === 0) {
        pushLine(`${pad}${prefix}{}${suffix}`, pointer);
        return;
      }
      pushLine(`${pad}${prefix}{`, pointer);
      for (let i = 0; i < entries.length; i++) {
        const [k, v] = entries[i];
        const childPointer = `${pointer}/${escapeJsonPointerToken(k)}`;
        const childSuffix = i < entries.length - 1 ? ',' : '';
        writeValue(v, childPointer, indent + 1, `${JSON.stringify(k)}: `, childSuffix);
        if (truncated) break;
      }
      pushLine(`${pad}}${suffix}`, pointer);
      return;
    }
    pushLine(`${pad}${prefix}${formatJsonScalar(value)}${suffix}`, pointer);
  };

  writeValue(document, '', 0, '', '');

  const rawText = exactStringify(document);
  if (rawText.length > MAX_DISPLAY_CHARS) truncated = true;
  const matchedIndices = lines
    .map((line, idx) => (line.highlighted ? idx : -1))
    .filter((idx) => idx >= 0);
  const matchCount = matchedIndices.length;
  // Cap root/container highlights (e.g. /data) to top summary lines so the highlight remains scannable
  if (matchedIndices.length > MAX_CONTAINER_HIGHLIGHT_LINES) {
    const keep = new Set(matchedIndices.slice(0, MAX_CONTAINER_HIGHLIGHT_LINES));
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].highlighted && !keep.has(i)) {
        lines[i] = { ...lines[i], highlighted: false };
      }
    }
  }

  return {
    format: 'json',
    lines,
    rawText,
    truncated,
    matchCount,
    locatorSummary: describeLocator(locator),
  };
}

function formatPrimaryDocument(document: unknown, locator: unknown): FormattedDocument {
  const rawCandidate = extractRawTextCandidate(document);
  if (rawCandidate !== undefined) {
    if (isXmlString(rawCandidate, locator)) {
      return formatXmlDocument(rawCandidate, locator);
    }
    const lines = rawCandidate
      .slice(0, MAX_DISPLAY_CHARS)
      .replace(/\r\n?/g, '\n')
      .split('\n');
    const truncated = rawCandidate.length > MAX_DISPLAY_CHARS || lines.length > MAX_READABLE_LINES;
    const pointer = extractLocatorPointer(locator);
    return {
      format: 'text',
      lines: lines.slice(0, MAX_READABLE_LINES).map((text, idx) => ({
        lineNumber: idx + 1,
        text,
        highlighted: Boolean(pointer && text.includes(pointer)),
      })),
      rawText: rawCandidate,
      truncated,
      matchCount: pointer
        ? lines.slice(0, MAX_READABLE_LINES).filter((l) => l.includes(pointer)).length
        : 0,
      locatorSummary: describeLocator(locator),
    };
  }
  return formatJsonDocument(document, locator);
}

/** Evidence content is loaded only through the selected owner's exact-record reader. */
export function EvidenceRecord({
  snapshot,
  record,
  label = 'View publisher evidence',
  purpose = 'evidence',
  compact = false,
  active = true,
  locator,
  defaultOpen = false,
}: {
  snapshot: CatalogSnapshot;
  record?: RecordRef;
  label?: string;
  purpose?: 'evidence' | 'original';
  compact?: boolean;
  active?: boolean;
  locator?: unknown;
  defaultOpen?: boolean;
}) {
  const [result, setResult] = useState<EvidenceResult>();
  const [error, setError] = useState('');
  const [errorDetails, setErrorDetails] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [viewMode, setViewMode] = useState<'readable' | 'raw'>('readable');
  const controller = useRef<AbortController>(null);
  const firstHighlightedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setResult(undefined);
    setError('');
    setLoading(false);
    setViewMode('readable');
    return () => controller.current?.abort();
  }, [snapshot.identity.catalogSha256, record?.uri, record?.sha256]);

  useEffect(() => {
    if (!active && loading) {
      controller.current?.abort();
      setLoading(false);
      setError('The viewer stopped waiting for this evidence file. Open it again to retry.');
    }
  }, [active, loading]);

  const formatted = useMemo(
    () => (defaultOpen && result ? formatPrimaryDocument(result.document, locator) : undefined),
    [defaultOpen, result, locator],
  );

  useEffect(() => {
    if (defaultOpen && viewMode === 'readable' && formatted?.matchCount && firstHighlightedRef.current) {
      firstHighlightedRef.current.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  }, [defaultOpen, viewMode, formatted]);

  async function inspect() {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setLoading(true);
    setError('');
    setResult(undefined);
    setErrorDetails(undefined);
    try {
      const value = await request<EvidenceResult>('/api/evidence', abort.signal, {
        catalogId: snapshot.id,
        catalogSha256: snapshot.identity.catalogSha256,
        record,
      });
      if (!abort.signal.aborted) {
        if (value.record?.uri !== record?.uri || value.record?.sha256 !== record?.sha256)
          throw new Error('The returned file identity does not match the requested record.');
        setResult(value);
      }
    } catch (e) {
      if (!abort.signal.aborted) {
        const failure = e as Error & { code?: string; technicalMessage?: string };
        setError(failure.message);
        setErrorDetails({
          code: failure.code,
          message: failure.technicalMessage ?? failure.message,
        });
      }
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  const rawLabel = purpose === 'original' ? 'View retained original' : 'View evidence document';
  const digestPreview = record?.sha256 ? `${record.sha256.slice(0, 12)}…` : undefined;

  return (
    <div className="owner-evidence">
      {compact ? (
        <details>
          <summary>Exact source reference</summary>
          <RecordLink record={record} />
        </details>
      ) : (
        <RecordLink record={record} />
      )}
      {record && (!snapshot.capabilities.evidence || !record.sha256) && (
        <p className="muted">
          {!snapshot.capabilities.evidence
            ? 'This portal cannot open the evidence file. Its recorded reference is shown above.'
            : 'This record has no file fingerprint, so this portal cannot verify and open its evidence file.'}
        </p>
      )}
      {snapshot.capabilities.evidence && record?.sha256 && (
        <>
          <button className="text-button" disabled={loading} onClick={() => void inspect()}>
            {loading
              ? 'Opening evidence file…'
              : result
                ? purpose === 'original'
                  ? 'Reload retained original'
                  : 'Reload publisher evidence'
                : label}
          </button>
          {error && (
            <Notice title="Evidence could not be loaded" kind="error">
              {error}
              <Raw value={errorDetails} label="Error details" />
            </Notice>
          )}
          {result && (
            <>
              <p role="status">
                {purpose === 'original'
                  ? 'Original file matches its recorded fingerprint. This confirms file identity; it does not establish source completeness or current publisher state.'
                  : 'Evidence file matches its recorded fingerprint. This confirms the file’s identity; its contents describe what was checked.'}{' '}
                {result.scope}
              </p>
              {defaultOpen && formatted ? (
                <div className="primary-source-viewer">
                  <div className="primary-source-header">
                    <div className="primary-source-badges">
                      <span className="verified-pill" title={result.record.sha256}>
                        ✓ SHA-256 verified{digestPreview ? ` · ${digestPreview}` : ''}
                      </span>
                      {formatted.locatorSummary && (
                        <span
                          className={`locator-pill${formatted.matchCount > 0 ? ' matched' : ''}`}
                        >
                          Locator: <code>{formatted.locatorSummary}</code>
                          {formatted.matchCount > 0
                            ? ` (${formatted.matchCount} ${formatted.matchCount === 1 ? 'line' : 'lines'})`
                            : ''}
                        </span>
                      )}
                    </div>
                    <div className="source-view-switch" role="group" aria-label="Document view mode">
                      <button
                        type="button"
                        aria-pressed={viewMode === 'readable'}
                        onClick={() => setViewMode('readable')}
                      >
                        Readable view
                      </button>
                      <button
                        type="button"
                        aria-pressed={viewMode === 'raw'}
                        onClick={() => setViewMode('raw')}
                      >
                        {rawLabel}
                      </button>
                    </div>
                  </div>
                  {viewMode === 'readable' ? (
                    <div
                      className="doc-lines"
                      role="region"
                      aria-label="Formatted primary source document"
                      tabIndex={0}
                    >
                      {(() => {
                        let firstAssigned = false;
                        return formatted.lines.map((line) => {
                          const attachRef = line.highlighted && !firstAssigned;
                          if (attachRef) firstAssigned = true;
                          return (
                            <div
                              key={line.lineNumber}
                              ref={attachRef ? firstHighlightedRef : undefined}
                              className={`doc-line${line.highlighted ? ' is-highlighted' : ''}`}
                            >
                              <span className="doc-line-num" aria-hidden="true">
                                {line.lineNumber}
                              </span>
                              <span className="doc-line-text">{line.text || ' '}</span>
                            </div>
                          );
                        });
                      })()}
                      {formatted.truncated && (
                        <p className="doc-truncated muted">
                          Preview limited to {MAX_READABLE_LINES} lines / 131,072 characters.
                          {formatted.matchCount === 0 && formatted.locatorSummary
                            ? ' Locator target may appear beyond this preview limit.'
                            : ''}
                        </p>
                      )}
                    </div>
                  ) : (
                    <>
                      <pre
                        className="primary-source-raw"
                        tabIndex={0}
                        aria-label="Raw primary source document"
                      >
                        {formatted.rawText.slice(0, MAX_DISPLAY_CHARS)}
                      </pre>
                      {formatted.rawText.length > MAX_DISPLAY_CHARS && (
                        <p className="muted">
                          Preview limited to 131,072 characters. The full value is not shown here.
                        </p>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <Raw value={result.document} label={rawLabel} />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
