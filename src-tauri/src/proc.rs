//! Spawning helpers shared by every child process.
//!
//! Vokali is a windowed application. On Windows, starting a console program
//! from one opens a black console window for the lifetime of that program —
//! visible, alarming, and useless. Every spawn goes through [`hide_console`].

use std::process::Command;

/// Starts `command` without a console window.
///
/// A no-op everywhere but Windows: the concept does not exist elsewhere.
#[cfg(windows)]
pub fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    /// `CREATE_NO_WINDOW`: the flag Win32 expects for exactly this.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
pub fn hide_console(_command: &mut Command) {}

/// Gives a child the loader environment of the *system*, not of the bundle.
///
/// Inside an AppImage, `LD_LIBRARY_PATH` points at the AppDir's bundled
/// libraries (built on the CI's Ubuntu 22.04). A system binary started from
/// there — FFmpeg — then loads the system's `libcurl` but the bundle's old
/// `libnghttp2`, and dies before writing anything:
///
///   /usr/bin/ffmpeg: symbol lookup error: /usr/lib/libcurl.so.4:
///   undefined symbol: nghttp2_option_set_no_rfc9113_…
///
/// Every process Vokali starts belongs to the system or is self-contained
/// (yt-dlp), so none of them may inherit the bundle's loader path.
pub fn system_loader_env(command: &mut Command) {
    command.env_remove("LD_LIBRARY_PATH");
    command.env_remove("LD_PRELOAD");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_children_lose_the_bundles_loader_path() {
        let mut command = Command::new("ffmpeg");
        command.env("LD_LIBRARY_PATH", "/tmp/AppDir/usr/lib");
        command.env("LD_PRELOAD", "/tmp/AppDir/usr/lib/libx.so");
        command.env("VOKALI_KEEP_ME", "yes");

        system_loader_env(&mut command);

        // `get_envs` lists the explicit changes: a removed variable shows up
        // with a `None` value, which is exactly what the child will see.
        let envs: Vec<_> = command.get_envs().collect();
        for (key, value) in &envs {
            if *key == "LD_LIBRARY_PATH" || *key == "LD_PRELOAD" {
                assert!(value.is_none(), "{key:?} must be removed, got {value:?}");
            }
        }
        // …while what the child legitimately needs stays.
        assert!(envs
            .iter()
            .any(|(key, value)| *key == "VOKALI_KEEP_ME" && value.is_some()));
    }
}
