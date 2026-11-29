interface WakeLockSentinelLike {
  released: boolean;
  addEventListener(type: string, listener: () => void): void;
}

interface WakeLockNav {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

let sentinel: WakeLockSentinelLike | null = null;

export async function requestWakeLock(): Promise<void> {
  const nav = navigator as Navigator & WakeLockNav;
  try {
    sentinel = (await nav.wakeLock?.request('screen')) ?? null;
    if (sentinel) {
      sentinel.addEventListener('release', () => {
        sentinel = null;
        document.addEventListener('visibilitychange', relockOnVisible, {
          once: true,
        });
      });
    }
  } catch {
    // Not supported or denied — visuals still run.
  }
}

function relockOnVisible(): void {
  if (document.visibilityState === 'visible') {
    void requestWakeLock();
  }
}
