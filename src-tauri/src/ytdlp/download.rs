//! One yt-dlp run: spawn it, parse its progress, read its metadata, store the
//! track in the local library.

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{ensure, parse_video_id, DownloadProgress, Progress};
use crate::library::{self, TrackMeta};
use crate::paths;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Turn a raw yt-dlp failure into one calm sentence for the UI.
///
/// The full stderr is unusable on a TV: it is multi-line, partly in yt-dlp's
/// own vocabulary, and often repeats YouTube's boilerplate. Each known cause
/// gets a sentence the viewer can act on; anything else keeps a short excerpt
/// so a new failure mode stays diagnosable.
fn prettify_error(message: &str) -> String {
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

/// Progress line: `[download]  12.3% of 3.42MiB at 1.2MiB/s ETA 00:02`.
fn parse_progress_line(line: &str) -> Option<(f64, Option<String>)> {
    let marker = line.find("[download]")?;
    let rest = line[marker + "[download]".len()..].trim_start();
    let pct_end = rest.find('%')?;
    let percent: f64 = rest[..pct_end].trim().parse().ok()?;
    let speed = rest[pct_end..].find(" at ").and_then(|i| {
        rest[pct_end + i + 4..]
            .split_whitespace()
            .next()
            .map(str::to_string)
    });
    Some((percent / 100.0, speed))
}

/// Values yt-dlp writes when a field is absent ("NA", "N/A"…): not information.
fn is_placeholder(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "" | "na" | "n/a" | "none" | "null" | "unknown" | "-"
    )
}

/// An optional, non-empty, non-placeholder string field of yt-dlp metadata.
fn text_field(info: &serde_json::Value, key: &str) -> Option<String> {
    info.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !is_placeholder(s))
        .map(str::to_string)
}

/// The first of `keys` that carries a usable value ("artist" before "creator").
fn first_text(info: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| text_field(info, key))
}

/// Path of the file yt-dlp actually wrote.
///
/// `requested_downloads[].filepath` is authoritative; `filename` is kept for
/// older versions. The directory scan is the last resort, because yt-dlp's
/// JSON is not always complete on a resumed or post-processed download.
fn extract_filepath(info: &serde_json::Value, id: &str) -> Option<String> {
    if let Some(list) = info.get("requested_downloads").and_then(|v| v.as_array()) {
        for entry in list {
            if let Some(fp) = entry.get("filepath").and_then(|v| v.as_str()) {
                if !fp.is_empty() {
                    return Some(fp.to_string());
                }
            }
        }
    }
    for key in ["filename", "_filename"] {
        if let Some(path) = info.get(key).and_then(|v| v.as_str()) {
            if !path.is_empty() && Path::new(path).exists() {
                return Some(path.to_string());
            }
        }
    }
    if !id.is_empty() {
        if let Ok(entries) = fs::read_dir(paths::tracks_dir()) {
            let prefix = format!("{id}.");
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().starts_with(&prefix) {
                    return Some(entry.path().to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

/// A full yt-dlp call: download the audio, read the metadata, write the entry.
fn run(
    bin: &Path,
    out_template: &str,
    canonical_url: &str,
    progress: Progress<'_>,
) -> Result<TrackMeta, String> {
    let mut cmd = Command::new(bin);
    cmd.arg("-f")
        .arg("bestaudio[ext=m4a]/bestaudio")
        .arg("--no-playlist")
        .arg("--no-warnings")
        .arg("--newline")
        .arg("--print-json");
    // Optional cookies (VOKALI_COOKIES=path/to/cookies.txt), only when YouTube
    // insists on a sign-in for this network.
    if let Ok(cookies) = std::env::var("VOKALI_COOKIES") {
        let cookies = cookies.trim();
        if !cookies.is_empty() {
            cmd.arg("--cookies").arg(cookies);
        }
    }
    cmd.arg("-o").arg(out_template).arg(canonical_url);
    // Windows: no black console window in front of the app during a download.
    crate::proc::hide_console(&mut cmd);
    // Self-contained binary, but it must not see the bundle's loader path.
    crate::proc::system_loader_env(&mut cmd);

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("yt-dlp could not start: {e}"))?;

    // stderr is drained on its own thread: a full pipe would block yt-dlp
    // before it ever finishes the download.
    let stderr_handle = child.stderr.take().map(|stderr| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = BufReader::new(stderr).read_to_string(&mut buf);
            buf
        })
    });

    let mut stdout = String::new();
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines() {
            let line = line.unwrap_or_default();
            if let Some((percent, speed)) = parse_progress_line(&line) {
                progress(DownloadProgress::audio(percent, speed));
            }
            stdout.push_str(&line);
            stdout.push('\n');
        }
    }

    let status = child
        .wait()
        .map_err(|e| format!("yt-dlp wait failed: {e}"))?;
    let stderr = stderr_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();

    if !status.success() {
        let tail: Vec<&str> = stderr.trim().lines().rev().take(3).collect();
        let message = tail.into_iter().rev().collect::<Vec<_>>().join(" ");
        return Err(if message.is_empty() {
            format!("yt-dlp exited with code {}", status.code().unwrap_or(-1))
        } else {
            message
        });
    }

    // The JSON lands on stdout, mixed with the progress lines.
    let mut info: Option<serde_json::Value> = None;
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('{') {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
                info = Some(value);
            }
        }
    }
    let info = info.ok_or_else(|| "yt-dlp produced no metadata".to_string())?;
    let id = info
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let file =
        extract_filepath(&info, &id).ok_or_else(|| "yt-dlp metadata is incomplete".to_string())?;
    let meta = TrackMeta {
        id,
        title: info
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Untitled")
            .to_string(),
        duration: info.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0),
        added_at: now_ms(),
        file,
        // YouTube Music fills artist/album; a plain video usually only has
        // the channel. All three are hints for matching lyrics.
        artist: first_text(&info, &["artist", "creator"]),
        album: text_field(&info, "album"),
        uploader: first_text(&info, &["uploader", "channel"]),
    };
    library::write_meta(&meta)?;
    Ok(meta)
}

