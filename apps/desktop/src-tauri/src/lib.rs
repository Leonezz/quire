pub mod app;
pub mod ipc;
pub mod protocols;
pub mod youtube;

use app::{configure_window_and_menu, AppState, PreopenedCore};
use protocols::{artifact_protocol_response, image_protocol_response, media_protocol_response};
use quire_engine::infra::ids::{ARTIFACT_SCHEME, IMAGE_SCHEME, MEDIA_SCHEME};
use std::path::{Path, PathBuf};
use tauri::{Manager, RunEvent};

pub fn run() {
    let Some(preopened) = PreopenedCore::open_or_alert() else {
        return;
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .register_asynchronous_uri_scheme_protocol(IMAGE_SCHEME, |ctx, request, responder| {
            let url = request.uri().to_string();
            let cache = ctx.app_handle().state::<AppState>().images.clone();
            tauri::async_runtime::spawn(async move {
                responder.respond(image_protocol_response(&url, &cache));
            });
        })
        .register_asynchronous_uri_scheme_protocol(ARTIFACT_SCHEME, |ctx, request, responder| {
            let url = request.uri().to_string();
            let state = ctx.app_handle().state::<AppState>();
            let store = state.store.clone();
            let normalizer = state.normalizer.clone();
            let runtime_dirs = state.runtime_dirs.clone();
            tauri::async_runtime::spawn(async move {
                let dir_refs: Vec<&Path> = runtime_dirs.iter().map(PathBuf::as_path).collect();
                let resp =
                    artifact_protocol_response(&url, &store, normalizer.as_ref(), &dir_refs).await;
                responder.respond(resp);
            });
        })
        .register_asynchronous_uri_scheme_protocol(MEDIA_SCHEME, |ctx, request, responder| {
            let state = ctx.app_handle().state::<AppState>();
            let store = state.store.clone();
            let media_cache = state.media_cache.clone();
            tauri::async_runtime::spawn(async move {
                let resp = media_protocol_response(&request, &store, &media_cache).await;
                responder.respond(resp);
            });
        })
        .setup(move |app| {
            let state = AppState::bootstrap(app, preopened)?;
            let has_corpus = state.corpus_dir.is_some();
            configure_window_and_menu(app, has_corpus)?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::system::normalizer_reply,
            ipc::system::open_external,
            ipc::system::theme_set,
            ipc::materials::material_import_corpus,
            ipc::materials::material_open_url,
            ipc::materials::material_open_file,
            ipc::materials::material_get,
            ipc::materials::material_bytes,
            ipc::materials::image_resolve,
            ipc::materials::annotation_list,
            ipc::materials::annotation_save,
            ipc::materials::annotation_delete,
            ipc::materials::material_list,
            ipc::feeds::source_detect,
            ipc::feeds::source_add,
            ipc::feeds::source_list,
            ipc::feeds::source_sync,
            ipc::feeds::source_sync_all,
            ipc::feeds::source_pause,
            ipc::feeds::source_remove,
            ipc::feeds::item_inbox,
            ipc::feeds::item_queue,
            ipc::feeds::item_get,
            ipc::feeds::item_read,
            ipc::feeds::item_keep,
            ipc::feeds::item_decide,
            ipc::feeds::item_reorder,
            ipc::feeds::event_record,
            ipc::feeds::event_stats,
            ipc::feeds::search_query,
            ipc::agent::agent_status,
            ipc::agent::agent_ask,
            ipc::agent::agent_interrupt,
            ipc::agent::agent_runs,
            ipc::agent::agent_login,
            ipc::materials::library_query,
            ipc::materials::material_update_meta,
            ipc::materials::material_refresh_meta,
            ipc::materials::material_bibtex,
            ipc::materials::material_tags,
            ipc::materials::material_delete,
            ipc::system::settings_get,
            ipc::system::settings_update,
            ipc::system::storage_usage_get,
            ipc::media::media_state_get,
            ipc::media::media_state_save,
            ipc::media::media_cache_download,
            ipc::media::media_cache_remove,
            ipc::media::media_cache_clear_all,
            ipc::media::transcribe_start,
            ipc::media::transcribe_cancel,
            ipc::media::transcribe_jobs,
            ipc::media::asr_model_status,
            ipc::media::asr_model_download,
            ipc::media::asr_test_connection,
            ipc::media::youtube_sign_in,
            ipc::media::youtube_sign_out,
            ipc::media::youtube_stage_sync,
            ipc::media::youtube_stage_command,
            ipc::agent::agent_sessions_list,
            ipc::agent::agent_sessions_get,
            ipc::agent::agent_sessions_delete,
            ipc::materials::material_fetch_view,
            ipc::materials::material_get_view,
            ipc::materials::artifact_version,
            ipc::materials::artifact_restore,
            ipc::materials::material_set_primary_view,
            ipc::materials::material_revert_extraction,
            ipc::system::update_state,
            ipc::system::update_check,
            ipc::system::update_install,
            ipc::system::update_download,
            ipc::system::update_open_downloaded,
            ipc::system::update_open_release,
            ipc::system::feedback_submit,
            ipc::system::feedback_copy_screenshot,
            ipc::system::feedback_create,
            ipc::system::feedback_list,
            ipc::system::feedback_delete,
            ipc::system::feedback_open_issue,
            ipc::system::feedback_set_issue_url,
            ipc::system::feedback_reveal,
            ipc::system::client_log,
            ipc::account::account_status,
            ipc::account::account_refresh,
            ipc::account::account_sign_in,
            ipc::account::account_cancel_sign_in,
            ipc::account::account_sign_out,
            ipc::account::account_delete,
            ipc::account::account_devices,
            ipc::account::account_remove_device,
            ipc::mail::mail_addresses,
            ipc::mail::mail_enable,
            ipc::mail::mail_create_alias,
            ipc::mail::mail_disable_address,
            ipc::mail::mail_rotate_primary,
            ipc::mail::mail_set_alias_policy,
            ipc::mail::mail_sync_now,
            ipc::mail::mail_sender_for_source,
            ipc::mail::mail_block_sender,
            ipc::mail::mail_unsubscribe,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Quire Tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.shutdown();
                }
            }
        });
}
