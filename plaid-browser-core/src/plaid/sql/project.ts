/**
 * plaid.sql.project: projects, their ACL (project_users) and their layer tree, as the list and get endpoints
 * return them.
 *
 * Counterpart: plaid-core/src/main/plaid/sql/project.clj (row->project-bare, batch-hydrate-projects,
 * get-accessible). Same queries, same nesting: text layers > token layers (flat, not by parent) > span layers >
 * relation layers, each ordered by order_idx.
 */
import { placeholders, type Db, type Row } from './datasource.ts';
import * as user from './user.ts';
import { HttpError } from '../util/http.ts';

const config = (v: unknown) => (v == null || v === '' ? {} : JSON.parse(String(v)));
const groupBy = (rows: Row[], key: string) => {
  const out = new Map<string, Row[]>();
  for (const r of rows) {
    const k = String(r[key]);
    if (!out.has(k)) out.set(k, []);
    out.get(k)!.push(r);
  }
  return out;
};

export type Project = Record<string, unknown> & { 'project/id': string; 'project/name': string };

/** Projects by id with everything the list shows, in the order of `ids`. */
export function batchHydrate(db: Db, ids: string[]): Project[] {
  if (ids.length === 0) return [];
  const inIds = placeholders(ids.length);
  const projects = new Map(db.all(`SELECT * FROM projects WHERE id IN (${inIds})`, ids).map((r) => [String(r.id), r]));
  const acl = new Map<string, Record<string, string[]>>();
  for (const r of db.all(`SELECT project_id, user_id, role FROM project_users WHERE project_id IN (${inIds})`, ids)) {
    const roles = acl.get(String(r.project_id)) ?? {};
    (roles[String(r.role)] ??= []).push(String(r.user_id));
    acl.set(String(r.project_id), roles);
  }
  const layers = (table: string) =>
    db.all(`SELECT * FROM ${table} WHERE project_id IN (${inIds}) ORDER BY order_idx`, ids);
  const textLayers = groupBy(layers('text_layers'), 'project_id');
  const tokenLayers = groupBy(layers('token_layers'), 'text_layer_id');
  const spanLayers = groupBy(layers('span_layers'), 'token_layer_id');
  const relationLayers = groupBy(layers('relation_layers'), 'span_layer_id');
  const vocabs = groupBy(db.all(
    `SELECT vl.*, pv.project_id AS linking_project_id FROM vocab_layers vl
     JOIN project_vocabs pv ON pv.vocab_layer_id = vl.id WHERE pv.project_id IN (${inIds})`, ids), 'linking_project_id');
  const docStats = new Map(db.all(
    `SELECT project_id, COUNT(*) AS doc_count, MAX(modified_at) AS last_modified FROM documents
     WHERE project_id IN (${inIds}) GROUP BY project_id`, ids).map((r) => [String(r.project_id), r]));

  const rl = (r: Row) => ({ 'relation-layer/id': r.id, 'relation-layer/name': r.name, config: config(r.config),
    constraints: config(r.constraints) });
  const sl = (r: Row) => ({ 'span-layer/id': r.id, 'span-layer/name': r.name, config: config(r.config),
    constraints: config(r.constraints), 'span-layer/relation-layers': (relationLayers.get(String(r.id)) ?? []).map(rl) });
  const kl = (r: Row) => ({ 'token-layer/id': r.id, 'token-layer/name': r.name, config: config(r.config),
    constraints: config(r.constraints), 'token-layer/span-layers': (spanLayers.get(String(r.id)) ?? []).map(sl) });
  const tl = (r: Row) => ({ 'text-layer/id': r.id, 'text-layer/name': r.name, config: config(r.config),
    'text-layer/token-layers': (tokenLayers.get(String(r.id)) ?? []).map(kl) });
  // ILLUSION: vocabularies are listed by id and name only; the core's row->vocab-layer carries more.
  const vocab = (r: Row) => ({ 'vocab/id': r.id, 'vocab/name': r.name });

  return ids.flatMap((id) => {
    const row = projects.get(id);
    if (!row) return [];
    const roles = acl.get(id) ?? {};
    return [{
      'project/id': id,
      'project/name': String(row.name),
      config: config(row.config),
      'project/readers': roles.reader ?? [],
      'project/writers': roles.writer ?? [],
      'project/maintainers': roles.maintainer ?? [],
      'project/text-layers': (textLayers.get(id) ?? []).map(tl),
      'project/vocabs': (vocabs.get(id) ?? []).map(vocab),
      'project/document-count': Number(docStats.get(id)?.doc_count ?? 0),
      'project/last-modified': (docStats.get(id)?.last_modified as string | undefined) ?? null,
    }];
  });
}

/** The projects a user may see (all of them for an admin), sorted by (name, id) as the core pages them. */
export function getAccessible(db: Db, userId: string): Project[] {
  const ids = user.isAdmin(db, userId)
    ? db.all('SELECT id FROM projects WHERE deleted_at IS NULL').map((r) => String(r.id))
    : db.all(`SELECT DISTINCT pu.project_id AS id FROM project_users pu JOIN projects p ON p.id = pu.project_id
              WHERE pu.user_id = ? AND p.deleted_at IS NULL`, [userId]).map((r) => String(r.id));
  return batchHydrate(db, ids).sort((a, b) =>
    a['project/name'] < b['project/name'] ? -1 : a['project/name'] > b['project/name'] ? 1
      : a['project/id'] < b['project/id'] ? -1 : 1);
}

const ROLES = { reader: ['reader', 'writer', 'maintainer'], writer: ['writer', 'maintainer'], maintainer: ['maintainer'] };

/** Whether `userId` holds `role` (or a stronger one) on a live project; an admin holds every role. */
export function hasRole(db: Db, userId: string, projectId: string, role: keyof typeof ROLES): boolean {
  if (!db.get('SELECT 1 AS one FROM projects WHERE id = ? AND deleted_at IS NULL', [projectId])) return false;
  if (user.isAdmin(db, userId)) return true;
  const roles = ROLES[role];
  return !!db.get(`SELECT 1 AS one FROM project_users WHERE project_id = ? AND user_id = ? AND role IN (${placeholders(roles.length)})`,
    [projectId, userId, ...roles]);
}
export const canRead = (db: Db, userId: string, id: string) => hasRole(db, userId, id, 'reader');
export const canWrite = (db: Db, userId: string, id: string) => hasRole(db, userId, id, 'writer');

/**
 * One project, or 404 when it doesn't exist or the user may not read it. As project.clj `get` (`assemble`), it
 * carries no document count or last-modified time: only the list has those.
 */
export function getReadable(db: Db, userId: string, id: string): Project {
  if (!canRead(db, userId, id)) throw new HttpError(404, 'Project not found');
  const { 'project/document-count': _n, 'project/last-modified': _t, ...one } = batchHydrate(db, [id])[0];
  return one as Project;
}

/** The project a layer belongs to. */
export function ofLayer(db: Db, table: string, id: string): string {
  const row = db.get(`SELECT project_id FROM ${table} WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, 'Layer not found');
  return String(row.project_id);
}
