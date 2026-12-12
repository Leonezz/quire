use super::bounded_str;
use crate::app::AppState;
use crate::youtube::{disconnect_youtube_session, sign_in_youtube_window};
use quire_engine::infra::ids::valid_hex_16;
use quire_engine::materials::model::MaterialRecord;
use quire_engine::media::MediaState;
use quire_engine::settings::Settings;
use quire_engine::transcribe::{
    check_asr_model_status, download_asr_model, test_asr_connection, AsrConnectionTestResult,
    AsrModelStatus, TranscribeJobSnapshot,
};
use quire_engine::youtube::YoutubeStageSyncInput;
use quire_engine::{EngineError, EngineResult};
use tauri::{AppHandle, State};

#[tauri::command]
pub fn media_state_get(
    state: State<'_, AppState>,
    material_id: String,
) -> EngineResult<Option<MediaState>> {
    if !valid_hex_16(&material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.media_states.get(&material_id)
}

#[tauri::command]
pub async fn media_state_list_positions(
    state: State<'_, AppState>,
) -> EngineResult<Vec<MediaState>> {
    let store = state.media_states.clone();
    tokio::task::spawn_blocking(move || store.list_positions())
        .await
        .map_err(|_| EngineError::unavailable("Could not load playback positions."))?
}

#[tauri::command]
pub fn media_state_save(state: State<'_, AppState>, media_state: MediaState) -> EngineResult<()> {
    if !valid_hex_16(&media_state.material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if !media_state.position_sec.is_finite() || !media_state.playback_speed.is_finite() {
        return Err(EngineError::code("IPC_INVALID_MEDIA_STATE"));
    }
    state.media_states.save(media_state)?;
    Ok(())
}

#[tauri::command]
pub async fn media_cache_download(
    state: State<'_, AppState>,
    material_id: String,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    let record = state
        .store
        .read_stored(&material_id)?
        .ok_or_else(|| EngineError::code("MATERIAL_NOT_FOUND"))?;
    let media = record
        .media
        .ok_or_else(|| EngineError::validation("This material has no audio or video stream."))?;
    let pub_ev = state.publisher.clone();
    state
        .media_cache
        .download(&material_id, &media.stream_url, move |prog| {
            pub_ev.media_cache_progress(&prog);
        })
        .await?;
    let updated = state
        .store
        .get(&material_id)?
        .ok_or_else(|| EngineError::code("MATERIAL_NOT_FOUND"))?;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub fn media_cache_remove(
    state: State<'_, AppState>,
    material_id: String,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.media_cache.remove(&material_id)?;
    let updated = state
        .store
        .get(&material_id)?
        .ok_or_else(|| EngineError::code("MATERIAL_NOT_FOUND"))?;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub fn media_cache_clear_all(state: State<'_, AppState>) -> EngineResult<u64> {
    let freed = state.media_cache.clear_all()?;
    state.publisher.library_changed();
    Ok(freed)
}

#[tauri::command]
pub async fn transcribe_start(
    state: State<'_, AppState>,
    material_id: String,
    provider: Option<String>,
) -> EngineResult<TranscribeJobSnapshot> {
    if !valid_hex_16(&material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.transcribe.start(&material_id, provider)
}

#[tauri::command]
pub fn transcribe_cancel(state: State<'_, AppState>, material_id: String) -> EngineResult<()> {
    if !valid_hex_16(&material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    state.transcribe.cancel(&material_id);
    Ok(())
}

#[tauri::command]
pub fn transcribe_jobs(state: State<'_, AppState>) -> EngineResult<Vec<TranscribeJobSnapshot>> {
    Ok(state.transcribe.list_jobs())
}

#[tauri::command]
pub fn asr_model_status(state: State<'_, AppState>) -> EngineResult<AsrModelStatus> {
    let cur = state.settings.get();
    Ok(check_asr_model_status(
        &state.data_dir,
        &cur.local_whisper_model,
    ))
}

#[tauri::command]
pub async fn asr_model_download(
    state: State<'_, AppState>,
    model: String,
) -> EngineResult<AsrModelStatus> {
    let m = bounded_str(&model, 32, "IPC_INVALID_MODEL")?;
    download_asr_model(&state.data_dir, &m, state.publisher.as_ref()).await
}

#[tauri::command]
pub async fn asr_test_connection(
    state: State<'_, AppState>,
) -> EngineResult<AsrConnectionTestResult> {
    test_asr_connection(&state.settings).await
}

#[tauri::command]
pub async fn youtube_sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
) -> EngineResult<Settings> {
    let updated = sign_in_youtube_window(&app, &state.settings).await?;
    state
        .youtube_stage
        .reload_after_auth_change(&app, &state.settings, false)
        .await;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub async fn youtube_sign_out(
    app: AppHandle,
    state: State<'_, AppState>,
) -> EngineResult<Settings> {
    let updated = disconnect_youtube_session(&app, &state.settings).await?;
    state
        .youtube_stage
        .reload_after_auth_change(&app, &state.settings, false)
        .await;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub async fn youtube_stage_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    input: YoutubeStageSyncInput,
) -> EngineResult<()> {
    state
        .youtube_stage
        .sync(
            &app,
            &state.settings,
            &state.shell,
            &state.publisher,
            input,
        )
        .await
}

#[tauri::command]
pub async fn youtube_stage_command(
    app: AppHandle,
    state: State<'_, AppState>,
    cmd: String,
    value: Option<f64>,
) -> EngineResult<()> {
    state.youtube_stage.command(&app, cmd.trim(), value).await
}
