/**
 * plaid.sql.document: documents as the project's document list shows them, and the version every write moves on.
 *
 * Counterpart: plaid-core/src/main/plaid/sql/document.clj and project.clj `get-documents-page`.
 */
import type { Db, Row, Value } from './datasource.ts';
import { HttpError } from '../util/http.ts';

/** A project's documents, ordered by (name, id), with the scalar fields of a document read. */
export function list(db: Db, projectId: string) {
  return db.all('SELECT id, name, version, created_at, modified_at FROM documents WHERE project_id = ? ORDER BY name, id',
    [projectId]).map((r) => ({
    'document/id': r.id, 'document/name': r.name, 'document/version': Number(r.version),
    'document/time-created': r.created_at, 'document/time-modified': r.modified_at,
  }));
}

export function projectOf(db: Db, documentId: string): string {
  const row = db.get('SELECT project_id FROM documents WHERE id = ?', [documentId]);
  if (!row) throw new HttpError(404, 'Document not found');
  return String(row.project_id);
}

/** Move a document's version on by one, as every write does (operation.clj bump-document-versions!). */
export function bump(db: Db, documentId: string): number {
  db.run('UPDATE documents SET version = version + 1, modified_at = ? WHERE id = ?', [new Date().toISOString(), documentId]);
  return Number(db.get('SELECT version FROM documents WHERE id = ?', [documentId])!.version);
}

const parse = (v: unknown) => (v == null || v === '' ? {} : JSON.parse(String(v)));

/** Metadata rows of one entity type for the given ids: id → {key: value}. */
function metadataOf(db: Db, type: string, documentId: string, table: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const r of db.all(`SELECT m.entity_id, m.key, m.value FROM entity_metadata m JOIN ${table} x ON x.id = m.entity_id
                          WHERE m.entity_type = ? AND x.document_id = ?`, [type, documentId])) {
    const id = String(r.entity_id);
    if (!out.has(id)) out.set(id, {});
    out.get(id)![String(r.key)] = JSON.parse(String(r.value));
  }
  return out;
}

async function sha256Hex(text: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The canonical token order: begin, precedence (nulls last), end, id (token_profiles.clj). */
function tokenOrder(a: Row, b: Row) {
  const n = (x: Value) => Number(x);
  if (n(a.begin) !== n(b.begin)) return n(a.begin) - n(b.begin);
  const pa = a.precedence, pb = b.precedence;
  if (pa !== pb) {
    if (pa == null) return 1;
    if (pb == null) return -1;
    if (n(pa) !== n(pb)) return n(pa) - n(pb);
  }
  if (n(a.end_) !== n(b.end_)) return n(a.end_) - n(b.end_);
  return String(a.id) < String(b.id) ? -1 : 1;
}
const byId = (a: Row, b: Row) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);

/**
 * A document with its whole layer tree and everything in it, as document.clj `get` with include-body answers it.
 * `media` is the stored recording's URL version and length, when there is one.
 * ILLUSION: vocabulary links are not read (token-layer/vocabs is always empty).
 */
