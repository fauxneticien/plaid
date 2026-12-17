// plaid-elan: one Plaid document in ELAN's main window (release 0.0.1: open, show tiers on a timeline, play,
// select, read). Layout as ELAN's: menu bar; video viewer and the tabbed panel (Controls tab); media controls;
// waveform viewer; timeline viewer with the tier names on the left. All viewers show one time: the crosshair, the
// selection and the visible stretch of time (zoom, scroll) are shared.
// Everything comes through plaid-client-js, so the page runs on a real core or on the browser backend alike.
//   #/doc/<document id>   which document (else the first one)
import { PlaidClient } from '@larc-iu/plaid-client';
import { CompositeRecording } from './media/composite.js';
import { LocalPeakSource } from './peaks/sources/local-source.ts';
import { RemotePeakSource } from './peaks/sources/remote-source.ts';
import { chooseLevel, pairsBetween } from './peaks/core/levels.ts';
import { tiersOf, annotationAt } from './tiers.js';
import { FORMATS, formatTime, parseTime } from './timecode.js';

const $ = (id) => document.getElementById(id);
const env = import.meta.env;
const ZOOMS = [10, 25, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000]; // %; 100 % = 10 ms per pixel
const ROW_H = 22;
const FRAMES = { pal: 40, ntsc: 1001 / 30 }; // ms per frame
const VIDEO = /\.(mp4|m4v|webm|mov|ogv|mpe?g)$/i;

const S = {
  client: null, docs: [], doc: null, tiers: [], c: null, peaks: null, peaksHow: '',
  zoom: 100, customZoom: false, start: 0, // view: zoom %, time at the left edge (s)
  sel: null, ann: null, tier: null, // selection {b, e} (s), active annotation, active tier
  selMode: false, loop: false, ticker: false, ruler: true, bold: false,
  frame: 'pal', tc: 'hms', anchor: null, drag: null, rangeRun: 0,
};
window.plaidElan = S;
S.ready = start().catch((e) => { $('error').style.display = 'block'; $('error').textContent = String(e?.stack ?? e); throw e; });

// ---------- view: time ↔ pixels ----------
const msPerPx = () => (10 * S.zoom) / 100;
const dataW = () => $('tiers').clientWidth || $('wave').clientWidth;
const span = () => (dataW() * msPerPx()) / 1000;
const xOf = (t) => ((t - S.start) * 1000) / msPerPx();
const tOf = (x) => S.start + (x * msPerPx()) / 1000;
const dur = () => S.c?.duration || 0;
const clampT = (t) => Math.min(Math.max(0, t), dur());
const now = () => S.c.currentTime;
const visible = (t) => t >= S.start && t <= S.start + span();
function setStart(s) { S.start = Math.max(0, Math.min(s, Math.max(0, dur() - span()))); }
function ensureVisible(t) { if (!visible(t)) setStart(t - span() / 2); }

async function start() {
  // ILLUSION: signs in as the browser backend's local account; a page for a real core needs a sign-in form.
  const client = await PlaidClient.login(location.origin, env.VITE_PLAID_LOCAL_EMAIL ?? 'pin@example.com',
    env.VITE_PLAID_LOCAL_PASSWORD ?? 'pin-test-password');
  S.client = client;
  for (const p of await client.projects.list()) {
    for (const d of await client.projects.listDocuments(p.id)) S.docs.push({ ...d, projectName: p.name });
  }
  menubar();
  if (!S.docs.length) throw new Error('No documents yet: import one in Plaid IGT first.');
  const wanted = /^#\/doc\/(.+)$/.exec(location.hash)?.[1];
  const current = S.docs.find((d) => d.id === wanted) ?? S.docs[0];
  const doc = await client.documents.get(current.id, true);
  S.doc = doc;
  document.title = `${doc.name} · Plaid ELAN`;
  S.tiers = tiersOf(doc);
  labels();
  if (!doc.mediaUrl) throw new Error('This document has no recording.');
  const link = await client.documents.mediaLink(doc.id);
  const isVideo = VIDEO.test(link.file ?? '');
  const el = document.createElement(isVideo ? 'video' : 'audio');
  el.preload = 'auto';
  el.src = link.url; // the browser backend's shim swaps in the stored file
  if (isVideo) { $('video-viewer').hidden = false; $('video-viewer').append(el); }
  $('media-name').textContent = (link.file ?? 'recording').split('/').pop();
  S.c = new CompositeRecording({ master: el, followers: [] });
  await new Promise((r) => (el.readyState >= 1 ? r() : el.addEventListener('loadedmetadata', r, { once: true })));
  mediaControls();
  controlsTab();
  timeline();
  keys();
  requestAnimationFrame(frame);
  S.peaksReady = loadPeaks(el, doc);
  return true;
}

