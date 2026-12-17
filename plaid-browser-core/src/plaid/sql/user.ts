/**
 * plaid.sql.user: the `users` table.
 *
 * Counterpart: plaid-core/src/main/plaid/sql/user.clj.
 */
import type { Db, Row } from './datasource.ts';

export interface User {
  'user/id': string;
  'user/display-name': string;
  'user/is-admin': boolean;
  'user/deactivated-at': string | null;
  'user/avatar-hash': string | null;
}

export const rowToUser = (row: Row): User => ({
  'user/id': String(row.id),
  'user/display-name': String(row.display_name),
  'user/is-admin': Number(row.is_admin) === 1,
  'user/deactivated-at': (row.deactivated_at as string | null) ?? null,
  'user/avatar-hash': (row.avatar_hash as string | null) ?? null,
});

export function get(db: Db, id: string): User | null {
  const row = db.get('SELECT * FROM users WHERE id = ?', [id]);
  return row ? rowToUser(row) : null;
}

export function isAdmin(db: Db, id: string): boolean {
  return Number(db.get('SELECT is_admin FROM users WHERE id = ?', [id])?.is_admin ?? 0) === 1;
}

/**
 * The first account, made when the database has none (plaid.server.sql reads PLAID_ADMIN_EMAIL and
 * PLAID_ADMIN_PASSWORD for it). Its display name is the email's local part, as the core's is.
 * ILLUSION: no audit operation is recorded for it, where the core's bootstrap may record one.
 */
export function ensureAdmin(db: Db, email: string, passwordHash: string): boolean {
  if (db.get('SELECT 1 AS one FROM users LIMIT 1')) return false;
  db.run('INSERT INTO users (id, username, password_hash, is_admin, display_name) VALUES (?, ?, ?, 1, ?)',
    [email, email, passwordHash, email.split('@')[0]]);
  return true;
}
