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
const SEED_VERSION = 'plaid-seed-version.txt';
async function readText(dir: FileSystemDirectoryHandle, name: string): Promise<string | null> {
  try { return await (await (await dir.getFileHandle(name)).getFile()).text(); } catch { return null; }
}
async function writeText(dir: FileSystemDirectoryHandle, name: string, text: string): Promise<void> {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(text);
  await w.close();
}

self.onmessage = async ({ data: m }: MessageEvent) => {
  if (m.type === 'init') {
    ready = (async () => {
      const files = opfsFiles();
      const get = async (path: string) => {
        const res = await fetch(new URL(path, m.seed));
        if (!res.ok) throw new Error(`seed: ${path}: ${res.status}`);
        return res;
      };
      // ILLUSION (demos): a browser's database follows the page's seed. One loaded from another version of the
      // seed (or from a seed before versions) is replaced, with its media files; edits made since are lost.
      const manifest = m.seed ? await (await get('manifest.json')).json() : null;
      const root = await navigator.storage.getDirectory();
      const had = manifest ? await readText(root, SEED_VERSION) : null;
      const db = await openWasmDb('/plaid.db', manifest ? async () => (await get('plaid.db')).arrayBuffer() : undefined,
        manifest != null && had !== manifest.version);
      if (db.seeded) {
        await root.removeEntry('plaid-files', { recursive: true }).catch(() => {});
        for (const path of manifest.files as string[]) if (path !== 'plaid.db') await files.put(path, await (await get(path)).blob());
        await writeText(root, SEED_VERSION, String(manifest.version ?? ''));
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
