use super::events::{TauriEventPublisher, TauriNormalizerTransport};
use super::single_instance::{InstanceLockOutcome, SingleInstanceGuard};
use crate::youtube::{TauriYoutubeCookieProvider, YoutubeStageManager};
use quire_engine::account::{AccountService, AccountServiceConfig, DEFAULT_API_URL};
use quire_engine::agent::{AgentService, AgentServiceDeps, CodexClient, SessionStore};
use quire_engine::feedback::model::FeedbackAppInfo;
use quire_engine::feedback::FeedbackStore;
use quire_engine::feeds::{sync_due, EventStore, ItemStore, SourceStore, SyncCoordinator};
use quire_engine::infra::db::{Db, DbOpenError, DATABASE_FILE};
use quire_engine::infra::logging;
use quire_engine::infra::net::build_http_client;
use quire_engine::mail::{self, MailIngest};
use quire_engine::materials::{AnnotationStore, MaterialStore, MetaStore, ReaderPreviews};
use quire_engine::media::{ImageCache, MediaCache, MediaStateStore};
use quire_engine::normalizer::RpcNormalizerBridge;
use quire_engine::ports::{EventPublisher, HostShell, SystemShell, YoutubeCookieProvider};
use quire_engine::settings::{KeychainAesEncryptor, SecretEncryptor, SettingsStore};
use quire_engine::transcribe::TranscriptionService;
use quire_engine::updates::{UpdateService, UpdateServiceConfig};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{App, AppHandle, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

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
        if let Ok(out) = std::process::Command::new("/usr/sbin/scutil")
            .args(["--get", "ComputerName"])
            .output()
        {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    "Mac".into()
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
    }
    #[cfg(not(target_os = "macos"))]
    eprintln!("{title}: {message}");
}

pub fn build_update_service(
    handle: &AppHandle,
    rt_handle: tokio::runtime::Handle,
    app_version: String,
    home: &str,
    data_dir: &Path,
    settings: Arc<SettingsStore>,
    publisher: Arc<dyn EventPublisher>,
    shell: Arc<dyn HostShell>,
) -> Arc<UpdateService> {
    let handle_quit = handle.clone();
    let install_target = quire_engine::updates::detect_install_target();
    tracing::info!(install_target = ?install_target, "configured desktop updater");
    Arc::new(UpdateService::new(
        rt_handle,
        UpdateServiceConfig {
            current_version: app_version,
            owner: "Leonezz".into(),
            repo: "quire".into(),
            platform: current_platform().into(),
            arch: current_arch().into(),
            downloads_dir: Path::new(home).join("Downloads"),
            updates_dir: data_dir.join("updates"),
            install_target,
        },
        settings,
        publisher,
        shell,
        Arc::new(move || {
            handle_quit.exit(0);
        }),
    ))
}

/// Core persistence handles opened before Tauri spins up Webviews so newer-schema recovery
/// and corrupt-settings dialogs never touch incompatible user data.
pub struct PreopenedCore {
    pub home: String,
    pub data_dir: PathBuf,
    pub settings: Arc<SettingsStore>,
    pub db: Arc<Db>,
    pub instance_guard: Option<SingleInstanceGuard>,
}

/// Minimal persistence handles when the local SQLite database uses a newer schema version than
/// this build understands, allowing Quire to boot into update-only recovery mode.
pub struct NewerSchemaCore {
    pub home: String,
    pub data_dir: PathBuf,
    pub settings: Arc<SettingsStore>,
    pub found: i32,
    pub supported: i32,
    pub instance_guard: Option<SingleInstanceGuard>,
}

pub enum StartupOutcome {
    Ready(PreopenedCore),
    NewerSchema(NewerSchemaCore),
    AlreadyRunning,
    Abort,
}

pub fn focus_main_window(handle: &AppHandle) {
    let h = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        let _ = h.show();
        if let Some(win) = h.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    });
}

fn dispatch_auth_deep_link(handle: &AppHandle, account: &Arc<AccountService>, url: &url::Url) {
    if url.scheme() == "quire" && url.host_str() == Some("auth") {
        let acc = account.clone();
        let h = handle.clone();
        let link = url.to_string();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = acc.complete_sign_in(&link).await {
                tracing::warn!(
                    target: "quire::account",
                    error = %e.message,
                    "sign-in callback failed"
                );
            }
            focus_main_window(&h);
        });
    }
}

pub fn bind_single_instance_listener(
    guard: &SingleInstanceGuard,
    handle: AppHandle,
    account: Option<Arc<AccountService>>,
) {
    guard.spawn_listener(move |args| {
        tracing::info!(
            args_count = args.len(),
            "secondary Quire launch detected; focusing existing window"
        );
        if let Some(ref acc) = account {
            for arg in args.iter().skip(1) {
                if let Ok(parsed) = url::Url::parse(arg) {
                    dispatch_auth_deep_link(&handle, acc, &parsed);
                }
            }
        }
        focus_main_window(&handle);
    });
}

