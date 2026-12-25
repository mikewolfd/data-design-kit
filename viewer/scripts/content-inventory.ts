/**
 * Lists every line of text the public pages can show, page by page, with the reviewer's verdict.
 *
 * `npx tsx scripts/content-inventory.ts` rewrites docs/content-inventory.md.
 * The words come from the source, and the verdicts from docs/content-review.json.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const VIEWER = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const INVENTORY = 'docs/content-inventory.md';
export const REVIEW = 'docs/content-review.json';

export type Change = {
  file: string;
  now: string;
  better: string;
  why: string;
  /** Set when the present words can lead a reader to a wrong conclusion, not only read badly. */
  misleads?: true;
};

/** Code whose text can reach a page. The search service and the server's own messages never do. */
const worded =
  /^(src\/(pages\/[^/]+\.astro|layouts\/|components\/screens\/|lib\/screens\/|server\/(page|screens|changes)\.ts)|style-guide\/src\/(components|data)\/)/;
/** Attributes a reader sees or hears. */
const spoken =
  /^(title|says|label|placeholder|alt|aria-label|aria-valuetext|caption|none|legend|kind|tie|head|example|name)$/;
/** Elements that are part of the sentence around them. */
const inline = /^(a|b|i|em|strong|span|code|small|br|mark)$/;
const unread = /^(className|class|style|id|key|href|type|role|rel|as|file|download|d|viewBox)$/;

const read = (path: string) => readFileSync(join(VIEWER, path), 'utf8');

/** An Astro page is a script followed by markup, which TypeScript can read once the two are joined. */
function sourceOf(path: string): ts.SourceFile {
  let text = read(path);
  if (path.endsWith('.astro')) {
    const [, script = '', markup = text] = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text) ?? [];
    text = `${script}\n;(<>${markup
      .replace(/<!doctype[^>]*>/i, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')}</>);`;
  }
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const [problem] = (source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  if (problem)
    throw new Error(`${path}: ${ts.flattenDiagnosticMessageText(problem.messageText, ' ')}`);
  return source;
}

const tidy = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/(… ?){2,}/g, '… ')
    .trim();
