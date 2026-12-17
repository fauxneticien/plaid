/**
 * plaid.rest-api.v1.core: the /api/v1 routes this backend answers.
 *
 * Counterpart: plaid-core/src/main/plaid/rest_api/v1/core.clj (reitit routes, one namespace per resource). Each
 * route here names the core namespace it stands in for. A path not listed answers 501 (see util/http.ts
 * `illusion`), so a flow that reaches an unbuilt part of the core fails loudly instead of looking empty.
 *
 * Built so far: the calls stock plaid-igt makes to sign in and list projects (fauxneticien/plaid#5, ENDPOINTS).
 */
import { transaction, transactionAsync, type Db } from '../../sql/datasource.ts';
import type { Files } from '../../../adapters/files.ts';
import * as document from '../../sql/document.ts';
import * as storage from '../../media/storage.ts';
import * as duration from '../../media/duration.ts';
import * as query from '../../sql/query.ts';
import * as config from '../../sql/config.ts';
import * as project from '../../sql/project.ts';
import * as user from '../../sql/user.ts';
import { HttpError, illusion, json, noContent, pageOf } from '../../util/http.ts';
import { login, requireUser } from './auth.ts';
import { importHandler } from './imports.ts';

/** What the routes run against: the database, the token key, and the files adapter (media). */
export interface Env {
  db: Db;
  secret: string;
  files: Files;
}

export interface Ctx {
  db: Db;
  secret: string;
  files: Files;
  env: Env;
  request: Request;
  url: URL;
  params: Record<string, string>;
  /** the signed-in user, for routes that need one */
  userId: string;
  body: () => Promise<any>;
}

type Handler = (ctx: Ctx) => Promise<Response> | Response;
interface Route { method: string; pattern: RegExp; keys: string[]; open: boolean; handler: Handler; core: string }

const routes: Route[] = [];
function route(method: string, path: string, core: string, handler: Handler, { open = false } = {}) {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/\{(\w+)\}/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
  routes.push({ method, pattern, keys, open, handler, core });
}

const limitOf = (url: URL) => (url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : null);
const cursorOf = (url: URL) => url.searchParams.get('cursor');

// ---- plaid.rest-api.v1.auth
route('POST', '/login', 'auth', async (c) => json(await login(c.db, c.secret, await c.body())), { open: true });

// ---- plaid.rest-api.v1.info
// The limits a core started with the default config reports (recorded from one at the pin).
const LIMITS = {
  'announcement-body-length': 20000, 'announcement-title-length': 200, 'batch-operations': 1000,
  'comment-body-length': 10000, 'guideline-body-length': 20000, 'guideline-title-length': 100,
  'import-body-bytes': 16777216, 'json-body-bytes': 10485760, 'lock-expiration-ms': 60000,
  'media-file-bytes': 209715200, 'metadata-depth': 10, 'metadata-key-count': 500, 'metadata-string-length': 10240,
  'metadata-total-bytes': 1048576, 'password-min-length': 8, 'query-branches': 128, 'query-clause-depth': 64,
  'user-data-value-bytes': 5242880,
};
route('GET', '/info', 'info', () => json({ limits: LIMITS }));

// ---- plaid.rest-api.v1.user
route('GET', '/users/{id}', 'user', (c) => {
  const u = user.get(c.db, c.params.id);
  if (!u) throw new HttpError(404, 'User not found');
  return json(u);
});

// ---- plaid.rest-api.v1.user-data
route('GET', '/users/{id}/data', 'user-data', (c) => {
  if (c.params.id !== c.userId) throw new HttpError(403, 'Forbidden');
  // ILLUSION: user data is answered only while the user has none (IGT asks for its keymap at sign-in).
  if (c.db.get('SELECT 1 AS one FROM user_data WHERE user_id = ? LIMIT 1', [c.userId])) illusion('reading user data');
  return json(pageOf([], limitOf(c.url), cursorOf(c.url)));
});

// ---- plaid.rest-api.v1.announcement, .notification
// ILLUSION: a browser backend has one user and no administrator posting news: both lists are answered only while
// their tables are empty.
route('GET', '/announcements', 'announcement', (c) => {
  if (c.db.get('SELECT 1 AS one FROM announcements LIMIT 1')) illusion('announcements');
  return json(pageOf([], limitOf(c.url), cursorOf(c.url)));
});
route('GET', '/notifications', 'notification', (c) => {
  if (c.db.get('SELECT 1 AS one FROM notifications WHERE recipient_id = ? LIMIT 1', [c.userId])) illusion('notifications');
  return json({ ...pageOf([], limitOf(c.url), cursorOf(c.url)), 'unread-count': 0 });
});

