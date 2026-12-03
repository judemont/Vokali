//! Local library: one track = one audio file + one metadata JSON.
//!
//! Same layout as the Electron version (`tracks/<id>.m4a` +
//! `tracks/<id>.json`), so an existing library is read as-is.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

use crate::paths;

/// Metadata for a track (IPC contract: camelCase fields on the JS side).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMeta {
    /// YouTube video id (11 characters).
    pub id: String,
    pub title: String,
    pub duration: f64,
    /// Date added (epoch ms).
    pub added_at: u64,
    /// Absolute path of the audio file.
    pub file: String,
    /// Artist, when the source knows it — YouTube Music does, a plain video
    /// usually does not. Used to match lyrics; optional so older library
    /// files (without the field) still load.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    /// Album, same conditions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    /// Channel/uploader, a last-resort artist hint ("ImagineDragons").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uploader: Option<String>,
}

fn meta_path(id: &str) -> PathBuf {
    paths::tracks_dir().join(format!("{id}.json"))
}

/// Metadata for a track, or `None` if missing/unreadable.
pub fn read_meta(id: &str) -> Option<TrackMeta> {
    let raw = fs::read_to_string(meta_path(id)).ok()?;
    serde_json::from_str::<TrackMeta>(&raw).ok()
}

/// Writes the metadata (creates the folder if needed).
pub fn write_meta(meta: &TrackMeta) -> Result<(), String> {
    let dir = paths::tracks_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("could not create the library folder: {e}"))?;
    let json =
        serde_json::to_string(meta).map_err(|e| format!("could not encode metadata: {e}"))?;
    fs::write(meta_path(&meta.id), json).map_err(|e| format!("could not save metadata: {e}"))
}

/// The whole library, most recent first. Orphaned JSON files (audio file
/// deleted by hand) are silently ignored.
pub fn list() -> Vec<TrackMeta> {
    let dir = paths::tracks_dir();
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut metas: Vec<TrackMeta> = entries
        .flatten()
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| {
            let raw = fs::read_to_string(entry.path()).ok()?;
            let meta: TrackMeta = serde_json::from_str(&raw).ok()?;
            if fs::metadata(&meta.file).is_ok() {
                Some(meta)
            } else {
                None
            }
        })
        .collect();
    // Most recent first: the home screen lists what you actually replay.
    metas.sort_by_key(|m| std::cmp::Reverse(m.added_at));
    metas
}

/// Bytes of a track's audio file.
pub fn read_file(id: &str) -> Result<Vec<u8>, String> {
    let meta = read_meta(id).ok_or_else(|| "this track is no longer in the library".to_string())?;
    fs::read(&meta.file).map_err(|e| format!("could not read the audio file: {e}"))
}

/// Deletes audio + metadata, returns the remaining library.
pub fn delete(id: &str) -> Vec<TrackMeta> {
    if let Some(meta) = read_meta(id) {
        let _ = fs::remove_file(&meta.file);
        let _ = fs::remove_file(meta_path(id));
    }
    list()
}

/// Path already in the library and still present on disk.
pub fn existing(id: &str) -> Option<TrackMeta> {
    let meta = read_meta(id)?;
    if fs::metadata(&meta.file).is_ok() {
        Some(meta)
    } else {
        None
    }
}
