use super::webview_auth::{ensure_webview_seeded_cookies, sign_in_youtube_window};
use quire_engine::ports::{EventPublisher, HostShell};
use quire_engine::settings::SettingsStore;
use quire_engine::youtube::{
    build_stage_watch_url, is_allowed_stage_navigation, is_interactive_google_signin_url,
    parse_stage_title_telemetry, valid_youtube_video_id, YoutubeStageBounds, YoutubeStageSyncInput,
    SAFARI_MACOS_UA, YOUTUBE_STAGE_LABEL,
};
use quire_engine::{EngineError, EngineResult};
use std::sync::Arc;
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, WebviewUrl};
use tokio::sync::Mutex;
use url::Url;

const STAGE_BRIDGE_JS: &str = include_str!("assets/stage-bridge.js");

fn to_tauri_rect(bounds: YoutubeStageBounds) -> Rect {
    Rect {
        position: LogicalPosition::new(bounds.x, bounds.y).into(),
        size: LogicalSize::new(bounds.width, bounds.height).into(),
    }
}

fn spawn_stage_sign_in(
    stage: Arc<YoutubeStageManager>,
    app: AppHandle,
    settings: Arc<SettingsStore>,
    events: Arc<dyn EventPublisher>,
) {
    tauri::async_runtime::spawn(async move {
        match sign_in_youtube_window(&app, &settings).await {
            Ok(_) => {
                stage
                    .reload_after_auth_change(&app, &settings, true)
                    .await;
                events.library_changed();
            }
            Err(err) => {
                tracing::warn!(error = %err, "YouTube stage sign-in did not complete");
            }
        }
    });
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
        self: &Arc<Self>,
        app: &AppHandle,
        settings: &Arc<SettingsStore>,
        shell: &Arc<dyn HostShell>,
        events: &Arc<dyn EventPublisher>,
        input: YoutubeStageSyncInput,
    ) -> EngineResult<()> {
        let mut inner = self.inner.lock().await;

        let Some(video_id) = input
            .video_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            if let Some(webview) = app.get_webview(YOUTUBE_STAGE_LABEL) {
                if inner.visible {
                    let _ = webview.hide();
                    inner.visible = false;
                    tracing::info!("hid YouTube stage webview (no active video)");
                }
                let _ =
                    webview.eval("window.__quireYtCmd && window.__quireYtCmd({ cmd: 'stop' });");
            }
            inner.loaded_video_id = None;
            return Ok(());
        };

        if !valid_youtube_video_id(video_id) {
            return Err(EngineError::validation("Invalid YouTube video ID."));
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
                    .ok_or_else(|| EngineError::unavailable("Main window is not available."))?;
                let initial_url = build_stage_watch_url(
                    video_id,
                    input.start_sec,
                    input.playback_rate,
                    input.autoplay,
                );
                let blank_url = Url::parse("about:blank").expect("about:blank URL");

                let stage_for_nav = self.clone();
                let app_for_nav = app.clone();
                let settings_for_nav = settings.clone();
                let events_for_nav = events.clone();

                let stage_for_popup = self.clone();
                let app_for_popup = app.clone();
                let settings_for_popup = settings.clone();
                let events_for_popup = events.clone();
                let shell_for_popup = shell.clone();

                let stage_for_title = self.clone();
                let app_for_title = app.clone();
                let settings_for_title = settings.clone();
                let events_for_title = events.clone();
                let shell_for_title = shell.clone();

                let builder =
                    WebviewBuilder::new(YOUTUBE_STAGE_LABEL, WebviewUrl::External(blank_url))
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
                                spawn_stage_sign_in(
                                    stage_for_nav.clone(),
                                    app_for_nav.clone(),
                                    settings_for_nav.clone(),
                                    events_for_nav.clone(),
                                );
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
                                spawn_stage_sign_in(
                                    stage_for_popup.clone(),
                                    app_for_popup.clone(),
                                    settings_for_popup.clone(),
                                    events_for_popup.clone(),
                                );
                            } else if matches!(url.scheme(), "https" | "http") {
                                tracing::info!(
                                    url = %url,
                                    "opening YouTube stage popup link in external browser"
                                );
                                let _ = shell_for_popup.open_external_url(url.as_str());
                            }
                            NewWindowResponse::Deny
                        })
                        .on_document_title_changed(move |_wv, title| {
                            if let Some(telemetry) = parse_stage_title_telemetry(&title) {
                                if telemetry.event == "signin_requested" {
                                    tracing::info!(
                                        "user clicked Sign in inside youtube-stage; opening YouTube sign-in window"
                                    );
                                    spawn_stage_sign_in(
                                        stage_for_title.clone(),
                                        app_for_title.clone(),
                                        settings_for_title.clone(),
                                        events_for_title.clone(),
                                    );
                                    return;
                                }
                                if telemetry.event == "open_external" {
                                    if let Some(ref ext_url) = telemetry.url {
                                        tracing::info!(
                                            url = %ext_url,
                                            "opening YouTube stage link in external browser"
                                        );
                                        let _ = shell_for_title.open_external_url(ext_url);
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
                    .map_err(|e| {
                        EngineError::msg(format!("Failed to create YouTube stage webview: {e}"))
                    })?;

                if !input.visible {
                    let _ = created.hide();
                }
                let created_for_seed = created.clone();
                let settings_for_seed = settings.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    ensure_webview_seeded_cookies(&created_for_seed, &settings_for_seed);
                })
                .await;
                created.navigate(initial_url).map_err(|e| {
                    EngineError::msg(format!("Failed to navigate YouTube stage webview: {e}"))
                })?;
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
                tracing::warn!(
                    video_id,
                    error = %err,
                    "youtube-stage eval load failed; navigating directly"
                );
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
                    webview.set_bounds(to_tauri_rect(bounds)).map_err(|e| {
                        EngineError::msg(format!("Failed to update YouTube stage bounds: {e}"))
                    })?;
                    inner.last_bounds = Some(bounds);
                }
            }
            if !inner.visible {
                webview
                    .show()
                    .map_err(|e| EngineError::msg(format!("Failed to show YouTube stage: {e}")))?;
                inner.visible = true;
                tracing::info!(video_id, "showed YouTube stage webview");
            }
        } else if inner.visible {
            webview
                .hide()
                .map_err(|e| EngineError::msg(format!("Failed to hide YouTube stage: {e}")))?;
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
    ) -> EngineResult<()> {
        if !matches!(cmd, "play" | "pause" | "seek" | "rate" | "stop") {
            return Err(EngineError::code("IPC_INVALID_STAGE_CMD"));
        }
        if let Some(v) = value {
            if !v.is_finite() {
                return Err(EngineError::code("IPC_INVALID_STAGE_VALUE"));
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
            .map_err(|e| EngineError::msg(format!("Failed to send command to YouTube stage: {e}")))?;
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
