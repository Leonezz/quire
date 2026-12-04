pub mod account;
pub mod agent;
pub mod codex;
pub mod commands;
pub mod db;
pub mod feedback;
pub mod http;
pub mod images;
pub mod logging;
pub mod mail;
pub mod materials;
pub mod media;
pub mod normalizer_bridge;
pub mod protocols;
pub mod settings;
pub mod sqlite_stores;
pub mod sync;
pub mod transcribe;
pub mod types;
pub mod updates;
pub mod youtube;

use agent::AgentService;
use codex::CodexClient;
use commands::{open_external_url, open_local_path, run_import_corpus, AppState};
use db::{Db, DbOpenError, DATABASE_FILE};
use feedback::FeedbackStore;
use http::build_http_client;
use images::ImageCache;
use materials::{AnnotationStore, MaterialStore};
use media::{media_protocol_response, MediaCache};
use normalizer_bridge::TauriNormalizerBridge;
use protocols::{artifact_protocol_response, image_protocol_response};
use settings::{KeychainAesEncryptor, SettingsStore};
use sqlite_stores::{EventStore, ItemStore, MediaStateStore, MetaStore, SessionStore, SourceStore};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use sync::SyncCoordinator;
use transcribe::TranscriptionService;
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use types::{AgentEvent, FeedbackAppInfo, ARTIFACT_SCHEME, IMAGE_SCHEME, MEDIA_SCHEME};
use updates::UpdateService;
use youtube::YoutubeStageManager;

fn default_data_dir(home: &str) -> PathBuf {
    if let Ok(custom) = std::env::var("QUIRE_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    #[cfg(target_os = "macos")]
    {
        Path::new(home).join("Library/Application Support/Quire")
    }
    #[cfg(not(target_os = "macos"))]
    {
        Path::new(home).join(".local/share/Quire")
    }
}

fn current_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

fn current_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn device_name() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    "Mac".into()
}

fn notify_if_unfocused(app: &tauri::AppHandle, sessions: &SessionStore, event: &AgentEvent) {
    let (session_id, body) = match event {
        AgentEvent::Completed { session_id, text, .. } => {
            let first = text
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("")
                .to_string();
            (session_id.as_str(), first)
        }
        AgentEvent::Failed { session_id, message, .. } => (session_id.as_str(), message.clone()),
        _ => return,
    };

    if let Some(win) = app.get_webview_window("main") {
        if win.is_focused().unwrap_or(false) {
            return;
        }
    }

    let title = sessions
        .get(session_id)
        .ok()
        .flatten()
        .map(|s| s.title)
        .unwrap_or_else(|| "Quire".into());

    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "display notification {:?} with title {:?}",
            body.chars().take(200).collect::<String>(),
            title.chars().take(80).collect::<String>()
        );
        let _ = std::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .spawn();
    }
}

const RELEASES_URL: &str = "https://github.com/Leonezz/quire/releases";

fn show_newer_schema_prompt(app_version: &str, found: i32, supported: i32) {
    let title = "Update Quire to Open Your Library";
    let message = format!(
        "Your local library database uses format v{found}, which is newer than Quire {app_version} supports (up to v{supported}).\n\nYour library data has not been modified. Download and install the latest Quire release to continue."
    );
    #[cfg(target_os = "macos")]
    {
        let script = r#"on run argv
set alertTitle to item 1 of argv
set alertMessage to item 2 of argv
display alert alertTitle message alertMessage as warning buttons {"Quit", "Download Update"} default button "Download Update" cancel button "Quit"
end run"#;
        if let Ok(output) = std::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .arg(title)
            .arg(&message)
            .output()
        {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if output.status.success() && stdout.contains("Download Update") {
                let _ = open_external_url(RELEASES_URL);
            }
            return;
        }
    }
    eprintln!("{title}: {message}\nDownload update: {RELEASES_URL}");
}

fn show_startup_error_prompt(title: &str, message: &str) {
    #[cfg(target_os = "macos")]
    {
        let script = r#"on run argv
set alertTitle to item 1 of argv
set alertMessage to item 2 of argv
display alert alertTitle message alertMessage as critical buttons {"Quit"} default button "Quit"
end run"#;
        let _ = std::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .arg(title)
            .arg(message)
            .status();
        return;
    }
    #[cfg(not(target_os = "macos"))]
    eprintln!("{title}: {message}");
}

