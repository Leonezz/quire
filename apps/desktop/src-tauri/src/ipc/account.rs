//! Tauri IPC commands for the Quire account and device sessions.

use crate::app::AppState;
use quire_engine::account::{AccountError, AccountStatus, RedirectMode};
use reqwest::Method;
use serde_json::Value;
use tauri::State;

pub(crate) type IpcResult<T> = Result<T, String>;

pub(crate) fn bad(message: &str) -> String {
    AccountError::new("BAD_REQUEST", message).to_ipc()
}

pub(crate) fn bounded(s: &str, max: usize) -> IpcResult<String> {
    let t = s.trim();
    if t.is_empty() || t.len() > max {
        return Err(bad("Invalid argument."));
    }
    Ok(t.to_string())
}

/// URL-safe path segment (server ids are base64url).
pub(crate) fn segment(s: &str) -> IpcResult<String> {
    let t = bounded(s, 64)?;
    if t.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(t)
    } else {
        Err(bad("Invalid id."))
    }
}

pub(crate) async fn api_call(
    state: &State<'_, AppState>,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> IpcResult<Value> {
    state
        .account
        .request(method, path, body.as_ref())
        .await
        .map_err(String::from)
}

#[tauri::command]
pub fn account_status(state: State<'_, AppState>) -> AccountStatus {
    state.account.status()
}

#[tauri::command]
pub async fn account_refresh(state: State<'_, AppState>) -> IpcResult<AccountStatus> {
    state.account.refresh_profile().await.map_err(String::from)
}

#[tauri::command]
pub async fn account_sign_in(state: State<'_, AppState>) -> IpcResult<()> {
    state
        .account
        .begin_sign_in(RedirectMode::for_build())
        .await
        .map_err(String::from)
}

#[tauri::command]
pub fn account_cancel_sign_in(state: State<'_, AppState>) {
    state.account.cancel_sign_in();
}

#[tauri::command]
pub async fn account_sign_out(state: State<'_, AppState>) -> IpcResult<()> {
    state.account.sign_out().await.map_err(String::from)
}

#[tauri::command]
pub async fn account_delete(state: State<'_, AppState>) -> IpcResult<Value> {
    state.account.delete_account().await.map_err(String::from)
}

#[tauri::command]
pub async fn account_devices(state: State<'_, AppState>) -> IpcResult<Value> {
    api_call(&state, Method::GET, "/v1/devices", None).await
}

#[tauri::command]
pub async fn account_remove_device(state: State<'_, AppState>, id: String) -> IpcResult<()> {
    let id = segment(&id)?;
    api_call(&state, Method::DELETE, &format!("/v1/devices/{id}"), None)
        .await
        .map(|_| ())
}
