//! YouTube link to video id. Pure functions, no I/O.

/// A YouTube id is exactly 11 characters of `[A-Za-z0-9_-]`.
fn is_video_id(text: &str) -> bool {
    text.len() == 11
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Extract the id from the URL shapes people actually paste (or a bare id).
///
/// Written by hand rather than with a URL crate: the only inputs are YouTube
/// links and ids, and this keeps the parser testable without a dependency.
pub fn parse_video_id(raw: &str) -> Option<String> {
    let text = raw.trim();
    if is_video_id(text) {
        return Some(text.to_string());
    }
    let without_scheme = text
        .strip_prefix("https://")
        .or_else(|| text.strip_prefix("http://"))
        .unwrap_or(text);
    let (authority, rest) = match without_scheme.find('/') {
        Some(i) => (&without_scheme[..i], &without_scheme[i + 1..]),
        None => (without_scheme, ""),
    };
    let host = authority
        .trim_start_matches("www.")
        .trim_start_matches("m.")
        .split(':')
        .next()
        .unwrap_or("");
    let (path, query) = match rest.find('?') {
        Some(i) => (&rest[..i], &rest[i + 1..]),
        None => (rest, ""),
    };
    if host == "youtu.be" {
        let id = path.split('/').next().unwrap_or("");
        return is_video_id(id).then(|| id.to_string());
    }
    if host == "youtube.com" || host == "music.youtube.com" {
        for pair in query.split('&') {
            if let Some(value) = pair.strip_prefix("v=") {
                if is_video_id(value) {
                    return Some(value.to_string());
                }
            }
        }
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        for (i, part) in parts.iter().enumerate() {
            if matches!(*part, "shorts" | "embed" | "live") {
                if let Some(id) = parts.get(i + 1) {
                    if is_video_id(id) {
                        return Some(id.to_string());
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_video_ids() {
        assert_eq!(
            parse_video_id("dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://youtu.be/dQw4w9WgXcQ?t=42").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://music.youtube.com/watch?v=dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_video_id("https://example.com/watch?v=dQw4w9WgXcQ"),
            None
        );
        assert_eq!(parse_video_id("nope"), None);
    }
}
