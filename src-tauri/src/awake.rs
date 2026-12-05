//! System-level sleep inhibition.
//!
//! WebKitGTK does not implement the Screen Wake Lock API: without this, a
//! living-room screen would go dark in the middle of an evening. So we delegate
//! to the system, for the exact duration of playback:
//!
//!   • Linux  — `systemd-inhibit … sleep infinity` (blocks sleep and screen);
//!   • macOS  — `caffeinate -dims`;
//!   • Windows — nothing here: WebView2 exposes the real Wake Lock API to the renderer.

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

/// Only one preventer at a time, released on app teardown.
static CHILD: Mutex<Option<Child>> = Mutex::new(None);

/// Enables or releases the inhibition (idempotent).
pub fn set(active: bool) {
    let mut guard = match CHILD.lock() {
        Ok(guard) => guard,
        // A panic in another thread must not break sleep prevention.
        Err(poisoned) => poisoned.into_inner(),
    };
    if active {
        if guard.is_some() {
            return;
        }
        *guard = spawn_preventer();
    } else if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn detached(command: &mut Command) -> Option<Child> {
    crate::proc::system_loader_env(command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn spawn_preventer() -> Option<Child> {
    // `sleep infinity` never returns: the inhibition holds as long as we do not
    // kill the child. On a machine without systemd, spawn fails → None.
    detached(Command::new("systemd-inhibit").args([
        "--what=idle:sleep:handle-lid-switch",
        "--mode=block",
        "--why=Vokali is playing",
        "sleep",
        "infinity",
    ]))
}

#[cfg(target_os = "macos")]
fn spawn_preventer() -> Option<Child> {
    detached(Command::new("caffeinate").args(["-d", "-i", "-s"]))
}

#[cfg(windows)]
fn spawn_preventer() -> Option<Child> {
    None
}
