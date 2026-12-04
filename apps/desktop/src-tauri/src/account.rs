//! Quire account: GitHub sign-in through the Quire server, device tokens, and thin
//! wrappers over the account / address / sender API. Design: docs/design/accounts-and-email.md
//!
//! - Sign-in: system browser → GitHub → server → back to the app by deep link
//!   (`quire://auth/callback`, release builds) or a one-shot loopback listener (debug builds).
//!   App ↔ server is protected by PKCE so an app that grabs the `quire://` scheme cannot use the code.
//! - The refresh token is sealed with the Keychain-held key (same encryptor as Settings secrets) in
//!   `<data>/account.json`; the access token lives in memory only.
//! - Every local feature works signed out; this module only gates mail.

use crate::settings::SecretEncryptor;
use base64::Engine;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const DEFAULT_API_URL: &str = "https://api.quire.zhuwenq.cc";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub id: String,
    pub github_login: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub plan: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub delete_requested_at: Option<String>,
    #[serde(default)]
    pub mail_enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountFile {
    #[serde(default)]
    user: Option<UserProfile>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    refresh_sealed: Option<String>,
    #[serde(default)]
    mail_cursor: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub signed_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<UserProfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub signing_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Error from the Quire server or the transport, serialized to the renderer as JSON.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl AccountError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into(), details: None }
    }
    pub fn to_ipc(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| self.message.clone())
    }
}

