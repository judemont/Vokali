//! Playlist extraction: one yt-dlp call lists every entry, without downloading
//! a single byte of audio. The queue that follows lives in the renderer.

use std::process::Stdio;

use serde::{Deserialize, Serialize};

use super::{command, ensure, is_video_id, prettify_error, Progress};

/// Upper bound on a queue: more than any album, and still readable on a TV.
const MAX_ENTRIES: usize = 500;

/// One entry of a playlist, as far as the UI needs to know it before playing.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub id: String,
    pub title: String,
    /// Seconds; 0 when the flat listing does not carry it (the decoded audio
    /// is the real answer once the track is prepared).
    pub duration: f64,
    /// Artist hint for the lyrics lookup (YouTube Music provides it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
}

/// A whole playlist, ready to become a queue.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub title: String,
    pub entries: Vec<PlaylistEntry>,
}

/// A usable string field of a yt-dlp entry ("NA" and blanks are absences).
fn text_field(entry: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        entry
            .get(*key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("na"))
            .map(str::to_string)
    })
}

/// Turn yt-dlp's playlist JSON into a [`Playlist`]. Pure: unit-tested.
fn parse_playlist(root: &serde_json::Value) -> Result<Playlist, String> {
    let raw_entries = root
        .get("entries")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "this link is not a playlist".to_string())?;

    let mut entries: Vec<PlaylistEntry> = Vec::new();
    for entry in raw_entries {
        if entries.len() >= MAX_ENTRIES {
            break;
        }
        // Private or deleted videos come back without a usable id: skip them
        // instead of failing the whole queue.
        let Some(id) = entry
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|id| is_video_id(id))
        else {
            continue;
        };
        entries.push(PlaylistEntry {
            id: id.to_string(),
            title: text_field(entry, &["title"]).unwrap_or_else(|| "Untitled".to_string()),
            duration: entry
                .get("duration")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0),
            artist: text_field(entry, &["artist", "creator", "uploader", "channel"]),
        });
    }

    if entries.is_empty() {
        return Err("this playlist is empty or private — try another link".to_string());
    }

    Ok(Playlist {
        id: text_field(root, &["id"]).unwrap_or_default(),
        title: text_field(root, &["title"]).unwrap_or_else(|| "Playlist".to_string()),
        entries,
    })
}

/// Read a playlist: `--flat-playlist` lists the entries from the playlist page
/// alone (no per-video metadata request), which is what keeps it fast.
pub fn fetch(url: &str, progress: Progress<'_>) -> Result<Playlist, String> {
    let bin = ensure(progress)?;
    let mut cmd = command(&bin);
    cmd.arg("--flat-playlist")
        .arg("--dump-single-json")
        .arg("--yes-playlist")
        .arg("--no-warnings")
        // One unavailable entry must not void the whole listing.
        .arg("--ignore-errors")
        .arg("--socket-timeout")
        .arg("20")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = cmd
        .output()
        .map_err(|e| format!("yt-dlp could not start: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: Vec<&str> = stderr.trim().lines().rev().take(3).collect();
        let message = tail.into_iter().rev().collect::<Vec<_>>().join(" ");
        return Err(prettify_error(if message.is_empty() {
            "the playlist could not be read"
        } else {
            &message
        }));
    }

    let root: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "yt-dlp returned no playlist — try another link".to_string())?;
    parse_playlist(&root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_playlist_listing() {
        let json = serde_json::json!({
            "id": "PL123456789abcdef",
            "title": "Soirée",
            "entries": [
                { "id": "dQw4w9WgXcQ", "title": "Never Gonna Give You Up", "duration": 213.0 },
                { "id": "9bZkp7q19f0", "title": "Gangnam Style", "duration": 252.0, "uploader": "officialpsy" },
                // Unavailable videos come back without a usable id.
                { "title": "[Private video]", "id": null },
                { "id": "short", "title": "not an id" },
                // A flat listing may omit the duration.
                { "id": "kJQP7kiw5Fk", "title": "Despacito", "duration": null }
            ]
        });
        let playlist = parse_playlist(&json).unwrap();
        assert_eq!(playlist.title, "Soirée");
        assert_eq!(playlist.entries.len(), 3);
        assert_eq!(playlist.entries[0].id, "dQw4w9WgXcQ");
        assert!((playlist.entries[0].duration - 213.0).abs() < 1e-9);
        assert_eq!(playlist.entries[0].artist, None);
        assert_eq!(playlist.entries[1].artist.as_deref(), Some("officialpsy"));
        assert!((playlist.entries[2].duration).abs() < 1e-9);
    }

    /// Real listing (network + a real yt-dlp binary). Run once with:
    /// `VOKALI_YTDLP=$(command -v yt-dlp) cargo test --lib playlist -- --ignored`
    #[test]
    #[ignore = "network + a real yt-dlp binary"]
    fn lists_a_real_playlist() {
        let progress = |_: super::super::DownloadProgress| {};
        let playlist = fetch(
            "https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI",
            &progress,
        )
        .expect("listing failed");
        assert!(
            playlist.entries.len() > 10,
            "{} entries",
            playlist.entries.len()
        );
        assert!(playlist.entries.iter().all(|e| e.id.len() == 11));
        assert!(!playlist.title.is_empty());
    }

    #[test]
    fn rejects_what_is_not_a_playlist() {
        assert_eq!(
            parse_playlist(&serde_json::json!({ "title": "a video" })).unwrap_err(),
            "this link is not a playlist"
        );
        assert!(parse_playlist(&serde_json::json!({ "entries": [] }))
            .unwrap_err()
            .starts_with("this playlist is empty"));
        assert!(parse_playlist(&serde_json::json!({
            "entries": [{ "title": "[Deleted video]", "id": null }]
        }))
        .is_err());
    }
}
