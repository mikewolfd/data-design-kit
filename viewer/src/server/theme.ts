import { parseViewerTheme, type ViewerTheme } from '../lib/theme';
import { readLegacyLocalsEnv } from './container';
import { getCloudflareWorkerEnv, loadNodeThemeFile } from './runtime-target';

const maximumBytes = 16_384;

export async function loadViewerTheme(path?: string): Promise<ViewerTheme> {
  if (!path?.trim()) return parseViewerTheme();
  return await loadNodeThemeFile(path);
}

export function loadViewerThemeFromJson(rawJson?: string): ViewerTheme | undefined {
  if (!rawJson?.trim()) return undefined;
  const byteLength = new TextEncoder().encode(rawJson).byteLength;
  if (byteLength > maximumBytes) {
    throw new Error('The viewer theme JSON exceeds 16,384 bytes.');
  }
  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch {
    throw new Error('The viewer theme must contain valid JSON.');
  }
  return parseViewerTheme(value);
}

let configured: Promise<ViewerTheme> | undefined;

/** Read operator configuration safely on both Cloudflare Workers (`DDK_VIEWER_THEME_JSON`) and Node (`DDK_VIEWER_THEME_CONFIG`). */
export async function configuredViewerTheme(locals?: unknown): Promise<ViewerTheme> {
  const localsJson = readLegacyLocalsEnv(locals)?.DDK_VIEWER_THEME_JSON;
  const workerEnv = await getCloudflareWorkerEnv();
  const inlineJson =
    (typeof localsJson === 'string' && localsJson) ||
    (typeof workerEnv?.DDK_VIEWER_THEME_JSON === 'string' && workerEnv.DDK_VIEWER_THEME_JSON) ||
    (typeof (globalThis as any).process?.env?.DDK_VIEWER_THEME_JSON === 'string' &&
      (globalThis as any).process.env.DDK_VIEWER_THEME_JSON) ||
    undefined;
  if (inlineJson) {
    return loadViewerThemeFromJson(inlineJson) ?? parseViewerTheme();
  }
  const configPath = (globalThis as any).process?.env?.DDK_VIEWER_THEME_CONFIG as
    | string
    | undefined;
  if (!configPath?.trim()) {
    return parseViewerTheme();
  }
  return await (configured ??= loadViewerTheme(configPath));
}