/** A sentence or a label. Names, addresses, SQL and class lists are not words for readers. */
function isProse(text: string): boolean {
  const plain = text.replaceAll('…', ' ').trim();
  if (!/\p{L}{2}/u.test(plain) || /^(https?:|\/|#|urn:|var\(|clamp\()/.test(plain)) return false;
  if (/^(SELECT|FROM|JOIN|WHERE|import|M\d)/.test(plain) || /[{};]\s*$/.test(plain)) return false;
  // A lone small word counts when it sits beside a value, such as “through …”.
  if (text.includes('…') && /^[a-z]{4,}$/.test(plain)) return true;
  return /\s/.test(plain) || /^[A-Z][a-z]+$/.test(plain);
}

/** Every piece of text one file can show, as a reader would meet it. A value filled in later is “…”. */
export function textsIn(path: string): string[] {
  const found = new Set<string>();
  const add = (text: string) => {
    const said = tidy(text);
    if (isProse(said)) found.add(said);
  };
  const literal = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node))
      return node.head.text + node.templateSpans.map((span) => `…${span.literal.text}`).join('');
    return undefined;
  };
  /** Whether a string is something the code works with and no reader sees. */
  const isWorking = (node: ts.Node): boolean => {
    const up = node.parent;
    if (ts.isImportDeclaration(up) || ts.isLiteralTypeNode(up) || ts.isExportDeclaration(up))
      return true;
    if (ts.isElementAccessExpression(up) || ts.isCaseClause(up)) return true;
    if (ts.isPropertyAssignment(up) && up.name === node) return true;
    if (ts.isPropertyAssignment(up) && unread.test(up.name.getText().replace(/['"]/g, '')))
      return true;
    if (ts.isBinaryExpression(up) && /^[!=]==?$/.test(up.operatorToken.getText())) return true;
    if (ts.isNewExpression(up) && /Error|RegExp|Set|Map|URL/.test(up.expression.getText()))
      return true;
    return (
      ts.isCallExpression(up) &&
      /(^|\.)(error|warn|fetch|request|join|split|includes|replace|replaceAll|querySelector|querySelectorAll|closest|get|set|startsWith|endsWith|test|DateTimeFormat|getElementById|addEventListener)$/.test(
        up.expression.getText(),
      )
    );
  };
  /** Whether a string is one of the words a sentence on the page picks between, such as “is” or “are”. */
  const isChoice = (node: ts.Node): boolean => {
    let up = node.parent;
    if (!ts.isConditionalExpression(up) || up.condition === node) return false;
    while (
      ts.isConditionalExpression(up) ||
      ts.isParenthesizedExpression(up) ||
      ts.isTemplateSpan(up) ||
      ts.isTemplateExpression(up)
    )
      up = up.parent;
    return ts.isJsxExpression(up) && !ts.isJsxAttribute(up.parent);
  };
  const tagOf = (node: ts.JsxElement | ts.JsxSelfClosingElement) =>
    (ts.isJsxElement(node) ? node.openingElement : node).tagName.getText();
  /** One element's words in reading order. Blocks inside it are lines of their own. */
  const sentence = (children: ts.NodeArray<ts.JsxChild>): void => {
    let line = '';
    const end = () => {
      add(line);
      line = '';
    };
    const walk = (list: ts.NodeArray<ts.JsxChild>) => {
      for (const child of list) {
        if (ts.isJsxText(child)) line += child.text.replaceAll('&nbsp;', ' ');
        else if (ts.isJsxExpression(child)) {
          if (!child.expression) continue;
          const said = literal(child.expression);
          line += said ?? '…';
          child.expression.forEachChild(visit);
          if (said === undefined) visit(child.expression);
        } else if (ts.isJsxElement(child) && inline.test(tagOf(child))) {
          visit(child.openingElement);
          walk(child.children);
        } else if (ts.isJsxSelfClosingElement(child) && inline.test(tagOf(child))) {
          visit(child);
          line += ' ';
        } else {
          end();
          visit(child);
        }
      }
    };
    walk(children);
    end();
  };
  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node)) return;
    if (ts.isJsxElement(node)) {
      visit(node.openingElement);
      return sentence(node.children);
    }
    if (ts.isJsxFragment(node)) return sentence(node.children);
    if (ts.isJsxAttribute(node)) {
      const name = node.name.getText();
      if (unread.test(name)) return;
      if (node.initializer && ts.isStringLiteral(node.initializer)) {
        if (spoken.test(name)) add(node.initializer.text);
        return;
      }
    }
    const said = literal(node);
    if (said !== undefined && !isWorking(node)) {
      if (/^[a-z’]{4,}$/.test(said) && isChoice(node)) found.add(said);
      else add(said);
    }
    node.forEachChild(visit);
  }
  sourceOf(path).forEachChild(visit);
  return [...found];
}

/** The files one file brings in, so each page is listed with everything it can show. */
function importsOf(path: string): string[] {
  const asked = [...read(path).matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+'(\.[^']+)'/gm)];
  return asked.flatMap(([, name]) => {
    const base = relative(VIEWER, resolve(VIEWER, dirname(path), name!))
      .split(sep)
      .join('/');
    const file = ['', '.ts', '.tsx', '.astro']
      .map((end) => base + end)
      .find((item) => /\.\w+$/.test(item) && existsSync(join(VIEWER, item)));
    return file && worded.test(file) && /\.(tsx?|astro)$/.test(file) ? [file] : [];
  });
}

