use serde::{Deserialize, Serialize};
use url::Url;

pub const YOUTUBE_STAGE_LABEL: &str = "youtube-stage";
pub const YOUTUBE_STAGE_TITLE_PREFIX: &str = "__QUIRE_YT__:";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeStageBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl YoutubeStageBounds {
    pub fn is_valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width >= 16.0
            && self.height >= 16.0
    }

    pub fn approx_eq(&self, other: &Self) -> bool {
        (self.x - other.x).abs() < 0.25
            && (self.y - other.y).abs() < 0.25
            && (self.width - other.width).abs() < 0.25
            && (self.height - other.height).abs() < 0.25
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeStageSyncInput {
    pub video_id: Option<String>,
    pub bounds: Option<YoutubeStageBounds>,
    pub visible: bool,
    pub start_sec: Option<f64>,
    pub playback_rate: Option<f64>,
    pub autoplay: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeStageTelemetry {
    #[serde(default)]
    pub seq: Option<u64>,
    pub event: String,
    #[serde(default)]
    pub video_id: Option<String>,
    #[serde(default)]
    pub playing: Option<bool>,
    #[serde(default)]
    pub ended: Option<bool>,
    #[serde(default)]
    pub current_time: Option<f64>,
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub playback_rate: Option<f64>,
    #[serde(default)]
    pub ad_showing: Option<bool>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
}

pub fn is_interactive_google_signin_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if host != "accounts.google.com" && host != "accounts.youtube.com" {
        return false;
    }
    let path = url.path().to_ascii_lowercase();
    path.contains("servicelogin")
        || path.contains("accountchooser")
        || path.contains("interactivelogin")
        || path.starts_with("/signin")
        || path.starts_with("/v3/signin")
}

pub fn is_allowed_stage_navigation(url: &Url) -> bool {
    match url.scheme() {
        "about" | "blob" => true,
        "https" => {
            let host = url.host_str().unwrap_or("").to_ascii_lowercase();
            host == "youtube.com"
                || host.ends_with(".youtube.com")
                || host == "youtube-nocookie.com"
                || host.ends_with(".youtube-nocookie.com")
                || host == "youtu.be"
                || host == "google.com"
                || host.ends_with(".google.com")
                || host.ends_with(".googleapis.com")
                || host.ends_with(".gstatic.com")
                || host.ends_with(".ytimg.com")
                || host.ends_with(".ggpht.com")
                || host == "googlevideo.com"
                || host.ends_with(".googlevideo.com")
                || host.ends_with(".doubleclick.net")
                || host.ends_with(".googlesyndication.com")
        }
        _ => false,
    }
}

pub fn build_stage_watch_url(
    video_id: &str,
    start_sec: Option<f64>,
    playback_rate: Option<f64>,
    autoplay: Option<bool>,
) -> Url {
    let mut init_pairs: Vec<String> = Vec::new();
    init_pairs.push(format!(
        "autoplay={}",
        if autoplay.unwrap_or(false) { "1" } else { "0" }
    ));
    if let Some(start) = start_sec.filter(|s| s.is_finite() && *s > 0.5) {
        init_pairs.push(format!("start={:.2}", start));
    }
    if let Some(rate) = playback_rate.filter(|r| r.is_finite() && *r >= 0.25 && *r <= 4.0) {
        if (rate - 1.0).abs() > 0.01 {
            init_pairs.push(format!("rate={:.2}", rate));
        }
    }
    let init_encoded: String =
        url::form_urlencoded::byte_serialize(init_pairs.join("&").as_bytes()).collect();
    let raw = format!("https://www.youtube.com/watch?v={video_id}#quire_init={init_encoded}");
    Url::parse(&raw).expect("valid YouTube stage watch URL")
}

pub fn parse_stage_title_telemetry(title: &str) -> Option<YoutubeStageTelemetry> {
    let raw_json = title.strip_prefix(YOUTUBE_STAGE_TITLE_PREFIX)?;
    serde_json::from_str::<YoutubeStageTelemetry>(raw_json).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_watch_url_with_encoded_init_fragment_and_validates_navigation() {
        let u = build_stage_watch_url("zjkBMFhNj_g", Some(125.5), Some(1.5), Some(true));
        assert_eq!(u.scheme(), "https");
        assert_eq!(u.host_str(), Some("www.youtube.com"));
        assert_eq!(u.path(), "/watch");
        assert_eq!(u.query(), Some("v=zjkBMFhNj_g"));
        let frag = u.fragment().expect("fragment");
        assert!(frag.starts_with("quire_init="));
        assert!(frag.contains("autoplay%3D1"));
        assert!(frag.contains("start%3D125.50"));
        assert!(frag.contains("rate%3D1.50"));

        assert!(is_allowed_stage_navigation(&u));
        assert!(is_allowed_stage_navigation(
            &Url::parse("https://rr2---sn-abc.googlevideo.com/videoplayback").unwrap()
        ));
        assert!(is_allowed_stage_navigation(
            &Url::parse("about:blank").unwrap()
        ));
        assert!(!is_allowed_stage_navigation(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(!is_allowed_stage_navigation(
            &Url::parse("http://localhost:5173/").unwrap()
        ));
        assert!(!is_allowed_stage_navigation(
            &Url::parse("https://evil.example.com/phish").unwrap()
        ));
    }

    #[test]
    fn distinguishes_interactive_signin_urls_from_background_cookie_rotation() {
        assert!(is_interactive_google_signin_url(
            &Url::parse("https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DnqEwi-DU2oo").unwrap()
        ));
        assert!(is_interactive_google_signin_url(
            &Url::parse("https://accounts.google.com/v3/signin/identifier?service=youtube")
                .unwrap()
        ));
        assert!(is_interactive_google_signin_url(
            &Url::parse("https://accounts.youtube.com/signin?action_handle_signin=true").unwrap()
        ));
        assert!(!is_interactive_google_signin_url(
            &Url::parse("https://accounts.youtube.com/RotateCookiesPage?origin=https://www.youtube.com").unwrap()
        ));
        assert!(!is_interactive_google_signin_url(
            &Url::parse("https://www.youtube.com/watch?v=nqEwi-DU2oo").unwrap()
        ));
    }

    #[test]
    fn parses_stage_title_telemetry_payloads() {
        let title = r#"__QUIRE_YT__:{"seq":4,"event":"state","videoId":"zjkBMFhNj_g","playing":true,"ended":false,"currentTime":42.5,"duration":3600.0,"playbackRate":1.25,"adShowing":false}"#;
        let parsed = parse_stage_title_telemetry(title).expect("telemetry");
        assert_eq!(parsed.seq, Some(4));
        assert_eq!(parsed.event, "state");
        assert_eq!(parsed.video_id.as_deref(), Some("zjkBMFhNj_g"));
        assert_eq!(parsed.playing, Some(true));
        assert_eq!(parsed.current_time, Some(42.5));
        assert_eq!(parsed.duration, Some(3600.0));
        assert_eq!(parsed.playback_rate, Some(1.25));

        let signin = r#"__QUIRE_YT__:{"seq":5,"event":"signin_requested","videoId":"nqEwi-DU2oo"}"#;
        let parsed_signin = parse_stage_title_telemetry(signin).expect("signin telemetry");
        assert_eq!(parsed_signin.event, "signin_requested");

        let external = r#"__QUIRE_YT__:{"seq":6,"event":"open_external","url":"https://support.google.com/youtube/answer/3037019"}"#;
        let parsed_ext = parse_stage_title_telemetry(external).expect("external telemetry");
        assert_eq!(parsed_ext.event, "open_external");
        assert_eq!(
            parsed_ext.url.as_deref(),
            Some("https://support.google.com/youtube/answer/3037019")
        );

        assert!(parse_stage_title_telemetry("Intro to Large Language Models - YouTube").is_none());
    }
}