// ---------- menus ----------
function menu(items, x, y) {
  closeMenus();
  const ul = build(items);
  document.body.append(ul);
  const r = ul.getBoundingClientRect();
  ul.style.left = `${Math.min(x, innerWidth - r.width - 4)}px`;
  ul.style.top = `${Math.min(y, innerHeight - r.height - 4)}px`;
  return ul;
}
function build(items) {
  const ul = document.createElement('ul');
  ul.className = 'menu';
  for (const it of items) {
    const li = document.createElement('li');
    if (it === '-') { li.className = 'sep'; ul.append(li); continue; }
    li.textContent = it.label;
    if (it.key) { const k = document.createElement('span'); k.className = 'key'; k.textContent = it.key; li.append(k); }
    if (it.check) li.classList.add('check');
    if (it.off) { li.classList.add('off'); li.title = it.off === true ? 'Not in this release' : it.off; }
    if (it.sub) { li.classList.add('sub'); li.append(build(it.sub)); }
    else if (it.do && !it.off) li.addEventListener('click', (e) => { e.stopPropagation(); closeMenus(); it.do(); });
    ul.append(li);
  }
  return ul;
}
function closeMenus() {
  document.querySelectorAll('body > .menu').forEach((m) => m.remove());
  document.querySelectorAll('#menubar > span.open').forEach((m) => m.classList.remove('open'));
}
addEventListener('mousedown', (e) => { if (!e.target.closest('.menu') && !e.target.closest('#menubar')) closeMenus(); });

function menubar() {
  const off = (label) => ({ label, off: true });
  const menus = {
    File: () => [{ label: 'Open…', key: 'Ctrl+O', do: openDialog }, off('New…'), off('Save'), off('Import'), off('Export As')],
    Edit: () => [off('Undo'), off('Redo'), '-', { label: 'Clear Selection', key: 'Alt+Shift+C', do: clearSel }],
    Annotation: () => [off('New Annotation Here'), off('Modify Annotation Value')],
    Tier: () => [off('Add New Tier…'), off('Change Tier Attributes…'), '-',
      { label: 'Activate Next Tier', key: 'Ctrl+Down', do: () => stepTier(1) }, { label: 'Activate Previous Tier', key: 'Ctrl+Up', do: () => stepTier(-1) }],
    Type: () => [off('Add New Tier Type…')],
    Search: () => [off('Find…')],
    View: () => [{ label: 'Tier Dependencies…', do: depsDialog }, '-',
      { label: 'Time Ruler Visible', check: S.ruler, do: () => { S.ruler = !S.ruler; } },
      { label: 'Ticker Mode', check: S.ticker, do: () => { S.ticker = !S.ticker; } }],
    Options: () => [{ label: 'Set Frame Length', sub: Object.entries({ pal: 'PAL (40 ms)', ntsc: 'NTSC (33.37 ms)' })
      .map(([k, label]) => ({ label, check: S.frame === k, do: () => { S.frame = k; } })) },
      { label: 'Time Code Format', sub: Object.entries(FORMATS).map(([k, label]) => ({ label, check: S.tc === k, do: () => { S.tc = k; } })) },
      '-', { label: 'Selection Mode', key: 'Ctrl+K', check: S.selMode, do: toggleSelMode },
      { label: 'Loop Mode', key: 'Ctrl+L', check: S.loop, do: toggleLoop }],
    Window: () => S.doc ? [{ label: S.doc.name, check: true, do: () => {} }] : [],
    Help: () => [{ label: 'About Plaid ELAN', do: () => $('about-dialog').showModal() }],
  };
  for (const [name, items] of Object.entries(menus)) {
    const s = document.createElement('span');
    s.textContent = name;
    s.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const wasOpen = s.classList.contains('open');
      closeMenus();
      if (wasOpen) return;
      const r = s.getBoundingClientRect();
      menu(items(), r.left, r.bottom);
      s.classList.add('open');
    });
    $('menubar').append(s);
  }
}

function openDialog() {
  const list = $('open-list');
  list.replaceChildren(...S.docs.map((d) => {
    const b = document.createElement('button');
    b.textContent = `${d.projectName} / ${d.name}`;
    b.addEventListener('click', () => { location.hash = `#/doc/${d.id}`; location.reload(); });
    return b;
  }));
  $('open-dialog').showModal();
}

