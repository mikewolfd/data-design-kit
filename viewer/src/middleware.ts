import { defineMiddleware } from 'astro:middleware';
import { oldLinkTarget } from './lib/screens/links';
import {
  isPublicCorsRequest,
  publicCorsPreflightResponse,
  withPublicCorsHeaders,
} from './server/http';

const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])$/;
const oldPages = /^\/(workbench|datamap|ontology)\/?$/;

export const onRequest = defineMiddleware(async ({ request, url, redirect, locals }, next) => {
  if (globalThis.process?.env?.DDK_VIEWER_AUDIENCE === 'local') {
    const host = request.headers.get('host') ?? url.host;
    const origin = request.headers.get('origin');
    if (
      !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(host) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      (origin !== null && origin !== `${url.protocol}//${host}`)
    )
      return new Response('This local viewer accepts same-origin loopback requests only.', {
        status: 403,
      });
  }
  /* A link typed without https would otherwise open unencrypted. Only the public site has a certificate. */
  if (
    globalThis.process?.env?.DDK_PLATFORM === 'cloudflare' &&
    url.protocol === 'http:' &&
    !loopback.test(url.hostname)
  )
    return redirect(`https://${url.host}${url.pathname}${url.search}`, 308);
  const allowPublicCors = await isPublicCorsRequest(url.pathname, locals);
  if (allowPublicCors && request.method === 'OPTIONS') {
    const preflight = publicCorsPreflightResponse();
    preflight.headers.set(
      'Content-Security-Policy',
      "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    );
    return preflight;
  }
  const moved = oldPages.test(url.pathname)
    ? oldLinkTarget(url.searchParams, url.pathname)
    : undefined;
  const raw = moved ? redirect(moved, 302) : await next();
  const response = allowPublicCors ? withPublicCorsHeaders(raw) : raw;
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set(
    'Content-Security-Policy',
    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  );
  return response;
});
