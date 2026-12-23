import { palettes } from './palettes';

/** The one color a publisher chooses, and everything worked out from it. */
export type PlaneTheme = { plane: string; ink: string; quiet: string; light: string; dark: string };
export type ThemeAnswer = { ok: true; theme: PlaneTheme } | { ok: false; reason: string };

/* Words on a publisher's color stay neutral. The pages it must stand out from belong to the site's own theme. */
const black = '#141412';
const white = '#ffffff';
const day = palettes[0].light.ground;
const night = palettes[0].dark.ground;
const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const brightness = (hex: string) => {
  const [r = 0, g = 0, b = 0] = channels(hex).map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrast(a: string, b: string): number {
  const [high = 0, low = 0] = [brightness(a), brightness(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}
const mix = (a: string, b: string, share: number) => {
  const other = channels(b);
  return `#${channels(a).map((value, index) => Math.round(value * share + (other[index] ?? 0) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
};

export function planeTheme(input: string): ThemeAnswer {
  const plane = input.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(plane)) return { ok: false, reason: 'Use a six-digit hex color, such as #0f5c4a.' };
  if (contrast(plane, day) < 1.35) return { ok: false, reason: 'Too close to the white page. The dataset’s own block would lose its edge.' };
  if (contrast(plane, night) < 1.35) return { ok: false, reason: 'Too close to the dark page. The dataset’s own block would vanish at night.' };
  const ink = contrast(plane, black) >= contrast(plane, white) ? black : white;
  if (contrast(plane, ink) < 5) return { ok: false, reason: 'Neither black nor white text reads well enough on this color. Go lighter or darker.' };
  const quiet = [0.75, 0.85, 0.92].map((share) => mix(ink, plane, share)).find((shade) => contrast(shade, plane) >= 4.5) ?? ink;
  /* Charts sit on the page itself, so the color is darkened or lightened until it can carry text there. */
  const shades = Array.from({ length: 21 }, (_, step) => 1 - step / 20);
  const light = shades.map((share) => mix(plane, black, share)).find((shade) => contrast(shade, day) >= 5.5) ?? black;
  const dark = shades.map((share) => mix(plane, white, share)).find((shade) => contrast(shade, night) >= 5.5) ?? white;
  return { ok: true, theme: { plane, ink, quiet, light, dark } };
}

export const themeStyle = (theme: PlaneTheme) =>
  ({ '--plane': theme.plane, '--on-plane': theme.ink, '--on-plane-quiet': theme.quiet, '--mark': `light-dark(${theme.light},${theme.dark})`, '--picked': `light-dark(${mix(theme.light, day, 0.08)},${mix(theme.dark, night, 0.14)})`, '--mark-off': `light-dark(${mix(theme.light, day, 0.25)},${mix(theme.dark, night, 0.35)})`, '--against': 'var(--edge)', '--against-ink': 'var(--quiet)' }) as Record<string, string>;
