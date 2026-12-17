/**
 * Config cells and layer constraints: `{namespace: {key: value}}` and `{namespace: [rule, ...]}` JSON columns on
 * projects and layers.
 *
 * Counterpart: the config and constraint parts of plaid-core/src/main/plaid/sql/project.clj and layer.clj
 * (assoc-editor-config-pair, dissoc-editor-config-pair, set-constraints).
 */
import type { Db } from './datasource.ts';
import { HttpError } from '../util/http.ts';

/** The tables whose rows carry config, by the path segment the routes use. */
export const CONFIG_TABLES: Record<string, string> = {
  projects: 'projects', 'text-layers': 'text_layers', 'token-layers': 'token_layers',
  'span-layers': 'span_layers', 'relation-layers': 'relation_layers', 'vocab-layers': 'vocab_layers',
};
/** The tables whose rows carry constraints. */
export const CONSTRAINT_TABLES: Record<string, string> = {
  'token-layers': 'token_layers', 'span-layers': 'span_layers', 'relation-layers': 'relation_layers',
};

const parse = (v: unknown) => (v == null || v === '' ? {} : JSON.parse(String(v)));

function readColumn(db: Db, table: string, column: string, id: string): Record<string, any> {
  const row = db.get(`SELECT ${column} AS v FROM ${table} WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, 'Not found');
  return parse(row.v);
}

export function getConfig(db: Db, table: string, id: string): Record<string, any> {
  return readColumn(db, table, 'config', id);
}

/** Set one cell. `expected` (when given) must equal the cell's current value, else 409. */
export function setCell(db: Db, table: string, id: string, ns: string, key: string, value: unknown,
  expected?: { value: unknown }) {
  const config = readColumn(db, table, 'config', id);
  if (expected && JSON.stringify(config[ns]?.[key] ?? null) !== JSON.stringify(expected.value ?? null)) {
    // ILLUSION: the core's 409 body also carries the current value.
    throw new HttpError(409, 'Config cell changed since it was read');
  }
  (config[ns] ??= {})[key] = value;
  db.run(`UPDATE ${table} SET config = ? WHERE id = ?`, [JSON.stringify(config), id]);
}

export function deleteCell(db: Db, table: string, id: string, ns: string, key: string) {
  const config = readColumn(db, table, 'config', id);
  if (config[ns]) {
    delete config[ns][key];
    if (Object.keys(config[ns]).length === 0) delete config[ns];
  }
  db.run(`UPDATE ${table} SET config = ? WHERE id = ?`, [JSON.stringify(config), id]);
}

export function getConstraints(db: Db, table: string, id: string): Record<string, any[]> {
  return readColumn(db, table, 'constraints', id);
}

/** Replace a namespace's rules. `expected` is the rules the caller read (null: none). */
export function setConstraints(db: Db, table: string, id: string, ns: string, rules: any[] | null, expected: unknown) {
  const all = readColumn(db, table, 'constraints', id);
  if (JSON.stringify(all[ns] ?? null) !== JSON.stringify(expected ?? null)) {
    throw new HttpError(409, 'Constraints changed since they were read');
  }
  if (rules && rules.length) all[ns] = rules;
  else delete all[ns];
  db.run(`UPDATE ${table} SET constraints = ? WHERE id = ?`, [JSON.stringify(all), id]);
  return all;
}
