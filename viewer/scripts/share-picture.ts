/**
 * Draws the picture that LinkedIn, Slack and others show beside a shared link, and the icon phones use.
 * Run it again after the name, the logo or the front page's headline changes: npx tsx scripts/share-picture.ts
 */
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { opening, product } from '../style-guide/src/data/brand';
import { palettes } from '../style-guide/src/data/palettes';

const at = (path: string) => new URL(`../${path}`, import.meta.url);
const font = async (name: string) =>
  `data:font/woff2;base64,${(await readFile(at(`public/fonts/${name}`))).toString('base64')}`;
const logo = await readFile(at('style-guide/src/assets/octopus.svg'), 'utf8');
const { ground, ink, quiet } = palettes[0].light;

const picture = `<style>
  @font-face{font-family:Newsreader;src:url(${await font('newsreader-display-latin.woff2')})}
  @font-face{font-family:Franklin;src:url(${await font('libre-franklin-latin-wght-normal.woff2')});font-weight:400 700}
  body{margin:0;width:1200px;height:630px;box-sizing:border-box;padding:72px;display:flex;align-items:center;gap:56px;background:${ground};color:${ink}}
  div{flex:1}
  p{font:600 32px/1.35 Franklin;margin:0}
  p:first-child{white-space:nowrap}
  h1{font:500 84px/1.02 Newsreader;letter-spacing:-.02em;margin:28px 0 36px}
  span,h1 + p{font-weight:400;color:${quiet}}
  svg{width:340px;flex:none}
</style><div><p>${product.name} <span>by ${product.maker.name}</span></p><h1>${opening.headline}</h1><p>Medicare spending, lobbying, votes in Congress and more, to search yourself or with your own AI</p></div>${logo}`;
/* Phones round the corners themselves and show a clear background as black, so the icon is a filled square. */
const icon = `<style>body{margin:0;width:180px;height:180px;display:grid;place-items:center;background:${ground}}svg{width:140px}</style>${logo}`;

const browser = await chromium.launch();
for (const [html, width, height, path] of [
  [picture, 1200, 630, 'src/assets/share.png'],
  [icon, 180, 180, 'public/apple-touch-icon.png'],
] as const) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: at(path).pathname });
}
await browser.close();