impl From<AccountError> for String {
    fn from(e: AccountError) -> String {
        e.to_ipc()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RedirectMode {
    DeepLink,
    Loopback,
}

impl RedirectMode {
    /// Release builds are bundled and receive `quire://`; `tauri dev` binaries cannot, so they use loopback.
    pub fn for_build() -> Self {
        match std::env::var("QUIRE_AUTH_REDIRECT").ok().as_deref() {
            Some("deeplink") => RedirectMode::DeepLink,
            Some("loopback") => RedirectMode::Loopback,
            _ if cfg!(debug_assertions) => RedirectMode::Loopback,
            _ => RedirectMode::DeepLink,
        }
    }
}

struct Pending {
    state: String,
    verifier: String,
    started: Instant,
}

struct Access {
    token: String,
    expires_at: DateTime<Utc>,
}

pub struct AccountService {
    api: String,
    http: reqwest::Client,
    path: PathBuf,
    encryptor: Arc<dyn SecretEncryptor>,
    device_name: String,
    app_version: String,
    file: Mutex<AccountFile>,
    pending: Mutex<Option<Pending>>,
    last_error: Mutex<Option<String>>,
    access: tokio::sync::Mutex<Option<Access>>,
    on_changed: Arc<dyn Fn(&AccountStatus) + Send + Sync>,
    open_url: Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>,
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn random_token(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    b64url(&b)
}

pub fn pkce_challenge(verifier: &str) -> String {
    b64url(&Sha256::digest(verifier.as_bytes()))
}

fn query_param(url: &url::Url, key: &str) -> Option<String> {
    url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

/// Turns the server's `{ error: { code, message, details } }` body into an AccountError.
fn parse_error(status: reqwest::StatusCode, body: &str) -> AccountError {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        if let Some(e) = v.get("error") {
            return AccountError {
                code: e.get("code").and_then(Value::as_str).unwrap_or("INTERNAL").to_string(),
                message: e.get("message").and_then(Value::as_str).unwrap_or("The Quire server returned an error.").to_string(),
                details: e.get("details").cloned(),
            };
        }
    }
    AccountError::new("SERVER_ERROR", format!("The Quire server answered {status}."))
}

const CALLBACK_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Quire</title><body style=\"font:15px -apple-system,system-ui;display:grid;place-items:center;min-height:90vh\"><p>You can close this tab and return to Quire.</p></body>";

impl AccountService {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        api: impl Into<String>,
        path: PathBuf,
        encryptor: Arc<dyn SecretEncryptor>,
        device_name: impl Into<String>,
        app_version: impl Into<String>,
        on_changed: Arc<dyn Fn(&AccountStatus) + Send + Sync>,
        open_url: Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>,
    ) -> Self {
        let app_version = app_version.into();
        let file = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<AccountFile>(&s).ok())
            .unwrap_or_default();
        Self {
            api: api.into().trim_end_matches('/').to_string(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .user_agent(format!("Quire/{app_version}"))
                .build()
                .expect("reqwest client"),
            path,
            encryptor,
            device_name: device_name.into(),
            app_version,
            file: Mutex::new(file),
            pending: Mutex::new(None),
            last_error: Mutex::new(None),
            access: tokio::sync::Mutex::new(None),
            on_changed,
            open_url,
        }
    }

    pub fn api_url(&self) -> &str {
        &self.api
    }

    // ----- local state --------------------------------------------------------------------

    pub fn status(&self) -> AccountStatus {
        let f = self.file.lock().map(|f| f.clone()).unwrap_or_default();
        let signing_in = self
            .pending
            .lock()
            .map(|p| p.as_ref().is_some_and(|p| p.started.elapsed() < SIGN_IN_TIMEOUT))
            .unwrap_or(false);
        AccountStatus {
            signed_in: f.user.is_some() && f.refresh_sealed.is_some(),
            user: f.user,
            device_id: f.device_id,
            signing_in,
            last_error: self.last_error.lock().ok().and_then(|e| e.clone()),
        }
    }

    pub fn is_signed_in(&self) -> bool {
        self.file.lock().map(|f| f.user.is_some() && f.refresh_sealed.is_some()).unwrap_or(false)
    }

    pub fn mail_cursor(&self) -> u64 {
        self.file.lock().map(|f| f.mail_cursor).unwrap_or(0)
    }

    pub fn set_mail_cursor(&self, seq: u64) -> Result<(), String> {
        self.update_file(|f| {
            if seq > f.mail_cursor {
                f.mail_cursor = seq;
            }
        })
    }

    fn update_file(&self, change: impl FnOnce(&mut AccountFile)) -> Result<(), String> {
        let mut guard = self.file.lock().map_err(|_| "Account lock poisoned".to_string())?;
        let mut next = guard.clone();
        change(&mut next);
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let temp = self.path.with_extension("json.tmp");
        fs::write(&temp, serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&temp, &self.path).map_err(|e| e.to_string())?;
        *guard = next;
        Ok(())
    }

    fn set_error(&self, message: Option<String>) {
        if let Ok(mut e) = self.last_error.lock() {
            *e = message;
        }
    }

    fn notify(&self) {
        (self.on_changed)(&self.status());
    }

    /// Forgets the session locally (tokens, user). Mail already in the library stays.
    async fn clear_local(&self, reason: Option<&str>) {
        *self.access.lock().await = None;
        let _ = self.update_file(|f| *f = AccountFile::default());
        self.set_error(reason.map(String::from));
        self.notify();
    }

    // ----- sign-in ------------------------------------------------------------------------

    /// Opens GitHub sign-in in the system browser. Completes asynchronously via
    /// [`complete_sign_in`] (deep link or loopback); status changes are pushed through `on_changed`.
    pub async fn begin_sign_in(self: &Arc<Self>, mode: RedirectMode) -> Result<(), AccountError> {
        let state = random_token(24);
        let verifier = random_token(48);
        let challenge = pkce_challenge(&verifier);

        let redirect = match mode {
            RedirectMode::DeepLink => "deeplink".to_string(),
            RedirectMode::Loopback => {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| AccountError::new("SIGN_IN_FAILED", format!("Could not listen for the sign-in callback: {e}")))?;
                let port = listener.local_addr().map_err(|e| AccountError::new("SIGN_IN_FAILED", e.to_string()))?.port();
                let me = self.clone();
                tokio::spawn(async move { me.serve_loopback(listener).await });
                format!("loopback:{port}")
            }
        };

        if let Ok(mut p) = self.pending.lock() {
            *p = Some(Pending { state: state.clone(), verifier, started: Instant::now() });
        }
        self.set_error(None);

        let mut url = url::Url::parse(&format!("{}/v1/auth/github/start", self.api)).map_err(|e| AccountError::new("SIGN_IN_FAILED", e.to_string()))?;
        url.query_pairs_mut()
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("redirect", &redirect);
        (self.open_url)(url.as_str()).map_err(|e| AccountError::new("SIGN_IN_FAILED", e))?;
        self.notify();
        Ok(())
    }

    pub fn cancel_sign_in(&self) {
        if let Ok(mut p) = self.pending.lock() {
            *p = None;
        }
        self.notify();
    }

    async fn serve_loopback(self: Arc<Self>, listener: tokio::net::TcpListener) {
        let deadline = tokio::time::sleep(SIGN_IN_TIMEOUT);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => return,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { continue };
                    let mut buf = vec![0u8; 8192];
                    let n = match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut buf)).await {
                        Ok(Ok(n)) => n,
                        _ => continue,
                    };
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                    let is_callback = target.starts_with("/callback");
                    let status = if is_callback { "200 OK" } else { "404 Not Found" };
                    let body = if is_callback { CALLBACK_PAGE } else { "" };
                    let resp = format!("HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                    if is_callback {
                        let _ = self.complete_sign_in(&format!("http://127.0.0.1{target}")).await;
                        return;
                    }
                }
            }
        }
    }

    /// Finishes a sign-in from the callback URL (deep link or loopback). Ignores callbacks
    /// that do not match the pending attempt.
    pub async fn complete_sign_in(&self, callback: &str) -> Result<AccountStatus, AccountError> {
        let url = url::Url::parse(callback).map_err(|_| AccountError::new("SIGN_IN_FAILED", "Malformed sign-in callback."))?;
        let state = query_param(&url, "state").unwrap_or_default();
        let pending = {
            let mut guard = self.pending.lock().map_err(|_| AccountError::new("SIGN_IN_FAILED", "lock poisoned"))?;
            match guard.as_ref() {
                Some(p) if p.state == state && p.started.elapsed() < SIGN_IN_TIMEOUT => guard.take(),
                _ => None,
            }
        };
        let Some(pending) = pending else {
            return Err(AccountError::new("SIGN_IN_STALE", "This sign-in link does not match a sign-in started from this Mac."));
        };

        if let Some(err) = query_param(&url, "error") {
            let message = match err.as_str() {
                "access_denied" => "Sign-in was cancelled on GitHub.".to_string(),
                "github_failed" => "GitHub did not complete the sign-in. Try again.".to_string(),
                other => format!("Sign-in failed ({other})."),
            };
            self.set_error(Some(message.clone()));
            self.notify();
            return Err(AccountError::new("SIGN_IN_FAILED", message));
        }
        let code = query_param(&url, "code").ok_or_else(|| AccountError::new("SIGN_IN_FAILED", "The sign-in callback carried no code."))?;

        let body = serde_json::json!({
            "code": code,
            "codeVerifier": pending.verifier,
            "device": { "name": self.device_name, "platform": std::env::consts::OS, "appVersion": self.app_version },
        });
        let result = self.post_unauthenticated("/v1/auth/exchange", &body).await;
        let value = match result {
            Ok(v) => v,
            Err(e) => {
                self.set_error(Some(e.message.clone()));
                self.notify();
                return Err(e);
            }
        };
        self.store_session(&value).await?;
        self.set_error(None);
        self.notify();
        Ok(self.status())
    }

    async fn store_session(&self, v: &Value) -> Result<(), AccountError> {
        let user: UserProfile = serde_json::from_value(v.get("user").cloned().unwrap_or(Value::Null))
            .map_err(|e| AccountError::new("SIGN_IN_FAILED", format!("Unexpected sign-in response: {e}")))?;
        let refresh = v.get("refreshToken").and_then(Value::as_str).ok_or_else(|| AccountError::new("SIGN_IN_FAILED", "No refresh token in response."))?;
        let device_id = v.get("deviceId").and_then(Value::as_str).map(String::from);
        let sealed = self.encryptor.encrypt(refresh).map_err(|e| AccountError::new("KEYCHAIN_UNAVAILABLE", format!("Could not store the sign-in securely: {e}")))?;
        self.cache_access(v).await;
        self.update_file(|f| {
            if f.user.as_ref().map(|u| &u.id) != Some(&user.id) {
                f.mail_cursor = 0;
            }
            f.user = Some(user);
            f.device_id = device_id;
            f.refresh_sealed = Some(sealed);
        })
        .map_err(|e| AccountError::new("SIGN_IN_FAILED", e))
    }

    async fn cache_access(&self, v: &Value) {
        let token = v.get("accessToken").and_then(Value::as_str);
        let expires = v
            .get("accessTokenExpiresAt")
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&Utc));
        if let (Some(token), Some(expires_at)) = (token, expires) {
            *self.access.lock().await = Some(Access { token: token.to_string(), expires_at });
        }
    }

    // ----- tokens -------------------------------------------------------------------------

    /// A valid access token, refreshing (once, single-flight) when needed.
    async fn access_token(&self, force_refresh: bool) -> Result<String, AccountError> {
        let mut guard = self.access.lock().await;
        if !force_refresh {
            if let Some(a) = guard.as_ref() {
                if a.expires_at - ChronoDuration::seconds(30) > Utc::now() {
                    return Ok(a.token.clone());
                }
            }
        }
        let sealed = self
            .file
            .lock()
            .ok()
            .and_then(|f| f.refresh_sealed.clone())
            .ok_or_else(|| AccountError::new("NOT_SIGNED_IN", "Sign in to Quire first."))?;
        let refresh = self.encryptor.decrypt(&sealed).map_err(|e| AccountError::new("KEYCHAIN_UNAVAILABLE", e))?;
        let res = self.post_unauthenticated("/v1/auth/refresh", &serde_json::json!({ "refreshToken": refresh })).await;
        match res {
            Ok(v) => {
                let new_refresh = v.get("refreshToken").and_then(Value::as_str).ok_or_else(|| AccountError::new("SERVER_ERROR", "No refresh token."))?;
                let sealed = self.encryptor.encrypt(new_refresh).map_err(|e| AccountError::new("KEYCHAIN_UNAVAILABLE", e))?;
                self.update_file(|f| f.refresh_sealed = Some(sealed)).map_err(|e| AccountError::new("SERVER_ERROR", e))?;
                let token = v.get("accessToken").and_then(Value::as_str).unwrap_or_default().to_string();
                let expires_at = v
                    .get("accessTokenExpiresAt")
                    .and_then(Value::as_str)
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|d| d.with_timezone(&Utc))
                    .unwrap_or_else(|| Utc::now() + ChronoDuration::minutes(10));
                *guard = Some(Access { token: token.clone(), expires_at });
                Ok(token)
            }
            Err(e) if matches!(e.code.as_str(), "UNAUTHORIZED" | "DEVICE_REVOKED" | "TOKEN_REUSED") => {
                drop(guard);
                let reason = if e.code == "TOKEN_REUSED" {
                    "This Mac was signed out because its sign-in was used somewhere else."
                } else {
                    "This Mac was signed out. Sign in again to keep receiving mail."
                };
                self.clear_local(Some(reason)).await;
                Err(AccountError::new("NOT_SIGNED_IN", reason))
            }
            Err(e) => Err(e),
        }
    }

    async fn post_unauthenticated(&self, path: &str, body: &Value) -> Result<Value, AccountError> {
        let res = self
            .http
            .post(format!("{}{path}", self.api))
            .json(body)
            .send()
            .await
            .map_err(|e| AccountError::new("NETWORK", format!("Could not reach the Quire server: {e}")))?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(parse_error(status, &text));
        }
        serde_json::from_str(&text).map_err(|e| AccountError::new("SERVER_ERROR", e.to_string()))
    }

    /// Authenticated request; retries once with a fresh token on TOKEN_EXPIRED.
    pub async fn request(&self, method: reqwest::Method, path: &str, body: Option<&Value>) -> Result<Value, AccountError> {
        let mut force = false;
        for _ in 0..2 {
            let token = self.access_token(force).await?;
            let mut req = self.http.request(method.clone(), format!("{}{path}", self.api)).bearer_auth(&token);
            if let Some(b) = body {
                req = req.json(b);
            }
            let res = req.send().await.map_err(|e| AccountError::new("NETWORK", format!("Could not reach the Quire server: {e}")))?;
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            if status.is_success() {
                return Ok(if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or(Value::Null) });
            }
            let err = parse_error(status, &text);
            match err.code.as_str() {
                "TOKEN_EXPIRED" if !force => {
                    force = true;
                    continue;
                }
                "DEVICE_REVOKED" | "UNAUTHORIZED" => {
                    self.clear_local(Some("This Mac was signed out. Sign in again to keep receiving mail.")).await;
                    return Err(AccountError::new("NOT_SIGNED_IN", "This Mac was signed out."));
                }
                _ => return Err(err),
            }
        }
        Err(AccountError::new("NOT_SIGNED_IN", "Sign in again."))
    }

    // ----- account actions ----------------------------------------------------------------

    /// Refreshes the cached profile (mail enabled, deletion state).
    pub async fn refresh_profile(&self) -> Result<AccountStatus, AccountError> {
        let v = self.request(reqwest::Method::GET, "/v1/me", None).await?;
        if let Ok(user) = serde_json::from_value::<UserProfile>(v) {
            let _ = self.update_file(|f| f.user = Some(user));
        }
        self.notify();
        Ok(self.status())
    }

    pub async fn sign_out(&self) -> Result<(), AccountError> {
        if self.is_signed_in() {
            let _ = self.request(reqwest::Method::POST, "/v1/auth/logout", None).await;
        }
        self.clear_local(None).await;
        Ok(())
    }

    pub async fn delete_account(&self) -> Result<Value, AccountError> {
        let v = self.request(reqwest::Method::DELETE, "/v1/me", None).await?;
        self.clear_local(None).await;
        Ok(v)
    }

    pub fn open_in_browser(&self, url: &str) -> Result<(), String> {
        (self.open_url)(url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MemEnc;
    impl SecretEncryptor for MemEnc {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, plain: &str) -> Result<String, String> {
            Ok(format!("enc:{plain}"))
        }
        fn decrypt(&self, sealed: &str) -> Result<String, String> {
            sealed.strip_prefix("enc:").map(String::from).ok_or_else(|| "bad".into())
        }
    }

    fn service(dir: &std::path::Path, opened: Arc<Mutex<Vec<String>>>) -> Arc<AccountService> {
        Arc::new(AccountService::new(
            "http://127.0.0.1:9",
            dir.join("account.json"),
            Arc::new(MemEnc),
            "Test Mac",
            "0.0.0",
            Arc::new(|_| {}),
            Arc::new(move |u| {
                opened.lock().unwrap().push(u.to_string());
                Ok(())
            }),
        ))
    }

    #[test]
    fn pkce_matches_rfc7636_example() {
        assert_eq!(pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn parses_server_errors() {
        let e = parse_error(reqwest::StatusCode::CONFLICT, r#"{"error":{"code":"ADDRESS_LIMIT","message":"limit","details":{"usage":{"active":5}}}}"#);
        assert_eq!(e.code, "ADDRESS_LIMIT");
        assert_eq!(e.details.unwrap()["usage"]["active"], 5);
        assert_eq!(parse_error(reqwest::StatusCode::BAD_GATEWAY, "<html>").code, "SERVER_ERROR");
    }

    #[tokio::test]
    async fn begin_sign_in_opens_start_url_with_pkce_and_ignores_foreign_callbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let opened = Arc::new(Mutex::new(Vec::new()));
        let svc = service(tmp.path(), opened.clone());
        svc.begin_sign_in(RedirectMode::DeepLink).await.unwrap();
        let url = url::Url::parse(&opened.lock().unwrap()[0]).unwrap();
        assert_eq!(url.path(), "/v1/auth/github/start");
        assert_eq!(query_param(&url, "redirect").as_deref(), Some("deeplink"));
        assert_eq!(query_param(&url, "code_challenge_method").as_deref(), Some("S256"));
        assert_eq!(query_param(&url, "code_challenge").unwrap().len(), 43);
        assert!(svc.status().signing_in);

        let foreign = svc.complete_sign_in("quire://auth/callback?code=x&state=not-ours").await.unwrap_err();
        assert_eq!(foreign.code, "SIGN_IN_STALE");
        assert!(svc.status().signing_in, "a foreign callback must not cancel the real attempt");

        let state = query_param(&url, "state").unwrap();
        let denied = svc.complete_sign_in(&format!("quire://auth/callback?error=access_denied&state={state}")).await.unwrap_err();
        assert_eq!(denied.code, "SIGN_IN_FAILED");
        assert!(!svc.status().signing_in);
        assert_eq!(svc.status().last_error.as_deref(), Some("Sign-in was cancelled on GitHub."));
    }

    #[tokio::test]
    async fn loopback_mode_listens_on_localhost_and_reports_the_port() {
        let tmp = tempfile::tempdir().unwrap();
        let opened = Arc::new(Mutex::new(Vec::new()));
        let svc = service(tmp.path(), opened.clone());
        svc.begin_sign_in(RedirectMode::Loopback).await.unwrap();
        let url = url::Url::parse(&opened.lock().unwrap()[0]).unwrap();
        let redirect = query_param(&url, "redirect").unwrap();
        let port: u16 = redirect.strip_prefix("loopback:").unwrap().parse().unwrap();
        let state = query_param(&url, "state").unwrap();
        // The browser lands on the listener; a denied sign-in is reported back without a server round trip.
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream
            .write_all(format!("GET /callback?error=access_denied&state={state} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200"));
        for _ in 0..50 {
            if !svc.status().signing_in {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!svc.status().signing_in);
    }

    #[tokio::test]
    async fn persists_session_sealed_and_resets_cursor_for_a_different_user() {
        let tmp = tempfile::tempdir().unwrap();
        let svc = service(tmp.path(), Arc::new(Mutex::new(Vec::new())));
        let session = |id: &str| {
            serde_json::json!({
                "accessToken": "a", "accessTokenExpiresAt": "2099-01-01T00:00:00Z", "refreshToken": "r-secret",
                "deviceId": "d1", "user": { "id": id, "githubLogin": "me", "plan": "free", "createdAt": "x", "mailEnabled": false }
            })
        };
        svc.store_session(&session("u1")).await.unwrap();
        svc.set_mail_cursor(42).unwrap();
        svc.set_mail_cursor(7).unwrap();
        assert_eq!(svc.mail_cursor(), 42, "cursor only moves forward");
        let raw = fs::read_to_string(tmp.path().join("account.json")).unwrap();
        assert!(raw.contains("enc:r-secret") && !raw.contains("\"r-secret\""));
        assert!(svc.is_signed_in());

        // Reload from disk.
        let again = service(tmp.path(), Arc::new(Mutex::new(Vec::new())));
        assert_eq!(again.status().user.unwrap().id, "u1");
        assert_eq!(again.mail_cursor(), 42);

        again.store_session(&session("u2")).await.unwrap();
        assert_eq!(again.mail_cursor(), 0);
        again.clear_local(None).await;
        assert!(!again.is_signed_in());
    }
}
