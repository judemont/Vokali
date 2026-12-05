//! App data paths.
//!
//! Tauri stores its data in `<config>/<identifier>` — but the previous Electron
//! app used `<config>/Vokali`, where the downloads and the already installed
//! yt-dlp live. So we reuse that folder when it exists: the library and the
//! binary survive the migration, without a copy.

use std::env;
use std::path::PathBuf;

/// Bundle identifier (must match `tauri.conf.json`).
pub const APP_ID: &str = "coffee.jdm.vokali";

/// Folder used by the Electron version.
const LEGACY_NAME: &str = "Vokali";

#[cfg(target_os = "windows")]
fn base_dir() -> PathBuf {
    match env::var_os("APPDATA") {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from("."),
    }
}

#[cfg(target_os = "macos")]
fn base_dir() -> PathBuf {
    match env::var_os("HOME") {
        Some(home) => PathBuf::from(home).join("Library/Application Support"),
        None => PathBuf::from("."),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn base_dir() -> PathBuf {
    // XDG_CONFIG_HOME must be absolute to be honored (XDG spec).
    if let Some(xdg) = env::var_os("XDG_CONFIG_HOME") {
        let dir = PathBuf::from(xdg);
        if dir.is_absolute() {
            return dir;
        }
    }
    match env::var_os("HOME") {
        Some(home) => PathBuf::from(home).join(".config"),
        None => PathBuf::from("."),
    }
}

/// Root of the app data.
pub fn data_dir() -> PathBuf {
    let base = base_dir();
    let legacy = base.join(LEGACY_NAME);
    // Soft migration: if the old folder already contains something usable,
    // we keep using it rather than starting from scratch.
    if legacy.join("tracks").is_dir() || legacy.join("bin").is_dir() {
        return legacy;
    }
    base.join(APP_ID)
}

pub fn tracks_dir() -> PathBuf {
    data_dir().join("tracks")
}

/// Saved playlists (one JSON per list, cf. playlists.rs).
pub fn playlists_dir() -> PathBuf {
    data_dir().join("playlists")
}

pub fn bin_dir() -> PathBuf {
    data_dir().join("bin")
}

/// yt-dlp binary installed by the app.
pub fn managed_ytdlp() -> PathBuf {
    bin_dir().join(if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    })
}

/// Version of the installed binary (avoids a call on every startup).
pub fn ytdlp_version_file() -> PathBuf {
    bin_dir().join("version.txt")
}
