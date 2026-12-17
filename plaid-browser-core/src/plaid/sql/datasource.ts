/**
 * plaid.sql.datasource: the one database the backend talks to.
 *
 * Counterpart: plaid-core/src/main/plaid/sql/datasource.clj (HikariCP over SQLite). Here the database comes from an
 * adapter (src/adapters/): SQLite WASM in OPFS in the browser, node:sqlite in Node and Electron. Nothing else in the
 * backend touches a platform API for storage.
 *
 * The schema is the core's own (schema.generated.sql, dumped from a core at the same commit), so the tables, indexes
 * and schema_migrations rows are the ones the jar would have.
 */

export type Value = string | number | bigint | null | Uint8Array;
export type Row = Record<string, Value>;

/** What an adapter provides: synchronous SQLite, as both node:sqlite and SQLite WASM (in a worker) offer it. */
export interface Db {
  exec(sql: string): void;
  all(sql: string, params?: Value[]): Row[];
  get(sql: string, params?: Value[]): Row | undefined;
  run(sql: string, params?: Value[]): { changes: number };
  close(): void;
}

const depth = new WeakMap<Db, number>();

/**
 * Run `fn` in a transaction: committed if it returns, rolled back if it throws. Inside another transaction (a
 * /batch running its operations) it joins that one, as the core's sub-requests join the batch's.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  const d = depth.get(db) ?? 0;
  if (d === 0) db.exec('BEGIN IMMEDIATE');
  depth.set(db, d + 1);
  try {
    const out = fn();
    depth.set(db, d);
    if (d === 0) db.exec('COMMIT');
    return out;
  } catch (error) {
    depth.set(db, d);
    if (d === 0) db.exec('ROLLBACK');
    throw error;
  }
}

/** Like `transaction`, for an async `fn` (a /batch awaiting each sub-request). Not re-entrant across awaits of others. */
export async function transactionAsync<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  const d = depth.get(db) ?? 0;
  if (d === 0) db.exec('BEGIN IMMEDIATE');
  depth.set(db, d + 1);
  try {
    const out = await fn();
    depth.set(db, d);
    if (d === 0) db.exec('COMMIT');
    return out;
  } catch (error) {
    depth.set(db, d);
    if (d === 0) db.exec('ROLLBACK');
    throw error;
  }
}

/** Give an empty database the core's schema. A database that already has it is left alone. */
export function ensureSchema(db: Db, schemaSql: string): 'created' | 'present' {
  const has = db.get("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  if (has) return 'present';
  db.exec('PRAGMA foreign_keys = ON');
  transaction(db, () => db.exec(schemaSql));
  return 'created';
}

/** "?, ?, ?" for an IN list. */
export const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');
