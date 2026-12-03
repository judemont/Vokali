//! VIDEO EXPORT — one ffmpeg child process fed JPEG frames through stdin.
//!
//! The renderer paints the karaoke off-screen (same deterministic engine as
//! the screen), encodes each frame to JPEG and streams the bytes over IPC.
//! This side of the bridge:
//!
//!   * finds FFmpeg on the system (`VOKALI_FFMPEG` first, then `PATH`);
//!   * spawns it once per export, frames on stdin, the local audio file as
//!     the second input, muxed to an MP4 in the user's video folder;
//!   * owns one session at a time — `begin` → `frame`* → `finish|cancel`.
//!
//! The heavy writes run on a dedicated thread (the pipe blocks while FFmpeg
//! digests), so an IPC command never stalls the event loop. FFmpeg's stderr
//! is kept as a rolling tail: a failed export says why, without a log file.
//!
//! Nothing is downloaded or bundled: FFmpeg is expected on the system, and
//! the error says exactly how to get it.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::ipc::InvokeBody;
use tauri::{AppHandle, Manager};

use crate::library;
use crate::paths;

/// What the renderer asks for (IPC contract: camelCase fields on the JS side).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub track_id: String,
    pub title: String,
}

/// How long FFmpeg may take to flush after the last frame (seconds).
const FINAL_WAIT: Duration = Duration::from_secs(180);
/// How much of FFmpeg's stderr we keep for the error message.
const STDERR_TAIL: usize = 8 * 1024;

/// The running export. `sender` is the frame channel; dropping it closes
/// FFmpeg's stdin, which is how the video ends.
struct Session {
    output: PathBuf,
    child: Child,
    sender: Sender<Vec<u8>>,
    /// First write failure on the stdin pipe (FFmpeg died, disk full…).
    writer_error: Arc<Mutex<Option<String>>>,
    /// Rolling tail of FFmpeg's stderr, read until the child exits.
    stderr_tail: Arc<Mutex<Vec<u8>>>,
}

static SESSION: OnceLock<Mutex<Option<Session>>> = OnceLock::new();

fn sessions() -> &'static Mutex<Option<Session>> {
    SESSION.get_or_init(|| Mutex::new(None))
}

// ── FFmpeg discovery ─────────────────────────────────────────────────────────

/// The export encoder: `VOKALI_FFMPEG` first, then any `ffmpeg` on the PATH.
fn resolve_ffmpeg() -> Result<PathBuf, String> {
    static CACHE: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            if let Some(from_env) = std::env::var_os("VOKALI_FFMPEG") {
                let path = PathBuf::from(from_env);
                if path.is_file() {
                    return Ok(path);
                }
                return Err(format!(
                    "VOKALI_FFMPEG points to a missing file: {}",
                    path.display()
                ));
            }
            let path = std::env::var_os("PATH").and_then(|paths| {
                std::env::split_paths(&paths)
                    .map(|dir| dir.join("ffmpeg"))
                    .find(|p| p.is_file())
            });
            match path {
                Some(p) => Ok(p),
                None => Err(
                    "video export needs FFmpeg on this system — install it and try again \
                     (for example: sudo apt install ffmpeg)"
                        .to_string(),
                ),
            }
        })
        .clone()
}

// ── naming ───────────────────────────────────────────────────────────────────

