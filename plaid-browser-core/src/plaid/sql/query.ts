/**
 * plaid.sql.query and plaid.sql.token-counts: the query language (POST /query) and the word counts
 * (POST /query/token-counts).
 *
 * Counterpart: plaid-core/src/main/plaid/query/ (a Datalog-like language compiled to SQL) and
 * sql/token_counts.clj.
 *
 * ILLUSION: only the query shapes the stock apps have been seen to send are answered; anything else is refused
 * (501) with the shape it didn't know, so the next one to build names itself.
 */
import type { Db, Value } from './datasource.ts';
import { placeholders } from './datasource.ts';
import { HttpError, illusion } from '../util/http.ts';

const isVar = (x: unknown): x is string => typeof x === 'string' && x.startsWith('?');

/**
 * Tokens counted by layer (or by document, or both): `where` is one `["token", ?t, {layer, doc?}]` clause, `return`
 * groups by the clause's variables and asks for `["count"]`. What the project list asks to show token totals.
 */
export function run(db: Db, q: any) {
  const where = q?.where;
  const ret = q?.return;
  const shape = JSON.stringify({ where, return: ret }).slice(0, 300);
  if (!Array.isArray(where) || where.length !== 1 || where[0][0] !== 'token' || !ret?.group) illusion(`query shape ${shape}`);
  const [, , attrs] = where[0];
  const columnOf: Record<string, string> = {};
  const conds: string[] = [];
  const params: Value[] = [];
  for (const [k, v] of Object.entries(attrs ?? {})) {
    const col = { layer: 't.token_layer_id', doc: 't.document_id' }[k];
    if (!col) illusion(`query shape ${shape}`);
    if (isVar(v)) columnOf[v] = col;
    else { conds.push(`${col} = ?`); params.push(String(v)); }
  }
  const pids: string[] = (q.scope?.['project-ids'] ?? []).map(String);
  if (pids.length) {
    conds.push(`l.project_id IN (${placeholders(pids.length)})`);
    params.push(...pids);
  }
  const group: string[] = ret.group;
  if (!group.every((g) => columnOf[g]) || JSON.stringify(ret.aggregates) !== '[["count"]]') illusion(`query shape ${shape}`);
  const cols = group.map((g) => columnOf[g]);
  const rows = db.all(`SELECT ${cols.map((c, i) => `${c} AS g${i}`).join(', ')}, COUNT(*) AS n
    FROM tokens t JOIN token_layers l ON l.id = t.token_layer_id
    ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''}
    GROUP BY ${cols.join(', ')} ORDER BY ${cols.join(', ')}`, params);
  const results = rows.map((r) => [...cols.map((_, i) => r[`g${i}`]), Number(r.n)]);
  return { return: 'aggregate', columns: [...group.map((g) => g.slice(1)), 'count'], results, count: results.length,
    truncated: false };
}

/**
 * A Java regex (what the core runs) as a JS one, for the constructs the apps send: `\x{h}` code points, and
 * `\p{IsName}` for a binary property or a script.
 * ILLUSION: other Java-only syntax (possessive quantifiers, `\p{javaX}`, ...) is not translated, and a pattern JS
 * can't read is refused with 400.
 */
export function javaRegex(source: string): RegExp {
  const js = source
    .replace(/\\x\{([0-9a-fA-F]+)\}/g, '\\u{$1}')
    .replace(/\\([pP])\{Is([A-Za-z_]+)\}/g, (_, p, name) => {
      try { new RegExp(`\\p{${name}}`, 'u'); return `\\${p}{${name}}`; } catch { return `\\${p}{Script=${name}}`; }
    });
  try {
    return new RegExp(js, 'u');
  } catch (e) {
    throw new HttpError(400, `Invalid regex: ${(e as Error).message}`);
  }
}

/**
 * For each layer, per document, how many tokens have a surface the regex finds a match in (all of them without a
 * regex): `[[layer, document, count], ...]`, documents with none left out.
 * ILLUSION: the core also tries the surface in NFC (and NFD for a pattern naming a combining mark).
 */
export function tokenCounts(db: Db, layers: string[], regex: string | null) {
  const re = regex == null ? null : javaRegex(regex);
  const out: [string, string, number][] = [];
  for (const layer of layers) {
    const texts = new Map<string, string[]>();
    const counts = new Map<string, number>();
    for (const t of db.all(`SELECT t.document_id AS doc, t.text_id AS text, t.begin AS b, t.end_ AS e FROM tokens t
                            WHERE t.token_layer_id = ? ORDER BY t.document_id`, [layer])) {
      let n = counts.get(String(t.doc)) ?? 0;
      if (re) {
        let cps = texts.get(String(t.text));
        if (!cps) {
          // offsets count code points, as the core's do
          cps = Array.from(String(db.get('SELECT body FROM texts WHERE id = ?', [t.text])!.body));
          texts.set(String(t.text), cps);
        }
        if (re.test(cps.slice(Number(t.b), Number(t.e)).join(''))) n++;
      } else n++;
      counts.set(String(t.doc), n);
    }
    for (const [doc, n] of [...counts].sort()) if (n > 0) out.push([layer, doc, n]);
  }
  return out;
}
