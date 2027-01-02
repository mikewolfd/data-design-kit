import { product } from '../../style-guide/src/data/brand';
import { palettes } from '../../style-guide/src/data/palettes';

/** Optional external navigation link configured strictly outside source code (HTTPS only). */
export type ViewerLink = {
  label: string;
  href: string;
};

/** Optional display-layer wording and host overrides configured strictly outside source code. */
export type ViewerDisplayOverrides = {
  citationName?: string;
  legacyLabels?: Record<string, string>;
  hostRewrites?: Record<string, string>;
};

/** Presentation only. Catalog facts and adapter capabilities never come from a theme. */
export type ViewerTheme = {
  brand: { name: string; mark: string; tagline: string };
  /** One of the ready-made themes in the style guide. It sets every color, in light and dark. */
  palette: string;
  links?: ViewerLink[];
  display?: ViewerDisplayOverrides;
};

const defaults: ViewerTheme = {
  brand: { name: product.name, mark: 'ddk', tagline: '' },
  palette: palettes[0].id,
};

/** These styled the old viewer only. A file that still has them keeps working, and they change nothing. */
const retired = ['colors', 'fonts', 'layout'];

function object(value: unknown, keys: readonly string[], path: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Invalid viewer theme: ${path} must be an object.`);
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result))
    if (!keys.includes(key)) throw new Error(`Invalid viewer theme: unknown ${path} key ${key}.`);
  return result;
}

function boundedStringMap(
  value: unknown,
  path: string,
  { httpsOnly = false } = {},
): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Invalid viewer theme: ${path} must be an object.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32)
    throw new Error(`Invalid viewer theme: ${path} accepts at most 32 entries.`);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (
      !k.trim() ||
      k.length > 128 ||
      typeof v !== 'string' ||
      !v.trim() ||
      v.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(k + v)
    )
      throw new Error(`Invalid viewer theme: ${path}.${k} must be bounded text.`);
    if (httpsOnly && (!/^https:\/\/[^/\s?#]+$/.test(k) || !/^https:\/\/[^/\s?#]+$/.test(v.trim())))
      throw new Error(`Invalid viewer theme: ${path} entries must be bare https origins.`);
    out[k.trim().toLowerCase()] = v.trim();
  }
  return out;
}

function parseViewerLinks(value: unknown): ViewerLink[] {
  if (!Array.isArray(value)) throw new Error('Invalid viewer theme: links must be an array.');
  if (value.length > 8) throw new Error('Invalid viewer theme: links accepts at most 8 entries.');
  const parsed: ViewerLink[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = object(value[i], ['label', 'href'], `links[${i}]`);
    const label = entry.label;
    const href = entry.href;
    if (
      typeof label !== 'string' ||
      !label.trim() ||
      [...label.trim()].length > 40 ||
      /[\u0000-\u001f\u007f]/.test(label)
    ) {
      throw new Error(`Invalid viewer theme: links[${i}].label must be 1–40 characters.`);
    }
    if (
      typeof href !== 'string' ||
      !href.trim() ||
      href.trim().length > 256 ||
      /[\u0000-\u001f\u007f]/.test(href)
    ) {
      throw new Error(`Invalid viewer theme: links[${i}].href must be a bounded https URL.`);
    }
    let url: URL;
    try {
      url = new URL(href.trim());
    } catch {
      throw new Error(`Invalid viewer theme: links[${i}].href must be a valid https URL.`);
    }
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) {
      throw new Error(`Invalid viewer theme: links[${i}].href must use https without credentials.`);
    }
    parsed.push({ label: label.trim(), href: url.href });
  }
  return parsed;
}

/** Accept bounded text and a named palette, never arbitrary CSS or HTML. */
export function parseViewerTheme(input: unknown = {}): ViewerTheme {
  const source = object(
    input,
    ['brand', 'palette', 'links', 'display', ...retired],
    'configuration',
  );
  const theme = structuredClone(defaults);
  if (source.brand !== undefined) {
    const brand = object(source.brand, ['name', 'mark', 'tagline'], 'brand');
    for (const key of ['name', 'mark', 'tagline'] as const) {
      const value = brand[key];
      if (value === undefined) continue;
      const limit = key === 'mark' ? 8 : key === 'name' ? 64 : 100;
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        [...value.trim()].length > limit ||
        /[\u0000-\u001f\u007f]/.test(value)
      )
        throw new Error(`Invalid viewer theme: brand.${key} must be 1–${limit} characters.`);
      theme.brand[key] = value.trim();
    }
  }
  if (source.palette !== undefined) {
    if (!palettes.some((item) => item.id === source.palette))
      throw new Error(
        `Invalid viewer theme: palette must be ${palettes.map((item) => item.id).join(', ')}.`,
      );
    theme.palette = source.palette as string;
  }
  if (source.links !== undefined) {
    const parsedLinks = parseViewerLinks(source.links);
    if (parsedLinks.length > 0) theme.links = parsedLinks;
  }
  if (source.display !== undefined) {
    const display = object(
      source.display,
      ['citationName', 'legacyLabels', 'hostRewrites'],
      'display',
    );
    const parsed: ViewerDisplayOverrides = {};
    if (display.citationName !== undefined) {
      if (
        typeof display.citationName !== 'string' ||
        !display.citationName.trim() ||
        display.citationName.trim().length > 64 ||
        /[\u0000-\u001f\u007f]/.test(display.citationName)
      )
        throw new Error('Invalid viewer theme: display.citationName must be 1–64 characters.');
      parsed.citationName = display.citationName.trim();
    }
    if (display.legacyLabels !== undefined) {
      parsed.legacyLabels = boundedStringMap(display.legacyLabels, 'display.legacyLabels');
    }
    if (display.hostRewrites !== undefined) {
      parsed.hostRewrites = boundedStringMap(display.hostRewrites, 'display.hostRewrites', {
        httpsOnly: true,
      });
    }
    if (Object.keys(parsed).length > 0) theme.display = parsed;
  }
  return theme;
}

/** The octopus belongs to the product, so a site that uses its own name goes without it. */
export const hasLogo = (theme: ViewerTheme) => theme.brand.name === product.name;

export const paletteOf = (theme: ViewerTheme) =>
  palettes.find((item) => item.id === theme.palette) ?? palettes[0];
