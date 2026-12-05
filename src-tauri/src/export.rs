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

/// Names FFmpeg is installed under. Windows needs the suffix: a bare
/// `ffmpeg` never matches a file there, which silently hid the encoder.
fn binary_names(os: &str) -> &'static [&'static str] {
    if os == "windows" {
        &["ffmpeg.exe"]
    } else {
        &["ffmpeg"]
    }
}

/// How to get FFmpeg on that system, in the error message.
fn install_hint(os: &str) -> &'static str {
    match os {
        "windows" => "for example: winget install ffmpeg",
        "macos" => "for example: brew install ffmpeg",
        _ => "for example: sudo apt install ffmpeg",
    }
}

/// The first FFmpeg found in those directories, under this platform's name.
fn find_in_path(dirs: impl Iterator<Item = PathBuf>, os: &str) -> Option<PathBuf> {
    for dir in dirs {
        for name in binary_names(os) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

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
            let os = std::env::consts::OS;
            let path = std::env::var_os("PATH")
                .and_then(|paths| find_in_path(std::env::split_paths(&paths), os));
            match path {
                Some(p) => Ok(p),
                None => Err(format!(
                    "video export needs FFmpeg on this system — install it and try again ({})",
                    install_hint(os)
                )),
            }
        })
        .clone()
}

/// FFmpeg as the export sees it, for the headless selftest: a packaged app
/// must be able to say why its export would fail without opening a window.
pub fn ffmpeg_status() -> serde_json::Value {
    match resolve_ffmpeg() {
        Ok(path) => serde_json::json!({ "found": true, "path": path.to_string_lossy() }),
        Err(error) => serde_json::json!({ "found": false, "error": error }),
    }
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

    let audio = PathBuf::from(&meta.file);
    let session = spawn_session(&ffmpeg, fps, &audio, output)?;
    let path = session.output.display().to_string();
    *guard = Some(session);
    Ok(path)
}

/// Spawns FFmpeg for one export: frames on stdin, the audio file, an MP4 out.
///
/// Split out of [`begin`] so a whole export can be driven without a Tauri app
/// handle — the regression test below does exactly that.
fn spawn_session(
    ffmpeg: &Path,
    fps: u32,
    audio: &Path,
    output: PathBuf,
) -> Result<Session, String> {
    let mut command = Command::new(ffmpeg);
    command
        .args(build_args(fps, audio, &output))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    crate::proc::hide_console(&mut command);
    // System FFmpeg must not load the bundle's libraries (AppImage case).
    crate::proc::system_loader_env(&mut command);
    let mut child = command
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

    Ok(Session {
        output,
        child,
        sender,
        writer_error,
        stderr_tail,
    })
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
        return Err(format!("{error}\n{}", stderr_text(&session.stderr_tail)));
    }
    session
        .sender
        .send(bytes.clone())
        .map_err(|_| format!("the encoder stopped\n{}", stderr_text(&session.stderr_tail)))
}

/// Closes stdin (last frame sent), waits for FFmpeg to finalize, returns the
/// path of the finished video.
pub fn finish() -> Result<String, String> {
    let mut guard = sessions().lock().map_err(|_| "export state poisoned")?;
    let Some(session) = guard.take() else {
        return Err("no export is running".to_string());
    };
    finish_session(session)
}

