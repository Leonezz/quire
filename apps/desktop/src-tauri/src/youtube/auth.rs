use crate::http::{fetch_page, is_private_host, FetchError, FetchedPage};
use crate::settings::SettingsStore;
use crate::types::Settings;
use futures_util::StreamExt;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::webview::cookie::Cookie;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

pub(super) const SAFARI_MACOS_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15";
const YOUTUBE_AUTH_WINDOW_LABEL: &str = "youtube-auth";
// Redirect `continue` to `/robots.txt` (official yt-dlp recommendation) so YouTube's SPA
// JavaScript does not immediately rotate `__Secure-1PSIDTS` before the auth window closes.
const YOUTUBE_LOGIN_URL: &str = "https://accounts.google.com/ServiceLogin?service=youtube&uilel=3&passive=false&continue=https%3A%2F%2Fwww.youtube.com%2Frobots.txt%3Fquire_auth_done%3D1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredYoutubeCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_unix: Option<i64>,
}

pub fn is_youtube_cookie_domain(domain: &str) -> bool {
    let bare = domain.trim().trim_start_matches('.').to_ascii_lowercase();
    bare == "youtube.com" || bare.ends_with(".youtube.com")
}

pub fn is_youtube_or_google_cookie_domain(domain: &str) -> bool {
    let bare = domain.trim().trim_start_matches('.').to_ascii_lowercase();
    is_youtube_cookie_domain(&bare) || bare == "google.com" || bare.ends_with(".google.com")
}

pub fn has_youtube_auth_cookies(cookies: &[StoredYoutubeCookie]) -> bool {
    let yt_only: Vec<&StoredYoutubeCookie> = cookies
        .iter()
        .filter(|c| is_youtube_cookie_domain(&c.domain) && !c.value.trim().is_empty())
        .collect();
    let has_primary = yt_only.iter().any(|c| {
        matches!(
            c.name.as_str(),
            "SAPISID"
                | "__Secure-1PSID"
                | "__Secure-3PSID"
                | "__Secure-1PAPISID"
                | "__Secure-3PAPISID"
        )
    });
    let has_session = yt_only.iter().any(|c| {
        matches!(
            c.name.as_str(),
            "LOGIN_INFO" | "SID" | "HSID" | "SSID" | "__Secure-1PSIDTS" | "__Secure-3PSIDTS"
        )
    });
    has_primary && has_session
}

/// Matches `yt-dlp`'s `YoutubeBaseInfoExtractor._has_auth_cookies` 1:1:
/// requires `SAPISID` / `__Secure-1PAPISID` / `__Secure-3PAPISID` AND `LOGIN_INFO` on `.youtube.com`.
pub fn has_completed_youtube_login(cookies: &[StoredYoutubeCookie]) -> bool {
    let yt_only: Vec<&StoredYoutubeCookie> = cookies
        .iter()
        .filter(|c| is_youtube_cookie_domain(&c.domain) && !c.value.trim().is_empty())
        .collect();
    let has_sapisid = yt_only.iter().any(|c| {
        matches!(
            c.name.as_str(),
            "SAPISID" | "__Secure-1PAPISID" | "__Secure-3PAPISID"
        )
    });
    let has_login_info = yt_only
        .iter()
        .any(|c| c.name == "LOGIN_INFO" && c.value.trim().len() >= 12);
    has_sapisid && has_login_info
}

pub(super) fn current_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Reads the freshest live YouTube/Google cookies from `WKWebsiteDataStore` when available
/// (preventing stale `__Secure-1PSIDTS` tokens if the native stage player rotated them),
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
/// store does not already hold an authenticated YouTube session (e.g. session cookies after restart).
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
        tracing::info!(seeded, "restored YouTube session cookies into WKWebsiteDataStore");
    }
}