// ---- plaid.rest-api.v1.project
route('GET', '/projects', 'project', (c) =>
  json(pageOf(project.getAccessible(c.db, c.userId), limitOf(c.url), cursorOf(c.url))));

route('GET', '/projects/{id}', 'project', (c) => json(project.getReadable(c.db, c.userId, c.params.id)));

// ---- plaid.rest-api.v1.imports
route('POST', '/imports', 'imports', async (c) => json(importHandler(c.db, c.userId, await c.body()), 201));

// ---- config cells (plaid.rest-api.v1.project, .layer: the editor-config routes)
/** The project an entity with config or constraints belongs to, checked writable by the user. */
function writableOwner(c: Ctx, tables: Record<string, string>): string {
  const table = tables[c.params.kind];
  if (!table) illusion(`${c.request.method} ${c.url.pathname}`);
  if (table === 'vocab_layers') illusion('vocabulary config');
  const pid = table === 'projects' ? c.params.id : project.ofLayer(c.db, table, c.params.id);
  if (!project.canWrite(c.db, c.userId, pid)) throw new HttpError(403, 'Forbidden');
  return table;
}
route('PUT', '/{kind}/{id}/config/{ns}/{key}', 'project, layer', async (c) => {
  const table = writableOwner(c, config.CONFIG_TABLES);
  const body = await c.body();
  if (c.url.searchParams.get('if-unchanged') === 'true') {
    config.setCell(c.db, table, c.params.id, c.params.ns, c.params.key, body.value, { value: body.expected });
  } else {
    config.setCell(c.db, table, c.params.id, c.params.ns, c.params.key, body);
  }
  return noContent();
});
route('DELETE', '/{kind}/{id}/config/{ns}/{key}', 'project, layer', (c) => {
  const table = writableOwner(c, config.CONFIG_TABLES);
  config.deleteCell(c.db, table, c.params.id, c.params.ns, c.params.key);
  return noContent();
});

// ---- plaid.rest-api.v1.layer-constraints
route('PUT', '/{kind}/{id}/constraints/{ns}', 'layer-constraints', async (c) => {
  const table = writableOwner(c, config.CONSTRAINT_TABLES);
  const { constraints, expected } = await c.body();
  // ILLUSION: the rules are stored without validating them or checking the stored data against them.
  return json({ constraints: config.setConstraints(c.db, table, c.params.id, c.params.ns, constraints, expected) });
});
route('POST', '/{kind}/{id}/constraints/check', 'layer-constraints', async (c) => {
  if (c.params.kind !== 'span-layers') illusion(`checking constraints on ${c.params.kind}`);
  const pid = project.ofLayer(c.db, 'span_layers', c.params.id);
  if (!project.canRead(c.db, c.userId, pid)) throw new HttpError(404, 'Layer not found');
  const violations: unknown[] = [];
  for (const rule of (await c.body()).constraints ?? []) {
    if (rule.type !== 'single-span') illusion(`checking the ${rule.type} constraint`);
    // plaid.sql.constraints.layer/check-single-span: a token with more than one span of the layer.
    const rows = c.db.all(`SELECT st.token_id, s.document_id, group_concat(DISTINCT st.span_id) AS ids
      FROM span_tokens st JOIN spans s ON s.id = st.span_id WHERE s.span_layer_id = ?
      GROUP BY st.token_id HAVING COUNT(DISTINCT st.span_id) > 1`, [c.params.id]);
    // ILLUSION: the violation lists the core's keys but not its ns or params defaults.
    for (const r of rows) {
      violations.push({ type: 'single-span', layer: c.params.id, params: rule.params ?? null, document: r.document_id,
        at: r.token_id, ids: String(r.ids).split(',').sort() });
    }
  }
  return json({ violations, 'violation-count': violations.length });
});

