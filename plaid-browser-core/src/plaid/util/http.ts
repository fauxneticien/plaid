/**
 * Responses and errors, in the shapes the core sends (JSON bodies, {"error": message} on failure).
 */

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * ILLUSION: a part of the core this backend does not do. Refused loudly (HTTP 501, and the message names what is
 * missing) rather than answered with something plausible, so the stock take can count every one.
 */
export function illusion(what: string): never {
  throw new HttpError(501, `browser backend: not implemented: ${what}`);
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

/** 204, as the core answers a write with nothing to say. */
export const noContent = (): Response => new Response(null, { status: 204 });

export const errorResponse = (status: number, message: string): Response => json({ error: message }, status);

/** The uniform page envelope of the core's list endpoints (plaid.sql.pagination). */
export interface Page<T> {
  entries: T[];
  'next-cursor': string | null;
}

/**
 * A page of an in-memory, already sorted list. ILLUSION: the core encodes a keyset cursor; here a list that fits
 * in one page answers next-cursor null, and asking for the next page is refused.
 */
export function pageOf<T>(items: T[], limit: number | null, cursor: string | null): Page<T> {
  if (cursor) illusion('pagination cursors');
  const n = limit ?? items.length;
  if (items.length > n) illusion(`a list longer than one page (${items.length} > ${n})`);
  return { entries: items, 'next-cursor': null };
}
