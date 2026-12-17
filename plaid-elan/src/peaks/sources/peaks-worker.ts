/**
 * peaks-worker.ts: decodes a local file and builds its peak levels, in a Worker so the page stays responsive.
 *
 * ```text
 *   Mediabunny     reads the File lazily, demuxes it (MP3, WAV, FLAC, Ogg, MP4, WebM …) and decodes it
 *                  (WebCodecs; PCM itself), handing over 16-bit samples per channel;
 *   core/peaks     combines the channels (mixToMono);
 *   PeakAccumulator builds all levels in one pass.
 * ```
 * Progress goes to the page every PROGRESS_MS with the pairs added since the last message, so the waveform is
 * drawn while decoding continues. At the end come the .dat files (core/dat.ts), for the cache.
 *
 * Messages to the page:
 * ```text
 *   { type: "start", sampleRate, channels, codec, format, durationSeconds, estimatedSamples }
 *   { type: "progress", samples, added: Int8Array[] }   added pairs per level, finest first
 *   { type: "done", totalSamples, dat: Uint8Array[], seconds }   .dat files, coarsest first
 *   { type: "error", message }
 * ```
 *
 * @module
 */

import { Input, BlobSource, ALL_FORMATS, AudioSampleSink } from "mediabunny";
import { mixToMono } from "../core/peaks.js";
import { LEVEL_COUNT, samplesPerPair } from "../core/levels.js";
import { writeDat } from "../core/dat.js";
import { PeakAccumulator } from "./peak-accumulator.js";

const PROGRESS_MS = 250;

self.onmessage = async (event: MessageEvent<{ file: File }>) => {
  try {
    await build(event.data.file);
  } catch (error) {
    self.postMessage({ type: "error", message: String((error as Error)?.message ?? error) });
  }
};

async function build(file: File): Promise<void> {
  const t0 = performance.now();
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryAudioTrack();
  if (!track) throw new Error("No audio track in this file.");
  if (!(await track.canDecode())) throw new Error(`This browser cannot decode ${track.codec}.`);
  const sampleRate = track.sampleRate;
  const channels = track.numberOfChannels;
  // From the header (Xing frame count, WAV data size …): instant, good enough to lay out the timeline.
  const durationSeconds = await input.getDurationFromMetadata() ?? 0;
  const estimatedSamples = Math.round(durationSeconds * sampleRate);
  self.postMessage({ type: "start", sampleRate, channels, codec: track.codec, format: (await input.getFormat()).name,
                     durationSeconds, estimatedSamples });

  const accumulator = new PeakAccumulator(estimatedSamples);
  const sent = new Array<number>(LEVEL_COUNT).fill(0);  // pairs already sent, per level
  let lastPost = performance.now();
  const postProgress = () => {
    const added: Int8Array[] = [];
    for (let k = 0; k < LEVEL_COUNT; k++) {
      added.push(accumulator.pairsOf(k).slice(2 * sent[k]));
      sent[k] = accumulator.levels[k].pairs;
    }
    self.postMessage({ type: "progress", samples: accumulator.totalSamples, added }, { transfer: added.map((a) => a.buffer as ArrayBuffer) });
    lastPost = performance.now();
  };

  let planes: Int16Array[] = [];
  for await (const sample of new AudioSampleSink(track).samples()) {
    const frames = sample.numberOfFrames;
    // Priming samples before time 0 (an MP3 encoder's delay) aren't part of the recording.
    const skip = sample.timestamp < 0 ? Math.min(frames, Math.round(-sample.timestamp * sampleRate)) : 0;
    if (planes.length === 0 || planes[0].length < frames) planes = Array.from({ length: channels }, () => new Int16Array(frames));
    const used = planes.map((plane, c) => {
      sample.copyTo(plane, { planeIndex: c, format: "s16-planar" });
      return plane.subarray(skip, frames);
    });
    sample.close();
    accumulator.push(mixToMono(used));
    if (performance.now() - lastPost > PROGRESS_MS) postProgress();
  }
  accumulator.finish();
  postProgress();

  // .dat files, coarsest first (level n = accumulator level LEVEL_COUNT - 1 - n)
  const dat: Uint8Array[] = [];
  for (let n = 0; n < LEVEL_COUNT; n++) {
    dat.push(writeDat(sampleRate, samplesPerPair(n), accumulator.pairsOf(LEVEL_COUNT - 1 - n)));
  }
  self.postMessage({ type: "done", totalSamples: accumulator.totalSamples, dat, seconds: (performance.now() - t0) / 1000 },
                   { transfer: dat.map((d) => d.buffer as ArrayBuffer) });
}
