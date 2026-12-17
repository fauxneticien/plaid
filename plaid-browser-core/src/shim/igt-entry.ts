/**
 * Loaded before a stock app's own script (igt/vite.config.mjs injects it): starts the backend worker and takes
 * the app's /api/v1 calls.
 *
 * ILLUSION: the local account is fixed at build time (VITE_PLAID_LOCAL_EMAIL / VITE_PLAID_LOCAL_PASSWORD, by
 * default the throwaway test account the golden recordings use); the core reads PLAID_ADMIN_EMAIL /
 * PLAID_ADMIN_PASSWORD at its first start.
 */
import { installShim } from './page.ts';

const env = (import.meta as any).env ?? {};
const shim = installShim({
  admin: {
    email: env.VITE_PLAID_LOCAL_EMAIL ?? 'pin@example.com',
    password: env.VITE_PLAID_LOCAL_PASSWORD ?? 'pin-test-password',
  },
  // a seed folder the dev server serves (igt/vite.config.mjs, PLAID_SEED_DIR), loaded on a first visit
  seed: env.VITE_PLAID_SEED || undefined,
});
(globalThis as any).__plaidBrowserCore = shim;
shim.ready.catch((e) => console.error('browser backend failed to start:', e));
