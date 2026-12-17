/**
 * The browser backend in a dedicated worker: SQLite WASM in OPFS, answering requests the page shim
 * (src/shim/page.ts) forwards.
 *
 * Messages in:  {type: 'init', admin: {email, password}, seed?: url}  once, first
 *               `seed`: a folder made by scripts/make-seed.ts (manifest.json, plaid.db, media/), loaded when this
 *               origin has no database yet: for demos and manual checks.
 *               {type: 'request', id, method, url, headers: [name, value][], body: ArrayBuffer | null}
 * Messages out: {type: 'ready'} | {type: 'failed', message}
 *               {type: 'response', id, status, headers: [name, value][], body: ArrayBuffer}
 * Requests that arrive before the backend is ready wait for it.
 */
import schemaSql from '../sql/schema.generated.sql?raw';
import { openWasmDb, opfsSecret } from '../../adapters/sqlite-wasm.ts';
import { opfsFiles } from '../../adapters/opfs-files.ts';
import { createBackend, type Backend } from './main.ts';

let ready: Promise<Backend> | null = null;

self.onmessage = async ({ data: m }: MessageEvent) => {
  if (m.type === 'init') {
    ready = (async () => {
      const files = opfsFiles();
      const get = async (path: string) => {
        const res = await fetch(new URL(path, m.seed));
        if (!res.ok) throw new Error(`seed: ${path}: ${res.status}`);
        return res;
      };
      const db = await openWasmDb('/plaid.db', m.seed ? async () => (await get('plaid.db')).arrayBuffer() : undefined);
      if (db.seeded) {
        const { files: list } = await (await get('manifest.json')).json();
        for (const path of list as string[]) if (path !== 'plaid.db') await files.put(path, await (await get(path)).blob());
      }
      return createBackend({ db, schemaSql, admin: m.admin, secret: await opfsSecret(), files });
    })();
    ready.then(() => self.postMessage({ type: 'ready' }), (e) => self.postMessage({ type: 'failed', message: String(e?.message ?? e) }));
    return;
  }
  if (m.type !== 'request') return;
  let status = 500;
  let headers: [string, string][] = [['content-type', 'application/json']];
  let body: ArrayBuffer;
  try {
    if (!ready) throw new Error('browser backend: request before init');
    const backend = await ready;
    const res = await backend.handle(new Request(m.url, {
      method: m.method, headers: m.headers, body: m.body && !['GET', 'HEAD'].includes(m.method) ? m.body : undefined,
    }));
    status = res.status;
    headers = [...res.headers];
    body = await res.arrayBuffer();
  } catch (e) {
    body = new TextEncoder().encode(JSON.stringify({ error: String((e as Error)?.message ?? e) })).buffer as ArrayBuffer;
  }
  (self as unknown as Worker).postMessage({ type: 'response', id: m.id, status, headers, body }, [body]);
};
