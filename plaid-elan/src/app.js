// plaid-elan: one Plaid document as ELAN shows it. Per speaker, rows of utterances, words, morphs and glosses on a
// timeline under the recording's waveform, the interlinear text of what is playing below, and one transport.
// Everything comes through plaid-client-js, so the page runs on a real core or on the browser backend alike.
//   #/doc/<document id>   which document (else the first one)
//
// It reads Plaid IGT's layer layout, finding layers by their roles (config.plaid.role):
//   time-alignment tokens  the utterances: metadata speaker, timeBegin, timeEnd (seconds)
//   word tokens            the words inside them
//   morpheme tokens        the morphs inside the words: metadata form; the morpheme layer's span layer "gl" glosses
//   sentence tokens        span layers "tx" and "ft": the utterance's transcription line and free translation
// Words and morphs have no times of their own: they share their parent's time by characters, and are drawn violet.
import { PlaidClient } from '@larc-iu/plaid-client';
import { CompositeRecording } from './media/composite.js';
import { LocalPeakSource } from './peaks/sources/local-source.ts';
import { chooseLevel, pairsBetween } from './peaks/core/levels.ts';

const $ = (id) => document.getElementById(id);
const env = import.meta.env;
const state = { client: null, doc: null, composite: null, model: null, peaks: null, peaksHow: '', peaksMs: 0 };
window.plaidElan = state;
state.ready = start().catch((e) => { $('error').textContent = String(e?.stack ?? e); throw e; });

async function start() {
  // ILLUSION: signs in as the browser backend's local account; a page for a real core needs a sign-in form.
  const client = await PlaidClient.login(location.origin, env.VITE_PLAID_LOCAL_EMAIL ?? 'pin@example.com',
    env.VITE_PLAID_LOCAL_PASSWORD ?? 'pin-test-password');
  state.client = client;
  const docs = [];
  for (const p of await client.projects.list()) {
    for (const d of await client.projects.listDocuments(p.id)) docs.push({ ...d, projectName: p.name });
  }
  if (!docs.length) throw new Error('No documents yet: import one in Plaid IGT first.');
  const wanted = /^#\/doc\/(.+)$/.exec(location.hash)?.[1];
  const current = docs.find((d) => d.id === wanted) ?? docs[0];
  for (const d of docs) $('doc').add(new Option(`${d.projectName} / ${d.name}`, d.id, false, d.id === current.id));
  $('doc').addEventListener('change', () => { location.hash = `#/doc/${$('doc').value}`; location.reload(); });

  const doc = await client.documents.get(current.id, true);
  state.doc = doc;
  document.title = `${doc.name} · Plaid ELAN`;
  state.model = model(doc);
  if (!doc.mediaUrl) throw new Error('This document has no recording.');
  const link = await client.documents.mediaLink(doc.id);
  const el = new Audio();
  el.preload = 'auto';
  el.src = link.url;
  const composite = new CompositeRecording({ master: el, followers: [] });
  state.composite = composite;
  wire(composite);
  await new Promise((r) => (el.readyState >= 1 ? r() : el.addEventListener('loadedmetadata', r, { once: true })));
  $('play').disabled = false;
  draw();
  state.peaksReady = loadPeaks(el, doc);
  return true;
}

// ---------- the model: utterances with their words and morphs, and the rows drawn for them ----------
const role = (layer) => layer.config?.plaid?.role;
const spansOf = (layer, name) => new Map((layer?.spanLayers ?? []).find((s) => s.name === name)?.spans
  .map((s) => [s.tokens[0], s.value]) ?? []);

/** Tokens of a nested layer grouped under the parent token whose text range holds them, in order. */
function under(parents, children) {
  const kids = [...children].sort((a, b) => a.begin - b.begin);
  const out = new Map(parents.map((p) => [p.id, []]));
  const ps = [...parents].sort((a, b) => a.begin - b.begin);
  let j = 0;
  for (const k of kids) {
    while (j < ps.length && ps[j].end < k.end) j++;
    if (j < ps.length && ps[j].begin <= k.begin) out.get(ps[j].id).push(k);
  }
  return out;
}

