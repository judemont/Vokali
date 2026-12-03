//! Chemins de données de l'app.
//!
//! Tauri range ses données dans `<config>/<identifier>` — mais l'app Electron
//! précédente utilisait `<config>/Vokali`, où vivent les téléchargements et le
//! yt-dlp déjà installés. On réutilise donc ce dossier s'il existe : la
//! bibliothèque et le binaire survivent à la migration, sans copie.

use std::env;
use std::path::PathBuf;

/// Identifiant de bundle (doit correspondre à `tauri.conf.json`).
pub const APP_ID: &str = "coffee.jdm.vokali";

/// Dossier utilisé par la version Electron.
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
    // XDG_CONFIG_HOME doit être absolu pour être pris en compte (spec XDG).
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

/// Racine des données de l'app.
pub fn data_dir() -> PathBuf {
    let base = base_dir();
    let legacy = base.join(LEGACY_NAME);
    // Migration douce : si l'ancien dossier contient déjà quelque chose
    // d'exploitable, on continue dessus plutôt que de repartir de zéro.
    if legacy.join("tracks").is_dir() || legacy.join("bin").is_dir() {
        return legacy;
    }
    base.join(APP_ID)
}

pub fn tracks_dir() -> PathBuf {
    data_dir().join("tracks")
}

pub fn bin_dir() -> PathBuf {
    data_dir().join("bin")
}

/// Binaire yt-dlp installé par l'app.
pub fn managed_ytdlp() -> PathBuf {
    bin_dir().join(if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" })
}

/// Version du binaire installé (évite un appel à chaque démarrage).
pub fn ytdlp_version_file() -> PathBuf {
    bin_dir().join("version.txt")
}
