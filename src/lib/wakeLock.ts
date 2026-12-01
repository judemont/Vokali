/**
 * Screen Wake Lock API wrapper with graceful fallback.
 * Keeps a TV from going to sleep while the visualizer runs.
 * The API is optional everywhere: if it is missing or refused (insecure
 * context, battery saver, unsupported browser), the piece simply runs on.
 */

interface WakeLockSentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener(type: string, listener: () => void): void;
}

interface WakeLockLike {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

type NavigatorWithWakeLock = Navigator & { wakeLock?: WakeLockLike };

export class WakeLockController {
  private sentinel: WakeLockSentinelLike | null = null;

  /** Request (or re-request) the screen lock. Never throws. */
  async acquire(): Promise<void> {
    try {
      const nav = navigator as NavigatorWithWakeLock;
      if (!nav.wakeLock) return;
      const sentinel = await nav.wakeLock.request('screen');
      sentinel.addEventListener('release', () => {
        if (this.sentinel === sentinel) this.sentinel = null;
      });
      this.sentinel = sentinel;
    } catch {
      // Denied, unsupported or insecure context — run without the lock.
      this.sentinel = null;
    }
  }

  /** Release the lock if we hold one. Never throws. */
  async release(): Promise<void> {
    const sentinel = this.sentinel;
    this.sentinel = null;
    try {
      await sentinel?.release();
    } catch {
      // Already released by the browser (tab hidden, device locked) — fine.
    }
  }
}
