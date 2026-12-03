/**
 * VOKALI — pont typé vers le backend Rust (Tauri).
 *
 * Tout le renderer passe par ce module : aucun `invoke` direct dans les
 * composants. Le contrat est volontairement minimal — le shell ne fait que ce
 * qu'un onglet ne peut pas faire (fenêtre plein écran, yt-dlp, bibliothèque,
 * veille) ; l'analyse, le rendu et les paroles vivent côté web.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import type { DownloadProgress, HttpReply, TrackMeta, YtdlpStatus } from './ipc-types';

export type { DownloadProgress, HttpReply, TrackMeta, YtdlpStatus } from './ipc-types';

/** Sommes-nous bien dans la coquille desktop (et pas un onglet nu) ? */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Télécharge (ou retrouve en bibliothèque) une piste depuis un lien YouTube. */
export function downloadTrack(url: string): Promise<TrackMeta> {
  return invoke<TrackMeta>('download_track', { url });
}

/** Octets du fichier audio, prêts pour decodeAudioData. */
export function readTrack(id: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>('read_track', { id });
}

/** Bibliothèque locale, plus récentes d'abord. */
export function listLibrary(): Promise<TrackMeta[]> {
  return invoke<TrackMeta[]>('list_library');
}

/** Supprime une piste (audio + méta), renvoie la bibliothèque restante. */
export function deleteTrack(id: string): Promise<TrackMeta[]> {
  return invoke<TrackMeta[]>('delete_track', { id });
}

/** État du téléchargeur (prêt, chemin, version). */
export function ytdlpStatus(): Promise<YtdlpStatus> {
  return invoke<YtdlpStatus>('ytdlp_status');
}

/** Empêche l'écran de s'éteindre (solution système, cf. awake.rs). */
export function setKeepAwake(active: boolean): Promise<void> {
  return invoke<void>('set_keep_awake', { active });
}

/**
 * GET sur l'API LRCLIB, exécuté par le backend Rust.
 * Le WebView ne fait aucun appel cross-origin : ni CORS, ni CSP, ni en-tête
 * `User-Agent` (interdit par WebKit) à gérer.
 */
export function lyricsRequest(path: string): Promise<HttpReply> {
  return invoke<HttpReply>('lyrics_request', { path });
}

/** Progression du téléchargement en cours ; renvoie la fonction stop. */
export function onDownloadProgress(cb: (p: DownloadProgress) => void): () => void {
  const pending = listen<DownloadProgress>('track:progress', (event) => cb(event.payload));
  return () => {
    void pending.then((unlisten) => unlisten());
  };
}

/** Quitte l'application (Ctrl+Q — plus de barre de menu native). */
export function quitApp(): Promise<void> {
  return invoke<void>('quit');
}

/** Inspecteur du WebView (F12) : sans effet hors build de développement. */
export function openDevtools(): Promise<void> {
  return invoke<void>('open_devtools');
}
