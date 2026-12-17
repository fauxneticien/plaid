/**
 * types.ts: the contracts between the parts. Types only, so the JavaScript copy of this file is blank.
 *
 * A viewer needs two things from a recording, wherever it lives (a server or a dropped file):
 * ```text
 *   PeakSource    (min, max) pairs at a few fixed zoom levels, for anything zoomed out;
 *   SampleSource  the 16-bit samples themselves, for a short window when zoomed far in.
 * ```
 * RemotePeakSource / LocalPeakSource and RemoteSampleSource / LocalSampleSource implement them.
 *
 * @module
 */

/** One zoom level: one (min, max) pair per `spp` samples. */
export interface Level {
  /** samples per pair */
  spp: number;
  /** number of pairs that exist (or will exist, while a local file is still being read) */
  pairs: number;
}

export interface MinMax {
  min: number;
  max: number;
}

export interface PeakSource {
  readonly sampleRate: number;
  /** Seconds. A local file starts with the header's value and switches to the exact one when decoded. */
  durationSeconds: number;
  /** Coarsest first. levels[0] is small enough to keep whole, for the overview. */
  readonly levels: readonly Level[];
  /** Start fetching (or computing) pairs first..last of a level, if that applies. Never waits. */
  request(level: number, first: number, last: number): void;
  /** Min and max over pairs first..last (inclusive), -128..127, or null if they aren't available yet. */
  minMax(level: number, first: number, last: number): MinMax | null;
  /** Called when more data has arrived, so the viewer can redraw. */
  onChange: () => void;
}

export interface SampleSource {
  readonly totalSamples: number;
  /** Start loading samples first..last. Never waits. */
  request(first: number, last: number): void;
  /** Samples first..last as 16-bit values, or null if they haven't arrived. */
  values(first: number, last: number): Int16Array | null;
  onChange: () => void;
}

/** What the viewer needs from a player: the part of HTMLMediaElement it uses. */
export interface AudioLike {
  currentTime: number;
  readonly paused: boolean;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(type: "play" | "pause" | "seeked", listener: () => void): void;
}
