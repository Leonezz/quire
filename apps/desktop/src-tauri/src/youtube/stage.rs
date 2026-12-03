use super::auth::{ensure_webview_seeded_cookies, sign_in_youtube_window, SAFARI_MACOS_UA};
use super::identity::valid_youtube_video_id;
use crate::commands::{open_external_url, AppState};
use crate::settings::SettingsStore;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, WebviewUrl};
use tokio::sync::Mutex;
use url::Url;

pub const YOUTUBE_STAGE_LABEL: &str = "youtube-stage";
pub const YOUTUBE_STAGE_TITLE_PREFIX: &str = "__QUIRE_YT__:";
const STAGE_BRIDGE_JS: &str = include_str!("assets/stage-bridge.js");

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

    fn approx_eq(&self, other: &Self) -> bool {
        (self.x - other.x).abs() < 0.25
            && (self.y - other.y).abs() < 0.25
            && (self.width - other.width).abs() < 0.25
            && (self.height - other.height).abs() < 0.25
    }

    fn to_tauri_rect(self) -> Rect {
        Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width, self.height).into(),
        }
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

fn spawn_stage_sign_in(app: AppHandle, settings: Arc<SettingsStore>) {
    tauri::async_runtime::spawn(async move {
        match sign_in_youtube_window(&app, &settings).await {
            Ok(_) => {
                if let Some(st) = app.try_state::<AppState>() {
                    st.youtube_stage
                        .reload_after_auth_change(&app, &settings, true)
                        .await;
                }
                let _ = app.emit("library:changed", ());
            }
            Err(err) => {
                tracing::warn!(error = %err, "YouTube stage sign-in did not complete");
            }
        }
    });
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

#[derive(Default)]
struct StageInner {
    loaded_video_id: Option<String>,
    visible: bool,
    last_bounds: Option<YoutubeStageBounds>,
    last_start_sec: Option<f64>,
    last_playback_rate: Option<f64>,
}

pub struct YoutubeStageManager {
    inner: Mutex<StageInner>,
}

impl Default for YoutubeStageManager {
    fn default() -> Self {
        Self::new()
    }
}

impl YoutubeStageManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(StageInner::default()),
        }
    }

    pub async fn sync(
        &self,
        app: &AppHandle,
        settings: &Arc<SettingsStore>,
        input: YoutubeStageSyncInput,
    ) -> Result<(), String> {
        let mut inner = self.inner.lock().await;

        let Some(video_id) = input.video_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            if let Some(webview) = app.get_webview(YOUTUBE_STAGE_LABEL) {
                if inner.visible {
                    let _ = webview.hide();
                    inner.visible = false;
                    tracing::info!("hid YouTube stage webview (no active video)");
                }
                let _ = webview.eval("window.__quireYtCmd && window.__quireYtCmd({ cmd: 'stop' });");
            }
            inner.loaded_video_id = None;
            return Ok(());
        };

        if !valid_youtube_video_id(video_id) {
            return Err("Invalid YouTube video ID.".into());
        }

        let initial_bounds = input
            .bounds
            .filter(YoutubeStageBounds::is_valid)
            .or(inner.last_bounds)
            .unwrap_or(YoutubeStageBounds {
                x: 0.0,
                y: 0.0,
                width: 480.0,
                height: 270.0,
            });

        let (webview, freshly_created) = match app.get_webview(YOUTUBE_STAGE_LABEL) {
            Some(existing) => (existing, false),
            None => {
                let main_window = app
                    .get_window("main")
                    .ok_or_else(|| "Main window is not available.".to_string())?;
                let initial_url = build_stage_watch_url(
                    video_id,
                    input.start_sec,
                    input.playback_rate,
                    input.autoplay,
                );
                let blank_url = Url::parse("about:blank").expect("about:blank URL");
                let app_for_nav = app.clone();
                let settings_for_nav = settings.clone();
                let app_for_popup = app.clone();
                let settings_for_popup = settings.clone();
                let app_for_title = app.clone();
                let settings_for_title = settings.clone();
                let builder = WebviewBuilder::new(
                    YOUTUBE_STAGE_LABEL,
                    WebviewUrl::External(blank_url),
                )
                .user_agent(SAFARI_MACOS_UA)
                .accept_first_mouse(true)
                .background_throttling(BackgroundThrottlingPolicy::Disabled)
                .initialization_script(STAGE_BRIDGE_JS)
                .on_navigation(move |url| {
                    if is_interactive_google_signin_url(url) {
                        tracing::info!(
                            url = %url,
                            "intercepted Google Sign-In navigation inside youtube-stage; opening YouTube sign-in window"
                        );
                        spawn_stage_sign_in(app_for_nav.clone(), settings_for_nav.clone());
                        return false;
                    }
                    let allowed = is_allowed_stage_navigation(url);
                    if !allowed {
                        tracing::warn!(
                            scheme = url.scheme(),
                            host = ?url.host_str(),
                            "blocked disallowed navigation inside youtube-stage"
                        );
                    }
                    allowed
                })
                .on_new_window(move |url, _features| {
                    if is_interactive_google_signin_url(&url) {
                        tracing::info!(
                            url = %url,
                            "intercepted Google Sign-In popup inside youtube-stage; opening YouTube sign-in window"
                        );
                        spawn_stage_sign_in(app_for_popup.clone(), settings_for_popup.clone());
                    } else if matches!(url.scheme(), "https" | "http") {
                        tracing::info!(url = %url, "opening YouTube stage popup link in external browser");
                        let _ = open_external_url(url.as_str());
                    }
                    NewWindowResponse::Deny
                })
                .on_document_title_changed(move |_wv, title| {
                    if let Some(telemetry) = parse_stage_title_telemetry(&title) {
                        if telemetry.event == "signin_requested" {
                            tracing::info!(
                                "user clicked Sign in inside youtube-stage; opening YouTube sign-in window"
                            );
                            spawn_stage_sign_in(app_for_title.clone(), settings_for_title.clone());
                            return;
                        }
                        if telemetry.event == "open_external" {
                            if let Some(ref ext_url) = telemetry.url {
                                tracing::info!(url = %ext_url, "opening YouTube stage link in external browser");
                                let _ = open_external_url(ext_url);
                            }
                            return;
                        }
                        if telemetry.event != "time" {
                            tracing::debug!(
                                event = %telemetry.event,
                                video_id = ?telemetry.video_id,
                                playing = ?telemetry.playing,
                                current_time = ?telemetry.current_time,
                                duration = ?telemetry.duration,
                                error = ?telemetry.error,
                                "youtube-stage telemetry event"
                            );
                        }
                        if let Some(ref err_msg) = telemetry.error {
                            if telemetry.event == "error" {
                                tracing::warn!(
                                    video_id = ?telemetry.video_id,
                                    error = %err_msg,
                                    "youtube-stage reported playability error"
                                );
                            }
                        }
                        let _ = app_for_title.emit("youtube:stage-state", &telemetry);
                    }
                });

                let created = main_window
                    .add_child(
                        builder,
                        LogicalPosition::new(initial_bounds.x, initial_bounds.y),
                        LogicalSize::new(initial_bounds.width, initial_bounds.height),
                    )
                    .map_err(|e| format!("Failed to create YouTube stage webview: {e}"))?;

                if !input.visible {
                    let _ = created.hide();
                }
                // Seed Keychain cookies into WKWebsiteDataStore BEFORE navigating to youtube.com
                // so the very first HTTP watch request carries the authenticated session.
                let created_for_seed = created.clone();
                let settings_for_seed = settings.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    ensure_webview_seeded_cookies(&created_for_seed, &settings_for_seed);
                })
                .await;
                created
                    .navigate(initial_url)
                    .map_err(|e| format!("Failed to navigate YouTube stage webview: {e}"))?;
                inner.loaded_video_id = Some(video_id.to_string());
                inner.last_start_sec = input.start_sec;
                inner.last_playback_rate = input.playback_rate;
                inner.visible = input.visible;
                inner.last_bounds = Some(initial_bounds);
                tracing::info!(
                    video_id,
                    visible = input.visible,
                    x = initial_bounds.x,
                    y = initial_bounds.y,
                    width = initial_bounds.width,
                    height = initial_bounds.height,
                    "created singleton YouTube stage child webview"
                );
                (created, true)
            }
        };

        if !freshly_created && inner.loaded_video_id.as_deref() != Some(video_id) {
            let cmd_payload = serde_json::json!({
                "cmd": "load",
                "videoId": video_id,
                "startSec": input.start_sec.unwrap_or(0.0),
                "playbackRate": input.playback_rate.unwrap_or(1.0),
                "autoplay": input.autoplay.unwrap_or(false),
            });
            let fallback_url = build_stage_watch_url(
                video_id,
                input.start_sec,
                input.playback_rate,
                input.autoplay,
            );
            let js = format!(
                "if (window.__quireYtCmd) {{ window.__quireYtCmd({cmd_payload}); }} else {{ window.location.replace({:?}); }}",
                fallback_url.as_str()
            );
            if let Err(err) = webview.eval(js) {
                tracing::warn!(video_id, error = %err, "youtube-stage eval load failed; navigating directly");
                let _ = webview.navigate(fallback_url);
            } else {
                tracing::info!(
                    video_id,
                    autoplay = input.autoplay.unwrap_or(false),
                    start_sec = input.start_sec.unwrap_or(0.0),
                    "switched video inside existing YouTube stage webview"
                );
            }
            inner.loaded_video_id = Some(video_id.to_string());
            inner.last_start_sec = input.start_sec;
            inner.last_playback_rate = input.playback_rate;
        } else {
            if input.start_sec.is_some() {
                inner.last_start_sec = input.start_sec;
            }
            if input.playback_rate.is_some() {
                inner.last_playback_rate = input.playback_rate;
            }
        }

        if input.visible {
            if let Some(bounds) = input.bounds.filter(YoutubeStageBounds::is_valid) {
                if inner.last_bounds.is_none_or(|prev| !prev.approx_eq(&bounds)) {
                    webview
                        .set_bounds(bounds.to_tauri_rect())
                        .map_err(|e| format!("Failed to update YouTube stage bounds: {e}"))?;
                    inner.last_bounds = Some(bounds);
                }
            }
            if !inner.visible {
                webview
                    .show()
                    .map_err(|e| format!("Failed to show YouTube stage: {e}"))?;
                inner.visible = true;
                tracing::info!(video_id, "showed YouTube stage webview");
            }
        } else if inner.visible {
            webview
                .hide()
                .map_err(|e| format!("Failed to hide YouTube stage: {e}"))?;
            inner.visible = false;
            tracing::info!(video_id, "hid YouTube stage webview");
        }

        Ok(())
    }

    pub async fn command(
        &self,
        app: &AppHandle,
        cmd: &str,
        value: Option<f64>,
    ) -> Result<(), String> {
        if !matches!(cmd, "play" | "pause" | "seek" | "rate" | "stop") {
            return Err("IPC_INVALID_STAGE_CMD".into());
        }
        if let Some(v) = value {
            if !v.is_finite() {
                return Err("IPC_INVALID_STAGE_VALUE".into());
            }
        }

        let mut inner = self.inner.lock().await;
        if cmd == "seek" {
            inner.last_start_sec = value;
        } else if cmd == "rate" {
            inner.last_playback_rate = value;
        }
        let Some(webview) = app.get_webview(YOUTUBE_STAGE_LABEL) else {
            return Ok(());
        };

        let payload = serde_json::json!({
            "cmd": cmd,
            "value": value,
        });
        tracing::debug!(
            cmd,
            value = ?value,
            video_id = ?inner.loaded_video_id,
            "dispatching command to YouTube stage"
        );
        webview
            .eval(format!(
                "window.__quireYtCmd && window.__quireYtCmd({payload});"
            ))
            .map_err(|e| format!("Failed to send command to YouTube stage: {e}"))?;
        Ok(())
    }

    pub async fn reload_after_auth_change(
        &self,
        app: &AppHandle,
        settings: &Arc<SettingsStore>,
        autoplay: bool,
    ) {
        let inner = self.inner.lock().await;
        if let Some(webview) = app.get_webview(YOUTUBE_STAGE_LABEL) {
            let wv_seed = webview.clone();
            let settings_seed = settings.clone();
            let _ = tokio::task::spawn_blocking(move || {
                ensure_webview_seeded_cookies(&wv_seed, &settings_seed);
            })
            .await;
            if let Some(ref vid) = inner.loaded_video_id {
                let watch_url = build_stage_watch_url(
                    vid,
                    inner.last_start_sec,
                    inner.last_playback_rate,
                    Some(autoplay),
                );
                tracing::info!(
                    video_id = %vid,
                    autoplay,
                    "reloading YouTube stage webview after authentication state change"
                );
                let _ = webview.navigate(watch_url);
            }
        }
    }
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
            &Url::parse("https://accounts.google.com/v3/signin/identifier?service=youtube").unwrap()
        ));
        assert!(is_interactive_google_signin_url(
            &Url::parse("https://accounts.youtube.com/signin?action_handle_signin=true").unwrap()
        ));
        // Background cookie rotation iframe must NOT be intercepted as an interactive login prompt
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
