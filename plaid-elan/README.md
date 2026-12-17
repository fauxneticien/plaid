# plaid-elan

An ELAN-style page over Plaid, for the ELAN-parity study (fauxneticien/plaid#6). Release 0.0.1 of the study's
checklist: open a document, show its tiers on a timeline, play, select, read. Read-only.

It reads everything through `plaid-client-js`, so it runs on a real core or on the browser backend
(`../plaid-browser-core`) alike. With the browser backend nothing leaves the browser: the database and the
recording live in its origin-private file system.

```
npm install
npx vite --config vite.config.mjs        # http://127.0.0.1:5193/, on the browser backend
node --test 'test/*.test.js'
```

Data: import a document in Plaid IGT on the browser backend first (same origin, same storage), or start the dev
server with `PLAID_SEED_DIR` (see `../plaid-browser-core/README.md`).

## What 0.0.1 covers

ELAN's main window: menu bar (File > Open, View > Tier Dependencies, Options > frame length, time code format,
Selection and Loop Mode; the rest greyed out), video viewer (when the recording is a video), the Controls tab
(rate, volume, the linked file's volume and mute), the media controls, the waveform viewer and the timeline
viewer. The waveform comes from the recording's peak pyramid when the server has one (read by range, so a long
recording opens at once), else it is computed from the recording in the page and cached. All viewers share one crosshair, one selection and one zoom.

| Feature | How |
|---|---|
| Tiers and their hierarchy, with stereotypes | Built from the document's layers (`src/tiers.js`): per participant, `ref` (None), the sentence spans (Symbolic Association), words (Included In when timed, else Symbolic Subdivision), morphs (Symbolic Subdivision), the morph spans (Symbolic Association). Child tiers share their root's colour. View > Tier Dependencies lists them |
| Timeline viewer | Each annotation as ELAN marks it: a line under its interval with a tick at each boundary, the value above, a grey square when cut off. Time ruler (hideable), page mode or ticker mode, horizontal scroll bar |
| Time zoom | 100 % = 10 ms per pixel. Ctrl+= / Ctrl+- / Ctrl+0, Ctrl+wheel or a trackpad pinch anywhere on the page (never the browser's page zoom), the slider at the bottom right, right click > Zoom (10 … 1000 %), Zoom to Selection |
| Selection | Drag in the waveform or timeline (the view scrolls past the edges), Shift+click extends, click an annotation; light blue in every viewer. Ctrl+J/U and Ctrl+Shift+J/U move its boundaries, Shift+A centres it. Esc, Alt+Shift+C or the button clear it |
| Active tier | Double click its name (Shift+double click to deactivate), right click > Activate, Ctrl+Up/Down. Red and underlined. Alt+Left/Right step through its annotations, Alt+Up/Down move to the tier above or below |
| Playback | Space or the button (ELAN's Ctrl+Space is macOS's input-source key), Shift+Space plays the selection (from the crosshair when it is inside), Loop Mode repeats it, Selection Mode makes the controls and playback edit the selection |
| Crosshair steps | One second (Shift+Left/Right), one frame (Ctrl+Left/Right; PAL 40 ms or NTSC), one pixel (Ctrl+Shift+Left/Right), one view (Ctrl+Page Up/Down: browsers keep these for tabs, so use the buttons there), begin and end (Ctrl+B, Ctrl+E), to the selection's begin or end (Ctrl+/) |
| Time code | hh:mm:ss.mmm, PAL, NTSC drop frame or msec (right click); click it to type a time |

Cmd works for Ctrl on macOS.

**Word times.** The fork's ELAN import keeps a timed word tier's times (Included In, Time Subdivision) as
`timeBegin`/`timeEnd` metadata on the word tokens, as given; a participant whose words all carry them gets an
Included In word tier here. Words without times, and morphs (Plaid keeps none for them), are placed as ELAN places
Symbolic Subdivisions: each parent's interval divided equally among its children.

## Where the parts come from

| Folder | Origin |
|---|---|
| `src/media/` | The composite recording and its two sources (#12 spike): several media elements played as one recording through the part of `HTMLMediaElement` Plaid IGT's player uses; a local file or an expiring link behind one interface. One recording per document so far. |
| `src/peaks/` | Nay San's waveform viewer primitive (its `core/` and `sources/`, unchanged but for importing `mediabunny` from npm): a peak pyramid (min/max pairs at several resolutions, audiowaveform's rules), built in one decoding pass, read by range when remote, cached in OPFS when local. |
| `src/app.js`, `src/tiers.js`, `src/timecode.js` | This page. |

## Not yet

- Sign-in: the page signs in as the browser backend's local account.
- Editing (0.0.2 on), the other viewers (grid, text, interlinear …), several recordings per document (the
  composite supports them; Plaid's document has one), tiers other than IGT's layout.
