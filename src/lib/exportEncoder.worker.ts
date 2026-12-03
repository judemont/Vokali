/**
 * The export's JPEG encoder, as a Worker.
 *
 * It owns the OffscreenCanvas the frames are drawn on, so the compression
 * happens on this thread while the UI thread paints the next frame. Nothing
 * here knows about the export itself: one bitmap in, one JPEG out.
 *
 * `config.ts` has the quality; `exportEncoder.ts` has the protocol types.
 */

import type { EncodeFrameRequest, EncodeReply, EncodeRequest } from './exportEncoder';

/**
 * The worker scope, described by hand: the project compiles against the DOM
 * lib (the app is a window), where `DedicatedWorkerGlobalScope` does not
 * exist, and `Window.postMessage` has a different signature.
 */
interface WorkerScope {
  postMessage(message: EncodeReply, transfer: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<EncodeRequest>) => void): void;
}

const scope = self as unknown as WorkerScope;

let quality = 0.85;
/** Canvases kept for reuse: each frame takes one, gives it back when encoded. */
const idle: OffscreenCanvas[] = [];

/**
 * A canvas of the requested size. Frames can share one canvas because
 * `convertToBlob` snapshots the drawing at call time — but two encodes may be
 * in flight at once, so each takes its own.
 */
function acquire(width: number, height: number): OffscreenCanvas {
  const canvas = idle.pop() ?? new OffscreenCanvas(width, height);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  return canvas;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function encodeFrame(request: EncodeFrameRequest): Promise<void> {
  const startedAt = performance.now();
  let canvas: OffscreenCanvas | null = null;
  try {
    canvas = acquire(request.width, request.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('the export canvas could not be created');
    }
    ctx.drawImage(request.bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const jpeg = await blob.arrayBuffer();
    const reply: EncodeReply = { frame: request.frame, jpeg, encodeMs: performance.now() - startedAt };
    scope.postMessage(reply, [jpeg]);
  } catch (err) {
    const reply: EncodeReply = { frame: request.frame, error: errorMessage(err) };
    scope.postMessage(reply, []);
  } finally {
    // The bitmap was transferred to us; it is ours to release.
    request.bitmap.close();
    if (canvas) {
      idle.push(canvas);
    }
  }
}

scope.addEventListener('message', (event) => {
  const request = event.data;
  if (request.kind === 'config') {
    quality = request.quality;
    return;
  }
  void encodeFrame(request);
});
