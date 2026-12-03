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
 * Speed: the JPEG encode is the expensive step, so it runs in a Worker
 * (exportEncoder.ts): the bitmap of frame N leaves the main thread and is
 * compressed while frame N+1 is painted. The loop keeps a couple of encodes
 * in flight, so the pace is the slower of paint and compress rather than
 * their sum. Frames travel to FFmpeg in batches, and the phase timings are
 * reported so the pace can be diagnosed on a real machine (`onStats`, shown
 * in the F8 debug panel).
 *
 * The export is independent of playback: it keeps running if the user
 * changes track, pauses or quits the current one. Only the cancel button
 * (or closing the app) stops it.
 */

import { sampleCurve, type TrackAnalysis } from './analysis';
import type { Config } from './config';
import { exportBegin, exportCancel, exportFinish, exportFrame } from './ipc';
import { createFrameEncoder, type EncodedFrame, type FrameEncoder } from './exportEncoder';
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

/** Where the milliseconds went, per frame on average (F8 debug panel). */
export interface ExportStats {
  width: number;
  height: number;
  /** Sample + GL render + composite + lyrics paint (main thread). */
  renderMs: number;
  /** Compression only, measured inside the encoder (no longer on this thread). */
  encodeMs: number;
  /** Blob bytes → merged batch → IPC (amortized per frame). */
  sendMs: number;
  /** Overall pace, frames of video per second of wall time. */
  fps: number;
  frames: number;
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
/** Frames compressing at once: two keep the Worker fed without a queue. */
const MAX_IN_FLIGHT = 2;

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

/**
 * Starts the export. Returns immediately: the caller follows the progress
 * through `onProgress` (0..1, plus wall seconds left) and can watch the
 * phase timings through `onStats`.
 */
export function startExport(
  job: ExportJob,
  cfg: Config,
  onProgress: (p: number, secondsLeft: number) => void,
  onStats?: (stats: ExportStats) => void
): ExportRun {
  let cancelled = false;
  const promise = run(job, cfg, onProgress, onStats, () => cancelled);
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

interface Composite {
  canvas: OffscreenCanvas;
  ctx: OffscreenCanvasRenderingContext2D;
}

/**
 * The frame is composited on an OffscreenCanvas: no DOM node, no layout, and
 * `transferToImageBitmap` then hands the pixels to the encoder without a copy.
 */
function makeComposite(width: number, height: number): Composite {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('the export canvas could not be created');
  }
  return { canvas, ctx };
}

async function run(
  job: ExportJob,
  cfg: Config,
  onProgress: (p: number, secondsLeft: number) => void,
  onStats: ((stats: ExportStats) => void) | undefined,
  isCancelled: () => boolean
): Promise<string> {
  const { analysis, lyrics, motion, duration } = job;
  const { width, height, fps, quality } = cfg.export;

  // A throw from here means "no FFmpeg / no track": nothing to clean up yet.
  await exportBegin({ width, height, fps, trackId: job.trackId, title: job.title });

  // Off-screen stage: a hidden container holding the GL canvas (the art),
  // rendered at the video's exact size. It must stay laid out — a
  // `display:none` canvas renders nothing in some engines — hence the far
  // left offset instead of hiding it.
  const host = document.createElement('div');
  host.style.cssText =
    'position:fixed;top:0;left:-100000px;width:' +
    String(width) +
    'px;height:' +
    String(height) +
    'px;';
  const glCanvas = document.createElement('canvas');
  host.append(glCanvas);
  document.body.appendChild(host);
  let renderer: Renderer | null = null;
  let encoder: FrameEncoder | null = null;
  try {
    const composite = makeComposite(width, height);
    // One buffer is enough: `transferToImageBitmap` hands the pixels to the
    // encoder and leaves the canvas empty, ready for the next frame.
    encoder = createFrameEncoder(width, height, quality);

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

    // ── batching + stats accumulators ────────────────────────────────────
    let batch: Uint8Array[] = [];
    let batchBytes = 0;
    const startedAt = performance.now();
    let renderNs = 0;
    let renderCount = 0;
    let encodeNs = 0;
    let sendNs = 0;

    /** One frame into the pipe (or several: image2pipe self-delimits). */
    const flush = async (): Promise<void> => {
      if (batch.length === 0) {return;}
      const t0 = performance.now();
      await exportFrame(mergeBytes(batch));
      sendNs += (performance.now() - t0) * 1e6;
      batch = [];
      batchBytes = 0;
    };

    const reportStats = (): void => {
      if (!onStats) {return;}
      const elapsedS = Math.max(0.001, (performance.now() - startedAt) / 1000);
      onStats({
        width,
        height,
        renderMs: renderCount > 0 ? renderNs / renderCount / 1e6 : 0,
        encodeMs: renderCount > 0 ? encodeNs / renderCount / 1e6 : 0,
        sendMs: renderCount > 0 ? sendNs / renderCount / 1e6 : 0,
        fps: renderCount / elapsedS,
        frames
      });
    };

    /** Collects a finished encode into the batch, in frame order. */
    const collect = async (flight: Promise<EncodedFrame>): Promise<void> => {
      const t0 = performance.now();
      const { jpeg, encodeMs } = await flight;
      sendNs += (performance.now() - t0) * 1e6;
      encodeNs += encodeMs * 1e6;
      batch.push(jpeg);
      batchBytes += jpeg.byteLength;
      if (batch.length >= BATCH_FRAMES || batchBytes >= BATCH_BYTES) {await flush();}
    };

    /** Encodes in flight, oldest first. Two keep the worker busy without a queue. */
    const pending: Promise<EncodedFrame>[] = [];

    for (let i = 0; i < frames; i++) {
      if (isCancelled()) {throw new ExportCancelled();}
      const t = i * dt;

      // ── render + composite (overlaps the encodes already in flight) ──
      const r0 = performance.now();
      const state = timeline.sample(t, dt);
      renderer.render(state, dt);
      // Same task as the GL draw: the drawing buffer is still valid here.
      composite.ctx.drawImage(glCanvas, 0, 0);
      if (view) {
        // Same clock as the screen: audio time minus the sync offset.
        drawLyricFrame(
          composite.ctx,
          view.at(t - cfg.lyrics.motion.syncOffset),
          width,
          height,
          cfg.lyrics.motion
        );
      }
      renderNs += (performance.now() - r0) * 1e6;
      renderCount++;

      // Hand the pixels over without waiting: the Worker compresses while the
      // next frame is painted. Only when the pipe is full do we wait for the
      // oldest frame, which has had two paints of time to be ready.
      pending.push(encoder.encode(composite.canvas.transferToImageBitmap(), i));
      while (pending.length >= MAX_IN_FLIGHT) {
        const flight = pending.shift();
        if (flight) {await collect(flight);}
      }

      const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000);
      const rate = renderCount / elapsed;
      onProgress((i + 1) / frames, (frames - i - 1) / Math.max(0.1, rate));
      if (i % 24 === 0) {reportStats();}
      // Let the live UI breathe between frames.
      await yieldToUI();
    }
    while (pending.length > 0) {
      const flight = pending.shift();
      if (flight) {await collect(flight);}
    }
    await flush();
    reportStats();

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
    encoder?.close();
    renderer?.dispose();
    host.remove();
  }
}