// ---- plaid.rest-api.v1.batch
// Each operation runs through this router with the caller's credentials, all in one transaction; the first answer
// of 300 or more rolls everything back and is the batch's answer.
class BatchFailed extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super('batch-failed');
    this.status = status;
    this.body = body;
  }
}
route('POST', '/batch', 'batch', async (c) => {
  const ops = await c.body();
  if (!Array.isArray(ops)) throw new HttpError(400, 'A batch is a list of operations');
  if (ops.length > LIMITS['batch-operations']) {
    throw new HttpError(400, `Batch exceeds max of ${LIMITS['batch-operations']} operations`);
  }
  const auth = c.request.headers.get('authorization');
  try {
    return json(await transactionAsync(c.db, async () => {
      const out = [];
      for (const op of ops) {
        // ILLUSION: the core's references to earlier answers (resolve-refs) are not resolved.
        const sub = new Request(new URL(op.path, c.url), {
          method: String(op.method).toUpperCase(),
          headers: { ...(auth ? { authorization: auth } : {}), ...(op.body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body: op.body !== undefined ? JSON.stringify(op.body) : undefined,
        });
        let res: Response;
        try { res = await dispatch(c.env, sub); } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          res = json({ error: e.message }, e.status);
        }
        const text = await res.text();
        const body = text ? JSON.parse(text) : null;
        if (res.status >= 300) throw new BatchFailed(res.status, body);
        const type = res.headers.get('content-type');
        out.push({ status: res.status, body, headers: type ? { 'Content-Type': type } : {} });
      }
      return out;
    }));
  } catch (e) {
    if (e instanceof BatchFailed) return json(e.body, e.status);
    throw e;
  }
});

// ---- plaid.rest-api.v1.document (the project's document list)
/** A project the user may read, else 404 (as the core answers for a project hidden from the caller). */
function readable(c: Ctx, projectId: string) {
  if (!project.canRead(c.db, c.userId, projectId)) throw new HttpError(404, 'Project not found');
}
route('GET', '/projects/{id}/documents', 'project', (c) => {
  readable(c, c.params.id);
  return json(pageOf(document.list(c.db, c.params.id), limitOf(c.url), cursorOf(c.url)));
});

// ---- plaid.rest-api.v1.project: services and jobs
// ILLUSION: a browser backend runs no NLP services (the core lists the ones registered with it), so there are no
// jobs either: 204 is the core's answer when none is running.
route('GET', '/projects/{id}/services', 'project', (c) => { readable(c, c.params.id); return json([]); });
route('GET', '/projects/{id}/jobs/active', 'job', (c) => { readable(c, c.params.id); return noContent(); });

// ---- plaid.rest-api.v1.audit
// ILLUSION: no audit trail is kept yet, so a document's last edit is its modified time (the same instant the core's
// last operation on it has, as long as every write bumps it).
route('GET', '/projects/{id}/audit/last-edits', 'audit', (c) => {
  readable(c, c.params.id);
  return json(Object.fromEntries(c.db.all('SELECT id, modified_at FROM documents WHERE project_id = ?', [c.params.id])
    .map((r) => [r.id, r.modified_at])));
});

// ---- plaid.rest-api.v1.query
route('POST', '/query', 'query', async (c) => {
  const body = await c.body();
  for (const pid of body?.scope?.['project-ids'] ?? []) readable(c, String(pid));
  return json(query.run(c.db, body));
});
route('POST', '/query/token-counts', 'query', async (c) => {
  const { layers, value } = await c.body();
  for (const l of layers ?? []) readable(c, project.ofLayer(c.db, 'token_layers', String(l)));
  return json({ results: query.tokenCounts(c.db, (layers ?? []).map(String), value?.regex ?? null) });
});

// ---- plaid.rest-api.v1.document (one document)
async function mediaOf(c: Ctx, id: string) {
  const v = await storage.version(c.files, id);
  if (!v) return null;
  const d = c.db.get('SELECT duration FROM document_media WHERE document_id = ?', [id]);
  return { version: v.version, duration: d ? Number(d.duration) : null };
}
route('GET', '/documents/{id}', 'document', async (c) => {
  readable(c, document.projectOf(c.db, c.params.id));
  // ILLUSION: only the whole read is answered (the apps ask for it); without include-body the core leaves the
  // layer contents out.
  if (c.url.searchParams.get('include-body') !== 'true') illusion('reading a document without include-body');
  return json(await document.get(c.db, c.params.id, await mediaOf(c, c.params.id)));
});

// ---- plaid.rest-api.v1.comment
route('GET', '/projects/{id}/comments', 'comment', (c) => {
  readable(c, c.params.id);
  // ILLUSION: comments are answered only while there are none.
  if (c.db.get('SELECT 1 AS one FROM comments LIMIT 1')) illusion('reading comments');
  return json(pageOf([], limitOf(c.url), cursorOf(c.url)));
});

// ---- plaid.rest-api.v1.media
route('PUT', '/documents/{id}/media', 'media', async (c) => {
  const pid = document.projectOf(c.db, c.params.id);
  if (!project.canWrite(c.db, c.userId, pid)) throw new HttpError(403, 'Forbidden');
  const form = await c.request.formData();
  const file = form.get('file');
  if (!(file instanceof File)) throw new HttpError(400, 'No file provided in multipart upload');
  const named = storage.nameType(file);
  if (await storage.find(c.files, c.params.id)) {
    // ILLUSION: the core's 409 also carries media-exists and the stored file's media-url.
    throw new HttpError(409, 'This document already has a recording');
  }
  const path = `media/${c.params.id}.${named.extension}`;
  await c.files.put(path, file);
  const seconds = await duration.seconds(file, named.extension);
  try {
    const version = transaction(c.db, () => {
      if (seconds != null) {
        c.db.run('INSERT OR REPLACE INTO document_media (document_id, duration) VALUES (?, ?)', [c.params.id, seconds]);
      }
      return document.bump(c.db, c.params.id);
    });
    const res = json({ message: 'Media file uploaded successfully', ...named }, 201);
    res.headers.set('X-Document-Versions', JSON.stringify({ [c.params.id]: version }));
    return res;
  } catch (e) {
    await c.files.delete(path);
    throw e;
  }
});

// A link to play the recording from. The core's carries a media-token for an <audio> element, which sends no
// Authorization header. ILLUSION: a media element's request never reaches this backend (it isn't a fetch), so the
// page shim (src/shim/page.ts) turns this answer's url into an object URL of the file in OPFS.
route('POST', '/documents/{id}/media/link', 'media', async (c) => {
  readable(c, document.projectOf(c.db, c.params.id));
  const v = await storage.version(c.files, c.params.id);
  if (!v) throw new HttpError(404, 'This document has no recording');
  return json({ url: `/api/v1/documents/${c.params.id}/media?v=${v.version}&media-token=local`, file: v.path,
    expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString() });
});

// The recording's peak pyramid (index.json + level-<n>.dat, the batch pipeline's layout), kept beside it under
// peaks/<document id>/ and read in ranges, as a waveform viewer reads it from a static server. elan-parity
// divergence, the counterpart of the core's /media/envelope (one envelope, PCM WAV only). ILLUSION: a pyramid
// comes only with a seed (scripts/make-seed.ts); an uploaded recording has none, and the page computes its peaks.
route('GET', '/documents/{id}/media/peaks/{file}', 'media', async (c) => {
  readable(c, document.projectOf(c.db, c.params.id));
  const name = c.params.file;
  if (name !== 'index.json' && !/^level-\d+\.dat$/.test(name)) throw new HttpError(404, 'No such peaks file');
  const file = await c.files.get(`peaks/${c.params.id}/${name}`);
  if (!file) throw new HttpError(404, 'This recording has no peak pyramid');
  const type = name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
  const range = /^bytes=(\d+)-(\d*)$/.exec(c.request.headers.get('range') ?? '');
  if (!range) return new Response(file, { headers: { 'content-type': type, 'accept-ranges': 'bytes' } });
  const start = Number(range[1]), end = Math.min(file.size - 1, range[2] ? Number(range[2]) : file.size - 1);
  if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${file.size}` } });
  return new Response(file.slice(start, end + 1), { status: 206, headers: {
    'content-type': type, 'content-range': `bytes ${start}-${end}/${file.size}`, 'accept-ranges': 'bytes' } });
});

/** Find the route for a request under /api/v1 and run it. */
export async function dispatch(env: Env, request: Request): Promise<Response> {
  const { db, secret, files } = env;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/v1/, '');
  for (const r of routes) {
    if (r.method !== request.method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const userId = r.open ? '' : await requireUser(db, secret, request);
    return r.handler({ db, secret, files, env, request, url, params, userId, body: () => request.json() });
  }
  illusion(`${request.method} /api/v1${path}`);
}

/** The routes, for the stock take: method, path pattern, the core namespace each stands in for. */
export const routeTable = () => routes.map((r) => ({ method: r.method, path: r.pattern.source, core: r.core }));
