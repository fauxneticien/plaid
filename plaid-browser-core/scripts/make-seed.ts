// A seed for a demo or a manual check: a database (and media files) the browser backend loads on its first start,
// so a page opens with data already in it (see src/plaid/server/worker.ts, `seed`).
//   node scripts/make-seed.ts <slice.json> <out-dir> [<media file> [<peaks dir>]]
// Replays the slice's requests (a golden recording, as test/golden.test.ts replays them) into <out-dir>/plaid.db,
// with media files under <out-dir>/media/. A call marked synthetic (an upload the recorder could not see) uploads
// <media file> when one is given, else is skipped. A <peaks dir> (index.json + level-<n>.dat, as the batch pipeline
// writes them; elan-parity) goes beside that recording, under <out-dir>/peaks/<document id>/. Writes
// <out-dir>/manifest.json listing the files.
import { readFileSync, rmSync, mkdirSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { openNodeDb } from '../src/adapters/node-sqlite.ts';
import { nodeFiles } from '../src/adapters/node-files.ts';
import { createBackend } from '../src/plaid/server/main.ts';

const [slicePath, out, media, peaks] = process.argv.slice(2);
if (!slicePath || !out) throw new Error('usage: node scripts/make-seed.ts <slice.json> <out-dir> [<media file> [<peaks dir>]]');
const MEDIA_TYPE: Record<string, string> = { wav: 'audio/wav', webm: 'audio/webm', ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
let mediaDoc = '';
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const schemaSql = readFileSync(new URL('../src/plaid/sql/schema.generated.sql', import.meta.url), 'utf8');
const db = openNodeDb(join(out, 'plaid.db'));
const admin = { email: 'pin@example.com', password: 'pin-test-password' };
const b = await createBackend({ db, schemaSql, admin, secret: 'seed', files: nodeFiles(out) });

let token = '';
for (const call of JSON.parse(readFileSync(slicePath, 'utf8')).calls) {
  if (call.method === 'GET') continue;
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  let init: RequestInit;
  if (call.synthetic) {
    if (!media) continue;
    const form = new FormData();
    const type = MEDIA_TYPE[/\.(\w+)$/.exec(media)?.[1].toLowerCase() ?? ''] ?? '';
    form.append('file', new File([readFileSync(media)], basename(media), { type }));
    mediaDoc = /\/documents\/([^/]+)\/media$/.exec(call.path)?.[1] ?? '';
    init = { method: call.method, headers: auth, body: form };
  } else {
    init = { method: call.method, headers: { 'content-type': 'application/json', ...auth }, body: call.request ?? undefined };
  }
  const res = await b.handle(new Request(`http://seed.local${call.path}${call.query}`, init));
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${call.method} ${call.path}: ${res.status} ${text}`);
  if (call.path === '/api/v1/login') token = JSON.parse(text).token;
}
db.close();
const files = ['plaid.db', ...readdirSync(join(out, 'media'), { withFileTypes: true }).filter((f) => f.isFile()).map((f) => `media/${f.name}`)];
if (peaks) {
  if (!mediaDoc) throw new Error('a peaks dir needs a media file and a synthetic media upload in the slice');
  mkdirSync(join(out, 'peaks', mediaDoc), { recursive: true });
  for (const name of readdirSync(peaks).filter((n) => n === 'index.json' || /^level-\d+\.dat$/.test(n))) {
    copyFileSync(join(peaks, name), join(out, 'peaks', mediaDoc, name));
    files.push(`peaks/${mediaDoc}/${name}`);
  }
}
// the version a browser compares with the seed it was loaded from (src/plaid/server/worker.ts): all its files
const hash = createHash('sha256');
for (const f of files) hash.update(f).update(readFileSync(join(out, f)));
const version = hash.digest('hex').slice(0, 16);
writeFileSync(join(out, 'manifest.json'), JSON.stringify({ version, files }, null, 1));
console.log('seed:', files.join(', '));
