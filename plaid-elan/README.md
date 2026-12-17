# plaid-elan

An ELAN-style page over Plaid, for the ELAN-parity study (fauxneticien/plaid#6). One document as ELAN shows it:
the recording's waveform, then per speaker rows of utterances, words, morphs and glosses on a timeline, the
interlinear text of what is playing below, and one transport (play/pause, rate, space, click to seek).

It reads everything through `plaid-client-js`, so it runs on a real core or on the browser backend
(`../plaid-browser-core`) alike. With the browser backend nothing leaves the browser: the database and the
recording live in its origin-private file system.

```
npm install
npx vite --config vite.config.mjs        # http://127.0.0.1:5193/, on the browser backend
```

- **Data:** import a document in Plaid IGT on the browser backend first (same origin, same storage), or start the
  dev server with `PLAID_SEED_DIR` (see `../plaid-browser-core/README.md`).
- **Layers** are found by Plaid IGT's roles (`config.plaid.role`): `time-alignment` tokens are the utterances
  (metadata `speaker`, `timeBegin`, `timeEnd`), `word` and `morpheme` tokens nest inside them, the morpheme layer's
  span layer `gl` holds the glosses, and the `sentence` layer's `tx` and `ft` give the transcription line and the
  free translation. Words and morphs have no times of their own: they share their utterance's time by characters
  and are drawn violet, so derived times never pass for recorded ones.
- **Waveform:** peaks are computed from the recording's bytes in a worker (Mediabunny decodes) and drawn while they
  grow, then cached in OPFS.

## Where the parts come from

| Folder | Origin |
|---|---|
| `src/media/` | The composite recording and its two sources (#12 spike): several media elements played as one recording through the part of `HTMLMediaElement` Plaid IGT's player uses; a local file or an expiring link behind one interface. One recording per document so far. |
| `src/peaks/` | Nay San's waveform viewer primitive (its `core/` and `sources/`, unchanged but for importing `mediabunny` from npm): a peak pyramid (min/max pairs at several resolutions, audiowaveform's rules), built in one decoding pass, read by range when remote, cached in OPFS when local. |
| `src/app.js` | This page: the layer model, the timeline and the interlinear panel (from the #12 spike's page). |

## Not yet

- Sign-in: the page signs in as the browser backend's local account.
- Editing, several recordings per document (the composite supports them; the document model has one), video,
  tiers other than IGT's layout.
