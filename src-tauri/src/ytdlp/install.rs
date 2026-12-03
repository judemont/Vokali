//! Verified install of the yt-dlp binary.
//!
//! Nothing ever lands on the final path before its SHA256 matches, and the
//! staging directory sits inside the destination: the last step is a rename,
//! which would fail with EXDEV across filesystems (`/tmp` → `$HOME`).

use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use super::platform::asset_name;
use super::{version_of, DownloadProgress, Progress};
use crate::paths;

const RELEASES: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

fn http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent(format!("Vokali/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("could not create the HTTP client: {e}"))
}

/// Stream an URL into a file, reporting 0..1 progress (only when the server
/// announces a length — a chunked reply would otherwise show a wrong ratio).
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

/// Install the official binary: checksum from the release sums, then an atomic
/// swap so a failed update never leaves a half-written executable behind.
pub fn install(progress: Progress<'_>) -> Result<(), String> {
    let asset = asset_name()?;
    let bin_dir = paths::bin_dir();
    fs::create_dir_all(&bin_dir)
        .map_err(|e| format!("could not create {}: {e}", bin_dir.display()))?;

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

        progress(DownloadProgress::binary(Some(0.0)));
        let staged = staging.join("yt-dlp");
        download_to(&format!("{RELEASES}/{asset}"), &staged, &|p| {
            progress(DownloadProgress::binary(Some(p)))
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
        // Cached so `status()` does not spawn a process on every launch.
        let _ = fs::write(paths::ytdlp_version_file(), version_of(&target));
        Ok(())
    })();

    let _ = fs::remove_dir_all(&staging);
    outcome
}