/// A file-name-safe version of the track title (letters, digits, - _ . space).
fn sanitize_title(title: &str) -> String {
    let mut out = String::new();
    let mut previous_sep = true; // also trims leading separators
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            previous_sep = false;
        } else if !previous_sep && (ch == ' ' || ch == '-' || ch == '_' || ch == '.') {
            out.push(if ch == ' ' { ' ' } else { ch });
            previous_sep = true;
        }
        // Anything else (punctuation, accents, emoji…) is dropped.
    }
    let trimmed = out.trim().to_string();
    if trimmed.is_empty() {
        "vokali-export".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// The output folder: the user's video folder when the system has one, else
/// a folder in the app data. The export notification shows the full path.
fn exports_dir(app: &AppHandle) -> PathBuf {
    match app.path().video_dir() {
        Ok(videos) => videos.join("Vokali"),
        Err(_) => paths::data_dir().join("exports"),
    }
}

/// `<exports>/<title>.mp4`, with a `-2`, `-3`… suffix if it already exists.
fn output_path(dir: &Path, title: &str) -> PathBuf {
    let stem = sanitize_title(title);
    let mut candidate = dir.join(format!("{stem}.mp4"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}-{n}.mp4"));
        n += 1;
    }
    candidate
}

// ── FFmpeg invocation ────────────────────────────────────────────────────────

/// The argument list, split out so it can be unit-tested.
fn build_args(fps: u32, audio: &Path, output: &Path) -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        // Input 0: the JPEG frames streamed by the renderer.
        "-f".into(),
        "image2pipe".into(),
        "-framerate".into(),
        fps.to_string(),
        "-c:v".into(),
        "mjpeg".into(),
        "-i".into(),
        "pipe:0".into(),
        // Input 1: the audio file from the library, muxed as-is.
        "-i".into(),
        audio.display().to_string(),
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        "1:a:0".into(),
        // H.264: plays everywhere, YUV420P keeps TVs happy.
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "veryfast".into(),
        "-crf".into(),
        "20".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "192k".into(),
        "-shortest".into(),
        // MP4 index at the head: the file plays while still being copied.
        "-movflags".into(),
        "+faststart".into(),
        output.display().to_string(),
    ]
}

// ── session lifecycle ─────────────────────────────────────────────────────────

/// Starts the export: resolves FFmpeg, spawns it, returns the output path.
pub fn begin(app: &AppHandle, request: ExportRequest) -> Result<String, String> {
    let (width, height, fps) = (request.width, request.height, request.fps);
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return Err(format!("unsupported export size: {width}x{height}"));
    }
    if fps == 0 || fps > 60 {
        return Err(format!("unsupported export frame rate: {fps}"));
    }

    let mut guard = sessions().lock().map_err(|_| "export state poisoned")?;
    if guard.is_some() {
        return Err("an export is already running".to_string());
    }

    let ffmpeg = resolve_ffmpeg()?;
    let meta = library::existing(&request.track_id)
        .ok_or_else(|| "this track is no longer in the library".to_string())?;
    let dir = exports_dir(app);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    let output = output_path(&dir, &request.title);

    let mut child = Command::new(&ffmpeg)
        .args(build_args(fps, Path::new(&meta.file), &output))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start FFmpeg ({e})"))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "FFmpeg opened without a stdin pipe".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "FFmpeg opened without a stderr pipe".to_string())?;

    let writer_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let stderr_tail: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::with_capacity(STDERR_TAIL)));
    let (sender, receiver) = std::sync::mpsc::channel::<Vec<u8>>();

    // The pipe writer: owns stdin, exits when the channel closes (end of
    // video) — dropping stdin is the EOF that makes FFmpeg finalize the file.
    {
        let writer_error = Arc::clone(&writer_error);
        std::thread::spawn(move || {
            let mut stdin = stdin;
            let mut error: Option<String> = None;
            while let Ok(bytes) = receiver.recv() {
                // A lone writer frame: insert an explicit error boundary.
                if let Err(e) = std::io::Write::write_all(&mut stdin, &bytes) {
                    error = Some(format!("FFmpeg stopped reading frames: {e}"));
                    break;
                }
            }
            drop(stdin);
            *writer_error.lock().unwrap_or_else(|p| p.into_inner()) = error;
        });
    }
    // The stderr tail: keeps the last bytes so a failure can explain itself.
    {
        let stderr_tail = Arc::clone(&stderr_tail);
        std::thread::spawn(move || {
            let mut stderr = stderr;
            let mut chunk = [0u8; 1024];
            while let Ok(n) = stderr.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut tail = stderr_tail.lock().unwrap_or_else(|p| p.into_inner());
                tail.extend_from_slice(&chunk[..n]);
                if tail.len() > STDERR_TAIL * 2 {
                    let excess = tail.len() - STDERR_TAIL;
                    tail.drain(..excess);
                }
            }
        });
    }

    let path = output.display().to_string();
    *guard = Some(Session {
        output,
        child,
        sender,
        writer_error,
        stderr_tail,
    });
    Ok(path)
}

