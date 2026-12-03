use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum YoutubeTarget {
    DirectFeed {
        feed_url: String,
        channel_id: Option<String>,
    },
    ChannelId {
        channel_id: String,
        feed_url: String,
    },
    Playlist {
        playlist_id: String,
        feed_url: String,
    },
    ChannelPage {
        page_url: String,
    },
    Video {
        video_id: String,
        watch_url: String,
    },
}

pub fn looks_like_youtube_url(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    trimmed.contains("youtube.com") || trimmed.contains("youtu.be")
}

pub fn valid_youtube_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn canonical_youtube_watch_url(video_id: &str) -> String {
    format!("https://www.youtube.com/watch?v={video_id}")
}

pub fn youtube_channel_feed_url(channel_id: &str) -> String {
    format!("https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}")
}

pub fn youtube_playlist_feed_url(playlist_id: &str) -> String {
    format!("https://www.youtube.com/feeds/videos.xml?playlist_id={playlist_id}")
}

pub(super) fn is_youtube_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "youtu.be"
        || lower == "youtube.com"
        || lower.ends_with(".youtube.com")
        || lower == "youtube-nocookie.com"
        || lower.ends_with(".youtube-nocookie.com")
}

pub fn parse_youtube_video_id(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if !is_youtube_host(&host) {
        return None;
    }
    if host == "youtu.be" {
        let seg = url.path_segments()?.next()?;
        return valid_youtube_video_id(seg).then(|| seg.to_string());
    }
    let path = url.path();
    if path == "/watch" {
        for (k, v) in url.query_pairs() {
            if k == "v" && valid_youtube_video_id(&v) {
                return Some(v.into_owned());
            }
        }
        return None;
    }
    for prefix in ["/live/", "/shorts/", "/embed/", "/v/"] {
        if let Some(rest) = path.strip_prefix(prefix) {
            let seg = rest.split('/').next().unwrap_or("");
            if valid_youtube_video_id(seg) {
                return Some(seg.to_string());
            }
        }
    }
    None
}

pub fn classify_youtube_url(url: &Url) -> Option<YoutubeTarget> {
    let host = url.host_str()?.to_ascii_lowercase();
    if !is_youtube_host(&host) {
        return None;
    }
    if let Some(video_id) = parse_youtube_video_id(url.as_str()) {
        return Some(YoutubeTarget::Video {
            watch_url: canonical_youtube_watch_url(&video_id),
            video_id,
        });
    }
    if host == "youtu.be" {
        return None;
    }
    let path = url.path();
    if path == "/feeds/videos.xml" {
        let mut channel_id = None;
        let mut has_playlist = false;
        for (k, v) in url.query_pairs() {
            if k == "channel_id" && !v.is_empty() {
                channel_id = Some(v.into_owned());
            } else if k == "playlist_id" && !v.is_empty() {
                has_playlist = true;
            }
        }
        if channel_id.is_some() || has_playlist {
            return Some(YoutubeTarget::DirectFeed {
                feed_url: url.to_string(),
                channel_id,
            });
        }
    }
    if path == "/playlist" {
        for (k, v) in url.query_pairs() {
            if k == "list"
                && v.len() >= 10
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                let pid = v.into_owned();
                return Some(YoutubeTarget::Playlist {
                    feed_url: youtube_playlist_feed_url(&pid),
                    playlist_id: pid,
                });
            }
        }
    }
    if let Some(rest) = path.strip_prefix("/channel/") {
        let cid = rest.split('/').next().unwrap_or("");
        if cid.starts_with("UC")
            && cid.len() >= 16
            && cid
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Some(YoutubeTarget::ChannelId {
                feed_url: youtube_channel_feed_url(cid),
                channel_id: cid.to_string(),
            });
        }
    }
    if path.starts_with("/@") || path.starts_with("/c/") || path.starts_with("/user/") {
        return Some(YoutubeTarget::ChannelPage {
            page_url: url.to_string(),
        });
    }
    None
}

pub fn is_youtube_short_item(link: &str, title: &str, duration_sec: Option<u32>) -> bool {
    if link.to_ascii_lowercase().contains("/shorts/") {
        return true;
    }
    if let Some(d) = duration_sec {
        if d > 0 && d <= 60 {
            return true;
        }
    }
    let lower = title.to_ascii_lowercase();
    lower.contains("#shorts") || lower.ends_with("#short")
}

pub(super) fn parse_clock_str(raw: &str) -> Option<f64> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    match parts.as_slice() {
        [m, s] => {
            let mins = m.parse::<u32>().ok()?;
            let secs = s.parse::<u32>().ok()?;
            if secs >= 60 {
                return None;
            }
            Some((mins * 60 + secs) as f64)
        }
        [h, m, s] => {
            let hours = h.parse::<u32>().ok()?;
            let mins = m.parse::<u32>().ok()?;
            let secs = s.parse::<u32>().ok()?;
            if mins >= 60 || secs >= 60 {
                return None;
            }
            Some((hours * 3600 + mins * 60 + secs) as f64)
        }
        _ => None,
    }
}

pub fn format_clock(seconds: f64) -> String {
    let whole = seconds.max(0.0).floor() as u64;
    let h = whole / 3600;
    let m = (whole % 3600) / 60;
    let s = whole % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_youtube_videos_channels_playlists_and_shorts() {
        assert_eq!(
            parse_youtube_video_id("https://youtu.be/zjkBMFhNj_g?si=abc"),
            Some("zjkBMFhNj_g".into())
        );
        assert_eq!(
            parse_youtube_video_id("https://www.youtube.com/watch?v=zjkBMFhNj_g&t=120s"),
            Some("zjkBMFhNj_g".into())
        );
        assert_eq!(
            parse_youtube_video_id("https://www.youtube.com/live/zjkBMFhNj_g"),
            Some("zjkBMFhNj_g".into())
        );

        let handle_u = Url::parse("https://www.youtube.com/@AndrejKarpathy").unwrap();
        assert_eq!(
            classify_youtube_url(&handle_u),
            Some(YoutubeTarget::ChannelPage {
                page_url: "https://www.youtube.com/@AndrejKarpathy".into()
            })
        );

        let pl_u =
            Url::parse("https://www.youtube.com/playlist?list=PLAqhIrjkxbuWI23v9cThsA9GvCAUhRvKZ")
                .unwrap();
        assert_eq!(
            classify_youtube_url(&pl_u),
            Some(YoutubeTarget::Playlist {
                playlist_id: "PLAqhIrjkxbuWI23v9cThsA9GvCAUhRvKZ".into(),
                feed_url: "https://www.youtube.com/feeds/videos.xml?playlist_id=PLAqhIrjkxbuWI23v9cThsA9GvCAUhRvKZ"
                    .into(),
            })
        );

        assert!(is_youtube_short_item(
            "https://www.youtube.com/shorts/abcdefghijk",
            "Quick tip",
            Some(120)
        ));
        assert!(is_youtube_short_item(
            "https://www.youtube.com/watch?v=abcdefghijk",
            "Clip",
            Some(48)
        ));
        assert!(is_youtube_short_item(
            "https://www.youtube.com/watch?v=abcdefghijk",
            "Demo #shorts",
            None
        ));
        assert!(!is_youtube_short_item(
            "https://www.youtube.com/watch?v=zjkBMFhNj_g",
            "Intro to LLMs",
            Some(3600)
        ));
    }
}
