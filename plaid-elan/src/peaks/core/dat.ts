/**
 * dat.ts: audiowaveform's binary .dat format, the file format of one level.
 *
 * A small header, then the pairs as signed bytes: min, max, min, max, … Little-endian.
 *
 * ```text
 *   offset  size  field
 *   0       4     version: 1 (one channel) or 2 (adds a channel count)
 *   4       4     flags: bit 0 set = 8-bit values (always, here)
 *   8       4     sample rate of the audio
 *   12      4     samples per pair
 *   16      4     number of pairs
 *   20      4     number of channels (version 2 only)
 * ```
 *
 * So pair i of a one-channel 8-bit file is at byte headerBytes + 2 × i: any stretch of time is one byte range.
 * Written as version 1, which is what audiowaveform writes for one channel, so local and remote files are identical.
 *
 * @module
 */

export interface DatHeader {
  version: number;
  sampleRate: number;
  spp: number;
  pairs: number;
  channels: number;
  headerBytes: number;
}

export function readDatHeader(bytes: Uint8Array): DatHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 24));
  const version = view.getInt32(0, true);
  const eightBit = (view.getUint32(4, true) & 1) === 1;
  if ((version !== 1 && version !== 2) || !eightBit) {
    throw new Error(`not an 8-bit audiowaveform .dat file (version ${version})`);
  }
  return {
    version,
    sampleRate: view.getInt32(8, true),
    spp: view.getInt32(12, true),
    pairs: view.getUint32(16, true),
    channels: version === 2 ? view.getInt32(20, true) : 1,
    headerBytes: version === 2 ? 24 : 20,
  };
}

/**
 * The bytes holding pairs first..last of a one-channel 8-bit file, as an HTTP Range asks for them: both ends
 * included. Pair i is the two bytes at headerBytes + 2 × i.
 */
export function pairByteRange(headerBytes: number, first: number, last: number): { start: number; end: number } {
  return { start: headerBytes + 2 * first, end: headerBytes + 2 * last + 1 };
}

/** A one-channel, 8-bit, version 1 .dat file. */
export function writeDat(sampleRate: number, spp: number, pairs: Int8Array): Uint8Array {
  const file = new Uint8Array(20 + pairs.length);
  const view = new DataView(file.buffer);
  view.setInt32(0, 1, true);
  view.setUint32(4, 1, true);
  view.setInt32(8, sampleRate, true);
  view.setInt32(12, spp, true);
  view.setUint32(16, pairs.length / 2, true);
  file.set(new Uint8Array(pairs.buffer, pairs.byteOffset, pairs.length), 20);
  return file;
}
