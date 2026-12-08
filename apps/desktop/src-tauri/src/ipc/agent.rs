use super::bounded_str;
use crate::app::AppState;
use quire_engine::agent::{
    AgentModelInfo, AgentRequest, AgentResult, AgentRun, AgentSession, AgentSessionSummary,
    AgentStatus,
};
use quire_engine::{EngineError, EngineResult};
use tauri::State;

#[tauri::command]
pub async fn agent_status(state: State<'_, AppState>) -> EngineResult<AgentStatus> {
    Ok(state.agent.status().await)
}

#[tauri::command]
pub async fn agent_models(state: State<'_, AppState>) -> EngineResult<Vec<AgentModelInfo>> {
    Ok(state.agent.list_models().await)
}

#[tauri::command]
pub async fn agent_ask(
    state: State<'_, AppState>,
    request: AgentRequest,
) -> EngineResult<AgentResult> {
    if !matches!(
        request.task.as_str(),
        "ask"
            | "explain"
            | "verify"
            | "related"
            | "summary"
            | "synthesis"
            | "rebuild"
            | "cleanup_transcript"
    ) {
        return Err(EngineError::code("IPC_INVALID_AGENT_TASK"));
    }
    if request.text.chars().count() > 20_000 {
        return Err(EngineError::code("IPC_INVALID_AGENT_TEXT"));
    }
    if request.attachments.len() > 8 {
        return Err(EngineError::code("IPC_TOO_MANY_ATTACHMENTS"));
    }
    for att in &request.attachments {
        if att.data_base64.len() > 14 * 1024 * 1024 {
            return Err(EngineError::code("IPC_ATTACHMENT_TOO_LARGE"));
        }
    }
    Ok(state.agent.ask(request).await)
}

#[tauri::command]
pub async fn agent_interrupt(state: State<'_, AppState>, session_id: String) -> EngineResult<()> {
    let sid = bounded_str(&session_id, 64, "IPC_INVALID_ID")?;
    state.agent.interrupt(&sid).await;
    Ok(())
}

#[tauri::command]
pub fn agent_runs(state: State<'_, AppState>) -> EngineResult<Vec<AgentRun>> {
    Ok(state.agent.list_runs())
}

#[tauri::command]
pub async fn agent_login(state: State<'_, AppState>) -> EngineResult<AgentStatus> {
    let st = state.agent.login().await;
    state.publisher.agent_status_changed();
    Ok(st)
}

#[tauri::command]
pub fn agent_sessions_list(state: State<'_, AppState>) -> EngineResult<Vec<AgentSessionSummary>> {
    state.sessions.list()
}

#[tauri::command]
pub fn agent_sessions_get(
    state: State<'_, AppState>,
    id: String,
) -> EngineResult<Option<AgentSession>> {
    let sid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    state.sessions.get(&sid)
}

#[tauri::command]
pub fn agent_sessions_delete(state: State<'_, AppState>, id: String) -> EngineResult<()> {
    let sid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    state.sessions.delete(&sid)?;
    state.publisher.sessions_changed();
    Ok(())
}
