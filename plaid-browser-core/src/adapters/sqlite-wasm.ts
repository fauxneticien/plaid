/**
 * The `db` adapter for the browser: SQLite WASM with its database in the origin-private file system, through the
 * "opfs-sahpool" VFS. That VFS needs a dedicated worker (it holds OPFS sync access handles) but no
 * SharedArrayBuffer, so the page needs no COOP/COEP headers. It works in Chromium, Firefox and Electron.
 *
 * Only call from a dedicated worker.
 */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { Db, Row, Value } from '../plaid/sql/datasource.ts';

/**
 * Open (or create) the database `name` in this origin's OPFS pool. With a `seed` (a file made by
 * scripts/make-seed.ts), the database is first loaded from it when the pool has none yet, or when `replace` says
 * the one there came from another seed. Answers whether it was (re)seeded.
 */
export async function openWasmDb(
  name = '/plaid.db', seed?: () => Promise<ArrayBuffer>, replace = false,
): Promise<Db & { seeded: boolean }> {
  const sqlite3 = await sqlite3InitModule();
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'plaid-browser-core' });
  let seeded = false;
  const there = pool.getFileNames().includes(name);
  if (seed && (!there || replace)) {
    if (there) pool.unlink(name);
    await pool.importDb(name, new Uint8Array(await seed()));
    seeded = true;
  }
  const db = new pool.OpfsSAHPoolDb(name);
  db.exec('PRAGMA foreign_keys = ON');
  const bind = (params: Value[]) => (params.length ? (params as never) : undefined);
  return {
    seeded,
    exec: (sql) => void db.exec(sql),
    all: (sql, params = []) => db.selectObjects(sql, bind(params)) as Row[],
    get: (sql, params = []) => (db.selectObject(sql, bind(params)) as Row | undefined) ?? undefined,
    run: (sql, params = []) => {
      db.exec({ sql, bind: bind(params) });
      return { changes: Number(db.changes()) };
    },
    close: () => db.close(),
  };
}

/**
 * The token key, kept in OPFS beside the pool as jwt-secret.txt, as the core keeps it beside plaid.db.
 * Made on first use.
 */
export async function opfsSecret(): Promise<string> {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle('jwt-secret.txt', { create: true });
  const existing = await (await handle.getFile()).text();
  if (existing) return existing;
  const secret = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const w = await handle.createWritable();
  await w.write(secret);
  await w.close();
  return secret;
}
