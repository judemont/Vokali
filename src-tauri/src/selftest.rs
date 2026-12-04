//! Headless check (`vokali --selftest [--download <url>]`).
//!
//! JSON output on stdout, code 0/1 — usable in CI. Runs BEFORE any
//! GTK/WebKit initialization, therefore without a display: it is the only place
//! in the binary that runs on a machine without a graphical server.

use serde_json::{json, Map, Value};

use crate::library;
use crate::ytdlp::{self, DownloadProgress};

const NO_PROGRESS: fn(DownloadProgress) = |_| {};

/// If `--selftest` is present: run, print, and return the exit code.
pub fn maybe_run() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if !args.iter().any(|arg| arg == "--selftest") {
        return None;
    }
    let download = args
        .iter()
        .position(|arg| arg == "--download")
        .and_then(|index| args.get(index + 1).cloned());
    let result = run(download);
    let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
    println!(
        "{}",
        serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string())
    );
    Some(if ok { 0 } else { 1 })
}

fn run(download: Option<String>) -> Value {
    let mut result = Map::new();
    let bin = match ytdlp::ensure(&NO_PROGRESS) {
        Ok(bin) => bin,
        Err(error) => {
            result.insert("ok".to_string(), json!(false));
            result.insert("error".to_string(), json!(error));
            return Value::Object(result);
        }
    };
    result.insert("ytdlp".to_string(), json!(ytdlp::status()));
    result.insert("library".to_string(), json!(library::list().len()));
    // The video export spawns FFmpeg: whether it can be found depends on the
    // environment the app is launched from, never on the app itself.
    result.insert("ffmpeg".to_string(), crate::export::ffmpeg_status());

    match download {
        Some(url) => match ytdlp::download_track(&url, &NO_PROGRESS) {
            Ok(meta) => {
                result.insert(
                    "download".to_string(),
                    json!({ "id": meta.id, "title": meta.title, "duration": meta.duration }),
                );
            }
            Err(error) => {
                result.insert("ok".to_string(), json!(false));
                result.insert("error".to_string(), json!(error));
                return Value::Object(result);
            }
        },
        None => {
            result.insert("bin".to_string(), json!(bin.to_string_lossy()));
        }
    }
    result.insert("ok".to_string(), json!(true));
    Value::Object(result)
}