export async function get(db: Db, id: string, media: { version: string; duration: number | null } | null) {
  const doc = db.get('SELECT * FROM documents WHERE id = ?', [id]);
  if (!doc) throw new HttpError(404, 'Document not found');
  const pid = String(doc.project_id);
  const layers = (table: string, parent: string, value: string) =>
    db.all(`SELECT * FROM ${table} WHERE ${parent} = ? ORDER BY order_idx`, [value]);
  const texts = new Map(db.all('SELECT * FROM texts WHERE document_id = ?', [id]).map((r) => [String(r.text_layer_id), r]));
  const tokens = new Map<string, Row[]>();
  for (const t of db.all('SELECT * FROM tokens WHERE document_id = ?', [id])) {
    const k = String(t.token_layer_id);
    if (!tokens.has(k)) tokens.set(k, []);
    tokens.get(k)!.push(t);
  }
  const spanTokens = new Map<string, string[]>();
  for (const r of db.all(`SELECT st.span_id, st.token_id FROM span_tokens st JOIN spans s ON s.id = st.span_id
                          WHERE s.document_id = ? ORDER BY st.span_id, st.order_idx`, [id])) {
    const k = String(r.span_id);
    if (!spanTokens.has(k)) spanTokens.set(k, []);
    spanTokens.get(k)!.push(String(r.token_id));
  }
  const spans = new Map<string, Row[]>();
  for (const s of db.all('SELECT * FROM spans WHERE document_id = ?', [id])) {
    const k = String(s.span_layer_id);
    if (!spans.has(k)) spans.set(k, []);
    spans.get(k)!.push(s);
  }
  const relations = new Map<string, Row[]>();
  for (const r of db.all('SELECT * FROM relations WHERE document_id = ?', [id])) {
    const k = String(r.relation_layer_id);
    if (!relations.has(k)) relations.set(k, []);
    relations.get(k)!.push(r);
  }
  const tokenMeta = metadataOf(db, 'token', id, 'tokens');
  const spanMeta = metadataOf(db, 'span', id, 'spans');
  const relationMeta = metadataOf(db, 'relation', id, 'relations');
  const textMeta = metadataOf(db, 'text', id, 'texts');
  const withMeta = <T extends object>(o: T, m: Record<string, unknown> | undefined) => (m ? { ...o, metadata: m } : o);
  const value = (v: Value) => (v == null ? null : JSON.parse(String(v)));

  const textLayers = [];
  for (const tl of layers('text_layers', 'project_id', pid)) {
    const text = texts.get(String(tl.id));
    const tokenLayers = layers('token_layers', 'text_layer_id', String(tl.id)).map((kl) => ({
      'token-layer/id': kl.id, 'token-layer/name': kl.name, config: parse(kl.config), constraints: parse(kl.constraints),
      'token-layer/overlap-mode': kl.overlap_mode, 'token-layer/parent-token-layer': kl.parent_token_layer_id ?? null,
      'token-layer/vocabs': [],
      'token-layer/tokens': (tokens.get(String(kl.id)) ?? []).sort(tokenOrder).map((t) => withMeta({
        'token/id': t.id, 'token/begin': Number(t.begin), 'token/end': Number(t.end_),
        'token/precedence': t.precedence == null ? null : Number(t.precedence),
      }, tokenMeta.get(String(t.id)))),
      'token-layer/span-layers': layers('span_layers', 'token_layer_id', String(kl.id)).map((sl) => ({
        'span-layer/id': sl.id, 'span-layer/name': sl.name, config: parse(sl.config), constraints: parse(sl.constraints),
        'span-layer/spans': (spans.get(String(sl.id)) ?? []).sort(byId).map((s) => withMeta({
          'span/id': s.id, 'span/value': value(s.value), 'span/tokens': spanTokens.get(String(s.id)) ?? [],
        }, spanMeta.get(String(s.id)))),
        'span-layer/relation-layers': layers('relation_layers', 'span_layer_id', String(sl.id)).map((rl) => ({
          'relation-layer/id': rl.id, 'relation-layer/name': rl.name, config: parse(rl.config),
          constraints: parse(rl.constraints),
          // ILLUSION: the relation keys follow the other entities' pattern; no recording has had relations yet.
          'relation-layer/relations': (relations.get(String(rl.id)) ?? []).sort(byId).map((r) => withMeta({
            'relation/id': r.id, 'relation/source': r.source_span_id, 'relation/target': r.target_span_id,
            'relation/value': value(r.value),
          }, relationMeta.get(String(r.id)))),
        })),
      })),
    }));
    textLayers.push({
      'text-layer/id': tl.id, 'text-layer/name': tl.name, config: parse(tl.config),
      ...(text ? { 'text-layer/text': withMeta({ 'text/id': text.id, 'text/document': id, 'text/body': text.body,
        'text/digest': await sha256Hex(String(text.body)) }, textMeta.get(String(text.id))) } : {}),
      'text-layer/token-layers': tokenLayers,
    });
  }
  const docMeta = db.all("SELECT key, value FROM entity_metadata WHERE entity_type = 'document' AND entity_id = ?", [id]);
  return {
    'document/id': id, 'document/name': doc.name, 'document/project': pid, 'document/version': Number(doc.version),
    'document/time-created': doc.created_at, 'document/time-modified': doc.modified_at,
    ...(media ? { 'document/media-url': `/api/v1/documents/${id}/media?v=${media.version}`,
      ...(media.duration != null ? { 'document/media-duration': media.duration } : {}) } : {}),
    ...(docMeta.length ? { metadata: Object.fromEntries(docMeta.map((r) => [r.key, JSON.parse(String(r.value))])) } : {}),
    'document/text-layers': textLayers,
  };
}