/// Appends one JPEG frame. The pipe itself blocks on the writer thread, so
/// this only fails when FFmpeg died (or nobody started an export).
pub fn push_frame(body: &InvokeBody) -> Result<(), String> {
    let bytes = match body {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => return Err("a frame must be sent as raw bytes".to_string()),
    };
    let guard = sessions().lock().map_err(|_| "export state poisoned")?;
    let session = guard.as_ref().ok_or("no export is running")?;
    // Reject dead sessions with the real reason, not a bare channel error.
    if let Some(error) = session
        .writer_error
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
    {
        return Err(format!("{error}\n{}", session_failure(session)));
    }
    session
        .sender
        .send(bytes.clone())
        .map_err(|_| format!("the encoder stopped\n{}", session_failure(session)))
}

/// Closes stdin (last frame sent), waits for FFmpeg to finalize, returns the
/// path of the finished video.
pub fn finish() -> Result<String, String> {
    let mut guard = sessions().lock().map_err(|_| "export state poisoned")?;
    let Some(mut session) = guard.take() else {
        return Err("no export is running".to_string());
    };
    // Dropping the sender closes the channel → the writer drops stdin → EOF.
    wait_for_child(&mut session.child, FINAL_WAIT)?;
    let status = session
        .child
        .wait()
        .map_err(|e| format!("could not wait for FFmpeg: {e}"))?;
    if status.success() {
        Ok(session.output.display().to_string())
    } else {
        Err(session_failure(&session))
    }
}

/// Kills a running export (user pressed cancel, or the app is closing).
pub fn cancel() {
    let mut guard = match sessions().lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    if let Some(mut session) = guard.take() {
        let _ = session.child.kill();
        let _ = session.child.wait();
    }
}

/// The last lines of FFmpeg's stderr — a failure must say why.
fn session_failure(session: &Session) -> String {
    let tail = session
        .stderr_tail
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let text = String::from_utf8_lossy(&tail);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        "FFmpeg failed".to_string()
    } else {
        trimmed.to_string()
    }
}

/// `wait` with a timeout, so a wedged FFmpeg cannot hang the command forever.
fn wait_for_child(child: &mut Child, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    return Err("FFmpeg did not finish in time".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(format!("could not wait for FFmpeg: {e}")),
        }
    }
}

// ── unit tests (pure functions only — no process, no session) ─────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_become_file_names() {
        assert_eq!(
            sanitize_title("Never Gonna Give You Up"),
            "Never Gonna Give You Up"
        );
        assert_eq!(sanitize_title("  Wait!!! (What?)  "), "Wait What");
        assert_eq!(sanitize_title("AC/DC: Back in Black"), "ACDC Back in Black");
        assert_eq!(sanitize_title("!!!"), "vokali-export");
        assert_eq!(
            sanitize_title("Höllenzollern überm Rhein"),
            "Hllenzollern berm Rhein"
        );
    }

    #[test]
    fn titles_are_capped_in_length() {
        let long = "a".repeat(300);
        assert_eq!(sanitize_title(&long).chars().count(), 80);
    }

    #[test]
    fn args_mux_frames_and_audio() {
        let args = build_args(30, Path::new("/tmp/song.m4a"), Path::new("/tmp/out.mp4"));
        let joined = args.join(" ");
        assert!(joined.contains("image2pipe"));
        assert!(joined.contains("-framerate 30"));
        assert!(joined.contains("-i pipe:0"));
        assert!(joined.contains("-i /tmp/song.m4a"));
        assert!(joined.contains("libx264"));
        assert!(joined.contains("aac"));
        assert!(joined.ends_with("/tmp/out.mp4"));
        assert_eq!(args[0], "-hide_banner");
    }
}