pub fn cookie_header_for_youtube(cookies_json: &str) -> Option<String> {
    let parsed: Vec<StoredYoutubeCookie> = serde_json::from_str(cookies_json).ok()?;
    let now = current_unix_seconds();
    let mut seen = std::collections::HashSet::new();
    let mut pairs = Vec::new();
    for c in parsed {
        if !is_youtube_cookie_domain(&c.domain) {
            continue;
        }
        let bare = c.domain.trim().trim_start_matches('.').to_ascii_lowercase();
        if bare != "youtube.com" && bare != "www.youtube.com" {
            continue;
        }
        if let Some(exp) = c.expires_unix {
            if exp > 0 && exp + 60 < now {
                continue;
            }
        }
        let name = c.name.trim();
        let value = c.value.trim();
        if name.is_empty()
            || name.contains([';', '\r', '\n', ' ', '\t'])
            || value.contains([';', '\r', '\n'])
        {
            continue;
        }
        if seen.insert(name.to_string()) {
            pairs.push(format!("{name}={value}"));
        }
    }
    if pairs.is_empty() {
        None
    } else {
        Some(pairs.join("; "))
    }
}

pub fn format_netscape_cookies_txt(cookies_json: &str, now_unix: i64) -> Option<String> {
    let parsed: Vec<StoredYoutubeCookie> = serde_json::from_str(cookies_json).ok()?;
    let mut lines = Vec::new();
    for c in parsed {
        if !is_youtube_or_google_cookie_domain(&c.domain) {
            continue;
        }
        if let Some(exp) = c.expires_unix {
            if exp > 0 && exp + 60 < now_unix {
                continue;
            }
        }
        let raw_dom = c.domain.trim().to_ascii_lowercase();
        if raw_dom.is_empty() || raw_dom.contains(['\t', '\r', '\n']) {
            continue;
        }
        // MozillaCookieJar requires `domain.startswith('.') == (include_subdomains == 'TRUE')`.
        let domain = if raw_dom == "youtube.com" || raw_dom == "google.com" {
            format!(".{raw_dom}")
        } else {
            raw_dom
        };
        let include_subdomains = if domain.starts_with('.') {
            "TRUE"
        } else {
            "FALSE"
        };
        let path = if c.path.trim().is_empty() || c.path.contains(['\t', '\r', '\n']) {
            "/"
        } else {
            c.path.trim()
        };
        let secure = if c.secure { "TRUE" } else { "FALSE" };
        let expires = c
            .expires_unix
            .filter(|&ts| ts > now_unix)
            .unwrap_or(now_unix + 86_400);
        let name = c.name.trim();
        let value = c.value.trim();
        if name.is_empty()
            || name.contains(['\t', '\r', '\n'])
            || value.contains(['\t', '\r', '\n'])
        {
            continue;
        }
        lines.push(format!(
            "{domain}\t{include_subdomains}\t{path}\t{secure}\t{expires}\t{name}\t{value}"
        ));
    }
    if lines.is_empty() {
        return None;
    }
    let mut out = String::from("# Netscape HTTP Cookie File\n# Ephemeral Quire YouTube cookie file\n\n");
    for l in lines {
        out.push_str(&l);
        out.push('\n');
    }
    Some(out)
}

pub(super) fn write_temp_netscape_cookies(work_dir: &Path, cookies_json: &str) -> Option<PathBuf> {
    let body = format_netscape_cookies_txt(cookies_json, current_unix_seconds())?;
    fs::create_dir_all(work_dir).ok()?;
    let mut rnd = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut rnd);
    let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let path = work_dir.join(format!("yt-cookies-{hex}.txt"));
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&path).ok()?;
    if file.write_all(body.as_bytes()).is_err() {
        let _ = fs::remove_file(&path);
        return None;
    }
    let _ = file.flush();
    Some(path)
}

