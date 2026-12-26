/** The public website a published list states for a catalog. */
import { isObject } from '../domain/exact';
import type { Website } from '../domain/types';

const text = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= most;

/** An address a reader can be sent to. One with a name or password in it can pass for another site. */
function address(value: unknown): value is string {
  if (!text(value, 500) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}

function website(raw: unknown): Website | undefined {
  if (!isObject(raw)) return undefined;
  const { url, title, description, logo } = raw;
  if (!address(url) || !text(title, 100)) return undefined;
  return {
    url,
    title,
    ...(text(description, 300) ? { description } : {}),
    ...(address(logo) ? { logo } : {}),
  };
}

/** Reads the websites of a published list by catalog. One that can't be trusted is left out, and its catalog still opens. */
export function readWebsites(value: unknown): Map<string, Website> {
  if (!isObject(value)) return new Map();
  return new Map(
    Object.entries(value).flatMap(([catalog, raw]) => {
      const site = website(raw);
      return site ? [[catalog, site] as const] : [];
    }),
  );
}

const LINKED = /\[([^[\]]+)\]\(([^()\s]+)\)/g;

/** A description in parts: plain words, and the names in it written as `[name](https://…)`. A bad address leaves the name as plain words. */
export function describedBy(description: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let at = 0;
  for (const match of description.matchAll(LINKED)) {
    if (match.index > at) parts.push({ text: description.slice(at, match.index) });
    parts.push({ text: match[1]!, ...(address(match[2]) ? { href: match[2] } : {}) });
    at = match.index + match[0].length;
  }
  if (at < description.length) parts.push({ text: description.slice(at) });
  return parts;
}

/** The short name people know a site by, such as `example.org/project`. */
export function siteName({ url }: Website): string {
  const { host, pathname } = new URL(url);
  return host.replace(/^www\./, '') + pathname.replace(/\/$/, '');
}