/// Ends one export: closes the frame pipe, then waits for the MP4.
///
/// The order matters and is the whole point of this function. FFmpeg keeps
/// waiting for frames — even with `-shortest` — so it only writes the MP4
/// index (and, with `+faststart`, only produces the final file at all) once
/// its stdin reaches EOF. Dropping the sender is what closes the channel and
/// therefore the pipe: waiting first would leave a video that no player can
/// open until the app exits.
fn finish_session(session: Session) -> Result<String, String> {
    let Session {
        output,
        mut child,
        sender,
        stderr_tail,
        writer_error: _,
    } = session;
    // EOF: the writer thread ends, drops stdin, FFmpeg finalizes and exits.
    drop(sender);
    if let Err(err) = wait_for_child(&mut child, FINAL_WAIT) {
        let tail = stderr_text(&stderr_tail);
        return Err(if tail.is_empty() {
            err
        } else {
            format!("{err}\n{tail}")
        });
    }
    let status = child
        .wait()
        .map_err(|e| format!("could not wait for FFmpeg: {e}"))?;
    if status.success() {
        Ok(output.display().to_string())
    } else {
        Err(stderr_text(&stderr_tail))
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
fn stderr_text(tail: &Arc<Mutex<Vec<u8>>>) -> String {
    let tail = tail.lock().unwrap_or_else(|p| p.into_inner());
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
    fn ffmpeg_is_looked_up_under_each_platforms_name() {
        assert_eq!(binary_names("linux"), ["ffmpeg"]);
        assert_eq!(binary_names("windows"), ["ffmpeg.exe"]);
        assert!(install_hint("windows").contains("winget"));
        assert!(install_hint("linux").contains("apt"));

        let root = std::env::temp_dir().join(format!("vokali-ffmpeg-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("temp dir");
        for os in ["linux", "windows"] {
            std::fs::write(root.join(binary_names(os)[0]), b"").expect("fake ffmpeg");
        }

        assert_eq!(
            find_in_path(std::iter::once(root.clone()), "linux"),
            Some(root.join("ffmpeg"))
        );
        // The bug this guards: on Windows the bare name never matches.
        assert_eq!(
            find_in_path(std::iter::once(root.clone()), "windows"),
            Some(root.join("ffmpeg.exe"))
        );
        assert_eq!(
            find_in_path(std::iter::once(root.join("absent")), "linux"),
            None
        );

        let _ = std::fs::remove_dir_all(&root);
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

    // ── the real thing: a few seconds piped into FFmpeg ──────────────────────
    // Ignored by default (needs FFmpeg on the PATH and spawns processes); run
    // it with `cargo test --lib -- --ignored` after touching the pipeline.

    /// Builds a tiny export fixture: 2 s of audio and 48 JPEG frames.
    fn fixture(dir: &Path) -> (PathBuf, Vec<Vec<u8>>) {
        std::fs::create_dir_all(dir).expect("fixture dir");
        let ffmpeg = resolve_ffmpeg().expect("ffmpeg");
        let run = |args: &[&str]| {
            let mut command = Command::new(&ffmpeg);
            command
                .args(args)
                .current_dir(dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // Same rule as the real spawns: the fixture must survive an
            // LD_LIBRARY_PATH polluted by an AppImage (the test runs under one
            // on purpose, to prove the app clears it).
            crate::proc::system_loader_env(&mut command);
            let status = command.status().expect("ffmpeg fixture step");
            assert!(status.success(), "ffmpeg fixture step failed: {args:?}");
        };
        run(&[
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:a",
            "aac",
            "-y",
            "audio.m4a",
        ]);
        run(&[
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=160x90:rate=24",
            "-frames:v",
            "48",
            "-y",
            "frame%03d.jpg",
        ]);
        let frames = (1..=48)
            .map(|i| std::fs::read(dir.join(format!("frame{i:03}.jpg"))).expect("fixture frame"))
            .collect();
        (dir.join("audio.m4a"), frames)
    }

    /// A missing stdin EOF leaves the MP4 unwritten; the EOF produces a video
    /// FFmpeg reports as complete. This is the bug the export shipped with.
    #[test]
    #[ignore = "spawns ffmpeg"]
    fn an_export_only_becomes_a_video_once_stdin_is_closed() {
        let root = std::env::temp_dir().join(format!("vokali-export-test-{}", std::process::id()));
        let (audio, frames) = fixture(&root);

        // 1. Frames sent, sender still alive: FFmpeg must still be waiting.
        let output = root.join("no-eof.mp4");
        let session = spawn_session(
            &resolve_ffmpeg().expect("ffmpeg"),
            24,
            &audio,
            output.clone(),
        )
        .expect("spawn");
        for frame in &frames {
            session.sender.send(frame.clone()).expect("send frame");
        }
        std::thread::sleep(Duration::from_secs(2));
        assert!(
            !output.exists(),
            "without EOF FFmpeg must not produce the final file"
        );

        // 2. The same session, closed properly: a complete, playable video.
        let path = finish_session(session).expect("finish");
        assert!(output.exists(), "the finished export must exist");
        let bytes = std::fs::read(&path).expect("read export");
        assert!(
            bytes.windows(4).any(|w| w == b"ftyp"),
            "an MP4 needs its ftyp box"
        );
        assert!(
            bytes.windows(4).any(|w| w == b"moov"),
            "an MP4 without moov cannot be played"
        );
        assert!(bytes.len() > 10_000, "the export looks empty");

        let _ = std::fs::remove_dir_all(&root);
    }
}
