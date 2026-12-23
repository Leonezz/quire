//! AccountService: coordinates GitHub OAuth sign-in, single-flight access-token refresh,
//! authenticated API calls, and account lifecycle actions.

use super::model::{parse_server_error, AccountError, AccountStatus, RedirectMode, UserProfile};
use super::oauth::{pkce_challenge, query_param, random_token, serve_loopback, PendingSignIn};
use super::store::{AccountStore, MailProgress};
use crate::domains::settings::SecretEncryptor;
use crate::ports::{EventPublisher, HostShell};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Access {
    token: String,
    expires_at: DateTime<Utc>,
}

pub struct AccountServiceConfig {
    pub api_url: String,
    pub store_path: PathBuf,
    pub device_name: String,
    pub app_version: String,
}

pub struct AccountService {
    api: String,
    http: reqwest::Client,
    store: AccountStore,
    device_name: String,
    app_version: String,
    pending: Mutex<Option<PendingSignIn>>,
    last_error: Mutex<Option<String>>,
    access: tokio::sync::Mutex<Option<Access>>,
    events: Arc<dyn EventPublisher>,
    shell: Arc<dyn HostShell>,
}

impl AccountService {
    pub fn new(
        config: AccountServiceConfig,
        encryptor: Arc<dyn SecretEncryptor>,
        events: Arc<dyn EventPublisher>,
        shell: Arc<dyn HostShell>,
    ) -> Self {
        let app_version = config.app_version;
        Self {
            api: config.api_url.trim_end_matches('/').to_string(),
            http: crate::infra::net::apply_system_proxy(
                reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(15))
                    .timeout(Duration::from_secs(30))
                    .pool_idle_timeout(Duration::from_secs(30))
                    .user_agent(format!("Quire/{app_version}")),
            )
            .build()
            .expect("reqwest client"),
            store: AccountStore::open(config.store_path, encryptor),
            device_name: config.device_name,
            app_version,
            pending: Mutex::new(None),
            last_error: Mutex::new(None),
            access: tokio::sync::Mutex::new(None),
            events,
            shell,
        }
    }

    pub fn api_url(&self) -> &str {
        &self.api
    }

    pub fn status(&self) -> AccountStatus {
        let f = self.store.snapshot();
        let signing_in = self
            .pending
            .lock()
            .map(|p| p.as_ref().is_some_and(PendingSignIn::is_fresh))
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
        self.store.is_signed_in()
    }

    pub fn mail_cursor(&self) -> u64 {
        self.store.mail_cursor()
    }

    pub(crate) fn mail_progress(&self) -> Option<(String, MailProgress)> {
        let f = self.store.snapshot();
        f.refresh_sealed.as_ref()?;
        let progress = f.mail_retries.unwrap_or(MailProgress {
            scanned: f.mail_cursor,
            pending: Default::default(),
        });
        Some((f.user?.id, progress))
    }

    pub(crate) fn save_mail_progress(
        &self,
        owner: &str,
        progress: &MailProgress,
    ) -> Result<(), AccountError> {
        self.store.save_mail_progress(owner, progress).map_err(|e| {
            AccountError::new(
                "MAIL_PROGRESS_FAILED",
                format!("Could not save mail progress. {e}"),
            )
        })
    }

    fn set_error(&self, message: Option<String>) {
        if let Ok(mut e) = self.last_error.lock() {
            *e = message;
        }
    }

    fn notify(&self) {
        self.events.account_changed(&self.status());
    }

    /// Forgets the session locally (tokens, user). Mail already in the library stays.
    async fn clear_local(&self, reason: Option<&str>) {
        *self.access.lock().await = None;
        self.store.clear();
        self.set_error(reason.map(String::from));
        self.notify();
    }

    /// Opens GitHub sign-in in the system browser. Completes asynchronously via
    /// [`complete_sign_in`] (deep link or loopback); status changes are pushed through `events`.
    pub async fn begin_sign_in(self: &Arc<Self>, mode: RedirectMode) -> Result<(), AccountError> {
        let state = random_token(24);
        let verifier = random_token(48);
        let challenge = pkce_challenge(&verifier);

        let redirect = match mode {
            RedirectMode::DeepLink => "deeplink".to_string(),
            RedirectMode::Loopback => {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| {
                        AccountError::new(
                            "SIGN_IN_FAILED",
                            format!("Could not listen for the sign-in callback: {e}"),
                        )
                    })?;
                let port = listener
                    .local_addr()
                    .map_err(|e| AccountError::new("SIGN_IN_FAILED", e.to_string()))?
                    .port();
                let me = self.clone();
                tokio::spawn(async move {
                    serve_loopback(listener, |callback| async move {
                        let _ = me.complete_sign_in(&callback).await;
                    })
                    .await;
                });
                format!("loopback:{port}")
            }
        };

        if let Ok(mut p) = self.pending.lock() {
            *p = Some(PendingSignIn {
                state: state.clone(),
                verifier,
                started: Instant::now(),
            });
        }
        self.set_error(None);

        let mut url = url::Url::parse(&format!("{}/v1/auth/github/start", self.api))
            .map_err(|e| AccountError::new("SIGN_IN_FAILED", e.to_string()))?;
        url.query_pairs_mut()
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("redirect", &redirect);
        self.shell
            .open_external_url(url.as_str())
            .map_err(|e| AccountError::new("SIGN_IN_FAILED", e.to_string()))?;
        self.notify();
        Ok(())
    }

    pub fn cancel_sign_in(&self) {
        if let Ok(mut p) = self.pending.lock() {
            *p = None;
        }
        self.notify();
    }

    /// Finishes a sign-in from the callback URL (deep link or loopback). Ignores callbacks
    /// that do not match the pending attempt.
    pub async fn complete_sign_in(&self, callback: &str) -> Result<AccountStatus, AccountError> {
        let url = url::Url::parse(callback)
            .map_err(|_| AccountError::new("SIGN_IN_FAILED", "Malformed sign-in callback."))?;
        let state = query_param(&url, "state").unwrap_or_default();
        let pending = {
            let mut guard = self
                .pending
                .lock()
                .map_err(|_| AccountError::new("SIGN_IN_FAILED", "lock poisoned"))?;
            match guard.as_ref() {
                Some(p) if p.state == state && p.is_fresh() => guard.take(),
                _ => None,
            }
        };
        let Some(pending) = pending else {
            return Err(AccountError::new(
                "SIGN_IN_STALE",
                "This sign-in link does not match a sign-in started from this Mac.",
            ));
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
        let code = query_param(&url, "code").ok_or_else(|| {
            AccountError::new("SIGN_IN_FAILED", "The sign-in callback carried no code.")
        })?;

        let body = serde_json::json!({
            "code": code,
            "codeVerifier": pending.verifier,
            "device": {
                "name": self.device_name,
                "platform": std::env::consts::OS,
                "appVersion": self.app_version,
            },
        });
        let value = match self.post_unauthenticated("/v1/auth/exchange", &body).await {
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
        let user: UserProfile =
            serde_json::from_value(v.get("user").cloned().unwrap_or(Value::Null)).map_err(|e| {
                AccountError::new(
                    "SIGN_IN_FAILED",
                    format!("Unexpected sign-in response: {e}"),
                )
            })?;
        let refresh = v
            .get("refreshToken")
            .and_then(Value::as_str)
            .ok_or_else(|| AccountError::new("SIGN_IN_FAILED", "No refresh token in response."))?;
        let device_id = v.get("deviceId").and_then(Value::as_str).map(String::from);
        self.store.save_session(user, device_id, refresh)?;
        self.cache_access(v).await;
        Ok(())
    }

    async fn cache_access(&self, v: &Value) {
        let token = v.get("accessToken").and_then(Value::as_str);
        let expires = v
            .get("accessTokenExpiresAt")
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&Utc));
        if let (Some(token), Some(expires_at)) = (token, expires) {
            *self.access.lock().await = Some(Access {
                token: token.to_string(),
                expires_at,
            });
        }
    }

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
        let refresh = self.store.decrypt_refresh_token()?;
        let res = self
            .post_unauthenticated(
                "/v1/auth/refresh",
                &serde_json::json!({ "refreshToken": refresh }),
            )
            .await;
        match res {
            Ok(v) => {
                if let Some(new_refresh) = v
                    .get("refreshToken")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    if new_refresh != refresh {
                        self.store.save_refresh_token(new_refresh)?;
                    }
                }
                let token = v
                    .get("accessToken")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| AccountError::new("SERVER_ERROR", "No access token."))?
                    .to_string();
                let expires_at = v
                    .get("accessTokenExpiresAt")
                    .and_then(Value::as_str)
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|d| d.with_timezone(&Utc))
                    .unwrap_or_else(|| Utc::now() + ChronoDuration::minutes(10));
                *guard = Some(Access {
                    token: token.clone(),
                    expires_at,
                });
                Ok(token)
            }
            Err(e)
                if matches!(
                    e.code.as_str(),
                    "UNAUTHORIZED" | "DEVICE_REVOKED" | "TOKEN_REUSED"
                ) =>
            {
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
            .map_err(|e| {
                AccountError::new("NETWORK", format!("Could not reach the Quire server: {e}"))
            })?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(parse_server_error(status, &text));
        }
        serde_json::from_str(&text).map_err(|e| AccountError::new("SERVER_ERROR", e.to_string()))
    }

    /// Authenticated request; retries once with a fresh token on TOKEN_EXPIRED.
    pub async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AccountError> {
        let mut force = false;
        for _ in 0..2 {
            let token = self.access_token(force).await?;
            let mut req = self
                .http
                .request(method.clone(), format!("{}{path}", self.api))
                .bearer_auth(&token);
            if let Some(b) = body {
                req = req.json(b);
            }
            let res = req.send().await.map_err(|e| {
                AccountError::new("NETWORK", format!("Could not reach the Quire server: {e}"))
            })?;
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            if status.is_success() {
                return Ok(if text.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_str(&text).unwrap_or(Value::Null)
                });
            }
            let err = parse_server_error(status, &text);
            match err.code.as_str() {
                "TOKEN_EXPIRED" if !force => {
                    force = true;
                    continue;
                }
                "DEVICE_REVOKED" | "UNAUTHORIZED" => {
                    self.clear_local(Some(
                        "This Mac was signed out. Sign in again to keep receiving mail.",
                    ))
                    .await;
                    return Err(AccountError::new(
                        "NOT_SIGNED_IN",
                        "This Mac was signed out.",
                    ));
                }
                _ => return Err(err),
            }
        }
        Err(AccountError::new("NOT_SIGNED_IN", "Sign in again."))
    }

    /// Refreshes the cached profile (mail enabled, deletion state).
    pub async fn refresh_profile(&self) -> Result<AccountStatus, AccountError> {
        let v = self.request(reqwest::Method::GET, "/v1/me", None).await?;
        if let Ok(user) = serde_json::from_value::<UserProfile>(v) {
            self.store.update_profile(user);
        }
        self.notify();
        Ok(self.status())
    }

    pub async fn sign_out(&self) -> Result<(), AccountError> {
        if self.is_signed_in() {
            let _ = self
                .request(reqwest::Method::POST, "/v1/auth/logout", None)
                .await;
        }
        self.clear_local(None).await;
        Ok(())
    }

    pub async fn delete_account(&self) -> Result<Value, AccountError> {
        let v = self
            .request(reqwest::Method::DELETE, "/v1/me", None)
            .await?;
        self.clear_local(None).await;
        Ok(v)
    }

    pub fn open_in_browser(&self, url: &str) -> Result<(), String> {
        self.shell.open_external_url(url).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::{EngineError, EngineResult};
    use crate::ports::NoopEvents;
    use std::fs;
    use std::path::Path;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MemEnc;
    impl SecretEncryptor for MemEnc {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, plain: &str) -> EngineResult<String> {
            Ok(format!("enc:{plain}"))
        }
        fn decrypt(&self, sealed: &str) -> EngineResult<String> {
            sealed
                .strip_prefix("enc:")
                .map(String::from)
                .ok_or_else(|| EngineError::msg("bad"))
        }
    }

    struct RecordingShell(Arc<Mutex<Vec<String>>>);
    impl HostShell for RecordingShell {
        fn open_external_url(&self, url: &str) -> EngineResult<()> {
            self.0.lock().unwrap().push(url.to_string());
            Ok(())
        }
        fn open_local_path(&self, _path: &Path) -> EngineResult<()> {
            Ok(())
        }
        fn reveal_in_folder(&self, _path: &Path) -> EngineResult<()> {
            Ok(())
        }
        fn copy_png_to_clipboard(&self, _path: &Path) -> EngineResult<()> {
            Ok(())
        }
    }

    fn service(dir: &Path, opened: Arc<Mutex<Vec<String>>>) -> Arc<AccountService> {
        Arc::new(AccountService::new(
            AccountServiceConfig {
                api_url: "http://127.0.0.1:9".into(),
                store_path: dir.join("account.json"),
                device_name: "Test Mac".into(),
                app_version: "0.0.0".into(),
            },
            Arc::new(MemEnc),
            Arc::new(NoopEvents),
            Arc::new(RecordingShell(opened)),
        ))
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
        assert_eq!(
            query_param(&url, "code_challenge_method").as_deref(),
            Some("S256")
        );
        assert_eq!(query_param(&url, "code_challenge").unwrap().len(), 43);
        assert!(svc.status().signing_in);

        let foreign = svc
            .complete_sign_in("quire://auth/callback?code=x&state=not-ours")
            .await
            .unwrap_err();
        assert_eq!(foreign.code, "SIGN_IN_STALE");
        assert!(
            svc.status().signing_in,
            "a foreign callback must not cancel the real attempt"
        );

        let state = query_param(&url, "state").unwrap();
        let denied = svc
            .complete_sign_in(&format!(
                "quire://auth/callback?error=access_denied&state={state}"
            ))
            .await
            .unwrap_err();
        assert_eq!(denied.code, "SIGN_IN_FAILED");
        assert!(!svc.status().signing_in);
        assert_eq!(
            svc.status().last_error.as_deref(),
            Some("Sign-in was cancelled on GitHub.")
        );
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
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        stream
            .write_all(
                format!(
                    "GET /callback?error=access_denied&state={state} HTTP/1.1\r\nHost: x\r\n\r\n"
                )
                .as_bytes(),
            )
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
                "accessToken": "a",
                "accessTokenExpiresAt": "2099-01-01T00:00:00Z",
                "refreshToken": "r-secret",
                "deviceId": "d1",
                "user": { "id": id, "githubLogin": "me", "plan": "free", "createdAt": "x", "mailEnabled": false }
            })
        };
        svc.store_session(&session("u1")).await.unwrap();
        let checkpoint = |scanned| MailProgress {
            scanned,
            pending: Default::default(),
        };
        svc.save_mail_progress("u1", &checkpoint(42)).unwrap();
        assert!(svc.save_mail_progress("u1", &checkpoint(7)).is_err());
        assert_eq!(svc.mail_cursor(), 42, "cursor only moves forward");
        let raw = fs::read_to_string(tmp.path().join("account.json")).unwrap();
        assert!(raw.contains("enc:r-secret") && !raw.contains("\"r-secret\""));
        assert!(
            !raw.contains("mailRetries"),
            "keep legacy format without retries"
        );
        assert!(svc.is_signed_in());

        let again = service(tmp.path(), Arc::new(Mutex::new(Vec::new())));
        assert_eq!(again.status().user.unwrap().id, "u1");
        assert_eq!(again.mail_cursor(), 42);
        assert_eq!(again.mail_progress().unwrap().1, checkpoint(42));

        let pending = MailProgress {
            scanned: 80,
            pending: [43, 67].into(),
        };
        again.save_mail_progress("u1", &pending).unwrap();
        let again = service(tmp.path(), Arc::new(Mutex::new(Vec::new())));
        assert_eq!(again.mail_progress().unwrap().1, pending);
        assert_eq!(again.mail_cursor(), 42);

        again.store_session(&session("u2")).await.unwrap();
        assert!(again.save_mail_progress("u1", &pending).is_err());
        assert_eq!(again.mail_progress().unwrap().1, checkpoint(0));
        assert_eq!(again.mail_cursor(), 0);
        again.clear_local(None).await;
        assert!(!again.is_signed_in());
    }

    fn service_with_api(dir: &Path, api_url: String) -> Arc<AccountService> {
        Arc::new(AccountService::new(
            AccountServiceConfig {
                api_url,
                store_path: dir.join("account.json"),
                device_name: "Test Mac".into(),
                app_version: "0.0.0".into(),
            },
            Arc::new(MemEnc),
            Arc::new(NoopEvents),
            Arc::new(RecordingShell(Arc::new(Mutex::new(Vec::new())))),
        ))
    }

    #[tokio::test]
    async fn refresh_retries_after_dropped_connection_without_clearing_or_rewriting_refresh_token() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            // First refresh: drop connection without sending a response.
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = s1.read(&mut buf).await;
            drop(s1);

            // Second refresh: return a valid access token and the same refresh token.
            let (mut s2, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = s2.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /v1/auth/refresh"));
            assert!(req.contains("\"refreshToken\":\"r-stable\""));
            let body = r#"{"accessToken":"new-access","accessTokenExpiresAt":"2099-01-01T00:00:00Z","refreshToken":"r-stable"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            s2.write_all(resp.as_bytes()).await.unwrap();
            s2.shutdown().await.unwrap();
        });

        let tmp = tempfile::tempdir().unwrap();
        let account_path = tmp.path().join("account.json");
        let svc = service_with_api(tmp.path(), format!("http://127.0.0.1:{port}"));
        svc.store_session(&serde_json::json!({
            "accessToken": "expired-access",
            "accessTokenExpiresAt": "2000-01-01T00:00:00Z",
            "refreshToken": "r-stable",
            "deviceId": "d1",
            "user": { "id": "u1", "githubLogin": "me", "plan": "free", "createdAt": "x", "mailEnabled": false }
        }))
        .await
        .unwrap();
        let before_raw = fs::read_to_string(&account_path).unwrap();
        let before_mtime = fs::metadata(&account_path).unwrap().modified().unwrap();

        let err = svc.access_token(false).await.unwrap_err();
        assert_eq!(err.code, "NETWORK");
        assert!(svc.is_signed_in(), "network failure must not sign out locally");

        let token = svc.access_token(false).await.unwrap();
        assert_eq!(token, "new-access");
        assert!(svc.is_signed_in());
        assert_eq!(fs::read_to_string(&account_path).unwrap(), before_raw);
        assert_eq!(
            fs::metadata(&account_path).unwrap().modified().unwrap(),
            before_mtime,
            "unchanged refresh token must not rewrite account.json"
        );
        // Subsequent call serves from the in-memory cache.
        assert_eq!(svc.access_token(false).await.unwrap(), "new-access");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn refresh_device_revoked_clears_local_session() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf).await;
            let body = r#"{"error":{"code":"DEVICE_REVOKED","message":"This Mac was signed out."}}"#;
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            s.write_all(resp.as_bytes()).await.unwrap();
            s.shutdown().await.unwrap();
        });

        let tmp = tempfile::tempdir().unwrap();
        let svc = service_with_api(tmp.path(), format!("http://127.0.0.1:{port}"));
        svc.store_session(&serde_json::json!({
            "accessToken": "expired-access",
            "accessTokenExpiresAt": "2000-01-01T00:00:00Z",
            "refreshToken": "r-revoked",
            "deviceId": "d1",
            "user": { "id": "u1", "githubLogin": "me", "plan": "free", "createdAt": "x", "mailEnabled": false }
        }))
        .await
        .unwrap();

        let err = svc.access_token(false).await.unwrap_err();
        assert_eq!(err.code, "NOT_SIGNED_IN");
        assert!(!svc.is_signed_in());
        server.await.unwrap();
    }
}
