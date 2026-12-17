// Vite plugin: run a stock (or new) Plaid app on the browser backend. Injects the page shim
// (src/shim/igt-entry.ts) before the app's own script, so its /api/v1 calls go to the backend worker.
//   PLAID_SEED_DIR=<folder from scripts/make-seed.ts>  served at /__seed/, loaded on a browser's first visit
//   PLAID_PUBLIC_HOST=<host> PLAID_PUBLIC_PORT=<port>   when the page is reached through an HTTPS proxy (allowed
//                                                       host, hot reload over wss)
import { createReadStream, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// the fork's checkout: the app, this package, plaid-client-js and plaid-convert (which the client imports from)
const FORK = fileURLToPath(new URL('../../', import.meta.url));
const ENTRY = fileURLToPath(new URL('../src/shim/igt-entry.ts', import.meta.url));

/** Settings to merge into the app's Vite config: no /api proxy, the fork's packages readable, the SQLite WASM package left as is. */
export function browserCoreConfig(c, { port }) {
  c.server = { ...c.server, port, strictPort: true, host: '127.0.0.1', proxy: {} };
  c.server.fs = { ...(c.server.fs ?? {}), allow: [...(c.server.fs?.allow ?? []), FORK] };
  const host = process.env.PLAID_PUBLIC_HOST;
  if (host) {
    c.server.allowedHosts = [host];
    c.server.hmr = { protocol: 'wss', host, clientPort: Number(process.env.PLAID_PUBLIC_PORT ?? 443) };
  }
  c.optimizeDeps = { ...(c.optimizeDeps ?? {}), exclude: [...(c.optimizeDeps?.exclude ?? []), '@sqlite.org/sqlite-wasm'] };
  c.worker = { ...(c.worker ?? {}), format: 'es' };
  const seedDir = process.env.PLAID_SEED_DIR;
  if (seedDir) c.define = { ...(c.define ?? {}), 'import.meta.env.VITE_PLAID_SEED': JSON.stringify('/__seed/') };
  c.plugins = [...(c.plugins ?? []), ...browserCorePlugins(seedDir)];
  return c;
}

function browserCorePlugins(seedDir) {
  return [{
    name: 'plaid-browser-core-shim',
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{ tag: 'script', attrs: { type: 'module', src: `/@fs${ENTRY}` }, injectTo: 'head-prepend' }],
    },
  }, seedDir && {
    name: 'plaid-browser-core-seed',
    configureServer(server) {
      server.middlewares.use('/__seed/', (req, res, next) => {
        const file = join(seedDir, normalize(decodeURIComponent(req.url.split('?')[0])));
        if (!file.startsWith(join(seedDir, '/'))) return next();
        try {
          res.setHeader('content-length', statSync(file).size);
          res.setHeader('cache-control', 'no-store');
          createReadStream(file).pipe(res);
        } catch { next(); }
      });
    },
  }].filter(Boolean);
}
