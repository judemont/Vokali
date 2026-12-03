/**
 * FRAME ENCODER — JPEG compression of the export frames, off the main thread.
 *
 * The export loop paints a frame and hands its bitmap to an encoder; the JPEG
 * bytes come back later, while the next frame is already being painted. On
 * WebKitGTK the encode of a 1280×720 frame costs more than the paint itself,
 * so moved off the main thread it stops being the floor of the whole export:
 * the loop now paces at whichever leg is slower instead of their sum.
 *
 * Two implementations, same contract: a Worker (the common case) and an
 * inline path for engines where `Worker` + `OffscreenCanvas` cannot be
 * combined — rare, but the export must not die because of it.
 */

import EncoderWorker from './exportEncoder.worker?worker';

/** One paint handed over: the bitmap is transferred, the canvas is free. */
export interface EncodeFrameRequest {
  kind: 'frame';
  frame: number;
  bitmap: ImageBitmap;
  width: number;
  height: number;
}

/** Sent once, before the first frame. */
export interface EncodeConfigRequest {
  kind: 'config';
  quality: number;
}

export type EncodeRequest = EncodeFrameRequest | EncodeConfigRequest;

export type EncodeReply =
  | { frame: number; jpeg: ArrayBuffer; encodeMs: number }
  | { frame: number; error: string };

/** A compressed frame, ready to be batched onto FFmpeg's stdin. */
export interface EncodedFrame {
  jpeg: Uint8Array;
  /** Time the encoder itself spent compressing (ms) — the real encode cost. */
  encodeMs: number;
}

export interface FrameEncoder {
  /** Compresses one bitmap and closes it; the bytes resolve later. */
  encode(bitmap: ImageBitmap, frame: number): Promise<EncodedFrame>;
  /** Stops the encoder: no pending encode survives (they simply never land). */
  close(): void;
}

/** Is `OffscreenCanvas` + JPEG encoding available in this engine at all? */
function offscreenSupported(): boolean {
  return (
    typeof OffscreenCanvas !== 'undefined' &&
    'convertToBlob' in OffscreenCanvas.prototype &&
    typeof Worker !== 'undefined'
  );
}

/** Compresses a bitmap on a 2D canvas. Shared by both implementations. */
async function compress(
  canvas: OffscreenCanvas,
  bitmap: ImageBitmap,
  quality: number
): Promise<ArrayBuffer> {
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('the export canvas could not be created');
  }
  ctx.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return blob.arrayBuffer();
}

/** Inline fallback: same work, on the main thread (blocks while it runs). */
class InlineEncoder implements FrameEncoder {
  private readonly canvas: OffscreenCanvas;
  private readonly quality: number;

  constructor(width: number, height: number, quality: number) {
    this.canvas = new OffscreenCanvas(width, height);
    this.quality = quality;
  }

  // No frame ordering to preserve here: the callers awaits it in order itself.
  async encode(bitmap: ImageBitmap): Promise<EncodedFrame> {
    const startedAt = performance.now();
    try {
      const buffer = await compress(this.canvas, bitmap, this.quality);
      return { jpeg: new Uint8Array(buffer), encodeMs: performance.now() - startedAt };
    } finally {
      bitmap.close();
    }
  }

  close(): void {
    // Nothing to tear down: the canvas goes with the garbage collector.
  }
}

/** The normal path: a Worker owns the canvas, the encode never touches the UI. */
class WorkerEncoder implements FrameEncoder {
  private readonly worker: Worker;
  private readonly pending = new Map<
    number,
    { resolve: (frame: EncodedFrame) => void; reject: (err: Error) => void }
  >();

  constructor(quality: number) {
    this.worker = new EncoderWorker();
    this.worker.addEventListener('message', (event: MessageEvent<EncodeReply>) => {
      const reply = event.data;
      const slot = this.pending.get(reply.frame);
      if (!slot) {
        return;
      }
      this.pending.delete(reply.frame);
      if ('error' in reply) {
        slot.reject(new Error(reply.error));
      } else {
        slot.resolve({ jpeg: new Uint8Array(reply.jpeg), encodeMs: reply.encodeMs });
      }
    });
    // A worker that dies mid-export must surface, not hang the export forever.
    this.worker.addEventListener('error', (event) => {
      this.rejectAll(new Error(event.message || 'the frame encoder stopped'));
    });
    const config: EncodeConfigRequest = { kind: 'config', quality };
    this.worker.postMessage(config);
  }

  encode(bitmap: ImageBitmap, frame: number): Promise<EncodedFrame> {
    const promise = new Promise<EncodedFrame>((resolve, reject) => {
      this.pending.set(frame, { resolve, reject });
      const request: EncodeFrameRequest = {
        kind: 'frame',
        frame,
        bitmap,
        width: bitmap.width,
        height: bitmap.height
      };
      this.worker.postMessage(request, [bitmap]);
    });
    // Cancelling an export abandons frames nobody waits for anymore: keep the
    // rejection handled so the console does not fill up on the way out.
    void promise.catch(() => undefined);
    return promise;
  }

  close(): void {
    this.rejectAll(new Error('the frame encoder was closed'));
    this.worker.terminate();
  }

  private rejectAll(err: Error): void {
    for (const slot of this.pending.values()) {
      slot.reject(err);
    }
    this.pending.clear();
  }
}

/**
 * Builds an encoder for the export. Throws when the engine cannot encode at
 * all — the caller reports it before FFmpeg is even spawned.
 */
export function createFrameEncoder(width: number, height: number, quality: number): FrameEncoder {
  if (!offscreenSupported()) {
    throw new Error('this system cannot encode video frames (no OffscreenCanvas)');
  }
  try {
    return new WorkerEncoder(quality);
  } catch {
    // Worker refused (blocked, or no module worker): still exportable.
    return new InlineEncoder(width, height, quality);
  }
}
