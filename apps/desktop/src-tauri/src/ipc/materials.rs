use super::{bounded_str, spawn_prefetch};
use crate::app::{run_import_corpus, AppState};
use base64::Engine;
use quire_engine::infra::ids::valid_hex_16;
use quire_engine::infra::net::MAX_BYTES;
use quire_engine::mail::{heal_email_item, EMAIL_KIND};
use quire_engine::materials::annotations::{AnnotationPage, AnnotationQuery};
use quire_engine::materials::model::{
    Annotation, CorpusImportResult, DeleteMaterialsResult, LibraryFilter, MaterialRecord,
    MaterialSummary, MaterialViewContent, OpenUrlResult, TagCount,
};
use quire_engine::materials::{
    delete_materials, is_material_view_id, query_library, FeedMaterialInput, ReaderLink,
};
use quire_engine::{EngineError, EngineResult};
use tauri::State;

#[tauri::command]
pub async fn material_import_corpus(
    state: State<'_, AppState>,
) -> EngineResult<CorpusImportResult> {
    run_import_corpus(&state).await
}

#[tauri::command]
pub async fn material_open_url(
    state: State<'_, AppState>,
    url: String,
) -> EngineResult<OpenUrlResult> {
    let u = bounded_str(&url, 4096, "IPC_INVALID_URL")?;
    let res = state.store.open_url(&u, "web", None).await;
    spawn_prefetch(&state.images, &res);
    Ok(res)
}

#[tauri::command]
pub async fn material_preview_url(
    state: State<'_, AppState>,
    url: String,
) -> EngineResult<ReaderLink> {
    let url = bounded_str(&url, 4096, "IPC_INVALID_URL")?;
    state.reader_previews.open(&state.store, &url).await
}

#[tauri::command]
pub async fn material_save_preview(
    state: State<'_, AppState>,
    preview_id: String,
    id: String,
) -> EngineResult<MaterialRecord> {
    let material = state
        .reader_previews
        .save(&state.store, &preview_id, &id)
        .await?;
    state.publisher.library_changed();
    Ok(material)
}

#[tauri::command]
pub fn material_discard_preview(state: State<'_, AppState>, preview_id: String) {
    state.reader_previews.discard(&preview_id);
}

#[tauri::command]
pub async fn material_open_file(
    state: State<'_, AppState>,
    name: String,
    media_type: String,
    bytes_base64: String,
) -> EngineResult<OpenUrlResult> {
    let clean_name = bounded_str(&name, 255, "IPC_INVALID_FILE_NAME")?;
    let clean_type: String = media_type.chars().take(100).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(bytes_base64)
        .map_err(|_| EngineError::code("IPC_INVALID_FILE_BYTES"))?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(EngineError::code("IPC_INVALID_FILE_BYTES"));
    }
    let res = state
        .store
        .open_file(&clean_name, &clean_type, &bytes)
        .await;
    spawn_prefetch(&state.images, &res);
    Ok(res)
}

#[tauri::command]
pub async fn material_get(
    state: State<'_, AppState>,
    id: String,
) -> EngineResult<Option<MaterialRecord>> {
    let cid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    let current = state
        .store
        .get_or_refresh_youtube_placeholder(&cid, state.publisher.as_ref())
        .await?;
    if let Some(ref rec) = current {
        let is_empty_body = rec.reader.is_none()
            && rec.markdown.as_deref().unwrap_or("").trim().is_empty()
            && rec.plain.as_deref().unwrap_or("").trim().is_empty();
        if is_empty_body {
            if let Ok(Some(item)) = state.items.by_material_id(&cid) {
                if item.source_kind == EMAIL_KIND {
                    if let Some((healed, link, healed_title, healed_meta, healed_extraction)) =
                        heal_email_item(&item, &state.items, state.store.normalizer()).await
                    {
                        let byline = healed_meta
                            .as_ref()
                            .and_then(|m| m.creators.as_ref())
                            .and_then(|c| c.first())
                            .map(|c| c.name.clone());
                        let capture_html = quire_engine::domains::mail::read_archived_email_html(
                            &item.id,
                            &state.items,
                        );
                        if let Ok(mat) = state.store.save_from_feed(FeedMaterialInput {
                            existing_id: Some(cid),
                            is_email: true,
                            url: link,
                            title: healed_title.unwrap_or(item.title),
                            byline,
                            published_at: Some(item.published_at),
                            lang: item.signals.lang,
                            meta: healed_meta,
                            content: healed,
                            capture_html,
                            extraction: healed_extraction,
                        }) {
                            state.publisher.library_changed();
                            state.publisher.sources_changed();
                            return Ok(Some(mat));
                        }
                    }
                }
            }
        }
    }
    Ok(current)
}

