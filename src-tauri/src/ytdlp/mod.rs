//! The yt-dlp side of the shell: detection, verified self-install, download.
//!
//! Every operation here blocks by nature (network, process, disk), so the Tauri
//! commands run them on the blocking pool instead of the event loop.
//!
//! One module per concern:
//!   * [`platform`] — which official binary this OS and architecture needs;
//!   * `install`    — download, SHA256 check, atomic replace;
//!   * `source`     — YouTube link to a video id or a playlist id (pure, tested);
//!   * `download`   — the yt-dlp invocation, progress parsing, error wording;
//!   * `playlist`   — one flat listing of a playlist, no audio downloaded.

mod download;
mod install;
mod platform;
mod playlist;
mod source;

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

use crate::paths;

pub use download::download_track;
pub use playlist::{fetch as fetch_playlist, Playlist, PlaylistEntry};
pub(crate) use source::is_video_id;
pub use source::{parse_link, parse_video_id, LinkInfo};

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

/// A yt-dlp command with the switches every call needs.
///
/// Kept in one place so the download and the playlist listing can never
/// disagree about cookies or about the environment the binary runs in.
pub(crate) fn command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    // Optional cookies (VOKALI_COOKIES=path/to/cookies.txt), only when YouTube
    // insists on a sign-in for this network.
    if let Ok(cookies) = std::env::var("VOKALI_COOKIES") {
        let cookies = cookies.trim();
        if !cookies.is_empty() {
            cmd.arg("--cookies").arg(cookies);
        }
    }
    // Windows: no black console window in front of the app during a download.
    crate::proc::hide_console(&mut cmd);
    // Self-contained binary, but it must not see the bundle's loader path.
    crate::proc::system_loader_env(&mut cmd);
    cmd
}

/// Turn a raw yt-dlp failure into one calm sentence for the UI.
///
/// The full stderr is unusable on a TV: it is multi-line, partly in yt-dlp's
/// own vocabulary, and often repeats YouTube's boilerplate. Each known cause
/// gets a sentence the viewer can act on; anything else keeps a short excerpt
/// so a new failure mode stays diagnosable.
pub(crate) fn prettify_error(message: &str) -> String {
    let lower = message.to_lowercase();
    let has = |needle: &str| lower.contains(needle);
    if has("age-restricted") || has("age restricted") || has("confirm your age") {
        return "this video is age-restricted — try another link".to_string();
    }
    if has("sign in to confirm") || has("not a bot") {
        return "youtube is asking for a sign-in (anti-bot check) — retry in a moment, or export cookies from a logged-in session".to_string();
    }
    if has("private") || has("unavailable") || has("removed") {
        return "this video is private or unavailable — try another link".to_string();
    }
    if has("no video formats") || has("requested format is not available") {
        return "no audio stream available for this video — try another link".to_string();
    }
    if has("live event will begin") || has("is live") {
        return "live streams cannot be analyzed — use a finished video".to_string();
    }
    let snippet: String = message.trim().chars().take(140).collect();
    format!("the download failed — {snippet}")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prettifies_errors() {
        assert_eq!(
            prettify_error("ERROR: This video is age-restricted"),
            "this video is age-restricted — try another link"
        );
        assert!(prettify_error("boom").starts_with("the download failed — boom"));
    }
}
