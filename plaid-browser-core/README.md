# plaid-browser-core

A TypeScript stand-in for `plaid-core` that answers `/api/v1` requests from a local SQLite database. It is meant to
run in a browser worker, in Node, or in an Electron utility process, so stock Plaid apps can run without the jar
(fauxneticien/plaid#5). It is study code for the ELAN-parity work: it only has to make the apps' flows work, and
everything it does differently is marked `ILLUSION:` in the source and counted in the final stock take.

## Layout

The folders and names follow `plaid-core/src/main/plaid/`, so each file has an obvious Clojure counterpart:

| Here | plaid-core |
|---|---|
| `src/plaid/server/main.ts` | `server/main.clj` (no HTTP server: `handle(Request) → Response`) |
| `src/plaid/rest_api/v1/core.ts` | `rest_api/v1/core.clj` and one namespace per resource |
| `src/plaid/rest_api/v1/auth.ts` | `rest_api/v1/auth.clj` |
| `src/plaid/sql/*.ts` | `sql/*.clj` |
| `src/plaid/sql/schema.generated.sql` | the database the core leaves after its migrations |

- **Platform:** only `src/adapters/` touches it.
  - `db`: `node-sqlite.ts` (built-in `node:sqlite`, for Node and Electron) and `sqlite-wasm.ts` (SQLite WASM
    3.55.0-build1 in OPFS, for the browser).
  - `files` (media): `node-files.ts` (a folder), `opfs-files.ts` (OPFS `plaid-files/`), `files.ts` (in memory,
    for tests).
- **Schema:** the core's own. `scripts/dump-schema.mjs` dumps it from a core started from this tree on an empty
  data folder: 42 tables, 55 indexes, and the 50 `schema_migrations` rows, which include the effect of its four code
  migrations.

## Running stock plaid-igt on it

```
cd plaid-igt && npx vite --config ../plaid-browser-core/igt/vite.config.mjs     # http://127.0.0.1:5192/
```

- **IGT is unchanged.** `igt/vite.config.mjs` is IGT's own Vite config with the `/api` proxy taken out and one script
  injected before the app's: `src/shim/igt-entry.ts`.
- **The shim** (`src/shim/page.ts`) starts the backend worker (`src/plaid/server/worker.ts`) and takes every
  same-origin `fetch` to `/api/v1/`. It keeps a log of what it answered (`window.__plaidBrowserCore.log`).
- **The worker** opens SQLite WASM in OPFS through the `opfs-sahpool` VFS (`src/adapters/sqlite-wasm.ts`). That VFS
  needs no SharedArrayBuffer, so the page needs no COOP/COEP headers. The token key sits beside the database as
  OPFS `jwt-secret.txt`.
- **The account** is fixed at build time (`VITE_PLAID_LOCAL_EMAIL` / `VITE_PLAID_LOCAL_PASSWORD`; by default the
  test account the recordings use).
- **Checked headless** in Chromium and Firefox: sign-in and the project list make the same 10 calls as against a
  real core, all answered locally (1–50 ms). A reload keeps the database and the sign-in.
- **Uploads:** plaid-client-js sends them with `XMLHttpRequest` (for progress), so the shim replaces it too: an
  `/api/v1/` request goes through the same path, any other is a plain `XMLHttpRequest`.
- **Checked headless in Chromium and Firefox:** IGT's "Import a Plaid IGT archive" screen imports the Nafsan
  archive with its 106 MB recording (import about 0.4 s, upload about 0.4 s), then the project list and the
  project page show it with its word count (1,219, as on the core). Every call is answered locally with 2xx.
- **Not yet:** streamed event responses.

## What it answers

- **Built so far:**
  - the calls stock `plaid-igt` makes to sign in and list projects (`POST /login`, `GET /info`, `/users/{id}`,
    `/users/{id}/data`, `/announcements`, `/notifications`, `/projects`);
  - its archive import: `POST /imports`, `GET /projects/{id}`, `POST /batch`, config cells
    (`PUT`/`DELETE /{projects|…-layers}/{id}/config/{ns}/{key}`), layer constraints (`PUT …/constraints/{ns}`,
    and `POST /span-layers/{id}/constraints/check` for `single-span`), and the recording's upload
    (`PUT /documents/{id}/media`);
  - the project page: `GET /projects/{id}/documents`, `/services`, `/jobs/active`, `/audit/last-edits`,
    `POST /query` (token totals per layer or document only) and `POST /query/token-counts` (word counts, with the
    Java regex the apps send translated to JS).
- **Checked against the core:** an import of the Nafsan archive writes the same rows as the core at the pin (every
  layer with its config and constraints, 3,136 tokens, 3,577 spans, 3,251 metadata rows) and leaves the document
  at the same version (22).
- **Anything else answers 501** and names the missing route, so a flow fails loudly instead of looking empty.

## Tests

```
npm test
```

- `test/golden/*.json` hold requests stock `plaid-igt` made to a real core at the same commit, with the core's answers.
- The test replays them on a fresh in-memory database and compares, with ids, times and tokens normalized.
- A call marked `synthetic` was not recorded (the recorder sees fetch only, and uploads go by XHR): the test makes
  it with a one-second WAV and doesn't compare its answer.
- Recordings of real projects stay out of the repository. To replay those too, point `PLAID_GOLDEN_DIR` at a folder
  of them (same format): `PLAID_GOLDEN_DIR=… npm test`.

## Known differences (ILLUSION)

- **Passwords** are hashed with PBKDF2-SHA256, not bcrypt+sha512 (WebCrypto has no bcrypt). A database written
  here can't be signed into by the jar with the same password, and the other way round.
- **The token key** is kept by the caller, not in `jwt-secret.txt`.
- **Pagination:** one page only; a cursor or a longer list is refused.
- **Announcements, notifications and user data** are answered only while empty.
- **The first account** is made without an audit operation.
- **Imports write rows directly.** The core runs each part of an import through the small routes, with all their
  checks (offsets, overlap modes, nesting, names, metadata limits, constraints); here nothing is checked. The
  document's version is set to what the core's per-request bumps leave it at.
- **Not imported (501):** vocabularies, guidelines, comments, vocabulary links, token edges, deleted documents.
- **No audit trail:** imports, batches and config writes record no operations or groups yet.
- **Document names** are compared NFC + lower case, not with Python's full casefold.
- **Constraints** are stored without validation; only `single-span` can be checked.
- **Requests are answered one at a time** (a batch holds its transaction across awaits).
- **Batch references** to earlier answers are not resolved.
- **Media:** the type comes from the upload's Content-Type or file name, not from sniffing the bytes; only WAV
  durations are read; no waveform envelopes are made yet (the core makes them on upload).
- **No NLP services or jobs:** the services list is empty and no job is ever running.
- **Last edits** are the documents' modified times, since there is no audit trail yet.
- **Queries:** only token totals grouped by layer or document; anything else answers 501 naming its shape.
- **Word counts** don't retry the surface in NFC/NFD as the core does.
