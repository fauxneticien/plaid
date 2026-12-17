// Replays requests stock plaid-igt made to a real core (test/golden/*.json) against the browser backend on a fresh
// in-memory database, and compares the answers with the core's. Ids, times and tokens are normalized.
//   node --test 'test/*.test.ts'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { openNodeDb } from '../src/adapters/node-sqlite.ts';
import { createBackend } from '../src/plaid/server/main.ts';

const schemaSql = readFileSync(new URL('../src/plaid/sql/schema.generated.sql', import.meta.url), 'utf8');
const admin = { email: 'pin@example.com', password: 'pin-test-password' };

async function backend() {
  return createBackend({ db: openNodeDb(':memory:'), schemaSql, admin, secret: 'test-secret' });
}

/** Ids by order of first appearance (keys sorted), times as <time>, tokens as <token>. */
function normalize(value: unknown): unknown {
  const ids = new Map<string, string>();
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) {
        if (!ids.has(v)) ids.set(v, `<id${ids.size}>`);
        return ids.get(v);
      }
      if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(v)) return '<time>';
      if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v)) return '<token>';
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    // keys in sorted order, so ids are numbered alike whatever order the JSON object listed them in
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, walk((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return walk(value);
}

// Golden files kept here hold no project data. Recordings of real projects stay outside the repository: point
// PLAID_GOLDEN_DIR at a folder of them to replay those too.
const goldens: [string, URL][] = [['sign-in', new URL('./golden/sign-in.json', import.meta.url)]];
const extra = process.env.PLAID_GOLDEN_DIR;
if (extra) {
  for (const f of readdirSync(extra).filter((f) => f.endsWith('.json')).sort()) {
    goldens.push([f.replace(/\.json$/, ''), new URL(`file://${extra.replace(/\/?$/, '/')}${f}`)]);
  }
}

for (const [file, url] of goldens) {
  test(`golden: ${file}`, async () => {
    const { calls } = JSON.parse(readFileSync(url, 'utf8'));
    const b = await backend();
    let token = '';
    for (const call of calls) {
      const res = await b.handle(new Request(`http://plaid.local${call.path}${call.query}`, {
        method: call.method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: call.request ?? undefined,
      }));
      const text = await res.text();
      const body = text ? JSON.parse(text) : null;
      if (call.path === '/api/v1/login') token = body.token;
      const what = `${call.method} ${call.path}${call.query}`;
      assert.equal(res.status, call.status, `${what}: status (${JSON.stringify(body)})`);
      assert.deepEqual(normalize(body), normalize(call.body), what);
    }
  });
}

test('a missing or forged token and a wrong password are refused', async () => {
  const b = await backend();
  const res = await b.handle(new Request('http://plaid.local/api/v1/login', {
    method: 'POST', body: JSON.stringify({ 'user-id': admin.email, password: admin.password }) }));
  const { token } = await res.json();
  const me = (t?: string) => b.handle(new Request(`http://plaid.local/api/v1/users/${admin.email}`,
    { headers: t ? { authorization: `Bearer ${t}` } : {} }));
  assert.equal((await me(token)).status, 200);
  assert.equal((await me()).status, 401);
  assert.equal((await me(token.slice(0, -2) + 'xx')).status, 401);
  const wrong = await b.handle(new Request('http://plaid.local/api/v1/login', {
    method: 'POST', body: JSON.stringify({ 'user-id': admin.email, password: 'nope' }) }));
  assert.equal(wrong.status, 401);
});

test('an unbuilt endpoint answers 501 and names itself', async () => {
  const b = await backend();
  const { token } = await (await b.handle(new Request('http://plaid.local/api/v1/login', {
    method: 'POST', body: JSON.stringify({ 'user-id': admin.email, password: admin.password }) }))).json();
  const res = await b.handle(new Request('http://plaid.local/api/v1/projects/x/services',
    { headers: { authorization: `Bearer ${token}` } }));
  assert.equal(res.status, 501);
  assert.match((await res.json()).error, /not implemented: GET \/api\/v1\/projects\/x\/services/);
});