function depsDialog() {
  const rows = S.tiers.map((t) => {
    let depth = 0;
    for (let p = t.parent; p; p = p.parent) depth++;
    return `<tr><td style="padding-left:${8 + depth * 18}px;color:${t.colour}">${esc(t.name)}</td><td>${esc(t.stereotype)}</td>` +
      `<td>${esc(t.parent?.name ?? '')}</td><td>${esc(t.participant)}</td><td>${t.annotations.length}</td></tr>`;
  }).join('');
  $('deps').innerHTML = `<table><tr><th>Tier</th><th>Stereotype</th><th>Parent</th><th>Participant</th><th>Annotations</th></tr>${rows}</table>` +
    '<p style="font-size:12px;color:#555;max-width:560px">Symbolic Subdivision tiers have no times of their own: each parent annotation\'s interval is divided equally among its children, as ELAN does. Included In tiers carry their own times.</p>';
  $('deps-dialog').showModal();
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

// ---------- tier names ----------
function labels() {
  const box = $('labels');
  box.replaceChildren(...S.tiers.map((t) => {
    const d = document.createElement('div');
    d.textContent = t.name;
    d.style.color = t.colour;
    d.title = `${t.name}\nStereotype: ${t.stereotype}${t.parent ? `\nParent: ${t.parent.name}` : ''}\nParticipant: ${t.participant}\n${t.annotations.length} annotations`;
    d.addEventListener('dblclick', (e) => { S.tier = e.shiftKey ? null : t; markActive(); });
    d.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(tierItems(t), e.clientX, e.clientY); });
    t.label = d;
    return d;
  }));
  $('tiers').style.height = `${S.tiers.length * ROW_H}px`;
}
function markActive() { for (const t of S.tiers) t.label?.classList.toggle('active', t === S.tier); }
function tierItems(t) {
  return t ? [S.tier === t ? { label: `Deactivate ${t.name}`, do: () => { S.tier = null; markActive(); } }
    : { label: `Activate ${t.name}`, do: () => { S.tier = t; markActive(); } }] : [];
}
function stepTier(d) {
  const i = S.tiers.indexOf(S.tier);
  S.tier = S.tiers[Math.min(S.tiers.length - 1, Math.max(0, i < 0 ? 0 : i + d))];
  markActive();
  scrollTierIntoView(S.tier);
}
function scrollTierIntoView(t) {
  const sc = $('tiers-scroll'), y = S.tiers.indexOf(t) * ROW_H;
  if (y < sc.scrollTop) sc.scrollTop = y;
  else if (y + ROW_H > sc.scrollTop + sc.clientHeight) sc.scrollTop = y + ROW_H - sc.clientHeight;
}

// ---------- crosshair, selection, playback ----------
/** Moves the crosshair. From a media control in Selection Mode, the move also edits the selection. */
function seek(t, control = false) {
  t = clampT(t);
  if (control && S.selMode) {
    const cur = now();
    if (S.sel && Math.abs(cur - S.sel.b) < 1e-3) S.sel = norm(t, S.sel.e);
    else if (S.sel && Math.abs(cur - S.sel.e) < 1e-3) S.sel = norm(S.sel.b, t);
    else S.sel = norm(cur, t);
    S.ann = null;
  }
  S.c.currentTime = t;
  ensureVisible(t);
}
const norm = (a, b) => ({ b: Math.min(a, b), e: Math.max(a, b) });
function clearSel() { S.sel = null; S.ann = null; }
function selectAnnotation(a) {
  if (!a) return;
  S.ann = a;
  S.tier = a.tier;
  S.sel = { b: a.b, e: a.e };
  S.c.currentTime = a.b;
  if (!visible(a.b) || !visible(a.e)) setStart(a.b - span() * 0.1);
  markActive();
  scrollTierIntoView(a.tier);
}
function stopRange() { clearTimeout(S.c.rangeTimer); S.rangeRun++; }
function togglePlay() {
  stopRange();
  if (S.c.paused) { S.anchor = S.selMode ? now() : null; S.c.play(); } else S.c.pause();
}
async function playSelection() {
  if (!S.sel || S.sel.e - S.sel.b < 0.001) return;
  stopRange();
  const run = S.rangeRun, t = now();
  let from = t >= S.sel.b && t < S.sel.e - 0.01 ? t : S.sel.b; // from the crosshair when it is inside
  S.anchor = null;
  for (;;) {
    await S.c.playRange(from, S.sel.e);
    if (run !== S.rangeRun || !S.loop || !S.sel) break;
    from = S.sel.b;
  }
}
function toggleSelMode() { S.selMode = !S.selMode; $('selmode').checked = S.selMode; }
function toggleLoop() { S.loop = !S.loop; $('loopmode').checked = S.loop; }
const frameS = () => FRAMES[S.frame] / 1000;
const pixelS = () => msPerPx() / 1000;
function scrollView(d) { // ELAN: the start of the current view becomes the end (back), or the end becomes the start
  const s = span();
  setStart(S.start + d * s);
  seek(d < 0 ? S.start + s : S.start, true);
}
function crosshairToSelection() {
  if (!S.sel) return;
  seek(Math.abs(now() - S.sel.b) < 1e-3 ? S.sel.e : S.sel.b);
}
function centreSelection() { if (S.sel) setStart((S.sel.b + S.sel.e) / 2 - span() / 2); }
function moveBoundary(which, d) {
  if (!S.sel) return;
  S.sel = which === 'b' ? norm(S.sel.b + d, S.sel.e) : norm(S.sel.b, S.sel.e + d);
  S.ann = null;
}
/** Previous or next annotation on the active tier. */
function stepAnnotation(d) {
  const t = S.tier;
  if (!t || !t.annotations.length) return;
  const ref = S.ann?.tier === t ? S.ann.b : now();
  const as = t.annotations;
  selectAnnotation(d > 0 ? as.find((a) => a.b > ref + 1e-6) : as.findLast((a) => a.b < ref - 1e-6));
}
/** The annotation above or below on the neighbouring tier, at the active annotation's (else the crosshair's) time. */
function stepVertical(d) {
  const i = S.tiers.indexOf(S.ann?.tier ?? S.tier);
  const t = S.tiers[i + d];
  if (!t) return;
  const at = S.ann ? (S.ann.b + S.ann.e) / 2 : now();
  const a = annotationAt(t, at);
  if (a) selectAnnotation(a);
  else { S.tier = t; markActive(); scrollTierIntoView(t); }
}

