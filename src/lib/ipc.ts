/**
 * VOKALI — typed bridge to the Rust backend (Tauri).
 *
 * The whole renderer goes through this module: no direct `invoke` in the
 * components. The contract is deliberately minimal — the shell only does what
 * a tab cannot do (fullscreen window, yt-dlp, library,
 * wake lock); analysis, rendering and lyrics live on the web side.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import type {
  DownloadProgress,
  ExportRequest,
  HttpReply,
  LinkInfo,
  Playlist,
  PlaylistMeta,
  TrackMeta,
  YtdlpStatus
} from './ipc-types';

export type {
  DownloadProgress,
  ExportRequest,
  HttpReply,
  LinkInfo,
  Playlist,
  PlaylistEntry,
  PlaylistMeta,
  TrackMeta,
  YtdlpStatus
} from './ipc-types';

/** Are we really inside the desktop shell (and not a bare tab)? */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Download (or find again in the library) a track from a YouTube link. */
export function downloadTrack(url: string): Promise<TrackMeta> {
  return invoke<TrackMeta>('download_track', { url });
}

/** Bytes of the audio file, ready for decodeAudioData. */
export function readTrack(id: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>('read_track', { id });
}

/** Local library, most recent first. */
export function listLibrary(): Promise<TrackMeta[]> {
  return invoke<TrackMeta[]>('list_library');
}

/** Delete a track (audio + meta), returns the remaining library. */
export function deleteTrack(id: string): Promise<TrackMeta[]> {
  return invoke<TrackMeta[]>('delete_track', { id });
}

/** Downloader state (ready, path, version). */
export function ytdlpStatus(): Promise<YtdlpStatus> {
  return invoke<YtdlpStatus>('ytdlp_status');
}

/** A track, or a playlist? Pure classification of the pasted link. */
export function linkInfo(url: string): Promise<LinkInfo> {
  return invoke<LinkInfo>('link_info', { url });
}

/** Entries of a playlist, in playlist order (no audio downloaded yet). */
export function playlistEntries(url: string): Promise<Playlist> {
  return invoke<Playlist>('playlist_entries', { url });
}

/** Saves (or refreshes) a playlist once its link has been read. */
export function savePlaylist(playlist: Playlist): Promise<PlaylistMeta> {
  return invoke<PlaylistMeta>('save_playlist', { playlist });
}

/** Saved playlists, most recent first. */
export function listPlaylists(): Promise<PlaylistMeta[]> {
  return invoke<PlaylistMeta[]>('list_playlists');
}

/** Removes a saved playlist, returning the remaining ones. */
export function deletePlaylist(id: string): Promise<PlaylistMeta[]> {
  return invoke<PlaylistMeta[]>('delete_playlist', { id });
}

/** Keep the screen from turning off (system solution, cf. awake.rs). */
export async function setKeepAwake(active: boolean): Promise<void> {
  await invoke('set_keep_awake', { active });
}

/**
 * GET on the LRCLIB API, executed by the Rust backend.
 * The WebView makes no cross-origin call: no CORS, no CSP, no
 * `User-Agent` header (forbidden by WebKit) to handle.
 */
export function lyricsRequest(path: string): Promise<HttpReply> {
  return invoke<HttpReply>('lyrics_request', { path });
}

/** Progress of the current download; returns the stop function. */
export function onDownloadProgress(cb: (p: DownloadProgress) => void): () => void {
  const pending = listen<DownloadProgress>('track:progress', (event) => { cb(event.payload); });
  return () => {
    void pending.then((unlisten) => { unlisten(); });
  };
}

/** Quit the application (Ctrl+Q — no more native menu bar). */
export async function quitApp(): Promise<void> {
  await invoke('quit');
}

/** WebView inspector (F12): no effect outside a development build. */
export async function openDevtools(): Promise<void> {
  await invoke('open_devtools');
}

/**
 * Opens an external link in the system browser.
 *
 * The WebView cannot navigate to a foreign site (Tauri blocks it, and a popup
 * would open empty), so the URL is handed to the desktop's own handler. In a
 * plain tab (`npm run dev:web`) a normal new tab still works.
 */
export function openExternal(url: string): void {
  if (isDesktop()) {
    void invoke('open_url', { url });
    return;
  }
  window.open(url, '_blank', 'noopener');
}

/**
 * Can the app replace itself? True for the AppImage, false for a
 * `.deb` installed by the system (and outside desktop).
 */
export function selfUpdateSupported(): Promise<boolean> {
  return invoke<boolean>('self_update_supported');
}

// ── video export ─────────────────────────────────────────────────────────────
// One FFmpeg process per export: begin, then one raw invoke per JPEG frame
// (the bytes go straight through IPC — no JSON encoding), then finish.

/** Spawns FFmpeg; resolves with the path of the future MP4. */
export function exportBegin(request: ExportRequest): Promise<string> {
  return invoke<string>('export_begin', { request });
}

/** Streams one JPEG frame into the running export. */
export function exportFrame(jpeg: Uint8Array): Promise<void> {
  return invoke('export_frame', jpeg);
}

/** Ends the video (last frame already sent); resolves with the final path. */
export function exportFinish(): Promise<string> {
  return invoke<string>('export_finish');
}

/** Aborts the running export. */
export async function exportCancel(): Promise<void> {
  await invoke('export_cancel');
}
