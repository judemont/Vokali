//! VOKALI — Tauri shell.
//!
//! The Svelte renderer does everything visible (WebGL, audio, lyrics); this
//! crate only provides what a tab cannot: a native full-screen window, yt-dlp,
//! the local library and sleep inhibition.

mod awake;
mod browser;
mod commands;
mod export;
mod library;
mod lrclib;
mod paths;
mod proc;
mod selftest;
mod ytdlp;

use tauri::{Manager, RunEvent};

pub fn run() {
    // Before any GTK initialisation: the self-test must run without a display.
    if let Some(code) = selftest::maybe_run() {
        std::process::exit(code);
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Second launch: bring the existing window back to the front.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                // Some Linux window managers ignore `fullscreen` at creation.
                let _ = window.set_fullscreen(true);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::download_track,
            commands::read_track,
            commands::list_library,
            commands::delete_track,
            commands::ytdlp_status,
            commands::set_keep_awake,
            commands::lyrics_request,
            commands::self_update_supported,
            commands::quit,
            commands::open_devtools,
            commands::open_url,
            commands::export_begin,
            commands::export_frame,
            commands::export_finish,
            commands::export_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Vokali");

    app.run(|_app, event| {
        // Sleep inhibition must die with the app, otherwise the screen stays
        // awake after the window is gone.
        if let RunEvent::Exit = event {
            awake::set(false);
            // A running export dies with the app, never a stray FFmpeg.
            export::cancel();
        }
    });
}
