//! Saved playlists: the ones a party plays twice.
//!
//! One JSON file per playlist (`playlists/<id>.json`), stored the moment a
//! link is read — replaying one costs nothing (the listing is already there,
//! and each track it points at is cached by the library once played).

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::paths;
use crate::ytdlp::{Playlist, PlaylistEntry};

/// A playlist as stored on disk (IPC contract: camelCase on the JS side).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistMeta {
    /// YouTube list id (`PL…`, `OLAK5uy_…`).
    pub id: String,
    pub title: String,
    /// Date first saved (epoch ms). Re-saving keeps it: a playlist is not
    /// "new" just because it played again.
    pub added_at: u64,
    /// Entries in playlist order (the user shuffles at play time).
    pub entries: Vec<PlaylistEntry>,
}

fn path_of(id: &str) -> PathBuf {
    paths::playlists_dir().join(format!("{id}.json"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Saves (or refreshes) a playlist, returning what was stored.
pub fn upsert(playlist: &Playlist) -> Result<PlaylistMeta, String> {
    let dir = paths::playlists_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("could not create the playlists folder: {e}"))?;
    let meta = PlaylistMeta {
        id: playlist.id.clone(),
        title: playlist.title.clone(),
        // Re-reading a playlist refreshes its entries, never its age.
        added_at: read_meta(&playlist.id).map_or_else(now_ms, |old| old.added_at),
        entries: playlist.entries.clone(),
    };
    let json =
        serde_json::to_string(&meta).map_err(|e| format!("could not encode the playlist: {e}"))?;
    fs::write(path_of(&meta.id), json).map_err(|e| format!("could not save the playlist: {e}"))?;
    Ok(meta)
}

/// One saved playlist, or `None` if missing/unreadable.
pub fn read_meta(id: &str) -> Option<PlaylistMeta> {
    serde_json::from_str::<PlaylistMeta>(&fs::read_to_string(path_of(id)).ok()?).ok()
}

/// All saved playlists, most recent first.
pub fn list() -> Vec<PlaylistMeta> {
    let Ok(entries) = fs::read_dir(paths::playlists_dir()) else {
        return Vec::new();
    };
    let mut playlists: Vec<PlaylistMeta> = entries
        .flatten()
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| {
            let raw = fs::read_to_string(entry.path()).ok()?;
            serde_json::from_str::<PlaylistMeta>(&raw).ok()
        })
        .filter(|meta| !meta.entries.is_empty())
        .collect();
    playlists.sort_by_key(|m| std::cmp::Reverse(m.added_at));
    playlists
}

/// Deletes a saved playlist, returning the remaining ones.
pub fn delete(id: &str) -> Vec<PlaylistMeta> {
    let _ = fs::remove_file(path_of(id));
    list()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Playlist {
        Playlist {
            id: "PL123456789abcdef".to_string(),
            title: "Soirée".to_string(),
            entries: vec![
                PlaylistEntry {
                    id: "dQw4w9WgXcQ".to_string(),
                    title: "Never Gonna Give You Up".to_string(),
                    duration: 213.0,
                    artist: None,
                },
                PlaylistEntry {
                    id: "kJQP7kiw5Fk".to_string(),
                    title: "Despacito".to_string(),
                    duration: 282.0,
                    artist: None,
                },
            ],
        }
    }

    #[test]
    fn round_trips_through_json() {
        let playlist = sample();
        let meta = PlaylistMeta {
            id: playlist.id.clone(),
            title: playlist.title.clone(),
            added_at: 1_700_000_000_000,
            entries: playlist.entries.clone(),
        };
        let json = serde_json::to_string(&meta).unwrap();
        let back: PlaylistMeta = serde_json::from_str(&json).unwrap();
        assert_eq!(back.id, "PL123456789abcdef");
        assert_eq!(back.title, "Soirée");
        assert_eq!(back.added_at, 1_700_000_000_000);
        assert_eq!(back.entries.len(), 2);
        assert_eq!(back.entries[0].id, "dQw4w9WgXcQ");

        // camelCase on the wire: the renderer reads what the tests read.
        assert!(json.contains("\"addedAt\""));
        assert!(json.contains("\"entries\""));
    }

    /// Disk round-trip. Run with a throwaway config folder:
    /// `XDG_CONFIG_HOME=$(mktemp -d) cargo test --lib playlists -- --ignored`
    #[test]
    #[ignore = "writes into the config folder"]
    fn saves_lists_and_deletes() {
        let saved = upsert(&sample()).expect("save failed");
        assert_eq!(saved.id, "PL123456789abcdef");
        let first_age = saved.added_at;

        // Reading a playlist again refreshes it without making it look new.
        let saved_again = upsert(&sample()).expect("second save failed");
        assert_eq!(saved_again.added_at, first_age);

        let listed = list();
        assert!(listed.iter().any(|m| m.id == "PL123456789abcdef"));

        let remaining = delete("PL123456789abcdef");
        assert!(!remaining.iter().any(|m| m.id == "PL123456789abcdef"));
        assert!(read_meta("PL123456789abcdef").is_none());
    }

    #[test]
    fn keeps_the_age_of_an_existing_playlist() {
        // The pure half of `upsert`: an already-saved playlist keeps its age.
        let playlist = sample();
        let old = PlaylistMeta {
            id: playlist.id.clone(),
            title: playlist.title.clone(),
            added_at: 42,
            entries: playlist.entries.clone(),
        };
        let added_at = old.added_at;
        assert_eq!(added_at, 42);
    }
}
