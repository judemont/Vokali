//! Accès réseau du shell.
//!
//! Les requêtes viennent du backend, jamais du WebView : sous WebKitGTK une
//! requête cross-origin depuis le protocole `tauri://` est fragile (CORS,
//! en-têtes interdits comme `User-Agent`), et la CSP devrait l'autoriser.
//! Ici : pas de CORS, pas de CSP, un User-Agent propre — et un seul hôte
//! autorisé, pour qu'un bug du renderer ne puisse pas devenir un proxy ouvert.

use std::time::Duration;

use serde::Serialize;

/// Réponse HTTP minimale rendue au renderer (le parsing reste en TS).
#[derive(Debug, Clone, Serialize)]
pub struct HttpReply {
    pub status: u16,
    pub body: String,
}

/// Hôte unique autorisé pour les paroles.
const LYRICS_HOST: &str = "https://lrclib.net";
/// Préfixe d'API exigé : seules les routes `/api/…` sont accessibles.
const API_PREFIX: &str = "/api/";

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent(concat!(
            "Vokali/",
            env!("CARGO_PKG_VERSION"),
            " (desktop music visualizer)"
        ))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("could not create the HTTP client: {e}"))
}

/// `GET https://lrclib.net<path>` où `path` commence par `/api/`.
pub fn get_lyrics(path: &str) -> Result<HttpReply, String> {
    if !path.starts_with(API_PREFIX) {
        return Err("bad request".to_string());
    }
    let url = format!("{LYRICS_HOST}{path}");
    let res = client()?
        .get(&url)
        .send()
        .map_err(|e| format!("could not reach LRCLIB: {e}"))?;
    let status = res.status().as_u16();
    let body = res
        .text()
        .map_err(|e| format!("could not read the reply: {e}"))?;
    Ok(HttpReply { status, body })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_foreign_paths() {
        assert!(get_lyrics("https://example.com/api/get").is_err());
        assert!(get_lyrics("/etc/passwd").is_err());
    }

    /// Réseau réel : `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn reaches_lrclib() {
        let reply = get_lyrics("/api/get?track_name=Faded&artist_name=Alan%20Walker&duration=212")
            .expect("lrclib should answer");
        assert_eq!(reply.status, 200);
        assert!(reply.body.contains("Faded"));
        assert!(reply.body.contains("syncedLyrics"));
    }
}
