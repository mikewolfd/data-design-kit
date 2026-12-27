/**
 * Pure Web Standards strict JSON object decoder rejecting duplicate keys and
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 *
 * Dependency tier: zero imports, zero WASM; shared leaf helper for
 * `macro_routes.mjs`, `resolve_routes.mjs`, and `worker.mjs`.
 */

const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_JSON_DEPTH = 128;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Checks a JSON string for duplicate object keys, prototype-pollution keys (`__proto__`,
 * `constructor`, `prototype`), excessive nesting depth, or trailing tokens. Throws on
 * malformed syntax.
 */
export function hasDuplicateJsonObjectKeys(text) {
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i += 1;
      else break;
    }
  };
  const readString = () => {
    if (text[i] !== '"') {
      throw new Error("Expected '\"' in JSON string");
    }
    i += 1;
    const start = i;
    let escaped = false;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        escaped = true;
        i += 2;
        continue;
      }
      if (ch === '"') {
        const raw = text.slice(start, i);
        i += 1;
        return escaped ? JSON.parse(`"${raw}"`) : raw;
      }
      i += 1;
    }
    throw new Error("Unterminated JSON string");
  };
  const scan = (depth) => {
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      if (depth >= MAX_JSON_DEPTH) {
        throw new Error(`JSON nesting depth exceeded (${MAX_JSON_DEPTH})`);
      }
      i += 1;
      skipWs();
      const seen = new Set();
      if (text[i] === "}") {
        i += 1;
        return false;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (seen.has(key) || FORBIDDEN_JSON_KEYS.has(key)) return true;
        seen.add(key);
        skipWs();
        if (text[i] !== ":") throw new Error("Expected ':' in JSON object");
        i += 1;
        if (scan(depth + 1)) return true;
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          return false;
        }
        throw new Error("Malformed JSON object");
      }
      throw new Error("Unterminated JSON object");
    }
    if (ch === "[") {
      if (depth >= MAX_JSON_DEPTH) {
        throw new Error(`JSON nesting depth exceeded (${MAX_JSON_DEPTH})`);
      }
      i += 1;
      skipWs();
      if (text[i] === "]") {
        i += 1;
        return false;
      }
      while (i < n) {
        if (scan(depth + 1)) return true;
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          return false;
        }
        throw new Error("Malformed JSON array");
      }
      throw new Error("Unterminated JSON array");
    }
    if (ch === '"') {
      readString();
      return false;
    }
    const start = i;
    while (i < n) {
      const c = text[i];
      if (
        c === "," ||
        c === "}" ||
        c === "]" ||
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r"
      ) {
        break;
      }
      i += 1;
    }
    if (i === start) {
      throw new Error("Unexpected token in JSON");
    }
    return false;
  };
  const found = scan(0);
  if (found) return true;
  skipWs();
  if (i !== n) {
    throw new Error("Trailing tokens in JSON");
  }
  return false;
}

/**
 * Decodes strict UTF-8 JSON bytes rejecting duplicate keys and prototype-pollution keys.
 */
export function parseStrictJsonBytes(bytes, label, errorFactory = (msg) => new Error(msg)) {
  let text;
  let parsed;
  try {
    text = UTF8_DECODER_FATAL.decode(bytes);
    parsed = JSON.parse(text);
    if (hasDuplicateJsonObjectKeys(text)) {
      throw new Error("duplicate or forbidden JSON key");
    }
  } catch (err) {
    throw errorFactory(`Corrupt ${label} JSON: ${err?.message || String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw errorFactory(`${label} JSON must be an object.`);
  }
  return parsed;
}
