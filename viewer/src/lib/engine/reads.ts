/** What the engine may download. It reads files in parts, and a large file never comes down whole. */

/** The engine reads a file smaller than this in one go. */
const mostWhole = 2 ** 20;

/**
 * Goes in front of the engine's own code in its worker. The engine reads files there, where the page can't see how
 * much, so each answer's size is told on `channel`. When a request for part of a file fails, the engine falls back to
 * downloading the whole file, however large, and nothing can stop that half-way. So it's refused before it starts. The
 * engine asks for a file's size first and never does that for its own parts, which are still loaded whole.
 */
export const watchReads = (channel: string) => `{
const tell = new BroadcastChannel(${JSON.stringify(channel)});
const sizes = new Map();
const asked = new WeakMap();
const { open, setRequestHeader, send } = XMLHttpRequest.prototype;
XMLHttpRequest.prototype.open = function (method, url, ...rest) {
  asked.set(this, { method, url: String(url), part: false });
  return open.call(this, method, url, ...rest);
};
XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
  if (/^range$/i.test(name)) asked.get(this).part = true;
  return setRequestHeader.call(this, name, value);
};
XMLHttpRequest.prototype.send = function (...sent) {
  const { method, url, part } = asked.get(this);
  if (method === 'HEAD') sizes.set(url, Infinity);
  if (method === 'GET' && !part && sizes.get(url) >= ${mostWhole})
    throw new Error('This file is too large to download whole, and its server didn’t send part of it.');
  this.addEventListener('loadend', () => {
    let size = 0;
    try {
      size = this.response?.byteLength ?? this.response?.length ?? 0;
      const whole = Number(this.getResponseHeader('Content-Length'));
      if (method === 'HEAD' && /^20[06]$/.test(this.status) && whole > 0) sizes.set(url, whole);
    } catch {}
    tell.postMessage(size);
  });
  return send.apply(this, sent);
};
}`;

const checked = new Map<string, Promise<void>>();

/** A server that ignores the wish for a part answers with everything. Here that can be cut off, and in the engine it can't. */
async function checkParts(url: string): Promise<void> {
  const cut = new AbortController();
  try {
    /* Firefox answers from its cache without the part that was asked for, so the cache is left out. */
    const { status } = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      signal: cut.signal,
    });
    if (status === 200)
      throw new Error(`${new URL(url).host} can’t send part of a file, so none is read here.`);
  } finally {
    cut.abort();
  }
}

/** Refuses files whose server sends them only whole. Each server is asked once. */
export async function mustSendParts(urls: string[]): Promise<void> {
  const servers = new Map(urls.map((url) => [new URL(url).origin, url]));
  await Promise.all(
    [...servers].map(([origin, url]) => {
      const check = checked.get(origin) ?? checkParts(url);
      checked.set(origin, check);
      check.catch(() => checked.delete(origin));
      return check;
    }),
  );
}
