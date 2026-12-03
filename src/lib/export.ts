/**
 * VIDEO EXPORT — the whole karaoke, rendered off-screen into an MP4.
 *
 * Not a screen recording: the deterministic engine (Timeline + Renderer) is
 * re-created on a hidden canvas and stepped by a virtual clock at exactly
 * `fps` frames per second — every frame lands, no drop, no hiccup, whatever
 * the machine is doing. The lyrics come from the same LyricsView as the
 * screen, painted by exportPaint.ts. The frames are JPEG-encoded in the
 * renderer and streamed to the Rust side, where FFmpeg muxes them with the
 * local audio file — the exported video is sample-accurate with the music.
 *
 * The export is independent of playback: it keeps running if the user
 * changes track, pauses or quits the current one. Only the cancel button
 * (or closing the app) stops it.
 */

import { sampleCurve, type TrackAnalysis } from './analysis';
import type { Config } from './config';
import { exportBegin, exportCancel, exportFinish, exportFrame } from './ipc';
import { drawLyricFrame } from './exportPaint';
import type { Lyrics } from './lyrics';
import { LyricsView } from './lyricsView';
import type { LineMotion } from './motion';
import { Timeline } from './timeline';
import { Renderer } from './visual';

/** Everything the exporter needs about the track being exported. */
export interface ExportJob {
  analysis: TrackAnalysis;
  /** Lyrics actually displayed (null = the track plays without them). */
  lyrics: Lyrics | null;
  /** Lyrics staging, as built for the playback. */
  motion: LineMotion[];
  /** Audio duration in seconds (the video spans exactly the track). */
  duration: number;
  /** Library id of the track: the audio is muxed from its file. */
  trackId: string;
  /** Track title — becomes the output file name. */
  title: string;
}

/** Concatenates a batch into one buffer — image2pipe reads them back to back. */
function mergeBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** Raised on cancel: the caller reports nothing, everything is cleaned up. */
export class ExportCancelled extends Error {
  constructor() {
    super('export cancelled');
  }
}

export interface ExportRun {
  /** Resolves with the path of the finished MP4. */
  promise: Promise<string>;
  /** Stops the export (kills FFmpeg, no file kept). */
  cancel(): void;
}

/** Frames sent per IPC call: image2pipe reads concatenated JPEGs natively. */
const BATCH_FRAMES = 8;
/** …or once the pending bytes reach this size (a wide frame is heavier). */
const BATCH_BYTES = 4 << 20;

/**
 * Yields to the event loop without the ~4 ms clamp of setTimeout(0): a
 * MessageChannel macrotask fires as soon as the browser is idle, so the
 * live playback keeps its frames while the export runs flat out.
 */
function yieldToUI(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

/** Canvas.toBlob as a promise, JPEG at the configured quality. */
function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {resolve(blob);}
        else {reject(new Error('the frame could not be encoded'));}
      },
      'image/jpeg',
      quality
    );
  });
}

/**
 * Starts the export. Returns immediately: the caller follows the progress
 * through `onProgress` (0..1) and the returned promise.
 */
export function startExport(
  job: ExportJob,
  cfg: Config,
  onProgress: (p: number, secondsLeft: number) => void
): ExportRun {
  let cancelled = false;
  const promise = run(job, cfg, onProgress, () => cancelled);
  return {
    promise,
    cancel: () => {
      if (!cancelled) {
        cancelled = true;
        // The backend kills FFmpeg; the loop stops at its next frame.
        void exportCancel().catch(() => undefined);
      }
    }
  };
}

async function run(
  job: ExportJob,
  cfg: Config,
  onProgress: (p: number, secondsLeft: number) => void,
  isCancelled: () => boolean
): Promise<string> {
  const { analysis, lyrics, motion, duration } = job;
  const { width, height, fps, quality } = cfg.export;

  // A throw from here means "no FFmpeg / no track": nothing to clean up yet.
  await exportBegin({ width, height, fps, trackId: job.trackId, title: job.title });

  // Off-screen stage: a hidden container with the GL canvas (the art) and
  // the 2D canvas (art + lyrics) that gets JPEG-encoded each frame.
  const host = document.createElement('div');
  host.style.cssText =
    'position:fixed;top:0;left:-100000px;width:' +
    String(width) +
    'px;height:' +
    String(height) +
    'px;';
  const glCanvas = document.createElement('canvas');
  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  host.append(glCanvas, outCanvas);
  document.body.appendChild(host);
  const ctx = outCanvas.getContext('2d');
  if (!ctx) {
    host.remove();
    throw new Error('the export canvas could not be created');
  }

  let renderer: Renderer | null = null;
  try {
    // The deterministic pair, twin of what the screen shows: same analysis,
    // same lyrics, same staging — driven by a virtual clock instead of the
    // audio one, at exactly `fps` steps.
    renderer = new Renderer(glCanvas, cfg);
    renderer.resizeTo(width, height);
    const timeline = new Timeline(analysis, cfg, lyrics ?? undefined, motion);
    const view = lyrics
      ? new LyricsView(
          lyrics.lines,
          motion,
          cfg.lyrics.motion,
          (t) => sampleCurve(analysis.loudness, analysis.hopTime, t),
          (t) => sampleCurve(analysis.low, analysis.hopTime, t)
        )
      : null;

    const frames = Math.max(1, Math.ceil(duration * fps));
    const dt = 1 / fps;
    // Batching: one IPC call carries several frames (a straight
    // concatenation — FFmpeg's image2pipe delimits JPEGs by itself),
    // and the measured rate feeds the remaining-time estimate.
    const startedAt = performance.now();
    let batch: Uint8Array[] = [];
    let batchBytes = 0;
    for (let i = 0; i < frames; i++) {
      if (isCancelled()) {throw new ExportCancelled();}
      const t = i * dt;

      const state = timeline.sample(t, dt);
      renderer.render(state, dt);
      // Same task as the GL draw: the drawing buffer is still valid here.
      ctx.drawImage(glCanvas, 0, 0);
      if (view) {
        // Same clock as the screen: audio time minus the sync offset.
        drawLyricFrame(ctx, view.at(t - cfg.lyrics.motion.syncOffset), width, height, cfg.lyrics.motion);
      }

      const blob = await toJpeg(outCanvas, quality);
      batch.push(new Uint8Array(await blob.arrayBuffer()));
      batchBytes += batch[batch.length - 1].byteLength;
      if (batch.length >= BATCH_FRAMES || batchBytes >= BATCH_BYTES || i === frames - 1) {
        await exportFrame(mergeBytes(batch));
        batch = [];
        batchBytes = 0;
      }

      // Remaining wall time, from the pace measured since the start:
      // frames left divided by the frames-per-second we are sustaining.
      const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000);
      const rate = (i + 1) / elapsed;
      onProgress((i + 1) / frames, (frames - i - 1) / Math.max(0.1, rate));
      // Let the live UI breathe between frames.
      await yieldToUI();
    }

    try {
      return await exportFinish();
    } catch (err) {
      if (err instanceof ExportCancelled) {throw err;}
      // The session is already reaped by finish(); surface its reason.
      throw err instanceof Error ? err : new Error(String(err));
    }
  } catch (err) {
    // Anything but a cancel can leave the session alive on the Rust side:
    // finish() reaps it (returns the FFmpeg error, which we discard — the
    // original error matters more).
    if (!(err instanceof ExportCancelled)) {
      void exportFinish().catch(() => undefined);
    }
    throw err;
  } finally {
    renderer?.dispose();
    host.remove();
  }
}
