/**
 * plaid.server.main: a backend that answers /api/v1 requests from a local database.
 *
 * Counterpart: plaid-core/src/main/plaid/server/main.clj. There is no HTTP server: `handle` takes a fetch
 * Request and gives back a Response, so the same backend runs in a browser worker (behind a page shim), in Node
 * tests, or in an Electron utility process.
 */
import { ensureSchema, transaction, type Db } from '../sql/datasource.ts';
import * as user from '../sql/user.ts';
import { HttpError, errorResponse } from '../util/http.ts';
import { dispatch } from '../rest_api/v1/core.ts';
import type { Files } from '../../adapters/files.ts';
import { hashPassword } from '../rest_api/v1/auth.ts';

export interface BackendOptions {
  db: Db;
  /** the core's schema (src/plaid/sql/schema.generated.sql), applied to an empty database */
  schemaSql: string;
  /** the first account, made when the database has none (PLAID_ADMIN_EMAIL / PLAID_ADMIN_PASSWORD) */
  admin: { email: string; password: string };
  /**
   * The key tokens are signed with (the core's jwt-secret.txt). ILLUSION: kept by the caller (an adapter), not in
   * the database; a new one signs everyone out, as a new jwt-secret.txt does.
   */
  secret: string;
  /** where media files are kept (src/adapters/: OPFS in the browser, a folder in Node) */
  files: Files;
}

export interface Backend {
  handle(request: Request): Promise<Response>;
}

export async function createBackend({ db, schemaSql, admin, secret, files }: BackendOptions): Promise<Backend> {
  ensureSchema(db, schemaSql);
  const hash = await hashPassword(admin.password);
  transaction(db, () => user.ensureAdmin(db, admin.email, hash));
  // One request at a time, as SQLite takes one writer and a /batch holds its transaction across awaits.
  // ILLUSION: the core serves reads concurrently.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };
  return {
    handle: (request) => serial(async () => {
      try {
        return await dispatch({ db, secret, files }, request);
      } catch (error) {
        if (error instanceof HttpError) return errorResponse(error.status, error.message);
        console.error(error);
        return errorResponse(500, String((error as Error)?.message ?? error));
      }
    }),
  };
}
