/**
 * plaid.rest-api.v1.auth: tokens and passwords.
 *
 * Counterpart: plaid-core/src/main/plaid/rest_api/v1/auth.clj. Tokens are HS256 JWTs with the same claims
 * ({"user/id", "version" = the user's password_changes, "exp"} and a 30-day lifetime), signed with WebCrypto, which
 * both browsers and Node have.
 */
import type { Db } from '../../sql/datasource.ts';
import { HttpError } from '../../util/http.ts';

export const JWT_TTL_SECONDS = 30 * 24 * 3600;

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const fromB64url = (s: string): Uint8Array =>
  Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signToken(secret: string, claims: Record<string, unknown>): Promise<string> {
  const head = b64url(enc.encode(JSON.stringify({ alg: 'HS256' })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

/** The claims of a valid, unexpired token, or null. */
export async function verifyToken(secret: string, token: string): Promise<Record<string, unknown> | null> {
  const [head, body, sig] = token.split('.');
  if (!head || !body || !sig) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(sig), enc.encode(`${head}.${body}`));
  if (!ok) return null;
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(body)));
  if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null;
  return claims;
}

// ILLUSION: the core hashes passwords with buddy's bcrypt+sha512. WebCrypto has no bcrypt, so this backend uses
// PBKDF2-SHA256, under its own prefix: a database written here can't be signed into by the jar with the same
// password (and the other way round) until a bcrypt is added.
const PBKDF2_ROUNDS = 210_000;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ROUNDS }, key, 256));
  return `pbkdf2_sha256$${PBKDF2_ROUNDS}$${b64url(salt)}$${b64url(bits)}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [kind, rounds, salt, hash] = stored.split('$');
  if (kind !== 'pbkdf2_sha256') return false; // a jar-written bcrypt hash: see the ILLUSION above
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64url(salt), iterations: Number(rounds) }, key, 256));
  return b64url(bits) === hash;
}

/** The signed-in user's id, from the request's bearer token; 401 when there is none or it is no longer valid. */
export async function requireUser(db: Db, secret: string, request: Request): Promise<string> {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const claims = token ? await verifyToken(secret, token) : null;
  if (!claims) throw new HttpError(401, 'Not authenticated');
  const row = db.get('SELECT password_changes, deactivated_at FROM users WHERE id = ?', [String(claims['user/id'])]);
  if (!row || row.deactivated_at || Number(row.password_changes) !== Number(claims.version)) {
    throw new HttpError(401, 'Not authenticated');
  }
  return String(claims['user/id']);
}

/** POST /login {"user-id", "password"} -> {"token"} */
export async function login(db: Db, secret: string, body: { 'user-id'?: string; password?: string }): Promise<{ token: string }> {
  const id = body['user-id'] ?? '';
  const row = db.get('SELECT password_hash, password_changes, deactivated_at FROM users WHERE id = ?', [id]);
  if (!row || row.deactivated_at || !(await checkPassword(body.password ?? '', String(row.password_hash)))) {
    throw new HttpError(401, 'Invalid credentials');
  }
  const exp = Math.floor(Date.now() / 1000) + JWT_TTL_SECONDS;
  return { token: await signToken(secret, { 'user/id': id, version: Number(row.password_changes), exp }) };
}
