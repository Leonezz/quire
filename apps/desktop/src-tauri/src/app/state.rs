use super::events::{TauriEventPublisher, TauriNormalizerTransport};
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
use quire_engine::materials::{AnnotationStore, MaterialStore, MetaStore};
use quire_engine::media::{ImageCache, MediaCache, MediaStateStore};
use quire_engine::normalizer::RpcNormalizerBridge;
use quire_engine::ports::{EventPublisher, HostShell, SystemShell, YoutubeCookieProvider};
use quire_engine::settings::{KeychainAesEncryptor, SettingsStore};
use quire_engine::transcribe::TranscriptionService;
use quire_engine::updates::{UpdateService, UpdateServiceConfig};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{App, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

const RELEASES_URL: &str = "https://github.com/Leonezz/quire/releases";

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
                let _ = SystemShell.open_external_url(RELEASES_URL);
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
    }
    #[cfg(not(target_os = "macos"))]
    eprintln!("{title}: {message}");
}

/// Core persistence handles opened before Tauri spins up Webviews so newer-schema and
/// corrupt-settings dialogs can abort cleanly without touching user data.
pub struct PreopenedCore {
    pub home: String,
    pub data_dir: PathBuf,
    pub settings: Arc<SettingsStore>,
    pub db: Arc<Db>,
}

impl PreopenedCore {
    pub fn open_or_alert() -> Option<Self> {
        let startup_version = env!("CARGO_PKG_VERSION");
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
                return None;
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
                show_newer_schema_prompt(startup_version, found, supported);
                return None;
            }
            Err(DbOpenError::Other(err)) => {
                tracing::error!(error = %err, data_dir = %data_dir.display(), "failed to open library database");
                show_startup_error_prompt(
                    "Quire Could Not Open Your Library",
                    &format!("{err}\n\nData directory: {}", data_dir.display()),
                );
                return None;
            }
        };

        Some(Self {
            home,
            data_dir,
            settings,
            db,
        })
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
        } = core;
        let handle = app.handle().clone();
        let rt_handle = tauri::async_runtime::handle().inner().clone();
        let _rt_guard = rt_handle.enter();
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

        let handle_quit = handle.clone();
        let install_target = quire_engine::updates::detect_install_target();
        tracing::info!(install_target = ?install_target, "configured desktop updater");
        let updates = Arc::new(UpdateService::new(
            rt_handle.clone(),
            UpdateServiceConfig {
                current_version: app_version.clone(),
                owner: "Leonezz".into(),
                repo: "quire".into(),
                platform: current_platform().into(),
                arch: current_arch().into(),
                downloads_dir,
                updates_dir: data_dir.join("updates"),
                install_target,
            },
            settings.clone(),
            publisher.clone(),
            shell.clone(),
            Arc::new(move || {
                handle_quit.exit(0);
            }),
        ));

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
                    if url.scheme() == "quire" && url.host_str() == Some("auth") {
                        let acc = account_dl.clone();
                        let h = handle_dl.clone();
                        let link = url.to_string();
                        tauri::async_runtime::spawn(async move {
                            if let Err(e) = acc.complete_sign_in(&link).await {
                                tracing::warn!(target: "quire::account", error = %e.message, "sign-in callback failed");
                            }
                            if let Some(w) = h.get_webview_window("main") {
                                let _ = w.set_focus();
                            }
                        });
                    }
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
        self.sync_coord.stop();
        self.updates.stop();
        self.agent.shutdown();
    }
}