function model(doc) {
  const tl = doc.textLayers.find((t) => t.text && t.tokenLayers.some((k) => role(k) === 'time-alignment'));
  if (!tl) throw new Error('This document has no time-aligned text.');
  const by = (r) => tl.tokenLayers.find((k) => role(k) === r);
  const U = by('time-alignment'), W = by('word'), M = by('morpheme'), S = by('sentence');
  const cps = Array.from(tl.text.body); // token offsets count code points
  const txt = (t) => cps.slice(t.begin, t.end).join('');
  const wordsOf = under(U.tokens, W?.tokens ?? []);
  const morphsOf = under(W?.tokens ?? [], M?.tokens ?? []);
  const gloss = spansOf(M, 'gl');
  const sentenceOf = under(S?.tokens ?? [], U.tokens);
  const sentence = new Map();
  for (const [sid, us] of sentenceOf) for (const u of us) sentence.set(u.id, sid);
  const tx = spansOf(S, 'tx'), ft = spansOf(S, 'ft');
  const share = (x0, x1, b, e, t) => (x1 === x0 ? [b, e]
    : [b + ((t.begin - x0) / (x1 - x0)) * (e - b), b + ((t.end - x0) / (x1 - x0)) * (e - b)]);
  const utts = U.tokens.filter((u) => u.metadata?.timeBegin != null).map((u) => {
    const ub = u.metadata.timeBegin, ue = u.metadata.timeEnd;
    const words = (wordsOf.get(u.id) ?? []).map((w) => {
      const [wb, we] = share(u.begin, u.end, ub, ue, w);
      const morphs = (morphsOf.get(w.id) ?? []).map((m) => {
        const [mb, me] = share(w.begin, w.end, wb, we, m);
        return { b: mb, e: me, form: m.metadata?.form ?? txt(m), gloss: gloss.get(m.id) ?? '' };
      });
      return { b: wb, e: we, text: txt(w), morphs };
    });
    const sid = sentence.get(u.id);
    return { id: u.id, speaker: u.metadata.speaker ?? '?', b: ub, e: ue, text: txt(u), tx: tx.get(sid), ft: ft.get(sid), words };
  });
  const speakers = [...new Set(utts.map((u) => u.speaker))];
  const rows = [{ label: 'recording', wave: true }];
  for (const s of speakers) {
    const us = utts.filter((u) => u.speaker === s);
    const ws = us.flatMap((u) => u.words);
    const ms = ws.flatMap((w) => w.morphs);
    rows.push({ label: `${s} utterance`, items: us.map((u) => [u.b, u.e, u.text]) });
    rows.push({ label: `${s} word`, items: ws.map((w) => [w.b, w.e, w.text, true]) });
    rows.push({ label: `${s} morph`, items: ms.map((m) => [m.b, m.e, m.form, true]) });
    rows.push({ label: `${s} gloss`, items: ms.map((m) => [m.b, m.e, m.gloss, true]) });
  }
  return { utts, rows };
}

// ---------- peaks: from the recording's bytes, in a worker, drawn while they grow, then cached in OPFS ----------
async function loadPeaks(el, doc) {
  const t0 = performance.now();
  const v = /[?&]v=(\d+)-/.exec(doc.mediaUrl)?.[1];
  // the recording as a File (named and dated by the stored file's version, which is what the cache is keyed on)
  const blob = await (await fetch(el.currentSrc || el.src)).blob();
  const file = new File([blob], `${doc.id}`, { lastModified: Number(v ?? 0) });
  const cached = await LocalPeakSource.fromCache(file);
  if (cached) {
    state.peaks = cached;
    state.peaksHow = 'cache';
    state.peaksMs = Math.round(performance.now() - t0);
    return;
  }
  await new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./peaks/sources/peaks-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = async ({ data: x }) => {
      if (x.type === 'start') { state.peaks = new LocalPeakSource(x.sampleRate, x.estimatedSamples); state.peaksHow = 'computing'; }
      else if (x.type === 'progress') state.peaks.append(x.added);
      else if (x.type === 'done') {
        state.peaks.finish(x.totalSamples);
        await state.peaks.saveToCache(file, x.dat).catch(() => {});
        worker.terminate();
        state.peaksHow = 'computed';
        state.peaksMs = Math.round(performance.now() - t0);
        resolve();
      } else if (x.type === 'error') reject(new Error(x.message));
    };
    worker.postMessage({ file });
  });
}

