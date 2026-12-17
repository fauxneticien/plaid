/**
 * peak-accumulator.ts: the fast path for building levels from decoded audio, one chunk at a time.
 *
 * It computes exactly what core/peaks.ts (computePairs) and core/levels.ts (halve, allLevels) define, but:
 * ```text
 *   - in one pass, as chunks of any length arrive (no need to hold the whole recording, or align chunks);
 *   - for all levels at once: each finished pair of a level is folded straight into the next coarser one;
 *   - into growable typed arrays that the viewer can read while decoding continues.
 * ```
 * test/core.test.mjs checks that the result is identical to the reference on random and real audio.
 *
 * @module
 */

import { FINEST_SPP, LEVEL_COUNT } from "../core/levels.js";
import { toEightBits } from "../core/peaks.js";

/** One level being built: finished pairs plus the pair in progress. */
export interface Growing {
  data: Int8Array;
  /** finished pairs */
  pairs: number;
  /** the pair being built: min/max so far, and how many finer units went into it */
  min: number;
  max: number;
  count: number;
}

export class PeakAccumulator {
  /** finest first: levels[0] has FINEST_SPP samples per pair, levels[k] twice as many as levels[k - 1] */
  readonly levels: Growing[] = [];
  totalSamples = 0;

  constructor(expectedSamples: number) {
    for (let k = 0; k < LEVEL_COUNT; k++) {
      const expectedPairs = Math.ceil(expectedSamples / (FINEST_SPP * 2 ** k)) + 2;
      this.levels.push({ data: new Int8Array(2 * expectedPairs), pairs: 0, min: 127, max: -128, count: 0 });
    }
  }

  /** Add mono 16-bit samples. */
  push(mono: Int16Array): void {
    const finest = this.levels[0];
    let min = finest.count === 0 ? 32767 : finest.min;
    let max = finest.count === 0 ? -32768 : finest.max;
    let count = finest.count;
    for (let i = 0; i < mono.length; i++) {
      const v = mono[i];
      if (v < min) min = v;
      if (v > max) max = v;
      if (++count === FINEST_SPP) {
        this.finishPair(0, toEightBits(min), toEightBits(max));
        min = 32767;
        max = -32768;
        count = 0;
      }
    }
    finest.min = min;
    finest.max = max;
    finest.count = count;
    this.totalSamples += mono.length;
  }

  /** The recording has ended: close every half-full pair, finest first, so each feeds the next. */
  finish(): void {
    const finest = this.levels[0];
    if (finest.count > 0) this.finishPair(0, toEightBits(finest.min), toEightBits(finest.max));
    finest.count = 0;
    for (let k = 1; k < LEVEL_COUNT; k++) {
      const level = this.levels[k];
      const { min, max, count } = level;
      level.count = 0;
      if (count > 0) this.finishPair(k, min, max);  // may complete a pair of level k + 1, handled next round
    }
  }

  /** The finished pairs of a level (finest first numbering), without copying. */
  pairsOf(k: number): Int8Array {
    return this.levels[k].data.subarray(0, 2 * this.levels[k].pairs);
  }

  private finishPair(k: number, min: number, max: number): void {
    const level = this.levels[k];
    if (2 * level.pairs + 2 > level.data.length) {
      const bigger = new Int8Array(2 * level.data.length);
      bigger.set(level.data);
      level.data = bigger;
    }
    level.data[2 * level.pairs] = min;
    level.data[2 * level.pairs + 1] = max;
    level.pairs++;
    if (k + 1 === LEVEL_COUNT) return;
    // fold into the next coarser level: two of these pairs make one of those
    const coarser = this.levels[k + 1];
    if (coarser.count === 0) {
      coarser.min = min;
      coarser.max = max;
    } else {
      coarser.min = Math.min(coarser.min, min);
      coarser.max = Math.max(coarser.max, max);
    }
    if (++coarser.count === 2) {
      this.finishPair(k + 1, coarser.min, coarser.max);
      coarser.count = 0;
    }
  }
}
