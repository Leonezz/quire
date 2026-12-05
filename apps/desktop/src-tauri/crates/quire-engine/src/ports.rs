use crate::domains::account::AccountStatus;
use crate::domains::agent::model::AgentEvent;
use crate::domains::feedback::model::FeedbackProgress;
use crate::domains::media::model::MediaCacheProgress;
use crate::domains::transcribe::model::{AsrModelDownloadProgress, TranscribeEvent};
use crate::domains::updates::model::UpdateState;
use crate::error::{EngineError, EngineResult};
use std::fs;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Publishes domain state transitions and streaming events to the UI host (e.g. Tauri Webview Emitter).
pub trait EventPublisher: Send + Sync {
    fn library_changed(&self) {}
    fn sources_changed(&self) {}
    fn sessions_changed(&self) {}
    fn agent_status_changed(&self) {}
    fn feedback_changed(&self) {}
    fn account_changed(&self, _status: &AccountStatus) {}
    fn agent_event(&self, _event: &AgentEvent) {}
    fn transcribe_event(&self, _event: &TranscribeEvent) {}
    fn update_state(&self, _state: &UpdateState) {}
    fn media_cache_progress(&self, _progress: &MediaCacheProgress) {}
    fn asr_model_progress(&self, _progress: &AsrModelDownloadProgress) {}
    fn feedback_progress(&self, _progress: &FeedbackProgress) {}
}

/// No-op event publisher for unit tests and headless execution.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopEvents;

impl EventPublisher for NoopEvents {}

/// OS / desktop shell capabilities injected into domain services (`AgentService`, `UpdateService`, `FeedbackStore`).
pub trait HostShell: Send + Sync {
    fn open_external_url(&self, url: &str) -> EngineResult<()>;
    fn open_local_path(&self, path: &Path) -> EngineResult<()>;
    fn reveal_in_folder(&self, path: &Path) -> EngineResult<()>;
    fn copy_png_to_clipboard(&self, path: &Path) -> EngineResult<()>;
}

/// Default OS shell adapter invoking native macOS `/usr/bin/open` and `/usr/bin/osascript`.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemShell;

impl HostShell for SystemShell {
    fn open_external_url(&self, url: &str) -> EngineResult<()> {
        if !url.starts_with("https://") && !url.starts_with("http://") && !url.starts_with("mailto:") {
            return Err(EngineError::validation("Refusing to open non-web URL."));
        }
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(EngineError::msg(format!("Could not open {url}")))
        }
    }

    fn open_local_path(&self, path: &Path) -> EngineResult<()> {
        let status = std::process::Command::new("/usr/bin/open")
            .arg(path)
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(EngineError::msg(format!("Could not open {}", path.display())))
        }
    }

    fn reveal_in_folder(&self, path: &Path) -> EngineResult<()> {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(path)
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(EngineError::msg(format!(
                "Could not reveal {}",
                path.display()
            )))
        }
    }

    fn copy_png_to_clipboard(&self, path: &Path) -> EngineResult<()> {
        let bytes = fs::read(path)?;
        if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
            return Err(EngineError::validation(format!(
                "{} is not a valid PNG image.",
                path.display()
            )));
        }
        #[cfg(target_os = "macos")]
        {
            let status = std::process::Command::new("/usr/bin/osascript")
                .arg("-e")
                .arg(format!(
                    "set the clipboard to (read (POSIX file {:?}) as «class PNGf»)",
                    path.to_string_lossy()
                ))
                .status()?;
            if status.success() {
                Ok(())
            } else {
                Err(EngineError::msg(
                    "osascript could not copy the PNG to the clipboard.",
                ))
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(EngineError::unavailable(
                "Image clipboard copy is only supported on macOS in this build.",
            ))
        }
    }
}

/// No-op shell implementation for headless unit testing.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopShell;

impl HostShell for NoopShell {
    fn open_external_url(&self, _url: &str) -> EngineResult<()> {
        Ok(())
    }

    fn open_local_path(&self, _path: &Path) -> EngineResult<()> {
        Ok(())
    }

    fn reveal_in_folder(&self, _path: &Path) -> EngineResult<()> {
        Ok(())
    }

    fn copy_png_to_clipboard(&self, _path: &Path) -> EngineResult<()> {
        Ok(())
    }
}

/// Supplies live or persisted YouTube session cookies (JSON array of `StoredYoutubeCookie`)
/// without coupling `quire-engine` to Tauri's `WKWebsiteDataStore` / `AppHandle`.
pub trait YoutubeCookieProvider: Send + Sync {
    fn active_cookies_json(&self) -> Option<String>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NoopYoutubeCookies;

impl YoutubeCookieProvider for NoopYoutubeCookies {
    fn active_cookies_json(&self) -> Option<String> {
        None
    }
}
