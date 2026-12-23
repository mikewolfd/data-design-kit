import { product } from '../../style-guide/src/data/brand';
import { palettes } from '../../style-guide/src/data/palettes';

/** Presentation only. Catalog facts and adapter capabilities never come from a theme. */
export type ViewerTheme = {
  brand: { name: string; mark: string; tagline: string };
  /** One of the ready-made themes in the style guide. It sets every color, in light and dark. */
  palette: string;
};

const defaults: ViewerTheme = {
  brand: { name: product.name, mark: 'ddk', tagline: 'Data Design Kit' },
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

/** Accept bounded text and a named palette, never arbitrary CSS or HTML. */
export function parseViewerTheme(input: unknown = {}): ViewerTheme {
  const source = object(input, ['brand', 'palette', ...retired], 'configuration');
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
  return theme;
}

/** The octopus belongs to the product, so a site that uses its own name goes without it. */
export const hasLogo = (theme: ViewerTheme) => theme.brand.name === product.name;

export const paletteOf = (theme: ViewerTheme) =>
  palettes.find((item) => item.id === theme.palette) ?? palettes[0];
