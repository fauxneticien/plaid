// A Plaid document's layers as ELAN tiers. Plaid IGT keeps one set of layers for all speakers; ELAN keeps one tier
// tree per participant. So per speaker (the time-alignment tokens' metadata `speaker`), this builds:
//   ref@S        independent (stereotype None): the time-alignment tokens, valued by the sentence layer's span
//                layer "ref" when there is one (else the token's text)
//   <span>@S     Symbolic Association of ref: the sentence layer's other span layers (ft, tx, …)
//   <words>@S    the word tokens inside each utterance: Included In when every one of them carries its own times
//                (metadata timeBegin/timeEnd, which the fork's ELAN import keeps), else Symbolic Subdivision
//   <morphs>@S   Symbolic Subdivision of words: the morpheme tokens inside each word (value: metadata `form`)
//   <span>@S     Symbolic Association of morphs: the morpheme layer's span layers (gl, ps, …)
// Annotations without times of their own are placed as ELAN places Symbolic Subdivisions: the parent's interval
// divided into equal parts, in order. Morphs never have times in Plaid.
const COLOURS = ['#0b5394', '#b45f06', '#38761d', '#741b47', '#134f5c', '#7f6000'];
const role = (layer) => layer?.config?.plaid?.role;

/** Tokens of a nested layer grouped under the parent token whose text range holds them, in text order. */
export function under(parents, children) {
  const kids = [...children].sort((a, b) => a.begin - b.begin || a.end - b.end);
  const ps = [...parents].sort((a, b) => a.begin - b.begin);
  const out = new Map(ps.map((p) => [p.id, []]));
  let j = 0;
  for (const k of kids) {
    while (j < ps.length && ps[j].end < k.end) j++;
    if (j < ps.length && ps[j].begin <= k.begin) out.get(ps[j].id).push(k);
  }
  return out;
}

export function tiersOf(doc) {
  const tl = doc.textLayers.find((t) => t.text && t.tokenLayers.some((k) => role(k) === 'time-alignment'));
  if (!tl) throw new Error('This document has no time-aligned text.');
  const by = (r) => tl.tokenLayers.find((k) => role(k) === r);
  const U = by('time-alignment'), S = by('sentence'), W = by('word'), M = by('morpheme');
  const cps = Array.from(tl.text.body); // token offsets count code points
  const txt = (t) => cps.slice(t.begin, t.end).join('');
  const utts = U.tokens.filter((u) => u.metadata?.timeBegin != null && u.metadata?.timeEnd != null)
    .sort((a, b) => a.metadata.timeBegin - b.metadata.timeBegin);
  const sentenceOf = new Map();
  for (const [sid, us] of under(S?.tokens ?? [], utts)) for (const u of us) sentenceOf.set(u.id, sid);
  const wordsOf = under(utts, W?.tokens ?? []);
  const morphsOf = under(W?.tokens ?? [], M?.tokens ?? []);
  const valued = (layer) => (layer?.spanLayers ?? []).filter((s) => !s.config?.igt?.sentenceLinks)
    .map((s) => ({ name: s.name, values: new Map(s.spans.map((x) => [x.tokens[0], x.value])) }));
  const sSpans = valued(S), mSpans = valued(M);
  const refSpans = sSpans.find((s) => s.name === 'ref');
  const speakerOf = (u) => String(u.metadata.speaker ?? '?');

  const tiers = [];
  for (const [i, sp] of [...new Set(utts.map(speakerOf))].entries()) {
    const tier = (name, parent, stereotype) => {
      const t = { name: `${name}@${sp}`, participant: sp, parent, stereotype, annotations: [],
        colour: parent ? parent.colour : COLOURS[i % COLOURS.length] };
      tiers.push(t);
      return t;
    };
    const add = (t, a) => { if (!t) return null; a.tier = t; t.annotations.push(a); return a; };
    const top = tier(refSpans ? 'ref' : U.name, null, 'None');
    const assocS = sSpans.filter((s) => s !== refSpans).map((s) => [s, tier(s.name, top, 'Symbolic Association')]);
    const mine = utts.filter((x) => speakerOf(x) === sp);
    const timed = (w) => w.metadata?.timeBegin != null && w.metadata?.timeEnd != null;
    const allTimed = mine.every((u) => (wordsOf.get(u.id) ?? []).every(timed)) && mine.some((u) => wordsOf.get(u.id)?.length);
    const wd = W ? tier(W.name, top, allTimed ? 'Included In' : 'Symbolic Subdivision') : null;
    const mb = M && wd ? tier(M.name, wd, 'Symbolic Subdivision') : null;
    const assocM = mb ? mSpans.map((s) => [s, tier(s.name, mb, 'Symbolic Association')]) : [];
    for (const u of mine) {
      const b = u.metadata.timeBegin, e = u.metadata.timeEnd, sid = sentenceOf.get(u.id);
      const ua = add(top, { id: u.id, b, e, value: refSpans ? (refSpans.values.get(sid) ?? '') : txt(u) });
      for (const [s, t] of assocS) {
        const v = s.values.get(sid);
        if (v != null) add(t, { id: `${t.name}:${u.id}`, b, e, value: String(v), parent: ua });
      }
      const ws = wordsOf.get(u.id) ?? [];
      ws.forEach((w, k) => {
        const [wb, we] = timed(w) ? [w.metadata.timeBegin, w.metadata.timeEnd]
          : [b + ((e - b) * k) / ws.length, b + ((e - b) * (k + 1)) / ws.length];
        const wa = add(wd, { id: w.id, b: wb, e: we, value: txt(w), parent: ua });
        const ms = morphsOf.get(w.id) ?? [];
        ms.forEach((m, n) => {
          const mbb = wb + ((we - wb) * n) / ms.length, mbe = wb + ((we - wb) * (n + 1)) / ms.length;
          const ma = add(mb, { id: m.id, b: mbb, e: mbe, value: String(m.metadata?.form ?? txt(m)), parent: wa });
          for (const [s, t] of assocM) {
            const v = s.values.get(m.id);
            if (v != null) add(t, { id: `${t.name}:${m.id}`, b: mbb, e: mbe, value: String(v), parent: ma });
          }
        });
      });
    }
  }
  for (const t of tiers) t.annotations.sort((a, b) => a.b - b.b);
  return tiers;
}

/** The annotation of a tier at time t (begin inclusive, end exclusive), or null. */
export function annotationAt(tier, t) {
  const as = tier.annotations;
  let lo = 0, hi = as.length - 1, hit = null;
  while (lo <= hi) { // last annotation beginning at or before t
    const mid = (lo + hi) >> 1;
    if (as[mid].b <= t) { hit = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return hit != null && t < as[hit].e ? as[hit] : null;
}
