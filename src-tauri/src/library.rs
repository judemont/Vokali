//! Bibliothèque locale : une piste = un fichier audio + un JSON de méta.
//!
//! Même disposition que la version Electron (`tracks/<id>.m4a` +
//! `tracks/<id>.json`), donc une bibliothèque existante est lue telle quelle.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

use crate::paths;

/// Méta d'une piste (contrat IPC : champs camelCase côté JS).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMeta {
    /// Id vidéo YouTube (11 caractères).
    pub id: String,
    pub title: String,
    pub duration: f64,
    /// Date d'ajout (epoch ms).
    pub added_at: u64,
    /// Chemin absolu du fichier audio.
    pub file: String,
}

fn meta_path(id: &str) -> PathBuf {
    paths::tracks_dir().join(format!("{id}.json"))
}

/// Méta d'une piste, ou `None` si absente/illisible.
pub fn read_meta(id: &str) -> Option<TrackMeta> {
    let raw = fs::read_to_string(meta_path(id)).ok()?;
    serde_json::from_str::<TrackMeta>(&raw).ok()
}

/// Écrit la méta (crée le dossier au besoin).
pub fn write_meta(meta: &TrackMeta) -> Result<(), String> {
    let dir = paths::tracks_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("could not create the library folder: {e}"))?;
    let json = serde_json::to_string(meta).map_err(|e| format!("could not encode metadata: {e}"))?;
    fs::write(meta_path(&meta.id), json).map_err(|e| format!("could not save metadata: {e}"))
}

/// Toute la bibliothèque, plus récentes d'abord. Les JSON orphelins (fichier
/// audio supprimé à la main) sont ignorés silencieusement.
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
    metas.sort_by(|a, b| b.added_at.cmp(&a.added_at));
    metas
}

/// Octets du fichier audio d'une piste.
pub fn read_file(id: &str) -> Result<Vec<u8>, String> {
    let meta = read_meta(id).ok_or_else(|| "this track is no longer in the library".to_string())?;
    fs::read(&meta.file).map_err(|e| format!("could not read the audio file: {e}"))
}

/// Supprime audio + méta, renvoie la bibliothèque restante.
pub fn delete(id: &str) -> Vec<TrackMeta> {
    if let Some(meta) = read_meta(id) {
        let _ = fs::remove_file(&meta.file);
        let _ = fs::remove_file(meta_path(id));
    }
    list()
}

/// Chemin déjà en bibliothèque et toujours présent sur le disque.
pub fn existing(id: &str) -> Option<TrackMeta> {
    let meta = read_meta(id)?;
    if fs::metadata(&meta.file).is_ok() {
        Some(meta)
    } else {
        None
    }
}
