import { env } from 'cloudflare:workers';
import type { ViewerTheme } from '../lib/theme';
import type { CatalogServicePort, CloudflareWorkerEnv, SearchEnginePort } from './ports';

export async function getCloudflareWorkerEnv(): Promise<CloudflareWorkerEnv | undefined> {
  return env as unknown as CloudflareWorkerEnv;
}

export async function loadNodeCatalogService(
  _searchEngine?: SearchEnginePort,
): Promise<CatalogServicePort> {
  throw new Error('Node local catalog runtime is not available on Cloudflare Workers.');
}

export async function loadNodeThemeFile(_path: string): Promise<ViewerTheme> {
  throw new Error(
    'Filesystem theme loading is not available on Cloudflare Workers; set DDK_VIEWER_THEME_JSON instead.',
  );
}
