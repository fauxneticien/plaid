/**
 * plaid.media.duration: a recording's length in seconds, from its header.
 *
 * Counterpart: plaid-core/src/main/plaid/media/duration.clj, which reads WAV, MP3, MP4/M4A, FLAC and others.
 * ILLUSION: only WAV is read here; any other format answers null (unknown length), as the core does for formats it
 * can't read.
 */
export async function seconds(file: Blob, extension: string): Promise<number | null> {
  if (extension !== 'wav') return null;
  const head = new DataView(await file.slice(0, 1 << 16).arrayBuffer());
  const tag = (at: number) => String.fromCharCode(...new Uint8Array(head.buffer, at, 4));
  if (head.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let byteRate: number | null = null;
  for (let at = 12; at + 8 <= head.byteLength;) {
    const id = tag(at);
    const size = head.getUint32(at + 4, true);
    if (id === 'fmt ' && at + 16 <= head.byteLength) byteRate = head.getUint32(at + 16, true);
    if (id === 'data') {
      if (!byteRate) return null;
      // A data chunk that claims more than the file holds (a recording cut short) is measured by the file.
      const bytes = Math.min(size, file.size - (at + 8));
      return bytes / byteRate;
    }
    at += 8 + size + (size % 2);
  }
  return null;
}
