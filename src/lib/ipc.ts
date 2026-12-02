/**
 * VOKALI — pont typé vers le processus main (Electron).
 *
 * Tout le renderer passe par ce module : aucun `window.vokali` direct dans
 * les composants. Si l'API du preload manque (page ouverte dans un navigateur
 * classique, ou build cassé), on échoue avec un message clair plutôt qu'un
 * `undefined is not a function` au milieu d'une soirée.
 */

import type { DownloadProgress, TrackMeta, VokaliApi, YtdlpStatus } from './ipc-types';

declare global {
  interface Window {
    vokali?: VokaliApi;
  }
}

function api(): VokaliApi {
  if (typeof window !== 'undefined' && window.vokali) return window.vokali;
  throw new Error(
    'the Vokali desktop bridge is missing — this build must run inside the app, not a browser'
  );
}

/** Le main peut-il répondre ? (toujours vrai dans l'app) */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && window.vokali !== undefined;
}

/** Télécharge (ou retrouve en bibliothèque) une piste depuis un lien YouTube. */
export function downloadTrack(url: string): Promise<TrackMeta> {
  return api().downloadTrack(url);
}

/** Octets du fichier audio, prêts pour decodeAudioData. */
export function readTrack(id: string): Promise<Uint8Array> {
  return api().readTrack(id);
}

/** Bibliothèque locale, plus récentes d'abord. */
export function listLibrary(): Promise<TrackMeta[]> {
  return api().listLibrary();
}

/** Supprime une piste (audio + méta), renvoie la bibliothèque restante. */
export function deleteTrack(id: string): Promise<TrackMeta[]> {
  return api().deleteTrack(id);
}

/** État du téléchargeur (prêt, chemin, version). */
export function ytdlpStatus(): Promise<YtdlpStatus> {
  return api().ytdlpStatus();
}

/** Progression du téléchargement en cours ; renvoie la fonction stop. */
export function onDownloadProgress(cb: (p: DownloadProgress) => void): () => void {
  return api().onDownloadProgress(cb);
}

/** Ctrl+N côté app : demande au renderer de ramener l'écran d'accueil. */
export function onFocusInput(cb: () => void): () => void {
  return api().onFocusInput(cb);
}

/** Plateforme, pour ajuster les libellés si besoin (ex. raccourcis). */
export function platform(): NodeJS.Platform {
  return api().platform;
}
