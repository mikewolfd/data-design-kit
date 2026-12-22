/**
 * Check the viewer rules in docs/standards/code.md that a tool can decide.
 * `npm run check` covers types, and the two builds cover the platforms.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const VIEWER = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

type Finding = { line: number; what: string };

function parse(source: string, name = 'example.ts'): ts.SourceFile {
  return ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
}

function* nodes(node: ts.Node): Generator<ts.Node> {
  yield node;
  for (const child of node.getChildren()) yield* nodes(child);
}

function at(file: ts.SourceFile, node: ts.Node, what: string): Finding {
  return { line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1, what };
}

/** Every module a file names: imports, re-exports, dynamic imports and type imports. */
function* modules(file: ts.SourceFile): Generator<{ name: string; node: ts.Node }> {
  for (const node of nodes(file)) {
    let name: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) name = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      name = node.arguments[0];
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      name = node.argument.literal;
    if (name && ts.isStringLiteralLike(name)) yield { name: name.text, node };
  }
}

/** Where a relative import lands, from the viewer folder. Packages give null. */
function target(path: string, name: string): string | null {
  if (!name.startsWith('.')) return null;
  return relative(VIEWER, resolve(VIEWER, dirname(path), name))
    .split(sep)
    .join('/');
}

/** C20. Packages that run anywhere are fine; a Node module is not. */
function domainImports(file: ts.SourceFile, path: string): Finding[] {
  return [...modules(file)]
    .filter(({ name }) => {
      const to = target(path, name);
      return to === null ? name.startsWith('node:') : !to.startsWith('src/domain/');
    })
    .map(({ name, node }) => at(file, node, name));
}

/** C21. */
function serverImports(file: ts.SourceFile, path: string): Finding[] {
  return [...modules(file)]
    .filter(({ name }) => name.startsWith('node:') || target(path, name)?.startsWith('src/server/'))
    .map(({ name, node }) => at(file, node, name));
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL']);

/** C22. Each handler must call withApi and must not build its own services. */
function unwrappedRoutes(file: ts.SourceFile, path: string): Finding[] {
  const found: Finding[] = [];
  const calls = (node: ts.Node, name: string) =>
    [...nodes(node)].some(
      (item) => ts.isCallExpression(item) && item.expression.getText() === name,
    );
  for (const statement of file.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    const handlers = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations
      : ts.isFunctionDeclaration(statement)
        ? [statement]
        : [];
    for (const handler of handlers) {
      const name = handler.name?.getText() ?? '';
      if (METHODS.has(name) && !calls(handler, 'withApi')) found.push(at(file, handler, name));
    }
  }
  for (const { name, node } of modules(file))
    if (
      /^src\/server\/(cloudflare-platform|node-platform|registry|docspec-owner|runtime-target.*)$/.test(
        target(path, name) ?? '',
      )
    )
      found.push(at(file, node, name));
  return found;
}

/** C23. fail() throws; ViewerError is for a promise that is rejected or an error with data. */
function failures(file: ts.SourceFile): Finding[] {
  const found: Finding[] = [];
  for (const node of nodes(file)) {
    if (
      ts.isThrowStatement(node) &&
      node.expression &&
      ts.isNewExpression(node.expression) &&
      node.expression.expression.getText() === 'ViewerError' &&
      (node.expression.arguments?.length ?? 0) < 4
    )
      found.push(at(file, node, 'throw new ViewerError'));
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) continue;
    if (!['fail', 'ViewerError'].includes(node.expression.getText())) continue;
    const code = node.arguments?.[0];
    if (code && ts.isStringLiteralLike(code) && !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(code.text))
      found.push(at(file, code, code.text));
  }
  return found;
}

/** C24. A deadline must name its limit. */
function unnamedDeadlines(file: ts.SourceFile): Finding[] {
  return [...nodes(file)]
    .filter(
      (node) =>
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        node.left.getText() === 'Date.now()' &&
        /^[\d_]/.test(node.right.getText()),
    )
    .map((node) => at(file, node, node.getText()));
}

/** C26, the part the compiler cannot report about itself. */
function silencedTypes(file: ts.SourceFile): Finding[] {
  return file.text
    .split('\n')
    .flatMap((text, index) =>
      /(?:\/\/|\/\*|\*)\s*@ts-(?:ignore|expect-error|nocheck)\b/.test(text)
        ? [{ line: index + 1, what: text.trim() }]
        : [],
    );
}

/** C34. */
function silentSkips(file: ts.SourceFile): Finding[] {
  const found: Finding[] = [];
  for (const node of nodes(file)) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [, owner, method] =
        /^(test|it|describe|t)(?:\.describe)?\.(only|skip|fixme)$/.exec(
          node.expression.getText(),
        ) ?? [];
      if (!owner) continue;
      // Playwright's test.skip(condition, reason) needs both. In node:test, t.skip(reason) is enough.
      const last = node.arguments.at(-1);
      const needed = owner === 't' ? 1 : 2;
      const explained = last && node.arguments.length >= needed && !ts.isFunctionLike(last);
      if (method === 'only' || !explained) found.push(at(file, node, node.expression.getText()));
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === 'skip' &&
      !/['"`]/.test(node.initializer.getText())
    )
      found.push(at(file, node, node.getText()));
  }
  return found;
}

