//! Commands exposed to the renderer (typed Tauri IPC).
//!
//! Everything heavy — network, processes, disk — goes through `spawn_blocking`
//! so the window's event loop stays fluid during a download or an install.

use tauri::ipc::Response;
use tauri::{AppHandle, Emitter};

use crate::library::{self, TrackMeta};
use crate::ytdlp::{self, DownloadProgress, YtdlpStatus};

/// Download (or find in the library) a track from a YouTube link.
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

/// Audio bytes of one track (returned as a raw ArrayBuffer).
#[tauri::command]
pub async fn read_track(id: String) -> Result<Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || library::read_file(&id))
        .await
        .map_err(|e| format!("read task failed: {e}"))??;
    Ok(Response::new(bytes))
}

/// Local library, most recent first.
#[tauri::command]
pub async fn list_library() -> Vec<TrackMeta> {
    tauri::async_runtime::spawn_blocking(library::list)
        .await
        .unwrap_or_default()
}

/// Remove a track (audio and metadata), returning the remaining library.
#[tauri::command]
pub async fn delete_track(id: String) -> Vec<TrackMeta> {
    tauri::async_runtime::spawn_blocking(move || library::delete(&id))
        .await
        .unwrap_or_default()
}

/// Downloader state (ready, path, version).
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

/// Keep the screen awake during playback (no browser API on WebKitGTK).
#[tauri::command]
pub fn set_keep_awake(active: bool) {
    crate::awake::set(active);
}

/// Quit the app (Ctrl+Q shortcut).
///
/// There is no native menu bar: the renderer captures the shortcut and calls
/// this. `app.exit` triggers `RunEvent::Exit`, so sleep inhibition is released.
#[tauri::command]
pub fn quit(app: AppHandle) {
    app.exit(0);
}

/// Open the WebView inspector — development only (F12), no-op in release.
#[tauri::command]
pub fn open_devtools(window: tauri::WebviewWindow) {
    #[cfg(debug_assertions)]
    window.open_devtools();
    #[cfg(not(debug_assertions))]
    let _ = &window;
}

/// Can the app replace itself?
///
/// On Linux only the AppImage is replaceable (it lives outside the system tree,
/// and the updater rewrites the file pointed at by `APPIMAGE`). A `.deb`
/// installed in `/usr` cannot self-modify: the home screen then merely points at
/// the release instead of offering a button.
#[tauri::command]
pub fn self_update_supported() -> bool {
    cfg!(not(target_os = "linux")) || std::env::var_os("APPIMAGE").is_some()
}

/// LRCLIB request on the backend (the WebView makes no cross-origin call).
#[tauri::command]
pub async fn lyrics_request(path: String) -> Result<crate::lrclib::HttpReply, String> {
    tauri::async_runtime::spawn_blocking(move || crate::lrclib::get_lyrics(&path))
        .await
        .map_err(|e| format!("lyrics task failed: {e}"))?
}
