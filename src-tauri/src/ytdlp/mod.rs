//! The yt-dlp side of the shell: detection, verified self-install, download.
//!
//! Every operation here blocks by nature (network, process, disk), so the Tauri
//! commands run them on the blocking pool instead of the event loop.
//!
//! One module per concern:
//!   * [`platform`] — which official binary this OS and architecture needs;
//!   * `install`    — download, SHA256 check, atomic replace;
//!   * `source`     — YouTube link to video id (pure, unit-tested);
//!   * `download`   — the yt-dlp invocation, progress parsing, error wording.

mod download;
mod install;
mod platform;
mod source;

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

use crate::paths;

pub use download::download_track;
pub use source::parse_video_id;

/// Which fetch a progress event belongs to.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    /// The yt-dlp binary itself, installed on first launch.
    Ytdlp,
    /// The audio track.
    Audio,
}

/// Progress pushed to the renderer while a fetch runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub stage: Stage,
    /// 0..1, `None` while the size is still unknown (preparing…).
    pub percent: Option<f64>,
    /// Raw speed string, displayed as is (for example "2.41MiB/s").
    pub speed: Option<String>,
}

impl DownloadProgress {
    /// Progress of the binary download (the audio one carries a speed).
    pub fn binary(percent: Option<f64>) -> Self {
        Self {
            stage: Stage::Ytdlp,
            percent,
            speed: None,
        }
    }

    /// Progress of the track download.
    pub fn audio(percent: f64, speed: Option<String>) -> Self {
        Self {
            stage: Stage::Audio,
            percent: Some(percent),
            speed,
        }
    }
}

/// Downloader state, as the renderer displays it.
#[derive(Debug, Clone, Serialize)]
pub struct YtdlpStatus {
    pub ready: bool,
    pub path: String,
    pub managed: bool,
    pub version: String,
}

/// Callback receiving progress. Taken by reference: nothing is ever cloned.
pub type Progress<'a> = &'a dyn Fn(DownloadProgress);

/// A usable yt-dlp: `VOKALI_YTDLP` first, then the binary the app manages.
pub fn find() -> Option<PathBuf> {
    if let Some(from_env) = std::env::var_os("VOKALI_YTDLP") {
        let candidate = PathBuf::from(from_env);
        if platform::is_executable(&candidate) {
            return Some(candidate);
        }
    }
    let managed = paths::managed_ytdlp();
    platform::is_executable(&managed).then_some(managed)
}

/// `yt-dlp --version`, or "unknown" when the binary cannot answer.
pub(crate) fn version_of(bin: &Path) -> String {
    let mut probe = Command::new(bin);
    probe.arg("--version");
    crate::proc::system_loader_env(&mut probe);
    match probe.output() {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).trim().to_string(),
        _ => "unknown".to_string(),
    }
}

/// What the home screen shows about the downloader.
pub fn status() -> YtdlpStatus {
    match find() {
        Some(bin) => YtdlpStatus {
            ready: true,
            managed: bin == paths::managed_ytdlp(),
            version: version_of(&bin),
            path: bin.to_string_lossy().into_owned(),
        },
        None => YtdlpStatus {
            ready: false,
            path: String::new(),
            managed: false,
            version: "none".to_string(),
        },
    }
}

/// Guarantee a runnable yt-dlp, installing it on first launch.
pub fn ensure(progress: Progress<'_>) -> Result<PathBuf, String> {
    if let Some(found) = find() {
        return Ok(found);
    }
    progress(DownloadProgress::binary(None));
    install::install(progress)?;
    Ok(paths::managed_ytdlp())
}
