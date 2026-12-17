/**
 * remote-source.ts: peaks and samples from files on a web server, read with HTTP Range requests.
 *
 * The server holds the layout written by the batch pipeline (and by cache.ts for local files):
 * ```text
 *   levels/index.json   { sample_rate, total_samples, duration_seconds, levels: [{ file, spp, pairs, header_bytes }],
 *                         samples?: { files, samples_per_file, total_samples } , audio? }
 *   levels/level-<n>.dat one audiowaveform .dat file per level (core/dat.ts), coarsest first
 *   samples/*.s16le      optional raw 16-bit samples, split into equal parts
 * ```
 * Any stretch of time is one Range request: pair i is at byte header_bytes + 2 × i.
 * Reads come in chunks of CHUNK pairs (or samples) = 16 KiB, kept in a small least-recently-used cache.
 *
 * elan-parity: copied from the viewer-primitive; requests may carry headers (a Plaid server's Authorization),
 * given to `open`.
 *
 * @module
 */

import type { Level, MinMax, PeakSource, SampleSource } from "../core/types.js";
import { pairByteRange, readDatHeader } from "../core/dat.js";

export const CHUNK = 8192;
const MAX_CHUNKS = 256;  // 4 MiB

export interface RemoteIndex {
  sample_rate: number;
  total_samples: number;
  duration_seconds: number;
  levels: { file: string; spp: number; pairs: number; header_bytes: number; bytes: number }[];
  samples?: { files: string[]; samples_per_file: number; total_samples: number };
  audio?: string;
}

/** Bytes start..end (inclusive) of a file. A server that ignores Range answers 200: then cut the part out. */
async function fetchRange(url: string, start: number, end: number, stats: { requests: number; bytes: number },
  headers: Record<string, string> = {}) {
  const response = await fetch(url, { headers: { ...headers, Range: `bytes=${start}-${end}` } });
  const body = new Uint8Array(await response.arrayBuffer());
  stats.requests++;
  stats.bytes += body.byteLength;
  if (response.status === 206) return body;
  if (response.status === 200) return body.subarray(start, end + 1);
  throw new Error(`${url}: HTTP ${response.status}`);
}

/** Chunks by key, least recently used dropped first; keys starting with "keep:" are never dropped. */
class ChunkCache<T> {
  private chunks = new Map<string, T>();
  private pending = new Set<string>();

  get(key: string): T | null {
    const value = this.chunks.get(key);
    if (value === undefined) return null;
    this.chunks.delete(key);  // a Map keeps insertion order: re-inserting marks it recently used
    this.chunks.set(key, value);
    return value;
  }

  /** Load a chunk unless it is here or on its way; `load` resolves to its value. */
  ensure(key: string, load: () => Promise<T>, onLoaded: () => void): void {
    if (this.chunks.has(key) || this.pending.has(key)) return;
    this.pending.add(key);
    load()
      .then((value) => { this.put(key, value); onLoaded(); })
      .catch((error) => console.error(error))
      .finally(() => this.pending.delete(key));
  }

  put(key: string, value: T): void {
    this.chunks.delete(key);
    this.chunks.set(key, value);
    for (const old of this.chunks.keys()) {
      if (this.chunks.size <= MAX_CHUNKS) break;
      if (!old.startsWith("keep:")) this.chunks.delete(old);
    }
  }
}

export class RemotePeakSource implements PeakSource {
  readonly sampleRate: number;
  durationSeconds: number;
  readonly levels: Level[];
  onChange = () => {};
  readonly stats = { requests: 0, bytes: 0 };
  readonly baseUrl: string;
  readonly index: RemoteIndex;
  private cache = new ChunkCache<Int8Array>();
  private files: RemoteIndex["levels"];

  readonly headers: Record<string, string>;

  private constructor(baseUrl: string, index: RemoteIndex, headers: Record<string, string> = {}) {
    this.baseUrl = baseUrl;
    this.headers = headers;
    this.index = index;
    this.sampleRate = index.sample_rate;
    this.durationSeconds = index.duration_seconds;
    this.files = index.levels;
    this.levels = index.levels.map(({ spp, pairs }) => ({ spp, pairs }));
  }

