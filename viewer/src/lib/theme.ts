import { product } from '../../style-guide/src/data/brand';
import { palettes } from '../../style-guide/src/data/palettes';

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

/** Accept bounded text and a named palette, never arbitrary CSS or HTML. */
export function parseViewerTheme(input: unknown = {}): ViewerTheme {
  const source = object(input, ['brand', 'palette', 'display', ...retired], 'configuration');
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
