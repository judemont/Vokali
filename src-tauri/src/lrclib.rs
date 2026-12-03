//! Network access for the shell.
//!
//! Requests leave from the backend, never from the WebView: under WebKitGTK a
//! cross-origin request from the `tauri://` protocol is fragile (CORS, forbidden
//! headers such as `User-Agent`) and would force the CSP open. Here there is no
//! CORS, no CSP to relax, a proper User-Agent — and exactly one allowed host, so
//! a renderer bug can never turn the shell into an open proxy.

use std::time::Duration;

use serde::Serialize;

/// Minimal HTTP reply handed to the renderer (parsing stays in TypeScript).
#[derive(Debug, Clone, Serialize)]
pub struct HttpReply {
    pub status: u16,
    pub body: String,
}

/// The only host this module talks to.
const LYRICS_HOST: &str = "https://lrclib.net";
/// Required path prefix: only `/api/…` routes are reachable.
const API_PREFIX: &str = "/api/";

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        // LRCLIB asks clients to identify themselves.
        .user_agent(concat!(
            "Vokali/",
            env!("CARGO_PKG_VERSION"),
            " (desktop music visualizer)"
        ))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("could not create the HTTP client: {e}"))
}

/// `GET https://lrclib.net<path>`, where `path` starts with `/api/`.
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

    /// Real network: `cargo test -- --ignored`.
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
