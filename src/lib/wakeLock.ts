/**
 * Empêche l'écran de s'éteindre pendant la lecture.
 *
 * Deux chemins, dans cet ordre :
 *   1. la Screen Wake Lock API du navigateur, quand le WebView l'expose
 *      (WebView2 sur Windows, Safari/WebKit récents) ;
 *   2. sinon, l'inhibition système du backend Rust (`systemd-inhibit` sur
 *      Linux, `caffeinate` sur macOS) — indispensable sous WebKitGTK, qui
 *      n'implémente pas l'API.
 *
 * Aucun des deux n'étant garanti, tout échec est silencieux : l'œuvre continue.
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

type NavigatorWithWakeLock = Navigator & { wakeLock?: WakeLockLike };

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
          if (this.sentinel === sentinel) this.sentinel = null;
        });
        this.sentinel = sentinel;
        return;
      }
    } catch {
      // Refusée ou contexte non sécurisé : on tente la voie système.
      this.sentinel = null;
    }
    if (this.native) return;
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
      // Déjà relâchée par le navigateur (onglet caché, appareil verrouillé).
    }
    if (this.native) {
      this.native = false;
      try {
        await setKeepAwake(false);
      } catch {
        // Backend absent (build web seul) : rien à relâcher.
      }
    }
  }
}