/// Download a track. The library answers first: replaying a known track costs
/// nothing, not even a network round trip.
pub fn download_track(url: &str, progress: Progress<'_>) -> Result<TrackMeta, String> {
    let id =
        parse_video_id(url).ok_or_else(|| "that does not look like a YouTube link".to_string())?;
    if let Some(meta) = library::existing(&id) {
        return Ok(meta);
    }

    let bin = ensure(progress)?;
    fs::create_dir_all(paths::tracks_dir())
        .map_err(|e| format!("could not create the library folder: {e}"))?;
    let canonical = format!("https://www.youtube.com/watch?v={id}");
    let out_template = paths::tracks_dir().join(format!("{id}.%(ext)s"));
    let out_template = out_template.to_string_lossy().into_owned();

    match run(&bin, &out_template, &canonical, progress) {
        Ok(meta) => Ok(meta),
        Err(err) => {
            // An extraction failure usually means yt-dlp is out of date. If the
            // app manages the binary, reinstall it once and retry: YouTube
            // changes faster than a shipped installer.
            let heuristic = [
                "unable to extract",
                "no such option",
                "sign in to confirm",
                "not a bot",
                "failed to morsel",
            ]
            .iter()
            .any(|needle| err.to_lowercase().contains(needle));
            if heuristic && bin == paths::managed_ytdlp() {
                progress(DownloadProgress::binary(None));
                let _ = fs::remove_file(paths::managed_ytdlp());
                let fresh = ensure(progress)?;
                return run(&fresh, &out_template, &canonical, progress)
                    .map_err(|retry| prettify_error(&retry));
            }
            Err(prettify_error(&err))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_progress_lines() {
        let (percent, speed) =
            parse_progress_line("[download]  12.3% of 3.42MiB at 1.2MiB/s ETA 00:02").unwrap();
        assert!((percent - 0.123).abs() < 1e-9);
        assert_eq!(speed.as_deref(), Some("1.2MiB/s"));
        assert!(parse_progress_line("[youtube] Extracting URL").is_none());
    }

    #[test]
    fn prettifies_errors() {
        assert_eq!(
            prettify_error("ERROR: This video is age-restricted"),
            "this video is age-restricted — try another link"
        );
        assert!(prettify_error("boom").starts_with("the download failed — boom"));
    }

    #[test]
    fn reads_optional_metadata_fields() {
        let music = serde_json::json!({
            "title": "Believer",
            "artist": "Imagine Dragons",
            "album": "Evolve",
            "uploader": "ImagineDragons",
            "duration": 204
        });
        assert_eq!(
            text_field(&music, "artist").as_deref(),
            Some("Imagine Dragons")
        );
        assert_eq!(
            first_text(&music, &["artist", "creator"]).as_deref(),
            Some("Imagine Dragons")
        );
        assert_eq!(text_field(&music, "album").as_deref(), Some("Evolve"));
        assert_eq!(
            first_text(&music, &["uploader", "channel"]).as_deref(),
            Some("ImagineDragons")
        );

        // A plain video: no artist, but a channel to fall back on.
        let plain = serde_json::json!({ "title": "Imagine Dragons - Believer", "channel": "ImagineDragons" });
        assert_eq!(first_text(&plain, &["artist", "creator"]), None);
        assert_eq!(
            first_text(&plain, &["uploader", "channel"]).as_deref(),
            Some("ImagineDragons")
        );

        // Blank or absent fields are None, never "".
        let blank = serde_json::json!({ "artist": "   ", "album": null });
        assert_eq!(text_field(&blank, "artist"), None);
        assert_eq!(text_field(&blank, "album"), None);
        assert_eq!(text_field(&blank, "missing"), None);

        // yt-dlp writes "NA" when it has no artist: that is an absence, not a name.
        let na = serde_json::json!({ "title": "CAN'T STOP THE FEELING!", "artist": "NA" });
        assert_eq!(text_field(&na, "artist"), None);
        assert_eq!(
            text_field(&na, "title").as_deref(),
            Some("CAN'T STOP THE FEELING!")
        );
    }
}
