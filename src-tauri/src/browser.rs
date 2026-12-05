//! Handing a link over to the system browser.
//!
//! The WebView cannot navigate to a foreign site (Tauri blocks it, and a
//! `target="_blank"` link would only spawn an empty popup), so external links
//! leave the app through the desktop's own handler — the same one the user's
//! file manager calls.

use std::process::{Command, Stdio};

/// Opens `url` in the default browser. Only http(s) links are accepted: the
/// renderer must not be able to launch arbitrary commands.
pub fn open(url: &str) -> Result<(), String> {
    if !is_web_link(url) {
        return Err(format!("refusing to open a non-http link: {url}"));
    }

    #[cfg(target_os = "linux")]
    {
        // `xdg-open` is the cross-desktop standard; `gio open` is the fallback
        // shipped with GLib (present even on minimal GTK setups).
        try_spawn("xdg-open", &[url]).or_else(|_| try_spawn("gio", &["open", url]))
    }

    #[cfg(target_os = "macos")]
    {
        try_spawn("open", &[url])
    }

    #[cfg(target_os = "windows")]
    {
        // `start` is a cmd builtin; the empty first argument is the window
        // title, otherwise a quoted URL would land there instead.
        try_spawn("cmd", &["/C", "start", "", url])
    }
}

fn is_web_link(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

fn try_spawn(program: &str, args: &[&str]) -> Result<(), String> {
    let mut command = Command::new(program);
    crate::proc::system_loader_env(&mut command);
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("{program}: {e}"))?;

    // Reap the child off the UI thread: the browser stays alive long after the
    // click, and we do not want a zombie hanging off the app.
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_web_link;

    #[test]
    fn only_web_links_are_accepted() {
        assert!(is_web_link("https://jdm.coffee"));
        assert!(is_web_link("http://example.com/a?b=c"));
        assert!(!is_web_link("file:///etc/passwd"));
        assert!(!is_web_link("javascript:alert(1)"));
        assert!(!is_web_link("--version"));
    }
}
