use super::model::UpdateState;
use super::release_feed::{
    compare_semver, format_semver, installer_asset, parse_release_feed, parse_semver,
    pick_latest_release, GithubRelease,
};
use crate::domains::settings::SettingsStore;
use crate::error::{EngineError, EngineResult};
use crate::infra::time::now_iso;
use crate::ports::{EventPublisher, HostShell};
use futures_util::StreamExt;
use std::cmp::Ordering;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

pub const UPDATE_INSTALL_UNAVAILABLE: &str = "UPDATE_INSTALL_UNAVAILABLE";
pub const UPDATE_NOT_AVAILABLE: &str = "UPDATE_NOT_AVAILABLE";

pub struct UpdateServiceConfig {
    pub current_version: String,
    pub owner: String,
    pub repo: String,
    pub platform: String,
    pub arch: String,
    pub downloads_dir: PathBuf,
}

pub struct UpdateService {
    cfg: UpdateServiceConfig,
    http: reqwest::Client,
    state: Mutex<UpdateState>,
    checking: tokio::sync::Mutex<()>,
    settings: Arc<SettingsStore>,
    events: Arc<dyn EventPublisher>,
    shell: Arc<dyn HostShell>,
    stopped: AtomicBool,
    wake: Notify,
}

impl UpdateService {
    pub fn new(
        cfg: UpdateServiceConfig,
        settings: Arc<SettingsStore>,
        events: Arc<dyn EventPublisher>,
        shell: Arc<dyn HostShell>,
    ) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("updates reqwest client");
        Self {
            state: Mutex::new(UpdateState::Idle {
                current: cfg.current_version.clone(),
                checked_at: None,
            }),
            cfg,
            http,
            checking: tokio::sync::Mutex::new(()),
            settings,
            events,
            shell,
            stopped: AtomicBool::new(false),
            wake: Notify::new(),
        }
    }

    pub fn get_state(&self) -> UpdateState {
        self.state.lock().unwrap().clone()
    }

    fn set_state(&self, next: UpdateState) {
        *self.state.lock().unwrap() = next.clone();
        self.events.update_state(&next);
    }

    fn releases_url(&self) -> String {
        format!("https://github.com/{}/{}/releases", self.cfg.owner, self.cfg.repo)
    }

    fn user_agent(&self) -> String {
        format!(
            "Quire/{} ({}; {})",
            self.cfg.current_version, self.cfg.platform, self.cfg.arch
        )
    }

    pub async fn check(&self) -> UpdateState {
        let _guard = self.checking.lock().await;
        {
            let cur = self.get_state();
            if matches!(
                cur,
                UpdateState::Downloading { .. } | UpdateState::Ready { .. } | UpdateState::Saved { .. }
            ) {
                return cur;
            }
        }
        self.set_state(UpdateState::Checking {
            current: self.cfg.current_version.clone(),
        });
        let next = self.fetch_latest().await;
        self.set_state(next.clone());
        next
    }

    async fn fetch_latest(&self) -> UpdateState {
        let Some(current) = parse_semver(&self.cfg.current_version) else {
            return UpdateState::Error {
                current: self.cfg.current_version.clone(),
                message: format!(
                    "The running version {:?} is not a version number, so releases cannot be compared with it.",
                    self.cfg.current_version
                ),
                checked_at: now_iso(),
            };
        };

        let releases = match self.fetch_releases().await {
            Ok(r) => r,
            Err(err) => {
                return UpdateState::Error {
                    current: self.cfg.current_version.clone(),
                    message: err.to_string(),
                    checked_at: now_iso(),
                }
            }
        };

        let Some((latest_ver, release)) = pick_latest_release(&releases) else {
            return UpdateState::Error {
                current: self.cfg.current_version.clone(),
                message: format!("No releases yet at {}.", self.releases_url()),
                checked_at: now_iso(),
            };
        };

        let checked_at = now_iso();
        if compare_semver(&latest_ver, &current) != Ordering::Greater {
            return UpdateState::UpToDate {
                current: self.cfg.current_version.clone(),
                checked_at,
            };
        }

        let version_str = format_semver(&latest_ver);
        let notes = release
            .body
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(4000).collect::<String>());
        let download_url =
            installer_asset(&self.cfg.platform, &self.cfg.arch, &version_str).map(|asset| {
                let encoded_tag: String =
                    url::form_urlencoded::byte_serialize(release.tag_name.as_bytes()).collect();
                format!("{}/download/{encoded_tag}/{asset}", self.releases_url())
            });

        UpdateState::Available {
            current: self.cfg.current_version.clone(),
            latest: version_str,
            notes,
            url: release.html_url,
            can_install: false,
            download_url,
            checked_at,
        }
    }

    async fn fetch_releases(&self) -> EngineResult<Vec<GithubRelease>> {
        let feed_url = format!("{}.atom", self.releases_url());
        if let Ok(resp) = self
            .http
            .get(&feed_url)
            .header(reqwest::header::ACCEPT, "application/atom+xml")
            .header(reqwest::header::USER_AGENT, self.user_agent())
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(xml) = resp.text().await {
                    if let Ok(parsed) = parse_release_feed(&xml) {
                        return Ok(parsed);
                    }
                }
            }
        }

        let api_url = format!(
            "https://api.github.com/repos/{}/{}/releases?per_page=10",
            self.cfg.owner, self.cfg.repo
        );
        let resp = self
            .http
            .get(&api_url)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .header(reqwest::header::USER_AGENT, self.user_agent())
            .send()
            .await
            .map_err(|e| EngineError::unavailable(format!("Could not reach GitHub: {e}")))?;
        if resp.status().as_u16() == 404 {
            return Err(EngineError::not_found(format!(
                "No releases yet at {}.",
                self.releases_url()
            )));
        }
        if resp.status().as_u16() == 403
            && resp
                .headers()
                .get("x-ratelimit-remaining")
                .and_then(|v| v.to_str().ok())
                == Some("0")
        {
            return Err(EngineError::unavailable(
                "GitHub's rate limit is exhausted; try again after a few minutes.",
            ));
        }
        if !resp.status().is_success() {
            return Err(EngineError::msg(format!(
                "GitHub answered HTTP {} for {api_url}.",
                resp.status().as_u16()
            )));
        }
        resp.json::<Vec<GithubRelease>>()
            .await
            .map_err(|e| EngineError::msg(format!("GitHub's answer was not JSON: {e}")))
    }

    pub async fn install(&self) -> EngineResult<()> {
        let st = self.get_state();
        if !matches!(st, UpdateState::Available { .. } | UpdateState::Ready { .. }) {
            return Err(EngineError::code(UPDATE_NOT_AVAILABLE));
        }
        Err(EngineError::code(UPDATE_INSTALL_UNAVAILABLE))
    }

    pub async fn download(&self) -> EngineResult<()> {
        let st = self.get_state();
        if matches!(st, UpdateState::Downloading { .. }) {
            return Ok(());
        }
        if matches!(st, UpdateState::Saved { .. }) {
            return self.open_downloaded();
        }
        let UpdateState::Available {
            current,
            latest,
            download_url: Some(url),
            ..
        } = st
        else {
            return Err(EngineError::code(UPDATE_NOT_AVAILABLE));
        };

        let file_name = url
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("Quire.dmg")
            .to_string();
        self.set_state(UpdateState::Downloading {
            current: current.clone(),
            latest: latest.clone(),
            percent: 0,
        });

        let outcome: EngineResult<PathBuf> = async {
            fs::create_dir_all(&self.cfg.downloads_dir)?;
            let target_path = self.cfg.downloads_dir.join(&file_name);
            let partial_path = self.cfg.downloads_dir.join(format!("{file_name}.download"));
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(600))
                .build()
                .map_err(|e| EngineError::msg(e.to_string()))?;
            let resp = client
                .get(&url)
                .header(reqwest::header::USER_AGENT, self.user_agent())
                .send()
                .await
                .map_err(|e| EngineError::msg(e.to_string()))?;
            if !resp.status().is_success() {
                return Err(EngineError::msg(format!("HTTP {}", resp.status().as_u16())));
            }
            let total = resp.content_length().unwrap_or(0);
            let mut file = fs::File::create(&partial_path)?;
            let mut received = 0u64;
            let mut last_pct = 0u32;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let data = chunk.map_err(|e| EngineError::msg(e.to_string()))?;
                file.write_all(&data)?;
                received += data.len() as u64;
                if total > 0 {
                    let pct =
                        ((received as f64 / total as f64) * 100.0).round().clamp(0.0, 100.0) as u32;
                    if pct != last_pct {
                        last_pct = pct;
                        self.set_state(UpdateState::Downloading {
                            current: current.clone(),
                            latest: latest.clone(),
                            percent: pct,
                        });
                    }
                }
            }
            file.flush()?;
            drop(file);
            fs::rename(&partial_path, &target_path)?;
            Ok(target_path)
        }
        .await;

        match outcome {
            Ok(saved_path) => {
                let path_str = saved_path.to_string_lossy().to_string();
                self.set_state(UpdateState::Saved {
                    current,
                    latest,
                    path: path_str,
                });
                self.open_downloaded()
            }
            Err(err) => {
                let msg = format!("Could not download {file_name}: {err}");
                self.set_state(UpdateState::Error {
                    current,
                    message: msg.clone(),
                    checked_at: now_iso(),
                });
                Err(EngineError::msg(msg))
            }
        }
    }

    pub fn open_downloaded(&self) -> EngineResult<()> {
        let UpdateState::Saved { path, .. } = self.get_state() else {
            return Err(EngineError::code(UPDATE_NOT_AVAILABLE));
        };
        self.shell.open_local_path(Path::new(&path))
    }

    pub fn open_release_page(&self) -> EngineResult<()> {
        let url = match self.get_state() {
            UpdateState::Available { url, .. } => url,
            _ => self.releases_url(),
        };
        self.shell.open_external_url(&url)
    }

    pub fn start(self: &Arc<Self>) {
        let svc = self.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(15)) => {}
                _ = svc.wake.notified() => {}
            }
            while !svc.stopped.load(AtomicOrdering::Relaxed) {
                if svc.settings.get().check_updates_automatically {
                    let _ = svc.check().await;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(24 * 3600)) => {}
                    _ = svc.wake.notified() => {}
                }
            }
        });
    }

    pub fn stop(&self) {
        self.stopped.store(true, AtomicOrdering::Relaxed);
        self.wake.notify_waiters();
    }
}
