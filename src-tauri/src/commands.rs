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

/// Is this link a single track or a whole playlist? Pure, no network.
#[tauri::command]
pub fn link_info(url: String) -> Result<ytdlp::LinkInfo, String> {
    ytdlp::parse_link(&url).ok_or_else(|| "that does not look like a YouTube link".to_string())
}

/// Entries of a playlist, in playlist order (the renderer shuffles if asked).
#[tauri::command]
pub async fn playlist_entries(app: AppHandle, url: String) -> Result<ytdlp::Playlist, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let progress = |event: DownloadProgress| {
            let _ = app.emit("track:progress", event);
        };
        ytdlp::fetch_playlist(&url, &progress)
    })
    .await
    .map_err(|e| format!("playlist task failed: {e}"))?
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

/// Saves (or refreshes) a playlist once its link has been read.
#[tauri::command]
pub async fn save_playlist(
    playlist: crate::ytdlp::Playlist,
) -> Result<crate::playlists::PlaylistMeta, String> {
    tauri::async_runtime::spawn_blocking(move || crate::playlists::upsert(&playlist))
        .await
        .map_err(|e| format!("save task failed: {e}"))?
}

/// Saved playlists, most recent first.
#[tauri::command]
pub async fn list_playlists() -> Vec<crate::playlists::PlaylistMeta> {
    tauri::async_runtime::spawn_blocking(crate::playlists::list)
        .await
        .unwrap_or_default()
}

/// Removes a saved playlist, returning the remaining ones.
#[tauri::command]
pub async fn delete_playlist(id: String) -> Vec<crate::playlists::PlaylistMeta> {
    tauri::async_runtime::spawn_blocking(move || crate::playlists::delete(&id))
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

/// Open an external link in the user's default browser (author credit).
#[tauri::command]
pub async fn open_url(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::browser::open(&url))
        .await
        .map_err(|e| format!("open task failed: {e}"))?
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

/// Start a video export: FFmpeg spawns, returns the future file's path.
///
/// The renderer then streams JPEG frames through [`export_frame`] and ends
/// with [`export_finish`]. One export at a time.
#[tauri::command]
pub async fn export_begin(
    app: AppHandle,
    request: crate::export::ExportRequest,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::export::begin(&app, request))
        .await
        .map_err(|e| format!("export task failed: {e}"))?
}

/// One JPEG frame into the running export (raw bytes — no JSON encoding).
///
/// Deliberately synchronous-cheap: the bytes go onto a channel, the blocking
/// write to FFmpeg's stdin happens on the writer thread.
#[tauri::command]
pub fn export_frame(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    crate::export::push_frame(request.body())
}

/// Ends the video: closes FFmpeg's stdin, waits for the MP4 to finalize.
#[tauri::command]
pub async fn export_finish() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(crate::export::finish)
        .await
        .map_err(|e| format!("export task failed: {e}"))?
}

/// Aborts the running export (cancel button, app closing).
#[tauri::command]
pub async fn export_cancel() {
    tauri::async_runtime::spawn_blocking(crate::export::cancel)
        .await
        .ok();
}

/// LRCLIB request on the backend (the WebView makes no cross-origin call).
#[tauri::command]
pub async fn lyrics_request(path: String) -> Result<crate::lrclib::HttpReply, String> {
    tauri::async_runtime::spawn_blocking(move || crate::lrclib::get_lyrics(&path))
        .await
        .map_err(|e| format!("lyrics task failed: {e}"))?
}