// ---------- zoom ----------
function setZoom(pct, custom = false, anchor) {
  pct = Math.min(1000, Math.max(10, pct));
  const a = anchor ?? (visible(now()) ? now() : S.start + span() / 2);
  const ax = xOf(a);
  S.zoom = pct;
  S.customZoom = custom;
  setStart(a - (ax * msPerPx()) / 1000);
}
function zoomStep(d) { // d < 0: in (a lower percentage), d > 0: out
  const next = d < 0 ? ZOOMS.findLast((z) => z < S.zoom - 0.01) : ZOOMS.find((z) => z > S.zoom + 0.01);
  if (next) setZoom(next);
}
function zoomToSelection() {
  if (!S.sel) return;
  const w = S.sel.e - S.sel.b;
  setZoom(((w * 1000) / (dataW() * 0.95) / 10) * 100, true, S.sel.b);
  setStart(S.sel.b - w * 0.025);
}
const sliderOf = (pct) => Math.round((Math.log(pct / 10) / Math.log(100)) * 1000);
const pctOf = (v) => 10 * 100 ** (v / 1000);

// ---------- media controls and the Controls tab ----------
function mediaControls() {
  const box = $('media-controls');
  const btn = (text, title, fn) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.title = title;
    b.addEventListener('click', () => { fn(); b.blur(); });
    box.append(b);
    return b;
  };
  const gap = () => box.append(Object.assign(document.createElement('span'), { className: 'gap' }));
  btn('|◀', 'Go to the beginning (Ctrl+B)', () => seek(0, true));
  btn('◀◀', 'Previous scroll view (Ctrl+Page Up)', () => scrollView(-1));
  btn('-1s', 'Back one second (Shift+Left)', () => seek(now() - 1, true));
  btn('-F', 'Back one frame (Ctrl+Left)', () => seek(now() - frameS(), true));
  btn('-px', 'Back one pixel (Ctrl+Shift+Left)', () => seek(now() - pixelS(), true));
  S.playButton = btn('▶', 'Play / pause (Ctrl+Space)', togglePlay);
  btn('+px', 'Forward one pixel (Ctrl+Shift+Right)', () => seek(now() + pixelS(), true));
  btn('+F', 'Forward one frame (Ctrl+Right)', () => seek(now() + frameS(), true));
  btn('+1s', 'Forward one second (Shift+Right)', () => seek(now() + 1, true));
  btn('▶▶', 'Next scroll view (Ctrl+Page Down)', () => scrollView(1));
  btn('▶|', 'Go to the end (Ctrl+E)', () => seek(dur(), true));
  gap();
  const tc = document.createElement('span');
  tc.id = 'tc';
  tc.title = 'Click to go to a time; right click to change the format';
  tc.addEventListener('click', editTimeCode);
  tc.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    menu(Object.entries(FORMATS).map(([k, label]) => ({ label, check: S.tc === k, do: () => { S.tc = k; } })), e.clientX, e.clientY);
  });
  box.append(tc);
  gap();
  btn('▶[ ]', 'Play selection (Shift+Space)', playSelection);
  btn('[ ]✕', 'Clear selection (Alt+Shift+C, Esc)', clearSel);
  btn('[↔', 'Crosshair to selection begin / end (Ctrl+/)', crosshairToSelection);
  gap();
  btn('←a', 'Previous annotation on the active tier (Alt+Left)', () => stepAnnotation(-1));
  btn('a→', 'Next annotation on the active tier (Alt+Right)', () => stepAnnotation(1));
  btn('↑a', 'Annotation above (Alt+Up)', () => stepVertical(-1));
  btn('a↓', 'Annotation below (Alt+Down)', () => stepVertical(1));
  gap();
  const check = (id, text, title, fn) => {
    const l = document.createElement('label');
    l.title = title;
    l.innerHTML = `<input type="checkbox" id="${id}"> ${text}`;
    l.querySelector('input').addEventListener('change', (e) => { fn(); e.target.checked = id === 'selmode' ? S.selMode : S.loop; e.target.blur(); });
    box.append(l);
  };
  check('selmode', 'Selection Mode', 'Media controls edit the selection; playing selects (Ctrl+K)', toggleSelMode);
  check('loopmode', 'Loop Mode', 'Play selection repeats (Ctrl+L)', toggleLoop);
  const info = document.createElement('span');
  info.id = 'selinfo';
  box.append(info);
}
function editTimeCode() {
  const tc = $('tc');
  const input = Object.assign(document.createElement('input'), { id: 'tc-input', value: formatTime(now(), S.tc === 'ms' ? 'ms' : 'hms') });
  tc.replaceWith(input);
  input.focus();
  input.select();
  let finished = false;
  const done = (go) => { // once: Enter or Escape, or leaving the field (replacing it blurs it too)
    if (finished) return;
    finished = true;
    if (go) { const t = parseTime(input.value, S.tc === 'ms' ? 'ms' : 'hms'); if (t != null) seek(t); }
    input.replaceWith(tc);
  };
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(false));
}
function controlsTab() {
  const el = S.c.master;
  $('rate').addEventListener('input', (e) => { S.c.playbackRate = Number(e.target.value); $('rate-val').textContent = `${Math.round(e.target.value * 100)}%`; });
  const vol = () => { S.c.volume = Number($('volume').value) * Number($('file-volume').value); $('volume-val').textContent = Math.round($('volume').value * 100); };
  $('volume').addEventListener('input', vol);
  $('file-volume').addEventListener('input', vol);
  $('mute').addEventListener('change', (e) => { el.muted = e.target.checked; });
  S.c.addEventListener('play', () => { S.playButton.textContent = '⏸'; });
  S.c.addEventListener('pause', () => { S.playButton.textContent = '▶'; });
}