  /** Read index.json, then all of level 0 (one request; about 75 KB for 13 hours), checking its header. */
  static async open(baseUrl: string, headers: Record<string, string> = {}): Promise<RemotePeakSource> {
    const response = await fetch(baseUrl + "index.json", { headers });
    if (!response.ok) throw new Error(`${baseUrl}index.json: HTTP ${response.status}`);
    const index: RemoteIndex = await response.json();
    const source = new RemotePeakSource(baseUrl, index, headers);
    const level = index.levels[0];
    const bytes = await fetchRange(baseUrl + level.file, 0, level.bytes - 1, source.stats, headers);
    const header = readDatHeader(bytes);
    if (header.spp !== level.spp || header.pairs !== level.pairs) throw new Error(`${level.file} does not match index.json`);
    const pairs = new Int8Array(bytes.buffer, bytes.byteOffset + header.headerBytes, 2 * header.pairs);
    for (let c = 0; c * CHUNK < header.pairs; c++) {
      source.cache.put(`keep:0:${c}`, pairs.subarray(2 * c * CHUNK, 2 * Math.min((c + 1) * CHUNK, header.pairs)));
    }
    return source;
  }

  totalBytes(): number {
    return this.files.reduce((sum, f) => sum + f.bytes, 0);
  }

  private key(level: number, chunk: number): string {
    return level === 0 ? `keep:0:${chunk}` : `${level}:${chunk}`;
  }

  request(level: number, first: number, last: number): void {
    const file = this.files[level];
    const lastChunk = Math.min(Math.ceil(file.pairs / CHUNK) - 1, Math.floor(last / CHUNK));
    for (let c = Math.max(0, Math.floor(first / CHUNK)); c <= lastChunk; c++) {
      const start = c * CHUNK;
      const end = Math.min(start + CHUNK, file.pairs);  // exclusive
      this.cache.ensure(this.key(level, c), async () => {
        const range = pairByteRange(file.header_bytes, start, end - 1);  // end is exclusive here
        const bytes = await fetchRange(this.baseUrl + file.file, range.start, range.end, this.stats, this.headers);
        return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }, () => this.onChange());
    }
  }

  minMax(level: number, first: number, last: number): MinMax | null {
    let min = 127;
    let max = -128;
    for (let p = first; p <= last; ) {
      const chunk = Math.floor(p / CHUNK);
      const pairs = this.cache.get(this.key(level, chunk));
      if (!pairs) return null;
      const end = Math.min(last, (chunk + 1) * CHUNK - 1);
      for (let i = p - chunk * CHUNK; i <= end - chunk * CHUNK; i++) {
        if (pairs[2 * i] < min) min = pairs[2 * i];
        if (pairs[2 * i + 1] > max) max = pairs[2 * i + 1];
      }
      p = end + 1;
    }
    return { min, max };
  }
}

/** Raw samples: part floor(n / samples_per_file), byte 2 × (n mod samples_per_file). CHUNK divides samples_per_file. */
export class RemoteSampleSource implements SampleSource {
  readonly totalSamples: number;
  onChange = () => {};
  private cache = new ChunkCache<Int16Array>();
  private baseUrl: string;
  private info: NonNullable<RemoteIndex["samples"]>;
  private stats: { requests: number; bytes: number };

  constructor(baseUrl: string, info: NonNullable<RemoteIndex["samples"]>, stats: { requests: number; bytes: number }) {
    this.baseUrl = baseUrl;
    this.info = info;
    this.stats = stats;
    this.totalSamples = info.total_samples;
  }

  request(first: number, last: number): void {
    const lastChunk = Math.min(Math.ceil(this.totalSamples / CHUNK) - 1, Math.floor(last / CHUNK));
    for (let c = Math.max(0, Math.floor(first / CHUNK)); c <= lastChunk; c++) {
      const start = c * CHUNK;
      const count = Math.min(CHUNK, this.totalSamples - start);
      const part = Math.floor(start / this.info.samples_per_file);
      const offset = start - part * this.info.samples_per_file;
      this.cache.ensure(`s:${c}`, async () => {
        const bytes = await fetchRange(this.baseUrl + this.info.files[part], 2 * offset, 2 * (offset + count) - 1, this.stats);
        return new Int16Array(bytes.slice().buffer);  // copy: Int16Array needs an even byte offset
      }, () => this.onChange());
    }
  }

  values(first: number, last: number): Int16Array | null {
    const out = new Int16Array(last - first + 1);
    for (let n = first; n <= last; ) {
      const chunk = Math.floor(n / CHUNK);
      const values = this.cache.get(`s:${chunk}`);
      if (!values) return null;
      const end = Math.min(last, (chunk + 1) * CHUNK - 1);
      out.set(values.subarray(n - chunk * CHUNK, end - chunk * CHUNK + 1), n - first);
      n = end + 1;
    }
    return out;
  }
}
