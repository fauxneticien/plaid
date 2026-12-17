/**
 * local-source.ts: peaks and samples for a file on this computer (dropped or chosen), with nothing uploaded.
 *
 * LocalPeakSource  levels held in memory. Filled while peaks-worker.ts decodes (pairs not computed yet are
 * ```text
 *                  null, so the waveform appears from left to right), or loaded at once from the cache.
 * ```
 * LocalSampleSource the samples of a short window, decoded on demand with Mediabunny when the viewer zooms in
 * ```text
 *                  past the finest level (a window is at most a few seconds, so this takes milliseconds).
 * ```
 * The cache lives in the browser's origin-private file system (OPFS), in the same layout as the remote files:
 * index.json plus level-<n>.dat. Its folder name is a hash of the file's name, size and date and of PRODUCED_BY,
 * so a changed file or a change to how peaks are made gives a new entry.
 *
 * @module
 */

import type { Level, MinMax, PeakSource, SampleSource } from "../core/types.js";
import { LEVEL_COUNT, pairCount, samplesPerPair } from "../core/levels.js";
import { readDatHeader } from "../core/dat.js";
import { mixToMono } from "../core/peaks.js";
import { AudioSampleSink, type InputAudioTrack } from "mediabunny";

export const PRODUCED_BY = "viewer-primitive peaks v1 (audiowaveform 1.10.2 rules), mediabunny 1.65.2";

/** A level held in memory: its pairs and how many are computed so far. */
export interface LocalLevel extends Level {
  data: Int8Array;
  /** pairs computed so far */
  filled: number;
}

export class LocalPeakSource implements PeakSource {
  readonly sampleRate: number;
  durationSeconds: number;
  readonly levels: LocalLevel[] = [];
  totalSamples: number;
  complete = false;
  onChange = () => {};

  constructor(sampleRate: number, totalSamples: number) {
    this.sampleRate = sampleRate;
    this.totalSamples = totalSamples;
    this.durationSeconds = totalSamples / sampleRate;
    for (let n = 0; n < LEVEL_COUNT; n++) {
      const spp = samplesPerPair(n);
      const pairs = pairCount(totalSamples, spp);
      this.levels.push({ spp, pairs, data: new Int8Array(2 * (pairs + 2)), filled: 0 });
    }
  }

  request(): void {}  // everything is in memory

  minMax(level: number, first: number, last: number): MinMax | null {
    const { data, filled } = this.levels[level];
    if (last >= filled) return null;
    let min = 127;
    let max = -128;
    for (let p = first; p <= last; p++) {
      if (data[2 * p] < min) min = data[2 * p];
      if (data[2 * p + 1] > max) max = data[2 * p + 1];
    }
    return { min, max };
  }

  /** Pairs from the worker, per level, finest first. */
  append(addedFinestFirst: Int8Array[]): void {
    addedFinestFirst.forEach((added, k) => {
      const level = this.levels[LEVEL_COUNT - 1 - k];
      if (2 * level.filled + added.length > level.data.length) {
        const bigger = new Int8Array(Math.max(2 * level.data.length, 2 * level.filled + added.length));
        bigger.set(level.data.subarray(0, 2 * level.filled));
        level.data = bigger;
      }
      level.data.set(added, 2 * level.filled);
      level.filled += added.length / 2;
    });
    this.onChange();
  }

  /** Decoding has ended: the exact length replaces the header's estimate, and every level must be full. */
  finish(totalSamples: number): void {
    this.totalSamples = totalSamples;
    this.durationSeconds = totalSamples / this.sampleRate;
    for (const level of this.levels) {
      level.pairs = pairCount(totalSamples, level.spp);
      if (level.filled !== level.pairs) throw new Error(`spp ${level.spp}: ${level.filled} pairs, expected ${level.pairs}`);
    }
    this.complete = true;
    this.onChange();
  }

  // ---- cache ----------------------------------------------------------------------------------------------

  static async cacheFolder(file: File, create: boolean): Promise<FileSystemDirectoryHandle> {
    const text = [file.name, file.size, file.lastModified, PRODUCED_BY].join("|");
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    const key = Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
    const peaks = await (await navigator.storage.getDirectory()).getDirectoryHandle("peaks", { create: true });
    return peaks.getDirectoryHandle(key, { create });
  }

