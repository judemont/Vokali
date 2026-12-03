//! VOKALI — shell Tauri.
//!
//! Le renderer Svelte fait tout le visible (WebGL, audio, paroles) ; ce crate
//! ne fournit que ce qu'un onglet ne peut pas : une fenêtre plein écran native,
//! yt-dlp, la bibliothèque locale et l'inhibition de veille.

mod awake;
mod commands;
mod http;
mod library;
mod paths;
mod selftest;
mod ytdlp;

use tauri::{Manager, RunEvent};

pub fn run() {
    // Avant toute initialisation GTK : le selftest doit tourner sans écran.
    if let Some(code) = selftest::maybe_run() {
        std::process::exit(code);
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Deuxième lancement : on ramène la fenêtre existante au premier plan.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                // Certains WM Linux ignorent `fullscreen` à la création.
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
            commands::quit,
            commands::open_devtools,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Vokali");

    app.run(|_app, event| {
        // L'inhibition de veille doit mourir avec l'app, sinon l'écran reste
        // allumé après une fermeture.
        if let RunEvent::Exit = event {
            awake::set(false);
        }
    });
}
