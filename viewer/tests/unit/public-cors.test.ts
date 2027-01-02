import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isPublicAudience, isPublicCorsRequest } from '../../src/server/http';

const VIEWER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const CORS_PATHS = [
  '/api/search',
  '/api/passages',
  '/api/facets',
  '/api/resolve',
  '/api/graph',
  '/api/mcp',
] as const;
const CSP = "frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

function makeThrowingRuntimeLocals(): unknown {
  return {
    get runtime() {
      throw new Error('Astro.locals.runtime has been removed in Astro v6.');
    },
  };
}

function makeThrowingEnvLocals(): unknown {
  return {
    runtime: {
      get env() {
        throw new Error('Astro.locals.runtime.env has been removed in Astro v6.');
      },
    },
  };
}

test('isPublicAudience and isPublicCorsRequest survive throwing Astro v6 locals getters', async () => {
  const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
  try {
    process.env.DDK_VIEWER_AUDIENCE = 'public';
    for (const locals of [makeThrowingRuntimeLocals(), makeThrowingEnvLocals()]) {
      assert.equal(await isPublicAudience(locals), true);
      for (const path of CORS_PATHS) {
        assert.equal(await isPublicCorsRequest(path, locals), true);
      }
      assert.equal(await isPublicCorsRequest('/api/catalogs', locals), false);
    }

    process.env.DDK_VIEWER_AUDIENCE = 'local';
    for (const locals of [makeThrowingRuntimeLocals(), makeThrowingEnvLocals()]) {
      assert.equal(await isPublicAudience(locals), false);
      for (const path of CORS_PATHS) {
        assert.equal(await isPublicCorsRequest(path, locals), false);
      }
    }

    delete process.env.DDK_VIEWER_AUDIENCE;
    for (const locals of [makeThrowingRuntimeLocals(), makeThrowingEnvLocals()]) {
      assert.equal(await isPublicAudience(locals), false);
      assert.equal(await isPublicCorsRequest('/api/search', locals), false);
    }
  } finally {
    if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
  }
});

