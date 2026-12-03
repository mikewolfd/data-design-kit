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

export default defineConfig({
  integrations: [react()],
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
