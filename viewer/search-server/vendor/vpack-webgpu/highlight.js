/**
 * Shared zero-dependency UTF-16 snippet extraction and safe `<mark>` HTML rendering.
 *
 * Extracted from `search_worker.js` so browser Web Workers and Cloudflare Workers
 * share identical Unicode codepoint windowing, surrogate-pair-safe UTF-16 offsets,
 * UTF-8 byte offsets, and strict HTML-entity escaping outside `<mark>...</mark>`.
 *
 * Contains zero mutable module-level state.
 */

const UTF8_ENCODER = new TextEncoder();
const MAX_HIGHLIGHT_PHRASES = 16;
const MAX_HIGHLIGHT_PHRASE_TOKENS = 16;
const MAX_HIGHLIGHT_TERMS = 64;
const DEFAULT_MAX_SCAN_CHARS = 65_536;

function validatePageOffsets(pageOffsets) {
  if (pageOffsets == null || pageOffsets.length === 0) return null;
  let prev = pageOffsets[0];
  if (!Number.isSafeInteger(prev) || prev < 0) {
    throw new RangeError(`pageOffsets entries must be non-negative safe integers, got ${prev}`);
  }
  for (let i = 1; i < pageOffsets.length; i++) {
    const val = pageOffsets[i];
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new RangeError(`pageOffsets entries must be non-negative safe integers, got ${val}`);
    }
    if (val < prev) {
      throw new RangeError(`pageOffsets must be non-decreasing, saw ${val} < ${prev}`);
    }
    prev = val;
  }
  return pageOffsets;
}

function bisectRight(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function prepareLowercaseWithUtf16Map(text, lowercase) {
  if (!lowercase) {
    return { prepared: text, origStarts: null, origEnds: null };
  }
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) {
    return { prepared: lowered, origStarts: null, origEnds: null };
  }
  const origStarts = [];
  const origEnds = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;
    const lowCh = text.slice(i, i + width).toLowerCase();
    for (let j = 0; j < lowCh.length; j++) {
      origStarts.push(i);
      origEnds.push(i + width);
    }
    i += width;
  }
  return { prepared: lowered, origStarts, origEnds };
}

function tokenizeUtf16Spans(prepared) {
  const spans = [];
  const tokenRe = /[\p{L}\p{N}]+/gu;
  let m;
  while ((m = tokenRe.exec(prepared)) !== null) {
    spans.push({ start: m.index, end: m.index + m[0].length, tok: m[0] });
  }
  return spans;
}

function mapUtf8SpanToPages(utf8Start, utf8End, offsets) {
  if (!offsets) return [null, null];
  const nPages = offsets.length;
  const pStart = Math.min(Math.max(1, bisectRight(offsets, Math.max(0, utf8Start))), nPages);
  const lastByte = utf8End > utf8Start ? utf8End - 1 : utf8Start;
  const pEnd = Math.min(Math.max(1, bisectRight(offsets, Math.max(0, lastByte))), nPages);
  return [pStart, pEnd];
}

function codepointBoundariesToUtf16(text, cpStart, cpEnd) {
  let u16Start = 0;
  let u16End = text.length;
  let cp = 0;
  let gotStart = cpStart <= 0;
  if (gotStart) u16Start = 0;
  for (let i = 0; i < text.length; ) {
    if (!gotStart && cp === cpStart) {
      u16Start = i;
      gotStart = true;
    }
    if (cp === cpEnd) {
      u16End = i;
      return [u16Start, u16End];
    }
    const val = text.codePointAt(i);
    i += val > 0xffff ? 2 : 1;
    cp += 1;
  }
  if (!gotStart) u16Start = text.length;
  return [u16Start, u16End];
}

