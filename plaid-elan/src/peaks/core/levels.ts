/**
 * levels.ts: the zoom levels, and the arithmetic between samples, seconds and pairs.
 *
 * There are LEVEL_COUNT levels. The finest has FINEST_SPP samples per pair; each coarser one has twice as many,
 * so it has half as many pairs. Levels are numbered coarsest first, as in index.json and level-<n>.dat:
 *
 * ```text
 *   level 0 (coarsest): 120 × 2^9 = 61,440 samples per pair   (13 h at 44.1 kHz ≈ 35,000 pairs: the overview)
 *   level 9 (finest):   120 samples per pair                    (≈ 367 pairs per second at 44.1 kHz)
 * ```
 *
 * The same numbers serve any sample rate; only pairs per second change.
 *
 * @module
 */

export const LEVEL_COUNT = 10;
export const FINEST_SPP = 120;

/** Samples per pair of a level (0 = coarsest). */
export function samplesPerPair(level: number): number {
  return FINEST_SPP * 2 ** (LEVEL_COUNT - 1 - level);
}

/** How many pairs a level has for a recording of `totalSamples` samples. The last pair may cover fewer samples. */
export function pairCount(totalSamples: number, spp: number): number {
  return Math.ceil(totalSamples / spp);
}

/**
 * A coarser level from a finer one: each coarser pair is the min of two finer minima and the max of two finer
 * maxima. Exact, because 2 × spp(finer) = spp(coarser) and both start at sample 0. An odd last pair stands alone.
 */
export function halve(finer: Int8Array): Int8Array {
  const finerPairs = finer.length / 2;
  const coarser = new Int8Array(2 * Math.ceil(finerPairs / 2));
  for (let p = 0; 2 * p < finerPairs; p++) {
    const a = 2 * p;
    const b = a + 1;
    let min = finer[2 * a];
    let max = finer[2 * a + 1];
    if (b < finerPairs) {
      min = Math.min(min, finer[2 * b]);
      max = Math.max(max, finer[2 * b + 1]);
    }
    coarser[2 * p] = min;
    coarser[2 * p + 1] = max;
  }
  return coarser;
}

/** All levels from the finest one, coarsest first. */
export function allLevels(finest: Int8Array): Int8Array[] {
  const levels = [finest];
  while (levels.length < LEVEL_COUNT) levels.unshift(halve(levels[0]));
  return levels;
}

/** The pairs of a level that overlap seconds t0..t1, clamped to the level. */
export function pairsBetween(t0: number, t1: number, sampleRate: number, spp: number, pairs: number) {
  const first = Math.max(0, Math.floor((t0 * sampleRate) / spp));
  const last = Math.min(pairs - 1, Math.max(first, Math.ceil((t1 * sampleRate) / spp) - 1));
  return { first, last };
}

/**
 * Which level to draw: the coarsest that still has at least one pair per device pixel (so nothing is lost), or
 * the finest if even that isn't enough. Device pixels, not CSS pixels: a 2× screen needs twice the detail.
 */
export function chooseLevel(levelSpps: readonly number[], sampleRate: number, devicePxPerSec: number): number {
  const samplesPerPixel = sampleRate / devicePxPerSec;
  for (let level = 0; level < levelSpps.length; level++) {
    if (levelSpps[level] <= samplesPerPixel) return level;
  }
  return levelSpps.length - 1;
}
