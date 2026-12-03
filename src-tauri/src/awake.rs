//! Inhibition de la mise en veille, côté système.
//!
//! WebKitGTK n'implémente pas la Screen Wake Lock API : sans ça, un écran de
//! salon s'éteindrait au milieu d'une soirée. On délègue donc au système, pour
//! la durée exacte de la lecture :
//!
//!   • Linux  — `systemd-inhibit … sleep infinity` (bloque veille et écran) ;
//!   • macOS  — `caffeinate -dims` ;
//!   • Windows — rien ici : WebView2 expose la vraie Wake Lock API au renderer.

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

/// Un seul preventer à la fois, libéré au démontage de l'app.
static CHILD: Mutex<Option<Child>> = Mutex::new(None);

/// Active ou relâche l'inhibition (idempotent).
pub fn set(active: bool) {
    let mut guard = match CHILD.lock() {
        Ok(guard) => guard,
        // Un panic dans un autre thread ne doit pas casser la veille.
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
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn spawn_preventer() -> Option<Child> {
    // `sleep infinity` ne rend jamais : l'inhibition tient tant qu'on ne tue
    // pas l'enfant. Sur une machine sans systemd, spawn échoue → None.
    detached(
        Command::new("systemd-inhibit").args([
            "--what=idle:sleep:handle-lid-switch",
            "--mode=block",
            "--why=Vokali is playing",
            "sleep",
            "infinity",
        ]),
    )
}

#[cfg(target_os = "macos")]
fn spawn_preventer() -> Option<Child> {
    detached(Command::new("caffeinate").args(["-d", "-i", "-s"]))
}

#[cfg(windows)]
fn spawn_preventer() -> Option<Child> {
    None
}