impl PreopenedCore {
    pub fn open() -> StartupOutcome {
        let startup_version = env!("CARGO_PKG_VERSION");
        let home = std::env::var("HOME").unwrap_or_else(|_| "/Users".into());
        let data_dir = default_data_dir(&home);
        let args: Vec<String> = std::env::args().collect();

        let guard = match SingleInstanceGuard::acquire(&data_dir, &args) {
            Ok(InstanceLockOutcome::Primary(guard)) => guard,
            Ok(InstanceLockOutcome::SecondaryNotified { pid }) => {
                if let Some(pid) = pid {
                    eprintln!(
                        "Quire is already running (pid {pid}, data_dir={}); focused existing window.",
                        data_dir.display()
                    );
                } else {
                    eprintln!(
                        "Quire is already running (data_dir={}); focused existing window.",
                        data_dir.display()
                    );
                }
                return StartupOutcome::AlreadyRunning;
            }
            Ok(InstanceLockOutcome::SecondaryLockHeld { pid }) => {
                if let Some(pid) = pid {
                    eprintln!(
                        "Quire is already running (pid {pid}, data_dir={}); exiting duplicate instance.",
                        data_dir.display()
                    );
                } else {
                    eprintln!(
                        "Quire is already running (data_dir={}); exiting duplicate instance.",
                        data_dir.display()
                    );
                }
                return StartupOutcome::AlreadyRunning;
            }
            Err(err) => {
                show_startup_error_prompt("Quire Could Not Start", &err);
                return StartupOutcome::Abort;
            }
        };

        let log_file = logging::init_logging(&data_dir);
        tracing::info!(
            version = %startup_version,
            data_dir = %data_dir.display(),
            log_file = %log_file.display(),
            "starting Quire desktop backend"
        );

        match Self::open_with(
            startup_version,
            home,
            data_dir,
            Arc::new(KeychainAesEncryptor::default()),
        ) {
            Ok(StartupOutcome::Ready(mut core)) => {
                core.instance_guard = Some(guard);
                StartupOutcome::Ready(core)
            }
            Ok(StartupOutcome::NewerSchema(mut core)) => {
                core.instance_guard = Some(guard);
                StartupOutcome::NewerSchema(core)
            }
            Ok(other) => other,
            Err((title, message)) => {
                show_startup_error_prompt(&title, &message);
                StartupOutcome::Abort
            }
        }
    }

    pub fn open_with(
        startup_version: &str,
        home: String,
        data_dir: PathBuf,
        encryptor: Arc<dyn SecretEncryptor>,
    ) -> Result<StartupOutcome, (String, String)> {
        let settings = match SettingsStore::open(
            data_dir.join("settings.json"),
            data_dir.to_string_lossy().to_string(),
            &home,
            encryptor,
        ) {
            Ok(store) => Arc::new(store),
            Err(err) => {
                tracing::error!(error = %err, data_dir = %data_dir.display(), "failed to open settings store");
                return Err((
                    "Quire Could Not Open Settings".into(),
                    format!("{err}\n\nData directory: {}", data_dir.display()),
                ));
            }
        };

        let db = match Db::open_checked(&data_dir.join(DATABASE_FILE)) {
            Ok(db) => Arc::new(db),
            Err(DbOpenError::NewerSchema { found, supported }) => {
                tracing::warn!(
                    found,
                    supported,
                    version = %startup_version,
                    data_dir = %data_dir.display(),
                    "library database schema is newer than this build supports; entering update recovery mode"
                );
                return Ok(StartupOutcome::NewerSchema(NewerSchemaCore {
                    home,
                    data_dir,
                    settings,
                    found,
                    supported,
                    instance_guard: None,
                }));
            }
            Err(DbOpenError::Other(err)) => {
                tracing::error!(error = %err, data_dir = %data_dir.display(), "failed to open library database");
                return Err((
                    "Quire Could Not Open Your Library".into(),
                    format!("{err}\n\nData directory: {}", data_dir.display()),
                ));
            }
        };

        Ok(StartupOutcome::Ready(Self {
            home,
            data_dir,
            settings,
            db,
            instance_guard: None,
        }))
    }
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub corpus_dir: Option<PathBuf>,
    pub runtime_dirs: Vec<PathBuf>,
    pub db: Arc<Db>,
    pub http: reqwest::Client,
    pub normalizer: Arc<RpcNormalizerBridge>,
    pub settings: Arc<SettingsStore>,
    pub publisher: Arc<dyn EventPublisher>,
    pub shell: Arc<dyn HostShell>,
    pub youtube_cookies: Arc<dyn YoutubeCookieProvider>,
    pub meta: MetaStore,
    pub store: Arc<MaterialStore>,
    pub reader_previews: ReaderPreviews,
    pub images: ImageCache,
    pub media_cache: MediaCache,
    pub media_states: MediaStateStore,
    pub annotations: AnnotationStore,
    pub items: ItemStore,
    pub sources: SourceStore,
    pub events: EventStore,
    pub sessions: SessionStore,
    pub sync_coord: Arc<SyncCoordinator>,
    pub codex: Arc<CodexClient>,
    pub agent: Arc<AgentService>,
    pub transcribe: Arc<TranscriptionService>,
    pub youtube_stage: Arc<YoutubeStageManager>,
    pub updates: Arc<UpdateService>,
    pub feedback: Arc<FeedbackStore>,
    pub account: Arc<AccountService>,
}

