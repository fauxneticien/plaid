/**
 * peaks.ts: how a waveform's (min, max) pairs are computed. The reference: plain loops, nothing clever.
 *
 * These rules reproduce BBC audiowaveform 1.10.2 (`-b 8`, channels combined) byte for byte, so peaks computed in
 * the browser and peaks made on the server with audiowaveform are the same numbers. Checked on a 27-minute WAV,
 * mono and stereo (test/core.test.mjs).
 *
 * ```text
 *   1. Combine the channels: add the 16-bit values and divide by the number of channels, dropping the fraction
 *      (rounding toward zero, as C's integer division does).
 *   2. For each run of `spp` samples, take the smallest and the largest value. The last run may be shorter.
 *   3. Scale to 8 bits: divide by 256, again rounding toward zero. -32768..32767 becomes -128..127.
 * ```
 *
 * @module
 */

/** Step 1: one channel from several. Each input is one channel's samples; all have the same length. */
export function mixToMono(channels: readonly Int16Array[]): Int16Array {
  if (channels.length === 1) return channels[0];
  const length = channels[0].length;
  const mono = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i];
    mono[i] = Math.trunc(sum / channels.length);
  }
  return mono;
}

/** Step 3: a 16-bit value as an 8-bit one. */
export function toEightBits(value: number): number {
  const eightBits = Math.trunc(value / 256);
  return eightBits === 0 ? 0 : eightBits;  // Math.trunc(-1 / 256) is -0 in JavaScript; return a plain 0
}

/**
 * Steps 2 and 3: the pairs for one level. Returns [min0, max0, min1, max1, …], one pair per `spp` samples.
 */
export function computePairs(mono: Int16Array, spp: number): Int8Array {
  const pairCount = Math.ceil(mono.length / spp);
  const pairs = new Int8Array(2 * pairCount);
  for (let p = 0; p < pairCount; p++) {
    const start = p * spp;
    const end = Math.min(start + spp, mono.length);
    let min = mono[start];
    let max = mono[start];
    for (let i = start + 1; i < end; i++) {
      if (mono[i] < min) min = mono[i];
      if (mono[i] > max) max = mono[i];
    }
    pairs[2 * p] = toEightBits(min);
    pairs[2 * p + 1] = toEightBits(max);
  }
  return pairs;
}
