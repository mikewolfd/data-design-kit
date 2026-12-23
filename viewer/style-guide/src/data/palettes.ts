/** The themes a site can start from. Type, spacing and layout never change; only these colors do. */
export type Shade = {
  ground: string; ink: string; quiet: string; divide: string; edge: string; soft: string; picked: string;
  mark: string; markOff: string; against: string; againstInk: string; caution: string;
};
export type Plane = { plane: string; onPlane: string; onPlaneQuiet: string };
export type Palette = { id: string; name: string; says: string; plane: Plane; light: Shade; dark: Shade };

export const palettes: [Palette, ...Palette[]] = [
  {
    id: 'grove', name: 'Grove', says: 'Forest green and copper. Quiet and steady',
    plane: { plane: '#0f4f3c', onPlane: '#ffffff', onPlaneQuiet: '#c4dfd4' },
    light: { ground: '#ffffff', ink: '#12241d', quiet: '#53635b', divide: '#d5ded9', edge: '#74857c', soft: '#f2f7f4', picked: '#e6f2ec', mark: '#0f4f3c', markOff: '#b4cec3', against: '#a8570f', againstInk: '#96490a', caution: '#a3341a' },
    dark: { ground: '#0e1814', ink: '#ecf5f0', quiet: '#a6b8af', divide: '#2c3e36', edge: '#74897f', soft: '#14211b', picked: '#173529', mark: '#8fd6b6', markOff: '#405b50', against: '#e09a4e', againstInk: '#f0ae66', caution: '#ff9e80' },
  },
  {
    id: 'plum', name: 'Plum', says: 'Purple and rose. Warm and a little unexpected',
    plane: { plane: '#43185f', onPlane: '#ffffff', onPlaneQuiet: '#dccbe8' },
    light: { ground: '#ffffff', ink: '#21122b', quiet: '#66586f', divide: '#ddd5e2', edge: '#8a7b94', soft: '#f8f4fa', picked: '#f8ecf2', mark: '#43185f', markOff: '#cdbfd6', against: '#cf3673', againstInk: '#b82a63', caution: '#a3341a' },
    dark: { ground: '#17101d', ink: '#f5eef8', quiet: '#b9abc3', divide: '#40324b', edge: '#8f7f9b', soft: '#1f1627', picked: '#2f1c38', mark: '#d5b2f2', markOff: '#5d4a6a', against: '#e8659b', againstInk: '#ff8db6', caution: '#ff9e80' },
  },
  {
    id: 'harbor', name: 'Harbor', says: 'Deep blue and orange. The most familiar',
    plane: { plane: '#12406f', onPlane: '#ffffff', onPlaneQuiet: '#c6d9ec' },
    light: { ground: '#ffffff', ink: '#0e2033', quiet: '#52616f', divide: '#d3dce4', edge: '#74838f', soft: '#f2f6fa', picked: '#e6f0f8', mark: '#12406f', markOff: '#b5c9db', against: '#c24a12', againstInk: '#ad3f0c', caution: '#a3341a' },
    dark: { ground: '#0c1722', ink: '#edf4fa', quiet: '#a5b5c3', divide: '#2c3d4d', edge: '#758899', soft: '#12202e', picked: '#163049', mark: '#93c5f4', markOff: '#41586d', against: '#f08548', againstInk: '#ff9d66', caution: '#ff9e80' },
  },
  {
    id: 'newsprint', name: 'Newsprint', says: 'Ink and red, on cream by day. The closest to a printed page',
    plane: { plane: '#574d3f', onPlane: '#fffdf8', onPlaneQuiet: '#e2dac9' },
    light: { ground: '#fbf7ee', ink: '#1f1b16', quiet: '#625a4e', divide: '#dfd7c7', edge: '#857c6e', soft: '#f4eee1', picked: '#f3e6cf', mark: '#26221c', markOff: '#cdc2ae', against: '#bf2f1f', againstInk: '#ab2718', caution: '#96400a' },
    dark: { ground: '#181612', ink: '#f6f0e4', quiet: '#b8afa0', divide: '#3d382f', edge: '#8a8172', soft: '#211e18', picked: '#372e1f', mark: '#ebe0cb', markOff: '#5c5445', against: '#ee6a57', againstInk: '#ff8a78', caution: '#ffb066' },
  },
];

const names: Record<keyof (Shade & Plane), string> = {
  ground: '--ground', ink: '--ink', quiet: '--quiet', divide: '--divide', edge: '--edge', soft: '--soft', picked: '--picked', mark: '--mark',
  markOff: '--mark-off', against: '--against', againstInk: '--against-ink', caution: '--caution', plane: '--plane', onPlane: '--on-plane', onPlaneQuiet: '--on-plane-quiet',
};
const say = (colors: Partial<Shade & Plane>) => Object.entries(colors).map(([key, value]) => `${names[key as keyof typeof names]}:${value}`).join(';');

/** Pages are light until the reader chooses (data-mode). Only “match my device” follows a page that embeds this one (data-theme), then the device. */
const forced = [':root[data-mode=dark]', ':root[data-mode=auto][data-theme=dark]'];
const device = ':root[data-mode=auto]:not([data-theme=light])';

/** A site ships only the theme it uses. The guide ships all of them, so people can switch. The first is the default. */
export function paletteCss(list: Palette[]): string {
  return list.map(({ id, plane, light, dark }, at) => {
    const own = `[data-palette=${id}]`;
    const roots = at === 0 ? [':root', own] : [own];
    const nights = [`${own}.night`, `${own} .night`, ...forced.flatMap((root) => [`${root}${own}`, `${root} ${own}`]), ...(at === 0 ? ['.night', ...forced.map((root) => `${root}:not([data-palette])`)] : [])];
    const auto = [`${device}${own}`, `${device} ${own}`, ...(at === 0 ? [`${device}:not([data-palette])`] : [])];
    return `${roots.join()}{color-scheme:light;${say({ ...light, ...plane })}}\n${nights.join()}{color-scheme:dark;${say(dark)}}\n@media(prefers-color-scheme:dark){${auto.join()}{color-scheme:dark;${say(dark)}}}`;
  }).join('\n');
}
