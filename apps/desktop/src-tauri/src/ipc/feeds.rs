use super::{bounded_str, spawn_prefetch};
use crate::app::AppState;
use quire_engine::feeds::model::{
    AddSourceResult, ItemRecord, ReadingEvent, ReadingStats, SourceDetection, SourceRecord,
    SyncSourceResult,
};
use quire_engine::feeds::{
    add_source, detect_source_with_cookies, keep_item, read_item, sync_due, sync_source,
};
use quire_engine::materials::model::{OpenUrlResult, SearchHit};
use quire_engine::materials::search_hits;
use quire_engine::youtube::looks_like_youtube_url;
use quire_engine::{EngineError, EngineResult};
use tauri::State;

#[tauri::command]
pub async fn source_detect(
    state: State<'_, AppState>,
    input: String,
) -> EngineResult<SourceDetection> {
    let text = bounded_str(&input, 4096, "IPC_INVALID_INPUT")?;
    let yt_cookies = if looks_like_youtube_url(&text) {
        state.youtube_cookies.active_cookies_json()
    } else {
        None
    };
    detect_source_with_cookies(&state.http, &text, yt_cookies.as_deref())
        .await
        .map_err(|e| EngineError::msg(e.message))
}

#[tauri::command]
pub async fn source_add(
    state: State<'_, AppState>,
    input: String,
) -> EngineResult<AddSourceResult> {
    let text = bounded_str(&input, 4096, "IPC_INVALID_INPUT")?;
    Ok(add_source(
        &text,
        &state.http,
        state.normalizer.as_ref(),
        &state.sources,
        &state.items,
        state.publisher.as_ref(),
    )
    .await)
}

#[tauri::command]
pub fn source_list(state: State<'_, AppState>) -> EngineResult<Vec<SourceRecord>> {
    state.sources.list()
}

#[tauri::command]
pub async fn source_sync(state: State<'_, AppState>, id: String) -> EngineResult<SyncSourceResult> {
    let sid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    let src = state
        .sources
        .get(&sid)?
        .ok_or_else(|| EngineError::code("SOURCE_NOT_FOUND"))?;
    let http = state.http.clone();
    let norm = state.normalizer.clone();
    let sources = state.sources.clone();
    let items = state.items.clone();
    let res = state
        .sync_coord
        .exclusive(async move { sync_source(&src, &http, norm.as_ref(), &sources, &items).await })
        .await;
    state.publisher.sources_changed();
    Ok(res)
}

#[tauri::command]
pub async fn source_sync_all(state: State<'_, AppState>) -> EngineResult<()> {
    let http = state.http.clone();
    let norm = state.normalizer.clone();
    let sources = state.sources.clone();
    let items = state.items.clone();
    let interval = state.settings.get().sync_interval_minutes;
    let pub_ev = state.publisher.clone();
    let account = state.account.clone();
    let db = state.db.clone();
    let data_dir = state.data_dir.clone();
    state
        .sync_coord
        .tick(|| async move {
            let _ = sync_due(
                &http,
                norm.clone(),
                &sources,
                &items,
                interval,
                pub_ev.as_ref(),
            )
            .await;
            let ingest = quire_engine::mail::MailIngest {
                normalizer: norm.as_ref(),
                sources: &sources,
                items: &items,
                db: &db,
                data_dir: &data_dir,
            };
            match quire_engine::mail::pull(&account, &ingest).await {
                Ok(r) if r.fetched > 0 => {
                    pub_ev.sources_changed();
                }
                Err(e) => {
                    tracing::warn!(target: "quire::mail", error = %e.message, "mail pull failed")
                }
                _ => {}
            }
        })
        .await;
    Ok(())
}

#[tauri::command]
pub fn source_pause(
    state: State<'_, AppState>,
    id: String,
    paused: bool,
) -> EngineResult<SourceRecord> {
    let sid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    let updated = state.sources.pause(&sid, paused)?;
    state.publisher.sources_changed();
    Ok(updated)
}

#[tauri::command]
pub fn source_remove(state: State<'_, AppState>, id: String) -> EngineResult<()> {
    let sid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    state.sources.remove(&sid, &state.items)?;
    state.publisher.sources_changed();
    Ok(())
}

#[tauri::command]
pub fn item_inbox(state: State<'_, AppState>) -> EngineResult<Vec<ItemRecord>> {
    state.items.inbox()
}

#[tauri::command]
pub fn source_items(state: State<'_, AppState>, id: String) -> EngineResult<Vec<ItemRecord>> {
    let sid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    state.items.for_source(&sid)
}

#[tauri::command]
pub fn item_queue(state: State<'_, AppState>) -> EngineResult<Vec<ItemRecord>> {
    state.items.queue()
}

#[tauri::command]
pub fn item_get(state: State<'_, AppState>, id: String) -> EngineResult<Option<ItemRecord>> {
    let iid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    state.items.get(&iid)
}

#[tauri::command]
pub async fn item_read(
    state: State<'_, AppState>,
    id: String,
    restart: Option<bool>,
) -> EngineResult<OpenUrlResult> {
    let iid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    let res = read_item(
        &iid,
        restart.unwrap_or(false),
        &state.items,
        &state.events,
        &state.store,
        state.publisher.as_ref(),
    )
    .await;
    spawn_prefetch(&state.images, &res);
    Ok(res)
}

#[tauri::command]
pub async fn item_keep(state: State<'_, AppState>, id: String) -> EngineResult<OpenUrlResult> {
    let iid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    let res = keep_item(
        &iid,
        &state.items,
        &state.events,
        &state.store,
        state.publisher.as_ref(),
    )
    .await;
    spawn_prefetch(&state.images, &res);
    Ok(res)
}

#[tauri::command]
pub fn item_decide(
    state: State<'_, AppState>,
    id: String,
    decision: String,
) -> EngineResult<ItemRecord> {
    let iid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    let item = state.items.decide(&iid, &decision)?;
    if decision == "queue" || decision == "dismiss" {
        let kind = if decision == "queue" {
            "queued"
        } else {
            "dismissed"
        };
        if let Err(error) = state.events.record(kind, &item.id) {
            tracing::warn!(%error, kind, "Could not record item decision");
        }
    }
    state.publisher.sources_changed();
    Ok(item)
}

#[tauri::command]
pub fn item_reorder(state: State<'_, AppState>, ids: Vec<String>) -> EngineResult<()> {
    if ids.len() > 5000 {
        return Err(EngineError::code("IPC_INVALID_IDS"));
    }
    state.items.reorder(&ids)?;
    state.publisher.sources_changed();
    Ok(())
}

#[tauri::command]
pub fn event_record(
    state: State<'_, AppState>,
    kind: String,
    reference: String,
) -> EngineResult<ReadingEvent> {
    let rid = bounded_str(&reference, 64, "IPC_INVALID_ID")?;
    state.events.record_with_effects(
        &kind,
        &rid,
        &state.items,
        &state.settings,
        &state.media_cache,
        state.publisher.as_ref(),
    )
}

#[tauri::command]
pub fn event_stats(state: State<'_, AppState>) -> EngineResult<ReadingStats> {
    state.events.stats()
}

#[tauri::command]
pub async fn search_query(
    state: State<'_, AppState>,
    query: String,
) -> EngineResult<Vec<SearchHit>> {
    let q = bounded_str(&query, 200, "IPC_INVALID_QUERY")?;
    let store = state.store.clone();
    let items = state.items.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mats = store.search(&q)?;
        let its = items.search(&q)?;
        Ok(search_hits(&q, &mats, &its))
    })
    .await
    .map_err(|err| EngineError::msg(format!("Search task failed: {err}")))?
}