function isLowSurrogate(codeUnit) {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function isHighSurrogate(codeUnit) {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * Escapes HTML special characters (`&`, `<`, `>`, `"`, `'`) to entities.
 */
export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Renders HTML with strict entity escaping outside `<mark>...</mark>` tags.
 * Normalizes, clamps, guards surrogate-pair boundaries, and merges overlapping spans.
 */
export function renderMarkedHtml(snippet, relativeSpans = []) {
  const text = String(snippet ?? "");
  if (!text) return "";
  if (!Array.isArray(relativeSpans) || relativeSpans.length === 0) {
    return escapeHtml(text);
  }
  const len = text.length;
  const clamped = [];
  for (const span of relativeSpans) {
    let rawStart;
    let rawEnd;
    if (Array.isArray(span)) {
      rawStart = span[0];
      rawEnd = span[1];
    } else if (span && typeof span === "object") {
      rawStart = span.start ?? span.utf16Start;
      rawEnd = span.end ?? span.utf16End;
    } else {
      continue;
    }
    let s = Math.max(0, Math.min(len, Math.trunc(Number(rawStart))));
    let e = Math.max(0, Math.min(len, Math.trunc(Number(rawEnd))));
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    if (s > 0 && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
      s -= 1;
    }
    if (e < len && isLowSurrogate(text.charCodeAt(e)) && isHighSurrogate(text.charCodeAt(e - 1))) {
      e += 1;
    }
    if (e > s) clamped.push([s, e]);
  }
  if (clamped.length === 0) {
    return escapeHtml(text);
  }
  clamped.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [clamped[0]];
  for (let i = 1; i < clamped.length; i++) {
    const prev = merged[merged.length - 1];
    const [s, e] = clamped[i];
    if (s <= prev[1]) {
      if (e > prev[1]) prev[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  let out = "";
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) out += escapeHtml(text.slice(cursor, s));
    out += `<mark>${escapeHtml(text.slice(s, e))}</mark>`;
    cursor = e;
  }
  if (cursor < len) out += escapeHtml(text.slice(cursor));
  return out;
}

/**
 * Splits a query string into quoted phrases and unquoted Unicode word/number tokens.
 */
export function splitQueryTermsAndPhrases(queryText) {
  const raw = String(queryText ?? "");
  if (!raw) return { phrases: [], terms: [] };
  const phrases = [];
  const quotedRe = /"([^"]*)"/g;
  let m;
  while ((m = quotedRe.exec(raw)) !== null) {
    const p = m[1].trim();
    if (p) phrases.push(p);
  }
  const unquoted = raw.replace(/"([^"]*)"/g, " ");
  const terms = tokenizeUtf16Spans(unquoted).map((t) => t.tok);
  return { phrases, terms };
}

/**
 * Pure-JS mirror of `search_post.highlight_document`: emits exact UTF-16 code-unit offsets
 * (DOM `String.slice()` safe, incl. non-BMP surrogate pairs like `🛰️` = 3 UTF-16 units / 7 UTF-8 bytes)
 * AND exact UTF-8 byte offsets mapped via `pageOffsets`.
 */