// ---------- pointer: waveform, ruler and timeline ----------
function timeline() {
  for (const id of ['wave', 'ruler', 'tiers']) {
    const cv = $(id);
    cv.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const r = cv.getBoundingClientRect();
      const t = clampT(tOf(e.clientX - r.left));
      if (e.shiftKey) { // extend the selection to include this point; with none, select from the crosshair
        S.sel = S.sel ? norm(Math.min(S.sel.b, t), Math.max(S.sel.e, t)) : norm(now(), t);
        S.ann = null;
        return;
      }
      const tier = id === 'tiers' ? S.tiers[Math.floor((e.clientY - r.top) / ROW_H)] : null;
      S.drag = { x0: e.clientX, t0: t, tier, moved: false, left: r.left, x: e.clientX - r.left, last: 0, keep: S.selMode ? S.sel : null };
      e.preventDefault();
    });
    cv.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) return; // zoom: the window's listener below
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        setStart(S.start + ((e.deltaX || e.deltaY) * msPerPx()) / 1000);
      }
    }, { passive: false });
    cv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const tier = id === 'tiers' ? S.tiers[Math.floor((e.clientY - r.top) / ROW_H)] : null;
      menu([...tierItems(tier), ...(tier ? ['-'] : []),
        { label: 'Zoom', sub: ZOOMS.map((z) => ({ label: `${z}%`, check: !S.customZoom && S.zoom === z, do: () => setZoom(z) }))
          .concat(S.customZoom ? [{ label: `Custom (${Math.round(S.zoom)}%)`, check: true, do: () => {} }] : []) },
        { label: 'Zoom to Selection', off: S.sel ? false : 'Make a selection first', do: zoomToSelection },
        '-',
        { label: 'Time Ruler Visible', check: S.ruler, do: () => { S.ruler = !S.ruler; } },
        { label: 'Ticker Mode', check: S.ticker, do: () => { S.ticker = !S.ticker; } },
        { label: 'Active Annotation Bold', check: S.bold, do: () => { S.bold = !S.bold; } },
        { label: 'Centre Selection', key: 'Shift+A', off: S.sel ? false : 'Make a selection first', do: centreSelection },
      ], e.clientX, e.clientY);
    });
  }
  // Ctrl+wheel, and a trackpad pinch (which browsers send as Ctrl+wheel), zoom the timeline wherever the pointer is,
  // never the page: over a viewer the time under the pointer stays put, elsewhere the crosshair (setZoom). Safari
  // sends pinches as gesture events instead; those are only kept from zooming the page.
  addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const cv = ['wave', 'ruler', 'tiers'].map($).find((c) => {
      const r = c.getBoundingClientRect();
      return e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
    });
    const at = cv ? tOf(e.clientX - cv.getBoundingClientRect().left) : undefined;
    const k = Math.abs(e.deltaY) < 50 ? 0.01 : 0.0015; // a pinch sends many small deltas, a wheel notch about 100
    setZoom(S.zoom * Math.exp(Math.max(-1, Math.min(1, e.deltaY * k))), true, at);
  }, { passive: false });
  for (const type of ['gesturestart', 'gesturechange']) addEventListener(type, (e) => e.preventDefault(), { passive: false });
  addEventListener('mousemove', (e) => {
    const d = S.drag;
    if (!d) return;
    d.x = e.clientX - d.left;
    if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
    if (d.moved) dragTo();
  });
  addEventListener('mouseup', () => {
    const d = S.drag;
    if (!d) return;
    S.drag = null;
    if (d.moved) return;
    const a = d.tier && annotationAt(d.tier, d.t0);
    if (a) selectAnnotation(a);
    else S.c.currentTime = d.t0;
  });
  $('hscroll').addEventListener('input', (e) => setStart((e.target.value / 1000) * Math.max(0, dur() - span())));
  $('zoom-slider').addEventListener('input', (e) => setZoom(pctOf(Number(e.target.value)), !ZOOMS.includes(Math.round(pctOf(Number(e.target.value))))));
}
/** Dragging selects from where it began to the pointer; past either edge the view scrolls along. */
function dragTo() {
  const d = S.drag;
  const w = dataW();
  if (d.x > w) setStart(S.start + ((d.x - w) * msPerPx()) / 1000 / 8);
  if (d.x < 0) setStart(S.start + (d.x * msPerPx()) / 1000 / 8);
  const t = clampT(tOf(Math.min(Math.max(d.x, 0), w)));
  S.sel = d.keep ? norm(Math.min(d.keep.b, d.t0, t), Math.max(d.keep.e, d.t0, t)) : norm(d.t0, t);
  S.ann = null;
  if (performance.now() - d.last > 60) { d.last = performance.now(); S.c.currentTime = t; } // the video follows
}

