/** The one color a publisher chooses, and everything worked out from it. */
export type PlaneTheme = { plane: string; ink: string; quiet: string };
export type ThemeAnswer = { ok: true; theme: PlaneTheme } | { ok: false; reason: string };

const black = '#141412';
const white = '#ffffff';
const night = '#131311';
const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const light = (hex: string) => {
  const [r = 0, g = 0, b = 0] = channels(hex).map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrast(a: string, b: string): number {
  const [high = 0, low = 0] = [light(a), light(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}
const mix = (a: string, b: string, share: number) => {
  const other = channels(b);
  return `#${channels(a).map((value, index) => Math.round(value * share + (other[index] ?? 0) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
};

export function planeTheme(input: string): ThemeAnswer {
  const plane = input.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(plane)) return { ok: false, reason: 'Use a six-digit hex color, such as #ffc21a.' };
  if (contrast(plane, white) < 1.35) return { ok: false, reason: 'Too close to the white page. The opened row would lose its edge.' };
  if (contrast(plane, night) < 1.35) return { ok: false, reason: 'Too close to the dark page. The opened row would vanish at night.' };
  const ink = contrast(plane, black) >= contrast(plane, white) ? black : white;
  if (contrast(plane, ink) < 5) return { ok: false, reason: 'Neither black nor white text reads well enough on this color. Go lighter or darker.' };
  const quiet = [0.75, 0.85, 0.92].map((share) => mix(ink, plane, share)).find((shade) => contrast(shade, plane) >= 4.5) ?? ink;
  return { ok: true, theme: { plane, ink, quiet } };
}

export const themeStyle = (theme: PlaneTheme) =>
  ({ '--plane': theme.plane, '--on-plane': theme.ink, '--on-plane-quiet': theme.quiet }) as Record<string, string>;