fn youtube_cookie_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        let policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 8 {
                return attempt.error("Too many redirects");
            }
            let next = attempt.url();
            if next.scheme() != "https" {
                return attempt.error("Refusing non-HTTPS redirect with YouTube session");
            }
            let host = next.host_str().unwrap_or("").to_ascii_lowercase();
            let allowed = host == "youtube.com"
                || host.ends_with(".youtube.com")
                || host.ends_with(".googlevideo.com");
            if !allowed || is_private_host(&host) {
                return attempt.error("Refusing cross-domain redirect with YouTube session");
            }
            attempt.follow()
        });
        reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(policy)
            .build()
            .expect("youtube cookie reqwest client")
    })
}

pub async fn fetch_youtube_page_with_cookies(
    default_client: &reqwest::Client,
    url: &Url,
    accept: &str,
    cookie_header: Option<&str>,
) -> Result<FetchedPage, FetchError> {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let can_attach = cookie_header.is_some()
        && url.scheme() == "https"
        && (host == "www.youtube.com" || host == "youtube.com" || host == "m.youtube.com");
    let Some(hdr) = cookie_header.filter(|_| can_attach) else {
        return fetch_page(default_client, url, accept).await;
    };

    let response = youtube_cookie_http_client()
        .get(url.clone())
        .header(reqwest::header::ACCEPT, accept)
        .header(
            reqwest::header::ACCEPT_LANGUAGE,
            "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7",
        )
        .header(reqwest::header::USER_AGENT, SAFARI_MACOS_UA)
        .header(reqwest::header::REFERER, "https://www.youtube.com/")
        .header(reqwest::header::ORIGIN, "https://www.youtube.com")
        .header(reqwest::header::COOKIE, hdr)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                FetchError::new("TIMEOUT", "The page took longer than 20 seconds.")
            } else {
                FetchError::new("NETWORK", e.to_string())
            }
        })?;

    if !response.status().is_success() {
        let code = response.status().as_u16();
        return Err(FetchError::new(
            format!("HTTP_{code}"),
            format!("The page answered {code}."),
        ));
    }
    let final_url = response.url().clone();
    if let Some(h) = final_url.host_str() {
        if is_private_host(h) {
            return Err(FetchError::new(
                "URL_PRIVATE",
                "The page redirected to a private address.",
            ));
        }
    }
    let media_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_lowercase();

    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(|e| FetchError::new("NETWORK", e.to_string()))?;
        if bytes.len() + data.len() > crate::http::MAX_BYTES {
            return Err(FetchError::new(
                "PAGE_TOO_LARGE",
                "The page is larger than 32 MB.",
            ));
        }
        bytes.extend_from_slice(&data);
    }
    Ok(FetchedPage {
        bytes,
        media_type,
        final_url: final_url.to_string(),
    })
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

