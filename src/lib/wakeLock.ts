/**
 * Keeps the screen from turning off during playback.
 *
 * Two paths, in this order:
 *   1. the browser's Screen Wake Lock API, when the WebView exposes it
 *      (WebView2 on Windows, recent Safari/WebKit);
 *   2. otherwise, the system inhibition of the Rust backend (`systemd-inhibit` on
 *      Linux, `caffeinate` on macOS) — essential under WebKitGTK, which
 *      does not implement the API.
 *
 * Neither of the two being guaranteed, any failure is silent: the work goes on.
 */

import { setKeepAwake } from './ipc';

interface WakeLockSentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener(type: string, listener: () => void): void;
}

interface WakeLockLike {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

/**
 * `wakeLock` is optional whatever lib.dom claims: WebKitGTK ships without it on
 * some distributions, and the code must fall back to the native path there.
 */
type NavigatorWithWakeLock = Omit<Navigator, 'wakeLock'> & { wakeLock?: WakeLockLike };

export class WakeLockController {
  private sentinel: WakeLockSentinelLike | null = null;
  private native = false;

  /** Request (or re-request) the screen lock. Never throws. */
  async acquire(): Promise<void> {
    try {
      const nav = navigator as NavigatorWithWakeLock;
      if (nav.wakeLock) {
        const sentinel = await nav.wakeLock.request('screen');
        sentinel.addEventListener('release', () => {
          if (this.sentinel === sentinel) {this.sentinel = null;}
        });
        this.sentinel = sentinel;
        return;
      }
    } catch {
      // Refused or insecure context: we try the system path.
      this.sentinel = null;
    }
    if (this.native) {return;}
    try {
      await setKeepAwake(true);
      this.native = true;
    } catch {
      this.native = false;
    }
  }

  /** Release the lock if we hold one. Never throws. */
  async release(): Promise<void> {
    const sentinel = this.sentinel;
    this.sentinel = null;
    try {
      await sentinel?.release();
    } catch {
      // Already released by the browser (hidden tab, locked device).
    }
    if (this.native) {
      this.native = false;
      try {
        await setKeepAwake(false);
      } catch {
        // Backend absent (web-only build): nothing to release.
      }
    }
  }
}
