use super::model::UpdateState;
use super::release_feed::{
    compare_semver, format_semver, installer_asset, parse_mac_manifest_entry, parse_release_feed,
    parse_semver, pick_latest_release, zip_asset, GithubRelease, MacManifestEntry,
};
use crate::domains::settings::SettingsStore;
use crate::error::{EngineError, EngineResult};
use crate::infra::net::apply_system_proxy;
use crate::infra::time::now_iso;
use crate::ports::{EventPublisher, HostShell};
use base64::Engine as _;
use futures_util::StreamExt;
use sha2::{Digest, Sha512};
use std::cmp::Ordering;
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

pub const UPDATE_INSTALL_UNAVAILABLE: &str = "UPDATE_INSTALL_UNAVAILABLE";
pub const UPDATE_NOT_AVAILABLE: &str = "UPDATE_NOT_AVAILABLE";

#[cfg(target_os = "macos")]
const INSTALL_HELPER_SCRIPT: &str = r#"
set -u
PID="$1"
TARGET_APP="$2"
STAGED_APP="$3"
STAGING_ROOT="$4"
LOG_FILE="$5"
OPEN_BIN="${QUIRE_UPDATER_OPEN:-/usr/bin/open}"

exec >> "$LOG_FILE" 2>&1
echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] quire-updater starting (pid=$PID target=$TARGET_APP staged=$STAGED_APP)"

# Wait for the running Quire process to exit cleanly before replacing the bundle.
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -eq 75 ]; then
    echo "Process $PID still alive after 15s; sending SIGTERM"
    kill -TERM "$PID" 2>/dev/null || true
  fi
  if [ "$i" -ge 150 ]; then
    echo "Timed out waiting for process $PID to exit; aborting update"
    exit 1
  fi
  sleep 0.2
done
echo "Old process $PID exited"

PARENT_DIR="$(dirname "$TARGET_APP")"
APP_NAME="$(basename "$TARGET_APP")"
NEW_TEMP="${PARENT_DIR}/.${APP_NAME}.quire-new.$$"
BACKUP_APP="${PARENT_DIR}/.${APP_NAME}.quire-backup.$$"

rm -rf "$NEW_TEMP" "$BACKUP_APP"

if ! /usr/bin/ditto "$STAGED_APP" "$NEW_TEMP"; then
  echo "Failed to stage new app into $NEW_TEMP; relaunching previous version"
  rm -rf "$NEW_TEMP"
  "$OPEN_BIN" "$TARGET_APP" || true
  exit 1
fi

if [ -e "$TARGET_APP" ]; then
  if ! /bin/mv "$TARGET_APP" "$BACKUP_APP"; then
    echo "Failed to move old app to $BACKUP_APP; aborting"
    rm -rf "$NEW_TEMP"
    "$OPEN_BIN" "$TARGET_APP" || true
    exit 1
  fi
fi

if ! /bin/mv "$NEW_TEMP" "$TARGET_APP"; then
  echo "Failed to move new app into $TARGET_APP; rolling back"
  if [ -e "$BACKUP_APP" ]; then
    /bin/mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
  rm -rf "$NEW_TEMP"
  "$OPEN_BIN" "$TARGET_APP" || true
  exit 1
fi

/usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
/usr/bin/touch "$TARGET_APP" 2>/dev/null || true
rm -rf "$BACKUP_APP" "$STAGING_ROOT"

echo "Swap complete; relaunching $TARGET_APP"
"$OPEN_BIN" "$TARGET_APP"
"#;

/// Extracts the enclosing `.app` bundle path when `exe` lives at `<App>.app/Contents/MacOS/<bin>`.
pub fn app_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    let resolved = exe.canonicalize().unwrap_or_else(|_| exe.to_path_buf());
    let macos_dir = resolved.parent()?;
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    if app_dir.extension() != Some(OsStr::new("app")) {
        return None;
    }
    Some(app_dir.to_path_buf())
}

