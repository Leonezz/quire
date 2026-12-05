use quire_engine::infra::time::current_unix_seconds;
use quire_engine::ports::YoutubeCookieProvider;
use quire_engine::settings::{Settings, SettingsStore};
use quire_engine::youtube::{
    has_completed_youtube_login, is_youtube_cookie_domain, is_youtube_or_google_cookie_domain,
    StoredYoutubeCookie, SAFARI_MACOS_UA, YOUTUBE_AUTH_WINDOW_LABEL, YOUTUBE_LOGIN_URL,
};
use quire_engine::{EngineError, EngineResult};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::webview::cookie::Cookie;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

pub struct TauriYoutubeCookieProvider {
    app: AppHandle,
    settings: Arc<SettingsStore>,
}

impl TauriYoutubeCookieProvider {
    pub fn new(app: AppHandle, settings: Arc<SettingsStore>) -> Self {
        Self { app, settings }
    }
}

impl YoutubeCookieProvider for TauriYoutubeCookieProvider {
    fn active_cookies_json(&self) -> Option<String> {
        active_youtube_cookies_json(&self.app, &self.settings)
    }
}

fn map_runtime_cookie(c: Cookie<'_>) -> Option<StoredYoutubeCookie> {
    let domain = c.domain().unwrap_or("").trim().to_string();
    if domain.is_empty() || !is_youtube_or_google_cookie_domain(&domain) {
        return None;
    }
    let name = c.name().trim().to_string();
    if name.is_empty() {
        return None;
    }
    let expires_unix = c.expires_datetime().map(|dt| dt.unix_timestamp());
    Some(StoredYoutubeCookie {
        name,
        value: c.value().to_string(),
        domain,
        path: c.path().unwrap_or("/").to_string(),
        secure: c.secure().unwrap_or(true),
        http_only: c.http_only().unwrap_or(false),
        expires_unix,
    })
}

fn collect_stored_cookies(win: &tauri::WebviewWindow) -> Vec<StoredYoutubeCookie> {
    let Ok(raw_cookies) = win.cookies() else {
        return Vec::new();
    };
    raw_cookies
        .into_iter()
        .filter_map(map_runtime_cookie)
        .collect()
}

/// Reads the freshest live YouTube/Google cookies from `WKWebsiteDataStore` when available,
/// falling back to the Keychain-encrypted snapshot in `SettingsStore`.
pub fn active_youtube_cookies_json(app: &AppHandle, settings: &SettingsStore) -> Option<String> {
    if !settings.get().youtube_connected {
        return None;
    }
    if let Some(main_win) = app.get_webview_window("main") {
        if let Ok(live) = std::thread::spawn(move || collect_stored_cookies(&main_win)).join() {
            if has_completed_youtube_login(&live) {
                if let Ok(json) = serde_json::to_string(&live) {
                    return Some(json);
                }
            }
        }
    }
    settings.optional_secret("youtubeCookies").ok().flatten()
}

/// Restores Keychain-stored YouTube/Google cookies into `WKWebsiteDataStore` if the live
/// store does not already hold an authenticated YouTube session.
pub(super) fn ensure_webview_seeded_cookies(webview: &tauri::Webview, settings: &SettingsStore) {
    if !settings.get().youtube_connected {
        return;
    }
    if let Ok(existing) = webview.cookies() {
        let mapped: Vec<StoredYoutubeCookie> = existing
            .into_iter()
            .filter_map(map_runtime_cookie)
            .collect();
        if has_completed_youtube_login(&mapped) {
            return;
        }
    }
    let Some(raw_json) = settings.optional_secret("youtubeCookies").ok().flatten() else {
        return;
    };
    let Ok(stored) = serde_json::from_str::<Vec<StoredYoutubeCookie>>(&raw_json) else {
        return;
    };
    let now = current_unix_seconds();
    let mut seeded = 0usize;
    for c in stored {
        if !is_youtube_or_google_cookie_domain(&c.domain) {
            continue;
        }
        if let Some(exp) = c.expires_unix {
            if exp > 0 && exp + 60 < now {
                continue;
            }
        }
        let path = if c.path.trim().is_empty() {
            "/".to_string()
        } else {
            c.path.trim().to_string()
        };
        let mut builder = Cookie::build((c.name, c.value))
            .domain(c.domain)
            .path(path)
            .secure(c.secure)
            .http_only(c.http_only);
        if let Some(exp) = c.expires_unix.filter(|&ts| ts > now) {
            if let Ok(dt) = tauri::webview::cookie::time::OffsetDateTime::from_unix_timestamp(exp) {
                builder = builder.expires(dt);
            }
        }
        if webview.set_cookie(builder.build()).is_ok() {
            seeded += 1;
        }
    }
    if seeded > 0 {
        tracing::info!(
            seeded,
            "restored YouTube session cookies into WKWebsiteDataStore"
        );
    }
}

