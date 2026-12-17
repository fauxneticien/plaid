/**
 * plaid.rest-api.v1.imports: `POST /imports`, a project (or an addition to one) and its documents written in one
 * transaction from a description shaped like the core's own reads, with every id minted by the client.
 *
 * Counterpart: plaid-core/src/main/plaid/rest_api/v1/imports.clj. The core compiles the body into the small
 * routes' requests and runs each through its router, so every gate and check is the small route's own.
 *
 * ILLUSION: here the rows are written directly, with none of those checks (offsets, overlap modes, nesting, names
 * and metadata limits, layer constraints). A body the core would refuse may be written. Vocabularies, guidelines,
 * comments, vocabulary links and deleted documents are refused (501): the archives met so far have none.
 * No audit operations are written; a document's version is set to what the core's per-request bumps leave it at.
 */
import { transaction, type Db } from '../../sql/datasource.ts';
import { HttpError, illusion } from '../../util/http.ts';
import { setCell, setConstraints } from '../../sql/config.ts';
import * as project from '../../sql/project.ts';

/** Rows per bulk create, as the core's importers chunk them (imports.clj `bulk-chunk`). */
const BULK_CHUNK = 500;
const chunks = (n: number, whole: boolean) => (n === 0 ? 0 : whole ? 1 : Math.ceil(n / BULK_CHUNK));

/**
 * ILLUSION: names are compared NFC + lower case. The core folds with Python's full casefold (ß = SS), which JS
 * has no built-in for.
 */
export const fold = (name: string) => name.normalize('NFC').toLowerCase().normalize('NFC');

const nonEmpty = (x: unknown) => Array.isArray(x) && x.length > 0;

function metadata(db: Db, type: string, id: string, m: Record<string, unknown> | undefined) {
  for (const [k, v] of Object.entries(m ?? {})) {
    if (v === undefined) continue;
    db.run('INSERT INTO entity_metadata (entity_type, entity_id, key, value) VALUES (?, ?, ?, ?)',
      [type, id, k, JSON.stringify(v)]);
  }
}

function configCells(db: Db, table: string, id: string, config: Record<string, Record<string, unknown>> | undefined) {
  for (const [ns, cells] of Object.entries(config ?? {})) {
    for (const [k, v] of Object.entries(cells ?? {})) if (v !== null && v !== undefined) setCell(db, table, id, ns, k, v);
  }
}
function setConfigCells(db: Db, table: string, id: string, cells: any[] | undefined) {
  for (const { namespace, key, value, expected } of cells ?? []) setCell(db, table, id, namespace, key, value, { value: expected });
}
function constraints(db: Db, table: string, id: string, c: Record<string, any[]> | undefined) {
  for (const [ns, rules] of Object.entries(c ?? {})) setConstraints(db, table, id, ns, rules, null);
}
const nextOrder = (db: Db, table: string, column: string, parent: string) =>
  Number(db.get(`SELECT COALESCE(MAX(order_idx) + 1, 0) AS n FROM ${table} WHERE ${column} = ?`, [parent])!.n);