/// Checks whether `app_bundle` is a real, writable macOS `.app` bundle that can be replaced in place.
pub fn is_replaceable_app_bundle(app_bundle: &Path) -> bool {
    if !app_bundle.is_dir() {
        return false;
    }
    let path_str = app_bundle.to_string_lossy();
    if path_str.contains("/AppTranslocation/") || path_str.starts_with("/Volumes/") {
        return false;
    }
    let Some(parent) = app_bundle.parent() else {
        return false;
    };
    let probe = parent.join(format!(".quire-update-probe.{}", std::process::id()));
    match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Detects the installed `.app` bundle on macOS when running as a packaged, writable app.
pub fn detect_install_target() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe().ok()?;
        let app_bundle = app_bundle_from_exe(&exe)?;
        if is_replaceable_app_bundle(&app_bundle) {
            Some(app_bundle)
        } else {
            None
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn find_app_bundle_in_dir(dir: &Path) -> Option<PathBuf> {
    let preferred = dir.join("Quire.app");
    if preferred.is_dir() {
        return Some(preferred);
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.extension() == Some(OsStr::new("app")) {
            return Some(path);
        }
    }
    None
}

#[cfg(target_os = "macos")]
async fn extract_and_verify_app(zip_path: &Path, extract_dir: &Path) -> EngineResult<PathBuf> {
    if extract_dir.exists() {
        let _ = fs::remove_dir_all(extract_dir);
    }
    fs::create_dir_all(extract_dir)?;

    let status = tokio::process::Command::new("/usr/bin/ditto")
        .arg("-x")
        .arg("-k")
        .arg(zip_path)
        .arg(extract_dir)
        .status()
        .await
        .map_err(|e| EngineError::msg(format!("Could not run ditto to extract update: {e}")))?;
    if !status.success() {
        return Err(EngineError::msg(format!(
            "Could not extract update archive (ditto exited with {status})."
        )));
    }

    let staged_app = find_app_bundle_in_dir(extract_dir)
        .ok_or_else(|| EngineError::msg("The downloaded update archive does not contain Quire.app."))?;
    if !staged_app.join("Contents/Info.plist").is_file() || !staged_app.join("Contents/MacOS").is_dir() {
        return Err(EngineError::msg("The extracted Quire.app bundle is incomplete."));
    }

    let _ = tokio::process::Command::new("/usr/bin/xattr")
        .arg("-dr")
        .arg("com.apple.quarantine")
        .arg(&staged_app)
        .output()
        .await;

    let codesign = tokio::process::Command::new("/usr/bin/codesign")
        .arg("--verify")
        .arg("--deep")
        .arg("--strict")
        .arg(&staged_app)
        .output()
        .await
        .map_err(|e| EngineError::msg(format!("Could not verify code signature: {e}")))?;
    if !codesign.status.success() {
        let stderr = String::from_utf8_lossy(&codesign.stderr).trim().to_string();
        let detail = if stderr.is_empty() {
            format!("codesign exited with {}", codesign.status)
        } else {
            stderr
        };
        return Err(EngineError::msg(format!(
            "Code signature verification failed: {detail}"
        )));
    }

    Ok(staged_app)
}

#[cfg(not(target_os = "macos"))]
async fn extract_and_verify_app(_zip_path: &Path, _extract_dir: &Path) -> EngineResult<PathBuf> {
    Err(EngineError::code(UPDATE_INSTALL_UNAVAILABLE))
}

#[cfg(target_os = "macos")]
pub fn spawn_install_helper(
    pid: u32,
    target_app: &Path,
    staged_app: &Path,
    staging_root: &Path,
    log_file: &Path,
) -> EngineResult<()> {
    use std::os::unix::process::CommandExt;

    if let Some(parent) = log_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(INSTALL_HELPER_SCRIPT)
        .arg("quire-updater")
        .arg(pid.to_string())
        .arg(target_app)
        .arg(staged_app)
        .arg(staging_root)
        .arg(log_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // Detach into a new session so the helper survives when Quire exits.
    unsafe {
        cmd.pre_exec(|| {
            extern "C" {
                fn setsid() -> i32;
            }
            setsid();
            Ok(())
        });
    }

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| EngineError::msg(format!("Could not launch updater helper: {e}")))
}

#[cfg(not(target_os = "macos"))]
pub fn spawn_install_helper(
    _pid: u32,
    _target_app: &Path,
    _staged_app: &Path,
    _staging_root: &Path,
    _log_file: &Path,
) -> EngineResult<()> {
    Err(EngineError::code(UPDATE_INSTALL_UNAVAILABLE))
}

#[derive(Debug, Clone)]
struct PendingRelease {
    version: String,
    zip_file_name: Option<String>,
    zip_url: Option<String>,
    manifest_url: String,
}

#[derive(Debug, Clone)]
struct StagedUpdate {
    staged_app: PathBuf,
    staging_root: PathBuf,
}

pub struct UpdateServiceConfig {
    pub current_version: String,
    pub owner: String,
    pub repo: String,
    pub platform: String,
    pub arch: String,
    pub downloads_dir: PathBuf,
    pub updates_dir: PathBuf,
    pub install_target: Option<PathBuf>,
}

pub struct UpdateService {
    runtime: tokio::runtime::Handle,
    cfg: UpdateServiceConfig,
    http: reqwest::Client,
    state: Mutex<UpdateState>,
    pending: Mutex<Option<PendingRelease>>,
    staged: Mutex<Option<StagedUpdate>>,
    checking: tokio::sync::Mutex<()>,
    settings: Arc<SettingsStore>,
    events: Arc<dyn EventPublisher>,
    shell: Arc<dyn HostShell>,
    quit_app: Arc<dyn Fn() + Send + Sync>,
    stopped: AtomicBool,
    wake: Notify,
}

impl UpdateService {
    pub fn new(
        runtime: tokio::runtime::Handle,
        cfg: UpdateServiceConfig,
        settings: Arc<SettingsStore>,
        events: Arc<dyn EventPublisher>,
        shell: Arc<dyn HostShell>,
        quit_app: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let http = apply_system_proxy(reqwest::Client::builder().timeout(Duration::from_secs(30)))
            .build()
            .expect("updates reqwest client");
        Self {
            runtime,
            state: Mutex::new(UpdateState::Idle {
                current: cfg.current_version.clone(),
                checked_at: None,
            }),
            pending: Mutex::new(None),
            staged: Mutex::new(None),
            cfg,
            http,
            checking: tokio::sync::Mutex::new(()),
            settings,
            events,
            shell,
            quit_app,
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

    fn can_install_version(&self, version: &str) -> bool {
        self.cfg.install_target.is_some()
            && zip_asset(&self.cfg.platform, &self.cfg.arch, version).is_some()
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
            *self.pending.lock().unwrap() = None;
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
        let encoded_tag: String =
            url::form_urlencoded::byte_serialize(release.tag_name.as_bytes()).collect();
        let download_url = installer_asset(&self.cfg.platform, &self.cfg.arch, &version_str)
            .map(|asset| format!("{}/download/{encoded_tag}/{asset}", self.releases_url()));
        let zip_file_name = zip_asset(&self.cfg.platform, &self.cfg.arch, &version_str);
        let zip_url = zip_file_name
            .as_ref()
            .map(|asset| format!("{}/download/{encoded_tag}/{asset}", self.releases_url()));
        let manifest_url = format!("{}/download/{encoded_tag}/latest-mac.yml", self.releases_url());
        let can_install = self.can_install_version(&version_str);

        *self.pending.lock().unwrap() = Some(PendingRelease {
            version: version_str.clone(),
            zip_file_name,
            zip_url,
            manifest_url,
        });

        UpdateState::Available {
            current: self.cfg.current_version.clone(),
            latest: version_str,
            notes,
            url: release.html_url,
            can_install,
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

    async fn fetch_mac_manifest_entry(
        &self,
        manifest_url: &str,
        file_name: &str,
    ) -> Option<MacManifestEntry> {
        let resp = self
            .http
            .get(manifest_url)
            .header(reqwest::header::USER_AGENT, self.user_agent())
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let text = resp.text().await.ok()?;
        parse_mac_manifest_entry(&text, file_name)
    }

    fn launch_staged_install(&self) -> EngineResult<()> {
        let Some(target_app) = self.cfg.install_target.clone() else {
            return Err(EngineError::code(UPDATE_INSTALL_UNAVAILABLE));
        };
        let Some(staged) = self.staged.lock().unwrap().clone() else {
            return Err(EngineError::code(UPDATE_NOT_AVAILABLE));
        };
        if !staged.staged_app.is_dir() {
            return Err(EngineError::msg(
                "The staged update bundle is no longer available.",
            ));
        }
        let log_file = self.cfg.updates_dir.join("install.log");
        tracing::info!(
            target = %target_app.display(),
            staged = %staged.staged_app.display(),
            log_file = %log_file.display(),
            "spawning detached updater helper and exiting"
        );
        spawn_install_helper(
            std::process::id(),
            &target_app,
            &staged.staged_app,
            &staged.staging_root,
            &log_file,
        )?;
        let quit = self.quit_app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            quit();
        });
        Ok(())
    }

    pub async fn install(&self) -> EngineResult<()> {
        let st = self.get_state();
        if matches!(st, UpdateState::Downloading { .. }) {
            return Ok(());
        }
        if matches!(st, UpdateState::Ready { .. }) {
            return self.launch_staged_install();
        }
        let UpdateState::Available {
            current,
            latest,
            can_install,
            ..
        } = st
        else {
            return Err(EngineError::code(UPDATE_NOT_AVAILABLE));
        };
        if !can_install || self.cfg.install_target.is_none() {
            return Err(EngineError::code(UPDATE_INSTALL_UNAVAILABLE));
        }

        let pending = self.pending.lock().unwrap().clone();
        let (zip_file_name, zip_url, manifest_url) = match pending {
            Some(PendingRelease {
                version,
                zip_file_name: Some(name),
                zip_url: Some(url),
                manifest_url,
            }) if version == latest => (name, url, manifest_url),
            _ => return Err(EngineError::code(UPDATE_INSTALL_UNAVAILABLE)),
        };

        self.set_state(UpdateState::Downloading {
            current: current.clone(),
            latest: latest.clone(),
            percent: 0,
        });

        let staging_root = self.cfg.updates_dir.join(&latest);
        let outcome: EngineResult<StagedUpdate> = async {
            let expected = self
                .fetch_mac_manifest_entry(&manifest_url, &zip_file_name)
                .await;
            if expected.is_none() {
                tracing::warn!(
                    url = %manifest_url,
                    asset = %zip_file_name,
                    "latest-mac.yml entry unavailable; skipping sha512 check"
                );
            }

            if staging_root.exists() {
                let _ = fs::remove_dir_all(&staging_root);
            }
            fs::create_dir_all(&staging_root)?;
            let zip_path = staging_root.join(&zip_file_name);
            let partial_path = staging_root.join(format!("{zip_file_name}.download"));

            let client =
                apply_system_proxy(reqwest::Client::builder().timeout(Duration::from_secs(600)))
                    .build()
                    .map_err(|e| EngineError::msg(e.to_string()))?;
            let resp = client
                .get(&zip_url)
                .header(reqwest::header::USER_AGENT, self.user_agent())
                .send()
                .await
                .map_err(|e| EngineError::msg(e.to_string()))?;
            if !resp.status().is_success() {
                return Err(EngineError::msg(format!("HTTP {}", resp.status().as_u16())));
            }
            let total = resp
                .content_length()
                .or_else(|| expected.as_ref().and_then(|e| e.size))
                .unwrap_or(0);
            let mut file = fs::File::create(&partial_path)?;
            let mut hasher = Sha512::new();
            let mut received = 0u64;
            let mut last_pct = 0u32;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let data = chunk.map_err(|e| EngineError::msg(e.to_string()))?;
                file.write_all(&data)?;
                hasher.update(&data);
                received += data.len() as u64;
                if total > 0 {
                    let pct =
                        ((received as f64 / total as f64) * 99.0).round().clamp(0.0, 99.0) as u32;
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

            if let Some(entry) = expected {
                if let Some(expected_size) = entry.size {
                    if received != expected_size {
                        return Err(EngineError::msg(format!(
                            "Downloaded archive size mismatch (got {received} bytes, expected {expected_size})."
                        )));
                    }
                }
                let actual_sha512 =
                    base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
                if actual_sha512 != entry.sha512 {
                    return Err(EngineError::msg(
                        "Downloaded update failed SHA-512 checksum verification.",
                    ));
                }
            }

            fs::rename(&partial_path, &zip_path)?;
            self.set_state(UpdateState::Downloading {
                current: current.clone(),
                latest: latest.clone(),
                percent: 100,
            });

            let extract_dir = staging_root.join("extract");
            let staged_app = extract_and_verify_app(&zip_path, &extract_dir).await?;
            let _ = fs::remove_file(&zip_path);
            Ok(StagedUpdate {
                staged_app,
                staging_root: staging_root.clone(),
            })
        }
        .await;

        match outcome {
            Ok(staged) => {
                *self.staged.lock().unwrap() = Some(staged);
                self.set_state(UpdateState::Ready { current, latest });
                self.launch_staged_install()
            }
            Err(err) => {
                let _ = fs::remove_dir_all(&staging_root);
                let msg = format!("Could not install v{latest}: {err}");
                self.set_state(UpdateState::Error {
                    current,
                    message: msg.clone(),
                    checked_at: now_iso(),
                });
                Err(EngineError::msg(msg))
            }
        }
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
            let client =
                apply_system_proxy(reqwest::Client::builder().timeout(Duration::from_secs(600)))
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
        if let Ok(entries) = fs::read_dir(&self.cfg.updates_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                }
            }
        }
        let svc = self.clone();
        self.runtime.spawn(async move {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_app_bundle_and_rejects_non_replaceable_paths() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Quire.app");
        let exe = app.join("Contents/MacOS/quire-desktop");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"bin").unwrap();

        let detected = app_bundle_from_exe(&exe).unwrap();
        assert_eq!(detected, app.canonicalize().unwrap());
        assert!(is_replaceable_app_bundle(&detected));

        let dev_exe = dir.path().join("target/debug/quire-desktop");
        fs::create_dir_all(dev_exe.parent().unwrap()).unwrap();
        fs::write(&dev_exe, b"bin").unwrap();
        assert!(app_bundle_from_exe(&dev_exe).is_none());

        assert!(!is_replaceable_app_bundle(Path::new(
            "/Volumes/Quire/Quire.app"
        )));
        assert!(!is_replaceable_app_bundle(Path::new(
            "/private/var/folders/xx/T/AppTranslocation/ABC/d/Quire.app"
        )));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn helper_waits_for_pid_swaps_bundle_and_relaunches() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let apps_dir = dir.path().join("Applications");
        let target_app = apps_dir.join("Quire.app");
        fs::create_dir_all(target_app.join("Contents/MacOS")).unwrap();
        fs::write(target_app.join("Contents/Info.plist"), "old-version").unwrap();

        let staging_root = dir.path().join("updates/0.2.0-alpha.5");
        let staged_app = staging_root.join("extract/Quire.app");
        fs::create_dir_all(staged_app.join("Contents/MacOS")).unwrap();
        fs::write(staged_app.join("Contents/Info.plist"), "new-version").unwrap();

        let relaunched_marker = dir.path().join("relaunched.txt");
        let fake_open = dir.path().join("fake-open.sh");
        fs::write(
            &fake_open,
            format!(
                "#!/bin/sh\nprintf '%s' \"$1\" > \"{}\"\n",
                relaunched_marker.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&fake_open, fs::Permissions::from_mode(0o755)).unwrap();

        let log_file = dir.path().join("updates/install.log");
        fs::create_dir_all(log_file.parent().unwrap()).unwrap();

        let mut dummy = std::process::Command::new("/bin/sleep")
            .arg("0.5")
            .spawn()
            .unwrap();
        let dummy_pid = dummy.id();
        let reaper = std::thread::spawn(move || {
            let _ = dummy.wait();
        });

        let helper_status = std::process::Command::new("/bin/sh")
            .env("QUIRE_UPDATER_OPEN", &fake_open)
            .arg("-c")
            .arg(INSTALL_HELPER_SCRIPT)
            .arg("quire-updater")
            .arg(dummy_pid.to_string())
            .arg(&target_app)
            .arg(&staged_app)
            .arg(&staging_root)
            .arg(&log_file)
            .status()
            .unwrap();
        let _ = reaper.join();

        assert!(
            helper_status.success(),
            "helper failed; log: {}",
            fs::read_to_string(&log_file).unwrap_or_default()
        );
        assert_eq!(
            fs::read_to_string(target_app.join("Contents/Info.plist")).unwrap(),
            "new-version"
        );
        assert!(!staging_root.exists(), "staging_root should be cleaned up");
        assert_eq!(
            fs::read_to_string(&relaunched_marker).unwrap(),
            target_app.to_string_lossy()
        );
        let entries: Vec<String> = fs::read_dir(&apps_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec!["Quire.app".to_string()]);
    }
}
