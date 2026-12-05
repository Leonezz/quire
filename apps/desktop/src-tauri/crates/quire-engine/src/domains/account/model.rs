//! Account wire types, error serialization, and redirect mode selection.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_API_URL: &str = "https://api.quire.zhuwenq.cc";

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
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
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

/// Turns the server's `{ error: { code, message, details } }` body into an [`AccountError`].
pub fn parse_server_error(status: reqwest::StatusCode, body: &str) -> AccountError {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        if let Some(e) = v.get("error") {
            return AccountError {
                code: e
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("INTERNAL")
                    .to_string(),
                message: e
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("The Quire server returned an error.")
                    .to_string(),
                details: e.get("details").cloned(),
            };
        }
    }
    AccountError::new("SERVER_ERROR", format!("The Quire server answered {status}."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_server_errors() {
        let e = parse_server_error(
            reqwest::StatusCode::CONFLICT,
            r#"{"error":{"code":"ADDRESS_LIMIT","message":"limit","details":{"usage":{"active":5}}}}"#,
        );
        assert_eq!(e.code, "ADDRESS_LIMIT");
        assert_eq!(e.details.unwrap()["usage"]["active"], 5);
        assert_eq!(
            parse_server_error(reqwest::StatusCode::BAD_GATEWAY, "<html>").code,
            "SERVER_ERROR"
        );
    }
}
