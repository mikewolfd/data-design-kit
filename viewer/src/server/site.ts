import { readLegacyLocalsEnv } from './container';
import { getCloudflareWorkerEnv } from './runtime-target';

/**
 * The one address search engines should list. A site can answer on several, such as a test copy, and each would
 * otherwise be listed as pages of its own. Without DDK_SITE_URL it is the address that was asked.
 */
export async function siteOrigin(url: URL, locals?: unknown): Promise<string> {
  const set =
    readLegacyLocalsEnv(locals)?.DDK_SITE_URL ??
    (await getCloudflareWorkerEnv())?.DDK_SITE_URL ??
    globalThis.process?.env?.DDK_SITE_URL;
  if (typeof set !== 'string' || !set.trim()) return url.origin;
  const site = URL.parse(set.trim());
  if (!site || !/^https?:$/.test(site.protocol))
    throw new Error('DDK_SITE_URL must be a web address.');
  return site.origin;
}
