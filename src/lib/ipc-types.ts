/**
 * IPC contract between the Rust backend (`src-tauri/src/library.rs`,
 * `src-tauri/src/ytdlp/`) and the Svelte renderer.
 *
 * File with no imports at all: it stays usable everywhere (Vite ES on the web
 * side, svelte-check on the test side) without pulling in a dependency.
 */

/** A track of the local library (an audio file + its meta). */
export interface TrackMeta {
  /** YouTube video id (11 characters). */
  id: string;
  title: string;
  duration: number;
  /** Date added (epoch ms). */
  addedAt: number;
  /** Absolute path of the audio file. */
  file: string;
  /** Artist, when the source knows it (YouTube Music). Lyrics matching only. */
  artist?: string;
  /** Album, same conditions. */
  album?: string;
  /** Channel name, last-resort artist hint. */
  uploader?: string;
}

/** Current step during a download. */
export type ProgressStage = 'ytdlp' | 'audio';

/** What a pasted link points at. */
export type LinkKind = 'track' | 'playlist';

/** Result of reading a pasted link (pure: no network round trip). */
export interface LinkInfo {
  kind: LinkKind;
  /** Video id for a track, list id for a playlist. */
  id: string;
}

/** One entry of a playlist, before it is downloaded or played. */
export interface PlaylistEntry {
  /** YouTube video id (11 characters). */
  id: string;
  title: string;
  /** Seconds; 0 when the flat listing does not know it yet. */
  duration: number;
  /** Artist hint for the lyrics lookup (YouTube Music provides it). */
  artist?: string;
}

/** A whole playlist, in playlist order. */
export interface Playlist {
  id: string;
  title: string;
  entries: PlaylistEntry[];
}

/** A playlist saved on the machine the moment its link was read. */
export interface PlaylistMeta {
  id: string;
  title: string;
  /** Date first saved (epoch ms) — re-reading a list does not make it new. */
  addedAt: number;
  entries: PlaylistEntry[];
}

/** Progress pushed from the backend to the renderer. */
export interface DownloadProgress {
  stage: ProgressStage;
  /** 0..1, null when unknown (preparing…). */
  percent: number | null;
  /** Speed shown as-is, e.g. "2.41MiB/s". */
  speed?: string;
}

/** yt-dlp downloader state as seen from the backend. */
export interface YtdlpStatus {
  ready: boolean;
  path: string;
  /** true = binary installed by the app in its data folder. */
  managed: boolean;
  version: string;
}

/** Raw HTTP response from the backend (LRCLIB lyrics: no CORS in the WebView). */
export interface HttpReply {
  status: number;
  body: string;
}

/** What the video export renders: off-screen frames + the local audio file. */
export interface ExportRequest {
  /** Frame size and rate of the exported video. */
  width: number;
  height: number;
  fps: number;
  /** Track in the local library (the audio is muxed from its file). */
  trackId: string;
  /** Track title, reused for the output file name. */
  title: string;
}
