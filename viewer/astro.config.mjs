import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import node from '@astrojs/node';
import react from '@astrojs/react';

const adapterTarget = (process.env.DDK_ASTRO_ADAPTER ?? 'cloudflare').trim().toLowerCase();
const isNodeTarget = adapterTarget === 'node';

const nodeRuntimeTargetPath = fileURLToPath(
  new URL('./src/server/runtime-target.ts', import.meta.url),
);
const cloudflareRuntimeTargetPath = fileURLToPath(
  new URL('./src/server/runtime-target.cloudflare.ts', import.meta.url),
);
const hysnappyWorkerdPath = fileURLToPath(
  new URL('./src/server/hysnappy-workerd.ts', import.meta.url),
);
const mcpValidatorWorkerdPath = fileURLToPath(
  new URL('./src/server/mcp-validator-workerd.ts', import.meta.url),
);

const cloudflareNoEvalMcpValidatorPlugin = {
  name: 'ddk-cloudflare-no-eval-mcp-validator',
  enforce: 'pre',
  resolveId(source, importer) {
    if (
      importer &&
      importer.includes('@modelcontextprotocol/sdk') &&
      (source === '../validation/ajv-provider.js' || source.endsWith('/validation/ajv-provider.js'))
    ) {
      return mcpValidatorWorkerdPath;
    }
    return null;
  },
};

const viewerRoot = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function generateThirdPartyNotices() {
  const pkg = JSON.parse(await readFile(join(viewerRoot, 'package.json'), 'utf8'));
  const deps = Object.keys(pkg.dependencies ?? {}).sort();
  const sections = [
    'Third-Party Runtime Dependency Licenses (ddk-viewer)',
    '====================================================',
    '',
  ];
  for (const dep of deps) {
    const depDir = join(viewerRoot, 'node_modules', ...dep.split('/'));
    const depPkgPath = join(depDir, 'package.json');
    if (!existsSync(depPkgPath)) continue;
    const depPkg = JSON.parse(await readFile(depPkgPath, 'utf8'));
    const license = typeof depPkg.license === 'string'
      ? depPkg.license
      : (depPkg.license?.type ?? 'SEE LICENSE FILE');
    sections.push(`## ${dep}@${depPkg.version ?? 'unknown'} (${license})`);
    const licenseCandidate = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENSE-APACHE', 'LICENSE-MIT']
      .map((name) => join(depDir, name))
      .find((candidate) => existsSync(candidate));
    if (licenseCandidate) {
      sections.push((await readFile(licenseCandidate, 'utf8')).trim());
    }
    const noticeCandidate = ['NOTICE', 'NOTICE.md', 'NOTICE.txt']
      .map((name) => join(depDir, name))
      .find((candidate) => existsSync(candidate));
    if (noticeCandidate) {
      sections.push('', '### NOTICE', (await readFile(noticeCandidate, 'utf8')).trim());
    }
    sections.push('', '---', '');
  }
  return sections.join('\n');
}

const distributionNotices = {
  name: 'distribution-notices',
  hooks: {
    'astro:build:done': async ({ dir }) => {
      const outDir = fileURLToPath(dir);
      await writeFile(join(outDir, 'LICENSE.txt'), await readFile(join(repoRoot, 'LICENSE')));
      await writeFile(join(outDir, 'NOTICE.txt'), await readFile(join(repoRoot, 'NOTICE')));
      await writeFile(join(outDir, 'third-party-licenses.txt'), await generateThirdPartyNotices(), 'utf8');
    },
  },
};

export default defineConfig({
  integrations: [react(), distributionNotices],
  output: 'server',
  session: false,
  adapter: isNodeTarget
    ? node({ mode: 'standalone' })
    : cloudflare({
        imageService: 'passthrough',
        prerenderEnvironment: 'node',
      }),
  vite: isNodeTarget
    ? {}
    : {
        plugins: [cloudflareNoEvalMcpValidatorPlugin],
        resolve: {
          alias: [
            { find: 'hysnappy', replacement: hysnappyWorkerdPath },
            { find: nodeRuntimeTargetPath, replacement: cloudflareRuntimeTargetPath },
            { find: './runtime-target', replacement: cloudflareRuntimeTargetPath },
            { find: '../server/runtime-target', replacement: cloudflareRuntimeTargetPath },
            { find: '../../server/runtime-target', replacement: cloudflareRuntimeTargetPath },
            { find: '../../../server/runtime-target', replacement: cloudflareRuntimeTargetPath },
          ],
        },
      },
  devToolbar: { enabled: false },
  server: { host: '127.0.0.1', port: 4321 },
});
