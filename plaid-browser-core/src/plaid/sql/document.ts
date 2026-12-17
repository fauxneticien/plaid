/**
 * plaid.sql.document: documents as the project's document list shows them, and the version every write moves on.
 *
 * Counterpart: plaid-core/src/main/plaid/sql/document.clj and project.clj `get-documents-page`.
 */
import type { Db } from './datasource.ts';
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