// ---------- keyboard (ELAN's shortcuts; Cmd works for Ctrl on macOS) ----------
function keys() {
  addEventListener('keydown', (e) => {
    if (e.target.closest?.('input[type=text], input:not([type]), textarea, dialog')) return;
    const ctrl = e.ctrlKey || e.metaKey, sh = e.shiftKey, alt = e.altKey;
    const k = e.code;
    const run = (f) => { e.preventDefault(); f(); };
    if (k === 'Escape') return run(() => { closeMenus(); clearSel(); });
    if (k === 'Space' && sh && !ctrl) return run(playSelection);
    if (k === 'Space') return run(togglePlay); // ELAN: Ctrl+Space (on macOS that key switches input sources)
    if (alt && sh && k === 'KeyC') return run(clearSel);
    if (alt && !ctrl && k === 'KeyC') return run(clearSel);
    if (alt && !ctrl) {
      if (k === 'ArrowLeft') return run(() => stepAnnotation(-1));
      if (k === 'ArrowRight') return run(() => stepAnnotation(1));
      if (k === 'ArrowUp') return run(() => stepVertical(-1));
      if (k === 'ArrowDown') return run(() => stepVertical(1));
    }
    if (sh && !ctrl && !alt) {
      if (k === 'ArrowLeft') return run(() => seek(now() - 1, true));
      if (k === 'ArrowRight') return run(() => seek(now() + 1, true));
      if (k === 'KeyA') return run(centreSelection);
    }
    if (!ctrl) return;
    if (sh && k === 'ArrowLeft') return run(() => seek(now() - pixelS(), true));
    if (sh && k === 'ArrowRight') return run(() => seek(now() + pixelS(), true));
    if (k === 'ArrowLeft') return run(() => seek(now() - frameS(), true));
    if (k === 'ArrowRight') return run(() => seek(now() + frameS(), true));
    if (k === 'ArrowUp') return run(() => stepTier(-1));
    if (k === 'ArrowDown') return run(() => stepTier(1));
    if (k === 'PageUp') return run(() => scrollView(-1)); // browsers keep Ctrl+Page Up/Down for tabs
    if (k === 'PageDown') return run(() => scrollView(1));
    if (k === 'KeyB') return run(() => seek(0, true));
    if (k === 'KeyE') return run(() => seek(dur(), true));
    if (k === 'KeyO') return run(openDialog);
    if (sh && k === 'KeyZ') return run(() => { clearSel(); if (S.selMode) toggleSelMode(); });
    if (k === 'KeyK') return run(toggleSelMode);
    if (k === 'KeyL') return run(toggleLoop);
    if (k === 'Slash') return run(crosshairToSelection);
    if (k === 'KeyJ') return run(() => moveBoundary(sh ? 'e' : 'b', -pixelS()));
    if (k === 'KeyU') return run(() => moveBoundary(sh ? 'e' : 'b', pixelS()));
    if (k === 'Equal' || k === 'NumpadAdd') return run(() => zoomStep(-1));
    if (k === 'Minus' || k === 'NumpadSubtract') return run(() => zoomStep(1));
    if (k === 'Digit0' || k === 'Numpad0') return run(() => setZoom(100));
  });
}

