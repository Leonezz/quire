use crate::app::AppState;
use quire_engine::feedback::model::{RenderingFeedback, RenderingFeedbackDraft};
use quire_engine::infra::ids::valid_hex_16;
use quire_engine::materials::model::StorageUsage;
use quire_engine::materials::storage_usage;
use quire_engine::normalizer::BridgeReply;
use quire_engine::ports::HostShell;
use quire_engine::settings::Settings;
use quire_engine::updates::model::UpdateState;
use quire_engine::updates::UpdateService;
use quire_engine::{EngineError, EngineResult};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, Theme};

#[tauri::command]
pub fn normalizer_reply(state: State<'_, AppState>, reply: BridgeReply) -> EngineResult<()> {
    state.normalizer.complete(reply);
    Ok(())
}

#[tauri::command]
pub fn open_external(shell: State<'_, Arc<dyn HostShell>>, url: String) -> EngineResult<()> {
    shell.open_external_url(&url)
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub fn theme_set(app: AppHandle, theme: String) -> EngineResult<()> {
    let target = match theme.as_str() {
        "system" => None,
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => return Err(EngineError::code("IPC_INVALID_THEME")),
    };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_theme(target);
    }
    Ok(())
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> EngineResult<Settings> {
    Ok(state.settings.get())
}

#[tauri::command]
pub fn settings_update(
    state: State<'_, AppState>,
    patch: serde_json::Map<String, serde_json::Value>,
) -> EngineResult<Settings> {
    let before = state.settings.get();
    let after = state.settings.update(&patch)?;
    if before.codex_path != after.codex_path {
        state.codex.stop();
    }
    if before.codex_path != after.codex_path
        || before.agent_model != after.agent_model
        || before.agent_reasoning_effort != after.agent_reasoning_effort
        || before.agent_sandbox_mode != after.agent_sandbox_mode
    {
        state.publisher.agent_status_changed();
    }
    Ok(after)
}

#[tauri::command]
pub fn storage_usage_get(state: State<'_, AppState>) -> EngineResult<StorageUsage> {
    Ok(storage_usage(&state.data_dir))
}

#[tauri::command]
pub fn update_state(updates: State<'_, Arc<UpdateService>>) -> EngineResult<UpdateState> {
    Ok(updates.get_state())
}

#[tauri::command]
pub async fn update_check(updates: State<'_, Arc<UpdateService>>) -> EngineResult<UpdateState> {
    Ok(updates.check().await)
}

#[tauri::command]
pub async fn update_install(updates: State<'_, Arc<UpdateService>>) -> EngineResult<()> {
    updates.install().await
}

#[tauri::command]
pub async fn update_download(updates: State<'_, Arc<UpdateService>>) -> EngineResult<()> {
    updates.download().await
}

#[tauri::command]
pub fn update_open_downloaded(updates: State<'_, Arc<UpdateService>>) -> EngineResult<()> {
    updates.open_downloaded()
}

#[tauri::command]
pub fn update_open_release(updates: State<'_, Arc<UpdateService>>) -> EngineResult<()> {
    updates.open_release_page()
}

#[tauri::command]
pub async fn feedback_submit(
    state: State<'_, AppState>,
    draft: RenderingFeedbackDraft,
) -> EngineResult<RenderingFeedback> {
    state.feedback.submit(&draft, "Leonezz", "quire").await
}

#[tauri::command]
pub fn feedback_copy_screenshot(state: State<'_, AppState>, id: String) -> EngineResult<()> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.feedback.copy_screenshot(&id)
}

#[tauri::command]
pub fn feedback_create(
    state: State<'_, AppState>,
    draft: RenderingFeedbackDraft,
) -> EngineResult<RenderingFeedback> {
    state.feedback.create(&draft)
}

#[tauri::command]
pub fn feedback_list(state: State<'_, AppState>) -> EngineResult<Vec<RenderingFeedback>> {
    state.feedback.list()
}

#[tauri::command]
pub fn feedback_delete(state: State<'_, AppState>, id: String) -> EngineResult<()> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.feedback.delete(&id)
}

#[tauri::command]
pub fn feedback_open_issue(state: State<'_, AppState>, id: String) -> EngineResult<()> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.feedback.open_issue(&id, "Leonezz", "quire")
}

#[tauri::command]
pub fn feedback_set_issue_url(
    state: State<'_, AppState>,
    id: String,
    issue_url: String,
) -> EngineResult<RenderingFeedback> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.feedback.set_issue_url(&id, &issue_url)
}

#[tauri::command]
pub fn feedback_reveal(state: State<'_, AppState>, id: String) -> EngineResult<()> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.feedback.reveal(&id)
}

#[tauri::command]
pub fn client_log(
    level: String,
    scope: String,
    message: String,
    fields: Option<serde_json::Value>,
) {
    let clean_scope: String = scope
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
        .take(48)
        .collect();
    let msg: String = message.chars().take(1024).collect();
    let meta = fields
        .map(|v| {
            let s = v.to_string();
            if s.len() > 1500 {
                format!("{}…", &s.chars().take(1500).collect::<String>())
            } else {
                s
            }
        })
        .unwrap_or_default();

    match level.to_ascii_lowercase().as_str() {
        "error" => {
            if meta.is_empty() {
                tracing::error!(target: "renderer", scope = %clean_scope, "{msg}");
            } else {
                tracing::error!(target: "renderer", scope = %clean_scope, fields = %meta, "{msg}");
            }
        }
        "warn" => {
            if meta.is_empty() {
                tracing::warn!(target: "renderer", scope = %clean_scope, "{msg}");
            } else {
                tracing::warn!(target: "renderer", scope = %clean_scope, fields = %meta, "{msg}");
            }
        }
        "debug" => {
            if meta.is_empty() {
                tracing::debug!(target: "renderer", scope = %clean_scope, "{msg}");
            } else {
                tracing::debug!(target: "renderer", scope = %clean_scope, fields = %meta, "{msg}");
            }
        }
        _ => {
            if meta.is_empty() {
                tracing::info!(target: "renderer", scope = %clean_scope, "{msg}");
            } else {
                tracing::info!(target: "renderer", scope = %clean_scope, fields = %meta, "{msg}");
            }
        }
    }
}