#[tauri::command]
pub fn material_bytes(
    state: State<'_, AppState>,
    id: String,
    view: Option<String>,
    preview_id: Option<String>,
) -> EngineResult<tauri::ipc::Response> {
    let cid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    if let Some(ref v) = view {
        if !is_material_view_id(v) {
            return Err(EngineError::code("IPC_INVALID_VIEW"));
        }
    }
    let bytes = match preview_id {
        Some(token) => state.reader_previews.bytes(&token, &cid, view.as_deref())?,
        None => state.store.bytes(&cid, view.as_deref())?,
    }
    .unwrap_or_default();
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn image_resolve(
    state: State<'_, AppState>,
    url: String,
) -> EngineResult<Option<String>> {
    let u = bounded_str(&url, 4096, "IPC_INVALID_URL")?;
    Ok(state.images.resolve(&u).await)
}

#[tauri::command]
pub fn annotation_list(
    state: State<'_, AppState>,
    material_id: String,
) -> EngineResult<Vec<Annotation>> {
    let mid = bounded_str(&material_id, 64, "IPC_INVALID_ID")?;
    state.annotations.list(&mid)
}

#[tauri::command]
pub async fn annotation_query(
    state: State<'_, AppState>,
    filter: AnnotationQuery,
) -> EngineResult<AnnotationPage> {
    if filter.query.chars().count() > 256 {
        return Err(EngineError::code("IPC_INVALID_QUERY"));
    }
    let store = state.annotations.clone();
    tokio::task::spawn_blocking(move || store.query(filter))
        .await
        .map_err(|_| EngineError::unavailable("Could not load highlights."))?
}

#[tauri::command]
pub fn annotation_save(
    state: State<'_, AppState>,
    annotation: Annotation,
) -> EngineResult<Annotation> {
    if !matches!(
        annotation.kind.as_str(),
        "highlight" | "underline" | "comment"
    ) {
        return Err(EngineError::code("IPC_INVALID_ANNOTATION"));
    }
    if !matches!(
        annotation.color.as_str(),
        "#ffd400" | "#5fb236" | "#2ea8e5" | "#e56eee"
    ) {
        return Err(EngineError::code("IPC_INVALID_ANNOTATION"));
    }
    state.annotations.save(annotation)
}

#[tauri::command]
pub fn annotation_delete(
    state: State<'_, AppState>,
    material_id: String,
    id: String,
) -> EngineResult<()> {
    let mid = bounded_str(&material_id, 64, "IPC_INVALID_ID")?;
    let aid = bounded_str(&id, 64, "IPC_INVALID_ID")?;
    state.annotations.delete(&mid, &aid)
}

#[tauri::command]
pub async fn material_list(state: State<'_, AppState>) -> EngineResult<Vec<MaterialSummary>> {
    library_query(state, None).await
}

#[tauri::command]
pub async fn library_query(
    state: State<'_, AppState>,
    filter: Option<LibraryFilter>,
) -> EngineResult<Vec<MaterialSummary>> {
    let store = state.store.clone();
    let list = tokio::task::spawn_blocking(move || {
        let list = store.list()?;
        Ok::<_, EngineError>(match filter {
            Some(filter) => query_library(list, &filter),
            None => list,
        })
    })
    .await
    .map_err(|_| EngineError::unavailable("Could not load the library."))??;
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || {
        if let Err(error) = store.warm_search_index() {
            tracing::warn!(%error, "Could not warm library search index");
        }
    });
    Ok(list)
}

