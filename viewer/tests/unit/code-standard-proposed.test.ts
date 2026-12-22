/**
 * Check the proposed part of rule C26 in docs/standards/code.md: no new `any`.
 *
 * tests/baselines/C26-any.json counts the older uses in each file, and nothing
 * may be added there. A file that is fixed must have its count lowered, so the
 * list only gets shorter. To drop the rule, delete this file and the baseline.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const VIEWER = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function files(folder: string, extensions: RegExp): string[] {
  return readdirSync(join(VIEWER, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extensions.test(entry.name))
    .map((entry) => relative(VIEWER, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

const read = (path: string) => readFileSync(join(VIEWER, path), 'utf8');

/** How often a file uses the `any` type. A comment or a name does not count. */
function anyCount(source: string, path: string): number {
  let count = 0;
  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return count;
}

/** What is new, and what the baseline still lists although it is fixed. */
function compare(current: Record<string, number>, known: Record<string, number>) {
  const names = [...new Set([...Object.keys(current), ...Object.keys(known)])].sort();
  return {
    added: names.filter((name) => (current[name] ?? 0) > (known[name] ?? 0)),
    fixed: names.filter((name) => (current[name] ?? 0) < (known[name] ?? 0)),
  };
}

test('C26: no new `any`', () => {
  const current: Record<string, number> = {};
  for (const path of files('src', /\.tsx?$/)) {
    const count = anyCount(read(path), path);
    if (count) current[path] = count;
  }
  const known = JSON.parse(read('tests/baselines/C26-any.json'));
  const { added, fixed } = compare(current, known);
  assert.deepEqual(added, [], 'Use `unknown` and check it. Do not add to the baseline.');
  assert.deepEqual(fixed, [], 'These improved. Lower or remove them in the baseline.');
});

test('the check finds `any` and allows the rest', () => {
  assert.equal(anyCount('const a: any = b as any;', 'a.ts'), 2);
  assert.equal(anyCount('function f(x: Record<string, any>) {}', 'a.ts'), 1);
  assert.equal(anyCount("// any\nconst any: unknown = 'any';", 'a.ts'), 0);
  assert.deepEqual(compare({ a: 2, b: 1 }, { a: 1, c: 1 }), { added: ['a', 'b'], fixed: ['c'] });
});
