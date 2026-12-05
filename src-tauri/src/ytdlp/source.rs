//! YouTube link parsing: which id, and is it a track or a playlist.
//! Pure functions, no I/O.

use serde::Serialize;

/// A YouTube id is exactly 11 characters of `[A-Za-z0-9_-]`.
pub(crate) fn is_video_id(text: &str) -> bool {
    text.len() == 11
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// What a pasted link points at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    /// One video.
    Track,
    /// A playlist, an album or a radio mix (a `list=` id).
    Playlist,
}

/// The result of reading a pasted link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LinkInfo {
    pub kind: LinkKind,
    /// Video id for a track, list id for a playlist.
    pub id: String,
}

/// Split a link into (host, path, query), the only parts we read.
///
/// Written by hand rather than with a URL crate: the only inputs are YouTube
/// links and ids, and this keeps the parser testable without a dependency.
fn split(raw: &str) -> (String, &str, &str) {
    let text = raw.trim();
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
        .unwrap_or("")
        .to_string();
    let (path, query) = match rest.find('?') {
        Some(i) => (&rest[..i], &rest[i + 1..]),
        None => (rest, ""),
    };
    (host, path, query)
}

/// Value of a query parameter, without any of the other ones.
fn query_value<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    let prefix = format!("{key}=");
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix(prefix.as_str()))
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// A YouTube list id (`PL…` playlist, `OLAK5uy_…` album, `RD…` mix, `UU…`).
fn is_list_id(text: &str) -> bool {
    (10..=64).contains(&text.len())
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Extract the id from the URL shapes people actually paste (or a bare id).
pub fn parse_video_id(raw: &str) -> Option<String> {
    let text = raw.trim();
    if is_video_id(text) {
        return Some(text.to_string());
    }
    let (host, path, query) = split(text);
    if host == "youtu.be" {
        let id = path.split('/').next().unwrap_or("");
        return is_video_id(id).then(|| id.to_string());
    }
    if host == "youtube.com" || host == "music.youtube.com" {
        if let Some(value) = query_value(query, "v") {
            if is_video_id(value) {
                return Some(value.to_string());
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

/// Classify a pasted link: a single track, or a whole playlist.
///
/// A link carrying both `v=` and `list=` (what YouTube puts in the address bar
/// while a playlist plays) is read as the track the viewer was looking at: that
/// is what copying the address bar means. A playlist link has no `v=`.
pub fn parse_link(raw: &str) -> Option<LinkInfo> {
    let text = raw.trim();
    if is_video_id(text) {
        return Some(LinkInfo {
            kind: LinkKind::Track,
            id: text.to_string(),
        });
    }
    let (host, _path, query) = split(text);
    if !matches!(
        host.as_str(),
        "youtube.com" | "music.youtube.com" | "youtu.be"
    ) {
        return None;
    }
    if query_value(query, "v").is_none() {
        if let Some(list) = query_value(query, "list").filter(|id| is_list_id(id)) {
            return Some(LinkInfo {
                kind: LinkKind::Playlist,
                id: list.to_string(),
            });
        }
    }
    parse_video_id(text).map(|id| LinkInfo {
        kind: LinkKind::Track,
        id,
    })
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

    #[test]
    fn classifies_tracks_and_playlists() {
        let track = |id: &str| {
            Some(LinkInfo {
                kind: LinkKind::Track,
                id: id.to_string(),
            })
        };
        let playlist = |id: &str| {
            Some(LinkInfo {
                kind: LinkKind::Playlist,
                id: id.to_string(),
            })
        };

        // A plain track, however it is pasted.
        assert_eq!(parse_link("dQw4w9WgXcQ"), track("dQw4w9WgXcQ"));
        assert_eq!(
            parse_link("https://music.youtube.com/watch?v=dQw4w9WgXcQ"),
            track("dQw4w9WgXcQ")
        );

        // A playlist: no `v=`, a `list=`.
        assert_eq!(
            parse_link("https://music.youtube.com/playlist?list=OLAK5uy_kABCDEFGHI"),
            playlist("OLAK5uy_kABCDEFGHI")
        );
        assert_eq!(
            parse_link("https://www.youtube.com/playlist?list=PL123456789abcdef"),
            playlist("PL123456789abcdef")
        );

        // A track inside a playlist (address bar while playing): the track wins.
        assert_eq!(
            parse_link("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123456789abcdef"),
            track("dQw4w9WgXcQ")
        );

        // Track parameters (`si`, `t`) never change the classification.
        assert_eq!(
            parse_link("https://youtu.be/dQw4w9WgXcQ?si=abcdef123456&t=42"),
            track("dQw4w9WgXcQ")
        );

        // A list parameter too short to be a real playlist id is not one.
        assert_eq!(
            parse_link("https://www.youtube.com/playlist?list=abc"),
            None
        );
        assert_eq!(
            parse_link("https://example.com/playlist?list=PL123456789abcdef"),
            None
        );
        assert_eq!(parse_link("nope"), None);
    }
}
