//! IPC for the Quire account and newsletter mail. Errors are AccountError JSON strings
//! (`{ code, message, details? }`) so the renderer can branch on `code`.

use crate::account::{AccountError, AccountStatus, RedirectMode};
use crate::commands::AppState;
use crate::mail::{self, MailIngest, MailPullReport};
use reqwest::Method;
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

type IpcResult<T> = Result<T, String>;

fn bad(message: &str) -> String {
    AccountError::new("BAD_REQUEST", message).to_ipc()
}

fn bounded(s: &str, max: usize) -> IpcResult<String> {
    let t = s.trim();
    if t.is_empty() || t.len() > max {
        return Err(bad("Invalid argument."));
    }
    Ok(t.to_string())
}

/// URL-safe path segment (server ids are base64url).
fn segment(s: &str) -> IpcResult<String> {
    let t = bounded(s, 64)?;
    if t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Ok(t)
    } else {
        Err(bad("Invalid id."))
    }
}

async fn call(state: &State<'_, AppState>, method: Method, path: &str, body: Option<Value>) -> IpcResult<Value> {
    state.account.request(method, path, body.as_ref()).await.map_err(String::from)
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
    state.account.begin_sign_in(RedirectMode::for_build()).await.map_err(String::from)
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
    call(&state, Method::GET, "/v1/devices", None).await
}

#[tauri::command]
pub async fn account_remove_device(state: State<'_, AppState>, id: String) -> IpcResult<()> {
    let id = segment(&id)?;
    call(&state, Method::DELETE, &format!("/v1/devices/{id}"), None).await.map(|_| ())
}

#[tauri::command]
pub async fn mail_addresses(state: State<'_, AppState>) -> IpcResult<Value> {
    call(&state, Method::GET, "/v1/addresses", None).await
}

#[tauri::command]
pub async fn mail_enable(state: State<'_, AppState>) -> IpcResult<Value> {
    let v = call(&state, Method::POST, "/v1/addresses/enable", None).await?;
    let _ = state.account.refresh_profile().await;
    Ok(v)
}

#[tauri::command]
pub async fn mail_create_alias(state: State<'_, AppState>, tag: String, label: Option<String>) -> IpcResult<Value> {
    let tag = bounded(&tag, 32)?.to_lowercase();
    let mut body = serde_json::json!({ "tag": tag });
    if let Some(l) = label.map(|l| l.trim().to_string()).filter(|l| !l.is_empty()) {
        body["label"] = Value::String(l.chars().take(80).collect());
    }
    call(&state, Method::POST, "/v1/addresses", Some(body)).await
}

#[tauri::command]
pub async fn mail_disable_address(state: State<'_, AppState>, id: String) -> IpcResult<Value> {
    let id = segment(&id)?;
    let v = call(&state, Method::PATCH, &format!("/v1/addresses/{id}"), Some(serde_json::json!({ "disabled": true }))).await?;
    let _ = state.account.refresh_profile().await;
    Ok(v)
}

#[tauri::command]
pub async fn mail_rotate_primary(state: State<'_, AppState>) -> IpcResult<Value> {
    call(&state, Method::POST, "/v1/addresses/rotate-primary", None).await
}

#[tauri::command]
pub async fn mail_set_alias_policy(state: State<'_, AppState>, accept_only_registered: bool) -> IpcResult<Value> {
    call(&state, Method::PUT, "/v1/addresses/settings", Some(serde_json::json!({ "acceptOnlyRegisteredAliases": accept_only_registered }))).await
}

/// Pulls held mail now (also runs on the sync schedule), sharing the sync lock.
#[tauri::command]
pub async fn mail_sync_now(app: AppHandle, state: State<'_, AppState>) -> IpcResult<MailPullReport> {
    let report = run_pull(&state).await?;
    if report.fetched > 0 {
        let _ = app.emit("sources:changed", ());
    }
    Ok(report)
}

pub async fn run_pull(state: &AppState) -> IpcResult<MailPullReport> {
    let account = state.account.clone();
    let normalizer = state.normalizer.clone();
    let sources = state.sources.clone();
    let items = state.items.clone();
    let db = state.db.clone();
    let data_dir = state.data_dir.clone();
    state
        .sync_coord
        .exclusive(async move {
            let ingest = MailIngest { normalizer: normalizer.as_ref(), sources: &sources, items: &items, db: &db, data_dir: &data_dir };
            mail::pull(&account, &ingest).await
        })
        .await
        .map_err(String::from)
}

/// The server sender record behind an `email` source.
async fn sender_for_source(state: &State<'_, AppState>, source_id: &str) -> IpcResult<Value> {
    let source = state.sources.get(source_id).map_err(|e| bad(&e))?.ok_or_else(|| bad("No such source."))?;
    let key = mail::sender_key_of(&source).ok_or_else(|| bad("Not a newsletter source."))?.to_string();
    let list = call(state, Method::GET, "/v1/senders", None).await?;
    list.get("senders")
        .and_then(Value::as_array)
        .and_then(|a| a.iter().find(|s| s.get("key").and_then(Value::as_str).map(str::to_lowercase).as_deref() == Some(key.as_str())))
        .cloned()
        .ok_or_else(|| AccountError::new("NOT_FOUND", "The server no longer knows this sender.").to_ipc())
}

#[tauri::command]
pub async fn mail_sender_for_source(state: State<'_, AppState>, source_id: String) -> IpcResult<Value> {
    let sid = bounded(&source_id, 64)?;
    sender_for_source(&state, &sid).await
}

#[tauri::command]
pub async fn mail_block_sender(state: State<'_, AppState>, source_id: String, blocked: bool) -> IpcResult<Value> {
    let sid = bounded(&source_id, 64)?;
    let sender = sender_for_source(&state, &sid).await?;
    let id = segment(sender.get("id").and_then(Value::as_str).unwrap_or_default())?;
    call(&state, Method::PATCH, &format!("/v1/senders/{id}"), Some(serde_json::json!({ "blocked": blocked }))).await
}

/// One-click unsubscribe when the sender supports RFC 8058; otherwise opens its unsubscribe
/// page in the browser for the user to finish. Never follows links inside the mail itself.
#[tauri::command]
pub async fn mail_unsubscribe(state: State<'_, AppState>, source_id: String) -> IpcResult<Value> {
    let sid = bounded(&source_id, 64)?;
    let sender = sender_for_source(&state, &sid).await?;
    let id = segment(sender.get("id").and_then(Value::as_str).unwrap_or_default())?;
    let res = call(&state, Method::POST, &format!("/v1/senders/{id}/unsubscribe"), None).await?;
    if res.get("method").and_then(Value::as_str) == Some("browser") {
        if let Some(url) = res.get("url").and_then(Value::as_str) {
            state.account.open_in_browser(url).map_err(|e| bad(&e))?;
        }
    }
    Ok(res)
}
