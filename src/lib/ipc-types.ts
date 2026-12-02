/**
 * Types partagés entre le main Electron et le renderer (Svelte).
 *
 * Fichier volontairement sans aucun import : il doit rester utilisable des
 * deux côtés (esbuild CJS pour electron/, Vite ES pour src/) sans tirer de
 * dépendances. C'est le contrat IPC de l'app, en un seul endroit.
 */

/** Une piste de la bibliothèque locale (un fichier audio + sa méta). */
export interface TrackMeta {
  /** Id vidéo YouTube (11 caractères). */
  id: string;
  title: string;
  duration: number;
  /** Date d'ajout (epoch ms). */
  addedAt: number;
  /** Chemin absolu du fichier audio. */
  file: string;
}

/** Étape en cours pendant un téléchargement. */
export type ProgressStage = 'ytdlp' | 'audio';

/** Progression poussée du main vers le renderer. */
export interface DownloadProgress {
  stage: ProgressStage;
  /** 0..1, null quand inconnu (préparation…). */
  percent: number | null;
  /** Vitesse affichée telle quelle, ex. « 2.41MiB/s ». */
  speed?: string;
}

/** État du téléchargeur yt-dlp vu du main. */
export interface YtdlpStatus {
  ready: boolean;
  path: string;
  /** true = binaire installé par l'app dans userData. */
  managed: boolean;
  version: string;
}

/** API exposée par le preload sur window.vokali. */
export interface VokaliApi {
  platform: NodeJS.Platform;
  downloadTrack(url: string): Promise<TrackMeta>;
  readTrack(id: string): Promise<Uint8Array>;
  listLibrary(): Promise<TrackMeta[]>;
  deleteTrack(id: string): Promise<TrackMeta[]>;
  ytdlpStatus(): Promise<YtdlpStatus>;
  onDownloadProgress(cb: (p: DownloadProgress) => void): () => void;
  onFocusInput(cb: () => void): () => void;
}