/** The pages in the order a visitor would meet them. */
const names: Record<string, string> = {
  index: 'Home (`/`)',
  find: 'Find data (`/find`)',
  dataset: 'About a dataset (`/dataset`)',
  table: 'Rows (`/table`)',
  ask: 'Ask (`/ask`)',
  connections: 'Connections (`/connections`)',
  follow: 'Follow a row (`/follow`)',
  changes: 'Changes (`/changes`)',
  sources: 'Sources (`/sources`)',
  404: 'Not found (any other address)',
  'how-it-works': 'How it works (`/how-it-works`)',
  'add-data': 'Add your data (`/add-data`)',
};

/** Each page, and every file with words that it can reach. */
export function pagesWith(): Map<string, string[]> {
  const pages = readdirSync(join(VIEWER, 'src/pages')).filter((name) => name.endsWith('.astro'));
  const place = (page: string) => Object.keys(names).indexOf(page.replace('.astro', ''));
  return new Map(
    pages
      .sort((a, b) => place(a) - place(b))
      .map((page) => {
        const seen = new Set([`src/pages/${page}`]);
        for (const file of seen) importsOf(file).forEach((next) => seen.add(next));
        return [page.replace('.astro', ''), [...seen]] as const;
      }),
  );
}

export const changes = (): Change[] => JSON.parse(read(REVIEW)) as Change[];

/** The whole inventory as Markdown. */
export function inventory(): string {
  const pages = pagesWith();
  const uses = new Map<string, string[]>();
  for (const [page, files] of pages)
    for (const file of files) uses.set(file, [...(uses.get(file) ?? []), page]);
  const review = changes();
  const cut = (text: string) => text.replaceAll('|', '\\|');
  const section = (file: string) => {
    const texts = textsIn(file);
    if (!texts.length) return [];
    return [
      `### \`${file}\``,
      '',
      '| Text | Verdict |',
      '| --- | --- |',
      ...texts.map((text) => {
        const change = review.find((item) => item.file === file && item.now === text);
        const verdict = change
          ? `**${change.misleads ? 'Misleads' : 'Change'}.** ${change.better}<br>_${change.why}_`
          : 'Keep';
        return `| ${cut(text)} | ${cut(verdict)} |`;
      }),
      '',
    ];
  };
  const own = (page: string) => [...uses].filter(([, by]) => by.join() === page).map(([f]) => f);
  const common = [...uses].filter(([, by]) => by.length > 1);
  const files = [...uses.keys()];
  const total = files.reduce((sum, file) => sum + textsIn(file).length, 0);
  const bad = review.filter((item) => item.misleads).length;
  return [
    '# Content inventory',
    '',
    'Every line of text the public pages can show, taken from the source. Do not edit this file. Change the words in the source or the verdicts in [content-review.json](content-review.json), then run `npx tsx scripts/content-inventory.ts` in `viewer/`.',
    '',
    `**${total} lines on ${pages.size} pages.** ${review.length} should change, and ${bad} of those can mislead. The [content guide](content-guide.md) sets the rules. “…” stands for a value filled in later. Text that publishers write in their catalogs is not listed here.`,
    '',
    '| Page | Its own lines | Files it shares with other pages |',
    '| --- | --- | --- |',
    ...[...pages].map(([page, list]) => {
      const mine = own(page);
      const n = mine.reduce((sum, file) => sum + textsIn(file).length, 0);
      const shared = list.filter((file) => !mine.includes(file) && textsIn(file).length).length;
      return `| ${names[page] ?? page} | ${n} | ${shared} |`;
    }),
    '',
    ...[...pages.keys()].flatMap((page) => [
      `## ${names[page] ?? page}`,
      '',
      ...own(page).flatMap(section),
    ]),
    '## Shared by several pages',
    '',
    ...common.flatMap(([file, by]) => {
      const [head, ...rest] = section(file);
      return head
        ? [
            head,
            '',
            `Used by: ${by.length === pages.size ? 'every page' : by.join(', ')}.`,
            ...rest,
          ]
        : [];
    }),
  ]
    .join('\n')
    .trimEnd()
    .concat('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(join(VIEWER, INVENTORY), inventory());
  console.log(`Wrote ${INVENTORY}`);
}
