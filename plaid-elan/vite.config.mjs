// plaid-elan on the browser backend (../plaid-browser-core/vite/plugin.mjs: page shim, optional seed, optional
// HTTPS proxy host). For a real core instead, drop browserCoreConfig and proxy /api to it, as plaid-igt does.
//   npx vite --config vite.config.mjs     # http://127.0.0.1:5193/
import { fileURLToPath } from 'node:url';
import { browserCoreConfig } from '../plaid-browser-core/vite/plugin.mjs';

export default () => browserCoreConfig({ root: fileURLToPath(new URL('.', import.meta.url)), server: {} }, { port: 5193 });