// ---------- peaks: the recording's pyramid when the server has one (read in ranges), else from its bytes, in a
// worker, drawn while they grow, then cached in OPFS ----------
async function loadPeaks(el, doc) {
  const t0 = performance.now();
  try {
    S.peaks = await RemotePeakSource.open(`/api/v1/documents/${doc.id}/media/peaks/`, { Authorization: `Bearer ${S.client.token}` });
    S.peaksHow = 'pyramid'; S.peaksMs = Math.round(performance.now() - t0);
    return;
  } catch { /* no pyramid: compute below */ }
  const v = /[?&]v=(\d+)-/.exec(doc.mediaUrl)?.[1];
  const blob = await (await fetch(el.currentSrc || el.src)).blob();
  const file = new File([blob], `${doc.id}`, { lastModified: Number(v ?? 0) }); // the cache is keyed on name + date
  const cached = await LocalPeakSource.fromCache(file);
  if (cached) { S.peaks = cached; S.peaksHow = 'cache'; S.peaksMs = Math.round(performance.now() - t0); return; }
  await new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./peaks/sources/peaks-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = async ({ data: x }) => {
      if (x.type === 'start') { S.peaks = new LocalPeakSource(x.sampleRate, x.estimatedSamples); S.peaksHow = 'computing'; }
      else if (x.type === 'progress') S.peaks.append(x.added);
      else if (x.type === 'done') {
        S.peaks.finish(x.totalSamples);
        await S.peaks.saveToCache(file, x.dat).catch(() => {});
        worker.terminate();
        S.peaksHow = 'computed';
        S.peaksMs = Math.round(performance.now() - t0);
        resolve();
      } else if (x.type === 'error') reject(new Error(x.message));
    };
    worker.postMessage({ file });
  });
}

// ---------- drawing ----------
function fit(cv, h) {
  const dpr = devicePixelRatio || 1, w = cv.clientWidth;
  h ??= cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}
const SEL = '#cfe0fb', CROSS = '#e00000';
function band(g, h) { // selection and crosshair, shared by every viewer
  if (S.sel) { g.fillStyle = SEL; g.fillRect(xOf(S.sel.b), 0, Math.max(1, xOf(S.sel.e) - xOf(S.sel.b)), h); }
}
function crosshair(g, h) {
  const x = Math.round(xOf(now())) + 0.5;
  g.strokeStyle = CROSS;
  g.lineWidth = 1;
  g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
}

function drawWave() {
  const { g, w, h } = fit($('wave'));
  band(g, h);
  const src = S.peaks;
  if (src) {
    const dpr = devicePixelRatio || 1;
    const pxPerSec = 1000 / msPerPx();
    const level = chooseLevel(src.levels.map((l) => l.spp), src.sampleRate, pxPerSec * dpr);
    const L = src.levels[level];
    { // ask for the pairs on screen (a pyramid loads them in ranges; computed peaks have them all), a chunk around
      const { first } = pairsBetween(S.start, S.start, src.sampleRate, L.spp, L.pairs);
      const { last } = pairsBetween(S.start + w / pxPerSec, S.start + w / pxPerSec, src.sampleRate, L.spp, L.pairs);
      src.request?.(level, first - 8192, last + 8192);
    }
    const mid = h / 2;
    // scaled to the recording's typical loudness: level 0's median peak at 60 % of the lane, gain at most 16
    src.gain ??= (() => {
      const n = src.levels[0].pairs, peaks = [];
      for (let p = 0; p < n; p++) { const z = src.minMax(0, p, p); if (!z) return null; peaks.push(Math.max(-z.min, z.max)); }
      peaks.sort((a, b) => a - b);
      return Math.min(16, (0.6 * 127) / Math.max(1, peaks[Math.floor(0.5 * (n - 1))]));
    })();
    const k = src.gain ?? 1;
    g.fillStyle = '#2f5d8a';
    for (let px = 0; px < w * dpr; px++) {
      const t0 = S.start + px / dpr / pxPerSec, t1 = t0 + 1 / dpr / pxPerSec;
      if (t0 > src.durationSeconds) break;
      const { first, last } = pairsBetween(t0, t1, src.sampleRate, L.spp, L.pairs);
      const mm = src.minMax(level, first, last);
      if (!mm) continue;
      const top = Math.max(0, mid - ((mm.max * k) / 128) * mid), bot = Math.min(h, mid - ((mm.min * k) / 128) * mid);
      g.fillRect(px / dpr, top, 1 / dpr, Math.max(1 / dpr, bot - top));
    }
  }
  g.strokeStyle = '#ccc';
  g.beginPath(); g.moveTo(0, h / 2 + 0.5); g.lineTo(w, h / 2 + 0.5); g.stroke();
  crosshair(g, h);
}

const STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
function drawRuler() {
  $('ruler-row').classList.toggle('hidden', !S.ruler);
  if (!S.ruler) return;
  const { g, w, h } = fit($('ruler'));
  band(g, h);
  const step = STEPS.find((s) => (s * 1000) / msPerPx() >= 90) ?? 1200;
  const minor = step / 5;
  g.strokeStyle = '#666';
  g.fillStyle = '#333';
  g.font = '10px system-ui';
  g.beginPath();
  for (let t = Math.floor(S.start / minor) * minor; t <= S.start + span(); t += minor) {
    const x = Math.round(xOf(t)) + 0.5, major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    g.moveTo(x, h); g.lineTo(x, h - (major ? 9 : 4));
    if (major) g.fillText(formatTime(t).replace(/^00:/, ''), x + 2, 10);
  }
  g.stroke();
  crosshair(g, h);
}

function drawTiers() {
  const cv = $('tiers');
  const { g, w, h } = fit(cv, S.tiers.length * ROW_H);
  const sc = $('tiers-scroll');
  const y0 = Math.floor(sc.scrollTop / ROW_H), y1 = Math.ceil((sc.scrollTop + sc.clientHeight) / ROW_H);
  for (let i = y0; i < Math.min(S.tiers.length, y1 + 1); i++) {
    if (S.tiers[i] === S.tier) { g.fillStyle = '#fff3f3'; g.fillRect(0, i * ROW_H, w, ROW_H); }
  }
  band(g, h);
  g.font = '12px system-ui';
  const t0 = S.start, t1 = S.start + span();
  for (let i = y0; i < Math.min(S.tiers.length, y1 + 1); i++) {
    const tier = S.tiers[i], y = i * ROW_H, base = y + ROW_H - 4;
    const as = tier.annotations;
    let lo = 0, hi = as.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (as[m].e < t0) lo = m + 1; else hi = m; } // first ending at or after t0
    g.strokeStyle = tier.colour;
    for (let j = lo; j < as.length && as[j].b <= t1; j++) {
      const a = as[j], xa = xOf(a.b), xb = xOf(a.e);
      // ELAN's mark: a line under the annotation's interval with a tick at either boundary, the value above it
      g.lineWidth = S.bold && a === S.ann ? 3 : 1;
      g.beginPath();
      g.moveTo(xa + 0.5, y + 4); g.lineTo(xa + 0.5, base + 0.5); g.lineTo(xb - 0.5, base + 0.5); g.lineTo(xb - 0.5, y + 4);
      g.stroke();
      const xt = Math.max(xa, 0) + 3, room = xb - xt - 3; // the value starts where the annotation comes into view
      if (room > 3) {
        g.fillStyle = '#111';
        g.save(); g.beginPath(); g.rect(xt, y, room, ROW_H); g.clip();
        g.fillText(a.value, xt, base - 3);
        g.restore();
        if (g.measureText(a.value).width > room) { g.fillStyle = '#999'; g.fillRect(xb - 6, base - 5, 4, 4); } // truncated
      }
      if (a === S.ann) { g.lineWidth = 2; g.strokeStyle = '#00207a'; g.strokeRect(xa + 1, y + 1, xb - xa - 2, ROW_H - 2); g.strokeStyle = tier.colour; }
    }
    g.lineWidth = 1;
    g.strokeStyle = '#eee';
    g.beginPath(); g.moveTo(0, y + ROW_H - 0.5); g.lineTo(w, y + ROW_H - 0.5); g.stroke();
  }
  crosshair(g, h);
}

function frame() {
  const c = S.c, t = now();
  if (!c.paused && !S.drag) {
    if (S.ticker) setStart(t - span() / 2);
    else if (t > S.start + span() || t < S.start) setStart(t); // page mode: the crosshair restarts from the left
    if (S.selMode && S.anchor != null) S.sel = norm(S.anchor, t); // playing in Selection Mode selects
  }
  if (S.drag?.moved && (S.drag.x > dataW() || S.drag.x < 0)) dragTo();
  drawWave();
  drawRuler();
  drawTiers();
  const tc = $('tc');
  if (tc) tc.textContent = formatTime(t, S.tc);
  $('selinfo').textContent = S.sel
    ? `Selection: ${formatTime(S.sel.b, S.tc)} – ${formatTime(S.sel.e, S.tc)}  (${formatTime(S.sel.e - S.sel.b, S.tc === 'ms' ? 'ms' : 'hms')})`
    : 'Selection: none';
  $('zoom-label').textContent = S.customZoom ? `${Math.round(S.zoom)}%*` : `${S.zoom}%`;
  if (document.activeElement !== $('zoom-slider')) $('zoom-slider').value = sliderOf(S.zoom);
  if (document.activeElement !== $('hscroll')) $('hscroll').value = Math.round((S.start / Math.max(1e-9, dur() - span())) * 1000);
  $('status').textContent = `${S.doc.name} · ${S.tiers.length} tiers · ${msPerPx().toFixed(1)} ms/pixel · active tier: ${S.tier?.name ?? 'none'}` +
    ` · waveform ${S.peaksHow || 'loading'}${S.peaksMs ? ` (${S.peaksMs} ms)` : ''}`;
  requestAnimationFrame(frame);
}