export function highlightDocumentUtf16(
  text,
  {
    terms = [],
    phrases = [],
    pageOffsets = null,
    snippetChars = 240,
    maxSpans = 16,
    lowercase = true,
    maxScanChars = DEFAULT_MAX_SCAN_CHARS,
  } = {},
) {
  const docText = String(text ?? "");
  const offsets = validatePageOffsets(pageOffsets);
  const rawSnippet = snippetChars == null ? NaN : Number(snippetChars);
  const effSnippet = Number.isFinite(rawSnippet) ? Math.max(1, Math.trunc(rawSnippet)) : 240;
  const rawMaxSpans = maxSpans == null ? NaN : Number(maxSpans);
  const effMaxSpans = Number.isFinite(rawMaxSpans) ? Math.max(0, Math.trunc(rawMaxSpans)) : 16;
  const rawMaxScan = maxScanChars == null ? NaN : Number(maxScanChars);
  const effMaxScanChars =
    Number.isFinite(rawMaxScan) && rawMaxScan > 0 ? Math.trunc(rawMaxScan) : DEFAULT_MAX_SCAN_CHARS;

  // Deduplicate and bound phrases/terms before scanning document text.
  const normPhrases = [];
  const seenPhraseKeys = new Set();
  for (const phrase of phrases || []) {
    if (normPhrases.length >= MAX_HIGHLIGHT_PHRASES) break;
    const pPrep = lowercase ? String(phrase ?? "").toLowerCase() : String(phrase ?? "");
    const pToks = tokenizeUtf16Spans(pPrep).map((t) => t.tok);
    if (pToks.length === 0 || pToks.length > MAX_HIGHLIGHT_PHRASE_TOKENS) continue;
    const pKey = pToks.join("\0");
    if (seenPhraseKeys.has(pKey)) continue;
    seenPhraseKeys.add(pKey);
    normPhrases.push(pToks);
  }

  const termSet = new Set();
  for (const term of terms || []) {
    if (termSet.size >= MAX_HIGHLIGHT_TERMS) break;
    const tPrep = lowercase ? String(term ?? "").toLowerCase() : String(term ?? "");
    for (const tk of tokenizeUtf16Spans(tPrep)) {
      if (termSet.size >= MAX_HIGHLIGHT_TERMS) break;
      termSet.add(tk.tok);
    }
  }

  // Empty-query fast path: slice first effSnippet codepoints without lowercasing or tokenizing.
  if (normPhrases.length === 0 && termSet.size === 0) {
    let we = docText.length;
    let cp = 0;
    for (let i = 0; i < docText.length; ) {
      if (cp === effSnippet) {
        we = i;
        break;
      }
      const val = docText.codePointAt(i);
      i += val > 0xffff ? 2 : 1;
      cp += 1;
    }
    const snippet = docText.slice(0, we);
    const snipU8E = UTF8_ENCODER.encode(snippet).byteLength;
    const [snipPS, snipPE] = mapUtf8SpanToPages(0, snipU8E, offsets);
    return {
      snippet,
      snippetUtf16Start: 0,
      snippetUtf16End: we,
      snippetUtf8Start: 0,
      snippetUtf8End: snipU8E,
      pageStart: snipPS,
      pageEnd: snipPE,
      spans: [],
      relativeSpans: [],
    };
  }

  let scanLimit = Math.min(docText.length, effMaxScanChars);
  if (
    scanLimit > 0 &&
    scanLimit < docText.length &&
    isLowSurrogate(docText.charCodeAt(scanLimit)) &&
    isHighSurrogate(docText.charCodeAt(scanLimit - 1))
  ) {
    scanLimit -= 1;
  }
  const scanText = scanLimit < docText.length ? docText.slice(0, scanLimit) : docText;

  const { prepared, origStarts, origEnds } = prepareLowercaseWithUtf16Map(scanText, Boolean(lowercase));
  const docTokens = tokenizeUtf16Spans(prepared);
  const rawHits = [];
  const hitCap = Math.max(effMaxSpans * 2, 32);

  for (const pToks of normPhrases) {
    let found = 0;
    for (let i = 0; i <= docTokens.length - pToks.length && found < hitCap; ) {
      let ok = true;
      for (let j = 0; j < pToks.length; j++) {
        if (docTokens[i + j].tok !== pToks[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const s = docTokens[i].start;
        const e = docTokens[i + pToks.length - 1].end;
        const os = origStarts ? origStarts[s] : s;
        const oe = origEnds && e > s ? origEnds[e - 1] : e;
        rawHits.push({ start: os, end: oe, kind: "phrase" });
        found += 1;
        i += pToks.length;
      } else {
        i += 1;
      }
    }
  }

  if (termSet.size > 0) {
    const perTermCounts = new Map();
    for (let i = 0; i < docTokens.length; i++) {
      const dt = docTokens[i];
      if (!termSet.has(dt.tok)) continue;
      const cnt = perTermCounts.get(dt.tok) ?? 0;
      if (cnt >= hitCap) continue;
      perTermCounts.set(dt.tok, cnt + 1);
      const os = origStarts ? origStarts[dt.start] : dt.start;
      const oe = origEnds && dt.end > dt.start ? origEnds[dt.end - 1] : dt.end;
      rawHits.push({ start: os, end: oe, kind: "term" });
    }
  }

  rawHits.sort((a, c) => {
    const ka = a.kind === "phrase" ? 0 : 1;
    const kc = c.kind === "phrase" ? 0 : 1;
    if (ka !== kc) return ka - kc;
    if (a.start !== c.start) return a.start - c.start;
    return (c.end - c.start) - (a.end - a.start);
  });

  const chosen = [];
  for (const h of rawHits) {
    if (chosen.length >= effMaxSpans) break;
    if (h.end <= h.start) continue;
    let overlaps = false;
    for (const prev of chosen) {
      if (h.start < prev.end && h.end > prev.start) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) chosen.push(h);
  }
  chosen.sort((a, c) => (a.start !== c.start ? a.start - c.start : a.end - c.end));

  // Center snippet window using Unicode codepoint counts to match Python `search_post.py` exactly.
  const u16ToCp = new Map();
  let totalCp = 0;
  const needCp = new Set([0, scanText.length]);
  for (const s of chosen) {
    needCp.add(s.start);
    needCp.add(s.end);
  }
  for (let i = 0; i < scanText.length; ) {
    if (needCp.has(i)) u16ToCp.set(i, totalCp);
    const val = scanText.codePointAt(i);
    i += val > 0xffff ? 2 : 1;
    totalCp += 1;
  }
  u16ToCp.set(scanText.length, totalCp);

  let wsCp = 0;
  let weCp = Math.min(totalCp, effSnippet);
  if (chosen.length > 0) {
    const anchor = chosen.find((s) => s.kind === "phrase") ?? chosen[0];
    const aStartCp = u16ToCp.get(anchor.start) ?? 0;
    const aEndCp = u16ToCp.get(anchor.end) ?? totalCp;
    const spanLenCp = aEndCp - aStartCp;
    if (spanLenCp >= effSnippet) {
      wsCp = aStartCp;
      weCp = Math.min(totalCp, aStartCp + effSnippet);
    } else {
      const pad = Math.floor((effSnippet - spanLenCp) / 2);
      wsCp = Math.max(0, aStartCp - pad);
      weCp = Math.min(totalCp, wsCp + effSnippet);
      if (weCp - wsCp < effSnippet && wsCp > 0) {
        wsCp = Math.max(0, weCp - effSnippet);
      }
    }
  }
  const [ws, we] = codepointBoundariesToUtf16(scanText, wsCp, weCp);

  const ptSet = new Set([ws, we]);
  for (const s of chosen) {
    ptSet.add(s.start);
    ptSet.add(s.end);
  }
  const pts = Array.from(ptSet).sort((a, c) => a - c);
  const u8At = new Map();
  let curU16 = 0;
  let curU8 = 0;
  for (const pt of pts) {
    if (pt > curU16) {
      curU8 += UTF8_ENCODER.encode(docText.slice(curU16, pt)).byteLength;
      curU16 = pt;
    }
    u8At.set(pt, curU8);
  }

  const snipU8S = u8At.get(ws);
  const snipU8E = u8At.get(we);
  const [snipPS, snipPE] = mapUtf8SpanToPages(snipU8S, snipU8E, offsets);

  const spans = [];
  const relativeSpans = [];
  for (const s of chosen) {
    const u8S = u8At.get(s.start);
    const u8E = u8At.get(s.end);
    const [pS, pE] = mapUtf8SpanToPages(u8S, u8E, offsets);
    spans.push({
      utf16Start: s.start,
      utf16End: s.end,
      utf8Start: u8S,
      utf8End: u8E,
      pageStart: pS,
      pageEnd: pE,
      kind: s.kind,
    });
    if (s.end > ws && s.start < we) {
      const rs = Math.max(s.start, ws) - ws;
      const re = Math.min(s.end, we) - ws;
      if (re > rs) relativeSpans.push([rs, re]);
    }
  }

  return {
    snippet: docText.slice(ws, we),
    snippetUtf16Start: ws,
    snippetUtf16End: we,
    snippetUtf8Start: snipU8S,
    snippetUtf8End: snipU8E,
    pageStart: snipPS,
    pageEnd: snipPE,
    spans,
    relativeSpans,
  };
}