  /** The cached levels for this file, or null. */
  static async fromCache(file: File): Promise<LocalPeakSource | null> {
    let folder: FileSystemDirectoryHandle;
    try { folder = await LocalPeakSource.cacheFolder(file, false); } catch { return null; }
    try {
      const read = async (name: string) => (await folder.getFileHandle(name)).getFile();
      const index = JSON.parse(await (await read("index.json")).text());  // written last: no index, no entry
      const source = new LocalPeakSource(index.sample_rate, index.total_samples);
      for (const [n, level] of source.levels.entries()) {
        const bytes = new Uint8Array(await (await read(`level-${n}.dat`)).arrayBuffer());
        const header = readDatHeader(bytes);
        level.data = new Int8Array(bytes.buffer, header.headerBytes, 2 * header.pairs);
        level.filled = header.pairs;
      }
      source.finish(index.total_samples);
      return source;
    } catch (error) {
      console.warn("Ignoring a broken cache entry:", error);
      return null;
    }
  }

  /** Store the .dat files from the worker (coarsest first) and an index.json in the remote layout. */
  async saveToCache(file: File, dat: Uint8Array[]): Promise<number> {
    const folder = await LocalPeakSource.cacheFolder(file, true);
    const write = async (name: string, data: Uint8Array | string) => {
      const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
      await writable.write(data as FileSystemWriteChunkType);
      await writable.close();
    };
    for (const [n, bytes] of dat.entries()) await write(`level-${n}.dat`, bytes);
    await write("index.json", JSON.stringify({
      sample_rate: this.sampleRate, total_samples: this.totalSamples, duration_seconds: this.durationSeconds,
      levels: this.levels.map((l, n) => ({ level: n, file: `level-${n}.dat`, spp: l.spp, pairs: l.pairs, header_bytes: 20, bytes: dat[n].byteLength })),
      source: { name: file.name, size: file.size, last_modified: file.lastModified }, produced_by: PRODUCED_BY,
    }, null, 1));
    return dat.reduce((sum, d) => sum + d.byteLength, 0);
  }
}

/** Samples of a window, decoded on demand: chunks of WINDOW samples, the last MAX_WINDOWS kept. */
const WINDOW = 65536;
const MAX_WINDOWS = 16;

export class LocalSampleSource implements SampleSource {
  readonly totalSamples: number;
  onChange = () => {};
  private sink: AudioSampleSink;
  private sampleRate: number;
  private windows = new Map<number, Int16Array>();
  private pending = new Set<number>();

  constructor(track: InputAudioTrack, sampleRate: number, totalSamples: number) {
    this.sink = new AudioSampleSink(track);
    this.sampleRate = sampleRate;
    this.totalSamples = totalSamples;
  }

  request(first: number, last: number): void {
    for (let w = Math.max(0, Math.floor(first / WINDOW)); w <= Math.floor(Math.min(last, this.totalSamples - 1) / WINDOW); w++) {
      if (this.windows.has(w) || this.pending.has(w)) continue;
      this.pending.add(w);
      this.decode(w).then((values) => {
        this.windows.set(w, values);
        for (const old of this.windows.keys()) if (this.windows.size > MAX_WINDOWS) this.windows.delete(old);
        this.onChange();
      }).catch((error) => console.error(error)).finally(() => this.pending.delete(w));
    }
  }

  private async decode(w: number): Promise<Int16Array> {
    const start = w * WINDOW;
    const out = new Int16Array(Math.min(WINDOW, this.totalSamples - start));
    for await (const sample of this.sink.samples(start / this.sampleRate, (start + out.length) / this.sampleRate)) {
      const planes = Array.from({ length: sample.numberOfChannels }, (_, c) => {
        const plane = new Int16Array(sample.numberOfFrames);
        sample.copyTo(plane, { planeIndex: c, format: "s16-planar" });
        return plane;
      });
      const mono = mixToMono(planes);
      const at = Math.round(sample.timestamp * this.sampleRate) - start;  // where this decoded block belongs
      for (let i = Math.max(0, -at); i < mono.length && at + i < out.length; i++) out[at + i] = mono[i];
      sample.close();
    }
    return out;
  }

  values(first: number, last: number): Int16Array | null {
    const out = new Int16Array(last - first + 1);
    for (let n = first; n <= last; ) {
      const w = Math.floor(n / WINDOW);
      const values = this.windows.get(w);
      if (!values) return null;
      const end = Math.min(last, w * WINDOW + values.length - 1);
      out.set(values.subarray(n - w * WINDOW, end - w * WINDOW + 1), n - first);
      n = end + 1;
    }
    return out;
  }
}
