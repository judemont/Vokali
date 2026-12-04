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
