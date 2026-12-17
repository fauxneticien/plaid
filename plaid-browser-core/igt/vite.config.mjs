// Stock plaid-igt, unchanged, on the browser backend: IGT's own Vite config with the /api proxy taken out and the
// page shim (src/shim/igt-entry.ts) injected before the app's script, so its /api/v1 calls go to the backend worker.
//   cd plaid-igt && npx vite --config ../plaid-browser-core/igt/vite.config.mjs
import { fileURLToPath } from 'node:url';
import igtConfig from '../../plaid-igt/vite.config.js';

const IGT = fileURLToPath(new URL('../../plaid-igt/', import.meta.url));
const HERE = fileURLToPath(new URL('../', import.meta.url));
const ENTRY = fileURLToPath(new URL('../src/shim/igt-entry.ts', import.meta.url));

export default (env) => {
  const c = igtConfig(env);
  c.root = IGT;
  c.server = { ...c.server, port: 5192, strictPort: true, host: '127.0.0.1', proxy: {} };
  c.server.fs = { ...(c.server.fs ?? {}), allow: [...(c.server.fs?.allow ?? []), HERE] };
  c.optimizeDeps = { ...(c.optimizeDeps ?? {}), exclude: [...(c.optimizeDeps?.exclude ?? []), '@sqlite.org/sqlite-wasm'] };
  c.worker = { ...(c.worker ?? {}), format: 'es' };
  c.plugins = [...(c.plugins ?? []), {
    name: 'plaid-browser-core-shim',
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{ tag: 'script', attrs: { type: 'module', src: `/@fs${ENTRY}` }, injectTo: 'head-prepend' }],
    },
  }];
  return c;
};
