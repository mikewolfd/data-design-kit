/**
 * Check the proposed rule C27 in docs/standards/code.md: new files use the
 * viewer's Prettier settings.
 *
 * tests/baselines/C27-unformatted.json lists the older files that do not, and
 * nothing may be added there. A file that is formatted must leave the list. To
 * drop the rule, delete this file and the baseline.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';

const VIEWER = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE = 'tests/baselines/C27-unformatted.json';

const files = ['src', 'tests', 'scripts', 'style-guide']
  .flatMap((folder) => readdirSync(join(VIEWER, folder), { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && /\.(?:tsx?|mjs|css)$/.test(entry.name))
  .map((entry) => relative(VIEWER, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .filter((path) => !/\/(?:node_modules|dist|\.astro)\//.test(path));

async function isFormatted(source: string, path: string): Promise<boolean> {
  const filepath = join(VIEWER, path);
  return prettier.check(source, { ...(await prettier.resolveConfig(filepath)), filepath });
}

test('C27: new files use the Prettier settings', async () => {
  const known = new Set<string>(JSON.parse(readFileSync(join(VIEWER, BASELINE), 'utf8')));
  const unformatted = new Set<string>();
  for (const path of files)
    if (!(await isFormatted(readFileSync(join(VIEWER, path), 'utf8'), path))) unformatted.add(path);
  const added = [...unformatted].filter((path) => !known.has(path));
  const fixed = [...known].filter((path) => !unformatted.has(path));
  assert.deepEqual(added, [], 'Run `npx prettier --write` on these. Do not add to the baseline.');
  assert.deepEqual(fixed, [], `These are formatted or gone. Remove them from ${BASELINE}.`);
});

test('the check uses the settings of the viewer', async () => {
  assert.equal(await isFormatted("const a = 'b';\n", 'src/a.ts'), true);
  assert.equal(await isFormatted('const a = "b";\n', 'src/a.ts'), false);
});
