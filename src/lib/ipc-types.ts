/**
 * Contrat IPC entre le backend Rust (`src-tauri/src/library.rs`,
 * `ytdlp.rs`) et le renderer Svelte.
 *
 * Fichier sans aucun import : il reste utilisable partout (Vite ES côté web,
 * svelte-check côté tests) sans tirer de dépendance.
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

/** Progression poussée du backend vers le renderer. */
export interface DownloadProgress {
  stage: ProgressStage;
  /** 0..1, null quand inconnu (préparation…). */
  percent: number | null;
  /** Vitesse affichée telle quelle, ex. « 2.41MiB/s ». */
  speed?: string;
}

/** État du téléchargeur yt-dlp vu du backend. */
export interface YtdlpStatus {
  ready: boolean;
  path: string;
  /** true = binaire installé par l'app dans son dossier de données. */
  managed: boolean;
  version: string;
}

/** Réponse HTTP brute du backend (paroles LRCLIB : pas de CORS dans le WebView). */
export interface HttpReply {
  status: number;
  body: string;
}