test('middleware applies public CORS and CSP with cloudflare:workers env and throwing Astro v6 locals', () => {
  const tsxCli = join(VIEWER_DIR, 'node_modules/tsx/dist/cli.mjs');
  const middlewareUrl = pathToFileURL(join(VIEWER_DIR, 'src/middleware.ts')).href;
  const httpUrl = pathToFileURL(join(VIEWER_DIR, 'src/server/http.ts')).href;
  const cfRuntimeTargetUrl = pathToFileURL(
    join(VIEWER_DIR, 'src/server/runtime-target.cloudflare.ts'),
  ).href;

  const runner = `
    import assert from 'node:assert/strict';
    import { register } from 'node:module';

    async function main() {
    const hookSource = \`
      const cfEnvModule = 'data:text/javascript,' + encodeURIComponent(
        'export const env = new Proxy({}, { get: (_t, key) => globalThis.__TEST_CF_ENV__?.[key] });'
      );
      const astroMwModule = 'data:text/javascript,' + encodeURIComponent(
        'export const defineMiddleware = (fn) => fn;'
      );
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === 'cloudflare:workers') return { url: cfEnvModule, shortCircuit: true };
        if (specifier === 'astro:middleware') return { url: astroMwModule, shortCircuit: true };
        if (
          (specifier === './runtime-target' || specifier === './runtime-target.ts') &&
          context.parentURL &&
          context.parentURL.includes('/src/server/')
        ) {
          return { url: ${JSON.stringify(cfRuntimeTargetUrl)}, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
    \`;
    register('data:text/javascript,' + encodeURIComponent(hookSource));

    const { onRequest } = await import(${JSON.stringify(middlewareUrl)});
    const { isPublicAudience, isPublicCorsRequest } = await import(${JSON.stringify(httpUrl)});

    const corsPaths = ${JSON.stringify(CORS_PATHS)};
    const csp = ${JSON.stringify(CSP)};
    const throwingLocalsVariants = [
      {
        label: 'throwing runtime getter',
        locals: {
          get runtime() {
            throw new Error('Astro.locals.runtime has been removed in Astro v6.');
          },
        },
      },
      {
        label: 'throwing runtime.env getter',
        locals: {
          runtime: {
            get env() {
              throw new Error('Astro.locals.runtime.env has been removed in Astro v6.');
            },
          },
        },
      },
    ];

    const processDesc = Object.getOwnPropertyDescriptor(globalThis, 'process');
    try {
      // Simulate pure workerd with no globalThis.process fallback.
      Object.defineProperty(globalThis, 'process', {
        value: undefined,
        configurable: true,
        writable: true,
      });

      // Public audience via cloudflare:workers env.
      globalThis.__TEST_CF_ENV__ = { DDK_VIEWER_AUDIENCE: 'public' };
      for (const { label, locals } of throwingLocalsVariants) {
        assert.equal(await isPublicAudience(locals), true, label);
        for (const path of corsPaths) {
          assert.equal(await isPublicCorsRequest(path, locals), true, label + ' ' + path);

          let nextCalled = false;
          const preflight = await onRequest(
            {
              request: new Request('https://ddk.example' + path, { method: 'OPTIONS' }),
              url: new URL('https://ddk.example' + path),
              redirect: (to, status) => Response.redirect(to, status),
              locals,
            },
            async () => {
              nextCalled = true;
              return new Response('should not run', { status: 500 });
            },
          );
          assert.equal(nextCalled, false, 'OPTIONS preflight must short-circuit: ' + path);
          assert.equal(preflight.status, 204);
          assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
          assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
          assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Content-Type, Accept, Mcp-Session-Id');
          assert.equal(preflight.headers.get('Access-Control-Max-Age'), '600');
          assert.equal(preflight.headers.get('X-Content-Type-Options'), 'nosniff');
          assert.equal(preflight.headers.get('Content-Security-Policy'), csp);

          for (const method of ['GET', 'POST']) {
            let called = false;
            const res = await onRequest(
              {
                request: new Request('https://ddk.example' + path, { method }),
                url: new URL('https://ddk.example' + path),
                redirect: (to, status) => Response.redirect(to, status),
                locals,
              },
              async () => {
                called = true;
                return new Response('{"ok":true}', {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            );
            assert.equal(called, true);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
            assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
            assert.equal(res.headers.get('Content-Security-Policy'), csp);
            assert.equal(await res.text(), '{"ok":true}');
          }
        }

        // Non-CORS path must remain unaffected (no CORS header, next still called, CSP set).
        for (const method of ['OPTIONS', 'GET', 'POST']) {
          let called = false;
          const res = await onRequest(
            {
              request: new Request('https://ddk.example/api/catalogs', { method }),
              url: new URL('https://ddk.example/api/catalogs'),
              redirect: (to, status) => Response.redirect(to, status),
              locals,
            },
            async () => {
              called = true;
              return new Response('{"catalogs":[]}', { status: 200 });
            },
          );
          assert.equal(called, true);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
          assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
          assert.equal(res.headers.get('Content-Security-Policy'), csp);
        }
      }

      // Local audience via cloudflare:workers env must NOT receive public CORS headers.
      globalThis.__TEST_CF_ENV__ = { DDK_VIEWER_AUDIENCE: 'local' };
      for (const { label, locals } of throwingLocalsVariants) {
        assert.equal(await isPublicAudience(locals), false, label);
        for (const path of corsPaths) {
          assert.equal(await isPublicCorsRequest(path, locals), false, label + ' ' + path);
          for (const method of ['OPTIONS', 'GET', 'POST']) {
            let called = false;
            const res = await onRequest(
              {
                request: new Request('https://ddk.example' + path, { method }),
                url: new URL('https://ddk.example' + path),
                redirect: (to, status) => Response.redirect(to, status),
                locals,
              },
              async () => {
                called = true;
                return new Response('{"local":true}', { status: 200 });
              },
            );
            assert.equal(called, true);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
            assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
            assert.equal(res.headers.get('Content-Security-Policy'), csp);
          }
        }
      }
    } finally {
      delete globalThis.__TEST_CF_ENV__;
      if (processDesc) Object.defineProperty(globalThis, 'process', processDesc);
    }
    }

    main().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;

  execFileSync(process.execPath, [tsxCli, '-e', runner], {
    cwd: VIEWER_DIR,
    stdio: 'pipe',
  });
});

test('isPublicAudience fails closed on empty/non-public workerEnv even when process.env is public', async () => {
  const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
  const navigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    process.env.DDK_VIEWER_AUDIENCE = 'public';

    // Empty workerEnv via locals.runtime.env must fail closed instead of falling through to process.env.
    assert.equal(await isPublicAudience({ runtime: { env: {} } }), false);
    for (const path of CORS_PATHS) {
      assert.equal(await isPublicCorsRequest(path, { runtime: { env: {} } }), false);
    }

    // Explicit non-public workerEnv overrides process.env = 'public' and fails closed.
    assert.equal(
      await isPublicAudience({ runtime: { env: { DDK_VIEWER_AUDIENCE: 'internal' } } }),
      false,
    );
    for (const path of CORS_PATHS) {
      assert.equal(
        await isPublicCorsRequest(path, {
          runtime: { env: { DDK_VIEWER_AUDIENCE: 'internal' } },
        }),
        false,
      );
    }

    // Null, non-object, and throwing workerEnv property accesses fail closed.
    assert.equal(await isPublicAudience({ runtime: { env: null } }), false);
    assert.equal(await isPublicAudience({ runtime: { env: 'public' } }), false);
    assert.equal(
      await isPublicAudience({
        runtime: {
          env: {
            get DDK_VIEWER_AUDIENCE() {
              throw new Error('env getter failure');
            },
          },
        },
      }),
      false,
    );

    // Explicit Cloudflare Workers runtime with unavailable workerEnv must not fall back to process.env.
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Cloudflare-Workers' },
      configurable: true,
      writable: true,
    });
    assert.equal(await isPublicAudience({}), false);
    assert.equal(await isPublicAudience(makeThrowingRuntimeLocals()), false);
    assert.equal(
      await isPublicAudience({ runtime: { env: { DDK_VIEWER_AUDIENCE: 'public' } } }),
      true,
    );

    // Explicit workerEnv = { DDK_VIEWER_AUDIENCE: 'public' } wins over non-public process.env.
    process.env.DDK_VIEWER_AUDIENCE = 'internal';
    assert.equal(
      await isPublicAudience({ runtime: { env: { DDK_VIEWER_AUDIENCE: 'public' } } }),
      true,
    );
    assert.equal(
      await isPublicCorsRequest('/api/search', {
        runtime: { env: { DDK_VIEWER_AUDIENCE: 'public' } },
      }),
      true,
    );
  } finally {
    if (navigatorDesc) Object.defineProperty(globalThis, 'navigator', navigatorDesc);
    else delete (globalThis as { navigator?: unknown }).navigator;
    if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
    else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
  }
});

test('middleware fails closed when cloudflare:workers env omits or restricts DDK_VIEWER_AUDIENCE under nodejs_compat', () => {
  const tsxCli = join(VIEWER_DIR, 'node_modules/tsx/dist/cli.mjs');
  const middlewareUrl = pathToFileURL(join(VIEWER_DIR, 'src/middleware.ts')).href;
  const httpUrl = pathToFileURL(join(VIEWER_DIR, 'src/server/http.ts')).href;
  const cfRuntimeTargetUrl = pathToFileURL(
    join(VIEWER_DIR, 'src/server/runtime-target.cloudflare.ts'),
  ).href;

  const runner = `
    import assert from 'node:assert/strict';
    import { register } from 'node:module';

    async function main() {
      const hookSource = \`
        const cfEnvModule = 'data:text/javascript,' + encodeURIComponent(
          'export let env = {}; export const __setEnv = (value) => { env = value; };'
        );
        const astroMwModule = 'data:text/javascript,' + encodeURIComponent(
          'export const defineMiddleware = (fn) => fn;'
        );
        export async function resolve(specifier, context, nextResolve) {
          if (specifier === 'cloudflare:workers') return { url: cfEnvModule, shortCircuit: true };
          if (specifier === 'astro:middleware') return { url: astroMwModule, shortCircuit: true };
          if (
            (specifier === './runtime-target' || specifier === './runtime-target.ts') &&
            context.parentURL &&
            context.parentURL.includes('/src/server/')
          ) {
            return { url: ${JSON.stringify(cfRuntimeTargetUrl)}, shortCircuit: true };
          }
          return nextResolve(specifier, context);
        }
      \`;
      register('data:text/javascript,' + encodeURIComponent(hookSource));

      const cfWorkers = await import('cloudflare:workers');
      const { onRequest } = await import(${JSON.stringify(middlewareUrl)});
      const { isPublicAudience, isPublicCorsRequest } = await import(${JSON.stringify(httpUrl)});
      const corsPaths = ${JSON.stringify(CORS_PATHS)};
      const csp = ${JSON.stringify(CSP)};
      const locals = {
        get runtime() {
          throw new Error('Astro.locals.runtime has been removed in Astro v6.');
        },
      };

      const prevAudience = process.env.DDK_VIEWER_AUDIENCE;
      const navigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      try {
        // Simulate workerd with nodejs_compat exposing process.env.DDK_VIEWER_AUDIENCE = 'public'.
        process.env.DDK_VIEWER_AUDIENCE = 'public';
        Object.defineProperty(globalThis, 'navigator', {
          value: { userAgent: 'Cloudflare-Workers' },
          configurable: true,
          writable: true,
        });

        const failClosedCases = [
          { label: 'empty workerEnv {}', env: {} },
          { label: 'internal workerEnv', env: { DDK_VIEWER_AUDIENCE: 'internal' } },
          { label: 'undefined workerEnv in workerd', env: undefined },
          { label: 'null workerEnv in workerd', env: null },
        ];
        for (const { label, env } of failClosedCases) {
          cfWorkers.__setEnv(env);
          assert.equal(await isPublicAudience(locals), false, label);
          for (const path of corsPaths) {
            assert.equal(await isPublicCorsRequest(path, locals), false, label + ' ' + path);
            for (const method of ['OPTIONS', 'GET', 'POST']) {
              let called = false;
              const res = await onRequest(
                {
                  request: new Request('https://ddk.example' + path, { method }),
                  url: new URL('https://ddk.example' + path),
                  redirect: (to, status) => Response.redirect(to, status),
                  locals,
                },
                async () => {
                  called = true;
                  return new Response('{"ok":false}', { status: 200 });
                },
              );
              assert.equal(called, true, label + ' must call next for ' + method + ' ' + path);
              assert.equal(res.status, 200, label);
              assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, label);
              assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff', label);
              assert.equal(res.headers.get('Content-Security-Policy'), csp, label);
            }
          }
        }

        // Throwing workerEnv property getter must fail closed without throwing HTTP 500.
        cfWorkers.__setEnv({
          get DDK_VIEWER_AUDIENCE() {
            throw new Error('broken env binding');
          },
        });
        assert.equal(await isPublicAudience(locals), false, 'throwing workerEnv getter');

        // Explicit null workerEnv fails closed even when navigator.userAgent is not Cloudflare-Workers.
        if (navigatorDesc) Object.defineProperty(globalThis, 'navigator', navigatorDesc);
        else delete globalThis.navigator;
        cfWorkers.__setEnv(null);
        assert.equal(await isPublicAudience(locals), false, 'null workerEnv without workerd UA');
        cfWorkers.__setEnv({});
        assert.equal(await isPublicAudience(locals), false, 'empty workerEnv without workerd UA');

        // Explicit workerEnv = { DDK_VIEWER_AUDIENCE: 'public' } enables exact CORS headers.
        process.env.DDK_VIEWER_AUDIENCE = 'internal';
        cfWorkers.__setEnv({ DDK_VIEWER_AUDIENCE: 'public' });
        assert.equal(await isPublicAudience(locals), true, 'public workerEnv');
        for (const path of corsPaths) {
          assert.equal(await isPublicCorsRequest(path, locals), true, 'public workerEnv ' + path);
          let nextCalled = false;
          const preflight = await onRequest(
            {
              request: new Request('https://ddk.example' + path, { method: 'OPTIONS' }),
              url: new URL('https://ddk.example' + path),
              redirect: (to, status) => Response.redirect(to, status),
              locals,
            },
            async () => {
              nextCalled = true;
              return new Response('should not run', { status: 500 });
            },
          );
          assert.equal(nextCalled, false);
          assert.equal(preflight.status, 204);
          assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
          assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
          assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Content-Type, Accept, Mcp-Session-Id');
          assert.equal(preflight.headers.get('Access-Control-Max-Age'), '600');
          assert.equal(preflight.headers.get('X-Content-Type-Options'), 'nosniff');
          assert.equal(preflight.headers.get('Content-Security-Policy'), csp);

          const res = await onRequest(
            {
              request: new Request('https://ddk.example' + path, { method: 'GET' }),
              url: new URL('https://ddk.example' + path),
              redirect: (to, status) => Response.redirect(to, status),
              locals,
            },
            async () => new Response('{"ok":true}', { status: 200 }),
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
          assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
          assert.equal(res.headers.get('Access-Control-Allow-Headers'), 'Content-Type, Accept, Mcp-Session-Id');
          assert.equal(res.headers.get('Access-Control-Max-Age'), '600');
          assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
          assert.equal(res.headers.get('Content-Security-Policy'), csp);
        }
      } finally {
        if (navigatorDesc) Object.defineProperty(globalThis, 'navigator', navigatorDesc);
        else delete globalThis.navigator;
        if (prevAudience === undefined) delete process.env.DDK_VIEWER_AUDIENCE;
        else process.env.DDK_VIEWER_AUDIENCE = prevAudience;
      }
    }

    main().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;

  execFileSync(process.execPath, [tsxCli, '-e', runner], {
    cwd: VIEWER_DIR,
    stdio: 'pipe',
  });
});
