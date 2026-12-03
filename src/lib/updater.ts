/**
 * VOKALI — signed updates, renderer side.
 *
 * The Rust shell queries `latest.json` (published in the GitHub releases),
 * verifies the minisign signature of the bundle then installs it. This module
 * only orchestrates: when to check, what to show, when to restart.
 *
 * None of this exists in a tab nor in `tauri dev`: outside desktop, or
 * outside a production build, `checkUpdate` returns `null` and the home screen stays quiet.
 */

import { isDesktop, selfUpdateSupported } from './ipc';

/** A released version more recent than the one running. */
export interface UpdateInfo {
  version: string;
  /** Can the app install itself on its own (AppImage, NSIS)? */
  selfUpdate: boolean;
}

/** Progress of an installation, pushed to the caller frame by frame. */
export type UpdateProgress =
  | { phase: 'downloading'; percent: number | null }
  | { phase: 'installing' };

/** Released version more recent, or null (up to date, offline, no release). */
export async function checkUpdate(): Promise<UpdateInfo | null> {
  if (!isDesktop() || !import.meta.env.PROD) {return null;}
  try {
    const [{ check }, selfUpdate] = await Promise.all([
      import('@tauri-apps/plugin-updater'),
      selfUpdateSupported().catch(() => false)
    ]);
    const update = await check();
    if (!update) {return null;}
    const version = update.version;
    // `Update` holds a handle on the Rust side: we release it since we do not
    // install it now.
    await update.close().catch(() => undefined);
    return { version, selfUpdate };
  } catch {
    // No network, no release yet, malformed tag: we stay quiet.
    return null;
  }
}

/**
 * Downloads, installs then relaunches the app.
 *
 * Every byte is verified against the minisign key of `tauri.conf.json`: a
 * hijacked `latest.json` cannot inject a binary. Throws a
 * readable error (shown as-is) on failure.
 *
 * Returns `false` when there was finally nothing to install (release
 * withdrawn between the check and the click); only returns `true` once the
 * new binary is in place, just before the restart.
 */
export async function installUpdate(onProgress: (progress: UpdateProgress) => void): Promise<boolean> {
  const { check } = await import('@tauri-apps/plugin-updater');
  const update = await check().catch((error: unknown) => {
    throw new Error(`could not reach the update server (${describe(error)})`, { cause: error });
  });
  if (!update) {return false;}

  let total = 0;
  let received = 0;
  await update.downloadAndInstall(
    (event) => {
      switch (event.event) {
        case 'Started':
          total = event.data.contentLength ?? 0;
          onProgress({ phase: 'downloading', percent: total > 0 ? 0 : null });
          break;
        case 'Progress':
          received += event.data.chunkLength;
          onProgress({
            phase: 'downloading',
            percent: total > 0 ? Math.min(1, received / total) : null
          });
          break;
        case 'Finished':
          onProgress({ phase: 'installing' });
          break;
      }
    },
    // The plugin sets no timeout by default: without this, a dead connection
    // would leave the badge on "updating" indefinitely. 15 min for 165 MB
    // lets ADSL through while cutting off the stalls.
    { timeout: 900_000 }
  );

  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
  return true;
}

/** Short, jargon-free message for the UI (Tauri errors = raw strings). */
function describe(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}…` : oneLine;
}
