import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasLogo, parseViewerTheme } from '../../src/lib/theme';
import { loadViewerTheme } from '../../src/server/theme';

test('a theme needs no catalog, and each part can be set by itself', () => {
  const defaults = parseViewerTheme();
  assert.deepEqual([defaults.brand.name, defaults.brand.mark], ['DDK Data Warehouse', 'ddk']);
  const custom = parseViewerTheme({ brand: { name: 'River records', mark: 'rr' } });
  assert.deepEqual(
    [custom.brand.tagline, custom.palette],
    [defaults.brand.tagline, defaults.palette],
  );
  assert.equal(defaults.brand.tagline, '');
  assert.deepEqual([hasLogo(defaults), hasLogo(custom)], [true, false]);
  custom.brand.mark = 'changed';
  assert.equal(parseViewerTheme().brand.mark, 'ddk');
});

test('a theme file written for the old viewer still loads, and its styling changes nothing', () => {
  const old = {
    colors: { accent: '#123456' },
    fonts: { ui: 'system' },
    layout: { sidebarWidth: 220 },
  };
  assert.deepEqual(parseViewerTheme(old), parseViewerTheme());
});

test('a theme refuses unknown keys, unbounded text and palettes that are not ready-made', () => {
  for (const config of [
    null,
    [],
    'paper',
    { palette: 'red; background: url(https://example.test)' },
    { palette: '__proto__' },
    { brand: { mark: 'unbounded mark' } },
    { brand: { name: 'a\nb' } },
    { brand: { name: '   ' } },
    { brand: { logo: 'https://example.test/logo.svg' } },
    { datasetIds: ['domain-table'] },
    JSON.parse('{"__proto__":{"palette":"grove"}}'),
  ])
    assert.throws(() => parseViewerTheme(config), /Invalid viewer theme/);
});

test('operator theme reads only a bounded local JSON file and refuses malformed configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ddk-viewer-theme-'));
  const path = join(directory, 'theme.json');
  try {
    assert.equal((await loadViewerTheme()).brand.name, 'DDK Data Warehouse');
    await assert.rejects(loadViewerTheme('theme.json'), /absolute file path/);
    await writeFile(path, JSON.stringify({ brand: { name: 'Test catalog' } }));
    assert.equal((await loadViewerTheme(path)).brand.name, 'Test catalog');
    await writeFile(path, '{malformed');
    await assert.rejects(loadViewerTheme(path), /valid JSON/);
    await writeFile(path, ' '.repeat(16_385));
    await assert.rejects(loadViewerTheme(path), /at most 16,384 bytes/);
    await writeFile(path, '{"palette":"invalid"}');
    await assert.rejects(loadViewerTheme(path), /palette must be/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('theme links are absent by default, accept bounded https links, and reject unsafe schemes or invalid shapes', () => {
  assert.equal(parseViewerTheme().links, undefined);
  assert.equal(parseViewerTheme({ links: [] }).links, undefined);

  const configured = parseViewerTheme({
    links: [
      { label: '  Portal Home  ', href: 'https://portal.example/' },
      { label: 'Records', href: 'https://records.portal.example/search' },
    ],
  });
  assert.deepEqual(configured.links, [
    { label: 'Portal Home', href: 'https://portal.example/' },
    { label: 'Records', href: 'https://records.portal.example/search' },
  ]);

  for (const invalid of [
    { links: 'https://portal.example/' },
    { links: [{ label: 'HTTP', href: 'http://portal.example/' }] },
    { links: [{ label: 'JS', href: 'javascript:alert(1)' }] },
    { links: [{ label: 'Data', href: 'data:text/html,hi' }] },
    { links: [{ label: 'Relative', href: '/find' }] },
    { links: [{ label: 'Creds', href: 'https://user:pass@portal.example/' }] },
    { links: [{ label: '   ', href: 'https://portal.example/' }] },
    { links: [{ label: 'x'.repeat(41), href: 'https://portal.example/' }] },
    { links: [{ label: 'Control\nChar', href: 'https://portal.example/' }] },
    { links: [{ label: 'Extra', href: 'https://portal.example/', target: '_blank' }] },
    {
      links: Array.from({ length: 9 }, (_, i) => ({
        label: `Link ${i}`,
        href: `https://l${i}.example/`,
      })),
    },
  ]) {
    assert.throws(() => parseViewerTheme(invalid), /Invalid viewer theme/);
  }
});