/** The layer tree: each layer with a name is made, one without is an existing one taking config and children. */
function writeProject(db: Db, userId: string, p: any) {
  const pid = String(p.id);
  if (p.name != null) {
    db.run('INSERT INTO projects (id, name) VALUES (?, ?)', [pid, p.name]);
    db.run("INSERT INTO project_users (project_id, user_id, role) VALUES (?, ?, 'maintainer')", [pid, userId]);
  } else if (!db.get('SELECT 1 AS one FROM projects WHERE id = ? AND deleted_at IS NULL', [pid])) {
    throw new HttpError(404, 'Project not found');
  }
  configCells(db, 'projects', pid, p.config);
  setConfigCells(db, 'projects', pid, p['set-config']);
  if (nonEmpty(p.vocabs)) illusion('importing vocabularies');
  if (nonEmpty(p.guidelines)) illusion('importing guidelines');

  for (const tl of p['text-layers'] ?? []) {
    const tid = String(tl.id);
    if (tl.name != null) {
      db.run('INSERT INTO text_layers (id, name, project_id, order_idx) VALUES (?, ?, ?, ?)',
        [tid, tl.name, pid, nextOrder(db, 'text_layers', 'project_id', pid)]);
    }
    configCells(db, 'text_layers', tid, tl.config);
    setConfigCells(db, 'text_layers', tid, tl['set-config']);
    for (const kl of tl['token-layers'] ?? []) {
      const kid = String(kl.id);
      if (kl.name != null) {
        db.run(`INSERT INTO token_layers (id, name, text_layer_id, project_id, overlap_mode, parent_token_layer_id, order_idx)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [kid, kl.name, tid, pid, kl['overlap-mode'] ?? 'any', kl['parent-token-layer'] ?? null,
            nextOrder(db, 'token_layers', 'text_layer_id', tid)]);
      }
      configCells(db, 'token_layers', kid, kl.config);
      setConfigCells(db, 'token_layers', kid, kl['set-config']);
      constraints(db, 'token_layers', kid, kl.constraints);
      for (const sl of kl['span-layers'] ?? []) {
        const sid = String(sl.id);
        if (sl.name != null) {
          db.run('INSERT INTO span_layers (id, name, token_layer_id, project_id, order_idx) VALUES (?, ?, ?, ?, ?)',
            [sid, sl.name, kid, pid, nextOrder(db, 'span_layers', 'token_layer_id', kid)]);
        }
        configCells(db, 'span_layers', sid, sl.config);
        setConfigCells(db, 'span_layers', sid, sl['set-config']);
        constraints(db, 'span_layers', sid, sl.constraints);
        for (const rl of sl['relation-layers'] ?? []) {
          const rid = String(rl.id);
          if (rl.name != null) {
            db.run('INSERT INTO relation_layers (id, name, span_layer_id, project_id, order_idx) VALUES (?, ?, ?, ?, ?)',
              [rid, rl.name, sid, pid, nextOrder(db, 'relation_layers', 'span_layer_id', sid)]);
          }
          configCells(db, 'relation_layers', rid, rl.config);
          setConfigCells(db, 'relation_layers', rid, rl['set-config']);
          constraints(db, 'relation_layers', rid, rl.constraints);
        }
      }
    }
    // ILLUSION: the core moves layers one shift request at a time; here the wanted order is written directly
    // (through negative order_idx values first, to keep (text_layer_id, order_idx) unique on the way).
    if (nonEmpty(tl['token-layer-order'])) {
      const order: string[] = tl['token-layer-order'].map(String);
      order.forEach((id, i) => db.run('UPDATE token_layers SET order_idx = ? WHERE id = ?', [-1 - i, id]));
      order.forEach((id, i) => db.run('UPDATE token_layers SET order_idx = ? WHERE id = ?', [i, id]));
    }
  }
}

function partitioning(db: Db, layerId: string) {
  return db.get('SELECT overlap_mode AS m FROM token_layers WHERE id = ?', [layerId])?.m === 'partitioning';
}

/** A document and every row under it; answers {id, name} as stored. */
function writeDocument(db: Db, pid: string, d: any, now: string) {
  const id = String(d.id);
  if (nonEmpty(d['vocab-links'])) illusion('importing vocabulary links');
  if (nonEmpty(d.comments)) illusion('importing comments');
  let name = String(d.name);
  const taken = (n: string) => db.get('SELECT 1 AS one FROM documents WHERE project_id = ? AND name_key = ?', [pid, fold(n)]);
  if (taken(name)) {
    // ILLUSION: the core's refusal message for a taken name is not copied.
    if (!d['free-name']) throw new HttpError(409, `A document named "${name}" already exists in this project`);
    let i = 2;
    while (taken(`${d.name} (${i})`)) i++;
    name = `${d.name} (${i})`;
  }
  db.run('INSERT INTO documents (id, name, project_id, version, created_at, modified_at, name_key) VALUES (?, ?, ?, 1, ?, ?, ?)',
    [id, name, pid, now, now, fold(name)]);
  metadata(db, 'document', id, d.metadata);

  // The core bumps the version once per request that writes under the document (imports.clj document-ops).
  let bumps = 0;
  for (const tl of d['text-layers'] ?? []) {
    const text = tl.text;
    if (text) {
      if (nonEmpty(text['token-edges'])) illusion('importing token edges');
      db.run('INSERT INTO texts (id, body, document_id, text_layer_id) VALUES (?, ?, ?, ?)',
        [String(text.id), text.body, id, String(tl.id)]);
      metadata(db, 'text', String(text.id), text.metadata);
      bumps++;
    }
    for (const kl of tl['token-layers'] ?? []) {
      const layer = String(kl.id);
      const tokens = kl.tokens ?? [];
      for (const t of tokens) {
        db.run('INSERT INTO tokens (id, text_id, token_layer_id, document_id, begin, end_, precedence) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [String(t.id), String(text?.id), layer, id, t.begin, t.end, t.precedence ?? null]);
        metadata(db, 'token', String(t.id), t.metadata);
      }
      bumps += chunks(tokens.length, partitioning(db, layer));
      for (const sl of kl['span-layers'] ?? []) {
        const spans = sl.spans ?? [];
        for (const s of spans) {
          db.run('INSERT INTO spans (id, span_layer_id, document_id, value) VALUES (?, ?, ?, ?)',
            [String(s.id), String(sl.id), id, s.value === undefined || s.value === null ? null : JSON.stringify(s.value)]);
          (s.tokens ?? []).forEach((tok: string, i: number) =>
            db.run('INSERT INTO span_tokens (span_id, token_id, order_idx) VALUES (?, ?, ?)', [String(s.id), String(tok), i]));
          metadata(db, 'span', String(s.id), s.metadata);
        }
        bumps += chunks(spans.length, false);
        for (const rl of sl['relation-layers'] ?? []) {
          const relations = rl.relations ?? [];
          for (const r of relations) {
            db.run(`INSERT INTO relations (id, relation_layer_id, document_id, source_span_id, target_span_id, value)
                    VALUES (?, ?, ?, ?, ?, ?)`,
              [String(r.id), String(rl.id), id, String(r.source), String(r.target),
                r.value === undefined || r.value === null ? null : JSON.stringify(r.value)]);
            metadata(db, 'relation', String(r.id), r.metadata);
          }
          bumps += chunks(relations.length, false);
        }
      }
    }
  }
  db.run('UPDATE documents SET version = ? WHERE id = ?', [1 + bumps, id]);
  return { id, name };
}

export function importHandler(db: Db, userId: string, body: any) {
  if (!body?.project?.id) throw new HttpError(400, 'An import names its project');
  if (nonEmpty(body['deleted-documents'])) illusion('importing over deleted documents');
  const pid = String(body.project.id);
  if (body.project.name == null && !project.canWrite(db, userId, pid)) throw new HttpError(403, 'Forbidden');
  const now = new Date().toISOString();
  return transaction(db, () => {
    writeProject(db, userId, body.project);
    const documents = (body.documents ?? []).map((d: any) => writeDocument(db, pid, d, now));
    return { 'project-id': pid, documents };
  });
}
