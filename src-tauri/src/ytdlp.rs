//! Gestionnaire yt-dlp : détection, auto-installation vérifiée, téléchargement.
//!
//! Trois responsabilités, toutes bloquantes par nature (réseau, process,
//! disque) : les commandes Tauri les exécutent donc dans un thread dédié
//! (`spawn_blocking`) pour ne jamais figer la boucle d'événements.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::library::{self, TrackMeta};
use crate::paths;

const RELEASES: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

/// Progression poussée vers le renderer pendant un téléchargement.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    /// « ytdlp » (installation du binaire) ou « audio » (le morceau).
    pub stage: &'static str,
    /// 0..1, `None` quand la taille est inconnue (préparation…).
    pub percent: Option<f64>,
    /// Vitesse brute affichée telle quelle, ex. « 2.41MiB/s ».
    pub speed: Option<String>,
}

/// État du téléchargeur, tel que le renderer l'affiche.
#[derive(Debug, Clone, Serialize)]
pub struct YtdlpStatus {
    pub ready: bool,
    pub path: String,
    pub managed: bool,
    pub version: String,
}

type Progress<'a> = &'a dyn Fn(DownloadProgress);

/* ── plateforme ────────────────────────────────────────────────────────────── */

/// Nom du binaire autonome officiel (aucun Python requis).
fn asset_name() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Ok("yt-dlp_linux"),
        ("linux", "aarch64") => Ok("yt-dlp_linux_aarch64"),
        ("windows", _) => Ok("yt-dlp.exe"),
        ("macos", "aarch64") => Ok("yt-dlp_macos_legacy"),
        ("macos", _) => Ok("yt-dlp_macos"),
        (os, arch) => Err(format!("unsupported platform: {os}/{arch}")),
    }
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match fs::metadata(path) {
            Ok(meta) => meta.is_file() && (meta.permissions().mode() & 0o111) != 0,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

/* ── résolution / version ──────────────────────────────────────────────────── */

/// yt-dlp utilisable : `VOKALI_YTDLP`, puis le binaire géré par l'app.
pub fn find() -> Option<PathBuf> {
    if let Some(from_env) = std::env::var_os("VOKALI_YTDLP") {
        let candidate = PathBuf::from(from_env);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    let managed = paths::managed_ytdlp();
    is_executable(&managed).then_some(managed)
}

fn version_of(bin: &Path) -> String {
    match Command::new(bin).arg("--version").output() {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).trim().to_string(),
        _ => "unknown".to_string(),
    }
}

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

/// Garantit un yt-dlp exécutable, en l'installant au besoin (premier lancement).
pub fn ensure(progress: Progress<'_>) -> Result<PathBuf, String> {
    if let Some(found) = find() {
        return Ok(found);
    }
    progress(DownloadProgress {
        stage: "ytdlp",
        percent: None,
        speed: None,
    });
    install(progress)?;
    Ok(paths::managed_ytdlp())
}

/* ── installation vérifiée ─────────────────────────────────────────────────── */

fn http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent(format!("Vokali/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("could not create the HTTP client: {e}"))
}

/// Télécharge une URL vers un fichier, en rapportant l'avancement.
fn download_to(url: &str, dest: &Path, on: &dyn Fn(f64)) -> Result<(), String> {
    let client = http_client()?;
    let mut res = client
        .get(url)
        .send()
        .map_err(|e| format!("download failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("download: HTTP {}", res.status()));
    }
    let total = res.content_length().unwrap_or(0);
    let mut file = fs::File::create(dest).map_err(|e| format!("could not write the file: {e}"))?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut received: u64 = 0;
    loop {
        let n = res
            .read(&mut buf)
            .map_err(|e| format!("download interrupted: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("could not write the file: {e}"))?;
        received += n as u64;
        if total > 0 {
            on(received as f64 / total as f64);
        }
    }
    file.flush().map_err(|e| format!("could not flush: {e}"))
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Installe le binaire officiel : SHA256 vérifié, rename atomique, chmod.
fn install(progress: Progress<'_>) -> Result<(), String> {
    let asset = asset_name()?;
    let bin_dir = paths::bin_dir();
    fs::create_dir_all(&bin_dir).map_err(|e| format!("could not create {}: {e}", bin_dir.display()))?;

    // Staging DANS le dossier de destination : le rename final reste sur le
    // même système de fichiers (un rename /tmp → $HOME échoue en EXDEV).
    let staging = bin_dir.join(format!("staging-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|e| format!("could not create staging: {e}"))?;

    let outcome = (|| -> Result<(), String> {
        let client = http_client()?;
        let sums = client
            .get(format!("{RELEASES}/SHA2-256SUMS"))
            .send()
            .map_err(|e| format!("SHA2-256SUMS: {e}"))?;
        if !sums.status().is_success() {
            return Err(format!("SHA2-256SUMS: HTTP {}", sums.status()));
        }
        let sums_text = sums.text().map_err(|e| format!("SHA2-256SUMS: {e}"))?;
        let expected = sums_text
            .lines()
            .find(|line| line.trim_end().ends_with(asset))
            .and_then(|line| line.split_whitespace().next().map(|h| h.to_lowercase()))
            .ok_or_else(|| format!("SHA2-256SUMS does not list {asset}"))?;

        progress(DownloadProgress {
            stage: "ytdlp",
            percent: Some(0.0),
            speed: None,
        });
        let staged = staging.join("yt-dlp");
        download_to(&format!("{RELEASES}/{asset}"), &staged, &|p| {
            progress(DownloadProgress {
                stage: "ytdlp",
                percent: Some(p),
                speed: None,
            })
        })?;

        let bytes = fs::read(&staged).map_err(|e| format!("could not read the binary: {e}"))?;
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        if hex(&hasher.finalize()) != expected {
            return Err("SHA256 mismatch — download corrupted, retry".to_string());
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("could not make yt-dlp executable: {e}"))?;
        }
        let target = paths::managed_ytdlp();
        if target.exists() {
            fs::remove_file(&target).map_err(|e| format!("could not replace yt-dlp: {e}"))?;
        }
        fs::rename(&staged, &target).map_err(|e| format!("could not install yt-dlp: {e}"))?;
        let _ = fs::write(paths::ytdlp_version_file(), version_of(&target));
        Ok(())
    })();

    let _ = fs::remove_dir_all(&staging);
    outcome
}

/* ── liens YouTube ─────────────────────────────────────────────────────────── */

fn is_video_id(text: &str) -> bool {
    text.len() == 11
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Extrait l'id vidéo des formes d'URL courantes (ou d'un id nu).
pub fn parse_video_id(raw: &str) -> Option<String> {
    let text = raw.trim();
    if is_video_id(text) {
        return Some(text.to_string());
    }
    let without_scheme = text
        .strip_prefix("https://")
        .or_else(|| text.strip_prefix("http://"))
        .unwrap_or(text);
    let (authority, rest) = match without_scheme.find('/') {
        Some(i) => (&without_scheme[..i], &without_scheme[i + 1..]),
        None => (without_scheme, ""),
    };
    let host = authority
        .trim_start_matches("www.")
        .trim_start_matches("m.")
        .split(':')
        .next()
        .unwrap_or("");
    let (path, query) = match rest.find('?') {
        Some(i) => (&rest[..i], &rest[i + 1..]),
        None => (rest, ""),
    };
    if host == "youtu.be" {
        let id = path.split('/').next().unwrap_or("");
        return is_video_id(id).then(|| id.to_string());
    }
    if host == "youtube.com" || host == "music.youtube.com" {
        for pair in query.split('&') {
            if let Some(value) = pair.strip_prefix("v=") {
                if is_video_id(value) {
                    return Some(value.to_string());
                }
            }
        }
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        for (i, part) in parts.iter().enumerate() {
            if matches!(*part, "shorts" | "embed" | "live") {
                if let Some(id) = parts.get(i + 1) {
                    if is_video_id(id) {
                        return Some(id.to_string());
                    }
                }
            }
        }
    }
    None
}

/* ── téléchargement ────────────────────────────────────────────────────────── */

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Traduit une erreur yt-dlp brute en une phrase calme pour l'UI.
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

/// Ligne de progression yt-dlp : `[download]  12.3% of 3.42MiB at 1.2MiB/s`.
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

/// Chemin du fichier écrit par yt-dlp (le JSON n'est pas toujours complet).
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

/// Un appel yt-dlp complet : télécharge, lit la méta, l'écrit en bibliothèque.
fn run_download(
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
    // Cookies facultatifs (VOKALI_COOKIES=/chemin/cookies.txt), seulement si
    // YouTube demande une connexion sur ce réseau malgré tout.
    if let Ok(cookies) = std::env::var("VOKALI_COOKIES") {
        let cookies = cookies.trim();
        if !cookies.is_empty() {
            cmd.arg("--cookies").arg(cookies);
        }
    }
    cmd.arg("-o").arg(out_template).arg(canonical_url);

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("yt-dlp could not start: {e}"))?;

    // stderr lu dans un thread : sinon le pipe se remplit et yt-dlp se bloque.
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
                progress(DownloadProgress {
                    stage: "audio",
                    percent: Some(percent),
                    speed,
                });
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

    // Le JSON arrive sur stdout, éventuellement mêlé aux lignes de progression.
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
    let file = extract_filepath(&info, &id)
        .ok_or_else(|| "yt-dlp metadata is incomplete".to_string())?;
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
    };
    library::write_meta(&meta)?;
    Ok(meta)
}

/// Télécharge une piste (bibliothèque d'abord : re-écoute instantanée).
pub fn download_track(url: &str, progress: Progress<'_>) -> Result<TrackMeta, String> {
    let id = parse_video_id(url).ok_or_else(|| "that does not look like a YouTube link".to_string())?;
    if let Some(meta) = library::existing(&id) {
        return Ok(meta);
    }

    let bin = ensure(progress)?;
    fs::create_dir_all(paths::tracks_dir())
        .map_err(|e| format!("could not create the library folder: {e}"))?;
    let canonical = format!("https://www.youtube.com/watch?v={id}");
    let out_template = paths::tracks_dir().join(format!("{id}.%(ext)s"));
    let out_template = out_template.to_string_lossy().into_owned();

    match run_download(&bin, &out_template, &canonical, progress) {
        Ok(meta) => Ok(meta),
        Err(err) => {
            // Un échec d'extraction signifie souvent un yt-dlp périmé : si le
            // binaire est géré par l'app, on le réinstalle une fois et on réessaie.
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
                progress(DownloadProgress {
                    stage: "ytdlp",
                    percent: None,
                    speed: None,
                });
                let _ = fs::remove_file(paths::managed_ytdlp());
                let fresh = ensure(progress)?;
                return run_download(&fresh, &out_template, &canonical, progress)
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
    fn parses_video_ids() {
        assert_eq!(parse_video_id("dQw4w9WgXcQ").as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(
            parse_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://youtu.be/dQw4w9WgXcQ?t=42").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://music.youtube.com/watch?v=dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(parse_video_id("https://example.com/watch?v=dQw4w9WgXcQ"), None);
        assert_eq!(parse_video_id("nope"), None);
    }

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
}
