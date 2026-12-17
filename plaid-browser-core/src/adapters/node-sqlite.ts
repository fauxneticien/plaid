/**
 * The `db` adapter for Node and Electron: the built-in node:sqlite (no native module to build).
 */
import { DatabaseSync } from 'node:sqlite';
import type { Db, Row, Value } from '../plaid/sql/datasource.ts';

/** Open (or create) a database file; ':memory:' for a throwaway one. */
export function openNodeDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  const cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  const stmt = (sql: string) => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  return {
    exec: (sql) => db.exec(sql),
    all: (sql, params = []) => stmt(sql).all(...(params as Value[] as never[])) as Row[],
    get: (sql, params = []) => stmt(sql).get(...(params as Value[] as never[])) as Row | undefined,
    run: (sql, params = []) => ({ changes: Number(stmt(sql).run(...(params as Value[] as never[])).changes) }),
    close: () => db.close(),
  };
}