#[tauri::command]
pub fn material_update_meta(
    state: State<'_, AppState>,
    id: String,
    patch: serde_json::Map<String, serde_json::Value>,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if !state.store.has(&id) {
        return Err(EngineError::code("MATERIAL_NOT_FOUND"));
    }
    let store_ref = state.store.clone();
    state.meta.update(&id, &patch, |cand| store_ref.has(cand))?;
    let updated = state
        .store
        .get(&id)?
        .ok_or_else(|| EngineError::code("MATERIAL_NOT_FOUND"))?;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub async fn material_refresh_meta(
    state: State<'_, AppState>,
    id: String,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    let refreshed = state.store.refresh_metadata(&id).await?;
    state.publisher.library_changed();
    Ok(refreshed)
}

#[tauri::command]
pub fn material_bibtex(
    state: State<'_, AppState>,
    ids: Vec<String>,
    preview_id: Option<String>,
) -> EngineResult<String> {
    if ids.is_empty() || ids.len() > 500 || ids.iter().any(|id| !valid_hex_16(id)) {
        return Err(EngineError::code("IPC_INVALID_IDS"));
    }
    if let Some(token) = preview_id {
        let [id] = ids.as_slice() else {
            return Err(EngineError::code("IPC_INVALID_IDS"));
        };
        return state.reader_previews.bibtex(&token, id);
    }
    state.store.export_bibtex(&ids)
}

#[tauri::command]
pub fn material_tags(state: State<'_, AppState>) -> EngineResult<Vec<TagCount>> {
    state.meta.tags()
}

#[tauri::command]
pub fn material_batch_tags(
    state: State<'_, AppState>,
    ids: Vec<String>,
    add: Option<Vec<String>>,
    remove: Option<Vec<String>>,
) -> EngineResult<u32> {
    if ids.is_empty() || ids.len() > 5000 || ids.iter().any(|id| !valid_hex_16(id)) {
        return Err(EngineError::code("IPC_INVALID_IDS"));
    }
    let existing: Vec<String> = ids.into_iter().filter(|id| state.store.has(id)).collect();
    if existing.is_empty() {
        return Err(EngineError::code("MATERIAL_NOT_FOUND"));
    }
    let updated = state.meta.batch_update_tags(
        &existing,
        add.as_deref().unwrap_or(&[]),
        remove.as_deref().unwrap_or(&[]),
    )?;
    if updated > 0 {
        state.publisher.library_changed();
    }
    Ok(updated)
}

#[tauri::command]
pub fn material_rename_tag(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> EngineResult<u32> {
    let updated = state.meta.rename_tag(&from, &to)?;
    if updated > 0 {
        state.publisher.library_changed();
    }
    Ok(updated)
}

#[tauri::command]
pub fn material_delete_tag(state: State<'_, AppState>, tag: String) -> EngineResult<u32> {
    let updated = state.meta.delete_tag(&tag)?;
    if updated > 0 {
        state.publisher.library_changed();
    }
    Ok(updated)
}

#[tauri::command]
pub async fn material_delete(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> EngineResult<DeleteMaterialsResult> {
    if ids.is_empty() || ids.len() > 5000 || ids.iter().any(|id| !valid_hex_16(id)) {
        return Err(EngineError::code("IPC_INVALID_IDS"));
    }
    let (_, _, out) = delete_materials(
        &ids,
        &state.store,
        &state.annotations,
        &state.items,
        &state.images,
        Some(&state.media_states),
        Some(state.publisher.as_ref()),
    )
    .await?;
    Ok(out)
}

#[tauri::command]
pub async fn material_fetch_view(
    state: State<'_, AppState>,
    id: String,
    view: String,
    preview_id: Option<String>,
) -> EngineResult<OpenUrlResult> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if !is_material_view_id(&view) {
        return Err(EngineError::code("IPC_INVALID_VIEW"));
    }
    if let Some(token) = preview_id {
        return state.reader_previews.fetch_view(&token, &id, &view).await;
    }
    let res = state.store.fetch_view(&id, &view).await;
    state.publisher.library_changed();
    Ok(res)
}

#[tauri::command]
pub fn material_get_view(
    state: State<'_, AppState>,
    id: String,
    view: String,
    preview_id: Option<String>,
) -> EngineResult<Option<MaterialViewContent>> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if !is_material_view_id(&view) {
        return Err(EngineError::code("IPC_INVALID_VIEW"));
    }
    match preview_id {
        Some(token) => state.reader_previews.view(&token, &id, &view),
        None => state.store.get_view(&id, &view),
    }
}

#[tauri::command]
pub async fn artifact_version(
    state: State<'_, AppState>,
    id: String,
    version: u32,
) -> EngineResult<Option<MaterialViewContent>> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if version < 1 {
        return Err(EngineError::validation("Invalid artifact version."));
    }
    state.store.artifact_version_content(&id, version).await
}

#[tauri::command]
pub async fn artifact_restore(
    state: State<'_, AppState>,
    id: String,
    version: u32,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if version < 1 {
        return Err(EngineError::validation("Invalid artifact version."));
    }
    let updated = state.store.restore_artifact(&id, version).await?;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub fn material_set_primary_view(
    state: State<'_, AppState>,
    id: String,
    view: String,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    if !is_material_view_id(&view) {
        return Err(EngineError::code("IPC_INVALID_VIEW"));
    }
    let updated = state.store.set_primary_view(&id, &view)?;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub async fn material_revert_extraction(
    state: State<'_, AppState>,
    id: String,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    let updated = state.store.revert_material_extraction(&id).await?;
    state.publisher.library_changed();
    Ok(updated)
}

#[tauri::command]
pub async fn material_refresh_extraction(
    state: State<'_, AppState>,
    id: String,
) -> EngineResult<MaterialRecord> {
    if !valid_hex_16(&id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    let before = state.store.get(&id)?.and_then(|m| m.extraction);
    let updated = state.store.refresh_material_extraction(&id).await?;
    if updated.extraction != before {
        state.publisher.library_changed();
    }
    Ok(updated)
}