pub async fn sign_in_youtube_window(
    app: &AppHandle,
    settings: &SettingsStore,
) -> Result<Settings, String> {
    if let Some(existing) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Err("The YouTube sign-in window is already open — finish signing in there.".into());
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

    let login_url = Url::parse(YOUTUBE_LOGIN_URL).map_err(|e| e.to_string())?;
    let auth_win =
        WebviewWindowBuilder::new(app, YOUTUBE_AUTH_WINDOW_LABEL, WebviewUrl::External(login_url))
            .title("Sign in to YouTube — Quire (closes automatically after login)")
            .user_agent(SAFARI_MACOS_UA)
            .inner_size(520.0, 700.0)
            .min_inner_size(420.0, 520.0)
            .resizable(true)
            .center()
            .build()
            .map_err(|e| format!("Could not open YouTube sign-in window: {e}"))?;
    let _ = auth_win.set_focus();

    let started = Instant::now();
    let timeout = Duration::from_secs(300);
    let mut saw_login_host = false;

    while started.elapsed() < timeout {
        tokio::time::sleep(Duration::from_millis(800)).await;

        let Some(win) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL) else {
            if let Some(main_win) = app.get_webview_window("main") {
                let captured = tokio::task::spawn_blocking(move || collect_stored_cookies(&main_win))
                    .await
                    .unwrap_or_default();
                if has_completed_youtube_login(&captured) {
                    let json = serde_json::to_string(&captured).map_err(|e| e.to_string())?;
                    return settings.set_youtube_cookies(Some(&json));
                }
            }
            return Err("YouTube sign-in was cancelled.".into());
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
            let final_cookies = if let Some(w2) = app.get_webview_window(YOUTUBE_AUTH_WINDOW_LABEL)
            {
                let w2_probe = w2.clone();
                let latest = tokio::task::spawn_blocking(move || collect_stored_cookies(&w2_probe))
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
            let json = serde_json::to_string(&final_cookies).map_err(|e| e.to_string())?;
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
    Err("YouTube sign-in timed out after 5 minutes.".into())
}

pub async fn disconnect_youtube_session(
    app: &AppHandle,
    settings: &SettingsStore,
) -> Result<Settings, String> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::youtube::looks_like_youtube_url;

    #[test]
    fn formats_youtube_cookie_headers_and_mozilla_netscape_file() {
        let cookies = vec![
            StoredYoutubeCookie {
                name: "SAPISID".into(),
                value: "sapi_val".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires_unix: Some(4_102_444_800),
            },
            StoredYoutubeCookie {
                name: "LOGIN_INFO".into(),
                value: "login_tok".into(),
                domain: "youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_unix: None,
            },
            StoredYoutubeCookie {
                name: "SID".into(),
                value: "google_sid".into(),
                domain: ".google.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_unix: Some(4_102_444_800),
            },
        ];
        assert!(has_youtube_auth_cookies(&cookies));
        let json = serde_json::to_string(&cookies).unwrap();

        let hdr = cookie_header_for_youtube(&json).expect("cookie header");
        assert!(hdr.contains("SAPISID=sapi_val"));
        assert!(hdr.contains("LOGIN_INFO=login_tok"));
        assert!(!hdr.contains("google_sid"));

        let netscape = format_netscape_cookies_txt(&json, 1_800_000_000).expect("netscape");
        assert!(netscape.starts_with("# Netscape HTTP Cookie File\n"));
        for line in netscape.lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
            let cols: Vec<&str> = line.split('\t').collect();
            assert_eq!(cols.len(), 7);
            assert_eq!(cols[0].starts_with('.'), cols[1] == "TRUE");
        }
    }

    #[test]
    fn validates_interactive_youtube_login_url_and_strict_cookie_gate() {
        assert!(YOUTUBE_LOGIN_URL.contains("passive=false"));
        assert!(!YOUTUBE_LOGIN_URL.contains("passive=true"));
        assert!(YOUTUBE_LOGIN_URL.contains("quire_auth_done%3D1"));

        assert!(looks_like_youtube_url("https://www.youtube.com/watch?v=zjkBMFhNj_g"));
        assert!(looks_like_youtube_url("https://youtu.be/zjkBMFhNj_g"));
        assert!(!looks_like_youtube_url("https://podcasts.apple.com/cn/podcast/id123"));
        assert!(!looks_like_youtube_url("https://arxiv.org/abs/2401.00001"));

        let partial = vec![
            StoredYoutubeCookie {
                name: "SAPISID".into(),
                value: "sapi_val".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires_unix: Some(4_102_444_800),
            },
            StoredYoutubeCookie {
                name: "SID".into(),
                value: "sid_val".into(),
                domain: ".youtube.com".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_unix: Some(4_102_444_800),
            },
        ];
        assert!(has_youtube_auth_cookies(&partial));
        assert!(!has_completed_youtube_login(&partial));

        let mut full = partial;
        full.push(StoredYoutubeCookie {
            name: "LOGIN_INFO".into(),
            value: "AFmmF2swRQIhALongAuthenticatedTokenValue".into(),
            domain: ".youtube.com".into(),
            path: "/".into(),
            secure: true,
            http_only: true,
            expires_unix: Some(4_102_444_800),
        });
        assert!(has_completed_youtube_login(&full));
    }
}
