// Stock plaid-igt, unchanged, on the browser backend: IGT's own Vite config with the browser backend's plugin
// (../vite/plugin.mjs: page shim, optional seed, optional HTTPS proxy host).
//   cd plaid-igt && npx vite --config ../plaid-browser-core/igt/vite.config.mjs     # http://127.0.0.1:5192/
import { fileURLToPath } from 'node:url';
import igtConfig from '../../plaid-igt/vite.config.js';
import { browserCoreConfig } from '../vite/plugin.mjs';

export default (env) => {
  const c = igtConfig(env);
  c.root = fileURLToPath(new URL('../../plaid-igt/', import.meta.url));
  return browserCoreConfig(c, { port: 5192 });
};
