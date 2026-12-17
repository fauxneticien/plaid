// Time code formats of ELAN's media controls: hh:mm:ss.mmm, PAL (25 frames/s), NTSC drop frame (29.97 frames/s,
// frame numbers 0 and 1 skipped each minute except every tenth), milliseconds.
export const FORMATS = { hms: 'hh:mm:ss.ms', pal: 'PAL (hh:mm:ss:ff)', ntsc: 'NTSC drop frame (hh:mm:ss;ff)', ms: 'milliseconds' };
const pad = (n, w = 2) => String(n).padStart(w, '0');

export function formatTime(t, f = 'hms') {
  t = Math.max(0, t);
  if (f === 'ms') return String(Math.round(t * 1000));
  if (f === 'pal') {
    const fr = Math.floor(t * 25 + 1e-6);
    return `${pad(Math.floor(fr / 90000))}:${pad(Math.floor(fr / 1500) % 60)}:${pad(Math.floor(fr / 25) % 60)}:${pad(fr % 25)}`;
  }
  if (f === 'ntsc') {
    let fr = Math.floor((t * 30000) / 1001 + 1e-6);
    const d = Math.floor(fr / 17982), m = fr % 17982;
    fr += 18 * d + (m < 2 ? 0 : 2 * Math.floor((m - 2) / 1798));
    return `${pad(Math.floor(fr / 108000))}:${pad(Math.floor(fr / 1800) % 60)}:${pad(Math.floor(fr / 30) % 60)};${pad(fr % 30)}`;
  }
  const ms = Math.round(t * 1000);
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

/** A typed time in seconds: [[hh:]mm:]ss[.mmm], or whole milliseconds in the msec format. Null if unreadable. */
export function parseTime(s, f = 'hms') {
  s = s.trim();
  if (f === 'ms' && /^\d+$/.test(s)) return Number(s) / 1000;
  const m = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(s);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]) : null;
}
