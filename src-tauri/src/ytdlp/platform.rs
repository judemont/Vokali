//! Which official yt-dlp build this platform needs, and what counts as
//! runnable.

use std::fs;
use std::path::Path;

/// Name of the standalone official build (no Python runtime required).
pub fn asset_name() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Ok("yt-dlp_linux"),
        ("linux", "aarch64") => Ok("yt-dlp_linux_aarch64"),
        ("windows", _) => Ok("yt-dlp.exe"),
        ("macos", "aarch64") => Ok("yt-dlp_macos_legacy"),
        ("macos", _) => Ok("yt-dlp_macos"),
        (os, arch) => Err(format!("unsupported platform: {os}/{arch}")),
    }
}

/// Executable check. On unix the mode bits decide — a file without `+x` would
/// fail at spawn time with a confusing error; on Windows presence is enough.
pub fn is_executable(path: &Path) -> bool {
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