impl AppState {
    pub fn bootstrap(app: &App, core: PreopenedCore) -> Result<Self, Box<dyn std::error::Error>> {
        let PreopenedCore {
            home,
            data_dir,
            settings,
            db,
            instance_guard: _,
        } = core;
        let handle = app.handle().clone();
        let rt_handle = tauri::async_runtime::handle().inner().clone();
        let _rt_guard = rt_handle.enter();
        let app_version = app.package_info().version.to_string();

        let mut runtime_dirs = Vec::new();
        if let Ok(res_dir) = app.path().resource_dir() {
            runtime_dirs.push(res_dir.join("artifact-runtime"));
        }
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        runtime_dirs.push(manifest_dir.join("../out/artifact-runtime"));

        let corpus_candidate = manifest_dir.join("../../../eval/corpus");
        let corpus_dir = corpus_candidate.canonicalize().ok().filter(|p| p.is_dir());

        let http = build_http_client();
        let normalizer = Arc::new(RpcNormalizerBridge::new());
        normalizer.bind_transport(Arc::new(TauriNormalizerTransport::new(handle.clone())));

        let meta = MetaStore::new(db.clone());
        let items = ItemStore::new(db.clone());
        let sources = SourceStore::new(db.clone());
        let events = EventStore::new(db.clone());
        let sessions = SessionStore::new(db.clone());
        let media_states = MediaStateStore::new(db.clone());
        let images = ImageCache::new(&data_dir);
        let media_cache = MediaCache::new(&data_dir);
        let annotations = AnnotationStore::new(&data_dir);

        let publisher: Arc<dyn EventPublisher> =
            Arc::new(TauriEventPublisher::new(handle.clone(), sessions.clone()));
        let shell: Arc<dyn HostShell> = Arc::new(SystemShell);
        let youtube_cookies: Arc<dyn YoutubeCookieProvider> = Arc::new(
            TauriYoutubeCookieProvider::new(handle.clone(), settings.clone()),
        );

        let store = Arc::new(
            MaterialStore::new(
                &data_dir,
                http.clone(),
                meta.clone(),
                normalizer.clone(),
                settings.clone(),
            )
            .with_youtube_cookies(youtube_cookies.clone()),
        );

        let youtube_stage = Arc::new(YoutubeStageManager::new());
        let sync_coord = Arc::new(SyncCoordinator::new());

        let codex = Arc::new(CodexClient::new(
            rt_handle.clone(),
            settings.clone(),
            data_dir.join("codex"),
        ));

        let agent = Arc::new(AgentService::new(AgentServiceDeps {
            runtime: rt_handle.clone(),
            client: codex.clone(),
            store: store.clone(),
            sessions: sessions.clone(),
            items: items.clone(),
            annotations: annotations.clone(),
            images: images.clone(),
            user_data: data_dir.clone(),
            settings: settings.clone(),
            events: publisher.clone(),
            shell: shell.clone(),
        }));

        let transcribe = Arc::new(
            TranscriptionService::new(
                rt_handle.clone(),
                &data_dir,
                store.clone(),
                media_cache.clone(),
                normalizer.clone(),
                settings.clone(),
                publisher.clone(),
            )
            .with_youtube_cookies(youtube_cookies.clone()),
        );

        let updates = build_update_service(
            &handle,
            rt_handle.clone(),
            app_version.clone(),
            &home,
            &data_dir,
            settings.clone(),
            publisher.clone(),
            shell.clone(),
        );

        let feedback = Arc::new(FeedbackStore::new(
            data_dir.join("feedback"),
            store.clone(),
            FeedbackAppInfo {
                version: app_version.clone(),
                platform: current_platform().into(),
                normalize: "0.1.0".into(),
            },
            publisher.clone(),
            shell.clone(),
        ));

        let account = Arc::new(AccountService::new(
            AccountServiceConfig {
                api_url: std::env::var("QUIRE_API_URL")
                    .unwrap_or_else(|_| DEFAULT_API_URL.to_string()),
                store_path: data_dir.join("account.json"),
                device_name: device_name(),
                app_version,
            },
            Arc::new(KeychainAesEncryptor::default()),
            publisher.clone(),
            shell.clone(),
        ));
        {
            let account_dl = account.clone();
            let handle_dl = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    dispatch_auth_deep_link(&handle_dl, &account_dl, &url);
                }
            });
        }

        let http_sched = http.clone();
        let norm_sched = normalizer.clone();
        let sources_sched = sources.clone();
        let items_sched = items.clone();
        let settings_sched_due = settings.clone();
        let pub_sched = publisher.clone();
        let account_sched = account.clone();
        let db_sched = db.clone();
        let data_dir_sched = data_dir.clone();

        sync_coord.start(
            &rt_handle,
            settings.clone(),
            Arc::new(move || {
                let h = http_sched.clone();
                let n = norm_sched.clone();
                let s = sources_sched.clone();
                let i = items_sched.clone();
                let iv = settings_sched_due.get().sync_interval_minutes;
                let pub_ev = pub_sched.clone();
                let acc = account_sched.clone();
                let dbc = db_sched.clone();
                let dir = data_dir_sched.clone();
                Box::pin(async move {
                    let (_, _, failures) =
                        sync_due(&h, n.clone(), &s, &i, iv, pub_ev.as_ref()).await;
                    for (loc, msg) in failures {
                        tracing::warn!(
                            source = %loc,
                            error = %msg,
                            "background source sync failed"
                        );
                    }
                    let ingest = MailIngest {
                        normalizer: n.as_ref(),
                        sources: &s,
                        items: &i,
                        db: &dbc,
                        data_dir: &dir,
                    };
                    match mail::pull(&acc, &ingest).await {
                        Ok(r) if r.fetched > 0 => {
                            pub_ev.sources_changed();
                        }
                        Err(e) => {
                            tracing::warn!(target: "quire::mail", error = %e.message, "background mail pull failed");
                        }
                        _ => {}
                    }
                })
            }),
        );
        updates.start();

        Ok(Self {
            data_dir,
            corpus_dir,
            runtime_dirs,
            db,
            http,
            normalizer,
            settings,
            publisher,
            shell,
            youtube_cookies,
            meta,
            store,
            reader_previews: ReaderPreviews::default(),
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
        })
    }

    pub fn shutdown(&self) {
        self.reader_previews.clear();
        self.sync_coord.stop();
        self.updates.stop();
        self.agent.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;
    use diesel::prelude::*;
    use quire_engine::infra::db::SCHEMA_VERSION;
    use quire_engine::EngineResult;

    struct DummyEncryptor;
    impl SecretEncryptor for DummyEncryptor {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, plain: &str) -> EngineResult<String> {
            Ok(plain.to_string())
        }
        fn decrypt(&self, cipher_b64: &str) -> EngineResult<String> {
            Ok(cipher_b64.to_string())
        }
    }

    #[test]
    fn enters_newer_schema_recovery_mode_without_modifying_database() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("Quire");
        std::fs::create_dir_all(&data_dir).unwrap();
        let db_path = data_dir.join(DATABASE_FILE);
        let future_version = SCHEMA_VERSION + 2;

        {
            let mut conn = SqliteConnection::establish(&db_path.to_string_lossy()).unwrap();
            conn.batch_execute(&format!("PRAGMA user_version = {future_version};"))
                .unwrap();
        }

        let outcome = PreopenedCore::open_with(
            "0.2.0-alpha.8",
            dir.path().to_string_lossy().to_string(),
            data_dir.clone(),
            Arc::new(DummyEncryptor),
        )
        .unwrap();

        match outcome {
            StartupOutcome::NewerSchema(core) => {
                assert_eq!(core.found, future_version);
                assert_eq!(core.supported, SCHEMA_VERSION);
                assert_eq!(core.data_dir, data_dir);
                assert!(core.settings.get().check_updates_automatically);
            }
            _ => panic!("expected StartupOutcome::NewerSchema"),
        }

        let err = match Db::open_checked(&db_path) {
            Ok(_) => panic!("expected database version to remain untouched"),
            Err(err) => err,
        };
        assert_eq!(
            err,
            DbOpenError::NewerSchema {
                found: future_version,
                supported: SCHEMA_VERSION,
            }
        );
    }
}