// ---------- transport ----------
const WINDOW = 20;
const LABEL_W = 110;
const view = () => ({ start: Math.max(0, (state.composite?.currentTime ?? 0) - WINDOW / 2) });
const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(3).padStart(6, '0')}`;

function wire(c) {
  $('play').addEventListener('click', () => (c.paused ? c.play() : c.pause()));
  c.addEventListener('play', () => { $('play').textContent = 'Pause'; });
  c.addEventListener('pause', () => { $('play').textContent = 'Play'; });
  $('rate').addEventListener('change', () => { c.playbackRate = Number($('rate').value); });
  document.addEventListener('keydown', (e) => { // space: play/pause, except in text fields
    if (e.code !== 'Space' || e.target.matches('input[type=text], textarea, select')) return;
    e.preventDefault();
    e.target.blur?.();
    c.paused ? c.play() : c.pause();
  });
  $('timeline').addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (e.clientX - r.left < LABEL_W) return;
    c.currentTime = Math.max(0, view().start + ((e.clientX - r.left - LABEL_W) / (r.width - LABEL_W)) * WINDOW);
  });
}

// ---------- drawing ----------
const ROW_H = 20, WAVE_H = 48;

function drawWave(g, src, x0, x1, y, h, start) {
  const dpr = devicePixelRatio || 1;
  const pxPerSec = (x1 - x0) / WINDOW;
  const level = chooseLevel(src.levels.map((l) => l.spp), src.sampleRate, pxPerSec * dpr);
  const L = src.levels[level];
  const all = pairsBetween(start, start + WINDOW, src.sampleRate, L.spp, L.pairs);
  src.request?.(level, all.first, all.last);
  g.fillStyle = '#5b7fa6';
  const mid = y + h / 2;
  // scaled to the recording's typical loudness: the median of level 0's pairs drawn at 60 % of the lane, gain at
  // most 16, louder parts clipped (quiet field recordings otherwise draw flat)
  src.gain ??= (() => {
    const n = src.levels[0].pairs, peaks = [];
    for (let p = 0; p < n; p++) { const z = src.minMax(0, p, p); if (!z) return null; peaks.push(Math.max(-z.min, z.max)); }
    peaks.sort((a, b) => a - b);
    return Math.min(16, (0.6 * 127) / Math.max(1, peaks[Math.floor(0.5 * (n - 1))]));
  })();
  const k = src.gain ?? 1;
  for (let px = 0; px < (x1 - x0) * dpr; px++) {
    const t0 = start + px / dpr / pxPerSec, t1 = start + (px + 1) / dpr / pxPerSec;
    if (t0 > src.durationSeconds) break;
    const { first, last } = pairsBetween(t0, t1, src.sampleRate, L.spp, L.pairs);
    const mm = src.minMax(level, first, last);
    if (!mm) continue;
    const top = mid - ((mm.max * k) / 128) * (h / 2), bot = mid - ((mm.min * k) / 128) * (h / 2);
    const t = Math.max(y, top), bt = Math.min(y + h, bot);
    g.fillRect(x0 + px / dpr, t, 1 / dpr, Math.max(1 / dpr, bt - t));
  }
}

function draw() {
  const c = state.composite;
  const cv = $('timeline');
  const M = state.model;
  const dpr = devicePixelRatio || 1;
  const h = M.rows.reduce((s, r) => s + (r.wave ? WAVE_H : ROW_H), 4);
  if (cv.style.height !== `${h}px`) cv.style.height = `${h}px`;
  const w = cv.clientWidth;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const { start } = view();
  const x = (t) => LABEL_W + ((t - start) / WINDOW) * (w - LABEL_W);
  g.font = '11px system-ui';
  let y = 2;
  for (const row of M.rows) {
    const rh = row.wave ? WAVE_H : ROW_H;
    g.fillStyle = '#555';
    g.fillText(row.label, 4, y + Math.min(rh, ROW_H) * 0.65);
    if (row.wave) {
      if (state.peaks) drawWave(g, state.peaks, LABEL_W, w, y, rh, start);
    } else {
      for (const [b, e, v, derived] of row.items) {
        if (e < start || b > start + WINDOW) continue;
        const x0 = Math.max(LABEL_W, x(b)), x1 = x(e);
        g.fillStyle = derived ? '#f1ecf8' : '#e3ecf7'; // violet: times shared out by characters, not from the data
        g.fillRect(x0, y + 1, Math.max(1, x1 - x0 - 1), rh - 2);
        g.fillStyle = '#123';
        g.save(); g.beginPath(); g.rect(x0, y, x1 - x0 - 2, rh); g.clip();
        g.fillText(v, x0 + 2, y + rh * 0.68);
        g.restore();
      }
    }
    g.strokeStyle = '#eee';
    g.beginPath(); g.moveTo(0, y + rh); g.lineTo(w, y + rh); g.stroke();
    y += rh;
  }
  g.strokeStyle = '#c00';
  g.beginPath(); g.moveTo(x(c.currentTime), 0); g.lineTo(x(c.currentTime), h); g.stroke();
  $('clock').textContent = fmt(c.currentTime);
  interlinear(c.currentTime);
  $('status').textContent = `${M.utts.length} utterances · peaks ${state.peaksHow || 'loading'}${state.peaksMs ? ` ${state.peaksMs} ms` : ''}`;
  requestAnimationFrame(draw);
}

// ---------- interlinear: the utterances under the playhead, word by word, morphs over glosses ----------
let shown = null;
function interlinear(t) {
  const now = state.model.utts.filter((u) => u.b <= t && t < u.e);
  const key = now.map((u) => u.id).join();
  if (key === shown) return;
  shown = key;
  const esc = (s) => String(s ?? '').replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);
  $('igt').innerHTML = now.map((u) => `<div class="utt"><div class="who">${esc(u.speaker)} · ${fmt(u.b)}–${fmt(u.e)}</div>` +
    (u.tx ? `<div class="tx">${esc(u.tx)}</div>` : '') +
    `<div class="words">${u.words.map((w) => `<div class="word"><div class="w">${esc(w.text)}</div>` +
      `<div class="ms">${w.morphs.map((m) => `<div class="m"><div>${esc(m.form)}</div><div class="gl">${esc(m.gloss)}</div></div>`).join('')}</div></div>`).join('')}</div>` +
    (u.ft ? `<div class="ft">‘${esc(u.ft)}’</div>` : '') + '</div>').join('');
}