function files(folder: string, extensions: RegExp): string[] {
  return readdirSync(join(VIEWER, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extensions.test(entry.name))
    .map((entry) => relative(VIEWER, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

const SCRIPTS = /\.tsx?$/;
const browser = ['src/components', 'src/features', 'src/lib', 'src/domain'];
const rules: [string, string, string[], (file: ts.SourceFile, path: string) => Finding[]][] = [
  ['C20', 'src/domain imports only from src/domain', ['src/domain'], domainImports],
  ['C21', 'browser code imports nothing from the server', browser, serverImports],
  [
    'C22',
    'every API route uses withApi and the request container',
    ['src/pages/api'],
    unwrappedRoutes,
  ],
  ['C23', 'failures use fail() with a snake_case code', ['src/server', 'src/pages'], failures],
  ['C24', 'deadlines use a named limit', ['src'], unnamedDeadlines],
  ['C26', 'no type error is silenced', ['src', 'tests'], silencedTypes],
  ['C34', 'a skipped test says why, and none is run alone', ['tests'], silentSkips],
];

for (const [id, title, folders, check] of rules)
  test(`${id}: ${title}`, () => {
    const found = folders
      .flatMap((folder) => files(folder, SCRIPTS))
      .filter((path) => !(id === 'C23' && path === 'src/server/shared.ts'))
      .flatMap((path) =>
        check(parse(readFileSync(join(VIEWER, path), 'utf8'), path), path).map(
          ({ line, what }) => `viewer/${path}:${line} ${what}`,
        ),
      );
    assert.deepEqual(found, [], `See ${id} in docs/standards/code.md`);
  });

/** datamap, workspace and workbench are the expert tools, which came before the style guide. */
const OLDER_STYLES = new Set(['datamap.css', 'workspace.css', 'workbench.css']);
const COLOR = /#[0-9a-f]{3,8}\b(?=\s*[;,)'"!]|$)|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/i;

test('C28: screens take colors from the theme', () => {
  const found = files('src', /\.(?:astro|tsx|css)$/)
    .filter((path) => !OLDER_STYLES.has(path.split('/').at(-1)!))
    .flatMap((path) =>
      readFileSync(join(VIEWER, path), 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          COLOR.test(line) ? [`viewer/${path}:${index + 1} ${line.trim()}`] : [],
        ),
    );
  assert.deepEqual(found, [], 'See C28 in docs/standards/code.md');
});

test('each check finds what it forbids and allows the rest', () => {
  const cases: [(file: ts.SourceFile, path: string) => Finding[], string, string, number][] = [
    [
      domainImports,
      'src/domain/a.ts',
      "import { b } from './b'; import x from 'lossless-json';",
      0,
    ],
    [domainImports, 'src/domain/a.ts', "import type { b } from '../lib/b';", 1],
    [domainImports, 'src/domain/a.ts', "import fs from 'node:fs';", 1],
    [serverImports, 'src/lib/a.ts', "export { b } from '../server/b';", 1],
    [serverImports, 'src/lib/a.ts', "const b = await import('../server/b');", 1],
    [serverImports, 'src/lib/a.ts', "type B = import('../server/b').B;", 1],
    [serverImports, 'src/lib/a.ts', "import { b } from './server';", 0],
    [
      unwrappedRoutes,
      'src/pages/api/a.ts',
      'export const GET = () => withApi(async () => json({}));',
      0,
    ],
    [unwrappedRoutes, 'src/pages/api/a.ts', 'export const GET = () => json({});', 1],
    [unwrappedRoutes, 'src/pages/api/a.ts', 'export async function POST() { return json({}); }', 1],
    [unwrappedRoutes, 'src/pages/api/a.ts', "import { x } from '../../server/registry';", 1],
    [failures, 'src/server/a.ts', "throw new ViewerError('bad_input', 'No.', 400);", 1],
    [failures, 'src/server/a.ts', "reject(new ViewerError('deadline', 'Late.', 408));", 0],
    [failures, 'src/server/a.ts', "fail('Bad-Input', 'No.');", 1],
    [unnamedDeadlines, 'src/server/a.ts', 'const d = Date.now() + 5_000;', 1],
    [unnamedDeadlines, 'src/server/a.ts', 'const d = Date.now() + LIMITS.deadlineMs;', 0],
    [silencedTypes, 'src/a.ts', '// @ts-' + 'ignore\nx();', 1],
    [silentSkips, 'tests/a.ts', "test.only('a', () => {});", 1],
    [silentSkips, 'tests/a.ts', "test.skip('a', () => {});", 1],
    [silentSkips, 'tests/a.ts', 'test.skip(!ready);', 1],
    [silentSkips, 'tests/a.ts', "test.skip(!ready, 'Not ready.');", 0],
    [silentSkips, 'tests/a.ts', "t.skip('Not ready.');", 0],
    [silentSkips, 'tests/a.ts', "test('a', { skip: !ready }, () => {});", 1],
    [silentSkips, 'tests/a.ts', "test('a', { skip: !ready && 'Not ready.' }, () => {});", 0],
  ];
  for (const [check, path, source, expected] of cases)
    assert.equal(check(parse(source, path), path).length, expected, `${check.name}: ${source}`);
  assert.match('color: #fff;', COLOR);
  assert.match("fill={'rgb(0 0 0)'}", COLOR);
  assert.doesNotMatch('<a href="#columns">', COLOR);
});
