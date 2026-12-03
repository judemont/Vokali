//! Commandes exposées au renderer (IPC typé Tauri).
//!
//! Toutes les opérations lourdes (réseau, process, disque) passent par
//! `spawn_blocking` : la boucle d'événements de la fenêtre reste fluide même
//! pendant un téléchargement ou une installation de yt-dlp.

use tauri::ipc::Response;
use tauri::{AppHandle, Emitter};

use crate::library::{self, TrackMeta};
use crate::ytdlp::{self, DownloadProgress, YtdlpStatus};

/// Télécharge (ou retrouve en bibliothèque) une piste depuis un lien YouTube.
#[tauri::command]
pub async fn download_track(app: AppHandle, url: String) -> Result<TrackMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let progress = |event: DownloadProgress| {
            let _ = app.emit("track:progress", event);
        };
        ytdlp::download_track(&url, &progress)
    })
    .await
    .map_err(|e| format!("download task failed: {e}"))?
}

/// Octets du fichier audio d'une piste (renvoyés en ArrayBuffer brut).
#[tauri::command]
pub async fn read_track(id: String) -> Result<Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || library::read_file(&id))
        .await
        .map_err(|e| format!("read task failed: {e}"))??;
    Ok(Response::new(bytes))
}

/// Bibliothèque locale, plus récentes d'abord.
#[tauri::command]
pub async fn list_library() -> Vec<TrackMeta> {
    tauri::async_runtime::spawn_blocking(library::list)
        .await
        .unwrap_or_default()
}

/// Supprime une piste (audio + méta), renvoie la bibliothèque restante.
#[tauri::command]
pub async fn delete_track(id: String) -> Vec<TrackMeta> {
    tauri::async_runtime::spawn_blocking(move || library::delete(&id))
        .await
        .unwrap_or_default()
}

/// État du téléchargeur (prêt, chemin, version).
#[tauri::command]
pub async fn ytdlp_status() -> YtdlpStatus {
    tauri::async_runtime::spawn_blocking(ytdlp::status)
        .await
        .unwrap_or(YtdlpStatus {
            ready: false,
            path: String::new(),
            managed: false,
            version: "none".to_string(),
        })
}

/// Empêche l'écran de s'éteindre pendant la lecture (sans API navigateur).
#[tauri::command]
pub fn set_keep_awake(active: bool) {
    crate::awake::set(active);
}

/// Quitte l'application (raccourci Ctrl+Q).
///
/// L'app n'a plus de barre de menu native : les raccourcis sont captés par le
/// renderer, qui appelle cette commande. `app.exit` déclenche `RunEvent::Exit`,
/// donc la veille est bien rendue au système.
#[tauri::command]
pub fn quit(app: AppHandle) {
    app.exit(0);
}

/// Ouvre l'inspecteur du WebView — développement uniquement (F12), no-op en
/// build de production.
#[tauri::command]
pub fn open_devtools(window: tauri::WebviewWindow) {
    #[cfg(debug_assertions)]
    window.open_devtools();
    #[cfg(not(debug_assertions))]
    let _ = &window;
}

/// Requête LRCLIB côté backend (le WebView ne fait aucun appel cross-origin).
#[tauri::command]
pub async fn lyrics_request(path: String) -> Result<crate::http::HttpReply, String> {
    tauri::async_runtime::spawn_blocking(move || crate::http::get_lyrics(&path))
        .await
        .map_err(|e| format!("lyrics task failed: {e}"))?
}