pub async fn sign_in_youtube_window(
    app: &AppHandle,
    settings: &SettingsStore,
) -> EngineResult<Settings> {
    if let Some(existing) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Err(EngineError::conflict(
            "The YouTube sign-in window is already open — finish signing in there.",
        ));
    }

    if let Some(main_win) = app.get_webview_window("main") {
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(cookies) = main_win.cookies() {
                for c in cookies {
                    let dom = c.domain().unwrap_or("");
                    if is_youtube_cookie_domain(dom) {
                        let _ = main_win.delete_cookie(c);
                    }
                }
            }
        })
        .await;
    }

    let login_url = Url::parse(YOUTUBE_LOGIN_URL).map_err(|e| EngineError::msg(e.to_string()))?;
    let auth_win =
        WebviewWindowBuilder::new(app, YOUTUBE_AUTH_WINDOW_LABEL, WebviewUrl::External(login_url))
            .title("Sign in to YouTube — Quire (closes automatically after login)")
            .user_agent(SAFARI_MACOS_UA)
            .inner_size(520.0, 700.0)
            .min_inner_size(420.0, 520.0)
            .resizable(true)
            .center()
            .build()
            .map_err(|e| EngineError::msg(format!("Could not open YouTube sign-in window: {e}")))?;
    let _ = auth_win.set_focus();

    let started = Instant::now();
    let timeout = Duration::from_secs(300);
    let mut saw_login_host = false;

    while started.elapsed() < timeout {
        tokio::time::sleep(Duration::from_millis(800)).await;

        let Some(win) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) else {
            if let Some(main_win) = app.get_webview_window("main") {
                let captured =
                    tokio::task::spawn_blocking(move || collect_stored_cookies(&main_win))
                        .await
                        .unwrap_or_default();
                if has_completed_youtube_login(&captured) {
                    let json = serde_json::to_string(&captured)?;
                    return settings.set_youtube_cookies(Some(&json));
                }
            }
            return Err(EngineError::msg("YouTube sign-in was cancelled."));
        };

        let cur_url = win.url().ok();
        let cur_host = cur_url
            .as_ref()
            .and_then(|u| u.host_str())
            .map(|h| h.to_ascii_lowercase())
            .unwrap_or_default();
        if cur_host == "accounts.google.com" || cur_host == "accounts.youtube.com" {
            saw_login_host = true;
        }
        let has_done_marker = cur_url
            .as_ref()
            .and_then(|u| u.query())
            .is_some_and(|q| q.contains("quire_auth_done=1"));
        let on_youtube_home = matches!(
            cur_host.as_str(),
            "www.youtube.com" | "youtube.com" | "m.youtube.com"
        );

        if started.elapsed() < Duration::from_secs(3)
            || !on_youtube_home
            || (!saw_login_host && !has_done_marker)
        {
            continue;
        }

        let win_probe = win.clone();
        let captured = tokio::task::spawn_blocking(move || collect_stored_cookies(&win_probe))
            .await
            .unwrap_or_default();

        if has_completed_youtube_login(&captured) {
            tokio::time::sleep(Duration::from_millis(1200)).await;
            let final_cookies =
                if let Some(w2) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) {
                    let w2_probe = w2.clone();
                    let latest =
                        tokio::task::spawn_blocking(move || collect_stored_cookies(&w2_probe))
                            .await
                            .unwrap_or_default();
                    let _ = w2.close();
                    if has_completed_youtube_login(&latest) {
                        latest
                    } else {
                        captured
                    }
                } else {
                    captured
                };
            let json = serde_json::to_string(&final_cookies)?;
            tracing::info!(
                cookies = final_cookies.len(),
                "completed interactive YouTube sign-in"
            );
            return settings.set_youtube_cookies(Some(&json));
        }
    }

    if let Some(win) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) {
        let _ = win.close();
    }
    Err(EngineError::msg(
        "YouTube sign-in timed out after 5 minutes.",
    ))
}

pub async fn disconnect_youtube_session(
    app: &AppHandle,
    settings: &SettingsStore,
) -> EngineResult<Settings> {
    if let Some(auth_win) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) {
        let _ = auth_win.close();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(cookies) = main_win.cookies() {
                for c in cookies {
                    let dom = c.domain().unwrap_or("");
                    if is_youtube_or_google_cookie_domain(dom) {
                        let _ = main_win.delete_cookie(c);
                    }
                }
            }
        })
        .await;
    }
    settings.set_youtube_cookies(None)
}