pub fn run() {
    let startup_version = env!("CARGO_PKG_VERSION").to_string();
    let home = std::env::var("HOME").unwrap_or_else(|_| "/Users".into());
    let data_dir = default_data_dir(&home);
    let log_file = logging::init_logging(&data_dir);
    tracing::info!(
        version = %startup_version,
        data_dir = %data_dir.display(),
        log_file = %log_file.display(),
        "starting Quire desktop backend"
    );

    let settings = match SettingsStore::open(
        data_dir.join("settings.json"),
        data_dir.to_string_lossy().to_string(),
        &home,
        Arc::new(KeychainAesEncryptor::default()),
    ) {
        Ok(store) => Arc::new(store),
        Err(err) => {
            tracing::error!(error = %err, data_dir = %data_dir.display(), "failed to open settings store");
            show_startup_error_prompt(
                "Quire Could Not Open Settings",
                &format!("{err}\n\nData directory: {}", data_dir.display()),
            );
            return;
        }
    };

    let db = match Db::open_checked(&data_dir.join(DATABASE_FILE)) {
        Ok(db) => Arc::new(db),
        Err(DbOpenError::NewerSchema { found, supported }) => {
            tracing::error!(
                found,
                supported,
                version = %startup_version,
                data_dir = %data_dir.display(),
                "library database schema is newer than this build supports"
            );
            show_newer_schema_prompt(&startup_version, found, supported);
            return;
        }
        Err(DbOpenError::Other(err)) => {
            tracing::error!(error = %err, data_dir = %data_dir.display(), "failed to open library database");
            show_startup_error_prompt(
                "Quire Could Not Open Your Library",
                &format!("{err}\n\nData directory: {}", data_dir.display()),
            );
            return;
        }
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
                let resp = artifact_protocol_response(&url, &store, normalizer.as_ref(), &dir_refs).await;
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
            let handle = app.handle().clone();
            let app_version = app.package_info().version.to_string();
            let downloads_dir = Path::new(&home).join("Downloads");

            let mut runtime_dirs = Vec::new();
            if let Ok(res_dir) = app.path().resource_dir() {
                runtime_dirs.push(res_dir.join("artifact-runtime"));
            }
            let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            runtime_dirs.push(manifest_dir.join("../out/artifact-runtime"));

            let corpus_candidate = manifest_dir.join("../../../eval/corpus");
            let corpus_dir = corpus_candidate.canonicalize().ok().filter(|p| p.is_dir());

            let http = build_http_client();
            let normalizer = Arc::new(TauriNormalizerBridge::new());
            normalizer.bind_app(handle.clone());

            let meta = MetaStore::new(db.clone());
            let items = ItemStore::new(db.clone());
            let sources = SourceStore::new(db.clone());
            let events = EventStore::new(db.clone());
            let sessions = SessionStore::new(db.clone());
            let media_states = MediaStateStore::new(db.clone());
            let images = ImageCache::new(&data_dir);
            let media_cache = MediaCache::new(&data_dir);
            let annotations = AnnotationStore::new(&data_dir);

            let settings_keep = settings.clone();
            let settings_judge = settings.clone();
            let settings_yt_store = settings.clone();
            let handle_yt_store = handle.clone();
            let store = Arc::new(
                MaterialStore::new(
                    &data_dir,
                    http.clone(),
                    meta.clone(),
                    normalizer.clone(),
                    Arc::new(move || settings_keep.get().keep_capture),
                    Arc::new(move || {
                        let s = settings_judge.get();
                        if s.reflow_judge == "jev" {
                            let key = settings_judge.secret("typesafeApiKey")?;
                            Ok(("jev".into(), Some(key)))
                        } else {
                            Ok(("rules".into(), None))
                        }
                    }),
                )
                .with_youtube_cookies(Arc::new(move || {
                    crate::youtube::active_youtube_cookies_json(&handle_yt_store, &settings_yt_store)
                })),
            );

            let youtube_stage = Arc::new(YoutubeStageManager::new());

            let sync_coord = Arc::new(SyncCoordinator::new());

            let settings_codex = settings.clone();
            let codex = Arc::new(CodexClient::new(
                Arc::new(move || settings_codex.get().codex_path),
                data_dir.join("codex"),
            ));

            let settings_agent = settings.clone();
            let handle_ev = handle.clone();
            let sessions_ev = sessions.clone();
            let handle_sess = handle.clone();
            let handle_lib = handle.clone();
            let agent = Arc::new(AgentService::new(
                codex.clone(),
                store.clone(),
                sessions.clone(),
                items.clone(),
                annotations.clone(),
                images.clone(),
                &data_dir,
                Arc::new(move || {
                    let s = settings_agent.get();
                    (s.agent_model, s.agent_reasoning_effort)
                }),
                Arc::new(move |ev| {
                    let _ = handle_ev.emit("agent:event", &ev);
                    notify_if_unfocused(&handle_ev, &sessions_ev, &ev);
                }),
                Arc::new(move || {
                    let _ = handle_sess.emit("agent:sessions:changed", ());
                }),
                Arc::new(move || {
                    let _ = handle_lib.emit("library:changed", ());
                }),
                Arc::new(open_external_url),
            ));

            let handle_asr_ev = handle.clone();
            let handle_asr_lib = handle.clone();
            let settings_yt_asr = settings.clone();
            let handle_yt_asr = handle.clone();
            let transcribe = Arc::new(
                TranscriptionService::new(
                    &data_dir,
                    store.clone(),
                    media_cache.clone(),
                    normalizer.clone(),
                    settings.clone(),
                    Arc::new(move |ev| {
                        let _ = handle_asr_ev.emit("transcribe:event", &ev);
                    }),
                    Arc::new(move || {
                        let _ = handle_asr_lib.emit("library:changed", ());
                    }),
                )
                .with_youtube_cookies(Arc::new(move || {
                    crate::youtube::active_youtube_cookies_json(&handle_yt_asr, &settings_yt_asr)
                })),
            );

            let settings_upd = settings.clone();
            let handle_upd = handle.clone();
            let updates = Arc::new(UpdateService::new(
                &app_version,
                "Leonezz",
                "quire",
                current_platform(),
                current_arch(),
                downloads_dir,
                Arc::new(move || settings_upd.get().check_updates_automatically),
                Arc::new(move |st| {
                    let _ = handle_upd.emit("update:state", st);
                }),
                Arc::new(open_external_url),
                Arc::new(open_local_path),
            ));

            let feedback = Arc::new(FeedbackStore::new(
                data_dir.join("feedback"),
                store.clone(),
                FeedbackAppInfo {
                    version: app_version,
                    platform: current_platform().into(),
                    normalize: "0.1.0".into(),
                },
            ));

            // Configure native macOS window vibrancy & menu
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_effects(
                    EffectsBuilder::new()
                        .effect(Effect::UnderWindowBackground)
                        .state(EffectState::Active)
                        .build(),
                );
            }

            let app_menu = SubmenuBuilder::new(app, "Quire")
                .about(None)
                .separator()
                .services()
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .quit()
                .build()?;
            let edit_menu = SubmenuBuilder::new(app, "Edit")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;
            let window_menu = SubmenuBuilder::new(app, "Window")
                .minimize()
                .maximize()
                .separator()
                .close_window()
                .build()?;

            let menu = if corpus_dir.is_some() {
                let import_item = MenuItemBuilder::with_id("import_corpus", "Import Evaluation Corpus")
                    .accelerator("CmdOrCtrl+Shift+I")
                    .build(app)?;
                let dev_menu = SubmenuBuilder::new(app, "Developer")
                    .item(&import_item)
                    .build()?;
                MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &window_menu, &dev_menu])
                    .build()?
            } else {
                MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &window_menu])
                    .build()?
            };
            app.set_menu(menu)?;

            app.on_menu_event(|app_handle, event| {
                if event.id() == "import_corpus" {
                    let h = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        let st = h.state::<AppState>();
                        let _ = run_import_corpus(&h, &st).await;
                    });
                }
            });

            // Start background scheduler & update checker
            let handle_acc = handle.clone();
            let account = Arc::new(account::AccountService::new(
                std::env::var("QUIRE_API_URL").unwrap_or_else(|_| account::DEFAULT_API_URL.to_string()),
                data_dir.join("account.json"),
                Arc::new(KeychainAesEncryptor::default()),
                device_name(),
                app.package_info().version.to_string(),
                Arc::new(move |status| {
                    let _ = handle_acc.emit("account:changed", status);
                }),
                Arc::new(open_external_url),
            ));
            {
                let account_dl = account.clone();
                let handle_dl = handle.clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        if url.scheme() == "quire" && url.host_str() == Some("auth") {
                            let acc = account_dl.clone();
                            let h = handle_dl.clone();
                            let link = url.to_string();
                            tauri::async_runtime::spawn(async move {
                                if let Err(e) = acc.complete_sign_in(&link).await {
                                    eprintln!("[account] sign-in callback: {}", e.message);
                                }
                                if let Some(w) = h.get_webview_window("main") {
                                    let _ = w.set_focus();
                                }
                            });
                        }
                    }
                });
            }

            let settings_sched = settings.clone();
            let http_sched = http.clone();
            let norm_sched = normalizer.clone();
            let sources_sched = sources.clone();
            let items_sched = items.clone();
            let settings_sched_due = settings.clone();
            let handle_sched = handle.clone();
            let account_sched = account.clone();
            let db_sched = db.clone();
            let data_dir_sched = data_dir.clone();

            sync_coord.start(
                Arc::new(move || settings_sched.get().sync_interval_minutes),
                Arc::new(move || {
                    let h = http_sched.clone();
                    let n = norm_sched.clone();
                    let s = sources_sched.clone();
                    let i = items_sched.clone();
                    let iv = settings_sched_due.get().sync_interval_minutes;
                    let hc = handle_sched.clone();
                    let acc = account_sched.clone();
                    let dbc = db_sched.clone();
                    let dir = data_dir_sched.clone();
                    Box::pin(async move {
                        let hc2 = hc.clone();
                        let (_, _, failures) = crate::sync::sync_due(&h, n.clone(), &s, &i, iv, &move || {
                            let _ = hc2.emit("sources:changed", ());
                        })
                        .await;
                        for (loc, msg) in failures {
                            tracing::warn!(source = %loc, error = %msg, "background source sync failed");
                        }
                        let ingest = crate::mail::MailIngest { normalizer: n.as_ref(), sources: &s, items: &i, db: &dbc, data_dir: &dir };
                        match crate::mail::pull(&acc, &ingest).await {
                            Ok(r) if r.fetched > 0 => {
                                let _ = hc.emit("sources:changed", ());
                            }
                            Err(e) => eprintln!("[mail] pull failed: {}", e.message),
                            _ => {}
                        }
                    })
                }),
            );
            updates.start();

            app.manage(AppState {
                data_dir,
                corpus_dir,
                runtime_dirs,
                db,
                http,
                normalizer,
                settings,
                meta,
                store,
                images,
                media_cache,
                media_states,
                annotations,
                items,
                sources,
                events,
                sessions,
                sync_coord,
                codex,
                agent,
                transcribe,
                youtube_stage,
                updates,
                feedback,
                account,
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::normalizer_reply,
            commands::open_external,
            commands::theme_set,
            commands::material_import_corpus,
            commands::material_open_url,
            commands::material_open_file,
            commands::material_get,
            commands::material_bytes,
            commands::image_resolve,
            commands::annotation_list,
            commands::annotation_save,
            commands::annotation_delete,
            commands::material_list,
            commands::source_detect,
            commands::source_add,
            commands::source_list,
            commands::source_sync,
            commands::source_sync_all,
            commands::source_pause,
            commands::source_remove,
            commands::item_inbox,
            commands::item_queue,
            commands::item_get,
            commands::item_read,
            commands::item_keep,
            commands::item_decide,
            commands::item_reorder,
            commands::event_record,
            commands::event_stats,
            commands::search_query,
            commands::agent_status,
            commands::agent_ask,
            commands::agent_interrupt,
            commands::agent_runs,
            commands::agent_login,
            commands::library_query,
            commands::material_update_meta,
            commands::material_refresh_meta,
            commands::material_bibtex,
            commands::material_tags,
            commands::material_delete,
            commands::settings_get,
            commands::settings_update,
            commands::storage_usage_get,
            commands::media_state_get,
            commands::media_state_save,
            commands::media_cache_download,
            commands::media_cache_remove,
            commands::media_cache_clear_all,
            commands::transcribe_start,
            commands::transcribe_cancel,
            commands::transcribe_jobs,
            commands::asr_model_status,
            commands::asr_model_download,
            commands::asr_test_connection,
            commands::youtube_sign_in,
            commands::youtube_sign_out,
            commands::youtube_stage_sync,
            commands::youtube_stage_command,
            commands::agent_sessions_list,
            commands::agent_sessions_get,
            commands::agent_sessions_delete,
            commands::material_fetch_view,
            commands::material_get_view,
            commands::artifact_version,
            commands::artifact_restore,
            commands::material_set_primary_view,
            commands::update_state,
            commands::update_check,
            commands::update_install,
            commands::update_download,
            commands::update_open_downloaded,
            commands::update_open_release,
            commands::feedback_submit,
            commands::feedback_copy_screenshot,
            commands::feedback_create,
            commands::feedback_list,
            commands::feedback_delete,
            commands::feedback_open_issue,
            commands::feedback_set_issue_url,
            commands::feedback_reveal,
            commands::client_log,
            account::commands::account_status,
            account::commands::account_refresh,
            account::commands::account_sign_in,
            account::commands::account_cancel_sign_in,
            account::commands::account_sign_out,
            account::commands::account_delete,
            account::commands::account_devices,
            account::commands::account_remove_device,
            mail::commands::mail_addresses,
            mail::commands::mail_enable,
            mail::commands::mail_create_alias,
            mail::commands::mail_disable_address,
            mail::commands::mail_rotate_primary,
            mail::commands::mail_set_alias_policy,
            mail::commands::mail_sync_now,
            mail::commands::mail_sender_for_source,
            mail::commands::mail_block_sender,
            mail::commands::mail_unsubscribe,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Quire Tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.sync_coord.stop();
                    state.updates.stop();
                    state.agent.shutdown();
                }
            }
        });
}
