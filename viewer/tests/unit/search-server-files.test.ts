/** This repository is public, so it holds no search engine. The operator's own copy stays out of Git. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../../search-server/', import.meta.url));
const git = (...args: string[]) => execFileSync('git', args, { cwd: server, encoding: 'utf8' });

test('Git holds no search engine, and ignores one that is put in place', () => {
  assert.equal(git('ls-files', '--', '.engine', 'engine.mjs', 'vendor', '*.wasm'), '');
  const places = ['.engine/any.mjs', 'engine.mjs', 'vendor/any.mjs'];
  assert.deepEqual(
    git('check-ignore', ...places)
      .trim()
      .split('\n'),
    places,
  );
});
